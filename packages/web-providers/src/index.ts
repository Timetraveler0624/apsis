import type { IncomingMessage, ServerResponse } from 'node:http'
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
import type { ApsisCoreInfraService, ApsisFieldUiMeta } from '@apsis-ai/core-infra'
import {
  ANTHROPIC_FORBIDDEN_OAUTH_REFS,
  isCredentialRefConfigured,
  isDeepSeekSearchReady,
  readPiAiRouteHints,
  resolveAnthropicApiKeyOnly,
  resolveDeepSeekSearchTarget,
  resolvePiAiApiKey,
} from './credentials.js'
import { isRecord, isValidHttpUrl, nonEmptyString, normalizeBaseUrl, type FetchLike } from './http.js'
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
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENROUTER_BASE_URL,
  DEFAULT_OPENROUTER_MODEL,
  mapClaudeWebSearchResponse,
  mapGeminiGroundingResponse,
  mapOpenAiWebSearchResponse,
  mapOpenRouterOnlineResponse,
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
  mapBochaResponse,
  mapBraveResponse,
  mapClaudeWebSearchResponse,
  mapDeepSeekSearchApiResponse,
  mapGeminiGroundingResponse,
  mapOpenAiWebSearchResponse,
  mapOpenRouterOnlineResponse,
  mapSearxngResponse,
  mapTavilyResponse,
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
  fallbackThirdPartyProvider: z
    .union(['auto', 'bocha', 'tavily', 'brave', 'searxng'] as const)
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
    .max(120_000)
    .default(25_000)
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
    .default(DEFAULT_GEMINI_MODEL)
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
    .default(DEFAULT_OPENAI_MODEL)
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
    .default(DEFAULT_ANTHROPIC_MODEL)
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
    .min(1)
    .max(10)
    .default(3)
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
    .default(DEFAULT_OPENROUTER_MODEL)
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

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

const MAX_RECENT_SEARCHES = 20

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new Error('Request payload too large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as unknown
}

function queryPreview(query: string): string {
  const clean = query.replace(/\s+/gu, ' ').trim()
  return clean.length > 96 ? `${clean.slice(0, 93)}...` : clean
}

function readActiveWebSelection(ctx: Context): { readonly searchProvider: string; readonly fetchProvider: string } {
  const loader = ctx.get('loader')
  let searchProvider = process.env.DSH_WEB_SEARCH_PROVIDER ?? APSIS_AUTO_PROVIDER_ID
  let fetchProvider = process.env.DSH_WEB_FETCH_PROVIDER ?? 'http'
  if (loader) {
    try {
      for (const entry of loader.entries()) {
        if (entry.options.name === '@deepseek-ai/dsh-web' && entry.fiber) {
          const cfg = entry.fiber.effectiveConfig as
            | { searchProvider?: Volatile<string | undefined> | string; fetchProvider?: Volatile<string | undefined> | string }
            | undefined
          const sp = readVolatile(cfg?.searchProvider, undefined)
          const fp = readVolatile(cfg?.fetchProvider, undefined)
          if (sp) searchProvider = sp
          if (fp) fetchProvider = fp
          break
        }
      }
    } catch {
      // Ignore loader inspection errors
    }
  }
  return { searchProvider, fetchProvider }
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
    fallbackThirdPartyProvider: readVolatile<FallbackThirdPartyChoice>(config.fallbackThirdPartyProvider, 'auto'),
    requestTimeoutMs: readVolatile(config.requestTimeoutMs, 25_000),
    geminiGroundingEnabled: readVolatile(config.geminiGroundingEnabled, true),
    geminiModel: readVolatile(config.geminiModel, DEFAULT_GEMINI_MODEL),
    geminiBaseURL: readVolatile(config.geminiBaseURL, ''),
    geminiApiKeyEnv: readVolatile(config.geminiApiKeyEnv, ''),
    openaiWebSearchEnabled: readVolatile(config.openaiWebSearchEnabled, true),
    openaiModel: readVolatile(config.openaiModel, DEFAULT_OPENAI_MODEL),
    openaiBaseURL: readVolatile(config.openaiBaseURL, ''),
    openaiApiKeyEnv: readVolatile(config.openaiApiKeyEnv, ''),
    openaiSearchContextSize: readVolatile<'low' | 'medium' | 'high'>(config.openaiSearchContextSize, 'medium'),
    claudeWebSearchEnabled: readVolatile(config.claudeWebSearchEnabled, true),
    claudeModel: readVolatile(config.claudeModel, DEFAULT_ANTHROPIC_MODEL),
    claudeBaseURL: readVolatile(config.claudeBaseURL, ''),
    claudeApiKeyEnv: readVolatile(config.claudeApiKeyEnv, ''),
    claudeMaxUses: readVolatile(config.claudeMaxUses, 3),
    openrouterOnlineEnabled: readVolatile(config.openrouterOnlineEnabled, true),
    openrouterModel: readVolatile(config.openrouterModel, DEFAULT_OPENROUTER_MODEL),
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

  let cachedSnapshot: ApsisWebProvidersSnapshot = {
    revision: snapshotRevision,
    enableWebSearch: readSettings().enableWebSearch,
    preferNativeModelSearch: readSettings().preferNativeModelSearch,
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
    recentSearches.unshift(event)
    if (recentSearches.length > MAX_RECENT_SEARCHES) {
      recentSearches.length = MAX_RECENT_SEARCHES
    }
    if (event.status === 'error' && event.errorMessage) {
      lastError = {
        at: event.timestamp,
        where: `web:${event.resolvedProviderId}`,
        message: event.errorMessage,
      }
    } else if (event.status === 'ok') {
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
      fetchImpl: overrides.fetchImpl,
    }),
    'openai-web-search': createOpenAiWebSearchProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      fetchImpl: overrides.fetchImpl,
    }),
    'claude-web-search': createClaudeWebSearchProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      fetchImpl: overrides.fetchImpl,
    }),
    'openrouter-online': createOpenRouterOnlineProvider({
      ctx,
      getConfig: readSettings,
      getLedger,
      fetchImpl: overrides.fetchImpl,
    }),
  }

  const rawThirdPartyProviders: Record<ThirdPartyProviderId, WebSearchProvider> = {
    bocha: createBochaSearchProvider({
      ctx,
      getConfig: readSettings,
      fetchImpl: overrides.fetchImpl,
    }),
    tavily: createTavilySearchProvider({
      ctx,
      getConfig: readSettings,
      fetchImpl: overrides.fetchImpl,
    }),
    brave: createBraveSearchProvider({
      ctx,
      getConfig: readSettings,
      fetchImpl: overrides.fetchImpl,
    }),
    searxng: createSearxngSearchProvider({
      ctx,
      getConfig: readSettings,
      fetchImpl: overrides.fetchImpl,
    }),
  }

  const deepseekDelegate: DeepSeekSearchDelegate =
    overrides.deepseekDelegate ?? createDeepSeekNativeDelegate(ctx, () => readSettings().requestTimeoutMs, overrides.fetchImpl)

  const apsisAutoProvider = createApsisAutoSearchProvider({
    ctx,
    getConfig: readSettings,
    modelProviders: rawModelProviders,
    thirdPartyProviders: rawThirdPartyProviders,
    deepseekDelegate,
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

  // Direct-invocation wrapper so explicit provider selections also record telemetry
  const wrapDirectProvider = (
    raw: WebSearchProvider,
    kind: WebRouteResolutionKind,
  ): WebSearchProvider => ({
    id: raw.id,
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    available: () => raw.available(),
    ...(raw.ready ? { ready: (llmProvider: string | undefined) => raw.ready!(llmProvider) } : {}),
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const llmProvider = resolveCurrentLlmProvider(ctx)
      try {
        const result = await raw.search(request, signal)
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
    statuses.push({
      id: DEEPSEEK_SEARCH_API_PROVIDER_ID,
      kind: 'deepseek-native',
      title: 'DeepSeek Search API (Native)',
      enabled: cfg.enableWebSearch && cfg.preferNativeModelSearch,
      configured: dsReady,
      ready: cfg.enableWebSearch && dsReady,
      credentialRef: dsTarget.apiKeyEnv,
      endpoint: dsTarget.baseURL,
    })

    // 3. Route-A model-native grounding providers
    const geminiCred = await resolvePiAiApiKey(ctx, {
      piProviderIds: ['google', 'gemini'],
      overrideRef: cfg.geminiApiKeyEnv,
      defaultEnvRefs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      readValue: false,
    })
    const geminiBase = normalizeBaseUrl(
      nonEmptyString(cfg.geminiBaseURL) ?? readPiAiRouteHints(ctx, ['google', 'gemini']).baseURL ?? DEFAULT_GEMINI_BASE_URL,
    )
    statuses.push({
      id: 'gemini-grounding',
      kind: 'model-grounding',
      title: rawModelProviders['gemini-grounding'].title ?? 'gemini-grounding',
      enabled: cfg.enableWebSearch && cfg.geminiGroundingEnabled,
      configured: geminiCred.configured,
      ready: cfg.enableWebSearch && cfg.geminiGroundingEnabled && geminiCred.configured,
      ...(geminiCred.sourceRef ? { credentialRef: geminiCred.sourceRef } : {}),
      endpoint: geminiBase,
      model: nonEmptyString(cfg.geminiModel) ?? DEFAULT_GEMINI_MODEL,
    })

    const openaiCred = await resolvePiAiApiKey(ctx, {
      piProviderIds: ['openai'],
      overrideRef: cfg.openaiApiKeyEnv,
      defaultEnvRefs: ['OPENAI_API_KEY'],
      readValue: false,
    })
    const openaiBase = normalizeBaseUrl(
      nonEmptyString(cfg.openaiBaseURL) ?? readPiAiRouteHints(ctx, ['openai']).baseURL ?? DEFAULT_OPENAI_BASE_URL,
    )
    statuses.push({
      id: 'openai-web-search',
      kind: 'model-grounding',
      title: rawModelProviders['openai-web-search'].title ?? 'openai-web-search',
      enabled: cfg.enableWebSearch && cfg.openaiWebSearchEnabled,
      configured: openaiCred.configured,
      ready: cfg.enableWebSearch && cfg.openaiWebSearchEnabled && openaiCred.configured,
      ...(openaiCred.sourceRef ? { credentialRef: openaiCred.sourceRef } : {}),
      endpoint: openaiBase,
      model: nonEmptyString(cfg.openaiModel) ?? DEFAULT_OPENAI_MODEL,
    })

    const claudeCred = await resolveAnthropicApiKeyOnly(ctx, {
      overrideRef: cfg.claudeApiKeyEnv,
      readValue: false,
    })
    const claudeBase = normalizeBaseUrl(
      nonEmptyString(cfg.claudeBaseURL) ?? readPiAiRouteHints(ctx, ['anthropic']).baseURL ?? DEFAULT_ANTHROPIC_BASE_URL,
    )
    statuses.push({
      id: 'claude-web-search',
      kind: 'model-grounding',
      title: rawModelProviders['claude-web-search'].title ?? 'claude-web-search',
      enabled: cfg.enableWebSearch && cfg.claudeWebSearchEnabled,
      configured: claudeCred.configured,
      ready: cfg.enableWebSearch && cfg.claudeWebSearchEnabled && claudeCred.configured,
      ...(claudeCred.sourceRef ? { credentialRef: claudeCred.sourceRef } : {}),
      endpoint: claudeBase,
      model: nonEmptyString(cfg.claudeModel) ?? DEFAULT_ANTHROPIC_MODEL,
      ...(claudeCred.oauthRejected
        ? { note: 'OAuth/subscription tokens are ignored; configure a standard ANTHROPIC_API_KEY to enable.' }
        : {}),
    })

    const orCred = await resolvePiAiApiKey(ctx, {
      piProviderIds: ['openrouter'],
      overrideRef: cfg.openrouterApiKeyEnv,
      defaultEnvRefs: ['OPENROUTER_API_KEY'],
      readValue: false,
    })
    const orBase = normalizeBaseUrl(
      nonEmptyString(cfg.openrouterBaseURL) ?? readPiAiRouteHints(ctx, ['openrouter']).baseURL ?? DEFAULT_OPENROUTER_BASE_URL,
    )
    statuses.push({
      id: 'openrouter-online',
      kind: 'model-grounding',
      title: rawModelProviders['openrouter-online'].title ?? 'openrouter-online',
      enabled: cfg.enableWebSearch && cfg.openrouterOnlineEnabled,
      configured: orCred.configured,
      ready: cfg.enableWebSearch && cfg.openrouterOnlineEnabled && orCred.configured,
      ...(orCred.sourceRef ? { credentialRef: orCred.sourceRef } : {}),
      endpoint: orBase,
      model: nonEmptyString(cfg.openrouterModel) ?? DEFAULT_OPENROUTER_MODEL,
    })

    // 4. Third-party search engines
    const bochaRef = cfg.bochaApiKeyEnv || 'BOCHA_API_KEY'
    const bochaConfigured = await isCredentialRefConfigured(ctx, bochaRef)
    statuses.push({
      id: 'bocha',
      kind: 'third-party',
      title: rawThirdPartyProviders.bocha.title ?? 'bocha',
      enabled: cfg.enableWebSearch,
      configured: bochaConfigured,
      ready: cfg.enableWebSearch && bochaConfigured,
      credentialRef: bochaRef,
      endpoint: cfg.bochaBaseURL || DEFAULT_BOCHA_BASE_URL,
    })

    const tavilyRef = cfg.tavilyApiKeyEnv || 'TAVILY_API_KEY'
    const tavilyConfigured = await isCredentialRefConfigured(ctx, tavilyRef)
    statuses.push({
      id: 'tavily',
      kind: 'third-party',
      title: rawThirdPartyProviders.tavily.title ?? 'tavily',
      enabled: cfg.enableWebSearch,
      configured: tavilyConfigured,
      ready: cfg.enableWebSearch && tavilyConfigured,
      credentialRef: tavilyRef,
      endpoint: cfg.tavilyBaseURL || DEFAULT_TAVILY_BASE_URL,
    })

    const braveRef = cfg.braveApiKeyEnv || 'BRAVE_API_KEY'
    const braveConfigured = await isCredentialRefConfigured(ctx, braveRef)
    statuses.push({
      id: 'brave',
      kind: 'third-party',
      title: rawThirdPartyProviders.brave.title ?? 'brave',
      enabled: cfg.enableWebSearch,
      configured: braveConfigured,
      ready: cfg.enableWebSearch && braveConfigured,
      credentialRef: braveRef,
      endpoint: cfg.braveBaseURL || DEFAULT_BRAVE_BASE_URL,
    })

    const searxngConfigured = isValidHttpUrl(cfg.searxngBaseURL)
    statuses.push({
      id: 'searxng',
      kind: 'third-party',
      title: rawThirdPartyProviders.searxng.title ?? 'searxng',
      enabled: cfg.enableWebSearch,
      configured: searxngConfigured,
      ready: cfg.enableWebSearch && searxngConfigured,
      ...(searxngConfigured ? { endpoint: normalizeBaseUrl(cfg.searxngBaseURL) } : {}),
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

  const refreshSnapshot = async (llmProvider?: string): Promise<ApsisWebProvidersSnapshot> => {
    const cfg = readSettings()
    const selection = readActiveWebSelection(ctx)
    const effectiveLlm = llmProvider ?? resolveCurrentLlmProvider(ctx)
    const [providers, currentRoute] = await Promise.all([
      buildProviderStatuses(effectiveLlm),
      resolveRouteForDisplay(effectiveLlm),
    ])
    const fetchList = ctx.web.listProviders().fetch
    const fetchHealthy = fetchList.length > 0 && (await ctx.web.fetchReady(effectiveLlm))

    cachedSnapshot = {
      revision: ++snapshotRevision,
      enableWebSearch: cfg.enableWebSearch,
      preferNativeModelSearch: cfg.preferNativeModelSearch,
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
          message: err instanceof Error ? err.message : String(err),
        }
      })
    }, 30)
    refreshTimer.unref?.()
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
    const query = nonEmptyString(options.query) ?? 'Apsis DeepSeek Harness latest status'
    const targetId = nonEmptyString(options.providerId) ?? APSIS_AUTO_PROVIDER_ID

    let result: WebSearchResult
    let resolvedProviderId: string | null = targetId

    if (targetId === APSIS_AUTO_PROVIDER_ID) {
      const outcome = await apsisAutoProvider.searchForLlmProvider({ query, maxResults: 3 }, options.llmProvider, options.signal)
      result = outcome.result
      resolvedProviderId = outcome.resolution.resolvedProviderId
    } else if (targetId === DEEPSEEK_SEARCH_API_PROVIDER_ID) {
      result = await deepseekDelegate.search({ query, maxResults: 3 }, options.llmProvider, options.signal)
    } else {
      const provider = registeredDirectProviders.get(targetId)
      if (!provider) {
        throw new WebError(`Unknown web search provider "${targetId}"`, 'WEB_PROVIDER_CONFIGURED_MISSING')
      }
      result = await provider.search({ query, maxResults: 3 }, options.signal)
    }

    await refreshSnapshot(options.llmProvider)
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

  // Mount authenticated HTTP routes for snapshot and management actions
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = getOptionalService<HostConnectionGate>(ctx, 'connection')
        if (!conn || typeof conn.requestRejection !== 'function') return 503
        return conn.requestRejection(req)
      }

      const offSnapshot = child.webServer.register({
        kind: 'exact',
        path: '/api/apsis/web/snapshot',
        async handler(req, res) {
          const rejected = rejectUnauthorized(req)
          if (rejected !== undefined) {
            sendJson(res, rejected, { ok: false, error: 'Unauthorized' })
            return
          }
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
            return
          }
          try {
            const url = new URL(req.url ?? '/api/apsis/web/snapshot', 'http://127.0.0.1')
            const llmProvider = nonEmptyString(url.searchParams.get('llmProvider'))
            const snap = await refreshSnapshot(llmProvider)
            sendJson(res, 200, snap)
          } catch (err) {
            sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
          }
        },
      })

      const offActions = child.webServer.register({
        kind: 'exact',
        path: '/api/apsis/web/actions',
        async handler(req, res) {
          const rejected = rejectUnauthorized(req)
          if (rejected !== undefined) {
            sendJson(res, rejected, { ok: false, error: 'Unauthorized' })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
            return
          }
          try {
            const body = await readJsonBody(req)
            if (!isRecord(body) || typeof body.action !== 'string') {
              sendJson(res, 400, { ok: false, error: 'Invalid action payload' })
              return
            }
            const request = body as unknown as WebProvidersClientActionRequest
            let result: unknown
            switch (request.action) {
              case 'set_credential': {
                await setCredential(String(request.ref ?? ''), String(request.value ?? ''))
                result = { ref: request.ref, configured: true }
                break
              }
              case 'unset_credential': {
                await unsetCredential(String(request.ref ?? ''))
                result = { ref: request.ref, configured: false }
                break
              }
              case 'probe_route': {
                result = await resolveRouteForDisplay(nonEmptyString(request.llmProvider))
                break
              }
              case 'test_search': {
                result = await testSearch({
                  ...(nonEmptyString(request.providerId) ? { providerId: request.providerId } : {}),
                  ...(nonEmptyString(request.query) ? { query: request.query } : {}),
                  ...(nonEmptyString(request.llmProvider) ? { llmProvider: request.llmProvider } : {}),
                })
                break
              }
              default: {
                sendJson(res, 400, { ok: false, error: `Unknown action "${String((body as { action: unknown }).action)}"` })
                return
              }
            }
            sendJson(res, 200, { ok: true, result })
          } catch (err) {
            const code = err instanceof WebError ? err.code : undefined
            const status =
              code === 'WEB_INVALID_CREDENTIAL_REF' ||
              code === 'WEB_INVALID_CREDENTIAL_VALUE' ||
              code === 'WEB_PROVIDER_OAUTH_DISALLOWED'
                ? 400
                : 500
            sendJson(res, status, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              ...(code ? { code } : {}),
            })
          }
        },
      })

      return () => {
        offSnapshot()
        offActions()
      }
    })
  })

  // Observe live registry / credential / config mutations to keep SSE snapshot fresh
  ctx.on('web/providers-changed', () => {
    scheduleRefresh()
  })
  ctx.on('loader/volatile-update', () => {
    scheduleRefresh()
  })
  ;(ctx as unknown as { on(event: string, listener: () => void): () => void }).on(
    'credentials/reference-updated',
    () => {
      scheduleRefresh()
    },
  )
  ;(ctx as unknown as { on(event: string, listener: () => void): () => void }).on(
    'credentials/record-updated',
    () => {
      scheduleRefresh()
    },
  )

  scheduleRefresh()

  ctx.effect(() => () => {
    disposed = true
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
