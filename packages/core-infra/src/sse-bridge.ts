import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import {
  ApsisHttpError,
  enforceApsisAdmission,
  enforceApsisJsonContentType,
  enforceApsisMethod,
  readBoundedJsonBody,
  sendApsisJson,
  type ApsisAuthEnforcementResult,
  type ConnectionRequestAdmission,
} from './http-action.js'
import type {
  ApsisCoreInfraSnapshot,
  ApsisMultiplexSseFrame,
  MultiplexTopicEnvelope,
  UsageRecordsPage,
} from './types.js'

export const APSIS_MULTIPLEX_STREAM_PATH = '/api/apsis/stream'
export const APSIS_MULTIPLEX_SNAPSHOT_PATH = '/api/apsis/snapshot'
export const CORE_INFRA_SNAPSHOT_PATH = '/api/apsis/core-infra/snapshot'
export const CORE_INFRA_USAGE_RECORDS_PATH = '/api/apsis/core-infra/usage-records'
export const CORE_INFRA_COMPACTION_CLEAR_ERROR_PATH = '/api/apsis/core-infra/compaction/clear-error'
export const CORE_INFRA_LSP_AUTO_SNAPSHOT_PATH = '/api/apsis/lsp-auto/snapshot'

export interface ApsisStreamHub {
  /**
   * Register a topic producer onto the shared `/api/apsis/stream` multiplexed EventSource bus.
   * Returns an unregister disposer.
   */
  registerTopic<T>(topic: string, getSnapshot: () => T): () => void
  /** Mark `topic` dirty and broadcast its updated slice on the next throttled tick (`150ms`). */
  publishTopic(topic: string): void
}

export interface CoreInfraWebBridgeHandle extends ApsisStreamHub {
  dispose(): void
}

interface RegisteredTopic {
  revision: number
  getSnapshot: () => unknown
}

interface ActiveSseSubscriber {
  readonly res: ServerResponse
  readonly cleanup: () => void
}

export interface MountCoreInfraWebRoutesOptions {
  readonly webServer: WebServer
  readonly getCoreSnapshot: () => ApsisCoreInfraSnapshot
  readonly getUsageRecordsPage: (offset: number, limit: number) => UsageRecordsPage
  readonly clearCompactionError?: (sessionId: string) => boolean | void
  readonly getLspAutoSnapshot?: () => unknown | null
  readonly admitRequest?: (req: IncomingMessage) => ConnectionRequestAdmission
  readonly rejectUnauthorized?: (req: IncomingMessage) => number | undefined
  /** Stream push coalesce window in milliseconds. @default 150 */
  readonly throttleMs?: number
  /** Optional shared high-water revision map so revisions stay monotonic across topic or bridge re-registrations. */
  readonly topicRevisions?: Map<string, number>
}

/**
 * Mount the single multiplexed `/api/apsis/stream` SSE hub + JSON snapshot & paginated ledger routes.
 * Every request is gated through the Host `connection.admit(req)` fence (fail-closed) and active
 * SSE streams bind their lifecycle to the admitted `peer.signal`.
 */
export function mountCoreInfraWebRoutes(
  options: MountCoreInfraWebRoutesOptions,
): CoreInfraWebBridgeHandle {
  const {
    webServer,
    getCoreSnapshot,
    getUsageRecordsPage,
    clearCompactionError,
    getLspAutoSnapshot,
    admitRequest,
    rejectUnauthorized,
  } = options
  const throttleMs = Math.max(20, options.throttleMs ?? 150)

  const topics = new Map<string, RegisteredTopic>()
  const topicRevisionHighWater = options.topicRevisions ?? new Map<string, number>()
  const dirtyTopics = new Set<string>()
  const subscribers = new Set<ActiveSseSubscriber>()
  let throttleTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const resolvedAdmitRequest = (req: IncomingMessage): ConnectionRequestAdmission => {
    if (admitRequest) return admitRequest(req)
    if (rejectUnauthorized) {
      const status = rejectUnauthorized(req)
      return status === undefined ? { ok: true } : { ok: false, status }
    }
    return { ok: false, status: 503 }
  }

  const enforceAuth = (req: IncomingMessage, res: ServerResponse): ApsisAuthEnforcementResult =>
    enforceApsisAdmission(req, res, resolvedAdmitRequest)

  const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
    sendApsisJson(res, status, payload)
  }

  const endResponseSafe = (res: ServerResponse): void => {
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    } catch {
      // Ignore already-closed sockets
    }
  }

  const writeSseFrame = (sub: ActiveSseSubscriber, frame: ApsisMultiplexSseFrame): void => {
    if (sub.res.writableEnded || sub.res.destroyed) {
      sub.cleanup()
      return
    }
    try {
      sub.res.write(`data: ${JSON.stringify(frame)}\n\n`)
    } catch {
      sub.cleanup()
      endResponseSafe(sub.res)
    }
  }

  const safeReadTopic = (
    entry: RegisteredTopic,
  ): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string } => {
    try {
      return { ok: true, data: entry.getSnapshot() }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const buildTopicEnvelope = (entry: RegisteredTopic): MultiplexTopicEnvelope => {
    const read = safeReadTopic(entry)
    return read.ok
      ? { revision: entry.revision, data: read.data }
      : { revision: entry.revision, error: read.error }
  }

  const flushDirtyTopics = (): void => {
    throttleTimer = undefined
    if (disposed || subscribers.size === 0 || dirtyTopics.size === 0) {
      dirtyTopics.clear()
      return
    }

    const pending = [...dirtyTopics]
    dirtyTopics.clear()

    for (const topic of pending) {
      const entry = topics.get(topic)
      if (!entry) continue
      const read = safeReadTopic(entry)
      const frame: ApsisMultiplexSseFrame = read.ok
        ? {
            type: 'topic',
            topic,
            revision: entry.revision,
            data: read.data,
          }
        : {
            type: 'topic',
            topic,
            revision: entry.revision,
            error: read.error,
          }
      for (const sub of [...subscribers]) {
        writeSseFrame(sub, frame)
      }
    }
  }

  const scheduleFlush = (): void => {
    if (disposed || subscribers.size === 0) return
    if (throttleTimer !== undefined) return
    throttleTimer = setTimeout(flushDirtyTopics, throttleMs)
    throttleTimer.unref?.()
  }

  const registerTopic = <T>(topic: string, getSnapshot: () => T): (() => void) => {
    const nextRevision = (topicRevisionHighWater.get(topic) ?? 0) + 1
    topicRevisionHighWater.set(topic, nextRevision)
    topics.set(topic, { revision: nextRevision, getSnapshot })
    if (!disposed && subscribers.size > 0) {
      dirtyTopics.add(topic)
      scheduleFlush()
    }
    return () => {
      topics.delete(topic)
      dirtyTopics.delete(topic)
    }
  }

  const publishTopic = (topic: string): void => {
    const entry = topics.get(topic)
    if (!entry || disposed) return
    const nextRevision = Math.max(entry.revision, topicRevisionHighWater.get(topic) ?? 0) + 1
    entry.revision = nextRevision
    topicRevisionHighWater.set(topic, nextRevision)
    if (subscribers.size === 0) return
    dirtyTopics.add(topic)
    scheduleFlush()
  }

  // Register built-in `core-infra` topic immediately
  registerTopic('core-infra', getCoreSnapshot)

  const heartbeatInterval = setInterval(() => {
    for (const sub of [...subscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        sub.cleanup()
        continue
      }
      try {
        sub.res.write(': keepalive\n\n')
      } catch {
        sub.cleanup()
        endResponseSafe(sub.res)
      }
    }
  }, 20_000)
  heartbeatInterval.unref?.()

  const parseQueryParams = (req: IncomingMessage): URLSearchParams => {
    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      return parsed.searchParams
    } catch {
      return new URLSearchParams()
    }
  }

  const unregisterMultiplexStream = webServer.register({
    kind: 'exact',
    path: APSIS_MULTIPLEX_STREAM_PATH,
    handler(req, res) {
      const auth = enforceAuth(req, res)
      if (!auth.ok) return
      if (!enforceApsisMethod(req, res, 'GET')) return

      const peerSignal = auth.peer?.signal
      if (peerSignal?.aborted) {
        sendJson(res, 401, { ok: false, error: 'Authentication required' })
        return
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()

      let cleaned = false
      const cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        subscribers.delete(subscriber)
        req.removeListener?.('close', cleanup)
        res.removeListener?.('close', cleanup)
        peerSignal?.removeEventListener?.('abort', onPeerAbort)
      }

      const onPeerAbort = (): void => {
        cleanup()
        endResponseSafe(res)
      }

      const subscriber: ActiveSseSubscriber = { res, cleanup }
      subscribers.add(subscriber)
      req.once('close', cleanup)
      res.once('close', cleanup)

      if (peerSignal) {
        if (peerSignal.aborted) {
          onPeerAbort()
          return
        }
        peerSignal.addEventListener?.('abort', onPeerAbort, { once: true })
      }

      const baselineTopics: Record<string, MultiplexTopicEnvelope> = {}
      for (const [topicName, entry] of topics.entries()) {
        baselineTopics[topicName] = buildTopicEnvelope(entry)
      }

      if (cleaned || peerSignal?.aborted) {
        onPeerAbort()
        return
      }

      writeSseFrame(subscriber, {
        type: 'welcome',
        topics: baselineTopics,
      })
    },
  })

  const unregisterMultiplexSnapshot = webServer.register({
    kind: 'exact',
    path: APSIS_MULTIPLEX_SNAPSHOT_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res).ok) return
      if (!enforceApsisMethod(req, res, 'GET')) return
      const params = parseQueryParams(req)
      const singleTopic = params.get('topic')?.trim()
      if (singleTopic) {
        const entry = topics.get(singleTopic)
        if (!entry) {
          sendJson(res, 404, { error: `Unknown Apsis stream topic "${singleTopic}"` })
          return
        }
        const env = buildTopicEnvelope(entry)
        sendJson(res, env.error !== undefined ? 500 : 200, env)
        return
      }

      const out: Record<string, MultiplexTopicEnvelope> = {}
      for (const [topicName, entry] of topics.entries()) {
        out[topicName] = buildTopicEnvelope(entry)
      }
      sendJson(res, 200, { topics: out })
    },
  })

  const unregisterCoreSnapshot = webServer.register({
    kind: 'exact',
    path: CORE_INFRA_SNAPSHOT_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res).ok) return
      if (!enforceApsisMethod(req, res, 'GET')) return
      sendJson(res, 200, getCoreSnapshot())
    },
  })

  const unregisterUsageRecords = webServer.register({
    kind: 'exact',
    path: CORE_INFRA_USAGE_RECORDS_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res).ok) return
      if (!enforceApsisMethod(req, res, 'GET')) return
      const params = parseQueryParams(req)
      const offset = Number(params.get('offset') ?? '0') || 0
      const limit = Number(params.get('limit') ?? '50') || 50
      sendJson(res, 200, getUsageRecordsPage(offset, limit))
    },
  })

  const unregisterLspAutoSnapshot = webServer.register({
    kind: 'exact',
    path: CORE_INFRA_LSP_AUTO_SNAPSHOT_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res).ok) return
      if (!enforceApsisMethod(req, res, 'GET')) return
      const snapshot = getLspAutoSnapshot?.() ?? null
      sendJson(res, 200, { available: snapshot !== null, snapshot })
    },
  })

  const unregisterClearCompactionError = webServer.register({
    kind: 'exact',
    path: CORE_INFRA_COMPACTION_CLEAR_ERROR_PATH,
    handler(req, res) {
      void (async () => {
        if (!enforceAuth(req, res).ok) return
        if (!enforceApsisMethod(req, res, 'POST')) return
        if (!enforceApsisJsonContentType(req, res)) return
        try {
          const parsed = (await readBoundedJsonBody(req, 4096)) as { readonly sessionId?: unknown }
          const sid = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : ''
          if (!sid) {
            sendJson(res, 400, { ok: false, code: 'APSIS_BAD_REQUEST', error: 'sessionId is required' })
            return
          }
          if (!clearCompactionError) {
            sendJson(res, 503, { ok: false, code: 'APSIS_UNAVAILABLE', error: 'Compaction error clearing is unavailable' })
            return
          }
          const cleared = clearCompactionError(sid)
          sendJson(res, 200, { ok: true, cleared: cleared !== false })
        } catch (err) {
          if (err instanceof ApsisHttpError) {
            sendJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
            return
          }
          sendJson(res, 500, { ok: false, code: 'APSIS_INTERNAL_ERROR', error: 'Internal server error' })
        }
      })()
    },
  })

  return {
    registerTopic,
    publishTopic,
    dispose(): void {
      if (disposed) return
      disposed = true
      if (throttleTimer !== undefined) {
        clearTimeout(throttleTimer)
        throttleTimer = undefined
      }
      clearInterval(heartbeatInterval)
      for (const sub of [...subscribers]) {
        sub.cleanup()
        endResponseSafe(sub.res)
      }
      subscribers.clear()
      topics.clear()
      dirtyTopics.clear()
      unregisterMultiplexStream()
      unregisterMultiplexSnapshot()
      unregisterCoreSnapshot()
      unregisterUsageRecords()
      unregisterLspAutoSnapshot()
      unregisterClearCompactionError()
    },
  }
}
