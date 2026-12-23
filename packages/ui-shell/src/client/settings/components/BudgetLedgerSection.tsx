import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ApsisUsageBucketLike,
  ApsisUsageRecordLike,
} from '../../chat/apsis-stores.js'
import {
  formatBackgroundTaskLabel,
  resolveKnownTaskKindLabel,
} from '../../chat/background-task-policy.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsProgressBar,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

type BreakdownTab = 'category' | 'model'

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

function resolveBudgetTone(ratio: number): 'normal' | 'warn' | 'danger' {
  if (ratio >= 1) return 'danger'
  if (ratio >= 0.8) return 'warn'
  return 'normal'
}

interface BreakdownRow {
  readonly key: string
  readonly bucket: ApsisUsageBucketLike
}

function deriveBreakdownFromRecords(
  records: readonly ApsisUsageRecordLike[],
  mode: BreakdownTab,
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
    if (rec.estimatedCostUsd !== null && Number.isFinite(rec.estimatedCostUsd)) {
      acc.estimatedCostUsd += rec.estimatedCostUsd
    } else {
      acc.unpricedCallCount += 1
    }
  }

  return [...map.entries()]
    .map(([key, bucket]) => ({ key, bucket }))
    .sort((a, b) => b.bucket.estimatedCostUsd - a.bucket.estimatedCostUsd || b.bucket.callCount - a.bucket.callCount)
}

export function BudgetLedgerSection({
  adapter,
  t: explicitT,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.budget.state)
  const { formValues, snapshot, recordsPage } = state
  const usage = snapshot?.usage
  const scheduler = snapshot?.scheduler

  const [bgCapDraft, setBgCapDraft] = useState(String(formValues.dailyBackgroundTokenBudget))
  const [fgCapDraft, setFgCapDraft] = useState(String(formValues.dailyForegroundTokenBudget))
  const [cooldownDraft, setCooldownDraft] = useState(String(formValues.yieldCooldownMs))
  const [maxConcurrentDraft, setMaxConcurrentDraft] = useState(
    String(formValues.maxConcurrentTasks),
  )
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('category')
  const [actionError, setActionError] = useState<string | null>(null)
  const [savingField, setSavingField] = useState<string | null>(null)
  const initialRecordsRequestedRef = useRef(false)

  useEffect(() => {
    setBgCapDraft(String(formValues.dailyBackgroundTokenBudget))
    setFgCapDraft(String(formValues.dailyForegroundTokenBudget))
    setCooldownDraft(String(formValues.yieldCooldownMs))
    setMaxConcurrentDraft(String(formValues.maxConcurrentTasks))
  }, [
    formValues.dailyBackgroundTokenBudget,
    formValues.dailyForegroundTokenBudget,
    formValues.yieldCooldownMs,
    formValues.maxConcurrentTasks,
  ])

  useEffect(() => {
    if (
      state.available &&
      state.status === 'ready' &&
      !state.recordsLoading &&
      recordsPage.records.length === 0 &&
      (usage?.recordCount ?? 0) > 0 &&
      !initialRecordsRequestedRef.current
    ) {
      initialRecordsRequestedRef.current = true
      void adapter.budget.loadUsageRecords(0, recordsPage.limit || 10).catch(() => {
        // Error reflected in state.recordsError
      })
    }
  }, [
    adapter.budget,
    recordsPage.limit,
    recordsPage.records.length,
    state.available,
    state.recordsLoading,
    state.status,
    usage?.recordCount,
  ])

  const bgCapId = useId()
  const fgCapId = useId()
  const cooldownId = useId()
  const maxConcurrentId = useId()

  const runAction = async (field: string, fn: () => Promise<void>): Promise<void> => {
    setActionError(null)
    setSavingField(field)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingField(prev => (prev === field ? null : prev))
    }
  }

  const readOnly = !state.writable

  const handleSaveBgCap = (): void => {
    const parsed = Math.max(0, Math.round(Number(bgCapDraft)))
    if (!Number.isFinite(parsed)) return
    void runAction('bg-cap', () =>
      adapter.budget.updateBudgetField('dailyBackgroundTokenBudget', parsed),
    )
  }

  const handleSaveFgCap = (): void => {
    const parsed = Math.max(0, Math.round(Number(fgCapDraft)))
    if (!Number.isFinite(parsed)) return
    void runAction('fg-cap', () =>
      adapter.budget.updateBudgetField('dailyForegroundTokenBudget', parsed),
    )
  }

  const handleSaveScheduler = (): void => {
    const nextCooldown = Math.max(0, Math.round(Number(cooldownDraft)))
    const nextConcurrent = Math.max(1, Math.round(Number(maxConcurrentDraft)))
    void runAction('scheduler', async () => {
      if (Number.isFinite(nextCooldown) && nextCooldown !== formValues.yieldCooldownMs) {
        await adapter.budget.updateBudgetField('yieldCooldownMs', nextCooldown)
      }
      if (Number.isFinite(nextConcurrent) && nextConcurrent !== formValues.maxConcurrentTasks) {
        await adapter.budget.updateBudgetField('maxConcurrentTasks', nextConcurrent)
      }
    })
  }

  const breakdownRows = useMemo<readonly BreakdownRow[]>(() => {
    const source = breakdownTab === 'category' ? usage?.byCategory : usage?.byModel
    if (source && Object.keys(source).length > 0) {
      return Object.entries(source)
        .map(([key, bucket]) => ({ key, bucket }))
        .sort(
          (a, b) =>
            b.bucket.estimatedCostUsd - a.bucket.estimatedCostUsd ||
            b.bucket.callCount - a.bucket.callCount,
        )
    }
    if (recordsPage.records.length > 0) {
      return deriveBreakdownFromRecords(recordsPage.records, breakdownTab)
    }
    return []
  }, [breakdownTab, recordsPage.records, usage?.byCategory, usage?.byModel])

  const bgUsed = usage?.todayBackgroundTokens ?? 0
  const bgCap = formValues.dailyBackgroundTokenBudget
  const bgRatio = bgCap > 0 ? bgUsed / bgCap : 0

  const fgUsed = usage?.todayForegroundTokens ?? 0
  const fgCap = formValues.dailyForegroundTokenBudget
  const fgRatio = fgCap > 0 ? fgUsed / fgCap : 0

  const pageFrom = recordsPage.total === 0 ? 0 : recordsPage.offset + 1
  const pageTo = Math.min(recordsPage.total, recordsPage.offset + recordsPage.records.length)
  const canPrev = recordsPage.offset > 0 && !state.recordsLoading
  const canNext = recordsPage.offset + recordsPage.limit < recordsPage.total && !state.recordsLoading

  const schedulerBadge = scheduler?.foregroundBusy
    ? { tone: 'neutral' as const, label: t('settings.budget.scheduler.statusBusy') }
    : scheduler?.yieldCooldownActive
      ? { tone: 'neutral' as const, label: t('settings.budget.scheduler.statusCooldown') }
      : { tone: 'neutral' as const, label: t('settings.budget.scheduler.statusIdle') }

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
              onClick={() => void runAction('refresh', () => adapter.budget.refresh())}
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
          {readOnly && (
            <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
          )}

          {/* Daily Budget Bars */}
          <SettingsCard
            title={t('settings.budget.caps.title')}
            description={t('settings.budget.caps.desc')}
            data-testid="settings-budget-caps"
          >
            <div className={opsCss.budgetBlock} data-testid="settings-budget-bg-block">
              <SettingsProgressBar
                ratio={bgCap > 0 ? Math.min(1, bgRatio) : 0}
                tone={bgCap > 0 ? resolveBudgetTone(bgRatio) : 'normal'}
                label={t('settings.budget.caps.todayBackground', {
                  used: formatInt(bgUsed),
                  cap: bgCap > 0 ? formatInt(bgCap) : t('settings.common.unlimited'),
                })}
                detail={bgCap > 0 ? `${Math.round(bgRatio * 100)}%` : t('settings.common.unlimited')}
              />
              <SettingsRow
                label={t('settings.budget.caps.background')}
                htmlFor={bgCapId}
                control={
                  <div className={opsCss.inlineGroup}>
                    <SettingsInput
                      id={bgCapId}
                      type="number"
                      min={0}
                      step={10000}
                      mono
                      disabled={readOnly}
                      className={opsCss.compactNumberInput}
                      data-testid="settings-budget-bg-input"
                      value={bgCapDraft}
                      onChange={e => setBgCapDraft(e.target.value)}
                    />
                    <SettingsButton
                      size="sm"
                      disabled={readOnly || savingField === 'bg-cap'}
                      data-testid="settings-budget-bg-save"
                      onClick={handleSaveBgCap}
                    >
                      {t('settings.common.save')}
                    </SettingsButton>
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={readOnly || savingField === 'bg-cap' || bgCap === 0}
                      data-testid="settings-budget-bg-unlimited"
                      onClick={() => {
                        setBgCapDraft('0')
                        void runAction('bg-cap', () =>
                          adapter.budget.updateBudgetField('dailyBackgroundTokenBudget', 0),
                        )
                      }}
                    >
                      {t('settings.budget.caps.setUnlimited')}
                    </SettingsButton>
                  </div>
                }
              />
            </div>

            <div className={opsCss.budgetBlock} data-testid="settings-budget-fg-block">
              <SettingsProgressBar
                ratio={fgCap > 0 ? Math.min(1, fgRatio) : 0}
                tone={fgCap > 0 ? resolveBudgetTone(fgRatio) : 'normal'}
                label={
                  fgCap > 0
                    ? t('settings.budget.caps.todayForegroundCap', {
                        used: formatInt(fgUsed),
                        cap: formatInt(fgCap),
                      })
                    : t('settings.budget.caps.todayForeground', { used: formatInt(fgUsed) })
                }
                detail={fgCap > 0 ? `${Math.round(fgRatio * 100)}%` : t('settings.common.unlimited')}
              />
              <SettingsRow
                label={t('settings.budget.caps.foreground')}
                description={t('settings.budget.caps.foregroundDesc')}
                htmlFor={fgCapId}
                control={
                  <div className={opsCss.inlineGroup}>
                    <SettingsInput
                      id={fgCapId}
                      type="number"
                      min={0}
                      step={10000}
                      mono
                      disabled={readOnly}
                      className={opsCss.compactNumberInput}
                      data-testid="settings-budget-fg-input"
                      value={fgCapDraft}
                      onChange={e => setFgCapDraft(e.target.value)}
                    />
                    <SettingsButton
                      size="sm"
                      disabled={readOnly || savingField === 'fg-cap'}
                      data-testid="settings-budget-fg-save"
                      onClick={handleSaveFgCap}
                    >
                      {t('settings.common.save')}
                    </SettingsButton>
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={readOnly || savingField === 'fg-cap' || fgCap === 0}
                      data-testid="settings-budget-fg-unlimited"
                      onClick={() => {
                        setFgCapDraft('0')
                        void runAction('fg-cap', () =>
                          adapter.budget.updateBudgetField('dailyForegroundTokenBudget', 0),
                        )
                      }}
                    >
                      {t('settings.budget.caps.setUnlimited')}
                    </SettingsButton>
                  </div>
                }
              />
            </div>
          </SettingsCard>

          {/* Cumulative Summary & Token/Cost Breakdown Tables */}
          <SettingsCard
            title={t('settings.budget.summary.title')}
            data-testid="settings-budget-breakdown"
            actions={
              <SettingsSegment<BreakdownTab>
                compact
                value={breakdownTab}
                ariaLabel={t('settings.budget.summary.title')}
                options={[
                  { value: 'category', label: t('settings.budget.breakdown.byCategory') },
                  { value: 'model', label: t('settings.budget.breakdown.byModel') },
                ]}
                onChange={setBreakdownTab}
              />
            }
          >
            {usage?.totals && (
              <div className={opsCss.metricGrid}>
                <div className={opsCss.metricCell}>
                  <span className={opsCss.metricLabel}>{t('settings.budget.summary.cost')}</span>
                  <span className={opsCss.metricValue} data-testid="settings-budget-total-cost">
                    {formatUsd(usage.totals.estimatedCostUsd)}
                  </span>
                </div>
                <div className={opsCss.metricCell}>
                  <span className={opsCss.metricLabel}>{t('settings.budget.summary.calls')}</span>
                  <span className={opsCss.metricValue}>{formatInt(usage.totals.callCount)}</span>
                </div>
                <div className={opsCss.metricCell}>
                  <span className={opsCss.metricLabel}>{t('settings.budget.summary.input')}</span>
                  <span className={opsCss.metricValue}>
                    {formatInt(usage.totals.uncachedInputTokens)}
                  </span>
                </div>
                <div className={opsCss.metricCell}>
                  <span className={opsCss.metricLabel}>
                    {t('settings.budget.summary.cacheRead')}
                  </span>
                  <span className={opsCss.metricValue}>
                    {formatInt(usage.totals.cacheReadTokens)}
                  </span>
                </div>
                <div className={opsCss.metricCell}>
                  <span className={opsCss.metricLabel}>{t('settings.budget.summary.output')}</span>
                  <span className={opsCss.metricValue}>{formatInt(usage.totals.outputTokens)}</span>
                </div>
                <div className={opsCss.metricCell}>
                  <span className={opsCss.metricLabel}>
                    {t('settings.budget.summary.reasoning')}
                  </span>
                  <span className={opsCss.metricValue}>
                    {formatInt(usage.totals.reasoningTokens)}
                  </span>
                </div>
              </div>
            )}

            {breakdownRows.length === 0 ? (
              <SettingsEmptyState message={t('settings.budget.breakdown.empty')} />
            ) : (
              <div className={opsCss.tableWrap}>
                <table className={opsCss.table} data-testid="settings-budget-breakdown-table">
                  <thead>
                    <tr>
                      <th>
                        {breakdownTab === 'category'
                          ? t('settings.budget.records.colCategory')
                          : t('settings.budget.records.colModel')}
                      </th>
                      <th className={opsCss.numCol}>{t('settings.budget.summary.calls')}</th>
                      <th className={opsCss.numCol}>{t('settings.budget.summary.input')}</th>
                      <th className={opsCss.numCol}>{t('settings.budget.summary.cacheRead')}</th>
                      <th className={opsCss.numCol}>{t('settings.budget.breakdown.cacheWrite')}</th>
                      <th className={opsCss.numCol}>{t('settings.budget.summary.output')}</th>
                      <th className={opsCss.numCol}>{t('settings.budget.records.colCost')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {breakdownRows.map(({ key, bucket }) => (
                      <tr key={key}>
                        <td
                          className={breakdownTab === 'category' ? undefined : opsCss.monoCell}
                          title={key}
                        >
                          {breakdownTab === 'category' ? formatUsageCategoryLabel(key, t) : key}
                        </td>
                        <td className={opsCss.numCol}>{formatInt(bucket.callCount)}</td>
                        <td className={opsCss.numCol}>{formatInt(bucket.uncachedInputTokens)}</td>
                        <td className={opsCss.numCol}>{formatInt(bucket.cacheReadTokens)}</td>
                        <td className={opsCss.numCol}>{formatInt(bucket.cacheWriteTokens)}</td>
                        <td className={opsCss.numCol}>
                          {bucket.reasoningTokens > 0
                            ? `${formatInt(bucket.outputTokens)} (+${formatInt(bucket.reasoningTokens)})`
                            : formatInt(bucket.outputTokens)}
                        </td>
                        <td className={opsCss.numCol}>{formatUsd(bucket.estimatedCostUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className={opsCss.statusStrip}>
              <p className={opsCss.subtleNote}>{t('settings.budget.summary.costNote')}</p>
              {usage?.totals && usage.totals.unpricedCallCount > 0 && (
                <SettingsBadge tone="neutral">
                  {t('settings.budget.summary.unpricedCalls', {
                    count: usage.totals.unpricedCallCount,
                  })}
                </SettingsBadge>
              )}
            </div>
          </SettingsCard>

          {/* Recent Usage Records (Paginated) */}
          <SettingsCard
            title={t('settings.budget.records.title')}
            data-testid="settings-budget-records"
          >
            {state.recordsError && (
              <SettingsBanner tone="danger">{state.recordsError}</SettingsBanner>
            )}

            {state.recordsLoading && recordsPage.records.length === 0 ? (
              <SettingsEmptyState message={t('settings.common.loading')} />
            ) : recordsPage.records.length === 0 ? (
              <SettingsEmptyState message={t('settings.budget.records.empty')} />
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
                        const totalTok = rec.totalInputTokens + rec.outputTokens
                        const statusTone = rec.status === 'error' ? 'danger' : 'neutral'
                        const statusLabel =
                          rec.status === 'ok'
                            ? t('settings.budget.records.statusOk')
                            : rec.status === 'error'
                              ? t('settings.budget.records.statusError')
                              : t('settings.budget.records.statusAborted')
                        return (
                          <tr key={rec.id}>
                            <td className={opsCss.monoCell}>{formatRecordTime(rec.timestamp)}</td>
                            <td title={rec.category}>
                              {formatUsageCategoryLabel(rec.category, t)}
                            </td>
                            <td className={opsCss.monoCell}>{`${rec.provider}/${rec.model}`}</td>
                            <td className={opsCss.numCol}>{formatInt(totalTok)}</td>
                            <td className={opsCss.numCol}>{formatUsd(rec.estimatedCostUsd)}</td>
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
                        void adapter.budget.loadUsageRecords(
                          Math.max(0, recordsPage.offset - recordsPage.limit),
                          recordsPage.limit,
                        )
                      }
                    >
                      {t('settings.budget.records.prev')}
                    </SettingsButton>
                    <SettingsButton
                      size="sm"
                      disabled={!canNext}
                      data-testid="settings-budget-records-next"
                      onClick={() =>
                        void adapter.budget.loadUsageRecords(
                          recordsPage.offset + recordsPage.limit,
                          recordsPage.limit,
                        )
                      }
                    >
                      {t('settings.budget.records.next')}
                    </SettingsButton>
                  </div>
                </div>
              </>
            )}
          </SettingsCard>

          {/* Background Queue Status Card */}
          <SettingsCard
            title={t('settings.budget.scheduler.title')}
            data-testid="settings-budget-scheduler"
            actions={
              <SettingsBadge tone={schedulerBadge.tone} dot>
                {schedulerBadge.label}
              </SettingsBadge>
            }
          >
            <div className={opsCss.statusStrip}>
              <div className={opsCss.inlineGroup}>
                <SettingsBadge>
                  {t('settings.budget.scheduler.running', {
                    count: scheduler?.runningTasks.length ?? 0,
                  })}
                </SettingsBadge>
                <SettingsBadge>
                  {t('settings.budget.scheduler.queued', {
                    count: scheduler?.queuedTasks.length ?? 0,
                  })}
                </SettingsBadge>
                <SettingsBadge>
                  {t('settings.budget.scheduler.recent', {
                    count: scheduler?.recentFinishedTasks?.length ?? 0,
                  })}
                </SettingsBadge>
              </div>
              {scheduler?.stats && (
                <span className={opsCss.metaMuted}>
                  {t('settings.budget.scheduler.statsSummary', {
                    completed: scheduler.stats.completedCount,
                    preempted: scheduler.stats.preemptedCount,
                    failed: scheduler.stats.failedCount,
                  })}
                </span>
              )}
            </div>

            {(scheduler?.runningTasks.length ?? 0) === 0 &&
            (scheduler?.queuedTasks.length ?? 0) === 0 &&
            (scheduler?.recentFinishedTasks?.length ?? 0) === 0 ? (
              <SettingsEmptyState message={t('settings.budget.scheduler.emptyQueue')} />
            ) : (
              <ul className={opsCss.taskList}>
                {(scheduler?.runningTasks ?? []).map(task => {
                  const titleText = formatBackgroundTaskLabel(task, t)
                  const subText = formatUsageCategoryLabel(task.kind, t)
                  return (
                    <li key={task.id} className={opsCss.taskItem}>
                      <div className={opsCss.taskMeta}>
                        <span className={opsCss.taskTitle}>{titleText}</span>
                        {subText !== titleText && (
                          <span className={opsCss.taskSub} title={task.kind}>
                            {subText}
                          </span>
                        )}
                      </div>
                      <SettingsBadge tone="neutral" dot>
                        {t('chat.process.status.running')}
                      </SettingsBadge>
                    </li>
                  )
                })}
                {(scheduler?.queuedTasks ?? []).map(task => {
                  const titleText = formatBackgroundTaskLabel(task, t)
                  const subText = formatUsageCategoryLabel(task.kind, t)
                  return (
                    <li key={task.id} className={opsCss.taskItem}>
                      <div className={opsCss.taskMeta}>
                        <span className={opsCss.taskTitle}>{titleText}</span>
                        {subText !== titleText && (
                          <span className={opsCss.taskSub} title={task.kind}>
                            {subText}
                          </span>
                        )}
                      </div>
                      <SettingsBadge>{t('settings.plugins.list.phase.pending')}</SettingsBadge>
                    </li>
                  )
                })}
                {(scheduler?.recentFinishedTasks ?? []).slice(0, 5).map(task => {
                  const titleText = formatBackgroundTaskLabel(task, t)
                  const subText = formatUsageCategoryLabel(task.kind, t)
                  return (
                    <li key={task.id} className={opsCss.taskItem}>
                      <div className={opsCss.taskMeta}>
                        <span className={opsCss.taskTitle}>{titleText}</span>
                        {subText !== titleText && (
                          <span className={opsCss.taskSub} title={task.kind}>
                            {subText}
                          </span>
                        )}
                      </div>
                      <SettingsBadge
                        tone={task.status === 'failed' ? 'danger' : 'neutral'}
                      >
                        {task.status === 'completed'
                          ? t('settings.budget.records.statusOk')
                          : task.status === 'failed'
                            ? t('settings.budget.records.statusError')
                            : t('settings.budget.records.statusAborted')}
                      </SettingsBadge>
                    </li>
                  )
                })}
              </ul>
            )}

            <SettingsDisclosure label={t('settings.common.advancedToggle')}>
              <div className={settingsControlsCss.fieldGrid}>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={cooldownId}>
                    {t('settings.budget.scheduler.yieldCooldownMs')}
                  </label>
                  <SettingsInput
                    id={cooldownId}
                    type="number"
                    min={0}
                    step={100}
                    mono
                    disabled={readOnly}
                    value={cooldownDraft}
                    onChange={e => setCooldownDraft(e.target.value)}
                  />
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={maxConcurrentId}>
                    {t('settings.budget.scheduler.maxConcurrent')}
                  </label>
                  <SettingsInput
                    id={maxConcurrentId}
                    type="number"
                    min={1}
                    max={8}
                    mono
                    disabled={readOnly}
                    value={maxConcurrentDraft}
                    onChange={e => setMaxConcurrentDraft(e.target.value)}
                  />
                </div>
              </div>
              <div className={opsCss.inlineGroup}>
                <SettingsButton
                  size="sm"
                  disabled={readOnly || savingField === 'scheduler'}
                  onClick={handleSaveScheduler}
                >
                  {savingField === 'scheduler'
                    ? t('settings.common.saving')
                    : t('settings.common.save')}
                </SettingsButton>
              </div>
            </SettingsDisclosure>
          </SettingsCard>
        </>
      )}
    </div>
  )
}
