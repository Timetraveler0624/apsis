import { WebError, type WebSearchSource } from '@deepseek-ai/dsh-web'

export type FetchLike = typeof fetch

export const APSIS_WEB_USER_AGENT = 'apsis-web-providers/0.1.0 (+https://github.com/deepseek-ai)'

export interface JsonRequestOptions {
  readonly url: string
  readonly method?: 'GET' | 'POST'
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly secretsToRedact?: readonly string[]
  readonly providerLabel: string
  readonly fetchImpl?: FetchLike
}

export interface JsonResponseEnvelope {
  readonly status: number
  readonly ok: boolean
  readonly data: unknown
  readonly rawText: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/u, '')
}

export function isValidHttpUrl(value: string | undefined): boolean {
  if (!value) return false
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function redactSecrets(input: string, secrets: readonly string[] = []): string {
  let output = input
  for (const raw of secrets) {
    const secret = raw.trim()
    if (secret.length >= 4) {
      output = output.split(secret).join('[REDACTED]')
    }
  }
  // Also defensively strip any query string API keys (`?key=...` or `&api_key=...`)
  output = output.replace(/([?&](?:key|api_key|token|apikey)=)[^&\s"'`]+/giu, '$1[REDACTED]')
  return output
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

export function isTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'TimeoutError') return true
  if (error instanceof Error && error.name === 'TimeoutError') return true
  return false
}

export function throwIfAborted(signal: AbortSignal | undefined, providerLabel: string): void {
  if (signal?.aborted) {
    throw new WebError(`${providerLabel}: web search aborted`, 'WEB_ABORTED', {
      cause: signal.reason,
    })
  }
}

function buildCombinedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const safeTimeout = Math.max(1_000, Math.min(300_000, Math.floor(timeoutMs)))
  const timeoutController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort(new DOMException(`Timed out after ${String(safeTimeout)}ms`, 'TimeoutError'))
  }, safeTimeout)
  timer.unref?.()

  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutController.signal])
    : timeoutController.signal

  return {
    signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
    },
  }
}

function extractApiErrorDetail(data: unknown, rawText: string): string | undefined {
  if (isRecord(data)) {
    if (typeof data.error === 'string' && data.error.trim().length > 0) return data.error.trim()
    if (isRecord(data.error) && typeof data.error.message === 'string' && data.error.message.trim().length > 0) {
      return data.error.message.trim()
    }
    if (typeof data.message === 'string' && data.message.trim().length > 0) return data.message.trim()
    if (typeof data.detail === 'string' && data.detail.trim().length > 0) return data.detail.trim()
    if (typeof data.msg === 'string' && data.msg.trim().length > 0) return data.msg.trim()
  }
  const snippet = rawText.replace(/\s+/gu, ' ').trim()
  return snippet.length > 0 ? snippet.slice(0, 240) : undefined
}

export async function requestJson(options: JsonRequestOptions): Promise<JsonResponseEnvelope> {
  const {
    url,
    method = 'POST',
    headers = {},
    body,
    timeoutMs,
    signal: callerSignal,
    secretsToRedact = [],
    providerLabel,
    fetchImpl = globalThis.fetch,
  } = options

  throwIfAborted(callerSignal, providerLabel)

  const combined = buildCombinedSignal(callerSignal, timeoutMs)
  try {
    let response: Response
    try {
      const init: RequestInit = {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': APSIS_WEB_USER_AGENT,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        signal: combined.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }
      response = await fetchImpl(url, init)
    } catch (error) {
      if (callerSignal?.aborted) {
        throw new WebError(`${providerLabel}: web search aborted`, 'WEB_ABORTED', { cause: error })
      }
      if (combined.didTimeout() || isTimeoutError(error)) {
        throw new WebError(`${providerLabel}: request timed out after ${String(timeoutMs)}ms`, 'WEB_TIMEOUT', {
          cause: error,
        })
      }
      if (isAbortError(error)) {
        throw new WebError(`${providerLabel}: web search aborted`, 'WEB_ABORTED', { cause: error })
      }
      const safeErr = redactSecrets(error instanceof Error ? error.message : String(error), secretsToRedact)
      throw new WebError(`${providerLabel}: network request failed: ${safeErr}`, 'WEB_PROVIDER_ERROR', {
        cause: error,
      })
    }

    let rawText = ''
    try {
      rawText = await response.text()
    } catch (error) {
      if (callerSignal?.aborted) {
        throw new WebError(`${providerLabel}: web search aborted`, 'WEB_ABORTED', { cause: error })
      }
      if (combined.didTimeout() || isTimeoutError(error)) {
        throw new WebError(`${providerLabel}: response read timed out after ${String(timeoutMs)}ms`, 'WEB_TIMEOUT', {
          cause: error,
        })
      }
      const safeErr = redactSecrets(error instanceof Error ? error.message : String(error), secretsToRedact)
      throw new WebError(`${providerLabel}: failed reading response body: ${safeErr}`, 'WEB_PROVIDER_ERROR', {
        cause: error,
      })
    }

    let data: unknown = undefined
    if (rawText.trim().length > 0) {
      try {
        data = JSON.parse(rawText) as unknown
      } catch {
        data = undefined
      }
    }

    if (!response.ok) {
      const detail = extractApiErrorDetail(data, rawText)
      const safeMessage = redactSecrets(
        detail
          ? `${providerLabel}: HTTP ${String(response.status)} — ${detail}`
          : `${providerLabel}: HTTP ${String(response.status)}`,
        secretsToRedact,
      )
      throw new WebError(safeMessage, 'WEB_PROVIDER_ERROR')
    }

    if (data === undefined) {
      throw new WebError(`${providerLabel}: provider returned non-JSON or empty response body`, 'WEB_PROVIDER_ERROR')
    }

    return {
      status: response.status,
      ok: response.ok,
      data,
      rawText,
    }
  } finally {
    combined.cleanup()
  }
}

export function normalizeSources(
  candidates: readonly (Partial<WebSearchSource> & { readonly url?: string })[],
): WebSearchSource[] {
  const seen = new Set<string>()
  const out: WebSearchSource[] = []
  for (const item of candidates) {
    const url = nonEmptyString(item.url)
    if (!url || !isValidHttpUrl(url)) continue
    if (seen.has(url)) continue
    seen.add(url)
    const title = nonEmptyString(item.title)
    const snippet = nonEmptyString(item.snippet)
    const summary = nonEmptyString(item.summary)
    const publishedAt = nonEmptyString(item.publishedAt)
    out.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }
  return out
}

export function clampMaxResults(requested: number | undefined, fallback: number, ceiling: number): number {
  const base = requested === undefined || !Number.isFinite(requested) ? fallback : Math.floor(requested)
  return Math.max(1, Math.min(ceiling, base))
}
