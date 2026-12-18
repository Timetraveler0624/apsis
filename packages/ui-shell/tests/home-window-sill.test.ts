import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  createApsisStoreHooks,
  formatBackgroundTaskLabel,
  readApsisClients,
  resolveBackgroundActivityView,
  type ApsisAgentProfileSnapshotLike,
  type ApsisCoreInfraSnapshotLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisModePresetViewLike,
  type HostObservable,
} from '../src/client/chat/index.js'
import { aggregateSubagentsAndTasks } from '../src/client/wing/wing-model.js'
import {
  ApsisLeftRail,
  buildCharacterNavItems,
  formatSingleAvatarInitial,
  resolveCharacterPresence,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import {
  createApsisLayoutStore,
  resolveShellGeometry,
  type StorageLike,
} from '../src/client/shell/layout-store.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  ApsisWindowEnvironmentPopover,
  ApsisWindowSillHome,
  AWAY_LAST_SEEN_STORAGE_KEY,
  createApsisHeroFrameSlot,
  createApsisWindowSillHeroOptionsSlot,
  createWindowEnvironmentStore,
  DEFAULT_AWAY_LOOKBACK_MS,
  deriveAwaySummaryItems,
  formatRelativeAwayTime,
  resetDefaultWindowEnvironmentStoreForTest,
  WindowEnvironmentProvider,
} from '../src/client/home/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

function createMemoryStorage(initial?: Record<string, string>): StorageLike {
  const data = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => {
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
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      current = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
  }
}

/**
 * Minimal pure-Node interactive DOM harness matching `batch2-spatial.test.ts` so tests
 * run without jsdom while supporting React `createRoot`, portals, clicks, mouseover, and inputs.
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
    preventDefault(): void
    stopPropagation(): void
  }

  function createFakeEvent(
    type: string,
    init?: {
      bubbles?: boolean
      cancelable?: boolean
      key?: string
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
    return selector.split(',').some(part => matchSingleSelector(el, part))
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
          for (const fn of [...set]) fn(event)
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
    readonly style: Record<string, unknown> & {
      setProperty(k: string, v: string): void
      removeProperty(k: string): void
      getPropertyValue(k: string): string
    }
    private _value = ''
    files: unknown[] | null = null
    oninput: unknown = null
    onchange: unknown = null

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
      if (this.ownerDocument) this.ownerDocument.activeElement = this
    }
    attachEvent(): void {}
    detachEvent(): void {}
    click(): void {
      if (this.disabled) return
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    getBoundingClientRect() {
      return { left: 200, top: 120, width: 100, height: 32, right: 300, bottom: 152 }
    }
    get offsetWidth(): number {
      return 280
    }
    get offsetHeight(): number {
      return 220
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
      const localStorage = createMemoryStorage()
      this.hidden = false
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        localStorage,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        matchMedia: () => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
      }
    }

    hidden: boolean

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
  vi.useRealTimers()
  resetDefaultWindowEnvironmentStoreForTest()
})

describe('Batch 3 Wave 2 — Zero-Shift Window Sill Home, Custom Modes, Multi-Session Presence, Away Details & Env Popover', () => {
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

  const customPresets: readonly ApsisModePresetViewLike[] = [
    {
      presetId: 'custom-arch',
      modeKind: 'custom',
      name: 'Architecture Deep Reviewer',
      description: 'Read-only structural and concurrency audit',
    },
    {
      presetId: 'custom-translator',
      modeKind: 'custom',
      name: 'Bilingual Editor',
    },
    {
      presetId: 'custom-broken',
      modeKind: 'custom',
      name: 'Broken Preset',
      broken: 'missing prompt file',
    },
  ]

  it('keeps the primary control row strictly Mode + Memory with zero shift across all modes and puts Workspace in the composer sub-tray', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })
      const chars: readonly NavigationCharacterItem[] = [
        {
          agentId: 'a1',
          displayName: 'Alpha',
          presence: 'awake',
          activeSessionCount: 1,
          runningSessionCount: 0,
          latestSessionId: 's1',
        },
      ]

      for (const mode of ['chat', 'task', 'creator', 'custom'] as const) {
        act(() => {
          root.render(
            createElement(ApsisWindowSillHome, {
              characters: chars,
              activeAgentId: 'a1',
              modeKind: mode,
              activePresetId: mode === 'custom' ? 'custom-arch' : null,
              customPresets,
              workspaceLabel: 'Apsis/repo',
              memory: readyMemory,
              environmentStore: envStore,
              onSelectMode: vi.fn(),
              onSelectCustomPreset: vi.fn(),
              onSelectMemoryMode: vi.fn(),
              onOpenWorkspacePicker: vi.fn(),
              composerSlot: createElement('div', { 'data-mock-composer': 'true' }),
              t: tZh,
            }),
          )
        })

        const controlBar = container.querySelector('[data-apsis-home-controls="true"]')!
        expect(controlBar).not.toBeNull()
        // Control bar MUST contain ONLY Mode group + Memory group (2 direct children, NEVER workspace chip)
        expect(controlBar.childNodes).toHaveLength(2)
        expect(controlBar.querySelector('[data-apsis-home-mode-picker="true"]')).not.toBeNull()
        expect(controlBar.querySelector('[data-apsis-hero-memory="true"]')).not.toBeNull()
        expect(controlBar.querySelector('[data-apsis-home-workspace="true"]')).toBeNull()

        const subTray = container.querySelector('[data-apsis-home-subtray="true"]')!
        expect(subTray).not.toBeNull()
        const wsChip = subTray.querySelector('[data-apsis-home-workspace="true"]')
        if (mode === 'task' || mode === 'creator' || mode === 'custom') {
          expect(wsChip).not.toBeNull()
          expect(wsChip?.textContent).toContain('Apsis/repo')
        } else {
          expect(wsChip).toBeNull()
        }
      }

      act(() => {
        root.unmount()
      })
    })
  })

  it('opens Custom Mode popover with empty hint or selectable non-broken presets in both standalone and live hero options slot', async () => {
    await mountInteractiveAsync(async ({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const onSelectCustomPreset = vi.fn()
      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })

      // 1. Empty custom presets on a built-in mode -> hides empty `自定义 ▾` trigger (UX-1 clutter reduction)
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [],
            modeKind: 'chat',
            customPresets: [],
            memory: readyMemory,
            environmentStore: envStore,
            onSelectMode: vi.fn(),
            onSelectCustomPreset,
            t: tZh,
          }),
        )
      })

      expect(container.querySelector('[data-apsis-custom-mode-trigger="true"]')).toBeNull()

      // 1b. Empty custom presets while modeKind is explicitly `'custom'` -> still shows calm 1-line empty hint
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [],
            modeKind: 'custom',
            customPresets: [],
            memory: readyMemory,
            environmentStore: envStore,
            onSelectMode: vi.fn(),
            onSelectCustomPreset,
            t: tZh,
          }),
        )
      })
      act(() => {
        container.querySelector('[data-apsis-custom-mode-trigger="true"]')!.click()
      })
      const emptyPopover = doc.body.querySelector('[data-apsis-prism-popover="custom-mode"]')!
      expect(emptyPopover).not.toBeNull()
      expect(emptyPopover.querySelector('[data-apsis-custom-mode-empty="true"]')?.textContent).toBe(
        tZh('home.mode.customEmpty'),
      )

      // 2. Populated custom presets -> filters out broken presets and dispatches selected presetId
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [],
            modeKind: 'chat',
            customPresets,
            memory: readyMemory,
            environmentStore: envStore,
            onSelectMode: vi.fn(),
            onSelectCustomPreset,
            t: tZh,
          }),
        )
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="custom-mode"]')!
      expect(pop.querySelector('[data-apsis-custom-preset="custom-arch"]')).not.toBeNull()
      expect(pop.querySelector('[data-apsis-custom-preset="custom-translator"]')).not.toBeNull()
      expect(pop.querySelector('[data-apsis-custom-preset="custom-broken"]')).toBeNull()

      act(() => {
        pop.querySelector('[data-apsis-custom-preset="custom-arch"]')!.click()
      })
      expect(onSelectCustomPreset).toHaveBeenCalledWith('custom-arch')
      expect(doc.body.querySelector('[data-apsis-prism-popover="custom-mode"]')).toBeNull()

      // 3. Live DSH `conversation.hero.options` adapter passes selected custom presetId to `selectSessionMode`
      const selectSessionMode = vi.fn(async () => {})
      const agentsSnap: ApsisAgentProfileSnapshotLike = {
        defaultAgentId: 'a1',
        activeAgentId: 'a1',
        availablePresets: customPresets,
        profiles: [{ agentId: 'a1', displayName: 'Alpha' }],
      }
      const hooks = createApsisStoreHooks({
        agentProfile: { store: createStaticStore(agentsSnap), selectSessionMode },
        memory: { store: createStaticStore({ sessionModes: { s_blank: 'write' } }) },
      })
      const HeroOptions = createApsisWindowSillHeroOptionsSlot({
        hooks,
        getClients: () => ({
          agentProfile: { store: createStaticStore(agentsSnap), selectSessionMode },
          memory: {
            store: createStaticStore({ sessionModes: { s_blank: 'write' } }),
            setSessionMode: vi.fn(async () => {}),
          },
        }),
        resolveT: () => tEn,
      })

      act(() => {
        root.render(
          createElement(HeroOptions, {
            sessionId: 's_blank',
            useSession: sel => sel({ blank: true }),
          }),
        )
      })
      act(() => {
        container.querySelector('[data-apsis-custom-mode-trigger="true"]')!.click()
      })
      const livePop = doc.body.querySelector('[data-apsis-prism-popover="custom-mode"]')!
      expect(livePop).not.toBeNull()
      await act(async () => {
        livePop.querySelector('[data-apsis-custom-preset="custom-translator"]')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(selectSessionMode).toHaveBeenCalledWith('s_blank', 'custom-translator')

      act(() => {
        root.unmount()
      })
    })
  })

  it('controls all WindowEnvironmentStore axes in ApsisWindowEnvironmentPopover and clears §0.4 real-weather hint on recovery', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      let clockMs = 1_700_000_000_000
      const revokedUrls: string[] = []
      const envStore = createWindowEnvironmentStore({
        storage: createMemoryStorage(),
        now: () => clockMs,
        revokeObjectURL: url => revokedUrls.push(url),
      })

      let blobSeq = 0
      const createObjectURL = vi.fn(() => `blob:test-${++blobSeq}`)

      act(() => {
        root.render(
          createElement(ApsisWindowEnvironmentPopover, {
            environmentStore: envStore,
            createObjectURL,
            t: tZh,
          }),
        )
      })

      // Open popover
      act(() => {
        container.querySelector('[data-apsis-env-trigger="true"]')!.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="window-env"]')!
      expect(pop).not.toBeNull()

      // §0.4: No city configured -> `real` weather disabled + 1-line inline reason hint visible
      const realWeatherBtn = pop.querySelector('[data-apsis-env-weather="real"]')!
      expect(realWeatherBtn.disabled).toBe(true)
      expect(pop.querySelector('[data-apsis-env-real-weather-hint="true"]')?.textContent).toBe(
        tZh('home.env.realWeather.noCity'),
      )

      // Service error updates the inline hint
      act(() => {
        envStore.setRealWeatherFeed({ city: 'Shanghai', status: 'error' }, clockMs)
      })
      expect(pop.querySelector('[data-apsis-env-real-weather-hint="true"]')?.textContent).toBe(
        tZh('home.env.realWeather.serviceError'),
      )

      // Valid fresh feed recovers -> `real` enables AND hint vanishes completely
      act(() => {
        envStore.setRealWeatherFeed(
          { city: 'Shanghai', status: 'ok', weatherKind: 'clear', updatedAtMs: clockMs },
          clockMs,
        )
      })
      expect(pop.querySelector('[data-apsis-env-weather="real"]')!.disabled).toBe(false)
      expect(pop.querySelector('[data-apsis-env-real-weather-hint="true"]')).toBeNull()

      // Retired standalone rain-layer toggle and harbor preset are removed from the popover
      expect(pop.querySelector('[data-apsis-env-rain-toggle="true"]')).toBeNull()
      expect(pop.querySelector('[data-apsis-env-preset="harbor"]')).toBeNull()
      expect(pop.querySelector('[data-apsis-env-clarity="true"]')).not.toBeNull()

      // Switch Time, Weather, Quality, Density & Hide-empty
      act(() => {
        pop.querySelector('[data-apsis-env-time="noon"]')!.click()
        pop.querySelector('[data-apsis-env-weather="real"]')!.click()
        pop.querySelector('[data-apsis-env-quality="low"]')!.click()
        pop.querySelector('[data-apsis-env-density="airy"]')!.click()
        pop.querySelector('[data-apsis-env-hide-empty="true"]')!.click()
        envStore.setGlassClarity(1)
      })

      const s1 = envStore.getState().settings
      expect(s1.timeMode).toBe('noon')
      expect(envStore.getState().resolvedTimePhase).toBe('noon')
      expect(envStore.getState().resolvedTime).toBe('day')
      expect(s1.weatherMode).toBe('real')
      expect(s1.rainEnabled).toBe(true)
      expect(s1.backdropPresetId).toBe('city')
      expect(s1.glassClarity).toBe(1)
      expect(s1.qualityTier).toBe('low')
      expect(s1.foregroundDensity).toBe('airy')
      expect(s1.hideAwayWhenEmpty).toBe(true)

      // Switch to procedural & video modes cleanly
      act(() => {
        pop.querySelector('[data-apsis-env-source="procedural"]')!.click()
      })
      expect(envStore.getState().settings.backdropSource).toBe('procedural')

      act(() => {
        pop.querySelector('[data-apsis-env-source="video"]')!.click()
      })
      expect(envStore.getState().settings.backdropSource).toBe('video')
      expect(pop.querySelector('[data-apsis-env-video-controls="true"]')).not.toBeNull()

      // Custom video set & clear revokes owned blob URL
      act(() => {
        envStore.setCustomVideo('blob:test-video', 'rain_loop.webm', {
          ownsObjectUrl: true,
          activate: true,
        })
      })
      expect(pop.querySelector('[data-apsis-env-custom-video-name="true"]')?.textContent).toContain(
        'rain_loop.webm',
      )
      act(() => {
        pop.querySelector('[data-apsis-env-clear-video="true"]')!.click()
      })
      expect(revokedUrls).toContain('blob:test-video')

      // Reset restores defaults
      act(() => {
        pop.querySelector('[data-apsis-env-reset="true"]')!.click()
      })
      expect(envStore.getState().settings.timeMode).toBe('real')
      expect(envStore.getState().settings.weatherMode).toBe('shuffle')
      expect(envStore.getState().settings.rainEnabled).toBe(true)
      expect(envStore.getState().settings.glassClarity).toBe(0.85)
      expect(envStore.getState().settings.themeTintStrength).toBe(0.5)
      expect(envStore.getState().settings.dayLuminanceCeiling).toBe(0.85)
      expect(envStore.getState().settings.hideAwayWhenEmpty).toBe(false)

      act(() => {
        root.unmount()
      })
    })
  })

  it('elevates speaking Lounge characters to busy, sorts multi-session items, and opens multi-session popover cleanly', () => {
    const nowMs = 1_700_000_600_000
    const sessions: readonly NavigationSessionItem[] = [
      { id: 's_old', title: 'Older Chat', agentId: 'a1', updatedAt: nowMs - 600_000, running: false },
      { id: 's_pin', title: 'Pinned Note', agentId: 'a1', updatedAt: nowMs - 900_000, pinned: true },
      { id: 's_run', title: 'Live Task', agentId: 'a1', updatedAt: nowMs - 1_200_000, running: true },
      { id: 's_blank', title: '', agentId: 'a1', updatedAt: nowMs, blank: true },
      { id: 's_arch', title: 'Archived', agentId: 'a1', updatedAt: nowMs, archived: true },
    ]
    const groupChatSnap: ApsisGroupChatSnapshotLike = {
      groups: [
        {
          sessionId: 'g1',
          title: 'Lounge',
          memberAgentIds: ['a1', 'a2'],
          relay: { thinkingAgentId: 'a2', queuedAgentIds: [] },
        },
      ],
    }

    // Lounge speaking character elevates to `busy` even with zero direct sessions
    expect(
      resolveCharacterPresence('a2', [], null, null, {
        nowMs,
        groupChatSnapshot: groupChatSnap,
      }),
    ).toBe('busy')

    // Optional `apsisGroupChatClient` is safely extracted by `readApsisClients`
    const groupStore = createStaticStore(groupChatSnap)
    const bundle = readApsisClients({
      get: name => (name === 'apsisGroupChatClient' ? { store: groupStore } : undefined),
    })
    expect(bundle.groupChat?.store).toBe(groupStore)

    const characters = buildCharacterNavItems(
      [
        { agentId: 'a1', displayName: 'Alpha' },
        { agentId: 'a2', displayName: 'Beta' },
      ],
      sessions,
      null,
      null,
      { nowMs, groupChatSnapshot: groupChatSnap },
    )
    expect(characters[0]?.sessions?.map(s => s.id)).toEqual(['s_run', 's_pin', 's_old'])
    expect(characters[1]?.presence).toBe('busy')

    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const onSelectAgent = vi.fn()
      const onOpenSession = vi.fn()
      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })

      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters,
            activeAgentId: 'a1',
            environmentStore: envStore,
            onSelectAgent,
            onOpenSession,
            now: new Date(nowMs),
            t: tZh,
          }),
        )
      })

      // Direct card click still invokes onSelectAgent immediately
      act(() => {
        container.querySelector('[data-apsis-home-char="a2"]')!.click()
      })
      expect(onSelectAgent).toHaveBeenCalledWith('a2')

      // Multi-session count badge shows 3 and opens session list popover
      const badge = container.querySelector('[data-apsis-home-char-sessions="a1"]')!
      expect(badge).not.toBeNull()
      expect(badge.textContent).toBe('3')

      act(() => {
        badge.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="presence-sessions"]')!
      expect(pop).not.toBeNull()
      expect(pop.querySelector('[data-apsis-presence-session="s_run"]')).not.toBeNull()
      expect(pop.querySelector('[data-apsis-presence-session="s_pin"]')).not.toBeNull()
      expect(pop.querySelector('[data-apsis-presence-session="s_old"]')).not.toBeNull()

      // Clicking a session row jumps straight to that session
      act(() => {
        pop.querySelector('[data-apsis-presence-session="s_pin"]')!.click()
      })
      expect(onOpenSession).toHaveBeenCalledWith('s_pin')
      expect(doc.body.querySelector('[data-apsis-prism-popover="presence-sessions"]')).toBeNull()

      // Reopen & click "Start new chat"
      act(() => {
        badge.click()
      })
      act(() => {
        doc.body.querySelector('[data-apsis-presence-new-chat="a1"]')!.click()
      })
      expect(onSelectAgent).toHaveBeenCalledWith('a1')

      act(() => {
        root.unmount()
      })
    })
  })

  it('derives real Away items (dreaming count, finished tasks deduped, capped at 5), hides when empty by default, and opens actionable detail popover', () => {
    const nowMs = 1_700_000_600_000
    expect(formatRelativeAwayTime(nowMs - 20_000, tZh, nowMs)).toBe(tZh('home.away.time.justNow'))
    expect(formatRelativeAwayTime(nowMs - 5 * 60_000, tZh, nowMs)).toBe(
      tZh('home.away.time.minutesAgo', { count: 5 }),
    )
    expect(formatRelativeAwayTime(nowMs - 2 * 3_600_000, tZh, nowMs)).toBe(
      tZh('home.away.time.hoursAgo', { count: 2 }),
    )
    expect(formatRelativeAwayTime(nowMs - 3 * 86_400_000, tZh, nowMs)).toBe(
      tZh('home.away.time.daysAgo', { count: 3 }),
    )

    const memorySnap: ApsisMemorySnapshotLike = {
      agents: {
        a1: {
          soloAwaySummary: 'Indexed architecture notes',
          dreaming: {
            state: 'idle',
            lastCompletedAt: nowMs - 10 * 60_000,
            processedSessions: 3,
          },
          pendingGrowthProposals: [
            { id: 'gp1', title: 'Prefer concise diffs', summary: 'Observed across 4 reviews' },
          ],
        },
      },
    }
    const coreInfraSnap: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        runningTasks: [],
        queuedTasks: [],
        recentFinishedTasks: [
          // Should be deduplicated against a1's dreaming entry
          {
            id: 't_dream_dup',
            kind: 'memory.dreaming',
            label: 'Dreaming run',
            scopeKey: 'agent:a1',
            status: 'completed',
            finishedAt: nowMs - 9 * 60_000,
          },
          // Cancelled tasks are omitted
          {
            id: 't_cancel',
            kind: 'index',
            label: 'Cancelled scan',
            status: 'cancelled',
            finishedAt: nowMs - 8 * 60_000,
          },
          {
            id: 't_ok_1',
            kind: 'workspace.index',
            label: 'Build workspace symbol index',
            scopeKey: 'session:s_task_99',
            status: 'completed',
            finishedAt: nowMs - 4 * 60_000,
          },
          {
            id: 't_fail_1',
            kind: 'sync',
            label: 'Remote check',
            scopeKey: 'agent:a1',
            status: 'failed',
            finishedAt: nowMs - 2 * 60_000,
            errorMessage: 'Request timed out',
          },
          {
            id: 't_ok_overflow',
            kind: 'cleanup',
            label: 'Old cache sweep',
            status: 'completed',
            finishedAt: nowMs - 60 * 60_000,
          },
        ],
      },
    }

    const derived = deriveAwaySummaryItems(memorySnap, tZh, new Map([['a1', 'Alpha']]), {
      coreInfraSnapshot: coreInfraSnap,
      nowMs,
    })
    expect(derived).toHaveLength(5)
    expect(derived.map(i => i.id)).toEqual([
      'solo:a1',
      'dreaming-done:a1',
      'growth:a1',
      'task:t_fail_1',
      'task:t_ok_1',
    ])
    expect(derived[1]?.text).toBe(tZh('home.away.dreamingDoneWithCount', { count: 3 }))
    expect(derived[3]?.text).toBe(tZh('home.away.taskFailed', { label: 'Remote check' }))
    expect(derived[4]?.sessionId).toBe('s_task_99')

    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })
      const onOpenSession = vi.fn()
      const onOpenMemoryPanel = vi.fn(() => false)

      // 1. Empty state visible by default (`hideAwayWhenEmpty: false`)
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [],
            environmentStore: envStore,
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-apsis-away-empty="true"]')).not.toBeNull()

      // Flipping store toggles hides empty away strip & updates foreground density reactively
      act(() => {
        envStore.setHideAwayWhenEmpty(true)
        envStore.setForegroundDensity('airy')
      })
      expect(container.querySelector('[data-apsis-away-strip="true"]')).toBeNull()
      expect(
        container.querySelector('[data-apsis-window-sill-home="true"]')?.getAttribute('data-density'),
      ).toBe('airy')

      // 2. Non-empty actionable clicks: task with sessionId opens session directly; growth opens detail popover when memory panel isn't mounted
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [
              {
                agentId: 'a1',
                displayName: 'Alpha',
                presence: 'awake',
                activeSessionCount: 1,
                runningSessionCount: 0,
                latestSessionId: 's_latest_a1',
              },
            ],
            memorySnapshot: memorySnap,
            coreInfraSnapshot: coreInfraSnap,
            environmentStore: envStore,
            onOpenSession,
            onOpenMemoryPanel,
            now: new Date(nowMs),
            t: tZh,
          }),
        )
      })

      act(() => {
        container.querySelector('[data-apsis-away-id="task:t_ok_1"]')!.click()
      })
      expect(onOpenSession).toHaveBeenCalledWith('s_task_99')

      act(() => {
        container.querySelector('[data-apsis-away-id="growth:a1"]')!.click()
      })
      expect(onOpenMemoryPanel).toHaveBeenCalledWith({ agentId: 'a1', kind: 'growth' })
      const detailPop = doc.body.querySelector('[data-apsis-prism-popover="away-detail"]')!
      expect(detailPop).not.toBeNull()
      expect(detailPop.textContent).toContain('Prefer concise diffs')
      expect(detailPop.textContent).toContain('Observed across 4 reviews')

      act(() => {
        detailPop.querySelector('[data-apsis-away-open-session="s_latest_a1"]')!.click()
      })
      expect(onOpenSession).toHaveBeenCalledWith('s_latest_a1')

      // Also verify live HeroFrame passes `coreInfraSnapshot` & `groupChatSnapshot` through cleanly
      const hooks = createApsisStoreHooks({
        agentProfile: {
          store: createStaticStore({
            defaultAgentId: 'a1',
            profiles: [{ agentId: 'a1', displayName: 'Alpha' }],
          }),
        },
        memory: { store: createStaticStore(memorySnap) },
        coreInfra: { store: createStaticStore(coreInfraSnap) },
        groupChat: {
          store: createStaticStore({
            groups: [{ sessionId: 'g1', relay: { thinkingAgentId: 'a1' } }],
          }),
        },
      })
      const HeroFrame = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({}),
        awaySince: nowMs - DEFAULT_AWAY_LOOKBACK_MS,
        environmentStore: envStore,
        onOpenSession,
        resolveT: () => tZh,
      })

      act(() => {
        root.render(createElement(HeroFrame, { hero: true }, createElement('div', null, 'BODY')))
      })
      expect(
        container.querySelector('[data-apsis-home-char="a1"]')?.getAttribute('data-presence'),
      ).toBe('busy')
      expect(container.querySelector('[data-apsis-away-id="task:t_ok_1"]')).not.toBeNull()

      act(() => {
        root.unmount()
      })
    })
  })

  it('mounts homeBackgroundSlot and homeOverlaySlot strictly in home posture and unmounts cleanly in focus/page/atlas (§5)', () => {
    const storage = createMemoryStorage()
    const store = createApsisLayoutStore({
      initialWidth: 1360,
      initialPosture: 'home',
      spatialRailEnabled: true,
      storage,
    })

    const htmlHome = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        railContent: createElement('div', null, 'RAIL'),
        mainContent: createElement('div', null, 'MAIN'),
        homeBackgroundSlot: createElement('canvas', { 'data-rain-canvas': 'live' }),
        homeOverlaySlot: createElement('button', { 'data-env-trigger': 'live' }, 'Window'),
        t: tZh,
      }),
    )
    expect(htmlHome).toContain('data-apsis-slot="home-background"')
    expect(htmlHome).toContain('data-rain-canvas="live"')
    expect(htmlHome).toContain('data-apsis-slot="home-overlay"')
    expect(htmlHome).toContain('data-env-trigger="live"')

    for (const posture of ['focus', 'page', 'atlas'] as const) {
      store.setPosture(posture)
      const htmlOther = renderToStaticMarkup(
        createElement(ApsisShellView, {
          geometry: resolveShellGeometry(store.getState()),
          drawerOpen: false,
          railContent: createElement('div', null, 'RAIL'),
          mainContent: createElement('div', null, 'MAIN'),
          homeBackgroundSlot: createElement('canvas', { 'data-rain-canvas': 'live' }),
          homeOverlaySlot: createElement('button', { 'data-env-trigger': 'live' }, 'Window'),
          t: tZh,
        }),
      )
      expect(htmlOther).not.toContain('data-apsis-slot="home-background"')
      expect(htmlOther).not.toContain('data-rain-canvas="live"')
      expect(htmlOther).not.toContain('data-apsis-slot="home-overlay"')
      expect(htmlOther).not.toContain('data-env-trigger="live"')
    }
  })

  it('keeps Batch 3 CSS modules strictly inside @layer apsis-base with zero hardcoded visual literals', () => {
    const cssFiles = [
      'src/client/home/ApsisWindowSillHome.module.css',
      'src/client/home/ApsisWindowEnvironmentPopover.module.css',
      'src/client/shell/ApsisShellFrame.module.css',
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

describe('Batch 3 Review Regressions (#33: Shell, Presence, Away & Store Lifecycle)', () => {
  afterEach(() => {
    vi.useRealTimers()
    resetDefaultWindowEnvironmentStoreForTest()
  })

  it('#1 offsets top-right homeOverlayHost clear of [data-sidebar-right-expand] when rightbar is collapsed', () => {
    const store = createApsisLayoutStore({
      initialWidth: 1360,
      initialPosture: 'home',
      spatialRailEnabled: true,
      storage: createMemoryStorage(),
    })

    const htmlWithRightbar = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        mainContent: createElement('div', null, 'MAIN'),
        rightbarContent: createElement('div', null, 'RIGHTBAR'),
        homeOverlaySlot: createElement('button', { 'data-apsis-window-env-trigger': 'true' }, '窗景'),
        t: tZh,
      }),
    )
    expect(htmlWithRightbar).toContain('data-apsis-rightbar-mode="collapsed"')
    expect(htmlWithRightbar).toContain('data-apsis-has-rightbar="true"')

    const htmlWithoutRightbar = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        mainContent: createElement('div', null, 'MAIN'),
        homeOverlaySlot: createElement('button', { 'data-apsis-window-env-trigger': 'true' }, '窗景'),
        t: tZh,
      }),
    )
    expect(htmlWithoutRightbar).not.toContain('data-apsis-has-rightbar="true"')

    const frameCss = readFileSync(
      resolve(pkgRoot, 'src/client/shell/ApsisShellFrame.module.css'),
      'utf8',
    )
    expect(frameCss).toContain(".homeOverlayHost[data-apsis-home-expand-clearance='true']")
    expect(frameCss).not.toContain('.main:has(')
    expect(frameCss).toContain(
      ".app[data-apsis-rightbar-mode='collapsed'][data-apsis-has-rightbar='true'] .homeOverlayHost",
    )
    expect(frameCss).toContain(
      'right: calc(var(--apsis-head-pad-x) + var(--apsis-icon-btn) + var(--apsis-space-2))',
    )
  })

  it('#2 wires plugin-scoped WindowEnvironmentStore via WindowEnvironmentProvider and disposes Blob URLs on teardown', () => {
    const clientEntrySource = readFileSync(resolve(pkgRoot, 'src/client/index.tsx'), 'utf8')
    expect(clientEntrySource).toContain('const windowEnvironmentStore = createWindowEnvironmentStore()')
    expect(clientEntrySource).toContain('<WindowEnvironmentProvider store={windowEnvironmentStore}>')
    expect(clientEntrySource).toContain('<ApsisRainGlassCanvas')
    expect(clientEntrySource).toContain('environmentStore={environmentStore}')
    expect(clientEntrySource).toContain('active={isWindowBackdropActive}')
    expect(clientEntrySource).toContain("ambientMode={isHomePosture ? 'home' : 'focus'}")
    expect(clientEntrySource).toContain(
      '<ApsisWindowEnvironmentPopover environmentStore={environmentStore} t={t} />',
    )
    expect(clientEntrySource).toContain('environmentStore: windowEnvironmentStore')
    expect(clientEntrySource).toContain('windowEnvironmentStore.dispose()')

    // Verify runtime WindowEnvironmentProvider isolation + Blob URL revocation on dispose
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const revoked: string[] = []
      const scopedStore = createWindowEnvironmentStore({
        storage: createMemoryStorage(),
        revokeObjectURL: url => {
          revoked.push(url)
        },
      })

      act(() => {
        root.render(
          createElement(
            WindowEnvironmentProvider,
            { store: scopedStore },
            createElement(ApsisWindowEnvironmentPopover, {
              createObjectURL: () => 'blob:scoped-image-1',
              t: tZh,
            }),
            createElement(ApsisWindowSillHome, {
              characters: [],
              t: tZh,
            }),
          ),
        )
      })

      // Open popover and mutate store through context (no explicit environmentStore prop)
      act(() => {
        container.querySelector('[data-apsis-env-trigger="true"]')!.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="window-env"]')!
      expect(pop).not.toBeNull()

      const imgInput = pop.querySelector('input[data-apsis-env-image-input="true"]')!
      act(() => {
        ;(imgInput as unknown as { files: unknown[] }).files = [
          { name: 'scoped-night.png', type: 'image/png' },
        ]
        imgInput.dispatchEvent({
          type: 'change',
          bubbles: true,
          cancelable: false,
          defaultPrevented: false,
          propagationStopped: false,
          target: imgInput,
          currentTarget: imgInput,
          relatedTarget: null,
          preventDefault() {},
          stopPropagation() {},
        })
      })
      expect(scopedStore.getState().media.customImageUrl).toBe('blob:scoped-image-1')
      expect(revoked).toEqual([])

      act(() => {
        scopedStore.setForegroundDensity('airy')
      })
      expect(
        container.querySelector('[data-apsis-window-sill-home="true"]')?.getAttribute('data-density'),
      ).toBe('airy')

      act(() => {
        root.unmount()
      })
      scopedStore.dispose()
      expect(revoked).toEqual(['blob:scoped-image-1'])
      // Second dispose is idempotent and never leaks into the package singleton store
      scopedStore.dispose()
      expect(revoked).toEqual(['blob:scoped-image-1'])
    })
  })

  it('#3 illuminates only the active speaking group-chat member and never leaks group sessions onto the default single-chat character', () => {
    const profiles = [
      { agentId: 'a1', displayName: 'Alpha' },
      { agentId: 'a2', displayName: 'Beta' },
    ]
    const sessions: NavigationSessionItem[] = [
      // Lounge group chat session (must never fall back to default agent a1!)
      {
        id: 's_lounge_1',
        title: 'Midnight Lounge',
        updatedAt: 9_000,
        running: true,
        agentId: null,
      },
      // Idle group session where nobody is speaking
      {
        id: 's_lounge_idle',
        title: 'Quiet Lounge',
        updatedAt: 8_000,
        running: false,
        agentId: undefined,
      },
    ]
    const groupChatSnapshot: ApsisGroupChatSnapshotLike = {
      groups: [
        {
          sessionId: 's_lounge_1',
          title: 'Midnight Lounge',
          relay: { thinkingAgentId: 'a2' },
        },
        {
          sessionId: 's_lounge_idle',
          title: 'Quiet Lounge',
          relay: { thinkingAgentId: null },
        },
      ],
    }

    const items = buildCharacterNavItems(profiles, sessions, null, null, {
      agentsSnapshot: { defaultAgentId: 'a1', profiles },
      groupChatSnapshot,
    })

    const alpha = items.find(ch => ch.agentId === 'a1')!
    const beta = items.find(ch => ch.agentId === 'a2')!

    // Default single-chat character MUST NOT be lit up by any group session
    expect(alpha.presence).toBe('sleep')
    expect(alpha.activeSessionCount).toBe(0)
    expect(alpha.runningSessionCount).toBe(0)
    expect(alpha.latestSessionId).toBeNull()
    expect(alpha.sessions).toEqual([])

    // Speaking member MUST be busy and have the active Lounge session reachable in its popover
    expect(beta.presence).toBe('busy')
    expect(beta.activeSessionCount).toBe(1)
    expect(beta.runningSessionCount).toBe(1)
    expect(beta.latestSessionId).toBe('s_lounge_1')
    expect(beta.sessions?.map(s => s.id)).toEqual(['s_lounge_1'])
    expect(beta.sessions?.[0]?.running).toBe(true)

    // Verify clicking Beta opens popover with the Lounge group session directly clickable
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const onOpenSession = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: items,
            activeAgentId: 'a1',
            onOpenSession,
            now: new Date(10_000),
            t: tZh,
          }),
        )
      })

      act(() => {
        container.querySelector('[data-apsis-home-char-sessions="a2"]')!.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="presence-sessions"]')!
      expect(pop).not.toBeNull()
      expect(pop.textContent).toContain('Midnight Lounge')
      act(() => {
        pop.querySelector('[data-apsis-presence-session="s_lounge_1"]')!.click()
      })
      expect(onOpenSession).toHaveBeenCalledWith('s_lounge_1')

      act(() => {
        root.unmount()
      })
    })
  })

  it('#4 filters stale finished tasks by default 24h window, honors explicit awaySince, and persists away boundary on visibility hide/unmount', () => {
    const nowMs = 1_760_000_000_000
    const staleFinishedAt = nowMs - 45 * 24 * 60 * 60 * 1000
    const recentFinishedAt = nowMs - 2 * 60 * 60 * 1000
    const freshFinishedAt = nowMs - 5 * 60 * 1000

    const memorySnap: ApsisMemorySnapshotLike = {
      agents: {
        a1: {
          soloAwaySummary: 'Read architecture notes',
          dreaming: { state: 'idle', lastCompletedAt: nowMs - 3 * 60 * 60 * 1000, processedSessions: 2 },
          pendingGrowthProposals: [{ id: 'gp_1', summary: 'Keep diffs minimal' }],
        },
        a2: {
          dreaming: { state: 'running' },
        },
      },
    }
    const coreInfraSnap: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        recentFinishedTasks: [
          {
            id: 't_45d_old',
            kind: 'cron.report',
            label: 'Ancient task',
            status: 'completed',
            finishedAt: staleFinishedAt,
            scopeKey: 'agent:a1',
          },
          {
            id: 't_2h_ago',
            kind: 'cron.report',
            label: 'Two hours ago',
            status: 'completed',
            finishedAt: recentFinishedAt,
            scopeKey: 'agent:a1',
          },
          {
            id: 't_5m_ago',
            kind: 'cron.report',
            label: 'Five minutes ago',
            status: 'completed',
            finishedAt: freshFinishedAt,
            scopeKey: 'agent:a1',
          },
        ],
      },
    }

    // Default (no awaySince): 45-day-old task is excluded; 2h & 5m tasks remain
    const defaultItems = deriveAwaySummaryItems(memorySnap, tZh, new Map([['a1', 'Alpha']]), {
      coreInfraSnapshot: coreInfraSnap,
      nowMs,
      maxItems: 10,
    })
    expect(defaultItems.map(i => i.id)).not.toContain('task:t_45d_old')
    expect(defaultItems.map(i => i.id)).toContain('task:t_2h_ago')
    expect(defaultItems.map(i => i.id)).toContain('task:t_5m_ago')

    // Explicit awaySince = 30m ago: drops 3h completed dreaming & 2h task, preserves live running dreaming, solo, growth, & 5m task
    const scopedItems = deriveAwaySummaryItems(memorySnap, tZh, new Map([['a1', 'Alpha']]), {
      coreInfraSnapshot: coreInfraSnap,
      nowMs,
      awaySince: nowMs - 30 * 60 * 1000,
      maxItems: 10,
    })
    const scopedIds = scopedItems.map(i => i.id)
    expect(scopedIds).toContain('solo:a1')
    expect(scopedIds).toContain('growth:a1')
    expect(scopedIds).toContain('dreaming-live:a2')
    expect(scopedIds).toContain('task:t_5m_ago')
    expect(scopedIds).not.toContain('dreaming-done:a1')
    expect(scopedIds).not.toContain('task:t_2h_ago')
    expect(scopedIds).not.toContain('task:t_45d_old')

    // Live HeroFrame persists away boundary on visibilitychange hidden & unmount
    mountInteractive(({ doc, win, createFakeEvent }) => {
      vi.useFakeTimers()
      const baseNow = 1_760_000_000_000
      vi.setSystemTime(baseNow)

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const coreStore = createMutableStore<ApsisCoreInfraSnapshotLike>({
        scheduler: {
          recentFinishedTasks: [
            {
              id: 't_before_hide',
              kind: 'cron.check',
              label: 'Before hide',
              status: 'completed',
              finishedAt: baseNow - 10_000,
              scopeKey: 'agent:a1',
            },
          ],
        },
      })
      const hooks = createApsisStoreHooks({
        agentProfile: {
          store: createStaticStore({
            defaultAgentId: 'a1',
            profiles: [{ agentId: 'a1', displayName: 'Alpha' }],
          }),
        },
        coreInfra: { store: coreStore },
      })
      const HeroFrame = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({}),
        environmentStore: createWindowEnvironmentStore({ storage: createMemoryStorage() }),
        resolveT: () => tZh,
      })

      act(() => {
        root.render(createElement(HeroFrame, { hero: true }, createElement('div', null, 'BODY')))
      })
      expect(container.querySelector('[data-apsis-away-id="task:t_before_hide"]')).not.toBeNull()

      // Hide window -> persists awaySince = baseNow + 60_000 and filters prior task
      vi.setSystemTime(baseNow + 60_000)
      act(() => {
        doc.hidden = true
        doc.dispatchEvent(createFakeEvent('visibilitychange'))
      })
      const storage = win.localStorage as StorageLike
      expect(storage.getItem(AWAY_LAST_SEEN_STORAGE_KEY)).toBe(String(baseNow + 60_000))
      expect(container.querySelector('[data-apsis-away-id="task:t_before_hide"]')).toBeNull()

      // Task completed while away appears cleanly
      act(() => {
        coreStore.set({
          scheduler: {
            recentFinishedTasks: [
              {
                id: 't_before_hide',
                kind: 'cron.check',
                label: 'Before hide',
                status: 'completed',
                finishedAt: baseNow - 10_000,
                scopeKey: 'agent:a1',
              },
              {
                id: 't_while_hidden',
                kind: 'cron.check',
                label: 'During hide',
                status: 'completed',
                finishedAt: baseNow + 90_000,
                scopeKey: 'agent:a1',
              },
            ],
          },
        })
      })
      expect(container.querySelector('[data-apsis-away-id="task:t_while_hidden"]')).not.toBeNull()

      vi.setSystemTime(baseNow + 120_000)
      act(() => {
        root.unmount()
      })
      expect(storage.getItem(AWAY_LAST_SEEN_STORAGE_KEY)).toBe(String(baseNow + 120_000))
    })
  })

  it('#5 hides custom uploaded filename in ApsisWindowEnvironmentPopover when switching to a curated preset and falls back on clear', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })

      act(() => {
        root.render(
          createElement(ApsisWindowEnvironmentPopover, {
            environmentStore: envStore,
            createObjectURL: () => 'blob:custom-photo',
            t: tZh,
          }),
        )
      })

      act(() => {
        container.querySelector('[data-apsis-env-trigger="true"]')!.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="window-env"]')!
      const imgInput = pop.querySelector('input[data-apsis-env-image-input="true"]')!

      act(() => {
        ;(imgInput as unknown as { files: unknown[] }).files = [
          { name: 'rainy-tokyo.png', type: 'image/png' },
        ]
        imgInput.dispatchEvent({
          type: 'change',
          bubbles: true,
          cancelable: false,
          defaultPrevented: false,
          propagationStopped: false,
          target: imgInput,
          currentTarget: imgInput,
          relatedTarget: null,
          preventDefault() {},
          stopPropagation() {},
        })
      })
      expect(envStore.getState().settings.backdropPresetId).toBe('custom')
      expect(pop.querySelector('[data-apsis-env-custom-image-name="true"]')?.textContent).toContain(
        'rainy-tokyo.png',
      )

      // Clear custom image -> falls back to 'city' and hides custom filename caption immediately
      act(() => {
        pop.querySelector('[data-apsis-env-clear-image="true"]')!.click()
      })
      expect(envStore.getState().media.customImageUrl).toBeNull()
      expect(envStore.getState().settings.backdropPresetId).toBe('city')
      expect(pop.querySelector('[data-apsis-env-custom-image-name="true"]')).toBeNull()

      // Re-upload custom image, then clear again -> remains clean with 'city' fallback
      act(() => {
        ;(imgInput as unknown as { files: unknown[] }).files = [
          { name: 'city-custom.webp', type: 'image/webp' },
        ]
        imgInput.dispatchEvent({
          type: 'change',
          bubbles: true,
          cancelable: false,
          defaultPrevented: false,
          propagationStopped: false,
          target: imgInput,
          currentTarget: imgInput,
          relatedTarget: null,
          preventDefault() {},
          stopPropagation() {},
        })
      })
      expect(envStore.getState().settings.backdropPresetId).toBe('custom')
      expect(pop.querySelector('[data-apsis-env-custom-image-name="true"]')?.textContent).toContain(
        'city-custom.webp',
      )

      act(() => {
        pop.querySelector('[data-apsis-env-clear-image="true"]')!.click()
      })
      expect(envStore.getState().media.customImageUrl).toBeNull()
      expect(envStore.getState().settings.backdropPresetId).toBe('city')
      expect(pop.querySelector('[data-apsis-env-custom-image-name="true"]')).toBeNull()

      act(() => {
        root.unmount()
      })
      envStore.dispose()
    })
  })

  it('#6 updates Home Who\'s Home reactively when workspaces.list archives a session or navigationSessionsStore emits', () => {
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const recentTs = Date.now() - 10_000

      const sessionsStore = createMutableStore({
        byId: {
          s_home_live: {
            id: 's_home_live',
            title: 'Active Work',
            updatedAt: recentTs,
            running: false,
            blank: false,
          },
          s_home_second: {
            id: 's_home_second',
            title: 'Older Work',
            updatedAt: recentTs - 30_000,
            running: false,
            blank: false,
          },
        },
      })
      const workspacesStore = createMutableStore<{
        readonly archivedSessionIds?: readonly string[]
        readonly pinnedSessionIds?: readonly string[]
      }>({
        archivedSessionIds: [],
        pinnedSessionIds: [],
      })

      const hooks = createApsisStoreHooks({
        agentProfile: {
          store: createStaticStore({
            defaultAgentId: 'a1',
            profiles: [{ agentId: 'a1', displayName: 'Alpha' }],
          }),
        },
      })
      const fakeCtx = {
        get: (name: string) => {
          if (name === 'sessions') return { list: sessionsStore }
          if (name === 'workspaces') return { list: workspacesStore }
          return undefined
        },
      }
      const HeroFrame = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({}),
        environmentStore: createWindowEnvironmentStore({ storage: createMemoryStorage() }),
        ctx: fakeCtx,
        resolveT: () => tZh,
      })

      act(() => {
        root.render(createElement(HeroFrame, { hero: true }, createElement('div', null, 'BODY')))
      })
      expect(
        container.querySelector('[data-apsis-home-char="a1"]')?.getAttribute('data-presence'),
      ).toBe('awake')
      expect(
        container.querySelector('[data-apsis-home-char-sessions="a1"]')?.textContent,
      ).toBe('2')

      // Pinning the older session via workspaces.list updates order immediately
      act(() => {
        workspacesStore.set({ archivedSessionIds: [], pinnedSessionIds: ['s_home_second'] })
      })
      act(() => {
        container.querySelector('[data-apsis-home-char-sessions="a1"]')!.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="presence-sessions"]')!
      const orderedIds = pop
        .querySelectorAll('[data-apsis-presence-session]')
        .map(el => el.getAttribute('data-apsis-presence-session'))
      expect(orderedIds).toEqual(['s_home_second', 's_home_live'])

      // Archiving both sessions via workspaces.list MUST update Home immediately without touching sessions
      act(() => {
        workspacesStore.set({
          archivedSessionIds: ['s_home_live', 's_home_second'],
          pinnedSessionIds: [],
        })
      })
      expect(
        container.querySelector('[data-apsis-home-char="a1"]')?.getAttribute('data-presence'),
      ).toBe('sleep')
      expect(container.querySelector('[data-apsis-home-char-sessions="a1"]')).toBeNull()

      // Also verify reactive navigationSessionsStore bridge updates immediately
      const navSessionsStore = createMutableStore<readonly NavigationSessionItem[] | undefined>([
        { id: 's_bridged_1', title: 'Bridged Chat', agentId: 'a1', running: true, updatedAt: recentTs },
      ])
      const HeroFrameBridged = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({}),
        navigationSessionsStore: navSessionsStore,
        environmentStore: createWindowEnvironmentStore({ storage: createMemoryStorage() }),
        resolveT: () => tZh,
      })
      act(() => {
        root.render(
          createElement(HeroFrameBridged, { hero: true }, createElement('div', null, 'BODY')),
        )
      })
      expect(
        container.querySelector('[data-apsis-home-char="a1"]')?.getAttribute('data-presence'),
      ).toBe('busy')

      act(() => {
        navSessionsStore.set([])
      })
      expect(
        container.querySelector('[data-apsis-home-char="a1"]')?.getAttribute('data-presence'),
      ).toBe('sleep')

      act(() => {
        root.unmount()
      })
    })
  })

  it('#7 keeps presence count/reachability consistent on blank drafts and renders all 8 running sessions without a 6-item cap', () => {
    const profiles = [{ agentId: 'a1', displayName: 'Alpha' }]

    // 1. Lone blank draft produces count=0, latestSessionId=null, sessions=[]
    const blankOnly = buildCharacterNavItems(
      profiles,
      [{ id: 's_blank_draft', title: '', agentId: 'a1', blank: true, running: false, updatedAt: 100 }],
      null,
      null,
      { agentsSnapshot: { defaultAgentId: 'a1', profiles } },
    )
    expect(blankOnly[0]?.presence).toBe('sleep')
    expect(blankOnly[0]?.activeSessionCount).toBe(0)
    expect(blankOnly[0]?.latestSessionId).toBeNull()
    expect(blankOnly[0]?.sessions).toEqual([])

    // 2. 8 running sessions -> all 8 remain reachable in the popover (no `.slice(0, 6)`)
    const eightSessions: NavigationSessionItem[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `s_run_${idx + 1}`,
      title: `Running Session ${idx + 1}`,
      agentId: 'a1',
      running: true,
      updatedAt: 1_000 + idx * 100,
    }))
    const withEight = buildCharacterNavItems(profiles, eightSessions, null, null, {
      agentsSnapshot: { defaultAgentId: 'a1', profiles },
    })
    expect(withEight[0]?.activeSessionCount).toBe(8)
    expect(withEight[0]?.sessions).toHaveLength(8)

    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      const onOpenSession = vi.fn()

      // Even if a caller hands in a mismatched item with `sessions: []`, pill shows no bogus badge or dead open button
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [
              {
                agentId: 'a1',
                displayName: 'Alpha',
                presence: 'sleep',
                activeSessionCount: 1,
                runningSessionCount: 0,
                latestSessionId: 's_ghost',
                sessions: [],
              },
            ],
            onOpenSession,
            now: new Date(10_000),
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-apsis-home-char-sessions="a1"]')).toBeNull()

      // Render 8 running sessions -> count badge shows "8" & all 8 session buttons are present and clickable
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: withEight,
            onOpenSession,
            now: new Date(10_000),
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-apsis-home-char-sessions="a1"]')?.textContent).toBe('8')
      act(() => {
        container.querySelector('[data-apsis-home-char-sessions="a1"]')!.click()
      })
      const pop = doc.body.querySelector('[data-apsis-prism-popover="presence-sessions"]')!
      expect(pop).not.toBeNull()
      const sessionButtons = pop.querySelectorAll('[data-apsis-presence-session]')
      expect(sessionButtons).toHaveLength(8)

      act(() => {
        pop.querySelector('[data-apsis-presence-session="s_run_1"]')!.click()
      })
      expect(onOpenSession).toHaveBeenCalledWith('s_run_1')

      act(() => {
        root.unmount()
      })
    })
  })

  it('#8 deduplicates only completed dreaming tasks and never swallows failed dreaming background tasks', () => {
    const nowMs = 1_760_000_000_000
    const memorySnap: ApsisMemorySnapshotLike = {
      agents: {
        a1: {
          dreaming: {
            state: 'running',
            lastCompletedAt: nowMs - 20_000,
            processedSessions: 2,
          },
        },
      },
    }
    const coreInfraSnap: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        recentFinishedTasks: [
          {
            id: 't_dream_ok',
            kind: 'memory.dreaming',
            label: 'Dreaming sweep',
            status: 'completed',
            finishedAt: nowMs - 15_000,
            scopeKey: 'agent:a1',
          },
          {
            id: 't_dream_failed',
            kind: 'memory.dreaming',
            label: 'Dreaming consolidation',
            status: 'failed',
            errorMessage: 'Model timeout during consolidation',
            finishedAt: nowMs - 5_000,
            scopeKey: 'agent:a1',
          },
        ],
      },
    }

    const items = deriveAwaySummaryItems(memorySnap, tZh, new Map([['a1', 'Alpha']]), {
      coreInfraSnapshot: coreInfraSnap,
      nowMs,
    })

    expect(items.map(i => i.id)).toContain('dreaming-live:a1')
    expect(items.map(i => i.id)).not.toContain('task:t_dream_ok')
    expect(items.map(i => i.id)).toContain('task:t_dream_failed')
    const failedRow = items.find(i => i.id === 'task:t_dream_failed')
    expect(failedRow?.taskStatus).toBe('failed')
    expect(failedRow?.detail).toContain('Model timeout during consolidation')
  })

  it('#9 runs a cleanable 60s minute clock when now prop is omitted and creates zero timers when now is explicit', () => {
    mountInteractive(({ doc }) => {
      vi.useFakeTimers()
      const baseNow = 1_760_000_000_000
      vi.setSystemTime(baseNow)

      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      const coreInfraSnap: ApsisCoreInfraSnapshotLike = {
        scheduler: {
          recentFinishedTasks: [
            {
              id: 't_clock_1',
              kind: 'cron.ping',
              label: 'Clock check',
              status: 'completed',
              finishedAt: baseNow - 10_000,
              scopeKey: 'agent:a1',
            },
          ],
        },
      }
      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })

      // 1. Explicit `now` prop -> zero live timers created
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [],
            coreInfraSnapshot: coreInfraSnap,
            environmentStore: envStore,
            now: new Date(baseNow),
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-apsis-away-time="true"]')?.textContent).toBe(
        tZh('home.away.time.justNow'),
      )
      expect(vi.getTimerCount()).toBe(0)

      // 2. Omitted `now` prop -> advances "刚刚" -> "1 分钟前" after 60s, and clears interval on unmount
      act(() => {
        root.render(
          createElement(ApsisWindowSillHome, {
            characters: [],
            coreInfraSnapshot: coreInfraSnap,
            environmentStore: envStore,
            t: tZh,
          }),
        )
      })
      expect(container.querySelector('[data-apsis-away-time="true"]')?.textContent).toBe(
        tZh('home.away.time.justNow'),
      )
      expect(vi.getTimerCount()).toBeGreaterThan(0)

      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      expect(container.querySelector('[data-apsis-away-time="true"]')?.textContent).toBe(
        tZh('home.away.time.minutesAgo', { count: 1 }),
      )

      act(() => {
        root.unmount()
      })
      expect(vi.getTimerCount()).toBe(0)
      envStore.dispose()
    })
  })

  it('uses safe-center Hero scroll framing and unified --apsis-switch-* tokens in Window Environment popover', () => {
    const homeCss = readFileSync(
      resolve(pkgRoot, 'src', 'client', 'home', 'ApsisWindowSillHome.module.css'),
      'utf8',
    )
    expect(homeCss).toMatch(/\.heroFrameHoc\[data-hero='true'\]\s*\{[^}]*justify-content:\s*safe center;/u)
    expect(homeCss).toMatch(/\.heroFrameHoc\[data-hero='true'\]\s*\{[^}]*overflow-y:\s*auto;/u)

    const envCss = readFileSync(
      resolve(pkgRoot, 'src', 'client', 'home', 'ApsisWindowEnvironmentPopover.module.css'),
      'utf8',
    )
    expect(envCss).toContain('width: var(--apsis-switch-w);')
    expect(envCss).toContain('height: var(--apsis-switch-h);')
    expect(envCss).toContain('background: var(--apsis-switch-track-off);')
    expect(envCss).toContain('background: var(--apsis-switch-track-on);')
    expect(envCss).toContain('box-shadow: var(--apsis-switch-ring-on);')
    expect(envCss).toContain('background: var(--apsis-switch-thumb-on);')
    expect(envCss).toContain('width: var(--apsis-switch-thumb-press-w);')
    expect(envCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*width:\s*var\(--apsis-switch-thumb\);/u)
  })

  it('applies Clair aesthetic audit: responsive greeting clamp, de-carded Away strip, Hero chat placeholder attrs, neutral non-warning tokens, and 1-char avatar initials', () => {
    const tokensCss = readFileSync(resolve(pkgRoot, 'src', 'styles', 'tokens.css'), 'utf8')
    expect(tokensCss).toMatch(/--apsis-home-greeting-size:\s+clamp\(32px,\s*2\.2vw,\s*44px\);/u)
    expect(tokensCss).toMatch(/--apsis-hero-chat-placeholder:\s*"";/u)
    expect(tokensCss).toMatch(/--apsis-mem-readonly-fill:\s+var\(--apsis-fill-2\);/u)
    expect(tokensCss).toMatch(/--apsis-mem-readonly-ink:\s+var\(--apsis-text-dim\);/u)
    expect(tokensCss).toMatch(/--apsis-lounge-exp-fill:\s+var\(--apsis-fill-2\);/u)
    expect(tokensCss).toMatch(/--apsis-lounge-exp-ink:\s+var\(--apsis-text-muted\);/u)

    const homeCss = readFileSync(
      resolve(pkgRoot, 'src', 'client', 'home', 'ApsisWindowSillHome.module.css'),
      'utf8',
    )
    const awayCardRule = homeCss.match(/\.awayCard\s*\{([^}]*)\}/u)?.[1] ?? ''
    expect(awayCardRule).toContain('background: transparent;')
    expect(awayCardRule).toContain('box-shadow: none;')
    expect(awayCardRule).toContain('border: 0;')
    expect(awayCardRule).not.toContain('backdrop-filter')
    expect(awayCardRule).not.toContain('--apsis-home-card-fill')
    expect(homeCss).not.toMatch(/@supports not[^}]*\.awayCard/u)

    // Unified single-character avatar initials (1 CJK / uppercase Latin / emoji; never 2 chars)
    expect(formatSingleAvatarInitial('Assistant', 'AS')).toBe('A')
    expect(formatSingleAvatarInitial('Assistant', 'As')).toBe('A')
    expect(formatSingleAvatarInitial('assistant')).toBe('A')
    expect(formatSingleAvatarInitial('Alex Reviewer')).toBe('A')
    expect(formatSingleAvatarInitial('洛洛', '洛洛')).toBe('洛')
    expect(formatSingleAvatarInitial('Clair', '✨')).toBe('✨')
    expect(formatSingleAvatarInitial('Clair', 'https://example.com/a.png')).toBe('C')
    expect(formatSingleAvatarInitial('   ')).toBe('?')

    const characters: NavigationCharacterItem[] = [
      {
        agentId: 'a_as',
        displayName: 'assistant',
        avatar: 'AS',
        presence: 'awake',
        sessionCount: 1,
        runningSessionCount: 0,
        latestUpdatedAt: 1000,
      },
      {
        agentId: 'a_luo',
        displayName: '洛洛',
        avatar: '洛洛',
        presence: 'awake',
        sessionCount: 1,
        runningSessionCount: 0,
        latestUpdatedAt: 900,
      },
    ]

    const homeMarkup = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        characters,
        activeAgentId: 'a_as',
        modeKind: 'chat',
        t: tZh,
      }),
    )
    expect(homeMarkup).toContain(`data-apsis-chat-placeholder="${tZh('home.composer.placeholderChat')}"`)
    expect(homeMarkup).toContain('<span aria-hidden="true">A</span>')
    expect(homeMarkup).toContain('<span aria-hidden="true">洛</span>')
    expect(homeMarkup).not.toContain('<span aria-hidden="true">AS</span>')
    expect(homeMarkup).not.toContain('<span aria-hidden="true">洛洛</span>')

    const railMarkup = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        characters,
        activeView: 'home',
        t: tZh,
      }),
    )
    expect(railMarkup).toContain('>A<')
    expect(railMarkup).toContain('>洛<')
    expect(railMarkup).not.toContain('>AS<')
    expect(railMarkup).not.toContain('>洛洛<')

    // Live HeroFrame exposes data-apsis-hero-mode & localized chat placeholder in Hero and clears in Active
    mountInteractive(({ doc }) => {
      const container = doc.createElement('div')
      doc.body.appendChild(container)
      const agentsStore = createMutableStore<ApsisAgentProfileSnapshotLike>({
        profiles: [{ agentId: 'a1', displayName: 'Liora', defaultMode: 'chat' }],
        activeAgentId: 'a1',
        sessions: {
          s1: { sessionId: 's1', agentId: 'a1', presetId: null, modeKind: 'chat', locked: false },
        },
      })
      const memoryStore = createStaticStore<ApsisMemorySnapshotLike>({})
      const hooks = createApsisStoreHooks({
        agentProfile: { store: agentsStore },
        memory: { store: memoryStore },
      })
      const envStore = createWindowEnvironmentStore({ storage: createMemoryStorage() })
      const HeroFrame = createApsisHeroFrameSlot({
        hooks,
        getClients: () => ({}),
        resolveT: () => tEn,
        environmentStore: envStore,
        getActiveSessionId: () => 's1',
      })

      const root = createRoot(container as unknown as Element)
      act(() => {
        root.render(
          createElement(HeroFrame, { hero: true, sessionId: 's1' }, createElement('div', null, 'composer')),
        )
      })
      const frameEl = container.querySelector('[data-apsis-hero-frame="true"]')!
      expect(frameEl.getAttribute('data-apsis-hero-mode')).toBe('chat')
      expect(frameEl.getAttribute('data-apsis-chat-placeholder')).toBe(
        tEn('home.composer.placeholderChat'),
      )

      // Switching session mode to task updates data-apsis-hero-mode immediately
      act(() => {
        agentsStore.set({
          profiles: [{ agentId: 'a1', displayName: 'Liora', defaultMode: 'chat' }],
          activeAgentId: 'a1',
          sessions: {
            s1: { sessionId: 's1', agentId: 'a1', presetId: null, modeKind: 'task', locked: false },
          },
        })
      })
      expect(frameEl.getAttribute('data-apsis-hero-mode')).toBe('task')

      // Transitioning hero -> false clears hero mode & chat placeholder attributes
      act(() => {
        root.render(
          createElement(HeroFrame, { hero: false, sessionId: 's1' }, createElement('div', null, 'chat')),
        )
      })
      expect(frameEl.getAttribute('data-apsis-hero-mode')).toBeNull()
      expect(frameEl.getAttribute('data-apsis-chat-placeholder')).toBeNull()

      act(() => {
        root.unmount()
      })
      envStore.dispose()
    })
  })

  it('[M0] silences internal housekeeping tasks & zero-update dreaming on Home/Header/Presence/Wing and localizes known task failures', () => {
    const nowMs = 1_760_000_000_000
    const memorySnap: ApsisMemorySnapshotLike = {
      agents: {
        // 0 processed sessions -> MUST stay silent on Home
        a_empty: {
          dreaming: {
            state: 'idle',
            lastCompletedAt: nowMs - 30_000,
            processedSessions: 0,
          },
        },
        // Scanned 2 chitchat sessions with 0 memory updates -> MUST stay silent on Home
        a_noop: {
          dreaming: {
            state: 'idle',
            lastCompletedAt: nowMs - 20_000,
            processedSessions: 2,
            updatedItemsCount: 0,
          },
        },
        // Real productive Dreaming -> MUST surface cleanly on Home
        a_prod: {
          dreaming: {
            state: 'idle',
            lastCompletedAt: nowMs - 10_000,
            processedSessions: 2,
            updatedItemsCount: 3,
          },
        },
      },
    }
    const coreInfraSnap: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        runningTasks: [
          {
            id: 'run_norm',
            kind: 'memory:normalize-tags',
            label: 'Persist manual edits & item IDs for default',
            scopeKey: 'agent:a_empty',
            visibility: 'internal',
          },
          {
            id: 'run_handoff_legacy',
            kind: 'memory:handoff',
            label: 'Refresh HANDOFF.md for session abcd1234',
            scopeKey: 'agent:a_noop',
          },
        ],
        queuedTasks: [
          {
            id: 'q_custom_internal',
            kind: 'custom:housekeeping',
            label: 'Internal GC sweep',
            visibility: 'internal',
          },
        ],
        recentFinishedTasks: [
          // Exact screenshot offender (with and without explicit visibility)
          {
            id: 't_norm_tags',
            kind: 'memory:normalize-tags',
            label: 'Persist manual edits & item IDs for default',
            scopeKey: 'agent:a_empty',
            status: 'completed',
            finishedAt: nowMs - 60_000,
          },
          {
            id: 't_handoff_done',
            kind: 'memory:handoff',
            label: 'Refresh HANDOFF.md for session 12345678',
            scopeKey: 'agent:a_empty',
            visibility: 'internal',
            status: 'completed',
            finishedAt: nowMs - 55_000,
          },
          {
            id: 't_remember_done',
            kind: 'memory:remember',
            label: 'Persist active memory item for default',
            scopeKey: 'agent:a_empty',
            visibility: 'internal',
            status: 'completed',
            finishedAt: nowMs - 50_000,
          },
          {
            id: 't_internal_failed',
            kind: 'memory:normalize-tags',
            label: 'Persist manual edits & item IDs for default',
            scopeKey: 'agent:a_empty',
            visibility: 'internal',
            status: 'failed',
            errorMessage: 'Transient lock',
            finishedAt: nowMs - 45_000,
          },
          // Completed dreaming for a_noop MUST NOT leak through raw scheduler list even though view.dreaming stayed quiet
          {
            id: 't_dream_noop_done',
            kind: 'memory:dreaming',
            label: 'Dreaming consolidation for a_noop',
            scopeKey: 'agent:a_noop',
            visibility: 'user',
            status: 'completed',
            finishedAt: nowMs - 19_000,
          },
          // Failed dreaming MUST still surface with clean natural Chinese label (not raw English)
          {
            id: 't_dream_fail',
            kind: 'memory:dreaming',
            label: 'Dreaming consolidation for a_prod',
            scopeKey: 'agent:a_prod',
            visibility: 'user',
            status: 'failed',
            errorMessage: 'API key expired',
            finishedAt: nowMs - 5_000,
          },
        ],
      },
    }

    const derived = deriveAwaySummaryItems(
      memorySnap,
      tZh,
      new Map([
        ['a_empty', 'Assistant'],
        ['a_noop', '顾舟'],
        ['a_prod', '林屿'],
      ]),
      { coreInfraSnapshot: coreInfraSnap, nowMs, maxItems: 10 },
    )

    expect(derived.map(i => i.id)).toEqual(['dreaming-done:a_prod', 'task:t_dream_fail'])
    expect(derived[0]?.text).toBe(tZh('home.away.dreamingDoneWithCount', { count: 2 }))
    expect(derived[1]?.text).toBe(
      tZh('home.away.taskFailed', { label: tZh('settings.budget.category.memoryDreaming') }),
    )
    expect(derived[1]?.text).not.toContain('Dreaming consolidation')
    expect(derived[1]?.detail).toBe('API key expired')

    // Header pill must ignore internal running/queued tasks
    const bgView = resolveBackgroundActivityView(coreInfraSnap, memorySnap, 'a_empty')
    expect(bgView.isActive).toBe(false)
    expect(bgView.runningCount).toBe(0)
    expect(bgView.queuedCount).toBe(0)

    // Character presence must not flicker to 'solo' from internal housekeeping tasks
    expect(resolveCharacterPresence('a_empty', [], memorySnap, coreInfraSnap, { nowMs })).toBe('sleep')
    expect(resolveCharacterPresence('a_noop', [], memorySnap, coreInfraSnap, { nowMs })).toBe('sleep')

    // Wing background tasks must omit internal housekeeping tasks
    const wingTasks = aggregateSubagentsAndTasks({
      sessionId: 's_1',
      sessions: [],
      coreInfraSnapshot: coreInfraSnap,
      memorySnapshot: memorySnap,
      agentId: 'a_empty',
    })
    expect(wingTasks).toEqual([])

    // Known machine task kinds localize cleanly for ops/failure views
    expect(
      formatBackgroundTaskLabel(
        { kind: 'memory:normalize-tags', label: 'Persist manual edits & item IDs for default' },
        tZh,
      ),
    ).toBe(tZh('settings.budget.taskKind.memoryNormalizeTags'))
    expect(
      formatBackgroundTaskLabel(
        { kind: 'memory:handoff', label: 'Refresh HANDOFF.md for session abcd1234' },
        tEn,
      ),
    ).toBe(tEn('settings.budget.taskKind.memoryHandoff'))
  })

  it('W-30: renders the 2-choice no-workspace unlock strip on empty cold-start hero', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        variant: 'framed',
        characters: [],
        noWorkspaceEmptyState: true,
        onQuickStartChat: () => {},
        onPickWorkspaceFolder: () => {},
        t: tZh,
      }),
    )
    expect(html).toContain('data-apsis-empty-workspace-guide="true"')
    expect(html).toContain('data-apsis-quick-start-chat="true"')
    expect(html).toContain('data-apsis-pick-workspace="true"')
    expect(html).toContain(tZh('home.noWorkspace.quickChat'))
    expect(html).toContain(tZh('home.noWorkspace.pickFolder'))
  })
})
