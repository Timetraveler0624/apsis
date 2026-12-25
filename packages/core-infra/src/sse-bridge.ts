import { randomUUID } from 'node:crypto'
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
  readonly instanceId: string
  dispose(): void
}

interface RegisteredTopic {
  readonly producerId: string
  revision: number
  getSnapshot: () => unknown
}

interface PendingTopicRemoval {
  readonly producerId: string
}

interface ActiveSseSubscriber {
  readonly res: ServerResponse
  readonly cleanup: () => void
  readonly pendingTopics: Map<string, string>
  draining: boolean
  drainTimer?: ReturnType<typeof setTimeout>
  readonly onDrain: () => void
}

const DEFAULT_SSE_DRAIN_TIMEOUT_MS = 30_000
const DEFAULT_SSE_MAX_PENDING_BYTES = 4 * 1024 * 1024
const KEEPALIVE_PAYLOAD = ': keepalive\n\n'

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
  /** Stable identifier for this bridge/host instance so browsers reset revision watermarks on host restart (`C05`). */
  readonly instanceId?: string
  /** Maximum time a backpressured subscriber may remain stalled before disconnect (`C01`). @default 30000 */
  readonly drainTimeoutMs?: number
  /** Maximum buffered pending bytes per backpressured subscriber before disconnect (`C01`). @default 4194304 */
  readonly maxPendingBytes?: number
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
  const instanceId = options.instanceId?.trim() || `ci_${randomUUID()}`
  const drainTimeoutMs = Math.max(50, options.drainTimeoutMs ?? DEFAULT_SSE_DRAIN_TIMEOUT_MS)
  const maxPendingBytes = Math.max(1024, options.maxPendingBytes ?? DEFAULT_SSE_MAX_PENDING_BYTES)

  const topics = new Map<string, RegisteredTopic>()
  const topicRevisionHighWater = options.topicRevisions ?? new Map<string, number>()
  const dirtyTopics = new Set<string>()
  const pendingRemovals = new Map<string, PendingTopicRemoval>()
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

  const serializeSseFrame = (frame: ApsisMultiplexSseFrame): string =>
    `data: ${JSON.stringify(frame)}\n\n`

  const computePendingBytes = (sub: ActiveSseSubscriber): number => {
    let total = 0
    for (const chunk of sub.pendingTopics.values()) {
      total += Buffer.byteLength(chunk, 'utf8')
    }
    return total
  }

  const armDrainWatcher = (sub: ActiveSseSubscriber): void => {
    sub.draining = true
    if (sub.drainTimer !== undefined) {
      clearTimeout(sub.drainTimer)
    }
    sub.drainTimer = setTimeout(() => {
      sub.drainTimer = undefined
      sub.cleanup()
      endResponseSafe(sub.res)
    }, drainTimeoutMs)
    sub.drainTimer.unref?.()
    sub.res.once?.('drain', sub.onDrain)
  }

  const flushSubscriberPending = (sub: ActiveSseSubscriber): void => {
    if (sub.res.writableEnded || sub.res.destroyed) {
      sub.cleanup()
      return
    }
    while (sub.pendingTopics.size > 0) {
      const firstEntry = sub.pendingTopics.entries().next().value as [string, string] | undefined
      if (!firstEntry) break
      const [topicKey, payload] = firstEntry
      sub.pendingTopics.delete(topicKey)
      let ok: boolean | undefined
      try {
        ok = sub.res.write(payload)
      } catch {
        sub.cleanup()
        endResponseSafe(sub.res)
        return
      }
      if (ok === false) {
        armDrainWatcher(sub)
        return
      }
    }
  }

  const writeSerializedPayload = (
    sub: ActiveSseSubscriber,
    topicKey: string,
    payload: string,
    options?: { readonly dropIfBackpressured?: boolean },
  ): void => {
    if (sub.res.writableEnded || sub.res.destroyed) {
      sub.cleanup()
      return
    }
    if (sub.draining) {
      if (options?.dropIfBackpressured) return
      // Keep only the latest serialized snapshot per topic while backpressured (`C01`).
      sub.pendingTopics.delete(topicKey)
      sub.pendingTopics.set(topicKey, payload)
      if (computePendingBytes(sub) > maxPendingBytes) {
        sub.cleanup()
        endResponseSafe(sub.res)
      }
      return
    }
    let ok: boolean | undefined
    try {
      ok = sub.res.write(payload)
    } catch {
      sub.cleanup()
      endResponseSafe(sub.res)
      return
    }
    if (ok === false) {
      armDrainWatcher(sub)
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
      ? { revision: entry.revision, producerId: entry.producerId, data: read.data }
      : { revision: entry.revision, producerId: entry.producerId, error: read.error }
  }

  const flushDirtyTopics = (): void => {
    throttleTimer = undefined
    if (disposed || subscribers.size === 0 || (dirtyTopics.size === 0 && pendingRemovals.size === 0)) {
      dirtyTopics.clear()
      pendingRemovals.clear()
      return
    }

    const pendingDirty = [...dirtyTopics]
    dirtyTopics.clear()
    const removals = [...pendingRemovals.entries()]
    pendingRemovals.clear()

    for (const [topic, removal] of removals) {
      // Skip if the topic was re-registered before flush ran
      if (topics.has(topic)) continue
      const removalRevision = (topicRevisionHighWater.get(topic) ?? 0) + 1
      topicRevisionHighWater.set(topic, removalRevision)
      const frame: ApsisMultiplexSseFrame = {
        type: 'topic-removed',
        instanceId,
        producerId: removal.producerId,
        topic,
        revision: removalRevision,
      }
      let serialized: string
      try {
        serialized = serializeSseFrame(frame)
      } catch {
        continue
      }
      for (const sub of [...subscribers]) {
        writeSerializedPayload(sub, topic, serialized)
      }
    }

    for (const topic of pendingDirty) {
      const entry = topics.get(topic)
      if (!entry) continue
      const read = safeReadTopic(entry)
      const frame: ApsisMultiplexSseFrame = read.ok
        ? {
            type: 'topic',
            instanceId,
            producerId: entry.producerId,
            topic,
            revision: entry.revision,
            data: read.data,
          }
        : {
            type: 'topic',
            instanceId,
            producerId: entry.producerId,
            topic,
            revision: entry.revision,
            error: read.error,
          }
      let serialized: string
      try {
        serialized = serializeSseFrame(frame)
      } catch (err) {
        // Fallback error frame if snapshot contains an unserializable value (e.g. BigInt)
        serialized = serializeSseFrame({
          type: 'topic',
          instanceId,
          producerId: entry.producerId,
          topic,
          revision: entry.revision,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      for (const sub of [...subscribers]) {
        writeSerializedPayload(sub, topic, serialized)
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
    pendingRemovals.delete(topic)
    const nextRevision = (topicRevisionHighWater.get(topic) ?? 0) + 1
    topicRevisionHighWater.set(topic, nextRevision)
    const entry: RegisteredTopic = {
      producerId: `tp_${randomUUID().slice(0, 12)}`,
      revision: nextRevision,
      getSnapshot,
    }
    topics.set(topic, entry)
    if (!disposed && subscribers.size > 0) {
      dirtyTopics.add(topic)
      scheduleFlush()
    }
    return () => {
      if (topics.get(topic) !== entry) return
      topics.delete(topic)
      dirtyTopics.delete(topic)
      if (!disposed && subscribers.size > 0) {
        pendingRemovals.set(topic, { producerId: entry.producerId })
        scheduleFlush()
      }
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
      writeSerializedPayload(sub, '__keepalive__', KEEPALIVE_PAYLOAD, {
        dropIfBackpressured: true,
      })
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
        if (subscriber.drainTimer !== undefined) {
          clearTimeout(subscriber.drainTimer)
          subscriber.drainTimer = undefined
        }
        subscriber.draining = false
        subscriber.pendingTopics.clear()
        req.removeListener?.('close', cleanup)
        res.removeListener?.('close', cleanup)
        res.removeListener?.('drain', onDrain)
        peerSignal?.removeEventListener?.('abort', onPeerAbort)
      }

      const onPeerAbort = (): void => {
        cleanup()
        endResponseSafe(res)
      }

      const onDrain = (): void => {
        if (cleaned) return
        if (subscriber.drainTimer !== undefined) {
          clearTimeout(subscriber.drainTimer)
          subscriber.drainTimer = undefined
        }
        subscriber.draining = false
        flushSubscriberPending(subscriber)
      }

      const subscriber: ActiveSseSubscriber = {
        res,
        cleanup,
        pendingTopics: new Map<string, string>(),
        draining: false,
        onDrain,
      }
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

      let welcomeSerialized: string
      try {
        welcomeSerialized = serializeSseFrame({
          type: 'welcome',
          instanceId,
          topics: baselineTopics,
        })
      } catch {
        cleanup()
        endResponseSafe(res)
        return
      }

      writeSerializedPayload(subscriber, '__welcome__', welcomeSerialized)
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
          sendJson(res, 404, { instanceId, error: `Unknown Apsis stream topic "${singleTopic}"` })
          return
        }
        const env = buildTopicEnvelope(entry)
        sendJson(res, env.error !== undefined ? 500 : 200, { ...env, instanceId })
        return
      }

      const out: Record<string, MultiplexTopicEnvelope> = {}
      for (const [topicName, entry] of topics.entries()) {
        out[topicName] = buildTopicEnvelope(entry)
      }
      sendJson(res, 200, { instanceId, topics: out })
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
    instanceId,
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
      pendingRemovals.clear()
      unregisterMultiplexStream()
      unregisterMultiplexSnapshot()
      unregisterCoreSnapshot()
      unregisterUsageRecords()
      unregisterLspAutoSnapshot()
      unregisterClearCompactionError()
    },
  }
}
