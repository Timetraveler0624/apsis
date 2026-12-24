import {
  readApsisClients,
  type ApsisCoreInfraSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisModelRouteConfigLike,
  type ApsisModelSlotViewLike,
  type ApsisTriggerRuleDraftInput,
  type ApsisTriggerRuleViewLike,
  type ApsisTriggersSnapshotLike,
  type ApsisUsageDailyModelBucketLike,
  type ApsisUsageRecordLike,
  type ApsisWebProvidersSnapshotLike,
  type ApsisWebRouteResolutionLike,
  type ApsisWebSearchTestResultLike,
  type HostObservable,
} from '../chat/apsis-stores.js'
import { createWindowEnvironmentStore } from '../home/rain/environment-store.js'
import type { WindowEnvironmentStore } from '../home/rain/types.js'
import {
  getEffectiveMotionLevel,
  getMotionLevel,
  readSystemPrefersReducedMotion,
  setMotionLevel as setGlobalMotionLevel,
  subscribeMotionLevel,
  type MotionLevel,
} from '../motion/springEngine.js'
import { createAppearanceStore } from './appearance-store.js'
import {
  createLiveMcpSettingsAdapter,
  createMockMcpSettingsAdapter,
  type LiveMcpContextLike,
} from './mcp-adapter.js'
import {
  createWeatherClient,
  findCuratedWeatherCity,
  searchCuratedWeatherCities,
} from './weather-client.js'
import type {
  ApsisAppearanceStore,
  ApsisDesktopBridgeLike,
  ApsisDesktopHotkeyInfo,
  ApsisDesktopHotkeyMutationResult,
  ApsisSettingsAdapter,
  ApsisThemeMirrorLike,
  ApsisWeatherClient,
  MockSettingsScenario,
  RealWeatherServerState,
  SettingsAgentDefaultsFormValues,
  SettingsBrowserCdpTestResult,
  SettingsBrowserFormValues,
  SettingsBrowserSnapshotLike,
  SettingsBrowserState,
  SettingsBudgetFormValues,
  SettingsBudgetState,
  SettingsBusyEnterBehavior,
  SettingsCatalogRefreshResult,
  SettingsDeepSeekAccountPhase,
  SettingsDeepSeekAccountState,
  SettingsDefaultModelSelection,
  SettingsDiscoveredModel,
  SettingsGeneralHostPrefs,
  SettingsGroupChatDefaultsFormValues,
  SettingsHotkeysState,
  SettingsLinkOpeningMode,
  SettingsLocaleState,
  SettingsMemoryEmbeddingConfig,
  SettingsMemoryFormValues,
  SettingsMemoryPageJumpTarget,
  SettingsMemoryState,
  SettingsModelCatalogGroup,
  SettingsModelDiscoveryRequest,
  SettingsModelsState,
  SettingsMotionState,
  SettingsPerformanceUsageMode,
  SettingsPluginPhase,
  SettingsPluginRow,
  SettingsPluginsState,
  SettingsProviderConfigPatch,
  SettingsProviderModelEntry,
  SettingsProviderRow,
  SettingsShortcutBinding,
  SettingsShortcutCatalogRow,
  SettingsShortcutEditResult,
  SettingsTranscriptViewMode,
  SettingsTriggersState,
  SettingsUiModeState,
  SettingsUsageRecordsPage,
  SettingsWebFormValues,
  SettingsWebState,
  WeatherClientState,
  WeatherConfigureInput,
} from './types.js'

// ---------------------------------------------------------------------------
// Constants & lightweight defensive helpers
// ---------------------------------------------------------------------------

export const APSIS_UI_MODE_ENDPOINT = '/api/apsis/ui-mode'
export const APSIS_USAGE_RECORDS_ENDPOINT = '/api/apsis/core-infra/usage-records'
export const APSIS_WEB_ACTIONS_ENDPOINT = '/api/apsis/web/actions'
export const APSIS_BROWSER_SNAPSHOT_ENDPOINT = '/api/apsis/browser/snapshot'
export const APSIS_BROWSER_ACTIONS_ENDPOINT = '/api/apsis/browser/actions'
export const APSIS_BROWSER_SSE_TOPIC = 'browser'
export const APSIS_LLM_PI_CATALOG_REFRESH_ENDPOINT = '/api/apsis/llm-pi/catalog/refresh'

const DEFAULT_DEEPSEEK_ACCOUNT_STATE: SettingsDeepSeekAccountState = Object.freeze({
  available: false,
  signedIn: false,
  phase: 'idle',
  authorizeUrl: null,
  attemptId: null,
  profileName: null,
  profileContact: null,
  error: null,
})

const DEFAULT_BROWSER_FORM: SettingsBrowserFormValues = Object.freeze({
  enabled: true,
  defaultHeadless: true,
  idleTimeoutMinutes: 15,
  viewportWidth: 1280,
  viewportHeight: 800,
  executablePath: '',
  customCdpUrl: '',
})

const DEFAULT_PROTOCOL_CHOICES: readonly string[] = Object.freeze([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
])

const PROTECTED_UI_SHELL_PLUGIN_IDS = new Set(['apsis-ui-shell', 'ui-layout'])

const DEFAULT_MEMORY_EMBEDDING: SettingsMemoryEmbeddingConfig = Object.freeze({
  mode: 'local',
  localModel: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
  hfEndpoint: 'https://huggingface.co',
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  apiModel: 'text-embedding-3-small',
})

const DEFAULT_MEMORY_FORM: SettingsMemoryFormValues = Object.freeze({
  enabled: true,
  defaultSessionMemoryMode: 'write',
  sharePublicFacts: true,
  enableAwaySoloSummary: true,
  autoDreamOnIdle: true,
  selfCognitionModel: Object.freeze({
    mode: 'follow_agent_primary',
    provider: '',
    model: '',
  }),
  embedding: DEFAULT_MEMORY_EMBEDDING,
  journalRolloverHour: 4,
  recallTimeoutMs: 800,
  maxRecalledItems: 3,
  archiveInvalidatedAfterDays: 30,
})

const DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO = 0.3
const MIN_AUTO_COMPACTION_THRESHOLD_RATIO = 0.15
const MAX_AUTO_COMPACTION_THRESHOLD_RATIO = 0.85

function clampCompactionThresholdRatio(
  value: unknown,
  fallback = DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  const clamped = Math.min(
    MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
    Math.max(MIN_AUTO_COMPACTION_THRESHOLD_RATIO, num),
  )
  return Math.round(clamped * 10_000) / 10_000
}

const DEFAULT_AGENT_DEFAULTS: SettingsAgentDefaultsFormValues = Object.freeze({
  autoApplyActiveAgentOnNewSession: true,
  allowUncExternalPersona: false,
})

const DEFAULT_GROUP_DEFAULTS: SettingsGroupChatDefaultsFormValues = Object.freeze({
  defaultRoutingMode: 'mention_and_judge',
  humanDisplayName: 'User',
  interruptActiveStreamOnUserMessage: true,
  enablePerTurnMemoryRecall: true,
  sharePublicFactsInGroup: true,
})

const DEFAULT_BUDGET_FORM: SettingsBudgetFormValues = Object.freeze({
  dailyBackgroundTokenBudget: 0,
  dailyForegroundTokenBudget: 0,
  yieldCooldownMs: 1500,
  maxConcurrentTasks: 1,
})

const EMPTY_USAGE_PAGE: SettingsUsageRecordsPage = Object.freeze({
  offset: 0,
  limit: 20,
  total: 0,
  records: Object.freeze([]),
})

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError')
}

export function deriveProviderKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
}

function getPath(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (!isRecord(current)) return undefined
    current = current[segment]
  }
  return current
}

function hasPath(root: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return root !== undefined
  let current: unknown = root
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i]!
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) return false
    current = current[segment]
  }
  const leaf = path[path.length - 1]!
  return isRecord(current) && Object.prototype.hasOwnProperty.call(current, leaf)
}

function moduleShortName(moduleName: string): string {
  const unscoped = moduleName.startsWith('@')
    ? moduleName.slice(moduleName.indexOf('/') + 1)
    : moduleName
  return unscoped
    .replace(/^cordis:/u, '')
    .replace(/^cordis-plugin-/u, '')
    .replace(/^dsh-(?:host-|client-)?/u, '')
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function validateCustomCdpUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Remote CDP URL must be a valid http://, https://, ws://, or wss:// URL')
  }
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'ws:' &&
    parsed.protocol !== 'wss:'
  ) {
    throw new Error('Remote CDP URL must start with http://, https://, ws://, or wss://')
  }
  return trimmed
}

function mergeBrowserForm(
  raw: Record<string, unknown> | undefined,
  snapshotFallback?: SettingsBrowserSnapshotLike | null,
): SettingsBrowserFormValues {
  const fallbackIdleMinutes =
    snapshotFallback && Number.isFinite(snapshotFallback.idleTimeoutMs)
      ? clampNumber(
          Math.round(snapshotFallback.idleTimeoutMs / 60_000),
          1,
          240,
          DEFAULT_BROWSER_FORM.idleTimeoutMinutes,
        )
      : DEFAULT_BROWSER_FORM.idleTimeoutMinutes
  return {
    enabled:
      typeof raw?.enabled === 'boolean'
        ? raw.enabled
        : snapshotFallback
          ? snapshotFallback.enabled
          : DEFAULT_BROWSER_FORM.enabled,
    defaultHeadless:
      typeof raw?.defaultHeadless === 'boolean'
        ? raw.defaultHeadless
        : snapshotFallback
          ? snapshotFallback.mode !== 'visible'
          : DEFAULT_BROWSER_FORM.defaultHeadless,
    idleTimeoutMinutes: clampNumber(raw?.idleTimeoutMinutes, 1, 240, fallbackIdleMinutes),
    viewportWidth: clampNumber(
      raw?.viewportWidth,
      360,
      3840,
      snapshotFallback?.viewport.width ?? DEFAULT_BROWSER_FORM.viewportWidth,
    ),
    viewportHeight: clampNumber(
      raw?.viewportHeight,
      320,
      2160,
      snapshotFallback?.viewport.height ?? DEFAULT_BROWSER_FORM.viewportHeight,
    ),
    executablePath:
      typeof raw?.executablePath === 'string'
        ? raw.executablePath.trim()
        : DEFAULT_BROWSER_FORM.executablePath,
    customCdpUrl:
      typeof raw?.customCdpUrl === 'string'
        ? raw.customCdpUrl.trim()
        : DEFAULT_BROWSER_FORM.customCdpUrl,
  }
}

function normalizeBrowserSnapshot(raw: unknown): SettingsBrowserSnapshotLike | null {
  if (!isRecord(raw)) return null
  const status =
    raw.status === 'idle' ||
    raw.status === 'starting' ||
    raw.status === 'running' ||
    raw.status === 'paused_for_human' ||
    raw.status === 'error'
      ? raw.status
      : null
  if (!status) return null
  const mode =
    raw.mode === 'headless' || raw.mode === 'visible' || raw.mode === 'remote_cdp'
      ? raw.mode
      : 'headless'
  const vp = isRecord(raw.viewport) ? raw.viewport : {}
  const tabs = Array.isArray(raw.tabs)
    ? raw.tabs
        .filter(isRecord)
        .filter(item => typeof item.id === 'string')
        .map(item => ({
          id: item.id as string,
          title: typeof item.title === 'string' ? item.title : '',
          url: typeof item.url === 'string' ? item.url : '',
          active: Boolean(item.active),
        }))
    : []
  return {
    status,
    mode,
    enabled: raw.enabled !== false,
    activeTabId: typeof raw.activeTabId === 'string' ? raw.activeTabId : null,
    url: typeof raw.url === 'string' ? raw.url : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    viewport: {
      width: clampNumber(vp.width, 360, 3840, DEFAULT_BROWSER_FORM.viewportWidth),
      height: clampNumber(vp.height, 320, 2160, DEFAULT_BROWSER_FORM.viewportHeight),
    },
    tabs,
    pausedForHuman: Boolean(raw.pausedForHuman),
    pauseReason: typeof raw.pauseReason === 'string' ? raw.pauseReason : null,
    idleTimeoutMs:
      typeof raw.idleTimeoutMs === 'number' && Number.isFinite(raw.idleTimeoutMs)
        ? raw.idleTimeoutMs
        : DEFAULT_BROWSER_FORM.idleTimeoutMinutes * 60_000,
    idleExpiresAt:
      typeof raw.idleExpiresAt === 'number' && Number.isFinite(raw.idleExpiresAt)
        ? raw.idleExpiresAt
        : null,
    customCdpConfigured: Boolean(raw.customCdpConfigured),
    executableLabel: typeof raw.executableLabel === 'string' ? raw.executableLabel : null,
    lastFrameSeq:
      typeof raw.lastFrameSeq === 'number' && Number.isFinite(raw.lastFrameSeq)
        ? raw.lastFrameSeq
        : 0,
    lastActivityAt:
      typeof raw.lastActivityAt === 'number' && Number.isFinite(raw.lastActivityAt)
        ? raw.lastActivityAt
        : null,
    error: typeof raw.error === 'string' ? raw.error : null,
  }
}

function normalizeBrowserFieldValue<K extends keyof SettingsBrowserFormValues>(
  field: K,
  value: SettingsBrowserFormValues[K],
): SettingsBrowserFormValues[K] {
  switch (field) {
    case 'enabled':
    case 'defaultHeadless':
      return Boolean(value) as SettingsBrowserFormValues[K]
    case 'idleTimeoutMinutes':
      return clampNumber(value, 1, 240, DEFAULT_BROWSER_FORM.idleTimeoutMinutes) as SettingsBrowserFormValues[K]
    case 'viewportWidth':
      return clampNumber(value, 360, 3840, DEFAULT_BROWSER_FORM.viewportWidth) as SettingsBrowserFormValues[K]
    case 'viewportHeight':
      return clampNumber(value, 320, 2160, DEFAULT_BROWSER_FORM.viewportHeight) as SettingsBrowserFormValues[K]
    case 'executablePath':
      return (typeof value === 'string' ? value.trim() : '') as SettingsBrowserFormValues[K]
    case 'customCdpUrl':
      return validateCustomCdpUrl(typeof value === 'string' ? value : '') as SettingsBrowserFormValues[K]
  }
}

function mergeMemoryForm(
  raw: Record<string, unknown> | undefined,
  snapshot: ApsisMemorySnapshotLike | null,
): SettingsMemoryFormValues {
  const rawSelf = isRecord(raw?.selfCognitionModel) ? raw.selfCognitionModel : {}
  const rawEmb = isRecord(raw?.embedding) ? raw.embedding : {}
  const defaultSessionMode =
    raw?.defaultSessionMemoryMode === 'readonly' ||
    raw?.defaultSessionMemoryMode === 'incognito' ||
    raw?.defaultSessionMemoryMode === 'write'
      ? raw.defaultSessionMemoryMode
      : DEFAULT_MEMORY_FORM.defaultSessionMemoryMode
  const embMode =
    rawEmb.mode === 'local' ||
    rawEmb.mode === 'openai_compatible' ||
    rawEmb.mode === 'gemini' ||
    rawEmb.mode === 'disabled'
      ? rawEmb.mode
      : DEFAULT_MEMORY_EMBEDDING.mode

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_MEMORY_FORM.enabled,
    defaultSessionMemoryMode: defaultSessionMode,
    sharePublicFacts:
      typeof raw?.sharePublicFacts === 'boolean'
        ? raw.sharePublicFacts
        : (snapshot?.sharePublicFacts ?? DEFAULT_MEMORY_FORM.sharePublicFacts),
    enableAwaySoloSummary:
      typeof raw?.enableAwaySoloSummary === 'boolean'
        ? raw.enableAwaySoloSummary
        : DEFAULT_MEMORY_FORM.enableAwaySoloSummary,
    autoDreamOnIdle:
      typeof raw?.autoDreamOnIdle === 'boolean'
        ? raw.autoDreamOnIdle
        : DEFAULT_MEMORY_FORM.autoDreamOnIdle,
    selfCognitionModel: {
      mode: rawSelf.mode === 'custom' ? 'custom' : 'follow_agent_primary',
      provider: typeof rawSelf.provider === 'string' ? rawSelf.provider : '',
      model: typeof rawSelf.model === 'string' ? rawSelf.model : '',
    },
    embedding: {
      mode: embMode,
      apiProvider:
        rawEmb.apiProvider === 'openai_compatible' || rawEmb.apiProvider === 'gemini'
          ? rawEmb.apiProvider
          : '',
      localModel:
        typeof rawEmb.localModel === 'string'
          ? rawEmb.localModel
          : DEFAULT_MEMORY_EMBEDDING.localModel,
      hfEndpoint:
        typeof rawEmb.hfEndpoint === 'string'
          ? rawEmb.hfEndpoint
          : DEFAULT_MEMORY_EMBEDDING.hfEndpoint,
      apiBaseUrl:
        typeof rawEmb.apiBaseUrl === 'string'
          ? rawEmb.apiBaseUrl
          : DEFAULT_MEMORY_EMBEDDING.apiBaseUrl,
      apiKey: typeof rawEmb.apiKey === 'string' ? rawEmb.apiKey : '',
      apiModel:
        typeof rawEmb.apiModel === 'string' ? rawEmb.apiModel : DEFAULT_MEMORY_EMBEDDING.apiModel,
    },
    journalRolloverHour:
      typeof raw?.journalRolloverHour === 'number' && Number.isFinite(raw.journalRolloverHour)
        ? raw.journalRolloverHour
        : (snapshot?.journalRolloverHour ?? DEFAULT_MEMORY_FORM.journalRolloverHour),
    recallTimeoutMs:
      typeof raw?.recallTimeoutMs === 'number' && Number.isFinite(raw.recallTimeoutMs)
        ? raw.recallTimeoutMs
        : DEFAULT_MEMORY_FORM.recallTimeoutMs,
    maxRecalledItems:
      typeof raw?.maxRecalledItems === 'number' && Number.isFinite(raw.maxRecalledItems)
        ? raw.maxRecalledItems
        : DEFAULT_MEMORY_FORM.maxRecalledItems,
    archiveInvalidatedAfterDays:
      typeof raw?.archiveInvalidatedAfterDays === 'number' &&
      Number.isFinite(raw.archiveInvalidatedAfterDays)
        ? raw.archiveInvalidatedAfterDays
        : DEFAULT_MEMORY_FORM.archiveInvalidatedAfterDays,
  }
}

function mergeAgentDefaults(
  raw: Record<string, unknown> | undefined,
): SettingsAgentDefaultsFormValues {
  return {
    autoApplyActiveAgentOnNewSession:
      typeof raw?.autoApplyActiveAgentOnNewSession === 'boolean'
        ? raw.autoApplyActiveAgentOnNewSession
        : DEFAULT_AGENT_DEFAULTS.autoApplyActiveAgentOnNewSession,
    allowUncExternalPersona:
      typeof raw?.allowUncExternalPersona === 'boolean'
        ? raw.allowUncExternalPersona
        : DEFAULT_AGENT_DEFAULTS.allowUncExternalPersona,
  }
}

function mergeGroupDefaults(
  raw: Record<string, unknown> | undefined,
): SettingsGroupChatDefaultsFormValues {
  const routingMode =
    raw?.defaultRoutingMode === 'mention_only' ||
    raw?.defaultRoutingMode === 'round_robin' ||
    raw?.defaultRoutingMode === 'mention_and_judge'
      ? raw.defaultRoutingMode
      : DEFAULT_GROUP_DEFAULTS.defaultRoutingMode
  return {
    defaultRoutingMode: routingMode,
    humanDisplayName:
      typeof raw?.humanDisplayName === 'string'
        ? raw.humanDisplayName
        : DEFAULT_GROUP_DEFAULTS.humanDisplayName,
    interruptActiveStreamOnUserMessage:
      typeof raw?.interruptActiveStreamOnUserMessage === 'boolean'
        ? raw.interruptActiveStreamOnUserMessage
        : DEFAULT_GROUP_DEFAULTS.interruptActiveStreamOnUserMessage,
    enablePerTurnMemoryRecall:
      typeof raw?.enablePerTurnMemoryRecall === 'boolean'
        ? raw.enablePerTurnMemoryRecall
        : DEFAULT_GROUP_DEFAULTS.enablePerTurnMemoryRecall,
    sharePublicFactsInGroup:
      typeof raw?.sharePublicFactsInGroup === 'boolean'
        ? raw.sharePublicFactsInGroup
        : DEFAULT_GROUP_DEFAULTS.sharePublicFactsInGroup,
  }
}

function mergeBudgetForm(
  raw: Record<string, unknown> | undefined,
  snapshot: ApsisCoreInfraSnapshotLike | null,
): SettingsBudgetFormValues {
  return {
    dailyBackgroundTokenBudget:
      typeof raw?.dailyBackgroundTokenBudget === 'number' &&
      Number.isFinite(raw.dailyBackgroundTokenBudget)
        ? raw.dailyBackgroundTokenBudget
        : (snapshot?.usage?.dailyTokenBudget ?? DEFAULT_BUDGET_FORM.dailyBackgroundTokenBudget),
    dailyForegroundTokenBudget:
      typeof raw?.dailyForegroundTokenBudget === 'number' &&
      Number.isFinite(raw.dailyForegroundTokenBudget)
        ? raw.dailyForegroundTokenBudget
        : (snapshot?.usage?.dailyForegroundTokenBudget ??
          DEFAULT_BUDGET_FORM.dailyForegroundTokenBudget),
    yieldCooldownMs:
      typeof raw?.yieldCooldownMs === 'number' && Number.isFinite(raw.yieldCooldownMs)
        ? raw.yieldCooldownMs
        : (snapshot?.scheduler?.yieldCooldownMs ?? DEFAULT_BUDGET_FORM.yieldCooldownMs),
    maxConcurrentTasks:
      typeof raw?.maxConcurrentTasks === 'number' && Number.isFinite(raw.maxConcurrentTasks)
        ? raw.maxConcurrentTasks
        : (snapshot?.scheduler?.maxConcurrent ?? DEFAULT_BUDGET_FORM.maxConcurrentTasks),
  }
}

function extractEmbeddingStatus(snapshot: ApsisMemorySnapshotLike | null) {
  if (!snapshot?.agents) return null
  const views = Object.values(snapshot.agents).filter(view => Boolean(view?.embeddingStatus))
  if (views.length === 0) return null
  if (views.length === 1) return views[0]!.embeddingStatus!

  const preferredId = snapshot.defaultAgentId
  const preferred =
    preferredId && Object.prototype.hasOwnProperty.call(snapshot.agents, preferredId)
      ? snapshot.agents[preferredId]?.embeddingStatus
      : undefined
  const base = preferred ?? views[0]!.embeddingStatus!

  // P2-05: During multi-partner model transitions, workers may report mixed (mode, modelKey) pairs.
  // Withhold aggregated global coverage and ready badge until all hydrated partners converge.
  const baseMode = base.mode
  const baseModelKey = base.modelKey?.trim() ?? ''
  const hasMixedModels = views.some(v => {
    const emb = v.embeddingStatus!
    return emb.mode !== baseMode || (emb.modelKey?.trim() ?? '') !== baseModelKey
  })
  if (hasMixedModels) {
    return {
      ...base,
      state: base.state === 'disabled' ? ('disabled' as const) : ('idle' as const),
      activeCount: 0,
      vectorizedCount: 0,
      coverageRatio: 0,
      mixedModelKeys: true,
    }
  }

  const stateRank = (state: string): number => {
    switch (state) {
      case 'downloading':
        return 5
      case 'failed':
        return 4
      case 'ready':
        return 3
      case 'idle':
        return 2
      default:
        return 1
    }
  }

  let chosenStatus = base
  let sharedActive = 0
  let privateActiveSum = 0
  let sharedVectorized = 0
  let privateVectorizedSum = 0

  for (const view of views) {
    const emb = view.embeddingStatus!
    if (stateRank(emb.state) > stateRank(chosenStatus.state)) {
      chosenStatus = emb
    }
    const agentShared = Math.max(0, view.indexStats?.sharedFactCount ?? 0)
    sharedActive = Math.max(sharedActive, agentShared)
    const agentPrivateActive = Math.max(0, emb.activeCount - agentShared)
    privateActiveSum += agentPrivateActive

    const hasExactScopeVec =
      typeof emb.sharedVectorizedCount === 'number' &&
      typeof emb.privateVectorizedCount === 'number'
    const agentSharedVec = hasExactScopeVec
      ? Math.min(agentShared, Math.max(0, emb.sharedVectorizedCount!))
      : Math.min(agentShared, Math.max(0, emb.vectorizedCount))
    sharedVectorized = Math.max(sharedVectorized, agentSharedVec)
    const agentPrivateVec = hasExactScopeVec
      ? Math.min(agentPrivateActive, Math.max(0, emb.privateVectorizedCount!))
      : Math.min(agentPrivateActive, Math.max(0, emb.vectorizedCount - agentSharedVec))
    privateVectorizedSum += agentPrivateVec
  }

  const totalActive = privateActiveSum + sharedActive
  const totalVectorized = Math.min(totalActive, privateVectorizedSum + sharedVectorized)
  const coverageRatio = totalActive > 0 ? totalVectorized / totalActive : 0

  return {
    ...chosenStatus,
    activeCount: totalActive,
    vectorizedCount: totalVectorized,
    coverageRatio,
  }
}

// ---------------------------------------------------------------------------
// Defensive structural types for DSH Host / Client Context
// ---------------------------------------------------------------------------

type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }

interface ConfigFormSnapshotLike<T = Record<string, unknown>> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly base?: unknown
  readonly user?: unknown
  readonly revision?: number
  readonly writable: boolean
}

interface ConfigFormLike<T = Record<string, unknown>> {
  getSnapshot(): ConfigFormSnapshotLike<T>
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
  unset?(field: string): Promise<boolean>
  mutate?(
    ops: readonly { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[],
    expectedRevision?: number,
  ): Promise<boolean>
}

interface ConfigFormsLike {
  get<T = Record<string, unknown>>(entryId: string): ConfigFormLike<T>
  describe?(): {
    getSnapshot(): {
      readonly view?: {
        readonly writable: boolean
        readonly hasDocument?: boolean
        readonly namespaces: readonly SettingsNamespaceViewLike[]
      }
      readonly error: string | null
    }
    ensure(): Promise<void>
    subscribe(listener: () => void): () => void
  }
  readonly developerTools?: {
    readonly enabled: HostObservable<boolean>
    setEnabled(enabled: boolean): Promise<void>
  }
}

interface SettingsNamespaceViewLike {
  readonly ns: string
  readonly value: unknown
  readonly base?: unknown
  readonly user?: unknown
  readonly revision?: number
  readonly schema?: unknown
}

interface RemoteLike {
  $on?(event: string, listener: (...args: unknown[]) => void): () => void
  readonly $host?: { readonly isLoopback?: boolean }
  readonly llm?: {
    listProviders(): Promise<RemoteResultLike<readonly { readonly id: string; readonly name: string }[]>>
    listConfigurableProviders(): Promise<
      RemoteResultLike<
        readonly {
          readonly provider: string
          readonly displayName: string
          readonly settingsNs: string
          readonly settingsPath: readonly string[]
          readonly declared?: boolean
          readonly defaultBaseURL?: string
          readonly nativeAuth?: { readonly env?: readonly string[] }
          readonly error?: string
        }[]
      >
    >
    discoverModels(
      settingsNs: string,
      request: SettingsModelDiscoveryRequest,
    ): Promise<RemoteResultLike<readonly SettingsDiscoveredModel[]>>
  }
  readonly session?: {
    modelCatalog(): Promise<
      RemoteResultLike<{
        readonly default?: SettingsDefaultModelSelection
        readonly groups: readonly SettingsModelCatalogGroup[]
      }>
    >
    initializeDefaultModel?(): Promise<RemoteResultLike<unknown>>
  }
  readonly account?: {
    startSignIn?(
      client: {
        readonly version: string
        readonly locale: string
        readonly timezoneOffsetSeconds: number
      },
      origin: string,
      mode: 'desktop' | 'web',
    ): Promise<RemoteResultLike<AccountViewLike>>
    cancelSignIn?(id: string): Promise<RemoteResultLike<unknown>>
    signOut?(client: {
      readonly version: string
      readonly locale: string
      readonly timezoneOffsetSeconds: number
    }): Promise<RemoteResultLike<unknown>>
  }
  readonly credentials?: {
    describe(
      refs: readonly string[],
    ): Promise<
      RemoteResultLike<
        Readonly<
          Record<
            string,
            {
              readonly configured: boolean
              readonly source?: string
              readonly writable: boolean
              readonly masked?: string
            }
          >
        >
      >
    >
    set(ref: string, value: string): Promise<RemoteResultLike<unknown>>
    unset(ref: string): Promise<RemoteResultLike<unknown>>
  }
  readonly settings?: {
    describe(): Promise<
      RemoteResultLike<{
        readonly writable: boolean
        readonly hasDocument?: boolean
        readonly namespaces: readonly SettingsNamespaceViewLike[]
      }>
    >
    mutate(
      ns: string,
      ops: readonly { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[],
      expectedRevision?: number,
    ): Promise<RemoteResultLike<SettingsNamespaceViewLike>>
    openSettingsDocument?(): Promise<RemoteResultLike<unknown>>
  }
  readonly pluginInventory?: {
    list(): Promise<
      RemoteResultLike<{
        readonly managementAvailable?: boolean
        readonly entries: readonly {
          readonly entryId?: string | null
          readonly moduleName: string
          readonly enabled?: boolean
          readonly fiberPhase?: SettingsPluginPhase
          readonly diagnostic?: string
          readonly meta?: { readonly title?: unknown; readonly description?: unknown }
        }[]
      }>
    >
  }
  readonly pluginManager?: {
    listPlugins(): Promise<
      RemoteResultLike<
        readonly {
          readonly entryId?: string | null
          readonly patchId?: string
          readonly moduleName: string
          readonly enabled?: boolean
          readonly fiberPhase?: SettingsPluginPhase
          readonly readOnlyReason?: string
          readonly diagnostic?: string
          readonly meta?: { readonly title?: unknown; readonly description?: unknown }
        }[]
      >
    >
    setPluginEnabled(entryId: string, enabled: boolean): Promise<RemoteResultLike<unknown>>
  }
}

interface AccountAttemptLike {
  readonly id?: string
  readonly phase?: string
  readonly authorizeUrl?: string
  readonly errorCode?: string
}

interface AccountViewLike {
  readonly status?: string
  readonly attempt?: AccountAttemptLike | null
}

interface AccountDetailsLike {
  readonly profile?: {
    readonly status?: string
    readonly value?: {
      readonly name?: string | null
      readonly contact?: string | null
    }
  }
}

interface AccountSnapshotLike {
  readonly view?: AccountViewLike
  readonly details?: AccountDetailsLike
  readonly failed?: boolean
  readonly loginFailed?: boolean
}

interface AccountUiServiceLike {
  getSnapshot?(): AccountSnapshotLike | undefined
  clientMetadata?(locale: string): {
    readonly version: string
    readonly locale: string
    readonly timezoneOffsetSeconds: number
  }
}

interface LocaleServiceLike {
  getLocale?(): {
    readonly active: string
    readonly locales: readonly { readonly id: string; readonly label: string }[]
  }
  getSnapshot?(): {
    readonly active: string
    readonly locales: readonly { readonly id: string; readonly label: string }[]
  }
  setLocale?(id: string): void
  subscribe?(listener: () => void): () => void
  resolveText?(text: unknown): string
}

interface ShortcutsServiceLike {
  readonly runtime?: 'desktop' | 'web'
  readonly platform?: string
  readonly catalog?: HostObservable<readonly SettingsShortcutCatalogRow[]>
  readonly fixedCatalog?: HostObservable<
    readonly {
      readonly id: string
      readonly label: string
      readonly keys: readonly string[]
      readonly group: 'application' | 'input' | 'menus' | 'approval'
    }[]
  >
  readonly config?: HostObservable<{
    readonly revision: string
    readonly status: 'loading' | 'ready' | 'unreadable'
  }>
  describeBinding?(binding: SettingsShortcutBinding | null): {
    readonly keys: readonly string[]
    readonly issue: string | null
    readonly conflicts: readonly string[]
  }
  edit?(
    edit:
      | { readonly type: 'set'; readonly id: string; readonly binding: SettingsShortcutBinding | null }
      | { readonly type: 'reset'; readonly id: string }
      | { readonly type: 'reset-all' },
    revision: string,
  ): Promise<SettingsShortcutEditResult>
  recording?(active: boolean): Promise<void>
}

export interface LiveSettingsContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  readonly locale?: LocaleServiceLike
  readonly theme?: ApsisThemeMirrorLike
  readonly shortcuts?: ShortcutsServiceLike
  readonly configForms?: ConfigFormsLike
  readonly remote?: RemoteLike
}

export interface LiveSettingsAdapterOptions {
  readonly ctx: LiveSettingsContextLike
  readonly appearanceStore?: ApsisAppearanceStore
  readonly windowEnvironmentStore?: WindowEnvironmentStore
  readonly weatherClient?: ApsisWeatherClient
  readonly fetchImpl?: typeof fetch
  readonly desktopBridge?: ApsisDesktopBridgeLike | null
  readonly openClassicSettings?: () => void
  readonly canOpenClassicSettings?: () => boolean
  readonly openWorkshopPanel?: (panelId: string) => boolean
  readonly canOpenWorkshopPanel?: (panelId: string) => boolean
  readonly subscribeSlot?: (slotName: string, listener: () => void) => () => void
  readonly openMemoryPage?: (target?: SettingsMemoryPageJumpTarget) => void
  readonly openSession?: (sessionId: string) => void
}

function softService<T>(
  ctx: LiveSettingsContextLike,
  name: string,
  directKey?: keyof LiveSettingsContextLike,
): T | undefined {
  try {
    const val = ctx.get?.(name)
    if (val !== undefined && val !== null) return val as T
  } catch {
    // Ignore missing optional services.
  }
  if (directKey) {
    try {
      const val = ctx[directKey]
      if (val !== undefined && val !== null) return val as T
    } catch {
      // Cordis 4 throws when accessing uninjected properties on ctx directly.
    }
  }
  return undefined
}

function createSafeRemoteFacade(
  ctx: LiveSettingsContextLike,
  initialRawRemote: RemoteLike | undefined,
): RemoteLike | undefined {
  if (!initialRawRemote && typeof ctx.get !== 'function') return undefined

  const resolveRawRemote = (): RemoteLike | undefined => {
    if (initialRawRemote) return initialRawRemote
    return softService<RemoteLike>(ctx, 'remote', 'remote')
  }

  const readSub = <K extends keyof RemoteLike>(key: K): RemoteLike[K] => {
    try {
      const viaCtx = ctx.get?.(`remote.${String(key)}`)
      if (viaCtx !== undefined && viaCtx !== null) return viaCtx as RemoteLike[K]
    } catch {
      // Ignore missing Cordis remote subservice.
    }
    const currentRaw = resolveRawRemote()
    if (currentRaw) {
      try {
        return currentRaw[key]
      } catch {
        // Cordis 4 throws on uninjected remote.<subservice> proxy access.
      }
    }
    return undefined
  }

  return {
    get $on() {
      const currentRaw = resolveRawRemote()
      const fn = readSub('$on')
      return typeof fn === 'function' ? fn.bind(currentRaw) : undefined
    },
    get $host() {
      return readSub('$host')
    },
    get llm() {
      return readSub('llm')
    },
    get session() {
      return readSub('session')
    },
    get account() {
      return readSub('account')
    },
    get credentials() {
      return readSub('credentials')
    },
    get settings() {
      return readSub('settings')
    },
    get pluginInventory() {
      return readSub('pluginInventory')
    },
    get pluginManager() {
      return readSub('pluginManager')
    },
  }
}

function resolveWindowDesktopBridge(): ApsisDesktopBridgeLike | null {
  try {
    if (typeof window === 'undefined') return null
    const candidate = (window as unknown as { apsisDesktop?: unknown }).apsisDesktop
    if (
      isRecord(candidate) &&
      typeof candidate.getGlobalHotkey === 'function' &&
      typeof candidate.setGlobalHotkey === 'function' &&
      typeof candidate.resetGlobalHotkey === 'function'
    ) {
      return candidate as unknown as ApsisDesktopBridgeLike
    }
  } catch {
    // Ignore restricted window access.
  }
  return null
}

function resolveLocalizedMetaText(
  value: unknown,
  localeService: LocaleServiceLike | undefined,
): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    if (typeof localeService?.resolveText === 'function') {
      try {
        return localeService.resolveText(value)
      } catch {
        // Fall through to object lookup.
      }
    }
    const rec = value as Record<string, unknown>
    const active = localeService?.getLocale?.()?.active ?? 'zh'
    if (typeof rec[active] === 'string') return rec[active] as string
    if (typeof rec.en === 'string') return rec.en
    if (typeof rec.zh === 'string') return rec.zh
  }
  return undefined
}

function parseProviderModels(raw: unknown): readonly SettingsProviderModelEntry[] {
  if (!Array.isArray(raw)) return []
  const out: SettingsProviderModelEntry[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue
    out.push({
      id: item.id.trim(),
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(typeof item.reasoning === 'boolean' ? { reasoning: item.reasoning } : {}),
      ...(Array.isArray(item.input)
        ? { input: item.input.filter((v): v is string => typeof v === 'string') }
        : {}),
      ...(typeof item.contextWindow === 'number' ? { contextWindow: item.contextWindow } : {}),
      ...(typeof item.maxTokens === 'number' ? { maxTokens: item.maxTokens } : {}),
      raw: { ...item },
    })
  }
  return out
}

function serializeProviderModel(entry: SettingsProviderModelEntry): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(entry.raw) ? { ...entry.raw } : {}
  base.id = entry.id.trim()
  if (entry.name !== undefined) base.name = entry.name
  if (entry.reasoning !== undefined) base.reasoning = entry.reasoning
  if (entry.input !== undefined) base.input = [...entry.input]
  if (entry.contextWindow !== undefined) base.contextWindow = entry.contextWindow
  if (entry.maxTokens !== undefined) base.maxTokens = entry.maxTokens
  return base
}

// ---------------------------------------------------------------------------
// 1. Live Settings Adapter (resilient soft-access to all DSH & Apsis services)
// ---------------------------------------------------------------------------

export function createLiveSettingsAdapter(
  options: LiveSettingsAdapterOptions,
): ApsisSettingsAdapter {
  const { ctx } = options
  const cleanups: (() => void)[] = []
  const adapterAbort = new AbortController()
  let disposed = false

  const resolveFetch = (): typeof fetch | undefined =>
    options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)

  const trackedFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (disposed) {
      const abortErr = new Error('Settings adapter is disposed')
      abortErr.name = 'AbortError'
      throw abortErr
    }
    const fetchFn = resolveFetch()
    if (!fetchFn) {
      throw new Error('Fetch API is unavailable')
    }
    // Keep the adapter-lifetime AbortSignal attached through both headers AND body (`res.json()`) reads.
    return await fetchFn(url, {
      credentials: 'same-origin',
      ...init,
      signal: adapterAbort.signal,
    })
  }

  const localeService = softService<LocaleServiceLike>(ctx, 'locale', 'locale')
  const themeService = softService<ApsisThemeMirrorLike>(ctx, 'theme', 'theme')
  const shortcutsService = softService<ShortcutsServiceLike>(ctx, 'shortcuts', 'shortcuts')
  const configForms = softService<ConfigFormsLike>(ctx, 'configForms', 'configForms')
  const remote = createSafeRemoteFacade(ctx, softService<RemoteLike>(ctx, 'remote', 'remote'))
  const mcpAdapter = createLiveMcpSettingsAdapter({ ctx: ctx as unknown as LiveMcpContextLike })
  cleanups.push(() => mcpAdapter.dispose())
  const getApsisClients = () => readApsisClients(ctx)

  const getForm = <T = Record<string, unknown>>(entryId: string): ConfigFormLike<T> | undefined => {
    try {
      return configForms?.get<T>(entryId)
    } catch {
      return undefined
    }
  }

  // -- Section 1: Appearance & Environment ----------------------------------

  const ownsAppearanceStore = options.appearanceStore === undefined
  const appearanceStore =
    options.appearanceStore ??
    createAppearanceStore({
      themeMirror: themeService ?? null,
    })
  if (ownsAppearanceStore) {
    cleanups.push(() => appearanceStore.dispose())
  }

  const ownsWindowEnvStore = options.windowEnvironmentStore === undefined
  const windowEnvironmentStore = options.windowEnvironmentStore ?? createWindowEnvironmentStore()
  if (ownsWindowEnvStore) {
    cleanups.push(() => windowEnvironmentStore.dispose())
  }

  const ownsWeatherClient = options.weatherClient === undefined
  const weatherClient =
    options.weatherClient ??
    createWeatherClient({
      windowEnvironmentStore,
      getCoreInfraClient: () => getApsisClients().coreInfra,
      fetchImpl: options.fetchImpl,
    })
  if (ownsWeatherClient) {
    cleanups.push(() => weatherClient.dispose())
  }

  const readLocaleState = (): SettingsLocaleState => {
    const snap = localeService?.getLocale?.() ?? localeService?.getSnapshot?.()
    if (snap && Array.isArray(snap.locales) && snap.locales.length > 0) {
      return Object.freeze({
        active: snap.active,
        locales: Object.freeze(snap.locales.map(item => Object.freeze({ ...item }))),
      })
    }
    return Object.freeze({
      active: 'zh',
      locales: Object.freeze([
        Object.freeze({ id: 'zh', label: '中文' }),
        Object.freeze({ id: 'en', label: 'English' }),
      ]),
    })
  }
  const localeBox = createBox<SettingsLocaleState>(readLocaleState())
  let relocalizePlugins: (() => void) | null = null
  if (typeof localeService?.subscribe === 'function') {
    cleanups.push(
      localeService.subscribe(() => {
        if (!disposed) {
          localeBox.set(readLocaleState())
          relocalizePlugins?.()
        }
      }),
    )
  }

  const readMotionState = (): SettingsMotionState =>
    Object.freeze({
      preferred: getMotionLevel(),
      effective: getEffectiveMotionLevel(),
      systemReducedMotion: readSystemPrefersReducedMotion(),
    })
  const motionBox = createBox<SettingsMotionState>(readMotionState())
  cleanups.push(
    subscribeMotionLevel(() => {
      if (!disposed) motionBox.set(readMotionState())
    }),
  )

  const uiModeBox = createBox<SettingsUiModeState>(
    Object.freeze({
      status: 'idle',
      mode: 'apsis',
      hotSwitchAvailable: true,
      overriddenByCliPatch: false,
      error: null,
    }),
  )

  const refreshUiMode = async (): Promise<void> => {
    if (disposed || !resolveFetch()) return
    uiModeBox.update(prev => ({ ...prev, status: 'loading', error: null }))
    try {
      const resp = await trackedFetch(APSIS_UI_MODE_ENDPOINT, { method: 'GET' })
      if (disposed) return
      const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
      if (!resp.ok || !body) {
        throw new Error(
          typeof body?.error === 'string' ? body.error : `HTTP ${String(resp.status)}`,
        )
      }
      uiModeBox.set(
        Object.freeze({
          status: 'ready',
          mode: body.mode === 'native' ? 'native' : 'apsis',
          hotSwitchAvailable: body.hotSwitchAvailable !== false,
          overriddenByCliPatch: Boolean(body.overriddenByCliPatch),
          error: null,
        }),
      )
    } catch (err) {
      if (disposed || isAbortError(err)) return
      uiModeBox.update(prev => ({
        ...prev,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  const switchToNativeUi = async (): Promise<void> => {
    if (disposed) return
    uiModeBox.update(prev => ({ ...prev, status: 'switching', error: null }))
    try {
      const resp = await trackedFetch(APSIS_UI_MODE_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
      })
      if (disposed) return
      const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
      if (disposed) return
      if (!resp.ok || !body || body.ok === false) {
        throw new Error(
          typeof body?.error === 'string' ? body.error : `HTTP ${String(resp.status)}`,
        )
      }
      const result = isRecord(body.result) ? body.result : body
      uiModeBox.update(prev => {
        const effectiveMode =
          result.mode === 'native' || result.mode === 'apsis'
            ? result.mode
            : result.hotSwitched === false
              ? prev.mode
              : 'native'
        const requestedMode =
          result.requestedMode === 'native' || result.requestedMode === 'apsis'
            ? result.requestedMode
            : 'native'
        const overriddenByCliPatch =
          typeof result.overriddenByCliPatch === 'boolean'
            ? result.overriddenByCliPatch
            : prev.overriddenByCliPatch
        const restartRequired = Boolean(result.restartRequired)
        return {
          ...prev,
          status: 'ready',
          mode: effectiveMode,
          requestedMode,
          overriddenByCliPatch,
          restartRequired,
          error: null,
        }
      })
    } catch (err) {
      if (disposed || isAbortError(err)) return
      const msg = err instanceof Error ? err.message : String(err)
      uiModeBox.update(prev => ({ ...prev, status: 'error', error: msg }))
      throw err
    }
  }

  // -- Shared core-infra & default-model forms (used by Section 2 & Section 5) --

  const coreInfraForm = getForm<Record<string, unknown>>('apsis-core-infra')
  const agentDefaultModelForm = getForm<Record<string, unknown>>('agent-default-model')
  let latestCatalogDefault: SettingsDefaultModelSelection | null = null
  let latestNamespaces = new Map<string, SettingsNamespaceViewLike>()

  const parseDefaultModelSelection = (raw: unknown): SettingsDefaultModelSelection | null => {
    if (!isRecord(raw)) return null
    const provider = nonEmptyString(raw.provider)
    const model = nonEmptyString(raw.model)
    if (!provider || !model) return null
    const reasoningEffort = nonEmptyString(raw.reasoningEffort)
    return {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
  }

  const readDefaultModelSelection = (): SettingsDefaultModelSelection | null => {
    const formSnap = agentDefaultModelForm?.getSnapshot()
    if (formSnap?.status === 'ready') {
      const fromForm = parseDefaultModelSelection(formSnap.value)
      if (fromForm) return fromForm
    }
    const fromNs = parseDefaultModelSelection(latestNamespaces.get('agent-default-model')?.value)
    return fromNs ?? latestCatalogDefault
  }

  const readDefaultModelWritable = (): boolean => {
    const formSnap = agentDefaultModelForm?.getSnapshot()
    if (formSnap && formSnap.status !== 'unavailable') {
      return Boolean(formSnap.writable)
    }
    return Boolean(remote?.settings && latestNamespaces.has('agent-default-model'))
  }

  const readDefaultModelAvailable = (): boolean => {
    const formSnap = agentDefaultModelForm?.getSnapshot()
    return Boolean(
      (formSnap && formSnap.status !== 'unavailable') ||
        latestNamespaces.has('agent-default-model') ||
        latestCatalogDefault !== null,
    )
  }

  const buildAuxiliarySlots = (): SettingsModelsState['auxiliarySlots'] => {
    const snap = getApsisClients().coreInfra?.store.getSnapshot() ?? null
    const formSnap = coreInfraForm?.getSnapshot()
    const rawVal = isRecord(formSnap?.value) ? formSnap.value : undefined
    const parseRoute = (raw: unknown): ApsisModelRouteConfigLike | null => {
      if (!isRecord(raw)) return null
      const provider = nonEmptyString(raw.provider)
      const model = nonEmptyString(raw.model)
      return provider && model ? { provider, model } : null
    }
    const unifiedFromForm = parseRoute(rawVal?.auxiliaryModel)
    const orgFromForm = parseRoute(rawVal?.organizerModel)
    const judgeFromForm = parseRoute(rawVal?.judgeModel)

    const auxConfigured =
      unifiedFromForm ??
      snap?.modelSlots?.auxiliary?.configured ??
      orgFromForm ??
      judgeFromForm ??
      snap?.modelSlots?.organizer.configured ??
      snap?.modelSlots?.judge.configured ??
      null
    const orgConfigured =
      unifiedFromForm ??
      orgFromForm ??
      snap?.modelSlots?.organizer.configured ??
      auxConfigured
    const judgeConfigured =
      unifiedFromForm ??
      judgeFromForm ??
      snap?.modelSlots?.judge.configured ??
      auxConfigured

    const auxEffective =
      snap?.modelSlots?.auxiliary?.effective ??
      snap?.modelSlots?.organizer.effective ??
      snap?.modelSlots?.judge.effective ??
      null

    const legacySplit =
      !unifiedFromForm &&
      orgConfigured &&
      judgeConfigured &&
      (orgConfigured.provider !== judgeConfigured.provider ||
        orgConfigured.model !== judgeConfigured.model)
        ? { organizer: orgConfigured, judge: judgeConfigured }
        : null

    return {
      writable: Boolean(formSnap?.writable),
      auxiliary: {
        slotId: 'auxiliary',
        configured: auxConfigured,
        effective: auxEffective,
      },
      organizer: {
        slotId: 'organizer',
        configured: orgConfigured,
        effective: snap?.modelSlots?.organizer.effective ?? auxEffective,
      },
      judge: {
        slotId: 'judge',
        configured: judgeConfigured,
        effective: snap?.modelSlots?.judge.effective ?? auxEffective,
      },
      legacySplit,
    }
  }

  // -- DeepSeek Account OAuth tracking (P2-06: attempt-scoped popup, seq & replay) --

  interface ActiveAccountSignInAttempt {
    readonly seq: number
    attemptId: string | null
    popup: Window | null
    popupNavigated: boolean
    cancelled: boolean
  }

  let activeAccountAttempt: ActiveAccountSignInAttempt | null = null
  let accountOpSeq = 0
  let signedOutAtOpSeq = 0
  const earlyAccountSnapsByAttemptId = new Map<string, AccountSnapshotLike>()
  let latestAccountSnapshot: AccountSnapshotLike | undefined
  const lastMutatedRevisions = new Map<string, number>()
  const lastMutatedNamespaces = new Map<string, SettingsNamespaceViewLike>()
  let connectionGenEpoch = 0

  const recordMutatedNamespace = (
    ns: string,
    view: SettingsNamespaceViewLike | undefined,
  ): void => {
    if (!view || typeof view.revision !== 'number') return
    lastMutatedRevisions.set(ns, view.revision)
    const hasStructuredValue =
      isRecord(view.value) && (ns === 'llm-deepseek' || isRecord(view.value.providers))
    if (hasStructuredValue) {
      lastMutatedNamespaces.set(ns, view)
    }
  }

  const accountSnapshotRank = (snap: AccountSnapshotLike | undefined): number => {
    if (!snap) return 0
    if (snap.view?.status === 'credential-stored') return 100
    if (snap.failed || snap.loginFailed) return 90
    const phase = snap.view?.attempt?.phase
    if (phase === 'succeeded') return 95
    if (phase === 'failed' || phase === 'expired' || phase === 'cancelled') return 90
    if (phase === 'committing') return 60
    if (phase === 'exchanging') return 50
    if (phase === 'waiting-browser') {
      return nonEmptyString(snap.view?.attempt?.authorizeUrl) ? 45 : 40
    }
    if (phase === 'initializing' || phase === 'starting') return 20
    return 10
  }

  const isTerminalAccountSnapshot = (snap: AccountSnapshotLike | undefined): boolean =>
    accountSnapshotRank(snap) >= 90

  const extractOriginSafe = (rawUrl: string | undefined): string | null => {
    const trimmed = rawUrl?.trim()
    if (!trimmed) return null
    try {
      return new URL(trimmed).origin.toLowerCase()
    } catch {
      return null
    }
  }

  const hasCustomNonOfficialOrigin = (
    baseURL: string | undefined,
    defaultBaseURL: string | undefined,
  ): boolean => {
    const custom = baseURL?.trim()
    if (!custom) return false
    const customOrigin = extractOriginSafe(custom)
    const defaultOrigin = extractOriginSafe(defaultBaseURL)
    if (customOrigin && defaultOrigin) return customOrigin !== defaultOrigin
    return custom !== defaultBaseURL?.trim()
  }

  const closePopupHandle = (popup: Window | null): void => {
    try {
      if (popup && !popup.closed) {
        popup.close()
      }
    } catch {
      // Ignore cross-origin / closed popup errors
    }
  }

  const closeAttemptPopup = (attempt: ActiveAccountSignInAttempt | null): void => {
    if (!attempt) return
    closePopupHandle(attempt.popup)
    attempt.popup = null
    attempt.popupNavigated = false
  }
  cleanups.push(() => {
    closeAttemptPopup(activeAccountAttempt)
    activeAccountAttempt = null
  })

  const getAccountUiService = (): AccountUiServiceLike | undefined =>
    softService<AccountUiServiceLike>(ctx, 'accountUi')

  const isDesktopRuntimeForAccount = (): boolean => {
    if (typeof globalThis === 'undefined') return false
    const g = globalThis as { readonly apsisDesktop?: unknown; readonly dshDesktop?: unknown }
    return Boolean(g.apsisDesktop || g.dshDesktop)
  }

  const buildAccountClientMetadata = (): {
    readonly version: string
    readonly locale: string
    readonly timezoneOffsetSeconds: number
  } => {
    const activeLocale = localeBox.get().active || 'zh'
    const fromUi = getAccountUiService()?.clientMetadata?.(activeLocale)
    if (fromUi) return fromUi
    return {
      version: '0.2.2-rc.3',
      locale: activeLocale,
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }
  }

  const appendThemeToAuthorizeUrl = (rawUrl: string): string => {
    try {
      const parsed = new URL(rawUrl)
      parsed.searchParams.set('theme', 'dark')
      return parsed.href
    } catch {
      return rawUrl
    }
  }

  const buildDeepSeekAccountState = (
    snap: AccountSnapshotLike | undefined,
    catalogGroupsOverride?: readonly SettingsModelCatalogGroup[],
    prev?: SettingsDeepSeekAccountState,
  ): SettingsDeepSeekAccountState => {
    const available = Boolean(remote?.account?.startSignIn)
    const view = snap?.view
    const attempt = view?.attempt ?? null
    const attemptId = typeof attempt?.id === 'string' ? attempt.id : null
    const authorizeUrl = nonEmptyString(attempt?.authorizeUrl) ?? null
    const rawPhase = typeof attempt?.phase === 'string' ? attempt.phase : undefined
    const groups = catalogGroupsOverride ?? modelsBox?.get()?.catalogGroups ?? []
    const hasCatalogAccountModels = groups.some(g => g.id === 'deepseek-account' && g.models.length > 0)
    const suppressStaleSignedIn = signedOutAtOpSeq > 0 && signedOutAtOpSeq === accountOpSeq
    const signedIn = suppressStaleSignedIn
      ? false
      : view?.status === 'credential-stored' || (!view && hasCatalogAccountModels)
    const profileReady = snap?.details?.profile?.status === 'ready' ? snap.details.profile.value : undefined
    const profileName = signedIn ? (nonEmptyString(profileReady?.name) ?? null) : null
    const profileContact = signedIn ? (nonEmptyString(profileReady?.contact) ?? null) : null

    let phase: SettingsDeepSeekAccountPhase = 'idle'
    let error: string | null = null
    if (signedIn) {
      phase = 'signed-in'
    } else if (snap?.failed || snap?.loginFailed || rawPhase === 'failed') {
      phase = 'failed'
      error = nonEmptyString(attempt?.errorCode) ?? 'failed'
    } else if (rawPhase === 'expired') {
      phase = 'expired'
      error = 'expired'
    } else if (
      rawPhase === 'initializing' ||
      rawPhase === 'waiting-browser' ||
      rawPhase === 'exchanging' ||
      rawPhase === 'committing'
    ) {
      phase = 'waiting'
    } else if (
      prev &&
      prev.phase === 'waiting' &&
      activeAccountAttempt !== null &&
      !activeAccountAttempt.cancelled &&
      !view
    ) {
      phase = 'waiting'
    }

    return {
      available: available || signedIn,
      signedIn,
      phase,
      authorizeUrl: phase === 'waiting' ? (authorizeUrl ?? prev?.authorizeUrl ?? null) : null,
      attemptId: phase === 'waiting' ? (attemptId ?? prev?.attemptId ?? null) : null,
      profileName,
      profileContact,
      error,
    }
  }

  // -- Section 2: Models & Providers ----------------------------------------

  latestAccountSnapshot = getAccountUiService()?.getSnapshot?.()

  const modelsBox = createBox<SettingsModelsState>({
    status: 'idle',
    writable: false,
    error: null,
    credentialError: null,
    providers: [],
    catalogGroups: [],
    defaultModel: readDefaultModelSelection(),
    defaultModelWritable: readDefaultModelWritable(),
    defaultModelAvailable: readDefaultModelAvailable(),
    deepSeekAccount: buildDeepSeekAccountState(latestAccountSnapshot, []),
    catalogRefreshAvailable: Boolean(resolveFetch()),
    auxiliarySlots: buildAuxiliarySlots(),
    protocolChoices: DEFAULT_PROTOCOL_CHOICES,
  })

  const syncDefaultModelFromForm = (): void => {
    if (disposed) return
    modelsBox.update(prev => ({
      ...prev,
      defaultModel: readDefaultModelSelection(),
      defaultModelWritable: readDefaultModelWritable(),
      defaultModelAvailable: readDefaultModelAvailable(),
      auxiliarySlots: buildAuxiliarySlots(),
    }))
  }
  if (agentDefaultModelForm) {
    cleanups.push(agentDefaultModelForm.subscribe(syncDefaultModelFromForm))
  }

  const applyAccountSnapshot = (snap: AccountSnapshotLike | undefined): void => {
    if (disposed) return
    const view = snap?.view
    const attempt = view?.attempt

    // P2-06: Ignore stale `credential-stored` snapshots right after an explicit sign-out until
    // the account service confirms a non-authenticated status or a new sign-in begins.
    if (signedOutAtOpSeq > 0 && signedOutAtOpSeq === accountOpSeq) {
      if (view?.status === 'credential-stored') {
        return
      }
      if (view && view.status !== 'credential-stored') {
        signedOutAtOpSeq = 0
      }
    }

    latestAccountSnapshot = snap
    // P2-06: Buffer early attempt events keyed by attemptId, preserving terminal phases
    // (`failed` / `expired` / `cancelled` / `credential-stored`) over lower-ranked phases.
    if (activeAccountAttempt && activeAccountAttempt.attemptId === null && attempt?.id) {
      const prevBuffered = earlyAccountSnapsByAttemptId.get(attempt.id)
      if (!prevBuffered || accountSnapshotRank(snap) >= accountSnapshotRank(prevBuffered)) {
        earlyAccountSnapsByAttemptId.set(attempt.id, snap!)
      }
    }

    const currentAttempt = activeAccountAttempt
    const isTracked =
      currentAttempt !== null &&
      !currentAttempt.cancelled &&
      currentAttempt.attemptId !== null &&
      attempt?.id === currentAttempt.attemptId
    const authorizeUrl = nonEmptyString(attempt?.authorizeUrl)

    if (view?.status === 'credential-stored') {
      if (currentAttempt && !currentAttempt.cancelled) {
        if (!currentAttempt.popupNavigated) {
          closeAttemptPopup(currentAttempt)
        } else {
          currentAttempt.popup = null
          currentAttempt.popupNavigated = false
        }
        activeAccountAttempt = null
        earlyAccountSnapsByAttemptId.clear()
        if (modelsLoadRequested) {
          void loadModels()
        }
      }
    } else if (
      isTracked &&
      authorizeUrl &&
      !currentAttempt.popupNavigated &&
      currentAttempt.popup &&
      !currentAttempt.popup.closed
    ) {
      currentAttempt.popupNavigated = true
      try {
        currentAttempt.popup.location.replace(appendThemeToAuthorizeUrl(authorizeUrl))
      } catch {
        // User can open authorizeUrl link manually if popup navigation was blocked
      }
    } else if (
      isTracked &&
      (attempt?.phase === 'failed' ||
        attempt?.phase === 'expired' ||
        attempt?.phase === 'cancelled' ||
        snap?.failed ||
        snap?.loginFailed)
    ) {
      closeAttemptPopup(currentAttempt)
      activeAccountAttempt = null
      if (attempt?.id) earlyAccountSnapsByAttemptId.delete(attempt.id)
    }

    modelsBox.update(prev => ({
      ...prev,
      deepSeekAccount: buildDeepSeekAccountState(snap, prev.catalogGroups, prev.deepSeekAccount),
    }))
  }

  try {
    const onFn = ctx.on
    if (typeof onFn === 'function') {
      const disposeAccountEvt = onFn.call(ctx, 'account-ui/change', (snap: unknown) => {
        applyAccountSnapshot(snap as AccountSnapshotLike | undefined)
      })
      if (typeof disposeAccountEvt === 'function') {
        cleanups.push(disposeAccountEvt)
      }
    }
  } catch {
    // Ignore runtimes where account-ui/change is unavailable
  }

  let modelsLoadGeneration = 0
  let modelsLoadRequested = false
  let modelsLoadInFlight = false
  let pendingModelsReload = false
  let hasLoadedModelsFromRemote = false
  let hasLoadedCatalogFromSession = false

  const loadModels = async (): Promise<void> => {
    if (disposed) return
    modelsLoadRequested = true
    pendingModelsReload = false
    const generation = ++modelsLoadGeneration
    const loadEpoch = connectionGenEpoch
    modelsBox.update(prev => ({
      ...prev,
      status: 'loading',
      error: null,
      auxiliarySlots: buildAuxiliarySlots(),
    }))

    if (!remote?.llm || !remote?.settings) {
      modelsBox.update(prev => ({
        ...prev,
        status: 'ready',
        auxiliarySlots: buildAuxiliarySlots(),
      }))
      return
    }

    modelsLoadInFlight = true
    try {
      const [registeredRes, configurableRes, settingsRes, catalogRes] = await Promise.all([
        remote.llm.listProviders(),
        remote.llm.listConfigurableProviders(),
        remote.settings.describe(),
        remote.session?.modelCatalog
          ? remote.session.modelCatalog().catch(() => null)
          : Promise.resolve(null),
      ])
      if (disposed || generation !== modelsLoadGeneration || loadEpoch !== connectionGenEpoch) {
        return
      }

      if (!registeredRes.ok) throw new Error(registeredRes.error.message)
      if (!configurableRes.ok) throw new Error(configurableRes.error.message)
      if (!settingsRes.ok) throw new Error(settingsRes.error.message)

      const nsMap = new Map<string, SettingsNamespaceViewLike>()
      for (const view of settingsRes.value.namespaces) {
        const cachedMutated = lastMutatedNamespaces.get(view.ns)
        if (
          cachedMutated &&
          typeof cachedMutated.revision === 'number' &&
          typeof view.revision === 'number' &&
          cachedMutated.revision > view.revision
        ) {
          // P2-01: Keep revision and namespace payload strictly paired from the newer mutate()
          // response when a subsequent describe() read temporarily lags behind.
          nsMap.set(view.ns, {
            ...view,
            value: cachedMutated.value,
            revision: cachedMutated.revision,
            ...('user' in cachedMutated ? { user: cachedMutated.user } : {}),
            ...('base' in cachedMutated ? { base: cachedMutated.base } : {}),
          })
        } else {
          if (
            cachedMutated &&
            typeof cachedMutated.revision === 'number' &&
            typeof view.revision === 'number' &&
            view.revision >= cachedMutated.revision
          ) {
            lastMutatedNamespaces.delete(view.ns)
          }
          nsMap.set(view.ns, view)
        }
      }
      latestNamespaces = nsMap

      const activeIds = new Set(registeredRes.value.map(p => p.id))
      const declaredIds = new Set(configurableRes.value.map(p => p.provider))
      const joined = [
        ...configurableRes.value.map(entry => ({
          provider: entry.provider,
          displayName: entry.displayName,
          settingsNs: entry.settingsNs,
          settingsPath: [...entry.settingsPath],
          active: activeIds.has(entry.provider),
          declared: entry.declared,
          defaultBaseURL: entry.defaultBaseURL,
          nativeAuthEnv: entry.nativeAuth?.env ?? [],
          error: entry.error,
        })),
        ...registeredRes.value
          .filter(p => !declaredIds.has(p.id))
          .map(p => ({
            provider: p.id,
            displayName: p.name,
            settingsNs: '',
            settingsPath: [] as string[],
            active: true,
            declared: undefined,
            defaultBaseURL: undefined,
            nativeAuthEnv: [] as readonly string[],
            error: undefined,
          })),
      ]

      const refsToDescribe = new Set<string>()
      const interimRows = joined.map(entry => {
        const ns = nsMap.get(entry.settingsNs)
        const profile = ns ? getPath(ns.value, entry.settingsPath) : undefined
        const profileRec = isRecord(profile) ? profile : undefined
        const configured =
          ns !== undefined && (entry.settingsPath.length === 0 || profile !== undefined)
        const removable =
          ns !== undefined &&
          entry.settingsPath.length > 0 &&
          hasPath(ns.user, entry.settingsPath) &&
          !hasPath(ns.base, entry.settingsPath)
        const hasUserModelsOverride =
          ns !== undefined && hasPath(ns.user, [...entry.settingsPath, 'models'])
        const apiKeyEnv = nonEmptyString(profileRec?.apiKeyEnv)
        const profileBaseUrl = nonEmptyString(profileRec?.baseURL)
        const customRelayOnBuiltin =
          entry.settingsNs === 'llm-pi-ai' &&
          entry.declared === false &&
          hasCustomNonOfficialOrigin(profileBaseUrl, entry.defaultBaseURL)
        const isDeepSeekRelay =
          entry.provider === 'deepseek' && customRelayOnBuiltin && !apiKeyEnv
        const derivedKeyRef = isDeepSeekRelay
          ? 'DEEPSEEK_RELAY_API_KEY'
          : deriveProviderKeyRef(entry.provider)
        if (entry.provider !== 'deepseek-account') {
          if (apiKeyEnv) {
            refsToDescribe.add(apiKeyEnv)
          } else {
            refsToDescribe.add(derivedKeyRef)
            if (!customRelayOnBuiltin) {
              for (const envRef of entry.nativeAuthEnv) {
                if (envRef) refsToDescribe.add(envRef)
              }
            }
          }
        }
        return {
          entry,
          ns,
          profileRec,
          configured,
          removable,
          hasUserModelsOverride,
          apiKeyEnv,
          derivedKeyRef,
          customRelayOnBuiltin,
          isDeepSeekRelay,
        }
      })

      const credMap: Record<
        string,
        {
          readonly configured: boolean
          readonly source?: string
          readonly writable: boolean
          readonly masked?: string
        }
      > = {}
      let credentialError: string | null = null
      if (remote.credentials && refsToDescribe.size > 0) {
        const allRefs = [...refsToDescribe]
        for (let i = 0; i < allRefs.length; i += 64) {
          const res = await remote.credentials.describe(allRefs.slice(i, i + 64))
          if (disposed || generation !== modelsLoadGeneration || loadEpoch !== connectionGenEpoch) {
            return
          }
          if (res.ok) {
            Object.assign(credMap, res.value)
          } else {
            credentialError = res.error.message
            break
          }
        }
      }

      const rawServiceAccountSnapPre = getAccountUiService()?.getSnapshot?.()
      const suppressSignedOutAccount =
        (signedOutAtOpSeq > 0 && signedOutAtOpSeq === accountOpSeq) ||
        (rawServiceAccountSnapPre?.view !== undefined &&
          rawServiceAccountSnapPre.view.status !== 'credential-stored') ||
        (latestAccountSnapshot?.view !== undefined &&
          latestAccountSnapshot.view.status !== 'credential-stored' &&
          !rawServiceAccountSnapPre?.view)
      const baseCatalogGroups =
        catalogRes && catalogRes.ok && Array.isArray(catalogRes.value.groups)
          ? catalogRes.value.groups
          : modelsBox.get().catalogGroups
      const catalogGroups = suppressSignedOutAccount
        ? baseCatalogGroups.filter(g => g.id !== 'deepseek-account')
        : baseCatalogGroups
      if (catalogRes && catalogRes.ok) {
        const catalogDefault = parseDefaultModelSelection(catalogRes.value.default)
        if (catalogDefault) {
          latestCatalogDefault = catalogDefault
        }
      }
      const catalogCountByProvider = new Map<string, number>()
      for (const group of catalogGroups) {
        catalogCountByProvider.set(group.id, group.models.length)
      }

      const providers: SettingsProviderRow[] = interimRows
        .filter(item => {
          if (item.entry.provider !== 'deepseek-account') return true
          return (catalogCountByProvider.get('deepseek-account') ?? 0) > 0
        })
        .map(item => {
          const editable = Boolean(
            item.entry.settingsNs &&
              (item.entry.settingsNs === 'llm-deepseek' || item.entry.settingsPath.length > 0),
          )
          // Runtime only reads explicitly bound `apiKeyEnv`, or declared `nativeAuth.env` on official origins.
          // Never mark official `nativeAuth.env` as configured on a third-party custom relay baseURL,
          // and never bind PI DeepSeek relays to official `DEEPSEEK_API_KEY` by default (P1-03).
          const activeCandidateRefs = item.apiKeyEnv
            ? [item.apiKeyEnv]
            : item.customRelayOnBuiltin
              ? []
              : [...item.entry.nativeAuthEnv]
          const configuredRef = activeCandidateRefs.find(ref => credMap[ref]?.configured)
          const primaryRef = item.isDeepSeekRelay
            ? item.derivedKeyRef
            : (item.apiKeyEnv ?? configuredRef ?? item.entry.nativeAuthEnv[0] ?? item.derivedKeyRef)
          const cred = credMap[primaryRef]
          const keyConfigured = Boolean(configuredRef)
          const catalogModelCount = catalogCountByProvider.get(item.entry.provider) ?? 0
          const isDeepSeekAccount = item.entry.provider === 'deepseek-account'
          return {
            provider: item.entry.provider,
            displayName: item.entry.displayName,
            settingsNs: item.entry.settingsNs,
            settingsPath: item.entry.settingsPath,
            active: item.entry.active,
            configured: item.configured,
            removable: editable && item.removable,
            editable,
            ...(item.entry.declared !== undefined ? { declared: item.entry.declared } : {}),
            ...(item.entry.defaultBaseURL !== undefined
              ? { defaultBaseURL: item.entry.defaultBaseURL }
              : {}),
            ...(typeof item.profileRec?.baseURL === 'string'
              ? { baseURL: item.profileRec.baseURL }
              : {}),
            ...(typeof item.profileRec?.api === 'string' ? { api: item.profileRec.api } : {}),
            ...(item.apiKeyEnv ? { apiKeyEnv: item.apiKeyEnv } : {}),
            ...(typeof item.profileRec?.allowUnauthenticated === 'boolean'
              ? { allowUnauthenticated: item.profileRec.allowUnauthenticated }
              : {}),
            ...(item.profileRec?.modelSelectionMode === 'catalog' ||
            item.profileRec?.modelSelectionMode === 'curated'
              ? { modelSelectionMode: item.profileRec.modelSelectionMode }
              : {}),
            ...(isRecord(item.profileRec?.modelOverrides) &&
            Object.keys(item.profileRec.modelOverrides).length > 0
              ? { hasModelOverrides: true }
              : {}),
            ...(item.hasUserModelsOverride ? { hasUserModelsOverride: true } : {}),
            ...(item.entry.nativeAuthEnv.length > 0
              ? { nativeAuthEnv: [...item.entry.nativeAuthEnv] }
              : {}),
            derivedKeyRef: primaryRef,
            keyConfigured,
            ...(keyConfigured && cred?.source ? { keySource: cred.source } : {}),
            ...(keyConfigured && cred?.masked ? { keyMasked: cred.masked } : {}),
            keyWritable: editable && (cred ? Boolean(cred.writable) : true),
            models: parseProviderModels(item.profileRec?.models),
            ...(catalogModelCount > 0 ? { catalogModelCount } : {}),
            ...(isDeepSeekAccount ? { accountAvailable: catalogModelCount > 0 } : {}),
            ...(item.entry.error ? { error: item.entry.error } : {}),
            ...(item.ns?.revision !== undefined ? { revision: item.ns.revision } : {}),
          }
        })

      hasLoadedModelsFromRemote = true
      if (catalogRes && catalogRes.ok) {
        hasLoadedCatalogFromSession = true
      }
      const rawServiceAccountSnap = getAccountUiService()?.getSnapshot?.()
      const suppressStaleAccountSnap =
        signedOutAtOpSeq > 0 &&
        signedOutAtOpSeq === accountOpSeq &&
        rawServiceAccountSnap?.view?.status === 'credential-stored'
      const freshAccountSnap = suppressStaleAccountSnap
        ? latestAccountSnapshot
        : (rawServiceAccountSnap ?? latestAccountSnapshot)
      latestAccountSnapshot = freshAccountSnap
      if (disposed || generation !== modelsLoadGeneration || loadEpoch !== connectionGenEpoch) {
        return
      }
      modelsBox.set({
        status: 'ready',
        writable: Boolean(settingsRes.value.writable),
        error: null,
        credentialError,
        providers,
        catalogGroups,
        catalogLoaded: hasLoadedCatalogFromSession,
        lastMutatedRevisions: Object.fromEntries(lastMutatedRevisions),
        connectionGeneration: loadEpoch,
        defaultModel: readDefaultModelSelection(),
        defaultModelWritable: readDefaultModelWritable(),
        defaultModelAvailable: readDefaultModelAvailable(),
        deepSeekAccount: buildDeepSeekAccountState(
          freshAccountSnap,
          catalogGroups,
          modelsBox.get().deepSeekAccount,
        ),
        catalogRefreshAvailable: Boolean(resolveFetch()),
        auxiliarySlots: buildAuxiliarySlots(),
        protocolChoices: DEFAULT_PROTOCOL_CHOICES,
      })
    } catch (err) {
      if (disposed || generation !== modelsLoadGeneration || loadEpoch !== connectionGenEpoch) {
        return
      }
      modelsBox.update(prev => ({
        ...prev,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        auxiliarySlots: buildAuxiliarySlots(),
      }))
    } finally {
      if (generation === modelsLoadGeneration) {
        modelsLoadInFlight = false
        if (!disposed && pendingModelsReload) {
          pendingModelsReload = false
          void loadModels()
        }
      }
    }
  }

  const saveProviderConfig = async (
    providerId: string,
    patch: SettingsProviderConfigPatch,
  ): Promise<void> => {
    if (!remote?.settings) throw new Error('Settings remote is unavailable')
    const trimmedId = providerId.trim()
    if (!trimmedId) throw new Error('Provider ID is required')
    const row = modelsBox.get().providers.find(p => p.provider === trimmedId)
    if (row && row.editable === false) {
      throw new Error(`Provider "${trimmedId}" is runtime-only and cannot be edited`)
    }
    const ns = row?.settingsNs || (trimmedId === 'deepseek-official' ? 'llm-deepseek' : 'llm-pi-ai')
    const basePath =
      row?.settingsPath ?? (ns === 'llm-deepseek' ? [] : ['providers', trimmedId])
    if (ns !== 'llm-deepseek' && basePath.length === 0) {
      throw new Error(`Provider "${trimmedId}" has no editable settings path`)
    }
    const ops: { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[] = []

    const pushField = (key: string, value: unknown): void => {
      if (value === undefined) return
      if (typeof value === 'string' && value.trim() === '') {
        ops.push({ op: 'unset', path: [...basePath, key] })
      } else {
        ops.push({ op: 'set', path: [...basePath, key], value })
      }
    }
    pushField('baseURL', patch.baseURL)
    pushField('api', patch.api)
    if (patch.clearApiKeyEnv === true || (patch.allowUnauthenticated === true && patch.apiKeyEnv === undefined)) {
      // P2-04: Unbind `apiKeyEnv` from this provider route so `llm-pi` genuinely enters keyless mode
      // without touching any shared record in the global credential store.
      if (ns === 'llm-pi-ai' && (row?.apiKeyEnv !== undefined || patch.clearApiKeyEnv === true)) {
        ops.push({ op: 'unset', path: [...basePath, 'apiKeyEnv'] })
      }
    } else {
      pushField('apiKeyEnv', patch.apiKeyEnv)
      // P1-01 (Round 4): When migrating a PI `deepseek` row whose `apiKeyEnv` was explicitly bound
      // to official DeepSeek's shared credential ref onto a third-party relay `baseURL`, atomically
      // re-point `apiKeyEnv` to isolated `DEEPSEEK_RELAY_API_KEY` without deleting the official key.
      if (
        ns === 'llm-pi-ai' &&
        trimmedId === 'deepseek' &&
        row?.declared === false &&
        patch.baseURL !== undefined &&
        patch.apiKeyEnv === undefined &&
        hasCustomNonOfficialOrigin(patch.baseURL, row.defaultBaseURL || 'https://api.deepseek.com')
      ) {
        const officialDs = modelsBox
          .get()
          .providers.find(p => p.provider === 'deepseek-official' || p.settingsNs === 'llm-deepseek')
        const officialRef = (officialDs?.apiKeyEnv || officialDs?.derivedKeyRef || 'DEEPSEEK_API_KEY').trim()
        if (
          row.apiKeyEnv &&
          (row.apiKeyEnv === officialRef || row.apiKeyEnv === 'DEEPSEEK_API_KEY')
        ) {
          ops.push({
            op: 'set',
            path: [...basePath, 'apiKeyEnv'],
            value: 'DEEPSEEK_RELAY_API_KEY',
          })
        }
      }
    }
    if (patch.allowUnauthenticated !== undefined) {
      ops.push({
        op: 'set',
        path: [...basePath, 'allowUnauthenticated'],
        value: patch.allowUnauthenticated,
      })
    }

    // P1-02 + P1-04: Any first-time creation of a built-in `llm-pi-ai` provider profile
    // (whether via baseURL, api, allowUnauthenticated, apiKeyEnv, models, or quick enable)
    // atomically enters `modelSelectionMode: 'curated'` with `models: []` unless explicit
    // models are supplied, so 400+ catalog models never flood dropdowns. Existing legacy
    // profiles without `modelSelectionMode` continue inheriting `'catalog'`.
    // In `curated` mode, `llm-pi` preserves `modelOverrides` alongside `models` losslessly
    // (applying user override fields on top of catalog defaults without discarding unselected entries).
    const isFirstBuiltInInit = Boolean(
      ns === 'llm-pi-ai' && row && !row.configured && row.declared === false && basePath.length > 0,
    )
    if (
      isFirstBuiltInInit &&
      ops.length === 0 &&
      patch.models === undefined &&
      patch.headers === undefined &&
      row &&
      row.keyConfigured &&
      row.keySource === 'file'
    ) {
      ops.push({
        op: 'set',
        path: [...basePath, 'apiKeyEnv'],
        value: row.apiKeyEnv || row.derivedKeyRef,
      })
    }
    const effectiveSelectionMode =
      patch.modelSelectionMode ??
      (ns === 'llm-pi-ai' && row?.declared === false && (patch.models !== undefined || isFirstBuiltInInit)
        ? 'curated'
        : undefined)
    if (effectiveSelectionMode !== undefined && ns === 'llm-pi-ai') {
      ops.push({
        op: 'set',
        path: [...basePath, 'modelSelectionMode'],
        value: effectiveSelectionMode,
      })
    }
    if (
      patch.resetModels === true ||
      (ns === 'llm-deepseek' && patch.models !== undefined && patch.models.length === 0)
    ) {
      // Never write `models: []` to `llm-deepseek`: upstream `isBuiltInCatalog([]) === false`
      // shuts off official `/models` auto-sync permanently. Unset user `models` instead.
      ops.push({ op: 'unset', path: [...basePath, 'models'] })
    } else if (patch.models !== undefined) {
      const existingProfile =
        ns === 'llm-pi-ai' ? getPath(latestNamespaces.get(ns)?.value, basePath) : undefined
      const existingOverrides =
        isRecord(existingProfile) && isRecord(existingProfile.modelOverrides)
          ? existingProfile.modelOverrides
          : undefined
      const serializedModels = patch.models.map(entry => {
        const baseObj = serializeProviderModel(entry)
        const override = existingOverrides?.[entry.id]
        if (isRecord(override)) {
          // User custom overrides ALWAYS take precedence over catalog discovery defaults.
          return { ...baseObj, ...override, id: entry.id }
        }
        return baseObj
      })
      ops.push({
        op: 'set',
        path: [...basePath, 'models'],
        value: serializedModels,
      })
      // Preserve `modelOverrides` losslessly in `curated` mode so unselected overridden models
      // keep their custom settings forever; only unset when explicitly saving non-curated models.
      if (
        effectiveSelectionMode !== 'curated' &&
        row?.modelSelectionMode !== 'curated' &&
        existingOverrides &&
        Object.keys(existingOverrides).length > 0
      ) {
        ops.push({ op: 'unset', path: [...basePath, 'modelOverrides'] })
      }
    } else if (isFirstBuiltInInit && ops.length > 0) {
      ops.push({
        op: 'set',
        path: [...basePath, 'models'],
        value: [],
      })
    }
    if (patch.headers !== undefined) {
      ops.push({ op: 'set', path: [...basePath, 'headers'], value: patch.headers })
    }
    if (ops.length === 0) {
      if (row && !row.configured && ns === 'llm-pi-ai' && basePath.length > 0) {
        // P1-02: Newly enabling a built-in provider enters explicit `curated` mode with 0 models
        // so hundreds of built-in catalog models never flood dropdowns on first enable.
        ops.push({
          op: 'set',
          path: [...basePath],
          value: {
            ...(row.keyConfigured && row.keySource === 'file'
              ? { apiKeyEnv: row.apiKeyEnv || row.derivedKeyRef }
              : {}),
            modelSelectionMode: 'curated',
            models: [],
          },
        })
      } else {
        return
      }
    }

    const revision = patch.expectedRevision ?? row?.revision ?? latestNamespaces.get(ns)?.revision
    const res = await remote.settings.mutate(ns, ops, revision)
    if (!res.ok) throw new Error(res.error.message)
    recordMutatedNamespace(ns, res.value)
    await loadModels()
  }

  const addCustomProvider = async (
    providerId: string,
    config: SettingsProviderConfigPatch & { readonly displayName?: string },
  ): Promise<void> => {
    if (!remote?.settings) throw new Error('Settings remote is unavailable')
    const id = providerId.trim()
    if (!id) throw new Error('Provider ID is required')
    const idLower = id.toLowerCase()
    const ns = 'llm-pi-ai'

    // Re-read current settings namespaces right before mutating to prevent duplicate overwrites and stale revisions.
    const freshDescribe = await remote.settings.describe()
    if (!freshDescribe.ok) throw new Error(freshDescribe.error.message)
    const freshNs = freshDescribe.value.namespaces.find(item => item.ns === ns)
    const existingIds = new Set<string>(
      modelsBox.get().providers.map(p => p.provider.trim().toLowerCase()),
    )
    if (freshNs && isRecord(freshNs.value) && isRecord(freshNs.value.providers)) {
      for (const key of Object.keys(freshNs.value.providers)) {
        existingIds.add(key.trim().toLowerCase())
      }
    }
    if (remote.llm) {
      const [confRes, regRes] = await Promise.all([
        remote.llm.listConfigurableProviders().catch(() => null),
        remote.llm.listProviders().catch(() => null),
      ])
      if (confRes?.ok) {
        for (const item of confRes.value) existingIds.add(item.provider.trim().toLowerCase())
      }
      if (regRes?.ok) {
        for (const item of regRes.value) existingIds.add(item.id.trim().toLowerCase())
      }
    }
    if (existingIds.has(idLower)) {
      throw new Error(`Provider "${id}" already exists`)
    }

    const explicitKeyEnv = config.apiKeyEnv?.trim()
    const payload: Record<string, unknown> = {
      api: config.api || 'openai-completions',
      ...(config.baseURL?.trim() ? { baseURL: config.baseURL.trim() } : {}),
      // Omit `apiKeyEnv` when empty so keyless local providers (Ollama / vLLM / LM Studio) stay keyless.
      ...(explicitKeyEnv ? { apiKeyEnv: explicitKeyEnv } : {}),
      ...(config.allowUnauthenticated !== undefined
        ? { allowUnauthenticated: config.allowUnauthenticated }
        : {}),
      models: config.models ? config.models.map(serializeProviderModel) : [],
      ...(config.headers ? { headers: config.headers } : {}),
    }
    const expectedRevision = freshNs?.revision ?? latestNamespaces.get(ns)?.revision
    const res = await remote.settings.mutate(
      ns,
      [{ op: 'set', path: ['providers', id], value: payload }],
      expectedRevision,
    )
    if (!res.ok) throw new Error(res.error.message)
    recordMutatedNamespace(ns, res.value)
    await loadModels()
  }

  const removeProviderConfig = async (providerId: string): Promise<void> => {
    if (!remote?.settings) throw new Error('Settings remote is unavailable')
    const row = modelsBox.get().providers.find(p => p.provider === providerId)
    if (row && (row.editable === false || !row.removable)) {
      throw new Error(`Provider "${providerId}" cannot be removed`)
    }
    const ns = row?.settingsNs || 'llm-pi-ai'
    const path = row?.settingsPath.length ? row.settingsPath : ['providers', providerId]
    const revision = row?.revision ?? latestNamespaces.get(ns)?.revision
    const res = await remote.settings.mutate(ns, [{ op: 'unset', path }], revision)
    if (!res.ok) throw new Error(res.error.message)
    recordMutatedNamespace(ns, res.value)
    await loadModels()
  }

  const setApiKey = async (ref: string, value: string, providerId?: string): Promise<void> => {
    if (!remote?.credentials) throw new Error('Credentials remote is unavailable')
    const providers = modelsBox.get().providers
    const row = providerId
      ? providers.find(p => p.provider === providerId)
      : providers.find(p => p.apiKeyEnv === ref || p.derivedKeyRef === ref)
    if (row && row.editable === false) {
      throw new Error(`Provider "${row.provider}" is runtime-only and cannot bind an API key`)
    }

    const wasAlreadyStoredInFile = Boolean(
      row?.keyConfigured &&
        (!row.keySource || row.keySource === 'file') &&
        (row.apiKeyEnv === ref || row.nativeAuthEnv?.includes(ref)),
    )
    // Built-in `llm-pi-ai` routes stay dormant until `providers.<id>` exists in settings.
    // Always bind `apiKeyEnv` when storing a key on an unconfigured, unbound, or re-referenced
    // `llm-pi-ai` row, and reset `allowUnauthenticated` back to `false` (P2-03) so clearing
    // the key later leaves UI and runtime consistently in "Key needed".
    const needsBindApiKeyEnv = Boolean(
      row &&
        row.settingsNs === 'llm-pi-ai' &&
        row.settingsPath.length > 0 &&
        (!row.configured || !row.apiKeyEnv || row.apiKeyEnv !== ref),
    )
    const needsDisableKeyless = Boolean(
      row &&
        row.settingsNs === 'llm-pi-ai' &&
        row.settingsPath.length > 0 &&
        row.allowUnauthenticated === true,
    )

    const credRes = await remote.credentials.set(ref, value)
    if (!credRes.ok) throw new Error(credRes.error.message)

    if ((needsBindApiKeyEnv || needsDisableKeyless) && row) {
      if (!remote.settings) {
        if (!wasAlreadyStoredInFile) {
          await remote.credentials.unset(ref).catch(() => {})
        }
        throw new Error(
          `Cannot bind apiKeyEnv "${ref}" on provider "${row.provider}": settings remote is unavailable`,
        )
      }
      const revision = row.revision ?? latestNamespaces.get(row.settingsNs)?.revision
      let bindErrorMessage: string | null = null
      try {
        // P1-02 + P2-03: Atomically bind `apiKeyEnv`, clear stale `allowUnauthenticated: true`,
        // and initialize `curated` mode with `models: []` when activating a brand-new built-in route.
        const bindOps: {
          readonly op: 'set' | 'unset'
          readonly path: readonly string[]
          readonly value?: unknown
        }[] = []
        if (needsBindApiKeyEnv) {
          bindOps.push({ op: 'set', path: [...row.settingsPath, 'apiKeyEnv'], value: ref })
        }
        if (needsDisableKeyless) {
          bindOps.push({
            op: 'set',
            path: [...row.settingsPath, 'allowUnauthenticated'],
            value: false,
          })
        }
        if (!row.configured && row.declared === false) {
          bindOps.push({
            op: 'set',
            path: [...row.settingsPath, 'modelSelectionMode'],
            value: 'curated',
          })
          if (row.models.length === 0) {
            bindOps.push({
              op: 'set',
              path: [...row.settingsPath, 'models'],
              value: [],
            })
          }
        }
        const bindRes = await remote.settings.mutate(row.settingsNs, bindOps, revision)
        if (!bindRes.ok) {
          bindErrorMessage = bindRes.error.message
        } else {
          recordMutatedNamespace(row.settingsNs, bindRes.value)
        }
      } catch (err) {
        bindErrorMessage = err instanceof Error ? err.message : String(err)
      }

      if (bindErrorMessage !== null) {
        if (!wasAlreadyStoredInFile) {
          const rollback = await remote.credentials.unset(ref).catch(() => null)
          if (rollback?.ok) {
            throw new Error(
              `Failed to bind apiKeyEnv "${ref}" (credential rolled back): ${bindErrorMessage}`,
            )
          }
        }
        throw new Error(
          `Saved credential "${ref}" but failed to bind apiKeyEnv on provider "${row.provider}": ${bindErrorMessage}`,
        )
      }
    }

    await loadModels()
  }

  const unsetApiKey = async (ref: string): Promise<void> => {
    if (!remote?.credentials) throw new Error('Credentials remote is unavailable')
    const res = await remote.credentials.unset(ref)
    if (!res.ok) throw new Error(res.error.message)
    await loadModels()
  }

  const discoverModels = async (
    settingsNs: string,
    request: SettingsModelDiscoveryRequest,
  ): Promise<readonly SettingsDiscoveredModel[]> => {
    if (!remote?.llm) throw new Error('LLM remote is unavailable')
    const res = await remote.llm.discoverModels(settingsNs || 'llm-pi-ai', request)
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }

  const setDefaultModel = async (route: ApsisModelRouteConfigLike): Promise<void> => {
    if (disposed) throw new Error('Settings adapter is disposed')
    const provider = route.provider.trim()
    const model = route.model.trim()
    if (!provider || !model) {
      throw new Error('Default model provider and model are required')
    }
    const ops = [
      { op: 'set' as const, path: ['provider'] as const, value: provider },
      { op: 'set' as const, path: ['model'] as const, value: model },
      { op: 'unset' as const, path: ['reasoningEffort'] as const },
    ]
    const liveForm = agentDefaultModelForm ?? getForm<Record<string, unknown>>('agent-default-model')
    if (typeof liveForm?.mutate === 'function') {
      const accepted = await liveForm.mutate(ops)
      if (!accepted) throw new Error('Failed to update default model')
    } else if (remote?.settings) {
      const revision =
        liveForm?.getSnapshot?.().revision ?? latestNamespaces.get('agent-default-model')?.revision
      const res = await remote.settings.mutate('agent-default-model', ops, revision)
      if (!res.ok) throw new Error(res.error.message)
    } else {
      throw new Error('Default model settings form is unavailable')
    }
    latestCatalogDefault = { provider, model }
    if (!disposed) {
      modelsBox.update(prev => ({
        ...prev,
        defaultModel: { provider, model },
        defaultModelAvailable: true,
      }))
    }
    await getApsisClients().coreInfra?.refresh?.('core-infra')
    if (!disposed) {
      modelsBox.update(prev => ({ ...prev, auxiliarySlots: buildAuxiliarySlots() }))
      if (modelsLoadRequested) {
        await loadModels()
      }
    }
  }

  const setAuxiliarySlot = async (
    _slot: 'auxiliary' | 'organizer' | 'judge',
    route: ApsisModelRouteConfigLike,
  ): Promise<void> => {
    if (disposed) throw new Error('Settings adapter is disposed')
    const normalizedRoute = {
      provider: route.provider.trim(),
      model: route.model.trim(),
    }
    const ops = [
      { op: 'set' as const, path: ['auxiliaryModel'] as const, value: normalizedRoute },
      { op: 'unset' as const, path: ['organizerModel'] as const },
      { op: 'unset' as const, path: ['judgeModel'] as const },
    ]
    if (typeof coreInfraForm?.mutate === 'function') {
      const accepted = await coreInfraForm.mutate(ops)
      if (!accepted) throw new Error('Failed to update auxiliaryModel')
    } else if (remote?.settings) {
      const revision =
        coreInfraForm?.getSnapshot?.().revision ?? latestNamespaces.get('apsis-core-infra')?.revision
      const res = await remote.settings.mutate('apsis-core-infra', ops, revision)
      if (!res.ok) throw new Error(res.error.message)
    } else if (coreInfraForm) {
      const accepted = await coreInfraForm.set('auxiliaryModel', normalizedRoute)
      if (!accepted) throw new Error('Failed to update auxiliaryModel')
    } else {
      throw new Error('Core infra settings form is unavailable')
    }
    await getApsisClients().coreInfra?.refresh?.('core-infra')
    if (!disposed) {
      modelsBox.update(prev => ({ ...prev, auxiliarySlots: buildAuxiliarySlots() }))
    }
  }

  const refreshCatalog = async (): Promise<SettingsCatalogRefreshResult> => {
    if (disposed) throw new Error('Settings adapter is disposed')
    const resp = await trackedFetch(APSIS_LLM_PI_CATALOG_REFRESH_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    if (disposed) {
      return {
        ok: false,
        status: 'skipped',
        changedProviders: [],
        acceptedModels: 0,
        rejectedModels: 0,
      }
    }
    const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
    if (!resp.ok || !body) {
      const errMsg =
        typeof body?.error === 'string' ? body.error : `HTTP ${String(resp.status)}`
      throw new Error(errMsg)
    }
    const outcome = isRecord(body.outcome) ? body.outcome : {}
    const rawStatus = outcome.status
    const status: SettingsCatalogRefreshResult['status'] =
      rawStatus === 'updated' ||
      rawStatus === 'not-modified' ||
      rawStatus === 'skipped' ||
      rawStatus === 'error'
        ? rawStatus
        : body.ok === false
          ? 'error'
          : 'updated'
    const changedProviders = Array.isArray(outcome.changedProviders)
      ? outcome.changedProviders.filter((item): item is string => typeof item === 'string')
      : []
    const acceptedModels =
      typeof outcome.acceptedModels === 'number' && Number.isFinite(outcome.acceptedModels)
        ? outcome.acceptedModels
        : 0
    const rejectedModels =
      typeof outcome.rejectedModels === 'number' && Number.isFinite(outcome.rejectedModels)
        ? outcome.rejectedModels
        : 0
    const errorMsg =
      typeof outcome.error === 'string'
        ? outcome.error
        : typeof body.error === 'string'
          ? body.error
          : undefined

    if (!disposed) {
      await loadModels()
    }
    return {
      ok: body.ok !== false && status !== 'error',
      status,
      changedProviders,
      acceptedModels,
      rejectedModels,
      ...(errorMsg ? { error: errorMsg } : {}),
    }
  }

  const consumeEarlyAccountSnapForAttempt = (
    attemptId: string | null,
  ): AccountSnapshotLike | undefined => {
    if (!attemptId) return undefined
    const snap = earlyAccountSnapsByAttemptId.get(attemptId)
    earlyAccountSnapsByAttemptId.delete(attemptId)
    return snap
  }

  const startDeepSeekSignIn = async (): Promise<void> => {
    if (disposed) throw new Error('Settings adapter is disposed')
    const remoteAccount = remote?.account
    if (!remoteAccount?.startSignIn) {
      throw new Error('DeepSeek account sign-in is unavailable')
    }
    const isDesktop = isDesktopRuntimeForAccount()
    // Close any prior attempt's popup cleanly before opening a fresh attempt-bound popup.
    if (activeAccountAttempt) {
      activeAccountAttempt.cancelled = true
      closeAttemptPopup(activeAccountAttempt)
      activeAccountAttempt = null
    }
    let attemptPopup: Window | null = null
    if (!isDesktop && typeof window !== 'undefined' && typeof window.open === 'function') {
      attemptPopup = window.open('about:blank', '_blank')
      if (attemptPopup) {
        try {
          attemptPopup.opener = null
        } catch {
          // Ignore cross-origin opener restrictions
        }
      }
    }

    const mySeq = ++accountOpSeq
    signedOutAtOpSeq = 0
    const myAttempt: ActiveAccountSignInAttempt = {
      seq: mySeq,
      attemptId: null,
      popup: attemptPopup,
      popupNavigated: false,
      cancelled: false,
    }
    activeAccountAttempt = myAttempt
    modelsBox.update(prev => ({
      ...prev,
      deepSeekAccount: {
        ...(prev.deepSeekAccount ?? DEFAULT_DEEPSEEK_ACCOUNT_STATE),
        available: true,
        phase: 'waiting',
        authorizeUrl: null,
        attemptId: null,
        error: null,
      },
    }))

    const transport =
      typeof globalThis !== 'undefined'
        ? (globalThis as { readonly __DSH_TRANSPORT__?: { readonly streamBaseUrl?: string } })
            .__DSH_TRANSPORT__
        : undefined
    const origin =
      isDesktop && transport?.streamBaseUrl
        ? new URL(transport.streamBaseUrl).origin
        : typeof window !== 'undefined'
          ? window.location.origin
          : 'http://127.0.0.1'

    try {
      const res = await remoteAccount.startSignIn(
        buildAccountClientMetadata(),
        origin,
        isDesktop ? 'desktop' : 'web',
      )
      const returnedAttemptId = res.ok ? (res.value.attempt?.id ?? null) : null
      if (disposed || myAttempt.cancelled || activeAccountAttempt !== myAttempt) {
        // Only close THIS stale attempt's own popup — never touch a newer retry's popup.
        closeAttemptPopup(myAttempt)
        // P2-06: Upstream `deepseek-account` reuses an in-progress attempt when the user
        // immediately retries. Never cancel `returnedAttemptId` if a newer active attempt
        // has adopted it or is currently joining it in-flight.
        const adoptedOrJoiningByNewAttempt =
          !disposed &&
          activeAccountAttempt !== null &&
          !activeAccountAttempt.cancelled &&
          (activeAccountAttempt.attemptId === null ||
            (returnedAttemptId !== null && activeAccountAttempt.attemptId === returnedAttemptId))
        if (returnedAttemptId && !adoptedOrJoiningByNewAttempt) {
          void remoteAccount.cancelSignIn?.(returnedAttemptId).catch(() => {})
        }
        return
      }
      if (!res.ok) {
        closeAttemptPopup(myAttempt)
        activeAccountAttempt = null
        const errMsg = res.error.message || 'Sign-in failed'
        modelsBox.update(prev => ({
          ...prev,
          deepSeekAccount: {
            ...(prev.deepSeekAccount ?? DEFAULT_DEEPSEEK_ACCOUNT_STATE),
            available: true,
            phase: 'failed',
            error: errMsg,
          },
        }))
        throw new Error(errMsg)
      }
      myAttempt.attemptId = returnedAttemptId
      const bufferedEarly = consumeEarlyAccountSnapForAttempt(returnedAttemptId)
      const rpcSnap: AccountSnapshotLike = {
        ...latestAccountSnapshot,
        view: res.value,
        failed: false,
        loginFailed: false,
      }
      // P2-06: If a higher-ranked or terminal SSE event for this attemptId (e.g. `failed`,
      // `expired`, `credential-stored`, or `waiting-browser` with `authorizeUrl`) arrived before
      // the `startSignIn` RPC resolved, replay it without regressing terminal state back to `waiting`.
      if (bufferedEarly && accountSnapshotRank(bufferedEarly) > accountSnapshotRank(rpcSnap)) {
        applyAccountSnapshot(bufferedEarly)
      } else {
        applyAccountSnapshot(rpcSnap)
        if (
          bufferedEarly &&
          isTerminalAccountSnapshot(bufferedEarly) &&
          !isTerminalAccountSnapshot(rpcSnap)
        ) {
          applyAccountSnapshot(bufferedEarly)
        }
      }
    } catch (err) {
      if (disposed || myAttempt.cancelled || activeAccountAttempt !== myAttempt) {
        closeAttemptPopup(myAttempt)
        return
      }
      closeAttemptPopup(myAttempt)
      activeAccountAttempt = null
      const errMsg = err instanceof Error ? err.message : String(err)
      modelsBox.update(prev => ({
        ...prev,
        deepSeekAccount: {
          ...(prev.deepSeekAccount ?? DEFAULT_DEEPSEEK_ACCOUNT_STATE),
          available: true,
          phase: 'failed',
          error: errMsg,
        },
      }))
      throw err
    }
  }

  const cancelDeepSeekSignIn = async (): Promise<void> => {
    accountOpSeq += 1
    const attempt = activeAccountAttempt
    const attemptId = attempt?.attemptId ?? modelsBox.get().deepSeekAccount?.attemptId ?? null
    if (attempt) {
      attempt.cancelled = true
      closeAttemptPopup(attempt)
    }
    activeAccountAttempt = null
    if (attemptId) earlyAccountSnapsByAttemptId.delete(attemptId)

    let cancelReturnedView: AccountViewLike | undefined
    if (attemptId && remote?.account?.cancelSignIn) {
      const cancelRes = await remote.account.cancelSignIn(attemptId)
      if (!cancelRes.ok) {
        // P2-06: Respect cancel failure and re-sync from authoritative snapshot instead of faking idle.
        const freshSnap = getAccountUiService()?.getSnapshot?.() ?? latestAccountSnapshot
        if (!disposed) {
          modelsBox.update(prev => ({
            ...prev,
            deepSeekAccount: buildDeepSeekAccountState(
              freshSnap,
              prev.catalogGroups,
              prev.deepSeekAccount,
            ),
          }))
        }
        throw new Error(cancelRes.error.message || 'Failed to cancel sign-in')
      }
      if (isRecord(cancelRes.value) && typeof cancelRes.value.status === 'string') {
        cancelReturnedView = cancelRes.value as AccountViewLike
      }
    }

    if (!disposed) {
      // P2-06: Upstream `cancelSignIn` returns the settled `AccountView` — if the sign-in
      // was already `committing` and succeeded (`credential-stored`), reflect `signed-in` honestly!
      if (cancelReturnedView?.status === 'credential-stored') {
        applyAccountSnapshot({
          ...latestAccountSnapshot,
          view: cancelReturnedView,
          failed: false,
          loginFailed: false,
        })
        if (modelsLoadRequested) {
          void loadModels()
        }
        return
      }
      if (cancelReturnedView) {
        applyAccountSnapshot({
          ...latestAccountSnapshot,
          view: cancelReturnedView,
          failed: false,
          loginFailed: false,
        })
        return
      }
      modelsBox.update(prev => ({
        ...prev,
        deepSeekAccount: {
          ...(prev.deepSeekAccount ?? DEFAULT_DEEPSEEK_ACCOUNT_STATE),
          phase: prev.deepSeekAccount?.signedIn ? 'signed-in' : 'idle',
          authorizeUrl: null,
          attemptId: null,
          error: null,
        },
      }))
    }
  }

  const signOutDeepSeek = async (): Promise<void> => {
    if (disposed) throw new Error('Settings adapter is disposed')
    const remoteAccount = remote?.account
    if (!remoteAccount?.signOut) {
      throw new Error('DeepSeek account sign-out is unavailable')
    }
    if (activeAccountAttempt) {
      activeAccountAttempt.cancelled = true
      closeAttemptPopup(activeAccountAttempt)
      activeAccountAttempt = null
    }
    earlyAccountSnapsByAttemptId.clear()
    const myOp = ++accountOpSeq
    const res = await remoteAccount.signOut(buildAccountClientMetadata())
    if (!res.ok) {
      throw new Error(res.error.message || 'Sign-out failed')
    }
    if (myOp === accountOpSeq) {
      signedOutAtOpSeq = myOp
    }
    latestAccountSnapshot = {
      ...latestAccountSnapshot,
      view: { status: 'signed-out', attempt: null },
      details: undefined,
    }
    if (!disposed) {
      modelsBox.update(prev => ({
        ...prev,
        catalogGroups: prev.catalogGroups.filter(g => g.id !== 'deepseek-account'),
        providers: prev.providers.filter(p => p.provider !== 'deepseek-account'),
        deepSeekAccount: buildDeepSeekAccountState(latestAccountSnapshot, [], prev.deepSeekAccount),
      }))
      await loadModels()
    }
  }

  let remoteModelEventsBound = false
  let connectionGenBound = false
  let lastConnectionGenId: number | undefined
  const rebindRemoteModelEvents = (): void => {
    if (disposed) return
    if (!remoteModelEventsBound && typeof remote?.$on === 'function') {
      remoteModelEventsBound = true
      for (const eventName of [
        'llm/adapters-updated',
        'llm/models-updated',
        'settings/document-updated',
        'credentials/record-updated',
        'credentials/reference-updated',
      ]) {
        cleanups.push(
          remote.$on(eventName, () => {
            if (disposed || modelsBox.get().status === 'idle') return
            if (modelsLoadInFlight) {
              pendingModelsReload = true
            } else {
              void loadModels()
            }
          }),
        )
      }
    }
    if (!connectionGenBound) {
      const connection = softService<{
        readonly generation?: HostObservable<{ readonly id?: number } | null | undefined>
      }>(ctx, 'connection')
      if (connection?.generation && typeof connection.generation.subscribe === 'function') {
        connectionGenBound = true
        lastConnectionGenId = connection.generation.getSnapshot?.()?.id
        cleanups.push(
          connection.generation.subscribe(() => {
            if (disposed) return
            const nextId = connection.generation?.getSnapshot?.()?.id
            if (nextId === lastConnectionGenId) return
            lastConnectionGenId = nextId
            // P2-08 (Round 4/5): DSH settings revision counters reset to 0 on host restart.
            // Purge mutated caches & increment epoch, then publish `connectionGeneration`
            // atomically WITH the reloaded `providers` inside `loadModels()` (discarding any
            // in-flight pre-restart `loadModels()` whose captured `loadEpoch` no longer matches).
            lastMutatedRevisions.clear()
            lastMutatedNamespaces.clear()
            connectionGenEpoch += 1
            if (nextId !== undefined && modelsLoadRequested) {
              if (modelsLoadInFlight) {
                pendingModelsReload = true
              } else {
                void loadModels()
              }
            }
          }),
        )
      }
    }
    const needsInitialRemoteLoad = !hasLoadedModelsFromRemote && Boolean(remote?.llm && remote?.settings)
    const needsSessionCatalogLoad =
      !hasLoadedCatalogFromSession &&
      Boolean(remote?.llm && remote?.settings && typeof remote?.session?.modelCatalog === 'function')
    if (modelsLoadRequested && (needsInitialRemoteLoad || needsSessionCatalogLoad)) {
      if (modelsLoadInFlight) {
        pendingModelsReload = true
      } else {
        void loadModels()
      }
    }
  }
  rebindRemoteModelEvents()

  // -- Section 3: Web Search ------------------------------------------------

  const webForm = getForm<Partial<SettingsWebFormValues>>('apsis-web-providers')

  const buildWebState = (prevError: string | null = null): SettingsWebState => {
    const webClient = getApsisClients().webProviders
    const snap = webClient?.store.getSnapshot() ?? null
    const formSnap = webForm?.getSnapshot()
    const available = Boolean(webClient || (formSnap && formSnap.status !== 'unavailable'))
    return {
      available,
      status: available ? (snap || formSnap?.status === 'ready' ? 'ready' : 'loading') : 'ready',
      writable: Boolean(formSnap?.writable),
      error: prevError ?? snap?.lastError?.message ?? null,
      snapshot: snap,
      formValues: isRecord(formSnap?.value) ? (formSnap.value as Partial<SettingsWebFormValues>) : {},
    }
  }

  const webBox = createBox<SettingsWebState>(buildWebState())
  const syncWeb = (): void => {
    if (!disposed) webBox.set(buildWebState())
  }
  if (webForm) {
    cleanups.push(webForm.subscribe(syncWeb))
  }

  const postWebAction = async <R>(payload: Record<string, unknown>): Promise<R> => {
    const resp = await trackedFetch(APSIS_WEB_ACTIONS_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = (await resp.json().catch(() => null)) as
      | { readonly ok?: boolean; readonly result?: R; readonly error?: string }
      | null
    if (!resp.ok || body?.ok === false) {
      throw new Error(body?.error ?? `HTTP ${String(resp.status)}`)
    }
    await getApsisClients().webProviders?.refresh?.()
    return body?.result as R
  }

  // -- Section 3.5: Standalone Browser (`@apsis-ai/browser`) ----------------

  const browserForm = getForm<Record<string, unknown>>('apsis-browser')
  let latestBrowserSnapshot: SettingsBrowserSnapshotLike | null = null
  let browserEndpointDetected: boolean | null = null
  let browserSnapshotEpoch = 0
  let browserFormWasReady = browserForm?.getSnapshot()?.status === 'ready'

  const buildBrowserState = (
    statusOverride?: SettingsBrowserState['status'],
    errorOverride: string | null = null,
  ): SettingsBrowserState => {
    const formSnap = browserForm?.getSnapshot()
    const formReady = formSnap?.status === 'ready'
    const rawVal = formReady && isRecord(formSnap?.value) ? formSnap.value : undefined
    const available = formReady || latestBrowserSnapshot !== null || browserEndpointDetected === true
    return {
      available,
      status:
        statusOverride ??
        (available
          ? 'ready'
          : browserEndpointDetected === null
            ? 'idle'
            : 'ready'),
      writable: formReady && Boolean(formSnap?.writable),
      error: errorOverride ?? latestBrowserSnapshot?.error ?? null,
      snapshot: latestBrowserSnapshot,
      formValues: mergeBrowserForm(rawVal, formReady ? null : latestBrowserSnapshot),
    }
  }

  const browserBox = createBox<SettingsBrowserState>(buildBrowserState())
  const syncBrowser = (
    statusOverride?: SettingsBrowserState['status'],
    errorOverride: string | null = null,
  ): void => {
    if (!disposed) {
      browserBox.set(buildBrowserState(statusOverride, errorOverride))
    }
  }

  let boundBrowserTopicInfra: unknown = null
  let unsubBrowserTopic: (() => void) | null = null
  const rebindBrowserTopic = (): void => {
    if (disposed) return
    const infra = getApsisClients().coreInfra
    if (infra === boundBrowserTopicInfra) return
    unsubBrowserTopic?.()
    unsubBrowserTopic = null
    boundBrowserTopicInfra = infra ?? null
    if (infra && typeof infra.topicStore === 'function') {
      try {
        const topic = infra.topicStore<SettingsBrowserSnapshotLike>(
          APSIS_BROWSER_SSE_TOPIC,
          APSIS_BROWSER_SNAPSHOT_ENDPOINT,
        )
        const existing = normalizeBrowserSnapshot(topic.getSnapshot())
        if (existing) {
          browserSnapshotEpoch += 1
          latestBrowserSnapshot = existing
          browserEndpointDetected = true
          syncBrowser('ready', null)
        }
        unsubBrowserTopic = topic.subscribe(() => {
          if (disposed) return
          const next = normalizeBrowserSnapshot(topic.getSnapshot())
          if (next) {
            browserSnapshotEpoch += 1
            latestBrowserSnapshot = next
            browserEndpointDetected = true
            syncBrowser('ready', null)
          }
        })
      } catch {
        // Fall back to direct GET snapshot on refresh.
      }
    }
  }
  cleanups.push(() => {
    unsubBrowserTopic?.()
    unsubBrowserTopic = null
    boundBrowserTopicInfra = null
  })

  const refreshBrowser = async (): Promise<void> => {
    if (disposed) return
    rebindBrowserTopic()
    if (!resolveFetch()) {
      syncBrowser('ready', null)
      return
    }
    const startEpoch = ++browserSnapshotEpoch
    if (!latestBrowserSnapshot) {
      browserBox.update(prev => ({ ...prev, status: 'loading', error: null }))
    }
    try {
      const resp = await trackedFetch(APSIS_BROWSER_SNAPSHOT_ENDPOINT, { method: 'GET' })
      if (disposed || startEpoch !== browserSnapshotEpoch) return
      if (resp.status === 404 || resp.status === 503) {
        browserEndpointDetected = false
        latestBrowserSnapshot = null
        syncBrowser('ready', null)
        return
      }
      const body = (await resp.json().catch(() => null)) as unknown
      if (disposed || startEpoch !== browserSnapshotEpoch) return
      if (!resp.ok) {
        const errMsg =
          isRecord(body) && typeof body.error === 'string'
            ? body.error
            : `HTTP ${String(resp.status)}`
        syncBrowser('error', errMsg)
        return
      }
      const normalized = normalizeBrowserSnapshot(body)
      if (normalized) {
        latestBrowserSnapshot = normalized
        browserEndpointDetected = true
      }
      syncBrowser('ready', null)
    } catch (err) {
      if (disposed || isAbortError(err) || startEpoch !== browserSnapshotEpoch) return
      const msg = err instanceof Error ? err.message : String(err)
      syncBrowser('error', msg)
    }
  }

  if (browserForm) {
    cleanups.push(
      browserForm.subscribe(() => {
        if (disposed) return
        const nowReady = browserForm.getSnapshot()?.status === 'ready'
        const droppedFromReady = browserFormWasReady && !nowReady
        browserFormWasReady = nowReady
        syncBrowser()
        if (droppedFromReady) {
          void refreshBrowser()
        }
      }),
    )
  }

  const postBrowserAction = async (
    payload: Record<string, unknown>,
  ): Promise<{
    readonly ok: boolean
    readonly snapshot?: SettingsBrowserSnapshotLike
    readonly summary?: string
    readonly detail?: Record<string, unknown>
    readonly error?: string
  }> => {
    const postEpoch = ++browserSnapshotEpoch
    const resp = await trackedFetch(APSIS_BROWSER_ACTIONS_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
    if (!resp.ok || !body) {
      throw new Error(
        typeof body?.error === 'string' ? body.error : `HTTP ${String(resp.status)}`,
      )
    }
    const nextSnap = normalizeBrowserSnapshot(body.snapshot)
    if (nextSnap && !disposed && postEpoch === browserSnapshotEpoch) {
      latestBrowserSnapshot = nextSnap
      browserEndpointDetected = true
      syncBrowser('ready', null)
    }
    return {
      ok: body.ok === true,
      ...(nextSnap ? { snapshot: nextSnap } : {}),
      ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
      ...(isRecord(body.detail) ? { detail: body.detail } : {}),
      ...(typeof body.error === 'string' ? { error: body.error } : {}),
    }
  }

  // -- Section 4: Memory, Agent & Lounge Defaults ---------------------------

  const memoryForm = getForm<Record<string, unknown>>('apsis-memory')
  const agentProfileForm = getForm<Record<string, unknown>>('apsis-agent-profile')
  const groupChatForm = getForm<Record<string, unknown>>('apsis-group-chat')

  const buildMemoryState = (prevError: string | null = null): SettingsMemoryState => {
    const clients = getApsisClients()
    const memClient = clients.memory
    const coreClient = clients.coreInfra
    const snap = memClient?.store.getSnapshot() ?? null
    const coreSnap = coreClient?.store.getSnapshot() ?? null
    const agents = clients.agentProfile?.store.getSnapshot()?.profiles ?? []
    const memFormSnap = memoryForm?.getSnapshot()
    const coreFormSnap = coreInfraForm?.getSnapshot()
    const agentFormSnap = agentProfileForm?.getSnapshot()
    const groupFormSnap = groupChatForm?.getSnapshot()
    const available = Boolean(memClient || (memFormSnap && memFormSnap.status !== 'unavailable'))
    const compactionAvailable = Boolean(
      coreClient || (coreFormSnap && coreFormSnap.status !== 'unavailable'),
    )
    const rawMem = isRecord(memFormSnap?.value) ? memFormSnap.value : undefined
    const rawCore = isRecord(coreFormSnap?.value) ? coreFormSnap.value : undefined
    const rawAgent = isRecord(agentFormSnap?.value) ? agentFormSnap.value : undefined
    const rawGroup = isRecord(groupFormSnap?.value) ? groupFormSnap.value : undefined
    const rawCompactionRatio =
      rawCore && typeof rawCore.autoCompactionThresholdRatio === 'number'
        ? rawCore.autoCompactionThresholdRatio
        : coreSnap?.compaction?.autoThresholdRatio

    return {
      available,
      status: available ? (snap || memFormSnap?.status === 'ready' ? 'ready' : 'loading') : 'ready',
      writable: Boolean(memFormSnap?.writable),
      error: prevError ?? snap?.lastError?.message ?? null,
      snapshot: snap,
      agents,
      formValues: mergeMemoryForm(rawMem, snap),
      embeddingStatus: extractEmbeddingStatus(snap),
      memoryRootDir: snap?.memoryRootDir ?? '',
      externalIndexDir: snap?.externalIndexDir ?? '',
      compactionAvailable,
      compactionWritable: Boolean(coreFormSnap?.writable),
      autoCompactionThresholdRatio: clampCompactionThresholdRatio(rawCompactionRatio),
      agentDefaultsAvailable: Boolean(agentFormSnap && agentFormSnap.status !== 'unavailable'),
      agentDefaultsWritable: Boolean(agentFormSnap?.writable),
      agentDefaults: mergeAgentDefaults(rawAgent),
      groupDefaultsAvailable: Boolean(groupFormSnap && groupFormSnap.status !== 'unavailable'),
      groupDefaultsWritable: Boolean(groupFormSnap?.writable),
      groupDefaults: mergeGroupDefaults(rawGroup),
    }
  }

  const memoryBox = createBox<SettingsMemoryState>(buildMemoryState())
  const syncMemory = (): void => {
    if (!disposed) memoryBox.set(buildMemoryState())
  }
  if (memoryForm) cleanups.push(memoryForm.subscribe(syncMemory))
  if (agentProfileForm) cleanups.push(agentProfileForm.subscribe(syncMemory))
  if (groupChatForm) cleanups.push(groupChatForm.subscribe(syncMemory))

  // -- Section 5: Budget & Background Queue ---------------------------------

  const buildBudgetState = (
    prevRecords?: SettingsUsageRecordsPage,
    recordsLoading = false,
    recordsError: string | null = null,
  ): SettingsBudgetState => {
    const coreClient = getApsisClients().coreInfra
    const snap = coreClient?.store.getSnapshot() ?? null
    const formSnap = coreInfraForm?.getSnapshot()
    const raw = isRecord(formSnap?.value) ? formSnap.value : undefined
    const available = Boolean(coreClient || (formSnap && formSnap.status !== 'unavailable'))
    return {
      available,
      status: available ? (snap || formSnap?.status === 'ready' ? 'ready' : 'loading') : 'ready',
      writable: Boolean(formSnap?.writable),
      error: snap?.lastError?.message ?? null,
      snapshot: snap,
      formValues: mergeBudgetForm(raw, snap),
      recordsPage: prevRecords ?? EMPTY_USAGE_PAGE,
      recordsLoading,
      recordsError,
    }
  }

  let usageRecordsLoadSeq = 0
  const budgetBox = createBox<SettingsBudgetState>(buildBudgetState())
  const syncCoreInfra = (): void => {
    if (disposed) return
    const prev = budgetBox.get()
    const nextSnap = getApsisClients().coreInfra?.store.getSnapshot() ?? null
    const ledgerCleared = (nextSnap?.usage?.recordCount ?? 0) === 0
    let nextRecordsPage = prev.recordsPage
    let nextRecordsLoading = prev.recordsLoading
    if (
      ledgerCleared &&
      (prev.recordsPage.records.length > 0 ||
        prev.recordsPage.total > 0 ||
        prev.recordsPage.offset > 0 ||
        prev.recordsLoading)
    ) {
      usageRecordsLoadSeq += 1
      nextRecordsPage = {
        offset: 0,
        limit: prev.recordsPage.limit || 20,
        total: 0,
        records: [],
      }
      nextRecordsLoading = false
    }
    budgetBox.set(buildBudgetState(nextRecordsPage, nextRecordsLoading, prev.recordsError))
    modelsBox.update(m => ({ ...m, auxiliarySlots: buildAuxiliarySlots() }))
    syncMemory()
  }
  if (coreInfraForm) {
    cleanups.push(coreInfraForm.subscribe(syncCoreInfra))
  }

  // -- Section 8 (Step 5B): Triggers & Schedules ----------------------------

  const buildTriggersState = (
    statusOverride?: SettingsTriggersState['status'],
    busy = false,
    error: string | null = null,
  ): SettingsTriggersState => {
    const clients = getApsisClients()
    const triggersClient = clients.triggers
    const snap = triggersClient?.store.getSnapshot() ?? null
    const agentSnap = clients.agentProfile?.store.getSnapshot()
    const agents = agentSnap?.profiles ?? []
    const available = Boolean(triggersClient)
    return {
      status: statusOverride ?? (available ? (snap ? 'ready' : 'idle') : 'ready'),
      available,
      busy,
      error,
      snapshot: snap,
      agents,
      ...(agentSnap?.defaultAgentId ? { defaultAgentId: agentSnap.defaultAgentId } : {}),
      ...(agentSnap?.activeAgentId ? { activeAgentId: agentSnap.activeAgentId } : {}),
    }
  }

  const triggersBox = createBox<SettingsTriggersState>(buildTriggersState())
  const syncTriggers = (): void => {
    if (disposed) return
    const prev = triggersBox.get()
    const clients = getApsisClients()
    const snap = clients.triggers?.store.getSnapshot() ?? null
    const agentSnap = clients.agentProfile?.store.getSnapshot()
    const agents = agentSnap?.profiles ?? []
    const available = Boolean(clients.triggers)
    triggersBox.set({
      status: snap ? 'ready' : prev.status === 'loading' ? 'loading' : available ? prev.status : 'ready',
      available,
      busy: prev.busy,
      error: prev.error,
      snapshot: snap,
      agents,
      ...(agentSnap?.defaultAgentId ? { defaultAgentId: agentSnap.defaultAgentId } : {}),
      ...(agentSnap?.activeAgentId ? { activeAgentId: agentSnap.activeAgentId } : {}),
    })
  }

  // Dynamic Cordis service rebinding so hot-reloading backend Apsis plugins rebinds live snapshots cleanly.
  type DynamicSubEntry = { readonly client: unknown; readonly unsub: () => void }
  const dynamicClientSubs: Partial<
    Record<'webProviders' | 'memory' | 'coreInfra' | 'triggers' | 'agentProfile', DynamicSubEntry>
  > = {}

  const bindClientStore = (
    key: 'webProviders' | 'memory' | 'coreInfra' | 'triggers' | 'agentProfile',
    nextClient: { readonly store: { subscribe(listener: () => void): () => void } } | undefined,
    syncFn: () => void,
  ): void => {
    const prev = dynamicClientSubs[key]
    if (prev?.client === nextClient) return
    prev?.unsub()
    delete dynamicClientSubs[key]
    if (nextClient && !disposed) {
      const unsub = nextClient.store.subscribe(syncFn)
      dynamicClientSubs[key] = { client: nextClient, unsub }
    }
    syncFn()
  }

  const syncAgentProfile = (): void => {
    syncTriggers()
    syncMemory()
  }

  let syncSystemNavigationFlags: () => void = () => {}

  const rebindApsisClients = (): void => {
    if (disposed) return
    const clients = getApsisClients()
    bindClientStore('webProviders', clients.webProviders, syncWeb)
    bindClientStore('memory', clients.memory, syncMemory)
    bindClientStore('coreInfra', clients.coreInfra, syncCoreInfra)
    bindClientStore('triggers', clients.triggers, syncTriggers)
    bindClientStore('agentProfile', clients.agentProfile, syncAgentProfile)
    rebindBrowserTopic()
    rebindRemoteModelEvents()
    syncSystemNavigationFlags()
    if (!latestAccountSnapshot) {
      const freshSnap = getAccountUiService()?.getSnapshot?.()
      if (freshSnap) {
        applyAccountSnapshot(freshSnap)
      }
    }
  }

  rebindApsisClients()
  cleanups.push(() => {
    for (const key of Object.keys(dynamicClientSubs) as (keyof typeof dynamicClientSubs)[]) {
      dynamicClientSubs[key]?.unsub()
      delete dynamicClientSubs[key]
    }
  })

  try {
    const onFn = ctx.on
    if (typeof onFn === 'function') {
      const disposeServiceEvent = onFn.call(ctx, 'internal/service', () => {
        rebindApsisClients()
      })
      if (typeof disposeServiceEvent === 'function') {
        cleanups.push(disposeServiceEvent)
      }
    }
  } catch {
    // Ignore runtimes where `ctx.on('internal/service')` is unavailable or uninjected.
  }

  const loadUsageRecords = async (
    offset: number,
    limit = 20,
  ): Promise<SettingsUsageRecordsPage> => {
    const seq = ++usageRecordsLoadSeq
    const safeOffset = Math.max(0, Math.floor(offset))
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    budgetBox.update(prev => ({ ...prev, recordsLoading: true, recordsError: null }))
    try {
      const url = `${APSIS_USAGE_RECORDS_ENDPOINT}?offset=${String(safeOffset)}&limit=${String(safeLimit)}`
      const resp = await trackedFetch(url, { method: 'GET' })
      if (disposed || seq !== usageRecordsLoadSeq) return budgetBox.get().recordsPage
      const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
      if (disposed || seq !== usageRecordsLoadSeq) return budgetBox.get().recordsPage
      if (!resp.ok || !body) {
        throw new Error(
          typeof body?.error === 'string' ? body.error : `HTTP ${String(resp.status)}`,
        )
      }
      const page: SettingsUsageRecordsPage = {
        offset: typeof body.offset === 'number' ? body.offset : safeOffset,
        limit: typeof body.limit === 'number' ? body.limit : safeLimit,
        total: typeof body.total === 'number' ? body.total : 0,
        records: Array.isArray(body.records) ? (body.records as ApsisUsageRecordLike[]) : [],
      }
      budgetBox.update(prev => ({
        ...prev,
        recordsPage: page,
        recordsLoading: false,
        recordsError: null,
      }))
      return page
    } catch (err) {
      if (disposed || seq !== usageRecordsLoadSeq || isAbortError(err)) {
        return budgetBox.get().recordsPage
      }
      const msg = err instanceof Error ? err.message : String(err)
      budgetBox.update(prev => ({ ...prev, recordsLoading: false, recordsError: msg }))
      throw err
    }
  }

  // -- Section 6: Hotkeys (Electron Desktop Bridge + In-App Shortcuts) ------

  const desktopBridge =
    options.desktopBridge !== undefined ? options.desktopBridge : resolveWindowDesktopBridge()

  const buildHotkeysState = (
    desktopStatus: SettingsHotkeysState['desktopStatus'],
    desktopHotkey: ApsisDesktopHotkeyInfo | null,
    desktopError: string | null,
  ): SettingsHotkeysState => {
    const shortcutsAvailable = Boolean(shortcutsService)
    const configSnap = shortcutsService?.config?.getSnapshot()
    const catalog = shortcutsService?.catalog?.getSnapshot() ?? []
    const fixedCatalog = shortcutsService?.fixedCatalog?.getSnapshot() ?? []
    return {
      runtime: desktopBridge ? 'desktop' : (shortcutsService?.runtime ?? 'web'),
      platform: desktopBridge?.platform ?? shortcutsService?.platform ?? 'windows',
      desktopBridgeAvailable: desktopBridge !== null,
      desktopStatus,
      desktopHotkey,
      desktopError,
      shortcutsAvailable,
      shortcutsStatus: shortcutsAvailable ? (configSnap?.status ?? 'ready') : 'unavailable',
      catalog,
      fixedCatalog,
    }
  }

  const hotkeysBox = createBox<SettingsHotkeysState>(
    buildHotkeysState(desktopBridge ? 'idle' : 'ready', null, null),
  )

  const syncShortcuts = (): void => {
    if (disposed) return
    const prev = hotkeysBox.get()
    hotkeysBox.set(buildHotkeysState(prev.desktopStatus, prev.desktopHotkey, prev.desktopError))
  }
  if (shortcutsService?.catalog) cleanups.push(shortcutsService.catalog.subscribe(syncShortcuts))
  if (shortcutsService?.fixedCatalog) {
    cleanups.push(shortcutsService.fixedCatalog.subscribe(syncShortcuts))
  }
  if (shortcutsService?.config) cleanups.push(shortcutsService.config.subscribe(syncShortcuts))

  const refreshDesktopHotkey = async (): Promise<void> => {
    if (disposed || !desktopBridge) return
    hotkeysBox.update(prev => ({ ...prev, desktopStatus: 'loading', desktopError: null }))
    try {
      const info = await desktopBridge.getGlobalHotkey()
      if (disposed) return
      hotkeysBox.update(prev => ({
        ...prev,
        desktopStatus: 'ready',
        desktopHotkey: info,
        desktopError: null,
      }))
    } catch (err) {
      if (disposed) return
      hotkeysBox.update(prev => ({
        ...prev,
        desktopStatus: 'error',
        desktopError: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  // -- Section 7: Plugins, General Host Prefs & Escape Hatches --------------

  const conversationForm = getForm<Record<string, unknown>>('ui-conversation')
  const chatForm = getForm<Record<string, unknown>>('ui-chat')

  const readGeneralHostPrefs = (): SettingsGeneralHostPrefs => {
    const convSnap = conversationForm?.getSnapshot()
    const chatSnap = chatForm?.getSnapshot()
    const convVal = isRecord(convSnap?.value) ? convSnap.value : undefined
    const chatVal = isRecord(chatSnap?.value) ? chatSnap.value : undefined
    const devTools = configForms?.developerTools

    const busyEnter: SettingsBusyEnterBehavior | undefined =
      convVal?.busyEnter === 'steer' || convVal?.busyEnter === 'queue'
        ? convVal.busyEnter
        : undefined
    const linkOpening: SettingsLinkOpeningMode | undefined =
      chatVal?.linkOpening === 'new-tab' || chatVal?.linkOpening === 'sidebar'
        ? chatVal.linkOpening
        : undefined
    const transcriptView: SettingsTranscriptViewMode | undefined =
      chatVal?.transcriptView === 'compact' ||
      chatVal?.transcriptView === 'standard' ||
      chatVal?.transcriptView === 'detailed' ||
      chatVal?.transcriptView === 'verbose'
        ? chatVal.transcriptView
        : undefined
    const performanceUsage: SettingsPerformanceUsageMode | undefined =
      chatVal?.performanceUsage === 'compact' || chatVal?.performanceUsage === 'detailed'
        ? chatVal.performanceUsage
        : undefined

    return {
      ...(busyEnter ? { busyEnter } : {}),
      busyEnterWritable: Boolean(convSnap?.writable),
      ...(linkOpening ? { linkOpening } : {}),
      ...(transcriptView ? { transcriptView } : {}),
      ...(performanceUsage ? { performanceUsage } : {}),
      chatPrefsWritable: Boolean(chatSnap?.writable),
      ...(devTools ? { developerTools: Boolean(devTools.enabled.getSnapshot()) } : {}),
      developerToolsWritable: Boolean(devTools),
    }
  }

  const computeCanOpenPluginManager = (): boolean =>
    typeof softService<{ openList?: () => void }>(ctx, 'pluginNavigation')?.openList ===
      'function' || Boolean(options.canOpenWorkshopPanel?.('plugins'))

  const computeCanOpenClassicSettings = (): boolean =>
    typeof options.canOpenClassicSettings === 'function'
      ? options.canOpenClassicSettings()
      : typeof options.openClassicSettings === 'function'

  const pluginsBox = createBox<SettingsPluginsState>({
    status: 'idle',
    managementAvailable: Boolean(remote?.pluginManager),
    error: null,
    plugins: [],
    togglingIds: [],
    canOpenPluginManager: computeCanOpenPluginManager(),
    canOpenSettingsDocument:
      Boolean(remote?.settings?.openSettingsDocument) && remote?.$host?.isLoopback !== false,
    canOpenClassicSettings: computeCanOpenClassicSettings(),
    generalPrefs: readGeneralHostPrefs(),
    lspAutoStatus: 'idle',
    lspAutoAvailable: false,
    lspAutoSnapshot: null,
    lspAutoError: null,
  })

  syncSystemNavigationFlags = (): void => {
    if (disposed) return
    const nextCanOpenPluginManager = computeCanOpenPluginManager()
    const nextCanOpenClassicSettings = computeCanOpenClassicSettings()
    pluginsBox.update(prev =>
      prev.canOpenPluginManager === nextCanOpenPluginManager &&
      prev.canOpenClassicSettings === nextCanOpenClassicSettings
        ? prev
        : {
            ...prev,
            canOpenPluginManager: nextCanOpenPluginManager,
            canOpenClassicSettings: nextCanOpenClassicSettings,
          },
    )
  }
  syncSystemNavigationFlags()

  if (options.subscribeSlot) {
    const unsubMain = options.subscribeSlot('main', syncSystemNavigationFlags)
    if (typeof unsubMain === 'function') cleanups.push(unsubMain)
    const unsubSettings = options.subscribeSlot('sidebar.settings', syncSystemNavigationFlags)
    if (typeof unsubSettings === 'function') cleanups.push(unsubSettings)
  }

  let lspAutoLoadSeq = 0
  const loadLspAuto = async (): Promise<void> => {
    const seq = ++lspAutoLoadSeq
    pluginsBox.update(prev => ({ ...prev, lspAutoStatus: 'loading', lspAutoError: null }))
    try {
      const resp = await trackedFetch('/api/apsis/lsp-auto/snapshot', { method: 'GET' })
      if (disposed || seq !== lspAutoLoadSeq) return
      if (resp.status === 404) {
        pluginsBox.update(prev => ({
          ...prev,
          lspAutoStatus: 'ready',
          lspAutoAvailable: false,
          lspAutoSnapshot: null,
          lspAutoError: null,
        }))
        return
      }
      const body = (await resp.json().catch(() => null)) as {
        readonly available?: boolean
        readonly snapshot?: SettingsPluginsState['lspAutoSnapshot']
        readonly error?: string
      } | null
      if (disposed || seq !== lspAutoLoadSeq) return
      if (!resp.ok || !body) {
        throw new Error(
          typeof body?.error === 'string' ? body.error : `HTTP ${String(resp.status)}`,
        )
      }
      const available = Boolean(body.available && body.snapshot)
      pluginsBox.update(prev => ({
        ...prev,
        lspAutoStatus: 'ready',
        lspAutoAvailable: available,
        lspAutoSnapshot: available ? (body.snapshot ?? null) : null,
        lspAutoError: null,
      }))
    } catch (err) {
      if (disposed || seq !== lspAutoLoadSeq) return
      pluginsBox.update(prev => ({
        ...prev,
        lspAutoStatus: 'error',
        lspAutoError: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  const syncGeneralPrefs = (): void => {
    if (!disposed) {
      pluginsBox.update(prev => ({ ...prev, generalPrefs: readGeneralHostPrefs() }))
    }
  }
  if (conversationForm) cleanups.push(conversationForm.subscribe(syncGeneralPrefs))
  if (chatForm) cleanups.push(chatForm.subscribe(syncGeneralPrefs))
  if (configForms?.developerTools) {
    cleanups.push(configForms.developerTools.enabled.subscribe(syncGeneralPrefs))
  }

  interface RawPluginMetaSnapshot {
    readonly id: string
    readonly moduleName: string
    readonly titleRaw: unknown
    readonly descRaw: unknown
  }
  let cachedPluginMetaById = new Map<string, RawPluginMetaSnapshot>()

  relocalizePlugins = () => {
    if (cachedPluginMetaById.size === 0) return
    pluginsBox.update(prev => ({
      ...prev,
      plugins: prev.plugins.map(row => {
        const rawMeta = cachedPluginMetaById.get(row.id)
        if (!rawMeta) return row
        const title =
          resolveLocalizedMetaText(rawMeta.titleRaw, localeService) ??
          moduleShortName(rawMeta.moduleName)
        const description = resolveLocalizedMetaText(rawMeta.descRaw, localeService)
        return {
          ...row,
          title,
          ...(description ? { description } : { description: undefined }),
        }
      }),
    }))
  }

  let pluginsLoadSeq = 0
  const loadPlugins = async (): Promise<void> => {
    if (disposed) return
    const seq = ++pluginsLoadSeq
    pluginsBox.update(prev => ({ ...prev, status: 'loading', error: null }))
    try {
      if (remote?.pluginManager) {
        const res = await remote.pluginManager.listPlugins()
        if (disposed || seq !== pluginsLoadSeq) return
        if (!res.ok) throw new Error(res.error.message)
        const nextMeta = new Map<string, RawPluginMetaSnapshot>()
        const rows: SettingsPluginRow[] = res.value.map((item, idx) => {
          const entryId = nonEmptyString(item.entryId)
          const patchId = nonEmptyString(item.patchId)
          const rowId = entryId ?? patchId ?? `${item.moduleName}#${String(idx)}`
          nextMeta.set(rowId, {
            id: rowId,
            moduleName: item.moduleName,
            titleRaw: item.meta?.title,
            descRaw: item.meta?.description,
          })
          const title =
            resolveLocalizedMetaText(item.meta?.title, localeService) ??
            moduleShortName(item.moduleName)
          const description = resolveLocalizedMetaText(item.meta?.description, localeService)
          const isProtected =
            (entryId !== undefined && PROTECTED_UI_SHELL_PLUGIN_IDS.has(entryId)) ||
            (patchId !== undefined && PROTECTED_UI_SHELL_PLUGIN_IDS.has(patchId))
          return {
            id: rowId,
            ...(entryId ? { entryId } : {}),
            ...(patchId ? { patchId } : {}),
            moduleName: item.moduleName,
            title,
            ...(description ? { description } : {}),
            enabled: item.enabled !== false,
            phase: item.fiberPhase ?? null,
            ...(item.readOnlyReason ? { readOnlyReason: item.readOnlyReason } : {}),
            ...(item.diagnostic ? { diagnostic: item.diagnostic } : {}),
            ...(isProtected ? { isProtected: true } : {}),
          }
        })
        cachedPluginMetaById = nextMeta
        pluginsBox.update(prev => ({
          ...prev,
          status: 'ready',
          managementAvailable: true,
          error: null,
          plugins: rows,
          generalPrefs: readGeneralHostPrefs(),
        }))
        return
      }

      if (remote?.pluginInventory) {
        const res = await remote.pluginInventory.list()
        if (disposed || seq !== pluginsLoadSeq) return
        if (!res.ok) throw new Error(res.error.message)
        const nextMeta = new Map<string, RawPluginMetaSnapshot>()
        const rows: SettingsPluginRow[] = res.value.entries.map((item, idx) => {
          const entryId = nonEmptyString(item.entryId)
          const rowId = entryId ?? `${item.moduleName}#${String(idx)}`
          nextMeta.set(rowId, {
            id: rowId,
            moduleName: item.moduleName,
            titleRaw: item.meta?.title,
            descRaw: item.meta?.description,
          })
          const title =
            resolveLocalizedMetaText(item.meta?.title, localeService) ??
            moduleShortName(item.moduleName)
          const description = resolveLocalizedMetaText(item.meta?.description, localeService)
          const isProtected =
            entryId !== undefined && PROTECTED_UI_SHELL_PLUGIN_IDS.has(entryId)
          return {
            id: rowId,
            ...(entryId ? { entryId } : {}),
            moduleName: item.moduleName,
            title,
            ...(description ? { description } : {}),
            enabled: item.enabled !== false,
            phase: item.fiberPhase ?? null,
            ...(item.diagnostic ? { diagnostic: item.diagnostic } : {}),
            ...(isProtected ? { isProtected: true } : {}),
          }
        })
        cachedPluginMetaById = nextMeta
        pluginsBox.update(prev => ({
          ...prev,
          status: 'ready',
          managementAvailable: Boolean(res.value.managementAvailable),
          error: null,
          plugins: rows,
          generalPrefs: readGeneralHostPrefs(),
        }))
        return
      }

      pluginsBox.update(prev => ({
        ...prev,
        status: 'ready',
        managementAvailable: false,
        error: null,
        plugins: [],
      }))
    } catch (err) {
      if (disposed || seq !== pluginsLoadSeq) return
      pluginsBox.update(prev => ({
        ...prev,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  if (typeof remote?.$on === 'function') {
    cleanups.push(
      remote.$on('plugin-manager/changed', () => {
        if (!disposed && pluginsBox.get().status !== 'idle') {
          void loadPlugins()
        }
      }),
    )
  }

  // Trigger lightweight desktop hotkey read immediately when bridge exists.
  if (desktopBridge) {
    void refreshDesktopHotkey()
  }

  return {
    appearance: {
      appearanceStore,
      windowEnvironmentStore,
      weatherClient,
      searchCities: searchCuratedWeatherCities,
      findCity: findCuratedWeatherCity,
      locale: localeBox.observable,
      setLocale(id) {
        localeService?.setLocale?.(id)
        if (!localeService?.subscribe) {
          localeBox.update(prev => ({ ...prev, active: id }))
        }
      },
      motionLevel: motionBox.observable,
      setMotionLevel(level) {
        setGlobalMotionLevel(level)
      },
      uiMode: uiModeBox.observable,
      refreshUiMode,
      switchToNativeUi,
    },

    models: {
      state: modelsBox.observable,
      load: loadModels,
      saveProviderConfig,
      addCustomProvider,
      removeProviderConfig,
      setApiKey,
      unsetApiKey,
      discoverModels,
      setDefaultModel,
      setAuxiliarySlot,
      refreshCatalog,
      startDeepSeekSignIn,
      cancelDeepSeekSignIn,
      signOutDeepSeek,
    },

    web: {
      state: webBox.observable,
      async refresh() {
        rebindApsisClients()
        await getApsisClients().webProviders?.refresh?.()
        syncWeb()
      },
      async updateField(field, value) {
        if (!webForm) throw new Error('Web providers settings form is unavailable')
        const accepted = await webForm.set(field, value)
        if (!accepted) throw new Error(`Failed to update web field "${String(field)}"`)
        await getApsisClients().webProviders?.refresh?.()
      },
      async setCredential(ref, value) {
        const client = getApsisClients().webProviders
        if (typeof client?.setCredential === 'function') {
          await client.setCredential(ref, value)
          return
        }
        await postWebAction({ action: 'set_credential', ref, value })
      },
      async unsetCredential(ref) {
        const client = getApsisClients().webProviders
        if (typeof client?.unsetCredential === 'function') {
          await client.unsetCredential(ref)
          return
        }
        await postWebAction({ action: 'unset_credential', ref })
      },
      async probeRoute(llmProvider) {
        const client = getApsisClients().webProviders
        if (typeof client?.probeRoute === 'function') {
          return client.probeRoute(llmProvider)
        }
        return postWebAction<ApsisWebRouteResolutionLike>({
          action: 'probe_route',
          ...(llmProvider ? { llmProvider } : {}),
        })
      },
      async testSearch(opts) {
        const client = getApsisClients().webProviders
        if (typeof client?.testSearch === 'function') {
          return client.testSearch(opts)
        }
        return postWebAction<ApsisWebSearchTestResultLike>({
          action: 'test_search',
          ...(opts?.providerId ? { providerId: opts.providerId } : {}),
          ...(opts?.query ? { query: opts.query } : {}),
          ...(opts?.llmProvider ? { llmProvider: opts.llmProvider } : {}),
        })
      },
    },

    browser: {
      state: browserBox.observable,
      refresh: refreshBrowser,
      async updateField(field, value) {
        if (disposed) throw new Error('Settings adapter is disposed')
        if (!browserForm || browserForm.getSnapshot()?.status !== 'ready') {
          throw new Error('Browser settings form is unavailable')
        }
        const normalized = normalizeBrowserFieldValue(field, value)
        const accepted = await browserForm.set(field, normalized)
        if (!accepted) throw new Error(`Failed to update browser field "${String(field)}"`)
        if (!disposed) {
          await refreshBrowser()
        }
      },
      async updateFields(patch) {
        if (disposed) throw new Error('Settings adapter is disposed')
        const formSnap = browserForm?.getSnapshot()
        if (!browserForm || formSnap?.status !== 'ready') {
          throw new Error('Browser settings form is unavailable')
        }
        const normalizedEntries: Array<
          [keyof SettingsBrowserFormValues, SettingsBrowserFormValues[keyof SettingsBrowserFormValues]]
        > = []
        for (const [rawKey, rawVal] of Object.entries(patch)) {
          if (rawVal === undefined) continue
          const key = rawKey as keyof SettingsBrowserFormValues
          const norm = normalizeBrowserFieldValue(key, rawVal as never)
          normalizedEntries.push([key, norm])
        }
        if (normalizedEntries.length === 0) return
        const ops = normalizedEntries.map(([key, val]) => ({
          op: 'set' as const,
          path: [key] as const,
          value: val,
        }))
        if (typeof browserForm.mutate === 'function') {
          const accepted = await browserForm.mutate(ops)
          if (!accepted) throw new Error('Failed to update browser settings')
        } else if (remote?.settings) {
          const res = await remote.settings.mutate('apsis-browser', ops, formSnap.revision)
          if (!res.ok) throw new Error(res.error.message)
        } else {
          for (const [key, val] of normalizedEntries) {
            if (disposed) throw new Error('Settings adapter is disposed')
            const accepted = await browserForm.set(key, val)
            if (!accepted) throw new Error(`Failed to update browser field "${String(key)}"`)
          }
        }
        if (!disposed) {
          await refreshBrowser()
        }
      },
      async testRemoteCdp(cdpUrl): Promise<SettingsBrowserCdpTestResult> {
        if (disposed) throw new Error('Settings adapter is disposed')
        const trimmed = typeof cdpUrl === 'string' ? cdpUrl.trim() : undefined
        const res = await postBrowserAction({
          action: 'testRemoteCdp',
          ...(trimmed !== undefined ? { cdpUrl: trimmed } : {}),
        })
        const detail = res.detail
        return {
          ok: res.ok,
          ...(typeof detail?.browser === 'string' ? { browser: detail.browser } : {}),
          ...(typeof detail?.protocolVersion === 'string'
            ? { protocolVersion: detail.protocolVersion }
            : {}),
          ...(typeof detail?.targetsCount === 'number'
            ? { targetsCount: detail.targetsCount }
            : {}),
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.error ? { error: res.error } : {}),
        }
      },
      async closeBrowser() {
        if (disposed) throw new Error('Settings adapter is disposed')
        const res = await postBrowserAction({ action: 'close' })
        if (!res.ok) {
          throw new Error(res.error ?? 'Failed to close browser')
        }
      },
    },

    memory: {
      state: memoryBox.observable,
      async refresh() {
        rebindApsisClients()
        await Promise.allSettled([
          getApsisClients().memory?.refresh?.(),
          getApsisClients().coreInfra?.refresh?.('core-infra'),
        ])
        syncMemory()
      },
      async updateMemoryField(field, value) {
        if (!memoryForm) throw new Error('Memory settings form is unavailable')
        const accepted = await memoryForm.set(field, value)
        if (!accepted) throw new Error(`Failed to update memory field "${String(field)}"`)
        await getApsisClients().memory?.refresh?.()
      },
      async updateEmbeddingConfig(patch) {
        const entries = Object.entries(patch).filter(([, val]) => val !== undefined)
        if (entries.length === 0) return
        const ops = entries.map(([key, val]) => ({
          op: 'set' as const,
          path: ['embedding', key] as const,
          value: val,
        }))
        if (typeof memoryForm?.mutate === 'function') {
          // Mutate individual embedding sub-paths so editing mode/endpoint never clobbers a redacted apiKey.
          const accepted = await memoryForm.mutate(ops)
          if (!accepted) throw new Error('Failed to update embedding configuration')
        } else if (remote?.settings) {
          const revision = memoryForm?.getSnapshot?.().revision
          const res = await remote.settings.mutate('apsis-memory', ops, revision)
          if (!res.ok) throw new Error(res.error.message)
        } else {
          throw new Error(
            'Path-level mutation is unavailable for embedding settings; refusing to overwrite whole embedding object',
          )
        }
        await getApsisClients().memory?.refresh?.()
      },
      async updateCompactionThresholdRatio(ratio) {
        if (!coreInfraForm) throw new Error('Core infra settings form is unavailable')
        const clamped = clampCompactionThresholdRatio(ratio)
        const accepted = await coreInfraForm.set('autoCompactionThresholdRatio', clamped)
        if (!accepted) {
          throw new Error('Failed to update auto-compaction threshold ratio')
        }
        await getApsisClients().coreInfra?.refresh?.('core-infra')
        syncCoreInfra()
      },
      async updateAgentDefaultField(field, value) {
        if (!agentProfileForm) throw new Error('Agent profile settings form is unavailable')
        const accepted = await agentProfileForm.set(field, value)
        if (!accepted) throw new Error(`Failed to update agent field "${String(field)}"`)
        await getApsisClients().agentProfile?.refresh?.()
      },
      async updateGroupDefaultField(field, value) {
        if (!groupChatForm) throw new Error('Group chat settings form is unavailable')
        const accepted = await groupChatForm.set(field, value)
        if (!accepted) throw new Error(`Failed to update group field "${String(field)}"`)
        await getApsisClients().groupChat?.refresh?.()
      },
      async runDreaming(agentId) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.runDreaming === 'function') return client.runDreaming(agentId)
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({ action: 'run_dreaming', ...(agentId ? { agentId } : {}) })
        }
        throw new Error('Memory client does not support runDreaming')
      },
      async previewHistoricalSessions(opts) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.previewHistoricalSessions === 'function') {
          return client.previewHistoricalSessions(opts)
        }
        if (typeof client.invokeAction === 'function') {
          const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
          return client.invokeAction(
            { action: 'preview_historical_sessions', ...normalized },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support previewHistoricalSessions')
      },
      async consolidateHistoricalSessions(opts) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.consolidateHistoricalSessions === 'function') {
          return client.consolidateHistoricalSessions(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({ action: 'consolidate_historical_sessions', ...(opts ?? {}) })
        }
        throw new Error('Memory client does not support consolidateHistoricalSessions')
      },
      async readDiagnosticTraces(opts) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.readDiagnosticTraces === 'function') {
          return client.readDiagnosticTraces(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction(
            { action: 'read_diagnostic_traces', ...(opts ?? {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support readDiagnosticTraces')
      },
      async exportBundle(opts) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.exportBundle === 'function') return client.exportBundle(opts)
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({ action: 'export_bundle', ...opts }, { skipRefresh: true })
        }
        throw new Error('Memory client does not support exportBundle')
      },
      async importBundle(opts) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.importBundle === 'function') return client.importBundle(opts)
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({ action: 'import_bundle', ...opts })
        }
        throw new Error('Memory client does not support importBundle')
      },
      async listTombstones(opts) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.listTombstones === 'function') return client.listTombstones(opts)
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction(
            { action: 'list_tombstones', ...(opts ?? {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support listTombstones')
      },
      async readFile(relPath, agentId) {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.readMemoryFile === 'function') return client.readMemoryFile(relPath, agentId)
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction(
            { action: 'read_memory_file', relPath, ...(agentId ? { agentId } : {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support readMemoryFile')
      },
      async clearLastError() {
        const client = getApsisClients().memory
        if (!client) throw new Error('Memory service is unavailable')
        if (typeof client.clearLastError === 'function') return client.clearLastError()
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({ action: 'clear_last_error' })
        }
        throw new Error('Memory client does not support clearLastError')
      },
    },

    triggers: {
      state: triggersBox.observable,
      async refresh() {
        rebindApsisClients()
        const client = getApsisClients().triggers
        if (!client) {
          syncTriggers()
          return
        }
        triggersBox.update(prev => ({ ...prev, status: 'loading', error: null }))
        try {
          await client.refresh?.()
          if (!disposed) {
            triggersBox.set(buildTriggersState('ready', false, null))
          }
        } catch (err) {
          if (!disposed) {
            triggersBox.set(
              buildTriggersState('error', false, err instanceof Error ? err.message : String(err)),
            )
          }
        }
      },
      async setGlobalPaused(paused) {
        const client = getApsisClients().triggers
        if (!client?.setGlobalPaused) throw new Error('Triggers service unavailable')
        triggersBox.update(prev => ({ ...prev, busy: true, error: null }))
        try {
          await client.setGlobalPaused(paused)
          syncTriggers()
        } finally {
          if (!disposed) triggersBox.update(prev => ({ ...prev, busy: false }))
        }
      },
      async setMaxConcurrency(maxConcurrency) {
        const client = getApsisClients().triggers
        if (!client?.setMaxConcurrency) throw new Error('Triggers service unavailable')
        triggersBox.update(prev => ({ ...prev, busy: true, error: null }))
        try {
          await client.setMaxConcurrency(maxConcurrency)
          syncTriggers()
        } finally {
          if (!disposed) triggersBox.update(prev => ({ ...prev, busy: false }))
        }
      },
      async createRule(rule: ApsisTriggerRuleDraftInput) {
        const client = getApsisClients().triggers
        if (!client?.createRule) throw new Error('Triggers service unavailable')
        triggersBox.update(prev => ({ ...prev, busy: true, error: null }))
        try {
          await client.createRule(rule)
          syncTriggers()
        } finally {
          if (!disposed) triggersBox.update(prev => ({ ...prev, busy: false }))
        }
      },
      async updateRule(ruleId, patch) {
        const client = getApsisClients().triggers
        if (!client?.updateRule) throw new Error('Triggers service unavailable')
        triggersBox.update(prev => ({ ...prev, busy: true, error: null }))
        try {
          await client.updateRule(ruleId, patch)
          syncTriggers()
        } finally {
          if (!disposed) triggersBox.update(prev => ({ ...prev, busy: false }))
        }
      },
      async toggleRule(ruleId, enabled) {
        const client = getApsisClients().triggers
        if (!client?.toggleRule) throw new Error('Triggers service unavailable')
        triggersBox.update(prev => ({ ...prev, busy: true, error: null }))
        try {
          await client.toggleRule(ruleId, enabled)
          syncTriggers()
        } finally {
          if (!disposed) triggersBox.update(prev => ({ ...prev, busy: false }))
        }
      },
      async deleteRule(ruleId) {
        const client = getApsisClients().triggers
        if (!client?.deleteRule) throw new Error('Triggers service unavailable')
        triggersBox.update(prev => ({ ...prev, busy: true, error: null }))
        try {
          await client.deleteRule(ruleId)
          syncTriggers()
        } finally {
          if (!disposed) triggersBox.update(prev => ({ ...prev, busy: false }))
        }
      },
      async runNow(ruleId) {
        const client = getApsisClients().triggers
        if (!client?.runNow) throw new Error('Triggers service unavailable')
        await client.runNow(ruleId)
        syncTriggers()
      },
      async revealWebhookToken(ruleId) {
        const client = getApsisClients().triggers
        if (!client?.revealWebhookToken) throw new Error('Triggers service unavailable')
        const res = await client.revealWebhookToken(ruleId)
        return res.token
      },
      async rotateWebhookToken(ruleId) {
        const client = getApsisClients().triggers
        if (!client?.rotateWebhookToken) throw new Error('Triggers service unavailable')
        const res = await client.rotateWebhookToken(ruleId)
        syncTriggers()
        return res.token
      },
    },

    budget: {
      state: budgetBox.observable,
      async refresh() {
        rebindApsisClients()
        await getApsisClients().coreInfra?.refresh?.('core-infra')
        syncCoreInfra()
      },
      loadUsageRecords,
      async updateBudgetField(field, value) {
        if (!coreInfraForm) throw new Error('Core infra settings form is unavailable')
        const accepted = await coreInfraForm.set(field, value)
        if (!accepted) throw new Error(`Failed to update budget field "${String(field)}"`)
        await getApsisClients().coreInfra?.refresh?.('core-infra')
      },
    },

    hotkeys: {
      state: hotkeysBox.observable,
      refreshDesktopHotkey,
      async setGlobalHotkey(next) {
        if (!desktopBridge) {
          return {
            ok: false,
            hotkey: null,
            registered: false,
            defaultHotkey: 'Alt+Shift+S',
            overriddenByFlag: false,
            platform: hotkeysBox.get().platform,
            error: 'Desktop bridge unavailable',
          }
        }
        const res = await desktopBridge.setGlobalHotkey(next)
        if (!disposed) {
          hotkeysBox.update(prev => ({
            ...prev,
            desktopStatus: 'ready',
            desktopHotkey: res,
            desktopError: res.ok ? null : (res.error ?? 'Failed to set global hotkey'),
          }))
        }
        return res
      },
      async resetGlobalHotkey() {
        if (!desktopBridge) {
          return {
            ok: false,
            hotkey: null,
            registered: false,
            defaultHotkey: 'Alt+Shift+S',
            overriddenByFlag: false,
            platform: hotkeysBox.get().platform,
            error: 'Desktop bridge unavailable',
          }
        }
        const res = await desktopBridge.resetGlobalHotkey()
        if (!disposed) {
          hotkeysBox.update(prev => ({
            ...prev,
            desktopStatus: 'ready',
            desktopHotkey: res,
            desktopError: res.ok ? null : (res.error ?? 'Failed to reset global hotkey'),
          }))
        }
        return res
      },
      describeBinding(binding) {
        if (typeof shortcutsService?.describeBinding === 'function') {
          const res = shortcutsService.describeBinding(binding)
          return { keys: res.keys, issue: res.issue, conflicts: res.conflicts }
        }
        return { keys: [], issue: null, conflicts: [] }
      },
      async setShortcutBinding(commandId, binding) {
        if (typeof shortcutsService?.edit !== 'function' || !shortcutsService.config) {
          return { status: 'unavailable' }
        }
        const revision = shortcutsService.config.getSnapshot().revision
        return shortcutsService.edit({ type: 'set', id: commandId, binding }, revision)
      },
      async resetShortcutBinding(commandId) {
        if (typeof shortcutsService?.edit !== 'function' || !shortcutsService.config) {
          return { status: 'unavailable' }
        }
        const revision = shortcutsService.config.getSnapshot().revision
        return shortcutsService.edit({ type: 'reset', id: commandId }, revision)
      },
      async resetAllShortcuts() {
        if (typeof shortcutsService?.edit !== 'function' || !shortcutsService.config) {
          return { status: 'unavailable' }
        }
        const revision = shortcutsService.config.getSnapshot().revision
        return shortcutsService.edit({ type: 'reset-all' }, revision)
      },
      async setRecording(active) {
        if (typeof shortcutsService?.recording === 'function') {
          await shortcutsService.recording(active)
        }
      },
    },

    plugins: {
      state: pluginsBox.observable,
      load: loadPlugins,
      loadLspAuto,
      async setPluginEnabled(entryId, enabled) {
        if (!remote?.pluginManager) throw new Error('Plugin manager remote is unavailable')
        pluginsBox.update(prev => ({
          ...prev,
          togglingIds: prev.togglingIds.includes(entryId)
            ? prev.togglingIds
            : [...prev.togglingIds, entryId],
        }))
        try {
          const res = await remote.pluginManager.setPluginEnabled(entryId, enabled)
          if (!res.ok) throw new Error(res.error.message)
          await loadPlugins()
        } finally {
          if (!disposed) {
            pluginsBox.update(prev => ({
              ...prev,
              togglingIds: prev.togglingIds.filter(id => id !== entryId),
            }))
          }
        }
      },
      openPluginManager() {
        const nav = softService<{ openList?: () => void }>(ctx, 'pluginNavigation')
        if (typeof nav?.openList === 'function') {
          nav.openList()
          return
        }
        options.openWorkshopPanel?.('plugins')
      },
      async setBusyEnter(value) {
        if (!conversationForm) throw new Error('Conversation settings form is unavailable')
        const accepted = await conversationForm.set('busyEnter', value)
        if (!accepted) throw new Error('Failed to update Enter behavior')
      },
      async setLinkOpening(value) {
        if (!chatForm) throw new Error('Chat settings form is unavailable')
        const accepted = await chatForm.set('linkOpening', value)
        if (!accepted) throw new Error('Failed to update link opening preference')
      },
      async setTranscriptView(value) {
        if (!chatForm) throw new Error('Chat settings form is unavailable')
        const accepted = await chatForm.set('transcriptView', value)
        if (!accepted) throw new Error('Failed to update transcript density')
      },
      async setPerformanceUsage(value) {
        if (!chatForm) throw new Error('Chat settings form is unavailable')
        const accepted = await chatForm.set('performanceUsage', value)
        if (!accepted) throw new Error('Failed to update performance usage detail')
      },
      async setDeveloperTools(enabled) {
        if (!configForms?.developerTools) throw new Error('Developer tools toggle is unavailable')
        await configForms.developerTools.setEnabled(enabled)
      },
      async openSettingsDocument() {
        if (!remote?.settings?.openSettingsDocument) {
          throw new Error('Opening settings document is unavailable')
        }
        const res = await remote.settings.openSettingsDocument()
        if (!res.ok) throw new Error(res.error.message)
      },
      openClassicSettings() {
        options.openClassicSettings?.()
      },
    },

    mcp: mcpAdapter,

    ...(options.openMemoryPage ? { openMemoryPage: options.openMemoryPage } : {}),
    ...(options.openSession ? { openSession: options.openSession } : {}),

    dispose() {
      if (disposed) return
      disposed = true
      try {
        adapterAbort.abort()
      } catch {
        // Ignore abort errors.
      }
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          cleanups[i]!()
        } catch {
          // Ignore cleanup errors during teardown.
        }
      }
      cleanups.length = 0
      cachedPluginMetaById.clear()
      localeBox.clear()
      motionBox.clear()
      uiModeBox.clear()
      modelsBox.clear()
      webBox.clear()
      browserBox.clear()
      memoryBox.clear()
      triggersBox.clear()
      budgetBox.clear()
      hotkeysBox.clear()
      pluginsBox.clear()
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
    defaultModelAvailable: true,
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
      requestTimeoutMs: 55000,
      geminiGroundingEnabled: true,
      geminiModel: '',
      openaiWebSearchEnabled: true,
      openaiModel: '',
      openaiSearchContextSize: 'medium',
      claudeWebSearchEnabled: true,
      claudeModel: '',
      claudeMaxUses: 0,
      openrouterOnlineEnabled: true,
      openrouterModel: '',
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
    agentDefaultsAvailable: true,
    agentDefaultsWritable: true,
    agentDefaults: { ...DEFAULT_AGENT_DEFAULTS },
    groupDefaultsAvailable: true,
    groupDefaultsWritable: true,
    groupDefaults: { ...DEFAULT_GROUP_DEFAULTS },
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
    formValues: { ...DEFAULT_BUDGET_FORM },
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
      busyEnter: 'queue',
      busyEnterWritable: true,
      linkOpening: 'sidebar',
      transcriptView: 'detailed',
      performanceUsage: 'detailed',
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
      findCity: findCuratedWeatherCity,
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
        const id = providerId.trim()
        if (!id) throw new Error('Provider ID is required')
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
      async probeRoute(llmProvider) {
        return {
          requestedProvider: 'apsis-auto',
          llmProvider: llmProvider ?? 'google',
          resolvedProviderId: 'gemini-grounding',
          kind: 'model-grounding',
          reason: 'Mock route probe succeeded',
        }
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
      async updateFields(patch) {
        const normalizedPatch: Partial<Record<keyof SettingsBrowserFormValues, unknown>> = {}
        for (const [rawKey, rawVal] of Object.entries(patch)) {
          if (rawVal === undefined) continue
          const key = rawKey as keyof SettingsBrowserFormValues
          normalizedPatch[key] = normalizeBrowserFieldValue(key, rawVal as never)
        }
        if (Object.keys(normalizedPatch).length === 0) return
        browserBox.update(prev => {
          const nextForm: SettingsBrowserFormValues = {
            ...prev.formValues,
            ...(normalizedPatch as Partial<SettingsBrowserFormValues>),
          }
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
      async updateAgentDefaultField(field, value) {
        memoryBox.update(prev => ({
          ...prev,
          agentDefaults: { ...prev.agentDefaults, [field]: value },
        }))
      },
      async updateGroupDefaultField(field, value) {
        memoryBox.update(prev => ({
          ...prev,
          groupDefaults: { ...prev.groupDefaults, [field]: value },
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
      async updateBudgetField(field, value) {
        budgetBox.update(prev => ({
          ...prev,
          formValues: { ...prev.formValues, [field]: value },
          snapshot: prev.snapshot
            ? {
                ...prev.snapshot,
                usage: prev.snapshot.usage
                  ? {
                      ...prev.snapshot.usage,
                      ...(field === 'dailyBackgroundTokenBudget'
                        ? { dailyTokenBudget: value }
                        : {}),
                      ...(field === 'dailyForegroundTokenBudget'
                        ? { dailyForegroundTokenBudget: value }
                        : {}),
                    }
                  : prev.snapshot.usage,
              }
            : prev.snapshot,
        }))
      },
    },

    hotkeys: {
      state: hotkeysBox.observable,
      async refreshDesktopHotkey() {
        hotkeysBox.update(prev => ({ ...prev, desktopStatus: 'ready', desktopError: null }))
      },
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
      async setBusyEnter(value) {
        pluginsBox.update(prev => ({
          ...prev,
          generalPrefs: { ...prev.generalPrefs, busyEnter: value },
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
      async setPerformanceUsage(value) {
        pluginsBox.update(prev => ({
          ...prev,
          generalPrefs: { ...prev.generalPrefs, performanceUsage: value },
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
