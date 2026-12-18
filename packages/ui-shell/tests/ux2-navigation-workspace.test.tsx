import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApsisSessionDrawer,
  ApsisWorkspaceDeleteModal,
  ApsisWorkspacePicker,
  collectWorkspaceOwnedSessions,
  computeWorkspacePathSuffixes,
  countUncertainWorkspaceSessions,
  createWorkspaceActionsBridge,
  extractWorkspaceLabel,
  groupSessionsByWorkspace,
  isDailyChatSession,
  isWorkspaceOwnedSession,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import {
  ATLAS_BLACKHOLE_ID,
  ATLAS_UNASSIGNED_WORKSPACE_ID,
  buildAtlasUniverseModel,
  isCentralBlackHoleInteractive,
  resolvePlanetDragPullState,
} from '../src/client/atlas/index.js'
import {
  createApsisLayoutStore,
  shouldHandleDrawerSearchKeydown,
  shouldHandleSidebarToggleKeydown,
} from '../src/client/shell/layout-store.js'
import { createShellTranslator } from '../src/client/i18n.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

// ---------------------------------------------------------------------------
// Pure-Node Interactive DOM Harness (zero external DOM dependency)
// ---------------------------------------------------------------------------

function createInteractiveDom() {
  interface FakeEvent {
    type: string
    bubbles: boolean
    cancelable: boolean
    defaultPrevented: boolean
    propagationStopped: boolean
    target: unknown
    currentTarget: unknown
    key?: string
    code?: string
    ctrlKey?: boolean
    metaKey?: boolean
    altKey?: boolean
    shiftKey?: boolean
    clientX?: number
    clientY?: number
    preventDefault(): void
    stopPropagation(): void
    stopImmediatePropagation(): void
  }

  function createFakeEvent(
    type: string,
    init?: {
      bubbles?: boolean
      cancelable?: boolean
      key?: string
      code?: string
      ctrlKey?: boolean
      metaKey?: boolean
      altKey?: boolean
      shiftKey?: boolean
      clientX?: number
      clientY?: number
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
      key: init?.key,
      code: init?.code,
      ctrlKey: init?.ctrlKey ?? false,
      metaKey: init?.metaKey ?? false,
      altKey: init?.altKey ?? false,
      shiftKey: init?.shiftKey ?? false,
      clientX: init?.clientX,
      clientY: init?.clientY,
      preventDefault() {
        if (evt.cancelable) evt.defaultPrevented = true
      },
      stopPropagation() {
        evt.propagationStopped = true
      },
      stopImmediatePropagation() {
        evt.propagationStopped = true
      },
    }
    return evt
  }

  function matchSingleSelector(el: FakeElement, sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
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
        if (matchesSelector(el, rest.slice(5, closeIdx))) return false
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
            expected = expected.slice(1, -1)
          }
          if (el.getAttribute(name) !== expected) return false
        }
        rest = rest.slice(closeIdx + 1)
        continue
      }
      if (rest.startsWith('.')) {
        const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest)
        if (!clsMatch) return false
        if (!el.className.split(/\s+/).includes(clsMatch[1]!)) return false
        rest = rest.slice(clsMatch[0].length)
        continue
      }
      return false
    }
    return true
  }

  function matchesSelector(el: FakeElement, selector: string): boolean {
    return selector.split(',').some(part => {
      const chain = part.trim().split(/\s+/).filter(Boolean)
      if (chain.length === 0) return false
      if (!matchSingleSelector(el, chain[chain.length - 1]!)) return false
      if (chain.length === 1) return true
      let cursor: FakeElement | null = el.parentElement
      for (let i = chain.length - 2; i >= 0; i -= 1) {
        const ancestorSel = chain[i]!
        while (cursor && !matchSingleSelector(cursor, ancestorSel)) {
          cursor = cursor.parentElement
        }
        if (!cursor) return false
        cursor = cursor.parentElement
      }
      return true
    })
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument | null
    private captureListeners = new Map<string, Set<(e: FakeEvent) => void>>()
    private bubbleListeners = new Map<string, Set<(e: FakeEvent) => void>>()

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
    addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const map = capture ? this.captureListeners : this.bubbleListeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { capture?: boolean }): void {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const map = capture ? this.captureListeners : this.bubbleListeners
      map.get(type)?.delete(fn)
    }
    dispatchEvent(event: FakeEvent): boolean {
      if (event.target === null) event.target = this
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.captureListeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.bubbleListeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (!event.bubbles || event.propagationStopped) break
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
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly nodeName: string
    readonly namespaceURI: string
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, unknown> & {
      setProperty(k: string, v: string): void
      removeProperty(k: string): void
      getPropertyValue(k: string): string
    }
    private _value = ''
    oninput: unknown = null
    offsetWidth = 240
    offsetHeight = 160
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
    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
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
    removeAttribute(name: string): void {
      this.attributes.delete(name)
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    focus(): void {
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this
        this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      }
    }
    attachEvent(): void {}
    detachEvent(): void {}
    blur(): void {
      if (this.ownerDocument && this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = null
        this.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      }
    }
    select(): void {}
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    getBoundingClientRect() {
      return { top: 40, left: 40, right: 240, bottom: 80, width: 200, height: 40 }
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur instanceof FakeElement && matchesSelector(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const out: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSelector(child, selector)) out.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return out
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  class FakeDocument extends FakeNode {
    documentElement: FakeElement
    head: FakeElement
    body: FakeElement
    activeElement: FakeElement | null = null
    defaultView: unknown = null
    constructor() {
      super(9, null)
      this.ownerDocument = this
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.activeElement = this.body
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

  class FakeIFrameElement extends FakeElement {}
  const doc = new FakeDocument()
  const win = {
    document: doc,
    innerWidth: 1360,
    innerHeight: 860,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  }
  doc.defaultView = win

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  return {
    doc,
    createFakeEvent,
    setInputValue(input: FakeElement, nextValue: string) {
      input.value = nextValue
      const propsKey = Object.keys(input).find(k => k.startsWith('__reactProps$'))
      const reactProps = propsKey
        ? ((input as unknown as Record<string, { readonly onChange?: (e: unknown) => void }>)[
            propsKey
          ] ?? null)
        : null
      reactProps?.onChange?.({ target: input, currentTarget: input })
    },
    restore() {
      Object.assign(globalThis, prev)
    },
  }
}

let activeDom: ReturnType<typeof createInteractiveDom> | null = null
afterEach(() => {
  activeDom?.restore()
  activeDom = null
})

describe('UX-2 — Unified Workspace/Daily Chat grouping, Drawer slimming & keyboard loop', () => {
  const now = new Date(2026, 11, 18, 15, 0, 0).getTime()
  const tsNewest = now - 60_000
  const tsMiddle = now - 30 * 60_000
  const tsOlder = now - 24 * 60 * 60_000

  const sessions: readonly NavigationSessionItem[] = [
    {
      id: 's_chat_in_ws',
      title: '下午好问候',
      agentId: 'default',
      modeKind: 'chat',
      workspaceId: 'ws_apsis',
      workspaceTitle: 'apsis_workspace',
      workspacePath: 'D:\\apsis_workspace',
      cwd: 'D:\\apsis_workspace',
      updatedAt: tsMiddle,
    },
    {
      id: 's_legacy_downloads',
      title: '静默更新与开发版隔离',
      agentId: 'default',
      workspaceId: null,
      workspaceTitle: null,
      cwd: 'D:\\downloads',
      updatedAt: tsOlder,
    },
    {
      id: 's_task_apsis',
      title: '制作一个简单的扫雷游戏',
      agentId: 'default',
      modeKind: 'task',
      workspaceId: 'ws_apsis',
      workspaceTitle: null,
      workspacePath: 'D:\\apsis_workspace',
      cwd: 'D:\\apsis_workspace',
      updatedAt: tsNewest,
    },
    {
      id: 's_task_other',
      title: '另一个项目重构',
      agentId: 'default',
      modeKind: 'task',
      workspaceId: 'ws_other',
      workspaceTitle: null,
      workspacePath: 'D:\\projects\\demo-app',
      cwd: 'D:\\projects\\demo-app',
      updatedAt: tsOlder - 10_000,
    },
    {
      id: 's_archived_apsis',
      title: '已归档任务',
      agentId: 'default',
      modeKind: 'task',
      workspaceId: 'ws_apsis',
      workspacePath: 'D:\\apsis_workspace',
      archived: true,
      updatedAt: tsOlder - 50_000,
    },
  ]

  it('groups apsis-chat & unbound sessions into Daily Chat ranked equally by recency and protects Daily Chat from workspace deletion', () => {
    expect(isDailyChatSession(sessions[0]!)).toBe(true)
    expect(isDailyChatSession(sessions[1]!)).toBe(true)
    expect(isDailyChatSession(sessions[2]!)).toBe(false)
    expect(extractWorkspaceLabel('D:\\downloads', 'D:\\downloads', '日常对话')).toBe('downloads')

    const activeOnly = sessions.filter(s => !s.archived)
    const groups = groupSessionsByWorkspace(activeOnly, { dailyChatLabel: '日常对话' })

    // Ranked by latestTs descending: apsis_workspace (tsNewest) > 日常对话 (tsMiddle) > demo-app (tsOlder - 10s)
    expect(groups.map(g => g.label)).toEqual(['apsis_workspace', '日常对话', 'demo-app'])
    expect(groups[0]?.isDeletableWorkspace).toBe(true)
    expect(groups[0]?.workspacePath).toBe('D:\\apsis_workspace')
    expect(groups[0]?.sessions.map(s => s.id)).toEqual(['s_task_apsis'])

    expect(groups[1]?.isDailyChat).toBe(true)
    expect(groups[1]?.isDeletableWorkspace).toBe(false)
    expect(groups[1]?.sessions.map(s => s.id)).toEqual(['s_chat_in_ws', 's_legacy_downloads'])

    // Workspace-owned session collection includes archived workspace tasks, NEVER `apsis-chat`
    expect(isWorkspaceOwnedSession(sessions[0]!, 'ws_apsis')).toBe(false)
    expect(isWorkspaceOwnedSession(sessions[2]!, 'ws_apsis')).toBe(true)
    expect(isWorkspaceOwnedSession(sessions[4]!, 'ws_apsis')).toBe(true)
    expect(collectWorkspaceOwnedSessions(sessions, 'ws_apsis').map(s => s.id)).toEqual([
      's_task_apsis',
      's_archived_apsis',
    ])
  })

  it('renders slimmed ApsisSessionDrawer without group toggle, idle status dots, or redundant task badges, and supports workspace delete + Esc/Enter/Ctrl+K search flow', () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const onSelectSession = vi.fn()
    const onRequestDeleteWorkspace = vi.fn()
    const onRequestCloseFloatingDrawer = vi.fn()

    act(() => {
      root.render(
        createElement(ApsisSessionDrawer, {
          sessions,
          activeCharacterId: 'default',
          activeCharacterName: '洛洛',
          defaultScope: 'all',
          pinned: false,
          searchFocusSeq: 0,
          onSelectSession,
          onRequestDeleteWorkspace,
          onRequestCloseFloatingDrawer,
          nowMs: now,
          portalDialog: false,
          t: tZh,
        }),
      )
    })

    // Group toggle button is removed completely
    expect(container.querySelector('[data-apsis-group-toggle="true"]')).toBeNull()
    // Scope label slimmed to `全部`
    expect(container.querySelector('[data-apsis-scope="all"]')?.textContent).toBe('全部')
    // Idle rows render no grey dot and no redundant `任务` badge
    const taskRow = container.querySelector('[data-apsis-session-row="s_task_apsis"]')!
    expect(taskRow.textContent).not.toContain('任务')
    expect(taskRow.querySelector('[data-apsis-trigger-unread-dot]')).toBeNull()
    // Real workspace group exposes delete trigger; Daily Chat group does NOT
    const wsDeleteBtn = container.querySelector('[data-apsis-workspace-delete-trigger="ws_apsis"]')
    expect(wsDeleteBtn).not.toBeNull()
    expect(
      container.querySelector('[data-apsis-group-daily="true"] [data-apsis-workspace-delete-trigger]'),
    ).toBeNull()

    act(() => {
      wsDeleteBtn!.click()
    })
    expect(onRequestDeleteWorkspace).toHaveBeenCalledWith('ws_apsis')

    // Trigger searchFocusSeq increment (simulating Ctrl+K)
    act(() => {
      root.render(
        createElement(ApsisSessionDrawer, {
          sessions,
          activeCharacterId: 'default',
          activeCharacterName: '洛洛',
          defaultScope: 'all',
          pinned: false,
          searchFocusSeq: 1,
          onSelectSession,
          onRequestDeleteWorkspace,
          onRequestCloseFloatingDrawer,
          nowMs: now,
          portalDialog: false,
          t: tZh,
        }),
      )
    })
    const searchInput = container.querySelector('[data-apsis-drawer-search="true"]')!
    expect(dom.doc.activeElement).toBe(searchInput)

    // Typing a query and pressing Enter selects the top match
    act(() => {
      dom.setInputValue(searchInput, '扫雷')
    })
    act(() => {
      searchInput.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })
    expect(onSelectSession).toHaveBeenCalledWith('s_task_apsis')

    // Esc #1 clears non-empty query without closing drawer
    act(() => {
      searchInput.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(searchInput.value).toBe('')
    expect(onRequestCloseFloatingDrawer).not.toHaveBeenCalled()

    // Esc #2 on empty query closes unpinned floating drawer
    act(() => {
      searchInput.dispatchEvent(
        dom.createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(onRequestCloseFloatingDrawer).toHaveBeenCalledTimes(1)

    act(() => {
      root.unmount()
    })
  })
})

describe('UX-2 — WorkspacePicker, shared DeleteModal & path disambiguation', () => {
  it('computes minimal distinguishing suffixes for duplicate workspace folder names', () => {
    const suffixes = computeWorkspacePathSuffixes([
      { id: 'w1', title: 'repo', path: 'D:\\work\\alpha\\repo' },
      { id: 'w2', title: 'repo', path: 'D:\\work\\beta\\repo' },
      { id: 'w3', title: 'unique', path: 'D:\\work\\unique' },
    ])
    expect(suffixes.get('w1')).toBe('alpha')
    expect(suffixes.get('w2')).toBe('beta')
    expect(suffixes.has('w3')).toBe(false)
  })

  it('renders ApsisWorkspacePicker with delete trigger wired to shared bridge and native Add workspace flow', async () => {
    const dom = (activeDom = createInteractiveDom())
    const anchor = dom.doc.createElement('button')
    dom.doc.body.appendChild(anchor)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const anchorRef = createRef<HTMLElement | null>()
    anchorRef.current = anchor as unknown as HTMLElement
    const root = createRoot(container as unknown as Element)

    const onPick = vi.fn()
    const onClose = vi.fn()
    const bridge = createWorkspaceActionsBridge()
    const requestedDelete = vi.fn()
    bridge.setHandlers({ requestDeleteWorkspace: requestedDelete })

    const onPickDirectoryNative = vi.fn(async () => 'D:\\new-proj')
    const onCreateWorkspace = vi.fn(async ({ path }: { readonly path: string }) => ({
      workspaceId: `ws:${path}`,
    }))

    act(() => {
      root.render(
        createElement(ApsisWorkspacePicker, {
          open: true,
          anchorRef,
          selectedId: 'ws_1',
          workspaces: [
            { workspaceId: 'ws_1', title: 'Apsis', path: 'D:\\workspace\\Apsis' },
            { workspaceId: 'ws_2', title: 'demo', path: 'D:\\workspace\\demo' },
          ],
          onPick,
          onClose,
          onPickDirectoryNative,
          onCreateWorkspace,
          onRequestDeleteWorkspace: bridge.requestDeleteWorkspace,
          t: tZh,
        }),
      )
    })

    const deleteBtn = dom.doc.body.querySelector('[data-apsis-workspace-picker-delete="ws_1"]')
    expect(deleteBtn).not.toBeNull()
    act(() => {
      deleteBtn!.click()
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(requestedDelete).toHaveBeenCalledWith('ws_1', undefined)

    // Clicking "Add workspace…" invokes native picker & creates workspace
    const addBtn = dom.doc.body.querySelector('[data-apsis-workspace-picker-add="true"]')
    expect(addBtn).not.toBeNull()
    await act(async () => {
      addBtn!.click()
      await Promise.resolve()
    })
    expect(onPickDirectoryNative).toHaveBeenCalledTimes(1)
    expect(onCreateWorkspace).toHaveBeenCalledWith({ path: 'D:\\new-proj' })
    expect(onPick).toHaveBeenCalledWith('ws:D:\\new-proj')

    bridge.dispose()
    act(() => {
      root.unmount()
    })
  })

  it('blocks deletion in ApsisWorkspaceDeleteModal when any owned session is running and explicitly reassures disk files stay untouched', () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    // Running session -> confirm button disabled + warning alert shown
    act(() => {
      root.render(
        createElement(ApsisWorkspaceDeleteModal, {
          target: { workspaceId: 'ws_1', title: 'Apsis', path: 'D:\\workspace\\Apsis' },
          ownedSessions: [
            { id: 's1', title: 'Active Build', running: true },
            { id: 's2', title: 'Archived Note', archived: true },
          ],
          onCancel,
          onConfirm,
          portalDialog: false,
          t: tZh,
        }),
      )
    })

    expect(container.querySelector('[data-apsis-workspace-files-safe="true"]')?.textContent).toContain(
      '不会被删除',
    )
    expect(container.querySelector('[data-apsis-workspace-delete-live="true"]')).not.toBeNull()
    const confirmBtn = container.querySelector('[data-apsis-workspace-delete-confirm="true"]')!
    expect(confirmBtn.disabled).toBe(true)

    // Idle sessions -> confirm enabled and triggers onConfirm
    act(() => {
      root.render(
        createElement(ApsisWorkspaceDeleteModal, {
          target: { workspaceId: 'ws_1', title: 'Apsis', path: 'D:\\workspace\\Apsis' },
          ownedSessions: [{ id: 's2', title: 'Archived Note', archived: true }],
          onCancel,
          onConfirm,
          portalDialog: false,
          t: tEn,
        }),
      )
    })
    const confirmBtnReady = container.querySelector('[data-apsis-workspace-delete-confirm="true"]')!
    expect(confirmBtnReady.disabled).toBe(false)
    act(() => {
      confirmBtnReady.click()
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)

    act(() => {
      root.unmount()
    })
  })
})

describe('UX-2 — Star Atlas Daily Chat grouping, workspace-star Black Hole drag & shortcuts/FPS guards', () => {
  it('buckets apsis-chat into Daily Chat in Star Atlas and sorts workspace stars by recent activity desc', () => {
    const now = Date.now()
    const universe = buildAtlasUniverseModel({
      sessions: [
        {
          id: 's_chat',
          title: 'Daily Greeting',
          agentId: 'default',
          modeKind: 'chat',
          workspaceId: 'ws_old',
          updatedAt: now - 10_000,
        },
        {
          id: 's_ws_old',
          title: 'Old Task',
          agentId: 'default',
          modeKind: 'task',
          workspaceId: 'ws_old',
          updatedAt: now - 3600_000,
        },
        {
          id: 's_ws_new',
          title: 'Fresh Task',
          agentId: 'default',
          modeKind: 'task',
          workspaceId: 'ws_new',
          updatedAt: now - 1_000,
        },
      ],
      characters: [
        {
          agentId: 'default',
          displayName: '洛洛',
          presence: 'awake',
          activeSessionCount: 3,
          runningSessionCount: 0,
          latestSessionId: 's_ws_new',
        },
      ],
      workspaces: [
        { workspaceId: 'ws_old', title: 'OldProj', path: 'D:\\old' },
        { workspaceId: 'ws_new', title: 'NewProj', path: 'D:\\new' },
      ],
      labels: {
        defaultPartnerName: '默认助手',
        loungeSystemName: '客厅',
        loungeSystemDesc: '群聊',
        unassignedWorkspaceName: '日常对话',
        unassignedWorkspaceDesc: '日常对话',
        blackHoleSystemName: '归档黑洞',
        blackHoleSystemDesc: '归档',
        partnerDescFallback: '伙伴星系',
        workspaceDescFallback: '工作区星系',
        untitledSession: '未命名会话',
      },
      nowMs: now,
    })

    const chatNode = universe.activeSessions.find(s => s.id === 's_chat')
    expect(chatNode?.workspaceId).toBe(ATLAS_UNASSIGNED_WORKSPACE_ID)
    expect(universe.workspaceSystems.map(s => s.id)).toEqual([
      'ws_new',
      ATLAS_UNASSIGNED_WORKSPACE_ID,
      'ws_old',
    ])
  })

  it('resolves workspace-star Black Hole drag zones against the central galaxy Black Hole when on-screen and corner portal when off-screen', () => {
    const bhOnScreen = {
      visible: true,
      onScreen: true,
      x: 680,
      y: 430,
      ndcX: 0,
      ndcY: 0,
      vz: 100,
      pxPerUnit: 1,
    }
    const horizonRes = resolvePlanetDragPullState({
      dragX: 740,
      dragY: 430,
      activeSystemId: null,
      viewportW: 1360,
      viewportH: 860,
      bhScreenPos: bhOnScreen,
      bhPxR: 110,
      dragKind: 'workspace-star',
    })
    expect(horizonRes.useCentralBh).toBe(true)
    expect(horizonRes.pullState).toBe('horizon')

    const singularityRes = resolvePlanetDragPullState({
      dragX: 685,
      dragY: 432,
      activeSystemId: null,
      viewportW: 1360,
      viewportH: 860,
      bhScreenPos: bhOnScreen,
      bhPxR: 110,
      dragKind: 'workspace-star',
    })
    expect(singularityRes.useCentralBh).toBe(true)
    expect(singularityRes.pullState).toBe('singularity')

    // Off-screen central Black Hole seamlessly falls back to the bottom-right edge portal
    const offScreenRes = resolvePlanetDragPullState({
      dragX: 1230,
      dragY: 730,
      activeSystemId: null,
      viewportW: 1360,
      viewportH: 860,
      bhScreenPos: { ...bhOnScreen, onScreen: false },
      bhPxR: 110,
      dragKind: 'workspace-star',
    })
    expect(offScreenRes.useCentralBh).toBe(false)
    expect(offScreenRes.pullState).toBe('singularity')

    // Inside Black Hole system keeps existing planet semantics intact
    const planetRes = resolvePlanetDragPullState({
      dragX: 685,
      dragY: 430,
      activeSystemId: ATLAS_BLACKHOLE_ID,
      viewportW: 1360,
      viewportH: 860,
      bhScreenPos: bhOnScreen,
      bhPxR: 180,
      isArchived: true,
    })
    expect(planetRes.useCentralBh).toBe(true)
    expect(planetRes.pullState).toBe('singularity')
  })

  it('remembers and restores pinned drawer state across Ctrl+B toggles and drives Ctrl+K search focus', () => {
    const store = createApsisLayoutStore({
      initialWidth: 1440,
      spatialRailEnabled: true,
    })

    // Pin the drawer -> Ctrl+B collapses and remembers pinned -> second Ctrl+B restores pinned!
    store.setDrawerPinned(true)
    expect(store.getState().drawerPinned).toBe(true)

    store.toggleSidebar()
    expect(store.getState().drawerPinned).toBe(false)
    expect(store.getState().floatingDrawerOpen).toBe(false)
    expect(store.getState().drawerPinnedRestoreOnToggle).toBe(true)

    store.toggleSidebar()
    expect(store.getState().drawerPinned).toBe(true)
    expect(store.getState().floatingDrawerOpen).toBe(false)
    expect(store.getState().drawerPinnedRestoreOnToggle).toBe(false)

    // Manual floating open clears pinned-restore memory
    store.toggleSidebar()
    store.setFloatingDrawerOpen(true)
    expect(store.getState().drawerPinnedRestoreOnToggle).toBe(false)
    store.toggleSidebar()
    expect(store.getState().floatingDrawerOpen).toBe(false)
    store.toggleSidebar()
    expect(store.getState().drawerPinned).toBe(false)
    expect(store.getState().floatingDrawerOpen).toBe(true)

    // Ctrl+K (`focusDrawerSearch`) opens unpinned drawer & increments focus seq
    store.setFloatingDrawerOpen(false)
    const beforeSeq = store.getState().drawerSearchFocusSeq
    store.focusDrawerSearch()
    expect(store.getState().floatingDrawerOpen).toBe(true)
    expect(store.getState().drawerSearchFocusSeq).toBe(beforeSeq + 1)

    // Keydown guards honor Ctrl+B / Ctrl+K while yielding to `.xterm`
    const fakeEvent = {
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: null,
    }
    expect(shouldHandleDrawerSearchKeydown(fakeEvent, null)).toBe(true)
    expect(
      shouldHandleSidebarToggleKeydown(
        { ...fakeEvent, key: 'b', code: 'KeyB' },
        null,
      ),
    ).toBe(true)
    expect(
      shouldHandleDrawerSearchKeydown(
        {
          ...fakeEvent,
          target: { closest: (sel: string) => (sel === '.xterm' ? {} : null) } as unknown as EventTarget,
        },
        null,
      ),
    ).toBe(false)
  })

  it('keeps backdrop-filtered sessionDrawer and workshopPopover strictly free of scale() and layout transitions for 144Hz fluidity', () => {
    const shellCss = readFileSync(
      resolve(__dirname, '../src/client/shell/ApsisShellFrame.module.css'),
      'utf8',
    )
    const railCss = readFileSync(
      resolve(__dirname, '../src/client/navigation/ApsisLeftRail.module.css'),
      'utf8',
    )
    const drawerBlock = shellCss.slice(
      shellCss.indexOf('.sessionDrawer {'),
      shellCss.indexOf('.sessionDrawerViewport {'),
    )
    expect(drawerBlock).not.toMatch(/scale\s*\(/)
    expect(drawerBlock).not.toMatch(/\bmax-height\s+var\(--apsis-dur/)
    expect(drawerBlock).not.toMatch(/\btop\s+var\(--apsis-dur/)
    expect(drawerBlock).toContain('translate3d(')

    const workshopBlock = railCss.slice(
      railCss.indexOf('.workshopPopover {'),
      railCss.indexOf('.workshopHoverBridge {'),
    )
    expect(workshopBlock).not.toMatch(/scale\s*\(/)
    expect(workshopBlock).toContain('top: 50%')
    expect(workshopBlock).toContain('translate3d(')
  })

  it('guards cold sessions with missing mode projection, alertdialog modals, IME, AltGraph, recorder state, and custom shortcut bindings', () => {
    const coldUnknown: NavigationSessionItem = {
      id: 's_cold_unknown',
      title: 'Cold Legacy',
      modeKind: 'task',
      hasExplicitMode: false,
      workspaceId: 'ws_a',
    }
    const confirmedTask: NavigationSessionItem = {
      id: 's_confirmed',
      title: 'Confirmed Task',
      modeKind: 'task',
      hasExplicitMode: true,
      workspaceId: 'ws_a',
    }
    expect(isWorkspaceOwnedSession(coldUnknown, 'ws_a')).toBe(false)
    expect(isWorkspaceOwnedSession(confirmedTask, 'ws_a')).toBe(true)
    expect(countUncertainWorkspaceSessions([coldUnknown, confirmedTask], 'ws_a')).toBe(1)

    const baseCtrlK = {
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: null,
    }
    const alertDialogDoc = {
      activeElement: null,
      querySelector: (sel: string) => (sel.includes('alertdialog') ? {} : null),
    }
    expect(shouldHandleDrawerSearchKeydown(baseCtrlK, alertDialogDoc)).toBe(false)
    expect(
      shouldHandleSidebarToggleKeydown({ ...baseCtrlK, key: 'b', code: 'KeyB' }, alertDialogDoc),
    ).toBe(false)

    // Shortcut recorder active blocks capture handlers
    const recordingDoc = {
      activeElement: null,
      documentElement: {
        getAttribute: (name: string) =>
          name === 'data-apsis-shortcut-recording' ? 'true' : null,
      },
      querySelector: () => null,
    }
    expect(shouldHandleDrawerSearchKeydown(baseCtrlK, recordingDoc)).toBe(false)
    expect(
      shouldHandleSidebarToggleKeydown({ ...baseCtrlK, key: 'b', code: 'KeyB' }, recordingDoc),
    ).toBe(false)

    // AltGraph & IME composing events never trigger global drawer/sidebar shortcuts
    expect(
      shouldHandleDrawerSearchKeydown(
        { ...baseCtrlK, getModifierState: key => key === 'AltGraph' },
        null,
      ),
    ).toBe(false)
    expect(
      shouldHandleDrawerSearchKeydown({ ...baseCtrlK, keyCode: 229 }, null),
    ).toBe(false)

    // Respects user unbinding & rebinding in `ctx.shortcuts.catalog`
    expect(
      shouldHandleDrawerSearchKeydown(baseCtrlK, null, {
        catalogEntry: { found: true, binding: null },
      }),
    ).toBe(false)
    expect(
      shouldHandleDrawerSearchKeydown(baseCtrlK, null, {
        catalogEntry: { found: true, binding: { code: 'KeyP', modifiers: ['control', 'shift'] } },
      }),
    ).toBe(false)
    expect(
      shouldHandleDrawerSearchKeydown(
        { ...baseCtrlK, key: 'P', code: 'KeyP', shiftKey: true },
        null,
        {
          catalogEntry: { found: true, binding: { code: 'KeyP', modifiers: ['control', 'shift'] } },
        },
      ),
    ).toBe(true)
  })

  it('switches workspace-star Black Hole target to corner portal when central BH leaves viewport and keeps star 3D seats stable after archiving', () => {
    // Even if `onScreen` is true within the 260px culling margin, a BH center at x=1550 on a 1360px
    // viewport is unreachable and MUST fall back to the corner edge portal (`useCentralBh === false`).
    const bhInMarginOnly = {
      visible: true,
      onScreen: true,
      x: 1550,
      y: 699,
      ndcX: 1.28,
      ndcY: -0.62,
      vz: 240,
      pxPerUnit: 1.5,
    }
    expect(isCentralBlackHoleInteractive(bhInMarginOnly, 1360, 860, 88)).toBe(false)
    const fallbackRes = resolvePlanetDragPullState({
      dragX: 1230,
      dragY: 730,
      activeSystemId: null,
      viewportW: 1360,
      viewportH: 860,
      bhScreenPos: bhInMarginOnly,
      bhPxR: 88,
      dragKind: 'workspace-star',
    })
    expect(fallbackRes.useCentralBh).toBe(false)
    expect(fallbackRes.pullState).toBe('singularity')

    // Archiving all sessions in ws_a must NOT teleport ws_a's 3D star coordinates
    const labels = {
      defaultPartnerName: '默认助手',
      loungeSystemName: '客厅',
      loungeSystemDesc: '群聊',
      unassignedWorkspaceName: '日常对话',
      unassignedWorkspaceDesc: '日常对话',
      blackHoleSystemName: '归档黑洞',
      blackHoleSystemDesc: '归档',
      partnerDescFallback: '伙伴',
      workspaceDescFallback: '工作区',
      loungeRoleFallback: '群聊',
      untitledSession: '新对话',
    }
    const baseInput = {
      characters: [
        {
          agentId: 'default',
          displayName: '洛洛',
          presence: 'awake' as const,
          activeSessionCount: 2,
          runningSessionCount: 0,
          latestSessionId: 's_a',
        },
      ],
      workspaces: [
        { workspaceId: 'ws_a', title: 'Alpha', path: 'D:\\alpha' },
        { workspaceId: 'ws_b', title: 'Beta', path: 'D:\\beta' },
      ],
      labels,
    }
    const beforeArchive = buildAtlasUniverseModel({
      ...baseInput,
      sessions: [
        { id: 's_a', title: 'A', agentId: 'default', modeKind: 'task', workspaceId: 'ws_a', updatedAt: 2000 },
        { id: 's_b', title: 'B', agentId: 'default', modeKind: 'task', workspaceId: 'ws_b', updatedAt: 1000 },
      ],
    })
    const afterArchive = buildAtlasUniverseModel({
      ...baseInput,
      sessions: [
        { id: 's_a', title: 'A', agentId: 'default', modeKind: 'task', workspaceId: 'ws_a', archived: true, updatedAt: 2000 },
        { id: 's_b', title: 'B', agentId: 'default', modeKind: 'task', workspaceId: 'ws_b', updatedAt: 1000 },
      ],
    })
    expect(afterArchive.workspaceMap.get('ws_a')?.pos).toEqual(beforeArchive.workspaceMap.get('ws_a')?.pos)
    expect(afterArchive.workspaceMap.get('ws_b')?.pos).toEqual(beforeArchive.workspaceMap.get('ws_b')?.pos)
  })

  it('prefers bridged directoryFlow over native pickDirectory, closes cleanly on native cancel, and surfaces visible error dialog with retry', async () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const anchorEl = dom.doc.createElement('button')
    dom.doc.body.appendChild(anchorEl)
    const anchorRef = createRef<HTMLElement>()
    ;(anchorRef as { current: HTMLElement | null }).current = anchorEl as unknown as HTMLElement

    const onClose = vi.fn()
    const onPick = vi.fn()
    const onPickDirectoryNative = vi.fn().mockResolvedValue(null)
    const onCreateWorkspace = vi.fn().mockRejectedValue(new Error('Permission denied'))
    let renderedFlowOwner: { open: boolean; onPicked: (p: string) => void; onError: (m: string) => void } | null = null
    const directoryFlowEntry = {
      component: (props: { open: boolean; onPicked: (p: string) => void; onError: (m: string) => void }) => {
        renderedFlowOwner = props
        return null
      },
    }

    // 1. When directoryFlowEntry is available, clicking Add opens directoryFlow WITHOUT calling onPickDirectoryNative
    act(() => {
      root.render(
        createElement(ApsisWorkspacePicker, {
          open: true,
          anchorRef,
          selectedId: 'ws_1',
          workspaces: [{ workspaceId: 'ws_1', title: 'Apsis', path: 'D:\\Apsis' }],
          onPick,
          onClose,
          onPickDirectoryNative,
          onCreateWorkspace,
          directoryFlowEntry,
          t: tZh,
        }),
      )
    })
    const addBtn = dom.doc.body.querySelector('[data-apsis-workspace-picker-add="true"]')!
    await act(async () => {
      addBtn.click()
      await Promise.resolve()
    })
    expect(onPickDirectoryNative).not.toHaveBeenCalled()
    expect(renderedFlowOwner?.open).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)

    // 2. When directoryFlow reports an error after popover closed, error alertdialog stays visible with Retry
    await act(async () => {
      renderedFlowOwner!.onError('Folder unreadable')
      await Promise.resolve()
    })
    expect(dom.doc.body.querySelector('[data-apsis-workspace-picker-error-dialog="true"]')).not.toBeNull()
    expect(dom.doc.body.querySelector('[data-apsis-workspace-picker-error="true"]')?.textContent).toContain(
      'Folder unreadable',
    )
    expect(dom.doc.body.querySelector('[data-apsis-workspace-picker-retry="true"]')).not.toBeNull()

    // 3. Native-only empty-workspace cancel closes the picker cleanly instead of getting stuck open
    onClose.mockClear()
    await act(async () => {
      root.render(
        createElement(ApsisWorkspacePicker, {
          open: true,
          anchorRef,
          workspaces: [],
          listSettled: true,
          onPick,
          onClose,
          onPickDirectoryNative,
          onCreateWorkspace,
          t: tZh,
        }),
      )
      await Promise.resolve()
    })
    expect(onPickDirectoryNative).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => {
      root.unmount()
    })
  })

  it('blocks ApsisWorkspaceDeleteModal on notReady / uncertain / extraRunningCount and discloses attached /btw branches', () => {
    const dom = (activeDom = createInteractiveDom())
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    act(() => {
      root.render(
        createElement(ApsisWorkspaceDeleteModal, {
          target: { workspaceId: 'ws_1', title: 'Apsis', path: 'D:\\Apsis' },
          ownedSessions: [{ id: 's1', title: 'Task 1' }],
          extraRunningCount: 1,
          attachedBtwCount: 2,
          uncertainSessionCount: 1,
          notReadyReason: 'Syncing…',
          onCancel: vi.fn(),
          onConfirm: vi.fn(),
          portalDialog: false,
          t: tZh,
        }),
      )
    })

    expect(container.querySelector('[data-apsis-workspace-delete-not-ready="true"]')).not.toBeNull()
    expect(container.querySelector('[data-apsis-workspace-delete-live="true"]')).not.toBeNull()
    expect(container.querySelector('[data-apsis-workspace-delete-btw="true"]')?.textContent).toContain('2')
    expect(container.querySelector('[data-apsis-workspace-delete-confirm="true"]')?.disabled).toBe(true)

    act(() => {
      root.unmount()
    })
  })
})
