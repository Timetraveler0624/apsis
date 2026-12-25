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
import {
  isDeepSeekApiKeyReady,
  isDeepSeekSearchReady,
  resolveDeepSeekApiKeyAuth,
  resolveDeepSeekSearchAuth,
  resolveDeepSeekSearchTarget,
} from '../credentials.js'
import {
  ApsisWebHttpError,
  clampMaxResults,
  isRecord,
  nonEmptyString,
  normalizeSources,
  requestJson,
  throwIfAborted,
  type FetchLike,
} from '../http.js'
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
  isCrossModelReady?(): Promise<boolean>
  searchCrossModel?(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

export interface ApsisAutoRouterDeps {
  readonly ctx: Context
  readonly getConfig: () => {
    readonly enableWebSearch: boolean
    readonly preferNativeModelSearch: boolean
    readonly allowDeepSeekCrossModelSearch?: boolean
    readonly fallbackThirdPartyProvider: FallbackThirdPartyChoice
    readonly requestTimeoutMs: number
  }
  readonly modelProviders: Readonly<Record<ModelGroundingProviderId, WebSearchProvider>>
  readonly thirdPartyProviders: Readonly<Record<ThirdPartyProviderId, WebSearchProvider>>
  readonly deepseekDelegate: DeepSeekSearchDelegate
  readonly lifecycleSignal?: AbortSignal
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

export interface ActiveLlmSelection {
  readonly provider?: string
  readonly model?: string
}

export function resolveCurrentLlmSelection(ctx: Context): ActiveLlmSelection | undefined {
  try {
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    const initiator = agentsSvc?.currentInitiator()
    const reqCtx = initiator?.session.requestContext() as { provider?: unknown; model?: unknown } | undefined
    const reqProvider = nonEmptyString(reqCtx?.provider)
    const reqModel = nonEmptyString(reqCtx?.model)
    if (reqProvider) {
      return {
        provider: reqProvider,
        ...(reqModel !== undefined ? { model: reqModel } : {}),
      }
    }
    const agentModelCurrent = (
      initiator as { model?: { current?: () => { provider?: unknown; model?: unknown } | undefined } } | undefined
    )?.model?.current?.()
    const curProvider = nonEmptyString(agentModelCurrent?.provider)
    const curModel = nonEmptyString(agentModelCurrent?.model)
    if (curProvider) {
      return {
        provider: curProvider,
        ...(curModel !== undefined ? { model: curModel } : {}),
      }
    }
  } catch {
    // Ignore when no active session initiator exists
  }
  try {
    const defaultModelSvc = (
      ctx as unknown as { get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined }
    ).get('agentDefaultModel')
    const selection = defaultModelSvc?.currentSelection() as { provider?: unknown; model?: unknown } | undefined
    const defProvider = nonEmptyString(selection?.provider)
    const defModel = nonEmptyString(selection?.model)
    if (defProvider) {
      return {
        provider: defProvider,
        ...(defModel !== undefined ? { model: defModel } : {}),
      }
    }
  } catch {
    // Default model service may not be mounted in minimal tests
  }
  return undefined
}

export function resolveCurrentLlmProvider(ctx: Context): string | undefined {
  return resolveCurrentLlmSelection(ctx)?.provider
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

const DEEPSEEK_ORI_QUESTION_MAX_CHARS = 128

function boundedOriginalQuestion(question: string | undefined): string | undefined {
  const collapsed = question?.replace(/\s+/gu, ' ').trim() ?? ''
  if (collapsed.length === 0) return undefined
  return Array.from(collapsed).slice(0, DEEPSEEK_ORI_QUESTION_MAX_CHARS).join('')
}

function readLatestUserQuestionFromSession(ctx: Context): string | undefined {
  try {
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    const session = agentsSvc?.currentInitiator()?.session
    if (!session || typeof session.deriveMessages !== 'function') return undefined
    const messages = session.deriveMessages()
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (!msg || msg.role !== 'user') continue
      const sourceKind = (msg as { source?: { kind?: unknown } }).source?.kind
      if (sourceKind !== 'user') continue
      if (Array.isArray(msg.content)) {
        const texts = msg.content
          .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
        const joined = texts.join('\n').trim()
        if (joined.length > 0) return joined
      }
    }
  } catch {
    // Ignore when agents/session services are absent
  }
  return undefined
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function combineSignals(...signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined)
  if (present.length === 0) return undefined
  if (present.length === 1) return present[0]
  return AbortSignal.any(present)
}

export function createDeepSeekNativeDelegate(
  ctx: Context,
  getTimeoutMs: () => number,
  fetchImpl?: FetchLike,
  lifecycleSignal?: AbortSignal,
): DeepSeekSearchDelegate {
  // Sliding 1-second start-time window matching upstream @deepseek-ai/dsh-web-deepseek-api (5 req/s default) (W-P2-03)
  const starts: number[] = []

  const throwIfCancelledOrRevoked = (
    callerSignal: AbortSignal | undefined,
    revokedSignal: AbortSignal | undefined,
  ): void => {
    if (callerSignal?.aborted || lifecycleSignal?.aborted) {
      throw new WebError(`${DEEPSEEK_SEARCH_API_PROVIDER_ID}: web search aborted`, 'WEB_ABORTED', {
        cause: callerSignal?.aborted ? callerSignal.reason : lifecycleSignal?.reason,
      })
    }
    if (revokedSignal?.aborted) {
      throw new WebError(
        'The DeepSeek account signed out before this web search request finished. Sign in to DeepSeek again to retry.',
        'WEB_PROVIDER_ERROR',
        { cause: revokedSignal.reason },
      )
    }
  }

  const waitForRequestSlot = async (
    limit: number,
    callerSignal: AbortSignal | undefined,
    revokedSignal: AbortSignal | undefined,
  ): Promise<void> => {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 5
    const combinedWaitSignal = combineSignals(callerSignal, lifecycleSignal, revokedSignal)
    for (;;) {
      throwIfCancelledOrRevoked(callerSignal, revokedSignal)
      const now = performance.now()
      let oldest = starts[0]
      while (oldest !== undefined && oldest < now - 1_000) {
        starts.shift()
        oldest = starts[0]
      }
      if (oldest === undefined || starts.length < safeLimit) {
        starts.push(now)
        return
      }
      await abortableDelay(oldest + 1_001 - now, combinedWaitSignal)
    }
  }

  const executeSearchWithAuth = async (
    request: WebSearchRequest,
    auth: {
      readonly kind: 'account' | 'api-key'
      readonly endpoint: string
      readonly headers: Readonly<Record<string, string>>
      readonly secret: string
      readonly secrets?: readonly string[]
      readonly rejectToken?: () => Promise<void>
      readonly revoked?: AbortSignal
    },
    options: { readonly includeOriginalQuestion: boolean },
    signal?: AbortSignal,
  ): Promise<WebSearchResult> => {
    const target = resolveDeepSeekSearchTarget(ctx)
    await waitForRequestSlot(target.requestsPerSecond, signal, auth.revoked)
    throwIfCancelledOrRevoked(signal, auth.revoked)

    const effectiveSignal = combineSignals(signal, lifecycleSignal, auth.revoked)
    const countBound = Math.min(target.count, clampMaxResults(request.maxResults, target.count, 50))
    const oriQuestion =
      options.includeOriginalQuestion && target.sendOriginalQuestion
        ? boundedOriginalQuestion(readLatestUserQuestionFromSession(ctx) ?? request.query)
        : undefined

    try {
      const resp = await requestJson({
        url: auth.endpoint,
        method: 'POST',
        headers: auth.headers,
        body: {
          query: request.query,
          count: countBound,
          need_content: false,
          ...(oriQuestion !== undefined ? { ori_question: oriQuestion } : {}),
        },
        timeoutMs: getTimeoutMs(),
        signal: effectiveSignal,
        secretsToRedact: auth.secrets && auth.secrets.length > 0 ? auth.secrets : [auth.secret],
        providerLabel: DEEPSEEK_SEARCH_API_PROVIDER_ID,
        fetchImpl,
      })
      throwIfCancelledOrRevoked(signal, auth.revoked)
      return mapDeepSeekSearchApiResponse(resp.data)
    } catch (error) {
      if (auth.revoked?.aborted && !signal?.aborted && !lifecycleSignal?.aborted) {
        throw new WebError(
          'The DeepSeek account signed out before this web search request finished. Sign in to DeepSeek again to retry.',
          'WEB_PROVIDER_ERROR',
          { cause: auth.revoked.reason ?? error },
        )
      }
      // Align with upstream transport.ts: HTTP 401 with an account token invalidates the rejected token
      if (error instanceof ApsisWebHttpError && error.httpStatus === 401 && auth.kind === 'account') {
        try {
          await auth.rejectToken?.()
        } catch {
          // Report the original 401 failure even if credential removal fails
        }
      }
      throw error
    }
  }

  return {
    async isReady(llmProvider: string | undefined): Promise<boolean> {
      return isDeepSeekSearchReady(ctx, llmProvider)
    },
    async isCrossModelReady(): Promise<boolean> {
      return isDeepSeekApiKeyReady(ctx)
    },
    async search(
      request: WebSearchRequest,
      llmProvider: string | undefined,
      signal?: AbortSignal,
    ): Promise<WebSearchResult> {
      throwIfCancelledOrRevoked(signal, undefined)
      const auth = await resolveDeepSeekSearchAuth(ctx, llmProvider)
      if (!auth) {
        throw new WebError(
          'DeepSeek Search API has no configured DEEPSEEK_API_KEY or active DeepSeek account sign-in.',
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      return executeSearchWithAuth(request, auth, { includeOriginalQuestion: true }, signal)
    },
    async searchCrossModel(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      throwIfCancelledOrRevoked(signal, undefined)
      const auth = await resolveDeepSeekApiKeyAuth(ctx)
      if (!auth) {
        throw new WebError(
          'DeepSeek cross-model search requires DEEPSEEK_API_KEY; DeepSeek account sign-in alone cannot be reused by other models.',
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      // Cross-model reuse sends only the model-crafted search query, never raw user turns from another vendor's chat (P1-03)
      return executeSearchWithAuth(request, auth, { includeOriginalQuestion: false }, signal)
    },
  }
}

async function resolveThirdPartyFallback(
  deps: ApsisAutoRouterDeps,
  llmProvider: string | undefined,
  excludeProviderId?: string,
): Promise<{
  readonly providerId: typeof DEEPSEEK_SEARCH_API_PROVIDER_ID | ThirdPartyProviderId
  readonly resolution: WebRouteResolution
} | null> {
  const cfg = deps.getConfig()
  if (!cfg.enableWebSearch) return null
  const allowDeepSeekCrossModel = cfg.allowDeepSeekCrossModelSearch !== false
  const fallbackChoice = cfg.fallbackThirdPartyProvider

  const canUseDeepSeekCrossModel = async (): Promise<boolean> => {
    if (!allowDeepSeekCrossModel) return false
    if (excludeProviderId === DEEPSEEK_SEARCH_API_PROVIDER_ID) return false
    if (!deps.deepseekDelegate.isCrossModelReady) return false
    return deps.deepseekDelegate.isCrossModelReady()
  }

  if (fallbackChoice === DEEPSEEK_SEARCH_API_PROVIDER_ID) {
    if (await canUseDeepSeekCrossModel()) {
      return {
        providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
        resolution: {
          requestedProvider: APSIS_AUTO_PROVIDER_ID,
          ...(llmProvider ? { llmProvider } : {}),
          resolvedProviderId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
          kind: 'third-party',
          reason: llmProvider
            ? `Routed ${llmProvider} conversation to configured general search engine (deepseek-search-api).`
            : 'Using configured general search engine (deepseek-search-api).',
        },
      }
    }
    return null
  }

  if (fallbackChoice !== 'auto') {
    if (excludeProviderId === fallbackChoice) return null
    const chosen = deps.thirdPartyProviders[fallbackChoice]
    if (chosen.available() && (await chosen.ready?.(llmProvider))) {
      return {
        providerId: fallbackChoice,
        resolution: {
          requestedProvider: APSIS_AUTO_PROVIDER_ID,
          ...(llmProvider ? { llmProvider } : {}),
          resolvedProviderId: fallbackChoice,
          kind: 'third-party',
          reason: llmProvider
            ? `Routed ${llmProvider} conversation to configured fallback third-party engine (${fallbackChoice}).`
            : `Using configured fallback third-party search engine (${fallbackChoice}).`,
        },
      }
    }
    return null
  }

  if (await canUseDeepSeekCrossModel()) {
    return {
      providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
      resolution: {
        requestedProvider: APSIS_AUTO_PROVIDER_ID,
        ...(llmProvider ? { llmProvider } : {}),
        resolvedProviderId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
        kind: 'third-party',
        reason: llmProvider
          ? `Routed ${llmProvider} conversation to general search engine (deepseek-search-api via DEEPSEEK_API_KEY).`
          : 'Using general search engine (deepseek-search-api via DEEPSEEK_API_KEY).',
      },
    }
  }

  for (const thirdPartyId of THIRD_PARTY_PROVIDER_IDS) {
    if (excludeProviderId === thirdPartyId) continue
    const candidate = deps.thirdPartyProviders[thirdPartyId]
    if (candidate.available() && (await candidate.ready?.(llmProvider))) {
      return {
        providerId: thirdPartyId,
        resolution: {
          requestedProvider: APSIS_AUTO_PROVIDER_ID,
          ...(llmProvider ? { llmProvider } : {}),
          resolvedProviderId: thirdPartyId,
          kind: 'third-party',
          reason: llmProvider
            ? `Routed ${llmProvider} conversation to configured third-party search engine (${thirdPartyId}).`
            : `Using configured third-party search engine (${thirdPartyId}).`,
        },
      }
    }
  }
  return null
}

/**
 * Determine whether a runtime native search failure should smoothly fall back to a configured
 * third-party search engine under `apsis-auto` (W-P2-06).
 */
export function isFallbackableNativeSearchError(error: unknown): boolean {
  if (error instanceof WebError) {
    if (
      error.code === 'WEB_ABORTED' ||
      error.code === 'WEB_SEARCH_DISABLED' ||
      error.code === 'WEB_BUDGET_EXCEEDED'
    ) {
      return false
    }
    if (
      error.code === 'WEB_PROVIDER_OAUTH_DISALLOWED' ||
      error.code === 'WEB_PROVIDER_CREDENTIAL_MISSING' ||
      error.code === 'WEB_PROVIDER_MISCONFIGURED' ||
      error.code === 'WEB_PROVIDER_UNSUPPORTED_TOOL'
    ) {
      return true
    }
  }
  if (error instanceof ApsisWebHttpError) {
    if (error.httpStatus === 401 || error.httpStatus === 403 || error.httpStatus === 404) {
      return true
    }
    if (
      error.httpStatus === 400 &&
      /tool|web_search|google_search|grounding|plugin|not supported|unsupported|unknown field|invalid.*tool/iu.test(
        error.message,
      )
    ) {
      return true
    }
  }
  if (
    error instanceof WebError &&
    error.code === 'WEB_PROVIDER_ERROR' &&
    /tool.*not.*support|unsupported.*tool|web_search_tool_result_error/iu.test(error.message)
  ) {
    return true
  }
  return false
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
  const fallbackHit = await resolveThirdPartyFallback(deps, llmProvider)
  if (fallbackHit) {
    return fallbackHit.resolution
  }
  if (fallbackChoice !== 'auto') {
    return {
      requestedProvider: APSIS_AUTO_PROVIDER_ID,
      ...(llmProvider ? { llmProvider } : {}),
      resolvedProviderId: null,
      kind: 'unconfigured',
      reason: `Fallback third-party provider "${fallbackChoice}" is not configured or ready.`,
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
    const effectiveSignal = combineSignals(signal, deps.lifecycleSignal)
    throwIfAborted(effectiveSignal, APSIS_AUTO_PROVIDER_ID)
    const effectiveLlmProvider =
      nonEmptyString(llmProvider) ?? nonEmptyString(request.llmProvider) ?? resolveCurrentLlmProvider(deps.ctx)
    const resolution = await resolveAutoRoute(deps, effectiveLlmProvider)
    throwIfAborted(effectiveSignal, APSIS_AUTO_PROVIDER_ID)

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
        if (resolution.kind === 'third-party' && deps.deepseekDelegate.searchCrossModel) {
          result = await deps.deepseekDelegate.searchCrossModel(request, effectiveSignal)
        } else {
          result = await deps.deepseekDelegate.search(request, effectiveLlmProvider, effectiveSignal)
        }
      } else if (targetId in deps.modelProviders) {
        result = await deps.modelProviders[targetId as ModelGroundingProviderId].search(request, effectiveSignal)
      } else if (targetId in deps.thirdPartyProviders) {
        result = await deps.thirdPartyProviders[targetId as ThirdPartyProviderId].search(request, effectiveSignal)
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
      // W-P2-06: On runtime 401/403/404 or unsupported-tool failure from a native search backend,
      // smoothly fall back to a ready general/third-party search engine before surfacing an error.
      const isNativeAttempt = resolution.kind === 'model-grounding' || resolution.kind === 'deepseek-native'
      if (isNativeAttempt && !effectiveSignal?.aborted && isFallbackableNativeSearchError(error)) {
        const fallback = await resolveThirdPartyFallback(deps, effectiveLlmProvider, targetId)
        if (fallback && !effectiveSignal?.aborted) {
          const fallbackResolution: WebRouteResolution = {
            ...fallback.resolution,
            reason: `Native search (${targetId}) failed at runtime (${error instanceof Error ? error.message.slice(0, 120) : String(error)}); fell back to ${fallback.providerId}.`,
          }
          try {
            const fallbackResult =
              fallback.providerId === DEEPSEEK_SEARCH_API_PROVIDER_ID
                ? deps.deepseekDelegate.searchCrossModel
                  ? await deps.deepseekDelegate.searchCrossModel(request, effectiveSignal)
                  : await deps.deepseekDelegate.search(request, 'deepseek-official', effectiveSignal)
                : await deps.thirdPartyProviders[fallback.providerId].search(request, effectiveSignal)
            deps.onRouteExecuted?.({
              query: request.query,
              ...(effectiveLlmProvider ? { llmProvider: effectiveLlmProvider } : {}),
              resolution: fallbackResolution,
              result: fallbackResult,
              durationMs: Date.now() - startedAt,
              status: 'ok',
            })
            return { result: fallbackResult, resolution: fallbackResolution }
          } catch (fallbackError) {
            const fbStatus =
              fallbackError instanceof WebError && fallbackError.code === 'WEB_ABORTED' ? 'aborted' : 'error'
            deps.onRouteExecuted?.({
              query: request.query,
              ...(effectiveLlmProvider ? { llmProvider: effectiveLlmProvider } : {}),
              resolution: fallbackResolution,
              durationMs: Date.now() - startedAt,
              status: fbStatus,
              errorMessage: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            })
            throw fallbackError
          }
        }
      }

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
      const { result } = await searchForLlmProvider(request, nonEmptyString(request.llmProvider), signal)
      return result
    },
    resolveRoute,
    searchForLlmProvider,
  }
}
