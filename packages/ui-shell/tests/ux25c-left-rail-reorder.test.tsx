import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAtlasUniverseModel } from '../src/client/atlas/index.js'
import { ApsisWindowSillHome } from '../src/client/home/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { ApsisLeftRail, type NavigationCharacterItem } from '../src/client/navigation/index.js'
import { ApsisAutomationPage } from '../src/client/automation/index.js'
import { createMockSettingsAdapter } from '../src/client/settings/index.js'

const tZh = createShellTranslator('zh')

function createPointerDom() {
  interface FakeEvent {
    type: string
    bubbles: boolean
    cancelable: boolean
    defaultPrevented: boolean
    propagationStopped: boolean
    target: unknown
    currentTarget: unknown
    relatedTarget: unknown
    key?: string
    altKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    shiftKey?: boolean
    button?: number
    buttons?: number
    pointerId?: number
    pointerType?: string
    clientX?: number
    clientY?: number
    preventDefault(): void
    stopPropagation(): void
    stopImmediatePropagation(): void
  }

  function createFakeEvent(
    type: string,
    init?: Partial<Omit<FakeEvent, 'type' | 'preventDefault' | 'stopPropagation' | 'stopImmediatePropagation'>>,
  ): FakeEvent {
    const evt: FakeEvent = {
      type,
      bubbles: init?.bubbles ?? false,
      cancelable: init?.cancelable ?? false,
      defaultPrevented: false,
      propagationStopped: false,
      target: null,
      currentTarget: null,
      relatedTarget: init?.relatedTarget ?? null,
      key: init?.key,
      altKey: init?.altKey ?? false,
      ctrlKey: init?.ctrlKey ?? false,
      metaKey: init?.metaKey ?? false,
      shiftKey: init?.shiftKey ?? false,
      button: init?.button ?? 0,
      ...(init?.buttons !== undefined ? { buttons: init.buttons } : {}),
      pointerId: init?.pointerId ?? 1,
      pointerType: init?.pointerType ?? 'mouse',
      clientX: init?.clientX ?? 0,
      clientY: init?.clientY ?? 0,
      preventDefault() {
        if (evt.cancelable) evt.defaultPrevented = true
      },
      stopPropagation() {
        evt.propagationStopped = true
      },
      stopImmediatePropagation() {
        evt.propagationStopped = true
      },
    }
    return evt
  }

  function matchSingleSelector(el: FakeElement, sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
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
        rest = rest.slice(closeIdx + 1)
        const eqIdx = body.indexOf('=')
        if (eqIdx === -1) {
          if (!el.hasAttribute(body.trim())) return false
        } else {
          const name = body.slice(0, eqIdx).trim()
          const rawVal = body.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '')
          if (el.getAttribute(name) !== rawVal) return false
        }
      } else {
        return false
      }
    }
    return true
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeElement | null = null
    readonly childNodes: FakeNode[] = []
    ownerDocument: FakeDocument
    constructor(nodeType: number, ownerDocument: FakeDocument) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
    }
    get parentElement(): FakeElement | null {
      return this.parentNode
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
    }
    contains(other: unknown): boolean {
      if (other === this) return true
      let cur = (other as FakeNode | null)?.parentNode ?? null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
  }

  class FakeTextNode extends FakeNode {
    nodeValue: string
    constructor(text: string, ownerDocument: FakeDocument) {
      super(3, ownerDocument)
      this.nodeValue = text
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
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml'
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, unknown> = {
      setProperty(prop: string, val: string) {
        this[prop] = val
      },
      removeProperty(prop: string) {
        delete this[prop]
      },
    }
    private readonly listeners = new Map<string, Array<{ fn: (e: FakeEvent) => void; capture: boolean }>>()
    private rectOverride: { top: number; left: number; width: number; height: number } | null = null
    className = ''
    tabIndex = 0
    disabled = false
    draggable = true
    offsetTop = 0
    value = ''
    defaultValue = ''
    selected = false
    defaultSelected = false
    checked = false
    defaultChecked = false
    type = ''
    multiple = false

    constructor(tagName: string, ownerDocument: FakeDocument) {
      super(1, ownerDocument)
      this.tagName = tagName.toUpperCase()
    }

    get options(): FakeElement[] {
      return this.querySelectorAll('option')
    }

    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
    }

    setRect(rect: { top: number; left: number; width: number; height: number }): void {
      this.rectOverride = rect
      this.offsetTop = rect.top
    }

    getBoundingClientRect() {
      const r = this.rectOverride ?? { top: 0, left: 0, width: 44, height: 44 }
      let dy = 0
      const tf = typeof this.style.transform === 'string' ? this.style.transform : ''
      const m = /translate3d\([^,]+,\s*([-\d.]+)px/i.exec(tf)
      if (m?.[1]) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) dy = parsed
      }
      return {
        top: r.top + dy,
        left: r.left,
        width: r.width,
        height: r.height,
        right: r.left + r.width,
        bottom: r.top + dy + r.height,
      }
    }

    setPointerCapture(_pointerId: number): void {}
    releasePointerCapture(_pointerId: number): void {}

    get textContent(): string {
      return this.childNodes
        .map(n => (n instanceof FakeTextNode ? n.nodeValue : n instanceof FakeElement ? n.textContent : ''))
        .join('')
    }

    set textContent(v: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes.length = 0
      if (v) this.appendChild(new FakeTextNode(String(v), this.ownerDocument))
    }

    appendChild<T extends FakeNode>(node: T): T {
      if (node.parentNode) node.parentNode.removeChild(node)
      node.parentNode = this
      this.childNodes.push(node)
      return node
    }

    insertBefore<T extends FakeNode>(node: T, before: FakeNode | null): T {
      if (!before) return this.appendChild(node)
      if (node.parentNode) node.parentNode.removeChild(node)
      const idx = this.childNodes.indexOf(before)
      if (idx === -1) return this.appendChild(node)
      node.parentNode = this
      this.childNodes.splice(idx, 0, node)
      return node
    }

    removeChild<T extends FakeNode>(node: T): T {
      const idx = this.childNodes.indexOf(node)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        node.parentNode = null
      }
      return node
    }

    setAttribute(name: string, value: string): void {
      const val = String(value)
      if (name === 'class') this.className = val
      if (name === 'draggable') this.draggable = val !== 'false'
      if (name === 'value') this.value = val
      this.attributes.set(name, val)
    }

    getAttribute(name: string): string | null {
      if (name === 'class') return this.className || null
      return this.attributes.get(name) ?? null
    }

    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }

    removeAttribute(name: string): void {
      if (name === 'class') this.className = ''
      this.attributes.delete(name)
    }

    addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = this.listeners.get(type) ?? []
      list.push({ fn, capture })
      this.listeners.set(type, list)
    }

    removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = this.listeners.get(type)
      if (!list) return
      const idx = list.findIndex(item => item.fn === fn && item.capture === capture)
      if (idx >= 0) list.splice(idx, 1)
    }

    attachEvent(): void {}
    detachEvent(): void {}

    focus(): void {
      this.ownerDocument.activeElement = this
    }

    dispatchEvent(evt: FakeEvent): boolean {
      const path: FakeElement[] = []
      let cur: FakeElement | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      evt.target = this
      for (const listener of [...(this.ownerDocument.listeners.get(evt.type) ?? [])]) {
        if (listener.capture && !evt.propagationStopped) {
          evt.currentTarget = this.ownerDocument
          listener.fn(evt)
        }
      }
      for (let i = path.length - 1; i >= 0 && !evt.propagationStopped; i -= 1) {
        const node = path[i]!
        for (const listener of [...(node.listeners.get(evt.type) ?? [])]) {
          if (listener.capture && !evt.propagationStopped) {
            evt.currentTarget = node
            listener.fn(evt)
          }
        }
      }
      for (let i = 0; i < path.length && !evt.propagationStopped; i += 1) {
        const node = path[i]!
        for (const listener of [...(node.listeners.get(evt.type) ?? [])]) {
          if (!listener.capture && !evt.propagationStopped) {
            evt.currentTarget = node
            listener.fn(evt)
          }
        }
        if (!evt.bubbles) break
      }
      if (evt.bubbles && !evt.propagationStopped) {
        for (const listener of [...(this.ownerDocument.listeners.get(evt.type) ?? [])]) {
          if (!listener.capture && !evt.propagationStopped) {
            evt.currentTarget = this.ownerDocument
            listener.fn(evt)
          }
        }
      }
      return !evt.defaultPrevented
    }

    querySelectorAll(selector: string): FakeElement[] {
      const out: FakeElement[] = []
      const visit = (node: FakeElement): void => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchSingleSelector(child, selector)) out.push(child)
            visit(child)
          }
        }
      }
      visit(this)
      return out
    }

    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  class FakeDocument {
    readonly nodeType = 9
    readonly body: FakeElement
    readonly documentElement: FakeElement
    activeElement: FakeElement | null = null
    readonly listeners = new Map<string, Array<{ fn: (e: FakeEvent) => void; capture: boolean }>>()
    defaultView: unknown = null

    constructor() {
      this.documentElement = new FakeElement('html', this)
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.body)
    }

    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this)
    }

    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this)
    }

    createTextNode(text: string): FakeTextNode {
      return new FakeTextNode(text, this)
    }

    addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = this.listeners.get(type) ?? []
      list.push({ fn, capture })
      this.listeners.set(type, list)
    }

    removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = this.listeners.get(type)
      if (!list) return
      const idx = list.findIndex(item => item.fn === fn && item.capture === capture)
      if (idx >= 0) list.splice(idx, 1)
    }

    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }

    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  const doc = new FakeDocument()
  const winListeners = new Map<string, Array<{ fn: (e: FakeEvent) => void; capture: boolean }>>()
  const win = {
    document: doc,
    innerWidth: 1600,
    innerHeight: 900,
    HTMLElement: FakeElement,
    HTMLIFrameElement: class {},
    Node: FakeNode,
    Element: FakeElement,
    Event: class {},
    navigator: { userAgent: 'node' },
    getSelection: () => null,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = winListeners.get(type) ?? []
      list.push({ fn, capture })
      winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = winListeners.get(type)
      if (!list) return
      const idx = list.findIndex(item => item.fn === fn && item.capture === capture)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent(evt: FakeEvent): boolean {
      const list = [...(winListeners.get(evt.type) ?? [])]
      for (const listener of list) {
        if (listener.capture && !evt.propagationStopped) {
          evt.currentTarget = win
          listener.fn(evt)
        }
      }
      for (const listener of list) {
        if (!listener.capture && !evt.propagationStopped) {
          evt.currentTarget = win
          listener.fn(evt)
        }
      }
      return !evt.defaultPrevented
    },
  }
  doc.defaultView = win

  return { doc, win, createFakeEvent }
}

const SAMPLE_CHARACTERS: readonly NavigationCharacterItem[] = [
  {
    agentId: 'default',
    displayName: 'Assistant',
    avatar: '/api/apsis/agents/avatars/default/avatar-1-abcd.png',
    accentColor: '#88C0D0',
    presence: 'awake',
    activeSessionCount: 1,
    runningSessionCount: 0,
    latestSessionId: 's_1',
  },
  {
    agentId: 'guzhou',
    displayName: '顾舟',
    accentColor: '#97B38B',
    presence: 'sleep',
    activeSessionCount: 0,
    runningSessionCount: 0,
    latestSessionId: null,
  },
  {
    agentId: 'liora',
    displayName: '洛洛',
    avatar: '/api/apsis/agents/avatars/liora/avatar-2-efgh.png',
    accentColor: '#D2C5AC',
    presence: 'awake',
    activeSessionCount: 2,
    runningSessionCount: 0,
    latestSessionId: 's_2',
  },
]

const g = globalThis as Record<string, unknown>
const savedGlobals = new Map<string, unknown>()
let activeCleanup: (() => void) | null = null

function installDom() {
  const dom = createPointerDom()
  for (const key of [
    'window',
    'document',
    'HTMLElement',
    'HTMLIFrameElement',
    'Node',
    'Element',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    if (!savedGlobals.has(key)) savedGlobals.set(key, g[key])
  }
  g.window = dom.win
  g.document = dom.doc
  g.HTMLElement = dom.win.HTMLElement
  g.HTMLIFrameElement = dom.win.HTMLIFrameElement
  g.Node = dom.win.Node
  g.Element = dom.win.Element
  g.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

afterEach(() => {
  activeCleanup?.()
  activeCleanup = null
  for (const [key, val] of savedGlobals.entries()) {
    if (val === undefined) delete g[key]
    else g[key] = val
  }
  savedGlobals.clear()
})

describe('UX-2.5C · Left-Rail Partner Drag Reordering, Hardening & Default-Partner Invariants', () => {
  it('1. Marks every uploaded avatar <img> element individually non-draggable on both Left Rail and Home Window Sill', () => {
    const railHtml = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        activeId: 'home',
        characters: SAMPLE_CHARACTERS,
        t: tZh,
      }),
    )
    const railImgs = [...railHtml.matchAll(/<img\b[^>]*>/g)]
    expect(railImgs.length).toBe(2)
    for (const m of railImgs) {
      expect(m[0]).toContain('draggable="false"')
    }

    const homeHtml = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        characters: SAMPLE_CHARACTERS,
        selectedAgentId: 'default',
        composerNode: createElement('div'),
        t: tZh,
      }),
    )
    const homeImgs = [...homeHtml.matchAll(/<img\b[^>]*>/g)]
    expect(homeImgs.length).toBeGreaterThanOrEqual(2)
    for (const m of homeImgs) {
      expect(m[0]).toContain('draggable="false"')
    }
  })

  it('2. Pointer drag suppresses real React hover, uses release clientY on pointerup, suppresses active click, and prevents dragstart', () => {
    const { doc, win, createFakeEvent } = installDom()
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    activeCleanup = () => {
      act(() => root.unmount())
    }

    const onReorder = vi.fn()
    const onSelectCharacter = vi.fn()
    const onRequestOpenDrawer = vi.fn()
    const onHoverCharacter = vi.fn()
    const onDragStateChange = vi.fn()

    act(() => {
      root.render(
        createElement(ApsisLeftRail, {
          activeId: 'character:default',
          characters: SAMPLE_CHARACTERS,
          onReorderCharacters: onReorder,
          onSelectCharacter,
          onRequestOpenDrawer,
          onHoverCharacter,
          onCharacterDragStateChange: onDragStateChange,
          t: tZh,
        }),
      )
    })

    const nav = doc.querySelector('[data-apsis-left-rail="true"]')!
    nav.setRect({ top: 40, left: 0, width: 56, height: 320 })
    const btn0 = doc.querySelector('[data-apsis-character-id="default"]')!
    const btn1 = doc.querySelector('[data-apsis-character-id="guzhou"]')!
    const btn2 = doc.querySelector('[data-apsis-character-id="liora"]')!
    btn0.setRect({ top: 100, left: 6, width: 44, height: 44 })
    btn1.setRect({ top: 150, left: 6, width: 44, height: 44 })
    btn2.setRect({ top: 200, left: 6, width: 44, height: 44 })

    // Verify delegated mouseenter/pointerover normally triggers onHoverCharacter BEFORE dragging
    act(() => {
      btn1.dispatchEvent(
        createFakeEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: 28,
          clientY: 172,
          relatedTarget: doc.body,
        }),
      )
    })
    expect(onHoverCharacter).toHaveBeenCalledWith('guzhou')
    onHoverCharacter.mockClear()

    // Native dragstart on avatar button must be prevented
    const dragStartEvt = createFakeEvent('dragstart', { bubbles: true, cancelable: true })
    act(() => {
      btn0.dispatchEvent(dragStartEvt)
    })
    expect(dragStartEvt.defaultPrevented).toBe(true)

    // Drag `default` from slot 0 (y=122) to slot 1 (y=172), then release directly at slot 2 (y=222) -> Codex #10
    act(() => {
      btn0.dispatchEvent(
        createFakeEvent('pointerdown', {
          bubbles: true,
          button: 0,
          buttons: 1,
          pointerId: 7,
          clientX: 28,
          clientY: 122,
        }),
      )
      win.dispatchEvent(
        createFakeEvent('pointermove', { pointerId: 7, buttons: 1, clientX: 28, clientY: 172 }),
      )
    })
    expect(onDragStateChange).toHaveBeenCalledWith(true)

    // Real React pointerover while dragging MUST NOT call onHoverCharacter
    act(() => {
      btn1.dispatchEvent(
        createFakeEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: 28,
          clientY: 172,
          relatedTarget: btn0,
        }),
      )
    })
    expect(onHoverCharacter).not.toHaveBeenCalled()

    // Release at slot 2 y=222 (different from last pointermove y=172) -> commits slot 2
    act(() => {
      win.dispatchEvent(
        createFakeEvent('pointerup', { pointerId: 7, buttons: 0, clientX: 28, clientY: 222 }),
      )
    })
    expect(onDragStateChange).toHaveBeenLastCalledWith(false)
    expect(onReorder).toHaveBeenCalledWith(['guzhou', 'liora', 'default'])

    // Post-drag click on the active character must suppress BOTH onRequestOpenDrawer and onSelectCharacter
    act(() => {
      btn0.dispatchEvent(createFakeEvent('click', { bubbles: true }))
    })
    expect(onRequestOpenDrawer).not.toHaveBeenCalled()
    expect(onSelectCharacter).not.toHaveBeenCalled()
  })

  it('3. Handles lostpointercapture, buttons===0, pointercancel immediate re-click, mid-drag roster change indicator resync & unmount notify', () => {
    const { doc, win, createFakeEvent } = installDom()
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    activeCleanup = () => {
      act(() => root.unmount())
    }

    const onReorder = vi.fn()
    const onRequestOpenDrawer = vi.fn()
    const onDragStateChange = vi.fn()

    const renderRail = (chars: readonly NavigationCharacterItem[]) => {
      act(() => {
        root.render(
          createElement(ApsisLeftRail, {
            activeId: 'character:default',
            characters: chars,
            onReorderCharacters: onReorder,
            onRequestOpenDrawer,
            onCharacterDragStateChange: onDragStateChange,
            t: tZh,
          }),
        )
      })
    }

    renderRail(SAMPLE_CHARACTERS)

    const nav = doc.querySelector('[data-apsis-left-rail="true"]')!
    nav.setRect({ top: 0, left: 0, width: 56, height: 320 })
    const btn0 = doc.querySelector('[data-apsis-character-id="default"]')!
    const btn1 = doc.querySelector('[data-apsis-character-id="guzhou"]')!
    const btn2 = doc.querySelector('[data-apsis-character-id="liora"]')!
    btn0.setRect({ top: 100, left: 6, width: 44, height: 44 })
    btn1.setRect({ top: 150, left: 6, width: 44, height: 44 })
    btn2.setRect({ top: 200, left: 6, width: 44, height: 44 })

    // A. Mouse move with buttons===0 after missed pointerup cancels drag instead of committing (Codex #8)
    act(() => {
      btn0.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 11, clientX: 28, clientY: 122 }),
      )
      win.dispatchEvent(createFakeEvent('pointermove', { pointerId: 11, buttons: 1, clientX: 28, clientY: 172 }))
      win.dispatchEvent(createFakeEvent('pointermove', { pointerId: 11, buttons: 0, clientX: 28, clientY: 222 }))
      win.dispatchEvent(createFakeEvent('pointerup', { pointerId: 11, buttons: 0, clientX: 28, clientY: 222 }))
    })
    expect(onReorder).not.toHaveBeenCalled()
    expect(onDragStateChange).toHaveBeenLastCalledWith(false)

    // B. pointercancel followed immediately by a fresh click MUST NOT swallow the fresh click (Codex #9)
    act(() => {
      btn0.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 12, clientX: 28, clientY: 122 }),
      )
      win.dispatchEvent(createFakeEvent('pointermove', { pointerId: 12, buttons: 1, clientX: 28, clientY: 172 }))
      win.dispatchEvent(createFakeEvent('pointercancel', { pointerId: 12 }))
      btn0.dispatchEvent(createFakeEvent('click', { bubbles: true }))
    })
    expect(onRequestOpenDrawer).toHaveBeenCalledWith('default')
    onRequestOpenDrawer.mockClear()

    // C. Mid-drag roster update cancels drag AND re-measures indicator back to clean 100px slot (Codex #7)
    act(() => {
      btn0.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 13, clientX: 28, clientY: 122 }),
      )
      win.dispatchEvent(createFakeEvent('pointermove', { pointerId: 13, buttons: 1, clientX: 28, clientY: 222 }))
    })
    renderRail([
      ...SAMPLE_CHARACTERS,
      {
        agentId: 'nova',
        displayName: 'Nova',
        presence: 'sleep',
        activeSessionCount: 0,
        runningSessionCount: 0,
        latestSessionId: null,
      },
    ])
    const indicator = doc.querySelector('[data-apsis-rail-indicator="true"]')!
    expect(indicator.style.top).toBe('100px')

    // D. Unmounting while actively dragging notifies parent with `false` so parent hover never locks (Codex #11)
    onDragStateChange.mockClear()
    act(() => {
      btn0.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 14, clientX: 28, clientY: 122 }),
      )
      win.dispatchEvent(createFakeEvent('pointermove', { pointerId: 14, buttons: 1, clientX: 28, clientY: 172 }))
    })
    expect(onDragStateChange).toHaveBeenCalledWith(true)
    act(() => root.unmount())
    activeCleanup = null
    expect(onDragStateChange).toHaveBeenLastCalledWith(false)
  })

  it('4. Star Atlas fallback partner resolves to default even without snapshots or when session references a missing agent', () => {
    const reorderedChars = [SAMPLE_CHARACTERS[2]!, SAMPLE_CHARACTERS[0]!, SAMPLE_CHARACTERS[1]!]
    const labels = {
      defaultPartnerName: 'Assistant',
      loungeSystemName: '客厅',
      loungeSystemDesc: '多人对话',
      unassignedWorkspaceName: '日常对话',
      unassignedWorkspaceDesc: '不绑定本地文件夹',
      blackHoleSystemName: '归档黑洞',
      blackHoleSystemDesc: '已归档会话',
      untitledSession: '新对话',
      workspaceDescFallback: '工作区',
      partnerDescFallback: '伙伴',
    }

    // Without agentsSnapshot/memorySnapshot, unbound session falls back to 'default' rather than index 0 ('liora')
    const universeNoSnap = buildAtlasUniverseModel({
      characters: reorderedChars,
      sessions: [
        { id: 's_unbound', title: 'Unbound cold chat', updatedAt: Date.now() },
        { id: 's_missing_owner', title: 'Deleted owner chat', agentId: 'deleted_ghost', updatedAt: Date.now() },
      ],
      labels,
    })

    expect(universeNoSnap.partnerSystems.map(s => s.id)).toEqual(['liora', 'default', 'guzhou'])
    expect(universeNoSnap.activeSessions.find(s => s.id === 's_unbound')?.partnerId).toBe('default')
    expect(universeNoSnap.activeSessions.find(s => s.id === 's_missing_owner')?.partnerId).toBe('default')
  })

  it('5. Workshop automation uses defaultAgentId instead of agents[0] when default partner is reordered away from index 0', () => {
    const { doc, createFakeEvent } = installDom()
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    activeCleanup = () => {
      act(() => root.unmount())
    }

    const createRuleSpy = vi.fn(async () => {})
    const adapter = createMockSettingsAdapter({ initialLocale: 'zh' })
    const reorderedAgents = [
      { agentId: 'liora', displayName: '洛洛', accentColor: '#D2C5AC', bio: '' },
      { agentId: 'default', displayName: 'Assistant', accentColor: '#88C0D0', bio: '' },
    ]
    const cachedTriggersState = {
      status: 'ready' as const,
      available: true,
      busy: false,
      error: null,
      snapshot: {
        globalPaused: false,
        maxConcurrency: 2,
        runningRuleIds: [],
        runningAgentIds: [],
        runningSessionIds: [],
        unreadSessionIds: [],
        rules: [],
        recentRuns: [],
        nativeSchedules: [],
      },
      agents: reorderedAgents,
      defaultAgentId: 'default',
      activeAgentId: 'default',
    }
    const customAdapter = {
      ...adapter,
      triggers: {
        ...adapter.triggers,
        state: {
          getSnapshot: () => cachedTriggersState,
          subscribe: () => () => {},
        },
        createRule: createRuleSpy,
      },
    }

    act(() => {
      root.render(createElement(ApsisAutomationPage, { adapter: customAdapter.triggers, t: tZh }))
    })

    // Click "New rule" button and inspect the initialized agent select value
    const newRuleBtn = doc.querySelector('[data-testid="automation-empty-manual"]')
    expect(newRuleBtn).not.toBeNull()
    act(() => {
      newRuleBtn!.dispatchEvent(createFakeEvent('click', { bubbles: true }))
    })
    const selects = doc.querySelectorAll('select')
    const agentSelect = selects.find(s =>
      s.querySelectorAll('option').some(o => o.getAttribute('value') === 'liora'),
    )
    expect(agentSelect).toBeDefined()
    const selectedOpt = agentSelect!
      .querySelectorAll('option')
      .find(o => o.selected)
    expect(selectedOpt?.getAttribute('value')).toBe('default')
  })
})
