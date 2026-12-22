import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostObservable } from '../src/client/chat/apsis-stores.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { createApsisDraftStore } from '../src/client/navigation/draft-store.js'
import { ApsisLeftRail } from '../src/client/navigation/ApsisLeftRail.js'
import { ApsisSessionDrawer } from '../src/client/navigation/ApsisSessionDrawer.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import { createApsisLayoutStore, resolveShellGeometry } from '../src/client/shell/layout-store.js'
import {
  ApsisLoungePage,
  createLoungeRightbarBridge,
  createMockLoungeAdapter,
  getLoungeAvatarInitial,
  LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY,
  LOUNGE_MOCK_FIXED_NOW_MS,
  LoungeComposer,
  LoungeHeader,
  LoungeRelayBar,
  MemberAvatarStack,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeDeepLinkEnvelope,
  type LoungeRelayPhase,
  type LoungeSnapshot,
  type MockLoungeAdapterOptions,
} from '../src/client/lounge/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const createViewCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeCreateView.module.css',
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
        addEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
          const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
          const map = capture ? winCaptureListeners : winListeners
          let set = map.get(type)
          if (!set) {
            set = new Set()
            map.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
          const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
          const map = capture ? winCaptureListeners : winListeners
          map.get(type)?.delete(fn)
        },
        dispatchEvent(evt: FakeEvent) {
          const captureSet = winCaptureListeners.get(evt.type)
          if (captureSet) {
            for (const fn of [...captureSet]) {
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

  function changeInputValue(
    el: FakeElement,
    nextValue: string,
    caret?: number,
    init?: FakeEventInit,
  ): void {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    const pos = caret ?? nextValue.length
    el.setSelectionRange(pos, pos)
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true, ...init }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true, ...init }))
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
    dispatchDocumentPointerDown(target: FakeElement) {
      const evt = createFakeEvent('pointerdown', { bubbles: true, cancelable: true })
      target.dispatchEvent(evt)
      return evt
    },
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
    // Structural CSS guard: Option A 2px speaker hairline via --apsis-lounge-accent-bar-w (zero bubble card),
    // opaque sticky code header (static when folded), and high-readability jump-to-latest pill
    const streamCss = readFileSync(streamCssPath, 'utf8')
    expect(streamCss).toContain('.agentMessage::before')
    expect(streamCss).toContain('width: var(--apsis-lounge-accent-bar-w)')
    expect(streamCss).toContain('background: var(--apsis-speaker-accent, var(--apsis-warm))')
    expect(streamCss).toContain('.mdCodeBlock[data-apsis-code-folded=\'true\'] .mdCodeHeader')
    expect(streamCss).toContain('color-mix(in srgb, var(--apsis-surface-1) 96%, var(--apsis-code-block-fill))')
    expect(streamCss).toContain('color-mix(in srgb, var(--apsis-surface-2) 92%, transparent)')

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
      // UX-5: recall provenance prioritizes readable summary text over raw internal mem_* IDs
      expect(recallList?.textContent).toContain(
        'Key live drafts by attemptId + agentId to avoid cross-speaker bleed',
      )
      expect(recallList?.textContent).toContain(
        'Wake indexed rooms before attaching per-room SSE stream',
      )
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
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'mention-picker' })
      container.setAttribute('data-apsis-theme', 'night')

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()

      // Type '@' -> opens portaled mention popover in document.body (outside .pageShell Backdrop Root) with @all highlighted
      act(() => {
        changeInputValue(textarea, '@', 1)
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      const popover = doc.body.querySelector('[data-testid="lounge-mention-popover"]')
      expect(popover).not.toBeNull()
      expect(popover?.getAttribute('data-apsis-lounge-portal')).toBe('true')
      expect(popover?.getAttribute('data-apsis-theme')).toBe('night')
      // Batch 3: maxRelayHops cap is removed; @all is never clipped by a hop limit
      expect(doc.body.querySelector('[data-testid="lounge-mention-all-clipped"]')).toBeNull()
      expect(
        doc.body.querySelector('[data-testid="lounge-mention-option-all"]')?.getAttribute('aria-selected'),
      ).toBe('true')

      // IME composition guard: ArrowDown/Enter with isComposing: true MUST be ignored
      act(() => {
        dispatchKeyDown(textarea, { key: 'ArrowDown', isComposing: true })
        dispatchKeyDown(textarea, { key: 'Enter', isComposing: true })
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      expect(textarea.value).toBe('@')
      expect(
        doc.body.querySelector('[data-testid="lounge-mention-option-all"]')?.getAttribute('aria-selected'),
      ).toBe('true')

      // Non-composing ArrowDown selects Architect; Enter inserts '@Architect ' and closes popover
      act(() => {
        dispatchKeyDown(textarea, { key: 'ArrowDown' })
      })
      expect(
        doc.body
          .querySelector('[data-testid="lounge-mention-option-architect"]')
          ?.getAttribute('aria-selected'),
      ).toBe('true')

      act(() => {
        dispatchKeyDown(textarea, { key: 'Enter' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      expect(textarea.value).toBe('@Architect ')

      // Typing '@all ' works cleanly without obsolete hop-cap clipping hints
      act(() => {
        changeInputValue(textarea, '@all check latency', '@all check latency'.length)
      })
      expect(container.querySelector('[data-testid="lounge-inline-all-clipped"]')).toBeNull()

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
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchKeyDown }) => {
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
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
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
  it('supports instant-save roster add/reorder/remove with >=2 guard, mention bubble button, and deletes room via sidebar action menu', async () => {
    await withMountedDom(async ({ doc, container, root, changeSelectValue, dispatchKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const freshDraftStore = createApsisDraftStore()
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
      const deleteSpy = vi.spyOn(adapter, 'deleteRoom')

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, draftStore: freshDraftStore, t: tEn }))
        await flushMicrotasks()
      })

      // Open portaled room drawer from the far-right gear settings trigger
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      const drawerEl = doc.body.querySelector('[data-testid="lounge-room-drawer"]')
      expect(drawerEl).not.toBeNull()
      expect(drawerEl?.getAttribute('data-apsis-lounge-portal')).toBe('true')
      // Batch 3: Instant-save drawer removes Save/Reset footer and Maintenance section
      expect(doc.body.querySelector('[data-testid="lounge-drawer-footer"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-save-btn"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-delete-btn"]')).toBeNull()

      const readRosterOrder = () =>
        doc.body
          .querySelectorAll('[data-testid^="lounge-drawer-member-"]')
          .map(el => el.getAttribute('data-testid')!.replace('lounge-drawer-member-', ''))

      expect(readRosterOrder()).toEqual(['architect', 'researcher', 'critic'])

      // Batch 3: Selecting 'editor' from addableProfiles immediately adds & instant-saves
      await act(async () => {
        changeSelectValue(doc.body.querySelector('[data-testid="lounge-drawer-add-select"]')!, 'editor')
        await flushMicrotasks()
      })
      expect(readRosterOrder()).toEqual(['architect', 'researcher', 'critic', 'editor'])
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-arch-review',
          memberAgentIds: ['architect', 'researcher', 'critic', 'editor'],
        }),
      )

      // Batch 3: Member cards reorder via drag / Alt+Arrow (no ↑/↓ arrow buttons) and instant-save
      const researcherRow = doc.body.querySelector('[data-testid="lounge-drawer-member-researcher"]')!
      expect(researcherRow.querySelectorAll('button').length).toBe(2)
      await act(async () => {
        dispatchKeyDown(researcherRow, { key: 'ArrowUp', altKey: true })
        await flushMicrotasks()
      })
      expect(readRosterOrder()).toEqual(['researcher', 'architect', 'critic', 'editor'])

      // Clicking chat-bubble '@' button inserts @DisplayName into composer
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-mention-researcher"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe(
        '@Researcher ',
      )

      // Remove down to 2 members immediately and verify >=2 guard disables remaining remove buttons
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-remove-editor"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-remove-critic"]')!.click()
        await flushMicrotasks()
      })
      expect(readRosterOrder()).toEqual(['researcher', 'architect'])
      expect(doc.body.querySelector('[data-testid="lounge-drawer-remove-researcher"]')!.disabled).toBe(
        true,
      )
      expect(doc.body.querySelector('[data-testid="lounge-drawer-remove-architect"]')!.disabled).toBe(
        true,
      )
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-arch-review',
          memberAgentIds: ['researcher', 'architect'],
        }),
      )

      // Delete room lives in the room sidebar action menu and opens portaled MemoryConfirmModal
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-delete"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-delete-confirm-modal"]')).toBeNull()
      const deleteModal = doc.body.querySelector('[data-testid="lounge-delete-confirm-modal"]')
      expect(deleteModal).not.toBeNull()
      const modalButtons = deleteModal!.querySelectorAll('button')
      const confirmDeleteBtn = modalButtons[modalButtons.length - 1]!
      await act(async () => {
        confirmDeleteBtn.click()
        await flushMicrotasks()
      })
      expect(deleteSpy).toHaveBeenCalledWith('room-arch-review')
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(
        container.querySelector('[data-testid="lounge-room-item-room-arch-review"]'),
      ).toBeNull()
    })
  })

  it('exercises compact HideHumanIdentityField: portaled ? tooltip, portaled themed modal, Escape preserves drawer, cancel keeps OFF, confirm + dontShowAgain persists in localStorage and saves immediately', async () => {
    await withMountedDom(async ({ doc, container, root, localStorage, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'room-drawer' })
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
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

      // Portaled drawer carries active theme directly in document.body
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(
        doc.body.querySelector('[data-testid="lounge-room-drawer"]')?.getAttribute('data-apsis-theme'),
      ).toBe('blue-hour')

      // UX-5: '?' help button opens a portaled tooltip in document.body (never clipped by 332px drawer)
      const helpBtn = doc.body.querySelector('[data-testid="lounge-drawer-hide-human-help"]')!
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-tooltip"]')).toBeNull()
      act(() => {
        helpBtn.click()
      })
      expect(container.querySelector('[data-testid="lounge-drawer-hide-human-tooltip"]')).toBeNull()
      const portaledTooltip = doc.body.querySelector('[data-testid="lounge-drawer-hide-human-tooltip"]')
      expect(portaledTooltip?.getAttribute('role')).toBe('tooltip')
      expect(portaledTooltip?.getAttribute('data-apsis-lounge-portal')).toBe('true')
      expect(portaledTooltip?.getAttribute('data-apsis-theme')).toBe('blue-hour')

      // Pressing Escape closes the portaled ? tooltip WITHOUT closing the drawer
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-tooltip"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      const toggle = doc.body.querySelector('[data-testid="lounge-drawer-hide-human-toggle"]')!
      expect(toggle.getAttribute('aria-checked')).toBe('false')

      // V2: First toggle ON -> opens confirmation modal portaled to document.body with active theme (NOT trapped in 332px drawer)
      act(() => {
        toggle.click()
      })
      expect(
        doc.body.querySelector('[data-testid="lounge-room-drawer"] [data-testid="lounge-drawer-hide-human-modal"]'),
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
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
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

      // Toggle ON again -> check "Don't show again" -> Confirm immediately saves & persists localStorage flag
      act(() => {
        toggle.click()
      })
      const dontShowCheckbox = doc.body.querySelector(
        '[data-testid="lounge-drawer-hide-human-dont-show"]',
      )!
      act(() => {
        dontShowCheckbox.click()
      })
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-hide-human-confirm"]')!.click()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      expect(localStorage.getItem(LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY)).toBe('1')
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ hideHumanIdentity: true }),
      )
      // Batch 3: Settings drawer uses instant-save (no Save footer)
      expect(doc.body.querySelector('[data-testid="lounge-drawer-save-btn"]')).toBeNull()

      // Toggling OFF then ON again now skips modal immediately and persists each change
      await act(async () => {
        toggle.click()
        await flushMicrotasks()
      })
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      await act(async () => {
        toggle.click()
        await flushMicrotasks()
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
    await withMountedDom(async ({ doc, container, root }) => {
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

      // UX-5: Cold room keeps data-room-state='indexed' internally without exposing noisy 'Saved/未加载' badge
      const coldRoomBtn = container.querySelector(
        '[data-testid="lounge-room-item-room-cold-archive"]',
      )!
      expect(coldRoomBtn.getAttribute('data-room-state')).toBe('indexed')
      expect(
        container.querySelector('[data-testid="lounge-room-indexed-room-cold-archive"]'),
      ).toBeNull()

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
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // Deep link targeting create mode opens LoungeCreateView and closes drawer
      await act(async () => {
        deepLink.push({ seq: 12, target: { mode: 'create' } })
        await flushMicrotasks()
      })
      expect(onConsumeDeepLink).toHaveBeenCalledWith(12)
      expect(container.querySelector('[data-testid="lounge-create-view"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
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

      // 1. Type a draft and trigger an in-flight send in Room A that will later fail
      const textareaA = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(textareaA, 'Private draft for Room A', 24)
      })
      const sendBtnA = container.querySelector('[data-apsis-metal-send="true"] button')!
      act(() => {
        sendBtnA.click()
      })

      // 2. Also trigger an in-flight file attachment preparation in Room A right before switching
      const fileInput = container.querySelector('input[type="file"]')!
      fileInput.files = [{ name: 'secret-a.txt', type: 'text/plain', size: 12 }]
      act(() => {
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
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

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(textarea, 'Standalone draft A', 18)
      })
      act(() => {
        container.querySelector('[data-apsis-metal-send="true"] button')!.click()
      })
      const fileInput = container.querySelector('input[type="file"]')!
      fileInput.files = [{ name: 'standalone-a.txt', type: 'text/plain', size: 10 }]
      act(() => {
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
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

      // UX-5: Slim single-line header has ONLY 2 persistent controls (merged members+settings trigger, memory badge)
      // — no duplicate settings button, no routing pill, no compact button, and no duplicate hops pill (hops live solely in LoungeRelayBar)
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
      expect(container.querySelector('[data-testid="lounge-header-settings-btn"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-memory"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-topic"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-members-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-routing"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-compact-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-hops"]')).toBeNull()

      // Active relay STILL keeps LoungeHeader free of duplicate hops pills; hops display exclusively in LoungeRelayBar
      const activeSpeakingRoom = {
        ...idleZeroRoom,
        routingMode: 'round_robin' as const,
        relay: {
          ...idleZeroRoom.relay,
          phase: 'speaking' as const,
          thinkingAgentId: 'architect',
          remainingRelayHops: 2,
        },
      }
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement(LoungeHeader, {
              room: activeSpeakingRoom,
              drawerOpen: false,
              onToggleDrawer: () => {},
              t: tEn,
            }),
            createElement(LoungeRelayBar, {
              room: activeSpeakingRoom,
              availableProfiles: activeSpeakingRoom.members,
              t: tEn,
            }),
          ),
        )
      })
      expect(container.querySelector('[data-testid="lounge-header-routing"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-header-hops"]')).toBeNull()
      // B3-P2-08: Obsolete maxRelayHops ratio badge is removed from LoungeRelayBar
      expect(container.querySelector('[data-testid="lounge-relay-hops"]')).toBeNull()

      const queuedRoom = {
        ...idleZeroRoom,
        relay: { ...idleZeroRoom.relay, phase: 'idle' as const, queuedAgentIds: ['critic'], remainingRelayHops: 1 },
      }
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement(LoungeHeader, {
              room: queuedRoom,
              drawerOpen: false,
              onToggleDrawer: () => {},
              t: tZh,
            }),
            createElement(LoungeRelayBar, {
              room: queuedRoom,
              availableProfiles: queuedRoom.members,
              t: tZh,
            }),
          ),
        )
      })
      expect(container.querySelector('[data-testid="lounge-header-hops"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-relay-hops"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-relay-queued"]')).not.toBeNull()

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

      // UX-5 Batch 3: Secondary options start collapsed under "More settings" with compact default summary
      expect(container.querySelector('[data-testid="lounge-create-user-persona-select"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-create-more-summary"]')?.textContent).toContain('Contextual')
      act(() => {
        container.querySelector('[data-testid="lounge-create-more-toggle"]')!.click()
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

      // Clicking "Manage" invokes onOpenUserPersonas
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
        expect.objectContaining({
          shouldActivate: expect.any(Function),
        }),
      )
    })

    // Also verify empty userPersonas renders fallback global option + help tip and omits userPersonaId on submit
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

      act(() => {
        container.querySelector('[data-testid="lounge-create-more-toggle"]')!.click()
      })
      const select = container.querySelector('[data-testid="lounge-create-user-persona-select"]')!
      expect(select.options.map(opt => opt.value)).toEqual([''])
      expect(select.options[0]?.textContent).toBe('Follow global default')
      expect(container.querySelector('[data-testid="lounge-manage-identities-btn"]')).toBeNull()
      // Empty hint is carried cleanly in the identity LoungeHelpTip aria-label
      const identityHelpBtn = container
        .querySelectorAll('button')
        .find(btn => btn.getAttribute('aria-label')?.includes('Operator'))
      expect(identityHelpBtn).not.toBeUndefined()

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
    await withMountedDom(async ({ doc, container, root, changeSelectValue }) => {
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

      const drawerSelect = doc.body.querySelector(
        '[data-testid="lounge-drawer-user-persona-select"]',
      )!
      expect(drawerSelect.value).toBe('product-morgan')
      expect(doc.body.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).toBeNull()

      // Manage identities link inside drawer works
      act(() => {
        doc.body.querySelector('[data-testid="lounge-manage-identities-btn"]')!.click()
      })
      expect(onOpenUserPersonas).toHaveBeenCalledTimes(1)

      // Clear room override back to "follow global default" (instant-saves userPersonaId: null!)
      await act(async () => {
        changeSelectValue(drawerSelect, '')
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          userPersonaId: null,
        }),
      )

      // Simulate a missing/deleted persona on the room -> displays calm warning notice with localized fallback
      await act(async () => {
        await adapter.updateRoom({
          sessionId: 'room-doc-polish',
          userPersonaId: 'removed-persona-id',
        })
        await flushMicrotasks()
      })
      const missingNotice = doc.body.querySelector(
        '[data-testid="lounge-drawer-user-persona-missing"]',
      )
      expect(missingNotice).not.toBeNull()
      expect(missingNotice?.textContent).toContain('You')

      // Missing persona sentinel stays inert until the user explicitly chooses a replacement or "Follow global default"
      const selectAfterMissing = doc.body.querySelector(
        '[data-testid="lounge-drawer-user-persona-select"]',
      )!
      expect(selectAfterMissing.value).toBe('__apsis_missing_persona__')

      await act(async () => {
        changeSelectValue(selectAfterMissing, '')
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          userPersonaId: null,
        }),
      )
      expect(doc.body.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).toBeNull()
    })
  })

  it('[P1-15] keeps missing userPersonaId clean on drawer open, omits userPersonaId when editing only title, and sends userPersonaId: null only when explicitly cleared', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue, changeSelectValue, dispatchKeyDown }) => {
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

      const personaSelect = doc.body.querySelector(
        '[data-testid="lounge-drawer-user-persona-select"]',
      )!
      expect(doc.body.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).not.toBeNull()
      expect(personaSelect.value).toBe('__apsis_missing_persona__')
      expect(personaSelect.options[0]?.value).toBe('__apsis_missing_persona__')

      // Edit ONLY the room title and press Enter -> instant-save payload MUST NOT include userPersonaId
      const titleInput = doc.body.querySelector('[data-testid="lounge-drawer-title-input"]')!
      act(() => {
        changeInputValue(titleInput, 'Docs Desk Renamed')
      })
      await act(async () => {
        dispatchKeyDown(titleInput, { key: 'Enter' })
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
      expect(doc.body.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).not.toBeNull()

      // Explicitly select "Follow global default" -> instant-save DOES send userPersonaId: null
      await act(async () => {
        changeSelectValue(personaSelect, '')
        await flushMicrotasks()
      })

      expect(updateSpy).toHaveBeenCalledTimes(2)
      expect(updateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'room-doc-polish',
          userPersonaId: null,
        }),
      )
      expect(doc.body.querySelector('[data-testid="lounge-drawer-user-persona-missing"]')).toBeNull()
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

      // 1. Open portaled drawer, then open HideHumanIdentity modal inside drawer
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-hide-human-toggle"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).not.toBeNull()

      // First Escape: closes modal ONLY (drawer stays open, Lounge does NOT close)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-hide-human-modal"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // Second Escape: closes drawer ONLY (Lounge does NOT close)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)

      // 2. Open drawer + open portaled compact confirm modal via composer Context Vial -> Escape closes modal without closing drawer or Lounge
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-apsis-context-vial="true"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-vial-compact="true"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-compact-confirm-modal"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')).not.toBeNull()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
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

      // 3. Focused editable composer / portaled mention popover blocks page Escape close
      const composer = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(composer, '@', 1)
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      act(() => {
        dispatchKeyDown(composer, { key: 'Escape' })
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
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
  it('enforces 1-character initials everywhere and caps MemberAvatarStack at 3 with +N chip and soft hairline separation (no opaque dark border)', async () => {
    expect(getLoungeAvatarInitial('Architect')).toBe('A')
    expect(getLoungeAvatarInitial('researcher')).toBe('R')
    expect(getLoungeAvatarInitial('Critic')).toBe('C')
    expect(getLoungeAvatarInitial('Alex Reviewer')).toBe('A')
    expect(getLoungeAvatarInitial('助理')).toBe('助')
    expect(getLoungeAvatarInitial('研究员')).toBe('研')
    expect(getLoungeAvatarInitial('   ')).toBe('·')

    const sharedCss = readFileSync(sharedCssPath, 'utf8')
    expect(sharedCss).not.toContain('border: 2px solid var(--apsis-surface-1);')
    expect(sharedCss).toContain('0 0 0 var(--apsis-line-width) color-mix(in srgb, var(--apsis-canvas)')

    await withMountedDom(async ({ doc, container, root }) => {
      const adapter = makeAdapter({ scenario: 'mention-picker' })
      const roomWith4 = adapter.state.getSnapshot().rooms[0]!
      expect(roomWith4.members).toHaveLength(4)

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, initialDrawerOpen: true, t: tEn }))
        await flushMicrotasks()
      })

      // Every fallback avatar across sidebar, header, message stream & portaled drawer renders strictly 1 character
      const avatars = doc.body.querySelectorAll('[data-apsis-lounge-avatar="true"][data-avatar-initial]')
      expect(avatars.length).toBeGreaterThan(0)
      for (const el of avatars) {
        const init = el.getAttribute('data-avatar-initial') ?? ''
        expect(Array.from(init).length, `expected 1-char initial, got "${init}"`).toBe(1)
        expect(el.textContent).toBe(init)
      }

      // Header no longer renders duplicate member avatar stacks; MemberAvatarStack itself enforces cap of 3 + "+1"
      expect(
        container.querySelector('[data-apsis-lounge-header="true"] [data-apsis-lounge-avatar-stack="true"]'),
      ).toBeNull()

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

// ---------------------------------------------------------------------------
// 9. UX-5 Overhaul Regressions (Create Slimming, Drawer Unsaved Guard,
//    Speaker Retry Dedup, Delete Next-Room Wake, SSE Banner Separation,
//    Archived Collapsible Section, Hover Action Menu & @ Outside-Click)
// ---------------------------------------------------------------------------

describe('ApsisLoungePage — UX-5 Overhaul Regressions', () => {
  it('slims LoungeCreateView (no nested sectionCard, collapsed more settings + summary, <2 disabled + inline error, Esc exits create back to room)', async () => {
    const createCss = readFileSync(createViewCssPath, 'utf8')
    expect(createCss).not.toContain('.sectionCard')

    await withMountedDom(async ({ container, root, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const onClose = vi.fn()
      const createSpy = vi
        .spyOn(adapter, 'createRoom')
        .mockRejectedValueOnce(new Error('Room limit reached'))

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, onClose, t: tZh }))
        await flushMicrotasks()
      })

      // Enter create mode from sidebar
      act(() => {
        container.querySelector('[data-testid="lounge-new-room-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-create-view"]')).not.toBeNull()

      // Secondary settings collapsed by default with compact summary (no maxRelayHops)
      expect(container.querySelector('[data-testid="lounge-create-more-body"]')).toBeNull()
      const summary = container.querySelector('[data-testid="lounge-create-more-summary"]')
      expect(summary?.textContent).toContain('情境发言')
      expect(summary?.textContent).not.toContain('接力')

      // <2 members disables submit button and shows inline hint beside submit bar
      const submitBtn = container.querySelector('[data-testid="lounge-create-submit-btn"]')!
      expect(submitBtn.disabled).toBe(true)
      expect(container.querySelector('[data-testid="lounge-create-min-hint"]')).not.toBeNull()

      // Select 2 partners -> enables submit button & clears hint
      act(() => {
        container.querySelector('[data-testid="lounge-create-member-architect"]')!.click()
        container.querySelector('[data-testid="lounge-create-member-researcher"]')!.click()
      })
      expect(submitBtn.disabled).toBe(false)
      expect(container.querySelector('[data-testid="lounge-create-min-hint"]')).toBeNull()

      // Backend failure renders inline error right next to submit button inside viewport
      await act(async () => {
        submitBtn.click()
        await flushMicrotasks()
      })
      expect(createSpy).toHaveBeenCalledTimes(1)
      expect(
        container.querySelector('[data-testid="lounge-create-validation-error"]')?.textContent,
      ).toContain('Room limit reached')

      // Pressing Escape while rooms exist returns to the previous active room WITHOUT closing Lounge
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="lounge-create-view"]')).toBeNull()
      expect(container.querySelector('[data-apsis-lounge-header="true"]')).not.toBeNull()
      expect(onClose).toHaveBeenCalledTimes(0)
    })
  })

  it('instant-saves drawer edits on Enter/backdrop/close, preserves title across immediate hideHumanIdentity save, and echoes honest compaction results via Context Vial', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
      const compactSpy = vi
        .spyOn(adapter, 'compactRoom')
        .mockResolvedValueOnce({
          compacted: false,
        })
        .mockResolvedValueOnce({
          compacted: true,
          shadowedSeqs: [1, 2, 3, 4],
        })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Open portaled drawer & verify backdrop exists directly in document.body without Save/Reset footer
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-backdrop"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-save-btn"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-reset-btn"]')).toBeNull()

      // Edit room title -> immediate hideHumanIdentity confirmation saves WITHOUT clobbering active title edit
      const titleInput = doc.body.querySelector('[data-testid="lounge-drawer-title-input"]')!
      act(() => {
        changeInputValue(titleInput, '架构讨论草稿')
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-hide-human-toggle"]')!.click()
      })
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-hide-human-confirm"]')!.click()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-title-input"]')!.value).toBe('架构讨论草稿')

      // Clicking backdrop closes drawer cleanly AND flushes pending title instant-save
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-backdrop"]')!.click()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      expect(updateSpy).toHaveBeenLastCalledWith({
        sessionId: 'room-arch-review',
        title: '架构讨论草稿',
      })

      // Trigger compaction from composer Context Vial and verify honest compaction feedback (nothing vs N compacted)
      act(() => {
        container.querySelector('[data-apsis-context-vial="true"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-vial-compact="true"]')!.click()
      })
      await act(async () => {
        const modal = doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
        await flushMicrotasks()
      })
      expect(compactSpy).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-testid="lounge-status-banner"]')?.textContent).toContain(
        '暂无需压缩',
      )

      act(() => {
        container.querySelector('[data-apsis-context-vial="true"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-vial-compact="true"]')!.click()
      })
      await act(async () => {
        const modal = doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
        await flushMicrotasks()
      })
      expect(compactSpy).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-testid="lounge-status-banner"]')?.textContent).toContain(
        '已整理 4 条历史',
      )
    })
  })

  it('deduplicates failed speaker reply with Retry button, renders persisted/localized user author, and falls back to itemId when recall summary is absent', async () => {
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const rawSnap = base.state.getSnapshot()
      const room = rawSnap.rooms[0]!
      const retrySpeaker = vi.fn().mockResolvedValue(undefined)

      const customSnap: LoungeSnapshot = {
        ...rawSnap,
        userPersonas: [],
        defaultUserPersonaId: null,
        humanDisplayName: 'User',
        rooms: [
          {
            ...room,
            effectiveHumanDisplayName: 'User',
          },
        ],
        timelines: {
          [room.sessionId]: {
            sessionId: room.sessionId,
            messages: [
              {
                id: 'msg-u-default',
                seq: 1,
                role: 'user',
                text: '中文默认称呼测试',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                senderDisplayName: 'User',
              },
              {
                id: 'msg-u-persisted',
                seq: 2,
                role: 'user',
                text: '持久化身份名测试',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 1000,
                senderDisplayName: '团子',
              },
              {
                id: 'msg-failed-critic',
                seq: 3,
                role: 'assistant',
                text: '[Critic failed to reply: Rate limit exceeded]',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 2000,
                interrupted: true,
                speaker: {
                  agentId: 'critic',
                  displayName: 'Critic',
                  accentColor: '#9FB6D4',
                  relayHop: 2,
                  turn: 2,
                  error: { code: 'RATE_LIMIT', message: 'Rate limit exceeded' },
                  recallSummary: [{ itemId: 'mem_raw_fallback_99', sourceKind: 'manual' }],
                },
              },
            ],
            liveDrafts: [],
            hasMore: false,
            nextBeforeSeq: null,
            loading: false,
            loadingOlder: false,
            streamConnected: true,
            error: null,
            streamDisconnected: false,
          },
        },
      }

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => customSnap,
          subscribe: () => () => {},
        },
        retrySpeaker,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      const userMsgs = container.querySelectorAll('article[data-role="user"]')
      expect(userMsgs[0]?.textContent).toContain('你')
      expect(userMsgs[0]?.textContent).not.toContain('User')
      expect(userMsgs[1]?.textContent).toContain('团子')

      const failedArticle = container.querySelector('[data-apsis-lounge-message="msg-failed-critic"]')!
      expect(failedArticle).not.toBeNull()
      // Suppresses legacy duplicate placeholder body and misleading interrupted badge
      expect(failedArticle.textContent).not.toContain('[Critic failed to reply:')
      expect(failedArticle.textContent).not.toContain('已中止')
      expect(
        container.querySelector('[data-testid="lounge-error-notice-msg-failed-critic"]')?.textContent,
      ).toContain('Rate limit exceeded')

      // Recall without summary falls back to itemId
      act(() => {
        container.querySelector('[data-testid="lounge-recall-pill-msg-failed-critic"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="lounge-recall-list-msg-failed-critic"]')?.textContent,
      ).toContain('mem_raw_fallback_99')

      // Clicking Retry triggers adapter.retrySpeaker
      await act(async () => {
        container.querySelector('[data-testid="lounge-retry-speaker-msg-failed-critic"]')!.click()
        await flushMicrotasks()
      })
      expect(retrySpeaker).toHaveBeenCalledWith(room.sessionId, {
        messageId: 'msg-failed-critic',
        agentId: 'critic',
      })
    })
  })

  it('wakes/loads the next room after deleting the active room and separates SSE streamDisconnected banner from history fetch errors', async () => {
    await withMountedDom(async ({ doc, container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const selectSpy = vi.spyOn(adapter, 'selectRoom')
      const openSpy = vi.spyOn(adapter, 'openRoom')

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // Delete active room-arch-review via hover '⋯' menu -> automatically selects next room (room-doc-polish)
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-delete"]')!.click()
      })
      await act(async () => {
        const modal = doc.body.querySelector('[data-testid="lounge-delete-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="lounge-header-title"]')?.textContent).toBe(
        'Documentation Desk',
      )
      expect(selectSpy).toHaveBeenCalledWith('room-doc-polish')

      // Delete room-doc-polish too -> auto-switches to cold room-cold-archive and invokes openRoom (never fake empty)
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-doc-polish"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-delete"]')!.click()
      })
      await act(async () => {
        const modal = doc.body.querySelector('[data-testid="lounge-delete-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
        await flushMicrotasks()
      })
      expect(selectSpy).toHaveBeenCalledWith('room-cold-archive')
      expect(openSpy).toHaveBeenCalledWith('room-cold-archive')
      expect(
        container
          .querySelector('[data-testid="lounge-room-item-room-cold-archive"]')
          ?.getAttribute('data-room-state'),
      ).toBe('loaded')
    })

    // Verify clean separation between SSE streamDisconnected warning banner and history error danger banner
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const rawSnap = base.state.getSnapshot()
      const room = rawSnap.rooms[0]!
      let currentSnap: LoungeSnapshot = {
        ...rawSnap,
        timelines: {
          ...rawSnap.timelines,
          [room.sessionId]: {
            ...rawSnap.timelines[room.sessionId]!,
            streamDisconnected: true,
            error: null,
          },
        },
      }
      const listeners = new Set<() => void>()
      const selectRoom = vi.fn().mockResolvedValue(undefined)
      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => currentSnap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        selectRoom,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="lounge-stream-disconnected-banner"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-stream-closed-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).toBeNull()

      // B-P2-02: Terminal streamClosed shows dedicated reconnect banner whose Retry invokes full selectRoom()
      act(() => {
        currentSnap = {
          ...currentSnap,
          timelines: {
            ...currentSnap.timelines,
            [room.sessionId]: {
              ...currentSnap.timelines[room.sessionId]!,
              streamDisconnected: false,
              streamClosed: true,
              error: null,
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-stream-closed-banner"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="lounge-stream-disconnected-banner"]')).toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="lounge-stream-closed-retry"]')!.click()
        await flushMicrotasks()
      })
      expect(selectRoom).toHaveBeenCalledWith(room.sessionId, { forceRefresh: true })

      // B-P2-01: History load / cold-wake error shows danger banner whose Retry invokes full selectRoom()
      act(() => {
        currentSnap = {
          ...currentSnap,
          timelines: {
            ...currentSnap.timelines,
            [room.sessionId]: {
              ...currentSnap.timelines[room.sessionId]!,
              streamDisconnected: false,
              streamClosed: false,
              error: 'HTTP 502 Bad Gateway',
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-stream-disconnected-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')?.textContent).toContain(
        'HTTP 502 Bad Gateway',
      )
      await act(async () => {
        container.querySelector('[data-testid="lounge-timeline-error-retry"]')!.click()
        await flushMicrotasks()
      })
      expect(selectRoom).toHaveBeenCalledTimes(2)
      expect(selectRoom).toHaveBeenLastCalledWith(room.sessionId, { forceRefresh: true })
    })
  })

  it('supports collapsible archived rooms section, portaled row quick actions (rename/archive/unarchive), and @ mention outside-click dismissal', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchDocumentPointerDown, dispatchKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const updateSpy = vi.spyOn(adapter, 'updateRoom')
      const onArchiveRoom = vi.fn()
      const onUnarchiveRoom = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            archivedSessionIds: new Set(['room-cold-archive']),
            onArchiveRoom,
            onUnarchiveRoom,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Archived room is hidden from main list and tucked under collapsible '已归档 (1)'
      expect(container.querySelector('[data-testid="lounge-room-item-room-cold-archive"]')).toBeNull()
      const archivedToggle = container.querySelector('[data-testid="lounge-archived-toggle"]')!
      expect(archivedToggle.textContent).toContain('已归档 (1)')

      // Expand archived section -> reveals archived room with Unarchive action in portaled '⋯' menu
      act(() => {
        archivedToggle.click()
      })
      expect(container.querySelector('[data-testid="lounge-room-item-room-cold-archive"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-cold-archive"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-action-menu"]')).not.toBeNull()
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-room-action-unarchive"]')!.click()
        await flushMicrotasks()
      })
      expect(onUnarchiveRoom).toHaveBeenCalledWith('room-cold-archive')

      // Archive an active room via '⋯' menu
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-doc-polish"]')!.click()
      })
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-room-action-archive"]')!.click()
        await flushMicrotasks()
      })
      expect(onArchiveRoom).toHaveBeenCalledWith('room-doc-polish')

      // Inline rename via '⋯' menu commits on Enter
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-rename"]')!.click()
      })
      const renameInput = container.querySelector(
        '[data-testid="lounge-room-rename-input-room-arch-review"]',
      )!
      expect(renameInput).not.toBeNull()
      act(() => {
        changeInputValue(renameInput, '核心评审室')
      })
      await act(async () => {
        dispatchKeyDown(renameInput, { key: 'Enter' })
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'room-arch-review', title: '核心评审室' }),
      )

      // '@' mention popover portals to document.body and closes cleanly on outside pointerdown
      const composer = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(composer, '@', 1)
      })
      expect(container.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      const headerTitle = container.querySelector('[data-testid="lounge-header-title"]')!
      act(() => {
        dispatchDocumentPointerDown(headerTitle)
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
    })
  })

  it('[B-P1-02, B-P1-03, B-P3-02] merges clean server fields without clobbering active scenario edit, allows frictionless navigation with instant-save, and auto-closes frozen modals on room switch/delete', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const deepLink = createDeepLinkSubject(null)
      const onOpenUserPersonas = vi.fn()
      const onArchiveRoom = vi.fn().mockResolvedValue(undefined)

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            deepLink: deepLink.observable,
            onOpenUserPersonas,
            onArchiveRoom,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Open drawer, expand collapsible Scenario editor, and edit ONLY scenario
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')).toBeNull()
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      act(() => {
        changeInputValue(doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!, '正在编辑的情景设定')
      })

      // B-P1-02 (field-level merge): External same-room title update MUST sync clean title WITHOUT wiping active scenario edit!
      await act(async () => {
        await adapter.updateRoom({ sessionId: 'room-arch-review', title: '外部同步的新标题' })
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-title-input"]')!.value).toBe('外部同步的新标题')
      expect(doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!.value).toBe('正在编辑的情景设定')

      // Collapse flushes scenario edit cleanly; Manage Identities works without blocking modal
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-collapse"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-manage-identities-btn"]')!.click()
      })
      expect(onOpenUserPersonas).toHaveBeenCalledTimes(1)

      // B-P1-03: Open compact confirm modal via composer Context Vial, then delete that room externally -> modal auto-closes!
      act(() => {
        container.querySelector('[data-apsis-context-vial="true"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-vial-compact="true"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')).not.toBeNull()
      await act(async () => {
        await adapter.deleteRoom('room-arch-review')
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')).toBeNull()
    })
  })

  it('[B-P2-04, B-P2-05, B-P2-06, B-P2-07, B-P2-10, B-P3-03] locks pending retry until retryOfMessageId commits, localizes persisted User even after persona switch, blocks send during async attachment reads, and enforces IME & live menu guards', async () => {
    // 1. B-P2-04 & B-P2-05: Retry pending lock + superseded failed card + persisted "User" stays "你" after persona switch
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const rawSnap = base.state.getSnapshot()
      const baseRoom = rawSnap.rooms[0]!
      const listeners = new Set<() => void>()
      const retrySpeaker = vi.fn().mockResolvedValue({
        accepted: true,
        sessionId: baseRoom.sessionId,
        turn: 5,
        agentId: 'critic',
        retryOfMessageId: 'msg-fail-1',
        mode: 'direct',
      })

      let snap: LoungeSnapshot = {
        ...rawSnap,
        rooms: [
          {
            ...baseRoom,
            // Room switched to Morgan Lin later, yet message 1 persisted 'User' at send time
            effectiveHumanDisplayName: 'Morgan Lin',
          },
        ],
        timelines: {
          [baseRoom.sessionId]: {
            sessionId: baseRoom.sessionId,
            messages: [
              {
                id: 'msg-persisted-default',
                seq: 1,
                role: 'user',
                text: '当时是默认身份',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                senderDisplayName: 'User',
              },
              {
                id: 'msg-legacy-missing',
                seq: 2,
                role: 'user',
                text: '历史未存署名',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 500,
              },
              {
                id: 'msg-fail-1',
                seq: 3,
                role: 'assistant',
                text: '',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 1000,
                speaker: {
                  agentId: 'critic',
                  displayName: 'Critic',
                  accentColor: '#9FB6D4',
                  relayHop: 1,
                  turn: 2,
                  error: { code: 'TIMEOUT', message: 'Upstream timeout' },
                },
              },
            ],
            liveDrafts: [],
            hasMore: false,
            nextBeforeSeq: null,
            loading: false,
            loadingOlder: false,
            streamConnected: true,
            error: null,
          },
        },
      }

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        retrySpeaker,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // B-P2-05: Persisted 'User' renders '你' (NOT 'Morgan Lin'), while truly absent senderDisplayName falls back to 'Morgan Lin'
      const userMsgs = container.querySelectorAll('article[data-role="user"]')
      expect(userMsgs[0]?.textContent).toContain('你')
      expect(userMsgs[0]?.textContent).not.toContain('Morgan Lin')
      expect(userMsgs[1]?.textContent).toContain('Morgan Lin')

      // B-P2-04: Clicking Retry keeps button disabled ('重试中…') even AFTER retrySpeaker resolves (anti-double-click!)
      const retryBtn = container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-1"]')!
      await act(async () => {
        retryBtn.click()
        await flushMicrotasks()
      })
      expect(retrySpeaker).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-1"]')!.disabled).toBe(true)
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-1"]')?.textContent).toContain('重试中')

      // Once a committed reply carrying retryOfMessageId arrives, original failed card softens to data-retried='true' with badge
      act(() => {
        const tl = snap.timelines[baseRoom.sessionId]!
        snap = {
          ...snap,
          timelines: {
            [baseRoom.sessionId]: {
              ...tl,
              messages: [
                ...tl.messages,
                {
                  id: 'msg-retry-ok-1',
                  seq: 4,
                  role: 'assistant',
                  text: '重试已成功恢复！',
                  createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 2000,
                  speaker: {
                    agentId: 'critic',
                    displayName: 'Critic',
                    accentColor: '#9FB6D4',
                    relayHop: 1,
                    turn: 3,
                    retryOfMessageId: 'msg-fail-1',
                  },
                },
              ],
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(
        container
          .querySelector('[data-testid="lounge-error-notice-msg-fail-1"]')
          ?.getAttribute('data-retried'),
      ).toBe('true')
      expect(container.querySelector('[data-testid="lounge-retried-badge-msg-fail-1"]')?.textContent).toContain('已重试')
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-1"]')).toBeNull()
    })

    // 2. B-P2-06 & B-P2-10: Pending async attachment read blocks submit + concurrent drops emit explicit max_count_exceeded + IME Escape guard
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchWindowKeyDown }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const room = base.state.getSnapshot().rooms[0]!
      const onSend = vi.fn().mockResolvedValue(undefined)
      let releaseFirstRead!: () => void
      const firstReadGate = new Promise<void>(resolve => {
        releaseFirstRead = resolve
      })
      let callCount = 0

      const adapter: LoungeAdapter = {
        ...base,
        async prepareAttachments(files, existingCount = 0) {
          callCount += 1
          if (callCount === 1) {
            await firstReadGate
          }
          const remaining = Math.max(0, 4 - existingCount)
          const accepted: LoungeAttachmentDraft[] = []
          const errors: Array<{ readonly fileName: string; readonly code: 'max_count_exceeded' }> = []
          files.forEach((file, idx) => {
            const name = file.name ?? `f${String(idx)}.txt`
            if (accepted.length < remaining) {
              accepted.push({
                id: `att-${String(callCount)}-${String(idx)}`,
                kind: 'file',
                name,
                mimeType: 'text/plain',
                sizeBytes: 12,
                dataBase64: 'aGVsbG8=',
                textPreview: 'hello',
              })
            } else {
              errors.push({ fileName: name, code: 'max_count_exceeded' })
            }
          })
          return { accepted, errors }
        },
      }

      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            room,
            adapter,
            onSend,
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      const fileInput = container.querySelector('input[type="file"]')!
      act(() => {
        changeInputValue(textarea, 'hi @', 4)
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      // B-P2-10: Window Escape during IME composition (keyCode: 229) MUST NOT dismiss mention popover
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', isComposing: true, keyCode: 229 })
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()

      // Type message text and trigger TWO concurrent file batches (3 + 3 > 4 max)
      act(() => {
        changeInputValue(textarea, 'With attachments', 16)
      })
      act(() => {
        fileInput.files = [{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c.txt' }]
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
        fileInput.files = [{ name: 'd.txt' }, { name: 'e.txt' }, { name: 'f.txt' }]
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
      })

      // While attachment read is pending, send button is disabled!
      expect(
        container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
      ).toBe('6')
      const sendBtn = container.querySelector('[data-apsis-metal-send="true"] button')!
      expect(sendBtn.disabled).toBe(true)

      // Release reads -> 4 accepted + explicit max_count_exceeded error shown (zero silent drop!)
      await act(async () => {
        releaseFirstRead()
        await flushMicrotasks(12)
      })
      expect(
        container.querySelector('[data-apsis-lounge-composer="true"]')?.getAttribute('data-pending-attachments'),
      ).toBe('0')
      expect(sendBtn.disabled).toBe(false)
      expect(container.querySelector('[data-testid="lounge-attach-error"]')).not.toBeNull()
    })

    // 3. B-P2-07 & B-P3-03: Action menu reads live relay state & toggles cleanly closed on re-click trigger
    await withMountedDom(async ({ doc, container, root }) => {
      const ctrl = makeControllablePhaseAdapter()
      const onArchiveRoom = vi.fn().mockResolvedValue(undefined)

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter: ctrl.adapter,
            onArchiveRoom,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      const moreBtn = container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!
      act(() => {
        moreBtn.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-action-menu"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-room-action-archive"]')!.disabled).toBe(false)

      // Live relay transitions to thinking while menu is already open -> Archive immediately disables!
      act(() => {
        ctrl.setPhase('thinking')
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-action-archive"]')!.disabled).toBe(true)

      // B-P3-03: Re-clicking the same trigger button toggles the menu cleanly closed
      act(() => {
        moreBtn.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-action-menu"]')).toBeNull()
    })
  })

  it('[R2-P1-01, R2-P1-02, R2-P3-01] sends minimal diff patch on scenario collapse, preserves open drawer on implicit same-room deep-link, closes on explicit openDrawer=false, and ignores Escape during IME composition', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const deepLink = createDeepLinkSubject(null)
      const updateSpy = vi.spyOn(adapter, 'updateRoom')

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            deepLink: deepLink.observable,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Open drawer, expand Scenario, and edit ONLY scenario
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      act(() => {
        changeInputValue(
          doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!,
          '仅修改情景设定',
        )
      })

      // R2-P3-01: Escape during CJK IME composition (isComposing / keyCode 229) MUST NOT close drawer
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', isComposing: true, keyCode: 229 })
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // R2-P1-02 (implicit openDrawer): Same-room deep link keeps drawer open with edit intact
      act(() => {
        deepLink.push({ seq: 81, target: { sessionId: 'room-arch-review' } })
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!.value).toBe('仅修改情景设定')

      // R2-P1-01: Collapsing scenario flushes strictly `{ sessionId, topic }` (omitting untouched fields)
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-collapse"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(1)
      expect(updateSpy.mock.calls[0]?.[0]).toEqual({
        sessionId: 'room-arch-review',
        topic: '仅修改情景设定',
      })

      // R2-P1-02 (explicit openDrawer: false): Closes open drawer cleanly
      act(() => {
        deepLink.push({ seq: 82, target: { sessionId: 'room-arch-review', openDrawer: false } })
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
    })
  })

  it('[R2-P1-03, R2-P2-06] guards async archive callback against createMode/navSeq/dirty-drawer races and re-verifies live relay busy state on deferred archive confirm', async () => {
    // 1. R2-P1-03: Entering create mode while async archive is in flight MUST NOT be hijacked when archive resolves
    await withMountedDom(async ({ doc, container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      let resolveArchive!: () => void
      const onArchiveRoom = vi.fn(
        () =>
          new Promise<void>(resolve => {
            resolveArchive = resolve
          }),
      )

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            onArchiveRoom,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Trigger archive on active room-arch-review
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      await act(async () => {
        doc.body.querySelector('[data-testid="lounge-room-action-archive"]')!.click()
        await flushMicrotasks()
      })
      expect(onArchiveRoom).toHaveBeenCalledWith('room-arch-review')

      // Before archive resolves, user enters Create Room mode
      act(() => {
        container.querySelector('[data-testid="lounge-new-room-btn"]')!.click()
      })
      expect(container.querySelector('[data-lounge-view="create"]')).not.toBeNull()

      // Resolve archive -> MUST remain in create mode (no forced room switch!)
      await act(async () => {
        resolveArchive()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-lounge-view="create"]')).not.toBeNull()
    })

    // 2. R2-P2-06: Archiving while live relay is active blocks archive and shows busy warning
    await withMountedDom(async ({ doc, container, root }) => {
      const ctrl = makeControllablePhaseAdapter()
      const onArchiveRoom = vi.fn().mockResolvedValue(undefined)

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter: ctrl.adapter,
            onArchiveRoom,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Open action menu while room is idle, then room transitions to thinking BEFORE clicking archive!
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        ctrl.setPhase('thinking')
      })
      const archiveItem = doc.body.querySelector('[data-testid="lounge-room-action-archive"]')!
      expect(archiveItem.disabled).toBe(true)
      await act(async () => {
        archiveItem.click()
        await flushMicrotasks()
      })

      // Live busy guard disables and blocks archive cleanly
      expect(onArchiveRoom).toHaveBeenCalledTimes(0)
    })
  })

  it('[R2-P2-05, R2-P2-07, R2-P3-02, R2-P3-04] unlocks pending retry on pre-start SSE error, rolls back composer draft atomically, isolates inline rename per room, and distinguishes compacted=false with refreshFailed', async () => {
    // 1. R2-P2-05 & R2-P3-04: Pre-start SSE error unlocks pending retry without sawActive, and compacted=false + refreshFailed shows accurate copy
    await withMountedDom(async ({ doc, container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const rawSnap = base.state.getSnapshot()
      const baseRoom = rawSnap.rooms[0]!
      const listeners = new Set<() => void>()
      const retrySpeaker = vi.fn().mockResolvedValue({
        accepted: true,
        sessionId: baseRoom.sessionId,
        turn: 5,
        agentId: 'critic',
        retryOfMessageId: 'msg-fail-r2',
        mode: 'direct',
      })
      const compactRoom = vi.fn().mockResolvedValue({
        compacted: false,
        refreshFailed: true,
      })

      let snap: LoungeSnapshot = {
        ...rawSnap,
        rooms: [baseRoom],
        timelines: {
          [baseRoom.sessionId]: {
            sessionId: baseRoom.sessionId,
            messages: [
              {
                id: 'msg-fail-r2',
                seq: 1,
                role: 'assistant',
                text: '',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                speaker: {
                  agentId: 'critic',
                  displayName: 'Critic',
                  accentColor: '#9FB6D4',
                  relayHop: 1,
                  turn: 1,
                  error: { code: 'TIMEOUT', message: 'Upstream timeout' },
                },
              },
            ],
            liveDrafts: [],
            hasMore: false,
            nextBeforeSeq: null,
            loading: false,
            loadingOlder: false,
            streamConnected: true,
            recentStreamErrors: [],
            error: null,
          },
        },
      }

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        retrySpeaker,
        compactRoom,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Click Retry -> button locks in '重试中…'
      await act(async () => {
        container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r2"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r2"]')!.disabled).toBe(true)

      // Pre-start SSE error arrives (room NEVER entered active relay, so sawActive stays false) -> unlocks immediately!
      act(() => {
        const tl = snap.timelines[baseRoom.sessionId]!
        snap = {
          ...snap,
          timelines: {
            [baseRoom.sessionId]: {
              ...tl,
              streamError: 'Retry cancelled pre-start',
              recentStreamErrors: [
                {
                  seq: 1,
                  code: 'APSIS_GROUP_RETRY_CANCELLED',
                  message: 'Retry cancelled pre-start',
                  agentId: 'critic',
                  retryOfMessageId: 'msg-fail-r2',
                },
              ],
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r2"]')!.disabled).toBe(false)

      // Second retry stays locked and is NOT prematurely unlocked by the old seq=1 error!
      await act(async () => {
        container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r2"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r2"]')!.disabled).toBe(true)

      // R2-P3-04: compactRoom returning { compacted: false, refreshFailed: true } displays non-misleading notice (triggered from Context Vial)
      act(() => {
        container.querySelector('[data-apsis-context-vial="true"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-vial-compact="true"]')!.click()
      })
      await act(async () => {
        const modal = doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
        await flushMicrotasks()
      })
      const bannerText = container.querySelector('[data-testid="lounge-status-banner"]')?.textContent ?? ''
      expect(bannerText).toContain('暂无需压缩')
      expect(bannerText).toContain('刷新消息失败')
      expect(bannerText).not.toContain('历史已整理')
    })

    // 2. R2-P2-07: Atomic draft rollback on send failure never leaks failed attachments into a newly typed message
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const room = base.state.getSnapshot().rooms[0]!
      const freshDraftStore = createApsisDraftStore()
      let rejectSend!: (err: Error) => void
      const onSend = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject
          }),
      )
      const adapter: LoungeAdapter = {
        ...base,
        async prepareAttachments() {
          return {
            accepted: [
              {
                id: 'att-r2-atomic',
                kind: 'file',
                name: 'old-spec.md',
                mimeType: 'text/markdown',
                sizeBytes: 18,
                dataBase64: 'b2xk',
                textPreview: 'old',
              },
            ],
            errors: [],
          }
        },
      }

      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            room,
            adapter,
            draftStore: freshDraftStore,
            onSend,
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      const fileInput = container.querySelector('input[type="file"]')!
      act(() => {
        changeInputValue(textarea, 'Old message with file', 21)
      })
      await act(async () => {
        fileInput.files = [{ name: 'old-spec.md' }]
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).not.toBeNull()

      // Send old message + attachment (in flight, composer clears)
      act(() => {
        container.querySelector('[data-apsis-metal-send="true"] button')!.click()
      })
      expect(textarea.value).toBe('')
      expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).toBeNull()

      // User starts typing a brand new message while old send is still in flight
      act(() => {
        changeInputValue(textarea, 'Brand new draft', 15)
      })

      // Old send fails -> MUST NOT restore old text OR old attachment onto the new draft!
      await act(async () => {
        rejectSend(new Error('Network failure'))
        await flushMicrotasks()
      })
      expect(textarea.value).toBe('Brand new draft')
      expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).toBeNull()
    })

    // 3. R2-P3-02: Inline rename blocks concurrent rename on another room while commit is in flight & ignores blur during commit
    await withMountedDom(async ({ doc, container, root, changeInputValue, dispatchKeyDown }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      let releaseRename!: () => void
      const origUpdate = adapter.updateRoom.bind(adapter)
      vi.spyOn(adapter, 'updateRoom').mockImplementation(
        input =>
          new Promise((resolve, reject) => {
            releaseRename = () => {
              void origUpdate(input).then(resolve, reject)
            }
          }),
      )

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Start rename on room-arch-review and press Enter (commit stays pending)
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-rename"]')!.click()
      })
      const renameInput = container.querySelector(
        '[data-testid="lounge-room-rename-input-room-arch-review"]',
      )!
      act(() => {
        changeInputValue(renameInput, '新标题A')
      })
      act(() => {
        dispatchKeyDown(renameInput, { key: 'Enter' })
      })

      // Blur during pending commit MUST NOT cancel or clear the input
      act(() => {
        renameInput.dispatchEvent(createFakeEvent('blur', { bubbles: false }))
      })
      expect(
        container.querySelector('[data-testid="lounge-room-rename-input-room-arch-review"]'),
      ).not.toBeNull()

      // Opening menu on room-doc-polish while room-arch-review is committing shows Rename disabled
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-doc-polish"]')!.click()
      })
      const secondRenameBtn = doc.body.querySelector('[data-testid="lounge-room-action-rename"]')!
      expect(secondRenameBtn.disabled).toBe(true)
      act(() => {
        secondRenameBtn.click()
      })
      expect(
        container.querySelector('[data-testid="lounge-room-rename-input-room-doc-polish"]'),
      ).toBeNull()

      // Release commit -> cleanly closes room-arch-review rename input
      await act(async () => {
        releaseRename()
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-testid="lounge-room-rename-input-room-arch-review"]'),
      ).toBeNull()
    })
  })

  it('[R3-B-P1-02, R3-B-P1-03, R3-B-P2-05, R3-B-P3-01] prevents createRoom/deleteRoom late callbacks from hijacking another room drawer, routes header toggle through dirty confirmation, and preserves tri-state directDeepLink dedup', async () => {
    // 1. R3-B-P1-02: Switching to another room & opening its drawer while createRoom is in flight stays intact when createRoom resolves
    await withMountedDom(async ({ doc, container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const origCreate = adapter.createRoom.bind(adapter)
      let releaseCreate!: () => void
      vi.spyOn(adapter, 'createRoom').mockImplementation(
        (input, opts) =>
          new Promise((resolve, reject) => {
            releaseCreate = () => {
              void origCreate(input, opts).then(resolve, reject)
            }
          }),
      )

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Enter create mode, select 2 members, click submit (stays in flight)
      act(() => {
        container.querySelector('[data-testid="lounge-new-room-btn"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-create-member-architect"]')!.click()
        container.querySelector('[data-testid="lounge-create-member-researcher"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-create-submit-btn"]')!.click()
      })

      // While createRoom is pending, user switches to room-doc-polish and opens its drawer
      await act(async () => {
        container.querySelector('[data-testid="lounge-room-item-room-doc-polish"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(adapter.state.getSnapshot().activeRoomId).toBe('room-doc-polish')

      // Resolve createRoom -> new room joins sidebar list, yet active room stays room-doc-polish AND its drawer stays open!
      await act(async () => {
        releaseCreate()
        await flushMicrotasks()
      })
      expect(adapter.state.getSnapshot().activeRoomId).toBe('room-doc-polish')
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
    })

    // 2. R3-B-P1-03: Late HTTP deleteRoom completion MUST NOT close another room's freshly opened drawer
    await withMountedDom(async ({ doc, container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const listeners = new Set<() => void>()
      let snap = base.state.getSnapshot()
      let resolveDeleteHttp!: () => void
      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        deleteRoom: vi.fn(
          () =>
            new Promise<void>(resolve => {
              resolveDeleteHttp = resolve
            }),
        ),
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Open active room-arch-review drawer -> open Delete modal via sidebar menu -> confirm delete (HTTP pending)
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-delete"]')!.click()
      })
      act(() => {
        const modal = doc.body.querySelector('[data-testid="lounge-delete-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
      })

      // Simulate `room_deleted` SSE arriving first: removes room-arch-review & switches activeRoomId to room-doc-polish
      act(() => {
        snap = {
          ...snap,
          rooms: snap.rooms.filter(r => r.sessionId !== 'room-arch-review'),
          activeRoomId: 'room-doc-polish',
        }
        for (const fn of listeners) fn()
      })
      // Old drawer owned by room-arch-review closed cleanly when room-arch-review vanished
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()

      // User explicitly opens room-doc-polish's drawer BEFORE delete HTTP returns
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // HTTP deleteRoom resolves -> MUST NOT close room-doc-polish's drawer!
      await act(async () => {
        resolveDeleteHttp()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
    })

    // 3. R3-B-P2-05 & R3-B-P3-01: Header toggle closes cleanly (instant-save) & directDeepLink preserves tri-state openDrawer
    await withMountedDom(async ({ doc, container, root }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            deepLink: { sessionId: 'room-arch-review' },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Open drawer via header button
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // R3-B-P3-01: Updating directDeepLink from openDrawer=undefined to openDrawer=false is NOT deduplicated away
      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            deepLink: { sessionId: 'room-arch-review', openDrawer: false },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
    })
  })

  it('[R3-B-P2-01, R3-B-P2-02, R3-B-P2-04] blocks cross-mount stale draft rollback, reconciles offline retry via authoritative pendingRetryMessageIds, and separates cancel info notice from dismissible streamError banner', async () => {
    // 1. R3-B-P2-01: Cross-mount draft revision guard (remounted composer typed & cleared -> failed old send does NOT resurrect old text)
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })
      const roomA = adapter.state.getSnapshot().rooms[0]!
      const roomB = adapter.state.getSnapshot().rooms[1]!
      const draftStore = createApsisDraftStore()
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
            key: `c:${roomA.sessionId}`,
            room: roomA,
            adapter,
            draftStore,
            onSend,
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })

      act(() => {
        changeInputValue(container.querySelector('[data-testid="lounge-composer-input"]')!, 'Stale msg', 9)
      })
      act(() => {
        container.querySelector('[data-apsis-metal-send="true"] button')!.click()
      })

      // Switch to Room B (unmounts Room A composer), then back to Room A (mounts fresh Room A composer)
      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            key: `c:${roomB.sessionId}`,
            room: roomB,
            adapter,
            draftStore,
            onSend: async () => {},
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })
      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            key: `c:${roomA.sessionId}`,
            room: roomA,
            adapter,
            draftStore,
            onSend: async () => {},
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })
      // User edits & clears on the remounted composer for Room A (bumping cross-mount draftRevision)
      const remountedTextarea = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(remountedTextarea, 'temp', 4)
      })
      act(() => {
        changeInputValue(remountedTextarea, '', 0)
      })
      expect(draftStore.getLoungeDraft(roomA.sessionId)).toBe('')

      // Old send from earlier mount rejects -> MUST NOT write stale text back into draftStore!
      await act(async () => {
        rejectSend(new Error('Late failure'))
        await flushMicrotasks()
      })
      expect(draftStore.getLoungeDraft(roomA.sessionId)).toBe('')
      expect(remountedTextarea.value).toBe('')
    })

    // 2. R3-B-P2-02 & R3-B-P2-04: Authoritative pendingRetryMessageIds unlock after room-return handshake + cancel notice vs dismissible streamError
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const rawSnap = base.state.getSnapshot()
      const roomA = {
        ...rawSnap.rooms[0]!,
        relay: { ...rawSnap.rooms[0]!.relay, pendingRetryMessageIds: [] as readonly string[] },
      }
      const roomB = rawSnap.rooms[1]!
      const listeners = new Set<() => void>()
      const clearStreamError = vi.fn((sid: string) => {
        const tl = snap.timelines[sid]
        if (!tl) return
        snap = {
          ...snap,
          timelines: { ...snap.timelines, [sid]: { ...tl, streamError: null } },
        }
        for (const fn of listeners) fn()
      })
      const retrySpeaker = vi.fn().mockResolvedValue({
        accepted: true,
        sessionId: roomA.sessionId,
        turn: 4,
        agentId: 'critic',
        retryOfMessageId: 'msg-fail-r3',
        mode: 'direct',
      })

      let snap: LoungeSnapshot = {
        ...rawSnap,
        rooms: [roomA, roomB],
        activeRoomId: roomA.sessionId,
        timelines: {
          ...rawSnap.timelines,
          [roomA.sessionId]: {
            sessionId: roomA.sessionId,
            messages: [
              {
                id: 'msg-fail-r3',
                seq: 1,
                role: 'assistant',
                text: '',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                speaker: {
                  agentId: 'critic',
                  displayName: 'Critic',
                  accentColor: '#9FB6D4',
                  relayHop: 1,
                  turn: 1,
                  error: { code: 'TIMEOUT', message: 'Upstream timeout' },
                },
              },
            ],
            liveDrafts: [],
            hasMore: false,
            nextBeforeSeq: null,
            loading: false,
            loadingOlder: false,
            streamConnected: true,
            relaySyncSeq: 1,
            recentStreamErrors: [],
            streamError: null,
            error: null,
          },
        },
      }

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        retrySpeaker,
        clearStreamError,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Click Retry -> HTTP resolves while stale relaySyncSeq=1 still shows [] -> MUST STAY LOCKED (zero enqueue race!)
      await act(async () => {
        container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r3"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r3"]')!.disabled).toBe(true)

      // Simulate returning to Room A after offline cancel: fresh SSE handshake bumps relaySyncSeq to 2 with idle pendingRetryMessageIds: []
      act(() => {
        const tl = snap.timelines[roomA.sessionId]!
        snap = {
          ...snap,
          timelines: {
            ...snap.timelines,
            [roomA.sessionId]: {
              ...tl,
              relaySyncSeq: 2,
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-retry-speaker-msg-fail-r3"]')!.disabled).toBe(false)

      // R3-B-P2-04: APSIS_GROUP_RETRY_CANCELLED triggers gentle info notice (NOT danger error banner)
      act(() => {
        const tl = snap.timelines[roomA.sessionId]!
        snap = {
          ...snap,
          timelines: {
            ...snap.timelines,
            [roomA.sessionId]: {
              ...tl,
              recentStreamErrors: [
                {
                  seq: 5,
                  code: 'APSIS_GROUP_RETRY_CANCELLED',
                  message: 'Cancelled',
                  agentId: 'critic',
                  retryOfMessageId: 'msg-fail-r3',
                },
              ],
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-status-banner"]')?.textContent).toContain(
        '已取消本次重试',
      )
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).toBeNull()

      // Dismiss info notice, then inject a pure streamError -> shows dismissible danger banner
      act(() => {
        container.querySelector('[data-testid="lounge-status-banner-dismiss"]')!.click()
      })
      act(() => {
        const tl = snap.timelines[roomA.sessionId]!
        snap = {
          ...snap,
          timelines: {
            ...snap.timelines,
            [roomA.sessionId]: {
              ...tl,
              streamError: 'Provider upstream error',
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="lounge-timeline-error-dismiss"]')!.click()
      })
      expect(clearStreamError).toHaveBeenCalledWith(roomA.sessionId)
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).toBeNull()
    })
  })

  it('[R4-B-P1-01, R4-B-P1-02, R4-B-P2-01, R4-B-P2-02, R4-B-P3-02] preserves drafts across hot-disable, migrates drawer ownership on room switch, guards cross-mount attachment intake, disables authoritative pendingRetryMessageIds + delayed ack unlock, and resurfaces repeated same-text errors', async () => {
    // 1. R4-B-P1-01: Hot-disable (available: false, rooms: []) MUST NOT wipe persisted Lounge drafts
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const draftStore = createApsisDraftStore()
      draftStore.setLoungeDraft('room-arch-review', 'Unsaved architecture draft')
      const listeners = new Set<() => void>()
      const liveSnap = base.state.getSnapshot()
      let snap: LoungeSnapshot = { ...liveSnap, roomsAuthoritative: true }

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, draftStore, t: tZh }))
        await flushMicrotasks()
      })
      expect(draftStore.getLoungeDraft('room-arch-review')).toBe('Unsaved architecture draft')

      // Simulate plugin hot-disable: available -> false, rooms -> []
      act(() => {
        snap = {
          ...snap,
          available: false,
          roomsAuthoritative: false,
          rooms: [],
          activeRoomId: null,
          timelines: {},
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-unavailable-view"]')).not.toBeNull()
      // Draft MUST survive hot-disable intact!
      expect(draftStore.getLoungeDraft('room-arch-review')).toBe('Unsaved architecture draft')

      // Re-enable service -> room draft is still intact!
      act(() => {
        snap = { ...liveSnap, roomsAuthoritative: true }
        for (const fn of listeners) fn()
      })
      expect(draftStore.getLoungeDraft('room-arch-review')).toBe('Unsaved architecture draft')

      // R5-B-P1-01: Partial scan snapshot (available: true, roomsAuthoritative: false while indexReady=false)
      // missing a cold room MUST NOT wipe its persisted draft!
      act(() => {
        snap = {
          ...liveSnap,
          available: true,
          roomsAuthoritative: false,
          rooms: liveSnap.rooms.filter(r => r.sessionId !== 'room-arch-review'),
        }
        for (const fn of listeners) fn()
      })
      expect(draftStore.getLoungeDraft('room-arch-review')).toBe('Unsaved architecture draft')
    })

    // 2. R4-B-P1-02: Opening clean drawer on Room A, clicking Room B, editing Room B's drawer,
    // and deleting Room A MUST NOT close Room B's dirty drawer!
    await withMountedDom(async ({ doc, container, root, changeInputValue }) => {
      const adapter = makeAdapter({ scenario: 'active-chat' })

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Open clean drawer on room-arch-review
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // Switch to room-doc-polish via sidebar (drawer stays open and migrates ownership to room-doc-polish)
      await act(async () => {
        container.querySelector('[data-testid="lounge-room-item-room-doc-polish"]')!.click()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // Expand Room B's scenario inside the drawer and start editing
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      act(() => {
        changeInputValue(
          doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!,
          '房间B情景草稿',
        )
      })

      // Delete old room-arch-review via sidebar quick menu -> confirm delete
      act(() => {
        container.querySelector('[data-testid="lounge-room-more-room-arch-review"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-room-action-delete"]')!.click()
      })
      await act(async () => {
        const modal = doc.body.querySelector('[data-testid="lounge-delete-confirm-modal"]')!
        const btns = modal.querySelectorAll('button')
        btns[btns.length - 1]!.click()
        await flushMicrotasks()
      })

      // Room B's drawer MUST stay open with its active scenario edit completely intact!
      expect(doc.body.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!.value).toBe(
        '房间B情景草稿',
      )
    })

    // 3. R4-B-P2-01: Cross-mount async file intake bumps draftRevision IMMEDIATELY so an earlier
    // failed send cannot roll back stale text while new attachments are still encoding
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const roomA = base.state.getSnapshot().rooms[0]!
      const roomB = base.state.getSnapshot().rooms[1]!
      const draftStore = createApsisDraftStore()
      let rejectSend!: (err: Error) => void
      let resolvePrepare!: (res: Awaited<ReturnType<LoungeAdapter['prepareAttachments']>>) => void
      const adapter: LoungeAdapter = {
        ...base,
        prepareAttachments: () =>
          new Promise(resolve => {
            resolvePrepare = resolve
          }),
      }

      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            key: `m1:${roomA.sessionId}`,
            room: roomA,
            adapter,
            draftStore,
            onSend: () =>
              new Promise<void>((_resolve, reject) => {
                rejectSend = reject
              }),
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })

      act(() => {
        changeInputValue(container.querySelector('[data-testid="lounge-composer-input"]')!, 'Old draft', 9)
      })
      act(() => {
        container.querySelector('[data-apsis-metal-send="true"] button')!.click()
      })

      // Unmount Composer 1 -> mount Composer 2 for Room A -> drop file (encoding stays pending!)
      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            key: `m-other:${roomB.sessionId}`,
            room: roomB,
            adapter,
            draftStore,
            onSend: async () => {},
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })
      await act(async () => {
        root.render(
          createElement(LoungeComposer, {
            key: `m2:${roomA.sessionId}`,
            room: roomA,
            adapter,
            draftStore,
            onSend: async () => {},
            onStopRelay: async () => {},
            t: tEn,
          }),
        )
      })
      act(() => {
        const fileInput = container.querySelector('input[type="file"]')!
        fileInput.files = [{ name: 'fresh.txt' }]
        fileInput.dispatchEvent(createFakeEvent('change', { bubbles: true }))
      })

      // Earlier send rejects BEFORE prepareAttachments finishes -> MUST NOT restore 'Old draft'!
      await act(async () => {
        rejectSend(new Error('Earlier send failed'))
        await flushMicrotasks()
      })
      expect(draftStore.getLoungeDraft(roomA.sessionId)).toBe('')
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe('')

      await act(async () => {
        resolvePrepare({
          accepted: [
            {
              id: 'att-fresh',
              kind: 'file',
              name: 'fresh.txt',
              mimeType: 'text/plain',
              sizeBytes: 5,
              dataBase64: 'aGVsbG8=',
            },
          ],
          errors: [],
        })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe('')
      expect(container.querySelector('[data-testid="lounge-pending-attachments"]')).not.toBeNull()
    })

    // 4. R4-B-P2-02 & R4-B-P3-02: Fresh mount respects server pendingRetryMessageIds, delayed HTTP ack
    // after returning SSE handshake still unlocks, and repeated identical streamError text resurfaces
    await withMountedDom(async ({ container, root }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const rawSnap = base.state.getSnapshot()
      const roomBase = rawSnap.rooms[0]!
      const listeners = new Set<() => void>()
      let resolveDelayedRetry!: (res: {
        accepted: true
        sessionId: string
        turn: number
        agentId: string
        retryOfMessageId: string
        mode: 'direct'
      }) => void

      let snap: LoungeSnapshot = {
        ...rawSnap,
        roomsAuthoritative: true,
        rooms: [
          {
            ...roomBase,
            relay: { ...roomBase.relay, pendingRetryMessageIds: ['msg-server-pending'] },
          },
        ],
        timelines: {
          [roomBase.sessionId]: {
            sessionId: roomBase.sessionId,
            messages: [
              {
                id: 'msg-server-pending',
                seq: 1,
                role: 'assistant',
                text: '',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
                speaker: {
                  agentId: 'critic',
                  displayName: 'Critic',
                  accentColor: '#9FB6D4',
                  relayHop: 1,
                  turn: 1,
                  error: { code: 'TIMEOUT', message: 'Timeout 1' },
                },
              },
              {
                id: 'msg-delayed-ack',
                seq: 2,
                role: 'assistant',
                text: '',
                createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 1000,
                speaker: {
                  agentId: 'architect',
                  displayName: 'Architect',
                  accentColor: '#7FA8D4',
                  relayHop: 1,
                  turn: 2,
                  error: { code: 'TIMEOUT', message: 'Timeout 2' },
                },
              },
            ],
            liveDrafts: [],
            hasMore: false,
            nextBeforeSeq: null,
            loading: false,
            loadingOlder: false,
            streamConnected: true,
            relaySyncSeq: 1,
            streamError: 'Same upstream error',
            streamErrorSeq: 1,
            error: null,
          },
        },
      }

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        retrySpeaker: () =>
          new Promise(resolve => {
            resolveDelayedRetry = resolve
          }),
        // Omit clearStreamError to explicitly exercise local dismissedStreamErrorSig + streamErrorSeq!
        clearStreamError: undefined,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // R4-B-P2-02 (Part 1): Freshly mounted page immediately disables button for server-authoritative pendingRetryMessageIds!
      expect(
        container.querySelector('[data-testid="lounge-retry-speaker-msg-server-pending"]')!.disabled,
      ).toBe(true)

      // R4-B-P3-02: Dismiss streamError #1 -> later independent streamError #2 with IDENTICAL text resurfaces!
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="lounge-timeline-error-dismiss"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).toBeNull()
      act(() => {
        const tl = snap.timelines[roomBase.sessionId]!
        snap = {
          ...snap,
          timelines: {
            [roomBase.sessionId]: {
              ...tl,
              streamError: 'Same upstream error',
              streamErrorSeq: 2,
            },
          },
        }
        for (const fn of listeners) fn()
      })
      expect(container.querySelector('[data-testid="lounge-timeline-error-banner"]')).not.toBeNull()

      // R4-B-P2-02 (Part 2): Click retry on msg-delayed-ack (pre-request relaySyncSeq=1), returning SSE
      // handshake lands FIRST (relaySyncSeq=2, idle + pendingRetryMessageIds: []), THEN delayed HTTP ack resolves -> unlocks!
      act(() => {
        container.querySelector('[data-testid="lounge-retry-speaker-msg-delayed-ack"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="lounge-retry-speaker-msg-delayed-ack"]')!.disabled,
      ).toBe(true)
      act(() => {
        const tl = snap.timelines[roomBase.sessionId]!
        snap = {
          ...snap,
          rooms: [
            {
              ...roomBase,
              relay: { ...roomBase.relay, pendingRetryMessageIds: [] },
            },
          ],
          timelines: {
            [roomBase.sessionId]: {
              ...tl,
              relaySyncSeq: 2,
            },
          },
        }
        for (const fn of listeners) fn()
      })
      await act(async () => {
        resolveDelayedRetry({
          accepted: true,
          sessionId: roomBase.sessionId,
          turn: 3,
          agentId: 'architect',
          retryOfMessageId: 'msg-delayed-ack',
          mode: 'direct',
        })
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-testid="lounge-retry-speaker-msg-delayed-ack"]')!.disabled,
      ).toBe(false)
    })
  })
})

describe('UX-5 Batch 2 — Single-Chat Shell Unification (Focus Stage, Unified Drawer & Standard Rightbar)', () => {
  it('supports ApsisSessionDrawer scope="lounge" with fuzzy search, rename, archive, and non-flashing delete while keeping character/all scopes free of groups', async () => {
    await withMountedDom(async ({ container, root, doc, changeInputValue }) => {
      const deletedIds: string[] = []
      const renamedCalls: Array<{ id: string; title: string }> = []
      const selectedLoungeIds: string[] = []
      let newLoungeCount = 0

      const loungeSessions = [
        {
          id: 'grp-room-1',
          title: '谁是卧底群聊',
          isGroup: true,
          blank: false,
          archived: false,
          running: false,
          updatedAt: Date.now(),
          loungeTopic: '五个 AI 找卧底',
          loungeMemberNames: ['大肥鱼', '极其喵', '大小姐', '防御龙'],
        },
        {
          id: 'grp-room-archived',
          title: '旧的客厅归档',
          isGroup: true,
          blank: false,
          archived: true,
          running: false,
          updatedAt: Date.now() - 86_400_000,
        },
      ]
      const singleSessions = [
        {
          id: 'single-1',
          title: '单聊日常',
          agentId: 'liora',
          isGroup: false,
          blank: false,
          archived: false,
          running: false,
          updatedAt: Date.now(),
        },
      ]

      await act(async () => {
        root.render(
          createElement(ApsisSessionDrawer, {
            sessions: singleSessions,
            loungeSessions,
            activeLoungeRoomId: 'grp-room-1',
            scope: 'lounge',
            portalDialog: false,
            onNewLoungeRoom: () => {
              newLoungeCount += 1
            },
            onSelectLoungeRoom: id => {
              selectedLoungeIds.push(id)
            },
            onRenameLoungeRoom: (id, title) => {
              renamedCalls.push({ id, title })
            },
            onDeleteLoungeRoom: async id => {
              deletedIds.push(id)
            },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Lounge scope renders group rooms, excludes single chats, and highlights active room
      expect(container.querySelector('[data-apsis-session-row="grp-room-1"]')).not.toBeNull()
      expect(
        container.querySelector('[data-apsis-session-row="grp-room-1"]')?.getAttribute('data-active'),
      ).toBe('true')
      expect(container.querySelector('[data-apsis-session-row="single-1"]')).toBeNull()

      // Clicking `+` creates a new Lounge room
      act(() => {
        container.querySelector('[data-apsis-drawer-new="true"]')!.click()
      })
      expect(newLoungeCount).toBe(1)

      // Clicking row selects the Lounge room
      act(() => {
        container
          .querySelector('[data-apsis-session-row="grp-room-1"] [data-apsis-row-trigger="true"]')!
          .click()
      })
      expect(selectedLoungeIds).toEqual(['grp-room-1'])

      // Fuzzy search matches member names and scenario topic
      const searchInput = container.querySelector('[data-apsis-drawer-search="true"]')!
      act(() => {
        changeInputValue(searchInput, '极其喵')
      })
      expect(container.querySelector('[data-apsis-session-row="grp-room-1"]')).not.toBeNull()
      act(() => {
        changeInputValue(searchInput, '不存在的关键词')
      })
      expect(container.querySelector('[data-apsis-session-row="grp-room-1"]')).toBeNull()
      act(() => {
        changeInputValue(searchInput, '')
      })

      // Row action menu -> Delete opens confirmation modal directly without flashing and confirms delete
      act(() => {
        container
          .querySelector('[data-apsis-session-row="grp-room-1"] [data-apsis-row-menu-trigger="true"]')!
          .click()
      })
      expect(container.querySelector('[data-apsis-row-action="fork"]')).toBeNull()
      expect(container.querySelector('[data-apsis-row-action="pin"]')).toBeNull()
      act(() => {
        container.querySelector('[data-apsis-row-action="delete"]')!.click()
      })
      const confirmBtn =
        container.querySelector('[data-apsis-delete-confirm="true"]') ??
        doc.body.querySelector('[data-apsis-delete-confirm="true"]')
      expect(confirmBtn).not.toBeNull()
      await act(async () => {
        confirmBtn!.click()
        await flushMicrotasks()
      })
      expect(deletedIds).toEqual(['grp-room-1'])

      // Switching to scope="all" strictly excludes group rooms
      await act(async () => {
        root.render(
          createElement(ApsisSessionDrawer, {
            sessions: [...singleSessions, ...loungeSessions],
            loungeSessions,
            scope: 'all',
            portalDialog: false,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-apsis-session-row="single-1"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-session-row="grp-room-1"]')).toBeNull()
    })
  })

  it('wires ApsisLeftRail Lounge hover/re-click, Focus-stage overlay without unmounting single chat, and standard Rightbar Lounge settings', async () => {
    await withMountedDom(async ({ container, root, doc }) => {
      let hoveredLounge = 0
      let toggledDrawer = 0
      await act(async () => {
        root.render(
          createElement(ApsisLeftRail, {
            activeId: 'lounge',
            characters: [],
            drawerOpen: false,
            onHoverLounge: () => {
              hoveredLounge += 1
            },
            onRequestOpenLoungeDrawer: () => {
              toggledDrawer += 1
            },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })
      const loungeBtn = container.querySelector('[data-apsis-rail-id="lounge"]')!
      expect(loungeBtn.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        loungeBtn.click()
      })
      expect(toggledDrawer).toBe(1)

      // Focus overlay keeps single-chat conversation mounted & hidden underneath while suppressing edge outline
      const layoutStore = createApsisLayoutStore({ initialPosture: 'focus', spatialRailEnabled: true })
      const geometry = resolveShellGeometry(layoutStore.getState())
      await act(async () => {
        root.render(
          createElement(ApsisShellView, {
            geometry,
            posture: 'focus',
            drawerOpen: false,
            mainContent: createElement('div', { 'data-testid': 'single-chat-mounted' }, 'single'),
            focusOverlayContent: createElement('div', { 'data-testid': 'lounge-focus-stage' }, 'lounge'),
            edgeOutlineContent: createElement('div', { 'data-testid': 'single-edge-outline' }, 'outline'),
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="single-chat-mounted"]')).not.toBeNull()
      expect(
        container
          .querySelector('[data-apsis-main-conversation-layer="true"]')
          ?.getAttribute('aria-hidden'),
      ).toBe('true')
      expect(container.querySelector('[data-testid="lounge-focus-stage"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="single-edge-outline"]')).toBeNull()
      expect(container.querySelector('[data-apsis-page-shell="true"]')).toBeNull()

      // ApsisLoungePage hideRoomList + rightbarBridge projects settings cleanly into host Rightbar
      // and never auto-dismisses confirmation modals on transient non-authoritative snapshots
      const baseAdapter = createMockLoungeAdapter({ scenario: 'active-room', locale: 'zh' })
      let snap: LoungeSnapshot = { ...baseAdapter.state.getSnapshot(), roomsAuthoritative: true }
      const listeners = new Set<() => void>()
      const wrappedAdapter: LoungeAdapter = {
        ...baseAdapter,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
      }
      const rightbarBridge = createLoungeRightbarBridge()
      const rightbarPortalHost = doc.createElement('div')
      doc.body.appendChild(rightbarPortalHost)
      rightbarBridge.setPortalHost(rightbarPortalHost as unknown as HTMLElement)
      let bridgeUpdateCount = 0
      const unsubBridge = rightbarBridge.state.subscribe(() => {
        bridgeUpdateCount += 1
      })

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter: wrappedAdapter,
            hideRoomList: true,
            rightbarBridge,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-apsis-lounge-room-list="true"]')).toBeNull()
      expect(rightbarBridge.getState().open).toBe(false)

      // Clicking far-right gear icon opens settings via portal into standard Rightbar host (zero update loop)
      await act(async () => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(rightbarBridge.getState().open).toBe(true)
      expect(rightbarPortalHost.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(bridgeUpdateCount).toBeLessThanOrEqual(2)

      // Host requestClose() cleanly closes settings
      await act(async () => {
        rightbarBridge.requestClose()
        await flushMicrotasks()
      })
      expect(rightbarBridge.getState().open).toBe(false)
      expect(rightbarPortalHost.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
      unsubBridge()
      rightbarPortalHost.remove()
      expect(hoveredLounge).toBe(0)
    })
  })

  it('Batch 3: renders LoungeMemberStrip quick-@ rail, unlimited collapsible Scenario, persona-first Roster, 3-card Speaking instant-save, and composer Context Vial', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const baseSnap = base.state.getSnapshot()
      const enrichedRooms = baseSnap.rooms.map((r, i) =>
        i === 0
          ? {
              ...r,
              contextUsage: {
                estimatedTokens: 38400,
                usedTokens: 38400,
                contextWindow: 128000,
                percent: 30,
                systemTokens: 6400,
                messageTokens: 32000,
                surfaceMessageCount: 14,
                canCompact: true,
              },
            }
          : r,
      )
      const listeners = new Set<() => void>()
      let currentSnap: LoungeSnapshot = {
        ...baseSnap,
        rooms: enrichedRooms,
        autoCompactionThresholdRatio: 0.75,
      }
      const updateRoom = vi.fn(async (input: Parameters<LoungeAdapter['updateRoom']>[0]) => {
        currentSnap = {
          ...currentSnap,
          rooms: currentSnap.rooms.map(r =>
            r.sessionId === input.sessionId
              ? {
                  ...r,
                  ...(input.title !== undefined ? { title: input.title } : {}),
                  ...(input.topic !== undefined ? { topic: input.topic } : {}),
                  ...(input.routingMode !== undefined ? { routingMode: input.routingMode } : {}),
                  ...(input.memberAgentIds !== undefined
                    ? { memberAgentIds: [...input.memberAgentIds] }
                    : {}),
                }
              : r,
          ),
        }
        for (const fn of listeners) fn()
      })
      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => currentSnap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        updateRoom,
      }

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // 1. Vertical LoungeMemberStrip renders all room members and clicking inserts `@DisplayName ` into composer
      const strip = container.querySelector('[data-testid="lounge-member-strip"]')
      expect(strip).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="lounge-member-strip-architect"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe(
        '@Architect ',
      )

      // 2. Composer embeds single-chat ApsisContextVial displaying live context usage percentage & triggering compact modal
      const vialBtn = container.querySelector('[data-apsis-context-vial="true"]')
      expect(vialBtn).not.toBeNull()
      expect(vialBtn?.getAttribute('data-percent')).toBe('30')
      act(() => {
        vialBtn!.click()
      })
      const vialTotals = doc.body.querySelector('[data-apsis-vial-totals="true"]')
      expect(vialTotals?.textContent).toContain('38.4k')
      expect(vialTotals?.textContent).toContain('128k')
      act(() => {
        doc.body.querySelector('[data-apsis-vial-compact="true"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')).not.toBeNull()
      act(() => {
        const modal = doc.body.querySelector('[data-testid="lounge-compact-confirm-modal"]')!
        modal.querySelectorAll('button')[0]!.click()
      })

      // 3. Settings drawer: clean headings (no composite "A与B"), collapsed unlimited Scenario, persona before AI roster, 3 Speaking cards
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      const drawer = doc.body.querySelector('[data-testid="lounge-room-drawer"]')!
      expect(drawer.textContent).not.toContain('设置与成员')
      expect(drawer.textContent).not.toContain('发言与身份')
      expect(drawer.textContent).not.toContain('历史与管理')
      expect(drawer.textContent).not.toContain('单轮接力上限')
      expect(drawer.textContent).not.toContain('记忆模式')

      // Persona selector sits above AI member roster list inside 成员 section
      const personaEl = drawer.querySelector('[data-testid="lounge-drawer-user-persona-select"]')!
      const rosterEl = drawer.querySelector('[data-testid="lounge-drawer-roster-list"]')!
      const drawerNodes = drawer.querySelectorAll('[data-testid]')
      expect(drawerNodes.indexOf(personaEl)).toBeLessThan(drawerNodes.indexOf(rosterEl))

      // Collapsible Scenario expands to unlimited-length textarea (>200 chars saved intact!)
      expect(drawer.querySelector('[data-testid="lounge-drawer-topic-input"]')).toBeNull()
      act(() => {
        drawer.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      const longScenario = '设定背景：'.repeat(60)
      expect(longScenario.length).toBeGreaterThan(200)
      const topicEl = drawer.querySelector('[data-testid="lounge-drawer-topic-input"]')!
      expect(topicEl.getAttribute('maxlength')).toBeNull()
      act(() => {
        changeInputValue(topicEl, longScenario)
      })
      await act(async () => {
        drawer.querySelector('[data-testid="lounge-drawer-scenario-collapse"]')!.click()
        await flushMicrotasks()
      })
      expect(updateRoom).toHaveBeenCalledWith({
        sessionId: 'room-arch-review',
        topic: longScenario,
      })

      // Speaking mode 3 radio cards instant-save cleanly
      const routingCards = drawer.querySelectorAll('button[role="radio"][data-testid^="lounge-drawer-routing-"]')
      expect(routingCards.map(el => el.getAttribute('data-testid'))).toEqual([
        'lounge-drawer-routing-mention_and_judge',
        'lounge-drawer-routing-round_robin',
        'lounge-drawer-routing-mention_only',
      ])
      await act(async () => {
        drawer.querySelector('[data-testid="lounge-drawer-routing-round_robin"]')!.click()
        await flushMicrotasks()
      })
      expect(updateRoom).toHaveBeenLastCalledWith({
        sessionId: 'room-arch-review',
        routingMode: 'round_robin',
      })
      expect(
        drawer
          .querySelector('[data-testid="lounge-drawer-routing-round_robin"]')
          ?.getAttribute('aria-checked'),
      ).toBe('true')
    })
  })

  it('Batch 3 Review Regressions [B3-P1-01, B3-P1-02, B3-P2-02, B3-P2-03, B3-P2-06]: protects instant-save revert/error/roster receipts, disambiguates colliding @mentions, avoids fake 128k window, and dismisses @mention on vial open', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue, changeSelectValue, dispatchKeyDown }) => {
      const base = makeAdapter({ scenario: 'active-chat' })
      const baseSnap = base.state.getSnapshot()
      const listeners = new Set<() => void>()
      const pendingCalls: Array<{
        readonly input: Parameters<LoungeAdapter['updateRoom']>[0]
        readonly resolve: () => void
        readonly reject: (err: Error) => void
      }> = []

      // Room with unknown contextWindow (null) & colliding member names ('Sam' x2 + 'all')
      const baseRoom = baseSnap.rooms[0]!
      const roomWithCollisions: LoungeRoomSummary = {
        ...baseRoom,
        topic: '初始情景A',
        memberAgentIds: ['architect', 'researcher', 'critic'],
        members: [
          { agentId: 'architect', displayName: 'Sam', bio: '', accentColor: '' },
          { agentId: 'researcher', displayName: 'Sam', bio: '', accentColor: '' },
          { agentId: 'critic', displayName: 'all', bio: '', accentColor: '' },
        ],
        contextUsage: {
          estimatedTokens: 2400,
          usedTokens: 2400,
          contextWindow: null,
          percent: null,
          systemTokens: 400,
          messageTokens: 2000,
          surfaceMessageCount: 4,
          canCompact: true,
        },
      }
      let snap: LoungeSnapshot = {
        ...baseSnap,
        rooms: [roomWithCollisions, ...baseSnap.rooms.slice(1)],
        availableProfiles: [
          ...roomWithCollisions.members,
          { agentId: 'editor', displayName: 'Editor', bio: '', accentColor: '' },
        ],
      }

      const emit = () => {
        for (const fn of listeners) fn()
      }

      const updateRoom = vi.fn((input: Parameters<LoungeAdapter['updateRoom']>[0]) => {
        return new Promise<LoungeRoomSummary>((resolve, reject) => {
          pendingCalls.push({
            input,
            resolve: () => {
              snap = {
                ...snap,
                rooms: snap.rooms.map(r => {
                  if (r.sessionId !== input.sessionId) return r
                  const nextIds = input.memberAgentIds ? [...input.memberAgentIds] : r.memberAgentIds
                  return {
                    ...r,
                    ...(input.title !== undefined ? { title: input.title } : {}),
                    ...(input.topic !== undefined ? { topic: input.topic } : {}),
                    ...(input.routingMode !== undefined ? { routingMode: input.routingMode } : {}),
                    memberAgentIds: nextIds,
                    members: nextIds.map(
                      id =>
                        snap.availableProfiles.find(p => p.agentId === id) ?? {
                          agentId: id,
                          displayName: id,
                          bio: '',
                          accentColor: '',
                        },
                    ),
                  }
                }),
              }
              emit()
              resolve(snap.rooms[0]!)
            },
            reject: err => {
              reject(err)
            },
          })
        })
      })

      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        updateRoom,
      }
      const freshDraftStore = createApsisDraftStore()

      await act(async () => {
        root.render(createElement(ApsisLoungePage, { adapter, draftStore: freshDraftStore, t: tZh }))
        await flushMicrotasks()
      })

      // B3-P2-02: Colliding display names ('Sam' x2) and reserved '@all' member disambiguate cleanly to @agentId
      act(() => {
        container.querySelector('[data-testid="lounge-member-strip-researcher"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe(
        '@researcher ',
      )
      act(() => {
        container.querySelector('[data-testid="lounge-member-strip-critic"]')!.click()
      })
      expect(container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe(
        '@researcher @critic ',
      )

      // B3-P2-03 & B3-P2-06: Unknown contextWindow never fabricates 128k, and opening vial dismisses @mention popover
      const composer = container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        changeInputValue(composer, '@', 1)
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      const vialBtn = container.querySelector('[data-apsis-context-vial="true"]')!
      expect(vialBtn.getAttribute('data-percent')).toBe('unknown')
      expect(vialBtn.textContent).toContain('~2.4k')
      act(() => {
        vialBtn.click()
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      expect(doc.body.querySelector('[data-apsis-vial-totals="true"]')?.textContent).toBe('~2.4k')
      expect(doc.body.querySelector('[data-apsis-vial-window="true"]')?.textContent).toContain('待获取')

      // B3-P1-01: Topic edit A -> B (in-flight) -> revert A queues A; failed B never wipes newer edit C
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      const topicEl = doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!
      act(() => {
        changeInputValue(topicEl, '情景B')
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-collapse"]')!.click()
      })
      expect(pendingCalls).toHaveLength(1)
      expect(pendingCalls[0]!.input.topic).toBe('情景B')

      // While B is in-flight, reopen and revert back to server's original '初始情景A' -> MUST still queue A!
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      act(() => {
        changeInputValue(doc.body.querySelector('[data-testid="lounge-drawer-topic-input"]')!, '初始情景A')
        doc.body.querySelector('[data-testid="lounge-drawer-scenario-collapse"]')!.click()
      })
      expect(pendingCalls).toHaveLength(2)
      expect(pendingCalls[1]!.input.topic).toBe('初始情景A')

      // Reject B while A is newer -> local value stays '初始情景A', then resolve A
      await act(async () => {
        pendingCalls[0]!.reject(new Error('network blip'))
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')?.textContent).toContain(
        '初始情景A',
      )
      await act(async () => {
        pendingCalls[1]!.resolve()
        await flushMicrotasks()
      })
      pendingCalls.length = 0

      // B3-P1-02: Rapid roster edits (add editor -> remove critic -> receipt for add arrives -> move researcher up) NEVER resurrects critic!
      act(() => {
        changeSelectValue(doc.body.querySelector('[data-testid="lounge-drawer-add-select"]')!, 'editor')
      })
      act(() => {
        doc.body.querySelector('[data-testid="lounge-drawer-remove-critic"]')!.click()
      })
      expect(pendingCalls).toHaveLength(2)
      expect(pendingCalls[0]!.input.memberAgentIds).toEqual(['architect', 'researcher', 'critic', 'editor'])
      expect(pendingCalls[1]!.input.memberAgentIds).toEqual(['architect', 'researcher', 'editor'])

      // Intermediate receipt for step 1 (still containing critic) arrives while step 2 is in flight
      await act(async () => {
        pendingCalls[0]!.resolve()
        await flushMicrotasks()
      })
      const orderAfterIntermediate = doc.body
        .querySelectorAll('[data-testid^="lounge-drawer-member-"]')
        .map(el => el.getAttribute('data-testid')!.replace('lounge-drawer-member-', ''))
      expect(orderAfterIntermediate).toEqual(['architect', 'researcher', 'editor'])

      // Reorder researcher up before step 2 settles -> step 3 MUST NOT include removed critic
      act(() => {
        dispatchKeyDown(doc.body.querySelector('[data-testid="lounge-drawer-member-researcher"]')!, {
          key: 'ArrowUp',
          altKey: true,
        })
      })
      expect(pendingCalls).toHaveLength(3)
      expect(pendingCalls[2]!.input.memberAgentIds).toEqual(['researcher', 'architect', 'editor'])

      await act(async () => {
        pendingCalls[1]!.resolve()
        pendingCalls[2]!.resolve()
        await flushMicrotasks()
      })
    })
  })

  it('UX-5 Polish: anchors member strip beside composer, supports Option C scenario expand modal with instant-save, protects in-flight edits/newlines/focus trap, and guards persistent settings Escape/outside clicks', async () => {
    await withMountedDom(
      async ({
        doc,
        container,
        root,
        changeInputValue,
        dispatchKeyDown,
        dispatchDocumentPointerDown,
        dispatchWindowKeyDown,
      }) => {
      const { shouldCloseLoungeRightbarOnEscape } = await import('../src/client/shell/layout-store.js')
      const base = makeAdapter({ scenario: 'active-chat' })
      const baseSnap = base.state.getSnapshot()
      const activeRoomId = baseSnap.activeRoomId!
      const listeners = new Set<() => void>()
      let snap: LoungeSnapshot = {
        ...baseSnap,
        rooms: baseSnap.rooms.map(r =>
          r.sessionId === activeRoomId ? { ...r, topic: '初始情景A' } : r,
        ),
      }
      const pendingUpdates: Array<{
        readonly input: Parameters<LoungeAdapter['updateRoom']>[0]
        readonly resolve: () => void
        readonly reject: (err: Error) => void
      }> = []
      const updateRoom = vi.fn((input: Parameters<LoungeAdapter['updateRoom']>[0]) => {
        return new Promise<LoungeRoomSummary>((resolve, reject) => {
          pendingUpdates.push({
            input,
            resolve: () => {
              snap = {
                ...snap,
                rooms: snap.rooms.map(r =>
                  r.sessionId === input.sessionId
                    ? {
                        ...r,
                        ...(input.title !== undefined ? { title: input.title } : {}),
                        ...(input.topic !== undefined ? { topic: input.topic } : {}),
                      }
                    : r,
                ),
              }
              for (const fn of listeners) fn()
              resolve(snap.rooms.find(r => r.sessionId === input.sessionId)!)
            },
            reject,
          })
        })
      })
      const adapter: LoungeAdapter = {
        ...base,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        updateRoom,
      }
      const rightbarBridge = createLoungeRightbarBridge()
      const rightbarHost = doc.createElement('div')
      doc.body.appendChild(rightbarHost)
      rightbarBridge.setPortalHost(rightbarHost as unknown as HTMLElement)

      await act(async () => {
        root.render(
          createElement(ApsisLoungePage, {
            adapter,
            hideRoomList: true,
            rightbarBridge,
            draftStore: createApsisDraftStore(),
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // 1. Member strip is anchored inside the composer wrapper beside the input box
      const composerDock = container.querySelector('[data-apsis-lounge-composer="true"]')!
      const stripInComposer = composerDock.querySelector('[data-testid="lounge-member-strip"]')
      expect(stripInComposer).not.toBeNull()
      act(() => {
        stripInComposer!.querySelector('[data-testid="lounge-member-strip-architect"]')!.click()
      })
      const composerInput = container.querySelector('[data-testid="lounge-composer-input"]')!
      expect(composerInput.value).toContain('@')

      // 2. Open persistent Rightbar settings panel -> has × close button and ignores outside clicks
      act(() => {
        container.querySelector('[data-testid="lounge-header-settings-btn"]')!.click()
      })
      expect(rightbarBridge.getState().open).toBe(true)
      expect(rightbarHost.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()
      expect(rightbarHost.querySelector('[data-testid="lounge-drawer-close-btn"]')).not.toBeNull()

      // Clicking outside the settings card MUST NOT auto-dismiss the persistent settings panel
      act(() => {
        dispatchDocumentPointerDown(composerInput)
      })
      expect(rightbarBridge.getState().open).toBe(true)
      expect(rightbarHost.querySelector('[data-testid="lounge-room-drawer"]')).not.toBeNull()

      // P2-04 & P2-05: Shell Escape helper ignores docked mode, defaultPrevented, and open @mention popover,
      // while composer @mention Escape stops propagation & prevents default.
      expect(
        shouldCloseLoungeRightbarOnEscape(
          { key: 'Escape', defaultPrevented: false },
          { rightbarOpen: true, rightbarMode: 'docked', doc },
        ),
      ).toBe(false)
      expect(
        shouldCloseLoungeRightbarOnEscape(
          { key: 'Escape', defaultPrevented: false },
          { rightbarOpen: true, rightbarMode: 'float', doc },
        ),
      ).toBe(true)

      act(() => {
        changeInputValue(composerInput, '@', 1)
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).not.toBeNull()
      expect(
        shouldCloseLoungeRightbarOnEscape(
          { key: 'Escape', defaultPrevented: false },
          { rightbarOpen: true, rightbarMode: 'float', doc },
        ),
      ).toBe(false)
      act(() => {
        dispatchKeyDown(composerInput, { key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="lounge-mention-popover"]')).toBeNull()
      expect(
        shouldCloseLoungeRightbarOnEscape(
          { key: 'Escape', defaultPrevented: true },
          { rightbarOpen: true, rightbarMode: 'float', doc },
        ),
      ).toBe(false)
      // R2-P2-03: Repeat & modified Escape MUST NOT cascade-close the float/fullscreen rightbar
      expect(
        shouldCloseLoungeRightbarOnEscape(
          { key: 'Escape', repeat: true, defaultPrevented: false },
          { rightbarOpen: true, rightbarMode: 'float', doc },
        ),
      ).toBe(false)
      expect(
        shouldCloseLoungeRightbarOnEscape(
          { key: 'Escape', shiftKey: true, defaultPrevented: false },
          { rightbarOpen: true, rightbarMode: 'float', doc },
        ),
      ).toBe(false)

      // 3. R2-P2-01: Inline edit '情景B\n\n' -> blur while moving focus to 「放大」 -> resolve in handoff gap -> modal keeps '\n\n'!
      act(() => {
        rightbarHost.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')!.click()
      })
      const inlineTextarea = rightbarHost.querySelector('[data-testid="lounge-drawer-topic-input"]')!
      const expandBtn = rightbarHost.querySelector('[data-testid="lounge-drawer-scenario-modal-open"]')!
      act(() => {
        changeInputValue(inlineTextarea, '情景B\n\n')
        inlineTextarea.blur()
        expandBtn.focus()
      })
      expect(pendingUpdates).toHaveLength(1)
      expect(pendingUpdates[0]!.input.topic).toBe('情景B')
      // Resolve while focus sits on the 「放大」 button (neither textarea focused yet)
      await act(async () => {
        pendingUpdates[0]!.resolve()
        await flushMicrotasks()
      })
      act(() => {
        expandBtn.click()
      })
      const modal = doc.body.querySelector('[data-testid="lounge-scenario-modal"]')!
      expect(modal).not.toBeNull()
      expect(modal.getAttribute('aria-modal')).toBe('true')
      const modalTextarea = doc.body.querySelector('[data-testid="lounge-scenario-modal-textarea"]')!
      const modalCloseBtn = doc.body.querySelector('[data-testid="lounge-scenario-modal-close"]')!
      expect(modalTextarea.value).toBe('情景B\n\n')

      // P2-03 (R1): Shift+Tab from close button wraps focus cleanly inside the modal to textarea (never escapes)
      act(() => {
        modalCloseBtn.focus()
        dispatchWindowKeyDown({ key: 'Tab', shiftKey: true })
      })
      expect(doc.activeElement).toBe(modalTextarea)

      // R2-P1-01: Save B2 (in-flight) -> type C while B2 is in-flight -> B2 resolves MUST NOT show '已保存' ->
      // C submits & fails -> C draft MUST NOT be wiped AND modal shows inline error + Retry!
      act(() => {
        changeInputValue(modalTextarea, '情景B2')
        modalTextarea.blur()
      })
      expect(pendingUpdates).toHaveLength(2)
      expect(pendingUpdates[1]!.input.topic).toBe('情景B2')

      act(() => {
        changeInputValue(modalTextarea, '情景C\n\n')
      })
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal-count"]')?.textContent).toContain('5 字')

      // Resolve superseded B2 while C is already typed locally -> MUST NOT flash '已保存' or overwrite C!
      await act(async () => {
        pendingUpdates[1]!.resolve()
        await flushMicrotasks()
      })
      expect(modalTextarea.value).toBe('情景C\n\n')
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal-save-status"]')).toBeNull()

      // Submit C and fail -> draft '情景C\n\n' stays intact, modal surfaces error + retry button!
      act(() => {
        modalTextarea.blur()
      })
      expect(pendingUpdates).toHaveLength(3)
      expect(pendingUpdates[2]!.input.topic).toBe('情景C')
      await act(async () => {
        pendingUpdates[2]!.reject(new Error('transient save failure'))
        await flushMicrotasks()
      })
      expect(modalTextarea.value).toBe('情景C\n\n')
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal-save-error"]')).not.toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal-save-status"]')).toBeNull()

      // Clicking Retry re-submits C and succeeds while preserving trailing newlines
      act(() => {
        doc.body.querySelector('[data-testid="lounge-scenario-modal-retry"]')!.click()
      })
      expect(pendingUpdates).toHaveLength(4)
      expect(pendingUpdates[3]!.input.topic).toBe('情景C')
      await act(async () => {
        pendingUpdates[3]!.resolve()
        await flushMicrotasks()
      })
      expect(modalTextarea.value).toBe('情景C\n\n')
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal-save-error"]')).toBeNull()
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal-save-status"]')?.textContent).toBe('已保存')

      // R2-P2-02: CJK IME composition pre-edit MUST NOT autosave while composing (both isComposing and compositionstart/end); commits after compositionend
      vi.useFakeTimers()
      try {
        const reactPropsKey = Object.keys(modalTextarea).find(k => k.startsWith('__reactProps$'))!
        const modalProps = (modalTextarea as unknown as Record<string, Record<string, (e: unknown) => void>>)[reactPropsKey]!
        act(() => {
          modalProps.onCompositionStart?.({})
          changeInputValue(modalTextarea, '情景C qingjing', undefined, { isComposing: true })
        })
        act(() => {
          vi.advanceTimersByTime(1000)
        })
        expect(pendingUpdates).toHaveLength(4)

        act(() => {
          modalProps.onCompositionEnd?.({ currentTarget: { value: '情景C 中文' } })
        })
        act(() => {
          vi.advanceTimersByTime(700)
        })
        expect(pendingUpdates).toHaveLength(5)
        expect(pendingUpdates[4]!.input.topic).toBe('情景C 中文')
        await act(async () => {
          pendingUpdates[4]!.resolve()
          await flushMicrotasks()
        })
      } finally {
        vi.useRealTimers()
      }

      // Pressing Escape closes ONLY the scenario modal and keeps settings drawer open
      await act(async () => {
        dispatchWindowKeyDown({ key: 'Escape' })
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="lounge-scenario-modal"]')).toBeNull()
      expect(rightbarBridge.getState().open).toBe(true)

      // Clicking × closes the persistent settings panel cleanly
      act(() => {
        rightbarHost.querySelector('[data-testid="lounge-drawer-close-btn"]')!.click()
      })
      expect(rightbarBridge.getState().open).toBe(false)
      expect(rightbarHost.querySelector('[data-testid="lounge-room-drawer"]')).toBeNull()
    })
  })
})
