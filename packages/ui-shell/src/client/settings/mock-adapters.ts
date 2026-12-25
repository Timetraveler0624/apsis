import type {
  ApsisCoreInfraSnapshotLike,
  ApsisMemorySnapshotLike,
  ApsisModelRouteConfigLike,
  ApsisModelSlotViewLike,
  ApsisTriggerRuleDraftInput,
  ApsisTriggerRuleViewLike,
  ApsisTriggersSnapshotLike,
  ApsisUsageDailyModelBucketLike,
  ApsisUsageRecordLike,
  ApsisWebProvidersSnapshotLike,
  HostObservable,
} from '../chat/apsis-stores.js'
import { createWindowEnvironmentStore } from '../home/rain/environment-store.js'
import type { WindowEnvironmentStore } from '../home/rain/types.js'
import type { MotionLevel } from '../motion/springEngine.js'
import { createAppearanceStore } from './appearance-store.js'
import { createMockMcpSettingsAdapter } from './mock-mcp-adapter.js'
import {
  DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
  DEFAULT_BROWSER_FORM,
  DEFAULT_DEEPSEEK_ACCOUNT_STATE,
  DEFAULT_MEMORY_FORM,
  DEFAULT_PROTOCOL_CHOICES,
  EMPTY_USAGE_PAGE,
  MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
  MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
  clampCompactionThresholdRatio,
  deriveProviderKeyRef,
  normalizeBrowserFieldValue,
  sanitizeProviderHeaders,
  validateCustomProviderId,
} from './settings-adapters.js'
import { findCuratedWeatherCity, searchCuratedWeatherCities } from './weather-client.js'
import type {
  ApsisAppearanceStore,
  ApsisDesktopHotkeyInfo,
  ApsisDesktopHotkeyMutationResult,
  ApsisSettingsAdapter,
  ApsisWeatherClient,
  MockSettingsScenario,
  RealWeatherServerState,
  SettingsBrowserCdpTestResult,
  SettingsBrowserFormValues,
  SettingsBrowserSnapshotLike,
  SettingsBrowserState,
  SettingsBudgetState,
  SettingsHotkeysState,
  SettingsLocaleState,
  SettingsMemoryPageJumpTarget,
  SettingsMemoryState,
  SettingsModelCatalogGroup,
  SettingsModelsState,
  SettingsShortcutEditResult,
  SettingsWebFormValues,
  SettingsMotionState,
  SettingsPluginRow,
  SettingsPluginsState,
  SettingsProviderRow,
  SettingsShortcutBinding,
  SettingsShortcutCatalogRow,
  SettingsTriggersState,
  SettingsUiModeState,
  SettingsUsageRecordsPage,
  SettingsWebState,
  WeatherClientState,
  WeatherConfigureInput,
} from './types.js'

export { createMockMcpSettingsAdapter }

interface ObservableBox<T> {
  readonly observable: HostObservable<T>
  get(): T
  set(next: T): void
  update(updater: (prev: T) => T): void
  clear(): void
}

function createBox<T>(initial: T): ObservableBox<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    get: () => value,
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    update(updater) {
      const next = updater(value)
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    clear() {
      listeners.clear()
    },
  }
}

// ---------------------------------------------------------------------------
// 2. Interactive Mock Settings Adapter (for Batch 4 Showcase & visual tests)
// ---------------------------------------------------------------------------

export interface MockSettingsAdapterOptions {
  readonly appearanceStore?: ApsisAppearanceStore
  readonly windowEnvironmentStore?: WindowEnvironmentStore
  readonly initialLocale?: 'zh' | 'en'
  readonly nowMs?: number
  readonly openMemoryPage?: (target?: SettingsMemoryPageJumpTarget) => void
  readonly openSession?: (sessionId: string) => void
}

function buildMockUsageRecords(baseNowMs: number): readonly ApsisUsageRecordLike[] {
  const templates: readonly {
    readonly category: string
    readonly budgetClass: 'background' | 'foreground'
    readonly slot: 'organizer' | 'judge' | 'custom'
    readonly provider: string
    readonly model: string
    readonly input: number
    readonly cacheRead: number
    readonly output: number
    readonly cost: number | null
    readonly status: 'ok' | 'aborted' | 'error'
  }[] = [
    {
      category: 'memory:dreaming',
      budgetClass: 'background',
      slot: 'organizer',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      input: 4200,
      cacheRead: 2800,
      output: 680,
      cost: 0.0024,
      status: 'ok',
    },
    {
      category: 'web:grounding',
      budgetClass: 'foreground',
      slot: 'custom',
      provider: 'google',
      model: 'gemini-2.5-flash',
      input: 1850,
      cacheRead: 0,
      output: 520,
      cost: 0.0012,
      status: 'ok',
    },
    {
      category: 'group:router',
      budgetClass: 'foreground',
      slot: 'judge',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      input: 940,
      cacheRead: 600,
      output: 95,
      cost: 0.0004,
      status: 'ok',
    },
    {
      category: 'memory:solo-summary',
      budgetClass: 'background',
      slot: 'organizer',
      provider: 'openai',
      model: 'gpt-4.1-mini',
      input: 3100,
      cacheRead: 1200,
      output: 410,
      cost: 0.0019,
      status: 'ok',
    },
    {
      category: 'agent:handoff',
      budgetClass: 'foreground',
      slot: 'organizer',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      input: 5600,
      cacheRead: 3100,
      output: 890,
      cost: 0.0031,
      status: 'ok',
    },
  ]

  const records: ApsisUsageRecordLike[] = []
  for (let i = 0; i < 25; i += 1) {
    const tpl = templates[i % templates.length]!
    const uncachedInput = Math.max(0, tpl.input - tpl.cacheRead)
    records.push({
      id: `rec_${String(i + 1).padStart(3, '0')}`,
      timestamp: baseNowMs - (i + 1) * 18 * 60 * 1000,
      category: tpl.category,
      budgetClass: tpl.budgetClass,
      slot: tpl.slot,
      provider: tpl.provider,
      model: tpl.model,
      durationMs: 620 + (i % 5) * 210,
      status: i === 11 ? 'error' : tpl.status,
      uncachedInputTokens: uncachedInput,
      cacheReadTokens: tpl.cacheRead,
      cacheWriteTokens: 0,
      totalInputTokens: tpl.input,
      outputTokens: tpl.output,
      reasoningTokens: i % 3 === 0 ? 180 : 0,
      estimatedCostUsd: tpl.cost,
    })
  }
  return records
}

function formatMockBindingKeys(binding: SettingsShortcutBinding | null, platform: string): string[] {
  if (!binding) return []
  const isMac = platform === 'macos' || platform === 'darwin'
  const modLabels: Record<string, string> = {
    primary: isMac ? '⌘' : 'Ctrl',
    control: isMac ? '⌃' : 'Ctrl',
    alt: isMac ? '⌥' : 'Alt',
    shift: isMac ? '⇧' : 'Shift',
    meta: isMac ? '⌘' : 'Meta',
  }
  const keyLabel = binding.code
    .replace(/^Key/u, '')
    .replace(/^Digit/u, '')
    .replace('Comma', ',')
    .replace('Period', '.')
    .replace('Slash', '/')
  return [...binding.modifiers.map(m => modLabels[m] ?? m), keyLabel]
}

export function createMockSettingsAdapter(
  scenario: MockSettingsScenario = 'default',
  options: MockSettingsAdapterOptions = {},
): ApsisSettingsAdapter {
  const nowMs = options.nowMs ?? Date.now()
  const isLoading = scenario === 'loading'
  const isError = scenario === 'error'
  const isBrowser = scenario === 'browser'
  const isDownloading = scenario === 'downloading'
  let disposed = false
  const mockMcp = createMockMcpSettingsAdapter(scenario)

  // -- Section 1: Appearance & Environment ----------------------------------

  const ownsAppearanceStore = options.appearanceStore === undefined
  const appearanceStore =
    options.appearanceStore ??
    createAppearanceStore({
      storage: null,
      doc: null,
      queryLocalFonts: async () => [
        { family: 'Microsoft YaHei UI' },
        { family: 'PingFang SC' },
        { family: 'LXGW WenKai Screen' },
        { family: 'JetBrains Mono' },
        { family: 'Cascadia Code' },
        { family: 'Sarasa Gothic SC' },
        { family: '思源黑体' },
      ],
    })

  const ownsWindowEnvStore = options.windowEnvironmentStore === undefined
  const windowEnvironmentStore =
    options.windowEnvironmentStore ?? createWindowEnvironmentStore({ storage: null, seed: 42 })

  const initialWeatherServer: RealWeatherServerState = isError
    ? {
        enabled: true,
        city: '杭州',
        resolvedCityName: '杭州',
        provider: 'met-norway',
        feed: {
          city: '杭州',
          status: 'error',
          weatherKind: null,
          updatedAtMs: null,
          errorMessage: 'Upstream weather endpoint timed out',
        },
        lastFetchError: 'Upstream weather endpoint timed out',
        nextRefreshAtMs: nowMs + 15 * 60 * 1000,
        sourceAttribution: 'MET Norway (CC BY 4.0)',
      }
    : {
        enabled: true,
        city: '杭州',
        resolvedCityName: '杭州',
        provider: 'met-norway',
        feed: {
          city: '杭州',
          status: 'ok',
          weatherKind: 'rain',
          updatedAtMs: nowMs - 8 * 60 * 1000,
          errorMessage: null,
        },
        lastFetchError: null,
        nextRefreshAtMs: nowMs + 22 * 60 * 1000,
        sourceAttribution: 'MET Norway (CC BY 4.0)',
      }

  const weatherBox = createBox<WeatherClientState>({
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    saving: false,
    refreshing: false,
    error: isError ? 'Upstream weather endpoint timed out' : null,
    serverState: isLoading ? null : initialWeatherServer,
  })
  if (!isLoading) {
    windowEnvironmentStore.setRealWeatherFeed(initialWeatherServer.feed, nowMs)
  }

  const weatherClient: ApsisWeatherClient = {
    state: weatherBox.observable,
    getState: () => weatherBox.get(),
    async load() {
      const state = weatherBox.get().serverState ?? initialWeatherServer
      weatherBox.set({
        status: 'ready',
        saving: false,
        refreshing: false,
        error: null,
        serverState: state,
      })
      windowEnvironmentStore.setRealWeatherFeed(state.enabled ? state.feed : null)
      return state
    },
    async refresh() {
      const cur = weatherBox.get().serverState ?? initialWeatherServer
      const next: RealWeatherServerState = {
        ...cur,
        feed: {
          ...cur.feed,
          city: cur.enabled ? cur.resolvedCityName ?? cur.city : null,
          status: 'ok',
          weatherKind: cur.feed.weatherKind === 'rain' ? 'clear' : 'rain',
          updatedAtMs: Date.now(),
          errorMessage: null,
        },
        lastFetchError: null,
        nextRefreshAtMs: Date.now() + 30 * 60 * 1000,
      }
      weatherBox.set({
        status: 'ready',
        saving: false,
        refreshing: false,
        error: null,
        serverState: next,
      })
      windowEnvironmentStore.setRealWeatherFeed(next.enabled ? next.feed : null)
      return next
    },
    async configure(input: WeatherConfigureInput) {
      const cur = weatherBox.get().serverState ?? initialWeatherServer
      const enabled = input.enabled !== undefined ? input.enabled : cur.enabled
      const city = input.city !== undefined ? input.city.trim() : cur.city
      const provider = input.provider ?? cur.provider
      const matched = city ? findCuratedWeatherCity(city) : null
      const resolvedCityName = matched ? matched.zh : city || null
      const attribution =
        provider === 'open-meteo'
          ? 'Open-Meteo (CC BY 4.0, non-commercial free tier)'
          : 'MET Norway (CC BY 4.0)'
      const next: RealWeatherServerState = {
        enabled,
        city,
        resolvedCityName,
        provider,
        feed: {
          city: enabled && resolvedCityName ? resolvedCityName : null,
          status: 'ok',
          weatherKind: enabled && resolvedCityName ? 'rain' : null,
          updatedAtMs: enabled && resolvedCityName ? Date.now() : null,
          errorMessage: null,
        },
        lastFetchError: null,
        nextRefreshAtMs: enabled && resolvedCityName ? Date.now() + 30 * 60 * 1000 : null,
        sourceAttribution: attribution,
      }
      weatherBox.set({
        status: 'ready',
        saving: false,
        refreshing: false,
        error: null,
        serverState: next,
      })
      windowEnvironmentStore.setRealWeatherFeed(next.enabled ? next.feed : null)
      return next
    },
    dispose() {
      weatherBox.clear()
    },
  }

  const localeBox = createBox<SettingsLocaleState>({
    active: options.initialLocale ?? 'zh',
    locales: [
      { id: 'zh', label: '中文' },
      { id: 'en', label: 'English' },
    ],
  })

  const motionBox = createBox<SettingsMotionState>({
    preferred: 'standard',
    effective: 'standard',
    systemReducedMotion: false,
  })

  const uiModeBox = createBox<SettingsUiModeState>({
    status: isLoading ? 'loading' : 'ready',
    mode: 'apsis',
    hotSwitchAvailable: true,
    overriddenByCliPatch: false,
    error: isError ? 'Failed to inspect UI mode' : null,
  })

  // -- Section 2: Models & Providers ----------------------------------------

  const mockCatalogGroups: readonly SettingsModelCatalogGroup[] = [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: [
        { id: 'gpt-4.1', name: 'GPT-4.1' },
        { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' },
      ],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: [
        { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
      ],
    },
    {
      id: 'google',
      name: 'Google Gemini',
      models: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ],
    },
  ]

  const mockProviders: SettingsProviderRow[] = [
    {
      provider: 'deepseek-official',
      displayName: 'DeepSeek',
      settingsNs: 'llm-deepseek',
      settingsPath: [],
      active: true,
      configured: true,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      baseURL: 'https://api.deepseek.com',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keySource: 'file',
      keyMasked: 'sk-••••8f2a',
      keyWritable: true,
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 128000 },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', reasoning: true, contextWindow: 128000 },
      ],
      catalogModelCount: 2,
    },
    {
      provider: 'openai',
      displayName: 'OpenAI',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai'],
      active: true,
      configured: true,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://api.openai.com/v1',
      baseURL: 'https://api.openai.com/v1',
      api: 'openai-responses',
      apiKeyEnv: 'OPENAI_API_KEY',
      derivedKeyRef: 'OPENAI_API_KEY',
      keyConfigured: true,
      keySource: 'file',
      keyMasked: 'sk-proj-••••91c0',
      keyWritable: true,
      models: [
        { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1000000 },
        { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', contextWindow: 1000000 },
      ],
      catalogModelCount: 2,
    },
    {
      provider: 'anthropic',
      displayName: 'Anthropic',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'anthropic'],
      active: false,
      configured: false,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      derivedKeyRef: 'ANTHROPIC_API_KEY',
      keyConfigured: false,
      keyWritable: true,
      models: [],
    },
    {
      provider: 'google',
      displayName: 'Google Gemini',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'google'],
      active: true,
      configured: true,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
      api: 'google-generative-ai',
      apiKeyEnv: 'GEMINI_API_KEY',
      derivedKeyRef: 'GEMINI_API_KEY',
      keyConfigured: true,
      keySource: 'file',
      keyMasked: 'AIza••••7d3e',
      keyWritable: true,
      models: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ],
      catalogModelCount: 2,
    },
  ]

  const modelsBox = createBox<SettingsModelsState>({
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    writable: true,
    error: isError ? 'Failed to fetch provider directory from host' : null,
    credentialError: null,
    providers: isLoading ? [] : mockProviders,
    catalogGroups: isLoading ? [] : mockCatalogGroups,
    defaultModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
    defaultModelWritable: true,
    deepSeekAccount: {
      available: true,
      signedIn: false,
      phase: 'idle',
      authorizeUrl: null,
      attemptId: null,
      profileName: null,
      profileContact: null,
      error: null,
    },
    catalogRefreshAvailable: true,
    auxiliarySlots: {
      available: true,
      writable: true,
      auxiliary: {
        slotId: 'auxiliary',
        configured: { provider: 'deepseek-official', model: 'deepseek-chat' },
        effective: {
          provider: 'deepseek-official',
          model: 'deepseek-chat',
          source: 'configured',
        },
      },
      organizer: {
        slotId: 'organizer',
        configured: { provider: 'deepseek-official', model: 'deepseek-chat' },
        effective: {
          provider: 'deepseek-official',
          model: 'deepseek-chat',
          source: 'configured',
        },
      },
      judge: {
        slotId: 'judge',
        configured: { provider: 'deepseek-official', model: 'deepseek-chat' },
        effective: {
          provider: 'deepseek-official',
          model: 'deepseek-chat',
          source: 'configured',
        },
      },
    },
    protocolChoices: DEFAULT_PROTOCOL_CHOICES,
  })

  // -- Section 3: Web Search ------------------------------------------------

  const mockWebSnapshot: ApsisWebProvidersSnapshotLike = {
    revision: 4,
    enableWebSearch: true,
    preferNativeModelSearch: true,
    allowDeepSeekCrossModelSearch: true,
    deepseekApiKeyConfigured: !isError,
    fallbackThirdPartyProvider: 'auto',
    activeWebSearchProvider: 'apsis-auto',
    activeWebFetchProvider: 'http',
    fetchHealthy: !isError,
    currentRoute: {
      requestedProvider: 'apsis-auto',
      llmProvider: 'google',
      resolvedProviderId: isError ? null : 'gemini-grounding',
      kind: isError ? 'unconfigured' : 'model-grounding',
      reason: isError
        ? 'No ready search provider configured'
        : 'Matched native Gemini Grounding for active google provider',
    },
    providers: [
      {
        id: 'deepseek-search-api',
        kind: 'deepseek-native',
        title: 'DeepSeek Search API (Native)',
        enabled: true,
        configured: true,
        ready: !isError,
        credentialRef: 'DEEPSEEK_API_KEY',
      },
      {
        id: 'gemini-grounding',
        kind: 'model-grounding',
        title: 'Gemini Grounding',
        enabled: true,
        configured: true,
        ready: !isError,
        credentialRef: 'GEMINI_API_KEY',
      },
      {
        id: 'openai-web-search',
        kind: 'model-grounding',
        title: 'OpenAI Web Search',
        enabled: true,
        configured: true,
        ready: true,
        credentialRef: 'OPENAI_API_KEY',
      },
      {
        id: 'claude-web-search',
        kind: 'model-grounding',
        title: 'Claude Web Search',
        enabled: true,
        configured: false,
        ready: false,
        credentialRef: 'ANTHROPIC_API_KEY',
      },
      {
        id: 'bocha',
        kind: 'third-party',
        title: 'Bocha',
        enabled: true,
        configured: true,
        ready: true,
        credentialRef: 'BOCHA_API_KEY',
      },
      {
        id: 'tavily',
        kind: 'third-party',
        title: 'Tavily',
        enabled: true,
        configured: false,
        ready: false,
        credentialRef: 'TAVILY_API_KEY',
      },
      {
        id: 'brave',
        kind: 'third-party',
        title: 'Brave Search',
        enabled: true,
        configured: false,
        ready: false,
        credentialRef: 'BRAVE_API_KEY',
      },
      {
        id: 'searxng',
        kind: 'third-party',
        title: 'SearXNG',
        enabled: true,
        configured: false,
        ready: false,
      },
    ],
    recentSearches: [
      {
        timestamp: nowMs - 14 * 60 * 1000,
        queryPreview: 'MET Norway Locationforecast 2.0 compact API',
        llmProvider: 'google',
        resolvedProviderId: 'gemini-grounding',
        kind: 'model-grounding',
        sourceCount: 5,
        hasSynthesizedContent: true,
        durationMs: 920,
        status: 'ok',
      },
    ],
    lastError: isError ? { at: nowMs, where: 'web-providers', message: 'Network timeout probing search backend' } : null,
  }

  const webBox = createBox<SettingsWebState>({
    available: true,
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    writable: true,
    error: isError ? 'Network timeout probing search backend' : null,
    snapshot: isLoading ? null : mockWebSnapshot,
    formValues: {
      enableWebSearch: true,
      preferNativeModelSearch: true,
      allowDeepSeekCrossModelSearch: true,
      fallbackThirdPartyProvider: 'auto',
      bochaApiKeyEnv: 'BOCHA_API_KEY',
      tavilyApiKeyEnv: 'TAVILY_API_KEY',
      braveApiKeyEnv: 'BRAVE_API_KEY',
      searxngBaseURL: '',
    },
  })

  // -- Section 3.5: Standalone Browser (`@apsis-ai/browser`) ----------------

  const mockBrowserSnapshot: SettingsBrowserSnapshotLike = {
    status: isError ? 'error' : 'idle',
    mode: 'headless',
    enabled: true,
    activeTabId: null,
    url: '',
    title: '',
    viewport: { width: 1280, height: 800 },
    tabs: [],
    pausedForHuman: false,
    pauseReason: null,
    idleTimeoutMs: 15 * 60_000,
    idleExpiresAt: null,
    customCdpConfigured: false,
    executableLabel: 'Chrome (auto-detected)',
    lastFrameSeq: 0,
    lastActivityAt: null,
    error: isError ? 'Failed to probe local Chromium executable' : null,
  }

  const browserBox = createBox<SettingsBrowserState>({
    available: true,
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    writable: true,
    error: isError ? 'Failed to probe local Chromium executable' : null,
    snapshot: isLoading ? null : mockBrowserSnapshot,
    formValues: { ...DEFAULT_BROWSER_FORM },
  })

  // -- Section 4: Memory, Embedding, Agent & Lounge Defaults ----------------

  const mockEmbeddingStatus = isDownloading
    ? {
        mode: 'local' as const,
        modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
        state: 'downloading' as const,
        downloadedBytes: 68_400_000,
        totalBytes: 120_000_000,
        vectorizedCount: 42,
        activeCount: 100,
        coverageRatio: 0.42,
      }
    : isError
      ? {
          mode: 'local' as const,
          modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
          state: 'failed' as const,
          errorMessage: 'Failed to download ONNX weights from endpoint',
          vectorizedCount: 0,
          activeCount: 118,
          coverageRatio: 0,
        }
      : {
          mode: 'local' as const,
          modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
          state: 'ready' as const,
          vectorizedCount: 114,
          activeCount: 124,
          coverageRatio: 114 / 124,
        }

  const mockMemorySnapshot: ApsisMemorySnapshotLike = {
    revision: 9,
    defaultAgentId: 'default',
    memoryRootDir: '~/.apsis/memory',
    externalIndexDir: '~/.apsis/index',
    sharePublicFacts: true,
    journalRolloverHour: 4,
    watcherActive: true,
    agents: {
      default: {
        agentId: 'default',
        indexStats: {
          agentId: 'default',
          activeItemCount: mockEmbeddingStatus.activeCount,
          vectorizedItemCount: mockEmbeddingStatus.vectorizedCount,
          lastIndexedAt: nowMs - 5 * 60 * 1000,
        },
        embeddingStatus: mockEmbeddingStatus,
        dreaming: {
          state: 'idle',
          lastCompletedAt: nowMs - 45 * 60 * 1000,
          processedSessions: 3,
        },
      },
    },
    lastError: isError
      ? { at: nowMs, where: 'memory', message: 'Embedding worker failed to fetch weights' }
      : null,
  }

  const memoryBox = createBox<SettingsMemoryState>({
    available: true,
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    writable: true,
    error: isError ? 'Embedding worker failed to fetch weights' : null,
    snapshot: isLoading ? null : mockMemorySnapshot,
    agents: [
      { agentId: 'default', displayName: 'Assistant' },
    ],
    formValues: { ...DEFAULT_MEMORY_FORM },
    embeddingStatus: isLoading ? null : mockEmbeddingStatus,
    memoryRootDir: '~/.apsis/memory',
    externalIndexDir: '~/.apsis/index',
    compactionAvailable: true,
    compactionWritable: true,
    autoCompactionThresholdRatio: DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
  })

  // -- Section 5: Budget & Background Queue ---------------------------------

  const mockAllUsageRecords = buildMockUsageRecords(nowMs)
  const mockCoreInfraSnapshot: ApsisCoreInfraSnapshotLike = {
    revision: 7,
    runtime: {
      version: '0.1.0',
      profileName: 'apsis',
      startedAt: nowMs - 3 * 60 * 60 * 1000,
    },
    modelSlots: {
      revision: 2,
      auxiliary: modelsBox.get().auxiliarySlots.auxiliary,
      organizer: modelsBox.get().auxiliarySlots.organizer,
      judge: modelsBox.get().auxiliarySlots.judge,
    },
    compaction: {
      autoThresholdRatio: DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
      defaultThresholdRatio: DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
      minThresholdRatio: MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
      maxThresholdRatio: MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
    },
    scheduler: {
      revision: 5,
      foregroundBusy: false,
      yieldCooldownActive: false,
      maxConcurrent: 1,
      yieldCooldownMs: 1500,
      runningTasks: isDownloading
        ? [
            {
              id: 'task_emb_1',
              kind: 'memory:embedding-sync',
              label: 'Vectorizing local memory index',
              priority: 'low',
              enqueuedAt: nowMs - 20_000,
              startedAt: nowMs - 15_000,
            },
          ]
        : [],
      queuedTasks: [],
      recentFinishedTasks: [
        {
          id: 'task_dream_1',
          kind: 'memory:dreaming',
          label: 'Consolidated 3 recent sessions',
          status: 'completed',
          enqueuedAt: nowMs - 50 * 60 * 1000,
          startedAt: nowMs - 49 * 60 * 1000,
          finishedAt: nowMs - 48 * 60 * 1000,
        },
      ],
      stats: {
        completedCount: 14,
        preemptedCount: 2,
        staleAbortedCount: 0,
        cancelledCount: 0,
        failedCount: isError ? 1 : 0,
      },
    },
    usage: (() => {
      const dayMs = 24 * 60 * 60 * 1000
      const models = [
        'deepseek-official/deepseek-flash',
        'deepseek-account/deepseek-flash',
        'google/gemini-4-hydrogen',
        'anthropic/claude-opus-5-5',
      ] as const
      const dailyActivity = Array.from({ length: 90 }, (_, idx) => {
        const offsetDays = 89 - idx
        const date = new Date(nowMs - offsetDays * dayMs).toISOString().slice(0, 10)
        const wave = Math.sin(idx * 0.37) * 0.5 + 0.5
        const isActive = idx % 5 !== 0
        const callCount = isActive ? Math.max(1, Math.round(2 + wave * 18)) : 0
        const totalInputTokens = isActive ? Math.round(14_000 + wave * 92_000) : 0
        const cacheReadTokens = isActive ? Math.round(totalInputTokens * 0.32) : 0
        const uncachedInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)
        const outputTokens = isActive ? Math.round(2_400 + wave * 16_500) : 0
        const reasoningTokens = isActive ? Math.round(outputTokens * 0.16) : 0
        const totalTokens = totalInputTokens + Math.max(outputTokens, reasoningTokens)
        const primaryModel = models[idx % models.length]!
        const secondaryModel = models[(idx + 1) % models.length]!
        const isQuotaPrimary = primaryModel.startsWith('deepseek-account/')
        const estimatedCostUsd = isActive
          ? isQuotaPrimary
            ? Number((wave * 0.014).toFixed(4))
            : Number((0.008 + wave * 0.085).toFixed(4))
          : 0
        const accountQuotaCallCount = isActive && isQuotaPrimary ? Math.max(1, Math.round(callCount * 0.5)) : 0
        return {
          date,
          callCount,
          errorCount: idx % 29 === 0 ? 1 : 0,
          abortedCount: 0,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens: 0,
          totalInputTokens,
          outputTokens,
          reasoningTokens,
          totalTokens,
          estimatedCostUsd,
          accountQuotaCallCount,
          unpricedCallCount: 0,
          byModel: isActive
            ? {
                [primaryModel]: {
                  callCount: Math.max(1, Math.round(callCount * 0.65)),
                  totalTokens: Math.round(totalTokens * 0.68),
                  estimatedCostUsd: Number((estimatedCostUsd * 0.72).toFixed(4)),
                  accountQuotaCallCount,
                  unpricedCallCount: 0,
                },
                [secondaryModel]: {
                  callCount: Math.max(1, Math.round(callCount * 0.35)),
                  totalTokens: Math.round(totalTokens * 0.32),
                  estimatedCostUsd: Number((estimatedCostUsd * 0.28).toFixed(4)),
                  accountQuotaCallCount: 0,
                  unpricedCallCount: 0,
                },
              }
            : {},
          byCategory: (isActive
            ? {
                'session:compaction': {
                  callCount: Math.max(1, Math.round(callCount * 0.55)),
                  totalTokens: Math.round(totalTokens * 0.6),
                  estimatedCostUsd: Number((estimatedCostUsd * 0.65).toFixed(4)),
                  accountQuotaCallCount,
                  unpricedCallCount: 0,
                },
                'memory:dreaming': {
                  callCount: Math.max(1, Math.round(callCount * 0.45)),
                  totalTokens: Math.round(totalTokens * 0.4),
                  estimatedCostUsd: Number((estimatedCostUsd * 0.35).toFixed(4)),
                  accountQuotaCallCount: 0,
                  unpricedCallCount: 0,
                },
              }
            : {}) as Readonly<Record<string, ApsisUsageDailyModelBucketLike>>,
        }
      })

      return {
        revision: 6,
        totals: {
          uncachedInputTokens: 64_200,
          cacheReadTokens: 38_500,
          cacheWriteTokens: 0,
          totalInputTokens: 102_700,
          outputTokens: 14_820,
          reasoningTokens: 2_340,
          callCount: 25,
          errorCount: 1,
          abortedCount: 0,
          estimatedCostUsd: 0.0486,
          accountQuotaCallCount: 4,
          unpricedCallCount: 0,
        },
        byModel: {
          'deepseek-official/deepseek-flash': {
            uncachedInputTokens: 28_400,
            cacheReadTokens: 16_200,
            cacheWriteTokens: 0,
            totalInputTokens: 44_600,
            outputTokens: 6_120,
            reasoningTokens: 820,
            callCount: 11,
            errorCount: 0,
            abortedCount: 0,
            estimatedCostUsd: 0.0142,
            accountQuotaCallCount: 0,
            unpricedCallCount: 0,
          },
          'deepseek-account/deepseek-flash': {
            uncachedInputTokens: 14_200,
            cacheReadTokens: 9_800,
            cacheWriteTokens: 0,
            totalInputTokens: 24_000,
            outputTokens: 3_500,
            reasoningTokens: 420,
            callCount: 4,
            errorCount: 0,
            abortedCount: 0,
            estimatedCostUsd: 0,
            accountQuotaCallCount: 4,
            unpricedCallCount: 0,
          },
          'google/gemini-4-hydrogen': {
            uncachedInputTokens: 13_600,
            cacheReadTokens: 8_100,
            cacheWriteTokens: 0,
            totalInputTokens: 21_700,
            outputTokens: 3_180,
            reasoningTokens: 620,
            callCount: 6,
            errorCount: 1,
            abortedCount: 0,
            estimatedCostUsd: 0.0154,
            accountQuotaCallCount: 0,
            unpricedCallCount: 0,
          },
          'anthropic/claude-opus-5-5': {
            uncachedInputTokens: 8_000,
            cacheReadTokens: 4_400,
            cacheWriteTokens: 0,
            totalInputTokens: 12_400,
            outputTokens: 2_020,
            reasoningTokens: 480,
            callCount: 4,
            errorCount: 0,
            abortedCount: 0,
            estimatedCostUsd: 0.019,
            accountQuotaCallCount: 0,
            unpricedCallCount: 0,
          },
        },
        byCategory: {
          'memory:dreaming': {
            uncachedInputTokens: 24_500,
            cacheReadTokens: 15_000,
            cacheWriteTokens: 0,
            totalInputTokens: 39_500,
            outputTokens: 5_800,
            reasoningTokens: 900,
            callCount: 9,
            errorCount: 0,
            abortedCount: 0,
            estimatedCostUsd: 0.0176,
            accountQuotaCallCount: 2,
            unpricedCallCount: 0,
          },
          'web:grounding': {
            uncachedInputTokens: 21_200,
            cacheReadTokens: 12_500,
            cacheWriteTokens: 0,
            totalInputTokens: 33_700,
            outputTokens: 4_920,
            reasoningTokens: 740,
            callCount: 8,
            errorCount: 1,
            abortedCount: 0,
            estimatedCostUsd: 0.0168,
            accountQuotaCallCount: 1,
            unpricedCallCount: 0,
          },
          'group:router': {
            uncachedInputTokens: 18_500,
            cacheReadTokens: 11_000,
            cacheWriteTokens: 0,
            totalInputTokens: 29_500,
            outputTokens: 4_100,
            reasoningTokens: 700,
            callCount: 8,
            errorCount: 0,
            abortedCount: 0,
            estimatedCostUsd: 0.0142,
            accountQuotaCallCount: 1,
            unpricedCallCount: 0,
          },
        },
        dailyActivity,
        recordCount: mockAllUsageRecords.length,
        todayDate: new Date(nowMs).toISOString().slice(0, 10),
        todayTokens: 117_520,
        todayBackgroundTokens: 162_400,
        todayForegroundTokens: 42_180,
        dailyTokenBudget: 0,
        dailyForegroundTokenBudget: 0,
        updatedAt: nowMs - 2 * 60 * 1000,
      }
    })(),
    lastError: isError ? { at: nowMs, where: 'scheduler', message: 'Daily token budget check timed out' } : null,
  }

  const budgetBox = createBox<SettingsBudgetState>({
    available: true,
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    writable: true,
    error: isError ? 'Daily token budget check timed out' : null,
    snapshot: isLoading ? null : mockCoreInfraSnapshot,
    recordsPage: isLoading
      ? EMPTY_USAGE_PAGE
      : {
          offset: 0,
          limit: 20,
          total: mockAllUsageRecords.length,
          records: mockAllUsageRecords.slice(0, 20),
        },
    recordsLoading: isLoading,
    recordsError: isError ? 'Failed to load usage records' : null,
  })

  // -- Section 6: Hotkeys ---------------------------------------------------

  const mockDesktopAvailable = !isBrowser
  const mockPlatform = 'win32'
  const isMockZh = (lang: string): boolean => lang.toLowerCase().startsWith('zh')

  const buildInitialShortcutsCatalog = (lang: string): SettingsShortcutCatalogRow[] => {
    const zh = isMockZh(lang)
    return [
      {
        id: 'sidebar.left.toggle',
        label: zh ? '切换左侧会话抽屉' : 'Toggle left sidebar',
        aliases: ['sidebar', '左侧栏', '抽屉'],
        keys: ['Ctrl', 'B'],
        binding: { code: 'KeyB', modifiers: ['primary'] },
        modified: false,
        conflicts: [],
        issue: null,
      },
      {
        id: 'apsis.ui.toggle',
        label: zh ? '切换 Apsis / 原生界面' : 'Switch Apsis / Native UI',
        aliases: ['ui mode', '界面模式'],
        keys: ['Ctrl', 'Alt', 'Shift', 'U'],
        binding: { code: 'KeyU', modifiers: ['primary', 'alt', 'shift'] },
        modified: false,
        conflicts: [],
        issue: null,
      },
      {
        id: 'settings.open',
        label: zh ? '打开设置' : 'Open settings',
        aliases: ['preferences', '设置'],
        keys: ['Ctrl', ','],
        binding: { code: 'Comma', modifiers: ['primary'] },
        modified: false,
        conflicts: [],
        issue: null,
      },
    ]
  }

  const buildMockFixedCatalog = (lang: string) => {
    const zh = isMockZh(lang)
    return [
      {
        id: 'conversation.stop',
        label: zh ? '停止当前生成' : 'Stop generation',
        keys: ['Esc'],
        group: 'input' as const,
      },
      {
        id: 'outline.jump',
        label: zh ? '跳转至上一轮 / 下一轮对话' : 'Jump to previous / next turn',
        keys: ['Alt', '↑ / ↓'],
        group: 'application' as const,
      },
    ]
  }

  const initialLang = options.initialLocale ?? 'zh'
  const hotkeysBox = createBox<SettingsHotkeysState>({
    runtime: mockDesktopAvailable ? 'desktop' : 'web',
    platform: mockPlatform,
    desktopBridgeAvailable: mockDesktopAvailable,
    desktopStatus: isLoading ? 'loading' : 'ready',
    desktopHotkey: mockDesktopAvailable
      ? {
          hotkey: 'Alt+Shift+S',
          registered: !isError,
          defaultHotkey: 'Alt+Shift+S',
          overriddenByFlag: false,
          platform: mockPlatform,
        }
      : null,
    desktopError: isError && mockDesktopAvailable ? 'OS rejected shortcut registration' : null,
    shortcutsAvailable: true,
    shortcutsStatus: isLoading ? 'loading' : 'ready',
    catalog: buildInitialShortcutsCatalog(initialLang),
    fixedCatalog: buildMockFixedCatalog(initialLang),
  })

  // -- Section 7: Plugins & Advanced ----------------------------------------

  const mockPlugins: SettingsPluginRow[] = [
    {
      id: 'apsis-ui-shell',
      entryId: 'apsis-ui-shell',
      moduleName: '@apsis-ai/ui-shell',
      title: 'Apsis UI Shell',
      description: 'Spatial glass workspace and rain-window home surface',
      enabled: true,
      phase: 'active',
      isProtected: true,
    },
    {
      id: 'apsis-memory',
      entryId: 'apsis-memory',
      moduleName: '@apsis-ai/memory',
      title: 'Apsis Memory',
      description: 'Markdown long-term memory, hybrid retrieval, and Dreaming',
      enabled: true,
      phase: 'active',
    },
    {
      id: 'apsis-web-providers',
      entryId: 'apsis-web-providers',
      moduleName: '@apsis-ai/web-providers',
      title: 'Apsis Web Providers',
      description: 'Model-native grounding and third-party search fallback router',
      enabled: true,
      phase: 'active',
    },
    {
      id: 'apsis-agent-profile',
      entryId: 'apsis-agent-profile',
      moduleName: '@apsis-ai/agent-profile',
      title: 'Apsis Profiles',
      description: 'Character personas, session modes, and task handoff',
      enabled: true,
      phase: 'active',
    },
    {
      id: 'apsis-group-chat',
      entryId: 'apsis-group-chat',
      moduleName: '@apsis-ai/group-chat',
      title: 'Apsis Lounge',
      description: 'Multi-agent room routing and relay orchestration',
      enabled: true,
      phase: 'active',
    },
    {
      id: 'ui-sidebar-terminal',
      entryId: 'ui-sidebar-terminal',
      moduleName: '@deepseek-ai/dsh-client-ui-sidebar-terminal',
      title: 'Sidebar Terminal',
      description: 'Integrated dockable terminal pane',
      enabled: false,
      phase: null,
    },
  ]

  const mockLspAutoSnapshot = {
    enabled: true,
    settled: true,
    probeTimeoutMs: 1200,
    activeCount: 2,
    servers: [
      {
        id: 'lsp-ts',
        providerId: 'typescript',
        status: 'active' as const,
        command: 'vtsls',
        executable: 'vtsls',
        extensions: ['.ts', '.tsx', '.js', '.jsx'],
      },
      {
        id: 'lsp-py',
        providerId: 'python',
        status: 'active' as const,
        command: 'basedpyright-langserver',
        executable: 'basedpyright-langserver',
        extensions: ['.py', '.pyi'],
      },
      {
        id: 'lsp-rs',
        providerId: 'rust',
        status: 'not-found' as const,
        extensions: ['.rs'],
      },
      {
        id: 'lsp-go',
        providerId: 'go',
        status: 'not-found' as const,
        extensions: ['.go'],
      },
    ],
  }

  const pluginsBox = createBox<SettingsPluginsState>({
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    managementAvailable: true,
    error: isError ? 'Failed to query plugin inventory' : null,
    plugins: isLoading ? [] : mockPlugins,
    togglingIds: [],
    canOpenPluginManager: true,
    canOpenSettingsDocument: true,
    canOpenClassicSettings: true,
    generalPrefs: {
      feedbackProactiveSuggest: true,
      feedbackWritable: true,
      linkOpening: 'sidebar',
      transcriptView: 'detailed',
      chatPrefsAvailable: true,
      chatPrefsWritable: true,
      developerTools: false,
      developerToolsWritable: true,
    },
    lspAutoStatus: isLoading ? 'loading' : isError ? 'error' : 'ready',
    lspAutoAvailable: !isError,
    lspAutoSnapshot: isLoading || isError ? null : mockLspAutoSnapshot,
    lspAutoError: isError ? 'Failed to query LSP auto snapshot' : null,
  })

  const mockTriggerAgents = [
    { agentId: 'default', displayName: 'Default Assistant' },
    { agentId: 'nova', displayName: 'Nova' },
  ]
  let mockWebhookToken = 'apsis_hook_demo_token_01'
  let mockTriggerRev = 1
  const initialMockTriggersSnapshot: ApsisTriggersSnapshotLike = {
    revision: mockTriggerRev,
    globalPaused: false,
    maxConcurrency: 3,
    runningCount: 0,
    runningRuleIds: [],
    runningAgentIds: [],
    runningSessionIds: [],
    unreadSessionIds: ['sess_trig_hb_1'],
    registeredChannels: [
      { id: 'session', label: 'Session', available: true },
      { id: 'home-away', label: 'Home Away', available: true },
      { id: 'desktop-os', label: 'Desktop OS', available: !isBrowser },
    ],
    rules: [
      {
        id: 'trig_hb_1',
        name: 'Morning workspace heartbeat',
        description: 'Checks open workspace notes on a natural interval.',
        enabled: true,
        kind: 'heartbeat',
        agentId: 'default',
        mode: 'chat',
        memoryMode: 'write',
        contextMode: 'continuous',
        prompt: 'Check recent workspace context and leave a brief note if helpful.',
        channels: ['session', 'home-away'],
        heartbeat: {
          minIntervalMs: 45 * 60_000,
          maxIntervalMs: 120 * 60_000,
          currentIntervalMs: 75 * 60_000,
          avoidRecentChatMs: 15 * 60_000,
        },
        policy: { mode: 'convenient' },
        sessionId: 'sess_trig_hb_1',
        hasUnread: true,
        unreadCount: 1,
        running: false,
        nextRunAt: nowMs + 42 * 60_000,
        lastRunAt: nowMs - 33 * 60_000,
        lastOutcome: 'completed',
        lastSummary: 'Reviewed 2 open items and queued a brief reminder.',
        runsToday: 2,
        createdAt: nowMs - 86_400_000 * 3,
        updatedAt: nowMs - 33 * 60_000,
      },
      {
        id: 'trig_hook_1',
        name: 'Local CI webhook',
        description: 'Receives loopback notifications from local build scripts.',
        enabled: true,
        kind: 'webhook',
        agentId: 'nova',
        mode: 'task',
        memoryMode: 'readonly',
        contextMode: 'stateless',
        prompt: 'Inspect the local CI webhook payload and summarize failures.',
        channels: ['session', 'desktop-os'],
        webhook: {
          hookId: 'ci-local-01',
          endpointPath: '/api/apsis/triggers/hooks/ci-local-01',
          tokenPreview: 'apsis_••••_01',
        },
        policy: { mode: 'strict' },
        sessionId: 'sess_trig_hook_1',
        hasUnread: false,
        unreadCount: 0,
        running: false,
        lastRunAt: nowMs - 2 * 3_600_000,
        lastOutcome: 'silent',
        runsToday: 1,
        createdAt: nowMs - 86_400_000,
        updatedAt: nowMs - 2 * 3_600_000,
      },
    ],
    recentRuns: [
      {
        runId: 'run_mock_1',
        ruleId: 'trig_hb_1',
        ruleName: 'Morning workspace heartbeat',
        agentId: 'default',
        sessionId: 'sess_trig_hb_1',
        kind: 'heartbeat',
        startedAt: nowMs - 33 * 60_000,
        finishedAt: nowMs - 32 * 60_000,
        outcome: 'completed',
        summary: 'Reviewed 2 open items and queued a brief reminder.',
      },
    ],
    awayDeliveries: [],
    nativeSchedules: [
      {
        id: 'dsh_sched_1',
        label: 'Daily status digest',
        cron: '0 9 * * *',
        nextRunAt: nowMs + 6 * 3_600_000,
        enabled: true,
        sessionId: 'sess_native_1',
        source: 'dsh-schedule',
      },
    ],
    recentDesktopNotifications: [],
  }

  const mockTriggersBox = createBox<SettingsTriggersState>({
    status: isLoading ? 'loading' : isError ? 'error' : 'ready',
    available: true,
    busy: false,
    error: isError ? 'Triggers service unreachable' : null,
    snapshot: isLoading ? null : initialMockTriggersSnapshot,
    agents: mockTriggerAgents,
  })

  return {
    appearance: {
      appearanceStore,
      windowEnvironmentStore,
      weatherClient,
      searchCities: searchCuratedWeatherCities,
      locale: localeBox.observable,
      setLocale(id) {
        localeBox.update(prev => ({ ...prev, active: id }))
        const localizedCatalog = new Map(
          buildInitialShortcutsCatalog(id).map(item => [item.id, item]),
        )
        hotkeysBox.update(prev => ({
          ...prev,
          catalog: prev.catalog.map(row => {
            const fresh = localizedCatalog.get(row.id)
            return fresh ? { ...row, label: fresh.label, aliases: fresh.aliases } : row
          }),
          fixedCatalog: buildMockFixedCatalog(id),
        }))
      },
      motionLevel: motionBox.observable,
      setMotionLevel(level) {
        motionBox.set({ preferred: level, effective: level, systemReducedMotion: false })
      },
      uiMode: uiModeBox.observable,
      async refreshUiMode() {
        uiModeBox.update(prev => ({ ...prev, status: 'ready', error: null }))
      },
      async switchToNativeUi() {
        uiModeBox.update(prev => ({ ...prev, status: 'ready', mode: 'native', error: null }))
      },
    },

    models: {
      state: modelsBox.observable,
      async load() {
        modelsBox.update(prev => ({
          ...prev,
          status: 'ready',
          error: null,
          providers: prev.providers.length > 0 ? prev.providers : mockProviders,
          catalogGroups: prev.catalogGroups.length > 0 ? prev.catalogGroups : mockCatalogGroups,
        }))
      },
      async saveProviderConfig(providerId, patch) {
        if (patch.headers !== undefined) {
          sanitizeProviderHeaders(patch.headers as Readonly<Record<string, unknown>>)
        }
        const existing = modelsBox.get().providers.find(p => p.provider === providerId)
        if (existing && existing.editable === false) {
          throw new Error(`Provider "${providerId}" is runtime-only and cannot be edited`)
        }
        const targetNs = existing?.settingsNs ?? 'llm-pi-ai'
        const currentNsRev = Math.max(
          0,
          ...modelsBox
            .get()
            .providers.filter(p => p.settingsNs === targetNs)
            .map(p => p.revision ?? 1),
        )
        const nextNsRev = currentNsRev + 1
        const isDeepSeekReset =
          targetNs === 'llm-deepseek' &&
          (patch.resetModels === true || (patch.models !== undefined && patch.models.length === 0))
        const defaultOfficialModels =
          mockProviders.find(p => p.provider === 'deepseek-official')?.models ?? []
        const defaultOfficialCatalogGroup = mockCatalogGroups.find(
          g => g.id === 'deepseek-official',
        )
        modelsBox.update(prev => ({
          ...prev,
          lastMutatedRevisions: { ...(prev.lastMutatedRevisions ?? {}), [targetNs]: nextNsRev },
          ...(isDeepSeekReset &&
          defaultOfficialCatalogGroup &&
          !prev.catalogGroups.some(g => g.id === 'deepseek-official')
            ? { catalogGroups: [defaultOfficialCatalogGroup, ...prev.catalogGroups] }
            : {}),
          providers: prev.providers.map(p => {
            if (p.provider !== providerId) {
              return p.settingsNs === targetNs ? { ...p, revision: nextNsRev } : p
            }
            const clearKeyEnv =
              patch.clearApiKeyEnv === true ||
              (patch.allowUnauthenticated === true && patch.apiKeyEnv === undefined)
            const nextSelectionMode =
              patch.modelSelectionMode ??
              ((patch.models !== undefined || Object.keys(patch).length === 0) &&
              p.declared === false &&
              p.settingsNs === 'llm-pi-ai'
                ? 'curated'
                : p.modelSelectionMode)
            return {
              ...p,
              configured: true,
              ...(patch.baseURL !== undefined ? { baseURL: patch.baseURL } : {}),
              ...(patch.api !== undefined ? { api: patch.api } : {}),
              ...(clearKeyEnv
                ? { apiKeyEnv: undefined }
                : patch.apiKeyEnv !== undefined
                  ? { apiKeyEnv: patch.apiKeyEnv }
                  : {}),
              ...(patch.allowUnauthenticated !== undefined
                ? { allowUnauthenticated: patch.allowUnauthenticated }
                : {}),
              ...(nextSelectionMode !== undefined ? { modelSelectionMode: nextSelectionMode } : {}),
              ...(isDeepSeekReset
                ? {
                    models: defaultOfficialModels,
                    hasUserModelsOverride: undefined,
                    catalogModelCount: defaultOfficialModels.length,
                  }
                : patch.models !== undefined
                  ? {
                      models: patch.models,
                      ...(targetNs === 'llm-deepseek' ? { hasUserModelsOverride: true } : {}),
                    }
                  : {}),
              ...(Object.keys(patch).length === 0 ? { active: true } : {}),
              revision: nextNsRev,
            }
          }),
        }))
      },
      async addCustomProvider(providerId, config) {
        const idValidation = validateCustomProviderId(providerId)
        if (!idValidation.ok) throw new Error(idValidation.message)
        const id = idValidation.id
        if (config.headers !== undefined) {
          sanitizeProviderHeaders(config.headers as Readonly<Record<string, unknown>>)
        }
        const duplicate = modelsBox
          .get()
          .providers.some(p => p.provider.trim().toLowerCase() === id.toLowerCase())
        if (duplicate) {
          throw new Error(`Provider "${id}" already exists`)
        }
        const explicitKeyEnv = config.apiKeyEnv?.trim()
        const row: SettingsProviderRow = {
          provider: id,
          displayName: config.displayName?.trim() || id,
          settingsNs: 'llm-pi-ai',
          settingsPath: ['providers', id],
          active: true,
          configured: true,
          removable: true,
          declared: true,
          editable: true,
          baseURL: config.baseURL,
          api: config.api || 'openai-completions',
          ...(explicitKeyEnv ? { apiKeyEnv: explicitKeyEnv } : {}),
          ...(config.allowUnauthenticated !== undefined
            ? { allowUnauthenticated: config.allowUnauthenticated }
            : {}),
          derivedKeyRef: explicitKeyEnv || deriveProviderKeyRef(id),
          keyConfigured: false,
          keyWritable: true,
          models: config.models ?? [],
          revision: 1,
        }
        modelsBox.update(prev => ({
          ...prev,
          providers: [...prev.providers, row],
        }))
      },
      async removeProviderConfig(providerId) {
        modelsBox.update(prev => {
          const target = prev.providers.find(p => p.provider === providerId)
          if (target && target.declared === false) {
            return {
              ...prev,
              providers: prev.providers.map(p =>
                p.provider === providerId
                  ? {
                      ...p,
                      active: false,
                      configured: false,
                      removable: false,
                      baseURL: undefined,
                      apiKeyEnv: undefined,
                      allowUnauthenticated: undefined,
                      models: [],
                      revision: (p.revision ?? 1) + 1,
                    }
                  : p,
              ),
            }
          }
          return {
            ...prev,
            providers: prev.providers.filter(p => p.provider !== providerId),
          }
        })
      },
      async setApiKey(ref, value, providerId) {
        const masked = value.length > 4 ? `••••${value.slice(-4)}` : '••••'
        modelsBox.update(prev => ({
          ...prev,
          providers: prev.providers.map(p => {
            const matched = providerId
              ? p.provider === providerId
              : (p.apiKeyEnv ?? p.derivedKeyRef) === ref
            return matched
              ? {
                  ...p,
                  apiKeyEnv: p.apiKeyEnv ?? ref,
                  derivedKeyRef: ref,
                  keyConfigured: true,
                  keySource: 'file',
                  keyMasked: masked,
                  active: true,
                  configured: true,
                  revision: (p.revision ?? 1) + 1,
                }
              : p
          }),
        }))
      },
      async unsetApiKey(ref) {
        modelsBox.update(prev => ({
          ...prev,
          providers: prev.providers.map(p =>
            (p.apiKeyEnv ?? p.derivedKeyRef) === ref
              ? {
                  ...p,
                  keyConfigured: false,
                  keySource: undefined,
                  keyMasked: undefined,
                  revision: (p.revision ?? 1) + 1,
                }
              : p,
          ),
        }))
      },
      async discoverModels(_ns, req) {
        return [
          { id: `${req.provider}-default`, name: `${req.provider} Default`, contextWindow: 128000 },
          { id: `${req.provider}-fast`, name: `${req.provider} Fast`, contextWindow: 128000 },
        ]
      },
      async setDefaultModel(route) {
        const provider = route.provider.trim()
        const model = route.model.trim()
        if (!provider || !model) {
          throw new Error('Default model provider and model are required')
        }
        modelsBox.update(prev => ({
          ...prev,
          defaultModel: { provider, model },
          auxiliarySlots: {
            ...prev.auxiliarySlots,
            auxiliary: prev.auxiliarySlots.auxiliary.configured
              ? prev.auxiliarySlots.auxiliary
              : {
                  ...prev.auxiliarySlots.auxiliary,
                  effective: { provider, model, source: 'default_fallback' },
                },
            organizer: prev.auxiliarySlots.organizer.configured
              ? prev.auxiliarySlots.organizer
              : {
                  ...prev.auxiliarySlots.organizer,
                  effective: { provider, model, source: 'default_fallback' },
                },
            judge: prev.auxiliarySlots.judge.configured
              ? prev.auxiliarySlots.judge
              : {
                  ...prev.auxiliarySlots.judge,
                  effective: { provider, model, source: 'default_fallback' },
                },
          },
        }))
      },
      async setAuxiliarySlot(_slot, route) {
        const hasRoute = Boolean(route.provider.trim() && route.model.trim())
        const configured = hasRoute
          ? { provider: route.provider.trim(), model: route.model.trim() }
          : null
        const fallback = modelsBox.get().defaultModel ?? {
          provider: 'deepseek-official',
          model: 'deepseek-chat',
        }
        const effective = hasRoute
          ? { provider: route.provider.trim(), model: route.model.trim(), source: 'configured' as const }
          : { provider: fallback.provider, model: fallback.model, source: 'default_fallback' as const }
        modelsBox.update(prev => ({
          ...prev,
          auxiliarySlots: {
            ...prev.auxiliarySlots,
            auxiliary: { slotId: 'auxiliary', configured, effective },
            organizer: { slotId: 'organizer', configured, effective },
            judge: { slotId: 'judge', configured, effective },
          },
        }))
      },
      async refreshCatalog() {
        return {
          ok: true,
          status: 'not-modified',
          changedProviders: [],
          acceptedModels: 0,
          rejectedModels: 0,
        }
      },
      async startDeepSeekSignIn() {
        modelsBox.update(prev => ({
          ...prev,
          deepSeekAccount: {
            available: true,
            signedIn: true,
            phase: 'signed-in',
            authorizeUrl: null,
            attemptId: null,
            profileName: 'DeepSeek User',
            profileContact: 'u***@example.com',
            error: null,
          },
        }))
      },
      async cancelDeepSeekSignIn() {
        modelsBox.update(prev => ({
          ...prev,
          deepSeekAccount: {
            ...(prev.deepSeekAccount ?? DEFAULT_DEEPSEEK_ACCOUNT_STATE),
            available: true,
            phase: prev.deepSeekAccount?.signedIn ? 'signed-in' : 'idle',
            authorizeUrl: null,
            attemptId: null,
            error: null,
          },
        }))
      },
      async signOutDeepSeek() {
        modelsBox.update(prev => ({
          ...prev,
          catalogGroups: prev.catalogGroups.filter(g => g.id !== 'deepseek-account'),
          providers: prev.providers.filter(p => p.provider !== 'deepseek-account'),
          deepSeekAccount: {
            available: true,
            signedIn: false,
            phase: 'idle',
            authorizeUrl: null,
            attemptId: null,
            profileName: null,
            profileContact: null,
            error: null,
          },
        }))
      },
    },

    web: {
      state: webBox.observable,
      async refresh() {
        webBox.update(prev => ({ ...prev, status: 'ready', error: null }))
      },
      async updateField(field, value) {
        webBox.update(prev => ({
          ...prev,
          formValues: { ...prev.formValues, [field]: value },
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                ...(field === 'enableWebSearch' ? { enableWebSearch: Boolean(value) } : {}),
                ...(field === 'preferNativeModelSearch'
                  ? { preferNativeModelSearch: Boolean(value) }
                  : {}),
                ...(field === 'allowDeepSeekCrossModelSearch'
                  ? { allowDeepSeekCrossModelSearch: Boolean(value) }
                  : {}),
                ...(field === 'fallbackThirdPartyProvider'
                  ? {
                      fallbackThirdPartyProvider:
                        value as SettingsWebFormValues['fallbackThirdPartyProvider'],
                    }
                  : {}),
              }
            : prev.snapshot,
        }))
      },
      async setCredential(ref) {
        webBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                ...(ref === 'DEEPSEEK_API_KEY' ? { deepseekApiKeyConfigured: true } : {}),
                providers: prev.snapshot.providers?.map(p =>
                  p.credentialRef === ref ? { ...p, configured: true, ready: p.enabled } : p,
                ),
              }
            : prev.snapshot,
        }))
      },
      async unsetCredential(ref) {
        webBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                ...(ref === 'DEEPSEEK_API_KEY' ? { deepseekApiKeyConfigured: false } : {}),
                providers: prev.snapshot.providers?.map(p =>
                  p.credentialRef === ref ? { ...p, configured: false, ready: false } : p,
                ),
              }
            : prev.snapshot,
        }))
      },
      async testSearch(opts) {
        return {
          providerId: opts?.providerId ?? 'apsis-auto',
          resolvedProviderId: opts?.providerId ?? 'gemini-grounding',
          sourceCount: 4,
          hasContent: true,
          durationMs: 410,
          sampleUrls: ['https://example.org/apsis-docs'],
        }
      },
    },

    browser: {
      state: browserBox.observable,
      async refresh() {
        browserBox.update(prev => ({
          ...prev,
          status: 'ready',
          error: null,
          snapshot: prev.snapshot ?? mockBrowserSnapshot,
        }))
      },
      async updateField(field, value) {
        const normalized = normalizeBrowserFieldValue(field, value)
        browserBox.update(prev => {
          const nextForm = { ...prev.formValues, [field]: normalized }
          return {
            ...prev,
            formValues: nextForm,
            snapshot: prev.snapshot
              ? {
                  ...prev.snapshot,
                  enabled: nextForm.enabled,
                  mode: nextForm.customCdpUrl
                    ? 'remote_cdp'
                    : nextForm.defaultHeadless
                      ? 'headless'
                      : 'visible',
                  viewport: {
                    width: nextForm.viewportWidth,
                    height: nextForm.viewportHeight,
                  },
                  idleTimeoutMs: nextForm.idleTimeoutMinutes * 60_000,
                  customCdpConfigured: nextForm.customCdpUrl.length > 0,
                }
              : prev.snapshot,
          }
        })
      },
      async testRemoteCdp(cdpUrl) {
        const candidate = (cdpUrl ?? browserBox.get().formValues.customCdpUrl).trim()
        if (!candidate) {
          return { ok: false, error: 'Custom CDP URL is empty' }
        }
        if (!/^(https?|wss?):\/\//i.test(candidate)) {
          return { ok: false, error: 'CDP URL must start with http://, https://, ws://, or wss://' }
        }
        if (isError) {
          return { ok: false, error: `Could not reach ${candidate}` }
        }
        return {
          ok: true,
          browser: 'Chrome/134.0.0.0',
          protocolVersion: '1.3',
          targetsCount: 2,
          summary: `Connected to Chrome/134.0.0.0 (${candidate})`,
        }
      },
      async closeBrowser() {
        browserBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? { ...prev.snapshot, status: 'idle', activeTabId: null, tabs: [], url: '', title: '' }
            : prev.snapshot,
        }))
      },
    },

    memory: {
      state: memoryBox.observable,
      async refresh() {
        memoryBox.update(prev => ({ ...prev, status: 'ready', error: null }))
      },
      async updateMemoryField(field, value) {
        memoryBox.update(prev => ({
          ...prev,
          formValues: { ...prev.formValues, [field]: value },
        }))
      },
      async updateEmbeddingConfig(patch) {
        memoryBox.update(prev => {
          const nextEmb = { ...prev.formValues.embedding, ...patch }
          const isLoopback = (() => {
            try {
              const host = new URL(nextEmb.apiBaseUrl).hostname.toLowerCase()
              if (
                host === 'localhost' ||
                host === '::1' ||
                host === '[::1]' ||
                host === '0.0.0.0'
              ) {
                return true
              }
              const ipv4 = host.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
              return Boolean(
                ipv4 &&
                  Number(ipv4[1]) <= 255 &&
                  Number(ipv4[2]) <= 255 &&
                  Number(ipv4[3]) <= 255,
              )
            } catch {
              return false
            }
          })()
          const nextModelKey =
            nextEmb.mode === 'disabled'
              ? ''
              : nextEmb.mode === 'local'
                ? `local:${nextEmb.localModel.trim() || 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'}`
                : nextEmb.mode === 'gemini'
                  ? `gemini:${nextEmb.apiModel.trim() || 'gemini-embedding-001'}`
                  : `openai:${(nextEmb.apiBaseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')}:${nextEmb.apiModel.trim() || 'text-embedding-3-small'}`
          const nextState =
            nextEmb.mode === 'disabled'
              ? ('disabled' as const)
              : nextEmb.mode === 'gemini'
                ? nextEmb.apiKey.trim()
                  ? ('ready' as const)
                  : ('idle' as const)
                : nextEmb.mode === 'openai_compatible'
                  ? nextEmb.apiKey.trim() || isLoopback
                    ? ('ready' as const)
                    : ('idle' as const)
                  : prev.embeddingStatus?.state === 'disabled' ||
                      prev.embeddingStatus?.mode !== 'local'
                    ? ('ready' as const)
                    : (prev.embeddingStatus?.state ?? ('ready' as const))
          return {
            ...prev,
            formValues: {
              ...prev.formValues,
              embedding: nextEmb,
            },
            embeddingStatus: prev.embeddingStatus
              ? {
                  ...prev.embeddingStatus,
                  mode: nextEmb.mode,
                  modelKey: nextModelKey,
                  state: nextState,
                }
              : prev.embeddingStatus,
          }
        })
      },
      async updateCompactionThresholdRatio(ratio) {
        const clamped = clampCompactionThresholdRatio(ratio)
        memoryBox.update(prev => ({
          ...prev,
          autoCompactionThresholdRatio: clamped,
        }))
        budgetBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                compaction: {
                  autoThresholdRatio: clamped,
                  defaultThresholdRatio: DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
                  minThresholdRatio: MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
                  maxThresholdRatio: MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
                },
              }
            : prev.snapshot,
        }))
      },
      async runDreaming(agentId) {
        const target = agentId || 'default'
        memoryBox.update(prev => {
          const snap = prev.snapshot
          if (!snap) return prev
          const prevAgent = snap.agents?.[target]
          return {
            ...prev,
            snapshot: {
              ...snap,
              revision: (snap.revision ?? 1) + 1,
              agents: {
                ...(snap.agents ?? {}),
                [target]: {
                  ...(prevAgent ?? {}),
                  agentId: target,
                  dreaming: {
                    state: 'idle',
                    lastCompletedAt: Date.now(),
                    processedSessions: (prevAgent?.dreaming?.processedSessions ?? 0) + 1,
                  },
                },
              },
            },
          }
        })
        return { completed: true }
      },
      async previewHistoricalSessions(opts) {
        const agentId = typeof opts === 'string' ? opts : (opts?.agentId ?? 'default')
        return {
          agentId,
          sessionIds: [],
          sessionCount: 0,
          totalTurns: 0,
          estimatedInputTokens: 0,
          items: [],
          nextCursor: null,
          hasMore: false,
        }
      },
      async consolidateHistoricalSessions() {
        return { submitted: true }
      },
      async readDiagnosticTraces(opts) {
        const agentId = opts?.agentId ?? 'default'
        return [
          {
            ts: new Date(nowMs - 45 * 60_000).toISOString(),
            kind: 'dreaming',
            agentId,
            action: 'run_dreaming',
            outcome: 'completed:3_sessions',
            elapsedMs: 1240,
          },
          {
            ts: new Date(nowMs - 10 * 60_000).toISOString(),
            kind: 'recall',
            agentId,
            action: 'recall_context',
            outcome: 'hit:2',
            queryPreview: 'Mock recall query',
            elapsedMs: 36,
          },
        ]
      },
      async exportBundle(opts) {
        return {
          destinationDir: opts.destinationDir,
          agentId: opts.agentId ?? 'default',
          exportedFiles: ['manifest.json', 'shared/facts.md'],
        }
      },
      async importBundle(opts) {
        const modeUsed = opts.mode === 'replace' ? 'replace' : 'merge'
        return {
          agentId: opts.agentId ?? 'default',
          sourceAgentId: opts.sourceAgentId ?? 'default',
          modeUsed,
          importedFiles: ['items/facts_and_prefs.md'],
          snapshotDir: modeUsed === 'replace' ? '.snapshots/pre-import-mock' : null,
        }
      },
      async listTombstones(opts) {
        return {
          agentId: opts?.agentId ?? 'default',
          scope: opts?.scope ?? 'shared',
          entries: [],
          total: 0,
        }
      },
      async readFile(relPath) {
        return {
          relPath,
          content: `# Mock file ${relPath}`,
          sizeBytes: 24,
          mtimeMs: nowMs,
          truncated: false,
        }
      },
      async clearLastError() {
        memoryBox.update(prev => ({
          ...prev,
          error: null,
          snapshot: prev.snapshot ? { ...prev.snapshot, lastError: null } : prev.snapshot,
        }))
        return { cleared: true }
      },
    },

    budget: {
      state: budgetBox.observable,
      async refresh() {
        budgetBox.update(prev => ({ ...prev, status: 'ready', error: null }))
      },
      async loadUsageRecords(offset, limit = 20) {
        const safeOffset = Math.max(0, Math.floor(offset))
        const safeLimit = Math.max(1, Math.floor(limit))
        const page: SettingsUsageRecordsPage = {
          offset: safeOffset,
          limit: safeLimit,
          total: mockAllUsageRecords.length,
          records: mockAllUsageRecords.slice(safeOffset, safeOffset + safeLimit),
        }
        budgetBox.update(prev => ({
          ...prev,
          recordsPage: page,
          recordsLoading: false,
          recordsError: null,
        }))
        return page
      },
    },

    hotkeys: {
      state: hotkeysBox.observable,
      async setGlobalHotkey(next): Promise<ApsisDesktopHotkeyMutationResult> {
        const prev = hotkeysBox.get()
        if (!prev.desktopBridgeAvailable) {
          return {
            ok: false,
            hotkey: null,
            registered: false,
            defaultHotkey: 'Alt+Shift+S',
            overriddenByFlag: false,
            platform: prev.platform,
            error: 'Desktop app only',
          }
        }
        const info: ApsisDesktopHotkeyMutationResult = {
          ok: true,
          hotkey: next,
          registered: next !== null,
          defaultHotkey: 'Alt+Shift+S',
          overriddenByFlag: false,
          platform: prev.platform,
        }
        hotkeysBox.update(state => ({
          ...state,
          desktopHotkey: info,
          desktopError: null,
        }))
        return info
      },
      async resetGlobalHotkey(): Promise<ApsisDesktopHotkeyMutationResult> {
        const prev = hotkeysBox.get()
        const info: ApsisDesktopHotkeyMutationResult = {
          ok: prev.desktopBridgeAvailable,
          hotkey: prev.desktopBridgeAvailable ? 'Alt+Shift+S' : null,
          registered: prev.desktopBridgeAvailable,
          defaultHotkey: 'Alt+Shift+S',
          overriddenByFlag: false,
          platform: prev.platform,
          ...(prev.desktopBridgeAvailable ? {} : { error: 'Desktop app only' }),
        }
        if (prev.desktopBridgeAvailable) {
          hotkeysBox.update(state => ({ ...state, desktopHotkey: info, desktopError: null }))
        }
        return info
      },
      describeBinding(binding) {
        return {
          keys: formatMockBindingKeys(binding, hotkeysBox.get().platform),
          issue: null,
          conflicts: [],
        }
      },
      async setShortcutBinding(commandId, binding): Promise<SettingsShortcutEditResult> {
        hotkeysBox.update(prev => ({
          ...prev,
          catalog: prev.catalog.map(row =>
            row.id === commandId
              ? {
                  ...row,
                  binding,
                  keys: formatMockBindingKeys(binding, prev.platform),
                  modified: true,
                }
              : row,
          ),
        }))
        return { status: 'saved' }
      },
      async resetShortcutBinding(commandId): Promise<SettingsShortcutEditResult> {
        const baseline = buildInitialShortcutsCatalog(localeBox.get().active).find(
          row => row.id === commandId,
        )
        if (!baseline) return { status: 'not-ready' }
        hotkeysBox.update(prev => ({
          ...prev,
          catalog: prev.catalog.map(row => (row.id === commandId ? baseline : row)),
        }))
        return { status: 'saved' }
      },
      async resetAllShortcuts(): Promise<SettingsShortcutEditResult> {
        hotkeysBox.update(prev => ({
          ...prev,
          catalog: buildInitialShortcutsCatalog(localeBox.get().active),
        }))
        return { status: 'saved' }
      },
      async setRecording() {
        // No-op in mock adapter.
      },
    },

    triggers: {
      state: mockTriggersBox.observable,
      async refresh() {
        mockTriggersBox.update(prev => ({
          ...prev,
          status: 'ready',
          error: null,
          snapshot: prev.snapshot ?? initialMockTriggersSnapshot,
        }))
      },
      async setGlobalPaused(paused) {
        mockTriggerRev += 1
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? { ...prev.snapshot, revision: mockTriggerRev, globalPaused: paused }
            : prev.snapshot,
        }))
      },
      async setMaxConcurrency(maxConcurrency) {
        mockTriggerRev += 1
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? { ...prev.snapshot, revision: mockTriggerRev, maxConcurrency }
            : prev.snapshot,
        }))
      },
      async createRule(rule: ApsisTriggerRuleDraftInput) {
        mockTriggerRev += 1
        const id = `trig_mock_${String(mockTriggerRev)}`
        const created: ApsisTriggerRuleViewLike = {
          id,
          name: rule.name,
          ...(rule.description ? { description: rule.description } : {}),
          enabled: rule.enabled ?? true,
          kind: rule.kind,
          agentId: rule.agentId,
          mode: rule.mode,
          memoryMode: rule.memoryMode,
          ...(rule.cwd ? { cwd: rule.cwd } : {}),
          contextMode: rule.contextMode,
          prompt: rule.prompt,
          channels: [...rule.channels],
          ...(rule.schedule ? { schedule: rule.schedule } : {}),
          ...(rule.heartbeat
            ? {
                heartbeat: {
                  ...rule.heartbeat,
                  currentIntervalMs:
                    rule.heartbeat.currentIntervalMs ?? rule.heartbeat.minIntervalMs,
                },
              }
            : {}),
          ...(rule.scriptProbe ? { scriptProbe: rule.scriptProbe } : {}),
          ...(rule.fileWatch ? { fileWatch: rule.fileWatch } : {}),
          ...(rule.kind === 'webhook'
            ? {
                webhook: {
                  hookId: `hook_${id}`,
                  endpointPath: `/api/apsis/triggers/hooks/hook_${id}`,
                  tokenPreview: 'apsis_••••_new',
                },
              }
            : {}),
          ...(rule.presenceReturn ? { presenceReturn: rule.presenceReturn } : {}),
          ...(rule.quietHours ? { quietHours: rule.quietHours } : {}),
          ...(rule.dailyBudget ? { dailyBudget: rule.dailyBudget } : {}),
          ...(rule.cooldownMs !== undefined ? { cooldownMs: rule.cooldownMs } : {}),
          policy: rule.policy ?? { mode: 'convenient' },
          hasUnread: false,
          unreadCount: 0,
          running: false,
          runsToday: 0,
          createdAt: nowMs,
          updatedAt: nowMs,
        }
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                revision: mockTriggerRev,
                rules: [created, ...prev.snapshot.rules],
              }
            : prev.snapshot,
        }))
      },
      async updateRule(ruleId, patch) {
        mockTriggerRev += 1
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                revision: mockTriggerRev,
                rules: prev.snapshot.rules.map(rule => {
                  if (rule.id !== ruleId) return rule
                  const next: Record<string, unknown> = { ...rule, updatedAt: nowMs }
                  if (patch.name !== undefined) next.name = patch.name
                  if (patch.description === null) delete next.description
                  else if (patch.description !== undefined) next.description = patch.description
                  if (patch.enabled !== undefined) next.enabled = patch.enabled
                  if (patch.agentId !== undefined) next.agentId = patch.agentId
                  if (patch.mode !== undefined) next.mode = patch.mode
                  if (patch.customPresetId === null) delete next.customPresetId
                  else if (patch.customPresetId !== undefined) next.customPresetId = patch.customPresetId
                  if (patch.memoryMode !== undefined) next.memoryMode = patch.memoryMode
                  if (patch.cwd === null) delete next.cwd
                  else if (patch.cwd !== undefined) next.cwd = patch.cwd
                  if (patch.contextMode !== undefined) next.contextMode = patch.contextMode
                  if (patch.statelessRecentSummaryCount !== undefined) {
                    next.statelessRecentSummaryCount = patch.statelessRecentSummaryCount
                  }
                  if (patch.prompt !== undefined) next.prompt = patch.prompt
                  if (patch.channels !== undefined) next.channels = [...patch.channels]
                  if (patch.schedule === null) delete next.schedule
                  else if (patch.schedule !== undefined) next.schedule = { ...patch.schedule }
                  if (patch.heartbeat === null) delete next.heartbeat
                  else if (patch.heartbeat !== undefined) {
                    const mergedMin = patch.heartbeat.minIntervalMs ?? rule.heartbeat?.minIntervalMs ?? 2_700_000
                    const mergedMax = patch.heartbeat.maxIntervalMs ?? rule.heartbeat?.maxIntervalMs ?? 7_200_000
                    next.heartbeat = {
                      ...rule.heartbeat,
                      ...patch.heartbeat,
                      minIntervalMs: mergedMin,
                      maxIntervalMs: mergedMax,
                      currentIntervalMs:
                        patch.heartbeat.currentIntervalMs ??
                        rule.heartbeat?.currentIntervalMs ??
                        mergedMin,
                    }
                  }
                  if (patch.scriptProbe === null) delete next.scriptProbe
                  else if (patch.scriptProbe !== undefined) {
                    next.scriptProbe = { ...rule.scriptProbe, ...patch.scriptProbe }
                  }
                  if (patch.fileWatch === null) delete next.fileWatch
                  else if (patch.fileWatch !== undefined) {
                    next.fileWatch = { ...rule.fileWatch, ...patch.fileWatch }
                  }
                  if (patch.presenceReturn === null) delete next.presenceReturn
                  else if (patch.presenceReturn !== undefined) {
                    next.presenceReturn = { ...rule.presenceReturn, ...patch.presenceReturn }
                  }
                  if (patch.quietHours === null) delete next.quietHours
                  else if (patch.quietHours !== undefined) next.quietHours = { ...patch.quietHours }
                  if (patch.dailyBudget === null) delete next.dailyBudget
                  else if (patch.dailyBudget !== undefined) next.dailyBudget = { ...patch.dailyBudget }
                  if (patch.cooldownMs === null) delete next.cooldownMs
                  else if (patch.cooldownMs !== undefined) next.cooldownMs = patch.cooldownMs
                  if (patch.policy !== undefined) {
                    next.policy = { ...rule.policy, ...patch.policy }
                  }
                  return next as unknown as ApsisTriggerRuleViewLike
                }),
              }
            : prev.snapshot,
        }))
      },
      async toggleRule(ruleId, enabled) {
        mockTriggerRev += 1
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                revision: mockTriggerRev,
                rules: prev.snapshot.rules.map(rule =>
                  rule.id === ruleId ? { ...rule, enabled, updatedAt: nowMs } : rule,
                ),
              }
            : prev.snapshot,
        }))
      },
      async deleteRule(ruleId) {
        mockTriggerRev += 1
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                revision: mockTriggerRev,
                rules: prev.snapshot.rules.filter(rule => rule.id !== ruleId),
              }
            : prev.snapshot,
        }))
      },
      async runNow(ruleId) {
        mockTriggerRev += 1
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                revision: mockTriggerRev,
                rules: prev.snapshot.rules.map(rule =>
                  rule.id === ruleId
                    ? {
                        ...rule,
                        lastRunAt: nowMs,
                        lastOutcome: 'completed' as const,
                        runsToday: rule.runsToday + 1,
                      }
                    : rule,
                ),
              }
            : prev.snapshot,
        }))
      },
      async revealWebhookToken() {
        return mockWebhookToken
      },
      async rotateWebhookToken(ruleId) {
        mockTriggerRev += 1
        mockWebhookToken = `apsis_hook_rotated_${String(mockTriggerRev)}`
        mockTriggersBox.update(prev => ({
          ...prev,
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                revision: mockTriggerRev,
                rules: prev.snapshot.rules.map(rule =>
                  rule.id === ruleId && rule.webhook
                    ? {
                        ...rule,
                        webhook: {
                          ...rule.webhook,
                          tokenPreview: `apsis_••••_${String(mockTriggerRev)}`,
                        },
                      }
                    : rule,
                ),
              }
            : prev.snapshot,
        }))
        return mockWebhookToken
      },
    },

    plugins: {
      state: pluginsBox.observable,
      async load() {
        pluginsBox.update(prev => ({
          ...prev,
          status: 'ready',
          error: null,
          plugins: prev.plugins.length > 0 ? prev.plugins : mockPlugins,
        }))
      },
      async loadLspAuto() {
        pluginsBox.update(prev => ({
          ...prev,
          lspAutoStatus: 'ready',
          lspAutoAvailable: true,
          lspAutoSnapshot: mockLspAutoSnapshot,
          lspAutoError: null,
        }))
      },
      async setPluginEnabled(entryId, enabled) {
        pluginsBox.update(prev => ({
          ...prev,
          plugins: prev.plugins.map(row =>
            row.entryId === entryId || row.id === entryId
              ? { ...row, enabled, phase: enabled ? 'active' : null }
              : row,
          ),
        }))
      },
      openPluginManager() {
        // No-op in mock adapter.
      },
      async setFeedbackProactiveSuggest(enabled) {
        pluginsBox.update(prev => ({
          ...prev,
          generalPrefs: { ...prev.generalPrefs, feedbackProactiveSuggest: enabled },
        }))
      },
      async setLinkOpening(value) {
        pluginsBox.update(prev => ({
          ...prev,
          generalPrefs: { ...prev.generalPrefs, linkOpening: value },
        }))
      },
      async setTranscriptView(value) {
        pluginsBox.update(prev => ({
          ...prev,
          generalPrefs: { ...prev.generalPrefs, transcriptView: value },
        }))
      },
      async setDeveloperTools(enabled) {
        pluginsBox.update(prev => ({
          ...prev,
          generalPrefs: { ...prev.generalPrefs, developerTools: enabled },
        }))
      },
      async openSettingsDocument() {
        // No-op in mock adapter.
      },
      openClassicSettings() {
        // No-op in mock adapter.
      },
    },

    mcp: mockMcp,

    openMemoryPage: options.openMemoryPage ?? (() => {}),
    openSession: options.openSession ?? (() => {}),

    dispose() {
      if (disposed) return
      disposed = true
      if (ownsAppearanceStore) appearanceStore.dispose()
      if (ownsWindowEnvStore) windowEnvironmentStore.dispose()
      weatherClient.dispose()
      localeBox.clear()
      motionBox.clear()
      uiModeBox.clear()
      modelsBox.clear()
      webBox.clear()
      browserBox.clear()
      memoryBox.clear()
      mockTriggersBox.clear()
      budgetBox.clear()
      hotkeysBox.clear()
      pluginsBox.clear()
      mockMcp.dispose()
    },
  }
}
