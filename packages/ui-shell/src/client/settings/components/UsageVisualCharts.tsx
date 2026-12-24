import { useMemo, useState, type ReactNode } from 'react'
import type { ApsisUsageDailyActivityLike } from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import opsCss from './OpsSections.module.css'

export type ActivityMode = 'daily' | 'weekly' | 'cumulative'
export type BreakdownMetric = 'tokens' | 'cost' | 'calls'
export type BreakdownMode = 'model' | 'category'

export const CHART_SERIES_TOKENS: readonly string[] = [
  'var(--apsis-chart-series-1)',
  'var(--apsis-chart-series-2)',
  'var(--apsis-chart-series-3)',
  'var(--apsis-chart-series-4)',
  'var(--apsis-chart-series-5)',
  'var(--apsis-chart-series-6)',
]

export const CHART_SERIES_OTHER = 'var(--apsis-chart-series-other)'

const DOT_LEVEL_VARS: readonly string[] = [
  'var(--apsis-usage-dot-0)',
  'var(--apsis-usage-dot-1)',
  'var(--apsis-usage-dot-2)',
  'var(--apsis-usage-dot-3)',
  'var(--apsis-usage-dot-4)',
]

function formatLocalIsoDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseIsoLocalDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y || 1970, (m || 1) - 1, d || 1)
}

function shiftLocalIsoDate(iso: string, deltaDays: number): string {
  const d = parseIsoLocalDate(iso)
  d.setDate(d.getDate() + deltaDays)
  return formatLocalIsoDate(d)
}

function resolveAnchorToday(todayDate?: string): string {
  if (todayDate && /^\d{4}-\d{2}-\d{2}$/.test(todayDate.trim())) {
    return todayDate.trim()
  }
  return formatLocalIsoDate(new Date())
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

function formatCompactUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0'
  if (value >= 100) return `$${value.toFixed(0)}`
  if (value >= 1) return `$${value.toFixed(2)}`
  if (value >= 0.01) return `$${value.toFixed(2)}`
  return `$${value.toFixed(4)}`
}

function formatMonthLabel(date: Date, isZh: boolean): string {
  const month = date.getMonth() + 1
  if (isZh) return `${month}月`
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return names[date.getMonth()] ?? ''
}

function formatShortDateLabel(iso: string, isZh: boolean): string {
  const d = parseIsoLocalDate(iso)
  const month = d.getMonth() + 1
  const day = d.getDate()
  return isZh ? `${month}月${day}日` : `${formatMonthLabel(d, false)} ${day}`
}

function formatReadoutCost(
  cost: number,
  calls: number,
  quotaCalls: number,
  unpricedCalls: number,
  t: ShellTranslate,
): string {
  if (cost > 0) return formatCompactUsd(cost)
  if (calls > 0 && quotaCalls === calls) return t('settings.budget.summary.accountQuota')
  if (calls > 0 && unpricedCalls === calls) return t('settings.budget.summary.unpriced')
  if (calls > 0 && quotaCalls + unpricedCalls === calls) {
    return `${t('settings.budget.summary.accountQuota')} / ${t('settings.budget.summary.unpriced')}`
  }
  return formatCompactUsd(0)
}

interface DotCell {
  readonly date: string
  readonly weekIdx: number
  readonly dayIdx: number
  readonly tokens: number
  readonly calls: number
  readonly cost: number
  readonly quotaCalls: number
  readonly unpricedCalls: number
  readonly topModel: string | null
  readonly level: 0 | 1 | 2 | 3 | 4
}

function resolveTopModel(entry: ApsisUsageDailyActivityLike | undefined): string | null {
  if (!entry?.byModel) return null
  let bestKey: string | null = null
  let bestVal = -1
  for (const [model, bucket] of Object.entries(entry.byModel)) {
    const score = bucket.totalTokens || bucket.callCount
    if (score > bestVal) {
      bestVal = score
      bestKey = model
    }
  }
  return bestKey
}

export interface TokenActivityPanelProps {
  readonly dailyActivity: readonly ApsisUsageDailyActivityLike[]
  readonly lifetimeTotalTokens?: number
  readonly locale: string
  readonly t: ShellTranslate
  readonly todayDate?: string
}

export function TokenActivityPanel({
  dailyActivity,
  lifetimeTotalTokens,
  locale,
  t,
  todayDate,
}: TokenActivityPanelProps): ReactNode {
  const isZh = locale.toLowerCase().startsWith('zh')
  const anchorToday = useMemo(() => resolveAnchorToday(todayDate), [todayDate])
  const [mode, setMode] = useState<ActivityMode>('daily')
  const [hoveredDotDate, setHoveredDotDate] = useState<string | null>(null)
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)

  const activityMap = useMemo(() => {
    const map = new Map<string, ApsisUsageDailyActivityLike>()
    for (const item of dailyActivity) {
      map.set(item.date, item)
    }
    return map
  }, [dailyActivity])

  const dotGrid = useMemo(() => {
    const today = parseIsoLocalDate(anchorToday)
    const todayDow = (today.getDay() + 6) % 7 // Mon=0..Sun=6
    const totalWeeks = 52
    const totalCells = totalWeeks * 7
    const endOffset = 6 - todayDow
    const gridEndIso = shiftLocalIsoDate(anchorToday, endOffset)

    const rawCells: Array<Omit<DotCell, 'level'>> = []
    let peakTokens = 0

    for (let i = 0; i < totalCells; i += 1) {
      const weekIdx = Math.floor(i / 7)
      const dayIdx = i % 7
      const daysBack = (totalWeeks - 1 - weekIdx) * 7 + (6 - dayIdx)
      const iso = shiftLocalIsoDate(gridEndIso, -daysBack)
      const entry = activityMap.get(iso)
      const tokens = entry?.totalTokens ?? 0
      if (tokens > peakTokens) peakTokens = tokens
      rawCells.push({
        date: iso,
        weekIdx,
        dayIdx,
        tokens,
        calls: entry?.callCount ?? 0,
        cost: entry?.estimatedCostUsd ?? 0,
        quotaCalls: entry?.accountQuotaCallCount ?? 0,
        unpricedCalls: entry?.unpricedCallCount ?? 0,
        topModel: resolveTopModel(entry),
      })
    }

    const cells: DotCell[] = rawCells.map(c => {
      if (c.tokens <= 0 || peakTokens <= 0) return { ...c, level: 0 }
      const ratio = Math.sqrt(c.tokens / peakTokens)
      const level: 1 | 2 | 3 | 4 =
        ratio >= 0.78 ? 4 : ratio >= 0.52 ? 3 : ratio >= 0.27 ? 2 : 1
      return { ...c, level }
    })

    const monthLabels: Array<{ weekIdx: number; label: string; month: number }> = []
    let lastMonth = -1
    for (let w = 0; w < totalWeeks; w += 1) {
      const firstOfWeek = cells[w * 7]
      if (!firstOfWeek) continue
      const d = parseIsoLocalDate(firstOfWeek.date)
      const m = d.getMonth()
      if (m !== lastMonth) {
        monthLabels.push({ weekIdx: w, label: formatMonthLabel(d, isZh), month: m })
        lastMonth = m
      }
    }
    // Avoid crowding or duplicating the trailing month when column 0 starts mid-month from the prior year
    if (monthLabels.length >= 2) {
      const first = monthLabels[0]!
      const second = monthLabels[1]!
      const last = monthLabels[monthLabels.length - 1]!
      if (second.weekIdx - first.weekIdx < 3 || first.month === last.month) {
        monthLabels.shift()
      }
    }

    return { cells, monthLabels }
  }, [activityMap, anchorToday, isZh])

  const weeklySeries = useMemo(() => {
    const weeks = 26
    const today = parseIsoLocalDate(anchorToday)
    const todayDow = (today.getDay() + 6) % 7
    const currentWeekEndIso = shiftLocalIsoDate(anchorToday, 6 - todayDow)

    const buckets: Array<{
      label: string
      rangeLabel: string
      tokens: number
      calls: number
      cost: number
      quotaCalls: number
      unpricedCalls: number
    }> = []

    for (let w = 0; w < weeks; w += 1) {
      const endOffset = (weeks - 1 - w) * 7
      const weekEndIso = shiftLocalIsoDate(currentWeekEndIso, -endOffset)
      const weekStartIso = shiftLocalIsoDate(weekEndIso, -6)
      let tokens = 0
      let calls = 0
      let cost = 0
      let quotaCalls = 0
      let unpricedCalls = 0
      for (let d = 0; d < 7; d += 1) {
        const dayIso = shiftLocalIsoDate(weekStartIso, d)
        const entry = activityMap.get(dayIso)
        if (entry) {
          tokens += entry.totalTokens
          calls += entry.callCount
          cost += entry.estimatedCostUsd
          quotaCalls += entry.accountQuotaCallCount ?? 0
          unpricedCalls += entry.unpricedCallCount ?? 0
        }
      }
      buckets.push({
        label: formatMonthLabel(parseIsoLocalDate(weekStartIso), isZh),
        rangeLabel: `${formatShortDateLabel(weekStartIso, isZh)} ~ ${formatShortDateLabel(weekEndIso, isZh)}`,
        tokens,
        calls,
        cost,
        quotaCalls,
        unpricedCalls,
      })
    }
    return buckets
  }, [activityMap, anchorToday, isZh])

  const cumulativeSeries = useMemo(() => {
    const days = 90
    const windowStartIso = shiftLocalIsoDate(anchorToday, -(days - 1))
    let totalInDaily = 0
    let priorBaseline = 0
    for (const item of dailyActivity) {
      totalInDaily += item.totalTokens
      if (item.date < windowStartIso) {
        priorBaseline += item.totalTokens
      }
    }
    const unrepresentedHistory =
      lifetimeTotalTokens !== undefined && Number.isFinite(lifetimeTotalTokens)
        ? Math.max(0, lifetimeTotalTokens - totalInDaily)
        : 0

    let running = unrepresentedHistory + priorBaseline
    const points: Array<{
      date: string
      label: string
      cumulative: number
      dailyTokens: number
      calls: number
      cost: number
      quotaCalls: number
      unpricedCalls: number
    }> = []

    for (let i = 0; i < days; i += 1) {
      const iso = shiftLocalIsoDate(windowStartIso, i)
      const entry = activityMap.get(iso)
      const dailyTokens = entry?.totalTokens ?? 0
      running += dailyTokens
      points.push({
        date: iso,
        label: formatShortDateLabel(iso, isZh),
        cumulative: running,
        dailyTokens,
        calls: entry?.callCount ?? 0,
        cost: entry?.estimatedCostUsd ?? 0,
        quotaCalls: entry?.accountQuotaCallCount ?? 0,
        unpricedCalls: entry?.unpricedCallCount ?? 0,
      })
    }
    return points
  }, [activityMap, anchorToday, dailyActivity, isZh, lifetimeTotalTokens])

  const hoveredDot = useMemo(
    () => (hoveredDotDate ? (dotGrid.cells.find(c => c.date === hoveredDotDate) ?? null) : null),
    [dotGrid.cells, hoveredDotDate],
  )

  const modes: ReadonlyArray<{ id: ActivityMode; label: string }> = [
    { id: 'daily', label: t('settings.budget.activity.daily') },
    { id: 'weekly', label: t('settings.budget.activity.weekly') },
    { id: 'cumulative', label: t('settings.budget.activity.cumulative') },
  ]

  const activeTooltip = useMemo(() => {
    if (mode === 'daily' && hoveredDot) {
      const costText = formatReadoutCost(
        hoveredDot.cost,
        hoveredDot.calls,
        hoveredDot.quotaCalls,
        hoveredDot.unpricedCalls,
        t,
      )
      return {
        title: hoveredDot.date,
        detail: `${formatCompactTokens(hoveredDot.tokens)} · ${t('settings.budget.activity.callsCount', { count: hoveredDot.calls })} · ${costText}${hoveredDot.topModel ? ` · ${hoveredDot.topModel}` : ''}`,
      }
    }
    if (mode === 'weekly' && hoveredIndex !== null && weeklySeries[hoveredIndex]) {
      const item = weeklySeries[hoveredIndex]
      const costText = formatReadoutCost(
        item.cost,
        item.calls,
        item.quotaCalls,
        item.unpricedCalls,
        t,
      )
      return {
        title: item.rangeLabel,
        detail: `${formatCompactTokens(item.tokens)} · ${t('settings.budget.activity.callsCount', { count: item.calls })} · ${costText}`,
      }
    }
    if (mode === 'cumulative' && hoveredIndex !== null && cumulativeSeries[hoveredIndex]) {
      const item = cumulativeSeries[hoveredIndex]
      const costText = formatReadoutCost(
        item.cost,
        item.calls,
        item.quotaCalls,
        item.unpricedCalls,
        t,
      )
      return {
        title: item.date,
        detail: `${t('settings.budget.activity.cumulative')}: ${formatCompactTokens(item.cumulative)} (+${formatCompactTokens(item.dailyTokens)}) · ${costText}`,
      }
    }
    return null
  }, [cumulativeSeries, hoveredDot, hoveredIndex, mode, t, weeklySeries])

  const peakWeekly = Math.max(1, ...weeklySeries.map(w => w.tokens))
  const peakCumulative = Math.max(1, ...cumulativeSeries.map(p => p.cumulative))

  const cumulativePath = useMemo(() => {
    const plotX = 48
    const plotW = 656
    const plotTop = 14
    const plotH = 128
    const n = cumulativeSeries.length
    if (n === 0) return { line: '', area: '', coords: [] as Array<{ x: number; y: number }> }
    const coords = cumulativeSeries.map((pt, idx) => {
      const x = plotX + (n === 1 ? 0 : (idx / (n - 1)) * plotW)
      const ratio = pt.cumulative / peakCumulative
      const y = plotTop + plotH - ratio * plotH
      return { x, y }
    })
    const line = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
    const last = coords[coords.length - 1]!
    const first = coords[0]!
    const area = `${line} L ${last.x.toFixed(1)} ${(plotTop + plotH).toFixed(1)} L ${first.x.toFixed(1)} ${(plotTop + plotH).toFixed(1)} Z`
    return { line, area, coords }
  }, [cumulativeSeries, peakCumulative])

  return (
    <section className={opsCss.activitySection} aria-label={t('settings.budget.activity.title')}>
      <div className={opsCss.activityHeader}>
        <h3 className={opsCss.activityTitle}>{t('settings.budget.activity.title')}</h3>
        <div
          className={opsCss.activityTabs}
          role="tablist"
          aria-label={t('settings.budget.activity.title')}
          data-testid="settings-budget-activity-mode"
        >
          {modes.map(m => {
            const active = mode === m.id
            return (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`settings-budget-activity-tab-${m.id}`}
                className={`${opsCss.activityTab} ${active ? opsCss.activityTabActive : ''}`}
                onClick={() => {
                  setMode(m.id)
                  setHoveredDotDate(null)
                  setHoveredIndex(null)
                }}
              >
                {m.label}
              </button>
            )
          })}
        </div>
      </div>

      {mode === 'daily' && (
        <div className={opsCss.heatmapWrap}>
          <svg
            viewBox="0 0 728 118"
            className={opsCss.heatmapSvg}
            role="img"
            aria-label={t('settings.budget.activity.title')}
            onMouseLeave={() => setHoveredDotDate(null)}
          >
            {dotGrid.cells.map(cell => {
              const cx = 10 + cell.weekIdx * 13.8
              const cy = 10 + cell.dayIdx * 13.6
              const isSelected = hoveredDotDate === cell.date
              return (
                <circle
                  key={cell.date}
                  cx={cx}
                  cy={cy}
                  r={isSelected ? 5.1 : 4.5}
                  fill={DOT_LEVEL_VARS[cell.level]}
                  className={opsCss.heatmapDot}
                  tabIndex={0}
                  onMouseEnter={() => setHoveredDotDate(cell.date)}
                  onFocus={() => setHoveredDotDate(cell.date)}
                  onBlur={() => setHoveredDotDate(null)}
                />
              )
            })}
            {dotGrid.monthLabels.map(m => (
              <text
                key={`${m.weekIdx}-${m.label}`}
                x={10 + m.weekIdx * 13.8}
                y={112}
                className={opsCss.chartAxisText}
              >
                {m.label}
              </text>
            ))}
          </svg>
        </div>
      )}

      {mode === 'weekly' && (
        <div className={opsCss.chartCanvasWrap}>
          <svg
            viewBox="0 0 720 176"
            className={opsCss.chartSvg}
            role="img"
            aria-label={t('settings.budget.activity.weekly')}
            onMouseLeave={() => setHoveredIndex(null)}
          >
            {[0, 0.5, 1].map(frac => {
              const y = 16 + (1 - frac) * 124
              return (
                <g key={frac}>
                  <line
                    x1={48}
                    y1={y}
                    x2={704}
                    y2={y}
                    stroke="var(--apsis-chart-grid-line)"
                    strokeDasharray="3 3"
                  />
                  <text x={42} y={y + 4} textAnchor="end" className={opsCss.chartAxisText}>
                    {formatCompactTokens(peakWeekly * frac)}
                  </text>
                </g>
              )
            })}
            {weeklySeries.map((bucket, idx) => {
              const slotW = 656 / weeklySeries.length
              const barW = Math.max(6, Math.min(18, slotW * 0.64))
              const x = 48 + idx * slotW + (slotW - barW) / 2
              const h = bucket.tokens > 0 ? Math.max(3, (bucket.tokens / peakWeekly) * 124) : 0
              const y = 140 - h
              const isHovered = hoveredIndex === idx
              return (
                <g
                  key={bucket.rangeLabel}
                  onMouseEnter={() => setHoveredIndex(idx)}
                  onFocus={() => setHoveredIndex(idx)}
                >
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx={3}
                    fill={isHovered ? 'var(--apsis-warm)' : 'var(--apsis-chart-series-1)'}
                    opacity={isHovered ? 1 : 0.82}
                  />
                  {idx % 4 === 0 && (
                    <text
                      x={x + barW / 2}
                      y={162}
                      textAnchor="middle"
                      className={opsCss.chartAxisText}
                    >
                      {bucket.label}
                    </text>
                  )}
                </g>
              )
            })}
          </svg>
        </div>
      )}

      {mode === 'cumulative' && (
        <div className={opsCss.chartCanvasWrap}>
          <svg
            viewBox="0 0 720 176"
            className={opsCss.chartSvg}
            role="img"
            aria-label={t('settings.budget.activity.cumulative')}
            onMouseLeave={() => setHoveredIndex(null)}
          >
            <defs>
              <linearGradient id="apsis-usage-cum-grad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--apsis-chart-area-top)" />
                <stop offset="100%" stopColor="var(--apsis-chart-area-bottom)" />
              </linearGradient>
            </defs>
            {[0, 0.5, 1].map(frac => {
              const y = 14 + (1 - frac) * 128
              return (
                <g key={frac}>
                  <line
                    x1={48}
                    y1={y}
                    x2={704}
                    y2={y}
                    stroke="var(--apsis-chart-grid-line)"
                    strokeDasharray="3 3"
                  />
                  <text x={42} y={y + 4} textAnchor="end" className={opsCss.chartAxisText}>
                    {formatCompactTokens(peakCumulative * frac)}
                  </text>
                </g>
              )
            })}
            {cumulativePath.area && (
              <path d={cumulativePath.area} fill="url(#apsis-usage-cum-grad)" />
            )}
            {cumulativePath.line && (
              <path
                d={cumulativePath.line}
                fill="none"
                stroke="var(--apsis-warm)"
                strokeWidth={2}
              />
            )}
            {cumulativeSeries.map((pt, idx) => {
              const coord = cumulativePath.coords[idx]
              if (!coord) return null
              const isHovered = hoveredIndex === idx
              const showTick = idx === 0 || idx === 30 || idx === 60 || idx === cumulativeSeries.length - 1
              const slotW = 656 / Math.max(1, cumulativeSeries.length)
              const hitW = Math.max(6, slotW)
              const hitX = Math.max(48, Math.min(704 - hitW, coord.x - hitW / 2))
              return (
                <g
                  key={pt.date}
                  onMouseEnter={() => setHoveredIndex(idx)}
                  onFocus={() => setHoveredIndex(idx)}
                >
                  <rect
                    x={hitX}
                    y={16}
                    width={hitW}
                    height={134}
                    fill="transparent"
                  />
                  {isHovered && (
                    <>
                      <line
                        x1={coord.x}
                        y1={14}
                        x2={coord.x}
                        y2={142}
                        stroke="var(--apsis-warm)"
                        strokeDasharray="2 3"
                      />
                      <circle cx={coord.x} cy={coord.y} r={4} fill="var(--apsis-warm)" />
                    </>
                  )}
                  {showTick && (
                    <text
                      x={coord.x}
                      y={162}
                      textAnchor={idx === 0 ? 'start' : idx === cumulativeSeries.length - 1 ? 'end' : 'middle'}
                      className={opsCss.chartAxisText}
                    >
                      {pt.label}
                    </text>
                  )}
                </g>
              )
            })}
          </svg>
        </div>
      )}

      <div className={opsCss.heatmapFooter}>
        <div className={opsCss.heatmapReadout}>
          {activeTooltip ? (
            <>
              <span className={opsCss.heatmapReadoutDate}>{activeTooltip.title}</span>
              <span className={opsCss.heatmapReadoutDetail}>{activeTooltip.detail}</span>
            </>
          ) : (
            <span className={opsCss.metaMuted}>
              {mode === 'daily'
                ? t('settings.budget.activity.hoverHint')
                : t('settings.budget.activity.hoverChartHint')}
            </span>
          )}
        </div>
        {mode === 'daily' && (
          <div className={opsCss.heatmapLegend}>
            <span className={opsCss.metaMuted}>{t('settings.budget.activity.less')}</span>
            {DOT_LEVEL_VARS.map((colorVar, idx) => (
              <span
                key={idx}
                className={opsCss.heatmapLegendDot}
                style={{ background: colorVar }}
              />
            ))}
            <span className={opsCss.metaMuted}>{t('settings.budget.activity.more')}</span>
          </div>
        )}
      </div>
    </section>
  )
}

export interface DailyBreakdownChartProps {
  readonly dailyActivity: readonly ApsisUsageDailyActivityLike[]
  readonly metric: BreakdownMetric
  readonly breakdownBy: BreakdownMode
  readonly seriesColorMap?: ReadonlyMap<string, string>
  readonly modelColorMap?: ReadonlyMap<string, string>
  readonly formatCategoryLabel?: (category: string) => string
  readonly locale: string
  readonly t: ShellTranslate
  readonly todayDate?: string
}

export function DailyBreakdownChart({
  dailyActivity,
  metric,
  breakdownBy,
  seriesColorMap,
  modelColorMap,
  formatCategoryLabel,
  locale,
  t,
  todayDate,
}: DailyBreakdownChartProps): ReactNode {
  const isZh = locale.toLowerCase().startsWith('zh')
  const anchorToday = useMemo(() => resolveAnchorToday(todayDate), [todayDate])
  const colorMap = seriesColorMap ?? modelColorMap
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const { series, topKeys, topColorMap, hasOther, maxVal } = useMemo(() => {
    const days = 30
    const map = new Map<string, ApsisUsageDailyActivityLike>()
    for (const item of dailyActivity) map.set(item.date, item)

    const startIso = shiftLocalIsoDate(anchorToday, -(days - 1))
    const keyTotals = new Map<string, number>()
    const rawRows: Array<{
      date: string
      label: string
      total: number
      calls: number
      quotaCalls: number
      unpricedCalls: number
      rawSegs: Array<{ key: string; value: number }>
      fallbackCategoryTotal?: number
    }> = []

    for (let i = 0; i < days; i += 1) {
      const iso = shiftLocalIsoDate(startIso, i)
      const entry = map.get(iso)
      if (!entry) {
        rawRows.push({
          date: iso,
          label: formatShortDateLabel(iso, isZh),
          total: 0,
          calls: 0,
          quotaCalls: 0,
          unpricedCalls: 0,
          rawSegs: [],
        })
        continue
      }

      const dayCalls = entry.callCount
      const dayQuota = entry.accountQuotaCallCount ?? 0
      const dayUnpriced = entry.unpricedCallCount ?? 0

      if (breakdownBy === 'model') {
        const modelEntries = Object.entries(entry.byModel ?? {})
        let dayTotal = 0
        const rawSegs: Array<{ key: string; value: number }> = []
        for (const [modelKey, bucket] of modelEntries) {
          const val =
            metric === 'cost'
              ? bucket.estimatedCostUsd
              : metric === 'calls'
                ? bucket.callCount
                : bucket.totalTokens
          if (val > 0) {
            rawSegs.push({ key: modelKey, value: val })
            dayTotal += val
            keyTotals.set(modelKey, (keyTotals.get(modelKey) ?? 0) + val)
          }
        }
        rawRows.push({
          date: iso,
          label: formatShortDateLabel(iso, isZh),
          total: dayTotal,
          calls: dayCalls,
          quotaCalls: dayQuota,
          unpricedCalls: dayUnpriced,
          rawSegs,
        })
      } else {
        const catEntries = Object.entries(entry.byCategory ?? {})
        if (catEntries.length > 0) {
          let dayTotal = 0
          const rawSegs: Array<{ key: string; value: number }> = []
          for (const [catKey, bucket] of catEntries) {
            const val =
              metric === 'cost'
                ? bucket.estimatedCostUsd
                : metric === 'calls'
                  ? bucket.callCount
                  : bucket.totalTokens
            if (val > 0) {
              rawSegs.push({ key: catKey, value: val })
              dayTotal += val
              keyTotals.set(catKey, (keyTotals.get(catKey) ?? 0) + val)
            }
          }
          rawRows.push({
            date: iso,
            label: formatShortDateLabel(iso, isZh),
            total: dayTotal,
            calls: dayCalls,
            quotaCalls: dayQuota,
            unpricedCalls: dayUnpriced,
            rawSegs,
          })
        } else {
          const total =
            metric === 'cost'
              ? entry.estimatedCostUsd
              : metric === 'calls'
                ? entry.callCount
                : entry.totalTokens
          rawRows.push({
            date: iso,
            label: formatShortDateLabel(iso, isZh),
            total,
            calls: dayCalls,
            quotaCalls: dayQuota,
            unpricedCalls: dayUnpriced,
            rawSegs: [],
            fallbackCategoryTotal: total,
          })
        }
      }
    }

    const sortedAll = [...keyTotals.entries()].sort((a, b) => b[1] - a[1])
    const top5Keys = sortedAll.slice(0, 5).map(([key]) => key)
    const top5Set = new Set(top5Keys)
    const topColorMap = new Map<string, string>()
    const usedColors = new Set<string>()
    for (const key of top5Keys) {
      const mapped = colorMap?.get(key)
      if (mapped && mapped !== CHART_SERIES_OTHER && !usedColors.has(mapped)) {
        topColorMap.set(key, mapped)
        usedColors.add(mapped)
      }
    }
    top5Keys.forEach((key, idx) => {
      if (topColorMap.has(key)) return
      const fallback =
        CHART_SERIES_TOKENS.find(tok => !usedColors.has(tok)) ??
        CHART_SERIES_TOKENS[idx % CHART_SERIES_TOKENS.length] ??
        CHART_SERIES_OTHER
      topColorMap.set(key, fallback)
      usedColors.add(fallback)
    })

    let otherTotal = 0
    const rows = rawRows.map(row => {
      if (row.total <= 0) {
        return {
          date: row.date,
          label: row.label,
          total: 0,
          calls: row.calls,
          quotaCalls: row.quotaCalls,
          unpricedCalls: row.unpricedCalls,
          segments: [] as Array<{ key: string; value: number; color: string }>,
        }
      }
      if (breakdownBy === 'category' && row.fallbackCategoryTotal !== undefined) {
        const color =
          metric === 'cost' ? 'var(--apsis-chart-series-1)' : 'var(--apsis-chart-series-2)'
        return {
          date: row.date,
          label: row.label,
          total: row.total,
          calls: row.calls,
          quotaCalls: row.quotaCalls,
          unpricedCalls: row.unpricedCalls,
          segments: [{ key: '__category__', value: row.fallbackCategoryTotal, color }],
        }
      }

      const bucketed = new Map<string, number>()
      let dayOther = 0
      for (const seg of row.rawSegs) {
        if (top5Set.has(seg.key)) {
          bucketed.set(seg.key, (bucketed.get(seg.key) ?? 0) + seg.value)
        } else {
          dayOther += seg.value
        }
      }
      otherTotal += dayOther

      const segments: Array<{ key: string; value: number; color: string }> = []
      for (const key of top5Keys) {
        const val = bucketed.get(key) ?? 0
        if (val > 0) {
          segments.push({ key, value: val, color: topColorMap.get(key) ?? CHART_SERIES_OTHER })
        }
      }
      if (dayOther > 0) {
        segments.push({ key: '__other__', value: dayOther, color: CHART_SERIES_OTHER })
      }
      return {
        date: row.date,
        label: row.label,
        total: row.total,
        calls: row.calls,
        quotaCalls: row.quotaCalls,
        unpricedCalls: row.unpricedCalls,
        segments,
      }
    })

    const peak = Math.max(0, ...rows.map(r => r.total))
    return { series: rows, topKeys: top5Keys, topColorMap, hasOther: otherTotal > 0, maxVal: peak }
  }, [anchorToday, breakdownBy, colorMap, dailyActivity, isZh, metric])

  const formatTick = (val: number): string => {
    if (metric === 'cost') return formatCompactUsd(val)
    if (metric === 'calls') return String(Math.round(val))
    return formatCompactTokens(val)
  }

  if (maxVal <= 0) {
    return (
      <div className={opsCss.chartEmptyNote} data-testid="settings-budget-chart-empty">
        {t('settings.budget.chart.emptyMetric')}
      </div>
    )
  }

  const hovered = hoveredIdx !== null ? series[hoveredIdx] : null

  return (
    <div className={opsCss.chartCardBody}>
      <div className={opsCss.chartCanvasWrap}>
        <svg
          viewBox="0 0 720 190"
          className={opsCss.chartSvg}
          role="img"
          aria-label={t('settings.budget.breakdown.title')}
          onMouseLeave={() => setHoveredIdx(null)}
        >
          {[0, 0.5, 1].map(frac => {
            const y = 16 + (1 - frac) * 134
            return (
              <g key={frac}>
                <line
                  x1={56}
                  y1={y}
                  x2={704}
                  y2={y}
                  stroke="var(--apsis-chart-grid-line)"
                  strokeDasharray="3 3"
                />
                <text x={50} y={y + 4} textAnchor="end" className={opsCss.chartAxisText}>
                  {formatTick(maxVal * frac)}
                </text>
              </g>
            )
          })}

          {series.map((row, idx) => {
            const slotW = 648 / series.length
            const barW = Math.max(5, Math.min(18, slotW * 0.62))
            const x = 56 + idx * slotW + (slotW - barW) / 2
            const isHovered = hoveredIdx === idx

            let cursorY = 150
            return (
              <g
                key={row.date}
                onMouseEnter={() => setHoveredIdx(idx)}
                onFocus={() => setHoveredIdx(idx)}
              >
                <rect
                  x={56 + idx * slotW}
                  y={16}
                  width={slotW}
                  height={134}
                  fill="transparent"
                />
                {(() => {
                  const dayTotalH = row.total > 0 ? Math.max(2, (row.total / maxVal) * 134) : 0
                  return row.segments.map(seg => {
                    const segH = row.total > 0 ? (seg.value / row.total) * dayTotalH : 0
                    if (segH <= 0) return null
                    cursorY -= segH
                    return (
                      <rect
                        key={seg.key}
                        x={x}
                        y={cursorY}
                        width={barW}
                        height={segH}
                        rx={1.5}
                        fill={seg.color}
                        opacity={isHovered ? 1 : 0.88}
                      />
                    )
                  })
                })()}
                {idx % 5 === 0 && (
                  <text
                    x={x + barW / 2}
                    y={174}
                    textAnchor="middle"
                    className={opsCss.chartAxisText}
                  >
                    {row.label}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>

      <div className={opsCss.chartMetaRow}>
        <div className={opsCss.chartLegendList}>
          {topKeys.length > 0 ? (
            <>
              {topKeys.map((key, idx) => {
                const dotColor = topColorMap.get(key) ?? CHART_SERIES_TOKENS[idx] ?? CHART_SERIES_OTHER
                const labelText =
                  breakdownBy === 'category' && formatCategoryLabel
                    ? formatCategoryLabel(key)
                    : key
                return (
                  <span key={key} className={opsCss.chartLegendItem}>
                    <span
                      className={opsCss.chartLegendDot}
                      style={{ background: dotColor }}
                    />
                    <span className={breakdownBy === 'model' ? opsCss.monoText : undefined}>
                      {labelText}
                    </span>
                  </span>
                )
              })}
              {hasOther && (
                <span className={opsCss.chartLegendItem}>
                  <span
                    className={opsCss.chartLegendDot}
                    style={{ background: CHART_SERIES_OTHER }}
                  />
                  <span>{t('settings.budget.chart.other')}</span>
                </span>
              )}
            </>
          ) : (
            <span className={opsCss.chartLegendItem}>
              <span
                className={opsCss.chartLegendDot}
                style={{
                  background:
                    metric === 'cost'
                      ? 'var(--apsis-chart-series-1)'
                      : 'var(--apsis-chart-series-2)',
                }}
              />
              <span>{t('settings.budget.breakdown.byCategory')}</span>
            </span>
          )}
        </div>

        {hovered && (
          <div className={opsCss.chartHoverSummary}>
            <span className={opsCss.heatmapReadoutDate}>{hovered.date}</span>
            <span className={opsCss.heatmapReadoutDetail}>
              {metric === 'cost'
                ? formatReadoutCost(
                    hovered.total,
                    hovered.calls,
                    hovered.quotaCalls,
                    hovered.unpricedCalls,
                    t,
                  )
                : formatTick(hovered.total)}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

