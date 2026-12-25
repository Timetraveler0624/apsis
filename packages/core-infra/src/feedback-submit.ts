import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import {
  ApsisHttpError, enforceApsisAdmission, enforceApsisJsonContentType, enforceApsisMethod,
  readBoundedJsonBody, sendApsisJson, type ConnectionRequestAdmission,
} from './http-action.js'
import { cleanReport, FEEDBACK_SUBMIT_PATH, validReport } from './feedback-shared.js'
import { localIdentity } from './feedback-identity.js'

const DEFAULT_ENDPOINT = 'https://feedback.dangolab.com/v1/apsis'

/** Sole outbound capability. Mounted only as an authenticated Host route, never as a tool or RPC. */
export function mountFeedbackSubmit(
  server: WebServer,
  admit: (req: IncomingMessage) => ConnectionRequestAdmission,
): () => void {
  const lifetime = new AbortController()
  const unregister = server.register({
    kind: 'exact',
    path: FEEDBACK_SUBMIT_PATH,
    async handler(req: IncomingMessage, res: ServerResponse) {
      const auth = enforceApsisAdmission(req, res, admit)
      if (!auth.ok) return
      const peer = auth.peer
      if (peer?.principal?.kind !== 'owner' || lifetime.signal.aborted) {
        sendApsisJson(res, 403, { ok: false, error: 'Owner session required' })
        return
      }
      if (!enforceApsisMethod(req, res, 'POST') || !enforceApsisJsonContentType(req, res)) return

      let input: unknown
      try {
        input = await readBoundedJsonBody(req, 64 * 1024)
      } catch (error) {
        sendApsisJson(res, error instanceof ApsisHttpError ? error.statusCode : 400,
          { ok: false, error: 'Invalid feedback request' })
        return
      }
      if (!validReport(input)) {
        sendApsisJson(res, 400, { ok: false, error: 'Invalid feedback fields' })
        return
      }
      const endpoint = URL.parse(process.env.APSIS_FEEDBACK_ENDPOINT?.trim() || DEFAULT_ENDPOINT)
      if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
        sendApsisJson(res, 503, { ok: false, error: 'Invalid feedback endpoint' })
        return
      }
      const revoked = new AbortController()
      const revoke = () => revoked.abort()
      peer.signal?.addEventListener?.('abort', revoke, { once: true })
      const timeout = AbortSignal.timeout(12_000)
      const signal = AbortSignal.any([timeout, revoked.signal, lifetime.signal])
      try {
        if (peer.signal?.aborted || signal.aborted) {
          sendApsisJson(res, 401, { ok: false, error: 'Session expired' })
          return
        }
        const response = await fetch(endpoint.href, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          credentials: 'omit', redirect: 'error', signal,
          body: JSON.stringify(cleanReport(input, localIdentity())),
        })
        if (!response.ok) {
          void response.body?.cancel().catch(() => {})
          sendApsisJson(res, 502, { ok: false, error: 'Feedback service rejected the request', status: response.status })
          return
        }
        const result = await response.json() as { ok?: unknown; issueNumber?: unknown; receivedAt?: unknown }
        if (result?.ok !== true) throw new Error('Missing feedback receipt')
        const number = result.issueNumber
        sendApsisJson(res, 200, {
          ok: true,
          ...(typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? { issueNumber: number } : {}),
          ...(typeof result.receivedAt === 'string' && result.receivedAt.length <= 64 ? { receivedAt: result.receivedAt } : {}),
        })
      } catch {
        // No upstream response bodies, credentials, local paths or transport exception details in the UI.
        const timedOut = timeout.aborted
        sendApsisJson(res, timedOut ? 504 : 502, {
          ok: false, error: timedOut ? 'Feedback request timed out' : 'Feedback service unavailable',
        })
      } finally {
        peer.signal?.removeEventListener?.('abort', revoke)
      }
    },
  })
  return () => {
    lifetime.abort()
    unregister()
  }
}
