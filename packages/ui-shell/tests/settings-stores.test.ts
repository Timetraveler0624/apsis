import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  hasExplicitSessionMemoryMode,
  resolveSessionMemoryView,
  type ApsisCoreInfraClientLike,
  type ApsisCoreInfraSnapshotLike,
  type ApsisMemoryClientLike,
  type ApsisMemorySnapshotLike,
  type ApsisWebProvidersClientLike,
  type ApsisWebProvidersSnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import { createWindowEnvironmentStore } from '../src/client/home/rain/environment-store.js'
import { APSIS_SHELL_EN, APSIS_SHELL_ZH } from '../src/client/i18n.js'
import { resetMotionLevelForTest } from '../src/client/motion/springEngine.js'
import type { StorageLike } from '../src/client/shell/layout-store.js'
import { APSIS_THEME_ATTRIBUTE } from '../src/client/theme/theme-presenter.js'
import {
  APSIS_MONO_FONT_PRESETS,
  APSIS_SANS_FONT_PRESETS,
  APSIS_STARTUP_HANDLED_SESSION_KEY,
  APSIS_STARTUP_LANDING_STORAGE_KEY,
  APSIS_THEME_CATALOG,
  APSIS_THEME_STORAGE_KEY,
  APSIS_TYPOGRAPHY_STORAGE_KEY,
  APSIS_WEATHER_ENDPOINT,
  APSIS_WEATHER_SSE_TOPIC,
  BODY_FONT_SIZE_OVERRIDE_VAR,
  CODE_FONT_SIZE_OVERRIDE_VAR,
  createAppearanceStore,
  createLiveSettingsAdapter,
  createMockSettingsAdapter,
  createWeatherClient,
  DEFAULT_APSIS_TYPOGRAPHY,
  FONT_MONO_OVERRIDE_VAR,
  FONT_SANS_OVERRIDE_VAR,
  peekShouldRedirectStartupToHome,
  sanitizeCustomFontFamilyList,
  shouldRedirectStartupToHome,
  type ApsisDesktopBridgeLike,
  type ApsisThemeId,
  type LiveSettingsContextLike,
  type MockSettingsScenario,
  type RealWeatherServerState,
} from '../src/client/settings/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const tokensCssPath = resolve(__dirname, '..', 'src', 'styles', 'tokens.css')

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

function createThrowingStorage(): StorageLike {
  return {
    getItem() {
      throw new Error('SecurityError: storage denied')
    },
    setItem() {
      throw new Error('SecurityError: storage denied')
    },
  }
}

function createFakeDocument(initialThemeAttr?: string) {
  const attrs = new Map<string, string>()
  if (initialThemeAttr !== undefined) {
    attrs.set(APSIS_THEME_ATTRIBUTE, initialThemeAttr)
  }
  const styles = new Map<string, string>()
  const priorities = new Map<string, string>()
  const documentElement = {
    attrs,
    styles,
    priorities,
    hasAttribute(name: string) {
      return attrs.has(name)
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value)
    },
    removeAttribute(name: string) {
      attrs.delete(name)
    },
    style: {
      setProperty(name: string, value: string, priority = '') {
        styles.set(name, value)
        if (priority) {
          priorities.set(name, priority)
        } else {
          priorities.delete(name)
        }
      },
      removeProperty(name: string) {
        const prev = styles.get(name) ?? ''
        styles.delete(name)
        priorities.delete(name)
        return prev
      },
      getPropertyValue(name: string) {
        return styles.get(name) ?? ''
      },
      getPropertyPriority(name: string) {
        return priorities.get(name) ?? ''
      },
    },
  }
  return {
    doc: { documentElement } as unknown as Document,
    documentElement,
    attrs,
    styles,
    priorities,
  }
}

function createTestObservable<T>(initial: T): HostObservable<T> & {
  set(next: T): void
  listenerCount(): number
} {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    listenerCount: () => listeners.size,
  }
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  resetMotionLevelForTest()
})

// ---------------------------------------------------------------------------
// 1. Themes, tokens.css & bilingual dictionary integrity
// ---------------------------------------------------------------------------

describe('appearance-store themes, persistence, dispose cleanup & tokens.css', () => {
  it('exposes all 10 themes (6 soft, 4 deep) backed by tokens.css and bilingual i18n keys', () => {
    expect(APSIS_THEME_CATALOG).toHaveLength(10)
    expect(APSIS_THEME_CATALOG.filter(t => t.group === 'soft')).toHaveLength(6)
    expect(APSIS_THEME_CATALOG.filter(t => t.group === 'deep')).toHaveLength(4)

    const tokensCss = readFileSync(tokensCssPath, 'utf8')
    expect(tokensCss).toContain('[data-apsis-theme="nord"]')
    expect(tokensCss).toContain('--apsis-font-sans-override')
    expect(tokensCss).toContain('--apsis-font-mono-override')
    expect(tokensCss).toContain('--apsis-body-font-size-override')
    expect(tokensCss).toContain('--apsis-code-font-size-override')
    expect(tokensCss).toContain('--apsis-settings-page-max-w')
    expect(tokensCss).toContain('--apsis-settings-nav-w')
    expect(tokensCss).toContain('--apsis-swatch-h')
    expect(tokensCss).toContain('--apsis-progress-h')

    for (const theme of APSIS_THEME_CATALOG) {
      expect(APSIS_SHELL_ZH[theme.labelKey]).toBeTruthy()
      expect(APSIS_SHELL_EN[theme.labelKey]).toBeTruthy()
      expect(APSIS_SHELL_ZH[theme.descKey]).toBeTruthy()
      expect(APSIS_SHELL_EN[theme.descKey]).toBeTruthy()
      expect(tokensCss).toContain(`[data-apsis-theme="${theme.id}"]`)
    }
  })

  it('cycles all 10 themes, persists selection, notifies callback, and leaves zero DOM residue on dispose()', () => {
    const storage = createMemoryStorage()
    const dom = createFakeDocument()
    const onThemeApplied = vi.fn()

    const store = createAppearanceStore({
      storage,
      doc: dom.doc,
      onThemeApplied,
    })

    expect(store.getState().themeId).toBe('nord')
    expect(dom.attrs.get(APSIS_THEME_ATTRIBUTE)).toBe('nord')
    expect(onThemeApplied).toHaveBeenCalledWith('nord')

    const allIds = APSIS_THEME_CATALOG.map(item => item.id)
    for (const id of allIds.slice(1)) {
      store.setThemeId(id)
      expect(store.getState().themeId).toBe(id)
      expect(dom.attrs.get(APSIS_THEME_ATTRIBUTE)).toBe(id)
      expect(storage.data.get(APSIS_THEME_STORAGE_KEY)).toBe(id)
    }

    // Re-mounting reads persisted theme ('ink-teal')
    const store2 = createAppearanceStore({ storage, doc: createFakeDocument().doc })
    expect(store2.getState().themeId).toBe('ink-teal')
    store2.dispose()

    // Disposing first store removes data-apsis-theme cleanly since none existed prior
    store.dispose()
    expect(dom.attrs.has(APSIS_THEME_ATTRIBUTE)).toBe(false)

    // Subsequent writes after dispose are no-ops
    store.setThemeId('night')
    expect(dom.attrs.has(APSIS_THEME_ATTRIBUTE)).toBe(false)
  })

  it('restores pre-existing data-apsis-theme attribute on dispose and handles throwing storage gracefully', () => {
    const dom = createFakeDocument('slate-teal')
    const store = createAppearanceStore({
      storage: createThrowingStorage(),
      doc: dom.doc,
    })
    expect(store.getState().themeId).toBe('nord')
    expect(dom.attrs.get(APSIS_THEME_ATTRIBUTE)).toBe('nord')

    store.setThemeId('blue-hour')
    expect(dom.attrs.get(APSIS_THEME_ATTRIBUTE)).toBe('blue-hour')

    store.dispose()
    expect(dom.attrs.get(APSIS_THEME_ATTRIBUTE)).toBe('slate-teal')
  })
})

// ---------------------------------------------------------------------------
// 2. Typography CSS vars, DSH theme mirror & queryLocalFonts()
// ---------------------------------------------------------------------------

describe('appearance-store typography & queryLocalFonts', () => {
  it('applies font stacks and sizes via root CSS vars, mirrors to ctx.theme, and cleans up on dispose()', () => {
    const storage = createMemoryStorage()
    const dom = createFakeDocument()
    const setFontFamily = vi.fn()
    const setFontSize = vi.fn()

    expect(APSIS_SANS_FONT_PRESETS.length).toBe(11)
    expect(APSIS_MONO_FONT_PRESETS.length).toBe(7)

    const store = createAppearanceStore({
      storage,
      doc: dom.doc,
      themeMirror: { setFontFamily, setFontSize },
    })

    // Defaults leave override CSS vars unset
    expect(dom.styles.size).toBe(0)
    expect(store.getState().typography).toEqual(DEFAULT_APSIS_TYPOGRAPHY)

    // Switch sans, mono, and sizes (including code size above DSH's 16 limit to verify clamping)
    store.setTypography({
      sansFontId: 'lxgw-wenkai',
      monoFontId: 'fira-code',
      bodyFontSize: 18,
      codeFontSize: 18,
    })

    expect(dom.styles.get(FONT_SANS_OVERRIDE_VAR)).toContain('LXGW WenKai Screen')
    expect(dom.styles.get(FONT_MONO_OVERRIDE_VAR)).toContain('Fira Code')
    expect(dom.styles.get(BODY_FONT_SIZE_OVERRIDE_VAR)).toBe('18px')
    expect(dom.styles.get(CODE_FONT_SIZE_OVERRIDE_VAR)).toBe('18px')

    // Mirrored to DSH theme with code clamped to DSH max (16)
    expect(setFontFamily).toHaveBeenCalledWith('text', expect.stringContaining('LXGW WenKai Screen'))
    expect(setFontFamily).toHaveBeenCalledWith('code', expect.stringContaining('Fira Code'))
    expect(setFontSize).toHaveBeenCalledWith('text', 18)
    expect(setFontSize).toHaveBeenCalledWith('code', 16)

    // Persisted JSON restores cleanly
    expect(storage.data.has(APSIS_TYPOGRAPHY_STORAGE_KEY)).toBe(true)
    const restored = createAppearanceStore({ storage, doc: createFakeDocument().doc })
    expect(restored.getState().typography.sansFontId).toBe('lxgw-wenkai')
    expect(restored.getState().typography.bodyFontSize).toBe(18)
    restored.dispose()

    // Custom font sanitizes unsafe characters
    expect(sanitizeCustomFontFamilyList('My "Bad";Font<>, system-ui')).toBe('"My BadFont", system-ui')
    store.setTypography({ sansFontId: 'custom', customSansFamily: 'PingFang SC' })
    expect(dom.styles.get(FONT_SANS_OVERRIDE_VAR)).toContain('"PingFang SC"')

    // Reset clears CSS overrides
    store.resetTypography()
    expect(dom.styles.size).toBe(0)

    // Re-apply and verify dispose removes all written CSS custom properties
    store.setTypography({ sansFontId: 'yahei', bodyFontSize: 20 })
    expect(dom.styles.size).toBe(2)
    store.dispose()
    expect(dom.styles.size).toBe(0)
  })

  it('handles queryLocalFonts success (deduped & naturally sorted), unsupported, denied, and error paths', async () => {
    // Success path
    const okStore = createAppearanceStore({
      storage: null,
      doc: null,
      queryLocalFonts: async () => [
        { family: 'Segoe UI' },
        { family: 'segoe ui' },
        { family: 'Cascadia Code' },
        { family: '  ' },
        { family: '霞鹜文楷' },
        { family: '思源黑体' },
        { family: 'Arial' },
      ],
    })
    const okResult = await okStore.loadLocalSystemFonts()
    expect(okResult.status).toBe('loaded')
    expect(okResult.families).toEqual(['Arial', 'Cascadia Code', 'Segoe UI', '思源黑体', '霞鹜文楷'])
    expect(okStore.getState().localFontsStatus).toBe('loaded')
    expect(okStore.getState().localFontFamilies).toEqual(okResult.families)
    okStore.dispose()

    // Unsupported path
    const unsupportedStore = createAppearanceStore({
      storage: null,
      doc: null,
      queryLocalFonts: null,
    })
    const unsupportedResult = await unsupportedStore.loadLocalSystemFonts()
    expect(unsupportedResult).toEqual({ status: 'unsupported', families: [] })
    expect(unsupportedStore.getState().localFontsStatus).toBe('unsupported')
    unsupportedStore.dispose()

    // Denied path (NotAllowedError)
    const deniedErr = new Error('User denied local-fonts permission')
    deniedErr.name = 'NotAllowedError'
    const deniedStore = createAppearanceStore({
      storage: null,
      doc: null,
      queryLocalFonts: async () => {
        throw deniedErr
      },
    })
    const deniedResult = await deniedStore.loadLocalSystemFonts()
    expect(deniedResult.status).toBe('denied')
    expect(deniedResult.families).toEqual([])
    expect(deniedStore.getState().localFontsStatus).toBe('denied')
    deniedStore.dispose()

    // Generic error path
    const errStore = createAppearanceStore({
      storage: null,
      doc: null,
      queryLocalFonts: async () => {
        throw new Error('IPC channel closed')
      },
    })
    const errResult = await errStore.loadLocalSystemFonts()
    expect(errResult.status).toBe('error')
    expect(errResult.error).toContain('IPC channel closed')
    errStore.dispose()
  })
})

// ---------------------------------------------------------------------------
// 3. Startup landing & sessionStorage once-per-tab guard
// ---------------------------------------------------------------------------

describe('startup landing persistence & once-per-tab sessionStorage guard', () => {
  it('always defaults startup landing to home (ignoring legacy last-session storage) and redirects at most once per tab without hijacking HMR', () => {
    const local = createMemoryStorage({
      [APSIS_STARTUP_LANDING_STORAGE_KEY]: 'last-session',
    })
    const store = createAppearanceStore({ storage: local, doc: null })
    expect(store.getState().startupLanding).toBe('home')

    // Removed UI setting cannot strand users on 'last-session'
    store.setStartupLanding('last-session')
    expect(store.getState().startupLanding).toBe('home')
    store.dispose()

    // Fresh tab with 'home': peek is non-mutating, redirects once, then never again on re-render / HMR
    const tabA = createMemoryStorage()
    expect(peekShouldRedirectStartupToHome('home', tabA)).toBe(true)
    expect(tabA.data.get(APSIS_STARTUP_HANDLED_SESSION_KEY)).toBeUndefined()
    expect(shouldRedirectStartupToHome('home', tabA)).toBe(true)
    expect(tabA.data.get(APSIS_STARTUP_HANDLED_SESSION_KEY)).toBe('1')
    expect(peekShouldRedirectStartupToHome('home', tabA)).toBe(false)
    expect(shouldRedirectStartupToHome('home', tabA)).toBe(false)

    // Fresh tab with 'last-session': peek & redirect stay false, and marks handled so later toggle never hijacks
    const tabB = createMemoryStorage()
    expect(peekShouldRedirectStartupToHome('last-session', tabB)).toBe(false)
    expect(shouldRedirectStartupToHome('last-session', tabB)).toBe(false)
    expect(tabB.data.get(APSIS_STARTUP_HANDLED_SESSION_KEY)).toBe('1')
    expect(peekShouldRedirectStartupToHome('home', tabB)).toBe(false)
    expect(shouldRedirectStartupToHome('home', tabB)).toBe(false)

    // Restricted/null sessionStorage fails closed safely
    expect(peekShouldRedirectStartupToHome('home', null)).toBe(false)
    expect(peekShouldRedirectStartupToHome('home', createThrowingStorage())).toBe(false)
    expect(shouldRedirectStartupToHome('home', null)).toBe(false)
    expect(shouldRedirectStartupToHome('home', createThrowingStorage())).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 4. Weather client -> WindowEnvironmentStore feed propagation & disposal
// ---------------------------------------------------------------------------

describe('weather-client feed sync & disposal', () => {
  it('propagates GET, configure, refresh, and SSE ui-weather updates into WindowEnvironmentStore', async () => {
    const nowMs = 1_760_000_000_000
    const envStore = createWindowEnvironmentStore({
      storage: null,
      now: () => nowMs,
      seed: 7,
    })

    // Initially unavailable because no city is configured
    expect(envStore.getState().realWeatherEvaluation.available).toBe(false)
    expect(envStore.getState().realWeatherEvaluation.reason).toBe('no-city')

    const initialServerState: RealWeatherServerState = {
      enabled: true,
      city: '杭州',
      resolvedCityName: '杭州',
      provider: 'met-norway',
      feed: {
        city: '杭州',
        status: 'ok',
        weatherKind: 'rain',
        updatedAtMs: nowMs - 60_000,
        errorMessage: null,
      },
      lastFetchError: null,
      nextRefreshAtMs: nowMs + 1_800_000,
      sourceAttribution: 'MET Norway (CC BY 4.0)',
    }

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET') {
        return createJsonResponse(initialServerState)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (body.action === 'configure') {
        const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true
        const city = typeof body.city === 'string' ? body.city : 'Tokyo'
        return createJsonResponse({
          ok: true,
          state: {
            ...initialServerState,
            enabled,
            city,
            resolvedCityName: city,
            provider: body.provider === 'open-meteo' ? 'open-meteo' : 'met-norway',
            feed: {
              city: enabled ? city : null,
              status: 'ok',
              weatherKind: 'clear',
              updatedAtMs: nowMs,
              errorMessage: null,
            },
          },
        })
      }
      return createJsonResponse({
        ok: true,
        state: {
          ...initialServerState,
          feed: {
            ...initialServerState.feed,
            weatherKind: 'rain',
            updatedAtMs: nowMs,
          },
        },
      })
    })

    const sseTopic = createTestObservable<RealWeatherServerState | null>(null)
    const coreInfraClient: ApsisCoreInfraClientLike = {
      store: createTestObservable<ApsisCoreInfraSnapshotLike | null>(null),
      topicStore<T>(topic: string) {
        expect(topic).toBe(APSIS_WEATHER_SSE_TOPIC)
        return sseTopic as unknown as HostObservable<T | null>
      },
    }

    const client = createWeatherClient({
      windowEnvironmentStore: envStore,
      coreInfraClient,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(sseTopic.listenerCount()).toBe(1)

    // Explicit load populates client & unlocks real weather in WindowEnvironmentStore
    await client.load()
    expect(fetchMock).toHaveBeenCalledWith(
      APSIS_WEATHER_ENDPOINT,
      expect.objectContaining({ method: 'GET' }),
    )
    expect(envStore.getState().realWeatherEvaluation.available).toBe(true)
    expect(envStore.getState().realWeatherEvaluation.reason).toBeNull()
    expect(envStore.getState().realWeatherEvaluation.resolvedWeather).toBe('rain')

    // Configure to Tokyo / clear updates feed immediately
    await client.configure({ enabled: true, city: 'Tokyo', provider: 'open-meteo' })
    expect(client.getState().serverState?.provider).toBe('open-meteo')
    expect(envStore.getState().realWeatherEvaluation.resolvedWeather).toBe('clear')

    // Disabling clears real weather feed back to no-city
    await client.configure({ enabled: false })
    expect(envStore.getState().realWeatherEvaluation.available).toBe(false)
    expect(envStore.getState().realWeatherEvaluation.reason).toBe('no-city')

    // SSE push re-unlocks real weather without HTTP call
    sseTopic.set(initialServerState)
    expect(envStore.getState().realWeatherEvaluation.available).toBe(true)
    expect(envStore.getState().realWeatherEvaluation.resolvedWeather).toBe('rain')

    // Dispose cleans up SSE subscription
    client.dispose()
    expect(sseTopic.listenerCount()).toBe(0)
    envStore.dispose()
  })

  it('aborts in-flight fetch on dispose()', async () => {
    let capturedSignal: AbortSignal | undefined
    const hangingFetch = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined
          capturedSignal?.addEventListener('abort', () => {
            const abortErr = new Error('Aborted')
            abortErr.name = 'AbortError'
            reject(abortErr)
          })
        }),
    )

    const client = createWeatherClient({
      fetchImpl: hangingFetch as unknown as typeof fetch,
      autoConnect: false,
    })
    const pending = client.load()
    expect(capturedSignal?.aborted).toBe(false)

    client.dispose()
    expect(capturedSignal?.aborted).toBe(true)
    await expect(pending).resolves.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 5. Mock & Live Settings Adapters across all 7 sections
// ---------------------------------------------------------------------------

describe('settings-adapters (mock scenarios & resilient live adapter)', () => {
  it('supports all 6 mock scenarios interactively across all 7 sections', async () => {
    const scenarios: readonly MockSettingsScenario[] = [
      'default',
      'loading',
      'error',
      'desktop',
      'browser',
      'downloading',
    ]

    for (const scenario of scenarios) {
      const adapter = createMockSettingsAdapter(scenario)
      if (scenario === 'loading') {
        expect(adapter.models.state.getSnapshot().status).toBe('loading')
        expect(adapter.web.state.getSnapshot().status).toBe('loading')
      } else if (scenario === 'error') {
        expect(adapter.models.state.getSnapshot().status).toBe('error')
        expect(adapter.appearance.weatherClient.getState().status).toBe('error')
      } else if (scenario === 'browser') {
        expect(adapter.hotkeys.state.getSnapshot().desktopBridgeAvailable).toBe(false)
        expect(adapter.hotkeys.state.getSnapshot().runtime).toBe('web')
      } else if (scenario === 'desktop') {
        expect(adapter.hotkeys.state.getSnapshot().desktopBridgeAvailable).toBe(true)
        expect(adapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('Alt+Shift+S')
      } else if (scenario === 'downloading') {
        expect(adapter.memory.state.getSnapshot().embeddingStatus?.state).toBe('downloading')
        expect(adapter.memory.state.getSnapshot().embeddingStatus?.downloadedBytes).toBeGreaterThan(0)
      }
      adapter.dispose()
    }

    // Exercise interactive mutations on default mock adapter
    const adapter = createMockSettingsAdapter('default')

    // 1. Appearance + curated city search
    expect(adapter.appearance.searchCities('杭州').length).toBeGreaterThan(0)
    expect(adapter.appearance.findCity('北京市')?.id).toBe('beijing')
    adapter.appearance.setLocale('en')
    expect(adapter.appearance.locale.getSnapshot().active).toBe('en')
    adapter.appearance.setMotionLevel('subtle')
    expect(adapter.appearance.motionLevel.getSnapshot().preferred).toBe('subtle')
    await adapter.appearance.weatherClient.configure({ enabled: true, city: 'Tokyo', provider: 'open-meteo' })
    expect(adapter.appearance.weatherClient.getState().serverState?.city).toBe('Tokyo')

    // 2. Models
    await adapter.models.addCustomProvider('ollama-local', { baseURL: 'http://127.0.0.1:11434/v1' })
    expect(adapter.models.state.getSnapshot().providers.some(p => p.provider === 'ollama-local')).toBe(true)
    await adapter.models.setAuxiliarySlot('judge', { provider: 'openai', model: 'gpt-4.1-mini' })
    expect(adapter.models.state.getSnapshot().auxiliarySlots.judge.configured?.model).toBe('gpt-4.1-mini')
    await adapter.models.removeProviderConfig('ollama-local')
    expect(adapter.models.state.getSnapshot().providers.some(p => p.provider === 'ollama-local')).toBe(false)

    // 3. Web
    await adapter.web.updateField('enableWebSearch', false)
    expect(adapter.web.state.getSnapshot().formValues.enableWebSearch).toBe(false)
    const testRes = await adapter.web.testSearch({ providerId: 'bocha' })
    expect(testRes.sourceCount).toBeGreaterThan(0)

    // 4. Memory + Agent + Lounge defaults
    await adapter.memory.updateMemoryField('defaultSessionMemoryMode', 'readonly')
    expect(adapter.memory.state.getSnapshot().formValues.defaultSessionMemoryMode).toBe('readonly')
    await adapter.memory.updateEmbeddingConfig({ mode: 'disabled' })
    expect(adapter.memory.state.getSnapshot().embeddingStatus?.state).toBe('disabled')
    await adapter.memory.updateAgentDefaultField('allowUncExternalPersona', true)
    expect(adapter.memory.state.getSnapshot().agentDefaults.allowUncExternalPersona).toBe(true)
    await adapter.memory.updateGroupDefaultField('defaultRoutingMode', 'round_robin')
    expect(adapter.memory.state.getSnapshot().groupDefaults.defaultRoutingMode).toBe('round_robin')
    expect('defaultMaxRelayHops' in adapter.memory.state.getSnapshot().groupDefaults).toBe(false)
    expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.3)
    await adapter.memory.updateCompactionThresholdRatio(0.65)
    expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.65)
    expect(adapter.budget.state.getSnapshot().snapshot?.compaction?.autoThresholdRatio).toBe(0.65)
    await adapter.memory.updateCompactionThresholdRatio(0.05)
    expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.15)
    await adapter.memory.updateCompactionThresholdRatio(0.95)
    expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.85)

    // 5. Budget & pagination
    await adapter.budget.updateBudgetField('dailyBackgroundTokenBudget', 750_000)
    expect(adapter.budget.state.getSnapshot().formValues.dailyBackgroundTokenBudget).toBe(750_000)
    const page2 = await adapter.budget.loadUsageRecords(10, 10)
    expect(page2.offset).toBe(10)
    expect(page2.records).toHaveLength(10)

    // 6. Hotkeys
    const hkRes = await adapter.hotkeys.setGlobalHotkey('Ctrl+Alt+A')
    expect(hkRes.ok).toBe(true)
    expect(adapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('Ctrl+Alt+A')
    const scRes = await adapter.hotkeys.setShortcutBinding('sidebar.left.toggle', {
      code: 'KeyK',
      modifiers: ['primary'],
    })
    expect(scRes.status).toBe('saved')
    expect(adapter.hotkeys.state.getSnapshot().catalog[0]?.modified).toBe(true)

    // 7. Plugins & general host prefs
    await adapter.plugins.setPluginEnabled('ui-sidebar-terminal', true)
    expect(
      adapter.plugins.state.getSnapshot().plugins.find(p => p.id === 'ui-sidebar-terminal')?.enabled,
    ).toBe(true)
    await adapter.plugins.setBusyEnter('steer')
    expect(adapter.plugins.state.getSnapshot().generalPrefs.busyEnter).toBe('steer')

    adapter.dispose()
  })

  it('wires createLiveSettingsAdapter cleanly to host services, mutates embedding per-field, and disposes cleanly', async () => {
    const coreStore = createTestObservable<ApsisCoreInfraSnapshotLike | null>({
      revision: 1,
      modelSlots: {
        revision: 1,
        organizer: { slotId: 'organizer', configured: null, effective: { provider: 'deepseek-official', model: 'deepseek-chat', source: 'default_fallback' } },
        judge: { slotId: 'judge', configured: null, effective: null },
      },
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        maxConcurrent: 1,
        yieldCooldownMs: 1500,
        runningTasks: [],
        queuedTasks: [],
      },
      usage: {
        totals: {
          uncachedInputTokens: 100,
          cacheReadTokens: 50,
          cacheWriteTokens: 0,
          totalInputTokens: 150,
          outputTokens: 60,
          reasoningTokens: 0,
          callCount: 2,
          errorCount: 0,
          abortedCount: 0,
          estimatedCostUsd: 0.001,
          unpricedCallCount: 0,
        },
        dailyTokenBudget: 500_000,
        dailyForegroundTokenBudget: 0,
      },
    })
    const memoryStore = createTestObservable<ApsisMemorySnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'default',
      memoryRootDir: '/data/memory',
      externalIndexDir: '/data/index',
      sharePublicFacts: true,
      journalRolloverHour: 4,
      agents: {
        default: {
          agentId: 'default',
          embeddingStatus: {
            mode: 'local',
            modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
            state: 'ready',
            vectorizedCount: 20,
            activeCount: 25,
            coverageRatio: 0.8,
          },
        },
      },
    })
    const webStore = createTestObservable<ApsisWebProvidersSnapshotLike | null>({
      revision: 1,
      enableWebSearch: true,
      preferNativeModelSearch: true,
      fetchHealthy: true,
      providers: [],
    })

    const memoryFormMutate = vi.fn(async () => true)
    const memoryFormSet = vi.fn(async () => true)
    const coreFormSet = vi.fn(async () => true)
    const coreFormMutate = vi.fn(async () => true)
    const convFormSet = vi.fn(async () => true)
    const chatFormSet = vi.fn(async () => true)

    const makeForm = (
      val: Record<string, unknown>,
      setFn = vi.fn(async () => true),
      mutateFn = vi.fn(async () => true),
    ) => {
      const obs = createTestObservable({
        status: 'ready' as const,
        value: val,
        writable: true,
      })
      return {
        getSnapshot: obs.getSnapshot,
        subscribe: obs.subscribe,
        set: setFn,
        mutate: mutateFn,
        listenerCount: obs.listenerCount,
      }
    }

    const formsMap = new Map([
      ['apsis-core-infra', makeForm({ dailyBackgroundTokenBudget: 500_000 }, coreFormSet, coreFormMutate)],
      ['apsis-memory', makeForm({ enabled: true, defaultSessionMemoryMode: 'write' }, memoryFormSet, memoryFormMutate)],
      ['apsis-web-providers', makeForm({ enableWebSearch: true })],
      ['apsis-agent-profile', makeForm({ autoApplyActiveAgentOnNewSession: true, allowUncExternalPersona: false })],
      ['apsis-group-chat', makeForm({ defaultRoutingMode: 'mention_and_judge' })],
      ['ui-conversation', makeForm({ busyEnter: 'queue' }, convFormSet)],
      ['ui-chat', makeForm({ linkOpening: 'sidebar', transcriptView: 'detailed', performanceUsage: 'detailed' }, chatFormSet)],
    ])

    const settingsMutate = vi.fn(async () => ({ ok: true as const, value: { ns: 'llm-deepseek', value: {}, revision: 2 } }))
    const credSet = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const openDoc = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const openPluginList = vi.fn()
    const setPluginEnabled = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const coreRefresh = vi.fn(async () => undefined)
    const memRefresh = vi.fn(async () => undefined)
    const webProbe = vi.fn(async () => ({
      resolvedProviderId: 'bocha',
      kind: 'third-party' as const,
      reason: 'ok',
    }))

    const coreClient: ApsisCoreInfraClientLike = { store: coreStore, refresh: coreRefresh }
    const memoryClient: ApsisMemoryClientLike = { store: memoryStore, refresh: memRefresh }
    const webClient: ApsisWebProvidersClientLike = { store: webStore, probeRoute: webProbe }

    const desktopBridge: ApsisDesktopBridgeLike = {
      platform: 'win32',
      getGlobalHotkey: vi.fn(async () => ({
        hotkey: 'Alt+Shift+S',
        registered: true,
        defaultHotkey: 'Alt+Shift+S',
        overriddenByFlag: false,
        platform: 'win32',
      })),
      setGlobalHotkey: vi.fn(async (next: string | null) => ({
        ok: true,
        hotkey: next,
        registered: next !== null,
        defaultHotkey: 'Alt+Shift+S',
        overriddenByFlag: false,
        platform: 'win32',
      })),
      resetGlobalHotkey: vi.fn(async () => ({
        ok: true,
        hotkey: 'Alt+Shift+S',
        registered: true,
        defaultHotkey: 'Alt+Shift+S',
        overriddenByFlag: false,
        platform: 'win32',
      })),
    }

    const remoteEvents: string[] = []
    const shortcutEdit = vi.fn(async () => ({ status: 'saved' as const }))

    const ctx: LiveSettingsContextLike = {
      get(name: string) {
        if (name === 'apsisCoreInfraClient') return coreClient
        if (name === 'apsisMemoryClient') return memoryClient
        if (name === 'apsisWebProvidersClient') return webClient
        if (name === 'pluginNavigation') return { openList: openPluginList }
        return undefined
      },
      locale: {
        getLocale: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }] }),
        setLocale: vi.fn(),
        subscribe: () => () => {},
      },
      shortcuts: {
        runtime: 'web',
        platform: 'windows',
        catalog: createTestObservable([]),
        fixedCatalog: createTestObservable([]),
        config: createTestObservable({ revision: 'rev-1', status: 'ready' as const }),
        edit: shortcutEdit,
      },
      configForms: {
        get: (id: string) => formsMap.get(id)!,
      },
      remote: {
        $host: { isLoopback: true },
        $on(event: string) {
          remoteEvents.push(event)
          return () => {}
        },
        llm: {
          listProviders: vi.fn(async () => ({ ok: true as const, value: [{ id: 'deepseek-official', name: 'DeepSeek' }] })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'deepseek-official',
                displayName: 'DeepSeek Official',
                settingsNs: 'llm-deepseek',
                settingsPath: [],
                defaultBaseURL: 'https://api.deepseek.com',
              },
              {
                provider: 'anthropic-native',
                displayName: 'Anthropic Native',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'anthropic-native'],
                nativeAuth: { env: ['ANTHROPIC_API_KEY'] },
              },
            ],
          })),
          discoverModels: vi.fn(async () => ({ ok: true as const, value: [{ id: 'deepseek-chat' }] })),
        },
        session: {
          modelCatalog: vi.fn(async () => ({
            ok: true as const,
            value: { groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }] },
          })),
        },
        credentials: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              DEEPSEEK_API_KEY: { configured: true, writable: true, masked: 'sk-•••' },
              ANTHROPIC_API_KEY: { configured: true, writable: true, masked: 'sk-ant-•••' },
            },
          })),
          set: credSet,
          unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              writable: true,
              hasDocument: true,
              namespaces: [
                {
                  ns: 'llm-deepseek',
                  value: { baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' },
                  revision: 1,
                },
                {
                  ns: 'llm-pi-ai',
                  value: { providers: {} },
                  revision: 1,
                },
              ],
            },
          })),
          mutate: settingsMutate,
          openSettingsDocument: openDoc,
        },
        pluginManager: {
          listPlugins: vi.fn(async () => ({
            ok: true as const,
            value: [
              { entryId: 'apsis-ui-shell', moduleName: '@apsis-ai/ui-shell', enabled: true, fiberPhase: 'active' as const },
              { entryId: 'apsis-memory', moduleName: '@apsis-ai/memory', enabled: true, fiberPhase: 'active' as const },
            ],
          })),
          setPluginEnabled,
        },
      },
    }

    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url)
      if (target.includes('/api/apsis/ui-mode')) {
        return createJsonResponse({ ok: true, mode: 'apsis', hotSwitchAvailable: true, overriddenByCliPatch: false })
      }
      if (target.includes('/api/apsis/core-infra/usage-records')) {
        return createJsonResponse({ offset: 0, limit: 20, total: 1, records: [] })
      }
      return createJsonResponse({
        enabled: false,
        city: '',
        resolvedCityName: null,
        provider: 'met-norway',
        feed: { city: null, status: 'ok', weatherKind: null, updatedAtMs: null, errorMessage: null },
        lastFetchError: null,
        nextRefreshAtMs: null,
        sourceAttribution: 'MET Norway (CC BY 4.0)',
      })
    })

    const externalAppearance = createAppearanceStore({ storage: null, doc: null })
    const adapter = createLiveSettingsAdapter({
      ctx,
      appearanceStore: externalAppearance,
      desktopBridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(remoteEvents.length).toBeGreaterThanOrEqual(4)

    // Models load, save, credential, auxiliary slot
    await adapter.models.load()
    expect(adapter.models.state.getSnapshot().providers).toHaveLength(2)
    expect(adapter.models.state.getSnapshot().providers[0]?.keyConfigured).toBe(true)
    expect(adapter.models.state.getSnapshot().providers[1]?.keyConfigured).toBe(true)
    expect(adapter.models.state.getSnapshot().providers[1]?.derivedKeyRef).toBe('ANTHROPIC_API_KEY')
    await adapter.models.saveProviderConfig('deepseek-official', { baseURL: 'https://custom.deepseek.com' })
    expect(settingsMutate).toHaveBeenCalledWith(
      'llm-deepseek',
      [{ op: 'set', path: ['baseURL'], value: 'https://custom.deepseek.com' }],
      1,
    )
    await adapter.models.setApiKey('DEEPSEEK_API_KEY', 'sk-test-key')
    expect(credSet).toHaveBeenCalledWith('DEEPSEEK_API_KEY', 'sk-test-key')
    await adapter.models.setAuxiliarySlot('organizer', { provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(coreFormMutate).toHaveBeenCalledWith([
      {
        op: 'set',
        path: ['auxiliaryModel'],
        value: { provider: 'deepseek-official', model: 'deepseek-chat' },
      },
      { op: 'unset', path: ['organizerModel'] },
      { op: 'unset', path: ['judgeModel'] },
    ])
    expect(coreRefresh).toHaveBeenCalledWith('core-infra')

    // Memory embedding update uses granular mutate ops (never overwriting redacted apiKey)
    await adapter.memory.updateEmbeddingConfig({ hfEndpoint: 'https://hf-mirror.com' })
    expect(memoryFormMutate).toHaveBeenCalledWith([
      { op: 'set', path: ['embedding', 'hfEndpoint'], value: 'https://hf-mirror.com' },
    ])
    expect(memRefresh).toHaveBeenCalled()

    // W-09: Auto-compaction threshold reads core-infra snapshot/form, clamps to [0.15, 0.85], and persists via apsis-core-infra form
    expect(adapter.memory.state.getSnapshot().compactionAvailable).toBe(true)
    expect(adapter.memory.state.getSnapshot().compactionWritable).toBe(true)
    expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.3)
    coreStore.set({
      ...coreStore.getSnapshot()!,
      compaction: {
        autoThresholdRatio: 0.7,
        defaultThresholdRatio: 0.3,
        minThresholdRatio: 0.15,
        maxThresholdRatio: 0.85,
      },
    })
    expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.7)
    await adapter.memory.updateCompactionThresholdRatio(0.45)
    expect(coreFormSet).toHaveBeenCalledWith('autoCompactionThresholdRatio', 0.45)
    await adapter.memory.updateCompactionThresholdRatio(0.05)
    expect(coreFormSet).toHaveBeenCalledWith('autoCompactionThresholdRatio', 0.15)
    await adapter.memory.updateCompactionThresholdRatio(0.99)
    expect(coreFormSet).toHaveBeenCalledWith('autoCompactionThresholdRatio', 0.85)

    // Web probe
    const route = await adapter.web.probeRoute('deepseek')
    expect(route.resolvedProviderId).toBe('bocha')

    // Budget records pagination + update
    const page = await adapter.budget.loadUsageRecords(0, 20)
    expect(page.total).toBe(1)
    await adapter.budget.updateBudgetField('maxConcurrentTasks', 2)
    expect(coreFormSet).toHaveBeenCalledWith('maxConcurrentTasks', 2)

    // Hotkeys desktop + in-app
    await adapter.hotkeys.setGlobalHotkey('Alt+Shift+A')
    expect(desktopBridge.setGlobalHotkey).toHaveBeenCalledWith('Alt+Shift+A')
    await adapter.hotkeys.setShortcutBinding('sidebar.left.toggle', { code: 'KeyB', modifiers: ['primary'] })
    expect(shortcutEdit).toHaveBeenCalledWith(
      { type: 'set', id: 'sidebar.left.toggle', binding: { code: 'KeyB', modifiers: ['primary'] } },
      'rev-1',
    )

    // Plugins + host prefs + escape hatches
    await adapter.plugins.load()
    expect(adapter.plugins.state.getSnapshot().plugins.find(p => p.id === 'apsis-ui-shell')?.isProtected).toBe(true)
    await adapter.plugins.setPluginEnabled('apsis-memory', false)
    expect(setPluginEnabled).toHaveBeenCalledWith('apsis-memory', false)
    adapter.plugins.openPluginManager()
    expect(openPluginList).toHaveBeenCalledTimes(1)
    await adapter.plugins.setBusyEnter('steer')
    expect(convFormSet).toHaveBeenCalledWith('busyEnter', 'steer')
    await adapter.plugins.openSettingsDocument()
    expect(openDoc).toHaveBeenCalledTimes(1)

    // UI mode refresh
    await adapter.appearance.refreshUiMode()
    expect(adapter.appearance.uiMode.getSnapshot().mode).toBe('apsis')

    // Dispose unsubscribes internal listeners and does not dispose externally owned appearanceStore
    adapter.dispose()
    expect(coreStore.listenerCount()).toBe(0)
    expect(memoryStore.listenerCount()).toBe(0)
    expect(webStore.listenerCount()).toBe(0)

    externalAppearance.setThemeId('graphite' as ApsisThemeId)
    expect(externalAppearance.getState().themeId).toBe('graphite')
    externalAppearance.dispose()
  })

  it('survives Cordis-style throwing uninjected property getters on ctx and remote', async () => {
    const throwingRemote = new Proxy(
      {},
      {
        get(_target, prop) {
          throw new Error(`cannot get property "remote.${String(prop)}" without inject`)
        },
      },
    )
    const services = new Map<string, unknown>([
      ['remote', throwingRemote],
      [
        'remote.pluginInventory',
        {
          list: vi.fn(async () => ({
            ok: true as const,
            value: {
              managementAvailable: false,
              entries: [
                { entryId: 'apsis-ui-shell', moduleName: '@apsis-ai/ui-shell', enabled: true },
              ],
            },
          })),
        },
      ],
    ])
    const throwingCtx = new Proxy(
      {
        get(name: string) {
          return services.get(name)
        },
      },
      {
        get(target, prop) {
          if (prop === 'get') return target.get
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      },
    ) as unknown as LiveSettingsContextLike

    const adapter = createLiveSettingsAdapter({
      ctx: throwingCtx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      fetchImpl: (async () =>
        createJsonResponse({
          enabled: false,
          city: '',
          resolvedCityName: null,
          provider: 'met-norway',
          feed: { city: null, status: 'ok', weatherKind: null, updatedAtMs: null, errorMessage: null },
          lastFetchError: null,
          nextRefreshAtMs: null,
          sourceAttribution: 'MET Norway (CC BY 4.0)',
        })) as unknown as typeof fetch,
    })

    await adapter.models.load()
    expect(adapter.models.state.getSnapshot().status).toBe('ready')
    await adapter.plugins.load()
    expect(adapter.plugins.state.getSnapshot().plugins).toHaveLength(1)
    adapter.dispose()
  })

  it('maintains 100% bilingual key parity in i18n.ts with non-empty values', () => {
    const zhKeys = Object.keys(APSIS_SHELL_ZH) as (keyof typeof APSIS_SHELL_ZH)[]
    const enKeys = Object.keys(APSIS_SHELL_EN) as (keyof typeof APSIS_SHELL_ZH)[]
    expect(enKeys.sort()).toEqual([...zhKeys].sort())
    for (const key of zhKeys) {
      expect(APSIS_SHELL_ZH[key].trim().length, `Empty zh key: ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_EN[key].trim().length, `Empty en key: ${key}`).toBeGreaterThan(0)
    }
  })

  it('P1-1: resolveSessionMemoryView inherits host defaultSessionMemoryMode while preserving group/fork/pendingDelete precedence', () => {
    const baseSnap: ApsisMemorySnapshotLike = {
      defaultSessionMemoryMode: 'incognito',
      sessionModes: { explicit_write: 'write' },
      sessionModeReasons: { fork_1: 'fork_readonly', group_1: 'group' },
      pendingDeleteSessionIds: ['del_1'],
    }

    const blankSolo = resolveSessionMemoryView({
      sessionId: 'new_solo',
      sessionBlank: true,
      hasMemoryClient: true,
      memorySnapshot: baseSnap,
    })
    expect(blankSolo.mode).toBe('incognito')
    expect(hasExplicitSessionMemoryMode('new_solo', baseSnap)).toBe(false)
    expect(blankSolo.displayVariant).toBe('pill')
    expect(blankSolo.canSwitch).toBe(true)

    const explicit = resolveSessionMemoryView({
      sessionId: 'explicit_write',
      sessionBlank: true,
      hasMemoryClient: true,
      memorySnapshot: baseSnap,
    })
    expect(explicit.mode).toBe('write')
    expect(hasExplicitSessionMemoryMode('explicit_write', baseSnap)).toBe(true)
    expect(explicit.displayVariant).toBe('ghost')

    const forkSession = resolveSessionMemoryView({
      sessionId: 'fork_1',
      sessionBlank: true,
      hasMemoryClient: true,
      memorySnapshot: baseSnap,
    })
    expect(forkSession.mode).toBe('readonly')
    expect(forkSession.locked).toBe(true)

    const groupSession = resolveSessionMemoryView({
      sessionId: 'group_1',
      sessionBlank: true,
      hasMemoryClient: true,
      memorySnapshot: baseSnap,
    })
    expect(groupSession.mode).toBe('readonly')

    const pendingDelete = resolveSessionMemoryView({
      sessionId: 'del_1',
      sessionBlank: true,
      hasMemoryClient: true,
      memorySnapshot: baseSnap,
    })
    expect(pendingDelete.mode).toBe('readonly')
    expect(pendingDelete.locked).toBe(true)
  })

  it('P2-1: weather-client ignores stale GET resolving after newer POST and ignores post-dispose res.json()', async () => {
    let resolveSlowGet!: (resp: Response) => void
    let resolveSlowJson!: (val: unknown) => void
    let markJsonStarted!: () => void
    const jsonStarted = new Promise<void>(r => {
      markJsonStarted = r
    })
    let callCount = 0

    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1
      if (init?.method === 'GET' && callCount === 1) {
        return new Promise<Response>(r => {
          resolveSlowGet = r
        })
      }
      if (init?.method === 'POST') {
        return Promise.resolve(
          createJsonResponse({
            ok: true,
            state: {
              enabled: true,
              city: 'Tokyo',
              resolvedCityName: '东京',
              provider: 'met-norway',
              feed: { city: '东京', status: 'ok', weatherKind: 'rain', updatedAtMs: 2000, errorMessage: null },
              lastFetchError: null,
              nextRefreshAtMs: 5000,
              sourceAttribution: 'MET Norway (CC BY 4.0)',
            } satisfies RealWeatherServerState,
          }),
        )
      }
      // Second GET with delayed res.json() for post-dispose check
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => {
          markJsonStarted()
          return new Promise(r => {
            resolveSlowJson = r
          })
        },
      } as unknown as Response)
    })

    const envStore = createWindowEnvironmentStore({ storage: null })
    const client = createWeatherClient({
      windowEnvironmentStore: envStore,
      fetchImpl: fetchMock as unknown as typeof fetch,
      autoConnect: false,
    })

    const slowGetPromise = client.load()
    await client.configure({ enabled: true, city: 'Tokyo' })
    expect(client.getState().serverState?.city).toBe('Tokyo')
    expect(envStore.getState().realWeatherFeed?.city).toBe('东京')

    // Stale GET resolves with old disabled state -> MUST NOT overwrite Tokyo!
    resolveSlowGet(
      createJsonResponse({
        enabled: false,
        city: '',
        resolvedCityName: null,
        provider: 'met-norway',
        feed: { city: null, status: 'ok', weatherKind: null, updatedAtMs: null, errorMessage: null },
        lastFetchError: null,
        nextRefreshAtMs: null,
        sourceAttribution: 'MET Norway (CC BY 4.0)',
      }),
    )
    await slowGetPromise
    expect(client.getState().serverState?.city).toBe('Tokyo')
    expect(envStore.getState().realWeatherFeed?.city).toBe('东京')

    // Dispose while res.json() is still pending -> must not mutate envStore after dispose!
    const loadBeforeDispose = client.load()
    await jsonStarted
    client.dispose()
    const feedBeforeResolve = envStore.getState().realWeatherFeed
    resolveSlowJson({
      enabled: true,
      city: 'London',
      resolvedCityName: '伦敦',
      provider: 'met-norway',
      feed: { city: '伦敦', status: 'ok', weatherKind: 'clear', updatedAtMs: 9000, errorMessage: null },
      lastFetchError: null,
      nextRefreshAtMs: 12000,
      sourceAttribution: 'MET Norway (CC BY 4.0)',
    })
    await loadBeforeDispose
    expect(envStore.getState().realWeatherFeed).toEqual(feedBeforeResolve)
    envStore.dispose()
  })

  it('P2-12: appearance-store drops out-of-order queryLocalFonts() results and restores pre-existing inline CSS props with priority', async () => {
    const fakeDoc = createFakeDocument()
    fakeDoc.documentElement.style.setProperty(FONT_SANS_OVERRIDE_VAR, '"HostSans"', 'important')

    let resolveFirst!: (val: { family: string }[]) => void
    let rejectFirst!: (err: Error) => void
    let callIdx = 0
    const queryLocalFonts = vi.fn(() => {
      callIdx += 1
      if (callIdx === 1) {
        return new Promise<{ family: string }[]>((res, rej) => {
          resolveFirst = res
          rejectFirst = rej
        })
      }
      return Promise.resolve([{ family: 'Cascadia Code' }, { family: 'MiSans' }])
    })

    const store = createAppearanceStore({
      storage: createMemoryStorage(),
      doc: fakeDoc.doc,
      queryLocalFonts,
    })

    store.setTypography({ sansFontId: 'lxgw-wenkai', bodyFontSize: 18 })
    expect(fakeDoc.styles.get(FONT_SANS_OVERRIDE_VAR)).toContain('LXGW WenKai')
    expect(fakeDoc.styles.get(BODY_FONT_SIZE_OVERRIDE_VAR)).toBe('18px')

    // Start slow call #1, then complete fast call #2, then fail call #1 -> call #2 MUST win!
    const slowPromise = store.loadLocalSystemFonts()
    const fastResult = await store.loadLocalSystemFonts()
    expect(fastResult.status).toBe('loaded')
    expect(store.getState().localFontFamilies).toEqual(['Cascadia Code', 'MiSans'])

    rejectFirst(new Error('Permission denied'))
    void resolveFirst
    await slowPromise
    expect(store.getState().localFontsStatus).toBe('loaded')
    expect(store.getState().localFontFamilies).toEqual(['Cascadia Code', 'MiSans'])

    // Dispose restores pre-existing inline CSS prop + priority while removing newly added ones.
    store.dispose()
    expect(fakeDoc.styles.get(FONT_SANS_OVERRIDE_VAR)).toBe('"HostSans"')
    expect(fakeDoc.priorities.get(FONT_SANS_OVERRIDE_VAR)).toBe('important')
    expect(fakeDoc.styles.has(BODY_FONT_SIZE_OVERRIDE_VAR)).toBe(false)
  })

  it('P1-6, P1-7, P1-8, P2-5b, P2-6, P2-7 & V5c: live adapter hardens models, dynamic Cordis rebinding, embedding mutation, and mock i18n', async () => {
    const mutateCalls: { ns: string; ops: readonly unknown[]; rev?: number }[] = []
    let failNextBind = false
    const credStore = new Map<string, { configured: boolean; writable: boolean; masked?: string }>([
      ['ORPHAN_PROXY_API_KEY', { configured: true, writable: true, masked: 'sk-••••9999' }],
    ])
    const credUnset = vi.fn(async (ref: string) => {
      credStore.delete(ref)
      return { ok: true as const, value: {} }
    })

    const serviceListeners = new Set<() => void>()
    const memStore1 = createTestObservable<ApsisMemorySnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'a1',
      memoryRootDir: '/mem/v1',
    })
    const memStore2 = createTestObservable<ApsisMemorySnapshotLike | null>({
      revision: 2,
      defaultAgentId: 'a1',
      memoryRootDir: '/mem/v2',
    })
    let activeMemClient: ApsisMemoryClientLike = { store: memStore1, refresh: vi.fn(async () => {}) }

    const memoryFormNoMutate = {
      getSnapshot: () => ({
        status: 'ready' as const,
        value: { enabled: true, embedding: { mode: 'openai_compatible', apiKey: '' } },
        revision: 4,
        writable: true,
      }),
      subscribe: () => () => {},
      set: vi.fn(async () => true),
    }

    const piAiProviders: Record<string, unknown> = {
      'orphan-proxy': {
        api: 'openai-completions',
        baseURL: 'https://proxy.example/v1',
        models: [
          {
            id: 'm1',
            name: 'Model 1',
            reasoning: true,
            reasoningEfforts: ['low', 'high'],
            compat: { supportsDeveloperRole: false },
            cost: { input: 1.5, output: 3 },
          },
        ],
      },
    }

    const settingsMutate = vi.fn(
      async (ns: string, ops: readonly { op: string; path: readonly string[]; value?: unknown }[], rev?: number) => {
        mutateCalls.push({ ns, ops, rev })
        if (failNextBind && ops.some(o => o.path[o.path.length - 1] === 'apiKeyEnv')) {
          return { ok: false as const, error: { message: 'Revision conflict on bind' } }
        }
        return { ok: true as const, value: { ns, value: {}, revision: (rev ?? 1) + 1 } }
      },
    )

    const ctx: LiveSettingsContextLike = {
      get(name: string) {
        if (name === 'apsisMemoryClient') return activeMemClient
        return undefined
      },
      on(event, listener) {
        if (event === 'internal/service') {
          serviceListeners.add(listener)
          return () => {
            serviceListeners.delete(listener)
          }
        }
        return () => {}
      },
      configForms: {
        get: (id: string) => (id === 'apsis-memory' ? memoryFormNoMutate : undefined) as never,
      },
      remote: {
        llm: {
          listProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              { id: 'orphan-proxy', name: 'Orphan Proxy' },
              { id: 'runtime-only-ext', name: 'Runtime Ext' },
            ],
          })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'orphan-proxy',
                displayName: 'Orphan Proxy',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'orphan-proxy'],
              },
            ],
          })),
          discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
        },
        credentials: {
          describe: vi.fn(async (refs: readonly string[]) => {
            const out: Record<string, { configured: boolean; writable: boolean; masked?: string }> = {}
            for (const r of refs) {
              out[r] = credStore.get(r) ?? { configured: false, writable: true }
            }
            return { ok: true as const, value: out }
          }),
          set: vi.fn(async (ref: string) => {
            credStore.set(ref, { configured: true, writable: true, masked: 'sk-••••new' })
            return { ok: true as const, value: {} }
          }),
          unset: credUnset,
        },
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              writable: true,
              namespaces: [{ ns: 'llm-pi-ai', value: { providers: piAiProviders }, revision: 7 }],
            },
          })),
          mutate: settingsMutate,
        },
      },
    }

    const adapter = createLiveSettingsAdapter({
      ctx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      fetchImpl: (async () => createJsonResponse({ ok: true })) as unknown as typeof fetch,
    })

    await adapter.models.load()
    const providers = adapter.models.state.getSnapshot().providers

    // P1-8: Unbound derivedKeyRef in credentials MUST NOT show keyConfigured=true
    const orphanRow = providers.find(p => p.provider === 'orphan-proxy')!
    expect(orphanRow.keyConfigured).toBe(false)
    expect(orphanRow.editable).toBe(true)

    // P2-7: Runtime-only provider (`settingsNs === ''`) is marked non-editable and rejects saveProviderConfig
    const runtimeRow = providers.find(p => p.provider === 'runtime-only-ext')!
    expect(runtimeRow.editable).toBe(false)
    await expect(
      adapter.models.saveProviderConfig('runtime-only-ext', { baseURL: 'https://bad.local' }),
    ).rejects.toThrow(/runtime-only/i)

    // P1-6: Duplicate provider ID rejected cleanly (case-insensitive)
    await expect(
      adapter.models.addCustomProvider('ORPHAN-PROXY', { baseURL: 'https://dup.local' }),
    ).rejects.toThrow(/already exists/i)

    // P1-8: Keyless local provider omits `apiKeyEnv` when blank
    await adapter.models.addCustomProvider('ollama-local', {
      baseURL: 'http://127.0.0.1:11434/v1',
      api: 'openai-completions',
    })
    const addCall = mutateCalls[mutateCalls.length - 1]!
    expect(addCall.rev).toBe(7)
    const addedPayload = (addCall.ops[0] as { value: Record<string, unknown> }).value
    expect(addedPayload).not.toHaveProperty('apiKeyEnv')

    // P1-7: Preserves unknown fields (`reasoningEfforts`, `compat`, `cost`) on untouched models & forwards expectedRevision
    await adapter.models.saveProviderConfig('orphan-proxy', {
      models: [...orphanRow.models, { id: 'm2', name: 'Model 2' }],
      expectedRevision: 7,
    })
    const saveModelsCall = mutateCalls[mutateCalls.length - 1]!
    expect(saveModelsCall.rev).toBe(7)
    const savedModels = (saveModelsCall.ops[0] as { value: Record<string, unknown>[] }).value
    expect(savedModels[0]).toMatchObject({
      id: 'm1',
      reasoningEfforts: ['low', 'high'],
      compat: { supportsDeveloperRole: false },
      cost: { input: 1.5, output: 3 },
    })

    // P1-8: Two-step setApiKey binds `apiKeyEnv` AND rolls back credential when binding fails
    failNextBind = true
    await expect(
      adapter.models.setApiKey('NEW_PROXY_KEY', 'sk-secret-123', 'orphan-proxy'),
    ).rejects.toThrow(/rolled back/i)
    expect(credUnset).toHaveBeenCalledWith('NEW_PROXY_KEY')

    // P2-6: Embedding update falls back to path-level remote.settings.mutate (NEVER memoryForm.set whole object)
    await adapter.memory.updateEmbeddingConfig({ hfEndpoint: 'https://mirror.example' })
    expect(memoryFormNoMutate.set).not.toHaveBeenCalled()
    expect(mutateCalls[mutateCalls.length - 1]).toEqual({
      ns: 'apsis-memory',
      ops: [{ op: 'set', path: ['embedding', 'hfEndpoint'], value: 'https://mirror.example' }],
      rev: 4,
    })

    // P2-5b: Hot-reloading apsisMemoryClient rebinds live subscription cleanly
    expect(adapter.memory.state.getSnapshot().memoryRootDir).toBe('/mem/v1')
    expect(memStore1.listenerCount()).toBe(1)
    activeMemClient = { store: memStore2, refresh: vi.fn(async () => {}) }
    for (const cb of serviceListeners) cb()
    expect(memStore1.listenerCount()).toBe(0)
    expect(memStore2.listenerCount()).toBe(1)
    expect(adapter.memory.state.getSnapshot().memoryRootDir).toBe('/mem/v2')

    adapter.dispose()
    expect(memStore2.listenerCount()).toBe(0)

    // P2-6: Without mutate AND without remote.settings, refuses to overwrite whole embedding object
    const noMutateAdapter = createLiveSettingsAdapter({
      ctx: {
        configForms: {
          get: (id: string) => (id === 'apsis-memory' ? memoryFormNoMutate : undefined) as never,
        },
      },
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })
    await expect(
      noMutateAdapter.memory.updateEmbeddingConfig({ hfEndpoint: 'https://mirror.example' }),
    ).rejects.toThrow(/path-level mutation is unavailable/i)
    expect(memoryFormNoMutate.set).not.toHaveBeenCalled()
    noMutateAdapter.dispose()

    // V5c: Mock adapter localizes shortcut labels in zh and updates when locale switches to en
    const mockZh = createMockSettingsAdapter('desktop', { initialLocale: 'zh' })
    expect(mockZh.hotkeys.state.getSnapshot().catalog[0]?.label).toContain('切换左侧')
    mockZh.appearance.setLocale('en')
    expect(mockZh.hotkeys.state.getSnapshot().catalog[0]?.label).toBe('Toggle left sidebar')
    mockZh.dispose()
  })

  it('activates dormant built-in llm-pi-ai providers on setApiKey/saveProviderConfig, surfaces keySource & catalogModelCount, and hides unsigned-in deepseek-account', async () => {
    const mutateCalls: { ns: string; ops: readonly unknown[]; rev: number | undefined }[] = []
    const credSet = vi.fn(async () => ({ ok: true as const, value: {} }))
    let accountSignedIn = false

    const adapter = createLiveSettingsAdapter({
      ctx: {
        remote: {
          llm: {
            listProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                { id: 'deepseek-official', name: 'DeepSeek' },
                { id: 'deepseek-account', name: 'DeepSeek Account' },
              ],
            })),
            listConfigurableProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                {
                  provider: 'deepseek-official',
                  displayName: 'DeepSeek',
                  settingsNs: 'llm-deepseek',
                  settingsPath: [],
                  defaultBaseURL: 'https://api.deepseek.com',
                },
                {
                  provider: 'openrouter',
                  displayName: 'openrouter',
                  settingsNs: 'llm-pi-ai',
                  settingsPath: ['providers', 'openrouter'],
                  declared: false,
                  defaultBaseURL: 'https://openrouter.ai/api/v1',
                  nativeAuth: { env: ['OPENROUTER_API_KEY'] },
                },
              ],
            })),
            discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
          },
          session: {
            modelCatalog: vi.fn(async () => ({
              ok: true as const,
              value: {
                groups: [
                  {
                    id: 'deepseek-official',
                    name: 'DeepSeek',
                    models: [
                      { id: 'deepseek-flash', name: 'DeepSeek Flash' },
                      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
                    ],
                  },
                  ...(accountSignedIn
                    ? [
                        {
                          id: 'deepseek-account',
                          name: 'DeepSeek Account',
                          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
                        },
                      ]
                    : []),
                ],
              },
            })),
          },
          credentials: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                DEEPSEEK_API_KEY: { configured: false, writable: true },
                OPENROUTER_API_KEY: { configured: true, source: 'env', writable: true },
              },
            })),
            set: credSet,
            unset: vi.fn(async () => ({ ok: true as const, value: {} })),
          },
          settings: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                writable: true,
                namespaces: [
                  {
                    ns: 'llm-deepseek',
                    value: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [] },
                    revision: 1,
                  },
                  {
                    ns: 'llm-pi-ai',
                    value: { providers: {} },
                    user: { providers: {} },
                    base: { providers: {} },
                    revision: 3,
                  },
                ],
              },
            })),
            mutate: vi.fn(async (ns: string, ops: readonly unknown[], rev?: number) => {
              mutateCalls.push({ ns, ops, rev })
              return { ok: true as const, value: { ns, value: {}, revision: (rev ?? 0) + 1 } }
            }),
          },
        },
      },
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })

    await adapter.models.load()
    const snap = adapter.models.state.getSnapshot()
    // Unsigned-in deepseek-account is filtered out (matches upstream DSH)
    expect(snap.providers.find(p => p.provider === 'deepseek-account')).toBeUndefined()
    expect(snap.providers.find(p => p.provider === 'deepseek-official')?.catalogModelCount).toBe(2)

    const orRow = snap.providers.find(p => p.provider === 'openrouter')!
    expect(orRow.keyConfigured).toBe(true)
    expect(orRow.keySource).toBe('env')
    expect(orRow.configured).toBe(false)

    // 1 (P1-02): One-click enable (saveProviderConfig with empty patch) materializes curated empty profile
    // for env-backed dormant built-in provider so it never dumps 400+ catalog models into global selects.
    await adapter.models.saveProviderConfig('openrouter', {})
    expect(mutateCalls[mutateCalls.length - 1]).toEqual({
      ns: 'llm-pi-ai',
      ops: [
        { op: 'set', path: ['providers', 'openrouter', 'modelSelectionMode'], value: 'curated' },
        { op: 'set', path: ['providers', 'openrouter', 'models'], value: [] },
      ],
      rev: 3,
    })

    // 2 (P1-02): setApiKey on dormant built-in openrouter binds `apiKeyEnv` AND initializes curated empty models
    await adapter.models.setApiKey('OPENROUTER_API_KEY', 'sk-or-v1-test-key', 'openrouter')
    expect(credSet).toHaveBeenCalledWith('OPENROUTER_API_KEY', 'sk-or-v1-test-key')
    expect(mutateCalls[mutateCalls.length - 1]).toEqual({
      ns: 'llm-pi-ai',
      ops: [
        { op: 'set', path: ['providers', 'openrouter', 'apiKeyEnv'], value: 'OPENROUTER_API_KEY' },
        { op: 'set', path: ['providers', 'openrouter', 'modelSelectionMode'], value: 'curated' },
        { op: 'set', path: ['providers', 'openrouter', 'models'], value: [] },
      ],
      rev: 3,
    })

    // 3. When deepseek-account IS signed in (has catalog models), it appears with accountAvailable: true
    accountSignedIn = true
    await adapter.models.load()
    const accountRow = adapter.models.state
      .getSnapshot()
      .providers.find(p => p.provider === 'deepseek-account')
    expect(accountRow).toBeDefined()
    expect(accountRow?.accountAvailable).toBe(true)
    expect(accountRow?.catalogModelCount).toBe(1)

    adapter.dispose()
  })

  it('reloads model catalog counts live when Host emits llm/models-updated and stops after dispose', async () => {
    const remoteListeners = new Map<string, Set<() => void>>()
    let googleModels = [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ]
    const modelCatalogSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        groups: [
          {
            id: 'google',
            name: 'Google',
            models: googleModels,
          },
        ],
      },
    }))

    const adapter = createLiveSettingsAdapter({
      ctx: {
        remote: {
          $on(eventName: string, listener: () => void) {
            let bucket = remoteListeners.get(eventName)
            if (!bucket) {
              bucket = new Set()
              remoteListeners.set(eventName, bucket)
            }
            bucket.add(listener)
            return () => {
              bucket?.delete(listener)
            }
          },
          llm: {
            listProviders: vi.fn(async () => ({
              ok: true as const,
              value: [{ id: 'google', name: 'Google' }],
            })),
            listConfigurableProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                {
                  provider: 'google',
                  displayName: 'Google',
                  settingsNs: 'llm-pi-ai',
                  settingsPath: ['providers', 'google'],
                  declared: false,
                  defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
                  nativeAuth: { env: ['GEMINI_API_KEY'] },
                },
              ],
            })),
            discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
          },
          session: {
            modelCatalog: modelCatalogSpy,
          },
          credentials: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: { GEMINI_API_KEY: { configured: true, source: 'file', writable: true } },
            })),
            set: vi.fn(async () => ({ ok: true as const, value: {} })),
            unset: vi.fn(async () => ({ ok: true as const, value: {} })),
          },
          settings: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                writable: true,
                namespaces: [
                  {
                    ns: 'llm-pi-ai',
                    value: { providers: { google: {} } },
                    user: { providers: { google: {} } },
                    base: { providers: {} },
                    revision: 1,
                  },
                ],
              },
            })),
            mutate: vi.fn(async () => ({ ok: true as const, value: { ns: 'llm-pi-ai', value: {}, revision: 2 } })),
          },
        },
      },
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })

    await adapter.models.load()
    expect(adapter.models.state.getSnapshot().providers.find(p => p.provider === 'google')?.catalogModelCount).toBe(2)

    googleModels = [...googleModels, { id: 'gemini-3-pro', name: 'Gemini 3 Pro' }]
    for (const listener of remoteListeners.get('llm/models-updated') ?? []) listener()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.models.state.getSnapshot().providers.find(p => p.provider === 'google')?.catalogModelCount).toBe(3)

    const callsBeforeDispose = modelCatalogSpy.mock.calls.length
    adapter.dispose()
    expect(remoteListeners.get('llm/models-updated')?.size ?? 0).toBe(0)
    for (const listener of remoteListeners.get('llm/models-updated') ?? []) listener()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(modelCatalogSpy.mock.calls.length).toBe(callsBeforeDispose)
  })

  it('5E-7: wires live browser adapter (form, snapshot, actions, SSE, dispose) and re-localizes plugin metadata on live locale switch', async () => {
    const browserTopic = createTestObservable<unknown>(null)
    const browserFormSet = vi.fn(async () => true)
    const browserFormObs = createTestObservable({
      status: 'ready' as const,
      value: {
        enabled: true,
        defaultHeadless: true,
        idleTimeoutMinutes: 15,
        viewportWidth: 1280,
        viewportHeight: 800,
        executablePath: '',
        customCdpUrl: '',
      },
      writable: true,
    })

    let activeLocale: 'zh' | 'en' = 'zh'
    const localeListeners = new Set<() => void>()

    const fetchCalls: Array<{ url: string; method: string; body?: string }> = []
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url)
      const method = init?.method ?? 'GET'
      fetchCalls.push({ url: target, method, body: init?.body ? String(init.body) : undefined })
      if (target.includes('/api/apsis/browser/snapshot')) {
        return createJsonResponse({
          status: 'running',
          mode: 'headless',
          enabled: true,
          url: 'https://example.com',
          title: 'Example',
          executableLabel: 'Chrome 132',
          idleTimeoutMs: 900_000,
          customCdpConfigured: false,
          error: null,
        })
      }
      if (target.includes('/api/apsis/browser/actions')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { action?: string; cdpUrl?: string }
        if (parsed.action === 'testRemoteCdp') {
          return createJsonResponse({
            ok: true,
            summary: 'Connected to Chrome/132.0 (3 tabs).',
            detail: {
              browser: 'Chrome/132.0',
              targetsCount: 3,
            },
          })
        }
        if (parsed.action === 'close') {
          return createJsonResponse({
            ok: true,
            snapshot: {
              status: 'idle',
              mode: 'headless',
              enabled: true,
              url: '',
              title: '',
              executableLabel: 'Chrome 132',
              idleTimeoutMs: 900_000,
              customCdpConfigured: false,
              error: null,
            },
          })
        }
      }
      return createJsonResponse({})
    })

    const coreClient: ApsisCoreInfraClientLike = {
      store: createTestObservable<ApsisCoreInfraSnapshotLike | null>(null),
      topicStore<T>(topic: string) {
        if (topic === 'browser') {
          return browserTopic as unknown as HostObservable<T | null>
        }
        return createTestObservable<T | null>(null)
      },
    }

    const ctx: LiveSettingsContextLike = {
      get(name: string) {
        if (name === 'apsisCoreInfraClient') return coreClient
        return undefined
      },
      locale: {
        getLocale: () => ({
          active: activeLocale,
          locales: [
            { id: 'zh', label: '简体中文' },
            { id: 'en', label: 'English' },
          ],
        }),
        setLocale(next: string) {
          activeLocale = next.startsWith('en') ? 'en' : 'zh'
          for (const fn of [...localeListeners]) fn()
        },
        subscribe(fn: () => void) {
          localeListeners.add(fn)
          return () => {
            localeListeners.delete(fn)
          }
        },
      },
      configForms: {
        get(id: string) {
          if (id === 'apsis-browser') {
            return {
              getSnapshot: browserFormObs.getSnapshot,
              subscribe: browserFormObs.subscribe,
              set: browserFormSet,
            }
          }
          return undefined
        },
      },
      remote: {
        pluginManager: {
          listPlugins: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                entryId: 'apsis-browser',
                moduleName: '@apsis-ai/browser',
                enabled: true,
                fiberPhase: 'active' as const,
                meta: {
                  title: { zh: '星回独立浏览器', en: 'Apsis Browser' },
                  description: { zh: '内置无头与接管浏览器', en: 'Built-in browser automation' },
                },
              },
            ],
          })),
        },
      },
    }

    const adapter = createLiveSettingsAdapter({
      ctx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    // 1. Live browser snapshot, field clamping, testRemoteCdp, close, and SSE update
    expect(browserTopic.listenerCount()).toBe(1)
    await adapter.browser.refresh()
    expect(adapter.browser.state.getSnapshot().snapshot?.status).toBe('running')
    expect(adapter.browser.state.getSnapshot().snapshot?.executableLabel).toBe('Chrome 132')

    await adapter.browser.updateField('idleTimeoutMinutes', 500)
    expect(browserFormSet).toHaveBeenCalledWith('idleTimeoutMinutes', 240)
    await adapter.browser.updateField('viewportWidth', 100)
    expect(browserFormSet).toHaveBeenCalledWith('viewportWidth', 360)
    await adapter.browser.updateField('customCdpUrl', '  http://127.0.0.1:9222  ')
    expect(browserFormSet).toHaveBeenCalledWith('customCdpUrl', 'http://127.0.0.1:9222')

    const cdpRes = await adapter.browser.testRemoteCdp('http://127.0.0.1:9222')
    expect(cdpRes).toEqual({
      ok: true,
      browser: 'Chrome/132.0',
      targetsCount: 3,
      summary: 'Connected to Chrome/132.0 (3 tabs).',
    })

    await adapter.browser.closeBrowser()
    expect(adapter.browser.state.getSnapshot().snapshot?.status).toBe('idle')

    browserTopic.set({
      status: 'paused_for_human',
      mode: 'visible',
      enabled: true,
      url: 'https://login.example.com',
      title: 'Sign in',
      executableLabel: 'Chrome 132',
      idleTimeoutMs: 900_000,
      customCdpConfigured: false,
      error: null,
    })
    expect(adapter.browser.state.getSnapshot().snapshot?.status).toBe('paused_for_human')

    // 2. Live plugin inventory re-localizes immediately on locale switch without reload
    await adapter.plugins.load()
    expect(adapter.plugins.state.getSnapshot().plugins[0]?.title).toBe('星回独立浏览器')
    expect(adapter.plugins.state.getSnapshot().plugins[0]?.description).toBe('内置无头与接管浏览器')

    adapter.appearance.setLocale('en')
    expect(adapter.plugins.state.getSnapshot().plugins[0]?.title).toBe('Apsis Browser')
    expect(adapter.plugins.state.getSnapshot().plugins[0]?.description).toBe(
      'Built-in browser automation',
    )

    // 3. Dispose cleans up SSE & locale listeners
    adapter.dispose()
    expect(browserTopic.listenerCount()).toBe(0)
    expect(browserFormObs.listenerCount()).toBe(0)
    expect(localeListeners.size).toBe(0)
  })

  it('5E-7 Codex regressions: atomic browser updateFields, SSE epoch vs stale GET, body abort on dispose, plugin load race, CLI ui-mode override, strict CDP ok', async () => {
    const browserTopic = createTestObservable<unknown>(null)
    const mutateSpy = vi.fn(async () => true)
    const browserFormObs = createTestObservable({
      status: 'ready' as const,
      value: {
        enabled: true,
        defaultHeadless: true,
        idleTimeoutMinutes: 15,
        viewportWidth: 1280,
        viewportHeight: 800,
        executablePath: '',
        customCdpUrl: '',
      },
      writable: true,
    })

    let resolveDelayedGet!: (res: Response) => void
    let capturedBodyAbortSignal: AbortSignal | undefined
    let resolveHangingJson!: (val: unknown) => void
    let pluginCall = 0
    let resolvePlugin1!: (val: unknown) => void
    let resolvePlugin2!: (val: unknown) => void

    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('/api/apsis/browser/snapshot')) {
        if (capturedBodyAbortSignal === undefined) {
          capturedBodyAbortSignal = init?.signal ?? undefined
          return new Promise<Response>(r => {
            resolveDelayedGet = r
          })
        }
        return Promise.resolve(
          createJsonResponse({
            status: 'idle',
            mode: 'headless',
            enabled: true,
            idleTimeoutMs: 900_000,
          }),
        )
      }
      if (target.includes('/api/apsis/browser/actions')) {
        // HTTP 200 `{}` MUST NOT report ok: true
        return Promise.resolve(createJsonResponse({}))
      }
      if (target.includes('/api/apsis/ui-mode') && init?.method === 'POST') {
        return Promise.resolve(
          createJsonResponse({
            ok: true,
            result: {
              mode: 'apsis',
              requestedMode: 'native',
              changed: true,
              hotSwitched: false,
              restartRequired: false,
              overriddenByCliPatch: true,
            },
          }),
        )
      }
      return Promise.resolve(createJsonResponse({}))
    })

    const coreClient: ApsisCoreInfraClientLike = {
      store: createTestObservable<ApsisCoreInfraSnapshotLike | null>(null),
      topicStore<T>(topic: string) {
        if (topic === 'browser') return browserTopic as unknown as HostObservable<T | null>
        return createTestObservable<T | null>(null)
      },
    }

    const adapter = createLiveSettingsAdapter({
      ctx: {
        get(name: string) {
          if (name === 'apsisCoreInfraClient') return coreClient
          return undefined
        },
        configForms: {
          get(id: string) {
            if (id === 'apsis-browser') {
              return {
                getSnapshot: browserFormObs.getSnapshot,
                subscribe: browserFormObs.subscribe,
                set: vi.fn(async () => true),
                mutate: mutateSpy,
              }
            }
            return undefined
          },
        },
        remote: {
          pluginManager: {
            listPlugins: vi.fn(() => {
              pluginCall += 1
              return new Promise(r => {
                if (pluginCall === 1) resolvePlugin1 = r
                else resolvePlugin2 = r
              }) as never
            }),
          },
        },
      },
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    // 1. Stale GET resolving after newer SSE MUST NOT overwrite paused_for_human
    const slowGet = adapter.browser.refresh()
    browserTopic.set({
      status: 'paused_for_human',
      mode: 'visible',
      enabled: true,
      idleTimeoutMs: 900_000,
    })
    expect(adapter.browser.state.getSnapshot().snapshot?.status).toBe('paused_for_human')
    resolveDelayedGet(
      createJsonResponse({
        status: 'running',
        mode: 'headless',
        enabled: true,
        idleTimeoutMs: 900_000,
      }),
    )
    await slowGet
    expect(adapter.browser.state.getSnapshot().snapshot?.status).toBe('paused_for_human')

    // 2. Atomic updateFields rejects invalid customCdpUrl with zero writes, and batches valid fields via mutate()
    await expect(
      adapter.browser.updateFields!({ viewportWidth: 1440, customCdpUrl: 'ftp://invalid.test' }),
    ).rejects.toThrow(/http|ws/i)
    expect(mutateSpy).not.toHaveBeenCalled()

    await adapter.browser.updateFields!({
      viewportWidth: 1440,
      viewportHeight: 900,
      customCdpUrl: 'http://127.0.0.1:9222',
    })
    expect(mutateSpy).toHaveBeenCalledTimes(1)
    expect(mutateSpy).toHaveBeenCalledWith([
      { op: 'set', path: ['viewportWidth'], value: 1440 },
      { op: 'set', path: ['viewportHeight'], value: 900 },
      { op: 'set', path: ['customCdpUrl'], value: 'http://127.0.0.1:9222' },
    ])

    // 3. HTTP 200 `{}` on testRemoteCdp MUST return ok: false
    const emptyRes = await adapter.browser.testRemoteCdp('http://127.0.0.1:9222')
    expect(emptyRes.ok).toBe(false)

    // 4. CLI-overridden ui-mode switch preserves mode: 'apsis' + overriddenByCliPatch: true
    await adapter.appearance.switchToNativeUi()
    expect(adapter.appearance.uiMode.getSnapshot()).toMatchObject({
      status: 'ready',
      mode: 'apsis',
      requestedMode: 'native',
      overriddenByCliPatch: true,
    })

    // 5. Concurrent loadPlugins: out-of-order older response MUST NOT roll back newer list
    const load1 = adapter.plugins.load()
    const load2 = adapter.plugins.load()
    resolvePlugin2({
      ok: true,
      value: [{ entryId: 'new-plugin', moduleName: '@apsis-ai/new', enabled: true }],
    })
    await load2
    expect(adapter.plugins.state.getSnapshot().plugins.map(p => p.id)).toEqual(['new-plugin'])
    resolvePlugin1({
      ok: true,
      value: [{ entryId: 'old-plugin', moduleName: '@apsis-ai/old', enabled: true }],
    })
    await load1
    expect(adapter.plugins.state.getSnapshot().plugins.map(p => p.id)).toEqual(['new-plugin'])

    // 6. Hot-unload drops form from ready -> writable becomes false & snapshot refreshes
    browserFormObs.set({ status: 'unavailable' as never, value: {} as never, writable: true })
    expect(adapter.browser.state.getSnapshot().writable).toBe(false)

    // 7. Disposing adapter aborts adapter-lifetime signal (even during pending body reads) and blocks further writes
    let markJsonStarted!: () => void
    const jsonStarted = new Promise<void>(r => {
      markJsonStarted = r
    })
    const fakeHangingResp = {
      ok: true,
      status: 200,
      json: () => {
        markJsonStarted()
        return new Promise(r => {
          resolveHangingJson = r
        })
      },
    } as unknown as Response
    fetchMock.mockImplementationOnce((_u, init) => {
      capturedBodyAbortSignal = init?.signal ?? undefined
      return Promise.resolve(fakeHangingResp)
    })
    const hangingRefresh = adapter.browser.refresh()
    await jsonStarted
    expect(capturedBodyAbortSignal?.aborted).toBe(false)
    adapter.dispose()
    expect(capturedBodyAbortSignal?.aborted).toBe(true)
    resolveHangingJson({})
    await hangingRefresh
    await expect(adapter.browser.updateField('enabled', false)).rejects.toThrow(/disposed/i)
  })

  it('re-fetches models and catalog automatically when remote.llm/settings/session register late via internal/service', async () => {
    const services = new Map<string, unknown>()
    const serviceListeners = new Set<() => void>()
    const lateCtx = {
      get: (name: string) => services.get(name),
      on: (event: string, listener: () => void) => {
        if (event === 'internal/service') {
          serviceListeners.add(listener)
          return () => {
            serviceListeners.delete(listener)
          }
        }
        return () => {}
      },
    } as unknown as LiveSettingsContextLike

    const adapter = createLiveSettingsAdapter({
      ctx: lateCtx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })

    // Initial load before any remote service is injected -> gracefully settles empty
    await adapter.models.load()
    expect(adapter.models.state.getSnapshot().providers).toEqual([])
    expect(adapter.models.state.getSnapshot().writable).toBe(false)

    // Stage 1: remote.llm + remote.settings arrive, remote.session is still pending
    services.set('remote.llm', {
      listProviders: vi.fn(async () => ({ ok: true as const, value: [] })),
      listConfigurableProviders: vi.fn(async () => ({
        ok: true as const,
        value: [
          {
            provider: 'openai',
            displayName: 'OpenAI',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'openai'],
            nativeAuth: { env: ['OPENAI_API_KEY'] },
          },
        ],
      })),
    })
    services.set('remote.settings', {
      describe: vi.fn(async () => ({
        ok: true as const,
        value: { writable: true, namespaces: [] },
      })),
    })
    for (const fn of serviceListeners) fn()
    await vi.waitFor(() => {
      expect(adapter.models.state.getSnapshot().writable).toBe(true)
      expect(adapter.models.state.getSnapshot().providers).toHaveLength(1)
    })

    // Stage 2: remote.session arrives slightly later -> automatically refreshes catalogGroups
    services.set('remote.session', {
      modelCatalog: vi.fn(async () => ({
        ok: true as const,
        value: {
          groups: [
            {
              id: 'deepseek-account',
              name: 'DeepSeek Account',
              models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }],
            },
          ],
        },
      })),
    })
    for (const fn of serviceListeners) fn()
    await vi.waitFor(() => {
      expect(adapter.models.state.getSnapshot().catalogGroups).toHaveLength(1)
      expect(adapter.models.state.getSnapshot().catalogGroups[0]?.id).toBe('deepseek-account')
      expect(adapter.models.state.getSnapshot().catalogLoaded).toBe(true)
    })

    adapter.dispose()
  })

  it('queues a follow-up reload when remote.session registers mid-flight during initial loadModels (#5)', async () => {
    const services = new Map<string, unknown>()
    const serviceListeners = new Set<() => void>()
    let resolveDescribe!: (val: { ok: true; value: { writable: true; namespaces: [] } }) => void
    services.set('remote.llm', {
      listProviders: vi.fn(async () => ({ ok: true as const, value: [] })),
      listConfigurableProviders: vi.fn(async () => ({ ok: true as const, value: [] })),
    })
    services.set('remote.settings', {
      describe: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise(r => {
              resolveDescribe = r
            }),
        )
        .mockImplementation(async () => ({
          ok: true as const,
          value: { writable: true, namespaces: [] },
        })),
    })

    const adapter = createLiveSettingsAdapter({
      ctx: {
        get: (name: string) => services.get(name),
        on: (event: string, listener: () => void) => {
          if (event === 'internal/service') {
            serviceListeners.add(listener)
            return () => {
              serviceListeners.delete(listener)
            }
          }
          return () => {}
        },
      } as unknown as LiveSettingsContextLike,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })

    // Start first load while remote.session is still missing
    const firstLoad = adapter.models.load()
    expect(adapter.models.state.getSnapshot().status).toBe('loading')

    // Inject remote.session WHILE firstLoad is still in flight
    const modelCatalogSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] }],
      },
    }))
    services.set('remote.session', { modelCatalog: modelCatalogSpy })
    for (const fn of serviceListeners) fn()

    // Finish first load -> queued reload must immediately fire and fetch modelCatalog!
    resolveDescribe({ ok: true, value: { writable: true, namespaces: [] } })
    await firstLoad

    await vi.waitFor(() => {
      expect(modelCatalogSpy).toHaveBeenCalledTimes(1)
      expect(adapter.models.state.getSnapshot().catalogGroups).toHaveLength(1)
      expect(adapter.models.state.getSnapshot().catalogLoaded).toBe(true)
    })

    adapter.dispose()
  })

  it('UX-7.4: atomically persists default primary model (clearing reasoningEffort), supports allowUnauthenticated & builtin models unset, catalog refresh, and DeepSeek account OAuth', async () => {
    const defaultFormMutate = vi.fn(async () => true)
    const defaultFormObs = createTestObservable({
      status: 'ready' as const,
      value: { provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'high' },
      writable: true,
      revision: 3,
    })
    const coreFormMutate = vi.fn(async () => true)
    const coreFormObs = createTestObservable({
      status: 'ready' as const,
      value: { organizerModel: { provider: 'google', model: 'gemini-2.5-flash' } },
      writable: true,
      revision: 2,
    })

    const settingsMutate = vi.fn(async () => ({
      ok: true as const,
      value: { ns: 'llm-pi-ai', value: {}, revision: 2 },
    }))
    const accountListeners: Array<(snap: unknown) => void> = []
    const startSignIn = vi.fn(async () => ({
      ok: true as const,
      value: {
        status: 'unauthenticated' as const,
        attempt: {
          id: 'att-ux74',
          phase: 'waiting-browser' as const,
          authorizeUrl: 'https://auth.deepseek.test/login',
        },
      },
    }))
    const cancelSignIn = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const signOut = vi.fn(async () => ({ ok: true as const, value: undefined }))

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/apsis/llm-pi/catalog/refresh' && init?.method === 'POST') {
        return createJsonResponse({
          ok: true,
          outcome: {
            status: 'updated',
            changedProviders: ['openrouter', 'google'],
            acceptedModels: 42,
            rejectedModels: 0,
          },
        })
      }
      return createJsonResponse({ ok: true })
    })

    const ctx: LiveSettingsContextLike = {
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'account-ui/change') {
          accountListeners.push(listener as (snap: unknown) => void)
          return () => {}
        }
        return () => {}
      },
      configForms: {
        get(id: string) {
          if (id === 'agent-default-model') {
            return {
              getSnapshot: defaultFormObs.getSnapshot,
              subscribe: defaultFormObs.subscribe,
              set: vi.fn(async () => true),
              mutate: defaultFormMutate,
            }
          }
          if (id === 'apsis-core-infra') {
            return {
              getSnapshot: coreFormObs.getSnapshot,
              subscribe: coreFormObs.subscribe,
              set: vi.fn(async () => true),
              mutate: coreFormMutate,
            }
          }
          return undefined as never
        },
      },
      remote: {
        $host: { isLoopback: true },
        llm: {
          listProviders: vi.fn(async () => ({
            ok: true as const,
            value: [{ id: 'openrouter', name: 'OpenRouter' }],
          })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'openrouter',
                displayName: 'openrouter',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'openrouter'],
                declared: false,
                defaultBaseURL: 'https://openrouter.ai/api/v1',
              },
              {
                provider: 'ollama-local',
                displayName: 'ollama-local',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'ollama-local'],
                declared: true,
              },
            ],
          })),
          discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
        },
        session: {
          modelCatalog: vi.fn(async () => ({
            ok: true as const,
            value: {
              default: { provider: 'openai', model: 'gpt-4.1' },
              groups: [
                {
                  id: 'openai',
                  name: 'OpenAI',
                  models: [{ id: 'gpt-4.1', name: 'GPT-4.1' }],
                },
                {
                  id: 'deepseek-official',
                  name: 'DeepSeek',
                  models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
                },
              ],
            },
          })),
        },
        credentials: {
          describe: vi.fn(async () => ({ ok: true as const, value: {} })),
          set: vi.fn(async () => ({ ok: true as const, value: undefined })),
          unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              writable: true,
              hasDocument: true,
              namespaces: [
                {
                  ns: 'llm-pi-ai',
                  revision: 5,
                  value: {
                    providers: {
                      openrouter: { models: [{ id: 'anthropic/claude-sonnet-4.5' }] },
                      'ollama-local': {
                        api: 'openai-completions',
                        baseURL: 'http://127.0.0.1:11434/v1',
                        allowUnauthenticated: true,
                        models: [{ id: 'llama3.3' }],
                      },
                    },
                  },
                },
              ],
            },
          })),
          mutate: settingsMutate,
        },
        account: {
          startSignIn,
          cancelSignIn,
          signOut,
        },
      },
    }

    const adapter = createLiveSettingsAdapter({
      ctx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    await adapter.models.load()
    const snap = adapter.models.state.getSnapshot()
    expect(snap.defaultModel).toEqual({
      provider: 'openai',
      model: 'gpt-4.1',
      reasoningEffort: 'high',
    })
    expect(snap.auxiliarySlots.auxiliary.configured).toEqual({
      provider: 'google',
      model: 'gemini-2.5-flash',
    })
    expect(snap.providers.find(p => p.provider === 'openrouter')?.declared).toBe(false)
    expect(snap.providers.find(p => p.provider === 'ollama-local')?.declared).toBe(true)
    expect(snap.providers.find(p => p.provider === 'ollama-local')?.allowUnauthenticated).toBe(true)

    // 1. setDefaultModel atomically sets provider/model AND unsets stale reasoningEffort
    await adapter.models.setDefaultModel!({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
    expect(defaultFormMutate).toHaveBeenCalledWith([
      { op: 'set', path: ['provider'], value: 'deepseek-official' },
      { op: 'set', path: ['model'], value: 'deepseek-chat' },
      { op: 'unset', path: ['reasoningEffort'] },
    ])

    // 2 (P1-02): Clearing models on built-in llm-pi-ai sets curated mode + models: [] (never unsets/rebounds to 400+ models)
    await adapter.models.saveProviderConfig('openrouter', { models: [] })
    expect(settingsMutate).toHaveBeenCalledWith(
      'llm-pi-ai',
      [
        { op: 'set', path: ['providers', 'openrouter', 'modelSelectionMode'], value: 'curated' },
        { op: 'set', path: ['providers', 'openrouter', 'models'], value: [] },
      ],
      5,
    )
    expect(adapter.models.state.getSnapshot().lastMutatedRevisions?.['llm-pi-ai']).toBe(2)
    await adapter.models.saveProviderConfig('ollama-local', {
      allowUnauthenticated: false,
      models: [],
    })
    expect(settingsMutate).toHaveBeenCalledWith(
      'llm-pi-ai',
      [
        { op: 'set', path: ['providers', 'ollama-local', 'allowUnauthenticated'], value: false },
        { op: 'set', path: ['providers', 'ollama-local', 'models'], value: [] },
      ],
      5,
    )

    // 3. refreshCatalog hits POST /api/apsis/llm-pi/catalog/refresh
    const refreshRes = await adapter.models.refreshCatalog!()
    expect(refreshRes.ok).toBe(true)
    expect(refreshRes.status).toBe('updated')
    expect(refreshRes.changedProviders).toEqual(['openrouter', 'google'])

    // 4. DeepSeek Account OAuth lifecycle (start -> waiting -> cancel -> signed-in event -> signOut)
    await adapter.models.startDeepSeekSignIn!()
    expect(startSignIn).toHaveBeenCalledTimes(1)
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.phase).toBe('waiting')
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.authorizeUrl).toBe(
      'https://auth.deepseek.test/login',
    )

    await adapter.models.cancelDeepSeekSignIn!()
    expect(cancelSignIn).toHaveBeenCalledWith('att-ux74')
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.phase).toBe('idle')

    for (const listener of accountListeners) {
      listener({
        view: { status: 'credential-stored' },
        details: { profile: { status: 'ready', value: { name: 'Dev User', contact: 'dev@example.com' } } },
      })
    }
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.signedIn).toBe(true)
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.profileName).toBe('Dev User')

    await adapter.models.signOutDeepSeek!()
    expect(signOut).toHaveBeenCalledTimes(1)
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.signedIn).toBe(false)

    adapter.dispose()
  })

  it('(#109) enforces curated mode on built-in enable/setApiKey, unsets apiKeyEnv on keyless, merges+unsets modelOverrides, reports legacySplit, and hardens DeepSeek OAuth races', async () => {
    const coreFormObs = createTestObservable({
      status: 'ready' as const,
      value: {
        // Empty auxiliaryModel must NOT mask legacy organizerModel/judgeModel (P2-07)
        auxiliaryModel: { provider: '', model: '' },
        organizerModel: { provider: 'google', model: 'gemini-2.5-flash' },
        judgeModel: { provider: 'openai', model: 'gpt-4.1-mini' },
      },
      writable: true,
      revision: 1,
    })

    let liveNamespaceRev = 7
    const mutateCalls: Array<{ ns: string; ops: readonly unknown[]; expectedRev?: number }> = []
    const settingsMutate = vi.fn(
      async (ns: string, ops: readonly unknown[], expectedRev?: number) => {
        mutateCalls.push({ ns, ops, expectedRev })
        liveNamespaceRev += 1
        return {
          ok: true as const,
          value: { ns, value: {}, revision: liveNamespaceRev },
        }
      },
    )
    const credentialsSet = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const credentialsUnset = vi.fn(async () => ({ ok: true as const, value: undefined }))

    const accountListeners: Array<(snap: unknown) => void> = []
    let accountSnapshotFromService: unknown = { view: { status: 'unauthenticated' } }

    let releaseStart1!: () => void
    const start1Gate = new Promise<void>(resolve => {
      releaseStart1 = resolve
    })
    let startCallIndex = 0
    const startSignIn = vi.fn(async () => {
      startCallIndex += 1
      if (startCallIndex === 1) {
        // Case A: Early SSE `waiting-browser` arrives before `startSignIn` resolves
        await start1Gate
        return {
          ok: true as const,
          value: {
            status: 'unauthenticated' as const,
            attempt: { id: 'att-early', phase: 'starting' as const },
          },
        }
      }
      if (startCallIndex === 2) {
        // Case B: Slow attempt 2 superseded by attempt 3
        await new Promise<void>(resolve => setTimeout(resolve, 25))
        return {
          ok: true as const,
          value: {
            status: 'unauthenticated' as const,
            attempt: { id: 'att-stale', phase: 'waiting-browser' as const, authorizeUrl: 'https://auth.deepseek.test/stale' },
          },
        }
      }
      return {
        ok: true as const,
        value: {
          status: 'unauthenticated' as const,
          attempt: { id: 'att-fresh', phase: 'waiting-browser' as const, authorizeUrl: 'https://auth.deepseek.test/fresh' },
        },
      }
    })
    let failCancelOnce = true
    const cancelSignIn = vi.fn(async () => {
      if (failCancelOnce) {
        failCancelOnce = false
        return { ok: false as const, error: { message: 'cancel rejected' } }
      }
      return { ok: true as const, value: undefined }
    })
    const signOut = vi.fn(async () => {
      // Simulate stale accountUi.getSnapshot() transiently returning credential-stored right after signOut
      accountSnapshotFromService = { view: { status: 'credential-stored' } }
      return { ok: true as const, value: undefined }
    })

    const openedPopups: Array<{
      closed: boolean
      location: { href: string; replace: ReturnType<typeof vi.fn> }
      close: ReturnType<typeof vi.fn>
      focus: ReturnType<typeof vi.fn>
    }> = []
    const origWindow = (globalThis as unknown as { window?: unknown }).window
    ;(globalThis as unknown as { window: unknown }).window = {
      location: { origin: 'http://127.0.0.1:4321' },
      open: vi.fn(() => {
        const loc = {
          href: 'about:blank',
          replace: vi.fn((url: string) => {
            loc.href = url
          }),
        }
        const p = {
          closed: false,
          location: loc,
          close: vi.fn(() => {
            p.closed = true
          }),
          focus: vi.fn(),
        }
        openedPopups.push(p)
        return p
      }),
    }

    const ctx: LiveSettingsContextLike = {
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'account-ui/change') {
          accountListeners.push(listener as (snap: unknown) => void)
          return () => {}
        }
        return () => {}
      },
      accountUi: {
        getSnapshot: () => accountSnapshotFromService as never,
      },
      configForms: {
        get(id: string) {
          if (id === 'apsis-core-infra') {
            return {
              getSnapshot: coreFormObs.getSnapshot,
              subscribe: coreFormObs.subscribe,
              set: vi.fn(async () => true),
              mutate: vi.fn(async () => true),
            }
          }
          return undefined as never
        },
      },
      remote: {
        $host: { isLoopback: true },
        llm: {
          listProviders: vi.fn(async () => ({
            ok: true as const,
            value: [{ id: 'openrouter', name: 'OpenRouter' }],
          })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'openrouter',
                displayName: 'openrouter',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'openrouter'],
                declared: false,
                defaultBaseURL: 'https://openrouter.ai/api/v1',
              },
              {
                provider: 'groq',
                displayName: 'groq',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'groq'],
                declared: false,
                defaultBaseURL: 'https://api.groq.com/openai/v1',
              },
              {
                provider: 'ollama-local',
                displayName: 'ollama-local',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'ollama-local'],
                declared: true,
              },
            ],
          })),
          discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
        },
        session: {
          modelCatalog: vi.fn(async () => ({
            ok: true as const,
            value: { default: null, groups: [] },
          })),
        },
        credentials: {
          describe: vi.fn(async () => ({ ok: true as const, value: {} })),
          set: credentialsSet,
          unset: credentialsUnset,
        },
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              writable: true,
              hasDocument: true,
              namespaces: [
                {
                  ns: 'llm-pi-ai',
                  // Deliberately lag describe revision at 7 to prove lastMutatedRevisions tracks mutate response
                  revision: 7,
                  value: {
                    providers: {
                      openrouter: {
                        models: [{ id: 'anthropic/claude-sonnet-4.5' }],
                        modelOverrides: {
                          'anthropic/claude-sonnet-4.5': {
                            contextWindow: 200_000,
                            reasoning: true,
                          },
                        },
                      },
                      'ollama-local': {
                        api: 'openai-completions',
                        baseURL: 'http://127.0.0.1:11434/v1',
                        apiKeyEnv: 'OLLAMA_LOCAL_API_KEY',
                        allowUnauthenticated: false,
                        models: [{ id: 'llama3.3' }],
                      },
                    },
                  },
                },
              ],
            },
          })),
          mutate: settingsMutate,
        },
        account: {
          startSignIn,
          cancelSignIn,
          signOut,
        },
      },
    }

    try {
      const adapter = createLiveSettingsAdapter({
        ctx,
        appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      })
      await adapter.models.load()
      const snap = adapter.models.state.getSnapshot()

      // P2-07: Empty `{ provider: '', model: '' }` auxiliaryModel falls back to organizerModel & reports legacySplit
      expect(snap.auxiliarySlots.auxiliary.configured).toEqual({
        provider: 'google',
        model: 'gemini-2.5-flash',
      })
      expect(snap.auxiliarySlots.legacySplit).toEqual({
        organizer: { provider: 'google', model: 'gemini-2.5-flash' },
        judge: { provider: 'openai', model: 'gpt-4.1-mini' },
      })
      expect(snap.providers.find(p => p.provider === 'openrouter')?.hasModelOverrides).toBe(true)

      // P1-04 (lossless modelOverrides): Saving models in curated mode preserves user override
      // fields OVER catalog defaults AND retains `modelOverrides` intact for unselected models.
      await adapter.models.saveProviderConfig('openrouter', {
        models: [
          {
            id: 'anthropic/claude-sonnet-4.5',
            name: 'Catalog Default Name',
            contextWindow: 1_000_000,
          },
        ],
      })
      const mergeCall = mutateCalls.at(-1)!
      expect(mergeCall.ops).toEqual([
        { op: 'set', path: ['providers', 'openrouter', 'modelSelectionMode'], value: 'curated' },
        {
          op: 'set',
          path: ['providers', 'openrouter', 'models'],
          value: [
            {
              id: 'anthropic/claude-sonnet-4.5',
              name: 'Catalog Default Name',
              contextWindow: 200_000,
              reasoning: true,
            },
          ],
        },
      ])
      // P1-03: lastMutatedRevisions reflects mutate return revision (8) even when describe lagged at 7
      expect(adapter.models.state.getSnapshot().lastMutatedRevisions?.['llm-pi-ai']).toBe(8)

      // P1-02: setApiKey on unconfigured built-in `groq` binds `apiKeyEnv` and initializes curated empty models
      await adapter.models.setApiKey('GROQ_API_KEY', 'gsk-test-123', 'groq')
      expect(credentialsSet).toHaveBeenCalledWith('GROQ_API_KEY', 'gsk-test-123')
      expect(mutateCalls.at(-1)?.ops).toEqual([
        { op: 'set', path: ['providers', 'groq', 'apiKeyEnv'], value: 'GROQ_API_KEY' },
        { op: 'set', path: ['providers', 'groq', 'modelSelectionMode'], value: 'curated' },
        { op: 'set', path: ['providers', 'groq', 'models'], value: [] },
      ])

      // P2-04: Enabling allowUnauthenticated with clearApiKeyEnv unsets apiKeyEnv without touching global credentials
      await adapter.models.saveProviderConfig('ollama-local', {
        allowUnauthenticated: true,
        clearApiKeyEnv: true,
      })
      expect(credentialsUnset).not.toHaveBeenCalled()
      expect(mutateCalls.at(-1)?.ops).toEqual([
        { op: 'unset', path: ['providers', 'ollama-local', 'apiKeyEnv'] },
        { op: 'set', path: ['providers', 'ollama-local', 'allowUnauthenticated'], value: true },
      ])

      // P2-06 (a): Early `waiting-browser` SSE event arriving before startSignIn resolves is buffered & replayed into popup
      const start1Promise = adapter.models.startDeepSeekSignIn!()
      for (const listener of accountListeners) {
        listener({
          view: {
            status: 'unauthenticated',
            attempt: {
              id: 'att-early',
              phase: 'waiting-browser',
              authorizeUrl: 'https://auth.deepseek.test/early',
            },
          },
        })
      }
      releaseStart1()
      await start1Promise
      expect(openedPopups[0]?.location.href).toContain('https://auth.deepseek.test/early')
      expect(adapter.models.state.getSnapshot().deepSeekAccount?.phase).toBe('waiting')

      // P2-06 (b): cancelDeepSeekSignIn checks cancelRes.ok and throws on server error (never silently claims idle)
      await expect(adapter.models.cancelDeepSeekSignIn!()).rejects.toThrow('cancel rejected')

      // P2-06 (c): Stale cancelled attempt closes ONLY its own popup and never closes newer retry's popup
      const stalePromise = adapter.models.startDeepSeekSignIn!()
      await adapter.models.cancelDeepSeekSignIn!()
      const freshPromise = adapter.models.startDeepSeekSignIn!()
      await Promise.all([stalePromise, freshPromise])
      const stalePopup = openedPopups[1]!
      const freshPopup = openedPopups[2]!
      expect(stalePopup.close).toHaveBeenCalled()
      expect(freshPopup.close).not.toHaveBeenCalled()
      expect(freshPopup.location.href).toContain('https://auth.deepseek.test/fresh')

      // P2-06 (d): Post-signout stale `credential-stored` snapshot from accountUi.getSnapshot() never flips signedIn back to true
      await adapter.models.signOutDeepSeek!()
      expect(adapter.models.state.getSnapshot().deepSeekAccount?.signedIn).toBe(false)
      await adapter.models.load()
      expect(adapter.models.state.getSnapshot().deepSeekAccount?.signedIn).toBe(false)

      adapter.dispose()
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window
      } else {
        ;(globalThis as unknown as { window: unknown }).window = origWindow
      }
    }
  })

  it('(#119 P1-02/P1-03/P2-01/P2-03/P2-06) initializes curated on URL-first setup, isolates DeepSeek relay key ref, pairs mutate value+revision, clears allowUnauthenticated on setApiKey, and handles all 3 OAuth edge cases', async () => {
    let describeRev = 5
    let describeProviders: Record<string, unknown> = {
      'ollama-keyless': {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:11434/v1',
        allowUnauthenticated: true,
        models: [{ id: 'llama3.3' }],
      },
      deepseek: {
        baseURL: 'https://relay.example.com/v1',
        modelSelectionMode: 'curated',
        models: [],
      },
    }
    const mutateCalls: Array<{ ns: string; ops: readonly unknown[]; expectedRev?: number }> = []
    let lagDescribeOnNextMutate = false
    const settingsMutate = vi.fn(
      async (ns: string, ops: readonly unknown[], expectedRev?: number) => {
        mutateCalls.push({ ns, ops, expectedRev })
        const nextRev = describeRev + 1
        const nextProviders = structuredClone(describeProviders)
        if (lagDescribeOnNextMutate) {
          lagDescribeOnNextMutate = false
          nextProviders.openrouter = {
            baseURL: 'https://or-relay.example.com/v1',
            modelSelectionMode: 'curated',
            models: [{ id: 'model-from-mutate' }],
          }
          // Intentionally DO NOT advance `describeRev` / `describeProviders` to simulate stale describe read!
          return {
            ok: true as const,
            value: { ns, revision: nextRev, value: { providers: nextProviders } },
          }
        }
        describeRev = nextRev
        return {
          ok: true as const,
          value: { ns, revision: describeRev, value: { providers: nextProviders } },
        }
      },
    )

    const accountListeners: Array<(snap: unknown) => void> = []
    let releaseFailStart!: () => void
    const failStartGate = new Promise<void>(resolve => {
      releaseFailStart = resolve
    })
    let releaseReused1!: () => void
    const reused1Gate = new Promise<void>(resolve => {
      releaseReused1 = resolve
    })
    let startCall = 0
    const startSignIn = vi.fn(async () => {
      startCall += 1
      if (startCall === 1) {
        await failStartGate
        return {
          ok: true as const,
          value: {
            status: 'unauthenticated' as const,
            attempt: { id: 'att-early-fail', phase: 'initializing' as const },
          },
        }
      }
      if (startCall === 2) {
        // Attempt 1 that will be cancelled & immediately retried with reused attemptId
        await reused1Gate
        return {
          ok: true as const,
          value: {
            status: 'unauthenticated' as const,
            attempt: { id: 'att-reused', phase: 'waiting-browser' as const, authorizeUrl: 'https://auth.deepseek.test/reused' },
          },
        }
      }
      return {
        ok: true as const,
        value: {
          status: 'unauthenticated' as const,
          attempt: { id: 'att-reused', phase: 'waiting-browser' as const, authorizeUrl: 'https://auth.deepseek.test/reused' },
        },
      }
    })
    const cancelSignIn = vi.fn(async () => ({
      ok: true as const,
      // Upstream committing race: cancelSignIn settles with credential-stored!
      value: { status: 'credential-stored' as const, attempt: null },
    }))

    const ctx: LiveSettingsContextLike = {
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'account-ui/change') {
          accountListeners.push(listener as (snap: unknown) => void)
          return () => {}
        }
        return () => {}
      },
      remote: {
        $host: { isLoopback: true },
        llm: {
          listProviders: vi.fn(async () => ({ ok: true as const, value: [] })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'openrouter',
                displayName: 'openrouter',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'openrouter'],
                declared: false,
                defaultBaseURL: 'https://openrouter.ai/api/v1',
                nativeAuth: { env: ['OPENROUTER_API_KEY'] },
              },
              {
                provider: 'deepseek',
                displayName: 'deepseek',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'deepseek'],
                declared: false,
                defaultBaseURL: 'https://api.deepseek.com',
                nativeAuth: { env: ['DEEPSEEK_API_KEY'] },
              },
              {
                provider: 'ollama-keyless',
                displayName: 'ollama-keyless',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'ollama-keyless'],
                declared: true,
              },
            ],
          })),
          discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
        },
        session: {
          modelCatalog: vi.fn(async () => ({ ok: true as const, value: { default: null, groups: [] } })),
        },
        credentials: {
          describe: vi.fn(async refs => {
            const out: Record<string, { configured: boolean; source?: string; writable: boolean }> = {}
            for (const ref of refs) {
              out[ref] =
                ref === 'DEEPSEEK_API_KEY'
                  ? { configured: true, source: 'file', writable: true }
                  : { configured: false, writable: true }
            }
            return { ok: true as const, value: out }
          }),
          set: vi.fn(async () => ({ ok: true as const, value: undefined })),
          unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              writable: true,
              hasDocument: true,
              namespaces: [
                {
                  ns: 'llm-pi-ai',
                  revision: describeRev,
                  value: { providers: structuredClone(describeProviders) },
                },
              ],
            },
          })),
          mutate: settingsMutate,
        },
        account: {
          startSignIn,
          cancelSignIn,
          signOut: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
      },
    }

    const adapter = createLiveSettingsAdapter({
      ctx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })
    await adapter.models.load()

    // P1-03: PI deepseek with custom relay URL & no apiKeyEnv gets isolated DEEPSEEK_RELAY_API_KEY
    // and does NOT show official DEEPSEEK_API_KEY as configured!
    const dsRelayRow = adapter.models.state.getSnapshot().providers.find(p => p.provider === 'deepseek')!
    expect(dsRelayRow.derivedKeyRef).toBe('DEEPSEEK_RELAY_API_KEY')
    expect(dsRelayRow.keyConfigured).toBe(false)

    // P1-02: First-time save of ONLY baseURL on unconfigured built-in `openrouter` MUST atomically
    // write `modelSelectionMode: 'curated'` and `models: []` so subsequent key/keyless never dumps 412 models!
    lagDescribeOnNextMutate = true
    await adapter.models.saveProviderConfig('openrouter', {
      baseURL: 'https://or-relay.example.com/v1',
    })
    expect(mutateCalls.at(-1)?.ops).toEqual([
      { op: 'set', path: ['providers', 'openrouter', 'baseURL'], value: 'https://or-relay.example.com/v1' },
      { op: 'set', path: ['providers', 'openrouter', 'modelSelectionMode'], value: 'curated' },
      { op: 'set', path: ['providers', 'openrouter', 'models'], value: [] },
    ])

    // P2-01: Even though describe() lagged at rev 5, loadModels paired mutate()'s rev 6 + value!
    const syncedOrRow = adapter.models.state.getSnapshot().providers.find(p => p.provider === 'openrouter')!
    expect(syncedOrRow.revision).toBe(6)
    expect(syncedOrRow.models.map(m => m.id)).toEqual(['model-from-mutate'])

    // P2-03: Saving an API key on a keyless provider atomically binds `apiKeyEnv` AND resets `allowUnauthenticated: false`
    await adapter.models.setApiKey('OLLAMA_KEYLESS_API_KEY', 'sk-ollama-key', 'ollama-keyless')
    expect(mutateCalls.at(-1)?.ops).toEqual([
      { op: 'set', path: ['providers', 'ollama-keyless', 'apiKeyEnv'], value: 'OLLAMA_KEYLESS_API_KEY' },
      { op: 'set', path: ['providers', 'ollama-keyless', 'allowUnauthenticated'], value: false },
    ])

    // P2-06 (1): Early `failed` event arriving before `startSignIn` resolves with `initializing` stays `failed` (never regresses to `waiting`)
    const failStartPromise = adapter.models.startDeepSeekSignIn!()
    for (const listener of accountListeners) {
      listener({
        view: {
          status: 'unauthenticated',
          attempt: { id: 'att-early-fail', phase: 'failed', errorCode: 'protocol' },
        },
        failed: true,
      })
    }
    releaseFailStart()
    await failStartPromise
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.phase).toBe('failed')

    // P2-06 (2): Cancel before resolve + immediate retry where host reuses same `att-reused`:
    // stale Attempt 1 resolving MUST NOT cancel Attempt 2's reused attemptId!
    const staleReusedPromise = adapter.models.startDeepSeekSignIn!()
    await adapter.models.cancelDeepSeekSignIn!() // no attemptId yet -> does not call RPC
    expect(cancelSignIn).not.toHaveBeenCalled()
    const freshReusedPromise = adapter.models.startDeepSeekSignIn!()
    await freshReusedPromise
    releaseReused1()
    await staleReusedPromise
    expect(cancelSignIn).not.toHaveBeenCalled()
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.phase).toBe('waiting')
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.attemptId).toBe('att-reused')

    // P2-06 (3): Cancelling an attempt that settled as `credential-stored` transitions honestly to `signed-in` (never `idle`)
    await adapter.models.cancelDeepSeekSignIn!()
    expect(cancelSignIn).toHaveBeenCalledWith('att-reused')
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.signedIn).toBe(true)
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.phase).toBe('signed-in')

    adapter.dispose()
  })

  it('(#128/#135 P1-01/P2-08) atomically isolates explicit shared DEEPSEEK_API_KEY on relay save and publishes connectionGeneration atomically with reloaded providers on host restart', async () => {
    let hostRev = 5
    const genObs = createTestObservable<{ readonly id: number }>({ id: 1 })
    let holdReconnectDescribe: (() => void) | null = null
    const mutateOpsLog: Array<readonly unknown[]> = []
    const ctx: LiveSettingsContextLike = {
      get: (name: string) => (name === 'connection' ? { generation: genObs } : undefined),
      remote: {
        $host: { isLoopback: true },
        llm: {
          listProviders: vi.fn(async () => ({
            ok: true as const,
            value: [{ id: 'deepseek-official', name: 'DeepSeek' }],
          })),
          listConfigurableProviders: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                provider: 'deepseek-official',
                displayName: 'DeepSeek',
                settingsNs: 'llm-deepseek',
                settingsPath: [],
                declared: false,
                defaultBaseURL: 'https://api.deepseek.com',
              },
              {
                provider: 'deepseek',
                displayName: 'deepseek',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'deepseek'],
                declared: false,
                defaultBaseURL: 'https://api.deepseek.com',
              },
              {
                provider: 'openrouter',
                displayName: 'openrouter',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'openrouter'],
                declared: false,
              },
            ],
          })),
          discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
        },
        session: {
          modelCatalog: vi.fn(async () => ({ ok: true as const, value: { default: null, groups: [] } })),
        },
        credentials: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: { DEEPSEEK_API_KEY: { configured: true, source: 'file', writable: true } },
          })),
          set: vi.fn(async () => ({ ok: true as const, value: undefined })),
          unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
        settings: {
          describe: vi.fn(async () => {
            const capturedRev = hostRev
            if (holdReconnectDescribe) {
              await new Promise<void>(resolve => {
                holdReconnectDescribe = resolve
              })
            }
            return {
              ok: true as const,
              value: {
                writable: true,
                hasDocument: true,
                namespaces: [
                  { ns: 'llm-deepseek', revision: 1, value: {} },
                  {
                    ns: 'llm-pi-ai',
                    revision: capturedRev,
                    value: {
                      providers: {
                        deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY', modelSelectionMode: 'curated', models: [] },
                        openrouter: { modelSelectionMode: 'curated', models: [] },
                      },
                    },
                  },
                ],
              },
            }
          }),
          mutate: vi.fn(async (ns: string, ops: readonly unknown[]) => {
            mutateOpsLog.push(ops)
            hostRev += 1
            return {
              ok: true as const,
              value: {
                ns,
                revision: hostRev,
                value: {
                  providers: {
                    deepseek: {
                      baseURL: 'https://relay.example.com/v1',
                      apiKeyEnv: 'DEEPSEEK_RELAY_API_KEY',
                      modelSelectionMode: 'curated',
                      models: [],
                    },
                    openrouter: { modelSelectionMode: 'curated', models: [{ id: 'm1' }] },
                  },
                },
              },
            }
          }),
        },
      },
    }

    const adapter = createLiveSettingsAdapter({
      ctx,
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })
    await adapter.models.load()

    // P1-01 (Round 4): Saving a third-party relay baseURL on PI `deepseek` that explicitly shared
    // `apiKeyEnv: 'DEEPSEEK_API_KEY'` atomically migrates `apiKeyEnv` to `DEEPSEEK_RELAY_API_KEY`!
    await adapter.models.saveProviderConfig('deepseek', { baseURL: 'https://relay.example.com/v1' })
    expect(mutateOpsLog.at(-1)).toEqual([
      { op: 'set', path: ['providers', 'deepseek', 'baseURL'], value: 'https://relay.example.com/v1' },
      { op: 'set', path: ['providers', 'deepseek', 'apiKeyEnv'], value: 'DEEPSEEK_RELAY_API_KEY' },
    ])

    await adapter.models.saveProviderConfig('openrouter', { models: [{ id: 'm1' }] })
    expect(adapter.models.state.getSnapshot().lastMutatedRevisions?.['llm-pi-ai']).toBe(7)
    const genBefore = adapter.models.state.getSnapshot().connectionGeneration ?? 0

    // P2-08 (Round 4): Simulate host restart while describe() is still in flight —
    // `connectionGeneration` MUST NOT advance prematurely while stale rev-7 providers are still in state!
    let releaseDescribe!: () => void
    holdReconnectDescribe = () => {}
    hostRev = 0
    const observedDuringReconnect: Array<{ gen: number | undefined; rev: number | undefined }> = []
    const unsub = adapter.models.state.subscribe(() => {
      const s = adapter.models.state.getSnapshot()
      observedDuringReconnect.push({
        gen: s.connectionGeneration,
        rev: s.providers.find(p => p.provider === 'openrouter')?.revision,
      })
    })
    genObs.set({ id: 2 })
    await new Promise(resolve => setTimeout(resolve, 10))
    // Before describe finishes, no snapshot published new connectionGeneration with old rev 7!
    expect(
      observedDuringReconnect.some(
        item => (item.gen ?? 0) > genBefore && item.rev !== undefined && item.rev > 0,
      ),
    ).toBe(false)
    releaseDescribe = holdReconnectDescribe
    holdReconnectDescribe = null
    releaseDescribe()
    await new Promise(resolve => setTimeout(resolve, 20))
    unsub()

    const snapAfterRestart = adapter.models.state.getSnapshot()
    expect(snapAfterRestart.connectionGeneration).toBeGreaterThan(genBefore)
    expect(snapAfterRestart.lastMutatedRevisions).toEqual({})
    expect(snapAfterRestart.providers.find(p => p.provider === 'openrouter')?.revision).toBe(0)

    // P2-08 (Round 5): If an older `loadModels()` (capturing pre-restart rev 7) is STILL in flight
    // when `connection.generation` advances (host restarts to rev 0), the stale load MUST discard
    // its result (never publishing `{ newEpoch, rev: 7 }`) and immediately chain the new-epoch load!
    hostRev = 7
    const genBeforeInFlight = snapAfterRestart.connectionGeneration ?? 0
    const observedDuringInFlightRestart: Array<{
      gen: number | undefined
      rev: number | undefined
      status: string
    }> = []
    const unsubInFlight = adapter.models.state.subscribe(() => {
      const s = adapter.models.state.getSnapshot()
      observedDuringInFlightRestart.push({
        gen: s.connectionGeneration,
        rev: s.providers.find(p => p.provider === 'openrouter')?.revision,
        status: s.status,
      })
    })
    holdReconnectDescribe = () => {}
    const staleLoadPromise = adapter.models.load()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Host restarts mid-load: new generation id=3 & post-restart hostRev=0
    hostRev = 0
    genObs.set({ id: 3 })
    // Release the stale in-flight describe() which captured rev=7!
    const releaseStale = holdReconnectDescribe
    holdReconnectDescribe = null
    releaseStale()
    await staleLoadPromise
    await new Promise(resolve => setTimeout(resolve, 25))
    unsubInFlight()

    expect(
      observedDuringInFlightRestart.some(
        item =>
          item.status === 'ready' &&
          (item.gen ?? 0) > genBeforeInFlight &&
          item.rev !== undefined &&
          item.rev > 0,
      ),
    ).toBe(false)
    expect(
      observedDuringInFlightRestart.some(
        item => item.status === 'ready' && item.rev === 7,
      ),
    ).toBe(false)
    const finalSnap = adapter.models.state.getSnapshot()
    expect(finalSnap.connectionGeneration).toBeGreaterThan(genBeforeInFlight)
    expect(finalSnap.providers.find(p => p.provider === 'openrouter')?.revision).toBe(0)

    adapter.dispose()
  })

  it('UX-7.4a: exposes hasUserModelsOverride from ns.user and always unsets models on llm-deepseek instead of writing models: []', async () => {
    let deepSeekUser: Record<string, unknown> = { models: [] }
    let deepSeekValue: Record<string, unknown> = { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [] }
    let deepSeekRev = 4
    let piAiRev = 2
    const mutateLog: Array<{
      ns: string
      ops: readonly { op: string; path: readonly string[]; value?: unknown }[]
      rev: number | undefined
    }> = []

    const adapter = createLiveSettingsAdapter({
      ctx: {
        remote: {
          llm: {
            listProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                { id: 'deepseek-official', name: 'DeepSeek' },
                { id: 'openrouter', name: 'openrouter' },
              ],
            })),
            listConfigurableProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                {
                  provider: 'deepseek-official',
                  displayName: 'DeepSeek',
                  settingsNs: 'llm-deepseek',
                  settingsPath: [],
                  declared: false,
                  defaultBaseURL: 'https://api.deepseek.com',
                },
                {
                  provider: 'openrouter',
                  displayName: 'openrouter',
                  settingsNs: 'llm-pi-ai',
                  settingsPath: ['providers', 'openrouter'],
                  declared: false,
                  defaultBaseURL: 'https://openrouter.ai/api/v1',
                },
              ],
            })),
            discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
          },
          session: {
            modelCatalog: vi.fn(async () => ({
              ok: true as const,
              value: {
                groups: Object.prototype.hasOwnProperty.call(deepSeekUser, 'models')
                  ? []
                  : [
                      {
                        id: 'deepseek-official',
                        name: 'DeepSeek',
                        models: [
                          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                        ],
                      },
                    ],
              },
            })),
          },
          credentials: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                DEEPSEEK_API_KEY: { configured: true, source: 'file', writable: true },
                OPENROUTER_API_KEY: { configured: true, source: 'file', writable: true },
              },
            })),
            set: vi.fn(async () => ({ ok: true as const, value: {} })),
            unset: vi.fn(async () => ({ ok: true as const, value: {} })),
          },
          settings: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                writable: true,
                namespaces: [
                  {
                    ns: 'llm-deepseek',
                    value: deepSeekValue,
                    user: deepSeekUser,
                    base: {
                      apiKeyEnv: 'DEEPSEEK_API_KEY',
                      models: [
                        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                      ],
                    },
                    revision: deepSeekRev,
                  },
                  {
                    ns: 'llm-pi-ai',
                    value: {
                      providers: {
                        openrouter: {
                          modelSelectionMode: 'curated',
                          models: [{ id: 'openai/gpt-4.1' }],
                        },
                      },
                    },
                    user: {
                      providers: {
                        openrouter: {
                          modelSelectionMode: 'curated',
                          models: [{ id: 'openai/gpt-4.1' }],
                        },
                      },
                    },
                    base: { providers: {} },
                    revision: piAiRev,
                  },
                ],
              },
            })),
            mutate: vi.fn(
              async (
                ns: string,
                ops: readonly { op: string; path: readonly string[]; value?: unknown }[],
                rev?: number,
              ) => {
                mutateLog.push({ ns, ops, rev })
                if (ns === 'llm-deepseek') {
                  deepSeekRev += 1
                  for (const op of ops) {
                    if (op.op === 'unset' && op.path.length === 1 && op.path[0] === 'models') {
                      deepSeekUser = {}
                      deepSeekValue = {
                        apiKeyEnv: 'DEEPSEEK_API_KEY',
                        models: [
                          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                        ],
                      }
                    } else if (op.op === 'set' && op.path.length === 1 && op.path[0] === 'models') {
                      deepSeekUser = { models: op.value }
                      deepSeekValue = { apiKeyEnv: 'DEEPSEEK_API_KEY', models: op.value }
                    }
                  }
                  return {
                    ok: true as const,
                    value: { ns, value: deepSeekValue, user: deepSeekUser, revision: deepSeekRev },
                  }
                }
                piAiRev += 1
                return {
                  ok: true as const,
                  value: { ns, value: { providers: {} }, user: { providers: {} }, revision: piAiRev },
                }
              },
            ),
          },
        },
      },
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })

    await adapter.models.load()
    const trappedRow = adapter.models.state
      .getSnapshot()
      .providers.find(p => p.provider === 'deepseek-official')!
    expect(trappedRow.hasUserModelsOverride).toBe(true)
    expect(trappedRow.models).toEqual([])
    expect(adapter.models.state.getSnapshot().catalogGroups).toEqual([])

    // 1. Explicit resetModels: true sends `{ op: 'unset', path: ['models'] }` and revives official sync
    await adapter.models.saveProviderConfig('deepseek-official', { resetModels: true })
    expect(mutateLog[0]).toEqual({
      ns: 'llm-deepseek',
      ops: [{ op: 'unset', path: ['models'] }],
      rev: 4,
    })
    const revivedRow = adapter.models.state
      .getSnapshot()
      .providers.find(p => p.provider === 'deepseek-official')!
    expect(revivedRow.hasUserModelsOverride).toBeUndefined()
    expect(revivedRow.models.map(m => m.id)).toEqual(['deepseek-chat', 'deepseek-reasoner'])
    expect(adapter.models.state.getSnapshot().catalogGroups[0]?.models).toHaveLength(2)

    // 2. Writing a custom model sets hasUserModelsOverride=true, and passing models: [] converts to unset!
    await adapter.models.saveProviderConfig('deepseek-official', {
      models: [{ id: 'deepseek-custom' }],
    })
    expect(
      adapter.models.state.getSnapshot().providers.find(p => p.provider === 'deepseek-official')
        ?.hasUserModelsOverride,
    ).toBe(true)

    await adapter.models.saveProviderConfig('deepseek-official', { models: [] })
    expect(mutateLog.at(-1)).toEqual({
      ns: 'llm-deepseek',
      ops: [{ op: 'unset', path: ['models'] }],
      rev: 6,
    })
    expect(
      adapter.models.state.getSnapshot().providers.find(p => p.provider === 'deepseek-official')
        ?.hasUserModelsOverride,
    ).toBeUndefined()

    // 3. Built-in llm-pi-ai provider STILL writes curated `models: []` untouched
    await adapter.models.saveProviderConfig('openrouter', { models: [] })
    expect(mutateLog.at(-1)).toEqual({
      ns: 'llm-pi-ai',
      ops: [
        { op: 'set', path: ['providers', 'openrouter', 'modelSelectionMode'], value: 'curated' },
        { op: 'set', path: ['providers', 'openrouter', 'models'], value: [] },
      ],
      rev: 2,
    })

    adapter.dispose()
  })

  it('UX-7.4a P2-02: clears deepseek-account catalog cache on sign-out even when subsequent modelCatalog() refresh fails', async () => {
    let signedIn = true
    let failCatalog = false
    const adapter = createLiveSettingsAdapter({
      ctx: {
        get(name: string) {
          if (name === 'accountUi') {
            return {
              getSnapshot: () => ({
                view: { status: signedIn ? 'credential-stored' : 'signed-out', attempt: null },
              }),
            }
          }
          return undefined
        },
        remote: {
          account: {
            startSignIn: vi.fn(async () => ({ ok: true as const, value: { status: 'credential-stored' } })),
            signOut: vi.fn(async () => {
              signedIn = false
              failCatalog = true
              return { ok: true as const, value: {} }
            }),
          },
          llm: {
            listProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                { id: 'deepseek-official', name: 'DeepSeek' },
                { id: 'deepseek-account', name: 'DeepSeek Account' },
              ],
            })),
            listConfigurableProviders: vi.fn(async () => ({
              ok: true as const,
              value: [
                {
                  provider: 'deepseek-official',
                  displayName: 'DeepSeek',
                  settingsNs: 'llm-deepseek',
                  settingsPath: [],
                  declared: false,
                },
              ],
            })),
            discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
          },
          session: {
            modelCatalog: vi.fn(async () => {
              if (failCatalog) {
                return { ok: false as const, error: { message: 'catalog offline' } }
              }
              return {
                ok: true as const,
                value: {
                  groups: [
                    {
                      id: 'deepseek-account',
                      name: 'DeepSeek Account',
                      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
                    },
                  ],
                },
              }
            }),
          },
          credentials: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: { DEEPSEEK_API_KEY: { configured: false, writable: true } },
            })),
            set: vi.fn(async () => ({ ok: true as const, value: {} })),
            unset: vi.fn(async () => ({ ok: true as const, value: {} })),
          },
          settings: {
            describe: vi.fn(async () => ({
              ok: true as const,
              value: {
                writable: true,
                namespaces: [
                  { ns: 'llm-deepseek', value: { models: [{ id: 'deepseek-chat' }] }, user: {}, revision: 1 },
                ],
              },
            })),
            mutate: vi.fn(async () => ({ ok: true as const, value: { ns: 'llm-deepseek', value: {}, revision: 2 } })),
          },
        },
      },
      appearanceStore: createAppearanceStore({ storage: null, doc: null }),
    })

    await adapter.models.load()
    expect(adapter.models.state.getSnapshot().deepSeekAccount?.signedIn).toBe(true)
    expect(
      adapter.models.state.getSnapshot().catalogGroups.some(g => g.id === 'deepseek-account'),
    ).toBe(true)

    await adapter.models.signOutDeepSeek!()
    const afterSignOut = adapter.models.state.getSnapshot()
    expect(afterSignOut.deepSeekAccount?.signedIn).toBe(false)
    expect(afterSignOut.catalogGroups.some(g => g.id === 'deepseek-account')).toBe(false)
    expect(afterSignOut.providers.some(p => p.provider === 'deepseek-account')).toBe(false)

    adapter.dispose()
  })
})
