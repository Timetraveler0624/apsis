import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  AgentMemoryDiskSummary,
  ApsisMemorySnapshot,
  DeleteSessionCascadeOptions,
  DeleteSessionCascadePreview,
  DeleteSessionCascadeResult,
  ExportMemoryBundleActionOptions,
  ExportMemoryBundleResult,
  ForgetItemResult,
  GrowthProposalSummary,
  HistoricalSessionsPreview,
  ImportIsomorphicResult,
  ImportMemoryBundleActionOptions,
  ListGrowthProposalsOptions,
  ListMemoryFilesResult,
  ListMemoryItemsOptions,
  ListMemoryItemsResult,
  ListSessionItemsOptions,
  ListTombstonesOptions,
  ListTombstonesResult,
  JournalEntry,
  JournalMutationOptions,
  ListJournalEntriesOptions,
  ListJournalEntriesResult,
  UpdateJournalEntryOptions,
  MemoryClientActionRequest,
  MemoryEditableSettings,
  MemoryFileReadResult,
  MemorySearchResult,
  MemoryTraceEntry,
  PersonaVersionBackupSummary,
  PreviewHistoricalSessionsOptions,
  PurgeAgentMemoryResult,
  ReadDiagnosticTracesOptions,
  RememberActionOptions,
  RememberItemResult,
  SearchMemoryItemsOptions,
  SessionMemoryItemSummary,
  SessionMemoryMode,
  SessionOpeningMemoryOptions,
  SessionOpeningMemorySnapshot,
  UpdateMemoryItemOptions,
  UpdateMemoryItemResult,
} from '../types.js'

import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type MemoryLocaleKey,
} from './locales.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type MemoryLocaleKey }

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

const SNAPSHOT_ENDPOINT = '/api/apsis/memory/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/memory/actions'
const SETTINGS_FORM_ID = 'apsis-memory'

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
    options?: {
      readonly agentId?: string
      readonly scope?: 'agent' | 'shared'
      readonly sessionId?: string
      readonly reason?: string
      readonly expectedText?: string
    },
  ): Promise<ForgetItemResult>
  listSessionItems(
    sessionId: string,
    options?: ListSessionItemsOptions,
  ): Promise<readonly SessionMemoryItemSummary[]>
  getSessionOpeningMemory(
    sessionId: string,
    options?: SessionOpeningMemoryOptions,
  ): Promise<SessionOpeningMemorySnapshot>
  previewDeleteSession(sessionId: string, agentId?: string): Promise<DeleteSessionCascadePreview>
  deleteSession(
    sessionId: string,
    options?: string | DeleteSessionCascadeOptions,
  ): Promise<DeleteSessionCascadeResult>
  inspectAgentMemory(agentId: string): Promise<AgentMemoryDiskSummary>
  purgeAgentMemory(agentId: string): Promise<PurgeAgentMemoryResult>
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
  previewHistoricalSessions(
    options?: string | PreviewHistoricalSessionsOptions,
  ): Promise<HistoricalSessionsPreview>
  consolidateHistoricalSessions(options?: {
    readonly agentId?: string
    readonly sessionIds?: readonly string[]
    readonly maxSessions?: number
  }): Promise<unknown>
  listJournalEntries(options: ListJournalEntriesOptions): Promise<ListJournalEntriesResult>
  updateJournalEntry(options: UpdateJournalEntryOptions): Promise<JournalEntry>
  deleteJournalEntry(options: JournalMutationOptions): Promise<{ deleted: boolean }>
  listMemoryItems(options?: ListMemoryItemsOptions): Promise<ListMemoryItemsResult>
  searchMemory(options: SearchMemoryItemsOptions): Promise<MemorySearchResult>
  rememberItem(options: RememberActionOptions): Promise<RememberItemResult>
  updateMemoryItem(options: UpdateMemoryItemOptions): Promise<UpdateMemoryItemResult>
  listMemoryFiles(agentId?: string): Promise<ListMemoryFilesResult>
  readMemoryFile(relPath: string, agentId?: string): Promise<MemoryFileReadResult>
  listTombstones(options?: ListTombstonesOptions): Promise<ListTombstonesResult>
  listGrowthProposals(
    options?: string | ListGrowthProposalsOptions,
  ): Promise<readonly GrowthProposalSummary[]>
  listPersonaVersions(agentId?: string): Promise<readonly PersonaVersionBackupSummary[]>
  readDiagnosticTraces(options?: ReadDiagnosticTracesOptions): Promise<readonly MemoryTraceEntry[]>
  exportBundle(options: ExportMemoryBundleActionOptions): Promise<ExportMemoryBundleResult>
  importBundle(options: ImportMemoryBundleActionOptions): Promise<ImportIsomorphicResult>
  clearLastError(): Promise<{ readonly cleared: boolean }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisMemoryClient: ApsisMemoryClientService
  }
}

export const name = 'apsis-memory-client'
export const inject = ['slots', 'locale', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined = (
    ctx as unknown as { get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined }
  ).get('apsisCoreInfraClient')

  const store = createSnapshotStore<ApsisMemorySnapshot | null>(null)
  let directFetchGen = 0
  let activeDirectFetchController: AbortController | null = null

  const invalidateDirectFetches = (): void => {
    directFetchGen += 1
    if (activeDirectFetchController) {
      try {
        activeDirectFetchController.abort()
      } catch {
        // Ignore abort errors
      }
      activeDirectFetchController = null
    }
  }

  const bindInfraStream = (infra: OptionalCoreInfraStreamClient): (() => void) => {
    invalidateDirectFetches()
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
    invalidateDirectFetches()
    const myGen = directFetchGen
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    activeDirectFetchController = controller
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, {
        credentials: 'same-origin',
        ...(controller ? { signal: controller.signal } : {}),
      })
      if (!resp.ok || disposed || activeInfraClient || myGen !== directFetchGen) return
      const data = (await resp.json()) as ApsisMemorySnapshot
      if (!disposed && !activeInfraClient && myGen === directFetchGen) {
        store.set(data)
      }
    } catch {
      // Ignore transient/aborted errors
    } finally {
      if (activeDirectFetchController === controller) {
        activeDirectFetchController = null
      }
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const READ_ONLY_ACTIONS = new Set<MemoryClientActionRequest['action']>([
    'list_session_items',
    'get_session_opening_memory',
    'preview_delete_session',
    'inspect_agent_memory',
    'preview_historical_sessions',
    'list_journal_entries',
    'list_memory_items',
    'search_memory',
    'list_memory_files',
    'read_memory_file',
    'list_tombstones',
    'list_growth_proposals',
    'list_persona_versions',
    'read_diagnostic_traces',
    'export_bundle',
  ])

  const invokeAction = async <R = unknown>(
    request: MemoryClientActionRequest,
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
      availableSlugs?: readonly string[]
      snapshotDir?: string
    }
    if (!resp.ok || payload.ok === false) {
      const err = new Error(payload.error || `HTTP ${String(resp.status)} calling ${request.action}`)
      if (payload.code) {
        ;(err as Error & { code?: string }).code = payload.code
      }
      if (Array.isArray(payload.availableSlugs)) {
        ;(err as Error & { availableSlugs?: readonly string[] }).availableSlugs =
          payload.availableSlugs
      }
      if (typeof payload.snapshotDir === 'string' && payload.snapshotDir.length > 0) {
        ;(err as Error & { snapshotDir?: string }).snapshotDir = payload.snapshotDir
      }
      ;(err as Error & { statusCode?: number }).statusCode = resp.status
      throw err
    }
    if (!options?.skipRefresh && !READ_ONLY_ACTIONS.has(request.action)) {
      await refreshSnapshot()
    }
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
        ...(opts?.scope ? { scope: opts.scope } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.expectedText ? { expectedText: opts.expectedText } : {}),
      }),
    listSessionItems: (sessionId, opts) =>
      invokeAction<readonly SessionMemoryItemSummary[]>(
        {
          action: 'list_session_items',
          sessionId,
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          ...(opts?.includeInvalidated === undefined
            ? {}
            : { includeInvalidated: opts.includeInvalidated }),
        },
        { skipRefresh: true },
      ),
    getSessionOpeningMemory: (sessionId, opts) =>
      invokeAction<SessionOpeningMemorySnapshot>(
        {
          action: 'get_session_opening_memory',
          sessionId,
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        },
        { skipRefresh: true },
      ),
    previewDeleteSession: (sessionId, agentId) =>
      invokeAction<DeleteSessionCascadePreview>({
        action: 'preview_delete_session',
        sessionId,
        ...(agentId ? { agentId } : {}),
      }),
    deleteSession: (sessionId, options) => {
      const normalized = typeof options === 'string' ? { agentId: options } : options
      return invokeAction<DeleteSessionCascadeResult>({
        action: 'delete_session',
        sessionId,
        ...(normalized?.agentId ? { agentId: normalized.agentId } : {}),
        forbidLive: normalized?.forbidLive ?? true,
        ...(normalized?.activeSessionId ? { activeSessionId: normalized.activeSessionId } : {}),
        ...(normalized?.preserveMemory === true ? { preserveMemory: true } : {}),
        ...(normalized?.expectedOwnerAgentId
          ? { expectedOwnerAgentId: normalized.expectedOwnerAgentId }
          : {}),
        ...(normalized?.disallowGroup === true ? { disallowGroup: true } : {}),
      })
    },
    inspectAgentMemory: agentId =>
      invokeAction<AgentMemoryDiskSummary>(
        { action: 'inspect_agent_memory', agentId },
        { skipRefresh: true },
      ),
    purgeAgentMemory: agentId =>
      invokeAction<PurgeAgentMemoryResult>({
        action: 'purge_agent_memory',
        agentId,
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
    previewHistoricalSessions: options => {
      const normalized: PreviewHistoricalSessionsOptions =
        typeof options === 'string' ? { agentId: options } : (options ?? {})
      return invokeAction<HistoricalSessionsPreview>(
        {
          action: 'preview_historical_sessions',
          ...(normalized.agentId ? { agentId: normalized.agentId } : {}),
          ...(normalized.cursor !== undefined ? { cursor: normalized.cursor } : {}),
          ...(normalized.limit !== undefined ? { limit: normalized.limit } : {}),
        },
        { skipRefresh: true },
      )
    },
    consolidateHistoricalSessions: opts =>
      invokeAction({
        action: 'consolidate_historical_sessions',
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        ...(opts?.sessionIds ? { sessionIds: opts.sessionIds } : {}),
        ...(opts?.maxSessions === undefined ? {} : { maxSessions: opts.maxSessions }),
      }),
    listJournalEntries: opts => invokeAction({ ...opts, action: 'list_journal_entries' }),
    updateJournalEntry: opts => invokeAction({ ...opts, action: 'update_journal_entry' }),
    deleteJournalEntry: opts => invokeAction({ ...opts, action: 'delete_journal_entry' }),
    listMemoryItems: opts =>
      invokeAction<ListMemoryItemsResult>(
        {
          action: 'list_memory_items',
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          ...(opts?.scope ? { scope: opts.scope } : {}),
          ...(opts?.category ? { category: opts.category } : {}),
          ...(opts?.includeInvalidated === undefined
            ? {}
            : { includeInvalidated: opts.includeInvalidated }),
          ...(opts?.includeArchived === undefined ? {} : { includeArchived: opts.includeArchived }),
          ...(opts?.offset === undefined ? {} : { offset: opts.offset }),
          ...(opts?.limit === undefined ? {} : { limit: opts.limit }),
        },
        { skipRefresh: true },
      ),
    searchMemory: opts =>
      invokeAction<MemorySearchResult>(
        {
          action: 'search_memory',
          query: opts.query,
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(opts.scope ? { scope: opts.scope } : {}),
          ...(opts.limit === undefined ? {} : { limit: opts.limit }),
          ...(opts.includeShared === undefined ? {} : { includeShared: opts.includeShared }),
          ...(opts.includeInvalidated === undefined
            ? {}
            : { includeInvalidated: opts.includeInvalidated }),
          ...(opts.bypassGreetingShortCircuit === undefined
            ? {}
            : { bypassGreetingShortCircuit: opts.bypassGreetingShortCircuit }),
        },
        { skipRefresh: true },
      ),
    rememberItem: opts =>
      invokeAction<RememberItemResult>({
        action: 'remember_item',
        text: opts.text,
        ...(opts.category ? { category: opts.category } : {}),
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.supersedesItemId ? { supersedesItemId: opts.supersedesItemId } : {}),
        ...(opts.pinned === undefined ? {} : { pinned: opts.pinned }),
      }),
    updateMemoryItem: opts =>
      invokeAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        itemId: opts.itemId,
        text: opts.text,
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.expectedFileMtimeMs === undefined
          ? {}
          : { expectedFileMtimeMs: opts.expectedFileMtimeMs }),
        ...(opts.expectedFileSha256 === undefined
          ? {}
          : { expectedFileSha256: opts.expectedFileSha256 }),
        ...(opts.pinned === undefined ? {} : { pinned: opts.pinned }),
      }),
    listMemoryFiles: agentId =>
      invokeAction<ListMemoryFilesResult>(
        {
          action: 'list_memory_files',
          ...(agentId ? { agentId } : {}),
        },
        { skipRefresh: true },
      ),
    readMemoryFile: (relPath, agentId) =>
      invokeAction<MemoryFileReadResult>(
        {
          action: 'read_memory_file',
          relPath,
          ...(agentId ? { agentId } : {}),
        },
        { skipRefresh: true },
      ),
    listTombstones: opts =>
      invokeAction<ListTombstonesResult>(
        {
          action: 'list_tombstones',
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          ...(opts?.scope ? { scope: opts.scope } : {}),
          ...(opts?.limit === undefined ? {} : { limit: opts.limit }),
        },
        { skipRefresh: true },
      ),
    listGrowthProposals: options => {
      const normalized: ListGrowthProposalsOptions =
        typeof options === 'string' ? { agentId: options } : (options ?? {})
      return invokeAction<readonly GrowthProposalSummary[]>(
        {
          action: 'list_growth_proposals',
          ...(normalized.agentId ? { agentId: normalized.agentId } : {}),
          ...(normalized.status ? { status: normalized.status } : {}),
        },
        { skipRefresh: true },
      )
    },
    listPersonaVersions: agentId =>
      invokeAction<readonly PersonaVersionBackupSummary[]>(
        {
          action: 'list_persona_versions',
          ...(agentId ? { agentId } : {}),
        },
        { skipRefresh: true },
      ),
    readDiagnosticTraces: opts =>
      invokeAction<readonly MemoryTraceEntry[]>(
        {
          action: 'read_diagnostic_traces',
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts?.kind ? { kind: opts.kind } : {}),
          ...(opts?.limit === undefined ? {} : { limit: opts.limit }),
        },
        { skipRefresh: true },
      ),
    exportBundle: opts =>
      invokeAction<ExportMemoryBundleResult>(
        {
          action: 'export_bundle',
          destinationDir: opts.destinationDir,
          ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
          ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
        },
        { skipRefresh: true },
      ),
    importBundle: opts =>
      invokeAction<ImportIsomorphicResult>({
        action: 'import_bundle',
        sourceBundleDir: opts.sourceBundleDir,
        ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
        ...(opts.sourceAgentId !== undefined ? { sourceAgentId: opts.sourceAgentId } : {}),
        ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
        ...(opts.includeShared !== undefined ? { includeShared: opts.includeShared } : {}),
      }),
    clearLastError: () =>
      invokeAction<{ readonly cleared: boolean }>({
        action: 'clear_last_error',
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
    invalidateDirectFetches()
    detachImmediate?.()
    detachImmediate = undefined
  }
}

export default {
  name,
  inject,
  apply,
}
