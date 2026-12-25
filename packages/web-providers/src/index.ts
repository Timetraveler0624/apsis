import type { IncomingMessage } from 'node:http'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import {
  credentialRef,
  isCredentialRefName,
  type CredentialProvider,
} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
} from '@deepseek-ai/dsh-web'
import z from '@deepseek-ai/schemastery'
import {
  createApsisActionHandler,
  createApsisSnapshotHandler,
  resolveConnectionRequestRejection,
  type ApsisCoreInfraService,
  type ApsisFieldUiMeta,
  type HostConnectionAuthLike,
} from '@apsis-ai/core-infra'
import {
  ANTHROPIC_FORBIDDEN_OAUTH_REFS,
  isAnthropicOAuthTokenValue,
  isCredentialRefConfigured,
  isDeepSeekApiKeyReady,
  isDeepSeekSearchReady,
  resolveDeepSeekSearchTarget,
  resolveModelGroundingEndpointAndCredential,
} from './credentials.js'
import {
  isValidHttpUrl,
  nonEmptyString,
  redactSecrets,
  sanitizeEndpointForDisplay,
  type FetchLike,
} from './http.js'
import {
  classifyNativeLlmProvider,
  createApsisAutoSearchProvider,
  createDeepSeekNativeDelegate,
  mapDeepSeekSearchApiResponse,
  resolveAutoRoute,
  resolveCurrentLlmProvider,
  type DeepSeekSearchDelegate,
} from './providers/apsis-auto.js'
import {
  createClaudeWebSearchProvider,
  createGeminiGroundingProvider,
  createOpenAiWebSearchProvider,
  createOpenRouterOnlineProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENROUTER_BASE_URL,
  isGeminiGroundingRedirectUrl,
  mapClaudeWebSearchResponse,
  mapGeminiGroundingResponse,
  mapOpenAiWebSearchResponse,
  mapOpenRouterOnlineResponse,
  MAX_CLAUDE_MAX_USES,
  resolveGeminiGroundingRedirectUrl,
  resolveGroundingModel,
  WEB_GROUNDING_LEDGER_CATEGORY,
} from './providers/model-grounding.js'
import {
  createBochaSearchProvider,
  createBraveSearchProvider,
  createSearxngSearchProvider,
  createTavilySearchProvider,
  DEFAULT_BOCHA_BASE_URL,
  DEFAULT_BRAVE_BASE_URL,
  DEFAULT_TAVILY_BASE_URL,
  mapBochaResponse,
  mapBraveResponse,
  mapSearxngResponse,
  mapTavilyResponse,
} from './providers/third-party.js'
import {
  APSIS_AUTO_PROVIDER_ID,
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
  MODEL_GROUNDING_PROVIDER_IDS,
  THIRD_PARTY_PROVIDER_IDS,
  type ApsisWebProvidersSnapshot,
  type FallbackThirdPartyChoice,
  type ModelGroundingProviderId,
  type RecentWebSearchEvent,
  type ThirdPartyProviderId,
  type WebProvidersClientActionRequest,
  type WebProvidersLastError,
  type WebProviderStatusView,
  type WebRouteResolution,
  type WebRouteResolutionKind,
  type WebSearchTestResult,
} from './types.js'

export * from './types.js'
export {
  ANTHROPIC_FORBIDDEN_OAUTH_REFS,
  classifyNativeLlmProvider,
  isAnthropicOAuthTokenValue,
  isDeepSeekApiKeyReady,
  isGeminiGroundingRedirectUrl,
  mapBochaResponse,
  mapBraveResponse,
  mapClaudeWebSearchResponse,
  mapDeepSeekSearchApiResponse,
  mapGeminiGroundingResponse,
  mapOpenAiWebSearchResponse,
  mapOpenRouterOnlineResponse,
  mapSearxngResponse,
  mapTavilyResponse,
  resolveGeminiGroundingRedirectUrl,
  resolveGroundingModel,
  WEB_GROUNDING_LEDGER_CATEGORY,
}

export interface ApsisWebProvidersService {
  readonly isDisposed: boolean
  getSnapshot(): ApsisWebProvidersSnapshot
  refreshSnapshot(llmProvider?: string): Promise<ApsisWebProvidersSnapshot>
  resolveRoute(llmProvider?: string): Promise<WebRouteResolution>
  testSearch(options?: {
    readonly providerId?: string
    readonly query?: string
    readonly llmProvider?: string
    readonly signal?: AbortSignal
  }): Promise<WebSearchTestResult>
  setCredential(ref: string, value: string): Promise<void>
  unsetCredential(ref: string): Promise<void>
  subscribe(listener: (snapshot: ApsisWebProvidersSnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisWebProviders: ApsisWebProvidersService
  }
}

function uiMeta(meta: ApsisFieldUiMeta): ApsisFieldUiMeta {
  return meta
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const value = (field as { get(): unknown }).get()
    return value === undefined ? fallback : (value as T)
  }
  return field === undefined ? fallback : (field as T)
}

function getOptionalService<T>(ctx: Context, serviceName: string): T | undefined {
  return (ctx as unknown as { get(k: string): T | undefined }).get(serviceName)
}

export const Config = z.object({
  enableWebSearch: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'routing',
        order: 10,
        i18nKey: 'apsis.webProviders.fields.enableWebSearch',
      }),
    ),
  preferNativeModelSearch: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'routing',
        order: 20,
        i18nKey: 'apsis.webProviders.fields.preferNativeModelSearch',
      }),
    ),
  allowDeepSeekCrossModelSearch: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'routing',
        order: 25,
        i18nKey: 'apsis.webProviders.fields.allowDeepSeekCrossModelSearch',
      }),
    ),
  fallbackThirdPartyProvider: z
    .union(['auto', 'deepseek-search-api', 'bocha', 'tavily', 'brave', 'searxng'] as const)
    .default('auto')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'routing',
        order: 30,
        i18nKey: 'apsis.webProviders.fields.fallbackThirdPartyProvider',
      }),
    ),
  requestTimeoutMs: z
    .number()
    .min(3_000)
    .max(180_000)
    .default(55_000)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'routing',
        order: 40,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.requestTimeoutMs',
      }),
    ),
  // Model-native Route A grounding settings
  geminiGroundingEnabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 100,
        i18nKey: 'apsis.webProviders.fields.geminiGroundingEnabled',
      }),
    ),
  geminiModel: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 110,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.geminiModel',
      }),
    ),
  geminiBaseURL: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 120,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.geminiBaseURL',
      }),
    ),
  geminiApiKeyEnv: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 130,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.geminiApiKeyEnv',
      }),
    ),
  openaiWebSearchEnabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 140,
        i18nKey: 'apsis.webProviders.fields.openaiWebSearchEnabled',
      }),
    ),
  openaiModel: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 150,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openaiModel',
      }),
    ),
  openaiBaseURL: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 160,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openaiBaseURL',
      }),
    ),
  openaiApiKeyEnv: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 170,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openaiApiKeyEnv',
      }),
    ),
  openaiSearchContextSize: z
    .union(['low', 'medium', 'high'] as const)
    .default('medium')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 180,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openaiSearchContextSize',
      }),
    ),
  claudeWebSearchEnabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 190,
        i18nKey: 'apsis.webProviders.fields.claudeWebSearchEnabled',
      }),
    ),
  claudeModel: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 200,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.claudeModel',
      }),
    ),
  claudeBaseURL: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 210,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.claudeBaseURL',
      }),
    ),
  claudeApiKeyEnv: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 220,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.claudeApiKeyEnv',
      }),
    ),
  claudeMaxUses: z
    .number()
    .min(0)
    .max(MAX_CLAUDE_MAX_USES)
    .step(1)
    .default(0)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 230,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.claudeMaxUses',
      }),
    ),
  openrouterOnlineEnabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 240,
        i18nKey: 'apsis.webProviders.fields.openrouterOnlineEnabled',
      }),
    ),
  openrouterModel: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 250,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openrouterModel',
      }),
    ),
  openrouterBaseURL: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 260,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openrouterBaseURL',
      }),
    ),
  openrouterApiKeyEnv: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'model_grounding',
        order: 270,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.openrouterApiKeyEnv',
      }),
    ),
  // Third-party search engines
  bochaApiKeyEnv: z
    .string()
    .default('BOCHA_API_KEY')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 300,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.bochaApiKeyEnv',
      }),
    ),
  bochaBaseURL: z
    .string()
    .default(DEFAULT_BOCHA_BASE_URL)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 310,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.bochaBaseURL',
      }),
    ),
  bochaFreshness: z
    .union(['noLimit', 'oneDay', 'oneWeek', 'oneMonth', 'oneYear'] as const)
    .default('noLimit')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 320,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.bochaFreshness',
      }),
    ),
  tavilyApiKeyEnv: z
    .string()
    .default('TAVILY_API_KEY')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 330,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.tavilyApiKeyEnv',
      }),
    ),
  tavilyBaseURL: z
    .string()
    .default(DEFAULT_TAVILY_BASE_URL)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 340,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.tavilyBaseURL',
      }),
    ),
  tavilySearchDepth: z
    .union(['basic', 'advanced'] as const)
    .default('basic')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 350,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.tavilySearchDepth',
      }),
    ),
  tavilyIncludeAnswer: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 360,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.tavilyIncludeAnswer',
      }),
    ),
  braveApiKeyEnv: z
    .string()
    .default('BRAVE_API_KEY')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 370,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.braveApiKeyEnv',
      }),
    ),
  braveBaseURL: z
    .string()
    .default(DEFAULT_BRAVE_BASE_URL)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 380,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.braveBaseURL',
      }),
    ),
  searxngBaseURL: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 390,
        i18nKey: 'apsis.webProviders.fields.searxngBaseURL',
      }),
    ),
  searxngLanguage: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 400,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.searxngLanguage',
      }),
    ),
  searxngCategories: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'third_party',
        order: 410,
        advanced: true,
        i18nKey: 'apsis.webProviders.fields.searxngCategories',
      }),
    ),
})

export interface Config {
  enableWebSearch?: Volatile<boolean> | boolean
  preferNativeModelSearch?: Volatile<boolean> | boolean
  allowDeepSeekCrossModelSearch?: Volatile<boolean> | boolean
  fallbackThirdPartyProvider?: Volatile<FallbackThirdPartyChoice> | FallbackThirdPartyChoice
  requestTimeoutMs?: Volatile<number> | number
  geminiGroundingEnabled?: Volatile<boolean> | boolean
  geminiModel?: Volatile<string> | string
  geminiBaseURL?: Volatile<string> | string
  geminiApiKeyEnv?: Volatile<string> | string
  openaiWebSearchEnabled?: Volatile<boolean> | boolean
  openaiModel?: Volatile<string> | string
  openaiBaseURL?: Volatile<string> | string
  openaiApiKeyEnv?: Volatile<string> | string
  openaiSearchContextSize?: Volatile<'low' | 'medium' | 'high'> | 'low' | 'medium' | 'high'
  claudeWebSearchEnabled?: Volatile<boolean> | boolean
  claudeModel?: Volatile<string> | string
  claudeBaseURL?: Volatile<string> | string
  claudeApiKeyEnv?: Volatile<string> | string
  claudeMaxUses?: Volatile<number> | number
  openrouterOnlineEnabled?: Volatile<boolean> | boolean
  openrouterModel?: Volatile<string> | string
  openrouterBaseURL?: Volatile<string> | string
  openrouterApiKeyEnv?: Volatile<string> | string
  bochaApiKeyEnv?: Volatile<string> | string
  bochaBaseURL?: Volatile<string> | string
  bochaFreshness?: Volatile<'noLimit' | 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear'> | 'noLimit' | 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear'
  tavilyApiKeyEnv?: Volatile<string> | string
  tavilyBaseURL?: Volatile<string> | string
  tavilySearchDepth?: Volatile<'basic' | 'advanced'> | 'basic' | 'advanced'
  tavilyIncludeAnswer?: Volatile<boolean> | boolean
  braveApiKeyEnv?: Volatile<string> | string
  braveBaseURL?: Volatile<string> | string
  searxngBaseURL?: Volatile<string> | string
  searxngLanguage?: Volatile<string> | string
  searxngCategories?: Volatile<string> | string
}

export interface WebProvidersRuntimeOverrides {
  readonly fetchImpl?: FetchLike
  readonly deepseekDelegate?: DeepSeekSearchDelegate
}

export const name = 'apsis-web-providers'
export const inject = ['web']

const MAX_RECENT_SEARCHES = 20
export const DEFAULT_REQUEST_TIMEOUT_MS = 55_000
const MAX_WEB_ACTION_BODY_BYTES = 64 * 1024

/** Standard credential references managed by `@apsis-ai/web-providers`. */
const BASE_MANAGED_CREDENTIAL_REFS: readonly string[] = [
  'BOCHA_API_KEY',
  'TAVILY_API_KEY',
  'BRAVE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
]

const WEB_ACTION_SCHEMAS = {
  set_credential: z.object({
    action: z.const('set_credential'),
    ref: z.string().required(),
    value: z.string().required(),
  }),
  unset_credential: z.object({
    action: z.const('unset_credential'),
    ref: z.string().required(),
  }),
  probe_route: z.object({
    action: z.const('probe_route'),
    llmProvider: z.string(),
  }),
  test_search: z.object({
    action: z.const('test_search'),
    providerId: z.string(),
    query: z.string(),
    llmProvider: z.string(),
  }),
}

function queryPreview(query: string): string {
  // Scrub potential credentials/tokens BEFORE whitespace collapse and truncation (W05)
  const sanitized = redactSecrets(query)
  const clean = sanitized.replace(/\s+/gu, ' ').trim()
  return clean.length > 96 ? `${clean.slice(0, 93)}...` : clean
}

function readActiveWebSelection(ctx: Context): {
  readonly configuredSearchProvider: string | undefined
  readonly configuredFetchProvider: string | undefined
  readonly searchProvider: string
  readonly fetchProvider: string
} {
  let configuredSearchProvider: string | undefined
  let configuredFetchProvider: string | undefined

  const loader = ctx.get('loader')
  if (loader) {
    try {
      for (const entry of loader.entries()) {
        if (entry.options.name === '@deepseek-ai/dsh-web' && entry.fiber) {
          const cfg = entry.fiber.effectiveConfig as
            | { searchProvider?: Volatile<string | undefined> | string; fetchProvider?: Volatile<string | undefined> | string }
            | undefined
          const sp = nonEmptyString(readVolatile(cfg?.searchProvider, undefined))
          const fp = nonEmptyString(readVolatile(cfg?.fetchProvider, undefined))
          if (sp) configuredSearchProvider = sp
          if (fp) configuredFetchProvider = fp
          break
        }
      }
    } catch {
      // Ignore loader inspection errors
    }
  }

  // Also inspect WebRuntime's direct config when mounted standalone without cordis-plugin-loader (W-P2-07)
  if (configuredSearchProvider === undefined || configuredFetchProvider === undefined) {
    try {
      const webRuntime = ctx.web as unknown as {
        config?: { searchProvider?: Volatile<string | undefined> | string; fetchProvider?: Volatile<string | undefined> | string }
        searchProviderEnv?: string
        fetchProviderEnv?: string
      }
      if (configuredSearchProvider === undefined) {
        configuredSearchProvider =
          nonEmptyString(readVolatile(webRuntime.config?.searchProvider, undefined)) ??
          nonEmptyString(webRuntime.searchProviderEnv)
      }
      if (configuredFetchProvider === undefined) {
        configuredFetchProvider =
          nonEmptyString(readVolatile(webRuntime.config?.fetchProvider, undefined)) ??
          nonEmptyString(webRuntime.fetchProviderEnv)
      }
    } catch {
      // Ignore runtime config inspection failures
    }
  }

  if (configuredSearchProvider === undefined) {
    configuredSearchProvider = nonEmptyString(process.env.DSH_WEB_SEARCH_PROVIDER)
  }
  if (configuredFetchProvider === undefined) {
    configuredFetchProvider = nonEmptyString(process.env.DSH_WEB_FETCH_PROVIDER)
  }

  return {
    configuredSearchProvider,
    configuredFetchProvider,
    searchProvider: configuredSearchProvider ?? APSIS_AUTO_PROVIDER_ID,
    fetchProvider: configuredFetchProvider ?? 'http',
  }
}

export function createApsisWebProvidersPlugin(overrides: WebProvidersRuntimeOverrides = {}) {
  return {
    name,
    inject,
    Config,
    apply(ctx: Context, config: Config = {}): void {
      applyWithOverrides(ctx, config, overrides)
    },
  }
}

export function apply(ctx: Context, config: Config = {}): void {
  applyWithOverrides(ctx, config, {})
}

function applyWithOverrides(ctx: Context, config: Config, overrides: WebProvidersRuntimeOverrides): void {
  let disposed = false
  const lifecycleAbortController = new AbortController()
  const combineLifecycleSignal = (callerSignal?: AbortSignal): AbortSignal =>
    callerSignal ? AbortSignal.any([lifecycleAbortController.signal, callerSignal]) : lifecycleAbortController.signal
  let snapshotRevision = 1
  let lastError: WebProvidersLastError | null = null
  const recentSearches: RecentWebSearchEvent[] = []
  const listeners = new Set<(snapshot: ApsisWebProvidersSnapshot) => void>()

  // Opt out of raw auto-form generation because our client entry mounts a dedicated bilingual settings view
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const readSettings = () => ({
    enableWebSearch: readVolatile(config.enableWebSearch, true),
    preferNativeModelSearch: readVolatile(config.preferNativeModelSearch, true),
    allowDeepSeekCrossModelSearch: readVolatile(config.allowDeepSeekCrossModelSearch, true),
    fallbackThirdPartyProvider: readVolatile<FallbackThirdPartyChoice>(config.fallbackThirdPartyProvider, 'auto'),
    requestTimeoutMs: readVolatile(config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
    geminiGroundingEnabled: readVolatile(config.geminiGroundingEnabled, true),
    geminiModel: readVolatile(config.geminiModel, ''),
    geminiBaseURL: readVolatile(config.geminiBaseURL, ''),
    geminiApiKeyEnv: readVolatile(config.geminiApiKeyEnv, ''),
    openaiWebSearchEnabled: readVolatile(config.openaiWebSearchEnabled, true),
    openaiModel: readVolatile(config.openaiModel, ''),
    openaiBaseURL: readVolatile(config.openaiBaseURL, ''),
    openaiApiKeyEnv: readVolatile(config.openaiApiKeyEnv, ''),
    openaiSearchContextSize: readVolatile<'low' | 'medium' | 'high'>(config.openaiSearchContextSize, 'medium'),
    claudeWebSearchEnabled: readVolatile(config.claudeWebSearchEnabled, true),
    claudeModel: readVolatile(config.claudeModel, ''),
    claudeBaseURL: readVolatile(config.claudeBaseURL, ''),
    claudeApiKeyEnv: readVolatile(config.claudeApiKeyEnv, ''),
    claudeMaxUses: readVolatile(config.claudeMaxUses, 0),
    openrouterOnlineEnabled: readVolatile(config.openrouterOnlineEnabled, true),
    openrouterModel: readVolatile(config.openrouterModel, ''),
    openrouterBaseURL: readVolatile(config.openrouterBaseURL, ''),
    openrouterApiKeyEnv: readVolatile(config.openrouterApiKeyEnv, ''),
    bochaApiKeyEnv: readVolatile(config.bochaApiKeyEnv, 'BOCHA_API_KEY'),
    bochaBaseURL: readVolatile(config.bochaBaseURL, DEFAULT_BOCHA_BASE_URL),
    bochaFreshness: readVolatile<'noLimit' | 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear'>(
      config.bochaFreshness,
      'noLimit',
    ),
    tavilyApiKeyEnv: readVolatile(config.tavilyApiKeyEnv, 'TAVILY_API_KEY'),
    tavilyBaseURL: readVolatile(config.tavilyBaseURL, DEFAULT_TAVILY_BASE_URL),
    tavilySearchDepth: readVolatile<'basic' | 'advanced'>(config.tavilySearchDepth, 'basic'),
    tavilyIncludeAnswer: readVolatile(config.tavilyIncludeAnswer, true),
    braveApiKeyEnv: readVolatile(config.braveApiKeyEnv, 'BRAVE_API_KEY'),
    braveBaseURL: readVolatile(config.braveBaseURL, DEFAULT_BRAVE_BASE_URL),
    searxngBaseURL: readVolatile(config.searxngBaseURL, ''),
    searxngLanguage: readVolatile(config.searxngLanguage, ''),
    searxngCategories: readVolatile(config.searxngCategories, ''),
  })

  const getCoreInfra = (): ApsisCoreInfraService | undefined =>
    getOptionalService<ApsisCoreInfraService>(ctx, 'apsisCoreInfra')

  const getLedger = () => getCoreInfra()?.ledger
  const isForegroundBudgetExceeded = (): boolean => getCoreInfra()?.isDailyForegroundBudgetExceeded() === true

  let cachedSnapshot: ApsisWebProvidersSnapshot = {
    revision: snapshotRevision,
    enableWebSearch: readSettings().enableWebSearch,
    preferNativeModelSearch: readSettings().preferNativeModelSearch,
    allowDeepSeekCrossModelSearch: readSettings().allowDeepSeekCrossModelSearch,
    deepseekApiKeyConfigured: false,
    deepseekCrossModelEligible: false,
    fallbackThirdPartyProvider: readSettings().fallbackThirdPartyProvider,
    activeWebSearchProvider: readActiveWebSelection(ctx).searchProvider,
    activeWebFetchProvider: readActiveWebSelection(ctx).fetchProvider,
    fetchHealthy: ctx.web.listProviders().fetch.length > 0,
    providers: [],
    currentRoute: {
      requestedProvider: APSIS_AUTO_PROVIDER_ID,
      resolvedProviderId: null,
      kind: 'unconfigured',
      reason: 'Initializing web provider status...',
    },
    lastSearch: null,
    recentSearches: [],
    lastError: null,
  }

  const notifySubscribers = (): void => {
    if (disposed) return
    getCoreInfra()?.publishStreamTopic('web')
    for (const listener of listeners) {
      try {
        listener(cachedSnapshot)
      } catch {
        // Subscriber isolation
      }
    }
  }

  const pushSearchEvent = (event: RecentWebSearchEvent): void => {
    const safeErrorMessage = event.errorMessage ? redactSecrets(event.errorMessage) : undefined
    const safeEvent: RecentWebSearchEvent = {
      ...event,
      queryPreview: queryPreview(event.queryPreview),
      ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
    }
    recentSearches.unshift(safeEvent)
    if (recentSearches.length > MAX_RECENT_SEARCHES) {
      recentSearches.length = MAX_RECENT_SEARCHES
    }
    if (safeEvent.status === 'error' && safeEvent.errorMessage) {
      lastError = {
        at: safeEvent.timestamp,
        where: `web:${safeEvent.resolvedProviderId}`,
        message: safeEvent.errorMessage,
      }
    } else if (safeEvent.status === 'ok') {
      lastError = null
    }
    cachedSnapshot = {
      ...cachedSnapshot,
      revision: ++snapshotRevision,
      lastSearch: recentSearches[0] ?? null,
      recentSearches: [...recentSearches],
      lastError,
    }
    notifySubscribers()
  }

  // Raw providers (invoked directly by apsis-auto without duplicate telemetry logging)
  const rawModelProviders: Record<ModelGroundingProviderId, WebSearchProvider> = {
    'gemini-grounding': createGeminiGroundingProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      isForegroundBudgetExceeded,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
    'openai-web-search': createOpenAiWebSearchProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      isForegroundBudgetExceeded,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
    'claude-web-search': createClaudeWebSearchProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      isForegroundBudgetExceeded,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
    'openrouter-online': createOpenRouterOnlineProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      isForegroundBudgetExceeded,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
  }

  const rawThirdPartyProviders: Record<ThirdPartyProviderId, WebSearchProvider> = {
    bocha: createBochaSearchProvider({
      ctx,
      getConfig: readSettings,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
    tavily: createTavilySearchProvider({
      ctx,
      getConfig: readSettings,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
    brave: createBraveSearchProvider({
      ctx,
      getConfig: readSettings,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
    searxng: createSearxngSearchProvider({
      ctx,
      getConfig: readSettings,
      lifecycleSignal: lifecycleAbortController.signal,
      fetchImpl: overrides.fetchImpl,
    }),
  }

  const deepseekDelegate: DeepSeekSearchDelegate =
    overrides.deepseekDelegate ??
    createDeepSeekNativeDelegate(
      ctx,
      () => readSettings().requestTimeoutMs,
      overrides.fetchImpl,
      lifecycleAbortController.signal,
    )

  const apsisAutoProvider = createApsisAutoSearchProvider({
    ctx,
    getConfig: readSettings,
    modelProviders: rawModelProviders,
    thirdPartyProviders: rawThirdPartyProviders,
    deepseekDelegate,
    lifecycleSignal: lifecycleAbortController.signal,
    onRouteExecuted: info => {
      pushSearchEvent({
        timestamp: Date.now(),
        queryPreview: queryPreview(info.query),
        ...(info.llmProvider ? { llmProvider: info.llmProvider } : {}),
        resolvedProviderId: info.resolution.resolvedProviderId ?? APSIS_AUTO_PROVIDER_ID,
        kind: info.resolution.kind,
        sourceCount: info.result?.sources.length ?? 0,
        hasSynthesizedContent: Boolean(info.result?.content && info.result.content.length > 0),
        durationMs: info.durationMs,
        status: info.status,
        ...(info.errorMessage ? { errorMessage: info.errorMessage } : {}),
      })
    },
  })

  // Direct-invocation wrapper so explicit provider selections also record telemetry.
  // W-P2-07: Only report `available() === true` to WebRuntime when explicitly pinned by `searchProvider`.
  // On standalone installs with no `searchProvider` pin, `apsis-auto` is the sole `available()` provider,
  // preventing `WEB_PROVIDER_AMBIGUOUS` while keeping all 9 providers visible in `listProviders()`.
  const wrapDirectProvider = (
    raw: WebSearchProvider,
    kind: WebRouteResolutionKind,
  ): WebSearchProvider => ({
    id: raw.id,
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    available: () => readActiveWebSelection(ctx).configuredSearchProvider === raw.id && raw.available(),
    ...(raw.ready ? { ready: (llmProvider: string | undefined) => raw.ready!(llmProvider) } : {}),
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineLifecycleSignal(signal)
      const llmProvider = nonEmptyString(request.llmProvider) ?? resolveCurrentLlmProvider(ctx)
      try {
        const result = await raw.search(request, effectiveSignal)
        pushSearchEvent({
          timestamp: Date.now(),
          queryPreview: queryPreview(request.query),
          ...(llmProvider ? { llmProvider } : {}),
          resolvedProviderId: raw.id,
          kind,
          sourceCount: result.sources.length,
          hasSynthesizedContent: Boolean(result.content && result.content.length > 0),
          durationMs: Date.now() - startedAt,
          status: 'ok',
        })
        return result
      } catch (error) {
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        pushSearchEvent({
          timestamp: Date.now(),
          queryPreview: queryPreview(request.query),
          ...(llmProvider ? { llmProvider } : {}),
          resolvedProviderId: raw.id,
          kind,
          sourceCount: 0,
          hasSynthesizedContent: false,
          durationMs: Date.now() - startedAt,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  })

  const registeredDirectProviders = new Map<string, WebSearchProvider>()
  const registerOne = (provider: WebSearchProvider): (() => void) => {
    registeredDirectProviders.set(provider.id, provider)
    return ctx.web.registerSearchProvider(provider)
  }

  // Register all 9 Apsis search providers onto `ctx.web`
  const providerDisposers: (() => void)[] = [
    registerOne(apsisAutoProvider),
    ...MODEL_GROUNDING_PROVIDER_IDS.map(id => registerOne(wrapDirectProvider(rawModelProviders[id], 'model-grounding'))),
    ...THIRD_PARTY_PROVIDER_IDS.map(id => registerOne(wrapDirectProvider(rawThirdPartyProviders[id], 'third-party'))),
  ]

  const buildProviderStatuses = async (llmProvider: string | undefined): Promise<WebProviderStatusView[]> => {
    const cfg = readSettings()
    const statuses: WebProviderStatusView[] = []

    // 1. apsis-auto router
    const autoRoute = await resolveAutoRoute(
      {
        ctx,
        getConfig: readSettings,
        modelProviders: rawModelProviders,
        thirdPartyProviders: rawThirdPartyProviders,
        deepseekDelegate,
      },
      llmProvider,
    )
    statuses.push({
      id: APSIS_AUTO_PROVIDER_ID,
      kind: 'router',
      title: apsisAutoProvider.title ?? APSIS_AUTO_PROVIDER_ID,
      enabled: cfg.enableWebSearch,
      configured: autoRoute.resolvedProviderId !== null,
      ready: cfg.enableWebSearch && autoRoute.resolvedProviderId !== null,
      note: autoRoute.reason,
    })

    // 2. Native DeepSeek Search API status
    const dsTarget = resolveDeepSeekSearchTarget(ctx)
    const dsReady = await isDeepSeekSearchReady(ctx, llmProvider)
    const dsDisplayEndpoint = sanitizeEndpointForDisplay(dsTarget.baseURL)
    statuses.push({
      id: DEEPSEEK_SEARCH_API_PROVIDER_ID,
      kind: 'deepseek-native',
      title: 'DeepSeek Search API (Native)',
      enabled: cfg.enableWebSearch,
      configured: dsReady,
      ready: cfg.enableWebSearch && dsReady,
      credentialRef: dsTarget.apiKeyEnv,
      ...(dsDisplayEndpoint ? { endpoint: dsDisplayEndpoint } : {}),
    })

    // 3. Route-A model-native grounding providers (strictly same-origin paired resolution: W-P1-01 / P3-P0-02)
    const geminiResolved = await resolveModelGroundingEndpointAndCredential(ctx, {
      piProviderIds: ['google', 'gemini'],
      defaultBaseURL: DEFAULT_GEMINI_BASE_URL,
      overrideBaseURL: cfg.geminiBaseURL,
      overrideApiKeyEnv: cfg.geminiApiKeyEnv,
      defaultEnvRefs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      readValue: false,
    })
    const geminiDisplayEndpoint = sanitizeEndpointForDisplay(geminiResolved.baseURL)
    const geminiResolvedModel = await resolveGroundingModel(ctx, {
      providerId: 'gemini-grounding',
      piProviderIds: ['google', 'gemini'],
      configuredModel: cfg.geminiModel,
    })
    statuses.push({
      id: 'gemini-grounding',
      kind: 'model-grounding',
      title: rawModelProviders['gemini-grounding'].title ?? 'gemini-grounding',
      enabled: cfg.enableWebSearch && cfg.geminiGroundingEnabled,
      configured: geminiResolved.configured,
      ready:
        cfg.enableWebSearch &&
        cfg.geminiGroundingEnabled &&
        geminiResolved.configured &&
        isValidHttpUrl(geminiResolved.baseURL) &&
        Boolean(geminiResolvedModel),
      ...(geminiResolved.sourceRef ? { credentialRef: geminiResolved.sourceRef } : {}),
      ...(geminiDisplayEndpoint ? { endpoint: geminiDisplayEndpoint } : {}),
      ...(geminiResolvedModel ? { model: geminiResolvedModel } : {}),
      ...(geminiResolved.misconfiguredReason ? { note: geminiResolved.misconfiguredReason } : {}),
    })

    const openaiResolved = await resolveModelGroundingEndpointAndCredential(ctx, {
      piProviderIds: ['openai'],
      defaultBaseURL: DEFAULT_OPENAI_BASE_URL,
      overrideBaseURL: cfg.openaiBaseURL,
      overrideApiKeyEnv: cfg.openaiApiKeyEnv,
      defaultEnvRefs: ['OPENAI_API_KEY'],
      readValue: false,
    })
    const openaiDisplayEndpoint = sanitizeEndpointForDisplay(openaiResolved.baseURL)
    const openaiResolvedModel = await resolveGroundingModel(ctx, {
      providerId: 'openai-web-search',
      piProviderIds: ['openai'],
      configuredModel: cfg.openaiModel,
    })
    statuses.push({
      id: 'openai-web-search',
      kind: 'model-grounding',
      title: rawModelProviders['openai-web-search'].title ?? 'openai-web-search',
      enabled: cfg.enableWebSearch && cfg.openaiWebSearchEnabled,
      configured: openaiResolved.configured,
      ready:
        cfg.enableWebSearch &&
        cfg.openaiWebSearchEnabled &&
        openaiResolved.configured &&
        isValidHttpUrl(openaiResolved.baseURL) &&
        Boolean(openaiResolvedModel),
      ...(openaiResolved.sourceRef ? { credentialRef: openaiResolved.sourceRef } : {}),
      ...(openaiDisplayEndpoint ? { endpoint: openaiDisplayEndpoint } : {}),
      ...(openaiResolvedModel ? { model: openaiResolvedModel } : {}),
      ...(openaiResolved.misconfiguredReason ? { note: openaiResolved.misconfiguredReason } : {}),
    })

    const claudeResolved = await resolveModelGroundingEndpointAndCredential(ctx, {
      piProviderIds: ['anthropic'],
      defaultBaseURL: DEFAULT_ANTHROPIC_BASE_URL,
      overrideBaseURL: cfg.claudeBaseURL,
      overrideApiKeyEnv: cfg.claudeApiKeyEnv,
      defaultEnvRefs: ['ANTHROPIC_API_KEY'],
      readValue: false,
      strictAnthropicApiKeyOnly: true,
    })
    const claudeDisplayEndpoint = sanitizeEndpointForDisplay(claudeResolved.baseURL)
    const claudeResolvedModel = await resolveGroundingModel(ctx, {
      providerId: 'claude-web-search',
      piProviderIds: ['anthropic'],
      configuredModel: cfg.claudeModel,
    })
    const claudeNote = claudeResolved.oauthRejected
      ? 'OAuth/subscription tokens (sk-ant-oat*) are ignored; configure a standard ANTHROPIC_API_KEY to enable.'
      : claudeResolved.misconfiguredReason
    statuses.push({
      id: 'claude-web-search',
      kind: 'model-grounding',
      title: rawModelProviders['claude-web-search'].title ?? 'claude-web-search',
      enabled: cfg.enableWebSearch && cfg.claudeWebSearchEnabled,
      configured: claudeResolved.configured,
      ready:
        cfg.enableWebSearch &&
        cfg.claudeWebSearchEnabled &&
        claudeResolved.configured &&
        isValidHttpUrl(claudeResolved.baseURL) &&
        Boolean(claudeResolvedModel),
      ...(claudeResolved.sourceRef ? { credentialRef: claudeResolved.sourceRef } : {}),
      ...(claudeDisplayEndpoint ? { endpoint: claudeDisplayEndpoint } : {}),
      ...(claudeResolvedModel ? { model: claudeResolvedModel } : {}),
      ...(claudeNote ? { note: claudeNote } : {}),
    })

    const orResolved = await resolveModelGroundingEndpointAndCredential(ctx, {
      piProviderIds: ['openrouter'],
      defaultBaseURL: DEFAULT_OPENROUTER_BASE_URL,
      overrideBaseURL: cfg.openrouterBaseURL,
      overrideApiKeyEnv: cfg.openrouterApiKeyEnv,
      defaultEnvRefs: ['OPENROUTER_API_KEY'],
      readValue: false,
    })
    const orDisplayEndpoint = sanitizeEndpointForDisplay(orResolved.baseURL)
    const orResolvedModel = await resolveGroundingModel(ctx, {
      providerId: 'openrouter-online',
      piProviderIds: ['openrouter'],
      configuredModel: cfg.openrouterModel,
    })
    statuses.push({
      id: 'openrouter-online',
      kind: 'model-grounding',
      title: rawModelProviders['openrouter-online'].title ?? 'openrouter-online',
      enabled: cfg.enableWebSearch && cfg.openrouterOnlineEnabled,
      configured: orResolved.configured,
      ready:
        cfg.enableWebSearch &&
        cfg.openrouterOnlineEnabled &&
        orResolved.configured &&
        isValidHttpUrl(orResolved.baseURL) &&
        Boolean(orResolvedModel),
      ...(orResolved.sourceRef ? { credentialRef: orResolved.sourceRef } : {}),
      ...(orDisplayEndpoint ? { endpoint: orDisplayEndpoint } : {}),
      ...(orResolvedModel ? { model: orResolvedModel } : {}),
      ...(orResolved.misconfiguredReason ? { note: orResolved.misconfiguredReason } : {}),
    })

    // 4. Third-party search engines (all endpoints stripped of userinfo/query/hash via sanitizeEndpointForDisplay: W-P1-02)
    const bochaRef = cfg.bochaApiKeyEnv || 'BOCHA_API_KEY'
    const bochaConfigured = await isCredentialRefConfigured(ctx, bochaRef)
    const bochaDisplayEndpoint = sanitizeEndpointForDisplay(cfg.bochaBaseURL || DEFAULT_BOCHA_BASE_URL)
    statuses.push({
      id: 'bocha',
      kind: 'third-party',
      title: rawThirdPartyProviders.bocha.title ?? 'bocha',
      enabled: cfg.enableWebSearch,
      configured: bochaConfigured,
      ready: cfg.enableWebSearch && bochaConfigured,
      credentialRef: bochaRef,
      ...(bochaDisplayEndpoint ? { endpoint: bochaDisplayEndpoint } : {}),
    })

    const tavilyRef = cfg.tavilyApiKeyEnv || 'TAVILY_API_KEY'
    const tavilyConfigured = await isCredentialRefConfigured(ctx, tavilyRef)
    const tavilyDisplayEndpoint = sanitizeEndpointForDisplay(cfg.tavilyBaseURL || DEFAULT_TAVILY_BASE_URL)
    statuses.push({
      id: 'tavily',
      kind: 'third-party',
      title: rawThirdPartyProviders.tavily.title ?? 'tavily',
      enabled: cfg.enableWebSearch,
      configured: tavilyConfigured,
      ready: cfg.enableWebSearch && tavilyConfigured,
      credentialRef: tavilyRef,
      ...(tavilyDisplayEndpoint ? { endpoint: tavilyDisplayEndpoint } : {}),
    })

    const braveRef = cfg.braveApiKeyEnv || 'BRAVE_API_KEY'
    const braveConfigured = await isCredentialRefConfigured(ctx, braveRef)
    const braveDisplayEndpoint = sanitizeEndpointForDisplay(cfg.braveBaseURL || DEFAULT_BRAVE_BASE_URL)
    statuses.push({
      id: 'brave',
      kind: 'third-party',
      title: rawThirdPartyProviders.brave.title ?? 'brave',
      enabled: cfg.enableWebSearch,
      configured: braveConfigured,
      ready: cfg.enableWebSearch && braveConfigured,
      credentialRef: braveRef,
      ...(braveDisplayEndpoint ? { endpoint: braveDisplayEndpoint } : {}),
    })

    const searxngConfigured = isValidHttpUrl(cfg.searxngBaseURL)
    const searxngDisplayEndpoint = searxngConfigured ? sanitizeEndpointForDisplay(cfg.searxngBaseURL) : undefined
    statuses.push({
      id: 'searxng',
      kind: 'third-party',
      title: rawThirdPartyProviders.searxng.title ?? 'searxng',
      enabled: cfg.enableWebSearch,
      configured: searxngConfigured,
      ready: cfg.enableWebSearch && searxngConfigured,
      ...(searxngDisplayEndpoint ? { endpoint: searxngDisplayEndpoint } : {}),
    })

    return statuses
  }

  const resolveRouteForDisplay = async (llmProvider?: string): Promise<WebRouteResolution> => {
    const selection = readActiveWebSelection(ctx)
    const effectiveLlm = llmProvider ?? resolveCurrentLlmProvider(ctx)
    const cfg = readSettings()

    if (selection.searchProvider === APSIS_AUTO_PROVIDER_ID) {
      return resolveAutoRoute(
        {
          ctx,
          getConfig: readSettings,
          modelProviders: rawModelProviders,
          thirdPartyProviders: rawThirdPartyProviders,
          deepseekDelegate,
        },
        effectiveLlm,
      )
    }

    if (!cfg.enableWebSearch && registeredDirectProviders.has(selection.searchProvider)) {
      return {
        requestedProvider: selection.searchProvider,
        ...(effectiveLlm ? { llmProvider: effectiveLlm } : {}),
        resolvedProviderId: null,
        kind: 'disabled',
        reason: 'Web search is disabled in Apsis settings (enableWebSearch: false).',
      }
    }

    // Verify the explicitly configured search provider is actually registered & selectable
    // BEFORE trusting ctx.web.searchReady() (which returns true on selection errors in rc.5: W03).
    const registeredSearchIds = ctx.web.listProviders().search.map(p => p.id)
    if (!registeredSearchIds.includes(selection.searchProvider)) {
      return {
        requestedProvider: selection.searchProvider,
        ...(effectiveLlm ? { llmProvider: effectiveLlm } : {}),
        resolvedProviderId: null,
        kind: 'unconfigured',
        reason: `Configured search provider "${selection.searchProvider}" is not registered or has been removed.`,
      }
    }
    const webRuntimeInspect = ctx.web as unknown as {
      selectSearchProvider?: (llmProvider?: string) => unknown
      selectFetchProvider?: () => unknown
    }
    if (typeof webRuntimeInspect.selectSearchProvider === 'function') {
      try {
        webRuntimeInspect.selectSearchProvider(effectiveLlm)
      } catch (err) {
        return {
          requestedProvider: selection.searchProvider,
          ...(effectiveLlm ? { llmProvider: effectiveLlm } : {}),
          resolvedProviderId: null,
          kind: 'unconfigured',
          reason:
            err instanceof Error
              ? err.message
              : `Configured search provider "${selection.searchProvider}" is unavailable.`,
        }
      }
    }

    const explicitReady = await ctx.web.searchReady(effectiveLlm)
    return {
      requestedProvider: selection.searchProvider,
      ...(effectiveLlm ? { llmProvider: effectiveLlm } : {}),
      resolvedProviderId: explicitReady ? selection.searchProvider : null,
      kind: explicitReady ? 'explicit-provider' : 'unconfigured',
      reason: explicitReady
        ? `Explicitly configured search provider "${selection.searchProvider}" is active.`
        : `Explicitly configured search provider "${selection.searchProvider}" is not ready.`,
    }
  }

  const buildSnapshotView = async (
    llmProviderOverride?: string,
    revision = snapshotRevision,
  ): Promise<ApsisWebProvidersSnapshot> => {
    const cfg = readSettings()
    const selection = readActiveWebSelection(ctx)
    const effectiveLlm = llmProviderOverride ?? resolveCurrentLlmProvider(ctx)
    const dsTarget = resolveDeepSeekSearchTarget(ctx)
    const [providers, currentRoute, deepseekApiKeyConfigured, deepseekCrossModelEligible] = await Promise.all([
      buildProviderStatuses(effectiveLlm),
      resolveRouteForDisplay(effectiveLlm),
      isCredentialRefConfigured(ctx, dsTarget.apiKeyEnv),
      isDeepSeekApiKeyReady(ctx),
    ])
    const fetchList = ctx.web.listProviders().fetch
    let fetchSelectable =
      selection.configuredFetchProvider !== undefined
        ? fetchList.some(p => p.id === selection.configuredFetchProvider)
        : fetchList.length > 0
    if (fetchSelectable) {
      const runtimeInspect = ctx.web as unknown as { selectFetchProvider?: () => unknown }
      if (typeof runtimeInspect.selectFetchProvider === 'function') {
        try {
          runtimeInspect.selectFetchProvider()
        } catch {
          fetchSelectable = false
        }
      }
    }
    const fetchHealthy = fetchSelectable && (await ctx.web.fetchReady(effectiveLlm))

    return {
      revision,
      enableWebSearch: cfg.enableWebSearch,
      preferNativeModelSearch: cfg.preferNativeModelSearch,
      allowDeepSeekCrossModelSearch: cfg.allowDeepSeekCrossModelSearch,
      deepseekApiKeyConfigured,
      deepseekCrossModelEligible,
      fallbackThirdPartyProvider: cfg.fallbackThirdPartyProvider,
      activeWebSearchProvider: selection.searchProvider,
      activeWebFetchProvider: selection.fetchProvider,
      fetchHealthy,
      providers,
      currentRoute,
      lastSearch: recentSearches[0] ?? null,
      recentSearches: [...recentSearches],
      lastError,
    }
  }

  let latestRefreshSeq = 0

  const refreshSnapshot = async (llmProvider?: string): Promise<ApsisWebProvidersSnapshot> => {
    const explicitLlm = nonEmptyString(llmProvider)
    if (explicitLlm !== undefined) {
      // Request-scoped preview must NOT overwrite global cachedSnapshot.currentRoute or push misleading SSE ticks
      return buildSnapshotView(explicitLlm, snapshotRevision)
    }
    const refreshSeq = ++latestRefreshSeq
    const built = await buildSnapshotView(undefined, snapshotRevision)
    // Only commit the latest global refresh so a slower earlier refresh never rolls back newer state (P2-04)
    if (disposed || refreshSeq !== latestRefreshSeq) {
      return cachedSnapshot
    }
    cachedSnapshot = {
      ...built,
      revision: ++snapshotRevision,
      lastSearch: recentSearches[0] ?? null,
      recentSearches: [...recentSearches],
      lastError,
    }
    notifySubscribers()
    return cachedSnapshot
  }

  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleRefresh = (): void => {
    if (disposed) return
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refreshSnapshot().catch(err => {
        lastError = {
          at: Date.now(),
          where: 'web:refresh',
          message: redactSecrets(err instanceof Error ? err.message : String(err)),
        }
      })
    }, 30)
    refreshTimer.unref?.()
  }

  const getAllowedCredentialRefs = (): Set<string> => {
    const cfg = readSettings()
    const allowed = new Set<string>(BASE_MANAGED_CREDENTIAL_REFS)
    const configuredRefs = [
      resolveDeepSeekSearchTarget(ctx).apiKeyEnv,
      cfg.bochaApiKeyEnv,
      cfg.tavilyApiKeyEnv,
      cfg.braveApiKeyEnv,
      cfg.geminiApiKeyEnv,
      cfg.openaiApiKeyEnv,
      cfg.claudeApiKeyEnv,
      cfg.openrouterApiKeyEnv,
    ]
    for (const rawRef of configuredRefs) {
      const clean = nonEmptyString(rawRef)
      if (clean && isCredentialRefName(clean) && !ANTHROPIC_FORBIDDEN_OAUTH_REFS.has(clean.toUpperCase())) {
        allowed.add(clean)
      }
    }
    return allowed
  }

  const setCredential = async (ref: string, value: string): Promise<void> => {
    const cleanRef = ref.trim()
    const cleanValue = value.trim()
    if (!isCredentialRefName(cleanRef)) {
      throw new WebError(`Invalid credential reference name "${cleanRef}".`, 'WEB_INVALID_CREDENTIAL_REF')
    }
    if (ANTHROPIC_FORBIDDEN_OAUTH_REFS.has(cleanRef.toUpperCase())) {
      throw new WebError(
        `Ref "${cleanRef}" is an Anthropic OAuth/subscription token and is strictly disallowed here.`,
        'WEB_PROVIDER_OAUTH_DISALLOWED',
      )
    }
    if (cleanValue.length === 0) {
      throw new WebError('Credential value must be non-empty.', 'WEB_INVALID_CREDENTIAL_VALUE')
    }
    if (isAnthropicOAuthTokenValue(cleanValue)) {
      throw new WebError(
        'Personal Anthropic OAuth / subscription tokens (sk-ant-oat*) are strictly disallowed in web-providers credentials.',
        'WEB_PROVIDER_OAUTH_DISALLOWED',
      )
    }
    if (!getAllowedCredentialRefs().has(cleanRef)) {
      throw new WebError(
        `Credential reference "${cleanRef}" is outside @apsis-ai/web-providers scope and cannot be modified through this endpoint.`,
        'WEB_CREDENTIAL_REF_OUT_OF_SCOPE',
      )
    }
    const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
    if (!credentials) {
      throw new WebError(
        'Credentials service is not mounted in this host; export the environment variable instead.',
        'WEB_CREDENTIALS_UNAVAILABLE',
      )
    }
    await credentials.set(credentialRef(cleanRef), cleanValue)
    await refreshSnapshot()
  }

  const unsetCredential = async (ref: string): Promise<void> => {
    const cleanRef = ref.trim()
    if (!isCredentialRefName(cleanRef)) {
      throw new WebError(`Invalid credential reference name "${cleanRef}".`, 'WEB_INVALID_CREDENTIAL_REF')
    }
    if (ANTHROPIC_FORBIDDEN_OAUTH_REFS.has(cleanRef.toUpperCase())) {
      throw new WebError(
        `Ref "${cleanRef}" is an Anthropic OAuth/subscription token and is strictly disallowed here.`,
        'WEB_PROVIDER_OAUTH_DISALLOWED',
      )
    }
    if (!getAllowedCredentialRefs().has(cleanRef)) {
      throw new WebError(
        `Credential reference "${cleanRef}" is outside @apsis-ai/web-providers scope and cannot be removed through this endpoint.`,
        'WEB_CREDENTIAL_REF_OUT_OF_SCOPE',
      )
    }
    const credentials = getOptionalService<CredentialProvider>(ctx, 'credentials')
    if (!credentials) {
      throw new WebError('Credentials service is not mounted in this host.', 'WEB_CREDENTIALS_UNAVAILABLE')
    }
    await credentials.unset(credentialRef(cleanRef))
    await refreshSnapshot()
  }

  const testSearch = async (options: {
    readonly providerId?: string
    readonly query?: string
    readonly llmProvider?: string
    readonly signal?: AbortSignal
  } = {}): Promise<WebSearchTestResult> => {
    const startedAt = Date.now()
    const effectiveSignal = combineLifecycleSignal(options.signal)
    if (disposed || effectiveSignal.aborted) {
      throw new WebError('apsis-web-providers: test search aborted', 'WEB_ABORTED', {
        cause: effectiveSignal.reason,
      })
    }
    const query = nonEmptyString(options.query) ?? 'Apsis'
    const targetId = nonEmptyString(options.providerId) ?? APSIS_AUTO_PROVIDER_ID
    const explicitLlm = nonEmptyString(options.llmProvider)
    const searchReq: WebSearchRequest = {
      query,
      maxResults: 3,
      ...(explicitLlm ? { llmProvider: explicitLlm } : {}),
    }

    let result: WebSearchResult
    let resolvedProviderId: string | null = targetId

    if (targetId === APSIS_AUTO_PROVIDER_ID) {
      const outcome = await apsisAutoProvider.searchForLlmProvider(searchReq, explicitLlm, effectiveSignal)
      result = outcome.result
      resolvedProviderId = outcome.resolution.resolvedProviderId
    } else if (targetId === DEEPSEEK_SEARCH_API_PROVIDER_ID) {
      if (!readSettings().enableWebSearch) {
        throw new WebError(
          'Web search is disabled in Apsis settings (enableWebSearch: false). Local web_fetch remains active.',
          'WEB_SEARCH_DISABLED',
        )
      }
      const effectiveLlm = explicitLlm ?? resolveCurrentLlmProvider(ctx)
      // Direct testing of deepseek-search-api ALWAYS enforces the API-key cross-model contract (P1-01);
      // native DeepSeek account sessions are tested via apsis-auto.
      if (!deepseekDelegate.searchCrossModel) {
        throw new WebError(
          'DeepSeek cross-model search delegate is unavailable.',
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      try {
        result = await deepseekDelegate.searchCrossModel(searchReq, effectiveSignal)
        pushSearchEvent({
          timestamp: Date.now(),
          queryPreview: queryPreview(query),
          ...(effectiveLlm ? { llmProvider: effectiveLlm } : {}),
          resolvedProviderId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
          kind: 'third-party',
          sourceCount: result.sources.length,
          hasSynthesizedContent: Boolean(result.content && result.content.length > 0),
          durationMs: Date.now() - startedAt,
          status: 'ok',
        })
      } catch (error) {
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        pushSearchEvent({
          timestamp: Date.now(),
          queryPreview: queryPreview(query),
          ...(effectiveLlm ? { llmProvider: effectiveLlm } : {}),
          resolvedProviderId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
          kind: 'third-party',
          sourceCount: 0,
          hasSynthesizedContent: false,
          durationMs: Date.now() - startedAt,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    } else {
      const provider = registeredDirectProviders.get(targetId)
      if (!provider) {
        throw new WebError(`Unknown web search provider "${targetId}"`, 'WEB_PROVIDER_CONFIGURED_MISSING')
      }
      result = await provider.search(searchReq, effectiveSignal)
    }

    if (!disposed) {
      await refreshSnapshot()
    }
    return {
      providerId: targetId,
      resolvedProviderId,
      sourceCount: result.sources.length,
      hasContent: Boolean(result.content && result.content.length > 0),
      durationMs: Date.now() - startedAt,
      sampleUrls: result.sources.slice(0, 3).map(s => s.url),
    }
  }

  const service: ApsisWebProvidersService = {
    get isDisposed(): boolean {
      return disposed
    },
    getSnapshot: () => cachedSnapshot,
    refreshSnapshot,
    resolveRoute: llmProvider => resolveRouteForDisplay(llmProvider),
    testSearch,
    setCredential,
    unsetCredential,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisWebProviders', service)

  // Register onto core-infra multiplexed SSE `/api/apsis/stream` under topic `web`
  ctx.inject(['apsisCoreInfra' as never], child => {
    child.effect(() => {
      const infra = getOptionalService<ApsisCoreInfraService>(child, 'apsisCoreInfra')
      if (!infra) return () => {}
      return infra.registerStreamTopic('web', () => cachedSnapshot)
    })
  })

  // Mount authenticated HTTP routes for snapshot and management actions via shared Batch-1 core-infra helper (W-P2-01)
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = getOptionalService<HostConnectionAuthLike>(ctx, 'connection')
        return resolveConnectionRequestRejection(conn, req, 503)
      }

      const offSnapshot = child.webServer.register({
        kind: 'exact',
        path: '/api/apsis/web/snapshot',
        handler: createApsisSnapshotHandler({
          rejectUnauthorized,
          async getSnapshot(req) {
            const url = new URL(req.url ?? '/api/apsis/web/snapshot', 'http://127.0.0.1')
            const llmProvider = nonEmptyString(url.searchParams.get('llmProvider'))
            return llmProvider ? buildSnapshotView(llmProvider) : refreshSnapshot()
          },
        }),
      })

      const offActions = child.webServer.register({
        kind: 'exact',
        path: '/api/apsis/web/actions',
        handler: createApsisActionHandler<WebProvidersClientActionRequest>({
          rejectUnauthorized,
          maxBodyBytes: MAX_WEB_ACTION_BODY_BYTES,
          actionSchemas: WEB_ACTION_SCHEMAS,
          async dispatch(request) {
            switch (request.action) {
              case 'set_credential': {
                await setCredential(request.ref, request.value)
                return { ref: request.ref.trim(), configured: true }
              }
              case 'unset_credential': {
                await unsetCredential(request.ref)
                return { ref: request.ref.trim(), configured: false }
              }
              case 'probe_route': {
                return resolveRouteForDisplay(nonEmptyString(request.llmProvider))
              }
              case 'test_search': {
                return testSearch({
                  ...(nonEmptyString(request.providerId) ? { providerId: request.providerId } : {}),
                  ...(nonEmptyString(request.query) ? { query: request.query } : {}),
                  ...(nonEmptyString(request.llmProvider) ? { llmProvider: request.llmProvider } : {}),
                })
              }
            }
          },
          mapError(err) {
            if (err instanceof WebError) {
              const code = err.code
              if (
                code === 'WEB_INVALID_CREDENTIAL_REF' ||
                code === 'WEB_INVALID_CREDENTIAL_VALUE' ||
                code === 'WEB_PROVIDER_OAUTH_DISALLOWED' ||
                code === 'WEB_PROVIDER_CONFIGURED_MISSING' ||
                code === 'WEB_PROVIDER_MISCONFIGURED'
              ) {
                return { status: 400, code, message: redactSecrets(err.message) }
              }
              if (code === 'WEB_CREDENTIAL_REF_OUT_OF_SCOPE') {
                return { status: 403, code, message: redactSecrets(err.message) }
              }
              if (code === 'WEB_CREDENTIALS_UNAVAILABLE') {
                return { status: 503, code, message: redactSecrets(err.message) }
              }
              return { status: 500, code, message: redactSecrets(err.message) }
            }
            return undefined
          },
        }),
      })

      return () => {
        offSnapshot()
        offActions()
      }
    })
  })

  // Observe live registry / credential / config / model catalog mutations to keep SSE snapshot fresh (P2-03)
  ctx.on('web/providers-changed', () => {
    scheduleRefresh()
  })
  ctx.on('loader/volatile-update', () => {
    scheduleRefresh()
  })
  const untypedOn = ctx as unknown as {
    on(event: string, listener: () => void, options?: { global?: boolean }): () => void
  }
  untypedOn.on('credentials/reference-updated', () => {
    scheduleRefresh()
  })
  untypedOn.on('credentials/record-updated', () => {
    scheduleRefresh()
  })
  untypedOn.on('llm/models-updated', () => {
    scheduleRefresh()
  })
  untypedOn.on('llm/adapters-updated', () => {
    scheduleRefresh()
  })
  untypedOn.on(
    'app-boot/config-reload',
    () => {
      scheduleRefresh()
    },
    { global: true },
  )

  scheduleRefresh()

  ctx.effect(() => () => {
    disposed = true
    lifecycleAbortController.abort(new Error('apsis-web-providers plugin disposed'))
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer)
      refreshTimer = undefined
    }
    for (const dispose of providerDisposers) {
      try {
        dispose()
      } catch {
        // Ignore teardown races
      }
    }
    registeredDirectProviders.clear()
    listeners.clear()
  })
}

export default {
  name,
  inject,
  Config,
  apply,
}
