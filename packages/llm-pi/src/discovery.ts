/**
 * Answering "which models can this provider serve?" for the configuration
 * surface's "fetch available models" action.
 */

import { normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import {
  attributionHeaders,
  INVALID_CREDENTIAL_CODE,
  LlmError,
  type LlmDiscoveredModel,
  type LlmModelDiscoveryOperation,
} from '@deepseek-ai/dsh-llm'
import {
  catalogModels,
  defaultCatalogRegistry,
  isOfficialCatalogOrigin,
  type PiCatalogRegistry,
} from './catalog.js'
import { sanitizeUrlForDisplay } from './catalog-cache.js'

const LISTABLE_PROTOCOLS: ReadonlySet<string> = new Set([
  'anthropic-messages',
  'google-generative-ai',
  'openai-completions',
  'openai-responses',
])

const ANTHROPIC_VERSION = '2023-06-01'
const ANTHROPIC_MODEL_LIMIT = 1000
const GEMINI_MODEL_LIMIT = 1000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_SAME_ORIGIN_REDIRECTS = 3

function hasSameHttpOrigin(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  try {
    const a = new URL(left)
    const b = new URL(right)
    if ((a.protocol !== 'http:' && a.protocol !== 'https:') || (b.protocol !== 'http:' && b.protocol !== 'https:')) {
      return false
    }
    return a.origin === b.origin
  } catch {
    return false
  }
}

interface ListingLimit {
  context?: unknown
  output?: unknown
}

interface ListingTopProvider {
  max_completion_tokens?: unknown
}

interface ListingEntry {
  id?: unknown
  name?: unknown
  display_name?: unknown
  displayName?: unknown
  contextWindow?: unknown
  context_window?: unknown
  context_length?: unknown
  max_input_tokens?: unknown
  maxOutputTokens?: unknown
  max_tokens?: unknown
  max_output_tokens?: unknown
  maxTokens?: unknown
  limit?: ListingLimit | null
  top_provider?: ListingTopProvider | null
}

function capacity(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) return candidate
  }
  return undefined
}

function label(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

function listingUrl(baseURL: string, api: string): string {
  const parsed = new URL(baseURL)
  parsed.hash = ''
  const basePath = parsed.pathname.replace(/\/+$/, '')
  if (api === 'google-generative-ai') {
    parsed.pathname = `${basePath}/models`
    parsed.searchParams.set('pageSize', String(GEMINI_MODEL_LIMIT))
    return parsed.toString()
  }
  if (api !== 'anthropic-messages') {
    parsed.pathname = `${basePath}/models`
    return parsed.toString()
  }
  const rootPath = basePath.endsWith('/v1') ? basePath.slice(0, -3) : basePath
  parsed.pathname = `${rootPath}/v1/models`
  parsed.searchParams.set('limit', String(ANTHROPIC_MODEL_LIMIT))
  return parsed.toString()
}

async function readBounded(response: Response, url: string): Promise<string> {
  const oversized = (): LlmError =>
    new LlmError(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, 'DISCOVERY_FAILED')
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw oversized()
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) throw oversized()
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

function readListing(body: unknown): LlmDiscoveredModel[] {
  const listing = body as { data?: unknown; models?: unknown } | null
  const data = listing?.data
  let listed: { readonly key?: string; readonly raw: unknown }[]
  if (Array.isArray(data)) {
    const rows = data as readonly unknown[]
    listed = rows.map(raw => ({ raw }))
  } else {
    const models = listing?.models
    if (models === null || typeof models !== 'object' || Array.isArray(models)) {
      throw new LlmError(
        'the endpoint\'s model listing has neither a "data" array nor a "models" object; '
          + 'enter this provider\'s models by hand',
        'DISCOVERY_FAILED',
      )
    }
    listed = Object.entries(models as Record<string, unknown>)
      .filter(([, raw]) => raw !== null && typeof raw === 'object' && !Array.isArray(raw))
      .map(([key, raw]) => ({ key, raw }))
  }
  const models: LlmDiscoveredModel[] = []
  for (const { key, raw } of listed) {
    const entry = raw as ListingEntry | null
    const id = label(key, entry?.id)
    if (id === undefined) continue
    const name = label(entry?.name, entry?.display_name, entry?.displayName) ?? id
    const contextWindow = capacity(
      entry?.contextWindow,
      entry?.context_window,
      entry?.context_length,
      entry?.max_input_tokens,
      entry?.limit?.context,
    )
    const maxTokens = capacity(
      entry?.maxOutputTokens,
      entry?.max_output_tokens,
      entry?.maxTokens,
      entry?.max_tokens,
      entry?.limit?.output,
      entry?.top_provider?.max_completion_tokens,
    )
    models.push({
      id,
      name,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  }
  return models
}

interface GeminiListingEntry {
  name?: unknown
  displayName?: unknown
  inputTokenLimit?: unknown
  outputTokenLimit?: unknown
  supportedGenerationMethods?: unknown
}

function readGeminiListing(body: unknown): LlmDiscoveredModel[] {
  const listed = (body as { models?: unknown } | null)?.models
  if (!Array.isArray(listed)) {
    throw new LlmError(
      'the endpoint\'s model listing has no "models" array; enter this provider\'s models by hand',
      'DISCOVERY_FAILED',
    )
  }
  const models: LlmDiscoveredModel[] = []
  for (const raw of listed as readonly unknown[]) {
    const entry = raw as GeminiListingEntry | null
    const methods = entry?.supportedGenerationMethods
    if (Array.isArray(methods) && !methods.includes('generateContent')) continue
    const id = label(entry?.name)?.replace(/^models\//, '')
    if (id === undefined || id.length === 0) continue
    const contextWindow = capacity(entry?.inputTokenLimit)
    const maxTokens = capacity(entry?.outputTokenLimit)
    models.push({
      id,
      name: label(entry?.displayName) ?? id,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  }
  return models
}

function usableProbeKey(raw: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  throw new LlmError(
    checked.reason === 'empty'
      ? "this provider's API key is blank; enter it on the Models page, or clear it to probe unauthenticated"
      : "this provider's API key contains characters no HTTP header can carry; paste the raw key only",
    INVALID_CREDENTIAL_CODE,
  )
}

export interface StoredModelDiscoveryProfile {
  /** Stored route baseURL; credentials/headers are inherited ONLY on exact origin match. */
  readonly baseURL: string | undefined
  readonly headers: Readonly<Record<string, string>> | undefined
  readonly resolveApiKey: () => Promise<string | undefined>
}

export async function discoverModels(
  request: LlmModelDiscoveryOperation,
  storedProfile?: () => StoredModelDiscoveryProfile | undefined,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): Promise<readonly LlmDiscoveredModel[]> {
  // Pure read-only discovery: return bundled+overlay catalog for built-in routes on official
  // origins, but probe live `/models` when a custom non-official relay `baseURL` is supplied.
  const usesCustomRelayBaseUrl =
    request.provider !== undefined
    && request.baseURL !== undefined
    && request.baseURL.length > 0
    && !isOfficialCatalogOrigin(request.provider, request.baseURL, registry)
  if (request.provider !== undefined && !usesCustomRelayBaseUrl) {
    const installed = catalogModels(request.provider, registry)
    if (installed.size > 0) {
      return [...installed.values()].map(model => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        inputModalities: [...model.input],
      }))
    }
  }
  if (request.baseURL === undefined || request.baseURL.length === 0) {
    throw new LlmError(
      `pi-ai ships no catalog for provider "${request.provider ?? ''}", so its models can only come from its`
        + " endpoint; set a baseURL, or enter this provider's models by hand",
      'DISCOVERY_FAILED',
    )
  }
  try {
    const parsedBase = new URL(request.baseURL)
    if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
      throw new Error('non-http protocol')
    }
  } catch {
    throw new LlmError('model discovery baseURL must be a valid http:// or https:// URL', 'DISCOVERY_FAILED')
  }
  let inferredCatalogApi: string | undefined
  if (request.api === undefined && request.provider !== undefined) {
    const installed = catalogModels(request.provider, registry)
    const apis = new Set<string>()
    for (const model of installed.values()) apis.add(model.api)
    if (apis.size === 1) {
      inferredCatalogApi = [...apis][0]
    }
  }
  const api = request.api ?? inferredCatalogApi ?? 'openai-completions'
  if (!LISTABLE_PROTOCOLS.has(api)) {
    throw new LlmError(
      `pi-ai protocol "${api}" has no model listing this build can read; enter this provider's models by hand`,
      'DISCOVERY_UNSUPPORTED',
    )
  }
  const url = listingUrl(request.baseURL, api)
  const safeUrl = sanitizeUrlForDisplay(url)
  const stored = storedProfile?.()
  // Security boundary (same-origin credential isolation): never ship stored API keys
  // or custom headers to an unsaved draft baseURL pointing at a different origin.
  const canInheritStoredAuth = stored !== undefined && hasSameHttpOrigin(request.baseURL, stored.baseURL)
  const inheritedHeaders = canInheritStoredAuth ? stored.headers : undefined
  const supplied = request.apiKey ?? (canInheritStoredAuth ? await stored.resolveApiKey() : undefined)
  const apiKey = supplied === undefined ? undefined : usableProbeKey(supplied)
  const hasSensitiveHeaders = apiKey !== undefined || (inheritedHeaders !== undefined && Object.keys(inheritedHeaders).length > 0)

  const headers = new Headers(inheritedHeaders === undefined ? undefined : Object.entries(inheritedHeaders))
  headers.set('accept', 'application/json')
  if (api === 'anthropic-messages') {
    headers.set('anthropic-version', ANTHROPIC_VERSION)
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
  } else if (api === 'google-generative-ai') {
    if (apiKey !== undefined) headers.set('x-goog-api-key', apiKey)
  } else if (apiKey !== undefined) {
    headers.set('authorization', `Bearer ${apiKey}`)
  }
  for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)

  let currentUrl = url
  let response: Response
  try {
    let redirects = 0
    for (;;) {
      response = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: hasSensitiveHeaders ? 'manual' : 'follow',
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      if (hasSensitiveHeaders && response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => {})
        const safeCurrentUrl = sanitizeUrlForDisplay(currentUrl)
        if (!location) {
          throw new LlmError(`${safeCurrentUrl} returned redirect ${response.status} without a Location header`, 'DISCOVERY_FAILED')
        }
        let nextUrl: string
        try {
          nextUrl = new URL(location, currentUrl).toString()
        } catch {
          throw new LlmError(`${safeCurrentUrl} returned an invalid redirect target`, 'DISCOVERY_FAILED')
        }
        if (!hasSameHttpOrigin(nextUrl, currentUrl)) {
          throw new LlmError(
            'model discovery refused a cross-origin redirect while credentials or custom headers were attached',
            'DISCOVERY_FAILED',
          )
        }
        redirects += 1
        if (redirects > MAX_SAME_ORIGIN_REDIRECTS) {
          throw new LlmError(`${safeUrl} exceeded maximum same-origin redirects`, 'DISCOVERY_FAILED')
        }
        currentUrl = nextUrl
        continue
      }
      break
    }
  } catch (error: unknown) {
    if (error instanceof LlmError) throw error
    if (request.signal?.aborted) {
      throw new LlmError('model discovery aborted by caller', 'ABORTED', { cause: error })
    }
    throw new LlmError(`could not reach ${safeUrl}`, 'DISCOVERY_FAILED')
  }
  if (!response.ok) {
    throw new LlmError(
      `${safeUrl} answered ${response.status}${response.status === 401 || response.status === 403 ? '; check the API key' : ''}`,
      'DISCOVERY_FAILED',
    )
  }
  let text: string
  try {
    text = await readBounded(response, safeUrl)
  } catch (error: unknown) {
    if (request.signal?.aborted) {
      throw new LlmError('model discovery aborted by caller', 'ABORTED', { cause: error })
    }
    throw error
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new LlmError(`${safeUrl} did not answer with JSON`, 'DISCOVERY_FAILED')
  }
  return api === 'google-generative-ai' ? readGeminiListing(body) : readListing(body)
}
