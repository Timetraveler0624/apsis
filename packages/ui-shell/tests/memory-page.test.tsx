import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostObservable } from '../src/client/chat/apsis-stores.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  AgentCreateView,
  ApsisMemoryPage,
  createMockMemoryPageAdapter,
  type ApsisMemoryPageAdapter,
  type MemoryPageDeepLinkEnvelope,
  type MockMemoryPageAdapterOptions,
} from '../src/client/memory-page/index.js'
import {
  createMockSettingsAdapter,
  type ApsisSettingsAdapter,
} from '../src/client/settings/index.js'
import { MemoryDefaultsSection } from '../src/client/settings/components/MemoryDefaultsSection.js'
import { settingsControlsCss } from '../src/client/settings/components/SettingsControls.js'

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
  const win = doc.defaultView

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

  function submitForm(formEl: FakeElement): void {
    formEl.dispatchEvent(createFakeEvent('submit', { bubbles: true, cancelable: true }))
  }

  return {
    doc,
    win,
    FakeNode,
    FakeElement,
    changeInputValue,
    changeSelectValue,
    submitForm,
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

function createDeepLinkSubject(initial: MemoryPageDeepLinkEnvelope | null = null): {
  readonly observable: HostObservable<MemoryPageDeepLinkEnvelope | null>
  push(next: MemoryPageDeepLinkEnvelope | null): void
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

const activeMemoryAdapters: ApsisMemoryPageAdapter[] = []
const activeSettingsAdapters: ApsisSettingsAdapter[] = []

function makeMemoryAdapter(options: MockMemoryPageAdapterOptions = {}): ApsisMemoryPageAdapter {
  const adapter = createMockMemoryPageAdapter(options)
  activeMemoryAdapters.push(adapter)
  return adapter
}

function makeSettingsAdapter(
  openMemoryPage?: ApsisSettingsAdapter['openMemoryPage'],
): ApsisSettingsAdapter {
  const adapter = createMockSettingsAdapter('default', { openMemoryPage })
  activeSettingsAdapters.push(adapter)
  return adapter
}

afterEach(() => {
  while (activeMemoryAdapters.length > 0) {
    activeMemoryAdapters.pop()?.dispose()
  }
  while (activeSettingsAdapters.length > 0) {
    activeSettingsAdapters.pop()?.dispose()
  }
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Shell, Master Toggle & Navigation
// ---------------------------------------------------------------------------

describe('ApsisMemoryPage — Shell, Master Toggle, Navigation & Deep Links', () => {
  it('renders reordered sidebar & tabs (default profile), switches partners/identities/shared/create, and closes via top-right × & Esc', async () => {
    await withMountedDom(async ({ container, root, dispatchWindowKeyDown }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const onClose = vi.fn()

      await act(async () => {
        root.render(createElement(ApsisMemoryPage, { adapter, onClose, t: tEn }))
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-apsis-memory-page="true"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-agent-default"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-agent-nova"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-agent-atlas"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-user-personas"]')).not.toBeNull()

      // Master switch is no longer in the left sidebar top; close button is top-right ApsisPageCloseButton
      const sidebar = container.querySelector('aside')!
      expect(sidebar.querySelector('[data-testid="memory-page-master-switch"]')).toBeNull()
      expect(sidebar.querySelector('[data-testid="memory-page-close"]')).toBeNull()
      const closeBtn = container.querySelector('[data-testid="memory-page-close"]')!
      expect(closeBtn).not.toBeNull()
      expect(closeBtn.hasAttribute('data-apsis-page-close')).toBe(true)
      expect(closeBtn.getAttribute('title')).toBe(tEn('memoryPage.backToChat'))

      // Default tab is now 'profile' and tab bar order is profile -> memories -> growth -> dreaming
      const tabIds = container
        .querySelectorAll('[role="tab"]')
        .map(tab => tab.getAttribute('data-testid'))
      expect(tabIds).toEqual([
        'memory-tab-profile',
        'memory-tab-memories',
        'memory-tab-growth',
        'memory-tab-dreaming',
      ])
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()

      // Pending growth proposal badges on left roster
      expect(
        container.querySelector('[data-testid="memory-nav-pending-default"]')?.textContent,
      ).toBe('2')
      expect(container.querySelector('[data-testid="memory-nav-pending-nova"]')?.textContent).toBe(
        '1',
      )
      expect(container.querySelector('[data-testid="memory-nav-pending-atlas"]')).toBeNull()

      // Switch to Nova -> defaults to 'profile' tab, then click 'memories' tab to view Nova's memories
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Nova',
      )
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()

      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-item-m_nov0010a1b"]')).not.toBeNull()

      // Switch to My Identities (User Personas) view
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-user-personas"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="user-personas-view"]')).not.toBeNull()

      // Switch to Shared & Maintenance view
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="shared-maintenance-view"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="shared-master-switch-card"]')).not.toBeNull()

      // Switch to Create Agent view
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-create-agent"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="agent-create-view"]')).not.toBeNull()

      // Esc inside an input stays passive and does NOT close page
      const nameInput = container.querySelector('[data-testid="agent-create-display-name"]')!
      act(() => {
        nameInput.focus()
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).not.toHaveBeenCalled()

      // Blur input -> Esc triggers onClose cleanly
      act(() => {
        nameInput.blur()
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).toHaveBeenCalledTimes(1)

      // Top-right close × button triggers onClose
      act(() => {
        closeBtn.click()
      })
      expect(onClose).toHaveBeenCalledTimes(2)
    })
  })

  it('gives Escape precedence to open modals and drawers before closing ApsisMemoryPage', async () => {
    await withMountedDom(async ({ container, root, dispatchWindowKeyDown }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const onClose = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' },
            onClose,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Open raw File Inspector drawer
      await act(async () => {
        container.querySelector('[data-testid="memory-inspect-files-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-files-drawer"]')).not.toBeNull()

      // First Esc closes only the drawer, NOT the page
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="memory-files-drawer"]')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      // Second Esc with no open overlays closes the page
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('toggles Memory Master Switch inside Shared Maintenance OFF -> renders paused banner & disables writes -> Re-enable restores writes', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })

      await act(async () => {
        root.render(createElement(ApsisMemoryPage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      // Navigate to Shared & Maintenance where the master switch lives
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })

      const masterToggle = container.querySelector('[data-testid="memory-page-master-switch"]')!
      expect(masterToggle.getAttribute('aria-checked')).toBe('true')
      expect(container.querySelector('[data-testid="memory-page-disabled-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-shared-paused"]')).toBeNull()

      // Toggle master switch OFF
      await act(async () => {
        masterToggle.click()
        await flushMicrotasks()
      })

      expect(adapter.state.getSnapshot().memoryEnabled).toBe(false)
      expect(
        container
          .querySelector('[data-apsis-memory-page="true"]')
          ?.getAttribute('data-apsis-memory-enabled'),
      ).toBe('false')
      expect(container.querySelector('[data-testid="memory-nav-shared-paused"]')).not.toBeNull()
      const pausedBanner = container.querySelector('[data-testid="memory-page-disabled-banner"]')
      expect(pausedBanner).not.toBeNull()
      expect(pausedBanner?.textContent).toContain(tEn('memoryPage.disabledBanner.title'))
      expect(pausedBanner?.textContent).toContain(tEn('memoryPage.disabledBanner.desc'))
      expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).not.toBeNull()

      // Switch to default partner -> Memory tab -> Add memory disabled
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-default"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-add-toggle-btn"]')!.disabled).toBe(true)

      // Check Growth tab "New growth draft" disabled
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-growth"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="growth-new-draft-btn"]')!.disabled).toBe(true)

      // Check Dreaming tab "Run now" disabled
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-dreaming"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="dreaming-run-now-btn"]')!.disabled).toBe(true)

      // Click Re-enable inside the paused banner
      await act(async () => {
        container.querySelector('[data-testid="memory-page-reenable-btn"]')!.click()
        await flushMicrotasks()
      })

      expect(adapter.state.getSnapshot().memoryEnabled).toBe(true)
      expect(container.querySelector('[data-testid="memory-page-disabled-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="dreaming-run-now-btn"]')!.disabled).toBe(false)
    })
  })

  it('reacts to deepLink observable across growth, dreaming, profile, memories, solo, user-personas, and shared targets', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const deepLink = createDeepLinkSubject()

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            deepLink: deepLink.observable,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // 1. Deep-link to Nova -> Growth
      await act(async () => {
        deepLink.push({ target: { agentId: 'nova', kind: 'growth' }, seq: 1 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Nova',
      )
      expect(container.querySelector('[data-testid="growth-proposals-tab"]')).not.toBeNull()

      // 2. Deep-link to Default -> Dreaming
      await act(async () => {
        deepLink.push({ target: { agentId: 'default', kind: 'dreaming' }, seq: 2 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="dreaming-import-tab"]')).not.toBeNull()

      // 3. Deep-link to Atlas -> Profile
      await act(async () => {
        deepLink.push({ target: { agentId: 'atlas', kind: 'profile' }, seq: 3 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Atlas',
      )
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()

      // 4. Deep-link to Default -> Memories & Home 'solo' -> Memories
      await act(async () => {
        deepLink.push({ target: { agentId: 'default', kind: 'solo' }, seq: 4 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-browser-tab"]')).not.toBeNull()

      // 5. Deep-link to My Identities (user-personas & identities alias)
      await act(async () => {
        deepLink.push({ target: { kind: 'user-personas' }, seq: 5 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="user-personas-view"]')).not.toBeNull()

      // 6. Deep-link to Shared
      await act(async () => {
        deepLink.push({ target: { kind: 'shared' }, seq: 6 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="shared-maintenance-view"]')).not.toBeNull()
    })
  })

  it('renders cleanly across all 5 mock scenarios (default, disabled, dreaming, empty, error) in both zh and en', async () => {
    const scenarios = ['default', 'disabled', 'dreaming', 'empty', 'error'] as const
    for (const scenario of scenarios) {
      await withMountedDom(async ({ container, root }) => {
        const adapter = makeMemoryAdapter({ scenario, initialLocale: 'zh' })

        await act(async () => {
          root.render(createElement(ApsisMemoryPage, { adapter }))
          await flushMicrotasks()
        })

        expect(container.querySelector('[data-apsis-memory-page="true"]')).not.toBeNull()
        if (scenario === 'empty') {
          await act(async () => {
            container.querySelector('[data-testid="memory-tab-memories"]')!.click()
            await flushMicrotasks()
          })
          expect(container.querySelector('[data-testid="memory-items-empty"]')).not.toBeNull()
        }
        if (scenario === 'disabled') {
          expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).not.toBeNull()
        }
        if (scenario === 'dreaming') {
          expect(container.querySelector('[data-testid="memory-tab-dreaming-dot"]')).not.toBeNull()
        }
      })
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Memory Browser Tab
// ---------------------------------------------------------------------------

describe('MemoryBrowserTab — Browse, Filter, Search, CRUD, CAS Conflict, Forget & File Inspector', () => {
  it('filters by category and invalidated/archived toggles, and searches with bypassGreetingShortCircuit: true', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const searchSpy = vi.spyOn(adapter.memory, 'search')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Default active items present; invalidated & archived hidden by default
      expect(container.querySelector('[data-testid="memory-item-m_def0010a1b"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-item-m_def0030e3f"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-item-m_def0060k6l"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-item-m_def0070m7n"]')).toBeNull()

      // Category filter -> experiences
      const experiencesBtn = container
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.memories.category.experiences'))!
      await act(async () => {
        experiencesBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-item-m_def0030e3f"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-item-m_def0010a1b"]')).toBeNull()

      // Reset category filter -> All
      const allBtn = container
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.memories.filterAll'))!
      await act(async () => {
        allBtn.click()
        await flushMicrotasks()
      })

      // Toggle includeInvalidated -> shows m_def0060k6l
      await act(async () => {
        container.querySelector('[data-testid="memory-filter-invalidated"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-item-m_def0060k6l"]')).not.toBeNull()

      // Toggle includeArchived -> shows m_def0070m7n
      await act(async () => {
        container.querySelector('[data-testid="memory-filter-archived"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-item-m_def0070m7n"]')).not.toBeNull()

      // Search with bypassGreetingShortCircuit: true (P2-06: invoked exactly ONCE per submit)
      const searchInput = container.querySelector('[data-testid="memory-search-input"]')!
      act(() => {
        changeInputValue(searchInput, 'Vitest')
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-search-submit"]')!.click()
        await flushMicrotasks()
      })

      expect(searchSpy).toHaveBeenCalledTimes(1)
      expect(searchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'Vitest',
          agentId: 'default',
          bypassGreetingShortCircuit: true,
        }),
      )
      expect(container.querySelector('[data-testid="memory-item-m_def0020c2d"]')).not.toBeNull()

      // Clear search restores browse list
      await act(async () => {
        container.querySelector('[data-testid="memory-search-clear"]')!.click()
        await flushMicrotasks()
      })
      expect(searchInput.value).toBe('')
      expect(container.querySelector('[data-testid="memory-item-m_def0010a1b"]')).not.toBeNull()
    })
  })

  it('adds, pins, edits, recovers from CAS conflict, forgets with tombstone reason, and inspects raw files', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // 1. Add a new memory item
      act(() => {
        container.querySelector('[data-testid="memory-add-toggle-btn"]')!.click()
      })
      const addTextarea = container.querySelector('[data-testid="memory-add-textarea"]')!
      expect(addTextarea).not.toBeNull()
      act(() => {
        changeInputValue(addTextarea, 'Prefers deterministic mock clocks in UI unit tests.')
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-add-submit-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(container.textContent).toContain(
        'Prefers deterministic mock clocks in UI unit tests.',
      )

      // 2. Toggle pin on unpinned item m_def0020c2d (P1-05: passes expectedFileSha256)
      const pinUpdateSpy = vi.spyOn(adapter.memory, 'updateItem')
      const row2 = container.querySelector('[data-testid="memory-item-m_def0020c2d"]')!
      const pinBtn = row2
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.pin'))!
      await act(async () => {
        pinBtn.click()
        await flushMicrotasks()
      })
      expect(pinUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: 'm_def0020c2d',
          pinned: true,
          expectedFileSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      )
      pinUpdateSpy.mockRestore()
      const refreshedRow2 = container.querySelector('[data-testid="memory-item-m_def0020c2d"]')!
      expect(
        refreshedRow2
          .querySelectorAll('button')
          .some(b => b.textContent === tEn('memoryPage.memories.action.unpin')),
      ).toBe(true)

      // 3. Inline edit + simulated CAS conflict + Reload recovery + successful save (P1-05: passes expectedFileSha256)
      const origUpdate = adapter.memory.updateItem.bind(adapter.memory)
      let failOnceWithCas = true
      const editUpdateSpy = vi.spyOn(adapter.memory, 'updateItem').mockImplementation(async opts => {
        if (failOnceWithCas && opts.itemId === 'm_def0020c2d') {
          failOnceWithCas = false
          // Advance the underlying mtime externally so CAS reload fetches the latest text
          await origUpdate({
            itemId: 'm_def0020c2d',
            agentId: 'default',
            scope: 'agent',
            text: 'Uses pnpm workspace filters and Vitest (updated externally).',
          })
          const err = new Error('CAS conflict') as Error & { code?: string; statusCode?: number }
          err.code = 'APSIS_MEMORY_CAS_CONFLICT'
          err.statusCode = 409
          throw err
        }
        return origUpdate(opts)
      })

      const editBtn = container
        .querySelector('[data-testid="memory-item-m_def0020c2d"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
      act(() => {
        editBtn.click()
      })

      const editArea = container.querySelector(
        '[data-testid="memory-edit-m_def0020c2d"] textarea',
      )!
      act(() => {
        changeInputValue(editArea, 'Edited Vitest workflow preference.')
      })

      const saveEditBtn = container
        .querySelector('[data-testid="memory-edit-m_def0020c2d"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.save'))!
      await act(async () => {
        saveEditBtn.click()
        await flushMicrotasks()
      })

      // CAS conflict banner with Reload latest button is shown
      expect(container.textContent).toContain(tEn('memoryPage.memories.casConflictTitle'))
      const reloadBtn = container
        .querySelector('[data-testid="memory-edit-m_def0020c2d"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.casConflictReload'))!
      await act(async () => {
        reloadBtn.click()
        await flushMicrotasks()
      })

      // Editor synced with latest text; now save succeeds cleanly
      const syncedArea = container.querySelector(
        '[data-testid="memory-edit-m_def0020c2d"] textarea',
      )!
      expect(syncedArea.value).toBe('Uses pnpm workspace filters and Vitest (updated externally).')
      act(() => {
        changeInputValue(syncedArea, 'Uses pnpm workspace filters and Vitest with clean diffs.')
      })
      const saveAgainBtn = container
        .querySelector('[data-testid="memory-edit-m_def0020c2d"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.save'))!
      await act(async () => {
        saveAgainBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-edit-m_def0020c2d"]')).toBeNull()
      expect(editUpdateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          itemId: 'm_def0020c2d',
          expectedFileSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      )
      expect(container.textContent).toContain(
        'Uses pnpm workspace filters and Vitest with clean diffs.',
      )

      // 4. Forget item with tombstone reason via confirmation modal
      const forgetBtn = container
        .querySelector('[data-testid="memory-item-m_def0040g4h"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.forget'))!
      act(() => {
        forgetBtn.click()
      })

      const modal = container.querySelector('[data-testid="memory-forget-modal"]')!
      expect(modal).not.toBeNull()
      const reasonInput = modal.querySelector('input')!
      act(() => {
        changeInputValue(reasonInput, 'Superseded by updated preference')
      })
      const confirmForgetBtn = modal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.forgetDialog.confirm'))!
      await act(async () => {
        confirmForgetBtn.click()
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="memory-forget-modal"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-item-m_def0040g4h"]')).toBeNull()
      const tombstones = await adapter.memory.listTombstones({ agentId: 'default', scope: 'agent' })
      expect(tombstones.entries.some(e => e.reason === 'Superseded by updated preference')).toBe(
        true,
      )

      // 5. Open raw File Inspector drawer (CORE.md -> HANDOFF.md -> conflict file -> Escape closes)
      await act(async () => {
        container.querySelector('[data-testid="memory-inspect-files-btn"]')!.click()
        await flushMicrotasks()
      })

      const drawer = container.querySelector('[data-testid="memory-files-drawer"]')!
      expect(drawer).not.toBeNull()
      expect(drawer.textContent).toContain('# CORE Memory')

      const handoffOption = drawer
        .querySelectorAll('button[role="option"]')
        .find(b => b.textContent.includes('HANDOFF.md'))!
      expect(handoffOption.getAttribute('title')).toBe('agents/default/HANDOFF.md')
      await act(async () => {
        handoffOption.click()
        await flushMicrotasks()
      })
      expect(drawer.textContent).toContain('# Session Handoff — default')

      const conflictOption = drawer
        .querySelectorAll('button[role="option"]')
        .find(b => b.textContent.includes('sync-conflict'))!
      await act(async () => {
        conflictOption.click()
        await flushMicrotasks()
      })
      expect(drawer.textContent).toContain('# Sync Conflict Snapshot (Isolated)')

      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="memory-files-drawer"]')).toBeNull()
    })
  })

  it('auto-dismisses transient save notices after 3500ms (V6) and keeps derivedRefreshDegraded warning persistent (P1-09)', async () => {
    vi.useFakeTimers()
    try {
      await withMountedDom(async ({ container, root, changeInputValue }) => {
        const adapter = makeMemoryAdapter({ initialLocale: 'en' })
        const origUpdate = adapter.memory.updateItem.bind(adapter.memory)

        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' },
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        // 1. Add memory -> transient success notice renders & auto-dismisses after 3500ms
        act(() => {
          container.querySelector('[data-testid="memory-add-toggle-btn"]')!.click()
        })
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="memory-add-textarea"]')!,
            'Transient notice auto-dismiss verification item.',
          )
        })
        await act(async () => {
          container.querySelector('[data-testid="memory-add-submit-btn"]')!.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="memory-notice-banner"]')?.textContent).toContain(
          tEn('memoryPage.common.saved'),
        )
        expect(container.querySelector('[data-testid="memory-notice-dismiss"]')).not.toBeNull()

        act(() => {
          vi.advanceTimersByTime(3499)
        })
        expect(container.querySelector('[data-testid="memory-notice-banner"]')).not.toBeNull()

        act(() => {
          vi.advanceTimersByTime(2)
        })
        expect(container.querySelector('[data-testid="memory-notice-banner"]')).toBeNull()

        // 2. Edit item returning derivedRefreshDegraded: true -> persistent warning notice until dismissed
        vi.spyOn(adapter.memory, 'updateItem').mockImplementationOnce(async opts => {
          const result = await origUpdate(opts)
          return { ...result, derivedRefreshDegraded: true }
        })

        const editBtn = container
          .querySelector('[data-testid="memory-item-m_def0020c2d"]')!
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
        act(() => {
          editBtn.click()
        })
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="memory-edit-m_def0020c2d"] textarea')!,
            'Updated text while derived index refresh is degraded.',
          )
        })
        const saveBtn = container
          .querySelector('[data-testid="memory-edit-m_def0020c2d"]')!
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.common.save'))!
        await act(async () => {
          saveBtn.click()
          await flushMicrotasks()
        })

        // Edit closed cleanly & degraded warning notice stays persistent beyond 3500ms
        expect(container.querySelector('[data-testid="memory-edit-m_def0020c2d"]')).toBeNull()
        expect(container.querySelector('[data-testid="memory-notice-banner"]')?.textContent).toContain(
          tEn('memoryPage.memories.derivedDegraded'),
        )

        act(() => {
          vi.advanceTimersByTime(10_000)
        })
        expect(container.querySelector('[data-testid="memory-notice-banner"]')).not.toBeNull()

        // Manual dismiss clears persistent warning
        act(() => {
          container.querySelector('[data-testid="memory-notice-dismiss"]')!.click()
        })
        expect(container.querySelector('[data-testid="memory-notice-banner"]')).toBeNull()
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

// ---------------------------------------------------------------------------
// 3. Growth Proposals Tab
// ---------------------------------------------------------------------------

describe('GrowthProposalsTab — Filter, Propose Draft, Evaluate, Approve/Reject & Rollback', () => {
  it('filters by status, creates a draft, runs agent evaluation, approves/rejects, and rolls back a backup', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const rollbackSpy = vi.spyOn(adapter.memory, 'rollbackGrowthPersonaVersion')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'growth' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_01"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_02"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261128_03"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261120_04"]')).not.toBeNull()

      // Filter by accepted
      const acceptedRadio = container
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.growth.filter.accepted'))!
      await act(async () => {
        acceptedRadio.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261128_03"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_01"]')).toBeNull()

      // Filter by rejected
      const rejectedRadio = container
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.growth.filter.rejected'))!
      await act(async () => {
        rejectedRadio.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261120_04"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261128_03"]')).toBeNull()

      // Filter by pending
      const pendingRadio = container
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.growth.filter.pending'))!
      await act(async () => {
        pendingRadio.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_01"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_02"]')).not.toBeNull()

      // Submit a new growth draft
      act(() => {
        container.querySelector('[data-testid="growth-new-draft-btn"]')!.click()
      })
      const draftForm = container.querySelector('[data-testid="growth-draft-form"]')!
      const draftInputs = draftForm.querySelectorAll('input')
      const draftTextarea = draftForm.querySelector('textarea')!
      act(() => {
        changeInputValue(draftInputs[0]!, 'Always mention test command output')
        changeInputValue(draftInputs[1]!, 'SOUL.md')
        changeInputValue(draftInputs[2]!, 'Makes verification easier to audit')
        changeInputValue(draftTextarea, '- Include exact test summary counts in completion notes.')
      })
      await act(async () => {
        container.querySelector('[data-testid="growth-draft-submit-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(container.textContent).toContain('Always mention test command output')

      // V4: User-authored draft (gp_20261201_02: userApproved=true, !agentApproved)
      // highlights Request Agent Review as primary CTA and disables Accept & apply with waiting hint,
      // while agent-proposed gp_20261201_01 (!userApproved) keeps Accept & apply enabled as primary.
      const accept01 = container.querySelector('[data-testid="growth-accept-gp_20261201_01"]')!
      const evaluate02 = container.querySelector('[data-testid="growth-evaluate-gp_20261201_02"]')!
      const accept02 = container.querySelector('[data-testid="growth-accept-gp_20261201_02"]')!
      expect(accept01.disabled).toBe(false)
      expect(accept01.className.split(/\s+/)).toContain(settingsControlsCss.buttonPrimary)
      expect(evaluate02.className.split(/\s+/)).toContain(settingsControlsCss.buttonPrimary)
      expect(accept02.disabled).toBe(true)
      expect(accept02.className.split(/\s+/)).not.toContain(settingsControlsCss.buttonPrimary)
      expect(accept02.getAttribute('title')).toBe(tEn('memoryPage.growth.waitingForAgentHint'))
      expect(
        container.querySelector('[data-testid="growth-waiting-hint-gp_20261201_02"]')?.textContent,
      ).toBe(tEn('memoryPage.growth.waitingForAgentHint'))

      // Request Agent Review on gp_20261201_02 (where agentApproved is undefined)
      await act(async () => {
        evaluate02.click()
        await flushMicrotasks()
      })
      const evaluatedCard = container.querySelector('[data-testid="growth-proposal-gp_20261201_02"]')!
      expect(evaluatedCard.textContent).toContain(tEn('memoryPage.growth.approval.agentApproved'))
      expect(evaluatedCard.textContent).toContain('Evaluated against current SOUL.md conventions')
      expect(container.querySelector('[data-testid="growth-waiting-hint-gp_20261201_02"]')).toBeNull()
      expect(container.querySelector('[data-testid="growth-accept-gp_20261201_02"]')!.disabled).toBe(
        false,
      )

      // Approve gp_20261201_01
      await act(async () => {
        container.querySelector('[data-testid="growth-accept-gp_20261201_01"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_01"]')).toBeNull()

      // Reject gp_20261201_02 with inline feedback
      const rejectFeedbackInput = container.querySelector(
        '[data-testid="growth-proposal-gp_20261201_02"] input',
      )!
      act(() => {
        changeInputValue(rejectFeedbackInput, 'Keep rollback guidance in PR template instead')
      })
      await act(async () => {
        container.querySelector('[data-testid="growth-reject-gp_20261201_02"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="growth-proposal-gp_20261201_02"]')).toBeNull()

      // Expand Growth Persona Backups and confirm rollback
      const versionsCard = container.querySelector('[data-testid="growth-versions-card"]')!
      const disclosureBtn = versionsCard.querySelector('button[aria-expanded]')!
      act(() => {
        disclosureBtn.click()
      })

      const rollbackTrigger = container.querySelector('[data-testid="growth-rollback-gv-20261128-01"]')!
      expect(rollbackTrigger).not.toBeNull()
      act(() => {
        rollbackTrigger.click()
      })

      const rollbackModal = container.querySelector('[data-testid="growth-rollback-modal"]')!
      expect(rollbackModal).not.toBeNull()
      const confirmRollbackBtn = rollbackModal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.growth.versions.rollback'))!
      await act(async () => {
        confirmRollbackBtn.click()
        await flushMicrotasks()
      })

      expect(rollbackSpy).toHaveBeenCalledWith('gv-20261128-01', 'default')
      expect(container.querySelector('[data-testid="growth-rollback-modal"]')).toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// 4. Dreaming & Historical Import Tab
// ---------------------------------------------------------------------------

describe('DreamingImportTab — Live Progress, Run Now, Historical Pagination & Backfill, Traces & Error Clear', () => {
  it('renders live dreaming progress bar in dreaming scenario and clears lastError in error scenario', async () => {
    // Dreaming running scenario
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ scenario: 'dreaming', initialLocale: 'en' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'dreaming' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      const progressBar = container.querySelector('[role="progressbar"]')!
      expect(progressBar).not.toBeNull()
      expect(progressBar.getAttribute('aria-valuenow')).toBe('60')
      expect(container.querySelector('[data-testid="dreaming-run-now-btn"]')!.disabled).toBe(true)
    })

    // Error scenario -> Clear Error
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ scenario: 'error', initialLocale: 'en' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'dreaming' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      const clearBtn = container.querySelector('[data-testid="dreaming-clear-error-btn"]')!
      expect(clearBtn).not.toBeNull()
      await act(async () => {
        clearBtn.click()
        await flushMicrotasks()
      })
      expect(adapter.state.getSnapshot().memorySnapshot?.lastError).toBeNull()
      expect(container.querySelector('[data-testid="dreaming-clear-error-btn"]')).toBeNull()
    })
  })

  it('runs dreaming manually, scans paginated historical sessions, selects & consolidates, and filters traces', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origPreview = adapter.memory.previewHistoricalSessions.bind(adapter.memory)
      const previewSpy = vi
        .spyOn(adapter.memory, 'previewHistoricalSessions')
        .mockImplementation(opts => {
          const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
          return origPreview({ ...normalized, limit: 3 })
        })
      const consolidateSpy = vi.spyOn(adapter.memory, 'consolidateHistoricalSessions')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'dreaming' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // 1. Run dreaming now
      await act(async () => {
        container.querySelector('[data-testid="dreaming-run-now-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(
        adapter.state.getSnapshot().memorySnapshot?.agents?.default?.dreaming?.processedSessions,
      ).toBe(5)

      // 2. Scan historical sessions (page 1 of 3)
      await act(async () => {
        container.querySelector('[data-testid="historical-scan-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(previewSpy).toHaveBeenCalledTimes(1)
      let checkboxes = container.querySelectorAll('[data-testid="historical-sessions-list"] input')
      expect(checkboxes).toHaveLength(3)

      // Select first session on page 1
      act(() => {
        checkboxes[0]!.click()
      })

      // Load more via nextCursor
      const loadMoreBtn = container.querySelector('[data-testid="historical-load-more-btn"]')!
      expect(loadMoreBtn).not.toBeNull()
      await act(async () => {
        loadMoreBtn.click()
        await flushMicrotasks()
      })
      expect(previewSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentId: 'default', cursor: '3' }),
      )
      checkboxes = container.querySelectorAll('[data-testid="historical-sessions-list"] input')
      expect(checkboxes).toHaveLength(6)

      // Select a session from page 2 as well
      act(() => {
        checkboxes[3]!.click()
      })

      // Consolidate selected (2 sessions)
      await act(async () => {
        container.querySelector('[data-testid="historical-consolidate-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(consolidateSpy).toHaveBeenCalledWith({
        agentId: 'default',
        sessionIds: ['sess_hist_01', 'sess_hist_04'],
      })

      // 3. Filter diagnostic traces by kind -> error
      const tracesCard = container.querySelector('[data-testid="diagnostic-traces-card"]')!
      const errorFilterBtn = tracesCard
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.dreaming.traces.kind.error'))!
      await act(async () => {
        errorFilterBtn.click()
        await flushMicrotasks()
      })
      expect(tracesCard.textContent).toContain('embedding_warmup')
      expect(tracesCard.textContent).not.toContain('recall_context')
    })
  })

  it('resets scanning state and ignores stale scan responses when switching agents mid-request (P2-05)', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      let resolveDefaultScan!: (
        value: Awaited<ReturnType<ApsisMemoryPageAdapter['memory']['previewHistoricalSessions']>>,
      ) => void
      const origPreview = adapter.memory.previewHistoricalSessions.bind(adapter.memory)
      vi.spyOn(adapter.memory, 'previewHistoricalSessions').mockImplementation(opts => {
        const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
        if (normalized.agentId === 'default') {
          return new Promise(resolve => {
            resolveDefaultScan = resolve
          })
        }
        return origPreview(opts)
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'dreaming' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Start scanning on default -> scan button becomes disabled
      act(() => {
        container.querySelector('[data-testid="historical-scan-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="historical-scan-btn"]')!.disabled).toBe(true)

      // Switch to nova before default's scan finishes (defaults to profile tab, then open dreaming tab)
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-dreaming"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="historical-scan-btn"]')!.disabled).toBe(false)

      // Resolve default's stale scan -> must NOT leak into nova's UI
      await act(async () => {
        resolveDefaultScan({
          agentId: 'default',
          sessionIds: ['sess_hist_01'],
          sessionCount: 1,
          totalTurns: 12,
          estimatedInputTokens: 4820,
          items: [
            {
              sessionId: 'sess_hist_01',
              title: 'Stale default session',
              turnCount: 12,
              estimatedInputTokens: 4820,
            },
          ],
          nextCursor: null,
          hasMore: false,
        })
        await flushMicrotasks()
      })
      expect(container.textContent).not.toContain('Stale default session')
      expect(container.querySelector('[data-testid="historical-scan-btn"]')!.disabled).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Shared & Maintenance View
// ---------------------------------------------------------------------------

describe('SharedMaintenanceView — Shared Facts CRUD, Conflict Drawer & Tombstones', () => {
  it('lists, adds, edits, forgets shared facts, inspects conflict files, and toggles tombstones', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'shared' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Existing shared facts listed
      expect(container.querySelector('[data-testid="shared-fact-m_shr0010a1b"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="shared-fact-m_shr0020c2d"]')).not.toBeNull()

      // Add a new shared fact
      const addInput = container.querySelector('[data-testid="shared-fact-add-input"]')!
      act(() => {
        changeInputValue(addInput, 'All packages enforce strict TypeScript and NodeNext ESM.')
      })
      await act(async () => {
        container.querySelector('[data-testid="shared-fact-add-submit"]')!.click()
        await flushMicrotasks()
      })
      expect(container.textContent).toContain(
        'All packages enforce strict TypeScript and NodeNext ESM.',
      )

      // Inline edit shared fact m_shr0020c2d (P1-05: passes expectedFileSha256)
      const sharedUpdateSpy = vi.spyOn(adapter.memory, 'updateItem')
      const editBtn = container
        .querySelector('[data-testid="shared-fact-m_shr0020c2d"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
      act(() => {
        editBtn.click()
      })
      const editTextarea = container.querySelector(
        '[data-testid="shared-fact-m_shr0020c2d"] textarea',
      )!
      act(() => {
        changeInputValue(editTextarea, 'UI strings maintain strict 1:1 Chinese and English parity.')
      })
      const saveBtn = container
        .querySelector('[data-testid="shared-fact-m_shr0020c2d"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.save'))!
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })
      expect(sharedUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: 'm_shr0020c2d',
          scope: 'shared',
          expectedFileSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      )
      expect(container.textContent).toContain(
        'UI strings maintain strict 1:1 Chinese and English parity.',
      )

      // Forget shared fact m_shr0030e3f (P1-06: passes scope: 'shared')
      const sharedForgetSpy = vi.spyOn(adapter.memory, 'forgetItem')
      const forgetBtn = container
        .querySelector('[data-testid="shared-fact-m_shr0030e3f"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.forget'))!
      act(() => {
        forgetBtn.click()
      })
      const modal = container.querySelector('[data-testid="shared-forget-modal"]')!
      const confirmBtn = modal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.forgetDialog.confirm'))!
      await act(async () => {
        confirmBtn.click()
        await flushMicrotasks()
      })
      expect(sharedForgetSpy).toHaveBeenCalledWith(
        'm_shr0030e3f',
        expect.objectContaining({ scope: 'shared' }),
      )
      expect(container.querySelector('[data-testid="shared-fact-m_shr0030e3f"]')).toBeNull()

      // Click conflict file to inspect in read-only drawer
      const conflictBtn = container.querySelector(
        '[data-testid="shared-conflict-file-agents/default/items/facts_and_prefs.sync-conflict-20261129.md"]',
      )!
      await act(async () => {
        conflictBtn.click()
        await flushMicrotasks()
      })
      const conflictDrawer = container.querySelector('[data-testid="shared-conflict-drawer"]')!
      expect(conflictDrawer).not.toBeNull()
      expect(conflictDrawer.textContent).toContain('# Sync Conflict Snapshot (Isolated)')

      // Close drawer
      const closeBtn = conflictDrawer
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.close'))!
      act(() => {
        closeBtn.click()
      })
      expect(container.querySelector('[data-testid="shared-conflict-drawer"]')).toBeNull()

      // View shared tombstones & toggle to agent tombstones
      const tombstonesCard = container.querySelector('[data-testid="shared-tombstones-card"]')!
      expect(tombstonesCard.textContent).toContain('tmb_shared_20261118_01')

      const agentScopeRadio = tombstonesCard
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('memoryPage.shared.tombstonesScopeAgent'))!
      await act(async () => {
        agentScopeRadio.click()
        await flushMicrotasks()
      })
      expect(tombstonesCard.textContent).toContain('tmb_20261124_01')
    })
  })

  it('keeps forget modal open with inline error when shared forgetItem returns found: false (P1-06) and surfaces derivedRefreshDegraded (P1-09)', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.memory.updateItem.bind(adapter.memory)

      vi.spyOn(adapter.memory, 'forgetItem').mockResolvedValueOnce({
        found: false,
        itemId: 'm_shr0010a1b',
        agentId: 'shared',
        refreshedDerivedPages: [],
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'shared' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // 1. Trigger forget -> found: false keeps modal open with forgetNotFound error
      const forgetBtn = container
        .querySelector('[data-testid="shared-fact-m_shr0010a1b"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.forget'))!
      act(() => {
        forgetBtn.click()
      })
      const modal = container.querySelector('[data-testid="shared-forget-modal"]')!
      const confirmBtn = modal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.forgetDialog.confirm'))!
      await act(async () => {
        confirmBtn.click()
        await flushMicrotasks()
      })

      const openModal = container.querySelector('[data-testid="shared-forget-modal"]')!
      expect(openModal).not.toBeNull()
      expect(openModal.textContent).toContain(tEn('memoryPage.shared.forgetNotFound'))

      // Cancel modal cleanly
      const cancelBtn = openModal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.cancel'))!
      act(() => {
        cancelBtn.click()
      })
      expect(container.querySelector('[data-testid="shared-forget-modal"]')).toBeNull()

      // 2. Shared edit returning derivedRefreshDegraded: true surfaces persistent warn banner
      vi.spyOn(adapter.memory, 'updateItem').mockImplementationOnce(async opts => {
        const result = await origUpdate(opts)
        return { ...result, derivedRefreshDegraded: true }
      })
      const editBtn = container
        .querySelector('[data-testid="shared-fact-m_shr0010a1b"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
      act(() => {
        editBtn.click()
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="shared-fact-m_shr0010a1b"] textarea')!,
          'Shared fact saved while derived index is temporarily degraded.',
        )
      })
      const saveBtn = container
        .querySelector('[data-testid="shared-fact-m_shr0010a1b"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.save'))!
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="shared-notice-banner"]')?.textContent).toContain(
        tEn('memoryPage.memories.derivedDegraded'),
      )
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Agent Profile Tab & Creator View
// ---------------------------------------------------------------------------

describe('AgentProfileTab & AgentCreateView — Identity, Dual-Track Persona, Presets, Delete & Creator', () => {
  it('loads default profile, updates identity/homeGreeting/accent/model, and manages SOUL.md history rollback', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const updateSpy = vi.spyOn(adapter.profiles, 'updateProfile')
      const rollbackPersonaSpy = vi.spyOn(adapter.profiles, 'rollbackPersonaVersion')
      const rollbackBundleSpy = vi.spyOn(adapter.profiles, 'rollbackCustomBundle')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Loaded profile + SOUL.md content
      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      expect(nameInput.value).toBe('Default Assistant')
      const personaEditor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      expect(personaEditor.value).toContain('# Default Assistant — SOUL.md')

      // Default agent delete button must be disabled
      expect(container.querySelector('[data-testid="agent-profile-delete-trigger"]')!.disabled).toBe(
        true,
      )

      // Edit identity fields: displayName, homeGreeting (check 160-char counter), bio, swatch/hex, mode, model
      const greetingInput = container.querySelector('[data-testid="agent-profile-home-greeting"]')!
      const bioInput = container.querySelector('[data-testid="agent-profile-bio"]')!
      const accentInput = container.querySelector('[data-testid="agent-profile-accent-input"]')!
      const modelSelect = container.querySelector('[data-testid="agent-profile-primary-model"]')!

      act(() => {
        changeInputValue(nameInput, 'Workspace Lead')
        changeInputValue(greetingInput, 'Calm evening studio ready.')
        changeInputValue(bioInput, 'Focused on architecture and strict verification.')
        changeInputValue(accentInput, '#ZZZZZZ')
      })
      expect(
        container.querySelector('[data-testid="agent-profile-greeting-counter"]')?.textContent,
      ).toBe('26 / 160')
      expect(container.querySelector('[data-testid="agent-profile-accent-error"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-save"]')!.disabled).toBe(true)

      // Pick calm preset swatch & switch defaultMode -> chat & primaryModel -> anthropic::claude-sonnet-4-5
      const chatModeRadio = container
        .querySelector('[data-testid="agent-profile-defaults-card"]')!
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('chat.mode.chat'))!
      act(() => {
        container.querySelector('[data-testid="agent-profile-swatch-sage"]')!.click()
        chatModeRadio.click()
        changeSelectValue(modelSelect, 'anthropic::claude-sonnet-4-5')
      })
      expect(container.querySelector('[data-testid="agent-profile-accent-error"]')).toBeNull()

      await act(async () => {
        container.querySelector('[data-testid="agent-profile-save"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith(
        'default',
        expect.objectContaining({
          displayName: 'Workspace Lead',
          homeGreeting: 'Calm evening studio ready.',
          bio: 'Focused on architecture and strict verification.',
          defaultMode: 'chat',
          primaryModel: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        }),
      )
      expect(container.querySelector('[data-testid="agent-profile-saved-badge"]')).not.toBeNull()

      // Edit managed SOUL.md -> Save -> Open Version History -> Preview -> Confirm Rollback
      act(() => {
        changeInputValue(personaEditor, '# Workspace Lead — Updated SOUL.md\n\n- Keep diffs minimal.')
      })
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-save"]')!.click()
        await flushMicrotasks()
      })
      expect(personaEditor.value).toContain('# Workspace Lead — Updated SOUL.md')

      await act(async () => {
        container.querySelector('[data-testid="agent-persona-history-toggle"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="agent-persona-history-panel"]')).not.toBeNull()

      // Preview historical version v-1764500000-c3d4
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-version-v-1764500000-c3d4"]')!.click()
        await flushMicrotasks()
      })
      const detailPane = container.querySelector('[data-testid="agent-persona-version-detail"]')!
      expect(detailPane).not.toBeNull()
      expect(detailPane.textContent).toContain('General-purpose engineering assistant')

      // Confirm rollback
      act(() => {
        container.querySelector('[data-testid="agent-persona-version-rollback-trigger"]')!.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-version-rollback-confirm"]')!.click()
        await flushMicrotasks()
      })
      expect(rollbackPersonaSpy).toHaveBeenCalledWith('default', 'v-1764500000-c3d4')
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.value,
      ).toContain('General-purpose engineering assistant')

      // Expand Custom Mode Presets & Bundle Backups -> confirm rollback
      const presetsCard = container.querySelector('[data-testid="agent-profile-presets-card"]')!
      act(() => {
        presetsCard.querySelector('button[aria-expanded]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="agent-bundle-rollback-cbk-20261130-01"]')!.click()
      })
      await act(async () => {
        container
          .querySelector('[data-testid="agent-bundle-rollback-confirm-cbk-20261130-01"]')!
          .click()
        await flushMicrotasks()
      })
      expect(rollbackBundleSpy).toHaveBeenCalledWith('cbk-20261130-01')
    })
  })

  it('displays external persona cached_fallback + AGENTS.md overlap warning on atlas, refreshes & unlinks, and deletes non-default nova with slug confirmation', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const refreshExtSpy = vi.spyOn(adapter.profiles, 'refreshExternalPersona')
      const unlinkExtSpy = vi.spyOn(adapter.profiles, 'unlinkExternalPersona')
      const deleteSpy = vi.spyOn(adapter.profiles, 'deleteProfile')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'atlas', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      // Atlas shows cached_fallback badge + AGENTS.md overlap warning banner
      const personaCard = container.querySelector('[data-testid="agent-profile-persona-card"]')!
      expect(personaCard.textContent).toContain(tEn('agentProfile.persona.status.cached_fallback'))
      expect(container.querySelector('[data-testid="agent-persona-overlap-warning"]')).not.toBeNull()

      // Refresh external persona cache
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-refresh-external"]')!.click()
        await flushMicrotasks()
      })
      expect(refreshExtSpy).toHaveBeenCalledWith('atlas')
      expect(personaCard.textContent).toContain(tEn('agentProfile.persona.status.ready'))

      // Unlink external persona copying cached text to managed SOUL.md
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-unlink-external"]')!.click()
        await flushMicrotasks()
      })
      expect(unlinkExtSpy).toHaveBeenCalledWith('atlas', true)
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.value,
      ).toContain('Workspace Engineering Rules (AGENTS.md)')

      // Switch to non-default Nova -> Danger Zone requires typed slug confirmation
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks()
      })
      const deleteTrigger = container.querySelector('[data-testid="agent-profile-delete-trigger"]')!
      expect(deleteTrigger.disabled).toBe(false)
      act(() => {
        deleteTrigger.click()
      })

      const deleteSubmit = container.querySelector('[data-testid="agent-profile-delete-submit"]')!
      expect(deleteSubmit.disabled).toBe(true)

      const deleteInput = container.querySelector('[data-testid="agent-profile-delete-input"]')!
      act(() => {
        changeInputValue(deleteInput, 'wrong-slug')
      })
      expect(deleteSubmit.disabled).toBe(true)

      act(() => {
        changeInputValue(deleteInput, 'nova')
      })
      expect(deleteSubmit.disabled).toBe(false)

      await act(async () => {
        deleteSubmit.click()
        await flushMicrotasks()
      })

      expect(deleteSpy).toHaveBeenCalledWith('nova')
      expect(container.querySelector('[data-testid="memory-nav-agent-nova"]')).toBeNull()
      // Falls back to active agent (default)
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Default Assistant',
      )
    })
  })

  it('validates immutable slug in AgentCreateView, creates a new profile, and calls onCreated', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const onCreated = vi.fn()
      const onCancel = vi.fn()

      await act(async () => {
        root.render(
          createElement(AgentCreateView, {
            adapter,
            t: tEn,
            onCreated,
            onCancel,
          }),
        )
        await flushMicrotasks()
      })

      const nameInput = container.querySelector('[data-testid="agent-create-display-name"]')!
      const slugInput = container.querySelector('[data-testid="agent-create-slug"]')!
      const greetingInput = container.querySelector('[data-testid="agent-create-home-greeting"]')!
      const bioInput = container.querySelector('[data-testid="agent-create-bio"]')!
      const modelSelect = container.querySelector('[data-testid="agent-create-primary-model"]')!
      const personaInput = container.querySelector('[data-testid="agent-create-persona-content"]')!
      const submitBtn = container.querySelector('[data-testid="agent-create-submit"]')!

      // Invalid slug surfaces validation error & disables submit
      act(() => {
        changeInputValue(nameInput, 'Kestrel')
        changeInputValue(slugInput, 'bad slug!')
      })
      expect(container.querySelector('[data-testid="agent-create-slug-error"]')).not.toBeNull()
      expect(submitBtn.disabled).toBe(true)

      // Valid slug & optional fields enable submit
      act(() => {
        changeInputValue(slugInput, 'kestrel')
        changeInputValue(greetingInput, 'Ready for fast diagnostics.')
        changeInputValue(bioInput, 'Lightweight CI triage assistant.')
        container.querySelector('[data-testid="agent-create-swatch-teal-mist"]')!.click()
        changeSelectValue(modelSelect, 'openai::gpt-4.1-mini')
        changeInputValue(personaInput, '# Kestrel — SOUL.md\n\n- Keep logs crisp.')
      })
      expect(container.querySelector('[data-testid="agent-create-slug-error"]')).toBeNull()
      expect(
        container.querySelector('[data-testid="agent-create-greeting-counter"]')?.textContent,
      ).toBe('27 / 160')
      expect(submitBtn.disabled).toBe(false)

      await act(async () => {
        submitBtn.click()
        await flushMicrotasks()
      })

      expect(onCreated).toHaveBeenCalledWith('kestrel')
      const created = adapter.state.getSnapshot().profiles.find(p => p.agentId === 'kestrel')
      expect(created?.displayName).toBe('Kestrel')
      expect(created?.homeGreeting).toBe('Ready for fast diagnostics.')
      expect(created?.primaryModel).toEqual({ provider: 'openai', model: 'gpt-4.1-mini' })
    })
  })
})

// ---------------------------------------------------------------------------
// 7. Settings Page Jump -> MemoryDefaultsSection
// ---------------------------------------------------------------------------

describe('MemoryDefaultsSection — Open Memory & Profiles jump button', () => {
  it('renders apsis-settings-open-memory-page button and invokes adapter.openMemoryPage on click', async () => {
    await withMountedDom(async ({ container, root }) => {
      const openMemoryPage = vi.fn()
      const settingsAdapter = makeSettingsAdapter(openMemoryPage)

      await act(async () => {
        root.render(createElement(MemoryDefaultsSection, { adapter: settingsAdapter, t: tEn }))
        await flushMicrotasks()
      })

      const jumpBtn = container.querySelector('[data-testid="apsis-settings-open-memory-page"]')!
      expect(jumpBtn).not.toBeNull()
      expect(jumpBtn.textContent).toBe(tEn('settings.memory.openMemoryPage'))

      act(() => {
        jumpBtn.click()
      })
      expect(openMemoryPage).toHaveBeenCalledTimes(1)
    })
  })
})

// ---------------------------------------------------------------------------
// 8. User Personas ("My Identities") View
// ---------------------------------------------------------------------------

describe('UserPersonasView — CRUD, Default Toggle, Avatar Deferred Error & Delete Confirm', () => {
  it('renders saved personas, sets/clears global default, creates/edits personas, and deletes with confirmation modal', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const onClose = vi.fn()
      const createSpy = vi.spyOn(adapter.profiles, 'createUserPersona')
      const updateSpy = vi.spyOn(adapter.profiles, 'updateUserPersona')
      const deleteSpy = vi.spyOn(adapter.profiles, 'deleteUserPersona')
      const setDefaultSpy = vi.spyOn(adapter.profiles, 'setActiveUserPersona')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'user-personas' },
            onClose,
            t: tEn,
          }),
        )
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="user-personas-view"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="user-personas-status-bar"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-identities-default"]')).toBeNull()
      const architectCard = container.querySelector('[data-testid="user-persona-card-architect"]')!
      expect(architectCard).not.toBeNull()
      expect(architectCard.getAttribute('data-active')).toBe('true')
      expect(architectCard.textContent).toContain(tEn('memoryPage.identities.defaultBadge'))
      expect(architectCard.querySelector(`.${settingsControlsCss.badgeWarm}`)).toBeNull()
      expect(container.querySelector('[data-testid="user-persona-card-night-reader"]')).not.toBeNull()

      // Clear global default right from the active persona card -> sidebar falls back to count pill
      await act(async () => {
        architectCard.querySelector('[data-testid="user-persona-clear-default-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(setDefaultSpy).toHaveBeenCalledWith(null)
      expect(adapter.state.getSnapshot().activeUserPersonaId).toBeNull()
      expect(container.querySelector('[data-testid="user-persona-clear-default-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-identities-count"]')?.textContent).toBe(
        '2',
      )

      // Set night-reader as default -> sidebar and card update
      await act(async () => {
        container.querySelector('[data-testid="user-persona-set-default-night-reader"]')!.click()
        await flushMicrotasks()
      })
      expect(setDefaultSpy).toHaveBeenLastCalledWith('night-reader')
      expect(adapter.state.getSnapshot().activeUserPersonaId).toBe('night-reader')
      expect(
        container.querySelector('[data-testid="memory-nav-user-personas"]')?.textContent,
      ).toContain('Night Reader')

      // Open create form -> validate invalid slug -> create valid persona
      act(() => {
        container.querySelector('[data-testid="user-persona-create-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="user-persona-form"]')).not.toBeNull()

      const nameInput = container.querySelector('[data-testid="user-persona-name-input"]')!
      const slugInput = container.querySelector('[data-testid="user-persona-slug-input"]')!
      const bioInput = container.querySelector('[data-testid="user-persona-bio-input"]')!
      const submitBtn = container.querySelector('[data-testid="user-persona-form-submit"]')!

      expect(submitBtn.disabled).toBe(true)
      act(() => {
        changeInputValue(nameInput, 'Field Reviewer')
        changeInputValue(slugInput, 'invalid slug!')
      })
      expect(container.querySelector('[data-testid="user-persona-slug-error"]')).not.toBeNull()
      expect(submitBtn.disabled).toBe(true)

      act(() => {
        changeInputValue(slugInput, 'field-reviewer')
        changeInputValue(bioInput, 'Focuses on protocol invariants and edge-case tests.')
      })
      expect(container.querySelector('[data-testid="user-persona-slug-error"]')).toBeNull()
      expect(submitBtn.disabled).toBe(false)

      await act(async () => {
        submitBtn.click()
        await flushMicrotasks()
      })
      expect(createSpy).toHaveBeenCalledWith({
        displayName: 'Field Reviewer',
        bio: 'Focuses on protocol invariants and edge-case tests.',
        personaId: 'field-reviewer',
      })
      expect(container.querySelector('[data-testid="user-persona-card-field-reviewer"]')).not.toBeNull()

      // Edit newly created persona
      act(() => {
        container.querySelector('[data-testid="user-persona-edit-field-reviewer"]')!.click()
      })
      const editNameInput = container.querySelector('[data-testid="user-persona-name-input"]')!
      const editBioInput = container.querySelector('[data-testid="user-persona-bio-input"]')!
      act(() => {
        changeInputValue(editNameInput, 'Lead Reviewer')
        changeInputValue(editBioInput, 'Reviews contracts and regression suites.')
      })
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-submit"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith(
        'field-reviewer',
        expect.objectContaining({
          displayName: 'Lead Reviewer',
          bio: 'Reviews contracts and regression suites.',
        }),
      )
      expect(
        container.querySelector('[data-testid="user-persona-card-field-reviewer"]')?.textContent,
      ).toContain('Lead Reviewer')

      // Delete persona -> opens MemoryConfirmModal; Escape closes modal first without closing page
      act(() => {
        container.querySelector('[data-testid="user-persona-delete-field-reviewer"]')!.click()
      })
      expect(container.querySelector('[data-testid="user-persona-delete-modal"]')).not.toBeNull()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="user-persona-delete-modal"]')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      // Re-open delete modal and confirm deletion
      act(() => {
        container.querySelector('[data-testid="user-persona-delete-field-reviewer"]')!.click()
      })
      const deleteModal = container.querySelector('[data-testid="user-persona-delete-modal"]')!
      const confirmDeleteBtn = deleteModal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.identities.delete'))!
      await act(async () => {
        confirmDeleteBtn.click()
        await flushMicrotasks()
      })
      expect(deleteSpy).toHaveBeenCalledWith('field-reviewer')
      expect(container.querySelector('[data-testid="user-persona-card-field-reviewer"]')).toBeNull()
    })
  })

  it('surfaces avatarDeferredError cleanly when persona creation succeeds but uploadUserAvatar fails', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      vi.spyOn(adapter.profiles, 'uploadUserAvatar').mockRejectedValueOnce(
        new Error('Disk quota exceeded'),
      )

      // Provide lightweight raster decode + canvas stubs for prepareAvatarUploadPayload in pure-Node DOM
      const g = globalThis as Record<string, unknown>
      const prevCreateImageBitmap = g.createImageBitmap
      const origCreateElement = doc.createElement.bind(doc)
      const tinyPngB64 = Buffer.from(new Uint8Array(64).fill(7)).toString('base64')
      g.createImageBitmap = async () => ({ width: 512, height: 512, close: vi.fn() })
      doc.createElement = ((tag: string) => {
        if (tag.toLowerCase() === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
            toDataURL: () => `data:image/png;base64,${tinyPngB64}`,
          } as unknown as ReturnType<typeof origCreateElement>
        }
        return origCreateElement(tag)
      }) as typeof doc.createElement

      try {
        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'user-personas' },
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        act(() => {
          container.querySelector('[data-testid="user-persona-create-btn"]')!.click()
        })
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="user-persona-name-input"]')!,
            'Photo Persona',
          )
        })

        const fileInput = container.querySelector('[data-testid="user-persona-avatar-input"]')!
        const fakeFile = Object.assign(new Blob([new Uint8Array(128)], { type: 'image/png' }), {
          name: 'portrait.png',
        })
        fileInput.files = [fakeFile]
        await act(async () => {
          fileInput.dispatchEvent({
            type: 'change',
            bubbles: true,
            cancelable: true,
            defaultPrevented: false,
            propagationStopped: false,
            target: fileInput,
            currentTarget: fileInput,
            relatedTarget: null,
            key: '',
            code: '',
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
            metaKey: false,
            preventDefault() {},
            stopPropagation() {},
          })
          await flushMicrotasks(12)
        })

        await act(async () => {
          container.querySelector('[data-testid="user-persona-form-submit"]')!.click()
          await flushMicrotasks(12)
        })

        // Persona was created AND deferred avatar warning is surfaced without losing the persona
        expect(
          adapter.state.getSnapshot().userPersonas.some(p => p.personaId === 'photo-persona'),
        ).toBe(true)
        const warningBanner = container.querySelector(
          '[data-testid="user-persona-avatar-deferred-error"]',
        )
        expect(warningBanner).not.toBeNull()
        expect(warningBanner?.textContent).toContain(tEn('memoryPage.identities.avatarDeferredError'))
      } finally {
        g.createImageBitmap = prevCreateImageBitmap
        doc.createElement = origCreateElement
      }
    })
  })

  it('[P2-04] sends dirty-diff patches in edit mode so untouched fields are never clobbered', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const updateSpy = vi.spyOn(adapter.profiles, 'updateUserPersona')
      const uploadSpy = vi.spyOn(adapter.profiles, 'uploadUserAvatar')

      const g = globalThis as Record<string, unknown>
      const prevCreateImageBitmap = g.createImageBitmap
      const origCreateElement = doc.createElement.bind(doc)
      const tinyPngB64 = Buffer.from(new Uint8Array(64).fill(9)).toString('base64')
      g.createImageBitmap = async () => ({ width: 256, height: 256, close: vi.fn() })
      doc.createElement = ((tag: string) => {
        if (tag.toLowerCase() === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
            toDataURL: () => `data:image/png;base64,${tinyPngB64}`,
          } as unknown as ReturnType<typeof origCreateElement>
        }
        return origCreateElement(tag)
      }) as typeof doc.createElement

      try {
        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'user-personas' },
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        // 1. Change ONLY displayName on 'architect' -> patch omits bio and avatar
        act(() => {
          container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
        })
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="user-persona-name-input"]')!,
            'Principal Architect',
          )
        })
        await act(async () => {
          container.querySelector('[data-testid="user-persona-form-submit"]')!.click()
          await flushMicrotasks()
        })

        expect(updateSpy).toHaveBeenCalledTimes(1)
        const nameOnlyPatch = updateSpy.mock.calls[0]?.[1]
        expect(updateSpy.mock.calls[0]?.[0]).toBe('architect')
        expect(nameOnlyPatch).toEqual({ displayName: 'Principal Architect' })
        expect(nameOnlyPatch && 'bio' in nameOnlyPatch).toBe(false)
        expect(nameOnlyPatch && 'avatar' in nameOnlyPatch).toBe(false)

        // 2. Upload ONLY a new avatar on 'night-reader' without editing name/bio -> skips updateUserPersona
        act(() => {
          container.querySelector('[data-testid="user-persona-edit-night-reader"]')!.click()
        })
        const fileInput = container.querySelector('[data-testid="user-persona-avatar-input"]')!
        const fakeFile = Object.assign(new Blob([new Uint8Array(96)], { type: 'image/png' }), {
          name: 'avatar-only.png',
        })
        fileInput.files = [fakeFile]
        await act(async () => {
          fileInput.dispatchEvent({
            type: 'change',
            bubbles: true,
            cancelable: true,
            defaultPrevented: false,
            propagationStopped: false,
            target: fileInput,
            currentTarget: fileInput,
            relatedTarget: null,
            key: '',
            code: '',
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
            metaKey: false,
            preventDefault() {},
            stopPropagation() {},
          })
          await flushMicrotasks(12)
        })
        await act(async () => {
          container.querySelector('[data-testid="user-persona-form-submit"]')!.click()
          await flushMicrotasks(12)
        })

        expect(updateSpy).toHaveBeenCalledTimes(1)
        expect(uploadSpy).toHaveBeenCalledTimes(1)
        expect(uploadSpy).toHaveBeenCalledWith(
          expect.objectContaining({ personaId: 'night-reader' }),
        )
      } finally {
        g.createImageBitmap = prevCreateImageBitmap
        doc.createElement = origCreateElement
      }
    })
  })

  it('[P2-05] generation-fences slow avatar decode and late save callbacks across persona switches', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const uploadSpy = vi.spyOn(adapter.profiles, 'uploadUserAvatar')

      const g = globalThis as Record<string, unknown>
      const prevCreateImageBitmap = g.createImageBitmap
      const origCreateElement = doc.createElement.bind(doc)
      const personaAPngB64 = Buffer.from(new Uint8Array(64).fill(5)).toString('base64')
      let resolveBitmap!: (bitmap: { width: number; height: number; close: () => void }) => void
      g.createImageBitmap = () =>
        new Promise<{ width: number; height: number; close: () => void }>(resolve => {
          resolveBitmap = resolve
        })
      doc.createElement = ((tag: string) => {
        if (tag.toLowerCase() === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
            toDataURL: () => `data:image/png;base64,${personaAPngB64}`,
          } as unknown as ReturnType<typeof origCreateElement>
        }
        return origCreateElement(tag)
      }) as typeof doc.createElement

      try {
        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'user-personas' },
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        // 1. Start slow avatar decode on Persona A ('architect'), then immediately switch to Persona B ('night-reader')
        act(() => {
          container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
        })
        const fileInputA = container.querySelector('[data-testid="user-persona-avatar-input"]')!
        fileInputA.files = [
          Object.assign(new Blob([new Uint8Array(128)], { type: 'image/png' }), {
            name: 'persona-a.png',
          }),
        ]
        await act(async () => {
          fileInputA.dispatchEvent({
            type: 'change',
            bubbles: true,
            cancelable: true,
            defaultPrevented: false,
            propagationStopped: false,
            target: fileInputA,
            currentTarget: fileInputA,
            relatedTarget: null,
            key: '',
            code: '',
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
            metaKey: false,
            preventDefault() {},
            stopPropagation() {},
          })
          await flushMicrotasks(6)
        })
        expect(typeof resolveBitmap).toBe('function')
        expect(container.querySelector('[data-testid="user-persona-avatar-upload"]')!.disabled).toBe(
          true,
        )

        // Switch to Persona B before Persona A's decode finishes
        act(() => {
          container.querySelector('[data-testid="user-persona-edit-night-reader"]')!.click()
        })
        expect(container.querySelector('[data-testid="user-persona-name-input"]')!.value).toBe(
          'Night Reader',
        )
        expect(container.querySelector('[data-testid="user-persona-avatar-upload"]')!.disabled).toBe(
          false,
        )

        // Resolve Persona A's stale decode -> MUST NOT leak into Persona B's draft
        await act(async () => {
          resolveBitmap({ width: 512, height: 512, close: vi.fn() })
          await flushMicrotasks(12)
        })
        expect(container.querySelector('[data-testid="user-persona-name-input"]')!.value).toBe(
          'Night Reader',
        )
        expect(container.querySelector('[data-testid="user-persona-avatar-clear"]')).toBeNull()

        // Saving Persona B after editing bio MUST NOT upload Persona A's stale decoded avatar
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="user-persona-bio-input"]')!,
            'Updated B bio only.',
          )
        })
        await act(async () => {
          container.querySelector('[data-testid="user-persona-form-submit"]')!.click()
          await flushMicrotasks()
        })
        expect(uploadSpy).not.toHaveBeenCalled()

        // 2. Start slow save on Persona A ('architect'), switch to Persona B ('night-reader') mid-flight
        const origUpdate = adapter.profiles.updateUserPersona.bind(adapter.profiles)
        let resolveSlowSave!: (record: Awaited<ReturnType<typeof origUpdate>>) => void
        vi.spyOn(adapter.profiles, 'updateUserPersona').mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSlowSave = resolve
            }),
        )

        act(() => {
          container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
        })
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="user-persona-name-input"]')!,
            'Architect In-Flight',
          )
        })
        act(() => {
          container.querySelector('[data-testid="user-persona-form-submit"]')!.click()
        })

        // Switch to Persona B before Persona A's save resolves
        act(() => {
          container.querySelector('[data-testid="user-persona-edit-night-reader"]')!.click()
        })
        expect(container.querySelector('[data-testid="user-persona-name-input"]')!.value).toBe(
          'Night Reader',
        )
        expect(container.querySelector('[data-testid="user-persona-form-submit"]')!.disabled).toBe(
          false,
        )

        // Resolve Persona A's late save -> MUST NOT close or clobber Persona B's open edit form
        await act(async () => {
          resolveSlowSave({
            personaId: 'architect',
            displayName: 'Architect In-Flight',
            bio: 'Systems design',
          })
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="user-persona-form"]')).not.toBeNull()
        expect(container.querySelector('[data-testid="user-persona-name-input"]')!.value).toBe(
          'Night Reader',
        )
      } finally {
        g.createImageBitmap = prevCreateImageBitmap
        doc.createElement = origCreateElement
      }
    })
  })
})

// ---------------------------------------------------------------------------
// 9. SharedMaintenanceView — Card Order & Memory Bundle Export/Import
// ---------------------------------------------------------------------------

describe('SharedMaintenanceView — Master Switch Card & Memory Bundle Export/Import UI', () => {
  it('enforces card order, desktop pickDirectory, export/merge/replace confirm modal, ambiguous availableSlugs recovery, and disabled guard', async () => {
    const g = globalThis as Record<string, unknown>
    const prevDesktop = g.apsisDesktop

    try {
      // 1. Browser mode (no apsisDesktop.pickDirectory): Browse buttons hidden
      delete g.apsisDesktop
      await withMountedDom(async ({ container, root }) => {
        const adapter = makeMemoryAdapter({ initialLocale: 'en' })
        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'shared' },
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        // Exact card order in SharedMaintenanceView
        const cardOrder = container
          .querySelectorAll('[data-testid="shared-maintenance-view"] section')
          .map(sec => sec.getAttribute('data-testid'))
        expect(cardOrder).toEqual([
          'shared-master-switch-card',
          'shared-facts-card',
          'shared-bundle-card',
          'shared-conflicts-card',
          'shared-tombstones-card',
          'shared-storage-card',
        ])

        expect(container.querySelector('[data-testid="memory-bundle-export-browse"]')).toBeNull()
        expect(container.querySelector('[data-testid="memory-bundle-import-browse"]')).toBeNull()
        expect(container.querySelector('[data-testid="shared-bundle-card"]')?.textContent).toContain(
          tEn('memoryPage.bundle.browseHint'),
        )
      })

      // 2. Desktop mode (apsisDesktop.pickDirectory present): full export, merge, replace confirm, ambiguous recovery, disabled guard
      const pickDirectory = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, canceled: false, path: 'D:\\backups\\nova-export' })
        .mockResolvedValueOnce({ ok: true, canceled: false, path: 'D:\\backups\\nova-export' })
      g.apsisDesktop = {
        platform: 'win32',
        getGlobalHotkey: vi.fn(),
        setGlobalHotkey: vi.fn(),
        resetGlobalHotkey: vi.fn(),
        pickDirectory,
      }

      await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
        const adapter = makeMemoryAdapter({ initialLocale: 'en' })
        const exportSpy = vi.spyOn(adapter.memory, 'exportBundle')
        const importSpy = vi.spyOn(adapter.memory, 'importBundle')

        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'shared' },
              t: tEn,
            }),
          )
          await flushMicrotasks()
        })

        // Export flow with desktop Browse… + overwrite
        const exportBrowseBtn = container.querySelector('[data-testid="memory-bundle-export-browse"]')!
        expect(exportBrowseBtn).not.toBeNull()
        await act(async () => {
          exportBrowseBtn.click()
          await flushMicrotasks()
        })
        expect(pickDirectory).toHaveBeenCalledTimes(1)
        expect(container.querySelector('[data-testid="memory-bundle-export-dir"]')!.value).toBe(
          'D:\\backups\\nova-export',
        )

        act(() => {
          changeSelectValue(
            container.querySelector('[data-testid="memory-bundle-export-agent"]')!,
            'nova',
          )
          container.querySelector('[data-testid="memory-bundle-export-overwrite"]')!.click()
        })
        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-export-btn"]')!.click()
          await flushMicrotasks()
        })
        expect(exportSpy).toHaveBeenCalledWith({
          agentId: 'nova',
          destinationDir: 'D:\\backups\\nova-export',
          overwrite: true,
        })
        expect(
          container.querySelector('[data-testid="memory-bundle-export-result"]')?.textContent,
        ).toContain('D:\\backups\\nova-export')

        // Import merge flow with desktop Browse… + includeShared
        const importBrowseBtn = container.querySelector('[data-testid="memory-bundle-import-browse"]')!
        await act(async () => {
          importBrowseBtn.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="memory-bundle-import-dir"]')!.value).toBe(
          'D:\\backups\\nova-export',
        )

        act(() => {
          container.querySelector('[data-testid="memory-bundle-import-include-shared"]')!.click()
        })
        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="memory-bundle-replace-modal"]')).toBeNull()
        expect(importSpy).toHaveBeenLastCalledWith({
          agentId: 'default',
          sourceBundleDir: 'D:\\backups\\nova-export',
          mode: 'merge',
          includeShared: true,
        })

        // Import replace mode -> opens danger MemoryConfirmModal -> confirm runs replace & shows snapshotDir
        const replaceRadio = container
          .querySelector('[data-testid="memory-bundle-import-mode"]')!
          .querySelector('[data-segment-value="replace"]')!
        act(() => {
          replaceRadio.click()
        })
        act(() => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
        })
        const replaceModal = container.querySelector('[data-testid="memory-bundle-replace-modal"]')!
        expect(replaceModal).not.toBeNull()
        expect(replaceModal.textContent).toContain('.snapshots/pre-import-*')

        const confirmReplaceBtn = replaceModal
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.bundle.replaceConfirmAction'))!
        await act(async () => {
          confirmReplaceBtn.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="memory-bundle-replace-modal"]')).toBeNull()
        expect(importSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            agentId: 'default',
            mode: 'replace',
          }),
        )
        expect(
          container.querySelector('[data-testid="memory-bundle-import-result"]')?.textContent,
        ).toContain('.snapshots/pre-import-')

        // Ambiguous bundle recovery -> switches sourceAgentId control into <select> populated with availableSlugs
        const mergeRadio = container
          .querySelector('[data-testid="memory-bundle-import-mode"]')!
          .querySelector('[data-segment-value="merge"]')!
        act(() => {
          mergeRadio.click()
          changeInputValue(
            container.querySelector('[data-testid="memory-bundle-import-dir"]')!,
            'D:\\backups\\ambiguous-multi-bundle',
          )
        })
        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
          await flushMicrotasks()
        })
        expect(
          container.querySelector('[data-testid="memory-bundle-import-result"]')?.textContent,
        ).toContain(tEn('memoryPage.bundle.ambiguousHint'))

        const sourceAgentControl = container.querySelector(
          '[data-testid="memory-bundle-import-source-agent"]',
        )!
        expect(sourceAgentControl.tagName).toBe('SELECT')
        expect(sourceAgentControl.options.map(opt => opt.value)).toEqual(['nova', 'atlas'])

        act(() => {
          changeSelectValue(sourceAgentControl, 'atlas')
        })
        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
          await flushMicrotasks()
        })
        expect(importSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            sourceBundleDir: 'D:\\backups\\ambiguous-multi-bundle',
            sourceAgentId: 'atlas',
            mode: 'merge',
          }),
        )
        expect(
          container.querySelector('[data-testid="memory-bundle-import-result"]')?.textContent,
        ).toContain('Imported')

        // Disable memory master switch -> Import controls disabled with calm disabledNotice, Export still enabled
        await act(async () => {
          container.querySelector('[data-testid="memory-page-master-switch"]')!.click()
          await flushMicrotasks()
        })
        expect(
          container.querySelector('[data-testid="memory-bundle-import-disabled"]')?.textContent,
        ).toContain(tEn('memoryPage.bundle.disabledNotice'))
        expect(container.querySelector('[data-testid="memory-bundle-import-btn"]')!.disabled).toBe(
          true,
        )
        expect(container.querySelector('[data-testid="memory-bundle-export-btn"]')!.disabled).toBe(
          false,
        )
      })
    } finally {
      if (prevDesktop === undefined) {
        delete g.apsisDesktop
      } else {
        g.apsisDesktop = prevDesktop
      }
    }
  })

  it('[P2-06 & V1] clears importSourceAgentId on manual or picked directory changes and deduplicates Card 1 master switch title', async () => {
    const g = globalThis as Record<string, unknown>
    const prevDesktop = g.apsisDesktop

    try {
      const pickDirectory = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, canceled: false, path: 'D:\\backups\\picked-clean-bundle' })
      g.apsisDesktop = {
        platform: 'win32',
        getGlobalHotkey: vi.fn(),
        setGlobalHotkey: vi.fn(),
        resetGlobalHotkey: vi.fn(),
        pickDirectory,
      }

      await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
        const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
        const importSpy = vi.spyOn(adapter.memory, 'importBundle')

        await act(async () => {
          root.render(
            createElement(ApsisMemoryPage, {
              adapter,
              initialSelection: { kind: 'shared' },
              t: tZh,
            }),
          )
          await flushMicrotasks()
        })

        // V1: Card 1 header title and inner SettingsRow label must NOT duplicate "长期记忆总开关"
        const masterCard = container.querySelector('[data-testid="shared-master-switch-card"]')!
        const cardTitle = masterCard.querySelector('h3')?.textContent
        expect(cardTitle).toBe(tZh('memoryPage.shared.masterSwitchTitle'))
        const switchEl = masterCard.querySelector('[data-testid="memory-page-master-switch"]')!
        expect(switchEl.getAttribute('aria-label')).toBe(tZh('settings.memory.core.enabled'))
        expect(switchEl.getAttribute('aria-label')).not.toBe(cardTitle)
        expect(masterCard.textContent).toContain(tZh('settings.memory.core.enabled'))

        // 1. Trigger ambiguous bundle so sourceAgentId becomes 'atlas'
        const importDirInput = container.querySelector('[data-testid="memory-bundle-import-dir"]')!
        act(() => {
          changeInputValue(importDirInput, 'D:\\backups\\ambiguous-multi-bundle')
        })
        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
          await flushMicrotasks()
        })
        const sourceSelect = container.querySelector(
          '[data-testid="memory-bundle-import-source-agent"]',
        )!
        expect(sourceSelect.tagName).toBe('SELECT')
        act(() => {
          changeSelectValue(sourceSelect, 'atlas')
        })
        expect(sourceSelect.value).toBe('atlas')

        // 2. Manual directory change MUST clear both ambiguousSlugs AND importSourceAgentId
        act(() => {
          changeInputValue(importDirInput, 'D:\\backups\\single-clean-bundle')
        })
        const sourceAfterManual = container.querySelector(
          '[data-testid="memory-bundle-import-source-agent"]',
        )!
        expect(sourceAfterManual.tagName).toBe('INPUT')
        expect(sourceAfterManual.value).toBe('')

        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
          await flushMicrotasks()
        })
        const payloadAfterManual = importSpy.mock.calls[importSpy.mock.calls.length - 1]?.[0]
        expect(payloadAfterManual).toEqual(
          expect.objectContaining({ sourceBundleDir: 'D:\\backups\\single-clean-bundle' }),
        )
        expect(payloadAfterManual && 'sourceAgentId' in payloadAfterManual).toBe(false)

        // 3. Desktop pickDirectory MUST ALSO clear stale importSourceAgentId
        act(() => {
          changeInputValue(sourceAfterManual, 'stale-partner-slug')
        })
        expect(sourceAfterManual.value).toBe('stale-partner-slug')

        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-browse"]')!.click()
          await flushMicrotasks()
        })
        expect(importDirInput.value).toBe('D:\\backups\\picked-clean-bundle')
        expect(
          container.querySelector('[data-testid="memory-bundle-import-source-agent"]')!.value,
        ).toBe('')

        await act(async () => {
          container.querySelector('[data-testid="memory-bundle-import-btn"]')!.click()
          await flushMicrotasks()
        })
        const payloadAfterPick = importSpy.mock.calls[importSpy.mock.calls.length - 1]?.[0]
        expect(payloadAfterPick).toEqual(
          expect.objectContaining({ sourceBundleDir: 'D:\\backups\\picked-clean-bundle' }),
        )
        expect(payloadAfterPick && 'sourceAgentId' in payloadAfterPick).toBe(false)
      })
    } finally {
      if (prevDesktop === undefined) {
        delete g.apsisDesktop
      } else {
        g.apsisDesktop = prevDesktop
      }
    }
  })
})

// ---------------------------------------------------------------------------
// 10. Clair Phase 4 Aesthetic Audit Invariants
// ---------------------------------------------------------------------------

describe('Partners & Memory — Clair Phase 4 Aesthetic Audit Invariants', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const memoryComponentsDir = resolve(
    __dirname,
    '..',
    'src',
    'client',
    'memory-page',
    'components',
  )

  it('removes duplicated slug/default badges, avatar engineering hint, duplicated homeGreeting copy, and non-diagnostic Refresh buttons', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // 1. Partner Profile (active partner): no duplicate slug or active badge in card, no avatarHint, no Refresh button
      const profileTab = container.querySelector('[data-testid="agent-profile-tab"]')!
      expect(profileTab.querySelector('[data-testid="agent-profile-slug"]')).toBeNull()
      expect(profileTab.querySelector('[data-testid="agent-profile-active-badge"]')).toBeNull()
      expect(profileTab.querySelector('[data-testid="agent-profile-set-active"]')).toBeNull()
      expect(profileTab.textContent).not.toContain(tZh('agentProfile.field.avatarHint'))
      expect(profileTab.textContent).not.toContain(tZh('agentProfile.field.homeGreetingPlaceholder'))
      expect(
        profileTab.querySelectorAll('button').some(b => b.textContent === tZh('memoryPage.common.refresh')),
      ).toBe(false)
      expect(profileTab.querySelector(`.${settingsControlsCss.badgeWarm}`)).toBeNull()

      // Unified 1-char uppercase avatar glyph across nav, header, and 64px profile preview
      expect(
        container.querySelector('[data-testid="agent-profile-avatar-preview"]')?.textContent,
      ).toBe('D')
      expect(
        container.querySelector('[data-testid="memory-nav-agent-default"] span')?.textContent,
      ).toBe('D')

      // Switch to non-active partner (nova): set-active button IS shown; single-char glyph is 'N'
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="agent-profile-set-active"]')).not.toBeNull()
      expect(
        container.querySelector('[data-testid="agent-profile-avatar-preview"]')?.textContent,
      ).toBe('N')

      // 2. Memories tab: no Refresh button, invalidated badge uses neutral tone, editing row sets data-editing="true"
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-default"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      const memoriesTab = container.querySelector('[data-testid="memory-browser-tab"]')!
      expect(
        memoriesTab.querySelectorAll('button').some(b => b.textContent === tZh('memoryPage.common.refresh')),
      ).toBe(false)
      await act(async () => {
        container.querySelector('[data-testid="memory-filter-invalidated"]')!.click()
        await flushMicrotasks()
      })
      expect(memoriesTab.querySelector(`.${settingsControlsCss.badgeWarn}`)).toBeNull()

      const firstItem = container.querySelector('[data-testid="memory-item-m_def0010a1b"]')!
      expect(firstItem.getAttribute('data-editing')).toBeNull()
      const editBtn = firstItem
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.memories.action.edit'))!
      act(() => {
        editBtn.click()
      })
      expect(
        container.querySelector('[data-testid="memory-item-m_def0010a1b"]')?.getAttribute('data-editing'),
      ).toBe('true')

      // 3. Growth tab: no Refresh button, no warm/amber badges
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-growth"]')!.click()
        await flushMicrotasks()
      })
      const growthTab = container.querySelector('[data-testid="growth-proposals-tab"]')!
      expect(
        growthTab.querySelectorAll('button').some(b => b.textContent === tZh('memoryPage.common.refresh')),
      ).toBe(false)
      expect(growthTab.querySelector(`.${settingsControlsCss.badgeWarm}`)).toBeNull()
      expect(growthTab.querySelector(`.${settingsControlsCss.badgeWarn}`)).toBeNull()

      // 4. Dreaming & Diagnostics tab: keeps manual Refresh button inside diagnostics
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-dreaming"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="traces-refresh-btn"]')).not.toBeNull()

      // 5. Shared & Maintenance: no Refresh buttons in header or tombstones toolbar
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })
      const sharedView = container.querySelector('[data-testid="shared-maintenance-view"]')!
      expect(
        sharedView.querySelectorAll('button').some(b => b.textContent === tZh('memoryPage.common.refresh')),
      ).toBe(false)

      // 6. Agent Create View: calm default #88C0D0, no avatarHint, no duplicated homeGreeting copy
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-create-agent"]')!.click()
        await flushMicrotasks()
      })
      const createView = container.querySelector('[data-testid="agent-create-view"]')!
      expect(
        createView.querySelector('[data-testid="agent-create-accent-input"]')?.value,
      ).toBe('#88C0D0')
      expect(
        createView.querySelector('[data-testid="agent-create-swatch-nord-ice"]')?.getAttribute('aria-checked'),
      ).toBe('true')
      expect(createView.textContent).not.toContain(tZh('agentProfile.field.avatarHint'))
      expect(createView.textContent).not.toContain(tZh('agentProfile.field.homeGreetingPlaceholder'))

      // 7. User Personas View: single-char initials, no top banner, no avatarHint when form opens
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-user-personas"]')!.click()
        await flushMicrotasks()
      })
      const personasView = container.querySelector('[data-testid="user-personas-view"]')!
      expect(
        personasView.querySelector('[data-testid="user-persona-card-architect"] span')?.textContent,
      ).toBe('A')
      act(() => {
        personasView.querySelector('[data-testid="user-persona-create-btn"]')!.click()
      })
      expect(personasView.textContent).not.toContain(tZh('agentProfile.field.avatarHint'))
    })
  })

  it('uses neutral badges for running dreaming status and hover/focus reveal CSS for memory row actions', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ scenario: 'dreaming', initialLocale: 'zh' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'dreaming' },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      const dreamingTab = container.querySelector('[data-testid="dreaming-import-tab"]')!
      expect(dreamingTab.querySelector(`.${settingsControlsCss.badgeWarn}`)).toBeNull()
      expect(dreamingTab.querySelector(`.${settingsControlsCss.badgeWarm}`)).toBeNull()
    })

    const browserCss = readFileSync(resolve(memoryComponentsDir, 'MemoryBrowserTab.module.css'), 'utf8')
    expect(browserCss).toMatch(/\.itemActions\s*\{[^}]*opacity:\s*0;/s)
    expect(browserCss).toContain('.itemRow:hover .itemActions')
    expect(browserCss).toContain('.itemRow:focus-within .itemActions')
    expect(browserCss).toContain('.itemRowEditing .itemActions')
    expect(browserCss).toContain('@media (hover: none)')
  })
})
