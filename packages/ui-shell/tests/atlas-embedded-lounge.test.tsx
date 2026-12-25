import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ApsisAgentProfileClientLike,
  type ApsisAgentProfileSnapshotLike,
  type ApsisGroupChatClientLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisGroupRoomStreamEventLike,
  type ApsisGroupSessionViewLike,
  type ApsisGroupTimelineMessageLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisEmbeddedLounge,
  ApsisLoungePage,
  clearStagedLoungeAttachments,
  createLiveLoungeAdapter,
  getStagedLoungeAttachments,
  setStagedLoungeAttachments,
  type LiveLoungeContextLike,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeRetainRelease,
  type LoungeRetainRoomOptions,
  type LoungeSnapshot,
  type MockLoungeAdapterOptions,
} from '../src/client/lounge/index.js'
import {
  createMockLoungeAdapter,
  LOUNGE_MOCK_FIXED_NOW_MS,
} from '../src/client/lounge/mock-adapters.js'
import { markLoungeRoomDraftDeleted } from '../src/client/lounge/components/LoungeShared.js'
import { createApsisDraftStore } from '../src/client/navigation/draft-store.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const embeddedCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'ApsisEmbeddedLounge.module.css',
)
const composerCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeComposer.module.css',
)
const streamCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeMessageStream.module.css',
)

const tEn = createShellTranslator('en')
const tZh = createShellTranslator('zh')

// ---------------------------------------------------------------------------
// Test Observables & Live Mock Client Helpers
// ---------------------------------------------------------------------------

function createTestObservable<T>(initial: T): HostObservable<T> & {
  set(next: T): void
} {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
  }
}

function makeRoomView(
  sessionId: string,
  overrides: Partial<ApsisGroupSessionViewLike> = {},
): ApsisGroupSessionViewLike {
  return {
    sessionId,
    groupId: `grp_${sessionId}`,
    title: `Room ${sessionId}`,
    topic: `Topic for ${sessionId}`,
    state: 'loaded',
    memberAgentIds: ['architect', 'critic'],
    members: [
      { agentId: 'architect', displayName: 'Architect', bio: 'Systems', accentColor: '#d2c5ac' },
      { agentId: 'critic', displayName: 'Critic', bio: 'Review', accentColor: '#97b38b' },
    ],
    maxRelayHops: 3,
    routingMode: 'mention_and_judge',
    memoryMode: 'readonly',
    memoryModeLocked: false,
    hideHumanIdentity: false,
    relay: {
      phase: 'idle',
      thinkingAgentId: null,
      activeSpeakerName: null,
      activeAttemptId: null,
      queuedAgentIds: [],
      remainingRelayHops: 3,
      interruptedByUser: false,
      activeTurn: 1,
      currentRelayHop: 0,
      lastSpeakerAgentId: null,
    },
    speakerAttributionCount: 1,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T11:00:00.000Z',
    ...overrides,
  }
}

function makeProfileClient(): ApsisAgentProfileClientLike {
  const store = createTestObservable<ApsisAgentProfileSnapshotLike>({
    profiles: [
      { agentId: 'architect', displayName: 'Architect', bio: 'Systems', accentColor: '#d2c5ac' },
      { agentId: 'critic', displayName: 'Critic', bio: 'Review', accentColor: '#97b38b' },
      { agentId: 'editor', displayName: 'Editor', bio: 'Copy', accentColor: '#a393cc' },
    ],
    userPersonas: [],
    activeUserPersonaId: null,
  })
  return { store }
}

interface StreamController {
  readonly sessionId: string
  readonly onEvent: (ev: ApsisGroupRoomStreamEventLike) => void
  readonly onError?: (err: unknown) => void
  readonly unsub: ReturnType<typeof vi.fn<() => void>>
}

function makeMultiRoomLiveHarness(initialGroups: readonly ApsisGroupSessionViewLike[], opts?: {
  readonly indexReady?: boolean
}) {
  let revision = 1
  const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
    groups: [...initialGroups],
    indexReady: opts?.indexReady ?? true,
    persistenceConnected: true,
    revision,
    defaultRoutingMode: 'mention_and_judge',
    defaultMaxRelayHops: 3,
    humanDisplayName: 'Operator',
  })

  const streamsByNorm = new Map<string, StreamController[]>()
  const messagesByNorm = new Map<string, ApsisGroupTimelineMessageLike[]>()
  const openGroupCalls: string[] = []
  const getMessagesCalls: string[] = []
  const sendMessageCalls: Array<{ readonly sessionId: string; readonly text?: string }> = []
  const retrySpeakerCalls: Array<{ readonly sessionId: string; readonly messageId?: string }> = []
  const serviceListeners = new Set<() => void>()

  const normOf = (id: string): string => id.trim().replace(/^s_/, '')

  const updateRoster = vi.fn(
    async (input: { readonly sessionId: string; readonly title?: string }): Promise<ApsisGroupSessionViewLike> => {
      const norm = normOf(input.sessionId)
      const current = groupStore.getSnapshot()
      const existing = current.groups.find(g => normOf(g.sessionId) === norm)
      const updated: ApsisGroupSessionViewLike = existing
        ? { ...existing, ...(input.title !== undefined ? { title: input.title } : {}) }
        : makeRoomView(input.sessionId, { ...(input.title !== undefined ? { title: input.title } : {}) })
      revision += 1
      groupStore.set({
        ...current,
        revision,
        groups: existing
          ? current.groups.map(g => (normOf(g.sessionId) === norm ? updated : g))
          : [...current.groups, updated],
      })
      return updated
    },
  )

  const openGroup = vi.fn(async (sessionId: string): Promise<ApsisGroupSessionViewLike> => {
    openGroupCalls.push(sessionId)
    const norm = normOf(sessionId)
    const current = groupStore.getSnapshot()
    const existing = current.groups.find(g => normOf(g.sessionId) === norm)
    const woken: ApsisGroupSessionViewLike = existing
      ? { ...existing, state: 'loaded' }
      : makeRoomView(sessionId, { state: 'loaded' })
    revision += 1
    groupStore.set({
      ...current,
      revision,
      groups: existing
        ? current.groups.map(g => (normOf(g.sessionId) === norm ? woken : g))
        : [...current.groups, woken],
    })
    return woken
  })

  const getMessages = vi.fn(async (sessionId: string) => {
    getMessagesCalls.push(sessionId)
    const norm = normOf(sessionId)
    return {
      sessionId,
      messages: messagesByNorm.get(norm) ?? [],
      hasMore: false,
      nextBeforeSeq: null,
    }
  })

  const subscribeRoomStream = vi.fn(
    (
      sessionId: string,
      onEvent: (event: ApsisGroupRoomStreamEventLike) => void,
      subOpts?: { readonly onError?: (err: unknown) => void },
    ) => {
      const norm = normOf(sessionId)
      const unsub = vi.fn<() => void>()
      const ctrl: StreamController = {
        sessionId,
        onEvent,
        onError: subOpts?.onError,
        unsub,
      }
      const list = streamsByNorm.get(norm) ?? []
      list.push(ctrl)
      streamsByNorm.set(norm, list)
      return unsub
    },
  )

  const sendMessage = vi.fn(async (input: { readonly sessionId: string; readonly text?: string }) => {
    sendMessageCalls.push({ sessionId: input.sessionId, text: input.text })
    return {
      accepted: true,
      sessionId: input.sessionId,
      messageId: `u-${String(sendMessageCalls.length)}`,
      seq: sendMessageCalls.length,
      turn: 1,
    }
  })

  const retrySpeaker = vi.fn(async (input: { readonly sessionId: string; readonly messageId?: string }) => {
    retrySpeakerCalls.push({ sessionId: input.sessionId, messageId: input.messageId })
    return {
      accepted: true,
      sessionId: input.sessionId,
      turn: 2,
      agentId: 'critic',
      retryOfMessageId: input.messageId,
      mode: 'direct' as const,
    }
  })

  let activeGroupClient: ApsisGroupChatClientLike | undefined = {
    store: groupStore,
    openGroup,
    getMessages,
    subscribeRoomStream,
    sendMessage,
    retrySpeaker,
    updateRoster,
    async refresh() {},
  }
  const groupClient = activeGroupClient
  const profileClient = makeProfileClient()

  const ctx: LiveLoungeContextLike = {
    get(name: string) {
      if (name === 'apsisGroupChatClient') return activeGroupClient
      if (name === 'apsisAgentProfileClient') return profileClient
      return undefined
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'internal/service') {
        const fn = () => listener()
        serviceListeners.add(fn)
        return () => {
          serviceListeners.delete(fn)
        }
      }
      return () => {}
    },
  }

  return {
    ctx,
    groupStore,
    groupClient,
    streamsByNorm,
    messagesByNorm,
    openGroup,
    openGroupCalls,
    getMessages,
    getMessagesCalls,
    subscribeRoomStream,
    sendMessage,
    sendMessageCalls,
    retrySpeaker,
    retrySpeakerCalls,
    updateRoster,
    setGroupClientEnabled(enabled: boolean) {
      activeGroupClient = enabled ? groupClient : undefined
      for (const fn of [...serviceListeners]) fn()
    },
    replaceGroupClient(nextClient: ApsisGroupChatClientLike | undefined) {
      activeGroupClient = nextClient
      for (const fn of [...serviceListeners]) fn()
    },
    pushGroups(groups: readonly ApsisGroupSessionViewLike[], extra?: Partial<ApsisGroupChatSnapshotLike>) {
      revision += 1
      groupStore.set({
        ...groupStore.getSnapshot(),
        groups: [...groups],
        revision,
        ...extra,
      })
    },
  }
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

// ---------------------------------------------------------------------------
// Pure-Node Interactive DOM Harness (mirrors lounge-page.test.tsx)
// ---------------------------------------------------------------------------

interface FakeEventInit {
  readonly bubbles?: boolean
  readonly cancelable?: boolean
  readonly key?: string
  readonly code?: string
  readonly keyCode?: number
  readonly isComposing?: boolean
  readonly relatedTarget?: unknown
  readonly dataTransfer?: {
    readonly types?: readonly string[]
    readonly files?: readonly unknown[]
    dropEffect?: string
  }
}

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  relatedTarget: unknown
  dataTransfer?: {
    readonly types?: readonly string[]
    readonly files?: readonly unknown[]
    dropEffect?: string
  }
  key: string
  code: string
  keyCode: number
  isComposing: boolean
  preventDefault(): void
  stopPropagation(): void
}

function createFakeEvent(type: string, init?: FakeEventInit): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    target: null,
    currentTarget: null,
    relatedTarget: init?.relatedTarget ?? null,
    ...(init?.dataTransfer ? { dataTransfer: init.dataTransfer } : {}),
    key: init?.key ?? '',
    code: init?.code ?? '',
    keyCode: init?.keyCode ?? 0,
    isComposing: Boolean(init?.isComposing),
    preventDefault() {
      if (evt.cancelable) evt.defaultPrevented = true
    },
    stopPropagation() {
      evt.propagationStopped = true
    },
  }
  return evt
}

function createInteractiveDom(initialClientWidth = 760) {
  let rootClientWidth = initialClientWidth
  const resizeObservers = new Set<{
    readonly cb: (entries: unknown[]) => void
    readonly targets: Set<FakeElement>
  }>()

  function matchSingleSelector(el: FakeElement, sel: string): boolean {
    const s = sel.trim()
    if (!s) return false
    let rest = s
    const tagMatch = /^([a-z0-9-]+)/i.exec(rest)
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    while (rest.length > 0) {
      if (rest.startsWith('[')) {
        const closeIdx = rest.indexOf(']')
        if (closeIdx === -1) return false
        const body = rest.slice(1, closeIdx)
        const eqIdx = body.indexOf('=')
        if (eqIdx === -1) {
          if (!el.hasAttribute(body.trim())) return false
        } else {
          const name = body.slice(0, eqIdx).trim()
          let expected = body.slice(eqIdx + 1).trim()
          if (
            (expected.startsWith('"') && expected.endsWith('"')) ||
            (expected.startsWith("'") && expected.endsWith("'"))
          ) {
            expected = expected.slice(1, -1)
          }
          if (el.getAttribute(name) !== expected) return false
        }
        rest = rest.slice(closeIdx + 1)
        continue
      }
      if (rest.startsWith('.')) {
        const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest)
        if (!clsMatch) return false
        if (!el.className.split(/\s+/).includes(clsMatch[1]!)) return false
        rest = rest.slice(clsMatch[0].length)
        continue
      }
      return false
    }
    return true
  }

  function matchesSelector(el: FakeElement, selector: string): boolean {
    return selector.split(',').some(part => {
      const tokens = part.trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 1) return matchSingleSelector(el, tokens[0]!)
      if (!matchSingleSelector(el, tokens[tokens.length - 1]!)) return false
      let cur = el.parentElement
      let idx = tokens.length - 2
      while (cur && idx >= 0) {
        if (matchSingleSelector(cur, tokens[idx]!)) idx -= 1
        cur = cur.parentElement
      }
      return idx < 0
    })
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument | null
    private listeners = new Map<string, Set<(e: FakeEvent) => void>>()

    constructor(nodeType: number, ownerDocument: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
    }

    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
    }
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      if (!ref) {
        this.childNodes.push(child)
        return child
      }
      const idx = this.childNodes.indexOf(ref)
      if (idx === -1) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx !== -1) this.childNodes.splice(idx, 1)
      child.parentNode = null
      return child
    }
    remove(): void {
      if (this.parentNode) {
        this.parentNode.removeChild(this)
      }
    }
    contains(other: unknown): boolean {
      let cur = other as FakeNode | null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    addEventListener(type: string, fn: (e: FakeEvent) => void): void {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (e: FakeEvent) => void): void {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(event: FakeEvent): boolean {
      if (event.target === null) event.target = this
      let cur: FakeNode | null = this
      while (cur) {
        event.currentTarget = cur
        const set = cur.listeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (!event.bubbles || event.propagationStopped) break
        cur = cur.parentNode
      }
      return !event.defaultPrevented
    }
  }

  class FakeText extends FakeNode {
    nodeValue: string
    constructor(text: string, ownerDocument: FakeDocument) {
      super(3, ownerDocument)
      this.nodeValue = text
    }
    get data(): string {
      return this.nodeValue
    }
    set data(v: string) {
      this.nodeValue = String(v)
    }
    get textContent(): string {
      return this.nodeValue
    }
    set textContent(v: string) {
      this.nodeValue = String(v)
    }
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly nodeName: string
    readonly namespaceURI: string
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, unknown> & {
      setProperty(k: string, v: string): void
      removeProperty(k: string): void
      getPropertyValue(k: string): string
    }
    private _value = ''
    private _checked = false
    private readonly ieListeners = new Map<
      string,
      Set<(e: FakeEvent & { propertyName?: string }) => void>
    >()
    selected = false
    scrollTop = 0
    scrollHeight = 400
    clientHeight = 400
    selectionStart = 0
    selectionEnd = 0
    files: unknown[] | null = null
    oninput: unknown = null
    onchange: unknown = null

    constructor(tagName: string, ownerDocument: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, ownerDocument)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
      const styleMap = new Map<string, string>()
      this.style = new Proxy(
        {
          setProperty(k: string, v: string) {
            styleMap.set(k, v)
          },
          removeProperty(k: string) {
            styleMap.delete(k)
          },
          getPropertyValue(k: string) {
            return styleMap.get(k) ?? ''
          },
        } as Record<string, unknown> & {
          setProperty(k: string, v: string): void
          removeProperty(k: string): void
          getPropertyValue(k: string): string
        },
        {
          set(target, prop, val) {
            if (typeof prop === 'string') {
              styleMap.set(prop, String(val))
              target[prop] = val
            }
            return true
          },
        },
      )
    }

    get clientWidth(): number {
      return rootClientWidth
    }
    get id(): string {
      return this.attributes.get('id') ?? ''
    }
    set id(v: string) {
      this.attributes.set('id', String(v))
    }
    get className(): string {
      return this.attributes.get('class') ?? ''
    }
    set className(v: string) {
      this.attributes.set('class', String(v))
    }
    get value(): string {
      if (this.tagName === 'SELECT') {
        const selectedOpt = this.options.find(opt => opt.selected)
        if (selectedOpt) return selectedOpt.value
      }
      return this._value
    }
    set value(v: string) {
      this._value = String(v)
      this.attributes.set('value', this._value)
      if (this.tagName === 'SELECT') {
        for (const opt of this.options) {
          opt.selected = opt.value === this._value
        }
      }
      this.selectionStart = this._value.length
      this.selectionEnd = this._value.length
    }
    get defaultValue(): string {
      return this._value
    }
    set defaultValue(v: string) {
      this._value = String(v)
    }
    get checked(): boolean {
      return this._checked
    }
    set checked(v: boolean) {
      this._checked = Boolean(v)
    }
    get defaultChecked(): boolean {
      return this._checked
    }
    set defaultChecked(v: boolean) {
      this._checked = Boolean(v)
    }
    get options(): FakeElement[] {
      return this.querySelectorAll('option')
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      const explicit = this.attributes.get('type')
      if (explicit) return explicit
      if (this.tagName === 'INPUT') return 'text'
      if (this.tagName === 'BUTTON') return 'submit'
      return ''
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
    }
    setSelectionRange(start: number, end: number): void {
      this.selectionStart = start
      this.selectionEnd = end
    }
    scrollTo(opts?: { readonly top?: number }): void {
      if (opts && typeof opts.top === 'number') {
        this.scrollTop = opts.top
      }
    }
    getContext(): null {
      return null
    }
    get textContent(): string {
      return this.childNodes
        .map(n =>
          n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : '',
        )
        .join('')
    }
    set textContent(v: string) {
      this.childNodes = []
      if (v) this.appendChild(new FakeText(String(v), this.ownerDocument!))
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, String(value))
      if (name === 'value') this._value = String(value)
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name)
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (matchesSelector(cur, selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const result: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSelector(child, selector)) result.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return result
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('focus', { bubbles: false }))
    }
    blur(): void {
      if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = null
      this.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('blur', { bubbles: false }))
    }
    attachEvent(name: string, fn: (e: FakeEvent & { propertyName?: string }) => void): void {
      let set = this.ieListeners.get(name)
      if (!set) {
        set = new Set()
        this.ieListeners.set(name, set)
      }
      set.add(fn)
    }
    detachEvent(name: string, fn: (e: FakeEvent & { propertyName?: string }) => void): void {
      this.ieListeners.get(name)?.delete(fn)
    }
    emitPropertyChange(propertyName: string): void {
      const set = this.ieListeners.get('onpropertychange')
      if (!set) return
      const evt = Object.assign(createFakeEvent('propertychange', { bubbles: true }), {
        propertyName,
        target: this,
      })
      for (const fn of [...set]) fn(evt)
    }
    click(): void {
      if (this.disabled) return
      const clickEvt = createFakeEvent('click', { bubbles: true, cancelable: true })
      this.dispatchEvent(clickEvt)
    }
    getBoundingClientRect() {
      return {
        left: 100,
        top: 80,
        width: rootClientWidth,
        height: 480,
        right: 100 + rootClientWidth,
        bottom: 560,
      }
    }
  }

  class FakeResizeObserver {
    private readonly record: { readonly cb: (entries: unknown[]) => void; readonly targets: Set<FakeElement> }
    constructor(cb: (entries: unknown[]) => void) {
      this.record = { cb, targets: new Set() }
      resizeObservers.add(this.record)
    }
    observe(target: FakeElement): void {
      this.record.targets.add(target)
    }
    disconnect(): void {
      this.record.targets.clear()
      resizeObservers.delete(this.record)
    }
  }

  const storageMap = new Map<string, string>()
  const fakeLocalStorage = {
    getItem: (key: string) => (storageMap.has(key) ? storageMap.get(key)! : null),
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value))
    },
    removeItem: (key: string) => {
      storageMap.delete(key)
    },
    clear: () => {
      storageMap.clear()
    },
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
    hidden = false
    readonly windowListeners = new Map<string, Set<(e: FakeEvent) => void>>()
    readonly windowCaptureListeners = new Map<string, Set<(e: FakeEvent) => void>>()
    readonly defaultView: Record<string, unknown>

    constructor() {
      super(9, null)
      this.ownerDocument = this
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)

      const winListeners = this.windowListeners
      const winCaptureListeners = this.windowCaptureListeners
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        localStorage: fakeLocalStorage,
        ResizeObserver: FakeResizeObserver,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLButtonElement: FakeElement,
        HTMLFormElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        CompositionEvent: class CompositionEvent {},
        addEventListener(
          type: string,
          fn: (e: FakeEvent) => void,
          options?: boolean | { capture?: boolean },
        ) {
          const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
          const map = capture ? winCaptureListeners : winListeners
          let set = map.get(type)
          if (!set) {
            set = new Set()
            map.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(
          type: string,
          fn: (e: FakeEvent) => void,
          options?: boolean | { capture?: boolean },
        ) {
          const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
          const map = capture ? winCaptureListeners : winListeners
          map.get(type)?.delete(fn)
        },
        dispatchEvent(evt: FakeEvent) {
          const cap = winCaptureListeners.get(evt.type)
          if (cap) {
            for (const fn of [...cap]) {
              fn(evt)
              if (evt.propagationStopped) return !evt.defaultPrevented
            }
          }
          const set = winListeners.get(evt.type)
          if (set) {
            for (const fn of [...set]) fn(evt)
          }
          return !evt.defaultPrevented
        },
        getComputedStyle: () => ({
          color: 'rgb(235, 233, 227)',
          minHeight: '',
          maxHeight: '',
          getPropertyValue: () => '',
        }),
        matchMedia: (query: string) => ({
          matches: /prefers-reduced-motion:\s*reduce/i.test(query),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
      }
    }

    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this)
    }
    createElementNS(ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this, ns)
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this)
    }
    getElementById(id: string): FakeElement | null {
      return this.querySelector(`[id="${id}"]`)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
  }

  const doc = new FakeDocument()
  const win = doc.defaultView

  function changeInputValue(el: FakeElement, nextValue: string, caret?: number): void {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    el.value = nextValue
    const pos = typeof caret === 'number' ? caret : nextValue.length
    el.selectionStart = pos
    el.selectionEnd = pos
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  function setContainerWidth(nextWidth: number): void {
    rootClientWidth = nextWidth
    for (const ro of [...resizeObservers]) {
      ro.cb([])
    }
  }

  return {
    doc,
    win,
    FakeNode,
    FakeElement,
    FakeResizeObserver,
    changeInputValue,
    setContainerWidth,
    dispatchKeyDown(target: FakeElement, init: FakeEventInit): FakeEvent {
      const evt = createFakeEvent('keydown', { bubbles: true, cancelable: true, ...init })
      target.dispatchEvent(evt)
      return evt
    },
    dispatchWindowKeyDown(init: FakeEventInit): FakeEvent {
      const evt = createFakeEvent('keydown', { bubbles: true, cancelable: true, ...init })
      ;(win.dispatchEvent as (e: FakeEvent) => boolean)(evt)
      return evt
    },
  }
}

async function withMountedDom<T>(
  run: (
    env: ReturnType<typeof createInteractiveDom> & {
      readonly container: ReturnType<typeof createInteractiveDom>['doc']['body']
      readonly root: Root
    },
  ) => Promise<T> | T,
  initialWidth = 760,
): Promise<T> {
  const env = createInteractiveDom(initialWidth)
  const g = globalThis as Record<string, unknown>
  const prev = {
    window: g.window,
    document: g.document,
    ResizeObserver: g.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    Node: g.Node,
    HTMLElement: g.HTMLElement,
    Element: g.Element,
    HTMLInputElement: g.HTMLInputElement,
    HTMLTextAreaElement: g.HTMLTextAreaElement,
    HTMLSelectElement: g.HTMLSelectElement,
    HTMLButtonElement: g.HTMLButtonElement,
    HTMLFormElement: g.HTMLFormElement,
  }

  Object.assign(g, {
    window: env.win,
    document: env.doc,
    ResizeObserver: env.FakeResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    Node: env.FakeNode,
    HTMLElement: env.FakeElement,
    Element: env.FakeElement,
    HTMLInputElement: env.FakeElement,
    HTMLTextAreaElement: env.FakeElement,
    HTMLSelectElement: env.FakeElement,
    HTMLButtonElement: env.FakeElement,
    HTMLFormElement: env.FakeElement,
  })

  const container = env.doc.createElement('div')
  env.doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  try {
    return await run({ ...env, container, root })
  } finally {
    act(() => {
      root.unmount()
    })
    Object.assign(g, prev)
  }
}

const activeAdapters: LoungeAdapter[] = []

function makeMockAdapter(options: MockLoungeAdapterOptions = {}): LoungeAdapter {
  const adapter = createMockLoungeAdapter({
    initialLocale: 'en',
    nowMs: LOUNGE_MOCK_FIXED_NOW_MS,
    ...options,
  })
  activeAdapters.push(adapter)
  return adapter
}

afterEach(() => {
  while (activeAdapters.length > 0) {
    activeAdapters.pop()?.dispose()
  }
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Multi-Room Ref-Counted Live Lounge Adapter (`retainRoom`, `reconnectRoom`)
// ---------------------------------------------------------------------------

describe('createLiveLoungeAdapter — Multi-room ref-counted retention', () => {
  it('streams multiple retained rooms concurrently without mutating Focus activeRoomId or tearing down retained streams on selectRoom', async () => {
    const harness = makeMultiRoomLiveHarness([
      makeRoomView('room_a'),
      makeRoomView('room_b'),
      makeRoomView('room_c'),
      makeRoomView('room_d'),
    ])
    harness.messagesByNorm.set('room_a', [
      { id: 'm-a1', seq: 1, role: 'user', text: 'Hello A', createdAt: '2026-12-03T11:00:00.000Z' },
    ])
    harness.messagesByNorm.set('room_b', [
      { id: 'm-b1', seq: 1, role: 'user', text: 'Hello B', createdAt: '2026-12-03T11:00:00.000Z' },
    ])

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    // Retain two Atlas rooms concurrently; Focus activeRoomId stays null.
    const releaseA = adapter.retainRoom('s_room_a')
    const releaseB = adapter.retainRoom('room_b')
    await flushMicrotasks()

    expect(adapter.state.getSnapshot().activeRoomId).toBeNull()
    expect(harness.streamsByNorm.get('room_a')).toHaveLength(1)
    expect(harness.streamsByNorm.get('room_b')).toHaveLength(1)
    expect(adapter.state.getSnapshot().timelines['room_a']?.messages.map(m => m.text)).toEqual(['Hello A'])
    expect(adapter.state.getSnapshot().timelines['room_b']?.messages.map(m => m.text)).toEqual(['Hello B'])

    // Focus Lounge navigates room_c -> room_d -> null:
    // room_c's unretained Focus stream disconnects on switch, while retained room_a and room_b stay alive!
    await adapter.selectRoom('room_c')
    expect(harness.streamsByNorm.get('room_c')).toHaveLength(1)
    const streamC = harness.streamsByNorm.get('room_c')![0]!

    await adapter.selectRoom('room_d')
    expect(streamC.unsub).toHaveBeenCalledTimes(1)
    expect(harness.streamsByNorm.get('room_a')![0]!.unsub).not.toHaveBeenCalled()
    expect(harness.streamsByNorm.get('room_b')![0]!.unsub).not.toHaveBeenCalled()

    // Concurrent streaming deltas into both retained rooms never cross-clobber.
    harness.streamsByNorm.get('room_a')![0]!.onEvent({
      type: 'stream_start',
      sessionId: 'room_a',
      attemptId: 'att-a1',
      agentId: 'architect',
      displayName: 'Architect',
      relayHop: 1,
    })
    harness.streamsByNorm.get('room_a')![0]!.onEvent({
      type: 'stream_delta',
      sessionId: 'room_a',
      attemptId: 'att-a1',
      agentId: 'architect',
      deltaText: 'Draft in A',
    })
    harness.streamsByNorm.get('room_b')![0]!.onEvent({
      type: 'stream_start',
      sessionId: 'room_b',
      attemptId: 'att-b1',
      agentId: 'critic',
      displayName: 'Critic',
      relayHop: 1,
    })
    harness.streamsByNorm.get('room_b')![0]!.onEvent({
      type: 'stream_delta',
      sessionId: 'room_b',
      attemptId: 'att-b1',
      agentId: 'critic',
      deltaText: 'Draft in B',
    })

    const snap = adapter.state.getSnapshot()
    expect(snap.timelines['room_a']?.liveDrafts[0]?.text).toBe('Draft in A')
    expect(snap.timelines['room_b']?.liveDrafts[0]?.text).toBe('Draft in B')

    // Sending message & retrying speaker on retained room_b while Focus is on room_d reuses room_b's SSE without refetching or tearing down room_d.
    const getCountBefore = harness.getMessagesCalls.length
    await adapter.sendMessage({ sessionId: 'room_b', text: 'Ping B from Atlas' })
    await adapter.retrySpeaker?.('room_b', { messageId: 'm-b1', agentId: 'critic' })
    expect(harness.sendMessageCalls).toEqual([{ sessionId: 'room_b', text: 'Ping B from Atlas' }])
    expect(harness.retrySpeakerCalls).toEqual([{ sessionId: 'room_b', messageId: 'm-b1' }])
    expect(harness.getMessagesCalls.length).toBe(getCountBefore)
    expect(harness.streamsByNorm.get('room_d')![0]!.unsub).not.toHaveBeenCalled()

    // selectRoom(null) drops unretained room_d but preserves retained room_a and room_b.
    await adapter.selectRoom(null)
    expect(harness.streamsByNorm.get('room_d')![0]!.unsub).toHaveBeenCalledTimes(1)
    expect(harness.streamsByNorm.get('room_a')![0]!.unsub).not.toHaveBeenCalled()
    expect(harness.streamsByNorm.get('room_b')![0]!.unsub).not.toHaveBeenCalled()

    releaseA()
    releaseB()
    expect(harness.streamsByNorm.get('room_a')![0]!.unsub).toHaveBeenCalledTimes(1)
    expect(harness.streamsByNorm.get('room_b')![0]!.unsub).toHaveBeenCalledTimes(1)
  })

  it('ref-counts shared subscriptions across prefix variance, idempotent release, and Focus overlap', async () => {
    const harness = makeMultiRoomLiveHarness([makeRoomView('room_shared'), makeRoomView('room_other')])
    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const release1 = adapter.retainRoom('room_shared')
    const release2 = adapter.retainRoom('s_room_shared')
    await flushMicrotasks()

    expect(harness.streamsByNorm.get('room_shared')).toHaveLength(1)
    expect(harness.getMessagesCalls).toEqual(['room_shared'])

    // Idempotent release1 called twice decrements refCount only once (2 -> 1); stream stays open.
    release1()
    release1()
    const sharedStream = harness.streamsByNorm.get('room_shared')![0]!
    expect(sharedStream.unsub).not.toHaveBeenCalled()

    // Focus Lounge selects the same room (zero duplicate SSE socket).
    await adapter.selectRoom('room_shared')
    expect(harness.streamsByNorm.get('room_shared')).toHaveLength(1)

    // Releasing last floating window (refCount 1 -> 0) keeps stream alive because Focus still points here.
    release2()
    release2()
    expect(sharedStream.unsub).not.toHaveBeenCalled()

    // Switching Focus away now tears down room_shared cleanly.
    await adapter.selectRoom('room_other')
    expect(sharedStream.unsub).toHaveBeenCalledTimes(1)
  })

  it('wakes cold indexed rooms both immediately and when room list arrives asynchronously after retainRoom', async () => {
    const harness = makeMultiRoomLiveHarness(
      [makeRoomView('cold_immediate', { state: 'indexed' })],
      { indexReady: false },
    )
    harness.messagesByNorm.set('cold_immediate', [
      { id: 'ci-1', seq: 1, role: 'user', text: 'Immediate cold msg', createdAt: '2026-12-03T11:00:00.000Z' },
    ])
    harness.messagesByNorm.set('cold_async', [
      { id: 'ca-1', seq: 1, role: 'user', text: 'Async cold msg', createdAt: '2026-12-03T11:00:00.000Z' },
    ])

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    // 1. Immediate cold room already in snapshot
    const releaseImm = adapter.retainRoom('cold_immediate')
    // 2. Async cold room not yet in snapshot when retainRoom is called
    const releaseAsync = adapter.retainRoom('s_cold_async')
    await flushMicrotasks()

    expect(harness.openGroupCalls).toEqual(['cold_immediate'])
    expect(harness.streamsByNorm.get('cold_immediate')).toHaveLength(1)
    expect(harness.streamsByNorm.get('cold_async')).toBeUndefined()
    expect(adapter.state.getSnapshot().timelines['cold_immediate']?.messages[0]?.text).toBe(
      'Immediate cold msg',
    )

    // Now the room list snapshot arrives asynchronously with cold_async (`state: 'indexed'`).
    harness.pushGroups(
      [
        makeRoomView('cold_immediate', { state: 'loaded' }),
        makeRoomView('cold_async', { state: 'indexed' }),
      ],
      { indexReady: true },
    )
    await flushMicrotasks()

    expect(harness.openGroupCalls).toEqual(['cold_immediate', 'cold_async'])
    expect(harness.streamsByNorm.get('cold_async')).toHaveLength(1)
    expect(adapter.state.getSnapshot().timelines['cold_async']?.messages[0]?.text).toBe(
      'Async cold msg',
    )

    // 3. Hot-disable + hot-rebind preserves refCount and auto-reconnects retained rooms!
    harness.setGroupClientEnabled(false)
    expect(harness.streamsByNorm.get('cold_immediate')![0]!.unsub).toHaveBeenCalledTimes(1)
    expect(harness.streamsByNorm.get('cold_async')![0]!.unsub).toHaveBeenCalledTimes(1)

    harness.setGroupClientEnabled(true)
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('cold_immediate')).toHaveLength(2)
    expect(harness.streamsByNorm.get('cold_async')).toHaveLength(2)

    // 4. dispose() tears down all retained streams; later release / retain calls are safe no-ops.
    adapter.dispose()
    expect(harness.streamsByNorm.get('cold_immediate')![1]!.unsub).toHaveBeenCalledTimes(1)
    expect(harness.streamsByNorm.get('cold_async')![1]!.unsub).toHaveBeenCalledTimes(1)

    releaseImm()
    releaseAsync()
    const noopRelease = adapter.retainRoom('cold_immediate')
    noopRelease()
    expect(harness.streamsByNorm.get('cold_immediate')).toHaveLength(2)
  })

  it('never leaks an EventSource when released before cold openGroup resolves, and recovers terminal stream close via reconnectRoom', async () => {
    const harness = makeMultiRoomLiveHarness([
      makeRoomView('cold_abort', { state: 'indexed' }),
      makeRoomView('room_recover', { state: 'loaded' }),
    ])
    let resolveOpen!: (v: ApsisGroupSessionViewLike) => void
    harness.openGroup.mockImplementationOnce(
      () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveOpen = resolve
        }),
    )

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    // Release while cold openGroup is still pending -> must NOT subscribe after open resolves.
    const releaseAbort = adapter.retainRoom('cold_abort')
    releaseAbort()
    resolveOpen(makeRoomView('cold_abort', { state: 'loaded' }))
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('cold_abort')).toBeUndefined()

    // Terminal SSE close marks streamClosed without losing refCount or spinning on snapshot ticks.
    const releaseRecover = adapter.retainRoom('room_recover')
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('room_recover')).toHaveLength(1)

    const closedErr = Object.assign(new Error('stream closed'), {
      code: 'APSIS_GROUP_STREAM_CLOSED',
    })
    harness.streamsByNorm.get('room_recover')![0]!.onError?.(closedErr)
    expect(adapter.state.getSnapshot().timelines['room_recover']?.streamClosed).toBe(true)

    // Unrelated snapshot tick does NOT auto-spin a terminally closed stream.
    harness.pushGroups([makeRoomView('room_recover', { title: 'Updated Title' })])
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('room_recover')).toHaveLength(1)

    // Explicit reconnectRoom rebinds stream & reloads messages without touching Focus activeRoomId.
    await adapter.reconnectRoom?.('room_recover')
    expect(harness.streamsByNorm.get('room_recover')).toHaveLength(2)
    expect(adapter.state.getSnapshot().timelines['room_recover']?.streamClosed).toBe(false)
    expect(adapter.state.getSnapshot().activeRoomId).toBeNull()

    releaseRecover()
    expect(harness.streamsByNorm.get('room_recover')![1]!.unsub).toHaveBeenCalledTimes(1)
  })

  it('[UX6-P1-02] decouples SSE ownership from inFlightHydrations so release-then-remount during getMessages immediately re-binds SSE', async () => {
    const harness = makeMultiRoomLiveHarness([makeRoomView('room_race')])
    let resolveMessages!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMessages = resolve
        }),
    )

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    // 1. Mount & retain room_race while getMessages is still pending.
    const release1 = adapter.retainRoom('room_race')
    expect(harness.streamsByNorm.get('room_race')).toHaveLength(1)
    expect(harness.getMessages).toHaveBeenCalledTimes(1)

    // 2. Unmount/release BEFORE getMessages settles -> tears down SSE #1 while inFlightHydrations stays active.
    release1()
    expect(harness.streamsByNorm.get('room_race')![0]!.unsub).toHaveBeenCalledTimes(1)

    // 3. Re-mount BEFORE getMessages settles -> MUST immediately attach SSE #2 (never stuck at 0 streams!).
    const release2 = adapter.retainRoom('room_race')
    expect(harness.streamsByNorm.get('room_race')).toHaveLength(2)
    expect(harness.streamsByNorm.get('room_race')![1]!.unsub).not.toHaveBeenCalled()

    // 4. First getMessages resolves -> populates messages and keeps SSE #2 alive.
    resolveMessages({
      sessionId: 'room_race',
      messages: [
        { id: 'm-r1', seq: 1, role: 'user', text: 'Hydrated after remount', createdAt: '2026-12-03T11:00:00.000Z' },
      ],
      hasMore: false,
      nextBeforeSeq: null,
    })
    await flushMicrotasks()

    expect(adapter.state.getSnapshot().timelines['room_race']?.messages.map(m => m.text)).toEqual([
      'Hydrated after remount',
    ])
    expect(harness.streamsByNorm.get('room_race')![1]!.unsub).not.toHaveBeenCalled()

    release2()
    expect(harness.streamsByNorm.get('room_race')![1]!.unsub).toHaveBeenCalledTimes(1)
  })

  it('[UX6-P1-03] prevents late reconnectRoom and sendMessage-after-updateRoster from resurrecting unretained SSE streams, and bounds ephemeral sends', async () => {
    const harness = makeMultiRoomLiveHarness([
      makeRoomView('cold_reconnect', { state: 'indexed' }),
      makeRoomView('room_update_close', { state: 'loaded' }),
      makeRoomView('room_direct_ephemeral', { state: 'loaded' }),
    ])

    let resolveColdOpen!: (v: ApsisGroupSessionViewLike) => void
    harness.openGroup.mockImplementationOnce(
      () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveColdOpen = resolve
        }),
    )

    let resolveRosterUpdate!: (v: ApsisGroupSessionViewLike) => void
    harness.updateRoster.mockImplementationOnce(
      () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveRosterUpdate = resolve
        }),
    )

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    // Case 1: Cold room reconnectRoom (forceRefresh) while floating window closes before openGroup resolves.
    const releaseCold = adapter.retainRoom('cold_reconnect')
    const reconnectPromise = adapter.reconnectRoom!('cold_reconnect')
    releaseCold()
    resolveColdOpen(makeRoomView('cold_reconnect', { state: 'loaded' }))
    await reconnectPromise
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('cold_reconnect')).toBeUndefined()

    // Case 2: sendMessage waiting on in-flight updateRoster while floating window closes (`activeRoomId === null`).
    const releaseUpdateClose = adapter.retainRoom('room_update_close')
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('room_update_close')).toHaveLength(1)
    const updatePromise = adapter.updateRoom({ sessionId: 'room_update_close', title: 'Renamed' })
    const sendPromise = adapter.sendMessage({ sessionId: 'room_update_close', text: 'Send before close' })
    await flushMicrotasks(2)
    // Window closes while sendMessage is awaiting updateRoster -> SSE #1 disconnects.
    releaseUpdateClose()
    expect(harness.streamsByNorm.get('room_update_close')![0]!.unsub).toHaveBeenCalledTimes(1)
    resolveRosterUpdate(makeRoomView('room_update_close', { title: 'Renamed', state: 'loaded' }))
    await Promise.all([updatePromise, sendPromise])
    await flushMicrotasks()
    // MUST NOT have opened SSE #2 after window closed!
    expect(harness.streamsByNorm.get('room_update_close')).toHaveLength(1)

    // Case 3: Direct programmatic send on an unretained room opens a bounded ephemeral stream and tears it down once relay goes idle.
    await adapter.sendMessage({ sessionId: 'room_direct_ephemeral', text: 'Direct ping' })
    expect(harness.streamsByNorm.get('room_direct_ephemeral')).toHaveLength(1)
    const ephStream = harness.streamsByNorm.get('room_direct_ephemeral')![0]!
    expect(ephStream.unsub).not.toHaveBeenCalled()
    ephStream.onEvent({
      type: 'relay_phase',
      sessionId: 'room_direct_ephemeral',
      relay: { phase: 'speaking', thinkingAgentId: 'architect', activeAttemptId: 'att-e1' },
    })
    expect(ephStream.unsub).not.toHaveBeenCalled()
    ephStream.onEvent({
      type: 'relay_phase',
      sessionId: 'room_direct_ephemeral',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })
    expect(ephStream.unsub).toHaveBeenCalledTimes(1)
  })

  it('[UX6-P1-04] releases SSE for hidden idle keep-alive tabs (5+ tabs <= 1 active stream), caps hidden busy streams <= 1, and silently catches up on re-activate', async () => {
    const rooms = [1, 2, 3, 4, 5, 6].map(n => makeRoomView(`tab_${String(n)}`))
    const harness = makeMultiRoomLiveHarness(rooms)
    harness.messagesByNorm.set('tab_1', [
      { id: 't1-m1', seq: 1, role: 'user', text: 'Tab 1 initial', createdAt: '2026-12-03T11:00:00.000Z' },
    ])
    harness.messagesByNorm.set('tab_2', [
      { id: 't2-m1', seq: 1, role: 'user', text: 'Tab 2 initial', createdAt: '2026-12-03T11:00:00.000Z' },
    ])

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const retainWithOpts = adapter.retainRoom as (
      id: string,
      opts?: LoungeRetainRoomOptions,
    ) => LoungeRetainRelease

    const countLiveStreams = (): number => {
      let live = 0
      for (const list of harness.streamsByNorm.values()) {
        for (const ctrl of list) {
          if (ctrl.unsub.mock.calls.length === 0) live += 1
        }
      }
      return live
    }

    // Open 6 Lounge tabs in 1 floating window: tab_1 active, tab_2..tab_6 hidden idle.
    const r1 = retainWithOpts('tab_1', { active: true })
    const r2 = retainWithOpts('tab_2', { active: false })
    const r3 = retainWithOpts('tab_3', { active: false })
    const r4 = retainWithOpts('tab_4', { active: false })
    const r5 = retainWithOpts('tab_5', { active: false })
    const r6 = retainWithOpts('tab_6', { active: false })
    await flushMicrotasks()

    expect(countLiveStreams()).toBe(1)
    expect(harness.streamsByNorm.get('tab_1')).toHaveLength(1)
    expect(harness.streamsByNorm.get('tab_2')).toBeUndefined()

    // Switch visible tab from tab_1 -> tab_2: idle tab_1 releases its SSE, tab_2 attaches & loads.
    r1.setActive?.(false)
    r2.setActive?.(true)
    await flushMicrotasks()

    expect(countLiveStreams()).toBe(1)
    expect(harness.streamsByNorm.get('tab_1')![0]!.unsub).toHaveBeenCalledTimes(1)
    expect(harness.streamsByNorm.get('tab_2')).toHaveLength(1)
    expect(adapter.state.getSnapshot().timelines['tab_1']?.messages.map(m => m.text)).toEqual([
      'Tab 1 initial',
    ])

    // While tab_1 is hidden, a new message lands on server; switching back catches up silently (loading stays false!).
    harness.messagesByNorm.set('tab_1', [
      { id: 't1-m1', seq: 1, role: 'user', text: 'Tab 1 initial', createdAt: '2026-12-03T11:00:00.000Z' },
      { id: 't1-m2', seq: 2, role: 'assistant', text: 'Missed while hidden', createdAt: '2026-12-03T11:01:00.000Z' },
    ])
    let sawLoadingFlash = false
    const unsubWatch = adapter.state.subscribe(() => {
      if (adapter.state.getSnapshot().timelines['tab_1']?.loading) {
        sawLoadingFlash = true
      }
    })
    r2.setActive?.(false)
    r1.setActive?.(true)
    await flushMicrotasks()
    unsubWatch()

    expect(sawLoadingFlash).toBe(false)
    expect(countLiveStreams()).toBe(1)
    expect(adapter.state.getSnapshot().timelines['tab_1']?.messages.map(m => m.text)).toEqual([
      'Tab 1 initial',
      'Missed while hidden',
    ])

    // Hidden busy tab keeps <= 1 background SSE socket and releases immediately when relay returns to idle.
    const tab1Stream2 = harness.streamsByNorm.get('tab_1')![1]!
    tab1Stream2.onEvent({
      type: 'relay_phase',
      sessionId: 'tab_1',
      relay: { phase: 'speaking', thinkingAgentId: 'architect', activeAttemptId: 'att-t1' },
    })
    r1.setActive?.(false)
    r2.setActive?.(true)
    await flushMicrotasks()
    expect(countLiveStreams()).toBe(2) // tab_2 active + tab_1 hidden busy
    expect(tab1Stream2.unsub).not.toHaveBeenCalled()

    // Start streaming on tab_2 too, then hide tab_2 & activate tab_3 -> hidden busy cap (<= 1) releases older hidden tab_1!
    const tab2Stream2 = harness.streamsByNorm.get('tab_2')![1]!
    tab2Stream2.onEvent({
      type: 'relay_phase',
      sessionId: 'tab_2',
      relay: { phase: 'speaking', thinkingAgentId: 'critic', activeAttemptId: 'att-t2' },
    })
    r2.setActive?.(false)
    r3.setActive?.(true)
    await flushMicrotasks()
    expect(countLiveStreams()).toBe(2) // tab_3 active + tab_2 (most recent hidden busy); tab_1 released!
    expect(tab1Stream2.unsub).toHaveBeenCalledTimes(1)
    expect(tab2Stream2.unsub).not.toHaveBeenCalled()

    // Once hidden busy tab_2 goes idle -> releases its SSE; still-busy hidden tab_1 reclaims the single background slot (<= 1).
    tab2Stream2.onEvent({
      type: 'relay_phase',
      sessionId: 'tab_2',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })
    expect(tab2Stream2.unsub).toHaveBeenCalledTimes(1)
    expect(countLiveStreams()).toBe(2) // tab_3 active + tab_1 (still speaking)

    // Once tab_1 also finishes streaming -> releases its SSE automatically, leaving only active tab_3!
    const tab1Stream3 = harness.streamsByNorm.get('tab_1')![2]!
    tab1Stream3.onEvent({
      type: 'relay_phase',
      sessionId: 'tab_1',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })
    expect(tab1Stream3.unsub).toHaveBeenCalledTimes(1)
    expect(countLiveStreams()).toBe(1)

    r1(); r2(); r3(); r4(); r5(); r6()
    expect(countLiveStreams()).toBe(0)
  })

  it('[P2-01] guards async store writes with serviceGeneration and cleanly tears down / rebinds on direct service instance replacement', async () => {
    const harnessA = makeMultiRoomLiveHarness([makeRoomView('room_gen')])
    let resolveStaleMessages!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: null
    }) => void
    harnessA.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveStaleMessages = resolve
        }),
    )

    const adapter = createLiveLoungeAdapter(harnessA.ctx)
    activeAdapters.push(adapter)

    const release = adapter.retainRoom('room_gen')
    expect(harnessA.streamsByNorm.get('room_gen')).toHaveLength(1)
    const oldStream = harnessA.streamsByNorm.get('room_gen')![0]!

    // Direct instance replacement (clientA -> clientB WITHOUT passing through null!).
    const harnessB = makeMultiRoomLiveHarness([makeRoomView('room_gen', { title: 'Fresh Client B' })])
    harnessB.messagesByNorm.set('room_gen', [
      { id: 'm-b-fresh', seq: 1, role: 'user', text: 'Fresh from B', createdAt: '2026-12-03T12:00:00.000Z' },
    ])
    harnessA.replaceGroupClient(harnessB.groupClient)
    await flushMicrotasks()

    // Old clientA stream MUST be torn down and clientB stream MUST be bound!
    expect(oldStream.unsub).toHaveBeenCalledTimes(1)
    expect(harnessB.streamsByNorm.get('room_gen')).toHaveLength(1)
    expect(adapter.state.getSnapshot().rooms[0]?.title).toBe('Fresh Client B')
    expect(adapter.state.getSnapshot().timelines['room_gen']?.messages.map(m => m.text)).toEqual([
      'Fresh from B',
    ])

    // Late getMessages response AND late SSE event from clientA MUST be discarded!
    resolveStaleMessages({
      sessionId: 'room_gen',
      messages: [
        { id: 'm-a-stale', seq: 99, role: 'user', text: 'STALE FROM A', createdAt: '2026-12-03T12:05:00.000Z' },
      ],
      hasMore: false,
      nextBeforeSeq: null,
    })
    oldStream.onEvent({
      type: 'message_committed',
      sessionId: 'room_gen',
      message: { id: 'm-a-sse', seq: 100, role: 'user', text: 'STALE SSE A', createdAt: '2026-12-03T12:06:00.000Z' },
    })
    await flushMicrotasks()

    expect(adapter.state.getSnapshot().timelines['room_gen']?.messages.map(m => m.text)).toEqual([
      'Fresh from B',
    ])

    release()
    expect(harnessB.streamsByNorm.get('room_gen')![0]!.unsub).toHaveBeenCalledTimes(1)
  })

  it('[R2-P1-01] rejects pre-submit sendMessage on serviceGeneration change (preserving composer draft & attachments) while resolving post-submit changes cleanly', async () => {
    const harnessA = makeMultiRoomLiveHarness([
      makeRoomView('room_presubmit_update', { state: 'loaded' }),
      makeRoomView('room_presubmit_cold', { state: 'indexed' }),
      makeRoomView('room_postsubmit', { state: 'loaded' }),
    ])

    let resolveRoster!: (v: ApsisGroupSessionViewLike) => void
    harnessA.updateRoster.mockImplementationOnce(
      () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveRoster = resolve
        }),
    )

    let resolveColdOpen!: (v: ApsisGroupSessionViewLike) => void
    harnessA.openGroup.mockImplementationOnce(
      () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveColdOpen = resolve
        }),
    )

    let resolvePostSend!: (v: {
      accepted: true
      sessionId: string
      messageId: string
      seq: number
      turn: number
    }) => void
    harnessA.sendMessage.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePostSend = resolve
        }),
    )

    const adapter = createLiveLoungeAdapter(harnessA.ctx)
    activeAdapters.push(adapter)

    // 1. Pre-submit service change while awaiting updateRoster -> MUST reject so composer restores draft!
    const updateP = adapter.updateRoom({ sessionId: 'room_presubmit_update', title: 'New' })
    const sendAfterUpdateP = adapter.sendMessage({
      sessionId: 'room_presubmit_update',
      text: 'Must not vanish',
    })
    await flushMicrotasks(2)
    harnessA.setGroupClientEnabled(false)
    resolveRoster(makeRoomView('room_presubmit_update', { title: 'New' }))
    await expect(updateP).resolves.toBeDefined()
    await expect(sendAfterUpdateP).rejects.toThrow(/unavailable/i)
    expect(harnessA.sendMessageCalls).toHaveLength(0)

    // Re-enable service for case 2
    harnessA.setGroupClientEnabled(true)
    await flushMicrotasks()

    // 2. Pre-submit service change while awaiting cold openGroup -> MUST reject without calling client.sendMessage!
    const sendColdP = adapter.sendMessage({
      sessionId: 'room_presubmit_cold',
      text: 'Cold unsent draft',
    })
    await flushMicrotasks(2)
    harnessA.setGroupClientEnabled(false)
    resolveColdOpen(makeRoomView('room_presubmit_cold', { state: 'loaded' }))
    await expect(sendColdP).rejects.toThrow(/unavailable/i)
    expect(harnessA.sendMessageCalls).toHaveLength(0)

    // Re-enable service for case 3
    harnessA.setGroupClientEnabled(true)
    await flushMicrotasks()

    // 3. Post-submit service change AFTER client.sendMessage was already submitted -> resolves cleanly (no duplicate retry!)
    const postSendP = adapter.sendMessage({
      sessionId: 'room_postsubmit',
      text: 'Already accepted by backend',
    })
    await flushMicrotasks(2)
    harnessA.setGroupClientEnabled(false)
    resolvePostSend({
      accepted: true,
      sessionId: 'room_postsubmit',
      messageId: 'u-post',
      seq: 1,
      turn: 1,
    })
    await expect(postSendP).resolves.toBeUndefined()
  })

  it('[R2-P1-02] enforces unified global SSE budget (<= 3) across 6 concurrent active rooms + Focus + busy priority, with snapshot catch-up', async () => {
    const rooms = ['focus_r', 'act_1', 'act_2', 'act_3', 'act_4', 'act_5', 'act_6'].map(id =>
      makeRoomView(id),
    )
    const harness = makeMultiRoomLiveHarness(rooms)
    for (const r of rooms) {
      harness.messagesByNorm.set(r.sessionId, [
        {
          id: `init-${r.sessionId}`,
          seq: 1,
          role: 'user',
          text: `Init ${r.sessionId}`,
          createdAt: '2026-12-03T11:00:00.000Z',
        },
      ])
    }

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const liveStreamRooms = (): string[] => {
      const live: string[] = []
      for (const [norm, list] of harness.streamsByNorm.entries()) {
        if (list.some(ctrl => ctrl.unsub.mock.calls.length === 0)) {
          live.push(norm)
        }
      }
      return live
    }

    // Retain 6 distinct ACTIVE floating windows simultaneously: live SSE MUST NEVER exceed 3!
    const releases: LoungeRetainRelease[] = []
    for (const id of ['act_1', 'act_2', 'act_3', 'act_4', 'act_5', 'act_6']) {
      releases.push(adapter.retainRoom(id) as LoungeRetainRelease)
      expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    }
    await flushMicrotasks()

    // Top 3 most recently activated rooms hold live SSE; all 6 still loaded their timelines!
    expect(liveStreamRooms().sort()).toEqual(['act_4', 'act_5', 'act_6'])
    for (const id of ['act_1', 'act_2', 'act_3', 'act_4', 'act_5', 'act_6']) {
      expect(adapter.state.getSnapshot().timelines[id]?.messages.map(m => m.text)).toEqual([
        `Init ${id}`,
      ])
    }

    // Focus selectRoom claims highest priority (Tier 0), keeping total live SSE <= 3!
    await adapter.selectRoom('focus_r')
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms().sort()).toEqual(['act_5', 'act_6', 'focus_r'])

    // Upstream snapshot activity on an over-budget visible room (`act_1`, no SSE) triggers silent catch-up!
    harness.messagesByNorm.set('act_1', [
      { id: 'init-act_1', seq: 1, role: 'user', text: 'Init act_1', createdAt: '2026-12-03T11:00:00.000Z' },
      { id: 'bg-act_1', seq: 2, role: 'assistant', text: 'Snapshot caught up', createdAt: '2026-12-03T11:02:00.000Z' },
    ])
    harness.pushGroups(
      rooms.map(r =>
        r.sessionId === 'act_1'
          ? { ...r, updatedAt: '2026-12-03T11:02:00.000Z', speakerAttributionCount: 2 }
          : r,
      ),
    )
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(adapter.state.getSnapshot().timelines['act_1']?.messages.map(m => m.text)).toEqual([
      'Init act_1',
      'Snapshot caught up',
    ])

    // Marking visible `act_1` busy promotes it into the budget ahead of idle `act_5`, keeping Focus + most recent `act_6` + busy `act_1` (= 3)!
    harness.pushGroups(
      rooms.map(r =>
        r.sessionId === 'act_1'
          ? {
              ...r,
              updatedAt: '2026-12-03T11:03:00.000Z',
              relay: { phase: 'speaking', thinkingAgentId: 'architect', activeAttemptId: 'att-a1' },
            }
          : r,
      ),
    )
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms().sort()).toEqual(['act_1', 'act_6', 'focus_r'])

    await adapter.selectRoom(null)
    for (const rel of releases) rel()
    expect(liveStreamRooms()).toEqual([])
  })

  it('[R2-P2-01] guarantees a post-handshake history refresh when reactivation getMessages started before SSE handshake completed', async () => {
    const harness = makeMultiRoomLiveHarness([makeRoomView('room_hs_race')])
    harness.messagesByNorm.set('room_hs_race', [
      { id: 'm-1', seq: 1, role: 'user', text: 'Initial msg', createdAt: '2026-12-03T11:00:00.000Z' },
    ])

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const retainWithOpts = adapter.retainRoom as (
      id: string,
      opts?: LoungeRetainRoomOptions,
    ) => LoungeRetainRelease

    // 1. Mount visible, load initial history, then hide (releases SSE).
    const rel = retainWithOpts('room_hs_race', { active: true })
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('room_hs_race')).toHaveLength(1)
    rel.setActive?.(false)
    expect(harness.streamsByNorm.get('room_hs_race')![0]!.unsub).toHaveBeenCalledTimes(1)

    // 2. Intercept the reactivation getMessages (#2) so it captures a pre-handshake snapshot and stays in flight.
    let resolvePreHandshakeFetch!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePreHandshakeFetch = resolve
        }),
    )

    // Reactivate -> binds SSE #2 (handshakeCompleted = false) and starts getMessages #2 (pre-handshake).
    rel.setActive?.(true)
    const stream2 = harness.streamsByNorm.get('room_hs_race')![1]!
    expect(stream2).toBeDefined()

    // 3. Message `m-gap` commits on backend AND SSE #2 handshake lands WHILE getMessages #2 is still in flight!
    harness.messagesByNorm.set('room_hs_race', [
      { id: 'm-1', seq: 1, role: 'user', text: 'Initial msg', createdAt: '2026-12-03T11:00:00.000Z' },
      { id: 'm-gap', seq: 2, role: 'assistant', text: 'Committed during handshake race', createdAt: '2026-12-03T11:01:00.000Z' },
    ])
    stream2.onEvent({
      type: 'relay_phase',
      sessionId: 'room_hs_race',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })

    // 4. Now the stale pre-handshake getMessages #2 resolves WITHOUT `m-gap`!
    resolvePreHandshakeFetch({
      sessionId: 'room_hs_race',
      messages: [
        { id: 'm-1', seq: 1, role: 'user', text: 'Initial msg', createdAt: '2026-12-03T11:00:00.000Z' },
      ],
      hasMore: false,
      nextBeforeSeq: null,
    })
    await flushMicrotasks(12)

    // Adapter MUST have automatically run post-handshake getMessages #3 and recovered `m-gap`!
    expect(harness.getMessages.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(adapter.state.getSnapshot().timelines['room_hs_race']?.messages.map(m => m.id)).toEqual([
      'm-1',
      'm-gap',
    ])

    rel()
  })

  it('[R2-P2-02] replaces stale pre-gap cache with contiguous latest page and cursor when >50 messages arrive while hidden, preserving live SSE messages', async () => {
    const harness = makeMultiRoomLiveHarness([makeRoomView('room_big_gap')])
    const makePage = (startSeq: number, endSeq: number): ApsisGroupTimelineMessageLike[] => {
      const out: ApsisGroupTimelineMessageLike[] = []
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        out.push({
          id: `msg-${String(seq)}`,
          seq,
          role: seq % 2 === 1 ? 'user' : 'assistant',
          text: `Message ${String(seq)}`,
          createdAt: new Date(LOUNGE_MOCK_FIXED_NOW_MS + seq * 1000).toISOString(),
        })
      }
      return out
    }

    // 1. Initial load: seq 1..10, hasMore: false, nextBeforeSeq: null
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_big_gap',
      messages: makePage(1, 10),
      hasMore: false,
      nextBeforeSeq: null,
    })

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const retainWithOpts = adapter.retainRoom as (
      id: string,
      opts?: LoungeRetainRoomOptions,
    ) => LoungeRetainRelease

    const rel = retainWithOpts('room_big_gap', { active: true })
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().timelines['room_big_gap']?.messages.map(m => m.seq)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    )
    expect(adapter.state.getSnapshot().timelines['room_big_gap']?.hasMore).toBe(false)

    // 2. Hide tab -> releases SSE. While hidden, 60 messages arrive (seq 11..70)!
    rel.setActive?.(false)

    // Reactivation latest page returns seq 21..70 (`hasMore: true, nextBeforeSeq: 21`), NO overlap with 1..10.
    // Also simulate live SSE msg-71 arriving while the reactivation fetch is in flight!
    let resolveGapFetch!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: number | null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveGapFetch = resolve
        }),
    )

    rel.setActive?.(true)
    const stream2 = harness.streamsByNorm.get('room_big_gap')![1]!
    stream2.onEvent({
      type: 'message_committed',
      sessionId: 'room_big_gap',
      message: {
        id: 'msg-71',
        seq: 71,
        role: 'user',
        text: 'Live SSE 71',
        createdAt: new Date(LOUNGE_MOCK_FIXED_NOW_MS + 71_000).toISOString(),
      },
    })
    // Provide post-handshake follow-up page with the same contiguous 21..71 tail if triggered
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_big_gap',
      messages: makePage(22, 71),
      hasMore: true,
      nextBeforeSeq: 22,
    })

    resolveGapFetch({
      sessionId: 'room_big_gap',
      messages: makePage(21, 70),
      hasMore: true,
      nextBeforeSeq: 21,
    })
    await flushMicrotasks(12)

    const tlAfterReactivate = adapter.state.getSnapshot().timelines['room_big_gap']!
    // MUST NOT contain stale pre-gap 1..10 stitched with an unloadable hole!
    expect(tlAfterReactivate.messages[0]?.seq).toBe(21)
    expect(tlAfterReactivate.messages[tlAfterReactivate.messages.length - 1]?.seq).toBe(71)
    expect(tlAfterReactivate.messages).toHaveLength(51) // contiguous 21..71
    expect(tlAfterReactivate.hasMore).toBe(true)
    expect(tlAfterReactivate.nextBeforeSeq).toBe(21)

    // 3. Scrolling up (`loadEarlierMessages`) cleanly backfills seq 1..20 -> full contiguous 1..71!
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_big_gap',
      messages: makePage(1, 20),
      hasMore: false,
      nextBeforeSeq: null,
    })
    await adapter.loadEarlierMessages('room_big_gap')
    const tlAfterEarlier = adapter.state.getSnapshot().timelines['room_big_gap']!
    expect(tlAfterEarlier.messages).toHaveLength(71)
    expect(tlAfterEarlier.messages[0]?.seq).toBe(1)
    expect(tlAfterEarlier.messages[70]?.seq).toBe(71)
    expect(tlAfterEarlier.hasMore).toBe(false)

    rel()
  })

  it('[R3-P2-01] does not let fresh SSE msg-71 bridge stale pre-gap 1..10 onto page 22..71, and discards stale loadEarlierMessages after history reset', async () => {
    const harness = makeMultiRoomLiveHarness([makeRoomView('room_r3_gap')])
    const makePage = (startSeq: number, endSeq: number): ApsisGroupTimelineMessageLike[] => {
      const out: ApsisGroupTimelineMessageLike[] = []
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        out.push({
          id: `r3-msg-${String(seq)}`,
          seq,
          role: seq % 2 === 1 ? 'user' : 'assistant',
          text: `Msg ${String(seq)}`,
          createdAt: new Date(LOUNGE_MOCK_FIXED_NOW_MS + seq * 1000).toISOString(),
        })
      }
      return out
    }

    // 1. Initial load: seq 5..10 with hasMore: true, nextBeforeSeq: 5
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_r3_gap',
      messages: makePage(5, 10),
      hasMore: true,
      nextBeforeSeq: 5,
    })
    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const retainWithOpts = adapter.retainRoom as (
      id: string,
      opts?: LoungeRetainRoomOptions,
    ) => LoungeRetainRelease

    const rel = retainWithOpts('room_r3_gap', { active: true })
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().timelines['room_r3_gap']?.messages.map(m => m.seq)).toEqual([
      5, 6, 7, 8, 9, 10,
    ])

    // Start a slow `loadEarlierMessages` (for beforeSeq: 5) that will resolve AFTER a forward-gap reset!
    let resolveStaleEarlier!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: number | null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveStaleEarlier = resolve
        }),
    )
    const staleEarlierPromise = adapter.loadEarlierMessages('room_r3_gap')

    // 2. Hide & reactivate: live SSE delivers `r3-msg-71` BEFORE reactivation fetch returns page `22..71` (which includes `r3-msg-71`!)
    rel.setActive?.(false)
    let resolveReactivatePage!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: number | null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveReactivatePage = resolve
        }),
    )
    // Post-handshake catch-up page
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_r3_gap',
      messages: makePage(22, 71),
      hasMore: true,
      nextBeforeSeq: 22,
    })

    rel.setActive?.(true)
    const stream2 = harness.streamsByNorm.get('room_r3_gap')![1]!
    // Live SSE delivers `r3-msg-71` (seq 71 IS inside incoming page 22..71!)
    stream2.onEvent({
      type: 'message_committed',
      sessionId: 'room_r3_gap',
      message: {
        id: 'r3-msg-71',
        seq: 71,
        role: 'user',
        text: 'Live SSE 71',
        createdAt: new Date(LOUNGE_MOCK_FIXED_NOW_MS + 71_000).toISOString(),
      },
    })

    resolveReactivatePage({
      sessionId: 'room_r3_gap',
      messages: makePage(22, 71),
      hasMore: true,
      nextBeforeSeq: 22,
    })
    await flushMicrotasks(12)

    // Stale pre-gap 5..10 MUST have been dropped (NOT bridged by live SSE msg-71!)
    const tlReset = adapter.state.getSnapshot().timelines['room_r3_gap']!
    expect(tlReset.messages).toHaveLength(50)
    expect(tlReset.messages[0]?.seq).toBe(22)
    expect(tlReset.messages[49]?.seq).toBe(71)
    expect(tlReset.hasMore).toBe(true)
    expect(tlReset.nextBeforeSeq).toBe(22)

    // 3. Now the stale `loadEarlierMessages` started BEFORE the reset resolves with 1..4 / hasMore: false -> MUST be discarded!
    resolveStaleEarlier({
      sessionId: 'room_r3_gap',
      messages: makePage(1, 4),
      hasMore: false,
      nextBeforeSeq: null,
    })
    await staleEarlierPromise
    await flushMicrotasks()

    const tlAfterStale = adapter.state.getSnapshot().timelines['room_r3_gap']!
    expect(tlAfterStale.messages).toHaveLength(50)
    expect(tlAfterStale.messages[0]?.seq).toBe(22)
    expect(tlAfterStale.hasMore).toBe(true)
    expect(tlAfterStale.nextBeforeSeq).toBe(22)

    rel()
  })

  it('[R3-P2-02 & R3-P2-03] catches up unstreamed room dirtied during initial load, reallocates freed SSE slot on release, and keeps closed Focus selectRoom <= 3', async () => {
    const rooms = ['focus_closed', 'r_1', 'r_2', 'r_3', 'r_4'].map(id => makeRoomView(id))
    const harness = makeMultiRoomLiveHarness(rooms)
    for (const r of rooms) {
      harness.messagesByNorm.set(r.sessionId, [
        {
          id: `m-${r.sessionId}-1`,
          seq: 1,
          role: 'user',
          text: `Initial ${r.sessionId}`,
          createdAt: '2026-12-03T11:00:00.000Z',
        },
      ])
    }

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const liveStreamRooms = (): string[] => {
      const live: string[] = []
      for (const [norm, list] of harness.streamsByNorm.entries()) {
        if (list.some(ctrl => ctrl.unsub.mock.calls.length === 0)) {
          live.push(norm)
        }
      }
      return live
    }

    // 1. [R3-P2-02] Retain r_1, r_2, r_3, then retain r_4 while r_1's initial load is deferred & r_1 gets dirtied over budget!
    let resolveInitialR1!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveInitialR1 = resolve
        }),
    )

    const rel1 = adapter.retainRoom('r_1')
    const rel2 = adapter.retainRoom('r_2')
    const rel3 = adapter.retainRoom('r_3')
    const rel4 = adapter.retainRoom('r_4') // evicts r_1 from the 3-socket budget while r_1's initial load is STILL in flight!
    expect(liveStreamRooms().sort()).toEqual(['r_2', 'r_3', 'r_4'])

    // Upstream group snapshot advances for unstreamed r_1 BEFORE its initial getMessages finishes!
    harness.messagesByNorm.set('r_1', [
      { id: 'm-r_1-1', seq: 1, role: 'user', text: 'Initial r_1', createdAt: '2026-12-03T11:00:00.000Z' },
      { id: 'm-r_1-2', seq: 2, role: 'assistant', text: 'Arrived during initial load', createdAt: '2026-12-03T11:01:00.000Z' },
    ])
    harness.pushGroups(
      rooms.map(r =>
        r.sessionId === 'r_1'
          ? { ...r, updatedAt: '2026-12-03T11:01:00.000Z', speakerAttributionCount: 2 }
          : r,
      ),
    )

    // Now initial getMessages for r_1 resolves with ONLY msg-1 -> adapter MUST run follow-up catch-up for msg-2!
    resolveInitialR1({
      sessionId: 'r_1',
      messages: [
        { id: 'm-r_1-1', seq: 1, role: 'user', text: 'Initial r_1', createdAt: '2026-12-03T11:00:00.000Z' },
      ],
      hasMore: false,
      nextBeforeSeq: null,
    })
    await flushMicrotasks(12)
    expect(adapter.state.getSnapshot().timelines['r_1']?.messages.map(m => m.text)).toEqual([
      'Initial r_1',
      'Arrived during initial load',
    ])

    // 2. [R3-P2-02] Releasing the last ref of `r_4` immediately reallocates the freed 3rd SSE slot to waiting visible `r_1`!
    rel4()
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    // 3. [R3-P2-03] Select Focus `focus_closed`, trigger terminal `APSIS_GROUP_STREAM_CLOSED`, fill 3 slots with r_1/r_2/r_3,
    //    then re-select `focus_closed` -> MUST evict one retained room so live SSE count stays strictly <= 3!
    await adapter.selectRoom('focus_closed')
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    const closedStream = harness.streamsByNorm.get('focus_closed')![0]!
    closedStream.onError?.(Object.assign(new Error('closed'), { code: 'APSIS_GROUP_STREAM_CLOSED' }))
    expect(adapter.state.getSnapshot().timelines['focus_closed']?.streamClosed).toBe(true)

    // Re-activate r_1 so r_1, r_2, r_3 occupy all 3 SSE slots while focus_closed is streamClosed
    await adapter.selectRoom(null)
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    await adapter.selectRoom('focus_closed', { forceRefresh: true })
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('focus_closed')

    await adapter.selectRoom(null)
    rel1(); rel2(); rel3()
    expect(liveStreamRooms()).toEqual([])
  })

  it('[R4-P2-01] recovers live SSE within <= 3 budget on sendMessage & retrySpeaker for streamClosed Focus/Atlas rooms and caps ephemeral direct sends <= 3', async () => {
    const rooms = ['focus_r', 'atlas_r', 'r_1', 'r_2', 'r_3', 'eph_r'].map(id => makeRoomView(id))
    const harness = makeMultiRoomLiveHarness(rooms)
    for (const r of rooms) {
      harness.messagesByNorm.set(r.sessionId, [
        {
          id: `m-${r.sessionId}-1`,
          seq: 1,
          role: 'user',
          text: `Init ${r.sessionId}`,
          createdAt: '2026-12-03T11:00:00.000Z',
        },
      ])
    }

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const liveStreamRooms = (): string[] => {
      const live: string[] = []
      for (const [norm, list] of harness.streamsByNorm.entries()) {
        if (list.some(ctrl => ctrl.unsub.mock.calls.length === 0)) {
          live.push(norm)
        }
      }
      return live
    }
    const latestLiveStream = (norm: string) => {
      const list = harness.streamsByNorm.get(norm) ?? []
      return [...list].reverse().find(ctrl => ctrl.unsub.mock.calls.length === 0)
    }

    const rel1 = adapter.retainRoom('r_1')
    const rel2 = adapter.retainRoom('r_2')
    const rel3 = adapter.retainRoom('r_3')
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    // 1. Focus room hits terminal streamClosed; r_1..r_3 occupy all 3 live SSE sockets.
    await adapter.selectRoom('focus_r')
    expect(liveStreamRooms().sort()).toEqual(['focus_r', 'r_2', 'r_3'])
    latestLiveStream('focus_r')!.onError?.(
      Object.assign(new Error('closed'), { code: 'APSIS_GROUP_STREAM_CLOSED' }),
    )
    expect(adapter.state.getSnapshot().timelines['focus_r']?.streamClosed).toBe(true)
    rel1.setActive?.(false)
    rel1.setActive?.(true)
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    // 1a. Explicit sendMessage on streamClosed Focus room MUST re-establish live SSE within <= 3.
    await adapter.sendMessage({ sessionId: 'focus_r', text: 'Wake closed Focus via send' })
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('focus_r')
    expect(adapter.state.getSnapshot().timelines['focus_r']?.streamClosed).toBe(false)

    const focusAfterSendStream = latestLiveStream('focus_r')!
    expect(focusAfterSendStream).toBeDefined()
    focusAfterSendStream.onEvent({
      type: 'stream_start',
      sessionId: 'focus_r',
      attemptId: 'att-focus-send',
      agentId: 'architect',
      displayName: 'Architect',
      relayHop: 1,
    })
    focusAfterSendStream.onEvent({
      type: 'stream_delta',
      sessionId: 'focus_r',
      attemptId: 'att-focus-send',
      agentId: 'architect',
      deltaText: 'Focus send live reply',
    })
    expect(adapter.state.getSnapshot().timelines['focus_r']?.liveDrafts[0]?.text).toBe(
      'Focus send live reply',
    )
    focusAfterSendStream.onEvent({
      type: 'relay_phase',
      sessionId: 'focus_r',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })

    // 1b. Explicit retrySpeaker on streamClosed Focus room MUST re-establish live SSE within <= 3.
    focusAfterSendStream.onError?.(
      Object.assign(new Error('closed again'), { code: 'APSIS_GROUP_STREAM_CLOSED' }),
    )
    expect(adapter.state.getSnapshot().timelines['focus_r']?.streamClosed).toBe(true)
    rel2.setActive?.(false)
    rel2.setActive?.(true)
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    await adapter.retrySpeaker?.('focus_r', { messageId: 'm-focus_r-1', agentId: 'architect' })
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('focus_r')
    expect(adapter.state.getSnapshot().timelines['focus_r']?.streamClosed).toBe(false)
    const focusAfterRetryStream = latestLiveStream('focus_r')!
    focusAfterRetryStream.onEvent({
      type: 'stream_start',
      sessionId: 'focus_r',
      attemptId: 'att-focus-retry',
      agentId: 'architect',
      displayName: 'Architect',
      relayHop: 1,
    })
    focusAfterRetryStream.onEvent({
      type: 'stream_delta',
      sessionId: 'focus_r',
      attemptId: 'att-focus-retry',
      agentId: 'architect',
      deltaText: 'Focus retry live reply',
    })
    expect(adapter.state.getSnapshot().timelines['focus_r']?.liveDrafts[0]?.text).toBe(
      'Focus retry live reply',
    )
    focusAfterRetryStream.onEvent({
      type: 'relay_phase',
      sessionId: 'focus_r',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })

    // 2. Atlas retained room hits terminal streamClosed; r_1..r_3 occupy all 3 live SSE sockets.
    await adapter.selectRoom(null)
    const relAtlas = adapter.retainRoom('atlas_r')
    await flushMicrotasks()
    expect(liveStreamRooms()).toContain('atlas_r')
    latestLiveStream('atlas_r')!.onError?.(
      Object.assign(new Error('atlas closed'), { code: 'APSIS_GROUP_STREAM_CLOSED' }),
    )
    expect(adapter.state.getSnapshot().timelines['atlas_r']?.streamClosed).toBe(true)
    rel1.setActive?.(false)
    rel1.setActive?.(true)
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    // 2a. Explicit sendMessage on streamClosed Atlas room re-establishes live SSE within <= 3.
    await adapter.sendMessage({ sessionId: 'atlas_r', text: 'Wake closed Atlas via send' })
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('atlas_r')
    expect(adapter.state.getSnapshot().timelines['atlas_r']?.streamClosed).toBe(false)
    const atlasAfterSendStream = latestLiveStream('atlas_r')!
    atlasAfterSendStream.onEvent({
      type: 'stream_start',
      sessionId: 'atlas_r',
      attemptId: 'att-atlas-send',
      agentId: 'critic',
      displayName: 'Critic',
      relayHop: 1,
    })
    atlasAfterSendStream.onEvent({
      type: 'stream_delta',
      sessionId: 'atlas_r',
      attemptId: 'att-atlas-send',
      agentId: 'critic',
      deltaText: 'Atlas send live reply',
    })
    expect(adapter.state.getSnapshot().timelines['atlas_r']?.liveDrafts[0]?.text).toBe(
      'Atlas send live reply',
    )
    atlasAfterSendStream.onEvent({
      type: 'relay_phase',
      sessionId: 'atlas_r',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })

    // 2b. Explicit retrySpeaker on streamClosed Atlas room re-establishes live SSE within <= 3.
    atlasAfterSendStream.onError?.(
      Object.assign(new Error('atlas closed again'), { code: 'APSIS_GROUP_STREAM_CLOSED' }),
    )
    expect(adapter.state.getSnapshot().timelines['atlas_r']?.streamClosed).toBe(true)
    rel3.setActive?.(false)
    rel3.setActive?.(true)
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    await adapter.retrySpeaker?.('atlas_r', { messageId: 'm-atlas_r-1', agentId: 'critic' })
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('atlas_r')
    expect(adapter.state.getSnapshot().timelines['atlas_r']?.streamClosed).toBe(false)
    relAtlas()
    await flushMicrotasks()
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    // 3. Ephemeral direct sendMessage & retrySpeaker on unretained `eph_r` MUST stay <= 3
    //    (evicting 1 over-budget retained room) and return the slot when ephemeral activity completes.
    await adapter.sendMessage({ sessionId: 'eph_r', text: 'Direct ephemeral send' })
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('eph_r')

    const ephSendStream = latestLiveStream('eph_r')!
    expect(ephSendStream).toBeDefined()
    ephSendStream.onEvent({
      type: 'stream_start',
      sessionId: 'eph_r',
      attemptId: 'att-eph-1',
      agentId: 'architect',
      displayName: 'Architect',
      relayHop: 1,
    })
    ephSendStream.onEvent({
      type: 'stream_delta',
      sessionId: 'eph_r',
      attemptId: 'att-eph-1',
      agentId: 'architect',
      deltaText: 'Ephemeral live reply',
    })
    expect(adapter.state.getSnapshot().timelines['eph_r']?.liveDrafts[0]?.text).toBe(
      'Ephemeral live reply',
    )
    ephSendStream.onEvent({
      type: 'relay_phase',
      sessionId: 'eph_r',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })
    await flushMicrotasks()
    expect(ephSendStream.unsub).toHaveBeenCalledTimes(1)
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    // Direct ephemeral retrySpeaker also respects the <= 3 global SSE cap and frees its slot on idle.
    await adapter.retrySpeaker?.('eph_r', { messageId: 'm-eph_r-1', agentId: 'architect' })
    await flushMicrotasks()
    expect(liveStreamRooms().length).toBeLessThanOrEqual(3)
    expect(liveStreamRooms()).toContain('eph_r')
    const ephRetryStream = latestLiveStream('eph_r')!
    ephRetryStream.onEvent({
      type: 'stream_start',
      sessionId: 'eph_r',
      attemptId: 'att-eph-2',
      agentId: 'architect',
      displayName: 'Architect',
      relayHop: 1,
    })
    ephRetryStream.onEvent({
      type: 'relay_phase',
      sessionId: 'eph_r',
      relay: { phase: 'idle', thinkingAgentId: null, activeAttemptId: null, queuedAgentIds: [] },
    })
    await flushMicrotasks()
    expect(ephRetryStream.unsub).toHaveBeenCalledTimes(1)
    expect(liveStreamRooms().sort()).toEqual(['r_1', 'r_2', 'r_3'])

    rel1(); rel2(); rel3()
    expect(liveStreamRooms()).toEqual([])
  })

  it('[R4-P2-02] adopts incoming pagination cursor when an initially-empty room accumulates >1 page while hidden and receives live SSE before reactivation getMessages resolves', async () => {
    const makePage = (startSeq: number, endSeq: number): ApsisGroupTimelineMessageLike[] => {
      const list: ApsisGroupTimelineMessageLike[] = []
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        list.push({
          id: `r4-empty-msg-${String(seq)}`,
          seq,
          role: seq % 2 === 1 ? 'user' : 'assistant',
          text: `Msg #${String(seq)}`,
          createdAt: new Date(LOUNGE_MOCK_FIXED_NOW_MS + seq * 1000).toISOString(),
        })
      }
      return list
    }

    const harness = makeMultiRoomLiveHarness([makeRoomView('room_r4_empty')])
    // 1. Initial load: room is completely empty (0 confirmed history, hasMore: false, nextBeforeSeq: null).
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_r4_empty',
      messages: [],
      hasMore: false,
      nextBeforeSeq: null,
    })

    const adapter = createLiveLoungeAdapter(harness.ctx)
    activeAdapters.push(adapter)

    const rel = adapter.retainRoom('room_r4_empty', { active: true }) as LoungeRetainRelease
    await flushMicrotasks()
    const tlInit = adapter.state.getSnapshot().timelines['room_r4_empty']!
    expect(tlInit.messages).toEqual([])
    expect(tlInit.hasMore).toBe(false)
    expect(tlInit.nextBeforeSeq).toBeNull()

    // 2. Hide room -> SSE disconnects; 70 messages accumulate while hidden.
    rel.setActive?.(false)
    await flushMicrotasks()
    expect(harness.streamsByNorm.get('room_r4_empty')![0]!.unsub).toHaveBeenCalledTimes(1)

    // 3. Reactivate: defer reactivation getMessages (#21..71, hasMore: true, nextBeforeSeq: 21)
    //    and deliver live SSE msg #71 BEFORE that getMessages resolves!
    let resolveReactivatePage!: (v: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: number | null
    }) => void
    harness.getMessages.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveReactivatePage = resolve
        }),
    )
    // Post-handshake catch-up page (same window #21..71)
    harness.getMessages.mockResolvedValueOnce({
      sessionId: 'room_r4_empty',
      messages: makePage(21, 71),
      hasMore: true,
      nextBeforeSeq: 21,
    })
    // Subsequent `loadEarlierMessages` (`beforeSeq: 21`) returns #1..20
    harness.getMessages.mockImplementationOnce(async (_id, opts) => {
      expect(opts?.beforeSeq).toBe(21)
      return {
        sessionId: 'room_r4_empty',
        messages: makePage(1, 20),
        hasMore: false,
        nextBeforeSeq: null,
      }
    })

    rel.setActive?.(true)
    const stream2 = harness.streamsByNorm.get('room_r4_empty')![1]!
    stream2.onEvent({
      type: 'message_committed',
      sessionId: 'room_r4_empty',
      message: {
        id: 'r4-empty-msg-71',
        seq: 71,
        role: 'user',
        text: 'Msg #71',
        createdAt: new Date(LOUNGE_MOCK_FIXED_NOW_MS + 71_000).toISOString(),
      },
    })
    expect(adapter.state.getSnapshot().timelines['room_r4_empty']?.messages.map(m => m.seq)).toEqual([71])

    resolveReactivatePage({
      sessionId: 'room_r4_empty',
      messages: makePage(21, 71),
      hasMore: true,
      nextBeforeSeq: 21,
    })
    await flushMicrotasks(12)

    const tlAfterReactivate = adapter.state.getSnapshot().timelines['room_r4_empty']!
    expect(tlAfterReactivate.messages).toHaveLength(51)
    expect(tlAfterReactivate.messages[0]?.seq).toBe(21)
    expect(tlAfterReactivate.messages[50]?.seq).toBe(71)
    expect(tlAfterReactivate.hasMore).toBe(true)
    expect(tlAfterReactivate.nextBeforeSeq).toBe(21)

    // 4. loadEarlierMessages MUST now fetch #1..20 cleanly!
    await adapter.loadEarlierMessages('room_r4_empty')
    await flushMicrotasks()

    const tlFull = adapter.state.getSnapshot().timelines['room_r4_empty']!
    expect(tlFull.messages).toHaveLength(71)
    expect(tlFull.messages[0]?.seq).toBe(1)
    expect(tlFull.messages[70]?.seq).toBe(71)
    expect(tlFull.hasMore).toBe(false)
    expect(tlFull.nextBeforeSeq).toBeNull()

    rel()
  })
})

// ---------------------------------------------------------------------------
// 2. Staged Unsent Attachments Persistence Across Maximize/Shrink
// ---------------------------------------------------------------------------

describe('LoungeComposer — Staged attachments survive Focus <-> Atlas transitions', () => {
  it('preserves staged unsent attachments across ApsisEmbeddedLounge <-> ApsisLoungePage transitions and revokes blob URLs only on remove/send/delete', async () => {
    await withMountedDom(async ({ container, root }) => {
      const base = makeMockAdapter({ scenario: 'active-chat' })
      const draftStore = createApsisDraftStore()
      const room = base.state.getSnapshot().rooms[0]!

      const revokeSpy = vi.fn()
      const prevUrl = (globalThis as Record<string, unknown>).URL
      ;(globalThis as Record<string, unknown>).URL = { revokeObjectURL: revokeSpy }

      const preparedAttachments: readonly LoungeAttachmentDraft[] = [
        {
          id: 'att-img-1',
          kind: 'image',
          name: 'mockup.png',
          mimeType: 'image/png',
          sizeBytes: 128,
          dataBase64: 'iVBORw0KGgo=',
          previewUrl: 'blob:apsis-test/mockup-1',
        },
        {
          id: 'att-file-2',
          kind: 'file',
          name: 'notes.md',
          mimeType: 'text/markdown',
          sizeBytes: 42,
          dataBase64: 'bm90ZXM=',
          textPreview: '# Notes',
        },
      ]

      const sendMessageSpy = vi.fn(base.sendMessage)
      const adapter: LoungeAdapter = {
        ...base,
        sendMessage: sendMessageSpy,
        async prepareAttachments() {
          return { accepted: preparedAttachments, errors: [] }
        },
      }

      try {
        // 1. Mount embedded Lounge (Atlas floating window) and stage 2 attachments.
        await act(async () => {
          root.render(
            createElement(ApsisEmbeddedLounge, {
              sessionId: `s_${room.sessionId}`,
              adapter,
              draftStore,
              t: tEn,
              settingsOpen: false,
              onCloseSettings: () => {},
            }),
          )
          await flushMicrotasks()
        })

        const fileInput = container.querySelector('[data-testid="lounge-composer-file-input"]')!
        fileInput.files = [{ name: 'mockup.png' }, { name: 'notes.md' }]
        await act(async () => {
          fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
          await flushMicrotasks()
        })

        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).not.toBeNull()
        expect(getStagedLoungeAttachments(draftStore, room.sessionId)).toHaveLength(2)

        // 2. Maximize to Focus Lounge (unmount ApsisEmbeddedLounge, mount ApsisLoungePage with same draftStore).
        // Blob URL MUST NOT be revoked on unmount!
        await act(async () => {
          root.render(
            createElement(ApsisLoungePage, {
              adapter,
              draftStore,
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })
        expect(revokeSpy).not.toHaveBeenCalled()
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).not.toBeNull()
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')?.textContent).toContain(
          'notes.md',
        )

        // 3. Shrink back to Atlas floating window -> attachments still survive!
        await act(async () => {
          root.render(
            createElement(ApsisEmbeddedLounge, {
              sessionId: room.sessionId,
              adapter,
              draftStore,
              t: tEn,
              settingsOpen: false,
              onCloseSettings: () => {},
            }),
          )
          await flushMicrotasks()
        })
        expect(revokeSpy).not.toHaveBeenCalled()
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).not.toBeNull()

        // 4. Remove image attachment -> ONLY its blob URL is revoked; file attachment stays staged.
        const removeButtons = container.querySelectorAll('[data-testid="lounge-pending-attachments"] button')
        expect(removeButtons).toHaveLength(2)
        act(() => {
          removeButtons[0]!.click()
        })
        expect(revokeSpy).toHaveBeenCalledTimes(1)
        expect(revokeSpy).toHaveBeenCalledWith('blob:apsis-test/mockup-1')
        expect(getStagedLoungeAttachments(draftStore, room.sessionId).map(a => a.id)).toEqual(['att-file-2'])

        // 5. Send message -> staged cache clears cleanly.
        const sendBtn = container.querySelector('[data-apsis-metal-send="true"] button')!
        await act(async () => {
          sendBtn.click()
          await flushMicrotasks()
        })
        expect(sendMessageSpy).toHaveBeenCalledTimes(1)
        expect(getStagedLoungeAttachments(draftStore, room.sessionId)).toEqual([])
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).toBeNull()

        // 6. Room deletion guard automatically evicts cached attachments & revokes blob URLs.
        act(() => {
          setStagedLoungeAttachments(draftStore, room.sessionId, [
            {
              id: 'att-del-1',
              kind: 'image',
              name: 'orphan.png',
              mimeType: 'image/png',
              sizeBytes: 64,
              dataBase64: 'iVBORw0KGgo=',
              previewUrl: 'blob:apsis-test/orphan-1',
            },
          ])
        })
        markLoungeRoomDraftDeleted(draftStore, room.sessionId)
        expect(getStagedLoungeAttachments(draftStore, room.sessionId)).toEqual([])
        expect(revokeSpy).toHaveBeenCalledWith('blob:apsis-test/orphan-1')
        act(() => {
          clearStagedLoungeAttachments(draftStore, room.sessionId)
        })

        // 7. [P2-04] ApsisLoungePage deleted-room observer also clears staged attachments & revokes blob URLs.
        const harnessDel = makeMultiRoomLiveHarness([makeRoomView('room_focus_del')])
        const liveAdapter = createLiveLoungeAdapter(harnessDel.ctx)
        activeAdapters.push(liveAdapter)
        await act(async () => {
          root.render(
            createElement(ApsisLoungePage, {
              adapter: liveAdapter,
              draftStore,
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })
        act(() => {
          draftStore.setLoungeDraft('room_focus_del', 'Stale text')
          setStagedLoungeAttachments(draftStore, 'room_focus_del', [
            {
              id: 'att-focus-del',
              kind: 'image',
              name: 'focus-deleted.png',
              mimeType: 'image/png',
              sizeBytes: 64,
              dataBase64: 'iVBORw0KGgo=',
              previewUrl: 'blob:apsis-test/focus-deleted-1',
            },
          ])
        })
        await act(async () => {
          harnessDel.pushGroups([], { indexReady: true, persistenceConnected: true })
          await flushMicrotasks()
        })
        expect(draftStore.getLoungeDraft('room_focus_del')).toBe('')
        expect(getStagedLoungeAttachments(draftStore, 'room_focus_del')).toEqual([])
        expect(revokeSpy).toHaveBeenCalledWith('blob:apsis-test/focus-deleted-1')
      } finally {
        ;(globalThis as Record<string, unknown>).URL = prevUrl
      }
    })
  })

  it('[R5-P1-01] stops drag/drop propagation on LoungeComposer so drops never bubble to document listeners and marks data-apsis-drop-scope="lounge" on Lounge roots', async () => {
    await withMountedDom(async ({ doc, container, root }) => {
      const base = makeMockAdapter({ scenario: 'active-chat' })
      const draftStore = createApsisDraftStore()
      const room = base.state.getSnapshot().rooms[0]!
      const prepareSpy = vi.fn(async () => ({
        accepted: [
          {
            id: 'att-drop-1',
            kind: 'file' as const,
            name: 'drop-spec.md',
            mimeType: 'text/markdown',
            sizeBytes: 32,
            dataBase64: 'ZHJvcA==',
            textPreview: '# Drop',
          },
        ],
        errors: [],
      }))
      const adapter: LoungeAdapter = {
        ...base,
        prepareAttachments: prepareSpy,
      }

      const docDragEnter = vi.fn()
      const docDragOver = vi.fn()
      const docDragLeave = vi.fn()
      const docDrop = vi.fn()
      doc.addEventListener('dragenter', docDragEnter)
      doc.addEventListener('dragover', docDragOver)
      doc.addEventListener('dragleave', docDragLeave)
      doc.addEventListener('drop', docDrop)

      try {
        // 1. Embedded Lounge root marks `data-apsis-drop-scope="lounge"` and stops drag/drop bubbling.
        await act(async () => {
          root.render(
            createElement(ApsisEmbeddedLounge, {
              sessionId: room.sessionId,
              adapter,
              draftStore,
              t: tEn,
              settingsOpen: false,
              onCloseSettings: () => {},
            }),
          )
          await flushMicrotasks()
        })

        const embeddedRoot = container.querySelector('[data-apsis-embedded-lounge="true"]')!
        expect(embeddedRoot.getAttribute('data-apsis-drop-scope')).toBe('lounge')

        const card = container.querySelector('[data-drag-over]')!
        expect(card).not.toBeNull()
        const dt = { types: ['Files'], files: [{ name: 'drop-spec.md' }], dropEffect: '' }

        const enterEv = createFakeEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt })
        const overEv = createFakeEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
        const leaveEv = createFakeEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt })
        const dropEv = createFakeEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })

        await act(async () => {
          card.dispatchEvent(enterEv)
          card.dispatchEvent(overEv)
          card.dispatchEvent(leaveEv)
          card.dispatchEvent(dropEv)
          await flushMicrotasks()
        })

        expect(enterEv.defaultPrevented).toBe(true)
        expect(enterEv.propagationStopped).toBe(true)
        expect(overEv.defaultPrevented).toBe(true)
        expect(overEv.propagationStopped).toBe(true)
        expect(leaveEv.defaultPrevented).toBe(true)
        expect(leaveEv.propagationStopped).toBe(true)
        expect(dropEv.defaultPrevented).toBe(true)
        expect(dropEv.propagationStopped).toBe(true)

        expect(docDragEnter).not.toHaveBeenCalled()
        expect(docDragOver).not.toHaveBeenCalled()
        expect(docDragLeave).not.toHaveBeenCalled()
        expect(docDrop).not.toHaveBeenCalled()
        expect(prepareSpy).toHaveBeenCalledTimes(1)
        expect(getStagedLoungeAttachments(draftStore, room.sessionId).map(a => a.name)).toEqual([
          'drop-spec.md',
        ])

        // 2. Focus ApsisLoungePage root ALSO marks `data-apsis-drop-scope="lounge"`.
        await act(async () => {
          root.render(
            createElement(ApsisLoungePage, {
              adapter,
              draftStore,
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })
        const pageRoot = container.querySelector('[data-apsis-lounge-page="true"]')!
        expect(pageRoot.getAttribute('data-apsis-drop-scope')).toBe('lounge')
      } finally {
        doc.removeEventListener('dragenter', docDragEnter)
        doc.removeEventListener('dragover', docDragOver)
        doc.removeEventListener('dragleave', docDragLeave)
        doc.removeEventListener('drop', docDrop)
      }
    })
  })

  it('[R5-P2-01] preserves in-flight prepareAttachments & pendingReadCount across Atlas <-> Focus switches and revokes/discards safely on mid-read room deletion', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const base = makeMockAdapter({ scenario: 'active-chat' })
      const draftStore = createApsisDraftStore()
      const room = base.state.getSnapshot().rooms[0]!

      const revokeSpy = vi.fn()
      const prevUrl = (globalThis as Record<string, unknown>).URL
      ;(globalThis as Record<string, unknown>).URL = { revokeObjectURL: revokeSpy }

      const pendingResolvers: Array<
        (res: Awaited<ReturnType<LoungeAdapter['prepareAttachments']>>) => void
      > = []
      const adapter: LoungeAdapter = {
        ...base,
        prepareAttachments: () =>
          new Promise(resolve => {
            pendingResolvers.push(resolve)
          }),
      }

      const makeBatch4 = (prefix: string): readonly LoungeAttachmentDraft[] => [
        {
          id: `${prefix}-1`,
          kind: 'image',
          name: `${prefix}-1.png`,
          mimeType: 'image/png',
          sizeBytes: 64,
          dataBase64: 'iVBORw0KGgo=',
          previewUrl: `blob:apsis-test/${prefix}-1`,
        },
        {
          id: `${prefix}-2`,
          kind: 'image',
          name: `${prefix}-2.png`,
          mimeType: 'image/png',
          sizeBytes: 64,
          dataBase64: 'iVBORw0KGgo=',
          previewUrl: `blob:apsis-test/${prefix}-2`,
        },
        {
          id: `${prefix}-3`,
          kind: 'file',
          name: `${prefix}-3.md`,
          mimeType: 'text/markdown',
          sizeBytes: 32,
          dataBase64: 'bWQ=',
          textPreview: '# 3',
        },
        {
          id: `${prefix}-4`,
          kind: 'file',
          name: `${prefix}-4.md`,
          mimeType: 'text/markdown',
          sizeBytes: 32,
          dataBase64: 'bWQ=',
          textPreview: '# 4',
        },
      ]

      try {
        // 1. Atlas -> Focus (Maximize) mid-read with 4 files!
        await act(async () => {
          root.render(
            createElement(ApsisEmbeddedLounge, {
              sessionId: `s_${room.sessionId}`,
              adapter,
              draftStore,
              t: tEn,
              settingsOpen: false,
              onCloseSettings: () => {},
            }),
          )
          await flushMicrotasks()
        })

        // Enter draft text so send button would only stay disabled because pendingReadCount > 0.
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="lounge-composer-input"]')!,
            'Maximize mid-read draft',
            23,
          )
        })
        act(() => {
          const fileInput = container.querySelector('[data-testid="lounge-composer-file-input"]')!
          fileInput.files = [{ name: 'a1.png' }, { name: 'a2.png' }, { name: 'a3.md' }, { name: 'a4.md' }]
          fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
        })
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('4')
        expect(container.querySelector('[data-apsis-metal-send="true"] button')!.disabled).toBe(true)

        // Unmount Atlas floating window -> mount Focus ApsisLoungePage BEFORE prepareAttachments resolves!
        await act(async () => {
          root.render(
            createElement(ApsisLoungePage, {
              adapter,
              draftStore,
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        // Newly mounted Focus composer MUST immediately reflect pendingReadCount=4 & keep send gated!
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('4')
        expect(container.querySelector('[data-apsis-metal-send="true"] button')!.disabled).toBe(true)

        // Resolve the in-flight 4-file read -> ALL 4 attachments commit into Focus composer!
        await act(async () => {
          pendingResolvers.shift()!({ accepted: makeBatch4('max'), errors: [] })
          await flushMicrotasks()
        })
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('0')
        expect(container.querySelector('[data-apsis-metal-send="true"] button')!.disabled).toBe(false)
        expect(getStagedLoungeAttachments(draftStore, room.sessionId)).toHaveLength(4)
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')?.textContent).toContain(
          'max-4.md',
        )
        expect(revokeSpy).not.toHaveBeenCalled()

        // 2. Focus -> Atlas (Shrink) mid-read with 4 files!
        act(() => {
          clearStagedLoungeAttachments(draftStore, room.sessionId, { revokeBlobUrls: true })
        })
        revokeSpy.mockClear()

        act(() => {
          const fileInput = container.querySelector('[data-testid="lounge-composer-file-input"]')!
          fileInput.files = [{ name: 's1.png' }, { name: 's2.png' }, { name: 's3.md' }, { name: 's4.md' }]
          fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
        })
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('4')
        expect(container.querySelector('[data-apsis-metal-send="true"] button')!.disabled).toBe(true)

        // Unmount Focus ApsisLoungePage -> mount Atlas ApsisEmbeddedLounge BEFORE prepareAttachments resolves!
        await act(async () => {
          root.render(
            createElement(ApsisEmbeddedLounge, {
              sessionId: `s_${room.sessionId}`,
              adapter,
              draftStore,
              t: tEn,
              settingsOpen: false,
              onCloseSettings: () => {},
            }),
          )
          await flushMicrotasks()
        })

        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('4')
        expect(container.querySelector('[data-apsis-metal-send="true"] button')!.disabled).toBe(true)

        await act(async () => {
          pendingResolvers.shift()!({ accepted: makeBatch4('shrink'), errors: [] })
          await flushMicrotasks()
        })
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('0')
        expect(container.querySelector('[data-apsis-metal-send="true"] button')!.disabled).toBe(false)
        expect(getStagedLoungeAttachments(draftStore, room.sessionId)).toHaveLength(4)
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')?.textContent).toContain(
          'shrink-4.md',
        )
        expect(revokeSpy).not.toHaveBeenCalled()

        // 3. Mid-read room deletion discards in-flight results cleanly & revokes newly created Blob URLs!
        act(() => {
          clearStagedLoungeAttachments(draftStore, room.sessionId, { revokeBlobUrls: true })
        })
        revokeSpy.mockClear()

        await act(async () => {
          const fileInput = container.querySelector('[data-testid="lounge-composer-file-input"]')!
          fileInput.files = [{ name: 'del-1.png' }, { name: 'del-2.png' }]
          fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
          await flushMicrotasks()
        })
        expect(pendingResolvers).toHaveLength(1)
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('2')

        // Room deleted AFTER prepareAttachments started and BEFORE it settles!
        act(() => {
          markLoungeRoomDraftDeleted(draftStore, room.sessionId)
          clearStagedLoungeAttachments(draftStore, room.sessionId, { revokeBlobUrls: true })
        })
        expect(
          container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
        ).toBe('0')

        await act(async () => {
          pendingResolvers.shift()!({
            accepted: [
              {
                id: 'del-att-1',
                kind: 'image',
                name: 'del-1.png',
                mimeType: 'image/png',
                sizeBytes: 64,
                dataBase64: 'iVBORw0KGgo=',
                previewUrl: 'blob:apsis-test/deleted-mid-read-1',
              },
              {
                id: 'del-att-2',
                kind: 'image',
                name: 'del-2.png',
                mimeType: 'image/png',
                sizeBytes: 64,
                dataBase64: 'iVBORw0KGgo=',
                previewUrl: 'blob:apsis-test/deleted-mid-read-2',
              },
            ],
            errors: [],
          })
          await flushMicrotasks()
        })

        expect(getStagedLoungeAttachments(draftStore, room.sessionId)).toEqual([])
        expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).toBeNull()
        expect(revokeSpy).toHaveBeenCalledWith('blob:apsis-test/deleted-mid-read-1')
        expect(revokeSpy).toHaveBeenCalledWith('blob:apsis-test/deleted-mid-read-2')
      } finally {
        ;(globalThis as Record<string, unknown>).URL = prevUrl
      }
    })
  })
})

// ---------------------------------------------------------------------------
// 3. ApsisEmbeddedLounge Component Parity, Settings Sheet & Keep-Alive
// ---------------------------------------------------------------------------

describe('ApsisEmbeddedLounge — UX-5 parity, in-window Room Settings & keep-alive isolation', () => {
  it('verifies responsive CSS & token structural invariants (44rem reading max-width, composer veil, 680px split/overlay, 460px compact)', () => {
    const embeddedCss = readFileSync(embeddedCssPath, 'utf8')
    const composerCss = readFileSync(composerCssPath, 'utf8')
    const streamCss = readFileSync(streamCssPath, 'utf8')

    expect(embeddedCss).toContain('container-type: inline-size;')
    expect(embeddedCss).toContain('@container apsis-embedded-lounge (max-width: 42.4375rem)')
    expect(embeddedCss).toContain('@container (max-width: 28.75rem)')
    expect(embeddedCss).toContain('-webkit-backdrop-filter: var(--apsis-lounge-overlay-filter);')
    expect(embeddedCss).toContain('backdrop-filter: var(--apsis-lounge-overlay-filter);')
    expect(embeddedCss.indexOf('-webkit-backdrop-filter:')).toBeLessThan(
      embeddedCss.indexOf('backdrop-filter:'),
    )
    expect(embeddedCss).toContain('@supports not (backdrop-filter: blur(1px))')

    expect(composerCss).toContain(
      'background: var(--apsis-atlas-composer-veil, var(--apsis-composer-seat-veil));',
    )
    expect(composerCss).toContain('@container (max-width: 28.75rem)')
    expect(streamCss).toContain('max-width: min(100%, var(--apsis-lounge-stream-max-w));')
    expect(streamCss).toContain('@container (max-width: 28.75rem)')
  })

  it('reuses UX-5 message stream, relay bar, composer, pagination, retry, compaction, omits LoungeMemberStrip, and never calls selectRoom', async () => {
    await withMountedDom(async ({ doc, container, root }) => {
      const base = makeMockAdapter({ scenario: 'active-chat' })
      const draftStore = createApsisDraftStore()
      const room = base.state.getSnapshot().rooms[0]!
      const failedTimeline = base.state.getSnapshot().timelines[room.sessionId]!

      const customSnap: LoungeSnapshot = {
        ...base.state.getSnapshot(),
        rooms: base.state.getSnapshot().rooms.map((r, i) =>
          i === 0
            ? {
                ...r,
                contextUsage: {
                  estimatedTokens: 4200,
                  usedTokens: 4200,
                  contextWindow: 128000,
                  percent: 3,
                  systemTokens: 1200,
                  messageTokens: 3000,
                  surfaceMessageCount: 5,
                  canCompact: true,
                },
              }
            : r,
        ),
        timelines: {
          ...base.state.getSnapshot().timelines,
          [room.sessionId]: {
            ...failedTimeline,
            messages: [
              ...failedTimeline.messages,
              {
                id: 'msg-failed-1',
                seq: 15,
                role: 'assistant',
                text: '',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                speaker: {
                  agentId: 'critic',
                  displayName: 'Critic',
                  accentColor: '#97b38b',
                  relayHop: 2,
                  turn: 3,
                  error: { code: 'RATE_LIMIT', message: 'Transient 429' },
                },
              },
            ],
          },
        },
      }

      const retainRelease = vi.fn()
      const retainSpy = vi.fn(() => retainRelease)
      const selectSpy = vi.fn(base.selectRoom)
      const loadEarlierSpy = vi.fn(base.loadEarlierMessages)
      const retrySpy = vi.fn(base.retrySpeaker!)
      const compactSpy = vi.fn(base.compactRoom)

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => customSnap,
          subscribe: () => () => {},
        },
        retainRoom: retainSpy,
        selectRoom: selectSpy,
        loadEarlierMessages: loadEarlierSpy,
        retrySpeaker: retrySpy,
        compactRoom: compactSpy,
      }

      await act(async () => {
        root.render(
          createElement(ApsisEmbeddedLounge, {
            sessionId: room.sessionId,
            adapter,
            draftStore,
            t: tEn,
            settingsOpen: false,
            onCloseSettings: () => {},
          }),
        )
        await flushMicrotasks()
      })

      // Retained via retainRoom, NEVER mutated global Focus activeRoomId via selectRoom.
      expect(retainSpy).toHaveBeenCalledWith(room.sessionId)
      expect(selectSpy).not.toHaveBeenCalled()

      // UX-5 stream & composer present, LoungeMemberStrip explicitly omitted.
      expect(container.querySelector('[data-apsis-embedded-lounge="true"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-lounge-stream="true"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-lounge-composer="true"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-lounge-member-strip="true"]')).toBeNull()

      // History pagination works cleanly.
      const loadEarlierBtn = container.querySelector('[data-testid="lounge-load-earlier-btn"]')!
      expect(loadEarlierBtn).not.toBeNull()
      act(() => {
        loadEarlierBtn.click()
      })
      expect(loadEarlierSpy).toHaveBeenCalledWith(room.sessionId)

      // Failed speaker retry button invokes adapter.retrySpeaker.
      const retryBtn = container.querySelector('[data-testid="lounge-retry-speaker-msg-failed-1"]')!
      expect(retryBtn).not.toBeNull()
      await act(async () => {
        retryBtn.click()
        await flushMicrotasks()
      })
      expect(retrySpy).toHaveBeenCalledWith(room.sessionId, {
        messageId: 'msg-failed-1',
        agentId: 'critic',
      })

      // Compaction via ApsisContextVial opens MemoryConfirmModal and invokes adapter.compactRoom.
      const vialBtn = container.querySelector('[data-apsis-context-vial="true"]')!
      expect(vialBtn).not.toBeNull()
      act(() => {
        vialBtn.click()
      })
      const compactTrigger = doc.body.querySelector('[data-apsis-vial-compact="true"]')!
      expect(compactTrigger).not.toBeNull()
      act(() => {
        compactTrigger.click()
      })
      const compactModal = doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')!
      expect(compactModal).not.toBeNull()
      const confirmBtn = compactModal
        .querySelectorAll('button')
        .find(btn => btn.textContent.includes(tEn('lounge.header.compactConfirmSubmit')))!
      expect(confirmBtn).toBeDefined()
      await act(async () => {
        confirmBtn.click()
        await flushMicrotasks()
      })
      expect(compactSpy).toHaveBeenCalledWith(room.sessionId)

      // Unmount releases retention cleanly.
      act(() => {
        root.unmount()
      })
      expect(retainRelease).toHaveBeenCalledTimes(1)
    })
  })

  it('renders LoungeRelayBar during active streaming and recovers closed SSE stream via reconnectRoom without calling selectRoom', async () => {
    await withMountedDom(async ({ container, root }) => {
      const base = makeMockAdapter({ scenario: 'relay-streaming' })
      const draftStore = createApsisDraftStore()
      const room = base.state.getSnapshot().rooms[0]!
      const origTimeline = base.state.getSnapshot().timelines[room.sessionId]!
      const snapObs = createTestObservable<LoungeSnapshot>({
        ...base.state.getSnapshot(),
        timelines: {
          ...base.state.getSnapshot().timelines,
          [room.sessionId]: {
            ...origTimeline,
            streamClosed: true,
          },
        },
      })
      const selectSpy = vi.fn(base.selectRoom)
      const reconnectSpy = vi.fn(async () => {
        const cur = snapObs.getSnapshot()
        snapObs.set({
          ...cur,
          timelines: {
            ...cur.timelines,
            [room.sessionId]: {
              ...cur.timelines[room.sessionId]!,
              streamClosed: false,
              streamConnected: true,
            },
          },
        })
      })
      const adapter: LoungeAdapter = {
        ...base,
        state: snapObs,
        selectRoom: selectSpy,
        reconnectRoom: reconnectSpy,
      }

      await act(async () => {
        root.render(
          createElement(ApsisEmbeddedLounge, {
            sessionId: room.sessionId,
            adapter,
            draftStore,
            t: tEn,
            settingsOpen: false,
            onCloseSettings: () => {},
          }),
        )
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="lounge-relay-bar"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-relay-queued"]')?.textContent).toContain(
        'Critic',
      )

      const retryStreamBtn = container.querySelector('[data-testid="lounge-stream-closed-retry"]')!
      expect(retryStreamBtn).not.toBeNull()
      await act(async () => {
        retryStreamBtn.click()
        await flushMicrotasks()
      })
      expect(reconnectSpy).toHaveBeenCalledWith(room.sessionId)
      expect(selectSpy).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="lounge-stream-closed-banner"]')).toBeNull()
    })
  })

  it('renders in-window Room Settings (docked >= 680px vs overlay < 680px), wires close/scrim/mention/save, and dismisses modals when active=false', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue, setContainerWidth, dispatchKeyDown }) => {
      const adapter = makeMockAdapter({ scenario: 'active-chat' })
      const draftStore = createApsisDraftStore()
      const room = adapter.state.getSnapshot().rooms[0]!
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
      const onCloseSettings = vi.fn()

      const renderEmbedded = async (opts: { readonly settingsOpen: boolean; readonly active?: boolean }) => {
        await act(async () => {
          root.render(
            createElement(ApsisEmbeddedLounge, {
              sessionId: room.sessionId,
              adapter,
              draftStore,
              t: tZh,
              settingsOpen: opts.settingsOpen,
              onCloseSettings,
              active: opts.active ?? true,
            }),
          )
          await flushMicrotasks()
        })
      }

      // 1. Wide container (760px >= 680px): docked split pane layout
      await renderEmbedded({ settingsOpen: true })
      const embeddedRoot = container.querySelector('[data-apsis-embedded-lounge="true"]')!
      expect(embeddedRoot.getAttribute('data-settings-layout')).toBe('docked')
      expect(container.querySelector('[data-testid="embedded-lounge-settings-pane"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      // Never portals standalone drawer backdrop onto document.body
      expect(doc.body.querySelector('[data-testid="lounge-drawer-backdrop"]')).toBeNull()

      // Instant-save routing mode change works inside floating settings
      const roundRobinBtn = container.querySelector('[data-testid="lounge-drawer-routing-round_robin"]')!
      await act(async () => {
        roundRobinBtn.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith({
        sessionId: room.sessionId,
        routingMode: 'round_robin',
      })

      // Clicking @ mention in docked (>=680px) mode inserts token WITHOUT closing settings
      const mentionCriticBtn = container.querySelector('[data-testid="lounge-drawer-mention-critic"]')!
      act(() => {
        mentionCriticBtn.click()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toContain('@Critic')
      expect(onCloseSettings).not.toHaveBeenCalled()

      // Clicking `×` in LoungeRoomDrawer invokes onCloseSettings()
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-close-btn"]')!.click()
      })
      expect(onCloseSettings).toHaveBeenCalledTimes(1)

      // 2. Narrow container (420px < 680px): overlay sheet layout
      act(() => {
        setContainerWidth(420)
      })
      expect(embeddedRoot.getAttribute('data-settings-layout')).toBe('overlay')

      // Clicking @ mention in overlay (<680px) mode inserts token AND closes settings sheet
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-mention-architect"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toContain('@Architect')
      expect(onCloseSettings).toHaveBeenCalledTimes(2)

      // Clicking scrim invokes onCloseSettings()
      act(() => {
        container.querySelector('[data-testid="embedded-lounge-settings-scrim"]')!.click()
      })
      expect(onCloseSettings).toHaveBeenCalledTimes(3)

      // 3. Keep-alive active=false dismisses portaled scenario modal & @mention popover cleanly
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-scenario-modal-open"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal"]')).not.toBeNull()

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(textarea, '@', 1)
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()

      // Switch tab away -> active={false}
      await renderEmbedded({ settingsOpen: true, active: false })
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()

      // Escape while active={false} is ignored; while active={true} closes settings sheet
      act(() => {
        dispatchKeyDown(embeddedRoot, { key: 'Escape' })
      })
      expect(onCloseSettings).toHaveBeenCalledTimes(3)

      await renderEmbedded({ settingsOpen: true, active: true })
      act(() => {
        dispatchKeyDown(embeddedRoot, { key: 'Escape' })
      })
      expect(onCloseSettings).toHaveBeenCalledTimes(4)
    }, 760)
  })

  it('[P2-05 & UX6-P1-04] preserves stick-to-bottom across keep-alive hide/reveal and forwards active state into live adapter retention', async () => {
    await withMountedDom(async ({ container, root }) => {
      const harness = makeMultiRoomLiveHarness([makeRoomView('room_scroll')])
      harness.messagesByNorm.set('room_scroll', [
        { id: 's-1', seq: 1, role: 'user', text: 'Initial message', createdAt: '2026-12-03T11:00:00.000Z' },
      ])
      const adapter = createLiveLoungeAdapter(harness.ctx)
      activeAdapters.push(adapter)
      const draftStore = createApsisDraftStore()

      const rafQueue: Array<() => void> = []
      const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
      const prevCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame
      ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
        rafQueue.push(cb)
        return rafQueue.length
      }
      ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}

      try {
        const renderAt = async (active: boolean) => {
          await act(async () => {
            root.render(
              createElement(ApsisEmbeddedLounge, {
                sessionId: 'room_scroll',
                adapter,
                draftStore,
                t: tEn,
                settingsOpen: false,
                onCloseSettings: () => {},
                active,
              }),
            )
            await flushMicrotasks()
          })
        }

        // 1. Visible at bottom (scrollTop == scrollHeight - clientHeight)
        await renderAt(true)
        expect(harness.streamsByNorm.get('room_scroll')).toHaveLength(1)
        const streamEl = container.querySelector('[data-apsis-lounge-stream="true"]')!
        streamEl.clientHeight = 400
        streamEl.scrollHeight = 1200
        streamEl.scrollTop = 800
        act(() => {
          streamEl.dispatchEvent(createFakeEvent('scroll'))
        })

        // 2. Hide keep-alive tab (`active=false`, `display: none` collapses scrollHeight -> 0)
        await renderAt(false)
        // Idle hidden tab releases its live SSE socket!
        expect(harness.streamsByNorm.get('room_scroll')![0]!.unsub).toHaveBeenCalledTimes(1)

        // Simulate `display: none` geometry collapse + spurious browser scroll event while hidden
        streamEl.scrollHeight = 0
        streamEl.clientHeight = 0
        streamEl.scrollTop = 0
        act(() => {
          streamEl.dispatchEvent(createFakeEvent('scroll'))
        })

        // New message arrives on backend while hidden
        harness.messagesByNorm.set('room_scroll', [
          { id: 's-1', seq: 1, role: 'user', text: 'Initial message', createdAt: '2026-12-03T11:00:00.000Z' },
          { id: 's-2', seq: 2, role: 'assistant', text: 'Arrived while hidden', createdAt: '2026-12-03T11:01:00.000Z' },
        ])

        // 3. Reveal tab (`active=true`): layout expands to 1800px; stick-to-bottom MUST snap to bottom!
        streamEl.clientHeight = 400
        streamEl.scrollHeight = 1800
        streamEl.scrollTop = 0
        await renderAt(true)
        act(() => {
          while (rafQueue.length > 0) rafQueue.shift()!()
        })

        expect(streamEl.scrollTop).toBe(1800)
        expect(harness.streamsByNorm.get('room_scroll')).toHaveLength(2)
        expect(adapter.state.getSnapshot().timelines['room_scroll']?.messages.map(m => m.text)).toEqual([
          'Initial message',
          'Arrived while hidden',
        ])

        // 4. User scrolls UP (away from bottom), hides, and reveals -> MUST NOT yank back to bottom!
        streamEl.scrollTop = 120
        act(() => {
          streamEl.dispatchEvent(createFakeEvent('scroll'))
        })
        await renderAt(false)
        streamEl.scrollHeight = 0
        streamEl.clientHeight = 0
        act(() => {
          streamEl.dispatchEvent(createFakeEvent('scroll'))
        })
        streamEl.clientHeight = 400
        streamEl.scrollHeight = 2000
        streamEl.scrollTop = 120
        await renderAt(true)
        act(() => {
          while (rafQueue.length > 0) rafQueue.shift()!()
        })
        expect(streamEl.scrollTop).toBe(120)
      } finally {
        ;(globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
        ;(globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf
      }
    })
  })

  it('[R3-P2-04] threads renderCodeBlock from ApsisEmbeddedLounge -> LoungeMessageStream -> LoungeMessageItem & LoungeLiveDraftItem -> LoungeMarkdown', async () => {
    await withMountedDom(async ({ container, root }) => {
      const base = makeMockAdapter({ scenario: 'relay-streaming' })
      const draftStore = createApsisDraftStore()
      const room = base.state.getSnapshot().rooms[0]!
      const origTimeline = base.state.getSnapshot().timelines[room.sessionId]!
      const customSnap: LoungeSnapshot = {
        ...base.state.getSnapshot(),
        timelines: {
          ...base.state.getSnapshot().timelines,
          [room.sessionId]: {
            ...origTimeline,
            messages: [
              {
                id: 'msg-svg-art',
                seq: 1,
                role: 'assistant',
                text: 'Here is the diagram:\n```svg title="Orbit"\n<svg><circle r="5"/></svg>\n```',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                speaker: {
                  agentId: 'architect',
                  displayName: 'Architect',
                  accentColor: '#d2c5ac',
                  relayHop: 1,
                  turn: 1,
                },
              },
            ],
            liveDrafts: [
              {
                attemptId: 'att-draft-svg',
                sessionId: room.sessionId,
                agentId: 'critic',
                displayName: 'Critic',
                accentColor: '#97b38b',
                relayHop: 2,
                text: '```mermaid\ngraph TD; A-->B;\n```',
                reasoning: '',
                startedAt: LOUNGE_MOCK_FIXED_NOW_MS,
              },
            ],
          },
        },
      }
      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => customSnap,
          subscribe: () => () => {},
        },
      }

      const seenCalls: Array<{ readonly language: string; readonly streaming: boolean }> = []
      const renderCodeBlock = vi.fn(ctx => {
        seenCalls.push({ language: ctx.language, streaming: ctx.streaming })
        return createElement('div', {
          'data-testid': `custom-code-${ctx.language}`,
          'data-streaming': ctx.streaming ? 'true' : 'false',
        })
      })

      await act(async () => {
        root.render(
          createElement(ApsisEmbeddedLounge, {
            sessionId: room.sessionId,
            adapter,
            draftStore,
            t: tEn,
            settingsOpen: false,
            onCloseSettings: () => {},
            renderCodeBlock,
          }),
        )
        await flushMicrotasks()
      })

      expect(renderCodeBlock).toHaveBeenCalled()
      expect(seenCalls).toContainEqual({ language: 'svg', streaming: false })
      expect(seenCalls).toContainEqual({ language: 'mermaid', streaming: true })
      expect(container.querySelector('[data-testid="custom-code-svg"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="custom-code-mermaid"]')).not.toBeNull()
    })
  })
})
