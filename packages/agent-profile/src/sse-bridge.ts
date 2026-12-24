import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ApsisHttpError,
  createApsisActionHandler,
  createApsisSnapshotHandler,
  enforceApsisAuth,
  enforceApsisJsonContentType,
  enforceApsisMethod,
  readBoundedJsonBody,
  sendApsisJson,
  validateWithSchemastery,
  type ApsisActionSchemaEntry,
} from '@apsis-ai/core-infra'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import {
  AGENT_PROFILE_AVATARS_PATH,
  AGENT_PROFILE_USER_AVATARS_PATH,
  AgentProfileError,
  type ReadLocalAvatarResult,
} from './store.js'
import type {
  AgentProfileClientActionRequest,
  ApsisAgentProfileSnapshot,
  UploadAgentAvatarInput,
  UploadAgentAvatarResult,
  UploadUserPersonaAvatarInput,
  UploadUserPersonaAvatarResult,
} from './types.js'

export const AGENT_PROFILE_SNAPSHOT_PATH = '/api/apsis/agents/snapshot'
export const AGENT_PROFILE_ACTIONS_PATH = '/api/apsis/agents/actions'
export { AGENT_PROFILE_AVATARS_PATH, AGENT_PROFILE_USER_AVATARS_PATH }

const MAX_ACTION_BODY_BYTES = 256 * 1024
const MAX_AVATAR_UPLOAD_BODY_BYTES = 512 * 1024

export interface AgentProfileAvatarRouteHandlers {
  uploadAvatar(input: UploadAgentAvatarInput): UploadAgentAvatarResult | Promise<UploadAgentAvatarResult>
  readAvatar(
    agentId: string,
    filename: string,
  ): ReadLocalAvatarResult | null | Promise<ReadLocalAvatarResult | null>
  /**
   * Optional active-profile avatar reference check (`P2-11`). When omitted, the route falls back
   * to verifying against `getSnapshot().profiles` so unreferenced/stale local avatars are never served.
   */
  isActiveAvatar?(agentId: string, filename: string): boolean | Promise<boolean>
}

export interface AgentProfileUserAvatarRouteHandlers {
  uploadUserAvatar(
    input: UploadUserPersonaAvatarInput,
  ): UploadUserPersonaAvatarResult | Promise<UploadUserPersonaAvatarResult>
  readUserAvatar(
    personaId: string,
    filename: string,
  ): ReadLocalAvatarResult | null | Promise<ReadLocalAvatarResult | null>
  /**
   * Optional active user-persona avatar reference check. When omitted, falls back to
   * verifying against `getSnapshot().userPersonas` so unreferenced/stale user avatars are never served.
   */
  isActiveUserAvatar?(personaId: string, filename: string): boolean | Promise<boolean>
}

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
  agentId: z.string(),
  displayName: z.string().required(),
  avatar: z.string(),
  accentColor: z.string(),
  bio: z.string(),
  homeGreeting: z.union([z.string(), z.const(null), z.const(undefined)]),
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
  homeGreeting: z.union([z.string(), z.const(null), z.const(undefined)]),
  personaSource: z.union([personaSourceSchema, z.const(undefined)]),
  primaryModel: z.union([modelRouteSchema, z.const(null), z.const(undefined)]),
  defaultWorkspace: z.union([z.string(), z.const(null), z.const(undefined)]),
  defaultMode: z.union([z.const('chat'), z.const('task'), z.const(undefined)]),
  skillFilter: z.union([skillFilterSchema, z.const(null), z.const(undefined)]),
})

const uploadAvatarBodySchema = z.object({
  agentId: z.string().required(),
  mimeType: z.string().required(),
  dataBase64: z.string().required(),
})

const createUserPersonaInputSchema = z.object({
  personaId: z.string(),
  displayName: z.string().required(),
  bio: z.string(),
  avatar: z.union([z.string(), z.const(null), z.const(undefined)]),
})

const updateUserPersonaPatchSchema = z.object({
  displayName: z.string(),
  bio: z.string(),
  avatar: z.union([z.string(), z.const(null), z.const(undefined)]),
})

const uploadUserAvatarBodySchema = z.object({
  personaId: z.string().required(),
  mimeType: z.string().required(),
  dataBase64: z.string().required(),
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
    allowNullPaths: ['input.primaryModel', 'input.defaultWorkspace', 'input.homeGreeting'],
  },
  update_profile: {
    schema: z.object({
      action: z.const('update_profile').required(),
      agentId: z.string().required(),
      patch: updateProfilePatchSchema.required(),
    }),
    allowNullPaths: [
      'patch.avatar',
      'patch.homeGreeting',
      'patch.primaryModel',
      'patch.defaultWorkspace',
      'patch.skillFilter',
    ],
  },
  preflight_delete_profile: {
    schema: z.object({
      action: z.const('preflight_delete_profile').required(),
      agentId: z.string().required(),
      purgeMemory: z.boolean(),
    }),
  },
  delete_profile: {
    schema: z.object({
      action: z.const('delete_profile').required(),
      agentId: z.string().required(),
      purgeMemory: z.boolean(),
      expectedUpdatedAt: z.string(),
    }),
  },
  list_orphan_agents: {
    schema: z.object({
      action: z.const('list_orphan_agents').required(),
    }),
  },
  restore_orphan_agent: {
    schema: z.object({
      action: z.const('restore_orphan_agent').required(),
      agentId: z.string().required(),
    }),
  },
  purge_orphan_agent: {
    schema: z.object({
      action: z.const('purge_orphan_agent').required(),
      agentId: z.string().required(),
    }),
  },
  set_active_agent: {
    schema: z.object({
      action: z.const('set_active_agent').required(),
      agentId: z.string().required(),
    }),
  },
  reorder_profiles: {
    schema: z.object({
      action: z.const('reorder_profiles').required(),
      agentIds: z.array(z.string()).required(),
      expectedOrder: z.array(z.string()),
    }),
  },
  write_managed_persona: {
    schema: z.object({
      action: z.const('write_managed_persona').required(),
      agentId: z.string().required(),
      content: z.string().required(),
      expectedBaseSha256: z.string(),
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
  list_persona_versions: {
    schema: z.object({
      action: z.const('list_persona_versions').required(),
      agentId: z.string().required(),
    }),
  },
  get_persona_version: {
    schema: z.object({
      action: z.const('get_persona_version').required(),
      agentId: z.string().required(),
      versionId: z.string().required(),
    }),
  },
  rollback_persona_version: {
    schema: z.object({
      action: z.const('rollback_persona_version').required(),
      agentId: z.string().required(),
      versionId: z.string().required(),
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
  edit_user_prompt: {
    schema: z.object({
      action: z.const('edit_user_prompt').required(),
      sessionId: z.string().required(),
      text: z.string().required(),
      targetSeq: z.number(),
      targetMessageId: z.string(),
      expectedCurrentSeq: z.number(),
      forceFork: z.boolean(),
    }),
  },
  list_turn_versions: {
    schema: z.object({
      action: z.const('list_turn_versions').required(),
      sessionId: z.string().required(),
    }),
  },
  activate_turn_version: {
    schema: z.object({
      action: z.const('activate_turn_version').required(),
      sessionId: z.string().required(),
      targetVersion: z.number().required(),
    }),
  },
  list_user_personas: {
    schema: z.object({
      action: z.const('list_user_personas').required(),
    }),
  },
  create_user_persona: {
    schema: z.object({
      action: z.const('create_user_persona').required(),
      input: createUserPersonaInputSchema.required(),
    }),
    allowNullPaths: ['input.avatar'],
  },
  update_user_persona: {
    schema: z.object({
      action: z.const('update_user_persona').required(),
      personaId: z.string().required(),
      patch: updateUserPersonaPatchSchema.required(),
    }),
    allowNullPaths: ['patch.avatar'],
  },
  delete_user_persona: {
    schema: z.object({
      action: z.const('delete_user_persona').required(),
      personaId: z.string().required(),
    }),
  },
  set_active_user_persona: {
    schema: z.object({
      action: z.const('set_active_user_persona').required(),
      personaId: z.union([z.string(), z.const(null)]),
    }),
    allowNullPaths: ['personaId'],
  },
}

function sendBinaryResponse(
  res: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
  body?: Buffer,
): void {
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, headers)
  } else {
    res.statusCode = status
    if (typeof res.setHeader === 'function') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v)
      }
    }
  }
  if (body !== undefined) {
    res.end(body)
  } else {
    res.end()
  }
}

function sendAvatarRouteError(res: ServerResponse, err: unknown): void {
  if (err instanceof ApsisHttpError) {
    sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
    return
  }
  if (err instanceof AgentProfileError) {
    sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
    return
  }
  sendApsisJson(res, 500, {
    ok: false,
    code: 'APSIS_INTERNAL_ERROR',
    error: 'Internal server error',
  })
}

export function mountAgentProfileWebRoutes(
  webServer: WebServer,
  getSnapshot: () => ApsisAgentProfileSnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  dispatchAction: (payload: AgentProfileClientActionRequest) => Promise<unknown>,
  avatarHandlers?: AgentProfileAvatarRouteHandlers,
  userAvatarHandlers?: AgentProfileUserAvatarRouteHandlers,
): AgentProfileWebBridgeHandle {
  let disposed = false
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

  let unregisterAvatars: (() => void) | undefined
  if (avatarHandlers) {
    const avatarHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!enforceApsisAuth(req, res, rejectUnauthorized)) return

      const rawUrl = req.url ?? '/'
      const qIdx = rawUrl.indexOf('?')
      const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
      const method = (req.method ?? 'GET').toUpperCase()

      if (rawPathname === AGENT_PROFILE_AVATARS_PATH) {
        if (!enforceApsisMethod(req, res, 'POST')) return
        if (!enforceApsisJsonContentType(req, res)) return
        try {
          const parsed = await readBoundedJsonBody(req, MAX_AVATAR_UPLOAD_BODY_BYTES)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendApsisJson(res, 400, {
              ok: false,
              code: 'APSIS_HTTP_BAD_REQUEST',
              error: 'Expected JSON object payload',
            })
            return
          }
          const validated = validateWithSchemastery(uploadAvatarBodySchema, parsed)
          const result = await avatarHandlers.uploadAvatar(validated as UploadAgentAvatarInput)
          sendApsisJson(res, 200, { ok: true, result })
        } catch (err) {
          sendAvatarRouteError(res, err)
        }
        return
      }

      if (rawPathname.startsWith(`${AGENT_PROFILE_AVATARS_PATH}/`)) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendApsisJson(
            res,
            405,
            { ok: false, error: 'Method Not Allowed (expected GET, HEAD)' },
            { allow: 'GET, HEAD' },
          )
          return
        }
        const suffix = rawPathname.slice(AGENT_PROFILE_AVATARS_PATH.length + 1)
        const segments = suffix.split('/')
        if (segments.length !== 2 || !segments[0] || !segments[1]) {
          sendApsisJson(res, 400, {
            ok: false,
            code: 'APSIS_AGENT_BAD_REQUEST',
            error: 'Invalid avatar URL path (expected /api/apsis/agents/avatars/:agentId/:filename)',
          })
          return
        }
        const [rawAgentId, rawFilename] = segments as [string, string]
        try {
          const avatar = await avatarHandlers.readAvatar(rawAgentId, rawFilename)
          if (!avatar) {
            sendApsisJson(res, 404, {
              ok: false,
              code: 'APSIS_AGENT_NOT_FOUND',
              error: 'Avatar not found',
            })
            return
          }
          // Defense-in-depth (`P2-11`): confirm the current profile still actively references this avatar
          const expectedAvatarUrl = `${AGENT_PROFILE_AVATARS_PATH}/${rawAgentId}/${avatar.filename}`
          const isStillActive = avatarHandlers.isActiveAvatar
            ? await avatarHandlers.isActiveAvatar(rawAgentId, avatar.filename)
            : getSnapshot().profiles.some(
                p => p.agentId === rawAgentId && p.avatar === expectedAvatarUrl,
              )
          if (!isStillActive) {
            sendApsisJson(res, 404, {
              ok: false,
              code: 'APSIS_AGENT_NOT_FOUND',
              error: 'Avatar not found',
            })
            return
          }
          const headers: Record<string, string> = {
            'content-type': avatar.mimeType,
            'content-length': String(avatar.bytes.byteLength),
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, max-age=31536000, immutable',
            'content-security-policy': "default-src 'none'",
          }
          sendBinaryResponse(res, 200, headers, method === 'HEAD' ? undefined : avatar.bytes)
        } catch (err) {
          sendAvatarRouteError(res, err)
        }
        return
      }

      sendApsisJson(res, 404, {
        ok: false,
        code: 'APSIS_AGENT_NOT_FOUND',
        error: 'Not found',
      })
    }

    unregisterAvatars = webServer.register({
      kind: 'prefix',
      path: AGENT_PROFILE_AVATARS_PATH,
      handler(req, res) {
        void avatarHandler(req, res)
      },
    })
  }

  let unregisterUserAvatars: (() => void) | undefined
  if (userAvatarHandlers) {
    const userAvatarHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!enforceApsisAuth(req, res, rejectUnauthorized)) return

      const rawUrl = req.url ?? '/'
      const qIdx = rawUrl.indexOf('?')
      const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
      const method = (req.method ?? 'GET').toUpperCase()

      if (disposed) {
        sendApsisJson(res, 404, {
          ok: false,
          code: 'APSIS_AGENT_NOT_FOUND',
          error: 'User avatar not found',
        })
        return
      }

      if (rawPathname === AGENT_PROFILE_USER_AVATARS_PATH) {
        if (!enforceApsisMethod(req, res, 'POST')) return
        if (!enforceApsisJsonContentType(req, res)) return
        try {
          const parsed = await readBoundedJsonBody(req, MAX_AVATAR_UPLOAD_BODY_BYTES)
          if (disposed) {
            sendApsisJson(res, 404, {
              ok: false,
              code: 'APSIS_AGENT_NOT_FOUND',
              error: 'User avatar endpoint unavailable',
            })
            return
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendApsisJson(res, 400, {
              ok: false,
              code: 'APSIS_HTTP_BAD_REQUEST',
              error: 'Expected JSON object payload',
            })
            return
          }
          const validated = validateWithSchemastery(uploadUserAvatarBodySchema, parsed)
          const result = await userAvatarHandlers.uploadUserAvatar(
            validated as UploadUserPersonaAvatarInput,
          )
          sendApsisJson(res, 200, { ok: true, result })
        } catch (err) {
          sendAvatarRouteError(res, err)
        }
        return
      }

      if (rawPathname.startsWith(`${AGENT_PROFILE_USER_AVATARS_PATH}/`)) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendApsisJson(
            res,
            405,
            { ok: false, error: 'Method Not Allowed (expected GET, HEAD)' },
            { allow: 'GET, HEAD' },
          )
          return
        }
        const suffix = rawPathname.slice(AGENT_PROFILE_USER_AVATARS_PATH.length + 1)
        const segments = suffix.split('/')
        if (segments.length !== 2 || !segments[0] || !segments[1]) {
          sendApsisJson(res, 400, {
            ok: false,
            code: 'APSIS_AGENT_BAD_REQUEST',
            error:
              'Invalid user avatar URL path (expected /api/apsis/agents/user-avatars/:personaId/:filename)',
          })
          return
        }
        const [rawPersonaId, rawFilename] = segments as [string, string]
        try {
          const avatar = await userAvatarHandlers.readUserAvatar(rawPersonaId, rawFilename)
          if (!avatar || disposed) {
            sendApsisJson(res, 404, {
              ok: false,
              code: 'APSIS_AGENT_NOT_FOUND',
              error: 'User avatar not found',
            })
            return
          }
          const expectedAvatarUrl = `${AGENT_PROFILE_USER_AVATARS_PATH}/${rawPersonaId}/${avatar.filename}`
          const isStillActive = userAvatarHandlers.isActiveUserAvatar
            ? await userAvatarHandlers.isActiveUserAvatar(rawPersonaId, avatar.filename)
            : getSnapshot().userPersonas.some(
                p => p.personaId === rawPersonaId && p.avatar === expectedAvatarUrl,
              )
          if (!isStillActive || disposed) {
            sendApsisJson(res, 404, {
              ok: false,
              code: 'APSIS_AGENT_NOT_FOUND',
              error: 'User avatar not found',
            })
            return
          }
          const headers: Record<string, string> = {
            'content-type': avatar.mimeType,
            'content-length': String(avatar.bytes.byteLength),
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-store',
            'content-security-policy': "default-src 'none'",
          }
          sendBinaryResponse(res, 200, headers, method === 'HEAD' ? undefined : avatar.bytes)
        } catch (err) {
          sendAvatarRouteError(res, err)
        }
        return
      }

      sendApsisJson(res, 404, {
        ok: false,
        code: 'APSIS_AGENT_NOT_FOUND',
        error: 'Not found',
      })
    }

    unregisterUserAvatars = webServer.register({
      kind: 'prefix',
      path: AGENT_PROFILE_USER_AVATARS_PATH,
      handler(req, res) {
        void userAvatarHandler(req, res)
      },
    })
  }

  return {
    dispose(): void {
      disposed = true
      unregisterSnapshot()
      unregisterActions()
      unregisterAvatars?.()
      unregisterUserAvatars?.()
    },
  }
}
