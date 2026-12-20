import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('virtual:apsis-styles', () => ({
  apsisStyles: [],
  registerStyle: () => undefined,
  mountApsisStyles: () => () => undefined,
}))

import { BrowserPreviewTab } from '../src/client/BrowserPreviewTab.js'
import { createBrowserTranslator } from '../src/client/i18n.js'
import {
  BROWSER_API_PATHS,
  type BrowserFrameEvent,
  type BrowserPublicSnapshot,
  type BrowserUiActionRequest,
} from '../src/types.js'

function makeSnapshot(overrides: Partial<BrowserPublicSnapshot> = {}): BrowserPublicSnapshot {
  return {
    status: 'running',
    mode: 'headless',
    enabled: true,
    activeTabId: 'tab-1',
    url: 'https://example.com/',
    title: 'Example Domain',
    viewport: { width: 1280, height: 800 },
    tabs: [{ id: 'tab-1', title: 'Example Domain', url: 'https://example.com/', active: true }],
    pausedForHuman: false,
    pauseReason: null,
    idleTimeoutMs: 15 * 60_000,
    idleExpiresAt: Date.now() + 15 * 60_000,
    customCdpConfigured: false,
    executableLabel: 'Chrome',
    lastFrameSeq: 1,
    lastActivityAt: Date.now(),
    error: null,
    ...overrides,
  }
}

interface FakeEventLike {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  preventDefault(): void
  stopPropagation(): void
  [key: string]: unknown
}

function createFakeEvent(
  type: string,
  init: Record<string, unknown> = {},
): FakeEventLike {
  const evt: FakeEventLike = {
    type,
    bubbles: init.bubbles !== false,
    cancelable: init.cancelable !== false,
    defaultPrevented: false,
    propagationStopped: false,
    target: null,
    currentTarget: null,
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true
    },
    stopPropagation() {
      this.propagationStopped = true
    },
    ...init,
  }
  return evt
}

function createInteractiveDom() {
  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument | null = null
    private readonly listeners = new Map<string, Set<(e: FakeEventLike) => void>>()

    constructor(nodeType: number, doc: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = doc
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
      if (idx < 0) return this.appendChild(child)
      child.parentNode = this
      this.childNodes.splice(idx, 0, child)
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
    contains(other: unknown): boolean {
      let cur = other as FakeNode | null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    addEventListener(type: string, fn: (e: FakeEventLike) => void): void {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (e: FakeEventLike) => void): void {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(event: FakeEventLike): boolean {
      event.target = this
      let cur: FakeNode | null = this
      while (cur) {
        event.currentTarget = cur
        const set = cur.listeners.get(event.type)
        if (set) {
          for (const fn of [...set]) {
            fn(event)
          }
        }
        if (!event.bubbles || event.propagationStopped) break
        cur = cur.parentNode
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
    get data() {
      return this.nodeValue
    }
    set data(v: string) {
      this.nodeValue = String(v)
    }
    get textContent() {
      return this.nodeValue
    }
    set textContent(v: string) {
      this.nodeValue = String(v)
    }
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly nodeName: string
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml'
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, unknown> = {}
    private _value = ''
    private readonly ieListeners = new Map<string, Set<(e: FakeEventLike) => void>>()
    oninput: unknown = null
    onchange: unknown = null
    capturedPointerIds = new Set<number>()
    rect = { left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400 }

    constructor(tagName: string, doc: FakeDocument) {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
    }
    attachEvent(name: string, fn: (e: FakeEventLike) => void): void {
      let set = this.ieListeners.get(name)
      if (!set) {
        set = new Set()
        this.ieListeners.set(name, set)
      }
      set.add(fn)
    }
    detachEvent(name: string, fn: (e: FakeEventLike) => void): void {
      this.ieListeners.get(name)?.delete(fn)
    }
    emitPropertyChange(propertyName: string): void {
      const set = this.ieListeners.get('onpropertychange')
      if (!set) return
      const evt = createFakeEvent('propertychange', {
        bubbles: true,
        propertyName,
        target: this,
      })
      for (const fn of [...set]) fn(evt)
    }
    get type() {
      return this.attributes.get('type') ?? 'text'
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
    }
    get value() {
      return this._value
    }
    set value(v: string) {
      this._value = String(v)
      this.attributes.set('value', this._value)
    }
    get defaultValue() {
      return this._value
    }
    set defaultValue(v: string) {
      this._value = String(v)
    }
    get className() {
      return this.attributes.get('class') ?? ''
    }
    set className(v: string) {
      this.attributes.set('class', String(v))
    }
    get disabled() {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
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
      if (name === 'oninput') this.oninput = () => {}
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
    getBoundingClientRect() {
      return this.rect
    }
    setPointerCapture(pointerId: number): void {
      this.capturedPointerIds.add(pointerId)
    }
    releasePointerCapture(pointerId: number): void {
      this.capturedPointerIds.delete(pointerId)
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
    }
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    querySelectorAll(selector: string): FakeElement[] {
      const results: FakeElement[] = []
      const attrMatch = /^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/.exec(selector.trim())
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            const matched = attrMatch
              ? attrMatch[2] !== undefined
                ? child.getAttribute(attrMatch[1]!) === attrMatch[2]
                : child.hasAttribute(attrMatch[1]!)
              : child.tagName.toLowerCase() === selector.trim().toLowerCase()
            if (matched) results.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return results
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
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
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLIFrameElement: class {},
        SVGElement: FakeElement,
        getSelection: () => ({
          anchorNode: null,
          anchorOffset: 0,
          focusNode: null,
          focusOffset: 0,
        }),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }
    }
    createElement(tag: string) {
      return new FakeElement(tag, this)
    }
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag, this)
    }
    createTextNode(text: string) {
      return new FakeText(text, this)
    }
    createComment(text: string) {
      return new FakeText(text, this)
    }
  }

  const doc = new FakeDocument()
  return { doc, win: doc.defaultView, FakeElement }
}

class FakeEventSource {
  static latest: FakeEventSource | null = null
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  private readonly listeners = new Map<string, Set<(ev: { data: string }) => void>>()

  constructor(_url: string, _init?: unknown) {
    FakeEventSource.latest = this
  }
  addEventListener(type: string, fn: (ev: { data: string }) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }
  emit(type: string, data: unknown): void {
    const payload = { data: JSON.stringify(data) }
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(payload)
    }
  }
  close(): void {
    this.listeners.clear()
  }
}

let activeCleanup: (() => void) | null = null
afterEach(() => {
  activeCleanup?.()
  activeCleanup = null
  FakeEventSource.latest = null
  vi.useRealTimers()
})

async function mountPreview(options: {
  initialSnapshot: BrowserPublicSnapshot
  onAction: (
    req: BrowserUiActionRequest,
  ) =>
    | { ok: boolean; snapshot?: BrowserPublicSnapshot; error?: string; summary?: string }
    | Promise<{ ok: boolean; snapshot?: BrowserPublicSnapshot; error?: string; summary?: string }>
}) {
  const dom = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWin = g.window
  const prevDoc = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevES = g.EventSource
  const prevHTMLEl = g.HTMLElement
  const prevEl = g.Element
  const prevInput = g.HTMLInputElement
  const prevIFrame = g.HTMLIFrameElement
  const prevNode = g.Node

  g.window = dom.win
  g.document = dom.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.EventSource = FakeEventSource
  g.HTMLElement = dom.FakeElement
  g.Element = dom.FakeElement
  g.HTMLInputElement = dom.FakeElement
  g.HTMLIFrameElement = (dom.win as { HTMLIFrameElement: unknown }).HTMLIFrameElement
  g.Node = (dom.win as { Node: unknown }).Node

  const container = dom.doc.createElement('div')
  dom.doc.body.appendChild(container)
  const root: Root = createRoot(container as unknown as Element)

  const postedActions: BrowserUiActionRequest[] = []
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === BROWSER_API_PATHS.snapshot) {
      return new Response(JSON.stringify(options.initialSnapshot), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const req = JSON.parse(String(init?.body ?? '{}')) as BrowserUiActionRequest
    postedActions.push(req)
    const result = await options.onAction(req)
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  activeCleanup = () => {
    act(() => {
      root.unmount()
    })
    g.window = prevWin
    g.document = prevDoc
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.EventSource = prevES
    g.HTMLElement = prevHTMLEl
    g.Element = prevEl
    g.HTMLInputElement = prevInput
    g.HTMLIFrameElement = prevIFrame
    g.Node = prevNode
  }

  await act(async () => {
    root.render(
      createElement(BrowserPreviewTab, {
        t: createBrowserTranslator(undefined, 'zh'),
        fetchFn,
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
  })

  return { container, postedActions, dom }
}

describe('@apsis-ai/browser UX-4 Round 2 Codex interactive regressions', () => {
  it('P1-01, P2-10, P2-11, P2-15: fires keyboard/paste strictly once via IME input, derives real double-click & safe drag capture, and isolates 100% wheel scrolling', async () => {
    const runningSnap = makeSnapshot({ status: 'running' })
    const { container, postedActions } = await mountPreview({
      initialSnapshot: runningSnap,
      onAction: () => ({ ok: true, snapshot: runningSnap }),
    })

    // Deliver a live frame so the interactive <img> mounts
    const frame: BrowserFrameEvent = {
      seq: 2,
      mime: 'image/jpeg',
      data: 'ZmFrZQ==',
      width: 1280,
      height: 800,
      ts: Date.now(),
    }
    await act(async () => {
      FakeEventSource.latest?.emit('frame', frame)
      await Promise.resolve()
    })

    const imeInput = container.querySelector('[data-apsis-browser-ime="true"]')!
    const img = container.querySelector('img')!
    expect(imeInput).not.toBeNull()
    expect(img).not.toBeNull()

    // P1-01: Focusing the hidden IME input (just like clicking the canvas) and dispatching keydown & paste
    // MUST send strictly 1 action each (zero bubbling duplicate between imeInput and stage!)
    postedActions.length = 0
    await act(async () => {
      imeInput.focus()
      imeInput.dispatchEvent(createFakeEvent('keydown', { key: 'a', bubbles: true }))
      imeInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true }))
      imeInput.dispatchEvent(createFakeEvent('keydown', { key: 'Backspace', bubbles: true }))
      imeInput.dispatchEvent(
        createFakeEvent('paste', {
          bubbles: true,
          clipboardData: { getData: () => '中文' },
        }),
      )
      await Promise.resolve()
    })
    expect(postedActions).toEqual([
      { action: 'typeText', text: 'a' },
      { action: 'keyPress', key: 'Enter' },
      { action: 'keyPress', key: 'Backspace' },
      { action: 'typeText', text: '中文' },
    ])

    // P2-10 & R2-01: Two standard W3C pointer taps (`detail: 0`) MUST emit clickCount [1, 2]
    // even when normal `lostpointercapture` fires after `pointerup` AND first click triggers `running -> paused_for_human`!
    postedActions.length = 0
    await act(async () => {
      img.dispatchEvent(createFakeEvent('pointerdown', { pointerId: 1, button: 0, detail: 0, clientX: 100, clientY: 100 }))
      img.dispatchEvent(createFakeEvent('pointerup', { pointerId: 1, button: 0, detail: 0, clientX: 100, clientY: 100 }))
      img.dispatchEvent(createFakeEvent('lostpointercapture', { pointerId: 1 }))
      FakeEventSource.latest?.emit('snapshot', makeSnapshot({ status: 'paused_for_human', pausedForHuman: true }))
      await Promise.resolve()
      img.dispatchEvent(createFakeEvent('pointerdown', { pointerId: 1, button: 0, detail: 0, clientX: 101, clientY: 100 }))
      img.dispatchEvent(createFakeEvent('pointerup', { pointerId: 1, button: 0, detail: 0, clientX: 101, clientY: 100 }))
      img.dispatchEvent(createFakeEvent('lostpointercapture', { pointerId: 1 }))
      await Promise.resolve()
    })
    expect(postedActions.filter(a => a.action === 'clickAt').map(a => (a as { clickCount?: number }).clickCount)).toEqual([1, 2])

    // P2-11 (client): Pointer 1 cancels, Pointer 2 releases -> ZERO cross-pointer drag emitted!
    postedActions.length = 0
    await act(async () => {
      img.dispatchEvent(createFakeEvent('pointerdown', { pointerId: 1, button: 0, clientX: 50, clientY: 50 }))
      img.dispatchEvent(createFakeEvent('pointercancel', { pointerId: 1 }))
      img.dispatchEvent(createFakeEvent('pointerup', { pointerId: 2, button: 0, clientX: 250, clientY: 250 }))
      await Promise.resolve()
    })
    expect(postedActions).toEqual([])

    // P2-15: Switch to 100% zoom -> plain wheel prevents local default scroll (`defaultPrevented === true`) & forwards remote scroll;
    // Alt+Wheel leaves local scroll untouched (`defaultPrevented === false`) & sends ZERO remote scroll!
    vi.useFakeTimers()
    const actualBtn = container.querySelector('[data-apsis-browser-zoom-btn="actual"]')!
    await act(async () => {
      actualBtn.click()
      await Promise.resolve()
    })

    postedActions.length = 0
    const plainWheel = createFakeEvent('wheel', {
      clientX: 200,
      clientY: 200,
      deltaX: 0,
      deltaY: 120,
      altKey: false,
      cancelable: true,
    })
    await act(async () => {
      img.dispatchEvent(plainWheel)
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(plainWheel.defaultPrevented).toBe(true)
    expect(postedActions.some(a => a.action === 'scroll')).toBe(true)

    postedActions.length = 0
    const altWheel = createFakeEvent('wheel', {
      clientX: 200,
      clientY: 200,
      deltaX: 0,
      deltaY: 120,
      altKey: true,
      cancelable: true,
    })
    await act(async () => {
      img.dispatchEvent(altWheel)
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(altWheel.defaultPrevented).toBe(false)
    expect(postedActions).toEqual([])

    // Baseline wheel-buffer hygiene: switching tabs within 60ms cancels pending wheel scroll from old tab!
    postedActions.length = 0
    await act(async () => {
      img.dispatchEvent(
        createFakeEvent('wheel', {
          clientX: 200,
          clientY: 200,
          deltaX: 0,
          deltaY: 90,
          altKey: false,
          cancelable: true,
        }),
      )
      await vi.advanceTimersByTimeAsync(15)
    })
    await act(async () => {
      FakeEventSource.latest?.emit(
        'snapshot',
        makeSnapshot({
          status: 'running',
          activeTabId: 'tab-2',
          tabs: [
            { id: 'tab-1', title: 'One', url: 'https://example.com/', active: false },
            { id: 'tab-2', title: 'Two', url: 'https://example.org/', active: true },
          ],
        }),
      )
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(postedActions).toEqual([])
  })

  it('P2-13: preserves submitted URL across launch failure so Retry retries original target and shows CDP probe results in error view', async () => {
    const idleSnap = makeSnapshot({
      status: 'idle',
      url: '',
      title: '',
      tabs: [],
      activeTabId: null,
      customCdpConfigured: true,
    })
    const errorSnap = makeSnapshot({
      status: 'error',
      url: '',
      title: '',
      tabs: [],
      activeTabId: null,
      customCdpConfigured: true,
      error: 'Browser launch failed',
    })

    const { container, postedActions } = await mountPreview({
      initialSnapshot: idleSnap,
      onAction: req => {
        if (req.action === 'navigate') {
          return { ok: false, snapshot: errorSnap, error: 'Browser launch failed' }
        }
        if (req.action === 'testRemoteCdp') {
          return { ok: true, snapshot: errorSnap, summary: 'Chrome/136 ready' }
        }
        return { ok: true, snapshot: errorSnap }
      },
    })

    const urlInput = container.querySelector('input')!
    const form = container.querySelector('form')!
    const valueSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(urlInput), 'value')!.set!
    await act(async () => {
      urlInput.focus()
      const tracker = (urlInput as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
      const prev = urlInput.value
      valueSetter.call(urlInput, 'example.org')
      if (tracker) tracker.setValue(prev)
      urlInput.emitPropertyChange('value')
      urlInput.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
      urlInput.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    await act(async () => {
      form.dispatchEvent(createFakeEvent('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(postedActions[0]).toEqual({ action: 'navigate', url: 'https://example.org' })
    expect(container.querySelector('[data-apsis-browser-preview="error"]')).not.toBeNull()

    // Click Retry -> MUST retry `https://example.org`, NOT `about:blank`!
    const retryBtn = container.querySelector('[data-apsis-browser-action="retry-launch"]')!
    await act(async () => {
      retryBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(postedActions[1]).toEqual({ action: 'navigate', url: 'https://example.org' })

    // Click Test Remote CDP in error view -> MUST render visible probe success banner!
    const buttons = container.querySelectorAll('button')
    const cdpBtn = buttons.find(b => b.textContent.includes('CDP'))!
    await act(async () => {
      cdpBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const probeBanner = container.querySelector('[data-apsis-browser-cdp-probe="ok"]')
    expect(probeBanner).not.toBeNull()
    expect(probeBanner?.textContent).toContain('Chrome/136 ready')

    // R2-09: Reset browser -> open blank page fails -> clicking Retry MUST retry `about:blank`, NOT stale `example.org`!
    const resetBtn = container.querySelector('[data-apsis-browser-action="reset-browser"]')!
    await act(async () => {
      resetBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      FakeEventSource.latest?.emit('snapshot', idleSnap)
      await Promise.resolve()
    })
    const openBlankBtn = container.querySelector('[data-apsis-browser-action="open-blank"]')!
    expect(openBlankBtn).not.toBeNull()
    await act(async () => {
      openBlankBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const retryBlankBtn = container.querySelector('[data-apsis-browser-action="retry-launch"]')!
    await act(async () => {
      retryBlankBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const navHistory = postedActions
      .filter(a => a.action === 'navigate')
      .map(a => (a as { url: string }).url)
    expect(navHistory).toEqual([
      'https://example.org',
      'https://example.org',
      'about:blank',
      'about:blank',
    ])
  })

  it('R3 wheel-during-tab-switch: pauses old-frame wheel forwarding while selectTab request is in flight', async () => {
    vi.useFakeTimers()
    const tab1Snap = makeSnapshot({
      status: 'running',
      activeTabId: 'tab-1',
      tabs: [
        { id: 'tab-1', title: 'Tab One', url: 'https://example.com/1', active: true },
        { id: 'tab-2', title: 'Tab Two', url: 'https://example.org/2', active: false },
      ],
    })
    const tab2Snap = makeSnapshot({
      status: 'running',
      activeTabId: 'tab-2',
      url: 'https://example.org/2',
      title: 'Tab Two',
      lastFrameSeq: 4,
      tabs: [
        { id: 'tab-1', title: 'Tab One', url: 'https://example.com/1', active: false },
        { id: 'tab-2', title: 'Tab Two', url: 'https://example.org/2', active: true },
      ],
    })

    let resolveTabSwitch:
      | ((val: { ok: boolean; snapshot: BrowserPublicSnapshot }) => void)
      | null = null
    let currentSnap = tab1Snap

    const { container, postedActions } = await mountPreview({
      initialSnapshot: tab1Snap,
      onAction: req => {
        if (req.action === 'selectTab') {
          return new Promise(resolve => {
            resolveTabSwitch = val => {
              currentSnap = val.snapshot
              resolve(val)
            }
          })
        }
        if (req.action === 'closeTab') {
          currentSnap = makeSnapshot({
            status: 'running',
            activeTabId: 'tab-2',
            url: 'https://example.org/2',
            title: 'Tab Two',
            lastFrameSeq: 4,
            tabs: [{ id: 'tab-2', title: 'Tab Two', url: 'https://example.org/2', active: true }],
          })
          return { ok: true, snapshot: currentSnap }
        }
        return { ok: true, snapshot: currentSnap }
      },
    })

    await act(async () => {
      FakeEventSource.latest?.emit('frame', {
        seq: 2,
        mime: 'image/jpeg',
        data: 'ZmFrZQ==',
        width: 1280,
        height: 800,
        ts: Date.now(),
      })
      await Promise.resolve()
    })

    const img = container.querySelector('img')!
    const tabButtons = container.querySelectorAll('button')
    const tab2Btn = tabButtons.find(b => b.textContent.includes('Tab Two'))!
    expect(tab2Btn).not.toBeNull()

    // 1. Click to switch to tab-2 (request stays in flight)
    postedActions.length = 0
    await act(async () => {
      tab2Btn.click()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(postedActions).toEqual([{ action: 'selectTab', tabId: 'tab-2' }])

    // 2. While selectTab is in flight, old tab emits stale `seq=3` AND wheel fires on old frame -> ZERO scroll!
    await act(async () => {
      FakeEventSource.latest?.emit('frame', {
        seq: 3,
        mime: 'image/jpeg',
        data: 'ZmFrZS1vbGQz',
        width: 1280,
        height: 800,
        ts: Date.now(),
      })
      await Promise.resolve()
    })
    const wheelEvt = createFakeEvent('wheel', {
      clientX: 200,
      clientY: 200,
      deltaX: 0,
      deltaY: 120,
      altKey: false,
      cancelable: true,
    })
    await act(async () => {
      img.dispatchEvent(wheelEvt)
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(wheelEvt.defaultPrevented).toBe(true)
    expect(postedActions.some(a => a.action === 'scroll')).toBe(false)

    // 3. Complete selectTab with `lastFrameSeq: 4` BEFORE `seq: 4` arrives:
    // stale `seq: 3` from old tab MUST NOT prematurely lift the guard!
    await act(async () => {
      resolveTabSwitch?.({ ok: true, snapshot: tab2Snap })
      await Promise.resolve()
    })
    await act(async () => {
      img.dispatchEvent(
        createFakeEvent('wheel', {
          clientX: 200,
          clientY: 200,
          deltaX: 0,
          deltaY: 140,
          altKey: false,
          cancelable: true,
        }),
      )
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(postedActions.some(a => a.action === 'scroll')).toBe(false)

    // 4. Once fresh SSE frame (`seq: 4`) for tab-2 arrives, wheel forwarding resumes immediately!
    await act(async () => {
      FakeEventSource.latest?.emit('frame', {
        seq: 4,
        mime: 'image/jpeg',
        data: 'ZmFrZS10YWIy',
        width: 1280,
        height: 800,
        ts: Date.now(),
      })
      await Promise.resolve()
    })
    await act(async () => {
      img.dispatchEvent(
        createFakeEvent('wheel', {
          clientX: 200,
          clientY: 200,
          deltaX: 0,
          deltaY: 100,
          altKey: false,
          cancelable: true,
        }),
      )
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(postedActions.some(a => a.action === 'scroll')).toBe(true)

    // 5. Closing an INACTIVE background tab (`tab-1` while `tab-2` is active) MUST NOT freeze wheel for 1.5s!
    postedActions.length = 0
    const closeBtns = container.querySelectorAll('button').filter(b => b.textContent.trim() === '×')
    expect(closeBtns.length).toBeGreaterThanOrEqual(2)
    await act(async () => {
      closeBtns[0]!.click()
      await Promise.resolve()
    })
    expect(postedActions).toContainEqual({ action: 'closeTab', tabId: 'tab-1' })
    await act(async () => {
      img.dispatchEvent(
        createFakeEvent('wheel', {
          clientX: 200,
          clientY: 200,
          deltaX: 0,
          deltaY: 90,
          altKey: false,
          cancelable: true,
        }),
      )
      await vi.advanceTimersByTimeAsync(80)
    })
    expect(postedActions.some(a => a.action === 'scroll')).toBe(true)
  })
})
