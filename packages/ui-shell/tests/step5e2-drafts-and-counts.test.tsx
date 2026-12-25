import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAtlasUniverseModel,
  type AtlasWorkspaceDescriptor,
} from '../src/client/atlas/index.js'
import {
  createApsisStoreHooks,
  type ApsisAgentProfileSnapshotLike,
  type ApsisMemorySnapshotLike,
} from '../src/client/chat/apsis-stores.js'
import {
  createApsisComposerFxBridge,
  type InputSlotInputSnapshotLike,
  type InputSlotSessionSnapshotLike,
} from '../src/client/chat/ComposerFxBridge.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisLoungePage,
  createMockLoungeAdapter,
} from '../src/client/lounge/index.js'
import {
  APSIS_DRAFTS_STORAGE_KEY,
  ApsisSessionDrawer,
  buildCharacterNavItems,
  buildHomeDraftKey,
  createApsisDraftStore,
  DSH_CONVERSATION_STORAGE_PREFIX,
  extractDshStoredDraft,
  filterSessions,
  normalizeDraftWorkspaceKey,
  readDshConversationDraft,
  resetSharedApsisDraftStoreForTests,
  writeDshConversationDraftText,
  type DraftStorageLike,
  type DraftWindowLike,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import type { HostObservable } from '../src/client/shell/layout-store.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createMemoryStorage(): DraftStorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    get length() {
      return map.size
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
    removeItem(key: string) {
      map.delete(key)
    },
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

function createMinimalDom() {
  interface FakeEvent {
    readonly type: string
    readonly bubbles: boolean
    readonly cancelable: boolean
    defaultPrevented: boolean
    propagationStopped: boolean
    target: unknown
    currentTarget: unknown
    key?: string
    isComposing?: boolean
    preventDefault(): void
    stopPropagation(): void
  }

  function makeEvent(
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
      key: init?.key,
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

  function matchSingle(el: FakeElement, sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = /^([a-z0-9-]+)/i.exec(rest)
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    while (rest.length > 0) {
      if (rest.startsWith('[')) {
        const end = rest.indexOf(']')
        if (end === -1) return false
        const body = rest.slice(1, end)
        rest = rest.slice(end + 1)
        const eq = body.indexOf('=')
        if (eq === -1) {
          if (!el.hasAttribute(body.trim())) return false
        } else {
          const name = body.slice(0, eq).trim()
          const rawVal = body.slice(eq + 1).trim()
          const expected = rawVal.replace(/^["']|["']$/g, '')
          if (el.getAttribute(name) !== expected) return false
        }
      } else {
        return false
      }
    }
    return true
  }

  function matchesSel(el: FakeElement, selector: string): boolean {
    return selector
      .split(',')
      .map(p => p.trim())
      .some(part => {
        const tokens = part.split(/\s+/).filter(Boolean)
        if (tokens.length === 0) return false
        if (!matchSingle(el, tokens[tokens.length - 1]!)) return false
        let cur: FakeNode | null = el.parentNode
        for (let i = tokens.length - 2; i >= 0; i -= 1) {
          let found = false
          while (cur) {
            if (cur instanceof FakeElement && matchSingle(cur, tokens[i]!)) {
              found = true
              cur = cur.parentNode
              break
            }
            cur = cur.parentNode
          }
          if (!found) return false
        }
        return true
      })
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument
    private readonly listeners = new Map<string, Set<(e: FakeEvent) => void>>()

    constructor(nodeType: number, doc: FakeDocument) {
      this.nodeType = nodeType
      this.ownerDocument = doc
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
    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null
    }
    get isConnected(): boolean {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur === this.ownerDocument) return true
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
      child.parentNode = this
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
    contains(other: FakeNode | null): boolean {
      let cur: FakeNode | null = other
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
      const chain: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        chain.push(cur)
        cur = cur.parentNode
      }
      event.target = this
      for (const node of chain) {
        if (event.propagationStopped) break
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (!event.bubbles) break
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
  }

  class FakeComment extends FakeNode {
    nodeValue: string
    constructor(text: string, doc: FakeDocument) {
      super(8, doc)
      this.nodeValue = text
    }
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly nodeName: string
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, unknown> & {
      setProperty(k: string, v: string): void
      removeProperty(k: string): void
      getPropertyValue(k: string): string
    }
    private _value = ''
    private _valueDirty = false
    private _defaultValue = ''
    private readonly ieListeners = new Map<
      string,
      Set<(e: FakeEvent & { propertyName?: string }) => void>
    >()
    disabled = false
    checked = false
    defaultChecked = false
    selected = false
    defaultSelected = false
    multiple = false
    type = ''
    selectionStart = 0
    selectionEnd = 0
    scrollTop = 0
    scrollHeight = 400
    clientHeight = 400
    oninput: unknown = null
    onchange: unknown = null
    onclick: unknown = null

    get options(): FakeElement[] {
      const opts: FakeElement[] = []
      const walk = (node: FakeNode): void => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (child.tagName === 'OPTION') opts.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return opts
    }

    constructor(tagName: string, doc: FakeDocument) {
      super(1, doc)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      const sMap = new Map<string, string>()
      this.style = new Proxy(
        {
          setProperty(k: string, v: string) {
            sMap.set(k, v)
          },
          removeProperty(k: string) {
            sMap.delete(k)
          },
          getPropertyValue(k: string) {
            return sMap.get(k) ?? ''
          },
        } as Record<string, unknown> & {
          setProperty(k: string, v: string): void
          removeProperty(k: string): void
          getPropertyValue(k: string): string
        },
        {
          get(target, prop) {
            if (typeof prop === 'string' && prop in target) {
              return target[prop as keyof typeof target]
            }
            return typeof prop === 'string' ? (sMap.get(prop) ?? '') : undefined
          },
          set(_target, prop, val) {
            if (typeof prop === 'string') {
              if (val === '' || val == null) sMap.delete(prop)
              else sMap.set(prop, String(val))
            }
            return true
          },
        },
      )
    }

    get value(): string {
      return this._value
    }
    set value(v: string) {
      this._value = String(v)
      this._valueDirty = true
    }
    get defaultValue(): string {
      return this._defaultValue
    }
    set defaultValue(v: string) {
      const next = String(v)
      this._defaultValue = next
      if (this.tagName === 'TEXTAREA') {
        this.textContent = next
        if (!this._valueDirty) {
          this._value = next
        }
      }
    }
    get className(): string {
      return this.attributes.get('class') ?? ''
    }
    set className(v: string) {
      this.attributes.set('class', v)
    }
    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
    }
    get textContent(): string {
      return this.childNodes.map(c => (c instanceof FakeText || c instanceof FakeElement ? c.textContent : '')).join('')
    }
    set textContent(v: string) {
      for (const c of [...this.childNodes]) this.removeChild(c)
      if (v) this.appendChild(new FakeText(v, this.ownerDocument))
    }
    setAttribute(k: string, v: string): void {
      this.attributes.set(k, String(v))
      if (k === 'disabled') this.disabled = true
    }
    getAttribute(k: string): string | null {
      return this.attributes.has(k) ? this.attributes.get(k)! : null
    }
    hasAttribute(k: string): boolean {
      return this.attributes.has(k)
    }
    removeAttribute(k: string): void {
      this.attributes.delete(k)
      if (k === 'disabled') this.disabled = false
    }
    closest(sel: string): FakeElement | null {
      let cur: FakeNode | null = this
      while (cur) {
        if (cur instanceof FakeElement && matchesSel(cur, sel)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelector(sel: string): FakeElement | null {
      for (const c of this.childNodes) {
        if (c instanceof FakeElement) {
          if (matchesSel(c, sel)) return c
          const nested = c.querySelector(sel)
          if (nested) return nested
        }
      }
      return null
    }
    querySelectorAll(sel: string): FakeElement[] {
      const out: FakeElement[] = []
      for (const c of this.childNodes) {
        if (c instanceof FakeElement) {
          if (matchesSel(c, sel)) out.push(c)
          out.push(...c.querySelectorAll(sel))
        }
      }
      return out
    }
    remove(): void {
      this.parentNode?.removeChild(this)
    }
    focus(): void {
      this.ownerDocument.activeElement = this
      this.dispatchEvent(makeEvent('focusin', { bubbles: true }))
      this.dispatchEvent(makeEvent('focus', { bubbles: false }))
    }
    blur(): void {
      if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body
      this.dispatchEvent(makeEvent('focusout', { bubbles: true }))
      this.dispatchEvent(makeEvent('blur', { bubbles: false }))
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
      const evt = Object.assign(makeEvent('propertychange', { bubbles: true }), {
        propertyName,
        target: this,
      })
      for (const fn of [...set]) fn(evt)
    }
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(makeEvent('click', { bubbles: true, cancelable: true }))
    }
    getBoundingClientRect() {
      return { left: 10, top: 10, right: 200, bottom: 40, width: 190, height: 30 }
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
    defaultView: unknown = null

    constructor() {
      super(9, null as unknown as FakeDocument)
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
    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this)
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this)
    }
    createComment(text: string): FakeComment {
      return new FakeComment(text, this)
    }
    querySelector(sel: string): FakeElement | null {
      return this.documentElement.querySelector(sel)
    }
    querySelectorAll(sel: string): FakeElement[] {
      return this.documentElement.querySelectorAll(sel)
    }
  }

  const doc = new FakeDocument()
  const winListeners = new Map<string, Set<(e: FakeEvent) => void>>()
  const win = {
    document: doc,
    innerWidth: 1360,
    innerHeight: 860,
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLIFrameElement: class {},
    addEventListener(type: string, fn: (e: FakeEvent) => void) {
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (e: FakeEvent) => void) {
      winListeners.get(type)?.delete(fn)
    },
    matchMedia: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false
      },
    }),
    getComputedStyle: () => ({
      getPropertyValue: () => '',
    }),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  }
  doc.defaultView = win

  const prev = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    Node: (globalThis as Record<string, unknown>).Node,
    Element: (globalThis as Record<string, unknown>).Element,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: win.HTMLIFrameElement,
    getComputedStyle: win.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  const changeInputValue = (el: FakeElement, nextVal: string, caret = nextVal.length): void => {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
    const prevVal = el.value
    const protoSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set
    if (protoSetter) protoSetter.call(el, nextVal)
    else el.value = nextVal
    el.selectionStart = caret
    el.selectionEnd = caret
    tracker?.setValue(prevVal)
    el.emitPropertyChange('value')
    el.dispatchEvent(makeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(makeEvent('change', { bubbles: true, cancelable: true }))
  }

  return {
    doc,
    win,
    container,
    root,
    changeInputValue,
    cleanup() {
      act(() => {
        root.unmount()
      })
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k]
        else (globalThis as Record<string, unknown>)[k] = v
      }
    },
  }
}

afterEach(() => {
  resetSharedApsisDraftStoreForTests()
})

describe('Step 5E-2 — W-24 unified blank-session exclusion & W-10 persistent drafts', () => {
  it('W-24: aligns session counts strictly across Drawer, Home partner badges, and Star Atlas when blank tasks exist', () => {
    const nowMs = Date.UTC(2026, 11, 8, 15, 0, 0)
    const sessions: readonly NavigationSessionItem[] = [
      { id: 's_1', title: 'Morning Note', agentId: 'liora', workspaceId: 'ws_1', updatedAt: nowMs - 1000, blank: false },
      { id: 's_2', title: 'Design Polish', agentId: 'liora', workspaceId: 'ws_1', updatedAt: nowMs - 2000, blank: false },
      { id: 's_3', title: 'Shader Study', agentId: 'liora', workspaceId: 'ws_2', updatedAt: nowMs - 3000, blank: false },
      { id: 's_4', title: 'Audio Notes', agentId: 'liora', workspaceId: 'ws_2', updatedAt: nowMs - 4000, blank: false },
      // Two provisional never-sent blank tasks (e.g. `downloads`, `default-workspace`)
      { id: 's_blank_dl', title: 'downloads', agentId: 'liora', workspaceId: 'ws_dl', updatedAt: nowMs - 500, blank: true },
      { id: 's_blank_def', title: 'default-workspace', agentId: 'liora', workspaceId: 'ws_def', updatedAt: nowMs - 600, blank: true },
      // Even an archived blank task must never pollute formal archived counts
      { id: 's_blank_arch', title: 'empty-archived', agentId: 'liora', archived: true, updatedAt: nowMs - 700, blank: true },
    ]

    const profiles = [{ agentId: 'liora', displayName: 'Liora', accentColor: '#88C0D0' }]
    const characters = buildCharacterNavItems(profiles, sessions, null, null, { nowMs })
    const homeCount = characters[0]!.activeSessionCount

    const workspaces: readonly AtlasWorkspaceDescriptor[] = [
      { workspaceId: 'ws_1', title: 'Apsis' },
      { workspaceId: 'ws_2', title: 'Studio' },
    ]
    const universe = buildAtlasUniverseModel({
      sessions,
      characters,
      workspaces,
      labels: {
        defaultPartnerName: 'Assistant',
        loungeSystemName: 'Lounge',
        loungeSystemDesc: 'Shared rooms',
        unassignedWorkspaceName: 'Daily Space',
        unassignedWorkspaceDesc: 'Unbound chats',
        blackHoleSystemName: 'Archive',
        blackHoleSystemDesc: 'Archived sessions',
        untitledSession: 'Untitled',
        workspaceDescFallback: 'Workspace',
        partnerDescFallback: 'Partner',
      },
      nowMs,
    })

    const drawerFiltered = filterSessions(sessions, { scope: 'liora' })
    const drawerAll = filterSessions(sessions, { scope: 'all' })
    const drawerArchived = filterSessions(sessions, { scope: 'all', archivedMode: 'only' })
    const explicitWithBlank = filterSessions(sessions, { scope: 'all', excludeBlank: false })

    // All three primary surfaces strictly agree on 4 active formal sessions (0 blank leakage)
    expect(homeCount).toBe(4)
    expect(universe.activeSessions).toHaveLength(4)
    expect(drawerFiltered).toHaveLength(4)
    expect(drawerAll).toHaveLength(4)
    expect(drawerArchived).toHaveLength(0)
    // Opt-in escape hatch still works when callers explicitly pass `excludeBlank: false`
    expect(explicitWithBlank).toHaveLength(6)

    // Render ApsisSessionDrawer and verify exact visible row count & absence of `downloads`/`default-workspace`
    const html = renderToStaticMarkup(
      createElement(ApsisSessionDrawer, {
        sessions,
        activeCharacterId: 'liora',
        activeCharacterName: 'Liora',
        defaultScope: 'character',
        nowMs,
        portalDialog: false,
        t: tZh,
      }),
    )
    expect(html).toContain('Morning Note')
    expect(html).toContain('Audio Notes')
    expect(html).not.toContain('s_blank_dl')
    expect(html).not.toContain('s_blank_def')
    expect(html).not.toContain('downloads')
    expect(html).not.toContain('default-workspace')
  })

  it('W-10: ApsisDraftStore persists single-chat/Home/Lounge drafts across restarts, preserves DSH views, and syncs cross-tab storage events', () => {
    const storage = createMemoryStorage()
    const storageListeners = new Set<(e: StorageEvent) => void>()
    const fakeWin: DraftWindowLike = {
      addEventListener(type, fn) {
        if (type === 'storage') storageListeners.add(fn)
      },
      removeEventListener(type, fn) {
        if (type === 'storage') storageListeners.delete(fn)
      },
    }

    // Pre-seed DSH structured DraftSnapshot (with view preference & quote) and legacy plain string
    storage.setItem(
      `${DSH_CONVERSATION_STORAGE_PREFIX}s_structured`,
      JSON.stringify({
        draft: { text: 'Continue refactor', references: [], quotes: [] },
        view: 'chat',
        viewRequest: null,
      }),
    )
    storage.setItem(
      `${DSH_CONVERSATION_STORAGE_PREFIX}s_legacy`,
      JSON.stringify({ draft: 'Legacy string draft', view: null, viewRequest: null }),
    )
    storage.setItem(
      `${DSH_CONVERSATION_STORAGE_PREFIX}s_whitespace`,
      JSON.stringify({ draft: '   \n\t  ', view: null, viewRequest: null }),
    )

    expect(extractDshStoredDraft(storage.getItem(`${DSH_CONVERSATION_STORAGE_PREFIX}s_structured`))).toEqual({
      text: 'Continue refactor',
      hasContent: true,
    })
    expect(readDshConversationDraft('structured', storage).text).toBe('Continue refactor')
    expect(normalizeDraftWorkspaceKey({ cwd: 'D:\\Workspace\\Apsis\\' })).toBe('cwd:d:/workspace/apsis')
    expect(buildHomeDraftKey('liora', { workspaceId: 'ws_1' })).not.toBe(
      buildHomeDraftKey('clair', { workspaceId: 'ws_1' }),
    )

    const store1 = createApsisDraftStore({ storage, win: fakeWin })
    expect(store1.hasSessionDraft('s_structured')).toBe(true)
    expect(store1.hasSessionDraft('structured')).toBe(true)
    expect(store1.hasSessionDraft('s_legacy')).toBe(true)
    expect(store1.hasSessionDraft('s_whitespace')).toBe(false)

    // Home drafts isolated per (partner, workspace)
    store1.setHomeDraft('liora', { workspaceId: 'ws_1' }, 'Draft for Liora in ws_1')
    store1.setHomeDraft('clair', { workspaceId: 'ws_1' }, 'Draft for Clair in ws_1')
    store1.setHomeDraft('liora', { workspaceId: 'ws_2' }, 'Draft for Liora in ws_2')
    // Lounge drafts isolated per room
    store1.setLoungeDraft('room_alpha', 'Hello everyone in Alpha')
    store1.setLoungeDraft('room_beta', '   ') // whitespace does not count as draft

    // Editing a single-chat draft preserves existing DSH `view` field
    writeDshConversationDraftText('s_structured', 'Updated from Atlas', storage)
    const updatedRaw = JSON.parse(storage.getItem(`${DSH_CONVERSATION_STORAGE_PREFIX}s_structured`)!)
    expect(updatedRaw.view).toBe('chat')
    expect(updatedRaw.draft).toBe('Updated from Atlas')

    // Clearing a single-chat draft with no view removes the key cleanly; with view keeps view
    writeDshConversationDraftText('s_legacy', '', storage)
    expect(storage.getItem(`${DSH_CONVERSATION_STORAGE_PREFIX}s_legacy`)).toBeNull()
    writeDshConversationDraftText('s_structured', '', storage)
    expect(JSON.parse(storage.getItem(`${DSH_CONVERSATION_STORAGE_PREFIX}s_structured`)!).view).toBe('chat')

    // Simulate full application restart with a fresh store reading the same localStorage
    store1.dispose()
    expect(storageListeners.size).toBe(0)

    const store2 = createApsisDraftStore({ storage, win: fakeWin })
    expect(store2.getHomeDraft('liora', { workspaceId: 'ws_1' })).toBe('Draft for Liora in ws_1')
    expect(store2.getHomeDraft('clair', { workspaceId: 'ws_1' })).toBe('Draft for Clair in ws_1')
    expect(store2.getHomeDraft('liora', { workspaceId: 'ws_2' })).toBe('Draft for Liora in ws_2')
    expect(store2.getLoungeDraft('room_alpha')).toBe('Hello everyone in Alpha')
    expect(store2.hasLoungeDraft('room_alpha')).toBe(true)
    expect(store2.hasLoungeDraft('room_beta')).toBe(false)
    expect(store2.hasSessionDraft('s_structured')).toBe(false)
    expect(store2.hasSessionDraft('s_legacy')).toBe(false)

    // Cross-tab storage event updates subscribers reactively
    const sub = vi.fn()
    const unsub = store2.state.subscribe(sub)
    storage.setItem(
      `${DSH_CONVERSATION_STORAGE_PREFIX}s_remote`,
      JSON.stringify({ draft: 'Typed in Tab 2', view: null }),
    )
    for (const fn of storageListeners) {
      fn({ key: `${DSH_CONVERSATION_STORAGE_PREFIX}s_remote` } as StorageEvent)
    }
    expect(sub).toHaveBeenCalled()
    expect(store2.hasSessionDraft('s_remote')).toBe(true)
    expect(store2.getSessionDraftText('s_remote')).toBe('Typed in Tab 2')

    // Clear on delete removes DSH storage key and emits
    store2.clearSessionDraft('s_remote', { removeStorage: true })
    expect(storage.getItem(`${DSH_CONVERSATION_STORAGE_PREFIX}s_remote`)).toBeNull()
    expect(store2.hasSessionDraft('s_remote')).toBe(false)

    // Clearing last Apsis draft removes the root storage entry cleanly
    store2.clearHomeDraftByKey(buildHomeDraftKey('liora', { workspaceId: 'ws_1' }))
    store2.clearHomeDraftByKey(buildHomeDraftKey('clair', { workspaceId: 'ws_1' }))
    store2.clearHomeDraftByKey(buildHomeDraftKey('liora', { workspaceId: 'ws_2' }))
    store2.clearLoungeDraft('room_alpha')
    expect(storage.getItem(APSIS_DRAFTS_STORAGE_KEY)).toBeNull()

    unsub()
    store2.dispose()
    expect(storageListeners.size).toBe(0)
  })

  it('W-10: isolates Home drafts per (partner × workspace), survives workspace switch carryover, retains on send error, and clears on first-turn promotion', () => {
    const dom = createMinimalDom()
    try {
      const storage = createMemoryStorage()
      const draftStore = createApsisDraftStore({ storage })

      const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike | null>({
        activeAgentId: 'liora',
        defaultAgentId: 'liora',
        profiles: [
          { agentId: 'liora', displayName: 'Liora' },
          { agentId: 'clair', displayName: 'Clair' },
        ],
        sessions: {
          s_blank_1: { sessionId: 's_blank_1', agentId: 'liora', modeKind: 'chat' },
          s_blank_2: { sessionId: 's_blank_2', agentId: 'liora', modeKind: 'chat' },
        },
      })
      const memoryStore = createMutableStore<ApsisMemorySnapshotLike | null>(null)
      const sessionsListStore = createMutableStore({
        byId: {
          s_blank_1: { id: 's_blank_1', cwd: 'D:\\ws-a' },
          s_blank_2: { id: 's_blank_2', cwd: 'D:\\ws-b' },
          s_formal_1: { id: 's_formal_1', cwd: 'D:\\ws-a' },
        },
      })
      const workspacesListStore = createMutableStore({
        phase: 'ready',
        items: [
          { workspaceId: 'ws-a', path: 'D:\\ws-a', sessionIds: ['s_blank_1', 's_formal_1'] },
          { workspaceId: 'ws-b', path: 'D:\\ws-b', sessionIds: ['s_blank_2'] },
        ],
      })

      const ctx = {
        get(name: string) {
          if (name === 'sessions') return { list: sessionsListStore }
          if (name === 'workspaces') return { list: workspacesListStore }
          if (name === 'apsis-agent-profile') return { store: agentsStore }
          if (name === 'apsis-memory') return { store: memoryStore }
          return undefined
        },
      }
      const hooks = createApsisStoreHooks(() => ({
        agentProfile: { store: agentsStore },
        memory: { store: memoryStore },
      }))

      const Bridge = createApsisComposerFxBridge(() => tZh, { draftStore, ctx, hooks })

      let sessionSnap: InputSlotSessionSnapshotLike = { running: false, blank: true }
      let inputSnap: InputSlotInputSnapshotLike = { draft: '', attachmentIds: [], phase: 'plain' }
      let currentSessionId = 's_blank_1'
      const setDraftCalls: string[] = []
      const renderBridge = () => {
        act(() => {
          dom.root.render(
            createElement(Bridge, {
              sessionId: currentSessionId,
              useSession: sel => sel(sessionSnap),
              useInput: sel => sel(inputSnap),
              inputActions: {
                setDraft: (nextText: string) => {
                  setDraftCalls.push(nextText)
                  inputSnap = { ...inputSnap, draft: nextText }
                },
              },
            }),
          )
        })
      }

      // 1. Type Home draft for (liora, ws-a)
      renderBridge()
      inputSnap = { draft: '给洛洛的窗前草稿', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(draftStore.getHomeDraft('liora', { workspaceId: 'ws-a' })).toBe('给洛洛的窗前草稿')

      // 2. Switch Home partner liora -> clair on same blank sessionId: MUST clear editor to Clair's empty slot
      act(() => {
        agentsStore.set({
          ...agentsStore.getSnapshot()!,
          activeAgentId: 'clair',
          sessions: {
            ...agentsStore.getSnapshot()!.sessions,
            s_blank_1: { sessionId: 's_blank_1', agentId: 'clair', modeKind: 'chat' },
          },
        })
      })
      renderBridge()
      expect(setDraftCalls[setDraftCalls.length - 1]).toBe('')
      expect(draftStore.getHomeDraft('liora', { workspaceId: 'ws-a' })).toBe('给洛洛的窗前草稿')

      // Type Clair's own Home draft
      renderBridge()
      inputSnap = { draft: '给澄澄的窗前草稿', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(draftStore.getHomeDraft('clair', { workspaceId: 'ws-a' })).toBe('给澄澄的窗前草稿')

      // 3. Switch back to Liora -> restores Liora's exact draft
      act(() => {
        agentsStore.set({
          ...agentsStore.getSnapshot()!,
          activeAgentId: 'liora',
          sessions: {
            ...agentsStore.getSnapshot()!.sessions,
            s_blank_1: { sessionId: 's_blank_1', agentId: 'liora', modeKind: 'chat' },
          },
        })
      })
      renderBridge()
      expect(setDraftCalls[setDraftCalls.length - 1]).toBe('给洛洛的窗前草稿')
      renderBridge()

      // 4. Switch workspace ws-a -> ws-b even if DSH carried text onto s_blank_2:
      //    MUST isolate ws-b (empty) and keep ws-a's draft untouched!
      currentSessionId = 's_blank_2'
      inputSnap = { draft: '给洛洛的窗前草稿', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(setDraftCalls[setDraftCalls.length - 1]).toBe('')
      expect(draftStore.getHomeDraft('liora', { workspaceId: 'ws-a' })).toBe('给洛洛的窗前草稿')
      expect(draftStore.getHomeDraft('liora', { workspaceId: 'ws-b' })).toBeUndefined()

      // 5. Switch back to (liora, ws-a), simulate failed send -> draft stays safe
      currentSessionId = 's_blank_1'
      inputSnap = { draft: '', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(setDraftCalls[setDraftCalls.length - 1]).toBe('给洛洛的窗前草稿')
      renderBridge()

      inputSnap = { draft: '给洛洛的窗前草稿', attachmentIds: [], phase: 'sending' }
      renderBridge()
      inputSnap = { draft: '给洛洛的窗前草稿', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(draftStore.getHomeDraft('liora', { workspaceId: 'ws-a' })).toBe('给洛洛的窗前草稿')

      // 6. Simulate successful first-turn send -> blank transitions true -> false on same sessionId:
      //    Home draft for (liora, ws-a) MUST clear cleanly!
      inputSnap = { draft: '给洛洛的窗前草稿', attachmentIds: [], phase: 'sending' }
      renderBridge()
      sessionSnap = { running: true, blank: false }
      inputSnap = { draft: '', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(draftStore.getHomeDraft('liora', { workspaceId: 'ws-a' })).toBeUndefined()
      expect(draftStore.getHomeDraft('clair', { workspaceId: 'ws-a' })).toBe('给澄澄的窗前草稿')

      // 7. Existing formal session typing updates `sessionDraftIds` live for Drawer pencil badge
      currentSessionId = 's_formal_1'
      sessionSnap = { running: false, blank: false }
      inputSnap = { draft: '正式会话里的半句话', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(draftStore.hasSessionDraft('s_formal_1')).toBe(true)

      inputSnap = { draft: '', attachmentIds: [], phase: 'plain' }
      renderBridge()
      expect(draftStore.hasSessionDraft('s_formal_1')).toBe(false)

      draftStore.dispose()
    } finally {
      dom.cleanup()
    }
  })

  it('W-10: renders subtle pencil indicator beside timestamp on ApsisSessionDrawer rows with unsent drafts', () => {
    const nowMs = Date.UTC(2026, 11, 8, 15, 30, 0)
    const sessions: readonly NavigationSessionItem[] = [
      { id: 's_has_draft', title: 'Drafted Chat', agentId: 'liora', updatedAt: nowMs - 120_000, blank: false },
      { id: 's_clean', title: 'Clean Chat', agentId: 'liora', updatedAt: nowMs - 300_000, blank: false },
      { id: 's_blank_with_draft', title: 'downloads', agentId: 'liora', updatedAt: nowMs - 60_000, blank: true },
    ]
    const draftIds = new Set(['has_draft', 'blank_with_draft'])

    const html = renderToStaticMarkup(
      createElement(ApsisSessionDrawer, {
        sessions,
        activeCharacterId: 'liora',
        activeCharacterName: 'Liora',
        draftSessionIds: draftIds,
        nowMs,
        portalDialog: false,
        t: tZh,
      }),
    )

    expect(html).toContain('data-apsis-session-row="s_has_draft"')
    expect(html).toContain('data-has-draft="true"')
    expect(html).toContain('data-apsis-row-draft="true"')
    expect(html).toContain(tZh('drawer.draft.indicator'))
    // Clean row has no draft marker; blank row is excluded completely (W-24)
    expect(html).toContain('data-apsis-session-row="s_clean"')
    expect(html).not.toContain('s_blank_with_draft')
    expect((html.match(/data-apsis-row-draft="true"/g) ?? []).length).toBe(1)
  })

  it('W-10: persists Lounge group-chat drafts per room across room switches & full restart, shows room pencil badges, and clears on send/delete', async () => {
    const dom = createMinimalDom()
    try {
      const storage = createMemoryStorage()
      const store1 = createApsisDraftStore({ storage })
      const adapter = createMockLoungeAdapter({ scenario: 'active-chat' })
      const rooms = adapter.state.getSnapshot().rooms
      const roomA = rooms[0]!
      const roomB = rooms[1]!

      await act(async () => {
        dom.root.render(
          createElement(ApsisLoungePage, {
            adapter,
            draftStore: store1,
            t: tEn,
          }),
        )
        await Promise.resolve()
      })

      // Type draft in Room A
      const inputA = dom.container.querySelector('[data-testid="lounge-composer-input"]')!
      act(() => {
        dom.changeInputValue(inputA, 'Draft for Room Alpha')
      })
      expect(store1.getLoungeDraft(roomA.sessionId)).toBe('Draft for Room Alpha')
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomA.sessionId}"]`),
      ).not.toBeNull()

      // Switch to Room B and type a separate draft
      await act(async () => {
        dom.container.querySelector(`[data-testid="lounge-room-item-${roomB.sessionId}"]`)!.click()
        await Promise.resolve()
      })
      const inputB = dom.container.querySelector('[data-testid="lounge-composer-input"]')!
      expect(inputB.value).toBe('')
      act(() => {
        dom.changeInputValue(inputB, 'Draft for Room Beta')
      })
      expect(store1.getLoungeDraft(roomB.sessionId)).toBe('Draft for Room Beta')
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomA.sessionId}"]`),
      ).not.toBeNull()
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomB.sessionId}"]`),
      ).not.toBeNull()

      // Switch back to Room A -> restores Room A draft intact
      await act(async () => {
        dom.container.querySelector(`[data-testid="lounge-room-item-${roomA.sessionId}"]`)!.click()
        await Promise.resolve()
      })
      expect(dom.container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe(
        'Draft for Room Alpha',
      )

      // Unmount + dispose + create fresh store2 from same storage (simulates full app restart)
      act(() => {
        dom.root.render(null)
      })
      store1.dispose()

      const store2 = createApsisDraftStore({ storage })
      await act(async () => {
        dom.root.render(
          createElement(ApsisLoungePage, {
            adapter,
            draftStore: store2,
            t: tEn,
          }),
        )
        await Promise.resolve()
      })
      expect(dom.container.querySelector('[data-testid="lounge-composer-input"]')!.value).toBe(
        'Draft for Room Alpha',
      )
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomA.sessionId}"]`),
      ).not.toBeNull()
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomB.sessionId}"]`),
      ).not.toBeNull()

      // Send Room A message -> clears Room A draft & pencil while preserving Room B draft
      const sendBtn = dom.container.querySelector('[data-apsis-metal-send="true"] button')!
      await act(async () => {
        sendBtn.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(store2.getLoungeDraft(roomA.sessionId)).toBe('')
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomA.sessionId}"]`),
      ).toBeNull()
      expect(store2.getLoungeDraft(roomB.sessionId)).toBe('Draft for Room Beta')
      expect(
        dom.container.querySelector(`[data-testid="lounge-room-draft-${roomB.sessionId}"]`),
      ).not.toBeNull()

      // Switch to Room B, delete via room list action menu -> Room B's persisted draft is cleaned up
      await act(async () => {
        dom.container.querySelector(`[data-testid="lounge-room-item-${roomB.sessionId}"]`)!.click()
        await Promise.resolve()
      })
      const moreBtn = dom.container.querySelector(`[data-testid="lounge-room-more-${roomB.sessionId}"]`)
      expect(moreBtn).not.toBeNull()
      await act(async () => {
        moreBtn!.click()
        await Promise.resolve()
      })
      const deleteBtn = dom.doc.body.querySelector('[data-testid="lounge-room-action-delete"]')
      expect(deleteBtn).not.toBeNull()
      await act(async () => {
        deleteBtn!.click()
        await Promise.resolve()
      })
      expect(dom.container.querySelector('[data-testid="lounge-delete-confirm-modal"]')).toBeNull()
      const confirmModal = dom.doc.body.querySelector('[data-testid="lounge-delete-confirm-modal"]')
      expect(confirmModal).not.toBeNull()
      expect(confirmModal?.closest('[data-apsis-modal-portal="true"]')?.parentNode).toBe(dom.doc.body)
      const confirmButtons = confirmModal!.querySelectorAll('button')
      expect(confirmButtons.length).toBeGreaterThanOrEqual(2)
      const confirmDeleteBtn = confirmButtons[confirmButtons.length - 1]!
      await act(async () => {
        confirmDeleteBtn.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(store2.getLoungeDraft(roomB.sessionId)).toBe('')
      expect(store2.hasLoungeDraft(roomB.sessionId)).toBe(false)

      store2.dispose()
      adapter.dispose()
    } finally {
      dom.cleanup()
    }
  })

  it('W-10: syncs Star Atlas single-chat and Lounge drafts through shared ApsisDraftStore without clobbering DSH views', () => {
    const storage = createMemoryStorage()
    storage.setItem(
      `${DSH_CONVERSATION_STORAGE_PREFIX}s_atlas_1`,
      JSON.stringify({ draft: 'Started in Focus', view: 'trajectory', viewRequest: null }),
    )

    const store = createApsisDraftStore({ storage })
    expect(store.getSessionDraftText('s_atlas_1')).toBe('Started in Focus')
    expect(store.hasSessionDraft('s_atlas_1')).toBe(true)

    // Edit from Star Atlas floating window -> mirrors to DSH storage & preserves view preference
    store.setSessionDraft('s_atlas_1', 'Continued in Star Atlas')
    expect(store.getSessionDraftText('s_atlas_1')).toBe('Continued in Star Atlas')
    const raw = JSON.parse(storage.getItem(`${DSH_CONVERSATION_STORAGE_PREFIX}s_atlas_1`)!)
    expect(raw.draft).toBe('Continued in Star Atlas')
    expect(raw.view).toBe('trajectory')

    // Re-initialize store (simulated full restart) -> both single-chat & Lounge drafts survive
    store.setLoungeDraft('g_atlas_room', 'Group note from Atlas')
    store.dispose()

    const restarted = createApsisDraftStore({ storage })
    expect(restarted.getSessionDraftText('s_atlas_1')).toBe('Continued in Star Atlas')
    expect(restarted.hasSessionDraft('s_atlas_1')).toBe(true)
    expect(restarted.getLoungeDraft('g_atlas_room')).toBe('Group note from Atlas')
    expect(restarted.hasLoungeDraft('g_atlas_room')).toBe(true)

    // Clearing after send turns off both drawer & Lounge pencil indicators
    restarted.setSessionDraft('s_atlas_1', '')
    restarted.setLoungeDraft('g_atlas_room', '')
    expect(restarted.hasSessionDraft('s_atlas_1')).toBe(false)
    expect(restarted.hasLoungeDraft('g_atlas_room')).toBe(false)
    restarted.dispose()
  })
})
