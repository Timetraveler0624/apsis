import type { CuratedWeatherCity } from '../../shared/weather-cities.js'
import type {
  ApsisAgentProfileSummaryLike,
  ApsisCoreInfraSnapshotLike,
  ApsisExportMemoryBundleInputLike,
  ApsisExportMemoryBundleResultLike,
  ApsisHistoricalSessionsPreviewLike,
  ApsisImportMemoryBundleInputLike,
  ApsisImportMemoryBundleResultLike,
  ApsisListTombstonesOptionsLike,
  ApsisListTombstonesResultLike,
  ApsisMemoryEmbeddingRuntimeStatusLike,
  ApsisMemoryFileReadResultLike,
  ApsisMemorySnapshotLike,
  ApsisMemoryTraceEntryLike,
  ApsisModelRouteConfigLike,
  ApsisModelSlotViewLike,
  ApsisPreviewHistoricalSessionsOptionsLike,
  ApsisReadDiagnosticTracesOptionsLike,
  ApsisSessionMemoryMode,
  ApsisTriggerRuleDraftInput,
  ApsisTriggerRulePatchInput,
  ApsisTriggersSnapshotLike,
  ApsisUsageRecordLike,
  ApsisWebProvidersSnapshotLike,
  ApsisWebRouteResolutionLike,
  ApsisWebSearchTestResultLike,
  HostObservable,
} from '../chat/apsis-stores.js'
import type {
  RealWeatherFeedSnapshot,
  WindowEnvironmentStore,
} from '../home/rain/types.js'
import type { ApsisShellLocaleKey } from '../i18n.js'
import type { MotionLevel } from '../motion/springEngine.js'
import type { StorageLike } from '../shell/layout-store.js'
import type { SettingsMcpSectionAdapter } from './mcp-adapter.js'

// ---------------------------------------------------------------------------
// Settings navigation & shared primitives
// ---------------------------------------------------------------------------

export type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'hotkeys'
  | 'models'
  | 'web'
  | 'browser'
  | 'mcp'
  | 'memory'
  | 'triggers' // Legacy deep links redirect to Workshop.
  | 'budget'
  | 'plugins'
  | 'system'

export const SETTINGS_SECTION_IDS: readonly SettingsSectionId[] = Object.freeze([
  'general',
  'appearance',
  'hotkeys',
  'models',
  'web',
  'browser',
  'mcp',
  'memory',
  'budget',
  'system',
])

export type MockSettingsScenario =
  | 'default'
  | 'loading'
  | 'error'
  | 'desktop'
  | 'browser'
  | 'downloading'

// ---------------------------------------------------------------------------
// Appearance store: 10 Apsis themes, typography, local fonts, startup landing
// ---------------------------------------------------------------------------

export type ApsisThemeId =
  | 'nord'
  | 'neutral-gray'
  | 'graphite'
  | 'warm-charcoal'
  | 'slate-teal'
  | 'mist-violet'
  | 'night'
  | 'blue-hour'
  | 'misty-rain'
  | 'ink-teal'

export type ApsisThemeGroup = 'soft' | 'deep'

export interface ApsisThemeMeta {
  readonly id: ApsisThemeId
  readonly group: ApsisThemeGroup
  readonly labelKey: ApsisShellLocaleKey
  readonly descKey: ApsisShellLocaleKey
}

export type ApsisSansFontId =
  | 'noto-sans-sc'
  | 'lxgw-wenkai'
  | 'inter'
  | 'yahei'
  | 'pingfang'
  | 'harmonyos'
  | 'misans'
  | 'source-han-serif'
  | 'sarasa'
  | 'system'
  | 'custom'

export type ApsisMonoFontId =
  | 'jetbrains-mono'
  | 'cascadia'
  | 'fira-code'
  | 'sf-mono'
  | 'consolas'
  | 'system-mono'
  | 'custom'

export interface ApsisFontPresetMeta<Id extends string> {
  readonly id: Id
  readonly labelKey: ApsisShellLocaleKey
  readonly stack: string
  readonly bundled: boolean
}

export interface ApsisTypographySettings {
  readonly sansFontId: ApsisSansFontId
  readonly customSansFamily: string
  readonly monoFontId: ApsisMonoFontId
  readonly customMonoFamily: string
  readonly bodyFontSize: number
  readonly codeFontSize: number
}

export type LocalFontsLoadStatus =
  | 'idle'
  | 'loading'
  | 'loaded'
  | 'unsupported'
  | 'denied'
  | 'error'

export interface LocalFontsLoadResult {
  readonly status: Exclude<LocalFontsLoadStatus, 'idle' | 'loading'>
  readonly families: readonly string[]
  readonly error?: string
}

export interface LocalFontDataLike {
  readonly family?: string
  readonly fullName?: string
  readonly postscriptName?: string
}

export type QueryLocalFontsFn = () => Promise<readonly LocalFontDataLike[]>

export type StartupLandingMode = 'home' | 'last-session'

export interface ApsisThemeMirrorLike {
  setFontFamily?(role: 'text' | 'code' | 'terminal', value: string): void
  setFontSize?(role: 'text' | 'code' | 'terminal', size: number): void
}

export interface ApsisAppearanceState {
  readonly themeId: ApsisThemeId
  readonly typography: ApsisTypographySettings
  readonly startupLanding: StartupLandingMode
  readonly resolvedSansStack: string
  readonly resolvedMonoStack: string
  readonly localFontsStatus: LocalFontsLoadStatus
  readonly localFontFamilies: readonly string[]
  readonly localFontsError: string | null
}

export interface ApsisAppearanceStoreOptions {
  readonly storage?: StorageLike | null
  readonly doc?: Document | null
  readonly themeMirror?: ApsisThemeMirrorLike | null
  readonly queryLocalFonts?: QueryLocalFontsFn | null
  readonly onThemeApplied?: (themeId: ApsisThemeId) => void
  readonly initialThemeId?: ApsisThemeId
  readonly initialTypography?: Partial<ApsisTypographySettings>
  readonly initialStartupLanding?: StartupLandingMode
}

export interface ApsisAppearanceStore {
  readonly state: HostObservable<ApsisAppearanceState>
  getState(): ApsisAppearanceState
  setThemeId(id: ApsisThemeId): void
  setTypography(patch: Partial<ApsisTypographySettings>): void
  resetTypography(): void
  setStartupLanding(landing: StartupLandingMode): void
  loadLocalSystemFonts(): Promise<LocalFontsLoadResult>
  dispose(): void
}

// ---------------------------------------------------------------------------
// Weather client (`/api/apsis/ui-shell/weather` + SSE `'ui-weather'`)
// ---------------------------------------------------------------------------

export type RealWeatherProviderId = 'met-norway' | 'open-meteo'

export interface RealWeatherServerState {
  readonly enabled: boolean
  readonly city: string
  readonly resolvedCityName: string | null
  readonly provider: RealWeatherProviderId
  readonly feed: RealWeatherFeedSnapshot
  readonly lastFetchError: string | null
  readonly nextRefreshAtMs: number | null
  readonly sourceAttribution: string
}

export interface WeatherClientState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly saving: boolean
  readonly refreshing: boolean
  readonly error: string | null
  readonly serverState: RealWeatherServerState | null
}

export interface WeatherConfigureInput {
  readonly enabled?: boolean
  readonly city?: string
  readonly provider?: RealWeatherProviderId
}

export interface ApsisWeatherClient {
  readonly state: HostObservable<WeatherClientState>
  getState(): WeatherClientState
  load(): Promise<RealWeatherServerState | null>
  refresh(): Promise<RealWeatherServerState | null>
  configure(input: WeatherConfigureInput): Promise<RealWeatherServerState | null>
  dispose(): void
}

// ---------------------------------------------------------------------------
// Section 1: Appearance & Environment
// ---------------------------------------------------------------------------

export interface SettingsLocaleOption {
  readonly id: string
  readonly label: string
}

export interface SettingsLocaleState {
  readonly active: string
  readonly locales: readonly SettingsLocaleOption[]
}

export interface SettingsMotionState {
  readonly preferred: MotionLevel
  readonly effective: MotionLevel
  readonly systemReducedMotion: boolean
}

export interface SettingsUiModeState {
  readonly status: 'idle' | 'loading' | 'ready' | 'switching' | 'error'
  readonly mode: 'apsis' | 'native'
  readonly requestedMode?: 'apsis' | 'native'
  readonly hotSwitchAvailable: boolean
  readonly overriddenByCliPatch: boolean
  readonly restartRequired?: boolean
  readonly error: string | null
}

export interface SettingsAppearanceSectionAdapter {
  readonly appearanceStore: ApsisAppearanceStore
  readonly windowEnvironmentStore: WindowEnvironmentStore
  readonly weatherClient: ApsisWeatherClient
  searchCities(query: string, limit?: number): readonly CuratedWeatherCity[]
  findCity(query: string): CuratedWeatherCity | null
  readonly locale: HostObservable<SettingsLocaleState>
  setLocale(id: string): void
  readonly motionLevel: HostObservable<SettingsMotionState>
  setMotionLevel(level: MotionLevel): void
  readonly uiMode: HostObservable<SettingsUiModeState>
  refreshUiMode(): Promise<void>
  switchToNativeUi(): Promise<void>
}

// ---------------------------------------------------------------------------
// Section 2: Models & Providers + Auxiliary Model Slots
// ---------------------------------------------------------------------------

export interface SettingsProviderModelEntry {
  readonly id: string
  readonly name?: string
  readonly reasoning?: boolean
  readonly input?: readonly string[]
  readonly contextWindow?: number
  readonly maxTokens?: number
  /** Preserved raw DSH model entry so unknown fields (`reasoningEfforts`, `compat`, `cost`, etc.) survive edits. */
  readonly raw?: Readonly<Record<string, unknown>>
}

export type SettingsModelSelectionMode = 'catalog' | 'curated'

export interface SettingsProviderRow {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly active: boolean
  readonly configured: boolean
  readonly removable: boolean
  /** `false` for runtime-only providers without an editable settings namespace/path. */
  readonly editable?: boolean
  readonly declared?: boolean
  readonly defaultBaseURL?: string
  readonly baseURL?: string
  readonly api?: string
  readonly apiKeyEnv?: string
  readonly allowUnauthenticated?: boolean
  readonly modelSelectionMode?: SettingsModelSelectionMode
  readonly hasModelOverrides?: boolean
  /** True when the user settings layer explicitly defines `models` for this provider. */
  readonly hasUserModelsOverride?: boolean
  readonly nativeAuthEnv?: readonly string[]
  readonly derivedKeyRef: string
  readonly keyConfigured: boolean
  readonly keySource?: string
  readonly keyMasked?: string
  readonly keyWritable: boolean
  readonly models: readonly SettingsProviderModelEntry[]
  readonly catalogModelCount?: number
  readonly accountAvailable?: boolean
  readonly error?: string
  readonly revision?: number
}

export interface SettingsModelCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

export interface SettingsDefaultModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export type SettingsDeepSeekAccountPhase =
  | 'idle'
  | 'waiting'
  | 'signed-in'
  | 'failed'
  | 'expired'

export interface SettingsDeepSeekAccountState {
  readonly available: boolean
  readonly signedIn: boolean
  readonly phase: SettingsDeepSeekAccountPhase
  readonly authorizeUrl: string | null
  readonly attemptId: string | null
  readonly profileName: string | null
  readonly profileContact: string | null
  readonly error: string | null
}

export interface SettingsCatalogRefreshResult {
  readonly ok: boolean
  readonly status: 'updated' | 'not-modified' | 'skipped' | 'error'
  readonly changedProviders: readonly string[]
  readonly acceptedModels: number
  readonly rejectedModels: number
  readonly error?: string
}

export interface SettingsAuxiliarySlotsState {
  readonly writable: boolean
  readonly auxiliary: ApsisModelSlotViewLike
  readonly organizer: ApsisModelSlotViewLike
  readonly judge: ApsisModelSlotViewLike
  /** Present when legacy config has distinct non-empty `organizerModel` and `judgeModel` prior to unification. */
  readonly legacySplit?: {
    readonly organizer: ApsisModelRouteConfigLike
    readonly judge: ApsisModelRouteConfigLike
  } | null
}

export interface SettingsModelsState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly error: string | null
  readonly credentialError: string | null
  readonly providers: readonly SettingsProviderRow[]
  readonly catalogGroups: readonly SettingsModelCatalogGroup[]
  /** True once `remote.session.modelCatalog()` has returned a live response (false while session RPC is absent/failed). */
  readonly catalogLoaded?: boolean
  /** Last namespace revision directly returned by this adapter's `remote.settings.mutate(...)` response. */
  readonly lastMutatedRevisions?: Readonly<Record<string, number>>
  /** Monotonic counter incremented when the host connection generation changes (resets client revision caches). */
  readonly connectionGeneration?: number
  readonly defaultModel?: SettingsDefaultModelSelection | null
  readonly defaultModelWritable?: boolean
  readonly defaultModelAvailable?: boolean
  readonly deepSeekAccount?: SettingsDeepSeekAccountState
  readonly catalogRefreshAvailable?: boolean
  readonly auxiliarySlots: SettingsAuxiliarySlotsState
  readonly protocolChoices: readonly string[]
}

export interface SettingsProviderConfigPatch {
  readonly baseURL?: string
  readonly api?: string
  readonly apiKeyEnv?: string
  readonly clearApiKeyEnv?: boolean
  readonly allowUnauthenticated?: boolean
  readonly modelSelectionMode?: SettingsModelSelectionMode
  readonly models?: readonly SettingsProviderModelEntry[]
  /** Unsets the user-level `models` override (e.g. restores official DeepSeek auto-sync defaults). */
  readonly resetModels?: boolean
  readonly headers?: Readonly<Record<string, string>>
  readonly expectedRevision?: number
}

export interface SettingsModelDiscoveryRequest {
  readonly provider: string
  readonly baseURL?: string
  readonly api?: string
  readonly apiKey?: string
  readonly apiKeyEnv?: string
}

export interface SettingsDiscoveredModel {
  readonly id: string
  readonly name?: string
  readonly reasoning?: boolean
  readonly contextWindow?: number
  readonly maxTokens?: number
}

export interface SettingsModelsSectionAdapter {
  readonly state: HostObservable<SettingsModelsState>
  load(): Promise<void>
  saveProviderConfig(providerId: string, patch: SettingsProviderConfigPatch): Promise<void>
  addCustomProvider(
    providerId: string,
    config: SettingsProviderConfigPatch & { readonly displayName?: string },
  ): Promise<void>
  removeProviderConfig(providerId: string): Promise<void>
  setApiKey(ref: string, value: string, providerId?: string): Promise<void>
  unsetApiKey(ref: string): Promise<void>
  discoverModels(
    settingsNs: string,
    request: SettingsModelDiscoveryRequest,
  ): Promise<readonly SettingsDiscoveredModel[]>
  setDefaultModel?(route: ApsisModelRouteConfigLike): Promise<void>
  setAuxiliarySlot(
    slot: 'auxiliary' | 'organizer' | 'judge',
    route: ApsisModelRouteConfigLike,
  ): Promise<void>
  refreshCatalog?(): Promise<SettingsCatalogRefreshResult>
  startDeepSeekSignIn?(): Promise<void>
  cancelDeepSeekSignIn?(): Promise<void>
  signOutDeepSeek?(): Promise<void>
}

// ---------------------------------------------------------------------------
// Section 3: Web Search
// ---------------------------------------------------------------------------

export type FallbackThirdPartyChoice =
  | 'auto'
  | 'deepseek-search-api'
  | 'bocha'
  | 'tavily'
  | 'brave'
  | 'searxng'

export interface SettingsWebFormValues {
  readonly enableWebSearch: boolean
  readonly preferNativeModelSearch: boolean
  readonly allowDeepSeekCrossModelSearch: boolean
  readonly fallbackThirdPartyProvider: FallbackThirdPartyChoice
  readonly requestTimeoutMs: number
  readonly geminiGroundingEnabled: boolean
  readonly geminiModel: string
  readonly geminiBaseURL: string
  readonly geminiApiKeyEnv: string
  readonly openaiWebSearchEnabled: boolean
  readonly openaiModel: string
  readonly openaiBaseURL: string
  readonly openaiApiKeyEnv: string
  readonly openaiSearchContextSize: 'low' | 'medium' | 'high'
  readonly claudeWebSearchEnabled: boolean
  readonly claudeModel: string
  readonly claudeBaseURL: string
  readonly claudeApiKeyEnv: string
  readonly claudeMaxUses: number
  readonly openrouterOnlineEnabled: boolean
  readonly openrouterModel: string
  readonly openrouterBaseURL: string
  readonly openrouterApiKeyEnv: string
  readonly bochaApiKeyEnv: string
  readonly bochaBaseURL: string
  readonly bochaFreshness: 'noLimit' | 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear'
  readonly tavilyApiKeyEnv: string
  readonly tavilyBaseURL: string
  readonly tavilySearchDepth: 'basic' | 'advanced'
  readonly tavilyIncludeAnswer: boolean
  readonly braveApiKeyEnv: string
  readonly braveBaseURL: string
  readonly searxngBaseURL: string
  readonly searxngLanguage: string
  readonly searxngCategories: string
}

export interface SettingsWebState {
  readonly available: boolean
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly error: string | null
  readonly snapshot: ApsisWebProvidersSnapshotLike | null
  readonly formValues: Partial<SettingsWebFormValues>
}

export interface SettingsWebSectionAdapter {
  readonly state: HostObservable<SettingsWebState>
  refresh(): Promise<void>
  updateField<K extends keyof SettingsWebFormValues>(
    field: K,
    value: SettingsWebFormValues[K],
  ): Promise<void>
  setCredential(ref: string, value: string): Promise<void>
  unsetCredential(ref: string): Promise<void>
  probeRoute(llmProvider?: string): Promise<ApsisWebRouteResolutionLike>
  testSearch(options?: {
    readonly providerId?: string
    readonly query?: string
    readonly llmProvider?: string
  }): Promise<ApsisWebSearchTestResultLike>
}

// ---------------------------------------------------------------------------
// Section 3.5 (Step 5C / W-16): Standalone Browser (`@apsis-ai/browser`)
// ---------------------------------------------------------------------------

export type SettingsBrowserStatus = 'idle' | 'starting' | 'running' | 'paused_for_human' | 'error'
export type SettingsBrowserRunMode = 'headless' | 'visible' | 'remote_cdp'

export interface SettingsBrowserFormValues {
  readonly enabled: boolean
  readonly defaultHeadless: boolean
  readonly idleTimeoutMinutes: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly executablePath: string
  readonly customCdpUrl: string
}

export interface SettingsBrowserSnapshotLike {
  readonly status: SettingsBrowserStatus
  readonly mode: SettingsBrowserRunMode
  readonly enabled: boolean
  readonly activeTabId: string | null
  readonly url: string
  readonly title: string
  readonly viewport: { readonly width: number; readonly height: number }
  readonly tabs: readonly {
    readonly id: string
    readonly title: string
    readonly url: string
    readonly active: boolean
  }[]
  readonly pausedForHuman: boolean
  readonly pauseReason: string | null
  readonly idleTimeoutMs: number
  readonly idleExpiresAt: number | null
  readonly customCdpConfigured: boolean
  readonly executableLabel: string | null
  readonly lastFrameSeq: number
  readonly lastActivityAt: number | null
  readonly error: string | null
}

export interface SettingsBrowserCdpTestResult {
  readonly ok: boolean
  readonly browser?: string
  readonly protocolVersion?: string
  readonly targetsCount?: number
  readonly summary?: string
  readonly error?: string
}

export interface SettingsBrowserState {
  readonly available: boolean
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly error: string | null
  readonly snapshot: SettingsBrowserSnapshotLike | null
  readonly formValues: SettingsBrowserFormValues
}

export interface SettingsBrowserSectionAdapter {
  readonly state: HostObservable<SettingsBrowserState>
  refresh(): Promise<void>
  updateField<K extends keyof SettingsBrowserFormValues>(
    field: K,
    value: SettingsBrowserFormValues[K],
  ): Promise<void>
  updateFields?(patch: Partial<SettingsBrowserFormValues>): Promise<void>
  testRemoteCdp(cdpUrl?: string): Promise<SettingsBrowserCdpTestResult>
  closeBrowser(): Promise<void>
}

// ---------------------------------------------------------------------------
// Section 4: Memory, Embedding, Agent Profile & Lounge Defaults
// ---------------------------------------------------------------------------

export type SettingsEmbeddingMode = 'local' | 'openai_compatible' | 'gemini' | 'disabled'

export interface SettingsMemoryEmbeddingConfig {
  readonly mode: SettingsEmbeddingMode
  readonly apiProvider?: '' | 'openai_compatible' | 'gemini'
  readonly localModel: string
  readonly hfEndpoint: string
  readonly apiBaseUrl: string
  readonly apiKey: string
  readonly apiModel: string
}

export interface SettingsSelfCognitionModelConfig {
  readonly mode: 'follow_agent_primary' | 'custom'
  readonly provider: string
  readonly model: string
}

export interface SettingsMemoryFormValues {
  readonly enabled: boolean
  readonly defaultSessionMemoryMode: ApsisSessionMemoryMode
  readonly sharePublicFacts: boolean
  readonly enableAwaySoloSummary: boolean
  readonly autoDreamOnIdle: boolean
  readonly selfCognitionModel: SettingsSelfCognitionModelConfig
  readonly embedding: SettingsMemoryEmbeddingConfig
  readonly journalRolloverHour: number
  readonly recallTimeoutMs: number
  readonly maxRecalledItems: number
  readonly archiveInvalidatedAfterDays: number
}

export interface SettingsAgentDefaultsFormValues {
  readonly autoApplyActiveAgentOnNewSession: boolean
  readonly allowUncExternalPersona: boolean
}

export type SettingsGroupRoutingMode = 'mention_and_judge' | 'mention_only' | 'round_robin'

export interface SettingsGroupChatDefaultsFormValues {
  readonly defaultRoutingMode: SettingsGroupRoutingMode
  readonly humanDisplayName: string
  readonly interruptActiveStreamOnUserMessage: boolean
  readonly enablePerTurnMemoryRecall?: boolean
  readonly sharePublicFactsInGroup?: boolean
}

export interface SettingsMemoryState {
  readonly available: boolean
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly error: string | null
  readonly snapshot: ApsisMemorySnapshotLike | null
  readonly agents?: readonly ApsisAgentProfileSummaryLike[]
  readonly formValues: SettingsMemoryFormValues
  readonly embeddingStatus: ApsisMemoryEmbeddingRuntimeStatusLike | null
  readonly memoryRootDir: string
  readonly externalIndexDir: string
  readonly compactionAvailable: boolean
  readonly compactionWritable: boolean
  readonly autoCompactionThresholdRatio: number
  readonly agentDefaultsAvailable: boolean
  readonly agentDefaultsWritable: boolean
  readonly agentDefaults: SettingsAgentDefaultsFormValues
  readonly groupDefaultsAvailable: boolean
  readonly groupDefaultsWritable: boolean
  readonly groupDefaults: SettingsGroupChatDefaultsFormValues
}

export interface SettingsMemorySectionAdapter {
  readonly state: HostObservable<SettingsMemoryState>
  refresh(): Promise<void>
  updateMemoryField<K extends keyof SettingsMemoryFormValues>(
    field: K,
    value: SettingsMemoryFormValues[K],
  ): Promise<void>
  updateEmbeddingConfig(patch: Partial<SettingsMemoryEmbeddingConfig>): Promise<void>
  updateCompactionThresholdRatio(ratio: number): Promise<void>
  updateAgentDefaultField<K extends keyof SettingsAgentDefaultsFormValues>(
    field: K,
    value: SettingsAgentDefaultsFormValues[K],
  ): Promise<void>
  updateGroupDefaultField<K extends keyof SettingsGroupChatDefaultsFormValues>(
    field: K,
    value: SettingsGroupChatDefaultsFormValues[K],
  ): Promise<void>
  runDreaming?(agentId?: string): Promise<unknown>
  previewHistoricalSessions?(
    options?: string | ApsisPreviewHistoricalSessionsOptionsLike,
  ): Promise<ApsisHistoricalSessionsPreviewLike>
  consolidateHistoricalSessions?(options?: {
    readonly agentId?: string
    readonly sessionIds?: readonly string[]
    readonly maxSessions?: number
  }): Promise<unknown>
  readDiagnosticTraces?(
    options?: ApsisReadDiagnosticTracesOptionsLike,
  ): Promise<readonly ApsisMemoryTraceEntryLike[]>
  exportBundle?(
    options: ApsisExportMemoryBundleInputLike,
  ): Promise<ApsisExportMemoryBundleResultLike>
  importBundle?(
    options: ApsisImportMemoryBundleInputLike,
  ): Promise<ApsisImportMemoryBundleResultLike>
  listTombstones?(options?: ApsisListTombstonesOptionsLike): Promise<ApsisListTombstonesResultLike>
  readFile?(relPath: string, agentId?: string): Promise<ApsisMemoryFileReadResultLike>
  clearLastError?(): Promise<{ readonly cleared: boolean }>
}

// ---------------------------------------------------------------------------
// Section 5: Budget & Background Queue
// ---------------------------------------------------------------------------

export interface SettingsBudgetFormValues {
  readonly dailyBackgroundTokenBudget: number
  readonly dailyForegroundTokenBudget: number
  readonly yieldCooldownMs: number
  readonly maxConcurrentTasks: number
}

export interface SettingsUsageRecordsPage {
  readonly offset: number
  readonly limit: number
  readonly total: number
  readonly records: readonly ApsisUsageRecordLike[]
}

export interface SettingsBudgetState {
  readonly available: boolean
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly error: string | null
  readonly snapshot: ApsisCoreInfraSnapshotLike | null
  readonly formValues: SettingsBudgetFormValues
  readonly recordsPage: SettingsUsageRecordsPage
  readonly recordsLoading: boolean
  readonly recordsError: string | null
}

export interface SettingsBudgetSectionAdapter {
  readonly state: HostObservable<SettingsBudgetState>
  refresh(): Promise<void>
  loadUsageRecords(offset: number, limit?: number): Promise<SettingsUsageRecordsPage>
  updateBudgetField<K extends keyof SettingsBudgetFormValues>(
    field: K,
    value: SettingsBudgetFormValues[K],
  ): Promise<void>
}

// ---------------------------------------------------------------------------
// Section 6: Hotkeys (Desktop Global Summon + In-App Shortcuts)
// ---------------------------------------------------------------------------

export interface ApsisDesktopHotkeyInfo {
  readonly hotkey: string | null
  readonly registered: boolean
  readonly defaultHotkey: string | null
  readonly overriddenByFlag: boolean
  readonly platform: string
}

export interface ApsisDesktopHotkeyMutationResult extends ApsisDesktopHotkeyInfo {
  readonly ok: boolean
  readonly error?: string
}

export interface ApsisDesktopPickDirectoryOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly buttonLabel?: string
}

export interface ApsisDesktopPickDirectoryResult {
  readonly ok: boolean
  readonly canceled: boolean
  readonly path: string | null
  readonly error?: string
}

export interface ApsisDesktopPickFileFilter {
  readonly name: string
  readonly extensions: readonly string[]
}

export interface ApsisDesktopPickFileOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly buttonLabel?: string
  readonly filters?: readonly ApsisDesktopPickFileFilter[]
}

export type ApsisDesktopPickFileResult = ApsisDesktopPickDirectoryResult

export interface ApsisDesktopNavigateSessionPayload {
  readonly id?: string
  readonly sessionId: string
  readonly agentId?: string
}

export interface ApsisDesktopBridgeLike {
  readonly platform: string
  getGlobalHotkey(): Promise<ApsisDesktopHotkeyInfo>
  setGlobalHotkey(next: string | null): Promise<ApsisDesktopHotkeyMutationResult>
  resetGlobalHotkey(): Promise<ApsisDesktopHotkeyMutationResult>
  pickDirectory?(
    options?: ApsisDesktopPickDirectoryOptions,
  ): Promise<ApsisDesktopPickDirectoryResult>
  pickFile?(
    options?: ApsisDesktopPickFileOptions,
  ): Promise<ApsisDesktopPickFileResult>
  onNavigateSession?(
    callback: (payload: ApsisDesktopNavigateSessionPayload) => void,
  ): () => void
  consumePendingNavigation?(): Promise<ApsisDesktopNavigateSessionPayload | null>
  peekPendingNavigation?(): Promise<ApsisDesktopNavigateSessionPayload | null>
  ackPendingNavigation?(id: string): Promise<boolean>
}

export type SettingsShortcutModifier = 'primary' | 'control' | 'alt' | 'shift' | 'meta'

export interface SettingsShortcutBinding {
  readonly code: string
  readonly secondCode?: string
  readonly modifiers: readonly SettingsShortcutModifier[]
}

export interface SettingsShortcutCatalogRow {
  readonly id: string
  readonly label: string
  readonly aliases: readonly string[]
  readonly keys: readonly string[]
  readonly binding: SettingsShortcutBinding | null
  readonly modified: boolean
  readonly conflicts: readonly string[]
  readonly issue: string | null
}

export interface SettingsFixedShortcutRow {
  readonly id: string
  readonly label: string
  readonly keys: readonly string[]
  readonly group: 'application' | 'input' | 'menus' | 'approval'
}

export interface SettingsShortcutEditResult {
  readonly status:
    | 'saved'
    | 'stale'
    | 'unreadable'
    | 'write-failed'
    | 'not-ready'
    | 'conflict'
    | 'unavailable'
  readonly issue?: string
  readonly conflicts?: readonly string[]
}

export interface SettingsHotkeysState {
  readonly runtime: 'desktop' | 'web'
  readonly platform: string
  readonly desktopBridgeAvailable: boolean
  readonly desktopStatus: 'idle' | 'loading' | 'ready' | 'error'
  readonly desktopHotkey: ApsisDesktopHotkeyInfo | null
  readonly desktopError: string | null
  readonly shortcutsAvailable: boolean
  readonly shortcutsStatus: 'loading' | 'ready' | 'unreadable' | 'unavailable'
  readonly catalog: readonly SettingsShortcutCatalogRow[]
  readonly fixedCatalog: readonly SettingsFixedShortcutRow[]
}

export interface SettingsHotkeysSectionAdapter {
  readonly state: HostObservable<SettingsHotkeysState>
  refreshDesktopHotkey(): Promise<void>
  setGlobalHotkey(next: string | null): Promise<ApsisDesktopHotkeyMutationResult>
  resetGlobalHotkey(): Promise<ApsisDesktopHotkeyMutationResult>
  describeBinding(binding: SettingsShortcutBinding | null): {
    readonly keys: readonly string[]
    readonly issue: string | null
    readonly conflicts: readonly string[]
  }
  setShortcutBinding(
    commandId: string,
    binding: SettingsShortcutBinding | null,
  ): Promise<SettingsShortcutEditResult>
  resetShortcutBinding(commandId: string): Promise<SettingsShortcutEditResult>
  resetAllShortcuts(): Promise<SettingsShortcutEditResult>
  setRecording(active: boolean): Promise<void>
}

// ---------------------------------------------------------------------------
// Section 7: Plugins, General Host Prefs & Escape Hatches
// ---------------------------------------------------------------------------

export type SettingsPluginPhase =
  | 'pending'
  | 'loading'
  | 'active'
  | 'failed'
  | 'unloading'
  | null

export interface SettingsPluginRow {
  readonly id: string
  readonly entryId?: string
  readonly patchId?: string
  readonly moduleName: string
  readonly title: string
  readonly description?: string
  readonly enabled: boolean
  readonly phase: SettingsPluginPhase
  readonly readOnlyReason?: string
  readonly diagnostic?: string
  readonly isProtected?: boolean
}

export type SettingsBusyEnterBehavior = 'queue' | 'steer'
export type SettingsLinkOpeningMode = 'sidebar' | 'new-tab'
export type SettingsTranscriptViewMode = 'compact' | 'standard' | 'detailed' | 'verbose'
export type SettingsPerformanceUsageMode = 'compact' | 'detailed'

export interface SettingsGeneralHostPrefs {
  readonly busyEnter?: SettingsBusyEnterBehavior
  readonly busyEnterWritable: boolean
  readonly linkOpening?: SettingsLinkOpeningMode
  readonly transcriptView?: SettingsTranscriptViewMode
  readonly performanceUsage?: SettingsPerformanceUsageMode
  readonly chatPrefsWritable: boolean
  readonly developerTools?: boolean
  readonly developerToolsWritable: boolean
}

export type SettingsLspAutoServerStatus =
  | 'pending'
  | 'disabled'
  | 'not-found'
  | 'timeout'
  | 'active'
  | 'conflict'
  | 'error'

export interface SettingsLspAutoServerRecord {
  readonly id: string
  readonly providerId: string
  readonly status: SettingsLspAutoServerStatus
  readonly command?: string
  readonly executable?: string
  readonly args?: readonly string[]
  readonly extensions: readonly string[]
  readonly reason?: string
}

export interface SettingsLspAutoSnapshot {
  readonly enabled: boolean
  readonly settled: boolean
  readonly probeTimeoutMs: number
  readonly activeCount: number
  readonly servers: readonly SettingsLspAutoServerRecord[]
}

export interface SettingsPluginsState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly managementAvailable: boolean
  readonly error: string | null
  readonly plugins: readonly SettingsPluginRow[]
  readonly togglingIds: readonly string[]
  readonly canOpenPluginManager: boolean
  readonly canOpenSettingsDocument: boolean
  readonly canOpenClassicSettings: boolean
  readonly generalPrefs: SettingsGeneralHostPrefs
  readonly lspAutoStatus: 'idle' | 'loading' | 'ready' | 'error'
  readonly lspAutoAvailable: boolean
  readonly lspAutoSnapshot: SettingsLspAutoSnapshot | null
  readonly lspAutoError: string | null
}

export interface SettingsPluginsSectionAdapter {
  readonly state: HostObservable<SettingsPluginsState>
  load(): Promise<void>
  loadLspAuto(): Promise<void>
  setPluginEnabled(entryId: string, enabled: boolean): Promise<void>
  openPluginManager(): void
  setBusyEnter(value: SettingsBusyEnterBehavior): Promise<void>
  setLinkOpening(value: SettingsLinkOpeningMode): Promise<void>
  setTranscriptView(value: SettingsTranscriptViewMode): Promise<void>
  setPerformanceUsage(value: SettingsPerformanceUsageMode): Promise<void>
  setDeveloperTools(enabled: boolean): Promise<void>
  openSettingsDocument(): Promise<void>
  openClassicSettings(): void
}

// ---------------------------------------------------------------------------
// Section 8 (Step 5B): Triggers & Schedules
// ---------------------------------------------------------------------------

export interface SettingsTriggersState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly available: boolean
  readonly busy: boolean
  readonly error: string | null
  readonly snapshot: ApsisTriggersSnapshotLike | null
  readonly agents: readonly ApsisAgentProfileSummaryLike[]
  readonly defaultAgentId?: string
  readonly activeAgentId?: string
}

export interface SettingsTriggersSectionAdapter {
  readonly state: HostObservable<SettingsTriggersState>
  refresh(): Promise<void>
  setGlobalPaused(paused: boolean): Promise<void>
  setMaxConcurrency(maxConcurrency: number): Promise<void>
  createRule(rule: ApsisTriggerRuleDraftInput): Promise<void>
  updateRule(ruleId: string, patch: ApsisTriggerRulePatchInput): Promise<void>
  toggleRule(ruleId: string, enabled: boolean): Promise<void>
  deleteRule(ruleId: string): Promise<void>
  runNow(ruleId: string): Promise<void>
  revealWebhookToken(ruleId: string): Promise<string>
  rotateWebhookToken(ruleId: string): Promise<string>
}

// ---------------------------------------------------------------------------
// Root unified Settings adapter
// ---------------------------------------------------------------------------

export interface SettingsMemoryPageJumpTarget {
  readonly agentId?: string
  readonly tab?: 'profile' | 'memories' | 'settings' | 'growth' | 'dreaming'
}

export interface SettingsDeepLinkTarget {
  readonly section?: SettingsSectionId
  readonly agentId?: string
}

export interface SettingsDeepLinkEnvelope {
  readonly target: SettingsDeepLinkTarget
  readonly seq: number
}

export interface ApsisSettingsAdapter {
  readonly appearance: SettingsAppearanceSectionAdapter
  readonly models: SettingsModelsSectionAdapter
  readonly web: SettingsWebSectionAdapter
  readonly browser: SettingsBrowserSectionAdapter
  readonly mcp: SettingsMcpSectionAdapter
  readonly memory: SettingsMemorySectionAdapter
  readonly triggers: SettingsTriggersSectionAdapter
  readonly budget: SettingsBudgetSectionAdapter
  readonly hotkeys: SettingsHotkeysSectionAdapter
  readonly plugins: SettingsPluginsSectionAdapter
  /** Optional jump handler to open the full-viewport Memory & Agent Profiles page. */
  readonly openMemoryPage?: (target?: SettingsMemoryPageJumpTarget) => void
  /** Optional jump handler to focus/open a dedicated trigger session directly in Chat. */
  readonly openSession?: (sessionId: string) => void
  dispose(): void
}
