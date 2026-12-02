import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsProgressBar,
  SettingsSectionHeader,
  SettingsSegment,
  type SettingsBadgeProps,
} from '../../settings/components/SettingsControls.js'
import type {
  ApsisHistoricalSessionPreviewItemLike,
  ApsisHistoricalSessionsPreviewLike,
  ApsisMemoryPageAdapter,
  ApsisMemoryTraceEntryLike,
  ApsisMemoryTraceEventKind,
} from '../types.js'
import css from './DreamingImportTab.module.css'
import {
  formatCompactNumber,
  formatErrorMessage,
  formatMemoryTimestamp,
  useMemoryPageState,
} from './MemoryPageShared.js'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

type TraceKindFilter = 'all' | ApsisMemoryTraceEventKind

const HISTORICAL_PAGE_LIMIT = 30
const TRACES_LIMIT = 40

export interface DreamingImportTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
}

function resolveTraceKindLabelKey(kind: ApsisMemoryTraceEventKind): ApsisShellLocaleKey {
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

function resolveTraceKindTone(kind: ApsisMemoryTraceEventKind): SettingsBadgeProps['tone'] {
  if (kind === 'error') return 'danger'
  if (kind === 'governance') return 'success'
  return 'neutral'
}

function resolveEmbeddingStatusMeta(
  state: 'disabled' | 'idle' | 'downloading' | 'ready' | 'failed',
  downloadedBytes?: number,
  totalBytes?: number,
): {
  readonly tone: SettingsBadgeProps['tone']
  readonly labelKey: ApsisShellLocaleKey
  readonly percent?: number
} {
  switch (state) {
    case 'ready':
      return { tone: 'success', labelKey: 'settings.memory.embedding.status.ready' }
    case 'downloading': {
      const ratio =
        totalBytes && totalBytes > 0 && downloadedBytes !== undefined
          ? Math.max(0, Math.min(1, downloadedBytes / totalBytes))
          : 0
      return {
        tone: 'warn',
        labelKey: 'settings.memory.embedding.status.downloading',
        percent: Math.round(ratio * 100),
      }
    }
    case 'failed':
      return { tone: 'danger', labelKey: 'settings.memory.embedding.status.failed' }
    case 'disabled':
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.disabled' }
    default:
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.idle' }
  }
}

function extractConsolidatedCount(result: unknown, fallbackCount: number): number {
  if (result && typeof result === 'object') {
    const rec = result as Record<string, unknown>
    if (typeof rec.consolidatedCount === 'number' && Number.isFinite(rec.consolidatedCount)) {
      return rec.consolidatedCount
    }
    if (Array.isArray(rec.consolidatedSessionIds)) {
      return rec.consolidatedSessionIds.length
    }
    if (typeof rec.processedSessions === 'number' && Number.isFinite(rec.processedSessions)) {
      return rec.processedSessions
    }
  }
  return fallbackCount
}

function formatTraceDetails(entry: ApsisMemoryTraceEntryLike): string {
  const parts: string[] = []
  if (entry.queryPreview) parts.push(entry.queryPreview)
  if (entry.sessionId) parts.push(entry.sessionId)
  if (entry.details && Object.keys(entry.details).length > 0) {
    try {
      parts.push(JSON.stringify(entry.details))
    } catch {
      // Ignore unserializable trace details
    }
  }
  return parts.join(' · ')
}

export function DreamingImportTab({ adapter, agentId, t }: DreamingImportTabProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { memoryAvailable, memoryEnabled, autoDreamOnIdle, memorySnapshot } = state
  const revision = memorySnapshot?.revision ?? 0
  const agentView = memorySnapshot?.agents?.[agentId]
  const dreaming = agentView?.dreaming
  const embeddingStatus = agentView?.embeddingStatus
  const lastError = memorySnapshot?.lastError ?? null

  // Error clear & manual dreaming run state
  const [clearingError, setClearingError] = useState(false)
  const [runBusy, setRunBusy] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)

  // Historical sessions backfill state
  const [preview, setPreview] = useState<ApsisHistoricalSessionsPreviewLike | null>(null)
  const [loadedSessions, setLoadedSessions] = useState<
    readonly ApsisHistoricalSessionPreviewItemLike[]
  >([])
  const [selectedSessionIds, setSelectedSessionIds] = useState<ReadonlySet<string>>(new Set())
  const [scanning, setScanning] = useState(false)
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const [consolidating, setConsolidating] = useState(false)
  const [consolidateError, setConsolidateError] = useState<string | null>(null)
  const [consolidateSummaryCount, setConsolidateSummaryCount] = useState<number | null>(null)

  // Diagnostic traces state
  const [traceFilter, setTraceFilter] = useState<TraceKindFilter>('all')
  const [traces, setTraces] = useState<readonly ApsisMemoryTraceEntryLike[]>([])
  const [tracesLoading, setTracesLoading] = useState(false)
  const [tracesError, setTracesError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const activeAgentRef = useRef(agentId)
  activeAgentRef.current = agentId
  const previewReqRef = useRef(0)
  const tracesReqRef = useRef(0)
  const actionSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Reset per-agent transient state & busy flags cleanly when switching agentId
  useEffect(() => {
    previewReqRef.current += 1
    tracesReqRef.current += 1
    actionSeqRef.current += 1
    setPreview(null)
    setLoadedSessions([])
    setSelectedSessionIds(new Set())
    setScanning(false)
    setLoadingMoreSessions(false)
    setScanError(null)
    setConsolidating(false)
    setConsolidateError(null)
    setConsolidateSummaryCount(null)
    setRunBusy(false)
    setRunError(null)
    setClearingError(false)
    setTracesLoading(false)
  }, [agentId])

  const loadTraces = useCallback(async () => {
    if (!memoryAvailable) return
    const reqId = ++tracesReqRef.current
    const targetAgent = agentId
    setTracesLoading(true)
    setTracesError(null)
    try {
      const list = await adapter.memory.readDiagnosticTraces({
        agentId: targetAgent,
        ...(traceFilter === 'all' ? {} : { kind: traceFilter }),
        limit: TRACES_LIMIT,
      })
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== tracesReqRef.current
      ) {
        return
      }
      setTraces(list)
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== tracesReqRef.current
      ) {
        return
      }
      setTracesError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        reqId === tracesReqRef.current
      ) {
        setTracesLoading(false)
      }
    }
  }, [adapter, agentId, memoryAvailable, traceFilter])

  useEffect(() => {
    void loadTraces()
  }, [loadTraces, revision])

  const handleClearLastError = async (): Promise<void> => {
    if (clearingError) return
    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setClearingError(true)
    try {
      await adapter.memory.clearLastError()
    } catch (err) {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setRunError(formatErrorMessage(err))
      }
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setClearingError(false)
      }
    }
  }

  const handleRunDreamingNow = async (): Promise<void> => {
    if (!memoryEnabled || runBusy) return
    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setRunBusy(true)
    setRunError(null)
    try {
      await adapter.memory.runDreaming(targetAgent)
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      await loadTraces()
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setRunError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setRunBusy(false)
      }
    }
  }

  const handleScanHistorical = async (cursor?: string): Promise<void> => {
    const append = Boolean(cursor)
    const reqId = ++previewReqRef.current
    const targetAgent = agentId
    if (append) {
      setLoadingMoreSessions(true)
    } else {
      setScanning(true)
      setScanError(null)
      setConsolidateError(null)
    }

    try {
      const res = await adapter.memory.previewHistoricalSessions({
        agentId: targetAgent,
        limit: HISTORICAL_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      })
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== previewReqRef.current
      ) {
        return
      }
      setPreview(res)
      setLoadedSessions(prev => {
        if (!append) return res.items
        const seen = new Set(prev.map(item => item.sessionId))
        return [...prev, ...res.items.filter(item => !seen.has(item.sessionId))]
      })
      if (!append) {
        setSelectedSessionIds(new Set())
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== previewReqRef.current
      ) {
        return
      }
      setScanError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        reqId === previewReqRef.current
      ) {
        setScanning(false)
        setLoadingMoreSessions(false)
      }
    }
  }

  const toggleSessionSelection = (sessionId: string): void => {
    setSelectedSessionIds(prev => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const handleSelectAllLoaded = (): void => {
    setSelectedSessionIds(new Set(loadedSessions.map(item => item.sessionId)))
  }

  const handleClearSelection = (): void => {
    setSelectedSessionIds(new Set())
  }

  const handleConsolidateSelected = async (): Promise<void> => {
    if (!memoryEnabled || consolidating || selectedSessionIds.size === 0) return
    const ids = [...selectedSessionIds]
    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setConsolidating(true)
    setConsolidateError(null)
    setConsolidateSummaryCount(null)
    try {
      const res = await adapter.memory.consolidateHistoricalSessions({
        agentId: targetAgent,
        sessionIds: ids,
      })
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      const count = extractConsolidatedCount(res, ids.length)
      setConsolidateSummaryCount(count)
      setSelectedSessionIds(new Set())
      await Promise.all([handleScanHistorical(), loadTraces()])
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setConsolidateError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setConsolidating(false)
      }
    }
  }

  const selectedEstimatedTokens = useMemo(() => {
    let sum = 0
    for (const item of loadedSessions) {
      if (selectedSessionIds.has(item.sessionId)) {
        sum += item.estimatedInputTokens
      }
    }
    return sum
  }, [loadedSessions, selectedSessionIds])

  if (!memoryAvailable) {
    return <SettingsEmptyState message={t('memoryPage.unavailable.memory')} />
  }

  const dreamingState = dreaming?.state ?? 'idle'
  const isDreamingActive = dreamingState === 'running' || dreamingState === 'queued'
  const dreamingStateLabel =
    dreamingState === 'running'
      ? t('memoryPage.dreaming.status.running')
      : dreamingState === 'queued'
        ? t('memoryPage.dreaming.status.queued')
        : t('memoryPage.dreaming.status.idle')
  const dreamingBadgeTone: SettingsBadgeProps['tone'] =
    dreamingState === 'running' ? 'warn' : dreamingState === 'queued' ? 'warn' : 'neutral'

  const progress = dreaming?.progress
  const progressRatio =
    progress && progress.total > 0 ? Math.max(0, Math.min(1, progress.done / progress.total)) : 0

  const embeddingCoveragePercent =
    embeddingStatus && embeddingStatus.activeCount > 0
      ? Math.round((embeddingStatus.vectorizedCount / embeddingStatus.activeCount) * 100)
      : 0

  return (
    <div className={css.root} data-testid="dreaming-import-tab">
      <SettingsSectionHeader
        title={t('memoryPage.dreaming.title')}
        subtitle={t('memoryPage.dreaming.subtitle')}
      />

      {/* Last Memory Error Banner */}
      {lastError && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              variant="default"
              disabled={clearingError}
              onClick={() => void handleClearLastError()}
              data-testid="dreaming-clear-error-btn"
            >
              {t('memoryPage.dreaming.error.clear')}
            </SettingsButton>
          }
        >
          {`${t('memoryPage.dreaming.error.title')}: [${lastError.where}] ${lastError.message}`}
        </SettingsBanner>
      )}

      {runError && <SettingsBanner tone="danger">{runError}</SettingsBanner>}

      {/* Dreaming Status & Embedding Coverage Card */}
      <SettingsCard
        title={t('memoryPage.dreaming.status.title')}
        actions={
          <SettingsButton
            size="sm"
            variant="primary"
            disabled={!memoryEnabled || isDreamingActive || runBusy}
            onClick={() => void handleRunDreamingNow()}
            data-testid="dreaming-run-now-btn"
          >
            {runBusy || dreamingState === 'running'
              ? t('memoryPage.dreaming.running')
              : t('memoryPage.dreaming.runNow')}
          </SettingsButton>
        }
        data-testid="dreaming-status-card"
      >
        <div className={css.statusTop}>
          <div className={css.badgeGroup}>
            <SettingsBadge tone={dreamingBadgeTone} dot>
              {dreamingStateLabel}
            </SettingsBadge>
            <SettingsBadge tone="neutral">
              {autoDreamOnIdle
                ? t('memoryPage.dreaming.status.autoIdleOn')
                : t('memoryPage.dreaming.status.autoIdleOff')}
            </SettingsBadge>
          </div>
        </div>

        {progress && (
          <SettingsProgressBar
            ratio={progressRatio}
            tone="normal"
            label={t('memoryPage.dreaming.status.progress', {
              phase: progress.phase,
              done: progress.done,
              total: progress.total,
            })}
            detail={`${String(progress.done)} / ${String(progress.total)}`}
          />
        )}

        <div className={css.metaStrip}>
          <span>
            {dreaming?.lastCompletedAt
              ? t('memoryPage.dreaming.status.lastCompleted', {
                  time: formatMemoryTimestamp(dreaming.lastCompletedAt),
                })
              : t('memoryPage.dreaming.status.neverRun')}
          </span>
          {typeof dreaming?.processedSessions === 'number' && (
            <span>
              {t('memoryPage.dreaming.status.processedSessions', {
                count: dreaming.processedSessions,
              })}
            </span>
          )}
        </div>

        {embeddingStatus && (
          <div className={css.embeddingBlock} data-testid="dreaming-embedding-summary">
            <div className={css.badgeGroup}>
              {(() => {
                const meta = resolveEmbeddingStatusMeta(
                  embeddingStatus.state,
                  embeddingStatus.downloadedBytes,
                  embeddingStatus.totalBytes,
                )
                return (
                  <SettingsBadge tone={meta.tone} dot>
                    {t(
                      meta.labelKey,
                      meta.percent !== undefined ? { percent: meta.percent } : undefined,
                    )}
                  </SettingsBadge>
                )
              })()}
              {embeddingStatus.modelKey && (
                <span className={css.embeddingModel}>{embeddingStatus.modelKey}</span>
              )}
            </div>
            {embeddingStatus.mode !== 'disabled' && (
              <span className={css.metaStrip}>
                {t('settings.memory.embedding.coverage', {
                  vectorized: embeddingStatus.vectorizedCount,
                  active: embeddingStatus.activeCount,
                  percent: embeddingCoveragePercent,
                })}
              </span>
            )}
          </div>
        )}
      </SettingsCard>

      {/* Historical Sessions Consolidation Card (R3-P3-03) */}
      <SettingsCard
        title={t('memoryPage.dreaming.historical.title')}
        description={t('memoryPage.dreaming.historical.desc')}
        actions={
          <SettingsButton
            size="sm"
            variant="default"
            disabled={scanning}
            onClick={() => void handleScanHistorical()}
            data-testid="historical-scan-btn"
          >
            {scanning
              ? t('memoryPage.dreaming.historical.scanning')
              : t('memoryPage.dreaming.historical.scan')}
          </SettingsButton>
        }
        data-testid="historical-sessions-card"
      >
        {scanError && <SettingsBanner tone="danger">{scanError}</SettingsBanner>}
        {consolidateError && <SettingsBanner tone="danger">{consolidateError}</SettingsBanner>}
        {consolidateSummaryCount !== null && (
          <SettingsBanner tone="success">
            {t('memoryPage.dreaming.status.processedSessions', {
              count: consolidateSummaryCount,
            })}
          </SettingsBanner>
        )}

        {preview && (
          <>
            <div className={css.summaryBar}>
              <span>
                {t('memoryPage.dreaming.historical.totalSummary', {
                  sessions: preview.sessionCount,
                  turns: preview.totalTurns,
                  tokens: formatCompactNumber(preview.estimatedInputTokens),
                })}
              </span>
              {loadedSessions.length > 0 && (
                <div className={css.selectionActions}>
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={consolidating}
                    onClick={handleSelectAllLoaded}
                  >
                    {t('memoryPage.dreaming.historical.selectAll')}
                  </SettingsButton>
                  {selectedSessionIds.size > 0 && (
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={consolidating}
                      onClick={handleClearSelection}
                    >
                      {t('memoryPage.dreaming.historical.clearSelection')}
                    </SettingsButton>
                  )}
                </div>
              )}
            </div>

            {loadedSessions.length === 0 ? (
              <SettingsEmptyState message={t('memoryPage.dreaming.historical.empty')} />
            ) : (
              <>
                <div className={css.sessionList} data-testid="historical-sessions-list">
                  {loadedSessions.map(item => {
                    const checked = selectedSessionIds.has(item.sessionId)
                    return (
                      <label
                        key={item.sessionId}
                        className={cx(css.sessionRow, checked && css.sessionRowSelected)}
                      >
                        <input
                          type="checkbox"
                          className={css.sessionCheckbox}
                          checked={checked}
                          disabled={consolidating}
                          onChange={() => toggleSessionSelection(item.sessionId)}
                        />
                        <div className={css.sessionMain}>
                          <span className={css.sessionTitle}>
                            {item.title || item.sessionId}
                          </span>
                          {item.title && (
                            <span className={css.sessionSub}>{item.sessionId}</span>
                          )}
                        </div>
                        <div className={css.sessionMetrics}>
                          {item.updatedAt !== undefined && (
                            <span>{formatMemoryTimestamp(item.updatedAt)}</span>
                          )}
                          <span>
                            {t('memoryPage.dreaming.historical.turnCount', {
                              count: item.turnCount,
                            })}
                          </span>
                          <span>
                            {t('memoryPage.dreaming.historical.estTokens', {
                              tokens: formatCompactNumber(item.estimatedInputTokens),
                            })}
                          </span>
                        </div>
                      </label>
                    )
                  })}
                </div>

                <div className={css.historicalFooter}>
                  <span className={css.metaStrip}>
                    {t('memoryPage.dreaming.historical.selectedSummary', {
                      count: selectedSessionIds.size,
                      tokens: formatCompactNumber(selectedEstimatedTokens),
                    })}
                  </span>
                  <div className={css.selectionActions}>
                    {preview.hasMore && preview.nextCursor && (
                      <SettingsButton
                        size="sm"
                        variant="ghost"
                        disabled={loadingMoreSessions || consolidating}
                        onClick={() => void handleScanHistorical(preview.nextCursor!)}
                        data-testid="historical-load-more-btn"
                      >
                        {loadingMoreSessions
                          ? t('memoryPage.common.loading')
                          : t('memoryPage.common.loadMore')}
                      </SettingsButton>
                    )}
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={
                        !memoryEnabled || consolidating || selectedSessionIds.size === 0
                      }
                      onClick={() => void handleConsolidateSelected()}
                      data-testid="historical-consolidate-btn"
                    >
                      {consolidating
                        ? t('memoryPage.dreaming.historical.consolidating')
                        : t('memoryPage.dreaming.historical.consolidateSelected')}
                    </SettingsButton>
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </SettingsCard>

      {/* Diagnostic Traces Card */}
      <SettingsCard
        title={t('memoryPage.dreaming.traces.title')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={tracesLoading}
            onClick={() => void loadTraces()}
            data-testid="traces-refresh-btn"
          >
            {t('memoryPage.common.refresh')}
          </SettingsButton>
        }
        data-testid="diagnostic-traces-card"
      >
        <div className={css.traceToolbar}>
          <SettingsSegment<TraceKindFilter>
            compact
            value={traceFilter}
            ariaLabel={t('memoryPage.dreaming.traces.title')}
            options={[
              { value: 'all', label: t('memoryPage.dreaming.traces.filterAll') },
              { value: 'recall', label: t('memoryPage.dreaming.traces.kind.recall') },
              { value: 'dreaming', label: t('memoryPage.dreaming.traces.kind.dreaming') },
              { value: 'governance', label: t('memoryPage.dreaming.traces.kind.governance') },
              { value: 'error', label: t('memoryPage.dreaming.traces.kind.error') },
            ]}
            onChange={next => setTraceFilter(next)}
          />
        </div>

        {tracesError && <SettingsBanner tone="danger">{tracesError}</SettingsBanner>}

        {tracesLoading && traces.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.common.loading')} />
        ) : traces.length === 0 ? (
          <SettingsEmptyState message={t('memoryPage.dreaming.traces.empty')} />
        ) : (
          <div className={css.traceList}>
            {traces.map((entry, idx) => {
              const detailStr = formatTraceDetails(entry)
              return (
                <div key={`${entry.ts}-${String(idx)}`} className={css.traceRow}>
                  <div className={css.traceTop}>
                    <div className={css.traceHeadLeft}>
                      <SettingsBadge tone={resolveTraceKindTone(entry.kind)}>
                        {t(resolveTraceKindLabelKey(entry.kind))}
                      </SettingsBadge>
                      {entry.action && <span className={css.traceAction}>{entry.action}</span>}
                      {entry.outcome && (
                        <span className={css.traceOutcome}>{entry.outcome}</span>
                      )}
                    </div>
                    <div className={css.traceHeadRight}>
                      {typeof entry.elapsedMs === 'number' && (
                        <span>
                          {t('memoryPage.dreaming.traces.elapsed', { ms: entry.elapsedMs })}
                        </span>
                      )}
                      <span>{formatMemoryTimestamp(entry.ts)}</span>
                    </div>
                  </div>
                  {detailStr && <p className={css.traceDetail}>{detailStr}</p>}
                </div>
              )
            })}
          </div>
        )}
      </SettingsCard>
    </div>
  )
}
