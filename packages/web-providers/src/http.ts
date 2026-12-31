import { WebError, type WebSearchSource } from '@deepseek-ai/dsh-web'
import manifest from '../package.json' with { type: 'json' }

export type FetchLike = typeof fetch

export const APSIS_WEB_USER_AGENT = 'apsis-web-providers/' + manifest.version

/** Lowercase authentication / credential-bearing HTTP header names stripped before injecting authoritative auth. */
export const AUTH_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'proxy-authorization',
  'cookie',
  'x-subscription-token',
  'x-dsh-auth-token',
  'anthropic-auth-token',
  'x-auth-token',
])

const SENSITIVE_HEADER_NAME_RE = /(?:auth|token|key|secret|cookie|signature|credential|password)/iu

/** Strict upper bound on buffered JSON response size to prevent host memory exhaustion (W-P2-02). */
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/**
 * WebError subclass carrying the upstream HTTP status code so callers (e.g. DeepSeek 401 token
 * invalidation and apsis-auto runtime fallback on 401/403/404) can react cleanly without parsing messages.
 */
export class ApsisWebHttpError extends WebError {
  readonly httpStatus: number

  constructor(message: string, httpStatus: number, code = 'WEB_PROVIDER_ERROR', options?: { cause?: unknown }) {
    super(message, code, options)
    this.name = 'ApsisWebHttpError'
    this.httpStatus = httpStatus
  }
}

export interface JsonRequestOptions {
  readonly url: string
  readonly method?: 'GET' | 'POST'
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly timeoutMs: number
  readonly maxResponseBytes?: number
  readonly signal?: AbortSignal
  readonly secretsToRedact?: readonly string[]
  readonly providerLabel: string
  readonly fetchImpl?: FetchLike
  /**
   * Whether URL-embedded userinfo (`https://user:pass@host`) may be converted into an implicit
   * `Authorization: Basic ...` header when no explicit `Authorization` header is supplied.
   * Defaults to `true` for third-party search providers (e.g. basic-auth-protected SearXNG).
   * Model-native grounding routes set `false` so URL userinfo is stripped and redacted without
   * creating dual auth headers alongside vendor API keys (`D3-04`).
   */
  readonly allowUrlBasicAuth?: boolean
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

export function isSameHttpOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  try {
    return new URL(a.trim()).origin.toLowerCase() === new URL(b.trim()).origin.toLowerCase()
  } catch {
    return false
  }
}

/**
 * Strip embedded userinfo (`user:pass@`), query string, and hash from a URL before exposing it
 * in snapshots or diagnostics (W-P1-02). Returns `origin + normalizedPath`.
 */
export function sanitizeEndpointForDisplay(rawUrl: string | undefined): string | undefined {
  const clean = nonEmptyString(rawUrl)
  if (!clean) return undefined
  try {
    const parsed = new URL(clean)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const path = parsed.pathname.replace(/\/+$/u, '')
    return path.length > 0 ? `${parsed.origin}${path}` : parsed.origin
  } catch {
    return undefined
  }
}

/**
 * Extract URL-embedded basic-auth credentials (`http://user:pass@host`) into an explicit
 * `Authorization: Basic ...` header and return a credential-free URL + secret list for redaction (W-P1-02).
 */
export function prepareUrlAndBasicAuth(rawUrl: string): {
  readonly cleanUrl: string
  readonly authHeader?: string
  readonly secrets: readonly string[]
} {
  try {
    const parsed = new URL(rawUrl)
    if (!parsed.username && !parsed.password) {
      return { cleanUrl: rawUrl, secrets: [] }
    }
    const rawUser = parsed.username
    const rawPass = parsed.password
    let decodedUser = rawUser
    let decodedPass = rawPass
    try {
      decodedUser = decodeURIComponent(rawUser)
    } catch {
      // Keep raw username if not percent-encoded
    }
    try {
      decodedPass = decodeURIComponent(rawPass)
    } catch {
      // Keep raw password if not percent-encoded
    }
    const encoded = Buffer.from(`${decodedUser}:${decodedPass}`, 'utf8').toString('base64')
    const authHeader = `Basic ${encoded}`
    const secrets: string[] = []
    const candidates = rawPass
      ? [rawPass, decodedPass, encoded, authHeader]
      : [rawUser, decodedUser, encoded, authHeader]
    for (const candidate of candidates) {
      if (candidate.length > 0 && !secrets.includes(candidate)) {
        secrets.push(candidate)
      }
    }
    parsed.username = ''
    parsed.password = ''
    return {
      cleanUrl: parsed.toString(),
      authHeader,
      secrets,
    }
  } catch {
    return { cleanUrl: rawUrl, secrets: [] }
  }
}

function extractHeaderSecretFragments(value: string): string[] {
  const trimmed = value.trim()
  if (trimmed.length < 4) return []
  const out = [trimmed]
  const schemeMatch = /^(?:bearer|basic|token)\s+(.+)$/iu.exec(trimmed)
  const payload = schemeMatch?.[1]?.trim()
  if (payload && payload.length >= 4 && !out.includes(payload)) {
    out.push(payload)
  }
  return out
}

/**
 * Merge base and authoritative HTTP headers with case-insensitive key normalization.
 * Optionally strips all credential/auth headers (and any caller-rejected headers) from `baseHeaders`
 * before writing authoritative headers, and collects sensitive/stripped header values for redaction.
 */
export function mergeHeadersCaseInsensitive(
  baseHeaders: Readonly<Record<string, string>> | undefined,
  authoritativeHeaders: Readonly<Record<string, string>>,
  options?: {
    readonly stripAuthHeaders?: boolean
    readonly rejectBaseHeader?: (nameLower: string, value: string) => boolean
  },
): {
  readonly headers: Record<string, string>
  readonly strippedSecrets: readonly string[]
  readonly sensitiveSecrets: readonly string[]
} {
  const headers: Record<string, string> = {}
  const strippedSecrets: string[] = []
  const sensitiveSecrets: string[] = []
  const stripAuth = options?.stripAuthHeaders === true

  const pushUnique = (list: string[], value: string): void => {
    for (const frag of extractHeaderSecretFragments(value)) {
      if (!list.includes(frag)) list.push(frag)
    }
  }

  if (baseHeaders) {
    for (const [rawKey, rawVal] of Object.entries(baseHeaders)) {
      if (typeof rawVal !== 'string') continue
      const keyLower = rawKey.trim().toLowerCase()
      if (!keyLower) continue
      if (stripAuth && AUTH_HEADER_NAMES.has(keyLower)) {
        pushUnique(strippedSecrets, rawVal)
        continue
      }
      if (options?.rejectBaseHeader?.(keyLower, rawVal)) {
        pushUnique(strippedSecrets, rawVal)
        continue
      }
      headers[keyLower] = rawVal
      if (AUTH_HEADER_NAMES.has(keyLower) || SENSITIVE_HEADER_NAME_RE.test(keyLower)) {
        pushUnique(sensitiveSecrets, rawVal)
      }
    }
  }

  for (const [rawKey, rawVal] of Object.entries(authoritativeHeaders)) {
    if (typeof rawVal !== 'string') continue
    const keyLower = rawKey.trim().toLowerCase()
    if (!keyLower) continue
    headers[keyLower] = rawVal
    if (AUTH_HEADER_NAMES.has(keyLower) || SENSITIVE_HEADER_NAME_RE.test(keyLower)) {
      pushUnique(sensitiveSecrets, rawVal)
    }
  }

  return { headers, strippedSecrets, sensitiveSecrets }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function redactSecrets(input: string, secrets: readonly string[] = []): string {
  let output = input
  for (const raw of secrets) {
    for (const secret of extractHeaderSecretFragments(raw)) {
      if (secret.length >= 6) {
        output = output.replace(new RegExp(escapeRegExp(secret), 'giu'), '[REDACTED]')
      } else if (secret.length >= 4) {
        output = output.split(secret).join('[REDACTED]')
      }
    }
  }
  // Redact embedded URL userinfo (`https://user:pass@host` or `https://token@host`) (W-P1-02)
  output = output.replace(/\b(https?:\/\/)([^/\s"'`@:]+):([^/\s"'`@]+)@/giu, '$1$2:[REDACTED]@')
  output = output.replace(/\b(https?:\/\/)([^/\s"'`@:]+)@/giu, '$1[REDACTED]@')
  // Redact query string credentials (`?key=...`, `&api_key=...`, `&token=...`, `&secret=...`, `&password=...`)
  output = output.replace(/([?&](?:key|api_key|token|apikey|secret|access_token|password)=)[^&\s"'`]+/giu, '$1[REDACTED]')
  // Redact inline HTTP auth headers case-insensitively (`Authorization: Bearer ...`, `X-API-Key: ...`, `X-Goog-Api-Key: ...`)
  output = output.replace(
    /\b(authorization|proxy-authorization|x-api-key|x-goog-api-key|x-subscription-token|x-dsh-auth-token|anthropic-auth-token|x-auth-token)(\s*:\s*)(?:(bearer|basic)\s+)?[^\s,;'"`]+/giu,
    (_m, name: string, sep: string, scheme?: string) => `${name}${sep}${scheme ? `${scheme} ` : ''}[REDACTED]`,
  )
  // Redact Bearer tokens and common vendor credential token shapes (case-insensitive)
  output = output.replace(/\b(bearer\s+)[a-z0-9._~+/=-]{12,}/giu, '$1[REDACTED]')
  output = output.replace(/\b(?:sk-ant-[a-z0-9_-]{8,}|sk-proj-[a-z0-9_-]{8,}|sk-or-[a-z0-9_-]{8,}|sk-[a-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|tvly-[a-z0-9_-]{12,}|BSA[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{16,})\b/giu, '[REDACTED]')
  // Redact explicit key=value secret assignments in queries/logs
  output = output.replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd)(\s*[=:]\s*)[^\s,;'"`]{4,}/giu, '$1$2[REDACTED]')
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

function hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, targetLower: string): boolean {
  return Object.keys(headers).some(k => k.toLowerCase() === targetLower)
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  providerLabel: string,
): Promise<string> {
  const declaredLen = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await response.body?.cancel()
    } catch {
      // Ignore cancel errors
    }
    throw new WebError(
      `${providerLabel}: response body exceeded maximum allowed size of ${String(maxBytes)} bytes`,
      'WEB_PROVIDER_ERROR',
    )
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new WebError(
        `${providerLabel}: response body exceeded maximum allowed size of ${String(maxBytes)} bytes`,
        'WEB_PROVIDER_ERROR',
      )
    }
    return text
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancel errors on aborting oversized body
        }
        throw new WebError(
          `${providerLabel}: response body exceeded maximum allowed size of ${String(maxBytes)} bytes`,
          'WEB_PROVIDER_ERROR',
        )
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Already released
    }
  }

  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
}

export async function requestJson(options: JsonRequestOptions): Promise<JsonResponseEnvelope> {
  const {
    url,
    method = 'POST',
    headers = {},
    body,
    timeoutMs,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    signal: callerSignal,
    secretsToRedact = [],
    providerLabel,
    fetchImpl = globalThis.fetch,
    allowUrlBasicAuth = true,
  } = options

  throwIfAborted(callerSignal, providerLabel)

  const preparedUrl = prepareUrlAndBasicAuth(url)
  const injectUrlBasicAuth =
    allowUrlBasicAuth &&
    Boolean(preparedUrl.authHeader) &&
    !hasHeaderCaseInsensitive(headers, 'authorization')
  const defaultHeaders: Record<string, string> = {
    accept: 'application/json',
    'user-agent': APSIS_WEB_USER_AGENT,
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(injectUrlBasicAuth && preparedUrl.authHeader
      ? { authorization: preparedUrl.authHeader }
      : {}),
  }
  const normalized = mergeHeadersCaseInsensitive(defaultHeaders, headers)
  const mergedHeaders = normalized.headers
  const effectiveSecrets = [
    ...secretsToRedact,
    ...preparedUrl.secrets,
    ...normalized.sensitiveSecrets,
  ]
  const safeMaxBytes = Math.max(1024, Math.floor(maxResponseBytes))

  const combined = buildCombinedSignal(callerSignal, timeoutMs)
  try {
    let response: Response
    try {
      const init: RequestInit = {
        method,
        redirect: 'error',
        headers: mergedHeaders,
        signal: combined.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }
      response = await fetchImpl(preparedUrl.cleanUrl, init)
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
      const safeErr = redactSecrets(error instanceof Error ? error.message : String(error), effectiveSecrets)
      throw new WebError(`${providerLabel}: network request failed: ${safeErr}`, 'WEB_PROVIDER_ERROR', {
        cause: error,
      })
    }

    let rawText = ''
    try {
      rawText = await readBoundedResponseText(response, safeMaxBytes, providerLabel)
    } catch (error) {
      if (error instanceof WebError) {
        throw error
      }
      if (callerSignal?.aborted) {
        throw new WebError(`${providerLabel}: web search aborted`, 'WEB_ABORTED', { cause: error })
      }
      if (combined.didTimeout() || isTimeoutError(error)) {
        throw new WebError(`${providerLabel}: response read timed out after ${String(timeoutMs)}ms`, 'WEB_TIMEOUT', {
          cause: error,
        })
      }
      const safeErr = redactSecrets(error instanceof Error ? error.message : String(error), effectiveSecrets)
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
        effectiveSecrets,
      )
      throw new ApsisWebHttpError(safeMessage, response.status, 'WEB_PROVIDER_ERROR')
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
