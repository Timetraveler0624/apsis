import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ActivateTurnVersionInput,
  ActivateTurnVersionResult,
  AgentProfileClientActionRequest,
  AgentProfileRecord,
  ApsisAgentProfileSnapshot,
  CreateAgentProfileInput,
  CreateUserPersonaInput,
  DeleteAgentProfileOptions,
  DeleteAgentProfileResult,
  EditUserPromptInput,
  EditUserPromptResult,
  GetAgentProfileResult,
  ManagedPersonaVersionDetail,
  ManagedPersonaVersionSummary,
  OrphanAgentMemorySummary,
  PersonaReadResult,
  PreflightDeleteAgentProfileResult,
  PurgeOrphanAgentResult,
  RegenerateLastTurnResult,
  ReorderAgentProfilesResult,
  RestoreOrphanAgentResult,
  RollbackManagedPersonaVersionResult,
  TaskHandoffResult,
  TurnVersionsListResult,
  UpdateAgentProfileInput,
  UpdateUserPersonaInput,
  UploadAgentAvatarInput,
  UploadAgentAvatarResult,
  UploadUserPersonaAvatarInput,
  UploadUserPersonaAvatarResult,
  UserPersonaRecord,
} from '../types.js'

import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type AgentProfileLocaleKey,
} from './locales.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type AgentProfileLocaleKey }

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
  subscribeInstanceChange?(listener: (nextInstanceId: string) => void): () => void
  subscribeTopicReset?(topic: string, listener: () => void): () => void
}

interface AgentProfileEditableSettings {
  defaultAgentId?: string
  autoApplyActiveAgentOnNewSession?: boolean
  allowUncExternalPersona?: boolean
}

const SNAPSHOT_ENDPOINT = '/api/apsis/agents/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/agents/actions'
const AVATARS_ENDPOINT = '/api/apsis/agents/avatars'
const USER_AVATARS_ENDPOINT = '/api/apsis/agents/user-avatars'
const SETTINGS_FORM_ID = 'apsis-agent-profile'

const READ_ONLY_ACTIONS = new Set<AgentProfileClientActionRequest['action']>([
  'list_profiles',
  'get_profile',
  'preflight_delete_profile',
  'list_orphan_agents',
  'list_turn_versions',
  'list_persona_versions',
  'get_persona_version',
  'list_user_personas',
])

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.agentProfile': AgentProfileLocaleKey
  }
}

export interface ApsisAgentProfileClientService {
  readonly store: SnapshotStore<ApsisAgentProfileSnapshot | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(
    request: AgentProfileClientActionRequest,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R>
  getProfile(
    agentId: string,
    options?: { readonly includePersonaContent?: boolean },
  ): Promise<GetAgentProfileResult>
  createProfile(input: CreateAgentProfileInput): Promise<AgentProfileRecord>
  updateProfile(agentId: string, patch: UpdateAgentProfileInput): Promise<AgentProfileRecord>
  preflightDeleteProfile(
    agentId: string,
    options?: { readonly purgeMemory?: boolean },
  ): Promise<PreflightDeleteAgentProfileResult>
  deleteProfile(
    agentId: string,
    options?: DeleteAgentProfileOptions,
  ): Promise<DeleteAgentProfileResult>
  listOrphanAgents(): Promise<readonly OrphanAgentMemorySummary[]>
  restoreOrphanAgent(agentId: string): Promise<RestoreOrphanAgentResult>
  purgeOrphanAgent(agentId: string): Promise<PurgeOrphanAgentResult>
  setActiveAgent(agentId: string): Promise<{ readonly activeAgentId: string }>
  reorderProfiles(
    agentIds: readonly string[],
    options?: { readonly expectedOrder?: readonly string[] },
  ): Promise<ReorderAgentProfilesResult>
  uploadAvatar(input: UploadAgentAvatarInput): Promise<UploadAgentAvatarResult>
  listUserPersonas(): Promise<{
    readonly activeUserPersonaId: string | null
    readonly userPersonas: readonly UserPersonaRecord[]
  }>
  createUserPersona(input: CreateUserPersonaInput): Promise<UserPersonaRecord>
  updateUserPersona(personaId: string, patch: UpdateUserPersonaInput): Promise<UserPersonaRecord>
  deleteUserPersona(personaId: string): Promise<{
    readonly deletedPersonaId: string
    readonly activeUserPersonaId: string | null
  }>
  setActiveUserPersona(
    personaId: string | null,
  ): Promise<{ readonly activeUserPersonaId: string | null }>
  uploadUserAvatar(input: UploadUserPersonaAvatarInput): Promise<UploadUserPersonaAvatarResult>
  writeManagedPersona(
    agentId: string,
    content: string,
    options?: { readonly expectedBaseSha256?: string },
  ): Promise<PersonaReadResult>
  linkExternalPersona(agentId: string, filePath: string): Promise<PersonaReadResult>
  unlinkExternalPersona(agentId: string, copyCachedToManaged?: boolean): Promise<PersonaReadResult>
  refreshExternalPersona(agentId: string): Promise<PersonaReadResult>
  listPersonaVersions(agentId: string): Promise<readonly ManagedPersonaVersionSummary[]>
  getPersonaVersion(agentId: string, versionId: string): Promise<ManagedPersonaVersionDetail>
  rollbackPersonaVersion(
    agentId: string,
    versionId: string,
  ): Promise<RollbackManagedPersonaVersionResult>
  bindSession(sessionId: string, agentId: string, preservePreset?: boolean): Promise<unknown>
  selectSessionMode(sessionId: string, mode: string): Promise<unknown>
  handoffToTask(options: {
    readonly fromSessionId: string
    readonly summary?: string
    readonly note?: string
    readonly cwd?: string
  }): Promise<TaskHandoffResult>
  regenerateLastTurn(sessionId: string): Promise<RegenerateLastTurnResult>
  editUserPrompt(sessionId: string, input: EditUserPromptInput): Promise<EditUserPromptResult>
  activateTurnVersion(
    sessionId: string,
    input: ActivateTurnVersionInput,
  ): Promise<ActivateTurnVersionResult>
  listTurnVersions(sessionId: string): Promise<TurnVersionsListResult>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisAgentProfileClient: ApsisAgentProfileClientService
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface RootHooks {
    apsisAgents: SnapshotStore<ApsisAgentProfileSnapshot | null>
  }
}

export const name = 'apsis-agent-profile-client'
export const inject = ['locale', 'slots', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  const store = createSnapshotStore<ApsisAgentProfileSnapshot | null>(null)
  let latestServerSnapshot: ApsisAgentProfileSnapshot | null = null
  let pendingOptimisticOrder: readonly string[] | null = null
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined
  let sourceEpoch = 0
  let reorderQueue: Promise<unknown> = Promise.resolve()
  let reorderSeq = 0

  const projectWithPendingOrder = (
    serverSnap: ApsisAgentProfileSnapshot,
  ): ApsisAgentProfileSnapshot => {
    if (!pendingOptimisticOrder || !Array.isArray(serverSnap.profiles)) {
      return serverSnap
    }
    const byId = new Map(serverSnap.profiles.map(p => [p.agentId, p]))
    const matchesSet =
      pendingOptimisticOrder.length === serverSnap.profiles.length &&
      new Set(pendingOptimisticOrder).size === pendingOptimisticOrder.length &&
      pendingOptimisticOrder.every(id => byId.has(id))
    if (!matchesSet) {
      // Server partner set changed (concurrent add/delete) -> drop stale optimistic order.
      pendingOptimisticOrder = null
      return serverSnap
    }
    return {
      ...serverSnap,
      profiles: pendingOptimisticOrder.map(id => byId.get(id)!),
    }
  }

  const acceptServerSnapshot = (incoming: ApsisAgentProfileSnapshot | null): void => {
    if (disposed || incoming === null) return
    if (
      latestServerSnapshot !== null &&
      typeof incoming.revision === 'number' &&
      typeof latestServerSnapshot.revision === 'number' &&
      incoming.revision < latestServerSnapshot.revision
    ) {
      return
    }
    latestServerSnapshot = incoming
    store.set(projectWithPendingOrder(incoming))
  }

  const resetRevisionWatermark = (clearVisibleStore: boolean): void => {
    latestServerSnapshot = null
    pendingOptimisticOrder = null
    if (clearVisibleStore) {
      store.set(null)
    }
  }

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    sourceEpoch += 1
    activeInfraClient = infraClient
    const upstream = infraClient.topicStore<ApsisAgentProfileSnapshot>('agents', SNAPSHOT_ENDPOINT)
    const handleReset = (): void => {
      if (disposed) return
      // Clear inner revision watermark only; do NOT re-read stale pre-swap data still sitting in
      // `upstream` before the new generation's payload (or null on removal) is committed (`C05`).
      resetRevisionWatermark(upstream.getSnapshot() === null)
    }
    const unsubTopicReset = infraClient.subscribeTopicReset?.('agents', handleReset)
    const unsubInstance =
      unsubTopicReset === undefined
        ? infraClient.subscribeInstanceChange?.(() => handleReset())
        : undefined
    acceptServerSnapshot(upstream.getSnapshot())
    const unsubUpstream = upstream.subscribe(() => {
      if (disposed) return
      const nextSnap = upstream.getSnapshot()
      if (nextSnap === null) {
        resetRevisionWatermark(true)
        return
      }
      acceptServerSnapshot(nextSnap)
    })
    return () => {
      unsubUpstream()
      unsubTopicReset?.()
      unsubInstance?.()
    }
  }

  const existingInfra = (
    ctx as unknown as { get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined }
  ).get('apsisCoreInfraClient')
  if (existingInfra) {
    detachImmediate = bindInfraStream(existingInfra)
  }

  ctx.inject(['apsisCoreInfraClient' as never], child => {
    child.effect(() => {
      const injected = (
        child as unknown as {
          get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined
        }
      ).get('apsisCoreInfraClient')
      if (!injected) return () => {}
      detachImmediate?.()
      detachImmediate = undefined
      const unsub = bindInfraStream(injected)
      return () => {
        unsub()
        if (activeInfraClient === injected) {
          activeInfraClient = undefined
        }
      }
    })
  })

  const refreshSnapshot = async (): Promise<void> => {
    if (activeInfraClient) {
      await activeInfraClient.refresh('agents')
      return
    }
    const reqEpoch = sourceEpoch
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed || reqEpoch !== sourceEpoch || activeInfraClient) return
      const data = (await resp.json()) as ApsisAgentProfileSnapshot
      if (disposed || reqEpoch !== sourceEpoch || activeInfraClient) return
      acceptServerSnapshot(data)
    } catch {
      // Ignore transient errors
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const invokeAction = async <R = unknown>(
    request: AgentProfileClientActionRequest,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R> => {
    const resp = await fetch(ACTIONS_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean
      result?: R
      error?: string
      code?: string
    }
    if (!resp.ok || payload.ok === false) {
      const err = new Error(payload.error || `HTTP ${String(resp.status)} calling ${request.action}`)
      if (payload.code) {
        ;(err as Error & { code?: string }).code = payload.code
      }
      ;(err as Error & { statusCode?: number }).statusCode = resp.status
      throw err
    }
    const shouldSkipRefresh = options?.skipRefresh ?? READ_ONLY_ACTIONS.has(request.action)
    if (!shouldSkipRefresh) {
      await refreshSnapshot()
    }
    return payload.result as R
  }

  const uploadAvatar = async (input: UploadAgentAvatarInput): Promise<UploadAgentAvatarResult> => {
    const resp = await fetch(AVATARS_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean
      result?: UploadAgentAvatarResult
      error?: string
      code?: string
    }
    if (!resp.ok || payload.ok === false || !payload.result) {
      const err = new Error(payload.error || `HTTP ${String(resp.status)} uploading avatar`)
      if (payload.code) {
        ;(err as Error & { code?: string }).code = payload.code
      }
      ;(err as Error & { statusCode?: number }).statusCode = resp.status
      throw err
    }
    await refreshSnapshot()
    return payload.result
  }

  const uploadUserAvatar = async (
    input: UploadUserPersonaAvatarInput,
  ): Promise<UploadUserPersonaAvatarResult> => {
    const resp = await fetch(USER_AVATARS_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean
      result?: UploadUserPersonaAvatarResult
      error?: string
      code?: string
    }
    if (!resp.ok || payload.ok === false || !payload.result) {
      const err = new Error(payload.error || `HTTP ${String(resp.status)} uploading user avatar`)
      if (payload.code) {
        ;(err as Error & { code?: string }).code = payload.code
      }
      ;(err as Error & { statusCode?: number }).statusCode = resp.status
      throw err
    }
    await refreshSnapshot()
    return payload.result
  }

  ctx.provide('apsisAgentProfileClient', {
    store,
    refresh: refreshSnapshot,
    invokeAction,
    getProfile: (agentId, options) =>
      invokeAction<GetAgentProfileResult>(
        {
          action: 'get_profile',
          agentId,
          ...(options?.includePersonaContent === undefined
            ? {}
            : { includePersonaContent: options.includePersonaContent }),
        },
        { skipRefresh: true },
      ),
    createProfile: input => invokeAction<AgentProfileRecord>({ action: 'create_profile', input }),
    updateProfile: (agentId, patch) =>
      invokeAction<AgentProfileRecord>({ action: 'update_profile', agentId, patch }),
    preflightDeleteProfile: (agentId, options) =>
      invokeAction<PreflightDeleteAgentProfileResult>(
        {
          action: 'preflight_delete_profile',
          agentId,
          ...(options?.purgeMemory === undefined ? {} : { purgeMemory: options.purgeMemory }),
        },
        { skipRefresh: true },
      ),
    deleteProfile: (agentId, options) =>
      invokeAction<DeleteAgentProfileResult>({
        action: 'delete_profile',
        agentId,
        ...(options?.purgeMemory === undefined ? {} : { purgeMemory: options.purgeMemory }),
        ...(options?.expectedUpdatedAt ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
      }),
    listOrphanAgents: () =>
      invokeAction<readonly OrphanAgentMemorySummary[]>(
        { action: 'list_orphan_agents' },
        { skipRefresh: true },
      ),
    restoreOrphanAgent: agentId =>
      invokeAction<RestoreOrphanAgentResult>({
        action: 'restore_orphan_agent',
        agentId,
      }),
    purgeOrphanAgent: agentId =>
      invokeAction<PurgeOrphanAgentResult>({
        action: 'purge_orphan_agent',
        agentId,
      }),
    setActiveAgent: agentId =>
      invokeAction<{ readonly activeAgentId: string }>({ action: 'set_active_agent', agentId }),
    reorderProfiles: (agentIds, options) => {
      if (disposed) {
        return Promise.reject(new Error('Agent profile client has been disposed'))
      }
      const requestedIds = [...agentIds]
      const seq = ++reorderSeq
      const currentView = store.getSnapshot()
      const expectedOrder =
        options?.expectedOrder !== undefined
          ? [...options.expectedOrder]
          : currentView && Array.isArray(currentView.profiles) && currentView.profiles.length > 0
            ? currentView.profiles.map(p => p.agentId)
            : undefined

      // Optimistically overlay the permutation onto the latest authoritative server snapshot
      // so stale SSE / GET frames never clobber the active drag order and rollback never resurrects deleted profiles.
      const baseServer = latestServerSnapshot ?? currentView
      if (baseServer && Array.isArray(baseServer.profiles)) {
        const byId = new Map(baseServer.profiles.map(p => [p.agentId, p]))
        const uniqueValid =
          requestedIds.length === baseServer.profiles.length &&
          new Set(requestedIds).size === requestedIds.length &&
          requestedIds.every(id => byId.has(id))
        if (uniqueValid) {
          pendingOptimisticOrder = requestedIds
          store.set(projectWithPendingOrder(baseServer))
        }
      }

      const run = reorderQueue
        .catch(() => undefined)
        .then(async () => {
          if (disposed) {
            throw new Error('Agent profile client has been disposed')
          }
          try {
            const res = await invokeAction<ReorderAgentProfilesResult>(
              {
                action: 'reorder_profiles',
                agentIds: requestedIds,
                ...(expectedOrder ? { expectedOrder } : {}),
              },
              { skipRefresh: true },
            )
            if (!disposed && seq === reorderSeq) {
              await refreshSnapshot()
              if (!disposed && seq === reorderSeq) {
                pendingOptimisticOrder = null
                if (latestServerSnapshot) {
                  store.set(latestServerSnapshot)
                }
              }
            }
            return res
          } catch (err) {
            if (!disposed && seq === reorderSeq) {
              pendingOptimisticOrder = null
              if (latestServerSnapshot) {
                store.set(latestServerSnapshot)
              }
              await refreshSnapshot()
            }
            throw err
          }
        })
      reorderQueue = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    },
    uploadAvatar,
    listUserPersonas: () =>
      invokeAction<{
        readonly activeUserPersonaId: string | null
        readonly userPersonas: readonly UserPersonaRecord[]
      }>({ action: 'list_user_personas' }, { skipRefresh: true }),
    createUserPersona: input =>
      invokeAction<UserPersonaRecord>({ action: 'create_user_persona', input }),
    updateUserPersona: (personaId, patch) =>
      invokeAction<UserPersonaRecord>({ action: 'update_user_persona', personaId, patch }),
    deleteUserPersona: personaId =>
      invokeAction<{
        readonly deletedPersonaId: string
        readonly activeUserPersonaId: string | null
      }>({ action: 'delete_user_persona', personaId }),
    setActiveUserPersona: personaId =>
      invokeAction<{ readonly activeUserPersonaId: string | null }>({
        action: 'set_active_user_persona',
        personaId,
      }),
    uploadUserAvatar,
    writeManagedPersona: (agentId, content, options) =>
      invokeAction<PersonaReadResult>({
        action: 'write_managed_persona',
        agentId,
        content,
        ...(options?.expectedBaseSha256 !== undefined
          ? { expectedBaseSha256: options.expectedBaseSha256 }
          : {}),
      }),
    linkExternalPersona: (agentId, filePath) =>
      invokeAction<PersonaReadResult>({ action: 'link_external_persona', agentId, filePath }),
    unlinkExternalPersona: (agentId, copyCachedToManaged) =>
      invokeAction<PersonaReadResult>({
        action: 'unlink_external_persona',
        agentId,
        ...(copyCachedToManaged === undefined ? {} : { copyCachedToManaged }),
      }),
    refreshExternalPersona: agentId =>
      invokeAction<PersonaReadResult>({ action: 'refresh_external_persona', agentId }),
    listPersonaVersions: agentId =>
      invokeAction<readonly ManagedPersonaVersionSummary[]>(
        { action: 'list_persona_versions', agentId },
        { skipRefresh: true },
      ),
    getPersonaVersion: (agentId, versionId) =>
      invokeAction<ManagedPersonaVersionDetail>(
        { action: 'get_persona_version', agentId, versionId },
        { skipRefresh: true },
      ),
    rollbackPersonaVersion: (agentId, versionId) =>
      invokeAction<RollbackManagedPersonaVersionResult>({
        action: 'rollback_persona_version',
        agentId,
        versionId,
      }),
    bindSession: (sessionId, agentId, preservePreset) =>
      invokeAction({
        action: 'bind_session',
        sessionId,
        agentId,
        ...(preservePreset === undefined ? {} : { preservePreset }),
      }),
    selectSessionMode: (sessionId, mode) =>
      invokeAction({ action: 'select_session_mode', sessionId, mode }),
    handoffToTask: opts =>
      invokeAction<TaskHandoffResult>({
        action: 'handoff_to_task',
        fromSessionId: opts.fromSessionId,
        ...(opts.summary ? { summary: opts.summary } : {}),
        ...(opts.note ? { note: opts.note } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      }),
    regenerateLastTurn: sessionId =>
      invokeAction<RegenerateLastTurnResult>({
        action: 'regenerate_last_turn',
        sessionId,
      }),
    editUserPrompt: (sessionId, input) =>
      invokeAction<EditUserPromptResult>({
        action: 'edit_user_prompt',
        sessionId,
        text: input.text,
        ...(input.targetSeq === undefined ? {} : { targetSeq: input.targetSeq }),
        ...(input.targetMessageId === undefined ? {} : { targetMessageId: input.targetMessageId }),
        ...(input.expectedCurrentSeq === undefined
          ? {}
          : { expectedCurrentSeq: input.expectedCurrentSeq }),
        ...(input.forceFork === undefined ? {} : { forceFork: input.forceFork }),
      }),
    activateTurnVersion: (sessionId, input) =>
      invokeAction<ActivateTurnVersionResult>({
        action: 'activate_turn_version',
        sessionId,
        targetVersion: input.targetVersion,
      }),
    listTurnVersions: sessionId =>
      invokeAction<TurnVersionsListResult>(
        { action: 'list_turn_versions', sessionId },
        { skipRefresh: true },
      ),
  })
  ctx.slots.provideRoot({ hooks: { apsisAgents: store } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-agent-profile: locale')
  const t = ctx.locale.bind(LOCALE_NS)
  const form = ctx.configForms.get<AgentProfileEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const AgentProfileSettingsPanel: React.FC = () => {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const formSnap = useSyncExternalStore(subscribeForm, getFormSnapshot)
    const [newSlug, setNewSlug] = useState('')
    const [newName, setNewName] = useState('')
    const [newExtPath, setNewExtPath] = useState('')
    const [newMode, setNewMode] = useState<'chat' | 'task'>('chat')
    const [feedback, setFeedback] = useState<string | null>(null)

    const values: Partial<AgentProfileEditableSettings> = formSnap.value ?? {}
    const autoApply = values.autoApplyActiveAgentOnNewSession ?? true

    const cardStyle: React.CSSProperties = {
      padding: '16px',
      borderRadius: '10px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.22))',
      marginBottom: '16px',
    }

    const inputStyle: React.CSSProperties = {
      width: '100%',
      padding: '7px 10px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.3))',
      background: 'transparent',
      color: 'inherit',
      fontSize: '13px',
      boxSizing: 'border-box',
    }

    const handleCreate = async (): Promise<void> => {
      setFeedback(null)
      try {
        await invokeAction({
          action: 'create_profile',
          input: {
            agentId: newSlug.trim(),
            displayName: newName.trim(),
            defaultMode: newMode,
            ...(newExtPath.trim()
              ? { personaSource: { kind: 'external', filePath: newExtPath.trim() } }
              : {}),
          },
        })
        setNewSlug('')
        setNewName('')
        setNewExtPath('')
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err))
      }
    }

    return (
      <div style={{ maxWidth: '720px', padding: '4px 0' }}>
        <div style={{ marginBottom: '16px' }}>
          <h2 style={{ margin: '0 0 6px', fontSize: '18px', fontWeight: 600 }}>{t('title')}</h2>
          <p style={{ margin: 0, fontSize: '13px', opacity: 0.78 }}>{t('subtitle')}</p>
        </div>

        {snap?.lastError && (
          <div
            style={{
              ...cardStyle,
              borderColor: 'rgba(217, 119, 6, 0.45)',
              fontSize: '12px',
            }}
          >
            <strong>{t('lastErrorPrefix')}:</strong> {snap.lastError.message}
          </div>
        )}

        <section style={cardStyle}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={autoApply}
              onChange={e => {
                void form.set('autoApplyActiveAgentOnNewSession', e.target.checked)
              }}
            />
            <span>{t('autoApplyLabel')}</span>
          </label>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 12px', fontSize: '14px', fontWeight: 600 }}>
            {t('rosterTitle')}
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {(snap?.profiles ?? []).map(p => {
              const isActive = p.agentId === snap?.activeAgentId
              return (
                <div
                  key={p.agentId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: '1px solid rgba(128,128,128,0.18)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                      <span
                        style={{
                          width: '10px',
                          height: '10px',
                          borderRadius: '999px',
                          background: p.accentColor,
                          display: 'inline-block',
                        }}
                      />
                      <strong>{p.displayName}</strong>
                      <code style={{ fontSize: '12px', opacity: 0.75 }}>@{p.agentId}</code>
                      {isActive && (
                        <span style={{ fontSize: '11px', opacity: 0.85 }}>[{t('activeTag')}]</span>
                      )}
                    </div>
                    <div style={{ fontSize: '12px', opacity: 0.75, marginTop: '4px', wordBreak: 'break-all' }}>
                      {p.defaultMode === 'chat' ? t('modeChat') : t('modeTask')} ·{' '}
                      {p.personaSource.kind === 'external'
                        ? `${t('sourceExternal')}: ${p.personaSource.filePath}`
                        : t('sourceManaged')}{' '}
                      ({p.personaStatus.charCount} chars)
                    </div>
                    {p.personaStatus.warning && (
                      <div style={{ fontSize: '12px', color: '#d97706', marginTop: '4px' }}>
                        {p.personaStatus.warning}
                      </div>
                    )}
                  </div>
                  {!isActive && (
                    <button
                      type="button"
                      onClick={() => {
                        void invokeAction({ action: 'set_active_agent', agentId: p.agentId })
                      }}
                      style={{
                        padding: '5px 10px',
                        borderRadius: '6px',
                        border: '1px solid rgba(128,128,128,0.3)',
                        background: 'transparent',
                        color: 'inherit',
                        cursor: 'pointer',
                        fontSize: '12px',
                        flexShrink: 0,
                      }}
                    >
                      {t('setActiveButton')}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>
            {t('createSectionTitle')}
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: '8px' }}>
              <input
                style={inputStyle}
                placeholder={t('slugPlaceholder')}
                value={newSlug}
                onChange={e => setNewSlug(e.target.value)}
              />
              <input
                style={inputStyle}
                placeholder={t('displayNamePlaceholder')}
                value={newName}
                onChange={e => setNewName(e.target.value)}
              />
              <select
                style={{ ...inputStyle, width: 'auto' }}
                value={newMode}
                onChange={e => setNewMode(e.target.value === 'task' ? 'task' : 'chat')}
              >
                <option value="chat">{t('modeChat')}</option>
                <option value="task">{t('modeTask')}</option>
              </select>
            </div>
            <input
              style={inputStyle}
              placeholder={t('externalPathPlaceholder')}
              value={newExtPath}
              onChange={e => setNewExtPath(e.target.value)}
            />
            {feedback && <div style={{ fontSize: '12px', color: '#dc2626' }}>{feedback}</div>}
            <div>
              <button
                type="button"
                disabled={!newSlug.trim() || !newName.trim()}
                onClick={() => {
                  void handleCreate()
                }}
                style={{
                  padding: '6px 14px',
                  borderRadius: '6px',
                  border: '1px solid rgba(128,128,128,0.35)',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  fontSize: '13px',
                }}
              >
                {t('createButton')}
              </button>
            </div>
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: '14px', fontWeight: 600 }}>
            {t('modesSectionTitle')}
          </h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', fontSize: '12px' }}>
            {(snap?.availablePresets ?? []).map(preset => (
              <span
                key={preset.presetId}
                style={{
                  padding: '4px 9px',
                  borderRadius: '999px',
                  border: '1px solid rgba(128,128,128,0.25)',
                }}
              >
                <code>{preset.presetId}</code> ({preset.modeKind})
              </span>
            ))}
          </div>
        </section>

        <p style={{ fontSize: '12px', opacity: 0.72 }}>{t('slashHint')}</p>
      </div>
    )
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'apsis-agent-profile',
        order: 74,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      AgentProfileSettingsPanel,
    ),
  )

  return () => {
    disposed = true
    detachImmediate?.()
    detachImmediate = undefined
  }
}

export default {
  name,
  inject,
  apply,
}
