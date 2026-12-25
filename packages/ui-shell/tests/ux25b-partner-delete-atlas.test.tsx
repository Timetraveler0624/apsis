import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ATLAS_BLACKHOLE_ID,
  ATLAS_LOUNGE_SYSTEM_ID,
  buildAtlasUniverseModel,
  isStarDragKind,
  resolvePlanetDragPullState,
} from '../src/client/atlas/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisMemoryPage,
  IdleMemoriesView,
} from '../src/client/memory-page/index.js'
import { createMockMemoryPageAdapter } from '../src/client/memory-page/mock-adapters.js'
import {
  ApsisPartnerDeleteModal,
  collectPartnerOwnedSessions,
  createPartnerActionsBridge,
  resolveExplicitSessionAgentId,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'

const tZh = createShellTranslator('zh')

// ---------------------------------------------------------------------------
// Minimal Pure-Node Interactive DOM Harness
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
    shiftKey?: boolean
    preventDefault(): void
    stopPropagation(): void
    stopImmediatePropagation(): void
  }

  function createFakeEvent(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; key?: string; shiftKey?: boolean },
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
      shiftKey: init?.shiftKey ?? false,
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
        const inner = rest.slice(5, closeIdx)
        if (matchSingleSelector(el, inner)) return false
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
          const attrName = body.slice(0, eqIdx).trim()
          const rawVal = body.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '')
          if (el.getAttribute(attrName) !== rawVal) return false
        }
        rest = rest.slice(closeIdx + 1)
        continue
      }
      return false
    }
    return true
  }

  function matchSelectorList(el: FakeElement, selector: string): boolean {
    return selector.split(',').some(part => matchSingleSelector(el, part.trim()))
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument | null = null
    listeners = new Map<string, Set<(ev: FakeEvent) => void>>()
    captureListeners = new Map<string, Set<(ev: FakeEvent) => void>>()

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
    get isConnected(): boolean {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur === this.ownerDocument?.body || cur === this.ownerDocument?.documentElement) {
          return true
        }
        cur = cur.parentNode
      }
      return false
    }
    contains(other: unknown): boolean {
      let cur = other as FakeNode | null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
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
      if (idx === -1) return this.appendChild(child)
      child.parentNode = this
      this.childNodes.splice(idx, 0, child)
      return child
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx !== -1) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
      }
      return child
    }
    addEventListener(type: string, fn: (ev: FakeEvent) => void, capture?: boolean | { capture?: boolean }): void {
      const isCap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
      const map = isCap ? this.captureListeners : this.listeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (ev: FakeEvent) => void, capture?: boolean | { capture?: boolean }): void {
      const isCap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
      const map = isCap ? this.captureListeners : this.listeners
      map.get(type)?.delete(fn)
    }
    dispatchEvent(evt: FakeEvent): boolean {
      if (evt.target === null) evt.target = this
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        if (evt.propagationStopped) break
        const node = path[i]!
        evt.currentTarget = node
        for (const fn of [...(node.captureListeners.get(evt.type) ?? [])]) {
          fn(evt)
        }
      }
      for (let i = 0; i < path.length; i += 1) {
        if (evt.propagationStopped) break
        const node = path[i]!
        if (i > 0 && !evt.bubbles) break
        evt.currentTarget = node
        for (const fn of [...(node.listeners.get(evt.type) ?? [])]) {
          fn(evt)
        }
      }
      return !evt.defaultPrevented
    }
    get textContent(): string {
      return this.childNodes.map(c => c.textContent).join('')
    }
    set textContent(val: string) {
      this.childNodes = []
      if (val) this.appendChild(new FakeText(String(val), this.ownerDocument))
    }
  }

  class FakeText extends FakeNode {
    data: string
    constructor(text: string, doc: FakeDocument | null) {
      super(3, doc)
      this.data = String(text)
    }
    get nodeValue(): string {
      return this.data
    }
    set nodeValue(val: string) {
      this.data = String(val)
    }
    override get textContent(): string {
      return this.data
    }
    override set textContent(val: string) {
      this.data = String(val)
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
    private _checked = false
    defaultChecked = false
    oninput: unknown = null
    scrollTop = 0
    offsetWidth = 240
    offsetHeight = 160

    constructor(tagName: string, doc: FakeDocument | null, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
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
    get id(): string {
      return this.attributes.get('id') ?? ''
    }
    set id(val: string) {
      this.setAttribute('id', val)
    }
    get className(): string {
      return this.attributes.get('class') ?? ''
    }
    set className(val: string) {
      this.setAttribute('class', val)
    }
    get value(): string {
      return this._value
    }
    set value(val: string) {
      this._value = String(val)
      this.attributes.set('value', this._value)
    }
    get checked(): boolean {
      return this._checked
    }
    set checked(val: boolean) {
      this._checked = Boolean(val)
      if (this._checked) this.attributes.set('checked', '')
      else this.attributes.delete('checked')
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
      this.setAttribute('type', val)
    }
    get htmlFor(): string {
      return this.attributes.get('for') ?? ''
    }
    set htmlFor(val: string) {
      this.setAttribute('for', val)
    }
    setAttribute(name: string, value: string): void {
      const k = name.toLowerCase()
      this.attributes.set(k, String(value))
      if (k === 'value') this._value = String(value)
      if (k === 'checked') this._checked = true
    }
    removeAttribute(name: string): void {
      const k = name.toLowerCase()
      this.attributes.delete(k)
      if (k === 'checked') this._checked = false
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name.toLowerCase()) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase())
    }
    attachEvent(): void {}
    detachEvent(): void {}
    select(): void {}
    getBoundingClientRect() {
      return { top: 40, left: 40, right: 240, bottom: 80, width: 200, height: 40 }
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur instanceof FakeElement && matchSelectorList(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    click(): void {
      if (this.disabled) return
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this._checked = !this._checked
      }
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    focus(): void {
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this
        this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      }
    }
    blur(): void {
      if (this.ownerDocument && this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = this.ownerDocument.body
        this.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      }
    }
    querySelectorAll(selector: string): FakeElement[] {
      const out: FakeElement[] = []
      const walk = (n: FakeNode): void => {
        for (const child of n.childNodes) {
          if (child instanceof FakeElement) {
            if (matchSelectorList(child, selector)) out.push(child)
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

  class FakeIFrameElement extends FakeElement {}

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
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)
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
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  const doc = new FakeDocument()
  const win = {
    document: doc,
    innerWidth: 1360,
    innerHeight: 860,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  }
  doc.defaultView = win
  return { doc, win, FakeNode, FakeElement, FakeIFrameElement, createFakeEvent }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

let activeCleanup: (() => void) | null = null

afterEach(() => {
  activeCleanup?.()
  activeCleanup = null
})

async function withMountedDom<T>(
  run: (ctx: ReturnType<typeof createInteractiveDom> & {
    container: ReturnType<ReturnType<typeof createInteractiveDom>['doc']['createElement']>
    root: ReturnType<typeof createRoot>
  }) => Promise<T>,
): Promise<T> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prev = {
    window: g.window,
    document: g.document,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    Node: g.Node,
    HTMLElement: g.HTMLElement,
    Element: g.Element,
    HTMLInputElement: g.HTMLInputElement,
    HTMLButtonElement: g.HTMLButtonElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
  }
  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.Node = env.FakeNode
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.HTMLInputElement = env.FakeElement
  g.HTMLButtonElement = env.FakeElement
  g.HTMLIFrameElement = env.FakeIFrameElement

  const container = env.doc.createElement('div')
  env.doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  let cleaned = false
  const restore = (): void => {
    if (cleaned) return
    cleaned = true
    try {
      act(() => {
        root.unmount()
      })
    } finally {
      Object.assign(g, prev)
    }
  }
  activeCleanup = restore
  try {
    return await run({ ...env, container, root })
  } finally {
    restore()
    activeCleanup = null
  }
}

describe('UX-2.5B · Partner Deletion Ownership, Crystal Modal, Idle Memories & Star Atlas Drag', () => {
  it('1. collectPartnerOwnedSessions collects active+archived 1v1 sessions strictly for target partner, excluding Lounge & unpromoted /btw & unbound cold sessions', () => {
    const sessions: NavigationSessionItem[] = [
      { id: 's_p1_active', title: '日常聊天', agentId: 'guzhou', modeKind: 'chat', updatedAt: 500 },
      { id: 's_p1_task', title: '项目任务', agentId: 'guzhou', modeKind: 'task', workspaceId: 'ws-1', archived: true, updatedAt: 400 },
      { id: 's_p1_blank', title: '空白会话', agentId: 'guzhou', blank: true, updatedAt: 600 },
      { id: 's_p1_btw', title: '未转正旁问', agentId: 'guzhou', isSideQuestion: true, updatedAt: 450 },
      { id: 's_lounge_1', title: '客厅群聊', agentId: 'guzhou', isGroup: true, updatedAt: 550 },
      { id: 's_lounge_2', title: '内存标记群聊', agentId: 'guzhou', updatedAt: 560 },
      { id: 's_other', title: '默认伙伴会话', agentId: 'default', updatedAt: 700 },
      { id: 's_unbound', title: '未绑定冷会话', updatedAt: 300 },
      { id: 's_mem_bound', title: '内存快照绑定', updatedAt: 520 },
    ]

    const memorySnapshot = {
      defaultAgentId: 'default',
      sessionAgents: { s_mem_bound: 'guzhou' },
      groupSessionIds: ['s_lounge_2'],
    }
    const agentsSnapshot = { defaultAgentId: 'default' }
    const groupChatSnapshot = {
      groups: [{ sessionId: 's_lounge_1', title: '客厅群聊', memberAgentIds: ['default', 'guzhou'] }],
    }

    expect(resolveExplicitSessionAgentId({ id: 's_unbound' }, memorySnapshot, agentsSnapshot)).toBeNull()
    expect(resolveExplicitSessionAgentId({ id: 's_mem_bound' }, memorySnapshot, agentsSnapshot)).toBe('guzhou')

    const owned = collectPartnerOwnedSessions(sessions, 'guzhou', {
      memorySnapshot,
      agentsSnapshot,
      groupChatSnapshot,
    })
    expect(owned.map(s => s.id)).toEqual(['s_mem_bound', 's_p1_active', 's_p1_task'])

    // Excluding archived (used by Star Atlas outer-halo archive)
    const activeOnly = collectPartnerOwnedSessions(sessions, 'guzhou', {
      includeArchived: false,
      memorySnapshot,
      agentsSnapshot,
      groupChatSnapshot,
    })
    expect(activeOnly.map(s => s.id)).toEqual(['s_mem_bound', 's_p1_active'])
  })

  it('2. ApsisPartnerDeleteModal defaults purgeMemory=true, toggles hint dynamically, blocks on live/background, and requires no slug typing', async () => {
    await withMountedDom(async ({ doc, root }) => {
      const onConfirm = vi.fn()
      const onCancel = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisPartnerDeleteModal, {
            target: { agentId: 'guzhou', displayName: '顾舟', accentColor: '#6AA4D9' },
            ownedSessions: [
              { id: 's1', title: '对话 A', updatedAt: 200 },
              { id: 's2', title: '归档对话 B', archived: true, updatedAt: 100 },
            ],
            attachedBtwCount: 1,
            onCancel,
            onConfirm,
            t: tZh,
          }),
        )
      })

      const dialog = doc.body.querySelector('[data-apsis-partner-delete-dialog="true"]')!
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).toContain('多伙伴客厅群聊与公共记忆不会被删除')
      expect(dialog.textContent).toContain('附着在上述会话上的未转正旁问')

      const checkbox = dialog.querySelector('[data-apsis-partner-purge-checkbox="true"]')!
      expect(checkbox.checked).toBe(true)
      expect(dialog.querySelector('[data-apsis-partner-purge-hint="true"]')?.textContent).toContain(
        '彻底删除',
      )

      // Uncheck -> hint switches to "Idle Memories" recovery guidance
      act(() => {
        checkbox.click()
      })
      expect(checkbox.checked).toBe(false)
      expect(dialog.querySelector('[data-apsis-partner-purge-hint="true"]')?.textContent).toContain(
        '闲置记忆',
      )

      const confirmBtn = dialog.querySelector('[data-apsis-partner-delete-confirm="true"]')!
      expect(confirmBtn.disabled).toBe(false)
      act(() => {
        confirmBtn.click()
      })
      expect(onConfirm).toHaveBeenCalledWith({ purgeMemory: false })

      // Re-render with running session -> confirm disabled
      act(() => {
        root.render(
          createElement(ApsisPartnerDeleteModal, {
            target: { agentId: 'guzhou', displayName: '顾舟' },
            ownedSessions: [{ id: 's1', title: '运行中', running: true }],
            onCancel,
            onConfirm,
            t: tZh,
          }),
        )
      })
      const blockedConfirm = doc.body.querySelector('[data-apsis-partner-delete-confirm="true"]')!
      expect(blockedConfirm.disabled).toBe(true)
      expect(doc.body.querySelector('[data-apsis-partner-delete-live="true"]')).not.toBeNull()
    })
  })

  it('3. ApsisMemoryPage hides Idle Memories when count=0, surfaces count badge after retain-memory delete, restores & purges cleanly', async () => {
    await withMountedDom(async ({ container, doc, root }) => {
      const adapter = createMockMemoryPageAdapter({ initialLocale: 'zh' })

      await act(async () => {
        root.render(createElement(ApsisMemoryPage, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // 0 orphans -> completely hidden
      expect(container.querySelector('[data-testid="memory-nav-idle-memories"]')).toBeNull()

      // Retain-memory delete of non-default partner "nova" -> Idle Memories (1) appears!
      await act(async () => {
        await adapter.profiles.deleteProfile('nova', { purgeMemory: false })
        await flushMicrotasks()
      })
      const idleNavBtn = container.querySelector('[data-testid="memory-nav-idle-memories"]')!
      expect(idleNavBtn).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-idle-count"]')?.textContent).toBe('1')

      // Open Idle Memories view -> restore partner -> navigates back to restored partner & hides nav entry
      await act(async () => {
        idleNavBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-idle-card-nova"]')).not.toBeNull()

      await act(async () => {
        container.querySelector('[data-testid="memory-idle-restore-nova"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-nav-agent-nova"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-idle-memories"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-page-created-notice"]')?.textContent).toContain(
        '已恢复伙伴',
      )

      // Retain-memory delete again -> open Idle Memories -> 2-step permanent purge -> hides nav entry
      await act(async () => {
        await adapter.profiles.deleteProfile('nova', { purgeMemory: false })
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-idle-memories"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        container.querySelector('[data-testid="memory-idle-purge-trigger-nova"]')!.click()
      })
      expect(container.querySelector('[data-testid="memory-idle-purge-confirm-nova"]')).not.toBeNull()

      await act(async () => {
        container.querySelector('[data-testid="memory-idle-purge-confirm-btn-nova"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-nav-idle-memories"]')).toBeNull()
      expect(adapter.state.getSnapshot().orphanAgents).toHaveLength(0)

      // Keep IdleMemoriesView import exercised cleanly
      expect(typeof IdleMemoriesView).toBe('function')
      expect(doc.body).toBeTruthy()
      adapter.dispose()
    })
  })

  it('4. PartnerActionsBridge & Star Atlas partner-star / lounge-star Black Hole pull geometry', () => {
    const bridge = createPartnerActionsBridge()
    const spy = vi.fn()
    bridge.setHandlers({ requestDeletePartner: spy })
    bridge.requestDeletePartner('guzhou')
    expect(spy).toHaveBeenCalledWith('guzhou', undefined)
    bridge.dispose()
    bridge.requestDeletePartner('after-dispose')
    expect(spy).toHaveBeenCalledTimes(1)

    expect(isStarDragKind('workspace-star')).toBe(true)
    expect(isStarDragKind('partner-star')).toBe(true)
    expect(isStarDragKind('lounge-star')).toBe(true)
    expect(isStarDragKind('planet')).toBe(false)

    const bhScreen = {
      visible: true,
      onScreen: true,
      x: 1120,
      y: 440,
      ndcX: 0.4,
      ndcY: 0,
      vz: 300,
      pxPerUnit: 2,
    }

    // Partner star dragged to central Black Hole outer halo -> horizon
    const partnerHorizon = resolvePlanetDragPullState({
      dragX: 1120 - 80,
      dragY: 440,
      activeSystemId: null,
      viewportW: 1600,
      viewportH: 900,
      bhScreenPos: bhScreen,
      bhPxR: 150,
      dragKind: 'partner-star',
    })
    expect(partnerHorizon.useCentralBh).toBe(true)
    expect(partnerHorizon.pullState).toBe('horizon')

    // Partner star dragged into singularity -> singularity
    const partnerCore = resolvePlanetDragPullState({
      dragX: 1120 - 12,
      dragY: 440 + 8,
      activeSystemId: null,
      viewportW: 1600,
      viewportH: 900,
      bhScreenPos: bhScreen,
      bhPxR: 150,
      dragKind: 'partner-star',
    })
    expect(partnerCore.useCentralBh).toBe(true)
    expect(partnerCore.pullState).toBe('singularity')

    // Lounge star dragged to central Black Hole outer halo -> horizon
    const loungeHorizon = resolvePlanetDragPullState({
      dragX: 1120 + 75,
      dragY: 440,
      activeSystemId: null,
      viewportW: 1600,
      viewportH: 900,
      bhScreenPos: bhScreen,
      bhPxR: 150,
      dragKind: 'lounge-star',
    })
    expect(loungeHorizon.useCentralBh).toBe(true)
    expect(loungeHorizon.pullState).toBe('horizon')

    // P2-04: Virtual Atlas IDs start with `__` so real partner slugs (`lounge` / `blackhole`) never collide
    expect(ATLAS_BLACKHOLE_ID).toBe('__apsis_blackhole__')
    expect(ATLAS_LOUNGE_SYSTEM_ID).toBe('__apsis_lounge__')

    const universe = buildAtlasUniverseModel({
      sessions: [
        { id: 's_real_lounge', title: '和名为 lounge 的伙伴聊天', agentId: 'lounge', explicitAgentId: 'lounge', updatedAt: 500 },
        { id: 's_real_bh', title: '和名为 blackhole 的伙伴聊天', agentId: 'blackhole', explicitAgentId: 'blackhole', updatedAt: 450 },
        { id: 's_group_1', title: '真实客厅群聊', isGroup: true, updatedAt: 600 },
      ],
      characters: [
        { agentId: 'default', displayName: 'Assistant', presence: 'awake', activeSessionCount: 0, runningSessionCount: 0, latestSessionId: null },
        { agentId: 'lounge', displayName: '路恩', presence: 'awake', activeSessionCount: 1, runningSessionCount: 0, latestSessionId: 's_real_lounge' },
        { agentId: 'blackhole', displayName: '黑洞伙伴', presence: 'awake', activeSessionCount: 1, runningSessionCount: 0, latestSessionId: 's_real_bh' },
      ],
      groupChatSnapshot: {
        groups: [{ sessionId: 's_group_1', title: '真实客厅群聊', memberAgentIds: ['default', 'lounge'] }],
      },
      labels: {
        partnerDescFallback: '伙伴恒星系',
        loungeSystemName: '客厅',
        loungeSystemDesc: '多伙伴客厅星系',
        workspaceDescFallback: '工作区恒星系',
        unassignedWorkspaceName: '日常对话',
        unassignedWorkspaceDesc: '未绑定工作区的日常会话',
        blackHoleName: '归档黑洞',
        blackHoleDesc: '归档奇点',
        untitledSession: '未命名会话',
      },
    })
    expect(universe.partnerSystems.some(s => s.id === ATLAS_LOUNGE_SYSTEM_ID && s.isLounge)).toBe(true)
    expect(universe.partnerSystems.some(s => s.id === 'lounge' && !s.isLounge)).toBe(true)
    expect(universe.partnerSystems.some(s => s.id === 'blackhole' && !s.isBlackHole)).toBe(true)
    const grpNode = universe.activeSessions.find(s => s.id === 's_group_1')
    expect(grpNode?.partnerId).toBe(ATLAS_LOUNGE_SYSTEM_ID)
  })

  it('5. [Codex P0-01/P2-02/P2-06/P3-01] Unbound display-fallback cold sessions are excluded, non-restorable orphans hide restore button, modal preserves focus while deleting, and zero-orphan snapshot exits Idle Memories', async () => {
    // P0-01: Session carrying display-only fallback `agentId: 'nova'` but `explicitAgentId: null` MUST NOT belong to nova
    const coldFallbackOwned = collectPartnerOwnedSessions(
      [
        { id: 's_cold', title: '未绑定冷会话', agentId: 'nova', explicitAgentId: null, updatedAt: 500 },
        { id: 's_bound', title: '真绑定会话', agentId: 'nova', explicitAgentId: 'nova', updatedAt: 400 },
      ],
      'nova',
      {
        memorySnapshot: { defaultAgentId: 'default', sessionAgents: { s_bound: 'nova' } },
        agentsSnapshot: { defaultAgentId: 'default' },
      },
    )
    expect(coldFallbackOwned.map(s => s.id)).toEqual(['s_bound'])

    // P2-06: Toggling `deleting` inside ApsisPartnerDeleteModal must NOT restore focus back to opener early
    await withMountedDom(async ({ doc, root }) => {
      const opener = doc.createElement('button')
      doc.body.appendChild(opener)
      opener.focus()
      const onCancel = vi.fn()
      const onConfirm = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisPartnerDeleteModal, {
            target: { agentId: 'guzhou', displayName: '顾舟' },
            ownedSessions: [],
            deleting: false,
            onCancel,
            onConfirm,
            t: tZh,
          }),
        )
      })
      const dialog = doc.body.querySelector('[data-apsis-partner-delete-dialog="true"]')!
      expect(dialog.contains(doc.activeElement)).toBe(true)

      act(() => {
        root.render(
          createElement(ApsisPartnerDeleteModal, {
            target: { agentId: 'guzhou', displayName: '顾舟' },
            ownedSessions: [],
            deleting: true,
            onCancel,
            onConfirm,
            t: tZh,
          }),
        )
      })
      expect(doc.activeElement).not.toBe(opener)
      expect(dialog.contains(doc.activeElement)).toBe(true)
    })

    // P2-02: Non-restorable index-only orphan hides restore button and renders index-only badge
    await withMountedDom(async ({ container, root }) => {
      const adapter = createMockMemoryPageAdapter({ initialLocale: 'zh' })
      const indexOnlyOrphans = [
        {
          agentId: 'idx_only',
          displayName: 'idx_only',
          hasArchivedProfile: false,
          hasManagedSoul: false,
          archivedAt: null,
          hasMemoryDir: false,
          hasSqliteIndex: true,
          restorable: false,
          activeItemCount: 0,
          invalidatedItemCount: 0,
          journalCount: 0,
          fileCount: 0,
          totalBytes: 4096,
          lastUpdatedAt: Date.now(),
        },
      ]
      vi.spyOn(adapter.profiles, 'listOrphanAgents').mockResolvedValue(indexOnlyOrphans)
      await act(async () => {
        root.render(
          createElement(IdleMemoriesView, {
            adapter,
            t: tZh,
          }),
        )
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-idle-restore-idx_only"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-idle-purge-trigger-idx_only"]')).not.toBeNull()
      expect(container.textContent).toContain('仅残留索引')
      adapter.dispose()
    })

    // P3-01: External clearance of last idle memory auto-navigates out of idle-memories and hides nav button
    await withMountedDom(async ({ container, root }) => {
      const adapter = createMockMemoryPageAdapter({ initialLocale: 'zh' })
      await act(async () => {
        root.render(createElement(ApsisMemoryPage, { adapter, t: tZh }))
        await flushMicrotasks()
      })
      await act(async () => {
        await adapter.profiles.deleteProfile('nova', { purgeMemory: false })
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="memory-nav-idle-memories"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-idle-view"]')).not.toBeNull()

      // Simulate another window purging the last idle memory directly via adapter without clicking inside IdleMemoriesView
      await act(async () => {
        await adapter.profiles.purgeOrphanAgent('nova')
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="memory-idle-view"]')).toBeNull()
      expect(container.querySelector('[data-testid="memory-nav-idle-memories"]')).toBeNull()
      adapter.dispose()
    })
  })
})
