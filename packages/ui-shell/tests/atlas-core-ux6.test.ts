import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ATLAS_BLACKHOLE_ID,
  ATLAS_LOUNGE_SYSTEM_ID,
  ATLAS_UNASSIGNED_WORKSPACE_ID,
  ApsisAtlasDeleteModal,
  assignSystemOrbits,
  buildAtlasOrbitSegments,
  buildAtlasSceneFramePlanFull,
  buildAtlasSearchIndex,
  buildAtlasUniverseModel,
  computeCameraBasis,
  computeEdgePortalDrawItem,
  computeGalaxyCam,
  createInitialWindowsLayout,
  cssColorToRgb01,
  extractSessionMoonsFromEvents,
  invalidateAtlasCanvasThemeCache,
  matchesAtlasSearch,
  openOrFocusAtlasWindow,
  readLiveAtlasCanvasTheme,
  renderAtlasFallback2D,
  renderAtlasHud2D,
  resolveAtlasChromePalette,
  resolveAtlasSkyPalette,
  sanitizeAtlasPreviewText,
  type AtlasBodyOrbitState,
  type AtlasSessionNode,
} from '../src/client/atlas/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import { createApsisLayoutStore, resolveShellGeometry } from '../src/client/shell/layout-store.js'
import {
  readAtlasTopInsetPx,
  resolveAtlasGroupChatReady,
  resolveAtlasLeftInsetPx,
  useSpatialShellBridge,
  type SpatialShellBridgeResult,
} from '../src/client/shell/ApsisSpatialBridge.js'
import type { NavigationCharacterItem, NavigationSessionItem } from '../src/client/navigation/index.js'
import { createApsisDraftStore } from '../src/client/navigation/draft-store.js'
import {
  getStagedLoungeAttachments,
  setStagedLoungeAttachments,
} from '../src/client/lounge/components/LoungeComposer.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const tZh = createShellTranslator('zh')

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

function createInteractiveDom(options?: {
  readonly computedStyleProps?: Readonly<Record<string, string>>
  readonly withWaapi?: boolean
}) {
  type Listener = { fn: (e: FakeEvent) => void; capture: boolean }
  const waapiCalls: Array<{
    readonly el: FakeElement
    readonly keyframes: readonly Record<string, unknown>[]
    readonly options: Record<string, unknown>
  }> = []

  function matchesSimple(el: FakeElement, selector: string): boolean {
    const parts = selector.split(',').map(s => s.trim()).filter(Boolean)
    return parts.some(part => {
      const attrMatches = [...part.matchAll(/\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g)]
      const tagMatch = part.match(/^[a-zA-Z0-9-]+/)
      if (tagMatch && el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false
      for (const m of attrMatches) {
        const attrName = m[1]!
        const expected = m[2]
        if (!el.hasAttribute(attrName)) return false
        if (expected !== undefined && el.getAttribute(attrName) !== expected) return false
      }
      return attrMatches.length > 0 || tagMatch !== null
    })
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
    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null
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
      opts?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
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
      opts?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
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
        for (const item of [...(node.listeners.get(event.type) ?? [])]) {
          if (item.capture) item.fn(event)
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        event.currentTarget = node
        for (const item of [...(node.listeners.get(event.type) ?? [])]) {
          if (!item.capture) item.fn(event)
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
    clientWidth = 1360
    clientHeight = 860
    offsetWidth = 1360
    offsetHeight = 860
    private _value = ''
    private _innerHTML = ''
    animate?: (
      keyframes: readonly Record<string, unknown>[],
      opts?: Record<string, unknown>,
    ) => { onfinish: (() => void) | null; cancel(): void }

    constructor(tagName: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
      if (options?.withWaapi) {
        this.animate = (keyframes, opts = {}) => {
          waapiCalls.push({ el: this, keyframes, options: opts })
          return { onfinish: null, cancel() {} }
        }
      }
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
    get innerHTML(): string {
      return this._innerHTML
    }
    set innerHTML(v: string) {
      this._innerHTML = String(v)
      this.childNodes = []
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
      this.attributes.set(name.toLowerCase(), String(value))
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
      return { left: 0, top: 0, right: 1360, bottom: 860, width: 1360, height: 860 }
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
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
    }
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    attachEvent(): void {}
    detachEvent(): void {}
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

  if (options?.withWaapi) {
    FakeElement.prototype.animate = function (
      this: FakeElement,
      keyframes: readonly Record<string, unknown>[],
      opts: Record<string, unknown> = {},
    ) {
      waapiCalls.push({ el: this, keyframes, options: opts })
      return { onfinish: null, cancel() {} }
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    readonly defaultView: Record<string, unknown>
    activeElement: FakeElement | null = null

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
      const styleMap = options?.computedStyleProps ?? {}
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        devicePixelRatio: 1,
        Event: (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) =>
          createFakeEvent(type, init),
        Element: FakeElement,
        HTMLElement: FakeElement,
        HTMLIFrameElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLCanvasElement: FakeElement,
        Node: FakeNode,
        getSelection: () => ({ rangeCount: 0 }),
        getComputedStyle: () => ({
          getPropertyValue: (prop: string) => styleMap[prop] ?? '',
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
          for (const item of [...set]) item.fn(e)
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
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
  }

  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)

  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    Element: (globalThis as Record<string, unknown>).Element,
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
  ;(globalThis as Record<string, unknown>).Element = FakeElement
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
    waapiCalls,
    cleanup() {
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k]
        else (globalThis as Record<string, unknown>)[k] = v
      }
      invalidateAtlasCanvasThemeCache()
    },
  }
}

function makeTestLabels() {
  return {
    defaultPartnerName: 'Assistant',
    loungeSystemName: '客厅',
    loungeSystemDesc: '多伙伴共创客厅',
    unassignedWorkspaceName: '日常对话',
    unassignedWorkspaceDesc: '未绑定工作区的日常会话',
    blackHoleSystemName: '归档黑洞',
    blackHoleSystemDesc: '已归档会话',
    untitledSession: '未命名会话',
    workspaceDescFallback: '工作区',
    partnerDescFallback: '伙伴',
  } as const
}

function makeCharacter(id: string, name: string, color: string): NavigationCharacterItem {
  return {
    agentId: id,
    displayName: name,
    accentColor: color,
    presence: 'awake',
    sessionCount: 1,
    latestSessionId: `s-${id}`,
  }
}

function makeSession(
  id: string,
  overrides: Partial<NavigationSessionItem> = {},
): NavigationSessionItem {
  return {
    id,
    title: `Session ${id}`,
    agentId: 'nova',
    modeKind: 'chat',
    workspaceId: 'ws-apsis',
    workspaceTitle: 'Apsis',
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

let activeCleanup: (() => void) | null = null
let activeRoot: Root | null = null

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot!.unmount()
    })
    activeRoot = null
  }
  activeCleanup?.()
  activeCleanup = null
  invalidateAtlasCanvasThemeCache()
})

// ---------------------------------------------------------------------------
// 1. §8.5 Crystal-Glass Atlas Tokens
// ---------------------------------------------------------------------------

describe('UX-6 Phase A — §8.5 True Crystal-Glass Tokens & CSS Surfaces', () => {
  it('defines translucent frosted-glass Atlas window/popover fills, solid fallbacks, and composer veil in tokens.css', () => {
    const tokensCss = readFileSync(resolve(PKG_ROOT, 'src/styles/tokens.css'), 'utf8')

    // Window & popover fills MUST mix with `transparent` (never 100% opaque `--apsis-p-shade`)
    const winFillMatch = /--apsis-atlas-win-fill:\s*([^;]+);/.exec(tokensCss)
    const popFillMatch = /--apsis-atlas-popover-fill:\s*([^;]+);/.exec(tokensCss)
    expect(winFillMatch?.[1]).toContain('transparent')
    expect(winFillMatch?.[1]).not.toContain('--apsis-p-shade')
    expect(popFillMatch?.[1]).toContain('transparent')
    expect(popFillMatch?.[1]).not.toContain('--apsis-p-shade')

    // Solid fallbacks, frosted filters, and translucent composer veil exist
    expect(tokensCss).toContain('--apsis-atlas-win-fill-solid:')
    expect(tokensCss).toContain('--apsis-atlas-popover-fill-solid:')
    expect(tokensCss).toContain('--apsis-atlas-composer-veil:')
    expect(tokensCss).toMatch(/--apsis-atlas-win-filter:\s*blur\(18px\)/)
    expect(tokensCss).toMatch(/--apsis-atlas-popover-filter:\s*blur\(16px\)/)

    // Delete modal & Shell shrink ghost use crystal-glass with @supports fallback
    const modalCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/atlas/ApsisAtlasDeleteModal.module.css'),
      'utf8',
    )
    expect(modalCss).toContain('var(--apsis-atlas-popover-fill-solid)')
    expect(modalCss).toContain('var(--apsis-atlas-popover-filter)')
    expect(modalCss).toContain('@supports (backdrop-filter: blur(0))')

    const shellCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/shell/ApsisShellFrame.module.css'),
      'utf8',
    )
    expect(shellCss).toContain('var(--apsis-atlas-win-fill-solid)')
    expect(shellCss).toContain('apsisAtlasShrinkTargetReveal')
  })
})

// ---------------------------------------------------------------------------
// 2. UX-5 Data Adapter, Lounge Separation, Busy Parity & Preview Hygiene
// ---------------------------------------------------------------------------

describe('UX-6 Phase A — UX-5 Data Adapter & Preview Hygiene', () => {
  it('isolates Lounge rooms into their own Workspace-lens star instead of dumping them into Daily Chat', () => {
    const universe = buildAtlasUniverseModel({
      sessions: [
        makeSession('s-daily', { workspaceId: null, workspaceTitle: null, cwd: null }),
        makeSession('s-proj', {
          modeKind: 'task',
          workspaceId: 'ws-apsis',
          workspaceTitle: 'Apsis',
        }),
      ],
      characters: [
        makeCharacter('nova', '星辰', '#88c0d0'),
        makeCharacter('atlas', '流云', '#d2c5ac'),
      ],
      workspaces: [{ workspaceId: 'ws-apsis', title: 'Apsis', path: '/workspace/apsis' }],
      groupChatSnapshot: {
        indexReady: true,
        groups: [
          {
            sessionId: 'grp-lounge-1',
            title: '周末桌游客厅',
            topic: '**我的一票：先玩桌面演示...`code` [参考](https://example.com)',
            memberAgentIds: ['nova', 'atlas'],
            members: [
              { agentId: 'nova', displayName: '星辰' },
              { agentId: 'atlas', displayName: '流云' },
            ],
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      labels: makeTestLabels(),
    })

    const loungeRoom = universe.activeSessions.find(s => s.id === 'grp-lounge-1')
    expect(loungeRoom).toBeDefined()
    expect(loungeRoom?.workspaceId).toBe(ATLAS_LOUNGE_SYSTEM_ID)
    expect(loungeRoom?.workspaceName).toBe('客厅')
    expect(loungeRoom?.workspaceId).not.toBe(ATLAS_UNASSIGNED_WORKSPACE_ID)

    // Dedicated Lounge binary star exists in BOTH Partner and Workspace lenses
    const wsLoungeStar = universe.workspaceSystems.find(s => s.id === ATLAS_LOUNGE_SYSTEM_ID)
    expect(wsLoungeStar?.isLounge).toBe(true)
    expect(wsLoungeStar?.name).toBe('客厅')

    // Daily Chat contains ONLY the unassigned 1v1 session, never Lounge rooms
    const dailySessions = universe.activeSessions.filter(
      s => s.workspaceId === ATLAS_UNASSIGNED_WORKSPACE_ID,
    )
    expect(dailySessions.map(s => s.id)).toEqual(['s-daily'])

    // Preview strips raw Markdown (including unclosed `**`) and links/backticks
    expect(loungeRoom?.preview).toBe('我的一票：先玩桌面演示...code 参考')

    // Search matches Lounge room by member display names AND agent IDs
    expect(matchesAtlasSearch(loungeRoom!, '星辰')).toBe(true)
    expect(matchesAtlasSearch(loungeRoom!, '流云')).toBe(true)
    expect(matchesAtlasSearch(loungeRoom!, 'atlas')).toBe(true)
  })

  it('omits empty Lounge star when all Lounge rooms are archived and checks full UX-5 busy/presence state', () => {
    // 1) All Lounge rooms archived -> no empty Lounge star in either lens, archived room stays in Black Hole
    const allArchived = buildAtlasUniverseModel({
      sessions: [makeSession('s-1')],
      characters: [makeCharacter('nova', '星辰', '#88c0d0')],
      archivedSessionIds: new Set(['grp-archived-1']),
      groupChatSnapshot: {
        indexReady: true,
        groups: [
          {
            sessionId: 'grp-archived-1',
            title: '旧客厅',
            relay: { phase: 'speaking', thinkingAgentId: 'nova' },
          },
        ],
      },
      labels: makeTestLabels(),
    })
    expect(allArchived.partnerSystems.some(s => s.id === ATLAS_LOUNGE_SYSTEM_ID)).toBe(false)
    expect(allArchived.workspaceSystems.some(s => s.id === ATLAS_LOUNGE_SYSTEM_ID)).toBe(false)
    expect(allArchived.archivedSessions.map(s => s.id)).toContain('grp-archived-1')
    // UX6-P1-01: Archived Lounge rooms MUST still reflect authoritative busy state so delete guards protect active relays.
    expect(allArchived.archivedSessions.find(s => s.id === 'grp-archived-1')?.streaming).toBe(true)

    // Archived IDLE Lounge room reports streaming: false.
    const allArchivedIdle = buildAtlasUniverseModel({
      sessions: [],
      characters: [makeCharacter('nova', '星辰', '#88c0d0')],
      archivedSessionIds: new Set(['grp-archived-idle']),
      groupChatSnapshot: {
        indexReady: true,
        groups: [
          {
            sessionId: 'grp-archived-idle',
            title: '空闲归档客厅',
            relay: { phase: 'idle', thinkingAgentId: null, queuedAgentIds: [] },
          },
        ],
      },
      labels: makeTestLabels(),
    })
    expect(allArchivedIdle.archivedSessions.find(s => s.id === 'grp-archived-idle')?.streaming).toBe(false)

    // 2) Active room busy via UX-5 relay.phase / queuedAgentIds / pendingUserQueueSize -> busy presence
    for (const relay of [
      { phase: 'recalling' as const },
      { phase: 'compacting' as const },
      { phase: 'routing' as const },
      { phase: 'idle' as const, queuedAgentIds: ['atlas'] },
      { phase: 'idle' as const, pendingUserQueueSize: 2 },
    ]) {
      const u = buildAtlasUniverseModel({
        sessions: [],
        characters: [makeCharacter('nova', '星辰', '#88c0d0')],
        groupChatSnapshot: {
          indexReady: true,
          groups: [{ sessionId: 'grp-busy', title: '忙客厅', relay }],
        },
        labels: makeTestLabels(),
      })
      expect(u.partnerMap.get(ATLAS_LOUNGE_SYSTEM_ID)?.presence).toBe('busy')
      expect(u.workspaceMap.get(ATLAS_LOUNGE_SYSTEM_ID)?.presence).toBe('busy')
      expect(u.activeSessions.find(s => s.id === 'grp-busy')?.streaming).toBe(true)
    }

    // 3) Archived busy room does NOT pollute active Lounge star presence
    const mixed = buildAtlasUniverseModel({
      sessions: [],
      characters: [makeCharacter('nova', '星辰', '#88c0d0')],
      archivedSessionIds: new Set(['grp-arch-busy']),
      groupChatSnapshot: {
        indexReady: true,
        groups: [
          { sessionId: 'grp-active-idle', title: '空闲客厅', relay: { phase: 'idle' } },
          { sessionId: 'grp-arch-busy', title: '归档客厅', relay: { phase: 'speaking' } },
        ],
      },
      labels: makeTestLabels(),
    })
    expect(mixed.partnerMap.get(ATLAS_LOUNGE_SYSTEM_ID)?.presence).toBe('awake')
  })

  it('sanitizes Markdown previews cleanly (cap ~120 chars) and removes raw English moon detail leaks', () => {
    expect(sanitizeAtlasPreviewText('> ### 议题标题\n\n*强调* 与 `foo` 算式 2 * 3 = 6')).toBe(
      '议题标题 强调 与 foo 算式 2 * 3 = 6',
    )
    const longRaw = `**${'星图讨论'.repeat(45)}**`
    const capped = sanitizeAtlasPreviewText(longRaw)
    expect(capped.length).toBeLessThanOrEqual(120)
    expect(capped.endsWith('…')).toBe(true)
    expect(capped).not.toContain('**')

    const moons = extractSessionMoonsFromEvents({
      sessionId: 's-1',
      eventSourceSnapshot: {
        events: [
          {
            seq: 1,
            type: 'user/message',
            data: {
              content: [{ type: 'file', name: 'notes.bin' }],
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
                    text: '```html title="Card"\n<div>Hi</div>\n```',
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
              files: [{ path: 'src/demo.ts', status: 'modified', added: 0, deleted: 0 }],
            },
          },
        ],
      },
    })
    const artMoon = moons.find(m => m.type === 'artifact')
    const fileMoon = moons.find(m => m.name === 'demo.ts')
    const mediaMoon = moons.find(m => m.name === 'notes.bin')
    expect(artMoon?.detail).not.toContain('lines')
    expect(fileMoon?.detail).not.toContain('modified')
    expect(mediaMoon?.detail).not.toBe('Attachment')
  })

  it('[P2-11] classifies non-binary .svg workspace deliverables as artifact/svg moons for Option B vector preview while raster images remain image', () => {
    const moons = extractSessionMoonsFromEvents({
      sessionId: 's-svg',
      eventSourceSnapshot: {
        events: [
          {
            seq: 1,
            type: 'workspace/changes',
            data: {
              turn: 1,
              files: [
                { path: 'deliverables/presented/architecture.svg', status: 'added', added: 42, deleted: 0 },
                { path: 'deliverables/presented/preview.png', status: 'added', added: 0, deleted: 0 },
                { path: 'deliverables/presented/report.html', status: 'modified', added: 10, deleted: 2 },
              ],
            },
          },
          {
            seq: 2,
            type: 'user/message',
            data: {
              content: [
                { type: 'file', name: 'logo.svg', path: 'assets/logo.svg', mimeType: 'image/svg+xml' },
              ],
            },
          },
        ],
      },
    })

    const svgDeliverable = moons.find(m => m.filePath === 'deliverables/presented/architecture.svg')
    expect(svgDeliverable).toBeDefined()
    expect(svgDeliverable?.type).toBe('artifact')
    expect(svgDeliverable?.artifactKind).toBe('svg')
    expect(svgDeliverable?.artifactLang).toBe('svg')
    expect(svgDeliverable?.artifactEntry).toBeUndefined()
    expect(svgDeliverable?.snippet).toBeUndefined()

    const svgMedia = moons.find(m => m.filePath === 'assets/logo.svg')
    expect(svgMedia?.type).toBe('artifact')
    expect(svgMedia?.artifactKind).toBe('svg')

    const pngDeliverable = moons.find(m => m.filePath === 'deliverables/presented/preview.png')
    expect(pngDeliverable?.type).toBe('image')

    const htmlDeliverable = moons.find(m => m.filePath === 'deliverables/presented/report.html')
    expect(htmlDeliverable?.type).toBe('code')
  })
})

// ---------------------------------------------------------------------------
// 3. Theme-Aware 2D Canvas, Search Visibility, Typography & WebGL2 Fallback
// ---------------------------------------------------------------------------

describe('UX-6 Phase A — 2D Canvas Theme, Search Visibility, Typography & 2D Fallback', () => {
  it('keeps search-matched inner planets visible in Galaxy overview (P0) and searches archived sessions', () => {
    const universe = buildAtlasUniverseModel({
      sessions: [
        makeSession('s-active-match', { title: 'Nebula Shader Fix', agentId: 'nova' }),
        makeSession('s-active-other', { title: 'Unrelated Note', agentId: 'nova' }),
        makeSession('s-archived-match', {
          title: 'Nebula Legacy Archive',
          agentId: 'nova',
          archived: true,
        }),
      ],
      characters: [makeCharacter('nova', '星辰', '#88c0d0')],
      labels: makeTestLabels(),
    })

    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyPosCache, true)

    const searchIndex = buildAtlasSearchIndex(universe, 'partner', 'Nebula')
    expect(searchIndex.queryActive).toBe(true)
    expect(searchIndex.matchedSessionIds?.has('s-active-match')).toBe(true)
    expect(searchIndex.matchedSessionIds?.has('s-archived-match')).toBe(true)
    expect(searchIndex.sysMatchCounts.get(ATLAS_BLACKHOLE_ID)).toBe(1)

    const galaxyCam = computeGalaxyCam(1440)
    const plan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'partner',
      bodyPosCache,
      camBasis: computeCameraBasis(galaxyCam),
      viewportW: 1440,
      viewportH: 900,
      tier: 'galaxy',
      activeSystemId: null,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: 'Nebula',
      searchIndex,
      kuiperDepth: 50,
      timeSec: 1.0,
      moonClock: 0,
      warmRgb: [0.824, 0.773, 0.675],
    })

    // Matched active inner planet MUST NOT render at alpha = 0 in Galaxy overview
    const matchedPlanets = plan.drawList.filter(
      item => item.kind === 'body' && item.mode === 1 && item.alpha >= 0.9,
    )
    expect(matchedPlanets.length).toBeGreaterThanOrEqual(2) // active + archived match

    // Black Hole illuminates when an archived session matches search
    const bhItem = plan.drawList.find(item => item.kind === 'blackhole')
    expect(bhItem?.kind === 'blackhole' && bhItem.hover).toBeGreaterThanOrEqual(0.6)
  })

  it('shows Lounge name (never Daily Chat) for Workspace-lens Black Hole escape restore hint even when all Lounge rooms are archived', () => {
    const universe = buildAtlasUniverseModel({
      sessions: [makeSession('s-daily', { workspaceId: null, workspaceTitle: null, cwd: null })],
      characters: [makeCharacter('nova', '星辰', '#88c0d0')],
      archivedSessionIds: new Set(['grp-arch-only']),
      groupChatSnapshot: {
        indexReady: true,
        groups: [{ sessionId: 'grp-arch-only', title: '归档群聊客厅' }],
      },
      labels: makeTestLabels(),
    })

    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'workspace', bodyPosCache, true)
    const bhCam = {
      target: [...universe.blackHoleSystem.pos] as [number, number, number],
      yaw: 0.4,
      pitch: 0.5,
      dist: 36,
    }
    const plan = buildAtlasSceneFramePlanFull({
      universe,
      lens: 'workspace',
      bodyPosCache,
      camBasis: computeCameraBasis(bhCam),
      viewportW: 1360,
      viewportH: 860,
      tier: 'system',
      activeSystemId: ATLAS_BLACKHOLE_ID,
      activePlanetId: null,
      activeMoonId: null,
      hovered: null,
      hoveredDrawerId: null,
      openWindowSessionIds: new Set(),
      searchQuery: '',
      kuiperDepth: 50,
      timeSec: 1.0,
      moonClock: 0,
      warmRgb: [0.824, 0.773, 0.675],
      draggingPlanet: {
        id: 'grp-arch-only',
        isArchived: true,
        screenX: 1180,
        screenY: 160,
        pullState: 'escape',
      },
    })
    expect(plan.draggedPlanetAnchor?.escapeTargetName).toBe('客厅')
    expect(plan.draggedPlanetAnchor?.escapeTargetName).not.toBe('日常对话')
  })

  it('derives dynamic theme chrome colors, enforces >=12px computed fonts, clamps left-rail safe zone, and prevents planet/moon label overlap', () => {
    // 1) Dynamic chrome palette shifts to warm-charcoal instead of staying cool Nord blue
    const warmChrome = resolveAtlasChromePalette({
      getPropertyValue: (prop: string) => {
        const map: Record<string, string> = {
          '--apsis-p-base-bottom': '#232120',
          '--apsis-text': '#ebe9e3',
          '--apsis-text-dim': '#d4d3ce',
          '--apsis-text-muted': '#aba59d',
          '--apsis-warm': '#d2c5ac',
        }
        return map[prop] ?? ''
      },
    })
    // In warm-charcoal, iceLine R channel > B channel (warm stone, not cool Nord blue)
    expect(warmChrome.iceLine[0]).toBeGreaterThan(warmChrome.iceLine[2])
    // cssColorToRgb01 ignores non-rgb `color-mix(...)` cleanly and returns fallback
    expect(cssColorToRgb01('color-mix(in srgb, #fff 50%, transparent)', [0.1, 0.2, 0.3])).toEqual([
      0.1, 0.2, 0.3,
    ])

    // 2) Live DOM theme + computed `--apsis-font-sans`
    const dom = createInteractiveDom({
      computedStyleProps: {
        '--apsis-p-base': '#2a2826',
        '--apsis-text': '#ebe9e3',
        '--apsis-text-muted': '#aba59d',
        '--apsis-font-sans': '"Noto Sans SC", "Inter", sans-serif',
        '--apsis-font-mono': '"JetBrains Mono", monospace',
      },
    })
    activeCleanup = dom.cleanup
    dom.doc.documentElement.setAttribute('data-apsis-theme', 'warm-charcoal')
    const liveTheme = readLiveAtlasCanvasTheme(dom.doc.documentElement)
    expect(liveTheme.fontSans).toContain('Noto Sans SC')
    expect(liveTheme.chrome.iceLine[0]).toBeGreaterThan(liveTheme.chrome.iceLine[2])

    // 3) Render 2D HUD: verify min 12px font, `--apsis-font-sans`, leftSafePx >= 72, and moon vs planet title vertical clearance
    const universe = buildAtlasUniverseModel({
      sessions: [
        makeSession('s-p', { title: 'Focused Planet', agentId: 'nova' }),
      ],
      characters: [makeCharacter('nova', '星辰', '#88c0d0')],
      moonsBySessionId: new Map([
        [
          's-p',
          [
            {
              id: 'm-img',
              sessionId: 's-p',
              type: 'image',
              name: 'image.png',
              detail: 'image/png',
            },
          ],
        ],
      ]),
      labels: makeTestLabels(),
    })
    const bodyPosCache = new Map<string, AtlasBodyOrbitState>()
    assignSystemOrbits(universe, 'partner', bodyPosCache, true)
    const cam = computeGalaxyCam(1360)
    const camBasis = computeCameraBasis(cam)
    const focusedSession = universe.activeSessions[0]!
    const body = bodyPosCache.get('s-p')!
    const moon = body.moons[0]!

    // Construct a stress plan: star near left edge (x = 18) AND moon sitting right on the focused planet title!
    const planetY = 400
    const planetTitleY = planetY + 36
    const stressPlan = {
      drawList: [],
      dustInstances: [],
      hitTargets: [],
      sysProjMap: new Map([
        [
          'nova',
          { visible: true, onScreen: true, x: 18, y: 200, ndcX: -0.97, ndcY: 0.5, vz: 200, pxPerUnit: 1 },
        ],
      ]),
      sysPxRadiusMap: new Map([['nova', 36]]),
      sysSessionCounts: new Map([['nova', 1]]),
      sysMatchCounts: new Map<string, number>(),
      draggedPlanetAnchor: null,
      activePlanetsProj: [
        {
          s: focusedSession,
          c: body,
          pr: { visible: true, onScreen: true, x: 400, y: planetY, ndcX: 0, ndcY: 0, vz: 10, pxPerUnit: 20 },
          pxR: 60,
          matched: true,
          sysReveal: 1,
          hasOpenWin: false,
        },
      ],
      kuiperLabels: [],
      activeMoonsProj: [
        {
          m: moon,
          pr: { visible: true, onScreen: true, x: 400, y: planetTitleY, ndcX: 0, ndcY: 0, vz: 9.8, pxPerUnit: 20 },
          parentPos: [body.x, body.y, body.z] as const,
          reveal: 1,
        },
      ],
      archivedProj: [],
    }

    const drawnTexts: Array<{ readonly text: string; readonly x: number; readonly y: number; readonly font: string }> = []
    let curFont = ''
    const mockCtx = {
      canvas: dom.doc.documentElement,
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
      fillRect: vi.fn(),
      setLineDash: vi.fn(),
      measureText: (txt: string) => ({ width: txt.length * 7 }),
      strokeText: () => {},
      fillText: (text: string, x: number, y: number) => {
        drawnTexts.push({ text, x, y, font: curFont })
      },
      get font() {
        return curFont
      },
      set font(v: string) {
        curFont = v
      },
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D

    renderAtlasHud2D({
      ctx: mockCtx,
      dpr: 1,
      viewportW: 1360,
      viewportH: 860,
      plan: stressPlan,
      universe,
      lens: 'partner',
      bodyPosCache,
      cam,
      camBasis,
      tier: 'planet',
      activeSystemId: 'nova',
      activePlanetId: 's-p',
      hovered: null,
      draggingPlanet: null,
      searchQuery: '',
      morphFlash: 0,
      timeSec: 1,
      warmRgb: [0.82, 0.77, 0.67],
      skipOrbitRings: true,
      labels: {
        archivedSub: c => `${c}`,
        sessionSub: c => `${c}`,
        systemCenterArchived: n => n,
        systemCenterSessions: n => n,
        kuiperBeltTag: c => `${c}`,
        clusterName: c => ({ name: `${c}`, detail: '' }),
      },
    })

    expect(drawnTexts.length).toBeGreaterThanOrEqual(2)
    for (const item of drawnTexts) {
      // Every canvas label enforces >= 12px and uses computed Noto Sans SC stack
      const pxMatch = /(\d+(?:\.\d+)?)px/.exec(item.font)
      expect(Number(pxMatch?.[1])).toBeGreaterThanOrEqual(12)
      expect(item.font).toContain('Noto Sans SC')
      // Left rail safe zone clamp
      expect(item.x).toBeGreaterThanOrEqual(72)
    }

    // Moon `image.png` and planet title MUST NOT overlap vertically
    const planetTitle = drawnTexts.find(t => t.text.startsWith('Focused Planet'))
    const moonLabel = drawnTexts.find(t => t.text === 'image.png')
    expect(planetTitle).toBeDefined()
    expect(moonLabel).toBeDefined()
    const verticalGap = Math.abs(moonLabel!.y - planetTitle!.y)
    const horizontalOverlap =
      moonLabel!.x < planetTitle!.x + planetTitle!.text.length * 7 + 4 &&
      moonLabel!.x + moonLabel!.text.length * 7 + 4 > planetTitle!.x
    if (horizontalOverlap) {
      expect(verticalGap).toBeGreaterThanOrEqual(14)
    }

    // Orbit segments use theme-aware chrome palette (warm-charcoal iceLine R > B)
    const segBuf = new Float32Array(2048 * 12)
    const segCount = buildAtlasOrbitSegments(
      {
        viewportW: 1360,
        viewportH: 860,
        plan: stressPlan,
        universe,
        lens: 'partner',
        bodyPosCache,
        cam,
        camBasis,
        tier: 'galaxy',
        activeSystemId: null,
        activePlanetId: null,
        hovered: null,
        warmRgb: [0.82, 0.77, 0.67],
        chromePalette: warmChrome,
      },
      segBuf,
    )
    expect(segCount).toBeGreaterThan(0)
    expect(segBuf[4]).toBeGreaterThan(segBuf[6]!)
  })

  it('skips bottom-right localized edge portal in renderAtlasFallback2D to prevent double-blackhole overlap', () => {
    const cam = computeGalaxyCam(1360)
    const camBasis = computeCameraBasis(cam)
    const portalItem = computeEdgePortalDrawItem({
      camBasis,
      viewportW: 1360,
      viewportH: 860,
      reveal: 1,
      pull: 0.5,
      danger: 0,
    })
    const ellipseSpy = vi.fn()
    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      ellipse: ellipseSpy,
      stroke: vi.fn(),
      fill: vi.fn(),
      setLineDash: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D

    renderAtlasFallback2D(
      mockCtx,
      {
        pixelWidth: 1360,
        pixelHeight: 860,
        cssWidth: 1360,
        cssHeight: 860,
        camBasis,
        skyPalette: resolveAtlasSkyPalette('warm-charcoal'),
        baseRgb: [0.16, 0.15, 0.14],
        warmRgb: [0.82, 0.77, 0.67],
        timeSec: 1,
        reducedMotion: false,
        bhPull: 0,
        bhDanger: 0,
        drawList: [portalItem],
        dustInstances: [],
      },
      1,
    )
    // Corner portal item (`localBasis !== undefined`) MUST NOT draw over CSS `.edgePortal`
    expect(ellipseSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 4. UX-5 Bridge, Delete Modal & FLIP Precision
// ---------------------------------------------------------------------------

describe('UX-6 Phase A — Bridge Alignment, Lounge Delete Modal & FLIP Precision', () => {
  it('enforces groupChatReady indexReady === true & persistenceConnected !== false, frameless topInsetPx, and CSS-aligned leftInsetPx [P2-02]', () => {
    expect(resolveAtlasGroupChatReady(false, null)).toBe(true)
    expect(resolveAtlasGroupChatReady(true, null)).toBe(false)
    expect(resolveAtlasGroupChatReady(true, { groups: [] })).toBe(false)
    expect(resolveAtlasGroupChatReady(true, { groups: [], indexReady: false })).toBe(false)
    expect(
      resolveAtlasGroupChatReady(true, {
        groups: [],
        indexReady: true,
        persistenceConnected: false,
      }),
    ).toBe(false)
    expect(
      resolveAtlasGroupChatReady(true, {
        groups: [],
        indexReady: true,
        persistenceConnected: true,
      }),
    ).toBe(true)
    expect(resolveAtlasGroupChatReady(true, { groups: [], indexReady: true })).toBe(true)

    expect(resolveAtlasLeftInsetPx(true)).toBe(364)
    expect(resolveAtlasLeftInsetPx(false)).toBe(80)

    const dom = createInteractiveDom({
      computedStyleProps: {
        '--apsis-titlebar-h': '36px',
        '--apsis-atlas-hud-top': '44px',
        '--apsis-space-4': '16px',
      },
    })
    activeCleanup = dom.cleanup
    expect(readAtlasTopInsetPx(dom.doc.documentElement)).toBe(28)
  })

  it('wires Lounge permanent deletion and nearest-ancestor data-apsis-theme in ApsisAtlasDeleteModal', async () => {
    const dom = createInteractiveDom()
    activeCleanup = dom.cleanup
    dom.doc.documentElement.setAttribute('data-apsis-theme', 'nord')
    const scopedHost = dom.doc.createElement('div')
    scopedHost.setAttribute('data-apsis-theme', 'warm-charcoal')
    dom.container.appendChild(scopedHost)

    activeRoot = createRoot(scopedHost as unknown as Element)
    const deleteLoungeRoom = vi.fn().mockResolvedValue(undefined)
    const previewDeleteSession = vi.fn()
    const deleteSession = vi.fn()
    const onDeleted = vi.fn()
    const onClose = vi.fn()

    const loungeSession: AtlasSessionNode = {
      id: 'grp-lounge-delete',
      title: '测试群聊客厅',
      partnerId: ATLAS_LOUNGE_SYSTEM_ID,
      partnerName: '客厅',
      partnerColor: '#d2c5ac',
      workspaceId: ATLAS_LOUNGE_SYSTEM_ID,
      workspaceName: '客厅',
      cwd: null,
      updatedAt: Date.now(),
      updatedMinutes: 2,
      pinned: false,
      streaming: false,
      archived: false,
      blank: false,
      isFork: false,
      isGroup: true,
      isTrigger: false,
      hasUnreadTrigger: false,
      preview: '',
      participants: ['nova', 'atlas'],
      moons: [],
    }

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: loungeSession,
          previewDeleteSession,
          deleteSession,
          deleteLoungeRoom,
          onDeleted,
          onClose,
          portalDialog: true,
          t: tZh,
        }),
      )
    })

    // Nearest themed ancestor `warm-charcoal` takes precedence over root `nord`
    const modalEl = dom.doc.body.querySelector('[data-apsis-atlas-delete-modal="true"]')
    expect(modalEl?.getAttribute('data-apsis-theme')).toBe('warm-charcoal')
    expect(previewDeleteSession).not.toHaveBeenCalled()

    const confirmBtn = modalEl?.querySelector('[data-atlas-delete-confirm="true"]')
    expect(confirmBtn?.disabled).toBe(false)

    await act(async () => {
      confirmBtn!.click()
    })
    expect(deleteLoungeRoom).toHaveBeenCalledWith('grp-lounge-delete')
    expect(deleteSession).not.toHaveBeenCalled()
    expect(onDeleted).toHaveBeenCalledWith('grp-lounge-delete')
    expect(onClose).toHaveBeenCalledTimes(1)

    // Streaming Lounge room stays protected (confirm disabled)
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: { ...loungeSession, streaming: true },
          deleteLoungeRoom,
          onClose: vi.fn(),
          portalDialog: true,
          t: tZh,
        }),
      )
    })
    const streamingConfirm = dom.doc.body.querySelector('[data-atlas-delete-confirm="true"]')
    expect(streamingConfirm?.disabled).toBe(true)
  })

  it('aligns ApsisSpatialBridge atlasBridge (archive guards, deleteLoungeRoom, Atlas Lounge rail fly-to, live window layout shrink)', async () => {
    const dom = createInteractiveDom({
      computedStyleProps: {
        '--apsis-titlebar-h': '36px',
        '--apsis-atlas-hud-top': '44px',
        '--apsis-space-4': '16px',
      },
    })
    activeCleanup = dom.cleanup

    const archiveSessionSpy = vi.fn().mockResolvedValue(undefined)
    const deleteRoomSpy = vi.fn().mockResolvedValue(undefined)
    const selectRoomSpy = vi.fn().mockResolvedValue(undefined)
    const notifySpy = vi.fn()

    let groupSnap = {
      indexReady: false,
      groups: [
        {
          sessionId: 'grp-busy',
          title: '忙客厅',
          relay: { phase: 'recalling' as const },
        },
        {
          sessionId: 'grp-idle-active',
          title: '空闲活跃客厅',
          relay: { phase: 'idle' as const },
        },
        {
          sessionId: 'grp-idle-next',
          title: '下一间客厅',
          relay: { phase: 'idle' as const },
        },
      ],
    }
    const groupListeners = new Set<() => void>()
    const groupStore = {
      getSnapshot: () => groupSnap,
      subscribe: (fn: () => void) => {
        groupListeners.add(fn)
        return () => groupListeners.delete(fn)
      },
    }

    const sessionsSnap = {
      phase: 'ready',
      ids: ['s-live', 's-idle'],
      byId: {
        's-live': { id: 's-live', title: 'Live Chat', running: true },
        's-idle': { id: 's-idle', title: 'Idle Chat', running: false },
      },
    }
    const sessionsStore = {
      getSnapshot: () => sessionsSnap,
      subscribe: () => () => {},
    }
    const workspacesSnap = { phase: 'ready', items: [], archivedSessionIds: [] as string[] }
    const workspacesStore = {
      getSnapshot: () => workspacesSnap,
      subscribe: () => () => {},
    }

    const ctx = {
      get(name: string) {
        if (name === 'sessions') return { list: sessionsStore, refresh: vi.fn().mockResolvedValue(undefined) }
        if (name === 'workspaces') return { list: workspacesStore, archiveSession: archiveSessionSpy }
        if (name === 'uiWorkspace') return { archiveSession: archiveSessionSpy }
        if (name === 'apsisGroupChatClient') return { store: groupStore, deleteGroup: deleteRoomSpy }
        if (name === 'contextMenus') return { notify: notifySpy }
        return undefined
      },
    }

    const layoutStore = createApsisLayoutStore({ spatialRailEnabled: true })
    layoutStore.setPosture('atlas')

    let latestBridge: SpatialShellBridgeResult | null = null
    function Harness() {
      const shellRef = useRef<HTMLDivElement | null>(dom.container as unknown as HTMLDivElement)
      const bridge = useSpatialShellBridge({
        ctx,
        layoutStore,
        layout: { selectPanel: vi.fn() },
        activePanelId: null,
        posture: layoutStore.getState().posture,
        drawerPinned: false,
        floatingDrawerOpen: false,
        shellRef,
        activeLoungeRoomId: 'grp-idle-active',
        loungeAdapter: {
          deleteRoom: deleteRoomSpy,
          selectRoom: selectRoomSpy,
        } as never,
        t: tZh,
      })
      latestBridge = bridge
      return createElement('div', null, bridge.railContent)
    }

    activeRoot = createRoot(dom.container as unknown as Element)
    await act(async () => {
      activeRoot!.render(createElement(Harness))
    })

    // 1) groupChatReady stays false while indexReady === false
    expect(latestBridge!.atlasBridge.catalogReady.groupChatReady).toBe(false)

    // Flip indexReady -> true
    await act(async () => {
      groupSnap = { ...groupSnap, indexReady: true }
      for (const fn of groupListeners) fn()
    })
    expect(latestBridge!.atlasBridge.catalogReady.groupChatReady).toBe(true)

    // 2) Archive guard blocks busy Lounge room & live single-chat session
    await expect(latestBridge!.atlasBridge.onArchiveSession('grp-busy')).rejects.toThrow()
    await expect(latestBridge!.atlasBridge.onArchiveSession('s-live')).rejects.toThrow()
    expect(archiveSessionSpy).not.toHaveBeenCalled()

    // Idle Lounge room routes through handleArchiveLoungeRoom (archives AND switches active room!)
    await act(async () => {
      await latestBridge!.atlasBridge.onArchiveSession('grp-idle-active')
    })
    expect(archiveSessionSpy).toHaveBeenCalledWith('grp-idle-active')
    expect(selectRoomSpy).toHaveBeenCalledTimes(1)
    expect(selectRoomSpy).not.toHaveBeenCalledWith('grp-idle-active')

    // Idle single-chat archives cleanly
    await act(async () => {
      await latestBridge!.atlasBridge.onArchiveSession('s-idle')
    })
    expect(archiveSessionSpy).toHaveBeenCalledWith('s-idle')

    // 3) deleteLoungeRoom exposed and wired
    await act(async () => {
      await latestBridge!.atlasBridge.deleteLoungeRoom('grp-idle-next')
    })
    expect(deleteRoomSpy).toHaveBeenCalledWith('grp-idle-next')

    // 4) Clicking Lounge in left rail while in Atlas flies camera to Lounge star (stays in Atlas)
    const loungeRailBtn = dom.container.querySelector('[data-apsis-rail-id="lounge"]')
    expect(loungeRailBtn).not.toBeNull()
    await act(async () => {
      loungeRailBtn!.click()
    })
    expect(layoutStore.getState().posture).toBe('atlas')
    expect(latestBridge!.atlasBridge.navigationCommand?.kind).toBe('fly-system')
    expect(latestBridge!.atlasBridge.navigationCommand?.targetId).toBe(ATLAS_LOUNGE_SYSTEM_ID)

    // 5) Live window layout getter overrides stale sessionStorage + respects frameless topInsetPx
    const liveWinLayout = openOrFocusAtlasWindow(createInitialWindowsLayout(), 's-idle', {
      width: 1360,
      height: 860,
      leftInsetPx: 80,
      topInsetPx: 28,
    }).state
    const customLayout = {
      ...liveWinLayout,
      windows: liveWinLayout.windows.map(w => ({ ...w, x: 512, y: 120, w: 460, h: 520 })),
    }
    latestBridge!.atlasBridge.registerLiveWindowsLayoutGetter(() => customLayout)
    await act(async () => {
      latestBridge!.atlasBridge.onMinimizeToAtlas({
        sessionId: 's-idle',
        isGroup: false,
        title: 'Idle Chat',
      })
    })
    expect(latestBridge!.atlasTransition?.direction).toBe('shrink')
    expect(latestBridge!.atlasTransition?.targetRect).toEqual({
      left: 512,
      top: 120,
      width: 460,
      height: 520,
    })
  })

  it('uses uniform scale + clipPath inset on Expand FLIP so narrow floating window prose never squishes horizontally', async () => {
    const dom = createInteractiveDom({ withWaapi: true })
    activeCleanup = dom.cleanup

    const store = createApsisLayoutStore({ spatialRailEnabled: true })
    store.setAppWidth(1360)
    const geometry = resolveShellGeometry(store.getState())

    activeRoot = createRoot(dom.container as unknown as Element)
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisShellView, {
          geometry,
          posture: 'focus',
          drawerOpen: false,
          railContent: createElement('div'),
          mainContent: createElement('div', null, 'Prose'),
          rightbarContent: createElement('div'),
          atlasContent: createElement('div'),
          atlasTransition: {
            seq: 1,
            direction: 'expand',
            sessionId: 's-1',
            isGroup: false,
            sourceRect: { left: 920, top: 72, width: 380, height: 680 },
            targetRect: { left: 0, top: 0, width: 1360, height: 860 },
            title: 'Session Alpha',
          },
          onAtlasTransitionComplete: vi.fn(),
        }),
      )
    })

    const mainAnim = dom.waapiCalls.find(
      c => c.el.getAttribute('data-apsis-slot') === 'main',
    )
    expect(mainAnim).toBeDefined()
    const fromKf = mainAnim!.keyframes[0]!
    const tf = String(fromKf.transform ?? '')
    // Uniform single-argument scale (no comma inside scale(...))
    expect(tf).toMatch(/scale\(\d+\.\d+\)/)
    expect(tf).not.toMatch(/scale\([^)]*,/)
    expect(String(fromKf.clipPath ?? '')).toContain('inset(')
  })

  it('[UX6-P1-01, P2-02, P2-04, P2-10] blocks busy Lounge deletion authoritatively, revokes staged attachment blobs on delete, and opens Lounge drawer when Atlas Lounge is empty', async () => {
    const dom = createInteractiveDom()
    activeCleanup = dom.cleanup

    const deleteRoomSpy = vi.fn().mockResolvedValue(undefined)
    const draftStore = createApsisDraftStore()
    const revokeSpy = vi.fn()
    const prevUrl = (globalThis as Record<string, unknown>).URL
    ;(globalThis as Record<string, unknown>).URL = { revokeObjectURL: revokeSpy }

    let groupSnap: {
      indexReady: boolean
      persistenceConnected: boolean
      groups: Array<{
        sessionId: string
        title: string
        relay?: {
          phase?: 'idle' | 'speaking' | 'recalling' | 'thinking' | 'compacting'
          thinkingAgentId?: string | null
          activeAttemptId?: string | null
          queuedAgentIds?: readonly string[]
          pendingUserQueueSize?: number
        }
      }>
    } = {
      indexReady: true,
      persistenceConnected: false,
      groups: [
        { sessionId: 'grp-busy-phase', title: 'Speaking Room', relay: { phase: 'speaking' } },
        { sessionId: 'grp-busy-queue', title: 'Queued Room', relay: { phase: 'idle', queuedAgentIds: ['atlas'] } },
        { sessionId: 'grp-busy-pending', title: 'Pending User Queue', relay: { phase: 'idle', pendingUserQueueSize: 1 } },
        { sessionId: 'grp-host-running', title: 'Host Running Room', relay: { phase: 'idle' } },
        { sessionId: 'grp-clean-delete', title: 'Idle Room', relay: { phase: 'idle' } },
      ],
    }
    const groupListeners = new Set<() => void>()
    const groupStore = {
      getSnapshot: () => groupSnap,
      subscribe: (fn: () => void) => {
        groupListeners.add(fn)
        return () => groupListeners.delete(fn)
      },
    }

    const sessionsSnap = {
      phase: 'ready',
      ids: ['grp-host-running'],
      byId: {
        'grp-host-running': { id: 'grp-host-running', title: 'Host Running Room', running: true },
      },
    }
    const workspacesSnap = { phase: 'ready', items: [], archivedSessionIds: [] as string[] }

    const ctx = {
      get(name: string) {
        if (name === 'sessions') {
          return {
            list: { getSnapshot: () => sessionsSnap, subscribe: () => () => {} },
            refresh: vi.fn().mockResolvedValue(undefined),
          }
        }
        if (name === 'workspaces') {
          return {
            list: { getSnapshot: () => workspacesSnap, subscribe: () => () => {} },
          }
        }
        if (name === 'apsisGroupChatClient') {
          return { store: groupStore, deleteGroup: deleteRoomSpy }
        }
        return undefined
      },
    }

    const layoutStore = createApsisLayoutStore({ spatialRailEnabled: true })
    layoutStore.setPosture('atlas')

    let latestBridge: SpatialShellBridgeResult | null = null
    function Harness() {
      const shellRef = useRef<HTMLDivElement | null>(dom.container as unknown as HTMLDivElement)
      const bridge = useSpatialShellBridge({
        ctx,
        layoutStore,
        layout: { selectPanel: vi.fn() },
        activePanelId: null,
        posture: layoutStore.getState().posture,
        drawerPinned: false,
        floatingDrawerOpen: layoutStore.getState().floatingDrawerOpen,
        shellRef,
        draftStore,
        loungeAdapter: {
          deleteRoom: deleteRoomSpy,
        } as never,
        t: tZh,
      })
      latestBridge = bridge
      return createElement('div', null, bridge.railContent)
    }

    try {
      activeRoot = createRoot(dom.container as unknown as Element)
      await act(async () => {
        activeRoot!.render(createElement(Harness))
      })

      // P2-02: Even with indexReady: true, persistenceConnected: false keeps groupChatReady === false!
      expect(latestBridge!.atlasBridge.catalogReady.groupChatReady).toBe(false)

      // P2-10 (not ready yet): Clicking Lounge in Atlas STILL dispatches fly-system so Star Atlas holds it until ready.
      const loungeRailBtn = dom.container.querySelector('[data-apsis-rail-id="lounge"]')!
      expect(loungeRailBtn).not.toBeNull()
      await act(async () => {
        loungeRailBtn.click()
      })
      expect(latestBridge!.atlasBridge.navigationCommand?.kind).toBe('fly-system')
      expect(latestBridge!.atlasBridge.navigationCommand?.targetId).toBe(ATLAS_LOUNGE_SYSTEM_ID)

      // Flip persistenceConnected -> true
      await act(async () => {
        groupSnap = { ...groupSnap, persistenceConnected: true }
        for (const fn of groupListeners) fn()
      })
      expect(latestBridge!.atlasBridge.catalogReady.groupChatReady).toBe(true)

      // UX6-P1-01: Live authoritative busy check rejects deleteLoungeRoom across ALL busy conditions without calling deleteRoom!
      for (const busyId of ['grp-busy-phase', 'grp-busy-queue', 'grp-busy-pending', 'grp-host-running']) {
        await expect(latestBridge!.atlasBridge.deleteLoungeRoom(busyId)).rejects.toThrow()
      }
      expect(deleteRoomSpy).not.toHaveBeenCalled()

      // P2-04: Deleting idle unmounted Lounge room clears text draft AND staged attachments AND revokes Blob URLs!
      act(() => {
        draftStore.setLoungeDraft('grp-clean-delete', 'Unsent draft text')
        setStagedLoungeAttachments(draftStore, 'grp-clean-delete', [
          {
            id: 'att-blob-1',
            kind: 'image',
            name: 'draft.png',
            mimeType: 'image/png',
            sizeBytes: 64,
            dataBase64: 'iVBORw0KGgo=',
            previewUrl: 'blob:apsis-test/deleted-room-img',
          },
        ])
      })
      await act(async () => {
        await latestBridge!.atlasBridge.deleteLoungeRoom('grp-clean-delete')
      })
      expect(deleteRoomSpy).toHaveBeenCalledWith('grp-clean-delete')
      expect(draftStore.getLoungeDraft('grp-clean-delete')).toBe('')
      expect(getStagedLoungeAttachments(draftStore, 'grp-clean-delete')).toEqual([])
      expect(revokeSpy).toHaveBeenCalledWith('blob:apsis-test/deleted-room-img')

      // P2-10 (ready + 0 active non-archived Lounge rooms): Clicking Lounge in Atlas opens Lounge drawer instead of no-op fly!
      const prevNavSeq = latestBridge!.atlasBridge.navigationCommand?.seq ?? 0
      await act(async () => {
        groupSnap = { indexReady: true, persistenceConnected: true, groups: [] }
        for (const fn of groupListeners) fn()
      })
      expect(layoutStore.getState().floatingDrawerOpen).toBe(false)
      await act(async () => {
        loungeRailBtn.click()
      })
      expect(layoutStore.getState().floatingDrawerOpen).toBe(true)
      expect(latestBridge!.atlasBridge.navigationCommand?.seq ?? 0).toBe(prevNavSeq)

      // P2-10 (all existing Lounge rooms are archived -> still 0 active rooms -> opens Lounge drawer instead of no-op fly!)
      act(() => {
        layoutStore.setFloatingDrawerOpen(false)
      })
      workspacesSnap.archivedSessionIds.push('grp-only-archived')
      await act(async () => {
        groupSnap = {
          indexReady: true,
          persistenceConnected: true,
          groups: [{ sessionId: 'grp-only-archived', title: 'Archived Only', relay: { phase: 'idle' } }],
        }
        for (const fn of groupListeners) fn()
      })
      await act(async () => {
        loungeRailBtn.click()
      })
      expect(layoutStore.getState().floatingDrawerOpen).toBe(true)
      expect(latestBridge!.atlasBridge.navigationCommand?.seq ?? 0).toBe(prevNavSeq)
    } finally {
      ;(globalThis as Record<string, unknown>).URL = prevUrl
    }
  })
})
