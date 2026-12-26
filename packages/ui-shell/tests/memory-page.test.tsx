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
  type ApsisMemoryPageAdapter,
  type MemoryPageDeepLinkEnvelope,
  type MockMemoryPageAdapterOptions,
} from '../src/client/memory-page/index.js'
import { createMockMemoryPageAdapter } from '../src/client/memory-page/mock-adapters.js'
import type { ApsisSettingsAdapter } from '../src/client/settings/index.js'
import { createMockSettingsAdapter } from '../src/client/settings/mock-adapters.js'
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

  function blurElement(el: FakeElement): void {
    el.dispatchEvent(createFakeEvent('focusout', { bubbles: true, cancelable: false }))
    el.dispatchEvent(createFakeEvent('blur', { bubbles: false, cancelable: false }))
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
    blurElement,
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

      // Default tab is 'profile' and M5 streamlined tab bar order is profile -> memories
      const tabIds = container
        .querySelectorAll('[role="tab"]')
        .map(tab => tab.getAttribute('data-testid'))
      expect(tabIds).toEqual(['memory-tab-profile', 'memory-tab-memories'])
      expect(container.querySelector('[data-testid="memory-tab-settings"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()

      // Pending agent_to_user growth suggestion badges on left roster (user_to_agent removed in M4)
      expect(
        container.querySelector('[data-testid="memory-nav-pending-default"]')?.textContent,
      ).toBe('1')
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

      // Switch to pure Shared Memory view
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="shared-maintenance-view"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="shared-facts-card"]')).not.toBeNull()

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

  it('disables memory writes when global memory toggle is OFF and re-enables cleanly from the paused banner', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en', scenario: 'disabled' })

      await act(async () => {
        root.render(createElement(ApsisMemoryPage, { adapter, t: tEn }))
        await flushMicrotasks()
      })

      expect(adapter.state.getSnapshot().memoryEnabled).toBe(false)
      expect(
        container
          .querySelector('[data-apsis-memory-page="true"]')
          ?.getAttribute('data-apsis-memory-enabled'),
      ).toBe('false')
      const pausedBanner = container.querySelector('[data-testid="memory-page-disabled-banner"]')
      expect(pausedBanner).not.toBeNull()
      expect(pausedBanner?.textContent).toContain(tEn('memoryPage.disabledBanner.title'))
      expect(pausedBanner?.textContent).toContain(tEn('memoryPage.disabledBanner.desc'))
      expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).not.toBeNull()

      // Memory tab -> Add memory disabled while OFF
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-add-toggle-btn"]')!.disabled).toBe(true)

      // Click Re-enable inside the paused banner -> restores writes
      await act(async () => {
        container.querySelector('[data-testid="memory-page-reenable-btn"]')!.click()
        await flushMicrotasks()
      })

      expect(adapter.state.getSnapshot().memoryEnabled).toBe(true)
      expect(container.querySelector('[data-testid="memory-page-disabled-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-add-toggle-btn"]')!.disabled).toBe(false)
    })
  })

  it('reacts to deepLink observable across profile, settings, memories, legacy growth/dreaming aliases, solo, user-personas, and shared targets', async () => {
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

      // 1. Legacy deep-link to Nova -> Growth resolves cleanly to Profile tab (where lightweight suggestions live)
      await act(async () => {
        deepLink.push({ target: { agentId: 'nova', kind: 'growth' }, seq: 1 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Nova',
      )
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-growth-suggestions"]')).not.toBeNull()

      // 2. Legacy deep-link to Default -> Dreaming resolves cleanly to Memories tab
      await act(async () => {
        deepLink.push({ target: { agentId: 'default', kind: 'dreaming' }, seq: 2 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-browser-tab"]')).not.toBeNull()

      // 3. Legacy deep-link to Atlas -> Settings tab resolves cleanly to Profile tab (M5)
      await act(async () => {
        deepLink.push({ target: { agentId: 'atlas', tab: 'settings' }, seq: 3 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Atlas',
      )
      expect(container.querySelector('[data-testid="agent-profile-tab"]')).not.toBeNull()

      // 4. Deep-link to Default -> Home 'solo' -> Memories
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

      // 6. Deep-link to Shared Memory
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
          expect(container.querySelector('[data-testid="agent-profile-growth-suggestions"]')).toBeNull()
          await act(async () => {
            container.querySelector('[data-testid="memory-tab-memories"]')!.click()
            await flushMicrotasks()
          })
          expect(container.querySelector('[data-testid="memory-items-empty"]')).not.toBeNull()
        }
        if (scenario === 'disabled') {
          expect(container.querySelector('[data-testid="memory-page-reenable-btn"]')).not.toBeNull()
        }
      })
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Memory Browser Tab
// ---------------------------------------------------------------------------

describe('MemoryBrowserTab — Browse, Filter, Search, CRUD, CAS Conflict, Forget & File Inspector', () => {
  it('browses and edits journal paragraphs, rejects stale CAS and confirms deletion inline without atomic actions', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const forget = vi.spyOn(adapter.memory, 'forgetItem')
      const remove = vi.spyOn(adapter.memory, 'deleteJournalEntry')
      const update = vi.spyOn(adapter.memory, 'updateJournalEntry')
      const button = (text: string) => container.querySelectorAll('button').find(b => b.textContent === text)!
      const click = async (text: string) => act(async () => {
        button(text).click()
        await flushMicrotasks()
      })
      await act(async () => {
        root.render(createElement(ApsisMemoryPage, {
          adapter, initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' }, t: tZh,
        }))
        await flushMicrotasks()
      })
      expect(container.textContent).not.toContain('最后一点天光')
      await click('日记')
      expect(container.textContent).toContain('2026-12-01')
      expect(container.textContent).toContain('对话整理')
      expect(container.textContent).toContain('独处漫游')
      expect(container.textContent).toContain('雨后的照片。\n水面上')
      expect(container.querySelector('[data-testid="memory-filter-invalidated"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-item-m_def0010a1b"]')).toBeNull()

      const { entries } = await adapter.memory.listJournalEntries({ agentId: 'default' })
      const first = entries[0]!
      const sibling = entries[1]!
      await click('编辑')
      act(() => changeInputValue(container.querySelector('textarea')!, '我的草稿'))
      // A same-day edit arrives via the observable while the editor is open.
      await act(async () => {
        await adapter.memory.updateJournalEntry({
          agentId: 'default', entryId: sibling.entryId, expectedText: sibling.text,
          expectedFileSha256: sibling.fileSha256, text: '窗边的雨声',
        })
      })
      await click('保存')
      expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
        entryId: first.entryId, expectedText: first.text, expectedFileSha256: first.fileSha256,
      }))
      expect(container.textContent).toContain('这条日记已在别处更新，请刷新后再试')
      await click('刷新')
      expect(container.textContent).toContain('窗边的雨声')
      await click('编辑')
      act(() => changeInputValue(container.querySelector('textarea')!, '晨光\n落在水上'))
      await click('保存')
      expect(container.textContent).toContain('已更新日记')
      expect(container.textContent).toContain('晨光\n落在水上')
      await click('删除')
      expect(remove).not.toHaveBeenCalled()
      await click('取消')
      expect(remove).not.toHaveBeenCalled()
      await click('删除')
      await click('确认删除')
      expect(container.textContent).toContain('已删除这条日记')
      expect(container.textContent).not.toContain('落在水上')
      expect(container.textContent).toContain('窗边的雨声')
      await click('删除')
      await click('确认删除')
      expect(container.textContent).toContain(tZh('memoryPage.journal.empty'))
      expect(remove).toHaveBeenCalledTimes(2)
      expect(forget).not.toHaveBeenCalled()
    })
  })

  it('keeps Journal accessible without facts, and routes journal search hits to journal controls', async () => {
    for (const scenario of ['empty', 'default'] as const) {
      await withMountedDom(async ({ container, root, changeInputValue }) => {
        const adapter = makeMemoryAdapter({ scenario, initialLocale: 'en' })
        await act(async () => {
          root.render(createElement(ApsisMemoryPage, {
            adapter, initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' }, t: tEn,
          }))
          await flushMicrotasks()
        })
        if (scenario === 'empty') {
          await act(async () => {
            container.querySelectorAll('button[role="radio"]').find(b => b.textContent === 'Journal')!.click()
            await flushMicrotasks()
          })
          expect(container.textContent).toContain(tEn('memoryPage.journal.empty'))
        } else {
          act(() => changeInputValue(container.querySelector('[data-testid="memory-search-input"]')!, '雨后的照片'))
          await act(async () => {
            container.querySelector('[data-testid="memory-search-submit"]')!.click()
            await flushMicrotasks()
          })
          const results = container.querySelector('[data-testid="memory-items-card"]')!
          expect(results.textContent).toContain('Journal')
          expect(results.textContent).toContain('Delete')
          expect(results.textContent).not.toContain('Forget')
          expect(results.textContent).not.toContain('Solo exploration')
        }
      })
    }
  })

  it('clears an open journal confirmation when switching partners and loads the next partner immediately', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const button = (text: string) => container.querySelectorAll('button').find(b => b.textContent === text)!
      await act(async () => {
        root.render(createElement(ApsisMemoryPage, {
          adapter, initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' }, t: tZh,
        }))
        await flushMicrotasks()
      })
      await act(async () => {
        button('日记').click()
        await flushMicrotasks()
      })
      await act(async () => {
        button('删除').click()
        await flushMicrotasks()
      })
      expect(container.textContent).toContain('确认删除')
      // Switch partner without unsaved draft -> must clear journalAction and load Nova's journal
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        button('日记').click()
        await flushMicrotasks()
      })
      expect(container.textContent).not.toContain('确认删除')
      expect(container.textContent).toContain('Drafted comparison memo on recall timeouts.')
      expect(container.querySelector('[data-testid="memory-search-input"]')!.disabled).toBe(false)
    })
  })

  it('locks search inputs while editing an atomic item opened from a Journal-tab search', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const radio = (text: string) =>
        container.querySelectorAll('button[role="radio"]').find(b => b.textContent === text)!
      await act(async () => {
        root.render(createElement(ApsisMemoryPage, {
          adapter, initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' }, t: tEn,
        }))
        await flushMicrotasks()
      })
      // Switch to Journal tab, then search for an atomic fact item
      await act(async () => {
        radio('Journal').click()
        await flushMicrotasks()
      })
      const searchInput = container.querySelector('[data-testid="memory-search-input"]')!
      act(() => changeInputValue(searchInput, 'TypeScript'))
      await act(async () => {
        container.querySelector('[data-testid="memory-search-submit"]')!.click()
        await flushMicrotasks()
      })
      const itemEl = container.querySelector('[data-testid="memory-item-m_def0010a1b"]')!
      expect(itemEl).not.toBeNull()
      const editBtn = itemEl
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
      expect(editBtn).not.toBeUndefined()
      await act(async () => {
        editBtn.click()
        await flushMicrotasks()
      })
      // Search input, submit, clear, and filter chips must all be disabled while editing an atomic item
      expect(container.querySelector('[data-testid="memory-search-input"]')!.disabled).toBe(true)
      expect(container.querySelector('[data-testid="memory-search-submit"]')!.disabled).toBe(true)
      expect(container.querySelector('[data-testid="memory-search-clear"]')!.disabled).toBe(true)
      expect(container.querySelector('[data-testid="memory-filter-invalidated"]')!.disabled).toBe(true)
      const sharedChip = container
        .querySelectorAll('button')
        .find(b => b.textContent?.includes(tEn('memoryPage.memories.includeShared')))!
      expect(sharedChip.disabled).toBe(true)
      // Cancel editing -> search controls and filter chips re-enable
      const cancelBtn = container
        .querySelector('[data-testid="memory-item-m_def0010a1b"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.cancel'))!
      await act(async () => {
        cancelBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-search-input"]')!.disabled).toBe(false)
      expect(container.querySelector('[data-testid="memory-search-clear"]')!.disabled).toBe(false)
      expect(container.querySelector('[data-testid="memory-filter-invalidated"]')!.disabled).toBe(false)
      expect(sharedChip.disabled).toBe(false)

      // P2-09 race: clicking Edit while an in-flight search response removes the edited row MUST clear
      // editingItem automatically instead of leaving search and filter chips permanently locked.
      let releaseSearch!: () => void
      const searchGate = new Promise<void>(resolve => {
        releaseSearch = resolve
      })
      vi.spyOn(adapter.memory, 'search').mockImplementationOnce(async () => {
        await searchGate
        return {
          agentId: 'default',
          query: 'TypeScript',
          hits: [],
          total: 0,
          timedOut: false,
          shortCircuitedGreeting: false,
          elapsedMs: 1,
        }
      })
      // Toggle includeShared (starts in-flight search), then edit `m_def0010a1b` BEFORE response arrives.
      await act(async () => {
        sharedChip.click()
        await flushMicrotasks(2)
      })
      const itemBeforeResolve = container.querySelector('[data-testid="memory-item-m_def0010a1b"]')!
      const editBtnAgain = itemBeforeResolve
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
      await act(async () => {
        editBtnAgain.click()
        await flushMicrotasks(2)
      })
      expect(container.querySelector('[data-testid="memory-search-input"]')!.disabled).toBe(true)
      expect(sharedChip.disabled).toBe(true)
      // In-flight search resolves with 0 hits -> active editor stays pinned on screen (never loses draft
      // and Cancel button stays reachable to unlock search & filters cleanly!).
      await act(async () => {
        releaseSearch()
        await flushMicrotasks(15)
      })
      const pinnedRow = container.querySelector('[data-testid="memory-item-m_def0010a1b"]')!
      expect(pinnedRow).not.toBeNull()
      await act(async () => {
        pinnedRow
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.common.cancel'))!
          .click()
        await flushMicrotasks(5)
      })
      expect(container.querySelector('[data-testid="memory-item-m_def0010a1b"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-search-input"]')!.disabled).toBe(false)
      expect(container.querySelector('[data-testid="memory-search-clear"]')!.disabled).toBe(false)
      expect(sharedChip.disabled).toBe(false)

      // P2-09 draft preservation: a transient search error during editing MUST NOT silently wipe the
      // unsaved draft; clicking Retry restores the search result with the draft intact!
      await act(async () => {
        container.querySelector('[data-testid="memory-search-submit"]')!.click()
        await flushMicrotasks(10)
      })
      let releaseFail!: () => void
      const failGate = new Promise<void>(resolve => {
        releaseFail = resolve
      })
      vi.spyOn(adapter.memory, 'search').mockImplementationOnce(async () => {
        await failGate
        throw new Error('transient search failure')
      })
      // Kick off an in-flight search, then open editor and type an unsaved draft BEFORE it fails.
      await act(async () => {
        sharedChip.click()
        await flushMicrotasks(2)
      })
      const rowForDraft = container.querySelector('[data-testid="memory-item-m_def0010a1b"]')!
      await act(async () => {
        rowForDraft
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
          .click()
        await flushMicrotasks(2)
      })
      const draftTextarea = container.querySelector('[data-testid="memory-item-m_def0010a1b"] textarea')!
      act(() => changeInputValue(draftTextarea, 'unsaved precious draft'))
      await act(async () => {
        releaseFail()
        await flushMicrotasks(10)
      })
      // Transient failure banner appears with Retry button; clicking Retry restores the editor + unsaved draft!
      const retryBtn = container
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.retry'))!
      expect(retryBtn).not.toBeUndefined()
      await act(async () => {
        retryBtn.click()
        await flushMicrotasks(15)
      })
      expect(
        container.querySelector('[data-testid="memory-item-m_def0010a1b"] textarea')!.value,
      ).toBe('unsaved precious draft')

      // Search timeout (`timedOut: true, hits: []`) during editing MUST preserve the unsaved draft
      // AND expose BOTH a Retry button (restores editor + draft) and Cancel action (never traps user)!
      vi.spyOn(adapter.memory, 'search').mockResolvedValueOnce({
        agentId: 'default',
        query: 'TypeScript',
        hits: [],
        total: 0,
        timedOut: true,
        shortCircuitedGreeting: false,
        elapsedMs: 800,
      })
      await act(async () => {
        await adapter.memory.rememberItem({ text: 'unrelated ping', category: 'observations', agentId: 'default' })
        await flushMicrotasks(15)
      })
      // Timed-out banner exposes a Retry button; clicking Retry immediately restores editor + unsaved draft!
      const timeoutRetryBtn = container
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.retry'))!
      expect(timeoutRetryBtn).not.toBeUndefined()
      await act(async () => {
        timeoutRetryBtn.click()
        await flushMicrotasks(15)
      })
      expect(
        container.querySelector('[data-testid="memory-item-m_def0010a1b"] textarea')!.value,
      ).toBe('unsaved precious draft')

      // P2-09 journal search timeout + failed Retry: editing a journal hit returned with `timedOut: true`,
      // then clicking Retry when the retry fails MUST show Cancel (not Clear search) and unlock cleanly!
      await act(async () => {
        container
          .querySelector('[data-testid="memory-item-m_def0010a1b"]')!
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.common.cancel'))!
          .click()
        await flushMicrotasks(5)
      })
      const journalEntries = (await adapter.memory.listJournalEntries({ agentId: 'default' })).entries
      const jHit = journalEntries[0]!
      vi.spyOn(adapter.memory, 'search').mockResolvedValueOnce({
        agentId: 'default',
        query: 'rain',
        hits: [
          {
            itemId: jHit.entryId,
            category: 'journal',
            scope: 'agent',
            agentId: 'default',
            text: jHit.text,
            since: jHit.date,
            score: 0.9,
            pinned: false,
            archived: false,
            src: [jHit.src],
            sourceKind: 'manual',
            journalEntry: jHit,
          } as never,
        ],
        total: 1,
        timedOut: true,
        shortCircuitedGreeting: false,
        elapsedMs: 800,
      })
      act(() => changeInputValue(container.querySelector('[data-testid="memory-search-input"]')!, 'rain'))
      await act(async () => {
        container.querySelector('[data-testid="memory-search-submit"]')!.click()
        await flushMicrotasks(10)
      })
      // Open journal inline edit while `timedOut` banner is visible and type an unsaved draft
      await act(async () => {
        container
          .querySelector('[data-testid="memory-items-card"]')!
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.memories.action.edit'))!
          .click()
        await flushMicrotasks(5)
      })
      const journalTextarea = container.querySelector('[data-testid="memory-items-card"] textarea')!
      act(() => changeInputValue(journalTextarea, 'precious journal draft'))
      // Click Retry on timedOut banner while next search succeeds with re-ranked hits omitting the journal
      // -> pinned journal editor MUST keep the unsaved draft visible and reachable!
      vi.spyOn(adapter.memory, 'search').mockResolvedValueOnce({
        agentId: 'default',
        query: 'rain',
        hits: [],
        total: 0,
        timedOut: false,
        shortCircuitedGreeting: false,
        elapsedMs: 12,
      })
      await act(async () => {
        container
          .querySelectorAll('button')
          .find(b => b.textContent === tEn('memoryPage.common.retry'))!
          .click()
        await flushMicrotasks(15)
      })
      expect(
        container.querySelector('[data-testid="memory-items-card"] textarea')!.value,
      ).toBe('precious journal draft')
      // Clicking Cancel cleanly closes the pinned journal editor and unlocks search controls
      const journalCancelBtn = container
        .querySelector('[data-testid="memory-items-card"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.common.cancel'))!
      expect(journalCancelBtn).not.toBeUndefined()
      await act(async () => {
        journalCancelBtn.click()
        await flushMicrotasks(5)
      })
      expect(container.querySelector('[data-testid="memory-search-input"]')!.disabled).toBe(false)
      expect(container.querySelector('[data-testid="memory-search-clear"]')!.disabled).toBe(false)
    })
  })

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

      // 4. Forget item via unified inline 2-click confirm (no modal dialog)
      const forgetBtn = container.querySelector('[data-testid="memory-forget-btn-m_def0040g4h"]')!
      expect(forgetBtn).not.toBeNull()
      act(() => {
        forgetBtn.click()
      })

      expect(container.querySelector('[data-testid="memory-forget-modal"]')).toBeNull()
      const confirmForgetBtn = container.querySelector(
        '[data-testid="memory-forget-confirm-m_def0040g4h"]',
      )!
      expect(confirmForgetBtn).not.toBeNull()
      await act(async () => {
        confirmForgetBtn.click()
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="memory-item-m_def0040g4h"]')).toBeNull()
      const remaining = await adapter.memory.listItems({ agentId: 'default' })
      expect(remaining.items.some(e => e.itemId === 'm_def0040g4h')).toBe(false)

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
// 3. Lightweight AI Persona Suggestions Banner on Profile Tab (M4)
// ---------------------------------------------------------------------------

describe('AgentProfileTab — Lightweight AI Persona Suggestions Banner (hidden when empty)', () => {
  it('shows collapsible agent_to_user suggestions on profile tab, accepts/dismisses cleanly, hides when 0, and supports growth backup rollback in version history', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const reviewSpy = vi.spyOn(adapter.memory, 'reviewGrowthProposal')
      const rollbackSpy = vi.spyOn(adapter.memory, 'rollbackGrowthPersonaVersion')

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

      // Default agent has 1 pending agent_to_user suggestion -> banner visible, collapsed initially
      expect(container.querySelector('[data-testid="agent-profile-growth-suggestions"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="agent-profile-growth-suggestions-list"]')).toBeNull()

      // Expand suggestion strip
      act(() => {
        container.querySelector('[data-testid="agent-profile-growth-suggestions-toggle"]')!.click()
      })
      expect(container.querySelector('[data-testid="agent-growth-suggestion-gp_20261201_01"]')).not.toBeNull()

      // Accept suggestion -> passes targetRelPath and removes banner when 0 remain
      await act(async () => {
        container.querySelector('[data-testid="agent-growth-accept-gp_20261201_01"]')!.click()
        await flushMicrotasks()
      })
      expect(reviewSpy).toHaveBeenCalledWith(
        'gp_20261201_01',
        expect.objectContaining({
          agentId: 'default',
          decision: 'accept',
          targetRelPath: 'SOUL.md',
        }),
      )
      expect(container.querySelector('[data-testid="agent-profile-growth-suggestions"]')).toBeNull()

      // Open SOUL.md version history -> growth backup rollback is accessible inline
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-history-toggle"]')!.click()
        await flushMicrotasks()
      })
      const rollbackBtn = container.querySelector('[data-testid="agent-growth-rollback-gv-20261128-01"]')!
      expect(rollbackBtn).not.toBeNull()
      act(() => {
        rollbackBtn.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="agent-growth-rollback-confirm-gv-20261128-01"]')!.click()
        await flushMicrotasks()
      })
      expect(rollbackSpy).toHaveBeenCalledWith('gv-20261128-01', 'default')

      // Atlas has 0 suggestions -> banner is completely absent
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-atlas"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="agent-profile-growth-suggestions"]')).toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Shared & Maintenance View
// ---------------------------------------------------------------------------

describe('SharedMaintenanceView — Pure Shared Memory Browser (search, add, edit & inline 2-click forget)', () => {
  it('lists, searches, adds, edits, and forgets shared facts via unified inline 2-click confirm with zero maintenance clutter', async () => {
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

      // Pure Shared Memory view has ONLY the shared-facts-card (no master switch / bundle / conflicts / tombstones)
      const sections = container
        .querySelectorAll('[data-testid="shared-maintenance-view"] section')
        .map(sec => sec.getAttribute('data-testid'))
      expect(sections).toEqual(['shared-facts-card'])

      // Existing shared facts listed
      expect(container.querySelector('[data-testid="shared-fact-m_shr0010a1b"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="shared-fact-m_shr0020c2d"]')).not.toBeNull()

      // Search shared facts
      const searchInput = container.querySelector('[data-testid="shared-fact-search-input"]')!
      act(() => {
        changeInputValue(searchInput, 'Node 22')
      })
      await act(async () => {
        container.querySelector('[data-testid="shared-fact-search-submit"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="shared-fact-m_shr0010a1b"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="shared-fact-search-clear"]')!.click()
      })

      // Add a new shared fact (toggle inline add card first — M5)
      expect(container.querySelector('[data-testid="shared-fact-add-input"]')).toBeNull()
      act(() => {
        container.querySelector('[data-testid="shared-fact-add-toggle"]')!.click()
      })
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

      // Forget shared fact m_shr0030e3f via inline 2-click confirm (no modal)
      const sharedForgetSpy = vi.spyOn(adapter.memory, 'forgetItem')
      act(() => {
        container.querySelector('[data-testid="shared-fact-forget-btn-m_shr0030e3f"]')!.click()
      })
      expect(container.querySelector('[data-testid="shared-forget-modal"]')).toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="shared-fact-forget-confirm-m_shr0030e3f"]')!.click()
        await flushMicrotasks()
      })
      expect(sharedForgetSpy).toHaveBeenCalledWith(
        'm_shr0030e3f',
        expect.objectContaining({ scope: 'shared' }),
      )
      expect(container.querySelector('[data-testid="shared-fact-m_shr0030e3f"]')).toBeNull()
    })
  })

  it('surfaces inline notice when shared forgetItem returns found: false (P1-06) and surfaces derivedRefreshDegraded (P1-09)', async () => {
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

      // 1. Trigger inline 2-click forget -> found: false surfaces warn notice banner
      act(() => {
        container.querySelector('[data-testid="shared-fact-forget-btn-m_shr0010a1b"]')!.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="shared-fact-forget-confirm-m_shr0010a1b"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="shared-notice-banner"]')?.textContent).toContain(
        tEn('memoryPage.shared.forgetNotFound'),
      )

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
  it('loads default profile, auto-saves identity/homeGreeting/accent/model + SOUL.md immediately without Save button, and manages history rollback', async () => {
    await withMountedDom(
      async ({ container, root, changeInputValue, changeSelectValue, blurElement }) => {
        const adapter = makeMemoryAdapter({ initialLocale: 'en' })
        const updateSpy = vi.spyOn(adapter.profiles, 'updateProfile')
        const writePersonaSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona')
        const rollbackPersonaSpy = vi.spyOn(adapter.profiles, 'rollbackPersonaVersion')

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

        // Loaded profile + SOUL.md content on Profile tab; secondary options collapsed by default
        const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
        expect(nameInput.value).toBe('Default Assistant')
        const personaEditor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
        expect(personaEditor.value).toContain('# Default Assistant — SOUL.md')
        expect(container.querySelector('[data-testid="agent-profile-more-options"]')).toBeNull()
        // UX-7.9: Zero manual Save buttons on AgentProfileTab
        expect(container.querySelector('[data-testid="agent-persona-save"]')).toBeNull()
        expect(container.querySelector('[data-testid="agent-profile-save"]')).toBeNull()

        // Expand ▸ More options to edit bio, homeGreeting, accent, and primary model
        const moreToggle = container
          .querySelector('[data-testid="agent-profile-tab"]')!
          .querySelectorAll('button[aria-expanded]')
          .find(b => b.textContent?.includes(tEn('agentProfile.moreToggle')))!
        act(() => {
          moreToggle.click()
        })
        expect(container.querySelector('[data-testid="agent-profile-more-options"]')).not.toBeNull()
        // Default partner delete trigger is protected inside More options
        expect(container.querySelector('[data-testid="agent-profile-delete-trigger"]')!.disabled).toBe(
          true,
        )

        const greetingInput = container.querySelector('[data-testid="agent-profile-home-greeting"]')!
        const bioInput = container.querySelector('[data-testid="agent-profile-bio"]')!
        const accentInput = container.querySelector('[data-testid="agent-profile-accent-input"]')!
        const modelSelect = container.querySelector('[data-testid="agent-profile-primary-model"]')!

        // Model select empty option renders resolved global default model name
        const defaultOpt = modelSelect.options[0]
        expect(defaultOpt?.value).toBe('')
        expect(defaultOpt?.textContent).toContain('DeepSeek')

        // Text fields save on blur; invalid hex shows inline error without sending invalid accent
        act(() => {
          changeInputValue(nameInput, 'Workspace Lead')
          changeInputValue(greetingInput, 'Calm evening studio ready.')
          changeInputValue(bioInput, 'Focused on architecture and strict verification.')
          changeInputValue(accentInput, '#ZZZZZZ')
        })
        await act(async () => {
          blurElement(nameInput)
          blurElement(greetingInput)
          blurElement(bioInput)
          blurElement(accentInput)
          await flushMicrotasks(20)
        })
        expect(
          container.querySelector('[data-testid="agent-profile-greeting-counter"]')?.textContent,
        ).toBe('26 / 160')
        expect(container.querySelector('[data-testid="agent-profile-accent-error"]')).not.toBeNull()
        expect(updateSpy).toHaveBeenCalledWith('default', { displayName: 'Workspace Lead' })
        expect(updateSpy).toHaveBeenCalledWith('default', {
          homeGreeting: 'Calm evening studio ready.',
        })
        expect(updateSpy).toHaveBeenCalledWith('default', {
          bio: 'Focused on architecture and strict verification.',
        })
        expect(
          updateSpy.mock.calls.some(c => (c[1] as { accentColor?: string })?.accentColor === '#ZZZZZZ'),
        ).toBe(false)

        // Pick calm preset swatch + primary model immediately + edit managed SOUL.md & blur
        act(() => {
          container.querySelector('[data-testid="agent-profile-swatch-sage"]')!.click()
          changeSelectValue(modelSelect, 'anthropic::claude-sonnet-4-5')
          changeInputValue(personaEditor, '# Workspace Lead — Updated SOUL.md\n\n- Keep diffs minimal.')
        })
        await act(async () => {
          blurElement(personaEditor)
          await flushMicrotasks(20)
        })
        expect(container.querySelector('[data-testid="agent-profile-accent-error"]')).toBeNull()
        expect(updateSpy).toHaveBeenCalledWith('default', {
          primaryModel: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        })
        expect(writePersonaSpy).toHaveBeenCalledWith(
          'default',
          '# Workspace Lead — Updated SOUL.md\n\n- Keep diffs minimal.',
        )
        expect(personaEditor.value).toContain('# Workspace Lead — Updated SOUL.md')
        expect(container.querySelector('[data-testid="agent-profile-saved-badge"]')).not.toBeNull()

        // Open Version History -> Preview -> Confirm Rollback (no raw v-* hash exposed in row text)
        await act(async () => {
          container.querySelector('[data-testid="agent-persona-history-toggle"]')!.click()
          await flushMicrotasks()
        })
        const historyPanel = container.querySelector('[data-testid="agent-persona-history-panel"]')!
        expect(historyPanel).not.toBeNull()
        expect(historyPanel.textContent).not.toContain('v-1764500000-c3d4')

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
      },
    )
  })

  it('displays external persona cached_fallback + AGENTS.md overlap warning on atlas, defaults unlink copy OFF, and deletes non-default nova inside More options', async () => {
    await withMountedDom(async ({ doc, container, root, changeInputValue }) => {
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

      // Safe unlink default: copy checkbox is UNCHECKED by default; check it explicitly to copy cached text
      const unlinkCopyBox = container.querySelector('[data-testid="agent-persona-unlink-copy"]')!
      expect(unlinkCopyBox.checked).toBe(false)
      act(() => {
        unlinkCopyBox.click()
      })
      expect(unlinkCopyBox.checked).toBe(true)

      await act(async () => {
        container.querySelector('[data-testid="agent-persona-unlink-external"]')!.click()
        await flushMicrotasks()
      })
      expect(unlinkExtSpy).toHaveBeenCalledWith('atlas', true)
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.value,
      ).toContain('Workspace Engineering Rules (AGENTS.md)')

      // Switch to non-default Nova -> Expand ▸ More options -> Danger Zone opens shared crystal-glass modal (no slug typing)
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks()
      })
      const novaMoreToggle = container
        .querySelector('[data-testid="agent-profile-tab"]')!
        .querySelectorAll('button[aria-expanded]')
        .find(b => b.textContent?.includes(tEn('agentProfile.moreToggle')))!
      act(() => {
        novaMoreToggle.click()
      })
      const deleteTrigger = container.querySelector('[data-testid="agent-profile-delete-trigger"]')!
      expect(deleteTrigger.disabled).toBe(false)
      act(() => {
        deleteTrigger.click()
      })

      const deleteDialog = doc.body.querySelector('[data-apsis-partner-delete-dialog="true"]')!
      expect(deleteDialog).not.toBeNull()
      // No mandatory English slug input; purge-memory checkbox defaults to checked.
      expect(deleteDialog.querySelector('[data-testid="agent-profile-delete-input"]')).toBeNull()
      const purgeCheckbox = deleteDialog.querySelector('[data-apsis-partner-purge-checkbox="true"]')!
      expect(purgeCheckbox.checked).toBe(true)

      const deleteSubmit = deleteDialog.querySelector('[data-apsis-partner-delete-confirm="true"]')!
      expect(deleteSubmit.disabled).toBe(false)

      await act(async () => {
        deleteSubmit.click()
        await flushMicrotasks()
      })

      expect(deleteSpy).toHaveBeenCalledWith('nova', { purgeMemory: true })
      expect(container.querySelector('[data-testid="memory-nav-agent-nova"]')).toBeNull()
      // Falls back to active agent (default)
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Default Assistant',
      )
    })
  })

  it('keeps AgentCreateView minimal on first screen, validates optional slug in More options, and auto-generates slug when left blank', async () => {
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

      // First screen asks ONLY for Name + Persona; secondary fields collapsed inside ▸ More options
      const nameInput = container.querySelector('[data-testid="agent-create-display-name"]')!
      const personaInput = container.querySelector('[data-testid="agent-create-persona-content"]')!
      const submitBtn = container.querySelector('[data-testid="agent-create-submit"]')!
      expect(container.querySelector('[data-testid="agent-create-more-options"]')).toBeNull()

      // Expand ▸ More options for optional slug/bio/greeting/accent/model
      const createMoreToggle = container
        .querySelector('[data-testid="agent-create-view"]')!
        .querySelectorAll('button[aria-expanded]')
        .find(b => b.textContent?.includes(tEn('agentProfile.moreToggle')))!
      act(() => {
        createMoreToggle.click()
      })
      const slugInput = container.querySelector('[data-testid="agent-create-slug"]')!
      const greetingInput = container.querySelector('[data-testid="agent-create-home-greeting"]')!
      const bioInput = container.querySelector('[data-testid="agent-create-bio"]')!
      const modelSelect = container.querySelector('[data-testid="agent-create-primary-model"]')!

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

      expect(onCreated).toHaveBeenCalledWith('kestrel', { displayName: 'Kestrel' })
      const created = adapter.state.getSnapshot().profiles.find(p => p.agentId === 'kestrel')
      expect(created?.displayName).toBe('Kestrel')
      expect(created?.homeGreeting).toBe('Ready for fast diagnostics.')
      expect(created?.primaryModel).toEqual({ provider: 'openai', model: 'gpt-4.1-mini' })
    })

    // Blank slug with pure Chinese name auto-generates a valid slug without forcing More options open
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const onCreated = vi.fn()

      await act(async () => {
        root.render(
          createElement(AgentCreateView, {
            adapter,
            t: tZh,
            onCreated,
            onCancel: vi.fn(),
          }),
        )
        await flushMicrotasks()
      })

      const nameInput = container.querySelector('[data-testid="agent-create-display-name"]')!
      const personaInput = container.querySelector('[data-testid="agent-create-persona-content"]')!
      const submitBtn = container.querySelector('[data-testid="agent-create-submit"]')!

      act(() => {
        changeInputValue(nameInput, '沈墨')
        changeInputValue(personaInput, '一位安静细心的文字编辑。')
      })
      expect(submitBtn.disabled).toBe(false)

      await act(async () => {
        submitBtn.click()
        await flushMicrotasks()
      })

      expect(onCreated).toHaveBeenCalledTimes(1)
      const [generatedId, meta] = onCreated.mock.calls[0] as [string, { displayName: string }]
      expect(generatedId).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/)
      expect(meta).toEqual({ displayName: '沈墨' })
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
    await withMountedDom(async ({ container, doc, root, changeInputValue, dispatchWindowKeyDown }) => {
      container.setAttribute('data-apsis-theme', 'night')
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
      // UX-7.9: existing personas autosave; edit mode has no Save button, Done flushes + collapses
      expect(container.querySelector('[data-testid="user-persona-form-submit"]')).toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-done"]')!.click()
        await flushMicrotasks(20)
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

      // Delete persona -> opens portaled MemoryConfirmModal mounted on document.body; Escape closes modal first without closing page
      act(() => {
        container.querySelector('[data-testid="user-persona-delete-field-reviewer"]')!.click()
      })
      expect(container.querySelector('[data-testid="user-persona-delete-modal"]')).toBeNull()
      const firstDeleteModal = doc.body.querySelector('[data-testid="user-persona-delete-modal"]')
      expect(firstDeleteModal).not.toBeNull()
      const portalBackdrop = firstDeleteModal?.closest('[data-apsis-modal-portal="true"]')
      expect(portalBackdrop).not.toBeNull()
      expect(portalBackdrop?.parentNode).toBe(doc.body)
      expect(portalBackdrop?.getAttribute('data-apsis-theme')).toBe('night')
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-testid="user-persona-delete-modal"]')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      // Re-open delete modal and confirm deletion
      act(() => {
        container.querySelector('[data-testid="user-persona-delete-field-reviewer"]')!.click()
      })
      const deleteModal = doc.body.querySelector('[data-testid="user-persona-delete-modal"]')!
      const confirmDeleteBtn = deleteModal
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('memoryPage.identities.delete'))!
      await act(async () => {
        confirmDeleteBtn.click()
        await flushMicrotasks()
      })
      expect(deleteSpy).toHaveBeenCalledWith('field-reviewer')
      expect(doc.body.querySelector('[data-testid="user-persona-delete-modal"]')).toBeNull()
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
          container.querySelector('[data-testid="user-persona-form-done"]')!.click()
          await flushMicrotasks(20)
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
        // Avatar change autosaves immediately; Done just collapses (no extra request)
        await act(async () => {
          container.querySelector('[data-testid="user-persona-form-done"]')!.click()
          await flushMicrotasks(20)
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
          container.querySelector('[data-testid="user-persona-form-done"]')!.click()
          await flushMicrotasks(20)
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
        await act(async () => {
          container.querySelector('[data-testid="user-persona-form-done"]')!.click()
          await flushMicrotasks()
        })

        // Switch to Persona B before Persona A's save resolves (autosave edit mode has no Save button)
        act(() => {
          container.querySelector('[data-testid="user-persona-edit-night-reader"]')!.click()
        })
        expect(container.querySelector('[data-testid="user-persona-name-input"]')!.value).toBe(
          'Night Reader',
        )
        expect(container.querySelector('[data-testid="user-persona-form-submit"]')).toBeNull()
        act(() => {
          changeInputValue(
            container.querySelector('[data-testid="user-persona-name-input"]')!,
            'Night Reader Edited',
          )
        })
        expect(container.querySelector('[data-testid="user-persona-form-done"]')).not.toBeNull()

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
          'Night Reader Edited',
        )
      } finally {
        g.createImageBitmap = prevCreateImageBitmap
        doc.createElement = origCreateElement
      }
    })
  })
})

// ---------------------------------------------------------------------------
// 9. Partners & Memory — M4 Aesthetic & Cleanliness Invariants
// ---------------------------------------------------------------------------

describe('Partners & Memory — M4 Clean Information Architecture Invariants', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const memoryComponentsDir = resolve(
    __dirname,
    '..',
    'src',
    'client',
    'memory-page',
    'components',
  )

  it('removes duplicated slug/default badges, avatar engineering hint, duplicated homeGreeting copy, proof/supersedes clutter, and non-diagnostic Refresh buttons', async () => {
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

      // 1. Partner Profile (active partner): no duplicate slug/active badge, no avatarHint, single char counter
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

      // 2. Memories tab: no Refresh button, no proof/supersedes engineering clutter, editing row sets data-editing="true"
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
      expect(memoriesTab.textContent).not.toContain('佐证 ×')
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

      // 3. Shared Memory view: pure shared facts, no Refresh buttons, no tombstone wording
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })
      const sharedView = container.querySelector('[data-testid="shared-maintenance-view"]')!
      expect(
        sharedView.querySelectorAll('button').some(b => b.textContent === tZh('memoryPage.common.refresh')),
      ).toBe(false)
      expect(sharedView.textContent).not.toContain('墓碑')

      // 4. Agent Create View: calm default #88C0D0 inside More options, no avatarHint, no duplicated homeGreeting copy
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-create-agent"]')!.click()
        await flushMicrotasks()
      })
      const createView = container.querySelector('[data-testid="agent-create-view"]')!
      const createMoreBtn = createView
        .querySelectorAll('button[aria-expanded]')
        .find(b => b.textContent?.includes(tZh('agentProfile.moreToggle')))!
      act(() => {
        createMoreBtn.click()
      })
      expect(
        createView.querySelector('[data-testid="agent-create-accent-input"]')?.value,
      ).toBe('#88C0D0')
      expect(
        createView.querySelector('[data-testid="agent-create-swatch-nord-ice"]')?.getAttribute('aria-checked'),
      ).toBe('true')
      expect(createView.textContent).not.toContain(tZh('agentProfile.field.avatarHint'))
      expect(createView.textContent).not.toContain(tZh('agentProfile.field.homeGreetingPlaceholder'))

      // 5. User Personas View: single-char initials, no top banner, no avatarHint when form opens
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

  it('keeps memory row actions clearly visible and drops legacy ice-blue checkbox accent', () => {
    const browserCss = readFileSync(resolve(memoryComponentsDir, 'MemoryBrowserTab.module.css'), 'utf8')
    const sharedCss = readFileSync(resolve(memoryComponentsDir, 'SharedMaintenanceView.module.css'), 'utf8')
    const personasCss = readFileSync(resolve(memoryComponentsDir, 'UserPersonasView.module.css'), 'utf8')
    expect(browserCss).toContain('.itemActions')
    expect(browserCss).not.toContain('accent-color: var(--apsis-link)')
    expect(sharedCss).not.toContain('accent-color: var(--apsis-link)')
    expect(personasCss).not.toContain('accent-color: var(--apsis-link)')
  })

  it('M4 Codex regressions: adopting persona suggestion syncs clean SOUL.md draft (P1-06) and inline forget cancels if text mutates between clicks (P1-01)', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const writePersonaSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona')

      // 1. P1-06: Open default agent profile (which has a pending agent_to_user SOUL.md suggestion)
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

      const textareaBefore = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      const lenBefore = textareaBefore.value.length
      expect(container.querySelector('[data-testid="agent-profile-save"]')).toBeNull()

      // Expand suggestions banner & accept the SOUL.md proposal
      const toggleBtn = container.querySelector('[data-testid="agent-profile-growth-suggestions-toggle"]')!
      expect(toggleBtn).not.toBeNull()
      act(() => {
        toggleBtn.click()
      })
      const acceptBtn = container
        .querySelectorAll('button')
        .find(b => b.getAttribute('data-testid')?.startsWith('agent-growth-accept-'))!
      expect(acceptBtn).toBeDefined()
      await act(async () => {
        acceptBtn.click()
        await flushMicrotasks()
      })

      const textareaAfter = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      expect(textareaAfter.value.length).toBeGreaterThan(lenBefore)
      expect(writePersonaSpy).not.toHaveBeenCalled()

      // 2. P1-01: Switch to Shared Memory, click forget once, then mutate item externally -> confirmation auto-cancels!
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })
      const firstForgetBtn = container
        .querySelectorAll('button')
        .find(b => b.getAttribute('data-testid')?.startsWith('shared-fact-forget-btn-'))!
      expect(firstForgetBtn).toBeDefined()
      const itemId = firstForgetBtn.getAttribute('data-testid')!.replace('shared-fact-forget-btn-', '')
      act(() => {
        firstForgetBtn.click()
      })
      expect(
        container.querySelector(`[data-testid="shared-fact-forget-confirm-${itemId}"]`),
      ).not.toBeNull()

      const listNow = await adapter.memory.listItems({ scope: 'shared', offset: 0, limit: 20 })
      const targetItem = listNow.items.find(i => i.itemId === itemId)!
      await act(async () => {
        await adapter.memory.updateItem({
          itemId,
          scope: 'shared',
          text: `${targetItem.text} (externally edited)`,
          expectedFileMtimeMs: targetItem.fileMtimeMs,
          expectedFileSha256: targetItem.fileSha256,
        })
        await flushMicrotasks()
      })

      // Inline confirm MUST cancel because the rendered text no longer matches the frozen snapshot!
      expect(
        container.querySelector(`[data-testid="shared-fact-forget-confirm-${itemId}"]`),
      ).toBeNull()
    })
  })

  it('M5 & UX-7.9 regressions: profile auto-flushes on partner switch without modal, create form keeps leave modal, passersby filter, and empty identity quick CTA', async () => {
    // 1. UX-7.9: Editing AgentProfileTab auto-flushes to the previous agentId on switch with zero blocking modal;
    //    AgentCreateView still prompts unsaved-change modal before discarding a half-filled new partner.
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const updateSpy = vi.spyOn(adapter.profiles, 'updateProfile')
      const onClose = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            onClose,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Default AutoFlushed')
      })

      // Switching straight to Nova MUST NOT pop unsaved modal, and MUST flush to 'default' (never 'nova')
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
        await flushMicrotasks(20)
      })
      expect(doc.body.querySelector('[data-testid="memory-page-unsaved-modal"]')).toBeNull()
      expect(updateSpy).toHaveBeenCalledWith('default', { displayName: 'Default AutoFlushed' })
      expect(
        updateSpy.mock.calls.some(c => c[0] === 'nova'),
      ).toBe(false)
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Nova',
      )

      // Navigating to Create Agent and entering unsaved draft still prompts portaled leave modal
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-create-agent"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="agent-create-display-name"]')!,
          'Draft Partner',
        )
      })
      act(() => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
      })
      const modal = doc.body.querySelector('[data-testid="memory-page-unsaved-modal"]')
      expect(modal).not.toBeNull()
      expect(modal?.closest('[data-apsis-modal-portal="true"]')?.parentNode).toBe(doc.body)

      const stayBtn = modal!
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.common.unsavedStay'))!
      act(() => {
        stayBtn.click()
      })
      expect(doc.body.querySelector('[data-testid="memory-page-unsaved-modal"]')).toBeNull()
      expect(container.querySelector('[data-testid="agent-create-view"]')).not.toBeNull()

      act(() => {
        container.querySelector('[data-testid="memory-nav-agent-nova"]')!.click()
      })
      const discardBtn = doc.body
        .querySelector('[data-testid="memory-page-unsaved-modal"]')!
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.common.unsavedDiscard'))!
      await act(async () => {
        discardBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-agent-title"]')?.textContent).toBe(
        'Nova',
      )

      // Passersby filter option is present on Memories tab when partner has memories
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      expect(
        container
          .querySelectorAll('button[role="radio"]')
          .some(b => b.textContent === tZh('memoryPage.memories.category.passersby')),
      ).toBe(true)
    })

    // 2. Empty scenario: 0-item memories keeps stable search/filter toolbar without jumping across tabs; empty identities shows 未设置 & inline CTA
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh', scenario: 'empty' })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="memory-items-empty"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-items-empty"]')!.textContent).toContain(
        tZh('memoryPage.memories.emptyFreshTitle'),
      )
      expect(container.querySelector('[data-testid="memory-empty-view-archived"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-search-input"]')).not.toBeNull()
      expect(
        container
          .querySelectorAll('button[role="radio"]')
          .some(b => b.textContent === tZh('memoryPage.memories.category.passersby')),
      ).toBe(true)
      expect(container.querySelector('[data-testid="memory-filter-archived"]')).not.toBeNull()

      // Left rail shows 未设置 rather than duplicating 我的身份
      const navIdentities = container.querySelector('[data-testid="memory-nav-user-personas"]')!
      expect(navIdentities.textContent).toContain(tZh('memoryPage.nav.identities'))

      // Navigate to My Identities -> inline empty CTA opens create form with "set default" pre-checked
      await act(async () => {
        navIdentities.click()
        await flushMicrotasks()
      })
      const emptyCta = container.querySelector('[data-testid="user-persona-empty-create-btn"]')!
      expect(emptyCta).not.toBeNull()
      act(() => {
        emptyCta.click()
      })
      expect(container.querySelector('[data-testid="user-persona-form"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="user-persona-create-btn"]')).toBeNull()
    })

    // 3. M5 & UX-7.9 regressions: unlink clears residual external path (blur auto-save never re-links it),
    //    browser file picker immediately links picked file, and deep-link respects unsaved modal on Create form
    await withMountedDom(async ({ container, doc, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const deepLink = createDeepLinkSubject()
      const linkSpy = vi.spyOn(adapter.profiles, 'linkExternalPersona')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'atlas', tab: 'profile' },
            deepLink: deepLink.observable,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // Unlink Atlas external persona -> residual externalPathDraft is cleared so editing name + blur never re-links it
      await act(async () => {
        container.querySelector('[data-testid="agent-persona-unlink-external"]')!.click()
        await flushMicrotasks()
      })
      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Atlas Unlinked')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(20)
      })
      expect(linkSpy).not.toHaveBeenCalled()

      // 4. Browser-mode native file picker: browse button calls POST /api/apsis/core-infra/pick-path
      //    and immediately links the picked external file without needing a Save button
      const origFetch = globalThis.fetch
      const mockFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          canceled: false,
          path: 'D:\\docs\\picked-persona.md',
        }),
      }))
      globalThis.fetch = mockFetch as unknown as typeof fetch
      try {
        const extSegmentBtn = container
          .querySelector('[data-testid="agent-profile-persona-card"]')!
          .querySelectorAll('button[role="radio"]')
          .find(b => b.textContent === tZh('agentProfile.persona.modeExternal'))!
        act(() => {
          extSegmentBtn.click()
        })

        expect(container.querySelector('[data-testid="agent-persona-link-external"]')).toBeNull()
        const browseBtn = container.querySelector('[data-testid="agent-persona-external-browse"]')!
        expect(browseBtn).not.toBeNull()

        await act(async () => {
          browseBtn.click()
          await flushMicrotasks(20)
        })
        expect(mockFetch).toHaveBeenCalledWith(
          '/api/apsis/core-infra/pick-path',
          expect.objectContaining({ method: 'POST' }),
        )
        expect(
          container.querySelector('[data-testid="agent-persona-external-path"]')!.value,
        ).toBe('D:\\docs\\picked-persona.md')
        expect(linkSpy).toHaveBeenCalledWith('atlas', 'D:\\docs\\picked-persona.md')
      } finally {
        globalThis.fetch = origFetch
      }

      // Pushing a deep link while Create form is dirty opens the unsaved confirmation modal
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-create-agent"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="agent-create-display-name"]')!,
          'DeepLink Draft',
        )
      })
      await act(async () => {
        deepLink.push({ target: { agentId: 'nova', tab: 'memories' }, seq: 1 })
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-page-unsaved-modal"]')).toBeNull()
      const deepLinkModal = doc.body.querySelector('[data-testid="memory-page-unsaved-modal"]')
      expect(deepLinkModal).not.toBeNull()
      expect(deepLinkModal?.closest('[data-apsis-modal-portal="true"]')?.parentNode).toBe(doc.body)
    })
  })

  it('M5 polish: AvatarPickerPopover preset icons/emoji/random/reset/Escape & FieldHelpTip slug tooltips', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })
      const updateSpy = vi.spyOn(adapter.profiles, 'updateProfile')
      const createSpy = vi.spyOn(adapter.profiles, 'createProfile')
      const onCloseSpy = vi.fn()

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'atlas', tab: 'profile' },
            onClose: onCloseSpy,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      // 1. AgentProfileTab: click avatar -> open popover -> pick Lucide preset icon
      act(() => {
        container.querySelector('[data-testid="agent-profile-avatar-upload"]')!.click()
      })
      expect(container.querySelector('[data-testid="agent-profile-avatar-popover"]')).not.toBeNull()

      await act(async () => {
        container.querySelector('[data-testid="avatar-preset-icon-cat"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith('atlas', { avatar: 'icon:cat' })
      expect(container.querySelector('[data-testid="agent-profile-avatar-popover"]')).toBeNull()
      expect(
        container
          .querySelector('[data-testid="agent-profile-avatar-preview"]')!
          .querySelector('[data-avatar-icon="cat"]'),
      ).not.toBeNull()

      // 2. Reopen -> switch to Emoji tab -> filter by Chinese keyword -> pick emoji -> Escape isolation
      act(() => {
        container.querySelector('[data-testid="agent-profile-avatar-upload"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="avatar-picker-tab-emoji"]')!.click()
      })
      const emojiSearch = container.querySelector('[data-testid="avatar-picker-emoji-search"]')!
      act(() => {
        changeInputValue(emojiSearch, '猫')
      })
      expect(container.querySelector('[data-testid="avatar-preset-emoji-🐱"]')).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="avatar-preset-emoji-🐱"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith('atlas', { avatar: '🐱' })
      expect(container.querySelector('[data-testid="agent-profile-avatar-preview"]')!.textContent).toBe('🐱')

      // Reopen -> press Escape closes ONLY popover, does NOT trigger outer onClose
      act(() => {
        container.querySelector('[data-testid="agent-profile-avatar-upload"]')!.click()
      })
      expect(container.querySelector('[data-testid="agent-profile-avatar-popover"]')).not.toBeNull()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(container.querySelector('[data-testid="agent-profile-avatar-popover"]')).toBeNull()
      expect(onCloseSpy).not.toHaveBeenCalled()

      // Reopen -> click reset icon clears avatar to null
      act(() => {
        container.querySelector('[data-testid="agent-profile-avatar-upload"]')!.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="avatar-picker-reset"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith('atlas', { avatar: null })

      // 3. AgentCreateView: expand More Options -> ? tooltip visible & preset icon passes avatar in createProfile
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-create-agent"]')!.click()
        await flushMicrotasks()
      })
      const disclosureBtn = container.querySelector('[data-testid="agent-create-view"] button[aria-expanded]')!
      act(() => {
        disclosureBtn.click()
      })
      expect(container.querySelector('[data-testid="agent-create-slug-help"]')).not.toBeNull()

      act(() => {
        changeInputValue(container.querySelector('[data-testid="agent-create-display-name"]')!, '星澜')
      })
      act(() => {
        container.querySelector('[data-testid="agent-create-avatar-upload"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="avatar-preset-icon-orbit"]')!.click()
      })
      expect(
        container
          .querySelector('[data-testid="agent-create-avatar-preview"]')!
          .querySelector('[data-avatar-icon="orbit"]'),
      ).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="agent-create-submit"]')!.click()
        await flushMicrotasks()
      })
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          displayName: '星澜',
          avatar: 'icon:orbit',
        }),
      )

      // 4. UserPersonasView: create form exposes ? tooltip + AvatarPickerPopover
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-user-personas"]')!.click()
        await flushMicrotasks()
      })
      const openCreateBtn =
        container.querySelector('[data-testid="user-persona-create-btn"]') ??
        container.querySelector('[data-testid="user-persona-empty-create-btn"]')
      act(() => {
        openCreateBtn!.click()
      })
      expect(container.querySelector('[data-testid="user-persona-slug-help"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="user-persona-avatar-upload"]')!.click()
      })
      expect(container.querySelector('[data-testid="user-persona-avatar-popover"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="avatar-preset-icon-sparkles"]')!.click()
      })
      expect(container.querySelector('[data-testid="user-persona-avatar-popover"]')).toBeNull()
    })
  })

  it('UX-7.9 regressions: memory inline edit hides duplicate read-only text, raw files drawer fixes read-only vs close affordance, and SOUL.md debounces + serializes saves', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'zh' })

      // 1. Partner memories: clicking Edit hides read-only body text (zero duplicate content) and drawer shows quiet status + close button
      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'memories' },
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      const firstItem = container
        .querySelectorAll('article')
        .find(el => el.getAttribute('data-testid')?.startsWith('memory-item-'))!
      expect(firstItem).toBeDefined()
      const editBtn = firstItem
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.memories.action.edit'))!
      act(() => {
        editBtn.click()
      })
      // While editing, no read-only <p> body remains alongside the <textarea>
      expect(firstItem.querySelector('textarea')).not.toBeNull()
      expect(firstItem.querySelector('p')).toBeNull()

      // Cancel edit and open Raw Files drawer
      const cancelBtn = firstItem
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.common.cancel'))!
      act(() => {
        cancelBtn.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-inspect-files-btn"]')!.click()
        await flushMicrotasks()
      })
      const drawer = doc.body.querySelector('[data-testid="memory-files-drawer"]')
      expect(drawer).not.toBeNull()
      expect(drawer!.querySelector('[data-testid="memory-drawer-close"]')).not.toBeNull()
      expect(drawer!.textContent).toContain(tZh('memoryPage.common.readOnly'))
      // Scope distinction label renders for files
      expect(drawer!.textContent).toContain(tZh('memoryPage.memories.filesDrawer.scope.agent'))
      act(() => {
        drawer!.querySelector('[data-testid="memory-drawer-close"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="memory-files-drawer"]')).toBeNull()

      // 2. Shared memories: inline edit also hides duplicate read-only body text
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks()
      })
      const sharedItem = container
        .querySelectorAll('article')
        .find(el => el.getAttribute('data-testid')?.startsWith('shared-fact-m_'))!
      expect(sharedItem).toBeDefined()
      const sharedEditBtn = sharedItem
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.memories.action.edit'))!
      act(() => {
        sharedEditBtn.click()
      })
      expect(sharedItem.querySelector('textarea')).not.toBeNull()
      expect(sharedItem.querySelector('p')).toBeNull()
      const sharedCancelBtn = sharedItem
        .querySelectorAll('button')
        .find(b => b.textContent === tZh('memoryPage.common.cancel'))!
      act(() => {
        sharedCancelBtn.click()
      })

      // 3. Profile SOUL.md auto-flushes on unmount/tab switch with serialized calls
      const writeSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona')
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-agent-default"]')!.click()
        await flushMicrotasks()
      })
      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, '# Default Assistant — Auto Flushed on Tab Switch')
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(20)
      })
      expect(writeSpy).toHaveBeenCalledWith(
        'default',
        '# Default Assistant — Auto Flushed on Tab Switch',
      )
    })
  })

  it('UX-7.9 R1 concurrency regressions: cross-remount write order (P1-01), A->B->A intent (P2-01), external switch flush (P1-04), failure recovery (P1-07), cleared greeting (P2-02), shared drawer scope (P2-07), and UserPersonas Done guard (P2-05)', async () => {
    // 1. P1-01 & P2-01: Cross-remount serialization & A -> B (in-flight) -> A never drops A
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.profiles.updateProfile.bind(adapter.profiles)
      const callOrder: string[] = []
      let releaseFirst!: () => void
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve
      })
      let callCount = 0
      vi.spyOn(adapter.profiles, 'updateProfile').mockImplementation(async (id, patch) => {
        callCount += 1
        const name = patch.displayName ?? '(no-name)'
        callOrder.push(`start:${name}`)
        if (callCount === 1) {
          await firstGate
        }
        const res = await origUpdate(id, patch)
        callOrder.push(`end:${name}`)
        return res
      })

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

      // First edit ("First") is held in-flight; revert back to original "Default Assistant" (P2-01)
      const nameInput1 = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput1, 'First')
      })
      await act(async () => {
        blurElement(nameInput1)
        await flushMicrotasks()
      })
      // Switch to Memories tab (unmounts AgentProfileTab) and back (remounts AgentProfileTab)
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks()
      })
      // Issue third edit "Default Assistant" (reverting back to original A while First is still in flight!)
      const nameInput2 = container.querySelector('[data-testid="agent-profile-display-name"]')!
      expect(nameInput2.value).toBe('First')
      act(() => {
        changeInputValue(nameInput2, 'Default Assistant')
      })
      await act(async () => {
        blurElement(nameInput2)
        await flushMicrotasks()
      })

      // Second call MUST NOT start before First finishes (cross-remount serialization)
      expect(callOrder).toEqual(['start:First'])

      await act(async () => {
        releaseFirst()
        await flushMicrotasks(20)
      })
      expect(callOrder).toEqual([
        'start:First',
        'end:First',
        'start:Default Assistant',
        'end:Default Assistant',
      ])
    })

    // 2. P1-04: Switching to External + linking + leaving MUST NOT re-enqueue old managed draft
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origWrite = adapter.profiles.writeManagedPersona.bind(adapter.profiles)
      const ops: string[] = []
      let releaseManaged!: () => void
      const managedGate = new Promise<void>(resolve => {
        releaseManaged = resolve
      })
      vi.spyOn(adapter.profiles, 'writeManagedPersona').mockImplementation(async (id, text) => {
        ops.push(`managed:${text}`)
        await managedGate
        return origWrite(id, text)
      })
      const origLink = adapter.profiles.linkExternalPersona.bind(adapter.profiles)
      vi.spyOn(adapter.profiles, 'linkExternalPersona').mockImplementation(async (id, p) => {
        ops.push(`external:${p}`)
        return origLink(id, p)
      })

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

      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'manual draft')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks()
      })

      // Switch to external track, type path, blur, then switch away before managed finishes
      const extBtn = container
        .querySelector('[data-testid="agent-profile-persona-card"]')!
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('agentProfile.persona.modeExternal'))!
      act(() => {
        extBtn.click()
      })
      const extInput = container.querySelector('[data-testid="agent-persona-external-path"]')!
      act(() => {
        changeInputValue(extInput, '/requested.md')
      })
      await act(async () => {
        blurElement(extInput)
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks()
      })

      await act(async () => {
        releaseManaged()
        await flushMicrotasks(20)
      })
      expect(ops).toEqual(['managed:manual draft', 'external:/requested.md'])
    })

    // 3. P1-07 & P2-02: Failed background save is recovered on revisit; cleared greeting never resurrects
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      vi.spyOn(adapter.profiles, 'updateProfile').mockRejectedValueOnce(new Error('Disk full'))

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

      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Recovered Name')
      })
      // Switch away immediately -> flush fails while unmounted
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(20)
      })
      // Revisit profile -> failed draft and error MUST be recovered
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(20)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Recovered Name')
      expect(container.textContent).toContain('Disk full')

      // P2-02: Clear optional homeGreeting -> must NOT resurrect old greeting from prev spread
      const moreToggle = container
        .querySelector('[data-testid="agent-profile-tab"]')!
        .querySelectorAll('button[aria-expanded]')
        .find(b => b.textContent?.includes(tEn('agentProfile.moreToggle')))!
      act(() => {
        moreToggle.click()
      })
      const greetingInput = container.querySelector('[data-testid="agent-profile-home-greeting"]')!
      act(() => {
        changeInputValue(greetingInput, 'Temp greeting')
      })
      await act(async () => {
        blurElement(greetingInput)
        await flushMicrotasks(20)
      })
      expect(greetingInput.value).toBe('Temp greeting')
      act(() => {
        changeInputValue(greetingInput, '')
      })
      await act(async () => {
        blurElement(greetingInput)
        await flushMicrotasks(20)
      })
      expect(greetingInput.value).toBe('')
    })

    // 4. P2-07: Shared Memory raw files drawer only lists shared files (never default agent CORE.md)
    await withMountedDom(async ({ container, doc, root }) => {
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
      await act(async () => {
        container.querySelector('[data-testid="shared-inspect-files-btn"]')!.click()
        await flushMicrotasks()
      })
      const drawer = doc.body.querySelector('[data-testid="shared-files-drawer"]')
      expect(drawer).not.toBeNull()
      expect(drawer!.textContent).not.toContain('CORE.md')
      expect(drawer!.textContent).toContain('facts.md')
    })

    // 5. P2-05: UserPersonasView Done waits without discarding bio typed while waiting
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.profiles.updateUserPersona.bind(adapter.profiles)
      let releaseFirst!: () => void
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve
      })
      vi.spyOn(adapter.profiles, 'updateUserPersona').mockImplementationOnce(async (id, patch) => {
        await firstGate
        return origUpdate(id, patch)
      })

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
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="user-persona-name-input"]')!,
          'Architect Waiting',
        )
      })
      // Click Done while save is pending
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-done"]')!.click()
        await flushMicrotasks()
      })
      // User types a new bio while Done is awaiting the first save
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="user-persona-bio-input"]')!,
          'Typed while waiting',
        )
      })
      await act(async () => {
        releaseFirst()
        await flushMicrotasks(20)
      })
      // Form MUST remain open so the newly typed bio is NOT discarded
      expect(container.querySelector('[data-testid="user-persona-form"]')).not.toBeNull()
      expect(
        container.querySelector('[data-testid="user-persona-bio-input"]')!.value,
      ).toBe('Typed while waiting')
    })
  })

  it('[UX-7.9 R2] hardens coordinator remount sync, failed-draft precedence, SSE conflict suspension, same-source SHA, source switching, incarnation pruning, hydration fences, and UserPersonasView Done', async () => {
    // R2-P1-01: Untouched remount while background growth acceptance is in flight live-syncs & never clobbers on unmount
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origReview = adapter.memory.reviewGrowthProposal.bind(adapter.memory)
      const origGetProfile = adapter.profiles.getProfile.bind(adapter.profiles)
      const writeSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona')

      let releaseGrowth!: () => void
      const growthGate = new Promise<void>(resolve => {
        releaseGrowth = resolve
      })
      let growthCommitted = false

      vi.spyOn(adapter.memory, 'reviewGrowthProposal').mockImplementationOnce(async (id, opts) => {
        await growthGate
        growthCommitted = true
        return origReview(id, opts)
      })
      vi.spyOn(adapter.profiles, 'getProfile').mockImplementation(async (id, opts) => {
        const res = await origGetProfile(id, opts)
        return {
          ...res,
          personaContent: growthCommitted ? 'Accepted growth soul' : 'Original pre-growth soul',
        }
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      // Expand & accept growth suggestion, then switch away and remount while growth is still in flight
      act(() => {
        container.querySelector('[data-testid="agent-profile-growth-suggestions-toggle"]')!.click()
      })
      await act(async () => {
        const acceptBtn = container
          .querySelectorAll('button')
          .find(b => b.getAttribute('data-testid')?.startsWith('agent-growth-accept-'))!
        acceptBtn.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(15)
      })
      // New mount hydrated pre-growth soul; now growth finishes in background
      await act(async () => {
        releaseGrowth()
        await flushMicrotasks(25)
      })
      // Untouched remount MUST live-sync to accepted growth soul
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.value,
      ).toBe('Accepted growth soul')

      // Unmount new tab -> MUST NOT overwrite accepted growth soul with old pre-growth text
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(15)
      })
      expect(writeSpy).not.toHaveBeenCalled()
    })

    // R2-P1-02: Revert clears failedDraft + newer retry supersedes failedDraft + rollback clears failedDraft
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.profiles.updateProfile.bind(adapter.profiles)
      vi.spyOn(adapter.profiles, 'updateProfile').mockRejectedValueOnce(new Error('Name failed'))

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      const originalName = nameInput.value
      act(() => {
        changeInputValue(nameInput, 'Bad Name')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(15)
      })
      expect(container.textContent).toContain('Name failed')

      // Revert back to original name & blur -> failedDraft & error banner MUST clear
      act(() => {
        changeInputValue(nameInput, originalName)
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(15)
      })
      expect(container.textContent).not.toContain('Name failed')

      // Fail again, then retry with a newer pending save and remount mid-flight -> retry MUST beat old failedDraft
      vi.spyOn(adapter.profiles, 'updateProfile').mockRejectedValueOnce(new Error('Second fail'))
      act(() => {
        changeInputValue(nameInput, 'Failed V2')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(15)
      })
      let releaseRetry!: () => void
      const retryGate = new Promise<void>(resolve => {
        releaseRetry = resolve
      })
      vi.spyOn(adapter.profiles, 'updateProfile').mockImplementationOnce(async (id, patch) => {
        await retryGate
        return origUpdate(id, patch)
      })
      act(() => {
        changeInputValue(nameInput, 'Newer Retry V3')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      // Remount while retry V3 is still in flight
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(15)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Newer Retry V3')
      await act(async () => {
        releaseRetry()
        await flushMicrotasks(20)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Newer Retry V3')
    })

    // R2-P1-03: Growth acceptance preserves unresolved failed manual draft and shows conflict banner
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origGetProfile = adapter.profiles.getProfile.bind(adapter.profiles)
      vi.spyOn(adapter.profiles, 'writeManagedPersona').mockRejectedValueOnce(new Error('Write blocked'))
      let growthAccepted = false
      const origReview = adapter.memory.reviewGrowthProposal.bind(adapter.memory)
      vi.spyOn(adapter.memory, 'reviewGrowthProposal').mockImplementationOnce(async (id, opts) => {
        growthAccepted = true
        return origReview(id, opts)
      })
      vi.spyOn(adapter.profiles, 'getProfile').mockImplementation(async (id, opts) => {
        const res = await origGetProfile(id, opts)
        return {
          ...res,
          personaContent: growthAccepted ? 'Growth server soul' : (res.personaContent ?? 'Initial soul'),
        }
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'My precious failed manual draft')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(15)
      })
      expect(container.textContent).toContain('Write blocked')

      // Accept growth suggestion -> MUST keep failed manual draft in editor & show conflict banner
      act(() => {
        container.querySelector('[data-testid="agent-profile-growth-suggestions-toggle"]')!.click()
      })
      await act(async () => {
        const acceptBtn = container
          .querySelectorAll('button')
          .find(b => b.getAttribute('data-testid')?.startsWith('agent-growth-accept-'))!
        acceptBtn.click()
        await flushMicrotasks(20)
      })
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.value,
      ).toBe('My precious failed manual draft')
      expect(
        container.querySelector('[data-testid="agent-profile-external-conflict"]'),
      ).not.toBeNull()
    })

    // R2-P1-04 (a, b, c) & R2-P1-05: Blur keeps conflict suspended; name save doesn't mask persona SHA conflict;
    // typing C during B vs remote D still suspends; same-source contentSha256 triggers conflict + forwards expectedBaseSha256
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const baseState = adapter.state.getSnapshot()
      let currentState = {
        ...baseState,
        profiles: baseState.profiles.map(p =>
          p.agentId === 'default'
            ? {
                ...p,
                updatedAt: '2026-12-24T10:00:00.000Z',
                personaStatus: {
                  state: 'ready' as const,
                  targetFilePath: 'agents/default/SOUL.md',
                  charCount: 12,
                  contentSha256: 'sha-v1',
                },
              }
            : p,
        ),
      }
      const stateListeners = new Set<() => void>()
      const emitCustomState = (next: typeof currentState) => {
        currentState = next
        for (const fn of [...stateListeners]) fn()
      }
      const wrappedAdapter: ApsisMemoryPageAdapter = {
        ...adapter,
        state: {
          getSnapshot: () => currentState,
          subscribe: fn => {
            stateListeners.add(fn)
            return () => stateListeners.delete(fn)
          },
        },
        profiles: {
          ...adapter.profiles,
          getProfile: async (id, opts) => {
            const res = await adapter.profiles.getProfile(id, opts)
            const snapP = currentState.profiles.find(p => p.agentId === id)
            return {
              ...res,
              profile: snapP ? { ...res.profile, ...snapP } : res.profile,
            }
          },
        },
      }

      const updateSpy = vi.spyOn(wrappedAdapter.profiles, 'updateProfile')
      const writePersonaSpy = vi.spyOn(wrappedAdapter.profiles, 'writeManagedPersona')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter: wrappedAdapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      // R2-P1-04a: Local edit + remote SSE update -> conflict banner -> blur MUST NOT overwrite remote value
      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Local Draft Name')
      })
      await act(async () => {
        emitCustomState({
          ...currentState,
          profiles: currentState.profiles.map(p =>
            p.agentId === 'default'
              ? { ...p, displayName: 'Remote Authoritative Name', updatedAt: '2026-12-24T10:01:00.000Z' }
              : p,
          ),
        })
        await flushMicrotasks(15)
      })
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()
      updateSpy.mockClear()
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(15)
      })
      expect(updateSpy).not.toHaveBeenCalled()

      // Reload clears conflict cleanly
      await act(async () => {
        container.querySelector('[data-testid="agent-profile-external-conflict-reload"]')!.click()
        await flushMicrotasks(15)
      })
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).toBeNull()

      // R2-P1-04b & R2-P1-05: In-flight name save does NOT mask concurrent managed SOUL.md contentSha256 change
      let releaseNameSave!: () => void
      const nameSaveGate = new Promise<void>(resolve => {
        releaseNameSave = resolve
      })
      updateSpy.mockImplementationOnce(async (id, patch) => {
        await nameSaveGate
        return {
          ...currentState.profiles.find(p => p.agentId === id)!,
          ...patch,
          displayName: patch.displayName ?? 'Remote Authoritative Name',
          updatedAt: '2026-12-24T10:02:00.000Z',
        }
      })

      act(() => {
        changeInputValue(nameInput, 'Saving B')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      // User also types C into name while B is in flight, AND edits persona locally
      act(() => {
        changeInputValue(nameInput, 'Typed C While B In Flight')
      })
      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Local dirty soul')
      })
      // Remote tab updates BOTH name to D (updatedAt newer than B) AND managed SOUL.md sha -> sha-v2
      await act(async () => {
        emitCustomState({
          ...currentState,
          profiles: currentState.profiles.map(p =>
            p.agentId === 'default'
              ? {
                  ...p,
                  displayName: 'Remote D',
                  updatedAt: '2026-12-24T10:03:00.000Z',
                  personaStatus: {
                    state: 'ready' as const,
                    targetFilePath: 'agents/default/SOUL.md',
                    charCount: 20,
                    contentSha256: 'sha-v2',
                  },
                }
              : p,
          ),
        })
        await flushMicrotasks(10)
      })
      // Even while name save B is still in flight, same-source contentSha256 change MUST trigger conflict!
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()

      // Release B (older updatedAt than Remote D) -> R2-P1-04c MUST keep displayName conflict-suspended so C doesn't clobber D on blur!
      await act(async () => {
        releaseNameSave()
        await flushMicrotasks(20)
      })
      updateSpy.mockClear()
      writePersonaSpy.mockClear()
      await act(async () => {
        blurElement(nameInput)
        blurElement(editor)
        await flushMicrotasks(15)
      })
      expect(updateSpy).not.toHaveBeenCalled()
      expect(writePersonaSpy).not.toHaveBeenCalled()

      // After explicit reload, saving managed persona forwards expectedBaseSha256 ('sha-v2')
      await act(async () => {
        container.querySelector('[data-testid="agent-profile-external-conflict-reload"]')!.click()
        await flushMicrotasks(15)
      })
      act(() => {
        changeInputValue(editor, 'Fresh post-reload soul')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(20)
      })
      expect(writePersonaSpy).toHaveBeenCalledWith('default', 'Fresh post-reload soul', {
        expectedBaseSha256: 'sha-v2',
      })
    })

    // R2-P1-06: Clicking already-selected Managed tab or peeking External without linking does NOT drop queued managed write
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origWrite = adapter.profiles.writeManagedPersona.bind(adapter.profiles)
      const origUpdate = adapter.profiles.updateProfile.bind(adapter.profiles)
      let releaseName!: () => void
      const nameGate = new Promise<void>(resolve => {
        releaseName = resolve
      })
      vi.spyOn(adapter.profiles, 'updateProfile').mockImplementationOnce(async (id, patch) => {
        await nameGate
        return origUpdate(id, patch)
      })
      const writeSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona').mockImplementation(origWrite)

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      // Block queue with name save, then queue a managed persona save behind it
      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Queue Blocker')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Queued managed text')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(5)
      })

      // Click already-selected Managed tab, peek at External tab without linking, and click Managed back
      const radios = Array.from(
        container
          .querySelector('[data-testid="agent-profile-persona-card"]')!
          .querySelectorAll('button[role="radio"]'),
      )
      const managedBtn = radios.find(b => b.textContent === tEn('agentProfile.persona.modeManaged'))!
      const externalBtn = radios.find(b => b.textContent === tEn('agentProfile.persona.modeExternal'))!
      act(() => {
        managedBtn.click()
        externalBtn.click()
        managedBtn.click()
      })

      await act(async () => {
        releaseName()
        await flushMicrotasks(25)
      })
      expect(writeSpy).toHaveBeenCalledWith('default', 'Queued managed text')
    })

    // R2-P1-07: Recreating a purged slug with new createdAt does NOT inherit stale failedDraft
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const baseState = adapter.state.getSnapshot()
      let currentState = {
        ...baseState,
        profiles: [
          ...baseState.profiles,
          {
            agentId: 'reborn',
            displayName: 'Old Reborn',
            createdAt: '2026-12-24T01:00:00.000Z',
            updatedAt: '2026-12-24T01:00:00.000Z',
          },
        ],
      }
      const listeners = new Set<() => void>()
      const emitState = (next: typeof currentState) => {
        currentState = next
        for (const fn of [...listeners]) fn()
      }
      const wrappedAdapter: ApsisMemoryPageAdapter = {
        ...adapter,
        state: {
          getSnapshot: () => currentState,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        profiles: {
          ...adapter.profiles,
          getProfile: async id => {
            const p = currentState.profiles.find(x => x.agentId === id) ?? currentState.profiles[0]!
            return { profile: p, personaContent: '' }
          },
          updateProfile: async () => {
            throw new Error('Old incarnation fail')
          },
        },
      }

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter: wrappedAdapter,
            initialSelection: { kind: 'agent', agentId: 'reborn', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Stale Old Draft')
      })
      // Switch away so unmount flushes and records failure for incarnation #1
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(20)
      })

      // Externally recreate 'reborn' with a new createdAt (without intermediate removal) -> incarnation key changes!
      await act(async () => {
        emitState({
          ...currentState,
          profiles: currentState.profiles.map(p =>
            p.agentId === 'reborn'
              ? {
                  ...p,
                  displayName: 'Fresh Reborn',
                  createdAt: '2026-12-24T02:00:00.000Z',
                  updatedAt: '2026-12-24T02:00:00.000Z',
                }
              : p,
          ),
        })
        await flushMicrotasks(10)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(20)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Fresh Reborn')
      expect(container.textContent).not.toContain('Old incarnation fail')
    })

    // R2-P2-01: Inputs remain disabled until initial detail finishes hydrating
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origGetProfile = adapter.profiles.getProfile.bind(adapter.profiles)
      let releaseLoad!: () => void
      const loadGate = new Promise<void>(resolve => {
        releaseLoad = resolve
      })
      vi.spyOn(adapter.profiles, 'getProfile').mockImplementationOnce(async (id, opts) => {
        await loadGate
        return origGetProfile(id, opts)
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(5)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.hasAttribute('disabled'),
      ).toBe(true)
      await act(async () => {
        releaseLoad()
        await flushMicrotasks(20)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.hasAttribute('disabled'),
      ).toBe(false)
    })

    // R2-P2-03 & R2-P2-04: UserPersonasView reverting failed edit clears failedDraft so Done closes;
    // selecting preset avatar while Done waits keeps form open
    await withMountedDom(async ({ container, doc, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.profiles.updateUserPersona.bind(adapter.profiles)
      vi.spyOn(adapter.profiles, 'updateUserPersona').mockRejectedValueOnce(new Error('Persona err'))

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'user-personas' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      const nameInput = container.querySelector('[data-testid="user-persona-name-input"]')!
      const origName = nameInput.value
      act(() => {
        changeInputValue(nameInput, 'Failing Persona Name')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(15)
      })
      expect(container.querySelector('[data-testid="user-persona-form-error"]')).not.toBeNull()

      // Revert back to original confirmed name -> Done MUST clear failedDraft and close cleanly!
      act(() => {
        changeInputValue(nameInput, origName)
      })
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-done"]')!.click()
        await flushMicrotasks(20)
      })
      expect(container.querySelector('[data-testid="user-persona-form"]')).toBeNull()

      // R2-P2-04: Reopen, queue a slow save, click Done, pick a preset avatar while Done waits -> form MUST stay open
      let releaseSlow!: () => void
      const slowGate = new Promise<void>(resolve => {
        releaseSlow = resolve
      })
      vi.spyOn(adapter.profiles, 'updateUserPersona').mockImplementationOnce(async (id, patch) => {
        await slowGate
        return origUpdate(id, patch)
      })

      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="user-persona-name-input"]')!,
          'Slow Architect',
        )
      })
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-done"]')!.click()
        await flushMicrotasks(5)
      })
      // Open avatar picker and select a preset while Done is awaiting slowGate
      act(() => {
        container.querySelector('[data-testid="user-persona-avatar-upload"]')!.click()
      })
      const presetBtn = doc.body
        .querySelectorAll('button')
        .find(b => b.getAttribute('data-testid')?.startsWith('avatar-preset-icon-'))
      expect(presetBtn).toBeDefined()
      act(() => {
        presetBtn!.click()
      })
      await act(async () => {
        releaseSlow()
        await flushMicrotasks(25)
      })
      expect(container.querySelector('[data-testid="user-persona-form"]')).not.toBeNull()
    })
  })

  it('[UX-7.9 R3] verifies failed-link recovery, intermediate ACK preservation, epoch/dequeue conflict guards, persistent remount conflicts, strict slot identity, forced-reload disable, and UserPersonasView R3 invariants', async () => {
    // R3-P1-01: Failed external link does NOT brick managed editor saves after switching back to Managed
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      vi.spyOn(adapter.profiles, 'linkExternalPersona').mockRejectedValueOnce(new Error('File not found'))
      const writeSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona')

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const radios = Array.from(
        container
          .querySelector('[data-testid="agent-profile-persona-card"]')!
          .querySelectorAll('button[role="radio"]'),
      )
      const extBtn = radios.find(b => b.textContent === tEn('agentProfile.persona.modeExternal'))!
      const managedBtn = radios.find(b => b.textContent === tEn('agentProfile.persona.modeManaged'))!

      act(() => {
        extBtn.click()
      })
      const extInput = container.querySelector('[data-testid="agent-persona-external-path"]')!
      act(() => {
        changeInputValue(extInput, '/missing.md')
      })
      await act(async () => {
        blurElement(extInput)
        await flushMicrotasks(15)
      })
      expect(container.textContent).toContain('File not found')

      // Clear path, switch back to Managed, edit M and blur -> MUST save M!
      act(() => {
        changeInputValue(extInput, '')
        managedBtn.click()
      })
      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Recovered Managed M')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(20)
      })
      expect(writeSpy).toHaveBeenCalledWith('default', 'Recovered Managed M')
    })

    // R3-P1-02: Intermediate ACK of B while C is queued never rewrites remounted editor back to B
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origWrite = adapter.profiles.writeManagedPersona.bind(adapter.profiles)
      const writes: string[] = []
      let releaseB!: () => void
      let releaseC!: () => void
      const gateB = new Promise<void>(r => {
        releaseB = r
      })
      const gateC = new Promise<void>(r => {
        releaseC = r
      })
      vi.spyOn(adapter.profiles, 'writeManagedPersona').mockImplementation(async (id, text) => {
        writes.push(text)
        if (text === 'Body B') await gateB
        if (text === 'Body C') await gateC
        return origWrite(id, text)
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Body B')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(5)
      })
      act(() => {
        changeInputValue(editor, 'Body C')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(5)
      })

      // Switch away & back while B and C are pending
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(15)
      })
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.value,
      ).toBe('Body C')

      // Release B -> editor MUST remain Body C (not overwritten to B!)
      await act(async () => {
        releaseB()
        await flushMicrotasks(15)
      })
      const editorAfterB = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      expect(editorAfterB.value).toBe('Body C')
      await act(async () => {
        blurElement(editorAfterB)
        releaseC()
        await flushMicrotasks(25)
      })
      expect(writes).toEqual(['Body B', 'Body C'])
    })

    // R3-P1-03 & R3-P1-04: Queued M behind in-flight growth G is blocked by personaEpoch & conflict survives remount!
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origReview = adapter.memory.reviewGrowthProposal.bind(adapter.memory)
      const origGetProfile = adapter.profiles.getProfile.bind(adapter.profiles)
      const writeSpy = vi.spyOn(adapter.profiles, 'writeManagedPersona')

      let releaseGrowth!: () => void
      const growthGate = new Promise<void>(r => {
        releaseGrowth = r
      })
      let growthDone = false
      vi.spyOn(adapter.memory, 'reviewGrowthProposal').mockImplementationOnce(async (id, opts) => {
        await growthGate
        growthDone = true
        return origReview(id, opts)
      })
      vi.spyOn(adapter.profiles, 'getProfile').mockImplementation(async (id, opts) => {
        const res = await origGetProfile(id, opts)
        return {
          ...res,
          personaContent: growthDone ? 'Growth G' : 'Base A',
          profile: {
            ...res.profile,
            personaStatus: {
              state: 'ready' as const,
              targetFilePath: 'agents/default/SOUL.md',
              charCount: growthDone ? 8 : 6,
              contentSha256: growthDone ? 'sha-G' : 'sha-A',
            },
          },
        }
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      // Start growth accept, remount, edit M based on A and blur so M queues behind growth
      act(() => {
        container.querySelector('[data-testid="agent-profile-growth-suggestions-toggle"]')!.click()
      })
      await act(async () => {
        container
          .querySelectorAll('button')
          .find(b => b.getAttribute('data-testid')?.startsWith('agent-growth-accept-'))!
          .click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(15)
      })
      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Queued Draft M')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(5)
      })

      // Release growth -> M MUST NOT call writeManagedPersona, and conflict banner MUST appear
      await act(async () => {
        releaseGrowth()
        await flushMicrotasks(30)
      })
      expect(writeSpy).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()

      // R3-P1-04: Switch away and remount -> M AND conflict banner MUST survive, and blur MUST NOT overwrite G!
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(10)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(20)
      })
      const editorAfterRemount = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      expect(editorAfterRemount.value).toBe('Queued Draft M')
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()
      await act(async () => {
        blurElement(editorAfterRemount)
        await flushMicrotasks(15)
      })
      expect(writeSpy).not.toHaveBeenCalled()
    })

    // R3-P1-05 & R3-P1-10: Queued C behind B is blocked at dequeue when remote D arrives; forced Reload disables inputs!
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const baseState = adapter.state.getSnapshot()
      let currentState = {
        ...baseState,
        profiles: baseState.profiles.map(p =>
          p.agentId === 'default' ? { ...p, updatedAt: '2026-12-24T10:00:00.000Z' } : p,
        ),
      }
      const listeners = new Set<() => void>()
      const emitCustomState = (next: typeof currentState) => {
        currentState = next
        for (const fn of [...listeners]) fn()
      }
      const sentNames: string[] = []
      let releaseB!: () => void
      const gateB = new Promise<void>(r => {
        releaseB = r
      })
      let holdReload = false
      let releaseReload!: () => void
      const reloadGate = new Promise<void>(r => {
        releaseReload = r
      })

      const wrappedAdapter: ApsisMemoryPageAdapter = {
        ...adapter,
        state: {
          getSnapshot: () => currentState,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        profiles: {
          ...adapter.profiles,
          getProfile: async (id, opts) => {
            if (holdReload) await reloadGate
            const res = await adapter.profiles.getProfile(id, opts)
            const snapP = currentState.profiles.find(p => p.agentId === id)
            return { ...res, profile: snapP ? { ...res.profile, ...snapP } : res.profile }
          },
          updateProfile: async (id, patch) => {
            if (patch.displayName) sentNames.push(patch.displayName)
            if (patch.displayName === 'Name B') await gateB
            return {
              ...currentState.profiles.find(p => p.agentId === id)!,
              ...patch,
              displayName: patch.displayName ?? 'Assistant',
              updatedAt: '2026-12-24T10:01:00.000Z',
            }
          },
        },
      }

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter: wrappedAdapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      // Save B (delayed), then type C and blur BEFORE B returns -> C is queued behind B!
      act(() => {
        changeInputValue(nameInput, 'Name B')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      act(() => {
        changeInputValue(nameInput, 'Name C')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      // Remote D arrives with newer updatedAt than B
      await act(async () => {
        emitCustomState({
          ...currentState,
          profiles: currentState.profiles.map(p =>
            p.agentId === 'default'
              ? { ...p, displayName: 'Remote D', updatedAt: '2026-12-24T10:05:00.000Z' }
              : p,
          ),
        })
        await flushMicrotasks(5)
      })
      // Release B -> B detects conflict with D and queued C MUST NOT be sent!
      await act(async () => {
        releaseB()
        await flushMicrotasks(25)
      })
      expect(sentNames).toEqual(['Name B'])
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()

      // R3-P1-10: Clicking Reload disables inputs while getProfile is in flight!
      holdReload = true
      await act(async () => {
        container.querySelector('[data-testid="agent-profile-external-conflict-reload"]')!.click()
        await flushMicrotasks(5)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.hasAttribute('disabled'),
      ).toBe(true)
      await act(async () => {
        releaseReload()
        await flushMicrotasks(20)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.hasAttribute('disabled'),
      ).toBe(false)
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Remote D')
    })

    // R3-P2-03: Reverting failed managed persona edit back to original clears error banner across remounts
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      vi.spyOn(adapter.profiles, 'writeManagedPersona').mockRejectedValueOnce(new Error('Soul save err'))

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      const origContent = editor.value
      act(() => {
        changeInputValue(editor, 'Broken draft')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(15)
      })
      expect(container.textContent).toContain('Soul save err')

      // Revert back to original -> error MUST clear and NOT return on remount!
      act(() => {
        changeInputValue(editor, origContent)
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(15)
      })
      expect(container.textContent).not.toContain('Soul save err')
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(15)
      })
      expect(container.textContent).not.toContain('Soul save err')
    })

    // R3-P1-08 & R3-P1-09: UserPersonasView newer C beats failed B on remount, and editing only bio never submits untouched displayName
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.profiles.updateUserPersona.bind(adapter.profiles)
      const patches: Array<{ id: string; patch: Record<string, unknown> }> = []
      let failB!: () => void
      let releaseC!: () => void
      const gateB = new Promise<void>((_, rej) => {
        failB = () => rej(new Error('B failed'))
      })
      const gateC = new Promise<void>(r => {
        releaseC = r
      })
      vi.spyOn(adapter.profiles, 'updateUserPersona').mockImplementation(async (id, patch) => {
        patches.push({ id, patch: { ...patch } })
        if (patch.displayName === 'Name B') {
          await gateB
        }
        if (patch.displayName === 'Name C') {
          await gateC
        }
        return origUpdate(id, patch)
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'user-personas' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      const nameInput = container.querySelector('[data-testid="user-persona-name-input"]')!
      act(() => {
        changeInputValue(nameInput, 'Name B')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      act(() => {
        changeInputValue(nameInput, 'Name C')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      // Switch away to Shared Memories (full unmount) while B fails and C stays pending
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        failB()
        await flushMicrotasks(15)
      })
      // Return to User Personas and reopen architect -> MUST display newer queued 'Name C', NOT failed 'Name B'
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-user-personas"]')!.click()
        await flushMicrotasks(10)
      })
      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="user-persona-name-input"]')!.value,
      ).toBe('Name C')
      await act(async () => {
        releaseC()
        await flushMicrotasks(25)
      })
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-done"]')!.click()
        await flushMicrotasks(20)
      })
      // Never rolls back to Name B!
      expect(patches.map(p => p.patch.displayName).filter(Boolean)).toEqual(['Name B', 'Name C'])

      // R3-P1-09: Remote rename of architect + only editing bio twice never submits untouched displayName!
      patches.length = 0
      vi.spyOn(adapter.profiles, 'updateUserPersona').mockImplementation(async (id, patch) => {
        patches.push({ id, patch: { ...patch } })
        const res = await origUpdate(id, patch)
        return { ...res, displayName: 'OTHER WINDOW' }
      })
      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      const bioInput = container.querySelector('[data-testid="user-persona-bio-input"]')!
      act(() => {
        changeInputValue(bioInput, 'Bio v1')
      })
      await act(async () => {
        blurElement(bioInput)
        await flushMicrotasks(15)
      })
      act(() => {
        changeInputValue(bioInput, 'Bio v2')
      })
      await act(async () => {
        blurElement(bioInput)
        await flushMicrotasks(15)
      })
      await act(async () => {
        container.querySelector('[data-testid="user-persona-form-done"]')!.click()
        await flushMicrotasks(20)
      })
      expect(patches.every(p => p.patch.displayName === undefined)).toBe(true)
    })
  })

  it('[UX-7.9 R4] enforces failed-draft base SHA promotion, forced-reload queue invalidation, external-link editor lock, and persona queued-bio failure preservation', async () => {
    // R4-P1-01: Failed managed draft B based on sha-A does NOT inherit remote sha-D after remount
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      let serverContent = 'Body A'
      let serverSha = 'a'.repeat(64)
      const origGet = adapter.profiles.getProfile.bind(adapter.profiles)
      vi.spyOn(adapter.profiles, 'getProfile').mockImplementation(async (id, opts) => {
        const res = await origGet(id, opts)
        return {
          ...res,
          personaContent: serverContent,
          profile: {
            ...res.profile,
            personaStatus: {
              state: 'ready' as const,
              targetFilePath: 'agents/default/SOUL.md',
              charCount: serverContent.length,
              contentSha256: serverSha,
            },
          },
        }
      })
      const writeSpy = vi
        .spyOn(adapter.profiles, 'writeManagedPersona')
        .mockRejectedValueOnce(new Error('Network down'))
        .mockRejectedValueOnce(new Error('Network down on unmount'))

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Failed Draft B')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(15)
      })
      // Switch away; remote updates to D with sha-D
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-memories"]')!.click()
        await flushMicrotasks(10)
      })
      serverContent = 'Remote D'
      serverSha = 'd'.repeat(64)

      // Return -> MUST promote Failed Draft B to conflict state (never blur-submit with sha-D!)
      await act(async () => {
        container.querySelector('[data-testid="memory-tab-profile"]')!.click()
        await flushMicrotasks(20)
      })
      const editorAfter = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      expect(editorAfter.value).toBe('Failed Draft B')
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()
      writeSpy.mockClear()
      await act(async () => {
        blurElement(editorAfter)
        await flushMicrotasks(15)
      })
      expect(writeSpy).not.toHaveBeenCalled()
    })

    // R4-P1-06: Forced Reload invalidates earlier queued C behind in-flight persona B
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const baseState = adapter.state.getSnapshot()
      let currentState = {
        ...baseState,
        profiles: baseState.profiles.map(p =>
          p.agentId === 'default' ? { ...p, updatedAt: '2026-12-24T10:00:00.000Z' } : p,
        ),
      }
      const listeners = new Set<() => void>()
      const emitCustomState = (next: typeof currentState) => {
        currentState = next
        for (const fn of [...listeners]) fn()
      }
      let releasePersonaB!: () => void
      const personaGate = new Promise<void>(r => {
        releasePersonaB = r
      })
      const origWrite = adapter.profiles.writeManagedPersona.bind(adapter.profiles)
      const updateSpy = vi.fn(async (id: string, patch: Record<string, unknown>) => ({
        ...currentState.profiles.find(p => p.agentId === id)!,
        ...patch,
        displayName: String(patch.displayName ?? 'Assistant'),
        updatedAt: '2026-12-24T10:01:00.000Z',
      }))

      const wrappedAdapter: ApsisMemoryPageAdapter = {
        ...adapter,
        state: {
          getSnapshot: () => currentState,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        profiles: {
          ...adapter.profiles,
          getProfile: async (id, opts) => {
            const res = await adapter.profiles.getProfile(id, opts)
            const snapP = currentState.profiles.find(p => p.agentId === id)
            return { ...res, profile: snapP ? { ...res.profile, ...snapP } : res.profile }
          },
          writeManagedPersona: async (id, text) => {
            await personaGate
            return origWrite(id, text)
          },
          updateProfile: updateSpy,
        },
      }

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter: wrappedAdapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      // Block queue with managed persona B, queue name C behind it
      const editor = container.querySelector('[data-testid="agent-persona-managed-editor"]')!
      act(() => {
        changeInputValue(editor, 'Blocking B')
      })
      await act(async () => {
        blurElement(editor)
        await flushMicrotasks(5)
      })
      const nameInput = container.querySelector('[data-testid="agent-profile-display-name"]')!
      act(() => {
        changeInputValue(nameInput, 'Queued Name C')
      })
      await act(async () => {
        blurElement(nameInput)
        await flushMicrotasks(5)
      })
      // Remote updates name to D -> triggers conflict banner -> user clicks Forced Reload
      await act(async () => {
        emitCustomState({
          ...currentState,
          profiles: currentState.profiles.map(p =>
            p.agentId === 'default'
              ? { ...p, displayName: 'Remote D', updatedAt: '2026-12-24T10:05:00.000Z' }
              : p,
          ),
        })
        await flushMicrotasks(10)
      })
      expect(container.querySelector('[data-testid="agent-profile-external-conflict"]')).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="agent-profile-external-conflict-reload"]')!.click()
        await flushMicrotasks(15)
      })
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Remote D')
      // Release B -> pre-reload queued C MUST NOT fire!
      await act(async () => {
        releasePersonaB()
        await flushMicrotasks(25)
      })
      expect(updateSpy).not.toHaveBeenCalled()
      expect(
        container.querySelector('[data-testid="agent-profile-display-name"]')!.value,
      ).toBe('Remote D')
    })

    // R4-P1-08: External link in flight disables managed persona editor so user cannot lose edits
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origLink = adapter.profiles.linkExternalPersona.bind(adapter.profiles)
      let releaseLink!: () => void
      const linkGate = new Promise<void>(r => {
        releaseLink = r
      })
      vi.spyOn(adapter.profiles, 'linkExternalPersona').mockImplementationOnce(async (id, path) => {
        await linkGate
        return origLink(id, path)
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'agent', agentId: 'default', tab: 'profile' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })
      const radios = Array.from(
        container
          .querySelector('[data-testid="agent-profile-persona-card"]')!
          .querySelectorAll('button[role="radio"]'),
      )
      const extBtn = radios.find(b => b.textContent === tEn('agentProfile.persona.modeExternal'))!
      const managedBtn = radios.find(b => b.textContent === tEn('agentProfile.persona.modeManaged'))!
      act(() => {
        extBtn.click()
      })
      const extInput = container.querySelector('[data-testid="agent-persona-external-path"]')!
      act(() => {
        changeInputValue(extInput, '/linked.md')
      })
      await act(async () => {
        blurElement(extInput)
        await flushMicrotasks(5)
      })
      act(() => {
        managedBtn.click()
      })
      expect(
        container.querySelector('[data-testid="agent-persona-managed-editor"]')!.hasAttribute('disabled'),
      ).toBe(true)
      await act(async () => {
        releaseLink()
        await flushMicrotasks(20)
      })
    })

    // R4-P1-09: UserPersonasView failed displayName B is preserved when another field bio Y is still queued
    await withMountedDom(async ({ container, root, changeInputValue, blurElement }) => {
      const adapter = makeMemoryAdapter({ initialLocale: 'en' })
      const origUpdate = adapter.profiles.updateUserPersona.bind(adapter.profiles)
      let failB!: () => void
      let releaseY!: () => void
      const gateB = new Promise<void>((_, rej) => {
        failB = () => rej(new Error('Name B fail'))
      })
      const gateY = new Promise<void>(r => {
        releaseY = r
      })
      vi.spyOn(adapter.profiles, 'updateUserPersona').mockImplementation(async (id, patch) => {
        if (patch.displayName === 'Failed Name B') await gateB
        if (patch.bio === 'Queued Bio Y') await gateY
        return origUpdate(id, patch)
      })

      await act(async () => {
        root.render(
          createElement(ApsisMemoryPage, {
            adapter,
            initialSelection: { kind: 'user-personas' },
            t: tEn,
          }),
        )
        await flushMicrotasks(15)
      })

      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="user-persona-name-input"]')!,
          'Failed Name B',
        )
      })
      await act(async () => {
        blurElement(container.querySelector('[data-testid="user-persona-name-input"]')!)
        await flushMicrotasks(5)
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="user-persona-bio-input"]')!,
          'Queued Bio Y',
        )
      })
      await act(async () => {
        blurElement(container.querySelector('[data-testid="user-persona-bio-input"]')!)
        await flushMicrotasks(5)
      })
      // Unmount while B fails and Y stays pending
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-shared"]')!.click()
        await flushMicrotasks(5)
      })
      await act(async () => {
        failB()
        await flushMicrotasks(15)
      })
      // Return & reopen architect -> MUST show 'Failed Name B' (NOT confirmed 'Architect') and 'Queued Bio Y'!
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-user-personas"]')!.click()
        await flushMicrotasks(10)
      })
      act(() => {
        container.querySelector('[data-testid="user-persona-edit-architect"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="user-persona-name-input"]')!.value,
      ).toBe('Failed Name B')
      expect(
        container.querySelector('[data-testid="user-persona-bio-input"]')!.value,
      ).toBe('Queued Bio Y')
      await act(async () => {
        releaseY()
        await flushMicrotasks(20)
      })
    })
  })
})
