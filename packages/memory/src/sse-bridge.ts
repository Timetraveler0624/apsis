import type { IncomingMessage } from 'node:http'
import {
  createApsisActionHandler,
  createApsisSnapshotHandler,
  DEFAULT_APSIS_ACTION_BODY_BYTES,
  type ApsisActionSchemaEntry,
} from '@apsis-ai/core-infra'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import type { ApsisMemorySnapshot, MemoryClientActionRequest } from './types.js'

export const MEMORY_SNAPSHOT_PATH = '/api/apsis/memory/snapshot'
export const MEMORY_ACTIONS_PATH = '/api/apsis/memory/actions'

export interface MemoryWebBridgeHandle {
  dispose(): void
}

const MEMORY_ACTION_SCHEMAS: Readonly<Record<string, z<unknown> | ApsisActionSchemaEntry>> = {
  set_session_mode: z.object({
    action: z.const('set_session_mode').required(),
    sessionId: z.string().required(),
    mode: z.union([z.const('write'), z.const('readonly'), z.const('incognito')]).required(),
  }),
  bind_session_agent: z.object({
    action: z.const('bind_session_agent').required(),
    sessionId: z.string().required(),
    agentId: z.string().required(),
  }),
  forget_item: z.object({
    action: z.const('forget_item').required(),
    itemId: z.string().required(),
    agentId: z.string(),
    scope: z.union([z.const('agent'), z.const('shared')]),
    sessionId: z.string(),
    reason: z.string(),
  }),
  list_session_items: z.object({
    action: z.const('list_session_items').required(),
    sessionId: z.string().required(),
    agentId: z.string(),
    includeInvalidated: z.boolean(),
  }),
  preview_delete_session: z.object({
    action: z.const('preview_delete_session').required(),
    sessionId: z.string().required(),
    agentId: z.string(),
  }),
  delete_session: z.object({
    action: z.const('delete_session').required(),
    sessionId: z.string().required(),
    agentId: z.string(),
    forbidLive: z.boolean(),
    activeSessionId: z.string(),
  }),
  propose_growth_draft: z.object({
    action: z.const('propose_growth_draft').required(),
    title: z.string().required(),
    proposedContent: z.string().required(),
    summary: z.string(),
    targetRelPath: z.string(),
    agentId: z.string(),
    sessionId: z.string(),
  }),
  review_growth_proposal: z.object({
    action: z.const('review_growth_proposal').required(),
    proposalId: z.string().required(),
    decision: z.union([z.const('accept'), z.const('reject')]).required(),
    feedback: z.string(),
    targetRelPath: z.string(),
    agentId: z.string(),
    sessionId: z.string(),
  }),
  rollback_persona_version: z.object({
    action: z.const('rollback_persona_version').required(),
    versionId: z.string().required(),
    agentId: z.string(),
  }),
  add_quick_note: z.object({
    action: z.const('add_quick_note').required(),
    text: z.string().required(),
    agentId: z.string(),
    sessionId: z.string(),
  }),
  run_dreaming: z.object({
    action: z.const('run_dreaming').required(),
    agentId: z.string(),
  }),
  preview_historical_sessions: z.object({
    action: z.const('preview_historical_sessions').required(),
    agentId: z.string(),
    cursor: z.string(),
    limit: z.number().min(1),
  }),
  consolidate_historical_sessions: z.object({
    action: z.const('consolidate_historical_sessions').required(),
    agentId: z.string(),
    sessionIds: z.array(z.string()),
    maxSessions: z.number().min(1),
  }),
  list_memory_items: z.object({
    action: z.const('list_memory_items').required(),
    agentId: z.string(),
    scope: z.union([z.const('agent'), z.const('shared')]),
    category: z.union([
      z.const('facts_and_prefs'),
      z.const('experiences'),
      z.const('observations'),
      z.const('shared_facts'),
      z.const('passersby'),
    ]),
    includeInvalidated: z.boolean(),
    includeArchived: z.boolean(),
    offset: z.number().min(0),
    limit: z.number().min(1),
  }),
  search_memory: z.object({
    action: z.const('search_memory').required(),
    query: z.string().required(),
    agentId: z.string(),
    limit: z.number().min(1),
    includeShared: z.boolean(),
    includeInvalidated: z.boolean(),
    bypassGreetingShortCircuit: z.boolean(),
  }),
  remember_item: z.object({
    action: z.const('remember_item').required(),
    text: z.string().required(),
    category: z.union([
      z.const('facts_and_prefs'),
      z.const('experiences'),
      z.const('observations'),
      z.const('shared_facts'),
    ]),
    agentId: z.string(),
    supersedesItemId: z.string(),
    pinned: z.boolean(),
  }),
  update_memory_item: z.object({
    action: z.const('update_memory_item').required(),
    itemId: z.string().required(),
    text: z.string().required(),
    agentId: z.string(),
    scope: z.union([z.const('agent'), z.const('shared')]),
    expectedFileMtimeMs: z.number().min(0),
    expectedFileSha256: z.string(),
    pinned: z.boolean(),
  }),
  list_memory_files: z.object({
    action: z.const('list_memory_files').required(),
    agentId: z.string(),
  }),
  read_memory_file: z.object({
    action: z.const('read_memory_file').required(),
    relPath: z.string().required(),
    agentId: z.string(),
  }),
  list_tombstones: z.object({
    action: z.const('list_tombstones').required(),
    agentId: z.string(),
    scope: z.union([z.const('agent'), z.const('shared')]),
    limit: z.number().min(1),
  }),
  list_growth_proposals: z.object({
    action: z.const('list_growth_proposals').required(),
    agentId: z.string(),
    status: z.union([
      z.const('all'),
      z.const('pending'),
      z.const('accepted'),
      z.const('rejected'),
    ]),
  }),
  evaluate_growth_proposal: z.object({
    action: z.const('evaluate_growth_proposal').required(),
    proposalId: z.string().required(),
    agentId: z.string(),
  }),
  list_persona_versions: z.object({
    action: z.const('list_persona_versions').required(),
    agentId: z.string(),
  }),
  read_diagnostic_traces: z.object({
    action: z.const('read_diagnostic_traces').required(),
    agentId: z.string(),
    sessionId: z.string(),
    kind: z.union([
      z.const('recall'),
      z.const('dreaming'),
      z.const('governance'),
      z.const('error'),
    ]),
    limit: z.number().min(1),
  }),
  clear_last_error: z.object({
    action: z.const('clear_last_error').required(),
  }),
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
  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: MEMORY_SNAPSHOT_PATH,
    handler: createApsisSnapshotHandler({
      rejectUnauthorized,
      getSnapshot: () => getSnapshot(),
    }),
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: MEMORY_ACTIONS_PATH,
    handler: createApsisActionHandler<MemoryClientActionRequest>({
      rejectUnauthorized,
      maxBodyBytes: DEFAULT_APSIS_ACTION_BODY_BYTES,
      actionSchemas: MEMORY_ACTION_SCHEMAS,
      async dispatch(payload) {
        if (!dispatchAction) {
          throw Object.assign(new Error('Memory action dispatcher not configured'), {
            statusCode: 501,
            code: 'APSIS_MEMORY_NOT_IMPLEMENTED',
          })
        }
        return dispatchAction(payload)
      },
      mapError(err) {
        const code = (err as { code?: string; statusCode?: number } | undefined)?.code
        const rawStatus = (err as { statusCode?: number } | undefined)?.statusCode
        const explicitStatus =
          typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
            ? rawStatus
            : undefined
        const status =
          explicitStatus ??
          (code === 'APSIS_MEMORY_SESSION_MODE_LOCKED' ||
          code === 'APSIS_MEMORY_CONFLICT' ||
          code === 'APSIS_MEMORY_CAS_CONFLICT' ||
          code === 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN'
            ? 409
            : code === 'APSIS_MEMORY_PERMISSION_DENIED'
              ? 403
              : code === 'APSIS_MEMORY_NOT_FOUND'
                ? 404
                : code === 'APSIS_MEMORY_BAD_REQUEST'
                  ? 400
                  : undefined)
        if (status === undefined) return undefined
        return {
          status,
          ...(code ? { code } : {}),
          message: err instanceof Error ? err.message : String(err),
        }
      },
    }),
  })

  return {
    dispose(): void {
      unregisterSnapshot()
      unregisterActions()
    },
  }
}
