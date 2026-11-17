import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { ApsisCoreInfraSnapshot, ApsisCoreInfraSseFrame } from './types.js'

export const CORE_INFRA_SNAPSHOT_PATH = '/api/apsis/core-infra/snapshot'
export const CORE_INFRA_STREAM_PATH = '/api/apsis/core-infra/stream'

export interface CoreInfraSseBridgeHandle {
  broadcast(): void
  dispose(): void
}

/**
 * Mount authenticated JSON snapshot + SSE real-time push routes onto DSH `ctx.webServer`.
 * Every request is gated through the Host `connection.requestRejection(req)` fence (fail-closed).
 */
export function mountCoreInfraWebRoutes(
  webServer: WebServer,
  getSnapshot: () => ApsisCoreInfraSnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
): CoreInfraSseBridgeHandle {
  const subscribers = new Set<ServerResponse>()
  let throttleTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const enforceAuth = (req: IncomingMessage, res: ServerResponse): boolean => {
    let status: number | undefined
    try {
      status = rejectUnauthorized(req)
    } catch {
      status = 403
    }
    if (status === undefined) return true
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify({ error: status === 401 ? 'Authentication required' : 'Forbidden' }))
    return false
  }

  const writeSseFrame = (res: ServerResponse, frame: ApsisCoreInfraSseFrame): void => {
    if (res.writableEnded || res.destroyed) {
      subscribers.delete(res)
      return
    }
    res.write(`data: ${JSON.stringify(frame)}\n\n`)
  }

  const flushBroadcast = (): void => {
    throttleTimer = undefined
    if (disposed || subscribers.size === 0) return
    const frame: ApsisCoreInfraSseFrame = {
      type: 'changed',
      snapshot: getSnapshot(),
    }
    for (const res of subscribers) {
      writeSseFrame(res, frame)
    }
  }

  const heartbeatInterval = setInterval(() => {
    for (const res of subscribers) {
      if (res.writableEnded || res.destroyed) {
        subscribers.delete(res)
        continue
      }
      res.write(': keepalive\n\n')
    }
  }, 20_000)
  heartbeatInterval.unref?.()

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: CORE_INFRA_SNAPSHOT_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res)) return
      const body = JSON.stringify(getSnapshot())
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(body)
    },
  })

  const unregisterStream = webServer.register({
    kind: 'exact',
    path: CORE_INFRA_STREAM_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res)) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()

      subscribers.add(res)
      writeSseFrame(res, {
        type: 'baseline',
        snapshot: getSnapshot(),
      })

      const cleanup = (): void => {
        subscribers.delete(res)
      }
      req.once('close', cleanup)
      res.once('close', cleanup)
    },
  })

  return {
    broadcast(): void {
      if (disposed || subscribers.size === 0) return
      if (throttleTimer !== undefined) return
      throttleTimer = setTimeout(flushBroadcast, 25)
      throttleTimer.unref?.()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      if (throttleTimer !== undefined) {
        clearTimeout(throttleTimer)
        throttleTimer = undefined
      }
      clearInterval(heartbeatInterval)
      for (const res of subscribers) {
        try {
          res.end()
        } catch {
          // Ignore already-closed sockets
        }
      }
      subscribers.clear()
      unregisterSnapshot()
      unregisterStream()
    },
  }
}
