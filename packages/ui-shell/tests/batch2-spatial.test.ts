import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  createApsisStoreHooks,
  type ApsisAgentProfileSnapshotLike,
  type ApsisCoreInfraSnapshotLike,
  type ApsisDeleteSessionPreviewLike,
  type ApsisMemorySnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import {
  animateFlipSlot,
  animateSpringSlot,
  buildSpringLinearEasing,
  cancelSpringSlot,
  classifyDampingRegime,
  evaluateSpring,
  getEffectiveMotionLevel,
  getMotionLevel,
  measureFlipDelta,
  MOTION_LEVEL_STORAGE_KEY,
  readPersistedMotionLevel,
  resetMotionLevelForTest,
  resolveEffectiveMotionLevel,
  sampleSpringKeyframes,
  sampleSpringValues,
  setMotionLevel,
  solveSpring,
  SPRING_PRESETS,
  subscribeMotionLevel,
} from '../src/client/motion/index.js'
import {
  createApsisLayoutStore,
  DEFAULT_SHELL_METRICS,
  DRAWER_PINNED_STORAGE_KEY,
  RAIL_DRAWER_GAP,
  readPersistedDrawerPinned,
  resolveShellGeometry,
  type StorageLike,
} from '../src/client/shell/layout-store.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  attachLiveInkFadeBridge,
  collectTurnOutlineFromDom,
  hasSessionPendingInteraction,
  resolveAmbientAuraState,
  resolveTurnElementFromDom,
  useSpatialShellBridge,
  type SpatialShellContextLike,
} from '../src/client/shell/ApsisSpatialBridge.js'
import type { InkFadeController } from '../src/client/prism/index.js'
import {
  ApsisLeftRail,
  ApsisSessionDrawer,
  buildCharacterNavItems,
  extractArchivedMessagesFromRecords,
  filterSessions,
  findLatestSessionForAgent,
  fuzzyMatchSession,
  groupSessions,
  resolveCharacterPresence,
  resolveTimeBucket,
  scoreFuzzyMatch,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import {
  ApsisAtlasPlaceholder,
  ApsisWindowSillHome,
  createApsisHeroFrameSlot,
  createApsisWindowSillBrandMarkSlot,
  createApsisWindowSillHeroOptionsSlot,
  deriveAwaySummaryItems,
  resolveGreetingKey,
} from '../src/client/home/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createMemoryStorage(initial?: Record<string, string>): StorageLike & {
  readonly data: Map<string, string>
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null
    },
    setItem(key, value) {
      data.set(key, value)
    },
  }
}

function createStaticStore<T>(value: T): HostObservable<T> {
  return {
    getSnapshot: () => value,
    subscribe: () => () => {},
  }
}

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

/**
 * Lightweight pure-Node DOM harness supporting React 18/19 `createRoot` + `act`
 * interactive event dispatching (clicks, input changes, keyboard/pointer events, focus, WAAPI).
 */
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
        const inner = rest.slice(5, closeIdx)
        if (matchesSelector(el, inner)) return false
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
            expected = expected.slice(1, -1).replace(/\\(["'\\])/g, '$1')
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
    const parts: string[] = []
    let depth = 0
    let start = 0
    for (let i = 0; i < selector.length; i += 1) {
      const ch = selector[i]
      if (ch === '(') depth += 1
      else if (ch === ')') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        parts.push(selector.slice(start, i))
        start = i + 1
      }
    }
    parts.push(selector.slice(start))
    return parts.some(part => matchSingleSelector(el, part))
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
      if (
        this.ownerDocument &&
        this.ownerDocument.activeElement &&
        child.contains(this.ownerDocument.activeElement)
      ) {
        const prev = this.ownerDocument.activeElement
        prev.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        this.ownerDocument.activeElement = this.ownerDocument.body
      }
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
    oninput: unknown = null
    readonly style: Record<string, unknown> & {
      setProperty(k: string, v: string): void
      removeProperty(k: string): void
      getPropertyValue(k: string): string
    }
    private _value = ''
    rectTop = 0
    rectLeft = 0
    rectWidth = 40
    rectHeight = 40
    animateCalls: Array<{ keyframes: unknown; options: unknown }> = []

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
    get classList() {
      const read = () => new Set(this.className.split(/\s+/).filter(Boolean))
      const write = (set: Set<string>) => {
        this.className = [...set].join(' ')
      }
      return {
        add: (...tokens: string[]) => {
          const set = read()
          for (const t of tokens) if (t) set.add(t)
          write(set)
        },
        remove: (...tokens: string[]) => {
          const set = read()
          for (const t of tokens) set.delete(t)
          write(set)
        },
        contains: (token: string) => read().has(token),
      }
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
      if (!this.ownerDocument) return
      const prev = this.ownerDocument.activeElement
      if (prev && prev !== this) {
        prev.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      }
      this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
    }
    select(): void {
      // No-op in minimal DOM
    }
    attachEvent(): void {
      // Satisfies React 18 IE-fallback polyfill when react-dom loads in Node before window exists
    }
    detachEvent(): void {
      // Paired no-op for attachEvent
    }
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    getBoundingClientRect() {
      return {
        left: this.rectLeft,
        top: this.rectTop,
        width: this.rectWidth,
        height: this.rectHeight,
        right: this.rectLeft + this.rectWidth,
        bottom: this.rectTop + this.rectHeight,
      }
    }
    animate(keyframes: unknown, options: unknown) {
      this.animateCalls.push({ keyframes, options })
      return {
        cancel: vi.fn(),
        commitStyles: vi.fn(),
        addEventListener: vi.fn(),
        finished: Promise.resolve(),
      }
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
        innerWidth: 1360,
        innerHeight: 860,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        getSelection: () => ({
          anchorNode: null,
          anchorOffset: 0,
          focusNode: null,
          focusOffset: 0,
          rangeCount: 0,
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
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
  return { doc, win: doc.defaultView, createFakeEvent, FakeElement }
}

function mountInteractive<T>(run: (env: ReturnType<typeof createInteractiveDom>) => T): T {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement

  try {
    return run(env)
  } finally {
    g.window = prevWindow
    g.document = prevDocument
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
  }
}

async function mountInteractiveAsync<T>(
  run: (env: ReturnType<typeof createInteractiveDom>) => Promise<T>,
): Promise<T> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement

  try {
    return await run(env)
  } finally {
    g.window = prevWindow
    g.document = prevDocument
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
  }
}

afterEach(() => {
  resetMotionLevelForTest()
})

// ---------------------------------------------------------------------------
// 1. Analytical Spring & Motion Engine
// ---------------------------------------------------------------------------

describe('Module 1 — Analytical Spring & Motion Engine (springEngine.ts)', () => {
  it('solves underdamped, critically-damped, and overdamped 2nd-order oscillators accurately', () => {
    // Underdamped (zeta < 1): overshoots 1 slightly, starts at 0, settles at 1
    const under = solveSpring({ stiffness: 400, damping: 20, mass: 1 })
    expect(under.regime).toBe('underdamped')
    expect(under.zeta).toBeLessThan(1)
    expect(evaluateSpring(under.config, 0).value).toBe(0)
    expect(under.samples.some(s => s.value > 1)).toBe(true)
    expect(under.samples[0]?.value).toBe(0)
    expect(under.samples[under.samples.length - 1]?.value).toBe(1)

    // Critically damped (zeta == 1, c = 2*sqrt(k*m) = 2*sqrt(400) = 40): monotonic, no overshoot
    const critical = solveSpring({ stiffness: 400, damping: 40, mass: 1 })
    expect(critical.regime).toBe('critically-damped')
    expect(Math.abs(critical.zeta - 1)).toBeLessThan(1e-4)
    expect(critical.samples.every(s => s.value >= 0 && s.value <= 1.0001)).toBe(true)
    expect(evaluateSpring(critical.config, 0.1).value).toBeGreaterThan(0.5)

    // Overdamped (zeta > 1): monotonic, slower approach, never overshoots
    const over = solveSpring({ stiffness: 200, damping: 60, mass: 1 })
    expect(over.regime).toBe('overdamped')
    expect(over.zeta).toBeGreaterThan(1)
    expect(over.samples.every(s => s.value >= 0 && s.value <= 1.0001)).toBe(true)
    expect(evaluateSpring(over.config, 1.5).value).toBeGreaterThan(0.99)
    expect(classifyDampingRegime(0.5)).toBe('underdamped')
    expect(classifyDampingRegime(1)).toBe('critically-damped')
    expect(classifyDampingRegime(1.6)).toBe('overdamped')
  })

  it('provides snappy / smooth / gentle presets with CSS linear() easing and keyframe sampling', () => {
    const snappy = solveSpring('snappy')
    const smooth = solveSpring('smooth')
    const gentle = solveSpring('gentle')

    expect(snappy.durationMs).toBeLessThan(smooth.durationMs)
    expect(smooth.durationMs).toBeLessThan(gentle.durationMs)
    expect(snappy.linearEasing).toMatch(/^linear\(0, .+, 1\)$/)
    expect(buildSpringLinearEasing('smooth')).toBe(smooth.linearEasing)

    // Caching returns exact same reference
    expect(solveSpring('snappy')).toBe(snappy)
    expect(Object.keys(SPRING_PRESETS).sort()).toEqual(['gentle', 'smooth', 'snappy'])

    const values = sampleSpringValues(10, 110, 'snappy', 10)
    expect(values).toHaveLength(11)
    expect(values[0]).toEqual({ offset: 0, value: 10 })
    expect(values[values.length - 1]).toEqual({ offset: 1, value: 110 })

    const keyframes = sampleSpringKeyframes('gentle', v => ({ opacity: v }), 8)
    expect(keyframes).toHaveLength(9)
    expect(keyframes[0]?.offset).toBe(0)
    expect(keyframes[8]?.offset).toBe(1)
  })

  it('persists motionLevel in localStorage, notifies subscribers, and converges with prefers-reduced-motion', () => {
    const storage = createMemoryStorage()
    expect(readPersistedMotionLevel(storage)).toBe('standard')

    const onChange = vi.fn()
    const unsub = subscribeMotionLevel(onChange)

    setMotionLevel('subtle', storage)
    expect(getMotionLevel()).toBe('subtle')
    expect(storage.getItem(MOTION_LEVEL_STORAGE_KEY)).toBe('subtle')
    expect(onChange).toHaveBeenCalledTimes(1)

    setMotionLevel('off', storage)
    expect(getMotionLevel()).toBe('off')
    expect(storage.getItem(MOTION_LEVEL_STORAGE_KEY)).toBe('off')
    expect(onChange).toHaveBeenCalledTimes(2)

    expect(resolveEffectiveMotionLevel('standard', false)).toBe('standard')
    expect(resolveEffectiveMotionLevel('subtle', false)).toBe('subtle')
    expect(resolveEffectiveMotionLevel('standard', true)).toBe('off')
    expect(resolveEffectiveMotionLevel('subtle', true)).toBe('off')
    expect(resolveEffectiveMotionLevel('off', false)).toBe('off')

    // System prefers-reduced-motion forces effective level to 'off'
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    g.window = {
      matchMedia: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    }
    try {
      setMotionLevel('standard', storage)
      expect(getMotionLevel()).toBe('standard')
      expect(getEffectiveMotionLevel()).toBe('off')
    } finally {
      g.window = prevWindow
    }

    unsub()
  })

  it('interrupts same-slot WAAPI animations smoothly without disturbing other slots and measures FLIP deltas', () => {
    const commit1 = vi.fn()
    const cancel1 = vi.fn()
    const commit2 = vi.fn()
    const cancel2 = vi.fn()
    const commitOther = vi.fn()
    const cancelOther = vi.fn()

    let callIdx = 0
    const mockAnims = [
      { commitStyles: commit1, cancel: cancel1, addEventListener: vi.fn() },
      { commitStyles: commitOther, cancel: cancelOther, addEventListener: vi.fn() },
      { commitStyles: commit2, cancel: cancel2, addEventListener: vi.fn() },
    ]
    const fakeEl = {
      animate: vi.fn(() => mockAnims[callIdx++]!),
    } as unknown as Element

    setMotionLevel('standard', createMemoryStorage())

    // Start slot 'move' and independent slot 'fade'
    const a1 = animateSpringSlot(fakeEl, 'move', [{ transform: 'translateY(12px)' }, { transform: 'none' }], 'snappy')
    const aOther = animateSpringSlot(fakeEl, 'fade', [{ opacity: 0 }, { opacity: 1 }], 'smooth')
    expect(a1).toBe(mockAnims[0])
    expect(aOther).toBe(mockAnims[1])

    // Supersede 'move' while in flight -> commits & cancels ONLY a1, leaving 'fade' untouched
    const a2 = animateSpringSlot(fakeEl, 'move', [{ transform: 'translateY(24px)' }, { transform: 'none' }], 'snappy')
    expect(a2).toBe(mockAnims[2])
    expect(commit1).toHaveBeenCalledTimes(1)
    expect(cancel1).toHaveBeenCalledTimes(1)
    expect(cancelOther).not.toHaveBeenCalled()

    // In 'off' motion level, cancels previous slot and skips starting a new animation
    const aOff = animateSpringSlot(fakeEl, 'move', [{ opacity: 0 }, { opacity: 1 }], { motionLevel: 'off' })
    expect(aOff).toBeNull()
    expect(commit2).toHaveBeenCalledTimes(1)
    expect(cancel2).toHaveBeenCalledTimes(1)

    cancelSpringSlot(fakeEl)
    expect(cancelOther).toHaveBeenCalledTimes(1)

    // FLIP delta measurement
    const delta = measureFlipDelta(
      { left: 10, top: 80, width: 40, height: 40 },
      { left: 10, top: 20, width: 40, height: 40 },
    )
    expect(delta.dx).toBe(0)
    expect(delta.dy).toBe(60)
    expect(delta.scaleX).toBe(1)
    expect(delta.isZero).toBe(false)
    expect(delta.toTransform()).toBe('translate3d(0.00px, 60.00px, 0)')

    const zeroDelta = measureFlipDelta(
      { left: 10, top: 20, width: 40, height: 40 },
      { left: 10.2, top: 19.9, width: 40, height: 40 },
    )
    expect(zeroDelta.isZero).toBe(true)
    expect(
      animateFlipSlot(
        fakeEl,
        'flip',
        { left: 10, top: 20, width: 40, height: 40 },
        { left: 10, top: 20, width: 40, height: 40 },
      ),
    ).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 2. Spatial Shell State Machine & Geometry Upgrade
// ---------------------------------------------------------------------------

describe('Module 2 — Spatial Shell Store & ApsisShellView v0.3 upgrades', () => {
  it('supports posture state machine (home/focus/page/atlas), persisted drawerPinned, and floating-card/docked-wing rightbarCardMode', () => {
    const storage = createMemoryStorage()
    const store = createApsisLayoutStore({
      initialWidth: 1800,
      initialPosture: 'home',
      spatialRailEnabled: true,
      storage,
    })

    expect(store.getState().posture).toBe('home')
    expect(store.getState().drawerPinned).toBe(false)
    expect(store.getState().rightbarCardMode).toBe('docked-wing')

    // Unpinned spatial rail leaves column 1 track at 0 (continuous window scenery)
    const gUnpinned = resolveShellGeometry(store.getState(), DEFAULT_SHELL_METRICS)
    expect(gUnpinned.posture).toBe('home')
    expect(gUnpinned.sideTrack).toBe(0)
    expect(gUnpinned.spatialLeftTrackW).toBe(0)
    expect(gUnpinned.drawerPinnedInFlow).toBe(false)

    // Pinning drawer persists to localStorage and pushes full-height column 1 into flow
    store.setDrawerPinned(true)
    expect(storage.getItem(DRAWER_PINNED_STORAGE_KEY)).toBe('true')
    expect(readPersistedDrawerPinned(storage)).toBe(true)
    const gPinned = resolveShellGeometry(store.getState(), DEFAULT_SHELL_METRICS)
    expect(gPinned.drawerPinnedInFlow).toBe(true)
    expect(gPinned.spatialLeftTrackW).toBe(12 + 52 + RAIL_DRAWER_GAP + 276)
    expect(gPinned.sideTrack).toBe(348)

    // Re-creating store hydrates drawerPinned=true from storage
    const store2 = createApsisLayoutStore({ initialWidth: 1800, spatialRailEnabled: true, storage })
    expect(store2.getState().drawerPinned).toBe(true)

    // Posture transitions (including atlas seam)
    store.setPosture('focus')
    expect(store.getState().posture).toBe('focus')
    store.setPosture('page')
    expect(store.getState().posture).toBe('page')
    store.setPosture('atlas')
    expect(store.getState().posture).toBe('atlas')

    // Rightbar card mode: wide-screen defaults to full-height docked-wing (UX-4); explicit floating-card still supported
    store.openRightbar(true, false)
    expect(resolveShellGeometry(store.getState()).rightbarMode).toBe('docked')
    expect(resolveShellGeometry(store.getState()).rightbarCardMode).toBe('docked-wing')

    store.setRightbarCardMode('floating-card')
    expect(store.getState().rightbarCardMode).toBe('floating-card')
    store.setRightbarWidth(460)
    expect(store.getState().rightbarCardMode).toBe('docked-wing')
    expect(resolveShellGeometry(store.getState()).rightbarCardMode).toBe('docked-wing')

    // Explicit switch back to floating-card
    store.setRightbarCardMode('floating-card')
    expect(store.getState().rightbarCardMode).toBe('floating-card')

    // Narrow <1600 floats without squeezing main reading column
    store.setAppWidth(1360)
    store.closeRightbar()
    store.openRightbar(true, false)
    const gNarrow = resolveShellGeometry(store.getState())
    expect(gNarrow.rightbarMode).toBe('float')
    expect(gNarrow.dockedTrackW).toBe(0)
  })

  it('renders ApsisShellView with spatial rail, fit-content/pinned drawer, page glass shell, rightbar floating-card, aura & outline mounts', () => {
    const store = createApsisLayoutStore({
      initialWidth: 1800,
      initialPosture: 'focus',
      spatialRailEnabled: true,
      initialRightbarCardMode: 'floating-card',
      storage: createMemoryStorage(),
    })
    store.openRightbar(true, false)
    store.setFloatingDrawerOpen(true)

    const htmlFocus = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        floatingDrawerOpen: true,
        drawerPinned: false,
        railContent: createElement('div', null, 'RAIL_NODE'),
        sessionDrawerContent: createElement('div', null, 'DRAWER_NODE'),
        mainContent: createElement('div', null, 'MAIN_FOCUS'),
        rightbarContent: createElement('div', null, 'RIGHT_CARD'),
        bottomAuraContent: createElement('div', null, 'AURA_NODE'),
        edgeOutlineContent: createElement('div', null, 'OUTLINE_NODE'),
        t: tZh,
      }),
    )

    expect(htmlFocus).toContain('data-apsis-posture="focus"')
    expect(htmlFocus).toContain('data-apsis-spatial-rail="true"')
    expect(htmlFocus).toContain('data-apsis-floating-drawer-open="true"')
    expect(htmlFocus).toContain('data-apsis-rightbar-card-mode="floating-card"')
    expect(htmlFocus).toContain('data-apsis-rightbar-card-wrap="floating-card"')
    expect(htmlFocus).toContain('data-apsis-slot="rail"')
    expect(htmlFocus).toContain('data-apsis-slot="session-drawer"')
    expect(htmlFocus).toContain('data-apsis-slot="bottom-aura"')
    expect(htmlFocus).toContain('data-apsis-slot="edge-outline"')
    expect(htmlFocus).toContain('RAIL_NODE')
    expect(htmlFocus).toContain('DRAWER_NODE')
    expect(htmlFocus).toContain('AURA_NODE')
    expect(htmlFocus).toContain('OUTLINE_NODE')

    // Page posture renders wide centered crystal glass shell
    store.setPosture('page')
    const htmlPage = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        railContent: createElement('div', null, 'RAIL_NODE'),
        mainContent: createElement('div', null, 'SETTINGS_PAGE'),
        t: tZh,
      }),
    )
    expect(htmlPage).toContain('data-apsis-posture="page"')
    expect(htmlPage).toContain('data-apsis-page-shell="true"')
    expect(htmlPage).toContain('SETTINGS_PAGE')
  })
})

// ---------------------------------------------------------------------------
// 3. Left 52px Floating Character Rail & Session Drawer
// ---------------------------------------------------------------------------

describe('Module 3 — Session model, Left Rail & Session Drawer', () => {
  const fixedNow = new Date(2026, 11, 1, 15, 0, 0).getTime()
  const todayTs = new Date(2026, 11, 1, 11, 30, 0).getTime()
  const yesterdayTs = new Date(2026, 10, 30, 18, 0, 0).getTime()
  const earlierTs = new Date(2026, 10, 20, 9, 0, 0).getTime()

  const sampleSessions: readonly NavigationSessionItem[] = [
    {
      id: 's_alpha_1',
      title: 'UI-Shell Spatial Architecture',
      agentId: 'agent_a',
      modeKind: 'chat',
      workspaceId: 'ws_apsis',
      workspaceTitle: 'Apsis',
      updatedAt: todayTs,
      running: false,
      pinned: true,
    },
    {
      id: 's_alpha_2',
      title: 'Spring_Engine Benchmark Task',
      agentId: 'agent_a',
      modeKind: 'task',
      cwd: 'D:\\workspace\\Apsis\\repo',
      updatedAt: yesterdayTs,
      running: true,
      isFork: true,
    },
    {
      id: 's_beta_1',
      title: 'Rain Shader Review',
      agentId: 'agent_b',
      modeKind: 'chat',
      updatedAt: earlierTs,
      running: false,
    },
    {
      id: 's_archived',
      title: 'Old Archived Notes',
      agentId: 'agent_a',
      updatedAt: earlierTs,
      archived: true,
    },
  ]

  it('implements [H24] tolerant fuzzy search across case, spaces, hyphens, underscores, and subsequences', () => {
    expect(fuzzyMatchSession('', 'anything')).toBe(true)
    expect(fuzzyMatchSession('ui shell', 'UI-Shell Spatial Architecture')).toBe(true)
    expect(fuzzyMatchSession('ui_shell', 'UI-Shell Spatial Architecture')).toBe(true)
    expect(fuzzyMatchSession('usf', 'ui-shell-frame')).toBe(true)
    expect(fuzzyMatchSession('spring task', 'Spring_Engine Benchmark Task')).toBe(true)
    expect(fuzzyMatchSession('空间壳', '悬浮空间壳升级')).toBe(true)
    expect(fuzzyMatchSession('nonexistent', 'UI-Shell Spatial Architecture')).toBe(false)
    expect(scoreFuzzyMatch('ui-shell', 'UI-Shell Spatial')).toBeGreaterThan(
      scoreFuzzyMatch('uisl', 'UI-Shell Spatial'),
    )
  })

  it('resolves 4-state character presence (busy / awake / solo / sleep) accurately', () => {
    const memorySnap: ApsisMemorySnapshotLike = {
      agents: {
        agent_solo_dream: { dreaming: { state: 'running' } },
        agent_idle_stale: { dreaming: { state: 'idle' } },
      },
    }
    const coreInfraSnap: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        runningTasks: [{ id: 't1', kind: 'solo', scopeKey: 'agent:agent_solo_task' }],
        queuedTasks: [],
      },
    }

    // agent_a has a running session -> busy
    expect(
      resolveCharacterPresence('agent_a', sampleSessions, memorySnap, coreInfraSnap, {
        nowMs: fixedNow,
      }),
    ).toBe('busy')

    // agent_awake has a non-running recent session -> awake
    expect(
      resolveCharacterPresence(
        'agent_awake',
        [{ id: 's_ok', agentId: 'agent_awake', updatedAt: todayTs, running: false }],
        memorySnap,
        coreInfraSnap,
        { nowMs: fixedNow },
      ),
    ).toBe('awake')

    // Dreaming running or background scheduler task -> solo
    expect(
      resolveCharacterPresence('agent_solo_dream', [], memorySnap, coreInfraSnap, {
        nowMs: fixedNow,
      }),
    ).toBe('solo')
    expect(
      resolveCharacterPresence('agent_solo_task', [], memorySnap, coreInfraSnap, {
        nowMs: fixedNow,
      }),
    ).toBe('solo')

    // Only stale (>24h) or zero sessions -> sleep
    expect(
      resolveCharacterPresence('agent_b', sampleSessions, memorySnap, coreInfraSnap, {
        nowMs: fixedNow,
      }),
    ).toBe('sleep')
    expect(
      resolveCharacterPresence('agent_idle_stale', [], memorySnap, coreInfraSnap, {
        nowMs: fixedNow,
      }),
    ).toBe('sleep')
  })

  it('filters by character / all overview and groups cleanly by time (today/yesterday/earlier) and workspace', () => {
    expect(resolveTimeBucket(todayTs, fixedNow)).toBe('today')
    expect(resolveTimeBucket(yesterdayTs, fixedNow)).toBe('yesterday')
    expect(resolveTimeBucket(earlierTs, fixedNow)).toBe('earlier')

    const charFiltered = filterSessions(sampleSessions, { scope: 'agent_a' })
    expect(charFiltered.map(s => s.id)).toEqual(['s_alpha_1', 's_alpha_2'])

    const allFiltered = filterSessions(sampleSessions, { scope: 'all' })
    expect(allFiltered.map(s => s.id)).toEqual(['s_alpha_1', 's_alpha_2', 's_beta_1'])

    const timeGroups = groupSessions(allFiltered, 'time', { nowMs: fixedNow })
    expect(timeGroups.map(g => g.timeBucket)).toEqual(['today', 'yesterday', 'earlier'])

    const wsGroups = groupSessions(
      [
        ...allFiltered,
        {
          id: 's_ws_task',
          title: 'Workspace Task',
          agentId: 'agent_a',
          modeKind: 'task',
          workspaceId: 'ws_repo',
          workspacePath: 'D:\\workspace\\Apsis\\repo',
          updatedAt: yesterdayTs,
        },
      ],
      'workspace',
      {
        dailyChatLabel: tZh('drawer.workspace.dailyChat'),
      },
    )
    // UX-2: `apsis-chat` & unbound sessions land in Daily Chat ranked equally by recency (`todayTs > yesterdayTs`)
    expect(wsGroups.map(g => g.label)).toEqual([tZh('drawer.workspace.dailyChat'), 'repo'])
    expect(wsGroups[0]?.isDailyChat).toBe(true)
    expect(wsGroups[0]?.isDeletableWorkspace).toBe(false)
    expect(wsGroups[1]?.isDeletableWorkspace).toBe(true)

    // Latest session picks running session first
    expect(findLatestSessionForAgent(sampleSessions, 'agent_a')?.id).toBe('s_alpha_2')
  })

  it('renders ApsisLeftRail with 4-state dots, aria-current, and supports keyboard roving navigation + character click', () => {
    const characters = buildCharacterNavItems(
      [
        { agentId: 'agent_a', displayName: 'Profile A' },
        { agentId: 'agent_b', displayName: 'Profile B' },
      ],
      sampleSessions,
      null,
      null,
      { nowMs: fixedNow },
    )

    mountInteractive(({ doc, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const onSelectCharacter = vi.fn()
      const onRequestOpenDrawer = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisLeftRail, {
            activeId: 'home',
            characters,
            onSelectCharacter,
            onRequestOpenDrawer,
            t: tEn,
          }),
        )
      })

      const homeBtn = container.querySelector('[data-apsis-rail-id="home"]')!
      expect(homeBtn.getAttribute('aria-current')).toBe('page')

      const charABtn = container.querySelector('[data-apsis-character-id="agent_a"]')!
      expect(charABtn.getAttribute('data-apsis-presence')).toBe('busy')

      // Click character A -> jumps straight to its latest active session
      act(() => {
        charABtn.click()
      })
      expect(onSelectCharacter).toHaveBeenCalledWith('agent_a', 's_alpha_2')

      // ArrowDown moves keyboard focus from home -> atlas
      act(() => {
        homeBtn.focus()
        homeBtn.dispatchEvent(
          createFakeEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
        )
      })
      expect(doc.activeElement?.getAttribute('data-apsis-rail-id')).toBe('atlas')

      // Re-clicking active character requests drawer open
      act(() => {
        root.render(
          createElement(ApsisLeftRail, {
            activeId: 'character:agent_a',
            characters,
            onSelectCharacter,
            onRequestOpenDrawer,
            t: tEn,
          }),
        )
      })
      act(() => {
        container.querySelector('[data-apsis-character-id="agent_a"]')!.click()
      })
      expect(onRequestOpenDrawer).toHaveBeenCalledWith('agent_a')

      act(() => {
        root.unmount()
      })
    })
  })

  it('supports inline rename (Enter/Esc), pin/fork/handoff/archive, and preview-gated cascade delete blocking active/live sessions', async () => {
    await mountInteractiveAsync(async ({ doc, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const onRenameSession = vi.fn()
      const onTogglePinSession = vi.fn()
      const onForkSession = vi.fn()
      const onHandoffToTask = vi.fn()
      const onArchiveSession = vi.fn()
      const onTogglePin = vi.fn()

      const previewDeleteSession = vi.fn(
        async (sessionId: string): Promise<ApsisDeleteSessionPreviewLike> => ({
          sessionId,
          agentId: 'agent_b',
          cascadedSessionIds: ['s_beta_fork_1', 's_beta_fork_2'],
          affectedAgentIds: ['agent_b'],
          isLive: false,
        }),
      )
      const deleteSession = vi.fn(async () => ({
        sessionId: 's_beta_1',
        agentId: 'agent_b',
        cascadedSessionIds: ['s_beta_fork_1', 's_beta_fork_2'],
        deletedItemIds: ['m1'],
      }))

      act(() => {
        root.render(
          createElement(ApsisSessionDrawer, {
            sessions: sampleSessions,
            activeSessionId: 's_alpha_1',
            activeCharacterId: 'agent_a',
            activeCharacterName: 'Profile A',
            defaultScope: 'all',
            pinned: false,
            onTogglePin,
            onRenameSession,
            onTogglePinSession,
            onForkSession,
            onHandoffToTask,
            onArchiveSession,
            previewDeleteSession,
            deleteSession,
            nowMs: fixedNow,
            portalDialog: false,
            t: tZh,
          }),
        )
      })

      // Toggle drawer pin button
      act(() => {
        container.querySelector('[data-apsis-drawer-pin="true"]')!.click()
      })
      expect(onTogglePin).toHaveBeenCalledWith(true)

      const clickRowMenuAction = (rowId: string, actionName: string): void => {
        act(() => {
          const row = container.querySelector(`[data-apsis-session-row="${rowId}"]`)!
          row.querySelector('[data-apsis-row-menu-trigger="true"]')!.click()
        })
        const menu = container.querySelector('[data-apsis-drawer-menu="true"]')!
        expect(menu).not.toBeNull()
        act(() => {
          menu.querySelector(`[data-apsis-row-action="${actionName}"]`)!.click()
        })
      }

      // W-19: Quiet trailing timestamps render on rows and 6 hover icons are collapsed into single `⋯` menu
      const betaRow = container.querySelector('[data-apsis-session-row="s_beta_1"]')!
      expect(betaRow.querySelector('[data-apsis-row-time="true"]')).not.toBeNull()
      expect(betaRow.querySelector('[data-apsis-row-action="rename"]')).toBeNull()

      // Inline rename on s_beta_1: open via `⋯` menu -> Esc cancels -> open -> Enter commits
      clickRowMenuAction('s_beta_1', 'rename')
      let renameInput = container.querySelector('[data-apsis-rename-input="true"]')!
      expect(renameInput).not.toBeNull()
      act(() => {
        renameInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      expect(container.querySelector('[data-apsis-rename-input="true"]')).toBeNull()
      expect(onRenameSession).not.toHaveBeenCalled()

      clickRowMenuAction('s_beta_1', 'rename')
      renameInput = container.querySelector('[data-apsis-rename-input="true"]')!
      act(() => {
        renameInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
      })
      expect(onRenameSession).toHaveBeenCalledWith('s_beta_1', 'Rain Shader Review')

      // Pin, Fork, Handoff, Archive callbacks via unified `⋯` menu
      clickRowMenuAction('s_beta_1', 'pin')
      clickRowMenuAction('s_beta_1', 'fork')
      clickRowMenuAction('s_beta_1', 'handoff')
      clickRowMenuAction('s_beta_1', 'archive')
      expect(onTogglePinSession).toHaveBeenCalledWith('s_beta_1', true)
      expect(onForkSession).toHaveBeenCalledWith('s_beta_1')
      expect(onHandoffToTask).toHaveBeenCalledWith('s_beta_1')
      expect(onArchiveSession).toHaveBeenCalledWith('s_beta_1')

      // W-01: Active IDLE session CAN open delete confirmation; self-only cascadedSessionIds renders singleSummary (no derived list)
      previewDeleteSession.mockResolvedValueOnce({
        sessionId: 's_alpha_1',
        agentId: 'agent_a',
        cascadedSessionIds: ['s_alpha_1'],
        affectedAgentIds: ['agent_a'],
        isLive: false,
      })
      clickRowMenuAction('s_alpha_1', 'delete')
      await act(async () => {
        await Promise.resolve()
      })
      expect(container.querySelector('[data-apsis-delete-blocked]')).toBeNull()
      expect(previewDeleteSession).toHaveBeenCalledWith('s_alpha_1', 'agent_a')
      const activeIdleDialog = container.querySelector('[data-apsis-delete-dialog="true"]')!
      expect(activeIdleDialog).not.toBeNull()
      expect(activeIdleDialog.textContent).toContain(tZh('drawer.delete.singleSummary'))
      expect(activeIdleDialog.querySelector('[data-apsis-cascade-list="true"]')).toBeNull()
      // Close dialog via Escape before continuing
      act(() => {
        doc.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(container.querySelector('[data-apsis-delete-dialog="true"]')).toBeNull()
      expect(deleteSession).not.toHaveBeenCalled()

      // Running session delete is strictly intercepted
      clickRowMenuAction('s_alpha_2', 'delete')
      expect(container.querySelector('[data-apsis-delete-blocked="live"]')).not.toBeNull()
      expect(deleteSession).not.toHaveBeenCalled()

      // Idle non-active session delete triggers previewDeleteSession first, shows cascade preview, then confirms
      clickRowMenuAction('s_beta_1', 'delete')
      await act(async () => {
        await Promise.resolve()
      })
      expect(previewDeleteSession).toHaveBeenCalledWith('s_beta_1', 'agent_b')
      const dialog = container.querySelector('[data-apsis-delete-dialog="true"]')!
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).toContain('2')
      expect(deleteSession).not.toHaveBeenCalled()

      await act(async () => {
        dialog.querySelector('[data-apsis-delete-confirm="true"]')!.click()
        await Promise.resolve()
      })
      expect(deleteSession).toHaveBeenCalledWith('s_beta_1', {
        agentId: 'agent_b',
        forbidLive: true,
        activeSessionId: 's_alpha_1',
      })
      expect(container.querySelector('[data-apsis-delete-dialog="true"]')).toBeNull()

      // When previewDeleteSession reports isLive: true, confirm button MUST stay disabled
      previewDeleteSession.mockResolvedValueOnce({
        sessionId: 's_beta_1',
        agentId: 'agent_b',
        cascadedSessionIds: [],
        affectedAgentIds: ['agent_b'],
        isLive: true,
      })
      clickRowMenuAction('s_beta_1', 'delete')
      await act(async () => {
        await Promise.resolve()
      })
      const liveDialog = container.querySelector('[data-apsis-delete-dialog="true"]')!
      expect(liveDialog.querySelector('[data-apsis-delete-live="true"]')).not.toBeNull()
      expect(liveDialog.querySelector('[data-apsis-delete-confirm="true"]')!.disabled).toBe(true)

      act(() => {
        root.unmount()
      })
    })
  })
})

// ---------------------------------------------------------------------------
// 4. Unified Window Sill Home, DSH Hero Adapters & Atlas Placeholder
// ---------------------------------------------------------------------------

describe('Module 4 — Unified Window Sill Home, DSH Hero Adapters & Atlas Placeholder', () => {
  const sampleChars: readonly NavigationCharacterItem[] = [
    {
      agentId: 'p1',
      displayName: 'Alpha',
      presence: 'awake',
      activeSessionCount: 2,
      runningSessionCount: 0,
      latestSessionId: 's1',
    },
    {
      agentId: 'p2',
      displayName: 'Beta',
      presence: 'solo',
      activeSessionCount: 1,
      runningSessionCount: 0,
      latestSessionId: 's2',
    },
  ]

  const sampleMemorySnap: ApsisMemorySnapshotLike = {
    agents: {
      p1: {
        soloAwaySummary: 'Indexed 4 architecture notes',
        dreaming: { state: 'idle', lastCompletedAt: 1700000000000 },
        pendingGrowthProposals: [{ id: 'g1' }, { id: 'g2' }],
      },
    },
  }

  it('resolves time-of-day greetings and derives away summary items cleanly', () => {
    expect(resolveGreetingKey(8)).toBe('home.greeting.morning')
    expect(resolveGreetingKey(14)).toBe('home.greeting.afternoon')
    expect(resolveGreetingKey(20)).toBe('home.greeting.evening')
    expect(resolveGreetingKey(2)).toBe('home.greeting.night')
    expect(resolveGreetingKey(23)).toBe('home.greeting.night')

    const items = deriveAwaySummaryItems(sampleMemorySnap, tZh)
    expect(items.map(i => i.kind)).toEqual(['solo', 'dreaming', 'growth'])
    expect(items[0]?.text).toBe('Indexed 4 architecture notes')
    expect(items[1]?.text).toBe(tZh('home.away.dreamingDone'))
    expect(items[2]?.text).toBe(tZh('home.away.pendingGrowth', { count: 2 }))
  })

  it('renders ApsisWindowSillHome with conditional workspace pill, outside-label memory 3-way control, and Batch 3 backgroundSlot', () => {
    const readyMemory = {
      sessionId: 's_new',
      availability: 'ready' as const,
      mode: 'write' as const,
      isPendingDelete: false,
      isForkReadonly: false,
      locked: false,
      canSwitch: true,
      displayVariant: 'ghost' as const,
    }

    // Chat mode hides workspace capsule
    const chatHtml = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        characters: sampleChars,
        activeAgentId: 'p1',
        modeKind: 'chat',
        memory: readyMemory,
        memorySnapshot: sampleMemorySnap,
        now: 9,
        backgroundSlot: createElement('canvas', { 'data-rain-stub': 'v7' }),
        onSelectAgent: vi.fn(),
        onSelectMode: vi.fn(),
        onSelectMemoryMode: vi.fn(),
        t: tZh,
      }),
    )

    expect(chatHtml).toContain(tZh('home.greeting.morning'))
    expect(chatHtml).toContain('data-apsis-whos-home="true"')
    expect(chatHtml).toContain('data-apsis-away-strip="true"')
    expect(chatHtml).toContain('data-apsis-home-background="true"')
    expect(chatHtml).toContain('data-rain-stub="v7"')
    expect(chatHtml).toContain('data-apsis-hero-memory="true"')
    expect(chatHtml).toContain(tZh('chat.memory.mode.write'))
    expect(chatHtml).toContain(tZh('chat.memory.mode.readonly'))
    expect(chatHtml).toContain(tZh('chat.memory.mode.incognito'))
    expect(chatHtml).not.toContain('data-apsis-home-workspace="true"')

    // Task mode automatically reveals workspace capsule
    const taskHtml = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        characters: sampleChars,
        activeAgentId: 'p1',
        modeKind: 'task',
        workspaceLabel: 'Apsis/repo',
        memory: readyMemory,
        now: 21,
        onSelectAgent: vi.fn(),
        onSelectMode: vi.fn(),
        onOpenWorkspacePicker: vi.fn(),
        t: tZh,
      }),
    )
    expect(taskHtml).toContain(tZh('home.greeting.evening'))
    expect(taskHtml).toContain('data-apsis-home-workspace="true"')
    expect(taskHtml).toContain('Apsis/repo')
  })

  it('keeps DSH conversation.hero.frame children mounted across hero: true -> false without remounting', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const agentsSnap: ApsisAgentProfileSnapshotLike = {
        defaultAgentId: 'p1',
        activeAgentId: 'p1',
        profiles: [{ agentId: 'p1', displayName: 'Alpha' }],
      }
      const hooks = createApsisStoreHooks({
        agentProfile: { store: createStaticStore(agentsSnap) },
        memory: { store: createStaticStore(sampleMemorySnap) },
        coreInfra: { store: createStaticStore(null) },
      })
      const HeroFrame = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({}),
        resolveT: () => tZh,
        renderBackground: () => createElement('div', { 'data-rain-layer': 'ready' }),
      })

      let mountCount = 0
      function PersistentComposerProbe() {
        useEffect(() => {
          mountCount += 1
        }, [])
        return createElement('div', { 'data-persistent-composer': 'alive' }, 'COMPOSER')
      }

      act(() => {
        root.render(
          createElement(HeroFrame, { hero: true, sessionId: 's_blank' }, createElement(PersistentComposerProbe)),
        )
      })
      expect(mountCount).toBe(1)
      expect(container.querySelector('[data-apsis-hero-welcome="true"]')).not.toBeNull()
      expect(container.querySelector('[data-rain-layer="ready"]')).not.toBeNull()

      // Transition to active chat (`hero: false`): welcome & rain leave, composer NEVER remounts
      act(() => {
        root.render(
          createElement(HeroFrame, { hero: false, sessionId: 's_blank' }, createElement(PersistentComposerProbe)),
        )
      })
      expect(mountCount).toBe(1)
      expect(container.querySelector('[data-apsis-hero-welcome="true"]')).toBeNull()
      expect(container.querySelector('[data-persistent-composer="alive"]')).not.toBeNull()

      // BrandMark & HeroOptions slot factories render cleanly with Batch 1 memory gate
      const BrandMarkSlot = createApsisWindowSillBrandMarkSlot({
        hooks,
        getClients: () => ({}),
        resolveT: () => tEn,
      })
      const HeroOptionsSlot = createApsisWindowSillHeroOptionsSlot({
        hooks,
        getClients: () => ({
          memory: {
            store: createStaticStore({ sessionModes: { s_blank: 'write' } }),
            setSessionMode: vi.fn(async () => {}),
          },
          agentProfile: {
            store: createStaticStore(agentsSnap),
            selectSessionMode: vi.fn(async () => {}),
          },
        }),
        resolveT: () => tEn,
      })

      const brandHtml = renderToStaticMarkup(createElement(BrandMarkSlot, { size: 34 }))
      expect(brandHtml).toContain('data-apsis-hero-brand="true"')

      const optionsHtml = renderToStaticMarkup(
        createElement(HeroOptionsSlot, {
          sessionId: 's_blank',
          useSession: sel => sel({ blank: true }),
        }),
      )
      expect(optionsHtml).toContain('data-apsis-hero-options="true"')
      expect(optionsHtml).toContain('data-apsis-hero-mode-row="true"')
      expect(optionsHtml).toContain('data-apsis-hero-memory="true"')

      act(() => {
        root.unmount()
      })
    })
  })

  it('renders ApsisAtlasPlaceholder with neutral bilingual copy and one-click return callback', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const onBack = vi.fn()

      act(() => {
        root.render(createElement(ApsisAtlasPlaceholder, { onReturnToWorkspace: onBack, t: tZh }))
      })

      const stage = container.querySelector('[data-apsis-atlas-placeholder="true"]')!
      expect(stage.textContent).toContain(tZh('home.atlasPlaceholder.title'))
      expect(stage.textContent).toContain(tZh('home.atlasPlaceholder.back'))

      act(() => {
        container.querySelector('[data-apsis-atlas-back="true"]')!.click()
      })
      expect(onBack).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    })
  })

  it('keeps all new Batch 2 CSS modules strictly layered inside @layer apsis-base with zero hardcoded visual literals', () => {
    const cssFiles = [
      'src/client/navigation/ApsisLeftRail.module.css',
      'src/client/navigation/ApsisSessionDrawer.module.css',
      'src/client/home/ApsisWindowSillHome.module.css',
      'src/client/home/ApsisAtlasPlaceholder.module.css',
    ]

    for (const rel of cssFiles) {
      const text = readFileSync(resolve(pkgRoot, rel), 'utf8')
      expect(text.trimStart().startsWith('@layer apsis-base {')).toBe(true)
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '')
      expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(stripped).not.toMatch(/\brgba?\s*\(/)
      expect(stripped).not.toMatch(/\b0\.5px\b/)
      expect(stripped).not.toMatch(/\b[1-9]\d*(?:\.\d+)?px\b/)
      expect(stripped).not.toMatch(/\b[1-9]\d*ms\b/)
    }
  })
})

// ---------------------------------------------------------------------------
// 5. Round 2 Review Fixes (H6, M6, M12, M13, M16, Low 1 & Low 2)
// ---------------------------------------------------------------------------

describe('Round 2 Review Fixes — H6, M6, M12, M13, M16, Low 1 & Low 2', () => {
  it('H6: hero character card resolves active blank session via DSH useSessions / ctx, highlights true session binding, and awaits bindSession before setActiveAgent', async () => {
    await mountInteractiveAsync(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const callOrder: string[] = []
      const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
        defaultAgentId: 'agent_a',
        // Global activeAgentId intentionally diverges from the blank session's real bound agent
        activeAgentId: 'agent_b',
        profiles: [
          { agentId: 'agent_a', displayName: 'Alpha' },
          { agentId: 'agent_b', displayName: 'Beta' },
        ],
        sessions: {
          blank_1: {
            sessionId: 'blank_1',
            agentId: 'agent_a',
            presetId: 'apsis-chat',
            modeKind: 'chat',
            locked: false,
          },
        },
      })

      const bindSession = vi.fn(async (sid: string, aid: string) => {
        callOrder.push(`bind:${sid}:${aid}`)
        await Promise.resolve()
        const prev = agentsStore.getSnapshot()!
        agentsStore.set({
          ...prev,
          sessions: {
            ...prev.sessions,
            [sid]: {
              sessionId: sid,
              agentId: aid,
              presetId: 'apsis-chat',
              modeKind: 'chat',
              locked: false,
            },
          },
        })
      })
      const setActiveAgent = vi.fn(async (aid: string) => {
        callOrder.push(`active:${aid}`)
        const prev = agentsStore.getSnapshot()!
        agentsStore.set({ ...prev, activeAgentId: aid })
      })

      const hooks = createApsisStoreHooks({
        agentProfile: { store: agentsStore, bindSession, setActiveAgent },
        memory: { store: createStaticStore(null) },
        coreInfra: { store: createStaticStore(null) },
      })

      const HeroFrame = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({
          agentProfile: { store: agentsStore, bindSession, setActiveAgent },
        }),
        resolveT: () => tZh,
      })

      const hostSessionsSnap = {
        byId: {
          blank_1: {
            id: 'blank_1',
            blank: true,
            retainedBy: { mainView: 1 },
          },
        },
      }
      const useSessions = <R,>(selector: (s: typeof hostSessionsSnap | undefined) => R): R =>
        selector(hostSessionsSnap)

      let childMountCount = 0
      function ComposerProbe() {
        useEffect(() => {
          childMountCount += 1
        }, [])
        return createElement('div', { 'data-probe': 'ok' }, 'COMPOSER')
      }

      // Render WITHOUT explicit `sessionId` prop (exactly how DSH invokes `conversation.hero.frame`)
      act(() => {
        root.render(
          createElement(HeroFrame, { hero: true, useSessions }, createElement(ComposerProbe)),
        )
      })

      // Highlight must follow real blank session binding (`agent_a`), NOT divergent global `activeAgentId`
      expect(
        container.querySelector('[data-apsis-home-char="agent_a"]')?.getAttribute('data-selected'),
      ).toBe('true')
      expect(
        container.querySelector('[data-apsis-home-char="agent_b"]')?.getAttribute('data-selected'),
      ).toBe('false')

      // Click Beta -> MUST await bindSession('blank_1', 'agent_b') BEFORE setActiveAgent('agent_b')
      await act(async () => {
        container.querySelector('[data-apsis-home-char="agent_b"]')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(callOrder).toEqual(['bind:blank_1:agent_b', 'active:agent_b'])
      expect(
        container.querySelector('[data-apsis-home-char="agent_b"]')?.getAttribute('data-selected'),
      ).toBe('true')
      expect(childMountCount).toBe(1)

      // Also verify `deps.ctx` fallback when `useSessions` is absent
      const ctxSessionsStore = createMutableStore({
        byId: {
          blank_ctx: {
            id: 'blank_ctx',
            blank: true,
            retainedBy: { mainView: 1 },
          },
        },
      })
      const HeroFrameCtx = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({
          agentProfile: { store: agentsStore, bindSession, setActiveAgent },
        }),
        ctx: {
          get: name => (name === 'sessions' ? { list: ctxSessionsStore } : undefined),
        },
        resolveT: () => tZh,
      })

      callOrder.length = 0
      act(() => {
        root.render(createElement(HeroFrameCtx, { hero: true }, createElement(ComposerProbe)))
      })
      await act(async () => {
        container.querySelector('[data-apsis-home-char="agent_a"]')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(callOrder).toEqual(['bind:blank_ctx:agent_a', 'active:agent_a'])

      act(() => {
        root.unmount()
      })
    })
  })

  it('M12: hovering character B previews B in the floating drawer without mutating activeRailId so clicking B still opens B latest session', () => {
    mountInteractive(({ doc, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const sessionsStore = createMutableStore({
        ids: ['s_a1', 's_b1'],
        byId: {
          s_a1: {
            id: 's_a1',
            title: 'Alpha Session',
            blank: false,
            running: false,
            updatedAt: 2000,
            retainedBy: { mainView: 1 },
          },
          s_b1: {
            id: 's_b1',
            title: 'Beta Session',
            blank: false,
            running: false,
            updatedAt: 3000,
            retainedBy: { mainView: 0 },
          },
        },
      })
      const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
        defaultAgentId: 'agent_a',
        activeAgentId: 'agent_a',
        profiles: [
          { agentId: 'agent_a', displayName: 'Alpha' },
          { agentId: 'agent_b', displayName: 'Beta' },
        ],
        sessions: {
          s_a1: { sessionId: 's_a1', agentId: 'agent_a', presetId: 'apsis-chat', modeKind: 'chat', locked: true },
          s_b1: { sessionId: 's_b1', agentId: 'agent_b', presetId: 'apsis-chat', modeKind: 'chat', locked: true },
        },
      })
      const openSession = vi.fn()
      const ctx: SpatialShellContextLike = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'uiWorkspace') return { openSession }
          if (name === 'apsisAgentProfileClient') return { store: agentsStore }
          if (name === 'apsisMemoryClient') return { store: createStaticStore(null) }
          if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
          return undefined
        },
      }
      const layoutStore = createApsisLayoutStore({
        initialWidth: 1600,
        initialPosture: 'focus',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })

      function BridgeHost() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: vi.fn() },
          activePanelId: null,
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
          createElement('div', { 'data-apsis-slot': 'main' }),
          bridge.railContent,
          bridge.sessionDrawerContent,
        )
      }

      act(() => {
        root.render(createElement(BridgeHost))
      })

      const rail = container.querySelector('[data-apsis-left-rail="true"]')!
      expect(rail.getAttribute('data-apsis-rail-active')).toBe('character:agent_a')

      const charBBtn = container.querySelector('[data-apsis-character-id="agent_b"]')!
      // Mouse hover over Character B -> previews Beta in drawer & opens floating drawer,
      // while `activeRailId` MUST remain `character:agent_a`
      act(() => {
        charBBtn.dispatchEvent(
          createFakeEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
        )
      })
      expect(layoutStore.getState().floatingDrawerOpen).toBe(true)
      expect(
        container.querySelector('[data-apsis-left-rail="true"]')?.getAttribute('data-apsis-rail-active'),
      ).toBe('character:agent_a')
      expect(container.querySelector('[data-apsis-scope="character"]')?.textContent).toBe('Beta')

      // Now click Character B -> MUST NOT be swallowed as drawer toggle; opens B's latest session
      act(() => {
        charBBtn.click()
      })
      expect(openSession).toHaveBeenCalledTimes(1)
      expect(openSession).toHaveBeenCalledWith('s_b1')

      act(() => {
        root.unmount()
      })
    })
  })

  it('M6: new session from character drawer awaits setActiveAgent before startSession and binds reused or async blank sessions', async () => {
    await mountInteractiveAsync(async ({ doc, createFakeEvent }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const trace: string[] = []
      const sessionsStore = createMutableStore({
        ids: ['s_a1', 's_blank_reused'],
        byId: {
          s_a1: {
            id: 's_a1',
            title: 'Alpha Chat',
            blank: false,
            running: false,
            updatedAt: 2000,
            retainedBy: { mainView: 0 },
          },
          s_blank_reused: {
            id: 's_blank_reused',
            title: '',
            blank: true,
            running: false,
            updatedAt: 3000,
            retainedBy: { mainView: 1 },
          },
        } as Record<string, {
          id: string
          title?: string
          blank?: boolean
          running?: boolean
          updatedAt?: number
          retainedBy?: { mainView?: number }
        }>,
      })
      const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
        defaultAgentId: 'agent_a',
        activeAgentId: 'agent_a',
        profiles: [
          { agentId: 'agent_a', displayName: 'Alpha' },
          { agentId: 'agent_b', displayName: 'Beta' },
        ],
        sessions: {
          s_blank_reused: {
            sessionId: 's_blank_reused',
            agentId: 'agent_a',
            presetId: 'apsis-chat',
            modeKind: 'chat',
            locked: false,
          },
        },
      })

      let releaseSetActive!: () => void
      const setActiveAgent = vi.fn(
        (aid: string) =>
          new Promise<void>(resolve => {
            trace.push(`setActive:start:${aid}`)
            releaseSetActive = () => {
              trace.push(`setActive:done:${aid}`)
              resolve()
            }
          }),
      )
      const bindSession = vi.fn(async (sid: string, aid: string) => {
        trace.push(`bind:${sid}:${aid}`)
      })
      const startSession = vi.fn(async () => {
        trace.push('startSession')
        return undefined
      })

      const ctx: SpatialShellContextLike = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'uiWorkspace') return { startSession, openSession: vi.fn() }
          if (name === 'apsisAgentProfileClient') {
            return { store: agentsStore, setActiveAgent, bindSession }
          }
          if (name === 'apsisMemoryClient') return { store: createStaticStore(null) }
          if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
          return undefined
        },
      }
      const layoutStore = createApsisLayoutStore({
        initialWidth: 1600,
        initialPosture: 'home',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })

      function BridgeHost() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: vi.fn() },
          activePanelId: null,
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
          createElement('div', { 'data-apsis-slot': 'main' }),
          bridge.railContent,
          bridge.sessionDrawerContent,
        )
      }

      act(() => {
        root.render(createElement(BridgeHost))
      })

      // Preview Beta in drawer then click "+ New Session"
      act(() => {
        container
          .querySelector('[data-apsis-character-id="agent_b"]')!
          .dispatchEvent(
            createFakeEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: null }),
          )
      })
      act(() => {
        container.querySelector('[data-apsis-drawer-new="true"]')!.click()
      })

      // Strict ordering: startSession MUST NOT run before setActiveAgent resolves
      expect(trace).toEqual(['setActive:start:agent_b'])
      expect(startSession).not.toHaveBeenCalled()

      await act(async () => {
        releaseSetActive()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      // Case A: Reused blank session already in mainView gets explicitly bound to agent_b
      expect(trace).toEqual([
        'setActive:start:agent_b',
        'setActive:done:agent_b',
        'startSession',
        'bind:s_blank_reused:agent_b',
      ])

      // Case B: When a fresh blank session arrives asynchronously in sessions.list after startSession
      await act(async () => {
        sessionsStore.set({
          ids: ['s_a1', 's_blank_reused', 's_blank_async'],
          byId: {
            ...sessionsStore.getSnapshot().byId,
            s_blank_reused: {
              ...sessionsStore.getSnapshot().byId.s_blank_reused!,
              retainedBy: { mainView: 0 },
            },
            s_blank_async: {
              id: 's_blank_async',
              title: '',
              blank: true,
              running: false,
              updatedAt: 4000,
              retainedBy: { mainView: 1 },
            },
          },
        })
        await Promise.resolve()
      })

      expect(bindSession).toHaveBeenCalledWith('s_blank_async', 'agent_b')

      act(() => {
        root.unmount()
      })
    })
  })

  it('M13: wide-screen drawerPinned shrunk below 768px falls back to effective floating mode so clicking active character reopens drawer', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const sessionsStore = createMutableStore({
        ids: ['s_a1'],
        byId: {
          s_a1: {
            id: 's_a1',
            title: 'Alpha Session',
            blank: false,
            running: false,
            updatedAt: 2000,
            retainedBy: { mainView: 1 },
          },
        },
      })
      const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
        defaultAgentId: 'agent_a',
        activeAgentId: 'agent_a',
        profiles: [{ agentId: 'agent_a', displayName: 'Alpha' }],
        sessions: {
          s_a1: { sessionId: 's_a1', agentId: 'agent_a', presetId: 'apsis-chat', modeKind: 'chat', locked: true },
        },
      })
      const ctx: SpatialShellContextLike = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'uiWorkspace') return { openSession: vi.fn() }
          if (name === 'apsisAgentProfileClient') return { store: agentsStore }
          if (name === 'apsisMemoryClient') return { store: createStaticStore(null) }
          if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
          return undefined
        },
      }
      const layoutStore = createApsisLayoutStore({
        initialWidth: 1800,
        initialPosture: 'focus',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })
      layoutStore.setDrawerPinned(true)

      function ShellWithBridge() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const geometry = resolveShellGeometry(snap)
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: vi.fn() },
          activePanelId: null,
          posture: snap.posture,
          drawerPinned: snap.drawerPinned,
          floatingDrawerOpen: snap.floatingDrawerOpen,
          shellRef,
          hasSlotError: false,
          t: tEn,
        })
        return createElement(ApsisShellView, {
          geometry,
          drawerOpen: snap.drawerOpen,
          drawerPinned: snap.drawerPinned,
          floatingDrawerOpen: snap.floatingDrawerOpen,
          onCloseFloatingDrawer: () => layoutStore.setFloatingDrawerOpen(false),
          shellRef,
          railContent: bridge.railContent,
          sessionDrawerContent: bridge.sessionDrawerContent,
          mainContent: createElement('div', null, 'MAIN'),
          t: tEn,
        })
      }

      const rerender = () => {
        act(() => {
          root.render(createElement(ShellWithBridge))
        })
      }

      rerender()
      // Wide screen (1800px): pinned in flow
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-pinned'),
      ).toBe('true')
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-open'),
      ).toBe('true')

      // Shrink below 768px (`700px`): pinned-in-flow disables cleanly and drawer hides
      act(() => {
        layoutStore.setAppWidth(700)
      })
      rerender()
      expect(layoutStore.getState().drawerPinned).toBe(true)
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-pinned'),
      ).toBe('false')
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-open'),
      ).toBe('false')

      // Click already-active character -> MUST reopen drawer in floating mode!
      act(() => {
        container.querySelector('[data-apsis-character-id="agent_a"]')!.click()
      })
      rerender()
      expect(layoutStore.getState().floatingDrawerOpen).toBe(true)
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-open'),
      ).toBe('true')
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-pinned'),
      ).toBe('false')

      // Selecting a main panel below 768px closes the floating drawer cleanly even while drawerPinned is persisted true
      act(() => {
        layoutStore.selectPanel('settings')
      })
      expect(layoutStore.getState().floatingDrawerOpen).toBe(false)

      // Widening back above 768px restores pinned-in-flow preference
      act(() => {
        layoutStore.setAppWidth(1800)
      })
      rerender()
      expect(
        container.querySelector('[data-apsis-slot="session-drawer"]')?.getAttribute('data-pinned'),
      ).toBe('true')

      act(() => {
        root.unmount()
      })
    })
  })

  it('M16: edge outline collects DSH data-chat-turn/data-chat-anchor-key, skips superseded turns, and never falls back to [data-turn-tail]', () => {
    const { doc } = createInteractiveDom()
    const main = doc.createElement('div')

    // Turn 1: Real DSH attributes (`data-chat-turn`, `data-chat-anchor-key`)
    const u1 = doc.createElement('div')
    u1.setAttribute('data-chat-flow-kind', 'user')
    u1.setAttribute('data-chat-turn', '1')
    u1.setAttribute('data-chat-anchor-key', 'chat-anchor-1')
    const u1Bubble = doc.createElement('div')
    u1Bubble.setAttribute('data-message-bubble', 'true')
    u1Bubble.textContent = '  First   question  '
    u1.appendChild(u1Bubble)
    main.appendChild(u1)

    const tail1 = doc.createElement('div')
    tail1.setAttribute('data-turn', '1')
    tail1.setAttribute('data-turn-tail', 'true')
    main.appendChild(tail1)

    // Superseded user turn MUST be skipped by both collector and resolver
    const uSuperseded = doc.createElement('div')
    uSuperseded.setAttribute('data-chat-flow-kind', 'user')
    uSuperseded.setAttribute('data-chat-turn', '2')
    uSuperseded.setAttribute('data-chat-anchor-key', 'chat-anchor-2-old')
    uSuperseded.setAttribute('data-apsis-superseded-turn', 'true')
    uSuperseded.textContent = 'Replaced prompt'
    main.appendChild(uSuperseded)

    // Turn 2: Showcase fallback (`data-turn`, `data-turn-anchor`)
    const u2 = doc.createElement('div')
    u2.setAttribute('data-chat-flow-kind', 'user')
    u2.setAttribute('data-turn', '2')
    u2.setAttribute('data-turn-anchor', 'showcase-anchor-2')
    u2.textContent = 'Second question'
    main.appendChild(u2)

    // Turn 3: ONLY a `[data-turn-tail]` exists (no user row) -> resolver MUST return null
    const tailOnly = doc.createElement('div')
    tailOnly.setAttribute('data-turn', '3')
    tailOnly.setAttribute('data-chat-turn', '3')
    tailOnly.setAttribute('data-turn-tail', 'true')
    main.appendChild(tailOnly)

    const items = collectTurnOutlineFromDom(main as unknown as ParentNode)
    expect(items).toEqual([
      { turn: 1, anchorKey: 'chat-anchor-1', prompt: 'First question' },
      { turn: 2, anchorKey: 'showcase-anchor-2', prompt: 'Second question' },
    ])

    expect(
      resolveTurnElementFromDom(main as unknown as ParentNode, items[0]!),
    ).toBe(u1 as unknown as HTMLElement)
    expect(
      resolveTurnElementFromDom(main as unknown as ParentNode, { turn: 1, prompt: 'First question' }),
    ).toBe(u1 as unknown as HTMLElement)
    expect(
      resolveTurnElementFromDom(main as unknown as ParentNode, items[1]!),
    ).toBe(u2 as unknown as HTMLElement)
    expect(
      resolveTurnElementFromDom(main as unknown as ParentNode, { turn: 2, prompt: 'Second question' }),
    ).toBe(u2 as unknown as HTMLElement)
    // Never falls back to [data-turn-tail]
    expect(
      resolveTurnElementFromDom(main as unknown as ParentNode, { turn: 3, prompt: 'Tail only' }),
    ).toBeNull()
  })

  it('Low 1: live ink-fade bridge skips history/user/reasoning/code/composer, fades only newly streamed assistant prose, and cleans up on stop/unmount', () => {
    const { doc } = createInteractiveDom()
    const g = globalThis as Record<string, unknown>
    const prevMO = g.MutationObserver

    let activeObserverCallback: ((records: unknown[]) => void) | null = null
    const disconnectSpy = vi.fn()
    class FakeMutationObserver {
      constructor(cb: (records: unknown[]) => void) {
        activeObserverCallback = cb
      }
      observe(): void {}
      disconnect(): void {
        disconnectSpy()
      }
    }
    g.MutationObserver = FakeMutationObserver

    try {
      const rootEl = doc.createElement('div')
      // Pre-existing assistant history MUST NOT flash
      const historyStep = doc.createElement('div')
      historyStep.setAttribute('data-chat-flow-kind', 'assistant-step')
      const historyText = doc.createTextNode('Old history text')
      historyStep.appendChild(historyText)
      rootEl.appendChild(historyStep)

      // Streaming assistant prose container
      const liveStep = doc.createElement('div')
      liveStep.setAttribute('data-chat-flow-kind', 'assistant-step')
      const livePara = doc.createElement('p')
      const liveText = doc.createTextNode('')
      livePara.appendChild(liveText)
      liveStep.appendChild(livePara)
      rootEl.appendChild(liveStep)

      // Reasoning block (excluded)
      const reasoningStep = doc.createElement('div')
      reasoningStep.setAttribute('data-chat-flow-kind', 'assistant-step')
      reasoningStep.setAttribute('data-chat-group-part', 'reasoning')
      const reasoningText = doc.createTextNode('')
      reasoningStep.appendChild(reasoningText)
      rootEl.appendChild(reasoningStep)

      // Code block inside assistant step (excluded)
      const pre = doc.createElement('pre')
      const code = doc.createElement('code')
      const codeText = doc.createTextNode('')
      code.appendChild(codeText)
      pre.appendChild(code)
      liveStep.appendChild(pre)

      // User message (excluded)
      const userRow = doc.createElement('div')
      userRow.setAttribute('data-chat-flow-kind', 'user')
      const userText = doc.createTextNode('')
      userRow.appendChild(userText)
      rootEl.appendChild(userRow)

      const registerSpan = vi.fn()
      const endStream = vi.fn()
      const disposeCtrl = vi.fn()
      const fakeController: InkFadeController = {
        isEnabled: () => true,
        registerSpan,
        endStream,
        dispose: disposeCtrl,
        getActiveCount: () => 0,
      }

      const detach = attachLiveInkFadeBridge(rootEl as unknown as Element, {
        controller: fakeController,
      })

      // History already seeded -> no spans registered initially
      expect(registerSpan).not.toHaveBeenCalled()

      // Simulate incremental streaming mutations
      liveText.data = 'Hello '
      reasoningText.data = 'Internal thought'
      codeText.data = 'const x = 1'
      userText.data = 'User echo'
      activeObserverCallback!([
        { type: 'characterData', target: historyText, addedNodes: [] },
        { type: 'characterData', target: liveText, addedNodes: [] },
        { type: 'characterData', target: reasoningText, addedNodes: [] },
        { type: 'characterData', target: codeText, addedNodes: [] },
        { type: 'characterData', target: userText, addedNodes: [] },
      ])

      expect(registerSpan).toHaveBeenCalledTimes(1)
      expect(registerSpan).toHaveBeenCalledWith(liveText, 0, 6)

      // Next chunk registers delta [6, 11) only
      liveText.data = 'Hello world'
      const appendedSpan = doc.createElement('span')
      const appendedText = doc.createTextNode('!')
      appendedSpan.appendChild(appendedText)
      livePara.appendChild(appendedSpan)
      activeObserverCallback!([
        { type: 'characterData', target: liveText, addedNodes: [] },
        { type: 'childList', target: livePara, addedNodes: [appendedSpan] },
      ])

      expect(registerSpan).toHaveBeenCalledTimes(3)
      expect(registerSpan).toHaveBeenNthCalledWith(2, liveText, 6, 11)
      expect(registerSpan).toHaveBeenNthCalledWith(3, appendedText, 0, 1)

      // Disposing disconnects observer and clears stream highlights
      detach()
      expect(disconnectSpy).toHaveBeenCalledTimes(1)
      expect(endStream).toHaveBeenCalledTimes(1)

      // Also verify `useSpatialShellBridge` gates live ink-fade observer strictly on
      // `posture === 'focus' && activeSessionRunning && effectiveMotionLevel !== 'off'`
      const observedEls: unknown[] = []
      const liveDisconnect = vi.fn()
      g.MutationObserver = class CountingMutationObserver {
        observe(target: unknown): void {
          observedEls.push(target)
        }
        disconnect(): void {
          liveDisconnect()
        }
      }
      const prevCss = g.CSS
      const prevHighlight = g.Highlight
      const mockHighlightMap = new Map<string, unknown>()
      g.CSS = { highlights: mockHighlightMap }
      g.Highlight = class FakeHighlight {
        readonly ranges: unknown[]
        constructor(...ranges: unknown[]) {
          this.ranges = ranges
        }
      }

      try {
        mountInteractive(({ doc: mDoc }) => {
          const container = mDoc.createElement('div')
          mDoc.body.appendChild(container)
          const root = createRoot(container as unknown as Element)

          const sessionsStore = createMutableStore({
            ids: ['s_stream'],
            byId: {
              s_stream: {
                id: 's_stream',
                title: 'Stream',
                blank: false,
                running: false,
                updatedAt: 2000,
                retainedBy: { mainView: 1 },
              },
            },
          })
          const ctx: SpatialShellContextLike = {
            get(name: string) {
              if (name === 'sessions') return { list: sessionsStore }
              if (name === 'apsisAgentProfileClient') return { store: createStaticStore(null) }
              if (name === 'apsisMemoryClient') return { store: createStaticStore(null) }
              if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
              return undefined
            },
          }
          const layoutStore = createApsisLayoutStore({
            initialWidth: 1600,
            initialPosture: 'focus',
            spatialRailEnabled: true,
            storage: createMemoryStorage(),
          })

          function InkHost() {
            const shellRef = useRef<HTMLDivElement | null>(null)
            const snap = layoutStore.getState()
            useSpatialShellBridge({
              ctx,
              layoutStore,
              layout: { selectPanel: vi.fn() },
              activePanelId: null,
              posture: snap.posture,
              drawerPinned: snap.drawerPinned,
              floatingDrawerOpen: snap.floatingDrawerOpen,
              shellRef,
              hasSlotError: false,
              t: tEn,
            })
            return createElement('div', { ref: shellRef }, createElement('div', { 'data-apsis-slot': 'main' }))
          }

          setMotionLevel('standard', createMemoryStorage())
          act(() => {
            root.render(createElement(InkHost))
          })
          // Idle (`running: false`): only long-code-fold + outline observers mount, NOT ink-fade
          const idleObservedCount = observedEls.length

          // Start streaming (`running: true`): attaches 1 additional MutationObserver for live ink-fade
          act(() => {
            sessionsStore.set({
              ids: ['s_stream'],
              byId: {
                s_stream: {
                  id: 's_stream',
                  title: 'Stream',
                  blank: false,
                  running: true,
                  updatedAt: 2100,
                  retainedBy: { mainView: 1 },
                },
              },
            })
          })
          expect(observedEls.length).toBe(idleObservedCount + 1)

          // Motion level 'off' tears down the ink-fade observer immediately
          const disconnectsBeforeOff = liveDisconnect.mock.calls.length
          act(() => {
            setMotionLevel('off', createMemoryStorage())
          })
          expect(liveDisconnect.mock.calls.length).toBeGreaterThan(disconnectsBeforeOff)

          act(() => {
            root.unmount()
          })
        })
      } finally {
        g.CSS = prevCss
        g.Highlight = prevHighlight
      }
    } finally {
      g.MutationObserver = prevMO
    }
  })

  it('Low 2: drives bottom ambient aura to warn on pending interaction (uiSession observable + DOM overlay) while preserving danger > warn > done > idle priority', () => {
    expect(hasSessionPendingInteraction(new Map([['s_42', { id: 'p1' }]]), '42')).toBe(true)
    expect(hasSessionPendingInteraction(new Map([['42', { id: 'p1' }]]), 's_42')).toBe(true)
    expect(hasSessionPendingInteraction(new Map([['other', { id: 'p1' }]]), 's_42')).toBe(false)
    expect(hasSessionPendingInteraction(undefined, 's_42')).toBe(false)

    expect(
      resolveAmbientAuraState({ hasError: true, hasPendingInteraction: true, doneFlashActive: true }),
    ).toBe('danger')
    expect(
      resolveAmbientAuraState({ hasError: false, hasPendingInteraction: true, doneFlashActive: true }),
    ).toBe('warn')
    expect(
      resolveAmbientAuraState({ hasError: false, hasPendingInteraction: false, doneFlashActive: true }),
    ).toBe('done')
    expect(
      resolveAmbientAuraState({ hasError: false, hasPendingInteraction: false, doneFlashActive: false }),
    ).toBe('idle')

    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const sessionsStore = createMutableStore({
        ids: ['s_live'],
        byId: {
          s_live: {
            id: 's_live',
            title: 'Live Chat',
            blank: false,
            running: true,
            updatedAt: 2000,
            retainedBy: { mainView: 1 },
          },
        },
      })
      const pendingStore = createMutableStore<ReadonlyMap<string, unknown>>(new Map())
      const ctx: SpatialShellContextLike = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'uiSession') return { pendingInteractions: pendingStore }
          if (name === 'apsisAgentProfileClient') return { store: createStaticStore(null) }
          if (name === 'apsisMemoryClient') return { store: createStaticStore(null) }
          if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
          return undefined
        },
      }
      const layoutStore = createApsisLayoutStore({
        initialWidth: 1600,
        initialPosture: 'focus',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })

      function AuraHost({ hasSlotError, domOverlay }: { hasSlotError: boolean; domOverlay: boolean }) {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: vi.fn() },
          activePanelId: null,
          posture: snap.posture,
          drawerPinned: snap.drawerPinned,
          floatingDrawerOpen: snap.floatingDrawerOpen,
          shellRef,
          hasSlotError,
          t: tEn,
        })
        return createElement(
          'div',
          { ref: shellRef },
          createElement(
            'div',
            { 'data-apsis-slot': 'main' },
            domOverlay ? createElement('div', { 'data-conversation-composer-overlay': 'true' }) : null,
          ),
          bridge.bottomAuraContent,
        )
      }

      act(() => {
        root.render(createElement(AuraHost, { hasSlotError: false, domOverlay: false }))
      })
      expect(
        container.querySelector('[data-apsis-ambient-aura="true"]')?.getAttribute('data-aura-state'),
      ).toBe('idle')

      // Pending approval arrives via `uiSession.pendingInteractions` -> aura shifts to warm amber `warn`
      act(() => {
        pendingStore.set(new Map([['s_live', { kind: 'approval' }]]))
      })
      expect(
        container.querySelector('[data-apsis-ambient-aura="true"]')?.getAttribute('data-aura-state'),
      ).toBe('warn')

      // Error overrides `warn` -> `danger`
      act(() => {
        root.render(createElement(AuraHost, { hasSlotError: true, domOverlay: false }))
      })
      expect(
        container.querySelector('[data-apsis-ambient-aura="true"]')?.getAttribute('data-aura-state'),
      ).toBe('danger')

      // Clearing pending interaction & error returns to `idle`
      act(() => {
        pendingStore.set(new Map())
        root.render(createElement(AuraHost, { hasSlotError: false, domOverlay: false }))
      })
      expect(
        container.querySelector('[data-apsis-ambient-aura="true"]')?.getAttribute('data-aura-state'),
      ).toBe('idle')

      // DOM fallback `[data-conversation-composer-overlay]` triggers `warn` on session/posture sync
      act(() => {
        root.render(createElement(AuraHost, { hasSlotError: false, domOverlay: true }))
        layoutStore.setPosture('home')
      })
      act(() => {
        layoutStore.setPosture('focus')
        root.render(createElement(AuraHost, { hasSlotError: false, domOverlay: true }))
      })
      expect(
        container.querySelector('[data-apsis-ambient-aura="true"]')?.getAttribute('data-aura-state'),
      ).toBe('warn')

      act(() => {
        root.unmount()
      })
    })
  })

  it('[P2-08 & V6] excludes memorySnapshot.groupSessionIds from single-chat drawer when group snapshot is unavailable and auto-dismisses floating drawer on Lounge/Memory/Settings navigation', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const sessionsStore = createMutableStore({
        ids: ['s_single_chat', 's_incog_grp_1'],
        byId: {
          s_single_chat: {
            id: 's_single_chat',
            title: 'Single Chat',
            blank: false,
            running: false,
            updatedAt: 2000,
            retainedBy: { mainView: 1 },
          },
          s_incog_grp_1: {
            id: 's_incog_grp_1',
            title: 'Incognito Lounge Room',
            blank: false,
            running: false,
            updatedAt: 3000,
          },
        },
      })

      const agentsStore = createStaticStore<ApsisAgentProfileSnapshotLike>({
        revision: 1,
        defaultAgentId: 'architect',
        activeAgentId: 'architect',
        profiles: [
          { agentId: 'architect', displayName: 'Architect', accentColor: '#88C0D0' },
        ],
      })

      // Group chat client is unavailable (null snapshot), while memory snapshot reports incognito group IDs
      const memoryStore = createStaticStore<ApsisMemorySnapshotLike>({
        revision: 1,
        enabled: true,
        defaultAgentId: 'architect',
        groupSessionIds: ['incog_grp_1'],
        sessionModes: { incog_grp_1: 'incognito' },
      })

      const ctx: SpatialShellContextLike = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'apsisAgentProfileClient') return { store: agentsStore }
          if (name === 'apsisMemoryClient') return { store: memoryStore }
          if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
          return undefined
        },
      }

      const layoutStore = createApsisLayoutStore({
        initialWidth: 1360,
        initialPosture: 'focus',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })

      let latestBridge: ReturnType<typeof useSpatialShellBridge> | null = null

      function BridgeHost() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel: vi.fn() },
          activePanelId: null,
          posture: snap.posture,
          drawerPinned: false,
          floatingDrawerOpen: snap.floatingDrawerOpen,
          shellRef,
          hasSlotError: false,
          t: tEn,
        })
        latestBridge = bridge
        return createElement('div', { ref: shellRef }, bridge.railContent, bridge.sessionDrawerContent)
      }

      act(() => {
        root.render(createElement(BridgeHost))
      })

      // P2-08: Incognito group room is excluded from single-chat navigation sessions even with no groupChatSnapshot
      expect(latestBridge!.getNavigationSessions().map(s => s.id)).toEqual(['s_single_chat'])

      // V6: Floating drawer opened by hovering past a character is dismissed when navigating to Lounge, Memory, or Settings
      const railNavButtons = [
        '[data-apsis-rail-id="lounge"]',
        '[data-apsis-rail-id="memory"]',
        '[data-apsis-rail-id="settings"]',
      ]
      for (const selector of railNavButtons) {
        act(() => {
          layoutStore.setFloatingDrawerOpen(true)
          root.render(createElement(BridgeHost))
        })
        expect(layoutStore.getState().floatingDrawerOpen).toBe(true)

        const btn = container.querySelector(selector) as unknown as { click(): void } | null
        expect(btn, `expected rail button ${selector}`).not.toBeNull()
        act(() => {
          btn!.click()
        })
        expect(layoutStore.getState().floatingDrawerOpen).toBe(false)
      }

      act(() => {
        root.unmount()
      })
    })
  })

  it('W-02: filterSessions archivedMode & extractArchivedMessagesFromRecords parse cold history cleanly', () => {
    const mixed: readonly NavigationSessionItem[] = [
      { id: 's_live', title: 'Active Chat', agentId: 'agent_a', updatedAt: 200, archived: false },
      { id: 's_arch_1', title: 'Archived Note', agentId: 'agent_a', updatedAt: 100, archived: true },
      { id: 's_arch_2', title: 'Other Archived', agentId: 'agent_b', updatedAt: 150, archived: true },
    ]
    expect(filterSessions(mixed, { scope: 'all' }).map(s => s.id)).toEqual(['s_live'])
    expect(filterSessions(mixed, { scope: 'all', archivedMode: 'include' }).map(s => s.id)).toEqual([
      's_live',
      's_arch_2',
      's_arch_1',
    ])
    expect(filterSessions(mixed, { scope: 'all', archivedMode: 'only' }).map(s => s.id)).toEqual([
      's_arch_2',
      's_arch_1',
    ])
    expect(filterSessions(mixed, { scope: 'agent_a', archivedMode: 'only' }).map(s => s.id)).toEqual([
      's_arch_1',
    ])

    const parsed = extractArchivedMessagesFromRecords(
      [
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: 9,
            time: 999,
            data: {
              source: { kind: 'compact-checkpoint' },
              content: [{ type: 'text', text: '<compacted-summary>hidden checkpoint</compacted-summary>' }],
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: 10,
            time: 1000,
            data: {
              source: { kind: 'apsis:memory-recall' },
              content: [{ type: 'text', text: '[internal recall should be hidden]' }],
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: 11,
            time: 1001,
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: '旧雨夜话题开场' }],
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'assistant/message',
            seq: 12,
            time: 1002,
            data: {
              message: {
                content: [{ type: 'text', text: '被重新生成替代的旧版回答 v1' }],
              },
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: 13,
            time: 1003,
            surfaceOp: { op: 'replace', startSeq: 11, endSeq: 12 },
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: '旧雨夜话题开场' }],
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'assistant/message',
            seq: 14,
            time: 1004,
            data: {
              message: {
                content: [{ type: 'text', text: '这是归档会话里的最终保留回复 v2。' }],
              },
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: 15,
            time: 1005,
            data: {
              source: { kind: 'user' },
              content: [{ type: 'image', url: 'data:image/png;base64,AAA' }],
            },
          },
        },
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: 16,
            time: 1006,
            data: {
              source: { kind: 'user' },
              content: [{ type: 'file', name: 'spec.pdf' }],
            },
          },
        },
      ],
      {
        imagePlaceholder: tZh('drawer.archived.imagePlaceholder'),
        attachmentPlaceholder: tZh('drawer.archived.attachmentPlaceholder'),
      },
    )
    expect(parsed.oldestSeq).toBe(9)
    expect(parsed.replacedRanges).toEqual([{ startSeq: 11, endSeq: 12 }])
    expect(parsed.messages).toEqual([
      { id: 'user-13', role: 'user', text: '旧雨夜话题开场', time: 1003, seq: 13 },
      {
        id: 'assistant-14',
        role: 'assistant',
        text: '这是归档会话里的最终保留回复 v2。',
        time: 1004,
        seq: 14,
      },
      { id: 'user-15', role: 'user', text: '[图片]', time: 1005, seq: 15 },
      { id: 'user-16', role: 'user', text: '[附件]', time: 1006, seq: 16 },
    ])
  })

  it('W-01 + W-02: drawer collapsible archived section supports cold inspection, unarchive, restore & open, and active-idle deletion via bridge', async () => {
    await mountInteractiveAsync(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const sessionsStore = createMutableStore({
        ids: ['s_active_idle', 's_archived_old'],
        byId: {
          s_active_idle: {
            id: 's_active_idle',
            title: 'Current Idle Chat',
            updatedAt: 2000,
            running: false,
            blank: false,
            retainedBy: { mainView: 1 },
          },
          s_archived_old: {
            id: 's_archived_old',
            title: 'Archived Design Memo',
            updatedAt: 1000,
            running: false,
            blank: false,
          },
        },
      })
      const workspacesStore = createMutableStore({
        items: [],
        archivedSessionIds: ['s_archived_old'],
        pinnedSessionIds: [],
      })
      const agentsStore = createStaticStore({
        defaultAgentId: 'agent_a',
        activeAgentId: 'agent_a',
        profiles: [{ id: 'agent_a', displayName: 'Alpha' }],
      })
      const memoryStore = createStaticStore({
        sessionAgents: {
          s_active_idle: 'agent_a',
          s_archived_old: 'agent_a',
        },
      })

      const refreshSessions = vi.fn(async () => {})
      const openSession = vi.fn(async () => {})
      const startSession = vi.fn(async () => {})
      const unarchiveSession = vi.fn(async () => {})
      const selectPanel = vi.fn()
      const deleteSession = vi.fn(async (sessionId: string) => ({
        sessionId,
        agentId: 'agent_a',
        cascadedSessionIds: [sessionId],
        deletedItemIds: [],
      }))
      const previewDeleteSession = vi.fn(async (sessionId: string) => ({
        sessionId,
        agentId: 'agent_a',
        cascadedSessionIds: [sessionId],
        affectedAgentIds: ['agent_a'],
        isLive: false,
      }))
      const pageLoader = vi.fn(async (req?: { readonly beforeSeq?: number }) => {
        // First page: tool-only / internal records (0 visible text messages) with `hasMore: true`
        if (req?.beforeSeq === undefined) {
          return {
            ok: true,
            value: {
              hasMore: true,
              records: [
                {
                  type: 'event',
                  event: {
                    type: 'user/message',
                    seq: 10,
                    time: 1005,
                    data: {
                      source: { kind: 'apsis:memory-recall' },
                      content: [{ type: 'text', text: '[internal recall]' }],
                    },
                  },
                },
              ],
            },
          }
        }
        // Second page (`beforeSeq: 10`): older visible messages
        return {
          ok: true,
          value: {
            hasMore: false,
            records: [
              {
                type: 'event',
                event: {
                  type: 'user/message',
                  seq: 1,
                  time: 1000,
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '归档前的提问' }] },
                },
              },
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  seq: 2,
                  time: 1001,
                  data: {
                    message: { content: [{ type: 'text', text: '归档前的答复' }] },
                  },
                },
              },
            ],
          },
        }
      })

      const ctx: SpatialShellContextLike = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsStore, refresh: refreshSessions }
          if (name === 'workspaces') return { list: workspacesStore }
          if (name === 'uiWorkspace') {
            return { openSession, startSession, unarchiveSession }
          }
          // Match real DSH 0.2.2-rc.3 gateway: dotted `'remote.session'` service, while raw `'remote'`
          // throws on uninjected `.session` property access (Cordis 4 behavior).
          if (name === 'remote.session') return { page: pageLoader }
          if (name === 'remote') {
            return {
              get session() {
                throw new Error('property remote.session is not injected')
              },
            }
          }
          if (name === 'apsisAgentProfileClient') return { store: agentsStore }
          if (name === 'apsisMemoryClient') {
            return { store: memoryStore, previewDeleteSession, deleteSession }
          }
          if (name === 'apsisCoreInfraClient') return { store: createStaticStore(null) }
          return undefined
        },
      }

      const layoutStore = createApsisLayoutStore({
        initialWidth: 1360,
        initialPosture: 'focus',
        spatialRailEnabled: true,
        storage: createMemoryStorage(),
      })

      let latestBridge: ReturnType<typeof useSpatialShellBridge> | null = null
      function BridgeHost() {
        const shellRef = useRef<HTMLDivElement | null>(null)
        const snap = layoutStore.getState()
        const bridge = useSpatialShellBridge({
          ctx,
          layoutStore,
          layout: { selectPanel },
          activePanelId: null,
          posture: snap.posture,
          drawerPinned: true,
          floatingDrawerOpen: false,
          shellRef,
          hasSlotError: false,
          t: tZh,
        })
        latestBridge = bridge
        return createElement('div', { ref: shellRef }, bridge.sessionDrawerContent)
      }

      act(() => {
        root.render(createElement(BridgeHost))
      })

      // Bridge preserves archived session with `archived: true`
      const navList = latestBridge!.getNavigationSessions()
      expect(navList.find(s => s.id === 's_archived_old')?.archived).toBe(true)
      expect(navList.find(s => s.id === 's_active_idle')?.archived).toBe(false)

      // Drawer renders collapsed archived toggle showing count 1
      const archivedToggle = container.querySelector('[data-apsis-archived-toggle="true"]')!
      expect(archivedToggle).not.toBeNull()
      expect(archivedToggle.textContent).toContain('已归档')
      expect(archivedToggle.textContent).toContain('1')
      expect(container.querySelector('[data-apsis-archived-list="true"]')).toBeNull()

      // Expand archived section -> click archived row -> read-only modal loads via dotted `'remote.session'`
      act(() => {
        archivedToggle.click()
      })
      const archivedRow = container.querySelector('[data-apsis-session-row="s_archived_old"]')!
      expect(archivedRow).not.toBeNull()
      expect(archivedRow.getAttribute('data-archived')).toBe('true')

      await act(async () => {
        archivedRow.querySelector('button')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(pageLoader).toHaveBeenCalledWith({
        address: { kind: 'session', sessionId: 's_archived_old' },
        maxMessages: 80,
      })
      const archivedModal = doc.body.querySelector('[data-apsis-archived-modal="true"]')!
      expect(archivedModal).not.toBeNull()
      // Peer-review P2: even when latest page has 0 visible text messages, `hasMore: true` still shows "Load earlier"
      const loadOlderBtn = archivedModal.querySelector('[data-apsis-archived-load-older="true"]')!
      expect(loadOlderBtn).not.toBeNull()
      await act(async () => {
        loadOlderBtn.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(pageLoader).toHaveBeenLastCalledWith({
        address: { kind: 'session', sessionId: 's_archived_old' },
        maxMessages: 80,
        beforeSeq: 10,
      })
      expect(archivedModal.textContent).toContain('归档前的提问')
      expect(archivedModal.textContent).toContain('归档前的答复')

      // Peer-review P2: external unarchive clears stale `inspectedArchivedId` so later re-archiving does not auto-reopen modal
      act(() => {
        workspacesStore.set({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })
      })
      expect(doc.body.querySelector('[data-apsis-archived-modal="true"]')).toBeNull()
      act(() => {
        workspacesStore.set({
          items: [],
          archivedSessionIds: ['s_archived_old'],
          pinnedSessionIds: [],
        })
      })
      expect(doc.body.querySelector('[data-apsis-archived-modal="true"]')).toBeNull()

      // Re-open archived modal and click "还原并打开" -> unarchiveSession + openSession + modal closes
      await act(async () => {
        container
          .querySelector('[data-apsis-session-row="s_archived_old"]')!
          .querySelector('button')!
          .click()
        await Promise.resolve()
        await Promise.resolve()
      })
      const reopenedModal = doc.body.querySelector('[data-apsis-archived-modal="true"]')!
      expect(reopenedModal).not.toBeNull()
      await act(async () => {
        reopenedModal.querySelector('[data-apsis-archived-restore-open="true"]')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(unarchiveSession).toHaveBeenCalledWith('s_archived_old')
      expect(openSession).toHaveBeenCalledWith('s_archived_old')
      expect(doc.body.querySelector('[data-apsis-archived-modal="true"]')).toBeNull()

      // W-01: Delete the currently active IDLE session via unified `⋯` row menu -> preview -> confirm -> refresh + navigate home + startSession
      act(() => {
        container
          .querySelector('[data-apsis-session-row="s_active_idle"]')!
          .querySelector('[data-apsis-row-menu-trigger="true"]')!
          .click()
      })
      await act(async () => {
        doc.body
          .querySelector('[data-apsis-drawer-menu="true"]')!
          .querySelector('[data-apsis-row-action="delete"]')!
          .click()
        await Promise.resolve()
      })
      const deleteDialog = doc.body.querySelector('[data-apsis-delete-dialog="true"]')!
      expect(deleteDialog).not.toBeNull()
      await act(async () => {
        deleteDialog.querySelector('[data-apsis-delete-confirm="true"]')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(deleteSession).toHaveBeenCalledWith('s_active_idle', {
        agentId: 'agent_a',
        forbidLive: true,
        activeSessionId: 's_active_idle',
      })
      expect(refreshSessions).toHaveBeenCalledTimes(1)
      expect(selectPanel).toHaveBeenCalledWith(null)
      expect(layoutStore.getState().posture).toBe('home')
      expect(startSession).toHaveBeenCalledTimes(1)

      // Codex #8A: Switching from session A -> B while A's delete is in-flight MUST NOT pull user off B!
      startSession.mockClear()
      let resolveSlowDelete!: (val: {
        sessionId: string
        agentId: string
        cascadedSessionIds: string[]
        deletedItemIds: string[]
      }) => void
      deleteSession.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSlowDelete = resolve
          }),
      )
      act(() => {
        layoutStore.setPosture('focus')
        sessionsStore.set({
          ids: ['s_a', 's_b'],
          byId: {
            s_a: {
              id: 's_a',
              title: 'Session A',
              updatedAt: 3000,
              running: false,
              blank: false,
              retainedBy: { mainView: 1 },
            },
            s_b: {
              id: 's_b',
              title: 'Session B',
              updatedAt: 2500,
              running: false,
              blank: false,
            },
          },
        })
      })
      act(() => {
        container
          .querySelector('[data-apsis-session-row="s_a"]')!
          .querySelector('[data-apsis-row-menu-trigger="true"]')!
          .click()
      })
      await act(async () => {
        doc.body
          .querySelector('[data-apsis-drawer-menu="true"]')!
          .querySelector('[data-apsis-row-action="delete"]')!
          .click()
        await Promise.resolve()
      })
      const slowDialog = doc.body.querySelector('[data-apsis-delete-dialog="true"]')!
      act(() => {
        slowDialog.querySelector('[data-apsis-delete-confirm="true"]')!.click()
      })
      // User switches active view to Session B BEFORE slow delete resolves
      act(() => {
        sessionsStore.set({
          ids: ['s_a', 's_b'],
          byId: {
            s_a: { id: 's_a', title: 'Session A', updatedAt: 3000, running: false, blank: false },
            s_b: {
              id: 's_b',
              title: 'Session B',
              updatedAt: 2500,
              running: false,
              blank: false,
              retainedBy: { mainView: 1 },
            },
          },
        })
      })
      await act(async () => {
        resolveSlowDelete({
          sessionId: 's_a',
          agentId: 'agent_a',
          cascadedSessionIds: ['s_a'],
          deletedItemIds: [],
        })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(layoutStore.getState().posture).toBe('focus')
      expect(startSession).not.toHaveBeenCalled()

      // Codex #8B: Multi-tab removal — if currently focused Session B disappears from `sessions.byId`,
      // this tab recovers cleanly to `'home'` and calls `startSession()`.
      act(() => {
        sessionsStore.set({ ids: [], byId: {} })
      })
      expect(layoutStore.getState().posture).toBe('home')
      expect(startSession).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    })
  })
})
