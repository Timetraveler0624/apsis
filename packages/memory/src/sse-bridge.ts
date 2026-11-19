import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { ApsisMemorySnapshot, MemoryClientActionRequest } from './types.js'

export const MEMORY_SNAPSHOT_PATH = '/api/apsis/memory/snapshot'
export const MEMORY_ACTIONS_PATH = '/api/apsis/memory/actions'

const MAX_ACTION_BODY_BYTES = 256 * 1024

export interface MemoryWebBridgeHandle {
  dispose(): void
}

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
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
        reject(Object.assign(new Error('Request payload too large'), { statusCode: 413 }))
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
          reject(Object.assign(new Error('Empty JSON request body'), { statusCode: 400 }))
          return
        }
        resolve(JSON.parse(text) as unknown)
      } catch {
        reject(Object.assign(new Error('Malformed JSON request body'), { statusCode: 400 }))
      }
    })

    req.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

/**
 * Mount the authenticated standalone JSON snapshot endpoint (`GET /api/apsis/memory/snapshot`)
 * AND the authenticated write/governance action endpoint (`POST /api/apsis/memory/actions`) (`CR-P1-7`).
 * Real-time push is multiplexed over `@apsis-ai/core-infra`'s single `/api/apsis/stream` (`topic: 'memory'`)
 * so `@apsis-ai/memory` never consumes a separate browser `EventSource` connection (`Target 4.4`).
 */
export function mountMemoryWebRoutes(
  webServer: WebServer,
  getSnapshot: () => ApsisMemorySnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  dispatchAction?: (payload: MemoryClientActionRequest) => Promise<unknown>,
): MemoryWebBridgeHandle {
  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  const enforceAuth = (req: IncomingMessage, res: ServerResponse): boolean => {
    let status: number | undefined
    try {
      status = rejectUnauthorized(req)
    } catch {
      status = 403
    }
    if (status === undefined) return true
    sendJson(res, status, { error: status === 401 ? 'Authentication required' : 'Forbidden' })
    return false
  }

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: MEMORY_SNAPSHOT_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res)) return
      sendJson(res, 200, getSnapshot())
    },
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: MEMORY_ACTIONS_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res)) return
      if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed (expected POST)' })
        return
      }
      const rawContentType = String(req.headers['content-type'] ?? '').trim()
      if (!/^application\/json(?:\s*;|$)/i.test(rawContentType)) {
        sendJson(res, 415, {
          ok: false,
          error: 'Unsupported Media Type (expected Content-Type: application/json)',
        })
        return
      }
      if (!dispatchAction) {
        sendJson(res, 501, { ok: false, error: 'Memory action dispatcher not configured' })
        return
      }

      void (async () => {
        try {
          const parsed = await readBoundedJsonBody(req, MAX_ACTION_BODY_BYTES)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(res, 400, { ok: false, error: 'Expected JSON object payload' })
            return
          }
          const actionObj = parsed as MemoryClientActionRequest
          if (typeof (actionObj as { action?: unknown }).action !== 'string') {
            sendJson(res, 400, { ok: false, error: 'Missing string "action" field' })
            return
          }
          const result = await dispatchAction(actionObj)
          sendJson(res, 200, { ok: true, result })
        } catch (err) {
          const code = (err as { code?: string; statusCode?: number } | undefined)?.code
          const rawStatus = (err as { statusCode?: number } | undefined)?.statusCode
          const explicitStatus =
            typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
              ? rawStatus
              : undefined
          const status =
            explicitStatus ??
            (code === 'APSIS_MEMORY_SESSION_MODE_LOCKED' || code === 'APSIS_MEMORY_CONFLICT'
              ? 409
              : code === 'APSIS_MEMORY_PERMISSION_DENIED'
                ? 403
                : code === 'APSIS_MEMORY_NOT_FOUND'
                  ? 404
                  : code === 'APSIS_MEMORY_BAD_REQUEST'
                    ? 400
                    : 500)
          sendJson(res, status, {
            ok: false,
            ...(code ? { code } : {}),
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })()
    },
  })

  return {
    dispose(): void {
      unregisterSnapshot()
      unregisterActions()
    },
  }
}
