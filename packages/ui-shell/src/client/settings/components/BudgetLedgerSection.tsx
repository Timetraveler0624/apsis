import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ApsisUsageBucketLike,
  ApsisUsageDailyActivityLike,
  ApsisUsageRecordLike,
} from '../../chat/apsis-stores.js'
import { resolveKnownTaskKindLabel } from '../../chat/background-task-policy.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsSectionHeader,
  SettingsSegment,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'
import {
  CHART_SERIES_OTHER,
  CHART_SERIES_TOKENS,
  DailyBreakdownChart,
  formatCompactTokens,
  TokenActivityPanel,
  type BreakdownMetric,
  type BreakdownMode,
} from './UsageVisualCharts.js'

const USAGE_CATEGORY_LABEL_KEYS: Readonly<Record<string, ApsisShellLocaleKey>> = {
  'memory:dreaming': 'settings.budget.category.memoryDreaming',
  'memory:self-cognition': 'settings.budget.category.memorySelfCognition',
  'memory:embedding': 'settings.budget.category.memoryEmbedding',
  'memory:embedding-sync': 'settings.budget.category.memoryEmbeddingSync',
  'memory:solo-summary': 'settings.budget.category.memorySoloSummary',
  'memory:compaction': 'settings.budget.category.memoryCompaction',
  'session:compaction': 'settings.budget.category.memoryCompaction',
  compaction: 'settings.budget.category.memoryCompaction',
  'web:grounding': 'settings.budget.category.webGrounding',
  'group:router': 'settings.budget.category.groupRouter',
  'group:compaction': 'settings.budget.category.groupCompaction',
  'agent:handoff': 'settings.budget.category.agentHandoff',
  'session:title': 'settings.budget.category.sessionTitle',
}

export function formatUsageCategoryLabel(category: string, t: ShellTranslate): string {
  const trimmed = category.trim()
  const key = USAGE_CATEGORY_LABEL_KEYS[trimmed]
  if (key) return t(key)
  return resolveKnownTaskKindLabel(trimmed, t) ?? category
}

function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Math.round(value).toLocaleString('en-US')
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `$${value.toFixed(4)}`
}

function formatRecordTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function isAccountQuotaKey(key: string, bucket: ApsisUsageBucketLike): boolean {
  if (key.startsWith('deepseek-account/')) return true
  const quotaCalls = bucket.accountQuotaCallCount ?? 0
  return bucket.callCount > 0 && quotaCalls === bucket.callCount && bucket.estimatedCostUsd === 0
}

function isUnpricedKey(bucket: ApsisUsageBucketLike): boolean {
  return bucket.callCount > 0 && bucket.unpricedCallCount === bucket.callCount && bucket.estimatedCostUsd === 0
}

interface BreakdownRow {
  readonly key: string
  readonly bucket: ApsisUsageBucketLike
}

function deriveBreakdownFromRecords(
  records: readonly ApsisUsageRecordLike[],
  mode: BreakdownMode,
): readonly BreakdownRow[] {
  const map = new Map<
    string,
    {
      uncachedInputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      totalInputTokens: number
      outputTokens: number
      reasoningTokens: number
      callCount: number
      errorCount: number
      abortedCount: number
      estimatedCostUsd: number
      accountQuotaCallCount: number
      unpricedCallCount: number
    }
  >()

  for (const rec of records) {
    const key = mode === 'category' ? rec.category : `${rec.provider}/${rec.model}`
    let acc = map.get(key)
    if (!acc) {
      acc = {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        callCount: 0,
        errorCount: 0,
        abortedCount: 0,
        estimatedCostUsd: 0,
        accountQuotaCallCount: 0,
        unpricedCallCount: 0,
      }
      map.set(key, acc)
    }
    acc.uncachedInputTokens += rec.uncachedInputTokens
    acc.cacheReadTokens += rec.cacheReadTokens
    acc.cacheWriteTokens += rec.cacheWriteTokens
    acc.totalInputTokens += rec.totalInputTokens
    acc.outputTokens += rec.outputTokens
    acc.reasoningTokens += rec.reasoningTokens
    acc.callCount += 1
    if (rec.status === 'error') acc.errorCount += 1
    if (rec.status === 'aborted') acc.abortedCount += 1
    if (rec.billingKind === 'account_quota' || (rec.provider === 'deepseek-account' && rec.estimatedCostUsd === null)) {
      acc.accountQuotaCallCount += 1
    } else if (rec.estimatedCostUsd !== null && Number.isFinite(rec.estimatedCostUsd)) {
      acc.estimatedCostUsd += rec.estimatedCostUsd
    } else {
      acc.unpricedCallCount += 1
    }
  }

  return [...map.entries()]
    .map(([key, bucket]) => ({ key, bucket }))
    .sort(
      (a, b) =>
        b.bucket.totalInputTokens +
        Math.max(b.bucket.outputTokens, b.bucket.reasoningTokens) -
        (a.bucket.totalInputTokens + Math.max(a.bucket.outputTokens, a.bucket.reasoningTokens)) ||
        b.bucket.callCount - a.bucket.callCount,
    )
}

function deriveDailyActivityFromRecords(
  records: readonly ApsisUsageRecordLike[],
): readonly ApsisUsageDailyActivityLike[] {
  const map = new Map<
    string,
    {
      date: string
      callCount: number
      errorCount: number
      abortedCount: number
      uncachedInputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      totalInputTokens: number
      outputTokens: number
      reasoningTokens: number
      totalTokens: number
      estimatedCostUsd: number
      accountQuotaCallCount: number
      unpricedCallCount: number
      byModel: Record<
        string,
        {
          callCount: number
          totalTokens: number
          estimatedCostUsd: number
          accountQuotaCallCount: number
          unpricedCallCount: number
        }
      >
      byCategory: Record<
        string,
        {
          callCount: number
          totalTokens: number
          estimatedCostUsd: number
          accountQuotaCallCount: number
          unpricedCallCount: number
        }
      >
    }
  >()

  for (const rec of records) {
    if (!Number.isFinite(rec.timestamp) || rec.timestamp <= 0) continue
    const d = new Date(rec.timestamp)
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    let entry = map.get(date)
    if (!entry) {
      entry = {
        date,
        callCount: 0,
        errorCount: 0,
        abortedCount: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        accountQuotaCallCount: 0,
        unpricedCallCount: 0,
        byModel: {},
        byCategory: {},
      }
      map.set(date, entry)
    }
    const outTok = Math.max(rec.outputTokens, rec.reasoningTokens)
    const tok = rec.totalInputTokens + outTok
    const cost = rec.estimatedCostUsd !== null && Number.isFinite(rec.estimatedCostUsd) ? rec.estimatedCostUsd : 0
    const isQuota = rec.billingKind === 'account_quota' || (rec.provider === 'deepseek-account' && rec.estimatedCostUsd === null)
    const isUnpriced =
      !isQuota &&
      (rec.tokenCostPriced === false || (rec.tokenCostPriced === undefined && rec.estimatedCostUsd === null))

    entry.callCount += 1
    if (rec.status === 'error') entry.errorCount += 1
    if (rec.status === 'aborted') entry.abortedCount += 1
    entry.uncachedInputTokens += rec.uncachedInputTokens
    entry.cacheReadTokens += rec.cacheReadTokens
    entry.cacheWriteTokens += rec.cacheWriteTokens
    entry.totalInputTokens += rec.totalInputTokens
    entry.outputTokens += rec.outputTokens
    entry.reasoningTokens += rec.reasoningTokens
    entry.totalTokens += tok
    entry.estimatedCostUsd += cost
    if (isQuota) entry.accountQuotaCallCount += 1
    if (isUnpriced) entry.unpricedCallCount += 1

    const modelKey = `${rec.provider}/${rec.model}`
    const prevModel = entry.byModel[modelKey] ?? {
      callCount: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      accountQuotaCallCount: 0,
      unpricedCallCount: 0,
    }
    entry.byModel[modelKey] = {
      callCount: prevModel.callCount + 1,
      totalTokens: prevModel.totalTokens + tok,
      estimatedCostUsd: prevModel.estimatedCostUsd + cost,
      accountQuotaCallCount: prevModel.accountQuotaCallCount + (isQuota ? 1 : 0),
      unpricedCallCount: prevModel.unpricedCallCount + (isUnpriced ? 1 : 0),
    }

    const catKey = rec.category
    const prevCat = entry.byCategory[catKey] ?? {
      callCount: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      accountQuotaCallCount: 0,
      unpricedCallCount: 0,
    }
    entry.byCategory[catKey] = {
      callCount: prevCat.callCount + 1,
      totalTokens: prevCat.totalTokens + tok,
      estimatedCostUsd: prevCat.estimatedCostUsd + cost,
      accountQuotaCallCount: prevCat.accountQuotaCallCount + (isQuota ? 1 : 0),
      unpricedCallCount: prevCat.unpricedCallCount + (isUnpriced ? 1 : 0),
    }
  }

  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export function BudgetLedgerSection({
  adapter,
  t: explicitT,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const localeState = useSettingsObservable(adapter.appearance.locale)
  const state = useSettingsObservable(adapter.budget.state)
  const { snapshot, recordsPage } = state
  const usage = snapshot?.usage

  const [breakdownMode, setBreakdownMode] = useState<BreakdownMode>('model')
  const [breakdownMetric, setBreakdownMetric] = useState<BreakdownMetric>('tokens')
  const [actionError, setActionError] = useState<string | null>(null)
  const lastLoadedKeyRef = useRef<string | null>(null)
  const desiredOffsetRef = useRef<number>(recordsPage.offset)
  const recordsLimitRef = useRef<number>(recordsPage.limit || 20)
  recordsLimitRef.current = recordsPage.limit || 20

  const usageRevision = usage?.revision ?? null
  const usageRecordCount = usage?.recordCount ?? 0

  useEffect(() => {
    if (!state.available || state.status !== 'ready') return
    if (usageRecordCount <= 0) {
      lastLoadedKeyRef.current = null
      desiredOffsetRef.current = 0
      return
    }
    const limit = recordsLimitRef.current
    if (desiredOffsetRef.current >= usageRecordCount) {
      desiredOffsetRef.current = Math.floor((usageRecordCount - 1) / limit) * limit
    }
    const loadKey = `${usageRevision ?? 'no-rev'}:${usageRecordCount}:${desiredOffsetRef.current}`
    if (lastLoadedKeyRef.current === loadKey) return
    lastLoadedKeyRef.current = loadKey
    void adapter.budget
      .loadUsageRecords(desiredOffsetRef.current, limit)
      .catch(() => {
        // Error reflected in state.recordsError
      })
  }, [
    adapter.budget,
    state.available,
    state.status,
    usageRecordCount,
    usageRevision,
  ])

  const handleLoadPage = (nextOffset: number): void => {
    const safeOffset = Math.max(0, nextOffset)
    const limit = recordsLimitRef.current
    desiredOffsetRef.current = safeOffset
    if (usageRecordCount > 0) {
      lastLoadedKeyRef.current = `${usageRevision ?? 'no-rev'}:${usageRecordCount}:${safeOffset}`
    }
    void adapter.budget.loadUsageRecords(safeOffset, limit).catch(() => {
      // Error reflected in state.recordsError
    })
  }

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const dailyActivity = useMemo<readonly ApsisUsageDailyActivityLike[]>(() => {
    if (usage?.dailyActivity && usage.dailyActivity.length > 0) {
      return usage.dailyActivity
    }
    if (usage && usage.recordCount === 0) {
      return []
    }
    return deriveDailyActivityFromRecords(recordsPage.records)
  }, [recordsPage.records, usage])

  const breakdownRows = useMemo<readonly BreakdownRow[]>(() => {
    const source = breakdownMode === 'category' ? usage?.byCategory : usage?.byModel
    if (source && Object.keys(source).length > 0) {
      return Object.entries(source)
        .map(([key, bucket]) => ({ key, bucket }))
        .sort((a, b) => {
          if (breakdownMetric === 'cost') {
            return b.bucket.estimatedCostUsd - a.bucket.estimatedCostUsd || b.bucket.callCount - a.bucket.callCount
          }
          if (breakdownMetric === 'calls') {
            return b.bucket.callCount - a.bucket.callCount
          }
          const aTok = a.bucket.totalInputTokens + Math.max(a.bucket.outputTokens, a.bucket.reasoningTokens)
          const bTok = b.bucket.totalInputTokens + Math.max(b.bucket.outputTokens, b.bucket.reasoningTokens)
          return bTok - aTok || b.bucket.callCount - a.bucket.callCount
        })
    }
    if (usage && usage.recordCount === 0) {
      return []
    }
    if (recordsPage.records.length > 0) {
      return deriveBreakdownFromRecords(recordsPage.records, breakdownMode)
    }
    return []
  }, [breakdownMetric, breakdownMode, recordsPage.records, usage])

  const seriesColorMap = useMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>()
    breakdownRows.forEach(({ key }, idx) => {
      map.set(key, CHART_SERIES_TOKENS[idx] ?? CHART_SERIES_OTHER)
    })
    return map
  }, [breakdownRows])

  const overviewStats = useMemo(() => {
    const totals = usage?.totals
    const totalTokens = totals
      ? totals.totalInputTokens + Math.max(totals.outputTokens, totals.reasoningTokens)
      : 0
    const peakTokens = dailyActivity.reduce((acc, item) => Math.max(acc, item.totalTokens), 0)
    const activeDays = dailyActivity.filter(item => item.totalTokens > 0 || item.callCount > 0).length
    return {
      totalTokens,
      cost: totals?.estimatedCostUsd ?? 0,
      calls: totals?.callCount ?? 0,
      peakTokens,
      activeDays,
      accountQuotaCalls: totals?.accountQuotaCallCount ?? 0,
      unpricedCalls: totals?.unpricedCallCount ?? 0,
    }
  }, [dailyActivity, usage?.totals])

  const totalMetricShareBase = useMemo(() => {
    return breakdownRows.reduce((acc, { bucket }) => {
      if (breakdownMetric === 'cost') return acc + bucket.estimatedCostUsd
      if (breakdownMetric === 'calls') return acc + bucket.callCount
      return acc + bucket.totalInputTokens + Math.max(bucket.outputTokens, bucket.reasoningTokens)
    }, 0)
  }, [breakdownMetric, breakdownRows])

  const pageFrom = recordsPage.total === 0 ? 0 : recordsPage.offset + 1
  const pageTo = Math.min(recordsPage.total, recordsPage.offset + recordsPage.records.length)
  const canPrev = recordsPage.offset > 0 && !state.recordsLoading
  const canNext = recordsPage.offset + recordsPage.limit < recordsPage.total && !state.recordsLoading

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="budget">
      <SettingsSectionHeader
        title={t('settings.budget.title')}
        subtitle={t('settings.budget.subtitle')}
      />

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() => void runAction(() => adapter.budget.refresh())}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {state.error}
        </SettingsBanner>
      )}

      {actionError && (
        <SettingsBanner tone="danger">
          {`${t('settings.common.errorPrefix')}: ${actionError}`}
        </SettingsBanner>
      )}

      {state.status === 'loading' && !snapshot ? (
        <SettingsEmptyState message={t('settings.common.loading')} />
      ) : !state.available ? (
        <SettingsEmptyState message={t('settings.common.unavailable')} />
      ) : (
        <>
          {/* Card 1: Cumulative usage KPI strip + Token activity dot-matrix heatmap */}
          <SettingsCard
            title={t('settings.budget.summary.title')}
            data-testid="settings-budget-overview"
          >
            <div className={opsCss.kpiStrip}>
              <div className={opsCss.kpiCell}>
                <span className={opsCss.kpiLabel}>{t('settings.budget.kpi.totalTokens')}</span>
                <span className={opsCss.kpiValue} data-testid="settings-budget-total-tokens">
                  {formatCompactTokens(overviewStats.totalTokens)}
                </span>
              </div>
              <div className={opsCss.kpiCell}>
                <span className={opsCss.kpiLabel}>{t('settings.budget.summary.cost')}</span>
                <span className={opsCss.kpiValue} data-testid="settings-budget-total-cost">
                  {formatUsd(overviewStats.cost)}
                </span>
              </div>
              <div className={opsCss.kpiCell}>
                <span className={opsCss.kpiLabel}>{t('settings.budget.summary.calls')}</span>
                <span className={opsCss.kpiValue}>{formatInt(overviewStats.calls)}</span>
              </div>
              <div className={opsCss.kpiCell}>
                <span className={opsCss.kpiLabel}>{t('settings.budget.kpi.peakDay')}</span>
                <span className={opsCss.kpiValue}>
                  {formatCompactTokens(overviewStats.peakTokens)}
                </span>
              </div>
              <div className={opsCss.kpiCell}>
                <span className={opsCss.kpiLabel}>{t('settings.budget.kpi.activeDays')}</span>
                <span className={opsCss.kpiValue}>{formatInt(overviewStats.activeDays)}</span>
              </div>
            </div>

            <div className={opsCss.sectionDivider} />

            <TokenActivityPanel
              dailyActivity={dailyActivity}
              lifetimeTotalTokens={overviewStats.totalTokens}
              locale={localeState.active}
              t={t}
              todayDate={usage?.todayDate}
            />
          </SettingsCard>

          {/* Card 2: Model & Category daily stacked chart + breakdown table */}
          <SettingsCard
            title={t('settings.budget.breakdown.title')}
            data-testid="settings-budget-breakdown"
            actions={
              <div className={opsCss.inlineGroup}>
                <SettingsSegment<BreakdownMode>
                  compact
                  value={breakdownMode}
                  ariaLabel={t('settings.budget.breakdown.title')}
                  options={[
                    { value: 'model', label: t('settings.budget.breakdown.byModel') },
                    { value: 'category', label: t('settings.budget.breakdown.byCategory') },
                  ]}
                  onChange={setBreakdownMode}
                />
                <SettingsSegment<BreakdownMetric>
                  compact
                  value={breakdownMetric}
                  ariaLabel={t('settings.budget.chart.metricLabel')}
                  options={[
                    { value: 'tokens', label: t('settings.budget.chart.metricTokens') },
                    { value: 'cost', label: t('settings.budget.chart.metricCost') },
                    { value: 'calls', label: t('settings.budget.chart.metricCalls') },
                  ]}
                  onChange={setBreakdownMetric}
                />
              </div>
            }
          >
            {breakdownRows.length === 0 ? (
              <SettingsEmptyState
                message={
                  breakdownMode === 'model'
                    ? t('settings.budget.breakdown.emptyModel')
                    : t('settings.budget.breakdown.emptyCategory')
                }
              />
            ) : (
              <>
                <DailyBreakdownChart
                  dailyActivity={dailyActivity}
                  metric={breakdownMetric}
                  breakdownBy={breakdownMode}
                  seriesColorMap={seriesColorMap}
                  formatCategoryLabel={cat => formatUsageCategoryLabel(cat, t)}
                  locale={localeState.active}
                  t={t}
                  todayDate={usage?.todayDate}
                />

                <div className={opsCss.tableWrap}>
                  <table
                    className={`${opsCss.table} ${opsCss.compactTable}`}
                    data-testid="settings-budget-breakdown-table"
                  >
                    <thead>
                      <tr>
                        <th>
                          {breakdownMode === 'category'
                            ? t('settings.budget.records.colCategory')
                            : t('settings.budget.records.colModel')}
                        </th>
                        <th className={opsCss.numCol}>{t('settings.budget.breakdown.share')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.summary.calls')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.summary.input')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.summary.cacheRead')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.summary.output')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.records.colCost')}</th>
                      </tr>
                    </thead>
                  <tbody>
                    {breakdownRows.map(({ key, bucket }) => {
                      const metricVal =
                        breakdownMetric === 'cost'
                          ? bucket.estimatedCostUsd
                          : breakdownMetric === 'calls'
                            ? bucket.callCount
                            : bucket.totalInputTokens +
                              Math.max(bucket.outputTokens, bucket.reasoningTokens)
                      const sharePct =
                        totalMetricShareBase > 0
                          ? Math.round((metricVal / totalMetricShareBase) * 100)
                          : 0
                      const color = seriesColorMap.get(key) ?? CHART_SERIES_OTHER

                      const isQuota = isAccountQuotaKey(key, bucket)
                      const isUnpriced = !isQuota && isUnpricedKey(bucket)
                      const costNode = isQuota ? (
                        <span className={opsCss.billingMuted}>
                          {t('settings.budget.summary.accountQuota')}
                        </span>
                      ) : isUnpriced ? (
                        <span className={opsCss.billingMuted}>
                          {t('settings.budget.summary.unpriced')}
                        </span>
                      ) : (
                        formatUsd(bucket.estimatedCostUsd)
                      )

                      return (
                        <tr key={key}>
                          <td
                            className={breakdownMode === 'category' ? undefined : opsCss.monoCell}
                            title={key}
                          >
                            <span className={opsCss.rowLabelWithDot}>
                              <span
                                className={opsCss.chartLegendDot}
                                style={{ background: color }}
                              />
                              <span>
                                {breakdownMode === 'category'
                                  ? formatUsageCategoryLabel(key, t)
                                  : key}
                              </span>
                            </span>
                          </td>
                          <td className={opsCss.numCol}>
                            <span className={opsCss.shareCell}>
                              <span className={opsCss.shareTrack}>
                                <span
                                  className={opsCss.shareFill}
                                  style={{
                                    width: `${sharePct}%`,
                                    background: color ?? 'var(--apsis-warm)',
                                  }}
                                />
                              </span>
                              <span className={opsCss.shareText}>{`${sharePct}%`}</span>
                            </span>
                          </td>
                          <td className={opsCss.numCol}>{formatInt(bucket.callCount)}</td>
                          <td
                            className={opsCss.numCol}
                            title={formatInt(bucket.totalInputTokens)}
                          >
                            {formatCompactTokens(bucket.totalInputTokens)}
                          </td>
                          <td
                            className={opsCss.numCol}
                            title={formatInt(bucket.cacheReadTokens)}
                          >
                            {formatCompactTokens(bucket.cacheReadTokens)}
                          </td>
                          <td
                            className={opsCss.numCol}
                            title={
                              bucket.reasoningTokens > 0
                                ? `${formatInt(bucket.outputTokens)} (+${formatInt(bucket.reasoningTokens)})`
                                : formatInt(bucket.outputTokens)
                            }
                          >
                            {formatCompactTokens(bucket.outputTokens)}
                          </td>
                          <td className={opsCss.numCol}>{costNode}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              </>
            )}

            <div className={opsCss.statusStrip}>
              <p className={opsCss.subtleNote}>{t('settings.budget.summary.costNote')}</p>
              <div className={opsCss.inlineGroup}>
                {overviewStats.accountQuotaCalls > 0 && (
                  <SettingsBadge tone="neutral">
                    {t('settings.budget.summary.accountQuotaCalls', {
                      count: overviewStats.accountQuotaCalls,
                    })}
                  </SettingsBadge>
                )}
                {overviewStats.unpricedCalls > 0 && (
                  <SettingsBadge tone="neutral">
                    {t('settings.budget.summary.unpricedCalls', {
                      count: overviewStats.unpricedCalls,
                    })}
                  </SettingsBadge>
                )}
              </div>
            </div>
          </SettingsCard>

          {/* Card 3: Paginated usage records at the bottom */}
          <SettingsCard
            title={t('settings.budget.records.title')}
            data-testid="settings-budget-records"
          >
            {state.recordsError && (
              <SettingsBanner tone="danger">{state.recordsError}</SettingsBanner>
            )}

            {state.recordsLoading && recordsPage.records.length === 0 ? (
              <SettingsEmptyState message={t('settings.common.loading')} />
            ) : recordsPage.records.length === 0 || usageRecordCount === 0 ? (
              <SettingsEmptyState
                message={t('settings.budget.records.empty')}
                action={
                  recordsPage.offset > 0 && usageRecordCount > 0 ? (
                    <SettingsButton size="sm" onClick={() => handleLoadPage(0)}>
                      {t('settings.budget.records.prev')}
                    </SettingsButton>
                  ) : undefined
                }
              />
            ) : (
              <>
                <div className={opsCss.tableWrap}>
                  <table className={opsCss.table} data-testid="settings-budget-records-table">
                    <thead>
                      <tr>
                        <th>{t('settings.budget.records.colTime')}</th>
                        <th>{t('settings.budget.records.colCategory')}</th>
                        <th>{t('settings.budget.records.colModel')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.records.colTokens')}</th>
                        <th className={opsCss.numCol}>{t('settings.budget.records.colCost')}</th>
                        <th>{t('settings.budget.records.colStatus')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recordsPage.records.map(rec => {
                        const totalTok =
                          rec.totalInputTokens + Math.max(rec.outputTokens, rec.reasoningTokens)
                        const statusTone = rec.status === 'error' ? 'danger' : 'neutral'
                        const statusLabel =
                          rec.status === 'ok'
                            ? t('settings.budget.records.statusOk')
                            : rec.status === 'error'
                              ? t('settings.budget.records.statusError')
                              : t('settings.budget.records.statusAborted')
                        const isQuotaRec =
                          rec.billingKind === 'account_quota' ||
                          (rec.provider === 'deepseek-account' && rec.estimatedCostUsd === null)
                        const hasPositiveCost =
                          rec.estimatedCostUsd !== null &&
                          Number.isFinite(rec.estimatedCostUsd) &&
                          rec.estimatedCostUsd > 0
                        const costDisplay =
                          isQuotaRec && !hasPositiveCost ? (
                            <span className={opsCss.billingMuted}>
                              {t('settings.budget.summary.accountQuota')}
                            </span>
                          ) : isQuotaRec && hasPositiveCost ? (
                            <span title={t('settings.budget.summary.accountQuota')}>
                              {formatUsd(rec.estimatedCostUsd)}
                            </span>
                          ) : (
                            formatUsd(rec.estimatedCostUsd)
                          )
                        return (
                          <tr key={rec.id}>
                            <td className={opsCss.monoCell}>{formatRecordTime(rec.timestamp)}</td>
                            <td title={rec.category}>
                              {formatUsageCategoryLabel(rec.category, t)}
                            </td>
                            <td className={opsCss.monoCell}>{`${rec.provider}/${rec.model}`}</td>
                            <td className={opsCss.numCol}>{formatInt(totalTok)}</td>
                            <td className={opsCss.numCol}>{costDisplay}</td>
                            <td>
                              <SettingsBadge tone={statusTone}>{statusLabel}</SettingsBadge>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                <div className={opsCss.paginationBar}>
                  <span className={opsCss.metaMuted}>
                    {t('settings.budget.records.pageInfo', {
                      from: pageFrom,
                      to: pageTo,
                      total: recordsPage.total,
                    })}
                  </span>
                  <div className={opsCss.inlineGroup}>
                    <SettingsButton
                      size="sm"
                      disabled={!canPrev}
                      data-testid="settings-budget-records-prev"
                      onClick={() =>
                        handleLoadPage(Math.max(0, recordsPage.offset - recordsPage.limit))
                      }
                    >
                      {t('settings.budget.records.prev')}
                    </SettingsButton>
                    <SettingsButton
                      size="sm"
                      disabled={!canNext}
                      data-testid="settings-budget-records-next"
                      onClick={() =>
                        handleLoadPage(recordsPage.offset + recordsPage.limit)
                      }
                    >
                      {t('settings.budget.records.next')}
                    </SettingsButton>
                  </div>
                </div>
              </>
            )}
          </SettingsCard>
        </>
      )}
    </div>
  )
}
