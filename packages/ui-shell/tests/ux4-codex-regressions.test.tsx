import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  clearAllBtwDrafts,
  clearBtwStateForParent,
  getBtwCardUiState,
  getBtwDraft,
  openBtwCard,
  resetBtwCardUiForTest,
  selectBtwBranch,
  setBtwComposingNew,
  type ApsisBtwBranchViewLike,
  type ApsisBtwClientLike,
  type ApsisBtwMessageItemLike,
  type ApsisBtwSnapshotLike,
  type ApsisMemoryClientLike,
  type ApsisMemorySnapshotLike,
  type ApsisServiceLookupLike,
} from '../src/client/chat/apsis-stores.js'
import { clearForgottenMemoryStoreForTest, recordForgottenMemory } from '../src/client/chat/forgotten-memory-store.js'
import {
  createBtwInputTriggerSource,
  readLiveSessionGroupChat,
  resolveBtwSessionEligibility,
} from '../src/client/chat/register-btw-trigger.js'
import { ArtifactCanvasTab } from '../src/client/artifacts/ArtifactCanvasTab.js'
import { ArtifactCardBlock } from '../src/client/artifacts/ArtifactCardBlock.js'
import { ApsisEmbeddedArtifactOpenContext } from '../src/client/artifacts/artifact-open-context.js'
import { createArtifactsController } from '../src/client/artifacts/register-artifacts.js'
import { buildArtifactSandboxSrcDoc } from '../src/client/artifacts/sandbox-builder.js'
import {
  buildArtifactFingerprint,
  createArtifactStore,
  resolveSessionArtifactAssistantTexts,
  resolveSessionPresentedFiles,
  scanArtifactsFromSources,
} from '../src/client/artifacts/scanner.js'
import {
  useAtlasEmbeddedSessionObserver,
  useAtlasLiveSession,
} from '../src/client/atlas/atlasSessionBridge.js'
import {
  ApsisEmbeddedConversation,
  ApsisEmbeddedConversationSlotPanel,
  markInheritedBtwFlowNodes,
} from '../src/client/wing/ApsisEmbeddedConversation.js'
import { ApsisBtwCard, ApsisBtwFloatingOverlay } from '../src/client/wing/ApsisBtwCard.js'
import { ApsisConversationWing } from '../src/client/wing/ApsisConversationWing.js'
import { ApsisRightbarGuide } from '../src/client/wing/ApsisRightbarGuide.js'
import { createBtwTabController, APSIS_BTW_TAB_ID } from '../src/client/wing/register-btw-tab.js'
import {
  APSIS_CONTEXT_TAB_ID,
  buildSessionFileAddress,
  createRightWingController,
  type RightWingContextLike,
  type SidebarRightServiceLike,
} from '../src/client/wing/register-right-wing.js'
import {
  pruneTabKindsFromPersistedSidebarLayouts,
  type SidebarLayoutStorageLike,
} from '../src/client/wing/sidebar-layout-pruner.js'
import {
  aggregateContextMediaWithMeta,
  aggregateSubagentsAndTasks,
  EMPTY_WING_CONVERSATION_DATA,
  extractChangedFilesFromDeliverables,
  isTransientTempFilePath,
} from '../src/client/wing/wing-model.js'

const tZh = createShellTranslator('zh')

function createMutableStore<T>(initial: T) {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    set: (next: T) => {
      current = next
      for (const fn of [...listeners]) fn()
    },
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

interface FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  key: string
  code: string
  shiftKey: boolean
  isComposing: boolean
  preventDefault(): void
  stopPropagation(): void
}

function createFakeEvent(
  type: string,
  init?: { bubbles?: boolean; cancelable?: boolean; key?: string; code?: string },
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
    code: init?.code ?? '',
    shiftKey: false,
    isComposing: false,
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
  const winListeners = new Map<string, Set<(e: FakeEvent) => void>>()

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

    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null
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
    contains(target: unknown): boolean {
      let cur = target as FakeNode | null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode ?? null
      }
      return false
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
    addEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      for (const item of set) {
        if (item.fn === fn && item.capture === capture) return
      }
      set.add({ fn, capture })
    }
    removeEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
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
    private _value = ''
    private _checked = false
    private readonly ieListeners = new Map<string, Set<(e: FakeEvent & { propertyName?: string }) => void>>()
    scrollTop = 0
    scrollHeight = 100
    clientWidth = 400
    clientHeight = 500
    oninput: unknown = null
    onchange: unknown = null

    constructor(tagName: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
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
    get placeholder(): string {
      return this.attributes.get('placeholder') ?? ''
    }
    set placeholder(v: string) {
      this.attributes.set('placeholder', String(v))
    }
    get srcdoc(): string {
      return this.attributes.get('srcdoc') ?? ''
    }
    set srcdoc(v: string) {
      this.attributes.set('srcdoc', String(v))
    }
    get srcDoc(): string {
      return this.attributes.get('srcdoc') ?? ''
    }
    set srcDoc(v: string) {
      this.attributes.set('srcdoc', String(v))
    }
    get checked(): boolean {
      return this._checked
    }
    set checked(v: boolean) {
      this._checked = Boolean(v)
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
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
    closest(selector: string): FakeElement | null {
      const parts = selector.split(',').map(s => s.trim().toLowerCase())
      let cur: FakeNode | null = this
      while (cur) {
        if (cur instanceof FakeElement && parts.includes(cur.tagName.toLowerCase())) {
          return cur
        }
        cur = cur.parentNode
      }
      return null
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
    }
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
    hidden = false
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
        innerWidth: 1440,
        innerHeight: 900,
        Event: class {
          readonly type: string
          readonly bubbles: boolean
          constructor(type: string, init?: { bubbles?: boolean }) {
            this.type = type
            this.bubbles = Boolean(init?.bubbles)
          }
        },
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        addEventListener: (type: string, fn: (e: FakeEvent) => void) => {
          let set = winListeners.get(type)
          if (!set) {
            set = new Set()
            winListeners.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener: (type: string, fn: (e: FakeEvent) => void) => {
          winListeners.get(type)?.delete(fn)
        },
        dispatchEvent: (evt: { type: string }) => {
          const set = winListeners.get(evt.type)
          if (set) {
            for (const fn of [...set]) fn(createFakeEvent(evt.type))
          }
          return true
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
    createComment(text: string): FakeText {
      return new FakeText(text, this)
    }
  }

  const doc = new FakeDocument()
  const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!
  function changeInputValue(el: unknown, nextValue: string): void {
    const fe = el as FakeElement
    fe.focus()
    const tracker = (fe as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
    const prev = fe.value
    valueSetter.call(fe, nextValue)
    if (tracker) tracker.setValue(prev)
    fe.emitPropertyChange('value')
    fe.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    fe.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  return { doc, win: doc.defaultView, FakeElement, changeInputValue }
}

async function withDom(
  run: (env: {
    container: HTMLElement
    root: Root
    win: Window
    doc: Document
    changeInputValue: (el: unknown, nextValue: string) => void
  }) => Promise<void> | void,
): Promise<void> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWin = g.window
  const prevDoc = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element
  const prevTextArea = g.HTMLTextAreaElement
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.HTMLTextAreaElement = env.FakeElement

  const container = env.doc.createElement('div')
  env.doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  try {
    await run({
      container: container as unknown as HTMLElement,
      root,
      win: env.win as unknown as Window,
      doc: env.doc as unknown as Document,
      changeInputValue: env.changeInputValue,
    })
  } finally {
    await act(async () => {
      root.unmount()
      await new Promise<void>(resolve => setImmediate(resolve))
    })
    g.window = prevWin
    g.document = prevDoc
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
    g.HTMLTextAreaElement = prevTextArea
    if (prevNav) {
      Object.defineProperty(globalThis, 'navigator', prevNav)
    }
  }
}

function createMemoryStorage(initial: Record<string, string> = {}): SidebarLayoutStorageLike & {
  readonly data: Map<string, string>
} {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    data,
    get length() {
      return data.size
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
    removeItem(key: string) {
      data.delete(key)
    },
  }
}

afterEach(() => {
  resetBtwCardUiForTest()
  clearAllBtwDrafts()
  clearForgottenMemoryStoreForTest()
})

describe('UX-4 Codex Review Regressions · Memory, Wing & Lifecycle', () => {
  it('UX4-P1-03 & UX4-P2-03: masks stale opening memory immediately on incognito/disabled and refreshes on system/message commit', async () => {
    const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>({
      enabled: true,
      revision: 1,
      defaultAgentId: 'liora',
      sharePublicFacts: true,
      sessionModes: { s_live: 'write' },
      sessionAgents: { s_live: 'liora' },
    })
    const eventSource = createMutableStore<{ readonly events: readonly Record<string, unknown>[] }>({
      events: [],
    })

    let fetchCount = 0
    let resolvePending: ((val: unknown) => void) | null = null
    const getSessionOpeningMemory = vi.fn(async () => {
      fetchCount += 1
      if (fetchCount === 1) {
        return {
          sessionId: 's_live',
          agentId: 'liora',
          status: 'preview' as const,
          mode: 'write' as const,
          sharePublicFacts: true,
          coreMarkdown: '- 洛洛的私密核心预览',
          coreLineCount: 1,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        }
      }
      if (fetchCount === 2) {
        return {
          sessionId: 's_live',
          agentId: 'liora',
          status: 'committed' as const,
          mode: 'write' as const,
          sharePublicFacts: true,
          coreMarkdown: '- 首轮已冻结的核心记忆',
          coreLineCount: 1,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        }
      }
      return await new Promise(resolve => {
        resolvePending = resolve
      })
    })

    const memoryClient: ApsisMemoryClientLike = {
      store: memoryStore,
      getSessionOpeningMemory: getSessionOpeningMemory as never,
      listSessionItems: vi.fn(async () => []),
    }

    let registeredTabComponent: ((props: Record<string, unknown>) => unknown) | null = null
    const ctx: RightWingContextLike = {
      slots: {
        register(opts, comp) {
          if (opts.name === 'sidebar.right.pane.tab' && opts.key === APSIS_CONTEXT_TAB_ID) {
            registeredTabComponent = comp as unknown as (props: Record<string, unknown>) => unknown
          }
          return () => {}
        },
      },
      get(key: string) {
        if (key === 'apsisMemoryClient') return memoryClient
        if (key === 'sessions') {
          return {
            binding: () => ({ eventSource }),
          }
        }
        return undefined
      },
    }

    const ctrl = createRightWingController(ctx, { storage: null })
    expect(registeredTabComponent).not.toBeNull()

    try {
      await withDom(async ({ container, root }) => {
        await act(async () => {
          root.render(
            createElement(registeredTabComponent! as never, {
              sessionId: 's_live',
              t: tZh,
            }),
          )
          await flushMicrotasks()
        })

        // Expand memory section first (all accordion sections start collapsed in UX-4 R2)
        act(() => {
          container.querySelector('[data-wing-section="memory"]')?.querySelector('button')?.click()
        })

        // Expand opening disclosure -> shows preview body
        const toggle = container.querySelector('[data-wing-opening-toggle="true"]') as HTMLButtonElement | null
        expect(toggle).not.toBeNull()
        act(() => {
          toggle?.click()
        })
        expect(container.textContent).toContain('洛洛的私密核心预览')
        expect(fetchCount).toBe(1)

        // UX4-P2-03: commit a `system/message` without bumping memory revision -> refreshes immediately
        await act(async () => {
          eventSource.set({
            events: [
              {
                seq: 1,
                type: 'system/message',
                data: { message: { role: 'system', content: [{ type: 'text', text: '<apsis-memory-snapshot>...</apsis-memory-snapshot>' }] } },
              },
            ],
          })
          await flushMicrotasks()
        })
        expect(fetchCount).toBe(2)
        expect(container.textContent).toContain('首轮已冻结的核心记忆')

        // UX4-P1-03: switch to incognito -> stale body is synchronously masked immediately (zero leak)
        await act(async () => {
          memoryStore.set({
            enabled: true,
            revision: 2,
            defaultAgentId: 'liora',
            sharePublicFacts: true,
            sessionModes: { s_live: 'incognito' },
            sessionAgents: { s_live: 'liora' },
          })
          await flushMicrotasks()
        })
        expect(container.textContent).not.toContain('首轮已冻结的核心记忆')
        expect(container.textContent).not.toContain('洛洛的私密核心预览')

        // Switch globally disabled -> still masked
        await act(async () => {
          memoryStore.set({
            enabled: false,
            revision: 3,
            defaultAgentId: 'liora',
            sharePublicFacts: true,
            sessionModes: { s_live: 'write' },
            sessionAgents: { s_live: 'liora' },
          })
          await flushMicrotasks()
        })
        expect(container.textContent).not.toContain('首轮已冻结的核心记忆')
        resolvePending?.(null)
      })
    } finally {
      ctrl.dispose()
    }
  })

  it('UX4-P2-04: forgetting a recalled memory preserves the opening static memory snapshot', async () => {
    await withDom(async ({ container, root }) => {
      const data = {
        ...EMPTY_WING_CONVERSATION_DATA,
        memory: {
          opening: {
            sessionId: 's_forget',
            agentId: 'liora',
            status: 'committed' as const,
            mode: 'write' as const,
            coreMarkdown: '- 保持可见的核心记忆',
            coreLineCount: 1,
            sharedFacts: [],
            handoffEntries: [],
            soloAwaySummary: null,
          },
          recalled: [
            {
              itemId: 'm_rec_1',
              text: '临时被遗忘的召回条目',
              sourceKind: 'session' as const,
              category: 'facts_and_prefs' as const,
              recallCount: 1,
              agentId: 'liora',
              categoryExplicit: true,
              hasPreviewText: true,
            },
          ],
          saved: [],
        },
      }

      act(() => {
        root.render(
          createElement(ApsisConversationWing, {
            sessionId: 's_forget',
            data,
            expandedSections: { memory: true },
            t: tZh,
          }),
        )
      })

      act(() => {
        recordForgottenMemory({
          agentId: 'liora',
          category: 'facts_and_prefs',
          itemId: 'm_rec_1',
          text: '临时被遗忘的召回条目',
        })
      })

      expect(container.textContent).not.toContain('临时被遗忘的召回条目')
      const openingToggle = container.querySelector('[data-wing-opening-toggle="true"]') as HTMLButtonElement | null
      expect(openingToggle).not.toBeNull()
      act(() => {
        openingToggle?.click()
      })
      expect(container.textContent).toContain('保持可见的核心记忆')
    })
  })

  it('UX4-P2-09: prunes cold persisted Apsis tabs from localStorage while preserving native tabs and valid split/float invariants', () => {
    const storage = createMemoryStorage({
      // 1. Session with ONLY apsis-context -> key removed completely
      'dsh.sidebar-right.v1.s_only_apsis': JSON.stringify({
        bySession: {
          s_only_apsis: {
            layout: {
              nodes: {
                pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' },
              },
              tabs: {
                tab1: { id: 'tab1', kind: 'apsis-context', contentId: 'apsis-context', title: '这段对话' },
              },
              rootId: 'pane1',
              floats: [],
              activePaneId: 'pane1',
              expanded: true,
              mode: 'push',
            },
            minted: 1,
          },
        },
      }),
      // 2. Split session with apsis-btw on left, native terminal on right, plus floating apsis-artifact
      'dsh.sidebar-right.v1.s_mixed_split': JSON.stringify({
        bySession: {
          s_mixed_split: {
            layout: {
              nodes: {
                split1: { kind: 'split', id: 'split1', axis: 'row', children: ['pane1', 'pane2'], sizes: [0.5, 0.5] },
                pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' },
                pane2: { kind: 'pane', id: 'pane2', host: 'dock', tabs: ['tab2'], activeTabId: 'tab2' },
                float1: {
                  kind: 'pane',
                  id: 'float1',
                  host: 'float',
                  tabs: ['tab3'],
                  activeTabId: 'tab3',
                  rect: { x: 10, y: 10, width: 320, height: 240 },
                },
              },
              tabs: {
                tab1: { id: 'tab1', kind: 'apsis-btw', contentId: 'apsis-btw', title: '旁路追问' },
                tab2: { id: 'tab2', kind: 'terminal', contentId: 'term1', title: 'Terminal' },
                tab3: { id: 'tab3', kind: 'apsis-artifact', contentId: 'art1', title: 'Artifacts' },
              },
              rootId: 'split1',
              floats: ['float1'],
              activePaneId: 'pane1',
              expanded: true,
              mode: 'push',
            },
            minted: 3,
          },
        },
      }),
    })

    const count = pruneTabKindsFromPersistedSidebarLayouts(storage, [
      'apsis-context',
      'apsis-btw',
      'apsis-artifact',
    ])
    expect(count).toBe(2)
    expect(storage.getItem('dsh.sidebar-right.v1.s_only_apsis')).toBeNull()

    const mixedRaw = storage.getItem('dsh.sidebar-right.v1.s_mixed_split')
    expect(mixedRaw).not.toBeNull()
    const mixed = JSON.parse(mixedRaw!).bySession.s_mixed_split.layout
    expect(mixed.rootId).toBe('pane2')
    expect(mixed.activePaneId).toBe('pane2')
    expect(mixed.floats).toEqual([])
    expect(Object.keys(mixed.nodes)).toEqual(['pane2'])
    expect(Object.keys(mixed.tabs)).toEqual(['tab2'])
    expect(mixed.nodes.pane2.activeTabId).toBe('tab2')
  })

  it('UX4-P2-10: permanently retires initial-guide auto-replacement once a user opens another tool tab first', async () => {
    const mountedStore = createMutableStore<string | undefined>('s_1360')
    const openTabsStore = createMutableStore<readonly { sessionId: string; tabId: string; kind: string }[]>([])
    const openTabSpy = vi.fn()
    let expanded = false

    const sidebarRight: SidebarRightServiceLike = {
      mounted: mountedStore,
      openTabs: openTabsStore,
      tabsIn: sid =>
        openTabsStore
          .getSnapshot()
          .filter(t => t.sessionId === sid)
          .map(t => ({ id: t.tabId, kind: t.kind })),
      openTab: openTabSpy,
      isExpanded: () => expanded,
    }
    const ctx: RightWingContextLike = {
      slots: { register: () => () => {} },
      sidebarRight,
    }

    const ctrl = createRightWingController(ctx, {
      getViewportWidth: () => 1360,
      storage: createMemoryStorage(),
    })

    try {
      // Step 1: User opens Terminal directly -> retires initial-guide eligibility
      expanded = true
      openTabsStore.set([{ sessionId: 's_1360', tabId: 'tab1', kind: 'terminal' }])
      await flushMicrotasks()

      // Step 2: User clicks `+` to open Guide alongside Terminal
      openTabsStore.set([
        { sessionId: 's_1360', tabId: 'tab1', kind: 'terminal' },
        { sessionId: 's_1360', tabId: 'tab2', kind: 'guide' },
      ])
      await flushMicrotasks()

      // Step 3: User closes Terminal, leaving only their explicitly opened Guide
      openTabsStore.set([{ sessionId: 's_1360', tabId: 'tab2', kind: 'guide' }])
      await flushMicrotasks()

      expect(openTabSpy).not.toHaveBeenCalled()
    } finally {
      ctrl.dispose()
    }
  })

  it('UX4-P2-11: ApsisRightbarGuide preserves Terminal multi-shell picker and yields to unknown third-party guide.entry providers', async () => {
    const selectShell = vi.fn()
    const onOpenWithShell = vi.fn()
    const onOpenKind = vi.fn()
    const guideEntries = [
      { id: 'new', kind: 'terminal', order: 20, title: () => '终端', description: () => '打开终端' },
    ] as const
    const registry = {
      guide: () => guideEntries,
      subscribe: () => () => {},
    }

    await withDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisRightbarGuide, {
            registry,
            onOpenKind,
            terminalShells: {
              loadShells: async () => ({
                selectedShell: 'pwsh.exe',
                shells: [
                  { path: 'pwsh.exe', name: 'PowerShell' },
                  { path: 'cmd.exe', name: 'Command Prompt' },
                ],
              }),
              selectShell,
              onOpenWithShell,
            },
            t: tZh,
          }),
        )
      })

      const trigger = container.querySelector('[data-apsis-guide-shell-trigger="terminal"]') as HTMLButtonElement | null
      expect(trigger).not.toBeNull()
      await act(async () => {
        trigger?.click()
        await flushMicrotasks()
      })

      const cmdOption = container.querySelector('[data-apsis-guide-shell-option="cmd.exe"]') as HTMLButtonElement | null
      expect(cmdOption).not.toBeNull()
      act(() => {
        cmdOption?.click()
      })

      expect(selectShell).toHaveBeenCalledWith('cmd.exe')
      expect(onOpenWithShell).toHaveBeenCalledWith('cmd.exe')
    })

    // Third-party guide.entry provider check -> `select()` MUST return `null` (DSH chain-slot
    // election checks `matched !== null`; `false` would still elect ApsisGuide!) (`UX4-P2-11`).
    let capturedSelect: (() => unknown) | undefined
    const ctxThirdParty: RightWingContextLike = {
      slots: {
        register(opts) {
          if (opts.name === 'sidebar.right.tab.guide') {
            capturedSelect = opts.select as (() => unknown) | undefined
          }
          return () => {}
        },
        entriesOfSlot(slotName) {
          if (slotName === 'sidebar.right.tab.guide.entry') {
            return [{ options: { key: '@third-party/custom-guide-plugin' } }]
          }
          return []
        },
      },
    }
    const ctrl = createRightWingController(ctxThirdParty, { storage: null })
    try {
      const selectOutcome = capturedSelect?.()
      expect(selectOutcome).toBeNull()
      // Simulate DSH chain-slot election loop (`if (matched !== null) elect`)
      const candidates = [
        { id: 'apsis-guide', select: capturedSelect },
        { id: 'dsh-native-guide', select: () => true },
      ]
      let elected: string | null = null
      for (const candidate of candidates) {
        const matched = candidate.select ? candidate.select() : true
        if (matched !== null) {
          elected = candidate.id
          break
        }
      }
      expect(elected).toBe('dsh-native-guide')
    } finally {
      ctrl.dispose()
    }
  })

  it('UX4-P2-12 & UX4-P2-13: excludes normal forks & /btw from subagents, defaults missing mode to unknown, and renders external subagents non-clickable', async () => {
    const items = aggregateSubagentsAndTasks({
      sessionId: 's_main',
      subagentCatalog: [
        { id: 's_ext_1', name: 'External Codex', mode: 'external' },
      ],
      sessions: [
        { id: 's_fork_1', parentId: 's_main', origin: 'foreground', title: 'Normal Fork' },
        { id: 's_btw_1', parentId: 's_main', title: 'Side Question' },
        { id: 's_real_sub', parentId: 's_main', origin: 'subagent', title: 'Continuable Helper' },
      ],
    })

    expect(items.map(i => (i.kind === 'subagent' ? i.sessionId : i.id))).toEqual([
      's_ext_1',
      's_real_sub',
    ])
    const realSub = items.find(i => i.kind === 'subagent' && i.sessionId === 's_real_sub')
    expect(realSub?.kind === 'subagent' && realSub.mode).toBe('unknown')
    const extSub = items.find(i => i.kind === 'subagent' && i.sessionId === 's_ext_1')
    expect(extSub?.kind === 'subagent' && extSub.canOpen).toBe(false)

    // External subagent renders static non-clickable row inside Wing
    const openSubSpy = vi.fn()
    await withDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisConversationWing, {
            sessionId: 's_main',
            data: {
              ...EMPTY_WING_CONVERSATION_DATA,
              subagents: items,
            },
            expandedSections: { subagents: true },
            onOpenSubagent: openSubSpy,
            t: tZh,
          }),
        )
      })

      const extRow = container.querySelector('[data-wing-subagent-id="s_ext_1"]')
      expect(extRow).not.toBeNull()
      expect(extRow?.querySelector('button')).toBeNull()
      const realBtn = container
        .querySelector('[data-wing-subagent-id="s_real_sub"]')
        ?.querySelector('button') as HTMLButtonElement | null
      expect(realBtn).not.toBeNull()
      act(() => {
        realBtn?.click()
      })
      expect(openSubSpy).toHaveBeenCalledWith('s_real_sub', 'unknown')
    })
  })

  it('UX4-P2-14: keeps Right-Wing and Artifact Canvas version numbering identical after turn-version restore (0:0 recovery event)', async () => {
    const htmlV1 = '```html title="Card"\n<div>v1</div>\n```'
    const htmlV2 = '```html title="Card"\n<div>v2</div>\n```'
    const svgV1 = '```svg title="Logo"\n<svg><circle r="8"/></svg>\n```'

    // Raw event source includes the `turn: 0, step: 0` sentinel recovery event appended on turn-version restore
    const eventSourceSnap = {
      events: [
        { seq: 1, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: htmlV1 }] } } },
        { seq: 2, type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: htmlV2 }] } } },
        { seq: 3, type: 'assistant/message', data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: svgV1 }] } } },
        { seq: 4, type: 'assistant/message', data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: htmlV1 }] } } },
      ],
    }
    const chatSnap = {
      nodes: [
        { kind: 'assistant-step', data: { text: htmlV1 } },
        { kind: 'assistant-step', data: { text: htmlV2 } },
        { kind: 'assistant-step', data: { text: svgV1 } },
      ],
    }

    const fromEventsOnly = scanArtifactsFromSources(resolveSessionArtifactAssistantTexts(undefined, eventSourceSnap))
    const fromChatPreferred = scanArtifactsFromSources(resolveSessionArtifactAssistantTexts(chatSnap, eventSourceSnap))

    expect(fromEventsOnly.groups.map(g => ({ key: g.groupKey, count: g.versions.length, latestId: g.latest.id }))).toEqual(
      fromChatPreferred.groups.map(g => ({ key: g.groupKey, count: g.versions.length, latestId: g.latest.id })),
    )
    expect(fromEventsOnly.groups[0]!.versions).toHaveLength(2)

    // Clicking HTML Card in Wing opens HTML Card (NOT falling back to SVG Logo!) in ArtifactCanvasTab
    const store = createArtifactStore()
    const htmlGroup = fromEventsOnly.groups[0]!
    store.selectArtifact('s_art', {
      artifactId: htmlGroup.latest.id,
      groupKey: htmlGroup.groupKey,
    })

    await withDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ArtifactCanvasTab, {
            sessionId: 's_art',
            groups: fromChatPreferred.groups,
            entries: fromChatPreferred.entries,
            store,
            t: tZh,
          }),
        )
      })
      const selectTrigger = container.querySelector('[data-apsis-artifact-select="group"]')
      expect(selectTrigger?.textContent).toContain('Card')
      expect(selectTrigger?.textContent).not.toContain('Logo')
    })
  })

  it('UX4-P2-15, UX4-P2-16, UX4-P3-03, UX4-P3-04 & UX4-P3-05: preserves real user DSH ImageBlock attachments, real temp-named repo paths, whitespace filenames, iframe dropdown close, and body > [data-menu-backing]', async () => {
    // UX4-P2-15: real DSH `ImageBlock` carrying `block.attachment` ref is preserved (both raw events
    // and `UserMessageNode`), while both raw `tool/result` AND `ChatSnapshot.legacy.nodes` `ToolResultNode`
    // (`kind: 'tool-result'`, `callId`) anonymous browser screenshots collapse cleanly.
    const mediaRes = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            content: [
              {
                type: 'image',
                attachment: {
                  attachmentId: 'att_sha_1',
                  mediaType: 'image/png',
                  bytes: 4096,
                  width: 640,
                  height: 480,
                  name: 'upload.png',
                },
              },
            ],
          },
        },
      },
      {
        kind: 'user',
        seq: 2,
        source: { kind: 'user' },
        content: [
          {
            type: 'image',
            attachment: {
              attachmentId: 'att_user_paste_1',
              mediaType: 'image/png',
              bytes: 3120,
              width: 400,
              height: 300,
            },
          },
        ],
      } as unknown as Record<string, unknown>,
      {
        type: 'tool/result',
        seq: 3,
        data: {
          content: [{ type: 'image', attachment: { attachmentId: 'att_shot_1', mediaType: 'image/png', bytes: 2048 } }],
        },
      },
      {
        kind: 'tool-result',
        seq: 4,
        callId: 'call_browser_shot_1',
        name: 'browser',
        content: [
          { type: 'text', text: '{"ok":true,"action":"screenshot"}' },
          {
            type: 'image',
            attachment: {
              attachmentId: 'sha256:browser_jpeg_1',
              mediaType: 'image/jpeg',
              bytes: 94592,
              width: 1280,
              height: 800,
            },
          },
        ],
      } as unknown as Record<string, unknown>,
    ])
    expect(mediaRes.items).toHaveLength(2)
    expect(mediaRes.items[0]!.name).toBe('upload.png')
    expect(mediaRes.items[0]!.sizeBytes).toBe(4096)
    expect(mediaRes.items[1]!.id).toBe('att_user_paste_1')
    expect(mediaRes.items[1]!.sizeBytes).toBe(3120)
    expect(mediaRes.collapsedToolScreenshotCount).toBe(2)

    // UX4-P2-16: relative repo paths & active workspace `/tmp/worktree` & authoritative ChangesSummary survive
    expect(isTransientTempFilePath('src/windows/temp/a.ts')).toBe(false)
    expect(isTransientTempFilePath('/tmp/worktree/src/index.ts', '/tmp/worktree')).toBe(false)
    expect(isTransientTempFilePath('/tmp/scratch.html', '/home/user/repo')).toBe(true)

    const changes = extractChangedFilesFromDeliverables({
      workspaceCwd: '/tmp/worktree',
      events: [
        {
          type: 'workspace/changes',
          seq: 10,
          data: {
            turn: 1,
            files: [{ path: '/tmp/other/changed.ts', display: '/tmp/other/changed.ts', added: 2, deleted: 0 }],
          },
        },
        {
          type: 'deliverables/presented',
          seq: 11,
          data: {
            turn: 1,
            files: [
              { path: 'src/windows/temp/a.ts' },
              { path: '/tmp/worktree/src/index.ts' },
              { path: '/tmp/unrelated-scratch.png' },
            ],
          },
        },
      ],
    })
    expect(changes.map(c => c.path)).toEqual([
      '/tmp/other/changed.ts',
      'src/windows/temp/a.ts',
      '/tmp/worktree/src/index.ts',
    ])

    // UX4-P3-05: leading/trailing filename whitespace is preserved when encoding session file addresses
    expect(buildSessionFileAddress('s_1', ' intro.md')).toBe(
      'dsh-resource://file/session/s_1/%20intro.md',
    )

    // UX4-P3-04: direct child selector for macOS body > [data-menu-backing] exists in host-overrides.css
    const cssText = readFileSync(
      resolve(__dirname, '../src/client/theme/host-overrides.css'),
      'utf8',
    )
    expect(cssText).toContain("body[data-apsis-root-active='true'] > [data-menu-backing]")

    // UX4-P3-03: Artifact select menu closes when window blurs (e.g. clicking inside sandboxed iframe)
    const store = createArtifactStore()
    const scanned = scanArtifactsFromSources([
      '```html title="A"\n<div>A</div>\n```\n```svg title="B"\n<svg></svg>\n```',
    ])
    await withDom(async ({ container, root, win }) => {
      act(() => {
        root.render(
          createElement(ArtifactCanvasTab, {
            sessionId: 's_blur',
            groups: scanned.groups,
            entries: scanned.entries,
            store,
            t: tZh,
          }),
        )
      })
      const trigger = container.querySelector('[data-apsis-artifact-select="group"]') as HTMLButtonElement | null
      act(() => {
        trigger?.click()
      })
      expect(container.querySelector('[data-apsis-artifact-menu="group"]')).not.toBeNull()
      act(() => {
        win.dispatchEvent(new win.Event('blur'))
      })
      expect(container.querySelector('[data-apsis-artifact-menu="group"]')).toBeNull()
    })
  })
})

describe('UX-4 Codex Review Regressions · /btw State Machine & Polish', () => {
  const makeBranch = (id: string, title: string): ApsisBtwBranchViewLike => ({
    sessionId: id,
    parentSessionId: 's_parent_a',
    title,
    agentId: 'liora',
    memoryMode: 'readonly',
    promoted: false,
    forkedAtSeq: 2,
    inheritedEventCount: 2,
    running: false,
    messageCount: 1,
    streamRevision: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  })

  it('UX4-P2-05: late /btw open for session A never pops open the rightbar on session B', () => {
    const mountedStore = createMutableStore<string | undefined>('s_parent_b')
    const openTabSpy = vi.fn()
    const ctx: RightWingContextLike & ApsisServiceLookupLike = {
      slots: { register: () => () => {} },
      sidebarRight: {
        mounted: mountedStore,
        openTab: openTabSpy,
      },
    }
    const ctrl = createBtwTabController(ctx)
    try {
      openBtwCard('s_parent_a', 'btw_a1')
      expect(openTabSpy).not.toHaveBeenCalled()

      // When mounted session IS s_parent_a, it opens normally
      mountedStore.set('s_parent_a')
      openBtwCard('s_parent_a', 'btw_a2')
      expect(openTabSpy).toHaveBeenCalledTimes(1)
    } finally {
      ctrl.dispose()
    }
  })

  it('UX4-P2-06 & UX4-P2-07: preserves drafts across unmount/remount, keeps draft on create failure, and prevents late create from overriding user selection', async () => {
    const branchA = makeBranch('btw_a', 'Branch A')
    const branchB = makeBranch('btw_b', 'Branch B')
    const branchC = makeBranch('btw_c', 'Branch C')
    const btwStore = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      branches: [branchA, branchB],
      hiddenSessionIds: ['btw_a', 'btw_b'],
    })

    let resolveCreate!: (val: { branch: ApsisBtwBranchViewLike }) => void
    let failNextCreate = true
    const createSpy = vi.fn(async () => {
      if (failNextCreate) {
        failNextCreate = false
        throw new Error('Network unavailable')
      }
      return await new Promise<{ branch: ApsisBtwBranchViewLike }>(resolve => {
        resolveCreate = resolve
      })
    })

    const btwClient: ApsisBtwClientLike = {
      store: btwStore,
      refresh: vi.fn(async () => {}),
      create: createSpy,
      followup: vi.fn(async () => ({ branch: branchA })),
      promote: vi.fn(async () => ({ branch: branchA })),
      deleteBranch: vi.fn(async () => {}),
      getMessages: vi.fn(async sid => ({
        sessionId: sid,
        parentSessionId: 's_parent_a',
        running: false,
        streamRevision: 1,
        items: [{ id: `m_${sid}`, seq: 1, role: 'user', text: `Msg ${sid}` }],
      })),
    }

    openBtwCard('s_parent_a', 'btw_a')

    await withDom(async ({ container, root, changeInputValue }) => {
      const renderDocked = () =>
        root.render(
          createElement(ApsisBtwFloatingOverlay, {
            variant: 'docked',
            parentSessionId: 's_parent_a',
            btwClient,
            t: tZh,
          }),
        )

      await act(async () => {
        renderDocked()
        await flushMicrotasks()
      })

      // Type draft in branch A -> unmount -> remount -> draft survives (`UX4-P2-07`)
      const inputA = container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement
      act(() => {
        changeInputValue(inputA, '留在分支 A 的草稿')
      })
      expect(inputA.value).toBe('留在分支 A 的草稿')

      await act(async () => {
        root.render(createElement('div'))
        await flushMicrotasks()
      })
      await act(async () => {
        renderDocked()
        await flushMicrotasks()
      })
      const remountedInput = container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement
      expect(remountedInput.value).toBe('留在分支 A 的草稿')

      // Enter `+ 新追问` -> type draft -> fail create -> draft & composingNew stay intact (`UX4-P2-07`)
      const newBtn = container.querySelector('[data-apsis-btw-action="new-branch"]') as HTMLButtonElement
      act(() => {
        newBtn.click()
      })
      const newInput = container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement
      act(() => {
        changeInputValue(newInput, '不能丢的新追问')
      })
      const sendBtn = container.querySelector('[data-apsis-btw-action="send"]') as HTMLButtonElement
      await act(async () => {
        sendBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-apsis-btw-error="true"]')?.textContent).toContain('Network unavailable')
      expect((container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement).value).toBe(
        '不能丢的新追问',
      )

      // External `openBtwCard` while in `+ 新追问` exits composingNew (`UX4-P2-06`)
      await act(async () => {
        openBtwCard('s_parent_a', 'btw_a')
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-apsis-btw-branch-tab="__new__"]')).toBeNull()

      // Start creating C -> while in-flight, user picks B -> late C resolution does NOT override B (`UX4-P2-06`)
      act(() => {
        ;(container.querySelector('[data-apsis-btw-action="new-branch"]') as HTMLButtonElement).click()
      })
      const sendBtn2 = container.querySelector('[data-apsis-btw-action="send"]') as HTMLButtonElement
      act(() => {
        sendBtn2.click()
      })
      const tabB = container.querySelector('[data-apsis-btw-branch-tab="btw_b"]') as HTMLButtonElement
      act(() => {
        tabB.click()
      })
      await act(async () => {
        btwStore.set({
          revision: 2,
          branches: [branchA, branchB, branchC],
          hiddenSessionIds: ['btw_a', 'btw_b', 'btw_c'],
        })
        resolveCreate({ branch: branchC })
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-apsis-btw-branch-tab="btw_b"]')?.getAttribute('aria-selected'),
      ).toBe('true')
    })
  })

  it('UX4-P2-08: docked /btw tab reacts live to blank->started transition and blocks subagent & group chat sessions', async () => {
    const sessionsList = createMutableStore({
      byId: {
        s_dyn: { id: 's_dyn', blank: true },
        s_sub: { id: 's_sub', blank: false, origin: 'subagent' },
        s_grp: { id: 's_grp', blank: false },
      },
    })
    const groupChatStore = createMutableStore({
      groups: [{ sessionId: 's_grp', title: 'Lounge', members: ['liora', 'clair'] }],
    })
    const btwClient: ApsisBtwClientLike = {
      store: createMutableStore<ApsisBtwSnapshotLike | null>({ revision: 1, branches: [], hiddenSessionIds: [] }),
      refresh: vi.fn(async () => {}),
      create: vi.fn(async () => ({ branch: makeBranch('btw_new', 'New') })),
      followup: vi.fn(async () => ({ branch: makeBranch('btw_new', 'New') })),
      promote: vi.fn(async () => ({ branch: makeBranch('btw_new', 'New') })),
      getMessages: vi.fn(async () => ({
        sessionId: 'btw_new',
        parentSessionId: 's_dyn',
        running: false,
        streamRevision: 1,
        items: [],
      })),
    }

    let bodySlotComp: ((props: Record<string, unknown>) => unknown) | null = null
    const ctx: RightWingContextLike & ApsisServiceLookupLike = {
      slots: {
        register(opts, comp) {
          if (opts.name === 'sidebar.right.pane.tab' && opts.key === APSIS_BTW_TAB_ID) {
            bodySlotComp = comp as unknown as (props: Record<string, unknown>) => unknown
          }
          return () => {}
        },
      },
      get(key: string) {
        if (key === 'sessions') return { list: sessionsList }
        if (key === 'apsisBtwClient') return btwClient
        if (key === 'apsisGroupChatClient') return { store: groupChatStore }
        return undefined
      },
    }

    // Shared eligibility helper matches composer trigger and rightbar tab identically
    expect(resolveBtwSessionEligibility(ctx, 's_dyn')).toEqual({ eligible: false, reason: 'blank' })
    expect(resolveBtwSessionEligibility(ctx, 's_sub')).toEqual({ eligible: false, reason: 'subagent' })
    expect(resolveBtwSessionEligibility(ctx, 's_grp')).toEqual({ eligible: false, reason: 'group' })
    expect(readLiveSessionGroupChat(ctx, 's_grp')).toBe(true)

    const triggerSource = createBtwInputTriggerSource({
      getT: () => tZh,
      getBtwClient: () => btwClient,
      isSessionGroup: sid => readLiveSessionGroupChat(ctx, sid),
    })
    expect(await triggerSource.candidates({ sessionId: 's_grp' }, { query: 'btw', position: 'leading' })).toEqual([])

    const ctrl = createBtwTabController(ctx)
    try {
      await withDom(async ({ container, root }) => {
        await act(async () => {
          root.render(createElement(bodySlotComp! as never, { sessionId: 's_dyn', t: tZh }))
          await flushMicrotasks()
        })
        expect((container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement).disabled).toBe(true)

        // Flip blank -> false reactively: composer unlocks immediately without remount
        await act(async () => {
          sessionsList.set({
            byId: {
              s_dyn: { id: 's_dyn', blank: false },
              s_sub: { id: 's_sub', blank: false, origin: 'subagent' },
              s_grp: { id: 's_grp', blank: false },
            },
          })
          await flushMicrotasks()
        })
        expect((container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement).disabled).toBe(false)

        // Subagent session -> disabled with subagent message
        await act(async () => {
          root.render(createElement(bodySlotComp! as never, { sessionId: 's_sub', t: tZh }))
          await flushMicrotasks()
        })
        const subInput = container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement
        expect(subInput.disabled).toBe(true)
        expect(subInput.placeholder).toContain('子代理')
      })
    } finally {
      ctrl.dispose()
    }
  })

  it('UX4-P3-01 & UX4-P3-02: auto-scrolls on streaming text growth (same message length) and awaits clipboard.writeText before showing copied state', async () => {
    const branch = makeBranch('btw_stream', 'Streaming')
    const msgs1: readonly ApsisBtwMessageItemLike[] = [
      { id: 'm1', seq: 1, role: 'assistant', text: 'chunk-1' },
    ]
    const msgs2: readonly ApsisBtwMessageItemLike[] = [
      { id: 'm1', seq: 1, role: 'assistant', text: 'chunk-1 plus a lot more streaming tokens arriving now' },
    ]

    await withDom(async ({ container, root }) => {
      // Clipboard rejects first -> MUST NOT show "已复制"
      let shouldReject = true
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: {
            writeText: vi.fn(async () => {
              if (shouldReject) throw new Error('Clipboard denied')
            }),
          },
        },
        configurable: true,
        writable: true,
      })

      act(() => {
        root.render(
          createElement(ApsisBtwCard, {
            variant: 'docked',
            branches: [branch],
            activeBranchSessionId: branch.sessionId,
            messages: msgs1,
            t: tZh,
          }),
        )
      })

      const scroller = container.querySelector('[data-apsis-btw-messages="true"]') as HTMLDivElement
      let scrollHeightValue = 100
      Object.defineProperty(scroller, 'scrollHeight', {
        get: () => scrollHeightValue,
        configurable: true,
      })
      scroller.scrollTop = 100

      // Grow message content while `messages.length` stays 1 (`UX4-P3-01`)
      scrollHeightValue = 800
      act(() => {
        root.render(
          createElement(ApsisBtwCard, {
            variant: 'docked',
            branches: [branch],
            activeBranchSessionId: branch.sessionId,
            messages: msgs2,
            t: tZh,
          }),
        )
      })
      expect(scroller.scrollTop).toBe(800)

      // Clipboard rejection keeps button label as "复制" (`UX4-P3-02`)
      const copyBtn = container.querySelector('[data-apsis-btw-copy="m1"]') as HTMLButtonElement
      await act(async () => {
        copyBtn.click()
        await flushMicrotasks()
      })
      expect(copyBtn.textContent).toBe(tZh('btw.card.copy'))

      // Clipboard success transitions label to "已复制"
      shouldReject = false
      await act(async () => {
        copyBtn.click()
        await flushMicrotasks()
      })
      expect(copyBtn.textContent).toBe(tZh('btw.card.copied'))
    })
  })

  it('UX4-R2-P2-03: refreshes opening memory on binding system/message even when useChat legacy.nodes is non-empty', async () => {
    const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>({
      enabled: true,
      revision: 1,
      defaultAgentId: 'liora',
      sharePublicFacts: true,
      sessionModes: { s_dual: 'readonly' },
      sessionAgents: { s_dual: 'liora' },
    })
    const eventSource = createMutableStore<{ readonly events: readonly Record<string, unknown>[] }>({
      events: [],
    })
    const chatStore = createMutableStore({
      legacy: {
        nodes: [{ kind: 'user', seq: 1, content: [{ type: 'text', text: 'hello' }] }],
      },
    })

    let fetchCount = 0
    const memoryClient: ApsisMemoryClientLike = {
      store: memoryStore,
      refresh: vi.fn(async () => {}),
      setSessionMode: vi.fn(async () => {}),
      listSessionItems: vi.fn(async () => ({ items: [] })),
      getSessionOpeningMemory: vi.fn(async () => {
        fetchCount += 1
        return {
          sessionId: 's_dual',
          agentId: 'liora',
          status: fetchCount === 1 ? ('preview' as const) : ('committed' as const),
          mode: 'readonly' as const,
          coreMarkdown: fetchCount === 1 ? '- 预览态' : `- 已冻结第${String(fetchCount)}版`,
          coreLineCount: 1,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        }
      }),
    }

    let slotComp: ((props: Record<string, unknown>) => unknown) | null = null
    const ctx: RightWingContextLike & ApsisServiceLookupLike = {
      slots: {
        register(opts, comp) {
          if (opts.name === 'sidebar.right.pane.tab' && opts.key === APSIS_CONTEXT_TAB_ID) {
            slotComp = comp as unknown as (props: Record<string, unknown>) => unknown
          }
          return () => {}
        },
      },
      get(key: string) {
        if (key === 'apsisMemoryClient') return memoryClient
        if (key === 'sessions') return { binding: () => ({ eventSource }) }
        return undefined
      },
    }

    const ctrl = createRightWingController(ctx, { storage: null })
    try {
      await withDom(async ({ container, root }) => {
        const useChat = <R,>(selector: (snap: unknown) => R): R => selector(chatStore.getSnapshot())
        await act(async () => {
          root.render(createElement(slotComp! as never, { sessionId: 's_dual', useChat, t: tZh }))
          await flushMicrotasks()
        })
        expect(fetchCount).toBe(1)

        // Commit system/message in raw bindingEvents while useChat legacy.nodes is non-empty
        await act(async () => {
          eventSource.set({
            events: [
              {
                seq: 0,
                type: 'system/message',
                data: { message: { content: [{ type: 'text', text: '<apsis-memory-snapshot>v2</apsis-memory-snapshot>' }] } },
              },
            ],
          })
          await flushMicrotasks()
        })
        expect(fetchCount).toBe(2)

        // Replace system/message with a newer seq -> refreshes again
        await act(async () => {
          eventSource.set({
            events: [
              {
                seq: 0,
                type: 'system/message',
                data: { message: { content: [{ type: 'text', text: '<apsis-memory-snapshot>v2</apsis-memory-snapshot>' }] } },
              },
              {
                seq: 5,
                type: 'system/message',
                data: { message: { content: [{ type: 'text', text: '<apsis-memory-snapshot>v3-updated</apsis-memory-snapshot>' }] } },
              },
            ],
          })
          await flushMicrotasks()
        })
        expect(fetchCount).toBe(3)
        act(() => {
          container.querySelector('[data-wing-section="memory"]')?.querySelector('button')?.click()
        })
        expect(container.textContent).toContain('开场带入')
      })
    } finally {
      ctrl.dispose()
    }
  })

  it('UX4-R2-P2-07, UX4-R2-P2-06 & /btw lifecycle cleanup: preserves remounted draft across late followup, protects same-session tab switch and pending delete, and clears all UI state on parent delete & dispose', async () => {
    const branchA = { ...makeBranch('btw_a', 'Branch A'), parentSessionId: 's_r2_btw' }
    const branchB = { ...makeBranch('btw_b', 'Branch B'), parentSessionId: 's_r2_btw' }
    const branchC = { ...makeBranch('btw_c', 'Branch C'), parentSessionId: 's_r2_btw' }
    const btwStore = createMutableStore<ApsisBtwSnapshotLike | null>({
      revision: 1,
      branches: [branchA, branchB],
      hiddenSessionIds: ['btw_a', 'btw_b'],
    })

    let resolveFollowup!: () => void
    let resolveCreate!: (val: { branch: ApsisBtwBranchViewLike }) => void
    let resolveDelete!: () => void
    const btwClient: ApsisBtwClientLike = {
      store: btwStore,
      refresh: vi.fn(async () => {}),
      create: vi.fn(() => new Promise<{ branch: ApsisBtwBranchViewLike }>(r => { resolveCreate = r })),
      followup: vi.fn(() => new Promise<void>(r => { resolveFollowup = r })),
      deleteBranch: vi.fn(() => new Promise<void>(r => { resolveDelete = r })),
      promote: vi.fn(async () => ({ branch: branchA })),
      getMessages: vi.fn(async sid => ({
        sessionId: sid,
        parentSessionId: 's_r2_btw',
        running: false,
        streamRevision: 1,
        items: [],
      })),
    }

    let activeTab: { id: string; kind: string } = { id: 't_btw', kind: 'apsis-btw' }
    const openTabSpy = vi.fn((kind: string) => {
      activeTab = { id: `t_${kind}`, kind }
    })
    const sidebarRight: SidebarRightServiceLike = {
      mounted: createMutableStore<string | null>('s_r2_btw'),
      openTab: openTabSpy,
      active: () => activeTab,
      tabsIn: () => [activeTab],
      isExpanded: () => true,
    }
    const tabCtrl = createBtwTabController({
      slots: { register: () => () => {} },
      get: key => (key === 'sidebarRight' ? sidebarRight : undefined),
    })

    try {
      openBtwCard('s_r2_btw', 'btw_a')
      openTabSpy.mockClear()

      await withDom(async ({ container, root, changeInputValue }) => {
        const renderDocked = () =>
          root.render(
            createElement(ApsisBtwFloatingOverlay, {
              variant: 'docked',
              parentSessionId: 's_r2_btw',
              btwClient,
              t: tZh,
            }),
          )

        await act(async () => {
          renderDocked()
          await flushMicrotasks()
        })

        // 1. UX4-R2-P2-07: submit old draft on A -> unmount -> remount -> type "new text" -> late followup resolves -> "new text" MUST survive!
        const input1 = container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement
        act(() => {
          changeInputValue(input1, 'old text')
        })
        act(() => {
          ;(container.querySelector('[data-apsis-btw-action="send"]') as HTMLButtonElement).click()
        })
        await act(async () => {
          root.render(createElement('div'))
          await flushMicrotasks()
        })
        await act(async () => {
          renderDocked()
          await flushMicrotasks()
        })
        const input2 = container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement
        act(() => {
          changeInputValue(input2, 'new text')
        })
        await act(async () => {
          resolveFollowup()
          await flushMicrotasks()
        })
        expect(getBtwDraft('s_r2_btw', 'btw_a')).toBe('new text')
        expect((container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement).value).toBe('new text')

        // 2. UX4-R2-P2-06 (same-session tab switch): initiate create inside `/btw` -> switch to Terminal -> create resolves -> updates branch WITHOUT calling `openTab('apsis-btw')`
        act(() => {
          ;(container.querySelector('[data-apsis-btw-action="new-branch"]') as HTMLButtonElement).click()
        })
        act(() => {
          changeInputValue(
            container.querySelector('[data-apsis-btw-input="true"]') as HTMLTextAreaElement,
            'ask c',
          )
        })
        act(() => {
          ;(container.querySelector('[data-apsis-btw-action="send"]') as HTMLButtonElement).click()
        })
        activeTab = { id: 't_term', kind: 'terminal' }
        await act(async () => {
          resolveCreate({ branch: branchC })
          await flushMicrotasks()
        })
        expect(openTabSpy).not.toHaveBeenCalled()
        expect(getBtwCardUiState('s_r2_btw').activeBranchSessionId).toBe('btw_c')

        // 3. UX4-R2-P2-06 (external trigger race): `/btw` trigger creates branch -> user switches to B -> late create does NOT override B or call `openTab`
        act(() => {
          selectBtwBranch('s_r2_btw', 'btw_a')
        })
        const triggerSource = createBtwInputTriggerSource({
          getT: () => tZh,
          getBtwClient: () => btwClient,
        })
        const matched = triggerSource.matchSpace!({ sessionId: 's_r2_btw' }, '/btw')
        const triggerPromise = matched!.claim!.submit('external q')
        act(() => {
          selectBtwBranch('s_r2_btw', 'btw_b')
        })
        await act(async () => {
          resolveCreate({ branch: branchC })
          await triggerPromise
          await flushMicrotasks()
        })
        expect(getBtwCardUiState('s_r2_btw').activeBranchSessionId).toBe('btw_b')
        expect(openTabSpy).not.toHaveBeenCalled()

        // 4. UX4-R2-P2-06 (late delete vs composingNew): delete A pending -> remount + enter composingNew -> delete resolves -> stays composingNew!
        act(() => {
          selectBtwBranch('s_r2_btw', 'btw_a')
        })
        await act(async () => {
          renderDocked()
          await flushMicrotasks()
        })
        act(() => {
          ;(container.querySelector('[data-apsis-btw-action="delete"]') as HTMLButtonElement).click()
        })
        act(() => {
          ;(container.querySelector('[data-apsis-btw-action="confirm-delete"]') as HTMLButtonElement).click()
        })
        act(() => {
          setBtwComposingNew('s_r2_btw', true)
        })
        await act(async () => {
          resolveDelete()
          await flushMicrotasks()
        })
        expect(getBtwCardUiState('s_r2_btw').composingNew).toBe(true)

        // 5. Parent delete clears BOTH drafts and UI state
        act(() => {
          clearBtwStateForParent('s_r2_btw')
        })
        expect(getBtwDraft('s_r2_btw', 'btw_a')).toBe('')
        expect(getBtwCardUiState('s_r2_btw').open).toBe(false)
        expect(getBtwCardUiState('s_r2_btw').activeBranchSessionId).toBeNull()
        expect(getBtwCardUiState('s_r2_btw').composingNew).toBe(false)
      })

      // 6. Controller dispose clears ALL UI state (open / activeBranch / composingNew) + drafts
      openBtwCard('s_dispose_check', 'btw_a')
      setBtwComposingNew('s_dispose_check', true)
      tabCtrl.dispose()
      expect(getBtwCardUiState('s_dispose_check').open).toBe(false)
      expect(getBtwCardUiState('s_dispose_check').activeBranchSessionId).toBeNull()
      expect(getBtwCardUiState('s_dispose_check').composingNew).toBe(false)
    } finally {
      tabCtrl.dispose()
    }
  })

  it('UX4-R2-P2-09, UX4-R2-P2-10, UX4-R2-P2-15 & UX4-R2-P3-05: isolates corrupt split layouts during dispose, retires unpersisted guide auto-open across remount, dedupes raw+legacy tool screenshots, and preserves whitespace in tool mutation fallback', () => {
    // 1. UX4-R2-P2-09: corrupt split (missing `sizes`) must NOT abort subsequent valid keys OR unregistering slots
    const backing: Record<string, string> = {
      'dsh.sidebar-right.v1.s_corrupt': JSON.stringify({
        bySession: {
          s_corrupt: {
            layout: {
              nodes: {
                split_bad: { kind: 'split', id: 'split_bad', axis: 'row', children: ['p1', 'p2'] },
                p1: { kind: 'pane', id: 'p1', host: 'dock', tabs: ['t1'], activeTabId: 't1' },
                p2: { kind: 'pane', id: 'p2', host: 'dock', tabs: ['t2'], activeTabId: 't2' },
              },
              tabs: {
                t1: { id: 't1', kind: 'apsis-context', contentId: 'apsis-context', title: 'Ctx' },
                t2: { id: 't2', kind: 'terminal', contentId: 'terminal', title: 'Term' },
              },
              rootId: 'split_bad',
              floats: [],
              activePaneId: 'p1',
              expanded: true,
              mode: 'push',
            },
            minted: 2,
          },
        },
      }),
      'dsh.sidebar-right.v1.s_valid': JSON.stringify({
        bySession: {
          s_valid: {
            layout: {
              nodes: {
                p1: { kind: 'pane', id: 'p1', host: 'dock', tabs: ['t1'], activeTabId: 't1' },
              },
              tabs: {
                t1: { id: 't1', kind: 'apsis-context', contentId: 'apsis-context', title: 'Ctx' },
              },
              rootId: 'p1',
              floats: [],
              activePaneId: 'p1',
              expanded: true,
              mode: 'push',
            },
            minted: 1,
          },
        },
      }),
    }
    const storage: SidebarLayoutStorageLike = {
      get length() {
        return Object.keys(backing).length
      },
      key: idx => Object.keys(backing)[idx] ?? null,
      getItem: k => (k in backing ? backing[k]! : null),
      setItem: (k, v) => {
        backing[k] = v
      },
      removeItem: k => {
        delete backing[k]
      },
    }

    const unregisterSpy = vi.fn()
    const ctrl = createRightWingController(
      {
        slots: { register: () => unregisterSpy },
        sidebarRightTabs: { register: () => unregisterSpy },
      },
      { storage },
    )
    expect(() => ctrl.dispose()).not.toThrow()
    expect(backing['dsh.sidebar-right.v1.s_valid']).toBeUndefined()
    expect(unregisterSpy).toHaveBeenCalled()

    // 2. UX4-R2-P2-10: unpersisted session retires initial auto-open permanently after seeing Terminal -> Guide -> remount at 1700px
    let viewportWidth = 1360
    const mountedStore = createMutableStore<string | null>('s_remount')
    const openTabsStore = createMutableStore<
      readonly { readonly sessionId: string; readonly tabId: string; readonly kind: string }[]
    >([])
    const openTabSpy = vi.fn()
    const sr: SidebarRightServiceLike = {
      mounted: mountedStore,
      openTabs: openTabsStore,
      tabsIn: sid =>
        openTabsStore
          .getSnapshot()
          .filter(e => e.sessionId === sid)
          .map(e => ({ id: e.tabId, kind: e.kind })),
      openTab: openTabSpy,
      isExpanded: () => true,
    }
    const ctrl2 = createRightWingController(
      { slots: { register: () => () => {} }, sidebarRight: sr },
      { storage: null, getViewportWidth: () => viewportWidth },
    )
    try {
      // User opens terminal, then opens Guide, then closes terminal
      openTabsStore.set([{ sessionId: 's_remount', tabId: 't1', kind: 'terminal' }])
      openTabsStore.set([
        { sessionId: 's_remount', tabId: 't1', kind: 'terminal' },
        { sessionId: 's_remount', tabId: 'g1', kind: 'guide' },
      ])
      openTabsStore.set([{ sessionId: 's_remount', tabId: 'g1', kind: 'guide' }])
      // Switch away, widen viewport to 1700, remount `s_remount` -> Guide MUST NOT be replaced!
      mountedStore.set('s_other')
      viewportWidth = 1700
      openTabSpy.mockClear()
      mountedStore.set('s_remount')
      expect(openTabSpy).not.toHaveBeenCalled()
    } finally {
      ctrl2.dispose()
    }

    // 3. UX4-R2-P2-15: same browser screenshot in raw `tool/result` (`data.message.source.callId`) + `ToolResultNode` (`callId`) counts as 1
    const dedupedMedia = aggregateContextMediaWithMeta([
      {
        kind: 'tool-result',
        seq: 145,
        callId: 'call_shared_shot',
        name: 'browser',
        content: [
          { type: 'text', text: '{"ok":true}' },
          { type: 'image', attachment: { attachmentId: 'sha256:dup1', mediaType: 'image/jpeg', bytes: 9000 } },
        ],
      } as unknown as Record<string, unknown>,
      {
        type: 'tool/result',
        seq: 145,
        data: {
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call_shared_shot' },
            content: [
              { type: 'image', attachment: { attachmentId: 'sha256:dup1', mediaType: 'image/jpeg', bytes: 9000 } },
            ],
          },
        },
      },
    ])
    expect(dedupedMedia.items).toHaveLength(0)
    expect(dedupedMedia.collapsedToolScreenshotCount).toBe(1)

    // 4. UX4-R2-P3-05: tool mutation fallback (without `meta.path`) preserves leading/trailing whitespace
    const spacedChanges = extractChangedFilesFromDeliverables({
      events: [
        {
          type: 'tool/call',
          seq: 1,
          data: {
            turn: 1,
            callId: 'call_ws_1',
            name: 'write',
            arguments: JSON.stringify({ file_path: ' intro.md ', content: 'hi' }),
          },
        },
        {
          type: 'tool/result',
          seq: 2,
          data: {
            message: { role: 'tool', isError: false, source: { kind: 'tool', callId: 'call_ws_1' } },
          },
        },
      ],
    })
    expect(spacedChanges.map(c => c.path)).toEqual([' intro.md '])
  })

  it('UX4-R3-P2-06: prevents late /btw create from re-expanding a manually collapsed rightbar or hijacking focus after cross-session initiation', async () => {
    const branchNew = { ...makeBranch('btw_r3_new', 'R3 New'), parentSessionId: 's_r3_a' }
    let resolveCreate!: (val: { branch: ApsisBtwBranchViewLike }) => void
    const btwClient: ApsisBtwClientLike = {
      store: createMutableStore<ApsisBtwSnapshotLike | null>({
        revision: 1,
        branches: [],
        hiddenSessionIds: [],
      }),
      refresh: vi.fn(async () => {}),
      create: vi.fn(
        () =>
          new Promise<{ branch: ApsisBtwBranchViewLike }>(r => {
            resolveCreate = r
          }),
      ),
      followup: vi.fn(async () => ({ branch: branchNew })),
      promote: vi.fn(async () => ({ branch: branchNew })),
      getMessages: vi.fn(async () => ({
        sessionId: branchNew.sessionId,
        parentSessionId: 's_r3_a',
        running: false,
        streamRevision: 1,
        items: [],
      })),
    }

    const mountedStore = createMutableStore<string | null>('s_r3_a')
    let expanded = true
    let activeTab: { id: string; kind: string } = { id: 't_ctx', kind: 'apsis-context' }
    const openTabSpy = vi.fn((kind: string) => {
      expanded = true
      activeTab = { id: `t_${kind}`, kind }
    })
    const sidebarRight: SidebarRightServiceLike = {
      mounted: mountedStore,
      openTab: openTabSpy,
      active: () => activeTab,
      tabsIn: () => [activeTab],
      isExpanded: () => expanded,
    }

    const tabCtrl = createBtwTabController({
      slots: { register: () => () => {} },
      get: key => (key === 'sidebarRight' ? sidebarRight : undefined),
    })

    try {
      const triggerSource = createBtwInputTriggerSource({
        getT: () => tZh,
        getBtwClient: () => btwClient,
      })

      // Case 1: User starts `/btw` while rightbar is expanded, then manually collapses rightbar before create settles
      const matched1 = triggerSource.matchSpace!({ sessionId: 's_r3_a' }, '/btw')
      const p1 = matched1!.claim!.submit('collapse test')
      expanded = false
      resolveCreate({ branch: branchNew })
      await p1
      expect(getBtwCardUiState('s_r3_a').activeBranchSessionId).toBe('btw_r3_new')
      expect(openTabSpy).not.toHaveBeenCalled()
      expect(expanded).toBe(false)

      // Case 2: Session B is mounted while `/btw` is initiated for Session A (Atlas), then user switches to A's Terminal
      clearBtwStateForParent('s_r3_a')
      mountedStore.set('s_r3_b')
      expanded = true
      activeTab = { id: 't_b_ctx', kind: 'apsis-context' }
      const matched2 = triggerSource.matchSpace!({ sessionId: 's_r3_a' }, '/btw')
      const p2 = matched2!.claim!.submit('atlas cross-session test')
      // User switches to A and opens Terminal before create resolves
      mountedStore.set('s_r3_a')
      activeTab = { id: 't_a_term', kind: 'terminal' }
      resolveCreate({ branch: branchNew })
      await p2
      expect(getBtwCardUiState('s_r3_a').activeBranchSessionId).toBe('btw_r3_new')
      expect(openTabSpy).not.toHaveBeenCalled()
      expect(activeTab.kind).toBe('terminal')
    } finally {
      tabCtrl.dispose()
    }
  })
})

describe('UX-4 Round 2 Codex Review Regressions (P1-02..P3-04)', () => {
  it('P1-02 & P2-02: markInheritedBtwFlowNodes handles real DSH nested [data-slot="conversation.chat.flow"] and gates [data-chat-history] hiding on confirmed fork divider', () => {
    const mk = (attrs: Record<string, string>, children: ReturnType<typeof mk>[] = []) => {
      const map = new Map<string, string>(Object.entries(attrs))
      const el = {
        children,
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          map.set(k, v)
        },
        hasAttribute: (k: string) => map.has(k),
        removeAttribute: (k: string) => {
          map.delete(k)
        },
        querySelector: (sel: string): unknown => {
          if (sel === '[data-chat-flow]') {
            return children.find(c => c.hasAttribute('data-chat-flow')) ?? null
          }
          return null
        },
      }
      return el
    }

    const parentTurn = mk({ 'data-chat-flow-kind': 'user' })
    const divider = mk({ 'data-chat-flow-kind': 'inherited-history' })
    const btwTurn = mk({ 'data-chat-flow-kind': 'turn-tail' })
    const historyBtn = mk({ 'data-chat-history': 'true' })
    const slotWrap = mk({ 'data-slot': 'conversation.chat.flow' }, [btwTurn])
    const flowEl = mk({ 'data-chat-flow': 'true' }, [historyBtn, slotWrap])
    const rootEl = mk({ 'data-apsis-btw-embedded': 'true' }, [flowEl])

    // Before fork divider loads (e.g. long /btw branch): fork not reached -> [data-chat-history] stays usable!
    expect(markInheritedBtwFlowNodes(rootEl as unknown as Element)).toBe(false)
    expect(rootEl.hasAttribute('data-apsis-btw-reached-fork')).toBe(false)
    expect(btwTurn.hasAttribute('data-apsis-btw-inherited')).toBe(false)

    // Once history loads and inherited-history divider arrives inside [data-slot="conversation.chat.flow"]:
    slotWrap.children = [parentTurn, divider, btwTurn]
    expect(markInheritedBtwFlowNodes(rootEl as unknown as Element)).toBe(true)
    expect(rootEl.getAttribute('data-apsis-btw-reached-fork')).toBe('true')
    expect(parentTurn.getAttribute('data-apsis-btw-inherited')).toBe('true')
    expect(divider.getAttribute('data-apsis-btw-inherited')).toBe('true')
    expect(btwTurn.hasAttribute('data-apsis-btw-inherited')).toBe(false)
    expect(historyBtn.hasAttribute('data-apsis-btw-inherited')).toBe(false)
  })

  it('P1-03: embedded /btw artifact opens source session B in canvas (never falls back to A) and Star Atlas context intercepts embedded artifact clicks', async () => {
    const htmlA = '<!doctype html><html><body><h1>Session A</h1></body></html>'
    const htmlB = '<!doctype html><html><body><h1>Session B</h1></body></html>'
    const openedTabs: Array<{ kind: string; options?: Record<string, unknown> }> = []
    let registeredCanvasSlot: ((props: Record<string, unknown>) => unknown) | null = null
    let registeredHtmlFence: ((props: Record<string, unknown>) => unknown) | null = null

    const store = createArtifactStore()
    store.registerLiveBlock('s_a', { kind: 'html', lang: 'html', code: htmlA, origin: 'chat' })

    const ctrl = createArtifactsController(
      {
        slots: {
          register(opts, comp) {
            if (opts.name === 'sidebar.right.pane.tab') {
              registeredCanvasSlot = comp as unknown as (props: Record<string, unknown>) => unknown
            }
            if (opts.name === 'conversation.chat.markdown.fence' && opts.key === 'html') {
              registeredHtmlFence = comp as unknown as (props: Record<string, unknown>) => unknown
            }
            return () => {}
          },
        },
        sidebarRight: {
          mounted: createMutableStore<string | undefined>('s_a'),
          openTab(kind, options) {
            openedTabs.push({ kind, options })
          },
        },
      },
      { store, resolveT: () => tZh },
    )

    try {
      // Clicking artifact from /btw session B while main rightbar is mounted on A
      expect(ctrl.openInCanvas('s_b', { kind: 'html', lang: 'html', code: htmlB, origin: 'chat' })).toBe(true)
      const openParams = (openedTabs[0]?.options?.params ?? {}) as Record<string, unknown>
      expect(openParams.sourceSessionId).toBe('s_b')
      expect(typeof openParams.fingerprint).toBe('string')

      await withDom(async ({ container, root }) => {
        const CanvasSlot = registeredCanvasSlot as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        await act(async () => {
          root.render(
            createElement(CanvasSlot, {
              sessionId: 's_a',
              useChat: () => ({ messages: [{ role: 'assistant', content: `\`\`\`html\n${htmlA}\n\`\`\`` }] }),
              useTabInfo: () => ({
                tab: { navigation: { revision: 1, params: openParams } },
              }),
            }),
          )
          await Promise.resolve()
        })
        const iframe = container.querySelector('[data-apsis-artifact-iframe="true"]') as
          | (HTMLElement & { srcdoc?: string })
          | null
        expect(iframe).not.toBeNull()
        const renderedDoc =
          iframe?.getAttribute('srcdoc') ||
          iframe?.getAttribute('srcDoc') ||
          iframe?.srcdoc ||
          ''
        expect(renderedDoc).toContain('Session B')
        expect(renderedDoc).not.toContain('Session A')

        // Missing explicitly navigated fingerprint MUST NOT silently fall back to unrelated artifact A
        const missingFp = buildArtifactFingerprint('html', 'html', '<div>Missing</div>')
        const scannedA = scanArtifactsFromSources([`\`\`\`html\n${htmlA}\n\`\`\``])
        await act(async () => {
          root.render(
            createElement(ArtifactCanvasTab, {
              sessionId: 's_a',
              groups: scannedA.groups,
              entries: scannedA.entries,
              store,
              navigationParams: { fingerprint: missingFp },
              navigationRevision: 2,
              t: tZh,
            }),
          )
          await Promise.resolve()
        })
        expect(container.querySelector('[data-apsis-artifact-canvas="empty"]')).not.toBeNull()

        // Star Atlas embedded artifact opener context intercepts fence click instead of touching inert rightbar
        const atlasOpened: Array<{ kind: string; code: string }> = []
        const HtmlFence = registeredHtmlFence as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        openedTabs.length = 0
        await act(async () => {
          root.render(
            createElement(
              ApsisEmbeddedArtifactOpenContext.Provider,
              {
                value: req => {
                  atlasOpened.push({ kind: req.kind, code: req.code })
                  return true
                },
              },
              createElement(HtmlFence, {
                sessionId: 's_b',
                lang: 'html',
                code: htmlB,
                streaming: false,
                children: createElement('pre', null, htmlB),
              }),
            ),
          )
          await Promise.resolve()
        })
        const previewBtn = container.querySelector('[data-apsis-artifact-action="preview"]') as HTMLElement | null
        expect(previewBtn).not.toBeNull()
        act(() => {
          previewBtn?.click()
        })
        expect(atlasOpened).toEqual([{ kind: 'html', code: htmlB }])
        expect(openedTabs).toHaveLength(0)
      })
    } finally {
      ctrl.dispose()
    }
  })

  it('P2-01: blocks nested /btw invocation inside an unpromoted /btw branch', async () => {
    const btwSnap: ApsisBtwSnapshotLike = {
      revision: 1,
      branches: [
        {
          sessionId: 'btw_child_1',
          parentSessionId: 's_parent_1',
          title: 'Nested',
          firstQuestion: 'q1',
          memoryMode: 'readonly',
          promoted: false,
          forkedAtSeq: 2,
          inheritedEventCount: 2,
          running: false,
          messageCount: 1,
          streamRevision: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      branchesByParent: {},
      hiddenSessionIds: ['btw_child_1'],
    }
    const createSpy = vi.fn(async () => ({ branch: btwSnap.branches[0]! }))
    const btwClient: ApsisBtwClientLike = {
      store: createMutableStore<ApsisBtwSnapshotLike | null>(btwSnap),
      create: createSpy,
      followup: vi.fn(async () => ({})),
      cancel: vi.fn(async () => ({})),
      promote: vi.fn(async () => ({ branch: btwSnap.branches[0]! })),
      getMessages: vi.fn(async () => ({
        sessionId: 'btw_child_1',
        running: false,
        memoryMode: 'readonly',
        streamRevision: 1,
        items: [],
      })),
    }
    const source = createBtwInputTriggerSource({
      getT: () => tZh,
      getBtwClient: () => btwClient,
    })

    expect(await source.candidates({ sessionId: 'btw_child_1' }, { position: 'leading', query: 'btw' })).toEqual([])
    expect(source.matchSpace!({ sessionId: 'btw_child_1' }, '/btw')).toBeUndefined()
    await expect(source.matchEnter!({ sessionId: 'btw_child_1' }, '/btw nested question')).rejects.toThrow(
      tZh('btw.card.nestedBtwDisabled'),
    )
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('P2-03 & P2-04: useAtlasLiveSession resets stale running across idle switch and useAtlasEmbeddedSessionObserver projects moons & running with zero duplicate retain', async () => {
    const retainSpy = vi.fn()
    const eventStore = createMutableStore<{
      readonly entries: readonly { readonly event: Record<string, unknown> }[]
    }>({
      entries: [],
    })
    const sessionStore = createMutableStore<{ readonly running: boolean }>({ running: true })
    const fakeBinding = { eventSource: eventStore, session: sessionStore }
    const stableSessionRef = { ready: Promise.resolve(fakeBinding) }
    const fakeCtx: ApsisServiceLookupLike = {
      get: key =>
        key === 'sessions'
          ? {
              retain: retainSpy,
              binding: (id: string) => (id === 's_emb_1' ? fakeBinding : undefined),
            }
          : undefined,
    }

    const hydrated: Array<{ sid: string; moonCount: number }> = []
    let latestLiveRunning = false
    let latestObs: { moons: readonly unknown[]; running: boolean } = { moons: [], running: false }

    function Probe(props: { readonly sessionId: string; readonly hostRunning: boolean; readonly embedded: boolean }) {
      const live = useAtlasLiveSession({
        ctx: fakeCtx,
        sessionId: props.sessionId,
        isGroup: false,
        isArchived: false,
        enabled: !props.embedded,
        hostRunning: props.hostRunning,
      })
      const obs = useAtlasEmbeddedSessionObserver({
        ctx: fakeCtx,
        sessionId: props.sessionId,
        sessionRef: stableSessionRef,
        enabled: props.embedded,
        hostRunning: props.hostRunning,
        onMoonsHydrated: (sid, moons) => {
          hydrated.push({ sid, moonCount: moons?.length ?? 0 })
        },
      })
      latestLiveRunning = live.snapshot.running
      latestObs = obs
      return null
    }

    await withDom(async ({ root }) => {
      // A idle -> running -> idle -> switch to idle B while live hook is disabled (`embedded = true`):
      await act(async () => {
        root.render(createElement(Probe, { sessionId: 's_a', hostRunning: false, embedded: true }))
      })
      expect(latestLiveRunning).toBe(false)
      await act(async () => {
        root.render(createElement(Probe, { sessionId: 's_a', hostRunning: true, embedded: true }))
      })
      expect(latestLiveRunning).toBe(true)
      await act(async () => {
        root.render(createElement(Probe, { sessionId: 's_a', hostRunning: false, embedded: true }))
      })
      expect(latestLiveRunning).toBe(false)
      await act(async () => {
        root.render(createElement(Probe, { sessionId: 's_b', hostRunning: false, embedded: true }))
      })
      expect(latestLiveRunning).toBe(false)

      // Embedded observer attaches to existing binding for `s_emb_1` WITHOUT calling retain()!
      await act(async () => {
        root.render(createElement(Probe, { sessionId: 's_emb_1', hostRunning: false, embedded: true }))
        await Promise.resolve()
      })
      expect(retainSpy).not.toHaveBeenCalled()
      expect(latestObs.running).toBe(true)

      // Live event arrives with an HTML artifact -> moons update & notify Star Atlas immediately!
      await act(async () => {
        eventStore.set({
          entries: [
            {
              event: {
                type: 'assistant/message',
                seq: 3,
                data: {
                  message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: '```html\n<div>Moon Live</div>\n```' }],
                  },
                },
              },
            },
          ],
        })
        sessionStore.set({ running: false })
        await Promise.resolve()
      })
      expect(latestObs.running).toBe(false)
      expect(latestObs.moons.length).toBeGreaterThan(0)
      expect(hydrated.some(h => h.sid === 's_emb_1' && h.moonCount > 0)).toBe(true)
    })
  })

  it('P2-05, P2-06, P2-07, P3-03, P3-04: Wing media identity isolation, opening error fallback, Guide third-party actions / live shortcuts / canonical workspace check', async () => {
    // P2-05: Two distinct user messages with `a/chart.png` and `b/chart.png` MUST remain separate items!
    const mediaRes = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            attachments: [{ attachmentId: 'a', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' }],
          },
        },
      },
      {
        type: 'user/message',
        seq: 2,
        data: {
          message: {
            attachments: [
              {
                attachmentId: 'b',
                name: 'chart.png',
                path: 'b/chart.png',
                mimeType: 'image/png',
                thumbnailUrl: 'data:image/png;base64,BBB',
              },
            ],
          },
        },
      },
    ])
    expect(mediaRes.items).toHaveLength(2)
    expect(mediaRes.items[0]?.path).toBe('a/chart.png')
    expect(mediaRes.items[0]?.thumbnailUrl).toBeUndefined()
    expect(mediaRes.items[1]?.path).toBe('b/chart.png')
    expect(mediaRes.items[1]?.thumbnailUrl).toBe('data:image/png;base64,BBB')

    // P2-06: Opening memory error MUST render with retry button even when visibleSections is empty!
    const retryOpening = vi.fn()
    await withDom(async ({ container, root }) => {
      await act(async () => {
        root.render(
          createElement(ApsisConversationWing, {
            data: EMPTY_WING_CONVERSATION_DATA,
            sessionId: 's_err',
            openingError: 'Network error',
            onRetryOpeningMemory: retryOpening,
            t: tZh,
          }),
        )
      })
      const errNode = container.querySelector('[data-wing-opening-error="true"]')
      expect(errNode).not.toBeNull()
      expect(container.querySelector('[data-apsis-wing-empty="true"]')).toBeNull()
      act(() => {
        errNode?.querySelector('button')?.click()
      })
      expect(retryOpening).toHaveBeenCalledTimes(1)
    })

    // P2-07 & P3-03 & P3-04: Guide yields to third-party guide.actions (not builtin entry-customization),
    // reads live shortcuts catalog, and respects canonical Daily Chat workspace mapping
    let guideSelectFn: ((owner: unknown) => unknown) | undefined
    let guideComponent: ((props: Record<string, unknown>) => unknown) | undefined
    let guideActionsEntries: Array<{ id?: string; options?: { id?: string; key?: string } }> = [
      { options: { id: 'entry-customization' } },
    ]
    const shortcutsCatalog = createMutableStore([
      { id: 'workspace.files', keys: ['⌘', 'P'] },
      { id: 'terminal.new', keys: ['Ctrl', '`'] },
    ])
    const sessionsStore = createMutableStore({
      byId: {
        s_daily: { id: 's_daily', cwd: '/tmp/placeholder', projectionValues: { agentPreset: 'apsis-chat' } },
      },
    })
    const workspacesStore = createMutableStore({
      items: [{ workspaceId: 'ws_1', sessionIds: ['s_daily'] }],
    })

    const ctrl = createRightWingController(
      {
        sidebarRightTabs: {
          register: () => () => {},
          guide: () => [
            { id: 'files', kind: 'files', title: () => '文件', description: () => '' },
          ],
          subscribe: () => () => {},
        },
        sidebarRight: {
          mounted: createMutableStore<string | undefined>('s_daily'),
          openTab: () => {},
        },
        slots: {
          register(opts, comp) {
            if (opts.name === 'sidebar.right.tab.guide') {
              guideSelectFn = opts.select
              guideComponent = comp as unknown as (props: Record<string, unknown>) => unknown
            }
            return () => {}
          },
          entriesOfSlot(slotName) {
            if (slotName === 'sidebar.right.tab.guide.actions') return guideActionsEntries
            return []
          },
        },
        get(key: string) {
          if (key === 'shortcuts') return { catalog: shortcutsCatalog }
          if (key === 'sessions') return { list: sessionsStore }
          if (key === 'workspaces') return { list: workspacesStore }
          return undefined
        },
      },
      { resolveT: () => tZh },
    )

    try {
      // Built-in `entry-customization` stays replaced by Apsis Guide
      expect(guideSelectFn?.({})).toBe(true)
      // Third-party `guide.actions` yields cleanly (`null`) to DSH GuideBody
      guideActionsEntries = [
        { options: { id: 'entry-customization' } },
        { options: { id: 'third-party-plugin-action' } },
      ]
      expect(guideSelectFn?.({})).toBeNull()

      await withDom(async ({ container, root }) => {
        const GuideSlot = guideComponent as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        await act(async () => {
          root.render(createElement(GuideSlot, { sessionId: 's_daily' }))
        })
        // P3-03 & R2-14: renders runtime macOS shortcut `⌘ P` without bogus `+` duplication
        expect(container.textContent).toContain('⌘ P')
        expect(container.textContent).not.toContain('Ctrl + Alt + P')
        // P3-04: `apsis-chat` with placeholder workspaceId still marked as needing workspace!
        expect(container.querySelector('[data-apsis-guide-badge="needs-workspace"]')).not.toBeNull()

        // R2-14: DSH Windows `presentBinding` keys already contain `'+'` -> MUST render `Ctrl + Alt + P` (NOT `Ctrl + + + Alt + + + P`)!
        await act(async () => {
          shortcutsCatalog.set([
            { id: 'workspace.files', keys: ['Ctrl', '+', 'Alt', '+', 'P'] },
            { id: 'terminal.new', keys: ['Ctrl', '+', '`'] },
          ])
        })
        expect(container.textContent).toContain('Ctrl + Alt + P')
        expect(container.textContent).not.toContain('+ +')
      })
    } finally {
      ctrl.dispose()
    }
  })

  it('P2-08, P2-09, P3-01, P3-02: Artifacts diagram zoom preserves base layout width, card keyboard a11y isolates buttons, full HTML honors light backdrop, and select manages focus', async () => {
    // P3-01: Full HTML doc differs cleanly between theme and light backdrop while keeping CSP strictly first
    const fullHtml = '<!DOCTYPE html><html><head><title>Full</title></head><body>Hi</body></html>'
    const darkDoc = buildArtifactSandboxSrcDoc({
      kind: 'html',
      code: fullHtml,
      title: 'Full',
      allowExternal: false,
      backdrop: 'theme',
    })
    const lightDoc = buildArtifactSandboxSrcDoc({
      kind: 'html',
      code: fullHtml,
      title: 'Full',
      allowExternal: false,
      backdrop: 'light',
    })
    expect(lightDoc).not.toBe(darkDoc)
    expect(lightDoc).toContain('data-apsis-backdrop="light"')
    expect(lightDoc.indexOf('Content-Security-Policy')).toBeLessThan(lightDoc.indexOf('data-apsis-backdrop="light"'))

    await withDom(async ({ container, doc, root }) => {
      // P2-09: Pressing Enter on "View Source" inside ArtifactCardBlock MUST NOT bubble to open canvas!
      const openCanvasSpy = vi.fn()
      await act(async () => {
        root.render(
          createElement(
            ArtifactCardBlock,
            {
              lang: 'html',
              code: '<div>Card</div>',
              streaming: false,
              t: tZh,
              onOpenInCanvas: openCanvasSpy,
            },
            createElement('pre', null, '<div>Card</div>'),
          ),
        )
      })
      const toggleBtn = container.querySelector('[data-apsis-artifact-action="toggle-source"]') as HTMLElement | null
      expect(toggleBtn).not.toBeNull()
      act(() => {
        toggleBtn?.focus()
        toggleBtn?.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      expect(openCanvasSpy).not.toHaveBeenCalled()

      // P2-08 & P3-02: Diagram 200% zoom keeps unshrunk base iframe width (400px -> scaled 800px box) and GlassArtifactSelect restores trigger focus
      const svgCode1 = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>'
      const svgCode2 = '<svg viewBox="0 0 100 100"><rect width="80" height="80"/></svg>'
      const scanned = scanArtifactsFromSources([
        `\`\`\`svg title="Diagram One"\n${svgCode1}\n\`\`\`\n\`\`\`svg title="Diagram Two"\n${svgCode2}\n\`\`\``,
      ])
      const artStore = createArtifactStore()
      await act(async () => {
        root.render(
          createElement(ArtifactCanvasTab, {
            sessionId: 's_art_zoom',
            groups: scanned.groups,
            entries: scanned.entries,
            store: artStore,
            t: tZh,
          }),
        )
        await Promise.resolve()
      })

      // Click zoom in 4 times (100 -> 200%)
      const zoomInBtn = container.querySelector('[data-apsis-artifact-zoom-action="in"]') as HTMLElement | null
      expect(zoomInBtn).not.toBeNull()
      await act(async () => {
        zoomInBtn?.click()
        zoomInBtn?.click()
        zoomInBtn?.click()
        zoomInBtn?.click()
        await Promise.resolve()
      })
      const scaleBox = container.querySelector('[data-apsis-artifact-scale-box="true"]') as HTMLElement | null
      expect(scaleBox).not.toBeNull()
      expect(scaleBox?.style.width).toBe('800px')
      expect(scaleBox?.style.height).toBe('1000px')
      const frameWrap = scaleBox?.firstChild as HTMLElement | null
      expect(frameWrap?.style.width).toBe('400px')
      expect(frameWrap?.style.transform).toContain('scale(2.00)')

      // P3-02: GlassArtifactSelect focuses active option on open and restores focus to trigger on Escape
      const selectTrigger = container.querySelector('[data-apsis-artifact-select="group"]') as HTMLElement | null
      expect(selectTrigger).not.toBeNull()
      await act(async () => {
        selectTrigger?.click()
        await Promise.resolve()
      })
      const activeElWhenOpen = doc.activeElement as HTMLElement | null
      expect(activeElWhenOpen?.getAttribute('role')).toBe('option')
      await act(async () => {
        activeElWhenOpen?.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event,
        )
        await Promise.resolve()
      })
      expect(doc.activeElement).toBe(selectTrigger)
    })
  })

  it('R2-03, R2-04, R2-05, R2-06, R2-10, R2-11, R2-12, R2-13: closes all Codex Round 2 findings across Wing, Guide, Artifacts & Canvas', async () => {
    // R2-03: Same path with different attachmentId across two messages MUST NOT cross-attach thumbnail,
    // AND nameless/pathless same-name same-size files across two messages MUST stay separate!
    const r203 = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            attachments: [{ attachmentId: 'file1', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' }],
          },
        },
      },
      {
        type: 'user/message',
        seq: 2,
        data: {
          message: {
            attachments: [{ attachmentId: 'file2', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' }],
            content: [{ type: 'image', name: 'chart.png', mimeType: 'image/png', thumbnailUrl: 'data:image/png;base64,FILE2' }],
          },
        },
      },
      {
        type: 'user/message',
        seq: 3,
        data: { message: { attachments: [{ type: 'file', name: 'notes.txt', sizeBytes: 120 }] } },
      },
      {
        type: 'user/message',
        seq: 4,
        data: { message: { attachments: [{ type: 'file', name: 'notes.txt', sizeBytes: 120 }] } },
      },
    ])
    const chart1 = r203.items.find(i => i.id === 'file1')
    const chart2 = r203.items.find(i => i.id === 'file2')
    expect(chart1?.thumbnailUrl).toBeUndefined()
    expect(chart2?.thumbnailUrl).toBe('data:image/png;base64,FILE2')
    expect(r203.items.filter(i => i.name === 'notes.txt')).toHaveLength(2)

    // R2-04: 2-space indented, ordered-list nested, and blockquote nested HTML fences dedent to match DSH parser
    const expectedHtml = '<div>Hello</div>\n<p>World</p>'
    const indentedMd = '  ```html\n  <div>Hello</div>\n  <p>World</p>\n  ```'
    const listMd = '1. Demo\n   ```html\n   <div>Hello</div>\n   <p>World</p>\n   ```'
    const quoteMd = '> ```html\n> <div>Hello</div>\n> <p>World</p>\n> ```'
    for (const md of [indentedMd, listMd, quoteMd]) {
      const scanned = scanArtifactsFromSources([md])
      expect(scanned.entries).toHaveLength(1)
      expect(scanned.entries[0]?.code).toBe(expectedHtml)
      expect(
        buildArtifactFingerprint(
          scanned.entries[0]!.kind,
          scanned.entries[0]!.lang,
          scanned.entries[0]!.code,
          scanned.entries[0]!.meta,
        ),
      ).toBe(buildArtifactFingerprint('html', 'html', expectedHtml))
    }

    // R2-13: Full HTML light backdrop uses zero-specificity `:where(:root)` so bare `html` rules win
    const lightDoc = buildArtifactSandboxSrcDoc({
      kind: 'html',
      code: '<!DOCTYPE html><html><head><style>html{background:#123456;}</style></head><body>Hi</body></html>',
      title: 'Full',
      allowExternal: false,
      backdrop: 'light',
    })
    expect(lightDoc).toContain(':where(:root){color-scheme:light;background:#ffffff;}')

    // R2-11: Hot-registering a third-party `guide.actions` while Guide is open unregisters Apsis Guide slot immediately
    let guideRegistered = false
    let guideActions = [{ options: { id: 'entry-customization' } }]
    const actionListeners = new Set<() => void>()
    const guideCtrl = createRightWingController(
      {
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: { mounted: createMutableStore<string | undefined>('s_1'), openTab: () => {} },
        slots: {
          register(opts) {
            if (opts.name === 'sidebar.right.tab.guide') {
              guideRegistered = true
              return () => {
                guideRegistered = false
              }
            }
            return () => {}
          },
          entriesOfSlot(name) {
            if (name === 'sidebar.right.tab.guide.actions') return guideActions
            return []
          },
          subscribe(name, fn) {
            if (name === 'sidebar.right.tab.guide.actions') {
              actionListeners.add(fn)
              return () => actionListeners.delete(fn)
            }
            return () => {}
          },
        },
      },
      { resolveT: () => tZh },
    )
    try {
      expect(guideRegistered).toBe(true)
      guideActions = [{ options: { id: 'entry-customization' } }, { options: { id: 'plugin-x' } }]
      for (const fn of [...actionListeners]) fn()
      expect(guideRegistered).toBe(false)
      guideActions = [{ options: { id: 'entry-customization' } }]
      for (const fn of [...actionListeners]) fn()
      expect(guideRegistered).toBe(true)
    } finally {
      guideCtrl.dispose()
    }

    await withDom(async ({ container, root }) => {
      // R2-10: Opening loading displays even when media section exists without memory section,
      // AND simultaneous memoryError + openingError both surface in zero-section state!
      await act(async () => {
        root.render(
          createElement(ApsisConversationWing, {
            data: {
              ...EMPTY_WING_CONVERSATION_DATA,
              media: [{ id: 'm1', name: 'pic.png', mediaKind: 'image' }],
            },
            sessionId: 's_r210',
            openingLoading: true,
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-wing-opening-loading="true"]')).not.toBeNull()

      await act(async () => {
        root.render(
          createElement(ApsisConversationWing, {
            data: EMPTY_WING_CONVERSATION_DATA,
            sessionId: 's_r210b',
            memoryError: 'Saved failed',
            openingError: 'Opening failed',
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-wing-memory-error="true"]')).not.toBeNull()
      expect(container.querySelector('[data-wing-opening-error="true"]')).not.toBeNull()

      // R2-05: Re-retaining a `/btw` branch produces a new binding -> Canvas switches from stale dead binding to fresh binding!
      const binding1Events = createMutableStore({
        entries: [{ event: { type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '```html\n<div>Old</div>\n```' }] } } } }],
      })
      const binding2Events = createMutableStore({
        entries: [
          { event: { type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '```html\n<div>Old</div>\n```' }] } } } },
          { event: { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '```html\n<div>Fresh Binding</div>\n```' }] } } } },
        ],
      })
      let currentBinding = { eventSource: binding1Events }
      let canvasSlotComp: ((props: Record<string, unknown>) => unknown) | null = null
      const artStore2 = createArtifactStore()
      const artCtrl2 = createArtifactsController(
        {
          slots: {
            register(opts, comp) {
              if (opts.name === 'sidebar.right.pane.tab') {
                canvasSlotComp = comp as unknown as (props: Record<string, unknown>) => unknown
              }
              return () => {}
            },
          },
          sidebarRight: { mounted: createMutableStore<string | undefined>('s_main'), openTab: () => {} },
          get: key => (key === 'sessions' ? { binding: (id: string) => (id === 's_btw' ? currentBinding : undefined) } : undefined),
        },
        { store: artStore2, resolveT: () => tZh },
      )
      try {
        const CanvasSlot = canvasSlotComp as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        const fpOld = buildArtifactFingerprint('html', 'html', '<div>Old</div>')
        const fpFresh = buildArtifactFingerprint('html', 'html', '<div>Fresh Binding</div>')
        await act(async () => {
          root.render(
            createElement(CanvasSlot, {
              sessionId: 's_main',
              useTabInfo: () => ({ tab: { navigation: { revision: 1, params: { sourceSessionId: 's_btw', fingerprint: fpOld } } } }),
            }),
          )
        })
        // Simulate `/btw` release & re-retain with new binding + clicking fresh artifact!
        currentBinding = { eventSource: binding2Events }
        await act(async () => {
          root.render(
            createElement(CanvasSlot, {
              sessionId: 's_main',
              useTabInfo: () => ({ tab: { navigation: { revision: 2, params: { sourceSessionId: 's_btw', fingerprint: fpFresh } } } }),
            }),
          )
        })
        const iframeFresh = container.querySelector('[data-apsis-artifact-iframe="true"]') as
          | (HTMLElement & { srcdoc?: string })
          | null
        const freshDoc =
          iframeFresh?.getAttribute('srcdoc') || iframeFresh?.getAttribute('srcDoc') || iframeFresh?.srcdoc || ''
        expect(freshDoc).toContain('Fresh Binding')
      } finally {
        artCtrl2.dispose()
      }

      // R2-06 & R2-12: Opening empty canvas -> receiving first SVG measures stage immediately (400 -> 500px at 125%),
      // AND toggling Desktop -> Tablet -> Mobile -> Desktop preserves exact iframe DOM node identity!
      const artStore3 = createArtifactStore()
      await act(async () => {
        root.render(
          createElement(ArtifactCanvasTab, {
            sessionId: 's_empty_then_svg',
            groups: [],
            entries: [],
            store: artStore3,
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-apsis-artifact-canvas="empty"]')).not.toBeNull()

      const svgScanned = scanArtifactsFromSources(['```svg\n<svg viewBox="0 0 50 50"></svg>\n```'])
      await act(async () => {
        root.render(
          createElement(ArtifactCanvasTab, {
            sessionId: 's_empty_then_svg',
            groups: svgScanned.groups,
            entries: svgScanned.entries,
            store: artStore3,
            t: tZh,
          }),
        )
        await Promise.resolve()
      })
      const zoomIn = container.querySelector('[data-apsis-artifact-zoom-action="in"]') as HTMLElement | null
      await act(async () => {
        zoomIn?.click()
        await Promise.resolve()
      })
      const zoomedBox = container.querySelector('[data-apsis-artifact-scale-box="true"]') as HTMLElement | null
      expect(zoomedBox?.style.width).toBe('500px')

      const htmlScanned = scanArtifactsFromSources(['```html\n<div>Stateful</div>\n```'])
      await act(async () => {
        root.render(
          createElement(ArtifactCanvasTab, {
            sessionId: 's_vp_preserve',
            groups: htmlScanned.groups,
            entries: htmlScanned.entries,
            store: artStore3,
            t: tZh,
          }),
        )
        await Promise.resolve()
      })
      const iframeDesktop = container.querySelector('[data-apsis-artifact-iframe="true"]')
      expect(iframeDesktop).not.toBeNull()
      await act(async () => {
        ;(container.querySelector('[data-apsis-artifact-viewport="tablet"]') as HTMLElement | null)?.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).toBe(iframeDesktop)
      await act(async () => {
        ;(container.querySelector('[data-apsis-artifact-viewport="mobile"]') as HTMLElement | null)?.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).toBe(iframeDesktop)
      await act(async () => {
        ;(container.querySelector('[data-apsis-artifact-viewport="desktop"]') as HTMLElement | null)?.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).toBe(iframeDesktop)
    })
  })

  it('R3 Codex regressions (R2-03/04/05): CommonMark fence closure/indentation/linear-time, same-event path thumbnail matching, and retainInfo auto-rebinding', async () => {
    // R2-04a: 2-space indented HTML fence containing inner 4-space ``` MUST NOT truncate HTML or swallow following SVG!
    const nestedBackticksMd = [
      '  ```html',
      '  <pre>',
      '    ```',
      '  </pre>',
      '  ```',
      '',
      '```svg',
      '<svg/>',
      '```',
    ].join('\n')
    const nestedRes = scanArtifactsFromSources([nestedBackticksMd])
    expect(nestedRes.entries).toHaveLength(2)
    expect(nestedRes.entries[0]?.kind).toBe('html')
    expect(nestedRes.entries[0]?.code).toBe('<pre>\n  ```\n</pre>')
    expect(nestedRes.entries[1]?.kind).toBe('svg')
    expect(nestedRes.entries[1]?.code).toBe('<svg/>')

    // R2-04b: Top-level 4-space indented code blocks MUST NOT be misclassified as fenced artifacts!
    const indentedCodeBlock = [
      '    ```html',
      '    <div>Not a fenced artifact</div>',
      '    ```',
    ].join('\n')
    expect(scanArtifactsFromSources([indentedCodeBlock]).entries).toHaveLength(0)

    // R2-04c: 24-nested blockquote prefix runs in linear time (zero regex backtracking)!
    const qPrefix = '> '.repeat(24)
    const deepQuote = [
      qPrefix + '```html',
      qPrefix + '<div>Deep</div>',
      qPrefix + '```',
    ].join('\n')
    const t0 = performance.now()
    const deepRes = scanArtifactsFromSources([deepQuote])
    const elapsedMs = performance.now() - t0
    expect(deepRes.entries).toHaveLength(1)
    expect(deepRes.entries[0]?.code).toBe('<div>Deep</div>')
    expect(elapsedMs).toBeLessThan(30)

    // Also probe 汐汐's exact non-matching 24-nested blockquote line (zero backtracking!)
    const nonMatchingQuote = '> '.repeat(24) + 'plain text without fence but with ``` later'
    const t1 = performance.now()
    expect(scanArtifactsFromSources([nonMatchingQuote]).entries).toHaveLength(0)
    expect(performance.now() - t1).toBeLessThan(20)

    // R2-03: Message 2's content block sharing `path: 'a/chart.png'` WITHOUT `attachmentId`
    // MUST attach its thumbnail to message 2's `file2`, NOT message 1's `file1`!
    const r3Media = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            attachments: [{ attachmentId: 'file1', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' }],
          },
        },
      },
      {
        type: 'user/message',
        seq: 2,
        data: {
          message: {
            attachments: [{ attachmentId: 'file2', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' }],
            content: [
              {
                type: 'image',
                name: 'chart.png',
                path: 'a/chart.png',
                mimeType: 'image/png',
                thumbnailUrl: 'data:image/png;base64,FILE2_SAME_PATH',
              },
            ],
          },
        },
      },
    ])
    const f1 = r3Media.items.find(i => i.id === 'file1')
    const f2 = r3Media.items.find(i => i.id === 'file2')
    expect(f1?.thumbnailUrl).toBeUndefined()
    expect(f2?.thumbnailUrl).toBe('data:image/png;base64,FILE2_SAME_PATH')

    // R2-05: Pure release + re-retain via `sessions.retainInfo` switches ArtifactCanvasSlot from dead
    // binding1 to fresh binding2 WITHOUT any navigation revision or store revision bump!
    await withDom(async ({ container, root }) => {
      const binding1Events = createMutableStore({
        entries: [
          {
            event: {
              type: 'assistant/message',
              seq: 1,
              data: { message: { role: 'assistant', content: [{ type: 'text', text: '```html\n<div>Old Dead Binding</div>\n```' }] } },
            },
          },
        ],
      })
      const binding2Events = createMutableStore({
        entries: [
          {
            event: {
              type: 'assistant/message',
              seq: 1,
              data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Regenerated into plain text only.' }] } },
            },
          },
        ],
      })
      const retainInfoStore = createMutableStore<{ total: number; retainedBy: Record<string, number> }>({
        total: 1,
        retainedBy: { apsisBtw: 1 },
      })
      let currentBinding: { eventSource: typeof binding1Events } | undefined = { eventSource: binding1Events }
      let canvasSlotComp: ((props: Record<string, unknown>) => unknown) | null = null
      const artStore = createArtifactStore()
      const artCtrl = createArtifactsController(
        {
          slots: {
            register(opts, comp) {
              if (opts.name === 'sidebar.right.pane.tab') {
                canvasSlotComp = comp as unknown as (props: Record<string, unknown>) => unknown
              }
              return () => {}
            },
          },
          sidebarRight: { mounted: createMutableStore<string | undefined>('s_main'), openTab: () => {} },
          get: key =>
            key === 'sessions'
              ? {
                  binding: (id: string) => (id === 's_btw' ? currentBinding : undefined),
                  retainInfo: (id: string) => (id === 's_btw' ? retainInfoStore : undefined),
                }
              : undefined,
        },
        { store: artStore, resolveT: () => tZh },
      )
      try {
        const CanvasSlot = canvasSlotComp as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        const fpOld = buildArtifactFingerprint('html', 'html', '<div>Old Dead Binding</div>')
        const stableUseTabInfo = () => ({
          tab: { navigation: { revision: 1, params: { sourceSessionId: 's_btw', fingerprint: fpOld } } },
        })
        await act(async () => {
          root.render(
            createElement(CanvasSlot, {
              sessionId: 's_main',
              useTabInfo: stableUseTabInfo,
            }),
          )
        })
        expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).not.toBeNull()

        // Release `/btw` -> re-retain with brand-new binding2 (plain text only) WITHOUT changing navRevision or store!
        await act(async () => {
          currentBinding = undefined
          retainInfoStore.set({ total: 0, retainedBy: {} })
          currentBinding = { eventSource: binding2Events }
          retainInfoStore.set({ total: 1, retainedBy: { apsisBtw: 1 } })
          await Promise.resolve()
        })
        expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).toBeNull()
        expect(container.querySelector('[data-apsis-artifact-canvas="empty"]')).not.toBeNull()
      } finally {
        artCtrl.dispose()
      }
    })

    // R4-02 (R2-03): Exact path in same message beats pathless weak name match, AND missing sizeBytes
    // on content[] never bypasses same-message exact path to leak into message 1!
    const sameMsgPathRes = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            attachments: [
              { attachmentId: 'file1', name: 'chart.png', mimeType: 'image/png' },
              { attachmentId: 'file2', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' },
            ],
            content: [
              {
                type: 'image',
                name: 'chart.png',
                path: 'a/chart.png',
                mimeType: 'image/png',
                thumbnailUrl: 'data:image/png;base64,EXACT_PATH_ONLY',
              },
            ],
          },
        },
      },
    ])
    const sm1 = sameMsgPathRes.items.find(i => i.id === 'file1')
    const sm2 = sameMsgPathRes.items.find(i => i.id === 'file2')
    expect(sm1?.path).toBeUndefined()
    expect(sm1?.thumbnailUrl).toBeUndefined()
    expect(sm2?.thumbnailUrl).toBe('data:image/png;base64,EXACT_PATH_ONLY')

    const sizeMismatchRes = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            attachments: [{ attachmentId: 'file1', name: 'chart.png', path: 'a/chart.png', mimeType: 'image/png' }],
          },
        },
      },
      {
        type: 'user/message',
        seq: 2,
        data: {
          message: {
            attachments: [
              { attachmentId: 'file2', name: 'chart.png', path: 'a/chart.png', sizeBytes: 2048, mimeType: 'image/png' },
            ],
            content: [
              {
                type: 'image',
                name: 'chart.png',
                path: 'a/chart.png',
                mimeType: 'image/png',
                thumbnailUrl: 'data:image/png;base64,FILE2_NO_SIZE',
              },
            ],
          },
        },
      },
    ])
    expect(sizeMismatchRes.items.find(i => i.id === 'file1')?.thumbnailUrl).toBeUndefined()
    expect(sizeMismatchRes.items.find(i => i.id === 'file2')?.thumbnailUrl).toBe(
      'data:image/png;base64,FILE2_NO_SIZE',
    )

    // R5-#2: Cross-message repeated `file2` MUST still index into message 2's path table so
    // message 2's content[] thumbnail attaches to `file2` (NOT pathless `file1`)!
    const repeatedCrossMsgRes = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          message: {
            attachments: [
              { attachmentId: 'file2', name: 'chart.png', path: 'a/chart.png', sizeBytes: 2048, mimeType: 'image/png' },
            ],
          },
        },
      },
      {
        type: 'user/message',
        seq: 2,
        data: {
          message: {
            attachments: [
              { attachmentId: 'file1', name: 'chart.png', sizeBytes: 1024, mimeType: 'image/png' },
              { attachmentId: 'file2', name: 'chart.png', path: 'a/chart.png', sizeBytes: 2048, mimeType: 'image/png' },
            ],
            content: [
              {
                type: 'image',
                name: 'chart.png',
                path: 'a/chart.png',
                mimeType: 'image/png',
                thumbnailUrl: 'data:image/png;base64,REPEATED_FILE2',
              },
            ],
          },
        },
      },
    ])
    expect(repeatedCrossMsgRes.items.find(i => i.id === 'file1')?.path).toBeUndefined()
    expect(repeatedCrossMsgRes.items.find(i => i.id === 'file1')?.thumbnailUrl).toBeUndefined()
    expect(repeatedCrossMsgRes.items.find(i => i.id === 'file2')?.thumbnailUrl).toBe(
      'data:image/png;base64,REPEATED_FILE2',
    )

    // R5-#3: Tab-indented HTML body inside a 4-column nested list expands 4-column tab stops cleanly!
    const tabIndentedListMd = [
      '- outer',
      '  - inner',
      '    ```html',
      '\t<p>TabBody</p>',
      '    ```',
      '',
      '```svg',
      '<svg/>',
      '```',
    ].join('\n')
    const tabListRes = scanArtifactsFromSources([tabIndentedListMd])
    expect(tabListRes.entries).toHaveLength(2)
    expect(tabListRes.entries[0]?.kind).toBe('html')
    expect(tabListRes.entries[0]?.code).toBe('<p>TabBody</p>')
    expect(tabListRes.entries[1]?.kind).toBe('svg')
    expect(tabListRes.entries[1]?.code).toBe('<svg/>')

    // R4-03 (R2-04): Nested list dedenting back to parent item preserves parent containerIndent
    // and closes cleanly without swallowing a following SVG fence!
    const nestedListDedentMd = [
      '1. A',
      '   - B',
      '',
      '    ~~~html',
      '    <p>A</p>',
      '   ~~~',
      '',
      '```svg',
      '<svg/>',
      '```',
    ].join('\n')
    const nestedListRes = scanArtifactsFromSources([nestedListDedentMd])
    expect(nestedListRes.entries).toHaveLength(2)
    expect(nestedListRes.entries[0]?.kind).toBe('html')
    expect(nestedListRes.entries[0]?.code).toBe('<p>A</p>')
    expect(nestedListRes.entries[1]?.kind).toBe('svg')
    expect(nestedListRes.entries[1]?.code).toBe('<svg/>')

    // R4-07 (R2-05): Short-ID fallback (`btw` -> `s_btw`) + render-to-subscribe sibling effect rebind
    // both switch live binding immediately without needing a navigation revision bump!
    await withDom(async ({ container, root }) => {
      const b1 = createMutableStore({
        entries: [
          {
            event: {
              type: 'assistant/message',
              seq: 1,
              data: { message: { role: 'assistant', content: [{ type: 'text', text: '```html\n<div>Old Short ID</div>\n```' }] } },
            },
          },
        ],
      })
      const b2 = createMutableStore({
        entries: [
          {
            event: {
              type: 'assistant/message',
              seq: 1,
              data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Plain text after short-ID rebind.' }] } },
            },
          },
        ],
      })
      const idleRawRetain = createMutableStore({ total: 0, retainedBy: {} })
      const canonicalRetain = createMutableStore({ total: 1, retainedBy: { apsisBtw: 1 } })
      let currentBinding: { eventSource: typeof b1 } | undefined = { eventSource: b1 }
      let canvasSlotComp: ((props: Record<string, unknown>) => unknown) | null = null
      const artStore = createArtifactStore()
      const artCtrl = createArtifactsController(
        {
          slots: {
            register(opts, comp) {
              if (opts.name === 'sidebar.right.pane.tab') {
                canvasSlotComp = comp as unknown as (props: Record<string, unknown>) => unknown
              }
              return () => {}
            },
          },
          sidebarRight: { mounted: createMutableStore<string | undefined>('s_main'), openTab: () => {} },
          get: key =>
            key === 'sessions'
              ? {
                  binding: (id: string) => (id === 's_btw' ? currentBinding : undefined),
                  retainInfo: (id: string) => (id === 's_btw' ? canonicalRetain : idleRawRetain),
                }
              : undefined,
        },
        { store: artStore, resolveT: () => tZh },
      )
      try {
        const CanvasSlot = canvasSlotComp as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        const fpOld = buildArtifactFingerprint('html', 'html', '<div>Old Short ID</div>')
        const stableTabInfo = () => ({
          tab: { navigation: { revision: 1, params: { sourceSessionId: 'btw', fingerprint: fpOld } } },
        })
        await act(async () => {
          root.render(createElement(CanvasSlot, { sessionId: 's_main', useTabInfo: stableTabInfo }))
        })
        expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).not.toBeNull()

        // Re-retain strictly on canonical `s_btw` while raw `btw` retainInfo never fires!
        await act(async () => {
          currentBinding = { eventSource: b2 }
          canonicalRetain.set({ total: 2, retainedBy: { apsisBtw: 1 } })
          await Promise.resolve()
        })
        expect(container.querySelector('[data-apsis-artifact-iframe="true"]')).toBeNull()
        expect(container.querySelector('[data-apsis-artifact-canvas="empty"]')).not.toBeNull()
      } finally {
        artCtrl.dispose()
      }
    })
  })

  it('UX4-R2 Real-Device #1 & #2: isolates /btw inherited turns by anchorSeq on DSH 0.2.2-rc.3 (no divider) and applies embedded composer scroll veil', async () => {
    // 1. DSH 0.2.2-rc.3 has NO `[data-chat-flow-kind="inherited-history"]` divider node;
    //    `ApsisEmbeddedConversationSlotPanel` must isolate inherited `ChatNodeSeat` & `ChatGroupSeat`
    //    rows using `useChat` `anchorSeq < cutoffSeq` (and `session/end-seed` fallback), setting both
    //    `data-apsis-btw-inherited="true"` and `hidden` while preserving DSH's own `hidden` rows.
    const nodesMap = new Map<string, { readonly key: string; readonly anchorSeq: number }>([
      ['n_parent_u1', { key: 'n_parent_u1', anchorSeq: 1200 }],
      ['n_parent_a1', { key: 'n_parent_a1', anchorSeq: 1210 }],
      ['n_parent_step1', { key: 'n_parent_step1', anchorSeq: 1235 }],
      ['n_parent_abort', { key: 'n_parent_abort', anchorSeq: 1237 }],
      ['n_btw_u1', { key: 'n_btw_u1', anchorSeq: 1247 }],
      ['n_btw_step1', { key: 'n_btw_step1', anchorSeq: 1248 }],
      ['n_btw_a1', { key: 'n_btw_a1', anchorSeq: 1250 }],
      ['n_btw_hidden_proc', { key: 'n_btw_hidden_proc', anchorSeq: 1251 }],
    ])
    const order = Array.from(nodesMap.keys())
    const groupsMap = new Map<string, { readonly members: readonly { readonly key: string }[] }>([
      ['g_parent_proc', { members: [{ key: 'n_parent_step1' }] }],
      ['g_btw_proc', { members: [{ key: 'n_btw_step1' }] }],
    ])
    const groupedChat = {
      entries: [
        { kind: 'node' as const, key: 'n_parent_u1' },
        { kind: 'node' as const, key: 'n_parent_a1' },
        { kind: 'group' as const, key: 'g_parent_proc' },
        { kind: 'node' as const, key: 'n_parent_abort' },
        { kind: 'node' as const, key: 'n_btw_u1' },
        { kind: 'group' as const, key: 'g_btw_proc' },
        { kind: 'node' as const, key: 'n_btw_a1' },
        { kind: 'node' as const, key: 'n_btw_hidden_proc' },
      ],
      groups: groupsMap,
    }

    const renderFakeFlow = () =>
      createElement(
        'div',
        { 'data-content-phase': 'active' },
        createElement(
          'div',
          { 'data-chat-flow': '' },
          createElement(
            'div',
            { 'data-slot': 'conversation.chat.flow' },
            createElement('div', { 'data-chat-node-key': 'n_parent_u1', 'data-chat-flow-key': 'n_parent_u1' }, 'Parent Q'),
            createElement('div', { 'data-chat-node-key': 'n_parent_a1', 'data-chat-flow-key': 'n_parent_a1' }, 'Parent A'),
            createElement(
              'div',
              { 'data-chat-group-key': 'g_parent_proc', 'data-chat-flow-key': 'g_parent_proc' },
              createElement('div', { 'data-chat-node-key': 'n_parent_step1' }, 'Parent Step'),
            ),
            createElement('div', { 'data-chat-node-key': 'n_parent_abort', 'data-chat-flow-key': 'n_parent_abort' }, 'Aborted'),
            createElement('div', { 'data-chat-node-key': 'n_btw_u1', 'data-chat-flow-key': 'n_btw_u1' }, 'BTW Q'),
            createElement(
              'div',
              { 'data-chat-group-key': 'g_btw_proc', 'data-chat-flow-key': 'g_btw_proc' },
              createElement('div', { 'data-chat-node-key': 'n_btw_step1' }, 'BTW Step'),
            ),
            createElement('div', { 'data-chat-node-key': 'n_btw_a1', 'data-chat-flow-key': 'n_btw_a1' }, 'BTW A'),
            createElement(
              'div',
              { 'data-chat-node-key': 'n_btw_hidden_proc', 'data-chat-flow-key': 'n_btw_hidden_proc', hidden: true },
              'DSH collapsed',
            ),
          ),
        ),
      )

    const renderSlotPanel = () =>
      createElement(ApsisEmbeddedConversationSlotPanel, {
        sessionId: 's_btw_rc3',
        useSession: sel => sel({ blank: false, awaitingFirstTurn: false, running: false, openState: 'open' }),
        useConversation: sel =>
          sel({
            activeTargets: { size: 1 },
            views: { grouped: view => (view === 'chat' ? groupedChat : undefined) },
          }),
        useChat: sel => sel({ order, nodes: nodesMap }),
        renderFactorySlot: () => renderFakeFlow(),
      })

    const sessionsList = createMutableStore({
      byId: { s_btw_rc3: { id: 's_btw_rc3', blank: false } },
      ids: ['s_btw_rc3'],
      phase: 'ready',
    })
    const eventSource = createMutableStore<{
      readonly entries: readonly { readonly event: Record<string, unknown> }[]
    }>({
      entries: [
        { event: { type: 'turn/end', seq: 1237, data: {} } },
        { event: { type: 'session/end-seed', seq: 1238, data: { inherited: true } } },
        { event: { type: 'user/message', seq: 1247, data: {} } },
      ],
    })
    const release = vi.fn()
    const sessionsService = {
      list: sessionsList,
      retain: () => ({ sessionId: 's_btw_rc3', release }),
      binding: (id: string) => (id === 's_btw_rc3' ? { eventSource } : undefined),
    }
    const ctx: ApsisServiceLookupLike = {
      get: key => (key === 'sessions' ? sessionsService : undefined),
    }
    const PassthroughSessionProvider = ({ children }: { readonly children?: unknown }) =>
      createElement('div', { 'data-test-session-provider': 'true' }, children as never)

    await withDom(async ({ container, root }) => {
      // Case A: explicit `inheritedCutoffSeq={1238}` (`branch.inheritedEventCount`)
      await act(async () => {
        root.render(
          createElement(ApsisEmbeddedConversation, {
            ctx,
            sessionId: 's_btw_rc3',
            source: 'apsisBtw',
            SessionProvider: PassthroughSessionProvider as never,
            renderConversationSlot: renderSlotPanel,
            hideInheritedHistory: true,
            inheritedCutoffSeq: 1238,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })

      const rootEl = container.querySelector('[data-apsis-btw-embedded="true"]')
      expect(rootEl?.getAttribute('data-apsis-btw-reached-fork')).toBe('true')

      for (const inheritedKey of ['n_parent_u1', 'n_parent_a1', 'g_parent_proc', 'n_parent_abort']) {
        const el = container.querySelector(`[data-chat-flow-key="${inheritedKey}"]`)
        expect(el?.getAttribute('data-apsis-btw-inherited'), `expected ${inheritedKey} hidden`).toBe('true')
        expect(el?.hasAttribute('hidden'), `expected ${inheritedKey} [hidden]`).toBe(true)
      }
      for (const localKey of ['n_btw_u1', 'g_btw_proc', 'n_btw_a1']) {
        const el = container.querySelector(`[data-chat-flow-key="${localKey}"]`)
        expect(el?.hasAttribute('data-apsis-btw-inherited'), `expected ${localKey} visible`).toBe(false)
        expect(el?.hasAttribute('hidden'), `expected ${localKey} not hidden`).toBe(false)
      }
      // Pre-existing DSH `hidden` on a local node MUST NEVER be stripped.
      const dshHiddenLocal = container.querySelector('[data-chat-flow-key="n_btw_hidden_proc"]')
      expect(dshHiddenLocal?.hasAttribute('data-apsis-btw-inherited')).toBe(false)
      expect(dshHiddenLocal?.hasAttribute('hidden')).toBe(true)

      // Case B: omitted `inheritedCutoffSeq` falls back cleanly to `session/end-seed { inherited: true }`
      await act(async () => {
        root.render(
          createElement(ApsisEmbeddedConversation, {
            ctx,
            sessionId: 's_btw_rc3',
            source: 'apsisBtw',
            SessionProvider: PassthroughSessionProvider as never,
            renderConversationSlot: renderSlotPanel,
            hideInheritedHistory: true,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-chat-flow-key="n_parent_abort"]')?.getAttribute('data-apsis-btw-inherited')).toBe('true')
      expect(container.querySelector('[data-chat-flow-key="n_btw_u1"]')?.hasAttribute('data-apsis-btw-inherited')).toBe(false)
    })

    // 2. Verify embedded & rightbar subagent composer seat veil CSS matches main chat (prevents scroll text bleed)
    const embeddedCss = readFileSync(
      resolve(__dirname, '../src/client/wing/ApsisEmbeddedConversation.module.css'),
      'utf8',
    )
    expect(embeddedCss).toContain("[data-content-phase='active'] [data-composer-seat])::before")
    expect(embeddedCss).toContain('var(--apsis-composer-seat-veil)')

    const hostOverridesCss = readFileSync(
      resolve(__dirname, '../src/client/theme/host-overrides.css'),
      'utf8',
    )
    expect(hostOverridesCss).toContain(
      "[data-apsis-root-shell] [data-sidebar-chat] [data-content-phase='active'] [data-composer-seat]::before",
    )
  })

  it('UX4-R2 Real-Device #3 (Option B): surfaces session deliverables/presented in empty ArtifactCanvasTab to open DSH native preview tabs directly', async () => {
    const presented = resolveSessionPresentedFiles(
      undefined,
      {
        entries: [
          {
            event: {
              type: 'deliverables/presented',
              seq: 10,
              data: {
                turn: 1,
                files: [
                  { path: 'index.html' },
                  { path: 'C:\\Users\\PC\\AppData\\Local\\Temp\\scratch.png' },
                ],
              },
            },
          },
          {
            event: {
              type: 'deliverables/presented',
              seq: 14,
              data: {
                turn: 2,
                files: [{ path: 'index.html' }, { path: 'assets/preview.png' }, { path: 'report.pdf' }],
              },
            },
          },
        ],
      },
      (p) => !isTransientTempFilePath(p, 'D:/workspace/minesweeper'),
    )
    expect(presented.map((f) => [f.path, f.ext, f.directory])).toEqual([
      ['index.html', 'HTML', undefined],
      ['assets/preview.png', 'PNG', 'assets'],
      ['report.pdf', 'PDF', undefined],
    ])

    await withDom(async ({ container, root }) => {
      const openResource = vi.fn()
      const eventSource = createMutableStore({
        entries: [
          {
            event: {
              type: 'deliverables/presented',
              seq: 14,
              data: {
                turn: 1,
                files: [{ path: 'index.html' }, { path: 'preview.png' }],
              },
            },
          },
        ],
      })
      const sessionsList = createMutableStore({
        byId: { s_mine: { id: 's_mine', cwd: 'D:/workspace/minesweeper' } },
      })
      let canvasSlotComp: ((props: Record<string, unknown>) => unknown) | null = null
      const artStore = createArtifactStore()
      const artCtrl = createArtifactsController(
        {
          slots: {
            register(opts, comp) {
              if (opts.name === 'sidebar.right.pane.tab') {
                canvasSlotComp = comp as unknown as (props: Record<string, unknown>) => unknown
              }
              return () => {}
            },
          },
          sidebarRight: {
            mounted: createMutableStore<string | undefined>('s_mine'),
            openTab: () => {},
            openResource,
          },
          get: (key) =>
            key === 'sessions'
              ? {
                  list: sessionsList,
                  binding: (id: string) => (id === 's_mine' ? { eventSource } : undefined),
                }
              : undefined,
        },
        { store: artStore, resolveT: () => tZh },
      )
      try {
        const CanvasSlot = canvasSlotComp as (props: Record<string, unknown>) => ReturnType<typeof createElement>
        await act(async () => {
          root.render(createElement(CanvasSlot, { sessionId: 's_mine' }))
          await flushMicrotasks()
        })

        expect(container.querySelector('[data-apsis-artifact-canvas="empty"]')).not.toBeNull()
        expect(container.querySelector('[data-apsis-artifact-presented-list="true"]')).not.toBeNull()
        const htmlBtn = container.querySelector(
          '[data-apsis-artifact-presented-file="index.html"]',
        ) as HTMLButtonElement | null
        const pngBtn = container.querySelector(
          '[data-apsis-artifact-presented-file="preview.png"]',
        ) as HTMLButtonElement | null
        expect(htmlBtn).not.toBeNull()
        expect(pngBtn).not.toBeNull()

        act(() => {
          htmlBtn?.click()
          pngBtn?.click()
        })
        expect(openResource).toHaveBeenNthCalledWith(1, 'dsh-resource://file/session/s_mine/index.html')
        expect(openResource).toHaveBeenNthCalledWith(2, 'dsh-resource://file/session/s_mine/preview.png')
      } finally {
        artCtrl.dispose()
      }
    })
  })
})
