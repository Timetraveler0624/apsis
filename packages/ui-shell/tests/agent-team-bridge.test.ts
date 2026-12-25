import { act, createElement, memo, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createApsisStoreHooks,
  type ApsisAgentProfileSnapshotLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisMemorySnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  createApsisModelEffortSlot,
  type PrismModelDirectoryLike,
  type PrismModelDirectoryStateLike,
} from '../src/client/prism/ApsisModelEffortPicker.js'
import {
  bindBridgedKeyedObservableHook,
  bindBridgedObservableHook,
  bindInjectFace,
  BridgedModelPaneView,
  createTeamDisableModalTagger,
  extractForwardedStandardProps,
  filterAndSortModelOptionEntries,
  isAgentTeamAllowedForSession,
  MODEL_LABEL_SLOT_NAME,
  MODEL_OPTIONS_SLOT_NAME,
  MODEL_PANE_SLOT_NAME,
  shouldAllowModelPaneEntry,
  shouldShowModelOptionEntry,
  TEAM_CAPABLE_PRESET_IDS,
  TEAM_DISABLE_MODAL_ATTR,
  type ModelLabelOwnerLike,
  type ModelMenuControls,
  type ModelMenuOptions,
  type ModelSlotBridgeRegistryLike,
  type ModelSlotLocaleFaceLike,
  type ModelSlotStoreHandleLike,
  type ModelSlotStoreInstanceLike,
  type ModelSlotStoredEntryLike,
} from '../src/client/prism/model-slot-bridge.js'
import { registerBatch2PrismSlots } from '../src/client/prism/register-prism-slots.js'

const tZh = createShellTranslator('zh')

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
      for (const fn of [...listeners]) fn()
    },
  }
}

function makeMutableProjectionHook(initial: Record<string, unknown>) {
  const store = createMutableStore<Record<string, unknown>>(initial)
  function useProjection<R = unknown>(key: string, selector?: (val: unknown) => R): R {
    const map = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    const raw = map[key]
    return (selector ? selector(raw) : raw) as R
  }
  return {
    useProjection,
    patch(key: string, value: unknown) {
      store.set({ ...store.getSnapshot(), [key]: value })
    },
  }
}

function createFakeLocale(initialLocale: 'zh' | 'en' = 'zh') {
  let active: 'zh' | 'en' = initialLocale
  let revision = 1
  const listeners = new Set<() => void>()
  const dicts: Record<string, Record<'zh' | 'en', Record<string, string>>> = {
    'agent-team': {
      zh: {
        'command.title': '智能体团队协作',
        'mode.on': '开启',
        'mode.off': '关闭',
        'mode.label': '开启智能体团队协作',
        'mode.description': '通过共享任务板协调多个智能体的分工与进度。',
        'mode.failed': '保存失败：{message}',
        'disable.title': '确认关闭智能体团队协作？',
      },
      en: {
        'command.title': 'Agent teamwork',
        'mode.on': 'On',
        'mode.off': 'Off',
        'mode.label': 'Enable agent teamwork',
        'mode.description': 'Coordinate work across agents with a shared task board.',
        'mode.failed': 'Save failed: {message}',
        'disable.title': 'Disable agent teamwork?',
      },
    },
  }

  const face: ModelSlotLocaleFaceLike & { setLocale(next: 'zh' | 'en'): void } = {
    bind(ns: string) {
      return (key: string, params?: Record<string, unknown>) => {
        const template = dicts[ns]?.[active]?.[key] ?? key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (match, name: string) =>
          name in params ? String(params[name]) : match,
        )
      }
    },
    getSnapshot: () => ({ revision, active }),
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    setLocale(next: 'zh' | 'en') {
      if (next === active) return
      active = next
      revision += 1
      for (const fn of [...listeners]) fn()
    },
  }

  return face
}

function createModelDirectoryFixture(): PrismModelDirectoryLike {
  const store = createMutableStore<PrismModelDirectoryStateLike>({
    current: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
    status: 'ready',
    groups: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: '低' },
                { id: 'medium', name: '中' },
                { id: 'high', name: '高' },
              ],
            },
          },
        ],
      },
    ],
  })
  return {
    store,
    load: async () => store.getSnapshot(),
    select: async () => ({ ok: true }),
  }
}

// ---------------------------------------------------------------------------
// Minimal pure-Node React 19 DOM harness (zero external jsdom dependency)
// ---------------------------------------------------------------------------

function createTestDom() {
  interface ListenerEntry {
    fn: (event: FakeEvent) => void
    capture: boolean
  }

  interface FakeEvent {
    type: string
    bubbles: boolean
    cancelable: boolean
    defaultPrevented: boolean
    target: unknown
    currentTarget: unknown
    srcElement: unknown
    view: unknown
    eventPhase: number
    key: string
    keyCode: number
    shiftKey: boolean
    isComposing: boolean
    button: number
    _stopped: boolean
    _stoppedImmediate: boolean
    preventDefault: () => void
    stopPropagation: () => void
    stopImmediatePropagation: () => void
  }

  function createFakeEvent(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const ev: FakeEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      target: null,
      currentTarget: null,
      srcElement: null,
      view: null,
      eventPhase: 0,
      key: init.key ?? '',
      keyCode: init.keyCode ?? 0,
      shiftKey: init.shiftKey ?? false,
      isComposing: init.isComposing ?? false,
      button: init.button ?? 0,
      _stopped: false,
      _stoppedImmediate: false,
      preventDefault() {
        ev.defaultPrevented = true
      },
      stopPropagation() {
        ev._stopped = true
      },
      stopImmediatePropagation() {
        ev._stopped = true
        ev._stoppedImmediate = true
      },
    }
    return ev
  }

  interface FakeObserverEntry {
    target: FakeNode
    callback: (records: unknown[], observer: unknown) => void
  }
  const activeObservers = new Set<FakeObserverEntry>()

  class FakeMutationObserver {
    private entry: FakeObserverEntry | null = null
    constructor(private readonly callback: (records: unknown[], observer: unknown) => void) {}
    observe(target: unknown): void {
      this.disconnect()
      this.entry = { target: target as FakeNode, callback: this.callback }
      activeObservers.add(this.entry)
    }
    disconnect(): void {
      if (this.entry) {
        activeObservers.delete(this.entry)
        this.entry = null
      }
    }
    takeRecords(): unknown[] {
      return []
    }
  }

  function notifyChildList(target: FakeNode): void {
    for (const entry of [...activeObservers]) {
      if (entry.target === target) {
        entry.callback([{ type: 'childList', target }], entry)
      }
    }
  }

  class FakeNode {
    nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    private _text = ''
    listeners = new Map<string, ListenerEntry[]>()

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
    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
    }
    get data(): string {
      return this._text
    }
    set data(val: string) {
      this._text = String(val)
    }
    get nodeValue(): string | null {
      return this.nodeType === 3 ? this._text : null
    }
    set nodeValue(val: string | null) {
      if (this.nodeType === 3) this._text = val ?? ''
    }
    get textContent(): string {
      if (this.nodeType === 3) return this._text
      return this.childNodes.map(c => c.textContent).join('')
    }
    set textContent(val: string) {
      if (this.nodeType === 3) {
        this._text = String(val)
        return
      }
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (val !== '' && this.ownerDocument) {
        this.appendChild(this.ownerDocument.createTextNode(String(val)))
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
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      notifyChildList(this)
      return child
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      if (idx === -1) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      notifyChildList(this)
      return child
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx !== -1) this.childNodes.splice(idx, 1)
      child.parentNode = null
      notifyChildList(this)
      return child
    }
    remove() {
      this.parentNode?.removeChild(this)
    }
    addEventListener(
      type: string,
      fn: (event: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const list = this.listeners.get(type) ?? []
      if (!list.some(item => item.fn === fn && item.capture === capture)) {
        list.push({ fn, capture })
        this.listeners.set(type, list)
      }
    }
    removeEventListener(
      type: string,
      fn: (event: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const list = this.listeners.get(type)
      if (!list) return
      const next = list.filter(item => !(item.fn === fn && item.capture === capture))
      if (next.length === 0) this.listeners.delete(type)
      else this.listeners.set(type, next)
    }
    dispatchEvent(event: FakeEvent): boolean {
      const doc = this.nodeType === 9 ? (this as unknown as FakeDocument) : this.ownerDocument
      event.target = this
      event.srcElement = this
      event.view = doc?.defaultView ?? null

      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }

      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        event.eventPhase = i === 0 ? 2 : 1
        for (const entry of [...(node.listeners.get(event.type) ?? [])]) {
          if (!entry.capture) continue
          entry.fn(event)
          if (event._stoppedImmediate) break
        }
        if (event._stopped) return !event.defaultPrevented
      }

      for (let i = 0; i < path.length; i += 1) {
        if (i > 0 && !event.bubbles) break
        const node = path[i]!
        event.currentTarget = node
        event.eventPhase = i === 0 ? 2 : 3
        for (const entry of [...(node.listeners.get(event.type) ?? [])]) {
          if (entry.capture) continue
          entry.fn(event)
          if (event._stoppedImmediate) break
        }
        if (event._stopped) break
      }
      return !event.defaultPrevented
    }
  }

  function matchesSimpleSelector(el: FakeElement, part: string): boolean {
    let remaining = part.trim()
    if (!remaining) return false
    const tagMatch = /^[a-zA-Z0-9_-]+/.exec(remaining)
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false
      remaining = remaining.slice(tagMatch[0].length)
    }
    while (remaining.length > 0) {
      if (remaining.startsWith('[')) {
        const attrMatch = /^\[([^\]=\s]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(remaining)
        if (!attrMatch) return false
        const name = attrMatch[1]!
        const expected = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4]
        if (!el.hasAttribute(name)) return false
        if (expected !== undefined && el.getAttribute(name) !== expected) return false
        remaining = remaining.slice(attrMatch[0].length)
        continue
      }
      return false
    }
    return true
  }

  function matchesComplexSelector(el: FakeElement, selector: string): boolean {
    const parts = selector.trim().split(/\s+/)
    if (parts.length === 0) return false
    if (!matchesSimpleSelector(el, parts[parts.length - 1]!)) return false
    let cur = el.parentElement
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      const part = parts[i]!
      let matched = false
      while (cur) {
        if (matchesSimpleSelector(cur, part)) {
          matched = true
          cur = cur.parentElement
          break
        }
        cur = cur.parentElement
      }
      if (!matched) return false
    }
    return true
  }

  function collectMatching(root: FakeNode, selector: string, out: FakeElement[]): void {
    for (const child of root.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesComplexSelector(child, selector)) out.push(child)
        collectMatching(child, selector, out)
      }
    }
  }

  class FakeElement extends FakeNode {
    tagName: string
    nodeName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    attributes = new Map<string, string>()
    style: Record<string, unknown> = {}
    offsetWidth = 280
    offsetHeight = 200
    private _value = ''

    constructor(tag: string, doc: FakeDocument) {
      super(1, doc)
      this.tagName = tag.toUpperCase()
      this.nodeName = this.tagName
    }

    get value(): string {
      return this._value
    }
    set value(val: string) {
      this._value = String(val ?? '')
      this.attributes.set('value', this._value)
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(val: boolean) {
      if (val) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    removeAttribute(name: string) {
      this.attributes.delete(name)
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (matchesComplexSelector(cur, selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelector(selector: string): FakeElement | null {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all[0] ?? null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all
    }
    click() {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('focus', { bubbles: false }))
    }
    attachEvent(_type: string, _fn: (...args: unknown[]) => void) {}
    detachEvent(_type: string, _fn: (...args: unknown[]) => void) {}
    getBoundingClientRect() {
      return { left: 100, top: 400, width: 180, height: 30, right: 280, bottom: 430 }
    }
  }

  class FakeDocument extends FakeNode {
    defaultView: Record<string, unknown>
    documentElement: FakeElement
    body: FakeElement
    head: FakeElement
    activeElement: FakeElement | null = null
    oninput: unknown = null

    constructor() {
      super(9, null)
      const winListeners = new Map<string, Set<(event: FakeEvent) => void>>()
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        addEventListener(type: string, fn: (event: FakeEvent) => void) {
          let set = winListeners.get(type)
          if (!set) {
            set = new Set()
            winListeners.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(type: string, fn: (event: FakeEvent) => void) {
          winListeners.get(type)?.delete(fn)
        },
        HTMLIFrameElement: class {},
      }
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
    }

    createElement(tag: string) {
      return new FakeElement(tag, this)
    }
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag, this)
    }
    createTextNode(text: string) {
      const node = new FakeNode(3, this)
      node.textContent = text
      return node
    }
    querySelector(selector: string) {
      return this.body.querySelector(selector)
    }
    querySelectorAll(selector: string) {
      return this.body.querySelectorAll(selector)
    }
  }

  const doc = new FakeDocument()
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: (globalThis as Record<string, unknown>).Node,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    Element: (globalThis as Record<string, unknown>).Element,
    MutationObserver: (globalThis as Record<string, unknown>).MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  Object.defineProperty(globalThis, 'window', { value: doc.defaultView, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: FakeNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: FakeElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: FakeElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'MutationObserver', {
    value: FakeMutationObserver,
    configurable: true,
    writable: true,
  })
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  return {
    doc,
    activeObservers,
    createFakeEvent,
    cleanup() {
      activeObservers.clear()
      for (const [key, val] of Object.entries(prev)) {
        if (val === undefined) delete (globalThis as Record<string, unknown>)[key]
        else Object.defineProperty(globalThis, key, { value: val, configurable: true, writable: true })
      }
    },
  }
}

describe('Batch 3 Track B: SlotCore-Safe Model Menu Child Slot Bridge & Agent Team Integration', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  it('registers Apsis conversation.input.model at priority -10 alongside upstream ui-model-selection WITHOUT violating SlotCore one-declarer-per-slot invariant', () => {
    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }

    // Host root declares `conversation.input.model`, `conversation.input.permission`,
    // `conversation.composer.dock`, and `conversation.chat.assistant-actions`.
    rawCore.register(
      {
        name: 'root',
        children: {
          'conversation.input.model': { kind: 'single', scope: 'session' },
          'conversation.input.permission': { kind: 'single', scope: 'session' },
          'conversation.composer.dock': { kind: 'list', scope: 'session' },
          'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
        },
      },
      () => null,
    )

    // Upstream `ui-model-selection` registers at priority 0 and declares the 3 child slots.
    const UpstreamModelSelect = () => null
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_LABEL_SLOT_NAME]: { kind: 'single', scope: 'session', inline: true },
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      UpstreamModelSelect,
    )

    // Apsis registers at priority -10 without re-declaring children -> MUST NOT throw!
    const dispose = registerBatch2PrismSlots(
      {
        slots: {
          register: (options, component) => rawCore.register(options as unknown as Record<string, unknown>, component),
          subscribe: (key, fn) => rawCore.subscribe(key, fn),
          getVersion: key => rawCore.getVersion(key),
          entriesOfSlot: key => rawCore.entriesOfSlot(key),
        },
      },
      { resolveT: () => tZh },
    )
    cleanups.push(dispose)

    // Apsis wins `conversation.input.model` while upstream's child slot declarations stay alive.
    const modelWinners = rawCore.entriesOfSlot('conversation.input.model')
    expect(modelWinners).toHaveLength(1)
    expect(modelWinners[0]?.options.priority).toBe(-10)
    expect(modelWinners[0]?.component).not.toBe(UpstreamModelSelect)
    expect(core.specDynamic(MODEL_OPTIONS_SLOT_NAME)).toEqual({ kind: 'list', scope: 'session' })
    expect(core.specDynamic(MODEL_PANE_SLOT_NAME)).toEqual({ kind: 'keyed', scope: 'session' })
    expect(core.specDynamic(MODEL_LABEL_SLOT_NAME)).toEqual({
      kind: 'single',
      scope: 'session',
      inline: true,
    })

    // Upstream `ui-agent-team` can register freely into the declared child slots.
    const DummyToggle = () => null
    const DummyPane = () => null
    rawCore.register(
      { name: MODEL_OPTIONS_SLOT_NAME, id: 'agent-team', locale: 'agent-team' },
      DummyToggle,
    )
    rawCore.register(
      { name: MODEL_PANE_SLOT_NAME, key: 'agent-team', locale: 'agent-team' },
      DummyPane,
    )
    expect(rawCore.entriesOfSlot(MODEL_OPTIONS_SLOT_NAME)).toHaveLength(1)
    expect(rawCore.entriesOfSlot(MODEL_PANE_SLOT_NAME)).toHaveLength(1)
  })

  it('extracts standard props cleanly, filters agent-team strictly for chat/group modes unless already enabled, and orders list options', () => {
    const fnSession = () => null
    const fnProj = () => null
    const forwarded = extractForwardedStandardProps({
      sessionId: 'sess-1',
      useSession: fnSession,
      useProjection: fnProj,
      locked: true,
      t: () => 'apsis-t',
      renderSlot: () => null,
      children: 'ignored',
    })
    expect(forwarded).toEqual({
      sessionId: 'sess-1',
      useSession: fnSession,
      useProjection: fnProj,
    })
    expect('locked' in forwarded).toBe(false)
    expect('t' in forwarded).toBe(false)
    expect('renderSlot' in forwarded).toBe(false)

    const entries: ModelSlotStoredEntryLike[] = [
      { component: () => null, options: { id: 'agent-team', order: 10 } },
      { component: () => null, options: { id: 'other-plugin', order: -5 } },
    ]

    // Allowlisted presets (`apsis-task`, `apsis-creator`, `apsis`): show both in ascending order
    expect(
      filterAndSortModelOptionEntries(entries, {
        presetId: 'apsis-task',
        isChatMode: false,
        isGroupChat: false,
        agentTeamEnabled: false,
      }).map(e => e.options.id),
    ).toEqual(['other-plugin', 'agent-team'])

    // Non-allowlisted presets (`apsis-chat`, `minimal`, `standard`, `ptc`, `cordis`, null) hide agent-team when disabled
    for (const presetId of ['apsis-chat', 'minimal', 'standard', 'ptc', 'cordis', null]) {
      expect(
        filterAndSortModelOptionEntries(entries, {
          presetId,
          isChatMode: presetId === 'apsis-chat',
          isGroupChat: false,
          agentTeamEnabled: false,
        }).map(e => e.options.id),
      ).toEqual(['other-plugin'])
    }

    // Chat / non-team preset with legacy/pre-enabled agentTeam=true: KEEP agent-team so user can disable it!
    expect(
      shouldShowModelOptionEntry(entries[0]!, {
        presetId: 'apsis-chat',
        isChatMode: true,
        isGroupChat: false,
        agentTeamEnabled: true,
      }),
    ).toBe(true)

    // Group chat with agentTeam disabled: hide agent-team; when enabled: allow disabling
    expect(
      shouldShowModelOptionEntry(entries[0]!, {
        presetId: 'apsis-task',
        isChatMode: false,
        isGroupChat: true,
        agentTeamEnabled: false,
      }),
    ).toBe(false)
    expect(
      shouldShowModelOptionEntry(entries[0]!, {
        presetId: 'apsis-task',
        isChatMode: false,
        isGroupChat: true,
        agentTeamEnabled: true,
      }),
    ).toBe(true)
  })

  it('bridges TeamModeToggle, TeamModePane, model.label, reactive locale, inject hooks/keyedHooks, keyboard Escape focus contract, dismiss(), reportFailure(), and error isolation end-to-end', async () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }

    rawCore.register(
      {
        name: 'root',
        children: {
          'conversation.input.model': { kind: 'single', scope: 'session' },
        },
      },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_LABEL_SLOT_NAME]: { kind: 'single', scope: 'session', inline: true },
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      () => null,
    )

    const locale = createFakeLocale('zh')
    const directory = createModelDirectoryFixture()
    const projections = makeMutableProjectionHook({
      agentPreset: 'apsis-task',
      agentTeam: { enabled: false, tasks: [] },
      modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-reasoner' } },
    })

    const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
      sessions: {
        'sess-task': {
          sessionId: 'sess-task',
          agentId: 'liora',
          presetId: 'apsis-task',
          modeKind: 'task',
          locked: false,
        },
        'sess-chat': {
          sessionId: 'sess-chat',
          agentId: 'liora',
          presetId: 'apsis-chat',
          modeKind: 'chat',
          locked: false,
        },
        'sess-group': {
          sessionId: 'sess-group',
          agentId: 'liora',
          presetId: 'apsis-task',
          modeKind: 'task',
          locked: false,
        },
      },
    })
    const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>({
      groupSessionIds: ['sess-group'],
    })
    const groupStore = createMutableStore<ApsisGroupChatSnapshotLike | null>({
      groups: [],
    })
    const hooks = createApsisStoreHooks({
      agentProfile: { store: agentsStore },
      memory: { store: memoryStore },
      groupChat: { store: groupStore },
    })

    // Counter proving `entry.inject(sessionId)` is memoized per `(entry, sessionId)` and
    // verifying `hooks` + `keyedHooks` transformation.
    const liveBadgeStore = createMutableStore({ count: 1 })
    const keyedMetricStore = createMutableStore('ready')
    let paneInjectCallCount = 0
    const disableConfirmationEvents: string[] = []
    let activeElementDuringDisable: unknown = null

    const MockTeamToggle = memo(function MockTeamToggle(props: ModelMenuOptions & {
      useProjection: (key: string) => { enabled: boolean } | undefined
      t: (key: string) => string
    }) {
      const mode = props.useProjection('agentTeam')
      if (!mode) return null
      return createElement(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          'data-model-menu-pane': 'agent-team',
          disabled: props.locked,
          onClick: () => props.openPane({ key: 'agent-team', title: props.t('command.title') }),
        },
        createElement('span', { 'data-team-toggle-label': 'true' }, props.t('command.title')),
        createElement('span', { 'data-team-toggle-state': 'true' }, props.t(mode.enabled ? 'mode.on' : 'mode.off')),
      )
    })

    const MockTeamPane = function MockTeamPane(props: ModelMenuControls & {
      sessionId: string
      useProjection: (key: string) => { enabled?: boolean; lastUsed?: unknown } | undefined
      useBadge: <S>(sel: (s: { count: number }) => S) => S
      useMetric: (key: string, sel?: (v: unknown) => unknown) => unknown
      requestDisableConfirmation: () => void
      t: (key: string) => string
    }) {
      const mode = props.useProjection('agentTeam')
      const badgeCount = props.useBadge(s => s.count)
      const metric = props.useMetric('status')
      return createElement(
        'div',
        { 'data-mock-team-pane': 'true', 'data-badge-count': String(badgeCount), 'data-metric': String(metric) },
        createElement(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': String(Boolean(mode?.enabled)),
            'data-team-switch': 'true',
            onClick: () => {
              if (mode?.enabled) {
                props.dismiss()
                props.requestDisableConfirmation()
              } else {
                projections.patch('agentTeam', { enabled: true, tasks: [] })
              }
            },
          },
          props.t('mode.label'),
        ),
        createElement(
          'button',
          {
            type: 'button',
            'data-trigger-failure': 'true',
            onClick: () => props.reportFailure('Save failed: writer held'),
          },
          'Fail',
        ),
      )
    }

    const CrashingOption = () => {
      throw new Error('boom from third-party option')
    }

    const CustomModelLabel = ({
      model,
      placement,
    }: ModelLabelOwnerLike & { sessionId?: string }) =>
      createElement('span', { 'data-custom-model-label': placement }, `[Custom] ${model.name}`)

    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'agent-team',
        order: 10,
        locale: 'agent-team',
      },
      MockTeamToggle,
    )
    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'buggy-plugin',
        order: 5,
      },
      CrashingOption,
    )
    rawCore.register(
      {
        name: MODEL_PANE_SLOT_NAME,
        key: 'agent-team',
        locale: 'agent-team',
        inject: (sessionId: string) => {
          paneInjectCallCount += 1
          return {
            hooks: { badge: liveBadgeStore },
            keyedHooks: { metric: (key: string) => (key === 'status' ? keyedMetricStore : undefined) },
            requestDisableConfirmation: () => {
              activeElementDuringDisable = dom.doc.activeElement
              disableConfirmationEvents.push(sessionId)
            },
          }
        },
      },
      MockTeamPane,
    )
    rawCore.register(
      { name: MODEL_LABEL_SLOT_NAME },
      CustomModelLabel,
    )

    const caughtErrors: Array<{ slotKey: string; entryId: string }> = []
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
      getLocale: () => locale,
      hooks,
      onBridgedEntryError: (slotKey, entryId) => {
        caughtErrors.push({ slotKey, entryId })
      },
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => {
        root.unmount()
      })
      container.remove()
    })

    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(
          createElement(ModelSlot, {
            sessionId,
            locked: false,
            useSession: (sel: (s: { blank?: boolean; subagent?: unknown } | undefined) => unknown) =>
              sel({ blank: false, subagent: null }),
            useSessions: (sel: (s: unknown) => unknown) => sel({ byId: {} }),
            useProjection: projections.useProjection,
          }),
        )
      })
    }

    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    cleanups.push(() => consoleErrSpy.mockRestore())

    renderSession('sess-task')

    // Bridged `conversation.input.model.label` renders inside trigger
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    expect(triggerBtn).not.toBeNull()
    expect(triggerBtn.querySelector('[data-custom-model-label="trigger"]')?.textContent).toBe(
      '[Custom] DeepSeek Reasoner',
    )

    // Open popover -> buggy plugin is isolated by ErrorBoundary while TeamModeToggle renders cleanly
    act(() => {
      triggerBtn.click()
    })
    expect(caughtErrors.some(e => e.slotKey === MODEL_OPTIONS_SLOT_NAME && e.entryId === 'buggy-plugin')).toBe(true)

    const teamOptionBtn = dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')!
    expect(teamOptionBtn).not.toBeNull()
    expect(teamOptionBtn.querySelector('[data-team-toggle-label="true"]')?.textContent).toBe('智能体团队协作')
    expect(teamOptionBtn.querySelector('[data-team-toggle-state="true"]')?.textContent).toBe('关闭')

    // Reactive locale switch updates memoized bridged TeamModeToggle immediately!
    act(() => {
      locale.setLocale('en')
    })
    expect(
      dom.doc.body.querySelector('[data-team-toggle-label="true"]')?.textContent,
    ).toBe('Agent teamwork')
    expect(
      dom.doc.body.querySelector('[data-team-toggle-state="true"]')?.textContent,
    ).toBe('Off')

    // Switch back to zh & click TeamModeToggle -> transitions to detail pane
    act(() => {
      locale.setLocale('zh')
    })
    act(() => {
      dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click()
    })

    const detailPane = dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')
    expect(detailPane).not.toBeNull()
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-back="true"]')?.textContent).toContain('智能体团队协作')
    expect(dom.doc.body.querySelector('[data-mock-team-pane="true"]')?.getAttribute('data-badge-count')).toBe('1')
    expect(dom.doc.body.querySelector('[data-mock-team-pane="true"]')?.getAttribute('data-metric')).toBe('ready')
    expect(paneInjectCallCount).toBe(1)

    // Live HostObservable bound via inject.hooks updates reactively WITHOUT re-calling inject()!
    act(() => {
      liveBadgeStore.set({ count: 7 })
      keyedMetricStore.set('active')
    })
    expect(dom.doc.body.querySelector('[data-mock-team-pane="true"]')?.getAttribute('data-badge-count')).toBe('7')
    expect(dom.doc.body.querySelector('[data-mock-team-pane="true"]')?.getAttribute('data-metric')).toBe('active')
    expect(paneInjectCallCount).toBe(1)

    // Trigger reportFailure -> alert banner appears in detail pane AND survives returning to root view
    act(() => {
      dom.doc.body.querySelector('[data-trigger-failure="true"]')?.click()
    })
    const alertBanner = dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')
    expect(alertBanner?.getAttribute('role')).toBe('alert')
    expect(alertBanner?.textContent).toContain('Save failed: writer held')

    // Escape inside detail pane returns to root view (does NOT close popover!) and restores focus to [data-model-menu-pane="agent-team"]
    const detailBackBtn = dom.doc.body.querySelector('[data-apsis-model-detail-back="true"]')!
    expect(detailBackBtn).not.toBeNull()
    act(() => {
      detailBackBtn.focus()
      detailBackBtn.dispatchEvent(dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-pane="root"]')).not.toBeNull()
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).toBeNull()
    const restoredOptionBtn = dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')!
    expect(restoredOptionBtn).not.toBeNull()
    expect(dom.doc.activeElement).toBe(restoredOptionBtn)
    // Error strip stays visible in root view until dismissed
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')).not.toBeNull()

    // Escape in root pane closes popover and focuses trigger
    act(() => {
      restoredOptionBtn.dispatchEvent(dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).toBeNull()
    expect(dom.doc.activeElement).toBe(triggerBtn)

    // Failure notice persists outside popover lifetime as a floating toast until explicitly dismissed!
    const floatingToast = dom.doc.body.querySelector('[data-apsis-model-option-toast="true"]')
    expect(floatingToast?.getAttribute('role')).toBe('alert')
    expect(floatingToast?.textContent).toContain('Save failed: writer held')

    // Re-opening popover keeps failure visible inside popover (no duplicate alert) until dismissed
    act(() => {
      triggerBtn.click()
    })
    expect(dom.doc.body.querySelectorAll('[data-apsis-model-option-error="true"]')).toHaveLength(1)
    expect(dom.doc.body.querySelector('[data-apsis-model-option-toast="true"]')).toBeNull()
    const dismissErrBtn = dom.doc.body.querySelector('[data-apsis-model-option-error="true"] button')!
    act(() => {
      dismissErrBtn.click()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')).toBeNull()

    // Drill into detail pane, toggle ON, then toggle OFF -> calls dismiss() + requestDisableConfirmation() synchronously!
    act(() => {
      dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click()
    })
    act(() => {
      dom.doc.body.querySelector('[data-team-switch="true"]')?.click()
    })
    expect(dom.doc.body.querySelector('[data-team-switch="true"]')?.getAttribute('aria-checked')).toBe('true')

    act(() => {
      dom.doc.body.querySelector('[data-team-switch="true"]')?.click()
    })
    // Popover closed synchronously, trigger focused BEFORE requestDisableConfirmation ran!
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).toBeNull()
    expect(disableConfirmationEvents).toEqual(['sess-task'])
    expect(activeElementDuringDisable).toBe(triggerBtn)

    // Switching to apsis-chat with agentTeam.enabled=false HIDES agent-team option
    act(() => {
      projections.patch('agentPreset', 'apsis-chat')
      projections.patch('agentTeam', { enabled: false, tasks: [] })
    })
    renderSession('sess-chat')
    act(() => {
      triggerBtn.click()
    })
    expect(dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')).toBeNull()

    // Legacy/pre-enabled agentTeam.enabled=true in apsis-chat SHOWS agent-team so user can disable it!
    act(() => {
      projections.patch('agentTeam', { enabled: true, tasks: [] })
    })
    expect(dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')).not.toBeNull()

    // Switching sessionId while in detail pane resets activeDetailPane back to root
    act(() => {
      dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).not.toBeNull()

    // Switch to group chat session (`s_sess-group` with s_ prefix variance!) with agentTeam.enabled=false
    act(() => {
      projections.patch('agentPreset', 'apsis-task')
      projections.patch('agentTeam', { enabled: false, tasks: [] })
    })
    renderSession('s_sess-group')
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).toBeNull()
    expect(dom.doc.body.querySelector('[data-apsis-model-pane="root"]')).not.toBeNull()
    expect(dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')).toBeNull()
  })

  it('bindInjectFace leaves faces without hooks untouched and transforms hooks/keyedHooks safely', () => {
    const plain = { action: () => 'ok' }
    expect(bindInjectFace(plain)).toBe(plain)

    const src = createMutableStore(42)
    const bound = bindInjectFace({
      hooks: { counter: src },
      keyedHooks: { item: () => src },
      extra: 'keep',
    })
    expect(typeof bound.useCounter).toBe('function')
    expect(typeof bound.useItem).toBe('function')
    expect(bound.extra).toBe('keep')
    expect('hooks' in bound).toBe(false)
    expect('keyedHooks' in bound).toBe(false)
  })

  it('Fix #14 & P2-09: enforces explicit TEAM_CAPABLE_PRESET_IDS allowlist across apsis-chat, minimal, standard, ptc, cordis, unknown, group chat, detail pane, re-enable guard, and auto-exit on disable', async () => {
    expect([...TEAM_CAPABLE_PRESET_IDS].sort()).toEqual(['apsis', 'apsis-creator', 'apsis-task'])
    expect(isAgentTeamAllowedForSession('apsis-task', false)).toBe(true)
    expect(isAgentTeamAllowedForSession('apsis-creator', false)).toBe(true)
    expect(isAgentTeamAllowedForSession('apsis', false)).toBe(true)
    // DSH preset IDs are strictly case-sensitive: `'APSIS-TASK'` is a distinct custom preset!
    expect(isAgentTeamAllowedForSession('APSIS-TASK', false)).toBe(false)
    expect(
      shouldShowModelOptionEntry(
        { options: { id: 'agent-team' } },
        { presetId: 'APSIS-TASK', isGroupChat: false, agentTeamEnabled: true },
      ),
    ).toBe(true)

    // Non-team presets (no `tool-agent-team` mounted in bundle-app), group chat, chat mode, and unloaded presets are disallowed!
    expect(isAgentTeamAllowedForSession('apsis-chat', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('minimal', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('MINIMAL', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('standard', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('cordis', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('ptc', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('custom-engineering', false)).toBe(false)
    expect(isAgentTeamAllowedForSession(null, false)).toBe(false)
    expect(isAgentTeamAllowedForSession(undefined, false)).toBe(false)
    expect(isAgentTeamAllowedForSession('', false)).toBe(false)
    expect(isAgentTeamAllowedForSession('apsis-task', true)).toBe(false)
    expect(isAgentTeamAllowedForSession('apsis-task', false, 'chat')).toBe(false)

    expect(
      shouldAllowModelPaneEntry('agent-team', {
        presetId: 'standard',
        isGroupChat: false,
        agentTeamEnabled: false,
      }),
    ).toBe(false)
    expect(
      shouldAllowModelPaneEntry('agent-team', {
        presetId: 'standard',
        isGroupChat: false,
        agentTeamEnabled: true,
      }),
    ).toBe(true)

    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
      specDynamic(key: string): { kind?: string; scope?: string } | undefined
    }
    rawCore.register(
      {
        name: 'root',
        children: {
          'conversation.input.model': { kind: 'single', scope: 'session' },
        },
      },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_LABEL_SLOT_NAME]: { kind: 'single', scope: 'session', inline: true },
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      () => null,
    )

    const locale = createFakeLocale('zh')
    const directory = createModelDirectoryFixture()
    const projections = makeMutableProjectionHook({
      agentPreset: 'minimal',
      agentTeam: { enabled: false, tasks: [] },
      modelSelection: { lastUsed: null },
    })

    const remoteCalls: Array<{ sessionId: string; enabled: boolean }> = []
    let capturedSelectTeamMode: ((enabled: boolean) => Promise<string | null>) | null = null

    const ToggleComp = (props: ModelMenuOptions & { t: (k: string) => string }) =>
      createElement(
        'button',
        {
          type: 'button',
          'data-model-menu-pane': 'agent-team',
          onClick: () => props.openPane({ key: 'agent-team', title: props.t('command.title') }),
        },
        props.t('command.title'),
      )

    const PaneComp = (
      props: ModelMenuControls & {
        selectTeamMode: (enabled: boolean) => Promise<string | null>
      },
    ) => {
      capturedSelectTeamMode = props.selectTeamMode
      return createElement(
        'button',
        {
          type: 'button',
          role: 'switch',
          'data-minimal-disable-switch': 'true',
          onClick: () => {
            void props.selectTeamMode(false).then(failure => {
              if (failure === null) {
                projections.patch('agentTeam', { enabled: false, tasks: [] })
              }
            })
          },
        },
        'Disable',
      )
    }

    rawCore.register({ name: MODEL_OPTIONS_SLOT_NAME, id: 'agent-team', locale: 'agent-team' }, ToggleComp)
    rawCore.register(
      {
        name: MODEL_PANE_SLOT_NAME,
        key: 'agent-team',
        locale: 'agent-team',
        inject: (sessionId: string) => ({
          selectTeamMode: async (enabled: boolean) => {
            remoteCalls.push({ sessionId, enabled })
            return null
          },
        }),
      },
      PaneComp,
    )

    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
      getLocale: () => locale,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    act(() => {
      root.render(
        createElement(ModelSlot, {
          sessionId: 'sess-minimal',
          useSession: (sel: (s: { blank?: boolean } | undefined) => unknown) => sel({ blank: false }),
          useProjection: projections.useProjection,
        }),
      )
    })

    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())

    // 1. In `minimal` preset with agentTeam.enabled=false: option is hidden!
    expect(dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')).toBeNull()

    // 2. Direct BridgedModelPaneView ALSO refuses to render agent-team pane when restricted & disabled.
    const paneHost = dom.doc.createElement('div')
    dom.doc.body.appendChild(paneHost)
    const paneRoot = createRoot(paneHost as unknown as Element)
    cleanups.push(() => {
      act(() => paneRoot.unmount())
      paneHost.remove()
    })
    act(() => {
      paneRoot.render(
        createElement(BridgedModelPaneView, {
          entries: rawCore.entries(MODEL_PANE_SLOT_NAME),
          paneKey: 'agent-team',
          agentTeamAllowed: false,
          agentTeamEnabled: false,
          sessionId: 'sess-minimal',
          standardProps: { sessionId: 'sess-minimal' },
          controls: { locked: false, dismiss: () => {}, reportFailure: () => {} },
          locale,
          localeRevision: 1,
        }),
      )
    })
    expect(paneHost.querySelector('[data-minimal-disable-switch="true"]')).toBeNull()

    // 3. Legacy pre-enabled `agentTeam.enabled=true` on `minimal` allows opening detail pane ONLY to disable.
    act(() => {
      projections.patch('agentTeam', { enabled: true, tasks: [] })
    })
    const toggleBtn = dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')!
    expect(toggleBtn).not.toBeNull()
    act(() => toggleBtn.click())
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).not.toBeNull()
    expect(capturedSelectTeamMode).not.toBeNull()

    // 4. Attempting to re-enable (`selectTeamMode(true)`) on a restricted session is blocked (no remote call!).
    await act(async () => {
      const res = await capturedSelectTeamMode!(true)
      expect(res).toBeNull()
    })
    expect(remoteCalls).toEqual([])

    // 5. Disabling (`selectTeamMode(false)` with `lastUsed === null`) succeeds AND auto-exits detail pane!
    await act(async () => {
      dom.doc.body.querySelector('[data-minimal-disable-switch="true"]')?.click()
      await Promise.resolve()
    })
    expect(remoteCalls).toEqual([{ sessionId: 'sess-minimal', enabled: false }])
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).toBeNull()
    expect(dom.doc.body.querySelector('[data-apsis-model-pane="root"]')).not.toBeNull()
    expect(dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')).toBeNull()
  })

  it('Fix #15 & #16: binds inject() & store to mount lifecycle (zero global session leak), supports entry.store + (sessionId, actions), and abdicates crashed entries to lower-priority survivors across list/keyed/single slots', () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
      specDynamic(key: string): { kind?: string; scope?: string } | undefined
    }
    rawCore.register(
      {
        name: 'root',
        children: { 'conversation.input.model': { kind: 'single', scope: 'session' } },
      },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_LABEL_SLOT_NAME]: { kind: 'single', scope: 'session', inline: true },
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      () => null,
    )

    // StoreHandle tracking per-session store creation and `(sessionId, actions)` inject passing.
    const storeCreateKeys: Array<string | undefined> = []
    const injectCalls: Array<{ sessionId: unknown; hasActions: boolean }> = []
    const storeHandle: ModelSlotStoreHandleLike = {
      create(scopeKey?: string) {
        storeCreateKeys.push(scopeKey)
        const internal = createMutableStore({ clicks: 0 })
        return {
          getSnapshot: () => internal.getSnapshot(),
          subscribe: fn => internal.subscribe(fn),
          actions: {
            bump: () => {
              internal.set({ clicks: internal.getSnapshot().clicks + 1 })
            },
          },
        }
      },
    }

    const StoreOption = (props: ModelMenuOptions & {
      useStore: <S>(sel: (s: { clicks: number }) => S) => S
      actions: { bump: () => void }
      bumpViaInject: () => void
    }) => {
      const clicks = props.useStore(s => s.clicks)
      return createElement(
        'button',
        {
          type: 'button',
          'data-store-option': 'true',
          'data-clicks': String(clicks),
          onClick: () => props.bumpViaInject(),
        },
        `Clicks: ${clicks}`,
      )
    }

    // Register store-backed option + crashing/backup pairs across list, keyed, and single slots!
    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'store-opt',
        order: 1,
        store: storeHandle,
        inject: (sessionId: unknown, actions: { bump?: () => void } | undefined) => {
          injectCalls.push({ sessionId, hasActions: typeof actions?.bump === 'function' })
          return {
            bumpViaInject: () => actions?.bump?.(),
          }
        },
      },
      StoreOption,
    )

    const CrashingOpt = () => {
      throw new Error('crash-opt-high')
    }
    const BackupOpt = (props: ModelMenuOptions) =>
      createElement(
        'button',
        {
          type: 'button',
          'data-backup-option': 'true',
          'data-model-menu-pane': 'ext-pane',
          onClick: () => props.openPane({ key: 'ext-pane', title: 'Ext' }),
        },
        'Backup Option',
      )
    const disposeCrashingOpt = rawCore.register(
      { name: MODEL_OPTIONS_SLOT_NAME, id: 'ext', priority: -10, order: 2 },
      CrashingOpt,
    )
    rawCore.register(
      { name: MODEL_OPTIONS_SLOT_NAME, id: 'ext', priority: 0, order: 2 },
      BackupOpt,
    )

    const CrashingPane = () => {
      throw new Error('crash-pane-high')
    }
    const BackupPane = () => createElement('div', { 'data-backup-pane': 'true' }, 'Backup Pane')
    rawCore.register({ name: MODEL_PANE_SLOT_NAME, key: 'ext-pane', priority: -10 }, CrashingPane)
    rawCore.register({ name: MODEL_PANE_SLOT_NAME, key: 'ext-pane', priority: 0 }, BackupPane)

    const CrashingLabel = () => {
      throw new Error('crash-label-high')
    }
    const BackupLabel = ({ model }: ModelLabelOwnerLike) =>
      createElement('span', { 'data-backup-label': 'true' }, `Backup:${model.name}`)
    rawCore.register({ name: MODEL_LABEL_SLOT_NAME, priority: -10 }, CrashingLabel)
    rawCore.register({ name: MODEL_LABEL_SLOT_NAME, priority: 0 }, BackupLabel)

    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    cleanups.push(() => consoleErrSpy.mockRestore())

    const directory = createModelDirectoryFixture()
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(createElement(ModelSlot, { sessionId }))
      })
    }

    renderSession('sess-1')

    // Single slot (`model.label`) crashed at prio -10 -> abdicated immediately to prio 0 BackupLabel!
    expect(container.querySelector('[data-backup-label="true"]')?.textContent).toBe(
      'Backup:DeepSeek Reasoner',
    )

    // Open popover: list slot crashed at prio -10 -> abdicated immediately to prio 0 BackupOpt!
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())

    expect(dom.doc.body.querySelector('[data-backup-option="true"]')).not.toBeNull()

    // Store-backed entry received `useStore` + `actions` + `inject(sessionId, actions)` and reacts to mutations!
    expect(storeCreateKeys).toEqual(['sess-1'])
    expect(injectCalls).toEqual([{ sessionId: 'sess-1', hasActions: true }])
    const storeBtn = dom.doc.body.querySelector('[data-store-option="true"]')!
    expect(storeBtn.getAttribute('data-clicks')).toBe('0')
    act(() => storeBtn.click())
    expect(dom.doc.body.querySelector('[data-store-option="true"]')?.getAttribute('data-clicks')).toBe('1')
    // Re-render did NOT re-call store.create or inject while mounted on same session!
    expect(storeCreateKeys).toEqual(['sess-1'])
    expect(injectCalls).toEqual([{ sessionId: 'sess-1', hasActions: true }])

    // Keyed slot (`model.pane`) crashed at prio -10 -> abdicated immediately to prio 0 BackupPane!
    act(() => {
      dom.doc.body.querySelector('[data-backup-option="true"]')?.click()
    })
    expect(dom.doc.body.querySelector('[data-backup-pane="true"]')?.textContent).toBe('Backup Pane')

    // Unregistering crashed prio -10 option and registering a fixed prio -10 entry immediately reclaims the cell!
    act(() => {
      dom.doc.body.querySelector('[data-apsis-model-detail-back="true"]')?.click()
    })
    act(() => {
      disposeCrashingOpt()
      rawCore.register(
        { name: MODEL_OPTIONS_SLOT_NAME, id: 'ext', priority: -10, order: 2 },
        () => createElement('div', { 'data-fixed-option': 'true' }, 'Fixed High Priority'),
      )
    })
    // Wait a microtask for SlotCore's batched subscribe notification
    act(() => {
      renderSession('sess-1')
    })
    expect(dom.doc.body.querySelector('[data-fixed-option="true"]')).not.toBeNull()
    expect(dom.doc.body.querySelector('[data-backup-option="true"]')).toBeNull()

    // Fix #15 lifecycle proof:
    // 1. Reopening popover within the SAME session keeps the session store & inject stable (no churn).
    act(() => triggerBtn.click()) // close
    act(() => triggerBtn.click()) // reopen
    expect(storeCreateKeys).toEqual(['sess-1'])
    expect(injectCalls).toHaveLength(1)
    expect(dom.doc.body.querySelector('[data-store-option="true"]')?.getAttribute('data-clicks')).toBe('1')

    // 2. Switching to `sess-2` and returning to `sess-1` discards `sess-1`'s binding immediately
    //    (proving zero unbounded global `Map<sessionId, ...>` retention across sessions!).
    renderSession('sess-2')
    expect(storeCreateKeys).toEqual(['sess-1', 'sess-2'])
    expect(dom.doc.body.querySelector('[data-store-option="true"]')?.getAttribute('data-clicks')).toBe('0')

    renderSession('sess-1')
    expect(storeCreateKeys).toEqual(['sess-1', 'sess-2', 'sess-1'])
    expect(injectCalls).toHaveLength(3)
    expect(dom.doc.body.querySelector('[data-store-option="true"]')?.getAttribute('data-clicks')).toBe('0')
  })

  it('Fix #17: preserves reportFailure as a floating toast after popover closes, clears on successful action, and ignores stale failures from previous sessions', async () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }
    rawCore.register(
      { name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' } } },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      () => null,
    )

    let pendingResolve: ((failure: string | null) => void) | null = null

    rawCore.register(
      { name: MODEL_OPTIONS_SLOT_NAME, id: 'agent-team' },
      (props: ModelMenuOptions) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-model-menu-pane': 'agent-team',
            onClick: () => props.openPane({ key: 'agent-team', title: 'Team' }),
          },
          'Team',
        ),
    )
    rawCore.register(
      {
        name: MODEL_PANE_SLOT_NAME,
        key: 'agent-team',
        inject: () => ({
          selectTeamMode: () =>
            new Promise<string | null>(resolve => {
              pendingResolve = resolve
            }),
        }),
      },
      (props: ModelMenuControls & { selectTeamMode: (enabled: boolean) => Promise<string | null> }) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-async-save': 'true',
            onClick: () => {
              void props.selectTeamMode(true).then(failure => {
                if (failure !== null) props.reportFailure(`Save failed: ${failure}`)
              })
            },
          },
          'Save',
        ),
    )

    const directory = createModelDirectoryFixture()
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const taskProjections = makeMutableProjectionHook({ agentPreset: 'apsis-task' })
    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(
          createElement(ModelSlot, {
            sessionId,
            useProjection: taskProjections.useProjection,
          }),
        )
      })
    }

    renderSession('sess-a')
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!

    // 1. Start async save in detail pane, CLOSE popover BEFORE it fails, then fail!
    act(() => triggerBtn.click())
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())
    act(() => dom.doc.body.querySelector('[data-async-save="true"]')?.click())
    act(() => triggerBtn.click()) // close popover while save is in flight
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).toBeNull()

    await act(async () => {
      pendingResolve?.('network timeout')
      await Promise.resolve()
    })

    // Floating toast MUST appear outside the closed popover!
    const toast = container.querySelector('[data-apsis-model-option-toast="true"]')
    expect(toast?.getAttribute('role')).toBe('alert')
    expect(toast?.textContent).toContain('Save failed: network timeout')

    // 2. Successful model selection clears the failure notice.
    act(() => triggerBtn.click())
    await act(async () => {
      dom.doc.body.querySelector('[data-apsis-model-option="deepseek/deepseek-reasoner"]')?.click()
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')).toBeNull()

    // 3. Stale failure settling AFTER switching to `sess-b` MUST be ignored on `sess-b`!
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())
    act(() => dom.doc.body.querySelector('[data-async-save="true"]')?.click())
    const staleResolver = pendingResolve
    act(() => triggerBtn.click()) // close popover
    renderSession('sess-b')

    await act(async () => {
      staleResolver?.('stale error from sess-a')
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')).toBeNull()
  })

  it('Fix #18: scopes Escape/Tab/Shift+Tab to popover/trigger boundary, respects IME composition, and never hijacks higher modals or outside focus', () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }
    rawCore.register(
      { name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' } } },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      () => null,
    )
    rawCore.register(
      { name: MODEL_OPTIONS_SLOT_NAME, id: 'agent-team' },
      (props: ModelMenuOptions) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-model-menu-pane': 'agent-team',
            onClick: () => props.openPane({ key: 'agent-team', title: 'Team' }),
          },
          'Team',
        ),
    )
    rawCore.register(
      { name: MODEL_PANE_SLOT_NAME, key: 'agent-team' },
      () => createElement('button', { type: 'button', role: 'switch', 'data-pane-switch': 'true' }, 'Toggle'),
    )

    const directory = createModelDirectoryFixture()
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const taskProjections = makeMutableProjectionHook({ agentPreset: 'apsis-task' })
    act(() => {
      root.render(
        createElement(ModelSlot, {
          sessionId: 'sess-kbd',
          useProjection: taskProjections.useProjection,
        }),
      )
    })

    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())

    const paneSwitch = dom.doc.body.querySelector('[data-pane-switch="true"]')!
    paneSwitch.focus()

    // 1. IME composition Escape (`isComposing: true` and `keyCode: 229`) MUST NOT back out or close!
    act(() => {
      paneSwitch.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
      )
      paneSwitch.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }),
      )
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).not.toBeNull()

    // 2. Shift+Tab inside detail pane returns to root pane and focuses [data-model-menu-pane="agent-team"]!
    act(() => {
      paneSwitch.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
      )
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-pane="root"]')).not.toBeNull()
    expect(dom.doc.activeElement).toBe(dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]'))

    // 3. Re-enter detail pane -> Tab (without Shift) closes popover and focuses trigger!
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())
    const paneSwitch2 = dom.doc.body.querySelector('[data-pane-switch="true"]')!
    paneSwitch2.focus()
    act(() => {
      paneSwitch2.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Tab', shiftKey: false, bubbles: true, cancelable: true }),
      )
    })
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).toBeNull()
    expect(dom.doc.activeElement).toBe(triggerBtn)

    // 4. Higher modal dialog (`[role="dialog"][aria-modal="true"]`) receives Escape untouched (zero capture hijack)!
    act(() => triggerBtn.click())
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())

    const modalWrap = dom.doc.createElement('div')
    modalWrap.setAttribute('role', 'presentation')
    const modalDialog = dom.doc.createElement('div')
    modalDialog.setAttribute('role', 'dialog')
    modalDialog.setAttribute('aria-modal', 'true')
    modalDialog.setAttribute('aria-label', 'Rename conversation')
    const modalBtn = dom.doc.createElement('button')
    modalDialog.appendChild(modalBtn)
    modalWrap.appendChild(modalDialog)
    dom.doc.body.appendChild(modalWrap)
    cleanups.push(() => modalWrap.remove())

    let modalReceivedEscape = false
    modalDialog.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        modalReceivedEscape = true
        ev.stopPropagation()
      }
    })

    modalBtn.focus()
    act(() => {
      modalBtn.dispatchEvent(dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(modalReceivedEscape).toBe(true)
    // Detail pane was NOT hijacked/backed out while Escape belonged to the higher modal!
    expect(dom.doc.body.querySelector('[data-apsis-model-detail-pane="agent-team"]')).not.toBeNull()
  })

  it('Fix #19: surgically stamps data-apsis-team-disable-modal ONLY on TeamDisableConfirmation modal, leaves ordinary Modals untouched, and cleans up with zero residue on close & dispose', async () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }
    rawCore.register(
      { name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' } } },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
          [MODEL_PANE_SLOT_NAME]: { kind: 'keyed', scope: 'session' },
        },
      },
      () => null,
    )

    const locale = createFakeLocale('zh')
    const directory = createModelDirectoryFixture()

    // Pre-existing ordinary Modal (e.g. RenameSession) MUST NEVER be stamped!
    const renamePresentation = dom.doc.createElement('div')
    renamePresentation.setAttribute('role', 'presentation')
    const renameDialog = dom.doc.createElement('div')
    renameDialog.setAttribute('role', 'dialog')
    renameDialog.setAttribute('aria-modal', 'true')
    renameDialog.setAttribute('aria-label', '重命名对话')
    renamePresentation.appendChild(renameDialog)
    dom.doc.body.appendChild(renamePresentation)
    cleanups.push(() => renamePresentation.remove())

    let mountedDisablePresentation: ReturnType<typeof dom.doc.createElement> | null = null
    let mountedDisableDialog: ReturnType<typeof dom.doc.createElement> | null = null

    rawCore.register(
      { name: MODEL_OPTIONS_SLOT_NAME, id: 'agent-team', locale: 'agent-team' },
      (props: ModelMenuOptions & { t: (k: string) => string }) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-model-menu-pane': 'agent-team',
            onClick: () => props.openPane({ key: 'agent-team', title: props.t('command.title') }),
          },
          props.t('command.title'),
        ),
    )
    rawCore.register(
      {
        name: MODEL_PANE_SLOT_NAME,
        key: 'agent-team',
        locale: 'agent-team',
        inject: () => ({
          requestDisableConfirmation: () => {
            // Simulate shell.overlay mounting TeamDisableConfirmation's <Modal> asynchronously in microtask
            // right AFTER dismiss() unmounted TeamModePane!
            queueMicrotask(() => {
              const pres = dom.doc.createElement('div')
              pres.setAttribute('role', 'presentation')
              const dialog = dom.doc.createElement('div')
              dialog.setAttribute('role', 'dialog')
              dialog.setAttribute('aria-modal', 'true')
              dialog.setAttribute('aria-label', '确认关闭智能体团队协作？')
              pres.appendChild(dialog)
              dom.doc.body.appendChild(pres)
              mountedDisablePresentation = pres
              mountedDisableDialog = dialog
            })
          },
        }),
      },
      (props: ModelMenuControls & { requestDisableConfirmation: () => void }) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-open-disable-modal': 'true',
            onClick: () => {
              props.dismiss()
              props.requestDisableConfirmation()
            },
          },
          'Disable',
        ),
    )

    const tagger = createTeamDisableModalTagger({
      getDocument: () => dom.doc as unknown as Document,
      mountTimeoutMs: 5_000,
    })
    cleanups.push(() => tagger.dispose())

    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
      getLocale: () => locale,
      teamDisableModalTagger: tagger,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const taskProjections = makeMutableProjectionHook({ agentPreset: 'apsis-task' })
    act(() => {
      root.render(
        createElement(ModelSlot, {
          sessionId: 'sess-modal',
          useProjection: taskProjections.useProjection,
        }),
      )
    })

    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())

    // Click disable -> dismiss() unmounts TeamModePane, then requestDisableConfirmation() mounts Modal
    await act(async () => {
      dom.doc.body.querySelector('[data-open-disable-modal="true"]')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mountedDisableDialog).not.toBeNull()
    expect(mountedDisableDialog!.getAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe('true')
    // Ordinary RenameSession Modal was NEVER touched!
    expect(renameDialog.hasAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe(false)

    // Closing the disable modal removes the attribute AND disconnects the observer immediately!
    mountedDisablePresentation!.remove()
    expect(mountedDisableDialog!.hasAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe(false)
    expect(dom.activeObservers.size).toBe(0)

    // Hot-dispose while modal is open ALSO removes the attribute and disconnects observer with zero residue!
    act(() => triggerBtn.click())
    act(() => dom.doc.body.querySelector('[data-model-menu-pane="agent-team"]')?.click())
    await act(async () => {
      dom.doc.body.querySelector('[data-open-disable-modal="true"]')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mountedDisableDialog!.getAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe('true')
    tagger.dispose()
    expect(mountedDisableDialog!.hasAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe(false)
    expect(dom.activeObservers.size).toBe(0)
    mountedDisablePresentation!.remove()
  })

  it('P2-10: releases old session bindings immediately on A (open/close) -> B (closed, no model.label) -> A (open)', () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }
    rawCore.register(
      { name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' } } },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          // Deliberately NO `model.label` entry registered so switching to B while closed
          // never invokes `getOrCreate()` on B!
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
        },
      },
      () => null,
    )

    const storeCreateKeys: Array<string | undefined> = []
    const injectSessionKeys: unknown[] = []
    const storeHandle: ModelSlotStoreHandleLike = {
      create(scopeKey?: string) {
        storeCreateKeys.push(scopeKey)
        const state = createMutableStore({ count: 0 })
        return {
          getSnapshot: () => state.getSnapshot(),
          subscribe: fn => state.subscribe(fn),
          actions: {
            inc: () => state.set({ count: state.getSnapshot().count + 1 }),
          },
        }
      },
    }

    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'closed-switch-opt',
        store: storeHandle,
        inject: (sessionId: unknown, actions: { inc?: () => void } | undefined) => {
          injectSessionKeys.push(sessionId)
          return { inc: () => actions?.inc?.() }
        },
      },
      (props: { useStore: <S>(sel: (s: { count: number }) => S) => S; inc: () => void }) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-p210-btn': 'true',
            'data-count': String(props.useStore(s => s.count)),
            onClick: () => props.inc(),
          },
          'Inc',
        ),
    )

    const directory = createModelDirectoryFixture()
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(createElement(ModelSlot, { sessionId }))
      })
    }

    // 1. Session A: open menu, mutate store (`count = 1`), close menu.
    renderSession('sess-a')
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())
    expect(storeCreateKeys).toEqual(['sess-a'])
    expect(injectSessionKeys).toEqual(['sess-a'])
    act(() => dom.doc.body.querySelector('[data-p210-btn="true"]')?.click())
    expect(dom.doc.body.querySelector('[data-p210-btn="true"]')?.getAttribute('data-count')).toBe('1')
    act(() => triggerBtn.click()) // close menu

    // 2. Switch to Session B while menu stays CLOSED and no `model.label` exists!
    renderSession('sess-b')
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).toBeNull()

    // 3. Switch back to Session A and open menu -> A's stale binding MUST have been evicted!
    renderSession('sess-a')
    act(() => triggerBtn.click())
    expect(storeCreateKeys).toEqual(['sess-a', 'sess-a'])
    expect(injectSessionKeys).toEqual(['sess-a', 'sess-a'])
    expect(dom.doc.body.querySelector('[data-p210-btn="true"]')?.getAttribute('data-count')).toBe('0')
  })

  it('P2-11: resolves real UiSession SessionReference (main adapter.current + non-main { sessionId, binding }), shares === StoreInstance with host slots, and fails closed without duplicate store when host binding is missing', () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
      specDynamic(key: string): { kind?: string; scope?: string } | undefined
    }
    rawCore.register(
      {
        name: 'root',
        children: {
          'conversation.input.model': { kind: 'single', scope: 'session' },
          'conversation.native.peer': { kind: 'single', scope: 'session' },
        },
      },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
        },
      },
      () => null,
    )

    // Shared StoreHandle mounted on BOTH a native host slot AND our bridged model.options slot.
    let handleCreateCount = 0
    const sharedHandle: ModelSlotStoreHandleLike = {
      create(scopeKey?: string) {
        handleCreateCount += 1
        const store = createMutableStore({ value: `init:${scopeKey ?? 'root'}:${handleCreateCount}` })
        return {
          getSnapshot: () => store.getSnapshot(),
          subscribe: fn => store.subscribe(fn),
          actions: {
            setValue: (next: unknown) => store.set({ value: String(next) }),
          },
        }
      },
    }

    // Faithful `dsh-client-ui-session` controller bindings (`sessions.binding(sessionId) === owner`).
    const ownerBindings = new Map<string, { readonly id: string; readonly session: object }>([
      ['sess-main', { id: 'owner-main', session: {} }],
      ['sess-secondary', { id: 'owner-secondary', session: {} }],
    ])
    const ctxGenerations = new Map<string, { id: number }>([
      ['sess-main', { id: 1 }],
      ['sess-secondary', { id: 1 }],
    ])

    // Simulate live `SlotRegistry` canonical `_stores` + `_host.storeOf` + strict `UiSession` adapter.
    const canonicalStores = new Map<ModelSlotStoreHandleLike, Map<string, ModelSlotStoreInstanceLike>>()
    const bindStoreScopeCalls: Array<{ key: string; ctx: unknown }> = []
    const bindingSourceCalls: unknown[] = []

    const hostRegistry: ModelSlotBridgeRegistryLike = {
      subscribe: (key, fn) => rawCore.subscribe(key, fn),
      getVersion: key => rawCore.getVersion(key),
      entries: key => rawCore.entries(key),
      entriesOfSlot: key => rawCore.entriesOfSlot(key),
      specDynamic: key => rawCore.specDynamic(key),
      _host: {
        scope: scopeName =>
          scopeName === 'session'
            ? {
                // `adapter.current` points ONLY to the active main session (`sess-main`).
                current: {
                  getSnapshot: () => ({
                    key: 'sess-main',
                    ctx: ctxGenerations.get('sess-main'),
                  }),
                  subscribe: () => () => {},
                },
                // Enforces EXACT `dsh-client-ui-session/src/client/index.ts:353-360` SessionReference contract!
                bindingSource: reference => {
                  bindingSourceCalls.push(reference)
                  if (
                    !reference ||
                    typeof reference !== 'object' ||
                    typeof reference.sessionId !== 'string'
                  ) {
                    throw new Error('ui-session: bare string SessionReference is invalid')
                  }
                  const expectedOwner = ownerBindings.get(reference.sessionId)
                  if (expectedOwner === undefined || expectedOwner !== reference.binding) {
                    throw new Error('ui-session: Session reference is not active in this Controller')
                  }
                  return {
                    getSnapshot: () => ({
                      key: reference.sessionId,
                      ctx: ctxGenerations.get(reference.sessionId),
                    }),
                    subscribe: () => () => {},
                  }
                },
              }
            : undefined,
        storeOf: (entry, scopeBinding) => {
          const handle = entry.store as ModelSlotStoreHandleLike | undefined
          if (!handle || typeof handle === 'function') return undefined
          const binding = scopeBinding as { readonly key?: string; readonly ctx?: unknown } | undefined
          if (!binding?.key || !binding.ctx) {
            throw new Error('session store resolution requires live ScopedStandardSourceBinding')
          }
          bindStoreScopeCalls.push({ key: binding.key, ctx: binding.ctx })
          let bySession = canonicalStores.get(handle)
          if (!bySession) {
            bySession = new Map()
            canonicalStores.set(handle, bySession)
          }
          let instance = bySession.get(binding.key)
          if (!instance) {
            instance = handle.create(binding.key)
            bySession.set(binding.key, instance)
          }
          return instance
        },
      },
    }

    // Register shared handle on BOTH native peer slot and bridged model.options slot!
    rawCore.register({ name: 'conversation.native.peer', store: sharedHandle }, () => null)
    let bridgedActionsRef: unknown = null
    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'shared-store-opt',
        store: sharedHandle,
        inject: (_sessionId: unknown, actions: unknown) => {
          bridgedActionsRef = actions
          return {}
        },
      },
      (props: {
        useStore: <S>(sel: (s: { value: string }) => S) => S
        actions: { setValue: (v: string) => void }
      }) =>
        createElement(
          'button',
          {
            type: 'button',
            'data-shared-store-btn': 'true',
            'data-shared-val': props.useStore(s => s.value),
            onClick: () => props.actions.setValue('updated-from-bridge'),
          },
          props.useStore(s => s.value),
        ),
    )

    const nativeEntry = rawCore.entries('conversation.native.peer')[0]!
    const mainNativeBinding = hostRegistry._host!.scope!('session')!.current!.getSnapshot()
    const mainNativeStore = hostRegistry._host!.storeOf!(nativeEntry, mainNativeBinding)!
    const secondaryNativeBinding = hostRegistry
      ._host!.scope!('session')!
      .bindingSource!({
        sessionId: 'sess-secondary',
        binding: ownerBindings.get('sess-secondary'),
      })
      .getSnapshot()
    const secondaryNativeStore = hostRegistry._host!.storeOf!(nativeEntry, secondaryNativeBinding)!
    expect(handleCreateCount).toBe(2)

    const caughtHostErrors: Array<{ slotKey: string; entryId: string; error: unknown }> = []
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    cleanups.push(() => consoleErrSpy.mockRestore())

    const directory = createModelDirectoryFixture()
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: hostRegistry,
      getSessionBinding: sessionId => ownerBindings.get(sessionId),
      onBridgedEntryError: (slotKey, entryId, error) => {
        caughtHostErrors.push({ slotKey, entryId, error })
      },
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(createElement(ModelSlot, { sessionId }))
      })
    }

    // (a) Main session resolves via `adapter.current` and shares === StoreInstance with native host slot!
    renderSession('sess-main')
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())

    expect(handleCreateCount).toBe(2)
    expect(bridgedActionsRef).toBe(mainNativeStore.actions)
    act(() => dom.doc.body.querySelector('[data-shared-store-btn="true"]')?.click())
    expect((mainNativeStore.getSnapshot() as { value: string }).value).toBe('updated-from-bridge')

    // (b) Non-main session resolves via `adapter.bindingSource({ sessionId, binding: owner })`
    //     and shares === StoreInstance with native host slot!
    bindingSourceCalls.length = 0
    renderSession('sess-secondary')
    expect(handleCreateCount).toBe(2)
    expect(bindingSourceCalls).toEqual([
      { sessionId: 'sess-secondary', binding: ownerBindings.get('sess-secondary') },
    ])
    expect(bridgedActionsRef).toBe(secondaryNativeStore.actions)
    expect(dom.doc.body.querySelector('[data-shared-store-btn="true"]')?.getAttribute('data-shared-val')).toBe(
      'init:sess-secondary:2',
    )

    // Simulate host `releaseStoreScope` replacing the canonical instance on a new ctx generation
    // for the SAME mounted component (also verifies P2-15 source replacement reactivity!).
    ctxGenerations.set('sess-secondary', { id: 2 })
    canonicalStores.get(sharedHandle)!.delete('sess-secondary')
    const secondaryNativeGen2 = hostRegistry._host!.storeOf!(
      nativeEntry,
      hostRegistry
        ._host!.scope!('session')!
        .bindingSource!({
          sessionId: 'sess-secondary',
          binding: ownerBindings.get('sess-secondary'),
        })
        .getSnapshot(),
    )!
    expect(secondaryNativeGen2).not.toBe(secondaryNativeStore)
    expect(handleCreateCount).toBe(3)

    renderSession('sess-secondary')
    expect(bridgedActionsRef).toBe(secondaryNativeGen2.actions)
    expect(dom.doc.body.querySelector('[data-shared-store-btn="true"]')?.getAttribute('data-shared-val')).toBe(
      'init:sess-secondary:3',
    )

    // (c) Fail-closed invariant: missing binding on a real host SlotRegistry MUST NOT silently
    //     mint a duplicate local `handle.create()` store! It errors into the entry ErrorBoundary.
    const countBeforeMissing = handleCreateCount
    renderSession('sess-unbound')
    expect(handleCreateCount).toBe(countBeforeMissing)
    expect(dom.doc.body.querySelector('[data-shared-store-btn="true"]')).toBeNull()
    expect(
      caughtHostErrors.some(
        item => item.slotKey === MODEL_OPTIONS_SLOT_NAME && item.entryId === 'shared-store-opt',
      ),
    ).toBe(true)
  })

  it('P2-12: wraps locked 0.2.2-rc.3 model.options agent-team selectTeamMode & requestDisableConfirmation (failure retry clear, modal tagging, and restricted-preset guard)', async () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }
    rawCore.register(
      { name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' } } },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          // Exact locked 0.2.2-rc.3 registration: ONLY `model.options` (NO `model.pane`)!
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
        },
      },
      () => null,
    )

    const locale = createFakeLocale('zh')
    const directory = createModelDirectoryFixture()
    const projections = makeMutableProjectionHook({
      agentPreset: 'apsis-task',
      agentTeam: { enabled: false, tasks: [] },
      modelSelection: { lastUsed: null },
    })

    const remoteCalls: Array<{ sessionId: string; enabled: boolean }> = []
    let nextFailure: string | null = 'temporary writer lock'
    let capturedSelectTeamMode: ((enabled: boolean) => Promise<string | null>) | null = null
    let mountedDisableModal: ReturnType<typeof dom.doc.createElement> | null = null
    let mountedDisablePres: ReturnType<typeof dom.doc.createElement> | null = null

    // Ordinary RenameSession modal present in body to verify zero collateral tagging!
    const renamePres = dom.doc.createElement('div')
    renamePres.setAttribute('role', 'presentation')
    const renameDlg = dom.doc.createElement('div')
    renameDlg.setAttribute('role', 'dialog')
    renameDlg.setAttribute('aria-modal', 'true')
    renameDlg.setAttribute('aria-label', '重命名对话')
    renamePres.appendChild(renameDlg)
    dom.doc.body.appendChild(renamePres)
    cleanups.push(() => renamePres.remove())

    // Faithful locked 0.2.2-rc.3 `TeamModeToggle` directly inside `conversation.input.model.options`!
    const Locked022TeamModeToggle = (
      props: ModelMenuOptions & {
        useProjection: (key: string) => unknown
        selectTeamMode: (enabled: boolean) => Promise<string | null>
        requestDisableConfirmation: () => void
        t: (key: string, params?: Record<string, unknown>) => string
      },
    ) => {
      capturedSelectTeamMode = props.selectTeamMode
      const mode = props.useProjection('agentTeam') as { enabled: boolean } | undefined
      const modelSel = props.useProjection('modelSelection') as { lastUsed: unknown } | undefined
      if (!mode) return null
      return createElement(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': String(mode.enabled),
          'data-rc3-team-switch': 'true',
          onClick: () => {
            const nextEnabled = !mode.enabled
            if (!nextEnabled && modelSel && modelSel.lastUsed !== null) {
              props.dismiss()
              props.requestDisableConfirmation()
              return
            }
            void props.selectTeamMode(nextEnabled).then(failure => {
              if (failure !== null) {
                props.reportFailure(props.t('mode.failed', { message: failure }))
              } else {
                projections.patch('agentTeam', { enabled: nextEnabled, tasks: [] })
              }
            })
          },
        },
        props.t('mode.label'),
      )
    }

    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'agent-team',
        locale: 'agent-team',
        inject: (sessionId: string) => ({
          selectTeamMode: async (enabled: boolean) => {
            remoteCalls.push({ sessionId, enabled })
            return nextFailure
          },
          requestDisableConfirmation: () => {
            queueMicrotask(() => {
              const pres = dom.doc.createElement('div')
              pres.setAttribute('role', 'presentation')
              const dlg = dom.doc.createElement('div')
              dlg.setAttribute('role', 'dialog')
              dlg.setAttribute('aria-modal', 'true')
              dlg.setAttribute('aria-label', '确认关闭智能体团队协作？')
              pres.appendChild(dlg)
              dom.doc.body.appendChild(pres)
              mountedDisablePres = pres
              mountedDisableModal = dlg
            })
          },
        }),
      },
      Locked022TeamModeToggle,
    )

    const tagger = createTeamDisableModalTagger({
      getDocument: () => dom.doc as unknown as Document,
      mountTimeoutMs: 5_000,
    })
    cleanups.push(() => tagger.dispose())

    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
      slots: rawCore,
      getLocale: () => locale,
      teamDisableModalTagger: tagger,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(
          createElement(ModelSlot, {
            sessionId,
            useProjection: projections.useProjection,
          }),
        )
      })
    }

    renderSession('sess-rc3')
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())

    // 1. Failed toggle in model.options reports failure; successful retry clears it!
    await act(async () => {
      dom.doc.body.querySelector('[data-rc3-team-switch="true"]')?.click()
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')?.textContent).toContain(
      'temporary writer lock',
    )

    nextFailure = null
    await act(async () => {
      dom.doc.body.querySelector('[data-rc3-team-switch="true"]')?.click()
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')).toBeNull()
    expect(dom.doc.body.querySelector('[data-rc3-team-switch="true"]')?.getAttribute('aria-checked')).toBe('true')

    // 2. Disabling with `lastUsed !== null` from model.options arms teamDisableModalTagger!
    act(() => {
      projections.patch('modelSelection', { lastUsed: { provider: 'deepseek', model: 'deepseek-reasoner' } })
    })
    await act(async () => {
      dom.doc.body.querySelector('[data-rc3-team-switch="true"]')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mountedDisableModal).not.toBeNull()
    expect(mountedDisableModal!.getAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe('true')
    expect(renameDlg.hasAttribute(TEAM_DISABLE_MODAL_ATTR)).toBe(false)
    mountedDisablePres!.remove()
    expect(dom.activeObservers.size).toBe(0)

    // 3. On restricted preset (`standard`) with legacy `agentTeam.enabled=true`:
    //    `selectTeamMode(true)` is blocked while `selectTeamMode(false)` succeeds!
    remoteCalls.length = 0
    act(() => {
      projections.patch('agentPreset', 'standard')
      projections.patch('agentTeam', { enabled: true, tasks: [] })
      projections.patch('modelSelection', { lastUsed: null })
    })
    renderSession('sess-std')
    act(() => triggerBtn.click())
    expect(dom.doc.body.querySelector('[data-rc3-team-switch="true"]')).not.toBeNull()

    await act(async () => {
      const blocked = await capturedSelectTeamMode!(true)
      expect(blocked).toBeNull()
    })
    expect(remoteCalls).toEqual([])

    await act(async () => {
      dom.doc.body.querySelector('[data-rc3-team-switch="true"]')?.click()
      await Promise.resolve()
    })
    expect(remoteCalls).toEqual([{ sessionId: 'sess-std', enabled: false }])
    // After turning OFF on restricted preset, option disappears!
    expect(dom.doc.body.querySelector('[data-rc3-team-switch="true"]')).toBeNull()
  })

  it('P2-13: scopes success-clears-failure strictly to originating sessionId and baseline failure seq', async () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const core = new SlotCore()
    const rawCore = core as unknown as {
      register(options: Record<string, unknown>, component: unknown): () => void
      subscribe(key: string, fn: () => void): () => void
      getVersion(key: string): number
      entries(key: string): readonly ModelSlotStoredEntryLike[]
      entriesOfSlot(key: string): readonly ModelSlotStoredEntryLike[]
    }
    rawCore.register(
      { name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' } } },
      () => null,
    )
    rawCore.register(
      {
        name: 'conversation.input.model',
        priority: 0,
        children: {
          [MODEL_OPTIONS_SLOT_NAME]: { kind: 'list', scope: 'session' },
        },
      },
      () => null,
    )

    const selectResolvers: Array<(val: { ok: boolean }) => void> = []
    const baseDir = createModelDirectoryFixture()
    const deferredDirectory: PrismModelDirectoryLike = {
      store: baseDir.store,
      load: baseDir.load,
      select: () =>
        new Promise(resolve => {
          selectResolvers.push(resolve)
        }),
    }

    const teamResolvers: Array<(failure: string | null) => void> = []
    let latestReportFailure: ((msg: string) => void) | null = null

    rawCore.register(
      {
        name: MODEL_OPTIONS_SLOT_NAME,
        id: 'agent-team',
        inject: () => ({
          selectTeamMode: () =>
            new Promise<string | null>(resolve => {
              teamResolvers.push(resolve)
            }),
        }),
      },
      (props: ModelMenuOptions & { selectTeamMode: (enabled: boolean) => Promise<string | null> }) => {
        latestReportFailure = props.reportFailure
        return createElement(
          'button',
          {
            type: 'button',
            'data-p213-team-btn': 'true',
            onClick: () => {
              void props.selectTeamMode(true).then(failure => {
                if (failure !== null) props.reportFailure(failure)
              })
            },
          },
          'Team',
        )
      },
    )

    const projections = makeMutableProjectionHook({ agentPreset: 'apsis-task' })
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => deferredDirectory,
      slots: rawCore,
    })

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const renderSession = (sessionId: string) => {
      act(() => {
        root.render(
          createElement(ModelSlot, {
            sessionId,
            useProjection: projections.useProjection,
          }),
        )
      })
    }

    // 1. Session A starts async model selection -> switch to Session B -> B reports error -> A resolves -> B's error MUST remain!
    renderSession('sess-a')
    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())
    act(() => dom.doc.body.querySelector('[data-apsis-model-option="deepseek/deepseek-reasoner"]')?.click())
    expect(selectResolvers).toHaveLength(1)

    renderSession('sess-b')
    act(() => {
      latestReportFailure?.('Error on session B')
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')?.textContent).toContain(
      'Error on session B',
    )

    await act(async () => {
      selectResolvers[0]!({ ok: true })
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')?.textContent).toContain(
      'Error on session B',
    )

    // 2. Same-session seq guard: Action 1 starts (baselineSeq = 1), Action 2 fails (seq = 2),
    //    then Action 1 succeeds -> MUST NOT clear newer seq=2 error!
    act(() => dom.doc.body.querySelector('[data-p213-team-btn="true"]')?.click())
    expect(teamResolvers).toHaveLength(1)
    act(() => {
      latestReportFailure?.('Newer seq error on B')
    })
    await act(async () => {
      teamResolvers[0]!(null)
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')?.textContent).toContain(
      'Newer seq error on B',
    )

    // 3. Action 3 started AFTER seq=2 succeeds -> clears seq=2 error cleanly!
    act(() => dom.doc.body.querySelector('[data-p213-team-btn="true"]')?.click())
    await act(async () => {
      teamResolvers[1]!(null)
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-model-option-error="true"]')).toBeNull()
  })

  it('P2-14: external input Escape does NOT close model menu or steal focus away from the external input', () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    const directory = createModelDirectoryFixture()
    const ModelSlot = createApsisModelEffortSlot({
      resolveT: () => tZh,
      getModelDirectory: () => directory,
    })

    const container = dom.doc.createElement('div')
    const externalInput = dom.doc.createElement('input')
    externalInput.setAttribute('data-external-input', 'true')
    dom.doc.body.appendChild(externalInput)
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
      externalInput.remove()
    })

    act(() => {
      root.render(createElement(ModelSlot, { sessionId: 'sess-ext-esc' }))
    })

    const triggerBtn = container.querySelector('[data-apsis-model-picker="true"]')!
    act(() => triggerBtn.click())
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).not.toBeNull()

    // Focus external <input> and dispatch bubbling Escape -> menu stays open AND focus stays on external <input>!
    externalInput.focus()
    expect(dom.doc.activeElement).toBe(externalInput)
    act(() => {
      externalInput.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).not.toBeNull()
    expect(dom.doc.activeElement).toBe(externalInput)

    // Focusing back inside the model menu and pressing Escape closes cleanly and restores focus to trigger!
    const searchInput = dom.doc.body.querySelector('[data-apsis-model-search="true"]')!
    searchInput.focus()
    act(() => {
      searchInput.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(dom.doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')).toBeNull()
    expect(dom.doc.activeElement).toBe(triggerBtn)
  })

  it('P2-15: bindBridgedObservableHook & bindBridgedKeyedObservableHook include source in getSelectedSnapshot deps when switching keys or replacing sources on the same mounted component', () => {
    const dom = createTestDom()
    cleanups.push(dom.cleanup)

    // (a) Single mounted component switching `useItem('A')` -> `useItem('B')` with default selector
    const storeA = createMutableStore('A1')
    const storeB = createMutableStore('B1')
    const useItem = bindBridgedKeyedObservableHook(key =>
      key === 'A' ? storeA : key === 'B' ? storeB : undefined,
    )

    function KeyedReader({ itemKey }: { readonly itemKey: string }) {
      const value = useItem(itemKey)
      return createElement('div', { 'data-keyed-val': String(value) }, String(value))
    }

    // (b) Single mounted component whose `useStore` hook swaps to a new observable source
    const source1 = createMutableStore('S1')
    const source2 = createMutableStore('S2')
    const useSource1 = bindBridgedObservableHook(source1)
    const useSource2 = bindBridgedObservableHook(source2)

    function StoreReader({
      useBound,
    }: {
      readonly useBound: ReturnType<typeof bindBridgedObservableHook<string>>
    }) {
      const value = useBound()
      return createElement('div', { 'data-store-val': value }, value)
    }

    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    // Part (a): Keyed switch A -> B -> mutate B to B2!
    act(() => {
      root.render(createElement(KeyedReader, { itemKey: 'A' }))
    })
    expect(container.querySelector('[data-keyed-val]')?.textContent).toBe('A1')

    act(() => {
      root.render(createElement(KeyedReader, { itemKey: 'B' }))
    })
    expect(container.querySelector('[data-keyed-val]')?.textContent).toBe('B1')

    act(() => {
      storeB.set('B2')
    })
    expect(container.querySelector('[data-keyed-val]')?.textContent).toBe('B2')

    // Part (b): Same mounted component replaces underlying observable source1 -> source2 -> mutate source2!
    act(() => {
      root.render(createElement(StoreReader, { useBound: useSource1 }))
    })
    expect(container.querySelector('[data-store-val]')?.textContent).toBe('S1')

    act(() => {
      root.render(createElement(StoreReader, { useBound: useSource2 }))
    })
    expect(container.querySelector('[data-store-val]')?.textContent).toBe('S2')

    act(() => {
      source2.set('S2-updated')
    })
    expect(container.querySelector('[data-store-val]')?.textContent).toBe('S2-updated')
  })
})
