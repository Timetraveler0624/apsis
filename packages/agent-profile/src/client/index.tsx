import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  AgentProfileClientActionRequest,
  AgentProfileRecord,
  ApsisAgentProfileSnapshot,
  CreateAgentProfileInput,
  PersonaReadResult,
  TaskHandoffResult,
  UpdateAgentProfileInput,
} from '../types.js'

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

interface AgentProfileEditableSettings {
  defaultAgentId?: string
  autoApplyActiveAgentOnNewSession?: boolean
}

const SNAPSHOT_ENDPOINT = '/api/apsis/agents/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/agents/actions'
const SETTINGS_FORM_ID = 'apsis-agent-profile'
export const LOCALE_NS = 'apsis.agentProfile' as const

export type AgentProfileLocaleKey =
  | 'title'
  | 'subtitle'
  | 'autoApplyLabel'
  | 'rosterTitle'
  | 'activeTag'
  | 'setActiveButton'
  | 'modeChat'
  | 'modeTask'
  | 'sourceManaged'
  | 'sourceExternal'
  | 'createSectionTitle'
  | 'slugPlaceholder'
  | 'displayNamePlaceholder'
  | 'externalPathPlaceholder'
  | 'createButton'
  | 'modesSectionTitle'
  | 'slashHint'
  | 'lastErrorPrefix'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.agentProfile': AgentProfileLocaleKey
  }
}

export interface ApsisAgentProfileClientService {
  readonly store: SnapshotStore<ApsisAgentProfileSnapshot | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(request: AgentProfileClientActionRequest): Promise<R>
  createProfile(input: CreateAgentProfileInput): Promise<AgentProfileRecord>
  updateProfile(agentId: string, patch: UpdateAgentProfileInput): Promise<AgentProfileRecord>
  deleteProfile(agentId: string): Promise<{ readonly deletedAgentId: string; readonly activeAgentId: string }>
  setActiveAgent(agentId: string): Promise<{ readonly activeAgentId: string }>
  writeManagedPersona(agentId: string, content: string): Promise<PersonaReadResult>
  linkExternalPersona(agentId: string, filePath: string): Promise<PersonaReadResult>
  unlinkExternalPersona(agentId: string, copyCachedToManaged?: boolean): Promise<PersonaReadResult>
  bindSession(sessionId: string, agentId: string, preservePreset?: boolean): Promise<unknown>
  selectSessionMode(sessionId: string, mode: string): Promise<unknown>
  handoffToTask(options: {
    readonly fromSessionId: string
    readonly summary?: string
    readonly note?: string
    readonly cwd?: string
  }): Promise<TaskHandoffResult>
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

const zh: Record<AgentProfileLocaleKey, string> = {
  title: '多角色档案与会话模式',
  subtitle: '管理不可变身份角色档案、外部 Markdown 人设关联、对话/任务/创造开窗预设与自定义快照备份。',
  autoApplyLabel: '新开空白对话自动绑定当前活跃角色与专属主模型',
  rosterTitle: '已登记角色档案',
  activeTag: '当前默认',
  setActiveButton: '设为新窗默认',
  modeChat: '默认：对话模式',
  modeTask: '默认：任务模式',
  sourceManaged: '内部托管 (SOUL.md)',
  sourceExternal: '外部关联 (.md)',
  createSectionTitle: '快速新建角色档案',
  slugPlaceholder: '角色 ID (如 liora / clair)',
  displayNamePlaceholder: '显示名称 (如 洛洛 / 澄澄)',
  externalPathPlaceholder: '可选：关联外部现成绝对路径 .md（留空则使用内部 SOUL.md）',
  createButton: '创建角色',
  modesSectionTitle: '可用开窗模式预设',
  slashHint:
    '提示：开聊前可用 /agent use <id> 绑定角色、用 /mode <chat|task|creator> 切换预设；纯对话窗聊出任务时输入 /mode task 即可带着摘要一键新开关联任务窗。',
  lastErrorPrefix: '最近角色服务告警',
}

const en: Record<AgentProfileLocaleKey, string> = {
  title: 'Agent Profiles & Session Modes',
  subtitle:
    'Manage immutable agent identities, linked external Markdown personas, Chat/Task/Creator session presets, and custom bundle backups.',
  autoApplyLabel: 'Auto-bind newly opened blank sessions to active agent & primary model',
  rosterTitle: 'Registered Agent Profiles',
  activeTag: 'Active Default',
  setActiveButton: 'Set Default',
  modeChat: 'Default: Chat Mode',
  modeTask: 'Default: Task Mode',
  sourceManaged: 'Managed (SOUL.md)',
  sourceExternal: 'External (.md)',
  createSectionTitle: 'Quick Create Agent Profile',
  slugPlaceholder: 'Agent ID slug (e.g. researcher)',
  displayNamePlaceholder: 'Display Name',
  externalPathPlaceholder: 'Optional: absolute path to external .md file (leave empty for SOUL.md)',
  createButton: 'Create Profile',
  modesSectionTitle: 'Available Session Mode Presets',
  slashHint:
    'Tip: Before sending the first message, run /agent use <id> or /mode <chat|task|creator>. Inside an active Chat Mode session, run /mode task to spawn a linked Task Mode session pre-seeded with a summary.',
  lastErrorPrefix: 'Last Agent Profile Notice',
}

export const name = 'apsis-agent-profile-client'
export const inject = ['locale', 'slots', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  const store = createSnapshotStore<ApsisAgentProfileSnapshot | null>(null)
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    activeInfraClient = infraClient
    const upstream = infraClient.topicStore<ApsisAgentProfileSnapshot>('agents', SNAPSHOT_ENDPOINT)
    const cur = upstream.getSnapshot()
    if (cur !== null) store.set(cur)
    return upstream.subscribe(() => {
      if (disposed) return
      const latest = upstream.getSnapshot()
      if (latest !== null) store.set(latest)
    })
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
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const data = (await resp.json()) as ApsisAgentProfileSnapshot
      if (!disposed) store.set(data)
    } catch {
      // Ignore transient errors
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const invokeAction = async <R = unknown>(
    request: AgentProfileClientActionRequest,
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
      throw err
    }
    await refreshSnapshot()
    return payload.result as R
  }

  ctx.provide('apsisAgentProfileClient', {
    store,
    refresh: refreshSnapshot,
    invokeAction,
    createProfile: input => invokeAction<AgentProfileRecord>({ action: 'create_profile', input }),
    updateProfile: (agentId, patch) =>
      invokeAction<AgentProfileRecord>({ action: 'update_profile', agentId, patch }),
    deleteProfile: agentId =>
      invokeAction<{ readonly deletedAgentId: string; readonly activeAgentId: string }>({
        action: 'delete_profile',
        agentId,
      }),
    setActiveAgent: agentId =>
      invokeAction<{ readonly activeAgentId: string }>({ action: 'set_active_agent', agentId }),
    writeManagedPersona: (agentId, content) =>
      invokeAction<PersonaReadResult>({ action: 'write_managed_persona', agentId, content }),
    linkExternalPersona: (agentId, filePath) =>
      invokeAction<PersonaReadResult>({ action: 'link_external_persona', agentId, filePath }),
    unlinkExternalPersona: (agentId, copyCachedToManaged) =>
      invokeAction<PersonaReadResult>({
        action: 'unlink_external_persona',
        agentId,
        ...(copyCachedToManaged === undefined ? {} : { copyCachedToManaged }),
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
