import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ApsisMemorySnapshot,
  DeleteSessionCascadePreview,
  DeleteSessionCascadeResult,
  ForgetItemResult,
  GrowthProposalSummary,
  HistoricalSessionsPreview,
  MemoryClientActionRequest,
  MemoryEditableSettings,
  PersonaVersionBackupSummary,
  SessionMemoryMode,
} from '../types.js'

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

const SNAPSHOT_ENDPOINT = '/api/apsis/memory/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/memory/actions'
const SETTINGS_FORM_ID = 'apsis-memory'
export const LOCALE_NS = 'apsis.memory' as const

export type MemoryLocaleKey =
  | 'title'
  | 'subtitle'
  | 'enableLabel'
  | 'shareFactsLabel'
  | 'awaySummaryLabel'
  | 'storageGroup'
  | 'memoryDirLabel'
  | 'indexDirLabel'
  | 'statsGroup'
  | 'activeItems'
  | 'sharedFacts'
  | 'invalidatedItems'
  | 'handoffSessions'
  | 'conflictsWarning'
  | 'watcherInactiveWarning'
  | 'lastErrorPrefix'
  | 'advancedToggle'
  | 'rolloverHourLabel'
  | 'recallTimeoutLabel'
  | 'slashHint'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.memory': MemoryLocaleKey
  }
}

export interface ApsisMemoryClientService {
  readonly store: SnapshotStore<ApsisMemorySnapshot | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(request: MemoryClientActionRequest): Promise<R>
  setSessionMode(sessionId: string, mode: SessionMemoryMode): Promise<void>
  bindSessionToAgent(sessionId: string, agentId: string): Promise<void>
  forgetItem(
    itemId: string,
    options?: { readonly agentId?: string; readonly sessionId?: string; readonly reason?: string },
  ): Promise<ForgetItemResult>
  previewDeleteSession(sessionId: string, agentId?: string): Promise<DeleteSessionCascadePreview>
  deleteSession(sessionId: string, agentId?: string): Promise<DeleteSessionCascadeResult>
  proposeGrowthDraft(options: {
    readonly agentId?: string
    readonly sessionId?: string
    readonly title: string
    readonly summary?: string
    readonly proposedContent: string
    readonly targetRelPath?: string
  }): Promise<GrowthProposalSummary>
  reviewGrowthProposal(
    proposalId: string,
    options: {
      readonly agentId?: string
      readonly sessionId?: string
      readonly decision: 'accept' | 'reject'
      readonly feedback?: string
      readonly targetRelPath?: string
    },
  ): Promise<{ readonly proposal: GrowthProposalSummary; readonly applied: boolean }>
  rollbackPersonaVersion(versionId: string, agentId?: string): Promise<PersonaVersionBackupSummary>
  addQuickNote(text: string, agentId?: string, sessionId?: string): Promise<{ readonly itemId: string }>
  runDreaming(agentId?: string): Promise<unknown>
  previewHistoricalSessions(agentId?: string): Promise<HistoricalSessionsPreview>
  consolidateHistoricalSessions(options?: {
    readonly agentId?: string
    readonly sessionIds?: readonly string[]
    readonly maxSessions?: number
  }): Promise<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisMemoryClient: ApsisMemoryClientService
  }
}

const zh: Record<MemoryLocaleKey, string> = {
  title: '长期记忆系统',
  subtitle: '100% 纯明文 Markdown 事实源与独立线程外置 SQLite 检索索引。',
  enableLabel: '启用跨会话长期记忆召回与交接',
  shareFactsLabel: '共享公共客观环境事实（shared/facts.md）',
  awaySummaryLabel: '展示空闲期独处微摘要',
  storageGroup: '存储与索引路径（物理分离防网盘锁坏）',
  memoryDirLabel: '明文记忆目录',
  indexDirLabel: '外置影子索引目录',
  statsGroup: '索引与交接实时状态（按角色分桶）',
  activeItems: '生效原子条目',
  sharedFacts: '公共客观事实',
  invalidatedItems: '已失效历史条目',
  handoffSessions: '活跃交接会话',
  conflictsWarning: '检测到同步盘冲突副本（已安全隔离）：',
  watcherInactiveWarning: '当前文件系统不支持递归实时监听，外部手改可通过 /memory rebuild 手动同步。',
  lastErrorPrefix: '最近记忆降级告警',
  advancedToggle: '高级检索与日切设置',
  rolloverHourLabel: '手记每日切分时刻（凌晨 0~12 点）',
  recallTimeoutLabel: '单轮召回硬超时熔断（毫秒）',
  slashHint: '提示：可在开聊前用 /memory mode <write|readonly|incognito> 选定本窗模式（发首句后自动锁定），或使用 /memory status、/memory search <关键词>、/memory note <内容>。',
}

const en: Record<MemoryLocaleKey, string> = {
  title: 'Long-Term Memory',
  subtitle: '100% plain Markdown source of truth paired with externalized worker SQLite FTS5 index.',
  enableLabel: 'Enable cross-session memory recall & handoff',
  shareFactsLabel: 'Share public objective facts (shared/facts.md)',
  awaySummaryLabel: 'Include while-away solo micro-summary',
  storageGroup: 'Storage & External Index Paths',
  memoryDirLabel: 'Plaintext Memory Root',
  indexDirLabel: 'External SQLite Cache Root',
  statsGroup: 'Live Index & Handoff Status (Per-Agent)',
  activeItems: 'Active Atomic Items',
  sharedFacts: 'Shared Facts',
  invalidatedItems: 'Invalidated Items',
  handoffSessions: 'Handoff Sessions',
  conflictsWarning: 'Isolated sync-conflict files detected:',
  watcherInactiveWarning: 'Recursive file watching is inactive on this filesystem; use /memory rebuild after manual edits.',
  lastErrorPrefix: 'Recent memory warning',
  advancedToggle: 'Advanced Retrieval & Rollover Settings',
  rolloverHourLabel: 'Journal Daily Rollover Hour (0-12)',
  recallTimeoutLabel: 'Recall Circuit-Breaker Timeout (ms)',
  slashHint: 'Tip: Select session mode before sending the first message via /memory mode <write|readonly|incognito> (locks once started), or use /memory status, /memory search <q>, /memory note <text>.',
}

export const name = 'apsis-memory-client'
export const inject = ['slots', 'locale', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined = (
    ctx as unknown as { get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined }
  ).get('apsisCoreInfraClient')

  const store = createSnapshotStore<ApsisMemorySnapshot | null>(null)

  const bindInfraStream = (infra: OptionalCoreInfraStreamClient): (() => void) => {
    activeInfraClient = infra
    const upstream = infra.topicStore<ApsisMemorySnapshot>('memory', SNAPSHOT_ENDPOINT)
    const syncFromUpstream = (): void => {
      const next = upstream.getSnapshot()
      if (!disposed && next !== null) {
        store.set(next)
      }
    }
    syncFromUpstream()
    return upstream.subscribe(syncFromUpstream)
  }

  // Bind immediately if `apsisCoreInfraClient` is already mounted, OR dynamically via `ctx.inject` when it loads later!
  let detachImmediate: (() => void) | undefined
  if (activeInfraClient) {
    detachImmediate = bindInfraStream(activeInfraClient)
  }

  ctx.inject(['apsisCoreInfraClient' as never], child => {
    child.effect(() => {
      const injected = (
        child as unknown as { get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined }
      ).get('apsisCoreInfraClient')
      if (!injected) return () => {}
      detachImmediate?.()
      detachImmediate = undefined
      const unsubscribe = bindInfraStream(injected)
      return () => {
        unsubscribe()
        if (activeInfraClient === injected) {
          activeInfraClient = undefined
        }
      }
    })
  })

  const refreshSnapshot = async (): Promise<void> => {
    if (activeInfraClient) {
      await activeInfraClient.refresh('memory')
      return
    }
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const data = (await resp.json()) as ApsisMemorySnapshot
      if (!disposed) store.set(data)
    } catch {
      // Ignore transient errors
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const invokeAction = async <R = unknown>(request: MemoryClientActionRequest): Promise<R> => {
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

  ctx.provide('apsisMemoryClient', {
    store,
    refresh: refreshSnapshot,
    invokeAction,
    setSessionMode: (sessionId, mode) =>
      invokeAction<void>({ action: 'set_session_mode', sessionId, mode }),
    bindSessionToAgent: (sessionId, agentId) =>
      invokeAction<void>({ action: 'bind_session_agent', sessionId, agentId }),
    forgetItem: (itemId, opts) =>
      invokeAction<ForgetItemResult>({
        action: 'forget_item',
        itemId,
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
      }),
    previewDeleteSession: (sessionId, agentId) =>
      invokeAction<DeleteSessionCascadePreview>({
        action: 'preview_delete_session',
        sessionId,
        ...(agentId ? { agentId } : {}),
      }),
    deleteSession: (sessionId, agentId) =>
      invokeAction<DeleteSessionCascadeResult>({
        action: 'delete_session',
        sessionId,
        ...(agentId ? { agentId } : {}),
      }),
    proposeGrowthDraft: opts =>
      invokeAction<GrowthProposalSummary>({
        action: 'propose_growth_draft',
        title: opts.title,
        proposedContent: opts.proposedContent,
        ...(opts.summary ? { summary: opts.summary } : {}),
        ...(opts.targetRelPath ? { targetRelPath: opts.targetRelPath } : {}),
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      }),
    reviewGrowthProposal: (proposalId, opts) =>
      invokeAction<{ readonly proposal: GrowthProposalSummary; readonly applied: boolean }>({
        action: 'review_growth_proposal',
        proposalId,
        decision: opts.decision,
        ...(opts.feedback ? { feedback: opts.feedback } : {}),
        ...(opts.targetRelPath ? { targetRelPath: opts.targetRelPath } : {}),
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      }),
    rollbackPersonaVersion: (versionId, agentId) =>
      invokeAction<PersonaVersionBackupSummary>({
        action: 'rollback_persona_version',
        versionId,
        ...(agentId ? { agentId } : {}),
      }),
    addQuickNote: (text, agentId, sessionId) =>
      invokeAction<{ readonly itemId: string }>({
        action: 'add_quick_note',
        text,
        ...(agentId ? { agentId } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
    runDreaming: agentId =>
      invokeAction({
        action: 'run_dreaming',
        ...(agentId ? { agentId } : {}),
      }),
    previewHistoricalSessions: agentId =>
      invokeAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        ...(agentId ? { agentId } : {}),
      }),
    consolidateHistoricalSessions: opts =>
      invokeAction({
        action: 'consolidate_historical_sessions',
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        ...(opts?.sessionIds ? { sessionIds: opts.sessionIds } : {}),
        ...(opts?.maxSessions === undefined ? {} : { maxSessions: opts.maxSessions }),
      }),
  })
  ctx.slots.provideRoot({ hooks: { apsisMemory: store } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-memory: locale')
  const t = ctx.locale.bind(LOCALE_NS)
  const form = ctx.configForms.get<MemoryEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const MemorySettingsPanel: React.FC = () => {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const formSnap = useSyncExternalStore(subscribeForm, getFormSnapshot)
    const [showAdvanced, setShowAdvanced] = useState(false)

    const values: Partial<MemoryEditableSettings> = formSnap.value ?? {}
    const enabled = values.enabled ?? true
    const shareFacts = values.sharePublicFacts ?? snap?.sharePublicFacts ?? true
    const awaySummary = values.enableAwaySoloSummary ?? true
    const rolloverHour = values.journalRolloverHour ?? snap?.journalRolloverHour ?? 4
    const timeoutMs = values.recallTimeoutMs ?? 800

    const defaultAgentView = snap ? snap.agents[snap.defaultAgentId] : undefined
    const lastError = snap?.lastError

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
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      color: 'inherit',
      marginTop: '4px',
    }

    return (
      <div style={{ maxWidth: '720px', padding: '8px 4px', lineHeight: 1.55 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: '18px', fontWeight: 600 }}>{t('title')}</h2>
        <p style={{ margin: '0 0 18px', opacity: 0.75, fontSize: '13px' }}>{t('subtitle')}</p>

        {lastError && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              marginBottom: '14px',
              fontSize: '12px',
              border: '1px solid rgba(220, 80, 80, 0.35)',
              background: 'rgba(220, 80, 80, 0.08)',
            }}
          >
            <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: '#e05252', marginRight: 8 }} />
            <strong>{t('lastErrorPrefix')} ({lastError.where}):</strong> {lastError.message}
          </div>
        )}

        <section style={cardStyle}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={e => void form.set('enabled', e.target.checked)}
            />
            {t('enableLabel')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={shareFacts}
              onChange={e => void form.set('sharePublicFacts', e.target.checked)}
            />
            {t('shareFactsLabel')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={awaySummary}
              onChange={e => void form.set('enableAwaySoloSummary', e.target.checked)}
            />
            {t('awaySummaryLabel')}
          </label>

          <div style={{ marginTop: '14px' }}>
            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                color: 'inherit',
                opacity: 0.8,
                cursor: 'pointer',
                fontSize: '12px',
                textDecoration: 'underline',
              }}
            >
              {showAdvanced ? '▾ ' : '▸ '}
              {t('advancedToggle')}
            </button>
            {showAdvanced && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '10px' }}>
                <label style={{ fontSize: '12px' }}>
                  {t('rolloverHourLabel')}
                  <input
                    type="number"
                    min={0}
                    max={12}
                    style={inputStyle}
                    value={rolloverHour}
                    onChange={e => void form.set('journalRolloverHour', Math.max(0, Math.min(12, Number(e.target.value) || 0)))}
                  />
                </label>
                <label style={{ fontSize: '12px' }}>
                  {t('recallTimeoutLabel')}
                  <input
                    type="number"
                    min={100}
                    max={5000}
                    step={50}
                    style={inputStyle}
                    value={timeoutMs}
                    onChange={e => void form.set('recallTimeoutMs', Math.max(100, Number(e.target.value) || 800))}
                  />
                </label>
              </div>
            )}
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>
            {t('statsGroup')} {snap?.defaultAgentId ? `(${snap.defaultAgentId})` : ''}
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', fontSize: '13px' }}>
            <div>
              {t('activeItems')}: <strong>{defaultAgentView?.indexStats.activeItemCount ?? 0}</strong>
            </div>
            <div>
              {t('sharedFacts')}: <strong>{defaultAgentView?.indexStats.sharedFactCount ?? 0}</strong>
            </div>
            <div>
              {t('invalidatedItems')}: <strong>{defaultAgentView?.indexStats.invalidatedItemCount ?? 0}</strong>
            </div>
            <div>
              {t('handoffSessions')}: <strong>{defaultAgentView?.handoffEntryCount ?? 0}</strong>
            </div>
          </div>
          {snap && !snap.watcherActive && (
            <div style={{ marginTop: '10px', fontSize: '12px', opacity: 0.75 }}>
              {t('watcherInactiveWarning')}
            </div>
          )}
          {snap && snap.conflictFiles.length > 0 && (
            <div style={{ marginTop: '10px', fontSize: '12px', color: '#d97706' }}>
              {t('conflictsWarning')} {snap.conflictFiles.join(', ')}
            </div>
          )}
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: '14px', fontWeight: 600 }}>{t('storageGroup')}</h3>
          <div style={{ fontSize: '12px', opacity: 0.85, wordBreak: 'break-all', marginBottom: '6px' }}>
            <strong>{t('memoryDirLabel')}:</strong> {snap?.memoryRootDir ?? '($DSH_HOME/memory)'}
          </div>
          <div style={{ fontSize: '12px', opacity: 0.85, wordBreak: 'break-all' }}>
            <strong>{t('indexDirLabel')}:</strong> {snap?.externalIndexDir ?? '($DSH_HOME/cache/memory-index)'}
          </div>
        </section>

        <p style={{ fontSize: '12px', opacity: 0.7 }}>{t('slashHint')}</p>
      </div>
    )
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'apsis-memory',
        order: 76,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      MemorySettingsPanel,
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
