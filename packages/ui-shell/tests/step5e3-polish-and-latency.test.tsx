import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyProcessStep,
  createApsisTurnProcessSlot,
  type LiveChatSnapshotLike,
} from '../src/client/chat/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  useSpatialShellBridge,
  type SpatialShellContextLike,
} from '../src/client/shell/ApsisSpatialBridge.js'
import {
  createApsisLayoutStore,
  resolveShellGeometry,
  type HostObservable,
} from '../src/client/shell/layout-store.js'

const pkgRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
    removeItem(key: string) {
      map.delete(key)
    },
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
      for (const listener of [...listeners]) listener()
    },
  }
}

// Minimal DOM harness supporting React 18 createRoot, createPortal, closest(), querySelector(),
// and spec-accurate MutationObserver filtering for pure-Node Vitest environments.
function createMinimalDom() {
  interface FakeMutationRecord {
    readonly type: 'attributes' | 'childList'
    readonly target: FakeElement
    readonly attributeName?: string
    readonly addedNodes: FakeNode[]
    readonly removedNodes: FakeNode[]
  }
  interface ObserverRegistration {
    readonly target: FakeElement
    readonly options: MutationObserverInit
    readonly observer: FakeMutationObserver
    readonly cb: (records: FakeMutationRecord[], observer: FakeMutationObserver) => void
  }
  const mutationObservers = new Set<ObserverRegistration>()

  function notifyObservers(
    node: FakeElement | null,
    type: 'attributes' | 'childList',
    attributeName?: string,
  ) {
    if (!node) return
    let cur: FakeElement | null = node
    let depth = 0
    while (cur) {
      for (const entry of [...mutationObservers]) {
        if (entry.target !== cur) continue
        if (depth > 0 && !entry.options.subtree) continue
        if (type === 'childList' && !entry.options.childList) continue
        if (type === 'attributes') {
          if (!entry.options.attributes) continue
          if (
            entry.options.attributeFilter &&
            attributeName &&
            !entry.options.attributeFilter.includes(attributeName)
          ) {
            continue
          }
        }
        entry.cb(
          [{ type, target: node, attributeName, addedNodes: [], removedNodes: [] }],
          entry.observer,
        )
      }
      cur = cur.parentElement
      depth += 1
    }
  }

  interface FakeNode {
    nodeType: number
    parentNode: FakeElement | null
    parentElement: FakeElement | null
    readonly childNodes: FakeNode[]
    readonly isConnected: boolean
    textContent: string
    remove(): void
  }

  function matchSingle(el: FakeElement, sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false

    // Handle trailing :not([...])
    while (rest.includes(':not(')) {
      const idx = rest.indexOf(':not(')
      const close = rest.indexOf(')', idx)
      if (close === -1) break
      const inner = rest.slice(idx + 5, close)
      if (matchSingle(el, inner)) return false
      rest = `${rest.slice(0, idx)}${rest.slice(close + 1)}`.trim()
    }

    const tagMatch = /^([a-z0-9-]+)/i.exec(rest)
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }

    while (rest.length > 0) {
      if (rest.startsWith('[')) {
        const end = rest.indexOf(']')
        if (end === -1) return false
        const body = rest.slice(1, end)
        rest = rest.slice(end + 1)
        const eq = body.indexOf('=')
        if (eq === -1) {
          if (!el.hasAttribute(body.trim())) return false
        } else {
          const name = body.slice(0, eq).trim()
          const expected = body.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
          if (el.getAttribute(name) !== expected) return false
        }
      } else {
        return false
      }
    }
    return true
  }

  function matchesSelector(el: FakeElement, selector: string): boolean {
    return selector.split(',').some(part => matchSingle(el, part.trim()))
  }

  class FakeText implements FakeNode {
    nodeType = 3
    parentNode: FakeElement | null = null
    parentElement: FakeElement | null = null
    childNodes: FakeNode[] = []
    private _data: string
    constructor(data: string) {
      this._data = data
    }
    get isConnected(): boolean {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement) return true
        cur = cur.parentNode
      }
      return false
    }
    get nodeValue(): string {
      return this._data
    }
    set nodeValue(v: string) {
      this._data = String(v ?? '')
    }
    get data(): string {
      return this._data
    }
    set data(v: string) {
      this._data = String(v ?? '')
    }
    get textContent(): string {
      return this._data
    }
    set textContent(v: string) {
      this._data = String(v ?? '')
    }
    remove(): void {
      this.parentNode?.removeChild(this)
    }
  }

  class FakeElement implements FakeNode {
    nodeType = 1
    readonly tagName: string
    readonly nodeName: string
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml'
    parentNode: FakeElement | null = null
    parentElement: FakeElement | null = null
    childNodes: FakeNode[] = []
    attrs = new Map<string, string>()
    style: Record<string, unknown> = {
      setProperty(k: string, v: string) {
        this[k] = v
      },
      removeProperty(k: string) {
        delete this[k]
      },
      getPropertyValue(k: string) {
        return typeof this[k] === 'string' ? (this[k] as string) : ''
      },
    }
    listeners = new Map<string, Set<(ev: unknown) => void>>()
    disabled = false
    hidden = false
    ownerDocument: unknown = null

    constructor(tag: string) {
      this.tagName = tag.toUpperCase()
      this.nodeName = this.tagName
    }

    get isConnected(): boolean {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement) return true
        cur = cur.parentNode
      }
      return false
    }

    get className(): string {
      return this.attrs.get('class') ?? ''
    }
    set className(v: string) {
      if (v) this.attrs.set('class', v)
      else this.attrs.delete('class')
    }

    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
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

    get textContent(): string {
      return this.childNodes.map(c => c.textContent).join('')
    }
    set textContent(v: string) {
      for (const c of [...this.childNodes]) this.removeChild(c)
      if (v) this.appendChild(new FakeText(String(v)))
    }

    setAttribute(name: string, value: string): void {
      this.attrs.set(name, String(value))
      if (name === 'disabled') this.disabled = true
      notifyObservers(this, 'attributes', name)
    }
    removeAttribute(name: string): void {
      this.attrs.delete(name)
      if (name === 'disabled') this.disabled = false
      notifyObservers(this, 'attributes', name)
    }
    getAttribute(name: string): string | null {
      return this.attrs.has(name) ? this.attrs.get(name)! : null
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name)
    }

    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      child.parentElement = this
      this.childNodes.push(child)
      notifyObservers(this, 'childList')
      return child
    }

    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (!ref) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      const idx = this.childNodes.indexOf(ref)
      child.parentNode = this
      child.parentElement = this
      if (idx === -1) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      notifyObservers(this, 'childList')
      return child
    }

    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) this.childNodes.splice(idx, 1)
      child.parentNode = null
      child.parentElement = null
      notifyObservers(this, 'childList')
      return child
    }

    remove(): void {
      this.parentNode?.removeChild(this)
    }

    addEventListener(type: string, fn: (ev: unknown) => void): void {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (ev: unknown) => void): void {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(ev: { type: string; bubbles?: boolean; target?: unknown; currentTarget?: unknown }): boolean {
      ev.target = ev.target ?? this
      let cur: FakeElement | null = this
      while (cur) {
        ev.currentTarget = cur
        const set = cur.listeners.get(ev.type)
        if (set) {
          for (const fn of [...set]) fn(ev)
        }
        if (!ev.bubbles) break
        cur = cur.parentElement
      }
      return true
    }
    click(): void {
      this.dispatchEvent({ type: 'click', bubbles: true })
    }
    focus(): void {}
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 }
    }
    contains(other: FakeNode | null): boolean {
      let cur: FakeNode | null = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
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
      const out: FakeElement[] = []
      const walk = (node: FakeElement) => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  class FakeMutationObserver {
    private readonly cb: (records: FakeMutationRecord[], observer: FakeMutationObserver) => void
    private readonly registrations: ObserverRegistration[] = []
    constructor(cb: (records: FakeMutationRecord[], observer: FakeMutationObserver) => void) {
      this.cb = cb
    }
    observe(target: FakeElement, options: MutationObserverInit = {}): void {
      const entry: ObserverRegistration = { target, options, observer: this, cb: this.cb }
      this.registrations.push(entry)
      mutationObservers.add(entry)
    }
    disconnect(): void {
      for (const entry of this.registrations) {
        mutationObservers.delete(entry)
      }
      this.registrations.length = 0
    }
  }

  class FakeIFrameElement extends FakeElement {}

  const docEl = new FakeElement('html')
  const body = new FakeElement('body')
  docEl.appendChild(body)

  const doc = {
    nodeType: 9,
    documentElement: docEl,
    body,
    activeElement: null as FakeElement | null,
    createElement(tag: string) {
      const el = new FakeElement(tag)
      el.ownerDocument = doc
      return el
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeElement(tag)
      el.ownerDocument = doc
      return el
    },
    createTextNode(text: string) {
      return new FakeText(text)
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector: (s: string) => docEl.querySelector(s),
    querySelectorAll: (s: string) => docEl.querySelectorAll(s),
  }
  docEl.ownerDocument = doc
  body.ownerDocument = doc

  const win = {
    document: doc,
    innerWidth: 1360,
    innerHeight: 860,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ color: 'rgb(235, 233, 227)' }),
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Element: FakeElement,
    Node: FakeElement,
    MutationObserver: FakeMutationObserver,
  }
  ;(doc as { defaultView?: unknown }).defaultView = win

  return { doc, win, FakeElement, FakeIFrameElement, FakeMutationObserver }
}

function mountInteractive(fn: (env: ReturnType<typeof createMinimalDom>) => void): void {
  const g = globalThis as Record<string, unknown>
  const prevWin = g.window
  const prevDoc = g.document
  const prevMO = g.MutationObserver
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevHTMLIFrameElement = g.HTMLIFrameElement
  const prevElement = g.Element
  const prevNode = g.Node
  const env = createMinimalDom()
  g.window = env.win
  g.document = env.doc
  g.MutationObserver = env.FakeMutationObserver
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.HTMLIFrameElement = env.FakeIFrameElement
  g.Element = env.FakeElement
  g.Node = env.FakeElement
  try {
    fn(env)
  } finally {
    g.window = prevWin
    g.document = prevDoc
    g.MutationObserver = prevMO
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.HTMLElement = prevHTMLElement
    g.HTMLIFrameElement = prevHTMLIFrameElement
    g.Element = prevElement
    g.Node = prevNode
  }
}

describe('Step 5E-3 — W-27 Keep-Alive Rain Glass, W-28 Atomic Home Switch, W-23 Tail Thinking Orb & W-22 Seamless Veil', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('W-27: ApsisShellView keeps rain glass mounted & hidden (display:none / hibernated) when homeBackgroundKeepAlive is true', () => {
    const store = createApsisLayoutStore({
      initialWidth: 1360,
      initialPosture: 'home',
      spatialRailEnabled: true,
      storage: createMemoryStorage(),
    })

    const homeHtml = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        railContent: createElement('div', null, 'RAIL'),
        mainContent: createElement('div', null, 'MAIN'),
        homeBackgroundSlot: createElement('canvas', { 'data-rain-canvas': 'warm' }),
        homeBackgroundKeepAlive: true,
        t: tZh,
      }),
    )
    expect(homeHtml).toContain('data-apsis-slot="home-background"')
    expect(homeHtml).toContain('data-apsis-home-bg-state="active"')
    expect(homeHtml).not.toContain('hidden=""')

    for (const posture of ['focus', 'page', 'atlas'] as const) {
      store.setPosture(posture)
      const html = renderToStaticMarkup(
        createElement(ApsisShellView, {
          geometry: resolveShellGeometry(store.getState()),
          drawerOpen: false,
          railContent: createElement('div', null, 'RAIL'),
          mainContent: createElement('div', null, 'MAIN'),
          homeBackgroundSlot: createElement('canvas', { 'data-rain-canvas': 'warm' }),
          homeBackgroundKeepAlive: true,
          t: tZh,
        }),
      )
      expect(html).toContain('data-apsis-slot="home-background"')
      expect(html).toContain('data-apsis-home-bg-state="hibernated"')
      expect(html).toContain('data-rain-canvas="warm"')
      expect(html).toContain('hidden=""')
    }

    // W-30 Option A: when homeBackgroundInFocus is enabled, focus posture keeps the live window backdrop
    // active under the centered reading scrim while page & atlas still hibernate cleanly at 0fps.
    store.setPosture('focus')
    const focusLiveHtml = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        railContent: createElement('div', null, 'RAIL'),
        mainContent: createElement('div', null, 'MAIN'),
        homeBackgroundSlot: createElement('canvas', { 'data-rain-canvas': 'live-focus' }),
        homeBackgroundKeepAlive: true,
        homeBackgroundInFocus: true,
        t: tZh,
      }),
    )
    expect(focusLiveHtml).toContain('data-apsis-slot="home-background"')
    expect(focusLiveHtml).toContain('data-apsis-home-bg-state="active"')
    expect(focusLiveHtml).not.toContain('hidden=""')
    expect(focusLiveHtml.indexOf('data-apsis-slot="home-background"')).toBeLessThan(
      focusLiveHtml.indexOf('data-apsis-scrim-layer="true"'),
    )

    // W-27 persistent conversation keep-alive under .pageShell: when `pageContent` is passed,
    // `mainContent` stays mounted & inert in `[data-apsis-main-conversation-layer="true"]` so
    // closing full-page panels never cold-remounts Lexical / MetalFx / GooeyGroup.
    store.setPosture('page')
    const pageKeepAliveHtml = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        railContent: createElement('div', null, 'RAIL'),
        mainContent: createElement('div', { 'data-live-conv': 'kept' }, 'CONVERSATION'),
        pageContent: createElement('div', { 'data-settings-panel': 'open' }, 'SETTINGS'),
        t: tZh,
      }),
    )
    expect(pageKeepAliveHtml).toContain('data-apsis-main-conversation-layer="true"')
    expect(pageKeepAliveHtml).toContain('data-live-conv="kept"')
    expect(pageKeepAliveHtml).toContain('data-apsis-page-shell="true"')
    expect(pageKeepAliveHtml).toContain('data-settings-panel="open"')
  })

  it('W-28 + W-27: switching to Home from an active fullscreen session waits for the blank session so old chat text never flashes over Rain Window, supports instant cancel, and closes Workshop synchronously', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const sessionsStore = createMutableStore({
        ids: ['s_active_chat'],
        byId: {
          s_active_chat: {
            id: 's_active_chat',
            title: 'Active Fullscreen Chat',
            updatedAt: 5000,
            running: false,
            blank: false,
            retainedBy: { mainView: 1 },
          },
        } as Record<
          string,
          {
            readonly id: string
            readonly title: string
            readonly updatedAt: number
            readonly running: boolean
            readonly blank: boolean
            readonly retainedBy?: { readonly mainView?: number }
          }
        >,
      })

      const startSession = vi.fn()
      const openSession = vi.fn()
      const selectPanel = vi.fn()

      const ctx: SpatialShellContextLike = {
        slots: {
          entries(slotName: string) {
            if (slotName === 'main') {
              return [
                { options: { key: 'apsis-settings' } },
                { options: { key: 'plugins' } },
              ]
            }
            if (slotName === 'sidebar.panellist') {
              return [{ options: { id: 'plugins', order: 1 } }]
            }
            return []
          },
        },
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'uiWorkspace') return { startSession, openSession }
          if (name === 'apsisAgentProfileClient') return { store: createMutableStore(null) }
          if (name === 'apsisMemoryClient') return { store: createMutableStore(null) }
          if (name === 'apsisCoreInfraClient') return { store: createMutableStore(null) }
          return undefined
        },
      }

      const layoutStore = createApsisLayoutStore({
        initialWidth: 1440,
        initialPosture: 'focus',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })

      const stableLayout = { selectPanel }
      let activePanelId: string | null = null

      function BridgeHost() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: stableLayout,
          activePanelId,
          posture: snap.posture,
          drawerPinned: snap.drawerPinned,
          floatingDrawerOpen: snap.floatingDrawerOpen,
          shellRef,
          hasSlotError: false,
          t: tEn,
        })
        return createElement(
          'div',
          { ref: shellRef },
          bridge.railContent,
          bridge.pageChromeHeader,
        )
      }

      act(() => {
        root.render(createElement(BridgeHost))
      })
      expect(layoutStore.getState().posture).toBe('focus')

      // 1. Click left-rail '+' Home button while active non-blank session is foreground.
      act(() => {
        container.querySelector('[data-apsis-rail-id="home"]')!.click()
      })
      expect(startSession).toHaveBeenCalledTimes(1)
      // W-28 atomic invariant: posture MUST remain 'focus' until the blank session replaces mainView!
      expect(layoutStore.getState().posture).toBe('focus')

      // 2. Host RPC finishes and swaps mainView to the blank session -> posture flips to 'home' in the exact same commit!
      act(() => {
        sessionsStore.set({
          ids: ['s_active_chat', 's_blank_home'],
          byId: {
            s_active_chat: {
              id: 's_active_chat',
              title: 'Active Fullscreen Chat',
              updatedAt: 5000,
              running: false,
              blank: false,
              retainedBy: { mainView: 0 },
            },
            s_blank_home: {
              id: 's_blank_home',
              title: '',
              updatedAt: 6000,
              running: false,
              blank: true,
              retainedBy: { mainView: 1 },
            },
          },
        })
      })
      expect(layoutStore.getState().posture).toBe('home')

      // 3. Open Workshop panel over the active non-blank session, then click '+' and cancel by clicking Atlas before RPC resolves.
      act(() => {
        sessionsStore.set({
          ids: ['s_active_chat'],
          byId: {
            s_active_chat: {
              id: 's_active_chat',
              title: 'Active Fullscreen Chat',
              updatedAt: 5000,
              running: false,
              blank: false,
              retainedBy: { mainView: 1 },
            },
          },
        })
        activePanelId = 'plugins'
        layoutStore.setPosture('page')
        root.render(createElement(BridgeHost))
      })
      expect(layoutStore.getState().posture).toBe('page')

      // Closing Workshop page over an active non-blank session synchronously aligns posture -> 'focus'
      act(() => {
        container.querySelector('[data-testid="workshop-page-close-btn"]')!.click()
      })
      expect(layoutStore.getState().posture).toBe('focus')
      expect(selectPanel).toHaveBeenCalledWith(null)

      // Cancellation safety: start Home transition from active chat, then immediately switch to Atlas before blank arrives
      act(() => {
        activePanelId = null
        root.render(createElement(BridgeHost))
      })
      act(() => {
        container.querySelector('[data-apsis-rail-id="home"]')!.click()
      })
      expect(layoutStore.getState().posture).toBe('focus')

      act(() => {
        container.querySelector('[data-apsis-rail-id="atlas"]')!.click()
      })
      expect(layoutStore.getState().posture).toBe('atlas')

      // Late arrival of blank session MUST NOT yank user out of Atlas
      act(() => {
        sessionsStore.set({
          ids: ['s_active_chat', 's_late_blank'],
          byId: {
            s_active_chat: {
              id: 's_active_chat',
              title: 'Active Fullscreen Chat',
              updatedAt: 5000,
              running: false,
              blank: false,
              retainedBy: { mainView: 0 },
            },
            s_late_blank: {
              id: 's_late_blank',
              title: '',
              updatedAt: 7000,
              running: false,
              blank: true,
              retainedBy: { mainView: 1 },
            },
          },
        })
      })
      expect(layoutStore.getState().posture).toBe('atlas')

      act(() => {
        root.unmount()
      })
    })
  })

  it('W-23: portals the live ApsisThinkingOrb to DSH tail [data-chat-running] below long tool chains, respects §5 prose mutex, and cleans up with zero residue', () => {
    expect(classifyProcessStep('tool-call', 'pwsh')).toMatchObject({
      category: 'tool',
      orbState: 'working',
      runningLabelKey: 'chat.process.step.runCommand',
    })

    mountInteractive(({ doc }) => {
      const flowRoot = doc.createElement('div')
      flowRoot.setAttribute('data-chat-flow', '')
      const topTurnProcess = doc.createElement('div')
      topTurnProcess.setAttribute('data-chat-flow-kind', 'turn-process')
      const topNodeHost = doc.createElement('div')
      topNodeHost.setAttribute('data-slot', 'conversation.chat.node')
      topTurnProcess.appendChild(topNodeHost)
      flowRoot.appendChild(topTurnProcess)

      for (const toolName of ['todo_write', 'pwsh', 'find_files', 'read_file', 'browser']) {
        const stepRow = doc.createElement('div')
        stepRow.setAttribute('data-chat-flow-kind', 'assistant-step')
        stepRow.setAttribute('data-turn-process-member', '')
        stepRow.textContent = toolName
        flowRoot.appendChild(stepRow)
      }

      const runningTail = doc.createElement('div')
      runningTail.setAttribute('data-chat-running', '')
      const nativeWhale = doc.createElement('span')
      nativeWhale.textContent = 'Native Whale'
      runningTail.appendChild(nativeWhale)
      flowRoot.appendChild(runningTail)
      doc.body.appendChild(flowRoot)

      const root = createRoot(topNodeHost as unknown as Element)
      const TurnProcessSlot = createApsisTurnProcessSlot(() => tZh)

      let chatSnapshot: LiveChatSnapshotLike = {
        legacy: {
          runningCalls: [{ phase: 'start', name: 'pwsh', turn: 1 }],
        },
      }
      let sessionRunning = true

      function renderSlotHost() {
        return createElement(TurnProcessSlot, {
          node: {
            kind: 'turn-process',
            location: { kind: 'turn', turn: { turn: 1, status: 'open' } },
            data: { turn: 1, toolCallCount: 5 },
          },
          useSession: <R,>(sel: (s: { readonly running?: boolean } | undefined) => R) =>
            sel({ running: sessionRunning }),
          useChat: <R,>(sel: (s: LiveChatSnapshotLike) => R) => sel(chatSnapshot),
        })
      }

      act(() => {
        root.render(renderSlotHost())
      })

      // Live orb is anchored at the tail [data-chat-running] host, NOT duplicated at the top slot
      expect(flowRoot.getAttribute('data-apsis-flow-running')).toBe('true')
      expect(topTurnProcess.getAttribute('data-apsis-turn-collapse')).toBe('true')
      expect(runningTail.getAttribute('data-apsis-tail-orb-host')).toBe('true')
      const tailOrb = runningTail.querySelector('[data-apsis-live-orb="true"]')
      expect(tailOrb).not.toBeNull()
      expect(tailOrb?.getAttribute('data-apsis-live-orb-placement')).toBe('tail')
      expect(runningTail.textContent).toContain('运行命令')
      expect(topNodeHost.querySelector('[data-apsis-live-orb="true"]')).toBeNull()
      expect(topNodeHost.querySelector('[data-apsis-turn-running="true"]')).not.toBeNull()

      // Switch active call to web_search -> tail orb label updates in place
      chatSnapshot = {
        legacy: {
          runningCalls: [{ phase: 'start', name: 'web_search', turn: 1 }],
        },
      }
      act(() => {
        root.render(renderSlotHost())
      })
      expect(runningTail.textContent).toContain('联网检索')

      // §5 single-protagonist mutex: once final prose starts streaming, tail orb yields cleanly
      // while [data-apsis-turn-running="true"] keeps native whale hidden.
      chatSnapshot = {
        legacy: {
          runningCalls: [],
          partial: { turn: 1, step: 6, blocks: [{ kind: 'text', text: '最终回答开始输出' }] },
        },
      }
      act(() => {
        root.render(renderSlotHost())
      })
      expect(runningTail.getAttribute('data-apsis-tail-orb-host')).toBeNull()
      expect(runningTail.querySelector('[data-apsis-tail-orb-portal="true"]')).toBeNull()
      expect(flowRoot.getAttribute('data-apsis-flow-running')).toBe('true')
      expect(topTurnProcess.getAttribute('data-apsis-turn-collapse')).toBe('true')
      expect(runningTail.querySelector('[data-apsis-live-orb="true"]')).toBeNull()
      const anchor = topNodeHost.querySelector('[data-apsis-turn-running="true"]')
      expect(anchor?.getAttribute('data-apsis-streaming-prose')).toBe('true')

      // Unmount / hot-disable leaves zero residue on host DOM
      sessionRunning = false
      act(() => {
        root.unmount()
      })
      expect(runningTail.getAttribute('data-apsis-tail-orb-host')).toBeNull()
      expect(runningTail.querySelector('[data-apsis-tail-orb-portal="true"]')).toBeNull()
      expect(flowRoot.getAttribute('data-apsis-flow-running')).toBeNull()
      expect(topTurnProcess.getAttribute('data-apsis-turn-collapse')).toBeNull()
    })
  })

  it('W-22: tokens.css defines floor-matched composer veil & continuous champagne warm pool across all themes with zero clipped spotlight', () => {
    const tokensCss = readFileSync(resolve(pkgRoot, 'src/styles/tokens.css'), 'utf8')
    expect(tokensCss).toContain('--apsis-composer-seat-base:')
    expect(tokensCss).toContain('--apsis-composer-seat-base-bottom:')
    expect(tokensCss).toContain('--apsis-composer-seat-veil:')
    expect(tokensCss).toContain('--apsis-composer-seat-veil-mask:')
    expect(tokensCss).toContain('--apsis-composer-seat-pool-h:')
    expect(tokensCss).toContain('--apsis-composer-seat-pool:')
    // Veil itself must NOT carry an abruptly clipped warm radial spotlight
    const veilBlockMatch = /--apsis-composer-seat-veil:[\s\S]*?;/u.exec(tokensCss)
    expect(veilBlockMatch?.[0]).not.toContain('radial-gradient')
    expect(veilBlockMatch?.[0]).not.toContain('--apsis-p-warm')
  })
})
