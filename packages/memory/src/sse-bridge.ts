import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { ApsisMemorySnapshot } from './types.js'

export const MEMORY_SNAPSHOT_PATH = '/api/apsis/memory/snapshot'

export interface MemoryWebBridgeHandle {
  dispose(): void
}

/**
 * Mount the authenticated standalone JSON snapshot endpoint (`/api/apsis/memory/snapshot`).
 * Real-time push is multiplexed over `@apsis-ai/core-infra`'s single `/api/apsis/stream` (`topic: 'memory'`)
 * so `@apsis-ai/memory` never consumes a separate browser `EventSource` connection (`Target 4.4`).
 */
export function mountMemoryWebRoutes(
  webServer: WebServer,
  getSnapshot: () => ApsisMemorySnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
): MemoryWebBridgeHandle {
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

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: MEMORY_SNAPSHOT_PATH,
    handler(req, res) {
      if (!enforceAuth(req, res)) return
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(getSnapshot()))
    },
  })

  return {
    dispose(): void {
      unregisterSnapshot()
    },
  }
}
