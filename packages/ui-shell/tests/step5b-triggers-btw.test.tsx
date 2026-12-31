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
  type ApsisMemoryPageAdapter,
} from '../src/client/memory-page/index.js'
import { createMockMemoryPageAdapter } from '../src/client/memory-page/mock-adapters.js'
import {
  ApsisSessionDrawer,
  ApsisWorkshopPageHeader,
  buildCharacterNavItems,
  filterSessions,
  resolveCharacterPresence,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import { createMockSettingsAdapter } from '../src/client/settings/mock-adapters.js'
import { ApsisAutomationPage, buildRulePatchFromForm, formStateFromRule } from '../src/client/automation/index.js'
import { createPanelDeepLink, createSettingsPanelOpener, type AutomationDeepLinkTarget } from '../src/client/navigation/panel-deep-link.js'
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
  ApsisEmbeddedConversation,
  ApsisEmbeddedConversationSlotPanel,
  ConnectedWingBtwBranchBadge,
  createBtwTabController,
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
      if (this.ownerDocument && path.at(-1) === this.ownerDocument) path.push(this.ownerDocument.windowEvents)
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

    contains(node: FakeNode | null): boolean {
      for (let current = node; current; current = current.parentNode) {
        if (current === this) return true
      }
      return false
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
      if (this.type === 'checkbox') this._checked = !this._checked
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
  }

  class FakeDocument extends FakeNode {
    readonly windowEvents = new FakeNode(0, this)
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
        getSelection: () => ({ anchorNode: null, focusNode: null, rangeCount: 0 }),
        addEventListener: vi.fn(this.windowEvents.addEventListener.bind(this.windowEvents)),
        removeEventListener: vi.fn(this.windowEvents.removeEventListener.bind(this.windowEvents)),
        dispatchEvent: vi.fn(this.windowEvents.dispatchEvent.bind(this.windowEvents)),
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
// 2. Workshop automation + Partner Profile Deep Link
// ---------------------------------------------------------------------------

describe('UX-7.10 Workshop automations', () => {
  function makeTriggers() {
    const settings = createMockSettingsAdapter('default')
    activeDisposers.push(() => settings.dispose())
    return settings.triggers
  }

  function controls(doc: ReturnType<typeof createInteractiveDom>['doc']) {
    const field = (id: string) => {
      const el = doc.querySelector(`[data-testid="automation-${id}"]`)
      expect(el, id).not.toBeNull()
      return el!
    }
    const click = async (id: string) => {
      await act(async () => { field(id).click(); await flushMicrotasks() })
    }
    const rows = () => doc.querySelectorAll('[data-rule-id]').map(row => row.getAttribute('data-rule-id'))
    const select = (id: string) => act(() => doc.querySelector(`[data-rule-id="${id}"]`)!.click())
    const escape = (target = doc.activeElement ?? doc.body, isComposing = false) => {
      const event = createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing })
      act(() => { target.dispatchEvent(event) })
      return event
    }
    return { field, click, rows, select, escape }
  }

  it('redirects legacy targets, consumes once, filters the live page by partner, and leaves other settings alone', async () => {
    const adapter = makeTriggers()
    const links = createPanelDeepLink<AutomationDeepLinkTarget>()
    const openSettings = vi.fn(() => true)
    const openAutomationPanel = vi.fn((target?: AutomationDeepLinkTarget) => {
      links.push(target ?? {})
      return true
    })
    const openSettingsPanel = createSettingsPanelOpener(openAutomationPanel, openSettings)
    expect(openSettingsPanel({ section: 'triggers', agentId: 'nova' })).toBe(true)
    expect(openAutomationPanel).toHaveBeenCalledWith({ agentId: 'nova' })
    expect(openSettings).not.toHaveBeenCalled()
    const consume = vi.fn(links.consume)
    await withMountedDom(async ({ doc, root }) => {
      const { field, click, rows } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, {
        adapter, t: tZh, deepLink: links.observable, onConsumeDeepLink: consume,
      })))
      expect(consume).toHaveBeenCalledExactlyOnceWith(1)
      expect(links.observable.getSnapshot()).toBeNull()
      expect(field('agent-filter').textContent).toContain('Nova')
      expect(rows()).toEqual(['trig_hook_1'])
      await click('agent-filter')
      expect(rows()).toHaveLength(2)
      act(() => {
        links.push({ agentId: 'default' })
        links.consume(1)
      })
      expect(rows()).toEqual(['trig_hb_1'])
      expect(consume).toHaveBeenLastCalledWith(2)
    })
    openSettingsPanel({ section: 'models' })
    expect(openSettings).toHaveBeenCalledExactlyOnceWith({ section: 'models' })
    links.clear()
  })

  it('filters by enabled and by either failure signal, searches four fields, and controls global pause and concurrency', async () => {
    const adapter = makeTriggers()
    const snapshot = () => adapter.state.getSnapshot().snapshot!
    await adapter.createRule({
      name: 'Newsletter', prompt: 'Find headlines', kind: 'schedule', agentId: 'default', mode: 'task',
      memoryMode: 'write', contextMode: 'stateless', channels: ['session'], schedule: { cron: '0 9 * * 1,3,5' },
    })
    await adapter.toggleRule('trig_hook_1', false)
    const source = adapter.state
    const project = () => ({
      ...source.getSnapshot(),
      snapshot: {
        ...snapshot(),
        rules: snapshot().rules.map(r => r.id === 'trig_hook_1' ? { ...r, lastError: 'Timeout' } :
          r.id === 'trig_hb_1' ? { ...r, lastOutcome: 'failed' as const } : r),
      },
    })
    const projected = createMutableStore(project())
    activeDisposers.push(source.subscribe(() => projected.set(project())))
    await withMountedDom(async ({ doc, root, changeInputValue }) => {
      const { field, click, rows } = controls(doc)
      const refresh = vi.fn(adapter.refresh)
      act(() => root.render(createElement(ApsisAutomationPage, {
        adapter: { ...adapter, refresh, state: projected }, t: tZh,
      })))
      const createdId = snapshot().rules[0]!.id
      expect(rows()).toEqual([createdId, 'trig_hb_1', 'trig_hook_1'])
      expect(doc.body.textContent).toContain('每周一、三、五 09:00')
      expect(field('filter-all').getAttribute('aria-pressed')).toBe('true')
      expect(field('filter-issues').textContent).toContain('2')
      await click('filter-active')
      expect(rows()).toEqual([createdId, 'trig_hb_1'])
      await click('filter-paused')
      expect(rows()).toEqual(['trig_hook_1'])
      await click('filter-issues')
      expect(rows()).toEqual(['trig_hb_1', 'trig_hook_1'])
      await click('filter-all')
      for (const [query, match] of [['NEWSletter', createdId], ['headlines', createdId], ['nova', 'trig_hook_1'], ['natural interval', 'trig_hb_1']]) {
        act(() => changeInputValue(field('search'), query!))
        expect(rows()).toEqual([match])
      }
      act(() => field('search').dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
      expect(rows()).toHaveLength(3)
      expect(field('native').getAttribute('aria-expanded')).toBe('false')
      await click('native')
      expect(doc.body.textContent).toContain('Daily status digest')
      await click('pageMenu')
      await click('pause-all')
      expect(snapshot().globalPaused).toBe(true)
      await click('resume')
      expect(snapshot().globalPaused).toBe(false)
      await click('pageMenu')
      await click('limit-plus')
      expect(snapshot().maxConcurrency).toBe(4)
      await act(async () => { await adapter.setMaxConcurrency(16) })
      expect(field('limit-plus').disabled).toBe(true)
      await act(async () => { await adapter.setMaxConcurrency(1) })
      expect(field('limit-minus').disabled).toBe(true)
      await click('refresh')
      expect(refresh).toHaveBeenCalledTimes(1)
    })
  })

  it('clears search before letting the Workshop header close, respecting composition and other inputs', async () => {
    const adapter = makeTriggers()
    const onClose = vi.fn()
    await withMountedDom(({ doc, root, changeInputValue }) => {
      const { field, escape } = controls(doc)
      act(() => root.render(createElement('div', null,
        createElement(ApsisWorkshopPageHeader, {
          panels: [], activePanelId: 'apsis-automation', onSelectPanel: vi.fn(), onClose, t: tZh,
        }),
        createElement(ApsisAutomationPage, { adapter, t: tZh }),
      )))
      const other = doc.createElement('input')
      doc.body.appendChild(other)
      other.focus()
      expect(escape().defaultPrevented).toBe(false)
      const search = field('search')
      act(() => changeInputValue(search, 'nova'))
      expect(escape(search, true).defaultPrevented).toBe(false)
      expect(search.value).toBe('nova')
      expect(escape().propagationStopped).toBe(true)
      expect(search.value).toBe('')
      expect(escape(search, true).defaultPrevented).toBe(false)
      expect(onClose).not.toHaveBeenCalled()
      expect(escape().propagationStopped).toBe(false)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('guards manual cancel, restores drawer focus on dismissal and keeps one capture listener while typing', async () => {
    const adapter = makeTriggers()
    await withMountedDom(async ({ doc, root, changeInputValue }) => {
      const { field, click, escape } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      await click('create-menu')
      await click('create-manual')
      const captures = () => vi.mocked(window.addEventListener).mock.calls
        .filter(([type, , capture]) => type === 'keydown' && capture === true).length
      const bound = captures()
      for (const name of ['D', 'Dr', 'Draft']) act(() => changeInputValue(field('name'), name))
      expect(captures()).toBe(bound)
      await click('cancel')
      expect(doc.querySelector('[role="alertdialog"]')?.textContent).toContain(tZh('automation.drawer.discardPrompt'))
      expect(doc.activeElement?.textContent).toBe(tZh('automation.drawer.cancel'))
      escape()
      expect(doc.activeElement).toBe(field('drawer'))
      expect(field('name').value).toBe('Draft')
      escape()
      await click('confirm')
      expect(doc.querySelector('[data-testid="automation-drawer"]')).toBeNull()
      expect(doc.activeElement).toBe(field('create-menu'))
      expect(escape().defaultPrevented).toBe(false)
    })
  })

  it('targets the right menu trigger, then returns to the last selected rule after changing drawers', async () => {
    const adapter = makeTriggers()
    await withMountedDom(async ({ doc, root, changeInputValue }) => {
      const { field, click, select, escape } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      await click('native')
      select('trig_hb_1')
      select('trig_hook_1')
      await click('advanced')
      for (const id of ['pageMenu', 'ruleMenu']) {
        await click(id)
        expect(field(id).getAttribute('data-automation-menu-trigger')).toBe(id)
        expect(escape().defaultPrevented).toBe(true)
        expect(doc.activeElement).toBe(field(id))
        expect(doc.querySelector('[role="menu"]')).toBeNull()
      }
      await click('ruleMenu')
      await click('delete')
      act(() => doc.querySelector('[role="alertdialog"]')!.querySelector('button')!.click())
      expect(doc.activeElement).toBe(field('drawer'))
      act(() => changeInputValue(field('name'), 'Edited'))
      await click('cancel')
      expect(field('name').value).toBe('Local CI webhook')
      expect(doc.querySelector('[role="alertdialog"]')).toBeNull()
      escape(field('name'))
      expect(doc.activeElement).toBe(doc.querySelector('[data-rule-id="trig_hook_1"]'))
    })
  })

  it('keeps the drawer and delete confirmation open while a write is pending', async () => {
    const adapter = makeTriggers()
    const save = Promise.withResolvers<void>()
    const remove = Promise.withResolvers<void>()
    vi.spyOn(adapter, 'updateRule').mockReturnValueOnce(save.promise)
    vi.spyOn(adapter, 'deleteRule').mockReturnValueOnce(remove.promise)
    await withMountedDom(async ({ doc, root, changeInputValue }) => {
      const { field, click, select, escape } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      select('trig_hb_1')
      act(() => changeInputValue(field('name'), 'Renamed'))
      await click('save')
      expect(field('close').disabled).toBe(true)
      expect(escape(doc.body).propagationStopped).toBe(true)
      expect(field('name').value).toBe('Renamed')
      expect(doc.querySelector('[role="alertdialog"]')).toBeNull()
      await act(async () => { save.resolve() })
      await click('ruleMenu')
      await click('delete')
      await click('confirm')
      expect(field('confirm').disabled).toBe(true)
      expect(escape(doc.body).propagationStopped).toBe(true)
      expect(doc.querySelector('[role="alertdialog"]')).not.toBeNull()
      await act(async () => { remove.resolve() })
      expect(doc.querySelector('[data-testid="automation-drawer"]')).toBeNull()
    })
  })

  it('prefills chat from both split entry points, falls back to manual, and creates a weekly rule with a Sunday', async () => {
    const adapter = makeTriggers()
    const start = vi.fn(() => true)
    const createRule = vi.spyOn(adapter, 'createRule')
    await withMountedDom(async ({ doc, root, changeInputValue, changeSelectValue }) => {
      const { field, click } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh, onStartSessionInHome: start })))
      expect(field('new').getAttribute('data-variant')).toBe('primary')
      await click('new')
      await click('create-menu')
      await click('create-chat')
      expect(start.mock.calls).toEqual(Array(2).fill([{ prompt: '请帮我创建一个自动化任务。', agentPreset: 'apsis-task' }]))
      expect(doc.querySelector('[data-testid="automation-drawer"]')).toBeNull()
      start.mockReturnValue(false)
      await click('new')
      expect(field('name').value).toBe('')
      await click('close')
      await click('create-menu')
      await click('create-manual')
      expect(field('new').getAttribute('data-variant')).toBe('default')
      expect(field('save').disabled).toBe(true)
      act(() => changeInputValue(field('name'), 'Weekend'))
      act(() => changeInputValue(field('prompt'), 'Check notes'))
      act(() => changeSelectValue(field('frequency'), 'weekly'))
      expect(doc.querySelectorAll('[aria-pressed]').filter(b => b.getAttribute('data-testid')?.startsWith('automation-day-'))).toHaveLength(7)
      await click('day-1')
      expect(field('save').disabled).toBe(true)
      expect(doc.body.textContent).toContain(tZh('automation.schedule.weekdayRequired'))
      await click('day-7')
      expect(field('day-7').getAttribute('aria-pressed')).toBe('true')
      await click('advanced')
      expect(doc.querySelectorAll('[data-apsis-checkbox]')).toHaveLength(3)
      act(() => changeSelectValue(field('memory'), 'read_only'))
      await click('save')
      expect(createRule).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Weekend', prompt: 'Check notes', kind: 'schedule', schedule: { cron: '0 9 * * 0' }, memoryMode: 'readonly',
      }))
      expect(field('tab-rule').getAttribute('aria-selected')).toBe('true')
      expect(doc.querySelector('[data-testid="automation-kind"]')).toBeNull()
      expect(field('save').disabled).toBe(true)
    })
  })

  it('keeps a dirty draft through a snapshot update, sends only the edited fields and preserves the original time zone', async () => {
    const adapter = makeTriggers()
    await adapter.createRule({
      name: 'Quarter hour check', kind: 'schedule', prompt: 'Check', agentId: 'nova', mode: 'task',
      enabled: false, schedule: { cron: '*/15 * * * *', timezone: 'Asia/Shanghai' },
      memoryMode: 'write', channels: ['session'], contextMode: 'continuous',
    })
    const id = adapter.state.getSnapshot().snapshot!.rules[0]!.id
    const updateRule = vi.spyOn(adapter, 'updateRule')
    await withMountedDom(async ({ doc, root, changeInputValue, changeSelectValue }) => {
      const { field, click, select } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tEn })))
      select(id)
      expect(field('cron').value).toBe('*/15 * * * *')
      act(() => changeInputValue(field('name'), 'Watch'))
      expect(field('toggle').disabled).toBe(true)
      await act(async () => { await adapter.updateRule(id, { description: 'From elsewhere' }) })
      expect(field('name').value).toBe('Watch')
      await click('save')
      expect(updateRule).toHaveBeenLastCalledWith(id, { name: 'Watch' })
      expect(adapter.state.getSnapshot().snapshot!.rules[0]).toMatchObject({
        enabled: false, description: 'From elsewhere', schedule: { cron: '*/15 * * * *', timezone: 'Asia/Shanghai' },
      })
      act(() => changeSelectValue(field('frequency'), 'interval'))
      act(() => changeInputValue(field('interval'), '2'))
      await click('save')
      expect(updateRule).toHaveBeenLastCalledWith(id, { schedule: { intervalMs: 7_200_000, timezone: 'Asia/Shanghai' } })
      expect(doc.body.textContent).not.toMatch(/[\u4e00-\u9fff]/u)
    })
  })

  it('keeps drafts on failure, guards switching rows, and clears the success notice after two seconds', async () => {
    const adapter = makeTriggers()
    const updateRule = vi.spyOn(adapter, 'updateRule').mockRejectedValueOnce(new Error('Try again'))
    await withMountedDom(async ({ doc, root, changeInputValue }) => {
      const { field, click, select } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      select('trig_hb_1')
      act(() => changeInputValue(field('name'), 'Rename'))
      await click('save')
      expect(doc.querySelector('[role="alert"]')?.textContent).toBe('Try again')
      expect(field('name').value).toBe('Rename')
      select('trig_hook_1')
      expect(doc.querySelector('[role="alertdialog"]')?.textContent).toContain(tZh('automation.drawer.discardPrompt'))
      await click('confirm')
      expect(field('name').value).toBe('Local CI webhook')
      select('trig_hb_1')
      expect(field('name').value).toBe('Morning workspace heartbeat')
      act(() => changeInputValue(field('name'), 'Rename again'))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await click('save')
        expect(updateRule).toHaveBeenLastCalledWith('trig_hb_1', { name: 'Rename again' })
        expect(field('drawer').textContent).toContain(tZh('settings.common.saved'))
        act(() => { vi.advanceTimersByTime(2100) })
        expect(field('drawer').textContent).not.toContain(tZh('settings.common.saved'))
      } finally {
        vi.useRealTimers()
      }
      await click('cancel')
      expect(doc.querySelector('[data-testid="automation-drawer"]')).toBeNull()
    })
  })

  it('keeps Sunday clean when switching to Custom and saves the edited preset time', async () => {
    const adapter = makeTriggers()
    await adapter.createRule({
      name: 'Sunday', kind: 'schedule', prompt: 'Check', agentId: 'nova', mode: 'task',
      schedule: { cron: '0 9 * * 7', timezone: 'UTC' }, memoryMode: 'write', channels: ['session'], contextMode: 'continuous',
    })
    const update = vi.spyOn(adapter, 'updateRule')
    await withMountedDom(async ({ doc, root, changeInputValue, changeSelectValue }) => {
      const { field, click, select, rows } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      const id = rows()[0]!
      select(id)
      act(() => changeSelectValue(field('frequency'), 'custom'))
      expect(field('cron').value).toBe('0 9 * * 0')
      expect(field('save').disabled).toBe(true)
      await click('close')
      expect(doc.querySelector('[role="alertdialog"]')).toBeNull()
      select(id)
      act(() => changeInputValue(field('time'), '18:25'))
      await click('day-2')
      act(() => changeSelectValue(field('frequency'), 'custom'))
      expect(field('cron').value).toBe('25 18 * * 2,0')
      await click('save')
      expect(update).toHaveBeenCalledExactlyOnceWith(id, { schedule: { cron: '25 18 * * 2,0', timezone: 'UTC' } })
    })
  })

  it('restores channel order in both creation and edit forms and uses short numeric minimums', async () => {
    const adapter = makeTriggers()
    await withMountedDom(async ({ doc, root, changeSelectValue }) => {
      const { field, click, select } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      await click('new')
      await click('advanced')
      await click('channel-session')
      expect(field('channel-session').checked).toBe(false)
      await click('channel-session')
      await click('cancel')
      expect(doc.querySelector('[data-testid="automation-drawer"]')).toBeNull()
      select('trig_hb_1')
      expect(field('heartbeatMinMinutes').getAttribute('min')).toBe('0.17')
      expect(field('heartbeatMaxMinutes').getAttribute('min')).toBe('0.17')
      await click('advanced')
      await click('channel-session')
      expect(field('save').disabled).toBe(false)
      await click('channel-session')
      expect(field('save').disabled).toBe(true)
      await click('new')
      act(() => changeSelectValue(field('kind'), 'script_probe'))
      expect(field('scriptIntervalMinutes').getAttribute('min')).toBe('0.09')
    })
  })

  it('retains a custom presentation of a simple schedule and submits advanced guardrails and presence thresholds', async () => {
    const adapter = makeTriggers()
    await adapter.createRule({
      name: 'Check', kind: 'schedule', prompt: 'Check', agentId: 'nova', mode: 'task',
      schedule: { cron: '0 9 * * *' }, memoryMode: 'write', channels: ['session'], contextMode: 'continuous',
    })
    const createRule = vi.spyOn(adapter, 'createRule')
    await withMountedDom(async ({ doc, root, changeInputValue, changeSelectValue }) => {
      const { field, click, select, rows } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
      select(rows()[0]!)
      act(() => changeSelectValue(field('frequency'), 'custom'))
      expect(field('cron').value).toBe('0 9 * * *')
      expect(field('save').disabled).toBe(true)
      act(() => changeInputValue(field('cron'), '0 9 * *'))
      expect(field('save').disabled).toBe(true)
      await click('cancel')
      await click('new')
      act(() => changeInputValue(field('name'), 'Return'))
      act(() => changeInputValue(field('prompt'), 'Summarize'))
      act(() => changeSelectValue(field('kind'), 'presence_return'))
      act(() => changeInputValue(field('presenceMinAwayMinutes'), '35'))
      expect(field('advanced').getAttribute('aria-expanded')).toBe('false')
      await click('advanced')
      await click('quietHoursEnabled')
      await click('dailyBudgetEnabled')
      act(() => changeInputValue(field('maxRunsPerDay'), '4'))
      act(() => changeSelectValue(field('memory'), 'off'))
      act(() => changeSelectValue(field('policy'), 'strict'))
      await click('save')
      expect(createRule).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'presence_return', presenceReturn: { minAwayMs: 2_100_000, cooldownMs: 7_200_000 },
        quietHours: { enabled: true, start: '23:00', end: '08:00' },
        dailyBudget: { enabled: true, maxRunsPerDay: 4 }, memoryMode: 'incognito', policy: { mode: 'strict' },
      }))
    })
  })

  it('uses the shared empty action and gives picker failure details without treating cancellation as an error', async () => {
    const adapter = makeTriggers()
    await adapter.deleteRule('trig_hb_1')
    await adapter.deleteRule('trig_hook_1')
    const pickDirectory = vi.fn()
      .mockResolvedValueOnce({ ok: false, canceled: true })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: false, error: 'Unavailable' })
    vi.stubGlobal('apsisDesktop', { pickDirectory })
    try {
      await withMountedDom(async ({ doc, root }) => {
        const { field, click } = controls(doc)
        act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
        expect(field('empty-manual').textContent).toBe(tZh('automation.action.createManual'))
        field('empty-manual').focus()
        await click('empty-manual')
        await click('advanced')
        await click('pick-cwd')
        expect(doc.querySelector('[role="alert"]')).toBeNull()
        await click('pick-cwd')
        expect(doc.querySelector('[role="alert"]')?.textContent).toBe('选择路径失败，请重试。')
        await click('pick-cwd')
        expect(doc.querySelector('[role="alert"]')?.textContent).toBe('Unavailable')
        await click('cancel')
        expect(doc.activeElement).toBe(field('empty-manual'))
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses the local pickers, de-duplicates paths, and never sends fields from a previous kind', async () => {
    const adapter = makeTriggers()
    const pickFile = vi.fn(async () => ({ ok: true, path: '/tmp/probe.py' }))
    const pickDirectory = vi.fn(async () => ({ ok: true, path: '/tmp/in' }))
    const createRule = vi.spyOn(adapter, 'createRule')
    vi.stubGlobal('apsisDesktop', { pickFile, pickDirectory })
    try {
      await withMountedDom(async ({ doc, root, changeSelectValue, changeInputValue }) => {
        const { field, click } = controls(doc)
        act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
        await click('new')
        act(() => changeSelectValue(field('kind'), 'script_probe'))
        act(() => changeSelectValue(field('script-runtime'), 'python'))
        await click('pick-scriptPath')
        expect(pickFile).toHaveBeenCalledTimes(1)
        expect(field('scriptPath').value).toBe('/tmp/probe.py')
        act(() => changeSelectValue(field('kind'), 'file_watch'))
        await click('pick-watchPathsText')
        await click('pick-watchPathsText')
        expect(field('watchPathsText').value).toBe('/tmp/in')
        pickDirectory.mockResolvedValueOnce({ ok: true, path: '/tmp/out' })
        await click('pick-outputDirExcludeText')
        await click('advanced')
        pickDirectory.mockResolvedValueOnce({ ok: true, path: '/tmp/work' })
        await click('pick-cwd')
        expect(pickDirectory).toHaveBeenCalledTimes(4)
        expect(field('cwd').value).toBe('/tmp/work')
        act(() => changeInputValue(field('name'), 'Inbox'))
        act(() => changeInputValue(field('prompt'), 'Inspect'))
        await click('save')
        const input = createRule.mock.calls[0]![0]
        expect(input).toMatchObject({
          kind: 'file_watch', cwd: '/tmp/work',
          fileWatch: { watchPaths: ['/tmp/in'], outputDirExclude: ['/tmp/out'], debounceMs: 1500 },
        })
        expect(input).not.toHaveProperty('scriptProbe')
        expect(input).not.toHaveProperty('schedule')
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('renders the same local time in the list and history, with invalid runs last and no broken datetime attributes', async () => {
    const adapter = makeTriggers()
    const state = adapter.state.getSnapshot()
    const snapshot = state.snapshot!
    const run = snapshot.recentRuns[0]!
    const ts = new Date(2026, 9, 5, 3, 2).getTime()
    const projected = createMutableStore({
      ...state,
      snapshot: {
        ...snapshot,
        rules: snapshot.rules.map(rule => ({ ...rule, nextRunAt: rule.id === run.ruleId ? ts : Infinity })),
        nativeSchedules: snapshot.nativeSchedules.map(item => ({ ...item, nextRunAt: ts })),
        recentRuns: [NaN, Infinity, Number.MAX_VALUE, 0, ts].map((startedAt, i) => ({ ...run, runId: String(i), startedAt })),
      },
    })
    await withMountedDom(async ({ doc, root }) => {
      const { click, select } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter: { ...adapter, state: projected }, t: tEn })))
      expect(doc.querySelector('[data-rule-id="trig_hb_1"]')?.textContent).toContain('10-05 03:02')
      expect(doc.querySelector('[data-rule-id="trig_hook_1"]')?.textContent).toContain('—')
      await click('native')
      expect(doc.body.textContent.match(/10-05 03:02/g)).toHaveLength(2)
      select(run.ruleId)
      await click('tab-runs')
      const times = doc.querySelectorAll('time')
      expect(times.map(el => el.textContent)).toEqual(['10-05 03:02', '—', '—', '—', '—'])
      expect(times.map(el => el.getAttribute('datetime') ?? el.getAttribute('dateTime')))
        .toEqual([new Date(ts).toISOString(), null, null, null, null])
    })
  })

  it('isolates and sorts run history, opens the right session, and protects delete with an inline confirmation', async () => {
    const adapter = makeTriggers()
    const openSession = vi.fn()
    const run = adapter.state.getSnapshot().snapshot!.recentRuns[0]!
    const project = () => {
      const state = adapter.state.getSnapshot()
      return {
        ...state, snapshot: { ...state.snapshot!, recentRuns: [
          run, { ...run, ruleId: 'other', runId: 'foreign', summary: 'wrong rule' },
          { ...run, runId: 'latest', startedAt: run.startedAt + 10_000, outcome: 'failed' as const, error: 'Offline', sessionId: 'run-session' },
        ] },
      }
    }
    const projected = createMutableStore(project())
    activeDisposers.push(adapter.state.subscribe(() => projected.set(project())))
    const runNow = vi.spyOn(adapter, 'runNow')
    const deleteRule = vi.spyOn(adapter, 'deleteRule')
    await withMountedDom(async ({ doc, root }) => {
      const { field, click, select, rows } = controls(doc)
      act(() => root.render(createElement(ApsisAutomationPage, { adapter: { ...adapter, state: projected }, openSession, t: tZh })))
      select('trig_hb_1')
      expect(field('agent').disabled).toBe(true)
      await click('toggle')
      expect(adapter.state.getSnapshot().snapshot!.rules[0]?.enabled).toBe(false)
      await click('toggle')
      await click('ruleMenu')
      await click('run')
      expect(runNow).toHaveBeenCalledWith('trig_hb_1')
      await click('ruleMenu')
      await click('linked-session')
      expect(openSession).toHaveBeenCalledWith('sess_trig_hb_1')
      await click('tab-runs')
      expect(doc.querySelectorAll('[data-run-id]').map(el => el.getAttribute('data-run-id'))).toEqual(['latest', run.runId])
      expect(doc.body.textContent).toContain('Offline')
      expect(doc.body.textContent).not.toContain('wrong rule')
      act(() => doc.querySelector('[data-run-id="latest"]')!.querySelector('button')!.click())
      expect(openSession).toHaveBeenLastCalledWith('run-session')
      select('trig_hook_1')
      await click('tab-runs')
      expect(doc.body.textContent).toContain(tZh('automation.drawer.noRuns'))
      await click('tab-rule')
      await click('ruleMenu')
      await click('delete')
      expect(doc.querySelector('[role="alertdialog"]')!.textContent).toContain('确定删除「Local CI webhook」？删除后无法恢复。')
      expect(deleteRule).not.toHaveBeenCalled()
      await click('confirm')
      expect(deleteRule).toHaveBeenCalledExactlyOnceWith('trig_hook_1')
      expect(rows()).toEqual(['trig_hb_1'])
      expect(doc.querySelector('[data-testid="automation-drawer"]')).toBeNull()
    })
  })

  it('copies just the endpoint, reveals and rotates tokens explicitly and forgets them on close', async () => {
    const adapter = makeTriggers()
    const reveal = vi.spyOn(adapter, 'revealWebhookToken').mockResolvedValue('test-preview')
    const rotate = vi.spyOn(adapter, 'rotateWebhookToken').mockResolvedValue('test-fresh')
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      await withMountedDom(async ({ doc, root, win }) => {
        win.location = { origin: 'http://localhost:9000' }
        const { field, click, select } = controls(doc)
        act(() => root.render(createElement(ApsisAutomationPage, { adapter, t: tZh })))
        select('trig_hook_1')
        await click('webhook-copy')
        expect(writeText).toHaveBeenCalledExactlyOnceWith('http://localhost:9000/api/apsis/triggers/hooks/ci-local-01')
        expect(reveal).not.toHaveBeenCalled()
        await click('webhook-reveal')
        expect(reveal).toHaveBeenCalledWith('trig_hook_1')
        expect(field('webhook-token').textContent).toContain('test-preview')
        await click('webhook-rotate')
        expect(rotate).toHaveBeenCalledWith('trig_hook_1')
        expect(field('webhook-token').textContent).toContain('test-fresh')
        await click('close')
        select('trig_hook_1')
        expect(field('webhook-token').textContent).not.toContain('test-fresh')
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('Workshop automation & Partner Profile linkage', () => {
  it('keeps Triggers centralized in Workshop without duplicating a Triggers card on Partner Profile (M5)', async () => {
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
        const remaining = (btwStore.getSnapshot()?.branches ?? []).filter(b => b.sessionId !== sid)
        btwStore.set({
          revision: 5,
          hiddenSessionIds: remaining.map(b => b.sessionId),
          branches: remaining,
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

    // The session panel supplies the section title and count in separate outlets.
    const wingHtml = renderToStaticMarkup(
      createElement(ConnectedWingBtwBranchBadge, { parentSessionId: 'sess-parent', btwClient, t: tZh }),
    )
    expect(wingHtml).not.toContain(tZh('btw.wing.sectionTitle'))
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

      // Promote remaining branch 1 -> clears active branch & opens promoted session
      const promoteBtn = container.querySelector('[data-apsis-btw-action="promote"]')
      expect(promoteBtn).not.toBeNull()
      act(() => {
        promoteBtn!.click()
      })
      await flushMicrotasks()
      expect(btwClient.promote).toHaveBeenCalledWith('btw-1')
      expect(promotedSessions).toEqual(['btw-1'])
      expect(getBtwCardUiState('sess-parent').activeBranchSessionId).toBeNull()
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
      schedule: { ...initialForm.schedule, frequency: 'weekdays' as const, time: '08:30' },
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

    // Partner Profile no longer duplicates Triggers (centralized in Workshop)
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
    const slotOutput = renderToStaticMarkup(
      createElement(ApsisEmbeddedConversationSlotPanel, {
        sessionId: 'btw_1',
        useSession: (sel: (s: Record<string, unknown>) => unknown) =>
          sel({ blank: true, awaitingFirstTurn: true, running: false, openState: 'open' }),
        useConversation: (sel: (c: Record<string, unknown>) => unknown) =>
          sel({ activeTargets: { size: 0 } }),
        renderFactorySlot: (_name: string, ownerProps: Readonly<Record<string, unknown>>) => {
          capturedFactoryProps = ownerProps
          return 'rendered-embedded-chat'
        },
      }),
    )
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
        expect(retainSpy).toHaveBeenLastCalledWith('btw_emb_1', expect.objectContaining({
          source: 'apsisBtw',
          facets: { conversation: true },
          signal: expect.objectContaining({ aborted: false }),
        }))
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
      const acquired = retainSpy.mock.results.filter(result => result.type === 'return')
      expect(acquired.length).toBeGreaterThan(0)
      expect(releaseSpy).toHaveBeenCalledTimes(acquired.length)
    } finally {
      resetBtwCardUiForTest()
    }
  })
})
