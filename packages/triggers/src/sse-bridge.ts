import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ApsisHttpError,
  createApsisSnapshotHandler,
  enforceApsisAuth,
  enforceApsisJsonContentType,
  enforceApsisMethod,
  readBoundedJsonBody,
  sendApsisJson,
} from '@apsis-ai/core-infra'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import {
  TriggersError,
  type CreateTriggerRuleInput,
  type TriggerClientActionRequest,
  type TriggersSnapshotPayload,
  type UpdateTriggerRuleInput,
} from './types.js'

export const TRIGGERS_SNAPSHOT_PATH = '/api/apsis/triggers/snapshot'
export const TRIGGERS_ACTIONS_PATH = '/api/apsis/triggers/actions'
export const TRIGGERS_HOOKS_PREFIX = '/api/apsis/triggers/hooks'

export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024
export const MAX_ACTION_BODY_BYTES = 256 * 1024

export interface TriggersWebhookDispatchResult {
  readonly status: number
  readonly body: Readonly<Record<string, unknown>>
}

export interface TriggersWebBridgeOptions {
  readonly webServer: WebServer
  readonly getSnapshot: () => TriggersSnapshotPayload
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly handleAction: (request: TriggerClientActionRequest) => Promise<unknown>
  readonly handleWebhook: (input: {
    readonly hookId: string
    readonly token: string
    readonly payload: unknown
    readonly headers: IncomingMessage['headers']
  }) => Promise<TriggersWebhookDispatchResult>
  readonly onInternalError?: (where: string, err: unknown) => void
}

export interface TriggersWebBridgeHandle {
  dispose(): void
}

const VALID_TRIGGER_KINDS = new Set([
  'schedule',
  'heartbeat',
  'script_probe',
  'file_watch',
  'webhook',
  'presence_return',
])

export function isLoopbackRemoteAddress(remoteAddress: string | undefined | null): boolean {
  if (!remoteAddress) return false
  const addr = remoteAddress.trim().toLowerCase()
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export function extractWebhookTokenFromHeaders(headers: IncomingMessage['headers']): string {
  const authHeader = headers.authorization
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader
  if (typeof rawAuth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(rawAuth.trim())
    if (match?.[1]?.trim()) return match[1].trim()
  }
  const customHeader = headers['x-apsis-hook-token']
  const rawCustom = Array.isArray(customHeader) ? customHeader[0] : customHeader
  if (typeof rawCustom === 'string' && rawCustom.trim()) {
    return rawCustom.trim()
  }
  return ''
}

function readOptionalWebhookJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_WEBHOOK_BODY_BYTES,
): Promise<unknown> {
  const declaredLen = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return Promise.reject(
      new ApsisHttpError(413, 'Webhook payload exceeds 64KB limit', 'APSIS_WEBHOOK_TOO_LARGE'),
    )
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const cleanup = (): void => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('aborted', onAborted)
      req.removeListener('close', onClose)
    }

    const onData = (chunk: Buffer | string): void => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        done = true
        cleanup()
        rejectPromise(
          new ApsisHttpError(413, 'Webhook payload exceeds 64KB limit', 'APSIS_WEBHOOK_TOO_LARGE'),
        )
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      if (done) return
      done = true
      cleanup()
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolvePromise({})
        return
      }
      try {
        resolvePromise(JSON.parse(raw) as unknown)
      } catch {
        rejectPromise(new ApsisHttpError(400, 'Malformed JSON webhook body', 'APSIS_WEBHOOK_BAD_JSON'))
      }
    }

    const onError = (err: Error): void => {
      if (done) return
      done = true
      cleanup()
      rejectPromise(err)
    }

    const onAborted = (): void => {
      if (done) return
      done = true
      cleanup()
      rejectPromise(new ApsisHttpError(400, 'Webhook request aborted before completion', 'APSIS_WEBHOOK_ABORTED'))
    }

    const onClose = (): void => {
      if (done) return
      done = true
      cleanup()
      rejectPromise(new ApsisHttpError(400, 'Webhook connection closed prematurely', 'APSIS_WEBHOOK_ABORTED'))
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function parseActionRequest(raw: unknown): TriggerClientActionRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApsisHttpError(400, 'Action request must be a JSON object.')
  }
  const obj = raw as Record<string, unknown>
  const action = obj.action
  if (typeof action !== 'string') {
    throw new ApsisHttpError(400, 'Missing string "action" field.')
  }

  switch (action) {
    case 'setGlobalPaused':
      if (typeof obj.paused !== 'boolean') {
        throw new ApsisHttpError(400, 'setGlobalPaused requires boolean "paused".')
      }
      return { action, paused: obj.paused }

    case 'setMaxConcurrency':
      if (typeof obj.maxConcurrency !== 'number' || !Number.isFinite(obj.maxConcurrency)) {
        throw new ApsisHttpError(400, 'setMaxConcurrency requires finite number "maxConcurrency".')
      }
      return { action, maxConcurrency: obj.maxConcurrency }

    case 'createRule': {
      const rule = obj.rule
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        throw new ApsisHttpError(400, 'createRule requires object "rule".')
      }
      const r = rule as Record<string, unknown>
      if (typeof r.name !== 'string' || !r.name.trim()) {
        throw new ApsisHttpError(400, 'createRule requires non-empty "rule.name".')
      }
      if (typeof r.prompt !== 'string' || !r.prompt.trim()) {
        throw new ApsisHttpError(400, 'createRule requires non-empty "rule.prompt".')
      }
      if (typeof r.kind !== 'string' || !VALID_TRIGGER_KINDS.has(r.kind)) {
        throw new ApsisHttpError(400, `Unsupported trigger kind "${String(r.kind)}".`)
      }
      return { action, rule: rule as CreateTriggerRuleInput }
    }

    case 'updateRule':
      if (typeof obj.ruleId !== 'string' || !obj.ruleId.trim()) {
        throw new ApsisHttpError(400, 'updateRule requires non-empty "ruleId".')
      }
      if (!obj.patch || typeof obj.patch !== 'object' || Array.isArray(obj.patch)) {
        throw new ApsisHttpError(400, 'updateRule requires object "patch".')
      }
      return { action, ruleId: obj.ruleId.trim(), patch: obj.patch as UpdateTriggerRuleInput }

    case 'toggleRule':
      if (typeof obj.ruleId !== 'string' || !obj.ruleId.trim()) {
        throw new ApsisHttpError(400, 'toggleRule requires non-empty "ruleId".')
      }
      if (typeof obj.enabled !== 'boolean') {
        throw new ApsisHttpError(400, 'toggleRule requires boolean "enabled".')
      }
      return { action, ruleId: obj.ruleId.trim(), enabled: obj.enabled }

    case 'deleteRule':
      if (typeof obj.ruleId !== 'string' || !obj.ruleId.trim()) {
        throw new ApsisHttpError(400, 'deleteRule requires non-empty "ruleId".')
      }
      return { action, ruleId: obj.ruleId.trim() }

    case 'runNow':
      if (typeof obj.ruleId !== 'string' || !obj.ruleId.trim()) {
        throw new ApsisHttpError(400, 'runNow requires non-empty "ruleId".')
      }
      return {
        action,
        ruleId: obj.ruleId.trim(),
        ...(obj.payload !== undefined ? { payload: obj.payload } : {}),
        ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}),
      }

    case 'rotateWebhookToken':
      if (typeof obj.ruleId !== 'string' || !obj.ruleId.trim()) {
        throw new ApsisHttpError(400, 'rotateWebhookToken requires non-empty "ruleId".')
      }
      return { action, ruleId: obj.ruleId.trim() }

    case 'revealWebhookToken':
      if (typeof obj.ruleId !== 'string' || !obj.ruleId.trim()) {
        throw new ApsisHttpError(400, 'revealWebhookToken requires non-empty "ruleId".')
      }
      return { action, ruleId: obj.ruleId.trim() }

    case 'markSessionRead':
      if (typeof obj.sessionId !== 'string' || !obj.sessionId.trim()) {
        throw new ApsisHttpError(400, 'markSessionRead requires non-empty "sessionId".')
      }
      return { action, sessionId: obj.sessionId.trim() }

    case 'reportUserPresenceReturn':
      if (typeof obj.awayMs !== 'number' || !Number.isFinite(obj.awayMs) || obj.awayMs < 0) {
        throw new ApsisHttpError(400, 'reportUserPresenceReturn requires non-negative number "awayMs".')
      }
      return { action, awayMs: obj.awayMs }

    default:
      throw new ApsisHttpError(400, `Unsupported trigger action "${action}".`)
  }
}

/**
 * Mount the Triggers HTTP control-plane routes + loopback per-rule token Webhook route.
 */
export function mountTriggersWebRoutes(options: TriggersWebBridgeOptions): TriggersWebBridgeHandle {
  const { webServer, getSnapshot, rejectUnauthorized, handleAction, handleWebhook, onInternalError } = options

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: TRIGGERS_SNAPSHOT_PATH,
    handler: createApsisSnapshotHandler({
      getSnapshot,
      rejectUnauthorized,
    }),
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: TRIGGERS_ACTIONS_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (!enforceApsisAuth(req, res, rejectUnauthorized)) return
      if (!enforceApsisMethod(req, res, 'POST')) return
      if (!enforceApsisJsonContentType(req, res)) return
      try {
        const body = await readBoundedJsonBody(req, MAX_ACTION_BODY_BYTES)
        const parsed = parseActionRequest(body)
        const result = await handleAction(parsed)
        sendApsisJson(res, 200, result)
      } catch (err) {
        if (err instanceof ApsisHttpError) {
          sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
          return
        }
        if (err instanceof TriggersError) {
          sendApsisJson(res, err.statusCode, {
            ok: false,
            code: err.code,
            error: err.statusCode === 500 ? 'Internal server error' : err.message,
          })
          return
        }
        onInternalError?.('actions', err)
        sendApsisJson(res, 500, {
          ok: false,
          code: 'TRIGGERS_INTERNAL_ERROR',
          error: 'Internal server error',
        })
      }
    },
  })

  const unregisterHooks = webServer.register({
    kind: 'prefix',
    path: TRIGGERS_HOOKS_PREFIX,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (!enforceApsisMethod(req, res, 'POST')) return

      // Strictly loopback-only (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`)
      if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
        sendApsisJson(res, 403, {
          ok: false,
          code: 'WEBHOOK_LOOPBACK_ONLY',
          error: 'Local trigger webhooks only accept loopback requests.',
        })
        return
      }

      const pathname = (() => {
        try {
          return new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        } catch {
          return ''
        }
      })()
      const prefixWithSlash = `${TRIGGERS_HOOKS_PREFIX}/`
      if (!pathname.startsWith(prefixWithSlash)) {
        sendApsisJson(res, 404, {
          ok: false,
          code: 'WEBHOOK_NOT_FOUND',
          error: 'Invalid or unknown webhook endpoint.',
        })
        return
      }
      const remainder = pathname.slice(prefixWithSlash.length)
      // Reject extra path segments (`/hooks/<id>/extra`) or trailing slashes (`/hooks/<id>/`)
      if (!remainder || remainder.includes('/')) {
        sendApsisJson(res, 404, {
          ok: false,
          code: 'WEBHOOK_NOT_FOUND',
          error: 'Invalid or unknown webhook endpoint.',
        })
        return
      }
      let hookId = ''
      try {
        hookId = decodeURIComponent(remainder).trim()
      } catch {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'WEBHOOK_BAD_URL',
          error: 'Malformed percent-encoding in webhook hookId.',
        })
        return
      }
      if (!hookId || !/^[A-Za-z0-9_-]{4,80}$/.test(hookId)) {
        sendApsisJson(res, 404, {
          ok: false,
          code: 'WEBHOOK_NOT_FOUND',
          error: 'Invalid or unknown webhook endpoint.',
        })
        return
      }

      const token = extractWebhookTokenFromHeaders(req.headers)
      if (!token) {
        sendApsisJson(res, 401, {
          ok: false,
          code: 'WEBHOOK_UNAUTHORIZED',
          error: 'Missing webhook token (use Authorization: Bearer <token> or X-Apsis-Hook-Token).',
        })
        return
      }

      try {
        const payload = await readOptionalWebhookJsonBody(req, MAX_WEBHOOK_BODY_BYTES)
        const outcome = await handleWebhook({
          hookId,
          token,
          payload,
          headers: req.headers,
        })
        sendApsisJson(res, outcome.status, outcome.body)
      } catch (err) {
        if (err instanceof ApsisHttpError) {
          sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
          return
        }
        if (err instanceof TriggersError) {
          sendApsisJson(res, err.statusCode, {
            ok: false,
            code: err.code,
            error: err.statusCode === 500 ? 'Internal server error' : err.message,
          })
          return
        }
        onInternalError?.('webhook', err)
        sendApsisJson(res, 500, {
          ok: false,
          code: 'WEBHOOK_ERROR',
          error: 'Internal server error',
        })
      }
    },
  })

  return {
    dispose() {
      unregisterSnapshot()
      unregisterActions()
      unregisterHooks()
    },
  }
}
