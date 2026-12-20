import { act, createElement, useSyncExternalStore } from 'react'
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
import { createApsisLayoutStore, type HostObservable } from '../src/client/shell/layout-store.js'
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
  APSIS_CONTEXT_TAB_ID,
  APSIS_CONTEXT_TAB_KIND,
  ApsisConversationWing,
  buildChangesSummaryUrl,
  buildSessionFileAddress,
  buildVisibleWingSections,
  buildWingConversationData,
  computeMemoryRefreshKey,
  createRightWingController,
  DEFAULT_WING_EXPANDED_SECTIONS,
  DSH_SIDEBAR_GUIDE_KIND,
  DSH_SIDEBAR_RIGHT_STORAGE_PREFIX,
  EMPTY_WING_CONVERSATION_DATA,
  extractChangedFilesFromDeliverables,
  extractWorkspaceChangesAnnouncements,
  formatByteSize,
  formatWingArtifactBadge,
  getSessionWingExpandedSections,
  hasPersistedSidebarRightLayout,
  isTransientTempFilePath,
  normalizeChangedFiles,
  normalizeSavedMemoryItems,
  parseHostChangesSummary,
  parseOpeningHandoffEntry,
  registerRightWing,
  resetSessionWingExpansionForTest,
  resolveHandoffAnchor,
  resolveWingCardMode,
  sanitizeOpeningCoreMarkdown,
  saveSessionWingExpandedSections,
  selectHostSession,
  shouldAutoOpenApsisContext,
  splitFilePath,
  toggleWingSectionExpanded,
  type ApsisContextTabSlotRuntimeProps,
  type RightWingContextLike,
  type SidebarRightOpenTabEntryLike,
  type SidebarRightTabDefinitionLike,
  type SidebarRightTabRecordLike,
  type WingCardMode,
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
      agents: { a1: { agentId: 'a1', revision: 10 } as ApsisMemorySnapshotLike['agents'][string] },
    }
    const snap2: ApsisMemorySnapshotLike = {
      revision: 3,
      defaultAgentId: 'a1',
      agents: { a1: { agentId: 'a1', revision: 11 } as ApsisMemorySnapshotLike['agents'][string] },
    }
    const snap3: ApsisMemorySnapshotLike = {
      revision: 4,
      defaultAgentId: 'a1',
      agents: { a1: { agentId: 'a1', revision: 11 } as ApsisMemorySnapshotLike['agents'][string] },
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

// ---------------------------------------------------------------------------
// 2. ApsisConversationWing Component: Empty, Accordion, Forget, ARIA, /btw
// ---------------------------------------------------------------------------

describe('ApsisConversationWing: rendering, interactions, forget flow & /btw mount', () => {
  it('renders quiet single-line empty state with zero empty drawers when all 5 sections are empty (zh & en)', () => {
    const zhHtml = renderToStaticMarkup(
      createElement(ApsisConversationWing, {
        data: EMPTY_WING_CONVERSATION_DATA,
        t: tZh,
      }),
    )
    expect(zhHtml).toContain('这段对话')
    expect(zhHtml).toContain('data-apsis-wing-empty="true"')
    expect(zhHtml).toContain('开始对话后，这里会按需呈现记忆、变更文件与后台任务')
    expect(zhHtml).not.toContain('data-wing-section=')

    const enHtml = renderToStaticMarkup(
      createElement(ApsisConversationWing, {
        data: EMPTY_WING_CONVERSATION_DATA,
        t: tEn,
      }),
    )
    expect(enHtml).toContain('This conversation')
    expect(enHtml).toContain(
      'Recalled memory, changed files, and background tasks will appear here automatically',
    )
    expect(enHtml).not.toContain('data-wing-section=')
  })

  it('renders only populated sections, expands memory by default, collapses others, and supports /btw slot', () => {
    const data = buildWingConversationData({
      sessionId: 's_demo',
      events: [
        {
          kind: 'context',
          data: {
            source: {
              kind: 'apsis:memory-recall',
              form: 'recall',
              items: [
                {
                  itemId: 'rec_1',
                  sinceDate: '2026-11-30',
                  sourceKind: 'session',
                  category: 'facts_and_prefs',
                },
              ],
            },
            content: [{ type: 'text', text: '- [rec_1] Crystal glass uses 1px edge hairline' }],
          },
        },
      ],
      savedMemories: [
        {
          itemId: 'sav_1',
          text: 'Keep zero empty accordion drawers in right wing',
          category: 'facts_and_prefs',
          src: ['s_demo'],
          sinceDate: '2026-12-01',
          source: 'remember',
        },
      ],
      changedFiles: [
        { path: 'packages/ui-shell/src/client/wing/wing-model.ts', added: 120, deleted: 4 },
      ],
    })

    const htmlCollapsed = renderToStaticMarkup(
      createElement(ApsisConversationWing, {
        data,
        sessionId: 's_demo',
        presentationMode: 'floating-card',
        onOpenTools: () => {},
        onTogglePresentationMode: () => {},
        onClose: () => {},
        onForgetMemory: () => {},
        sideQuestionSlot: createElement('div', { 'data-btw-probe': 'ready' }, '/btw slot'),
        t: tZh,
      }),
    )

    expect(htmlCollapsed).toContain('data-wing-section="memory"')
    expect(htmlCollapsed).toContain('data-wing-section="files"')
    expect(htmlCollapsed).not.toContain('data-wing-section="subagents"')
    expect(htmlCollapsed).not.toContain('data-wing-section="media"')
    expect(htmlCollapsed).not.toContain('data-wing-section="skills"')

    // All sections start collapsed by default (UX-4 R2)
    expect(htmlCollapsed).not.toContain('data-wing-panel="memory"')
    expect(htmlCollapsed).not.toContain('data-wing-panel="files"')

    // Expanding memory reveals recalled + saved cards cleanly
    const html = renderToStaticMarkup(
      createElement(ApsisConversationWing, {
        data,
        sessionId: 's_demo',
        expandedSections: { memory: true },
        onToggleSection: () => {},
        onForgetMemory: () => {},
        sideQuestionSlot: createElement('div', { 'data-btw-probe': 'ready' }, '/btw slot'),
        t: tZh,
      }),
    )
    expect(html).toContain('data-wing-panel="memory"')
    expect(html).not.toContain('data-wing-panel="files"')
    expect(html).toContain('用到的记忆')
    expect(html).toContain('刚记下的')
    expect(html).toContain('即时记下')
    expect(html).toContain('遗忘')

    // Phase 5 `/btw` extension slot mounted cleanly
    expect(html).toContain('data-apsis-wing-btw-slot="true"')
    expect(html).toContain('data-btw-probe="ready"')
  })

  it('handles interactive accordion toggling, session persistence, forget pending/error recovery, and callbacks', async () => {
    const longText =
      'A'.repeat(120) + ' long memory entry that should clamp and expand on user click'
    const fullData = buildWingConversationData({
      sessionId: 's_interactive',
      savedMemories: [
        {
          itemId: 'sav_err',
          text: longText,
          category: 'observations',
          src: ['s_interactive'],
          sinceDate: '2026-12-01',
          source: 'quick_note',
        },
      ],
      changedFiles: [
        { path: 'packages/ui-shell/src/client/wing/index.ts', added: 18, deleted: 2, status: 'modified' },
      ],
      sessions: [
        { id: 's_sub_1', parentId: 's_interactive', origin: 'subagent', title: 'Inspect tokens', running: true },
      ],
      agentsSnapshot: {
        sessions: {
          interactive: {
            sessionId: 'interactive',
            agentId: 'a1',
            presetId: 'apsis-task',
            modeKind: 'task',
            locked: true,
            handoffFromSessionId: 's_origin_chat',
            handoffSummary: 'Continue implementation from chat',
          },
        },
      },
    })

    let rejectForget: ((err: Error) => void) | null = null
    const forgetSpy = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectForget = reject
        }),
    )
    const openDiffSpy = vi.fn()
    const openSubagentSpy = vi.fn()
    const jumpHandoffSpy = vi.fn()
    const openToolsSpy = vi.fn()
    const toggleModeSpy = vi.fn()
    const closeSpy = vi.fn()

    await withReactDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisConversationWing, {
            data: fullData,
            sessionId: 's_interactive',
            showStandaloneHeader: true,
            onForgetMemory: forgetSpy,
            onOpenFileDiff: openDiffSpy,
            onOpenSubagent: openSubagentSpy,
            onJumpToHandoffSource: jumpHandoffSpy,
            onOpenTools: openToolsSpy,
            onTogglePresentationMode: toggleModeSpy,
            onClose: closeSpy,
            t: tZh,
          }),
        )
      })

      // 1. Header buttons work
      act(() => {
        container.querySelector('[data-wing-action="open-tools"]')?.click()
        container.querySelector('[data-wing-action="toggle-mode"]')?.click()
        container.querySelector('[data-wing-action="close"]')?.click()
      })
      expect(openToolsSpy).toHaveBeenCalledTimes(1)
      expect(toggleModeSpy).toHaveBeenCalledTimes(1)
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // 2. Expand memory accordion (collapsed by default) then expand long memory text on click
      act(() => {
        container.querySelector('[data-wing-section="memory"]')?.querySelector('button')?.click()
      })
      const expandTextBtn = container.querySelector('[data-wing-memory-expand="true"]')
      expect(expandTextBtn?.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        expandTextBtn?.click()
      })
      expect(expandTextBtn?.getAttribute('aria-expanded')).toBe('true')

      // 3. Forget inline 2-click confirm -> pending state -> error recovery keeps item intact and surfaces alert
      const forgetBtn = container.querySelector('[data-wing-forget-btn="sav_err"]')
      expect(forgetBtn).not.toBeNull()
      act(() => {
        forgetBtn?.click()
      })
      expect(forgetSpy).not.toHaveBeenCalled()
      const confirmBtn = container.querySelector('[data-wing-forget-confirm="sav_err"]')
      expect(confirmBtn).not.toBeNull()
      act(() => {
        confirmBtn?.click()
      })
      expect(forgetSpy).toHaveBeenCalledTimes(1)
      expect(forgetSpy.mock.calls[0]?.[0]).toBe('sav_err')
      const busyForgetBtn = container.querySelector('[data-wing-forget-btn="sav_err"]')
      expect(busyForgetBtn?.disabled).toBe(true)
      expect(busyForgetBtn?.getAttribute('aria-busy')).toBe('true')
      expect(busyForgetBtn?.textContent).toBe('正在遗忘…')

      await act(async () => {
        rejectForget?.(new Error('network down'))
        await Promise.resolve()
      })
      const recoveredBtn = container.querySelector('[data-wing-forget-btn="sav_err"]')
      expect(recoveredBtn?.disabled).toBe(false)
      expect(container.querySelector('[data-wing-forget-error="sav_err"]')?.textContent).toBe(
        '遗忘失败，请重试',
      )

      // 4. Expand collapsed files, subagents, skills sections and verify ARIA + row clicks
      const filesSection = container.querySelector('[data-wing-section="files"]')
      const filesHeader = filesSection?.querySelector('button')
      expect(filesHeader?.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        filesHeader?.click()
      })
      expect(filesHeader?.getAttribute('aria-expanded')).toBe('true')
      const filesPanel = container.querySelector('[data-wing-panel="files"]')
      expect(filesPanel?.getAttribute('role')).toBe('region')
      expect(filesHeader?.getAttribute('aria-controls')).toBe(filesPanel?.id)

      const fileRowBtn = filesPanel?.querySelector('button')
      act(() => {
        fileRowBtn?.click()
      })
      expect(openDiffSpy).toHaveBeenCalledTimes(1)
      expect(openDiffSpy.mock.calls[0]?.[0]?.basename).toBe('index.ts')

      const subagentsHeader = container
        .querySelector('[data-wing-section="subagents"]')
        ?.querySelector('button')
      act(() => {
        subagentsHeader?.click()
      })
      const subBtn = container.querySelector('[data-wing-panel="subagents"]')?.querySelector('button')
      act(() => {
        subBtn?.click()
      })
      expect(openSubagentSpy).toHaveBeenCalledWith('s_sub_1', 'unknown')

      const skillsHeader = container
        .querySelector('[data-wing-section="skills"]')
        ?.querySelector('button')
      act(() => {
        skillsHeader?.click()
      })
      act(() => {
        container.querySelector('[data-wing-handoff-jump="true"]')?.click()
      })
      expect(jumpHandoffSpy).toHaveBeenCalledWith('s_origin_chat')

      // 5. Remembered expansion persists across remount within same sessionId
      act(() => {
        root.render(createElement('div'))
      })
      act(() => {
        root.render(
          createElement(ApsisConversationWing, {
            data: fullData,
            sessionId: 's_interactive',
            t: tZh,
          }),
        )
      })
      expect(
        container.querySelector('[data-wing-section="files"]')?.getAttribute('data-expanded'),
      ).toBe('true')
    })
  })
})

// ---------------------------------------------------------------------------
// 3. DSH `ui-sidebar-right` Two-Stage Adapter (`register-right-wing.ts`)
// ---------------------------------------------------------------------------

describe('register-right-wing: two-stage registration, >=1600 auto-open, card mode & dispose', () => {
  it('validates pure auto-open & card-mode helpers', () => {
    const storage = createMemoryStorage({
      [`${DSH_SIDEBAR_RIGHT_STORAGE_PREFIX}s_persisted`]: '{"bySession":{}}',
    })

    expect(hasPersistedSidebarRightLayout('s_persisted', storage)).toBe(true)
    expect(hasPersistedSidebarRightLayout('s_fresh', storage)).toBe(false)

    // >=1600 unpersisted -> auto-open; <1600 -> stay collapsed; persisted -> skip
    expect(
      shouldAutoOpenApsisContext({ sessionId: 's_fresh', viewportWidth: 1600, storage }),
    ).toBe(true)
    expect(
      shouldAutoOpenApsisContext({ sessionId: 's_fresh', viewportWidth: 1599, storage }),
    ).toBe(false)
    expect(
      shouldAutoOpenApsisContext({ sessionId: 's_persisted', viewportWidth: 2560, storage }),
    ).toBe(false)

    // Card mode resolution: UX-4 unifies rightbar to full-height docked-wing by default (manual floating-card opt-in still honored)
    expect(
      resolveWingCardMode({ activeTabKind: APSIS_CONTEXT_TAB_KIND, hasManualWidth: false }),
    ).toBe('docked-wing')
    expect(
      resolveWingCardMode({ activeTabKind: APSIS_CONTEXT_TAB_KIND, hasManualWidth: true }),
    ).toBe('docked-wing')
    expect(resolveWingCardMode({ activeTabKind: 'terminal', hasManualWidth: false })).toBe(
      'docked-wing',
    )
    expect(resolveWingCardMode({ activeTabKind: 'files', hasManualWidth: false })).toBe(
      'docked-wing',
    )
    expect(resolveWingCardMode({ activeTabKind: 'browser', hasManualWidth: false })).toBe(
      'docked-wing',
    )
    expect(resolveWingCardMode({ activeTabKind: 'changes-review', hasManualWidth: false })).toBe(
      'docked-wing',
    )
    expect(
      resolveWingCardMode({
        activeTabKind: APSIS_CONTEXT_TAB_KIND,
        hasManualWidth: true,
        manualModeOverride: 'floating-card',
      }),
    ).toBe('floating-card')
    expect(
      resolveWingCardMode({
        activeTabKind: APSIS_CONTEXT_TAB_KIND,
        hasManualWidth: false,
        isFloatingOverlay: true,
      }),
    ).toBe('docked-wing')
  })

  it('registers tab definition & keyed slot strictly under definition.id, handles >=1600 vs <1600 auto-open, card mode switches & idempotent dispose', () => {
    const registeredDefs: SidebarRightTabDefinitionLike[] = []
    const unregisteredDefs: string[] = []
    const registeredSlots: Array<{
      readonly name: string
      readonly key?: string
      readonly priority?: number
      readonly select?: (owner: unknown) => unknown
      readonly locale?: string
      readonly component: (props: ApsisContextTabSlotRuntimeProps) => unknown
    }> = []
    const unregisteredSlots: string[] = []

    const mountedStore = createMutableStore<string | undefined>(undefined)
    const openTabsStore = createMutableStore<readonly SidebarRightOpenTabEntryLike[]>([])
    let activeTab: SidebarRightTabRecordLike | undefined
    const openedKinds: string[] = []

    const activeTabStore = createMutableStore<SidebarRightTabRecordLike | undefined>(undefined)
    const storage = createMemoryStorage({
      [`${DSH_SIDEBAR_RIGHT_STORAGE_PREFIX}s_saved`]: '{"bySession":{}}',
    })
    let viewportWidth = 1920
    const modeHistory: WingCardMode[] = []
    const layoutStore = createApsisLayoutStore({ initialWidth: 1920, storage: createMemoryStorage() })

    const ctx: RightWingContextLike = {
      sidebarRightTabs: {
        register(def) {
          registeredDefs.push(def)
          return () => {
            unregisteredDefs.push(def.id)
          }
        },
      },
      sidebarRight: {
        mounted: mountedStore,
        openTabs: openTabsStore,
        openTab(kind) {
          openedKinds.push(kind)
          activeTab = { id: `tab_${openedKinds.length}`, kind }
          activeTabStore.set(activeTab)
          const sid = mountedStore.getSnapshot()
          if (sid) {
            openTabsStore.set([
              ...openTabsStore.getSnapshot(),
              { sessionId: sid, tabId: activeTab.id, kind },
            ])
          }
        },
        active: () => activeTab,
        isExpanded: () => true,
        toggleExpanded: () => {},
      },
      slots: {
        inject(_name, callback) {
          return callback()
        },
        register(options, component) {
          registeredSlots.push({
            name: options.name,
            key: options.key,
            priority: options.priority,
            select: options.select,
            locale: options.locale,
            component: component as unknown as (props: ApsisContextTabSlotRuntimeProps) => unknown,
          })
          return () => {
            unregisteredSlots.push(`${options.name}:${options.key ?? ''}`)
          }
        },
      },
    }

    const controller = createRightWingController(ctx, {
      resolveT: () => tZh,
      getViewportWidth: () => viewportWidth,
      storage,
      layoutStore,
      activeTabObservable: activeTabStore,
      onCardModeChange: mode => modeHistory.push(mode),
    })

    // Stage 1 verification
    expect(registeredDefs).toHaveLength(1)
    expect(registeredDefs[0]?.id).toBe(APSIS_CONTEXT_TAB_ID)
    expect(registeredDefs[0]?.kind).toBe(APSIS_CONTEXT_TAB_KIND)
    expect(registeredDefs[0]?.title('sidebar://apsis-context')).toBe('这段对话')
    expect(registeredDefs[0]?.guide?.[0]?.title()).toBe('这段对话')

    // Stage 2 verification: keyed tab body + title slots (`definition.id`) + custom crystal-glass guide chain slot
    expect(registeredSlots).toHaveLength(3)
    expect(registeredSlots[0]?.name).toBe('sidebar.right.pane.tab')
    expect(registeredSlots[0]?.key).toBe('apsis-context-tab')
    expect(registeredSlots[0]?.key).not.toBe('apsis-context')
    expect(registeredSlots[1]?.name).toBe('sidebar.right.pane.tab.title')
    expect(registeredSlots[1]?.key).toBe('apsis-context-tab')
    expect(registeredSlots[2]?.name).toBe('sidebar.right.tab.guide')
    expect(typeof registeredSlots[2]?.select).toBe('function')
    expect(registeredSlots[2]?.select?.({})).toBe(true)
    expect((registeredSlots[2]?.priority ?? 0) < 0).toBe(true)

    // Unpersisted session at >=1600 -> auto-opens `apsis-context` in unified full-height `'docked-wing'`
    mountedStore.set('s_new_wide')
    expect(openedKinds).toEqual(['apsis-context'])
    expect(controller.getCardMode()).toBe('docked-wing')
    expect(modeHistory.at(-1)).toBe('docked-wing')

    // Already persisted session -> does NOT auto-open
    mountedStore.set('s_saved')
    expect(openedKinds).toEqual(['apsis-context'])

    // Narrow viewport (<1600) on unpersisted session -> stays collapsed, does NOT auto-open
    viewportWidth = 1360
    mountedStore.set('s_new_narrow')
    expect(openedKinds).toEqual(['apsis-context'])

    // Switching active tab to heavy engineering tools -> `'docked-wing'`
    activeTab = { id: 'tab_term', kind: 'terminal' }
    activeTabStore.set(activeTab)
    expect(controller.getCardMode()).toBe('docked-wing')
    expect(modeHistory.at(-1)).toBe('docked-wing')

    // Switching back to `apsis-context` stays unified `'docked-wing'` (no height bungee-jumping)
    activeTab = { id: 'tab_1', kind: 'apsis-context' }
    activeTabStore.set(activeTab)
    expect(controller.getCardMode()).toBe('docked-wing')
    expect(modeHistory.at(-1)).toBe('docked-wing')

    // Manual drag-widening in layoutStore -> `'docked-wing'`
    layoutStore.setRightbarWidth(460)
    expect(controller.getCardMode()).toBe('docked-wing')
    expect(modeHistory.at(-1)).toBe('docked-wing')

    // Idempotent dispose tears down every registration & listener with zero residue
    const historyLenBeforeDispose = modeHistory.length
    controller.dispose()
    controller.dispose()

    expect(unregisteredDefs).toEqual(['apsis-context-tab'])
    expect(unregisteredSlots).toEqual([
      'sidebar.right.tab.guide:',
      'sidebar.right.pane.tab.title:apsis-context-tab',
      'sidebar.right.pane.tab:apsis-context-tab',
    ])
    expect(mountedStore.listenerCount()).toBe(0)
    expect(openTabsStore.listenerCount()).toBe(0)
    expect(activeTabStore.listenerCount()).toBe(0)

    // Post-dispose events fire zero callbacks
    viewportWidth = 2560
    mountedStore.set('s_after_dispose')
    expect(openedKinds).toEqual(['apsis-context'])
    expect(modeHistory).toHaveLength(historyLenBeforeDispose)
  })

  it('wires connected ApsisContextTabSlot end-to-end: revision refresh, forgetItem, + guide tools, diff resource & Rules-of-Hooks stability', async () => {
    const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'alpha',
      agents: {
        alpha: {
          agentId: 'alpha',
          revision: 1,
          dreaming: { state: 'idle' },
        } as ApsisMemorySnapshotLike['agents'][string],
      },
    })
    const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
      revision: 1,
      activeAgentId: 'alpha',
      profiles: [
        {
          agentId: 'alpha',
          displayName: 'Alpha',
          skillFilter: { chatAllowedSkills: ['wing-check'] },
        },
      ],
      sessions: {
        live1: {
          sessionId: 'live1',
          agentId: 'alpha',
          presetId: 'apsis-task',
          modeKind: 'task',
          locked: true,
          handoffFromSessionId: 's_prev_chat',
          handoffSummary: 'Handoff summary',
        },
      },
    })
    const coreInfraStore = createMutableStore<ApsisCoreInfraSnapshotLike | null>({
      revision: 1,
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        runningTasks: [],
        queuedTasks: [],
      },
    })

    let listCallCount = 0
    const listSessionItems = vi.fn(async (): Promise<readonly ApsisSessionMemoryItemLike[]> => {
      listCallCount += 1
      return listCallCount === 1
        ? [
            {
              itemId: 'm_initial',
              text: 'Initial saved memory',
              category: 'facts_and_prefs',
              src: ['live1'],
              source: 'remember',
            },
          ]
        : [
            {
              itemId: 'm_initial',
              text: 'Initial saved memory',
              category: 'facts_and_prefs',
              src: ['live1'],
              source: 'remember',
            },
            {
              itemId: 'm_refreshed',
              text: 'Refreshed after revision bump',
              category: 'observations',
              src: ['live1'],
              source: 'dreaming',
            },
          ]
    })
    const forgetItem = vi.fn(async () => ({ found: true, itemId: 'm_initial', agentId: 'alpha' }))

    const memoryClient: ApsisMemoryClientLike = {
      store: memoryStore,
      listSessionItems,
      forgetItem,
    }

    const openTabSpy = vi.fn()
    const openResourceSpy = vi.fn()
    const selectSessionSpy = vi.fn()
    const mountedStore = createMutableStore<string | undefined>('s_live1')

    let registeredSlotComponent: ((props: ApsisContextTabSlotRuntimeProps) => unknown) | null = null

    const ctx: RightWingContextLike = {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: mountedStore,
        openTab: openTabSpy,
        openResource: openResourceSpy,
        isExpanded: () => true,
        toggleExpanded: () => {},
      },
      slots: {
        register(opts, component) {
          if (opts.name === 'sidebar.right.pane.tab') {
            registeredSlotComponent = component as unknown as (
              props: ApsisContextTabSlotRuntimeProps,
            ) => unknown
          }
          return () => {}
        },
      },
      get(name: string) {
        if (name === 'apsisMemoryClient') return memoryClient
        if (name === 'apsisAgentProfileClient') return { store: agentsStore }
        if (name === 'apsisCoreInfraClient') return { store: coreInfraStore }
        if (name === 'sessions') return { select: selectSessionSpy }
        return undefined
      },
    }

    const dispose = registerRightWing(ctx, {
      resolveT: () => tZh,
      getViewportWidth: () => 1360, // keep auto-open quiet during slot test
      getChangedFiles: () => [
        {
          path: 'packages/ui-shell/src/client/wing/register-right-wing.ts',
          added: 12,
          deleted: 1,
          turn: 2,
          seq: 42,
          fileIndex: 0,
        },
      ],
    })

    expect(registeredSlotComponent).not.toBeNull()

    const chatStore = createMutableStore({
      legacy: {
        nodes: [
          {
            kind: 'context',
            source: {
              kind: 'apsis:memory-recall',
              form: 'recall',
              items: [
                {
                  itemId: 'rec_live',
                  sinceDate: '2026-11-29',
                  sourceKind: 'session',
                  category: 'shared_facts',
                },
              ],
            },
            content: [{ type: 'text', text: '- [rec_live] Live recalled fact' }],
          },
        ],
      },
    })
    const useChatReal = makeRealSelectorHook(chatStore)
    const useProjectionReal = makeRealProjectionHook({ skills: ['live-skill'] })
    const tabOpenTabSpy = vi.fn()
    const tabOpenResourceSpy = vi.fn()

    try {
      await withReactDom(async ({ container, root }) => {
        const SlotComponent = registeredSlotComponent as (
          props: ApsisContextTabSlotRuntimeProps,
        ) => ReturnType<typeof createElement>

        await act(async () => {
          root.render(
            createElement(SlotComponent, {
              sessionId: 's_live1',
              useChat: useChatReal,
              useProjection: useProjectionReal,
              useTabInfo: () => ({
                sidebar: { expanded: true, fullscreen: false },
                panel: { id: 'pane1', isFloating: false },
                tab: {
                  id: 'tab1',
                  kind: APSIS_CONTEXT_TAB_KIND,
                  visible: true,
                  actions: {
                    openTab: tabOpenTabSpy,
                    openResource: tabOpenResourceSpy,
                    close: () => {},
                  },
                },
              }),
            }),
          )
          await Promise.resolve()
          await Promise.resolve()
        })

        expect(listSessionItems).toHaveBeenCalledTimes(1)
        // Expand memory section (collapsed by default in UX-4 R2)
        act(() => {
          container.querySelector('[data-wing-section="memory"]')?.querySelector('button')?.click()
        })
        expect(container.textContent).toContain('Live recalled fact')
        expect(container.textContent).toContain('Initial saved memory')

        // Bump `agents[agentId].revision` -> automatically refreshes `listSessionItems`
        await act(async () => {
          memoryStore.set({
            revision: 1,
            defaultAgentId: 'alpha',
            agents: {
              alpha: {
                agentId: 'alpha',
                revision: 2,
                dreaming: { state: 'idle' },
              } as ApsisMemorySnapshotLike['agents'][string],
            },
          })
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(listSessionItems).toHaveBeenCalledTimes(2)
        expect(container.textContent).toContain('Refreshed after revision bump')

        // Click Forget -> inline 2-click confirm -> calls `apsisMemoryClient.forgetItem` and prunes item locally
        act(() => {
          container.querySelector('[data-wing-forget-btn="m_initial"]')?.click()
        })
        await act(async () => {
          container.querySelector('[data-wing-forget-confirm="m_initial"]')?.click()
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(forgetItem).toHaveBeenCalledWith('m_initial', {
          agentId: 'alpha',
          scope: 'agent',
          sessionId: 's_live1',
          expectedText: 'Initial saved memory',
        })
        expect(container.querySelector('[data-wing-saved-id="m_initial"]')).toBeNull()

        // UX-4: inner duplicate wing header & `+` button are omitted inside DSH TabStrip
        expect(container.querySelector('[data-wing-action="open-tools"]')).toBeNull()

        // Expand files section & click row -> opens DSH `changes-review` resource diff
        act(() => {
          container.querySelector('[data-wing-section="files"]')?.querySelector('button')?.click()
        })
        act(() => {
          container.querySelector('[data-wing-panel="files"]')?.querySelector('button')?.click()
        })
        expect(tabOpenResourceSpy).toHaveBeenCalledWith(
          'dsh-resource://changes-review/session/s_live1/42/2',
          { params: { index: 0 } },
        )

        // Expand skills section & click handoff jump -> selects origin session
        act(() => {
          container.querySelector('[data-wing-section="skills"]')?.querySelector('button')?.click()
        })
        act(() => {
          container.querySelector('[data-wing-handoff-jump="true"]')?.click()
        })
        expect(selectSessionSpy).toHaveBeenCalledWith('s_prev_chat')

        // Rules-of-Hooks resilience when optional DSH hooks toggle fn -> undefined -> fn
        await act(async () => {
          root.render(createElement(SlotComponent, { sessionId: 's_live1' }))
          await Promise.resolve()
          await Promise.resolve()
        })
        await act(async () => {
          root.render(
            createElement(SlotComponent, {
              sessionId: 's_live1',
              useChat: useChatReal,
              useProjection: useProjectionReal,
            }),
          )
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(container.querySelector('[data-apsis-conversation-wing="true"]')).not.toBeNull()
      })
    } finally {
      dispose()
    }
  })

  it('renders loading, error+retry, dreaming progress, background tasks & media attachments without empty drawers', async () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(ApsisConversationWing, {
        data: EMPTY_WING_CONVERSATION_DATA,
        memoryLoading: true,
        t: tZh,
      }),
    )
    expect(loadingHtml).toContain('data-wing-memory-loading="true"')
    expect(loadingHtml).toContain('正在加载新记下的记忆…')
    expect(loadingHtml).not.toContain('data-wing-section=')

    const retrySpy = vi.fn()
    const openMediaSpy = vi.fn()
    const richData = buildWingConversationData({
      sessionId: 's_rich',
      changedFiles: [{ path: 'src/app.ts', added: 4, deleted: 1 }],
      coreInfraSnapshot: {
        scheduler: {
          foregroundBusy: false,
          yieldCooldownActive: false,
          runningTasks: [{ id: 'bg_1', kind: 'search:index', label: 'Index docs' }],
          queuedTasks: [{ id: 'bg_2', kind: 'cleanup', label: 'Cache sweep' }],
        },
      },
      memorySnapshot: {
        defaultAgentId: 'alpha',
        agents: {
          alpha: {
            agentId: 'alpha',
            dreaming: { state: 'running', progress: { done: 3, total: 6, phase: 'distill' } },
          },
        },
      },
      extraMedia: [
        {
          id: 'img_1',
          name: 'rain-window.png',
          mediaKind: 'image',
          mimeType: 'image/png',
          sizeBytes: 32_768,
          thumbnailUrl: 'data:image/png;base64,BBBB',
        },
      ],
    })

    await withReactDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisConversationWing, {
            data: richData,
            sessionId: 's_rich',
            memoryError: 'Failed to reach memory endpoint',
            onRetryLoadMemory: retrySpy,
            onOpenMedia: openMediaSpy,
            t: tEn,
          }),
        )
      })

      // Memory load error banner surfaces with retry even when other sections are visible
      const errorBanner = container.querySelector('[data-wing-memory-error="true"]')
      expect(errorBanner?.textContent).toContain('Failed to reach memory endpoint')
      act(() => {
        errorBanner?.querySelector('button')?.click()
      })
      expect(retrySpy).toHaveBeenCalledTimes(1)

      // Expand subagents -> shows dreaming progress (3/6) + running/queued background tasks
      act(() => {
        container.querySelector('[data-wing-section="subagents"]')?.querySelector('button')?.click()
      })
      const subPanel = container.querySelector('[data-wing-panel="subagents"]')
      expect(subPanel?.textContent).toContain('Consolidating memory')
      expect(subPanel?.textContent).toContain('3/6')
      expect(subPanel?.textContent).toContain('Index docs')
      expect(subPanel?.textContent).toContain('Cache sweep')

      // Expand media -> renders thumbnail & byte size and fires `onOpenMedia`
      act(() => {
        container.querySelector('[data-wing-section="media"]')?.querySelector('button')?.click()
      })
      const mediaPanel = container.querySelector('[data-wing-panel="media"]')
      expect(mediaPanel?.textContent).toContain('rain-window.png')
      expect(mediaPanel?.textContent).toContain('32 KB')
      act(() => {
        mediaPanel?.querySelector('button')?.click()
      })
      expect(openMediaSpy).toHaveBeenCalledTimes(1)
      expect(openMediaSpy.mock.calls[0]?.[0]?.id).toBe('img_1')
    })
  })

  it('retries auto-open cleanly when sidebarRight.openTab throws before React mounts the session store', async () => {
    vi.useFakeTimers()
    try {
      const mountedStore = createMutableStore<string | undefined>(undefined)
      let attempts = 0
      const opened: string[] = []

      const ctx: RightWingContextLike = {
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: {
          mounted: mountedStore,
          openTab(kind) {
            attempts += 1
            if (attempts === 1) {
              throw new Error('sidebarRight: no session surface is mounted')
            }
            opened.push(kind)
          },
        },
        slots: { register: () => () => {} },
      }

      const dispose = registerRightWing(ctx, {
        getViewportWidth: () => 2560,
        storage: createMemoryStorage(),
      })

      mountedStore.set('s_async_seat')
      expect(attempts).toBe(1)
      expect(opened).toEqual([])

      await vi.runAllTimersAsync()
      expect(attempts).toBe(2)
      expect(opened).toEqual(['apsis-context'])

      dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('H2: calls listSessionItems strictly once in static state even when resolveT returns a fresh function every render, and avoids re-render loops when memory client is absent', async () => {
    const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'alpha',
      agents: {
        alpha: { agentId: 'alpha', revision: 1 } as ApsisMemorySnapshotLike['agents'][string],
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

    let registeredSlotComponent: ((props: ApsisContextTabSlotRuntimeProps) => unknown) | null = null
    let memoryPluginInstalled = true

    const ctx: RightWingContextLike = {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: createMutableStore<string | undefined>('s_h2'),
        openTab: () => {},
      },
      slots: {
        register(opts, component) {
          if (opts.name === 'sidebar.right.pane.tab') {
            registeredSlotComponent = component as unknown as (
              props: ApsisContextTabSlotRuntimeProps,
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
      getViewportWidth: () => 1360,
    })

    try {
      await withReactDom(async ({ container, root }) => {
        const SlotComponent = registeredSlotComponent as (
          props: ApsisContextTabSlotRuntimeProps,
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
        act(() => {
          container.querySelector('[data-wing-section="memory"]')?.querySelector('button')?.click()
        })
        expect(container.textContent).toContain('Loaded once without loop')

        // Memory plugin absent branch: re-renders stay completely quiet and reuse stable empty array
        memoryPluginInstalled = false
        await act(async () => {
          root.render(createElement(SlotComponent, { sessionId: 's_no_mem' }))
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(listSessionItems).toHaveBeenCalledTimes(1)
        expect(container.querySelector('[data-apsis-wing-empty="true"]')).not.toBeNull()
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
    const fetchChangesSummary = vi.fn(async () => validSummary)
    const tabOpenResource = vi.fn()
    const tabOpenTab = vi.fn()
    let registeredSlotComponent: ((props: ApsisContextTabSlotRuntimeProps) => unknown) | null = null

    const ctx: RightWingContextLike = {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: createMutableStore<string | undefined>('s_deliv'),
        openTab: () => {},
      },
      slots: {
        register(opts, component) {
          if (opts.name === 'sidebar.right.pane.tab') {
            registeredSlotComponent = component as unknown as (
              props: ApsisContextTabSlotRuntimeProps,
            ) => unknown
          }
          return () => {}
        },
      },
      get(name: string) {
        if (name === 'sessions') {
          return {
            binding: (sid: string) => (sid === 's_deliv' ? { eventSource } : undefined),
          }
        }
        return undefined
      },
    }

    const dispose = registerRightWing(ctx, {
      resolveT: () => tZh,
      getViewportWidth: () => 1360,
      fetchChangesSummary,
    })

    try {
      await withReactDom(async ({ container, root }) => {
        const SlotComponent = registeredSlotComponent as (
          props: ApsisContextTabSlotRuntimeProps,
        ) => ReturnType<typeof createElement>

        await act(async () => {
          root.render(
            createElement(SlotComponent, {
              sessionId: 's_deliv',
              useTabInfo: () => ({
                sidebar: { expanded: true, fullscreen: false },
                panel: { id: 'pane1', isFloating: false },
                tab: {
                  id: 'tab1',
                  kind: APSIS_CONTEXT_TAB_KIND,
                  visible: true,
                  actions: { openResource: tabOpenResource, openTab: tabOpenTab },
                },
              }),
            }),
          )
          await Promise.resolve()
          await Promise.resolve()
        })

        // Fetched strictly once for (s_deliv, seq=42)
        expect(fetchChangesSummary).toHaveBeenCalledTimes(1)
        expect(fetchChangesSummary.mock.calls[0]?.[0]).toBe('s_deliv')
        expect(fetchChangesSummary.mock.calls[0]?.[1]).toBe(42)

        const filesSection = container.querySelector('[data-wing-section="files"]')
        expect(filesSection).not.toBeNull()
        expect(filesSection?.querySelector('[data-wing-badge-count]')?.textContent).toBe('3')

        // Expand files section and click first changes-summary file -> opens DSH changes-review diff
        act(() => {
          filesSection?.querySelector('button')?.click()
        })
        const filesPanel = container.querySelector('[data-wing-panel="files"]')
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
      dispose()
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

  it('M11: closes all auto-opened / open apsis-context tabs on dispose() leaving zero orphan tabs while preserving native tool tabs', () => {
    const mountedStore = createMutableStore<string | undefined>(undefined)
    const openTabsStore = createMutableStore<readonly SidebarRightOpenTabEntryLike[]>([])
    const tabsBySession = new Map<string, SidebarRightTabRecordLike[]>()

    const syncInventory = () => {
      const flat: SidebarRightOpenTabEntryLike[] = []
      for (const [sid, list] of tabsBySession.entries()) {
        for (const tab of list) {
          flat.push({ sessionId: sid, tabId: tab.id, kind: tab.kind })
        }
      }
      openTabsStore.set(flat)
    }

    let tabSeq = 0
    const closeSpy = vi.fn((tabId: string) => {
      const sid = mountedStore.getSnapshot()
      if (!sid) return
      const next = (tabsBySession.get(sid) ?? []).filter(t => t.id !== tabId)
      tabsBySession.set(sid, next)
      syncInventory()
    })
    const closeInSpy = vi.fn((sessionId: string, tabId: string) => {
      const next = (tabsBySession.get(sessionId) ?? []).filter(t => t.id !== tabId)
      tabsBySession.set(sessionId, next)
      syncInventory()
    })

    const ctx: RightWingContextLike = {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: mountedStore,
        openTabs: openTabsStore,
        openTab(kind) {
          const sid = mountedStore.getSnapshot()
          if (!sid) return
          const list = tabsBySession.get(sid) ?? []
          list.push({ id: `tab_${++tabSeq}`, kind })
          tabsBySession.set(sid, list)
          syncInventory()
        },
        tabsIn: sid => tabsBySession.get(sid) ?? [],
        active: () => {
          const sid = mountedStore.getSnapshot()
          return sid ? tabsBySession.get(sid)?.at(-1) : undefined
        },
        close: closeSpy,
        closeIn: closeInSpy,
      },
      slots: { register: () => () => {} },
    }

    const dispose = registerRightWing(ctx, {
      getViewportWidth: () => 1600,
      storage: createMemoryStorage(),
    })

    // Auto-opens `apsis-context` at 1600px on unpersisted session 1
    mountedStore.set('s_wide_1')
    expect(tabsBySession.get('s_wide_1')?.map(t => t.kind)).toEqual(['apsis-context'])

    // User also opens a native `terminal` tab alongside `apsis-context`
    tabsBySession.get('s_wide_1')!.push({ id: 'tab_term_native', kind: 'terminal' })
    syncInventory()

    // Switch to unpersisted session 2 -> auto-opens `apsis-context` there too
    mountedStore.set('s_wide_2')
    expect(tabsBySession.get('s_wide_2')?.map(t => t.kind)).toEqual(['apsis-context'])

    // Hot-disable -> closes every `apsis-context` tab across sessions; zero `apsis-context` tabs remain!
    dispose()

    const remainingContextTabs = openTabsStore
      .getSnapshot()
      .filter(entry => entry.kind === APSIS_CONTEXT_TAB_KIND)
    expect(remainingContextTabs).toHaveLength(0)
    expect(tabsBySession.get('s_wide_2')).toEqual([])
    // Native terminal tab in s_wide_1 is preserved untouched
    expect(tabsBySession.get('s_wide_1')?.map(t => t.kind)).toEqual(['terminal'])
    expect(closeInSpy).toHaveBeenCalledTimes(2)

    // Also verify hosts exposing only `close(tabId)` + `tabsIn` (without `closeIn`) close cleanly
    const mountedCloseOnly = createMutableStore<string | undefined>(undefined)
    let closeOnlyTabs: SidebarRightTabRecordLike[] = []
    const closeOnlySpy = vi.fn((tabId: string) => {
      closeOnlyTabs = closeOnlyTabs.filter(t => t.id !== tabId)
    })
    const disposeCloseOnly = registerRightWing(
      {
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: {
          mounted: mountedCloseOnly,
          openTab(kind) {
            closeOnlyTabs.push({ id: 'tab_only_1', kind })
          },
          tabsIn: () => closeOnlyTabs,
          close: closeOnlySpy,
        },
        slots: { register: () => () => {} },
      },
      { getViewportWidth: () => 1600, storage: createMemoryStorage() },
    )
    mountedCloseOnly.set('s_close_only')
    expect(closeOnlyTabs).toHaveLength(1)
    disposeCloseOnly()
    expect(closeOnlySpy).toHaveBeenCalledWith('tab_only_1')
    expect(closeOnlyTabs).toHaveLength(0)
  })

  it('W-12 & W-13a: omits duplicate close button inside DSH slot and gates presentation-mode toggle strictly to wide docked mode', async () => {
    const mountedStore = createMutableStore<string | undefined>('s_w12')
    const layoutStore = createApsisLayoutStore({ initialWidth: 1920, storage: createMemoryStorage() })
    layoutStore.openRightbar(true, false)

    let registeredSlotComponent: ((props: ApsisContextTabSlotRuntimeProps) => unknown) | null = null
    const ctx: RightWingContextLike = {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: mountedStore,
        openTab: () => {},
        active: () => ({ id: 'tab_ctx', kind: APSIS_CONTEXT_TAB_KIND }),
        isExpanded: () => true,
        toggleExpanded: () => {},
      },
      slots: {
        register(opts, component) {
          if (opts.name === 'sidebar.right.pane.tab') {
            registeredSlotComponent = component as unknown as (
              props: ApsisContextTabSlotRuntimeProps,
            ) => unknown
          }
          return () => {}
        },
      },
    }

    const controller = createRightWingController(ctx, {
      resolveT: () => tZh,
      layoutStore,
      getViewportWidth: () => layoutStore.getState().appWidth,
      storage: createMemoryStorage(),
    })

    try {
      await withReactDom(async ({ container, root }) => {
        const SlotComponent = registeredSlotComponent as (
          props: ApsisContextTabSlotRuntimeProps,
        ) => ReturnType<typeof createElement>

        const renderSlot = (fullscreenTab = false) => {
          act(() => {
            root.render(
              createElement(SlotComponent, {
                sessionId: 's_w12',
                useTabInfo: () => ({
                  sidebar: { expanded: true, fullscreen: fullscreenTab },
                  panel: { id: 'pane1', isFloating: false },
                  tab: {
                    id: 'tab_ctx',
                    kind: APSIS_CONTEXT_TAB_KIND,
                    visible: true,
                    actions: { openTab: () => {}, close: () => {} },
                  },
                }),
              }),
            )
          })
        }

        // 1. Wide docked (>= 1600): UX-4 omits duplicate inner header/close/toggle inside DSH TabStrip & stays unified docked-wing
        renderSlot(false)
        expect(container.querySelector('[data-wing-action="close"]')).toBeNull()
        expect(container.querySelector('[data-wing-action="toggle-mode"]')).toBeNull()
        expect(
          container.querySelector('[data-apsis-conversation-wing="true"]')?.getAttribute('data-presentation-mode'),
        ).toBe('docked-wing')

        // Controller still supports explicit programmatic floating-card override if requested
        act(() => {
          controller.setManualModeOverride('floating-card')
        })
        expect(controller.getCardMode()).toBe('floating-card')
        expect(
          container.querySelector('[data-apsis-conversation-wing="true"]')?.getAttribute('data-presentation-mode'),
        ).toBe('floating-card')

        // 2. Fullscreen via layoutStore: card mode forces docked-wing
        act(() => {
          layoutStore.openRightbar(false, true)
        })
        expect(controller.getCardMode()).toBe('docked-wing')
        expect(container.querySelector('[data-wing-action="toggle-mode"]')).toBeNull()
        expect(
          container.querySelector('[data-apsis-conversation-wing="true"]')?.getAttribute('data-presentation-mode'),
        ).toBe('docked-wing')

        // 3. Narrow float overlay (< 1600): toggle-mode hides reactively & syncCardMode resolves docked-wing
        act(() => {
          layoutStore.setAppWidth(1360)
          layoutStore.openRightbar(true, false)
        })
        expect(controller.getCardMode()).toBe('docked-wing')
        expect(container.querySelector('[data-wing-action="toggle-mode"]')).toBeNull()
        expect(
          container.querySelector('[data-apsis-conversation-wing="true"]')?.getAttribute('data-presentation-mode'),
        ).toBe('docked-wing')

        // 4. Widening back to >= 1600 docked: preserves explicit programmatic override without duplicating header buttons
        act(() => {
          layoutStore.setAppWidth(1800)
        })
        expect(controller.getCardMode()).toBe('floating-card')
        expect(container.querySelector('[data-wing-action="toggle-mode"]')).toBeNull()
        expect(container.querySelector('[data-wing-action="close"]')).toBeNull()
      })
    } finally {
      controller.dispose()
    }
  })

  it('syncs inline 2-click forget bidirectionally between chat-stream recall card and right wing, and omits stale Long-Term Memory footer', async () => {
    clearForgottenMemoryStoreForTest()
    try {
      const forgetSpy = vi.fn(async () => ({ found: true }))
      const recall = {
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
              createElement(ApsisConversationWing, {
                data: wingData,
                sessionId: 'sess_sync_1',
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
        // Expand memory section in Right Wing (collapsed by default)
        act(() => {
          container.querySelector('[data-wing-section="memory"]')?.querySelector('button')?.click()
        })
        expect(container.querySelector('[data-wing-recalled-id="m_rec_1"]')).not.toBeNull()

        // 1. Forget m_rec_1 from Right Wing -> immediately updates Chat Recall Card!
        act(() => {
          container.querySelector('[data-wing-forget-btn="m_rec_1"]')?.click()
        })
        await act(async () => {
          container.querySelector('[data-wing-forget-confirm="m_rec_1"]')?.click()
          await Promise.resolve()
        })
        expect(container.querySelector('[data-wing-recalled-id="m_rec_1"]')).toBeNull()
        expect(
          container
            .querySelector('[data-recall-item-id="m_rec_1"]')
            ?.getAttribute('data-recall-item-forgotten'),
        ).toBe('true')
        expect(
          container.querySelector('[data-apsis-memory-recall="true"]')?.getAttribute('data-recall-count'),
        ).toBe('1')

        // 2. Forget m_rec_2 from Chat Recall Card -> immediately updates Right Wing!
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

  it('M5: renders subtle Manage button in Memory section header and compact single-line meta with short confirm labels', () => {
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
      createElement(ApsisConversationWing, {
        sessionId: 'sess-wing-m5',
        data,
        expandedSections: { memory: true },
        onToggleSection: () => {},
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
    const openSubagentSpy = vi.fn()
    await withReactDom(async ({ container, root }) => {
      act(() => {
        root.render(
          createElement(ApsisConversationWing, {
            sessionId: 's_ux4c',
            data: {
              ...EMPTY_WING_CONVERSATION_DATA,
              memory: {
                recalled: [],
                saved: [],
                opening: {
                  sessionId: 's_ux4c',
                  agentId: 'default',
                  status: 'committed',
                  mode: 'write',
                  coreMarkdown: '- 喜欢清爽克制的玻璃质感。',
                  coreLineCount: 1,
                  sharedFacts: ['Apsis runs on DSH rc.3'],
                  handoffEntries: ['[2026-12-19] 正在推进 UX-4C。'],
                },
              },
              artifacts: [{ id: 'art_1', kind: 'mermaid', title: 'Preview Card', lang: 'mermaid' }],
              files: [
                {
                  path: 'src/index.html',
                  basename: 'index.html',
                  directory: 'src',
                  status: 'modified',
                  added: 0,
                  deleted: 0,
                },
              ],
              subagents: subItems,
              collapsedMediaScreenshotCount: 3,
            },
            expandedSections: { memory: true, artifacts: true, files: true, subagents: true, media: true },
            onToggleSection: () => {},
            onOpenArtifact: openArtifactSpy,
            onOpenSubagent: openSubagentSpy,
            t: tZh,
          }),
        )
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
      const artifactsPanel = container.querySelector('[data-wing-panel="artifacts"]')
      expect(artifactsPanel?.textContent).toContain('MERMAID')
      expect(artifactsPanel?.textContent).not.toContain('MERMAI ')
      const artBtn = container
        .querySelector('[data-wing-artifact-id="art_1"]')
        ?.querySelector('button') as HTMLButtonElement | null
      act(() => {
        artBtn?.click()
      })
      expect(openArtifactSpy).toHaveBeenCalledWith('art_1', expect.objectContaining({ id: 'art_1' }))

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

      // Zero-delta file omits `+0`
      const filesPanel = container.querySelector('[data-wing-panel="files"]')
      expect(filesPanel?.textContent).toContain('index.html')
      expect(filesPanel?.textContent).not.toContain('+0')

      // Subagent row forwards (sessionId, mode) and team task renders owner
      const subBtn = container
        .querySelector('[data-wing-subagent-id="s_child_1"]')
        ?.querySelector('button') as HTMLButtonElement | null
      act(() => {
        subBtn?.click()
      })
      expect(openSubagentSpy).toHaveBeenCalledWith('s_child_1', 'background')
      expect(container.textContent).toContain('Verify rightbar contrast')
    })
  })
})
