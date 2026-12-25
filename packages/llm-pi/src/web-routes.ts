/**
 * Fail-closed Host HTTP routes for `@apsis-ai/llm-pi`:
 * - `GET /api/apsis/llm-pi/snapshot`
 * - `POST /api/apsis/llm-pi/catalog/refresh`
 *
 * Keeps `@apsis-ai/llm-pi` decoupled from `@apsis-ai/core-infra` while matching
 * Apsis's fail-closed auth, method, content-type, bounded-body, and `no-store`
 * HTTP invariants.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { isValidHttpUrl } from './catalog-cache.js'
import {
  LLM_PI_CATALOG_REFRESH_PATH,
  LLM_PI_SNAPSHOT_PATH,
  type ApsisLlmPiService,
  type RefreshCatalogOptions,
} from './types.js'

const MAX_REFRESH_BODY_BYTES = 64 * 1024

class RouteHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'RouteHttpError'
  }
}

export interface LlmPiWebBridgeHandle {
  dispose(): void
}

function sendJson(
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
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
    }
  }
  res.end(JSON.stringify(payload))
}

function enforceAuth(
  req: IncomingMessage,
  res: ServerResponse,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
): boolean {
  let status: number | undefined
  try {
    status = rejectUnauthorized(req)
  } catch {
    status = 403
  }
  if (status === undefined) return true
  const message = status === 401
    ? 'Authentication required'
    : status === 503
      ? 'Service unavailable'
      : 'Forbidden'
  sendJson(res, status, { ok: false, error: message })
  return false
}

function enforceMethod(req: IncomingMessage, res: ServerResponse, expected: 'GET' | 'POST'): boolean {
  const actual = (req.method ?? 'GET').toUpperCase()
  if (actual === expected) return true
  sendJson(
    res,
    405,
    { ok: false, error: `Method Not Allowed (expected ${expected})` },
    { allow: expected },
  )
  return false
}

function enforceJsonContentType(req: IncomingMessage, res: ServerResponse): boolean {
  const raw = String(req.headers['content-type'] ?? '').trim()
  if (/^application\/json(?:\s*;|$)/i.test(raw)) return true
  sendJson(res, 415, {
    ok: false,
    error: 'Unsupported Media Type (expected Content-Type: application/json)',
  })
  return false
}

export async function readOptionalJsonObject(
  req: IncomingMessage,
  maxBytes = MAX_REFRESH_BODY_BYTES,
): Promise<Record<string, unknown>> {
  if (req.aborted === true || req.destroyed === true) {
    throw new RouteHttpError(499, 'APSIS_HTTP_CLIENT_ABORTED', 'Request aborted by client')
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    if (typeof req.pause === 'function') req.pause()
    throw new RouteHttpError(413, 'APSIS_HTTP_PAYLOAD_TOO_LARGE', 'Request payload too large')
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const cleanup = (): void => {
      const off =
        typeof req.off === 'function'
          ? req.off.bind(req)
          : typeof req.removeListener === 'function'
            ? req.removeListener.bind(req)
            : undefined
      if (!off) return
      off('data', onData)
      off('end', onEnd)
      off('error', onError)
      off('aborted', onAborted)
      off('close', onClose)
    }

    const fail = (err: unknown, pauseStream = false): void => {
      if (done) return
      done = true
      cleanup()
      chunks.length = 0
      if (pauseStream && typeof req.pause === 'function') req.pause()
      reject(err)
    }

    const onData = (chunk: Buffer | string): void => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        fail(new RouteHttpError(413, 'APSIS_HTTP_PAYLOAD_TOO_LARGE', 'Request payload too large'), true)
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      if (done) return
      done = true
      cleanup()
      const text = Buffer.concat(chunks).toString('utf8').trim()
      chunks.length = 0
      if (text.length === 0) {
        resolve({})
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text) as unknown
      } catch {
        reject(new RouteHttpError(400, 'APSIS_HTTP_BAD_JSON', 'Malformed JSON request body'))
        return
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        reject(new RouteHttpError(400, 'APSIS_HTTP_BAD_REQUEST', 'Expected JSON object payload'))
        return
      }
      resolve(parsed as Record<string, unknown>)
    }

    const onError = (err: unknown): void => {
      fail(err)
    }

    const onAborted = (): void => {
      fail(new RouteHttpError(499, 'APSIS_HTTP_CLIENT_ABORTED', 'Request aborted by client'))
    }

    const onClose = (): void => {
      if (!done && !req.complete) {
        fail(new RouteHttpError(499, 'APSIS_HTTP_CLIENT_ABORTED', 'Request closed before completion'))
      }
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function parseRefreshBody(body: Record<string, unknown>): Omit<RefreshCatalogOptions, 'signal'> {
  let url: string | undefined
  if (body['url'] !== undefined) {
    if (typeof body['url'] !== 'string' || body['url'].trim().length === 0) {
      throw new RouteHttpError(400, 'APSIS_HTTP_BAD_REQUEST', '"url" must be a non-empty http:// or https:// URL')
    }
    const trimmed = body['url'].trim()
    if (!isValidHttpUrl(trimmed)) {
      throw new RouteHttpError(400, 'APSIS_HTTP_BAD_REQUEST', '"url" must be a valid http:// or https:// URL')
    }
    url = trimmed
  }
  let force: boolean | undefined
  if (body['force'] !== undefined) {
    if (typeof body['force'] !== 'boolean') {
      throw new RouteHttpError(400, 'APSIS_HTTP_BAD_REQUEST', '"force" must be a boolean')
    }
    force = body['force']
  }
  return {
    ...(url === undefined ? {} : { url }),
    ...(force === undefined ? {} : { force }),
  }
}

/**
 * Register fail-closed HTTP routes for `@apsis-ai/llm-pi` on the Host `webServer`.
 */
export function mountLlmPiWebRoutes(
  webServer: WebServer,
  service: ApsisLlmPiService,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  onInternalError?: (where: string, err: unknown) => void,
): LlmPiWebBridgeHandle {
  const snapshotHandler = (req: IncomingMessage, res: ServerResponse): void => {
    if (!enforceAuth(req, res, rejectUnauthorized)) return
    if (!enforceMethod(req, res, 'GET')) return
    try {
      sendJson(res, 200, service.getSnapshot())
    } catch (err) {
      onInternalError?.('llm-pi:snapshot', err)
      sendJson(res, 500, { ok: false, code: 'APSIS_INTERNAL_ERROR', error: 'Internal server error' })
    }
  }

  const refreshHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceAuth(req, res, rejectUnauthorized)) return
    if (!enforceMethod(req, res, 'POST')) return
    if (!enforceJsonContentType(req, res)) return

    const abortController = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) abortController.abort('client disconnected')
    }
    if (typeof res.on === 'function') res.on('close', onClose)

    try {
      const body = await readOptionalJsonObject(req)
      const options = parseRefreshBody(body)
      const outcome = await service.refreshCatalog({
        ...options,
        signal: abortController.signal,
      })
      if (!res.writableEnded) {
        sendJson(res, 200, {
          ok: outcome.status !== 'error',
          outcome,
          snapshot: service.getSnapshot(),
        })
      }
    } catch (err) {
      if (res.writableEnded) return
      if (err instanceof RouteHttpError) {
        sendJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
        return
      }
      onInternalError?.('llm-pi:catalog-refresh', err)
      sendJson(res, 500, { ok: false, code: 'APSIS_INTERNAL_ERROR', error: 'Internal server error' })
    } finally {
      if (typeof res.off === 'function') res.off('close', onClose)
    }
  }

  const offSnapshot = webServer.register({
    kind: 'exact',
    path: LLM_PI_SNAPSHOT_PATH,
    handler(req, res) {
      snapshotHandler(req, res)
    },
  })

  const offRefresh = webServer.register({
    kind: 'exact',
    path: LLM_PI_CATALOG_REFRESH_PATH,
    handler(req, res) {
      void refreshHandler(req, res)
    },
  })

  let disposed = false
  return {
    dispose(): void {
      if (disposed) return
      disposed = true
      offSnapshot()
      offRefresh()
    },
  }
}
