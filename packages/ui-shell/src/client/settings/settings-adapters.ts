import {
  readApsisClients,
  type ApsisCoreInfraSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisModelRouteConfigLike,
  type ApsisTriggerRuleDraftInput,
  type ApsisTriggersSnapshotLike,
  type ApsisUsageRecordLike,
  type ApsisWebProvidersSnapshotLike,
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
  type LiveMcpContextLike,
} from './mcp-adapter.js'
import {
  createWeatherClient,
  searchCuratedWeatherCities,
} from './weather-client.js'
import type {
  ApsisAppearanceStore,
  ApsisDesktopBridgeLike,
  ApsisDesktopHotkeyInfo,
  ApsisSettingsAdapter,
  ApsisThemeMirrorLike,
  ApsisWeatherClient,
  SettingsBrowserCdpTestResult,
  SettingsBrowserFormValues,
  SettingsBrowserSnapshotLike,
  SettingsBrowserState,
  SettingsBudgetState,
  SettingsCatalogRefreshResult,
  SettingsDeepSeekAccountPhase,
  SettingsDeepSeekAccountState,
  SettingsDefaultModelSelection,
  SettingsDiscoveredModel,
  SettingsGeneralHostPrefs,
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

export const DEFAULT_DEEPSEEK_ACCOUNT_STATE: SettingsDeepSeekAccountState = Object.freeze({
  available: false,
  signedIn: false,
  phase: 'idle',
  authorizeUrl: null,
  attemptId: null,
  profileName: null,
  profileContact: null,
  error: null,
})

export const DEFAULT_BROWSER_FORM: SettingsBrowserFormValues = Object.freeze({
  enabled: true,
  defaultHeadless: true,
  idleTimeoutMinutes: 15,
  viewportWidth: 1280,
  viewportHeight: 800,
  executablePath: '',
  customCdpUrl: '',
})

export const DEFAULT_PROTOCOL_CHOICES: readonly string[] = Object.freeze([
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

export const DEFAULT_MEMORY_FORM: SettingsMemoryFormValues = Object.freeze({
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

export const DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO = 0.3
export const MIN_AUTO_COMPACTION_THRESHOLD_RATIO = 0.15
export const MAX_AUTO_COMPACTION_THRESHOLD_RATIO = 0.85

export function clampCompactionThresholdRatio(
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

export const EMPTY_USAGE_PAGE: SettingsUsageRecordsPage = Object.freeze({
  offset: 0,
  limit: 20,
  total: 0,
  records: Object.freeze([]),
})

/** Reserved object property and Cordis Loader expression keys forbidden in provider IDs and headers (`D4B-01`). */
export const FORBIDDEN_PROVIDER_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__jsExpr',
])

const FORBIDDEN_PROVIDER_OBJECT_KEYS_LOWER: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__jsexpr',
])

/** Valid slug for user-defined custom provider routes (mirrors `@apsis-ai/llm-pi`). */
export const CUSTOM_PROVIDER_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/

const FORBIDDEN_PROVIDER_HEADER_VALUE_RE =
  /(?:__jsExpr|__proto__|["'](?:constructor|prototype)["']|(?:\.|\[)\s*(?:constructor|prototype)\b|\b(?:constructor|prototype)\s*(?:\.|\[))/i

const INVALID_PROVIDER_HEADER_NAME_RE = /[\r\n:\s\x00-\x1f\x7f]/

export function isForbiddenProviderObjectKey(key: string): boolean {
  const trimmed = key.trim()
  return (
    FORBIDDEN_PROVIDER_OBJECT_KEYS.has(key) ||
    FORBIDDEN_PROVIDER_OBJECT_KEYS.has(trimmed) ||
    FORBIDDEN_PROVIDER_OBJECT_KEYS_LOWER.has(trimmed.toLowerCase())
  )
}

export function isForbiddenProviderHeaderValue(value: unknown): boolean {
  if (typeof value !== 'string') return true
  const trimmed = value.trim()
  if (FORBIDDEN_PROVIDER_OBJECT_KEYS_LOWER.has(trimmed.toLowerCase())) return true
  return FORBIDDEN_PROVIDER_HEADER_VALUE_RE.test(trimmed)
}

export function validateCustomProviderId(
  rawId: string,
): { readonly ok: true; readonly id: string } | { readonly ok: false; readonly message: string } {
  const id = rawId.trim()
  if (!id) {
    return { ok: false, message: 'Provider ID is required' }
  }
  if (isForbiddenProviderObjectKey(id)) {
    return { ok: false, message: `Provider ID "${id}" is a forbidden reserved key` }
  }
  if (!CUSTOM_PROVIDER_ID_PATTERN.test(id)) {
    return {
      ok: false,
      message: `Provider ID "${id}" must match letters, digits, ".", "_", or "-" (max 64 chars)`,
    }
  }
  return { ok: true, id }
}

export function sanitizeProviderHeaders(
  headers: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('Provider headers must be a key-value map')
  }
  const sanitized = Object.create(null) as Record<string, string>
  for (const key of Object.getOwnPropertyNames(headers)) {
    const trimmedKey = key.trim()
    if (!trimmedKey || INVALID_PROVIDER_HEADER_NAME_RE.test(trimmedKey)) {
      throw new Error(`Invalid provider header name "${key}"`)
    }
    if (isForbiddenProviderObjectKey(key) || isForbiddenProviderObjectKey(trimmedKey)) {
      throw new Error(`Provider header name "${key}" is a forbidden reserved key`)
    }
    const rawVal = headers[key]
    if (typeof rawVal !== 'string') {
      throw new Error(`Provider header "${key}" value must be a string`)
    }
    if (/[\r\n\x00]/.test(rawVal) || isForbiddenProviderHeaderValue(rawVal)) {
      throw new Error(
        `Provider header "${key}" contains a forbidden reserved expression or control character`,
      )
    }
    Object.defineProperty(sanitized, trimmedKey, {
      value: rawVal,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return sanitized
}

export class SettingsMutationError extends Error {
  readonly code?: string
  readonly conflict?: boolean
  readonly boundByOtherWindow?: boolean

  constructor(
    message: string,
    meta?: {
      readonly code?: string
      readonly conflict?: boolean
      readonly boundByOtherWindow?: boolean
    },
  ) {
    super(message)
    this.name = 'SettingsMutationError'
    if (meta?.code !== undefined) this.code = meta.code
    if (meta?.conflict !== undefined) this.conflict = meta.conflict
    if (meta?.boundByOtherWindow !== undefined) {
      this.boundByOtherWindow = meta.boundByOtherWindow
    }
  }
}

function isSettingsConflictFailure(code: string | undefined, message: string): boolean {
  if (code === 'settings/conflict' || code === 'CONFLICT') return true
  return /\b409\b|conflict|revision\s*(?:mismatch|conflict)|stale\s*revision/iu.test(message)
}

function anyProviderBindsCredentialRef(
  nsValue: unknown,
  ref: string,
): boolean {
  if (!isRecord(nsValue)) return false
  if (typeof nsValue.apiKeyEnv === 'string' && nsValue.apiKeyEnv.trim() === ref) return true
  if (isRecord(nsValue.providers)) {
    for (const profile of Object.values(nsValue.providers)) {
      if (isRecord(profile) && typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv.trim() === ref) {
        return true
      }
    }
  }
  return false
}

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

export function normalizeBrowserFieldValue<K extends keyof SettingsBrowserFormValues>(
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
  readonly models?: {
    catalog(): Promise<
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
    get models() {
      return readSub('models')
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

  const isFormEditable = (snap: ConfigFormSnapshotLike<unknown> | undefined): boolean =>
    Boolean(snap && snap.status === 'ready' && snap.writable)

  const readDefaultModelWritable = (): boolean => {
    const formSnap = agentDefaultModelForm?.getSnapshot()
    if (formSnap) {
      return isFormEditable(formSnap)
    }
    return Boolean(remote?.settings && latestNamespaces.has('agent-default-model'))
  }

  const buildAuxiliarySlots = (): SettingsModelsState['auxiliarySlots'] => {
    const snap = getApsisClients().coreInfra?.store.getSnapshot() ?? null
    const formSnap = coreInfraForm?.getSnapshot()
    const formAvailable = coreInfraForm ? formSnap?.status !== 'unavailable' : Boolean(snap)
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
      available: formAvailable,
      writable: isFormEditable(formSnap),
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
  let hasLoadedCatalogFromModels = false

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
        remote.models?.catalog
          ? remote.models.catalog().catch(() => null)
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
        hasLoadedCatalogFromModels = true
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
        catalogLoaded: hasLoadedCatalogFromModels,
        lastMutatedRevisions: Object.fromEntries(lastMutatedRevisions),
        connectionGeneration: loadEpoch,
        defaultModel: readDefaultModelSelection(),
        defaultModelWritable: readDefaultModelWritable(),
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
    if (isForbiddenProviderObjectKey(providerId)) {
      throw new Error(`Provider ID "${providerId}" is a forbidden reserved key`)
    }
    if (patch.headers !== undefined) {
      const sanitizedHeaders = sanitizeProviderHeaders(patch.headers as Readonly<Record<string, unknown>>)
      ops.push({ op: 'set', path: [...basePath, 'headers'], value: sanitizedHeaders })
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
    const idValidation = validateCustomProviderId(providerId)
    if (!idValidation.ok) throw new Error(idValidation.message)
    const id = idValidation.id
    const sanitizedHeaders =
      config.headers !== undefined
        ? sanitizeProviderHeaders(config.headers as Readonly<Record<string, unknown>>)
        : undefined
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
      ...(sanitizedHeaders ? { headers: sanitizedHeaders } : {}),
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
    const needsInitialCurated = Boolean(row && !row.configured && row.declared === false)
    const needsSettingsBind = Boolean((needsBindApiKeyEnv || needsDisableKeyless) && row)

    // U13: Acquire binding ownership via revision-CAS `settings.mutate` BEFORE writing the
    // credential secret to `.credentials.yaml`. A concurrent losing window fails fast on 409
    // conflict before ever calling `credentials.set` or `credentials.unset`, so it can neither
    // overwrite the winner's key nor delete a newly bound key on rollback.
    if (needsSettingsBind && row) {
      if (!remote.settings) {
        throw new Error(
          `Cannot bind apiKeyEnv "${ref}" on provider "${row.provider}": settings remote is unavailable`,
        )
      }
      const revision = row.revision ?? latestNamespaces.get(row.settingsNs)?.revision
      const bindOps: {
        readonly op: 'set' | 'unset'
        readonly path: readonly string[]
        readonly value?: unknown
      }[] = []
      const rollbackOps: {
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
      if (needsInitialCurated) {
        // P1-02: Atomically initialize `curated` mode with `models: []` when activating a
        // brand-new built-in route.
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
        // Entire `providers.<id>` entry was newly created by this call.
        rollbackOps.push({ op: 'unset', path: [...row.settingsPath] })
      } else {
        if (needsBindApiKeyEnv) {
          if (row.apiKeyEnv) {
            rollbackOps.push({
              op: 'set',
              path: [...row.settingsPath, 'apiKeyEnv'],
              value: row.apiKeyEnv,
            })
          } else {
            rollbackOps.push({ op: 'unset', path: [...row.settingsPath, 'apiKeyEnv'] })
          }
        }
        if (needsDisableKeyless) {
          rollbackOps.push({
            op: 'set',
            path: [...row.settingsPath, 'allowUnauthenticated'],
            value: true,
          })
        }
      }

      let bindErrorCode: string | undefined
      let bindErrorMessage: string | null = null
      let mutatedRevision: number | undefined
      try {
        const bindRes = await remote.settings.mutate(row.settingsNs, bindOps, revision)
        if (!bindRes.ok) {
          bindErrorCode = bindRes.error.code
          bindErrorMessage = bindRes.error.message
        } else {
          recordMutatedNamespace(row.settingsNs, bindRes.value)
          if (typeof bindRes.value?.revision === 'number') {
            mutatedRevision = bindRes.value.revision
          }
        }
      } catch (err) {
        bindErrorCode =
          err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined
        bindErrorMessage = err instanceof Error ? err.message : String(err)
      }

      if (bindErrorMessage !== null) {
        const isConflict = isSettingsConflictFailure(bindErrorCode, bindErrorMessage)
        let revisionAdvanced = false
        let boundByOtherWindow = false
        let anyBoundToRef = false
        try {
          const freshDescribe = await remote.settings.describe()
          if (freshDescribe.ok) {
            const freshNs = freshDescribe.value.namespaces.find(item => item.ns === row.settingsNs)
            if (freshNs) {
              if (
                revision !== undefined &&
                typeof freshNs.revision === 'number' &&
                freshNs.revision !== revision
              ) {
                revisionAdvanced = true
              }
              const freshTarget = getPath(freshNs.value, row.settingsPath)
              if (
                isRecord(freshTarget) &&
                typeof freshTarget.apiKeyEnv === 'string' &&
                freshTarget.apiKeyEnv.trim() === ref
              ) {
                boundByOtherWindow = true
              }
              anyBoundToRef = anyProviderBindsCredentialRef(freshNs.value, ref)
            }
          }
        } catch {
          // Best-effort conflict inspection; credential store has not been touched.
        }

        await loadModels().catch(() => {})
        if (isConflict || revisionAdvanced || boundByOtherWindow || anyBoundToRef) {
          const conflictDetail = boundByOtherWindow
            ? `Another window already configured "${row.provider}" with credential "${ref}". Latest configuration has been reloaded and existing credentials were not modified.`
            : `Configuration for "${row.provider}" changed in another window while binding "${ref}". Latest configuration has been reloaded and existing credentials were not modified — please retry if needed.`
          throw new SettingsMutationError(`${conflictDetail} (${bindErrorMessage})`, {
            code: bindErrorCode ?? 'settings/conflict',
            conflict: true,
            boundByOtherWindow,
          })
        }

        throw new Error(
          `Failed to bind apiKeyEnv "${ref}" on provider "${row.provider}": ${bindErrorMessage}`,
        )
      }

      // CAS winner now writes the credential secret. If `credentials.set` fails, roll back the
      // settings binding using `mutatedRevision` CAS so concurrent edits by other windows remain safe.
      let credErrorMessage: string | null = null
      try {
        const credRes = await remote.credentials.set(ref, value)
        if (!credRes.ok) {
          credErrorMessage = credRes.error.message
        }
      } catch (err) {
        credErrorMessage = err instanceof Error ? err.message : String(err)
      }

      if (credErrorMessage !== null) {
        let rolledBack = false
        if (rollbackOps.length > 0 && mutatedRevision !== undefined) {
          try {
            const rbRes = await remote.settings.mutate(
              row.settingsNs,
              rollbackOps,
              mutatedRevision,
            )
            if (rbRes.ok) {
              recordMutatedNamespace(row.settingsNs, rbRes.value)
              rolledBack = true
            }
          } catch {
            // If another window already advanced the revision, CAS conflict protects its update.
          }
        }
        await loadModels().catch(() => {})
        throw new Error(
          rolledBack
            ? `Failed to save credential "${ref}" (provider binding rolled back): ${credErrorMessage}`
            : `Failed to save credential "${ref}" after binding apiKeyEnv on provider "${row.provider}": ${credErrorMessage}`,
        )
      }

      await loadModels()
      return
    }

    const credRes = await remote.credentials.set(ref, value)
    if (!credRes.ok) throw new Error(credRes.error.message)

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
    if (liveForm) {
      const formSnap = liveForm.getSnapshot()
      if (!isFormEditable(formSnap)) {
        throw new Error('Default model settings namespace is unavailable or read-only')
      }
    }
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
    if (coreInfraForm && !isFormEditable(coreInfraForm.getSnapshot())) {
      throw new Error('Core infra settings namespace is unavailable or read-only')
    }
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
    } else if (remote?.settings && (!coreInfraForm || isFormEditable(coreInfraForm.getSnapshot()))) {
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
    const needsModelsCatalogLoad =
      !hasLoadedCatalogFromModels &&
      Boolean(remote?.llm && remote?.settings && typeof remote?.models?.catalog === 'function')
    if (modelsLoadRequested && (needsInitialRemoteLoad || needsModelsCatalogLoad)) {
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
      writable: isFormEditable(formSnap),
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

  // -- Section 4: Memory & Compaction Defaults ------------------------------

  const memoryForm = getForm<Record<string, unknown>>('apsis-memory')

  const buildMemoryState = (prevError: string | null = null): SettingsMemoryState => {
    const clients = getApsisClients()
    const memClient = clients.memory
    const coreClient = clients.coreInfra
    const snap = memClient?.store.getSnapshot() ?? null
    const coreSnap = coreClient?.store.getSnapshot() ?? null
    const agents = clients.agentProfile?.store.getSnapshot()?.profiles ?? []
    const memFormSnap = memoryForm?.getSnapshot()
    const coreFormSnap = coreInfraForm?.getSnapshot()
    const available = Boolean(memClient || (memFormSnap && memFormSnap.status !== 'unavailable'))
    const compactionAvailable = Boolean(
      coreClient || (coreFormSnap && coreFormSnap.status !== 'unavailable'),
    )
    const rawMem = isRecord(memFormSnap?.value) ? memFormSnap.value : undefined
    const rawCore = isRecord(coreFormSnap?.value) ? coreFormSnap.value : undefined
    const rawCompactionRatio =
      rawCore && typeof rawCore.autoCompactionThresholdRatio === 'number'
        ? rawCore.autoCompactionThresholdRatio
        : coreSnap?.compaction?.autoThresholdRatio

    return {
      available,
      status: available ? (snap || memFormSnap?.status === 'ready' ? 'ready' : 'loading') : 'ready',
      writable: isFormEditable(memFormSnap),
      error: prevError ?? snap?.lastError?.message ?? null,
      snapshot: snap,
      agents,
      formValues: mergeMemoryForm(rawMem, snap),
      embeddingStatus: extractEmbeddingStatus(snap),
      memoryRootDir: snap?.memoryRootDir ?? '',
      externalIndexDir: snap?.externalIndexDir ?? '',
      compactionAvailable,
      compactionWritable: isFormEditable(coreFormSnap),
      autoCompactionThresholdRatio: clampCompactionThresholdRatio(rawCompactionRatio),
    }
  }

  const memoryBox = createBox<SettingsMemoryState>(buildMemoryState())
  const syncMemory = (): void => {
    if (!disposed) memoryBox.set(buildMemoryState())
  }
  if (memoryForm) cleanups.push(memoryForm.subscribe(syncMemory))

  // -- Section 5: Usage & Cost Ledger ---------------------------------------

  const buildBudgetState = (
    prevRecords?: SettingsUsageRecordsPage,
    recordsLoading = false,
    recordsError: string | null = null,
  ): SettingsBudgetState => {
    const coreClient = getApsisClients().coreInfra
    const snap = coreClient?.store.getSnapshot() ?? null
    const formSnap = coreInfraForm?.getSnapshot()
    const available = Boolean(coreClient || (formSnap && formSnap.status !== 'unavailable'))
    return {
      available,
      status: available ? (snap || formSnap?.status === 'ready' ? 'ready' : 'loading') : 'ready',
      writable: isFormEditable(formSnap),
      error: snap?.lastError?.message ?? null,
      snapshot: snap,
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
    weatherClient.rebindCoreInfra?.()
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

  const chatForm = getForm<Record<string, unknown>>('ui-chat')

  const readGeneralHostPrefs = (): SettingsGeneralHostPrefs => {
    const feedback = coreInfraForm?.getSnapshot()
    const chatSnap = chatForm?.getSnapshot()
    const chatVal = isRecord(chatSnap?.value) ? chatSnap.value : undefined
    const devTools = configForms?.developerTools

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

    return {
      ...(linkOpening ? { linkOpening } : {}),
      ...(transcriptView ? { transcriptView } : {}),
      ...(chatForm ? { chatPrefsAvailable: chatSnap?.status !== 'unavailable' } : {}),
      chatPrefsWritable: isFormEditable(chatSnap),
      feedbackProactiveSuggest: feedback?.value?.feedbackProactiveSuggest !== false,
      feedbackWritable: isFormEditable(feedback),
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
  if (chatForm) cleanups.push(chatForm.subscribe(syncGeneralPrefs))
  if (coreInfraForm) cleanups.push(coreInfraForm.subscribe(syncGeneralPrefs))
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
        if (!webForm || !isFormEditable(webForm.getSnapshot())) {
          throw new Error('Web providers settings form is unavailable or read-only')
        }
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
        if (!browserForm || !isFormEditable(browserForm.getSnapshot())) {
          throw new Error('Browser settings form is unavailable or read-only')
        }
        const normalized = normalizeBrowserFieldValue(field, value)
        const accepted = await browserForm.set(field, normalized)
        if (!accepted) throw new Error(`Failed to update browser field "${String(field)}"`)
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
        if (!memoryForm || !isFormEditable(memoryForm.getSnapshot())) {
          throw new Error('Memory settings form is unavailable or read-only')
        }
        const accepted = await memoryForm.set(field, value)
        if (!accepted) throw new Error(`Failed to update memory field "${String(field)}"`)
        await getApsisClients().memory?.refresh?.()
      },
      async updateEmbeddingConfig(patch) {
        const entries = Object.entries(patch).filter(([, val]) => val !== undefined)
        if (entries.length === 0) return
        if (memoryForm && !isFormEditable(memoryForm.getSnapshot())) {
          throw new Error('Memory settings form is unavailable or read-only')
        }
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
        if (!coreInfraForm || !isFormEditable(coreInfraForm.getSnapshot())) {
          throw new Error('Core infra settings form is unavailable or read-only')
        }
        const clamped = clampCompactionThresholdRatio(ratio)
        const accepted = await coreInfraForm.set('autoCompactionThresholdRatio', clamped)
        if (!accepted) {
          throw new Error('Failed to update auto-compaction threshold ratio')
        }
        await getApsisClients().coreInfra?.refresh?.('core-infra')
        syncCoreInfra()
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
    },

    hotkeys: {
      state: hotkeysBox.observable,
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
      async setFeedbackProactiveSuggest(enabled) {
        if (!coreInfraForm || !isFormEditable(coreInfraForm.getSnapshot()) ||
          !await coreInfraForm.set('feedbackProactiveSuggest', enabled)) {
          throw new Error('Feedback setting unavailable')
        }
        syncGeneralPrefs()
      },
      async setLinkOpening(value) {
        if (!chatForm || !isFormEditable(chatForm.getSnapshot())) {
          throw new Error('Chat settings namespace is unavailable or read-only')
        }
        const accepted = await chatForm.set('linkOpening', value)
        if (!accepted) throw new Error('Failed to update link opening preference')
      },
      async setTranscriptView(value) {
        if (!chatForm || !isFormEditable(chatForm.getSnapshot())) {
          throw new Error('Chat settings namespace is unavailable or read-only')
        }
        const accepted = await chatForm.set('transcriptView', value)
        if (!accepted) throw new Error('Failed to update transcript density')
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
