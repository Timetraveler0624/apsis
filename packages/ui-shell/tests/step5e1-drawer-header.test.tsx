import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import { findRenamableHeaderTitleElement } from '../src/client/shell/ApsisSpatialBridge.js'
import {
  DEFAULT_SHELL_METRICS,
  resolveShellGeometry,
  type ApsisLayoutState,
  type HostObservable,
} from '../src/client/shell/layout-store.js'
import {
  ApsisSessionDrawer,
  ApsisSessionRenameModal,
  buildSessionMarkdownFilename,
  CopySessionMarkdownError,
  copySessionAsMarkdown,
  createSessionActionsBridge,
  exportSessionAsMarkdown,
  formatSessionActivityTime,
  formatSessionFullTimestamp,
  registerSessionHeaderContextMenu,
  type DshContextMenuActionLike,
  type DshContextMenusServiceLike,
  type DshContextMenuTargetLike,
  type NavigationSessionItem,
  type SessionHeaderActionHandlers,
} from '../src/client/navigation/index.js'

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
    key?: string
    clientX?: number
    clientY?: number
    preventDefault(): void
    stopPropagation(): void
    stopImmediatePropagation(): void
  }

  function createFakeEvent(
    type: string,
    init?: {
      bubbles?: boolean
      cancelable?: boolean
      key?: string
      clientX?: number
      clientY?: number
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
      key: init?.key,
      clientX: init?.clientX,
      clientY: init?.clientY,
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
      if (rest.startsWith(':not(')) {
        let depth = 0
        let closeIdx = -1
        for (let i = 4; i < rest.length; i += 1) {
          if (rest[i] === '(') depth += 1
          else if (rest[i] === ')') {
            depth -= 1
            if (depth === 0) {
              closeIdx = i
              break
            }
          }
        }
        if (closeIdx === -1) return false
        if (matchesSelector(el, rest.slice(5, closeIdx))) return false
        rest = rest.slice(closeIdx + 1)
        continue
      }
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
      const chain = part.trim().split(/\s+/).filter(Boolean)
      if (chain.length === 0) return false
      if (!matchSingleSelector(el, chain[chain.length - 1]!)) return false
      if (chain.length === 1) return true
      let cursor: FakeElement | null = el.parentElement
      for (let i = chain.length - 2; i >= 0; i -= 1) {
        const ancestorSel = chain[i]!
        while (cursor && !matchSingleSelector(cursor, ancestorSel)) {
          cursor = cursor.parentElement
        }
        if (!cursor) return false
        cursor = cursor.parentElement
      }
      return true
    })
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
    addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const map = capture ? this.captureListeners : this.bubbleListeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const map = capture ? this.captureListeners : this.bubbleListeners
      map.get(type)?.delete(fn)
    }
    dispatchEvent(event: FakeEvent): boolean {
      if (event.target === null) event.target = this
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      // Capture phase (top-down)
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.captureListeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      // Bubble phase (bottom-up)
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.bubbleListeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (!event.bubbles || event.propagationStopped) break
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
    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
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
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      return this.attributes.get('type') ?? ''
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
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
    removeAttribute(name: string): void {
      this.attributes.delete(name)
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    getAttributeNames(): string[] {
      return [...this.attributes.keys()]
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
    }
    select(): void {}
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    getBoundingClientRect() {
      return { top: 40, left: 40, right: 240, bottom: 80, width: 200, height: 40 }
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur instanceof FakeElement && matchesSelector(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const out: FakeElement[] = []
      const walk = (node: FakeNode) => {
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
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  class FakeDocument extends FakeNode {
    documentElement: FakeElement
    head: FakeElement
    body: FakeElement
    activeElement: FakeElement | null = null
    defaultView: unknown = null
    constructor() {
      super(9, null)
      this.ownerDocument = this
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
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
  const win = {
    document: doc,
    innerWidth: 1360,
    innerHeight: 860,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  }
  doc.defaultView = win

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  return {
    doc,
    createFakeEvent,
    restore() {
      Object.assign(globalThis, prev)
    },
  }
}

let activeDom: ReturnType<typeof createInteractiveDom> | null = null
afterEach(() => {
  activeDom?.restore()
  activeDom = null
})

function makeShellLayout(appWidth: number): ApsisLayoutState {
  return {
    panelInfo: { activePanelId: null },
    appWidth,
    sidebarCollapsed: false,
    drawerOpen: false,
    drawerPinnedRestoreOnToggle: false,
    drawerSearchFocusSeq: 0,
    rightbarShown: false,
    rightbarFullscreen: false,
    rightbarWidth: 420,
    pendingCollapseRightbar: false,
    posture: 'focus',
    spatialRailEnabled: true,
    drawerPinned: false,
    floatingDrawerOpen: true,
    rightbarCardMode: 'docked-wing',
  }
}

describe('Step 5E-1 — W-21 Non-blocking desktop floating session drawer', () => {
  it('omits fullscreen blocking mask on desktop >=768px, lets outside clicks reach target buttons while closing drawer, and retains modal mask on <768px', () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const onCloseFloatingDrawer = vi.fn()
    const onOutsideButtonClick = vi.fn()

    const desktopGeo = resolveShellGeometry(makeShellLayout(1360), DEFAULT_SHELL_METRICS)
    act(() => {
      root.render(
        createElement(ApsisShellView, {
          geometry: desktopGeo,
          metrics: DEFAULT_SHELL_METRICS,
          drawerOpen: false,
          railContent: createElement('button', { type: 'button', 'data-test-rail': 'true' }, 'Rail'),
          sessionDrawerContent: createElement(
            'div',
            { 'data-test-drawer-inner': 'true' },
            'Drawer content',
          ),
          drawerPinned: false,
          floatingDrawerOpen: true,
          onCloseFloatingDrawer,
          mainContent: createElement(
            'button',
            {
              type: 'button',
              'data-test-outside-btn': 'true',
              onClick: onOutsideButtonClick,
            },
            'Outside action',
          ),
          t: tZh,
        }),
      )
    })

    // Desktop non-modal: NO blocking `.floatingDrawerMask` rendered
    expect(container.querySelector('[data-apsis-floating-drawer-mask="true"]')).toBeNull()

    // Clicking inside rail or drawer must NOT dismiss the floating drawer
    const railBtn = container.querySelector('[data-test-rail="true"]')!
    const drawerInner = container.querySelector('[data-test-drawer-inner="true"]')!
    act(() => {
      railBtn.dispatchEvent(dom.createFakeEvent('pointerdown', { bubbles: true }))
      drawerInner.dispatchEvent(dom.createFakeEvent('pointerdown', { bubbles: true }))
    })
    expect(onCloseFloatingDrawer).not.toHaveBeenCalled()

    // Clicking an outside page control passes straight through to the control AND dismisses the drawer
    const outsideBtn = container.querySelector('[data-test-outside-btn="true"]')!
    act(() => {
      outsideBtn.dispatchEvent(dom.createFakeEvent('pointerdown', { bubbles: true }))
      outsideBtn.click()
    })
    expect(onOutsideButtonClick).toHaveBeenCalledTimes(1)
    expect(onCloseFloatingDrawer).toHaveBeenCalledTimes(1)

    // Narrow mobile/tablet (<768px): dimmed modal backdrop IS still mounted
    onCloseFloatingDrawer.mockClear()
    const narrowGeo = resolveShellGeometry(makeShellLayout(640), DEFAULT_SHELL_METRICS)
    act(() => {
      root.render(
        createElement(ApsisShellView, {
          geometry: narrowGeo,
          metrics: DEFAULT_SHELL_METRICS,
          drawerOpen: false,
          railContent: createElement('div', null, 'Rail'),
          sessionDrawerContent: createElement('div', null, 'Drawer'),
          drawerPinned: false,
          floatingDrawerOpen: true,
          onCloseFloatingDrawer,
          mainContent: createElement('div', null, 'Main'),
          t: tZh,
        }),
      )
    })
    const narrowMask = container.querySelector('[data-apsis-floating-drawer-mask="true"]')!
    expect(narrowMask).not.toBeNull()
    act(() => {
      narrowMask.click()
    })
    expect(onCloseFloatingDrawer).toHaveBeenCalledTimes(1)

    act(() => {
      root.unmount()
    })
  })
})

describe('Step 5E-1 — W-19 Drawer row timestamps, `⋯` button & right-click context menu', () => {
  it('formats last-active timestamps accurately across all calendar ranges in zh and en', () => {
    const now = new Date(2026, 11, 8, 15, 30, 0).getTime() // 2026-12-08 15:30 local
    expect(formatSessionActivityTime(undefined, now, tZh)).toBe('')
    expect(formatSessionActivityTime(now - 20_000, now, tZh)).toBe('刚刚')
    expect(formatSessionActivityTime(now - 20_000, now, tEn)).toBe('Just now')
    expect(formatSessionActivityTime(now - 12 * 60_000, now, tZh)).toBe('12 分钟前')
    expect(formatSessionActivityTime(now - 12 * 60_000, now, tEn)).toBe('12m ago')

    const earlierToday = new Date(2026, 11, 8, 9, 5, 0).getTime()
    expect(formatSessionActivityTime(earlierToday, now, tZh)).toBe('09:05')

    const yesterday = new Date(2026, 11, 7, 19, 20, 0).getTime()
    expect(formatSessionActivityTime(yesterday, now, tZh)).toBe('昨天')
    expect(formatSessionActivityTime(yesterday, now, tEn)).toBe('Yesterday')

    const earlierSameYear = new Date(2026, 9, 3, 10, 0, 0).getTime()
    expect(formatSessionActivityTime(earlierSameYear, now, tZh)).toBe('10-03')

    const previousYear = new Date(2025, 10, 14, 8, 4, 0).getTime()
    expect(formatSessionActivityTime(previousYear, now, tZh)).toBe('2025-11-14')
    expect(formatSessionFullTimestamp(previousYear)).toBe('2025-11-14 08:04')
  })

  it('opens identical action menu via right-click contextmenu and `⋯` trigger for both active and archived rows', () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const now = new Date(2026, 11, 8, 15, 30, 0).getTime()
    const sessions: readonly NavigationSessionItem[] = [
      {
        id: 's_chat',
        title: 'Chat session',
        modeKind: 'chat',
        updatedAt: now - 5 * 60_000,
      },
      {
        id: 's_task',
        title: 'Task session',
        modeKind: 'task',
        updatedAt: new Date(2026, 11, 8, 10, 15, 0).getTime(),
      },
      {
        id: 's_arch',
        title: 'Archived notes',
        archived: true,
        updatedAt: new Date(2026, 11, 6, 12, 0, 0).getTime(),
      },
    ]

    const onTogglePinSession = vi.fn()
    const onForkSession = vi.fn()
    const onHandoffToTask = vi.fn()
    const onArchiveSession = vi.fn()
    const onUnarchiveSession = vi.fn()
    const onRestoreAndOpenSession = vi.fn()

    act(() => {
      root.render(
        createElement(ApsisSessionDrawer, {
          sessions,
          defaultScope: 'all',
          nowMs: now,
          portalDialog: false,
          onTogglePinSession,
          onRenameSession: vi.fn(),
          onForkSession,
          onHandoffToTask,
          onArchiveSession,
          onUnarchiveSession,
          onRestoreAndOpenSession,
          previewDeleteSession: vi.fn(),
          deleteSession: vi.fn(),
          t: tZh,
        }),
      )
    })

    // Timestamps render cleanly on rows
    const chatRow = container.querySelector('[data-apsis-session-row="s_chat"]')!
    expect(chatRow.querySelector('[data-apsis-row-time="true"]')?.textContent).toBe('5 分钟前')
    const taskRow = container.querySelector('[data-apsis-session-row="s_task"]')!
    expect(taskRow.querySelector('[data-apsis-row-time="true"]')?.textContent).toBe('10:15')

    // Right-click on chat row opens context menu with handoff available
    act(() => {
      chatRow.dispatchEvent(
        dom.createFakeEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 220,
        }),
      )
    })
    let menu = container.querySelector('[data-apsis-drawer-menu="true"]')!
    expect(menu).not.toBeNull()
    expect(menu.getAttribute('data-apsis-drawer-menu-session')).toBe('s_chat')
    expect(menu.querySelector('[data-apsis-row-action="handoff"]')).not.toBeNull()
    act(() => {
      menu.querySelector('[data-apsis-row-action="handoff"]')!.click()
    })
    expect(onHandoffToTask).toHaveBeenCalledWith('s_chat')
    expect(container.querySelector('[data-apsis-drawer-menu="true"]')).toBeNull()

    // Right-click on task row omits handoff
    act(() => {
      taskRow.dispatchEvent(
        dom.createFakeEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 260,
        }),
      )
    })
    menu = container.querySelector('[data-apsis-drawer-menu="true"]')!
    expect(menu.querySelector('[data-apsis-row-action="handoff"]')).toBeNull()
    act(() => {
      dom.doc.dispatchEvent(dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('[data-apsis-drawer-menu="true"]')).toBeNull()

    // Archived section row also supports `⋯` & right-click menu
    act(() => {
      container.querySelector('[data-apsis-archived-toggle="true"]')!.click()
    })
    const archRow = container.querySelector('[data-apsis-session-row="s_arch"]')!
    expect(archRow.querySelector('[data-apsis-row-time="true"]')?.textContent).toBe('12-06')
    act(() => {
      archRow.dispatchEvent(
        dom.createFakeEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 140,
          clientY: 320,
        }),
      )
    })
    menu = container.querySelector('[data-apsis-drawer-menu="true"]')!
    expect(menu.querySelector('[data-apsis-row-action="inspect"]')).not.toBeNull()
    expect(menu.querySelector('[data-apsis-row-action="restore"]')).not.toBeNull()
    expect(menu.querySelector('[data-apsis-row-action="unarchive"]')).not.toBeNull()
    expect(menu.querySelector('[data-apsis-row-action="delete"]')).not.toBeNull()
    act(() => {
      menu.querySelector('[data-apsis-row-action="restore"]')!.click()
    })
    expect(onRestoreAndOpenSession).toHaveBeenCalledWith('s_arch')

    act(() => {
      root.unmount()
    })
  })
})

describe('Step 5E-1 — W-18 & W-20 Header `⋯` session action center & Markdown `.md` export', () => {
  it('sanitizes exported Markdown filenames and handles native Electron save, cancel, and browser download fallback', async () => {
    expect(buildSessionMarkdownFilename('Star Atlas / 5E: Plan?', 's_1')).toBe('Star Atlas _ 5E_ Plan_.md')
    expect(buildSessionMarkdownFilename('already.md', 's_1')).toBe('already.md')
    expect(buildSessionMarkdownFilename('   ', 's_abc')).toBe('apsis-session-s_abc.md')

    const mockFetch = vi.fn(async () => new Response('# Transcript\n\nHello', { status: 200 }))

    // 1. Desktop native Save dialog
    const desktopSave = vi.fn(async () => ({
      ok: true,
      canceled: false,
      path: 'D:\\Exports\\My Chat.md',
    }))
    const saved = await exportSessionAsMarkdown({
      sessionId: 's_1',
      sessionTitle: 'My Chat',
      fetchImpl: mockFetch as unknown as typeof fetch,
      desktopSaveTextFile: desktopSave,
      baseUri: 'http://127.0.0.1:3180/',
      t: tZh,
    })
    expect(saved).toEqual({ status: 'saved', path: 'D:\\Exports\\My Chat.md' })
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:3180/api/apsis/ui-shell/session.markdown?sessionId=s_1',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
    expect(desktopSave).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultFileName: 'My Chat.md',
        content: '# Transcript\n\nHello',
      }),
    )

    // 2. Desktop Save dialog canceled -> silent canceled status
    const canceled = await exportSessionAsMarkdown({
      sessionId: 's_1',
      sessionTitle: 'My Chat',
      fetchImpl: mockFetch as unknown as typeof fetch,
      desktopSaveTextFile: async () => ({ ok: true, canceled: true, path: null }),
      baseUri: 'http://127.0.0.1:3180/',
      t: tZh,
    })
    expect(canceled).toEqual({ status: 'canceled' })

    // 3. Browser fallback -> Blob download
    const downloaded: Array<{ filename: string; size: number }> = []
    const browserRes = await exportSessionAsMarkdown({
      sessionId: 's_2',
      sessionTitle: 'Browser Notes',
      fetchImpl: mockFetch as unknown as typeof fetch,
      desktopSaveTextFile: null,
      downloadBlob: (filename, blob) => {
        downloaded.push({ filename, size: blob.size })
      },
      baseUri: 'http://127.0.0.1:3180/',
      t: tEn,
    })
    expect(browserRes).toEqual({ status: 'downloaded', filename: 'Browser Notes.md' })
    expect(downloaded[0]?.filename).toBe('Browser Notes.md')
    expect(downloaded[0]?.size).toBeGreaterThan(0)
  })

  it('registers exportMarkdown + all session actions into DSH sessionHeader contextMenus and tears down with zero residue', async () => {
    const registeredIcons = new Map<string, unknown>()
    const registeredMenus = new Map<
      string,
      {
        readonly order: number
        readonly resolve: (
          target: { readonly sessionId: string },
          signal: AbortSignal,
        ) => readonly DshContextMenuActionLike[] | Promise<readonly DshContextMenuActionLike[]>
      }
    >()
    const notifications: Array<{ text: string; success?: boolean }> = []

    const contextMenus: DshContextMenusServiceLike = {
      register(contribution) {
        registeredMenus.set(contribution.id, {
          order: contribution.order,
          resolve: contribution.resolve,
        })
        return () => {
          registeredMenus.delete(contribution.id)
        }
      },
      notify(text, success) {
        notifications.push({ text, success })
      },
    }

    const sessionsStore = createMutableStore<readonly NavigationSessionItem[]>([
      { id: 's_chat', title: 'Morning Chat', modeKind: 'chat', pinned: false, archived: false, running: false },
      { id: 's_live', title: 'Live Task', modeKind: 'task', pinned: true, archived: false, running: true },
      { id: 's_blank', title: 'Untitled', blank: true },
    ])

    const handlers: SessionHeaderActionHandlers = {
      getSessions: () => sessionsStore.getSnapshot(),
      sessionsStore,
      togglePinSession: vi.fn(async () => {}),
      openRenameModal: vi.fn(),
      forkSession: vi.fn(async () => {}),
      handoffToTask: vi.fn(async () => {}),
      archiveSession: vi.fn(async () => {}),
      unarchiveSession: vi.fn(async () => {}),
      openDeleteModal: vi.fn(),
    }

    const bridge = createSessionActionsBridge()
    const disconnectBridge = bridge.connect(handlers)

    const ctx = {
      slots: {
        register(options: { readonly name: string; readonly key?: string }, comp: unknown) {
          const k = `${options.name}:${options.key ?? ''}`
          registeredIcons.set(k, comp)
          return () => {
            registeredIcons.delete(k)
          }
        },
        inject(_name: string, cb: () => () => void) {
          return cb()
        },
      },
      get(name: string) {
        return name === 'contextMenus' ? contextMenus : undefined
      },
    }

    const mockFetch = vi.fn(async () => new Response('# Exported', { status: 200 }))
    const downloads: string[] = []

    const dispose = registerSessionHeaderContextMenu(ctx, {
      bridge,
      getTranslate: () => tZh,
      fetchImpl: mockFetch as unknown as typeof fetch,
      desktopSaveTextFile: null,
      downloadBlob: filename => downloads.push(filename),
      baseUri: 'http://127.0.0.1:3180/',
    })

    expect(registeredIcons.size).toBe(9)
    expect(registeredIcons.has('contextMenu.icon:session-log-download.copy')).toBe(true)
    expect([...registeredMenus.keys()]).toEqual([
      'apsis.sessionHeader.exportMarkdown',
      'apsis.sessionHeader.manage',
    ])

    const ac = new AbortController()
    // Blank session yields zero injected header actions
    expect(await registeredMenus.get('apsis.sessionHeader.exportMarkdown')!.resolve({ sessionId: 's_blank' }, ac.signal)).toEqual([])
    expect(await registeredMenus.get('apsis.sessionHeader.manage')!.resolve({ sessionId: 's_blank' }, ac.signal)).toEqual([])

    // Regular chat session resolves exportMarkdown + all 6 management actions
    const exportItems = await registeredMenus
      .get('apsis.sessionHeader.exportMarkdown')!
      .resolve({ sessionId: 's_chat' }, ac.signal)
    expect(exportItems.map(i => i.id)).toEqual(['exportMarkdown'])
    await exportItems[0]!.run?.()
    expect(downloads).toEqual(['Morning Chat.md'])
    expect(notifications[0]).toEqual({ text: tZh('header.session.exportedMarkdown'), success: true })

    const manageItems = await registeredMenus
      .get('apsis.sessionHeader.manage')!
      .resolve({ sessionId: 's_chat' }, ac.signal)
    expect(manageItems.map(i => i.id)).toEqual([
      'pin',
      'rename',
      'fork',
      'handoff',
      'archive',
      'delete',
    ])
    expect(manageItems[0]?.separatorBefore).toBe(true)
    expect(manageItems[5]?.danger).toBe(true)

    await manageItems[0]!.run?.()
    expect(handlers.togglePinSession).toHaveBeenCalledWith('s_chat', true)
    manageItems[1]!.run?.()
    expect(handlers.openRenameModal).toHaveBeenCalledWith(expect.objectContaining({ id: 's_chat' }))
    await manageItems[2]!.run?.()
    expect(handlers.forkSession).toHaveBeenCalledWith('s_chat')
    await manageItems[3]!.run?.()
    expect(handlers.handoffToTask).toHaveBeenCalledWith('s_chat')
    await manageItems[4]!.run?.()
    expect(handlers.archiveSession).toHaveBeenCalledWith('s_chat')
    manageItems[5]!.run?.()
    expect(handlers.openDeleteModal).toHaveBeenCalledWith(expect.objectContaining({ id: 's_chat' }))

    // Running task session omits handoff, shows unpin, and intercepts delete with warning notification
    const liveItems = await registeredMenus
      .get('apsis.sessionHeader.manage')!
      .resolve({ sessionId: 's_live' }, ac.signal)
    expect(liveItems.map(i => i.id)).toEqual(['pin', 'rename', 'fork', 'archive', 'delete'])
    expect(liveItems[0]?.label).toBe(tZh('drawer.action.unpin'))
    ;(handlers.openDeleteModal as ReturnType<typeof vi.fn>).mockClear()
    liveItems[4]!.run?.()
    expect(handlers.openDeleteModal).not.toHaveBeenCalled()
    expect(notifications[notifications.length - 1]).toEqual({
      text: tZh('drawer.delete.liveWarning'),
      success: false,
    })

    // Zero-residue teardown
    dispose()
    disconnectBridge()
    bridge.dispose()
    expect(registeredIcons.size).toBe(0)
    expect(registeredMenus.size).toBe(0)
  })

  it('renders shared ApsisSessionRenameModal with Escape cancel and submit validation', async () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const onSubmit = vi.fn(async () => {})
    const onCancel = vi.fn()

    act(() => {
      root.render(
        createElement(ApsisSessionRenameModal, {
          sessionId: 's_rename_1',
          initialTitle: 'Old Title',
          onSubmit,
          onCancel,
          portalDialog: false,
          t: tZh,
        }),
      )
    })

    const dialog = container.querySelector('[data-apsis-rename-dialog="true"]')!
    expect(dialog).not.toBeNull()
    const input = container.querySelector('[data-apsis-rename-modal-input="true"]')!
    expect(input.value).toBe('Old Title')

    await act(async () => {
      dialog.dispatchEvent(dom.createFakeEvent('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(onSubmit).toHaveBeenCalledWith('s_rename_1', 'Old Title')

    act(() => {
      dom.doc.dispatchEvent(dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onCancel).toHaveBeenCalledTimes(1)

    act(() => {
      root.unmount()
    })
  })

  it('copies clean Markdown with deferred ClipboardItem, writeText, and Electron desktop IPC fallback', async () => {
    const mockFetch = vi.fn(async () => new Response('# Clean\n\n## 你\n\nHi\n', { status: 200 }))

    // 1. Deferred write path
    let deferredBlobText = ''
    const deferredResult = await copySessionAsMarkdown({
      sessionId: 's_clean',
      lang: 'zh',
      fetchImpl: mockFetch as unknown as typeof fetch,
      baseUri: 'http://127.0.0.1:3180/',
      clipboard: {
        async writeDeferred(blobPromise) {
          const blob = await blobPromise
          deferredBlobText = await blob.text()
        },
      },
      desktopWriteClipboardText: null,
    })
    expect(deferredResult).toEqual({ status: 'copied', markdown: '# Clean\n\n## 你\n\nHi\n' })
    expect(deferredBlobText).toBe('# Clean\n\n## 你\n\nHi\n')
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:3180/api/apsis/ui-shell/session.markdown?sessionId=s_clean&lang=zh',
      expect.objectContaining({ credentials: 'same-origin' }),
    )

    // 2. Fallback to Electron IPC when browser clipboard rejects
    const desktopWrite = vi.fn(async () => ({ ok: true }))
    const fallbackResult = await copySessionAsMarkdown({
      sessionId: 's_clean',
      lang: 'en',
      fetchImpl: mockFetch as unknown as typeof fetch,
      baseUri: 'http://127.0.0.1:3180/',
      clipboard: {
        writeDeferred: async () => {
          throw new Error('denied')
        },
        writeText: async () => {
          throw new Error('denied')
        },
      },
      desktopWriteClipboardText: desktopWrite,
    })
    expect(fallbackResult.status).toBe('copied')
    expect(desktopWrite).toHaveBeenCalledWith('# Clean\n\n## 你\n\nHi\n')

    // 3. Preparation failure surfaces typed error phase
    await expect(
      copySessionAsMarkdown({
        sessionId: 's_missing',
        fetchImpl: (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch,
        baseUri: 'http://127.0.0.1:3180/',
        clipboard: null,
        desktopWriteClipboardText: null,
      }),
    ).rejects.toMatchObject({ name: 'CopySessionMarkdownError', phase: 'preparation' } satisfies Partial<CopySessionMarkdownError>)
  })

  it('intercepts DSH sessionHeader copy menuitem via shadowed icon marker and routes to Apsis clean Markdown', async () => {
    const dom = (activeDom = createInteractiveDom())
    const activeTarget = createMutableStore<DshContextMenuTargetLike | null>({
      kind: 'sessionHeader',
      value: { sessionId: 's_hdr_1' },
    })
    const closeSpy = vi.fn()
    const notifySpy = vi.fn()
    const clipboardWrites: string[] = []

    const contextMenus: DshContextMenusServiceLike = {
      active: activeTarget,
      register: () => () => {},
      close: closeSpy,
      notify: notifySpy,
    }

    const bridge = createSessionActionsBridge()
    const ctx = {
      slots: {
        register: () => () => {},
        inject: (_name: string, cb: () => () => void) => cb(),
      },
      get: (name: string) => (name === 'contextMenus' ? contextMenus : undefined),
    }

    const mockFetch = vi.fn(async () => new Response('# Clean Copy\n\n## 你\n\nHello\n', { status: 200 }))
    const dispose = registerSessionHeaderContextMenu(ctx, {
      bridge,
      getTranslate: () => tZh,
      getLang: () => 'zh',
      fetchImpl: mockFetch as unknown as typeof fetch,
      clipboard: {
        writeText: async text => {
          clipboardWrites.push(text)
        },
      },
      desktopWriteClipboardText: null,
      baseUri: 'http://127.0.0.1:3180/',
      interceptTarget: dom.doc as unknown as EventTarget,
    })

    // Build DSH menuitem containing our priority-shadowed icon marker
    const menuItem = dom.doc.createElement('button')
    menuItem.setAttribute('role', 'menuitem')
    const icon = dom.doc.createElement('svg')
    icon.setAttribute('data-apsis-clean-md-copy-icon', 'true')
    const label = dom.doc.createElement('span')
    label.textContent = '复制会话为 Markdown'
    menuItem.appendChild(icon)
    menuItem.appendChild(label)
    dom.doc.body.appendChild(menuItem)

    const nativeHandler = vi.fn()
    menuItem.addEventListener('click', nativeHandler)

    const evt = dom.createFakeEvent('click', { bubbles: true, cancelable: true })
    label.dispatchEvent(evt)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(evt.defaultPrevented).toBe(true)
    expect(nativeHandler).not.toHaveBeenCalled()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:3180/api/apsis/ui-shell/session.markdown?sessionId=s_hdr_1&lang=zh',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
    expect(clipboardWrites).toEqual(['# Clean Copy\n\n## 你\n\nHello\n'])
    expect(notifySpy).toHaveBeenCalledWith(tZh('header.session.copiedMarkdown'), true)

    // After dispose -> listener removed cleanly, native handler fires untouched
    dispose()
    bridge.dispose()
    const evtAfter = dom.createFakeEvent('click', { bubbles: true, cancelable: true })
    label.dispatchEvent(evtAfter)
    expect(evtAfter.defaultPrevented).toBe(false)
    expect(nativeHandler).toHaveBeenCalledTimes(1)
  })

  it('finds only the active non-button session title inside ConversationSessionHeader for W-20 click-to-rename', () => {
    const dom = (activeDom = createInteractiveDom())
    const main = dom.doc.createElement('div')
    const header = dom.doc.createElement('header')
    header.setAttribute('data-window-drag', '')
    const nav = dom.doc.createElement('nav')

    // Case 1: ancestor button crumb + current span crumb
    const ancestorSeg = dom.doc.createElement('span')
    const ancestorBtn = dom.doc.createElement('button')
    ancestorBtn.textContent = 'Parent Session'
    ancestorSeg.appendChild(ancestorBtn)

    const currentSeg = dom.doc.createElement('span')
    const sep = dom.doc.createElement('span')
    sep.textContent = '/'
    const currentTitle = dom.doc.createElement('span')
    currentTitle.textContent = '图片可见性确认'
    const lineageSlot = dom.doc.createElement('span')
    lineageSlot.setAttribute('data-slot', 'conversation.session.header.lineage')
    currentSeg.appendChild(sep)
    currentSeg.appendChild(currentTitle)
    currentSeg.appendChild(lineageSlot)

    nav.appendChild(ancestorSeg)
    nav.appendChild(currentSeg)
    header.appendChild(nav)
    main.appendChild(header)

    expect(findRenamableHeaderTitleElement(main as unknown as ParentNode)).toBe(currentTitle)

    // Case 2: subagent crumb renders interactive button inside last segment -> excluded
    const subagentSeg = dom.doc.createElement('span')
    const subagentBtn = dom.doc.createElement('button')
    subagentBtn.textContent = 'Subagent Task'
    subagentSeg.appendChild(subagentBtn)
    nav.appendChild(subagentSeg)
    expect(findRenamableHeaderTitleElement(main as unknown as ParentNode)).toBeNull()

    // Case 3: ancestry.length === 0 direct fallback span -> found
    nav.removeChild(ancestorSeg)
    nav.removeChild(currentSeg)
    nav.removeChild(subagentSeg)
    const fallbackSpan = dom.doc.createElement('span')
    fallbackSpan.textContent = 's_direct_1'
    nav.appendChild(fallbackSpan)
    expect(findRenamableHeaderTitleElement(main as unknown as ParentNode)).toBe(fallbackSpan)
  })
})
