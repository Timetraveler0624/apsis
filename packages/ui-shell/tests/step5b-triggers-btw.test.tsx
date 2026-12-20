import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  APSIS_BTW_ACTIONS_ENDPOINT,
  APSIS_BTW_MESSAGES_ENDPOINT,
  APSIS_TRIGGERS_ACTIONS_ENDPOINT,
  ApsisHeaderStatusUtilities,
  closeBtwCard,
  createApsisContextNodeSlot,
  createApsisTurnTriggerNodeSlot,
  createBtwInputTriggerSource,
  createHttpBtwClient,
  createHttpTriggersClient,
  getBtwCardUiState,
  openBtwCard,
  readApsisClients,
  readLiveSessionBlank,
  readLiveSessionSubagent,
  registerBtwInputTrigger,
  registerStep5bChatSlots,
  resetBtwCardUiForTest,
  toggleBtwTab,
  type ApsisBtwBranchViewLike,
  type ApsisBtwClientLike,
  type ApsisBtwMessageItemLike,
  type ApsisBtwSnapshotLike,
  type ApsisCoreInfraClientLike,
  type ApsisTriggerRuleViewLike,
  type ApsisTriggersSnapshotLike,
  type HostObservable,
} from '../src/client/chat/index.js'
import { deriveAwaySummaryItems } from '../src/client/home/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisMemoryPage,
  createMockMemoryPageAdapter,
  type ApsisMemoryPageAdapter,
} from '../src/client/memory-page/index.js'
import {
  ApsisSessionDrawer,
  buildCharacterNavItems,
  filterSessions,
  resolveCharacterPresence,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import {
  ApsisSettingsPage,
  buildRulePatchFromForm,
  createMockSettingsAdapter,
  formStateFromRule,
  type ApsisSettingsAdapter,
  type SettingsDeepLinkEnvelope,
} from '../src/client/settings/index.js'
import {
  APSIS_PRESENCE_LAST_ACTIVE_STORAGE_KEY,
  attachBrowserNotificationFallback,
  attachDesktopNotificationNavigation,
  attachPresenceReturnTracker,
  type BrowserNotificationConstructorLike,
  type BrowserNotificationInstanceLike,
} from '../src/client/shell/desktop-notifications.js'
import {
  APSIS_BTW_CONVERSATION_SLOT_NAME,
  APSIS_BTW_TAB_ID,
  APSIS_BTW_TAB_KIND,
  ApsisBtwBranchBadge,
  ApsisBtwFloatingOverlay,
  ApsisConversationWing,
  ApsisEmbeddedConversation,
  ApsisEmbeddedConversationSlotPanel,
  ConnectedWingBtwBranchBadge,
  createBtwTabController,
  EMPTY_WING_CONVERSATION_DATA,
  markInheritedBtwFlowNodes,
  type EmbeddedSessionReferenceLike,
} from '../src/client/wing/index.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

// ---------------------------------------------------------------------------
// Minimal Pure-Node Interactive DOM Harness (supports React 19, no jsdom)
// ---------------------------------------------------------------------------

interface FakeEventInit {
  readonly bubbles?: boolean
  readonly cancelable?: boolean
  readonly key?: string
  readonly code?: string
  readonly shiftKey?: boolean
  readonly isComposing?: boolean
}

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  key: string
  code: string
  shiftKey: boolean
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
    key: init?.key ?? '',
    code: init?.code ?? '',
    shiftKey: Boolean(init?.shiftKey),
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

function createInteractiveDom() {
  type Listener = { fn: (e: FakeEvent) => void; capture: boolean }

  function matchesSimple(el: FakeElement, selector: string): boolean {
    const trimmed = selector.trim()
    if (!trimmed) return false
    const attrMatches = [...trimmed.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
    const tagMatch = trimmed.match(/^[a-zA-Z0-9-]+/)
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false
    for (const m of attrMatches) {
      const attrName = m[1]!
      const expected = m[2]
      if (!el.hasAttribute(attrName)) return false
      if (expected !== undefined && el.getAttribute(attrName) !== expected) return false
    }
    return true
  }

  class FakeNode {
    readonly nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    private listeners = new Map<string, Set<Listener>>()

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
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null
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
      if (!ref) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      const idx = this.childNodes.indexOf(ref)
      child.parentNode = this
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }

    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
      }
      return child
    }

    addEventListener(
      type: string,
      fn: (e: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      for (const item of set) {
        if (item.fn === fn && item.capture === capture) return
      }
      set.add({ fn, capture })
    }

    removeEventListener(
      type: string,
      fn: (e: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const set = this.listeners.get(type)
      if (!set) return
      for (const item of [...set]) {
        if (item.fn === fn && item.capture === capture) set.delete(item)
      }
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const item of [...set]) {
            if (item.capture) item.fn(event)
          }
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const item of [...set]) {
            if (!item.capture) item.fn(event)
          }
        }
        if (!event.bubbles || event.propagationStopped) break
      }
      return !event.defaultPrevented
    }
  }

  class FakeText extends FakeNode {
    nodeValue: string
    constructor(text: string, doc: FakeDocument) {
      super(3, doc)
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
    readonly style: Record<string, unknown> = {
      setProperty() {},
      removeProperty() {},
      getPropertyValue: () => '',
    }
    private _value = ''
    private _checked = false
    private readonly ieListeners = new Map<
      string,
      Set<(e: FakeEvent & { propertyName?: string }) => void>
    >()
    selected = false
    scrollTop = 0
    scrollHeight = 100
    oninput: unknown = null
    onchange: unknown = null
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

    constructor(tagName: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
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
      return this._value
    }
    set value(v: string) {
      this._value = String(v)
      this.attributes.set('value', this._value)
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
      return this.tagName === 'INPUT' ? 'text' : ''
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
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
    querySelectorAll(selector: string): FakeElement[] {
      const result: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSimple(child, selector)) result.push(child)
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
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
    hidden = false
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
      this.defaultView = {
        document: this,
        innerWidth: 1440,
        innerHeight: 900,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matchMedia: () => ({
          matches: false,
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
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
  }

  const doc = new FakeDocument()
  const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!

  function changeInputValue(el: FakeElement, nextValue: string): void {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  function changeSelectValue(el: FakeElement, nextValue: string): void {
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    for (const opt of el.options) {
      opt.selected = opt.value === nextValue
    }
    if (tracker) tracker.setValue(prev)
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  return { doc, win: doc.defaultView, FakeElement, changeInputValue, changeSelectValue }
}

async function withMountedDom<T>(
  run: (
    env: ReturnType<typeof createInteractiveDom> & {
      readonly container: ReturnType<typeof createInteractiveDom>['doc']['body']
      readonly root: Root
    },
  ) => Promise<T> | T,
): Promise<T> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element
  const prevHTMLInputElement = g.HTMLInputElement
  const prevHTMLSelectElement = g.HTMLSelectElement
  const prevHTMLTextAreaElement = g.HTMLTextAreaElement

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.HTMLInputElement = env.FakeElement
  g.HTMLSelectElement = env.FakeElement
  g.HTMLTextAreaElement = env.FakeElement

  const container = env.doc.createElement('div')
  env.doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  try {
    return await run({ ...env, container, root })
  } finally {
    act(() => {
      root.unmount()
    })
    g.window = prevWindow
    g.document = prevDocument
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
    g.HTMLInputElement = prevHTMLInputElement
    g.HTMLSelectElement = prevHTMLSelectElement
    g.HTMLTextAreaElement = prevHTMLTextAreaElement
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function createMutableStore<T>(initial: T): HostObservable<T> & { set(next: T): void } {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

const activeDisposers: Array<() => void> = []

afterEach(() => {
  while (activeDisposers.length > 0) {
    activeDisposers.pop()?.()
  }
  resetBtwCardUiForTest()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Triggers & /btw HTTP+SSE Clients (`apsis-stores.ts`)
// ---------------------------------------------------------------------------

describe('Step 5B stores: HTTP+SSE triggers & /btw clients', () => {
  it('routes all triggers actions to /api/apsis/triggers/actions and updates snapshot optimistically', async () => {
    const initialSnap: ApsisTriggersSnapshotLike = {
      revision: 1,
      globalPaused: false,
      maxConcurrency: 2,
      runningCount: 0,
      runningRuleIds: [],
      runningSessionIds: [],
      runningAgentIds: [],
      unreadSessionIds: [],
      rules: [],
      recentRuns: [],
      awayDeliveries: [],
      recentDesktopNotifications: [],
      nativeSchedules: [],
    }
    const topicBox = createMutableStore<ApsisTriggersSnapshotLike | null>(initialSnap)
    const coreInfra: ApsisCoreInfraClientLike = {
      topicStore: vi.fn((topic: string) => {
        expect(topic).toBe('triggers')
        return topicBox as HostObservable<never>
      }),
    }

    const calls: Array<{ url: string; method?: string; body?: unknown }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const parsed = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, method: init?.method, body: parsed })
      if (parsed?.action === 'revealWebhookToken') {
        return new Response(JSON.stringify({ ok: true, token: 'apsis_wh_secret_123' }), {
          status: 200,
        })
      }
      if (parsed?.action === 'rotateWebhookToken') {
        return new Response(
          JSON.stringify({
            ok: true,
            token: 'apsis_wh_rotated_456',
            snapshot: { ...initialSnap, revision: 3 },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          snapshot: { ...initialSnap, revision: 2, globalPaused: true, maxConcurrency: 4 },
        }),
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const client = createHttpTriggersClient(coreInfra)
    expect(client.store.getSnapshot()?.globalPaused).toBe(false)

    await client.setGlobalPaused(true)
    expect(client.store.getSnapshot()?.globalPaused).toBe(true)
    expect(calls[0]).toEqual({
      url: APSIS_TRIGGERS_ACTIONS_ENDPOINT,
      method: 'POST',
      body: { action: 'setGlobalPaused', paused: true },
    })

    await client.setMaxConcurrency(4)
    expect(calls[1]?.body).toEqual({ action: 'setMaxConcurrency', maxConcurrency: 4 })

    const revealed = await client.revealWebhookToken('rule-wh')
    expect(revealed.token).toBe('apsis_wh_secret_123')

    const rotated = await client.rotateWebhookToken('rule-wh')
    expect(rotated.token).toBe('apsis_wh_rotated_456')
    expect(client.store.getSnapshot()?.revision).toBe(3)

    await client.markSessionRead('sess-t1')
    expect(calls[4]?.body).toEqual({ action: 'markSessionRead', sessionId: 'sess-t1' })

    await client.reportUserPresenceReturn(180_000)
    expect(calls[5]?.body).toEqual({ action: 'reportUserPresenceReturn', awayMs: 180_000 })
  })

  it('routes /btw actions + messages and degrades cleanly when coreInfra is absent', async () => {
    const emptyClients = readApsisClients({})
    expect(emptyClients.triggers).toBeUndefined()
    expect(emptyClients.btw).toBeUndefined()

    const initialBtw: ApsisBtwSnapshotLike = {
      revision: 1,
      hiddenSessionIds: ['btw-1'],
      branches: [
        {
          sessionId: 'btw-1',
          parentSessionId: 'sess-main',
          agentId: 'default',
          memoryMode: 'readonly',
          promoted: false,
          running: true,
          firstQuestion: 'Quick question?',
          title: 'Quick question?',
          messageCount: 1,
          streamRevision: 1,
          createdAt: '2026-12-06T08:00:00Z',
          updatedAt: '2026-12-06T08:00:01Z',
        },
      ],
    }
    const topicBox = createMutableStore<ApsisBtwSnapshotLike | null>(initialBtw)
    const coreInfra: ApsisCoreInfraClientLike = {
      topicStore: vi.fn(() => topicBox as HostObservable<never>),
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(APSIS_BTW_MESSAGES_ENDPOINT)) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'btw-1',
            running: false,
            items: [
              { id: 'm1', role: 'user', text: 'Quick question?' },
              { id: 'm2', role: 'assistant', text: 'Quick answer.' },
            ],
          }),
          { status: 200 },
        )
      }
      const parsed = JSON.parse(String(init?.body))
      if (parsed.action === 'create') {
        return new Response(
          JSON.stringify({
            ok: true,
            branch: {
              sessionId: 'btw-2',
              parentSessionId: 'sess-main',
              agentId: 'default',
              title: 'Another question?',
              firstQuestion: 'Another question?',
              memoryMode: 'readonly',
              promoted: false,
              forkedAtSeq: 4,
              inheritedEventCount: 4,
              running: true,
              messageCount: 1,
              streamRevision: 1,
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
            },
            snapshot: { ...initialBtw, revision: 2, hiddenSessionIds: ['btw-1', 'btw-2'] },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          snapshot: { ...initialBtw, revision: 3, hiddenSessionIds: [] },
        }),
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const client = createHttpBtwClient(coreInfra)
    const created = await client.create('sess-main', 'Another question?')
    expect(created.branch?.sessionId).toBe('btw-2')
    expect(client.store.getSnapshot()?.hiddenSessionIds).toContain('btw-2')

    const msgs = await client.getMessages('btw-1')
    expect(msgs.items).toHaveLength(2)
    expect(msgs.items[1]?.text).toBe('Quick answer.')

    await client.promote('btw-1')
    expect(client.store.getSnapshot()?.hiddenSessionIds).toEqual([])
    expect(fetchMock).toHaveBeenCalledWith(
      APSIS_BTW_ACTIONS_ENDPOINT,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'promote', sessionId: 'btw-1' }),
      }),
    )
  })
})

// ---------------------------------------------------------------------------
// 2. Settings「定时与触发」Section + Partner Profile Deep Link
// ---------------------------------------------------------------------------

describe('Step 5B Triggers Settings & Partner Profile Linkage', () => {
  it('supports deep-linking to Triggers filtered by partner, template creation, toggle, runNow, webhook reveal/rotate, delete, and openSession', async () => {
    const openedSessions: string[] = []
    const adapter: ApsisSettingsAdapter = createMockSettingsAdapter('default', {
      openSession: sid => openedSessions.push(sid),
    })
    activeDisposers.push(() => adapter.dispose())

    const deepLinkBox = createMutableStore<SettingsDeepLinkEnvelope | null>({
      target: { section: 'triggers', agentId: 'default' },
      seq: 1,
    })
    const consumed: number[] = []

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      act(() => {
        root.render(
          createElement(ApsisSettingsPage, {
            adapter,
            deepLink: deepLinkBox,
            onConsumeDeepLink: seq => {
              consumed.push(seq)
              deepLinkBox.set(null)
            },
          }),
        )
      })
      await flushMicrotasks()

      // Consumed deep link, navigated straight to Triggers section with partner filter banner
      expect(consumed).toEqual([1])
      expect(container.querySelector('[data-apsis-settings-section="triggers"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="triggers-agent-filter-banner"]')).not.toBeNull()

      // Clear filter shows all rules (including partner-2's webhook rule)
      const clearBtn = container.querySelector('[data-testid="triggers-clear-filter-btn"]')
      expect(clearBtn).not.toBeNull()
      act(() => {
        clearBtn!.click()
      })
      await flushMicrotasks()
      expect(container.querySelector('[data-testid="triggers-agent-filter-banner"]')).toBeNull()

      // Toggle global pause
      const pauseToggle = container.querySelector('[data-testid="triggers-global-pause-toggle"]')
      expect(pauseToggle).not.toBeNull()
      act(() => {
        pauseToggle!.click()
      })
      await flushMicrotasks()
      expect(adapter.triggers.state.getSnapshot().snapshot?.globalPaused).toBe(true)

      // Open dedicated session for existing rule
      const openSessionBtn = container.querySelector('[data-testid="trigger-open-session-trig_hb_1"]')
      expect(openSessionBtn).not.toBeNull()
      act(() => {
        openSessionBtn!.click()
      })
      expect(openedSessions).toEqual(['sess_trig_hb_1'])

      // Webhook rule: plaintext token is hidden until Reveal is clicked, then Rotate updates it
      const webhookBox = container.querySelector('[data-testid="trigger-webhook-trig_hook_1"]')
      expect(webhookBox).not.toBeNull()
      expect(webhookBox!.textContent).not.toContain('apsis_hook_demo_token_01')

      const revealBtn = container.querySelector('[data-testid="trigger-reveal-token-trig_hook_1"]')
      act(() => {
        revealBtn!.click()
      })
      await flushMicrotasks()
      expect(
        container.querySelector('[data-testid="trigger-webhook-trig_hook_1"]')?.textContent,
      ).toContain('apsis_hook_demo_token_01')

      const rotateBtn = container.querySelector('[data-testid="trigger-rotate-token-trig_hook_1"]')
      act(() => {
        rotateBtn!.click()
      })
      await flushMicrotasks()
      expect(
        container.querySelector('[data-testid="trigger-webhook-trig_hook_1"]')?.textContent,
      ).toContain('apsis_hook_rotated_')

      // Template quick-start starts collapsed when rules already exist -> expand -> pre-fills form -> save creates a new rule
      const beforeCount = adapter.triggers.state.getSnapshot().snapshot?.rules.length ?? 0
      const templatesDisclosure = container.querySelector('[data-testid="triggers-templates-disclosure"]')
      expect(templatesDisclosure).not.toBeNull()
      expect(templatesDisclosure!.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        templatesDisclosure!.click()
      })
      const probeTemplateBtn = container.querySelector('[data-testid="triggers-template-probe"]')
      expect(probeTemplateBtn).not.toBeNull()
      act(() => {
        probeTemplateBtn!.click()
      })
      await flushMicrotasks()

      const nameInput = container.querySelector('[data-testid="triggers-form-name"]')
      expect(nameInput).not.toBeNull()
      act(() => {
        changeInputValue(nameInput!, 'Build Health Probe')
      })
      const submitBtn = container.querySelector('[data-testid="triggers-form-submit"]')
      expect(submitBtn).not.toBeNull()
      act(() => {
        submitBtn!.click()
      })
      await flushMicrotasks()
      expect(adapter.triggers.state.getSnapshot().snapshot?.rules.length).toBe(beforeCount + 1)

      // Logs disclosure & native DSH schedules card exist
      const logsToggle = container.querySelector('[data-testid="triggers-logs-disclosure"]')
      expect(logsToggle).not.toBeNull()
      act(() => {
        logsToggle!.click()
      })
      expect(container.querySelector('[data-testid="triggers-native-schedules-card"]')).not.toBeNull()

      // 2-step delete confirm removes the rule
      const deleteBtn = container.querySelector('[data-testid="trigger-delete-trig_hook_1"]')
      expect(deleteBtn).not.toBeNull()
      act(() => {
        deleteBtn!.click()
      })
      const confirmDeleteBtn = container.querySelector(
        '[data-testid="trigger-confirm-delete-trig_hook_1"]',
      )
      expect(confirmDeleteBtn).not.toBeNull()
      act(() => {
        confirmDeleteBtn!.click()
      })
      await flushMicrotasks()
      expect(
        adapter.triggers.state
          .getSnapshot()
          .snapshot?.rules.some(r => r.id === 'trig_hook_1'),
      ).toBe(false)
    })
  })

  it('keeps Triggers centralized in Settings → Automation without duplicating a Triggers card on Partner Profile (M5)', async () => {
    const memAdapter: ApsisMemoryPageAdapter = createMockMemoryPageAdapter({
      scenario: 'default',
    })
    activeDisposers.push(() => memAdapter.dispose())

    await withMountedDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter: memAdapter,
          }),
        )
      })
      await flushMicrotasks()

      // M5 consolidated partner tabs to Profile | Memories only — no redundant Settings/Triggers tab
      expect(container.querySelector('[data-testid="memory-tab-settings"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-triggers-card"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Home-Away Deliveries, Presence ('solo' vs 'busy'), & Left Drawer Filtering
// ---------------------------------------------------------------------------

describe('Step 5B Home-Away, Presence, and Left Drawer Integration', () => {
  const sampleTriggersSnapshot: ApsisTriggersSnapshotLike = {
    revision: 2,
    globalPaused: false,
    maxConcurrency: 2,
    runningCount: 1,
    runningRuleIds: ['r-hb'],
    runningSessionIds: ['sess-trigger-bg'],
    runningAgentIds: ['partner-a'],
    unreadSessionIds: ['sess-trigger-unread'],
    rules: [
      {
        id: 'r-hb',
        name: 'Evening Heartbeat',
        agentId: 'partner-a',
        kind: 'heartbeat',
        enabled: true,
        contextMode: 'dedicated_session',
        sessionMemoryMode: 'readonly',
        channels: ['session_message', 'home_away'],
        sessionId: 'sess-trigger-bg',
        running: true,
        runsToday: 1,
        hasUnread: false,
        unreadCount: 0,
        createdAt: '2026-12-06T08:00:00Z',
        updatedAt: '2026-12-06T09:00:00Z',
      } satisfies ApsisTriggerRuleViewLike,
    ],
    recentRuns: [],
    awayDeliveries: [
      {
        id: 'away-1',
        ruleId: 'r-hb',
        ruleName: 'Evening Heartbeat',
        kind: 'solo',
        agentId: 'partner-a',
        sessionId: 'sess-trigger-unread',
        text: 'Drafted brief notes while you were away.',
        timestamp: Date.now() - 60_000,
      },
      {
        id: 'away-2',
        ruleId: 'r-sched',
        ruleName: 'Morning Digest',
        kind: 'task',
        agentId: 'partner-a',
        sessionId: 'sess-trigger-digest',
        text: 'Compiled daily summary.',
        timestamp: Date.now() - 120_000,
      },
    ],
    recentDesktopNotifications: [],
    nativeSchedules: [],
  }

  const sampleBtwSnapshot: ApsisBtwSnapshotLike = {
    revision: 1,
    hiddenSessionIds: ['sess-btw-hidden'],
    branches: [
      {
        sessionId: 'sess-btw-hidden',
        parentSessionId: 'sess-main',
        agentId: 'partner-a',
        memoryMode: 'readonly',
        promoted: false,
        running: true,
        firstQuestion: 'Side question',
        messageCount: 1,
        streamRevision: 1,
        createdAt: '2026-12-06T09:00:00Z',
        updatedAt: '2026-12-06T09:00:01Z',
      },
    ],
  }

  it('includes triggersSnapshot.awayDeliveries in Home-Away summary with sessionId click-through', () => {
    const items = deriveAwaySummaryItems(null, tEn, undefined, {
      triggersSnapshot: sampleTriggersSnapshot,
    })
    expect(items.some(item => item.id === 'trigger:away-1' && item.kind === 'solo')).toBe(true)
    expect(items.some(item => item.id === 'trigger:away-2' && item.kind === 'task')).toBe(true)
    const first = items.find(item => item.id === 'trigger:away-1')
    expect(first?.sessionId).toBe('sess-trigger-unread')
    expect(first?.text).toContain('Drafted brief notes')
    expect(first?.detail).toContain('Evening Heartbeat')
  })

  it('lights solo (not busy) when only background triggers run, and ignores hidden /btw sessions', () => {
    const bgSessions: NavigationSessionItem[] = [
      {
        id: 'sess-trigger-bg',
        title: 'Heartbeat Session',
        agentId: 'partner-a',
        running: true,
        isTriggerSession: true,
      },
      {
        id: 'sess-btw-hidden',
        title: 'Hidden BTW',
        agentId: 'partner-a',
        running: true,
        isSideQuestion: true,
      },
    ]

    const soloPresence = resolveCharacterPresence('partner-a', bgSessions, null, null, {
      triggersSnapshot: sampleTriggersSnapshot,
      btwSnapshot: sampleBtwSnapshot,
    })
    expect(soloPresence).toBe('solo')

    // Foreground non-trigger session running -> 'busy'
    const fgSessions: NavigationSessionItem[] = [
      ...bgSessions,
      {
        id: 'sess-foreground',
        title: 'Foreground Chat',
        agentId: 'partner-a',
        running: true,
      },
    ]
    const busyPresence = resolveCharacterPresence('partner-a', fgSessions, null, null, {
      triggersSnapshot: sampleTriggersSnapshot,
      btwSnapshot: sampleBtwSnapshot,
    })
    expect(busyPresence).toBe('busy')
  })

  it('hides unpromoted /btw sessions from left drawer, surfaces promoted ones, and renders calm unread micro-dot', () => {
    const allSessions: NavigationSessionItem[] = [
      {
        id: 'sess-main',
        title: 'Main Chat',
        agentId: 'partner-a',
        updatedAt: 300,
      },
      {
        id: 'sess-btw-hidden',
        title: 'Hidden BTW Branch',
        agentId: 'partner-a',
        updatedAt: 400,
      },
      {
        id: 'sess-trigger-unread',
        title: 'Heartbeat Delivery',
        agentId: 'partner-a',
        isTriggerSession: true,
        hasUnreadTrigger: true,
        running: false,
        updatedAt: 200,
      },
    ]

    // Hidden while in btwSnapshot.hiddenSessionIds
    const filteredHidden = filterSessions(allSessions, {
      scope: 'partner-a',
      btwSnapshot: sampleBtwSnapshot,
    })
    expect(filteredHidden.map(s => s.id)).toEqual(['sess-main', 'sess-trigger-unread'])

    // Surfaces immediately after promotion (removed from hiddenSessionIds)
    const filteredPromoted = filterSessions(allSessions, {
      scope: 'partner-a',
      btwSnapshot: { ...sampleBtwSnapshot, hiddenSessionIds: [] },
    })
    expect(filteredPromoted.map(s => s.id)).toContain('sess-btw-hidden')

    // buildCharacterNavItems counts exclude hidden /btw sessions
    const navItems = buildCharacterNavItems(
      [{ agentId: 'partner-a', displayName: 'Partner A', isDefault: true }],
      allSessions,
      null,
      null,
      { triggersSnapshot: sampleTriggersSnapshot, btwSnapshot: sampleBtwSnapshot },
    )
    expect(navItems[0]?.activeSessionCount).toBe(2)

    // Drawer markup renders calm unread micro-dot for unread idle trigger session & hides /btw session
    const html = renderToStaticMarkup(
      createElement(ApsisSessionDrawer, {
        mode: 'pinned',
        open: true,
        characterId: 'partner-a',
        characterName: 'Partner A',
        sessions: allSessions,
        activeSessionId: 'sess-main',
        btwSnapshot: sampleBtwSnapshot,
        onSelectSession: () => {},
        onNewChat: () => {},
        t: tZh,
      }),
    )
    expect(html).not.toContain('Hidden BTW Branch')
    expect(html).toContain('Heartbeat Delivery')
    expect(html).toContain('data-apsis-trigger-unread-dot="true"')
  })
})

// ---------------------------------------------------------------------------
// 4. Timeline Wake Divider (`TriggerWakeNode`)
// ---------------------------------------------------------------------------

describe('Step 5B Timeline Wake Divider (conversation.chat.node[key="turn-trigger"])', () => {
  it('hides apsis:trigger-stateless-anchor completely and renders quiet expandable hairline for apsis:trigger-wake', async () => {
    const SlotComp = createApsisTurnTriggerNodeSlot(() => tZh)

    // 1. Stateless anchor -> completely invisible (null)
    const hiddenHtml = renderToStaticMarkup(
      createElement(SlotComp, {
        node: {
          kind: 'turn-trigger',
          data: {
            source: { kind: 'apsis:trigger-stateless-anchor' },
          },
        },
      }),
    )
    expect(hiddenHtml).toBe('')

    // 2. Wake divider -> renders hairline & expands details on click
    await withMountedDom(({ container, root }) => {
      act(() => {
        root.render(
          createElement(SlotComp, {
            node: {
              kind: 'turn-trigger',
              data: {
                source: {
                  kind: 'apsis:trigger-wake',
                  wakeKind: 'heartbeat',
                  ruleName: '夜间整理',
                  firedAt: Date.parse('2026-12-06T09:15:00Z'),
                  summary: 'Checked workspace logs and left a brief note.',
                },
              },
            },
          }),
        )
      })

      const divider = container.querySelector('[data-apsis-trigger-wake="true"]')
      expect(divider).not.toBeNull()
      expect(divider!.textContent).toContain('自主心跳')
      expect(divider!.textContent).toContain('夜间整理')
      expect(container.querySelector('[data-apsis-trigger-wake-detail="true"]')).toBeNull()

      const toggleBtn = divider!.querySelector('button')
      expect(toggleBtn).not.toBeNull()
      act(() => {
        toggleBtn!.click()
      })
      const details = container.querySelector('[data-apsis-trigger-wake-detail="true"]')
      expect(details).not.toBeNull()
      expect(details!.textContent).toContain('Checked workspace logs')
    })

    // 3. Native DSH triggers preserve neutral compact rendering
    const nativeHtml = renderToStaticMarkup(
      createElement(SlotComp, {
        node: {
          kind: 'turn-trigger',
          data: {
            source: { kind: 'schedule', name: 'hourly-sync' },
          },
        },
      }),
    )
    expect(nativeHtml).toContain('data-apsis-native-trigger="true"')
    expect(nativeHtml).toContain('hourly-sync')
  })
})

// ---------------------------------------------------------------------------
// 5. `/btw` Input Trigger, Header Pill, Wing Badge & Floating Glass Card
// ---------------------------------------------------------------------------

describe('Step 5B /btw Input Trigger & Floating Glass Card', () => {
  it('registers /btw trigger, executes while parent session.running === true, and refuses blank/empty input cleanly', async () => {
    const createdCalls: Array<{ parentSessionId: string; question: string }> = []
    const btwClient: ApsisBtwClientLike = {
      store: createMutableStore<ApsisBtwSnapshotLike | null>({
        revision: 1,
        hiddenSessionIds: [],
        branches: [],
      }),
      create: vi.fn(async (parentSessionId: string, question: string) => {
        createdCalls.push({ parentSessionId, question })
        return {
          ok: true,
          branch: {
            sessionId: 'btw-new-1',
            parentSessionId,
            title: question,
            firstQuestion: question,
            memoryMode: 'readonly',
            promoted: false,
            forkedAtSeq: 2,
            inheritedEventCount: 2,
            running: true,
            messageCount: 1,
            streamRevision: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        }
      }),
      getMessages: vi.fn(async () => ({ ok: true, sessionId: 'btw-new-1', running: false, items: [] })),
      followup: vi.fn(async () => ({ ok: true })),
      cancel: vi.fn(async () => ({ ok: true })),
      promote: vi.fn(async () => ({ ok: true })),
      deleteBranch: vi.fn(async () => ({ ok: true })),
    }

    const registeredSources: Array<{ readonly trigger: string; readonly name: string }> = []
    const disposeSpy = vi.fn()
    const inputTriggersSvc = {
      registerSource: (src: { readonly trigger: string; readonly name: string }) => {
        registeredSources.push(src)
        return disposeSpy
      },
    }
    const mockCtx = {
      get: (key: string) =>
        key === 'apsisBtwClient'
          ? btwClient
          : key === 'inputTriggers'
            ? inputTriggersSvc
            : undefined,
      slots: {
        register: vi.fn(() => vi.fn()),
      },
    }

    const disposeStep5b = registerStep5bChatSlots(mockCtx, () => tEn)
    expect(registeredSources).toHaveLength(1)
    expect(registeredSources[0]?.trigger).toBe('/')
    expect(registeredSources[0]?.name).toBe('apsis-btw')

    const source = createBtwInputTriggerSource({
      getT: () => tEn,
      getBtwClient: () => btwClient,
    })

    const runningSession = { sessionId: 'sess-active', running: true, blank: false }
    const blankSession = { sessionId: 'sess-blank', running: false, blank: true }

    // 1. Surfaces `/btw` in slash picker (even while session.running === true)
    const candidates = await source.candidates(runningSession, {
      query: 'bt',
      position: 'leading',
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.name).toBe('btw')

    // 2. Claiming `/btw` via space or claim returns native CommandClaim
    const claim = await source.matchClaim?.(runningSession, '/btw', new AbortController().signal)
    expect(claim?.name).toBe('btw')
    expect(claim?.token).toBe('/btw ')

    // 3. Works immediately while parent session.running === true!
    const outcome = await claim!.submit('why is the build slow?')
    expect(outcome.kind).toBe('success')
    expect(createdCalls).toEqual([
      { parentSessionId: 'sess-active', question: 'why is the build slow?' },
    ])
    expect(getBtwCardUiState('sess-active')).toMatchObject({
      open: true,
      activeBranchSessionId: 'btw-new-1',
    })

    // 4. Refuses blank session cleanly
    const blankClaim = source.onPick({
      candidate: candidates[0]!,
      session: blankSession,
    })
    expect(blankClaim).toBeUndefined()
    await expect(
      source.matchEnter?.(blankSession, '/btw hello?', new AbortController().signal),
    ).rejects.toThrow()

    // 5. Refuses empty question cleanly
    const emptyOutcome = await claim!.submit('   ')
    expect(emptyOutcome.kind).toBe('error')
    expect(createdCalls).toHaveLength(1)

    // 6. Teardown cleans up cleanly
    disposeStep5b()
    expect(disposeSpy).toHaveBeenCalledTimes(1)

    // Direct registerBtwInputTrigger also disposes safely when inputTriggers absent
    const noopDispose = registerBtwInputTrigger({}, { resolveT: () => tEn })
    expect(() => noopDispose()).not.toThrow()
  })

  it('renders Header /btw pill, Wing branch badge, and interactive floating /btw card with multi-branch switch, live sync, followup, promote, and delete', async () => {
    const branch1: ApsisBtwBranchViewLike = {
      sessionId: 'btw-1',
      parentSessionId: 'sess-parent',
      agentId: 'default',
      memoryMode: 'readonly',
      promoted: false,
      forkedAtSeq: 2,
      inheritedEventCount: 2,
      running: false,
      firstQuestion: 'First side question',
      title: 'First side question',
      lastAssistantPreview: 'First concise answer',
      messageCount: 2,
      streamRevision: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_060_000,
    }
    const branch2: ApsisBtwBranchViewLike = {
      sessionId: 'btw-2',
      parentSessionId: 'sess-parent',
      agentId: 'default',
      memoryMode: 'incognito',
      promoted: false,
      forkedAtSeq: 3,
      inheritedEventCount: 3,
      running: true,
      firstQuestion: 'Second side question',
      title: 'Second side question',
      messageCount: 1,
      streamRevision: 1,
      createdAt: 1_700_000_120_000,
      updatedAt: 1_700_000_125_000,
    }

    const btwStore = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      hiddenSessionIds: ['btw-1', 'btw-2'],
      branches: [branch1, branch2],
    })

    const messagesByBranch: Record<string, ApsisBtwMessageItemLike[]> = {
      'btw-1': [
        { id: 'u1', seq: 3, role: 'user', text: 'First side question' },
        { id: 'a1', seq: 4, role: 'assistant', text: 'First concise answer' },
      ],
      'btw-2': [
        { id: 'u2', seq: 4, role: 'user', text: 'Second side question' },
        { id: 't2', seq: 5, role: 'tool', text: '', toolName: 'read_file', toolStatus: 'running' },
        { id: 'a2', seq: 6, role: 'assistant', text: 'Streaming partial...' },
      ],
    }

    const promotedSessions: string[] = []
    const btwClient: ApsisBtwClientLike = {
      store: btwStore,
      create: vi.fn(async () => ({ ok: true, branch: branch1 })),
      getMessages: vi.fn(async (sid: string) => ({
        ok: true,
        sessionId: sid,
        running: sid === 'btw-2',
        items: [...(messagesByBranch[sid] ?? [])],
      })),
      followup: vi.fn(async (sid: string, text: string) => {
        messagesByBranch[sid] = [
          ...(messagesByBranch[sid] ?? []),
          { id: `u-${Date.now()}`, seq: 10, role: 'user', text },
        ]
        return { ok: true }
      }),
      cancel: vi.fn(async () => ({ ok: true })),
      promote: vi.fn(async (sid: string) => {
        btwStore.set({
          revision: 3,
          hiddenSessionIds: ['btw-2'],
          branches: [branch2],
        })
        return { ok: true, branch: { ...branch1, sessionId: sid, promoted: true } }
      }),
      deleteBranch: vi.fn(async (sid: string) => {
        const remaining = (btwStore.getSnapshot()?.branches ?? []).filter(b => b.sessionId !== sid)
        btwStore.set({
          revision: 4,
          hiddenSessionIds: remaining.map(b => b.sessionId),
          branches: remaining,
        })
        return { ok: true }
      }),
    }

    // Header pill markup renders when btwBranchCount > 0
    const headerHtml = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: {
          hasSnapshot: true,
          status: 'ready',
          preferredProviderId: null,
          fallbackOrder: [],
          providers: [],
          lastError: null,
        },
        background: {
          isActive: false,
          runningCount: 0,
          queuedCount: 0,
          isDreaming: false,
          activeTasks: [],
          recentFinishedTasks: [],
        },
        btwBranchCount: 2,
        onOpenBtwCard: () => {},
        t: tZh,
      }),
    )
    expect(headerHtml).toContain('data-apsis-btw-header-pill="true"')

    // Right Wing slot renders ConnectedWingBtwBranchBadge inside ApsisConversationWing
    const wingHtml = renderToStaticMarkup(
      createElement(ApsisConversationWing, {
        sessionId: 'sess-parent',
        data: EMPTY_WING_CONVERSATION_DATA,
        sideQuestionSlot: createElement(ConnectedWingBtwBranchBadge, {
          parentSessionId: 'sess-parent',
          btwClient,
          t: tZh,
        }),
        t: tZh,
      }),
    )
    expect(wingHtml).toContain('data-apsis-wing-btw-slot="true"')
    expect(wingHtml).toContain('data-apsis-btw-wing-entry="true"')
    expect(wingHtml).toContain('First side question')

    // Interactive floating glass card
    openBtwCard('sess-parent', 'btw-1')

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      act(() => {
        root.render(
          createElement(ApsisBtwFloatingOverlay, {
            parentSessionId: 'sess-parent',
            btwClient,
            onOpenPromotedSession: sid => {
              promotedSessions.push(sid)
            },
            t: tZh,
          }),
        )
      })
      await flushMicrotasks()

      const card = container.querySelector('[data-apsis-btw-card="true"]')
      expect(card).not.toBeNull()
      expect(card!.getAttribute('data-btw-memory-mode')).toBe('readonly')
      expect(card!.textContent).toContain('First concise answer')

      // Send a follow-up in branch 1
      const input = container.querySelector('[data-apsis-btw-input="true"]')
      expect(input).not.toBeNull()
      act(() => {
        changeInputValue(input!, 'Follow-up detail?')
      })
      const sendBtn = container.querySelector('[data-apsis-btw-action="send"]')
      act(() => {
        sendBtn!.click()
      })
      await flushMicrotasks()
      expect(btwClient.followup).toHaveBeenCalledWith('btw-1', 'Follow-up detail?')

      // Switch to branch 2 (incognito & streaming -> stop button visible)
      const tab2 = container.querySelector('[data-apsis-btw-branch-tab="btw-2"]')
      expect(tab2).not.toBeNull()
      act(() => {
        tab2!.click()
      })
      await flushMicrotasks()
      expect(container.querySelector('[data-apsis-btw-card="true"]')?.getAttribute('data-btw-memory-mode')).toBe(
        'incognito',
      )
      expect(container.textContent).toContain('read_file')

      const stopBtn = container.querySelector('[data-apsis-btw-action="stop"]')
      expect(stopBtn).not.toBeNull()
      act(() => {
        stopBtn!.click()
      })
      await flushMicrotasks()
      expect(btwClient.cancel).toHaveBeenCalledWith('btw-2')

      // Stream revision advance triggers automatic message refresh
      messagesByBranch['btw-2'] = [
        { id: 'u2', seq: 4, role: 'user', text: 'Second side question' },
        { id: 'a2', seq: 6, role: 'assistant', text: 'Completed live answer!' },
      ]
      act(() => {
        btwStore.set({
          revision: 2,
          hiddenSessionIds: ['btw-1', 'btw-2'],
          branches: [branch1, { ...branch2, running: false, streamRevision: 2 }],
        })
      })
      await flushMicrotasks()
      expect(container.textContent).toContain('Completed live answer!')

      // 2-step delete on branch 2
      const deleteBtn = container.querySelector('[data-apsis-btw-action="delete"]')
      act(() => {
        deleteBtn!.click()
      })
      const confirmDeleteBtn = container.querySelector('[data-apsis-btw-action="confirm-delete"]')
      expect(confirmDeleteBtn).not.toBeNull()
      act(() => {
        confirmDeleteBtn!.click()
      })
      await flushMicrotasks()
      expect(btwClient.deleteBranch).toHaveBeenCalledWith('btw-2')

      // Promote remaining branch 1 -> closes card & opens promoted session
      const promoteBtn = container.querySelector('[data-apsis-btw-action="promote"]')
      expect(promoteBtn).not.toBeNull()
      act(() => {
        promoteBtn!.click()
      })
      await flushMicrotasks()
      expect(btwClient.promote).toHaveBeenCalledWith('btw-1')
      expect(promotedSessions).toEqual(['btw-1'])
      expect(getBtwCardUiState('sess-parent').open).toBe(false)
    })

    // Also verify ApsisBtwBranchBadge opens card when clicked
    await withMountedDom(({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisBtwBranchBadge, {
            parentSessionId: 'sess-parent',
            branches: [branch1],
            t: tEn,
          }),
        )
      })
      const btn = container.querySelector('[data-apsis-btw-wing-branch="btw-1"]')
      expect(btn).not.toBeNull()
      act(() => {
        btn!.click()
      })
      expect(getBtwCardUiState('sess-parent')).toMatchObject({
        open: true,
        activeBranchSessionId: 'btw-1',
      })
      closeBtwCard('sess-parent')
      expect(getBtwCardUiState('sess-parent').open).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Desktop Notification Navigation & Browser Fallback
// ---------------------------------------------------------------------------

describe('Step 5B Desktop Notification Click Navigation & Browser Fallback', () => {
  it('consumes cold-start pending navigation and live preload events with deduplication and clean teardown', async () => {
    let liveCb: ((payload: { id?: string; sessionId: string; agentId?: string }) => void) | null =
      null
    const unsubSpy = vi.fn()
    const navigated: Array<{ id?: string; sessionId: string; agentId?: string }> = []

    const dispose = attachDesktopNotificationNavigation({
      desktopBridge: {
        onNavigateSession(cb) {
          liveCb = cb
          return unsubSpy
        },
        async consumePendingNavigation() {
          return { id: 'notif-1', sessionId: 'sess-cold-1', agentId: 'partner-a' }
        },
      },
      onNavigateSession: payload => navigated.push(payload),
    })

    await flushMicrotasks()
    expect(navigated).toEqual([{ id: 'notif-1', sessionId: 'sess-cold-1', agentId: 'partner-a' }])

    // Duplicate ID from live stream is deduplicated
    liveCb?.({ id: 'notif-1', sessionId: 'sess-cold-1' })
    expect(navigated).toHaveLength(1)

    // New live notification navigates
    liveCb?.({ id: 'notif-2', sessionId: 'sess-live-2' })
    expect(navigated).toHaveLength(2)
    expect(navigated[1]?.sessionId).toBe('sess-live-2')

    // Teardown unsubscribes & ignores subsequent callbacks
    dispose()
    expect(unsubSpy).toHaveBeenCalledTimes(1)
    liveCb?.({ id: 'notif-3', sessionId: 'sess-after-dispose' })
    expect(navigated).toHaveLength(2)
  })

  it('activates browser Web Notification fallback strictly without desktop bridge, suppresses mount history, and focuses + navigates on click', () => {
    const store = createMutableStore<ApsisTriggersSnapshotLike | null>({
      revision: 1,
      globalPaused: false,
      maxConcurrency: 2,
      runningCount: 0,
      runningRuleIds: [],
      runningSessionIds: [],
      runningAgentIds: [],
      unreadSessionIds: [],
      rules: [],
      recentRuns: [],
      awayDeliveries: [],
      recentDesktopNotifications: [
        {
          id: 'old-notif',
          ruleId: 'r1',
          agentId: 'default',
          sessionId: 'sess-old',
          title: 'Old Notification',
          body: 'Should not fire on mount',
          createdAt: '2026-12-06T07:00:00Z',
        },
      ],
      nativeSchedules: [],
    })

    const createdNotifs: Array<{
      title: string
      body?: string
      instance: BrowserNotificationInstanceLike
      closed: boolean
    }> = []

    class FakeNotification implements BrowserNotificationInstanceLike {
      static permission = 'granted'
      onclick: (() => void) | null = null
      private readonly rec: (typeof createdNotifs)[number]
      constructor(title: string, options?: { readonly body?: string }) {
        this.rec = { title, body: options?.body, instance: this, closed: false }
        createdNotifs.push(this.rec)
      }
      close(): void {
        this.rec.closed = true
      }
    }

    // 1. Suppressed when Electron desktop bridge is present
    const noopDispose = attachBrowserNotificationFallback({
      triggersStore: store,
      hasDesktopBridge: true,
      NotificationCtor: FakeNotification as unknown as BrowserNotificationConstructorLike,
      onNavigateSession: () => {},
    })
    store.set({
      ...store.getSnapshot()!,
      revision: 2,
      recentDesktopNotifications: [
        ...store.getSnapshot()!.recentDesktopNotifications,
        {
          id: 'ignored-in-desktop',
          ruleId: 'r1',
          agentId: 'default',
          sessionId: 'sess-desktop',
          title: 'Desktop Handled',
          body: 'Should stay silent in web fallback',
          createdAt: '2026-12-06T08:00:00Z',
        },
      ],
    })
    expect(createdNotifs).toHaveLength(0)
    noopDispose()

    // 2. Active in browser mode: suppresses existing history, fires only for brand-new IDs
    const focused = vi.fn()
    const navigated: string[] = []
    const dispose = attachBrowserNotificationFallback({
      triggersStore: store,
      hasDesktopBridge: false,
      NotificationCtor: FakeNotification as unknown as BrowserNotificationConstructorLike,
      focusWindow: focused,
      onNavigateSession: target => navigated.push(target.sessionId),
    })
    expect(createdNotifs).toHaveLength(0)

    store.set({
      ...store.getSnapshot()!,
      revision: 3,
      recentDesktopNotifications: [
        ...store.getSnapshot()!.recentDesktopNotifications,
        {
          id: 'fresh-notif-1',
          ruleId: 'r1',
          agentId: 'default',
          sessionId: 'sess-fresh-1',
          title: 'Morning Brief Ready',
          body: 'Summary available.',
          createdAt: '2026-12-06T09:00:00Z',
        },
      ],
    })
    expect(createdNotifs).toHaveLength(1)
    expect(createdNotifs[0]?.title).toBe('Morning Brief Ready')

    // Click focuses window and navigates to sessionId
    createdNotifs[0]!.instance.onclick?.()
    expect(focused).toHaveBeenCalledTimes(1)
    expect(navigated).toEqual(['sess-fresh-1'])
    expect(createdNotifs[0]?.closed).toBe(true)

    // Duplicate ID does not re-notify
    store.set({ ...store.getSnapshot()!, revision: 4 })
    expect(createdNotifs).toHaveLength(1)

    dispose()
  })
})

// ---------------------------------------------------------------------------
// 7. Step 5B Review Hardening Regressions (Items 1–7)
// ---------------------------------------------------------------------------

describe('Step 5B Hardening Regressions', () => {
  it('Item 1: buildRulePatchFromForm preserves enabled/timezone/policy, sends minimal diff, and explicitly clears optional fields with null', () => {
    const pausedRule: ApsisTriggerRuleViewLike = {
      id: 'rule-paused-1',
      name: 'Morning Report',
      description: 'Initial note',
      enabled: false,
      kind: 'schedule',
      agentId: 'default',
      mode: 'task',
      memoryMode: 'readonly',
      cwd: 'd:/work/project',
      contextMode: 'stateless',
      prompt: 'Summarize morning updates',
      channels: ['session', 'home-away'],
      schedule: { cron: '0 9 * * *', timezone: 'Asia/Shanghai' },
      quietHours: { enabled: true, start: '23:00', end: '08:00' },
      dailyBudget: { enabled: true, maxRunsPerDay: 5 },
      cooldownMs: 10 * 60_000,
      policy: {
        mode: 'custom',
        allowTools: ['read_file'],
        denyCommands: ['rm'],
      },
      hasUnread: false,
      unreadCount: 0,
      running: false,
      runsToday: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    }

    // 1. Unmodified form produces an empty patch (does NOT flip `enabled: false`!)
    const initialForm = formStateFromRule(pausedRule)
    expect(buildRulePatchFromForm(pausedRule, initialForm)).toEqual({})

    // 2. Editing schedule cron + clearing optional fields preserves timezone & policy and sends explicit nulls
    const editedForm = {
      ...initialForm,
      name: 'Morning Report v2',
      description: '',
      cwd: '',
      cron: '30 8 * * 1-5',
      quietHoursEnabled: false,
      dailyBudgetEnabled: false,
      cooldownMinutes: '',
      policyMode: 'strict' as const,
    }
    const patch = buildRulePatchFromForm(pausedRule, editedForm)
    expect(patch).not.toHaveProperty('enabled')
    expect(patch).toEqual({
      name: 'Morning Report v2',
      description: null,
      cwd: null,
      schedule: { cron: '30 8 * * 1-5', timezone: 'Asia/Shanghai' },
      quietHours: null,
      dailyBudget: null,
      cooldownMs: null,
      policy: {
        mode: 'strict',
        allowTools: ['read_file'],
        denyCommands: ['rm'],
      },
    })
  })

  it('Item 2: /btw input trigger reads live blank status from sessions store even when DSH session projection omits blank', async () => {
    const btwClient: ApsisBtwClientLike = {
      store: createMutableStore<ApsisBtwSnapshotLike | null>({
        revision: 1,
        branches: [],
        branchesByParent: {},
        hiddenSessionIds: [],
      }),
      create: vi.fn(async () => ({
        ok: true,
        branch: {
          sessionId: 'btw-x',
          parentSessionId: 'sess-live',
          title: 'q',
          firstQuestion: 'q',
          memoryMode: 'readonly',
          promoted: false,
          forkedAtSeq: 1,
          inheritedEventCount: 1,
          running: true,
          messageCount: 1,
          streamRevision: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      })),
      followup: vi.fn(async () => ({})),
      cancel: vi.fn(async () => ({})),
      promote: vi.fn(async () => ({})),
      deleteBranch: vi.fn(async () => ({})),
      getMessages: vi.fn(async () => ({
        sessionId: 'btw-x',
        running: false,
        memoryMode: 'readonly',
        streamRevision: 1,
        items: [],
      })),
    }

    const sessionsListStore = createMutableStore({
      byId: {
        'sess-blank-live': { id: 'sess-blank-live', blank: true },
        'sess-active-live': { id: 'sess-active-live', blank: false },
      },
    })
    const mockCtx = {
      get: (name: string) =>
        name === 'sessions'
          ? { list: sessionsListStore }
          : name === 'apsisBtwClient'
            ? btwClient
            : undefined,
    }

    expect(readLiveSessionBlank(mockCtx, 'sess-blank-live')).toBe(true)
    expect(readLiveSessionBlank(mockCtx, 'sess-active-live')).toBe(false)

    const source = createBtwInputTriggerSource({
      getT: () => tEn,
      getBtwClient: () => btwClient,
      isSessionBlank: sid => readLiveSessionBlank(mockCtx, sid),
    })

    // DSH rc.3 projection omits `blank`, yet live store reports blank: true -> refused!
    const rc3BlankProjection = { sessionId: 'sess-blank-live' }
    expect(await source.candidates(rc3BlankProjection, { query: 'bt', position: 'leading' })).toEqual(
      [],
    )
    await expect(
      source.matchEnter?.(rc3BlankProjection, '/btw hello', new AbortController().signal),
    ).rejects.toThrow()

    // Non-blank live session succeeds normally
    const rc3ActiveProjection = { sessionId: 'sess-active-live' }
    const candidates = await source.candidates(rc3ActiveProjection, {
      query: 'bt',
      position: 'leading',
    })
    expect(candidates).toHaveLength(1)
  })

  it('Item 3: ApsisBtwFloatingOverlay clears messages immediately on tab switch, coalesces single-flight fetches, and blocks stale/out-of-order writes', async () => {
    const branch1: ApsisBtwBranchViewLike = {
      sessionId: 'btw-a',
      parentSessionId: 'sess-p',
      title: 'Branch A',
      firstQuestion: 'Question A',
      memoryMode: 'readonly',
      promoted: false,
      forkedAtSeq: 1,
      inheritedEventCount: 1,
      running: true,
      messageCount: 1,
      streamRevision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    }
    const branch2: ApsisBtwBranchViewLike = {
      sessionId: 'btw-b',
      parentSessionId: 'sess-p',
      title: 'Branch B',
      firstQuestion: 'Question B',
      memoryMode: 'incognito',
      promoted: false,
      forkedAtSeq: 2,
      inheritedEventCount: 2,
      running: false,
      messageCount: 2,
      streamRevision: 1,
      createdAt: 2000,
      updatedAt: 2000,
    }

    const btwStore = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      branches: [branch1, branch2],
      branchesByParent: { 'sess-p': [branch1, branch2] },
      hiddenSessionIds: ['btw-a', 'btw-b'],
    })

    const deferredByBranch: Array<{
      sessionId: string
      signal?: AbortSignal
      resolve: (val: {
        sessionId: string
        running: boolean
        memoryMode: 'readonly' | 'incognito'
        streamRevision: number
        items: ApsisBtwMessageItemLike[]
      }) => void
    }> = []

    const btwClient: ApsisBtwClientLike = {
      store: btwStore,
      create: vi.fn(async () => ({ branch: branch1 })),
      followup: vi.fn(async () => ({})),
      cancel: vi.fn(async () => ({})),
      promote: vi.fn(async () => ({})),
      deleteBranch: vi.fn(async () => ({})),
      getMessages: vi.fn(
        (sessionId: string, opts?: { readonly signal?: AbortSignal }) =>
          new Promise(resolve => {
            deferredByBranch.push({ sessionId, signal: opts?.signal, resolve })
          }),
      ),
    }

    openBtwCard('sess-p', 'btw-a')

    await withMountedDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisBtwFloatingOverlay, {
            parentSessionId: 'sess-p',
            btwClient,
            t: tEn,
          }),
        )
      })
      await flushMicrotasks()

      // 1 in-flight fetch for btw-a; trigger 2 rapid streamRevision ticks -> coalesced (still only 1 in-flight!)
      expect(deferredByBranch).toHaveLength(1)
      act(() => {
        btwStore.set({
          revision: 2,
          branches: [{ ...branch1, streamRevision: 2 }, branch2],
          branchesByParent: { 'sess-p': [{ ...branch1, streamRevision: 2 }, branch2] },
          hiddenSessionIds: ['btw-a', 'btw-b'],
        })
        btwStore.set({
          revision: 3,
          branches: [{ ...branch1, streamRevision: 3 }, branch2],
          branchesByParent: { 'sess-p': [{ ...branch1, streamRevision: 3 }, branch2] },
          hiddenSessionIds: ['btw-a', 'btw-b'],
        })
      })
      await flushMicrotasks()
      expect(deferredByBranch).toHaveLength(1)

      // Resolving first fetch applies rev 2 and automatically triggers 1 coalesced dirty re-fetch
      const firstReq = deferredByBranch[0]!
      act(() => {
        firstReq.resolve({
          sessionId: 'btw-a',
          running: true,
          memoryMode: 'readonly',
          streamRevision: 2,
          items: [{ id: 'a1', seq: 2, role: 'assistant', text: 'Chunk A rev 2' }],
        })
      })
      await flushMicrotasks()
      expect(container.textContent).toContain('Chunk A rev 2')
      expect(deferredByBranch).toHaveLength(2)

      // Switch immediately to branch B while second btw-a fetch is still in flight
      const tabB = container.querySelector('[data-apsis-btw-branch-tab="btw-b"]')
      expect(tabB).not.toBeNull()
      act(() => {
        tabB!.click()
      })
      await flushMicrotasks()

      // Branch A's in-flight request was aborted and Branch A's messages were immediately cleared!
      expect(deferredByBranch[1]!.signal?.aborted).toBe(true)
      expect(container.textContent).not.toContain('Chunk A rev 2')
      expect(deferredByBranch).toHaveLength(3)
      expect(deferredByBranch[2]!.sessionId).toBe('btw-b')

      // Resolve Branch B
      act(() => {
        deferredByBranch[2]!.resolve({
          sessionId: 'btw-b',
          running: false,
          memoryMode: 'incognito',
          streamRevision: 1,
          items: [{ id: 'b1', seq: 3, role: 'assistant', text: 'Branch B Answer' }],
        })
      })
      await flushMicrotasks()
      expect(container.textContent).toContain('Branch B Answer')

      // Even if stale Branch A promise resolves late, it NEVER overwrites Branch B
      act(() => {
        deferredByBranch[1]!.resolve({
          sessionId: 'btw-a',
          running: false,
          memoryMode: 'readonly',
          streamRevision: 3,
          items: [{ id: 'a2', seq: 3, role: 'assistant', text: 'STALE BRANCH A LEAK' }],
        })
      })
      await flushMicrotasks()
      expect(container.textContent).toContain('Branch B Answer')
      expect(container.textContent).not.toContain('STALE BRANCH A LEAK')
    })
  })

  it('Item 4: desktop peek/ack waits for readiness and preserves pending on failure; browser fallback seeds first non-null SSE snapshot without replay', async () => {
    let workspaceReady = false
    let shouldFailOpen = true
    const readyListeners = new Set<() => void>()
    const ackedIds: string[] = []
    let pendingTarget: { id: string; sessionId: string } | null = {
      id: 'notif-cold-9',
      sessionId: 'sess-cold-9',
    }

    const peekSpy = vi.fn(async () => pendingTarget)
    const ackSpy = vi.fn(async (id: string) => {
      ackedIds.push(id)
      if (pendingTarget?.id === id) pendingTarget = null
      return true
    })
    const opened: string[] = []

    const disposeDesktop = attachDesktopNotificationNavigation({
      desktopBridge: {
        onNavigateSession: () => () => {},
        peekPendingNavigation: peekSpy,
        ackPendingNavigation: ackSpy,
      },
      canNavigate: () => workspaceReady,
      subscribeReady: listener => {
        readyListeners.add(listener)
        return () => readyListeners.delete(listener)
      },
      onNavigateSession: async target => {
        if (shouldFailOpen) return false
        opened.push(target.sessionId)
        return true
      },
    })

    await flushMicrotasks()
    // Not ready yet -> did not peek or ack
    expect(peekSpy).not.toHaveBeenCalled()
    expect(ackedIds).toEqual([])

    // Workspace ready, but first open fails -> pending stays UN-ACKED!
    workspaceReady = true
    for (const l of readyListeners) l()
    await flushMicrotasks()
    expect(peekSpy).toHaveBeenCalledTimes(1)
    expect(opened).toEqual([])
    expect(ackedIds).toEqual([])

    // Retry succeeds -> opens and calls ackPendingNavigation(id)
    shouldFailOpen = false
    for (const l of readyListeners) l()
    await flushMicrotasks()
    expect(opened).toEqual(['sess-cold-9'])
    expect(ackedIds).toEqual(['notif-cold-9'])
    disposeDesktop()

    // Browser fallback starting at `null` -> first non-null SSE snapshot seeds history with 0 popups
    const nullStartStore = createMutableStore<ApsisTriggersSnapshotLike | null>(null)
    const popups: Array<{ title: string; instance: BrowserNotificationInstanceLike }> = []
    class FakeWebNotification implements BrowserNotificationInstanceLike {
      static permission = 'granted'
      onclick: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      close = vi.fn()
      constructor(title: string) {
        popups.push({ title, instance: this })
      }
    }

    const disposeWeb = attachBrowserNotificationFallback({
      triggersStore: nullStartStore,
      hasDesktopBridge: false,
      NotificationCtor: FakeWebNotification as unknown as BrowserNotificationConstructorLike,
      onNavigateSession: () => {},
    })

    // First non-null SSE hydration arrives with historical item -> 0 popups!
    nullStartStore.set({
      revision: 1,
      globalPaused: false,
      maxConcurrency: 2,
      runningCount: 0,
      runningRuleIds: [],
      runningAgentIds: [],
      runningSessionIds: [],
      unreadSessionIds: [],
      registeredChannels: [],
      rules: [],
      recentRuns: [],
      awayDeliveries: [],
      nativeSchedules: [],
      recentDesktopNotifications: [
        {
          id: 'hist-1',
          ruleId: 'r1',
          sessionId: 'sess-h1',
          title: 'Old History',
          body: 'Should not replay on initial SSE hydration',
          timestamp: 1000,
        },
      ],
    })
    expect(popups).toHaveLength(0)

    // Subsequent new notification fires cleanly and releases on onclose/onerror
    nullStartStore.set({
      ...nullStartStore.getSnapshot()!,
      revision: 2,
      recentDesktopNotifications: [
        ...nullStartStore.getSnapshot()!.recentDesktopNotifications,
        {
          id: 'live-1',
          ruleId: 'r1',
          sessionId: 'sess-live-1',
          title: 'New Alert',
          body: 'Freshly arrived',
          timestamp: 2000,
        },
      ],
    })
    expect(popups).toHaveLength(1)
    expect(popups[0]?.title).toBe('New Alert')
    popups[0]!.instance.onclose?.()
    expect(popups[0]!.instance.onclick).toBeNull()
    disposeWeb()
  })

  it('Item 5: createMergedTopicStore enforces monotonic revision, postApsisActionJson preserves top-level code, and AgentProfileTab surfaces toggle errors', async () => {
    const baseSnap: ApsisBtwSnapshotLike = {
      revision: 3,
      branches: [],
      branchesByParent: {},
      hiddenSessionIds: ['btw-latest'],
    }
    const upstream = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      branches: [],
      branchesByParent: {},
      hiddenSessionIds: [],
    })
    const coreInfra: ApsisCoreInfraClientLike = {
      topicStore: () => upstream as HostObservable<never>,
    }

    let mode: 'adopt' | 'stale-action' | 'error' = 'adopt'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (mode === 'error') {
          return new Response(
            JSON.stringify({
              ok: false,
              code: 'APSIS_BTW_LIMIT_REACHED',
              error: 'Max branches reached',
            }),
            { status: 409 },
          )
        }
        if (mode === 'stale-action') {
          return new Response(
            JSON.stringify({
              ok: true,
              snapshot: { ...baseSnap, revision: 2, hiddenSessionIds: ['btw-stale'] },
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ ok: true, snapshot: baseSnap }), { status: 200 })
      }),
    )

    const client = createHttpBtwClient(coreInfra)
    const unsub = client.store.subscribe(() => {})
    await client.cancel('btw-latest')
    expect(client.store.getSnapshot()?.revision).toBe(3)

    // Older in-flight SSE frame (rev 2) MUST NOT regress adopted rev 3
    upstream.set({
      revision: 2,
      branches: [],
      branchesByParent: {},
      hiddenSessionIds: ['btw-older-sse'],
    })
    expect(client.store.getSnapshot()?.revision).toBe(3)
    expect(client.store.getSnapshot()?.hiddenSessionIds).toEqual(['btw-latest'])

    // Older out-of-order HTTP action response (rev 2) MUST NOT regress rev 3
    mode = 'stale-action'
    await client.cancel('btw-latest')
    expect(client.store.getSnapshot()?.revision).toBe(3)

    // Explicit SSE reset (`null`) clears baseline so reconnect can re-hydrate cleanly
    upstream.set(null)
    expect(client.store.getSnapshot()).toBeNull()
    upstream.set({
      revision: 1,
      branches: [],
      branchesByParent: {},
      hiddenSessionIds: ['btw-reconnected'],
    })
    expect(client.store.getSnapshot()?.hiddenSessionIds).toEqual(['btw-reconnected'])

    // Flat error envelope preserves top-level `code`
    mode = 'error'
    let caught: (Error & { code?: string; status?: number }) | null = null
    try {
      await client.create('sess-main', 'overflow')
    } catch (err) {
      caught = err as Error & { code?: string; status?: number }
    }
    expect(caught?.code).toBe('APSIS_BTW_LIMIT_REACHED')
    expect(caught?.status).toBe(409)
    unsub()

    // Partner Profile no longer duplicates Triggers (centralized in Settings → Automation)
    const memAdapter = createMockMemoryPageAdapter({ scenario: 'default' })
    activeDisposers.push(() => memAdapter.dispose())
    await withMountedDom(async ({ container, root }) => {
      act(() => {
        root.render(createElement(ApsisMemoryPage, { adapter: memAdapter }))
      })
      await flushMicrotasks()

      expect(container.querySelector('[data-testid="memory-tab-settings"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-triggers-card"]')).toBeNull()
    })
  })

  it('Item 6: createApsisContextNodeSlot suppresses apsis:trigger-stateless-anchor and renders apsis:trigger-wake as hairline divider', () => {
    const ContextSlot = createApsisContextNodeSlot(() => tZh)

    const anchorHtml = renderToStaticMarkup(
      createElement(ContextSlot, {
        node: {
          kind: 'context',
          data: {
            source: { kind: 'apsis:trigger-stateless-anchor', ruleId: 'r1', runId: 'run1' },
            content: [{ type: 'text', text: 'internal anchor' }],
          },
        },
      }),
    )
    expect(anchorHtml).toBe('')

    for (const silentKind of ['apsis:btw-context', 'apsis:btw-promoted'] as const) {
      const btwNoticeHtml = renderToStaticMarkup(
        createElement(ContextSlot, {
          node: {
            kind: 'context',
            data: {
              source: { kind: silentKind, form: 'notice', summary: 'Side branch notice' },
              content: [{ type: 'text', text: '<apsis-btw-branch>hidden</apsis-btw-branch>' }],
            },
          },
        }),
      )
      expect(btwNoticeHtml).toBe('')
    }

    const wakeHtml = renderToStaticMarkup(
      createElement(ContextSlot, {
        node: {
          kind: 'context',
          data: {
            source: {
              kind: 'apsis:trigger-wake',
              wakeKind: 'script_probe',
              ruleName: '构建监控',
              firedAt: Date.parse('2026-12-06T09:30:00Z'),
              summary: 'Probe matched',
            },
          },
        },
      }),
    )
    expect(wakeHtml).toContain('data-apsis-trigger-wake="true"')
    expect(wakeHtml).toContain('探针命中')
    expect(wakeHtml).toContain('构建监控')
  })

  it('Item 7: attachPresenceReturnTracker reports cold-relaunch absence once triggers mount and tracks visibilitychange globally', () => {
    const storeMap = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v)
      },
    }
    let currentNow = 10_000_000
    // Seed persisted lastActiveAt from 45 minutes ago (cold relaunch)
    storeMap.set(APSIS_PRESENCE_LAST_ACTIVE_STORAGE_KEY, String(currentNow - 45 * 60_000))

    const docListeners = new Map<string, Set<() => void>>()
    const fakeDoc = {
      hidden: false,
      addEventListener: (type: string, fn: () => void) => {
        let s = docListeners.get(type)
        if (!s) {
          s = new Set()
          docListeners.set(type, s)
        }
        s.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn)
      },
    }
    const winListeners = new Map<string, Set<() => void>>()
    const fakeWin = {
      addEventListener: (type: string, fn: () => void) => {
        let s = winListeners.get(type)
        if (!s) {
          s = new Set()
          winListeners.set(type, s)
        }
        s.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn)
      },
    }

    const reported: number[] = []
    let triggersMounted = false
    const readyListeners = new Set<() => void>()

    const dispose = attachPresenceReturnTracker({
      getReportFn: () =>
        triggersMounted
          ? awayMs => {
              reported.push(awayMs)
            }
          : undefined,
      subscribeServiceReady: fn => {
        readyListeners.add(fn)
        return () => readyListeners.delete(fn)
      },
      storage: fakeStorage,
      doc: fakeDoc,
      win: fakeWin,
      now: () => currentNow,
    })

    // Triggers client not mounted yet -> queued, not dropped
    expect(reported).toEqual([])

    // Triggers client mounts -> flushes 45-minute cold-relaunch away duration!
    triggersMounted = true
    for (const fn of readyListeners) fn()
    expect(reported).toEqual([45 * 60_000])

    // Simulate user minimizing/hiding for 20 minutes then returning from any posture
    currentNow += 5_000
    fakeDoc.hidden = true
    for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    expect(storeMap.get(APSIS_PRESENCE_LAST_ACTIVE_STORAGE_KEY)).toBe(String(currentNow))

    currentNow += 20 * 60_000
    fakeDoc.hidden = false
    for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    expect(reported).toEqual([45 * 60_000, 20 * 60_000])

    dispose()
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0)
  })
})

describe('UX-4C Docked /btw Rightbar Tab & Subagent Trigger Guard', () => {
  it('registers apsis-btw-tab, wires openBtwCard/toggleBtwTab to sidebarRight, and disposes cleanly', () => {
    const registeredTabs: unknown[] = []
    const registeredSlots: Array<{ name: string; key?: string }> = []
    const openTabCalls: string[] = []
    let expanded = false
    let activeKind: string | undefined
    let toggleExpandedCount = 0

    const mounted = createMutableStore<string | undefined>('s_main')
    const controller = createBtwTabController({
      sidebarRightTabs: {
        register(def) {
          registeredTabs.push(def)
          return () => {
            registeredTabs.length = 0
          }
        },
      },
      sidebarRight: {
        mounted,
        openTab(kind) {
          openTabCalls.push(kind)
          expanded = true
          activeKind = kind
        },
        isExpanded: () => expanded,
        active: () => (activeKind ? { id: 't1', kind: activeKind } : undefined),
        toggleExpanded: () => {
          toggleExpandedCount += 1
          expanded = !expanded
        },
      },
      slots: {
        register(opts) {
          registeredSlots.push({ name: opts.name, key: opts.key })
          return () => {}
        },
      },
    })

    try {
      expect(registeredTabs).toHaveLength(1)
      expect(registeredSlots).toEqual([
        { name: 'sidebar.right.pane.tab', key: APSIS_BTW_TAB_ID },
        { name: APSIS_BTW_CONVERSATION_SLOT_NAME, key: undefined },
        { name: 'sidebar.right.pane.tab.title', key: APSIS_BTW_TAB_ID },
      ])

      // Opening via store helper opens the docked rightbar tab
      openBtwCard('s_main', 'btw_1')
      expect(openTabCalls).toEqual([APSIS_BTW_TAB_KIND])
      expect(getBtwCardUiState('s_main').activeBranchSessionId).toBe('btw_1')

      // Toggling while already active & expanded collapses the rightbar
      toggleBtwTab('s_main', 'btw_1')
      expect(toggleExpandedCount).toBe(1)
      expect(expanded).toBe(false)

      // Toggling again re-opens the tab
      toggleBtwTab('s_main', 'btw_1')
      expect(openTabCalls).toEqual([APSIS_BTW_TAB_KIND, APSIS_BTW_TAB_KIND])
      expect(expanded).toBe(true)
    } finally {
      controller.dispose()
      resetBtwCardUiForTest()
    }
    expect(registeredTabs).toHaveLength(0)
  })

  it('renders docked Markdown, collapsible reasoning, and suppresses /btw inside subagent sessions', async () => {
    const fakeCtx = {
      get(name: string) {
        if (name === 'sessions') {
          return {
            list: {
              getSnapshot: () => ({
                byId: {
                  s_parent: { id: 's_parent', blank: false },
                  s_fork: { id: 's_fork', blank: false, parentId: 's_parent' },
                  s_sub: { id: 's_sub', blank: false, origin: 'subagent' },
                },
              }),
            },
          }
        }
        return undefined
      },
    }
    expect(readLiveSessionSubagent(fakeCtx, 's_parent')).toBe(false)
    expect(readLiveSessionSubagent(fakeCtx, 's_fork')).toBe(false)
    expect(readLiveSessionSubagent(fakeCtx, 's_sub')).toBe(true)

    const source = createBtwInputTriggerSource({
      getT: () => tZh,
      getBtwClient: () => ({ store: createMutableStore(null) }) as unknown as ApsisBtwClientLike,
      isSessionBlank: sid => readLiveSessionBlank(fakeCtx, sid),
      isSessionSubagent: sid => readLiveSessionSubagent(fakeCtx, sid),
    })
    expect(await source.candidates({ sessionId: 's_sub' }, { query: 'btw', position: 'leading' })).toEqual([])
    expect((await source.candidates({ sessionId: 's_fork' }, { query: 'btw', position: 'leading' })).length).toBe(1)

    // Docked ApsisBtwFloatingOverlay renders Markdown + collapsible reasoning
    const branch: ApsisBtwBranchViewLike = {
      sessionId: 'btw_md_1',
      parentSessionId: 's_parent',
      title: 'Markdown check',
      agentId: 'default',
      memoryMode: 'readonly',
      promoted: false,
      forkedAtSeq: 2,
      inheritedEventCount: 2,
      running: false,
      messageCount: 2,
      streamRevision: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    }
    const btwStore = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      branches: [branch],
      hiddenSessionIds: ['btw_md_1'],
    })
    const btwClient: ApsisBtwClientLike = {
      store: btwStore,
      refresh: vi.fn(async () => {}),
      create: vi.fn(async () => ({ branch })),
      followup: vi.fn(async () => ({ branch })),
      promote: vi.fn(async () => ({ branch })),
      dismiss: vi.fn(async () => {}),
      getMessages: vi.fn(async () => ({
        sessionId: 'btw_md_1',
        parentSessionId: 's_parent',
        running: false,
        streamRevision: 1,
        items: [
          { id: 'm1', seq: 1, role: 'user', text: 'Explain **glass**' },
          {
            id: 'm2',
            seq: 2,
            role: 'assistant',
            reasoning: 'Checking token contrast first.',
            text: 'Use **`--apsis-fill-2`**.\n\n```css\n.card { opacity: 1; }\n```',
          },
        ] as readonly ApsisBtwMessageItemLike[],
      })),
    }

    openBtwCard('s_parent', 'btw_md_1')
    try {
      await withMountedDom(async ({ container, root }) => {
        await act(async () => {
          root.render(
            createElement(ApsisBtwFloatingOverlay, {
              variant: 'docked',
              parentSessionId: 's_parent',
              btwClient,
              t: tZh,
            }),
          )
          await flushMicrotasks()
        })

        expect(container.querySelector('[data-btw-variant="docked"]')).not.toBeNull()
        expect(container.querySelector('strong')?.textContent).toContain('--apsis-fill-2')
        expect(container.querySelector('pre code')?.textContent).toContain('.card { opacity: 1; }')
        // Collapsible reasoning starts collapsed -> clicking toggle reveals reasoning text
        const reasoningToggle = container.querySelector(
          '[data-apsis-btw-reasoning-toggle="true"]',
        ) as HTMLButtonElement | null
        expect(reasoningToggle).not.toBeNull()
        expect(container.querySelector('[data-apsis-btw-reasoning-body="true"]')).toBeNull()
        act(() => {
          reasoningToggle?.click()
        })
        expect(
          container.querySelector('[data-apsis-btw-reasoning-body="true"]')?.textContent,
        ).toContain('Checking token contrast first.')
      })
    } finally {
      resetBtwCardUiForTest()
    }
  })

  it('UX-4 R2-C: embeds full DSH conversation in /btw tab, isolates inherited parent turns, and guards subagent/group matchEnter', async () => {
    // 1. matchEnter throws localized errors for subagent & group instead of letting literal "/btw ..." pass through.
    const source = createBtwInputTriggerSource({
      getT: () => tZh,
      getBtwClient: () => ({ store: createMutableStore(null) }) as unknown as ApsisBtwClientLike,
      isSessionBlank: () => false,
      isSessionSubagent: sid => sid === 's_sub',
      isSessionGroup: sid => sid === 's_grp',
    })
    const abortSig = new AbortController().signal
    await expect(
      source.matchEnter?.({ sessionId: 's_sub' }, '/btw hello', abortSig),
    ).rejects.toThrow(tZh('btw.card.subagentDisabled'))
    await expect(
      source.matchEnter?.({ sessionId: 's_grp' }, '/btw hello', abortSig),
    ).rejects.toThrow(tZh('btw.card.groupDisabled'))

    // 2. ApsisEmbeddedConversationSlotPanel always forces hero: false even on blank sessions.
    let capturedFactoryProps: Readonly<Record<string, unknown>> | null = null
    const slotOutput = (ApsisEmbeddedConversationSlotPanel as unknown as {
      type: (props: Record<string, unknown>) => unknown
    }).type({
      sessionId: 'btw_1',
      useSession: (sel: (s: Record<string, unknown>) => unknown) =>
        sel({ blank: true, awaitingFirstTurn: true, running: false, openState: 'open' }),
      useConversation: (sel: (c: Record<string, unknown>) => unknown) =>
        sel({ activeTargets: { size: 0 } }),
      renderFactorySlot: (_name: string, ownerProps: Readonly<Record<string, unknown>>) => {
        capturedFactoryProps = ownerProps
        return 'rendered-embedded-chat'
      },
    })
    expect(slotOutput).toBe('rendered-embedded-chat')
    expect(capturedFactoryProps).toEqual({ variant: 'embedded', phase: 'active', hero: false })

    // 3. markInheritedBtwFlowNodes marks inherited divider + all preceding parent nodes while preserving branch turns.
    const attrs = (el: Record<string, string>) => ({
      attrs: { ...el },
      getAttribute(k: string) {
        return this.attrs[k] ?? null
      },
      setAttribute(k: string, v: string) {
        this.attrs[k] = v
      },
      hasAttribute(k: string) {
        return k in this.attrs
      },
      removeAttribute(k: string) {
        delete this.attrs[k]
      },
    })
    const parentUser = attrs({ 'data-chat-flow-kind': 'user' })
    const parentAssistant = attrs({ 'data-chat-flow-kind': 'turn-tail' })
    const divider = attrs({ 'data-chat-flow-kind': 'inherited-history' })
    const btwUser = attrs({ 'data-chat-flow-kind': 'user' })
    const btwAssistant = attrs({ 'data-chat-flow-kind': 'turn-tail' })
    const fakeRoot = {
      querySelector: (sel: string) =>
        sel === '[data-chat-flow]'
          ? { children: [parentUser, parentAssistant, divider, btwUser, btwAssistant] }
          : null,
    } as unknown as Element
    expect(markInheritedBtwFlowNodes(fakeRoot)).toBe(true)
    expect(parentUser.getAttribute('data-apsis-btw-inherited')).toBe('true')
    expect(parentAssistant.getAttribute('data-apsis-btw-inherited')).toBe('true')
    expect(divider.getAttribute('data-apsis-btw-inherited')).toBe('true')
    expect(btwUser.hasAttribute('data-apsis-btw-inherited')).toBe(false)
    expect(btwAssistant.hasAttribute('data-apsis-btw-inherited')).toBe(false)

    // 4. ApsisEmbeddedConversation retains, refreshes if freshly created, and releases symmetrically on unmount.
    const listStore = createMutableStore<{ readonly byId: Record<string, { readonly id: string }> }>({
      byId: {},
    })
    const releaseSpy = vi.fn()
    const retainSpy = vi.fn((id: string): EmbeddedSessionReferenceLike => {
      if (!listStore.getSnapshot().byId[id]) {
        throw new Error(`Unknown session: ${id}`)
      }
      return { sessionId: id, release: releaseSpy }
    })
    const refreshSpy = vi.fn(async () => {
      listStore.set({ byId: { btw_emb_1: { id: 'btw_emb_1' } } })
    })
    const fakeCtx = {
      get: (name: string) =>
        name === 'sessions'
          ? { list: listStore, retain: retainSpy, refresh: refreshSpy }
          : undefined,
    }
    const FakeSessionProvider = ({
      session,
      children,
    }: {
      readonly session: EmbeddedSessionReferenceLike
      readonly children?: React.ReactNode
    }) => createElement('div', { 'data-fake-session-provider': session.sessionId }, children)

    const branch: ApsisBtwBranchViewLike = {
      sessionId: 'btw_emb_1',
      parentSessionId: 's_parent',
      title: 'Embedded branch',
      agentId: 'default',
      memoryMode: 'readonly',
      promoted: false,
      forkedAtSeq: 2,
      inheritedEventCount: 2,
      running: false,
      messageCount: 2,
      streamRevision: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    }
    const btwStore = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      branches: [branch],
      hiddenSessionIds: ['btw_emb_1'],
    })
    const getMessagesSpy = vi.fn(async () => ({
      sessionId: 'btw_emb_1',
      parentSessionId: 's_parent',
      running: false,
      streamRevision: 1,
      items: [],
    }))
    const btwClient: ApsisBtwClientLike = {
      store: btwStore,
      refresh: vi.fn(async () => {}),
      create: vi.fn(async () => ({ branch })),
      followup: vi.fn(async () => ({ branch })),
      promote: vi.fn(async () => ({ branch })),
      deleteBranch: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      getMessages: getMessagesSpy,
    }

    openBtwCard('s_parent', 'btw_emb_1')
    try {
      await withMountedDom(async ({ container, root }) => {
        await act(async () => {
          root.render(
            createElement(ApsisBtwFloatingOverlay, {
              variant: 'docked',
              parentSessionId: 's_parent',
              btwClient,
              renderEmbeddedBranchConversation: branchId =>
                createElement(ApsisEmbeddedConversation, {
                  key: branchId,
                  ctx: fakeCtx,
                  sessionId: branchId,
                  source: 'apsisBtw',
                  SessionProvider: FakeSessionProvider,
                  renderConversationSlot: () =>
                    createElement('div', { 'data-fake-native-chat': branchId }, 'Full Main Chat'),
                  hideInheritedHistory: true,
                  t: tZh,
                }),
              t: tZh,
            }),
          )
          await flushMicrotasks()
          await flushMicrotasks()
        })

        // Skips legacy getMessages polling and renders native embedded chat instead of legacy bottom textarea
        expect(getMessagesSpy).not.toHaveBeenCalled()
        expect(refreshSpy).toHaveBeenCalledTimes(1)
        expect(container.querySelector('[data-fake-session-provider="btw_emb_1"]')).not.toBeNull()
        expect(container.querySelector('[data-fake-native-chat="btw_emb_1"]')?.textContent).toBe('Full Main Chat')
        expect(container.querySelector('[data-apsis-btw-input="true"]')).toBeNull()

        // Clicking "+ New" switches to composingNew with active button state + explicit Back button + accurate hint
        const newBtn = container.querySelector('[data-apsis-btw-action="new-branch"]') as HTMLButtonElement | null
        expect(newBtn).not.toBeNull()
        await act(async () => {
          newBtn?.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-apsis-btw-empty="true"]')?.textContent).toContain(
          tZh('btw.card.newBranchHint'),
        )
        const backBtn = container.querySelector('[data-apsis-btw-action="cancel-new"]') as HTMLButtonElement | null
        expect(backBtn).not.toBeNull()
        await act(async () => {
          backBtn?.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-fake-native-chat="btw_emb_1"]')).not.toBeNull()
      })
      // Unmounting releases the retained session cleanly
      expect(releaseSpy).toHaveBeenCalled()
    } finally {
      resetBtwCardUiForTest()
    }
  })
})
