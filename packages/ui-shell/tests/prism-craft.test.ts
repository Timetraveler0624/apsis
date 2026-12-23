import { act, createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createApsisStoreHooks,
  type ApsisAgentProfileClientLike,
  type ApsisAgentProfileSnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import { APSIS_SHELL_LOCALE_NS, createShellTranslator } from '../src/client/i18n.js'
import {
  AMBIENT_AURA_DONE_FADE_MS,
  ApsisAmbientAura,
  ApsisContextVial,
  ApsisEdgeOutline,
  ApsisModelEffortPicker,
  ApsisPermissionShield,
  ApsisRegenerateAction,
  attachLongCodeFoldManager,
  BATCH2_PRISM_SLOT_NAMES,
  buildContextSpliceSegments,
  buildModelEffortStorageKey,
  computeContextOccupancy,
  computeFoldScrollTopCompensation,
  countCodeBlockLines,
  createApsisContextVialSlot,
  createApsisModelEffortSlot,
  createApsisPermissionShieldSlot,
  createApsisRegenerateActionSlot,
  createHostPermissionCatalogController,
  createInkFadeController,
  DEFAULT_PERMISSION_PRESETS,
  fuzzyMatchModelQuery,
  hasToolStepsInLastTurn,
  HYSTERESIS_BACKWARD_THRESHOLD,
  HYSTERESIS_FORWARD_THRESHOLD,
  INK_FADE_HIGHLIGHT_NAMES,
  isHighTrustPermissionPreset,
  isMessageInLastTurn,
  isRegenerateToolTurnForbiddenError,
  isWorkspaceWriteCautionPreset,
  LONG_CODE_FOLD_MIN_LINES,
  MIN_EDGE_OUTLINE_TURNS,
  MODEL_EFFORT_STORAGE_KEY,
  normalizeTurnVersionsPayload,
  ratioForHysteresisIndex,
  readRememberedModelEffort,
  REGENERATE_TOOL_TURN_FORBIDDEN_CODE,
  registerBatch2PrismSlots,
  resolveContextVialLevel,
  resolveEffectiveModelEffort,
  resolveSupersededTurnNumbers,
  runHostSessionCommand,
  shouldHandleEdgeOutlineShortcut,
  SONAR_PULSE_DURATION_MS,
  stepHysteresisIndex,
  SUPERSEDED_TURN_DOM_ATTR,
  TURN_VERSIONS_PROJECTION_KEY,
  writeRememberedModelEffort,
  type HighlightRegistryLike,
  type HighlightSetLike,
  type MinimalModelEffortStorage,
  type PrismModelDirectoryLike,
  type PrismModelDirectoryStateLike,
  type PrismModelProviderGroupLike,
} from '../src/client/prism/index.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createStaticStore<T>(value: T): HostObservable<T> {
  return {
    getSnapshot: () => value,
    subscribe: () => () => {},
  }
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
      for (const fn of [...listeners]) fn()
    },
  }
}

function createMemoryStorage(): MinimalModelEffortStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, String(value))
    },
  }
}

function makeSelectorHook<T>(value: T) {
  const subscribe = () => () => {}
  const getSnapshot = () => value
  return function useMockStore<R>(selector: (snap: T) => R): R {
    const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    return selector(snap)
  }
}

function makeProjectionHook(values: Record<string, unknown>) {
  const subscribe = () => () => {}
  const getSnapshot = () => values
  return function useMockProjection<R = unknown>(key: string, selector?: (val: unknown) => R): R {
    const map = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    const raw = map[key]
    return (selector ? selector(raw) : raw) as R
  }
}

function makeMutableProjectionHook(initial: Record<string, unknown>) {
  const store = createMutableStore<Record<string, unknown>>(initial)
  function useMockProjection<R = unknown>(key: string, selector?: (val: unknown) => R): R {
    const map = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    const raw = map[key]
    return (selector ? selector(raw) : raw) as R
  }
  return {
    useProjection: useMockProjection,
    set(next: Record<string, unknown>) {
      store.set(next)
    },
    patch(key: string, value: unknown) {
      store.set({ ...store.getSnapshot(), [key]: value })
    },
  }
}

// ---------------------------------------------------------------------------
// Lightweight pure-Node React 19 DOM harness (zero external jsdom dependency)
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
    altKey: boolean
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
    isComposing: boolean
    keyCode: number
    button: number
    pointerId: number
    pointerType: string
    clientX: number
    clientY: number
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
      altKey: init.altKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      isComposing: init.isComposing ?? false,
      keyCode: init.keyCode ?? 0,
      button: init.button ?? 0,
      pointerId: init.pointerId ?? 1,
      pointerType: init.pointerType ?? 'mouse',
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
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
    get isConnected(): boolean {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur.nodeType === 9) return true
        cur = cur.parentNode
      }
      return false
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
        const textNode = this.ownerDocument.createTextNode(String(val))
        this.appendChild(textNode)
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
      return child
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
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
      if (remaining.startsWith('.')) {
        const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(remaining)
        if (!clsMatch) return false
        if (!el.classList.contains(clsMatch[1]!)) return false
        remaining = remaining.slice(clsMatch[0].length)
        continue
      }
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
      if (remaining.startsWith(':not(')) {
        let depth = 0
        let endIdx = -1
        for (let i = 4; i < remaining.length; i += 1) {
          if (remaining[i] === '(') depth += 1
          else if (remaining[i] === ')') {
            depth -= 1
            if (depth === 0) {
              endIdx = i
              break
            }
          }
        }
        if (endIdx === -1) return false
        const inner = remaining.slice(5, endIdx)
        if (matchesSimpleSelector(el, inner)) return false
        remaining = remaining.slice(endIdx + 1)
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

  function matchesSelectorList(el: FakeElement, selectorList: string): boolean {
    return selectorList
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .some(sel => matchesComplexSelector(el, sel))
  }

  function collectMatching(root: FakeNode, selector: string, out: FakeElement[]): void {
    for (const child of root.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelectorList(child, selector)) out.push(child)
        collectMatching(child, selector, out)
      }
    }
  }

  class FakeElement extends FakeNode {
    tagName: string
    nodeName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    attributes = new Map<string, string>()
    style: Record<string, unknown> & {
      setProperty: (prop: string, val: string) => void
      removeProperty: (prop: string) => void
      getPropertyValue: (prop: string) => string
    }
    rectLeft = 0
    rectTop = 0
    rectWidth = 200
    rectHeight = 32
    scrollTop = 0
    scrollHeight = 0
    clientHeight = 0
    offsetWidth = 240
    offsetHeight = 180
    scrolledIntoViewCount = 0
    lastScrollIntoViewOptions: unknown = null
    private _value = ''
    private _classes = new Set<string>()
    private ieListeners = new Map<string, Set<(e: FakeEvent & { propertyName?: string }) => void>>()

    classList: {
      add: (...cls: string[]) => void
      remove: (...cls: string[]) => void
      contains: (cls: string) => boolean
    }

    constructor(tag: string, doc: FakeDocument) {
      super(1, doc)
      this.tagName = tag.toUpperCase()
      this.nodeName = this.tagName
      const props = new Map<string, string>()
      this.style = {
        setProperty(prop: string, val: string) {
          props.set(prop, String(val))
        },
        removeProperty(prop: string) {
          props.delete(prop)
        },
        getPropertyValue(prop: string) {
          return props.get(prop) ?? ''
        },
      }
      this.classList = {
        add: (...names: string[]) => {
          for (const n of names) {
            if (n) this._classes.add(n)
          }
          this.attributes.set('class', [...this._classes].join(' '))
        },
        remove: (...names: string[]) => {
          for (const n of names) this._classes.delete(n)
          if (this._classes.size === 0) this.attributes.delete('class')
          else this.attributes.set('class', [...this._classes].join(' '))
        },
        contains: (name: string) => this._classes.has(name),
      }
    }

    get className(): string {
      return [...this._classes].join(' ')
    }
    set className(val: string) {
      this._classes.clear()
      for (const token of String(val ?? '').split(/\s+/)) {
        if (token) this._classes.add(token)
      }
      if (this._classes.size === 0) this.attributes.delete('class')
      else this.attributes.set('class', [...this._classes].join(' '))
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
    get type(): string {
      return this.attributes.get('type') ?? ''
    }
    set type(val: string) {
      this.attributes.set('type', String(val))
    }
    setAttribute(name: string, value: string) {
      if (name === 'class') {
        this.className = value
        return
      }
      this.attributes.set(name, String(value))
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    removeAttribute(name: string) {
      if (name === 'class') this._classes.clear()
      this.attributes.delete(name)
    }
    matches(selector: string): boolean {
      return matchesSelectorList(this, selector)
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (matchesSelectorList(cur, selector)) return cur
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
    blur() {
      if (this.ownerDocument?.activeElement === this) {
        this.ownerDocument.activeElement = null
      }
      this.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('blur', { bubbles: false }))
    }
    scrollIntoView(options?: unknown) {
      this.scrolledIntoViewCount += 1
      this.lastScrollIntoViewOptions = options ?? null
    }
    setPointerCapture() {}
    releasePointerCapture() {}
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
        srcElement: this,
      })
      for (const fn of [...set]) fn(evt)
    }
    getBoundingClientRect() {
      return {
        left: this.rectLeft,
        top: this.rectTop,
        width: this.rectWidth,
        height: this.rectHeight,
        right: this.rectLeft + this.rectWidth,
        bottom: this.rectTop + this.rectHeight,
      }
    }
  }

  class FakeDocument extends FakeNode {
    defaultView: Record<string, unknown> & {
      addEventListener: (type: string, fn: (event: FakeEvent) => void) => void
      removeEventListener: (type: string, fn: (event: FakeEvent) => void) => void
      dispatchEvent: (event: FakeEvent) => void
    }
    documentElement: FakeElement
    body: FakeElement
    head: FakeElement
    activeElement: FakeElement | null = null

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
        dispatchEvent(event: FakeEvent) {
          for (const fn of [...(winListeners.get(event.type) ?? [])]) {
            fn(event)
          }
        },
        getComputedStyle: () => ({
          overflowY: 'visible',
          color: '',
          boxShadow: 'none',
          getPropertyValue: () => '',
        }),
        matchMedia: () => ({
          matches: false,
          media: '',
          addEventListener() {},
          removeEventListener() {},
        }),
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
    createRange() {
      let startContainer: FakeNode | null = null
      let endContainer: FakeNode | null = null
      let startOffset = 0
      let endOffset = 0
      return {
        get startContainer() {
          return startContainer
        },
        get endContainer() {
          return endContainer
        },
        get startOffset() {
          return startOffset
        },
        get endOffset() {
          return endOffset
        },
        setStart(node: FakeNode, offset: number) {
          startContainer = node
          startOffset = offset
        },
        setEnd(node: FakeNode, offset: number) {
          endContainer = node
          endOffset = offset
        },
      } as unknown as Range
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
    getElementById(id: string): FakeElement | null {
      return this.querySelector(`[id="${id}"]`)
    }
  }

  const doc = new FakeDocument()
  return { doc, win: doc.defaultView, FakeElement, createFakeEvent }
}

function withTestDom<T>(fn: (ctx: ReturnType<typeof createTestDom>) => T): T {
  const dom = createTestDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT

  g.window = dom.win
  g.document = dom.doc
  g.IS_REACT_ACT_ENVIRONMENT = true

  const restore = () => {
    if (prevWindow === undefined) delete g.window
    else g.window = prevWindow
    if (prevDocument === undefined) delete g.document
    else g.document = prevDocument
    if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
    else g.IS_REACT_ACT_ENVIRONMENT = prevAct
  }

  try {
    const result = fn(dom)
    if (result && typeof (result as Promise<unknown>).finally === 'function') {
      return (result as Promise<unknown>).finally(restore) as T
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// 1. Mini Crystal-Glass Context Vial (`ApsisContextVial`)
// ---------------------------------------------------------------------------

describe('1. ApsisContextVial: 3-tier liquid palette, idle 0fps, [H20] hover highlight & /compact', () => {
  it('classifies <75% normal, 75-89% warn, >=90% danger and computes [H20] splice order segments', () => {
    expect(resolveContextVialLevel(0)).toBe('normal')
    expect(resolveContextVialLevel(74)).toBe('normal')
    expect(resolveContextVialLevel(75)).toBe('warn')
    expect(resolveContextVialLevel(89)).toBe('warn')
    expect(resolveContextVialLevel(90)).toBe('danger')
    expect(resolveContextVialLevel(100)).toBe('danger')

    expect(computeContextOccupancy(undefined)).toBeNull()
    expect(computeContextOccupancy({ projectedTokens: 1000, contextWindow: 0 })).toBeNull()

    const occ = computeContextOccupancy({ projectedTokens: 48_000, contextWindow: 200_000 })
    expect(occ).toEqual({
      percent: 24,
      usedTokens: 48_000,
      contextWindow: 200_000,
      level: 'normal',
    })

    const segs = buildContextSpliceSegments(occ!, {
      systemTokens: 12_000,
      toolsTokens: 12_000,
      messageTokens: 24_000,
    })
    expect(segs.map(s => s.key)).toEqual(['system', 'tools', 'messages'])
    expect(segs.map(s => s.shareOfUsedPercent)).toEqual([25, 25, 50])
    expect(segs.map(s => s.barWidthPercent)).toEqual([6, 6, 12])
  })

  it('enforces idle 0fps (no bubbles when idle or reducedMotion) and animates bubbles only when streaming', () => {
    const idleHtml = renderToStaticMarkup(
      createElement(ApsisContextVial, {
        pressure: { projectedTokens: 48_000, contextWindow: 200_000 },
        streaming: false,
        reducedMotion: false,
        t: tZh,
      }),
    )
    expect(idleHtml).toContain('data-apsis-context-vial="true"')
    expect(idleHtml).toContain('data-level="normal"')
    expect(idleHtml).toContain('data-bubbling="false"')
    expect(idleHtml).toContain('24%')
    expect(idleHtml).not.toContain('data-apsis-vial-bubbles')

    const streamingHtml = renderToStaticMarkup(
      createElement(ApsisContextVial, {
        pressure: { projectedTokens: 160_000, contextWindow: 200_000 },
        streaming: true,
        reducedMotion: false,
        t: tEn,
      }),
    )
    expect(streamingHtml).toContain('data-level="warn"')
    expect(streamingHtml).toContain('data-bubbling="true"')
    expect(streamingHtml).toContain('data-apsis-vial-bubbles="true"')
    expect(streamingHtml).toContain('80%')

    const reducedHtml = renderToStaticMarkup(
      createElement(ApsisContextVial, {
        pressure: { projectedTokens: 190_000, contextWindow: 200_000 },
        streaming: true,
        reducedMotion: true,
        t: tZh,
      }),
    )
    expect(reducedHtml).toContain('data-level="danger"')
    expect(reducedHtml).toContain('data-bubbling="false"')
    expect(reducedHtml).not.toContain('data-apsis-vial-bubbles')
  })

  it('opens [H20] breakdown popover, highlights hovered slice while dimming others, and runs /compact with loading state', async () => {
    await withTestDom(async ({ doc }) => {
      let resolveCompact!: () => void
      const runCommand = vi.fn(
        () =>
          new Promise<void>(resolve => {
            resolveCompact = resolve
          }),
      )
      const VialSlot = createApsisContextVialSlot({
        resolveT: () => tZh,
        runCommand,
      })

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const useSession = makeSelectorHook({ running: false, blank: false })
      const useProjection = makeProjectionHook({
        contextPressure: { projectedTokens: 100_000, contextWindow: 200_000 },
        contextBreakdown: { systemTokens: 20_000, toolsTokens: 30_000, messageTokens: 50_000 },
      })

      act(() => {
        root.render(
          createElement(VialSlot, {
            sessionId: 's_vial_1',
            useSession,
            useProjection,
          }),
        )
      })

      const trigger = container.querySelector('[data-apsis-context-vial="true"]')
      expect(trigger).not.toBeNull()
      expect(trigger!.textContent).toContain('50%')

      act(() => {
        trigger!.click()
      })

      const popover = doc.body.querySelector('[data-apsis-prism-popover="context-vial"]')
      expect(popover).not.toBeNull()

      const rows = popover!.querySelectorAll('[data-apsis-vial-row]')
      expect(rows.map(r => r.getAttribute('data-apsis-vial-row'))).toEqual([
        'system',
        'tools',
        'messages',
      ])
      expect(popover!.querySelector('[data-apsis-vial-window="true"]')?.textContent).toContain(
        tZh('chat.context.window'),
      )

      // Focus the 'tools' row -> top splice bar highlights 'tools' and dims 'system' & 'messages'
      const toolsRow = popover!.querySelector('[data-apsis-vial-row="tools"]')
      expect(toolsRow).not.toBeNull()
      act(() => {
        toolsRow!.focus()
      })

      const bar = popover!.querySelector('[data-apsis-vial-bar="true"]')!
      expect(bar.querySelector('[data-slice="tools"]')?.getAttribute('data-highlighted')).toBe('true')
      expect(bar.querySelector('[data-slice="system"]')?.getAttribute('data-dimmed')).toBe('true')
      expect(bar.querySelector('[data-slice="messages"]')?.getAttribute('data-dimmed')).toBe('true')

      // Click /compact -> enters loading state and dispatches session command '/compact'
      const compactBtn = popover!.querySelector('[data-apsis-vial-compact="true"]')
      expect(compactBtn).not.toBeNull()
      act(() => {
        compactBtn!.click()
      })
      expect(runCommand).toHaveBeenCalledWith('s_vial_1', '/compact')
      expect(compactBtn!.getAttribute('aria-busy')).toBe('true')
      expect(compactBtn!.textContent).toBe(tZh('vial.compacting'))

      await act(async () => {
        resolveCompact()
        await Promise.resolve()
      })
      expect(compactBtn!.getAttribute('aria-busy')).toBe('false')
      expect(compactBtn!.textContent).toBe(tZh('vial.compact'))

      act(() => {
        root.unmount()
      })
    })
  })
})

// ---------------------------------------------------------------------------
// 2. Hysteresis Slider Algorithm & Two-in-One Model + Effort Picker
// ---------------------------------------------------------------------------

const SAMPLE_MODEL_GROUPS: readonly PrismModelProviderGroupLike[] = [
  {
    id: 'google',
    name: 'Google',
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        reasoning: {
          defaultEffort: 'high',
          efforts: [
            { id: 'none', name: 'none' },
            { id: 'low', name: 'low' },
            { id: 'medium', name: 'medium' },
            { id: 'high', name: 'high' },
            { id: 'max', name: 'max' },
          ],
        },
      },
    ],
  },
  {
    id: 'qwen',
    name: 'Qwen',
    models: [
      {
        id: 'qwen3-coder',
        name: 'Qwen3-Coder',
      },
    ],
  },
]

describe('2. hysteresis-slider.ts & ApsisModelEffortPicker', () => {
  it('enforces exact 1/3 forward and 2/3 backward magnetic hysteresis without boundary jitter', () => {
    expect(HYSTERESIS_FORWARD_THRESHOLD).toBeCloseTo(1 / 3, 6)
    expect(HYSTERESIS_BACKWARD_THRESHOLD).toBeCloseTo(2 / 3, 6)

    // 4 stops: indices 0, 1, 2, 3 (maxIndex = 3)
    const count = 4

    // Starting at i = 1: forward < 1/3 stays at 1; forward > 1/3 jumps to 2
    expect(stepHysteresisIndex(1, 1.25 / 3, count, { mode: 'drag' })).toBe(1)
    expect(stepHysteresisIndex(1, 1.33 / 3, count, { mode: 'drag' })).toBe(1)
    expect(stepHysteresisIndex(1, 1.35 / 3, count, { mode: 'drag' })).toBe(2)

    // Now at i = 2: pulling back 0.4 or 0.6 (< 2/3) stays firmly locked at 2
    expect(stepHysteresisIndex(2, 1.6 / 3, count, { mode: 'drag' })).toBe(2)
    expect(stepHysteresisIndex(2, 1.4 / 3, count, { mode: 'drag' })).toBe(2)
    // Pulling back past 2/3 (raw = 1.30 < 2 - 2/3 = 1.333...) retreats cleanly to 1
    expect(stepHysteresisIndex(2, 1.3 / 3, count, { mode: 'drag' })).toBe(1)

    // Fast multi-step drag & click snap
    expect(stepHysteresisIndex(0, 2.5 / 3, count, { mode: 'drag' })).toBe(3)
    expect(stepHysteresisIndex(3, 0.2 / 3, count, { mode: 'drag' })).toBe(0)
    expect(stepHysteresisIndex(0, 0.7, count, { mode: 'click' })).toBe(2)
    expect(ratioForHysteresisIndex(2, 5)).toBe(0.5)
  })

  it('persists per-model reasoning effort under localStorage[apsis.ui-shell.modelEffort.v1] and supports [H24] fuzzy search', () => {
    const storage = createMemoryStorage()
    expect(buildModelEffortStorageKey('google', 'gemini-4-neon')).toBe('google::gemini-4-neon')

    writeRememberedModelEffort('google', 'gemini-4-neon', 'max', storage)
    writeRememberedModelEffort('anthropic', 'claude-opus-5', 'medium', storage)

    expect(storage.data.has(MODEL_EFFORT_STORAGE_KEY)).toBe(true)
    expect(readRememberedModelEffort('google', 'gemini-4-neon', storage)).toBe('max')
    expect(readRememberedModelEffort('anthropic', 'claude-opus-5', storage)).toBe('medium')

    const resolved = resolveEffectiveModelEffort({
      provider: 'google',
      model: 'gemini-4-neon',
      efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }],
      defaultEffort: 'high',
      preferRemembered: true,
      storage,
    })
    expect(resolved).toBe('max')

    // [H24] Fuzzy matching: case, spaces, hyphens, subsequence
    expect(fuzzyMatchModelQuery(['Gemini 4 Neon', 'gemini-4-neon'], 'GEMINI4').matched).toBe(true)
    expect(fuzzyMatchModelQuery(['Gemini 4 Neon', 'gemini-4-neon'], 'gemini 4-neon').matched).toBe(true)
    expect(fuzzyMatchModelQuery(['Gemini 4 Neon', 'gemini-4-neon'], 'g4n').matched).toBe(true)
    expect(fuzzyMatchModelQuery(['Qwen3-Coder', 'qwen3-coder'], 'qwen 3 coder').matched).toBe(true)
    expect(fuzzyMatchModelQuery(['Qwen3-Coder', 'qwen3-coder'], 'deepseek').matched).toBe(false)
  })

  it('renders Model · Effort pill, supports keyboard slider + fuzzy filtering + auto-collapse on non-reasoning model + DSH adapter', () => {
    withTestDom(({ doc, createFakeEvent }) => {
      const storage = createMemoryStorage()
      const dirStore = createMutableStore<PrismModelDirectoryStateLike>({
        current: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'high' },
        routable: true,
        groups: SAMPLE_MODEL_GROUPS,
        status: 'ready',
        pending: null,
        error: null,
      })

      const selectSpy = vi.fn(async selection => {
        dirStore.set({
          ...dirStore.getSnapshot(),
          current: selection,
        })
        return { ok: true }
      })
      const loadSpy = vi.fn(async () => dirStore.getSnapshot())
      const directory: PrismModelDirectoryLike = {
        store: dirStore,
        load: loadSpy,
        select: selectSpy,
      }

      const ModelSlot = createApsisModelEffortSlot({
        resolveT: () => tZh,
        getModelDirectory: () => directory,
        storage,
      })

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(createElement(ModelSlot, { sessionId: 's_model_1', locked: false }))
      })

      const trigger = container.querySelector('[data-apsis-model-picker="true"]')!
      expect(trigger.getAttribute('data-has-effort')).toBe('true')
      expect(trigger.textContent).toContain('Gemini 4 Neon')
      expect(trigger.textContent).toContain(tZh('model.effort.high'))

      // Open two-in-one glass popover
      act(() => {
        trigger.click()
      })
      expect(loadSpy).toHaveBeenCalled()

      const popover = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      expect(popover).not.toBeNull()

      // Bottom effort slider is visible with role="slider" ARIA
      const slider = popover.querySelector('[role="slider"]')!
      expect(slider).not.toBeNull()
      expect(slider.getAttribute('aria-valuemin')).toBe('0')
      expect(slider.getAttribute('aria-valuemax')).toBe('4')
      expect(slider.getAttribute('aria-valuenow')).toBe('3')

      // Keyboard ArrowRight -> 'max' (index 4), Home -> 'none' (index 0), End -> 'max' (index 4)
      act(() => {
        slider.dispatchEvent(createFakeEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(selectSpy).toHaveBeenLastCalledWith({
        provider: 'google',
        model: 'gemini-4-neon',
        reasoningEffort: 'max',
      })
      expect(readRememberedModelEffort('google', 'gemini-4-neon', storage)).toBe('max')

      act(() => {
        slider.dispatchEvent(createFakeEvent('keydown', { key: 'Home', bubbles: true }))
      })
      expect(selectSpy).toHaveBeenLastCalledWith({
        provider: 'google',
        model: 'gemini-4-neon',
        reasoningEffort: 'none',
      })

      act(() => {
        slider.dispatchEvent(createFakeEvent('keydown', { key: 'End', bubbles: true }))
      })
      expect(selectSpy).toHaveBeenLastCalledWith({
        provider: 'google',
        model: 'gemini-4-neon',
        reasoningEffort: 'max',
      })

      // Pointer drag with hysteresis across a 400px slider track (5 stops -> 100px per step)
      // Live local preview updates smoothly during drag with ZERO mid-drag RPC spam; commits on pointerup!
      slider.rectLeft = 0
      slider.rectWidth = 400
      const callsBeforeDrag = selectSpy.mock.calls.length
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointerdown', { clientX: 100, button: 0 }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('1')
      expect(selectSpy.mock.calls.length).toBe(callsBeforeDrag)
      // Drag forward 20px (< 1/3 of 100px): must stay locked at index 1 ('low')!
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointermove', { clientX: 120 }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('1')
      // Drag forward 40px (> 1/3 of 100px): snaps preview cleanly to index 2 ('medium')!
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointermove', { clientX: 140 }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('2')
      // Now at index 2 ('medium', x=200): pull back 50px to x=150 (< 2/3 of 100px) -> stays locked at index 2!
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointermove', { clientX: 150 }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('2')
      // Pull back past 2/3 to x=125 (< 200 - 66.7 = 133.3) -> retreats cleanly to index 1 ('low')!
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointermove', { clientX: 125 }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('1')
      expect(selectSpy.mock.calls.length).toBe(callsBeforeDrag)
      // Release commits the final resting stop ONCE
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointerup', { clientX: 125 }))
      })
      expect(selectSpy.mock.calls.length).toBe(callsBeforeDrag + 1)
      expect(selectSpy).toHaveBeenLastCalledWith({
        provider: 'google',
        model: 'gemini-4-neon',
        reasoningEffort: 'low',
      })

      // Switch to Qwen3-Coder (no reasoning efforts) -> effort slider auto-collapses & trigger omits effort
      const qwenBtn = popover.querySelector('[data-apsis-model-option="qwen/qwen3-coder"]')!
      act(() => {
        qwenBtn.click()
      })
      expect(popover.querySelector('[data-apsis-effort-section="true"]')?.getAttribute('data-effort-visible')).toBe(
        'false',
      )
      expect(popover.querySelector('[role="slider"]')).toBeNull()
      expect(trigger.getAttribute('data-has-effort')).toBe('false')
      expect(trigger.textContent).toContain('Qwen3-Coder')
      expect(trigger.textContent).not.toContain('·')

      act(() => {
        root.unmount()
      })
    })
  })

  it('M14: fast drag Low -> Medium -> High while host status transiently enters selecting preserves target and commits High', async () => {
    await withTestDom(async ({ doc, createFakeEvent }) => {
      const storage = createMemoryStorage()
      const dirStore = createMutableStore<PrismModelDirectoryStateLike>({
        current: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'low' },
        routable: true,
        groups: SAMPLE_MODEL_GROUPS,
        status: 'ready',
        pending: null,
        error: null,
      })

      const selectSpy = vi.fn(async selection => {
        dirStore.set({
          ...dirStore.getSnapshot(),
          current: selection,
          status: 'ready',
          pending: null,
        })
        return { ok: true }
      })
      const directory: PrismModelDirectoryLike = {
        store: dirStore,
        load: vi.fn(async () => dirStore.getSnapshot()),
        select: selectSpy,
      }

      const ModelSlot = createApsisModelEffortSlot({
        resolveT: () => tZh,
        getModelDirectory: () => directory,
        storage,
      })

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(createElement(ModelSlot, { sessionId: 's_model_m14', locked: false }))
      })

      const trigger = container.querySelector('[data-apsis-model-picker="true"]')!
      act(() => {
        trigger.click()
      })

      const popover = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      const slider = popover.querySelector('[role="slider"]')!
      slider.rectLeft = 0
      slider.rectWidth = 400

      // Simulate an in-flight host switch setting `status: 'selecting'` mid-interaction
      act(() => {
        dirStore.set({
          ...dirStore.getSnapshot(),
          status: 'selecting',
          pending: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'medium' },
        })
      })

      // Fast drag Low (x=100) -> Medium (x=150) -> High (x=260) while host is `'selecting'`
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointerdown', { clientX: 100, button: 0 }))
        slider.dispatchEvent(createFakeEvent('pointermove', { clientX: 150 }))
        slider.dispatchEvent(createFakeEvent('pointermove', { clientX: 260 }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('3')
      expect(popover.querySelector('[data-apsis-effort-value="true"]')?.textContent).toBe(
        tZh('model.effort.high'),
      )

      // Release at High while still selecting: must NOT drop target or stay stuck at Medium!
      act(() => {
        slider.dispatchEvent(createFakeEvent('pointerup', { clientX: 260 }))
      })
      expect(selectSpy).not.toHaveBeenCalled()
      expect(slider.getAttribute('aria-valuenow')).toBe('3')
      expect(readRememberedModelEffort('google', 'gemini-4-neon', storage)).toBe('high')

      // Host finishes prior in-flight switch (landing temporarily on `'medium'` with `status: 'ready'`)
      // -> picker immediately flushes the queued resting target `'high'`!
      await act(async () => {
        dirStore.set({
          ...dirStore.getSnapshot(),
          current: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'medium' },
          status: 'ready',
          pending: null,
        })
        await Promise.resolve()
      })

      expect(selectSpy).toHaveBeenCalledTimes(1)
      expect(selectSpy).toHaveBeenLastCalledWith({
        provider: 'google',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      })
      expect(dirStore.getSnapshot().current?.reasoningEffort).toBe('high')
      expect(slider.getAttribute('aria-valuenow')).toBe('3')

      // Also verify rapid keyboard ArrowRight -> ArrowRight across transient selecting commits 'max'
      selectSpy.mockImplementationOnce(async () => {
        dirStore.set({
          ...dirStore.getSnapshot(),
          status: 'selecting',
        })
        return { ok: true }
      })
      act(() => {
        slider.dispatchEvent(createFakeEvent('keydown', { key: 'Home', bubbles: true }))
      })
      // While selecting from Home ('none'), press End ('max') immediately
      act(() => {
        slider.dispatchEvent(createFakeEvent('keydown', { key: 'End', bubbles: true }))
      })
      expect(slider.getAttribute('aria-valuenow')).toBe('4')

      await act(async () => {
        dirStore.set({
          ...dirStore.getSnapshot(),
          current: { provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'none' },
          status: 'ready',
        })
        await Promise.resolve()
      })
      expect(selectSpy).toHaveBeenLastCalledWith({
        provider: 'google',
        model: 'gemini-4-neon',
        reasoningEffort: 'max',
      })

      act(() => {
        root.unmount()
      })
    })
  })

  it('hides ModelEffortSlot cleanly when subagent session marks seat unavailable', () => {
    const UnavailableModelSlot = createApsisModelEffortSlot({
      resolveT: () => tEn,
      getModelDirectory: () => null,
      isAvailable: () => false,
    })
    const html = renderToStaticMarkup(createElement(UnavailableModelSlot, { sessionId: 'sub_1' }))
    expect(html).toBe('')
  })

  it('UX-7.4a: formats chat model selector group headers with unified friendly names across zh/en and supports searching by friendly name', () => {
    withTestDom(({ doc }) => {
      const multiGroups: readonly PrismModelProviderGroupLike[] = [
        {
          id: 'deepseek-account',
          name: 'DeepSeek Account',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        },
        {
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }],
        },
        {
          id: 'google',
          name: 'google',
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
        },
        {
          id: 'openrouter',
          name: 'openrouter',
          models: [{ id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }],
        },
        {
          id: 'my-relay',
          name: 'My Relay',
          models: [{ id: 'relay-1', name: 'Relay 1' }],
        },
      ]

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      // 1. Chinese locale
      act(() => {
        root.render(
          createElement(ApsisModelEffortPicker, {
            sessionId: 's_friendly_zh',
            groups: multiGroups,
            current: { provider: 'deepseek-account', model: 'deepseek-chat' },
            t: tZh,
          }),
        )
      })
      act(() => {
        container.querySelector('[data-apsis-model-picker="true"]')!.click()
      })
      const popoverZh = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="deepseek-account"]')?.textContent,
      ).toBe('DeepSeek（账号）')
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="deepseek-official"]')?.textContent,
      ).toBe('DeepSeek（API Key）')
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="google"]')?.textContent,
      ).toBe('Google Gemini')
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="openrouter"]')?.textContent,
      ).toBe('OpenRouter')
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="my-relay"]')?.textContent,
      ).toBe('My Relay')
      expect(
        popoverZh.querySelector('[data-apsis-model-group="google"]')?.getAttribute('aria-label'),
      ).toBe('Google Gemini')

      // 2. English locale
      act(() => {
        root.render(
          createElement(ApsisModelEffortPicker, {
            sessionId: 's_friendly_en',
            groups: multiGroups,
            current: { provider: 'deepseek-account', model: 'deepseek-chat' },
            t: tEn,
          }),
        )
      })
      const popoverEn = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      expect(
        popoverEn.querySelector('[data-apsis-model-group-header="deepseek-account"]')?.textContent,
      ).toBe('DeepSeek (Account)')
      expect(
        popoverEn.querySelector('[data-apsis-model-group-header="deepseek-official"]')?.textContent,
      ).toBe('DeepSeek (API Key)')
      expect(
        popoverEn.querySelector('[data-apsis-model-group-header="google"]')?.textContent,
      ).toBe('Google Gemini')
      expect(
        popoverEn.querySelector('[data-apsis-model-group-header="openrouter"]')?.textContent,
      ).toBe('OpenRouter')

      // 3. Single DeepSeek Official route without Account renders concise "DeepSeek" (matches Settings)
      act(() => {
        root.render(
          createElement(ApsisModelEffortPicker, {
            sessionId: 's_friendly_single',
            groups: [multiGroups[1]!, multiGroups[2]!],
            current: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
            t: tZh,
          }),
        )
      })
      const popoverSingle = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      expect(
        popoverSingle.querySelector('[data-apsis-model-group-header="deepseek-official"]')?.textContent,
      ).toBe('DeepSeek')

      act(() => {
        root.unmount()
      })
    })
  })

  it('UX-7.4a P2-03: reads provider routing hints from modelsStateStore so DeepSeek Relay, custom declared IDs, aria-label, and Chinese relay search match Settings 1:1', () => {
    withTestDom(({ doc, FakeElement, createFakeEvent }) => {
      const relayGroups: readonly PrismModelProviderGroupLike[] = [
        {
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        },
        {
          id: 'deepseek',
          name: 'deepseek',
          models: [{ id: 'deepseek-relay-chat', name: 'DeepSeek Relay Chat' }],
        },
        {
          id: 'my-local-relay',
          name: 'my-local-relay',
          models: [{ id: 'llama-3', name: 'Llama 3' }],
        },
        {
          id: 'siliconflow',
          name: 'Lab Relay',
          models: [{ id: 'lab-v1', name: 'Lab V1' }],
        },
      ]
      const dirStore = createStaticStore<PrismModelDirectoryStateLike>({
        current: { provider: 'deepseek-official', model: 'deepseek-chat' },
        routable: true,
        groups: relayGroups,
        status: 'ready',
        pending: null,
        error: null,
      })
      const modelsStore = createMutableStore<{
        readonly status: string
        readonly providers: readonly {
          readonly provider: string
          readonly displayName?: string
          readonly declared?: boolean
          readonly active?: boolean
          readonly configured?: boolean
          readonly baseURL?: string
          readonly defaultBaseURL?: string
        }[]
      }>({
        status: 'idle',
        providers: [],
      })
      const loadModelsState = vi.fn(() => {
        modelsStore.set({
          status: 'ready',
          providers: [
            {
              provider: 'deepseek-official',
              displayName: 'DeepSeek',
              declared: false,
              active: true,
              configured: true,
              defaultBaseURL: 'https://api.deepseek.com',
            },
            {
              provider: 'deepseek',
              displayName: 'deepseek',
              declared: false,
              active: true,
              configured: true,
              defaultBaseURL: 'https://api.deepseek.com',
              baseURL: 'https://relay.example.com/v1',
            },
            {
              provider: 'my-local-relay',
              displayName: 'my-local-relay',
              declared: true,
              active: true,
              configured: true,
              baseURL: 'http://127.0.0.1:11434/v1',
            },
            {
              provider: 'siliconflow',
              displayName: 'Lab Relay',
              declared: true,
              active: true,
              configured: true,
              baseURL: 'https://lab-relay.example.com/v1',
            },
          ],
        })
      })

      let activeT = tZh
      const ModelSlot = createApsisModelEffortSlot({
        resolveT: () => activeT,
        getModelDirectory: () => ({
          store: dirStore,
          load: vi.fn(async () => dirStore.getSnapshot()),
          select: vi.fn(async () => ({ ok: true })),
        }),
        modelsStateStore: modelsStore,
        loadModelsState,
      })

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(createElement(ModelSlot, { sessionId: 's_relay_zh', locked: false }))
      })
      // Lazy-load triggers when opening picker while modelsStateStore is `'idle'`
      expect(loadModelsState).not.toHaveBeenCalled()
      act(() => {
        container.querySelector('[data-apsis-model-picker="true"]')!.click()
      })
      expect(loadModelsState).toHaveBeenCalledTimes(1)

      const popoverZh = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="deepseek-official"]')?.textContent,
      ).toBe('DeepSeek（API Key）')
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="deepseek"]')?.textContent,
      ).toBe('DeepSeek（中转）')
      expect(
        popoverZh.querySelector('[data-apsis-model-group="deepseek"]')?.getAttribute('aria-label'),
      ).toBe('DeepSeek（中转）')
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="my-local-relay"]')?.textContent,
      ).toBe('my-local-relay')
      // P2-03 Round 2: Custom declared provider colliding with a built-in brand slug preserves custom displayName
      expect(
        popoverZh.querySelector('[data-apsis-model-group-header="siliconflow"]')?.textContent,
      ).toBe('Lab Relay')
      expect(
        popoverZh.querySelector('[data-apsis-model-group="siliconflow"]')?.getAttribute('aria-label'),
      ).toBe('Lab Relay')

      // Searching "中转" in zh matches the relay group!
      const searchInput = popoverZh.querySelector('[data-apsis-model-search="true"]')!
      const rawValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!
      const setSearchValue = (nextValue: string) => {
        searchInput.focus()
        const prev = searchInput.value
        const tracker = (
          searchInput as unknown as { _valueTracker?: { setValue(v: string): void } }
        )._valueTracker
        rawValueSetter.call(searchInput, nextValue)
        if (tracker) tracker.setValue(prev)
        searchInput.emitPropertyChange('value')
        searchInput.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
        searchInput.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
      }
      act(() => {
        setSearchValue('中转')
      })
      expect(
        popoverZh.querySelector('[data-apsis-model-option="deepseek/deepseek-relay-chat"]'),
      ).not.toBeNull()
      expect(
        popoverZh.querySelector('[data-apsis-model-option="deepseek-official/deepseek-chat"]'),
      ).toBeNull()

      // Switch to English -> DeepSeek (API Key) + DeepSeek (Relay)
      act(() => {
        setSearchValue('')
      })
      activeT = tEn
      act(() => {
        root.render(createElement(ModelSlot, { sessionId: 's_relay_en', locked: false }))
      })
      const popoverEn = doc.body.querySelector('[data-apsis-prism-popover="model-effort"]')!
      expect(
        popoverEn.querySelector('[data-apsis-model-group-header="deepseek-official"]')?.textContent,
      ).toBe('DeepSeek (API Key)')
      expect(
        popoverEn.querySelector('[data-apsis-model-group-header="deepseek"]')?.textContent,
      ).toBe('DeepSeek (Relay)')

      act(() => {
        root.unmount()
      })
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Mode-Conditional Permission Shield (`ApsisPermissionShield`)
// ---------------------------------------------------------------------------

describe('3. ApsisPermissionShield: chat-mode hide, calm full-access default & workspace-write caution gate', () => {
  it('returns null in chat mode, keeps danger-full-access calm, and highlights workspace-write with risk warning', () => {
    expect(isHighTrustPermissionPreset('danger-full-access')).toBe(true)
    expect(isHighTrustPermissionPreset('full-access')).toBe(true)
    expect(isHighTrustPermissionPreset('auto-review')).toBe(true)
    expect(isHighTrustPermissionPreset('auto')).toBe(true)
    expect(isHighTrustPermissionPreset('workspace-write')).toBe(false)

    expect(isWorkspaceWriteCautionPreset('workspace-write')).toBe(true)
    expect(isWorkspaceWriteCautionPreset('danger-full-access')).toBe(false)
    expect(isWorkspaceWriteCautionPreset('read-only')).toBe(false)

    const chatHtml = renderToStaticMarkup(
      createElement(ApsisPermissionShield, {
        modeKind: 'chat',
        currentValue: 'danger-full-access',
        t: tZh,
      }),
    )
    expect(chatHtml).toBe('')

    const taskCalmHtml = renderToStaticMarkup(
      createElement(ApsisPermissionShield, {
        modeKind: 'task',
        currentValue: 'danger-full-access',
        t: tZh,
      }),
    )
    expect(taskCalmHtml).toContain('data-apsis-permission-shield="true"')
    expect(taskCalmHtml).toContain('data-caution="false"')
    expect(taskCalmHtml).toContain(tZh('permission.fullAccess'))
    expect(taskCalmHtml).not.toContain(tZh('permission.workspaceWriteRiskHint'))

    const taskWarnHtml = renderToStaticMarkup(
      createElement(ApsisPermissionShield, {
        modeKind: 'task',
        currentValue: 'workspace-write',
        t: tZh,
      }),
    )
    expect(taskWarnHtml).toContain('data-apsis-permission-shield="true"')
    expect(taskWarnHtml).toContain('data-caution="true"')
    expect(taskWarnHtml).toContain(tZh('permission.workspaceWrite'))
    expect(taskWarnHtml).toContain(tZh('permission.workspaceWriteRiskHint'))
  })

  it('requires risk confirmation dialog when switching to workspace-write and allows direct switch back to danger-full-access', async () => {
    await withTestDom(async ({ doc }) => {
      // M7: Default presets strictly match DSH defaults (no fabricated read-only or inactive auto)
      expect(DEFAULT_PERMISSION_PRESETS.map(p => p.value)).toEqual([
        'danger-full-access',
        'workspace-write',
      ])

      const projections = makeMutableProjectionHook({
        permissions: { currentValue: 'danger-full-access' },
      })
      const runCommand = vi.fn(async (_sessionId: string, cmd: string) => {
        const nextPreset = cmd.replace('/permission ', '').trim()
        projections.patch('permissions', { currentValue: nextPreset })
        return { ok: true }
      })
      const agentsSnapshot: ApsisAgentProfileSnapshotLike = {
        sessions: {
          s_perm_1: {
            sessionId: 's_perm_1',
            agentId: 'main',
            presetId: 'apsis-task',
            modeKind: 'task',
            locked: false,
          },
        },
      }
      const hooks = createApsisStoreHooks({
        agentProfile: { store: createStaticStore(agentsSnapshot) },
      })
      const PermSlot = createApsisPermissionShieldSlot({
        hooks,
        resolveT: () => tZh,
        getPermissionOptions: () => [
          { value: 'danger-full-access' },
          { value: 'workspace-write' },
          { value: 'auto' },
        ],
        runCommand,
      })

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(
          createElement(PermSlot, {
            sessionId: 's_perm_1',
            useSession: makeSelectorHook({ blank: false, running: false }),
            useProjection: projections.useProjection,
          }),
        )
      })

      const trigger = container.querySelector('[data-apsis-permission-shield="true"]')!
      expect(trigger.getAttribute('data-caution')).toBe('false')

      // Open menu: host-unsupported `read-only` is NOT shown; workspace-write shows risk confirmation dialog
      act(() => {
        trigger.click()
      })
      expect(doc.body.querySelector('[data-apsis-permission-option="read-only"]')).toBeNull()
      const workspaceOpt = doc.body.querySelector(
        '[data-apsis-permission-option="workspace-write"]',
      )!
      expect(workspaceOpt.getAttribute('data-caution')).toBe('true')
      expect(workspaceOpt.textContent).toContain(tZh('permission.workspaceWriteDesc'))
      act(() => {
        workspaceOpt.click()
      })
      const dialog = doc.body.querySelector('[data-apsis-permission-confirm="true"]')
      expect(dialog).not.toBeNull()
      expect(dialog!.getAttribute('role')).toBe('alertdialog')
      expect(dialog!.textContent).toContain(tZh('permission.workspaceConfirmTitle'))
      expect(dialog!.textContent).toContain('Low')
      expect(runCommand).toHaveBeenCalledTimes(0)

      // Cancel aborts without calling command
      act(() => {
        dialog!.querySelector('[data-apsis-permission-cancel="true"]')!.click()
      })
      expect(doc.body.querySelector('[data-apsis-permission-confirm="true"]')).toBeNull()
      expect(runCommand).toHaveBeenCalledTimes(0)

      // Pick workspace-write and confirm -> dispatches /permission workspace-write and highlights in caution state
      act(() => {
        trigger.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-permission-option="workspace-write"]')!.click()
      })
      const confirmBtn = doc.body.querySelector('[data-apsis-permission-accept="true"]')!
      await act(async () => {
        confirmBtn.click()
        await Promise.resolve()
      })
      expect(runCommand).toHaveBeenLastCalledWith('s_perm_1', '/permission workspace-write')
      expect(trigger.getAttribute('data-caution')).toBe('true')
      expect(container.querySelector('[data-apsis-permission-error="true"]')).toBeNull()

      // Switch back to danger-full-access directly without confirmation modal
      act(() => {
        trigger.click()
      })
      expect(doc.body.querySelector('[data-apsis-permission-warn-hint="true"]')?.textContent).toBe(
        tZh('permission.workspaceWriteRiskHint'),
      )
      await act(async () => {
        doc.body.querySelector('[data-apsis-permission-option="danger-full-access"]')!.click()
        await Promise.resolve()
      })
      expect(runCommand).toHaveBeenLastCalledWith('s_perm_1', '/permission danger-full-access')
      expect(doc.body.querySelector('[data-apsis-permission-confirm="true"]')).toBeNull()
      expect(trigger.getAttribute('data-caution')).toBe('false')

      // Switching to a chat-mode session hides the slot completely (returns null)
      const chatHooks = createApsisStoreHooks({
        agentProfile: {
          store: createStaticStore({
            sessions: {
              s_chat_only: {
                sessionId: 's_chat_only',
                agentId: 'main',
                presetId: 'apsis-chat',
                modeKind: 'chat',
                locked: true,
              },
            },
          }),
        },
      })
      const ChatPermSlot = createApsisPermissionShieldSlot({
        hooks: chatHooks,
        resolveT: () => tZh,
        runCommand,
      })
      act(() => {
        root.render(
          createElement(ChatPermSlot, {
            sessionId: 's_chat_only',
            useSession: makeSelectorHook({ blank: false, running: false }),
            useProjection: makeProjectionHook({
              permissions: { currentValue: 'danger-full-access' },
            }),
          }),
        )
      })
      expect(container.querySelector('[data-apsis-permission-shield="true"]')).toBeNull()

      act(() => {
        root.unmount()
      })
    })
  })

  it('M7: loads host permissionPresets.catalog() dynamically, rejects command errors & unconfirmed projections without pretending switch succeeded', async () => {
    vi.useFakeTimers()
    await withTestDom(async ({ doc }) => {
      let catalogListeners: Array<() => void> = []
      const catalogSpy = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          value: {
            options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }],
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          value: {
            options: [
              { value: 'workspace-write' },
              { value: 'auto' },
              { value: 'danger-full-access' },
            ],
          },
        })

      const sessionCommandSpy = vi.fn(async (cmd: string) => {
        if (cmd === '/permission workspace-write') {
          // DSH returns ok:true with inner result.kind === 'error' when rejecting a preset
          return {
            ok: true,
            value: {
              matched: true,
              result: { kind: 'error', text: 'permission switch denied by policy' },
            },
          }
        }
        // For `/permission auto`, return ok:true WITHOUT updating the host permissions projection
        return { ok: true, value: { matched: true, result: { kind: 'success', text: 'queued' } } }
      })

      const hostCtx = {
        slots: {
          register: () => () => {},
        },
        sessions: {
          binding: () => ({ session: { command: sessionCommandSpy } }),
        },
        remote: {
          permissionPresets: {
            catalog: catalogSpy,
          },
          $on: (event: string, listener: () => void) => {
            if (event === 'permission-presets/catalog-changed') {
              catalogListeners.push(listener)
            }
            return () => {
              catalogListeners = catalogListeners.filter(fn => fn !== listener)
            }
          },
        },
      }

      const controller = createHostPermissionCatalogController(hostCtx)!
      expect(controller).not.toBeNull()

      // Verify runHostSessionCommand throws on inner result.kind === 'error'
      await expect(
        runHostSessionCommand(hostCtx, 's_m7', '/permission workspace-write'),
      ).rejects.toThrow('permission switch denied by policy')

      const projections = makeMutableProjectionHook({
        permissions: { currentValue: 'danger-full-access' },
      })
      const hooks = createApsisStoreHooks({
        agentProfile: {
          store: createStaticStore({
            sessions: {
              s_m7: {
                sessionId: 's_m7',
                agentId: 'main',
                presetId: 'apsis-task',
                modeKind: 'task',
                locked: false,
              },
            },
          }),
        },
      })

      const PermSlot = createApsisPermissionShieldSlot({
        hooks,
        resolveT: () => tZh,
        permissionCatalogStore: controller.store,
        loadPermissionCatalog: controller.refresh,
        runCommand: (sid, cmd) => runHostSessionCommand(hostCtx, sid, cmd),
        projectionConfirmTimeoutMs: 500,
      })

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      await act(async () => {
        root.render(
          createElement(PermSlot, {
            sessionId: 's_m7',
            useSession: makeSelectorHook({ blank: false, running: false }),
            useProjection: projections.useProjection,
          }),
        )
        await Promise.resolve()
      })

      const trigger = container.querySelector('[data-apsis-permission-shield="true"]')!
      expect(trigger.getAttribute('data-permission-value')).toBe('danger-full-access')
      expect(trigger.getAttribute('data-caution')).toBe('false')

      // Open popover: dynamically populated from host catalog (strictly workspace-write & danger-full-access, zero read-only)
      await act(async () => {
        trigger.click()
        await Promise.resolve()
      })
      expect(doc.body.querySelector('[data-apsis-permission-option="read-only"]')).toBeNull()
      expect(doc.body.querySelector('[data-apsis-permission-option="workspace-write"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-apsis-permission-option="danger-full-access"]')).not.toBeNull()

      // Attempt workspace-write -> confirm -> host returns result.kind === 'error' -> displays error alert & keeps danger-full-access
      act(() => {
        doc.body.querySelector('[data-apsis-permission-option="workspace-write"]')!.click()
      })
      await act(async () => {
        doc.body.querySelector('[data-apsis-permission-accept="true"]')!.click()
        await Promise.resolve()
      })
      const err1 = container.querySelector('[data-apsis-permission-error="true"]')
      expect(err1).not.toBeNull()
      expect(err1!.textContent).toContain('permission switch denied by policy')
      expect(trigger.getAttribute('data-permission-value')).toBe('danger-full-access')
      expect(trigger.getAttribute('data-caution')).toBe('false')

      // Host emits `permission-presets/catalog-changed` adding `'auto'` -> catalog refreshes dynamically
      await act(async () => {
        for (const fn of catalogListeners) fn()
        await Promise.resolve()
      })
      expect(catalogSpy).toHaveBeenCalledTimes(2)

      // Pick `auto` -> command returns ok:true, but host projection NEVER updates -> times out & reports error!
      act(() => {
        trigger.click()
      })
      await act(async () => {
        doc.body.querySelector('[data-apsis-permission-option="auto"]')!.click()
        await Promise.resolve()
      })
      // Still displays actual host projection (`danger-full-access`), NEVER optimistically fakes `auto`!
      expect(trigger.getAttribute('data-permission-value')).toBe('danger-full-access')
      expect(trigger.getAttribute('data-caution')).toBe('false')

      await act(async () => {
        vi.advanceTimersByTime(500)
        await Promise.resolve()
      })
      const err2 = container.querySelector('[data-apsis-permission-error="true"]')
      expect(err2).not.toBeNull()
      expect(err2!.getAttribute('role')).toBe('alert')
      expect(trigger.getAttribute('data-permission-value')).toBe('danger-full-access')

      controller.dispose()
      act(() => {
        root.unmount()
      })
    })
  })
})

// ---------------------------------------------------------------------------
// 4. Last-Turn Regenerate Action & `< 1/2 >` Version Switcher
// ---------------------------------------------------------------------------

describe('4. ApsisRegenerateAction: last-turn guard, regenerateLastTurn & < 1/2 > preview', () => {
  it('matches only the last completed turn in timeline.turnOrder', () => {
    const snap = {
      timeline: { turnOrder: [1, 2] },
      locations: {
        getTurn: (turn: number) => (turn === 1 ? ['n_tail_1'] : ['n_tail_2']),
      },
      nodes: {
        get: (key: string) =>
          key === 'n_tail_1'
            ? { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'm_1' } } } }
            : { kind: 'turn-tail', data: { turn: 2, closing: { finalNode: { messageId: 'm_2' } } } },
      },
    }

    expect(isMessageInLastTurn(snap, 'm_1')).toBe(false)
    expect(isMessageInLastTurn(snap, 'm_2')).toBe(true)

    expect(
      renderToStaticMarkup(
        createElement(ApsisRegenerateAction, { isLastTurn: false, running: false, t: tZh }),
      ),
    ).toBe('')
    expect(
      renderToStaticMarkup(
        createElement(ApsisRegenerateAction, { isLastTurn: true, running: true, t: tZh }),
      ),
    ).toBe('')
  })

  it('calls regenerateLastTurn, reveals < 1/2 > pager, and previews archived version read-only', async () => {
    await withTestDom(async ({ doc }) => {
      const regenerateLastTurn = vi.fn(async (sessionId: string) => ({
        sessionId,
        startSeq: 10,
        endSeq: 14,
        versionIndex: 2,
        totalVersions: 2,
        supersededRange: { startSeq: 5, endSeq: 9 },
        previousVersions: [
          {
            version: 1,
            replacedAt: '2026-12-01T08:00:00Z',
            startSeq: 5,
            endSeq: 9,
            assistantText: '这是第 1 版被取代的历史回复正文。',
          },
        ],
      }))
      const listTurnVersions = vi.fn(async () => [])
      const agentClient: ApsisAgentProfileClientLike = {
        store: createStaticStore(null),
        regenerateLastTurn,
        listTurnVersions,
      }

      const RegenSlot = createApsisRegenerateActionSlot({
        getClients: () => ({ agentProfile: agentClient }),
        resolveT: () => tZh,
      })

      const chatSnap = {
        timeline: { turnOrder: [1, 2] },
        locations: { getTurn: (turn: number) => (turn === 2 ? ['tail_2'] : ['tail_1']) },
        nodes: {
          get: (key: string) =>
            key === 'tail_2'
              ? { kind: 'turn-tail', data: { turn: 2, closing: { finalNode: { messageId: 'msg_last' } } } }
              : { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'msg_old' } } } },
        },
      }

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      // Older turn renders nothing
      act(() => {
        root.render(
          createElement(RegenSlot, {
            sessionId: 's_regen_1',
            messageId: 'msg_old',
            useSession: makeSelectorHook({ running: false }),
            useChat: makeSelectorHook(chatSnap),
          }),
        )
      })
      expect(container.querySelector('[data-apsis-regenerate-action="true"]')).toBeNull()

      // Last completed turn renders Regenerate button
      await act(async () => {
        root.render(
          createElement(RegenSlot, {
            sessionId: 's_regen_1',
            messageId: 'msg_last',
            useSession: makeSelectorHook({ running: false }),
            useChat: makeSelectorHook(chatSnap),
          }),
        )
        await Promise.resolve()
      })
      const btn = container.querySelector('[data-apsis-regenerate-btn="true"]')!
      expect(btn).not.toBeNull()
      expect(container.querySelector('[data-apsis-version-pager="true"]')).toBeNull()

      // Trigger regeneration -> returns previousVersions -> < 2/2 > pager appears
      await act(async () => {
        btn.click()
        await Promise.resolve()
      })
      expect(regenerateLastTurn).toHaveBeenCalledWith('s_regen_1')

      const pager = container.querySelector('[data-apsis-version-pager="true"]')!
      expect(pager).not.toBeNull()
      expect(pager.textContent).toContain('2/2')

      // Click '<' -> previews archived version 1/2 in place (no popup card header, no extra text button)
      act(() => {
        pager.querySelector('[data-apsis-version-prev="true"]')!.click()
      })
      expect(pager.textContent).toContain('1/2')
      expect(pager.querySelector('[data-apsis-version-return-latest="true"]')).toBeNull()
      const preview = container.querySelector('[data-apsis-version-preview="true"]')!
      expect(preview).not.toBeNull()
      expect(preview.getAttribute('aria-label')).toBe(tZh('chat.message.versionArchivedBadge'))
      expect(preview.textContent).toContain('这是第 1 版被取代的历史回复正文。')

      // Click '>' -> returns cleanly to latest live reply (preview hidden)
      act(() => {
        pager.querySelector('[data-apsis-version-next="true"]')!.click()
      })
      expect(pager.textContent).toContain('2/2')
      expect(container.querySelector('[data-apsis-version-preview="true"]')).toBeNull()

      // Failed regeneration displays inline error alert
      regenerateLastTurn.mockRejectedValueOnce(new Error('backend busy'))
      await act(async () => {
        btn.click()
        await Promise.resolve()
      })
      const errBadge = container.querySelector('[data-apsis-regenerate-error="true"]')
      expect(errBadge).not.toBeNull()
      expect(errBadge!.textContent).toContain('backend busy')

      act(() => {
        root.unmount()
      })
    })
  })

  it('H5: reads plugin:apsis-agent-profile/turn-versions projection, stamps data-apsis-superseded-turn="true" onto superseded assistant/process/tail rows only, and removes 100% on unmount', async () => {
    await withTestDom(async ({ doc }) => {
      // Verify payload normalizer handles both structured projection and legacy array
      expect(
        normalizeTurnVersionsPayload({
          versions: [
            {
              version: 1,
              turn: 1,
              replacedAt: '2026-12-01T08:00:00Z',
              startSeq: 2,
              endSeq: 5,
              assistantText: 'old reply v1',
            },
          ],
          supersededTurns: [1],
          lastTurnHasTools: false,
        }),
      ).toEqual({
        versions: [
          {
            version: 1,
            turn: 1,
            replacedAt: '2026-12-01T08:00:00Z',
            startSeq: 2,
            endSeq: 5,
            assistantText: 'old reply v1',
          },
        ],
        supersededTurns: [1],
        lastTurnHasTools: false,
      })

      expect(
        resolveSupersededTurnNumbers({
          supersededTurns: [1, 2],
          latestTurn: 2,
        }),
      ).toEqual([1])

      // Build realistic DSH chat flow DOM with turn 1 (superseded) & turn 2 (active)
      const flowRoot = doc.createElement('div')
      flowRoot.setAttribute('data-slot', 'conversation.chat.flow')
      doc.body.appendChild(flowRoot)

      const makeRow = (kind: string, turn: number) => {
        const el = doc.createElement('div')
        el.setAttribute('data-chat-flow-kind', kind)
        el.setAttribute('data-chat-turn', String(turn))
        flowRoot.appendChild(el)
        return el
      }

      const t1User = makeRow('user', 1)
      const t1Process = makeRow('turn-process', 1)
      const t1Assistant = makeRow('assistant-step', 1)
      const t1Tail = makeRow('turn-tail', 1)

      const t2Process = makeRow('turn-process', 2)
      const t2Assistant = makeRow('assistant-step', 2)
      const t2Tail = makeRow('turn-tail', 2)

      const slotContainer = doc.createElement('div')
      t2Tail.appendChild(slotContainer)
      const root = createRoot(slotContainer as unknown as Element)

      const projections = makeMutableProjectionHook({
        [TURN_VERSIONS_PROJECTION_KEY]: {
          versions: [
            {
              version: 1,
              turn: 1,
              replacedAt: '2026-12-01T08:00:00Z',
              startSeq: 2,
              endSeq: 5,
              assistantText: 'v1 archived',
            },
          ],
          supersededTurns: [1],
          lastTurnHasTools: false,
        },
      })

      const chatSnap = {
        timeline: { turnOrder: [1, 2] },
        locations: { getTurn: (turn: number) => (turn === 2 ? ['tail_2'] : ['tail_1']) },
        nodes: {
          get: (key: string) =>
            key === 'tail_2'
              ? { kind: 'turn-tail', data: { turn: 2, closing: { finalNode: { messageId: 'msg_2' } } } }
              : { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'msg_1' } } } },
        },
      }

      const RegenSlot = createApsisRegenerateActionSlot({
        getClients: () => ({
          agentProfile: {
            store: createStaticStore(null),
            regenerateLastTurn: vi.fn(async () => ({
              sessionId: 's_h5',
              startSeq: 6,
              endSeq: 9,
              versionIndex: 2,
              totalVersions: 2,
              previousVersions: [],
            })),
          },
        }),
        resolveT: () => tZh,
      })

      await act(async () => {
        root.render(
          createElement(RegenSlot, {
            sessionId: 's_h5',
            messageId: 'msg_2',
            useSession: makeSelectorHook({ running: false }),
            useChat: makeSelectorHook(chatSnap),
            useProjection: projections.useProjection,
          }),
        )
        await Promise.resolve()
      })

      // Turn 1 assistant/process/tail stamped `data-apsis-superseded-turn="true"`
      expect(t1Process.getAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe('true')
      expect(t1Assistant.getAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe('true')
      expect(t1Tail.getAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe('true')
      // Turn 1 user prompt and active Turn 2 rows MUST NOT be stamped
      expect(t1User.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)
      expect(t2Process.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)
      expect(t2Assistant.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)
      expect(t2Tail.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)

      // Pager immediately reflects version from projection
      expect(slotContainer.querySelector('[data-apsis-version-pager="true"]')?.textContent).toContain('2/2')

      // Unmount cleans 100% of stamped `data-apsis-superseded-turn` attributes
      act(() => {
        root.unmount()
      })
      expect(t1Process.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)
      expect(t1Assistant.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)
      expect(t1Tail.hasAttribute(SUPERSEDED_TURN_DOM_ATTR)).toBe(false)
    })
  })

  it('H7: renders muted aria-disabled regenerate button with bilingual explanation tooltip on tool turns while keeping < 1/2 > pager, and displays neutral notice on 409 APSIS_REGENERATE_TOOL_TURN_FORBIDDEN', async () => {
    expect(
      isRegenerateToolTurnForbiddenError({
        status: 409,
        code: REGENERATE_TOOL_TURN_FORBIDDEN_CODE,
        message: 'cannot regenerate tool turn',
      }),
    ).toBe(true)

    const toolChatSnap = {
      timeline: { turnOrder: [1, 2] },
      locations: {
        getTurn: (turn: number) => (turn === 2 ? ['proc_2', 'tail_2'] : ['tail_1']),
      },
      nodes: {
        get: (key: string) => {
          if (key === 'proc_2') {
            return { kind: 'turn-process', data: { turn: 2, toolCallCount: 2 } }
          }
          if (key === 'tail_2') {
            return { kind: 'turn-tail', data: { turn: 2, closing: { finalNode: { messageId: 'msg_tool_2' } } } }
          }
          return { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'msg_1' } } } }
        },
      },
    }
    expect(hasToolStepsInLastTurn(toolChatSnap)).toBe(true)

    await withTestDom(async ({ doc, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      // Case 1: lastTurnHasTools via projection (with archived version) -> button stays visible with
      // `aria-disabled="true"` + `data-disabled-reason="tools"`, click is no-op, hover/focus shows tooltip, < 2/2 > pager kept
      const plainChatSnap = {
        timeline: { turnOrder: [1, 2] },
        locations: { getTurn: (turn: number) => (turn === 2 ? ['tail_2'] : ['tail_1']) },
        nodes: {
          get: (key: string) =>
            key === 'tail_2'
              ? { kind: 'turn-tail', data: { turn: 2, closing: { finalNode: { messageId: 'msg_last' } } } }
              : { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'msg_old' } } } },
        },
      }
      const regenSpy = vi.fn(async () => {
        const err = new Error('HTTP 409: APSIS_REGENERATE_TOOL_TURN_FORBIDDEN') as Error & {
          status?: number
          code?: string
        }
        err.status = 409
        err.code = REGENERATE_TOOL_TURN_FORBIDDEN_CODE
        throw err
      })
      const RegenSlotZh = createApsisRegenerateActionSlot({
        getClients: () => ({
          agentProfile: {
            store: createStaticStore(null),
            regenerateLastTurn: regenSpy,
          },
        }),
        resolveT: () => tZh,
      })
      const RegenSlotEn = createApsisRegenerateActionSlot({
        getClients: () => ({
          agentProfile: {
            store: createStaticStore(null),
            regenerateLastTurn: regenSpy,
          },
        }),
        resolveT: () => tEn,
      })

      await act(async () => {
        root.render(
          createElement(RegenSlotZh, {
            sessionId: 's_h7_1',
            messageId: 'msg_last',
            useSession: makeSelectorHook({ running: false }),
            useChat: makeSelectorHook(plainChatSnap),
            useProjection: makeProjectionHook({
              [TURN_VERSIONS_PROJECTION_KEY]: {
                versions: [
                  {
                    version: 1,
                    replacedAt: '2026-12-01T08:00:00Z',
                    startSeq: 1,
                    endSeq: 3,
                    assistantText: 'prior version',
                  },
                ],
                supersededTurns: [],
                lastTurnHasTools: true,
              },
            }),
          }),
        )
        await Promise.resolve()
      })

      const blockedBtn1 = container.querySelector('[data-apsis-regenerate-btn="true"]')!
      expect(blockedBtn1).not.toBeNull()
      expect(blockedBtn1.getAttribute('aria-disabled')).toBe('true')
      expect(blockedBtn1.getAttribute('data-disabled-reason')).toBe('tools')
      expect((blockedBtn1 as unknown as { disabled?: boolean }).disabled).not.toBe(true)
      expect(container.querySelector('[data-apsis-version-pager="true"]')?.textContent).toContain('2/2')

      // Clicking aria-disabled tool-blocked button MUST be a clean no-op
      act(() => {
        blockedBtn1.click()
      })
      expect(regenSpy).not.toHaveBeenCalled()

      // Hovering reveals zh explanation capsule tooltip
      act(() => {
        blockedBtn1.dispatchEvent(
          createFakeEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
        )
      })
      const zhBlockedTooltip = doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')!
      expect(zhBlockedTooltip).not.toBeNull()
      expect(zhBlockedTooltip.getAttribute('role')).toBe('tooltip')
      expect(zhBlockedTooltip.textContent).toBe(tZh('chat.message.regenerateToolTurnDisabled'))
      act(() => {
        blockedBtn1.dispatchEvent(
          createFakeEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
        )
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()

      // Case 2: ChatSnapshot tool-call turn with zero prior versions -> stays visible muted with English tooltip on focus
      await act(async () => {
        root.render(
          createElement(RegenSlotEn, {
            sessionId: 's_h7_2',
            messageId: 'msg_tool_2',
            useSession: makeSelectorHook({ running: false }),
            useChat: makeSelectorHook(toolChatSnap),
            useProjection: makeProjectionHook({}),
          }),
        )
        await Promise.resolve()
      })
      const blockedBtn2 = container.querySelector('[data-apsis-regenerate-btn="true"]')!
      expect(blockedBtn2).not.toBeNull()
      expect(blockedBtn2.getAttribute('aria-disabled')).toBe('true')
      expect(blockedBtn2.getAttribute('data-disabled-reason')).toBe('tools')
      act(() => {
        blockedBtn2.click()
      })
      expect(regenSpy).not.toHaveBeenCalled()
      act(() => {
        blockedBtn2.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      const enBlockedTooltip = doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')!
      expect(enBlockedTooltip).not.toBeNull()
      expect(enBlockedTooltip.textContent).toBe(tEn('chat.message.regenerateToolTurnDisabled'))
      act(() => {
        blockedBtn2.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })

      // Case 3: Backend rejects with 409 APSIS_REGENERATE_TOOL_TURN_FORBIDDEN -> clear bilingual alert
      await act(async () => {
        root.render(
          createElement(ApsisRegenerateAction, {
            isLastTurn: true,
            running: false,
            hasTools: false,
            onRegenerate: regenSpy,
            t: tZh,
          }),
        )
        await Promise.resolve()
      })
      await act(async () => {
        container.querySelector('[data-apsis-regenerate-btn="true"]')!.click()
        await Promise.resolve()
      })
      const zhAlert = container.querySelector('[data-apsis-regenerate-error="true"]')!
      expect(zhAlert).not.toBeNull()
      expect(zhAlert.getAttribute('data-error-code')).toBe(REGENERATE_TOOL_TURN_FORBIDDEN_CODE)
      expect(zhAlert.textContent).toContain('工具调用')

      // Verify English neutral copy as well
      await act(async () => {
        root.render(
          createElement(ApsisRegenerateAction, {
            key: 'en-409',
            isLastTurn: true,
            running: false,
            hasTools: false,
            onRegenerate: regenSpy,
            t: tEn,
          }),
        )
        await Promise.resolve()
      })
      await act(async () => {
        container.querySelector('[data-apsis-regenerate-btn="true"]')!.click()
        await Promise.resolve()
      })
      const enAlert = container.querySelector('[data-apsis-regenerate-error="true"]')!
      expect(enAlert.getAttribute('data-error-code')).toBe(REGENERATE_TOOL_TURN_FORBIDDEN_CODE)
      expect(enAlert.textContent).toContain('invoked tools')

      act(() => {
        root.unmount()
      })
    })
  })

  it('W-07 + W-03: renders icon-only regenerate button with hover/focus capsule tooltip and portals archived preview card into [data-turn-tail] with zero DOM residue', async () => {
    await withTestDom(async ({ doc, win, createFakeEvent }) => {
      // Build realistic DSH turn-tail DOM structure: [data-turn-tail] > [data-clock="end"] > .actions
      const turnTail = doc.createElement('div')
      turnTail.setAttribute('data-turn-tail', 'true')
      const clockRow = doc.createElement('div')
      clockRow.setAttribute('data-clock', 'end')
      const actionsRow = doc.createElement('div')
      clockRow.appendChild(actionsRow)
      turnTail.appendChild(clockRow)
      doc.body.appendChild(turnTail)

      const root = createRoot(actionsRow as unknown as Element)

      await act(async () => {
        root.render(
          createElement(ApsisRegenerateAction, {
            isLastTurn: true,
            running: false,
            hasTools: false,
            previousVersions: [
              {
                version: 1,
                replacedAt: '2026-12-01T08:00:00Z',
                startSeq: 1,
                endSeq: 3,
                assistantText: '第一版历史回复，应当独立排布在 [data-turn-tail] 下方不遮挡正文。',
              },
            ],
            onRegenerate: vi.fn(async () => undefined),
            t: tZh,
          }),
        )
        await Promise.resolve()
      })

      // W-07: Icon-only button has empty visible textContent and preserves accessible label
      const btn = actionsRow.querySelector('[data-apsis-regenerate-btn="true"]')!
      expect(btn).not.toBeNull()
      expect((btn.textContent ?? '').trim()).toBe('')
      expect(btn.getAttribute('aria-label')).toBe(tZh('chat.message.regenerate'))
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()

      // Touch pointerdown + pointerover + focus MUST NOT display hover tooltip
      act(() => {
        btn.dispatchEvent(
          createFakeEvent('pointerdown', { bubbles: true, pointerType: 'touch' }),
        )
        btn.dispatchEvent(
          createFakeEvent('pointerover', { bubbles: true, pointerType: 'touch', relatedTarget: null }),
        )
        btn.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()
      act(() => {
        btn.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })

      // Position near bottom viewport edge -> tooltip flips to `data-side="top"`
      ;(win as unknown as { innerWidth: number; innerHeight: number }).innerWidth = 1280
      ;(win as unknown as { innerWidth: number; innerHeight: number }).innerHeight = 720
      ;(btn as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
        ({ left: 200, top: 670, right: 228, bottom: 698, width: 28, height: 28 } as DOMRect)

      // Mouse pointerover displays dark capsule tooltip in document.body flipped above button
      act(() => {
        btn.dispatchEvent(
          createFakeEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
        )
      })
      const tooltip = doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')!
      expect(tooltip).not.toBeNull()
      expect(tooltip.getAttribute('role')).toBe('tooltip')
      expect(tooltip.getAttribute('data-side')).toBe('top')
      expect(tooltip.textContent).toBe(tZh('chat.message.regenerate'))

      // Capture scroll dismisses tooltip cleanly so it never floats detached
      act(() => {
        win.dispatchEvent(createFakeEvent('scroll', { bubbles: false }))
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()

      // Keyboard focus opens tooltip; window resize dismisses it
      act(() => {
        btn.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).not.toBeNull()
      act(() => {
        win.dispatchEvent(createFakeEvent('resize', { bubbles: false }))
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()

      // Pointer leave dismisses tooltip cleanly
      act(() => {
        btn.dispatchEvent(
          createFakeEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
        )
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).not.toBeNull()
      act(() => {
        btn.dispatchEvent(
          createFakeEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
        )
      })
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()

      // In-place replacement: clicking '<' inserts frameless preview host at top of [data-turn-tail]
      // (above [data-clock="end"]), NOT inside [data-clock="end"] and NOT as a bottom popup card.
      const prevBtn = actionsRow.querySelector('[data-apsis-version-prev="true"]')!
      act(() => {
        prevBtn.click()
      })
      const previewHost = turnTail.querySelector('[data-apsis-version-preview-host="true"]')!
      expect(previewHost).not.toBeNull()
      expect(previewHost.parentNode).toBe(turnTail)
      expect(turnTail.firstChild).toBe(previewHost)
      expect(clockRow.querySelector('[data-apsis-version-preview="true"]')).toBeNull()
      const inlinePreview = previewHost.querySelector('[data-apsis-version-preview="true"]')!
      expect(inlinePreview).not.toBeNull()
      expect(inlinePreview.getAttribute('data-apsis-version-inline-reply')).toBe('true')
      expect(inlinePreview.textContent).toContain('第一版历史回复')

      // Returning to latest via '>' removes host cleanly (zero DOM residue)
      act(() => {
        actionsRow.querySelector('[data-apsis-version-next="true"]')!.click()
      })
      expect(turnTail.querySelector('[data-apsis-version-preview-host="true"]')).toBeNull()

      // Re-open preview and unmount -> host is ALSO cleaned with zero DOM residue
      act(() => {
        prevBtn.click()
      })
      expect(turnTail.querySelector('[data-apsis-version-preview-host="true"]')).not.toBeNull()
      act(() => {
        root.unmount()
      })
      expect(turnTail.querySelector('[data-apsis-version-preview-host="true"]')).toBeNull()
      expect(doc.body.querySelector('[data-apsis-regenerate-tooltip="true"]')).toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Four Prism Reading Micro-Interactions
// ---------------------------------------------------------------------------

describe('5a. ink-fade.ts: CSS.highlights 3-tier ink fade-in, 0fps auto-drain & reduced-motion no-op', () => {
  function createMockHighlightEnv() {
    class MockHighlight implements HighlightSetLike {
      readonly items = new Set<AbstractRange>()
      add(range: AbstractRange) {
        this.items.add(range)
        return this
      }
      clear() {
        this.items.clear()
      }
      get size() {
        return this.items.size
      }
    }
    const map = new Map<string, HighlightSetLike>()
    const registry: HighlightRegistryLike = {
      set(name, highlight) {
        map.set(name, highlight)
      },
      delete(name) {
        return map.delete(name)
      },
      get(name) {
        return map.get(name)
      },
    }
    return { map, registry, MockHighlight }
  }

  it('progresses spans through apsis-ink-1 -> 2 -> 3 and drains to 0fps cleanly', () => {
    vi.useFakeTimers()
    withTestDom(({ doc }) => {
      const { map, registry, MockHighlight } = createMockHighlightEnv()
      const controller = createInkFadeController({
        stepIntervalMs: 50,
        reducedMotion: false,
        registry,
        HighlightCtor: MockHighlight,
        createRange: () => doc.createRange(),
      })

      expect(controller.isEnabled()).toBe(true)
      expect(controller.isRunning()).toBe(false)

      const p = doc.createElement('p')
      const textNode = doc.createTextNode('水墨淡入测试')
      p.appendChild(textNode)
      doc.body.appendChild(p)

      // Track newly arrived text span
      const added = controller.trackTextNode(textNode as unknown as Text)
      expect(added).toBe(6)
      expect(controller.isRunning()).toBe(true)
      expect(controller.getBucketCounts()).toEqual([1, 0, 0])
      expect(map.has(INK_FADE_HIGHLIGHT_NAMES[0])).toBe(true)

      // Advance 1 step -> tier 2
      vi.advanceTimersByTime(50)
      expect(controller.getBucketCounts()).toEqual([0, 1, 0])
      expect(map.has('apsis-ink-2')).toBe(true)
      expect(map.has('apsis-ink-1')).toBe(false)

      // Advance 1 step -> tier 3
      vi.advanceTimersByTime(50)
      expect(controller.getBucketCounts()).toEqual([0, 0, 1])
      expect(map.has('apsis-ink-3')).toBe(true)

      // Advance 1 step -> released & timer auto-stopped (strictly 0fps idle)
      vi.advanceTimersByTime(50)
      expect(controller.getActiveCount()).toBe(0)
      expect(controller.isRunning()).toBe(false)
      expect(map.size).toBe(0)

      // Immediate endStream() purge mid-fade
      textNode.data = '水墨淡入测试新增'
      expect(controller.trackTextNode(textNode as unknown as Text)).toBe(2)
      expect(controller.getActiveCount()).toBe(1)
      controller.endStream()
      expect(controller.getActiveCount()).toBe(0)
      expect(controller.isRunning()).toBe(false)
      expect(map.size).toBe(0)

      controller.dispose()
    })
  })

  it('degrades to safe no-op when CSS.highlights is unavailable or prefers-reduced-motion is enabled', () => {
    withTestDom(({ doc }) => {
      const textNode = doc.createTextNode('hello')
      doc.body.appendChild(textNode)

      const noApi = createInkFadeController({ registry: null, HighlightCtor: null })
      expect(noApi.isEnabled()).toBe(false)
      expect(noApi.registerSpan(textNode as unknown as Text, 0, 5)).toBe(false)
      expect(noApi.isRunning()).toBe(false)

      const { map, registry, MockHighlight } = createMockHighlightEnv()
      const reduced = createInkFadeController({
        reducedMotion: true,
        registry,
        HighlightCtor: MockHighlight,
      })
      expect(reduced.isEnabled()).toBe(false)
      expect(reduced.registerSpan(textNode as unknown as Text, 0, 5)).toBe(false)
      expect(map.size).toBe(0)
    })
  })
})

describe('5b. long-code-fold.ts: >=48-line manual sticky folding, scroll compensation & zero-residue dispose', () => {
  it('computes exact scrollTop compensation without viewport jumps on collapse and expand', () => {
    // Top of block visible in viewport -> keep scrollTop unchanged
    expect(
      computeFoldScrollTopCompensation({
        beforeScrollTop: 400,
        blockTopInViewport: 120,
        beforeHeight: 1200,
        afterHeight: 360,
      }),
    ).toBe(400)

    // Block completely above viewport -> shift scrollTop by exact heightDelta (-840)
    expect(
      computeFoldScrollTopCompensation({
        beforeScrollTop: 1800,
        blockTopInViewport: -1400,
        beforeHeight: 1200,
        afterHeight: 360,
      }),
    ).toBe(960)

    // Mid-block collapse (scrolled 500px into a 1200px block -> collapsing to 360px shifts by -500px, landing cleanly at block top)
    expect(
      computeFoldScrollTopCompensation({
        beforeScrollTop: 900,
        blockTopInViewport: -500,
        beforeHeight: 1200,
        afterHeight: 360,
      }),
    ).toBe(400)

    // Expanding block whose top is above viewport shifts scrollTop down by +heightDelta
    expect(
      computeFoldScrollTopCompensation({
        beforeScrollTop: 600,
        blockTopInViewport: -120,
        beforeHeight: 360,
        afterHeight: 1200,
      }),
    ).toBe(1440)
  })

  it('mounts fold bar only on completed >=48-line blocks, compensates scrollTop, and cleans up 100% on dispose', () => {
    withTestDom(({ doc }) => {
      expect(LONG_CODE_FOLD_MIN_LINES).toBe(48)

      const scrollPort = doc.createElement('div')
      scrollPort.setAttribute('data-conversation-scroll', '')
      scrollPort.scrollTop = 900
      scrollPort.rectTop = 0
      scrollPort.rectHeight = 800
      scrollPort.scrollHeight = 3000
      scrollPort.clientHeight = 800
      doc.body.appendChild(scrollPort)

      const makeCodeBlock = (lines: number, streaming = false) => {
        const block = doc.createElement('div')
        block.className = 'md-code-block'
        if (streaming) block.setAttribute('data-streaming', 'true')
        const banner = doc.createElement('div')
        banner.setAttribute('data-code-block-banner', '')
        banner.textContent = 'typescript'
        const content = doc.createElement('div')
        content.setAttribute('data-code-block-content', '')
        const pre = doc.createElement('pre')
        const code = doc.createElement('code')
        code.textContent = Array.from({ length: lines }, (_, i) => `const line${i} = ${i}`).join('\n')
        pre.appendChild(code)
        content.appendChild(pre)
        block.appendChild(banner)
        block.appendChild(content)
        scrollPort.appendChild(block)
        return { block, content, banner }
      }

      const shortBlock = makeCodeBlock(47, false)
      const streamingBlock = makeCodeBlock(60, true)
      const longBlock = makeCodeBlock(56, false)
      longBlock.block.rectTop = -500
      longBlock.block.rectHeight = 1200

      expect(countCodeBlockLines(shortBlock.block as unknown as Element)).toBe(47)
      expect(countCodeBlockLines(longBlock.block as unknown as Element)).toBe(56)

      const manager = attachLongCodeFoldManager(scrollPort as unknown as Element, {
        scrollContainer: scrollPort as unknown as HTMLElement,
        t: tZh,
      })

      // Only the completed 56-line block is enhanced; short (47) & streaming (60) are untouched
      expect(manager.getMountedCount()).toBe(1)
      expect(shortBlock.block.querySelector('[data-apsis-code-fold-bar="true"]')).toBeNull()
      expect(streamingBlock.block.querySelector('[data-apsis-code-fold-bar="true"]')).toBeNull()

      const foldBtn = longBlock.block.querySelector('[data-apsis-code-fold-toggle="true"]')!
      expect(foldBtn).not.toBeNull()
      expect(foldBtn.textContent).toBe(tZh('code.fold.collapse', { lines: 56 }))

      // Simulate height shrinking on collapse when clicking fold button
      const origSetAttr = longBlock.block.setAttribute.bind(longBlock.block)
      longBlock.block.setAttribute = (name: string, val: string) => {
        origSetAttr(name, val)
        if (name === 'data-apsis-code-folded') {
          longBlock.block.rectHeight = val === 'true' ? 360 : 1200
        }
      }

      foldBtn.click()
      expect(longBlock.block.getAttribute('data-apsis-code-folded')).toBe('true')
      expect(longBlock.content.getAttribute('data-apsis-code-content-folded')).toBe('true')
      expect(longBlock.content.querySelector('[data-apsis-code-fold-fade="true"]')).not.toBeNull()
      expect(foldBtn.textContent).toBe(tZh('code.fold.expand', { lines: 56 }))
      // Native banner remains intact and unobstructed
      expect(longBlock.banner.isConnected).toBe(true)
      // scrollTop compensated from 900 -> 400 (mid-block collapse)
      expect(scrollPort.scrollTop).toBe(400)

      // Dispose removes 100% of injected DOM & attributes
      manager.dispose()
      expect(manager.getMountedCount()).toBe(0)
      expect(longBlock.block.querySelector('[data-apsis-code-fold-bar="true"]')).toBeNull()
      expect(longBlock.content.querySelector('[data-apsis-code-fold-fade="true"]')).toBeNull()
      expect(longBlock.block.hasAttribute('data-apsis-code-fold-enhanced')).toBe(false)
      expect(longBlock.block.hasAttribute('data-apsis-code-folded')).toBe(false)

      // UX-3: defaultFolded=true starts completed >=48-line blocks folded and expands on click
      const foldedMgr = attachLongCodeFoldManager(scrollPort as unknown as Element, {
        scrollContainer: scrollPort as unknown as HTMLElement,
        defaultFolded: true,
        t: tZh,
      })
      expect(longBlock.block.getAttribute('data-apsis-code-folded')).toBe('true')
      expect(longBlock.content.getAttribute('data-apsis-code-content-folded')).toBe('true')
      const expandBtn = longBlock.block.querySelector('[data-apsis-code-fold-toggle="true"]')!
      expect(expandBtn.textContent).toBe(tZh('code.fold.expand', { lines: 56 }))
      expandBtn.click()
      expect(longBlock.block.getAttribute('data-apsis-code-folded')).toBe('false')
      expect(longBlock.content.getAttribute('data-apsis-code-content-folded')).toBeNull()
      foldedMgr.dispose()
    })
  })

  it('ignores telemetry text/tooltip mutations without full-shell rescans and reads O(1) line hints incrementally', () => {
    withTestDom(({ doc }) => {
      const shell = doc.createElement('div')
      doc.body.appendChild(shell)

      const existingBlock = doc.createElement('div')
      existingBlock.className = 'md-code-block'
      existingBlock.setAttribute('data-apsis-code-lines-hint', '64')
      const content = doc.createElement('div')
      content.setAttribute('data-code-block-content', '')
      const pre = doc.createElement('pre')
      const code = doc.createElement('code')
      code.textContent = 'short fallback text'
      pre.appendChild(code)
      content.appendChild(pre)
      existingBlock.appendChild(content)
      shell.appendChild(existingBlock)

      // O(1) hint beats scanning textContent
      expect(countCodeBlockLines(existingBlock as unknown as Element)).toBe(64)

      const origMO = globalThis.MutationObserver
      const origRaf = globalThis.requestAnimationFrame
      let observerCb: ((records: MutationRecord[]) => void) | null = null
      class FakeMutationObserver {
        constructor(cb: (records: MutationRecord[]) => void) {
          observerCb = cb
        }
        observe() {}
        disconnect() {
          observerCb = null
        }
        takeRecords() {
          return []
        }
      }
      globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver
      globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame

      try {
        const manager = attachLongCodeFoldManager(shell as unknown as Element, { t: tZh })
        expect(manager.getMountedCount()).toBe(1)

        const shellQsaSpy = vi.spyOn(shell, 'querySelectorAll')
        const readoutSpan = doc.createElement('span')
        const readoutText = doc.createTextNode('388 ly')
        readoutSpan.appendChild(readoutText)
        shell.appendChild(readoutSpan)

        // 1. Telemetry childList Text replacement must trigger ZERO full-shell scans
        observerCb?.([
          {
            type: 'childList',
            target: readoutSpan as unknown as Node,
            addedNodes: [readoutText] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
          } as unknown as MutationRecord,
        ])
        expect(shellQsaSpy).not.toHaveBeenCalled()

        // 2. Non-code tooltip mount must NOT trigger full-shell scan
        const tooltip = doc.createElement('div')
        const tipTitle = doc.createElement('span')
        tipTitle.textContent = 'Planet Tooltip'
        tooltip.appendChild(tipTitle)
        shell.appendChild(tooltip)
        observerCb?.([
          {
            type: 'childList',
            target: shell as unknown as Node,
            addedNodes: [tooltip] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
          } as unknown as MutationRecord,
        ])
        expect(shellQsaSpy).not.toHaveBeenCalled()

        // 3. Own injected fold bar mutation is ignored cleanly
        const ownBar = existingBlock.querySelector('[data-apsis-code-fold-bar="true"]')!
        observerCb?.([
          {
            type: 'childList',
            target: existingBlock as unknown as Node,
            addedNodes: [ownBar] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
          } as unknown as MutationRecord,
        ])
        expect(shellQsaSpy).not.toHaveBeenCalled()

        // 4. Newly inserted floating window containing a >=48-line block is enhanced incrementally
        const floatWin = doc.createElement('section')
        const newBlock = doc.createElement('div')
        newBlock.className = 'md-code-block'
        newBlock.setAttribute('data-apsis-code-lines-hint', '92')
        const newContent = doc.createElement('div')
        newContent.setAttribute('data-code-block-content', '')
        newContent.appendChild(doc.createElement('pre'))
        newBlock.appendChild(newContent)
        floatWin.appendChild(newBlock)
        shell.appendChild(floatWin)
        observerCb?.([
          {
            type: 'childList',
            target: shell as unknown as Node,
            addedNodes: [floatWin] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
          } as unknown as MutationRecord,
        ])
        expect(shellQsaSpy).not.toHaveBeenCalled()
        expect(manager.getMountedCount()).toBe(2)
        expect(newBlock.getAttribute('data-apsis-code-lines')).toBe('92')

        manager.dispose()
      } finally {
        globalThis.MutationObserver = origMO
        globalThis.requestAnimationFrame = origRaf
      }
    })
  })
})

describe('5c. ApsisEdgeOutline: >=3 turns visibility, Alt+ArrowUp/Down guards & 720ms sonar pulse', () => {
  it('stays hidden under 3 turns and renders ticks + directory at >=3 turns', () => {
    expect(MIN_EDGE_OUTLINE_TURNS).toBe(3)
    expect(SONAR_PULSE_DURATION_MS).toBe(720)

    const twoTurnsHtml = renderToStaticMarkup(
      createElement(ApsisEdgeOutline, {
        items: [
          { turn: 1, prompt: 'First' },
          { turn: 2, prompt: 'Second' },
        ],
        t: tZh,
      }),
    )
    expect(twoTurnsHtml).toBe('')

    const threeTurnsHtml = renderToStaticMarkup(
      createElement(ApsisEdgeOutline, {
        items: [
          { turn: 1, prompt: 'First question' },
          { turn: 2, prompt: 'Second question' },
          { turn: 3, prompt: 'Third question' },
        ],
        activeTurn: 2,
        t: tEn,
      }),
    )
    expect(threeTurnsHtml).toContain('data-apsis-edge-outline="true"')
    expect(threeTurnsHtml).toContain('data-active-index="1"')
    expect(threeTurnsHtml).toContain(tEn('outline.title'))
    expect(threeTurnsHtml).toContain(tEn('outline.shortcut'))
  })

  it('guards Alt+ArrowUp/Down against IME, modals, popovers, and .xterm while driving smooth scroll + sonar pulse', () => {
    vi.useFakeTimers()
    withTestDom(({ doc, win, createFakeEvent }) => {
      const xterm = doc.createElement('div')
      xterm.className = 'xterm'
      const xtermInput = doc.createElement('textarea')
      xterm.appendChild(xtermInput)
      doc.body.appendChild(xterm)

      // Guard checks
      const imeEvent = createFakeEvent('keydown', { key: 'ArrowUp', altKey: true, isComposing: true })
      expect(shouldHandleEdgeOutlineShortcut(imeEvent as unknown as KeyboardEvent, doc as unknown as Document)).toBe(false)

      const xtermEvent = createFakeEvent('keydown', { key: 'ArrowUp', altKey: true })
      xtermEvent.target = xtermInput
      expect(shouldHandleEdgeOutlineShortcut(xtermEvent as unknown as KeyboardEvent, doc as unknown as Document)).toBe(false)

      // Mount outline with 3 turn DOM elements
      const turnEls = [1, 2, 3].map(turn => {
        const el = doc.createElement('div')
        el.setAttribute('data-turn', String(turn))
        doc.body.appendChild(el)
        return el
      })

      const onJump = vi.fn()
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(
          createElement(ApsisEdgeOutline, {
            items: [
              { turn: 1, prompt: 'Turn 1' },
              { turn: 2, prompt: 'Turn 2' },
              { turn: 3, prompt: 'Turn 3' },
            ],
            onJumpToTurn: onJump,
            reducedMotion: false,
            t: tZh,
          }),
        )
      })

      // Starts on last index (2); Alt+ArrowUp jumps to index 1 (turn 2) with sonar pulse
      const altUp = createFakeEvent('keydown', { key: 'ArrowUp', altKey: true })
      altUp.target = doc.body
      act(() => {
        win.dispatchEvent(altUp)
      })
      expect(altUp.defaultPrevented).toBe(true)
      expect(onJump).toHaveBeenLastCalledWith({ turn: 2, prompt: 'Turn 2' }, 1)
      expect(turnEls[1]!.scrolledIntoViewCount).toBe(1)
      expect(turnEls[1]!.getAttribute('data-apsis-sonar')).toBe('true')

      // Sonar pulse cleans up automatically after 720ms
      vi.advanceTimersByTime(SONAR_PULSE_DURATION_MS)
      expect(turnEls[1]!.hasAttribute('data-apsis-sonar')).toBe(false)

      // Open modal blocks Alt+ArrowDown
      const modal = doc.createElement('div')
      modal.setAttribute('aria-modal', 'true')
      doc.body.appendChild(modal)
      const blockedDown = createFakeEvent('keydown', { key: 'ArrowDown', altKey: true })
      blockedDown.target = doc.body
      act(() => {
        win.dispatchEvent(blockedDown)
      })
      expect(blockedDown.defaultPrevented).toBe(false)
      expect(onJump).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    })
  })

  it('M16: resolves DSH data-chat-anchor-key & data-chat-flow-kind="user"[data-chat-turn] anchors and never falls back to [data-turn-tail]', () => {
    vi.useFakeTimers()
    withTestDom(({ doc }) => {
      const anchorEl = doc.createElement('div')
      anchorEl.setAttribute('data-chat-anchor-key', 'turn-1-anchor')
      doc.body.appendChild(anchorEl)

      const userTurn2El = doc.createElement('div')
      userTurn2El.setAttribute('data-chat-flow-kind', 'user')
      userTurn2El.setAttribute('data-chat-turn', '2')
      doc.body.appendChild(userTurn2El)

      const tailOnlyTurn3El = doc.createElement('div')
      tailOnlyTurn3El.setAttribute('data-turn-tail', '3')
      doc.body.appendChild(tailOnlyTurn3El)

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(
          createElement(ApsisEdgeOutline, {
            items: [
              { turn: 1, anchorKey: 'turn-1-anchor', prompt: 'Turn 1' },
              { turn: 2, prompt: 'Turn 2' },
              { turn: 3, prompt: 'Turn 3' },
            ],
            reducedMotion: false,
            t: tZh,
          }),
        )
      })

      // Clicking turn 1 (index 0) jumps to [data-chat-anchor-key="turn-1-anchor"]
      act(() => {
        container.querySelector('[data-apsis-outline-item="0"]')!.click()
      })
      expect(anchorEl.scrolledIntoViewCount).toBe(1)
      expect(anchorEl.getAttribute('data-apsis-sonar')).toBe('true')

      // Clicking turn 2 (index 1) jumps to [data-chat-flow-kind="user"][data-chat-turn="2"]
      act(() => {
        container.querySelector('[data-apsis-outline-item="1"]')!.click()
      })
      expect(userTurn2El.scrolledIntoViewCount).toBe(1)

      // Clicking turn 3 (index 2) MUST NOT fall back to [data-turn-tail="3"]
      act(() => {
        container.querySelector('[data-apsis-outline-item="2"]')!.click()
      })
      expect(tailOnlyTurn3El.scrolledIntoViewCount).toBe(0)
      expect(tailOnlyTurn3El.hasAttribute('data-apsis-sonar')).toBe(false)

      vi.advanceTimersByTime(SONAR_PULSE_DURATION_MS)
      act(() => {
        root.unmount()
      })
    })
  })
})

describe('5d. ApsisAmbientAura: zero-toast tri-state glow, aria-live & done auto-fade', () => {
  it('renders idle/warn/danger/done with polite aria-live and auto-fades done back to idle', () => {
    vi.useFakeTimers()
    expect(AMBIENT_AURA_DONE_FADE_MS).toBe(1800)

    const warnHtml = renderToStaticMarkup(
      createElement(ApsisAmbientAura, { state: 'warn', t: tZh }),
    )
    expect(warnHtml).toContain('data-aura-state="warn"')
    expect(warnHtml).toContain('aria-live="polite"')
    expect(warnHtml).toContain(tZh('aura.warn'))

    const dangerHtml = renderToStaticMarkup(
      createElement(ApsisAmbientAura, { state: 'danger', t: tEn }),
    )
    expect(dangerHtml).toContain('data-aura-state="danger"')
    expect(dangerHtml).toContain(tEn('aura.danger'))

    withTestDom(({ doc }) => {
      const onDoneAutoFade = vi.fn()
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      act(() => {
        root.render(
          createElement(ApsisAmbientAura, {
            state: 'done',
            doneAutoFadeMs: 900,
            onDoneAutoFade,
            t: tZh,
          }),
        )
      })

      const auraEl = container.querySelector('[data-apsis-ambient-aura="true"]')!
      expect(auraEl.getAttribute('data-aura-state')).toBe('done')
      expect(auraEl.textContent).toContain(tZh('aura.done'))

      act(() => {
        vi.advanceTimersByTime(900)
      })
      expect(auraEl.getAttribute('data-aura-state')).toBe('idle')
      expect(onDoneAutoFade).toHaveBeenCalledTimes(1)

      // Transitioning from 'done' to 'warn' before timeout cancels auto-fade cleanly
      act(() => {
        root.render(
          createElement(ApsisAmbientAura, {
            state: 'done',
            doneAutoFadeMs: 900,
            onDoneAutoFade,
            t: tZh,
          }),
        )
      })
      act(() => {
        vi.advanceTimersByTime(400)
        root.render(
          createElement(ApsisAmbientAura, {
            state: 'warn',
            doneAutoFadeMs: 900,
            onDoneAutoFade,
            t: tZh,
          }),
        )
        vi.advanceTimersByTime(1000)
      })
      expect(auraEl.getAttribute('data-aura-state')).toBe('warn')
      expect(onDoneAutoFade).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Unified Slot Registrar (`registerBatch2PrismSlots`)
// ---------------------------------------------------------------------------

describe('6. registerBatch2PrismSlots: slot registration, priority, reverse-order idempotent dispose', () => {
  it('registers all 4 Batch 2 Prism slots cleanly via inject and disposes in reverse order idempotently', () => {
    expect(BATCH2_PRISM_SLOT_NAMES).toEqual([
      'conversation.input.model',
      'conversation.input.permission',
      'conversation.composer.dock',
      'conversation.chat.assistant-actions',
    ])

    const registered: Array<{ name: string; id?: string; priority?: number; locale?: string }> = []
    const injectedNames: string[] = []
    const disposeOrder: string[] = []

    const dispose = registerBatch2PrismSlots(
      {
        slots: {
          inject(slotName, cb) {
            injectedNames.push(slotName)
            const innerDispose = cb()
            return () => {
              innerDispose()
              disposeOrder.push(`inject:${slotName}`)
            }
          },
          register(options) {
            registered.push({
              name: options.name,
              id: options.id,
              priority: options.priority,
              locale: options.locale,
            })
            return () => {
              disposeOrder.push(`reg:${options.name}`)
            }
          },
        },
      },
      { resolveT: () => tZh },
    )

    expect(injectedNames).toEqual([...BATCH2_PRISM_SLOT_NAMES])
    expect(registered).toEqual([
      {
        name: 'conversation.input.model',
        id: undefined,
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      {
        name: 'conversation.input.permission',
        id: undefined,
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      {
        name: 'conversation.composer.dock',
        id: 'apsis-context-vial',
        priority: undefined,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      {
        name: 'conversation.chat.assistant-actions',
        id: 'apsis-regenerate',
        priority: undefined,
        locale: APSIS_SHELL_LOCALE_NS,
      },
    ])

    // First dispose unregisters in exact reverse order
    dispose()
    expect(disposeOrder).toEqual([
      'reg:conversation.chat.assistant-actions',
      'inject:conversation.chat.assistant-actions',
      'reg:conversation.composer.dock',
      'inject:conversation.composer.dock',
      'reg:conversation.input.permission',
      'inject:conversation.input.permission',
      'reg:conversation.input.model',
      'inject:conversation.input.model',
    ])

    // Second dispose is strictly idempotent
    const countAfterFirst = disposeOrder.length
    dispose()
    expect(disposeOrder.length).toBe(countAfterFirst)
  })
})
