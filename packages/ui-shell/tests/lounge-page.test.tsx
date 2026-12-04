import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostObservable } from '../src/client/chat/apsis-stores.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisLoungePage,
  createMockLoungeAdapter,
  getLoungeAvatarInitial,
  LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY,
  LOUNGE_MOCK_FIXED_NOW_MS,
  LoungeComposer,
  LoungeHeader,
  MemberAvatarStack,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeDeepLinkEnvelope,
  type LoungeRelayPhase,
  type LoungeSnapshot,
  type MockLoungeAdapterOptions,
} from '../src/client/lounge/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const streamCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeMessageStream.module.css',
)
const headerCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeHeader.module.css',
)
const sharedCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeShared.module.css',
)
const roomListCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeRoomList.module.css',
)
const relayBarCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeRelayBar.module.css',
)

const tEn = createShellTranslator('en')
const tZh = createShellTranslator('zh')

// ---------------------------------------------------------------------------
// Pure-Node interactive DOM harness (no jsdom dependency, supports React 19)
// ---------------------------------------------------------------------------

interface FakeEventInit {
  readonly bubbles?: boolean
  readonly cancelable?: boolean
  readonly key?: string
  readonly code?: string
  readonly keyCode?: number
  readonly isComposing?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
  readonly relatedTarget?: unknown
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
  key: string
  code: string
  keyCode: number
  isComposing: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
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
    key: init?.key ?? '',
    code: init?.code ?? '',
    keyCode: init?.keyCode ?? 0,
    isComposing: Boolean(init?.isComposing),
    ctrlKey: Boolean(init?.ctrlKey),
    altKey: Boolean(init?.altKey),
    shiftKey: Boolean(init?.shiftKey),
    metaKey: Boolean(init?.metaKey),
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
        const prefixEqIdx = body.indexOf('^=')
        const eqIdx = body.indexOf('=')
        if (prefixEqIdx !== -1) {
          const name = body.slice(0, prefixEqIdx).trim()
          let expected = body.slice(prefixEqIdx + 2).trim()
          if (
            (expected.startsWith('"') && expected.endsWith('"')) ||
            (expected.startsWith("'") && expected.endsWith("'"))
          ) {
            expected = expected.slice(1, -1)
          }
          const actual = el.getAttribute(name)
          if (actual === null || !actual.startsWith(expected)) return false
        } else if (eqIdx === -1) {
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
    get selectedIndex(): number {
      return this.options.findIndex(opt => opt.value === this._value)
    }
    set selectedIndex(idx: number) {
      const opt = this.options[idx]
      if (opt) this.value = opt.value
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
    getAttributeNames(): string[] {
      return [...this.attributes.keys()]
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
    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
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
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        const prev = this._checked
        const tracker = (this as unknown as { _valueTracker?: { setValue(v: string): void } })
          ._valueTracker
        this._checked = !prev
        if (tracker) tracker.setValue(String(prev))
      }
      const clickEvt = createFakeEvent('click', { bubbles: true, cancelable: true })
      this.dispatchEvent(clickEvt)
      if (!clickEvt.defaultPrevented && this.tagName === 'BUTTON' && this.type === 'submit') {
        const form = this.closest('form')
        if (form) {
          form.dispatchEvent(createFakeEvent('submit', { bubbles: true, cancelable: true }))
        }
      }
    }
    getBoundingClientRect() {
      return { left: 100, top: 80, width: 200, height: 32, right: 300, bottom: 112 }
    }
  }

  const storageMap = new Map<string, string>()
  const fakeLocalStorage = {
    getItem(key: string): string | null {
      return storageMap.has(key) ? storageMap.get(key)! : null
    },
    setItem(key: string, value: string): void {
      storageMap.set(key, String(value))
    },
    removeItem(key: string): void {
      storageMap.delete(key)
    },
    clear(): void {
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
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        localStorage: fakeLocalStorage,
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
        addEventListener(type: string, fn: (e: FakeEvent) => void) {
          let set = winListeners.get(type)
          if (!set) {
            set = new Set()
            winListeners.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(type: string, fn: (e: FakeEvent) => void) {
          winListeners.get(type)?.delete(fn)
        },
        dispatchEvent(evt: FakeEvent) {
          const set = winListeners.get(evt.type)
          if (set) {
            for (const fn of [...set]) fn(evt)
          }
          return !evt.defaultPrevented
        },
        getComputedStyle: () => ({
          color: 'rgb(235, 233, 227)',
          getPropertyValue: () => '',
        }),
        matchMedia: (query: string) => ({
          // Use reduced-motion in headless Node DOM so ThinkingOrb/BorderBeam mount cleanly with zero rAF timers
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

  const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!

  function changeInputValue(el: FakeElement, nextValue: string, caret?: number): void {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    const pos = caret ?? nextValue.length
    el.setSelectionRange(pos, pos)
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

  function dispatchKeyDown(el: FakeElement, init: FakeEventInit): FakeEvent {
    const evt = createFakeEvent('keydown', { bubbles: true, cancelable: true, ...init })
    el.dispatchEvent(evt)
    return evt
  }

  return {
    doc,
    win,
    localStorage: fakeLocalStorage,
    FakeNode,
    FakeElement,
    changeInputValue,
    changeSelectValue,
    dispatchKeyDown,
    dispatchWindowKeyDown(init: FakeEventInit) {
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
): Promise<T> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevNode = g.Node
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element
  const prevHTMLInputElement = g.HTMLInputElement
  const prevHTMLTextAreaElement = g.HTMLTextAreaElement
  const prevHTMLSelectElement = g.HTMLSelectElement
  const prevHTMLButtonElement = g.HTMLButtonElement
  const prevHTMLFormElement = g.HTMLFormElement

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.Node = env.FakeNode
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.HTMLInputElement = env.FakeElement
  g.HTMLTextAreaElement = env.FakeElement
  g.HTMLSelectElement = env.FakeElement
  g.HTMLButtonElement = env.FakeElement
  g.HTMLFormElement = env.FakeElement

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
    g.Node = prevNode
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
    g.HTMLInputElement = prevHTMLInputElement
    g.HTMLTextAreaElement = prevHTMLTextAreaElement
    g.HTMLSelectElement = prevHTMLSelectElement
    g.HTMLButtonElement = prevHTMLButtonElement
    g.HTMLFormElement = prevHTMLFormElement
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function createDeepLinkSubject(initial: LoungeDeepLinkEnvelope | null = null): {
  readonly observable: HostObservable<LoungeDeepLinkEnvelope | null>
  push(next: LoungeDeepLinkEnvelope | null): void
} {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    push(next) {
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
  }
}

const activeAdapters: LoungeAdapter[] = []

function makeAdapter(options: MockLoungeAdapterOptions = {}): LoungeAdapter {
  const adapter = createMockLoungeAdapter({
    initialLocale: 'en',
    nowMs: LOUNGE_MOCK_FIXED_NOW_MS,
    ...options,
  })
  activeAdapters.push(adapter)
  return adapter
}

/** Wraps a mock adapter so tests can override room1's relay phase on demand for FX mutex verification. */
function makeControllablePhaseAdapter(): {
  readonly adapter: LoungeAdapter
  setPhase(phase: LoungeRelayPhase): void
} {
  const base = makeAdapter({ scenario: 'active-chat' })
  let overridePhase: LoungeRelayPhase | null = null
  let cachedSnap: LoungeSnapshot | null = null
  let lastBaseSnap: LoungeSnapshot | null = null
  const listeners = new Set<() => void>()

  const computeSnap = (): LoungeSnapshot => {
    const raw = base.state.getSnapshot()
    if (overridePhase === null) return raw
    if (cachedSnap && lastBaseSnap === raw) return cachedSnap
    lastBaseSnap = raw
    const phase = overridePhase
    const isIdle = phase === 'idle'
    const rooms = raw.rooms.map((room, idx) =>
      idx === 0
        ? {
            ...room,
            relay: {
              ...room.relay,
              phase,
              thinkingAgentId: isIdle ? null : 'researcher',
              activeSpeakerName: isIdle ? null : 'Researcher',
              activeAttemptId: phase === 'speaking' ? 'ctrl-att-1' : null,
              queuedAgentIds: isIdle ? [] : ['critic'],
              remainingRelayHops: isIdle ? 3 : 2,
            },
          }
        : room,
    )
    cachedSnap = { ...raw, rooms }
    return cachedSnap
  }

  const wrapped: LoungeAdapter = {
    ...base,
    state: {
      getSnapshot: computeSnap,
      subscribe(listener) {
        listeners.add(listener)
        const unsubBase = base.state.subscribe(listener)
        return () => {
          listeners.delete(listener)
          unsubBase()
        }
      },
    },
  }

  return {
    adapter: wrapped,
    setPhase(phase: LoungeRelayPhase) {
      overridePhase = phase
      cachedSnap = null
      for (const listener of [...listeners]) listener()
    },
  }
}

afterEach(() => {
  while (activeAdapters.length > 0) {
    activeAdapters.pop()?.dispose()
  }
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Frameless Option A messages, recall provenance & compaction divider
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — Frameless Option A Messages, Recall & Compaction', () => {
  it('renders frameless messages with 2px speaker hairline CSS, expands recall provenance, and expands compaction divider', async () => {
    // Structural CSS guard: Option A 2px speaker hairline via --apsis-lounge-accent-bar-w (zero bubble card)
    const streamCss = readFileSync(streamCssPath, 'utf8')
    expect(streamCss).toContain('.agentMessage::before')
    expect(streamCss).toContain('width: var(--apsis-lounge-accent-bar-w)')
    expect(streamCss).toContain('background: var(--apsis-speaker-accent, var(--apsis-warm))')

    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-apsis-lounge-page="true"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-filter"]')).not.toBeNull()

      // Assistant messages carry data-speaker-agent-id and speaker accent CSS var, zero nested bubble wrappers
      const agentMsgs = container.querySelectorAll('article[data-role="assistant"]')
      expect(agentMsgs.length).toBeGreaterThanOrEqual(3)
      expect(agentMsgs[0]?.getAttribute('data-speaker-agent-id')).toBe('architect')
      expect(agentMsgs[0]?.style.getPropertyValue('--apsis-speaker-accent')).toBe('#D2C5AC')
      expect(container.querySelectorAll('[data-bubble]').length).toBe(0)

      // User message is frameless right-aligned block
      const userMsg = container.querySelector('article[data-role="user"]')
      expect(userMsg).not.toBeNull()

      // Compaction divider starts collapsed and expands on click
      const compactionToggle = container.querySelector(
        '[data-testid="lounge-compaction-toggle-mock-msg-compact-1"]',
      )!
      expect(compactionToggle.getAttribute('aria-expanded')).toBe('false')
      expect(
        container.querySelector('[data-testid="lounge-compaction-body-mock-msg-compact-1"]'),
      ).toBeNull()

      act(() => {
        compactionToggle.click()
      })
      expect(compactionToggle.getAttribute('aria-expanded')).toBe('true')
      const compactionBody = container.querySelector(
        '[data-testid="lounge-compaction-body-mock-msg-compact-1"]',
      )
      expect(compactionBody).not.toBeNull()
      expect(compactionBody?.textContent).toContain('Summary of 6 earlier turns')

      // Recall provenance chip starts collapsed and expands item IDs on click
      const recallPill = container.querySelector(
        '[data-testid="lounge-recall-pill-mock-msg-arch-1"]',
      )!
      expect(recallPill.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('[data-testid="lounge-recall-list-mock-msg-arch-1"]')).toBeNull()

      act(() => {
        recallPill.click()
      })
      expect(recallPill.getAttribute('aria-expanded')).toBe('true')
      const recallList = container.querySelector(
        '[data-testid="lounge-recall-list-mock-msg-arch-1"]',
      )
      expect(recallList).not.toBeNull()
      expect(recallList?.textContent).toContain('mem_arch_01')
      expect(recallList?.textContent).toContain('mem_arch_02')
    })
  })
})

// ---------------------------------------------------------------------------
// 2. LoungeRelayBar idle-hidden & §5 Single-Protagonist FX Mutex
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — LoungeRelayBar Idle-Hidden & §5 Single-Protagonist FX Mutex', () => {
  it('hides LoungeRelayBar when idle, mounts Orb ONLY during thinking/recalling/compacting, and BorderBeam ONLY during speaking', async () => {
    await withMountedDom(async ({ container, root }) => {
      const ctrl = makeControllablePhaseAdapter()

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter: ctrl.adapter, t: tEn }))
        await flushMicrotasks()
      })

      const expectMutexState = (opts: {
        readonly barVisible: boolean
        readonly orbVisible: boolean
        readonly orbState?: string
        readonly beamActive: boolean
      }) => {
        const bar = container.querySelector('[data-testid="lounge-relay-bar"]')
        const orb = container.querySelector('[data-apsis-orb="true"]')
        const composer = container.querySelector('[data-apsis-lounge-composer="true"]')
        const beam = container.querySelector('[data-apsis-beam="true"]')
        if (opts.barVisible) {
          expect(bar).not.toBeNull()
        } else {
          expect(bar).toBeNull()
        }
        if (opts.orbVisible) {
          expect(orb).not.toBeNull()
          expect(bar?.getAttribute('data-orb-active')).toBe('true')
          if (opts.orbState) {
            expect(orb?.getAttribute('data-apsis-orb-state')).toBe(opts.orbState)
          }
        } else {
          expect(orb).toBeNull()
          if (bar) expect(bar.getAttribute('data-orb-active')).toBe('false')
        }
        expect(composer?.getAttribute('data-beam-active')).toBe(opts.beamActive ? 'true' : 'false')
        expect(beam?.getAttribute('data-apsis-beam-active')).toBe(opts.beamActive ? 'true' : 'false')
        // Hard §5 mutex invariant: Orb and active BorderBeam are NEVER simultaneous
        expect(Boolean(orb) && beam?.getAttribute('data-apsis-beam-active') === 'true').toBe(false)
      }

      // Idle: zero relay bar, zero Orb, inactive Beam
      expectMutexState({ barVisible: false, orbVisible: false, beamActive: false })

      // Thinking: Orb active ('working'), Beam OFF
      act(() => ctrl.setPhase('thinking'))
      expectMutexState({ barVisible: true, orbVisible: true, orbState: 'working', beamActive: false })

      // Recalling: Orb active ('searching'), Beam OFF
      act(() => ctrl.setPhase('recalling'))
      expectMutexState({
        barVisible: true,
        orbVisible: true,
        orbState: 'searching',
        beamActive: false,
      })

      // Compacting: Orb active ('solving'), Beam OFF
      act(() => ctrl.setPhase('compacting'))
      expectMutexState({
        barVisible: true,
        orbVisible: true,
        orbState: 'solving',
        beamActive: false,
      })

      // Speaking: Orb REMOVED, BorderBeam ACTIVE
      act(() => ctrl.setPhase('speaking'))
      expectMutexState({ barVisible: true, orbVisible: false, beamActive: true })

      // Back to Idle: cleanly hides bar and turns off Beam
      act(() => ctrl.setPhase('idle'))
      expectMutexState({ barVisible: false, orbVisible: false, beamActive: false })
    })
  })
})

// ---------------------------------------------------------------------------
// 3. LoungeComposer: IME-safe @mention, @all hop-cap hint & Send/Stop Metal Key
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — LoungeComposer IME-safe @mention, @all Hint & Metal Key', () => {
  it('ignores Enter/ArrowDown during IME composition, inserts mention on non-composing keyboard selection, shows @all hop-cap hint, and handles send/stop metal key', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, dispatchKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'mention-picker' })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()

      // Type '@' -> opens mention popover with @all highlighted and shows hop-cap clipped hint (4 members > 3 maxRelayHops)
      act(() => {
        changeInputValue(textarea, '@', 1)
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-mention-all-clipped"]')).not.toBeNull()
      expect(
        container.querySelector('[data-testid="lounge-mention-option-all"]')?.getAttribute('aria-selected'),
      ).toBe('true')

      // IME composition guard: ArrowDown/Enter with isComposing: true MUST be ignored
      act(() => {
        dispatchKeyDown(textarea, { key: 'ArrowDown', isComposing: true })
        dispatchKeyDown(textarea, { key: 'Enter', isComposing: true })
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      expect(textarea.value).toBe('@')
      expect(
        container.querySelector('[data-testid="lounge-mention-option-all"]')?.getAttribute('aria-selected'),
      ).toBe('true')

      // Non-composing ArrowDown selects Architect; Enter inserts '@Architect ' and closes popover
      act(() => {
        dispatchKeyDown(textarea, { key: 'ArrowDown' })
      })
      expect(
        container
          .querySelector('[data-testid="lounge-mention-option-architect"]')
          ?.getAttribute('aria-selected'),
      ).toBe('true')

      act(() => {
        dispatchKeyDown(textarea, { key: 'Enter' })
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      expect(textarea.value).toBe('@Architect ')

      // Typing '@all ' displays inline hop-cap hint even when mention popover is closed
      act(() => {
        changeInputValue(textarea, '@all check latency', '@all check latency'.length)
      })
      expect(container.querySelector('[data-testid="lounge-inline-all-clipped"]')).not.toBeNull()

      // Metal key is in 'send' mode; clicking sends message and appends user + responder messages
      const metalSlot = container.querySelector('[data-apsis-metal-send="true"]')!
      expect(metalSlot.getAttribute('data-apsis-metal-mode')).toBe('send')
      const sendBtn = metalSlot.querySelector('button')!
      expect(sendBtn.disabled).toBe(false)

      const countBefore = container.querySelectorAll('article[data-apsis-lounge-message]').length
      await act(async () => {
        sendBtn.click()
        await flushMicrotasks()
      })
      expect(textarea.value).toBe('')
      expect(container.querySelectorAll('article[data-apsis-lounge-message]').length).toBe(
        countBefore + 2,
      )
    })

    // Also verify keyCode: 229 IME fallback guard in an isolated mount
    await withMountedDom(async ({ container, root, changeInputValue, dispatchKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'mention-picker' })
      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })
      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(textarea, '@', 1)
      })
      act(() => {
        dispatchKeyDown(textarea, { key: 'Enter', keyCode: 229 })
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      expect(textarea.value).toBe('@')
    })
  })

  it('switches metal key to stop mode during active relay and interrupts stream on click', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'relay-streaming' })
      const stopSpy = vi.spyOn(adapter, 'stopRelay')

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="lounge-live-draft-mock-att-live-1"]')).not.toBeNull()
      const metalSlot = container.querySelector('[data-apsis-metal-send="true"]')!
      expect(metalSlot.getAttribute('data-apsis-metal-mode')).toBe('stop')

      const stopBtn = metalSlot.querySelector('button')!
      await act(async () => {
        stopBtn.click()
        await flushMicrotasks()
      })

      expect(stopSpy).toHaveBeenCalledWith('room-arch-review', true)
      expect(container.querySelector('[data-testid="lounge-relay-bar"]')).toBeNull()
      expect(
        container.querySelector('[data-apsis-metal-send="true"]')?.getAttribute('data-apsis-metal-mode'),
      ).toBe('send')
    })
  })
})

// ---------------------------------------------------------------------------
// 4. LoungeRoomDrawer: member add/remove/reorder (>=2 guard), delete confirm,
//    and HideHumanIdentityField (? tooltip + modal + localStorage + cancel)
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — LoungeRoomDrawer & HideHumanIdentityField', () => {
  it('supports roster add/reorder/remove with >=2 guard, saves updates, and deletes room via confirm modal', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
      const deleteSpy = vi.spyOn(adapter, 'deleteRoom')

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // Open room drawer from header settings trigger
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      const readRosterOrder = () =>
        container
          .querySelectorAll('[data-testid^="lounge-drawer-member-"]')
          .map(el => el.getAttribute('data-testid')!.replace('lounge-drawer-member-', ''))

      expect(readRosterOrder()).toEqual(['architect', 'researcher', 'critic'])

      // Add 'editor' from addableProfiles select
      act(() => {
        changeSelectValue(container.querySelector('[data-testid="lounge-drawer-add-select"]')!, 'editor')
      })
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-add-btn"]')!.click()
      })
      expect(readRosterOrder()).toEqual(['architect', 'researcher', 'critic', 'editor'])

      // Reorder: move 'researcher' up into index 0
      const researcherRow = container.querySelector('[data-testid="lounge-drawer-member-researcher"]')!
      const moveUpBtn = researcherRow.querySelectorAll('button')[0]!
      act(() => {
        moveUpBtn.click()
      })
      expect(readRosterOrder()).toEqual(['researcher', 'architect', 'critic', 'editor'])

      // Remove down to 2 members and verify >=2 guard disables remaining remove buttons
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-remove-editor"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-remove-critic"]')!.click()
      })
      expect(readRosterOrder()).toEqual(['researcher', 'architect'])
      expect(container.querySelector('[data-testid="lounge-drawer-remove-researcher"]')!.disabled).toBe(
        true,
      )
      expect(container.querySelector('[data-testid="lounge-drawer-remove-architect"]')!.disabled).toBe(
        true,
      )

      // Save updated roster
      await act(async () => {
        container.querySelector('[data-testid="lounge-drawer-save-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'room-arch-review',
          memberAgentIds: ['researcher', 'architect'],
        }),
      )

      // Delete room requires explicit confirmation modal
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-delete-btn"]')!.click()
      })
      const deleteModal = container.querySelector('[data-testid="lounge-delete-confirm-modal"]')
      expect(deleteModal).not.toBeNull()
      const modalButtons = deleteModal!.querySelectorAll('button')
      const confirmDeleteBtn = modalButtons[modalButtons.length - 1]!
      await act(async () => {
        confirmDeleteBtn.click()
        await flushMicrotasks()
      })
      expect(deleteSpy).toHaveBeenCalledWith('room-arch-review')
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(
        container.querySelector('[data-testid="lounge-room-item-room-arch-review"]'),
      ).toBeNull()
    })
  })

  it('exercises compact HideHumanIdentityField: ? tooltip, portaled themed modal, Escape preserves drawer, cancel keeps OFF, confirm + dontShowAgain persists in localStorage', async () => {
    await withMountedDom(async ({ doc, container, root, localStorage, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'room-drawer' })
      container.setAttribute('data-apsis-theme', 'blue-hour')

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            initialDrawerOpen: true,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // '?' help button opens compact one-line tooltip
      const helpBtn = container.querySelector('[data-testid="lounge-drawer-hide-human-help"]')!
      expect(container.querySelector('[data-testid="lounge-drawer-hide-human-tooltip"]')).toBeNull()
      act(() => {
        helpBtn.click()
      })
      expect(
        container.querySelector('[data-testid="lounge-drawer-hide-human-tooltip"]')?.getAttribute('role'),
      ).toBe('tooltip')

      const toggle = container.querySelector('[data-testid="lounge-drawer-hide-human-toggle"]')!
      expect(toggle.getAttribute('aria-checked')).toBe('false')

      // V2: First toggle ON -> opens confirmation modal portaled to document.body with active theme (NOT trapped in 332px drawer)
      act(() => {
        toggle.click()
      })
      expect(
        container.querySelector('[data-testid="lounge-room-drawer"] [data-testid="lounge-drawer-hide-human-modal"]'),
      ).toBeNull()
      expect(container.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      const portaledModal = doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')
      expect(portaledModal).not.toBeNull()
      expect(portaledModal?.closest('[data-apsis-theme]')?.getAttribute('data-apsis-theme')).toBe(
        'blue-hour',
      )

      // Pressing Escape closes the portaled modal WITHOUT closing the underlying room drawer
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(toggle.getAttribute('aria-checked')).toBe('false')

      // Re-open -> Cancel keeps toggle OFF
      act(() => {
        toggle.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).not.toBeNull()
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-hide-human-cancel"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      expect(localStorage.getItem(LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY)).toBeNull()

      // Toggle ON again -> check "Don't show again" -> Confirm turns ON & persists localStorage flag
      act(() => {
        toggle.click()
      })
      const dontShowCheckbox = doc.body.querySelector(
        '[data-testid="lounge-drawer-hide-human-dont-show"]',
      )!
      act(() => {
        dontShowCheckbox.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-hide-human-confirm"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      expect(localStorage.getItem(LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY)).toBe('1')

      // Toggling OFF then ON again now skips modal immediately due to persisted preference
      act(() => {
        toggle.click()
      })
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      act(() => {
        toggle.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(toggle.getAttribute('aria-checked')).toBe('true')
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Cold room open on click, deep link consumption, empty & unavailable views
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — Cold Room Open, Deep Links & Degradation Views', () => {
  it('activates cold indexed room on click and consumes observable deep links cleanly', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const openSpy = vi.spyOn(adapter, 'openRoom')
      const deepLink = createDeepLinkSubject(null)
      const onConsumeDeepLink = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            deepLink: deepLink.observable,
            onConsumeDeepLink,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Cold room badge visible before click
      const coldRoomBtn = container.querySelector(
        '[data-testid="lounge-room-item-room-cold-archive"]',
      )!
      expect(coldRoomBtn.getAttribute('data-room-state')).toBe('indexed')
      expect(
        container.querySelector('[data-testid="lounge-room-indexed-room-cold-archive"]'),
      ).not.toBeNull()

      // Clicking cold room invokes openRoom and transitions to 'loaded'
      await act(async () => {
        coldRoomBtn.click()
        await flushMicrotasks()
      })
      expect(openSpy).toHaveBeenCalledWith('room-cold-archive')
      expect(
        container
          .querySelector('[data-testid="lounge-room-item-room-cold-archive"]')
          ?.getAttribute('data-room-state'),
      ).toBe('loaded')

      // Deep link targeting a room with openDrawer: true switches active room & opens drawer
      await act(async () => {
        deepLink.push({
          seq: 11,
          target: { sessionId: 'room-doc-polish', openDrawer: true },
        })
        await flushMicrotasks()
      })
      expect(onConsumeDeepLink).toHaveBeenCalledWith(11)
      expect(container.querySelector('[data-testid="lounge-header-title"]')?.textContent).toBe(
        'Documentation Desk',
      )
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // Deep link targeting create mode opens LoungeCreateView and closes drawer
      await act(async () => {
        deepLink.push({ seq: 12, target: { mode: 'create' } })
        await flushMicrotasks()
      })
      expect(onConsumeDeepLink).toHaveBeenCalledWith(12)
      expect(container.querySelector('[data-testid="lounge-create-view"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
    })
  })

  it('renders graceful unavailable degradation view and empty-rooms create flow', async () => {
    await withMountedDom(async ({ container, root }) => {
      const unavailableAdapter = makeAdapter({ scenario: 'unavailable' })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter: unavailableAdapter, t: tEn }))
        await flushMicrotasks()
      })

      expect(
        container
          .querySelector('[data-apsis-lounge-page="true"]')
          ?.getAttribute('data-lounge-available'),
      ).toBe('false')
      expect(container.querySelector('[data-testid="lounge-unavailable-view"]')).not.toBeNull()
      // V5: sidebar hides misleading "No rooms yet" empty hint when module is unavailable
      expect(container.querySelector('[data-testid="lounge-room-list-empty"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-filter"]')!.disabled).toBe(true)
      expect(container.querySelector('[data-testid="lounge-new-room-btn"]')!.disabled).toBe(true)
    })

    await withMountedDom(async ({ container, root }) => {
      const emptyAdapter = makeAdapter({ scenario: 'empty' })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter: emptyAdapter, t: tEn }))
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="lounge-empty-view"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-list-empty"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="lounge-empty-new-room-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-create-view"]')).not.toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Codex P1-10 / P2-07 & Liora V2 (Lightbox) / V3 / V4 / V7 Regressions
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — Codex P1-10 / P2-07 & Liora Visual/UX Regressions', () => {
  it('[P1-10] never leaks in-flight prepareAttachments or failed-send drafts into another room on switch', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })

      let resolvePrep!: (val: { accepted: readonly LoungeAttachmentDraft[]; errors: readonly [] }) => void
      vi.spyOn(adapter, 'prepareAttachments').mockImplementation(
        () =>
          new Promise(resolve => {
            resolvePrep = resolve
          }),
      )

      let rejectSend!: (err: Error) => void
      vi.spyOn(adapter, 'sendMessage').mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject
          }),
      )

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // 1. Trigger in-flight file attachment preparation in Room A
      const fileInput = container.querySelector('input[type="file"]')!
      fileInput.files = [{ name: 'secret-a.txt', type: 'text/plain', size: 12 }]
      act(() => {
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
      })

      // Also type a draft and trigger an in-flight send in Room A that will later fail
      const textareaA = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(textareaA, 'Private draft for Room A', 24)
      })
      const sendBtnA = container.querySelector('[data-apsis-metal-send="true"] button')!
      act(() => {
        sendBtnA.click()
      })

      // Switch to Room B BEFORE prepareAttachments resolves and BEFORE sendMessage rejects
      await act(async () => {
        container.querySelector('[data-testid="lounge-room-item-room-doc-polish"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-header-title"]')?.textContent).toBe(
        'Documentation Desk',
      )

      // Now resolve Room A's prepareAttachments and reject Room A's sendMessage
      await act(async () => {
        resolvePrep({
          accepted: [
            {
              id: 'att-from-a',
              kind: 'file',
              name: 'secret-a.txt',
              mimeType: 'text/plain',
              sizeBytes: 12,
              dataBase64: 'c2VjcmV0',
              textPreview: 'secret',
            },
          ],
          errors: [],
        })
        rejectSend(new Error('Room A send failed'))
        await flushMicrotasks()
      })

      // Room B's composer MUST stay completely clean (zero attachments, empty draft)
      expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).toBeNull()
      const textareaB = container.querySelector('[data-testid="lounge-composer-input"]')!
      expect(textareaB.value).toBe('')
    })

    // Also verify standalone LoungeComposer without external key remount guards roomId + generation
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const snap = adapter.state.getSnapshot()
      const roomA = snap.rooms[0]!
      const roomB = snap.rooms[1]!

      let resolvePrep!: (val: { accepted: readonly LoungeAttachmentDraft[]; errors: readonly [] }) => void
      vi.spyOn(adapter, 'prepareAttachments').mockImplementation(
        () =>
          new Promise(resolve => {
            resolvePrep = resolve
          }),
      )
      let rejectSend!: (err: Error) => void
      const onSend = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject
          }),
      )

      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            room: roomA,
            adapter,
            onSend,
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      const fileInput = container.querySelector('input[type="file"]')!
      fileInput.files = [{ name: 'standalone-a.txt', type: 'text/plain', size: 10 }]
      act(() => {
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
      })
      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(textarea, 'Standalone draft A', 18)
      })
      act(() => {
        container.querySelector('[data-apsis-metal-send="true"] button')!.click()
      })

      // Re-render SAME LoungeComposer instance with Room B (no key change)
      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            room: roomB,
            adapter,
            onSend,
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      await act(async () => {
        resolvePrep({
          accepted: [
            {
              id: 'att-standalone-a',
              kind: 'file',
              name: 'standalone-a.txt',
              mimeType: 'text/plain',
              sizeBytes: 10,
              dataBase64: 'YWJj',
            },
          ],
          errors: [],
        })
        rejectSend(new Error('Send failed after room prop changed'))
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe('')
    })
  })

  it('[P2-07] slow cold-room click does not override a newer room click when openRoom resolves late', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const origOpen = adapter.openRoom.bind(adapter)
      let releaseColdOpen!: () => void
      vi.spyOn(adapter, 'openRoom').mockImplementation(
        sessionId =>
          new Promise((resolve, reject) => {
            releaseColdOpen = () => {
              void origOpen(sessionId).then(resolve, reject)
            }
          }),
      )

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // Click slow cold Room A
      act(() => {
        container.querySelector('[data-testid="lounge-room-item-room-cold-archive"]')!.click()
      })

      // Immediately click Room B before Room A finishes opening
      await act(async () => {
        container.querySelector('[data-testid="lounge-room-item-room-doc-polish"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-header-title"]')?.textContent).toBe(
        'Documentation Desk',
      )

      // Now resolve slow cold Room A -> active room MUST stay Room B
      await act(async () => {
        releaseColdOpen()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-header-title"]')?.textContent).toBe(
        'Documentation Desk',
      )
      expect(adapter.state.getSnapshot().activeRoomId).toBe('room-doc-polish')
    })
  })

  it('[V2, V3, V4, V7] enforces slim single-line header (3 persistent controls + dynamic live relay hops), stream top fade, and themed lightbox portal', async () => {
    // V3 & V4 CSS invariants
    const headerCss = readFileSync(headerCssPath, 'utf8')
    expect(headerCss).toContain('flex-wrap: nowrap')
    const streamCss = readFileSync(streamCssPath, 'utf8')
    expect(streamCss).toContain('mask-image: linear-gradient')
    expect(streamCss).toContain('-webkit-mask-image: linear-gradient')

    await withMountedDom(async ({ doc, container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const baseRoom = adapter.state.getSnapshot().rooms[0]!

      // Idle room: ONLY 3 persistent controls (members, memory, settings) — no routing, no compact, no idle hops pill
      const idleZeroRoom = {
        ...baseRoom,
        routingMode: 'mention_and_judge' as const,
        maxRelayHops: 3,
        relay: {
          ...baseRoom.relay,
          phase: 'idle' as const,
          thinkingAgentId: null,
          queuedAgentIds: [],
          remainingRelayHops: 0,
          interruptedByUser: false,
        },
      }

      await act(async () => {
        root.render(
          createElement(LoungeHeader, {
            room: idleZeroRoom,
            drawerOpen: false,
            onToggleDrawer: () => {},
            t: tEn,
          }),
        )
      })
      expect(container.querySelector('[data-testid="lounge-header-members-btn"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-memory"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-settings-btn"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-routing"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-compact-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-hops"]')).toBeNull()

      // Idle room after user interruption also hides the live relay counter pill
      await act(async () => {
        root.render(
          createElement(LoungeHeader, {
            room: {
              ...idleZeroRoom,
              relay: { ...idleZeroRoom.relay, phase: 'idle', remainingRelayHops: 0, interruptedByUser: true },
            },
            drawerOpen: false,
            onToggleDrawer: () => {},
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-testid="lounge-header-hops"]')).toBeNull()

      // Active relay (speaking / thinking / queued) dynamically reveals the live hops counter pill
      await act(async () => {
        root.render(
          createElement(LoungeHeader, {
            room: {
              ...idleZeroRoom,
              routingMode: 'round_robin',
              relay: { ...idleZeroRoom.relay, phase: 'speaking', remainingRelayHops: 2 },
            },
            drawerOpen: false,
            onToggleDrawer: () => {},
            t: tEn,
          }),
        )
      })
      expect(container.querySelector('[data-testid="lounge-header-routing"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-hops"]')?.textContent).toBe(
        'Hops 2/3',
      )

      await act(async () => {
        root.render(
          createElement(LoungeHeader, {
            room: {
              ...idleZeroRoom,
              relay: { ...idleZeroRoom.relay, phase: 'idle', queuedAgentIds: ['critic'], remainingRelayHops: 1 },
            },
            drawerOpen: false,
            onToggleDrawer: () => {},
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-testid="lounge-header-hops"]')?.textContent).toBe(
        '接力 1/3',
      )

      // V2: ImageLightboxModal portals to document.body with active data-apsis-theme
      container.setAttribute('data-apsis-theme', 'warm-charcoal')
      await adapter.sendMessage({
        sessionId: 'room-arch-review',
        text: 'Check screenshot',
        attachments: [
          {
            id: 'att-img-1',
            kind: 'image',
            name: 'capture.png',
            mimeType: 'image/png',
            sizeBytes: 128,
            dataBase64: 'iVBORw0KGgo=',
            previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
      })
      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })
      const imgBtn = container.querySelector('button[title="capture.png"]')
      expect(imgBtn).not.toBeNull()
      act(() => {
        imgBtn!.click()
      })
      expect(container.querySelector('[data-testid="lounge-image-lightbox"]')).toBeNull()
      const lightbox = doc.body.querySelector('[data-testid="lounge-image-lightbox"]')
      expect(lightbox).not.toBeNull()
      expect(lightbox?.getAttribute('data-apsis-theme')).toBe('warm-charcoal')
    })
  })
})

// ---------------------------------------------------------------------------
// 7. User Persona Selector (Create & Drawer), humanDisplayName Resolution,
//    Top-Right Close × & Escape Precedence
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — User Persona Selector, Top-Right Close × & Escape Precedence', () => {
  it('supports User Persona selection in LoungeCreateView and Manage Identities callback', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const adapter = makeAdapter({ scenario: 'create-room' })
      const createSpy = vi.spyOn(adapter, 'createRoom')
      const onOpenUserPersonas = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            initialCreateMode: true,
            onOpenUserPersonas,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      const select = container.querySelector('[data-testid="lounge-create-user-persona-select"]')!
      expect(select).not.toBeNull()
      expect(select.value).toBe('')
      expect(select.options.map(opt => opt.value)).toEqual([
        '',
        'reviewer-alex',
        'product-morgan',
      ])
      expect(select.options[0]?.textContent).toBe('Follow global default (Alex Chen)')
      expect(select.options[2]?.textContent).toBe('Morgan Lin')

      // Clicking "Manage identities" invokes onOpenUserPersonas
      const manageBtn = container.querySelector('[data-testid="lounge-manage-identities-btn"]')!
      expect(manageBtn).not.toBeNull()
      act(() => {
        manageBtn.click()
      })
      expect(onOpenUserPersonas).toHaveBeenCalledTimes(1)

      // Pick 2 members + explicit persona 'product-morgan' and submit
      act(() => {
        container.querySelector('[data-testid="lounge-create-member-architect"]')!.click()
        container.querySelector('[data-testid="lounge-create-member-researcher"]')!.click()
        changeSelectValue(select, 'product-morgan')
      })
      await act(async () => {
        container.querySelector('[data-testid="lounge-create-submit-btn"]')!.click()
        await flushMicrotasks()
      })

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          memberAgentIds: ['architect', 'researcher'],
          userPersonaId: 'product-morgan',
        }),
      )
    })

    // Also verify empty userPersonas renders fallback global option + emptyHint and omits userPersonaId on submit
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'create-room' })
      const emptyPersonasSnap: LoungeSnapshot = {
        ...base.state.getSnapshot(),
        userPersonas: [],
        defaultUserPersonaId: null,
        humanDisplayName: 'Operator',
      }
      const createRoom = vi.fn(base.createRoom)
      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => emptyPersonasSnap,
          subscribe: () => () => {},
        },
        createRoom,
      }

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            initialCreateMode: true,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      const select = container.querySelector('[data-testid="lounge-create-user-persona-select"]')!
      expect(select.options.map(opt => opt.value)).toEqual([''])
      expect(select.options[0]?.textContent).toBe('Follow global default')
      expect(container.querySelector('[data-testid="lounge-manage-identities-btn"]')).toBeNull()
      expect(container.textContent).toContain('No custom identities yet; using default display name "Operator"')

      act(() => {
        container.querySelector('[data-testid="lounge-create-member-architect"]')!.click()
        container.querySelector('[data-testid="lounge-create-member-researcher"]')!.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="lounge-create-submit-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(createRoom).toHaveBeenCalledTimes(1)
      expect('userPersonaId' in (createRoom.mock.calls[0]?.[0] ?? {})).toBe(false)
    })
  })

  it('supports User Persona switching, clearing back to null, missing-persona notice in LoungeRoomDrawer, and effectiveHumanDisplayName in stream', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
      const onOpenUserPersonas = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            onOpenUserPersonas,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Stream displays resolved effectiveHumanDisplayName ('Alex Chen' via default persona) on user message
      const userMsg = container.querySelector('article[data-role="user"]')!
      expect(userMsg.textContent).toContain('Alex Chen')

      // Switch to room-doc-polish (bound to 'product-morgan') and open drawer
      await act(async () => {
        container.querySelector('[data-testid="lounge-room-item-room-doc-polish"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })

      const drawerSelect = container.querySelector(
        '[data-testid="lounge-drawer-user-persona-select"]',
      )!
      const saveBtn = container.querySelector('[data-testid="lounge-drawer-save-btn"]')!
      expect(drawerSelect.value).toBe('product-morgan')
      expect(saveBtn.disabled).toBe(true)
      expect(container.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).toBeNull()

      // Manage identities link inside drawer works
      act(() => {
        container.querySelector('[data-testid="lounge-manage-identities-btn"]')!.click()
      })
      expect(onOpenUserPersonas).toHaveBeenCalledTimes(1)

      // Clear room override back to "follow global default" (sends userPersonaId: null!)
      act(() => {
        changeSelectValue(drawerSelect, '')
      })
      expect(saveBtn.disabled).toBe(false)
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          userPersonaId: null,
        }),
      )

      // Simulate a missing/deleted persona on the room -> displays calm warning notice
      await act(async () => {
        await adapter.updateRoom({
          sessionId: 'room-doc-polish',
          userPersonaId: 'removed-persona-id',
        })
        await flushMicrotasks()
      })
      const missingNotice = container.querySelector(
        '[data-testid="lounge-drawer-user-persona-missing"]',
      )
      expect(missingNotice).not.toBeNull()
      expect(missingNotice?.textContent).toContain('User')

      // Saving from missing state stays disabled until the user explicitly chooses a replacement or "Follow global default"
      const saveBtnAfterMissing = container.querySelector('[data-testid="lounge-drawer-save-btn"]')!
      expect(saveBtnAfterMissing.disabled).toBe(true)
      const selectAfterMissing = container.querySelector(
        '[data-testid="lounge-drawer-user-persona-select"]',
      )!
      expect(selectAfterMissing.value).toBe('__apsis_missing_persona__')

      act(() => {
        changeSelectValue(selectAfterMissing, '')
      })
      expect(saveBtnAfterMissing.disabled).toBe(false)
      await act(async () => {
        saveBtnAfterMissing.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          userPersonaId: null,
        }),
      )
      expect(container.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).toBeNull()
    })
  })

  it('[P1-15] keeps missing userPersonaId clean on drawer open, omits userPersonaId when editing only title, and sends userPersonaId: null only when explicitly cleared', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      // Bind room-doc-polish to a deleted persona before opening the drawer
      await adapter.updateRoom({
        sessionId: 'room-doc-polish',
        userPersonaId: 'deleted-persona-id',
      })
      const updateSpy = vi.spyOn(adapter, 'updateRoom')

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // Switch to room-doc-polish and open room drawer
      await act(async () => {
        container.querySelector('[data-testid="lounge-room-item-room-doc-polish"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })

      const personaSelect = container.querySelector(
        '[data-testid="lounge-drawer-user-persona-select"]',
      )!
      const saveBtn = container.querySelector('[data-testid="lounge-drawer-save-btn"]')!
      expect(container.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).not.toBeNull()
      expect(personaSelect.value).toBe('__apsis_missing_persona__')
      expect(personaSelect.options[0]?.value).toBe('__apsis_missing_persona__')
      expect(saveBtn.disabled).toBe(true)

      // Edit ONLY the room title and click Save -> payload MUST NOT include userPersonaId
      const titleInput = container.querySelector('[data-testid="lounge-drawer-title-input"]')!
      act(() => {
        changeInputValue(titleInput, 'Docs Desk Renamed')
      })
      expect(saveBtn.disabled).toBe(false)
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })

      expect(updateSpy).toHaveBeenCalledTimes(1)
      const firstPayload = updateSpy.mock.calls[0]?.[0]
      expect(firstPayload).toEqual(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          title: 'Docs Desk Renamed',
        }),
      )
      expect(firstPayload && 'userPersonaId' in firstPayload).toBe(false)
      // Missing binding remains intact on room until explicitly changed
      expect(container.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).not.toBeNull()
      expect(saveBtn.disabled).toBe(true)

      // Explicitly select "Follow global default" -> Save DOES send userPersonaId: null
      act(() => {
        changeSelectValue(personaSelect, '')
      })
      expect(saveBtn.disabled).toBe(false)
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })

      expect(updateSpy).toHaveBeenCalledTimes(2)
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          userPersonaId: null,
        }),
      )
      expect(container.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).toBeNull()
    })
  })

  it('places top-right close button in LoungeHeader (room view) and workspace top-right (non-room views) and removes bottom-left footer close button', async () => {
    // 1. Room view: lounge-page-close sits inside LoungeHeader, NOT inside sidebar aside
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const onClose = vi.fn()

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, onClose, t: tEn }))
        await flushMicrotasks()
      })

      const sidebar = container.querySelector('aside')!
      expect(sidebar.querySelector('[data-testid="lounge-page-close"]')).toBeNull()
      expect(sidebar.querySelector('[data-testid="lounge-refresh-btn"]')).toBeNull()

      const header = container.querySelector('[data-apsis-lounge-header="true"]')!
      const headerClose = header.querySelector('[data-testid="lounge-page-close"]')!
      expect(headerClose).not.toBeNull()
      expect(headerClose.getAttribute('title')).toBe('Back to chat')
      expect(headerClose.getAttribute('aria-label')).toBe('Back to chat')

      act(() => {
        headerClose.click()
      })
      expect(onClose).toHaveBeenCalledTimes(1)

      // 2. Switch to create view -> close button renders floating inside <main>, NOT in sidebar
      act(() => {
        container.querySelector('[data-testid="lounge-new-room-btn"]')!.click()
      })
      expect(container.querySelector('[data-apsis-lounge-header="true"]')).toBeNull()
      expect(sidebar.querySelector('[data-testid="lounge-page-close"]')).toBeNull()
      const mainEl = container.querySelector('main')!
      const createClose = mainEl.querySelector('[data-testid="lounge-page-close"]')!
      expect(createClose).not.toBeNull()
      act(() => {
        createClose.click()
      })
      expect(onClose).toHaveBeenCalledTimes(2)
    })

    // 3. Empty view: floating top-right close inside <main>
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'empty' })
      const onClose = vi.fn()

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, onClose, t: tEn }))
        await flushMicrotasks()
      })

      const sidebar = container.querySelector('aside')!
      expect(sidebar.querySelector('[data-testid="lounge-page-close"]')).toBeNull()
      const emptyClose = container.querySelector('main [data-testid="lounge-page-close"]')!
      expect(emptyClose).not.toBeNull()
      act(() => {
        emptyClose.click()
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    // 4. Unavailable view: floating top-right close inside <main>, and sidebar omits navFooter completely
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'unavailable' })
      const onClose = vi.fn()

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, onClose, t: tEn }))
        await flushMicrotasks()
      })

      const sidebar = container.querySelector('aside')!
      expect(sidebar.querySelector('[data-testid="lounge-page-close"]')).toBeNull()
      expect(sidebar.querySelector('[data-testid="lounge-refresh-btn"]')).toBeNull()
      const unavailableClose = container.querySelector('main [data-testid="lounge-page-close"]')!
      expect(unavailableClose).not.toBeNull()
      act(() => {
        unavailableClose.click()
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('enforces Escape close precedence: modal -> drawer -> editable input/mention popover -> clean workspace closes Lounge', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchKeyDown, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const onClose = vi.fn()

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, onClose, t: tEn }))
        await flushMicrotasks()
      })

      // 1. Open drawer, then open HideHumanIdentity modal inside drawer
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-hide-human-toggle"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).not.toBeNull()

      // First Escape: closes modal ONLY (drawer stays open, Lounge does NOT close)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // Second Escape: closes drawer ONLY (Lounge does NOT close)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // 2. Open drawer -> open compact confirm modal -> Escape closes modal without closing drawer or Lounge
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="lounge-drawer-compact-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-compact-confirm-modal"]')).not.toBeNull()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="lounge-compact-confirm-modal"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // 2b. Open ImageLightboxModal -> Escape closes lightbox without closing Lounge
      await act(async () => {
        await adapter.sendMessage({
          sessionId: 'room-arch-review',
          text: 'Lightbox check',
          attachments: [
            {
              id: 'att-esc-img',
              kind: 'image',
              name: 'esc-shot.png',
              mimeType: 'image/png',
              sizeBytes: 64,
              dataBase64: 'iVBORw0KGgo=',
              previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
            },
          ],
        })
        await flushMicrotasks()
      })
      act(() => {
        container.querySelector('button[title="esc-shot.png"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-image-lightbox"]')).not.toBeNull()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-image-lightbox"]')).toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // 3. Focused editable composer / mention popover blocks page Escape close
      const composer = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(composer, '@', 1)
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      act(() => {
        dispatchKeyDown(composer, { key: 'Escape' })
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // Still focused in textarea -> Escape does NOT close Lounge
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).toHaveBeenCalledTimes(0)

      // Blur textarea -> clean workspace Escape closes Lounge!
      act(() => {
        composer.blur()
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })
})

// ---------------------------------------------------------------------------
// 8. Clair Aesthetic Audit Pass (1-char Avatars, Stacked Ring & Cap-3,
//    Neutral Status Tags, Hover-Reveal Meta & Soft Inline @Mentions)
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — Clair Aesthetic Audit Pass', () => {
  it('enforces 1-character initials everywhere and caps MemberAvatarStack at 3 with +N chip and 2px surface separation ring', async () => {
    expect(getLoungeAvatarInitial('Architect')).toBe('A')
    expect(getLoungeAvatarInitial('researcher')).toBe('R')
    expect(getLoungeAvatarInitial('Critic')).toBe('C')
    expect(getLoungeAvatarInitial('Alex Reviewer')).toBe('A')
    expect(getLoungeAvatarInitial('助理')).toBe('助')
    expect(getLoungeAvatarInitial('研究员')).toBe('研')
    expect(getLoungeAvatarInitial('   ')).toBe('·')

    const sharedCss = readFileSync(sharedCssPath, 'utf8')
    expect(sharedCss).toContain('border: 2px solid var(--apsis-surface-1);')

    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'mention-picker' })
      const roomWith4 = adapter.state.getSnapshot().rooms[0]!
      expect(roomWith4.members).toHaveLength(4)

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, initialDrawerOpen: true, t: tEn }))
        await flushMicrotasks()
      })

      // Every fallback avatar across sidebar, header, message stream & drawer renders strictly 1 character
      const avatars = container.querySelectorAll('[data-apsis-lounge-avatar="true"][data-avatar-initial]')
      expect(avatars.length).toBeGreaterThan(0)
      for (const el of avatars) {
        const init = el.getAttribute('data-avatar-initial') ?? ''
        expect(Array.from(init).length, `expected 1-char initial, got "${init}"`).toBe(1)
        expect(el.textContent).toBe(init)
      }

      // Header avatar stack caps at 3 visible circles + "+1" overflow chip for 4-member room
      const headerStack = container.querySelector(
        '[data-testid="lounge-header-members-btn"] [data-apsis-lounge-avatar-stack="true"]',
      )!
      expect(headerStack.querySelectorAll('[data-apsis-lounge-avatar="true"]').length).toBe(3)
      const overflowChip = headerStack.querySelector('[data-apsis-lounge-avatar-overflow="1"]')
      expect(overflowChip?.textContent).toBe('+1')

      // Even if a caller passes maxVisible > 3, MemberAvatarStack enforces cap of 3
      await act(async () => {
        root.render(createElement(MemberAvatarStack, { members: roomWith4.members, maxVisible: 6 }))
      })
      expect(container.querySelectorAll('[data-apsis-lounge-avatar="true"]').length).toBe(3)
      expect(container.querySelector('[data-apsis-lounge-avatar-overflow="1"]')?.textContent).toBe(
        '+1',
      )
    })
  })

  it('reveals model ID and relay hop index only inside hover-reveal meta, softens @mentions to inline underline, and keeps status tags neutral', async () => {
    const streamCss = readFileSync(streamCssPath, 'utf8')
    const headerCss = readFileSync(headerCssPath, 'utf8')
    const roomListCss = readFileSync(roomListCssPath, 'utf8')
    const relayBarCss = readFileSync(relayBarCssPath, 'utf8')
    const sharedCss = readFileSync(sharedCssPath, 'utf8')

    // Hover-reveal meta rules + touch media query
    expect(streamCss).toContain('.hoverMeta')
    expect(streamCss).toContain('.agentMessage:hover .hoverMeta')
    expect(streamCss).toContain('.agentMessage:focus-within .hoverMeta')
    expect(streamCss).toContain('@media (hover: none)')

    // Soft inline @Mention styling (zero pill box)
    expect(streamCss).toContain('background: transparent;')
    expect(streamCss).toContain('text-decoration: underline;')
    expect(streamCss).toContain('color-mix(in srgb, currentColor 32%, transparent)')
    expect(streamCss).not.toContain('var(--apsis-lounge-mention-all-fill)')

    // Neutral status badges (no champagne or amber fills on routine status tags)
    expect(headerCss).not.toContain('var(--apsis-mem-readonly-fill)')
    expect(headerCss).not.toContain('var(--apsis-lounge-mention-all-fill)')
    expect(roomListCss).not.toContain('var(--apsis-lounge-mention-all-fill)')
    expect(relayBarCss).not.toContain('var(--apsis-lounge-mention-all-fill)')
    expect(sharedCss).not.toContain('var(--apsis-lounge-exp-fill)')

    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // Model ID and relay hop sit inside [data-apsis-lounge-hover-meta="true"]
      const hoverMetas = container.querySelectorAll('[data-apsis-lounge-hover-meta="true"]')
      expect(hoverMetas.length).toBeGreaterThan(0)
      const modelMeta = container.querySelector('[data-apsis-lounge-hover-meta="true"] [data-apsis-lounge-meta="model"]')
      const relayHopMeta = container.querySelector(
        '[data-apsis-lounge-hover-meta="true"] [data-apsis-lounge-meta="relay-hop"]',
      )
      expect(modelMeta).not.toBeNull()
      expect(relayHopMeta).not.toBeNull()

      // Recall pill stays outside hoverMeta (always visible)
      const recallPill = container.querySelector('[data-testid="lounge-recall-pill-mock-msg-arch-1"]')!
      expect(recallPill.closest('[data-apsis-lounge-hover-meta="true"]')).toBeNull()
    })
  })
})
