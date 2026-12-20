import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const styleMock = vi.hoisted(() => ({
  activeCount: 0,
  mountCalls: 0,
  disposeCalls: 0,
  reset() {
    this.activeCount = 0
    this.mountCalls = 0
    this.disposeCalls = 0
  },
}))

vi.mock('virtual:apsis-styles', () => ({
  apsisStyles: [],
  registerStyle: () => undefined,
  mountApsisStyles: () => {
    styleMock.mountCalls += 1
    styleMock.activeCount += 1
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      styleMock.disposeCalls += 1
      styleMock.activeCount = Math.max(0, styleMock.activeCount - 1)
    }
  },
}))

import {
  APSIS_BROWSER_TAB_ID,
  APSIS_BROWSER_TAB_KIND,
  INITIAL_BROWSER_PREVIEW_STATE,
  LOCALE_DICTS,
  LOCALE_NS,
  acquireBrowserPreviewStyles,
  apply,
  createBrowserTranslator,
  fetchBrowserSnapshot,
  forceReleaseBrowserPreviewStyles,
  normalizeInputUrl,
  parseBrowserSseEvent,
  postBrowserAction,
  reduceBrowserPreviewState,
  registerBrowserPreviewTab,
  scaleCanvasPointerCoords,
} from '../src/client/index.js'
import {
  BROWSER_API_PATHS,
  type BrowserFrameEvent,
  type BrowserPublicSnapshot,
} from '../src/types.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = join(THIS_DIR, '..')

const EXPECTED_CONFIG_FIELDS = [
  'enabled',
  'defaultHeadless',
  'idleTimeoutMinutes',
  'viewportWidth',
  'viewportHeight',
  'executablePath',
  'customCdpUrl',
] as const

function makeSnapshot(overrides: Partial<BrowserPublicSnapshot> = {}): BrowserPublicSnapshot {
  return {
    status: 'running',
    mode: 'headless',
    enabled: true,
    activeTabId: 'tab-1',
    url: 'https://example.com/',
    title: 'Example Domain',
    viewport: { width: 1280, height: 800 },
    tabs: [
      { id: 'tab-1', title: 'Example Domain', url: 'https://example.com/', active: true },
    ],
    pausedForHuman: false,
    pauseReason: null,
    idleTimeoutMs: 15 * 60_000,
    idleExpiresAt: Date.now() + 15 * 60_000,
    customCdpConfigured: false,
    executableLabel: 'Chrome',
    lastFrameSeq: 0,
    lastActivityAt: Date.now(),
    error: null,
    ...overrides,
  }
}

describe('@apsis-ai/browser client i18n & manifest contracts', () => {
  it('maintains strict zh/en symmetry and exact 7 Config fields.* pairs with zero orphans', () => {
    expect(LOCALE_NS).toBe('apsis.browser')
    const zhKeys = Object.keys(LOCALE_DICTS.zh).sort()
    const enKeys = Object.keys(LOCALE_DICTS.en).sort()
    expect(zhKeys).toEqual(enKeys)

    for (const key of zhKeys) {
      expect(LOCALE_DICTS.zh[key as keyof typeof LOCALE_DICTS.zh].trim().length).toBeGreaterThan(0)
      expect(LOCALE_DICTS.en[key as keyof typeof LOCALE_DICTS.en].trim().length).toBeGreaterThan(0)
    }

    const expectedFieldKeys = EXPECTED_CONFIG_FIELDS.flatMap(name => [
      `fields.${name}`,
      `fields.${name}.hint`,
    ]).sort()
    const registeredFieldKeys = zhKeys.filter(k => k.startsWith('fields.'))
    expect(registeredFieldKeys).toEqual(expectedFieldKeys)
  })

  it('ships neutral bilingual package manifest locales in locale/{zh,en}.json', () => {
    for (const file of ['zh.json', 'en.json'] as const) {
      const parsed = JSON.parse(readFileSync(join(PKG_DIR, 'locale', file), 'utf8')) as {
        meta?: { title?: string; description?: string }
      }
      expect(parsed.meta?.title?.trim().length).toBeGreaterThan(0)
      expect(parsed.meta?.description?.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('@apsis-ai/browser preview helpers (coordinate scaling, SSE & actions)', () => {
  it('scales pointer coordinates accurately across letterboxed image rects and clamps bounds', () => {
    const rect = { left: 100, top: 50, width: 640, height: 400 }

    expect(
      scaleCanvasPointerCoords({
        clientX: 420,
        clientY: 250,
        rect,
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
    ).toEqual({ x: 640, y: 400 })

    // Clamps outside rect boundaries
    expect(
      scaleCanvasPointerCoords({
        clientX: 40,
        clientY: 999,
        rect,
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
    ).toEqual({ x: 0, y: 800 })

    // Rejects degenerate zero-sized rects
    expect(
      scaleCanvasPointerCoords({
        clientX: 100,
        clientY: 100,
        rect: { left: 0, top: 0, width: 0, height: 400 },
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
    ).toBeNull()
  })

  it('normalizes user address bar URLs cleanly', () => {
    expect(normalizeInputUrl('  example.com/docs  ')).toBe('https://example.com/docs')
    expect(normalizeInputUrl('http://localhost:3000')).toBe('http://localhost:3000')
    expect(normalizeInputUrl('about:blank')).toBe('about:blank')
    expect(normalizeInputUrl('   ')).toBe('')
  })

  it('parses SSE payloads safely and enforces monotonic frame sequencing & idle frame reset', () => {
    const runningSnap = makeSnapshot({ status: 'running' })
    const idleSnap = makeSnapshot({ status: 'idle', tabs: [], activeTabId: null, url: '', title: '' })
    const frame2: BrowserFrameEvent = {
      seq: 2,
      mime: 'image/jpeg',
      data: 'ZmFrZS0y',
      width: 1280,
      height: 800,
      ts: 200,
    }
    const staleFrame1: BrowserFrameEvent = {
      seq: 1,
      mime: 'image/jpeg',
      data: 'ZmFrZS0x',
      width: 1280,
      height: 800,
      ts: 100,
    }

    expect(parseBrowserSseEvent('snapshot', JSON.stringify(runningSnap))).toEqual({
      type: 'snapshot',
      data: runningSnap,
    })
    expect(
      parseBrowserSseEvent('message', JSON.stringify({ type: 'frame', data: frame2 })),
    ).toEqual({
      type: 'frame',
      data: frame2,
    })
    expect(parseBrowserSseEvent('frame', '{not-json')).toBeNull()

    let state = INITIAL_BROWSER_PREVIEW_STATE
    state = reduceBrowserPreviewState(state, { type: 'snapshot', snapshot: runningSnap })
    state = reduceBrowserPreviewState(state, { type: 'frame', frame: frame2 })
    expect(state.frame?.seq).toBe(2)

    // Out-of-order stale frame is ignored
    state = reduceBrowserPreviewState(state, { type: 'frame', frame: staleFrame1 })
    expect(state.frame?.seq).toBe(2)

    // Action error preserves snapshot while exposing error message
    state = reduceBrowserPreviewState(state, {
      type: 'actionResponse',
      response: { ok: false, error: 'Blocked internal URL' },
    })
    expect(state.error).toBe('Blocked internal URL')
    expect(state.snapshot?.status).toBe('running')

    // Transitioning back to idle clears stale screenshot frame
    state = reduceBrowserPreviewState(state, { type: 'snapshot', snapshot: idleSnap })
    expect(state.snapshot?.status).toBe('idle')
    expect(state.frame).toBeNull()
    expect(state.error).toBeNull()
  })

  it('fetches snapshots and posts actions with same-origin credentials and handles non-JSON errors', async () => {
    const snap = makeSnapshot({ pausedForHuman: true, status: 'paused_for_human' })
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, init })
      if (url === BROWSER_API_PATHS.snapshot) {
        return new Response(JSON.stringify(snap), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (init?.body === JSON.stringify({ action: 'handback' })) {
        return new Response(
          JSON.stringify({ ok: true, snapshot: makeSnapshot({ pausedForHuman: false }) }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      })
    }

    const snapRes = await fetchBrowserSnapshot({ fetchFn: mockFetch })
    expect(snapRes.ok).toBe(true)
    expect(snapRes.snapshot?.status).toBe('paused_for_human')
    expect(calls[0]?.init?.credentials).toBe('same-origin')

    const handbackRes = await postBrowserAction({ action: 'handback' }, { fetchFn: mockFetch })
    expect(handbackRes.ok).toBe(true)
    expect(handbackRes.snapshot?.pausedForHuman).toBe(false)

    const gatewayErrRes = await postBrowserAction({ action: 'close' }, { fetchFn: mockFetch })
    expect(gatewayErrRes.ok).toBe(false)
    expect(gatewayErrRes.error).toBe('HTTP 502')
  })
})

describe('@apsis-ai/browser client plugin apply() & right-sidebar lifecycle', () => {
  beforeEach(() => {
    forceReleaseBrowserPreviewStyles()
    styleMock.reset()
  })

  it('activates and disposes cleanly under minimal i18n-contract sandbox mockCtx with 0 eager <style> mounts', () => {
    let registeredNs: string | undefined
    let registeredDicts: Record<string, Record<string, string>> | undefined
    let localeDisposedCount = 0
    const effectDisposers: Array<() => void> = []

    const minimalCtx = {
      get: () => undefined,
      provide: () => undefined,
      inject: () => undefined,
      effect(fn: () => (() => void) | void) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effectDisposers.push(cleanup)
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      slots: {
        provideRoot: () => undefined,
        inject: () => () => undefined,
        register: () => () => undefined,
      },
      locale: {
        register(ns: string, dicts: Record<string, Record<string, string>>) {
          registeredNs = ns
          registeredDicts = dicts
          return () => {
            localeDisposedCount += 1
          }
        },
        bind(ns: string) {
          return (key: string) => registeredDicts?.en?.[key] ?? `${ns}:${key}`
        },
      },
      configForms: {
        get: () => ({
          subscribe: () => () => undefined,
          getSnapshot: () => ({ value: {} }),
          set: async () => undefined,
        }),
      },
      remote: {},
    }

    const dispose = apply(minimalCtx as never)
    expect(registeredNs).toBe(LOCALE_NS)
    expect(registeredDicts).toEqual(LOCALE_DICTS)
    // E2E invariant: boot-time apply() MUST inject 0 <style> nodes until BrowserPreviewTab renders
    expect(styleMock.mountCalls).toBe(0)
    expect(styleMock.activeCount).toBe(0)

    // Both direct disposer and effect disposers running must remain idempotent
    dispose()
    for (const d of effectDisposers.reverse()) d()
    expect(localeDisposedCount).toBe(1)
  })

  it('lazily mounts styles on BrowserPreviewTab mount/unmount with refcounting and force-cleans on plugin dispose', async () => {
    // 1. Direct refcount contract (0 -> 1 -> 2 -> 1 -> 0 + idempotent release)
    expect(styleMock.mountCalls).toBe(0)
    expect(styleMock.activeCount).toBe(0)

    const releaseA = acquireBrowserPreviewStyles()
    expect(styleMock.mountCalls).toBe(1)
    expect(styleMock.activeCount).toBe(1)

    const releaseB = acquireBrowserPreviewStyles()
    expect(styleMock.mountCalls).toBe(1)
    expect(styleMock.activeCount).toBe(1)

    releaseA()
    releaseA() // idempotent
    expect(styleMock.activeCount).toBe(1)
    expect(styleMock.disposeCalls).toBe(0)

    releaseB()
    expect(styleMock.activeCount).toBe(0)
    expect(styleMock.disposeCalls).toBe(1)

    // 2. Plugin dispose force-cleans any lingering mounted style
    const effectDisposers: Array<() => void> = []
    const pluginCtx = {
      locale: { register: () => () => undefined },
      effect(fn: () => (() => void) | void) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effectDisposers.push(cleanup)
        return () => undefined
      },
      inject: () => undefined,
    }
    const disposePlugin = apply(pluginCtx as never)
    expect(styleMock.mountCalls).toBe(1) // still 0 eager mounts from apply()

    acquireBrowserPreviewStyles()
    expect(styleMock.activeCount).toBe(1)

    for (const d of effectDisposers.reverse()) d()
    disposePlugin()
    expect(styleMock.activeCount).toBe(0)

    // 3. Real BrowserPreviewTab render + useEffect mount/unmount lifecycle
    styleMock.reset()
    const effectCallbacks: Array<() => void | (() => void)> = []
    vi.resetModules()
    vi.doMock('react', () => ({
      useState: <T,>(initial: T) => [initial, () => undefined],
      useRef: <T,>(initial: T) => ({ current: initial }),
      useEffect: (cb: () => void | (() => void)) => {
        effectCallbacks.push(cb)
      },
    }))
    try {
      const mod = await import('../src/client/BrowserPreviewTab.js')
      mod.BrowserPreviewTab({
        fetchFn: async () =>
          new Response(JSON.stringify(makeSnapshot({ status: 'idle' })), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      // Before effects commit: 0 styles mounted
      expect(styleMock.mountCalls).toBe(0)
      expect(styleMock.activeCount).toBe(0)

      // Commit mount effects: mounts stylesheet exactly once
      const cleanups = effectCallbacks
        .map(cb => cb())
        .filter((fn): fn is () => void => typeof fn === 'function')
      expect(styleMock.mountCalls).toBe(1)
      expect(styleMock.activeCount).toBe(1)

      // Unmount component: removes stylesheet cleanly
      for (const cleanup of cleanups) cleanup()
      expect(styleMock.activeCount).toBe(0)
      expect(styleMock.disposeCalls).toBe(1)
    } finally {
      vi.doUnmock('react')
      vi.resetModules()
    }
  })

  it('defensively reads services through .get() first and never crashes on strict Cordis proxies', () => {
    const registeredIds: string[] = []
    const services: Record<string, unknown> = {
      sidebarRight: { mounted: { getSnapshot: () => undefined } },
      sidebarRightTabs: {
        register(def: { id: string }) {
          registeredIds.push(def.id)
          return () => undefined
        },
      },
      slots: {
        register: () => () => undefined,
      },
    }

    const strictCordisProxy = new Proxy(
      {
        get(key: string) {
          return services[key]
        },
      },
      {
        get(target, prop, receiver) {
          if (prop === 'get') return Reflect.get(target, prop, receiver)
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      },
    )

    const disposeA = registerBrowserPreviewTab(strictCordisProxy as never, () =>
      createBrowserTranslator(undefined, 'zh'),
    )
    expect(registeredIds).toEqual([APSIS_BROWSER_TAB_ID])
    expect(() => disposeA()).not.toThrow()

    // Even a throwing proxy without `.get()` degrades cleanly to a no-op disposer
    const throwingProxyNoGet = new Proxy(
      {},
      {
        get(_target, prop) {
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      },
    )
    const disposeB = registerBrowserPreviewTab(throwingProxyNoGet as never, () =>
      createBrowserTranslator(undefined, 'zh'),
    )
    expect(() => disposeB()).not.toThrow()
  })

  it('registers two-stage right-sidebar tab and closes open apsis-browser tabs BEFORE unregistering on dispose', () => {
    const lifecycleOrder: string[] = []
    const closedTabs: Array<{ sessionId?: string; tabId: string }> = []
    let registeredDef: Record<string, unknown> | undefined
    const registeredSlots: Array<Record<string, unknown>> = []
    const scopeDisposers: Array<() => void> = []

    const sidebarRight = {
      mounted: { getSnapshot: () => 'sess-1' },
      openTabs: {
        getSnapshot: () => [
          { sessionId: 'sess-1', tabId: 'tab-browser-1', kind: APSIS_BROWSER_TAB_KIND },
          { sessionId: 'sess-1', tabId: 'tab-other', kind: 'apsis-context' },
          { sessionId: 'sess-2', tabId: 'tab-browser-2', kind: APSIS_BROWSER_TAB_KIND },
        ],
      },
      closeIn(sessionId: string, tabId: string) {
        lifecycleOrder.push(`close:${sessionId}:${tabId}`)
        closedTabs.push({ sessionId, tabId })
      },
    }

    const sidebarRightTabs = {
      register(def: Record<string, unknown>) {
        registeredDef = def
        return () => {
          lifecycleOrder.push('unregister:tab-def')
        }
      },
    }

    const slots = {
      inject(slotName: string, cb: () => () => void) {
        expect(['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']).toContain(slotName)
        const undo = cb()
        return () => {
          undo()
          lifecycleOrder.push('unregister:slot-inject')
        }
      },
      register(opts: Record<string, unknown>) {
        registeredSlots.push(opts)
        return () => {
          lifecycleOrder.push('unregister:slot')
        }
      },
    }

    const fullCtx = {
      locale: {
        register: () => () => lifecycleOrder.push('unregister:locale'),
        bind: () => (key: string) => LOCALE_DICTS.zh[key as keyof typeof LOCALE_DICTS.zh] ?? key,
      },
      effect(fn: () => (() => void) | void) {
        const cleanup = fn()
        if (typeof cleanup === 'function') scopeDisposers.push(cleanup)
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      inject(deps: string[], cb: (scope: unknown) => void) {
        expect(deps).toEqual(['sidebarRight', 'sidebarRightTabs', 'slots'])
        cb({
          sidebarRight,
          sidebarRightTabs,
          slots,
          effect(fn: () => (() => void) | void) {
            const cleanup = fn()
            if (typeof cleanup === 'function') scopeDisposers.push(cleanup)
            return () => {
              if (typeof cleanup === 'function') cleanup()
            }
          },
        })
        return () => undefined
      },
    }

    const dispose = apply(fullCtx as never)

    expect(registeredDef?.id).toBe(APSIS_BROWSER_TAB_ID)
    expect(registeredDef?.kind).toBe(APSIS_BROWSER_TAB_KIND)
    expect(registeredDef?.priority).toBe('extension')
    expect((registeredDef?.title as () => string)()).toBe(LOCALE_DICTS.zh['tab.title'])

    expect(registeredSlots).toEqual([
      {
        name: 'sidebar.right.pane.tab',
        key: APSIS_BROWSER_TAB_ID,
        locale: LOCALE_NS,
      },
      {
        name: 'sidebar.right.pane.tab.title',
        key: APSIS_BROWSER_TAB_ID,
        locale: LOCALE_NS,
      },
    ])

    // Simulate Cordis fiber teardown (reverse order of registered effects)
    for (const d of scopeDisposers.reverse()) d()
    dispose()

    expect(closedTabs).toEqual([
      { sessionId: 'sess-1', tabId: 'tab-browser-1' },
      { sessionId: 'sess-2', tabId: 'tab-browser-2' },
    ])
    // Open `apsis-browser` tabs MUST close before unregistering slot and tab definition
    const firstUnregisterIdx = lifecycleOrder.findIndex(item => item.startsWith('unregister:'))
    const lastCloseIdx = lifecycleOrder.reduce(
      (acc, item, idx) => (item.startsWith('close:') ? idx : acc),
      -1,
    )
    expect(lastCloseIdx).toBeGreaterThanOrEqual(0)
    expect(firstUnregisterIdx).toBeGreaterThan(lastCloseIdx)
  })

  it('re-localizes tab title dynamically and passes locale-reactive translator to BrowserPreviewTabSlot on zh <-> en switch', () => {
    let activeLocale: 'zh' | 'en' = 'zh'
    let registeredDef: Record<string, unknown> | undefined
    const listeners = new Set<() => void>()

    const fullCtx = {
      locale: {
        getLocale: () => ({ active: activeLocale }),
        subscribe(fn: () => void) {
          listeners.add(fn)
          return () => {
            listeners.delete(fn)
          }
        },
        register: () => () => undefined,
        bind: () => (key: string) =>
          LOCALE_DICTS[activeLocale][key as keyof typeof LOCALE_DICTS.zh] ?? key,
      },
      effect: () => () => undefined,
      inject(_deps: string[], cb: (scope: unknown) => void) {
        cb({
          sidebarRight: { mounted: { getSnapshot: () => undefined } },
          sidebarRightTabs: {
            register(def: Record<string, unknown>) {
              registeredDef = def
              return () => undefined
            },
          },
          slots: {
            register: () => () => undefined,
          },
          effect: () => () => undefined,
        })
        return () => undefined
      },
    }

    const dispose = apply(fullCtx as never)
    expect((registeredDef?.title as () => string)()).toBe(LOCALE_DICTS.zh['tab.title'])

    // Live switch to English updates tab title immediately without reload
    activeLocale = 'en'
    expect((registeredDef?.title as () => string)()).toBe(LOCALE_DICTS.en['tab.title'])

    dispose()
  })

  it('UX-4 R2-E: normalizes local dev hosts & keyword searches cleanly and exposes error/nav/zoom locale parity', () => {
    expect(normalizeInputUrl('localhost:5173/demo')).toBe('http://localhost:5173/demo')
    expect(normalizeInputUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(normalizeInputUrl('apsis browser guide')).toBe(
      'https://www.bing.com/search?q=apsis%20browser%20guide',
    )
    expect(normalizeInputUrl('example.org')).toBe('https://example.org')
    // P2-14: IDN, IPv6, intranet host:port, and explicit URL paths containing spaces navigate directly (not Bing)
    expect(normalizeInputUrl('例子.中国')).toMatch(/^https:\/\/xn--/i)
    expect(normalizeInputUrl('[2001:db8::1]:8080/path')).toBe('http://[2001:db8::1]:8080/path')
    expect(normalizeInputUrl('intranet:8080/project')).toBe('http://intranet:8080/project')
    expect(normalizeInputUrl('localhost:1234/a b')).toBe('http://localhost:1234/a%20b')
    expect(normalizeInputUrl('v1.2')).toBe('https://www.bing.com/search?q=v1.2')
    // R2-02: Explicit schemes (both `://` and bare `scheme:`) NEVER leak to Bing or `https://`;
    // IPv4-mapped IPv6, ideographic dots & Indic combining-mark TLDs parse directly;
    // host:port, prose (`Note: ...`), and search operators (`site:github.com apsis`) stay accurate.
    expect(normalizeInputUrl('file:///C:/workspace/test.html')).toBe('file:///C:/workspace/test.html')
    expect(normalizeInputUrl('file:/C:/workspace/test.html')).toBe('file:/C:/workspace/test.html')
    expect(normalizeInputUrl('https:/example.org/private?draft=1')).toBe('https:/example.org/private?draft=1')
    expect(normalizeInputUrl('http:/intranet/staff')).toBe('http:/intranet/staff')
    expect(normalizeInputUrl('data:text/plain,meeting-notes')).toBe('data:text/plain,meeting-notes')
    expect(normalizeInputUrl('data:text/plain,secret notes')).toBe('data:text/plain,secret notes')
    expect(normalizeInputUrl('data: text/plain,meeting notes')).toBe('data: text/plain,meeting notes')
    expect(normalizeInputUrl('mailto:person@example.org')).toBe('mailto:person@example.org')
    expect(normalizeInputUrl('javascript:alert(1)')).toBe('javascript:alert(1)')
    expect(normalizeInputUrl('javascript: 1 + 2')).toBe('javascript: 1 + 2')
    expect(normalizeInputUrl('sms:90000?body=hello')).toBe('sms:90000?body=hello')
    expect(normalizeInputUrl('sms:12345?body=hello')).toBe('sms:12345?body=hello')
    expect(normalizeInputUrl('chrome:settings')).toBe('chrome:settings')
    expect(normalizeInputUrl('Note: hello world')).toBe(
      'https://www.bing.com/search?q=Note%3A%20hello%20world',
    )
    expect(normalizeInputUrl('site:github.com apsis')).toBe(
      'https://www.bing.com/search?q=site%3Agithub.com%20apsis',
    )
    expect(normalizeInputUrl('site:github.com')).toBe(
      'https://www.bing.com/search?q=site%3Agithub.com',
    )
    expect(normalizeInputUrl('filetype:pdf')).toBe(
      'https://www.bing.com/search?q=filetype%3Apdf',
    )
    expect(normalizeInputUrl('https://intranet:65536/docs')).toBe('https://intranet:65536/docs')
    expect(normalizeInputUrl('[::ffff:192.0.2.1]:8080/a')).toBe('http://[::ffff:c000:201]:8080/a')
    expect(normalizeInputUrl('例子。中国/abc')).toMatch(/^https:\/\/xn--.*\/abc$/i)
    expect(normalizeInputUrl('example.भारत/project')).toMatch(/^https:\/\/example\.xn--.*\/project$/i)

    // Error snapshot preserves error message without resetting status to idle
    const errSnap = makeSnapshot({ status: 'error', error: 'Chromium executable not found' })
    const reduced = reduceBrowserPreviewState(INITIAL_BROWSER_PREVIEW_STATE, {
      type: 'snapshot',
      snapshot: errSnap,
    })
    expect(reduced.snapshot?.status).toBe('error')
    expect(reduced.error).toBe('Chromium executable not found')

    // Ensure zh/en dictionaries stay strictly 1:1 on all new R2-E keys
    expect(Object.keys(LOCALE_DICTS.zh).sort()).toEqual(Object.keys(LOCALE_DICTS.en).sort())
  })
})
