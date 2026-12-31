import { readFileSync } from 'node:fs'
import { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { atlasSurfaceSeed } from '../src/client/atlas/atlasCameraAndOrbits.js'
import { extractArchivedMessagesFromRecords } from '../src/client/navigation/ApsisArchivedSessionModal.js'
import {
  ATLAS_BH_DISK_OUTER_RS,
  ATLAS_BH_GALAXY_RS,
  ATLAS_BH_SYSTEM_RS,
  ATLAS_BLACKHOLE_ID,
  ATLAS_LOUNGE_SYSTEM_ID,
  ATLAS_MAX_OPEN_WINDOWS,
  ATLAS_MAX_ORBIT_SEGMENTS,
  ATLAS_ORBIT_SEGMENT_STRIDE,
  ATLAS_ORBIT_VIEWPORT_PAD,
  ATLAS_PLANET_CAPTURE_DUR,
  ATLAS_PLANET_ESCAPE_DUR,
  ATLAS_PLANET_BODY_LOCAL_R,
  ATLAS_STAR_BODY_LOCAL_R,
  ATLAS_STAR_BODY_WORLD_R,
  ATLAS_STAR_QUAD_WORLD_R,
  ATLAS_TAB_WINDOWS_STORAGE_KEY,
  ATLAS_UNASSIGNED_WORKSPACE_ID,
  ApsisAtlasDeleteModal,
  ApsisAtlasFloatingWindow,
  ApsisAtlasInspector,
  ApsisStarAtlas3D,
  MAX_DIRECT_MOONS,
  MAX_INNER_PLANETS,
  ORBIT_BASES,
  activateAtlasWindowTab,
  assignSystemOrbits,
  buildAtlasOrbitSegments,
  buildAtlasSceneFramePlanFull,
  buildAtlasSearchIndex,
  buildAtlasUniverseModel,
  buildSessionOrbitMoons,
  clampWindowGeometry,
  clearAtlasSessionProjectionCache,
  clipSegment2D,
  closeAtlasSessionTab,
  closeAtlasWindow,
  closeAtlasWindowTab,
  computeAtlasFlipTransform,
  computeBlackHoleFrameParams,
  computeCameraBasis,
  computeDefaultAtlasWindowGeometry,
  computeEdgePortalDrawItem,
  computeEdgePortalGeometry,
  computeGalaxyCam,
  computePlanetFramedTarget,
  computeStarFrameParams,
  cross3,
  detachAtlasWindowTab,
  dot3,
  createAtlasCosmosRenderer,
  createAtlasMinimizeBridge,
  createInitialWindowsLayout,
  cssColorToRgb01,
  extractLiveMessagesFromEventEntries,
  extractSessionMoonsFromEvents,
  formatAtlasFlipCssTransform,
  formatCanvasRgba,
  getAtlasWindowActiveSessionId,
  getAtlasWindowId,
  getAtlasWindowTabs,
  groupAtlasFloatingMessages,
  hitTest3D,
  loadAtlasPreferences,
  makeOrthonormalBasis,
  matchesAtlasSearch,
  mergeAtlasWindowAllTabs,
  mergeAtlasWindowTab,
  minimizeAtlasWindow,
  openOrFocusAtlasWindow,
  placeStarSystemsIn3D,
  projectAtlasSessionEventWindow,
  pruneClosedOrMissingWindows,
  readAtlasWorkspaceFileBlobUrl,
  readAtlasWorkspaceFileText,
  renderAtlasFallback2D,
  renderAtlasHud2D,
  reorderAtlasWindowTab,
  resolveAtlasSkyPalette,
  resolvePlanetDragPullState,
  resolveTargetAtlasWindowGeometry,
  resolveWheelTierTransition,
  rgb01ToHex,
  saveAtlasPreferences,
  stepAtlasPhysics,
  stepBackAtlasTier,
  stepPlanetSnapBack,
  syncBodyOrbitMoons,
  toggleTileAtlasWindows,
  updateAtlasWindowGeometry,
  type AtlasBodyOrbitState,
  type AtlasDraggingPlanetState,
  type AtlasMoonItem,
  type AtlasNavigationCommand,
  type AtlasPlanetSnapBackState,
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
    getAttributeNames(): string[] {
      return [...this.attributes.keys()]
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
        dispatchEvent(e: FakeEvent) {
          const set = winListeners.get(e.type)
          if (!set) return true
          for (const item of [...set]) {
            item.fn(e)
          }
          return !e.defaultPrevented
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

describe('Planet phase, projection and HUD use the same disk', () => {
  function frame(archived: boolean, { yaw = 0, pitch = 0, dist = 4.4, focused = true } = {}) {
    const universe = buildAtlasUniverseModel({
      sessions: [makeSession('p', { title: 'Coast', archived })],
      characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
      labels: makeTestUniverseLabels(),
    })
    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyPosCache, true)
    const body = bodyPosCache.get('p')!
    const source = archived ? universe.blackHoleSystem : universe.partnerMap.get(body.sysId)!
    body.x = source.pos[0]
    body.y = source.pos[1]
    body.z = source.pos[2] + 7
    const cam = { target: [body.x, body.y, body.z] as [number, number, number], yaw, pitch, dist }
    const view = {
      universe, bodyPosCache, cam, lens: 'partner' as const, camBasis: computeCameraBasis(cam),
      viewportW: 1680, viewportH: 968, tier: focused ? 'planet' as const : 'system' as const,
      activeSystemId: body.sysId, activePlanetId: focused ? 'p' : null, activeMoonId: null,
      hovered: null, hoveredDrawerId: null, openWindowSessionIds: new Set<string>(),
      searchQuery: '', kuiperDepth: 50, timeSec: 0, moonClock: 0, warmRgb: [0.8, 0.7, 0.65] as const,
    }
    const plan = buildAtlasSceneFramePlanFull(view)
    const item = plan.drawList.find(d => d.kind === 'body' && d.mode === 1)
    const hit = plan.hitTargets.find(t => t.kind === 'planet' && t.id === 'p')
    if (item?.kind !== 'body' || hit?.kind !== 'planet') throw new Error('missing test planet')
    return { view, body, plan, item, hit, radius: item.pxR * ATLAS_PLANET_BODY_LOCAL_R }
  }

  it('promotes a focused belt session once, without a second dust pick or a stale caption', () => {
    const { view, body } = frame(false)
    view.bodyPosCache.set('p', { ...body, ringType: 'kuiper', kuiperAgeNorm: 0 })
    const focus = buildAtlasSceneFramePlanFull({ ...view, hoveredDrawerId: 'p' })
    expect(focus.hitTargets.filter(t => t.id === 'p')).toHaveLength(1)
    expect(focus.activePlanetsProj).toHaveLength(1)
    expect(focus.kuiperLabels).toHaveLength(0)
    const belt = buildAtlasSceneFramePlanFull({ ...view, activePlanetId: null, hoveredDrawerId: 'p' })
    expect(belt.activePlanetsProj).toHaveLength(0)
    expect(belt.kuiperLabels).toHaveLength(1)
  })

  for (const archived of [false, true]) {
    const name = archived ? 'archive' : 'live'
    it(`${name} follows its own light centre, including full transit, both limbs and dayside`, () => {
      for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
        for (const pitch of [0, Math.PI / 6]) {
          const { lightDir: l } = frame(archived, { yaw, pitch }).item
          expect(Math.hypot(...l)).toBeCloseTo(1, 6)
          expect(l[0]).toBeCloseTo(Math.sin(yaw), 6)
          expect(l[1]).toBeCloseTo(Math.cos(yaw) * Math.sin(pitch), 6)
          expect(l[2]).toBeCloseTo(-Math.cos(yaw) * Math.cos(pitch), 6)
        }
      }
    })

    it(`${name} doubles in size at half distance, with the same disk and picks at either tier`, () => {
      const near = frame(archived)
      expect(near.radius).toBeGreaterThan(115)
      expect(near.radius).toBeCloseTo(frame(archived, { dist: 8.8 }).radius * 2)
      const limit = frame(archived, { dist: 0.2 }).radius
      expect(limit).toBeGreaterThan(968 * 0.24)
      expect(limit).toBeLessThan(968 * 0.32)
      for (const { hit, plan, radius } of [near, frame(archived, { focused: false })]) {
        expect(radius).toBeCloseTo(near.radius)
        expect(hit.r).toBeCloseTo(radius)
        expect(hitTest3D(plan.hitTargets, hit.x + radius - 1, hit.y)?.id).toBe('p')
        expect(hitTest3D(plan.hitTargets, hit.x + radius + 5, hit.y)?.id).not.toBe('p')
        const back = { ...hit, id: 'behind', vz: hit.vz + 2, x: hit.x + radius - 1 }
        for (const order of [[back, hit], [hit, back]]) {
          expect(hitTest3D(order, back.x, hit.y)?.id).toBe('p')
        }
      }
    })

    it(`${name} keeps a magnified limb past the normal 260px cull, but rejects a fully hidden planet`, () => {
      const { view } = frame(archived, { dist: 1 })
      const project = (offset: number) => {
        const { cam } = view
        const basis = computeCameraBasis({ ...cam, target: [cam.target[0] + offset, cam.target[1], cam.target[2]] })
        const plan = buildAtlasSceneFramePlanFull({ ...view, camBasis: basis, viewportW: 3000, viewportH: 2000 })
        return plan.hitTargets.find(t => t.kind === 'planet')
      }
      const center = project(0)!
      const offset = (center.x + 300) / (center.x - project(1)!.x)
      const partial = project(offset)!
      expect(partial.x).toBeCloseTo(-300)
      expect(partial.x + partial.r).toBeGreaterThan(0)
      expect(project(offset + 5)).toBeUndefined()
      // Move the body behind the eye while keeping the actual view direction.
      const c = view.bodyPosCache.get('p')!
      c.z = view.camBasis.camPos[2] + 1
      expect(buildAtlasSceneFramePlanFull(view).hitTargets.some(t => t.id === 'p')).toBe(false)
    })

    it(`${name} outlines the title outside the disk and reframes at dt = 0 after a window closes`, () => {
      const { view, plan, hit, radius, body } = frame(archived)
      const noop = () => {}
      const ctx = {
        save: noop, restore: noop, scale: noop, clearRect: noop, beginPath: noop, moveTo: noop,
        lineTo: noop, closePath: noop, stroke: noop, fill: noop, arc: noop, ellipse: noop,
        fillRect: noop, setLineDash: noop, measureText: () => ({ width: 42 }),
        strokeText: vi.fn(), fillText: vi.fn(),
      }
      renderAtlasHud2D({
        ...view, plan, ctx: ctx as unknown as CanvasRenderingContext2D, dpr: 1,
        skipOrbitRings: true, draggingPlanet: null, morphFlash: 0,
        labels: {
          archivedSub: String, sessionSub: String, systemCenterArchived: String,
          systemCenterSessions: String, kuiperBeltTag: String, clusterName: n => ({ name: String(n), detail: '' }),
        },
      })
      const i = ctx.fillText.mock.calls.findIndex(([s]) => s === 'Coast')
      expect(i).toBeGreaterThanOrEqual(0)
      expect(ctx.fillText.mock.calls[i]![2]).toBeGreaterThan(hit.y + radius + 12)
      expect(ctx.strokeText.mock.calls[i]).toEqual(ctx.fillText.mock.calls[i])
      expect(ctx.strokeText.mock.invocationCallOrder[i]).toBeLessThan(ctx.fillText.mock.invocationCallOrder[i]!)
      const targetCam = structuredClone(view.cam)
      targetCam.target[0] += 10
      stepAtlasPhysics({
        ...view, dt: 0, reducedMotion: true, targetCam, hasOpenWindow: false, hoveredKind: null,
        inspectingMoon: false, draggingPlanet: null, pointerActive: false,
        state: { orbitClock: 0, orbitRate: 1, moonClock: 0, moonRate: 1, bhPull: 0, bhDanger: 0, morphFlash: 0 },
      })
      expect(view.cam.target).toEqual([body.x, body.y, body.z])
    })
  }
})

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
      const opened = openOrFocusAtlasWindow(state, `s-${i}`, TEST_VIEWPORT, {
        openInNewWindow: true,
      })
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

  it('spawns right-aligned floating windows (~30% wide x full-height HUD-aligned) across viewports with exact FLIP parity', () => {
    // 1. 2K fullscreen viewport (2560x1370): ~30% wide (~768px) x ~91% tall, leaving central star clear
    const vp2k = { width: 2560, height: 1370, leftInsetPx: 82 }
    const target2k = resolveTargetAtlasWindowGeometry(
      createInitialWindowsLayout(),
      's-2k',
      vp2k,
      { alignRight: true },
    )
    const opened2k = openOrFocusAtlasWindow(createInitialWindowsLayout(), 's-2k', vp2k, {
      alignRight: true,
    })
    const win2k = opened2k.state.windows[0]!
    expect({ x: win2k.x, y: win2k.y, w: win2k.w, h: win2k.h }).toEqual(target2k)
    expect(win2k.w / vp2k.width).toBeGreaterThanOrEqual(0.28)
    expect(win2k.w / vp2k.width).toBeLessThanOrEqual(0.32)
    expect(win2k.h).toBeLessThanOrEqual(920)
    expect(win2k.h).toBeGreaterThanOrEqual(720)
    expect(vp2k.width - (win2k.x + win2k.w)).toBe(16)
    expect(win2k.y).toBe(66)
    expect(vp2k.height - (win2k.y + win2k.h)).toBeGreaterThanOrEqual(64)
    // Idempotent under clampWindowGeometry (no jump on focus/restore)
    const clamped2k = clampWindowGeometry(win2k, vp2k)
    expect({ x: clamped2k.x, y: clamped2k.y, w: clamped2k.w, h: clamped2k.h }).toEqual(target2k)

    // 2. Cascade second right-aligned window visibly shifts left without leaving viewport
    const openedSecond = openOrFocusAtlasWindow(opened2k.state, 's-2k-2', vp2k, {
      alignRight: true,
      openInNewWindow: true,
    })
    const win2kSecond = openedSecond.state.windows.find(w => w.sessionId === 's-2k-2')!
    expect(win2kSecond.x).toBeLessThan(win2k.x)
    expect(win2kSecond.x).toBeGreaterThanOrEqual(vp2k.leftInsetPx + 4)
    expect(win2kSecond.y + win2kSecond.h).toBeLessThanOrEqual(vp2k.height - 48)

    // 3. 1080p & compact 1360x860 viewports scale cleanly inside HUD margins
    for (const vp of [
      { width: 1920, height: 1020, leftInsetPx: 82 },
      { width: 1360, height: 860, leftInsetPx: 82 },
    ]) {
      const g = computeDefaultAtlasWindowGeometry(0, vp, { alignRight: true })
      expect(g.w / vp.width).toBeGreaterThanOrEqual(0.28)
      expect(g.w / vp.width).toBeLessThanOrEqual(0.32)
      expect(g.h).toBeLessThanOrEqual(920)
      expect(g.h).toBeGreaterThanOrEqual(Math.min(920, Math.round(vp.height * 0.82)))
      expect(g.x + g.w).toBe(vp.width - 16)
      expect(g.y + g.h).toBeLessThanOrEqual(vp.height - 64)
    }

    // 4. Narrow viewport with pinned left drawer gracefully keeps planet cosmos clear
    const vpPinnedNarrow = { width: 1100, height: 760, leftInsetPx: 376 }
    const gPinned = computeDefaultAtlasWindowGeometry(0, vpPinnedNarrow, { alignRight: true })
    expect(gPinned.x).toBeGreaterThanOrEqual(vpPinnedNarrow.leftInsetPx + 4)
    expect(gPinned.x + gPinned.w).toBeLessThanOrEqual(vpPinnedNarrow.width - 16)
    expect(gPinned.x - vpPinnedNarrow.leftInsetPx).toBeGreaterThanOrEqual(240)

    // 5. Ultrawide / 4K viewport caps default dimensions to comfortable reading bounds
    const vp4k = { width: 3840, height: 2160, leftInsetPx: 82 }
    const g4k = computeDefaultAtlasWindowGeometry(0, vp4k, { alignRight: true })
    expect(g4k.w).toBeLessThanOrEqual(840)
    expect(g4k.h).toBeLessThanOrEqual(920)
    expect(g4k.x + g4k.w).toBe(vp4k.width - 16)
  })
})

describe('Step 5D Star Atlas 3D — live session bridge parser', () => {
  it('shows the same human turns in the archive and atlas, even when the text matches injected context', () => {
    const content = [{ type: 'text', text: '<system-reminder>skill-catalog · time-context</system-reminder>' }]
    const records = [
      { type: 'user/message', seq: 1, data: { content: 'Legacy question' } },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user', origin: 'apsis:edit-prompt' }, content } },
      ...[
        'runtime-context', 'skill-catalog', 'time-context', 'agent-instructions', 'session-reference',
        'compact-checkpoint', 'tool-registry', 'system-reminder', 'retry', 'apsis:memory-recall',
        'apsis:memory-recall-redacted', 'apsis:regenerate-sentinel', 'apsis:btw-context',
        'apsis:btw-promoted', 'apsis:trigger-wake', 'apsis:task-handoff', 'plugin:new-context',
      ].map((kind, i) => ({
        type: 'durable',
        event: { type: 'user/message', seq: 3 + i, data: { source: { kind }, content } },
      })),
      { type: 'assistant/message', seq: 30, data: { content: 'Reply' } },
    ]
    const expected = [
      { id: 'user-1', seq: 1, role: 'user', text: 'Legacy question' },
      { id: 'user-2', seq: 2, role: 'user', text: content[0]!.text },
      { id: 'assistant-30', seq: 30, role: 'assistant', text: 'Reply' },
    ]
    expect(extractArchivedMessagesFromRecords(records).messages).toEqual(expected)
    expect(extractLiveMessagesFromEventEntries(records)).toEqual(expected)
  })

  it('keeps replacement ranges and paging cursors when context replaces older turns', () => {
    const records = [
      { type: 'user/message', seq: 7, data: { source: { kind: 'user' }, content: 'Replaced question' } },
      {
        type: 'user/message', seq: 8, surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 },
        data: { source: { kind: 'compact-checkpoint' }, content: 'Internal summary' },
      },
      { type: 'user/message', seq: 9, data: { source: { kind: 'user' }, content: 'Current question' } },
      { type: 'user/message', seq: 10, data: { source: { kind: 'skill-catalog' }, content: 'Hidden' } },
    ]
    const archived = extractArchivedMessagesFromRecords(records)
    expect(archived.oldestSeq).toBe(7)
    expect(archived.replacedRanges).toEqual([{ startSeq: 7, endSeq: 7 }])
    expect(archived.messages.map(m => m.seq)).toEqual([9])
    const atlas = projectAtlasSessionEventWindow({
      sessionId: 'source-check', eventSourceSnapshot: { entries: records },
    })
    expect(atlas.messages).toEqual(archived.messages)
    expect(atlas.preview).toBe('Current question')
  })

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
    // This fallback reader projects binding.eventSource directly, without a full DSH chat view.
    expect(retainSpy.mock.calls[0]![1].facets).toBeUndefined()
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

  it('P1-3 & UX-6: hides live moon actions when archived and exposes permanent delete for archived Lounge rooms when wired', async () => {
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
    expect(
      dom!.container
        .querySelector('[data-atlas-inspector-act="open-focus"]')
        ?.getAttribute('aria-label'),
    ).toBe('在右侧画布打开预览')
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
    expect(dom!.container.querySelector('[data-atlas-inspector-act="open-focus"]')).toBeNull()
    expect(dom!.container.textContent).not.toContain('打开所属会话浮窗')

    // Archived Lounge room inspector exposes permanent delete when onRequestDeleteSession is provided (UX-6 unified delete parity)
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
    expect(dom!.container.textContent).toContain('永久删除')
    expect(dom!.container.textContent).toContain('还原回原星系')

    // When onRequestDeleteSession is omitted, delete button stays hidden
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'archive', sessionId: 'grp-1' },
          session: { ...baseSession, id: 'grp-1', archived: true, isGroup: true },
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onRestoreArchived: vi.fn(),
          onClose: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })
    expect(dom!.container.textContent).not.toContain('永久删除')
    expect(dom!.container.textContent).toContain('还原回原星系')
  })

  it('P1-6: renders lightweight read-only fallback window while connecting and across minimize/restore', async () => {
    let resolveReady: ((binding: unknown) => void) | null = null
    const liveBinding = {
      sessionId: 's-draft',
      session: {
        getSnapshot: () => ({ running: false, loadingOlder: false }),
        subscribe: () => () => {},
      },
      eventSource: {
        getSnapshot: () => ({
          entries: [
            {
              event: {
                type: 'assistant/message',
                seq: 1,
                data: { message: { content: [{ type: 'text', text: 'Read-only history message' }] } },
              },
            },
          ],
          hasMore: false,
        }),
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
    // Pre-UX-4 legacy composer is removed; fallback window shows clean read-only notice bar
    expect(winEl.querySelector('[data-atlas-composer-input="true"]')).toBeNull()
    expect(winEl.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()

    // Resolve binding -> renders read-only history message
    await act(async () => {
      resolveReady?.(liveBinding)
    })
    expect(winEl.textContent).toContain('Read-only history message')

    // Minimize and restore from dock -> window restores cleanly with read-only bar & history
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
    expect(restoredWin.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()
    expect(restoredWin.textContent).toContain('Read-only history message')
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
      state = openOrFocusAtlasWindow(state, `s-${i}`, TEST_VIEWPORT, {
        openInNewWindow: true,
      }).state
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

    // Minimize s-2 while tiled, then Restore -> s-2 stays minimized AND recovers clamped pre-tile coordinates
    const minimizedWhileTiled = minimizeAtlasWindow(tiled.state, 's-2')
    const restored = toggleTileAtlasWindows(minimizedWhileTiled, narrowPinnedViewport)
    expect(restored.action).toBe('restored')
    const restoredS2 = restored.state.windows.find(w => w.sessionId === 's-2')!
    expect(restoredS2.minimized).toBe(true)
    expect(restoredS2.x).toBeGreaterThanOrEqual(narrowPinnedViewport.leftInsetPx)
    expect(restoredS2.x + restoredS2.w).toBeLessThanOrEqual(narrowPinnedViewport.width)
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

    // External HTTPS defaults to off inside the `···` More popover, toggles on per-artifact
    const openMorePopover = async () => {
      await act(async () => {
        dom!.container.querySelector('[data-atlas-inspector-more-toggle="true"]')!.click()
      })
    }
    await openMorePopover()
    const extBtn = dom!.container.querySelector('[data-atlas-inspector-external]')!
    expect(extBtn.getAttribute('data-atlas-inspector-external')).toBe('off')
    await act(async () => {
      extBtn.click()
    })
    await openMorePopover()
    expect(
      dom!.container
        .querySelector('[data-atlas-inspector-external]')
        ?.getAttribute('data-atlas-inspector-external'),
    ).toBe('on')
    await openMorePopover()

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

    const onMaximizeFocus = vi.fn()
    const renderWin = async () => {
      await act(async () => {
        root!.render(
          createElement(ApsisAtlasFloatingWindow, {
            ctx: mockCtx,
            win: { sessionId: 's-rich', x: 80, y: 80, w: 420, h: 460, z: 30, minimized: false },
            session: richSession,
            focused: true,
            onFocus: vi.fn(),
            onUpdateGeometry: vi.fn(),
            onLocatePlanet: vi.fn(),
            onMaximizeFocus,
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

    // Stripped legacy composer controls are gone; lightweight read-only bar + focus trigger remain
    expect(dom!.container.querySelector('[data-atlas-composer-input="true"]')).toBeNull()
    expect(dom!.container.querySelector('[data-atlas-composer-model="true"]')).toBeNull()
    expect(dom!.container.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()
    const openFocusBtn = dom!.container.querySelector('[data-atlas-readonly-open-focus="true"]')!
    expect(openFocusBtn).not.toBeNull()
    await act(async () => {
      openFocusBtn.click()
    })
    expect(onMaximizeFocus).toHaveBeenCalledTimes(1)

    // #4 Performance math invariant: ORBIT_BASES precomputed table is orthonormal across all planes
    expect(ORBIT_BASES.length).toBeGreaterThanOrEqual(4)
    for (const b of ORBIT_BASES) {
      const dot = b.u[0] * b.v[0] + b.u[1] * b.v[1] + b.u[2] * b.v[2]
      expect(Math.abs(dot)).toBeLessThan(1e-6)
    }
  })

  it('Codex P1-1..P1-4 & P2 regressions: cold-session retain error handling, readBytes value.data, eof truncation & deferred fly-planet', async () => {
    // P1-1: Cold session — throwing retain surfaces error cleanly without calling legacy modelDirectories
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
    expect(dom!.container.textContent).toContain('Cold retain rejected')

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

    // Read-only archived floating window hides Focus maximize link in read-only bar
    await act(async () => {
      root!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: undefined,
          win: { sessionId: 's-arch', x: 80, y: 80, w: 420, h: 440, z: 20, minimized: false },
          session: { ...baseSession, id: 's-arch', archived: true },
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
    expect(dom!.container.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()
    expect(dom!.container.querySelector('[data-atlas-readonly-open-focus="true"]')).toBeNull()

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

  it('floating window artifact moons strip never shrinks vertically and maps vertical wheel to horizontal scroll', async () => {
    const cssText = readFileSync(
      new URL('../src/client/atlas/ApsisAtlasFloatingWindow.module.css', import.meta.url),
      'utf8',
    )
    const stripBlock = cssText.match(/\.moonsStrip\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(stripBlock).toContain('flex: 0 0 auto')
    expect(stripBlock).toContain('overflow-x: auto')
    expect(stripBlock).toContain('overflow-y: hidden')
    const bodyBlock = cssText.match(/\.body\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(bodyBlock).toContain('min-height: 0')

    const moons: AtlasMoonItem[] = Array.from({ length: 6 }, (_, i) => ({
      id: `m-${i}`,
      sessionId: 's-moons',
      type: 'artifact',
      name: `Artifact #${i + 1}`,
      detail: `Artifact #${i + 1}`,
    }))
    const sessionWithMoons: AtlasSessionNode = {
      id: 's-moons',
      title: 'Moons Strip Session',
      partnerId: 'agent-alpha',
      partnerName: 'Alpha',
      partnerColor: '#88C0D0',
      workspaceId: 'ws-1',
      workspaceName: 'Workspace',
      isGroup: false,
      archived: false,
      pinned: false,
      streaming: false,
      updatedAt: Date.now(),
      preview: '',
      moons,
    }

    await act(async () => {
      root!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: undefined,
          win: { sessionId: 's-moons', x: 80, y: 80, w: 360, h: 420, z: 20, minimized: false },
          session: sessionWithMoons,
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

    const strip = dom!.container.querySelector('[data-atlas-win-moons="true"]') as unknown as {
      scrollWidth: number
      clientWidth: number
      scrollLeft: number
      scrollTop: number
      dispatchEvent: (ev: FakeEvent) => boolean
    } | null
    expect(strip).not.toBeNull()
    strip!.scrollWidth = 640
    strip!.clientWidth = 340
    strip!.scrollLeft = 0
    strip!.scrollTop = 0

    // Vertical mouse wheel maps to smooth horizontal scrolling and cancels vertical scroll
    const wheelDown = Object.assign(createFakeEvent('wheel', { bubbles: true, cancelable: true }), {
      deltaY: 120,
      deltaX: 0,
      deltaMode: 0,
    })
    strip!.dispatchEvent(wheelDown)
    expect(wheelDown.defaultPrevented).toBe(true)
    expect(strip!.scrollLeft).toBe(120)
    expect(strip!.scrollTop).toBe(0)

    // Clamps cleanly to maxScrollLeft (300) and back to 0
    const wheelFar = Object.assign(createFakeEvent('wheel', { bubbles: true, cancelable: true }), {
      deltaY: 500,
      deltaX: 0,
      deltaMode: 0,
    })
    strip!.dispatchEvent(wheelFar)
    expect(strip!.scrollLeft).toBe(300)

    const wheelBack = Object.assign(createFakeEvent('wheel', { bubbles: true, cancelable: true }), {
      deltaY: -600,
      deltaX: 0,
      deltaMode: 0,
    })
    strip!.dispatchEvent(wheelBack)
    expect(strip!.scrollLeft).toBe(0)

    // Native horizontal trackpad scroll is not intercepted
    const wheelHorizontal = Object.assign(
      createFakeEvent('wheel', { bubbles: true, cancelable: true }),
      { deltaY: 0, deltaX: 80, deltaMode: 0 },
    )
    strip!.dispatchEvent(wheelHorizontal)
    expect(wheelHorizontal.defaultPrevented).toBe(false)
  })

  it('Step 2/6: persistent atlasContent layer launches frame-0 WAAPI Expand & Shrink without remounting main or double-rAF lag', async () => {
    const store = createApsisLayoutStore({ spatialRailEnabled: true })
    store.setAppWidth(1440)
    const geometry = resolveShellGeometry(store.getState())

    const startedAnims: Array<{
      readonly target: unknown
      readonly keyframes: unknown
      readonly options: unknown
      onfinish: (() => void) | null
      readonly cancel: ReturnType<typeof vi.fn>
    }> = []

    const elementCtor = (globalThis as Record<string, unknown>).Element as
      | { prototype?: Record<string, unknown> }
      | undefined
    const origElement = globalThis.Element
    const origAnimate = elementCtor?.prototype?.animate

    const mockAnimate = function (this: unknown, keyframes: unknown, options: unknown) {
      const anim = {
        target: this,
        keyframes,
        options,
        onfinish: null as (() => void) | null,
        cancel: vi.fn(),
      }
      startedAnims.push(anim)
      return anim
    }

    // Attach `animate` on FakeElement prototype & global Element stub so WAAPI branch runs deterministically
    const sampleEl = dom!.container
    const elProto = Object.getPrototypeOf(sampleEl) as Record<string, unknown>
    const origProtoAnimate = elProto.animate
    elProto.animate = mockAnimate
    if (!origElement) {
      ;(globalThis as Record<string, unknown>).Element = { prototype: { animate: mockAnimate } }
    } else if (elementCtor?.prototype) {
      elementCtor.prototype.animate = mockAnimate
    }

    try {
      const mainMounts = vi.fn()
      const atlasMounts = vi.fn()
      const onComplete = vi.fn()

      function MainProbe() {
        useEffect(() => {
          mainMounts()
        }, [])
        return createElement('div', { 'data-probe': 'main' }, 'Conversation')
      }
      function AtlasProbe() {
        useEffect(() => {
          atlasMounts()
        }, [])
        return createElement('div', { 'data-probe': 'atlas' }, 'Star Atlas')
      }

      // 1. In atlas posture, both main & atlas stay mounted (main hidden/inert, atlas active)
      await act(async () => {
        root!.render(
          createElement(ApsisShellView, {
            geometry,
            posture: 'atlas',
            drawerOpen: false,
            railContent: createElement('div'),
            mainContent: createElement(MainProbe),
            atlasContent: createElement(AtlasProbe),
            rightbarContent: createElement('div'),
            onAtlasTransitionComplete: onComplete,
          }),
        )
      })
      expect(mainMounts).toHaveBeenCalledTimes(1)
      expect(atlasMounts).toHaveBeenCalledTimes(1)
      const mainSlot = dom!.container.querySelector('[data-apsis-slot="main"]')!
      const atlasSlot = dom!.container.querySelector('[data-apsis-slot="atlas"]')!
      expect(mainSlot.getAttribute('aria-hidden')).toBe('true')
      expect(atlasSlot.getAttribute('data-apsis-atlas-layer-state')).toBe('active')

      // 2. Expand transition -> synchronous frame-0 WAAPI launch on BOTH main and live atlas backdrop (zero remount, zero <img> fallback)
      startedAnims.length = 0
      await act(async () => {
        root!.render(
          createElement(ApsisShellView, {
            geometry,
            posture: 'focus',
            drawerOpen: false,
            railContent: createElement('div'),
            mainContent: createElement(MainProbe),
            atlasContent: createElement(AtlasProbe),
            rightbarContent: createElement('div'),
            atlasTransition: {
              seq: 11,
              direction: 'expand',
              sessionId: 's-1',
              isGroup: false,
              sourceRect: { left: 820, top: 100, width: 420, height: 520 },
              targetRect: { left: 0, top: 0, width: 1440, height: 900 },
            },
            onAtlasTransitionComplete: onComplete,
          }),
        )
      })
      expect(mainMounts).toHaveBeenCalledTimes(1)
      expect(atlasMounts).toHaveBeenCalledTimes(1)
      expect(atlasSlot.getAttribute('data-apsis-atlas-layer-state')).toBe('backdrop')
      expect(atlasSlot.getAttribute('data-apsis-atlas-zoom-backdrop')).toBe('true')
      expect(dom!.container.querySelector('img')).toBeNull()
      // Both main FLIP zoom and live atlas backdrop fade started synchronously inside layout effect
      expect(startedAnims.length).toBe(2)

      // Finishing primary animation completes transition immediately
      await act(async () => {
        startedAnims[0]!.onfinish?.()
      })
      expect(onComplete).toHaveBeenCalledWith(11)

      // 3. Settled Focus -> atlas layer hides cleanly without unmounting
      await act(async () => {
        root!.render(
          createElement(ApsisShellView, {
            geometry,
            posture: 'focus',
            drawerOpen: false,
            railContent: createElement('div'),
            mainContent: createElement(MainProbe),
            atlasContent: createElement(AtlasProbe),
            rightbarContent: createElement('div'),
            atlasTransition: null,
            onAtlasTransitionComplete: onComplete,
          }),
        )
      })
      expect(atlasSlot.getAttribute('data-apsis-atlas-layer-state')).toBe('hidden')
      expect(atlasSlot.getAttribute('aria-hidden')).toBe('true')
      expect(mainMounts).toHaveBeenCalledTimes(1)
      expect(atlasMounts).toHaveBeenCalledTimes(1)

      // 4. Shrink transition -> synchronous frame-0 WAAPI launch on shrink ghost (move + fade) and live atlas stage
      startedAnims.length = 0
      await act(async () => {
        root!.render(
          createElement(ApsisShellView, {
            geometry,
            posture: 'atlas',
            drawerOpen: false,
            railContent: createElement('div'),
            mainContent: createElement(MainProbe),
            atlasContent: createElement(AtlasProbe),
            rightbarContent: createElement('div'),
            atlasTransition: {
              seq: 12,
              direction: 'shrink',
              sessionId: 's-1',
              isGroup: false,
              sourceRect: { left: 0, top: 0, width: 1440, height: 900 },
              targetRect: { left: 820, top: 100, width: 420, height: 520 },
              title: 'Instant Shrink',
            },
            onAtlasTransitionComplete: onComplete,
          }),
        )
      })
      expect(mainMounts).toHaveBeenCalledTimes(1)
      expect(atlasMounts).toHaveBeenCalledTimes(1)
      expect(atlasSlot.getAttribute('data-apsis-atlas-layer-state')).toBe('active')
      expect(startedAnims.length).toBe(3)
      await act(async () => {
        startedAnims[0]!.onfinish?.()
      })
      expect(onComplete).toHaveBeenCalledWith(12)
    } finally {
      elProto.animate = origProtoAnimate
      if (!origElement) {
        delete (globalThis as Record<string, unknown>).Element
      } else if (elementCtor?.prototype) {
        elementCtor.prototype.animate = origAnimate
      }
    }
  })

  it('Step 2/6: ApsisStarAtlas3D hibernates at 0fps & releases retains when hibernated, keeps handoff during backdrop, and skips blocking toDataURL on expand', async () => {
    const releaseSpy = vi.fn()
    const retainSpy = vi.fn().mockReturnValue({
      sessionId: 's-hib',
      binding: {
        session: {
          getSnapshot: () => ({ running: false, loadingOlder: false }),
          subscribe: () => () => {},
          prompt: vi.fn().mockResolvedValue({ ok: true }),
          cancel: vi.fn(),
        },
        eventSource: {
          getSnapshot: () => ({ entries: [], hasMore: false }),
          subscribe: () => () => {},
        },
      },
      release: releaseSpy,
    })
    const mockCtx = {
      get: (name: string) => (name === 'sessions' ? { retain: retainSpy } : undefined),
    }
    const onOpenFocus = vi.fn()
    const sessions = [makeSession('s-hib', { title: 'Hibernation Test' })]
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]
    const navCmd: AtlasNavigationCommand = {
      seq: 1,
      kind: 'fly-planet',
      targetId: 's-hib',
      openWindow: true,
    }

    const renderAtlas = async (activityMode: 'active' | 'backdrop' | 'hibernated') => {
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            ctx: mockCtx,
            sessions,
            characters,
            navigationCommand: navCmd,
            activityMode,
            onOpenSessionFocus: onOpenFocus,
            t: createShellTranslator('zh'),
          }),
        )
      })
    }

    await renderAtlas('active')
    expect(retainSpy).toHaveBeenCalledTimes(1)
    expect(releaseSpy).toHaveBeenCalledTimes(0)
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-hib"]')).not.toBeNull()

    // Clicking expand omits blocking `backdropDataUrl` by default (live backdrop layer handles fade)
    const expandBtn = dom!.container.querySelector('[data-atlas-win-act="focus"]')!
    await act(async () => {
      expandBtn.click()
    })
    expect(onOpenFocus).toHaveBeenCalledTimes(1)
    expect(onOpenFocus.mock.calls[0]?.[2]?.backdropDataUrl).toBeUndefined()

    // During brief 'backdrop' phase, retain stays warm for seamless mainView handoff while floating layer hides via CSS
    await renderAtlas('backdrop')
    expect(releaseSpy).toHaveBeenCalledTimes(0)
    expect(
      dom!.container.querySelector('[data-apsis-star-atlas="true"]')?.getAttribute('data-atlas-activity'),
    ).toBe('backdrop')

    // Once 'hibernated', floating windows unmount & release all atlasWindow retains immediately
    await renderAtlas('hibernated')
    expect(releaseSpy).toHaveBeenCalledTimes(1)
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-hib"]')).toBeNull()

    // Waking back to 'active' remounts floating window cleanly on the warm Atlas instance
    await renderAtlas('active')
    expect(retainSpy).toHaveBeenCalledTimes(2)
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-hib"]')).not.toBeNull()
  })

  it('releases all queued programs when a core pass fails to link', () => {
    const failed = {}
    const gl = {
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => ({})).mockReturnValueOnce(failed),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: (p: object) => p !== failed,
      deleteProgram: vi.fn(),
    }
    const canvas = {
      getContext: (kind: string) => (kind === 'webgl2' ? gl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement
    const renderer = createAtlasCosmosRenderer(canvas)
    expect(renderer.isWebGLReady()).toBe(false)
    renderer.dispose()
    expect(gl.deleteShader).toHaveBeenCalledTimes(12)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(6)
    expect(new Set(gl.deleteProgram.mock.calls.map(([p]) => p))).toEqual(
      new Set(gl.createProgram.mock.results.map(r => r.value)),
    )
  })

  it('reuses the stellar field and sky across camera motion, rebaking on palette change and latching FBO failure', () => {
    const linkSpy = vi.fn()
    const checkFboSpy = vi.fn().mockReturnValue(0x8cd5) // FRAMEBUFFER_COMPLETE
    const drawArraysSpy = vi.fn()
    const fakeGl = {
      TEXTURE_2D: 0x0de1,
      TEXTURE1: 0x84c1,
      REPEAT: 0x2901,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_CUBE_MAP: 0x8513,
      TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
      CLAMP_TO_EDGE: 0x812f,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      FLOAT: 0x1406,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      TEXTURE0: 0x84c0,
      TRIANGLE_STRIP: 5,
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      deleteShader: vi.fn(),
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: linkSpy,
      getProgramParameter: vi.fn(() => true),
      deleteProgram: vi.fn(),
      getUniformLocation: (_: object, name: string) => ({ name }),
      getAttribLocation: () => 0,
      createTexture: vi.fn(() => ({})),
      bindTexture: vi.fn(),
      texImage2D: vi.fn(),
      texParameteri: vi.fn(),
      deleteTexture: vi.fn(),
      createFramebuffer: () => ({}),
      bindFramebuffer: vi.fn(),
      framebufferTexture2D: vi.fn(),
      checkFramebufferStatus: checkFboSpy,
      deleteFramebuffer: vi.fn(),
      createBuffer: () => ({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: vi.fn(),
      deleteBuffer: vi.fn(),
      createVertexArray: () => ({}),
      bindVertexArray: vi.fn(),
      deleteVertexArray: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      vertexAttribDivisor: vi.fn(),
      viewport: vi.fn(),
      disable: vi.fn(),
      enable: vi.fn(),
      blendFunc: vi.fn(),
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform2fv: vi.fn(),
      uniform3fv: vi.fn(),
      drawArrays: drawArraysSpy,
      drawArraysInstanced: vi.fn(),
    }

    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? fakeGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement

    const renderer = createAtlasCosmosRenderer(fakeCanvas)
    // Only 6 programs compiled on boot (bh, body, dust, orbit, skyBake, skySample); heavy skyDirectProg is deferred!
    expect(linkSpy).toHaveBeenCalledTimes(6)
    expect(linkSpy.mock.invocationCallOrder[5]).toBeLessThan(fakeGl.getProgramParameter.mock.invocationCallOrder[0]!)
    expect(renderer.hasOrbitPass()).toBe(true)
    const field = fakeGl.createTexture.mock.results[1]!.value
    expect(fakeGl.bindTexture).toHaveBeenCalledWith(fakeGl.TEXTURE_2D, field)
    expect(fakeGl.activeTexture).toHaveBeenLastCalledWith(fakeGl.TEXTURE0)
    const samplers = () => fakeGl.uniform1i.mock.calls.filter(([loc, unit]) => loc?.name === 'uField' && unit === 1)
    expect(samplers()).toHaveLength(3) // sky bake, star and disk
    const data = fakeGl.texImage2D.mock.calls.find(([target]) => target === fakeGl.TEXTURE_2D)![8] as Uint8Array
    expect(data.byteLength).toBe(256 * 256 * 4)
    // BA must be the next z slice of RG, including at both texture seams.
    for (const [x, y] of [[0, 0], [255, 255], [31, 254], [253, 9]] as const) {
      const i = (y * 256 + x) * 4
      const j = (((y + 17) % 256) * 256 + ((x + 37) % 256)) * 4
      expect(data.slice(i + 2, i + 4)).toEqual(data.slice(j, j + 2))
    }

    const gCam = computeGalaxyCam(1280)
    const frame = {
      pixelWidth: 1280,
      pixelHeight: 720,
      cssWidth: 1280,
      cssHeight: 720,
      camBasis: computeCameraBasis(gCam),
      skyPalette: resolveAtlasSkyPalette('nord'),
      baseRgb: [0.18, 0.2, 0.25],
      warmRgb: [0.85, 0.72, 0.54],
      timeSec: 0,
      reducedMotion: false,
      bhPull: 0,
      bhDanger: 0,
      drawList: [],
      dustInstances: [],
    } as const
    expect(renderer.render(frame)).toBe(true)
    // Framebuffer completeness checked once on face 0 (not 6 times) while baking all 6 faces + 1 sky sample draw
    expect(checkFboSpy).toHaveBeenCalledTimes(1)
    expect(drawArraysSpy).toHaveBeenCalledTimes(7)
    renderer.render({ ...frame, timeSec: 15, camBasis: computeCameraBasis({ ...gCam, yaw: 2 }) })
    expect(drawArraysSpy).toHaveBeenCalledTimes(8)
    renderer.render({ ...frame, skyPalette: resolveAtlasSkyPalette('blue-hour') })
    expect(drawArraysSpy).toHaveBeenCalledTimes(15)
    expect(checkFboSpy).toHaveBeenCalledTimes(2)
    expect(linkSpy).toHaveBeenCalledTimes(6)
    checkFboSpy.mockReturnValueOnce(0x8cdd) // FRAMEBUFFER_UNSUPPORTED
    renderer.render(frame)
    renderer.render(frame)
    expect(checkFboSpy).toHaveBeenCalledTimes(3)
    expect(linkSpy).toHaveBeenCalledTimes(7)
    expect(samplers()).toHaveLength(4)
    expect(drawArraysSpy).toHaveBeenCalledTimes(17)
    expect(fakeGl.texImage2D).toHaveBeenCalledTimes(7) // six faces + one field, independent of frame count
    renderer.dispose()
    renderer.dispose()
    expect(fakeGl.deleteTexture).toHaveBeenCalledTimes(2)
    expect(fakeGl.deleteTexture).toHaveBeenCalledWith(field)
    expect(fakeGl.deleteProgram).toHaveBeenCalledTimes(7)
  })

  it('clips 3D orbit segments strictly to viewport bounds during extreme close zoom and renders all orbits in 1 GPU instanced pass', () => {
    // 1. Direct Liang-Barsky clipping check against giant near-plane-exploded coordinates
    const scratch = { x0: 0, y0: 0, x1: 0, y1: 0, tMin: 0, tMax: 1 }
    expect(clipSegment2D(-80000, -40000, 90000, 45000, -24, -24, 2584, 1464, scratch)).toBe(true)
    expect(scratch.x0).toBeGreaterThanOrEqual(-24.001)
    expect(scratch.y0).toBeGreaterThanOrEqual(-24.001)
    expect(scratch.x1).toBeLessThanOrEqual(2584.001)
    expect(scratch.y1).toBeLessThanOrEqual(1464.001)
    expect(clipSegment2D(-9000, -9000, -200, -200, -24, -24, 2584, 1464, scratch)).toBe(false)

    // 2. Build a high-orbit-density system (26 sessions -> 4 planetary rings + dashed Kuiper belt,
    //    focused planet with 8 moons -> 6 direct + 1 dashed overflow cluster orbit = 12 total rings!)
    const now = Date.now()
    const manySessions: NavigationSessionItem[] = Array.from({ length: 26 }, (_, idx) =>
      makeSession(`sess-dense-${idx}`, {
        title: `Dense Session ${idx}`,
        agentId: 'partner-a',
        workspacePath: 'D:/work/dense',
        updatedAt: now - idx * 60_000,
      }),
    )
    const characters: NavigationCharacterItem[] = [
      makeCharacter('partner-a', 'Assistant', '#88c0d0'),
    ]
    const manyMoons: AtlasMoonItem[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `moon-${idx}`,
      sessionId: 'sess-dense-0',
      type: idx % 2 === 0 ? 'artifact' : 'code',
      name: `Artifact ${idx}`,
      detail: '12 lines',
    }))
    const universe = buildAtlasUniverseModel({
      sessions: manySessions,
      characters,
      workspaces: [{ id: 'D:/work/dense', path: 'D:/work/dense', name: 'dense' }],
      moonsBySessionId: new Map([['sess-dense-0', manyMoons]]),
      labels: makeTestUniverseLabels(),
      nowMs: now,
    })

    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyPosCache, true)
    const focusedPlanet = bodyPosCache.get('sess-dense-0')!
    expect(focusedPlanet.moons.length).toBe(MAX_DIRECT_MOONS + 1)
    expect(focusedPlanet.moons.some(m => m.isCluster)).toBe(true)

    const outBuf = new Float32Array(ATLAS_MAX_ORBIT_SEGMENTS * ATLAS_ORBIT_SEGMENT_STRIDE)
    const viewportW = 2560
    const viewportH = 1440
    const minCoord = -ATLAS_ORBIT_VIEWPORT_PAD - 0.01
    const maxCoordX = viewportW + ATLAS_ORBIT_VIEWPORT_PAD + 0.01
    const maxCoordY = viewportH + ATLAS_ORBIT_VIEWPORT_PAD + 0.01

    // Sweep camera distance aggressively from 4.4 Gm (inside cluster moon & planetary shells) out to 22 Gm
    let sawDashedSegments = false
    for (const dist of [4.4, 5.0, 6.2, 9.4, 15.0, 22.0]) {
      const target = computePlanetFramedTarget(
        [focusedPlanet.x, focusedPlanet.y, focusedPlanet.z],
        0.36,
        0.30,
        dist,
        true,
      )
      const cam = { target, yaw: 0.36, pitch: 0.30, dist }
      const camBasis = computeCameraBasis(cam)
      const plan = buildAtlasSceneFramePlanFull({
        universe,
        lens: 'partner',
        bodyPosCache,
        camBasis,
        viewportW,
        viewportH,
        tier: 'planet',
        activeSystemId: focusedPlanet.sysId,
        activePlanetId: 'sess-dense-0',
        activeMoonId: null,
        hovered: null,
        hoveredDrawerId: null,
        openWindowSessionIds: new Set(['sess-dense-0']),
        searchQuery: '',
        kuiperDepth: 100,
        timeSec: 0,
        moonClock: 0,
        warmRgb: [0.85, 0.72, 0.54],
      })
      const segCount = buildAtlasOrbitSegments(
        {
          viewportW,
          viewportH,
          plan,
          universe,
          lens: 'partner',
          bodyPosCache,
          cam,
          camBasis,
          tier: 'planet',
          activeSystemId: focusedPlanet.sysId,
          activePlanetId: 'sess-dense-0',
          hovered: null,
          warmRgb: [0.85, 0.72, 0.54],
        },
        outBuf,
      )

      expect(segCount).toBeGreaterThan(100)
      expect(segCount).toBeLessThanOrEqual(ATLAS_MAX_ORBIT_SEGMENTS)

      for (let i = 0; i < segCount; i += 1) {
        const base = i * ATLAS_ORBIT_SEGMENT_STRIDE
        const x0 = outBuf[base + 0]!
        const y0 = outBuf[base + 1]!
        const x1 = outBuf[base + 2]!
        const y1 = outBuf[base + 3]!
        const dashPeriod = outBuf[base + 10]!
        const dashStart = outBuf[base + 11]!
        expect(Number.isFinite(x0) && Number.isFinite(y0)).toBe(true)
        expect(Number.isFinite(x1) && Number.isFinite(y1)).toBe(true)
        expect(x0).toBeGreaterThanOrEqual(minCoord)
        expect(x0).toBeLessThanOrEqual(maxCoordX)
        expect(y0).toBeGreaterThanOrEqual(minCoord)
        expect(y0).toBeLessThanOrEqual(maxCoordY)
        expect(x1).toBeGreaterThanOrEqual(minCoord)
        expect(x1).toBeLessThanOrEqual(maxCoordX)
        expect(y1).toBeGreaterThanOrEqual(minCoord)
        expect(y1).toBeLessThanOrEqual(maxCoordY)
        if (dashPeriod > 0.5) {
          sawDashedSegments = true
          expect(dashStart).toBeGreaterThanOrEqual(0)
          expect(dashStart).toBeLessThan(dashPeriod)
        }
      }
    }
    expect(sawDashedSegments).toBe(true)

    // 3. Verify WebGL2 draws ALL clipped orbits in 1 instanced draw call AND Canvas 2D skips orbit strokes when skipOrbitRings=true
    const drawArraysInstancedSpy = vi.fn()
    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_CUBE_MAP: 0x8513,
      TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
      CLAMP_TO_EDGE: 0x812f,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      FLOAT: 0x1406,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      TEXTURE0: 0x84c0,
      TRIANGLE_STRIP: 5,
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      deleteShader: vi.fn(),
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      deleteProgram: vi.fn(),
      getUniformLocation: () => ({}),
      getAttribLocation: () => 0,
      createTexture: () => ({}),
      bindTexture: vi.fn(),
      texImage2D: vi.fn(),
      texParameteri: vi.fn(),
      deleteTexture: vi.fn(),
      createFramebuffer: () => ({}),
      bindFramebuffer: vi.fn(),
      framebufferTexture2D: vi.fn(),
      checkFramebufferStatus: () => 0x8cd5,
      deleteFramebuffer: vi.fn(),
      createBuffer: () => ({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: vi.fn(),
      deleteBuffer: vi.fn(),
      createVertexArray: () => ({}),
      bindVertexArray: vi.fn(),
      deleteVertexArray: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      vertexAttribDivisor: vi.fn(),
      viewport: vi.fn(),
      disable: vi.fn(),
      enable: vi.fn(),
      blendFunc: vi.fn(),
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform2fv: vi.fn(),
      uniform3fv: vi.fn(),
      drawArrays: vi.fn(),
      drawArraysInstanced: drawArraysInstancedSpy,
    }
    const fakeGlCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? fakeGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement

    const cam = {
      target: computePlanetFramedTarget(
        [focusedPlanet.x, focusedPlanet.y, focusedPlanet.z],
        0.36,
        0.30,
        9.4,
        true,
      ),
      yaw: 0.36,
      pitch: 0.30,
      dist: 9.4,
    }
    const camBasis = computeCameraBasis(cam)
    const plan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis,
      viewportW,
      viewportH,
      tier: 'planet',
      activeSystemId: focusedPlanet.sysId,
      activePlanetId: 'sess-dense-0',
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(['sess-dense-0']),
      searchQuery: '',
      kuiperDepth: 100,
      timeSec: 0,
      moonClock: 0,
      warmRgb: [0.85, 0.72, 0.54],
    })
    const orbitCount = buildAtlasOrbitSegments(
      {
        viewportW,
        viewportH,
        plan,
        universe,
        lens: 'partner',
        bodyPosCache,
        cam,
        camBasis,
        tier: 'planet',
        activeSystemId: focusedPlanet.sysId,
        activePlanetId: 'sess-dense-0',
        hovered: null,
        warmRgb: [0.85, 0.72, 0.54],
      },
      outBuf,
    )

    const renderer = createAtlasCosmosRenderer(fakeGlCanvas)
    expect(renderer.hasOrbitPass()).toBe(true)
    renderer.render({
      pixelWidth: 2560,
      pixelHeight: 1440,
      cssWidth: 2560,
      cssHeight: 1440,
      camBasis,
      skyPalette: resolveAtlasSkyPalette('nord'),
      baseRgb: [0.18, 0.2, 0.25],
      warmRgb: [0.85, 0.72, 0.54],
      timeSec: 0,
      reducedMotion: false,
      bhPull: 0,
      bhDanger: 0,
      drawList: plan.drawList,
      dustInstances: [],
      orbitSegments: outBuf,
      orbitSegmentCount: orbitCount,
    })
    expect(drawArraysInstancedSpy).toHaveBeenCalledTimes(1)
    expect(drawArraysInstancedSpy).toHaveBeenCalledWith(5, 0, 4, orbitCount)
    renderer.dispose()

    const hudStrokeSpy = vi.fn()
    const fakeHudCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      stroke: hudStrokeSpy,
      fill: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      quadraticCurveTo: vi.fn(),
      fillRect: vi.fn(),
      strokeText: vi.fn(),
      fillText: vi.fn(),
      measureText: () => ({ width: 42 }),
      setLineDash: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      font: '',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D

    const hudLabels = {
      archivedSub: (n: number) => `${n} archived`,
      sessionSub: (n: number) => `${n} sessions`,
      systemCenterArchived: (name: string, n: number) => `${name} (${n})`,
      systemCenterSessions: (name: string, n: number) => `${name} (${n})`,
      kuiperBeltTag: (n: number) => `Kuiper (${n})`,
      clusterName: (n: number) => ({ name: `+${n} more`, detail: `${n} items` }),
    }

    // With skipOrbitRings=true (GPU active), Canvas 2D strokes ZERO orbit lines
    renderAtlasHud2D({
      ctx: fakeHudCtx,
      dpr: 1,
      viewportW,
      viewportH,
      plan,
      universe,
      lens: 'partner',
      bodyPosCache,
      cam,
      camBasis,
      tier: 'planet',
      activeSystemId: focusedPlanet.sysId,
      activePlanetId: 'sess-dense-0',
      hovered: null,
      draggingPlanet: null,
      searchQuery: '',
      morphFlash: 0,
      timeSec: 0,
      warmRgb: [0.85, 0.72, 0.54],
      labels: hudLabels,
      skipOrbitRings: true,
      orbitSegments: outBuf,
      orbitSegmentCount: orbitCount,
    })
    const strokesWhenGpuActive = hudStrokeSpy.mock.calls.length

    // With skipOrbitRings=false (2D fallback), Canvas 2D strokes the batched clipped orbit segments
    hudStrokeSpy.mockClear()
    renderAtlasHud2D({
      ctx: fakeHudCtx,
      dpr: 1,
      viewportW,
      viewportH,
      plan,
      universe,
      lens: 'partner',
      bodyPosCache,
      cam,
      camBasis,
      tier: 'planet',
      activeSystemId: focusedPlanet.sysId,
      activePlanetId: 'sess-dense-0',
      hovered: null,
      draggingPlanet: null,
      searchQuery: '',
      morphFlash: 0,
      timeSec: 0,
      warmRgb: [0.85, 0.72, 0.54],
      labels: hudLabels,
      skipOrbitRings: false,
      orbitSegments: outBuf,
      orbitSegmentCount: orbitCount,
    })
    expect(hudStrokeSpy.mock.calls.length).toBeGreaterThan(strokesWhenGpuActive)
  })

  it('shares revision-aware session projection cache across cold/live paths and preserves settled message refs during streaming', () => {
    clearAtlasSessionProjectionCache()
    const htmlBody = Array.from({ length: 40 }, (_, i) => `<div>Row ${i}</div>`).join('\n')
    const durableEntries: unknown[] = []
    for (let i = 0; i < 12; i += 1) {
      durableEntries.push({
        type: 'durable',
        event: {
          type: 'user/message',
          seq: i * 2 + 1,
          data: { content: `Build artifact #${i}` },
        },
      })
      durableEntries.push({
        type: 'durable',
        event: {
          type: 'assistant/message',
          seq: i * 2 + 2,
          data: {
            turn: i + 1,
            step: 1,
            message: {
              content: `Here is artifact #${i}:\n\n\`\`\`html title="Card ${i}"\n${htmlBody}\n\`\`\``,
            },
          },
        },
      })
    }

    // 1. Cold hydration populates shared cache
    const first = projectAtlasSessionEventWindow({
      sessionId: 'sess-heavy-cache',
      eventSourceSnapshot: { entries: durableEntries, revision: 10 },
    })
    expect(first.moons.length).toBe(12)
    expect(first.messages.length).toBe(24)
    expect(first.durableChanged).toBe(true)

    // 2. Identical revision/entries returns exact cached references (0 rescans)
    const exactHit = projectAtlasSessionEventWindow({
      sessionId: 'sess-heavy-cache',
      eventSourceSnapshot: { entries: durableEntries, revision: 10 },
    })
    expect(exactHit.cacheHit).toBe(true)
    expect(exactHit.moons).toBe(first.moons)
    expect(exactHit.messages).toBe(first.messages)

    // 3. Cold RPC -> Live retain with fresh array ref covering identical durable seq span reuses moons
    const clonedForRetain = durableEntries.map(e => ({ ...(e as Record<string, unknown>) }))
    const spanHit = projectAtlasSessionEventWindow({
      sessionId: 'sess-heavy-cache',
      eventSourceSnapshot: { entries: clonedForRetain, revision: 11 },
      prevMessages: first.messages,
    })
    expect(spanHit.cacheHit).toBe(true)
    expect(spanHit.moons).toBe(first.moons)
    for (let i = 0; i < first.messages.length; i += 1) {
      expect(spanHit.messages[i]).toBe(first.messages[i])
    }

    // 4. Streaming transient live-chunk deltas reuse moons AND preserve every settled historical message ref
    const streamingEntries = [
      ...clonedForRetain,
      {
        type: 'transient',
        event: {
          type: 'assistant/live-chunk',
          data: {
            attemptId: 'att-live-1',
            turn: 13,
            step: 1,
            chunk: { type: 'text-delta', text: 'Streaming delta chunk...' },
          },
        },
      },
    ]
    const streamProj = projectAtlasSessionEventWindow({
      sessionId: 'sess-heavy-cache',
      eventSourceSnapshot: { entries: streamingEntries, revision: 12 },
      prevMessages: spanHit.messages,
    })
    expect(streamProj.cacheHit).toBe(true)
    expect(streamProj.durableChanged).toBe(false)
    expect(streamProj.moons).toBe(first.moons)
    expect(streamProj.messages.length).toBe(25)
    for (let i = 0; i < 24; i += 1) {
      expect(streamProj.messages[i]).toBe(spanHit.messages[i])
    }
    expect(streamProj.messages[24]?.streaming).toBe(true)
    expect(streamProj.messages[24]?.text).toBe('Streaming delta chunk...')
    clearAtlasSessionProjectionCache()
  })

  it('precomputes search index cleanly, syncs single-planet moons incrementally, and skips redundant WebGL2 orbit VBO uploads on stationary frames', () => {
    const sessions = Array.from({ length: 16 }, (_, idx) => ({
      id: `sess-perf-${idx}`,
      title: idx === 7 ? 'Quantum Nebula Audit' : `Routine Task ${idx}`,
      updatedAt: new Date(Date.now() - idx * 60_000).toISOString(),
      workspaceId: 'ws-alpha',
    }))
    const universe = buildAtlasUniverseModel({
      sessions,
      characters: [{ agentId: 'nova', displayName: 'Nova', accentColor: '#88c0d0' }],
      workspaces: [{ workspaceId: 'ws-alpha', title: 'Alpha' }],
      labels: {
        defaultPartnerName: 'Assistant',
        loungeSystemName: 'Lounge',
        loungeSystemDesc: 'Lounge',
        unassignedWorkspaceName: 'Daily',
        unassignedWorkspaceDesc: 'Daily',
        blackHoleSystemName: 'Archive',
        blackHoleSystemDesc: 'Archive',
        untitledSession: 'Untitled',
        workspaceDescFallback: 'Workspace',
        partnerDescFallback: 'Partner',
      },
    })

    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyPosCache, true)
    const searchIndex = buildAtlasSearchIndex(universe, 'partner', 'Quantum')
    expect(searchIndex.queryActive).toBe(true)
    expect(searchIndex.matchedSessionIds?.has('sess-perf-7')).toBe(true)
    expect(searchIndex.matchedSessionIds?.size).toBe(1)
    expect(searchIndex.sysMatchCounts.get('nova')).toBe(1)

    const cam = computeGalaxyCam(1440)
    const camBasis = computeCameraBasis(cam)
    const planWithIndex = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis,
      viewportW: 1440,
      viewportH: 900,
      tier: 'galaxy',
      activeSystemId: null,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: 'Quantum',
      searchIndex,
      kuiperDepth: 100,
      timeSec: 0,
      moonClock: 0,
      warmRgb: [0.85, 0.72, 0.54],
    })
    expect(planWithIndex.sysMatchCounts.get('nova')).toBe(1)

    // Incremental single-planet moon sync updates only the changed planet
    const prevRawMoons = new Map<string, readonly AtlasMoonItem[]>()
    for (const s of universe.activeSessions) prevRawMoons.set(s.id, s.moons)
    const updatedSessions = universe.activeSessions.map(s =>
      s.id === 'sess-perf-7'
        ? {
            ...s,
            moons: [
              {
                id: 'moon-new-1',
                sessionId: s.id,
                type: 'artifact' as const,
                name: 'Audit.html',
                detail: 'HTML · v1',
              },
            ],
          }
        : s,
    )
    const patchedCount = syncBodyOrbitMoons(
      { ...universe, activeSessions: updatedSessions },
      bodyPosCache,
      undefined,
      prevRawMoons,
    )
    expect(patchedCount).toBe(1)
    expect(bodyPosCache.get('sess-perf-7')?.moons.length).toBe(1)
    expect(bodyPosCache.get('sess-perf-0')?.moons.length).toBe(0)

    // Stationary WebGL2 frame with orbitSegmentsDirty=false skips bufferSubData while still drawing
    const bufferSubDataSpy = vi.fn()
    const drawArraysInstancedSpy = vi.fn()
    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_CUBE_MAP: 0x8513,
      TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
      CLAMP_TO_EDGE: 0x812f,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      STREAM_DRAW: 0x88e0,
      FLOAT: 0x1406,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      TEXTURE0: 0x84c0,
      TRIANGLE_STRIP: 5,
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      deleteShader: vi.fn(),
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      deleteProgram: vi.fn(),
      getUniformLocation: () => ({}),
      getAttribLocation: () => 0,
      createTexture: () => ({}),
      bindTexture: vi.fn(),
      texImage2D: vi.fn(),
      texParameteri: vi.fn(),
      deleteTexture: vi.fn(),
      createFramebuffer: () => ({}),
      bindFramebuffer: vi.fn(),
      framebufferTexture2D: vi.fn(),
      checkFramebufferStatus: () => 0x8cd5,
      deleteFramebuffer: vi.fn(),
      createBuffer: () => ({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: bufferSubDataSpy,
      deleteBuffer: vi.fn(),
      createVertexArray: () => ({}),
      bindVertexArray: vi.fn(),
      deleteVertexArray: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      vertexAttribDivisor: vi.fn(),
      viewport: vi.fn(),
      disable: vi.fn(),
      enable: vi.fn(),
      blendFunc: vi.fn(),
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform2fv: vi.fn(),
      uniform3fv: vi.fn(),
      drawArrays: vi.fn(),
      drawArraysInstanced: drawArraysInstancedSpy,
    }
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? fakeGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement
    const renderer = createAtlasCosmosRenderer(fakeCanvas)
    const segs = new Float32Array(ATLAS_MAX_ORBIT_SEGMENTS * ATLAS_ORBIT_SEGMENT_STRIDE)
    const baseFrame = {
      pixelWidth: 1440,
      pixelHeight: 900,
      cssWidth: 1440,
      cssHeight: 900,
      camBasis,
      skyPalette: resolveAtlasSkyPalette('nord'),
      baseRgb: [0.18, 0.2, 0.25] as const,
      warmRgb: [0.85, 0.72, 0.54] as const,
      timeSec: 0,
      reducedMotion: false,
      bhPull: 0,
      bhDanger: 0,
      drawList: [],
      dustInstances: [],
      orbitSegments: segs,
      orbitSegmentCount: 16,
    }
    renderer.render({ ...baseFrame, orbitSegmentsDirty: true })
    expect(bufferSubDataSpy).toHaveBeenCalledTimes(1)
    expect(drawArraysInstancedSpy).toHaveBeenCalledTimes(1)

    // Stationary second frame: zero VBO upload, still draws cached GPU orbits
    renderer.render({ ...baseFrame, orbitSegmentsDirty: false })
    expect(bufferSubDataSpy).toHaveBeenCalledTimes(1)
    expect(drawArraysInstancedSpy).toHaveBeenCalledTimes(2)
    renderer.dispose()
  })

  it('uses GPU translate3d during floating window drag with single commit on pointerup and drops wasted backdrop-filter on opaque Atlas surfaces', async () => {
    const onUpdateGeometry = vi.fn()
    const origRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame
    try {
      await act(async () => {
        root!.render(
          createElement(ApsisAtlasFloatingWindow, {
            ctx: undefined,
            win: {
              sessionId: 'sess-drag',
              x: 200,
              y: 120,
              w: 440,
              h: 520,
              z: 10,
              minimized: false,
            },
            session: {
              id: 'sess-drag',
              title: 'Drag Test',
              partnerId: 'nova',
              partnerName: 'Nova',
              partnerColor: '#88c0d0',
              workspaceId: 'ws-1',
              workspaceName: 'Alpha',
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
            },
            focused: true,
            enabled: false,
            onFocus: vi.fn(),
            onUpdateGeometry,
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

      const winEl = dom!.container.querySelector('[data-apsis-atlas-window="sess-drag"]')!
      const headEl = winEl.querySelector('header')!
      await act(async () => {
        headEl.dispatchEvent(
          Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
            button: 0,
            pointerId: 7,
            clientX: 300,
            clientY: 140,
          }),
        )
      })
      await act(async () => {
        ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
          Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
            pointerId: 7,
            clientX: 345,
            clientY: 170,
          }),
        )
      })
      // Mid-drag: GPU transform applied, ZERO parent state commits
      expect(winEl.style.transform).toBe('translate3d(45px, 30px, 0)')
      expect(onUpdateGeometry).not.toHaveBeenCalled()

      await act(async () => {
        ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
          Object.assign(createFakeEvent('pointerup', { bubbles: true, cancelable: true }), {
            pointerId: 7,
            clientX: 345,
            clientY: 170,
          }),
        )
      })
      // On release: transform cleared and final coordinates committed once
      expect(winEl.style.transform).toBe('')
      expect(onUpdateGeometry).toHaveBeenCalledTimes(1)
      expect(onUpdateGeometry).toHaveBeenCalledWith('sess-drag', { x: 245, y: 150 })
    } finally {
      globalThis.requestAnimationFrame = origRaf
    }

    // UX-6 §8.5 CSS contract: crystal-glass HUD/popovers use @supports backdrop-filter + solid fallbacks; message rows keep content-visibility
    const floatWinCss = readFileSync(
      new URL('../src/client/atlas/ApsisAtlasFloatingWindow.module.css', import.meta.url),
      'utf8',
    )
    const atlasCss = readFileSync(
      new URL('../src/client/atlas/ApsisStarAtlas3D.module.css', import.meta.url),
      'utf8',
    )
    expect(floatWinCss).toContain('content-visibility: auto')
    expect(atlasCss).toContain('var(--apsis-atlas-win-fill-solid)')
    expect(atlasCss).toContain('var(--apsis-atlas-win-fill)')
    expect(atlasCss).toContain('var(--apsis-atlas-popover-fill-solid)')
    expect(atlasCss).toContain('var(--apsis-atlas-popover-fill)')
    expect(atlasCss).toContain('-webkit-backdrop-filter: var(--apsis-atlas-win-filter)')
    expect(atlasCss).toContain('backdrop-filter: var(--apsis-atlas-win-filter)')
    expect(atlasCss).toContain('-webkit-backdrop-filter: var(--apsis-atlas-popover-filter)')
    expect(atlasCss).toContain('backdrop-filter: var(--apsis-atlas-popover-filter)')
    expect(atlasCss).toContain('@supports (backdrop-filter: blur(0))')
    expect(atlasCss).not.toContain('.btHint')
  })

  it('Step 6/6: renders GFM tables, collapses grouped multi-step reasoning/tool process, and turns SVG/HTML fences into clickable Artifact cards', async () => {
    // 1. Pure grouping merges consecutive tool/reasoning-only steps onto the following prose reply
    const grouped = groupAtlasFloatingMessages([
      { id: 'u1', role: 'user', text: 'Check repo' },
      {
        id: 'a1',
        role: 'assistant',
        text: '',
        reasoning: 'Step 1: inspect files',
        tools: [{ id: 't1', name: 'glob', status: 'done' }],
      },
      {
        id: 'a2',
        role: 'assistant',
        text: '',
        reasoning: 'Step 2: run test',
        tools: [{ id: 't2', name: 'pwsh', status: 'error' }],
      },
      {
        id: 'a3',
        role: 'assistant',
        text: 'Done summary.',
        reasoning: 'Step 3: write answer',
      },
    ])
    expect(grouped).toHaveLength(2)
    expect(grouped[0]?.kind).toBe('user')
    expect(grouped[1]?.kind).toBe('assistant')
    if (grouped[1]?.kind === 'assistant') {
      expect(grouped[1].id).toBe('a1')
      expect(grouped[1].primaryMsg.text).toBe('Done summary.')
      expect(grouped[1].processSteps).toHaveLength(3)
    }

    // 2. Live DOM render inside ApsisAtlasFloatingWindow:
    //    - GFM table renders real <table>/<thead>/<tbody>
    //    - Multi-step process collapses by default & expands on click
    //    - ```svg renders ArtifactCardBlock (hiding raw <svg> source until toggled) and Preview triggers onSelectMoon
    const svgCode = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><circle cx="60" cy="40" r="24"/></svg>'
    const entries = [
      {
        type: 'durable',
        event: { seq: 1, type: 'user/message', data: { content: 'Show status table and SVG badge' } },
      },
      {
        type: 'durable',
        event: {
          seq: 2,
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 0,
            message: {
              content: [{ type: 'reasoning', text: 'Let me inspect workspace status first.' }],
            },
          },
        },
      },
      {
        type: 'durable',
        event: { seq: 3, type: 'tool/call', data: { callId: 'c1', name: 'pwsh' } },
      },
      {
        type: 'durable',
        event: {
          seq: 4,
          type: 'tool/result',
          data: { message: { source: { callId: 'c1' }, isError: false } },
        },
      },
      {
        type: 'durable',
        event: {
          seq: 5,
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: {
              content: [
                { type: 'reasoning', text: 'All checks passed, rendering summary table and SVG.' },
                {
                  type: 'text',
                  text: [
                    '### 实测结果',
                    '| 项 | 值 |',
                    '|---|---|',
                    '| 工作目录 | `D:\\workspace\\Apsis` |',
                    '| 模型 | `deepseek-flash` |',
                    '',
                    '```svg title="Orbit Icon"',
                    svgCode,
                    '```',
                    '',
                    '```ts',
                    'export const ok = true',
                    '```',
                  ].join('\n'),
                },
              ],
            },
          },
        },
      },
    ]

    const liveBinding = {
      sessionId: 's-render',
      session: {
        sessionId: 's-render',
        getSnapshot: () => ({ running: false }),
        subscribe: () => () => {},
      },
      eventSource: {
        getSnapshot: () => ({ entries, hasMore: false, revision: 1 }),
        subscribe: () => () => {},
      },
    }
    const mockCtx = {
      get: (name: string) =>
        name === 'sessions'
          ? {
              retain: () => ({ sessionId: 's-render', binding: liveBinding, release: vi.fn() }),
            }
          : undefined,
    }
    const onSelectMoon = vi.fn()
    const renderSession: AtlasSessionNode = {
      id: 's-render',
      title: 'Render Upgrade Session',
      partnerId: 'nova',
      partnerName: 'Nova',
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
          ctx: mockCtx,
          win: { sessionId: 's-render', x: 80, y: 66, w: 680, h: 720, z: 25, minimized: false },
          session: renderSession,
          focused: true,
          enabled: true,
          onFocus: vi.fn(),
          onUpdateGeometry: vi.fn(),
          onLocatePlanet: vi.fn(),
          onMaximizeFocus: vi.fn(),
          onMinimize: vi.fn(),
          onClose: vi.fn(),
          onSelectMoon,
          onMoonsHydrated: vi.fn(),
          t: createShellTranslator('zh'),
        }),
      )
    })

    const bodyEl = dom!.container.querySelector('[data-atlas-win-body="true"]')!
    // (a) GFM table rendered cleanly as <table> with real rows
    const tableWrapEl = bodyEl.querySelector('[data-apsis-lounge-table="true"]')
    expect(tableWrapEl).not.toBeNull()
    const tableEl = tableWrapEl!.querySelector('table')
    expect(tableEl).not.toBeNull()
    expect(tableEl!.querySelectorAll('th')).toHaveLength(2)
    expect(tableEl!.querySelector('tbody')!.querySelectorAll('tr')).toHaveLength(2)
    expect(tableEl!.textContent).toContain('D:\\workspace\\Apsis')

    // (b) Multi-step reasoning + tool process collapsed by default into one toggle button
    const processToggle = bodyEl.querySelector('[data-atlas-process-toggle="true"]')!
    expect(processToggle).not.toBeNull()
    expect(processToggle.getAttribute('aria-expanded')).toBe('false')
    expect(bodyEl.querySelector('[data-atlas-process-timeline="true"]')).toBeNull()
    expect(bodyEl.textContent).not.toContain('Let me inspect workspace status first.')

    // Expanding reveals timeline with tool chip & both reasoning blocks
    await act(async () => {
      processToggle.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(processToggle.getAttribute('aria-expanded')).toBe('true')
    const timelineEl = bodyEl.querySelector('[data-atlas-process-timeline="true"]')
    expect(timelineEl).not.toBeNull()
    expect(timelineEl!.textContent).toContain('pwsh')
    expect(timelineEl!.textContent).toContain('Let me inspect workspace status first.')
    expect(timelineEl!.textContent).toContain('All checks passed')

    // (c) SVG fence renders as ArtifactCardBlock (raw <svg> source hidden until toggled), while plain `ts` remains a code block
    const svgCard = bodyEl.querySelector('[data-apsis-artifact-card="svg"]')
    expect(svgCard).not.toBeNull()
    expect(svgCard!.textContent).toContain('Orbit Icon')
    expect(svgCard!.querySelector('[data-apsis-artifact-source="true"]')).toBeNull()

    // Clicking Preview opens the artifact moon in Inspector via onSelectMoon
    const previewBtn = svgCard!.querySelector('[data-apsis-artifact-action="preview"]')!
    await act(async () => {
      previewBtn.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(onSelectMoon).toHaveBeenCalledTimes(1)
    const openedMoon = onSelectMoon.mock.calls[0]?.[0] as AtlasMoonItem | undefined
    expect(openedMoon?.artifactKind).toBe('svg')
    expect(openedMoon?.artifactEntry?.code).toBe(svgCode)

    // Clicking View Source reveals underlying code block on demand
    const sourceToggleBtn = svgCard!.querySelector('[data-apsis-artifact-action="toggle-source"]')!
    await act(async () => {
      sourceToggleBtn.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(svgCard!.querySelector('[data-apsis-artifact-source="true"]')?.textContent).toContain('<circle')

    // Plain `ts` code fence stays a standard LoungeCodeBlock
    const plainTsBlock = bodyEl.querySelector('[data-apsis-lounge-code-block="true"][data-language="ts"]')
    expect(plainTsBlock).not.toBeNull()
  })

  it('Step 5D-V2 Round 1: Schwarzschild Black Hole framing nests inside archived orbits, scales LOD cleanly, and binds cubemap lensing uniforms', () => {
    // 1. Physical sizing & orbit nesting check in Black Hole system view (dist = 36)
    const sysParams = computeBlackHoleFrameParams({
      pr: { visible: true, onScreen: true, x: 1280, y: 685, ndcX: 0, ndcY: 0, vz: 36, pxPerUnit: 44.8 },
      distCam: 36,
      isDistant: false,
      viewportW: 2560,
      viewportH: 1370,
    })
    expect(sysParams.worldRs).toBeCloseTo(ATLAS_BH_SYSTEM_RS, 4)
    expect(sysParams.worldRs * ATLAS_BH_DISK_OUTER_RS).toBeLessThan(11.4) // strictly inside archived inner orbit
    expect(sysParams.maxSteps).toBeGreaterThanOrEqual(140)
    expect(sysParams.maxSteps).toBeLessThanOrEqual(188)
    expect(sysParams.onScreen).toBe(true)

    // 2. Smooth continuous interpolation from galaxy overview -> mid-flight -> system view
    const midParams = computeBlackHoleFrameParams({
      pr: { visible: true, onScreen: true, x: 1400, y: 700, ndcX: 0.1, ndcY: 0, vz: 148, pxPerUnit: 10.9 },
      distCam: 148,
      isDistant: false,
      viewportW: 2560,
      viewportH: 1370,
    })
    const galParams = computeBlackHoleFrameParams({
      pr: { visible: true, onScreen: true, x: 1960, y: 720, ndcX: 0.53, ndcY: -0.05, vz: 340, pxPerUnit: 4.7 },
      distCam: 340,
      isDistant: false,
      viewportW: 2560,
      viewportH: 1370,
    })
    expect(midParams.worldRs).toBeGreaterThan(sysParams.worldRs)
    expect(midParams.worldRs).toBeLessThan(galParams.worldRs)
    expect(galParams.worldRs).toBeCloseTo(ATLAS_BH_GALAXY_RS, 3)
    expect(galParams.maxSteps).toBeLessThan(sysParams.maxSteps)

    // 3. Distant landmark uses lightweight LOD budget (56 steps)
    const distantParams = computeBlackHoleFrameParams({
      pr: { visible: true, onScreen: true, x: 1100, y: 400, ndcX: 0.2, ndcY: 0.1, vz: 260, pxPerUnit: 3.2 },
      distCam: 260,
      isDistant: true,
      viewportW: 1440,
      viewportH: 900,
    })
    expect(distantParams.maxSteps).toBe(56)
    expect(distantParams.pxR).toBeGreaterThanOrEqual(16)
    expect(distantParams.pxR).toBeLessThanOrEqual(28)

    // 4. Large-radius near-view Black Hole panned off-center beyond -260px stays visible (no pop-out flicker)
    const pannedOffCenter = computeBlackHoleFrameParams({
      pr: { visible: true, onScreen: false, x: -310, y: 680, ndcX: -1.24, ndcY: 0, vz: 36, pxPerUnit: 44.8 },
      distCam: 36,
      isDistant: false,
      viewportW: 2560,
      viewportH: 1370,
    })
    expect(pannedOffCenter.pxR).toBeGreaterThan(400)
    expect(pannedOffCenter.onScreen).toBe(true)

    // 5. Scene planner emits full physical Black Hole draw item & WebGL2 renderer binds geodesic + skybox lensing uniforms
    const u = buildAtlasUniverseModel({
      sessions: [makeSession('s-arch-bh', { title: 'Archived Star', archived: true })],
      characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
      labels: makeTestUniverseLabels(),
    })
    const bm = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(u, 'partner', bm, true)
    const bhCam = {
      target: [...u.blackHoleSystem.pos] as [number, number, number],
      yaw: 0.42,
      pitch: 0.24,
      dist: 36,
    }
    const camBasis = computeCameraBasis(bhCam)
    const plan = buildAtlasSceneFramePlanFull({
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      camBasis,
      viewportW: 1440,
      viewportH: 900,
      tier: 'system',
      activeSystemId: ATLAS_BLACKHOLE_ID,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 48,
      timeSec: 1.5,
      moonClock: 0,
      warmRgb: [0.824, 0.773, 0.675],
    })
    const bhItem = plan.drawList.find(item => item.kind === 'blackhole')
    expect(bhItem).toBeDefined()
    expect(bhItem?.kind).toBe('blackhole')
    if (bhItem?.kind === 'blackhole') {
      expect(bhItem.worldPos).toEqual(u.blackHoleSystem.pos)
      expect(bhItem.worldRs).toBeCloseTo(ATLAS_BH_SYSTEM_RS, 4)
      expect(bhItem.maxSteps).toBeGreaterThanOrEqual(112)
    }

    const uniformLocs = new Map<string, { readonly name: string }>()
    const setUniformNames = new Set<string>()
    const bindTextureSpy = vi.fn()
    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_CUBE_MAP: 0x8513,
      TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
      CLAMP_TO_EDGE: 0x812f,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      STREAM_DRAW: 0x88e0,
      FLOAT: 0x1406,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      TEXTURE0: 0x84c0,
      TRIANGLE_STRIP: 5,
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      deleteShader: vi.fn(),
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      deleteProgram: vi.fn(),
      getUniformLocation: (_prog: unknown, name: string) => {
        let loc = uniformLocs.get(name)
        if (!loc) {
          loc = { name }
          uniformLocs.set(name, loc)
        }
        return loc
      },
      getAttribLocation: () => 0,
      createTexture: () => ({}),
      bindTexture: bindTextureSpy,
      texImage2D: vi.fn(),
      texParameteri: vi.fn(),
      deleteTexture: vi.fn(),
      createFramebuffer: () => ({}),
      bindFramebuffer: vi.fn(),
      framebufferTexture2D: vi.fn(),
      checkFramebufferStatus: () => 0x8cd5,
      deleteFramebuffer: vi.fn(),
      createBuffer: () => ({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: vi.fn(),
      deleteBuffer: vi.fn(),
      createVertexArray: () => ({}),
      bindVertexArray: vi.fn(),
      deleteVertexArray: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      vertexAttribDivisor: vi.fn(),
      viewport: vi.fn(),
      disable: vi.fn(),
      enable: vi.fn(),
      blendFunc: vi.fn(),
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      uniform1i: (loc: { name: string } | null) => {
        if (loc) setUniformNames.add(loc.name)
      },
      uniform1f: (loc: { name: string } | null) => {
        if (loc) setUniformNames.add(loc.name)
      },
      uniform2f: (loc: { name: string } | null) => {
        if (loc) setUniformNames.add(loc.name)
      },
      uniform2fv: (loc: { name: string } | null) => {
        if (loc) setUniformNames.add(loc.name)
      },
      uniform3fv: (loc: { name: string } | null) => {
        if (loc) setUniformNames.add(loc.name)
      },
      drawArrays: vi.fn(),
      drawArraysInstanced: vi.fn(),
    }
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? fakeGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement
    const renderer = createAtlasCosmosRenderer(fakeCanvas)
    expect(
      renderer.render({
        pixelWidth: 1440,
        pixelHeight: 900,
        cssWidth: 1440,
        cssHeight: 900,
        camBasis,
        skyPalette: resolveAtlasSkyPalette('nord'),
        baseRgb: [0.18, 0.204, 0.251],
        warmRgb: [0.824, 0.773, 0.675],
        timeSec: 1.5,
        reducedMotion: false,
        bhPull: 0.4,
        bhDanger: 0.0,
        drawList: plan.drawList,
        dustInstances: plan.dustInstances,
      }),
    ).toBe(true)

    for (const requiredUniform of [
      'uCamPos',
      'uBhPos',
      'uBhRs',
      'uBhX',
      'uBhY',
      'uBhZ',
      'uSteps',
      'uUseSkyCube',
      'uSkyCube',
    ]) {
      expect(setUniformNames.has(requiredUniform)).toBe(true)
    }
    // Skybox pass + Black Hole lensing pass both bind & cleanly unbind TEXTURE_CUBE_MAP
    const unbinds = bindTextureSpy.mock.calls.filter(call => call[1] === null)
    expect(unbinds.length).toBeGreaterThanOrEqual(2)
    renderer.dispose()

    // 6. Shader physics contract check
    const rendererSrc = readFileSync(
      new URL('../src/client/atlas/atlasWebGLRenderer.ts', import.meta.url),
      'utf8',
    )
    expect(rendererSrc).toContain('1.5 * h2 / (r2 * r2 * r)')
    expect(rendererSrc).toContain('R_BOUND')
    expect(rendererSrc).toContain('texture(uSkyCube, rdLens)')
  })

  it('Step 5D-V2 Round 2: lifted 3D planet follows cursor with tidal stretch, springs back on release, and renders a localized WebGL2 corner Black Hole portal', () => {
    const W = 1280
    const H = 720
    const portal = computeEdgePortalGeometry(W, H)
    expect(portal.x).toBe(W - 130)
    expect(portal.y).toBe(H - 130)
    expect(portal.singularityRadius).toBeLessThan(portal.horizonRadius)

    // 1. Unified capture-zone math for regular systems (corner portal) & inside Black Hole system
    const freeRes = resolvePlanetDragPullState({
      dragX: W * 0.5,
      dragY: H * 0.5,
      activeSystemId: 'agent-alpha',
      viewportW: W,
      viewportH: H,
    })
    expect(freeRes.pullState).toBe('none')
    expect(freeRes.pullProgress).toBe(0)

    const horizonRes = resolvePlanetDragPullState({
      dragX: portal.x - 65,
      dragY: portal.y - 25,
      activeSystemId: 'agent-alpha',
      viewportW: W,
      viewportH: H,
    })
    expect(horizonRes.pullState).toBe('horizon')
    expect(horizonRes.pullProgress).toBeGreaterThan(0.5)

    const singRes = resolvePlanetDragPullState({
      dragX: portal.x - 12,
      dragY: portal.y + 8,
      activeSystemId: 'agent-alpha',
      viewportW: W,
      viewportH: H,
    })
    expect(singRes.pullState).toBe('singularity')
    expect(singRes.pullProgress).toBe(1)

    const bhSysRes = resolvePlanetDragPullState({
      dragX: 650,
      dragY: 365,
      activeSystemId: ATLAS_BLACKHOLE_ID,
      viewportW: W,
      viewportH: H,
      bhScreenPos: { visible: true, onScreen: true, x: 640, y: 360, ndcX: 0, ndcY: 0, vz: 36, pxPerUnit: 20 },
      bhPxR: 180,
    })
    expect(bhSysRes.pullState).toBe('singularity')
    expect(bhSysRes.sinkX).toBe(640)

    // 2. Build universe with 26 active sessions (spilling 2 into Kuiper Belt) + 1 archived
    const sessions: NavigationSessionItem[] = [
      ...Array.from({ length: MAX_INNER_PLANETS + 2 }, (_, idx) =>
        makeSession(`s-drag-${idx}`, {
          title: `Session ${idx}`,
          updatedAt: new Date(Date.now() - idx * 60_000).toISOString(),
          agentId: 'agent-alpha',
        }),
      ),
      makeSession('s-arch-drag', { title: 'Archived Drag', archived: true, agentId: 'agent-alpha' }),
    ]
    const u = buildAtlasUniverseModel({
      sessions,
      characters: [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')],
      labels: makeTestUniverseLabels(),
    })
    const bm = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(u, 'partner', bm, true)
    const alphaSys = u.partnerSystems.find(s => s.id === 'agent-alpha')!
    const cam = {
      target: [alphaSys.pos[0], alphaSys.pos[1], alphaSys.pos[2]] as [number, number, number],
      yaw: 0.45,
      pitch: 0.42,
      dist: 42,
    }
    const targetCam = { target: [...cam.target] as [number, number, number], yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist }

    // 3. stepAtlasPhysics eases grab offset -> 0, opens corner portal (without bleeding into central bhPull), and closes smoothly
    const dragging: AtlasDraggingPlanetState = {
      id: 's-drag-0',
      isArchived: false,
      screenX: portal.x - 62,
      screenY: portal.y - 30,
      offsetX: 18,
      offsetY: -12,
      pullState: 'horizon',
    }
    const phys = {
      orbitClock: 0,
      orbitRate: 1,
      moonClock: 0,
      moonRate: 1,
      bhPull: 0,
      bhDanger: 0,
      portalReveal: 0,
      portalPull: 0,
      portalDanger: 0,
      morphFlash: 0,
    }
    const origBody = bm.get('s-drag-0')!
    const origOrbitPos = [origBody.x, origBody.y, origBody.z] as const
    let camBasis = computeCameraBasis(cam)
    for (let i = 0; i < 20; i += 1) {
      camBasis = stepAtlasPhysics({
        dt: 0.016,
        reducedMotion: false,
        universe: u,
        lens: 'partner',
        bodyPosCache: bm,
        tier: 'system',
        activeSystemId: alphaSys.id,
        activePlanetId: null,
        hasOpenWindow: false,
        hoveredKind: null,
        inspectingMoon: false,
        draggingPlanet: dragging,
        pointerActive: true,
        cam,
        targetCam,
        state: phys,
      })
    }
    expect(Math.abs(dragging.offsetX ?? 0)).toBeLessThan(0.2)
    expect(Math.abs(dragging.offsetY ?? 0)).toBeLessThan(0.2)
    expect(phys.portalReveal).toBeGreaterThan(0.95)
    expect(phys.portalPull).toBeGreaterThan(0.65)
    expect(phys.bhPull).toBe(0) // Corner drag never bleeds pull into distant central Black Hole
    // Dragging never pulls orbital coordinates off the star's real 3D orbital ring (only subtle hover-brake coast)
    const distFromStar = Math.hypot(
      origBody.x - alphaSys.pos[0],
      origBody.y - alphaSys.pos[1],
      origBody.z - alphaSys.pos[2],
    )
    expect(distFromStar).toBeCloseTo(origBody.radius, 3)
    expect(
      Math.hypot(
        origBody.x - origOrbitPos[0],
        origBody.y - origOrbitPos[1],
        origBody.z - origOrbitPos[2],
      ),
    ).toBeLessThan(0.05)

    // 4. Scene plan elevates dragged planet above corner portal (0.01 < 0.02), applies tidal stretch, and emits right-handed corner BH
    const plan = buildAtlasSceneFramePlanFull({
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      camBasis,
      viewportW: W,
      viewportH: H,
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 100,
      timeSec: 2.0,
      moonClock: 0,
      warmRgb: [0.824, 0.773, 0.675],
      draggingPlanet: dragging,
      portalReveal: phys.portalReveal,
      portalPull: phys.portalPull,
      portalDanger: phys.portalDanger,
    })
    expect(plan.draggedPlanetAnchor).not.toBeNull()
    expect(plan.draggedPlanetAnchor?.id).toBe('s-drag-0')
    expect(plan.draggedPlanetAnchor?.mode).toBe('drag')
    expect(plan.draggedPlanetAnchor?.pullState).toBe('horizon')

    const draggedBodyItem = plan.drawList.find(
      item => item.kind === 'body' && item.mode === 1 && item.vz === 0.01,
    )
    const portalBhItem = plan.drawList.find(
      item => item.kind === 'blackhole' && item.opacity !== undefined,
    )
    expect(draggedBodyItem).toBeDefined()
    expect(portalBhItem).toBeDefined()
    // Sorted back-to-front: dragged planet (vz = 0.01) draws AFTER corner portal (vz = 0.02)
    expect(plan.drawList.indexOf(draggedBodyItem!)).toBeGreaterThan(plan.drawList.indexOf(portalBhItem!))
    if (draggedBodyItem?.kind === 'body') {
      expect(draggedBodyItem.surfaceSeed).toBe(atlasSurfaceSeed('s-drag-0'))
      expect(draggedBodyItem.stretch).toBeDefined()
      expect(Math.hypot(draggedBodyItem.stretch![0], draggedBodyItem.stretch![1])).toBeGreaterThan(0.05)
    }
    if (portalBhItem?.kind === 'blackhole') {
      expect(portalBhItem.localBasis).toBeDefined()
      const { x, y, z } = portalBhItem.localBasis!
      // Verify orthonormal right-handed local frame (det === +1)
      expect(Math.abs(dot3(x, y))).toBeLessThan(1e-5)
      expect(Math.abs(dot3(y, z))).toBeLessThan(1e-5)
      expect(dot3(cross3(x, y), z)).toBeCloseTo(1, 5)
    }

    // Also verify corner portal draw item standalone helper
    const standalonePortal = computeEdgePortalDrawItem({
      camBasis,
      viewportW: W,
      viewportH: H,
      reveal: 1,
      pull: 1,
      danger: 1,
    })
    expect(standalonePortal.pullOverride).toBe(1)
    expect(standalonePortal.dangerOverride).toBe(1)
    expect(standalonePortal.opacity).toBe(1)

    // 5. Dragging a Kuiper Belt session promotes it out of dustInstances into a full 3D sphere
    const kuiperSession = u.activeSessions.find(s => bm.get(s.id)?.ringType === 'kuiper')!
    expect(kuiperSession).toBeDefined()
    const kuiperDragPlan = buildAtlasSceneFramePlanFull({
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      camBasis,
      viewportW: W,
      viewportH: H,
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 100,
      timeSec: 2.0,
      moonClock: 0,
      warmRgb: [0.824, 0.773, 0.675],
      draggingPlanet: {
        id: kuiperSession.id,
        isArchived: false,
        screenX: 700,
        screenY: 420,
        pullState: 'none',
      },
      portalReveal: 1,
      portalPull: 0,
      portalDanger: 0,
    })
    expect(kuiperDragPlan.draggedPlanetAnchor?.id).toBe(kuiperSession.id)
    expect(
      kuiperDragPlan.drawList.some(item => item.kind === 'body' && item.mode === 1 && item.vz === 0.01),
    ).toBe(true)
    expect(kuiperDragPlan.dustInstances.length).toBe(1) // Only the non-dragged Kuiper session remains dust

    // 6. Damped spring snap-back converges smoothly within ~300-450ms; capture plunge ends at ATLAS_PLANET_CAPTURE_DUR
    let snap: AtlasPlanetSnapBackState | null = {
      id: 's-drag-0',
      isArchived: false,
      mode: 'return',
      x: 920,
      y: 540,
      vx: 0,
      vy: 0,
      sinkX: portal.x,
      sinkY: portal.y,
      elapsed: 0,
    }
    let frames = 0
    while (snap && frames < 40) {
      snap = stepPlanetSnapBack({ snap, dt: 0.016, targetX: 640, targetY: 360, reducedMotion: false })
      frames += 1
    }
    expect(snap).toBeNull()
    expect(frames).toBeGreaterThan(8)
    expect(frames).toBeLessThanOrEqual(32)

    // Reduced-motion settles immediately
    const instantSnap = stepPlanetSnapBack({
      snap: {
        id: 's-drag-0',
        isArchived: false,
        mode: 'return',
        x: 920,
        y: 540,
        vx: 0,
        vy: 0,
        sinkX: portal.x,
        sinkY: portal.y,
        elapsed: 0,
      },
      dt: 0.016,
      targetX: 640,
      targetY: 360,
      reducedMotion: true,
    })
    expect(instantSnap).toBeNull()

    // Archive capture plunge finishes cleanly at ATLAS_PLANET_CAPTURE_DUR
    let captureSnap: AtlasPlanetSnapBackState | null = {
      id: 's-drag-0',
      isArchived: false,
      mode: 'capture',
      x: portal.x - 60,
      y: portal.y - 30,
      vx: 0,
      vy: 0,
      sinkX: portal.x,
      sinkY: portal.y,
      elapsed: 0,
    }
    for (let i = 0; i < 20 && captureSnap; i += 1) {
      captureSnap = stepPlanetSnapBack({
        snap: captureSnap,
        dt: ATLAS_PLANET_CAPTURE_DUR / 10,
        targetX: 640,
        targetY: 360,
        reducedMotion: false,
      })
    }
    expect(captureSnap).toBeNull()

    // 7. WebGL2 binds uOpacity (for corner portal) and uStretch (for tidally elongated dragged sphere)
    const setUniforms = new Set<string>()
    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_CUBE_MAP: 0x8513,
      TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
      CLAMP_TO_EDGE: 0x812f,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      STREAM_DRAW: 0x88e0,
      FLOAT: 0x1406,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      TEXTURE0: 0x84c0,
      TRIANGLE_STRIP: 5,
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      deleteShader: vi.fn(),
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      deleteProgram: vi.fn(),
      getUniformLocation: (_prog: unknown, name: string) => ({ name }),
      getAttribLocation: () => 0,
      createTexture: () => ({}),
      bindTexture: vi.fn(),
      texImage2D: vi.fn(),
      texParameteri: vi.fn(),
      deleteTexture: vi.fn(),
      createFramebuffer: () => ({}),
      bindFramebuffer: vi.fn(),
      framebufferTexture2D: vi.fn(),
      checkFramebufferStatus: () => 0x8cd5,
      deleteFramebuffer: vi.fn(),
      createBuffer: () => ({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: vi.fn(),
      deleteBuffer: vi.fn(),
      createVertexArray: () => ({}),
      bindVertexArray: vi.fn(),
      deleteVertexArray: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      vertexAttribDivisor: vi.fn(),
      viewport: vi.fn(),
      disable: vi.fn(),
      enable: vi.fn(),
      blendFunc: vi.fn(),
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      uniform1i: (loc: { name: string } | null) => {
        if (loc) setUniforms.add(loc.name)
      },
      uniform1f: (loc: { name: string } | null) => {
        if (loc) setUniforms.add(loc.name)
      },
      uniform2f: (loc: { name: string } | null) => {
        if (loc) setUniforms.add(loc.name)
      },
      uniform3fv: (loc: { name: string } | null) => {
        if (loc) setUniforms.add(loc.name)
      },
      drawArrays: vi.fn(),
      drawArraysInstanced: vi.fn(),
    }
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? fakeGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement
    const renderer = createAtlasCosmosRenderer(fakeCanvas)
    expect(
      renderer.render({
        pixelWidth: W,
        pixelHeight: H,
        cssWidth: W,
        cssHeight: H,
        camBasis,
        skyPalette: resolveAtlasSkyPalette('nord'),
        baseRgb: [0.18, 0.204, 0.251],
        warmRgb: [0.824, 0.773, 0.675],
        timeSec: 2.0,
        reducedMotion: false,
        bhPull: 0,
        bhDanger: 0,
        drawList: plan.drawList,
        dustInstances: plan.dustInstances,
      }),
    ).toBe(true)
    expect(setUniforms.has('uOpacity')).toBe(true)
    expect(setUniforms.has('uStretch')).toBe(true)
    renderer.dispose()

    // 8. HUD 2D draws orbital anchor + dual tidal filaments without the legacy 8px cursor dot
    const arcRadii: number[] = []
    const quadCurves: number[] = []
    const mockHudCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: (cx: number) => {
        quadCurves.push(cx)
      },
      arc: (_x: number, _y: number, r: number) => {
        arcRadii.push(r)
      },
      ellipse: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      strokeText: vi.fn(),
      fillText: vi.fn(),
      setLineDash: vi.fn(),
      measureText: () => ({ width: 64 }),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      font: '',
    } as unknown as CanvasRenderingContext2D

    renderAtlasHud2D({
      ctx: mockHudCtx,
      dpr: 1,
      viewportW: W,
      viewportH: H,
      plan,
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      cam,
      camBasis,
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      hovered: null,
      draggingPlanet: dragging,
      searchQuery: '',
      morphFlash: 0,
      timeSec: 2.0,
      warmRgb: [0.824, 0.773, 0.675],
      skipOrbitRings: true,
      labels: {
        archivedSub: c => `${c}`,
        sessionSub: c => `${c}`,
        systemCenterArchived: n => n,
        systemCenterSessions: n => n,
        kuiperBeltTag: c => `${c}`,
        clusterName: c => ({ name: `${c}`, detail: '' }),
        releaseDelete: 'Release to delete',
      },
    })
    // Dual tidal filaments rendered (2 quadratic curves)
    expect(quadCurves.length).toBeGreaterThanOrEqual(2)
    // Legacy fixed 8px cursor dot is gone (anchor uses homePxR*0.42 + 2px center pip)
    expect(arcRadii).toContain(2.0)
    expect(arcRadii).not.toContain(8)

    // Fallback 2D renders opacity-aware portal cleanly
    renderAtlasFallback2D(
      mockHudCtx,
      {
        pixelWidth: W,
        pixelHeight: H,
        cssWidth: W,
        cssHeight: H,
        camBasis,
        skyPalette: resolveAtlasSkyPalette('nord'),
        baseRgb: [0.18, 0.204, 0.251],
        warmRgb: [0.824, 0.773, 0.675],
        timeSec: 2.0,
        reducedMotion: false,
        bhPull: 0,
        bhDanger: 0,
        drawList: plan.drawList,
        dustInstances: plan.dustInstances,
      },
      1,
    )

    // 9. Black Hole drag-out escape-to-restore: elliptical escape boundary encloses archived orbits,
    // reawakens vivid partner color, renders restore capsule, and launches radial escape flight on release
    const bhCam = {
      target: [...u.blackHoleSystem.pos] as [number, number, number],
      yaw: 0.40,
      pitch: 0.52,
      dist: 36,
    }
    const bhCamBasis = computeCameraBasis(bhCam)
    const bhScreenPos = {
      visible: true,
      onScreen: true,
      x: W * 0.5,
      y: H * 0.5,
      ndcX: 0,
      ndcY: 0,
      vz: 36,
      pxPerUnit: 23.5,
    }
    const insideBhEscape = resolvePlanetDragPullState({
      dragX: W * 0.5 + 320,
      dragY: H * 0.5,
      activeSystemId: ATLAS_BLACKHOLE_ID,
      viewportW: W,
      viewportH: H,
      bhScreenPos,
      bhPxR: 260,
      isArchived: true,
    })
    expect(insideBhEscape.escapeRx).not.toBeNull()
    expect(insideBhEscape.escapeRy).not.toBeNull()
    expect(insideBhEscape.escapeRx!).toBeGreaterThan(insideBhEscape.escapeRy!)
    expect(insideBhEscape.pullState).toBe('none')

    const outsideBhEscape = resolvePlanetDragPullState({
      dragX: W * 0.5 + insideBhEscape.escapeRx! + 36,
      dragY: H * 0.5 - 40,
      activeSystemId: ATLAS_BLACKHOLE_ID,
      viewportW: W,
      viewportH: H,
      bhScreenPos,
      bhPxR: 260,
      isArchived: true,
    })
    expect(outsideBhEscape.pullState).toBe('escape')
    expect(outsideBhEscape.pullProgress).toBe(0)

    // Non-archived planets never trigger escape even far from center
    const nonArchivedFar = resolvePlanetDragPullState({
      dragX: 20,
      dragY: 20,
      activeSystemId: alphaSys.id,
      viewportW: W,
      viewportH: H,
      isArchived: false,
    })
    expect(nonArchivedFar.pullState).toBe('none')
    expect(nonArchivedFar.escapeRx).toBeNull()

    const escapePlan = buildAtlasSceneFramePlanFull({
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      camBasis: bhCamBasis,
      viewportW: W,
      viewportH: H,
      tier: 'system',
      activeSystemId: ATLAS_BLACKHOLE_ID,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 48,
      timeSec: 2.0,
      moonClock: 0,
      warmRgb: [0.824, 0.773, 0.675],
      draggingPlanet: {
        id: 's-arch-drag',
        isArchived: true,
        screenX: W * 0.5 + 480,
        screenY: H * 0.5 - 120,
        pullState: 'escape',
      },
    })
    expect(escapePlan.draggedPlanetAnchor?.pullState).toBe('escape')
    expect(escapePlan.draggedPlanetAnchor?.escapeTargetName).toBe('Alpha')
    expect(escapePlan.draggedPlanetAnchor?.escapeRx).toBeGreaterThan(300)
    // Archived planet dragged past escape boundary reawakens to vivid partner color without inward tidal stretch
    const escapedBody = escapePlan.drawList.find(
      item => item.kind === 'body' && item.mode === 1 && item.vz === 0.01,
    )
    expect(escapedBody).toBeDefined()
    if (escapedBody?.kind === 'body') {
      expect(escapedBody.surfaceSeed).toBe(atlasSurfaceSeed('s-arch-drag'))
      expect(escapedBody.col).toEqual(cssColorToRgb01('#88C0D0'))
      expect(escapedBody.stretch).toBeUndefined()
    }
    // No corner portal spawns inside Black Hole star system
    expect(escapePlan.drawList.some(item => item.kind === 'blackhole' && item.opacity !== undefined)).toBe(false)

    // HUD 2D draws elliptical escape boundary and restore capsule label
    const fillTexts: string[] = []
    const ellipseCalls: number[] = []
    const escapeHudCtx = {
      ...mockHudCtx,
      ellipse: (_x: number, _y: number, rx: number) => {
        ellipseCalls.push(rx)
      },
      strokeText: vi.fn(),
      fillText: (text: string) => {
        fillTexts.push(text)
      },
    } as unknown as CanvasRenderingContext2D
    renderAtlasHud2D({
      ctx: escapeHudCtx,
      dpr: 1,
      viewportW: W,
      viewportH: H,
      plan: escapePlan,
      universe: u,
      lens: 'partner',
      bodyPosCache: bm,
      cam: bhCam,
      camBasis: bhCamBasis,
      tier: 'system',
      activeSystemId: ATLAS_BLACKHOLE_ID,
      activePlanetId: null,
      hovered: null,
      draggingPlanet: {
        id: 's-arch-drag',
        isArchived: true,
        screenX: W * 0.5 + 480,
        screenY: H * 0.5 - 120,
        pullState: 'escape',
      },
      searchQuery: '',
      morphFlash: 0,
      timeSec: 2.0,
      warmRgb: [0.824, 0.773, 0.675],
      skipOrbitRings: true,
      labels: {
        archivedSub: c => `${c}`,
        sessionSub: c => `${c}`,
        systemCenterArchived: n => n,
        systemCenterSessions: n => n,
        kuiperBeltTag: c => `${c}`,
        clusterName: c => ({ name: `${c}`, detail: '' }),
        releaseDelete: 'Release to delete',
        escapeHint: 'Drag past ring to restore',
        releaseRestore: sys => `Release to restore to "${sys}"`,
        releaseRestoreFallback: 'Release to restore',
      },
    })
    expect(ellipseCalls.length).toBeGreaterThanOrEqual(3)
    expect(fillTexts).toContain('Release to restore to "Alpha"')

    // Radial escape launch accelerates outward and finishes cleanly at ATLAS_PLANET_ESCAPE_DUR
    let escapeSnap: AtlasPlanetSnapBackState | null = {
      id: 's-arch-drag',
      isArchived: true,
      mode: 'escape',
      x: W * 0.5 + 480,
      y: H * 0.5 - 120,
      vx: 500,
      vy: -125,
      sinkX: W * 0.5,
      sinkY: H * 0.5,
      elapsed: 0,
    }
    const startX = escapeSnap.x
    for (let i = 0; i < 6 && escapeSnap; i += 1) {
      escapeSnap = stepPlanetSnapBack({
        snap: escapeSnap,
        dt: 0.016,
        targetX: W * 0.5,
        targetY: H * 0.5,
        reducedMotion: false,
      })
    }
    expect(escapeSnap).not.toBeNull()
    expect(escapeSnap!.x).toBeGreaterThan(startX + 45)
    for (let i = 0; i < 20 && escapeSnap; i += 1) {
      escapeSnap = stepPlanetSnapBack({
        snap: escapeSnap,
        dt: 0.016,
        targetX: W * 0.5,
        targetY: H * 0.5,
        reducedMotion: false,
      })
    }
    expect(escapeSnap).toBeNull()
  })

  it('renders true-volume dynamic physical stars when magnified while keeping distant galaxy stars clean (Step 5D-V2 Round 3)', () => {
    const W = 1280
    const H = 720
    expect(ATLAS_STAR_BODY_WORLD_R).toBeGreaterThan(1.0)
    expect(ATLAS_STAR_BODY_WORLD_R).toBeLessThan(2.5)
    expect(ATLAS_STAR_BODY_LOCAL_R).toBeCloseTo(
      ATLAS_STAR_BODY_WORLD_R / ATLAS_STAR_QUAD_WORLD_R,
      5,
    )

    // 1. Distant stars and Galaxy overview keep volBlend === 0 (zero noisy miniatures)
    const distant = computeStarFrameParams({
      pr: { visible: true, onScreen: true, x: 400, y: 300, ndcX: -0.3, ndcY: 0.1, vz: 240, pxPerUnit: 3.5 },
      distCam: 240,
      isFocusedSys: false,
      isDistant: true,
      count: 6,
      viewportW: W,
      viewportH: H,
    })
    expect(distant.volBlend).toBe(0)
    expect(distant.pxR).toBeGreaterThanOrEqual(9)
    expect(distant.pxR).toBeLessThanOrEqual(18)

    const galaxyStar = computeStarFrameParams({
      pr: { visible: true, onScreen: true, x: 640, y: 360, ndcX: 0, ndcY: 0, vz: 380, pxPerUnit: 2.2 },
      distCam: 380,
      isFocusedSys: false,
      isDistant: false,
      count: 10,
      viewportW: W,
      viewportH: H,
    })
    expect(galaxyStar.volBlend).toBe(0)
    expect(galaxyStar.pxR).toBeGreaterThanOrEqual(18)
    expect(galaxyStar.pxR).toBeLessThanOrEqual(64)

    // 2. Focused System view smoothly expands into a true-volume 3D star and scales continuously past the old 136px cap
    const sysView = computeStarFrameParams({
      pr: { visible: true, onScreen: true, x: 640, y: 360, ndcX: 0, ndcY: 0, vz: 44, pxPerUnit: 19.27 },
      distCam: 44,
      isFocusedSys: true,
      isDistant: false,
      count: 8,
      viewportW: W,
      viewportH: H,
    })
    expect(sysView.volBlend).toBe(1)
    expect(sysView.bodyR).toBeCloseTo(ATLAS_STAR_BODY_LOCAL_R, 5)
    expect(sysView.pxR).toBeGreaterThan(70)

    const closeZoom = computeStarFrameParams({
      pr: { visible: true, onScreen: true, x: 640, y: 360, ndcX: 0, ndcY: 0, vz: 14, pxPerUnit: 60.5 },
      distCam: 14,
      isFocusedSys: true,
      isDistant: false,
      count: 8,
      viewportW: W,
      viewportH: H,
    })
    expect(closeZoom.pxR).toBeGreaterThan(200)
    expect(closeZoom.detailLod).toBeGreaterThan(0.8)

    const ultraClose = computeStarFrameParams({
      pr: { visible: true, onScreen: true, x: 640, y: 360, ndcX: 0, ndcY: 0, vz: 6, pxPerUnit: 141.3 },
      distCam: 6,
      isFocusedSys: true,
      isDistant: false,
      count: 8,
      viewportW: W,
      viewportH: H,
    })
    expect(ultraClose.bodyR).toBeGreaterThan(ATLAS_STAR_BODY_LOCAL_R)
    expect(ultraClose.bodyR).toBeLessThanOrEqual(0.56)

    // Off-edge magnified star stays visible while its corona/sphere overlaps viewport (important for Planet view)
    const edgeStar = computeStarFrameParams({
      pr: { visible: true, onScreen: false, x: -120, y: 360, ndcX: -1.18, ndcY: 0, vz: 14, pxPerUnit: 60.5 },
      distCam: 14,
      isFocusedSys: true,
      isDistant: false,
      count: 8,
      viewportW: W,
      viewportH: H,
    })
    expect(edgeStar.onScreen).toBe(true)

    // 3. Scene frame plan attaches deterministic starParams, preserves galaxy volBlend = 0, and enables Lounge 3D binary star
    const universe = buildAtlasUniverseModel({
      sessions: [
        { id: 's-alpha', title: 'Alpha Session', updatedAt: new Date().toISOString(), agentId: 'alpha' },
        { id: 's-beta', title: 'Beta Session', updatedAt: new Date().toISOString(), agentId: 'beta' },
      ],
      characters: [
        { agentId: 'alpha', displayName: 'Alpha', accentColor: '#88C0D0', presence: 'awake' },
        { agentId: 'beta', displayName: 'Beta', accentColor: '#E0C08A', presence: 'awake' },
      ],
      groupChatSnapshot: {
        groups: [{ id: 'g-lounge', name: 'Lounge', members: ['alpha', 'beta'], updatedAt: new Date().toISOString() }],
      },
      labels: {
        defaultPartnerName: 'Assistant',
        loungeSystemName: 'Lounge',
        loungeSystemDesc: 'Lounge',
        unassignedWorkspaceName: 'Daily',
        unassignedWorkspaceDesc: 'Daily',
        blackHoleSystemName: 'Black Hole',
        blackHoleSystemDesc: 'Archive',
        untitledSession: 'Untitled',
        workspaceDescFallback: 'Workspace',
        partnerDescFallback: 'Partner',
      },
    })
    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyPosCache, true)

    const galaxyCam = computeGalaxyCam(W)
    const galaxyPlan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis: computeCameraBasis(galaxyCam),
      viewportW: W,
      viewportH: H,
      tier: 'galaxy',
      activeSystemId: null,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 50,
      timeSec: 4.0,
      moonClock: 4.0,
      warmRgb: [0.824, 0.773, 0.675],
    })
    const galaxyStars = galaxyPlan.drawList.filter(d => d.kind === 'body' && d.mode === 0)
    expect(galaxyStars.length).toBeGreaterThanOrEqual(3)
    for (const st of galaxyStars) {
      expect(st.kind === 'body' && st.starParams?.[0]).toBe(0)
    }

    const alphaSys = universe.partnerSystems.find(s => s.id === 'alpha')!
    const loungeSys = universe.partnerSystems.find(s => s.id === ATLAS_LOUNGE_SYSTEM_ID)!
    const alphaCam = { target: [...alphaSys.pos] as [number, number, number], yaw: 0.4, pitch: 0.36, dist: 16 }
    const alphaPlan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis: computeCameraBasis(alphaCam),
      viewportW: W,
      viewportH: H,
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 50,
      timeSec: 4.0,
      moonClock: 4.0,
      warmRgb: [0.824, 0.773, 0.675],
    })
    const focusedAlphaBody = alphaPlan.drawList.find(
      d => d.kind === 'body' && d.mode === 0 && (d.starParams?.[0] ?? 0) > 0.9,
    )
    expect(focusedAlphaBody).toBeDefined()
    expect(focusedAlphaBody?.kind === 'body' && focusedAlphaBody.pxR).toBeGreaterThan(180)
    const focusedAlphaHit = alphaPlan.hitTargets.find(t => t.kind === 'system' && t.id === alphaSys.id)
    expect(focusedAlphaHit?.r).toBeGreaterThan(50)

    const loungeCam = { target: [...loungeSys.pos] as [number, number, number], yaw: 0.4, pitch: 0.34, dist: 24 }
    const loungePlan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis: computeCameraBasis(loungeCam),
      viewportW: W,
      viewportH: H,
      tier: 'system',
      activeSystemId: loungeSys.id,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 50,
      timeSec: 4.0,
      moonClock: 4.0,
      warmRgb: [0.824, 0.773, 0.675],
    })
    const loungeStarBody = loungePlan.drawList.find(
      d => d.kind === 'body' && d.mode === 0 && d.flags === 1.5,
    )
    expect(loungeStarBody).toBeDefined()
    expect(loungeStarBody?.kind === 'body' && loungeStarBody.starParams?.[0]).toBe(1)
    expect(
      focusedAlphaBody?.kind === 'body' &&
        loungeStarBody?.kind === 'body' &&
        focusedAlphaBody.starParams?.[2] !== loungeStarBody.starParams?.[2],
    ).toBe(true)

    // 4. WebGL2 binds uCamRight/uCamUp/uCamFwd and uStarParams on bodyProg; 2D fallback & HUD label offset stay clear of sphere
    const boundUniforms = new Set<string>()
    const uniformLocMap = new Map<object, string>()
    const mockGl: Record<string, unknown> = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      STREAM_DRAW: 0x88e0,
      DYNAMIC_DRAW: 0x88e8,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      BLEND: 0x0be2,
      DEPTH_TEST: 0x0b71,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      deleteProgram: () => {},
      getUniformLocation: (_prog: unknown, name: string) => {
        const loc = { name }
        uniformLocMap.set(loc, name)
        return loc
      },
      getAttribLocation: () => 0,
      // No framebuffer support: direct sky, disk and body still share a 2D field.
      createTexture: () => ({}),
      activeTexture: () => {},
      bindTexture: () => {},
      texImage2D: () => {},
      texParameteri: () => {},
      deleteTexture: () => {},
      createBuffer: () => ({}),
      deleteBuffer: () => {},
      bindBuffer: () => {},
      bufferData: () => {},
      bufferSubData: () => {},
      createVertexArray: () => ({}),
      deleteVertexArray: () => {},
      bindVertexArray: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      vertexAttribDivisor: () => {},
      viewport: () => {},
      disable: () => {},
      enable: () => {},
      blendFunc: () => {},
      useProgram: () => {},
      uniform1i: (loc: object | null) => {
        if (loc && uniformLocMap.has(loc)) boundUniforms.add(uniformLocMap.get(loc)!)
      },
      uniform1f: (loc: object | null) => {
        if (loc && uniformLocMap.has(loc)) boundUniforms.add(uniformLocMap.get(loc)!)
      },
      uniform2f: (loc: object | null) => {
        if (loc && uniformLocMap.has(loc)) boundUniforms.add(uniformLocMap.get(loc)!)
      },
      uniform3fv: (loc: object | null) => {
        if (loc && uniformLocMap.has(loc)) boundUniforms.add(uniformLocMap.get(loc)!)
      },
      uniform4f: (loc: object | null) => {
        if (loc && uniformLocMap.has(loc)) boundUniforms.add(uniformLocMap.get(loc)!)
      },
      drawArrays: () => {},
      drawArraysInstanced: () => {},
    }
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? mockGl : null),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLCanvasElement
    const renderer = createAtlasCosmosRenderer(mockCanvas)
    expect(renderer.isWebGLReady()).toBe(true)
    const rendered = renderer.render({
      pixelWidth: W,
      pixelHeight: H,
      cssWidth: W,
      cssHeight: H,
      camBasis: computeCameraBasis(alphaCam),
      skyPalette: resolveAtlasSkyPalette('nord'),
      baseRgb: [0.18, 0.204, 0.251],
      warmRgb: [0.824, 0.773, 0.675],
      timeSec: 4.0,
      reducedMotion: false,
      bhPull: 0,
      bhDanger: 0,
      drawList: alphaPlan.drawList,
      dustInstances: alphaPlan.dustInstances,
    })
    expect(rendered).toBe(true)
    expect(boundUniforms.has('uField')).toBe(true)
    expect(boundUniforms.has('uStarParams')).toBe(true)
    expect(boundUniforms.has('uCamRight')).toBe(true)
    expect(boundUniforms.has('uCamUp')).toBe(true)
    expect(boundUniforms.has('uCamFwd')).toBe(true)
    renderer.dispose()

    // 2D fallback draws volumetric star gradients cleanly
    const radGrads: number[] = []
    const mock2d = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      createRadialGradient: (_x0: number, _y0: number, _r0: number, _x1: number, _y1: number, r1: number) => {
        radGrads.push(r1)
        return { addColorStop: vi.fn() }
      },
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D
    renderAtlasFallback2D(mock2d, {
      pixelWidth: W,
      pixelHeight: H,
      cssWidth: W,
      cssHeight: H,
      camBasis: computeCameraBasis(alphaCam),
      skyPalette: resolveAtlasSkyPalette('nord'),
      baseRgb: [0.18, 0.204, 0.251],
      warmRgb: [0.824, 0.773, 0.675],
      timeSec: 4.0,
      reducedMotion: false,
      bhPull: 0,
      bhDanger: 0,
      drawList: alphaPlan.drawList,
      dustInstances: [],
    })
    expect(radGrads.length).toBeGreaterThanOrEqual(2)

    // HUD system center label clears the magnified star sphere rather than staying hardcoded at y+34
    const labelCalls: Array<{ text: string; y: number }> = []
    const mockHudCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      setLineDash: vi.fn(),
      measureText: (t: string) => ({ width: t.length * 7 }),
      strokeText: vi.fn(),
      fillText: (text: string, _x: number, y: number) => {
        labelCalls.push({ text, y })
      },
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D
    renderAtlasHud2D({
      ctx: mockHudCtx,
      dpr: 1,
      viewportW: W,
      viewportH: H,
      plan: alphaPlan,
      universe,
      lens: 'partner',
      bodyPosCache,
      cam: alphaCam,
      camBasis: computeCameraBasis(alphaCam),
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      hovered: null,
      draggingPlanet: null,
      searchQuery: '',
      morphFlash: 0,
      timeSec: 4.0,
      warmRgb: [0.824, 0.773, 0.675],
      skipOrbitRings: true,
      labels: {
        archivedSub: c => `${c}`,
        sessionSub: c => `${c}`,
        systemCenterArchived: n => n,
        systemCenterSessions: (n, c) => `${n} · ${c}`,
        kuiperBeltTag: c => `${c}`,
        clusterName: c => ({ name: `${c}`, detail: '' }),
        releaseDelete: 'Delete',
      },
    })
    const sysCenterLabel = labelCalls.find(l => l.text === 'Alpha · 1')
    expect(sysCenterLabel).toBeDefined()
    // Star center is at H/2 = 360; at dist=16 the photosphere radius is ~70px, so label sits well below 360+70
    expect(sysCenterLabel!.y).toBeGreaterThan(H * 0.5 + 75)

    // 5. Classic starStyle restores exact pre-Round-3 glow/spike framing (volBlend = 0, 136px cap, yOff = 34)
    const classicClose = computeStarFrameParams({
      pr: { visible: true, onScreen: true, x: 640, y: 360, ndcX: 0, ndcY: 0, vz: 14, pxPerUnit: 60.5 },
      distCam: 14,
      isFocusedSys: true,
      isDistant: false,
      count: 8,
      viewportW: W,
      viewportH: H,
      starStyle: 'classic',
    })
    expect(classicClose.volBlend).toBe(0)
    expect(classicClose.pxR).toBe(136)

    const classicPlan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis: computeCameraBasis(alphaCam),
      viewportW: W,
      viewportH: H,
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 50,
      starStyle: 'classic',
      timeSec: 4.0,
      moonClock: 4.0,
      warmRgb: [0.824, 0.773, 0.675],
    })
    const classicAlphaBody = classicPlan.drawList.find(d => d.kind === 'body' && d.mode === 0 && d.pxR > 40)
    expect(classicAlphaBody?.kind === 'body' && classicAlphaBody.starParams?.[0]).toBe(0)
    expect(classicAlphaBody?.kind === 'body' && classicAlphaBody.pxR).toBeLessThanOrEqual(136)

    const classicLabelCalls: Array<{ text: string; y: number }> = []
    renderAtlasHud2D({
      ctx: {
        ...mockHudCtx,
        strokeText: vi.fn(),
        fillText: (text: string, _x: number, y: number) => {
          classicLabelCalls.push({ text, y })
        },
      } as unknown as CanvasRenderingContext2D,
      dpr: 1,
      viewportW: W,
      viewportH: H,
      plan: classicPlan,
      universe,
      lens: 'partner',
      bodyPosCache,
      cam: alphaCam,
      camBasis: computeCameraBasis(alphaCam),
      tier: 'system',
      activeSystemId: alphaSys.id,
      activePlanetId: null,
      hovered: null,
      draggingPlanet: null,
      searchQuery: '',
      morphFlash: 0,
      timeSec: 4.0,
      warmRgb: [0.824, 0.773, 0.675],
      skipOrbitRings: true,
      starStyle: 'classic',
      labels: {
        archivedSub: c => `${c}`,
        sessionSub: c => `${c}`,
        systemCenterArchived: n => n,
        systemCenterSessions: (n, c) => `${n} · ${c}`,
        kuiperBeltTag: c => `${c}`,
        clusterName: c => ({ name: `${c}`, detail: '' }),
        releaseDelete: 'Delete',
      },
    })
    const classicCenterLabel = classicLabelCalls.find(l => l.text === 'Alpha · 1')
    expect(classicCenterLabel).toBeDefined()
    expect(classicCenterLabel!.y).toBeCloseTo(H * 0.5 + 34, 0)

    // 6. starStyle persists across reload & defaults gracefully for legacy v1 preferences
    const memMap = new Map<string, string>()
    const memStore = {
      getItem: (k: string) => memMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memMap.set(k, v)
      },
    }
    expect(loadAtlasPreferences(memStore).starStyle).toBe('volumetric')
    saveAtlasPreferences(
      {
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'classic',
        windows: [],
        focusedSessionId: null,
        zCounter: 20,
        isTiled: false,
        preTileSnapshot: null,
      },
      memStore,
    )
    expect(loadAtlasPreferences(memStore).starStyle).toBe('classic')

    // 7. Bottom-left icon-only toggle mounts cleanly with zero visible text and flips pressed state
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root: Root = createRoot(host)
    try {
      act(() => {
        root.render(
          createElement(ApsisStarAtlas3D, {
            sessions: [
              { id: 's-alpha', title: 'Alpha Session', updatedAt: new Date().toISOString(), agentId: 'alpha' },
            ],
            characters: [{ agentId: 'alpha', displayName: 'Alpha', accentColor: '#88C0D0', presence: 'awake' }],
          }),
        )
      })
      const switcher = host.querySelector('[data-atlas-star-style-switch="true"]')
      expect(switcher).not.toBeNull()
      expect(switcher!.textContent?.trim()).toBe('')
      const volBtn = switcher!.querySelector('[data-atlas-star-style="volumetric"]') as HTMLButtonElement | null
      const classicBtn = switcher!.querySelector('[data-atlas-star-style="classic"]') as HTMLButtonElement | null
      expect(volBtn).not.toBeNull()
      expect(classicBtn).not.toBeNull()
      expect(volBtn!.getAttribute('aria-pressed')).toBe('true')
      expect(classicBtn!.getAttribute('aria-pressed')).toBe('false')

      act(() => {
        classicBtn!.click()
      })
      expect(volBtn!.getAttribute('aria-pressed')).toBe('false')
      expect(classicBtn!.getAttribute('aria-pressed')).toBe('true')
    } finally {
      act(() => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('Step 5D-V2 Round 4: multi-tab floating window engine supports default new-tab opening, reorder, detach, merge, FLIP & v1->v2 persistence', () => {
    // 1. Opening sessions sequentially opens new tabs inside the active visible floating window by default
    let state = createInitialWindowsLayout()
    state = openOrFocusAtlasWindow(state, 's-1', TEST_VIEWPORT, { alignRight: true }).state
    expect(state.windows).toHaveLength(1)
    const firstWinId = getAtlasWindowId(state.windows[0]!)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-1'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-1')

    // Opening s-2 and s-3 appends tabs to the SAME window instead of spawning duplicate windows
    state = openOrFocusAtlasWindow(state, 's-2', TEST_VIEWPORT, { alignRight: true }).state
    state = openOrFocusAtlasWindow(state, 's-3', TEST_VIEWPORT, { alignRight: true }).state
    expect(state.windows).toHaveLength(1)
    expect(getAtlasWindowId(state.windows[0]!)).toBe(firstWinId)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-1', 's-2', 's-3'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-3')
    expect(state.focusedSessionId).toBe('s-3')

    // FLIP target geometry for a brand-new session resolves onto the active host window (where its new tab will land)
    const flipForNew = resolveTargetAtlasWindowGeometry(state, 's-new', TEST_VIEWPORT, {
      alignRight: true,
    })
    expect(flipForNew).toEqual({
      x: state.windows[0]!.x,
      y: state.windows[0]!.y,
      w: state.windows[0]!.w,
      h: state.windows[0]!.h,
    })

    // Re-opening an existing background tab focuses and activates it without duplicating
    state = openOrFocusAtlasWindow(state, 's-1', TEST_VIEWPORT).state
    expect(state.windows).toHaveLength(1)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-1', 's-2', 's-3'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-1')

    // 2. Reordering tabs within the same window preserves active tab
    state = reorderAtlasWindowTab(state, firstWinId, 's-3', 0)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-3', 's-1', 's-2'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-1')

    // 3. Detaching a tab spawns an independent floating window at target coordinates while keeping remaining tabs intact
    const detached = detachAtlasWindowTab(state, firstWinId, 's-2', { x: 220, y: 140 }, TEST_VIEWPORT)
    expect(detached.newWindowId).not.toBeNull()
    expect(detached.autoMinimizedId).toBeNull()
    state = detached.state
    expect(state.windows).toHaveLength(2)
    const srcWin = state.windows.find(w => getAtlasWindowId(w) === firstWinId)!
    const newWin = state.windows.find(w => getAtlasWindowId(w) === detached.newWindowId)!
    expect(getAtlasWindowTabs(srcWin)).toEqual(['s-3', 's-1'])
    expect(getAtlasWindowTabs(newWin)).toEqual(['s-2'])
    expect(newWin.x).toBe(220)
    expect(newWin.y).toBe(140)
    expect(newWin.y + newWin.h).toBeLessThanOrEqual(TEST_VIEWPORT.height - 54)
    expect(state.focusedWindowId).toBe(detached.newWindowId)
    expect(state.focusedSessionId).toBe('s-2')

    // Detaching a 1-tab window is a safe no-op (single tab moves the window instead)
    const noopDetach = detachAtlasWindowTab(
      state,
      detached.newWindowId!,
      's-2',
      { x: 300, y: 200 },
      TEST_VIEWPORT,
    )
    expect(noopDetach.newWindowId).toBeNull()
    expect(noopDetach.state).toBe(state)

    // 4. Tile <-> Restore handles multi-tab windows accurately by stable container ID
    const tiled = toggleTileAtlasWindows(state, TEST_VIEWPORT)
    expect(tiled.action).toBe('tiled')
    const restoredTile = toggleTileAtlasWindows(tiled.state, TEST_VIEWPORT)
    expect(restoredTile.action).toBe('restored')
    const restoredNew = restoredTile.state.windows.find(
      w => getAtlasWindowId(w) === detached.newWindowId,
    )!
    expect(restoredNew.x).toBe(220)
    expect(restoredNew.y).toBe(140)

    // 5. Merging a tab from multi-tab source into another window (and merging a 1-tab window removes the empty source)
    state = mergeAtlasWindowTab(restoredTile.state, firstWinId, 's-3', detached.newWindowId!, 0)
    expect(state.windows).toHaveLength(2)
    expect(getAtlasWindowTabs(state.windows.find(w => getAtlasWindowId(w) === firstWinId)!)).toEqual([
      's-1',
    ])
    expect(
      getAtlasWindowTabs(state.windows.find(w => getAtlasWindowId(w) === detached.newWindowId)!),
    ).toEqual(['s-3', 's-2'])
    expect(state.focusedSessionId).toBe('s-3')

    // Merge the last remaining tab of firstWinId into detached.newWindowId -> firstWinId closes cleanly
    state = mergeAtlasWindowTab(state, firstWinId, 's-1', detached.newWindowId!)
    expect(state.windows).toHaveLength(1)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-3', 's-2', 's-1'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-1')

    // 5b. Whole-window multi-tab merge combines ALL tabs from a multi-tab window into another multi-tab window in order
    let twoMulti = openOrFocusAtlasWindow(createInitialWindowsLayout(), 'm-1', TEST_VIEWPORT).state
    twoMulti = openOrFocusAtlasWindow(twoMulti, 'm-2', TEST_VIEWPORT).state
    twoMulti = openOrFocusAtlasWindow(twoMulti, 'm-3', TEST_VIEWPORT, { openInNewWindow: true }).state
    twoMulti = openOrFocusAtlasWindow(twoMulti, 'm-4', TEST_VIEWPORT).state
    expect(twoMulti.windows).toHaveLength(2)
    const winAId = getAtlasWindowId(twoMulti.windows[0]!)
    const winBId = getAtlasWindowId(twoMulti.windows[1]!)
    const mergedAll = mergeAtlasWindowAllTabs(twoMulti, winBId, winAId, 1)
    expect(mergedAll.windows).toHaveLength(1)
    expect(getAtlasWindowTabs(mergedAll.windows[0]!)).toEqual(['m-1', 'm-3', 'm-4', 'm-2'])
    expect(getAtlasWindowActiveSessionId(mergedAll.windows[0]!)).toBe('m-4')
    expect(mergedAll.focusedWindowId).toBe(winAId)
    expect(mergedAll.focusedSessionId).toBe('m-4')

    // 6. Closing active tab activates neighbor; archiving/deleting via closeAtlasSessionTab only closes that tab
    state = activateAtlasWindowTab(state, detached.newWindowId!, 's-2')
    state = closeAtlasSessionTab(state, 's-2')
    expect(state.windows).toHaveLength(1)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-3', 's-1'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-1')

    // Prune drops only missing session tabs and keeps surviving tabs
    state = pruneClosedOrMissingWindows(state, new Set(['s-3']))
    expect(state.windows).toHaveLength(1)
    expect(getAtlasWindowTabs(state.windows[0]!)).toEqual(['s-3'])
    expect(getAtlasWindowActiveSessionId(state.windows[0]!)).toBe('s-3')

    // Closing the final tab closes the window completely
    state = closeAtlasWindowTab(state, detached.newWindowId!, 's-3')
    expect(state.windows).toHaveLength(0)
    expect(state.focusedSessionId).toBeNull()

    // 7. Persistence backward compatibility: legacy v1 single-session payload loads cleanly & v2 multi-tab round-trips
    const mapStore = new Map<string, string>()
    const memStorage = {
      getItem: (k: string) => mapStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mapStore.set(k, v)
      },
      removeItem: (k: string) => {
        mapStore.delete(k)
      },
    }
    // Seed legacy v1 record without `id`, `tabs`, or `activeSessionId`
    mapStore.set(
      ATLAS_TAB_WINDOWS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        windows: [
          { sessionId: 'legacy-a', x: 120, y: 90, w: 420, h: 500, z: 22, minimized: false },
          { sessionId: 'legacy-b', x: 560, y: 90, w: 420, h: 500, z: 23, minimized: true },
        ],
        focusedSessionId: 'legacy-a',
        zCounter: 24,
        isTiled: false,
        preTileSnapshot: null,
      }),
    )
    const migrated = loadAtlasPreferences(memStorage)
    expect(migrated.windows).toHaveLength(2)
    expect(getAtlasWindowTabs(migrated.windows[0]!)).toEqual(['legacy-a'])
    expect(getAtlasWindowActiveSessionId(migrated.windows[0]!)).toBe('legacy-a')
    expect(getAtlasWindowTabs(migrated.windows[1]!)).toEqual(['legacy-b'])

    // Round-trip v2 multi-tab payload
    let multi = openOrFocusAtlasWindow(createInitialWindowsLayout(), 'tab-a', TEST_VIEWPORT).state
    multi = openOrFocusAtlasWindow(multi, 'tab-b', TEST_VIEWPORT).state
    saveAtlasPreferences(
      {
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'volumetric',
        windows: multi.windows,
        focusedWindowId: multi.focusedWindowId,
        focusedSessionId: multi.focusedSessionId,
        zCounter: multi.zCounter,
        isTiled: false,
        preTileSnapshot: null,
      },
      memStorage,
    )
    const reloaded = loadAtlasPreferences(memStorage)
    expect(reloaded.windows).toHaveLength(1)
    expect(getAtlasWindowTabs(reloaded.windows[0]!)).toEqual(['tab-a', 'tab-b'])
    expect(getAtlasWindowActiveSessionId(reloaded.windows[0]!)).toBe('tab-b')
    expect(reloaded.focusedWindowId).toBe(getAtlasWindowId(reloaded.windows[0]!))
  })

  it('Step 5D-V2 Round 4: browser-style multi-tab floating windows support tab switching, draft preservation, wheel scroll, detach, merge, dock & window manager sync', async () => {
    const retainedIds: string[] = []
    const releasedIds: string[] = []
    const mockCtx = {
      get: (name: string) => {
        if (name === 'sessions') {
          return {
            retain: (sid: string) => {
              retainedIds.push(sid)
              return {
                sessionId: sid,
                binding: {
                  sessionId: sid,
                  session: {
                    getSnapshot: () => ({ running: false, loadingOlder: false }),
                    subscribe: () => () => {},
                    prompt: vi.fn().mockResolvedValue({ ok: true }),
                    cancel: vi.fn(),
                  },
                  eventSource: {
                    getSnapshot: () => ({ entries: [], hasMore: false }),
                    subscribe: () => () => {},
                  },
                },
                release: () => {
                  releasedIds.push(sid)
                },
              }
            },
          }
        }
        return undefined
      },
    }

    const sessions = [
      makeSession('s-tab-1', { title: 'Orbit Alpha' }),
      makeSession('s-tab-2', { title: 'Orbit Beta' }),
      makeSession('s-tab-3', { title: 'Orbit Gamma' }),
      makeSession('s-tab-4', { title: 'Orbit Delta' }),
    ]
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]

    const renderAtlas = async (nav?: AtlasNavigationCommand) => {
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            ctx: mockCtx,
            sessions,
            characters,
            navigationCommand: nav,
            t: createShellTranslator('zh'),
          }),
        )
      })
    }

    // 1. Open s-tab-1, then open s-tab-2 -> both share 1 floating window with 2 tabs; only active tab retains live session
    await renderAtlas({ seq: 1, kind: 'fly-planet', targetId: 's-tab-1', openWindow: true })
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(1)
    expect(dom!.container.querySelectorAll('[data-atlas-tab]').length).toBe(1)

    await renderAtlas({ seq: 2, kind: 'fly-planet', targetId: 's-tab-2', openWindow: true })
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(1)
    expect(dom!.container.querySelectorAll('[data-atlas-tab]').length).toBe(2)
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-tab-2"]')).not.toBeNull()
    // Switching active tab released inactive s-tab-1's heavy session binding while mounting s-tab-2
    expect(releasedIds).toContain('s-tab-1')
    expect(retainedIds).toContain('s-tab-2')

    // 2. Click Tab 1 -> switches back cleanly to s-tab-1!
    const tab1El = dom!.container.querySelector('[data-atlas-tab="s-tab-1"]')!
    await act(async () => {
      tab1El.dispatchEvent(
        Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0,
          pointerId: 11,
          clientX: 100,
          clientY: 80,
        }),
      )
      ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
        Object.assign(createFakeEvent('pointerup', { bubbles: true, cancelable: true }), {
          pointerId: 11,
          clientX: 100,
          clientY: 80,
        }),
      )
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-tab-1"]')).not.toBeNull()

    // 3. Overflowing tab strip supports vertical wheel -> smooth horizontal scroll
    const tabStrip = dom!.container.querySelector('[data-atlas-tab-strip="true"]') as unknown as {
      scrollWidth: number
      clientWidth: number
      scrollLeft: number
      dispatchEvent: (ev: FakeEvent) => boolean
    } | null
    expect(tabStrip).not.toBeNull()
    tabStrip!.scrollWidth = 620
    tabStrip!.clientWidth = 240
    tabStrip!.scrollLeft = 0
    const wheelEv = Object.assign(createFakeEvent('wheel', { bubbles: true, cancelable: true }), {
      deltaY: 96,
      deltaX: 0,
      deltaMode: 0,
    })
    tabStrip!.dispatchEvent(wheelEv)
    expect(wheelEv.defaultPrevented).toBe(true)
    expect(tabStrip!.scrollLeft).toBe(96)

    // 4. Drag Tab 2 past header tear-out threshold -> IMMEDIATELY spawns a real floating window mid-drag & moves with pointer!
    const tab2El = dom!.container.querySelector('[data-atlas-tab="s-tab-2"]')!
    await act(async () => {
      tab2El.dispatchEvent(
        Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0,
          pointerId: 21,
          clientX: 260,
          clientY: 84,
        }),
      )
    })
    // Crossing threshold spawns the real second floating window right away (before pointerup!)
    await act(async () => {
      ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
        Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
          pointerId: 21,
          clientX: 420,
          clientY: 220,
        }),
      )
    })
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(2)
    expect(dom!.container.querySelector('[data-atlas-tab-drag-ghost]')).toBeNull()

    // Continuing to drag mid-flight moves the freshly spawned real window via GPU translate3d
    await act(async () => {
      ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
        Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
          pointerId: 21,
          clientX: 470,
          clientY: 250,
        }),
      )
    })
    const liveDetachedWin = dom!.container.querySelector('[data-apsis-atlas-window="s-tab-2"]')!
    expect(liveDetachedWin.style.transform).toBe('translate3d(50px, 30px, 0)')

    await act(async () => {
      ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
        Object.assign(createFakeEvent('pointerup', { bubbles: true, cancelable: true }), {
          pointerId: 21,
          clientX: 470,
          clientY: 250,
        }),
      )
    })
    expect(liveDetachedWin.style.transform).toBe('')
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(2)
    const win1 = dom!.container.querySelector('[data-apsis-atlas-window="s-tab-1"]')!
    const win2 = dom!.container.querySelector('[data-apsis-atlas-window="s-tab-2"]')!
    expect(win1.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()
    expect(win2.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()

    // 4b. Open s-tab-3 into focused win2 (now win2 has 2 tabs: s-tab-2, s-tab-3) and focus win1 to open s-tab-4 -> both have 2 tabs!
    await renderAtlas({ seq: 3, kind: 'fly-planet', targetId: 's-tab-3', openWindow: true })
    await act(async () => {
      win1.dispatchEvent(
        Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0,
          pointerId: 25,
          clientX: 120,
          clientY: 120,
        }),
      )
    })
    await renderAtlas({ seq: 4, kind: 'fly-planet', targetId: 's-tab-4', openWindow: true })
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(2)
    expect(dom!.container.querySelectorAll('[data-atlas-tab]').length).toBe(4)

    // 5. Drag non-tab header space of multi-tab win2 (2 tabs) onto win1's header -> merges ALL tabs from win2 into win1 at once!
    const multiWin1 = dom!.container.querySelector('[data-apsis-atlas-window="s-tab-4"]')!
    const multiWin2 = dom!.container.querySelector('[data-apsis-atlas-window="s-tab-3"]')!
    const head1 = multiWin1.querySelector('[data-atlas-window-head]') as unknown as {
      getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number }
    }
    head1.getBoundingClientRect = () => ({
      left: 100,
      top: 66,
      right: 520,
      bottom: 106,
      width: 420,
      height: 40,
    })
    const win2DragSpacer = multiWin2.querySelector('[data-atlas-drag-spacer="true"]')!
    await act(async () => {
      win2DragSpacer.dispatchEvent(
        Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0,
          pointerId: 31,
          clientX: 460,
          clientY: 230,
        }),
      )
    })
    await act(async () => {
      ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
        Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
          pointerId: 31,
          clientX: 280,
          clientY: 86,
        }),
      )
    })
    const mergeGhost = dom!.container.querySelector('[data-atlas-tab-drag-ghost="merge"]')
    expect(mergeGhost).not.toBeNull()
    expect(mergeGhost!.textContent).toContain('2 个标签')
    expect(multiWin1.querySelector('[data-atlas-merge-target="true"]')).not.toBeNull()
    expect(multiWin2.getAttribute('data-atlas-merge-source')).toBe('true')
    await act(async () => {
      ;(dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(
        Object.assign(createFakeEvent('pointerup', { bubbles: true, cancelable: true }), {
          pointerId: 31,
          clientX: 280,
          clientY: 86,
        }),
      )
    })
    // Both multi-tab windows merged into 1 window holding all 4 tabs, activating win2's active tab (s-tab-3)!
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(1)
    expect(dom!.container.querySelectorAll('[data-atlas-tab]').length).toBe(4)
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-tab-3"]')).not.toBeNull()

    // 6. Minimize 4-tab window -> dock shows +3 tab badge; window manager groups all 4 tabs and restores s-tab-1 on click
    await act(async () => {
      ;(dom!.container.querySelector('[data-atlas-win-act="minimize"]') as unknown as { click(): void }).click()
    })
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(0)
    const dockBadge = dom!.container.querySelector('[data-atlas-dock-tab-count="4"]')
    expect(dockBadge).not.toBeNull()
    expect(dockBadge!.textContent).toBe('+3')

    await act(async () => {
      ;(dom!.container.querySelector('[data-atlas-win-mgr="true"]') as unknown as { click(): void }).click()
    })
    const mgrGroup = dom!.container.querySelector('[data-atlas-win-mgr-group]')
    expect(mgrGroup).not.toBeNull()
    const mgrButtons = mgrGroup!.querySelectorAll('button')
    expect(mgrButtons.length).toBe(4)
    const bgTabBtn = mgrGroup!.querySelector('[data-atlas-win-mgr-tab="s-tab-1"]') as unknown as {
      click(): void
    } | null
    expect(bgTabBtn).not.toBeNull()
    await act(async () => {
      bgTabBtn!.click()
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-tab-1"]')).not.toBeNull()
    expect(dom!.container.querySelector('[data-atlas-readonly-bar="true"]')).not.toBeNull()

    // 7. Clicking tab close button closes only that tab while keeping the remaining 3 tabs open
    const tab2ElForClose = dom!.container.querySelector('[data-atlas-tab="s-tab-2"]')
    const tab2CloseBtn = tab2ElForClose?.querySelector(
      '[data-atlas-tab-close="true"]',
    ) as unknown as { click(): void } | null
    expect(tab2CloseBtn).not.toBeNull()
    await act(async () => {
      tab2CloseBtn!.click()
    })
    expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(1)
    expect(dom!.container.querySelectorAll('[data-atlas-tab]').length).toBe(3)
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-tab-1"]')).not.toBeNull()
  })

  it('UX-4 R2-D: reuses shared renderEmbeddedConversation for active single-chat floating tabs while keeping archived/group fallback and moons strip', () => {
    const baseSession: AtlasSessionNode = {
      id: 'sess-emb-1',
      title: 'Single Chat Planet',
      partnerId: 'nova',
      partnerName: '星辰',
      partnerColor: '#7ca2c9',
      workspaceId: 'ws-1',
      workspaceName: 'Apsis',
      updatedAt: 1_700_000_000_000,
      archived: false,
      isGroup: false,
      streaming: true,
      hasUnreadTrigger: false,
      preview: 'Preview',
      moons: [
        {
          id: 'moon-1',
          sessionId: 'sess-emb-1',
          type: 'artifact',
          name: 'Flow Diagram',
          detail: 'Mermaid',
        },
      ],
    }
    const baseWin: AtlasFloatingWindowState = {
      windowId: 'win-emb-1',
      sessionId: 'sess-emb-1',
      tabs: ['sess-emb-1'],
      x: 40,
      y: 40,
      w: 520,
      h: 480,
      z: 10,
      minimized: false,
    }
    const noop = vi.fn()
    const embeddedRenderer = vi.fn((sid: string) =>
      createElement('div', { 'data-mock-atlas-embedded': sid }, `Embedded:${sid}`),
    )

    // 1. Active single-chat tab uses shared embedded conversation renderer, omits legacy textarea, preserves moonsStrip & streaming pill
    const singleHtml = renderToStaticMarkup(
      createElement(ApsisAtlasFloatingWindow, {
        ctx: undefined,
        win: baseWin,
        session: baseSession,
        focused: true,
        enabled: true,
        onFocus: noop,
        onUpdateGeometry: noop,
        onLocatePlanet: noop,
        onMaximizeFocus: noop,
        onMinimize: noop,
        onClose: noop,
        onSelectMoon: noop,
        onMoonsHydrated: noop,
        renderEmbeddedConversation: embeddedRenderer,
      }),
    )
    expect(embeddedRenderer).toHaveBeenCalledWith('sess-emb-1', { active: true })
    expect(singleHtml).toContain('data-atlas-embedded-body="true"')
    expect(singleHtml).toContain('Embedded:sess-emb-1')
    expect(singleHtml).toContain('data-atlas-win-moons="true"')
    expect(singleHtml).not.toContain('data-atlas-composer-input="true"')

    // 2. Archived or group sessions bypass single-chat embedded slot and retain read-only / Lounge floating path
    embeddedRenderer.mockClear()
    const archivedHtml = renderToStaticMarkup(
      createElement(ApsisAtlasFloatingWindow, {
        ctx: undefined,
        win: baseWin,
        session: { ...baseSession, archived: true },
        focused: true,
        enabled: true,
        onFocus: noop,
        onUpdateGeometry: noop,
        onLocatePlanet: noop,
        onMaximizeFocus: noop,
        onMinimize: noop,
        onClose: noop,
        onSelectMoon: noop,
        onMoonsHydrated: noop,
        renderEmbeddedConversation: embeddedRenderer,
      }),
    )
    expect(embeddedRenderer).not.toHaveBeenCalled()
    expect(archivedHtml).not.toContain('data-atlas-embedded-body="true"')
    expect(archivedHtml).toContain('data-atlas-win-body="true"')
  })

  it('UX-6 Phase B (Part 2): crystal-glass HUD, keyboard shortcuts/guards, search Enter/clear/count, outside-click winMgr, Kuiper gating, empty hints, live getter & Lounge delete modal', async () => {
    const atlasCss = readFileSync(
      new URL('../src/client/atlas/ApsisStarAtlas3D.module.css', import.meta.url),
      'utf8',
    )
    const atlasTsx = readFileSync(
      new URL('../src/client/atlas/ApsisStarAtlas3D.tsx', import.meta.url),
      'utf8',
    )

    // 1. CSS & source contracts: responsive single-row HUD, scrollable miniDock, top-center toast,
    //    custom search cancel hiding, >=24px hit targets, deleted .btHint, protectedFromDelete preserved in tick()
    expect(atlasCss).toContain('::-webkit-search-cancel-button')
    expect(atlasCss).toContain('overflow-x: auto;')
    expect(atlasCss).toContain('z-index: var(--apsis-z-toast);')
    expect(atlasCss).toContain('height: var(--apsis-atlas-win-btn);')
    expect(atlasCss).toContain('min-height: var(--apsis-atlas-win-btn);')
    expect(atlasCss).toContain('min-height: var(--apsis-atlas-ctrl-h);')
    expect(atlasCss).not.toContain('.btHint')
    expect(atlasTsx).not.toContain('css.btHint')
    expect(atlasTsx).toContain('protectedFromDelete: isProt')
    expect(atlasTsx).toContain('readLiveAtlasCanvasTheme(stageRef.current)')

    // 2. Bilingual copy hygiene checks (no compound `与` labels, no `1v1 会话`, no stale `黑洞视界` / `客厅管理页`)
    expect(APSIS_SHELL_ZH['atlas.telemetry.planetView']).toBe('行星轨道')
    expect(APSIS_SHELL_EN['atlas.telemetry.planetView']).toBe('Planet orbit')
    expect(APSIS_SHELL_ZH['atlas.delete.title']).toBe('确认永久删除此会话')
    expect(APSIS_SHELL_ZH['atlas.delete.descSuffix']).not.toContain('黑洞视界')
    expect(APSIS_SHELL_ZH['atlas.delete.descSuffix']).toContain('独占记忆')
    expect(APSIS_SHELL_ZH['atlas.delete.groupUnsupported']).not.toContain('客厅管理页')
    expect(APSIS_SHELL_EN['atlas.delete.groupUnsupported']).not.toContain('manage them in Lounge')
    expect(APSIS_SHELL_ZH['atlas.portal.partnerReleaseArchive']).toContain('单聊会话')
    expect(APSIS_SHELL_ZH['atlas.portal.partnerReleaseArchive']).not.toContain('1v1')
    expect(APSIS_SHELL_ZH['atlas.portal.partnerReleaseDelete']).toContain('单聊会话')
    expect(APSIS_SHELL_ZH['atlas.portal.partnerReleaseDelete']).not.toContain('1v1')
    expect(APSIS_SHELL_ZH['atlas.system.dailySpaceDesc']).not.toContain('与')
    expect(APSIS_SHELL_ZH['atlas.search.matches']).toContain('{count}')
    expect(APSIS_SHELL_ZH['atlas.search.noMatches']).toBe('无匹配')
    expect(APSIS_SHELL_EN['atlas.search.noMatches']).toBe('No matches')
    expect(APSIS_SHELL_ZH['atlas.empty.system'].length).toBeGreaterThan(0)
    expect(APSIS_SHELL_ZH['atlas.empty.blackHole'].length).toBeGreaterThan(0)

    // 3. Mount interactive stage with 26 sessions in Alpha (Kuiper), 0 in Beta (empty), 0 archived initially
    const now = Date.now()
    const characters = [
      makeCharacter('agent-alpha', 'Alpha', '#88C0D0'),
      makeCharacter('agent-beta', 'Beta', '#C8A882'),
    ]
    const sessions: NavigationSessionItem[] = Array.from({ length: 26 }, (_, i) =>
      makeSession(`s-k-${i}`, {
        title: i === 0 ? 'Nebula Search Target' : `Alpha Session ${i}`,
        agentId: 'agent-alpha',
        updatedAt: now - i * 60_000,
      }),
    )
    const groupChatSnapshot = {
      indexReady: true,
      groups: [
        {
          sessionId: 'grp-lounge-arch',
          title: 'Archived Lounge Room',
          topic: 'Old room',
          memberAgentIds: ['agent-alpha'],
          updatedAt: now - 120_000,
        } as never,
      ],
    }

    let registeredGetter: (() => unknown) | null = null
    const registerLiveWindowsLayoutGetter = vi.fn((getter: (() => unknown) | null) => {
      registeredGetter = getter
    })
    const deleteLoungeRoom = vi.fn().mockResolvedValue(undefined)
    const loadArchivedHistory = vi.fn().mockResolvedValue({ messages: [], hasMore: false })
    const t = createShellTranslator('zh')

    const renderAtlas = async (opts?: {
      readonly navCmd?: AtlasNavigationCommand | null
      readonly archivedIds?: ReadonlySet<string>
      readonly includeLounge?: boolean
    }) => {
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            sessions,
            characters,
            archivedSessionIds: opts?.archivedIds,
            groupChatSnapshot: opts?.includeLounge ? groupChatSnapshot : { indexReady: true, groups: [] },
            navigationCommand: opts?.navCmd ?? null,
            registerLiveWindowsLayoutGetter: registerLiveWindowsLayoutGetter as never,
            deleteLoungeRoom,
            loadArchivedHistory,
            t,
          }),
        )
      })
    }

    await renderAtlas()
    const atlasRoot = dom!.container.querySelector('[data-apsis-star-atlas="true"]')!
    expect(atlasRoot).not.toBeNull()

    // User sign-off: ALL four bottom controls remain present (star style, scale chip, gesture hint)
    expect(dom!.container.querySelector('[data-atlas-star-style-switch="true"]')).not.toBeNull()
    expect(dom!.container.textContent).toContain('388 ly')
    expect(dom!.container.textContent).toContain(APSIS_SHELL_ZH['atlas.gesture.hint'])

    // Live window layout getter registered synchronously
    expect(registerLiveWindowsLayoutGetter).toHaveBeenCalled()
    expect(typeof registeredGetter).toBe('function')

    // Kuiper depth slider hidden in Galaxy tier even though Alpha has 26 (>24) sessions
    expect(dom!.container.querySelector('[data-atlas-kuiper-slider="true"]')).toBeNull()

    // Fly into Alpha system -> Kuiper slider appears; no empty hint
    await renderAtlas({ navCmd: { seq: 1, kind: 'fly-system', targetId: 'agent-alpha' } })
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('system')
    expect(dom!.container.querySelector('[data-atlas-kuiper-slider="true"]')).not.toBeNull()
    expect(dom!.container.querySelector('[data-atlas-empty-hint]')).toBeNull()

    // Fly into empty Beta system -> Kuiper slider hides & quiet empty-system micro-caption appears
    await renderAtlas({ navCmd: { seq: 2, kind: 'fly-system', targetId: 'agent-beta' } })
    expect(dom!.container.querySelector('[data-atlas-kuiper-slider="true"]')).toBeNull()
    const emptySysHint = dom!.container.querySelector('[data-atlas-empty-hint="system"]')
    expect(emptySysHint).not.toBeNull()
    expect(emptySysHint?.textContent).toBe(APSIS_SHELL_ZH['atlas.empty.system'])

    // Fly into empty Black Hole -> quiet empty-blackhole micro-caption appears
    await renderAtlas({ navCmd: { seq: 3, kind: 'fly-blackhole' } })
    const emptyBhHint = dom!.container.querySelector('[data-atlas-empty-hint="blackhole"]')
    expect(emptyBhHint).not.toBeNull()
    expect(emptyBhHint?.textContent).toBe(APSIS_SHELL_ZH['atlas.empty.blackHole'])

    // 4. Keyboard shortcuts: Ctrl+0 and Ctrl+R are IGNORED; non-modal [role="dialog"] does NOT block;
    //    active [aria-modal="true"] DOES block; unmodified R resets to galaxy!
    const winView = dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: '0' }), {
          ctrlKey: true,
          target: dom!.doc.body,
        }),
      )
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'r' }), {
          ctrlKey: true,
          target: dom!.doc.body,
        }),
      )
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'r' }), {
          isComposing: true,
          target: dom!.doc.body,
        }),
      )
      const selectEl = dom!.doc.createElement('select')
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'r' }), {
          target: selectEl,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('system')

    const modalEl = dom!.doc.createElement('div')
    modalEl.setAttribute('aria-modal', 'true')
    dom!.doc.body.appendChild(modalEl)
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'r' }), {
          target: dom!.doc.body,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('system')
    modalEl.remove()

    const nonModalPopover = dom!.doc.createElement('div')
    nonModalPopover.setAttribute('role', 'dialog')
    dom!.doc.body.appendChild(nonModalPopover)
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'r' }), {
          target: dom!.doc.body,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('galaxy')
    nonModalPopover.remove()

    // 5. Search UX: live match count, zero-match badge, custom clear button, and Enter jumps to matched planet
    const searchInput = dom!.container.querySelector('[data-atlas-search="true"]') as unknown as {
      value: string
      focus(): void
      _valueTracker?: { setValue(v: string): void }
      emitPropertyChange(prop: string): void
      dispatchEvent(e: FakeEvent): boolean
    }
    expect(searchInput).not.toBeNull()
    const triggerSearchInput = async (val: string) => {
      await act(async () => {
        searchInput.focus()
        const prev = searchInput.value
        const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(searchInput), 'value')
        if (desc?.set) desc.set.call(searchInput, val)
        else searchInput.value = val
        searchInput._valueTracker?.setValue(prev)
        searchInput.emitPropertyChange('value')
        searchInput.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
        searchInput.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
      })
    }

    await triggerSearchInput('zzzz-no-match')
    expect(dom!.container.querySelector('[data-atlas-search-empty="true"]')?.textContent).toBe('无匹配')
    expect(dom!.container.querySelector('[data-atlas-search-clear="true"]')).not.toBeNull()

    await triggerSearchInput('Nebula Search Target')
    expect(dom!.container.querySelector('[data-atlas-search-count="1"]')?.textContent).toBe('1 项')

    await act(async () => {
      searchInput.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }), {
          nativeEvent: { isComposing: false },
          keyCode: 13,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('planet')
    expect(dom!.container.querySelector('[data-apsis-atlas-window="s-k-0"]')).not.toBeNull()

    // Live getter synchronously sees the opened floating window
    const liveLayout = registeredGetter?.() as { windows?: readonly { sessionId: string }[] } | null
    expect(liveLayout?.windows?.some(w => w.sessionId === 's-k-0')).toBe(true)

    // Custom × button clears search query cleanly
    const clearBtn = dom!.container.querySelector('[data-atlas-search-clear="true"]') as unknown as {
      click(): void
    }
    await act(async () => {
      clearBtn.click()
    })
    expect(searchInput.value).toBe('')
    expect(dom!.container.querySelector('[data-atlas-search-clear="true"]')).toBeNull()

    // 6. Alt+T keyboard shortcut toggles tile <-> restore cleanly
    expect(atlasRoot.getAttribute('data-atlas-tiled')).toBe('false')
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 't' }), {
          altKey: true,
          code: 'KeyT',
          target: dom!.doc.body,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tiled')).toBe('true')
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 't' }), {
          altKey: true,
          code: 'KeyT',
          target: dom!.doc.body,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tiled')).toBe('false')

    // 7. Window Manager counts VISIBLE windows (!w.minimized) and closes on document outside pointerdown
    const winMgrBtn = dom!.container.querySelector('[data-atlas-win-mgr="true"]') as unknown as {
      click(): void
    }
    expect(dom!.container.querySelector('[data-atlas-win-count="1"]')?.textContent).toBe('1')
    await act(async () => {
      ;(dom!.container.querySelector('[data-atlas-win-act="minimize"]') as unknown as {
        click(): void
      }).click()
    })
    // 1 minimized window -> visible count is 0 (never inflated against ATLAS_MAX_OPEN_WINDOWS)
    expect(dom!.container.querySelector('[data-atlas-win-count="0"]')?.textContent).toBe('0')
    await act(async () => {
      winMgrBtn.click()
    })
    const winMgrMenu = dom!.container.querySelector('[data-atlas-win-mgr-menu="true"]')
    expect(winMgrMenu).not.toBeNull()
    expect(winMgrMenu?.textContent).toContain('0 / 6')

    // Outside pointerdown closes winMgrOpen cleanly
    await act(async () => {
      dom!.doc.body.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
    })
    expect(dom!.container.querySelector('[data-atlas-win-mgr-menu="true"]')).toBeNull()

    // 8. Archived Lounge planet opens Archive Inspector -> layered Escape closes winMgr -> inspector -> tier,
    //    AND clicking Delete opens ApsisAtlasDeleteModal (no stale groupUnsupported block!) & calls deleteLoungeRoom
    await renderAtlas({
      includeLounge: true,
      archivedIds: new Set(['grp-lounge-arch']),
      navCmd: { seq: 4, kind: 'fly-planet', targetId: 'grp-lounge-arch' },
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')).not.toBeNull()

    // Open winMgr while archive inspector is open -> 1st Escape closes winMgr, 2nd Escape closes archive inspector!
    await act(async () => {
      winMgrBtn.click()
    })
    expect(dom!.container.querySelector('[data-atlas-win-mgr-menu="true"]')).not.toBeNull()
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }), {
          target: dom!.doc.body,
        }),
      )
    })
    expect(dom!.container.querySelector('[data-atlas-win-mgr-menu="true"]')).toBeNull()
    expect(dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')).not.toBeNull()

    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }), {
          target: dom!.doc.body,
        }),
      )
    })
    expect(dom!.container.querySelector('[data-apsis-atlas-inspector]')).toBeNull()
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('planet')

    // Re-open archive inspector on Lounge room & click Delete -> Delete Modal opens & calls deleteLoungeRoom
    await renderAtlas({
      includeLounge: true,
      archivedIds: new Set(['grp-lounge-arch']),
      navCmd: { seq: 5, kind: 'fly-planet', targetId: 'grp-lounge-arch' },
    })
    const archiveInsp = dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')!
    expect(archiveInsp).not.toBeNull()
    const inspDeleteBtn = archiveInsp
      .querySelectorAll('button')
      .find(btn => btn.textContent.includes('永久删除'))
    expect(inspDeleteBtn).toBeDefined()
    await act(async () => {
      inspDeleteBtn!.click()
    })
    const deleteModal = dom!.doc.querySelector('[data-apsis-atlas-delete-modal="true"]')
    expect(deleteModal).not.toBeNull()
    const confirmBtn = deleteModal!.querySelector('[data-atlas-delete-confirm="true"]') as unknown as {
      click(): void
    }
    await act(async () => {
      confirmBtn.click()
    })
    expect(deleteLoungeRoom).toHaveBeenCalledWith('grp-lounge-arch')
    expect(atlasTsx).toContain('deleteLoungeRoom={deleteLoungeRoom}')
    expect(atlasTsx).not.toContain("t('atlas.delete.groupUnsupported')")

    // Unmount cleans up live window layout getter cleanly (`null`)
    await act(async () => {
      root!.unmount()
    })
    root = null
    expect(registeredGetter).toBeNull()
  })

  it('UX-6 Round 1 fixes: spotlight-safe clear labels (P1-1), sanitized hydrated previews (P1-2), live deleteTargetId (P1-01), per-tab isTabReady (P2-03), Escape drag priority (P2-06), NW Inspector clamp (P2-08), unified Z-rebase (P2-09), deferred Lounge fly (P2-10), and deduplicated Black Hole search count (P2-12)', async () => {
    const atlasCss = readFileSync(
      new URL('../src/client/atlas/ApsisStarAtlas3D.module.css', import.meta.url),
      'utf8',
    )
    const atlasTsx = readFileSync(
      new URL('../src/client/atlas/ApsisStarAtlas3D.tsx', import.meta.url),
      'utf8',
    )

    // Live P1-1: Zero "搜索" / "search" substring in clear-filter button keys (prevents dsh-spotlight hijack)
    for (const key of [
      'atlas.search.clear',
      'drawer.search.clear',
      'settings.nav.searchClear',
      'memoryPage.memories.clearSearch',
    ] as const) {
      expect(APSIS_SHELL_ZH[key]).not.toContain('搜索')
      expect(APSIS_SHELL_EN[key].toLowerCase()).not.toContain('search')
    }
    expect(APSIS_SHELL_ZH['atlas.search.clear']).toBe('清空筛选')
    expect(APSIS_SHELL_EN['atlas.search.clear']).toBe('Clear filter')

    // Live P2: Wide-viewport media query docks .softToast cleanly in .hudTop row so it clears tiled windows
    expect(atlasCss).toContain('@media (min-width: 74rem)')
    expect(atlasCss).toContain('top: calc(var(--apsis-atlas-hud-top) + var(--apsis-space-1));')

    // Live P1-2: Hydrated previews run through sanitizeAtlasPreviewText in both handler and overlay
    expect(atlasTsx).toContain('sanitizeAtlasPreviewText(preview)')
    expect(atlasTsx).toContain('sanitizeAtlasPreviewText(rawHydratedPreview)')

    const now = Date.now()
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]
    const baseSessions: NavigationSessionItem[] = [
      makeSession('s-1', { title: 'Alpha One', agentId: 'agent-alpha', updatedAt: now - 60_000 }),
      makeSession('s-2', { title: 'Alpha Two', agentId: 'agent-alpha', updatedAt: now - 120_000 }),
      makeSession('s-arch', {
        title: 'Archived Alpha',
        agentId: 'agent-alpha',
        archived: true,
        updatedAt: now - 300_000,
      }),
    ]
    const t = createShellTranslator('zh')
    const winView = dom!.doc.defaultView as { dispatchEvent: (e: FakeEvent) => boolean }
    const loadArchivedHistory = vi.fn().mockResolvedValue({ messages: [], hasMore: false })

    // P2-10: Deferred fly-system(ATLAS_LOUNGE_SYSTEM_ID) while groupChatReady === false
    const deferredCmd: AtlasNavigationCommand = {
      seq: 1,
      kind: 'fly-system',
      targetId: ATLAS_LOUNGE_SYSTEM_ID,
    }
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: baseSessions,
          characters,
          catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: false },
          groupChatSnapshot: null,
          navigationCommand: deferredCmd,
          loadArchivedHistory,
          t,
        }),
      )
    })
    const atlasRoot = dom!.container.querySelector('[data-apsis-star-atlas="true"]')!
    // Held pending while groupChatReady === false
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('galaxy')

    const liveGroupSnapshot = {
      indexReady: true,
      persistenceConnected: true,
      groups: [
        {
          sessionId: 'grp-live',
          title: 'Active Lounge',
          topic: 'Discussion',
          memberAgentIds: ['agent-alpha'],
          updatedAt: now - 30_000,
        } as never,
        {
          sessionId: 'grp-arch-live',
          title: 'Archived Lounge Busy Test',
          topic: 'Old room',
          memberAgentIds: ['agent-alpha'],
          updatedAt: now - 90_000,
        } as never,
      ],
    }

    // Once groupChatReady flips true with the Lounge room, the pending command executes automatically!
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    const rafQueue: FrameRequestCallback[] = []
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
    try {
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            sessions: baseSessions,
            characters,
            archivedSessionIds: new Set(['grp-arch-live']),
            catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
            groupChatSnapshot: liveGroupSnapshot,
            navigationCommand: deferredCmd,
            loadArchivedHistory,
            t,
          }),
        )
      })
      // Flush one animation frame generation cleanly (avoids infinite rAF recursion)
      await act(async () => {
        const batch = rafQueue.splice(0, rafQueue.length)
        for (const cb of batch) cb(16)
      })
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('system')
    expect(dom!.container.querySelector('[data-atlas-crumb="system"]')?.textContent).toContain('客厅')

    // P2-12: Searching "归档黑洞" reports exact count 1 (never double-counted as 2!)
    const searchInput = dom!.container.querySelector('[data-atlas-search="true"]') as unknown as {
      value: string
      focus(): void
      _valueTracker?: { setValue(v: string): void }
      emitPropertyChange(prop: string): void
      dispatchEvent(e: FakeEvent): boolean
    }
    await act(async () => {
      searchInput.focus()
      const prev = searchInput.value
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(searchInput), 'value')
      if (desc?.set) desc.set.call(searchInput, '归档黑洞')
      else searchInput.value = '归档黑洞'
      searchInput._valueTracker?.setValue(prev)
      searchInput.emitPropertyChange('value')
      searchInput.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
      searchInput.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
    })
    expect(dom!.container.querySelector('[data-atlas-search-count="1"]')?.textContent).toBe('1 项')
    expect(
      dom!.container.querySelector('[data-atlas-search-clear="true"]')?.getAttribute('aria-label'),
    ).toBe('清空筛选')

    // P2-06: Escape during active floating window drag cancels drag WITHOUT stepping back Atlas tier!
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: baseSessions,
          characters,
          archivedSessionIds: new Set(['grp-arch-live']),
          catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
          groupChatSnapshot: liveGroupSnapshot,
          navigationCommand: { seq: 2, kind: 'fly-planet', targetId: 's-1', openWindow: true },
          loadArchivedHistory,
          t,
        }),
      )
    })
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('planet')
    const win1El = dom!.container.querySelector('[data-apsis-atlas-window="s-1"]')!
    const win1Head = win1El.querySelector('[data-atlas-window-head]')!
    await act(async () => {
      win1Head.dispatchEvent(
        Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0,
          pointerId: 41,
          clientX: 400,
          clientY: 86,
        }),
      )
    })
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
          pointerId: 41,
          buttons: 1,
          clientX: 460,
          clientY: 140,
        }),
      )
    })
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }), {
          target: dom!.doc.body,
        }),
      )
    })
    // Tier stays 'planet' — Escape cancelled the drag instead of stepping back to 'system'!
    expect(atlasRoot.getAttribute('data-atlas-tier')).toBe('planet')

    // P2-08: Inspector NW resize clamped against left/top edges preserves bottom-right anchor (zero drift)
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: baseSessions,
          characters,
          archivedSessionIds: new Set(['grp-arch-live']),
          catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
          groupChatSnapshot: liveGroupSnapshot,
          navigationCommand: { seq: 3, kind: 'fly-planet', targetId: 's-arch' },
          loadArchivedHistory,
          t,
        }),
      )
    })
    const inspEl = dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')!
    expect(inspEl).not.toBeNull()
    const x0 = Number.parseFloat(String(inspEl.style.left ?? '0'))
    const y0 = Number.parseFloat(String(inspEl.style.top ?? '0'))
    const w0 = Number.parseFloat(String(inspEl.style.width ?? '0'))
    const h0 = Number.parseFloat(String(inspEl.style.height ?? '0'))
    const right0 = x0 + w0
    const bottom0 = y0 + h0
    const nwHandle = inspEl.querySelector('[data-atlas-inspector-resize="nw"]')!
    await act(async () => {
      nwHandle.dispatchEvent(
        Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0,
          pointerId: 51,
          clientX: x0,
          clientY: y0,
        }),
      )
    })
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
          pointerId: 51,
          buttons: 1,
          clientX: x0 - 900,
          clientY: y0 - 900,
        }),
      )
    })
    await act(async () => {
      winView.dispatchEvent(
        Object.assign(createFakeEvent('pointerup', { bubbles: true, cancelable: true }), {
          pointerId: 51,
          clientX: x0 - 900,
          clientY: y0 - 900,
        }),
      )
    })
    const x1 = Number.parseFloat(String(inspEl.style.left ?? '0'))
    const y1 = Number.parseFloat(String(inspEl.style.top ?? '0'))
    const w1 = Number.parseFloat(String(inspEl.style.width ?? '0'))
    const h1 = Number.parseFloat(String(inspEl.style.height ?? '0'))
    expect(x1).toBeGreaterThanOrEqual(74)
    expect(y1).toBeGreaterThanOrEqual(60)
    expect(x1 + w1).toBe(right0)
    expect(y1 + h1).toBe(bottom0)

    // UX6-P1-01: Live deleteTargetId updates Delete Modal dynamically when target Lounge room turns busy
    const deleteLoungeRoom = vi.fn().mockResolvedValue(undefined)
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: baseSessions,
          characters,
          archivedSessionIds: new Set(['grp-arch-live']),
          catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
          groupChatSnapshot: liveGroupSnapshot,
          navigationCommand: { seq: 4, kind: 'fly-planet', targetId: 'grp-arch-live' },
          deleteLoungeRoom,
          loadArchivedHistory,
          t,
        }),
      )
    })
    const loungeInsp = dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')!
    const loungeDelBtn = loungeInsp
      .querySelectorAll('button')
      .find(btn => btn.textContent.includes('永久删除'))!
    await act(async () => {
      loungeDelBtn.click()
    })
    const modalEl = dom!.doc.querySelector('[data-apsis-atlas-delete-modal="true"]')!
    expect(modalEl).not.toBeNull()
    const confirmBefore = modalEl.querySelector('[data-atlas-delete-confirm="true"]')!
    expect(confirmBefore.disabled).toBe(false)

    // Re-render while modal is open with target Lounge room turning busy (speaking)
    await act(async () => {
      root!.render(
        createElement(ApsisStarAtlas3D, {
          sessions: baseSessions,
          characters,
          archivedSessionIds: new Set(['grp-arch-live']),
          catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
          groupChatSnapshot: {
            indexReady: true,
            persistenceConnected: true,
            groups: [
              liveGroupSnapshot.groups[0]!,
              {
                ...(liveGroupSnapshot.groups[1] as Record<string, unknown>),
                relay: { phase: 'speaking', thinkingAgentId: 'agent-alpha' },
              } as never,
            ],
          },
          navigationCommand: { seq: 4, kind: 'fly-planet', targetId: 'grp-arch-live' },
          deleteLoungeRoom,
          loadArchivedHistory,
          t,
        }),
      )
    })
    const confirmAfter = dom!.doc
      .querySelector('[data-apsis-atlas-delete-modal="true"]')!
      .querySelector('[data-atlas-delete-confirm="true"]')!
    expect(confirmAfter.disabled).toBe(true)

    // Unmount before fresh storage-backed P2-03 & P2-09 tests
    await act(async () => {
      root!.unmount()
    })
    root = null

    // P2-03 + P2-09: Mixed 1v1 + Lounge keep-alive tab readiness gating & Unified Z-stack rebase with Inspector
    const memLocalMap = new Map<string, string>()
    const memSessionMap = new Map<string, string>()
    const makeMemStorage = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        m.set(k, String(v))
      },
      removeItem: (k: string) => {
        m.delete(k)
      },
    })
    const prevWinLocal = dom!.doc.defaultView.localStorage
    const prevWinSession = dom!.doc.defaultView.sessionStorage
    dom!.doc.defaultView.localStorage = makeMemStorage(memLocalMap)
    dom!.doc.defaultView.sessionStorage = makeMemStorage(memSessionMap)
    try {
      saveAtlasPreferences({
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'volumetric',
        windows: [
          {
            id: 'win-mixed',
            sessionId: 's-1',
            activeSessionId: 's-1',
            tabs: ['s-1', 'grp-live'],
            x: 120,
            y: 72,
            w: 440,
            h: 480,
            z: 158,
            minimized: false,
          },
          {
            id: 'win-2',
            sessionId: 's-2',
            activeSessionId: 's-2',
            tabs: ['s-2'],
            x: 580,
            y: 72,
            w: 440,
            h: 480,
            z: 159,
            minimized: false,
          },
        ],
        focusedWindowId: 'win-2',
        focusedSessionId: 's-2',
        zCounter: 159,
        isTiled: false,
        preTileSnapshot: null,
      })

      root = createRoot(dom!.container as unknown as Element)
      const renderEmbeddedConversation = vi.fn((sid: string) =>
        createElement('div', { 'data-mock-1v1': sid }, sid),
      )
      const renderEmbeddedLounge = vi.fn((sid: string) =>
        createElement('div', { 'data-mock-lounge': sid }, sid),
      )

      // While groupChatReady === false, hidden Lounge tab in mixed window MUST NOT mount
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            sessions: baseSessions,
            characters,
            catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: false },
            groupChatSnapshot: liveGroupSnapshot,
            renderEmbeddedConversation,
            renderEmbeddedLounge,
            loadArchivedHistory,
            t,
          }),
        )
      })
      expect(renderEmbeddedConversation).toHaveBeenCalledWith('s-1', { active: true })
      expect(renderEmbeddedLounge).not.toHaveBeenCalled()

      // Once groupChatReady flips true, hidden Lounge tab mounts cleanly (with active: false)
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            sessions: baseSessions,
            characters,
            catalogReady: { sessionsReady: true, workspacesReady: true, groupChatReady: true },
            groupChatSnapshot: liveGroupSnapshot,
            navigationCommand: { seq: 10, kind: 'fly-planet', targetId: 's-arch' },
            renderEmbeddedConversation,
            renderEmbeddedLounge,
            loadArchivedHistory,
            t,
          }),
        )
      })
      expect(renderEmbeddedLounge).toHaveBeenCalledWith(
        'grp-live',
        expect.objectContaining({ active: false }),
      )

      // P2-09: Inspector opened at zCounter >= 160 triggers unified Z-rebase; focusing win-2 keeps win-2 strictly ABOVE Inspector!
      const inspForZ = dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')!
      const winMixedEl = dom!.container.querySelector('[data-apsis-atlas-window="s-1"]')!
      expect(Number(inspForZ.style.zIndex)).toBeGreaterThan(Number(winMixedEl.style.zIndex))

      // Focus win-mixed (will bump/rebase z-stack cleanly with Inspector included)
      await act(async () => {
        winMixedEl.dispatchEvent(
          Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
            button: 0,
            pointerId: 61,
            clientX: 160,
            clientY: 160,
          }),
        )
      })
      const finalWinZ = Number(
        dom!.container.querySelector('[data-apsis-atlas-window="s-1"]')!.style.zIndex,
      )
      const finalInspZ = Number(
        dom!.container.querySelector('[data-apsis-atlas-inspector="archive"]')!.style.zIndex,
      )
      expect(finalWinZ).toBeLessThan(60)
      expect(finalInspZ).toBeLessThan(60)
      expect(finalWinZ).toBeGreaterThan(finalInspZ)
    } finally {
      if (prevWinLocal === undefined) {
        delete dom!.doc.defaultView.localStorage
      } else {
        dom!.doc.defaultView.localStorage = prevWinLocal
      }
      if (prevWinSession === undefined) {
        delete dom!.doc.defaultView.sessionStorage
      } else {
        dom!.doc.defaultView.sessionStorage = prevWinSession
      }
    }
  })

  it('UX-6 Round 2 fixes: R2-P2-03 boundary NW resize keeps floating window DOM synced with clamped state under pinned drawer + topInset, and R2-P2-04 detached-tab Escape cancel restores all 6 tiled windows + isTiled + preTileSnapshot', async () => {
    const now = Date.now()
    const characters = [makeCharacter('agent-alpha', 'Alpha', '#88C0D0')]
    const sessions: NavigationSessionItem[] = Array.from({ length: 7 }, (_, i) =>
      makeSession(`s-r2-${i + 1}`, {
        title: `Session R2-${i + 1}`,
        agentId: 'agent-alpha',
        updatedAt: now - i * 60_000,
      }),
    )
    const t = createShellTranslator('zh')
    const winView = dom!.doc.defaultView as {
      dispatchEvent: (e: FakeEvent) => boolean
      getComputedStyle: () => { getPropertyValue: (prop: string) => string }
      localStorage?: unknown
      sessionStorage?: unknown
    }

    const memLocal = new Map<string, string>()
    const memSession = new Map<string, string>()
    const makeMemStorage = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        m.set(k, String(v))
      },
      removeItem: (k: string) => {
        m.delete(k)
      },
    })
    const prevWinLocal = winView.localStorage
    const prevWinSession = winView.sessionStorage
    const prevGetComputedStyle = winView.getComputedStyle
    winView.localStorage = makeMemStorage(memLocal)
    winView.sessionStorage = makeMemStorage(memSession)
    // Simulate Electron frameless titlebar inset (`--apsis-titlebar-h: 36px`, `--apsis-atlas-hud-top: 44px` -> topInsetPx = 28)
    winView.getComputedStyle = () => ({
      getPropertyValue: (prop: string) => {
        if (prop === '--apsis-titlebar-h') return '36px'
        if (prop === '--apsis-atlas-hud-top') return '44px'
        if (prop === '--apsis-space-4') return '16px'
        return ''
      },
    })

    try {
      // ── Part A (R2-P2-03): Pinned drawer (leftInset=376) + frameless topInset (28 -> minY=88) + NW boundary resize ──
      // Spawn floating window ALREADY flush against the pinned-drawer left boundary & topInset boundary
      saveAtlasPreferences({
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'volumetric',
        windows: [
          {
            id: 'win-boundary',
            sessionId: 's-r2-1',
            activeSessionId: 's-r2-1',
            tabs: ['s-r2-1'],
            x: 376,
            y: 88,
            w: 440,
            h: 460,
            z: 22,
            minimized: false,
          },
        ],
        focusedWindowId: 'win-boundary',
        focusedSessionId: 's-r2-1',
        zCounter: 22,
        isTiled: false,
        preTileSnapshot: null,
      })

      let liveGetter: (() => { windows: readonly { id?: string; x: number; y: number; w: number; h: number }[] } | null) | null =
        null
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            sessions,
            characters,
            drawerPinned: true,
            registerLiveWindowsLayoutGetter: (g => {
              liveGetter = g as typeof liveGetter
            }) as never,
            t,
          }),
        )
      })

      const winBoundaryEl = dom!.container.querySelector('[data-apsis-atlas-window="s-r2-1"]')!
      expect(winBoundaryEl).not.toBeNull()
      const nwHandle = winBoundaryEl.querySelector('[data-atlas-resize="nw"]')!
      expect(nwHandle).not.toBeNull()

      // Drag NW handle far into the pinned drawer & titlebar zone -> clamped commit equals previous rect!
      await act(async () => {
        nwHandle.dispatchEvent(
          Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
            button: 0,
            pointerId: 71,
            clientX: 376,
            clientY: 88,
          }),
        )
      })
      await act(async () => {
        winView.dispatchEvent(
          Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
            pointerId: 71,
            buttons: 1,
            clientX: 40,
            clientY: 10,
          }),
        )
      })
      // Confirm live DOM preview actually entered the forbidden drawer/topInset zone before commit
      expect(Number.parseFloat(String(winBoundaryEl.style.left ?? '999'))).toBeLessThan(376)
      expect(Number.parseFloat(String(winBoundaryEl.style.top ?? '999'))).toBeLessThan(88)
      await act(async () => {
        winView.dispatchEvent(
          Object.assign(createFakeEvent('pointerup', { bubbles: true, cancelable: true }), {
            pointerId: 71,
            clientX: 40,
            clientY: 10,
          }),
        )
      })

      // DOM inline styles MUST match clamped canonical layout (never stuck invading pinned drawer or top HUD!)
      const finalDomLeft = Number.parseFloat(String(winBoundaryEl.style.left ?? '0'))
      const finalDomTop = Number.parseFloat(String(winBoundaryEl.style.top ?? '0'))
      const finalDomWidth = Number.parseFloat(String(winBoundaryEl.style.width ?? '0'))
      const finalDomHeight = Number.parseFloat(String(winBoundaryEl.style.height ?? '0'))
      const committed = liveGetter?.()?.windows?.[0]!
      expect(finalDomLeft).toBe(committed.x)
      expect(finalDomTop).toBe(committed.y)
      expect(finalDomWidth).toBe(committed.w)
      expect(finalDomHeight).toBe(committed.h)
      expect(finalDomLeft).toBeGreaterThanOrEqual(376)
      expect(finalDomTop).toBeGreaterThanOrEqual(88)
      expect(finalDomLeft + finalDomWidth).toBe(376 + 440)
      expect(finalDomTop + finalDomHeight).toBe(88 + 460)

      // ── Part B (R2-P2-04): 6 tiled windows (win-1 has 2 tabs) -> live detach tab -> Escape cancel restores all 6 visible windows, isTiled=true & preTileSnapshot ──
      await act(async () => {
        root!.unmount()
      })
      root = null
      memLocal.clear()
      memSession.clear()

      const preTileSnap = {
        'win-t1': { x: 110, y: 90, w: 380, h: 420, z: 11 },
        'win-t2': { x: 220, y: 100, w: 380, h: 420, z: 12 },
        'win-t3': { x: 330, y: 110, w: 380, h: 420, z: 13 },
        'win-t4': { x: 440, y: 120, w: 380, h: 420, z: 14 },
        'win-t5': { x: 550, y: 130, w: 380, h: 420, z: 15 },
        'win-t6': { x: 660, y: 140, w: 380, h: 420, z: 16 },
      }
      saveAtlasPreferences({
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'volumetric',
        windows: [
          {
            id: 'win-t1',
            sessionId: 's-r2-1',
            activeSessionId: 's-r2-1',
            tabs: ['s-r2-1', 's-r2-7'],
            x: 82,
            y: 94,
            w: 420,
            h: 360,
            z: 21,
            minimized: false,
          },
          {
            id: 'win-t2',
            sessionId: 's-r2-2',
            activeSessionId: 's-r2-2',
            tabs: ['s-r2-2'],
            x: 512,
            y: 94,
            w: 420,
            h: 360,
            z: 22,
            minimized: false,
          },
          {
            id: 'win-t3',
            sessionId: 's-r2-3',
            activeSessionId: 's-r2-3',
            tabs: ['s-r2-3'],
            x: 942,
            y: 94,
            w: 420,
            h: 360,
            z: 23,
            minimized: false,
          },
          {
            id: 'win-t4',
            sessionId: 's-r2-4',
            activeSessionId: 's-r2-4',
            tabs: ['s-r2-4'],
            x: 82,
            y: 464,
            w: 420,
            h: 360,
            z: 24,
            minimized: false,
          },
          {
            id: 'win-t5',
            sessionId: 's-r2-5',
            activeSessionId: 's-r2-5',
            tabs: ['s-r2-5'],
            x: 512,
            y: 464,
            w: 420,
            h: 360,
            z: 25,
            minimized: false,
          },
          {
            id: 'win-t6',
            sessionId: 's-r2-6',
            activeSessionId: 's-r2-6',
            tabs: ['s-r2-6'],
            x: 942,
            y: 464,
            w: 420,
            h: 360,
            z: 26,
            minimized: false,
          },
        ],
        focusedWindowId: 'win-t6',
        focusedSessionId: 's-r2-6',
        zCounter: 26,
        isTiled: true,
        preTileSnapshot: preTileSnap,
      })

      let tiledLayoutGetter:
        | (() => {
            readonly windows: readonly {
              readonly id?: string
              readonly tabs?: readonly string[]
              readonly minimized?: boolean
            }[]
            readonly isTiled: boolean
            readonly preTileSnapshot: Record<string, unknown> | null
          } | null)
        | null = null

      root = createRoot(dom!.container as unknown as Element)
      await act(async () => {
        root!.render(
          createElement(ApsisStarAtlas3D, {
            sessions,
            characters,
            registerLiveWindowsLayoutGetter: (g => {
              tiledLayoutGetter = g as typeof tiledLayoutGetter
            }) as never,
            t,
          }),
        )
      })

      const atlasRootTiled = dom!.container.querySelector('[data-apsis-star-atlas="true"]')!
      expect(atlasRootTiled.getAttribute('data-atlas-tiled')).toBe('true')
      expect(dom!.container.querySelectorAll('[data-atlas-window-id]').length).toBe(6)

      // Live-detach tab s-r2-7 out of win-t1 -> triggers 6-window soft cap (auto-minimizes oldest window) & clears isTiled
      const tab7El = dom!.container.querySelector('[data-atlas-tab="s-r2-7"]')!
      expect(tab7El).not.toBeNull()
      const winT1Head = dom!.container
        .querySelector('[data-atlas-window-id="win-t1"]')!
        .querySelector('[data-atlas-window-head]') as unknown as {
        getBoundingClientRect: () => {
          left: number
          top: number
          right: number
          bottom: number
          width: number
          height: number
        }
      }
      winT1Head.getBoundingClientRect = () => ({
        left: 82,
        top: 94,
        right: 502,
        bottom: 134,
        width: 420,
        height: 40,
      })

      await act(async () => {
        tab7El.dispatchEvent(
          Object.assign(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }), {
            button: 0,
            pointerId: 82,
            clientX: 240,
            clientY: 112,
          }),
        )
      })
      // Pull far outside header to live-detach into a 7th window (auto-minimizing win-t2)
      await act(async () => {
        winView.dispatchEvent(
          Object.assign(createFakeEvent('pointermove', { bubbles: true, cancelable: true }), {
            pointerId: 82,
            buttons: 1,
            clientX: 400,
            clientY: 260,
          }),
        )
      })
      const midDetachLayout = tiledLayoutGetter?.()
      expect(midDetachLayout?.isTiled).toBe(false)
      expect(midDetachLayout?.windows.some(w => w.minimized)).toBe(true)

      // Press Escape to cancel live-detached tab drag -> restores ALL 6 visible windows, original tab order, isTiled=true & preTileSnapshot!
      await act(async () => {
        winView.dispatchEvent(
          Object.assign(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }), {
            target: dom!.doc.body,
          }),
        )
      })
      const restoredLayout = tiledLayoutGetter?.()
      expect(restoredLayout?.isTiled).toBe(true)
      expect(restoredLayout?.preTileSnapshot).toEqual(preTileSnap)
      expect(restoredLayout?.windows.length).toBe(6)
      expect(restoredLayout?.windows.every(w => !w.minimized)).toBe(true)
      expect(restoredLayout?.windows.find(w => w.id === 'win-t1')?.tabs).toEqual([
        's-r2-1',
        's-r2-7',
      ])
      expect(atlasRootTiled.getAttribute('data-atlas-tiled')).toBe('true')
    } finally {
      winView.getComputedStyle = prevGetComputedStyle
      if (prevWinLocal === undefined) {
        delete winView.localStorage
      } else {
        winView.localStorage = prevWinLocal
      }
      if (prevWinSession === undefined) {
        delete winView.sessionStorage
      } else {
        winView.sessionStorage = prevWinSession
      }
    }
  })
})
