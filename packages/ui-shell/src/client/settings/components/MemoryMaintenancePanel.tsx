import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ApsisHistoricalSessionPreviewItemLike,
  ApsisHistoricalSessionsPreviewLike,
  ApsisMemoryFileReadResultLike,
  ApsisMemoryTombstoneEntryLike,
  ApsisMemoryTraceEntryLike,
  ApsisMemoryTraceEventKind,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import {
  formatCompactNumber,
  formatErrorMessage,
  formatMemoryTimestamp,
  MemoryConfirmModal,
  MemoryInspectorDrawer,
} from '../../memory-page/components/MemoryPageShared.js'
import {
  extractAmbiguousBundleSlugs,
  isAmbiguousBundleAgentError,
} from '../../memory-page/types.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import {
  canPickLocalDirectory,
  pickLocalDirectory,
} from '../../shared/local-path-picker.js'
import type {
  SettingsMemorySectionAdapter,
  SettingsMemoryState,
} from '../types.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsCheckbox,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsProgressBar,
  SettingsRow,
  SettingsSegment,
  SettingsSelect,
} from './SettingsControls.js'
import css from './MemoryMaintenancePanel.module.css'

const HISTORICAL_PAGE_LIMIT = 15
const MAX_CONSOLIDATE_BATCH = 50
const TOMBSTONES_LIMIT = 80
const TRACES_LIMIT = 80

type TraceKindFilter = 'all' | ApsisMemoryTraceEventKind

function resolveConflictOwnerAgent(relPath: string, fallbackAgentId: string): string {
  const m = /^agents\/([^/]+)\//u.exec(relPath.replace(/\\/g, '/'))
  return m?.[1] ?? fallbackAgentId
}

function isConflictVisibleForAgent(relPath: string, agentId: string): boolean {
  const norm = relPath.replace(/\\/g, '/')
  if (norm.startsWith('shared/')) return true
  const m = /^agents\/([^/]+)\//u.exec(norm)
  if (!m) return true
  return m[1] === agentId
}

interface NoticeState {
  readonly tone: 'info' | 'warn' | 'danger' | 'success'
  readonly message: string
}

function traceKindLabelKey(kind: ApsisMemoryTraceEventKind): ApsisShellLocaleKey {
  switch (kind) {
    case 'recall':
      return 'memoryPage.dreaming.traces.kind.recall'
    case 'dreaming':
      return 'memoryPage.dreaming.traces.kind.dreaming'
    case 'governance':
      return 'memoryPage.dreaming.traces.kind.governance'
    case 'error':
      return 'memoryPage.dreaming.traces.kind.error'
  }
}

const TRACE_ACTION_LABEL_KEYS: Readonly<Record<string, ApsisShellLocaleKey>> = {
  run_dreaming: 'memoryPage.dreaming.traces.action.run_dreaming',
  forget_item: 'memoryPage.dreaming.traces.action.forget_item',
  remember: 'memoryPage.dreaming.traces.action.remember',
  remember_item: 'memoryPage.dreaming.traces.action.remember',
  memory_remember: 'memoryPage.dreaming.traces.action.remember',
  update_item: 'memoryPage.dreaming.traces.action.update_item',
  update_memory_item: 'memoryPage.dreaming.traces.action.update_item',
  recall: 'memoryPage.dreaming.traces.action.recall',
  recall_context: 'memoryPage.dreaming.traces.action.recall',
  pre_step: 'memoryPage.dreaming.traces.action.recall',
  pre_step_recall: 'memoryPage.dreaming.traces.action.recall',
  search: 'memoryPage.dreaming.traces.action.search',
  consolidate_historical: 'memoryPage.dreaming.traces.action.consolidate_historical',
  consolidate_historical_sessions: 'memoryPage.dreaming.traces.action.consolidate_historical',
  export_bundle: 'memoryPage.dreaming.traces.action.export_bundle',
  memory_export_bundle: 'memoryPage.dreaming.traces.action.export_bundle',
  import_bundle: 'memoryPage.dreaming.traces.action.import_bundle',
  memory_import_bundle: 'memoryPage.dreaming.traces.action.import_bundle',
  delete_session_cascade: 'memoryPage.dreaming.traces.action.delete_session',
  read: 'memoryPage.dreaming.traces.action.read_file',
  btw_session_promoted: 'memoryPage.dreaming.traces.action.session_mode',
  fork_mode_locked: 'memoryPage.dreaming.traces.action.session_mode',
  fork_readonly_locked: 'memoryPage.dreaming.traces.action.session_mode',
}

const TRACE_OUTCOME_LABEL_KEYS: Readonly<Record<string, ApsisShellLocaleKey>> = {
  completed: 'memoryPage.dreaming.traces.outcome.completed',
  updated: 'memoryPage.dreaming.traces.outcome.updated',
  updated_degraded: 'memoryPage.dreaming.traces.outcome.updated',
  exported: 'memoryPage.dreaming.traces.outcome.exported',
  imported: 'memoryPage.dreaming.traces.outcome.imported',
  imported_with_reconcile_errors: 'memoryPage.dreaming.traces.outcome.imported',
  purged: 'memoryPage.dreaming.traces.outcome.purged',
  readonly: 'memoryPage.dreaming.traces.outcome.readonly',
  stopped_by_budget: 'memoryPage.dreaming.traces.outcome.budget_stopped',
  stopped_by_daily_budget: 'memoryPage.dreaming.traces.outcome.budget_stopped',
  tombstoned: 'memoryPage.dreaming.traces.outcome.tombstoned',
  skipped: 'memoryPage.dreaming.traces.outcome.skipped',
  saved: 'memoryPage.dreaming.traces.outcome.saved',
  deduplicated: 'memoryPage.dreaming.traces.outcome.deduplicated',
  failed: 'memoryPage.dreaming.traces.outcome.failed',
  aborted_or_failed: 'memoryPage.dreaming.traces.outcome.failed',
  hydration_failed: 'memoryPage.dreaming.traces.outcome.failed',
  error: 'memoryPage.dreaming.traces.outcome.error',
  hit: 'memoryPage.dreaming.traces.outcome.hit',
  miss: 'memoryPage.dreaming.traces.outcome.miss',
}

function formatTraceActionLabel(raw: string, t: ShellTranslate): string {
  const key = TRACE_ACTION_LABEL_KEYS[raw.trim().toLowerCase()]
  return key ? t(key) : raw
}

function formatTraceOutcomeLabel(raw: string, t: ShellTranslate): string {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  const exactKey = TRACE_OUTCOME_LABEL_KEYS[lower]
  if (exactKey) return t(exactKey)
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx > 0) {
    const prefixKey = TRACE_OUTCOME_LABEL_KEYS[trimmed.slice(0, colonIdx).trim().toLowerCase()]
    const detail = trimmed.slice(colonIdx + 1).trim()
    if (prefixKey) {
      return detail ? `${t(prefixKey)} · ${detail}` : t(prefixKey)
    }
  }
  return raw
}

export interface MemoryMaintenancePanelProps {
  readonly memoryAdapter: SettingsMemorySectionAdapter
  readonly state: SettingsMemoryState
  readonly effectiveEnabled?: boolean
  readonly t: ShellTranslate
}

export function MemoryMaintenancePanel({
  memoryAdapter,
  state,
  effectiveEnabled,
  t,
}: MemoryMaintenancePanelProps): ReactNode {
  const { snapshot, agents } = state

  const partnerOptions = useMemo(() => {
    const out: Array<{ readonly agentId: string; readonly displayName: string }> = []
    const seen = new Set<string>()
    for (const p of agents ?? []) {
      if (!p.agentId || seen.has(p.agentId)) continue
      seen.add(p.agentId)
      out.push({ agentId: p.agentId, displayName: p.displayName || p.agentId })
    }
    for (const id of Object.keys(snapshot?.agents ?? {})) {
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({ agentId: id, displayName: id })
    }
    if (out.length === 0) {
      const fallback = snapshot?.defaultAgentId || 'default'
      out.push({ agentId: fallback, displayName: fallback })
    }
    return out
  }, [agents, snapshot?.agents, snapshot?.defaultAgentId])

  const partnerNameCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const p of partnerOptions) {
      const name = p.displayName.trim() || p.agentId
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return counts
  }, [partnerOptions])

  const defaultPartnerId = useMemo(
    () =>
      partnerOptions.find(p => p.agentId === snapshot?.defaultAgentId)?.agentId ??
      partnerOptions[0]?.agentId ??
      'default',
    [partnerOptions, snapshot?.defaultAgentId],
  )

  const [selectedAgentId, setSelectedAgentId] = useState(defaultPartnerId)

  useEffect(() => {
    if (!partnerOptions.some(p => p.agentId === selectedAgentId)) {
      setSelectedAgentId(defaultPartnerId)
    }
  }, [partnerOptions, selectedAgentId, defaultPartnerId])

  const selectedPartnerLabel =
    partnerOptions.find(p => p.agentId === selectedAgentId)?.displayName ?? selectedAgentId
  const partnerSelectId = useId()

  return (
    <div className={css.root} data-testid="settings-memory-maintenance-panel">
      {/* Target partner selector — same card title hierarchy as Manual Consolidation & Historical Backfill */}
      <SettingsCard
        title={t('settings.memory.maintenance.targetPartner')}
        description={t('settings.memory.maintenance.targetPartnerDesc')}
        actions={
          <SettingsSelect
            id={partnerSelectId}
            value={selectedAgentId}
            aria-label={t('settings.memory.maintenance.targetPartner')}
            data-testid="maintenance-partner-select"
            onChange={e => setSelectedAgentId(e.target.value)}
          >
            {partnerOptions.map(p => {
              const cleanName = p.displayName.trim() || p.agentId
              const needsDisambiguation =
                (partnerNameCounts.get(cleanName) ?? 0) > 1 &&
                p.agentId !== 'default' &&
                cleanName !== p.agentId
              return (
                <option key={p.agentId} value={p.agentId}>
                  {needsDisambiguation ? `${cleanName} (${p.agentId})` : cleanName}
                </option>
              )
            })}
          </SettingsSelect>
        }
      />

      <PartnerMaintenanceBody
        key={selectedAgentId}
        memoryAdapter={memoryAdapter}
        state={state}
        effectiveEnabled={effectiveEnabled}
        selectedAgentId={selectedAgentId}
        selectedPartnerLabel={selectedPartnerLabel}
        t={t}
      />
    </div>
  )
}

interface PartnerMaintenanceBodyProps {
  readonly memoryAdapter: SettingsMemorySectionAdapter
  readonly state: SettingsMemoryState
  readonly effectiveEnabled?: boolean
  readonly selectedAgentId: string
  readonly selectedPartnerLabel: string
  readonly t: ShellTranslate
}

function PartnerMaintenanceBody({
  memoryAdapter,
  state,
  effectiveEnabled,
  selectedAgentId,
  selectedPartnerLabel,
  t,
}: PartnerMaintenanceBodyProps): ReactNode {
  const { snapshot, formValues } = state
  const memoryEnabled = effectiveEnabled ?? formValues.enabled
  const revision = snapshot?.revision ?? 0
  const lastMemoryError = snapshot?.lastError ?? null
  const agentView = snapshot?.agents?.[selectedAgentId]
  const dreaming = agentView?.dreaming
  const dreamingState = dreaming?.state ?? 'idle'

  // 1. Manual Dreaming + Last Error state
  const [runBusy, setRunBusy] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [runNotice, setRunNotice] = useState<NoticeState | null>(null)
  const [clearErrBusy, setClearErrBusy] = useState(false)

  // 2. Historical Backfill state
  const [histPreview, setHistPreview] = useState<ApsisHistoricalSessionsPreviewLike | null>(null)
  const [histItems, setHistItems] = useState<readonly ApsisHistoricalSessionPreviewItemLike[]>([])
  const [histNextCursor, setHistNextCursor] = useState<string | null>(null)
  const [histHasMore, setHistHasMore] = useState(false)
  const [histScanning, setHistScanning] = useState(false)
  const [histLoadingMore, setHistLoadingMore] = useState(false)
  const [histError, setHistError] = useState<string | null>(null)
  const [selectedSessionIds, setSelectedSessionIds] = useState<ReadonlySet<string>>(() => new Set())
  const [consolidating, setConsolidating] = useState(false)
  const [consolidateNotice, setConsolidateNotice] = useState<NoticeState | null>(null)

  // 3. Bundle export / import state
  const [exportDir, setExportDir] = useState('')
  const [exportOverwrite, setExportOverwrite] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [exportNotice, setExportNotice] = useState<NoticeState | null>(null)
  const [importDir, setImportDir] = useState('')
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge')
  const [importIncludeShared, setImportIncludeShared] = useState(false)
  const [importSourceAgentId, setImportSourceAgentId] = useState('')
  const [ambiguousSlugs, setAmbiguousSlugs] = useState<readonly string[]>([])
  const [importBusy, setImportBusy] = useState(false)
  const [importNotice, setImportNotice] = useState<NoticeState | null>(null)
  const [replaceModalOpen, setReplaceModalOpen] = useState(false)

  // 4. Conflicts & Forgotten Records (formerly Tombstones, lazy-loaded on expand)
  const [conflictDrawerPath, setConflictDrawerPath] = useState<string | null>(null)
  const [conflictFileContent, setConflictFileContent] =
    useState<ApsisMemoryFileReadResultLike | null>(null)
  const [conflictFileLoading, setConflictFileLoading] = useState(false)
  const [conflictFileError, setConflictFileError] = useState<string | null>(null)
  const [forgottenOpen, setForgottenOpen] = useState(false)
  const [forgottenLoadedOnce, setForgottenLoadedOnce] = useState(false)
  const [forgottenScope, setForgottenScope] = useState<'shared' | 'agent'>('shared')
  const [forgottenEpoch, setForgottenEpoch] = useState(0)
  const [forgottenEntries, setForgottenEntries] = useState<
    readonly ApsisMemoryTombstoneEntryLike[]
  >([])
  const [forgottenTotal, setForgottenTotal] = useState(0)
  const [forgottenResultScope, setForgottenResultScope] = useState<string | null>(null)
  const [forgottenLoading, setForgottenLoading] = useState(false)
  const [forgottenError, setForgottenError] = useState<string | null>(null)

  // 5. Diagnostic Traces (sorted newest-first, lazy-loaded on expand)
  const [tracesOpen, setTracesOpen] = useState(false)
  const [tracesLoadedOnce, setTracesLoadedOnce] = useState(false)
  const [traceFilter, setTraceFilter] = useState<TraceKindFilter>('all')
  const [tracesEpoch, setTracesEpoch] = useState(0)
  const [traces, setTraces] = useState<readonly ApsisMemoryTraceEntryLike[]>([])
  const [tracesResultScope, setTracesResultScope] = useState<string | null>(null)
  const [tracesLoading, setTracesLoading] = useState(false)
  const [tracesError, setTracesError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const histReqRef = useRef(0)
  const forgottenReqRef = useRef(0)
  const traceReqRef = useRef(0)
  const forgottenLoadedKeyRef = useRef<string | null>(null)
  const tracesLoadedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleToggleForgotten = useCallback((nextOpen: boolean): void => {
    setForgottenOpen(nextOpen)
  }, [])

  const handleToggleTraces = useCallback((nextOpen: boolean): void => {
    setTracesOpen(nextOpen)
  }, [])

  const currentForgottenScope = `${selectedAgentId}:${forgottenScope}`
  const currentTracesScope = `${selectedAgentId}:${traceFilter}`
  const forgottenFetchKey = `${currentForgottenScope}:${String(revision)}:${String(forgottenEpoch)}`
  const tracesFetchKey = `${currentTracesScope}:${String(revision)}:${String(tracesEpoch)}`

  const loadForgottenRecords = useCallback(
    async (fetchKey: string, resultScope: string) => {
      if (!memoryAdapter.listTombstones) return
      const reqId = ++forgottenReqRef.current
      setForgottenLoading(true)
      setForgottenError(null)
      try {
        const res = await memoryAdapter.listTombstones({
          scope: forgottenScope,
          ...(forgottenScope === 'agent' ? { agentId: selectedAgentId } : {}),
          limit: TOMBSTONES_LIMIT,
        })
        if (!mountedRef.current || reqId !== forgottenReqRef.current) return
        forgottenLoadedKeyRef.current = fetchKey
        setForgottenEntries(res.entries)
        setForgottenTotal(res.total)
        setForgottenResultScope(resultScope)
        setForgottenLoadedOnce(true)
      } catch (err) {
        if (!mountedRef.current || reqId !== forgottenReqRef.current) return
        if (forgottenLoadedKeyRef.current === fetchKey) {
          forgottenLoadedKeyRef.current = null
        }
        setForgottenError(formatErrorMessage(err))
      } finally {
        if (mountedRef.current && reqId === forgottenReqRef.current) {
          setForgottenLoading(false)
        }
      }
    },
    [forgottenScope, memoryAdapter, selectedAgentId],
  )

  const loadTraces = useCallback(
    async (fetchKey: string, resultScope: string) => {
      if (!memoryAdapter.readDiagnosticTraces) return
      const reqId = ++traceReqRef.current
      setTracesLoading(true)
      setTracesError(null)
      try {
        const list = await memoryAdapter.readDiagnosticTraces({
          agentId: selectedAgentId,
          ...(traceFilter === 'all' ? {} : { kind: traceFilter }),
          limit: TRACES_LIMIT,
        })
        if (!mountedRef.current || reqId !== traceReqRef.current) return
        // Display newest traces first (readRecent returns chronological oldest -> newest).
        tracesLoadedKeyRef.current = fetchKey
        setTraces([...list].reverse())
        setTracesResultScope(resultScope)
        setTracesLoadedOnce(true)
      } catch (err) {
        if (!mountedRef.current || reqId !== traceReqRef.current) return
        if (tracesLoadedKeyRef.current === fetchKey) {
          tracesLoadedKeyRef.current = null
        }
        setTracesError(formatErrorMessage(err))
      } finally {
        if (mountedRef.current && reqId === traceReqRef.current) {
          setTracesLoading(false)
        }
      }
    },
    [memoryAdapter, selectedAgentId, traceFilter],
  )

  useEffect(() => {
    if (!forgottenOpen) {
      forgottenReqRef.current += 1
      setForgottenLoading(false)
      return
    }
    if (forgottenLoadedKeyRef.current === forgottenFetchKey) {
      // P2-04: Invalidate any in-flight request from another scope (A -> B -> A) before honoring cache hit.
      forgottenReqRef.current += 1
      setForgottenLoading(false)
      setForgottenError(null)
      return
    }
    void loadForgottenRecords(forgottenFetchKey, currentForgottenScope)
  }, [forgottenOpen, forgottenFetchKey, currentForgottenScope, loadForgottenRecords])

  useEffect(() => {
    if (!tracesOpen) {
      traceReqRef.current += 1
      setTracesLoading(false)
      return
    }
    if (tracesLoadedKeyRef.current === tracesFetchKey) {
      // P2-04: Invalidate any in-flight request from another filter (A -> B -> A) before honoring cache hit.
      traceReqRef.current += 1
      setTracesLoading(false)
      setTracesError(null)
      return
    }
    void loadTraces(tracesFetchKey, currentTracesScope)
  }, [tracesOpen, tracesFetchKey, currentTracesScope, loadTraces])

  const visibleForgottenEntries =
    forgottenResultScope === currentForgottenScope ? forgottenEntries : []
  const visibleForgottenTotal =
    forgottenResultScope === currentForgottenScope ? forgottenTotal : 0
  const visibleTraces = tracesResultScope === currentTracesScope ? traces : []

  // Load conflict file content when drawer opens
  useEffect(() => {
    if (!conflictDrawerPath || !memoryAdapter.readFile) {
      setConflictFileContent(null)
      setConflictFileError(null)
      setConflictFileLoading(false)
      return
    }
    let cancelled = false
    setConflictFileLoading(true)
    setConflictFileError(null)
    const readOwnerAgentId = resolveConflictOwnerAgent(conflictDrawerPath, selectedAgentId)
    void memoryAdapter
      .readFile(conflictDrawerPath, readOwnerAgentId)
      .then(res => {
        if (cancelled) return
        setConflictFileContent(res)
        setConflictFileLoading(false)
      })
      .catch(err => {
        if (cancelled) return
        setConflictFileError(formatErrorMessage(err))
        setConflictFileLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [conflictDrawerPath, memoryAdapter, selectedAgentId])

  const exportDirId = useId()
  const importDirId = useId()
  const importSourceId = useId()
  const canPickDir = canPickLocalDirectory()

  // Handlers
  const handleRunDreamingNow = async (): Promise<void> => {
    if (!memoryEnabled || runBusy || !memoryAdapter.runDreaming) return
    setRunBusy(true)
    setRunError(null)
    setRunNotice(null)
    try {
      const rawRes = await memoryAdapter.runDreaming(selectedAgentId)
      if (!mountedRef.current) return
      setTracesEpoch(prev => prev + 1)
      const rec =
        rawRes && typeof rawRes === 'object' ? (rawRes as Record<string, unknown>) : null
      const num = (key: string): number => (typeof rec?.[key] === 'number' ? (rec[key] as number) : 0)
      const processed = num('processedSessions')
      const componentUpdates =
        num('addedCount') +
        num('supersededCount') +
        num('proofIncrementedCount') +
        num('promotedCount') +
        num('journalAppendedCount') +
        num('growthProposalsCount') +
        num('archivedExpiredCount')
      const updated =
        componentUpdates > 0
          ? componentUpdates
          : typeof rec?.updatedItemsCount === 'number'
            ? rec.updatedItemsCount
            : typeof rec?.appliedOperations === 'number'
              ? rec.appliedOperations
              : 0
      const failedParse = num('failedParseCount')
      const remainingBacklog = num('remainingBacklogSessions')
      const stoppedByBudget = rec?.stoppedByTokenBudget === true

      if (processed <= 0) {
        if (failedParse > 0 || stoppedByBudget || remainingBacklog > 0) {
          setRunNotice({
            tone: 'warn',
            message: t('memoryPage.dreaming.runIncompleteNotice', {
              remaining: Math.max(remainingBacklog, failedParse),
            }),
          })
        } else {
          setRunNotice({ tone: 'info', message: t('memoryPage.dreaming.runNoPending') })
        }
      } else if (updated > 0) {
        setRunNotice({
          tone: 'success',
          message: t('memoryPage.dreaming.runCompletedWithUpdates', {
            sessions: processed,
            updated,
          }),
        })
      } else {
        setRunNotice({
          tone: 'info',
          message: t('memoryPage.dreaming.runCompletedNoChanges', {
            sessions: processed,
          }),
        })
      }
    } catch (err) {
      if (mountedRef.current) setRunError(formatErrorMessage(err))
    } finally {
      if (mountedRef.current) setRunBusy(false)
    }
  }

  const handleClearLastError = async (): Promise<void> => {
    if (clearErrBusy || !memoryAdapter.clearLastError) return
    setClearErrBusy(true)
    try {
      await memoryAdapter.clearLastError()
    } catch (err) {
      if (mountedRef.current) setRunError(formatErrorMessage(err))
    } finally {
      if (mountedRef.current) setClearErrBusy(false)
    }
  }

  const handleScanHistorical = async (
    append = false,
    opts?: { readonly keepNotice?: boolean; readonly retainSelectionIds?: ReadonlySet<string> },
  ): Promise<void> => {
    if (!memoryAdapter.previewHistoricalSessions) return
    const reqId = ++histReqRef.current
    if (append) setHistLoadingMore(true)
    else {
      setHistLoadingMore(false)
      setHistScanning(true)
      setHistError(null)
      if (!opts?.keepNotice) {
        setConsolidateNotice(null)
      }
    }
    try {
      const res = await memoryAdapter.previewHistoricalSessions({
        agentId: selectedAgentId,
        ...(append && histNextCursor ? { cursor: histNextCursor } : {}),
        limit: HISTORICAL_PAGE_LIMIT,
      })
      if (!mountedRef.current || reqId !== histReqRef.current) return
      setHistPreview(res)
      setHistItems(prev => {
        if (!append) return res.items
        const seen = new Set(prev.map(i => i.sessionId))
        return [...prev, ...res.items.filter(i => !seen.has(i.sessionId))]
      })
      setHistNextCursor(res.nextCursor)
      setHistHasMore(res.hasMore)
      if (!append) {
        if (opts?.retainSelectionIds && opts.retainSelectionIds.size > 0) {
          const stillPresent = new Set(res.items.map(i => i.sessionId))
          const retained = new Set<string>()
          for (const sid of opts.retainSelectionIds) {
            if (stillPresent.has(sid)) retained.add(sid)
          }
          setSelectedSessionIds(retained)
        } else {
          setSelectedSessionIds(new Set())
        }
      }
    } catch (err) {
      if (mountedRef.current && reqId === histReqRef.current) {
        setHistError(formatErrorMessage(err))
      }
    } finally {
      if (mountedRef.current && reqId === histReqRef.current) {
        setHistScanning(false)
        setHistLoadingMore(false)
      }
    }
  }

  const handleConsolidateSelected = async (): Promise<void> => {
    if (
      !memoryEnabled ||
      consolidating ||
      selectedSessionIds.size === 0 ||
      !memoryAdapter.consolidateHistoricalSessions
    ) {
      return
    }
    setConsolidating(true)
    setHistError(null)
    setConsolidateNotice(null)
    try {
      const allSelected = [...selectedSessionIds]
      const batch = allSelected.slice(0, MAX_CONSOLIDATE_BATCH)
      const deferredCount = Math.max(0, allSelected.length - batch.length)
      const rawRes = await memoryAdapter.consolidateHistoricalSessions({
        agentId: selectedAgentId,
        sessionIds: batch,
      })
      if (!mountedRef.current) return
      const res = (rawRes && typeof rawRes === 'object' ? rawRes : null) as {
        readonly processedSessions?: number
        readonly remainingBacklogSessions?: number
        readonly failedParseCount?: number
        readonly stoppedByTokenBudget?: boolean
      } | null
      const processed = typeof res?.processedSessions === 'number' ? res.processedSessions : batch.length
      const backendRemaining =
        typeof res?.remainingBacklogSessions === 'number' ? res.remainingBacklogSessions : 0
      const failedCount = typeof res?.failedParseCount === 'number' ? res.failedParseCount : 0
      const stoppedByBudget = Boolean(res?.stoppedByTokenBudget)
      const remainingTotal = Math.max(deferredCount, backendRemaining)

      let nextNotice: NoticeState
      if (processed === 0 && (stoppedByBudget || failedCount > 0 || remainingTotal > 0)) {
        nextNotice = {
          tone: 'warn',
          message: t('memoryPage.dreaming.historical.consolidateNone'),
        }
      } else if (remainingTotal > 0 || stoppedByBudget || failedCount > 0) {
        nextNotice = {
          tone: 'warn',
          message: t('memoryPage.dreaming.historical.consolidatePartial', {
            processed,
            remaining: Math.max(remainingTotal, failedCount),
          }),
        }
      } else {
        nextNotice = {
          tone: 'success',
          message: t('memoryPage.dreaming.historical.consolidateDone', { processed }),
        }
      }

      setConsolidateNotice(nextNotice)
      setTracesEpoch(prev => prev + 1)
      const retain = remainingTotal > 0 || stoppedByBudget || failedCount > 0 ? new Set(allSelected) : undefined
      await handleScanHistorical(false, {
        keepNotice: true,
        ...(retain ? { retainSelectionIds: retain } : {}),
      })
    } catch (err) {
      if (mountedRef.current) setHistError(formatErrorMessage(err))
    } finally {
      if (mountedRef.current) setConsolidating(false)
    }
  }

  const handlePickDir = async (target: 'export' | 'import'): Promise<void> => {
    if (!canPickDir) return
    try {
      const current = target === 'export' ? exportDir.trim() : importDir.trim()
      const res = await pickLocalDirectory({
        title:
          target === 'export'
            ? t('memoryPage.bundle.dirLabel')
            : t('memoryPage.bundle.sourceDirLabel'),
        ...(current ? { defaultPath: current } : {}),
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        if (res.error) {
          if (target === 'export') setExportNotice({ tone: 'danger', message: res.error })
          else setImportNotice({ tone: 'danger', message: res.error })
        }
        return
      }
      if (!res.canceled && res.path) {
        if (target === 'export') {
          setExportDir(res.path)
          setExportNotice(null)
        } else {
          setImportDir(res.path)
          setAmbiguousSlugs([])
          setImportSourceAgentId('')
          setImportNotice(null)
        }
      }
    } catch (err) {
      if (!mountedRef.current) return
      const notice: NoticeState = { tone: 'danger', message: formatErrorMessage(err) }
      if (target === 'export') setExportNotice(notice)
      else setImportNotice(notice)
    }
  }

  const handleExportBundle = async (): Promise<void> => {
    if (exportBusy || !memoryAdapter.exportBundle) return
    const trimmedDir = exportDir.trim()
    if (!trimmedDir) {
      setExportNotice({ tone: 'danger', message: t('memoryPage.bundle.dirRequired') })
      return
    }
    setExportBusy(true)
    setExportNotice(null)
    try {
      const res = await memoryAdapter.exportBundle({
        agentId: selectedAgentId,
        destinationDir: trimmedDir,
        overwrite: exportOverwrite,
      })
      if (!mountedRef.current) return
      setTracesEpoch(prev => prev + 1)
      setExportNotice({
        tone: 'success',
        message: t('memoryPage.bundle.exportSuccess', {
          count: res.exportedFiles.length,
          dir: res.destinationDir,
        }),
      })
    } catch (err) {
      if (mountedRef.current) {
        setExportNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) setExportBusy(false)
    }
  }

  const executeImportBundle = async (): Promise<void> => {
    if (!memoryEnabled || importBusy || !memoryAdapter.importBundle) return
    const trimmedDir = importDir.trim()
    if (!trimmedDir) {
      setImportNotice({ tone: 'danger', message: t('memoryPage.bundle.dirRequired') })
      return
    }
    setImportBusy(true)
    setImportNotice(null)
    try {
      const trimmedSource = importSourceAgentId.trim()
      const res = await memoryAdapter.importBundle({
        agentId: selectedAgentId,
        sourceBundleDir: trimmedDir,
        mode: importMode,
        includeShared: importIncludeShared,
        ...(trimmedSource ? { sourceAgentId: trimmedSource } : {}),
      })
      if (!mountedRef.current) return
      setReplaceModalOpen(false)
      setAmbiguousSlugs([])
      const modeLabel =
        res.modeUsed === 'replace'
          ? t('memoryPage.bundle.modeReplace')
          : t('memoryPage.bundle.modeMerge')
      setImportNotice({
        tone: 'success',
        message: res.snapshotDir
          ? t('memoryPage.bundle.importSuccessWithSnapshot', {
              mode: modeLabel,
              count: res.importedFiles.length,
              snapshotDir: res.snapshotDir,
            })
          : t('memoryPage.bundle.importSuccess', {
              mode: modeLabel,
              count: res.importedFiles.length,
            }),
      })
      setForgottenEpoch(prev => prev + 1)
      setTracesEpoch(prev => prev + 1)
    } catch (err) {
      if (!mountedRef.current) return
      setReplaceModalOpen(false)
      const slugs = extractAmbiguousBundleSlugs(err)
      if (slugs && slugs.length > 0) {
        setAmbiguousSlugs(slugs)
        setImportSourceAgentId(prev => (prev && slugs.includes(prev) ? prev : slugs[0] ?? ''))
        setImportNotice({ tone: 'warn', message: t('memoryPage.bundle.ambiguousHint') })
      } else if (isAmbiguousBundleAgentError(err)) {
        setImportNotice({ tone: 'warn', message: t('memoryPage.bundle.ambiguousHint') })
      } else {
        setImportNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) setImportBusy(false)
    }
  }

  const handleRequestImportBundle = (): void => {
    if (!memoryEnabled || importBusy) return
    if (!importDir.trim()) {
      setImportNotice({ tone: 'danger', message: t('memoryPage.bundle.dirRequired') })
      return
    }
    if (importMode === 'replace') {
      setReplaceModalOpen(true)
      return
    }
    void executeImportBundle()
  }

  const selectedHistoricalTokens = useMemo(
    () =>
      histItems.reduce(
        (sum, item) => (selectedSessionIds.has(item.sessionId) ? sum + item.estimatedInputTokens : sum),
        0,
      ),
    [histItems, selectedSessionIds],
  )

  const conflictFiles = useMemo(
    () =>
      (snapshot?.conflictFiles ?? []).filter(relPath =>
        isConflictVisibleForAgent(relPath, selectedAgentId),
      ),
    [snapshot?.conflictFiles, selectedAgentId],
  )
  const duplicateEntries = useMemo(() => {
    const ids = snapshot?.agents?.[selectedAgentId]?.duplicateItemIds
    if (!ids || ids.length === 0) return []
    return [{ agentId: selectedAgentId, ids }]
  }, [snapshot?.agents, selectedAgentId])

  const progressRatio =
    dreaming?.progress && dreaming.progress.total > 0
      ? Math.max(0, Math.min(1, dreaming.progress.done / dreaming.progress.total))
      : 0

  return (
    <>

      {lastMemoryError && (
        <SettingsBanner
          tone="danger"
          data-testid="maintenance-last-error"
          action={
            memoryAdapter.clearLastError && (
              <SettingsButton
                size="sm"
                variant="default"
                disabled={clearErrBusy}
                data-testid="maintenance-clear-error-btn"
                onClick={() => void handleClearLastError()}
              >
                {t('memoryPage.dreaming.error.clear')}
              </SettingsButton>
            )
          }
        >
          <strong>{t('memoryPage.dreaming.error.title')}</strong>
          {` [${lastMemoryError.where}] ${lastMemoryError.message}`}
        </SettingsBanner>
      )}

      {/* 1. Manual Dreaming */}
      <SettingsCard
        title={t('settings.memory.maintenance.dreamingTitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="default"
            disabled={!memoryEnabled || runBusy || dreamingState === 'running' || !memoryAdapter.runDreaming}
            data-testid="maintenance-run-dreaming-btn"
            onClick={() => void handleRunDreamingNow()}
          >
            {runBusy || dreamingState === 'running'
              ? t('memoryPage.dreaming.running')
              : t('memoryPage.dreaming.runNow')}
          </SettingsButton>
        }
        data-testid="maintenance-dreaming-card"
      >
        <div className={css.statusMetaRow}>
          <SettingsBadge
            tone={
              dreamingState === 'running'
                ? 'warm'
                : dreamingState === 'queued'
                  ? 'warn'
                  : 'neutral'
            }
            dot
          >
            {dreamingState === 'running'
              ? t('memoryPage.dreaming.status.running')
              : dreamingState === 'queued'
                ? t('memoryPage.dreaming.status.queued')
                : t('memoryPage.dreaming.status.idle')}
          </SettingsBadge>

          {!memoryEnabled && (
            <SettingsBadge tone="neutral">
              {t('settings.memory.maintenance.autoIdlePausedByMaster')}
            </SettingsBadge>
          )}

          <span className={css.metaMuted} data-testid="maintenance-last-completed">
            {dreaming?.lastCompletedAt
              ? t('memoryPage.dreaming.status.lastCompleted', {
                  time: formatMemoryTimestamp(dreaming.lastCompletedAt),
                })
              : t('memoryPage.dreaming.status.neverRun')}
          </span>

          {typeof dreaming?.processedSessions === 'number' && dreaming.processedSessions > 0 && (
            <span className={css.metaMuted}>
              {t('memoryPage.dreaming.status.processedSessions', {
                count: dreaming.processedSessions,
              })}
            </span>
          )}
        </div>

        {dreamingState === 'running' && dreaming?.progress && (
          <SettingsProgressBar
            ratio={progressRatio}
            label={t('memoryPage.dreaming.status.progress', {
              phase: dreaming.progress.phase,
              done: dreaming.progress.done,
              total: dreaming.progress.total,
            })}
          />
        )}

        {runNotice && (
          <SettingsBanner tone={runNotice.tone} data-testid="maintenance-run-dreaming-notice">
            {runNotice.message}
          </SettingsBanner>
        )}
        {runError && <SettingsBanner tone="danger">{runError}</SettingsBanner>}
      </SettingsCard>

      {/* 2. Historical Backfill */}
      <SettingsCard
        title={t('settings.memory.maintenance.backfillTitle')}
        description={t('memoryPage.dreaming.historical.desc')}
        actions={
          <SettingsButton
            size="sm"
            variant="default"
            disabled={histScanning || !memoryAdapter.previewHistoricalSessions}
            data-testid="maintenance-historical-scan-btn"
            onClick={() => void handleScanHistorical(false)}
          >
            {histScanning
              ? t('memoryPage.dreaming.historical.scanning')
              : t('memoryPage.dreaming.historical.scan')}
          </SettingsButton>
        }
        data-testid="maintenance-historical-card"
      >
        {histError && <SettingsBanner tone="danger">{histError}</SettingsBanner>}
        {consolidateNotice && (
          <SettingsBanner tone={consolidateNotice.tone}>{consolidateNotice.message}</SettingsBanner>
        )}

        {histPreview && (
          <div className={css.toolbarRow}>
            <span className={css.metaMuted}>
              {t('memoryPage.dreaming.historical.totalSummary', {
                sessions: histPreview.sessionCount,
                turns: histPreview.totalTurns,
                tokens: formatCompactNumber(histPreview.estimatedInputTokens),
              })}
            </span>
            {histItems.length > 0 && (
              <div className={css.inlineActions}>
                <SettingsButton
                  size="sm"
                  variant="default"
                  onClick={() =>
                    setSelectedSessionIds(prev =>
                      prev.size === histItems.length
                        ? new Set()
                        : new Set(histItems.map(i => i.sessionId)),
                    )
                  }
                >
                  {selectedSessionIds.size === histItems.length
                    ? t('memoryPage.dreaming.historical.clearSelection')
                    : t('memoryPage.dreaming.historical.selectAll')}
                </SettingsButton>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={!memoryEnabled || consolidating || selectedSessionIds.size === 0}
                  data-testid="maintenance-consolidate-btn"
                  onClick={() => void handleConsolidateSelected()}
                >
                  {consolidating
                    ? t('memoryPage.dreaming.historical.consolidating')
                    : t('memoryPage.dreaming.historical.consolidateSelected')}
                </SettingsButton>
              </div>
            )}
          </div>
        )}

        {selectedSessionIds.size > 0 && (
          <p className={css.metaMuted}>
            {t('memoryPage.dreaming.historical.selectedSummary', {
              count: selectedSessionIds.size,
              tokens: formatCompactNumber(selectedHistoricalTokens),
            })}
          </p>
        )}

        {histPreview && histItems.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.dreaming.historical.empty')} />
        ) : histItems.length > 0 ? (
          <div className={css.list}>
            {histItems.map(item => {
              const checked = selectedSessionIds.has(item.sessionId)
              return (
                <div key={item.sessionId} className={css.sessionRow}>
                  <div className={css.sessionCheckWrap}>
                    <SettingsCheckbox
                      checked={checked}
                      disabled={consolidating}
                      label={item.title || item.sessionId}
                      data-testid={`maintenance-historical-session-${item.sessionId}`}
                      onChange={() =>
                        setSelectedSessionIds(prev => {
                          const next = new Set(prev)
                          if (next.has(item.sessionId)) next.delete(item.sessionId)
                          else next.add(item.sessionId)
                          return next
                        })
                      }
                    />
                  </div>
                  <span className={css.metaMuted}>
                    {t('memoryPage.dreaming.historical.turnCount', { count: item.turnCount })}
                    {' · '}
                    {t('memoryPage.dreaming.historical.estTokens', {
                      tokens: formatCompactNumber(item.estimatedInputTokens),
                    })}
                  </span>
                </div>
              )
            })}
            {histHasMore && (
              <div className={css.paginationRow}>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={histLoadingMore}
                  onClick={() => void handleScanHistorical(true)}
                >
                  {histLoadingMore ? t('memoryPage.common.loading') : t('memoryPage.common.loadMore')}
                </SettingsButton>
              </div>
            )}
          </div>
        ) : null}
      </SettingsCard>

      {/* 3. Memory Bundle Export / Import */}
      <SettingsCard
        title={t('settings.memory.maintenance.bundleTitle')}
        actions={
          <FieldHelpTip
            text={t('memoryPage.bundle.subtitle')}
            data-testid="bundle-card-help-tip"
          />
        }
        data-testid="maintenance-bundle-card"
      >
        <div className={css.bundleStack}>
          {/* Export */}
          <div className={css.bundleSubCard}>
            <div className={css.bundleSubCardHeader}>
              <div className={css.subHeadingRow}>
                <h4 className={css.subHeading}>{t('memoryPage.bundle.exportSection')}</h4>
                <FieldHelpTip
                  text={t('settings.memory.maintenance.bundleExportTip')}
                  data-testid="bundle-export-help-tip"
                />
              </div>
            </div>
            <SettingsRow
              label={t('memoryPage.bundle.dirLabel')}
              description={!canPickDir ? t('memoryPage.bundle.browseHint') : undefined}
              htmlFor={exportDirId}
              stacked
              control={
                <div className={css.pathRow}>
                  <SettingsInput
                    id={exportDirId}
                    mono
                    disabled={exportBusy}
                    value={exportDir}
                    placeholder={
                      canPickDir
                        ? t('memoryPage.bundle.dirPlaceholder')
                        : t('memoryPage.bundle.dirPlaceholderManual')
                    }
                    className={css.flexInput}
                    data-testid="bundle-export-dir-input"
                    onChange={e => {
                      setExportDir(e.target.value)
                      if (exportNotice) setExportNotice(null)
                    }}
                  />
                  {canPickDir && (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={exportBusy}
                      data-testid="bundle-export-browse-btn"
                      onClick={() => void handlePickDir('export')}
                    >
                      {t('memoryPage.bundle.browseBtn')}
                    </SettingsButton>
                  )}
                </div>
              }
            />
            <SettingsCheckbox
              checked={exportOverwrite}
              disabled={exportBusy}
              label={t('memoryPage.bundle.overwriteLabel')}
              data-testid="bundle-export-overwrite-checkbox"
              onChange={setExportOverwrite}
            />
            {exportNotice && (
              <SettingsBanner tone={exportNotice.tone} data-testid="bundle-export-notice">
                {exportNotice.message}
              </SettingsBanner>
            )}
            <div className={css.rightActions}>
              <SettingsButton
                size="sm"
                variant="default"
                disabled={exportBusy || !exportDir.trim() || !memoryAdapter.exportBundle}
                data-testid="bundle-export-submit-btn"
                onClick={() => void handleExportBundle()}
              >
                {exportBusy ? t('memoryPage.bundle.exporting') : t('memoryPage.bundle.exportBtn')}
              </SettingsButton>
            </div>
          </div>

          {/* Import */}
          <div className={css.bundleSubCard}>
            <div className={css.bundleSubCardHeader}>
              <div className={css.subHeadingRow}>
                <h4 className={css.subHeading}>{t('memoryPage.bundle.importSection')}</h4>
                <FieldHelpTip
                  text={t('settings.memory.maintenance.bundleImportTip')}
                  data-testid="bundle-import-help-tip"
                />
              </div>
            </div>
            {!memoryEnabled && (
              <SettingsBanner tone="warn" data-testid="bundle-import-disabled-notice">
                {t('memoryPage.bundle.disabledNotice')}
              </SettingsBanner>
            )}
            <SettingsRow
              label={t('memoryPage.bundle.sourceDirLabel')}
              description={!canPickDir ? t('memoryPage.bundle.browseHint') : undefined}
              htmlFor={importDirId}
              stacked
              control={
                <div className={css.pathRow}>
                  <SettingsInput
                    id={importDirId}
                    mono
                    disabled={!memoryEnabled || importBusy}
                    value={importDir}
                    placeholder={
                      canPickDir
                        ? t('memoryPage.bundle.sourceDirPlaceholder')
                        : t('memoryPage.bundle.sourceDirPlaceholderManual')
                    }
                    className={css.flexInput}
                    data-testid="bundle-import-dir-input"
                    onChange={e => {
                      setImportDir(e.target.value)
                      setAmbiguousSlugs([])
                      setImportSourceAgentId('')
                      setImportNotice(null)
                    }}
                  />
                  {canPickDir && (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={!memoryEnabled || importBusy}
                      data-testid="bundle-import-browse-btn"
                      onClick={() => void handlePickDir('import')}
                    >
                      {t('memoryPage.bundle.browseBtn')}
                    </SettingsButton>
                  )}
                </div>
              }
            />
            <SettingsRow
              label={t('memoryPage.bundle.modeLabel')}
              control={
                <div className={css.controlWithTip}>
                  <FieldHelpTip
                    text={
                      importMode === 'replace'
                        ? t('memoryPage.bundle.modeReplaceHint')
                        : t('memoryPage.bundle.modeMergeHint')
                    }
                    data-testid="bundle-import-mode-help-tip"
                  />
                  <SettingsSegment<'merge' | 'replace'>
                    compact
                    disabled={!memoryEnabled || importBusy}
                    value={importMode}
                    ariaLabel={t('memoryPage.bundle.modeLabel')}
                    options={[
                      { value: 'merge', label: t('memoryPage.bundle.modeMerge') },
                      { value: 'replace', label: t('memoryPage.bundle.modeReplace') },
                    ]}
                    onChange={next => setImportMode(next)}
                  />
                </div>
              }
            />
            <SettingsCheckbox
              checked={importIncludeShared}
              disabled={!memoryEnabled || importBusy}
              label={t('memoryPage.bundle.includeSharedLabel')}
              data-testid="bundle-import-include-shared-checkbox"
              onChange={setImportIncludeShared}
            />
            {(ambiguousSlugs.length > 0 || importSourceAgentId.trim().length > 0) && (
              <SettingsRow
                label={t('memoryPage.bundle.sourceSlugLabel')}
                htmlFor={importSourceId}
                stacked
                control={
                  <div className={css.pathRow}>
                    {ambiguousSlugs.length > 0 ? (
                      <SettingsSelect
                        id={importSourceId}
                        disabled={!memoryEnabled || importBusy}
                        value={importSourceAgentId}
                        className={css.flexInput}
                        data-testid="bundle-import-source-slug-select"
                        onChange={e => setImportSourceAgentId(e.target.value)}
                      >
                        {ambiguousSlugs.map(slug => (
                          <option key={slug} value={slug}>
                            {slug}
                          </option>
                        ))}
                      </SettingsSelect>
                    ) : (
                      <SettingsInput
                        id={importSourceId}
                        mono
                        disabled={!memoryEnabled || importBusy}
                        value={importSourceAgentId}
                        placeholder={t('memoryPage.bundle.sourceSlugPlaceholder')}
                        className={css.flexInput}
                        data-testid="bundle-import-source-slug-input"
                        onChange={e => setImportSourceAgentId(e.target.value)}
                      />
                    )}
                    <FieldHelpTip
                      text={t('memoryPage.bundle.ambiguousHint')}
                      data-testid="bundle-import-slug-help-tip"
                    />
                  </div>
                }
              />
            )}
            {importNotice && (
              <SettingsBanner tone={importNotice.tone} data-testid="bundle-import-notice">
                {importNotice.message}
              </SettingsBanner>
            )}
            <div className={css.rightActions}>
              {(() => {
                const importDisabled =
                  !memoryEnabled || importBusy || !importDir.trim() || !memoryAdapter.importBundle
                return (
                  <SettingsButton
                    size="sm"
                    variant={!importDisabled && importMode === 'replace' ? 'danger' : 'default'}
                    disabled={importDisabled}
                    data-testid="bundle-import-submit-btn"
                    onClick={handleRequestImportBundle}
                  >
                    {importBusy ? t('memoryPage.bundle.importing') : t('memoryPage.bundle.importBtn')}
                  </SettingsButton>
                )
              })()}
            </div>
          </div>
        </div>
      </SettingsCard>

      {/* 4. Sync Conflicts (P3-04: only assert healthy status once a runtime snapshot is present) */}
      {snapshot !== null && conflictFiles.length === 0 && duplicateEntries.length === 0 ? (
        <div
          className={css.cleanStatusStrip}
          data-testid="maintenance-conflicts-clean"
        >
          <SettingsBadge tone="success" dot>
            {t('settings.memory.maintenance.conflictsHealthy')}
          </SettingsBadge>
          <span className={css.cleanStatusText}>
            {t('settings.memory.maintenance.conflictsClean')}
          </span>
        </div>
      ) : conflictFiles.length > 0 || duplicateEntries.length > 0 ? (
        <SettingsCard
          title={t('settings.memory.maintenance.conflictsTitle')}
          data-testid="maintenance-conflicts-card"
        >
          <div className={css.list}>
            {conflictFiles.length > 0 && (
              <>
                <p className={css.metaMuted}>{t('memoryPage.shared.conflictsHint')}</p>
                {conflictFiles.map(relPath => (
                  <button
                    key={relPath}
                    type="button"
                    className={css.conflictBtn}
                    data-testid={`maintenance-conflict-${relPath}`}
                    onClick={() => setConflictDrawerPath(relPath)}
                  >
                    <span className={css.monoPath}>{relPath}</span>
                    <SettingsBadge tone="warn">{t('memoryPage.common.readOnly')}</SettingsBadge>
                  </button>
                ))}
              </>
            )}
            {duplicateEntries.map(entry => (
              <SettingsBanner key={entry.agentId} tone="warn">
                {t('memoryPage.shared.duplicatesLabel', {
                  agentId: entry.agentId,
                  ids: entry.ids.join(', '),
                })}
              </SettingsBanner>
            ))}
          </div>
        </SettingsCard>
      ) : null}

      {/* 5. Forgotten Records (plain-language replacement for Tombstones, lazy-loaded on expand) */}
      <SettingsDisclosure
        label={t('memoryPage.shared.tombstonesTitle')}
        open={forgottenOpen}
        onToggle={handleToggleForgotten}
        muted
        badge={
          <SettingsBadge tone="neutral">
            {forgottenLoadedOnce && forgottenResultScope === currentForgottenScope
              ? t('memoryPage.common.count', { count: visibleForgottenTotal })
              : t('settings.memory.maintenance.expandToView')}
          </SettingsBadge>
        }
        data-testid="maintenance-forgotten-disclosure"
      >
        <div className={css.disclosureCardBody} data-testid="maintenance-forgotten-records-card">
          <p className={css.metaMuted}>{t('memoryPage.shared.tombstonesDesc')}</p>
          <div className={css.toolbarRow}>
            <SettingsSegment<'shared' | 'agent'>
              compact
              value={forgottenScope}
              ariaLabel={t('memoryPage.shared.tombstonesTitle')}
              options={[
                { value: 'shared', label: t('memoryPage.shared.tombstonesScopeShared') },
                {
                  value: 'agent',
                  label: t('settings.memory.maintenance.forgottenScopePartner', {
                    partner: selectedPartnerLabel,
                  }),
                },
              ]}
              onChange={next => setForgottenScope(next)}
            />
            <span className={css.metaMuted}>
              {t('memoryPage.common.count', { count: visibleForgottenTotal })}
            </span>
          </div>

          {forgottenError && <SettingsBanner tone="danger">{forgottenError}</SettingsBanner>}

          {forgottenLoading && visibleForgottenEntries.length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.common.loading')} />
          ) : visibleForgottenEntries.length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.shared.tombstonesEmpty')} />
          ) : (
            <div className={css.list} data-testid="maintenance-forgotten-list">
              {visibleForgottenEntries.map(entry => {
                const reasonText =
                  entry.reason?.trim() || t('settings.memory.maintenance.forgottenFallbackReason')
                return (
                  <div
                    key={entry.tombstoneId}
                    className={css.recordRow}
                    data-testid="maintenance-forgotten-row"
                  >
                    <div className={css.recordTop}>
                      <span className={css.recordPrimary}>{reasonText}</span>
                      <span className={css.metaMuted}>{formatMemoryTimestamp(entry.createdAt)}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </SettingsDisclosure>

      {/* 6. Runtime Logs (Diagnostic Traces, newest-first, lazy-loaded on expand) */}
      <SettingsDisclosure
        label={t('settings.memory.maintenance.tracesTitle')}
        open={tracesOpen}
        onToggle={handleToggleTraces}
        muted
        badge={
          <SettingsBadge tone="neutral">
            {tracesLoadedOnce && tracesResultScope === currentTracesScope
              ? t('memoryPage.common.count', { count: visibleTraces.length })
              : t('settings.memory.maintenance.expandToView')}
          </SettingsBadge>
        }
        data-testid="maintenance-traces-disclosure"
      >
        <div className={css.disclosureCardBody} data-testid="maintenance-traces-card">
          <div className={css.toolbarRow}>
            <SettingsSegment<TraceKindFilter>
              compact
              value={traceFilter}
              ariaLabel={t('settings.memory.maintenance.tracesTitle')}
              options={[
                { value: 'all', label: t('memoryPage.dreaming.traces.filterAll') },
                { value: 'recall', label: t('memoryPage.dreaming.traces.kind.recall') },
                { value: 'dreaming', label: t('memoryPage.dreaming.traces.kind.dreaming') },
                { value: 'governance', label: t('memoryPage.dreaming.traces.kind.governance') },
                { value: 'error', label: t('memoryPage.dreaming.traces.kind.error') },
              ]}
              onChange={next => setTraceFilter(next)}
            />
            <SettingsButton
              size="sm"
              variant="default"
              disabled={tracesLoading || !memoryAdapter.readDiagnosticTraces}
              data-testid="maintenance-traces-refresh"
              onClick={() => setTracesEpoch(prev => prev + 1)}
            >
              {t('memoryPage.common.refresh')}
            </SettingsButton>
          </div>

          {tracesError && <SettingsBanner tone="danger">{tracesError}</SettingsBanner>}

          {tracesLoading && visibleTraces.length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.common.loading')} />
          ) : visibleTraces.length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.dreaming.traces.empty')} />
          ) : (
            <div className={css.list} data-testid="maintenance-traces-list">
              {visibleTraces.map((trace, idx) => (
                <div
                  key={`${trace.ts}-${trace.action ?? trace.kind}-${String(idx)}`}
                  className={css.recordRow}
                  data-testid={`maintenance-trace-row-${String(idx)}`}
                >
                  <div className={css.recordTop}>
                    <div className={css.inlineActions}>
                      <SettingsBadge tone={trace.kind === 'error' ? 'danger' : 'neutral'}>
                        {t(traceKindLabelKey(trace.kind))}
                      </SettingsBadge>
                      {trace.action && (
                        <span className={css.metaMuted} title={trace.action}>
                          {formatTraceActionLabel(trace.action, t)}
                        </span>
                      )}
                      {trace.outcome && (
                        <span className={css.metaMuted} title={trace.outcome}>
                          {formatTraceOutcomeLabel(trace.outcome, t)}
                        </span>
                      )}
                    </div>
                    <div className={css.inlineActions}>
                      {typeof trace.elapsedMs === 'number' && (
                        <span className={css.metaMuted}>
                          {t('memoryPage.dreaming.traces.elapsed', { ms: trace.elapsedMs })}
                        </span>
                      )}
                      <span className={css.metaMuted}>{formatMemoryTimestamp(trace.ts)}</span>
                    </div>
                  </div>
                  {trace.queryPreview && <p className={css.recordReason}>{trace.queryPreview}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      </SettingsDisclosure>

      {/* Replace-mode Bundle Import Confirmation Modal */}
      <MemoryConfirmModal
        open={replaceModalOpen}
        title={t('memoryPage.bundle.replaceConfirmTitle')}
        description={t('memoryPage.bundle.replaceConfirmBody', { partner: selectedPartnerLabel })}
        confirmLabel={t('memoryPage.bundle.replaceConfirmAction')}
        busyLabel={t('memoryPage.bundle.importing')}
        cancelLabel={t('memoryPage.common.cancel')}
        confirmVariant="danger"
        busy={importBusy}
        onConfirm={() => void executeImportBundle()}
        onCancel={() => setReplaceModalOpen(false)}
        data-testid="bundle-import-replace-modal"
      />

      {/* Conflict File Read-Only Drawer */}
      <MemoryInspectorDrawer
        open={conflictDrawerPath !== null}
        title={conflictDrawerPath ?? ''}
        subtitle={t('memoryPage.common.readOnly')}
        closeLabel={t('memoryPage.common.close')}
        onClose={() => setConflictDrawerPath(null)}
        data-testid="maintenance-conflict-drawer"
      >
        {conflictFileLoading ? (
          <SettingsEmptyState message={t('memoryPage.common.loading')} />
        ) : conflictFileError ? (
          <SettingsBanner tone="danger">{conflictFileError}</SettingsBanner>
        ) : conflictFileContent ? (
          <pre className={css.drawerPre}>{conflictFileContent.content}</pre>
        ) : null}
      </MemoryInspectorDrawer>
    </>
  )
}
