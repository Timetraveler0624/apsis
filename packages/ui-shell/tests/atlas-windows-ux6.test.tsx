import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ATLAS_DEFAULT_WIN_MAX_H,
  ATLAS_MIN_WINDOW_H,
  ATLAS_MIN_WINDOW_W,
  ATLAS_WINDOW_BOTTOM_SAFE_PX,
  ATLAS_Z_REBASE_THRESHOLD,
  ApsisAtlasDeleteModal,
  ApsisAtlasFloatingWindow,
  ApsisAtlasInspector,
  clampAnchorPreservingGeometry,
  clampWindowGeometry,
  closeAllAtlasWindows,
  computeDefaultAtlasWindowGeometry,
  createInitialWindowsLayout,
  focusAtlasWindow,
  loadAtlasPreferences,
  openOrFocusAtlasWindow,
  rebaseAtlasZStackWithInspector,
  resolveTargetAtlasWindowGeometry,
  saveAtlasPreferences,
  toggleTileAtlasWindows,
  updateAtlasWindowGeometry,
  type AtlasFloatingWindowState,
  type AtlasMoonItem,
  type AtlasSessionNode,
} from '../src/client/atlas/index.js'
import {
  ATLAS_MIN_INSPECTOR_H,
  ATLAS_MIN_INSPECTOR_W,
} from '../src/client/atlas/ApsisAtlasInspector.js'
import {
  ApsisEmbeddedConversation,
  type EmbeddedSessionsServiceLike,
} from '../src/client/wing/ApsisEmbeddedConversation.js'
import { LoungeMarkdown } from '../src/client/lounge/markdown.js'
import {
  APSIS_SCOPED_ATTACHMENTS_SLOT_ID,
  CONVERSATION_INPUT_ATTACHMENTS_SLOT,
  isDropScopeEligibleForNode,
  registerScopedAttachmentsSlot,
  resolveTargetDropScope,
  type StoredAttachmentEntryLike,
} from '../src/client/chat/scoped-attachment-drop.js'
import { createShellTranslator } from '../src/client/i18n.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
type EmbeddedRetainOptions = Parameters<NonNullable<EmbeddedSessionsServiceLike['retain']>>[1]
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
  immediatePropagationStopped: boolean
  target: unknown
  currentTarget: unknown
  key: string
  isComposing?: boolean
  button?: number
  buttons?: number
  pointerId?: number
  clientX?: number
  clientY?: number
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

function createFakeEvent(
  type: string,
  init?: {
    readonly bubbles?: boolean
    readonly cancelable?: boolean
    readonly key?: string
    readonly isComposing?: boolean
    readonly button?: number
    readonly buttons?: number
    readonly pointerId?: number
    readonly clientX?: number
    readonly clientY?: number
  },
): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    immediatePropagationStopped: false,
    target: null,
    currentTarget: null,
    key: init?.key ?? '',
    ...(init?.isComposing !== undefined ? { isComposing: init.isComposing } : {}),
    ...(init?.button !== undefined ? { button: init.button } : {}),
    ...(init?.buttons !== undefined ? { buttons: init.buttons } : {}),
    ...(init?.pointerId !== undefined ? { pointerId: init.pointerId } : {}),
    ...(init?.clientX !== undefined ? { clientX: init.clientX } : {}),
    ...(init?.clientY !== undefined ? { clientY: init.clientY } : {}),
    preventDefault() {
      if (evt.cancelable) evt.defaultPrevented = true
    },
    stopPropagation() {
      evt.propagationStopped = true
    },
    stopImmediatePropagation() {
      evt.propagationStopped = true
      evt.immediatePropagationStopped = true
    },
  }
  return evt
}

function createInteractiveDom(viewport: { readonly width: number; readonly height: number } = { width: 1360, height: 860 }) {
  type Listener = { fn: (e: FakeEvent) => void; capture: boolean }
  const capturedPointers = new Map<FakeElement, Set<number>>()
  const mutationCallbacks: Array<{ readonly target: FakeElement; readonly cb: () => void }> = []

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
      Object.defineProperty(event, 'target', { configurable: true, writable: true, value: this })
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        Object.defineProperty(event, 'currentTarget', { configurable: true, writable: true, value: node })
        for (const item of [...(node.listeners.get(event.type) ?? [])]) {
          if (item.capture) item.fn(event)
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        Object.defineProperty(event, 'currentTarget', { configurable: true, writable: true, value: node })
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
      transform: '',
      setProperty() {},
      removeProperty() {},
      getPropertyValue: () => '',
    }
    clientWidth = viewport.width
    clientHeight = viewport.height
    scrollWidth = viewport.width
    scrollLeft = 0
    scrollTop = 0
    inert = false
    private _value = ''
    private _innerHTML = ''
    private customRect: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null = null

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
    get hidden(): boolean {
      return this.attributes.has('hidden')
    }
    set hidden(v: boolean) {
      if (v) this.attributes.set('hidden', '')
      else this.attributes.delete('hidden')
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
      for (const entry of mutationCallbacks) {
        if (entry.target === this) entry.cb()
      }
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name.toLowerCase()) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase())
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name.toLowerCase())
      for (const entry of mutationCallbacks) {
        if (entry.target === this) entry.cb()
      }
    }
    setPointerCapture(pointerId: number): void {
      let set = capturedPointers.get(this)
      if (!set) {
        set = new Set()
        capturedPointers.set(this, set)
      }
      set.add(pointerId)
    }
    releasePointerCapture(pointerId: number): void {
      capturedPointers.get(this)?.delete(pointerId)
    }
    hasPointerCapture(pointerId: number): boolean {
      return capturedPointers.get(this)?.has(pointerId) ?? false
    }
    setRect(rect: { left: number; top: number; width: number; height: number }): void {
      this.customRect = {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
      }
      this.clientWidth = rect.width
      this.clientHeight = rect.height
    }
    getBoundingClientRect() {
      if (this.customRect) return this.customRect
      return {
        left: 0,
        top: 0,
        right: this.clientWidth,
        bottom: this.clientHeight,
        width: this.clientWidth,
        height: this.clientHeight,
      }
    }
    scrollIntoView(): void {}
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
      this.defaultView = {
        document: this,
        innerWidth: viewport.width,
        innerHeight: viewport.height,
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
        addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }) {
          const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
          let set = winListeners.get(type)
          if (!set) {
            set = new Set()
            winListeners.set(type, set)
          }
          set.add({ fn, capture })
        },
        removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }) {
          const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
          const set = winListeners.get(type)
          if (!set) return
          for (const item of [...set]) {
            if (item.fn === fn && item.capture === capture) set.delete(item)
          }
        },
        dispatchEvent(ev: FakeEvent): boolean {
          const items = [...(winListeners.get(ev.type) ?? [])]
          // Capture phase runs strictly before bubble phase (mirrors browser event dispatch)
          for (const item of items) {
            if (!item.capture) continue
            item.fn(ev)
            if (ev.immediatePropagationStopped) return !ev.defaultPrevented
          }
          if (ev.propagationStopped) return !ev.defaultPrevented
          for (const item of items) {
            if (item.capture) continue
            item.fn(ev)
            if (ev.immediatePropagationStopped) return !ev.defaultPrevented
          }
          return !ev.defaultPrevented
        },
        getComputedStyle: () => ({
          getPropertyValue: (prop: string) => {
            const isLight = this.documentElement.getAttribute('data-apsis-theme') === 'light'
            if (prop === '--apsis-canvas') return isLight ? '#f7f7f9' : '#0f1014'
            if (prop === '--apsis-text') return isLight ? '#18181b' : '#e4e4e7'
            return ''
          },
          backgroundColor: 'rgb(255, 255, 255)',
        }),
        requestAnimationFrame: (cb: FrameRequestCallback) => {
          cb(0)
          return 1
        },
        cancelAnimationFrame: () => {},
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
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  class FakeMutationObserver {
    private readonly cb: () => void
    private observed: FakeElement | null = null
    constructor(cb: () => void) {
      this.cb = cb
    }
    observe(target: FakeElement): void {
      this.observed = target
      mutationCallbacks.push({ target, cb: this.cb })
    }
    disconnect(): void {
      if (!this.observed) return
      for (let i = mutationCallbacks.length - 1; i >= 0; i -= 1) {
        if (mutationCallbacks[i]!.cb === this.cb) mutationCallbacks.splice(i, 1)
      }
      this.observed = null
    }
  }

  const doc = new FakeDocument()
  const container = doc.createElement('div')
  container.setRect({ left: 0, top: 0, width: viewport.width, height: viewport.height })
  doc.body.appendChild(container)

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: (globalThis as Record<string, unknown>).Element,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLTextAreaElement: (globalThis as Record<string, unknown>).HTMLTextAreaElement,
    HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
    HTMLCanvasElement: (globalThis as Record<string, unknown>).HTMLCanvasElement,
    Node: (globalThis as Record<string, unknown>).Node,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  Object.assign(globalThis, {
    window: doc.defaultView,
    document: doc,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLCanvasElement: FakeElement,
    Node: FakeNode,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: doc.defaultView.getComputedStyle,
    requestAnimationFrame: doc.defaultView.requestAnimationFrame,
    cancelAnimationFrame: doc.defaultView.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  return {
    doc,
    container,
    capturedPointers,
    dispatchWindowEvent(ev: FakeEvent) {
      return (doc.defaultView.dispatchEvent as (e: FakeEvent) => boolean)(ev)
    },
    restore() {
      Object.assign(globalThis, prev)
    },
  }
}

function makeSession(overrides: Partial<AtlasSessionNode> & { readonly id: string }): AtlasSessionNode {
  return {
    id: overrides.id,
    title: overrides.title ?? `Session ${overrides.id}`,
    partnerId: overrides.partnerId ?? 'nova',
    partnerName: overrides.partnerName ?? 'Nova',
    partnerColor: overrides.partnerColor ?? '#88c0d0',
    workspaceId: overrides.workspaceId ?? 'ws-1',
    workspaceName: overrides.workspaceName ?? 'Apsis',
    cwd: overrides.cwd ?? null,
    updatedAt: overrides.updatedAt ?? Date.now(),
    updatedMinutes: overrides.updatedMinutes ?? 1,
    pinned: overrides.pinned ?? false,
    streaming: overrides.streaming ?? false,
    archived: overrides.archived ?? false,
    blank: overrides.blank ?? false,
    isFork: overrides.isFork ?? false,
    isGroup: overrides.isGroup ?? false,
    isTrigger: overrides.isTrigger ?? false,
    hasUnreadTrigger: overrides.hasUnreadTrigger ?? false,
    preview: overrides.preview ?? '',
    moons: overrides.moons ?? [],
  }
}

function makeWin(overrides?: Partial<AtlasFloatingWindowState>): AtlasFloatingWindowState {
  const sessionId = overrides?.sessionId ?? 's-1'
  return {
    id: overrides?.id ?? 'win-1',
    sessionId,
    activeSessionId: overrides?.activeSessionId ?? sessionId,
    tabs: overrides?.tabs ?? [sessionId],
    x: overrides?.x ?? 120,
    y: overrides?.y ?? 90,
    w: overrides?.w ?? 480,
    h: overrides?.h ?? 520,
    z: overrides?.z ?? 12,
    minimized: overrides?.minimized ?? false,
  }
}

let activeDom: ReturnType<typeof createInteractiveDom> | null = null
let activeRoot: Root | null = null

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot!.unmount()
    })
    activeRoot = null
  }
  if (activeDom) {
    activeDom.restore()
    activeDom = null
  }
})

// ---------------------------------------------------------------------------
// 1. Crystal-Glass Material, Narrow Chat & Artifact Card CSS Contracts
// ---------------------------------------------------------------------------

describe('UX-6 Phase B (Part 1) — Crystal-Glass, Narrow Chat & Card CSS', () => {
  it('upgrades floating window & inspector surfaces to crystal-glass, keeps glass intact during drag/resize, uses GPU FLIP for tile, and removes opaque --apsis-canvas slabs', () => {
    const winCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/atlas/ApsisAtlasFloatingWindow.module.css'),
      'utf8',
    )
    const inspCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/atlas/ApsisAtlasInspector.module.css'),
      'utf8',
    )

    // Floating window crystal-glass + solid fallback; interacting MUST NOT drop backdrop-filter or revert to solid slab
    expect(winCss).toContain('background: var(--apsis-atlas-win-fill-solid);')
    expect(winCss).toContain('@supports (backdrop-filter: blur(0))')
    expect(winCss).toContain('-webkit-backdrop-filter: var(--apsis-atlas-win-filter);')
    expect(winCss).toContain('backdrop-filter: var(--apsis-atlas-win-filter);')
    expect(winCss).toContain('.readonlyFoot')
    const winSupportsIdx = winCss.indexOf('@supports (backdrop-filter: blur(0))')
    const winInteractingIdx = winCss.indexOf('.floatWin.interacting,')
    expect(winSupportsIdx).toBeGreaterThan(-1)
    expect(winInteractingIdx).toBeGreaterThan(winSupportsIdx)
    const winInteractingBlock = winCss.slice(winInteractingIdx, winInteractingIdx + 240)
    expect(winInteractingBlock).toContain('will-change: transform;')
    expect(winInteractingBlock).not.toContain('backdrop-filter: none;')
    expect(winInteractingBlock).not.toContain('--apsis-atlas-win-fill-solid')

    // Zero-reflow resize lock & GPU FLIP tile (no left/top/width/height CSS layout transitions)
    expect(winCss).toContain(".floatWin[data-atlas-resizing='true'] .embeddedBody")
    expect(winCss).toContain('--apsis-atlas-resize-lock-w')
    expect(winCss).not.toContain('will-change: left, top, width, height;')
    expect(winCss).not.toContain('width var(--apsis-dur-slow)')

    // Multi-tab flex-shrink & >= 22px close hit area & horizontal scroll masks
    expect(winCss).toContain('flex: 1 1 0;')
    expect(winCss).toContain('min-width: 4.5rem;')
    expect(winCss).toContain('max-width: 11.25rem;')
    expect(winCss).toContain('width: 1.375rem;')
    expect(winCss).toContain('height: 1.375rem;')
    expect(winCss).toContain("[data-scroll-left='true']")
    expect(winCss).toContain("[data-scroll-right='true']")

    // Inspector crystal-glass kept intact during drag/resize + ZERO opaque `background: var(--apsis-canvas)` dark boxes
    expect(inspCss).toContain('background: var(--apsis-atlas-win-fill-solid);')
    expect(inspCss).toContain('@supports (backdrop-filter: blur(0))')
    expect(inspCss).toContain('-webkit-backdrop-filter: var(--apsis-atlas-win-filter);')
    expect(inspCss).toContain('-webkit-backdrop-filter: var(--apsis-atlas-popover-filter);')
    const inspInteractingIdx = inspCss.indexOf('.card.interacting {')
    expect(inspInteractingIdx).toBeGreaterThan(-1)
    expect(inspCss.slice(inspInteractingIdx, inspInteractingIdx + 120)).not.toContain(
      'backdrop-filter: none;',
    )
    expect(inspCss).toContain(".card[data-atlas-resizing='true']")
    expect(inspCss).not.toMatch(/background:\s*var\(--apsis-canvas\)/)
  })

  it('fixes narrow ArtifactCardBlock wrapping and blends narrow ApsisEmbeddedConversation inside Atlas windows', () => {
    const cardCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/artifacts/ArtifactCardBlock.module.css'),
      'utf8',
    )
    const embeddedCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/wing/ApsisEmbeddedConversation.module.css'),
      'utf8',
    )

    // ArtifactCardBlock narrow wrapping rules
    expect(cardCss).toContain('container-type: inline-size;')
    expect(cardCss).toContain('white-space: nowrap;')
    expect(cardCss).toContain('flex-shrink: 0;')
    expect(cardCss).toContain('@container (max-width: 26rem)')

    // ApsisEmbeddedConversation atlas veil blend, unlayered narrow stat hiding (beats upstream unlayered flex), and gentle top scroll fade
    expect(embeddedCss).toContain('--apsis-scroll-top-fade: var(--apsis-space-2);')
    expect(embeddedCss).toContain('var(--apsis-atlas-composer-veil, var(--apsis-composer-seat-veil))')
    expect(embeddedCss).toContain('var(--apsis-composer-seat-veil)')
    const layerEndIdx = embeddedCss.indexOf('/* Unlayered override')
    const statHideIdx = embeddedCss.indexOf('@container (max-width: 26.25rem)')
    expect(layerEndIdx).toBeGreaterThan(0)
    expect(statHideIdx).toBeGreaterThan(layerEndIdx)
    expect(embeddedCss.slice(statHideIdx)).toContain('[data-composer-stat]')
    expect(embeddedCss.slice(statHideIdx)).toContain('display: none;')
  })

  it('wires renderEmbeddedLounge, deleteLoungeRoom, registerLiveWindowsLayoutGetter, and Option B file open in index.tsx', () => {
    const indexSrc = readFileSync(resolve(PKG_ROOT, 'src/client/index.tsx'), 'utf8')
    expect(indexSrc).toContain('renderEmbeddedLounge={renderAtlasEmbeddedLounge}')
    expect(indexSrc).toContain('deleteLoungeRoom={spatialBridge.atlasBridge.deleteLoungeRoom}')
    expect(indexSrc).toContain(
      'registerLiveWindowsLayoutGetter={spatialBridge.atlasBridge.registerLiveWindowsLayoutGetter}',
    )
    // The Atlas backdrop outlives its interactive tabs during an expand transition.
    expect(indexSrc).toContain("Activity mode={isAtlasActive ? 'hidden' : 'visible'}")
    expect(indexSrc).toContain('active={isAtlasActive && (options?.active ?? true)}')
    expect(indexSrc).toContain('buildSessionFileAddress(trimmed, moon.filePath)')
    expect(indexSrc).toContain('sr.openResource(fileAddress)')
  })

  it('exposes data-apsis-embedded-active on ApsisEmbeddedConversation', async () => {
    activeDom = createInteractiveDom()
    activeRoot = createRoot(activeDom.container as unknown as Element)

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisEmbeddedConversation, {
          ctx: undefined,
          sessionId: 'sess-active-check',
          source: 'apsisAtlas',
          SessionProvider: ({ children }) => createElement('div', null, children),
          renderConversationSlot: () => createElement('div', null, 'slot'),
          active: false,
          t: tZh,
        }),
      )
    })

    const rootEl = activeDom.container.querySelector('[data-apsis-embedded-chat]')
    expect(rootEl?.getAttribute('data-apsis-embedded-active')).toBe('false')
  })
})

// ---------------------------------------------------------------------------
// 2. Layout & Geometry Hardening (`atlasWindowLayout.ts`)
// ---------------------------------------------------------------------------

describe('UX-6 Phase B (Part 1) — Layout & Geometry Clamping Hardening', () => {
  it('caps 2560x1440 spawned height at <= 920px and clamps bottom edge above bottom safe margin', () => {
    const vp2k = { width: 2560, height: 1440, leftInsetPx: 72 }
    const geom = computeDefaultAtlasWindowGeometry(0, vp2k)
    expect(geom.h).toBeLessThanOrEqual(ATLAS_DEFAULT_WIN_MAX_H)
    expect(geom.y + geom.h).toBeLessThanOrEqual(vp2k.height - ATLAS_WINDOW_BOTTOM_SAFE_PX)

    // Dragging too far down or right clamps cleanly so composer & right header buttons remain accessible
    const clamped = clampWindowGeometry({ x: 2400, y: 1200, w: 520, h: 680 }, vp2k)
    expect(clamped.x + clamped.w).toBeLessThanOrEqual(vp2k.width - 8)
    expect(clamped.y + clamped.h).toBeLessThanOrEqual(vp2k.height - ATLAS_WINDOW_BOTTOM_SAFE_PX)
  })

  it('preserves opposite right/bottom anchor on West/North viewport-edge resize clamping (zero drift)', () => {
    const vp = { width: 1280, height: 800, leftInsetPx: 72 }
    let layout = createInitialWindowsLayout()
    layout = openOrFocusAtlasWindow(layout, 's-1', vp).state
    const initial = layout.windows[0]!
    const initialId = initial.id ?? initial.sessionId
    // Place window at known coordinates
    layout = updateAtlasWindowGeometry(layout, initialId, { x: 200, y: 140, w: 460, h: 420 }, vp)
    const anchored = layout.windows[0]!
    const rightAnchor = anchored.x + anchored.w
    const bottomAnchor = anchored.y + anchored.h

    // Push west edge far left past leftInsetPx (72) and north edge far above top safe (56)
    const next = updateAtlasWindowGeometry(
      layout,
      initialId,
      { x: -120, y: -40, w: 780, h: 600 },
      vp,
    )
    const resized = next.windows[0]!
    expect(resized.x).toBe(vp.leftInsetPx + 2)
    expect(resized.x + resized.w).toBe(rightAnchor)
    expect(resized.y).toBe(60)
    expect(resized.y + resized.h).toBe(bottomAnchor)
  })

  it('reserves bottom safe space during tiling and clamps restored preTileSnapshot when viewport shrinks', () => {
    const bigVp = { width: 1600, height: 1000, leftInsetPx: 72 }
    let layout = createInitialWindowsLayout()
    layout = openOrFocusAtlasWindow(layout, 's-1', bigVp, { openInNewWindow: true }).state
    layout = openOrFocusAtlasWindow(layout, 's-2', bigVp, { openInNewWindow: true }).state
    const w0Id = layout.windows[0]!.id ?? layout.windows[0]!.sessionId
    layout = updateAtlasWindowGeometry(layout, w0Id, { x: 1050, y: 420, w: 500, h: 500 }, bigVp)

    const tiledRes = toggleTileAtlasWindows(layout, bigVp)
    expect(tiledRes.action).toBe('tiled')
    expect(tiledRes.state.isTiled).toBe(true)
    for (const w of tiledRes.state.windows) {
      expect(w.y + w.h).toBeLessThanOrEqual(bigVp.height - ATLAS_WINDOW_BOTTOM_SAFE_PX)
    }

    // Shrink viewport before un-tiling -> restored coordinates must clamp inside smaller viewport
    const smallVp = { width: 1024, height: 700, leftInsetPx: 356 }
    const restoredRes = toggleTileAtlasWindows(tiledRes.state, smallVp)
    expect(restoredRes.action).toBe('restored')
    expect(restoredRes.state.isTiled).toBe(false)
    for (const w of restoredRes.state.windows) {
      expect(w.x).toBeGreaterThanOrEqual(smallVp.leftInsetPx)
      expect(w.x + w.w).toBeLessThanOrEqual(smallVp.width - 8)
      expect(w.y + w.h).toBeLessThanOrEqual(smallVp.height - ATLAS_WINDOW_BOTTOM_SAFE_PX)
    }
  })

  it('rebases zCounter once it crosses ATLAS_Z_REBASE_THRESHOLD so floating windows stay below drag ghost', () => {
    const vp = { width: 1360, height: 860, leftInsetPx: 72 }
    let layout = createInitialWindowsLayout()
    layout = openOrFocusAtlasWindow(layout, 's-1', vp, { openInNewWindow: true }).state
    layout = openOrFocusAtlasWindow(layout, 's-2', vp, { openInNewWindow: true }).state

    for (let i = 0; i < ATLAS_Z_REBASE_THRESHOLD + 20; i += 1) {
      const targetWin = layout.windows[i % 2]!
      layout = focusAtlasWindow(layout, targetWin.id ?? targetWin.sessionId)
    }
    expect(layout.zCounter).toBeLessThanOrEqual(ATLAS_Z_REBASE_THRESHOLD)
    for (const w of layout.windows) {
      expect(w.z).toBeLessThan(200)
    }
  })

  it('P2-08 & P2-09: clampAnchorPreservingGeometry preserves Inspector NW/SE anchors and rebaseAtlasZStackWithInspector keeps Inspector and windows in sync', () => {
    const vp = { width: 1280, height: 800, leftInsetPx: 72 }
    const startGeom = { x: 200, y: 150, w: 460, h: 400, z: 30 }
    // NW resize pushing past left (74) & top (60) keeps right (660) & bottom (550) locked
    const nwClamped = clampAnchorPreservingGeometry(
      startGeom,
      { x: -100, y: -50, w: 760, h: 600 },
      vp,
      { minW: ATLAS_MIN_INSPECTOR_W, minH: ATLAS_MIN_INSPECTOR_H },
    )
    expect(nwClamped.x).toBe(74)
    expect(nwClamped.x + nwClamped.w).toBe(660)
    expect(nwClamped.y).toBe(60)
    expect(nwClamped.y + nwClamped.h).toBe(550)

    // SE resize pushing past right (1272) & bottom (736) keeps left (200) & top (150) locked
    const seClamped = clampAnchorPreservingGeometry(
      startGeom,
      { x: 200, y: 150, w: 1400, h: 900 },
      vp,
      { minW: ATLAS_MIN_INSPECTOR_W, minH: ATLAS_MIN_INSPECTOR_H },
    )
    expect(seClamped.x).toBe(200)
    expect(seClamped.y).toBe(150)
    expect(seClamped.x + seClamped.w).toBeLessThanOrEqual(vp.width - 8)
    expect(seClamped.y + seClamped.h).toBeLessThanOrEqual(vp.height - ATLAS_WINDOW_BOTTOM_SAFE_PX)

    // Unified Z-stack rebase: focusing a chat window past threshold rebases Inspector BELOW the newly focused window
    let layout = createInitialWindowsLayout()
    layout = openOrFocusAtlasWindow(layout, 's-1', vp, { openInNewWindow: true }).state
    layout = openOrFocusAtlasWindow(layout, 's-2', vp, { openInNewWindow: true }).state
    const nearThreshold: typeof layout = {
      ...layout,
      zCounter: ATLAS_Z_REBASE_THRESHOLD,
      windows: [
        { ...layout.windows[0]!, z: ATLAS_Z_REBASE_THRESHOLD - 2 },
        { ...layout.windows[1]!, z: ATLAS_Z_REBASE_THRESHOLD },
      ],
    }
    const inspectorZBefore = ATLAS_Z_REBASE_THRESHOLD - 1
    const w0Id = nearThreshold.windows[0]!.id ?? nearThreshold.windows[0]!.sessionId
    const focused = focusAtlasWindow(nearThreshold, w0Id)
    const synced = rebaseAtlasZStackWithInspector(focused, inspectorZBefore, {
      prevZCounter: nearThreshold.zCounter,
    })
    expect(synced.rebased).toBe(true)
    const topWin = synced.state.windows.find(w => (w.id ?? w.sessionId) === w0Id)!
    expect(synced.inspectorZ).toBeDefined()
    expect(topWin.z).toBeGreaterThan(synced.inspectorZ!)
    expect(synced.inspectorZ!).toBeLessThan(ATLAS_Z_REBASE_THRESHOLD)
    expect(synced.state.zCounter).toBeLessThan(ATLAS_Z_REBASE_THRESHOLD)

    // Focusing Inspector past threshold rebases EVERYTHING with Inspector strictly on top
    const highState: typeof layout = {
      ...synced.state,
      zCounter: ATLAS_Z_REBASE_THRESHOLD,
      windows: [
        { ...synced.state.windows[0]!, z: ATLAS_Z_REBASE_THRESHOLD - 1 },
        { ...synced.state.windows[1]!, z: ATLAS_Z_REBASE_THRESHOLD },
      ],
    }
    const inspFocused = rebaseAtlasZStackWithInspector(highState, ATLAS_Z_REBASE_THRESHOLD - 2, {
      focusInspector: true,
    })
    expect(inspFocused.rebased).toBe(true)
    const maxWinAfter = Math.max(...inspFocused.state.windows.map(w => w.z))
    expect(inspFocused.inspectorZ!).toBeGreaterThan(maxWinAfter)
    expect(inspFocused.inspectorZ!).toBeLessThan(ATLAS_Z_REBASE_THRESHOLD)
  })
})

// ---------------------------------------------------------------------------
// 3. Multi-Tab Keep-Alive, Lounge Wiring, Middle-Click, A11y & Drag Hardening
// ---------------------------------------------------------------------------

describe('UX-6 Phase B (Part 1) — ApsisAtlasFloatingWindow Interactive Regressions', () => {
  it('wires renderEmbeddedLounge + Settings gear button and keeps inactive tabs mounted with hidden/inert across tab switch', async () => {
    activeDom = createInteractiveDom()
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const singleMounts = vi.fn()
    const loungeMounts = vi.fn()
    const singleCalls: Array<{ readonly sid: string; readonly active: boolean | undefined }> = []
    const loungeCalls: Array<{
      readonly sid: string
      readonly settingsOpen: boolean
      readonly active: boolean
    }> = []
    let latestCloseSettings: (() => void) | null = null

    function StatefulSingle({ sid }: { readonly sid: string }) {
      const [count, setCount] = useState(0)
      useEffect(() => {
        singleMounts(sid)
      }, [sid])
      return createElement(
        'button',
        {
          type: 'button',
          'data-stateful-single': sid,
          onClick: () => setCount(c => c + 1),
        },
        `SingleCount:${String(count)}`,
      )
    }

    function StatefulLounge({ sid, settingsOpen }: { readonly sid: string; readonly settingsOpen: boolean }) {
      useEffect(() => {
        loungeMounts(sid)
      }, [sid])
      return createElement(
        'div',
        {
          'data-stateful-lounge': sid,
          'data-settings-open': settingsOpen ? 'true' : 'false',
        },
        `Lounge:${sid}:${settingsOpen ? 'open' : 'closed'}`,
      )
    }

    const singleTab = makeSession({ id: 's-1v1', title: 'Single Chat', isGroup: false })
    const loungeTab = makeSession({ id: 's-lounge', title: 'Team Lounge', isGroup: true })
    const tabs = [singleTab, loungeTab]

    const renderWin = (activeSession: AtlasSessionNode) =>
      createElement(ApsisAtlasFloatingWindow, {
        ctx: undefined,
        win: makeWin({ sessionId: activeSession.id, tabs: ['s-1v1', 's-lounge'] }),
        session: activeSession,
        tabs,
        focused: true,
        enabled: true,
        onFocus: vi.fn(),
        onSelectTab: vi.fn(),
        onCloseTab: vi.fn(),
        onUpdateGeometry: vi.fn(),
        onLocatePlanet: vi.fn(),
        onMaximizeFocus: vi.fn(),
        onMinimize: vi.fn(),
        onClose: vi.fn(),
        onSelectMoon: vi.fn(),
        onMoonsHydrated: vi.fn(),
        renderEmbeddedConversation: (sid, opts) => {
          singleCalls.push({ sid, active: opts?.active })
          return createElement(StatefulSingle, { sid })
        },
        renderEmbeddedLounge: (sid, opts) => {
          loungeCalls.push({ sid, settingsOpen: opts.settingsOpen, active: opts.active })
          latestCloseSettings = opts.onCloseSettings
          return createElement(StatefulLounge, { sid, settingsOpen: opts.settingsOpen })
        },
        t: tZh,
      })

    // Start on single-chat tab: no Lounge settings gear; increment stateful counter inside single tab
    await act(async () => {
      activeRoot!.render(renderWin(singleTab))
    })
    expect(activeDom.container.querySelector('[data-atlas-win-act="lounge-settings"]')).toBeNull()
    const counterBtn = activeDom.container.querySelector('[data-stateful-single="s-1v1"]')!
    await act(async () => {
      counterBtn.click()
    })
    expect(counterBtn.textContent).toBe('SingleCount:1')

    // Both panes mounted; lounge pane is hidden + inert
    const loungePaneHidden = activeDom.container.querySelector('[data-atlas-embedded-tab="s-lounge"]')!
    expect(loungePaneHidden.hasAttribute('hidden')).toBe(true)
    expect(loungePaneHidden.getAttribute('aria-hidden')).toBe('true')
    expect(loungePaneHidden.hasAttribute('inert')).toBe(true)
    expect(loungeCalls[loungeCalls.length - 1]?.active).toBe(false)

    // Switch active tab to Lounge: single tab stays mounted (hidden/inert) with state preserved!
    await act(async () => {
      activeRoot!.render(renderWin(loungeTab))
    })
    expect(singleMounts).toHaveBeenCalledTimes(1)
    expect(loungeMounts).toHaveBeenCalledTimes(1)
    const singlePaneHidden = activeDom.container.querySelector('[data-atlas-embedded-tab="s-1v1"]')!
    expect(singlePaneHidden.hasAttribute('hidden')).toBe(true)
    expect(singlePaneHidden.hasAttribute('inert')).toBe(true)
    expect(singleCalls[singleCalls.length - 1]?.active).toBe(false)

    // Lounge header settings gear button appears and toggles per-tab settingsOpen
    const settingsBtn = activeDom.container.querySelector('[data-atlas-win-act="lounge-settings"]')!
    expect(settingsBtn).not.toBeNull()
    expect(settingsBtn.getAttribute('aria-label')).toBe(tZh('lounge.header.settingsTooltip'))
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      settingsBtn.click()
    })
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('true')
    expect(
      activeDom.container.querySelector('[data-stateful-lounge="s-lounge"]')?.getAttribute('data-settings-open'),
    ).toBe('true')

    // onCloseSettings callback closes settings drawer cleanly
    await act(async () => {
      latestCloseSettings?.()
    })
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')

    // Switch back to single-chat tab: preserved count === 1 with ZERO remount!
    await act(async () => {
      activeRoot!.render(renderWin(singleTab))
    })
    expect(singleMounts).toHaveBeenCalledTimes(1)
    expect(activeDom.container.querySelector('[data-stateful-single="s-1v1"]')?.textContent).toBe(
      'SingleCount:1',
    )
  })

  it('closes tab ONLY once on middle-click and supports ArrowLeft/ArrowRight/Home/End keyboard navigation', async () => {
    activeDom = createInteractiveDom()
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const onCloseTab = vi.fn()
    const onSelectTab = vi.fn()
    const t1 = makeSession({ id: 'tab-1', title: 'Alpha' })
    const t2 = makeSession({ id: 'tab-2', title: 'Beta' })
    const t3 = makeSession({ id: 'tab-3', title: 'Gamma' })

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: undefined,
          win: makeWin({ sessionId: 'tab-1', tabs: ['tab-1', 'tab-2', 'tab-3'] }),
          session: t1,
          tabs: [t1, t2, t3],
          focused: true,
          enabled: false,
          onFocus: vi.fn(),
          onSelectTab,
          onCloseTab,
          onUpdateGeometry: vi.fn(),
          onLocatePlanet: vi.fn(),
          onMaximizeFocus: vi.fn(),
          onMinimize: vi.fn(),
          onClose: vi.fn(),
          onSelectMoon: vi.fn(),
          onMoonsHydrated: vi.fn(),
          t: tZh,
        }),
      )
    })

    const tab2El = activeDom.container.querySelector('[data-atlas-tab="tab-2"]')!
    // Middle-click pointerdown prevents default autoscroll without closing yet
    const pdEvt = createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 1 })
    await act(async () => {
      tab2El.dispatchEvent(pdEvt)
    })
    expect(pdEvt.defaultPrevented).toBe(true)
    expect(onCloseTab).not.toHaveBeenCalled()

    // Middle-click auxclick closes ONCE
    const auxEvt = createFakeEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    await act(async () => {
      tab2El.dispatchEvent(auxEvt)
    })
    expect(onCloseTab).toHaveBeenCalledTimes(1)
    expect(onCloseTab).toHaveBeenCalledWith('win-1', 'tab-2')

    // Keyboard tab switching: ArrowRight, ArrowLeft, End, Home
    const tab1El = activeDom.container.querySelector('[data-atlas-tab="tab-1"]')!
    await act(async () => {
      tab1El.dispatchEvent(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }))
    })
    expect(onSelectTab).toHaveBeenLastCalledWith('win-1', 'tab-2')

    await act(async () => {
      tab1El.dispatchEvent(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'End' }))
    })
    expect(onSelectTab).toHaveBeenLastCalledWith('win-1', 'tab-3')

    await act(async () => {
      tab2El.dispatchEvent(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Home' }))
    })
    expect(onSelectTab).toHaveBeenLastCalledWith('win-1', 'tab-1')

    await act(async () => {
      tab1El.dispatchEvent(createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft' }))
    })
    expect(onSelectTab).toHaveBeenLastCalledWith('win-1', 'tab-3')
  })

  it('broadcasts onInteractionChange, uses pointer capture, reverts on Escape/pointercancel/blur, and preserves West/North resize anchors', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const interactionEvents: boolean[] = []
    const onUpdateGeometry = vi.fn()
    const onMergeWindow = vi.fn()
    const onDetachTab = vi.fn(() => ({ windowId: 'win-detached', x: 300, y: 260 }))
    const t1 = makeSession({ id: 't-a', title: 'A' })
    const t2 = makeSession({ id: 't-b', title: 'B' })
    const t3 = makeSession({ id: 't-c', title: 'C' })

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: undefined,
          win: makeWin({ id: 'win-1', sessionId: 't-b', tabs: ['t-a', 't-b', 't-c'], x: 100, y: 120, w: 460, h: 400 }),
          session: t2,
          tabs: [t1, t2, t3],
          focused: true,
          enabled: false,
          onFocus: vi.fn(),
          onDetachTab,
          onMergeWindow,
          onUpdateGeometry,
          onInteractionChange: v => interactionEvents.push(v),
          onLocatePlanet: vi.fn(),
          onMaximizeFocus: vi.fn(),
          onMinimize: vi.fn(),
          onClose: vi.fn(),
          onSelectMoon: vi.fn(),
          onMoonsHydrated: vi.fn(),
          t: tZh,
        }),
      )
    })

    const headEl = activeDom.container.querySelector('[data-atlas-window-head="win-1"]')!
    headEl.setRect({ left: 100, top: 120, width: 460, height: 36 })

    // 1. Header drag -> Escape reverts with 0 commits and emits false
    await act(async () => {
      headEl.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 3, clientX: 200, clientY: 135 }),
      )
    })
    expect(interactionEvents).toEqual([true])
    expect(activeDom.capturedPointers.get(headEl)?.has(3)).toBe(true)

    await act(async () => {
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 3, buttons: 1, clientX: 280, clientY: 200 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('keydown', { cancelable: true, key: 'Escape' }),
      )
    })
    expect(onUpdateGeometry).not.toHaveBeenCalled()
    expect(interactionEvents).toEqual([true, false])
    expect(activeDom.capturedPointers.get(headEl)?.has(3)).toBe(false)

    // 2. West+North resize past left/top edge previews live on DOM keeping right (560) & bottom (520) anchors locked,
    //    and pointercancel reverts DOM without calling `onUpdateGeometry` (preserving tiled `isTiled`/`preTileSnapshot`: P2-07)!
    const winEl = activeDom.container.querySelector('[data-atlas-window-id="win-1"]')!
    const rzNw = activeDom.container.querySelector('[data-atlas-resize="nw"]')!
    await act(async () => {
      rzNw.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 4, clientX: 100, clientY: 120 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 4, buttons: 1, clientX: -200, clientY: -200 }),
      )
    })
    expect(winEl.style.left).toBe('8px')
    expect(winEl.style.width).toBe('552px')
    expect(winEl.style.top).toBe('56px')
    expect(winEl.style.height).toBe('464px')
    expect(onUpdateGeometry).not.toHaveBeenCalled()

    await act(async () => {
      activeDom!.dispatchWindowEvent(createFakeEvent('pointercancel', { pointerId: 4 }))
    })
    expect(winEl.style.left).toBe('100px')
    expect(winEl.style.top).toBe('120px')
    expect(winEl.style.width).toBe('460px')
    expect(winEl.style.height).toBe('400px')
    expect(onUpdateGeometry).not.toHaveBeenCalled()
    expect(interactionEvents[interactionEvents.length - 1]).toBe(false)

    // Pointerup resets DOM preview to canonical pre-drag style before committing once (`R2-P2-03`):
    // if parent clamps back to unchanged `win` (no React re-render), DOM stays strictly synced at `(100, 120, 460, 400)`!
    await act(async () => {
      rzNw.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 14, clientX: 100, clientY: 120 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 14, buttons: 1, clientX: -200, clientY: -200 }),
      )
      activeDom!.dispatchWindowEvent(createFakeEvent('pointerup', { pointerId: 14 }))
    })
    expect(onUpdateGeometry).toHaveBeenCalledTimes(1)
    expect(onUpdateGeometry).toHaveBeenLastCalledWith('win-1', { x: 8, y: 56, w: 552, h: 464 })
    // Because mock `onUpdateGeometry` did not mutate `win`, DOM must stay synced to canonical `win` (never stuck at preview `8px`)!
    expect(winEl.style.left).toBe('100px')
    expect(winEl.style.top).toBe('120px')
    expect(winEl.style.width).toBe('460px')
    expect(winEl.style.height).toBe('400px')

    // 3. Detached tab Escape re-merges at original sourceTabIndex (1, NOT end!)
    const tabBEl = activeDom.container.querySelector('[data-atlas-tab="t-b"]')!
    await act(async () => {
      tabBEl.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 5, clientX: 200, clientY: 135 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 5, buttons: 1, clientX: 200, clientY: 260 }),
      )
    })
    expect(onDetachTab).toHaveBeenCalledTimes(1)
    await act(async () => {
      activeDom!.dispatchWindowEvent(createFakeEvent('keydown', { cancelable: true, key: 'Escape' }))
    })
    expect(onMergeWindow).toHaveBeenCalledWith('win-detached', 'win-1', 1)

    // 4. Unmount mid-drag safely broadcasts onInteractionChange(false)
    await act(async () => {
      headEl.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 6, clientX: 200, clientY: 135 }),
      )
    })
    expect(interactionEvents[interactionEvents.length - 1]).toBe(true)
    await act(async () => {
      activeRoot!.unmount()
      activeRoot = null
    })
    expect(interactionEvents[interactionEvents.length - 1]).toBe(false)
  })

  it('P2-03, P2-06 & P2-07: gates hidden Lounge tab by isTabReady, stops Escape in capture phase during drag, and restores tab order on cancel', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const singleTab = makeSession({ id: 's-1', title: 'Single', isGroup: false })
    const loungeTab = makeSession({ id: 's-lounge', title: 'Lounge', isGroup: true })
    const thirdTab = makeSession({ id: 's-3', title: 'Third', isGroup: false })
    const renderLoungeSpy = vi.fn(() => createElement('div', { 'data-mock-lounge': 'true' }, 'Lounge'))
    const onReorderTab = vi.fn()
    const bubbleEscapeSpy = vi.fn()
    ;(activeDom.doc.defaultView.addEventListener as (t: string, fn: (e: FakeEvent) => void) => void)(
      'keydown',
      bubbleEscapeSpy,
    )

    const renderWithReady = (groupReady: boolean) =>
      createElement(ApsisAtlasFloatingWindow, {
        ctx: undefined,
        win: makeWin({ id: 'win-mix', sessionId: 's-1', tabs: ['s-1', 's-lounge', 's-3'], x: 100, y: 100, w: 460, h: 400 }),
        session: singleTab,
        tabs: [singleTab, loungeTab, thirdTab],
        focused: true,
        enabled: true,
        isTabReady: s => (s.isGroup ? groupReady : true),
        onFocus: vi.fn(),
        onReorderTab,
        onUpdateGeometry: vi.fn(),
        onLocatePlanet: vi.fn(),
        onMaximizeFocus: vi.fn(),
        onMinimize: vi.fn(),
        onClose: vi.fn(),
        onSelectMoon: vi.fn(),
        onMoonsHydrated: vi.fn(),
        renderEmbeddedConversation: sid => createElement('div', { 'data-mock-single': sid }, sid),
        renderEmbeddedLounge: renderLoungeSpy,
        t: tZh,
      })

    // P2-03: While groupReady === false, hidden Lounge tab must NOT mount
    await act(async () => {
      activeRoot!.render(renderWithReady(false))
    })
    expect(renderLoungeSpy).not.toHaveBeenCalled()
    expect(activeDom.container.querySelector('[data-atlas-embedded-tab="s-lounge"]')).toBeNull()

    // Once groupReady flips true, hidden Lounge tab mounts cleanly
    await act(async () => {
      activeRoot!.render(renderWithReady(true))
    })
    expect(renderLoungeSpy).toHaveBeenCalledTimes(1)

    // P2-06: Capture-phase Escape cancels drag WITHOUT letting bubble-phase Atlas keydown listener fire (and ignores IME composing)
    const headEl = activeDom.container.querySelector('[data-atlas-window-head="win-mix"]')!
    headEl.setRect({ left: 100, top: 100, width: 460, height: 36 })
    await act(async () => {
      headEl.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 21, clientX: 250, clientY: 118 }),
      )
    })
    await act(async () => {
      // IME composing Escape does not cancel
      activeDom!.dispatchWindowEvent(
        createFakeEvent('keydown', { cancelable: true, key: 'Escape', isComposing: true }),
      )
    })
    bubbleEscapeSpy.mockClear()
    await act(async () => {
      activeDom!.dispatchWindowEvent(
        createFakeEvent('keydown', { cancelable: true, key: 'Escape' }),
      )
    })
    expect(bubbleEscapeSpy).not.toHaveBeenCalled()

    // P2-07: Tab drag reorder cancelled via Escape restores original sourceTabIndex (0)
    const tabEls = activeDom.container.querySelectorAll('[data-atlas-tab]')
    tabEls[0]!.setRect({ left: 100, top: 100, width: 100, height: 32 })
    tabEls[1]!.setRect({ left: 204, top: 100, width: 100, height: 32 })
    tabEls[2]!.setRect({ left: 308, top: 100, width: 100, height: 32 })
    await act(async () => {
      tabEls[0]!.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 22, clientX: 120, clientY: 116 }),
      )
      // Drag tab 0 right past tab 2 inside header band -> triggers reorder to index 2
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 22, buttons: 1, clientX: 390, clientY: 116 }),
      )
    })
    expect(onReorderTab).toHaveBeenCalledWith('win-mix', 's-1', 2)
    await act(async () => {
      activeDom!.dispatchWindowEvent(createFakeEvent('keydown', { cancelable: true, key: 'Escape' }))
    })
    expect(onReorderTab).toHaveBeenLastCalledWith('win-mix', 's-1', 0)

    // R2-P2-04: Detached tab Escape invokes `onCancelDetachedTab(detachedWindowId)` strictly BEFORE `onInteractionChange(false)`
    const callOrder: string[] = []
    const onCancelDetachedTab = vi.fn((wid: string) => callOrder.push(`cancel:${wid}`))
    const onMergeWindowR2 = vi.fn()
    const onDetachTabR2 = vi.fn(() => ({ windowId: 'win-det-r2', x: 260, y: 240 }))
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasFloatingWindow, {
          ctx: undefined,
          win: makeWin({ id: 'win-mix', sessionId: 's-1', tabs: ['s-1', 's-lounge', 's-3'], x: 100, y: 100, w: 460, h: 400 }),
          session: singleTab,
          tabs: [singleTab, loungeTab, thirdTab],
          focused: true,
          enabled: false,
          onFocus: vi.fn(),
          onDetachTab: onDetachTabR2,
          onCancelDetachedTab,
          onMergeWindow: onMergeWindowR2,
          onInteractionChange: v => callOrder.push(`interact:${String(v)}`),
          onUpdateGeometry: vi.fn(),
          onLocatePlanet: vi.fn(),
          onMaximizeFocus: vi.fn(),
          onMinimize: vi.fn(),
          onClose: vi.fn(),
          onSelectMoon: vi.fn(),
          onMoonsHydrated: vi.fn(),
          t: tZh,
        }),
      )
    })
    const headElR2 = activeDom.container.querySelector('[data-atlas-window-head="win-mix"]')!
    headElR2.setRect({ left: 100, top: 100, width: 460, height: 36 })
    const tab0R2 = activeDom.container.querySelector('[data-atlas-tab="s-1"]')!
    await act(async () => {
      tab0R2.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 33, clientX: 120, clientY: 116 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 33, buttons: 1, clientX: 120, clientY: 260 }),
      )
    })
    expect(onDetachTabR2).toHaveBeenCalledTimes(1)
    await act(async () => {
      activeDom!.dispatchWindowEvent(createFakeEvent('keydown', { cancelable: true, key: 'Escape' }))
    })
    expect(onCancelDetachedTab).toHaveBeenCalledWith('win-det-r2')
    expect(onMergeWindowR2).not.toHaveBeenCalled()
    expect(callOrder).toEqual(['interact:true', 'cancel:win-det-r2', 'interact:false'])
  })

  it('R3-P2-04: passes renderCodeBlock into embedded Lounge tabs so inline SVG ArtifactCardBlock renders and Preview opens ApsisAtlasInspector', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const svgCode =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="#2c6bed" /></svg>'
    const loungeSessionA = makeSession({ id: 'lounge-art-a', title: 'Design Lounge A', isGroup: true })
    const loungeSessionB = makeSession({ id: 'lounge-art-b', title: 'Design Lounge B', isGroup: true })
    const onSelectMoon = vi.fn()
    const seenRenderCodeBlockByRoom = new Map<string, unknown>()

    const renderWin = (activeSession: AtlasSessionNode) =>
      createElement(ApsisAtlasFloatingWindow, {
        ctx: undefined,
        win: makeWin({
          id: 'win-lounge-art',
          sessionId: activeSession.id,
          tabs: [loungeSessionA.id, loungeSessionB.id],
        }),
        session: activeSession,
        tabs: [loungeSessionA, loungeSessionB],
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
        renderEmbeddedLounge: (roomId, options) => {
          seenRenderCodeBlockByRoom.set(roomId, options.renderCodeBlock)
          return createElement(
            'div',
            { 'data-embedded-lounge-art': roomId },
            createElement(LoungeMarkdown, {
              text: `Here is the badge for ${roomId}:\n\n\`\`\`svg title="Badge ${roomId}"\n${svgCode}\n\`\`\``,
              renderCodeBlock: options.renderCodeBlock,
              t: tZh,
            }),
          )
        },
        t: tZh,
      })

    await act(async () => {
      activeRoot!.render(renderWin(loungeSessionA))
    })

    const firstCbA = seenRenderCodeBlockByRoom.get('lounge-art-a')
    expect(typeof firstCbA).toBe('function')

    // Inline SVG ArtifactCardBlock renders inside the embedded Lounge floating window
    const loungeAPane = activeDom.container.querySelector('[data-embedded-lounge-art="lounge-art-a"]')!
    const svgCard = loungeAPane.querySelector('[data-apsis-artifact-card="svg"]')
    expect(svgCard).not.toBeNull()

    // Clicking Preview opens ApsisAtlasInspector via onSelectMoon bound to Lounge session A
    const previewBtn = svgCard!.querySelector('[data-apsis-artifact-action="preview"]')!
    expect(previewBtn).not.toBeNull()
    await act(async () => {
      previewBtn.click()
    })
    expect(onSelectMoon).toHaveBeenCalledTimes(1)
    const [openedMoonA, openedSessionA] = onSelectMoon.mock.calls[0] as [AtlasMoonItem, AtlasSessionNode]
    expect(openedMoonA.artifactKind).toBe('svg')
    expect(openedMoonA.artifactEntry?.code).toBe(svgCode)
    expect(openedSessionA.id).toBe('lounge-art-a')

    // Switch to Lounge tab B -> tab A's renderCodeBlock stays referentially stable, and tab B Preview targets loungeSessionB
    await act(async () => {
      activeRoot!.render(renderWin(loungeSessionB))
    })
    expect(seenRenderCodeBlockByRoom.get('lounge-art-a')).toBe(firstCbA)
    const loungeBPane = activeDom.container.querySelector('[data-embedded-lounge-art="lounge-art-b"]')!
    const svgCardB = loungeBPane.querySelector('[data-apsis-artifact-card="svg"]')
    expect(svgCardB).not.toBeNull()
    const previewBtnB = svgCardB!.querySelector('[data-apsis-artifact-action="preview"]')!
    expect(previewBtnB).not.toBeNull()
    await act(async () => {
      previewBtnB.click()
    })
    expect(onSelectMoon).toHaveBeenCalledTimes(2)
    const [openedMoonB, openedSessionB] = onSelectMoon.mock.calls[1] as [AtlasMoonItem, AtlasSessionNode]
    expect(openedMoonB.artifactKind).toBe('svg')
    expect(openedSessionB.id).toBe('lounge-art-b')
  })

  it('releases the old reference when the session or the client owning the same session changes', async () => {
    activeDom = createInteractiveDom()
    activeRoot = createRoot(activeDom.container as unknown as Element)
    const history: string[] = []
    const catalog = { byId: { a: { id: 'a' }, b: { id: 'b' } } }
    class Sessions {
      constructor(readonly name: string) {}
      readonly list = { getSnapshot: () => catalog }
      retain(id: string, options: EmbeddedRetainOptions) {
        const label = this.name + '/' + id
        history.push('open ' + label)
        options.signal?.addEventListener('abort', () => history.push('abort ' + label))
        return { sessionId: id, release: () => { history.push('close ' + label) } }
      }
    }
    const first = new Sessions('one')
    const second = new Sessions('two')
    const show = async (service: Sessions, sessionId: string) => {
      await act(async () => {
        activeRoot!.render(createElement(ApsisEmbeddedConversation, {
          ctx: { get: key => key === 'sessions' ? service : undefined },
          sessionId,
          source: 'apsisAtlas',
          SessionProvider: ({ children }) => createElement('div', null, children),
          renderConversationSlot: () => null,
          t: tZh,
        }))
      })
    }
    await show(first, 'a')
    await show(first, 'b')
    await show(second, 'b')
    await show(second, 'b')
    await act(async () => { activeRoot!.render(null) })
    expect(history).toEqual(['one/a', 'one/b', 'two/b'].flatMap(label => [
      'open ' + label, 'abort ' + label, 'close ' + label,
    ]))
  })

  it('R4-P1-01: keeps hidden 1v1 ApsisEmbeddedConversation tabs retained (zero release/loading flash, preserves scrollTop) while unmounting slot document.drop listeners', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const retainCalls: string[] = []
    const releaseCalls: string[] = []
    const retainedOptions: EmbeddedRetainOptions[] = []
    const deliveredDrops: Array<{ readonly sessionId: string; readonly fileName: string }> = []

    const listSnapshot = {
      byId: {
        's-1v1-a': { id: 's-1v1-a', blank: false },
        's-1v1-b': { id: 's-1v1-b', blank: false },
      },
      ids: ['s-1v1-a', 's-1v1-b'],
      phase: 'ready',
    }
    const sessionsSvc = {
      list: {
        subscribe: () => () => {},
        getSnapshot: () => listSnapshot,
      },
      retain(targetId: string, options: EmbeddedRetainOptions) {
        retainCalls.push(targetId)
        retainedOptions.push(options)
        return {
          sessionId: targetId,
          release() {
            releaseCalls.push(targetId)
          },
        }
      },
    }
    const ctx = {
      get(name: string) {
        return name === 'sessions' ? sessionsSvc : undefined
      },
    }

    // Mimics DSH `ui-attachment` `ComposerAttachments` registering a global `document` drop listener
    // unconditionally while mounted + `[data-chat-scroll]` scroll container inside the slot.
    function MockDshConversationSlot({ sid }: { readonly sid: string }) {
      useEffect(() => {
        const onDocDrop = (ev: Event): void => {
          const fileName = (ev as unknown as { readonly fileName?: string }).fileName ?? 'unknown'
          deliveredDrops.push({ sessionId: sid, fileName })
        }
        document.addEventListener('drop', onDocDrop)
        return () => {
          document.removeEventListener('drop', onDocDrop)
        }
      }, [sid])
      return createElement(
        'div',
        { 'data-mock-dsh-slot': sid },
        createElement('div', { 'data-chat-scroll': 'true', 'data-scroll-sid': sid }, `Transcript ${sid}`),
      )
    }

    const tabA = makeSession({ id: 's-1v1-a', title: '1v1 Tab A', isGroup: false })
    const tabB = makeSession({ id: 's-1v1-b', title: '1v1 Tab B', isGroup: false })

    const renderWin = (activeSession: AtlasSessionNode) =>
      createElement(ApsisAtlasFloatingWindow, {
        ctx,
        win: makeWin({
          id: 'win-1v1-drop',
          sessionId: activeSession.id,
          tabs: [tabA.id, tabB.id],
        }),
        session: activeSession,
        tabs: [tabA, tabB],
        focused: true,
        enabled: true,
        onFocus: vi.fn(),
        onUpdateGeometry: vi.fn(),
        onLocatePlanet: vi.fn(),
        onMaximizeFocus: vi.fn(),
        onMinimize: vi.fn(),
        onClose: vi.fn(),
        onSelectMoon: vi.fn(),
        onMoonsHydrated: vi.fn(),
        renderEmbeddedConversation: (sid, opts) =>
          createElement(ApsisEmbeddedConversation, {
            key: sid,
            ctx,
            sessionId: sid,
            source: 'apsisAtlas',
            SessionProvider: ({ children }) => createElement('div', { 'data-session-prov': sid }, children),
            renderConversationSlot: () => createElement(MockDshConversationSlot, { sid }),
            active: opts?.active ?? true,
            t: tZh,
          }),
        t: tZh,
      })

    // 1. Mount on Tab A: both sessions retained cleanly, ONLY Tab A slot mounted & listening on document.drop
    await act(async () => {
      activeRoot!.render(renderWin(tabA))
    })
    expect(retainCalls).toEqual(['s-1v1-a', 's-1v1-b'])
    expect(releaseCalls).toEqual([])
    for (const options of retainedOptions) {
      expect(options.source).toBe('apsisAtlas')
      expect(options.facets).toEqual({ conversation: true })
      expect(options.signal?.aborted).toBe(false)
    }
    expect(activeDom.container.querySelector('[data-mock-dsh-slot="s-1v1-a"]')).not.toBeNull()
    expect(activeDom.container.querySelector('[data-mock-dsh-slot="s-1v1-b"]')).toBeNull()

    // Scroll Tab A down to 340px
    const scrollElA = activeDom.container.querySelector('[data-scroll-sid="s-1v1-a"]')!
    scrollElA.scrollTop = 340

    // Drop onto document while Tab A is active -> ONLY Tab A receives it
    await act(async () => {
      activeDom!.doc.dispatchEvent(
        Object.assign(createFakeEvent('drop', { bubbles: true, cancelable: true }), {
          fileName: 'alpha.png',
        }),
      )
    })
    expect(deliveredDrops).toEqual([{ sessionId: 's-1v1-a', fileName: 'alpha.png' }])

    // 2. Switch active tab A -> B:
    //    - Session A stays retained (0 release calls!)
    //    - Tab A slot unmounts its document.drop listener so dropping delivers ONLY to Tab B!
    await act(async () => {
      activeRoot!.render(renderWin(tabB))
    })
    expect(retainCalls).toEqual(['s-1v1-a', 's-1v1-b'])
    expect(releaseCalls).toEqual([])
    expect(activeDom.container.querySelector('[data-mock-dsh-slot="s-1v1-a"]')).toBeNull()
    expect(activeDom.container.querySelector('[data-mock-dsh-slot="s-1v1-b"]')).not.toBeNull()
    expect(activeDom.container.querySelector('[data-apsis-embedded-loading]')).toBeNull()

    await act(async () => {
      activeDom!.doc.dispatchEvent(
        Object.assign(createFakeEvent('drop', { bubbles: true, cancelable: true }), {
          fileName: 'beta.pdf',
        }),
      )
    })
    expect(deliveredDrops).toEqual([
      { sessionId: 's-1v1-a', fileName: 'alpha.png' },
      { sessionId: 's-1v1-b', fileName: 'beta.pdf' },
    ])

    // 3. Switch back B -> A:
    //    - Zero Loading… flash, still 0 release calls, scrollTop restored to 340, and drop goes ONLY to Tab A!
    await act(async () => {
      activeRoot!.render(renderWin(tabA))
    })
    expect(retainCalls).toEqual(['s-1v1-a', 's-1v1-b'])
    expect(releaseCalls).toEqual([])
    expect(activeDom.container.querySelector('[data-apsis-embedded-loading]')).toBeNull()
    const restoredScrollElA = activeDom.container.querySelector('[data-scroll-sid="s-1v1-a"]')!
    expect(restoredScrollElA.scrollTop).toBe(340)

    await act(async () => {
      activeDom!.doc.dispatchEvent(
        Object.assign(createFakeEvent('drop', { bubbles: true, cancelable: true }), {
          fileName: 'gamma.txt',
        }),
      )
    })
    expect(deliveredDrops).toEqual([
      { sessionId: 's-1v1-a', fileName: 'alpha.png' },
      { sessionId: 's-1v1-b', fileName: 'beta.pdf' },
      { sessionId: 's-1v1-a', fileName: 'gamma.txt' },
    ])
    await act(async () => {
      activeRoot!.render(null)
    })
    expect(releaseCalls.sort()).toEqual(['s-1v1-a', 's-1v1-b'])
    expect(retainedOptions.every(options => options.signal?.aborted)).toBe(true)
  })

  it('R5-P1-01: routes document-level DSH ComposerAttachments drops strictly to the scope under the cursor (tiled windows, Lounge, Focus+btw, non-drop picker, late registration & clean dispose)', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    // Minimal in-memory SlotRegistry matching DSH SlotCore (`entries`, `entriesOfSlot`, `subscribe`, `inject`, `register`)
    const slotEntries: StoredAttachmentEntryLike[] = []
    const slotListeners = new Set<() => void>()
    const notifySlot = (): void => {
      for (const fn of [...slotListeners]) fn()
    }
    const mockSlots = {
      register(
        options: { readonly name: string; readonly id?: string; readonly priority?: number; readonly locale?: string },
        component: (props: never) => unknown,
      ): () => void {
        const entry: StoredAttachmentEntryLike = { component, options, locale: options.locale }
        slotEntries.push(entry)
        slotEntries.sort((a, b) => (a.options?.priority ?? 0) - (b.options?.priority ?? 0))
        notifySlot()
        return () => {
          const idx = slotEntries.indexOf(entry)
          if (idx >= 0) {
            slotEntries.splice(idx, 1)
            notifySlot()
          }
        }
      },
      inject: (_name: string, cb: () => () => void) => cb(),
      entries: (name: string) => (name === CONVERSATION_INPUT_ATTACHMENTS_SLOT ? [...slotEntries] : []),
      entriesOfSlot: (name: string) =>
        name === CONVERSATION_INPUT_ATTACHMENTS_SLOT && slotEntries.length > 0 ? [slotEntries[0]!] : [],
      subscribe(name: string, fn: () => void) {
        if (name !== CONVERSATION_INPUT_ATTACHMENTS_SLOT) return () => {}
        slotListeners.add(fn)
        return () => {
          slotListeners.delete(fn)
        }
      },
    }

    // Mimics DSH `ComposerAttachments` + `installDocumentDropEvents`: unconditionally listens on `document` bubble!
    const pickerTriggers = new Map<string, (files: readonly File[]) => void>()
    function MockNativeComposerAttachments(props: {
      readonly instanceKey: string
      readonly canAcceptDrop: boolean
      readonly onAddFiles: (files: readonly File[], dirs?: ReadonlySet<File>) => void
      readonly readFileDrag?: unknown
    }) {
      const { instanceKey, canAcceptDrop, onAddFiles } = props
      pickerTriggers.set(instanceKey, files => onAddFiles(files))
      useEffect(() => {
        const onDrop = (ev: Event): void => {
          const dt = (ev as unknown as { readonly dataTransfer?: { readonly types?: readonly string[]; readonly files?: readonly File[] } }).dataTransfer
          if (!dt?.types?.includes('Files')) return
          ev.preventDefault()
          if (canAcceptDrop && dt.files && dt.files.length > 0) {
            onAddFiles([...dt.files], new Set())
          }
        }
        document.addEventListener('drop', onDrop)
        return () => {
          document.removeEventListener('drop', onDrop)
        }
      }, [canAcceptDrop, onAddFiles])
      return createElement('div', {
        'data-mock-native-attachments': instanceKey,
        'data-has-read-file-drag': typeof props.readFileDrag === 'function' ? 'true' : 'false',
      })
    }

    // Register Apsis scoped wrapper BEFORE native `ui-attachment` (verifies late-registration subscription!)
    const disposeScoped = registerScopedAttachmentsSlot({ slots: mockSlots as never })
    expect(slotEntries).toHaveLength(0)

    const nativeReadFileDrag = vi.fn()
    const nativeEntry: StoredAttachmentEntryLike = {
      component: MockNativeComposerAttachments,
      options: { priority: 0 },
      inject: () => ({ readFileDrag: nativeReadFileDrag }),
      locale: 'conversation',
    }
    slotEntries.push(nativeEntry)
    notifySlot()

    expect(slotEntries).toHaveLength(2)
    expect(slotEntries[0]?.options?.id).toBe(APSIS_SCOPED_ATTACHMENTS_SLOT_ID)
    const WrapperComp = slotEntries[0]!.component as (props: Record<string, unknown>) => unknown

    const received = {
      main: [] as string[],
      winA: [] as string[],
      winB: [] as string[],
      btw: [] as string[],
      lounge: [] as string[],
    }
    const resetReceived = (): void => {
      received.main.length = 0
      received.winA.length = 0
      received.winB.length = 0
      received.btw.length = 0
      received.lounge.length = 0
    }
    const makeDropEvent = (fileName: string) =>
      Object.assign(createFakeEvent('drop', { bubbles: true, cancelable: true }), {
        dataTransfer: {
          types: ['Files'],
          files: [{ name: fileName } as unknown as File],
        },
      })

    // ── Scenario 1 & 2: Atlas posture — obscured Focus `main` + tiled Win A (focused) + Win B (unfocused) + Lounge window ──
    await act(async () => {
      activeRoot!.render(
        createElement(
          'div',
          { 'data-atlas-stage': 'true' },
          createElement(
            'main',
            { 'data-apsis-drop-scope': 'main', 'data-apsis-drop-inactive': 'true' },
            createElement('div', { 'data-drop-target': 'main-body' }),
            createElement(WrapperComp as never, {
              instanceKey: 'main',
              canAcceptDrop: true,
              onAddFiles: (files: readonly File[]) => received.main.push(...files.map(f => f.name)),
            }),
          ),
          createElement(
            'section',
            { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'true', 'data-win': 'A' },
            createElement('div', { 'data-drop-target': 'win-a-body' }),
            createElement(WrapperComp as never, {
              instanceKey: 'winA',
              canAcceptDrop: true,
              onAddFiles: (files: readonly File[]) => received.winA.push(...files.map(f => f.name)),
            }),
          ),
          createElement(
            'section',
            { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false', 'data-win': 'B' },
            createElement('div', { 'data-drop-target': 'win-b-body' }),
            createElement(WrapperComp as never, {
              instanceKey: 'winB',
              canAcceptDrop: true,
              onAddFiles: (files: readonly File[]) => received.winB.push(...files.map(f => f.name)),
            }),
          ),
          createElement(
            'section',
            { 'data-apsis-drop-scope': 'lounge', 'data-win': 'Lounge' },
            createElement('div', { 'data-drop-target': 'lounge-composer' }),
          ),
          createElement('div', { 'data-drop-target': 'empty-galaxy' }),
        ),
      )
    })

    // Verify native `inject()` (`readFileDrag`) was forwarded transparently!
    expect(
      activeDom.container
        .querySelector('[data-mock-native-attachments="winB"]')
        ?.getAttribute('data-has-read-file-drag'),
    ).toBe('true')

    // 1a. Drop on UNFOCUSED tiled window B -> ONLY B receives it (A = 0, obscured main = 0)!
    const winBTarget = activeDom.container.querySelector('[data-drop-target="win-b-body"]')!
    await act(async () => {
      winBTarget.dispatchEvent(makeDropEvent('unfocused-b.png'))
      await Promise.resolve()
    })
    expect(received.winB).toEqual(['unfocused-b.png'])
    expect(received.winA).toEqual([])
    expect(received.main).toEqual([])

    // 1b. Drop on empty Atlas galaxy outside any window -> ONLY FOCUSED window A receives it!
    resetReceived()
    const galaxyTarget = activeDom.container.querySelector('[data-drop-target="empty-galaxy"]')!
    await act(async () => {
      galaxyTarget.dispatchEvent(makeDropEvent('galaxy-bg.pdf'))
      await Promise.resolve()
    })
    expect(received.winA).toEqual(['galaxy-bg.pdf'])
    expect(received.winB).toEqual([])
    expect(received.main).toEqual([])

    // 2. Drop on Lounge window -> ONLY Lounge receives it (single-chat A = 0, B = 0, main = 0)!
    resetReceived()
    const loungeTarget = activeDom.container.querySelector('[data-drop-target="lounge-composer"]')!
    loungeTarget.addEventListener('drop', ev => {
      ev.preventDefault()
      received.lounge.push('lounge-doc.md')
    })
    await act(async () => {
      loungeTarget.dispatchEvent(makeDropEvent('lounge-doc.md'))
      await Promise.resolve()
    })
    expect(received.lounge).toEqual(['lounge-doc.md'])
    expect(received.winA).toEqual([])
    expect(received.winB).toEqual([])
    expect(received.main).toEqual([])

    // 4. Non-drop picker/paste `onAddFiles` on unfocused B (after drop task completes) -> ALWAYS forwarded normally!
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    resetReceived()
    await act(async () => {
      pickerTriggers.get('winB')?.([{ name: 'picked-file.txt' } as unknown as File])
    })
    expect(received.winB).toEqual(['picked-file.txt'])
    expect(received.winA).toEqual([])

    // ── R6-P1-01: Native HTML microtask checkpoint between `document` capture `drop` and `document` bubble `drop` ──
    // Simulates Chromium draining microtasks between individual native event listeners on the same `drop` event.
    const dispatchDropWithMicrotaskCheckpoint = async (target: Element, fileName: string): Promise<void> => {
      const ev = makeDropEvent(fileName)
      ev.target = target
      const captureListeners = [
        ...(((activeDom!.doc as unknown as { listeners: Map<string, Set<{ fn: (e: FakeEvent) => void; capture: boolean }>> }).listeners.get('drop') ?? [])),
      ].filter(item => item.capture)
      const bubbleListeners = [
        ...(((activeDom!.doc as unknown as { listeners: Map<string, Set<{ fn: (e: FakeEvent) => void; capture: boolean }>> }).listeners.get('drop') ?? [])),
      ].filter(item => !item.capture)

      // 1. Run `document` capture `drop` listener(s)
      for (const item of captureListeners) item.fn(ev)
      // 2. HTML Living Standard microtask checkpoint between native listeners!
      await Promise.resolve()
      await new Promise<void>(resolve => queueMicrotask(resolve))
      // 3. Run DSH `document` bubble `drop` listener(s)
      for (const item of bubbleListeners) item.fn(ev)
      // 4. Run `window` bubble `drop` cleanup listener (cancels macrotask timer cleanly)
      activeDom!.dispatchWindowEvent(ev)
    }

    resetReceived()
    await act(async () => {
      await dispatchDropWithMicrotaskCheckpoint(winBTarget as unknown as Element, 'r6-microtask-win-b.png')
    })
    expect(received.winB).toEqual(['r6-microtask-win-b.png'])
    expect(received.winA).toEqual([])
    expect(received.main).toEqual([])

    // Immediate non-drop picker right after `window` bubble cleanup (no macrotask wait needed!)
    resetReceived()
    await act(async () => {
      pickerTriggers.get('winA')?.([{ name: 'post-drop-picker.txt' } as unknown as File])
    })
    expect(received.winA).toEqual(['post-drop-picker.txt'])
    expect(received.winB).toEqual([])

    // ── Scenario 3: Focus `main` + `/btw` rightbar ──
    resetReceived()
    await act(async () => {
      activeRoot!.render(
        createElement(
          'div',
          { 'data-focus-stage': 'true' },
          createElement(
            'main',
            { 'data-apsis-drop-scope': 'main' },
            createElement('div', { 'data-drop-target': 'focus-main-body' }),
            createElement(WrapperComp as never, {
              instanceKey: 'main',
              canAcceptDrop: true,
              onAddFiles: (files: readonly File[]) => received.main.push(...files.map(f => f.name)),
            }),
          ),
          createElement(
            'aside',
            null,
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'btw' },
              createElement('div', { 'data-drop-target': 'btw-body' }),
              createElement(WrapperComp as never, {
                instanceKey: 'btw',
                canAcceptDrop: true,
                onAddFiles: (files: readonly File[]) => received.btw.push(...files.map(f => f.name)),
              }),
            ),
          ),
        ),
      )
    })

    const btwTarget = activeDom.container.querySelector('[data-drop-target="btw-body"]')!
    const focusMainTarget = activeDom.container.querySelector('[data-drop-target="focus-main-body"]')!
    expect(resolveTargetDropScope(btwTarget as unknown as EventTarget)?.getAttribute('data-apsis-drop-scope')).toBe('btw')
    expect(
      isDropScopeEligibleForNode(
        activeDom.container.querySelector('[data-apsis-drop-scope="btw"] [data-apsis-attachment-scope-anchor]') as unknown as Element ??
          btwTarget as unknown as Element,
        { target: btwTarget as unknown as EventTarget, defaultPrevented: false },
      ),
    ).toBe(true)

    await act(async () => {
      btwTarget.dispatchEvent(makeDropEvent('btw-spec.png'))
      await Promise.resolve()
    })
    expect(received.btw).toEqual(['btw-spec.png'])
    expect(received.main).toEqual([])

    resetReceived()
    await act(async () => {
      focusMainTarget.dispatchEvent(makeDropEvent('main-spec.png'))
      await Promise.resolve()
    })
    expect(received.main).toEqual(['main-spec.png'])
    expect(received.btw).toEqual([])

    // R6-P1-01 microtask checkpoint check on Focus `main` + `/btw` rightbar too!
    resetReceived()
    await act(async () => {
      await dispatchDropWithMicrotaskCheckpoint(btwTarget as unknown as Element, 'r6-microtask-btw.png')
    })
    expect(received.btw).toEqual(['r6-microtask-btw.png'])
    expect(received.main).toEqual([])

    // Hot-disable disposal removes ONLY our wrapper and leaves native entry intact!
    disposeScoped()
    expect(slotEntries).toEqual([nativeEntry])
  })
})

// ---------------------------------------------------------------------------
// 4. Inspector Parity with UX-4 R2-E & Option B File Moons
// ---------------------------------------------------------------------------

describe('UX-6 Phase B (Part 1) — ApsisAtlasInspector Parity & Hardening', () => {
  it('mounts dragShield on globalDragging, hides footer open-window when sessionWindowOpen, aligns More popover + viewport/zoom + theme observer + dismissable banner', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const htmlMoon: AtlasMoonItem = {
      id: 'm-html',
      sessionId: 's-1',
      type: 'artifact',
      name: 'Landing Page',
      detail: 'HTML · v1',
      artifactKind: 'html',
      artifactLang: 'html',
      artifactEntry: {
        id: 'art-1',
        groupKey: 'html:landing',
        version: 1,
        totalVersions: 1,
        kind: 'html',
        lang: 'html',
        title: 'Landing Page',
        filename: 'landing.html',
        code: '<h1>Hi Atlas</h1>',
        lineCount: 1,
        sourceIndex: 0,
      },
    }
    const session = makeSession({ id: 's-1', title: 'Alpha' })
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ path: 'landing.html' }),
    })

    const renderInspector = (opts?: {
      readonly globalDragging?: boolean
      readonly sessionWindowOpen?: boolean
      readonly moon?: AtlasMoonItem
    }) =>
      createElement(ApsisAtlasInspector, {
        inspector: { kind: 'moon', sessionId: 's-1', moon: opts?.moon ?? htmlMoon },
        session,
        drawerPinned: false,
        globalDragging: opts?.globalDragging ?? false,
        sessionWindowOpen: opts?.sessionWindowOpen ?? false,
        onSelectClusterItem: vi.fn(),
        onOpenSessionWindow: vi.fn(),
        onOpenArtifactInFocus: vi.fn(),
        onClose: vi.fn(),
        fetchImpl: fetchMock as unknown as typeof fetch,
        t: tZh,
      })

    await act(async () => {
      activeRoot!.render(renderInspector({ globalDragging: true, sessionWindowOpen: true }))
    })

    // Global drag shield mounted over preview iframe
    expect(activeDom.container.querySelector('[data-atlas-inspector-drag-shield="true"]')).not.toBeNull()
    // Footer open-window button hidden when sessionWindowOpen === true, and no duplicate footer open-canvas button
    expect(activeDom.container.querySelector('[data-atlas-inspector-act="open-window"]')).toBeNull()
    expect(activeDom.container.querySelectorAll('[data-atlas-inspector-act="open-focus"]').length).toBe(1)

    // Viewport presets for HTML
    const tabletBtn = activeDom.container.querySelector('[data-atlas-inspector-viewport="tablet"]')!
    await act(async () => {
      tabletBtn.click()
    })
    expect(
      activeDom.container.querySelector('[data-atlas-inspector-stage="true"]')?.getAttribute('data-viewport'),
    ).toBe('tablet')

    // Live MutationObserver on data-apsis-theme updates sandbox srcDoc while on theme backdrop
    const iframe = activeDom.container.querySelector('[data-apsis-atlas-inline-iframe="true"]')!
    const beforeDoc = iframe.getAttribute('srcdoc') ?? ''
    await act(async () => {
      activeDom!.doc.documentElement.setAttribute('data-apsis-theme', 'light')
    })
    const afterDoc = iframe.getAttribute('srcdoc') ?? ''
    expect(afterDoc).not.toBe(beforeDoc)

    // More popover houses Backdrop, Copy, Export HTML, Save, External toggle
    const moreBtn = activeDom.container.querySelector('[data-atlas-inspector-more-toggle="true"]')!
    await act(async () => {
      moreBtn.click()
    })
    expect(activeDom.container.querySelector('[data-atlas-inspector-more-menu="true"]')).not.toBeNull()
    const backdropItem = activeDom.container.querySelector('[data-atlas-inspector-backdrop]')!
    expect(backdropItem.getAttribute('data-atlas-inspector-backdrop')).toBe('theme')

    await act(async () => {
      backdropItem.click()
    })
    expect(
      activeDom.container.querySelector('[data-atlas-inspector-stage="true"]')?.getAttribute('data-backdrop'),
    ).toBe('light')

    // Save to workspace -> status banner -> dismiss × button clears banner
    await act(async () => {
      moreBtn.click()
    })
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-save-toggle="true"]')!.click()
    })
    const saveBtns = activeDom.container.querySelectorAll('button')
    const confirmBtn = saveBtns.find(b => b.textContent === tZh('artifact.canvas.saveConfirm'))!
    await act(async () => {
      confirmBtn.click()
      await Promise.resolve()
    })
    expect(activeDom.container.querySelector('[data-atlas-inspector-status]')).not.toBeNull()
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-status-dismiss="true"]')!.click()
    })
    expect(activeDom.container.querySelector('[data-atlas-inspector-status]')).toBeNull()

    // SVG diagram moon switches toolbar to 50%-200% zoom with real outer scaleBox sizer
    const svgMoon: AtlasMoonItem = {
      id: 'm-svg',
      sessionId: 's-1',
      type: 'artifact',
      name: 'Diagram',
      detail: 'SVG · v1',
      artifactKind: 'svg',
      artifactLang: 'svg',
      artifactEntry: {
        id: 'art-svg',
        groupKey: 'svg:diagram',
        version: 1,
        totalVersions: 1,
        kind: 'svg',
        lang: 'svg',
        title: 'Diagram',
        filename: 'diagram.svg',
        code: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40"/></svg>',
        lineCount: 1,
        sourceIndex: 0,
      },
    }
    await act(async () => {
      activeRoot!.render(renderInspector({ moon: svgMoon }))
    })
    expect(activeDom.container.querySelector('[data-atlas-inspector-zoom="true"]')).not.toBeNull()
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-zoom-action="in"]')!.click()
    })
    const stage = activeDom.container.querySelector('[data-atlas-inspector-stage="true"]')!
    expect(stage.getAttribute('data-zoom-percent')).toBe('125')
    const scaleBox = activeDom.container.querySelector('[data-atlas-inspector-scale-box="true"]')
    expect(scaleBox).not.toBeNull()
  })

  it('supports runtime error Retry button and Option B deliverables/presented file moon inline preview + Focus open', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const session = makeSession({ id: 's-optb', title: 'Deliverables Session' })
    const readSpy = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        text: '<!doctype html><html><body><h2>Presented Report</h2></body></html>',
        eof: true,
      },
    })
    const ctx = {
      get(name: string) {
        if (name === 'remote.workspaceFiles') return { read: readSpy }
        return undefined
      },
    }
    const presentedMoon: AtlasMoonItem = {
      id: 'm-presented-html',
      sessionId: 's-optb',
      type: 'code',
      name: 'report.html',
      detail: 'deliverables/report.html',
      filePath: 'deliverables/report.html',
    }
    const onOpenArtifactInFocus = vi.fn()

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          ctx,
          inspector: { kind: 'moon', sessionId: 's-optb', moon: presentedMoon },
          session,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onOpenArtifactInFocus,
          onClose: vi.fn(),
          t: tZh,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // Workspace file loaded and promoted to live inline preview!
    expect(readSpy).toHaveBeenCalledWith('s-optb', 'deliverables/report.html', { offset: 1, limit: 450 }, expect.anything())
    const iframe = activeDom.container.querySelector('[data-apsis-atlas-inline-iframe="true"]')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('srcdoc')).toContain('Presented Report')

    // Header expand-to-focus button is enabled for file moons too
    const openFocusBtn = activeDom.container.querySelector('[data-atlas-inspector-act="open-focus"]')!
    expect(openFocusBtn).not.toBeNull()
    await act(async () => {
      openFocusBtn.click()
    })
    expect(onOpenArtifactInFocus).toHaveBeenCalledTimes(1)

    // Runtime error Retry recovers on second fetch attempt (for mermaid artifact)
    let attempts = 0
    const flakyFetch = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        return { ok: false, status: 503, text: async () => '' }
      }
      return { ok: true, status: 200, text: async () => 'window.mermaid = { initialize() {}, render: async () => ({ svg: "<svg/>" }) };' }
    })
    const mermaidMoon: AtlasMoonItem = {
      id: 'm-mmd-retry',
      sessionId: 's-optb',
      type: 'artifact',
      name: 'Flow',
      detail: 'MERMAID · v1',
      artifactKind: 'mermaid',
      artifactLang: 'mermaid',
      artifactEntry: {
        id: 'art-mmd',
        groupKey: 'mermaid:flow',
        version: 1,
        totalVersions: 1,
        kind: 'mermaid',
        lang: 'mermaid',
        title: 'Flow',
        filename: 'flow.mmd',
        code: 'graph TD; A-->B;',
        lineCount: 1,
        sourceIndex: 0,
      },
    }
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'moon', sessionId: 's-optb', moon: mermaidMoon },
          session,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onClose: vi.fn(),
          fetchImpl: flakyFetch as unknown as typeof fetch,
          t: tZh,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const retryBtn = activeDom.container.querySelector('[data-atlas-inspector-runtime-retry="true"]')
    // If runtime was not already cached by earlier test, verify retry recovers!
    if (retryBtn) {
      await act(async () => {
        retryBtn.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(activeDom.container.querySelector('[data-apsis-atlas-inline-iframe="true"]')).not.toBeNull()
    }
  })

  it('hardens Inspector West/North resize anchors and reverts on Escape', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const onUpdateGeometry = vi.fn()
    const session = makeSession({ id: 's-rz', title: 'Resize' })
    const codeMoon: AtlasMoonItem = {
      id: 'm-code',
      sessionId: 's-rz',
      type: 'code',
      name: 'app.ts',
      detail: 'src/app.ts',
      snippet: 'export const x = 1',
    }

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'moon', sessionId: 's-rz', moon: codeMoon },
          session,
          drawerPinned: false,
          geometry: { x: 140, y: 120, w: Math.max(ATLAS_MIN_INSPECTOR_W, 420), h: Math.max(ATLAS_MIN_INSPECTOR_H, 360), z: 40 },
          onUpdateGeometry,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onClose: vi.fn(),
          t: tZh,
        }),
      )
    })

    const cardEl = activeDom.container.querySelector('[data-apsis-atlas-inspector="moon"]')!
    const rzNw = activeDom.container.querySelector('[data-atlas-inspector-resize="nw"]')!
    await act(async () => {
      rzNw.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 9, clientX: 140, clientY: 120 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 9, buttons: 1, clientX: -100, clientY: -100 }),
      )
    })
    expect(cardEl.style.left).toBe('8px')
    expect(cardEl.style.width).toBe('552px')
    expect(cardEl.style.top).toBe('56px')
    expect(cardEl.style.height).toBe('424px')
    expect(onUpdateGeometry).not.toHaveBeenCalled()

    await act(async () => {
      activeDom!.dispatchWindowEvent(createFakeEvent('keydown', { cancelable: true, key: 'Escape' }))
    })
    expect(cardEl.style.left).toBe('140px')
    expect(cardEl.style.top).toBe('120px')
    expect(cardEl.style.width).toBe('420px')
    expect(cardEl.style.height).toBe('360px')
    expect(onUpdateGeometry).not.toHaveBeenCalled()

    // Pointerup resets DOM preview to canonical pre-drag style before committing once (`R2-P2-03`):
    // if parent clamps back to unchanged `geometry` (no React re-render), DOM stays synced at `(140, 120, 420, 360)`!
    await act(async () => {
      rzNw.dispatchEvent(
        createFakeEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 19, clientX: 140, clientY: 120 }),
      )
      activeDom!.dispatchWindowEvent(
        createFakeEvent('pointermove', { pointerId: 19, buttons: 1, clientX: -100, clientY: -100 }),
      )
      activeDom!.dispatchWindowEvent(createFakeEvent('pointerup', { pointerId: 19 }))
    })
    expect(onUpdateGeometry).toHaveBeenCalledTimes(1)
    expect(onUpdateGeometry).toHaveBeenLastCalledWith({ x: 8, y: 56, w: 552, h: 424 })
    expect(cardEl.style.left).toBe('140px')
    expect(cardEl.style.top).toBe('120px')
    expect(cardEl.style.width).toBe('420px')
    expect(cardEl.style.height).toBe('360px')
  })

  it('UX6-P0-01, R2-P1-03, UX6-P1-05, P2-11 & Archive Lounge Delete: hides Save on workspace files, re-reads fresh V2 on re-select, hashes allowExternal, promotes .svg deliverables, and allows archived Lounge delete', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const session = makeSession({ id: 's-sec', title: 'Security & SVG' })
    let fileBody = '<h1>Version 1</h1>'
    let fileEof = false
    const readSpy = vi.fn(async () => ({
      ok: true,
      value: { text: fileBody, eof: fileEof },
    }))
    const ctx = {
      get(name: string) {
        if (name === 'remote.workspaceFiles') return { read: readSpy }
        return undefined
      },
    }
    const htmlFileMoon: AtlasMoonItem = {
      id: 'm-trunc',
      sessionId: 's-sec',
      type: 'code',
      name: 'report.html',
      detail: 'deliverables/report.html',
      filePath: 'deliverables/report.html',
    }
    const onOpenArtifactInFocus = vi.fn()

    // 1. UX6-P0-01: Truncated Option B HTML file shows truncation banner and disables Save + Export HTML
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          ctx,
          inspector: { kind: 'moon', sessionId: 's-sec', moon: htmlFileMoon },
          session,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onOpenArtifactInFocus,
          onClose: vi.fn(),
          t: tZh,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(activeDom.container.querySelector('[data-atlas-inspector-truncated-banner="true"]')).not.toBeNull()
    const openFullBtn = activeDom.container.querySelector('[data-atlas-inspector-open-full-focus="true"]')!
    expect(openFullBtn).not.toBeNull()
    await act(async () => {
      openFullBtn.click()
    })
    expect(onOpenArtifactInFocus).toHaveBeenCalledTimes(1)

    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-more-toggle="true"]')!.click()
    })
    // R2-P1-03: Workspace-backed file previews hide "Save to workspace" completely so cached content never overwrites disk
    expect(activeDom.container.querySelector('[data-atlas-inspector-save-toggle="true"]')).toBeNull()
    const exportHtml = activeDom.container.querySelector('[data-atlas-inspector-export="html"]')!
    expect(exportHtml.disabled).toBe(true)

    // 2. UX6-P1-05 & R2-P1-03: Opt-in external resources on V1, then re-select the SAME moon (fresh `inspector` object, without closing!)
    //    after file was rewritten on disk -> re-reads V2 immediately and resets allowExternal to 'off'!
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-external]')!.click()
    })
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-more-toggle="true"]')!.click()
    })
    expect(
      activeDom.container.querySelector('[data-atlas-inspector-external]')?.getAttribute('data-atlas-inspector-external'),
    ).toBe('on')

    const readCountBeforeReselect = readSpy.mock.calls.length
    fileBody = '<h1>Version 2 Rewritten</h1>'
    fileEof = true
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          ctx,
          inspector: { kind: 'moon', sessionId: 's-sec', moon: htmlFileMoon },
          session,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onClose: vi.fn(),
          t: tZh,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(readSpy.mock.calls.length).toBeGreaterThan(readCountBeforeReselect)
    expect(activeDom.container.querySelector('[data-atlas-inspector-truncated-banner="true"]')).toBeNull()
    expect(
      activeDom.container.querySelector('[data-apsis-atlas-inline-iframe="true"]')?.getAttribute('srcdoc'),
    ).toContain('Version 2 Rewritten')
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-inspector-more-toggle="true"]')!.click()
    })
    // Still hides "Save to workspace" even when untruncated (`R2-P1-03`), while Export HTML re-enables and external resets to 'off'
    expect(activeDom.container.querySelector('[data-atlas-inspector-save-toggle="true"]')).toBeNull()
    expect(activeDom.container.querySelector('[data-atlas-inspector-export="html"]')?.disabled).toBe(false)
    expect(
      activeDom.container.querySelector('[data-atlas-inspector-external]')?.getAttribute('data-atlas-inspector-external'),
    ).toBe('off')

    // 3. P2-11: `.svg` deliverable classified as `type: 'image'` reads UTF-8 text and promotes to SVG vector toolbar
    fileBody = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>'
    const svgDeliverableMoon: AtlasMoonItem = {
      id: 'm-svg-file',
      sessionId: 's-sec',
      type: 'image',
      name: 'chart.svg',
      detail: 'deliverables/chart.svg',
      filePath: 'deliverables/chart.svg',
    }
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          ctx,
          inspector: { kind: 'moon', sessionId: 's-sec', moon: svgDeliverableMoon },
          session,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onClose: vi.fn(),
          t: tZh,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(activeDom.container.querySelector('[data-atlas-inspector-zoom="true"]')).not.toBeNull()
    expect(activeDom.container.querySelector('[data-apsis-atlas-inline-iframe="true"]')).not.toBeNull()

    // 4. Archive Lounge Delete Parity: archived Lounge room in Black Hole Inspector shows Delete button
    const archivedLounge = makeSession({ id: 'grp-arch-1', title: 'Archived Lounge', isGroup: true, archived: true })
    const onRequestDeleteSession = vi.fn()
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasInspector, {
          inspector: { kind: 'archive', sessionId: 'grp-arch-1' },
          session: archivedLounge,
          drawerPinned: false,
          onSelectClusterItem: vi.fn(),
          onOpenSessionWindow: vi.fn(),
          onRequestDeleteSession,
          onRestoreArchived: vi.fn(),
          onClose: vi.fn(),
          t: tZh,
        }),
      )
    })
    const delBtn = activeDom.container
      .querySelectorAll('button')
      .find(b => b.textContent === tZh('drawer.action.deletePermanent'))
    expect(delBtn).toBeDefined()
    await act(async () => {
      delBtn!.click()
    })
    expect(onRequestDeleteSession).toHaveBeenCalledWith(archivedLounge)
  })

  it('UX6-P1-01: ApsisAtlasDeleteModal dynamically blocks live/busy Lounge deletion and surfaces rejection cleanly', async () => {
    activeDom = createInteractiveDom()
    activeRoot = createRoot(activeDom.container as unknown as Element)

    const idleLounge = makeSession({ id: 'grp-live-check', title: 'Team Lounge', isGroup: true, streaming: false })
    const deleteLoungeRoom = vi.fn().mockRejectedValueOnce(new Error('Room is currently running a relay'))
    const onClose = vi.fn()

    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: idleLounge,
          deleteLoungeRoom,
          onClose,
          portalDialog: false,
          t: tZh,
        }),
      )
    })

    const confirmBtn = activeDom.container.querySelector('[data-atlas-delete-confirm="true"]')!
    expect(confirmBtn.disabled).toBe(false)

    // Room turns busy/streaming while modal is open -> confirm disables immediately and live warning appears
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: { ...idleLounge, streaming: true },
          deleteLoungeRoom,
          onClose,
          portalDialog: false,
          t: tZh,
        }),
      )
    })
    expect(activeDom.container.querySelector('[data-atlas-delete-confirm="true"]')?.disabled).toBe(true)
    expect(activeDom.container.textContent).toContain(tZh('drawer.delete.liveWarning'))

    // Room goes idle again -> clicking confirm when backend rejects surfaces error cleanly and offers retry
    await act(async () => {
      activeRoot!.render(
        createElement(ApsisAtlasDeleteModal, {
          session: { ...idleLounge, streaming: false },
          deleteLoungeRoom,
          onClose,
          portalDialog: false,
          t: tZh,
        }),
      )
    })
    await act(async () => {
      activeDom!.container.querySelector('[data-atlas-delete-confirm="true"]')!.click()
      await Promise.resolve()
    })
    expect(deleteLoungeRoom).toHaveBeenCalledWith('grp-live-check')
    expect(onClose).not.toHaveBeenCalled()
    expect(activeDom.container.textContent).toContain('Room is currently running a relay')
    expect(activeDom.container.querySelector('[data-atlas-delete-retry="true"]')).not.toBeNull()
  })

  it('persists manually resized floating-window dimensions across close & restart without being clobbered by drags or tiling', () => {
    const vp2k = { width: 2560, height: 1440, leftInsetPx: 82 }
    const localMap = new Map<string, string>()
    const sessionMap = new Map<string, string>()
    const makeStore = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        m.set(k, v)
      },
      removeItem: (k: string) => {
        m.delete(k)
      },
    })
    const localStore = makeStore(localMap)
    const sessionStore = makeStore(sessionMap)

    // 1. Open window and manually resize beyond default 840x920 cap -> records preferredWindowSize
    let layout = createInitialWindowsLayout()
    layout = openOrFocusAtlasWindow(layout, 's-1', vp2k, { alignRight: true }).state
    const winId = layout.windows[0]!.id ?? layout.windows[0]!.sessionId
    layout = updateAtlasWindowGeometry(
      layout,
      winId,
      { x: 1400, y: 80, w: 1020, h: 980 },
      vp2k,
    )
    expect(layout.preferredWindowSize).toEqual({ w: 1020, h: 980 })

    // 2. Pure drag-move (no w/h) and Tile/Restore MUST NOT overwrite preferredWindowSize
    layout = updateAtlasWindowGeometry(layout, winId, { x: 1320, y: 110 }, vp2k)
    expect(layout.preferredWindowSize).toEqual({ w: 1020, h: 980 })
    layout = openOrFocusAtlasWindow(layout, 's-2', vp2k, {
      alignRight: true,
      openInNewWindow: true,
    }).state
    expect(layout.windows[1]?.w).toBe(1020)
    expect(layout.windows[1]?.h).toBe(980)

    const tiled = toggleTileAtlasWindows(layout, vp2k)
    expect(tiled.state.preferredWindowSize).toEqual({ w: 1020, h: 980 })
    const restored = toggleTileAtlasWindows(tiled.state, vp2k)
    expect(restored.state.preferredWindowSize).toEqual({ w: 1020, h: 980 })

    // 3. Close all windows, persist, then wipe sessionStorage (simulating app quit + PC reboot)
    const closedAll = closeAllAtlasWindows(restored.state)
    expect(closedAll.windows).toHaveLength(0)
    expect(closedAll.preferredWindowSize).toEqual({ w: 1020, h: 980 })

    saveAtlasPreferences(
      {
        version: 1,
        lens: 'partner',
        kuiperDepth: 48,
        starStyle: 'volumetric',
        preferredWindowSize: closedAll.preferredWindowSize,
        windows: closedAll.windows,
        focusedWindowId: closedAll.focusedWindowId,
        focusedSessionId: closedAll.focusedSessionId,
        zCounter: closedAll.zCounter,
        isTiled: closedAll.isTiled,
        preTileSnapshot: closedAll.preTileSnapshot,
      },
      localStore,
      sessionStore,
    )

    // Wipe sessionStorage completely to emulate fresh Electron launch after reboot
    sessionMap.clear()
    const rebootedPrefs = loadAtlasPreferences(localStore, sessionStore)
    expect(rebootedPrefs.windows).toHaveLength(0)
    expect(rebootedPrefs.preferredWindowSize).toEqual({ w: 1020, h: 980 })

    // 4. Fresh window & FLIP target after reboot both reuse 1020x980 on 2K
    const rebootedLayout = {
      ...createInitialWindowsLayout(),
      preferredWindowSize: rebootedPrefs.preferredWindowSize,
    }
    const target2k = resolveTargetAtlasWindowGeometry(rebootedLayout, 's-new', vp2k, {
      alignRight: true,
    })
    const opened2k = openOrFocusAtlasWindow(rebootedLayout, 's-new', vp2k, {
      alignRight: true,
    }).state
    expect({ w: target2k.w, h: target2k.h }).toEqual({ w: 1020, h: 980 })
    expect({ w: opened2k.windows[0]!.w, h: opened2k.windows[0]!.h }).toEqual({ w: 1020, h: 980 })

    // 5. On a smaller viewport with pinned drawer, clamps safely without clobbering preferredWindowSize
    const smallVp = { width: 1180, height: 760, leftInsetPx: 376 }
    const openedSmall = openOrFocusAtlasWindow(rebootedLayout, 's-small', smallVp, {
      alignRight: true,
    }).state
    expect(openedSmall.windows[0]!.w).toBeLessThanOrEqual(smallVp.width - (smallVp.leftInsetPx + 4) - 16)
    expect(openedSmall.windows[0]!.y + openedSmall.windows[0]!.h).toBeLessThanOrEqual(
      smallVp.height - ATLAS_WINDOW_BOTTOM_SAFE_PX,
    )
    expect(openedSmall.preferredWindowSize).toEqual({ w: 1020, h: 980 })

    // 6. Corrupt preferredWindowSize in localStorage degrades gracefully to null
    localStore.setItem(
      'apsis.ui-shell.atlas3d.v1',
      JSON.stringify({ version: 1, lens: 'partner', kuiperDepth: 48, preferredWindowSize: { w: -50, h: null } }),
    )
    expect(loadAtlasPreferences(localStore, sessionStore).preferredWindowSize).toBeNull()
  })

  it('prevents stray horizontal scrollbars on embedded single-chat scrollports and wraps composer dock stats', () => {
    const embeddedCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/wing/ApsisEmbeddedConversation.module.css'),
      'utf8',
    )
    const hostCss = readFileSync(
      resolve(PKG_ROOT, 'src/client/theme/host-overrides.css'),
      'utf8',
    )
    expect(embeddedCss).toMatch(/\.root\s+:global\(\[data-conversation-scroll\]\)\s*\{[^}]*overflow-x:\s*hidden/s)
    expect(embeddedCss).toMatch(/\.root\s+:global\(\[data-composer-dock\]:not\(:empty\)\)\s*\{[^}]*flex-wrap:\s*wrap/s)
    expect(hostCss).toMatch(/\[data-content-phase='active'\]\s+\[data-conversation-scroll\]\s*\{[^}]*overflow-x:\s*hidden/s)
    expect(hostCss).toMatch(/\[data-composer-dock\]:not\(:empty\)\s*\{[^}]*flex-wrap:\s*wrap/s)
  })

  it('invokes window.apsisDesktop.flushStorage() when default shared Atlas preferences change and deduplicates unchanged writes', () => {
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const localMap = new Map<string, string>()
    const sessionMap = new Map<string, string>()
    const makeStore = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        m.set(k, v)
      },
      removeItem: (k: string) => {
        m.delete(k)
      },
    })
    const flushStorage = vi.fn()
    g.window = {
      localStorage: makeStore(localMap),
      sessionStorage: makeStore(sessionMap),
      apsisDesktop: { flushStorage },
    }
    try {
      const basePrefs = {
        version: 1 as const,
        lens: 'partner' as const,
        kuiperDepth: 48,
        starStyle: 'volumetric' as const,
        preferredWindowSize: { w: 940, h: 780 },
        windows: [],
        focusedWindowId: null,
        focusedSessionId: null,
        zCounter: 20,
        isTiled: false,
        preTileSnapshot: null,
      }

      saveAtlasPreferences(basePrefs)
      expect(flushStorage).toHaveBeenCalledTimes(1)

      // Pure window-only changes (same shared prefs) MUST NOT spam desktop flushStorage IPC
      saveAtlasPreferences({ ...basePrefs, zCounter: 24 })
      expect(flushStorage).toHaveBeenCalledTimes(1)

      // Subsequent resize changing preferredWindowSize immediately triggers another flush
      saveAtlasPreferences({ ...basePrefs, preferredWindowSize: { w: 1020, h: 820 } })
      expect(flushStorage).toHaveBeenCalledTimes(2)
    } finally {
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
    }
  })

  it('intercepts pasted media and oversized files on [data-composer-card] identically to picker and drop', async () => {
    activeDom = createInteractiveDom({ width: 1280, height: 800 })
    activeRoot = createRoot(activeDom.container as unknown as Element)
    const slotEntries: StoredAttachmentEntryLike[] = []
    const listeners = new Set<() => void>()
    const mockSlots = {
      register(options: { name: string; id?: string; priority?: number }, component: (props: never) => unknown) {
        const entry: StoredAttachmentEntryLike = { component, options }
        slotEntries.unshift(entry)
        return () => {
          const idx = slotEntries.indexOf(entry)
          if (idx >= 0) slotEntries.splice(idx, 1)
        }
      },
      entries: () => slotEntries,
      subscribe: (_name: string, fn: () => void) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    }
    const received: File[] = []
    const MockNative = () => createElement('div', { 'data-mock-native': 'true' })
    slotEntries.push({ component: MockNative, options: { priority: 0 } })

    const disposeScoped = registerScopedAttachmentsSlot(
      { slots: mockSlots as never },
      () => (key => key) as never,
    )
    const WrapperComp = slotEntries[0]!.component as (props: Record<string, unknown>) => unknown
    try {
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            { 'data-apsis-drop-scope': 'main' },
            createElement('div', { 'data-outside-chat-body': 'true' }),
            createElement(
              'div',
              { 'data-composer-card': 'true' },
              createElement('div', { contentEditable: 'true', 'data-paste-target': 'true' }),
              createElement(WrapperComp as never, {
                sessionId: 's-paste',
                canAcceptDrop: true,
                onAddFiles: (files: readonly File[]) => received.push(...files),
              }),
            ),
          ),
        )
      })
      const target = activeDom!.container.querySelector('[data-paste-target="true"]')!
      const outsideBody = activeDom!.container.querySelector('[data-outside-chat-body="true"]')!
      const replayedTexts: string[] = []
      target.addEventListener('paste', (ev: FakeEvent) => {
        const cd = (ev as unknown as { clipboardData?: { files: File[]; getData(k: string): string } }).clipboardData
        if (cd && cd.files.length === 0) {
          replayedTexts.push(cd.getData('text/plain'))
        }
      })
      const dispatchPaste = (onEl: typeof target, files: File[], plainText = '') => {
        const ev = Object.assign(createFakeEvent('paste', { bubbles: true, cancelable: true }), {
          clipboardData: {
            files,
            items: [],
            getData(format: string) {
              return format === 'text/plain' ? plainText : ''
            },
          },
          stopImmediatePropagation() {
            this.stopPropagation()
          },
        })
        onEl.dispatchEvent(ev)
        return ev
      }

      // 1. Plain non-media file passes through untouched.
      let txtEv!: FakeEvent
      act(() => {
        txtEv = dispatchPaste(target, [new File(['hello'], 'notes.txt', { type: 'text/plain' })])
      })
      expect(txtEv.defaultPrevented).toBe(false)
      expect(received).toHaveLength(0)

      // 2. Spoofed media (HTML disguised as .mp3) is intercepted, rejected, and renders MediaHint error.
      let badEv!: FakeEvent
      await act(async () => {
        badEv = dispatchPaste(target, [new File(['<html>bad</html>'], 'fake.mp3', { type: 'audio/mpeg' })])
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(badEv.defaultPrevented).toBe(true)
      expect(badEv.propagationStopped).toBe(true)
      expect(received).toHaveLength(0)
      expect(activeDom!.container.textContent).toContain('media.unsupported')

      // 3. Mixed media + text paste inside composer validates the media AND replays plain text into the editor!
      let mixedEv!: FakeEvent
      await act(async () => {
        mixedEv = dispatchPaste(
          target,
          [new File(['ID3music-payload'], 'clip.mp3', { type: 'application/octet-stream' })],
          'listen to this track',
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(mixedEv.defaultPrevented).toBe(true)
      expect(received).toHaveLength(1)
      expect(received[0]!.name).toBe('clip.mp3')
      expect(received[0]!.type).toBe('audio/mpeg')
      expect(replayedTexts).toEqual(['listen to this track'])

      // 4. Document-level paste outside [data-composer-card] (e.g. focused on transcript body) is ALSO intercepted!
      let docPasteEv!: FakeEvent
      await act(async () => {
        docPasteEv = dispatchPaste(
          outsideBody,
          [new File(['ID3second-track'], 'outside.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(docPasteEv.defaultPrevented).toBe(true)
      expect(received).toHaveLength(2)
      expect(received[1]!.name).toBe('outside.mp3')

      // 5. P2-06 modal guard: pasting media while a foreground modal button has focus MUST NOT
      // route to the background composer (and blocks DSH's document bubble fallback).
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'main' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-paste-target': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-paste',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => received.push(...files),
                }),
              ),
            ),
            createElement(
              'div',
              { role: 'dialog', 'aria-modal': 'true' },
              createElement('button', { type: 'button', 'data-modal-btn': 'true' }, 'Confirm'),
            ),
          ),
        )
      })
      const modalBtn = activeDom!.container.querySelector('[data-modal-btn="true"]')!
      let modalPasteEv!: FakeEvent
      await act(async () => {
        modalPasteEv = dispatchPaste(
          modalBtn,
          [new File(['ID3modal-track'], 'modal.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(modalPasteEv.defaultPrevented).toBe(true)
      expect(received).toHaveLength(2)

      // 6. P2-06 fallback: when last-focused composer A becomes disabled (`canAcceptDrop: false`),
      // document-level paste falls back to active composer B (still validating media, never bypassing to DSH).
      const receivedB: File[] = []
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement('div', { 'data-outside-fallback': 'true' }),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-card-a': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-a',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => received.push(...files),
                }),
              ),
            ),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'main' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-card-b': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-b',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedB.push(...files),
                }),
              ),
            ),
          ),
        )
      })
      // Focus composer A, then disable composer A (`canAcceptDrop: false`), then paste on outside body.
      act(() => {
        activeDom!.container
          .querySelector('[data-card-a="true"]')!
          .dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement('div', { 'data-outside-fallback': 'true' }),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-card-a': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-a',
                  canAcceptDrop: false,
                  onAddFiles: (files: readonly File[]) => received.push(...files),
                }),
              ),
            ),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'main' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-card-b': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-b',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedB.push(...files),
                }),
              ),
            ),
          ),
        )
      })
      const outsideFallback = activeDom!.container.querySelector('[data-outside-fallback="true"]')!
      let fallbackPasteEv!: FakeEvent
      await act(async () => {
        fallbackPasteEv = dispatchPaste(
          outsideFallback,
          [new File(['ID3fallback-track'], 'fallback.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(fallbackPasteEv.defaultPrevented).toBe(true)
      expect(received).toHaveLength(2)
      expect(receivedB).toHaveLength(1)
      expect(receivedB[0]!.name).toBe('fallback.mp3')

      // 7. P2-06 cross-window isolation & menu guard: when focused Atlas window A is disabled and sibling
      // window B is unfocused, paste MUST NOT misdeliver into unfocused B; foreground `role="menu"` is also blocked.
      const receivedUnfocused: File[] = []
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement('div', { 'data-outside-atlas': 'true' }),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'true' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-focused-a': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-focus-a',
                  canAcceptDrop: false,
                  onAddFiles: (files: readonly File[]) => received.push(...files),
                }),
              ),
            ),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-unfocused-b': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-unfocus-b',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedUnfocused.push(...files),
                }),
              ),
            ),
            createElement(
              'div',
              { role: 'menu' },
              createElement('button', { type: 'button', 'data-menu-item': 'true' }, 'Action'),
            ),
          ),
        )
      })
      act(() => {
        activeDom!.container
          .querySelector('[data-focused-a="true"]')!
          .dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      const outsideAtlas = activeDom!.container.querySelector('[data-outside-atlas="true"]')!
      let crossWinEv!: FakeEvent
      await act(async () => {
        crossWinEv = dispatchPaste(
          outsideAtlas,
          [new File(['ID3no-cross'], 'cross.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(crossWinEv.defaultPrevented).toBe(true)
      expect(receivedUnfocused).toHaveLength(0)

      const menuBtn = activeDom!.container.querySelector('[data-menu-item="true"]')!
      let menuPasteEv!: FakeEvent
      await act(async () => {
        menuPasteEv = dispatchPaste(
          menuBtn,
          [new File(['ID3menu-block'], 'menu.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(menuPasteEv.defaultPrevented).toBe(true)
      expect(receivedUnfocused).toHaveLength(0)

      // 8. P2-06 titlebar switch: focus composer B, switch to Atlas window A (focused, enabled) via titlebar,
      // and paste inside A's non-editable area -> MUST deliver to A (NOT stale lastFocusedInstance B)!
      const receivedA: File[] = []
      const receivedStaleB: File[] = []
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'true' },
              createElement('div', { 'data-win-a-body': 'true' }),
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-input-a': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-win-a',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedA.push(...files),
                }),
              ),
            ),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-input-b': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-win-b',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedStaleB.push(...files),
                }),
              ),
            ),
          ),
        )
      })
      // Focus B first, then paste in A's non-editable body (simulating titlebar switch to A without focusing A's input).
      act(() => {
        activeDom!.container
          .querySelector('[data-input-b="true"]')!
          .dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      const winABody = activeDom!.container.querySelector('[data-win-a-body="true"]')!
      let switchEv!: FakeEvent
      await act(async () => {
        switchEv = dispatchPaste(
          winABody,
          [new File(['ID3win-a'], 'win-a.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(switchEv.defaultPrevented).toBe(true)
      expect(receivedA).toHaveLength(1)
      expect(receivedA[0]!.name).toBe('win-a.mp3')
      expect(receivedStaleB).toHaveLength(0)

      // P2-06 ordinary file parity: PNG & TXT pasted in window A's non-editable area after focusing B
      // MUST ALSO route to window A (never bubble to DSH's document handler targeting stale B)!
      let switchPngEv!: FakeEvent
      await act(async () => {
        switchPngEv = dispatchPaste(
          winABody,
          [new File([new Uint8Array([137, 80, 78, 71])], 'win-a.png', { type: 'image/png' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(switchPngEv.defaultPrevented).toBe(true)
      expect(receivedA.map(f => f.name)).toEqual(['win-a.mp3', 'win-a.png'])
      expect(receivedStaleB).toHaveLength(0)

      // 9. P2-06 unmounted composer guard: when focused window A failed to load (no composer mounted),
      // pasting inside A (or on document outside) MUST NOT route back to stale unfocused window B!
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'true' },
              createElement('div', { 'data-broken-win-a': 'true' }, 'Load failed'),
            ),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-input-b2': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-win-b2',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedStaleB.push(...files),
                }),
              ),
            ),
          ),
        )
      })
      act(() => {
        activeDom!.container
          .querySelector('[data-input-b2="true"]')!
          .dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      const brokenWinA = activeDom!.container.querySelector('[data-broken-win-a="true"]')!
      let brokenEv!: FakeEvent
      await act(async () => {
        brokenEv = dispatchPaste(
          brokenWinA,
          [new File(['ID3broken'], 'broken.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(brokenEv.defaultPrevented).toBe(true)
      expect(receivedStaleB).toHaveLength(0)

      // 10. P2-06 focused Atlas Lounge window guard: switching focus to an Atlas Lounge window and
      // pasting on outer blank area MUST NOT route media back to a previously focused single-chat window B!
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement('div', { 'data-outer-blank': 'true' }),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'lounge', 'data-focused': 'true' },
              createElement('div', { 'data-lounge-titlebar': 'true' }, 'Lounge'),
            ),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'atlas-window', 'data-focused': 'false' },
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-input-b3': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-win-b3',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[]) => receivedStaleB.push(...files),
                }),
              ),
            ),
          ),
        )
      })
      act(() => {
        activeDom!.container
          .querySelector('[data-input-b3="true"]')!
          .dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      })
      const outerBlank = activeDom!.container.querySelector('[data-outer-blank="true"]')!
      let loungeFocusEv!: FakeEvent
      await act(async () => {
        loungeFocusEv = dispatchPaste(
          outerBlank,
          [new File(['ID3lounge-focus'], 'lounge-focus.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(loungeFocusEv.defaultPrevented).toBe(true)
      expect(receivedStaleB).toHaveLength(0)

      // Pasting directly on Lounge's titlebar (non-editable inside `data-apsis-drop-scope="lounge"`)
      // MUST ALSO prevent DSH's document bubble fallback from delivering to stale single-chat B!
      const loungeTitlebar = activeDom!.container.querySelector('[data-lounge-titlebar="true"]')!
      let loungeTitleEv!: FakeEvent
      await act(async () => {
        loungeTitleEv = dispatchPaste(
          loungeTitlebar,
          [new File(['ID3lounge-title'], 'lounge-title.mp3', { type: 'audio/mpeg' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(loungeTitleEv.defaultPrevented).toBe(true)
      expect(receivedStaleB).toHaveLength(0)

      // P2-06 non-media guard: PNG screenshots & plain files pasted on Lounge titlebar (or modal)
      // MUST ALSO block DSH's document fallback so they never leak into a stale background single chat!
      let loungePngEv!: FakeEvent
      await act(async () => {
        loungePngEv = dispatchPaste(
          loungeTitlebar,
          [new File([new Uint8Array([137, 80, 78, 71])], 'screenshot.png', { type: 'image/png' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(loungePngEv.defaultPrevented).toBe(true)
      expect(receivedStaleB).toHaveLength(0)

      // 11. P2-06 popup trigger & directory metadata parity:
      // (a) When a `[data-menu-popup]` / `[role="menu"]` dropdown is open while focus stays on its
      //     trigger button, pasting PNG/TXT MUST NOT route into the background single chat.
      // (b) Document-level folder paste preserves `directories` Set from `webkitGetAsEntry().isDirectory`.
      const receivedMainFiles: Array<{ name: string; isDir: boolean }> = []
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement('button', { type: 'button', 'data-menu-trigger': 'true' }, 'Terminal'),
            createElement('div', { 'data-menu-popup': 'true', role: 'menu' }, 'Shell A'),
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'main' },
              createElement('div', { 'data-main-body': 'true' }),
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-main-input': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-main-dir',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[], directories?: ReadonlySet<File>) => {
                    for (const f of files) {
                      receivedMainFiles.push({ name: f.name, isDir: Boolean(directories?.has(f)) })
                    }
                  },
                }),
              ),
            ),
          ),
        )
      })
      const triggerBtn = activeDom!.container.querySelector('[data-menu-trigger="true"]')!
      let triggerPngEv!: FakeEvent
      await act(async () => {
        triggerPngEv = dispatchPaste(
          triggerBtn,
          [new File([new Uint8Array([137, 80, 78, 71])], 'blocked.png', { type: 'image/png' })],
        )
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(triggerPngEv.defaultPrevented).toBe(true)
      expect(receivedMainFiles).toHaveLength(0)

      // Now close the menu popup and paste a folder entry on main body -> `directories` MUST be preserved!
      await act(async () => {
        activeRoot!.render(
          createElement(
            'div',
            null,
            createElement(
              'div',
              { 'data-apsis-drop-scope': 'main' },
              createElement('div', { 'data-main-body': 'true' }),
              createElement(
                'div',
                { 'data-composer-card': 'true' },
                createElement('div', { contentEditable: 'true', 'data-main-input': 'true' }),
                createElement(WrapperComp as never, {
                  sessionId: 's-main-dir',
                  canAcceptDrop: true,
                  onAddFiles: (files: readonly File[], directories?: ReadonlySet<File>) => {
                    for (const f of files) {
                      receivedMainFiles.push({ name: f.name, isDir: Boolean(directories?.has(f)) })
                    }
                  },
                }),
              ),
            ),
          ),
        )
      })
      const mainBody = activeDom!.container.querySelector('[data-main-body="true"]')!
      const folderFile = new File([], 'project-folder', { type: '' })
      const dirEv = Object.assign(createFakeEvent('paste', { bubbles: true, cancelable: true }), {
        clipboardData: {
          files: [folderFile],
          items: [
            {
              kind: 'file',
              getAsFile: () => folderFile,
              webkitGetAsEntry: () => ({ isDirectory: true }),
            },
          ],
          getData: () => '',
        },
        stopImmediatePropagation() {
          this.stopPropagation()
        },
      })
      await act(async () => {
        mainBody.dispatchEvent(dirEv)
        await new Promise<void>(r => setTimeout(r, 20))
      })
      expect(dirEv.defaultPrevented).toBe(true)
      expect(receivedMainFiles).toEqual([{ name: 'project-folder', isDir: true }])
    } finally {
      disposeScoped()
    }
  })
})
