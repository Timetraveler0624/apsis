import type { IncomingMessage } from 'node:http'
import {
  ApsisHttpError,
  createApsisActionHandler,
  createApsisSnapshotHandler,
  type ApsisActionSchemaEntry,
} from '@apsis-ai/core-infra'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { AgentProfileError } from './store.js'
import type { AgentProfileClientActionRequest, ApsisAgentProfileSnapshot } from './types.js'

export const AGENT_PROFILE_SNAPSHOT_PATH = '/api/apsis/agents/snapshot'
export const AGENT_PROFILE_ACTIONS_PATH = '/api/apsis/agents/actions'

const MAX_ACTION_BODY_BYTES = 256 * 1024

export interface AgentProfileWebBridgeHandle {
  dispose(): void
}

const personaSourceSchema = z.union([
  z.object({
    kind: z.const('managed').required(),
    relPath: z.string().required(),
  }),
  z.object({
    kind: z.const('external').required(),
    filePath: z.string().required(),
  }),
])

const modelRouteSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
})

const skillFilterSchema = z.object({
  chatAllowedSkills: z.array(z.string()),
  blockedSkills: z.array(z.string()),
})

const createProfileInputSchema = z.object({
  agentId: z.string().required(),
  displayName: z.string().required(),
  avatar: z.string(),
  accentColor: z.string(),
  bio: z.string(),
  personaSource: z.union([personaSourceSchema, z.const(undefined)]),
  initialPersonaContent: z.string(),
  primaryModel: z.union([modelRouteSchema, z.const(null), z.const(undefined)]),
  defaultWorkspace: z.union([z.string(), z.const(null), z.const(undefined)]),
  defaultMode: z.union([z.const('chat'), z.const('task'), z.const(undefined)]),
  skillFilter: z.union([skillFilterSchema, z.const(undefined)]),
})

const updateProfilePatchSchema = z.object({
  displayName: z.string(),
  avatar: z.union([z.string(), z.const(null), z.const(undefined)]),
  accentColor: z.string(),
  bio: z.string(),
  personaSource: z.union([personaSourceSchema, z.const(undefined)]),
  primaryModel: z.union([modelRouteSchema, z.const(null), z.const(undefined)]),
  defaultWorkspace: z.union([z.string(), z.const(null), z.const(undefined)]),
  defaultMode: z.union([z.const('chat'), z.const('task'), z.const(undefined)]),
  skillFilter: z.union([skillFilterSchema, z.const(null), z.const(undefined)]),
})

const AGENT_PROFILE_ACTION_SCHEMAS: Readonly<Record<string, ApsisActionSchemaEntry>> = {
  list_profiles: {
    schema: z.object({ action: z.const('list_profiles').required() }),
  },
  get_profile: {
    schema: z.object({
      action: z.const('get_profile').required(),
      agentId: z.string().required(),
      includePersonaContent: z.boolean(),
    }),
  },
  create_profile: {
    schema: z.object({
      action: z.const('create_profile').required(),
      input: createProfileInputSchema.required(),
    }),
    allowNullPaths: ['input.primaryModel', 'input.defaultWorkspace'],
  },
  update_profile: {
    schema: z.object({
      action: z.const('update_profile').required(),
      agentId: z.string().required(),
      patch: updateProfilePatchSchema.required(),
    }),
    allowNullPaths: [
      'patch.avatar',
      'patch.primaryModel',
      'patch.defaultWorkspace',
      'patch.skillFilter',
    ],
  },
  delete_profile: {
    schema: z.object({
      action: z.const('delete_profile').required(),
      agentId: z.string().required(),
    }),
  },
  set_active_agent: {
    schema: z.object({
      action: z.const('set_active_agent').required(),
      agentId: z.string().required(),
    }),
  },
  write_managed_persona: {
    schema: z.object({
      action: z.const('write_managed_persona').required(),
      agentId: z.string().required(),
      content: z.string().required(),
    }),
  },
  link_external_persona: {
    schema: z.object({
      action: z.const('link_external_persona').required(),
      agentId: z.string().required(),
      filePath: z.string().required(),
    }),
  },
  unlink_external_persona: {
    schema: z.object({
      action: z.const('unlink_external_persona').required(),
      agentId: z.string().required(),
      copyCachedToManaged: z.boolean(),
    }),
  },
  refresh_external_persona: {
    schema: z.object({
      action: z.const('refresh_external_persona').required(),
      agentId: z.string().required(),
    }),
  },
  bind_session: {
    schema: z.object({
      action: z.const('bind_session').required(),
      sessionId: z.string().required(),
      agentId: z.string().required(),
      preservePreset: z.boolean(),
    }),
  },
  select_session_mode: {
    schema: z.object({
      action: z.const('select_session_mode').required(),
      sessionId: z.string().required(),
      mode: z.string().required(),
    }),
  },
  handoff_to_task: {
    schema: z.object({
      action: z.const('handoff_to_task').required(),
      fromSessionId: z.string().required(),
      summary: z.string(),
      note: z.string(),
      cwd: z.string(),
    }),
  },
  backup_custom_bundle: {
    schema: z.object({
      action: z.const('backup_custom_bundle').required(),
      bundleId: z.string().required(),
      note: z.string(),
    }),
  },
  list_custom_bundle_backups: {
    schema: z.object({
      action: z.const('list_custom_bundle_backups').required(),
    }),
  },
  rollback_custom_bundle: {
    schema: z.object({
      action: z.const('rollback_custom_bundle').required(),
      backupId: z.string().required(),
    }),
  },
  regenerate_last_turn: {
    schema: z.object({
      action: z.const('regenerate_last_turn').required(),
      sessionId: z.string().required(),
    }),
  },
  list_turn_versions: {
    schema: z.object({
      action: z.const('list_turn_versions').required(),
      sessionId: z.string().required(),
    }),
  },
}

export function mountAgentProfileWebRoutes(
  webServer: WebServer,
  getSnapshot: () => ApsisAgentProfileSnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  dispatchAction: (payload: AgentProfileClientActionRequest) => Promise<unknown>,
): AgentProfileWebBridgeHandle {
  const snapshotHandler = createApsisSnapshotHandler({
    rejectUnauthorized,
    getSnapshot: () => getSnapshot(),
  })

  const actionHandler = createApsisActionHandler({
    rejectUnauthorized,
    maxBodyBytes: MAX_ACTION_BODY_BYTES,
    actionSchemas: AGENT_PROFILE_ACTION_SCHEMAS,
    dispatch: payload => dispatchAction(payload as AgentProfileClientActionRequest),
    mapError(err) {
      if (err instanceof ApsisHttpError) {
        return { status: err.statusCode, code: err.code, message: err.message }
      }
      if (err instanceof AgentProfileError) {
        return { status: err.statusCode, code: err.code, message: err.message }
      }
      return undefined
    },
  })

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: AGENT_PROFILE_SNAPSHOT_PATH,
    handler(req, res) {
      void snapshotHandler(req, res)
    },
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: AGENT_PROFILE_ACTIONS_PATH,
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
