import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web'
import { isDeepSeekSearchReady, resolveDeepSeekSearchAuth } from '../credentials.js'
import { clampMaxResults, isRecord, nonEmptyString, normalizeSources, requestJson, type FetchLike } from '../http.js'
import {
  APSIS_AUTO_PROVIDER_ID,
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
  THIRD_PARTY_PROVIDER_IDS,
  type FallbackThirdPartyChoice,
  type ModelGroundingProviderId,
  type ThirdPartyProviderId,
  type WebRouteResolution,
} from '../types.js'

export interface DeepSeekSearchDelegate {
  isReady(llmProvider: string | undefined): Promise<boolean>
  search(request: WebSearchRequest, llmProvider: string | undefined, signal?: AbortSignal): Promise<WebSearchResult>
}

export interface ApsisAutoRouterDeps {
  readonly ctx: Context
  readonly getConfig: () => {
    readonly enableWebSearch: boolean
    readonly preferNativeModelSearch: boolean
    readonly fallbackThirdPartyProvider: FallbackThirdPartyChoice
    readonly requestTimeoutMs: number
  }
  readonly modelProviders: Readonly<Record<ModelGroundingProviderId, WebSearchProvider>>
  readonly thirdPartyProviders: Readonly<Record<ThirdPartyProviderId, WebSearchProvider>>
  readonly deepseekDelegate: DeepSeekSearchDelegate
  readonly onRouteExecuted?: (info: {
    readonly query: string
    readonly llmProvider?: string
    readonly resolution: WebRouteResolution
    readonly result?: WebSearchResult
    readonly durationMs: number
    readonly status: 'ok' | 'aborted' | 'error'
    readonly errorMessage?: string
  }) => void
}

/**
 * Pure classification of an LLM provider route id into its native web-search family.
 * Notice:
 * - `openai-codex` (ChatGPT OAuth backend) is intentionally NOT mapped to OpenAI API `openai-web-search`.
 * - All 42+ other pi-ai providers (zai, zai-coding-cn, qwen-token-plan*, moonshotai*, kimi-coding, minimax*,
 *   xai, groq, mistral, together, fireworks, nvidia, amazon-bedrock, azure, google-vertex, github-copilot, etc.)
 *   and custom OpenAI/Anthropic-compatible gateways cleanly return `null` so they fall back to configured third-party search.
 */
export function classifyNativeLlmProvider(
  llmProvider: string | undefined,
): 'deepseek' | ModelGroundingProviderId | null {
  const normalized = nonEmptyString(llmProvider)?.toLowerCase()
  if (!normalized) return null

  if (normalized === 'deepseek-official' || normalized === 'deepseek-account' || normalized === 'deepseek') {
    return 'deepseek'
  }
  if (normalized === 'google' || normalized === 'gemini') {
    return 'gemini-grounding'
  }
  if (normalized === 'openai') {
    return 'openai-web-search'
  }
  if (normalized === 'anthropic') {
    return 'claude-web-search'
  }
  if (normalized === 'openrouter') {
    return 'openrouter-online'
  }
  return null
}

export function resolveCurrentLlmProvider(ctx: Context): string | undefined {
  try {
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    const initiatorProvider = agentsSvc?.currentInitiator()?.session.requestContext()?.provider
    if (initiatorProvider && initiatorProvider.trim().length > 0) {
      return initiatorProvider.trim()
    }
  } catch {
    // Ignore when no active session initiator exists
  }
  try {
    const defaultModelSvc = (
      ctx as unknown as { get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined }
    ).get('agentDefaultModel')
    const defProvider = defaultModelSvc?.currentSelection().provider
    if (defProvider && defProvider.trim().length > 0) {
      return defProvider.trim()
    }
  } catch {
    // Default model service may not be mounted in minimal tests
  }
  return undefined
}

export function mapDeepSeekSearchApiResponse(payload: unknown): WebSearchResult {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new WebError('DeepSeek Search API returned an invalid response body', 'WEB_PROVIDER_ERROR')
  }
  const candidates: (Partial<WebSearchSource> & { url?: string })[] = []
  for (const item of payload.results) {
    if (!isRecord(item)) continue
    const url = nonEmptyString(item.url)
    if (!url) continue
    const title = nonEmptyString(item.title)
    const snippet = nonEmptyString(item.snippet)
    const summary = nonEmptyString(item.summary)
    const publishedAt = nonEmptyString(item.date)
    candidates.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }
  return {
    sources: normalizeSources(candidates),
    truncated: false,
  }
}

export function createDeepSeekNativeDelegate(
  ctx: Context,
  getTimeoutMs: () => number,
  fetchImpl?: FetchLike,
): DeepSeekSearchDelegate {
  return {
    async isReady(llmProvider: string | undefined): Promise<boolean> {
      return isDeepSeekSearchReady(ctx, llmProvider)
    },
    async search(
      request: WebSearchRequest,
      llmProvider: string | undefined,
      signal?: AbortSignal,
    ): Promise<WebSearchResult> {
      const auth = await resolveDeepSeekSearchAuth(ctx, llmProvider)
      if (!auth) {
        throw new WebError(
          'DeepSeek Search API has no configured DEEPSEEK_API_KEY or active DeepSeek account sign-in.',
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      const resp = await requestJson({
        url: auth.endpoint,
        method: 'POST',
        headers: auth.headers,
        body: {
          query: request.query,
          count: clampMaxResults(request.maxResults, 10, 50),
          need_content: false,
        },
        timeoutMs: getTimeoutMs(),
        signal,
        secretsToRedact: [auth.secret],
        providerLabel: DEEPSEEK_SEARCH_API_PROVIDER_ID,
        fetchImpl,
      })
      return mapDeepSeekSearchApiResponse(resp.data)
    },
  }
}

export async function resolveAutoRoute(
  deps: ApsisAutoRouterDeps,
  llmProvider: string | undefined,
): Promise<WebRouteResolution> {
  const cfg = deps.getConfig()
  if (!cfg.enableWebSearch) {
    return {
      requestedProvider: APSIS_AUTO_PROVIDER_ID,
      ...(llmProvider ? { llmProvider } : {}),
      resolvedProviderId: null,
      kind: 'disabled',
      reason: 'Web search is disabled in Apsis settings (enableWebSearch: false); local web_fetch stays active.',
    }
  }

  // 1. Check matching native search backend for DeepSeek / Gemini / OpenAI / Anthropic / OpenRouter
  const nativeFamily = cfg.preferNativeModelSearch ? classifyNativeLlmProvider(llmProvider) : null

  if (nativeFamily === 'deepseek') {
    if (await deps.deepseekDelegate.isReady(llmProvider)) {
      return {
        requestedProvider: APSIS_AUTO_PROVIDER_ID,
        ...(llmProvider ? { llmProvider } : {}),
        resolvedProviderId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
        kind: 'deepseek-native',
        reason: `Routed DeepSeek conversation (${llmProvider ?? 'deepseek'}) to native deepseek-search-api.`,
      }
    }
  } else if (nativeFamily !== null) {
    const provider = deps.modelProviders[nativeFamily]
    if (provider.available() && (await provider.ready?.(llmProvider))) {
      return {
        requestedProvider: APSIS_AUTO_PROVIDER_ID,
        ...(llmProvider ? { llmProvider } : {}),
        resolvedProviderId: nativeFamily,
        kind: 'model-grounding',
        reason: `Routed ${llmProvider ?? nativeFamily} conversation to Route-A model-native grounding (${nativeFamily}).`,
      }
    }
  }

  // 2. Smooth fallback to explicitly configured third-party search engine (zero implicit unknown-provider leakage)
  const fallbackChoice = cfg.fallbackThirdPartyProvider
  if (fallbackChoice !== 'auto') {
    const chosen = deps.thirdPartyProviders[fallbackChoice]
    if (chosen.available() && (await chosen.ready?.(llmProvider))) {
      return {
        requestedProvider: APSIS_AUTO_PROVIDER_ID,
        ...(llmProvider ? { llmProvider } : {}),
        resolvedProviderId: fallbackChoice,
        kind: 'third-party',
        reason: llmProvider
          ? `Routed ${llmProvider} conversation to configured fallback third-party engine (${fallbackChoice}).`
          : `Using configured fallback third-party search engine (${fallbackChoice}).`,
      }
    }
    return {
      requestedProvider: APSIS_AUTO_PROVIDER_ID,
      ...(llmProvider ? { llmProvider } : {}),
      resolvedProviderId: null,
      kind: 'unconfigured',
      reason: `Fallback third-party provider "${fallbackChoice}" is not configured or ready.`,
    }
  }

  for (const thirdPartyId of THIRD_PARTY_PROVIDER_IDS) {
    const candidate = deps.thirdPartyProviders[thirdPartyId]
    if (candidate.available() && (await candidate.ready?.(llmProvider))) {
      return {
        requestedProvider: APSIS_AUTO_PROVIDER_ID,
        ...(llmProvider ? { llmProvider } : {}),
        resolvedProviderId: thirdPartyId,
        kind: 'third-party',
        reason: llmProvider
          ? `Routed ${llmProvider} conversation to configured third-party search engine (${thirdPartyId}).`
          : `Using configured third-party search engine (${thirdPartyId}).`,
      }
    }
  }

  // 3. If no conversation route was specified (or DeepSeek fallback outside third-party), do NOT leak to arbitrary providers.
  return {
    requestedProvider: APSIS_AUTO_PROVIDER_ID,
    ...(llmProvider ? { llmProvider } : {}),
    resolvedProviderId: null,
    kind: 'unconfigured',
    reason: llmProvider
      ? `No ready native or third-party web search provider for "${llmProvider}". Configure a search API key (Bocha/Tavily/Brave), SearXNG URL, or matching model API key.`
      : 'No ready web search provider configured.',
  }
}

export function createApsisAutoSearchProvider(deps: ApsisAutoRouterDeps): WebSearchProvider & {
  resolveRoute(llmProvider?: string): Promise<WebRouteResolution>
  searchForLlmProvider(
    request: WebSearchRequest,
    llmProvider: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly result: WebSearchResult; readonly resolution: WebRouteResolution }>
} {
  const resolveRoute = (llmProvider?: string): Promise<WebRouteResolution> =>
    resolveAutoRoute(deps, llmProvider ?? resolveCurrentLlmProvider(deps.ctx))

  const searchForLlmProvider = async (
    request: WebSearchRequest,
    llmProvider: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly result: WebSearchResult; readonly resolution: WebRouteResolution }> => {
    const startedAt = Date.now()
    const effectiveLlmProvider = llmProvider ?? resolveCurrentLlmProvider(deps.ctx)
    const resolution = await resolveAutoRoute(deps, effectiveLlmProvider)

    if (resolution.kind === 'disabled') {
      throw new WebError(resolution.reason, 'WEB_SEARCH_DISABLED')
    }
    if (!resolution.resolvedProviderId) {
      throw new WebError(resolution.reason, 'WEB_PROVIDER_UNAVAILABLE')
    }

    const targetId = resolution.resolvedProviderId
    try {
      let result: WebSearchResult
      if (targetId === DEEPSEEK_SEARCH_API_PROVIDER_ID) {
        result = await deps.deepseekDelegate.search(request, effectiveLlmProvider, signal)
      } else if (targetId in deps.modelProviders) {
        result = await deps.modelProviders[targetId as ModelGroundingProviderId].search(request, signal)
      } else if (targetId in deps.thirdPartyProviders) {
        result = await deps.thirdPartyProviders[targetId as ThirdPartyProviderId].search(request, signal)
      } else {
        throw new WebError(`apsis-auto resolved unknown search provider "${targetId}"`, 'WEB_PROVIDER_CONFIGURED_MISSING')
      }

      deps.onRouteExecuted?.({
        query: request.query,
        ...(effectiveLlmProvider ? { llmProvider: effectiveLlmProvider } : {}),
        resolution,
        result,
        durationMs: Date.now() - startedAt,
        status: 'ok',
      })
      return { result, resolution }
    } catch (error) {
      const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
      deps.onRouteExecuted?.({
        query: request.query,
        ...(effectiveLlmProvider ? { llmProvider: effectiveLlmProvider } : {}),
        resolution,
        durationMs: Date.now() - startedAt,
        status,
        errorMessage: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  return {
    id: APSIS_AUTO_PROVIDER_ID,
    title: 'Apsis Auto Router / 智能联网路由 (推荐)',
    description: {
      en: 'Recommended default. Routes DeepSeek to native Search API, Gemini/OpenAI/Claude(API key)/OpenRouter to Route-A grounding, and all other 42+ providers cleanly to your configured third-party search engine.',
      zh: '推荐默认源。DeepSeek 对话复用官方搜索 API，Gemini/OpenAI/Claude(仅标准 API Key)/OpenRouter 走幕后原生联网，其余 42+ 模型与自定义中转平滑回退至你配置的第三方搜索引擎。',
    },
    available: () => true,
    ready: async (llmProvider: string | undefined) => {
      const resolution = await resolveAutoRoute(deps, llmProvider)
      return resolution.resolvedProviderId !== null
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const { result } = await searchForLlmProvider(request, undefined, signal)
      return result
    },
    resolveRoute,
    searchForLlmProvider,
  }
}
