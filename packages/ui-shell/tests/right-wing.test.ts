import { act, createElement, StrictMode, useSyncExternalStore, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApsisMemoryRecallCard } from '../src/client/chat/MemoryRecallNode.js'
import {
  clearForgottenMemoryStoreForTest,
  lookupForgottenMemory,
  recordForgottenMemory,
} from '../src/client/chat/forgotten-memory-store.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { createArtifactStore } from '../src/client/artifacts/scanner.js'
import { closeBtwCard, getBtwCardUiState } from '../src/client/chat/apsis-stores.js'
import type { PanelRuntime } from '../src/client/wing/session-panel-data.js'
import { SessionMemory } from '../src/client/wing/SessionMemory.js'
import { ArtifactRows, FileRows } from '../src/client/wing/SessionPanelRows.js'
import type { HostObservable } from '../src/client/shell/layout-store.js'
import type {
  ApsisAgentProfileSnapshotLike,
  ApsisCoreInfraSnapshotLike,
  ApsisMemoryClientLike,
  ApsisMemorySnapshotLike,
  ApsisSessionMemoryItemLike,
} from '../src/client/chat/apsis-stores.js'
import {
  aggregateActiveSkills,
  aggregateContextMedia,
  aggregateContextMediaWithMeta,
  aggregateRecalledMemories,
  aggregateSubagentsAndTasks,
  buildChangesSummaryUrl,
  buildSessionFileAddress,
  buildVisibleWingSections,
  buildWingConversationData,
  computeMemoryRefreshKey,
  createRightWingController,
  DEFAULT_WING_EXPANDED_SECTIONS,
  DSH_SIDEBAR_RIGHT_STORAGE_PREFIX,
  EMPTY_WING_CONVERSATION_DATA,
  extractChangedFilesFromDeliverables,
  extractWorkspaceChangesAnnouncements,
  formatByteSize,
  formatWingArtifactBadge,
  getSessionWingExpandedSections,
  isTransientTempFilePath,
  normalizeChangedFiles,
  normalizeSavedMemoryItems,
  parseHostChangesSummary,
  parseOpeningHandoffEntry,
  registerRightWing,
  resetSessionWingExpansionForTest,
  resolveHandoffAnchor,
  sanitizeOpeningCoreMarkdown,
  saveSessionWingExpandedSections,
  selectHostSession,
  splitFilePath,
  toggleWingSectionExpanded,
  type RegisterRightWingOptions,
  type RightWingSlotRegisterOptions,
  type RightWingContextLike,
  type SidebarRightOpenTabEntryLike,
  type WingConversationData,
  type WingSessionEventLike,
} from '../src/client/wing/index.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

// ---------------------------------------------------------------------------
// Test helpers: mutable observable, in-memory storage, lightweight React DOM
// ---------------------------------------------------------------------------

function createMutableStore<T>(initial: T): HostObservable<T> & {
  set(next: T): void
  listenerCount(): number
} {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    listenerCount: () => listeners.size,
  }
}

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
  }
}

function makeRealSelectorHook<T>(store: HostObservable<T>) {
  return function useMockStore<R>(selector: (snap: T) => R): R {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    return selector(snap)
  }
}

function makeRealProjectionHook(values: Record<string, unknown>) {
  const subscribe = () => () => {}
  return function useMockProjection<R = unknown>(key: string, selector?: (val: unknown) => R): R {
    const getSnapshot = () => values[key]
    const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    return (selector ? selector(snap) : snap) as R
  }
}

function createMinimalReactDom() {
  type Listener = (event: FakeEvent) => void

  interface FakeEvent {
    type: string
    bubbles: boolean
    cancelable: boolean
    defaultPrevented: boolean
    propagationStopped: boolean
    target: FakeNode | null
    currentTarget: FakeNode | null
    preventDefault: () => void
    stopPropagation: () => void
  }

  function createFakeEvent(
    type: string,
    init: { bubbles?: boolean; cancelable?: boolean } = {},
  ): FakeEvent {
    const evt: FakeEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      propagationStopped: false,
      target: null,
      currentTarget: null,
      preventDefault() {
        evt.defaultPrevented = true
      },
      stopPropagation() {
        evt.propagationStopped = true
      },
    }
    return evt
  }

  class FakeNode {
    nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    private listeners = new Map<string, Set<Listener>>()

    constructor(nodeType: number, doc: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = doc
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

    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
    }

    appendChild<T extends FakeNode>(node: T): T {
      if (node.parentNode) node.parentNode.removeChild(node)
      node.parentNode = this
      this.childNodes.push(node)
      return node
    }

    insertBefore<T extends FakeNode>(node: T, ref: FakeNode | null): T {
      if (!ref) return this.appendChild(node)
      if (node.parentNode) node.parentNode.removeChild(node)
      const idx = this.childNodes.indexOf(ref)
      if (idx < 0) return this.appendChild(node)
      node.parentNode = this
      this.childNodes.splice(idx, 0, node)
      return node
    }

    removeChild<T extends FakeNode>(node: T): T {
      const idx = this.childNodes.indexOf(node)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        node.parentNode = null
      }
      return node
    }

    get textContent(): string {
      return this.childNodes.map(c => c.textContent).join('')
    }

    set textContent(val: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (val && this.ownerDocument) {
        this.appendChild(new FakeText(val, this.ownerDocument))
      }
    }

    contains(other: FakeNode | null): boolean {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }

    addEventListener(type: string, listener: Listener): void {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(listener)
    }

    removeEventListener(type: string, listener: Listener): void {
      this.listeners.get(type)?.delete(listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      let current: FakeNode | null = this
      while (current) {
        event.currentTarget = current
        const set = current.listeners.get(event.type)
        if (set) {
          for (const listener of [...set]) {
            listener(event)
          }
        }
        if (!event.bubbles || event.propagationStopped) break
        current = current.parentNode
      }
      return !event.defaultPrevented
    }
  }

  class FakeText extends FakeNode {
    private _data: string
    constructor(data: string, doc: FakeDocument) {
      super(3, doc)
      this._data = data
    }
    get nodeValue(): string {
      return this._data
    }
    set nodeValue(val: string) {
      this._data = String(val)
    }
    get data(): string {
      return this._data
    }
    set data(val: string) {
      this._data = String(val)
    }
    override get textContent(): string {
      return this._data
    }
    override set textContent(val: string) {
      this._data = String(val)
    }
  }

  class FakeComment extends FakeNode {
    data: string
    constructor(data: string, doc: FakeDocument) {
      super(8, doc)
      this.data = data
    }
    override get textContent(): string {
      return ''
    }
  }

  function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
    const trimmed = selector.trim()
    if (!trimmed) return false
    const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(trimmed)
    let rest = trimmed
    if (tagMatch) {
      if (el.tagName !== tagMatch[1]!.toUpperCase()) return false
      rest = trimmed.slice(tagMatch[0].length)
    }
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g
    let match: RegExpExecArray | null
    let consumed = 0
    while ((match = attrRe.exec(rest)) !== null) {
      consumed += match[0].length
      const name = match[1]!
      const expected = match[2]
      if (!el.hasAttribute(name)) return false
      if (expected !== undefined && el.getAttribute(name) !== expected) return false
    }
    return consumed === rest.length
  }

  function collectMatching(root: FakeNode, selector: string, out: FakeElement[]): void {
    for (const child of root.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSimpleSelector(child, selector)) out.push(child)
        collectMatching(child, selector, out)
      }
    }
  }

  class FakeElement extends FakeNode {
    tagName: string
    nodeName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    attributes = new Map<string, string>()
    style: Record<string, string> = {}
    className = ''

    constructor(tag: string, doc: FakeDocument) {
      super(1, doc)
      this.tagName = tag.toUpperCase()
      this.nodeName = this.tagName
    }

    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(val: boolean) {
      if (val) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      return this.attributes.get('type') ?? ''
    }
    set type(val: string) {
      this.attributes.set('type', String(val))
    }
    get id(): string {
      return this.attributes.get('id') ?? ''
    }
    set id(val: string) {
      this.attributes.set('id', String(val))
    }

    setAttribute(name: string, value: string): void {
      this.attributes.set(name, String(value))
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
    querySelector(selector: string): FakeElement | null {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all[0] ?? null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const all: FakeElement[] = []
      collectMatching(this, selector, all)
      return all
    }
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
  }

  class FakeDocument extends FakeNode {
    documentElement: FakeElement
    body: FakeElement
    defaultView: Record<string, unknown>

    constructor() {
      super(9, null)
      this.documentElement = new FakeElement('html', this)
      this.body = new FakeElement('body', this)
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.body)
      this.defaultView = {
        document: this,
        innerWidth: 1920,
        innerHeight: 1080,
        HTMLElement: FakeElement,
        Element: FakeElement,
        Node: FakeNode,
        HTMLIFrameElement: class {},
        addEventListener: () => {},
        removeEventListener: () => {},
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
      }
    }

    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this)
    }
    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this)
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this)
    }
    createComment(text: string): FakeComment {
      return new FakeComment(text, this)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
  }

  const doc = new FakeDocument()
  return { doc, win: doc.defaultView }
}

async function withReactDom<T>(
  run: (env: {
    readonly doc: ReturnType<typeof createMinimalReactDom>['doc']
    readonly container: ReturnType<ReturnType<typeof createMinimalReactDom>['doc']['createElement']>
    readonly root: ReturnType<typeof createRoot>
  }) => Promise<T> | T,
): Promise<T> {
  const { doc, win } = createMinimalReactDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT

  g.window = win
  g.document = doc
  g.IS_REACT_ACT_ENVIRONMENT = true

  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  try {
    return await run({ doc, container, root })
  } finally {
    try {
      act(() => {
        root.unmount()
      })
    } catch {
      // Avoid masking an inner test error if React threw mid-render.
    }
    g.window = prevWindow
    g.document = prevDocument
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
  }
}

afterEach(() => {
  clearForgottenMemoryStoreForTest()
  resetSessionWingExpansionForTest()
})

// ---------------------------------------------------------------------------
// 1. Wing Data Aggregation & Zero-Empty-Section Filtering (`wing-model.ts`)
// ---------------------------------------------------------------------------

describe('wing-model: data aggregators, zero-empty filter & per-session state', () => {
  it('deduplicates recalled memories across events using parseMemoryRecallSource + extractRecallPreviewsFromContent', () => {
    const events: WingSessionEventLike[] = [
      {
        kind: 'context',
        data: {
          source: {
            kind: 'apsis:memory-recall',
            form: 'recall',
            agentId: 'agent_1',
            items: [
              {
                itemId: 'mem_01',
                sinceDate: '2026-11-28',
                sourceKind: 'session',
                category: 'facts_and_prefs',
              },
              {
                itemId: 'mem_02',
                sinceDate: '2026-11-29',
                sourceKind: 'manual',
                category: 'experiences',
              },
            ],
          },
          content: [
            {
              type: 'text',
              text: [
                '- [mem_01 · since:2026-11-28] Prefers calm crystal glass surfaces',
                '- [mem_02 · since:2026-11-29] Verified 2560x1440 layout at 1x DPR',
              ].join('\n'),
            },
          ],
        },
      },
      {
        kind: 'context',
        data: {
          source: {
            kind: 'apsis:memory-recall',
            form: 'recall',
            agentId: 'agent_1',
            items: [
              {
                itemId: 'mem_01',
                sinceDate: '2026-11-28',
                sourceKind: 'session',
                category: 'facts_and_prefs',
              },
            ],
          },
          content: [
            {
              type: 'text',
              text: '- [mem_01 · since:2026-11-28] Prefers calm crystal glass surfaces',
            },
          ],
        },
      },
      // Timed-out recall should be ignored
      {
        kind: 'context',
        data: {
          source: {
            kind: 'apsis:memory-recall',
            form: 'recall',
            agentId: 'agent_1',
            references: [
              {
                label: 'memory recall timeout',
                retainedMessages: 0,
                omittedMessages: 0,
                truncated: false,
              },
            ],
          },
        },
      },
    ]

    const recalled = aggregateRecalledMemories(events)
    expect(recalled).toHaveLength(2)
    expect(recalled[0]).toMatchObject({
      itemId: 'mem_01',
      text: 'Prefers calm crystal glass surfaces',
      sinceDate: '2026-11-28',
      sourceKind: 'session',
      category: 'facts_and_prefs',
      recallCount: 2,
      categoryExplicit: true,
      hasPreviewText: true,
    })
    expect(recalled[1]?.itemId).toBe('mem_02')
    expect(recalled[1]?.sourceKind).toBe('manual')
  })

  it('normalizes saved session memory items, drops invalidated entries, and computes revision refresh keys', () => {
    const raw: ApsisSessionMemoryItemLike[] = [
      {
        itemId: 'saved_1',
        text: 'User likes compact accordion headers',
        category: 'facts_and_prefs',
        src: ['s_abc'],
        sinceDate: '2026-12-01',
        source: 'remember',
      },
      {
        itemId: 'saved_invalid',
        text: 'Old invalidated note',
        category: 'observations',
        src: ['s_abc'],
        invalidAt: '2026-12-01T01:00:00Z',
        source: 'dreaming',
      },
      {
        itemId: 'saved_1',
        text: 'Duplicate item ignored',
        category: 'facts_and_prefs',
        src: ['s_abc'],
        source: 'quick_note',
      },
      {
        itemId: 'saved_2',
        text: 'Consolidated workflow preference',
        category: 'experiences',
        src: ['s_abc'],
        source: 'dreaming',
      },
    ]

    const normalized = normalizeSavedMemoryItems(raw)
    expect(normalized).toHaveLength(2)
    expect(normalized.map(i => i.itemId)).toEqual(['saved_1', 'saved_2'])
    expect(normalized[1]?.source).toBe('dreaming')

    const snap1: ApsisMemorySnapshotLike = {
      revision: 3,
      defaultAgentId: 'a1',
      agents: { a1: { agentId: 'a1', revision: 10 } },
    }
    const snap2: ApsisMemorySnapshotLike = {
      revision: 3,
      defaultAgentId: 'a1',
      agents: { a1: { agentId: 'a1', revision: 11 } },
    }
    const snap3: ApsisMemorySnapshotLike = {
      revision: 4,
      defaultAgentId: 'a1',
      agents: { a1: { agentId: 'a1', revision: 11 } },
    }

    const k1 = computeMemoryRefreshKey(snap1, 'a1', 's_sess1')
    const k1Bare = computeMemoryRefreshKey(snap1, 'a1', 'sess1')
    const k2 = computeMemoryRefreshKey(snap2, 'a1', 's_sess1')
    const k3 = computeMemoryRefreshKey(snap3, 'a1', 's_sess1')

    expect(k1).toBe(k1Bare)
    expect(k1).not.toBe(k2)
    expect(k2).not.toBe(k3)
  })

  it('normalizes workspace changed files, subagents + scheduler + dreaming, media attachments, skills & cold handoff fallback', () => {
    expect(splitFilePath('packages\\ui-shell\\src\\client\\wing\\index.ts')).toEqual({
      basename: 'index.ts',
      directory: 'packages/ui-shell/src/client/wing',
    })

    const files = normalizeChangedFiles([
      { path: 'src/client/wing/wing-model.ts', added: 42, deleted: 3, status: 'modified' },
      { path: 'src/client/wing/new-file.ts', added: 88, deleted: 0, before: false, after: true },
      { path: 'src/client/wing/old.ts', added: 0, deleted: 12, before: true, after: false },
    ])
    expect(files.map(f => [f.basename, f.status, f.added, f.deleted])).toEqual([
      ['wing-model.ts', 'modified', 42, 3],
      ['new-file.ts', 'added', 88, 0],
      ['old.ts', 'deleted', 0, 12],
    ])

    const coreInfra: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        runningTasks: [
          { id: 't1', kind: 'index:sync', label: 'Workspace index' },
          // Should deduplicate against rich dreaming entry
          { id: 't_dream', kind: 'memory:dreaming', label: 'Dreaming' },
        ],
        queuedTasks: [{ id: 't2', kind: 'web:refresh', label: 'Web refresh' }],
      },
    }
    const memorySnap: ApsisMemorySnapshotLike = {
      defaultAgentId: 'alpha',
      agents: {
        alpha: {
          agentId: 'alpha',
          dreaming: { state: 'running', progress: { done: 2, total: 5, phase: 'extract' } },
        },
      },
    }

    const subagents = aggregateSubagentsAndTasks({
      sessionId: 's_parent',
      sessions: [
        { id: 's_child1', parentId: 'parent', origin: 'subagent', title: 'Audit tokens', running: true },
        { id: 's_child2', parentId: 's_parent', origin: 'subagent', title: 'Run tests', status: 'error' },
        { id: 's_other', parentId: 'unrelated', origin: 'subagent', title: 'Ignore me', running: true },
      ],
      coreInfraSnapshot: coreInfra,
      memorySnapshot: memorySnap,
      agentId: 'alpha',
    })

    expect(subagents.map(s => `${s.kind}:${s.status}`)).toEqual([
      'subagent:running',
      'subagent:error',
      'dreaming:running',
      'background_task:running',
      'background_task:queued',
    ])
    const dreamingItem = subagents.find(s => s.kind === 'dreaming')
    expect(dreamingItem && dreamingItem.kind === 'dreaming' ? dreamingItem.done : null).toBe(2)

    const mediaEvents: WingSessionEventLike[] = [
      {
        kind: 'user',
        content: [
          {
            type: 'image',
            name: 'mockup.png',
            mimeType: 'image/png',
            sizeBytes: 24_576,
            dataUrl: 'data:image/png;base64,AAAA',
          },
          {
            type: 'file',
            path: 'packages/ui-shell/src/styles/tokens.css',
            sizeBytes: 12_288,
          },
        ],
      },
    ]
    const media = aggregateContextMedia(mediaEvents)
    expect(media).toHaveLength(2)
    expect(media[0]?.mediaKind).toBe('image')
    expect(media[0]?.thumbnailUrl).toContain('data:image/png')
    expect(media[1]?.mediaKind).toBe('code')
    expect(formatByteSize(24_576)).toBe('24 KB')

    const skills = aggregateActiveSkills({
      profile: {
        agentId: 'alpha',
        displayName: 'Alpha',
        skillFilter: {
          chatAllowedSkills: ['design-review', 'blocked-skill'],
          blockedSkills: ['blocked-skill'],
        },
      },
      sessionSkills: ['tdd-runner', 'blocked-skill'],
      events: [{ kind: 'user', skillNames: ['token-audit'] }],
    })
    expect(skills.map(s => s.name)).toEqual(['tdd-runner', 'token-audit', 'design-review'])

    // Live-store handoff anchor takes priority
    const agentsLive: ApsisAgentProfileSnapshotLike = {
      sessions: {
        task_1: {
          sessionId: 'task_1',
          agentId: 'alpha',
          presetId: 'apsis-task',
          modeKind: 'task',
          locked: true,
          handoffFromSessionId: 's_origin_live',
          handoffSummary: 'Carried over architecture decisions',
        },
      },
    }
    expect(
      resolveHandoffAnchor({ sessionId: 's_task_1', agentsSnapshot: agentsLive }),
    ).toMatchObject({
      fromSessionId: 's_origin_live',
      summary: 'Carried over architecture decisions',
      source: 'live-store',
    })

    // Cold unloaded session falls back to scanning `source.kind === 'apsis:task-handoff'`
    const coldEvents: WingSessionEventLike[] = [
      {
        kind: 'context',
        data: {
          source: {
            kind: 'apsis:task-handoff',
            form: 'notice',
            fromSessionId: 's_origin_cold',
            summary: 'Task handoff from cold chat',
          },
          content: [
            {
              type: 'text',
              text: '<apsis-task-handoff from_session="s_origin_cold" agent="alpha" created_at="2026-12-01T00:00:00Z">\nSummary\n</apsis-task-handoff>',
            },
          ],
        },
      },
    ]
    expect(
      resolveHandoffAnchor({ sessionId: 's_cold_task', agentsSnapshot: null, events: coldEvents }),
    ).toMatchObject({
      fromSessionId: 's_origin_cold',
      summary: 'Task handoff from cold chat',
      createdAt: '2026-12-01T00:00:00Z',
      source: 'event-fallback',
    })
  })

  it('enforces zero-empty-section filtering and default expansion policy (all collapsed by default, artifacts separated from files)', () => {
    expect(buildVisibleWingSections(EMPTY_WING_CONVERSATION_DATA)).toEqual([])
    expect(DEFAULT_WING_EXPANDED_SECTIONS).toEqual({
      memory: false,
      artifacts: false,
      files: false,
      subagents: false,
      media: false,
      skills: false,
    })

    const partial: WingConversationData = {
      ...EMPTY_WING_CONVERSATION_DATA,
      memory: {
        recalled: [
          {
            itemId: 'm1',
            text: 'Recalled note',
            sourceKind: 'session',
            category: 'facts_and_prefs',
            recallCount: 1,
          },
        ],
        saved: [],
      },
      artifacts: [{ id: 'art_1', kind: 'mermaid', title: 'Architecture Flow' }],
      files: [
        {
          path: 'src/index.ts',
          basename: 'index.ts',
          added: 10,
          deleted: 2,
          status: 'modified',
        },
      ],
      skills: {
        skills: [],
        handoff: { fromSessionId: 's_prev', source: 'live-store' },
      },
    }

    const visible = buildVisibleWingSections(partial)
    expect(visible.map(s => [s.id, s.count, s.showCountBadge, s.defaultExpanded])).toEqual([
      ['memory', 1, true, false],
      ['artifacts', 1, true, false],
      ['files', 1, true, false],
      ['skills', 1, true, false],
    ])

    // Incognito / disabled / group notice keeps memory section visible WITHOUT misleading numeric "1" badge
    const incognitoSections = buildVisibleWingSections({
      ...EMPTY_WING_CONVERSATION_DATA,
      memory: {
        recalled: [],
        saved: [],
        opening: {
          sessionId: 's_incog',
          agentId: 'default',
          status: 'incognito',
          mode: 'incognito',
          sharePublicFacts: false,
          coreMarkdown: '',
          coreLineCount: 0,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        },
      },
    })
    expect(incognitoSections).toHaveLength(1)
    expect(incognitoSections[0]).toMatchObject({ id: 'memory', count: 0, showCountBadge: false })

    // Per-session remembered expansion state
    const initial = getSessionWingExpandedSections('s_1')
    expect(initial.memory).toBe(false)
    expect(initial.files).toBe(false)
    const toggled = toggleWingSectionExpanded(initial, 'files')
    saveSessionWingExpandedSections('s_1', toggled)
    expect(getSessionWingExpandedSections('s_1').files).toBe(true)
    expect(getSessionWingExpandedSections('s_2').files).toBe(false)
  })
})

const SECTION = 'conversation.session.panel.section'
const ACTIONS = SECTION + '.actions'
const SECTION_IDS = ['apsis-memory', 'apsis-artifacts', 'apsis-files', 'apsis-btw', 'apsis-media', 'apsis-skills']

// Mirror the host's two independent outlets (actions first, body retained on collapse).
// Removing a registration unmounts its React subtree, as the DSH slot ledger does.
function panelHarness(
  services: Omit<RightWingContextLike, 'slots'> = {},
  options: RegisterRightWingOptions = {},
) {
  const entries = new Map<string, { opts: RightWingSlotRegisterOptions; component: ComponentType<PanelRuntime> }>()
  const revision = createMutableStore(0)
  const listeners = new Set<() => void>()
  const { dispose } = createRightWingController({
    ...services,
    slots: {
      inject: (_name, register) => register(),
      register(opts, component) {
        const key = opts.name + ':' + (opts.id ?? opts.key ?? '')
        expect(entries.has(key)).toBe(false)
        entries.set(key, { opts, component: component as ComponentType<PanelRuntime> })
        return () => {
          entries.delete(key)
          revision.set(revision.getSnapshot() + 1)
        }
      },
      subscribe(_name, listener) {
        const off = () => listener()
        listeners.add(off)
        return () => { listeners.delete(off) }
      },
    },
  }, { storage: null, ...options })

  function Outlets({ runtime, ids }: { runtime: PanelRuntime; ids: string[] }) {
    useSyncExternalStore(revision.subscribe, revision.getSnapshot)
    return ids.map(id => {
      const section = entries.get(SECTION + ':' + id)
      const action = entries.get(ACTIONS + ':' + id)
      if (!section && !action) return null
      return createElement('section', { key: id, 'data-session-panel-section': id },
        action && createElement('span', { 'data-action': id }, createElement(action.component, { sessionId: runtime.sessionId })),
        section && createElement('div', { 'data-body': id }, createElement(section.component, runtime)),
      )
    })
  }
  return {
    entries, dispose, listeners,
    view: (runtime: PanelRuntime, ids = SECTION_IDS) => createElement(Outlets, { runtime, ids }),
  }
}

const six = [1, 2, 3, 4, 5, 6]
const openingFixture = {
  sessionId: 's_live', agentId: 'alpha', status: 'committed' as const, mode: 'write' as const,
  coreMarkdown: '<!-- derived_from: private -->\n**Opening** ' + 'quiet '.repeat(70),
  coreLineCount: 1, sharePublicFacts: true, sharedFacts: ['A shared fact'],
  handoffEntries: ['[2026-12-19 18:04 · Source - session] User: Handoff summary'],
  soloAwaySummary: 'While away',
}

describe('Native session panel', () => {
  it('registers only six ordered, localizable section pairs, with actual empty DOM for empty sessions', async () => {
    let t = tZh
    const register = vi.fn(() => () => {})
    const openTab = vi.fn()
    const panel = panelHarness({
      sidebarRightTabs: { register },
      sidebarRight: { mounted: createMutableStore('s_empty'), openTab },
    }, { resolveT: () => t })
    const bodies = [...panel.entries.values()].filter(entry => entry.opts.name === SECTION)
    expect(bodies.map(({ opts }) => opts.id)).toEqual(SECTION_IDS)
    expect(bodies.map(({ opts }) => opts.order)).toEqual([50, 120, 140, 230, 450, 500])
    const titles = () => bodies.map(({ opts }) => opts.label?.())
    expect(titles()).toEqual(['记忆', '对话产物', '工作区变更文件', '旁路追问分支', '附件', '已启用技能'])
    t = tEn
    expect(titles()).toEqual(['Memory', 'Artifacts', 'Changed files', 'Side questions', 'Attachments', 'Active skills'])
    expect([...panel.entries.values()].filter(entry => entry.opts.name === ACTIONS).map(entry => entry.opts.key)).toEqual(SECTION_IDS)
    expect([...panel.entries.keys()].some(key => key.includes('sidebar.right.pane.tab'))).toBe(false)
    expect(register).not.toHaveBeenCalled()
    expect(openTab).not.toHaveBeenCalled()

    await withReactDom(async ({ container, root }) => {
      await act(async () => { root.render(panel.view({ sessionId: 's_empty' })) })
      for (const id of SECTION_IDS) {
        expect(container.querySelector(`[data-body="${id}"]`)?.childNodes).toHaveLength(0)
        expect(container.querySelector(`[data-action="${id}"]`)?.childNodes).toHaveLength(0)
      }
      act(() => panel.dispose())
      expect(container.childNodes).toHaveLength(0)
      expect(panel.entries.size).toBe(0)
      expect(panel.listeners.size).toBe(0)
      panel.dispose()
    })
  })

  it('folds after five rows in all lists and routes file, artifact, attachment, /btw and memory actions', async () => {
    const sessionId = 's_live'
    const openTab = vi.fn()
    const openResource = vi.fn()
    const onOpenPartnerMemory = vi.fn()
    const selectSession = vi.fn()
    const dismissOverlay = vi.fn()
    const imageUrl = vi.fn(async () => 'blob:host-owned-image')
    const artifactStore = createArtifactStore()
    for (const index of six.slice(0, 5)) {
      artifactStore.registerLiveBlock(sessionId, {
        kind: 'html', lang: 'html', code: `<title>Artifact ${index}</title>`, origin: 'document',
      })
    }
    const branches = six.map(index => ({
      parentSessionId: sessionId, sessionId: 'branch-' + index, title: 'Question ' + index, promoted: false,
    }))
    const btw = createMutableStore({ branches: [
      ...branches,
      { ...branches[0], sessionId: 'old', promoted: true },
      { ...branches[1], sessionId: 'unrelated', parentSessionId: 's_other' },
    ] })
    const agents = createMutableStore({
      profiles: [{ agentId: 'alpha', displayName: 'Alpha' }],
      sessions: { live: { agentId: 'alpha', handoffFromSessionId: 's_origin' } },
    })
    const memory = createMutableStore({ revision: 1, enabled: true })
    const getSessionOpeningMemory = vi.fn(async () => openingFixture)
    const listSessionItems = vi.fn(async () => six.map(id => ({
      itemId: 'saved-' + id, text: ('Saved ' + id + ' ').repeat(18),
      source: ['quick_note', 'dreaming', 'remember'][id % 3], category: 'experiences',
    })))
    const chat = createMutableStore({ legacy: { nodes: [
      {
        kind: 'assistant', text: '```mermaid\ngraph TD\nA --> B\n```',
      },
      {
        kind: 'context',
        source: { kind: 'apsis:memory-recall', agentId: 'alpha', form: 'recall',
          items: six.map(id => ({ itemId: 'rec_' + id, sourceKind: 'session', category: 'facts_and_prefs' })) },
        content: [{ type: 'text', text: six.map(id => `- [rec_${id}] ${'Long recall '.repeat(10)}`).join('\n') }],
      },
      {
        type: 'user/message',
        content: six.map(id => ({ type: 'image', path: 'photos/pic ' + id + '.png', id: 'photo-' + id })),
      },
      {
        type: 'tool/result', seq: 77,
        data: { content: [{ type: 'image', attachment: { attachmentId: 'capture', mediaType: 'image/png' } }] },
      },
    ] } })
    const panel = panelHarness({
      sidebarRight: { mounted: createMutableStore(sessionId), openTab, openResource },
      get(name) {
        if (name === 'uiConversation') return { imageUrl }
        if (name === 'apsisBtwClient') return { store: btw }
        if (name === 'apsisMemoryClient') return { store: memory, listSessionItems, getSessionOpeningMemory }
        if (name === 'apsisAgentProfileClient') return { store: agents }
        if (name === 'uiWorkspace') return { openSession: selectSession }
      },
    }, {
      artifactStore, onOpenPartnerMemory, getSessions: () => [{ id: 's_source', title: 'Source - session' }],
    })
    const runtime = {
      sessionId, dismissOverlay, useChat: makeRealSelectorHook(chat),
      useProjection: makeRealProjectionHook({
        skills: six.map(id => 'skill-' + id),
        changedFiles: six.map(id => ({ path: 'file ' + id + '.txt', added: id })),
      }),
    }
    try {
      await withReactDom(async ({ container, root }) => {
        await act(async () => { root.render(panel.view(runtime)) })
        const body = (id: string) => container.querySelector(`[data-body="apsis-${id}"]`)!
        for (const [index, id] of SECTION_IDS.entries()) {
          const action = container.querySelector(`[data-action="${id}"]`)!
          expect(action.textContent, id).toBe(['12', '6', '6', '6', '7', '6'][index])
          expect(action.querySelector('button')).toBeNull()
          expect(container.querySelector(`[data-body="${id}"]`)?.textContent).not.toBe('')
        }
        const lists = [
          [body('memory').querySelector('[data-wing-memory-group="recalled"]')!, '[data-wing-recalled-id]'],
          [body('memory').querySelector('[data-wing-memory-group="saved"]')!, '[data-wing-saved-id]'],
          [body('artifacts'), '[data-wing-artifact-id]'],
          [body('files'), '[data-wing-file-path]'],
          [body('media'), '[data-wing-media-id]'],
          [body('btw'), '[data-apsis-btw-wing-branch]'],
          [body('skills'), '[data-wing-skill-name]'],
        ] as const
        for (const [list, selector] of lists) {
          expect(list.querySelectorAll(selector), selector).toHaveLength(5)
          const fold = list.querySelector('[data-session-panel-row="fold"]')!.querySelector('button')!
          expect(fold.textContent).toBe('展开其余 1 项')
          act(() => fold.click())
          expect(list.querySelectorAll(selector)).toHaveLength(6)
          expect(fold.textContent).toBe('收起')
          act(() => fold.click())
          expect(list.querySelectorAll(selector)).toHaveLength(5)
        }
        for (const kind of ['recalled', 'saved']) {
          const group = body('memory').querySelector(`[data-wing-memory-group="${kind}"]`)!
          const toggle = group.querySelector('[data-wing-memory-expand]')!
          act(() => toggle.click())
          expect(toggle.getAttribute('aria-expanded')).toBe('true')
        }
        expect(body('memory').textContent).toContain('手动记下')
        expect(body('memory').textContent).toContain('整理沉淀')
        expect(body('memory').textContent).toContain('即时记下')
        expect(body('memory').textContent).not.toContain('A shared fact')
        act(() => body('memory').querySelector('[data-wing-opening-toggle]')!.click())
        expect(body('memory').textContent).toContain('A shared fact')
        expect(body('memory').textContent).toContain('Handoff summary')
        expect(body('memory').textContent).toContain('While away')
        expect(body('memory').textContent).not.toContain('derived_from')
        act(() => body('memory').querySelector('[data-wing-opening-core-toggle]')!.click())
        act(() => body('memory').querySelector('[data-wing-handoff-from="s_source"]')!.click())
        expect(selectSession).toHaveBeenCalledWith('s_source')
        act(() => body('memory').querySelector('[data-wing-handoff-jump]')!.click())
        expect(selectSession).toHaveBeenCalledWith('s_origin')
        act(() => body('memory').querySelector('[data-wing-action="manage-memory"]')!.click())
        expect(onOpenPartnerMemory).toHaveBeenCalledWith('alpha')
        act(() => agents.set({ ...agents.getSnapshot(), profiles: [] }))
        expect(body('memory').querySelector('[data-wing-action="manage-memory"]')).toBeNull()
        const artifact = body('artifacts').querySelector('[data-wing-artifact-id]')!
        act(() => artifact.querySelector('button')!.click())
        expect(openTab).toHaveBeenCalledWith('apsis-artifact')
        expect(artifactStore.getSnapshot().selectionBySession[sessionId]).toMatchObject({
          artifactId: artifact.getAttribute('data-wing-artifact-id'), fingerprint: expect.any(String), groupKey: expect.any(String),
        })
        act(() => body('files').querySelector('button')!.click())
        expect(openResource).toHaveBeenCalledWith('dsh-resource://file/session/s_live/file%201.txt')
        openResource.mockImplementationOnce(() => { throw new Error('No preview') })
        act(() => body('files').querySelector('button')!.click())
        expect(openTab).toHaveBeenCalledWith('files')
        act(() => body('media').querySelector('button')!.click())
        expect(openResource).toHaveBeenCalledWith('dsh-resource://file/session/s_live/photos/pic%201.png')
        const expandShots = body('media').querySelector('[data-wing-media-screenshots-note]')!.querySelector('button')!
        expect(expandShots.textContent).toContain('1 张工具截图')
        expect(imageUrl).not.toHaveBeenCalled()
        await act(async () => { expandShots.click() })
        expect(imageUrl).toHaveBeenCalledWith(sessionId, { attachmentId: 'capture', mediaType: 'image/png' })
        expect(body('media').querySelector('img')?.getAttribute('src')).toBe('blob:host-owned-image')
        expect(body('media').textContent).toContain('工具截图 1')
        act(() => expandShots.click())
        expect(body('media').textContent).not.toContain('工具截图 1')
        act(() => body('btw').querySelector('[data-apsis-btw-wing-branch="branch-2"]')!.click())
        expect(getBtwCardUiState(sessionId)).toMatchObject({ open: true, activeBranchSessionId: 'branch-2' })
        expect(dismissOverlay).toHaveBeenCalledTimes(8)
        expect(getSessionOpeningMemory).toHaveBeenCalledTimes(1)
        expect(listSessionItems).toHaveBeenCalledTimes(1)
        act(() => panel.dispose())
        expect(container.childNodes).toHaveLength(0)
        for (const store of [memory, agents, chat, btw]) expect(store.listenerCount()).toBe(0)
      })
    } finally {
      closeBtwCard(sessionId)
      panel.dispose()
    }
  })

  it('shares memory per session under StrictMode, masks all opening policies synchronously, ignores stale completions and retries independently', async () => {
    const base: ApsisMemorySnapshotLike = {
      enabled: true, defaultAgentId: 'alpha', revision: 1, sessionAgents: { live: 'alpha' },
    }
    const store = createMutableStore(base)
    const opening = vi.fn(async () => openingFixture)
    const saved = vi.fn(async () => [] as ApsisSessionMemoryItemLike[])
    const client: ApsisMemoryClientLike = { store, getSessionOpeningMemory: opening, listSessionItems: saved }
    const panel = panelHarness({ get: key => key === 'apsisMemoryClient' ? client : undefined })
    const show = (sessionId: string) => createElement(StrictMode, null,
      panel.view({ sessionId }, ['apsis-memory']),
      panel.view({ sessionId }, ['apsis-memory']),
    )
    try {
      await withReactDom(async ({ container, root }) => {
        await act(async () => { root.render(show('s_live')) })
        expect(opening).toHaveBeenCalledTimes(1)
        expect(opening).toHaveBeenCalledWith('s_live', {})
        expect(saved).toHaveBeenCalledTimes(1)
        expect(container.querySelectorAll('[data-wing-badge-count="4"]')).toHaveLength(2)
        act(() => container.querySelector('[data-wing-opening-toggle]')!.click())
        expect(container.textContent).toContain('A shared fact')

        const late = Promise.withResolvers<typeof openingFixture>()
        opening.mockReturnValueOnce(late.promise)
        await act(async () => { store.set({ ...base, revision: 2 }) })
        expect(opening).toHaveBeenCalledTimes(2)
        expect(saved).toHaveBeenCalledTimes(2)
        for (const [status, policy] of [
          ['incognito', { sessionModes: { live: 'incognito' } }],
          ['disabled', { enabled: false }],
          ['group_ephemeral', { sessionModeReasons: { live: 'group' } }],
          ['group_ephemeral', { groupSessionIds: ['live'] }],
        ] as const) {
          act(() => store.set({ ...base, revision: 2, ...policy }))
          expect(container.querySelector(`[data-wing-opening-status="${status}"]`)).not.toBeNull()
          expect(container.querySelector('[data-wing-opening-toggle]')).toBeNull()
          expect(container.querySelector('[data-wing-badge-count]')).toBeNull()
          expect(container.textContent).not.toContain('A shared fact')
        }
        await act(async () => { late.resolve(openingFixture) })
        expect(opening).toHaveBeenCalledTimes(2)
        expect(container.querySelector('[data-wing-opening-toggle]')).toBeNull()

        opening.mockRejectedValueOnce(new Error('Opening failed'))
        saved.mockRejectedValueOnce(new Error('Saved failed'))
        await act(async () => {
          root.render(panel.view({ sessionId: 's_live' }, ['apsis-memory']))
          store.set({ ...base, revision: 3 })
        })
        expect(opening).toHaveBeenCalledTimes(3)
        expect(saved).toHaveBeenCalledTimes(3)
        const openError = container.querySelector('[data-wing-opening-error]')!
        expect(container.querySelector('[data-wing-memory-error]')).not.toBeNull()
        await act(async () => { openError.querySelector('button')!.click() })
        expect(opening).toHaveBeenCalledTimes(4)
        expect(saved).toHaveBeenCalledTimes(3)
        expect(container.querySelector('[data-wing-opening-toggle]')).not.toBeNull()
        await act(async () => { container.querySelector('[data-wing-memory-error]')!.querySelector('button')!.click() })
        expect(opening).toHaveBeenCalledTimes(4)
        expect(saved).toHaveBeenCalledTimes(4)
        expect(container.querySelector('[role="alert"]')).toBeNull()

        const pending = Promise.withResolvers<typeof openingFixture>()
        opening.mockReturnValueOnce(pending.promise)
        await act(async () => { root.render(panel.view({ sessionId: 's_other' }, ['apsis-memory'])) })
        expect(opening).toHaveBeenCalledWith('s_other', { agentId: 'alpha' })
        expect(container.querySelector('[data-wing-opening-loading]')).not.toBeNull()
        expect(container.querySelector('[data-wing-badge-count]')).toBeNull()
        await act(async () => { pending.resolve(openingFixture) })
        expect(container.querySelector('[data-body="apsis-memory"]')?.childNodes).toHaveLength(0)
      })
      expect(store.listenerCount()).toBe(0)
    } finally {
      panel.dispose()
    }
  })

  it('sends exact forget scope and text, handles mismatches, and updates the count from either view', async () => {
    const store = createMutableStore<ApsisMemorySnapshotLike>({
      enabled: true, sessionAgents: { live: 'alpha' }, revision: 1,
    })
    const saved = vi.fn(async () => [
      { itemId: 'same', text: 'private v1', source: 'remember', category: 'facts_and_prefs' },
      { itemId: 'same', text: 'shared v1', source: 'quick_note', category: 'shared_facts' },
    ])
    const forgetItem = vi.fn(async () => ({ found: true, agentId: 'alpha' }))
    const panel = panelHarness({
      get: name => name === 'apsisMemoryClient' ? { store, listSessionItems: saved, forgetItem } : undefined,
    })
    try {
      await withReactDom(async ({ container, root }) => {
        await act(async () => { root.render(panel.view({ sessionId: 's_live' }, ['apsis-memory'])) })
        const badge = () => container.querySelector('[data-action="apsis-memory"]')!.textContent
        const forget = () => container.querySelector('[data-wing-forget-btn]')!.click()
        const confirm = () => container.querySelector('[data-wing-forget-confirm]')!.click()
        expect(badge()).toBe('2')
        act(forget)
        expect(forgetItem).not.toHaveBeenCalled()
        act(() => container.querySelector('[data-wing-forget-cancel]')!.click())
        act(forget)
        saved.mockResolvedValueOnce([
          { itemId: 'same', text: 'private v2', source: 'remember', category: 'facts_and_prefs' },
          { itemId: 'same', text: 'shared v1', source: 'quick_note', category: 'shared_facts' },
        ])
        await act(async () => {
          store.set({ ...store.getSnapshot(), agents: { alpha: { revision: 2 } } })
        })
        expect(saved).toHaveBeenCalledTimes(2)
        expect(container.querySelector('[data-wing-forget-confirm]')).toBeNull()
        forgetItem.mockRejectedValueOnce(new Error('APSIS_MEMORY_FORGET_TEXT_MISMATCH'))
        act(forget)
        await act(async () => confirm())
        expect(badge()).toBe('2')
        expect(container.textContent).toContain(tZh('chat.recall.forgetTextMismatch'))
        act(forget)
        await act(async () => confirm())
        expect(forgetItem).toHaveBeenLastCalledWith('same', {
          sessionId: 's_live', scope: 'agent', agentId: 'alpha', expectedText: 'private v2',
        })
        expect(lookupForgottenMemory({ itemId: 'same', agentId: 'alpha', text: 'private v2' })).toBe('forgotten')
        expect(badge()).toBe('1')
        expect(container.textContent).toContain('shared v1')
        act(forget)
        await act(async () => confirm())
        expect(forgetItem).toHaveBeenLastCalledWith('same', {
          sessionId: 's_live', scope: 'shared', expectedText: 'shared v1',
        })
        expect(badge()).toBe('')
        expect(container.querySelector('[data-body="apsis-memory"]')?.childNodes).toHaveLength(0)
        await act(async () => { store.set({ ...store.getSnapshot(), revision: 3, sessionModes: { live: 'readonly' } }) })
        expect(container.textContent).toContain('private v1')
        expect(container.querySelector('[data-wing-forget-btn]')).toBeNull()
        act(() => recordForgottenMemory({ itemId: 'same', agentId: 'alpha', text: 'private v1' }))
        expect(badge()).toBe('')
      })
    } finally {
      panel.dispose()
    }
  })

  it('prunes only retired tabs on mount and teardown, including already adopted and cold sessions, and keeps the guide', async () => {
    const tools = ['terminal', 'files', 'apsis-browser', 'apsis-artifact', 'apsis-btw', 'guide']
    const kinds = ['apsis-context', ...tools]
    const storageKey = DSH_SIDEBAR_RIGHT_STORAGE_PREFIX + 's_cold'
    const persisted = JSON.stringify({ bySession: { s_cold: {
      minted: kinds.length,
      layout: {
        rootId: 'p', activePaneId: 'p', floats: [], expanded: true, mode: 'push',
        nodes: { p: { kind: 'pane', host: 'dock', id: 'p', tabs: kinds, activeTabId: 'apsis-context' } },
        tabs: Object.fromEntries(kinds.map(kind => [kind, { kind, id: kind, contentId: kind, title: kind }])),
      },
    } } })
    const storage = createMemoryStorage({ [storageKey]: persisted, unrelated: 'apsis-context' })
    const current = () => JSON.parse(storage.getItem(storageKey)!).bySession.s_cold.layout
    const inventory = createMutableStore<readonly SidebarRightOpenTabEntryLike[]>([
      ...kinds.map(kind => ({ kind, tabId: kind, sessionId: 's_live' })),
      { kind: 'apsis-context', tabId: 'second', sessionId: 's_other' },
    ])
    const openTab = vi.fn()
    const closeIn = vi.fn((sessionId: string, tabId: string) => {
      inventory.set(inventory.getSnapshot().filter(tab => tab.sessionId !== sessionId || tab.tabId !== tabId))
    })
    const panel = panelHarness({
      sidebarRight: {
        mounted: createMutableStore('s_live'), openTabs: inventory, openTab, closeIn,
        tabsIn: id => inventory.getSnapshot().filter(row => row.sessionId === id).map(row => ({ id: row.tabId, kind: row.kind })),
        active: () => { throw new Error('No pane selected') },
      },
      sidebarRightTabs: {
        register: vi.fn(() => () => {}),
        guide: () => kinds.map((kind, order) => ({ id: kind, order, kind, title: () => kind })),
      },
    }, { storage })
    expect(openTab).not.toHaveBeenCalled()
    expect(closeIn.mock.calls).toEqual([['s_live', 'apsis-context'], ['s_other', 'second']])
    expect(inventory.getSnapshot().map(row => row.kind)).toEqual(tools)
    expect(Object.keys(current().tabs)).toEqual(tools)
    expect(current().nodes.p.tabs).toEqual(tools)
    expect(tools).toContain(current().nodes.p.activeTabId)
    expect(storage.getItem('unrelated')).toBe('apsis-context')
    const Guide = panel.entries.get('sidebar.right.tab.guide:')!.component
    await withReactDom(({ container, root }) => {
      act(() => root.render(createElement(Guide, { sessionId: 's_live' })))
      expect(container.querySelector('[data-apsis-guide-entry="apsis-context"]')).toBeNull()
      act(() => container.querySelector('[data-apsis-guide-entry="terminal"]')!.click())
      expect(openTab).toHaveBeenCalledWith('terminal')
    })
    storage.setItem(storageKey, persisted)
    inventory.set([...inventory.getSnapshot(), { sessionId: 's_live', tabId: 'late', kind: 'apsis-context' }])
    panel.dispose()
    panel.dispose()
    expect(inventory.getSnapshot().map(row => row.kind)).toEqual(tools)
    expect(closeIn).toHaveBeenCalledTimes(3)
    expect(Object.keys(current().tabs)).toEqual(tools)
    expect(panel.entries.size).toBe(0)
    expect(panel.listeners.size).toBe(0)
    expect(inventory.listenerCount()).toBe(0)
  })

  it('waits for an initial privacy snapshot and avoids ambiguous handoff links', async () => {
    const store = createMutableStore<ApsisMemorySnapshotLike | null>(null)
    const opening = vi.fn(async () => openingFixture)
    const panel = panelHarness({
      get: key => key === 'apsisMemoryClient' ? { store, getSessionOpeningMemory: opening } : undefined,
    }, {
      getSessions: () => [
        { id: 's_first', title: 'Source - session' },
        { id: 's_second', title: 'Source - session' },
      ],
    })
    try {
      await withReactDom(async ({ container, root }) => {
        await act(async () => { root.render(panel.view({ sessionId: 's_live' }, ['apsis-memory'])) })
        expect(opening).not.toHaveBeenCalled()
        expect(container.querySelector('[data-wing-opening-loading]')).not.toBeNull()
        await act(async () => { store.set({ enabled: true, groupSessionIds: ['live'] }) })
        expect(opening).not.toHaveBeenCalled()
        expect(container.querySelector('[data-wing-opening-status="group_ephemeral"]')).not.toBeNull()
        await act(async () => { store.set({ enabled: true }) })
        expect(opening).toHaveBeenCalledTimes(1)
        act(() => container.querySelector('[data-wing-opening-toggle]')!.click())
        expect(container.textContent).toContain('Source - session')
        expect(container.querySelector('[data-wing-handoff-from]')).toBeNull()
      })
    } finally {
      panel.dispose()
    }
  })

  it('cancels in-flight summaries on session change and hot-disable, even with identical sequence numbers', async () => {
    const events = createMutableStore({ events: [{ type: 'workspace/changes', seq: 18, data: { turn: 1 } }] })
    const signals: AbortSignal[] = []
    const pending = Promise.withResolvers<ReturnType<typeof parseHostChangesSummary>>()
    const panel = panelHarness({
      get: name => name === 'sessions' ? { binding: () => ({ eventSource: events }) } : undefined,
    }, {
      fetchChangesSummary: (_id, _seq, signal) => {
        signals.push(signal)
        return signals.length === 1 ? pending.promise : new Promise(() => {})
      },
    })
    try {
      await withReactDom(async ({ container, root }) => {
        await act(async () => { root.render(panel.view({ sessionId: 's_a' }, ['apsis-files'])) })
        expect(signals).toHaveLength(1)
        expect(signals[0]?.aborted).toBe(false)
        await act(async () => { root.render(panel.view({ sessionId: 's_b' }, ['apsis-files'])) })
        expect(signals).toHaveLength(2)
        expect(signals[0]?.aborted).toBe(true)
        expect(signals[1]?.aborted).toBe(false)
        await act(async () => {
          pending.resolve(parseHostChangesSummary({
            turn: 1, total: 1, added: 1, deleted: 0,
            files: [{ path: 'old.txt', display: 'old.txt', added: 1, deleted: 0 }],
          }))
        })
        expect(container.textContent).toBe('')
        act(() => panel.dispose())
        expect(signals[1]?.aborted).toBe(true)
        expect(events.listenerCount()).toBe(0)
        expect(container.childNodes).toHaveLength(0)
      })
    } finally {
      panel.dispose()
    }
  })

  it('H2: calls listSessionItems strictly once in static state even when resolveT returns a fresh function every render, and avoids re-render loops when memory client is absent', async () => {
    const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'alpha',
      agents: {
        alpha: { agentId: 'alpha', revision: 1 },
      },
    })
    const listSessionItems = vi.fn(async (): Promise<readonly ApsisSessionMemoryItemLike[]> => [
      {
        itemId: 'm_once',
        text: 'Loaded once without loop',
        category: 'facts_and_prefs',
        src: ['s_h2'],
        source: 'remember',
      },
    ])

    let registeredSlotComponent: ((props: PanelRuntime) => unknown) | null = null
    let memoryPluginInstalled = true

    const ctx: RightWingContextLike = {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: createMutableStore<string | undefined>('s_h2'),
        openTab: () => {},
      },
      slots: {
        register(opts, component) {
          if (opts.name === 'conversation.session.panel.section' && opts.id === 'apsis-memory') {
            registeredSlotComponent = component as unknown as (
              props: PanelRuntime,
            ) => unknown
          }
          return () => {}
        },
      },
      get(name: string) {
        if (name === 'apsisMemoryClient' && memoryPluginInstalled) {
          return { store: memoryStore, listSessionItems }
        }
        return undefined
      },
    }

    // Intentionally return a brand-new translator closure on every call (mirrors real `index.tsx` resolveT)
    const dispose = registerRightWing(ctx, {
      resolveT: () => (key, params) => tZh(key, params),
    })

    try {
      await withReactDom(async ({ container, root }) => {
        const SlotComponent = registeredSlotComponent as (
          props: PanelRuntime,
        ) => ReturnType<typeof createElement>

        await act(async () => {
          root.render(createElement(SlotComponent, { sessionId: 's_h2' }))
          await Promise.resolve()
          await Promise.resolve()
          await Promise.resolve()
        })

        // Trigger another parent render with a fresh `t` prop closure: must NOT re-fetch `listSessionItems`
        await act(async () => {
          root.render(
            createElement(SlotComponent, {
              sessionId: 's_h2',
              t: (key, params) => tZh(key as never, params),
            }),
          )
          await Promise.resolve()
          await Promise.resolve()
        })

        expect(listSessionItems).toHaveBeenCalledTimes(1)
        expect(container.textContent).toContain('Loaded once without loop')

        // Memory plugin absent branch: re-renders stay completely quiet and reuse stable empty array
        memoryPluginInstalled = false
        await act(async () => {
          root.render(createElement(SlotComponent, { sessionId: 's_no_mem' }))
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(listSessionItems).toHaveBeenCalledTimes(1)
        expect(container.childNodes).toHaveLength(0)
      })
    } finally {
      dispose()
    }
  })

  it('M9: aggregates real workspace/changes & deliverables/presented via session binding eventSource + Host changes.summary and opens changes-review diff', async () => {
    expect(buildChangesSummaryUrl('s_deliv', 42)).toBe('api/changes.summary?sessionId=s_deliv&seq=42')
    const validSummary = parseHostChangesSummary({
      turn: 2,
      total: 2,
      added: 34,
      deleted: 5,
      files: [
        {
          path: 'packages/ui-shell/src/client/wing/register-right-wing.ts',
          display: 'packages/ui-shell/src/client/wing/register-right-wing.ts',
          added: 30,
          deleted: 5,
        },
        {
          path: 'packages/ui-shell/src/client/wing/wing-model.ts',
          display: 'packages/ui-shell/src/client/wing/wing-model.ts',
          added: 4,
          deleted: 0,
        },
      ],
    })
    expect(validSummary?.files).toHaveLength(2)
    expect(parseHostChangesSummary({ turn: 0, files: [] })).toBeNull()

    // Pure extraction merges Host summary (richest) + deliverables/presented + produced fallback
    const timeline = {
      turnOrder: [1, 2],
      turns: new Map([
        [
          1,
          {
            turn: 1,
            data: {
              get: (key: string) =>
                key === 'deliverables'
                  ? {
                      produced: [{ path: 'packages/ui-shell/src/client/wing/wing-model.ts' }],
                      presented: [{ path: 'docs/report.md', seq: 15, index: 0 }],
                    }
                  : undefined,
            },
          },
        ],
        [
          2,
          {
            turn: 2,
            data: {
              get: (key: string) =>
                key === 'deliverables' ? { changes: { seq: 42 } } : undefined,
            },
          },
        ],
      ]),
    }
    expect(extractWorkspaceChangesAnnouncements({ timeline })).toEqual([{ turn: 2, seq: 42 }])
    const extracted = extractChangedFilesFromDeliverables({
      timeline,
      summariesBySeq: { 42: validSummary! },
    })
    expect(extracted.map(f => [f.path, f.added, f.deleted, f.seq, f.turn])).toEqual([
      ['packages/ui-shell/src/client/wing/wing-model.ts', 4, 0, 42, 2],
      ['docs/report.md', 0, 0, 15, 1],
      ['packages/ui-shell/src/client/wing/register-right-wing.ts', 30, 5, 42, 2],
    ])

    // Live connected slot test via `sessions.binding(sessionId).eventSource` + `fetchChangesSummary`
    const eventSource = createMutableStore({
      entries: [
        {
          event: {
            type: 'workspace/changes',
            seq: 42,
            data: { turn: 2 },
          },
        },
        {
          event: {
            type: 'deliverables/presented',
            seq: 45,
            data: { turn: 2, files: [{ path: 'docs/summary.md' }] },
          },
        },
      ],
    })
    const fetchChangesSummary = vi.fn<NonNullable<RegisterRightWingOptions['fetchChangesSummary']>>(async () => validSummary)
    const tabOpenResource = vi.fn()
    const tabOpenTab = vi.fn()
    const panel = panelHarness({
      sidebarRight: {
        mounted: createMutableStore<string | undefined>('s_deliv'),
        openTab: tabOpenTab,
        openResource: tabOpenResource,
      },
      get: name => name === 'sessions' ? { binding: () => ({ eventSource }) } : undefined,
    }, { fetchChangesSummary })

    try {
      await withReactDom(async ({ container, root }) => {
        await act(async () => {
          root.render(createElement(StrictMode, null, panel.view({
            sessionId: 's_deliv',
            useProjection: makeRealProjectionHook({
              changedFiles: [{ path: 'packages/ui-shell/src/client/wing/register-right-wing.ts', added: 0 }],
            }),
          }, ['apsis-files'])))
        })

        // Fetched strictly once for (s_deliv, seq=42)
        expect(fetchChangesSummary).toHaveBeenCalledTimes(1)
        expect(fetchChangesSummary.mock.calls[0]?.[0]).toBe('s_deliv')
        expect(fetchChangesSummary.mock.calls[0]?.[1]).toBe(42)

        expect(container.querySelector('[data-wing-badge-count]')?.textContent).toBe('3')
        const filesPanel = container.querySelector('[data-body="apsis-files"]')
        expect(filesPanel?.textContent).toContain('register-right-wing.ts')
        expect(filesPanel?.textContent).toContain('+30')
        expect(filesPanel?.textContent).toContain('-5')
        expect(filesPanel?.textContent).toContain('summary.md')

        const diffRowBtn = container
          .querySelector(
            '[data-wing-file-path="packages/ui-shell/src/client/wing/register-right-wing.ts"]',
          )
          ?.querySelector('button')
        act(() => {
          diffRowBtn?.click()
        })
        expect(tabOpenResource).toHaveBeenCalledWith(
          'dsh-resource://changes-review/session/s_deliv/42/2',
          { params: { index: 0 } },
        )

        // Clicking a `deliverables/presented` file opens it directly in DSH document preview (NOT a bogus `changes-review` URL)
        const presentedRowBtn = container
          .querySelector('[data-wing-file-path="docs/summary.md"]')
          ?.querySelector('button')
        act(() => {
          presentedRowBtn?.click()
        })
        expect(tabOpenResource).toHaveBeenCalledTimes(2)
        expect(tabOpenResource).toHaveBeenNthCalledWith(
          2,
          'dsh-resource://file/session/s_deliv/docs/summary.md',
        )
        expect(tabOpenTab).not.toHaveBeenCalled()
      })
    } finally {
      panel.dispose()
    }
  })

  it('M10: selectHostSession and wing subagent/handoff jumps prefer ctx.get("uiWorkspace").openSession before falling back', () => {
    const openSessionSpy = vi.fn()
    const legacySelectSpy = vi.fn()

    const ctxWithWorkspace: RightWingContextLike = {
      slots: { register: () => () => {} },
      get(name: string) {
        if (name === 'uiWorkspace') return { openSession: openSessionSpy }
        if (name === 'sessions') return { select: legacySelectSpy }
        return undefined
      },
    }

    selectHostSession(ctxWithWorkspace, 's_target_subagent')
    expect(openSessionSpy).toHaveBeenCalledWith('s_target_subagent')
    expect(legacySelectSpy).not.toHaveBeenCalled()

    const ctxFallbackOnly: RightWingContextLike = {
      slots: { register: () => () => {} },
      get(name: string) {
        if (name === 'sessions') return { select: legacySelectSpy }
        return undefined
      },
    }
    selectHostSession(ctxFallbackOnly, 's_target_handoff')
    expect(legacySelectSpy).toHaveBeenCalledWith('s_target_handoff')
  })

  it('syncs inline 2-click forget bidirectionally between chat-stream recall card and session panel, and omits stale Long-Term Memory footer', async () => {
    clearForgottenMemoryStoreForTest()
    try {
      const forgetSpy = vi.fn(async () => ({ found: true }))
      const recall = {
        kind: 'apsis:memory-recall' as const,
        form: 'recall' as const,
        retainedMessages: 2,
        agentId: 'guzhou',
        timedOut: false,
        totalCount: 2,
        omittedMessages: 0,
        truncated: false,
        itemIds: ['m_rec_1', 'm_rec_2'],
        items: [
          {
            itemId: 'm_rec_1',
            sourceKind: 'session' as const,
            category: 'shared_facts' as const,
            categoryExplicit: true,
            sinceDate: '2026-12-12',
          },
          {
            itemId: 'm_rec_2',
            sourceKind: 'session' as const,
            category: 'facts_and_prefs' as const,
            categoryExplicit: true,
            sinceDate: '2026-12-12',
          },
        ],
        references: [{ label: 'Long-Term Memory (2)', retainedMessages: 2, omittedMessages: 0, truncated: false }],
      }
      const previews = new Map<string, string>([
        ['m_rec_1', 'Shared fact text'],
        ['m_rec_2', 'Private preference text'],
      ])
      const wingData = {
        ...EMPTY_WING_CONVERSATION_DATA,
        memory: {
          recalled: [
            {
              itemId: 'm_rec_1',
              agentId: 'guzhou',
              text: 'Shared fact text',
              sinceDate: '2026-12-12',
              sourceKind: 'session' as const,
              category: 'shared_facts' as const,
              categoryExplicit: true,
              hasPreviewText: true,
              recallCount: 1,
            },
            {
              itemId: 'm_rec_2',
              agentId: 'guzhou',
              text: 'Private preference text',
              sinceDate: '2026-12-12',
              sourceKind: 'session' as const,
              category: 'facts_and_prefs' as const,
              categoryExplicit: true,
              hasPreviewText: true,
              recallCount: 1,
            },
          ],
          saved: [],
        },
      }

      await withReactDom(async ({ container, root }) => {
        act(() => {
          root.render(
            createElement(
              'div',
              null,
              createElement(ApsisMemoryRecallCard, {
                recall,
                previews,
                defaultOpen: true,
                onForgetItem: forgetSpy,
                t: tZh,
              }),
              createElement(SessionMemory, {
                data: wingData.memory,
                onForgetMemory: forgetSpy,
                t: tZh,
              }),
            ),
          )
        })

        // Redundant "Long-Term Memory (2)" footer is omitted when items are displayed
        expect(container.textContent).not.toContain('Long-Term Memory (2)')
        expect(
          container.querySelector('[data-apsis-memory-recall="true"]')?.getAttribute('data-recall-count'),
        ).toBe('2')
        expect(container.querySelector('[data-wing-recalled-id="m_rec_1"]')).not.toBeNull()

        // Forget in the panel -> the recall card sees the shared edit immediately.
        act(() => {
          container.querySelector('[data-wing-forget-btn="m_rec_1"]')?.click()
        })
        await act(async () => {
          container.querySelector('[data-wing-forget-confirm="m_rec_1"]')?.click()
          await Promise.resolve()
        })
        expect(forgetSpy).toHaveBeenCalledWith('m_rec_1', { scope: 'shared', expectedText: 'Shared fact text' })
        expect(container.querySelector('[data-wing-recalled-id="m_rec_1"]')).toBeNull()
        expect(
          container
            .querySelector('[data-recall-item-id="m_rec_1"]')
            ?.getAttribute('data-recall-item-forgotten'),
        ).toBe('true')
        expect(
          container.querySelector('[data-apsis-memory-recall="true"]')?.getAttribute('data-recall-count'),
        ).toBe('1')

        // 2. Forget m_rec_2 from Chat Recall Card -> immediately updates Session Panel!
        act(() => {
          container.querySelector('[data-recall-forget-btn="m_rec_2"]')?.click()
        })
        await act(async () => {
          container.querySelector('[data-recall-forget-confirm="m_rec_2"]')?.click()
          await Promise.resolve()
        })
        expect(container.querySelector('[data-wing-recalled-id="m_rec_2"]')).toBeNull()
        expect(
          container.querySelector('[data-apsis-memory-recall="true"]')?.getAttribute('data-recall-count'),
        ).toBe('0')
      })
    } finally {
      clearForgottenMemoryStoreForTest()
    }
  })

  it('M4 Codex regressions: replaces legacy itemIds placeholder scope cleanly (P1-02), isolates cross-agent & versioned forget store (P1-03/P2-02)', () => {
    clearForgottenMemoryStoreForTest()
    try {
      // P1-02: legacy itemIds-only event followed by explicit shared_facts event MUST upgrade category to shared_facts
      const merged = aggregateRecalledMemories([
        {
          kind: 'context',
          data: {
            source: {
              kind: 'apsis:memory-recall',
              form: 'recall',
              itemIds: ['m_shared_1'],
            },
            content: [{ type: 'text', text: '- [m_shared_1 · since:2026-12-12] Shared fact body' }],
          },
        },
        {
          kind: 'context',
          data: {
            source: {
              kind: 'apsis:memory-recall',
              form: 'recall',
              agentId: 'guzhou',
              items: [
                {
                  itemId: 'm_shared_1',
                  sinceDate: '2026-12-12',
                  sourceKind: 'session',
                  category: 'shared_facts',
                },
              ],
            },
            content: [{ type: 'text', text: '- [m_shared_1 · since:2026-12-12] Shared fact body' }],
          },
        },
      ])
      expect(merged).toHaveLength(1)
      expect(merged[0]?.category).toBe('shared_facts')
      expect(merged[0]?.categoryExplicit).toBe(true)
      expect(merged[0]?.recallCount).toBe(2)

      // P1-03: forgetting private item for Agent A must NEVER hide Agent B's identical itemId + text
      recordForgottenMemory({
        agentId: 'agent_a',
        scope: 'agent',
        category: 'facts_and_prefs',
        itemId: 'm_same_1',
        text: 'Same imported text',
        status: 'forgotten',
      })
      expect(
        lookupForgottenMemory({
          agentId: 'agent_a',
          scope: 'agent',
          itemId: 'm_same_1',
          text: 'Same imported text',
        }),
      ).toBe('forgotten')
      expect(
        lookupForgottenMemory({
          agentId: 'agent_b',
          scope: 'agent',
          itemId: 'm_same_1',
          text: 'Same imported text',
        }),
      ).toBeUndefined()

      // P2-02: forgetting version A after version B must preserve BOTH distinct text versions
      recordForgottenMemory({
        agentId: 'agent_a',
        scope: 'agent',
        itemId: 'm_ver_1',
        text: 'Version B text',
        status: 'forgotten',
      })
      recordForgottenMemory({
        agentId: 'agent_a',
        scope: 'agent',
        itemId: 'm_ver_1',
        text: 'Version A text',
        status: 'not_found',
      })
      expect(
        lookupForgottenMemory({
          agentId: 'agent_a',
          scope: 'agent',
          itemId: 'm_ver_1',
          text: 'Version B text',
        }),
      ).toBe('forgotten')
      expect(
        lookupForgottenMemory({
          agentId: 'agent_a',
          scope: 'agent',
          itemId: 'm_ver_1',
          text: 'Version A text',
        }),
      ).toBe('not_found')
    } finally {
      clearForgottenMemoryStoreForTest()
    }
  })

  it('M5: renders Manage memory in the section body and compact single-line meta with short confirm labels', () => {
    const tZh = createShellTranslator('zh')
    const data: WingConversationData = {
      ...EMPTY_WING_CONVERSATION_DATA,
      memory: {
        recalled: [
          {
            itemId: 'm_wing_1',
            agentId: 'guzhou',
            text: '偏好直白简洁的界面文案，讨厌冗余修饰。',
            category: 'facts_and_prefs',
            sourceKind: 'session',
            sinceDate: '2026-12-14',
            recallCount: 1,
            categoryExplicit: true,
            hasPreviewText: true,
          },
        ],
        saved: [],
      },
    }

    const html = renderToStaticMarkup(
      createElement(SessionMemory, {
        data: data.memory,
        t: tZh,
        onForgetMemory: async () => ({ found: true }),
        onOpenPartnerMemory: () => {},
      }),
    )

    expect(html).toContain('data-wing-action="manage-memory"')
    expect(html).toContain(`>${tZh('wing.section.memoryManage')}<`)
    expect(html).toContain('title="历史会话 · 事实与偏好 · 2026-12-14"')
  })

  it('UX-4C: filters transient temp deliverables, collapses anonymous tool screenshots, surfaces subagentCatalog/agentTeam & opening memory', async () => {
    // 1. Transient temp paths are excluded from auto-extracted deliverables
    expect(isTransientTempFilePath('C:\\Users\\PC\\AppData\\Local\\Temp\\shot-1.png')).toBe(true)
    expect(isTransientTempFilePath('/tmp/playwright-debug.html')).toBe(true)
    expect(isTransientTempFilePath('src/index.html')).toBe(false)

    const delivFiles = extractChangedFilesFromDeliverables({
      events: [
        {
          type: 'deliverables/presented',
          seq: 10,
          data: {
            turn: 1,
            files: [
              { path: 'C:\\Users\\PC\\AppData\\Local\\Temp\\verify-42.png' },
              { path: 'src/index.html' },
            ],
          },
        },
      ],
    })
    expect(delivFiles.map(f => f.path)).toEqual(['src/index.html'])

    // 2. Build session file addresses cleanly for relative & absolute paths (session scope for DSH documentpreview)
    expect(buildSessionFileAddress('s_1', 'docs/my report.md')).toBe(
      'dsh-resource://file/session/s_1/docs/my%20report.md',
    )
    expect(buildSessionFileAddress('s_1', 'D:\\workspace\\demo\\index.html')).toBe(
      'dsh-resource://file/session/s_1/D:/workspace/demo/index.html',
    )

    // 3. Anonymous tool-result screenshots collapse while user uploads & named images stay
    const mediaResult = aggregateContextMediaWithMeta([
      {
        type: 'user/message',
        seq: 1,
        data: {
          content: [{ type: 'image', filename: 'design-ref.png', url: 'data:image/png;base64,AA' }],
        },
      },
      {
        type: 'tool/result',
        seq: 2,
        data: {
          content: [
            { type: 'image', mediaType: 'image/png' },
            { type: 'image', mediaType: 'image/png' },
            { type: 'image', mediaType: 'image/png' },
          ],
        },
      },
    ])
    expect(mediaResult.items.map(i => i.name)).toEqual(['design-ref.png'])
    expect(mediaResult.collapsedToolScreenshotCount).toBe(3)

    // 4. subagentCatalog resolves descriptive titles & agentTeam tasks appear alongside
    const subItems = aggregateSubagentsAndTasks({
      sessionId: 's_ux4c',
      subagentCatalog: [
        {
          id: 's_child_1',
          name: 'UX Reviewer',
          mode: 'background',
        },
      ],
      sessions: [
        {
          id: 's_child_1',
          parentId: 's_ux4c',
          origin: 'subagent',
          running: false,
        },
      ],
      teamTasks: [
        {
          id: 'task_1',
          subject: 'Verify rightbar contrast',
          status: 'in_progress',
          ownerName: 'Liora',
        },
      ],
    })
    expect(subItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'subagent',
          sessionId: 's_child_1',
          title: 'UX Reviewer',
          mode: 'background',
          status: 'done',
        }),
        expect.objectContaining({
          kind: 'team_task',
          id: 'team_task:task_1',
          subject: 'Verify rightbar contrast',
          ownerName: 'Liora',
          status: 'in_progress',
        }),
      ]),
    )

    // 5. Opening static memory disclosure, artifacts list, and clean file rows without `+0`
    const openArtifactSpy = vi.fn()
    await withReactDom(async ({ container, root }) => {
      act(() => {
        root.render(createElement('div', null,
          createElement(SessionMemory, {
            data: {
              recalled: [], saved: [],
              opening: {
                sessionId: 's_ux4c', agentId: 'default', status: 'committed', mode: 'write',
                coreMarkdown: '- 喜欢清爽克制的玻璃质感。', coreLineCount: 1, sharePublicFacts: true,
                sharedFacts: ['Apsis runs on DSH rc.3'], soloAwaySummary: null,
                handoffEntries: ['[2026-12-19] 正在推进 UX-4C。'],
              },
            },
            t: tZh,
          }),
          createElement(ArtifactRows, {
            t: tZh, items: [{ id: 'art_1', kind: 'mermaid', title: 'Preview Card', lang: 'mermaid' }],
            onOpen: openArtifactSpy,
          }),
          createElement(FileRows, {
            t: tZh, items: [{ path: 'src/index.html', basename: 'index.html', directory: 'src', status: 'modified', added: 0, deleted: 0 }],
          }),
        ))
      })

      // Opening static memory starts collapsed -> click expands body (with clean sanitized Markdown & no raw HTML comments)
      const openingToggle = container.querySelector('[data-wing-opening-toggle="true"]') as HTMLButtonElement | null
      expect(openingToggle).not.toBeNull()
      expect(openingToggle?.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        openingToggle?.click()
      })
      expect(openingToggle?.getAttribute('aria-expanded')).toBe('true')
      expect(container.textContent).toContain('喜欢清爽克制的玻璃质感。')

      // Artifact row lives in its own `artifacts` section with full non-truncated badge (`MERMAID`, not `MERMAI`)
      const artifactsPanel = container.querySelector('[data-wing-artifact-id="art_1"]')
      expect(artifactsPanel?.textContent).toContain('MERMAID')
      expect(artifactsPanel?.textContent).not.toContain('MERMAI ')
      const artBtn = container
        .querySelector('[data-wing-artifact-id="art_1"]')
        ?.querySelector('button') as HTMLButtonElement | null
      act(() => {
        artBtn?.click()
      })
      expect(openArtifactSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'art_1' }))

      // Helper assertions: sanitizeOpeningCoreMarkdown, parseOpeningHandoffEntry, formatWingArtifactBadge & media dedupe
      expect(sanitizeOpeningCoreMarkdown('<!-- derived_from: s_1 -->\n## 偏好\n- 极简\n\n\n- 透明')).toBe(
        '## 偏好\n- 极简\n\n- 透明',
      )
      expect(
        parseOpeningHandoffEntry('[2026-12-19 18:04 · 右栏排查] User: 检查右栏 | Latest outcome: 已修复菜单透明度'),
      ).toEqual({
        timestamp: '2026-12-19 18:04',
        title: '右栏排查',
        summary: '检查右栏\n已修复菜单透明度',
      })
      expect(formatWingArtifactBadge('mermaid')).toBe('MERMAID')
      expect(formatWingArtifactBadge('markdown')).toBe('MD')
      expect(formatWingArtifactBadge('react')).toBe('REACT')
      const dedupedMedia = aggregateContextMediaWithMeta([
        {
          type: 'user/message',
          seq: 1,
          data: {
            attachments: [{ type: 'image', filename: 'dup.png', sizeBytes: 1024, url: 'data:image/png;base64,AA' }],
            content: [{ type: 'image', filename: 'dup.png', sizeBytes: 1024 }],
          },
        },
      ])
      expect(dedupedMedia.items).toHaveLength(1)
      expect(dedupedMedia.items[0]?.thumbnailUrl).toBe('data:image/png;base64,AA')

      const filesPanel = container.querySelector('[data-wing-file-path="src/index.html"]')
      expect(filesPanel?.textContent).toContain('index.html')
      expect(filesPanel?.textContent).not.toContain('+0')
    })
  })
})
