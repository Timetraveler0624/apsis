import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web'
import type { BackgroundUsageLedger } from '@apsis-ai/core-infra'
import {
  isAnthropicOAuthTokenValue,
  readPiAiRouteHints,
  resolveModelGroundingEndpointAndCredential,
} from '../credentials.js'
import {
  clampMaxResults,
  isRecord,
  isValidHttpUrl,
  mergeHeadersCaseInsensitive,
  nonEmptyString,
  normalizeBaseUrl,
  normalizeSources,
  requestJson,
  throwIfAborted,
  type FetchLike,
} from '../http.js'
import type { ModelGroundingProviderId } from '../types.js'

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

function matchesProviderRouteIds(provider: string | undefined, routeIds: readonly string[]): boolean {
  const normalized = nonEmptyString(provider)?.toLowerCase()
  if (!normalized) return false
  return routeIds.some(id => id.toLowerCase() === normalized)
}

function readCandidateSelection(
  raw: unknown,
): { readonly provider: string; readonly model: string } | undefined {
  if (!isRecord(raw)) return undefined
  const provider = nonEmptyString(raw.provider)
  const model = nonEmptyString(raw.model)
  if (!provider || !model) return undefined
  return { provider, model }
}

/**
 * Dynamically resolve the model ID used for a Route-A native grounding call (Scheme A):
 * 1. Explicit override configured on web-providers
 * 2. Active conversation's current model (when same vendor family)
 * 3. Global default model (when same vendor family)
 * 4. Apsis auxiliary model slot (when same vendor family)
 * 5. First curated/configured model under Settings -> Models for that vendor
 * 6. First available model reported by `ctx.llm.listModels(routeId)`
 */
export async function resolveGroundingModel(
  ctx: Context,
  options: {
    readonly providerId: ModelGroundingProviderId
    readonly piProviderIds: readonly string[]
    readonly configuredModel?: string
  },
): Promise<string | undefined> {
  // 1. Explicit user override
  const explicit = nonEmptyString(options.configuredModel)
  if (explicit) {
    return explicit
  }

  // 2. Active session's current model (Scheme A: follow the live chat model directly)
  try {
    const agentsSvc = (
      ctx as unknown as {
        get(k: 'agents'):
          | {
              currentInitiator?: () =>
                | {
                    session?: { requestContext?: () => unknown }
                    model?: { current?: () => unknown }
                  }
                | undefined
            }
          | undefined
      }
    ).get('agents')
    const initiator = agentsSvc?.currentInitiator?.()
    const fromRequestCtx = readCandidateSelection(initiator?.session?.requestContext?.())
    if (fromRequestCtx && matchesProviderRouteIds(fromRequestCtx.provider, options.piProviderIds)) {
      return fromRequestCtx.model
    }
    const fromAgentModel = readCandidateSelection(initiator?.model?.current?.())
    if (fromAgentModel && matchesProviderRouteIds(fromAgentModel.provider, options.piProviderIds)) {
      return fromAgentModel.model
    }
  } catch {
    // Ignore when agents service or active session is unavailable
  }

  const hints = readPiAiRouteHints(ctx, options.piProviderIds)
  const isPersistedModelAllowed = (modelId: string): boolean => {
    if (hints.modelSelectionMode !== 'curated') return true
    return Boolean(hints.configuredModels?.includes(modelId))
  }

  // 3. Global default model (skip if removed under curated mode: P2-02)
  try {
    const defaultModelSvc = (
      ctx as unknown as {
        get(k: 'agentDefaultModel'): { currentSelection?: () => unknown } | undefined
      }
    ).get('agentDefaultModel')
    const defSel = readCandidateSelection(defaultModelSvc?.currentSelection?.())
    if (
      defSel &&
      matchesProviderRouteIds(defSel.provider, options.piProviderIds) &&
      isPersistedModelAllowed(defSel.model)
    ) {
      return defSel.model
    }
  } catch {
    // Ignore when default model service is absent
  }

  // 4. Apsis auxiliary model slot via `coreInfra.resolveModelSlot('auxiliary')` (P2-01)
  try {
    const coreInfra = (
      ctx as unknown as {
        get(k: 'apsisCoreInfra'):
          | {
              resolveModelSlot?: (target: 'auxiliary' | 'organizer' | 'judge' | 'selfCognition') => unknown
              getSnapshot?: () => unknown
            }
          | undefined
      }
    ).get('apsisCoreInfra')
    const slotCandidates: unknown[] = []
    if (typeof coreInfra?.resolveModelSlot === 'function') {
      slotCandidates.push(
        coreInfra.resolveModelSlot('auxiliary'),
        coreInfra.resolveModelSlot('selfCognition'),
      )
    } else {
      const snap = coreInfra?.getSnapshot?.()
      if (isRecord(snap) && isRecord(snap.modelSlots)) {
        const aux = snap.modelSlots.auxiliary
        const selfCog = snap.modelSlots.selfCognition
        if (isRecord(aux)) slotCandidates.push(aux.effective)
        if (isRecord(selfCog)) slotCandidates.push(selfCog.effective)
      }
    }
    for (const candidate of slotCandidates) {
      const sel = readCandidateSelection(candidate)
      if (
        sel &&
        matchesProviderRouteIds(sel.provider, options.piProviderIds) &&
        isPersistedModelAllowed(sel.model)
      ) {
        return sel.model
      }
    }
  } catch {
    // Ignore when core-infra service is absent
  }

  // 5. User-selected models for this vendor under Settings -> Models (`llm-pi-ai` / `@apsis-ai/llm-pi`)
  if (hints.configuredModels && hints.configuredModels.length > 0) {
    return hints.configuredModels[0]
  }

  // 6. Live `ctx.llm.listModels(routeId)` catalog fallback
  try {
    const llmSvc = (
      ctx as unknown as {
        get(k: 'llm'):
          | {
              listModels?: (provider: string) => Promise<readonly { readonly id?: unknown }[]>
            }
          | undefined
      }
    ).get('llm')
    if (llmSvc && typeof llmSvc.listModels === 'function') {
      for (const routeId of options.piProviderIds) {
        try {
          const list = await llmSvc.listModels(routeId)
          if (Array.isArray(list)) {
            for (const entry of list) {
              const id = nonEmptyString(entry?.id)
              if (id) return id
            }
          }
        } catch {
          // Try next routeId alias
        }
      }
    }
  } catch {
    // Ignore when llm service is absent
  }

  return undefined
}

export const WEB_GROUNDING_LEDGER_CATEGORY = 'web:grounding' as const

/** Indicative per-request / per-result grounding tool surcharges in USD (W-P2-05). */
export const ANTHROPIC_WEB_SEARCH_FEE_PER_REQUEST_USD = 0.01 // $10 / 1,000 searches
export const GEMINI_GROUNDING_FEE_PER_REQUEST_USD = 0.035 // $35 / 1,000 grounded requests
export const OPENROUTER_WEB_FEE_PER_RESULT_USD = 0.004 // $4 / 1,000 web results
export const OPENAI_WEB_SEARCH_FEE_BY_CONTEXT_USD: Readonly<Record<'low' | 'medium' | 'high', number>> = {
  low: 0.025,
  medium: 0.0275,
  high: 0.03,
}

export const MAX_CLAUDE_PAUSE_TURN_CONTINUATIONS = 4
export const MAX_CLAUDE_MAX_USES = 10
export const GEMINI_REDIRECT_CONCURRENCY = 4
export const GEMINI_REDIRECT_MAX_CANDIDATES = 24

export interface ModelGroundingRuntimeConfig {
  readonly enableWebSearch: boolean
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
}

export interface ModelGroundingProviderDeps {
  readonly ctx: Context
  readonly getConfig: () => ModelGroundingRuntimeConfig
  readonly getLedger: () => BackgroundUsageLedger | undefined
  readonly isForegroundBudgetExceeded?: () => boolean
  readonly lifecycleSignal?: AbortSignal
  readonly fetchImpl?: FetchLike
  readonly onSearchComplete?: (info: {
    readonly providerId: ModelGroundingProviderId
    readonly query: string
    readonly result?: WebSearchResult
    readonly durationMs: number
    readonly status: 'ok' | 'aborted' | 'error'
    readonly errorMessage?: string
  }) => void
}

function combineOptionalSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (!a) return b
  if (!b) return a
  return AbortSignal.any([a, b])
}

function assertSearchEnabled(cfg: ModelGroundingRuntimeConfig): void {
  if (!cfg.enableWebSearch) {
    throw new WebError(
      'Web search is disabled in Apsis settings (enableWebSearch: false). Local web_fetch remains active.',
      'WEB_SEARCH_DISABLED',
    )
  }
}

function assertForegroundBudgetAvailable(deps: ModelGroundingProviderDeps, providerLabel: string): void {
  if (deps.isForegroundBudgetExceeded?.()) {
    throw new WebError(
      `${providerLabel}: daily foreground auxiliary token budget exceeded. Adjust or disable dailyForegroundTokenBudget in apsis-core-infra configuration, or switch to a third-party search engine.`,
      'WEB_BUDGET_EXCEEDED',
    )
  }
}

function toSafeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function recordGroundingUsage(
  getLedger: () => BackgroundUsageLedger | undefined,
  params: {
    readonly provider: string
    readonly model: string
    readonly durationMs: number
    readonly status: 'ok' | 'aborted' | 'error'
    readonly usage?: Partial<TokenUsage>
    readonly extraCostUsd?: number
  },
): void {
  const ledger = getLedger()
  if (!ledger) return
  try {
    ledger.record({
      category: WEB_GROUNDING_LEDGER_CATEGORY,
      budgetClass: 'foreground',
      slot: 'custom',
      provider: params.provider,
      model: params.model,
      durationMs: params.durationMs,
      status: params.status,
      ...(params.usage ? { usage: params.usage } : {}),
      ...(params.extraCostUsd !== undefined && params.extraCostUsd > 0 ? { extraCostUsd: params.extraCostUsd } : {}),
    })
  } catch {
    // Ledger persistence failures must never fail the search result
  }
}

function addOptionalUsage(a: Partial<TokenUsage> | undefined, b: Partial<TokenUsage> | undefined): Partial<TokenUsage> | undefined {
  if (!a) return b
  if (!b) return a
  return {
    inputTokens: toSafeInt(a.inputTokens) + toSafeInt(b.inputTokens),
    cacheReadTokens: toSafeInt(a.cacheReadTokens) + toSafeInt(b.cacheReadTokens),
    cacheWriteTokens: toSafeInt(a.cacheWriteTokens) + toSafeInt(b.cacheWriteTokens),
    outputTokens: toSafeInt(a.outputTokens) + toSafeInt(b.outputTokens),
    reasoningTokens: toSafeInt(a.reasoningTokens) + toSafeInt(b.reasoningTokens),
  }
}

function extractGeminiUsage(payload: unknown): Partial<TokenUsage> | undefined {
  if (!isRecord(payload) || !isRecord(payload.usageMetadata)) return undefined
  const promptTotal = toSafeInt(payload.usageMetadata.promptTokenCount)
  const cached = toSafeInt(payload.usageMetadata.cachedContentTokenCount)
  const candidatesOut = toSafeInt(payload.usageMetadata.candidatesTokenCount)
  const reasoning = toSafeInt(payload.usageMetadata.thoughtsTokenCount)
  return {
    inputTokens: Math.max(0, promptTotal - cached),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: candidatesOut + reasoning,
    reasoningTokens: reasoning,
  }
}

function extractOpenAiUsage(payload: unknown): Partial<TokenUsage> | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return undefined
  const inputTotal = toSafeInt(payload.usage.input_tokens)
  const inputDetails = isRecord(payload.usage.input_tokens_details) ? payload.usage.input_tokens_details : undefined
  const cached = toSafeInt(inputDetails?.cached_tokens)
  const output = toSafeInt(payload.usage.output_tokens)
  const outputDetails = isRecord(payload.usage.output_tokens_details)
    ? payload.usage.output_tokens_details
    : undefined
  const reasoning = toSafeInt(outputDetails?.reasoning_tokens)
  return {
    inputTokens: Math.max(0, inputTotal - cached),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
  }
}

function extractClaudeUsageAndFee(payload: unknown): {
  readonly usage?: Partial<TokenUsage>
  readonly searchFeeUsd: number
} {
  if (!isRecord(payload)) return { searchFeeUsd: 0 }
  let usage: Partial<TokenUsage> | undefined
  let billedSearches = 0
  if (isRecord(payload.usage)) {
    usage = {
      inputTokens: toSafeInt(payload.usage.input_tokens),
      cacheReadTokens: toSafeInt(payload.usage.cache_read_input_tokens),
      cacheWriteTokens: toSafeInt(payload.usage.cache_creation_input_tokens),
      outputTokens: toSafeInt(payload.usage.output_tokens),
      reasoningTokens: 0,
    }
    const serverToolUse = isRecord(payload.usage.server_tool_use) ? payload.usage.server_tool_use : undefined
    billedSearches = toSafeInt(serverToolUse?.web_search_requests)
  }
  if (billedSearches === 0 && Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (isRecord(block) && block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
        billedSearches += 1
      }
    }
  }
  const searchFeeUsd = Number((billedSearches * ANTHROPIC_WEB_SEARCH_FEE_PER_REQUEST_USD).toFixed(8))
  return {
    ...(usage ? { usage } : {}),
    searchFeeUsd,
  }
}

function extractOpenRouterUsage(payload: unknown): Partial<TokenUsage> | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return undefined
  const promptTotal = toSafeInt(payload.usage.prompt_tokens)
  const promptDetails = isRecord(payload.usage.prompt_tokens_details) ? payload.usage.prompt_tokens_details : undefined
  const cached = toSafeInt(promptDetails?.cached_tokens)
  const completion = toSafeInt(payload.usage.completion_tokens)
  const compDetails = isRecord(payload.usage.completion_tokens_details)
    ? payload.usage.completion_tokens_details
    : undefined
  const reasoning = toSafeInt(compDetails?.reasoning_tokens)
  return {
    inputTokens: Math.max(0, promptTotal - cached),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: completion,
    reasoningTokens: reasoning,
  }
}

function buildSearchPrompt(query: string, maxResults: number): string {
  return [
    'Perform a live web search for the query below and provide a concise, factual summary grounded in up-to-date web sources.',
    `Aim to cover up to ${String(maxResults)} authoritative sources when available.`,
    `Query: ${query}`,
  ].join('\n')
}

/**
 * Parse Gemini `generateContent` response with `google_search` grounding metadata.
 */
export function mapGeminiGroundingResponse(payload: unknown): {
  readonly result: WebSearchResult
  readonly usage?: Partial<TokenUsage>
  readonly searchFeeUsd?: number
} {
  if (!isRecord(payload)) {
    throw new WebError('Gemini grounding returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }

  const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const first = candidates.length > 0 && isRecord(candidates[0]) ? candidates[0] : undefined
  const contentObj = first && isRecord(first.content) ? first.content : undefined
  const parts = Array.isArray(contentObj?.parts) ? contentObj.parts : []

  const textParts: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (part.thought === true) continue
    const text = nonEmptyString(part.text)
    if (text) textParts.push(text)
  }
  const content = textParts.length > 0 ? textParts.join('\n\n') : undefined

  const grounding = first && isRecord(first.groundingMetadata) ? first.groundingMetadata : undefined
  const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : []
  const supports = Array.isArray(grounding?.groundingSupports) ? grounding.groundingSupports : []
  const webSearchQueries = Array.isArray(grounding?.webSearchQueries) ? grounding.webSearchQueries : []

  // Map chunk index -> grounded support text snippet
  const snippetByChunkIdx = new Map<number, string[]>()
  for (const support of supports) {
    if (!isRecord(support)) continue
    const segment = isRecord(support.segment) ? nonEmptyString(support.segment.text) : undefined
    const indices = Array.isArray(support.groundingChunkIndices) ? support.groundingChunkIndices : []
    if (!segment) continue
    for (const idx of indices) {
      if (typeof idx === 'number' && Number.isInteger(idx)) {
        const list = snippetByChunkIdx.get(idx) ?? []
        if (list.length < 2 && !list.includes(segment)) {
          list.push(segment)
          snippetByChunkIdx.set(idx, list)
        }
      }
    }
  }

  const sourceCandidates: (Partial<WebSearchSource> & { url?: string })[] = []
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]
    if (!isRecord(chunk) || !isRecord(chunk.web)) continue
    const url = nonEmptyString(chunk.web.uri) ?? nonEmptyString(chunk.web.url)
    if (!url) continue
    const title = nonEmptyString(chunk.web.title)
    const snippets = snippetByChunkIdx.get(i)
    const snippet = snippets && snippets.length > 0 ? snippets.join(' ') : undefined
    sourceCandidates.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
    })
  }

  // Gemini `candidatesTokenCount` excludes `thoughtsTokenCount`, whereas DSH `TokenUsage` invariant
  // defines `reasoningTokens` as a subset of `outputTokens` (and thoughts are billed as output tokens) (W-P2-04).
  let usage: Partial<TokenUsage> | undefined
  if (isRecord(payload.usageMetadata)) {
    const promptTotal = toSafeInt(payload.usageMetadata.promptTokenCount)
    const cached = toSafeInt(payload.usageMetadata.cachedContentTokenCount)
    const candidatesOut = toSafeInt(payload.usageMetadata.candidatesTokenCount)
    const reasoning = toSafeInt(payload.usageMetadata.thoughtsTokenCount)
    usage = {
      inputTokens: Math.max(0, promptTotal - cached),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      outputTokens: candidatesOut + reasoning,
      reasoningTokens: reasoning,
    }
  }

  const sources = normalizeSources(sourceCandidates)
  const didGround = sources.length > 0 || webSearchQueries.length > 0
  const searchFeeUsd = didGround ? GEMINI_GROUNDING_FEE_PER_REQUEST_USD : 0

  return {
    result: {
      ...(content !== undefined ? { content } : {}),
      sources,
      truncated: false,
    },
    ...(usage ? { usage } : {}),
    ...(searchFeeUsd > 0 ? { searchFeeUsd } : {}),
  }
}

/**
 * Parse OpenAI Responses API output with `web_search_preview` tool and `url_citation` annotations.
 */
export function mapOpenAiWebSearchResponse(payload: unknown): {
  readonly result: WebSearchResult
  readonly usage?: Partial<TokenUsage>
  readonly searchCallCount?: number
} {
  if (!isRecord(payload)) {
    throw new WebError('OpenAI web search returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }

  const textParts: string[] = []
  const sourceCandidates: (Partial<WebSearchSource> & { url?: string })[] = []
  let webSearchCalls = 0

  const outputItems = Array.isArray(payload.output) ? payload.output : []
  for (const item of outputItems) {
    if (!isRecord(item)) continue
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const block of item.content) {
        if (!isRecord(block)) continue
        const blockText =
          block.type === 'output_text' || block.type === 'text' ? nonEmptyString(block.text) : undefined
        if (blockText) textParts.push(blockText)

        if (Array.isArray(block.annotations)) {
          for (const ann of block.annotations) {
            if (!isRecord(ann)) continue
            if (ann.type !== 'url_citation') continue
            const url = nonEmptyString(ann.url)
            if (!url) continue
            const title = nonEmptyString(ann.title)
            let snippet: string | undefined
            if (
              blockText &&
              typeof ann.start_index === 'number' &&
              typeof ann.end_index === 'number' &&
              ann.end_index > ann.start_index
            ) {
              const start = Math.max(0, Math.floor(ann.start_index) - 40)
              const end = Math.min(blockText.length, Math.floor(ann.end_index) + 80)
              snippet = nonEmptyString(blockText.slice(start, end))
            }
            sourceCandidates.push({
              url,
              ...(title !== undefined ? { title } : {}),
              ...(snippet !== undefined ? { snippet } : {}),
            })
          }
        }
      }
    } else if (item.type === 'web_search_call') {
      webSearchCalls += 1
      if (isRecord(item.action) && Array.isArray(item.action.sources)) {
        for (const src of item.action.sources) {
          if (!isRecord(src)) continue
          const url = nonEmptyString(src.url)
          if (!url) continue
          const title = nonEmptyString(src.title)
          sourceCandidates.push({ url, ...(title !== undefined ? { title } : {}) })
        }
      }
    }
  }

  const topOutputText = nonEmptyString(payload.output_text)
  const content = textParts.length > 0 ? textParts.join('\n\n') : topOutputText

  let usage: Partial<TokenUsage> | undefined
  if (isRecord(payload.usage)) {
    const inputTotal = toSafeInt(payload.usage.input_tokens)
    const inputDetails = isRecord(payload.usage.input_tokens_details) ? payload.usage.input_tokens_details : undefined
    const cached = toSafeInt(inputDetails?.cached_tokens)
    const output = toSafeInt(payload.usage.output_tokens)
    const outputDetails = isRecord(payload.usage.output_tokens_details)
      ? payload.usage.output_tokens_details
      : undefined
    const reasoning = toSafeInt(outputDetails?.reasoning_tokens)
    usage = {
      inputTokens: Math.max(0, inputTotal - cached),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      outputTokens: output,
      reasoningTokens: reasoning,
    }
  }

  const sources = normalizeSources(sourceCandidates)
  const effectiveSearchCalls = webSearchCalls > 0 ? webSearchCalls : sources.length > 0 ? 1 : 0

  return {
    result: {
      ...(content !== undefined ? { content } : {}),
      sources,
      truncated: false,
    },
    ...(usage ? { usage } : {}),
    ...(effectiveSearchCalls > 0 ? { searchCallCount: effectiveSearchCalls } : {}),
  }
}

/**
 * Parse Anthropic Messages API response with native `web_search_20250305` server tool.
 * Handles `web_search_tool_result_error` payloads and surfaces `stopReason` / `searchFeeUsd`.
 */
export function mapClaudeWebSearchResponse(payload: unknown): {
  readonly result: WebSearchResult
  readonly usage?: Partial<TokenUsage>
  readonly searchFeeUsd?: number
  readonly stopReason?: string
} {
  if (!isRecord(payload)) {
    throw new WebError('Claude web search returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }

  const stopReason = nonEmptyString(payload.stop_reason)
  const blocks = Array.isArray(payload.content) ? payload.content : []
  const textParts: string[] = []
  const citedSnippetByUrl = new Map<string, string>()
  const fallbackCitations: (Partial<WebSearchSource> & { url?: string })[] = []
  const toolErrorCodes: string[] = []
  let toolResultBlockCount = 0

  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text') {
      const text = nonEmptyString(block.text)
      if (text) textParts.push(text)
      if (Array.isArray(block.citations)) {
        for (const cite of block.citations) {
          if (!isRecord(cite)) continue
          const url = nonEmptyString(cite.url)
          if (!url) continue
          const citedText = nonEmptyString(cite.cited_text)
          const title = nonEmptyString(cite.title)
          if (citedText && !citedSnippetByUrl.has(url)) {
            citedSnippetByUrl.set(url, citedText)
          }
          fallbackCitations.push({
            url,
            ...(title !== undefined ? { title } : {}),
            ...(citedText !== undefined ? { snippet: citedText } : {}),
          })
        }
      }
    }
  }

  const sourceCandidates: (Partial<WebSearchSource> & { url?: string })[] = []
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'web_search_tool_result') continue
    if (isRecord(block.content) && block.content.type === 'web_search_tool_result_error') {
      const errCode = nonEmptyString(block.content.error_code) ?? 'unknown'
      toolErrorCodes.push(errCode)
      continue
    }
    if (!Array.isArray(block.content)) continue
    toolResultBlockCount += 1
    for (const item of block.content) {
      if (!isRecord(item) || item.type !== 'web_search_result') continue
      const url = nonEmptyString(item.url)
      if (!url) continue
      const title = nonEmptyString(item.title)
      const publishedAt = nonEmptyString(item.page_age)
      const snippet = citedSnippetByUrl.get(url)
      sourceCandidates.push({
        url,
        ...(title !== undefined ? { title } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        ...(publishedAt !== undefined ? { publishedAt } : {}),
      })
    }
  }

  // Merge any direct URL citations that didn't appear in tool result items
  for (const cite of fallbackCitations) {
    sourceCandidates.push(cite)
  }

  const sources = normalizeSources(sourceCandidates)
  const { usage, searchFeeUsd } = extractClaudeUsageAndFee(payload)
  if (toolErrorCodes.length > 0 && sources.length === 0) {
    throw new WebError(
      `claude-web-search: web_search_tool_result_error (${toolErrorCodes.join(', ')})`,
      'WEB_PROVIDER_ERROR',
    )
  }

  const content = textParts.length > 0 ? textParts.join('\n\n') : undefined

  return {
    result: {
      ...(content !== undefined ? { content } : {}),
      sources,
      truncated: toolErrorCodes.length > 0 || stopReason === 'pause_turn',
    },
    ...(usage ? { usage } : {}),
    ...(searchFeeUsd > 0 ? { searchFeeUsd } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
  }
}

/**
 * Parse OpenRouter Chat Completions response with `plugins: [{ id: 'web' }]` / `:online` `url_citation` annotations.
 */
export function mapOpenRouterOnlineResponse(payload: unknown): {
  readonly result: WebSearchResult
  readonly usage?: Partial<TokenUsage>
  readonly searchFeeUsd?: number
} {
  if (!isRecord(payload)) {
    throw new WebError('OpenRouter online search returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }

  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const firstChoice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined
  const message = firstChoice && isRecord(firstChoice.message) ? firstChoice.message : undefined

  let content: string | undefined
  if (typeof message?.content === 'string') {
    content = nonEmptyString(message.content)
  } else if (Array.isArray(message?.content)) {
    const parts = message.content
      .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text.trim() : ''))
      .filter(Boolean)
    if (parts.length > 0) content = parts.join('\n\n')
  }

  const sourceCandidates: (Partial<WebSearchSource> & { url?: string })[] = []
  const annotations = Array.isArray(message?.annotations) ? message.annotations : []
  for (const ann of annotations) {
    if (!isRecord(ann)) continue
    if (ann.type !== 'url_citation') continue
    const nested = isRecord(ann.url_citation) ? ann.url_citation : ann
    const url = nonEmptyString(nested.url)
    if (!url) continue
    const title = nonEmptyString(nested.title)
    const snippet = nonEmptyString(nested.content) ?? nonEmptyString(nested.snippet)
    sourceCandidates.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
    })
  }

  // Also support legacy top-level `citations: string[]` returned by some OpenRouter web models (e.g. Perplexity)
  if (Array.isArray(payload.citations)) {
    for (const rawUrl of payload.citations) {
      const url = nonEmptyString(rawUrl)
      if (url) sourceCandidates.push({ url })
    }
  }

  let usage: Partial<TokenUsage> | undefined
  if (isRecord(payload.usage)) {
    const promptTotal = toSafeInt(payload.usage.prompt_tokens)
    const promptDetails = isRecord(payload.usage.prompt_tokens_details) ? payload.usage.prompt_tokens_details : undefined
    const cached = toSafeInt(promptDetails?.cached_tokens)
    const completion = toSafeInt(payload.usage.completion_tokens)
    const compDetails = isRecord(payload.usage.completion_tokens_details)
      ? payload.usage.completion_tokens_details
      : undefined
    const reasoning = toSafeInt(compDetails?.reasoning_tokens)
    usage = {
      inputTokens: Math.max(0, promptTotal - cached),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      outputTokens: completion,
      reasoningTokens: reasoning,
    }
  }

  const sources = normalizeSources(sourceCandidates)
  const searchFeeUsd = Number((sources.length * OPENROUTER_WEB_FEE_PER_RESULT_USD).toFixed(8))

  return {
    result: {
      ...(content !== undefined ? { content } : {}),
      sources,
      truncated: false,
    },
    ...(usage ? { usage } : {}),
    ...(searchFeeUsd > 0 ? { searchFeeUsd } : {}),
  }
}

const GEMINI_REDIRECT_HOST = 'vertexaisearch.cloud.google.com'
const GEMINI_REDIRECT_PATH_PREFIX = '/grounding-api-redirect/'
const GEMINI_REDIRECT_RESOLVE_TIMEOUT_MS = 2_500

export function isGeminiGroundingRedirectUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === GEMINI_REDIRECT_HOST &&
      parsed.pathname.startsWith(GEMINI_REDIRECT_PATH_PREFIX)
    )
  } catch {
    return false
  }
}

function isDisallowedResolvedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::' ||
    lower === GEMINI_REDIRECT_HOST ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local')
  ) {
    return true
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(lower)
  if (ipv4Match) {
    const a = Number(ipv4Match[1])
    const b = Number(ipv4Match[2])
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true
    }
  }
  // Reject IPv6 ULA (fc00::/7), link-local (fe80::/10), and IPv4-mapped loopback/private addresses
  if (lower.includes(':')) {
    if (/^(?:fc|fd|fe[89ab])/u.test(lower) || lower.startsWith('::ffff:')) {
      return true
    }
  }
  return false
}

function sanitizeResolvedRedirectLocation(location: string, baseUrl: string): string | undefined {
  try {
    const parsed = new URL(location, baseUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.username || parsed.password) return undefined
    if (isDisallowedResolvedHost(parsed.hostname)) return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

/**
 * Unwrap a single Google Vertex Grounding 302 redirect URL into its real landing URL
 * without downloading the target page (`redirect: 'manual'`, no API key headers).
 */
export async function resolveGeminiGroundingRedirectUrl(
  rawUrl: string,
  options?: {
    readonly fetchImpl?: FetchLike
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
  },
): Promise<string> {
  if (!isGeminiGroundingRedirectUrl(rawUrl)) return rawUrl
  const fetcher: FetchLike = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = Math.max(200, Math.min(GEMINI_REDIRECT_RESOLVE_TIMEOUT_MS, options?.timeoutMs ?? GEMINI_REDIRECT_RESOLVE_TIMEOUT_MS))
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs)
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal

  const probe = async (method: 'HEAD' | 'GET'): Promise<Response> =>
    fetcher(rawUrl, {
      method,
      redirect: 'manual',
      signal: combinedSignal,
    })

  try {
    let resp = await probe('HEAD')
    if (resp.status === 405 || resp.status === 501) {
      await resp.body?.cancel().catch(() => {})
      if (!combinedSignal.aborted) {
        resp = await probe('GET')
      }
    }
    const status = resp.status
    const location = resp.headers.get('location')
    await resp.body?.cancel().catch(() => {})
    if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && location) {
      const resolved = sanitizeResolvedRedirectLocation(location, rawUrl)
      if (resolved) return resolved
    }
    return rawUrl
  } catch {
    return rawUrl
  } finally {
    clearTimeout(timer)
  }
}

async function resolveGeminiGroundingSources(
  sources: readonly WebSearchSource[],
  options: {
    readonly fetchImpl?: FetchLike
    readonly signal?: AbortSignal
    readonly remainingMs: number
    readonly targetCount?: number
    readonly concurrency?: number
  },
): Promise<WebSearchSource[]> {
  if (options.remainingMs < 250 || !sources.some(s => isGeminiGroundingRedirectUrl(s.url))) {
    return [...sources]
  }
  if (options.signal?.aborted) {
    return [...sources]
  }

  const targetCount = Math.max(1, Math.floor(options.targetCount ?? sources.length))
  const maxCandidates = Math.min(
    sources.length,
    Math.max(targetCount * 2, targetCount + 4),
    GEMINI_REDIRECT_MAX_CANDIDATES,
  )
  const candidates = sources.slice(0, maxCandidates)
  const deadline = Date.now() + options.remainingMs
  const workerCount = Math.max(
    1,
    Math.min(options.concurrency ?? GEMINI_REDIRECT_CONCURRENCY, targetCount, candidates.length),
  )

  const resolvedSlots: Array<WebSearchSource | undefined> = new Array(candidates.length)
  const seenUrls = new Set<string>()
  let nextIndex = 0

  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.signal?.aborted) break
      const remainingNow = deadline - Date.now()
      if (remainingNow < 200) break
      if (seenUrls.size >= targetCount) break
      const idx = nextIndex++
      if (idx >= candidates.length) break

      const source = candidates[idx]!
      if (!isGeminiGroundingRedirectUrl(source.url)) {
        resolvedSlots[idx] = source
        seenUrls.add(source.url)
        continue
      }
      const perUrlTimeout = Math.min(GEMINI_REDIRECT_RESOLVE_TIMEOUT_MS, remainingNow)
      const resolvedUrl = await resolveGeminiGroundingRedirectUrl(source.url, {
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        timeoutMs: perUrlTimeout,
      })
      if (options.signal?.aborted) break
      const finalSource = resolvedUrl === source.url ? source : { ...source, url: resolvedUrl }
      resolvedSlots[idx] = finalSource
      seenUrls.add(finalSource.url)
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  const collected: WebSearchSource[] = []
  for (const slot of resolvedSlots) {
    if (slot) collected.push(slot)
  }
  // If redirect resolution stopped early or fell short of targetCount, append any untouched non-redirect sources
  if (!options.signal?.aborted && collected.length < targetCount) {
    for (let i = nextIndex; i < sources.length; i += 1) {
      const s = sources[i]!
      if (!isGeminiGroundingRedirectUrl(s.url)) {
        collected.push(s)
      }
    }
  }
  return normalizeSources(collected)
}

export function createGeminiGroundingProvider(deps: ModelGroundingProviderDeps): WebSearchProvider {
  const syncBase = (cfg: ModelGroundingRuntimeConfig): string => {
    const hints = readPiAiRouteHints(deps.ctx, ['google', 'gemini'])
    return normalizeBaseUrl(nonEmptyString(cfg.geminiBaseURL) ?? hints.baseURL ?? DEFAULT_GEMINI_BASE_URL)
  }

  const resolvePaired = (cfg: ModelGroundingRuntimeConfig, readValue: boolean) =>
    resolveModelGroundingEndpointAndCredential(deps.ctx, {
      piProviderIds: ['google', 'gemini'],
      defaultBaseURL: DEFAULT_GEMINI_BASE_URL,
      overrideBaseURL: cfg.geminiBaseURL,
      overrideApiKeyEnv: cfg.geminiApiKeyEnv,
      defaultEnvRefs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      readValue,
    })

  return {
    id: 'gemini-grounding',
    title: 'Gemini Google Search Grounding / Gemini 原生联网',
    description: {
      en: 'Stateless Route-A Gemini generateContent call with native Google Search grounding. Preserves main-chat KV cache and records foreground usage to ledger.',
      zh: '通过独立幕后请求调用 Gemini 原生 Google Search 联网（路线 A），保护主对话 KV 缓存并计入前台辅助用量账本。',
    },
    available: () => isValidHttpUrl(syncBase(deps.getConfig())),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch || !cfg.geminiGroundingEnabled) return false
      const resolved = await resolvePaired(cfg, false)
      if (!resolved.configured || !isValidHttpUrl(resolved.baseURL)) return false
      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'gemini-grounding',
        piProviderIds: ['google', 'gemini'],
        configuredModel: cfg.geminiModel,
      })
      return Boolean(model)
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'gemini-grounding')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      if (!cfg.geminiGroundingEnabled) {
        throw new WebError('Gemini grounding search is disabled in settings.', 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
      }
      assertForegroundBudgetAvailable(deps, 'gemini-grounding')
      const resolved = await resolvePaired(cfg, true)
      if (!resolved.value) {
        const detail = resolved.misconfiguredReason
          ? ` ${resolved.misconfiguredReason}`
          : ` (checked ${resolved.sourceRef ?? 'GEMINI_API_KEY'} and llm-pi-ai/google).`
        throw new WebError(`Gemini grounding search requires a Gemini API key.${detail}`, 'WEB_PROVIDER_CREDENTIAL_MISSING')
      }
      if (!isValidHttpUrl(resolved.baseURL)) {
        throw new WebError('Gemini grounding baseURL is not a valid HTTP(S) URL.', 'WEB_PROVIDER_MISCONFIGURED')
      }

      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'gemini-grounding',
        piProviderIds: ['google', 'gemini'],
        configuredModel: cfg.geminiModel,
      })
      if (!model) {
        throw new WebError(
          'Gemini native search has no active or configured Gemini model. Select at least one model under Settings -> Models -> Google Gemini.',
          'WEB_PROVIDER_MISCONFIGURED',
        )
      }
      const normalizedModel = model.replace(/^models\//u, '')
      const endpoint = `${resolved.baseURL}/models/${encodeURIComponent(normalizedModel)}:generateContent`
      const maxResults = clampMaxResults(request.maxResults, 10, 20)
      const merged = mergeHeadersCaseInsensitive(
        resolved.headers,
        { 'x-goog-api-key': resolved.value },
        { stripAuthHeaders: true },
      )
      let confirmedUsage: Partial<TokenUsage> | undefined
      let confirmedSearchFeeUsd = 0

      try {
        const resp = await requestJson({
          url: endpoint,
          method: 'POST',
          headers: merged.headers,
          body: {
            contents: [
              {
                role: 'user',
                parts: [{ text: buildSearchPrompt(request.query, maxResults) }],
              },
            ],
            tools: [{ google_search: {} }],
            generationConfig: {
              temperature: 0.2,
            },
          },
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          secretsToRedact: [resolved.value, ...merged.strippedSecrets, ...merged.sensitiveSecrets],
          providerLabel: 'gemini-grounding',
          fetchImpl: deps.fetchImpl,
          allowUrlBasicAuth: false,
        })
        // Extract confirmed usage BEFORE parsing/dereferencing so abort or downstream error never drops billed tokens (W06).
        confirmedUsage = extractGeminiUsage(resp.data)
        const { result: mappedResult, usage, searchFeeUsd } = mapGeminiGroundingResponse(resp.data)
        if (usage) confirmedUsage = usage
        if (searchFeeUsd && searchFeeUsd > 0) confirmedSearchFeeUsd = searchFeeUsd
        const remainingMs = Math.max(0, cfg.requestTimeoutMs - (Date.now() - startedAt))
        const resolvedSources = await resolveGeminiGroundingSources(mappedResult.sources, {
          ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
          ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
          remainingMs,
          targetCount: maxResults,
        })
        if (effectiveSignal?.aborted) {
          throw new WebError('gemini-grounding: request aborted', 'WEB_ABORTED')
        }
        const result: WebSearchResult = {
          ...mappedResult,
          sources: resolvedSources,
        }
        const durationMs = Date.now() - startedAt
        recordGroundingUsage(deps.getLedger, {
          provider: 'google',
          model: normalizedModel,
          durationMs,
          status: 'ok',
          ...(confirmedUsage ? { usage: confirmedUsage } : {}),
          ...(confirmedSearchFeeUsd > 0 ? { extraCostUsd: confirmedSearchFeeUsd } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'gemini-grounding',
          query: request.query,
          result,
          durationMs,
          status: 'ok',
        })
        return result
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        recordGroundingUsage(deps.getLedger, {
          provider: 'google',
          model: normalizedModel,
          durationMs,
          status,
          ...(confirmedUsage ? { usage: confirmedUsage } : {}),
          ...(confirmedSearchFeeUsd > 0 ? { extraCostUsd: confirmedSearchFeeUsd } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'gemini-grounding',
          query: request.query,
          durationMs,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export function createOpenAiWebSearchProvider(deps: ModelGroundingProviderDeps): WebSearchProvider {
  const syncBase = (cfg: ModelGroundingRuntimeConfig): string => {
    const hints = readPiAiRouteHints(deps.ctx, ['openai'])
    return normalizeBaseUrl(nonEmptyString(cfg.openaiBaseURL) ?? hints.baseURL ?? DEFAULT_OPENAI_BASE_URL)
  }

  const resolvePaired = (cfg: ModelGroundingRuntimeConfig, readValue: boolean) =>
    resolveModelGroundingEndpointAndCredential(deps.ctx, {
      piProviderIds: ['openai'],
      defaultBaseURL: DEFAULT_OPENAI_BASE_URL,
      overrideBaseURL: cfg.openaiBaseURL,
      overrideApiKeyEnv: cfg.openaiApiKeyEnv,
      defaultEnvRefs: ['OPENAI_API_KEY'],
      readValue,
    })

  return {
    id: 'openai-web-search',
    title: 'OpenAI Web Search (Responses API)',
    description: {
      en: 'Stateless Route-A OpenAI Responses API call with native web_search_preview. Preserves main-chat KV cache and records foreground usage to ledger.',
      zh: '通过独立幕后请求调用 OpenAI Responses API 原生 web_search_preview（路线 A），保护主对话 KV 缓存并计入前台辅助用量账本。',
    },
    available: () => isValidHttpUrl(syncBase(deps.getConfig())),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch || !cfg.openaiWebSearchEnabled) return false
      const resolved = await resolvePaired(cfg, false)
      if (!resolved.configured || !isValidHttpUrl(resolved.baseURL)) return false
      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'openai-web-search',
        piProviderIds: ['openai'],
        configuredModel: cfg.openaiModel,
      })
      return Boolean(model)
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'openai-web-search')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      if (!cfg.openaiWebSearchEnabled) {
        throw new WebError('OpenAI web search is disabled in settings.', 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
      }
      assertForegroundBudgetAvailable(deps, 'openai-web-search')
      const resolved = await resolvePaired(cfg, true)
      if (!resolved.value) {
        const detail = resolved.misconfiguredReason
          ? ` ${resolved.misconfiguredReason}`
          : ` (checked ${resolved.sourceRef ?? 'OPENAI_API_KEY'} and llm-pi-ai/openai).`
        throw new WebError(`OpenAI web search requires an OpenAI API key.${detail}`, 'WEB_PROVIDER_CREDENTIAL_MISSING')
      }
      if (!isValidHttpUrl(resolved.baseURL)) {
        throw new WebError('OpenAI web search baseURL is not a valid HTTP(S) URL.', 'WEB_PROVIDER_MISCONFIGURED')
      }

      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'openai-web-search',
        piProviderIds: ['openai'],
        configuredModel: cfg.openaiModel,
      })
      if (!model) {
        throw new WebError(
          'OpenAI native search has no active or configured OpenAI model. Select at least one model under Settings -> Models -> OpenAI.',
          'WEB_PROVIDER_MISCONFIGURED',
        )
      }
      const endpoint = resolved.baseURL.endsWith('/responses') ? resolved.baseURL : `${resolved.baseURL}/responses`
      const maxResults = clampMaxResults(request.maxResults, 10, 20)
      const contextSize = cfg.openaiSearchContextSize || 'medium'
      const merged = mergeHeadersCaseInsensitive(
        resolved.headers,
        { authorization: `Bearer ${resolved.value}` },
        { stripAuthHeaders: true },
      )
      let confirmedUsage: Partial<TokenUsage> | undefined
      let confirmedSearchFeeUsd = 0

      try {
        const resp = await requestJson({
          url: endpoint,
          method: 'POST',
          headers: merged.headers,
          body: {
            model,
            input: buildSearchPrompt(request.query, maxResults),
            tools: [
              {
                type: 'web_search_preview',
                search_context_size: contextSize,
              },
            ],
          },
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          secretsToRedact: [resolved.value, ...merged.strippedSecrets, ...merged.sensitiveSecrets],
          providerLabel: 'openai-web-search',
          fetchImpl: deps.fetchImpl,
          allowUrlBasicAuth: false,
        })
        confirmedUsage = extractOpenAiUsage(resp.data)
        const { result, usage, searchCallCount } = mapOpenAiWebSearchResponse(resp.data)
        if (usage) confirmedUsage = usage
        confirmedSearchFeeUsd =
          searchCallCount && searchCallCount > 0
            ? Number((searchCallCount * OPENAI_WEB_SEARCH_FEE_BY_CONTEXT_USD[contextSize]).toFixed(8))
            : 0
        throwIfAborted(effectiveSignal, 'openai-web-search')
        const durationMs = Date.now() - startedAt
        recordGroundingUsage(deps.getLedger, {
          provider: 'openai',
          model,
          durationMs,
          status: 'ok',
          ...(confirmedUsage ? { usage: confirmedUsage } : {}),
          ...(confirmedSearchFeeUsd > 0 ? { extraCostUsd: confirmedSearchFeeUsd } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'openai-web-search',
          query: request.query,
          result,
          durationMs,
          status: 'ok',
        })
        return result
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        recordGroundingUsage(deps.getLedger, {
          provider: 'openai',
          model,
          durationMs,
          status,
          ...(confirmedUsage ? { usage: confirmedUsage } : {}),
          ...(confirmedSearchFeeUsd > 0 ? { extraCostUsd: confirmedSearchFeeUsd } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'openai-web-search',
          query: request.query,
          durationMs,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export function createClaudeWebSearchProvider(deps: ModelGroundingProviderDeps): WebSearchProvider {
  const syncBase = (cfg: ModelGroundingRuntimeConfig): string => {
    const hints = readPiAiRouteHints(deps.ctx, ['anthropic'])
    return normalizeBaseUrl(nonEmptyString(cfg.claudeBaseURL) ?? hints.baseURL ?? DEFAULT_ANTHROPIC_BASE_URL)
  }

  const resolvePaired = (cfg: ModelGroundingRuntimeConfig, readValue: boolean) =>
    resolveModelGroundingEndpointAndCredential(deps.ctx, {
      piProviderIds: ['anthropic'],
      defaultBaseURL: DEFAULT_ANTHROPIC_BASE_URL,
      overrideBaseURL: cfg.claudeBaseURL,
      overrideApiKeyEnv: cfg.claudeApiKeyEnv,
      defaultEnvRefs: ['ANTHROPIC_API_KEY'],
      readValue,
      strictAnthropicApiKeyOnly: true,
    })

  return {
    id: 'claude-web-search',
    title: 'Claude Web Search (Anthropic API Key Only)',
    description: {
      en: 'Stateless Route-A Anthropic Messages API call with native web_search_20250305. Uses standard ANTHROPIC_API_KEY only and strictly refuses personal OAuth tokens.',
      zh: '通过独立幕后请求调用 Anthropic Messages 原生 web_search_20250305（路线 A）。仅接受标准 ANTHROPIC_API_KEY，严禁触碰个人订阅 OAuth 令牌。',
    },
    available: () => isValidHttpUrl(syncBase(deps.getConfig())),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch || !cfg.claudeWebSearchEnabled) return false
      const resolved = await resolvePaired(cfg, false)
      if (!resolved.configured || !isValidHttpUrl(resolved.baseURL)) return false
      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'claude-web-search',
        piProviderIds: ['anthropic'],
        configuredModel: cfg.claudeModel,
      })
      return Boolean(model)
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'claude-web-search')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      if (!cfg.claudeWebSearchEnabled) {
        throw new WebError('Claude web search is disabled in settings.', 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
      }
      assertForegroundBudgetAvailable(deps, 'claude-web-search')
      const resolved = await resolvePaired(cfg, true)
      if (!resolved.value || isAnthropicOAuthTokenValue(resolved.value)) {
        const oauthRejected = resolved.oauthRejected === true || isAnthropicOAuthTokenValue(resolved.value)
        const detail = oauthRejected
          ? ' Personal OAuth / subscription tokens (sk-ant-oat*) are strictly disallowed for claude-web-search; configure a standard ANTHROPIC_API_KEY or use a third-party search engine.'
          : resolved.misconfiguredReason
            ? ` ${resolved.misconfiguredReason}`
            : ''
        throw new WebError(
          `Claude web search requires a standard Anthropic API key (${resolved.sourceRef ?? 'ANTHROPIC_API_KEY'}).${detail}`,
          oauthRejected ? 'WEB_PROVIDER_OAUTH_DISALLOWED' : 'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      if (!isValidHttpUrl(resolved.baseURL)) {
        throw new WebError('Claude web search baseURL is not a valid HTTP(S) URL.', 'WEB_PROVIDER_MISCONFIGURED')
      }

      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'claude-web-search',
        piProviderIds: ['anthropic'],
        configuredModel: cfg.claudeModel,
      })
      if (!model) {
        throw new WebError(
          'Claude native search has no active or configured Anthropic model. Select at least one model under Settings -> Models -> Anthropic.',
          'WEB_PROVIDER_MISCONFIGURED',
        )
      }
      const endpoint = resolved.baseURL.endsWith('/messages')
        ? resolved.baseURL
        : resolved.baseURL.endsWith('/v1')
          ? `${resolved.baseURL}/messages`
          : `${resolved.baseURL}/v1/messages`
      const maxResults = clampMaxResults(request.maxResults, 10, 20)
      const rawMaxUses =
        typeof cfg.claudeMaxUses === 'number' && Number.isFinite(cfg.claudeMaxUses)
          ? Math.floor(cfg.claudeMaxUses)
          : 0
      const maxUses = rawMaxUses > 0 ? Math.min(MAX_CLAUDE_MAX_USES, rawMaxUses) : undefined
      const deadline = startedAt + Math.max(1_000, cfg.requestTimeoutMs)

      // Strip ALL case-insensitive auth headers AND any legacy OAuth header/beta token before setting authoritative x-api-key (D3-04)
      const sanitizedBaseHeaders: Record<string, string> = {}
      if (resolved.headers) {
        for (const [k, v] of Object.entries(resolved.headers)) {
          const lower = k.trim().toLowerCase()
          if (lower === 'anthropic-beta' && typeof v === 'string') {
            const filteredBetas = v
              .split(',')
              .map(part => part.trim())
              .filter(part => part.length > 0 && !/oauth/iu.test(part))
            if (filteredBetas.length > 0) {
              sanitizedBaseHeaders[k] = filteredBetas.join(',')
            }
            continue
          }
          sanitizedBaseHeaders[k] = v
        }
      }
      const merged = mergeHeadersCaseInsensitive(
        sanitizedBaseHeaders,
        {
          'x-api-key': resolved.value,
          'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
        },
        {
          stripAuthHeaders: true,
          rejectBaseHeader: (nameLower, value) =>
            nameLower.includes('oauth') || isAnthropicOAuthTokenValue(value),
        },
      )
      const secretsToRedact = [resolved.value, ...merged.strippedSecrets, ...merged.sensitiveSecrets]

      let totalUsage: Partial<TokenUsage> | undefined
      let totalSearchFeeUsd = 0

      try {
        const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
          {
            role: 'user',
            content: buildSearchPrompt(request.query, maxResults),
          },
        ]

        const aggregatedTextParts: string[] = []
        const aggregatedSources: WebSearchSource[] = []
        let truncated = false

        for (let turn = 0; turn <= MAX_CLAUDE_PAUSE_TURN_CONTINUATIONS; turn += 1) {
          throwIfAborted(effectiveSignal, 'claude-web-search')
          const remainingMs = Math.max(1_000, deadline - Date.now())
          const resp = await requestJson({
            url: endpoint,
            method: 'POST',
            headers: merged.headers,
            body: {
              model,
              max_tokens: 4096,
              messages,
              tools: [
                {
                  type: 'web_search_20250305',
                  name: 'web_search',
                  ...(maxUses !== undefined ? { max_uses: maxUses } : {}),
                },
              ],
            },
            timeoutMs: remainingMs,
            signal: effectiveSignal,
            secretsToRedact,
            providerLabel: 'claude-web-search',
            fetchImpl: deps.fetchImpl,
            allowUrlBasicAuth: false,
          })

          // Extract & accumulate billed turn usage BEFORE mapping business payload (which may throw tool_result_error) (W06).
          const turnBilling = extractClaudeUsageAndFee(resp.data)
          totalUsage = addOptionalUsage(totalUsage, turnBilling.usage)
          totalSearchFeeUsd += turnBilling.searchFeeUsd

          const mapped = mapClaudeWebSearchResponse(resp.data)
          if (mapped.result.content) aggregatedTextParts.push(mapped.result.content)
          aggregatedSources.push(...mapped.result.sources)

          if (
            mapped.stopReason === 'pause_turn' &&
            turn < MAX_CLAUDE_PAUSE_TURN_CONTINUATIONS &&
            isRecord(resp.data) &&
            Array.isArray(resp.data.content) &&
            Date.now() < deadline - 500
          ) {
            // Re-check abort/unload BEFORE dispatching continuation turn (W02)
            throwIfAborted(effectiveSignal, 'claude-web-search')
            messages.push({ role: 'assistant', content: resp.data.content })
            continue
          }

          throwIfAborted(effectiveSignal, 'claude-web-search')
          truncated = mapped.result.truncated
          break
        }

        const result: WebSearchResult = {
          ...(aggregatedTextParts.length > 0 ? { content: aggregatedTextParts.join('\n\n') } : {}),
          sources: normalizeSources(aggregatedSources),
          truncated,
        }
        const durationMs = Date.now() - startedAt
        recordGroundingUsage(deps.getLedger, {
          provider: 'anthropic',
          model,
          durationMs,
          status: 'ok',
          ...(totalUsage ? { usage: totalUsage } : {}),
          ...(totalSearchFeeUsd > 0 ? { extraCostUsd: Number(totalSearchFeeUsd.toFixed(8)) } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'claude-web-search',
          query: request.query,
          result,
          durationMs,
          status: 'ok',
        })
        return result
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        recordGroundingUsage(deps.getLedger, {
          provider: 'anthropic',
          model,
          durationMs,
          status,
          ...(totalUsage ? { usage: totalUsage } : {}),
          ...(totalSearchFeeUsd > 0 ? { extraCostUsd: Number(totalSearchFeeUsd.toFixed(8)) } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'claude-web-search',
          query: request.query,
          durationMs,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export function createOpenRouterOnlineProvider(deps: ModelGroundingProviderDeps): WebSearchProvider {
  const syncBase = (cfg: ModelGroundingRuntimeConfig): string => {
    const hints = readPiAiRouteHints(deps.ctx, ['openrouter'])
    return normalizeBaseUrl(nonEmptyString(cfg.openrouterBaseURL) ?? hints.baseURL ?? DEFAULT_OPENROUTER_BASE_URL)
  }

  const resolvePaired = (cfg: ModelGroundingRuntimeConfig, readValue: boolean) =>
    resolveModelGroundingEndpointAndCredential(deps.ctx, {
      piProviderIds: ['openrouter'],
      defaultBaseURL: DEFAULT_OPENROUTER_BASE_URL,
      overrideBaseURL: cfg.openrouterBaseURL,
      overrideApiKeyEnv: cfg.openrouterApiKeyEnv,
      defaultEnvRefs: ['OPENROUTER_API_KEY'],
      readValue,
    })

  return {
    id: 'openrouter-online',
    title: 'OpenRouter Web Plugin (:online)',
    description: {
      en: 'Stateless Route-A OpenRouter Chat Completions call with plugins: [{ id: "web" }] pass-through and full url_citation annotation extraction.',
      zh: '通过独立幕后请求透传 OpenRouter 联网插件（plugins: [{ id: "web" }] / :online），完整提取 url_citation 引用并计入前台辅助用量账本。',
    },
    available: () => isValidHttpUrl(syncBase(deps.getConfig())),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch || !cfg.openrouterOnlineEnabled) return false
      const resolved = await resolvePaired(cfg, false)
      if (!resolved.configured || !isValidHttpUrl(resolved.baseURL)) return false
      const model = await resolveGroundingModel(deps.ctx, {
        providerId: 'openrouter-online',
        piProviderIds: ['openrouter'],
        configuredModel: cfg.openrouterModel,
      })
      return Boolean(model)
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'openrouter-online')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      if (!cfg.openrouterOnlineEnabled) {
        throw new WebError('OpenRouter online search is disabled in settings.', 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
      }
      assertForegroundBudgetAvailable(deps, 'openrouter-online')
      const resolved = await resolvePaired(cfg, true)
      if (!resolved.value) {
        const detail = resolved.misconfiguredReason
          ? ` ${resolved.misconfiguredReason}`
          : ` (checked ${resolved.sourceRef ?? 'OPENROUTER_API_KEY'} and llm-pi-ai/openrouter).`
        throw new WebError(
          `OpenRouter online search requires an OpenRouter API key.${detail}`,
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      if (!isValidHttpUrl(resolved.baseURL)) {
        throw new WebError('OpenRouter online baseURL is not a valid HTTP(S) URL.', 'WEB_PROVIDER_MISCONFIGURED')
      }

      const rawModel = await resolveGroundingModel(deps.ctx, {
        providerId: 'openrouter-online',
        piProviderIds: ['openrouter'],
        configuredModel: cfg.openrouterModel,
      })
      if (!rawModel) {
        throw new WebError(
          'OpenRouter native search has no active or configured OpenRouter model. Select at least one model under Settings -> Models -> OpenRouter.',
          'WEB_PROVIDER_MISCONFIGURED',
        )
      }
      const endpoint = resolved.baseURL.endsWith('/chat/completions')
        ? resolved.baseURL
        : `${resolved.baseURL}/chat/completions`
      const maxResults = clampMaxResults(request.maxResults, 10, 20)
      const merged = mergeHeadersCaseInsensitive(
        resolved.headers,
        {
          authorization: `Bearer ${resolved.value}`,
          'http-referer': 'https://apsis.local',
          'x-title': 'Apsis',
        },
        { stripAuthHeaders: true },
      )
      let confirmedUsage: Partial<TokenUsage> | undefined
      let confirmedSearchFeeUsd = 0

      try {
        const resp = await requestJson({
          url: endpoint,
          method: 'POST',
          headers: merged.headers,
          body: {
            model: rawModel,
            messages: [
              {
                role: 'user',
                content: buildSearchPrompt(request.query, maxResults),
              },
            ],
            plugins: [
              {
                id: 'web',
                max_results: maxResults,
              },
            ],
          },
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          secretsToRedact: [resolved.value, ...merged.strippedSecrets, ...merged.sensitiveSecrets],
          providerLabel: 'openrouter-online',
          fetchImpl: deps.fetchImpl,
          allowUrlBasicAuth: false,
        })
        confirmedUsage = extractOpenRouterUsage(resp.data)
        const { result, usage, searchFeeUsd } = mapOpenRouterOnlineResponse(resp.data)
        if (usage) confirmedUsage = usage
        if (searchFeeUsd && searchFeeUsd > 0) confirmedSearchFeeUsd = searchFeeUsd
        throwIfAborted(effectiveSignal, 'openrouter-online')
        const durationMs = Date.now() - startedAt
        recordGroundingUsage(deps.getLedger, {
          provider: 'openrouter',
          model: rawModel,
          durationMs,
          status: 'ok',
          ...(confirmedUsage ? { usage: confirmedUsage } : {}),
          ...(confirmedSearchFeeUsd > 0 ? { extraCostUsd: confirmedSearchFeeUsd } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'openrouter-online',
          query: request.query,
          result,
          durationMs,
          status: 'ok',
        })
        return result
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        recordGroundingUsage(deps.getLedger, {
          provider: 'openrouter',
          model: rawModel,
          durationMs,
          status,
          ...(confirmedUsage ? { usage: confirmedUsage } : {}),
          ...(confirmedSearchFeeUsd > 0 ? { extraCostUsd: confirmedSearchFeeUsd } : {}),
        })
        deps.onSearchComplete?.({
          providerId: 'openrouter-online',
          query: request.query,
          durationMs,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}
