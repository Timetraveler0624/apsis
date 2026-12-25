import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  createApsisDraftStore,
  APSIS_DRAFTS_STORAGE_KEY,
  APSIS_HOME_DRAFT_STORAGE_PREFIX,
  APSIS_LOUNGE_DRAFT_STORAGE_PREFIX,
  MAX_DRAFT_CHARS,
  buildHomeDraftKey,
  clampDraftText,
  ApsisWorkspaceDeleteModal,
  type StorageLike,
} from '../src/client/navigation/index.js'
import {
  isSafeAvatarUrl,
  isSafeLocalAvatarSrc,
  sanitizeAvatarUrl,
} from '../src/client/shared/avatar-utils.js'
import { sanitizeMarkdownUrl } from '../src/client/artifacts/markdown-lite.js'
import {
  createArtifactStore,
  resolveSessionPresentedFiles,
  type ArtifactStore,
} from '../src/client/artifacts/scanner.js'
import { registerArtifactStoreForCleanup } from '../src/client/artifacts/register-artifacts.js'
import {
  aggregateActiveSkills,
  extractChangedFilesFromDeliverables,
  normalizeChangedFiles,
  parseHostChangesSummary,
} from '../src/client/wing/wing-model.js'
import {
  MAX_CONCURRENT_CHANGES_SUMMARY_FETCHES,
  useChangedFilesState,
} from '../src/client/wing/session-panel-data.js'
import { FileRows } from '../src/client/wing/SessionPanelRows.js'
import {
  createApsisLayoutStore,
  type HostObservable,
} from '../src/client/shell/layout-store.js'
import {
  attachApprovalKeyboardBridge,
  useSpatialShellBridge,
  type SpatialShellContextLike,
} from '../src/client/shell/ApsisSpatialBridge.js'
import {
  resolvePageAmbientPalette,
  sampleAmbientColor,
} from '../src/client/shell/ambient/palettes.js'
import {
  readApsisClients,
  type ApsisAgentProfileSnapshotLike,
  type ApsisCoreInfraClientLike,
  type ApsisMemorySnapshotLike,
  type ApsisTopicAvailability,
} from '../src/client/chat/apsis-stores.js'
import {
  resetMotionLevelForTest,
  setMotionLevel,
} from '../src/client/motion/index.js'
import { ApsisBorderBeam } from '../src/client/fx/ApsisBorderBeam.js'

const tZh = createShellTranslator('zh')

// ---------------------------------------------------------------------------
// Minimal Pure-Node DOM Harness
// ---------------------------------------------------------------------------

interface MutableStore<T> extends HostObservable<T> {
  set(next: T): void
  listenerCount(): number
}

function createMutableStore<T>(initial: T): MutableStore<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      value = next
      for (const fn of [...listeners]) fn()
    },
    listenerCount: () => listeners.size,
  }
}

function createMemoryStorage(initial?: Record<string, string>): StorageLike & {
  readonly data: Map<string, string>
  readonly length: number
  key(index: number): string | null
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    data,
    get length() {
      return data.size
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null
    },
    getItem(key: string) {
      return data.get(key) ?? null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
    removeItem(key: string) {
      data.delete(key)
    },
  }
}

function createMinimalDom(options?: {
  readonly reducedMotion?: boolean
  readonly cssVars?: Readonly<Record<string, string>>
  readonly manualRaf?: boolean
}) {
  let activeElement: FakeElement | null = null
  const winListeners = new Map<string, Set<(evt: unknown) => void>>()
  const docListeners = new Map<string, Set<(evt: unknown) => void>>()
  const rafQueue = new Map<number, (ts: number) => void>()
  let nextRafId = 1
  const observers = new Set<FakeMutationObserver>()

  class FakeShadowRoot {}
  class FakeIFrameElement {}

  class FakeElement {
    readonly nodeType = 1
    readonly tagName: string
    readonly childNodes: (FakeElement | FakeText)[] = []
    parentNode: FakeElement | null = null
    isConnected = true
    readonly style: Record<string, unknown> = {
      setProperty(k: string, v: string) {
        this[k] = v
      },
      removeProperty(k: string) {
        delete this[k]
        return ''
      },
    }
    private readonly attrs = new Map<string, string>()
    disabled = false
    tabIndex = 0
    rect: { left: number; top: number; width: number; height: number; right: number; bottom: number } = {
      left: 100,
      top: 100,
      width: 32,
      height: 32,
      right: 132,
      bottom: 132,
    }
    rectReads = 0
    focusCalls = 0
    private readonly elListeners = new Map<string, Set<(evt: unknown) => void>>()

    constructor(tag: string) {
      this.tagName = tag.toUpperCase()
    }

    get parentElement(): FakeElement | null {
      return this.parentNode
    }

    get firstChild(): FakeElement | FakeText | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeElement | FakeText | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
    }

    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
    }

    get textContent(): string {
      return this.childNodes.map(c => c.textContent).join('')
    }

    set textContent(val: string) {
      this.childNodes.length = 0
      if (val) this.appendChild(new FakeText(val))
    }

    get className(): string {
      return this.getAttribute('class') ?? ''
    }

    set className(val: string) {
      this.setAttribute('class', val)
    }

    get ownerDocument() {
      return doc
    }

    getBoundingClientRect() {
      this.rectReads += 1
      return this.rect
    }

    focus() {
      this.focusCalls += 1
      activeElement = this
    }

    blur() {
      if (activeElement === this) activeElement = null
    }

    click() {
      if (this.disabled) return
      const evt = {
        type: 'click',
        target: this,
        currentTarget: this,
        bubbles: true,
        defaultPrevented: false,
        preventDefault() {
          evt.defaultPrevented = true
        },
        stopPropagation() {},
      }
      this.dispatchEvent(evt)
    }

    addEventListener(type: string, fn: (evt: unknown) => void) {
      let set = this.elListeners.get(type)
      if (!set) {
        set = new Set()
        this.elListeners.set(type, set)
      }
      set.add(fn)
    }

    removeEventListener(type: string, fn: (evt: unknown) => void) {
      this.elListeners.get(type)?.delete(fn)
    }

    dispatchEvent(evt: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean }) {
      const target = evt.target ?? this
      let cursor: FakeElement | null = this
      while (cursor) {
        const set = cursor.elListeners.get(evt.type)
        if (set) {
          for (const fn of [...set]) {
            fn({ ...evt, target, currentTarget: cursor })
          }
        }
        const propsKey = Object.keys(cursor).find(k => k.startsWith('__reactProps$'))
        if (propsKey && evt.type === 'click') {
          const onClick = (cursor as unknown as Record<string, { onClick?: (e: unknown) => void }>)[propsKey]?.onClick
          if (typeof onClick === 'function') onClick({ ...evt, target, currentTarget: cursor })
        }
        if (!evt.bubbles) break
        cursor = cursor.parentNode
      }
      return true
    }

    setAttribute(name: string, value: string) {
      const str = String(value)
      this.attrs.set(name, str)
      if (name === 'disabled') this.disabled = true
      if (name === 'tabindex') this.tabIndex = Number(str)
      notifyObservers({ type: 'attributes', target: this, attributeName: name, addedNodes: [], removedNodes: [] })
    }

    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null
    }

    hasAttribute(name: string): boolean {
      return this.attrs.has(name)
    }

    removeAttribute(name: string) {
      this.attrs.delete(name)
      if (name === 'disabled') this.disabled = false
      notifyObservers({ type: 'attributes', target: this, attributeName: name, addedNodes: [], removedNodes: [] })
    }

    appendChild<T extends FakeElement | FakeText>(node: T): T {
      if (node.parentNode) {
        const prevIdx = node.parentNode.childNodes.indexOf(node)
        if (prevIdx >= 0) node.parentNode.childNodes.splice(prevIdx, 1)
      }
      node.parentNode = this
      if (node instanceof FakeElement) node.isConnected = this.isConnected
      this.childNodes.push(node)
      notifyObservers({ type: 'childList', target: this, addedNodes: [node], removedNodes: [] })
      return node
    }

    insertBefore<T extends FakeElement | FakeText>(node: T, ref: FakeElement | FakeText | null): T {
      if (!ref) return this.appendChild(node)
      if (node.parentNode) {
        const prevIdx = node.parentNode.childNodes.indexOf(node)
        if (prevIdx >= 0) node.parentNode.childNodes.splice(prevIdx, 1)
      }
      const idx = this.childNodes.indexOf(ref)
      node.parentNode = this
      if (node instanceof FakeElement) node.isConnected = this.isConnected
      if (idx >= 0) this.childNodes.splice(idx, 0, node)
      else this.childNodes.push(node)
      notifyObservers({ type: 'childList', target: this, addedNodes: [node], removedNodes: [] })
      return node
    }

    removeChild<T extends FakeElement | FakeText>(node: T): T {
      const idx = this.childNodes.indexOf(node)
      if (idx >= 0) this.childNodes.splice(idx, 1)
      node.parentNode = null
      if (node instanceof FakeElement) node.isConnected = false
      notifyObservers({ type: 'childList', target: this, addedNodes: [], removedNodes: [node] })
      return node
    }

    remove() {
      this.parentNode?.removeChild(this)
    }

    contains(other: unknown): boolean {
      if (other === this) return true
      let cur = (other as { parentNode?: FakeElement | null } | null)?.parentNode ?? null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }

    matches(selector: string): boolean {
      return selector
        .split(',')
        .map(s => s.trim())
        .some(part => matchSimple(this, part))
    }

    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (cur.matches(selector)) return cur
        cur = cur.parentNode
      }
      return null
    }

    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }

    querySelectorAll(selector: string): FakeElement[] {
      const results: FakeElement[] = []
      const parts = selector.split(',').map(s => s.trim())
      const walk = (el: FakeElement) => {
        for (const child of el.childNodes) {
          if (child instanceof FakeElement) {
            if (parts.some(p => matchRelative(child, this, p))) {
              results.push(child)
            }
            walk(child)
          }
        }
      }
      walk(this)
      return results
    }
  }

  class FakeText {
    readonly nodeType = 3
    parentNode: FakeElement | null = null
    constructor(public textContent: string) {}
    get nodeValue() {
      return this.textContent
    }
    set nodeValue(v: string) {
      this.textContent = v
    }
  }

  function matchSimple(el: FakeElement, sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = /^([a-z0-9-]+)/i.exec(rest)
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    while (rest.length > 0) {
      if (rest.startsWith(':not(')) {
        const end = rest.indexOf(')')
        const inner = rest.slice(5, end)
        if (matchSimple(el, inner)) return false
        rest = rest.slice(end + 1)
      } else if (rest.startsWith(':last-child')) {
        const siblings = el.parentNode?.children ?? []
        if (siblings[siblings.length - 1] !== el) return false
        rest = rest.slice(':last-child'.length)
      } else if (rest.startsWith('[')) {
        const close = rest.indexOf(']')
        const body = rest.slice(1, close)
        const eq = body.indexOf('=')
        if (eq === -1) {
          if (body === 'disabled') {
            if (!el.disabled) return false
          } else if (!el.hasAttribute(body)) {
            return false
          }
        } else {
          const k = body.slice(0, eq).trim()
          const v = body.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
          if (el.getAttribute(k) !== v) return false
        }
        rest = rest.slice(close + 1)
      } else if (rest.startsWith('.')) {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest)
        if (!m) return false
        const classes = el.className.split(/\s+/).filter(Boolean)
        if (!classes.includes(m[1]!)) return false
        rest = rest.slice(m[0].length)
      } else {
        return false
      }
    }
    return true
  }

  function matchRelative(el: FakeElement, scope: FakeElement, sel: string): boolean {
    if (sel.startsWith(':scope')) {
      const segments = sel
        .slice(':scope'.length)
        .split('>')
        .map(s => s.trim())
        .filter(Boolean)
      let cursor: FakeElement | null = el
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        if (!cursor || !matchSimple(cursor, segments[i]!)) return false
        cursor = cursor.parentNode
      }
      return cursor === scope
    }
    return matchSimple(el, sel)
  }

  class FakeMutationObserver {
    private target: FakeElement | null = null
    constructor(private readonly cb: (records: readonly unknown[]) => void) {}
    observe(target: FakeElement) {
      this.target = target
      observers.add(this)
    }
    disconnect() {
      this.target = null
      observers.delete(this)
    }
    deliver(record: { target: FakeElement }) {
      if (this.target && this.target.contains(record.target)) {
        this.cb([record])
      }
    }
  }

  function notifyObservers(record: {
    type: string
    target: FakeElement
    attributeName?: string
    addedNodes: unknown[]
    removedNodes: unknown[]
  }) {
    for (const obs of [...observers]) {
      obs.deliver(record)
    }
  }

  const documentElement = new FakeElement('html')
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  documentElement.appendChild(head)
  documentElement.appendChild(body)

  const doc: Record<string, unknown> & {
    readonly nodeType: number
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    readonly activeElement: FakeElement | null
    defaultView?: unknown
    createElement(tag: string): FakeElement
    createElementNS(ns: string, tag: string): FakeElement
    createTextNode(text: string): FakeText
    querySelector(sel: string): FakeElement | null
    querySelectorAll(sel: string): FakeElement[]
    addEventListener(type: string, fn: (evt: unknown) => void): void
    removeEventListener(type: string, fn: (evt: unknown) => void): void
    dispatchEvent(type: string, evt: unknown): void
  } = {
    nodeType: 9,
    documentElement,
    head,
    body,
    get activeElement() {
      return activeElement
    },
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
    querySelector: (sel: string) => documentElement.querySelector(sel),
    querySelectorAll: (sel: string) => documentElement.querySelectorAll(sel),
    addEventListener(type: string, fn: (evt: unknown) => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (evt: unknown) => void) {
      docListeners.get(type)?.delete(fn)
    },
    dispatchEvent(type: string, evt: unknown) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(evt)
    },
  }

  const cssVars = options?.cssVars ?? {}
  const win = {
    document: doc,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Node: FakeElement,
    ShadowRoot: FakeShadowRoot,
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: (query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? Boolean(options?.reducedMotion) : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    getComputedStyle: () => ({
      getPropertyValue: (prop: string) => cssVars[prop] ?? '',
    }),
    requestAnimationFrame: (cb: (ts: number) => void): number => {
      const id = nextRafId++
      if (options?.manualRaf) {
        rafQueue.set(id, cb)
      } else {
        cb(16)
      }
      return id
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id)
    },
    addEventListener(type: string, fn: (evt: unknown) => void) {
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (evt: unknown) => void) {
      winListeners.get(type)?.delete(fn)
    },
    dispatchWindowEvent(type: string, evt: unknown) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(evt)
    },
    flushRaf() {
      const batch = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, fn] of batch) fn(16)
    },
  }

  doc.defaultView = win

  return { doc, win, FakeElement, FakeShadowRoot, FakeMutationObserver }
}

async function withMinimalDom<T>(
  fn: (env: ReturnType<typeof createMinimalDom>) => Promise<T> | T,
  options?: Parameters<typeof createMinimalDom>[0],
): Promise<T> {
  const env = createMinimalDom(options)
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevMO = g.MutationObserver
  const prevRaf = g.requestAnimationFrame
  const prevCancelRaf = g.cancelAnimationFrame
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element
  const prevNode = g.Node
  const prevShadowRoot = g.ShadowRoot

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.MutationObserver = env.FakeMutationObserver
  g.requestAnimationFrame = env.win.requestAnimationFrame
  g.cancelAnimationFrame = env.win.cancelAnimationFrame
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.Node = env.FakeElement
  g.ShadowRoot = env.FakeShadowRoot

  try {
    return await fn(env)
  } finally {
    g.window = prevWindow
    g.document = prevDocument
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.MutationObserver = prevMO
    g.requestAnimationFrame = prevRaf
    g.cancelAnimationFrame = prevCancelRaf
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
    g.Node = prevNode
    g.ShadowRoot = prevShadowRoot
  }
}

afterEach(() => {
  resetMotionLevelForTest()
})

// ---------------------------------------------------------------------------
// U01: Multi-window independent draft keys + migration + UTF-16 surrogate safety
// ---------------------------------------------------------------------------

describe('Step B U01 — Multi-window draft isolation, legacy migration & surrogate-safe clamping', () => {
  it('allows two concurrent draft stores to edit distinct home & lounge drafts without clobbering each other', () => {
    const storage = createMemoryStorage()
    const winA = createApsisDraftStore({ storage })
    const winB = createApsisDraftStore({ storage })

    try {
      // Window A writes Lounge room 1 and Home partner alpha; Window B writes Lounge room 2 and Home partner beta
      // BEFORE any cross-tab storage event is delivered.
      winA.setLoungeDraft('room_1', 'Draft from Window A')
      winB.setLoungeDraft('room_2', 'Draft from Window B')
      winA.setHomeDraft('alpha', { workspaceId: 'ws_1' }, 'Home A draft')
      winB.setHomeDraft('beta', { workspaceId: 'ws_2' }, 'Home B draft')

      // Independent storage keys must both exist intact on disk
      const storedKeys = Array.from(storage.data.keys())
      expect(storedKeys.some(k => k.startsWith(APSIS_LOUNGE_DRAFT_STORAGE_PREFIX))).toBe(true)
      expect(storedKeys.some(k => k.startsWith(APSIS_HOME_DRAFT_STORAGE_PREFIX))).toBe(true)
      expect(storage.getItem(APSIS_DRAFTS_STORAGE_KEY)).toBeNull()

      // Fresh Window C sees ALL four drafts cleanly
      const winC = createApsisDraftStore({ storage })
      expect(winC.getLoungeDraft('room_1')).toBe('Draft from Window A')
      expect(winC.getLoungeDraft('room_2')).toBe('Draft from Window B')
      expect(winC.getHomeDraft('alpha', { workspaceId: 'ws_1' })).toBe('Home A draft')
      expect(winC.getHomeDraft('beta', { workspaceId: 'ws_2' })).toBe('Home B draft')
      winC.dispose()
    } finally {
      winA.dispose()
      winB.dispose()
    }
  })

  it('migrates legacy monolithic apsis.drafts.v1 losslessly and preserves UTF-16 surrogate pairs when clamping', () => {
    const legacyHomeKey = buildHomeDraftKey('alpha', { workspaceId: 'ws_1' })
    const legacyPayload = JSON.stringify({
      version: 1,
      home: { [legacyHomeKey]: 'Migrated home text' },
      lounge: { room_legacy: 'Migrated lounge text' },
    })
    const storage = createMemoryStorage({ [APSIS_DRAFTS_STORAGE_KEY]: legacyPayload })

    const store = createApsisDraftStore({ storage })
    try {
      expect(store.getHomeDraft('alpha', { workspaceId: 'ws_1' })).toBe('Migrated home text')
      expect(store.getLoungeDraft('room_legacy')).toBe('Migrated lounge text')
      // Legacy monolith key removed after lossless per-key migration
      expect(storage.getItem(APSIS_DRAFTS_STORAGE_KEY)).toBeNull()

      // Surrogate-pair boundary test: `'a'.repeat(MAX_DRAFT_CHARS - 1) + '🚀'` must NOT split the emoji
      const boundaryText = `${'a'.repeat(MAX_DRAFT_CHARS - 1)}🚀trailing`
      const clamped = clampDraftText(boundaryText)
      expect(clamped.length).toBe(MAX_DRAFT_CHARS - 1)
      const lastCode = clamped.charCodeAt(clamped.length - 1)
      expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true)
    } finally {
      store.dispose()
    }
  })

  it('reads live storage timestamps before 120-entry eviction so stale Window A never deletes Window B freshly updated Home or Lounge drafts', () => {
    const storage = createMemoryStorage()
    let clock = 1_000

    // Seed exactly 120 Home drafts and 120 Lounge drafts (entry #1 oldest at t=1001, #2 at t=1002, ...)
    const seeder = createApsisDraftStore({ storage, now: () => (clock += 1) })
    for (let i = 1; i <= 120; i += 1) {
      seeder.setHomeDraft(`partner_${i}`, { workspaceId: 'ws_cap' }, `Home draft #${i}`)
      seeder.setLoungeDraft(`room_${i}`, `Lounge draft #${i}`)
    }
    seeder.dispose()

    // Window A and Window B both load all 120 entries into memory (no cross-tab storage event wired)
    let winATime = 50_000
    let winBTime = 90_000
    const winA = createApsisDraftStore({ storage, now: () => (winATime += 1) })
    const winB = createApsisDraftStore({ storage, now: () => (winBTime += 1) })

    try {
      // Window B refreshes the formerly oldest entries (#1) with newer timestamps in live storage
      winB.setHomeDraft('partner_1', { workspaceId: 'ws_cap' }, 'Freshly updated Home #1 from Window B')
      winB.setLoungeDraft('room_1', 'Freshly updated Lounge #1 from Window B')

      // Window A (whose in-memory map STILL holds stale old timestamps for #1) adds #121, triggering eviction
      winA.setHomeDraft('partner_121', { workspaceId: 'ws_cap' }, 'Home draft #121 from Window A')
      winA.setLoungeDraft('room_121', 'Lounge draft #121 from Window A')

      // Fresh Window C verifies Window B's refreshed #1 drafts SURVIVED while true oldest #2 were evicted
      const winC = createApsisDraftStore({ storage })
      try {
        expect(winC.getHomeDraft('partner_1', { workspaceId: 'ws_cap' })).toBe(
          'Freshly updated Home #1 from Window B',
        )
        expect(winC.getHomeDraft('partner_2', { workspaceId: 'ws_cap' })).toBeUndefined()
        expect(winC.getHomeDraft('partner_121', { workspaceId: 'ws_cap' })).toBe(
          'Home draft #121 from Window A',
        )
        expect(winC.getSnapshot().homeDraftCount).toBe(120)

        expect(winC.getLoungeDraft('room_1')).toBe('Freshly updated Lounge #1 from Window B')
        expect(winC.getLoungeDraft('room_2')).toBe('')
        expect(winC.getLoungeDraft('room_121')).toBe('Lounge draft #121 from Window A')
        expect(winC.getSnapshot().loungeDraftIds.size).toBe(120)
      } finally {
        winC.dispose()
      }

      // If Window B deleted an entry (#3) in live storage before Window A adds #122, zero live drafts are evicted
      winB.clearLoungeDraft('room_3')
      winA.setLoungeDraft('room_122', 'Lounge draft #122 from Window A')
      const winD = createApsisDraftStore({ storage })
      try {
        expect(winD.getLoungeDraft('room_3')).toBe('')
        expect(winD.getLoungeDraft('room_4')).toBe('Lounge draft #4')
        expect(winD.getLoungeDraft('room_122')).toBe('Lounge draft #122 from Window A')
        expect(winD.getSnapshot().loungeDraftIds.size).toBe(120)
      } finally {
        winD.dispose()
      }
    } finally {
      winA.dispose()
      winB.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// B-P1-14 & D4A-20: Avatar URL zero-external guard & Markdown protocol-relative guard
// ---------------------------------------------------------------------------

describe('Step B B-P1-14 & D4A-20 — Strict avatar & markdown URL sanitization', () => {
  it('blocks external http(s), protocol-relative //, path traversal, and SVG data URIs in avatar-utils', () => {
    expect(isSafeAvatarUrl('/api/apsis/avatars/partner-1.png')).toBe(true)
    expect(isSafeAvatarUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isSafeAvatarUrl('data:image/webp;base64,UklGRh4=')).toBe(true)
    expect(isSafeLocalAvatarSrc('/assets/avatar.jpg')).toBe(true)

    expect(isSafeAvatarUrl('https://evil.example/track.png')).toBe(false)
    expect(isSafeAvatarUrl('http://evil.example/track.png')).toBe(false)
    expect(isSafeAvatarUrl('//evil.example/track.png')).toBe(false)
    expect(isSafeAvatarUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false)
    expect(isSafeAvatarUrl('/api/apsis/../secret.png')).toBe(false)
    expect(sanitizeAvatarUrl('//cdn.example/x.png')).toBeNull()
  })

  it('rejects protocol-relative // URLs in sanitizeMarkdownUrl while keeping safe single-slash and https links', () => {
    expect(sanitizeMarkdownUrl('//evil.example/phish', 'link')).toBeNull()
    expect(sanitizeMarkdownUrl('//evil.example/pixel.png', 'image')).toBeNull()
    expect(sanitizeMarkdownUrl('/local/file.md', 'link')).toBe('/local/file.md')
    expect(sanitizeMarkdownUrl('https://example.com/docs', 'link')).toBe('https://example.com/docs')
  })
})

// ---------------------------------------------------------------------------
// U04: Per-turn cwd preservation & (cwd, path) composite deduplication
// ---------------------------------------------------------------------------

describe('Step B U04 — Per-turn cwd preservation for same-named changed files', () => {
  it('keeps README.md across two different turn cwds distinct while merging same-cwd edits', () => {
    const sumTurn1 = parseHostChangesSummary({
      turn: 1,
      cwd: '/repo/pkg-a',
      total: 1,
      added: 10,
      deleted: 2,
      files: [{ path: 'README.md', display: 'README.md', added: 10, deleted: 2 }],
    })
    const sumTurn2 = parseHostChangesSummary({
      turn: 2,
      cwd: '/repo/pkg-b',
      total: 1,
      added: 4,
      deleted: 1,
      files: [{ path: 'README.md', display: 'README.md', added: 4, deleted: 1 }],
    })
    const sumTurn3 = parseHostChangesSummary({
      turn: 3,
      cwd: '/repo/pkg-a',
      total: 1,
      added: 12,
      deleted: 3,
      files: [{ path: 'README.md', display: 'README.md', added: 12, deleted: 3 }],
    })
    expect(sumTurn1?.cwd).toBe('/repo/pkg-a')
    expect(sumTurn2?.cwd).toBe('/repo/pkg-b')

    const extracted = extractChangedFilesFromDeliverables({
      events: [
        { type: 'workspace/changes', seq: 10, data: { turn: 1 } },
        { type: 'workspace/changes', seq: 20, data: { turn: 2 } },
        { type: 'workspace/changes', seq: 30, data: { turn: 3 } },
      ],
      summariesBySeq: { 10: sumTurn1!, 20: sumTurn2!, 30: sumTurn3! },
    })
    const normalized = normalizeChangedFiles(extracted)

    expect(normalized).toHaveLength(2)
    expect(normalized.map(f => [f.cwd, f.path, f.added, f.seq])).toEqual([
      ['/repo/pkg-a', 'README.md', 12, 30],
      ['/repo/pkg-b', 'README.md', 4, 20],
    ])

    // FileRows renders both rows with distinct cwd details
    const html = renderToStaticMarkup(createElement(FileRows, { items: normalized, t: tZh }))
    expect(html).toContain('/repo/pkg-a')
    expect(html).toContain('/repo/pkg-b')
  })
})

// ---------------------------------------------------------------------------
// U05: rc.5 skill tool calls (`arguments`/`argsRaw`) & mode gating
// ---------------------------------------------------------------------------

describe('Step B U05 — rc.5 skill invocation parsing & Chat-mode allowlist gating', () => {
  it('parses rc.5 tool/call arguments and projected argsRaw JSON, ignores malformed/failed calls, respects freeze, and blocks Task-mode leak', () => {
    const events = [
      // Raw rc.5 tool/call with JSON string arguments (succeeded)
      { type: 'tool/call', data: { callId: 'c1', name: 'skill', arguments: '{"name":"audio-mixing"}' } },
      { type: 'tool/result', data: { message: { isError: false, source: { callId: 'c1' } } } },
      // Raw rc.5 tool/call with failed tool/result -> excluded
      { type: 'tool/call', data: { callId: 'c2', name: 'skill', arguments: '{"name":"missing-skill"}' } },
      { type: 'tool/result', data: { message: { isError: true, source: { callId: 'c2' } } } },
      // Raw rc.5 tool/call with malformed JSON -> safely ignored
      { type: 'tool/call', data: { callId: 'c3', name: 'skill', arguments: '{not-json' } },
      // Projected assistant block with rc.5 `argsRaw`
      {
        kind: 'assistant',
        blocks: [{ kind: 'tool-call', callId: 'c4', name: 'skill', argsRaw: '{"name":"design-md"}' }],
      },
      // Published skill catalog (`available`)
      {
        type: 'user/message',
        data: {
          source: {
            kind: 'skill-catalog',
            entries: [{ name: 'sfx-sources', description: 'Find free SFX' }],
          },
        },
      },
    ]

    const profile = {
      agentId: 'alpha',
      displayName: 'Alpha',
      skillFilter: { chatAllowedSkills: ['chat-only-skill'], blockedSkills: [] },
    }

    // Task mode: gets invoked + available skills, NEVER leaks `chatAllowedSkills`
    const taskSkills = aggregateActiveSkills({ modeKind: 'task', profile, events })
    expect(taskSkills.map(s => [s.name, s.source])).toEqual([
      ['audio-mixing', 'invoked'],
      ['design-md', 'invoked'],
      ['sfx-sources', 'available'],
    ])

    // Chat mode: includes `chatAllowedSkills` as `'profile'` provenance, honoring frozen session policy if present
    const frozenEvent = {
      type: 'plugin/record',
      data: {
        type: 'plugin:apsis-agent-profile/chat-skills-freeze',
        payload: { chatAllowedSkills: ['frozen-chat-skill'], blockedSkills: [] },
      },
    }
    const chatSkills = aggregateActiveSkills({
      modeKind: 'chat',
      profile,
      events: [...events, frozenEvent],
    })
    expect(chatSkills.some(s => s.name === 'frozen-chat-skill' && s.source === 'profile')).toBe(true)
    expect(chatSkills.some(s => s.name === 'chat-only-skill')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// U06: File summary concurrency limit, retry after failure, and abort on switch
// ---------------------------------------------------------------------------

describe('Step B U06 — Changes summary retry, concurrency cap, and abort on session switch', () => {
  it('caps concurrent fetches to 4, retries failed seq on demand, and aborts in-flight requests on session switch', async () => {
    await withMinimalDom(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      let inFlight = 0
      let peakInFlight = 0
      let failOnceSeq10 = true
      const resolvers = new Map<number, { resolve: (v: ReturnType<typeof parseHostChangesSummary>) => void; signal: AbortSignal }>()
      const callsBySeq = new Map<number, number>()

      const announcementsEvents = Array.from({ length: 8 }, (_, idx) => ({
        type: 'workspace/changes',
        seq: (idx + 1) * 10,
        data: { turn: idx + 1 },
      }))

      const fetchChangesSummary = vi.fn(
        (sid: string, seq: number, signal: AbortSignal) => {
          callsBySeq.set(seq, (callsBySeq.get(seq) ?? 0) + 1)
          inFlight += 1
          peakInFlight = Math.max(peakInFlight, inFlight)
          return new Promise<ReturnType<typeof parseHostChangesSummary>>((resolve, reject) => {
            if (sid === 's_retry' && seq === 10 && failOnceSeq10) {
              failOnceSeq10 = false
              queueMicrotask(() => {
                inFlight -= 1
                reject(new Error('Transient 503'))
              })
              return
            }
            resolvers.set(seq, {
              signal,
              resolve: (val) => {
                inFlight -= 1
                resolve(val)
              },
            })
          })
        },
      )

      let latestState: ReturnType<typeof useChangedFilesState> | null = null
      function Harness({ sessionId, events }: { readonly sessionId: string; readonly events: readonly unknown[] }) {
        latestState = useChangedFilesState(
          { slots: { register: () => () => {} } },
          {
            getSessionEvents: () => events as never,
            fetchChangesSummary,
          },
          { sessionId },
        )
        return null
      }

      // 1) Concurrency cap across 8 turns: peak concurrent in-flight <= MAX_CONCURRENT_CHANGES_SUMMARY_FETCHES (4)
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 's_long', events: announcementsEvents }))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(peakInFlight).toBe(MAX_CONCURRENT_CHANGES_SUMMARY_FETCHES)
      expect(resolvers.size).toBe(MAX_CONCURRENT_CHANGES_SUMMARY_FETCHES)

      // 2) Switching session aborts all 4 active requests cleanly
      const activeSignals = Array.from(resolvers.values()).map(r => r.signal)
      resolvers.clear()
      inFlight = 0
      await act(async () => {
        root.render(
          createElement(Harness, {
            sessionId: 's_retry',
            events: [{ type: 'workspace/changes', seq: 10, data: { turn: 1 } }],
          }),
        )
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(activeSignals.every(s => s.aborted)).toBe(true)

      // 3) Single-seq failure is NOT permanently pinned; calling retryFailed() retries & recovers!
      expect(latestState!.failedCount).toBe(1)
      await act(async () => {
        latestState!.retryFailed()
        await Promise.resolve()
        await Promise.resolve()
      })
      const retryReq = resolvers.get(10)
      expect(retryReq).toBeDefined()
      await act(async () => {
        retryReq!.resolve(
          parseHostChangesSummary({
            turn: 1,
            cwd: '/repo',
            total: 1,
            added: 5,
            deleted: 0,
            files: [{ path: 'recovered.ts', display: 'recovered.ts', added: 5, deleted: 0 }],
          }),
        )
        await Promise.resolve()
      })
      expect(latestState!.failedCount).toBe(0)
      expect(latestState!.files.map(f => f.path)).toEqual(['recovered.ts'])

      act(() => root.unmount())
    })
  })
})

// ---------------------------------------------------------------------------
// U17: Case-sensitive presented file preservation
// ---------------------------------------------------------------------------

describe('Step B U17 — Case-sensitive presented file deduplication', () => {
  it('preserves both a.md and A.md in POSIX and unknown workspaces, while folding Windows drive workspaces', () => {
    const eventSnap = {
      events: [
        {
          type: 'deliverables/presented',
          data: { files: [{ path: 'docs/a.md' }, { path: 'docs/A.md' }] },
        },
      ],
    }

    // POSIX & unknown case semantics preserve BOTH entries
    expect(resolveSessionPresentedFiles(undefined, eventSnap, undefined, '/workspace/app').map(f => f.path)).toEqual([
      'docs/a.md',
      'docs/A.md',
    ])
    expect(resolveSessionPresentedFiles(undefined, eventSnap).map(f => f.path)).toEqual([
      'docs/a.md',
      'docs/A.md',
    ])

    // Explicit Windows drive workspace folds case-insensitively
    expect(resolveSessionPresentedFiles(undefined, eventSnap, undefined, 'C:\\repo\\app').map(f => f.path)).toEqual([
      'docs/A.md',
    ])
  })
})

// ---------------------------------------------------------------------------
// U03, U18, C07, D4A-16: SpatialBridge deletion cleanup, nav race, topic status, handoff gate
// ---------------------------------------------------------------------------

describe('Step B U03, U18, C07 & D4A-16 — Artifact cleanup, nav race guard, topic availability & handoff gate', () => {
  it('U03: clears main & cascaded sessions in registered ArtifactStore on delete and enforces inactive LRU cap', async () => {
    const store: ArtifactStore = createArtifactStore({ maxInactiveSessions: 2 })
    const unregister = registerArtifactStoreForCleanup(store)

    try {
      // Inactive LRU cap: keep active session `s_active`, register 4 inactive sessions -> oldest evicted
      store.setActiveSession?.('s_active')
      store.registerLiveBlock('s_active', { kind: 'html', lang: 'html', code: '<p>active</p>', origin: 'chat' })
      store.registerLiveBlock('s_old_1', { kind: 'html', lang: 'html', code: '<p>1</p>', origin: 'chat' })
      store.registerLiveBlock('s_old_2', { kind: 'html', lang: 'html', code: '<p>2</p>', origin: 'chat' })
      store.registerLiveBlock('s_old_3', { kind: 'html', lang: 'html', code: '<p>3</p>', origin: 'chat' })

      const lruSnap = store.getSnapshot()
      expect(lruSnap.liveBySession.s_active).toHaveLength(1)
      expect(lruSnap.liveBySession.s_old_1).toBeUndefined()
      expect(lruSnap.liveBySession.s_old_2).toHaveLength(1)
      expect(lruSnap.liveBySession.s_old_3).toHaveLength(1)

      // Seed main + cascaded sessions in store (including allowExternal + selection)
      store.registerLiveBlock('s_del_main', { kind: 'svg', lang: 'svg', code: '<svg/>', origin: 'chat' })
      store.selectArtifact('s_del_main', { artifactId: 'a1' })
      store.setAllowExternal('s_del_main', 'a1', true)
      store.registerLiveBlock('s_del_child', { kind: 'mermaid', lang: 'mermaid', code: 'graph TD; A-->B', origin: 'chat' })
      store.setAllowExternal('s_del_child', 'a2', true)

      await withMinimalDom(async ({ doc }) => {
        const container = doc.createElement('div')
        doc.body.appendChild(container)
        const root = createRoot(container as unknown as Element)

        const deleteSessionApi = vi.fn(async () => ({
          deleted: true,
          cascadedSessionIds: ['s_del_child'],
        }))
        const sessionsStore = createMutableStore({ ids: ['s_del_main'], byId: {} })
        const ctx: SpatialShellContextLike = {
          get(name: string) {
            if (name === 'sessions') return { list: sessionsStore }
            if (name === 'apsisMemoryClient') {
              return { store: createMutableStore<ApsisMemorySnapshotLike | null>(null), deleteSession: deleteSessionApi }
            }
            if (name === 'apsisAgentProfileClient') {
              return { store: createMutableStore<ApsisAgentProfileSnapshotLike | null>(null) }
            }
            return undefined
          },
        }
        const layoutStore = createApsisLayoutStore({ initialWidth: 1440, spatialRailEnabled: true })
        let bridgeRef: ReturnType<typeof useSpatialShellBridge> | null = null

        function Harness() {
          const shellRef = useRef<HTMLDivElement | null>(null)
          bridgeRef = useSpatialShellBridge({
            ctx,
            layoutStore,
            layout: { selectPanel: vi.fn() },
            activePanelId: null,
            posture: 'focus',
            drawerPinned: false,
            floatingDrawerOpen: false,
            shellRef,
            t: tZh,
          })
          return null
        }

        await act(async () => {
          root.render(createElement(Harness))
        })

        // D4A-16: When agentProfile.handoffToTask is absent, drawer omits onHandoffToTask
        const drawerProps = (bridgeRef!.sessionDrawerContent as { readonly props?: Record<string, unknown> })?.props
        expect(drawerProps?.onHandoffToTask).toBeUndefined()

        // Invoke real deleteSession from bridge -> clears BOTH main and cascaded session from ArtifactStore!
        await act(async () => {
          await bridgeRef!.atlasBridge.deleteSession('s_del_main')
        })

        expect(store.getSnapshot().liveBySession.s_del_main).toBeUndefined()
        expect(store.getSnapshot().selectionBySession.s_del_main).toBeUndefined()
        expect(store.getAllowExternal('s_del_main', 'a1')).toBe(false)
        expect(store.getSnapshot().liveBySession.s_del_child).toBeUndefined()
        expect(store.getAllowExternal('s_del_child', 'a2')).toBe(false)

        act(() => root.unmount())
      })
    } finally {
      unregister()
    }
  })

  it('U18: explicit navigation to Settings cancels an in-flight new-session setActiveAgent before startSession fires', async () => {
    await withMinimalDom(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      let resolveSetActive!: () => void
      const setActiveAgent = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSetActive = resolve
          }),
      )
      const startSession = vi.fn(async () => ({ sessionId: 's_late_blank' }))
      const selectPanel = vi.fn()
      const sessionsStore = createMutableStore({
        ids: ['s_existing'],
        byId: {
          s_existing: { id: 's_existing', title: 'Existing', blank: false, running: false, retainedBy: { mainView: 1 } },
        },
      })
      const ctx: SpatialShellContextLike = {
        slots: {
          entries: (slotName: string) =>
            slotName === 'main' ? [{ options: { key: 'apsis-settings' } }] : [],
        },
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'uiWorkspace') return { startSession, openSession: vi.fn() }
          if (name === 'apsisAgentProfileClient') {
            return {
              store: createMutableStore<ApsisAgentProfileSnapshotLike | null>({
                activeAgentId: 'alpha',
                defaultAgentId: 'alpha',
                profiles: [
                  { agentId: 'alpha', displayName: 'Alpha' },
                  { agentId: 'beta', displayName: 'Beta' },
                ],
              }),
              setActiveAgent,
              bindSession: vi.fn(),
            }
          }
          return undefined
        },
      }
      const layoutStore = createApsisLayoutStore({ initialWidth: 1440, spatialRailEnabled: true })
      let bridgeRef: ReturnType<typeof useSpatialShellBridge> | null = null

      function Harness() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        bridgeRef = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel },
          activePanelId: null,
          posture: 'focus',
          drawerPinned: false,
          floatingDrawerOpen: false,
          shellRef,
          t: tZh,
        })
        return null
      }

      await act(async () => {
        root.render(createElement(Harness))
      })

      // 1) User triggers New Session for Beta (starts async setActiveAgent)
      const drawerProps = (bridgeRef!.sessionDrawerContent as { readonly props: { onNewSession: (id: string) => void } }).props
      const railProps = (bridgeRef!.railContent as { readonly props: { onSelectSettings: () => void } }).props
      act(() => {
        drawerProps.onNewSession('beta')
      })
      expect(setActiveAgent).toHaveBeenCalledWith('beta')
      expect(startSession).not.toHaveBeenCalled()

      // 2) Before setActiveAgent finishes, user navigates to Settings
      act(() => {
        railProps.onSelectSettings()
      })
      expect(selectPanel).toHaveBeenCalledWith('apsis-settings')

      // 3) Late setActiveAgent resolves -> MUST NOT call startSession or override Settings!
      await act(async () => {
        resolveSetActive()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(startSession).not.toHaveBeenCalled()
      expect(layoutStore.getState().posture).toBe('page')

      act(() => root.unmount())
    })
  })

  it('C07: stops synthesizing blocking btw/triggers clients when coreInfra marks topics unavailable, while preserving loading/disconnected guards', async () => {
    const topicStatuses = new Map<string, ApsisTopicAvailability>([
      ['btw', 'loading'],
      ['triggers', 'loading'],
    ])
    const statusListeners = new Map<string, Set<() => void>>()
    const btwTopicStore = createMutableStore<unknown>(null)
    const triggersTopicStore = createMutableStore<unknown>(null)

    const setTopicStatus = (topic: string, status: ApsisTopicAvailability) => {
      topicStatuses.set(topic, status)
      for (const fn of [...(statusListeners.get(topic) ?? [])]) fn()
    }

    const coreInfra: ApsisCoreInfraClientLike = {
      store: createMutableStore({ revision: 1 }),
      topicStore: (topic: string) =>
        (topic === 'btw' ? btwTopicStore : triggersTopicStore) as HostObservable<never>,
      getTopicStatus: (topic: string) => topicStatuses.get(topic) ?? 'loading',
      subscribeTopicStatus: (topic: string, listener: () => void) => {
        let set = statusListeners.get(topic)
        if (!set) {
          set = new Set()
          statusListeners.set(topic, set)
        }
        set.add(listener)
        return () => set.delete(listener)
      },
    }

    const ctx: SpatialShellContextLike = {
      get(name: string) {
        if (name === 'apsisCoreInfraClient') return coreInfra
        if (name === 'sessions') return { list: createMutableStore({ phase: 'ready', ids: [], byId: {} }) }
        if (name === 'workspaces') {
          return {
            list: createMutableStore({
              phase: 'ready',
              items: [{ workspaceId: 'ws_1', path: '/repo/demo', sessionIds: [] }],
            }),
            delete: vi.fn(async () => {}),
          }
        }
        return undefined
      },
    }

    // While loading: clients are synthesized and snapshot is null (guard stays active)
    expect(readApsisClients(ctx).btw).toBeDefined()
    expect(readApsisClients(ctx).triggers).toBeDefined()

    await withMinimalDom(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const layoutStore = createApsisLayoutStore({ initialWidth: 1440, spatialRailEnabled: true })
      let bridgeRef: ReturnType<typeof useSpatialShellBridge> | null = null

      function Harness() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        bridgeRef = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: vi.fn() },
          activePanelId: null,
          posture: 'focus',
          drawerPinned: false,
          floatingDrawerOpen: false,
          shellRef,
          t: tZh,
        })
        return null
      }

      await act(async () => {
        root.render(createElement(Harness))
      })

      // Still loading -> onArchiveWorkspaceSessions refuses with notReady: true
      const loadingRes = await bridgeRef!.atlasBridge.onArchiveWorkspaceSessions('ws_1')
      expect(loadingRes.notReady).toBe(true)

      // Disconnected -> STILL refuses with notReady: true (safety preserved during transient drop)
      await act(async () => {
        setTopicStatus('btw', 'disconnected')
        setTopicStatus('triggers', 'disconnected')
      })
      const disconnectedRes = await bridgeRef!.atlasBridge.onArchiveWorkspaceSessions('ws_1')
      expect(disconnectedRes.notReady).toBe(true)

      // Unavailable (plugin disabled) -> readApsisClients omits fake client & archive unblocks!
      await act(async () => {
        setTopicStatus('btw', 'unavailable')
        setTopicStatus('triggers', 'unavailable')
      })
      expect(readApsisClients(ctx).btw).toBeUndefined()
      expect(readApsisClients(ctx).triggers).toBeUndefined()
      const unavailableRes = await bridgeRef!.atlasBridge.onArchiveWorkspaceSessions('ws_1')
      expect(unavailableRes.notReady).toBe(false)

      act(() => root.unmount())
    })
  })
})

// ---------------------------------------------------------------------------
// U22, D4A-03, U26: In-app motionLevel='off', pointermove rect caching & CSS tokens
// ---------------------------------------------------------------------------

describe('Step B U22, D4A-03 & U26 — Motion level gating, cached pointermove rect & CSS token source', () => {
  it('U22: switches ApsisBorderBeam to static rim when in-app motionLevel is off even if OS prefers-reduced-motion is false', async () => {
    await withMinimalDom(
      async ({ doc }) => {
        const container = doc.createElement('div')
        doc.body.appendChild(container)
        const root = createRoot(container as unknown as Element)

        setMotionLevel('full')
        act(() => {
          root.render(createElement(ApsisBorderBeam, { active: true }))
        })
        expect(container.querySelector('[data-apsis-beam="true"]')?.getAttribute('data-apsis-reduced-motion')).toBe(
          'false',
        )

        act(() => {
          setMotionLevel('off')
        })
        expect(container.querySelector('[data-apsis-beam="true"]')?.getAttribute('data-apsis-reduced-motion')).toBe(
          'true',
        )

        act(() => root.unmount())
      },
      { reducedMotion: false, manualRaf: true },
    )
  })

  it('D4A-03, U22 & U26: ApsisMetalSend caches rect across pointermove bursts, respects motionLevel=off, and reads CSS tokens', async () => {
    await withMinimalDom(
      async ({ doc, win, FakeElement }) => {
        vi.resetModules()
        const observedStrengths: number[] = []
        vi.doMock('metal-fx', () => ({
          isMetalFxSupported: () => true,
          MetalFx: (props: { readonly strength?: number; readonly children?: unknown }) => {
            if (typeof props.strength === 'number') observedStrengths.push(props.strength)
            return createElement('div', { 'data-mock-metal': 'true' }, props.children as never)
          },
        }))

        const { ApsisMetalSend } = await import('../src/client/fx/ApsisMetalSend.js')
        const motionDynamic = await import('../src/client/motion/index.js')
        const container = doc.createElement('div')
        doc.body.appendChild(container)
        const root = createRoot(container as unknown as Element)

        motionDynamic.setMotionLevel('full')
        let renderCount = 0
        function CountedSend() {
          renderCount += 1
          return createElement(ApsisMetalSend, { canSend: false, running: true })
        }

        act(() => {
          root.render(createElement(CountedSend))
        })

        // U26: read --apsis-metal-strength from computed CSS tokens (0.55 instead of default 0.36)
        expect(observedStrengths.at(-1)).toBeCloseTo(0.55, 4)

        const slot = container.querySelector('[data-apsis-metal-send="true"]') as InstanceType<
          typeof FakeElement
        >
        expect(slot).not.toBeNull()
        slot.rectReads = 0
        const rendersAfterMount = renderCount

        // D4A-03: Burst of 20 far-away pointermove events coalesces onto 1 rAF, reads rect ONCE, and triggers 0 re-renders
        act(() => {
          for (let i = 0; i < 20; i += 1) {
            win.dispatchWindowEvent('pointermove', { clientX: 600 + i, clientY: 600 + i })
          }
          win.flushRaf()
        })
        expect(slot.rectReads).toBe(1)
        expect(renderCount).toBe(rendersAfterMount)

        // Move near button (within CSS-token proximity 200px) -> wakes without re-measuring rect!
        act(() => {
          win.dispatchWindowEvent('pointermove', { clientX: 116, clientY: 116 })
          win.flushRaf()
        })
        expect(slot.rectReads).toBe(1)
        expect(slot.getAttribute('data-apsis-metal-paused')).toBe('false')

        // U22: In-app motionLevel='off' immediately pauses shader even while pointer is near and OS reducedMotion=false
        act(() => {
          motionDynamic.setMotionLevel('off')
        })
        expect(slot.getAttribute('data-apsis-metal-paused')).toBe('true')
        expect(slot.getAttribute('data-apsis-metal-glow')).toBe('false')

        act(() => root.unmount())
        motionDynamic.resetMotionLevelForTest()
      },
      {
        reducedMotion: false,
        manualRaf: true,
        cssVars: {
          '--apsis-metal-strength': '0.55',
          '--apsis-metal-proximity': '200',
        },
      },
    )
  })
})

// ---------------------------------------------------------------------------
// D4A-17: ApsisWorkspaceDeleteModal preserves focus during `deleting` transition
// ---------------------------------------------------------------------------

describe('Step B D4A-17 — ApsisWorkspaceDeleteModal deleting focus preservation', () => {
  it('keeps focus inside dialog while deleting flips true and only restores to opener on close', async () => {
    await withMinimalDom(async ({ doc }) => {
      const opener = doc.createElement('button')
      doc.body.appendChild(opener)
      opener.focus()
      expect(doc.activeElement).toBe(opener)

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const baseProps = {
        target: { workspaceId: 'ws_demo', title: 'Demo', path: '/repo/demo' },
        ownedSessions: [
          {
            id: 's_1',
            title: 'Session 1',
            updatedAt: Date.now(),
            pinned: false,
            archived: false,
            running: false,
            blank: false,
          },
        ],
        attachedBtwCount: 0,
        extraRunningCount: 0,
        portalDialog: false,
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
        t: tZh,
      }

      act(() => {
        root.render(createElement(ApsisWorkspaceDeleteModal, { ...baseProps, deleting: false }))
      })
      const dialog = container.querySelector('[data-apsis-workspace-delete-dialog="true"]')!
      expect(dialog.getAttribute('tabindex')).toBe('-1')
      expect(dialog.contains(doc.activeElement)).toBe(true)

      const openerFocusBeforeDeleting = opener.focusCalls
      // Flip deleting=true -> MUST NOT prematurely restore focus to opener!
      act(() => {
        root.render(createElement(ApsisWorkspaceDeleteModal, { ...baseProps, deleting: true }))
      })
      expect(opener.focusCalls).toBe(openerFocusBeforeDeleting)
      expect(dialog.contains(doc.activeElement)).toBe(true)

      // Closing modal restores focus cleanly to opener
      act(() => {
        root.render(createElement(ApsisWorkspaceDeleteModal, { ...baseProps, target: null, deleting: false }))
      })
      expect(opener.focusCalls).toBe(openerFocusBeforeDeleting + 1)

      act(() => root.unmount())
    })
  })
})

// ---------------------------------------------------------------------------
// D4A-04 & D4A-18: Approval keyboard bridge fast-filter/rAF & zero-alloc palette sampler
// ---------------------------------------------------------------------------

describe('Step B D4A-04 & D4A-18 — Approval observer batching & ambient palette sampling', () => {
  it('D4A-04: ignores unrelated DOM token bursts and coalesces approval card mounts onto one rAF', async () => {
    await withMinimalDom(
      ({ doc, win }) => {
        const root = doc.createElement('div')
        doc.body.appendChild(root)
        const querySpy = vi.spyOn(root, 'querySelectorAll')
        const dispose = attachApprovalKeyboardBridge(root as unknown as Element)
        querySpy.mockClear()

        // 30 unrelated streaming text span mutations -> 0 querySelectorAll scans!
        for (let i = 0; i < 30; i += 1) {
          const span = doc.createElement('span')
          span.textContent = `tok-${i}`
          root.appendChild(span)
        }
        win.flushRaf()
        expect(querySpy).not.toHaveBeenCalled()

        // Mounting an approval card schedules 1 coalesced rAF and injects Esc/Enter keycaps
        const card = doc.createElement('div')
        card.setAttribute('data-approval-key', 'req-1')
        const outer = doc.createElement('div')
        const actions = doc.createElement('div')
        const rejectBtn = doc.createElement('button')
        const allowBtn = doc.createElement('button')
        actions.appendChild(rejectBtn)
        actions.appendChild(allowBtn)
        outer.appendChild(actions)
        card.appendChild(outer)
        root.appendChild(card)
        expect(rejectBtn.querySelector('[data-apsis-approval-kbd]')).toBeNull()

        win.flushRaf()
        expect(querySpy).toHaveBeenCalledTimes(1)
        expect(rejectBtn.querySelector('[data-apsis-approval-kbd]')?.textContent).toBe('Esc')
        expect(allowBtn.querySelector('[data-apsis-approval-kbd]')?.textContent).toBe('Enter')

        dispose()
      },
      { manualRaf: true },
    )
  })

  it('D4A-18: sampleAmbientColor interpolates smoothly across palette stops', () => {
    const pal = resolvePageAmbientPalette('nord')
    const out0 = new Float32Array(3)
    const outMid = new Float32Array(3)
    const outWrap = new Float32Array(3)
    sampleAmbientColor(pal, 0, 0.75, 1.5, out0, 0)
    sampleAmbientColor(pal, 2.5, 0.75, 1.5, outMid, 0)
    sampleAmbientColor(pal, 5, 0.75, 1.5, outWrap, 0)
    expect(out0[0]).toBeGreaterThanOrEqual(0)
    expect(out0[0]).toBeLessThanOrEqual(1)
    expect(outMid[1]).toBeGreaterThanOrEqual(0)
    expect(outMid[1]).toBeLessThanOrEqual(1)
    expect(outWrap[2]).toBeGreaterThanOrEqual(0)
    expect(outWrap[2]).toBeLessThanOrEqual(1)
  })
})
