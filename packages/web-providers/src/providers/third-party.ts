import type { Context } from '@deepseek-ai/cordis'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web'
import { isCredentialRefConfigured, resolveCredentialRefValue } from '../credentials.js'
import {
  clampMaxResults,
  isRecord,
  isValidHttpUrl,
  nonEmptyString,
  normalizeBaseUrl,
  normalizeSources,
  redactSecrets,
  requestJson,
  throwIfAborted,
  type FetchLike,
} from '../http.js'

export const DEFAULT_BOCHA_BASE_URL = 'https://api.bochaai.com/v1/web-search'
export const DEFAULT_TAVILY_BASE_URL = 'https://api.tavily.com/search'
export const DEFAULT_BRAVE_BASE_URL = 'https://api.search.brave.com/res/v1/web/search'

export interface ThirdPartyRuntimeConfig {
  readonly enableWebSearch: boolean
  readonly requestTimeoutMs: number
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

export interface ThirdPartyProviderDeps {
  readonly ctx: Context
  readonly getConfig: () => ThirdPartyRuntimeConfig
  readonly lifecycleSignal?: AbortSignal
  readonly fetchImpl?: FetchLike
  readonly onSearchComplete?: (info: {
    readonly providerId: 'bocha' | 'tavily' | 'brave' | 'searxng'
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

function assertSearchEnabled(cfg: ThirdPartyRuntimeConfig): void {
  if (!cfg.enableWebSearch) {
    throw new WebError(
      'Web search is disabled in Apsis settings (enableWebSearch: false). Local web_fetch remains active.',
      'WEB_SEARCH_DISABLED',
    )
  }
}

export function mapBochaResponse(payload: unknown): WebSearchResult {
  if (!isRecord(payload)) {
    throw new WebError('Bocha returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }
  const container = isRecord(payload.data) ? payload.data : payload
  const webPages = isRecord(container.webPages) ? container.webPages : undefined
  const rawItems = Array.isArray(webPages?.value)
    ? webPages.value
    : Array.isArray(container.results)
      ? container.results
      : []

  const candidates: (Partial<WebSearchSource> & { url?: string })[] = []
  for (const item of rawItems) {
    if (!isRecord(item)) continue
    const url = nonEmptyString(item.url)
    if (!url) continue
    const title = nonEmptyString(item.name) ?? nonEmptyString(item.title)
    const snippet = nonEmptyString(item.snippet)
    const summary = nonEmptyString(item.summary)
    const publishedAt =
      nonEmptyString(item.datePublished) ?? nonEmptyString(item.dateLastCrawled) ?? nonEmptyString(item.publishedAt)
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

export function mapTavilyResponse(payload: unknown): WebSearchResult {
  if (!isRecord(payload)) {
    throw new WebError('Tavily returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }
  const answer = nonEmptyString(payload.answer)
  const rawResults = Array.isArray(payload.results) ? payload.results : []
  const candidates: (Partial<WebSearchSource> & { url?: string })[] = []

  for (const item of rawResults) {
    if (!isRecord(item)) continue
    const url = nonEmptyString(item.url)
    if (!url) continue
    const title = nonEmptyString(item.title)
    const contentText = nonEmptyString(item.content)
    const snippet = contentText && contentText.length > 260 ? `${contentText.slice(0, 257)}...` : contentText
    const publishedAt = nonEmptyString(item.published_date) ?? nonEmptyString(item.publishedDate)
    candidates.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(contentText !== undefined ? { summary: contentText } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }

  return {
    ...(answer !== undefined ? { content: answer } : {}),
    sources: normalizeSources(candidates),
    truncated: false,
  }
}

export function mapBraveResponse(payload: unknown): WebSearchResult {
  if (!isRecord(payload)) {
    throw new WebError('Brave returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }
  const webSection = isRecord(payload.web) ? payload.web : undefined
  const rawResults = Array.isArray(webSection?.results) ? webSection.results : []
  const candidates: (Partial<WebSearchSource> & { url?: string })[] = []

  for (const item of rawResults) {
    if (!isRecord(item)) continue
    const url = nonEmptyString(item.url)
    if (!url) continue
    const title = nonEmptyString(item.title)
    const snippet = nonEmptyString(item.description)
    const extraSnippets = Array.isArray(item.extra_snippets)
      ? item.extra_snippets.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : []
    const summary = extraSnippets.length > 0 ? extraSnippets.join(' ') : undefined
    const publishedAt = nonEmptyString(item.page_age) ?? nonEmptyString(item.age)
    candidates.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }

  // Brave Search API returns infoboxes under `infobox.results[]` (`long_desc` / `description`), not `infobox.description`.
  let infobox: string | undefined
  if (isRecord(payload.infobox) && Array.isArray(payload.infobox.results)) {
    for (const entry of payload.infobox.results) {
      if (!isRecord(entry)) continue
      const desc = nonEmptyString(entry.long_desc) ?? nonEmptyString(entry.description)
      if (desc) {
        infobox = desc
        break
      }
    }
  }
  return {
    ...(infobox !== undefined ? { content: infobox } : {}),
    sources: normalizeSources(candidates),
    truncated: false,
  }
}

export function mapSearxngResponse(payload: unknown): WebSearchResult {
  if (!isRecord(payload)) {
    throw new WebError('SearXNG returned an invalid JSON payload', 'WEB_PROVIDER_ERROR')
  }
  const rawResults = Array.isArray(payload.results) ? payload.results : []
  const candidates: (Partial<WebSearchSource> & { url?: string })[] = []

  for (const item of rawResults) {
    if (!isRecord(item)) continue
    const url = nonEmptyString(item.url)
    if (!url) continue
    const title = nonEmptyString(item.title)
    const snippet = nonEmptyString(item.content)
    const publishedAt = nonEmptyString(item.publishedDate) ?? nonEmptyString(item.pubdate)
    candidates.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }

  const answerTexts: string[] = []
  if (Array.isArray(payload.answers)) {
    for (const ans of payload.answers) {
      if (typeof ans === 'string' && ans.trim().length > 0) {
        answerTexts.push(ans.trim())
      } else if (isRecord(ans) && typeof ans.answer === 'string' && ans.answer.trim().length > 0) {
        answerTexts.push(ans.answer.trim())
      }
    }
  }
  if (Array.isArray(payload.infoboxes)) {
    for (const box of payload.infoboxes) {
      if (isRecord(box) && typeof box.content === 'string' && box.content.trim().length > 0) {
        answerTexts.push(box.content.trim())
      }
    }
  }

  const content = answerTexts.length > 0 ? answerTexts.join('\n\n') : undefined
  return {
    ...(content !== undefined ? { content } : {}),
    sources: normalizeSources(candidates),
    truncated: false,
  }
}

export function createBochaSearchProvider(deps: ThirdPartyProviderDeps): WebSearchProvider {
  return {
    id: 'bocha',
    title: 'Bocha Web Search / 博查搜索',
    description: {
      en: 'Third-party Chinese/global web search API with rich summaries and low latency in China. Requires BOCHA_API_KEY.',
      zh: '博查 Web Search API，国内直连低延迟且返回高质量网页摘要。需要配置 BOCHA_API_KEY。',
    },
    available: () => isValidHttpUrl(deps.getConfig().bochaBaseURL || DEFAULT_BOCHA_BASE_URL),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch) return false
      return isCredentialRefConfigured(deps.ctx, cfg.bochaApiKeyEnv || 'BOCHA_API_KEY')
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'bocha')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      const ref = cfg.bochaApiKeyEnv || 'BOCHA_API_KEY'
      const apiKey = await resolveCredentialRefValue(deps.ctx, ref)
      if (!apiKey) {
        throw new WebError(
          `Bocha search requires an API key under "${ref}". Configure it in Apsis Web Search settings or export ${ref}.`,
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      const endpoint = cfg.bochaBaseURL.trim() || DEFAULT_BOCHA_BASE_URL
      try {
        if (!isValidHttpUrl(endpoint)) {
          throw new WebError(
            'Bocha search requires a valid HTTP(S) bochaBaseURL in Apsis Web Search settings.',
            'WEB_PROVIDER_MISCONFIGURED',
          )
        }
        const resp = await requestJson({
          url: endpoint,
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}` },
          body: {
            query: request.query,
            summary: true,
            freshness: cfg.bochaFreshness || 'noLimit',
            count: clampMaxResults(request.maxResults, 10, 50),
          },
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          secretsToRedact: [apiKey],
          providerLabel: 'bocha',
          fetchImpl: deps.fetchImpl,
        })
        const result = mapBochaResponse(resp.data)
        deps.onSearchComplete?.({
          providerId: 'bocha',
          query: request.query,
          result,
          durationMs: Date.now() - startedAt,
          status: 'ok',
        })
        return result
      } catch (error) {
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        deps.onSearchComplete?.({
          providerId: 'bocha',
          query: request.query,
          durationMs: Date.now() - startedAt,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export function createTavilySearchProvider(deps: ThirdPartyProviderDeps): WebSearchProvider {
  return {
    id: 'tavily',
    title: 'Tavily Search',
    description: {
      en: 'AI-optimized web search engine supporting basic/advanced depth and optional answer synthesis. Requires TAVILY_API_KEY.',
      zh: '面向 AI 优化的 Tavily 搜索引擎，支持基础/深度检索与可选答案摘要。需要配置 TAVILY_API_KEY。',
    },
    available: () => isValidHttpUrl(deps.getConfig().tavilyBaseURL || DEFAULT_TAVILY_BASE_URL),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch) return false
      return isCredentialRefConfigured(deps.ctx, cfg.tavilyApiKeyEnv || 'TAVILY_API_KEY')
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'tavily')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      const ref = cfg.tavilyApiKeyEnv || 'TAVILY_API_KEY'
      const apiKey = await resolveCredentialRefValue(deps.ctx, ref)
      if (!apiKey) {
        throw new WebError(
          `Tavily search requires an API key under "${ref}". Configure it in Apsis Web Search settings or export ${ref}.`,
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      const endpoint = cfg.tavilyBaseURL.trim() || DEFAULT_TAVILY_BASE_URL
      try {
        if (!isValidHttpUrl(endpoint)) {
          throw new WebError(
            'Tavily search requires a valid HTTP(S) tavilyBaseURL in Apsis Web Search settings.',
            'WEB_PROVIDER_MISCONFIGURED',
          )
        }
        const resp = await requestJson({
          url: endpoint,
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}` },
          body: {
            query: request.query,
            search_depth: cfg.tavilySearchDepth || 'basic',
            include_answer: cfg.tavilyIncludeAnswer,
            max_results: clampMaxResults(request.maxResults, 10, 20),
          },
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          secretsToRedact: [apiKey],
          providerLabel: 'tavily',
          fetchImpl: deps.fetchImpl,
        })
        const result = mapTavilyResponse(resp.data)
        deps.onSearchComplete?.({
          providerId: 'tavily',
          query: request.query,
          result,
          durationMs: Date.now() - startedAt,
          status: 'ok',
        })
        return result
      } catch (error) {
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        deps.onSearchComplete?.({
          providerId: 'tavily',
          query: request.query,
          durationMs: Date.now() - startedAt,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export function createBraveSearchProvider(deps: ThirdPartyProviderDeps): WebSearchProvider {
  return {
    id: 'brave',
    title: 'Brave Web Search',
    description: {
      en: 'Independent web index via Brave Search API. Requires BRAVE_API_KEY.',
      zh: 'Brave 独立网页搜索索引 API。需要配置 BRAVE_API_KEY。',
    },
    available: () => isValidHttpUrl(deps.getConfig().braveBaseURL || DEFAULT_BRAVE_BASE_URL),
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch) return false
      return isCredentialRefConfigured(deps.ctx, cfg.braveApiKeyEnv || 'BRAVE_API_KEY')
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'brave')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      const ref = cfg.braveApiKeyEnv || 'BRAVE_API_KEY'
      const apiKey = await resolveCredentialRefValue(deps.ctx, ref)
      if (!apiKey) {
        throw new WebError(
          `Brave search requires an API key under "${ref}". Configure it in Apsis Web Search settings or export ${ref}.`,
          'WEB_PROVIDER_CREDENTIAL_MISSING',
        )
      }
      const base = cfg.braveBaseURL.trim() || DEFAULT_BRAVE_BASE_URL
      try {
        if (!isValidHttpUrl(base)) {
          throw new WebError(
            'Brave search requires a valid HTTP(S) braveBaseURL in Apsis Web Search settings.',
            'WEB_PROVIDER_MISCONFIGURED',
          )
        }
        const url = new URL(base)
        url.searchParams.set('q', request.query)
        url.searchParams.set('count', String(clampMaxResults(request.maxResults, 10, 20)))
        const resp = await requestJson({
          url: url.toString(),
          method: 'GET',
          headers: {
            'x-subscription-token': apiKey,
          },
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          secretsToRedact: [apiKey],
          providerLabel: 'brave',
          fetchImpl: deps.fetchImpl,
        })
        const result = mapBraveResponse(resp.data)
        deps.onSearchComplete?.({
          providerId: 'brave',
          query: request.query,
          result,
          durationMs: Date.now() - startedAt,
          status: 'ok',
        })
        return result
      } catch (error) {
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        deps.onSearchComplete?.({
          providerId: 'brave',
          query: request.query,
          durationMs: Date.now() - startedAt,
          status,
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export function createSearxngSearchProvider(deps: ThirdPartyProviderDeps): WebSearchProvider {
  return {
    id: 'searxng',
    title: 'SearXNG (Self-hosted / 自建搜索)',
    description: {
      en: 'Query your own local or private SearXNG instance JSON API without commercial API keys.',
      zh: '对接用户自建的本地或私有 SearXNG 实例 JSON API，无需商业密钥。',
    },
    available: () => true,
    ready: async () => {
      const cfg = deps.getConfig()
      if (!cfg.enableWebSearch) return false
      return isValidHttpUrl(cfg.searxngBaseURL)
    },
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const startedAt = Date.now()
      const effectiveSignal = combineOptionalSignals(signal, deps.lifecycleSignal)
      throwIfAborted(effectiveSignal, 'searxng')
      const cfg = deps.getConfig()
      assertSearchEnabled(cfg)
      const base = nonEmptyString(cfg.searxngBaseURL)
      if (!base || !isValidHttpUrl(base)) {
        throw new WebError(
          'SearXNG search requires a valid searxngBaseURL (e.g. http://127.0.0.1:8080) in Apsis Web Search settings.',
          'WEB_PROVIDER_MISCONFIGURED',
        )
      }
      const normalizedBase = normalizeBaseUrl(base)
      const endpointUrl = new URL(normalizedBase.endsWith('/search') ? normalizedBase : `${normalizedBase}/search`)
      endpointUrl.searchParams.set('q', request.query)
      endpointUrl.searchParams.set('format', 'json')
      if (nonEmptyString(cfg.searxngLanguage)) {
        endpointUrl.searchParams.set('language', cfg.searxngLanguage.trim())
      }
      if (nonEmptyString(cfg.searxngCategories)) {
        endpointUrl.searchParams.set('categories', cfg.searxngCategories.trim())
      }
      try {
        const resp = await requestJson({
          url: endpointUrl.toString(),
          method: 'GET',
          timeoutMs: cfg.requestTimeoutMs,
          signal: effectiveSignal,
          providerLabel: 'searxng',
          fetchImpl: deps.fetchImpl,
        })
        const result = mapSearxngResponse(resp.data)
        deps.onSearchComplete?.({
          providerId: 'searxng',
          query: request.query,
          result,
          durationMs: Date.now() - startedAt,
          status: 'ok',
        })
        return result
      } catch (error) {
        const status = error instanceof WebError && error.code === 'WEB_ABORTED' ? 'aborted' : 'error'
        deps.onSearchComplete?.({
          providerId: 'searxng',
          query: request.query,
          durationMs: Date.now() - startedAt,
          status,
          errorMessage: redactSecrets(error instanceof Error ? error.message : String(error)),
        })
        throw error
      }
    },
  }
}
