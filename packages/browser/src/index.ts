/**
 * `@apsis-ai/browser` — Standalone, replaceable lazy-launch CDP browser host plugin.
 *
 * Mounts in `cordis.patch.yml` (`id: apsis-browser`), provides `ctx.apsisBrowser`,
 * serves 4 fail-closed auth-gated HTTP/SSE endpoints for optional live-preview UI,
 * and carries zero hard coupling to `@apsis-ai/ui-shell` or `@apsis-ai/core-infra`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { ApsisBrowserManager, type ApsisBrowserManagerDeps } from './manager.js'
import { sanitizeCdpErrorMessage } from './security.js'
import {
  BROWSER_API_PATHS,
  BROWSER_LOCALE_NS,
  type BrowserPluginConfig,
  type BrowserServiceApi,
  type BrowserUiActionRequest,
} from './types.js'

export * from './cdp-client.js'
export * from './chrome-discovery.js'
export * from './manager.js'
export * from './security.js'
export * from './types.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisBrowser: BrowserServiceApi
  }
}

declare module '@deepseek-ai/schemastery' {
  namespace Schemastery {
    interface Meta<T = any> {
      apsisUi?: {
        readonly group: string
        readonly order: number
        readonly advanced?: boolean
        readonly i18nKey: string
      }
    }
  }
}

export const name = 'apsis-browser'

const MAX_ACTION_BODY_BYTES = 64 * 1024

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

export const Config = z.object({
  dshHome: z.string().hidden(),
  enabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 10,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.enabled`,
    }),
  defaultHeadless: z
    .boolean()
    .default(true)
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 20,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.defaultHeadless`,
    }),
  idleTimeoutMinutes: z
    .number()
    .min(1)
    .max(240)
    .default(15)
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 30,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.idleTimeoutMinutes`,
    }),
  viewportWidth: z
    .number()
    .min(360)
    .max(3840)
    .default(1280)
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 40,
      advanced: true,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.viewportWidth`,
    }),
  viewportHeight: z
    .number()
    .min(320)
    .max(2160)
    .default(800)
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 50,
      advanced: true,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.viewportHeight`,
    }),
  executablePath: z
    .string()
    .default('')
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 60,
      advanced: true,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.executablePath`,
    }),
  customCdpUrl: z
    .string()
    .default('')
    .volatile()
    .extra('apsisUi', {
      group: 'browser',
      order: 70,
      advanced: true,
      i18nKey: `${BROWSER_LOCALE_NS}.fields.customCdpUrl`,
    }),
})

export interface Config {
  dshHome?: string
  enabled?: Volatile<boolean> | boolean
  defaultHeadless?: Volatile<boolean> | boolean
  idleTimeoutMinutes?: Volatile<number> | number
  viewportWidth?: Volatile<number> | number
  viewportHeight?: Volatile<number> | number
  executablePath?: Volatile<string> | string
  customCdpUrl?: Volatile<string> | string
}

export interface BrowserPeerLike {
  readonly signal?: AbortSignal
  readonly principal?: { readonly kind?: string }
}

export type BrowserPeerAdmission =
  | { readonly ok: true; readonly peer?: BrowserPeerLike }
  | { readonly ok: false; readonly status: number }

interface HostConnectionGate {
  admit?(req: IncomingMessage): { readonly peer?: BrowserPeerLike; readonly rejection?: number }
  requestRejection?(req: IncomingMessage): number | undefined
}

interface OptionalCoreInfraService {
  registerStreamTopic?<T>(topic: string, getSnapshot: () => T): () => void
  publishStreamTopic?(topic: string): void
}

export interface BrowserWebBridgeHandle {
  dispose(): void
}

class BrowserHttpError extends Error {
  readonly statusCode: number
  readonly code: string
  constructor(statusCode: number, message: string, code = 'BROWSER_HTTP_ERROR') {
    super(message)
    this.name = 'BrowserHttpError'
    this.statusCode = statusCode
    this.code = code
  }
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
  admitRequest: (req: IncomingMessage, routePeer?: BrowserPeerLike) => BrowserPeerAdmission,
  routePeer?: BrowserPeerLike,
): { readonly ok: true; readonly peer?: BrowserPeerLike } | { readonly ok: false } {
  let decision: BrowserPeerAdmission
  try {
    decision = admitRequest(req, routePeer)
  } catch {
    decision = { ok: false, status: 403 }
  }
  if (decision.ok) {
    const peer = decision.peer ?? routePeer
    if (peer?.signal?.aborted) {
      sendJson(res, 401, { ok: false, error: 'Authentication required' })
      return { ok: false }
    }
    if (peer?.principal?.kind !== undefined && peer.principal.kind !== 'owner') {
      sendJson(res, 403, { ok: false, error: 'Forbidden' })
      return { ok: false }
    }
    return peer ? { ok: true, peer } : { ok: true }
  }
  const status = decision.status
  const msg = status === 401 ? 'Authentication required' : status === 503 ? 'Service unavailable' : 'Forbidden'
  sendJson(res, status, { ok: false, error: msg })
  return { ok: false }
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

function readBoundedJsonBody(req: IncomingMessage, maxBytes = MAX_ACTION_BODY_BYTES): Promise<unknown> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.reject(new BrowserHttpError(413, 'Request payload too large.', 'BROWSER_PAYLOAD_TOO_LARGE'))
  }
  return new Promise((resolveBody, rejectBody) => {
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
        rejectBody(new BrowserHttpError(413, 'Request payload too large.', 'BROWSER_PAYLOAD_TOO_LARGE'))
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
        rejectBody(new BrowserHttpError(400, 'Empty JSON request body.', 'BROWSER_BAD_JSON'))
        return
      }
      try {
        resolveBody(JSON.parse(raw) as unknown)
      } catch {
        rejectBody(new BrowserHttpError(400, 'Malformed JSON request body.', 'BROWSER_BAD_JSON'))
      }
    }

    const onError = (err: Error): void => {
      if (done) return
      done = true
      cleanup()
      rejectBody(err)
    }

    const onAborted = (): void => {
      if (done) return
      done = true
      cleanup()
      rejectBody(new BrowserHttpError(400, 'Request aborted before completion.', 'BROWSER_ABORTED'))
    }

    const onClose = (): void => {
      if (done) return
      done = true
      cleanup()
      rejectBody(new BrowserHttpError(400, 'Connection closed prematurely.', 'BROWSER_ABORTED'))
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function parseUiActionRequest(raw: unknown): BrowserUiActionRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BrowserHttpError(400, 'Action payload must be a JSON object.', 'BROWSER_BAD_ACTION')
  }
  const obj = raw as Record<string, unknown>
  const action = obj.action
  if (typeof action !== 'string') {
    throw new BrowserHttpError(400, 'Missing string "action" field.', 'BROWSER_BAD_ACTION')
  }

  switch (action) {
    case 'popOutVisible':
    case 'handback':
    case 'close':
    case 'goBack':
    case 'goForward':
    case 'reload':
      return { action }

    case 'handoff':
      return {
        action,
        ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
      }

    case 'navigate':
      if (typeof obj.url !== 'string' || !obj.url.trim()) {
        throw new BrowserHttpError(400, 'navigate requires non-empty string "url".', 'BROWSER_BAD_ACTION')
      }
      return { action, url: obj.url }

    case 'selectTab':
    case 'closeTab':
      if (typeof obj.tabId !== 'string' || !obj.tabId.trim()) {
        throw new BrowserHttpError(400, `${action} requires non-empty string "tabId".`, 'BROWSER_BAD_ACTION')
      }
      return { action, tabId: obj.tabId.trim() }

    case 'newTab':
      return {
        action,
        ...(typeof obj.url === 'string' && obj.url.trim() ? { url: obj.url.trim() } : {}),
      }

    case 'clickAt': {
      if (typeof obj.x !== 'number' || !Number.isFinite(obj.x) || typeof obj.y !== 'number' || !Number.isFinite(obj.y)) {
        throw new BrowserHttpError(400, 'clickAt requires finite numeric "x" and "y".', 'BROWSER_BAD_ACTION')
      }
      const btn = obj.button
      if (btn !== undefined && btn !== 'left' && btn !== 'right' && btn !== 'middle') {
        throw new BrowserHttpError(400, 'clickAt "button" must be left, right, or middle.', 'BROWSER_BAD_ACTION')
      }
      const rawCount = obj.clickCount
      let clickCount: number | undefined
      if (rawCount !== undefined) {
        if (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 1 || rawCount > 3) {
          throw new BrowserHttpError(400, 'clickAt "clickCount" must be an integer between 1 and 3.', 'BROWSER_BAD_ACTION')
        }
        clickCount = rawCount
      }
      return {
        action,
        x: obj.x,
        y: obj.y,
        ...(btn ? { button: btn } : {}),
        ...(clickCount !== undefined ? { clickCount } : {}),
      }
    }

    case 'drag': {
      if (
        typeof obj.fromX !== 'number' ||
        !Number.isFinite(obj.fromX) ||
        typeof obj.fromY !== 'number' ||
        !Number.isFinite(obj.fromY) ||
        typeof obj.toX !== 'number' ||
        !Number.isFinite(obj.toX) ||
        typeof obj.toY !== 'number' ||
        !Number.isFinite(obj.toY)
      ) {
        throw new BrowserHttpError(400, 'drag requires finite numeric fromX, fromY, toX, toY.', 'BROWSER_BAD_ACTION')
      }
      return { action, fromX: obj.fromX, fromY: obj.fromY, toX: obj.toX, toY: obj.toY }
    }

    case 'scroll': {
      if (
        typeof obj.x !== 'number' ||
        !Number.isFinite(obj.x) ||
        typeof obj.y !== 'number' ||
        !Number.isFinite(obj.y) ||
        typeof obj.deltaX !== 'number' ||
        !Number.isFinite(obj.deltaX) ||
        typeof obj.deltaY !== 'number' ||
        !Number.isFinite(obj.deltaY)
      ) {
        throw new BrowserHttpError(400, 'scroll requires finite numeric x, y, deltaX, deltaY.', 'BROWSER_BAD_ACTION')
      }
      return { action, x: obj.x, y: obj.y, deltaX: obj.deltaX, deltaY: obj.deltaY }
    }

    case 'typeText':
      if (typeof obj.text !== 'string') {
        throw new BrowserHttpError(400, 'typeText requires string "text".', 'BROWSER_BAD_ACTION')
      }
      return { action, text: obj.text }

    case 'keyPress':
      if (typeof obj.key !== 'string' || !obj.key.trim()) {
        throw new BrowserHttpError(400, 'keyPress requires non-empty string "key".', 'BROWSER_BAD_ACTION')
      }
      return { action, key: obj.key.trim() }

    case 'testRemoteCdp':
      return {
        action,
        ...(typeof obj.cdpUrl === 'string' ? { cdpUrl: obj.cdpUrl } : {}),
      }

    default:
      throw new BrowserHttpError(400, `Unsupported browser UI action "${action}".`, 'BROWSER_UNKNOWN_ACTION')
  }
}

/**
 * Mount the 4 fail-closed auth-gated HTTP/SSE routes for `@apsis-ai/browser` onto `WebServer`.
 */
export function mountBrowserWebRoutes(options: {
  readonly webServer: WebServer
  readonly service: BrowserServiceApi
  readonly admitRequest?: (req: IncomingMessage, routePeer?: BrowserPeerLike) => BrowserPeerAdmission
  readonly rejectUnauthorized?: (req: IncomingMessage) => number | undefined
}): BrowserWebBridgeHandle {
  const { webServer, service } = options
  const admitRequest: (req: IncomingMessage, routePeer?: BrowserPeerLike) => BrowserPeerAdmission =
    options.admitRequest ??
    ((req, routePeer) => {
      if (typeof options.rejectUnauthorized !== 'function') {
        return { ok: false, status: 401 }
      }
      const status = options.rejectUnauthorized(req)
      if (status !== undefined) return { ok: false, status }
      return routePeer ? { ok: true, peer: routePeer } : { ok: true }
    })

  interface ActiveSseClient {
    readonly res: ServerResponse
    readonly cleanup: () => void
    readonly sendKeepalive: () => void
  }
  const activeSseResponses = new Set<ActiveSseClient>()

  const keepaliveTimer = setInterval(() => {
    for (const item of [...activeSseResponses]) {
      if (item.res.writableEnded || item.res.destroyed) {
        item.cleanup()
        continue
      }
      item.sendKeepalive()
    }
  }, 20_000)
  keepaliveTimer.unref?.()

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: BROWSER_API_PATHS.snapshot,
    handler(req, res) {
      if (!enforceAuth(req, res, admitRequest).ok) return
      if (!enforceMethod(req, res, 'GET')) return
      sendJson(res, 200, service.getSnapshot())
    },
  })

  const unregisterFrame = webServer.register({
    kind: 'exact',
    path: BROWSER_API_PATHS.frame,
    handler(req, res) {
      if (!enforceAuth(req, res, admitRequest).ok) return
      if (!enforceMethod(req, res, 'GET')) return
      const frame = service.getLatestFrame()
      if (!frame) {
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': frame.mime,
        'content-length': String(frame.data.byteLength),
        'cache-control': 'no-store',
        'x-apsis-frame-seq': String(frame.seq),
      })
      res.end(frame.data)
    },
  })

  const unregisterStream = webServer.register({
    kind: 'exact',
    path: BROWSER_API_PATHS.stream,
    handler(req, res) {
      const auth = enforceAuth(req, res, admitRequest)
      if (!auth.ok) return
      if (!enforceMethod(req, res, 'GET')) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()

      let cleaned = false
      let draining = false
      let pendingSnapshotPayload: string | null = null
      let pendingFramePayload: string | null = null
      let unsub: () => void = () => {}

      const peerSignal = auth.peer?.signal

      const cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        draining = false
        pendingSnapshotPayload = null
        pendingFramePayload = null
        activeSseResponses.delete(entry)
        res.removeListener('drain', onDrain)
        req.removeListener('close', cleanup)
        res.removeListener('close', cleanup)
        peerSignal?.removeEventListener('abort', onPeerAbort)
        unsub()
      }

      const onPeerAbort = (): void => {
        cleanup()
        try {
          if (!res.writableEnded && !res.destroyed) res.end()
        } catch {
          // Ignore already-closed socket
        }
      }

      const writeChunk = (payload: string): void => {
        if (cleaned || res.writableEnded || res.destroyed) {
          cleanup()
          return
        }
        try {
          const ok = res.write(payload)
          if (ok === false) {
            draining = true
            res.once('drain', onDrain)
          }
        } catch {
          cleanup()
        }
      }

      const onDrain = (): void => {
        if (cleaned || res.writableEnded || res.destroyed) {
          cleanup()
          return
        }
        draining = false
        if (pendingSnapshotPayload !== null) {
          const snap = pendingSnapshotPayload
          pendingSnapshotPayload = null
          writeChunk(snap)
          if (draining || cleaned) return
        }
        if (pendingFramePayload !== null) {
          const frame = pendingFramePayload
          pendingFramePayload = null
          writeChunk(frame)
        }
      }

      const entry: ActiveSseClient = {
        res,
        cleanup,
        sendKeepalive: () => {
          if (cleaned || draining || res.writableEnded || res.destroyed) return
          writeChunk(': keepalive\n\n')
        },
      }

      if (peerSignal) {
        if (peerSignal.aborted) {
          onPeerAbort()
          return
        }
        peerSignal.addEventListener('abort', onPeerAbort, { once: true })
      }

      activeSseResponses.add(entry)
      req.once('close', cleanup)
      res.once('close', cleanup)

      unsub = service.subscribeStream(event => {
        if (cleaned || res.writableEnded || res.destroyed) {
          cleanup()
          return
        }
        const payload = `data: ${JSON.stringify(event)}\n\n`
        if (draining) {
          // Coalesce while socket buffer is saturated: retain only the newest snapshot & newest frame
          if (event.type === 'snapshot') {
            pendingSnapshotPayload = payload
          } else {
            pendingFramePayload = payload
          }
          return
        }
        writeChunk(payload)
      })
    },
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: BROWSER_API_PATHS.actions,
    async handler(req, res) {
      if (!enforceAuth(req, res, admitRequest).ok) return
      if (!enforceMethod(req, res, 'POST')) return
      const ct = String(req.headers['content-type'] ?? '').trim()
      if (!/^application\/json(?:\s*;|$)/i.test(ct)) {
        sendJson(res, 415, {
          ok: false,
          error: 'Unsupported Media Type (expected Content-Type: application/json)',
        })
        return
      }
      try {
        const rawBody = await readBoundedJsonBody(req, MAX_ACTION_BODY_BYTES)
        const parsed = parseUiActionRequest(rawBody)
        const result = await service.executeUiAction(parsed)
        sendJson(res, 200, result)
      } catch (err) {
        if (err instanceof BrowserHttpError) {
          sendJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
          return
        }
        sendJson(res, 500, {
          ok: false,
          code: 'BROWSER_INTERNAL_ERROR',
          error: sanitizeCdpErrorMessage(err),
        })
      }
    },
  })

  return {
    dispose(): void {
      clearInterval(keepaliveTimer)
      for (const item of [...activeSseResponses]) {
        item.cleanup()
        try {
          if (!item.res.writableEnded && !item.res.destroyed) item.res.end()
        } catch {
          // Ignore already-closed stream
        }
      }
      unregisterSnapshot()
      unregisterFrame()
      unregisterStream()
      unregisterActions()
    },
  }
}

export function createApsisBrowserPluginManager(
  ctx: Context,
  config: Config = {},
  deps?: ApsisBrowserManagerDeps,
): ApsisBrowserManager {
  const resolveConfig = (): BrowserPluginConfig => ({
    enabled: Boolean(readVolatile(config.enabled, true)),
    defaultHeadless: Boolean(readVolatile(config.defaultHeadless, true)),
    idleTimeoutMinutes: Number(readVolatile(config.idleTimeoutMinutes, 15)),
    viewportWidth: Number(readVolatile(config.viewportWidth, 1280)),
    viewportHeight: Number(readVolatile(config.viewportHeight, 800)),
    executablePath: String(readVolatile(config.executablePath, '')).trim(),
    customCdpUrl: String(readVolatile(config.customCdpUrl, '')).trim(),
  })

  const dshHomeDir = config.dshHome?.trim() || dshHomePath()

  const getBlockedLocalPorts = (): readonly number[] => {
    const ports = new Set<number>()
    const ws = (ctx as unknown as { get?(k: string): WebServer | undefined }).get?.('webServer')
    if (typeof ws?.port === 'number' && Number.isInteger(ws.port) && ws.port > 0) {
      ports.add(ws.port)
    } else if (typeof ws?.getOrigin === 'function') {
      try {
        const u = new URL(ws.getOrigin())
        const p = u.port ? Number.parseInt(u.port, 10) : u.protocol === 'https:' ? 443 : 80
        if (Number.isInteger(p) && p > 0) ports.add(p)
      } catch {
        // WebServer not yet listening
      }
    }
    for (const envKey of ['APSIS_PORT', 'DSH_PORT']) {
      const raw = process.env[envKey]
      if (raw && /^\d+$/.test(raw.trim())) {
        const p = Number.parseInt(raw.trim(), 10)
        if (p > 0 && p <= 65535) ports.add(p)
      }
    }
    return [...ports]
  }

  const getCoreInfra = (): OptionalCoreInfraService | undefined =>
    (ctx as unknown as { get?(k: string): OptionalCoreInfraService | undefined }).get?.('apsisCoreInfra')

  return new ApsisBrowserManager({
    dshHomeDir,
    getConfig: resolveConfig,
    getBlockedLocalPorts,
    onStateChange: () => {
      getCoreInfra()?.publishStreamTopic?.('browser')
    },
    ...(deps ? { deps } : {}),
  })
}

export function apply(ctx: Context, config: Config = {}): void {
  const manager = createApsisBrowserPluginManager(ctx, config)
  let webBridge: BrowserWebBridgeHandle | undefined

  ctx.provide('apsisBrowser', manager)

  // Optionally publish lightweight status snapshot to shared `/api/apsis/stream` if `@apsis-ai/core-infra` is present
  ctx.inject(['apsisCoreInfra' as never], child => {
    const infra = (child as unknown as { apsisCoreInfra?: OptionalCoreInfraService }).apsisCoreInfra
    if (!infra?.registerStreamTopic) return
    child.effect(() => infra.registerStreamTopic!('browser', () => manager.getSnapshot()))
  })

  // React to volatile settings updates immediately (e.g. shutting down browser/screencast when `enabled` turns false)
  ctx.on('loader/volatile-update' as never, () => {
    manager.notifyConfigChanged()
  })

  // Mount 4 fail-closed auth-gated HTTP/SSE routes whenever `webServer` is active
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const admitRequest = (req: IncomingMessage, routePeer?: BrowserPeerLike): BrowserPeerAdmission => {
        const conn = (
          ctx as unknown as { get?(k: string): HostConnectionGate | undefined }
        ).get?.('connection')
        if (!conn) {
          return { ok: false, status: 401 }
        }
        const target =
          (conn as unknown as Record<symbol, HostConnectionGate | undefined>)[Symbol.for('cordis.original')] ??
          conn
        if (typeof target.admit === 'function') {
          const admitted = target.admit(req)
          if (typeof admitted.rejection === 'number') {
            return { ok: false, status: admitted.rejection }
          }
          const peer = admitted.peer ?? routePeer
          if (!peer || peer.signal?.aborted) {
            return { ok: false, status: 401 }
          }
          return { ok: true, peer }
        }
        if (typeof target.requestRejection === 'function') {
          const rejection = target.requestRejection(req)
          if (rejection !== undefined) {
            return { ok: false, status: rejection }
          }
          return routePeer ? { ok: true, peer: routePeer } : { ok: true }
        }
        return { ok: false, status: 401 }
      }

      webBridge = mountBrowserWebRoutes({
        webServer: child.webServer,
        service: manager,
        admitRequest,
      })
      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })

  ctx.effect(() => async () => {
    webBridge?.dispose()
    webBridge = undefined
    await manager.dispose()
  })
}

export default {
  name,
  Config,
  apply,
}
