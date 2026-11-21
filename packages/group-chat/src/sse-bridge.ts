import type { IncomingMessage } from 'node:http'
import {
  ApsisHttpError,
  createApsisActionHandler,
  createApsisSnapshotHandler,
  type ApsisActionSchemaEntry,
} from '@apsis-ai/core-infra'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import {
  GroupChatError,
  type ApsisGroupChatSnapshot,
  type GroupChatClientActionRequest,
} from './types.js'

export const GROUP_CHAT_SNAPSHOT_PATH = '/api/apsis/groups/snapshot'
export const GROUP_CHAT_ACTIONS_PATH = '/api/apsis/groups/actions'

const MAX_ACTION_BODY_BYTES = 256 * 1024

export interface GroupChatWebBridgeHandle {
  dispose(): void
}

const routingModeOptionalSchema = z.union([
  z.const('mention_and_judge'),
  z.const('mention_only'),
  z.const('round_robin'),
  z.const(undefined),
])

const GROUP_CHAT_ACTION_SCHEMAS: Readonly<Record<string, ApsisActionSchemaEntry>> = {
  create_group: {
    schema: z.object({
      action: z.const('create_group').required(),
      title: z.string(),
      memberAgentIds: z.array(z.string()).required(),
      maxRelayHops: z.number(),
      routingMode: routingModeOptionalSchema,
      cwd: z.string(),
    }),
  },
  update_roster: {
    schema: z.object({
      action: z.const('update_roster').required(),
      sessionId: z.string().required(),
      title: z.string(),
      memberAgentIds: z.array(z.string()),
      maxRelayHops: z.number(),
      routingMode: routingModeOptionalSchema,
    }),
  },
  send_message: {
    schema: z.object({
      action: z.const('send_message').required(),
      sessionId: z.string().required(),
      text: z.string().required(),
    }),
  },
  stop_relay: {
    schema: z.object({
      action: z.const('stop_relay').required(),
      sessionId: z.string().required(),
      abortActiveStream: z.boolean(),
    }),
  },
  compact_group: {
    schema: z.object({
      action: z.const('compact_group').required(),
      sessionId: z.string().required(),
      keepRecentMessages: z.number(),
    }),
  },
  get_speakers: {
    schema: z.object({
      action: z.const('get_speakers').required(),
      sessionId: z.string().required(),
      messageIds: z.array(z.string()),
      sinceTurn: z.number(),
    }),
  },
}

export function mountGroupChatWebRoutes(
  webServer: WebServer,
  getSnapshot: (req: IncomingMessage) => ApsisGroupChatSnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  dispatchAction: (payload: GroupChatClientActionRequest) => Promise<unknown>,
  onInternalError?: (err: unknown) => void,
): GroupChatWebBridgeHandle {
  const snapshotHandler = createApsisSnapshotHandler({
    rejectUnauthorized,
    getSnapshot,
    ...(onInternalError ? { onInternalError } : {}),
  })

  const actionHandler = createApsisActionHandler<GroupChatClientActionRequest>({
    rejectUnauthorized,
    maxBodyBytes: MAX_ACTION_BODY_BYTES,
    actionSchemas: GROUP_CHAT_ACTION_SCHEMAS,
    dispatch: payload => dispatchAction(payload),
    mapError: err => {
      if (err instanceof ApsisHttpError) {
        return { status: err.statusCode, code: err.code, message: err.message }
      }
      if (err instanceof GroupChatError) {
        return { status: err.statusCode, code: err.code, message: err.message }
      }
      const rawCode = (err as { code?: unknown } | undefined)?.code
      const code = typeof rawCode === 'string' ? rawCode : undefined
      if (code === 'APSIS_GROUP_NOT_FOUND') {
        return { status: 404, code, message: err instanceof Error ? err.message : String(err) }
      }
      if (code === 'APSIS_GROUP_NOT_LOADED') {
        return { status: 409, code, message: err instanceof Error ? err.message : String(err) }
      }
      if (code === 'APSIS_GROUP_BAD_REQUEST') {
        return { status: 400, code, message: err instanceof Error ? err.message : String(err) }
      }
      return undefined
    },
    ...(onInternalError ? { onInternalError } : {}),
  })

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: GROUP_CHAT_SNAPSHOT_PATH,
    handler(req, res) {
      void snapshotHandler(req, res)
    },
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: GROUP_CHAT_ACTIONS_PATH,
    handler(req, res) {
      void actionHandler(req, res)
    },
  })

  return {
    dispose(): void {
      unregisterSnapshot()
      unregisterActions()
    },
  }
}
