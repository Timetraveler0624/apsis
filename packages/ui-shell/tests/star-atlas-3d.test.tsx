import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ATLAS_BLACKHOLE_ID,
  ATLAS_LOUNGE_SYSTEM_ID,
  ATLAS_MAX_OPEN_WINDOWS,
  ATLAS_TAB_WINDOWS_STORAGE_KEY,
  ATLAS_UNASSIGNED_WORKSPACE_ID,
  ApsisAtlasDeleteModal,
  ApsisAtlasFloatingWindow,
  ApsisAtlasInspector,
  ApsisStarAtlas3D,
  MAX_DIRECT_MOONS,
  MAX_INNER_PLANETS,
  ORBIT_BASES,
  assignSystemOrbits,
  buildAtlasSceneFramePlanFull,
  buildAtlasUniverseModel,
  buildSessionOrbitMoons,
  closeAtlasWindow,
  computeAtlasFlipTransform,
  computeCameraBasis,
  computeGalaxyCam,
  computePlanetFramedTarget,
  createAtlasCosmosRenderer,
  createAtlasMinimizeBridge,
  createInitialWindowsLayout,
  cssColorToRgb01,
  extractLiveMessagesFromEventEntries,
  extractSessionMoonsFromEvents,
  formatAtlasFlipCssTransform,
  formatCanvasRgba,
  hitTest3D,
  loadAtlasPreferences,
  makeOrthonormalBasis,
  matchesAtlasSearch,
  minimizeAtlasWindow,
  openOrFocusAtlasWindow,
  placeStarSystemsIn3D,
  readAtlasWorkspaceFileBlobUrl,
  readAtlasWorkspaceFileText,
  renderAtlasFallback2D,
  resolveAtlasSkyPalette,
  resolveTargetAtlasWindowGeometry,
  resolveWheelTierTransition,
  rgb01ToHex,
  saveAtlasPreferences,
  stepAtlasPhysics,
  stepBackAtlasTier,
  toggleTileAtlasWindows,
  updateAtlasWindowGeometry,
  type AtlasBodyOrbitState,
  type AtlasMoonItem,
  type AtlasNavigationCommand,
  type AtlasSessionNode,
} from '../src/client/atlas/index.js'
import { createApsisHeaderUtilitiesSlot } from '../src/client/chat/HeaderWidgets.js'
import { LoungeHeader } from '../src/client/lounge/components/LoungeHeader.js'
import {
  APSIS_SHELL_EN,
  APSIS_SHELL_ZH,
  createShellTranslator,
} from '../src/client/i18n.js'
import type {
  NavigationCharacterItem,
  NavigationSessionItem,
} from '../src/client/navigation/index.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  createApsisLayoutStore,
  resolveShellGeometry,
} from '../src/client/shell/layout-store.js'

// ---------------------------------------------------------------------------
// Minimal Pure-Node Interactive DOM Harness (React 19 compatible, no jsdom)
// ---------------------------------------------------------------------------

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  key: string
  preventDefault(): void
  stopPropagation(): void
}

function createFakeEvent(
  type: string,
  init?: { bubbles?: boolean; cancelable?: boolean; key?: string },
): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    target: null,
    currentTarget: null,
    key: init?.key ?? '',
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
  type Listener = { fn: (e: FakeEvent) => void; capture: boolean }

  function matchesSimple(el: FakeElement, selector: string): boolean {
    const trimmed = selector.trim()
    if (!trimmed) return false
    const attrMatches = [...trimmed.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
    const tagMatch = trimmed.match(/^[a-zA-Z0-9-]+/)
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false
    for (const m of attrMatches) {
      const attrName = m[1]!
      const expected = m[2]
      if (!el.hasAttribute(attrName)) return false
      if (expected !== undefined && el.getAttribute(attrName) !== expected) return false
    }
    return true
  }

  class FakeNode {
    readonly nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    private listeners = new Map<string, Set<Listener>>()

    constructor(nodeType: number, ownerDocument: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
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
      child.parentNode = this
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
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

    remove(): void {
      if (this.parentNode) this.parentNode.removeChild(this)
    }

    addEventListener(
      type: string,
      fn: (e: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add({ fn, capture })
    }

    removeEventListener(
      type: string,
      fn: (e: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const set = this.listeners.get(type)
      if (!set) return
      for (const item of [...set]) {
        if (item.fn === fn && item.capture === capture) set.delete(item)
      }
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const item of [...set]) {
            if (item.capture) item.fn(event)
          }
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const item of [...set]) {
            if (!item.capture) item.fn(event)
          }
        }
        if (!event.bubbles || event.propagationStopped) break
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
    readonly style: Record<string, unknown> = {
      setProperty() {},
      removeProperty() {},
      getPropertyValue: () => '',
    }
    width = 1440
    height = 900
    clientWidth = 1440
    clientHeight = 900
    scrollTop = 0
    scrollHeight = 400
    private _value = ''
    private _innerHTML = ''
    selected = false
    checked = false
    oninput: unknown = null
    onchange: unknown = null
    private ieListeners = new Map<string, Set<(e: FakeEvent & { propertyName?: string }) => void>>()

    constructor(tagName: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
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
    get innerHTML(): string {
      return this._innerHTML
    }
    set innerHTML(v: string) {
      this._innerHTML = String(v)
      this.childNodes = []
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      return this.attributes.get('type') ?? (this.tagName === 'INPUT' ? 'text' : '')
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
    }
    get textContent(): string {
      if (this._innerHTML && this.childNodes.length === 0) return this._innerHTML
      return this.childNodes
        .map(n =>
          n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : '',
        )
        .join('')
    }
    set textContent(v: string) {
      this._innerHTML = ''
      this.childNodes = []
      if (v) this.appendChild(new FakeText(String(v), this.ownerDocument!))
    }
    setAttribute(name: string, value: string): void {
      const normalized = name.toLowerCase()
      this.attributes.set(normalized, String(value))
      if (normalized === 'value') this._value = String(value)
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name.toLowerCase()) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase())
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name.toLowerCase())
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900 }
    }
    getContext(): null {
      return null
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('focus', { bubbles: false }))
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur instanceof FakeElement && matchesSimple(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    contains(other: FakeNode | null): boolean {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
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
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    querySelectorAll(selector: string): FakeElement[] {
      const result: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSimple(child, selector)) result.push(child)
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
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    readonly defaultView: Record<string, unknown>
    readonly baseURI = 'http://127.0.0.1:4200/'
    activeElement: FakeElement | null = null
    oninput: unknown = null
    onchange: unknown = null
    private ieListeners = new Map<string, Set<(e: FakeEvent & { propertyName?: string }) => void>>()

    constructor() {
      super(9, null)
      this.ownerDocument = this
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)

      const winListeners = new Map<string, Set<Listener>>()
      this.defaultView = {
        document: this,
        innerWidth: 1440,
        innerHeight: 900,
        devicePixelRatio: 1,
        Event: FakeEventCtor,
        HTMLElement: FakeElement,
        HTMLIFrameElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLCanvasElement: FakeElement,
        Node: FakeNode,
        location: { href: this.baseURI },
        getSelection: () => ({
          anchorNode: null,
          anchorOffset: 0,
          focusNode: null,
          focusOffset: 0,
          rangeCount: 0,
        }),
        getComputedStyle: () => ({
          getPropertyValue: () => '',
        }),
        matchMedia: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }),
        addEventListener(type: string, fn: (e: FakeEvent) => void) {
          let set = winListeners.get(type)
          if (!set) {
            set = new Set()
            winListeners.set(type, set)
          }
          set.add({ fn, capture: false })
        },
        removeEventListener(type: string, fn: (e: FakeEvent) => void) {
          const set = winListeners.get(type)
          if (!set) return
          for (const item of [...set]) {
            if (item.fn === fn) set.delete(item)
          }
        },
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
      return this.documentElement.querySelector(`[id="${id}"]`)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  function FakeEventCtor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    return createFakeEvent(type, init)
  }

  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)

  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLTextAreaElement: (globalThis as Record<string, unknown>).HTMLTextAreaElement,
    HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
    HTMLCanvasElement: (globalThis as Record<string, unknown>).HTMLCanvasElement,
    Node: (globalThis as Record<string, unknown>).Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  ;(globalThis as Record<string, unknown>).window = doc.defaultView
  ;(globalThis as Record<string, unknown>).document = doc
  ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLIFrameElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLInputElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLTextAreaElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLSelectElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLCanvasElement = FakeElement
  ;(globalThis as Record<string, unknown>).Node = FakeNode
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  return {
    doc,
    container,
    cleanup() {
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k]
        else (globalThis as Record<string, unknown>)[k] = v
      }
    },
  }
}

const ALL_THEMES = [
  'nord',
  'neutral-gray',
  'graphite',
  'warm-charcoal',
  'slate-teal',
  'mist-violet',
  'night',
  'blue-hour',
  'misty-rain',
  'ink-teal',
] as const

const TEST_VIEWPORT = {
  width: 1440,
  height: 900,
  leftInsetPx: 74,
} as const

function makeCharacter(id: string, name: string, color: string): NavigationCharacterItem {
  return {
    agentId: id,
    displayName: name,
    accentColor: color,
    presence: 'awake',
    sessionCount: 3,
    latestSessionId: `s-${id}-1`,
  }
}

function makeSession(
  id: string,
  overrides: Partial<NavigationSessionItem> = {},
): NavigationSessionItem {
  return {
    id,
    title: `Session ${id}`,
    agentId: 'agent-alpha',
    modeKind: 'chat',
    workspaceId: 'ws-apsis',
    workspaceTitle: 'Apsis Core',
    cwd: '/workspace/apsis',
    updatedAt: Date.now() - 5 * 60_000,
    running: false,
    pinned: false,
    archived: false,
    blank: false,
    isFork: false,
    isTriggerSession: false,
    triggerRuleId: null,
    hasUnreadTrigger: false,
    ...overrides,
  }
}

function makeTestUniverseLabels() {
  return {
    defaultPartnerName: 'Default Partner',
    loungeSystemName: 'Lounge',
    loungeSystemDesc: 'Multi-partner group rooms',
    unassignedWorkspaceName: 'Daily Space',
    unassignedWorkspaceDesc: 'Unassigned conversations',
    blackHoleSystemName: 'Archive Black Hole',
    blackHoleSystemDesc: 'Archived sessions',
    untitledSession: 'Untitled',
    workspaceDescFallback: 'Workspace',
    partnerDescFallback: 'Partner',
  } as const
}

describe('Step 5D Star Atlas 3D — math & theme harmony', () => {
  it('resolves valid RGB sky palettes across all 10 Apsis themes and unknown fallbacks', () => {
    for (const theme of ALL_THEMES) {
      const palette = resolveAtlasSkyPalette(theme)
      for (const key of ['bgTop', 'bgBot', 'nebA', 'nebB', 'nebWarm'] as const) {
        const rgb = palette[key]
        expect(rgb).toHaveLength(3)
        for (const c of rgb) {
          expect(Number.isFinite(c)).toBe(true)
          expect(c).toBeGreaterThanOrEqual(0)
          expect(c).toBeLessThanOrEqual(1)
        }
      }
    }
    const fallback = resolveAtlasSkyPalette('non-existent-theme')
    expect(fallback.bgTop).toHaveLength(3)
  })

  it('converts CSS colors cleanly to RGB01, hex, and canvas rgba without hardcoded literals', () => {
    const rgb = cssColorToRgb01('#88C0D0')
    expect(rgb[0]).toBeCloseTo(0x88 / 255, 3)
    expect(rgb[1]).toBeCloseTo(0xc0 / 255, 3)
    expect(rgb[2]).toBeCloseTo(0xd0 / 255, 3)
    expect(rgb01ToHex(rgb).toLowerCase()).toBe('#88c0d0')
    expect(formatCanvasRgba(rgb, 0.5)).toBe('rgba(136,192,208,0.500)')

    const shortRgb = cssColorToRgb01('#f80')
    expect(rgb01ToHex(shortRgb).toLowerCase()).toBe('#ff8800')
  })

  it('builds a clean orthonormal 3D basis for inclined orbital planes', () => {
    const basis = makeOrthonormalBasis([0.2, 0.94, 0.27])
    const dotUV =
      basis.u[0] * basis.v[0] + basis.u[1] * basis.v[1] + basis.u[2] * basis.v[2]
    const dotUN =
      basis.u[0] * basis.n[0] + basis.u[1] * basis.n[1] + basis.u[2] * basis.n[2]
    const dotVN =
      basis.v[0] * basis.n[0] + basis.v[1] * basis.n[1] + basis.v[2] * basis.n[2]
    expect(Math.abs(dotUV)).toBeLessThan(1e-6)
    expect(Math.abs(dotUN)).toBeLessThan(1e-6)
    expect(Math.abs(dotVN)).toBeLessThan(1e-6)
  })
})

describe('Step 5D Star Atlas 3D — data adapter, dynamic placement & moons', () => {
  it('places 12+ dynamic star systems and the Black Hole in non-overlapping 3D space', () => {
    const descriptors = [
      ...Array.from({ length: 12 }, (_, idx) => ({ id: `sys-${idx}` })),
      { id: ATLAS_LOUNGE_SYSTEM_ID, isLounge: true },
    ]
    const placed = placeStarSystemsIn3D(descriptors)
    expect(placed.positions.size).toBe(13)
    expect(placed.blackHolePos[0]).toBeGreaterThan(100)

    const allCoords = [...placed.positions.values(), placed.blackHolePos]
    for (let i = 0; i < allCoords.length; i += 1) {
      for (let j = i + 1; j < allCoords.length; j += 1) {
        const a = allCoords[i]!
        const b = allCoords[j]!
        const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
        expect(dist).toBeGreaterThan(25)
      }
    }
  })

  it('projects active sessions, Lounge rooms, unassigned workspace -> Daily Space, and archived sessions', () => {
    const characters = [
      makeCharacter('agent-alpha', 'Alpha', '#88C0D0'),
      makeCharacter('agent-beta', 'Beta', '#C8A882'),
    ]
    const sessions = [
      makeSession('s-1', { agentId: 'agent-alpha', workspaceId: 'ws-apsis', workspaceTitle: 'Apsis Core' }),
      makeSession('s-2', { agentId: 'agent-beta', workspaceId: null, workspaceTitle: null, cwd: null }),
      makeSession('s-archived', { agentId: 'agent-alpha', archived: true, title: 'Old Archived Note' }),
    ]
    const universe = buildAtlasUniverseModel({
      sessions,
      characters,
      workspaces: [{ workspaceId: 'ws-apsis', title: 'Apsis Core', path: '/workspace/apsis' }],
      groupChatSnapshot: {
        groups: [
          {
            sessionId: 'grp-lounge-1',
            title: 'Design Review Room',
            topic: 'Star Atlas 3D',
            memberAgentIds: ['agent-alpha', 'agent-beta'],
            updatedAt: Date.now() - 60_000,
          } as never,
        ],
      },
      labels: makeTestUniverseLabels(),
    })

    expect(universe.activeSessions.map(s => s.id)).toContain('s-1')
    expect(universe.activeSessions.map(s => s.id)).toContain('s-2')
    expect(universe.activeSessions.map(s => s.id)).toContain('grp-lounge-1')
    expect(universe.archivedSessions.map(s => s.id)).toEqual(['s-archived'])

    // Lounge hub exists in partner lens
    const loungeSys = universe.partnerSystems.find(s => Boolean(s.isLounge))
    expect(loungeSys).toBeDefined()
    const loungeSession = universe.activeSessions.find(s => s.id === 'grp-lounge-1')
    expect(loungeSession?.isGroup).toBe(true)
    expect(loungeSession?.partnerId).toBe(loungeSys?.id)

    // Unassigned workspace routes cleanly into Daily Space
    const dailySys = universe.workspaceSystems.find(s => s.id === ATLAS_UNASSIGNED_WORKSPACE_ID)
    expect(dailySys).toBeDefined()
    const dailySession = universe.activeSessions.find(s => s.id === 's-2')
    expect(dailySession?.workspaceId).toBe(ATLAS_UNASSIGNED_WORKSPACE_ID)

    // Fuzzy query matches title, workspace, and partner
    expect(matchesAtlasSearch(loungeSession!, 'design')).toBe(true)
    expect(matchesAtlasSearch(dailySession!, 'beta')).toBe(true)
    expect(matchesAtlasSearch(dailySession!, 'nonexistent-xyz')).toBe(false)
  })

  it('extracts Artifacts, modified code files, and media moons, capping direct moons at 6 + outermost overflow cluster', () => {
    const events = [
      {
        seq: 1,
        type: 'user/message',
        data: {
          content: [
            { type: 'text', text: 'Check this mockup and clip' },
            { type: 'image', mimeType: 'image/png', url: 'data:image/png;base64,AAAA', name: 'mockup.png' },
            { type: 'file', mimeType: 'video/mp4', name: 'turntable.mp4' },
          ],
        },
      },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          message: {
            content: [
              {
                type: 'text',
                text: [
                  '```html title="Star Map Preview"\n<section>Hello Cosmos</section>\n```',
                  '```mermaid title="Orbit Flow"\ngraph TD\n  Galaxy --> System --> Planet\n```',
                ].join('\n\n'),
              },
            ],
          },
        },
      },
      {
        seq: 3,
        type: 'workspace/changes',
        data: {
          turn: 1,
          files: [
            {
              path: 'src/client/atlas/atlasWebGLRenderer.ts',
              status: 'modified',
              added: 42,
              deleted: 5,
            },
          ],
        },
      },
    ]

    const extracted = extractSessionMoonsFromEvents({
      sessionId: 's-1',
      eventSourceSnapshot: { events },
    })
    const kinds = new Set(extracted.map(m => m.type))
    expect(kinds.has('artifact')).toBe(true)
    expect(kinds.has('code')).toBe(true)
    expect(kinds.has('image')).toBe(true)
    expect(kinds.has('video')).toBe(true)

    // Test overflow capping (>6 items + binary file forced into outermost cluster satellite)
    const manyMoons: AtlasMoonItem[] = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `m-${idx}`,
        sessionId: 's-1',
        type: (idx % 2 === 0 ? 'code' : 'artifact') as 'code' | 'artifact',
        name: `item-${idx}.ts`,
        detail: `detail-${idx}`,
      })),
      {
        id: 'm-bin',
        sessionId: 's-1',
        type: 'code',
        name: 'bundle.wasm',
        detail: 'Binary asset',
        binary: true,
      },
    ]

    const orbitMoons = buildSessionOrbitMoons('s-1', manyMoons, count => ({
      name: `+${count} archived deliverables`,
      detail: `${count} overflow items`,
    }))
    const direct = orbitMoons.filter(m => !m.isCluster)
    const cluster = orbitMoons.find(m => m.isCluster)
    expect(direct).toHaveLength(MAX_DIRECT_MOONS)
    expect(cluster).toBeDefined()
    expect(cluster?.items?.length).toBe(3) // 2 overflow + 1 binary
    expect(cluster?.items?.some(i => i.id === 'm-bin')).toBe(true)
    // Cluster sits strictly on the outermost satellite ring
    const maxDirectRadius = Math.max(...direct.map(m => m.radius))
    expect(cluster!.radius).toBeGreaterThan(maxDirectRadius)
  })
})

describe('Step 5D Star Atlas 3D — orbits, Kuiper Belt, camera, LOD & hitTest', () => {
  it('caps inner planetary rings at 24 and routes 100+ older sessions into the bounded Kuiper Belt', () => {
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]
    const now = Date.now()
    const sessions: NavigationSessionItem[] = Array.from({ length: 120 }, (_, i) =>
      makeSession(`s-${i}`, {
        agentId: 'agent-alpha',
        updatedAt: now - i * 3600_000,
      }),
    )
    sessions.push(
      makeSession('s-arch-1', {
        agentId: 'agent-alpha',
        archived: true,
        updatedAt: now - 90_000_000,
      }),
    )

    const universe = buildAtlasUniverseModel({
      sessions,
      characters,
      labels: makeTestUniverseLabels(),
      nowMs: now,
    })

    const bodyMap = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyMap, true)

    let innerCount = 0
    let kuiperCount = 0
    for (const s of universe.activeSessions) {
      const b = bodyMap.get(s.id)
      expect(b).toBeDefined()
      if (b!.ringType === 'kuiper') {
        kuiperCount += 1
        expect(b!.radius).toBeGreaterThanOrEqual(20.8)
        expect(b!.radius).toBeLessThanOrEqual(31.2)
      } else {
        innerCount += 1
        expect(b!.ringType).toBe('orbit')
        expect(b!.orbitIdx).toBeGreaterThanOrEqual(0)
        expect(b!.orbitIdx).toBeLessThan(4)
      }
    }
    expect(innerCount).toBe(MAX_INNER_PLANETS)
    expect(kuiperCount).toBe(120 - MAX_INNER_PLANETS)

    const archBody = bodyMap.get('s-arch-1')
    expect(archBody?.ringType).toBe('archive')
    expect(archBody?.sysId).toBe(ATLAS_BLACKHOLE_ID)
  })

  it('frames focused planets to the left 1/3 when a floating window is open, enforces hit priority & Smart Hover Brake', () => {
    const planetPos: [number, number, number] = [10, 0, 0]
    const framed = computePlanetFramedTarget(planetPos, 0.25, 0.42, 12.2, true)
    const unframed = computePlanetFramedTarget(planetPos, 0.25, 0.42, 12.2, false)
    expect(unframed).toEqual(planetPos)
    expect(framed[0]).not.toBe(planetPos[0])

    const dummySession: AtlasSessionNode = {
      id: 's-1',
      title: 'Session 1',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 5,
      pinned: false,
      streaming: false,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [],
    }
    const dummyMoon = {
      id: 'm-1',
      sessionId: 's-1',
      type: 'artifact' as const,
      name: 'Chart',
      detail: 'Mermaid',
      radius: 2.2,
      angle0: 0,
      speed: 0.3,
      basis: makeOrthonormalBasis([0, 1, 0]),
    }

    const hit = hitTest3D(
      [
        {
          kind: 'system',
          id: 'agent-alpha',
          data: {
            id: 'agent-alpha',
            name: 'Alpha',
            desc: '',
            color: '#88C0D0',
            pos: [0, 0, 0],
          },
          x: 500,
          y: 400,
          r: 40,
          vz: 15,
          count: 2,
          matchCount: 0,
        },
        {
          kind: 'planet',
          id: 's-1',
          data: dummySession,
          x: 500,
          y: 400,
          r: 20,
          vz: 12,
          isKuiper: false,
          isArchived: false,
        },
        {
          kind: 'moon',
          id: 'm-1',
          data: dummyMoon,
          parentSession: dummySession,
          x: 500,
          y: 400,
          r: 12,
          vz: 11,
        },
      ],
      500,
      400,
    )
    expect(hit?.kind).toBe('moon')

    const u = buildAtlasUniverseModel({
      sessions: [makeSession('s-1'), makeSession('s-arch', { archived: true })],
      characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
      labels: makeTestUniverseLabels(),
    })

    // Wheel LOD transitions & right-click step back
    expect(
      resolveWheelTierTransition({
        tier: 'planet',
        activeSystemId: 'agent-alpha',
        activePlanetId: 's-1',
        nextDist: 30,
        camPos: [0, 0, 30],
        universe: u,
        lens: 'partner',
      }).nextTier,
    ).toBe('system')
    expect(
      resolveWheelTierTransition({
        tier: 'system',
        activeSystemId: 'agent-alpha',
        activePlanetId: null,
        nextDist: 140,
        camPos: [0, 0, 140],
        universe: u,
        lens: 'partner',
      }).nextTier,
    ).toBe('galaxy')
    expect(stepBackAtlasTier('planet')).toBe('system')
    expect(stepBackAtlasTier('system')).toBe('galaxy')

    // Smart Hover Brake slows moon clock when hovering a moon
    const gCam = computeGalaxyCam(1440)
    const stateHover = {
      orbitClock: 0,
      orbitRate: 1,
      moonClock: 0,
      moonRate: 1,
      bhPull: 0,
      bhDanger: 0,
      morphFlash: 0,
    }
    const stateFree = {
      orbitClock: 0,
      orbitRate: 1,
      moonClock: 0,
      moonRate: 1,
      bhPull: 0,
      bhDanger: 0,
      morphFlash: 0,
    }
    const bm = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(u, 'partner', bm, true)

    stepAtlasPhysics({
      dt: 0.05,
      reducedMotion: false,
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      tier: 'planet',
      activePlanetId: 's-1',
      hasOpenWindow: false,
      hoveredKind: 'moon',
      inspectingMoon: false,
      draggingPlanet: null,
      pointerActive: false,
      cam: { ...gCam, target: [...gCam.target] },
      targetCam: { ...gCam, target: [...gCam.target] },
      state: stateHover,
    })
    stepAtlasPhysics({
      dt: 0.05,
      reducedMotion: false,
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      tier: 'planet',
      activePlanetId: 's-1',
      hasOpenWindow: false,
      hoveredKind: null,
      inspectingMoon: false,
      draggingPlanet: null,
      pointerActive: false,
      cam: { ...gCam, target: [...gCam.target] },
      targetCam: { ...gCam, target: [...gCam.target] },
      state: stateFree,
    })
    expect(stateHover.moonClock).toBeLessThan(stateFree.moonClock)

    // Unified vz-sorted frame plan draws back-to-front cleanly
    const plan = buildAtlasSceneFramePlanFull({
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      camBasis: computeCameraBasis(gCam),
      viewportW: 1440,
      viewportH: 900,
      tier: 'galaxy',
      activeSystemId: null,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 48,
      timeSec: 1.0,
      moonClock: 0,
      warmRgb: [0.85, 0.72, 0.54],
    })
    expect(plan.drawList.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < plan.drawList.length; i += 1) {
      expect(plan.drawList[i - 1]!.vz).toBeGreaterThanOrEqual(plan.drawList[i]!.vz)
    }
  })
})

describe('Step 5D Star Atlas 3D — floating window layout & toggleable Tile <-> Restore', () => {
  it('enforces 6-window soft cap and restores exact pre-tile geometry on second Tile toggle', () => {
    let state = createInitialWindowsLayout()
    for (let i = 1; i <= 7; i += 1) {
      const opened = openOrFocusAtlasWindow(state, `s-${i}`, TEST_VIEWPORT)
      state = opened.state
      if (i <= ATLAS_MAX_OPEN_WINDOWS) {
        expect(opened.autoMinimizedId).toBeNull()
      } else {
        // 7th window auto-minimizes oldest unfocused window (`s-1`)
        expect(opened.autoMinimizedId).toBe('s-1')
      }
    }

    const visibleBefore = state.windows.filter(w => !w.minimized)
    expect(visibleBefore).toHaveLength(ATLAS_MAX_OPEN_WINDOWS)

    // Customize geometry on s-2 and s-3 before tiling
    state = updateAtlasWindowGeometry(state, 's-2', { x: 180, y: 120, w: 420, h: 460 }, TEST_VIEWPORT)
    state = updateAtlasWindowGeometry(state, 's-3', { x: 760, y: 210, w: 390, h: 480 }, TEST_VIEWPORT)
    const beforeS2 = state.windows.find(w => w.sessionId === 's-2')!
    const beforeS3 = state.windows.find(w => w.sessionId === 's-3')!

    // First click -> Tile
    const tiledRes = toggleTileAtlasWindows(state, TEST_VIEWPORT)
    expect(tiledRes.action).toBe('tiled')
    if (tiledRes.action === 'tiled') {
      expect(tiledRes.count).toBe(ATLAS_MAX_OPEN_WINDOWS)
    }
    expect(tiledRes.state.isTiled).toBe(true)
    expect(tiledRes.state.preTileSnapshot).not.toBeNull()

    const tiledS2 = tiledRes.state.windows.find(w => w.sessionId === 's-2')!
    expect(tiledS2.x).not.toBe(beforeS2.x)

    // Second click -> Restore exact pre-tile geometry!
    const restoredRes = toggleTileAtlasWindows(tiledRes.state, TEST_VIEWPORT)
    expect(restoredRes.action).toBe('restored')
    expect(restoredRes.state.isTiled).toBe(false)
    expect(restoredRes.state.preTileSnapshot).toBeNull()

    const restoredS2 = restoredRes.state.windows.find(w => w.sessionId === 's-2')!
    const restoredS3 = restoredRes.state.windows.find(w => w.sessionId === 's-3')!
    expect(restoredS2.x).toBe(beforeS2.x)
    expect(restoredS2.y).toBe(beforeS2.y)
    expect(restoredS2.w).toBe(beforeS2.w)
    expect(restoredS2.h).toBe(beforeS2.h)
    expect(restoredS3.x).toBe(beforeS3.x)
    expect(restoredS3.y).toBe(beforeS3.y)

    // Manual drag after tiling clears tiled state
    const tiledAgain = toggleTileAtlasWindows(restoredRes.state, TEST_VIEWPORT)
    expect(tiledAgain.state.isTiled).toBe(true)
    const dragged = updateAtlasWindowGeometry(
      tiledAgain.state,
      's-2',
      { x: 250, y: 150 },
      TEST_VIEWPORT,
    )
    expect(dragged.isTiled).toBe(false)
    expect(dragged.preTileSnapshot).toBeNull()

    // Closing a window removes it cleanly
    const afterClose = closeAtlasWindow(dragged, 's-2')
    expect(afterClose.windows.some(w => w.sessionId === 's-2')).toBe(false)
  })

  it('persists and restores Atlas preferences via localStorage safely', () => {
    const store = new Map<string, string>()
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    }
    const opened = openOrFocusAtlasWindow(createInitialWindowsLayout(), 's-alpha', TEST_VIEWPORT)
    saveAtlasPreferences(
      {
        version: 1,
        lens: 'workspace',
        kuiperDepth: 78,
        windows: opened.state.windows,
        focusedSessionId: opened.state.focusedSessionId,
        zCounter: opened.state.zCounter,
        isTiled: opened.state.isTiled,
        preTileSnapshot: opened.state.preTileSnapshot,
      },
      mockStorage,
    )
    const loaded = loadAtlasPreferences(mockStorage)
    expect(loaded.lens).toBe('workspace')
    expect(loaded.kuiperDepth).toBe(78)
    expect(loaded.windows).toHaveLength(1)
    expect(loaded.windows[0]?.sessionId).toBe('s-alpha')
  })
})

describe('Step 5D Star Atlas 3D — live session bridge parser', () => {
  it('parses durable messages, tool calls, surfaceOp.replace, and merges transient live-chunks cleanly', () => {
    const entries = [
      {
        type: 'durable',
        event: { seq: 1, type: 'user/message', data: { content: 'Old compacted user message' } },
      },
      {
        type: 'durable',
        event: { seq: 2, type: 'assistant/message', data: { content: 'Old compacted reply' } },
      },
      {
        type: 'durable',
        event: {
          seq: 3,
          type: 'system/compaction',
          surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
        },
      },
      {
        type: 'durable',
        event: { seq: 4, type: 'user/message', data: { content: 'Show me the 3D star atlas' } },
      },
      {
        type: 'durable',
        event: {
          seq: 5,
          type: 'tool/call',
          data: { callId: 't-1', name: 'edit_file' },
        },
      },
      {
        type: 'durable',
        event: {
          seq: 6,
          type: 'tool/result',
          data: { message: { source: { callId: 't-1' }, isError: false } },
        },
      },
      {
        type: 'transient',
        event: {
          seq: 7,
          type: 'assistant/live-chunk',
          data: {
            turn: 2,
            step: 0,
            chunk: { type: 'reasoning-delta', text: 'Planning WebGL2 passes…' },
          },
        },
      },
      {
        type: 'transient',
        event: {
          seq: 8,
          type: 'assistant/live-chunk',
          data: {
            turn: 2,
            step: 0,
            chunk: { type: 'text-delta', text: 'Rendering 3D cosmos now!' },
          },
        },
      },
    ]

    const messages = extractLiveMessagesFromEventEntries(entries)
    // Compaction replaced seq 1..2; seq 4 user + durable tool summary + merged live streaming assistant
    expect(messages.length).toBeGreaterThanOrEqual(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.text).toBe('Show me the 3D star atlas')
    const liveMsg = messages.find(m => m.streaming)
    expect(liveMsg).toBeDefined()
    expect(liveMsg?.reasoning).toContain('Planning WebGL2 passes')
    expect(liveMsg?.text).toBe('Rendering 3D cosmos now!')
    const toolMsg = messages.find(m => (m.tools?.length ?? 0) > 0)
    expect(toolMsg?.tools?.[0]?.name).toBe('edit_file')
    expect(toolMsg?.tools?.[0]?.status).toBe('done')
  })
})

describe('Step 5D Star Atlas 3D — UI components, multi-session retain/release & shell posture', () => {
  let dom: ReturnType<typeof createInteractiveDom> | null = null
  let root: Root | null = null

  beforeEach(() => {
    dom = createInteractiveDom()
    root = createRoot(dom.container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount()
      })
      root = null
    }
    dom?.cleanup()
    dom = null
    vi.restoreAllMocks()
  })

  it('maintains 100% 1:1 zh/en key and placeholder parity across all atlas.* keys', () => {
    const zhKeys = Object.keys(APSIS_SHELL_ZH).filter(k => k.startsWith('atlas.'))
    const enKeys = Object.keys(APSIS_SHELL_EN).filter(k => k.startsWith('atlas.'))
    expect(zhKeys.length).toBeGreaterThan(60)
    expect(enKeys).toEqual(zhKeys)
    for (const k of zhKeys) {
      const zhVal = APSIS_SHELL_ZH[k as keyof typeof APSIS_SHELL_ZH]
      const enVal = APSIS_SHELL_EN[k as keyof typeof APSIS_SHELL_EN]
      const zhPlaceholders = [...zhVal.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort()
      const enPlaceholders = [...enVal.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort()
      expect(enPlaceholders).toEqual(zhPlaceholders)
    }
  })

  it('mounts ApsisStarAtlas3D, switches lenses, opens & retains live floating window, toggles Tile <-> Restore, and releases on close', async () => {
    const releaseSpy = vi.fn()
    const promptSpy = vi.fn().mockResolvedValue({ ok: true })
    const retainSpy = vi.fn().mockReturnValue({
      sessionId: 's-1',
      binding: {
        session: {
          getSnapshot: () => ({ running: false, loadingOlder: false }),
          subscribe: () => () => {},
          prompt: promptSpy,
          cancel: vi.fn(),
        },
        eventSource: {
          getSnapshot: () => ({
            entries: [
              { type: 'durable', event: { seq: 1, type: 'user/message', data: { content: 'Hello from Atlas' } } },
              { type: 'durable', event: { seq: 2, type: 'assistant/message', data: { content: 'Orbit telemetry online.' } } },
            ],
            hasMore: false,
          }),
          subscribe: () => () => {},
        },
      },
      release: releaseSpy,
    })

    const mockCtx = {
      get: (name: string) => {
        if (name === 'sessions') return { retain: retainSpy }
        return undefined
      },
    }

    const sessions = [makeSession('s-1', { title: 'Cosmos Alpha' })]
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]
    const t = createShellTranslator('zh')

    const navCmd: AtlasNavigationCommand = {
      seq: 1,
      kind: 'fly-planet',
      targetId: 's-1',
      openWindow: true,
    }

    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          ctx: mockCtx,
          sessions,
          characters,
          navigationCommand: navCmd,
          t,
        }),
      )
    })

    const atlasRoot = dom!.container.querySelector('[data-apsis-star-atlas="true"]')
    expect(atlasRoot).not.toBeNull()
    expect(atlasRoot?.getAttribute('data-atlas-lens')).toBe('partner')

    // Floating window opened and retained live session with source: 'atlasWindow'
    expect(retainSpy).toHaveBeenCalledWith('s-1', expect.objectContaining({ source: 'atlasWindow' }))
    const floatingWin = dom!.container.querySelector('[data-apsis-atlas-window="s-1"]')
    expect(floatingWin).not.toBeNull()
    expect(floatingWin?.textContent).toContain('Hello from Atlas')
    expect(floatingWin?.textContent).toContain('Orbit telemetry online.')

    // Toggle Tile <-> Restore button flips cleanly
    const tileBtn = dom!.container.querySelector('[data-atlas-tile-btn="true"]')
    expect(tileBtn).not.toBeNull()
    expect(tileBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(atlasRoot?.getAttribute('data-atlas-tiled')).toBe('false')
    expect(tileBtn?.textContent).toContain('平铺')

    await act(async () => {
      tileBtn!.click()
    })
    expect(tileBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(atlasRoot?.getAttribute('data-atlas-tiled')).toBe('true')
    expect(tileBtn?.textContent).toContain('恢复布局')

    await act(async () => {
      tileBtn!.click()
    })
    expect(tileBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(atlasRoot?.getAttribute('data-atlas-tiled')).toBe('false')
    expect(tileBtn?.textContent).toContain('平铺')

    // Switch lens to Workspace
    const wsLensBtn = dom!.container.querySelector('[data-atlas-lens-btn="workspace"]')
    await act(async () => {
      wsLensBtn!.click()
    })
    expect(atlasRoot?.getAttribute('data-atlas-lens')).toBe('workspace')

    // Close floating window -> releases session reference cleanly!
    const closeBtn = floatingWin!.querySelector('[aria-label="关闭浮窗"]')
    expect(closeBtn).not.toBeNull()
    await act(async () => {
      closeBtn!.click()
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-1"]')).toBeNull()
    expect(releaseSpy).toHaveBeenCalledTimes(1)
  })

  it('never calls sessions.retain for archived sessions and streams live Lounge rooms via apsisGroupChatClient', async () => {
    const retainSpy = vi.fn()
    const unsubStreamSpy = vi.fn()
    let emitStreamEvent: ((ev: unknown) => void) | null = null
    const getMessagesSpy = vi.fn().mockResolvedValue({
      messages: [
        {
          id: 'gm-1',
          seq: 1,
          role: 'user',
          text: 'Discuss the 3D galaxy layout',
        },
      ],
      hasMore: false,
    })

    const mockCtx = {
      get: (name: string) => {
        if (name === 'sessions') return { retain: retainSpy }
        if (name === 'apsisGroupChatClient') {
          return {
            store: { getSnapshot: () => null, subscribe: () => () => {} },
            getMessages: getMessagesSpy,
            subscribeRoomStream: (_sid: string, cb: (ev: unknown) => void) => {
              emitStreamEvent = cb
              return unsubStreamSpy
            },
            sendMessage: vi.fn().mockResolvedValue({}),
            stopRelay: vi.fn().mockResolvedValue({ stopped: true }),
          }
        }
        return undefined
      },
    }

    const loadArchivedHistory = vi.fn().mockResolvedValue({
      messages: [{ id: 'a-1', role: 'assistant', text: 'Archived snapshot entry', seq: 1 }],
      hasMore: false,
    })

    const sessions = [makeSession('s-arch', { title: 'Old Archive', archived: true })]
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]
    const groupChatSnapshot = {
      groups: [
        {
          sessionId: 'grp-room-1',
          title: 'Star Atlas Lounge',
          topic: 'Design Review',
          memberAgentIds: ['agent-alpha'],
          updatedAt: Date.now() - 10_000,
        } as never,
      ],
    }
    const t = createShellTranslator('zh')

    // 1. Fly to archived planet -> opens read-only archive inspector, ZERO sessions.retain!
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          ctx: mockCtx,
          sessions,
          characters,
          groupChatSnapshot,
          loadArchivedHistory,
          navigationCommand: { seq: 1, kind: 'fly-planet', targetId: 's-arch', openWindow: true },
          t,
        }),
      )
    })
    expect(retainSpy).not.toHaveBeenCalled()
    expect(loadArchivedHistory).toHaveBeenCalledWith('s-arch')
    const inspector = dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')
    expect(inspector).not.toBeNull()
    expect(inspector?.textContent).toContain('Archived snapshot entry')

    // 2. Fly to Lounge room planet -> opens floating window connected to apsisGroupChatClient
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          ctx: mockCtx,
          sessions,
          characters,
          groupChatSnapshot,
          loadArchivedHistory,
          navigationCommand: { seq: 2, kind: 'fly-planet', targetId: 'grp-room-1', openWindow: true },
          t,
        }),
      )
    })
    expect(retainSpy).not.toHaveBeenCalled()
    expect(getMessagesSpy).toHaveBeenCalledWith('grp-room-1', expect.objectContaining({ limit: 60 }))
    const loungeWin = dom!.container.querySelector('[data-apsis-atlas-window="grp-room-1"]')
    expect(loungeWin).not.toBeNull()
    expect(loungeWin?.textContent).toContain('Discuss the 3D galaxy layout')

    // Emit live stream_start + stream_delta -> rendered immediately inside floating window
    await act(async () => {
      emitStreamEvent?.({
        type: 'stream_start',
        sessionId: 'grp-room-1',
        attemptId: 'att-1',
        agentId: 'agent-alpha',
        displayName: 'Alpha',
      })
      emitStreamEvent?.({
        type: 'stream_delta',
        sessionId: 'grp-room-1',
        attemptId: 'att-1',
        agentId: 'agent-alpha',
        deltaText: 'Live Lounge stream chunk!',
      })
    })
    expect(loungeWin?.textContent).toContain('Live Lounge stream chunk!')

    // Closing unsubscribes room stream cleanly
    const closeBtn = loungeWin!.querySelector('[aria-label="关闭浮窗"]')
    await act(async () => {
      closeBtn!.click()
    })
    expect(unsubStreamSpy).toHaveBeenCalledTimes(1)
  })

  it('enforces destructive delete safety in ApsisAtlasDeleteModal (blocks live sessions, offers archive fallback)', async () => {
    const deleteSession = vi.fn()
    const onArchiveInstead = vi.fn()
    const onClose = vi.fn()
    const session: AtlasSessionNode = {
      id: 's-live',
      title: 'Live Task Session',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 1,
      pinned: false,
      streaming: true,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [],
    }

    await act(async () => {
      root!.render(
        createElement(ApsisAtlasDeleteModal, {
          session,
          previewDeleteSession: async () => ({
            sessionId: 's-live',
            agentId: 'agent-alpha',
            cascadedSessionIds: ['s-live', 's-fork-1'],
            affectedAgentIds: ['agent-alpha'],
            isLive: true,
          }),
          deleteSession,
          onArchiveInstead,
          onClose,
          portalDialog: false,
          t: createShellTranslator('zh'),
        }),
      )
    })

    const confirmBtn = dom!.container.querySelector('[data-atlas-delete-confirm="true"]')
    expect(confirmBtn).not.toBeNull()
    expect(confirmBtn?.disabled).toBe(true)

    const archiveFallbackBtn = dom!.container
      .querySelectorAll('button')
      .find(b => b.textContent.includes('改为保留在黑洞归档'))
    expect(archiveFallbackBtn).toBeDefined()
    await act(async () => {
      archiveFallbackBtn!.click()
    })
    expect(onArchiveInstead).toHaveBeenCalledTimes(1)
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('sets atlas posture full-bleed contract in ApsisShellView (hides rightbar & unmounts home rain slot)', async () => {
    const store = createApsisLayoutStore({ spatialRailEnabled: true })
    store.setAppWidth(1600)
    store.openRightbar(true, false)
    store.setPosture('atlas')
    const geometry = resolveShellGeometry(store.getState())

    await act(async () => {
      root!.render(
        createElement(ApsisShellView, {
          geometry,
          posture: 'atlas',
          drawerOpen: false,
          railContent: createElement('div', { 'data-test-rail': 'true' }),
          mainContent: createElement('div', { 'data-test-atlas-main': 'true' }),
          rightbarContent: createElement('div', { 'data-test-rightbar': 'true' }),
          homeBackgroundSlot: createElement('div', { 'data-test-rain': 'true' }),
        }),
      )
    })

    const shellRoot = dom!.container.querySelector('[data-apsis-root-shell="active"]')
    expect(shellRoot?.getAttribute('data-apsis-posture')).toBe('atlas')
    // Rain background canvas MUST NOT mount in atlas posture (0fps guarantee)
    expect(dom!.container.querySelector('[data-test-rain="true"]')).toBeNull()
    // Rightbar MUST be aria-hidden & inert in atlas posture
    const rightbar = dom!.container.querySelector('[data-apsis-slot="rightbar"]')
    expect(rightbar?.getAttribute('aria-hidden')).toBe('true')
    expect(rightbar?.hasAttribute('inert')).toBe(true)
    // Resize handle MUST NOT render in atlas posture
    expect(dom!.container.querySelector('[data-apsis-resize-handle="rightbar"]')).toBeNull()
  })

  it('P1-1 & P1-5: blocks delete confirmation when preview fails (exposes Retry) and blocks Lounge group delete', async () => {
    const deleteSession = vi.fn()
    const previewDeleteSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('Preview RPC down'))
      .mockResolvedValueOnce({
        sessionId: 's-idle',
        agentId: 'agent-alpha',
        cascadedSessionIds: ['s-idle'],
        affectedAgentIds: ['agent-alpha'],
        isLive: false,
      })

    const idleSession: AtlasSessionNode = {
      id: 's-idle',
      title: 'Idle Note',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 5,
      pinned: false,
      streaming: false,
      archived: true,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [],
    }

    await act(async () => {
      root!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: idleSession,
          previewDeleteSession,
          deleteSession,
          onClose: vi.fn(),
          portalDialog: false,
          t: createShellTranslator('zh'),
        }),
      )
    })

    const confirmBtn = dom!.container.querySelector('[data-atlas-delete-confirm="true"]')
    const retryBtn = dom!.container.querySelector('[data-atlas-delete-retry="true"]')
    expect(confirmBtn?.disabled).toBe(true)
    expect(retryBtn).not.toBeNull()

    await act(async () => {
      confirmBtn!.click()
    })
    expect(deleteSession).not.toHaveBeenCalled()

    await act(async () => {
      retryBtn!.click()
    })
    expect(previewDeleteSession).toHaveBeenCalledTimes(2)
    expect(dom!.container.querySelector('[data-atlas-delete-confirm="true"]')?.disabled).toBe(false)

    // P1-5: Group Lounge session must NEVER call single-agent previewDeleteSession or allow confirm
    const groupPreview = vi.fn()
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: { ...idleSession, id: 'grp-1', isGroup: true, partnerId: ATLAS_LOUNGE_SYSTEM_ID },
          previewDeleteSession: groupPreview,
          deleteSession,
          onClose: vi.fn(),
          portalDialog: false,
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(groupPreview).not.toHaveBeenCalled()
    expect(dom!.container.querySelector('[data-atlas-delete-confirm="true"]')?.disabled).toBe(true)
  })

  it('P1-2: defers floating window retain until catalogReady and prunes saved windows on authoritative empty catalog', async () => {
    const tabStore = new Map<string, string>()
    const mockSessionStorage = {
      getItem: (k: string) => tabStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        tabStore.set(k, v)
      },
      removeItem: (k: string) => {
        tabStore.delete(k)
      },
    }
    const prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage
    ;(globalThis as Record<string, unknown>).sessionStorage = mockSessionStorage
    try {
      const seeded = openOrFocusAtlasWindow(createInitialWindowsLayout(), 's-saved', TEST_VIEWPORT)
      tabStore.set(
        ATLAS_TAB_WINDOWS_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          windows: seeded.state.windows,
          focusedSessionId: seeded.state.focusedSessionId,
          zCounter: seeded.state.zCounter,
          isTiled: false,
          preTileSnapshot: null,
        }),
      )

      const retainSpy = vi.fn().mockReturnValue({
        sessionId: 's-saved',
        release: vi.fn(),
      })
      const mockCtx = {
        get: (name: string) => (name === 'sessions' ? { retain: retainSpy } : undefined),
      }
      const chars = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]

      // 1. Workspaces catalog still pending -> must NOT mount window or call sessions.retain
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            ctx: mockCtx,
            sessions: [makeSession('s-saved', { title: 'Saved Session' })],
            characters: chars,
            catalogReady: { sessionsReady: true, workspacesReady: false, groupChatReady: true },
            t: createShellTranslator('zh'),
          }),
        )
      })
      expect(retainSpy).not.toHaveBeenCalled()
      expect(dom!.container.querySelector('[data-apsis-atlas-window="s-saved"]')).toBeNull()

      // 2. Authoritative empty catalog arrives -> prunes stale saved window
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            ctx: mockCtx,
            sessions: [],
            characters: chars,
            catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
            t: createShellTranslator('zh'),
          }),
        )
      })
      expect(retainSpy).not.toHaveBeenCalled()

      // 3. Even if s-saved appears later, it was already pruned and does not auto-resurrect
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            ctx: mockCtx,
            sessions: [makeSession('s-saved', { title: 'Saved Session' })],
            characters: chars,
            catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
            t: createShellTranslator('zh'),
          }),
        )
      })
      expect(retainSpy).not.toHaveBeenCalled()
      expect(dom!.container.querySelector('[data-apsis-atlas-window="s-saved"]')).toBeNull()
    } finally {
      if (prevSessionStorage === undefined) {
        delete (globalThis as Record<string, unknown>).sessionStorage
      } else {
        ;(globalThis as Record<string, unknown>).sessionStorage = prevSessionStorage
      }
    }
  })

  it('P1-3 & P1-5: hides live moon actions when session becomes archived and hides permanent delete for archived Lounge rooms', async () => {
    const moon: AtlasMoonItem = {
      id: 'm-art',
      sessionId: 's-1',
      type: 'artifact',
      name: 'Preview',
      detail: 'HTML artifact',
      artifactKind: 'html',
      artifactLang: 'html',
      artifactEntry: {
        id: 'a-1',
        fingerprint: 'fp-1',
        kind: 'html',
        lang: 'html',
        code: '<div>Hi</div>',
        title: 'Preview',
        origin: 'chat',
        updatedAt: Date.now(),
      },
    }
    const baseSession: AtlasSessionNode = {
      id: 's-1',
      title: 'Session 1',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 2,
      pinned: false,
      streaming: false,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [moon],
    }

    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'moon', sessionId: 's-1', moon },
          session: baseSession,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onOpenArtifactInFocus: vi.fn(),
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.textContent).toContain('在右侧画布打开预览')
    expect(dom!.container.textContent).toContain('打开所属会话浮窗')

    // Re-render once archived -> live canvas/window actions are hidden
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'moon', sessionId: 's-1', moon },
          session: { ...baseSession, archived: true },
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onOpenArtifactInFocus: vi.fn(),
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.textContent).not.toContain('在右侧画布打开预览')
    expect(dom!.container.textContent).not.toContain('打开所属会话浮窗')

    // Archived Lounge room inspector hides single-agent permanent delete button
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'archive', sessionId: 'grp-1' },
          session: { ...baseSession, id: 'grp-1', archived: true, isGroup: true },
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onRestoreArchived: vi.fn(),
          onRequestDeleteSession: vi.fn(),
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.textContent).not.toContain('永久删除')
    expect(dom!.container.textContent).toContain('还原回原星系')
  })

  it('P1-6: preserves composer draft when connecting, on send failure, and across floating window minimize/restore', async () => {
    let resolveReady: ((binding: unknown) => void) | null = null
    const promptSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { message: 'Temporary failure' } })
      .mockResolvedValueOnce({ ok: true })
    const liveBinding = {
      sessionId: 's-draft',
      session: {
        getSnapshot: () => ({ running: false, loadingOlder: false }),
        subscribe: () => () => {},
        prompt: promptSpy,
        cancel: vi.fn(),
      },
      eventSource: {
        getSnapshot: () => ({ entries: [], hasMore: false }),
        subscribe: () => () => {},
      },
    }

    const retainSpy = vi
      .fn()
      .mockReturnValueOnce({
        sessionId: 's-draft',
        ready: new Promise(resolve => {
          resolveReady = resolve
        }),
        release: vi.fn(),
      })
      .mockReturnValue({
        sessionId: 's-draft',
        binding: liveBinding,
        release: vi.fn(),
      })

    const mockCtx = {
      get: (name: string) => (name === 'sessions' ? { retain: retainSpy } : undefined),
    }

    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          ctx: mockCtx,
          sessions: [makeSession('s-draft', { title: 'Draft Test' })],
          characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
          navigationCommand: { seq: 1, kind: 'fly-planet', targetId: 's-draft', openWindow: true },
          t: createShellTranslator('zh'),
        }),
      )
    })

    const winEl = dom!.container.querySelector('[data-apsis-atlas-window="s-draft"]')!
    const inputBefore = winEl.querySelector('[data-atlas-composer-input="true"]')!
    // While retain.ready is still pending, canSend MUST be false
    expect(inputBefore.disabled).toBe(true)

    // Resolve binding -> textarea becomes enabled
    await act(async () => {
      resolveReady?.(liveBinding)
    })
    expect(winEl.querySelector('[data-atlas-composer-input="true"]')!.disabled).toBe(false)

    // Type draft into floating composer (notify React 19 _valueTracker cleanly)
    const setReactInputValue = (el: unknown, val: string) => {
      const fake = el as {
        value: string
        focus(): void
        _valueTracker?: { setValue(v: string): void }
        emitPropertyChange(prop: string): void
        dispatchEvent(e: FakeEvent): boolean
      }
      fake.focus()
      const prev = fake.value
      const protoSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fake), 'value')?.set
      if (protoSetter) protoSetter.call(fake, val)
      else fake.value = val
      fake._valueTracker?.setValue(prev)
      fake.emitPropertyChange('value')
      fake.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
      fake.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
    }
    await act(async () => {
      setReactInputValue(winEl.querySelector('[data-atlas-composer-input="true"]'), 'Keep this draft safe')
    })
    expect(winEl.querySelector('[data-atlas-composer-input="true"]')!.value).toBe('Keep this draft safe')

    // First send fails (`ok: false`) -> draft MUST be preserved!
    const sendBtn = winEl.querySelector('[aria-label="发送消息"]')!
    expect(sendBtn.disabled).toBe(false)
    await act(async () => {
      sendBtn.click()
    })
    expect(promptSpy).toHaveBeenCalledTimes(1)
    expect(winEl.querySelector('[data-atlas-composer-input="true"]')!.value).toBe('Keep this draft safe')
    expect(winEl.textContent).toContain('Temporary failure')

    // Minimize and restore from dock -> draft MUST still be preserved!
    const minBtn = winEl.querySelector('[data-atlas-win-act="minimize"]')!
    await act(async () => {
      minBtn.click()
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-draft"]')).toBeNull()
    const dock = dom!.container.querySelector('[data-atlas-mini-dock="true"]')!
    const dockPill = dock.querySelector('button')!
    await act(async () => {
      dockPill.click()
    })
    const restoredWin = dom!.container.querySelector('[data-apsis-atlas-window="s-draft"]')!
    expect(restoredWin.querySelector('[data-atlas-composer-input="true"]')!.value).toBe('Keep this draft safe')

    // Second send succeeds (`ok: true`) -> draft clears cleanly
    await act(async () => {
      restoredWin.querySelector('[aria-label="发送消息"]')!.click()
    })
    expect(promptSpy).toHaveBeenCalledTimes(2)
    expect(restoredWin.querySelector('[data-atlas-composer-input="true"]')!.value).toBe('')
  })

  it('P1-7: keeps <main> visible and interactive when entering atlas posture while rightbarMode is fullscreen', async () => {
    const store = createApsisLayoutStore({ spatialRailEnabled: true })
    store.setAppWidth(1200)
    store.openRightbar(true, true)
    store.setPosture('atlas')
    const geometry = resolveShellGeometry(store.getState())
    expect(geometry.rightbarMode).toBe('fullscreen')

    await act(async () => {
      root!.render(
        createElement(ApsisShellView, {
          geometry,
          posture: 'atlas',
          drawerOpen: false,
          railContent: createElement('div', { 'data-test-rail': 'true' }),
          mainContent: createElement('div', { 'data-test-atlas-main': 'true' }),
          rightbarContent: createElement('div', { 'data-test-rightbar': 'true' }),
        }),
      )
    })

    const shellRoot = dom!.container.querySelector('[data-apsis-root-shell="active"]')
    const mainEl = dom!.container.querySelector('[data-apsis-slot="main"]')
    expect(shellRoot?.getAttribute('data-apsis-rightbar-mode')).toBe('collapsed')
    expect(mainEl?.getAttribute('aria-hidden')).toBeNull()
    expect(mainEl?.hasAttribute('inert')).toBe(false)
  })
})

describe('Step 5D Star Atlas 3D — Codex P2 pure logic regression checks', () => {
  it('P1-4, P2-13, P2-15: routes archived Lounge to Black Hole, keeps unbound cwd in Daily Space, and excludes replaced events from moons', () => {
    const universe = buildAtlasUniverseModel({
      sessions: [
        makeSession('s-unbound', {
          workspaceId: null,
          workspaceTitle: 'D:\\workspace\\scratch',
          cwd: 'D:\\workspace\\scratch',
        }),
      ],
      characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
      archivedSessionIds: new Set(['grp-arch-1']),
      groupChatSnapshot: {
        groups: [
          {
            sessionId: 'grp-arch-1',
            title: 'Archived Lounge Room',
            topic: 'Past Sync',
            memberAgentIds: ['agent-alpha'],
            updatedAt: Date.now() - 3600_000,
          } as never,
        ],
      },
      labels: makeTestUniverseLabels(),
    })

    // P1-4: Archived Lounge room goes strictly to archivedSessions (Black Hole)
    expect(universe.activeSessions.some(s => s.id === 'grp-arch-1')).toBe(false)
    const archivedGroup = universe.archivedSessions.find(s => s.id === 'grp-arch-1')
    expect(archivedGroup).toBeDefined()
    expect(archivedGroup?.archived).toBe(true)
    expect(archivedGroup?.isGroup).toBe(true)

    // P2-13: Unbound session with cwd stays in Daily Space, not creating a synthetic workspace star
    const unbound = universe.activeSessions.find(s => s.id === 's-unbound')
    expect(unbound?.workspaceId).toBe(ATLAS_UNASSIGNED_WORKSPACE_ID)
    expect(universe.workspaceSystems.some(ws => ws.id.startsWith('cwd:'))).toBe(false)

    // P2-15: Events inside durable surfaceOp.replace range are excluded from Artifact Moons
    const moons = extractSessionMoonsFromEvents({
      sessionId: 's-1',
      eventSourceSnapshot: {
        entries: [
          {
            type: 'durable',
            event: {
              seq: 1,
              type: 'assistant/message',
              data: {
                message: {
                  content: [{ type: 'text', text: '```html title="Old Artifact"\n<div>Old</div>\n```' }],
                },
              },
            },
          },
          {
            type: 'durable',
            event: {
              seq: 2,
              type: 'system/compaction',
              surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
            },
          },
          {
            type: 'durable',
            event: {
              seq: 3,
              type: 'assistant/message',
              data: {
                message: {
                  content: [{ type: 'text', text: '```html title="Fresh Artifact"\n<div>New</div>\n```' }],
                },
              },
            },
          },
        ],
      },
    })
    expect(moons.some(m => m.name.includes('Old Artifact'))).toBe(false)
    expect(moons.some(m => m.name.includes('Fresh Artifact'))).toBe(true)
  })

  it('P2-8: directional wheel LOD never oscillates back into system while zooming out from system to galaxy', () => {
    const u = buildAtlasUniverseModel({
      sessions: [makeSession('s-1')],
      characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
      labels: makeTestUniverseLabels(),
    })

    // Zoom out across 118 -> enters galaxy
    const step1 = resolveWheelTierTransition({
      tier: 'system',
      activeSystemId: 'agent-alpha',
      activePlanetId: null,
      nextDist: 123.2,
      direction: 'out',
      camPos: [0, 0, 123.2],
      universe: u,
      lens: 'partner',
    })
    expect(step1.changed).toBe(true)
    expect(step1.nextTier).toBe('galaxy')

    // Continue zooming out at 138 (< 148) -> MUST stay in galaxy (no reverse plunge!)
    const step2 = resolveWheelTierTransition({
      tier: 'galaxy',
      activeSystemId: null,
      activePlanetId: null,
      nextDist: 138,
      direction: 'out',
      camPos: [0, 0, 138],
      universe: u,
      lens: 'partner',
    })
    expect(step2.changed).toBe(false)
    expect(step2.nextTier).toBe('galaxy')

    // Zooming back IN at 130 -> transitions cleanly into nearest system
    const step3 = resolveWheelTierTransition({
      tier: 'galaxy',
      activeSystemId: null,
      activePlanetId: null,
      nextDist: 130,
      direction: 'in',
      camPos: [0, 0, 130],
      universe: u,
      lens: 'partner',
    })
    expect(step3.changed).toBe(true)
    expect(step3.nextTier).toBe('system')
  })

  it('P2-10 & P2-11: Tile/Restore preserves minimized window snapshot and clamps 6 windows inside narrow pinned-drawer stage', () => {
    let state = createInitialWindowsLayout()
    for (let i = 1; i <= 6; i += 1) {
      state = openOrFocusAtlasWindow(state, `s-${i}`, TEST_VIEWPORT).state
    }
    state = updateAtlasWindowGeometry(state, 's-2', { x: 240, y: 160, w: 410, h: 430 }, TEST_VIEWPORT)
    const origS2 = state.windows.find(w => w.sessionId === 's-2')!

    const narrowPinnedViewport = { width: 1000, height: 720, leftInsetPx: 376 }
    const tiled = toggleTileAtlasWindows(state, narrowPinnedViewport)
    expect(tiled.action).toBe('tiled')

    // Every visible tiled window stays strictly inside viewport horizontal & vertical bounds
    for (const w of tiled.state.windows.filter(win => !win.minimized)) {
      expect(w.x).toBeGreaterThanOrEqual(narrowPinnedViewport.leftInsetPx)
      expect(w.x + w.w).toBeLessThanOrEqual(narrowPinnedViewport.width)
      expect(w.y).toBeGreaterThanOrEqual(56)
      expect(w.y + w.h).toBeLessThanOrEqual(narrowPinnedViewport.height)
    }

    // Minimize s-2 while tiled, then Restore -> s-2 stays minimized AND recovers pre-tile coordinates
    const minimizedWhileTiled = minimizeAtlasWindow(tiled.state, 's-2')
    const restored = toggleTileAtlasWindows(minimizedWhileTiled, narrowPinnedViewport)
    expect(restored.action).toBe('restored')
    const restoredS2 = restored.state.windows.find(w => w.sessionId === 's-2')!
    expect(restoredS2.minimized).toBe(true)
    expect(restoredS2.x).toBe(origS2.x)
    expect(restoredS2.y).toBe(origS2.y)
    expect(restoredS2.w).toBe(origS2.w)
    expect(restoredS2.h).toBe(origS2.h)
  })

  it('P2-5: renderer returns false when WebGL2 is unavailable and renderAtlasFallback2D draws dust + bodies cleanly', () => {
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement

    const renderer = createAtlasCosmosRenderer(fakeCanvas)
    const gCam = computeGalaxyCam(1280)
    const camBasis = computeCameraBasis(gCam)
    const frameInput = {
      pixelWidth: 1280,
      pixelHeight: 720,
      cssWidth: 1280,
      cssHeight: 720,
      camBasis,
      skyPalette: resolveAtlasSkyPalette('nord'),
      baseRgb: [0.18, 0.2, 0.25] as const,
      warmRgb: [0.85, 0.72, 0.54] as const,
      timeSec: 0,
      reducedMotion: true,
      bhPull: 0,
      bhDanger: 0,
      drawList: [
        {
          kind: 'body' as const,
          vz: 100,
          ndcX: 0,
          ndcY: 0,
          pxR: 20,
          col: [0.53, 0.75, 0.82] as const,
          mode: 0 as const,
          seed: 1,
          phase: 0,
          hover: 0,
        },
      ],
      dustInstances: [
        { x: 0, y: 0, z: 0, r: 0.6, g: 0.7, b: 0.8, size: 4, alpha: 0.75 },
      ],
    }

    expect(renderer.render(frameInput)).toBe(false)

    const fillRect = vi.fn()
    const arc = vi.fn()
    const fill = vi.fn()
    const mock2d = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      fillRect,
      beginPath: vi.fn(),
      arc,
      ellipse: vi.fn(),
      fill,
      stroke: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D

    renderAtlasFallback2D(mock2d, frameInput, 1)
    expect(fillRect).toHaveBeenCalledTimes(1)
    expect(arc.mock.calls.length).toBeGreaterThanOrEqual(2) // at least 1 dust + 1 body
    expect(fill.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(renderer.captureDataUrl(frameInput)).toBeNull()
    renderer.dispose()
  })
})

describe('Step 5D-Polish — minimize buttons, FLIP zoom, inline artifact window, compact composer & perf', () => {
  let dom: ReturnType<typeof createInteractiveDom> | null = null
  let root: Root | null = null

  beforeEach(() => {
    dom = createInteractiveDom()
    root = createRoot(dom.container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    dom?.cleanup()
    dom = null
  })

  it('#1 Top-right minimize-to-Atlas button renders for active single chat & Lounge, hides on blank Home, and fires bridge', async () => {
    const bridge = createAtlasMinimizeBridge()
    const handler = vi.fn()
    const unsubscribe = bridge.subscribe(handler)

    const HeaderSlot = createApsisHeaderUtilitiesSlot({
      hooks: {
        useWeb: () => null,
        useCoreInfra: () => null,
        useMemory: () => null,
        useAgents: () => null,
      },
      resolveT: () => createShellTranslator('zh'),
      onMinimizeToAtlas: sessionId => bridge.requestMinimize({ sessionId, isGroup: false }),
    })

    // Blank session -> button MUST NOT render
    await act(async () => {
      root!.render(
        createElement(HeaderSlot, {
          sessionId: 's-blank',
          useSession: <T,>(sel: (s: { blank?: boolean } | null) => T) => sel({ blank: true }),
        } as never),
      )
    })
    expect(dom!.container.querySelector('[data-apsis-minimize-to-atlas="true"]')).toBeNull()

    // Active non-blank session -> renders top-right minimize-to-Atlas button and fires bridge
    await act(async () => {
      root!.render(
        createElement(HeaderSlot, {
          sessionId: 's-active',
          useSession: <T,>(sel: (s: { blank?: boolean } | null) => T) => sel({ blank: false }),
        } as never),
      )
    })
    const chatMinBtn = dom!.container.querySelector('[data-apsis-minimize-to-atlas="true"]')
    expect(chatMinBtn).not.toBeNull()
    await act(async () => {
      chatMinBtn!.click()
    })
    expect(handler).toHaveBeenCalledWith({ sessionId: 's-active', isGroup: false })

    // LoungeHeader -> renders top-right minimize-to-Atlas button and invokes callback
    const loungeMin = vi.fn()
    await act(async () => {
      root!.render(
        createElement(LoungeHeader, {
          room: {
            sessionId: 'grp-1',
            title: 'Design Lounge',
            topic: 'Star Atlas Review',
            members: [],
            routingMode: 'mention_and_judge',
            maxRelayHops: 4,
            memoryMode: 'readonly',
            updatedAt: Date.now(),
            relay: {
              phase: 'idle',
              remainingRelayHops: 4,
              thinkingAgentId: null,
              activeTurnId: null,
              queuedAgentIds: [],
            },
          } as never,
          drawerOpen: false,
          onToggleDrawer: vi.fn(),
          onMinimizeToAtlas: loungeMin,
          t: createShellTranslator('zh'),
        }),
      )
    })
    const loungeBtn = dom!.container.querySelector('[data-testid="lounge-minimize-to-atlas-btn"]')
    expect(loungeBtn).not.toBeNull()
    expect(loungeBtn?.getAttribute('data-apsis-minimize-to-atlas')).toBe('true')
    await act(async () => {
      loungeBtn!.click()
    })
    expect(loungeMin).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('#2 Bidirectional GPU FLIP zoom transform math, target window resolution, and ApsisShellView expand/shrink overlays', async () => {
    const tf = computeAtlasFlipTransform(
      { left: 820, top: 100, width: 420, height: 520 },
      { left: 0, top: 0, width: 1440, height: 900 },
    )
    expect(tf.scaleX).toBeCloseTo(420 / 1440, 3)
    expect(tf.scaleY).toBeCloseTo(520 / 900, 3)
    expect(tf.translateX).toBeCloseTo(820 + 210 - 720, 1)
    expect(tf.translateY).toBeCloseTo(100 + 260 - 450, 1)
    expect(formatAtlasFlipCssTransform(tf)).toContain('translate3d(')

    const targetGeom = resolveTargetAtlasWindowGeometry(
      createInitialWindowsLayout(),
      's-new',
      TEST_VIEWPORT,
    )
    expect(targetGeom.w).toBeGreaterThanOrEqual(340)
    expect(targetGeom.h).toBeGreaterThanOrEqual(300)
    expect(targetGeom.x + targetGeom.w).toBeLessThanOrEqual(TEST_VIEWPORT.width)

    const store = createApsisLayoutStore({ spatialRailEnabled: true })
    store.setAppWidth(1440)
    const geometry = resolveShellGeometry(store.getState())

    // Expand transition -> mounts cosmos backdrop image
    await act(async () => {
      root!.render(
        createElement(ApsisShellView, {
          geometry,
          posture: 'focus',
          drawerOpen: false,
          railContent: createElement('div'),
          mainContent: createElement('div'),
          rightbarContent: createElement('div'),
          atlasTransition: {
            seq: 1,
            direction: 'expand',
            sessionId: 's-1',
            isGroup: false,
            sourceRect: { left: 820, top: 100, width: 420, height: 520 },
            targetRect: { left: 0, top: 0, width: 1440, height: 900 },
            backdropDataUrl: 'data:image/jpeg;base64,AAAA',
            title: 'Session Alpha',
            accentColor: '#88C0D0',
          },
          onAtlasTransitionComplete: vi.fn(),
        }),
      )
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-zoom-backdrop="true"]')).not.toBeNull()

    // Shrink transition -> mounts floating glass shrink ghost
    await act(async () => {
      root!.render(
        createElement(ApsisShellView, {
          geometry,
          posture: 'atlas',
          drawerOpen: false,
          railContent: createElement('div'),
          mainContent: createElement('div'),
          rightbarContent: createElement('div'),
          atlasTransition: {
            seq: 2,
            direction: 'shrink',
            sessionId: 's-1',
            isGroup: false,
            sourceRect: { left: 0, top: 0, width: 1440, height: 900 },
            targetRect: { left: 820, top: 100, width: 420, height: 520 },
            title: 'Session Alpha',
            accentColor: '#88C0D0',
          },
          onAtlasTransitionComplete: vi.fn(),
        }),
      )
    })
    const ghost = dom!.container.querySelector('[data-apsis-atlas-shrink-ghost="true"]')
    expect(ghost).not.toBeNull()
    expect(ghost?.textContent).toContain('Session Alpha')
  })

  it('#3 Draggable, 8-dir resizable ApsisAtlasInspector renders strict inline sandbox preview, source toggle, cluster back & workspace code read', async () => {
    const htmlMoon: AtlasMoonItem = {
      id: 'm-html',
      sessionId: 's-1',
      type: 'artifact',
      name: 'Cosmos Widget',
      detail: 'HTML preview',
      artifactKind: 'html',
      artifactLang: 'html',
      artifactEntry: {
        id: 'art-1',
        fingerprint: 'fp-art-1',
        kind: 'html',
        lang: 'html',
        code: '<section><h1>Hello Atlas</h1></section>',
        title: 'Cosmos Widget',
        origin: 'chat',
        updatedAt: Date.now(),
      },
    }
    const clusterMoon: AtlasMoonItem = {
      id: 'm-cluster',
      sessionId: 's-1',
      type: 'cluster',
      name: '+2 deliverables',
      detail: 'Cluster',
      isCluster: true,
      items: [htmlMoon],
    }
    const sessionNode: AtlasSessionNode = {
      id: 's-1',
      title: 'Session 1',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 1,
      pinned: false,
      streaming: false,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [htmlMoon],
    }

    const onBackToCluster = vi.fn()
    const onOpenArtifactInFocus = vi.fn()

    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'moon', sessionId: 's-1', moon: htmlMoon, fromCluster: clusterMoon },
          session: sessionNode,
          drawerPinned: false,
          geometry: { x: 100, y: 90, w: 540, h: 480, z: 40 },
          focused: true,
          onBackToCluster,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onOpenArtifactInFocus,
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })

    // Strict inline sandbox security invariant: sandbox="allow-scripts", NEVER allow-same-origin
    const iframe = dom!.container.querySelector('[data-apsis-atlas-inline-iframe="true"]')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin')

    // All 8 resize handles present
    expect(dom!.container.querySelectorAll('[data-atlas-inspector-resize]').length).toBe(8)

    // External HTTPS defaults to off, toggles on per-artifact
    const extBtn = dom!.container.querySelector('[data-atlas-inspector-external]')!
    expect(extBtn.getAttribute('data-atlas-inspector-external')).toBe('off')
    await act(async () => {
      extBtn.click()
    })
    expect(
      dom!.container
        .querySelector('[data-atlas-inspector-external]')
        ?.getAttribute('data-atlas-inspector-external'),
    ).toBe('on')

    // Toggle Preview -> Source view
    await act(async () => {
      dom!.container.querySelector('[data-atlas-inspector-mode="source"]')!.click()
    })
    expect(dom!.container.querySelector('[data-atlas-inspector-source="true"]')?.textContent).toContain(
      'Hello Atlas',
    )

    // Back-to-cluster button works
    await act(async () => {
      dom!.container.querySelector('[data-atlas-inspector-act="back-cluster"]')!.click()
    })
    expect(onBackToCluster).toHaveBeenCalledWith(clusterMoon, sessionNode)

    // Secondary top-right expand-to-focus button works
    await act(async () => {
      dom!.container.querySelector('[data-atlas-inspector-act="open-focus"]')!.click()
    })
    expect(onOpenArtifactInFocus).toHaveBeenCalledTimes(1)

    // Workspace code file moon loads full text via remote.workspaceFiles.read
    const readSpy = vi.fn().mockResolvedValue({
      ok: true,
      value: { text: 'export const ORBIT = 42\n', truncated: false },
    })
    const codeMoon: AtlasMoonItem = {
      id: 'm-code',
      sessionId: 's-1',
      type: 'code',
      name: 'orbit.ts',
      detail: '+10 / -2',
      filePath: 'src/orbit.ts',
      addedLines: 10,
      deletedLines: 2,
    }
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          ctx: { get: (k: string) => (k === 'remote.workspaceFiles' ? { read: readSpy } : undefined) },
          inspector: { kind: 'moon', sessionId: 's-1', moon: codeMoon },
          session: sessionNode,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(readSpy).toHaveBeenCalledWith(
      's-1',
      'src/orbit.ts',
      { offset: 1, limit: 450 },
      expect.anything(),
    )
    expect(dom!.container.querySelector('[data-atlas-inspector-code="true"]')?.textContent).toContain(
      'export const ORBIT = 42',
    )
  })

  it('#5 Floating window renders safe Markdown, live model switcher, context ring breakdown, slash menu & Shift+Enter/IME guards', async () => {
    const promptSpy = vi.fn().mockResolvedValue({ ok: true })
    const selectModelSpy = vi.fn().mockResolvedValue({ ok: true })

    const liveBinding = {
      sessionId: 's-rich',
      session: {
        getSnapshot: () => ({ running: false, loadingOlder: false }),
        subscribe: () => () => {},
        prompt: promptSpy,
        cancel: vi.fn(),
        projections: {
          faceOf: (name: string) => {
            if (name === 'contextPressure') {
              return {
                getSnapshot: () => ({ projectedTokens: 32000, contextWindow: 128000 }),
                subscribe: () => () => {},
              }
            }
            if (name === 'contextBreakdown') {
              return {
                getSnapshot: () => ({
                  systemTokens: 4000,
                  toolsTokens: 6000,
                  messageTokens: 22000,
                  contextWindow: 128000,
                }),
                subscribe: () => () => {},
              }
            }
            return undefined
          },
        },
      },
      eventSource: {
        getSnapshot: () => ({
          entries: [
            {
              type: 'durable',
              event: {
                seq: 1,
                type: 'assistant/message',
                data: {
                  message: {
                    content: [
                      {
                        type: 'text',
                        text: '## Heading\n\nCheck `inlineCode` and [bad](javascript:alert(1))\n\n```ts\nconst x = 1\n```',
                      },
                    ],
                  },
                },
              },
            },
          ],
          hasMore: false,
        }),
        subscribe: () => () => {},
      },
    }

    const mockCtx = {
      get: (name: string) => {
        if (name === 'sessions') {
          return {
            retain: () => ({ sessionId: 's-rich', binding: liveBinding, release: vi.fn() }),
          }
        }
        if (name === 'modelDirectories') {
          return {
            directoryFor: () => ({
              store: {
                getSnapshot: () => ({
                  status: 'ready',
                  current: { provider: 'deepseek', model: 'deepseek-chat' },
                  groups: [
                    {
                      id: 'deepseek',
                      name: 'DeepSeek',
                      models: [
                        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                      ],
                    },
                  ],
                }),
                subscribe: () => () => {},
              },
              load: vi.fn(),
              select: selectModelSpy,
            }),
          }
        }
        return undefined
      },
    }

    const richSession: AtlasSessionNode = {
      id: 's-rich',
      title: 'Rich Composer Session',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis Core',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 1,
      pinned: false,
      streaming: false,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [],
    }

    let draftValue = 'Hello'
    const renderWin = async () => {
      await act(async () => {
        root!.render(
          createElement(ApsisAtlasFloatingWindow, {
            ctx: mockCtx,
            win: { sessionId: 's-rich', x: 80, y: 80, w: 420, h: 460, z: 30, minimized: false },
            session: richSession,
            focused: true,
            draft: draftValue,
            onDraftChange: (_sid, v) => {
              draftValue = v
            },
            onFocus: vi.fn(),
            onUpdateGeometry: vi.fn(),
            onLocatePlanet: vi.fn(),
            onMaximizeFocus: vi.fn(),
            onMinimize: vi.fn(),
            onClose: vi.fn(),
            onSelectMoon: vi.fn(),
            onMoonsHydrated: vi.fn(),
            t: createShellTranslator('zh'),
          }),
        )
      })
    }
    await renderWin()

    // Safe Markdown rendering: heading, code block, and XSS javascript: URL neutralized
    const mdWrap = dom!.container.querySelector('[data-atlas-md="true"]')
    expect(mdWrap).not.toBeNull()
    expect(mdWrap?.querySelector('pre')).not.toBeNull()
    expect(mdWrap?.querySelector('a')).toBeNull()

    // Live model selector renders current model & switches model on click
    const modelBtn = dom!.container.querySelector('[data-atlas-composer-model="true"]')!
    expect(modelBtn.textContent).toContain('DeepSeek Chat')
    await act(async () => {
      modelBtn.click()
    })
    const modelMenu = dom!.container.querySelector('[data-atlas-composer-menu="model"]')!
    const modelItems = modelMenu.querySelectorAll('button')
    expect(modelItems.length).toBe(2)
    await act(async () => {
      modelItems[1]!.click()
    })
    expect(selectModelSpy).toHaveBeenCalledWith({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
    })

    // Live Context Occupancy mini-ring renders 25% and opens breakdown popover
    const ctxBtn = dom!.container.querySelector('[data-atlas-composer-context="true"]')!
    expect(ctxBtn.textContent).toContain('25%')
    await act(async () => {
      ctxBtn.click()
    })
    const ctxPop = dom!.container.querySelector('[data-atlas-composer-menu="context"]')
    expect(ctxPop?.textContent).toContain('32K')
    expect(ctxPop?.textContent).toContain('128K')

    // Quick slash menu inserts /compact into draft
    await act(async () => {
      dom!.container.querySelector('[data-atlas-composer-quick="true"]')!.click()
    })
    const quickMenu = dom!.container.querySelector('[data-atlas-composer-menu="quick"]')!
    const quickItems = quickMenu.querySelectorAll('button')
    expect(quickItems.length).toBe(3)
    await act(async () => {
      quickItems[1]!.click()
    })
    expect(draftValue).toContain('/compact')

    // Shift+Enter & CJK IME composing guards MUST NOT submit
    const ta = dom!.container.querySelector('[data-atlas-composer-input="true"]')!
    await act(async () => {
      ta.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }), {
          shiftKey: true,
        }),
      )
      ta.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }), {
          isComposing: true,
          keyCode: 229,
        }),
      )
    })
    expect(promptSpy).not.toHaveBeenCalled()

    // #4 Performance math invariant: ORBIT_BASES precomputed table is orthonormal across all planes
    expect(ORBIT_BASES.length).toBeGreaterThanOrEqual(4)
    for (const b of ORBIT_BASES) {
      const dot = b.u[0] * b.v[0] + b.u[1] * b.v[1] + b.u[2] * b.v[2]
      expect(Math.abs(dot)).toBeLessThan(1e-6)
    }
  })

  it('Codex P1-1..P1-4 & P2 regressions: cold-session retain order, /btw & /compact isolation, readBytes value.data, eof truncation, group memoryMode & deferred fly-planet', async () => {
    // P1-1: Cold session — directoryFor MUST NOT be called before sessions.retain resolves, and throwing retain cleans up memory subscription
    const memUnsub = vi.fn()
    const dirForSpy = vi.fn()
    const throwingCtx = {
      get: (name: string) => {
        if (name === 'sessions') {
          return {
            retain: () => {
              throw new Error('Cold retain rejected')
            },
          }
        }
        if (name === 'modelDirectories') return { directoryFor: dirForSpy }
        if (name === 'apsisMemoryClient') {
          return {
            store: {
              getSnapshot: () => ({ defaultSessionMemoryMode: 'write' }),
              subscribe: () => memUnsub,
            },
          }
        }
        return undefined
      },
    }
    const baseSession: AtlasSessionNode = {
      id: 's-cold',
      title: 'Cold Session',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 1,
      pinned: false,
      streaming: false,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: false,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      moons: [],
    }
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: throwingCtx,
          win: { sessionId: 's-cold', x: 80, y: 80, w: 420, h: 440, z: 20, minimized: false },
          session: baseSession,
          focused: true,
          onFocus: vi.fn(),
          onUpdateGeometry: vi.fn(),
          onLocatePlanet: vi.fn(),
          onMaximizeFocus: vi.fn(),
          onMinimize: vi.fn(),
          onClose: vi.fn(),
          onSelectMoon: vi.fn(),
          onMoonsHydrated: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dirForSpy).not.toHaveBeenCalled()
    expect(memUnsub).toHaveBeenCalledTimes(1)

    // P1-3: `/btw` and `/compact` execute via btwClient & remote.commands, NEVER leaking to face.prompt
    const promptSpy = vi.fn().mockResolvedValue({ ok: true })
    const btwCreateSpy = vi.fn().mockResolvedValue({ branch: { sessionId: 'btw-1' } })
    const cmdExecSpy = vi.fn().mockResolvedValue({ ok: true, value: { result: { kind: 'ok' } } })
    const cmdCtx = {
      get: (name: string) => {
        if (name === 'sessions') {
          return {
            retain: () => ({
              sessionId: 's-cmd',
              binding: {
                sessionId: 's-cmd',
                session: {
                  getSnapshot: () => ({ running: false, loadingOlder: false }),
                  subscribe: () => () => {},
                  prompt: promptSpy,
                },
                eventSource: {
                  getSnapshot: () => ({ entries: [], hasMore: false }),
                  subscribe: () => () => {},
                },
              },
              release: vi.fn(),
            }),
          }
        }
        if (name === 'apsisBtwClient') {
          return {
            store: { getSnapshot: () => null, subscribe: () => () => {} },
            create: btwCreateSpy,
          }
        }
        if (name === 'remote.commands') return { execute: cmdExecSpy }
        return undefined
      },
    }
    const renderCmdWin = async (draftVal: string) => {
      await act(async () => {
        root!.render(
          createElement(ApsisAtlasFloatingWindow, {
            ctx: cmdCtx,
            win: { sessionId: 's-cmd', x: 80, y: 80, w: 420, h: 440, z: 20, minimized: false },
            session: { ...baseSession, id: 's-cmd' },
            focused: true,
            draft: draftVal,
            onDraftChange: vi.fn(),
            onFocus: vi.fn(),
            onUpdateGeometry: vi.fn(),
            onLocatePlanet: vi.fn(),
            onMaximizeFocus: vi.fn(),
            onMinimize: vi.fn(),
            onClose: vi.fn(),
            onSelectMoon: vi.fn(),
            onMoonsHydrated: vi.fn(),
            t: createShellTranslator('zh'),
          }),
        )
      })
    }
    await renderCmdWin('/btw quick side question')
    await act(async () => {
      dom!.container.querySelector('[aria-label="发送消息"]')!.click()
    })
    expect(btwCreateSpy).toHaveBeenCalledWith('s-cmd', 'quick side question')
    expect(promptSpy).not.toHaveBeenCalled()

    await renderCmdWin('/compact')
    await act(async () => {
      dom!.container.querySelector('[aria-label="发送消息"]')!.click()
    })
    expect(cmdExecSpy).toHaveBeenCalledWith('s-cmd', '/compact', [])
    expect(promptSpy).not.toHaveBeenCalled()

    // P1-4 & P2-6: readBytes reads `value.data` (not numeric `value.bytes`!) & readText honors `eof: false` + preserves empty file
    let capturedBlob: Blob | null = null
    const origCreateObjectURL = URL.createObjectURL
    URL.createObjectURL = ((b: Blob) => {
      capturedBlob = b
      return 'blob:mock-bytes'
    }) as typeof URL.createObjectURL
    try {
      const wfService = {
        readBytes: vi.fn().mockResolvedValue({
          ok: true,
          value: { bytes: 3, data: new Uint8Array([7, 8, 9]), eof: true },
        }),
        read: vi
          .fn()
          .mockResolvedValueOnce({
            ok: true,
            value: { text: 'line1\nline2', lines: 2, eof: false },
          })
          .mockResolvedValueOnce({
            ok: true,
            value: { text: '', lines: 0, eof: true },
          }),
      }
      const wfCtx = {
        get: (name: string) => (name === 'remote.workspaceFiles' ? wfService : undefined),
      }
      const blobUrl = await readAtlasWorkspaceFileBlobUrl(wfCtx, 's-1', 'pic.png', 'image/png')
      expect(blobUrl).toBe('blob:mock-bytes')
      expect(capturedBlob).not.toBeNull()
      const arr = new Uint8Array(await capturedBlob!.arrayBuffer())
      expect([...arr]).toEqual([7, 8, 9])

      const partial = await readAtlasWorkspaceFileText(wfCtx, 's-1', 'big.ts')
      expect(partial).toEqual({ text: 'line1\nline2', truncated: true })
      const empty = await readAtlasWorkspaceFileText(wfCtx, 's-1', 'empty.ts')
      expect(empty).toEqual({ text: '', truncated: false })
    } finally {
      URL.createObjectURL = origCreateObjectURL
    }

    // P2-5: Group floating window displays room's `incognito` memory mode, never single-chat default `write`
    const groupMemCtx = {
      get: (name: string) => {
        if (name === 'apsisGroupChatClient') {
          return {
            store: {
              getSnapshot: () => ({
                groups: [{ sessionId: 'grp-inc', memoryMode: 'incognito' }],
              }),
              subscribe: () => () => {},
            },
            getMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
            sendMessage: vi.fn().mockResolvedValue({}),
          }
        }
        if (name === 'apsisMemoryClient') {
          return {
            store: {
              getSnapshot: () => ({ defaultSessionMemoryMode: 'write', sessionModes: {} }),
              subscribe: () => () => {},
            },
          }
        }
        return undefined
      },
    }
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: groupMemCtx,
          win: { sessionId: 'grp-inc', x: 80, y: 80, w: 420, h: 440, z: 20, minimized: false },
          session: { ...baseSession, id: 'grp-inc', isGroup: true },
          focused: true,
          onFocus: vi.fn(),
          onUpdateGeometry: vi.fn(),
          onLocatePlanet: vi.fn(),
          onMaximizeFocus: vi.fn(),
          onMinimize: vi.fn(),
          onClose: vi.fn(),
          onSelectMoon: vi.fn(),
          onMoonsHydrated: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.textContent).toContain('记忆 · 关闭')
    expect(dom!.container.textContent).not.toContain('记忆 · 开启')

    // P2-1 & P2-4: External https:// image URL requires opt-in & group inspector hides Focus Canvas action
    const extImgMoon: AtlasMoonItem = {
      id: 'm-ext-img',
      sessionId: 'grp-inc',
      type: 'image',
      name: 'remote.png',
      detail: 'Remote image',
      thumbnailUrl: 'https://cdn.example.com/pic.png',
      artifactEntry: {
        id: 'art-g',
        fingerprint: 'fp-g',
        kind: 'html',
        lang: 'html',
        code: '',
        title: 'remote.png',
        origin: 'chat',
        updatedAt: Date.now(),
      },
    }
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'moon', sessionId: 'grp-inc', moon: extImgMoon },
          session: { ...baseSession, id: 'grp-inc', isGroup: true },
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onOpenArtifactInFocus: vi.fn(),
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.querySelector('img')).toBeNull()
    expect(dom!.container.querySelector('[data-atlas-inspector-external-media="true"]')).not.toBeNull()
    expect(dom!.container.querySelector('[data-atlas-inspector-act="open-focus"]')).toBeNull()

    // P2-9: Deferred `fly-planet` waits when catalog is loading and executes once session arrives
    const navCmd: AtlasNavigationCommand = {
      seq: 99,
      kind: 'fly-planet',
      targetId: 's-late',
      openWindow: true,
    }
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: [],
          characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
          catalogReady: { sessionsReady: false, workspacesReady: true, groupChatReady: true },
          navigationCommand: navCmd,
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-late"]')).toBeNull()
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: [makeSession('s-late', { title: 'Late Arriving Session' })],
          characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
          catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
          navigationCommand: navCmd,
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-late"]')).not.toBeNull()
  })
})
