import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisLeftRail,
  ApsisWorkshopPageHeader,
  isApsisOwnPagePanel,
  isWorkshopHostPanel,
  normalizeWorkshopPanelId,
  readWorkshopPanels,
  resolveDefaultWorkshopPanelId,
  type NavigationCharacterItem,
  type WorkshopPanelItem,
  type WorkshopPanelSlotEntryLike,
  type WorkshopSlotsRegistryLike,
} from '../src/client/navigation/index.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  useSpatialShellBridge,
  type SpatialShellBridgeResult,
  type SpatialShellContextLike,
} from '../src/client/shell/ApsisSpatialBridge.js'
import {
  createApsisLayoutStore,
  DEFAULT_SHELL_METRICS,
  resolveShellGeometry,
  type HostObservable,
} from '../src/client/shell/layout-store.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createMutableStore<T>(initial: T): HostObservable<T> & { set(next: T): void } {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function createInteractiveDom() {
  interface FakeEvent {
    readonly type: string
    readonly bubbles: boolean
    readonly cancelable: boolean
    defaultPrevented: boolean
    propagationStopped: boolean
    target: unknown
    currentTarget: unknown
    relatedTarget: unknown
    key?: string
    pointerType?: string
    isComposing?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    altKey?: boolean
    preventDefault(): void
    stopPropagation(): void
  }

  function createFakeEvent(
    type: string,
    init?: {
      bubbles?: boolean
      cancelable?: boolean
      key?: string
      pointerType?: string
      relatedTarget?: unknown
    },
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
      pointerType: init?.pointerType,
      isComposing: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault() {
        if (evt.cancelable) evt.defaultPrevented = true
      },
      stopPropagation() {
        evt.propagationStopped = true
      },
    }
    return evt
  }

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
        const tokens = el.className.split(/\s+/).filter(Boolean)
        if (!tokens.includes(clsMatch[1]!)) return false
        rest = rest.slice(clsMatch[0].length)
        continue
      }
      return false
    }
    return true
  }

  function matchesSelector(el: FakeElement, selector: string): boolean {
    return selector
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .some(part => matchSingleSelector(el, part))
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument | null
    private captureListeners = new Map<string, Set<(e: FakeEvent) => void>>()
    private bubbleListeners = new Map<string, Set<(e: FakeEvent) => void>>()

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

    addEventListener(type: string, fn: (e: FakeEvent) => void, capture?: boolean | { capture?: boolean }): void {
      const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
      const map = useCapture ? this.captureListeners : this.bubbleListeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    }

    removeEventListener(type: string, fn: (e: FakeEvent) => void, capture?: boolean | { capture?: boolean }): void {
      const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
      const map = useCapture ? this.captureListeners : this.bubbleListeners
      map.get(type)?.delete(fn)
    }

    dispatchEvent(event: FakeEvent): boolean {
      if (event.target === null) event.target = this
      const chain: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        chain.push(cur)
        cur = cur.parentNode
      }
      if (this.ownerDocument && chain[chain.length - 1] !== this.ownerDocument) {
        chain.push(this.ownerDocument)
      }
      const rootToTarget = [...chain].reverse()
      for (const node of rootToTarget) {
        event.currentTarget = node
        const set = node.captureListeners.get(event.type)
        if (set) {
          for (const fn of [...set]) {
            fn(event)
          }
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (const node of chain) {
        event.currentTarget = node
        const set = node.bubbleListeners.get(event.type)
        if (set) {
          for (const fn of [...set]) {
            fn(event)
          }
        }
        if (event.propagationStopped || !event.bubbles) break
      }
      return !event.defaultPrevented
    }
  }

  class FakeText extends FakeNode {
    data: string
    constructor(text: string, doc: FakeDocument) {
      super(3, doc)
      this.data = text
    }
    get nodeValue(): string {
      return this.data
    }
    set nodeValue(v: string) {
      this.data = String(v)
    }
    get textContent(): string {
      return this.data
    }
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly namespaceURI: string
    readonly style: Record<string, unknown> = {
      setProperty(this: Record<string, unknown>, name: string, value: string) {
        this[name] = value
      },
      removeProperty(this: Record<string, unknown>, name: string) {
        delete this[name]
      },
      getPropertyValue(this: Record<string, unknown>, name: string) {
        return typeof this[name] === 'string' ? (this[name] as string) : ''
      },
    }
    private attrs = new Map<string, string>()
    value = ''
    disabled = false

    constructor(tagName: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.namespaceURI = ns
    }

    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
    }

    get className(): string {
      return this.attrs.get('class') ?? ''
    }
    set className(v: string) {
      this.attrs.set('class', v)
    }

    get textContent(): string {
      return this.childNodes
        .map(c => (c instanceof FakeText ? c.data : c instanceof FakeElement ? c.textContent : ''))
        .join('')
    }
    set textContent(v: string) {
      this.childNodes = []
      if (v) this.appendChild(new FakeText(v, this.ownerDocument!))
    }

    setAttribute(name: string, value: string): void {
      this.attrs.set(name, String(value))
      if (name === 'disabled') this.disabled = true
    }

    getAttribute(name: string): string | null {
      return this.attrs.has(name) ? this.attrs.get(name)! : null
    }

    hasAttribute(name: string): boolean {
      return this.attrs.has(name)
    }

    removeAttribute(name: string): void {
      this.attrs.delete(name)
      if (name === 'disabled') this.disabled = false
    }

    getAttributeNames(): string[] {
      return [...this.attrs.keys()]
    }

    focus(): void {
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this
      }
      this.dispatchEvent(createFakeEvent('focus', { bubbles: false }))
    }

    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }

    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (matchesSelector(cur, selector)) return cur
        cur = cur.parentElement
      }
      return null
    }

    querySelector(selector: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSelector(child, selector)) return child
          const found = child.querySelector(selector)
          if (found) return found
        }
      }
      return null
    }

    querySelectorAll(selector: string): FakeElement[] {
      const out: FakeElement[] = []
      const walk = (node: FakeElement): void => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSelector(child, selector)) out.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return out
    }

    getBoundingClientRect() {
      return {
        left: 0,
        top: 0,
        right: 38,
        bottom: 38,
        width: 38,
        height: 38,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly body: FakeElement
    readonly head: FakeElement
    activeElement: FakeElement
    defaultView: unknown

    constructor() {
      super(9, null)
      this.ownerDocument = this
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)
      this.activeElement = this.body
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

  class FakeIFrameElement extends FakeElement {}

  const doc = new FakeDocument()
  const winListeners = new Map<string, Set<(e: FakeEvent) => void>>()
  const win = {
    document: doc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    SVGElement: FakeElement,
    innerWidth: 1680,
    innerHeight: 960,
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
    dispatchEvent(event: FakeEvent) {
      const set = winListeners.get(event.type)
      if (set) {
        for (const fn of [...set]) fn(event)
      }
      return !event.defaultPrevented
    },
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }
  doc.defaultView = win
  return { doc, win, createFakeEvent, FakeElement, FakeIFrameElement }
}

function mountInteractive(
  fn: (env: ReturnType<typeof createInteractiveDom>) => void,
): void {
  const env = createInteractiveDom()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement
  const prevElement = globalThis.Element
  const prevNode = globalThis.Node
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT

  Object.defineProperty(globalThis, 'window', { value: env.win, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: env.doc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: env.FakeElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLIFrameElement', { value: env.FakeIFrameElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: env.FakeElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: Object.getPrototypeOf(env.FakeElement), configurable: true, writable: true })
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  try {
    fn(env)
  } finally {
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: prevHTMLElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLIFrameElement', { value: prevHTMLIFrameElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Element', { value: prevElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Node', { value: prevNode, configurable: true, writable: true })
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
  }
}

const sampleCharacters: readonly NavigationCharacterItem[] = [
  {
    agentId: 'agent_a',
    displayName: 'Partner A',
    presence: 'awake',
    latestSessionId: 's_1',
    sessionCount: 1,
  },
]

const sampleWorkshopPanels: readonly WorkshopPanelItem[] = [
  { id: 'plugins', label: '插件', order: 0, hasPanellistIcon: true },
  { id: 'dsh-market', label: '插件市场', order: 5, hasPanellistIcon: true },
  { id: 'apsis-automation', label: '自动化', order: 10, hasPanellistIcon: false },
]

function createMockSlotRegistry(initial: {
  panellist?: WorkshopPanelSlotEntryLike[]
  mainKeys?: string[]
}) {
  let panellistEntries: WorkshopPanelSlotEntryLike[] = [...(initial.panellist ?? [])]
  let mainEntries: WorkshopPanelSlotEntryLike[] = (initial.mainKeys ?? []).map(key => ({
    options: { key },
  }))
  const listeners = new Map<string, Set<() => void>>()

  const emit = (slotName: string): void => {
    for (const fn of [...(listeners.get(slotName) ?? [])]) fn()
  }

  const registry: WorkshopSlotsRegistryLike & {
    setPanellist(next: WorkshopPanelSlotEntryLike[]): void
    setMainKeys(keys: string[]): void
  } = {
    entries(slotName) {
      if (slotName === 'sidebar.panellist') return panellistEntries
      if (slotName === 'main') return mainEntries
      return []
    },
    entriesOfSlot(slotName) {
      if (slotName === 'sidebar.panellist') return panellistEntries
      if (slotName === 'main') return mainEntries
      return []
    },
    subscribe(slotName, fn) {
      let set = listeners.get(slotName)
      if (!set) {
        set = new Set()
        listeners.set(slotName, set)
      }
      set.add(fn)
      return () => {
        set?.delete(fn)
      }
    },
    setPanellist(next) {
      panellistEntries = [...next]
      emit('sidebar.panellist')
    },
    setMainKeys(keys) {
      mainEntries = keys.map(key => ({ options: { key } }))
      emit('main')
    },
  }
  return registry
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Step 5E-1b (W-26): Workshop panel projection model', () => {
  it('classifies Apsis own pages vs host/extension full-page panels cleanly', () => {
    expect(isApsisOwnPagePanel('apsis-settings')).toBe(true)
    expect(isApsisOwnPagePanel('apsis-memory')).toBe(true)
    expect(isApsisOwnPagePanel('apsis-lounge')).toBe(true)
    expect(isApsisOwnPagePanel('conversation')).toBe(true)
    expect(isWorkshopHostPanel('apsis-settings')).toBe(false)
    expect(isWorkshopHostPanel('apsis-memory')).toBe(false)
    expect(isWorkshopHostPanel('apsis-lounge')).toBe(false)
    expect(isWorkshopHostPanel(null)).toBe(false)
    expect(isWorkshopHostPanel('plugins')).toBe(true)
    expect(isWorkshopHostPanel('dsh-market')).toBe(true)
    expect(isWorkshopHostPanel('schedules')).toBe(true)
    expect(isWorkshopHostPanel('apsis-automation')).toBe(true)
    expect(normalizeWorkshopPanelId('schedules')).toBe('apsis-automation')
    expect(normalizeWorkshopPanelId('plugins')).toBe('plugins')
    expect(normalizeWorkshopPanelId(undefined)).toBeNull()
    expect(readWorkshopPanels(createMockSlotRegistry({ mainKeys: ['schedules'] }), tZh)).toEqual([])
    expect(isWorkshopHostPanel('custom-third-party-panel')).toBe(true)
  })

  it('dynamically projects sidebar.panellist sorted by order, filters ghosts & Apsis pages, and falls back to main keys', () => {
    const slots = createMockSlotRegistry({
      mainKeys: ['conversation', 'apsis-settings', 'plugins', 'dsh-market', 'schedules', 'apsis-automation', 'custom-ext'],
      panellist: [
        { options: { id: 'schedules', order: 10, label: () => '自动化任务' } },
        { options: { id: 'ghost-unmounted', order: 1, label: 'Ghost' } },
        { options: { id: 'apsis-settings', order: 2, label: 'Should skip' } },
        { options: { id: 'plugins', order: 0, label: () => '插件' } },
        { options: { id: 'dsh-market', order: 5, label: '插件市场' } },
        { options: { id: 'custom-ext', order: 20, label: '扩展工作台' } },
      ],
    })

    const items = readWorkshopPanels(slots, tZh)
    expect(items.map(i => [i.id, i.label, i.hasPanellistIcon])).toEqual([
      ['plugins', '插件', true],
      ['dsh-market', '插件市场', true],
      ['apsis-automation', '自动化', false],
      ['custom-ext', '扩展工作台', true],
    ])

    expect(resolveDefaultWorkshopPanelId(items, null)).toBe('plugins')
    expect(resolveDefaultWorkshopPanelId(items, 'schedules')).toBe('apsis-automation')
    expect(resolveDefaultWorkshopPanelId(items, 'removed-id')).toBe('plugins')

    // Fallback when sidebar.panellist is absent yet host panels are mounted in main
    const mainOnlySlots = createMockSlotRegistry({
      mainKeys: ['conversation', 'apsis-memory', 'schedules', 'apsis-automation', 'plugins'],
      panellist: [],
    })
    const fallbackItems = readWorkshopPanels(mainOnlySlots, tEn)
    expect(fallbackItems.map(i => [i.id, i.label, i.hasPanellistIcon])).toEqual([
      ['plugins', 'Plugins', false],
      ['apsis-automation', 'Automations', false],
    ])
  })
})

describe('Step 5E-1b (W-26): Left rail + New Session icon & Workshop hover floating card', () => {
  it('renders crisp + icon with New session label on top rail button and Workshop hover card', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        activeId: 'home',
        characters: sampleCharacters,
        workshopPanels: sampleWorkshopPanels,
        t: tZh,
      }),
    )
    expect(html).toContain('data-apsis-rail-id="home"')
    expect(html).toContain('M12 5v14M5 12h14')
    expect(html).toContain('aria-label="新建会话"')
    expect(html).toContain('data-apsis-rail-id="workshop"')
    expect(html).toContain('data-apsis-workshop-item="plugins"')
    expect(html).toContain('data-apsis-workshop-item="dsh-market"')
    expect(html).toContain('data-apsis-workshop-item="apsis-automation"')
  })

  it('opens Workshop hover card on mouse hover, handles selection, direct click, Escape & outside click', () => {
    mountInteractive(({ doc, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const onSelectWorkshop = vi.fn()
      const onSelectWorkshopPanel = vi.fn()
      const onOpenWorkshopHover = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisLeftRail, {
            activeId: 'workshop',
            activeWorkshopPanelId: 'dsh-market',
            characters: sampleCharacters,
            workshopPanels: sampleWorkshopPanels,
            onSelectWorkshop,
            onSelectWorkshopPanel,
            onOpenWorkshopHover,
            t: tEn,
          }),
        )
      })

      const workshopBtn = container.querySelector('[data-apsis-rail-id="workshop"]')!
      const popover = container.querySelector('[data-apsis-workshop-popover]')!
      expect(workshopBtn.getAttribute('aria-current')).toBe('page')
      expect(popover.getAttribute('data-apsis-workshop-popover')).toBe('closed')

      // Hover Workshop anchor -> opens crystal-glass card & dismisses unpinned floating drawer
      act(() => {
        workshopBtn.dispatchEvent(
          createFakeEvent('pointerover', { bubbles: true, pointerType: 'mouse' }),
        )
      })
      expect(popover.getAttribute('data-apsis-workshop-popover')).toBe('open')
      expect(onOpenWorkshopHover).toHaveBeenCalledTimes(1)

      // Active panel inside popover has aria-current="page"
      const marketItem = container.querySelector('[data-apsis-workshop-item="dsh-market"]')!
      expect(marketItem.getAttribute('aria-current')).toBe('page')

      // Click the Workshop automation entry -> selects apsis-automation & closes popover
      const schedulesItem = container.querySelector('[data-apsis-workshop-item="apsis-automation"]')!
      act(() => {
        schedulesItem.click()
      })
      expect(onSelectWorkshopPanel).toHaveBeenCalledWith('apsis-automation')
      expect(popover.getAttribute('data-apsis-workshop-popover')).toBe('closed')

      // Keyboard ArrowRight from Workshop button opens popover; Escape closes it & returns focus
      act(() => {
        workshopBtn.focus()
        workshopBtn.dispatchEvent(
          createFakeEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
        )
      })
      expect(popover.getAttribute('data-apsis-workshop-popover')).toBe('open')

      act(() => {
        doc.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      expect(popover.getAttribute('data-apsis-workshop-popover')).toBe('closed')
      expect(doc.activeElement).toBe(workshopBtn)

      // Direct click on Workshop icon invokes onSelectWorkshop
      act(() => {
        workshopBtn.click()
      })
      expect(onSelectWorkshop).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    })
  })
})

describe('Step 5E-1b (W-26): Universal .pageShell chrome & bridge integration', () => {
  it('renders sibling switcher + close button for host panels, handles Esc safely, and omits chrome on Apsis own pages', () => {
    mountInteractive(({ doc, win, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const slots = createMockSlotRegistry({
        mainKeys: ['conversation', 'apsis-settings', 'apsis-memory', 'apsis-lounge', 'plugins', 'dsh-market', 'schedules', 'apsis-automation'],
        panellist: [
          { options: { id: 'plugins', order: 0, label: () => '插件' } },
          { options: { id: 'dsh-market', order: 5, label: () => '插件市场' } },
          { options: { id: 'schedules', order: 10, label: () => '自动化任务' } },
        ],
      })

      const layoutStore = createApsisLayoutStore({
        initialWidth: 1680,
        initialPosture: 'focus',
        spatialRailEnabled: true,
      })
      const selectPanelSpy = vi.fn((panelId: string | null) => {
        layoutStore.selectPanel(panelId)
      })
      const sessionsList = createMutableStore({
        ids: ['s_1'],
        byId: {
          s_1: { id: 's_1', title: 'Chat 1', blank: false, retainedBy: { mainView: 1 } },
        },
        phase: 'ready',
      })

      const ctx: SpatialShellContextLike = {
        slots,
        get(name: string) {
          if (name === 'sessions') return { list: sessionsList }
          return undefined
        },
      }

      let latestBridge: SpatialShellBridgeResult | null = null
      function Harness({ activePanelId, posture }: { activePanelId: string | null; posture: 'focus' | 'page' }) {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: selectPanelSpy },
          activePanelId,
          posture,
          drawerPinned: false,
          floatingDrawerOpen: false,
          shellRef,
          hasSlotError: false,
          t: tZh,
        })
        latestBridge = bridge
        const geom = resolveShellGeometry(layoutStore.getState(), DEFAULT_SHELL_METRICS)
        return createElement(ApsisShellView, {
          geometry: geom,
          posture,
          drawerOpen: false,
          shellRef,
          railContent: bridge.railContent,
          sessionDrawerContent: bridge.sessionDrawerContent,
          pageChromeHeader: bridge.pageChromeHeader,
          mainContent: createElement('div', { 'data-testid': 'panel-body' }, activePanelId ?? 'chat'),
          t: tZh,
        })
      }

      // 1. Open host `plugins` panel -> rail highlights workshop & universal chrome renders
      act(() => {
        layoutStore.setPosture('page')
        layoutStore.selectPanel('plugins')
        root.render(createElement(Harness, { activePanelId: 'plugins', posture: 'page' }))
      })

      expect(container.querySelector('[data-apsis-left-rail]')?.getAttribute('data-apsis-rail-active')).toBe('workshop')
      expect(container.querySelector('[data-apsis-page-chrome="workshop"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-workshop-tab="plugins"]')?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('[data-apsis-workshop-tab="dsh-market"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-workshop-tab="apsis-automation"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="workshop-page-close-btn"]')).not.toBeNull()

      // 2. Dynamically register a 3rd-party panel -> appears reactively in both switcher & rail hover card
      act(() => {
        slots.setMainKeys([
          'conversation',
          'apsis-settings',
          'apsis-memory',
          'apsis-lounge',
          'plugins',
          'dsh-market',
          'schedules',
          'apsis-automation',
          'community-lab',
        ])
        slots.setPanellist([
          { options: { id: 'plugins', order: 0, label: () => '插件' } },
          { options: { id: 'dsh-market', order: 5, label: () => '插件市场' } },
          { options: { id: 'schedules', order: 10, label: () => '自动化任务' } },
          { options: { id: 'community-lab', order: 15, label: () => '实验工坊' } },
        ])
      })
      expect(container.querySelector('[data-apsis-workshop-tab="community-lab"]')).not.toBeNull()
      expect(container.querySelector('[data-apsis-workshop-item="community-lab"]')).not.toBeNull()

      // 3. Click sibling switcher pill -> switches directly to Workshop automation
      act(() => {
        container.querySelector('[data-apsis-workshop-tab="apsis-automation"]')!.click()
      })
      expect(selectPanelSpy).toHaveBeenLastCalledWith('apsis-automation')

      // A legacy active ID from the host restores the same Workshop chrome.
      act(() => {
        root.render(createElement(Harness, { activePanelId: 'schedules', posture: 'page' }))
      })
      expect(container.querySelector('[data-apsis-workshop-tab="schedules"]')).toBeNull()
      expect(container.querySelector('[data-apsis-workshop-tab="apsis-automation"]')?.getAttribute('aria-current')).toBe('page')

      // 4. Esc is blocked when a native <dialog open> is present inside the extension page
      const openDialog = doc.createElement('dialog')
      openDialog.setAttribute('open', '')
      doc.body.appendChild(openDialog)
      selectPanelSpy.mockClear()
      act(() => {
        win.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(selectPanelSpy).not.toHaveBeenCalled()
      doc.body.removeChild(openDialog)

      // 5. Esc with no blocking dialog/input closes the panel cleanly
      act(() => {
        win.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(selectPanelSpy).toHaveBeenCalledWith(null)

      // 6. Click × close button also closes the panel
      selectPanelSpy.mockClear()
      act(() => {
        container.querySelector('[data-testid="workshop-page-close-btn"]')!.click()
      })
      expect(selectPanelSpy).toHaveBeenCalledWith(null)

      // 7. Apsis's own full-page panels (`apsis-settings`, `apsis-memory`, `apsis-lounge`) render ZERO extra chrome
      for (const ownPanel of ['apsis-settings', 'apsis-memory', 'apsis-lounge']) {
        act(() => {
          root.render(createElement(Harness, { activePanelId: ownPanel, posture: 'page' }))
        })
        expect(latestBridge?.pageChromeHeader).toBeNull()
        expect(container.querySelector('[data-apsis-page-chrome="workshop"]')).toBeNull()
      }

      act(() => {
        root.unmount()
      })
    })
  })

  it('renders custom unregistered active panel cleanly inside ApsisWorkshopPageHeader', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisWorkshopPageHeader, {
        panels: sampleWorkshopPanels,
        activePanelId: 'third-party-ext',
        onSelectPanel: () => {},
        onClose: () => {},
        t: tEn,
      }),
    )
    expect(html).toContain('data-apsis-workshop-tab="third-party-ext"')
    expect(html).toContain('data-testid="workshop-page-close-btn"')
  })
})
