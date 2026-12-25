import type { IncomingMessage, ServerResponse } from 'node:http'
import type Schema from '@deepseek-ai/schemastery'

export const DEFAULT_APSIS_ACTION_BODY_BYTES = 256 * 1024

export class ApsisHttpError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, message: string, code = 'APSIS_HTTP_ERROR') {
    super(message)
    this.name = 'ApsisHttpError'
    this.statusCode = statusCode
    this.code = code
  }
}

/**
 * Write a JSON response compatible with both real Node `http.ServerResponse` and lightweight
 * test doubles implementing `statusCode` + `setHeader()` + `end()`.
 */
export function sendApsisJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  }
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, headers)
  } else {
    res.statusCode = status
    if (typeof res.setHeader === 'function') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v)
      }
    }
  }
  res.end(JSON.stringify(payload))
}

/** Structural slice of DSH `peer.signal` supporting abort checks and live revocation listeners. */
export interface HostConnectionSignalLike {
  readonly aborted?: boolean
  addEventListener?(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener?(type: 'abort', listener: () => void): void
}

/** Structural slice of an admitted DSH peer returned by `connection.admit(req)`. */
export interface HostConnectionPeerLike {
  readonly principal?: { readonly kind?: string }
  readonly signal?: HostConnectionSignalLike
}

/** Structural slice of DSH `ctx.connection` supporting both 0.3.0+ `admit(req)` and legacy `requestRejection(req)`. */
export interface HostConnectionAuthLike {
  admit?(req: IncomingMessage):
    | {
        readonly peer?: HostConnectionPeerLike
        readonly rejection?: number
      }
    | undefined
  requestRejection?(req: IncomingMessage): number | undefined
}

export type ConnectionRequestAdmission =
  | { readonly ok: true; readonly peer?: HostConnectionPeerLike }
  | { readonly ok: false; readonly status: number }

export type ApsisAuthEnforcementResult =
  | { readonly ok: true; readonly peer?: HostConnectionPeerLike }
  | { readonly ok: false }

const CORDIS_ORIGINAL_SYMBOL = Symbol.for('cordis.original')

/**
 * Resolve the fail-closed HTTP admission decision (preserving the admitted DSH peer & `peer.signal`)
 * for an incoming Host request using DSH 0.3.0+ `connection.admit(req)` (enforcing owner principal
 * + live peer) with fallback to legacy `connection.requestRejection(req)` for older mocks/tests.
 */
export function resolveConnectionRequestAdmission(
  conn: HostConnectionAuthLike | undefined,
  req: IncomingMessage,
  missingStatus: 401 | 503 = 503,
): ConnectionRequestAdmission {
  if (!conn) return { ok: false, status: missingStatus }
  // Unwrap Cordis 4.2.1 service proxy so `HostConnection.admit()` can read its own
  // `this.authentication` property without triggering an uninjected `connection.authentication` error.
  const target =
    (conn as unknown as Record<symbol, HostConnectionAuthLike | undefined>)[CORDIS_ORIGINAL_SYMBOL] ??
    conn
  if (typeof target.admit === 'function') {
    const admission = target.admit(req)
    if (!admission || typeof admission !== 'object') return { ok: false, status: 403 }
    if (typeof admission.rejection === 'number') return { ok: false, status: admission.rejection }
    const peer = admission.peer
    if (!peer || peer.signal?.aborted) return { ok: false, status: 401 }
    const kind = peer.principal?.kind
    if (kind !== undefined && kind !== 'owner') return { ok: false, status: 403 }
    return { ok: true, peer }
  }
  if (typeof target.requestRejection === 'function') {
    const rejection = target.requestRejection(req)
    return rejection === undefined ? { ok: true } : { ok: false, status: rejection }
  }
  return { ok: false, status: missingStatus }
}

/**
 * Resolve the fail-closed HTTP rejection status for an incoming Host request using DSH 0.3.0+
 * `connection.admit(req)` (enforcing owner principal + live peer) with fallback to legacy
 * `connection.requestRejection(req)` for older mocks/tests.
 */
export function resolveConnectionRequestRejection(
  conn: HostConnectionAuthLike | undefined,
  req: IncomingMessage,
  missingStatus: 401 | 503 = 503,
): number | undefined {
  const decision = resolveConnectionRequestAdmission(conn, req, missingStatus)
  return decision.ok ? undefined : decision.status
}

/**
 * Fail-closed Host admission gate returning the admitted peer (including live `peer.signal`) so
 * long-lived SSE endpoints can terminate streams immediately upon login revocation.
 */
export function enforceApsisAdmission(
  req: IncomingMessage,
  res: ServerResponse,
  admitRequest: (req: IncomingMessage) => ConnectionRequestAdmission,
): ApsisAuthEnforcementResult {
  let decision: ConnectionRequestAdmission
  try {
    decision = admitRequest(req)
  } catch {
    decision = { ok: false, status: 403 }
  }
  if (decision.ok) {
    const peer = decision.peer
    if (peer?.signal?.aborted) {
      sendApsisJson(res, 401, { ok: false, error: 'Authentication required' })
      return { ok: false }
    }
    const kind = peer?.principal?.kind
    if (kind !== undefined && kind !== 'owner') {
      sendApsisJson(res, 403, { ok: false, error: 'Forbidden' })
      return { ok: false }
    }
    return peer ? { ok: true, peer } : { ok: true }
  }
  const status = decision.status
  const message =
    status === 401
      ? 'Authentication required'
      : status === 503
        ? 'Service unavailable'
        : 'Forbidden'
  sendApsisJson(res, status, { ok: false, error: message })
  return { ok: false }
}

/**
 * Fail-closed Host authentication gate shared across all Apsis HTTP endpoints.
 */
export function enforceApsisAuth(
  req: IncomingMessage,
  res: ServerResponse,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
): boolean {
  return enforceApsisAdmission(req, res, incoming => {
    const status = rejectUnauthorized(incoming)
    return status === undefined ? { ok: true } : { ok: false, status }
  }).ok
}

export function enforceApsisMethod(
  req: IncomingMessage,
  res: ServerResponse,
  allowedMethod: 'GET' | 'POST',
): boolean {
  const actual = (req.method ?? 'GET').toUpperCase()
  if (actual === allowedMethod) return true
  sendApsisJson(
    res,
    405,
    { ok: false, error: `Method Not Allowed (expected ${allowedMethod})` },
    { allow: allowedMethod },
  )
  return false
}

export function enforceApsisJsonContentType(req: IncomingMessage, res: ServerResponse): boolean {
  const rawContentType = String(req.headers['content-type'] ?? '').trim()
  if (/^application\/json(?:\s*;|$)/i.test(rawContentType)) {
    return true
  }
  sendApsisJson(res, 415, {
    ok: false,
    error: 'Unsupported Media Type (expected Content-Type: application/json)',
  })
  return false
}

/**
 * Read and parse a bounded UTF-8 JSON body from an incoming HTTP request.
 * Throws `ApsisHttpError` with `413` when oversized and `400` on empty/malformed JSON.
 */
export async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_APSIS_ACTION_BODY_BYTES,
): Promise<unknown> {
  const declaredLen = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new ApsisHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE')
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        done = true
        reject(new ApsisHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE'))
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) {
          reject(new ApsisHttpError(400, 'Empty JSON request body', 'APSIS_HTTP_BAD_JSON'))
          return
        }
        resolve(JSON.parse(text) as unknown)
      } catch {
        reject(new ApsisHttpError(400, 'Malformed JSON request body', 'APSIS_HTTP_BAD_JSON'))
      }
    })

    req.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function assertNoDisallowedNullOrNonFinite(
  value: unknown,
  path: string,
  allowNullPaths: ReadonlySet<string>,
  depth = 0,
): void {
  if (depth > 20) return
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new ApsisHttpError(
      400,
      `Invalid request payload: "${path || '$'}" must be a finite number`,
      'APSIS_HTTP_VALIDATION_ERROR',
    )
  }
  if (value === null) {
    if (!allowNullPaths.has(path)) {
      throw new ApsisHttpError(
        400,
        `Invalid request payload: "${path || '$'}" cannot be null`,
        'APSIS_HTTP_VALIDATION_ERROR',
      )
    }
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoDisallowedNullOrNonFinite(value[i], path ? `${path}[]` : '[]', allowNullPaths, depth + 1)
    }
    return
  }
  if (typeof value === 'object' && value !== undefined) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      const nextPath = path ? `${path}.${k}` : k
      assertNoDisallowedNullOrNonFinite(v, nextPath, allowNullPaths, depth + 1)
    }
  }
}

export interface SchemasteryValidationOptions {
  /**
   * Dot-delimited field paths that are explicitly permitted to be `null` (e.g. `'patch.primaryModel'`).
   * All other `null` values are rejected with `400` because Schemastery treats `null` as nullable on optional fields.
   */
  readonly allowNullPaths?: readonly string[]
}

/**
 * Validate `raw` against a Schemastery schema and translate any failure into a structured `400` `ApsisHttpError`.
 */
export function validateWithSchemastery<T>(
  schema: Schema<T>,
  raw: unknown,
  options?: SchemasteryValidationOptions,
): T {
  const allowedNulls = new Set(options?.allowNullPaths ?? [])
  assertNoDisallowedNullOrNonFinite(raw, '', allowedNulls)
  try {
    return schema(raw as T)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new ApsisHttpError(
      400,
      `Invalid request payload: ${detail}`,
      'APSIS_HTTP_VALIDATION_ERROR',
    )
  }
}

export interface ApsisActionSchemaEntry<T = unknown> {
  readonly schema: Schema<T>
  readonly allowNullPaths?: readonly string[]
}

export interface MappedHttpError {
  readonly status: number
  readonly code?: string
  readonly message?: string
}

export interface CreateApsisSnapshotHandlerOptions {
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly getSnapshot: (req: IncomingMessage) => unknown | Promise<unknown>
  readonly onInternalError?: (err: unknown) => void
}

/**
 * Create a standardized `GET`-only fail-closed JSON snapshot handler.
 */
export function createApsisSnapshotHandler(
  options: CreateApsisSnapshotHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, options.rejectUnauthorized)) return
    if (!enforceApsisMethod(req, res, 'GET')) return
    try {
      const snap = await options.getSnapshot(req)
      sendApsisJson(res, 200, snap)
    } catch (err) {
      if (err instanceof ApsisHttpError) {
        sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
        return
      }
      options.onInternalError?.(err)
      sendApsisJson(res, 500, {
        ok: false,
        code: 'APSIS_INTERNAL_ERROR',
        error: 'Internal server error',
      })
    }
  }
}

export interface CreateApsisActionHandlerOptions<TPayload = Record<string, unknown>> {
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly maxBodyBytes?: number
  /**
   * Per-action Schemastery schema registry keyed by `action` name.
   * When provided, unknown actions and schema mismatches immediately return `400` without touching `dispatch`.
   */
  readonly actionSchemas?: Readonly<Record<string, Schema<unknown> | ApsisActionSchemaEntry>>
  readonly dispatch: (payload: TPayload, req: IncomingMessage) => Promise<unknown> | unknown
  readonly mapError?: (err: unknown) => MappedHttpError | undefined
  readonly onInternalError?: (err: unknown) => void
}

function isSchemaEntry(
  entry: Schema<unknown> | ApsisActionSchemaEntry,
): entry is ApsisActionSchemaEntry {
  return typeof entry === 'object' && entry !== null && 'schema' in entry
}

function isUnsafeInternalJsError(err: unknown): boolean {
  return (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError
  )
}

/**
 * Create a standardized fail-closed `POST` JSON action handler enforcing:
 * - Auth gate (401/403/503 fail-closed)
 * - Method check (`POST` only, else 405)
 * - `Content-Type: application/json` (else 415)
 * - Bounded JSON body parsing (413 oversize / 400 empty or malformed JSON)
 * - Optional per-action Schemastery validation (400 structured error)
 * - Safe error mapping that never leaks raw internal JS `TypeError` texts as 500 responses
 */
export function createApsisActionHandler<TPayload = Record<string, unknown>>(
  options: CreateApsisActionHandlerOptions<TPayload>,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_APSIS_ACTION_BODY_BYTES

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, options.rejectUnauthorized)) return
    if (!enforceApsisMethod(req, res, 'POST')) return
    if (!enforceApsisJsonContentType(req, res)) return

    try {
      const parsed = await readBoundedJsonBody(req, maxBodyBytes)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_BAD_REQUEST',
          error: 'Expected JSON object payload',
        })
        return
      }

      const rawAction = (parsed as { action?: unknown }).action
      if (typeof rawAction !== 'string' || rawAction.trim().length === 0) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_BAD_REQUEST',
          error: 'Missing string "action" field',
        })
        return
      }

      let validated: unknown = parsed
      if (options.actionSchemas) {
        const entry = Object.prototype.hasOwnProperty.call(options.actionSchemas, rawAction)
          ? options.actionSchemas[rawAction]
          : undefined
        if (!entry) {
          sendApsisJson(res, 400, {
            ok: false,
            code: 'APSIS_HTTP_UNKNOWN_ACTION',
            error: `Unknown action "${rawAction}"`,
          })
          return
        }
        validated = isSchemaEntry(entry)
          ? validateWithSchemastery(entry.schema, parsed, {
              ...(entry.allowNullPaths ? { allowNullPaths: entry.allowNullPaths } : {}),
            })
          : validateWithSchemastery(entry, parsed)
      }

      const result = await options.dispatch(validated as TPayload, req)
      sendApsisJson(res, 200, { ok: true, result })
    } catch (err) {
      if (err instanceof ApsisHttpError) {
        sendApsisJson(res, err.statusCode, {
          ok: false,
          code: err.code,
          error: err.message,
        })
        return
      }

      const mapped = options.mapError?.(err)
      if (mapped) {
        const safeMsg =
          mapped.status >= 500 && isUnsafeInternalJsError(err)
            ? 'Internal server error'
            : (mapped.message ?? (err instanceof Error ? err.message : String(err)))
        if (mapped.status >= 500) {
          options.onInternalError?.(err)
        }
        sendApsisJson(res, mapped.status, {
          ok: false,
          ...(mapped.code ? { code: mapped.code } : {}),
          error: safeMsg,
        })
        return
      }

      const rawStatus = (err as { statusCode?: unknown } | undefined)?.statusCode
      const explicitStatus =
        typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
          ? rawStatus
          : undefined
      const code =
        typeof (err as { code?: unknown } | undefined)?.code === 'string'
          ? (err as { code: string }).code
          : undefined

      if (explicitStatus !== undefined && explicitStatus < 500) {
        sendApsisJson(res, explicitStatus, {
          ok: false,
          ...(code ? { code } : {}),
          error: err instanceof Error ? err.message : String(err),
        })
        return
      }

      options.onInternalError?.(err)
      const safe500Message =
        !isUnsafeInternalJsError(err) && err instanceof Error && code
          ? err.message
          : 'Internal server error'
      sendApsisJson(res, explicitStatus ?? 500, {
        ok: false,
        code: code ?? 'APSIS_INTERNAL_ERROR',
        error: safe500Message,
      })
    }
  }
}
