import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import { createLiveLoungeAdapter } from '../src/client/lounge/adapters.js'
import { LoungeComposer } from '../src/client/lounge/components/LoungeComposer.js'
import { LoungeMemberStrip } from '../src/client/lounge/components/LoungeMemberStrip.js'
import { LoungeRoomDrawer } from '../src/client/lounge/components/LoungeRoomDrawer.js'
import { LoungeAvatarBadge } from '../src/client/lounge/components/LoungeShared.js'
import { createMockLoungeAdapter } from '../src/client/lounge/mock-adapters.js'
import type { LoungeMember, LoungeRoomSummary } from '../src/client/lounge/types.js'
import { createLiveMemoryPageAdapter } from '../src/client/memory-page/adapters.js'
import { AgentProfileTab } from '../src/client/memory-page/components/AgentProfileTab.js'
import { MemoryBrowserTab } from '../src/client/memory-page/components/MemoryBrowserTab.js'
import { AgentAvatarBadge } from '../src/client/memory-page/components/MemoryPageShared.js'
import { SharedMaintenanceView } from '../src/client/memory-page/components/SharedMaintenanceView.js'
import { createMockMemoryPageAdapter } from '../src/client/memory-page/mock-adapters.js'
import { createApsisDraftStore, MAX_DRAFT_CHARS } from '../src/client/navigation/draft-store.js'
import { AppearanceSection } from '../src/client/settings/components/AppearanceSection.js'
import { GeneralSection } from '../src/client/settings/components/GeneralSection.js'
import { MemoryMaintenancePanel } from '../src/client/settings/components/MemoryMaintenancePanel.js'
import { ModelsSection } from '../src/client/settings/components/ModelsSection.js'
import { normalizeSettingsUiLang } from '../src/client/settings/components/SettingsControls.js'
import { createMockSettingsAdapter } from '../src/client/settings/mock-adapters.js'
import {
  createLiveSettingsAdapter,
  sanitizeProviderHeaders,
  SettingsMutationError,
  validateCustomProviderId,
} from '../src/client/settings/settings-adapters.js'
import { createWeatherClient } from '../src/client/settings/weather-client.js'
import type {
  ApsisCoreInfraClientLike,
  ApsisMemoryStoreSnapshotLike,
} from '../src/client/chat/apsis-stores.js'
import type {
  RealWeatherServerState,
  SettingsMemorySectionAdapter,
  SettingsMemoryState,
} from '../src/client/settings/types.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

// ---------------------------------------------------------------------------
// Pure-Node interactive DOM harness (no jsdom dependency, supports React 19)
// ---------------------------------------------------------------------------

interface FakeEventInit {
  readonly bubbles?: boolean
  readonly cancelable?: boolean
  readonly key?: string
  readonly code?: string
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly target?: unknown
  readonly relatedTarget?: unknown
}

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  immediatePropagationStopped: boolean
  target: unknown
  currentTarget: unknown
  relatedTarget: unknown
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  isComposing: boolean
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

function createFakeEvent(type: string, init?: FakeEventInit): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    immediatePropagationStopped: false,
    target: init?.target ?? null,
    currentTarget: null,
    relatedTarget: init?.relatedTarget ?? null,
    key: init?.key ?? '',
    code: init?.code ?? '',
    ctrlKey: Boolean(init?.ctrlKey),
    altKey: Boolean(init?.altKey),
    shiftKey: Boolean(init?.shiftKey),
    metaKey: Boolean(init?.metaKey),
    isComposing: Boolean(init?.isComposing),
    preventDefault() {
      if (evt.cancelable) evt.defaultPrevented = true
    },
    stopPropagation() {
      evt.propagationStopped = true
    },
    stopImmediatePropagation() {
      evt.propagationStopped = true
      evt.immediatePropagationStopped = true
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
        const prefixIdx = body.indexOf('^=')
        const eqIdx = body.indexOf('=')
        if (eqIdx === -1) {
          if (!el.hasAttribute(body.trim())) return false
        } else if (prefixIdx !== -1 && prefixIdx + 1 === eqIdx) {
          const name = body.slice(0, prefixIdx).trim()
          let expected = body.slice(eqIdx + 1).trim()
          if (
            (expected.startsWith('"') && expected.endsWith('"')) ||
            (expected.startsWith("'") && expected.endsWith("'"))
          ) {
            expected = expected.slice(1, -1)
          }
          const actual = el.getAttribute(name)
          if (!actual || !actual.startsWith(expected)) return false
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
    scrollHeight = 80
    clientHeight = 80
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
    getAttributeNames(): string[] {
      return [...this.attributes.keys()]
    }
    get textContent(): string {
      return this.childNodes
        .map(n => (n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : ''))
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

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
    hidden = false
    readonly windowCaptureListeners = new Map<string, Set<(e: FakeEvent) => void>>()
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

      const winCaptureListeners = this.windowCaptureListeners
      const winListeners = this.windowListeners
      const isCaptureOption = (options?: boolean | { readonly capture?: boolean }): boolean =>
        typeof options === 'boolean' ? options : Boolean(options?.capture)
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        requestAnimationFrame: (cb: FrameRequestCallback) => {
          const id = setTimeout(() => cb(Date.now()), 0)
          return id as unknown as number
        },
        cancelAnimationFrame: (id: number) => {
          clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
        },
        getComputedStyle: () => ({ minHeight: '76px', maxHeight: '320px' }),
        addEventListener(
          type: string,
          fn: (e: FakeEvent) => void,
          options?: boolean | { readonly capture?: boolean },
        ) {
          const map = isCaptureOption(options) ? winCaptureListeners : winListeners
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
          options?: boolean | { readonly capture?: boolean },
        ) {
          const map = isCaptureOption(options) ? winCaptureListeners : winListeners
          map.get(type)?.delete(fn)
        },
        dispatchEvent(evt: FakeEvent) {
          const captureSet = winCaptureListeners.get(evt.type)
          if (captureSet) {
            for (const fn of [...captureSet]) {
              fn(evt)
              if (evt.immediatePropagationStopped) break
            }
          }
          if (!evt.propagationStopped) {
            const bubbleSet = winListeners.get(evt.type)
            if (bubbleSet) {
              for (const fn of [...bubbleSet]) {
                fn(evt)
                if (evt.immediatePropagationStopped) break
              }
            }
          }
          return !evt.defaultPrevented
        },
        matchMedia: () => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
        getSelection: () => ({
          anchorNode: null,
          anchorOffset: 0,
          focusNode: null,
          focusOffset: 0,
          rangeCount: 0,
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
  const win = doc.defaultView
  const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!

  function changeInputValue(el: FakeElement, nextValue: string): void {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  function changeSelectValue(el: FakeElement, nextValue: string): void {
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    for (const opt of el.options) {
      opt.selected = opt.value === nextValue
    }
    if (tracker) tracker.setValue(prev)
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  return {
    doc,
    win,
    FakeElement,
    changeInputValue,
    changeSelectValue,
    dispatchWindowKeyDown(init: FakeEventInit) {
      const evt = createFakeEvent('keydown', { bubbles: true, cancelable: true, ...init })
      ;(win.dispatchEvent as (e: FakeEvent) => boolean)(evt)
      return evt
    },
  }
}

async function withMountedDom<T>(
  run: (env: ReturnType<typeof createInteractiveDom> & {
    readonly container: ReturnType<typeof createInteractiveDom>['doc']['body']
    readonly root: Root
  }) => Promise<T> | T,
): Promise<T> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element
  const prevHTMLInputElement = g.HTMLInputElement
  const prevHTMLTextAreaElement = g.HTMLTextAreaElement
  const prevHTMLSelectElement = g.HTMLSelectElement
  const prevRAF = g.requestAnimationFrame
  const prevCAF = g.cancelAnimationFrame

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.HTMLInputElement = env.FakeElement
  g.HTMLTextAreaElement = env.FakeElement
  g.HTMLSelectElement = env.FakeElement
  g.requestAnimationFrame = env.win.requestAnimationFrame
  g.cancelAnimationFrame = env.win.cancelAnimationFrame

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
    g.HTMLTextAreaElement = prevHTMLTextAreaElement
    g.HTMLSelectElement = prevHTMLSelectElement
    g.requestAnimationFrame = prevRAF
    g.cancelAnimationFrame = prevCAF
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function makeFormStub<T>(initial: {
  readonly status: 'ready' | 'loading' | 'unavailable' | 'error'
  readonly writable: boolean
  readonly value: T
}) {
  let snap = { ...initial, revision: 'rev-1', dirty: false, saving: false, error: null }
  const listeners = new Set<() => void>()
  const setSpy = vi.fn(async (_field: string, _val: unknown) => snap.status === 'ready' && snap.writable)
  const mutateSpy = vi.fn(async (_fn: (draft: T) => void) => snap.status === 'ready' && snap.writable)
  return {
    form: {
      getSnapshot: () => snap,
      subscribe(fn: () => void) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      set: setSpy,
      mutate: mutateSpy,
    },
    setSpy,
    mutateSpy,
    update(next: Partial<typeof snap>) {
      snap = { ...snap, ...next }
      for (const fn of [...listeners]) fn()
    },
  }
}

function createFakeWeatherState(
  overrides?: Partial<RealWeatherServerState>,
): RealWeatherServerState {
  return {
    enabled: true,
    city: 'Tokyo',
    resolvedCityName: 'Tokyo',
    provider: 'met-norway',
    feed: {
      city: 'Tokyo',
      status: 'ok',
      weatherKind: 'clear',
      updatedAtMs: 1_700_000_000_000,
      errorMessage: null,
    },
    lastFetchError: null,
    nextRefreshAtMs: 1_700_003_600_000,
    sourceAttribution: 'MET Norway',
    ...overrides,
  }
}

function createFakeCoreInfra(initialWeather: RealWeatherServerState | null = null) {
  let latestWeather: RealWeatherServerState | null = initialWeather
  const topicListeners = new Map<string, Set<() => void>>()
  const resetListeners = new Set<() => void>()
  const instanceListeners = new Set<() => void>()
  let activeTopicCount = 0

  const client: ApsisCoreInfraClientLike = {
    store: {
      getSnapshot: () => null,
      subscribe: () => () => undefined,
    },
    topicStore<T>(topic: string, _endpoint: string) {
      return {
        getSnapshot: () => (topic === 'ui-weather' ? (latestWeather as T | null) : null),
        subscribe(listener: () => void) {
          let set = topicListeners.get(topic)
          if (!set) {
            set = new Set()
            topicListeners.set(topic, set)
          }
          set.add(listener)
          activeTopicCount += 1
          return () => {
            if (set?.delete(listener)) {
              activeTopicCount -= 1
            }
          }
        },
      }
    },
    subscribeTopicReset(_topic: string, listener: () => void) {
      resetListeners.add(listener)
      return () => {
        resetListeners.delete(listener)
      }
    },
    subscribeInstanceChange(listener: () => void) {
      instanceListeners.add(listener)
      return () => {
        instanceListeners.delete(listener)
      }
    },
  }

  return {
    client,
    getActiveSseCount: () => activeTopicCount,
    emitWeather(payload: RealWeatherServerState) {
      latestWeather = payload
      for (const fn of [...(topicListeners.get('ui-weather') ?? [])]) {
        fn()
      }
    },
    emitReset() {
      for (const fn of [...resetListeners]) fn()
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1. U13 (B-P1-15): Dual-window concurrent credential save conflict safety
// ---------------------------------------------------------------------------

describe('Step B Regressions — U13 (B-P1-15) dual-window credential conflict', () => {
  function buildDualWindowLiveAdapter(opts: {
    readonly updateResult:
      | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
      | { readonly ok: true; readonly value: { readonly revision: number; readonly value: unknown } }
    readonly describeAfterFailure: {
      readonly revision: number
      readonly value: Record<string, unknown>
    }
    readonly credentialsAfterFailure?: Readonly<Record<string, { readonly configured: boolean; readonly source?: string; readonly masked?: string }>>
  }) {
    let describeCallCount = 0
    const unsetSpy = vi.fn(async (_ref: string) => ({ ok: true as const, value: undefined }))
    const setSpy = vi.fn(async (_ref: string, _secret: string) => ({ ok: true as const, value: undefined }))

    const initialNsValue = {
      providers: {
        'custom-relay': {
          baseURL: 'https://relay.example.com/v1',
          api: 'openai-completions',
        },
      },
    }

    const remote = {
      llm: {
        listProviders: vi.fn(async () => ({
          ok: true as const,
          value: [{ id: 'custom-relay', name: 'Custom Relay' }],
        })),
        listConfigurableProviders: vi.fn(async () => ({
          ok: true as const,
          value: [
            {
              provider: 'custom-relay',
              displayName: 'Custom Relay',
              settingsNs: 'llm-pi-ai',
              settingsPath: ['providers', 'custom-relay'],
              nativeAuth: { env: [] },
              declared: false,
            },
          ],
        })),
      },
      settings: {
        describe: vi.fn(async () => {
          describeCallCount += 1
          const current =
            describeCallCount <= 1
              ? { revision: 1, value: initialNsValue }
              : opts.describeAfterFailure
          return {
            ok: true as const,
            value: {
              namespaces: [
                {
                  ns: 'llm-pi-ai',
                  revision: current.revision,
                  value: current.value,
                  user: current.value,
                  base: {},
                },
              ],
            },
          }
        }),
        mutate: vi.fn(async () => opts.updateResult),
      },
      credentials: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value:
            describeCallCount <= 1
              ? {
                  APSIS_KEY_CUSTOM_RELAY: { configured: false, source: 'unset' },
                }
              : (opts.credentialsAfterFailure ?? {
                  APSIS_KEY_CUSTOM_RELAY: {
                    configured: true,
                    source: 'file',
                    masked: 'sk-***winA',
                  },
                }),
        })),
        set: setSpy,
        unset: unsetSpy,
      },
    }

    const ctx = {
      remote,
      on: () => () => undefined,
    }
    const adapter = createLiveSettingsAdapter({ ctx })
    return { adapter, remote, setSpy, unsetSpy }
  }

  it('never writes or unsets shared credential on 409 / settings/conflict and refreshes latest bound state', async () => {
    const { adapter, remote, setSpy, unsetSpy } = buildDualWindowLiveAdapter({
      updateResult: {
        ok: false,
        error: { code: 'settings/conflict', message: 'HTTP 409 revision conflict' },
      },
      describeAfterFailure: {
        revision: 2,
        value: {
          providers: {
            'custom-relay': {
              baseURL: 'https://relay.example.com/v1',
              api: 'openai-completions',
              apiKeyEnv: 'APSIS_KEY_CUSTOM_RELAY',
            },
          },
        },
      },
    })

    await adapter.models.load()

    let caught: unknown = null
    try {
      await adapter.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'sk-window-b-secret', 'custom-relay')
    } catch (err) {
      caught = err
    }

    // CAS-first: losing window rejects at settings.mutate BEFORE touching credentials.set/unset.
    expect(setSpy).not.toHaveBeenCalled()
    expect(unsetSpy).not.toHaveBeenCalled()
    expect(remote.settings.describe.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(caught).toBeInstanceOf(SettingsMutationError)
    const err = caught as SettingsMutationError
    expect(err.conflict).toBe(true)
    expect(err.boundByOtherWindow).toBe(true)
    expect(adapter.models.state.getSnapshot().providers[0]?.apiKeyEnv).toBe('APSIS_KEY_CUSTOM_RELAY')
    adapter.dispose()
  })

  it('never writes or unsets credentials when settings.mutate fails with a non-conflict error', async () => {
    const { adapter, setSpy, unsetSpy } = buildDualWindowLiveAdapter({
      updateResult: {
        ok: false,
        error: { code: 'settings/validation', message: 'Schema validation failed' },
      },
      describeAfterFailure: {
        revision: 1,
        value: {
          providers: {
            'custom-relay': {
              baseURL: 'https://relay.example.com/v1',
              api: 'openai-completions',
            },
          },
        },
      },
    })

    await adapter.models.load()
    await expect(
      adapter.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'sk-exclusive-only', 'custom-relay'),
    ).rejects.toThrow(/Schema validation failed/)

    expect(setSpy).not.toHaveBeenCalled()
    expect(unsetSpy).not.toHaveBeenCalled()
    adapter.dispose()
  })

  it('prevents concurrent Window B from overwriting Window A secret AND prevents failing Window A from unsetting Window B credential', async () => {
    // Shared optimistic-locking host state simulating two concurrent browser windows on rev 1
    let hostRevision = 1
    let hostProviders: Record<string, Record<string, unknown>> = {
      'custom-relay': {
        baseURL: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
    }
    const hostCredentials = new Map<string, string>()
    const credSetCalls: Array<{ windowId: string; ref: string; value: string }> = []
    const credUnsetCalls: Array<{ windowId: string; ref: string }> = []

    const createWindowAdapter = (
      windowId: string,
      opts?: { readonly failNextMutate?: () => boolean },
    ) => {
      const remote = {
        llm: {
          listProviders: vi.fn(async () => ({
            ok: true as const,
            value: [{ id: 'custom-relay', name: 'Custom Relay' }],
          })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'custom-relay',
                displayName: 'Custom Relay',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'custom-relay'],
                nativeAuth: { env: [] },
                declared: true,
              },
            ],
          })),
        },
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              namespaces: [
                {
                  ns: 'llm-pi-ai',
                  revision: hostRevision,
                  value: { providers: structuredClone(hostProviders) },
                  user: { providers: structuredClone(hostProviders) },
                  base: {},
                },
              ],
            },
          })),
          mutate: vi.fn(
            async (
              ns: string,
              ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>,
              expectedRev?: number,
            ) => {
              if (opts?.failNextMutate?.()) {
                return {
                  ok: false as const,
                  error: { code: 'settings/validation', message: 'Transient validation failure' },
                }
              }
              if (expectedRev !== undefined && expectedRev !== hostRevision) {
                return {
                  ok: false as const,
                  error: { code: 'settings/conflict', message: 'HTTP 409 revision conflict' },
                }
              }
              for (const op of ops) {
                if (op.path[0] === 'providers' && op.path[1] === 'custom-relay') {
                  if (op.path.length === 2 && op.op === 'unset') {
                    delete hostProviders['custom-relay']
                  } else if (op.path.length === 3) {
                    const field = op.path[2]!
                    hostProviders['custom-relay'] ??= {}
                    if (op.op === 'set') hostProviders['custom-relay'][field] = op.value
                    else delete hostProviders['custom-relay'][field]
                  }
                }
              }
              hostRevision += 1
              return {
                ok: true as const,
                value: {
                  ns,
                  revision: hostRevision,
                  value: { providers: structuredClone(hostProviders) },
                },
              }
            },
          ),
        },
        credentials: {
          describe: vi.fn(async (refs: readonly string[]) => {
            const out: Record<string, { configured: boolean; source?: string }> = {}
            for (const ref of refs) {
              out[ref] = hostCredentials.has(ref)
                ? { configured: true, source: 'file' }
                : { configured: false, source: 'unset' }
            }
            return { ok: true as const, value: out }
          }),
          set: vi.fn(async (ref: string, value: string) => {
            credSetCalls.push({ windowId, ref, value })
            hostCredentials.set(ref, value)
            return { ok: true as const, value: undefined }
          }),
          unset: vi.fn(async (ref: string) => {
            credUnsetCalls.push({ windowId, ref })
            hostCredentials.delete(ref)
            return { ok: true as const, value: undefined }
          }),
        },
      }
      return createLiveSettingsAdapter({ ctx: { remote, on: () => () => undefined } })
    }

    // Interleaving 1: Window A and Window B both read rev 1 and race to bind APSIS_KEY_CUSTOM_RELAY
    const winA = createWindowAdapter('A')
    const winB = createWindowAdapter('B')
    await Promise.all([winA.models.load(), winB.models.load()])

    const [resA, resB] = await Promise.allSettled([
      winA.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'sk-window-a', 'custom-relay'),
      winB.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'sk-window-b', 'custom-relay'),
    ])

    expect(resA.status).toBe('fulfilled')
    expect(resB.status).toBe('rejected')
    expect((resB as PromiseRejectedResult).reason).toBeInstanceOf(SettingsMutationError)
    expect(((resB as PromiseRejectedResult).reason as SettingsMutationError).conflict).toBe(true)
    expect(((resB as PromiseRejectedResult).reason as SettingsMutationError).boundByOtherWindow).toBe(
      true,
    )
    // Only Window A ever wrote to credentials.set; Window B NEVER overwrote Window A's key
    expect(credSetCalls).toEqual([
      { windowId: 'A', ref: 'APSIS_KEY_CUSTOM_RELAY', value: 'sk-window-a' },
    ])
    expect(credUnsetCalls).toEqual([])
    expect(hostCredentials.get('APSIS_KEY_CUSTOM_RELAY')).toBe('sk-window-a')
    winA.dispose()
    winB.dispose()

    // Interleaving 2: Reset to rev 1. Window A's mutate fails (non-conflict), Window B binds & writes.
    // Window A must NEVER call credentials.set or credentials.unset so Window B's key stays intact.
    hostRevision = 1
    hostProviders = {
      'custom-relay': {
        baseURL: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
    }
    hostCredentials.clear()
    credSetCalls.length = 0
    credUnsetCalls.length = 0

    let failAOnce = true
    const winA2 = createWindowAdapter('A2', {
      failNextMutate: () => {
        if (!failAOnce) return false
        failAOnce = false
        return true
      },
    })
    const winB2 = createWindowAdapter('B2')
    await Promise.all([winA2.models.load(), winB2.models.load()])

    const [resA2, resB2] = await Promise.allSettled([
      winA2.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'sk-window-a-fail', 'custom-relay'),
      winB2.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'sk-window-b-win', 'custom-relay'),
    ])

    expect(resA2.status).toBe('rejected')
    expect(resB2.status).toBe('fulfilled')
    expect(credSetCalls).toEqual([
      { windowId: 'B2', ref: 'APSIS_KEY_CUSTOM_RELAY', value: 'sk-window-b-win' },
    ])
    expect(credUnsetCalls).toEqual([])
    expect(hostCredentials.get('APSIS_KEY_CUSTOM_RELAY')).toBe('sk-window-b-win')
    winA2.dispose()
    winB2.dispose()
  })

  it('rolls back settings binding with CAS revision when credentials.set fails after winning mutate, without clobbering newer revisions', async () => {
    let hostRevision = 1
    const hostProviders: Record<string, Record<string, unknown>> = {
      'custom-relay': {
        baseURL: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
    }
    const mutateLog: Array<{ ops: readonly unknown[]; expectedRev?: number }> = []
    let advanceBeforeRollback = false

    const remote = {
      llm: {
        listProviders: vi.fn(async () => ({
          ok: true as const,
          value: [{ id: 'custom-relay', name: 'Custom Relay' }],
        })),
        listConfigurableProviders: vi.fn(async () => ({
          ok: true as const,
          value: [
            {
              provider: 'custom-relay',
              displayName: 'Custom Relay',
              settingsNs: 'llm-pi-ai',
              settingsPath: ['providers', 'custom-relay'],
              nativeAuth: { env: [] },
              declared: true,
            },
          ],
        })),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            namespaces: [
              {
                ns: 'llm-pi-ai',
                revision: hostRevision,
                value: { providers: structuredClone(hostProviders) },
                user: { providers: structuredClone(hostProviders) },
                base: {},
              },
            ],
          },
        })),
        mutate: vi.fn(
          async (
            ns: string,
            ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>,
            expectedRev?: number,
          ) => {
            mutateLog.push({ ops, expectedRev })
            if (expectedRev !== undefined && expectedRev !== hostRevision) {
              return {
                ok: false as const,
                error: { code: 'settings/conflict', message: 'HTTP 409 revision conflict' },
              }
            }
            for (const op of ops) {
              if (op.path[0] === 'providers' && op.path[1] === 'custom-relay' && op.path.length === 3) {
                const field = op.path[2]!
                if (op.op === 'set') hostProviders['custom-relay']![field] = op.value
                else delete hostProviders['custom-relay']![field]
              }
            }
            hostRevision += 1
            return {
              ok: true as const,
              value: {
                ns,
                revision: hostRevision,
                value: { providers: structuredClone(hostProviders) },
              },
            }
          },
        ),
      },
      credentials: {
        describe: vi.fn(async () => ({ ok: true as const, value: {} })),
        set: vi.fn(async () => {
          if (advanceBeforeRollback) {
            // Simulate another window updating settings to rev + 1 while credentials.set was failing
            hostRevision += 1
            hostProviders['custom-relay']!.baseURL = 'https://other-window.example.com/v1'
          }
          return { ok: false as const, error: { message: 'Invalid API key characters' } }
        }),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveSettingsAdapter({ ctx: { remote, on: () => () => undefined } })
    await adapter.models.load()

    // Case A: Clean CAS rollback reverts apiKeyEnv using expectedRevision = 2
    await expect(
      adapter.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'bad\nkey', 'custom-relay'),
    ).rejects.toThrow(/provider binding rolled back/i)
    expect(mutateLog).toEqual([
      {
        ops: [{ op: 'set', path: ['providers', 'custom-relay', 'apiKeyEnv'], value: 'APSIS_KEY_CUSTOM_RELAY' }],
        expectedRev: 1,
      },
      {
        ops: [{ op: 'unset', path: ['providers', 'custom-relay', 'apiKeyEnv'] }],
        expectedRev: 2,
      },
    ])
    expect(hostProviders['custom-relay']?.apiKeyEnv).toBeUndefined()
    expect(remote.credentials.unset).not.toHaveBeenCalled()

    // Case B: Another window advanced revision before rollback -> CAS conflict protects newer edit
    advanceBeforeRollback = true
    mutateLog.length = 0
    await expect(
      adapter.models.setApiKey('APSIS_KEY_CUSTOM_RELAY', 'bad\nkey', 'custom-relay'),
    ).rejects.toThrow(/Invalid API key characters/i)
    expect(hostProviders['custom-relay']?.baseURL).toBe('https://other-window.example.com/v1')
    expect(hostProviders['custom-relay']?.apiKeyEnv).toBe('APSIS_KEY_CUSTOM_RELAY')
    expect(mutateLog[1]?.expectedRev).toBe(4)
    adapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 2. D4B-01 (B-P1-13): Custom Provider ID & headers __proto__ / __jsExpr guard
// ---------------------------------------------------------------------------

describe('Step B Regressions — D4B-01 (B-P1-13) custom provider prototype & __jsExpr guard', () => {
  it('blocks forbidden provider IDs and header keys/values in validators & live adapter', async () => {
    for (const badId of ['__proto__', 'constructor', 'prototype', '__jsExpr', 'bad id', 'a/b']) {
      expect(validateCustomProviderId(badId).ok).toBe(false)
    }
    expect(validateCustomProviderId('relay-node_01')).toEqual({ ok: true, id: 'relay-node_01' })

    const protoObj = Object.create(null) as Record<string, unknown>
    protoObj['__proto__'] = 'polluted'
    expect(() => sanitizeProviderHeaders(protoObj)).toThrow(/forbidden/i)
    expect(() => sanitizeProviderHeaders({ constructor: 'x' })).toThrow(/forbidden/i)
    expect(() => sanitizeProviderHeaders({ prototype: 'x' })).toThrow(/forbidden/i)
    expect(() => sanitizeProviderHeaders({ __jsExpr: '1+1' })).toThrow(/forbidden/i)
    expect(() => sanitizeProviderHeaders({ 'X-Auth': '{"__jsExpr":"process.exit()"}' })).toThrow(
      /forbidden/i,
    )
    expect(sanitizeProviderHeaders({ 'X-Custom-Header': 'token-ok' })).toEqual({
      'X-Custom-Header': 'token-ok',
    })

    const updateSpy = vi.fn(async () => ({
      ok: true as const,
      value: { revision: 'rev-2', value: {} },
    }))
    const adapter = createLiveSettingsAdapter({
      ctx: {
        remote: {
          settings: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                revision: 'rev-1',
                namespaces: [{ namespace: 'llm-pi', value: { providers: {} } }],
              },
            })),
            update: updateSpy,
          },
          llmRegistry: {
            list: vi.fn(async () => ({ ok: true as const, value: { providers: [], models: [] } })),
          },
        },
        on: () => () => undefined,
      },
    })

    await expect(
      adapter.models.addCustomProvider({
        providerId: '__proto__',
        api: 'openai-completions',
        baseURL: 'https://relay.example.com/v1',
      }),
    ).rejects.toThrow()
    expect(updateSpy).not.toHaveBeenCalled()
    adapter.dispose()
  })

  it('ModelsSection inline custom-provider form blocks __proto__ and never calls addCustomProvider', async () => {
    const mock = createMockSettingsAdapter()
    const addSpy = vi.spyOn(mock.models, 'addCustomProvider')

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      act(() => {
        root.render(createElement(ModelsSection, { adapter: mock, t: tEn }))
      })
      await flushMicrotasks()

      const openBtn = container.querySelector('[data-testid="add-custom-provider-btn"]')
      expect(openBtn).not.toBeNull()
      act(() => {
        openBtn!.click()
      })

      const form = container.querySelector('[data-testid="add-custom-provider-form"]')
      expect(form).not.toBeNull()
      const inputs = form!.querySelectorAll('input')
      expect(inputs.length).toBeGreaterThanOrEqual(1)
      act(() => {
        changeInputValue(inputs[0]!, '__proto__')
      })
      const submitBtn = form!.querySelector('button[type="submit"]')
      expect(submitBtn).not.toBeNull()
      act(() => {
        submitBtn!.click()
      })
      await flushMicrotasks()

      expect(addSpy).not.toHaveBeenCalled()
      expect(form!.textContent).toMatch(/forbidden|reserved|invalid|非法|保留/i)
    })

    mock.dispose()
  })
})

// ---------------------------------------------------------------------------
// 3. D4B-05 (B-P1-14): Zero-external-request avatar URL security across 4 page consumers
// ---------------------------------------------------------------------------

describe('Step B Regressions — D4B-05 (B-P1-14) avatar URL strict local allowlist', () => {
  const UNSAFE_URLS = [
    'https://evil.example/tracker.png',
    'http://evil.example/tracker.png',
    '//evil.example/tracker.png',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    '/api/../evil.png',
  ]
  const SAFE_URLS = [
    '/api/apsis/avatars/partner-nova.png',
    'data:image/png;base64,iVBORw0KGgo=',
  ]

  it('LoungeMemberStrip and LoungeAvatarBadge block unsafe URLs and allow local/raster data URLs', () => {
    for (const url of UNSAFE_URLS) {
      const member: LoungeMember = {
        agentId: 'nova',
        displayName: 'Nova',
        bio: '',
        avatar: url,
        accentColor: '#6b9be2',
      }
      const stripHtml = renderToStaticMarkup(
        createElement(LoungeMemberStrip, {
          members: [member],
          onMentionMember: () => undefined,
          t: tEn,
        }),
      )
      expect(stripHtml).not.toContain('<img')
      expect(stripHtml).not.toContain(url)

      const badgeHtml = renderToStaticMarkup(
        createElement(LoungeAvatarBadge, {
          displayName: 'Nova',
          avatar: url,
          accentColor: '#6b9be2',
        }),
      )
      expect(badgeHtml).not.toContain('<img')
      expect(badgeHtml).not.toContain(url)
    }

    for (const url of SAFE_URLS) {
      const member: LoungeMember = {
        agentId: 'nova',
        displayName: 'Nova',
        bio: '',
        avatar: url,
        accentColor: '#6b9be2',
      }
      const stripHtml = renderToStaticMarkup(
        createElement(LoungeMemberStrip, {
          members: [member],
          onMentionMember: () => undefined,
          t: tEn,
        }),
      )
      expect(stripHtml).toContain('<img')
      expect(stripHtml).toContain(url)

      const badgeHtml = renderToStaticMarkup(
        createElement(LoungeAvatarBadge, {
          displayName: 'Nova',
          avatar: url,
          accentColor: '#6b9be2',
        }),
      )
      expect(badgeHtml).toContain('<img')
      expect(badgeHtml).toContain(url)
    }
  })

  it('AgentAvatarBadge and AgentProfileTab block unsafe URLs and allow safe local/raster avatars', () => {
    for (const url of UNSAFE_URLS) {
      const avatarHtml = renderToStaticMarkup(
        createElement(AgentAvatarBadge, {
          displayName: 'Atlas',
          avatar: url,
          accentColor: '#5ea68a',
        }),
      )
      expect(avatarHtml).not.toContain('<img')
      expect(avatarHtml).not.toContain(url)
    }

    for (const url of SAFE_URLS) {
      const avatarHtml = renderToStaticMarkup(
        createElement(AgentAvatarBadge, {
          displayName: 'Atlas',
          avatar: url,
          accentColor: '#5ea68a',
        }),
      )
      expect(avatarHtml).toContain('<img')
      expect(avatarHtml).toContain(url)
    }

    const mockAdapter = createMockMemoryPageAdapter()
    const baseState = mockAdapter.state.getSnapshot()
    const firstAgent = baseState.profiles[0]!
    const makeAdapterWithAvatar = (avatar: string) => {
      const patchedSnap = {
        ...baseState,
        profiles: baseState.profiles.map((a, idx) => (idx === 0 ? { ...a, avatar } : a)),
      }
      return {
        ...mockAdapter,
        state: {
          getSnapshot: () => patchedSnap,
          subscribe: () => () => undefined,
        },
      }
    }

    for (const url of UNSAFE_URLS) {
      const html = renderToStaticMarkup(
        createElement(AgentProfileTab, {
          adapter: makeAdapterWithAvatar(url),
          agentId: firstAgent.agentId,
          t: tEn,
        }),
      )
      expect(html).not.toContain(`src="${url}"`)
      expect(html).not.toContain('<img')
    }

    for (const url of SAFE_URLS) {
      const html = renderToStaticMarkup(
        createElement(AgentProfileTab, {
          adapter: makeAdapterWithAvatar(url),
          agentId: firstAgent.agentId,
          t: tEn,
        }),
      )
      expect(html).toContain('<img')
      expect(html).toContain(url)
    }
    mockAdapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 4. U02 (B-P2-07): LoungeComposer preserves >32,768-char input without truncation loop
// ---------------------------------------------------------------------------

describe('Step B Regressions — U02 (B-P2-07) LoungeComposer oversized draft non-truncation', () => {
  it('keeps full >32,768-char input intact across draftStore truncation & unrelated room updates, while still syncing genuine same-room external edits', async () => {
    const adapter = createMockLoungeAdapter()
    const draftStore = createApsisDraftStore()
    const room = adapter.state.getSnapshot().rooms[0]!
    const hugeText = `${'A'.repeat(MAX_DRAFT_CHARS - 1)}🚀${'B'.repeat(400)}`
    expect(hugeText.length).toBeGreaterThan(MAX_DRAFT_CHARS)

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      act(() => {
        root.render(
          createElement(LoungeComposer, {
            adapter,
            room,
            members: adapter.state.getSnapshot().availableProfiles,
            draftStore,
            t: tEn,
          }),
        )
      })
      await flushMicrotasks()

      const textarea = container.querySelector('[data-testid="lounge-composer-input"]')
      expect(textarea).not.toBeNull()

      act(() => {
        changeInputValue(textarea!, hugeText)
      })
      await flushMicrotasks()

      // Full text remains intact in textarea while draftStore persists the truncated prefix
      expect(textarea!.value).toBe(hugeText)
      expect(textarea!.value.length).toBe(hugeText.length)
      expect(draftStore.getLoungeDraft(room.sessionId).length).toBeLessThanOrEqual(MAX_DRAFT_CHARS)

      // Limit hint banner appears
      const hint = container.querySelector('[data-testid="lounge-composer-draft-limit-hint"]')
      expect(hint).not.toBeNull()

      // Unrelated room draft update MUST NOT clobber current room's oversized input
      act(() => {
        draftStore.setLoungeDraft('other-room-id', 'draft in another room')
      })
      await flushMicrotasks()
      expect(textarea!.value).toBe(hugeText)

      // Genuine external edit of the SAME room syncs cleanly into the textarea
      act(() => {
        draftStore.setLoungeDraft(room.sessionId, 'synced from another tab')
      })
      await flushMicrotasks()
      expect(textarea!.value).toBe('synced from another tab')
      expect(container.querySelector('[data-testid="lounge-composer-draft-limit-hint"]')).toBeNull()
    })

    adapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 5. U07 (B-P2-09): Non-zh third locale fallback to 'en' & unblocked English click
// ---------------------------------------------------------------------------

describe('Step B Regressions — U07 (B-P2-09) third-language fallback & English click', () => {
  it('maps non-zh locales to en across settings/lounge/memory adapters', () => {
    expect(normalizeSettingsUiLang('ja')).toBe('en')
    expect(normalizeSettingsUiLang('fr-FR')).toBe('en')
    expect(normalizeSettingsUiLang('zh-CN')).toBe('zh')
    expect(normalizeSettingsUiLang('zh-TW')).toBe('zh')

    const makeLocaleSvc = (active: string) => {
      const snap = { active }
      return {
        getLocale: () => snap,
        getSnapshot: () => snap,
        setLocale: vi.fn(),
        subscribe: () => () => undefined,
      }
    }

    const loungeAdapter = createLiveLoungeAdapter({
      locale: makeLocaleSvc('ja'),
      on: () => () => undefined,
    })
    expect(loungeAdapter.locale.getSnapshot()).toBe('en')
    loungeAdapter.dispose()

    const memoryAdapter = createLiveMemoryPageAdapter({
      locale: makeLocaleSvc('fr-FR'),
      on: () => () => undefined,
    })
    expect(memoryAdapter.locale.getSnapshot()).toBe('en')
    memoryAdapter.dispose()
  })

  it('AppearanceSection calls adapter.appearance.setLocale("en") even when host locale is "ja" (displaying "en")', async () => {
    const mock = createMockSettingsAdapter({ initialLocale: 'en' })
    const setLocaleSpy = vi.fn()
    const jaSnap = Object.freeze({ active: 'ja' })
    const jaLocaleObs = {
      getSnapshot: () => jaSnap,
      subscribe: () => () => undefined,
    }
    const patchedAdapter = {
      ...mock,
      appearance: {
        ...mock.appearance,
        locale: jaLocaleObs,
        setLocale: setLocaleSpy,
      },
    }

    await withMountedDom(async ({ container, root }) => {
      act(() => {
        root.render(createElement(AppearanceSection, { adapter: patchedAdapter, t: tEn }))
      })
      await flushMicrotasks()

      const enBtn = container.querySelector(
        '[data-testid="settings-appearance-interface"] [data-segment-value="en"]',
      )
      expect(enBtn).not.toBeNull()
      expect(enBtn!.getAttribute('aria-checked')).toBe('true')

      act(() => {
        enBtn!.click()
      })
      expect(setLocaleSpy).toHaveBeenCalledTimes(1)
      expect(setLocaleSpy).toHaveBeenCalledWith('en')
    })

    mock.dispose()
  })
})

// ---------------------------------------------------------------------------
// 6. U08 (B-P2-13): weather-client hot rebind, replacement, unload & stale GET abort
// ---------------------------------------------------------------------------

describe('Step B Regressions — U08 (B-P2-13) weather-client lifecycle rebind & abort', () => {
  it('handles late service arrival, A->B hot replacement, unload, and aborts stale in-flight GETs', async () => {
    let currentInfra: ApsisCoreInfraClientLike | undefined
    const serviceListeners = new Set<(name?: unknown) => void>()
    const ctx = {
      on(event: string, fn: (...args: unknown[]) => void) {
        if (event === 'internal/service') {
          serviceListeners.add(fn)
          return () => {
            serviceListeners.delete(fn)
          }
        }
        return () => undefined
      },
    }

    const fetchDeferreds: Array<{
      readonly signal: AbortSignal | undefined
      resolve(resp: Response): void
    }> = []
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init?.signal ?? undefined
          if (signal?.aborted) {
            const abortErr = new Error('Aborted')
            abortErr.name = 'AbortError'
            reject(abortErr)
            return
          }
          signal?.addEventListener('abort', () => {
            const abortErr = new Error('Aborted')
            abortErr.name = 'AbortError'
            reject(abortErr)
          })
          fetchDeferreds.push({ signal, resolve })
        }),
    ) as unknown as typeof fetch

    const client = createWeatherClient({
      getCoreInfraClient: () => currentInfra,
      ctx,
      fetchImpl,
      autoConnect: true,
    })

    // Initial load #1 is in flight before coreInfra arrives
    expect(fetchDeferreds.length).toBe(1)
    const gen1Req = fetchDeferreds[0]!

    // 1) Late arrival of coreInfra A triggers rebind + aborts stale gen1 GET
    const infraA = createFakeCoreInfra()
    currentInfra = infraA.client
    for (const fn of [...serviceListeners]) fn('apsisCoreInfraClient')

    expect(infraA.getActiveSseCount()).toBe(1)
    expect(gen1Req.signal?.aborted).toBe(true)

    // Explicit load after rebind starts gen2 GET and resolves to Kyoto
    const gen2Promise = client.load()
    expect(fetchDeferreds.length).toBe(2)
    fetchDeferreds[1]!.resolve({
      ok: true,
      status: 200,
      json: async () => createFakeWeatherState({ city: 'Kyoto', resolvedCityName: 'Kyoto' }),
    } as unknown as Response)
    await gen2Promise
    expect(client.state.getSnapshot().serverState?.city).toBe('Kyoto')

    // 2) Hot replacement A -> B unsubscribes A and binds exactly 1 listener on B
    const infraB = createFakeCoreInfra()
    currentInfra = infraB.client
    for (const fn of [...serviceListeners]) fn('apsisCoreInfraClient')

    expect(infraA.getActiveSseCount()).toBe(0)
    expect(infraB.getActiveSseCount()).toBe(1)

    // Pushing SSE on B updates weather state; pushing on A is ignored
    infraA.emitWeather(createFakeWeatherState({ city: 'StaleA', resolvedCityName: 'StaleA' }))
    expect(client.state.getSnapshot().serverState?.city).not.toBe('StaleA')

    infraB.emitWeather(createFakeWeatherState({ city: 'Sapporo', resolvedCityName: 'Sapporo' }))
    expect(client.state.getSnapshot().serverState?.city).toBe('Sapporo')

    // 3) Unload coreInfra cleanly detaches B without throwing
    currentInfra = undefined
    client.rebindCoreInfra?.()
    expect(infraB.getActiveSseCount()).toBe(0)

    client.dispose()
  })
})

// ---------------------------------------------------------------------------
// 7. U14 (B-P2-06): Hot-disabled namespace (status === 'unavailable' && writable === true)
// ---------------------------------------------------------------------------

describe('Step B Regressions — U14 (B-P2-06) hot-disabled namespace writable guard', () => {
  it('createLiveSettingsAdapter treats unavailable+writable forms as non-editable and rejects writes', async () => {
    const coreInfraStub = makeFormStub({
      status: 'unavailable',
      writable: true,
      value: {},
    })
    const chatStub = makeFormStub({
      status: 'unavailable',
      writable: true,
      value: { transcriptViewMode: 'detail', linkOpening: 'external' },
    })

    const adapter = createLiveSettingsAdapter({
      ctx: {
        configForms: {
          get: (ns: string) => {
            if (ns === 'apsis-core-infra') return coreInfraStub.form
            if (ns === 'ui-chat') return chatStub.form
            return undefined
          },
        },
        on: () => () => undefined,
      },
    })

    const modelsSnap = adapter.models.state.getSnapshot()
    expect(modelsSnap.auxiliarySlots.available).toBe(false)
    expect(modelsSnap.auxiliarySlots.writable).toBe(false)

    const pluginsSnap = adapter.plugins.state.getSnapshot()
    expect(pluginsSnap.generalPrefs.chatPrefsAvailable).toBe(false)
    expect(pluginsSnap.generalPrefs.chatPrefsWritable).toBe(false)

    await expect(
      adapter.models.setAuxiliarySlot('auxiliary', { provider: 'openai', model: 'gpt-4o-mini' }),
    ).rejects.toThrow(/unavailable|read-only/i)
    await expect(adapter.plugins.setTranscriptView('compact')).rejects.toThrow(
      /unavailable|read-only/i,
    )
    expect(coreInfraStub.setSpy).not.toHaveBeenCalled()
    expect(chatStub.setSpy).not.toHaveBeenCalled()

    adapter.dispose()
  })

  it('ModelsSection and GeneralSection render clear disabled notices when namespaces are hot-disabled', async () => {
    const mock = createMockSettingsAdapter()
    const origModelsSnap = mock.models.state.getSnapshot()
    const origPluginsSnap = mock.plugins.state.getSnapshot()
    const patchedModelsSnap = {
      ...origModelsSnap,
      auxiliarySlots: {
        ...origModelsSnap.auxiliarySlots,
        available: false,
        writable: false,
      },
    }
    const patchedPluginsSnap = {
      ...origPluginsSnap,
      generalPrefs: {
        ...origPluginsSnap.generalPrefs,
        chatPrefsAvailable: false,
        chatPrefsWritable: false,
      },
    }

    const disabledAdapter = {
      ...mock,
      models: {
        ...mock.models,
        state: {
          getSnapshot: () => patchedModelsSnap,
          subscribe: () => () => undefined,
        },
      },
      plugins: {
        ...mock.plugins,
        state: {
          getSnapshot: () => patchedPluginsSnap,
          subscribe: () => () => undefined,
        },
      },
    }

    await withMountedDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(ModelsSection, { adapter: disabledAdapter, t: tEn }),
            createElement(GeneralSection, { adapter: disabledAdapter, t: tEn }),
          ),
        )
      })
      await flushMicrotasks()

      expect(container.querySelector('[data-testid="aux-slot-unavailable-notice"]')).not.toBeNull()
      const auxCard = container.querySelector('[data-testid="settings-auxiliary-models-card"]')
      expect(auxCard).not.toBeNull()
      const auxSelect = auxCard!.querySelector('select')
      expect(auxSelect).not.toBeNull()
      expect(auxSelect!.disabled).toBe(true)

      expect(
        container.querySelector('[data-testid="settings-chat-prefs-unavailable"]'),
      ).not.toBeNull()
    })

    mock.dispose()
  })
})

// ---------------------------------------------------------------------------
// 8. D4B-11 (B-P2-17): LoungeRoomDrawer active focus-trap + Memory unmount guards
// ---------------------------------------------------------------------------

describe('Step B Regressions — D4B-11 (B-P2-17) lifecycle & focus-trap guards', () => {
  it('LoungeRoomDrawer re-attaches scenario modal Escape focus-trap when active toggles false -> true', async () => {
    const mockLounge = createMockLoungeAdapter()
    const snap = mockLounge.state.getSnapshot()
    const room: LoungeRoomSummary = snap.rooms[0]!
    const profiles = snap.availableProfiles

    await withMountedDom(async ({ doc, container, root, dispatchWindowKeyDown }) => {
      const renderDrawer = (active: boolean) =>
        createElement(LoungeRoomDrawer, {
          open: true,
          active,
          room,
          availableProfiles: profiles,
          onClose: () => undefined,
          onSave: async () => undefined,
          t: tEn,
        })

      act(() => {
        root.render(renderDrawer(true))
      })
      await flushMicrotasks()

      // Expand inline scenario section and open scenario modal
      const expandBtn = container.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')
      expect(expandBtn).not.toBeNull()
      act(() => {
        expandBtn!.click()
      })
      const modalOpenBtn = container.querySelector(
        '[data-testid="lounge-drawer-scenario-modal-open"]',
      )
      expect(modalOpenBtn).not.toBeNull()
      act(() => {
        modalOpenBtn!.click()
      })
      expect(doc.querySelector('[data-testid="lounge-scenario-modal"]')).not.toBeNull()

      // Deactivate keep-alive floating tab -> modal hides
      act(() => {
        root.render(renderDrawer(false))
      })
      expect(doc.querySelector('[data-testid="lounge-scenario-modal"]')).toBeNull()

      // Reactivate floating tab -> reopen scenario modal and verify Escape listener works
      act(() => {
        root.render(renderDrawer(true))
      })
      const expandBtn2 = container.querySelector('[data-testid="lounge-drawer-scenario-toggle"]')
      if (expandBtn2) {
        act(() => {
          expandBtn2.click()
        })
      }
      const modalOpenBtn2 = container.querySelector(
        '[data-testid="lounge-drawer-scenario-modal-open"]',
      )
      expect(modalOpenBtn2).not.toBeNull()
      act(() => {
        modalOpenBtn2!.click()
      })
      expect(doc.querySelector('[data-testid="lounge-scenario-modal"]')).not.toBeNull()

      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.querySelector('[data-testid="lounge-scenario-modal"]')).toBeNull()
    })

    mockLounge.dispose()
  })

  it('MemoryBrowserTab & SharedMaintenanceView skip post-unmount refresh when rememberItem resolves after unmount', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    // 1) MemoryBrowserTab
    {
      const mock = createMockMemoryPageAdapter()
      const firstAgentId = mock.state.getSnapshot().profiles[0]!.agentId
      let resolveRemember!: (val: { readonly saved: boolean }) => void
      const rememberSpy = vi.fn(
        () =>
          new Promise<{ readonly saved: boolean }>(resolve => {
            resolveRemember = resolve
          }),
      )
      const listItemsSpy = vi.spyOn(mock.memory, 'listItems')
      const patchedAdapter = {
        ...mock,
        memory: {
          ...mock.memory,
          listItems: listItemsSpy,
          rememberItem: rememberSpy,
        },
      }

      await withMountedDom(async ({ container, root, changeInputValue }) => {
        act(() => {
          root.render(
            createElement(MemoryBrowserTab, {
              adapter: patchedAdapter,
              agentId: firstAgentId,
              t: tEn,
            }),
          )
        })
        await flushMicrotasks()

        const callsBeforeAdd = listItemsSpy.mock.calls.length
        const toggleBtn = container.querySelector('[data-testid="memory-add-toggle-btn"]')
        expect(toggleBtn).not.toBeNull()
        act(() => {
          toggleBtn!.click()
        })
        const textarea = container.querySelector('[data-testid="memory-add-textarea"]')
        expect(textarea).not.toBeNull()
        act(() => {
          changeInputValue(textarea!, 'Remember before unmount')
        })
        const submitBtn = container.querySelector('[data-testid="memory-add-submit-btn"]')
        expect(submitBtn).not.toBeNull()
        act(() => {
          submitBtn!.click()
        })
        expect(rememberSpy).toHaveBeenCalledTimes(1)

        // Unmount BEFORE rememberItem resolves
        act(() => {
          root.unmount()
        })

        // Resolve the in-flight write after unmount
        resolveRemember({ saved: true })
        await flushMicrotasks()

        expect(listItemsSpy.mock.calls.length).toBe(callsBeforeAdd)
      })
      mock.dispose()
    }

    // 2) SharedMaintenanceView
    {
      const mock = createMockMemoryPageAdapter()
      let resolveRemember!: (val: { readonly saved: boolean }) => void
      const rememberSpy = vi.fn(
        () =>
          new Promise<{ readonly saved: boolean }>(resolve => {
            resolveRemember = resolve
          }),
      )
      const listItemsSpy = vi.spyOn(mock.memory, 'listItems')
      const patchedAdapter = {
        ...mock,
        memory: {
          ...mock.memory,
          listItems: listItemsSpy,
          rememberItem: rememberSpy,
        },
      }

      await withMountedDom(async ({ container, root, changeInputValue }) => {
        act(() => {
          root.render(
            createElement(SharedMaintenanceView, {
              adapter: patchedAdapter,
              t: tEn,
            }),
          )
        })
        await flushMicrotasks()

        const callsBeforeAdd = listItemsSpy.mock.calls.length
        const toggleBtn = container.querySelector('[data-testid="shared-fact-add-toggle"]')
        expect(toggleBtn).not.toBeNull()
        act(() => {
          toggleBtn!.click()
        })
        const textarea = container.querySelector('[data-testid="shared-fact-add-input"]')
        expect(textarea).not.toBeNull()
        act(() => {
          changeInputValue(textarea!, 'Shared fact before unmount')
        })
        const submitBtn = container.querySelector('[data-testid="shared-fact-add-submit"]')
        expect(submitBtn).not.toBeNull()
        act(() => {
          submitBtn!.click()
        })
        expect(rememberSpy).toHaveBeenCalledTimes(1)

        // Unmount BEFORE rememberItem resolves
        act(() => {
          root.unmount()
        })

        resolveRemember({ saved: true })
        await flushMicrotasks()

        expect(listItemsSpy.mock.calls.length).toBe(callsBeforeAdd)
      })
      mock.dispose()
    }

    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 9. D4B-13: MemoryMaintenancePanel importBundle interactive flows
// ---------------------------------------------------------------------------

describe('Step B Regressions — D4B-13 MemoryMaintenancePanel importBundle interactive flows', () => {
  function makeMaintenanceFixture(importImpl: NonNullable<SettingsMemorySectionAdapter['importBundle']>) {
    const mock = createMockSettingsAdapter()
    const snapshot: ApsisMemoryStoreSnapshotLike = {
      available: true,
      enabled: true,
      revision: 3,
      defaultAgentId: 'nova',
      agents: {
        nova: {
          agentId: 'nova',
          indexStats: {
            activeItemCount: 12,
            invalidatedItemCount: 1,
            sharedFactCount: 3,
            indexedFileCount: 4,
          },
          conflicts: [],
        },
      },
      conflicts: [],
      duplicateAgentIds: [],
    }
    const state: SettingsMemoryState = {
      ...mock.memory.state.getSnapshot(),
      snapshot,
      agents: [
        { agentId: 'nova', displayName: 'Nova' },
        { agentId: 'atlas', displayName: 'Atlas' },
      ],
    }
    const memoryAdapter: SettingsMemorySectionAdapter = {
      ...mock.memory,
      importBundle: importImpl,
    }
    return { mock, state, memoryAdapter }
  }

  it('submits merge import directly and displays success banner', async () => {
    const importSpy = vi.fn(async () => ({
      agentId: 'nova',
      sourceAgentId: 'nova',
      modeUsed: 'merge' as const,
      importedFiles: ['agents/nova/facts.md', 'shared/facts.md'],
    }))
    const { mock, state, memoryAdapter } = makeMaintenanceFixture(importSpy)

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      act(() => {
        root.render(
          createElement(MemoryMaintenancePanel, {
            memoryAdapter,
            state,
            effectiveEnabled: true,
            t: tEn,
          }),
        )
      })
      await flushMicrotasks()

      const dirInput = container.querySelector('[data-testid="bundle-import-dir-input"]')
      expect(dirInput).not.toBeNull()
      act(() => {
        changeInputValue(dirInput!, '/tmp/bundle-merge')
      })

      const submitBtn = container.querySelector('[data-testid="bundle-import-submit-btn"]')
      expect(submitBtn).not.toBeNull()
      act(() => {
        submitBtn!.click()
      })
      await flushMicrotasks()

      expect(importSpy).toHaveBeenCalledTimes(1)
      expect(importSpy).toHaveBeenCalledWith({
        agentId: 'nova',
        sourceBundleDir: '/tmp/bundle-merge',
        mode: 'merge',
        includeShared: false,
      })

      const notice = container.querySelector('[data-testid="bundle-import-notice"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('2')
    })

    mock.dispose()
  })

  it('requires confirmation modal in replace mode and surfaces snapshotDir on confirm', async () => {
    const importSpy = vi.fn(async () => ({
      agentId: 'nova',
      sourceAgentId: 'nova',
      modeUsed: 'replace' as const,
      importedFiles: ['agents/nova/facts.md'],
      snapshotDir: '/var/apsis/snapshots/pre-replace-01',
    }))
    const { mock, state, memoryAdapter } = makeMaintenanceFixture(importSpy)

    await withMountedDom(async ({ doc, container, root, changeInputValue }) => {
      act(() => {
        root.render(
          createElement(MemoryMaintenancePanel, {
            memoryAdapter,
            state,
            effectiveEnabled: true,
            t: tEn,
          }),
        )
      })
      await flushMicrotasks()

      const dirInput = container.querySelector('[data-testid="bundle-import-dir-input"]')
      act(() => {
        changeInputValue(dirInput!, '/tmp/bundle-replace')
      })

      const replaceBtn = container.querySelector('[data-segment-value="replace"]')
      expect(replaceBtn).not.toBeNull()
      act(() => {
        replaceBtn!.click()
      })

      const submitBtn = container.querySelector('[data-testid="bundle-import-submit-btn"]')
      act(() => {
        submitBtn!.click()
      })
      await flushMicrotasks()

      // Must NOT execute until user confirms in modal
      expect(importSpy).not.toHaveBeenCalled()
      const modal = doc.querySelector('[data-testid="bundle-import-replace-modal"]')
      expect(modal).not.toBeNull()

      const modalBtns = modal!.querySelectorAll('button')
      expect(modalBtns.length).toBe(2)
      act(() => {
        modalBtns[1]!.click()
      })
      await flushMicrotasks()

      expect(importSpy).toHaveBeenCalledTimes(1)
      expect(importSpy).toHaveBeenCalledWith({
        agentId: 'nova',
        sourceBundleDir: '/tmp/bundle-replace',
        mode: 'replace',
        includeShared: false,
      })
      expect(doc.querySelector('[data-testid="bundle-import-replace-modal"]')).toBeNull()

      const notice = container.querySelector('[data-testid="bundle-import-notice"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('/var/apsis/snapshots/pre-replace-01')
    })

    mock.dispose()
  })

  it('recovers from APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT by letting user pick source slug and retrying', async () => {
    let attempt = 0
    const importSpy = vi.fn(async (input: { readonly sourceAgentId?: string }) => {
      attempt += 1
      if (attempt === 1) {
        const err = Object.assign(new Error('Ambiguous bundle partner slug'), {
          code: 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT',
          availableSlugs: ['nova', 'atlas'],
        })
        throw err
      }
      return {
        agentId: 'nova',
        sourceAgentId: input.sourceAgentId ?? 'atlas',
        modeUsed: 'merge' as const,
        importedFiles: ['agents/atlas/facts.md', 'agents/atlas/experiences.md', 'shared/facts.md'],
      }
    })
    const { mock, state, memoryAdapter } = makeMaintenanceFixture(importSpy)

    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      act(() => {
        root.render(
          createElement(MemoryMaintenancePanel, {
            memoryAdapter,
            state,
            effectiveEnabled: true,
            t: tZh,
          }),
        )
      })
      await flushMicrotasks()

      const dirInput = container.querySelector('[data-testid="bundle-import-dir-input"]')
      act(() => {
        changeInputValue(dirInput!, '/tmp/bundle-multi-partner')
      })

      const submitBtn = container.querySelector('[data-testid="bundle-import-submit-btn"]')
      act(() => {
        submitBtn!.click()
      })
      await flushMicrotasks()

      expect(importSpy).toHaveBeenCalledTimes(1)
      const slugSelect = container.querySelector('[data-testid="bundle-import-source-slug-select"]')
      expect(slugSelect).not.toBeNull()
      expect(slugSelect!.options.map(o => o.value)).toEqual(['nova', 'atlas'])

      // Pick 'atlas' and retry
      act(() => {
        changeSelectValue(slugSelect!, 'atlas')
      })
      act(() => {
        submitBtn!.click()
      })
      await flushMicrotasks()

      expect(importSpy).toHaveBeenCalledTimes(2)
      expect(importSpy.mock.calls[1]![0]).toMatchObject({
        agentId: 'nova',
        sourceBundleDir: '/tmp/bundle-multi-partner',
        sourceAgentId: 'atlas',
        mode: 'merge',
      })

      const notice = container.querySelector('[data-testid="bundle-import-notice"]')
      expect(notice).not.toBeNull()
      expect(notice!.textContent).toContain('3')
    })

    mock.dispose()
  })
})
