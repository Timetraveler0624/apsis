import type { HostObservable } from '../chat/apsis-stores.js'
import type { MockSettingsScenario } from './types.js'

// ---------------------------------------------------------------------------
// Constants & Upstream-Mirrored Domain Contracts
// ---------------------------------------------------------------------------

/** Settings namespace mounted for `@deepseek-ai/dsh-mcp-manager`. */
export const MCP_MANAGER_SETTINGS_NS = 'mcp-manager'

/** Valid server key / tool namespace (`[A-Za-z0-9_-]{1,32}`), matching `dsh-mcp-client`. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/** Valid credential reference name inside `${credential:REF}`. */
export const MCP_CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Reserved object property rejected/dropped by upstream `dsh-mcp-manager` Schemastery `z.dict`. */
export const MCP_FORBIDDEN_OBJECT_KEY = '__proto__'

/** Reserved Cordis Loader expression marker evaluated as JS during config loading. */
export const MCP_FORBIDDEN_LOADER_EXPR_KEY = '__jsExpr'

/** All reserved object keys forbidden in MCP server names, `env` keys, and `headers` keys. */
export const MCP_FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  MCP_FORBIDDEN_OBJECT_KEY,
  MCP_FORBIDDEN_LOADER_EXPR_KEY,
])

export function isForbiddenMcpObjectKey(key: string): boolean {
  return MCP_FORBIDDEN_OBJECT_KEYS.has(key) || MCP_FORBIDDEN_OBJECT_KEYS.has(key.trim())
}

/** Upper bound for timer delays (signed 32-bit int max), matching `@deepseek-ai/dsh-timeout`. */
export const MCP_MAX_TIMER_DELAY_MS = 2_147_483_647

/** Default per-attempt startup budget (ms), matching `dsh-mcp-manager`. */
export const MCP_DEFAULT_STARTUP_TIMEOUT_MS = 30_000

/** Default client-side safety timeout for one probe RPC (ms). */
export const MCP_DEFAULT_PROBE_SAFETY_TIMEOUT_MS = 30_000

/** Max credential references per `remote.credentials.describe` batch. */
const CREDENTIAL_DESCRIBE_BATCH_SIZE = 64

const TEMPLATE_TOKEN_RE = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g
const TEMPLATE_TOKEN_EXACT_RE = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/
const TEMPLATE_SUSPECT_RE = /\$\{[^}]*\}/g
const TEMPLATE_PORT_TOKEN_RE = /:(\$\{credential:[A-Za-z_][A-Za-z0-9_]*\})(?=[/?#\\]|$)/g
const TEMPLATE_LEADING_TOKEN_RE = /^(\$\{credential:[A-Za-z_][A-Za-z0-9_]*\})(?=[/?#:\\]|$)/
const STATIC_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i
const UNCLOSED_CREDENTIAL_PREFIX = '${credential:'

export type SettingsMcpTransport = 'stdio' | 'streamable-http'

export type SettingsMcpStreamStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'ended'

export type SettingsMcpCredentialLoadStatus = 'loading' | 'ready' | 'error'

export type McpProbeCancelReason =
  | 'superseded'
  | 'config-changed'
  | 'disposed'
  | 'timeout'
  | 'external'

/**
 * Error class preserving DSH remote `error.code` (e.g. `'settings/conflict'`) and
 * conflict-refresh metadata across async layers.
 */
export class McpRemoteError extends Error {
  readonly code?: string
  readonly refreshSucceeded?: boolean
  readonly refreshedRevision?: number

  constructor(
    message: string,
    code?: string,
    meta?: { readonly refreshSucceeded?: boolean; readonly refreshedRevision?: number },
  ) {
    super(message)
    this.name = 'McpRemoteError'
    if (code !== undefined) this.code = code
    if (meta?.refreshSucceeded !== undefined) this.refreshSucceeded = meta.refreshSucceeded
    if (meta?.refreshedRevision !== undefined) this.refreshedRevision = meta.refreshedRevision
  }
}

export function isMcpConflictError(err: unknown): err is McpRemoteError {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (err as { readonly code?: unknown }).code === 'settings/conflict',
  )
}

/**
 * Internal error raised when a probe is actively cancelled by adapter lifecycle
 * (`superseded`, `config-changed`, `disposed`, or external `AbortSignal`).
 */
export class McpProbeCancelledError extends Error {
  readonly reason: Exclude<McpProbeCancelReason, 'timeout'>

  constructor(reason: Exclude<McpProbeCancelReason, 'timeout'>) {
    super(`MCP probe cancelled (${reason})`)
    this.name = 'McpProbeCancelledError'
    this.reason = reason
  }
}

export function isMcpProbeSilentCancellation(err: unknown): boolean {
  if (err instanceof McpProbeCancelledError) {
    return (
      err.reason === 'superseded' ||
      err.reason === 'config-changed' ||
      err.reason === 'disposed'
    )
  }
  return false
}

export interface SettingsMcpCloseResult {
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}

export type SettingsMcpServerStatus =
  | { readonly state: 'closed'; readonly result: SettingsMcpCloseResult }
  | { readonly state: 'waiting-credentials'; readonly lastError: string }
  | { readonly state: 'connecting'; readonly attempt: number }
  | { readonly state: 'connected'; readonly toolCount: number; readonly connectedAt: number }
  | {
      readonly state: 'reconnecting'
      readonly attempt: number
      readonly maxAttempts: number
      readonly nextRetryAtMs: number
      readonly lastError: string
    }
  | {
      readonly state: 'failed'
      readonly reason: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation'
      readonly lastError?: string
    }
  | { readonly state: 'disabled' }
  | { readonly state: 'failed'; readonly reason: 'load'; readonly lastError: string }
  | { readonly state: 'failed'; readonly reason: 'cleanup'; readonly result: SettingsMcpCloseResult }

export interface SettingsMcpManagedServerView {
  readonly name: string
  readonly configured: boolean
  readonly status: SettingsMcpServerStatus
}

export type SettingsMcpProbeStage = 'connect' | 'list'

export interface SettingsMcpProbeSuccess {
  readonly ok: true
  readonly serverInfo?: { readonly name: string; readonly version: string }
  readonly toolNames: readonly string[]
  readonly truncated: boolean
  readonly durationMs: number
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}

export interface SettingsMcpProbeFailure {
  readonly ok: false
  readonly stage: SettingsMcpProbeStage
  readonly message: string
  readonly durationMs: number
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}

export type SettingsMcpProbeResult = SettingsMcpProbeSuccess | SettingsMcpProbeFailure

export interface SettingsMcpReconnectConfig {
  readonly enabled: boolean
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly maxAttempts: number
}

export const MCP_DEFAULT_RECONNECT: SettingsMcpReconnectConfig = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})

export interface SettingsMcpServerConfig {
  readonly transport: SettingsMcpTransport
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly enabled: boolean
  readonly startupTimeoutMs: number
  readonly toolCallTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly reconnect: SettingsMcpReconnectConfig
}

export interface SettingsMcpServerDraft {
  readonly transport: SettingsMcpTransport
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly enabled?: boolean
  readonly startupTimeoutMs?: number
  readonly toolCallTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly reconnect?: Partial<SettingsMcpReconnectConfig>
}

export type SettingsMcpServerSource =
  | 'user'
  | 'base'
  | 'override'
  | 'plugin'
  | 'cleanup-orphaned'

export interface SettingsMcpCredentialStatus {
  readonly ref: string
  readonly status: SettingsMcpCredentialLoadStatus
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
  readonly masked?: string
  readonly error?: string
}

export interface SettingsMcpServerRow {
  readonly name: string
  readonly source: SettingsMcpServerSource
  readonly configured: boolean
  readonly editable: boolean
  readonly removable: boolean
  readonly resettable: boolean
  readonly enabled: boolean
  readonly transport?: SettingsMcpTransport
  readonly config?: SettingsMcpServerConfig
  readonly status: SettingsMcpServerStatus
  readonly referencedCredentials: readonly string[]
  readonly revision?: number
  readonly latestProbe?: SettingsMcpProbeResult
  readonly probing: boolean
  readonly busy: boolean
}

export interface SettingsMcpState {
  readonly available: boolean
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly streamConnected: boolean
  readonly streamStatus: SettingsMcpStreamStatus
  readonly streamError: string | null
  readonly error: string | null
  readonly credentialError: string | null
  readonly revision?: number
  readonly refreshSuccessSeq?: number
  readonly busyCredentialRefs: readonly string[]
  readonly servers: readonly SettingsMcpServerRow[]
  readonly credentials: Readonly<Record<string, SettingsMcpCredentialStatus>>
}

export type SettingsMcpSnapshot = SettingsMcpState

export interface SettingsMcpSectionAdapter {
  readonly state: HostObservable<SettingsMcpState>
  refresh(): Promise<void>
  saveServer(
    name: string,
    draft: SettingsMcpServerDraft,
    opts?: { readonly isNew?: boolean; readonly expectedRevision?: number },
  ): Promise<void>
  toggleServer(name: string, enabled: boolean): Promise<void>
  removeOrResetServer(name: string, expectedRevision?: number): Promise<void>
  restartServer(name: string): Promise<void>
  probeServer(name: string, signal?: AbortSignal): Promise<SettingsMcpProbeResult>
  clearProbeResult?(name: string): void
  describeCredentials?(refs: readonly string[]): Promise<void>
  setCredential(ref: string, value: string): Promise<void>
  unsetCredential(ref: string): Promise<void>
  dispose(): void
}

// ---------------------------------------------------------------------------
// Defensive Structural Types for DSH Host / Remote Context
// ---------------------------------------------------------------------------

type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }

interface SettingsNamespaceViewLike {
  readonly ns: string
  readonly value: unknown
  readonly base?: unknown
  readonly user?: unknown
  readonly revision?: number
}

interface RemoteStreamFrameLike<T> {
  readonly generation: number
  readonly value: T
  readonly signal: AbortSignal
  accept(): void
}

interface RemoteStreamLike<T> extends AsyncIterable<RemoteStreamFrameLike<T>> {
  dispose(): Promise<void> | void
}

interface RemoteStreamOptionsLike<T> {
  readonly name: string
  readonly open: (signal: AbortSignal) => AsyncIterable<T>
  readonly ended: (accepted: boolean) => Error
  readonly carrierFailed?: (error: unknown) => void
}

export interface McpManagerRemoteLike {
  watch(
    signal?: AbortSignal,
  ):
    | AsyncIterable<readonly SettingsMcpManagedServerView[]>
    | Promise<AsyncIterable<readonly SettingsMcpManagedServerView[]>>
  restart(name: string): Promise<RemoteResultLike<void> | void>
  probe(
    name: string,
    signal?: AbortSignal,
  ): Promise<RemoteResultLike<SettingsMcpProbeResult> | SettingsMcpProbeResult>
}

export interface McpRemoteLike {
  $on?(event: string, listener: (...args: unknown[]) => void): () => void
  $stream?<T>(options: RemoteStreamOptionsLike<T>): RemoteStreamLike<T>
  readonly mcpManager?: McpManagerRemoteLike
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
      ops: readonly {
        readonly op: 'set' | 'unset'
        readonly path: readonly string[]
        readonly value?: unknown
      }[],
      expectedRevision?: number,
    ): Promise<RemoteResultLike<SettingsNamespaceViewLike>>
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
}

export interface LiveMcpContextLike {
  get?(name: string): unknown
  readonly remote?: McpRemoteLike
}

export interface LiveMcpAdapterOptions {
  readonly ctx?: LiveMcpContextLike
  readonly remote?: McpRemoteLike
  readonly probeTimeoutMs?: number
}

// ---------------------------------------------------------------------------
// Prototype-Safe Record Helpers & Pure Validation / Sanitization Utilities
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function defineOwn<V>(target: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

function createNullProtoRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && (err as { readonly name?: unknown }).name === 'AbortError',
  )
}

function createAbortError(message: string): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function isRemoteResult<T>(value: unknown): value is RemoteResultLike<T> {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false
  if (value.ok === true) return 'value' in value
  return isRecord(value.error) && typeof value.error.message === 'string'
}

/**
 * Validates server names against `[A-Za-z0-9_-]{1,32}` and explicitly rejects reserved keys
 * (`'__proto__'` dropped by Schemastery `z.dict`, and `'__jsExpr'` evaluated by Cordis Loader).
 */
export function isValidMcpServerName(name: string): boolean {
  return !isForbiddenMcpObjectKey(name) && MCP_SERVER_NAME_PATTERN.test(name)
}

/**
 * Checks whether any `${...}` occurrence in `value` fails strict `${credential:REF}` syntax,
 * mirroring `@deepseek-ai/dsh-mcp-client/src/templates.ts`.
 * Returns the first offending token string, or `null` when valid.
 */
export function findInvalidTemplateToken(value: string): string | null {
  TEMPLATE_SUSPECT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TEMPLATE_SUSPECT_RE.exec(value)) !== null) {
    const token = match[0]
    if (!TEMPLATE_TOKEN_EXACT_RE.test(token)) {
      return token
    }
  }
  return null
}

function hasUnclosedCredentialTemplate(value: string): boolean {
  const withoutValidTokens = value.replace(TEMPLATE_TOKEN_RE, '')
  return withoutValidTokens.includes(UNCLOSED_CREDENTIAL_PREFIX)
}

/**
 * Throws a clear diagnostic matching upstream `assertTemplateSyntax` when `value` contains
 * any malformed `${...}` occurrence.
 */
export function assertMcpTemplateSyntax(value: string, where: string): void {
  const invalid = findInvalidTemplateToken(value)
  if (invalid !== null) {
    throw new Error(`${where}: "${invalid}" is not a template token — use \${credential:REF}`)
  }
}

/**
 * Extracts referenced credential names from a single string in template order.
 */
export function extractMcpCredentialRefsFromString(value: string): string[] {
  const refs: string[] = []
  TEMPLATE_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TEMPLATE_TOKEN_RE.exec(value)) !== null) {
    const name = match[1]
    if (name) refs.push(name)
  }
  return refs
}

/**
 * Extracts unique referenced credential names from the active transport fields of a draft/config,
 * preserving first-seen discovery order.
 */
export function extractMcpCredentialRefsFromDraft(
  draft: Pick<
    SettingsMcpServerDraft,
    'transport' | 'command' | 'args' | 'env' | 'cwd' | 'url' | 'headers'
  >,
): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  const collect = (raw: string | undefined): void => {
    if (!raw) return
    for (const ref of extractMcpCredentialRefsFromString(raw)) {
      if (!seen.has(ref)) {
        seen.add(ref)
        ordered.push(ref)
      }
    }
  }

  if (draft.transport === 'stdio') {
    collect(draft.command)
    if (Array.isArray(draft.args)) {
      for (const arg of draft.args) collect(arg)
    }
    if (draft.env) {
      for (const key of Object.keys(draft.env)) collect(draft.env[key])
    }
    collect(draft.cwd)
  } else {
    collect(draft.url)
    if (draft.headers) {
      for (const key of Object.keys(draft.headers)) collect(draft.headers[key])
    }
  }
  return ordered
}

/**
 * Validates a Streamable HTTP endpoint URL, supporting valid upstream `${credential:REF}`
 * templates including full-URL templates (`${credential:MCP_URL}`), base-URL templates
 * (`${credential:MCP_BASE}/mcp`), and port templates (`https://example.com:${credential:MCP_PORT}/mcp`),
 * while strictly rejecting unclosed `${credential:` sequences and non-HTTP static schemes.
 */
export function isValidMcpHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (findInvalidTemplateToken(trimmed) !== null) return false
  if (hasUnclosedCredentialTemplate(trimmed)) return false

  // A standalone `${credential:REF}` resolves to the full endpoint URL at runtime.
  if (TEMPLATE_TOKEN_EXACT_RE.test(trimmed)) return true

  let candidate = trimmed
  if (STATIC_SCHEME_RE.test(candidate)) {
    if (!HTTP_SCHEME_PREFIX_RE.test(candidate)) return false
  } else if (TEMPLATE_LEADING_TOKEN_RE.test(candidate)) {
    candidate = candidate.replace(TEMPLATE_LEADING_TOKEN_RE, 'https://credplaceholder.invalid')
  } else {
    return false
  }

  // Replace port-position `:${credential:REF}` with a numeric port before `new URL(...)`.
  candidate = candidate.replace(TEMPLATE_PORT_TOKEN_RE, ':8080')
  candidate = candidate.replace(TEMPLATE_TOKEN_RE, 'credplaceholder')

  try {
    const parsed = new URL(candidate)
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    )
  } catch {
    return false
  }
}

/**
 * Produces a secret-safe target summary for collapsed server rows, `title` tooltips, and search.
 * - For `stdio`: returns ONLY the executable `command` (never raw `args`).
 * - For `streamable-http`:
 *   - Static HTTP(S) URLs use `new URL(trimmed).origin` (stripping userinfo, backslash/slash paths,
 *     query, and hash).
 *   - Template URLs split authority boundaries on `/[/?#\\]/` and strip userinfo (`@`).
 *   - Returns `''` if no safe boundary can be guaranteed (and `null` when config is absent/empty).
 */
export function formatSafeMcpTargetSummary(
  config: SettingsMcpServerConfig | undefined,
): string | null {
  if (!config) return null
  if (config.transport === 'stdio') {
    const cmd = config.command.trim()
    return cmd || null
  }
  const trimmed = config.url.trim()
  if (!trimmed) return null
  if (TEMPLATE_TOKEN_EXACT_RE.test(trimmed)) return trimmed

  if (!trimmed.includes('${')) {
    try {
      const parsed = new URL(trimmed)
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.origin &&
        parsed.origin !== 'null'
      ) {
        return parsed.origin
      }
    } catch {
      // Fall through to empty string when unparseable.
    }
    return ''
  }

  if (findInvalidTemplateToken(trimmed) !== null || hasUnclosedCredentialTemplate(trimmed)) {
    return ''
  }

  const schemeMatch = /^(https?:\/\/)([^/?#\\]*)/iu.exec(trimmed)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    const authority = schemeMatch[2]!
    const atIdx = authority.lastIndexOf('@')
    const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority
    if (!hostPort || /\s/u.test(hostPort)) return ''
    return `${scheme}${hostPort}`
  }

  const leadingTokenMatch = TEMPLATE_LEADING_TOKEN_RE.exec(trimmed)
  if (leadingTokenMatch) {
    return leadingTokenMatch[1]!
  }
  return ''
}

const DIAGNOSTIC_URL_RE = /(?<![A-Za-z0-9])(?:https?|wss?):\/\/[^\s"<>`]+/giu
const DIAGNOSTIC_AUTH_TOKEN_RE = /\b(Bearer|Basic)\s+[^\s"'<>`)\]},;]+/giu

function countCharOccurrences(text: string, ch: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) count += 1
  }
  return count
}

function splitTrailingUrlPunctuation(
  candidate: string,
  precededBySingleQuote: boolean,
): {
  readonly core: string
  readonly suffix: string
} {
  let end = candidate.length
  let closingSingleQuoteAvailable = precededBySingleQuote
  while (end > 0) {
    const ch = candidate[end - 1]!
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?') {
      end -= 1
      continue
    }
    if (ch === "'" && closingSingleQuoteAvailable) {
      end -= 1
      closingSingleQuoteAvailable = false
      continue
    }
    if (ch === ')') {
      const slice = candidate.slice(0, end)
      if (countCharOccurrences(slice, ')') > countCharOccurrences(slice, '(')) {
        end -= 1
        continue
      }
    }
    if (ch === ']') {
      const slice = candidate.slice(0, end)
      if (countCharOccurrences(slice, ']') > countCharOccurrences(slice, '[')) {
        end -= 1
        continue
      }
    }
    if (ch === '}') {
      const slice = candidate.slice(0, end)
      if (countCharOccurrences(slice, '}') > countCharOccurrences(slice, '{')) {
        end -= 1
        continue
      }
    }
    break
  }
  return {
    core: candidate.slice(0, end),
    suffix: candidate.slice(end),
  }
}

/**
 * Sanitizes free-form error/probe/cleanup/metadata diagnostic text so embedded URL userinfo/path/
 * query/hash secrets (including IPv6 `[::1]`, parenthesized paths, and apostrophes like `O'Brien`)
 * and inline `Bearer`/`Basic` credentials can never leak into UI rows, banners, or tooltips (P2-02).
 */
export function sanitizeMcpDiagnosticText(raw: string): string {
  if (!raw) return raw
  const redactedUrls = raw.replace(
    DIAGNOSTIC_URL_RE,
    (match: string, offset: number, full: string) => {
      const precededBySingleQuote = offset > 0 && full[offset - 1] === "'"
      const { core, suffix } = splitTrailingUrlPunctuation(match, precededBySingleQuote)
      if (!core || core.includes('${')) {
        return `[redacted-url]${suffix}`
      }
      try {
        const parsed = new URL(core)
        if (
          (parsed.protocol === 'http:' ||
            parsed.protocol === 'https:' ||
            parsed.protocol === 'ws:' ||
            parsed.protocol === 'wss:') &&
          parsed.hostname.length > 0 &&
          parsed.host.length > 0
        ) {
          return `${parsed.protocol}//${parsed.host}${suffix}`
        }
      } catch {
        // Fall through to redacted placeholder when URL cannot be parsed cleanly.
      }
      return `[redacted-url]${suffix}`
    },
  )
  return redactedUrls.replace(DIAGNOSTIC_AUTH_TOKEN_RE, '$1 [redacted]')
}

/**
 * Maps a character offset in a textarea-normalized string (`\r\n` and standalone `\r` -> `\n`)
 * back to the exact character offset in the underlying raw string (P2-03).
 */
export function mapNormalizedOffsetToRaw(raw: string, normalizedOffset: number): number {
  if (normalizedOffset <= 0) return 0
  let normIdx = 0
  let rawIdx = 0
  while (rawIdx < raw.length && normIdx < normalizedOffset) {
    if (raw.charCodeAt(rawIdx) === 13 && raw.charCodeAt(rawIdx + 1) === 10) {
      rawIdx += 2
    } else {
      rawIdx += 1
    }
    normIdx += 1
  }
  return rawIdx
}

/**
 * Joins raw arg segments without allowing a trailing standalone `\r` to fuse with a leading `\n`
 * into a single `\r\n`, guaranteeing `normalizeForTextarea(result) === nextNormalized` (R4-3).
 */
function joinRawArgSegments(rawBefore: string, inserted: string, rawAfter: string): string {
  let before = rawBefore
  let mid = inserted
  if (mid.length === 0) {
    if (before.endsWith('\r') && rawAfter.startsWith('\n')) {
      before = `${before.slice(0, -1)}\n`
    }
    return `${before}${rawAfter}`
  }
  if (before.endsWith('\r') && mid.startsWith('\n')) {
    before = `${before.slice(0, -1)}\n`
  }
  if (mid.endsWith('\r') && rawAfter.startsWith('\n')) {
    mid = `${mid.slice(0, -1)}\n`
  }
  return `${before}${mid}${rawAfter}`
}

/**
 * Splices raw clipboard text (preserving `\r\n` and `\n` verbatim) into `prevRaw` at textarea
 * selection bounds `[selStartNorm, selEndNorm]` without altering untouched segments or fusing
 * standalone `\r` + `\n` across splice boundaries (P2-03, R4-3).
 */
export function spliceRawArgPaste(
  prevRaw: string,
  selStartNorm: number,
  selEndNorm: number,
  pastedRaw: string,
): string {
  const startNorm = Math.max(0, selStartNorm)
  const endNorm = Math.max(startNorm, selEndNorm)
  const rawStart = mapNormalizedOffsetToRaw(prevRaw, startNorm)
  const rawEnd = mapNormalizedOffsetToRaw(prevRaw, endNorm)
  return joinRawArgSegments(prevRaw.slice(0, rawStart), pastedRaw, prevRaw.slice(rawEnd))
}

export interface NormalizedArgEditHint {
  readonly preStart?: number
  readonly preEnd?: number
  readonly postStart?: number
  readonly inputType?: string
}

/**
 * Applies a normalized `<textarea>` `onChange` value back onto `prevRaw` by resolving the exact
 * edited normalized span `[delStart, delEnd)` + `inserted` (using pre-edit selection/`inputType`
 * and post-edit caret when available to disambiguate adjacent mixed `\r\n`/`\n` newlines such as
 * deleting the first vs second newline in `a\r\n\nb`), falling back to LCP/LCS diff when no
 * matching cursor hint is available, and preventing standalone `\r` + `\n` fusion (P2-03, R4-3).
 */
export function applyNormalizedArgChange(
  prevRaw: string,
  nextNormalized: string,
  hint?: NormalizedArgEditHint,
): string {
  const prevNorm = prevRaw.replace(/\r\n|\r/gu, '\n')
  const nextNorm = nextNormalized.replace(/\r\n|\r/gu, '\n')

  const tryApplySpan = (delStart: number, delEnd: number, inserted: string): string | null => {
    if (
      !Number.isInteger(delStart) ||
      !Number.isInteger(delEnd) ||
      delStart < 0 ||
      delStart > delEnd ||
      delEnd > prevNorm.length
    ) {
      return null
    }
    if (`${prevNorm.slice(0, delStart)}${inserted}${prevNorm.slice(delEnd)}` !== nextNorm) {
      return null
    }
    const rawStart = mapNormalizedOffsetToRaw(prevRaw, delStart)
    const rawEnd = mapNormalizedOffsetToRaw(prevRaw, delEnd)
    return joinRawArgSegments(prevRaw.slice(0, rawStart), inserted, prevRaw.slice(rawEnd))
  }

  if (hint) {
    const delta = nextNorm.length - prevNorm.length
    const hasPre = hint.preStart !== undefined && hint.preEnd !== undefined
    if (hasPre) {
      const s = Math.min(hint.preStart!, hint.preEnd!)
      const e = Math.max(hint.preStart!, hint.preEnd!)
      if (e > s) {
        const insertedLen = nextNorm.length - (prevNorm.length - (e - s))
        if (insertedLen >= 0) {
          const applied = tryApplySpan(s, e, nextNorm.slice(s, s + insertedLen))
          if (applied !== null) return applied
        }
      } else if (delta < 0) {
        const deletedCount = -delta
        if (
          hint.inputType === 'deleteContentBackward' ||
          (hint.inputType !== 'deleteContentForward' &&
            hint.postStart !== undefined &&
            hint.postStart === s - deletedCount)
        ) {
          const applied = tryApplySpan(s - deletedCount, s, '')
          if (applied !== null) return applied
        }
        if (
          hint.inputType === 'deleteContentForward' ||
          (hint.postStart !== undefined && hint.postStart === s)
        ) {
          const applied = tryApplySpan(s, s + deletedCount, '')
          if (applied !== null) return applied
        }
      } else {
        const applied = tryApplySpan(s, s, nextNorm.slice(s, s + delta))
        if (applied !== null) return applied
      }
    }

    if (hint.postStart !== undefined) {
      if (delta < 0) {
        const deletedCount = -delta
        const applied = tryApplySpan(hint.postStart, hint.postStart + deletedCount, '')
        if (applied !== null) return applied
      } else if (delta > 0 && hint.postStart >= delta) {
        const start = hint.postStart - delta
        const applied = tryApplySpan(start, start, nextNorm.slice(start, hint.postStart))
        if (applied !== null) return applied
      }
    }
  }

  let prefix = 0
  const minLen = Math.min(prevNorm.length, nextNorm.length)
  while (prefix < minLen && prevNorm.charCodeAt(prefix) === nextNorm.charCodeAt(prefix)) {
    prefix += 1
  }
  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix &&
    prevNorm.charCodeAt(prevNorm.length - 1 - suffix) ===
      nextNorm.charCodeAt(nextNorm.length - 1 - suffix)
  ) {
    suffix += 1
  }
  const rawStart = mapNormalizedOffsetToRaw(prevRaw, prefix)
  const rawEnd = mapNormalizedOffsetToRaw(prevRaw, prevNorm.length - suffix)
  const inserted = nextNorm.slice(prefix, nextNorm.length - suffix)
  return joinRawArgSegments(prevRaw.slice(0, rawStart), inserted, prevRaw.slice(rawEnd))
}

function sortedEntries(record: Readonly<Record<string, string>>): [string, string][] {
  return Object.keys(record)
    .sort()
    .map(key => [key, record[key] ?? ''])
}

/**
 * Computes a deterministic canonical fingerprint for a server config so probe results and edit
 * conflict detection can reliably spot actual configuration changes.
 */
export function computeMcpConfigFingerprint(
  config: SettingsMcpServerConfig | undefined,
): string {
  if (!config) return 'none'
  return JSON.stringify({
    transport: config.transport,
    command: config.command,
    args: [...config.args],
    env: sortedEntries(config.env),
    cwd: config.cwd,
    url: config.url,
    headers: sortedEntries(config.headers),
    enabled: config.enabled,
    startupTimeoutMs: config.startupTimeoutMs,
    toolCallTimeoutMs: config.toolCallTimeoutMs ?? null,
    closeTimeoutMs: config.closeTimeoutMs ?? null,
    reconnect: {
      enabled: config.reconnect.enabled,
      initialDelayMs: config.reconnect.initialDelayMs,
      maxDelayMs: config.reconnect.maxDelayMs,
      maxAttempts: config.reconnect.maxAttempts,
    },
  })
}

export function deepEqualMcpServerConfig(
  a: SettingsMcpServerConfig | undefined,
  b: SettingsMcpServerConfig | undefined,
): boolean {
  return computeMcpConfigFingerprint(a) === computeMcpConfigFingerprint(b)
}

function validatePositiveBudget(value: number, fieldName: string): number {
  if (!Number.isFinite(value) || value < 1 || value > MCP_MAX_TIMER_DELAY_MS) {
    throw new Error(
      `${fieldName} must be a positive finite number no greater than ${String(MCP_MAX_TIMER_DELAY_MS)}`,
    )
  }
  return Math.round(value)
}

function normalizeReconnect(
  input: Partial<SettingsMcpReconnectConfig> | undefined,
  path: string,
): SettingsMcpReconnectConfig {
  const enabled = input?.enabled ?? MCP_DEFAULT_RECONNECT.enabled
  const initialDelayMs = validatePositiveBudget(
    input?.initialDelayMs ?? MCP_DEFAULT_RECONNECT.initialDelayMs,
    `${path}.initialDelayMs`,
  )
  const maxDelayMs = validatePositiveBudget(
    input?.maxDelayMs ?? MCP_DEFAULT_RECONNECT.maxDelayMs,
    `${path}.maxDelayMs`,
  )
  if (initialDelayMs > maxDelayMs) {
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`)
  }
  const maxAttempts = input?.maxAttempts ?? MCP_DEFAULT_RECONNECT.maxAttempts
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > Number.MAX_SAFE_INTEGER) {
    throw new Error(`${path}.maxAttempts must be a positive integer`)
  }
  return { enabled, initialDelayMs, maxDelayMs, maxAttempts }
}

/**
 * Validates all fields of an MCP server draft and returns a clean JSON-ready entry object
 * strictly excluding forbidden cross-transport fields while preserving `args` losslessly
 * (including empty strings, leading/trailing spaces, and embedded LF/CRLF newlines),
 * and explicitly rejecting `'__proto__'` in server names, env keys, and header keys.
 */
export function normalizeAndValidateMcpDraft(
  name: string,
  draft: SettingsMcpServerDraft,
): Record<string, unknown> {
  if (isForbiddenMcpObjectKey(name)) {
    throw new Error(`servers.${name}: "${name}" is a reserved server name and cannot be used`)
  }
  if (!MCP_SERVER_NAME_PATTERN.test(name)) {
    throw new Error(
      `servers.${name}: server name must match ${String(MCP_SERVER_NAME_PATTERN)}`,
    )
  }
  const path = `servers.${name}`
  const transport = draft.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    throw new Error(`${path}: transport must be "stdio" or "streamable-http"`)
  }

  const enabled = draft.enabled ?? true
  const startupTimeoutMs = validatePositiveBudget(
    draft.startupTimeoutMs ?? MCP_DEFAULT_STARTUP_TIMEOUT_MS,
    `${path}.startupTimeoutMs`,
  )
  const toolCallTimeoutMs =
    draft.toolCallTimeoutMs !== undefined
      ? validatePositiveBudget(draft.toolCallTimeoutMs, `${path}.toolCallTimeoutMs`)
      : undefined
  const closeTimeoutMs =
    draft.closeTimeoutMs !== undefined
      ? validatePositiveBudget(draft.closeTimeoutMs, `${path}.closeTimeoutMs`)
      : undefined
  const reconnect = normalizeReconnect(draft.reconnect, `${path}.reconnect`)

  const shared: Record<string, unknown> = {
    enabled,
    startupTimeoutMs,
    ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
    ...(closeTimeoutMs !== undefined ? { closeTimeoutMs } : {}),
    reconnect,
  }

  if (transport === 'stdio') {
    const command = (draft.command ?? '').trim()
    if (!command) {
      throw new Error(`${path}: a stdio server requires "command"`)
    }
    assertMcpTemplateSyntax(command, `${path}.command`)

    // Preserve every argument string losslessly (never drop empty strings or trim spaces/newlines).
    const args = (draft.args ?? []).map(a => String(a))
    for (let i = 0; i < args.length; i += 1) {
      assertMcpTemplateSyntax(args[i]!, `${path}.args[${String(i)}]`)
    }

    const env: Record<string, string> = {}
    if (draft.env) {
      for (const rawKey of Object.keys(draft.env)) {
        const key = rawKey.trim()
        if (!key) continue
        if (isForbiddenMcpObjectKey(key)) {
          throw new Error(`${path}.env: "${key}" is a reserved key and cannot be used`)
        }
        const val = String(draft.env[rawKey] ?? '')
        assertMcpTemplateSyntax(val, `${path}.env.${key}`)
        defineOwn(env, key, val)
      }
    }

    const cwd = (draft.cwd ?? '').trim()
    assertMcpTemplateSyntax(cwd, `${path}.cwd`)

    // Deliberately omit `url` and `headers` so cross-transport leftovers are stripped.
    return {
      transport: 'stdio',
      command,
      args,
      env,
      cwd,
      ...shared,
    }
  }

  const url = (draft.url ?? '').trim()
  if (!url) {
    throw new Error(`${path}: a streamable-http server requires "url"`)
  }
  assertMcpTemplateSyntax(url, `${path}.url`)
  if (!isValidMcpHttpUrl(url)) {
    throw new Error(`${path}.url: must be a valid http:// or https:// URL`)
  }

  const headers: Record<string, string> = {}
  if (draft.headers) {
    for (const rawKey of Object.keys(draft.headers)) {
      const key = rawKey.trim()
      if (!key) continue
      if (isForbiddenMcpObjectKey(key)) {
        throw new Error(`${path}.headers: "${key}" is a reserved key and cannot be used`)
      }
      const val = String(draft.headers[rawKey] ?? '')
      assertMcpTemplateSyntax(val, `${path}.headers.${key}`)
      defineOwn(headers, key, val)
    }
  }

  // Deliberately omit `command`, `args`, `env`, and `cwd` so cross-transport leftovers are stripped.
  return {
    transport: 'streamable-http',
    url,
    headers,
    ...shared,
  }
}

export function hasMcpCleanupFailure(status: SettingsMcpServerStatus): boolean {
  if (status.state === 'failed') {
    if (status.reason === 'cleanup' || status.reason === 'unclosed-generation') return true
  }
  if (status.state === 'closed') {
    return !status.result.closeConfirmed || status.result.cleanupError !== undefined
  }
  return false
}

// ---------------------------------------------------------------------------
// Internal Observable Box & Parsers
// ---------------------------------------------------------------------------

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

function parseStringRecord(raw: unknown): Readonly<Record<string, string>> {
  const out = createNullProtoRecord<string>()
  if (!isRecord(raw)) return out
  for (const key of Object.keys(raw)) {
    const val = raw[key]
    if (typeof val === 'string') {
      defineOwn(out, key, val)
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      defineOwn(out, key, String(val))
    }
  }
  return out
}

function parseServerConfig(raw: unknown): SettingsMcpServerConfig {
  const rec = isRecord(raw) ? raw : {}
  const transport: SettingsMcpTransport =
    rec.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const reconnectRaw = isRecord(rec.reconnect) ? rec.reconnect : {}
  const reconnect: SettingsMcpReconnectConfig = {
    enabled:
      typeof reconnectRaw.enabled === 'boolean'
        ? reconnectRaw.enabled
        : MCP_DEFAULT_RECONNECT.enabled,
    initialDelayMs:
      typeof reconnectRaw.initialDelayMs === 'number' && Number.isFinite(reconnectRaw.initialDelayMs)
        ? reconnectRaw.initialDelayMs
        : MCP_DEFAULT_RECONNECT.initialDelayMs,
    maxDelayMs:
      typeof reconnectRaw.maxDelayMs === 'number' && Number.isFinite(reconnectRaw.maxDelayMs)
        ? reconnectRaw.maxDelayMs
        : MCP_DEFAULT_RECONNECT.maxDelayMs,
    maxAttempts:
      typeof reconnectRaw.maxAttempts === 'number' && Number.isFinite(reconnectRaw.maxAttempts)
        ? reconnectRaw.maxAttempts
        : MCP_DEFAULT_RECONNECT.maxAttempts,
  }
  return {
    transport,
    command: typeof rec.command === 'string' ? rec.command : '',
    args: Array.isArray(rec.args) ? rec.args.map(item => String(item)) : [],
    env: parseStringRecord(rec.env),
    cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
    url: typeof rec.url === 'string' ? rec.url : '',
    headers: parseStringRecord(rec.headers),
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
    startupTimeoutMs:
      typeof rec.startupTimeoutMs === 'number' && Number.isFinite(rec.startupTimeoutMs)
        ? rec.startupTimeoutMs
        : MCP_DEFAULT_STARTUP_TIMEOUT_MS,
    ...(typeof rec.toolCallTimeoutMs === 'number' && Number.isFinite(rec.toolCallTimeoutMs)
      ? { toolCallTimeoutMs: rec.toolCallTimeoutMs }
      : {}),
    ...(typeof rec.closeTimeoutMs === 'number' && Number.isFinite(rec.closeTimeoutMs)
      ? { closeTimeoutMs: rec.closeTimeoutMs }
      : {}),
    reconnect,
  }
}

function readServersMap(container: unknown): Record<string, unknown> {
  const out = createNullProtoRecord<unknown>()
  if (!isRecord(container) || !isRecord(container.servers)) return out
  for (const key of Object.keys(container.servers)) {
    defineOwn(out, key, container.servers[key])
  }
  return out
}

function sanitizeCloseResult(result: SettingsMcpCloseResult): SettingsMcpCloseResult {
  if (result.cleanupError === undefined) return result
  return {
    closeConfirmed: result.closeConfirmed,
    cleanupError: sanitizeMcpDiagnosticText(result.cleanupError),
  }
}

function sanitizeServerStatus(status: SettingsMcpServerStatus): SettingsMcpServerStatus {
  switch (status.state) {
    case 'closed':
      return { state: 'closed', result: sanitizeCloseResult(status.result) }
    case 'waiting-credentials':
      return {
        state: 'waiting-credentials',
        lastError: sanitizeMcpDiagnosticText(status.lastError),
      }
    case 'reconnecting':
      return {
        ...status,
        lastError: sanitizeMcpDiagnosticText(status.lastError),
      }
    case 'failed':
      if (status.reason === 'cleanup') {
        return { state: 'failed', reason: 'cleanup', result: sanitizeCloseResult(status.result) }
      }
      if (status.reason === 'load') {
        return {
          state: 'failed',
          reason: 'load',
          lastError: sanitizeMcpDiagnosticText(status.lastError),
        }
      }
      return status.lastError !== undefined
        ? { ...status, lastError: sanitizeMcpDiagnosticText(status.lastError) }
        : status
    default:
      return status
  }
}

function sanitizeProbeResult(result: SettingsMcpProbeResult): SettingsMcpProbeResult {
  const sanitizedCleanup =
    result.cleanupError !== undefined
      ? sanitizeMcpDiagnosticText(result.cleanupError)
      : undefined
  if (result.ok) {
    const sanitizedServerInfo = result.serverInfo
      ? {
          name: sanitizeMcpDiagnosticText(result.serverInfo.name),
          version: sanitizeMcpDiagnosticText(result.serverInfo.version),
        }
      : undefined
    const sanitizedToolNames = result.toolNames.map(tool => sanitizeMcpDiagnosticText(tool))
    return {
      ...result,
      ...(sanitizedServerInfo ? { serverInfo: sanitizedServerInfo } : {}),
      toolNames: sanitizedToolNames,
      ...(sanitizedCleanup !== undefined ? { cleanupError: sanitizedCleanup } : {}),
    }
  }
  return {
    ...result,
    message: sanitizeMcpDiagnosticText(result.message),
    ...(sanitizedCleanup !== undefined ? { cleanupError: sanitizedCleanup } : {}),
  }
}

function parseProbeResult(
  raw: RemoteResultLike<SettingsMcpProbeResult> | SettingsMcpProbeResult,
): SettingsMcpProbeResult {
  if (isRemoteResult<SettingsMcpProbeResult>(raw)) {
    if (!raw.ok) {
      throw new McpRemoteError(sanitizeMcpDiagnosticText(raw.error.message), raw.error.code)
    }
    return sanitizeProbeResult(raw.value)
  }
  return sanitizeProbeResult(raw)
}

// ---------------------------------------------------------------------------
// Safe Cordis Remote Sub-Service Resolution
// ---------------------------------------------------------------------------

function resolveRemoteParts(
  ctx: LiveMcpContextLike | undefined,
  explicitRemote: McpRemoteLike | undefined,
): {
  readonly readRemote: () => McpRemoteLike | undefined
  readonly readSub: <K extends keyof McpRemoteLike>(key: K) => McpRemoteLike[K]
} {
  const readRemote = (): McpRemoteLike | undefined => {
    if (explicitRemote) return explicitRemote
    try {
      const viaCtx = ctx?.get?.('remote')
      if (viaCtx && typeof viaCtx === 'object') return viaCtx as McpRemoteLike
    } catch {
      // Ignore missing optional Cordis service.
    }
    try {
      if (ctx?.remote) return ctx.remote
    } catch {
      // Cordis 4 throws on uninjected ctx.remote access.
    }
    return undefined
  }

  const readSub = <K extends keyof McpRemoteLike>(key: K): McpRemoteLike[K] => {
    if (explicitRemote) {
      try {
        const val = explicitRemote[key]
        if (typeof val === 'function') {
          return val.bind(explicitRemote) as McpRemoteLike[K]
        }
        return val
      } catch {
        return undefined
      }
    }
    try {
      const dotted = ctx?.get?.(`remote.${String(key)}`)
      if (dotted !== undefined && dotted !== null) return dotted as McpRemoteLike[K]
    } catch {
      // Ignore missing optional dotted Cordis remote sub-service.
    }
    const rawRemote = readRemote()
    if (!rawRemote) return undefined
    try {
      const val = rawRemote[key]
      if (typeof val === 'function') {
        return val.bind(rawRemote) as McpRemoteLike[K]
      }
      return val
    } catch {
      // Cordis 4 throws when reading uninjected sub-service proxies.
      return undefined
    }
  }

  return { readRemote, readSub }
}

// ---------------------------------------------------------------------------
// 1. Live MCP Settings Adapter
// ---------------------------------------------------------------------------

interface CachedProbeEntry {
  readonly result: SettingsMcpProbeResult
  readonly fingerprint: string
  readonly startedSeq: number
}

interface ActiveProbeEntry {
  readonly controller: AbortController
  readonly startFingerprint: string
  readonly startedSeq: number
  cancelReason: McpProbeCancelReason | null
}

const MAX_POST_WRITE_REQUERY_ATTEMPTS = 5

export function createLiveMcpSettingsAdapter(
  options: LiveMcpAdapterOptions,
): SettingsMcpSectionAdapter {
  const { readSub } = resolveRemoteParts(options.ctx, options.remote)
  const probeSafetyTimeoutMs = options.probeTimeoutMs ?? MCP_DEFAULT_PROBE_SAFETY_TIMEOUT_MS

  let disposed = false
  let loadGeneration = 0
  let refreshSuccessSeq = 0
  let nextProbeSeq = 0
  let nextPluginGeneration = 0
  let credentialExternalEventSeq = 0
  let globalCredentialExternalEventVersion = 0
  let watchRunning = false
  let lastSeenStreamGeneration: number | null = null
  let hadCarrierFailure = false
  let hadConnectedStreamBefore = false
  let streamEndedNeedsReconnectSync = false
  let pendingReconnectCutoffSeq: number | null = null
  let activeStreamDispose: (() => void) | null = null
  let eventRefreshTimer: ReturnType<typeof setTimeout> | null = null

  const adapterAbort = new AbortController()
  const cleanups: (() => void)[] = []

  // Canonical state inputs combined into SettingsMcpState
  let available = false
  let loadStatus: SettingsMcpState['status'] = 'idle'
  let writable = false
  let streamConnected = false
  let streamStatus: SettingsMcpStreamStatus = 'idle'
  let streamError: string | null = null
  let loadError: string | null = null
  let credentialError: string | null = null
  let latestNamespace: SettingsNamespaceViewLike | null = null
  let liveOrder: string[] = []

  const liveViews = new Map<string, SettingsMcpManagedServerView>()
  const pluginGenerations = new Map<string, number>()
  const probeResults = new Map<string, CachedProbeEntry>()
  const activeProbes = new Map<string, ActiveProbeEntry>()
  const busyServers = new Set<string>()
  const writingCredentialRefs = new Set<string>()
  const credentialMap = new Map<string, SettingsMcpCredentialStatus>()
  const lastKnownCredentialConfigured = new Map<string, boolean>()
  const credentialRefVersions = new Map<string, number>()
  const credentialExternalEventVersion = new Map<string, number>()
  const extraCredentialRefs = new Set<string>()
  const configFingerprints = new Map<string, string>()

  const getExternalEventVersion = (ref: string): number =>
    Math.max(
      globalCredentialExternalEventVersion,
      credentialExternalEventVersion.get(ref) ?? 0,
    )

  const recordExternalCredentialEvent = (arg?: unknown): void => {
    const seq = ++credentialExternalEventSeq
    if (typeof arg === 'string' && MCP_CREDENTIAL_REF_PATTERN.test(arg)) {
      credentialExternalEventVersion.set(arg, seq)
    } else {
      globalCredentialExternalEventVersion = seq
    }
  }

  const assertNotDisposed = (): void => {
    if (disposed || adapterAbort.signal.aborted) {
      throw createAbortError('MCP settings adapter is disposed')
    }
  }

  const getCurrentConfigFingerprint = (name: string): string => {
    const effectiveServers = readServersMap(latestNamespace?.value)
    if (hasOwn(effectiveServers, name)) {
      return computeMcpConfigFingerprint(parseServerConfig(effectiveServers[name]))
    }
    const live = liveViews.get(name)
    if (live && live.configured) {
      let gen = pluginGenerations.get(name)
      if (gen === undefined) {
        gen = ++nextPluginGeneration
        pluginGenerations.set(name, gen)
      }
      return `plugin:${name}:${String(gen)}`
    }
    return 'none'
  }

  const invalidateServerProbe = (
    name: string,
    reason: Exclude<McpProbeCancelReason, 'timeout'> = 'config-changed',
    maxStartedSeq?: number,
  ): boolean => {
    let changed = false
    const active = activeProbes.get(name)
    if (active && (maxStartedSeq === undefined || active.startedSeq <= maxStartedSeq)) {
      active.cancelReason = reason
      activeProbes.delete(name)
      active.controller.abort(new McpProbeCancelledError(reason))
      changed = true
    }
    const cached = probeResults.get(name)
    if (cached && (maxStartedSeq === undefined || cached.startedSeq <= maxStartedSeq)) {
      probeResults.delete(name)
      changed = true
    }
    return changed
  }

  const invalidateProbesForCredentialRef = (ref: string, maxStartedSeq?: number): boolean => {
    let changed = false
    const effectiveServers = readServersMap(latestNamespace?.value)
    for (const name of Object.keys(effectiveServers)) {
      const cfg = parseServerConfig(effectiveServers[name])
      if (extractMcpCredentialRefsFromDraft(cfg).includes(ref)) {
        if (invalidateServerProbe(name, 'config-changed', maxStartedSeq)) {
          changed = true
        }
      }
    }
    return changed
  }

  const invalidateProbesForAnyCredential = (maxStartedSeq?: number): boolean => {
    let changed = false
    const effectiveServers = readServersMap(latestNamespace?.value)
    for (const name of Object.keys(effectiveServers)) {
      const cfg = parseServerConfig(effectiveServers[name])
      if (extractMcpCredentialRefsFromDraft(cfg).length > 0) {
        if (invalidateServerProbe(name, 'config-changed', maxStartedSeq)) {
          changed = true
        }
      }
    }
    return changed
  }

  /**
   * Conservatively aborts & clears probes for all plugin-registered servers (`source === 'plugin'`),
   * whose credential templates are opaque to settings (P2-05).
   */
  const invalidateProbesForPluginServers = (maxStartedSeq?: number): boolean => {
    let changed = false
    const effectiveServers = readServersMap(latestNamespace?.value)
    for (const [name, view] of liveViews.entries()) {
      if (view.configured && !hasOwn(effectiveServers, name)) {
        if (invalidateServerProbe(name, 'config-changed', maxStartedSeq)) {
          changed = true
        }
      }
    }
    return changed
  }

  const syncConfigFingerprints = (effectiveServers: Record<string, unknown>): void => {
    const nextNames = new Set(Object.keys(effectiveServers))
    for (const prevName of [...configFingerprints.keys()]) {
      if (!nextNames.has(prevName)) {
        // Immediately invalidate probe and clear fingerprint even if liveViews lingers!
        configFingerprints.delete(prevName)
        invalidateServerProbe(prevName, 'config-changed')
      }
    }
    for (const name of nextNames) {
      const nextFp = computeMcpConfigFingerprint(parseServerConfig(effectiveServers[name]))
      const prevFp = configFingerprints.get(name)
      if (prevFp !== undefined && prevFp !== nextFp) {
        invalidateServerProbe(name, 'config-changed')
      }
      configFingerprints.set(name, nextFp)
    }
  }

  const buildRows = (): readonly SettingsMcpServerRow[] => {
    const effectiveServers = readServersMap(latestNamespace?.value)
    const baseServers = readServersMap(latestNamespace?.base)
    const userServers = readServersMap(latestNamespace?.user)

    const orderedNames: string[] = []
    const seen = new Set<string>()
    for (const name of Object.keys(effectiveServers)) {
      if (!seen.has(name)) {
        seen.add(name)
        orderedNames.push(name)
      }
    }
    for (const name of liveOrder) {
      if (!seen.has(name)) {
        seen.add(name)
        orderedNames.push(name)
      }
    }

    const rows: SettingsMcpServerRow[] = []
    for (const name of orderedNames) {
      const inEffective = hasOwn(effectiveServers, name)
      const inBase = hasOwn(baseServers, name)
      const inUser = hasOwn(userServers, name)
      const live = liveViews.get(name)

      const config = inEffective ? parseServerConfig(effectiveServers[name]) : undefined

      let source: SettingsMcpServerSource
      let editable: boolean
      let removable: boolean
      let resettable: boolean
      let configured: boolean

      if (inEffective) {
        configured = true
        editable = true
        if (inBase && inUser) {
          const baseConfig = parseServerConfig(baseServers[name])
          const isCustomized = !deepEqualMcpServerConfig(baseConfig, config)
          if (isCustomized) {
            source = 'override'
            removable = false
            resettable = true
          } else {
            source = 'base'
            removable = false
            resettable = false
          }
        } else if (inBase && !inUser) {
          source = 'base'
          removable = false
          resettable = false
        } else {
          source = 'user'
          removable = true
          resettable = false
        }
      } else if (live && live.configured) {
        source = 'plugin'
        configured = true
        editable = false
        removable = false
        resettable = false
      } else {
        source = 'cleanup-orphaned'
        configured = false
        editable = false
        removable = false
        resettable = false
      }

      const referencedCredentials = config ? extractMcpCredentialRefsFromDraft(config) : []
      const enabled = config ? config.enabled : source === 'plugin'
      const status: SettingsMcpServerStatus =
        live?.status ??
        (config
          ? config.enabled
            ? { state: 'connecting', attempt: 0 }
            : { state: 'disabled' }
          : { state: 'disabled' })

      const currentFp = getCurrentConfigFingerprint(name)
      const cachedProbe = probeResults.get(name)
      const latestProbe =
        cachedProbe && cachedProbe.fingerprint === currentFp ? cachedProbe.result : undefined

      rows.push({
        name,
        source,
        configured,
        editable,
        removable,
        resettable,
        enabled,
        ...(config ? { transport: config.transport, config } : {}),
        status,
        referencedCredentials,
        ...(latestNamespace?.revision !== undefined ? { revision: latestNamespace.revision } : {}),
        ...(latestProbe ? { latestProbe } : {}),
        probing: activeProbes.has(name),
        busy: busyServers.has(name),
      })
    }
    return rows
  }

  const buildSnapshot = (): SettingsMcpState => {
    const credentialsObj = createNullProtoRecord<SettingsMcpCredentialStatus>()
    for (const [ref, entry] of credentialMap.entries()) {
      defineOwn(credentialsObj, ref, entry)
    }
    return {
      available,
      status: loadStatus,
      writable,
      streamConnected,
      streamStatus,
      streamError,
      error: loadError,
      credentialError,
      ...(latestNamespace?.revision !== undefined ? { revision: latestNamespace.revision } : {}),
      refreshSuccessSeq,
      busyCredentialRefs: [...writingCredentialRefs],
      servers: buildRows(),
      credentials: credentialsObj,
    }
  }

  const stateBox = createBox<SettingsMcpState>(buildSnapshot())

  const publishState = (): void => {
    if (disposed) return
    stateBox.set(buildSnapshot())
  }

  const markCredentialsLoading = (
    refs: readonly string[],
    publish = true,
    opts?: { readonly allowWritingRef?: string },
  ): Map<string, number> => {
    const bumped = new Map<string, number>()
    let changed = false
    for (const ref of refs) {
      if (!MCP_CREDENTIAL_REF_PATTERN.test(ref)) continue
      // Do not externally bump a ref currently owned by an active write+requery lock (P1-02).
      if (writingCredentialRefs.has(ref) && opts?.allowWritingRef !== ref) {
        const existing = credentialMap.get(ref)
        if (!existing || existing.status !== 'loading' || existing.configured || existing.writable) {
          credentialMap.set(ref, {
            ref,
            status: 'loading',
            configured: false,
            writable: false,
          })
          changed = true
        }
        continue
      }
      // Bump per-ref version so any older in-flight `describe()` cannot overwrite `'loading'` (P1-01).
      const nextVer = (credentialRefVersions.get(ref) ?? 0) + 1
      credentialRefVersions.set(ref, nextVer)
      bumped.set(ref, nextVer)
      const existing = credentialMap.get(ref)
      if (!existing || existing.status !== 'loading' || existing.configured || existing.writable) {
        credentialMap.set(ref, {
          ref,
          status: 'loading',
          configured: false,
          writable: false,
        })
        changed = true
      }
    }
    if (publish && changed) publishState()
    return bumped
  }

  const didPluginLifecycleReset = (
    prevView: SettingsMcpManagedServerView,
    nextView: SettingsMcpManagedServerView,
  ): boolean => {
    const prevState = prevView.status.state
    const nextState = nextView.status.state
    // Entering a fresh connecting cycle after an established/terminal state (coalesced replacement).
    if (
      nextState === 'connecting' &&
      (prevState === 'connected' ||
        prevState === 'failed' ||
        prevState === 'closed' ||
        prevState === 'disabled')
    ) {
      return true
    }
    // Transitioning from connected to a stopped/disabled/failed terminal state.
    if (
      prevState === 'connected' &&
      (nextState === 'closed' || nextState === 'disabled' || nextState === 'failed')
    ) {
      return true
    }
    // Coalesced replacement that already re-established a new connection timestamp.
    if (
      prevView.status.state === 'connected' &&
      nextView.status.state === 'connected' &&
      prevView.status.connectedAt !== nextView.status.connectedAt
    ) {
      return true
    }
    // Optional transport metadata changed on the live plugin view.
    const prevTransport = (prevView as { readonly transport?: unknown }).transport
    const nextTransport = (nextView as { readonly transport?: unknown }).transport
    if (
      prevTransport !== undefined &&
      nextTransport !== undefined &&
      prevTransport !== nextTransport
    ) {
      return true
    }
    return false
  }

  const applyLiveViews = (
    views: readonly SettingsMcpManagedServerView[],
    opts?: { readonly isReconnect?: boolean; readonly maxStartedSeq?: number },
  ): void => {
    const prevLiveViews = new Map(liveViews)
    liveViews.clear()
    liveOrder = []
    for (const view of views) {
      if (!view || typeof view.name !== 'string') continue
      liveViews.set(view.name, {
        ...view,
        status: sanitizeServerStatus(view.status),
      })
      liveOrder.push(view.name)
    }

    const effectiveServers = readServersMap(latestNamespace?.value)
    // Collect union across prevLiveViews, current liveViews, activeProbes, probeResults, and pluginGenerations.
    const candidateKeys = new Set<string>([
      ...prevLiveViews.keys(),
      ...liveViews.keys(),
      ...activeProbes.keys(),
      ...probeResults.keys(),
      ...pluginGenerations.keys(),
    ])
    for (const key of candidateKeys) {
      if (hasOwn(effectiveServers, key)) {
        pluginGenerations.delete(key)
        continue
      }
      const prevView = prevLiveViews.get(key)
      const nextView = liveViews.get(key)
      const wasPlugin = Boolean(prevView?.configured)
      const isPluginNow = Boolean(nextView?.configured)
      if (!isPluginNow) {
        // Vanished plugin or unconfigured orphan: immediately abort active probe & clear cache & generation!
        pluginGenerations.delete(key)
        invalidateServerProbe(key, 'config-changed')
      } else if (
        !wasPlugin ||
        opts?.isReconnect ||
        (prevView && nextView && didPluginLifecycleReset(prevView, nextView))
      ) {
        // Newly registered, re-registered, reconnected, or coalesced lifecycle replacement -> rotate generation.
        pluginGenerations.set(key, ++nextPluginGeneration)
        invalidateServerProbe(
          key,
          'config-changed',
          opts?.isReconnect ? opts.maxStartedSeq : undefined,
        )
      }
    }
  }

  const ensureWatchStarted = (): void => {
    if (disposed || watchRunning) return
    const mcpManager = readSub('mcpManager')
    if (!mcpManager || typeof mcpManager.watch !== 'function') return

    const streamFactory = readSub('$stream')
    watchRunning = true
    if (hadConnectedStreamBefore) {
      streamEndedNeedsReconnectSync = true
    }
    streamStatus = 'connecting'
    streamConnected = false
    streamError = null
    publishState()

    if (typeof streamFactory === 'function') {
      const stream = streamFactory<readonly SettingsMcpManagedServerView[]>({
        name: 'mcp-manager',
        open: signal =>
          mcpManager.watch(signal) as AsyncIterable<readonly SettingsMcpManagedServerView[]>,
        ended: () => new Error('mcp-manager watch stream ended'),
        carrierFailed: err => {
          if (disposed) return
          hadCarrierFailure = true
          streamConnected = false
          streamStatus = 'reconnecting'
          streamError = sanitizeMcpDiagnosticText(
            err instanceof Error ? err.message : String(err ?? 'stream carrier failed'),
          )
          publishState()
        },
      })
      activeStreamDispose = () => {
        try {
          void Promise.resolve(stream.dispose()).catch(() => {})
        } catch {
          // Ignore disposal errors.
        }
      }
      void (async () => {
        try {
          for await (const frame of stream) {
            if (disposed) return
            const isReconnect =
              (lastSeenStreamGeneration !== null &&
                frame.generation !== lastSeenStreamGeneration) ||
              hadCarrierFailure ||
              streamEndedNeedsReconnectSync
            // Update generation & recovery flags IMMEDIATELY so same-generation status frames never re-trigger reconnect!
            lastSeenStreamGeneration = frame.generation
            hadCarrierFailure = false
            streamEndedNeedsReconnectSync = false
            hadConnectedStreamBefore = true

            const reconnectCutoff = isReconnect ? nextProbeSeq : undefined
            applyLiveViews(frame.value, {
              isReconnect,
              maxStartedSeq: reconnectCutoff,
            })
            if (isReconnect && reconnectCutoff !== undefined) {
              pendingReconnectCutoffSeq = reconnectCutoff
              invalidateProbesForAnyCredential(reconnectCutoff)
              invalidateProbesForPluginServers(reconnectCutoff)
            }
            available = true
            streamConnected = true
            streamStatus = 'connected'
            streamError = null
            frame.accept()
            publishState()
            if (isReconnect && !disposed) {
              void refresh()
            }
          }
          if (!disposed) {
            streamConnected = false
            streamStatus = 'ended'
            streamError = null
            publishState()
          }
        } catch (err) {
          if (!disposed && !isAbortError(err)) {
            streamConnected = false
            streamStatus = 'ended'
            streamError = sanitizeMcpDiagnosticText(
              err instanceof Error ? err.message : String(err),
            )
            publishState()
          }
        } finally {
          watchRunning = false
          activeStreamDispose = null
        }
      })()
      return
    }

    const watchAbort = new AbortController()
    activeStreamDispose = () => {
      if (!watchAbort.signal.aborted) {
        watchAbort.abort(createAbortError('mcp watch disposed'))
      }
    }
    void (async () => {
      try {
        const iterable = await Promise.resolve(mcpManager.watch(watchAbort.signal))
        for await (const views of iterable) {
          if (disposed || watchAbort.signal.aborted) return
          const isReconnect =
            (hadConnectedStreamBefore && !streamConnected) || streamEndedNeedsReconnectSync
          streamEndedNeedsReconnectSync = false
          hadConnectedStreamBefore = true
          const reconnectCutoff = isReconnect ? nextProbeSeq : undefined
          applyLiveViews(views, {
            isReconnect,
            maxStartedSeq: reconnectCutoff,
          })
          if (isReconnect && reconnectCutoff !== undefined) {
            invalidateProbesForAnyCredential(reconnectCutoff)
            invalidateProbesForPluginServers(reconnectCutoff)
          }
          available = true
          streamConnected = true
          streamStatus = 'connected'
          streamError = null
          publishState()
        }
        if (!disposed && !watchAbort.signal.aborted) {
          streamConnected = false
          streamStatus = 'ended'
          streamError = null
          publishState()
        }
      } catch (err) {
        if (!disposed && !watchAbort.signal.aborted && !isAbortError(err)) {
          streamConnected = false
          streamStatus = 'ended'
          streamError = sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err))
          publishState()
        }
      } finally {
        watchRunning = false
        activeStreamDispose = null
      }
    })()
  }

  /**
   * Fetches credential statuses using per-ref request versioning.
   * Immediately clears cached capability flags (`status: 'loading', configured: false, writable: false`)
   * for EVERY queried ref so a stale cached `ready` entry can never bypass overwrite confirmation
   * while a re-query is in flight.
   */
  const fetchCredentialStatuses = async (
    refs: readonly string[],
    opts?: { readonly owningWriteRef?: string; readonly skipFinalPublish?: boolean },
  ): Promise<void> => {
    if (disposed) return
    const owningWriteRef = opts?.owningWriteRef
    const uniqueRefs = [
      ...new Set(
        refs.filter(
          ref =>
            MCP_CREDENTIAL_REF_PATTERN.test(ref) &&
            (!writingCredentialRefs.has(ref) || owningWriteRef === ref),
        ),
      ),
    ]
    if (uniqueRefs.length === 0) return

    const batchVersions = new Map<string, number>()
    const batchExternalEventVersions = new Map<string, number>()
    for (const ref of uniqueRefs) {
      const nextVer = (credentialRefVersions.get(ref) ?? 0) + 1
      credentialRefVersions.set(ref, nextVer)
      batchVersions.set(ref, nextVer)
      batchExternalEventVersions.set(ref, getExternalEventVersion(ref))
      // Always reset to loading & non-writable while re-fetching (P1-01).
      credentialMap.set(ref, {
        ref,
        status: 'loading',
        configured: false,
        writable: false,
      })
    }
    publishState()

    const credentialsRemote = readSub('credentials')
    if (!credentialsRemote || typeof credentialsRemote.describe !== 'function') {
      const errMsg = 'Credentials remote is unavailable'
      for (const ref of uniqueRefs) {
        if (credentialRefVersions.get(ref) !== batchVersions.get(ref)) continue
        if (writingCredentialRefs.has(ref) && owningWriteRef !== ref) continue
        if (getExternalEventVersion(ref) !== batchExternalEventVersions.get(ref)) continue
        credentialMap.set(ref, {
          ref,
          status: 'error',
          configured: false,
          writable: false,
          error: errMsg,
        })
      }
      credentialError = errMsg
      if (!opts?.skipFinalPublish) publishState()
      return
    }

    let encounteredError: string | null = null
    for (let i = 0; i < uniqueRefs.length; i += CREDENTIAL_DESCRIBE_BATCH_SIZE) {
      const batch = uniqueRefs.slice(i, i + CREDENTIAL_DESCRIBE_BATCH_SIZE)
      let res: RemoteResultLike<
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
      try {
        res = await credentialsRemote.describe(batch)
      } catch (err) {
        if (disposed) return
        const msg = sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err))
        encounteredError = msg
        for (const ref of batch) {
          if (credentialRefVersions.get(ref) !== batchVersions.get(ref)) continue
          if (writingCredentialRefs.has(ref) && owningWriteRef !== ref) continue
          if (getExternalEventVersion(ref) !== batchExternalEventVersions.get(ref)) continue
          credentialMap.set(ref, {
            ref,
            status: 'error',
            configured: false,
            writable: false,
            error: msg,
          })
        }
        continue
      }
      if (disposed) return

      if (res.ok) {
        const valueRecord = isRecord(res.value) ? res.value : {}
        for (const ref of batch) {
          if (credentialRefVersions.get(ref) !== batchVersions.get(ref)) continue
          // Never allow an external describe to unlock a ref currently owned by an active write (P1-02).
          if (writingCredentialRefs.has(ref) && owningWriteRef !== ref) continue
          // Discard result if an external credential event arrived while describe() was in flight (Round 4 P1).
          if (getExternalEventVersion(ref) !== batchExternalEventVersions.get(ref)) continue
          const rawInfo = hasOwn(valueRecord, ref) ? valueRecord[ref] : undefined
          const info = isRecord(rawInfo) ? rawInfo : undefined
          const nextConfigured = Boolean(info?.configured)
          const prevConfigured = lastKnownCredentialConfigured.get(ref)
          lastKnownCredentialConfigured.set(ref, nextConfigured)
          credentialMap.set(ref, {
            ref,
            status: 'ready',
            configured: nextConfigured,
            ...(typeof info?.source === 'string' && info.source ? { source: info.source } : {}),
            writable: info ? Boolean(info.writable) : true,
            ...(typeof info?.masked === 'string' && info.masked ? { masked: info.masked } : {}),
          })
          // If a tracked credential's configured state changed externally, invalidate probes (P2-05).
          if (prevConfigured !== undefined && prevConfigured !== nextConfigured) {
            invalidateProbesForCredentialRef(ref)
            invalidateProbesForPluginServers()
          }
        }
      } else {
        const msg = sanitizeMcpDiagnosticText(res.error.message)
        encounteredError = msg
        for (const ref of batch) {
          if (credentialRefVersions.get(ref) !== batchVersions.get(ref)) continue
          if (writingCredentialRefs.has(ref) && owningWriteRef !== ref) continue
          if (getExternalEventVersion(ref) !== batchExternalEventVersions.get(ref)) continue
          credentialMap.set(ref, {
            ref,
            status: 'error',
            configured: false,
            writable: false,
            error: msg,
          })
        }
      }
    }

    if (disposed) return
    if (encounteredError !== null) {
      credentialError = encounteredError
    } else {
      const anyStillError = [...credentialMap.values()].some(c => c.status === 'error')
      if (!anyStillError) {
        credentialError = null
      }
    }
    if (!opts?.skipFinalPublish) publishState()
  }

  const refresh = async (): Promise<void> => {
    if (disposed) return
    const generation = ++loadGeneration
    loadStatus = 'loading'
    loadError = null
    // Immediately invalidate cached credential readiness & bump ref versions while refreshing (P1-01).
    const invalidatedVersions =
      credentialMap.size > 0
        ? markCredentialsLoading([...credentialMap.keys()], false)
        : new Map<string, number>()
    publishState()

    ensureWatchStarted()

    const settingsRemote = readSub('settings')
    const mcpManager = readSub('mcpManager')
    const hasMcpRemote = Boolean(mcpManager && typeof mcpManager.watch === 'function')

    if (!settingsRemote || typeof settingsRemote.describe !== 'function') {
      available = hasMcpRemote
      writable = false
      latestNamespace = null
      if (pendingReconnectCutoffSeq !== null) {
        const cutoff = pendingReconnectCutoffSeq
        pendingReconnectCutoffSeq = null
        invalidateProbesForAnyCredential(cutoff)
        invalidateProbesForPluginServers(cutoff)
      }
      loadStatus = 'ready'
      refreshSuccessSeq += 1
      publishState()
      if (credentialMap.size > 0) {
        await fetchCredentialStatuses([...credentialMap.keys()])
      }
      return
    }

    try {
      const settingsRes = await settingsRemote.describe()
      if (disposed || generation !== loadGeneration) return
      if (!settingsRes.ok) {
        throw new McpRemoteError(
          sanitizeMcpDiagnosticText(settingsRes.error.message),
          settingsRes.error.code,
        )
      }

      const ns =
        settingsRes.value.namespaces.find(item => item.ns === MCP_MANAGER_SETTINGS_NS) ?? null
      latestNamespace = ns
      available = ns !== null || hasMcpRemote
      writable = ns !== null && Boolean(settingsRes.value.writable)

      const effectiveServers = readServersMap(ns?.value)
      syncConfigFingerprints(effectiveServers)

      if (pendingReconnectCutoffSeq !== null) {
        const cutoff = pendingReconnectCutoffSeq
        pendingReconnectCutoffSeq = null
        invalidateProbesForAnyCredential(cutoff)
        invalidateProbesForPluginServers(cutoff)
      }

      const refsToDescribe = new Set<string>([...extraCredentialRefs, ...credentialMap.keys()])
      for (const name of Object.keys(effectiveServers)) {
        const parsed = parseServerConfig(effectiveServers[name])
        for (const ref of extractMcpCredentialRefsFromDraft(parsed)) {
          refsToDescribe.add(ref)
        }
      }

      loadStatus = 'ready'
      loadError = null
      refreshSuccessSeq += 1
      publishState()

      if (refsToDescribe.size > 0) {
        await fetchCredentialStatuses([...refsToDescribe])
      }
    } catch (err) {
      if (disposed || generation !== loadGeneration) return
      loadStatus = 'error'
      loadError = sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err))
      // Mark only credentials still owned by this failed refresh as error (avoid clobbering newer requests).
      for (const [ref, ver] of invalidatedVersions.entries()) {
        if (writingCredentialRefs.has(ref)) continue
        const entry = credentialMap.get(ref)
        if (entry?.status === 'loading' && credentialRefVersions.get(ref) === ver) {
          credentialMap.set(ref, {
            ref,
            status: 'error',
            configured: false,
            writable: false,
            error: loadError,
          })
        }
      }
      publishState()
    }
  }

  const scheduleEventRefresh = (): void => {
    if (disposed || loadStatus === 'idle') return
    if (eventRefreshTimer !== null) return
    eventRefreshTimer = setTimeout(() => {
      eventRefreshTimer = null
      if (!disposed) {
        void refresh()
      }
    }, 30)
  }

  const handleCredentialEventInvalidation = (arg?: unknown): void => {
    if (disposed) return
    // Always record external event version EVEN WHILE `writingCredentialRefs.has(ref)` (Round 4 P1).
    recordExternalCredentialEvent(arg)
    let probeInvalidated = false
    if (typeof arg === 'string' && MCP_CREDENTIAL_REF_PATTERN.test(arg)) {
      if (credentialMap.has(arg)) {
        markCredentialsLoading([arg])
      }
      if (invalidateProbesForCredentialRef(arg)) probeInvalidated = true
    } else {
      if (credentialMap.size > 0) {
        markCredentialsLoading([...credentialMap.keys()])
      }
      if (invalidateProbesForAnyCredential()) probeInvalidated = true
    }
    // Conservatively invalidate plugin-registered servers on any credential event (P2-05).
    if (invalidateProbesForPluginServers()) probeInvalidated = true
    if (probeInvalidated) publishState()
    scheduleEventRefresh()
  }

  const remoteOn = readSub('$on')
  if (typeof remoteOn === 'function') {
    cleanups.push(
      remoteOn('settings/document-updated', (ns?: unknown) => {
        if (typeof ns === 'string' && ns !== MCP_MANAGER_SETTINGS_NS) return
        scheduleEventRefresh()
      }),
    )
    cleanups.push(
      remoteOn('credentials/reference-updated', (ref?: unknown) => {
        handleCredentialEventInvalidation(ref)
      }),
    )
    cleanups.push(
      remoteOn('credentials/record-updated', (ref?: unknown) => {
        handleCredentialEventInvalidation(ref)
      }),
    )
  }

  const withBusyServer = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    busyServers.add(name)
    publishState()
    try {
      return await fn()
    } finally {
      busyServers.delete(name)
      publishState()
    }
  }

  const handleConflictError = async (
    error: { readonly code?: string; readonly message: string },
  ): Promise<never> => {
    const safeMsg = sanitizeMcpDiagnosticText(error.message)
    if (error.code === 'settings/conflict' && !disposed) {
      const revBefore = latestNamespace?.revision
      await refresh()
      const refreshedOk = !disposed && loadStatus === 'ready' && loadError === null
      throw new McpRemoteError(safeMsg, error.code, {
        refreshSucceeded: refreshedOk,
        refreshedRevision: refreshedOk ? latestNamespace?.revision : revBefore,
      })
    }
    throw new McpRemoteError(safeMsg, error.code)
  }

  const saveServer = async (
    name: string,
    draft: SettingsMcpServerDraft,
    opts?: { readonly isNew?: boolean; readonly expectedRevision?: number },
  ): Promise<void> => {
    assertNotDisposed()
    const cleanEntry = normalizeAndValidateMcpDraft(name, draft)
    const settingsRemote = readSub('settings')
    if (!settingsRemote || typeof settingsRemote.mutate !== 'function') {
      throw new Error('Settings remote is unavailable')
    }

    await withBusyServer(name, async () => {
      let revision = opts?.expectedRevision ?? latestNamespace?.revision

      if (opts?.isNew) {
        const freshRes = await settingsRemote.describe()
        assertNotDisposed()
        if (!freshRes.ok) {
          throw new McpRemoteError(
            sanitizeMcpDiagnosticText(freshRes.error.message),
            freshRes.error.code,
          )
        }
        const freshNs =
          freshRes.value.namespaces.find(item => item.ns === MCP_MANAGER_SETTINGS_NS) ?? null
        if (!freshNs) {
          throw new Error(`Settings namespace "${MCP_MANAGER_SETTINGS_NS}" is unavailable`)
        }
        const freshEffective = readServersMap(freshNs.value)
        const freshBase = readServersMap(freshNs.base)
        const freshUser = readServersMap(freshNs.user)
        if (
          hasOwn(freshEffective, name) ||
          hasOwn(freshBase, name) ||
          hasOwn(freshUser, name) ||
          liveViews.has(name)
        ) {
          throw new Error(`Server "${name}" already exists`)
        }
        revision = opts.expectedRevision ?? freshNs.revision
      } else {
        const existingRow = stateBox.get().servers.find(row => row.name === name)
        if (existingRow && !existingRow.editable) {
          throw new Error(`Server "${name}" is read-only and cannot be edited`)
        }
      }

      assertNotDisposed()
      const mutateRes = await settingsRemote.mutate(
        MCP_MANAGER_SETTINGS_NS,
        [{ op: 'set', path: ['servers', name], value: cleanEntry }],
        revision,
      )
      if (!mutateRes.ok) {
        await handleConflictError(mutateRes.error)
      }
      if (disposed || adapterAbort.signal.aborted) return
      invalidateServerProbe(name, 'config-changed')
      await refresh()
    })
  }

  const toggleServer = async (name: string, enabled: boolean): Promise<void> => {
    assertNotDisposed()
    const settingsRemote = readSub('settings')
    if (!settingsRemote || typeof settingsRemote.mutate !== 'function') {
      throw new Error('Settings remote is unavailable')
    }
    const existingRow = stateBox.get().servers.find(row => row.name === name)
    if (existingRow && !existingRow.editable) {
      throw new Error(`Server "${name}" cannot be toggled from settings`)
    }

    await withBusyServer(name, async () => {
      assertNotDisposed()
      const revision = existingRow?.revision ?? latestNamespace?.revision
      const res = await settingsRemote.mutate(
        MCP_MANAGER_SETTINGS_NS,
        [{ op: 'set', path: ['servers', name, 'enabled'], value: enabled }],
        revision,
      )
      if (!res.ok) {
        await handleConflictError(res.error)
      }
      if (disposed || adapterAbort.signal.aborted) return
      invalidateServerProbe(name, 'config-changed')
      await refresh()
    })
  }

  const removeOrResetServer = async (
    name: string,
    expectedRevision?: number,
  ): Promise<void> => {
    assertNotDisposed()
    const settingsRemote = readSub('settings')
    if (!settingsRemote || typeof settingsRemote.mutate !== 'function') {
      throw new Error('Settings remote is unavailable')
    }
    const existingRow = stateBox.get().servers.find(row => row.name === name)
    if (existingRow && !existingRow.removable && !existingRow.resettable) {
      throw new Error(`Server "${name}" cannot be removed or reset`)
    }

    await withBusyServer(name, async () => {
      assertNotDisposed()
      // Forward explicit `expectedRevision` verbatim so a stale confirmation gets a clean conflict (P1-03).
      const revision =
        expectedRevision !== undefined
          ? expectedRevision
          : (existingRow?.revision ?? latestNamespace?.revision)
      const res = await settingsRemote.mutate(
        MCP_MANAGER_SETTINGS_NS,
        [{ op: 'unset', path: ['servers', name] }],
        revision,
      )
      if (!res.ok) {
        await handleConflictError(res.error)
      }
      if (disposed || adapterAbort.signal.aborted) return
      invalidateServerProbe(name, 'config-changed')
      configFingerprints.delete(name)
      await refresh()
    })
  }

  const restartServer = async (name: string): Promise<void> => {
    assertNotDisposed()
    const mcpManager = readSub('mcpManager')
    if (!mcpManager || typeof mcpManager.restart !== 'function') {
      throw new Error('MCP manager remote is unavailable')
    }
    await withBusyServer(name, async () => {
      assertNotDisposed()
      const res = await mcpManager.restart(name)
      if (isRemoteResult<void>(res) && !res.ok) {
        throw new McpRemoteError(sanitizeMcpDiagnosticText(res.error.message), res.error.code)
      }
    })
  }

  const probeServer = async (
    name: string,
    externalSignal?: AbortSignal,
  ): Promise<SettingsMcpProbeResult> => {
    assertNotDisposed()
    const mcpManager = readSub('mcpManager')
    if (!mcpManager || typeof mcpManager.probe !== 'function') {
      throw new Error('MCP manager remote is unavailable')
    }

    // Cancel any previous probe for the same server with explicit 'superseded' reason (P2-06).
    const previous = activeProbes.get(name)
    if (previous) {
      previous.cancelReason = 'superseded'
      activeProbes.delete(name)
      previous.controller.abort(new McpProbeCancelledError('superseded'))
    }

    const startFingerprint = getCurrentConfigFingerprint(name)
    const startedSeq = ++nextProbeSeq
    const controller = new AbortController()
    const entry: ActiveProbeEntry = {
      controller,
      startFingerprint,
      startedSeq,
      cancelReason: null,
    }
    activeProbes.set(name, entry)
    publishState()

    const onExternalAbort = (): void => {
      if (entry.cancelReason === null) entry.cancelReason = 'external'
      controller.abort(externalSignal?.reason ?? new McpProbeCancelledError('external'))
    }
    const onAdapterAbort = (): void => {
      if (entry.cancelReason === null) entry.cancelReason = 'disposed'
      controller.abort(new McpProbeCancelledError('disposed'))
    }
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort()
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    adapterAbort.signal.addEventListener('abort', onAdapterAbort, { once: true })

    const timer =
      probeSafetyTimeoutMs > 0
        ? setTimeout(() => {
            if (entry.cancelReason === null) entry.cancelReason = 'timeout'
            controller.abort(
              createAbortError(`Probe timed out after ${String(probeSafetyTimeoutMs)} ms`),
            )
          }, probeSafetyTimeoutMs)
        : null

    const isSilentlyInvalidated = (): Exclude<McpProbeCancelReason, 'timeout'> | null => {
      if (disposed || entry.cancelReason === 'disposed') return 'disposed'
      if (entry.cancelReason === 'superseded') return 'superseded'
      if (entry.cancelReason === 'config-changed') return 'config-changed'
      if (activeProbes.get(name) !== entry) return 'superseded'
      if (getCurrentConfigFingerprint(name) !== startFingerprint) return 'config-changed'
      return null
    }

    try {
      const raw = await mcpManager.probe(name, controller.signal)

      // Check cancellation & fingerprint BEFORE parsing raw gateway response (P2-06).
      const silentReason = isSilentlyInvalidated()
      if (silentReason !== null) {
        throw new McpProbeCancelledError(silentReason)
      }
      if (entry.cancelReason === 'timeout') {
        throw createAbortError(`Probe timed out after ${String(probeSafetyTimeoutMs)} ms`)
      }
      if (entry.cancelReason === 'external') {
        throw new McpProbeCancelledError('external')
      }

      const result = parseProbeResult(raw)
      if (
        !disposed &&
        !controller.signal.aborted &&
        activeProbes.get(name) === entry &&
        getCurrentConfigFingerprint(name) === startFingerprint
      ) {
        probeResults.set(name, { result, fingerprint: startFingerprint, startedSeq })
      }
      return result
    } catch (err) {
      const silentReason = isSilentlyInvalidated()
      if (silentReason !== null) {
        throw new McpProbeCancelledError(silentReason)
      }
      throw err
    } finally {
      if (timer !== null) clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
      adapterAbort.signal.removeEventListener('abort', onAdapterAbort)
      if (activeProbes.get(name) === entry) {
        activeProbes.delete(name)
      }
      publishState()
    }
  }

  const clearProbeResult = (name: string): void => {
    if (probeResults.delete(name)) {
      publishState()
    }
  }

  const describeCredentials = async (refs: readonly string[]): Promise<void> => {
    if (disposed) return
    const valid = refs.filter(ref => MCP_CREDENTIAL_REF_PATTERN.test(ref))
    if (valid.length === 0) return
    for (const ref of valid) extraCredentialRefs.add(ref)
    await fetchCredentialStatuses(valid)
  }

  /**
   * Re-queries a credential while holding `writingCredentialRefs.has(ref)`, looping if an external
   * `credentials/*` event arrives mid-flight so the write lock NEVER releases on stale status
   * (Round 4 P1). Fails closed to `'error'` if events keep churning beyond the bounded retry cap.
   */
  const requeryCredentialAfterWrite = async (ref: string): Promise<void> => {
    for (let attempt = 0; attempt < MAX_POST_WRITE_REQUERY_ATTEMPTS; attempt += 1) {
      if (disposed) return
      const eventVerBefore = getExternalEventVersion(ref)
      await fetchCredentialStatuses([ref], {
        owningWriteRef: ref,
        skipFinalPublish: true,
      })
      if (disposed) return
      if (getExternalEventVersion(ref) === eventVerBefore) {
        return
      }
      // External event invalidated this describe mid-flight; keep ref locked & loading and re-query.
      credentialMap.set(ref, {
        ref,
        status: 'loading',
        configured: false,
        writable: false,
      })
    }
    if (!disposed) {
      const msg = 'Credential status changed repeatedly while refreshing'
      credentialMap.set(ref, {
        ref,
        status: 'error',
        configured: false,
        writable: false,
        error: msg,
      })
      credentialError = msg
    }
  }

  const setCredential = async (ref: string, value: string): Promise<void> => {
    assertNotDisposed()
    if (!MCP_CREDENTIAL_REF_PATTERN.test(ref)) {
      throw new Error(`Invalid credential reference "${ref}"`)
    }
    if (!value) {
      throw new Error('Credential value cannot be empty')
    }
    const credentialsRemote = readSub('credentials')
    if (!credentialsRemote || typeof credentialsRemote.set !== 'function') {
      throw new Error('Credentials remote is unavailable')
    }
    // Shared per-ref write lock spanning write + follow-up status re-query (P1-02).
    if (writingCredentialRefs.has(ref)) {
      throw new Error(`Credential "${ref}" update is already in progress`)
    }
    writingCredentialRefs.add(ref)
    extraCredentialRefs.add(ref)
    markCredentialsLoading([ref], false, { allowWritingRef: ref })
    publishState()

    try {
      let res: RemoteResultLike<unknown>
      try {
        res = await credentialsRemote.set(ref, value)
      } catch (err) {
        if (!disposed) {
          await requeryCredentialAfterWrite(ref).catch(() => {})
        }
        throw err
      }
      if (!res.ok) {
        if (!disposed) {
          await requeryCredentialAfterWrite(ref).catch(() => {})
        }
        throw new McpRemoteError(sanitizeMcpDiagnosticText(res.error.message), res.error.code)
      }
      if (disposed || adapterAbort.signal.aborted) return
      // Invalidate probes on all servers referencing this credential AND plugin servers (P2-05).
      invalidateProbesForCredentialRef(ref)
      invalidateProbesForPluginServers()
      await requeryCredentialAfterWrite(ref)
    } finally {
      writingCredentialRefs.delete(ref)
      publishState()
    }
  }

  const unsetCredential = async (ref: string): Promise<void> => {
    assertNotDisposed()
    const credentialsRemote = readSub('credentials')
    if (!credentialsRemote || typeof credentialsRemote.unset !== 'function') {
      throw new Error('Credentials remote is unavailable')
    }
    // Shared per-ref write lock spanning write + follow-up status re-query (P1-02).
    if (writingCredentialRefs.has(ref)) {
      throw new Error(`Credential "${ref}" update is already in progress`)
    }
    writingCredentialRefs.add(ref)
    markCredentialsLoading([ref], false, { allowWritingRef: ref })
    publishState()

    try {
      let res: RemoteResultLike<unknown>
      try {
        res = await credentialsRemote.unset(ref)
      } catch (err) {
        if (!disposed) {
          await requeryCredentialAfterWrite(ref).catch(() => {})
        }
        throw err
      }
      if (!res.ok) {
        if (!disposed) {
          await requeryCredentialAfterWrite(ref).catch(() => {})
        }
        throw new McpRemoteError(sanitizeMcpDiagnosticText(res.error.message), res.error.code)
      }
      if (disposed || adapterAbort.signal.aborted) return
      // Invalidate probes on all servers referencing this credential AND plugin servers (P2-05).
      invalidateProbesForCredentialRef(ref)
      invalidateProbesForPluginServers()
      await requeryCredentialAfterWrite(ref)
    } finally {
      writingCredentialRefs.delete(ref)
      publishState()
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (eventRefreshTimer !== null) {
      clearTimeout(eventRefreshTimer)
      eventRefreshTimer = null
    }
    for (const entry of activeProbes.values()) {
      entry.cancelReason = 'disposed'
      entry.controller.abort(new McpProbeCancelledError('disposed'))
    }
    activeProbes.clear()
    adapterAbort.abort(createAbortError('MCP settings adapter disposed'))
    activeStreamDispose?.()
    activeStreamDispose = null
    watchRunning = false
    for (const cleanup of cleanups) {
      try {
        cleanup()
      } catch {
        // Ignore teardown errors.
      }
    }
    cleanups.length = 0
    stateBox.clear()
  }

  return {
    state: stateBox.observable,
    refresh,
    saveServer,
    toggleServer,
    removeOrResetServer,
    restartServer,
    probeServer,
    clearProbeResult,
    describeCredentials,
    setCredential,
    unsetCredential,
    dispose,
  }
}

// ---------------------------------------------------------------------------
// 2. Mock MCP Settings Adapter (Storybook / Preview / Testing Parity)
// ---------------------------------------------------------------------------

export function createMockMcpSettingsAdapter(
  scenario: MockSettingsScenario = 'default',
): SettingsMcpSectionAdapter {
  let revision = 1
  let refreshSuccessSeq = scenario === 'default' ? 1 : 0
  const writingCredentialRefs = new Set<string>()
  const credentials = new Map<string, SettingsMcpCredentialStatus>([
    [
      'GITHUB_TOKEN',
      {
        ref: 'GITHUB_TOKEN',
        status: 'ready',
        configured: false,
        writable: true,
      },
    ],
  ])

  const buildCredRecord = (): Readonly<Record<string, SettingsMcpCredentialStatus>> => {
    const out = createNullProtoRecord<SettingsMcpCredentialStatus>()
    for (const [ref, status] of credentials.entries()) {
      defineOwn(out, ref, status)
    }
    return out
  }

  const initialServers: SettingsMcpServerRow[] =
    scenario === 'loading' || scenario === 'error'
      ? []
      : [
          {
            name: 'filesystem',
            source: 'user',
            configured: true,
            editable: true,
            removable: true,
            resettable: false,
            enabled: true,
            transport: 'stdio',
            config: {
              transport: 'stdio',
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\workspace'],
              env: createNullProtoRecord<string>(),
              cwd: 'D:\\workspace',
              url: '',
              headers: createNullProtoRecord<string>(),
              enabled: true,
              startupTimeoutMs: MCP_DEFAULT_STARTUP_TIMEOUT_MS,
              reconnect: MCP_DEFAULT_RECONNECT,
            },
            status: {
              state: 'connected',
              toolCount: 11,
              connectedAt: Date.now() - 120_000,
            },
            referencedCredentials: [],
            revision,
            probing: false,
            busy: false,
          },
          {
            name: 'github',
            source: 'user',
            configured: true,
            editable: true,
            removable: true,
            resettable: false,
            enabled: true,
            transport: 'streamable-http',
            config: {
              transport: 'streamable-http',
              command: '',
              args: [],
              env: createNullProtoRecord<string>(),
              cwd: '',
              url: 'https://api.githubcopilot.com/mcp/',
              headers: parseStringRecord({
                Authorization: 'Bearer ${credential:GITHUB_TOKEN}',
              }),
              enabled: true,
              startupTimeoutMs: MCP_DEFAULT_STARTUP_TIMEOUT_MS,
              reconnect: MCP_DEFAULT_RECONNECT,
            },
            status: {
              state: 'waiting-credentials',
              lastError: 'credential "GITHUB_TOKEN" is not configured',
            },
            referencedCredentials: ['GITHUB_TOKEN'],
            revision,
            probing: false,
            busy: false,
          },
          {
            name: 'builtin-docs',
            source: 'plugin',
            configured: true,
            editable: false,
            removable: false,
            resettable: false,
            enabled: true,
            status: {
              state: 'connected',
              toolCount: 3,
              connectedAt: Date.now() - 600_000,
            },
            referencedCredentials: [],
            probing: false,
            busy: false,
          },
        ]

  const stateBox = createBox<SettingsMcpState>({
    available: true,
    status: scenario === 'loading' ? 'loading' : scenario === 'error' ? 'error' : 'ready',
    writable: true,
    streamConnected: scenario !== 'error',
    streamStatus: scenario === 'error' ? 'ended' : 'connected',
    streamError: null,
    error: scenario === 'error' ? 'Failed to reach MCP manager service' : null,
    credentialError: null,
    revision,
    refreshSuccessSeq,
    busyCredentialRefs: [],
    servers: initialServers,
    credentials: buildCredRecord(),
  })

  const refresh = async (): Promise<void> => {
    refreshSuccessSeq += 1
    stateBox.update(prev => ({
      ...prev,
      status: 'ready',
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      refreshSuccessSeq,
      busyCredentialRefs: [...writingCredentialRefs],
      credentials: buildCredRecord(),
    }))
  }

  const saveServer = async (
    name: string,
    draft: SettingsMcpServerDraft,
    opts?: { readonly isNew?: boolean; readonly expectedRevision?: number },
  ): Promise<void> => {
    const clean = normalizeAndValidateMcpDraft(name, draft)
    const prev = stateBox.get()
    const existing = prev.servers.find(s => s.name === name)
    if (opts?.isNew && existing) {
      throw new Error(`Server "${name}" already exists`)
    }
    if (existing && !existing.editable) {
      throw new Error(`Server "${name}" is read-only and cannot be edited`)
    }
    const parsedConfig = parseServerConfig(clean)
    const refs = extractMcpCredentialRefsFromDraft(parsedConfig)
    for (const ref of refs) {
      if (!credentials.has(ref)) {
        credentials.set(ref, { ref, status: 'ready', configured: false, writable: true })
      }
    }
    const missingRef = refs.find(ref => !credentials.get(ref)?.configured)
    revision += 1
    const nextRow: SettingsMcpServerRow = {
      name,
      source: existing?.source === 'base' ? 'override' : (existing?.source ?? 'user'),
      configured: true,
      editable: true,
      removable: existing ? existing.removable : true,
      resettable: existing ? existing.source === 'base' || existing.resettable : false,
      enabled: parsedConfig.enabled,
      transport: parsedConfig.transport,
      config: parsedConfig,
      status: !parsedConfig.enabled
        ? { state: 'disabled' }
        : missingRef
          ? {
              state: 'waiting-credentials',
              lastError: `credential "${missingRef}" is not configured`,
            }
          : { state: 'connected', toolCount: 4, connectedAt: Date.now() },
      referencedCredentials: refs,
      revision,
      probing: false,
      busy: false,
    }
    const nextServers = existing
      ? prev.servers.map(s => (s.name === name ? nextRow : { ...s, revision }))
      : [...prev.servers.map(s => ({ ...s, revision })), nextRow]
    stateBox.set({
      ...prev,
      status: 'ready',
      error: null,
      revision,
      servers: nextServers,
      credentials: buildCredRecord(),
    })
  }

  const toggleServer = async (name: string, enabled: boolean): Promise<void> => {
    revision += 1
    stateBox.update(prev => ({
      ...prev,
      revision,
      servers: prev.servers.map(s => {
        if (s.name !== name || !s.config) return { ...s, revision }
        const { latestProbe: _dropped, ...rest } = s
        return {
          ...rest,
          enabled,
          config: { ...s.config, enabled },
          status: enabled
            ? { state: 'connected', toolCount: 4, connectedAt: Date.now() }
            : { state: 'disabled' },
          revision,
        }
      }),
    }))
  }

  const removeOrResetServer = async (
    name: string,
    expectedRevision?: number,
  ): Promise<void> => {
    const existing = stateBox.get().servers.find(s => s.name === name)
    if (existing && !existing.removable && !existing.resettable) {
      throw new Error(`Server "${name}" cannot be removed or reset`)
    }
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      throw new McpRemoteError('Revision mismatch', 'settings/conflict', {
        refreshSucceeded: true,
        refreshedRevision: revision,
      })
    }
    revision += 1
    stateBox.update(prev => ({
      ...prev,
      revision,
      servers: prev.servers
        .filter(s => s.name !== name)
        .map(s => ({ ...s, revision })),
    }))
  }

  const restartServer = async (name: string): Promise<void> => {
    stateBox.update(prev => ({
      ...prev,
      servers: prev.servers.map(s =>
        s.name === name && s.enabled
          ? {
              ...s,
              status: { state: 'connected', toolCount: 6, connectedAt: Date.now() },
            }
          : s,
      ),
    }))
  }

  const probeServer = async (name: string): Promise<SettingsMcpProbeResult> => {
    const row = stateBox.get().servers.find(s => s.name === name)
    const missing = row?.referencedCredentials.find(ref => !credentials.get(ref)?.configured)
    const result: SettingsMcpProbeResult = sanitizeProbeResult(
      missing
        ? {
            ok: false,
            stage: 'connect',
            message: `credential "${missing}" is not configured`,
            durationMs: 18,
            closeConfirmed: true,
          }
        : {
            ok: true,
            serverInfo: { name, version: '1.0.0' },
            toolNames: ['read_file', 'list_directory', 'search_files'],
            truncated: false,
            durationMs: 42,
            closeConfirmed: true,
          },
    )
    stateBox.update(prev => ({
      ...prev,
      servers: prev.servers.map(s => (s.name === name ? { ...s, latestProbe: result } : s)),
    }))
    return result
  }

  const clearProbeResult = (name: string): void => {
    stateBox.update(prev => ({
      ...prev,
      servers: prev.servers.map(s => {
        if (s.name !== name || !s.latestProbe) return s
        const { latestProbe: _removed, ...rest } = s
        return rest
      }),
    }))
  }

  const describeCredentials = async (refs: readonly string[]): Promise<void> => {
    let changed = false
    for (const ref of refs) {
      if (MCP_CREDENTIAL_REF_PATTERN.test(ref) && !credentials.has(ref)) {
        credentials.set(ref, { ref, status: 'ready', configured: false, writable: true })
        changed = true
      }
    }
    if (changed) {
      stateBox.update(prev => ({ ...prev, credentials: buildCredRecord() }))
    }
  }

  const setCredential = async (ref: string, value: string): Promise<void> => {
    if (!MCP_CREDENTIAL_REF_PATTERN.test(ref)) {
      throw new Error(`Invalid credential reference "${ref}"`)
    }
    if (writingCredentialRefs.has(ref)) {
      throw new Error(`Credential "${ref}" update is already in progress`)
    }
    writingCredentialRefs.add(ref)
    try {
      const masked = value.length <= 4 ? '••••' : `${value.slice(0, 3)}••••`
      credentials.set(ref, {
        ref,
        status: 'ready',
        configured: true,
        source: 'file',
        writable: true,
        masked,
      })
      stateBox.update(prev => ({
        ...prev,
        busyCredentialRefs: [...writingCredentialRefs].filter(r => r !== ref),
        credentials: buildCredRecord(),
        servers: prev.servers.map(s => {
          if (s.source === 'plugin') {
            const { latestProbe: _dropped, ...rest } = s
            return rest
          }
          if (!s.referencedCredentials.includes(ref)) return s
          const { latestProbe: _dropped, ...rest } = s
          if (!s.enabled) return rest
          const stillMissing = s.referencedCredentials.some(r => !credentials.get(r)?.configured)
          if (stillMissing) return rest
          return {
            ...rest,
            status: { state: 'connected', toolCount: 5, connectedAt: Date.now() },
          }
        }),
      }))
    } finally {
      writingCredentialRefs.delete(ref)
    }
  }

  const unsetCredential = async (ref: string): Promise<void> => {
    if (writingCredentialRefs.has(ref)) {
      throw new Error(`Credential "${ref}" update is already in progress`)
    }
    writingCredentialRefs.add(ref)
    try {
      credentials.set(ref, { ref, status: 'ready', configured: false, writable: true })
      stateBox.update(prev => ({
        ...prev,
        busyCredentialRefs: [...writingCredentialRefs].filter(r => r !== ref),
        credentials: buildCredRecord(),
        servers: prev.servers.map(s => {
          if (s.source === 'plugin') {
            const { latestProbe: _dropped, ...rest } = s
            return rest
          }
          if (!s.referencedCredentials.includes(ref)) return s
          const { latestProbe: _dropped, ...rest } = s
          if (!s.enabled) return rest
          return {
            ...rest,
            status: {
              state: 'waiting-credentials',
              lastError: `credential "${ref}" is not configured`,
            },
          }
        }),
      }))
    } finally {
      writingCredentialRefs.delete(ref)
    }
  }

  const dispose = (): void => {
    stateBox.clear()
  }

  return {
    state: stateBox.observable,
    refresh,
    saveServer,
    toggleServer,
    removeOrResetServer,
    restartServer,
    probeServer,
    clearProbeResult,
    describeCredentials,
    setCredential,
    unsetCredential,
    dispose,
  }
}
