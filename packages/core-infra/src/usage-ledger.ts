import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { readUtf8SyncWithRetry, writeJsonAtomicSync } from './fs-atomic.js'
import type {
  AuxiliaryModelSlotId,
  DisjointTokenBreakdown,
  UsageBucket,
  UsageBudgetClass,
  UsageLedgerSnapshot,
  UsageRecord,
  UsageRecordsPage,
} from './types.js'

/**
 * Reference per-1M-token USD rates for common auxiliary & frontier models (indicative estimates only).
 * Exact model match always wins; prefix matching is sorted longest-first with boundary check so
 * newer sub-models (e.g. `claude-opus-4-5`) never accidentally match older prefixes (`claude-opus-4`).
 */
export interface ModelPricingRatePerMillion {
  readonly matchPrefix: string
  readonly inputUsd: number
  readonly cacheReadUsd: number
  readonly cacheWriteUsd: number
  readonly outputUsd: number
  readonly verifiedAt?: string
}

export const PRICING_TABLE_VERIFIED_AT = '2026-11' as const

const DEFAULT_PRICING_TABLE: readonly ModelPricingRatePerMillion[] = [
  // Google Gemini family
  { matchPrefix: 'gemini-2.5-flash-lite', inputUsd: 0.1, cacheReadUsd: 0.025, cacheWriteUsd: 0.1, outputUsd: 0.4, verifiedAt: '2026-11' },
  { matchPrefix: 'gemini-2.5-flash', inputUsd: 0.3, cacheReadUsd: 0.075, cacheWriteUsd: 0.3, outputUsd: 2.5, verifiedAt: '2026-11' },
  { matchPrefix: 'gemini-2.5-pro', inputUsd: 1.25, cacheReadUsd: 0.3125, cacheWriteUsd: 1.25, outputUsd: 10.0, verifiedAt: '2026-11' },
  { matchPrefix: 'gemini-3-flash', inputUsd: 0.3, cacheReadUsd: 0.075, cacheWriteUsd: 0.3, outputUsd: 2.5, verifiedAt: '2026-11' },
  { matchPrefix: 'gemini-3-pro', inputUsd: 1.25, cacheReadUsd: 0.3125, cacheWriteUsd: 1.25, outputUsd: 10.0, verifiedAt: '2026-11' },
  // Anthropic Claude family (newer 4.5 / 4.6 models listed explicitly so they never hit legacy Opus 4 rates)
  { matchPrefix: 'claude-3-5-haiku', inputUsd: 0.8, cacheReadUsd: 0.08, cacheWriteUsd: 1.0, outputUsd: 4.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-haiku-4-5', inputUsd: 1.0, cacheReadUsd: 0.1, cacheWriteUsd: 1.25, outputUsd: 5.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-haiku-4', inputUsd: 1.0, cacheReadUsd: 0.1, cacheWriteUsd: 1.25, outputUsd: 5.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-sonnet-4-5', inputUsd: 3.0, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-sonnet-4-6', inputUsd: 3.0, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-sonnet-4', inputUsd: 3.0, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-3-7-sonnet', inputUsd: 3.0, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-opus-4-5', inputUsd: 5.0, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-opus-4-6', inputUsd: 5.0, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-opus-4-1', inputUsd: 15.0, cacheReadUsd: 1.5, cacheWriteUsd: 18.75, outputUsd: 75.0, verifiedAt: '2026-11' },
  { matchPrefix: 'claude-opus-4', inputUsd: 15.0, cacheReadUsd: 1.5, cacheWriteUsd: 18.75, outputUsd: 75.0, verifiedAt: '2026-11' },
  // DeepSeek family
  { matchPrefix: 'deepseek-chat', inputUsd: 0.27, cacheReadUsd: 0.07, cacheWriteUsd: 0.27, outputUsd: 1.1, verifiedAt: '2026-11' },
  { matchPrefix: 'deepseek-reasoner', inputUsd: 0.55, cacheReadUsd: 0.14, cacheWriteUsd: 0.55, outputUsd: 2.19, verifiedAt: '2026-11' },
  // OpenAI family
  { matchPrefix: 'gpt-4.1-nano', inputUsd: 0.1, cacheReadUsd: 0.025, cacheWriteUsd: 0.1, outputUsd: 0.4, verifiedAt: '2026-11' },
  { matchPrefix: 'gpt-4.1-mini', inputUsd: 0.4, cacheReadUsd: 0.1, cacheWriteUsd: 0.4, outputUsd: 1.6, verifiedAt: '2026-11' },
  { matchPrefix: 'gpt-4.1', inputUsd: 2.0, cacheReadUsd: 0.5, cacheWriteUsd: 2.0, outputUsd: 8.0, verifiedAt: '2026-11' },
  { matchPrefix: 'gpt-4o-mini', inputUsd: 0.15, cacheReadUsd: 0.075, cacheWriteUsd: 0.15, outputUsd: 0.6, verifiedAt: '2026-11' },
  { matchPrefix: 'gpt-4o', inputUsd: 2.5, cacheReadUsd: 1.25, cacheWriteUsd: 2.5, outputUsd: 10.0, verifiedAt: '2026-11' },
]

function emptyBucket(): UsageBucket {
  return {
    callCount: 0,
    errorCount: 0,
    abortedCount: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    estimatedCostUsd: 0,
    unpricedCallCount: 0,
  }
}

function accumulateBucket(prev: UsageBucket, rec: UsageRecord): UsageBucket {
  const estimatedCostUsd = Number(
    (prev.estimatedCostUsd + (rec.estimatedCostUsd ?? 0)).toFixed(8),
  )
  return {
    callCount: prev.callCount + 1,
    errorCount: prev.errorCount + (rec.status === 'error' ? 1 : 0),
    abortedCount: prev.abortedCount + (rec.status === 'aborted' ? 1 : 0),
    uncachedInputTokens: prev.uncachedInputTokens + rec.uncachedInputTokens,
    cacheReadTokens: prev.cacheReadTokens + rec.cacheReadTokens,
    cacheWriteTokens: prev.cacheWriteTokens + rec.cacheWriteTokens,
    totalInputTokens: prev.totalInputTokens + rec.totalInputTokens,
    outputTokens: prev.outputTokens + rec.outputTokens,
    reasoningTokens: prev.reasoningTokens + rec.reasoningTokens,
    estimatedCostUsd,
    unpricedCallCount: prev.unpricedCallCount + (rec.estimatedCostUsd === null ? 1 : 0),
  }
}

function mergeBuckets(a: UsageBucket, b: UsageBucket): UsageBucket {
  return {
    callCount: a.callCount + b.callCount,
    errorCount: a.errorCount + b.errorCount,
    abortedCount: a.abortedCount + b.abortedCount,
    uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalInputTokens: a.totalInputTokens + b.totalInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    estimatedCostUsd: Number((a.estimatedCostUsd + b.estimatedCostUsd).toFixed(8)),
    unpricedCallCount: a.unpricedCallCount + b.unpricedCallCount,
  }
}

const FOREGROUND_AUX_CATEGORIES = new Set<string>([
  'web:grounding',
  'group:router',
  'group:compaction',
  'agent:handoff',
  'session:title',
])

/**
 * Classify an auxiliary call category into `'foreground'` vs `'background'` (`§5-②`):
 * Interactive user-driven auxiliary calls (`web:grounding`, `group:router`, `group:compaction`,
 * `agent:handoff`) are tracked in the foreground bucket and MUST NOT consume the unattended
 * daily Dreaming background token cap.
 */
export function inferUsageBudgetClass(category: string): UsageBudgetClass {
  const norm = category.trim().toLowerCase()
  if (
    FOREGROUND_AUX_CATEGORIES.has(norm) ||
    norm.startsWith('web:') ||
    norm.startsWith('foreground:')
  ) {
    return 'foreground'
  }
  return 'background'
}

/**
 * Total billed/consumed tokens for a single usage record under DSH `TokenUsage` semantics:
 * `reasoningTokens` is a subset of `outputTokens` (never added on top of `outputTokens`, fixing `W-P2-04`).
 */
export function computeRecordTotalTokens(tokens: DisjointTokenBreakdown): number {
  return tokens.totalInputTokens + Math.max(tokens.outputTokens, tokens.reasoningTokens)
}

/**
 * Normalize DSH `TokenUsage` where `inputTokens` is strictly disjoint from `cacheReadTokens` and `cacheWriteTokens`.
 */
export function normalizeDisjointTokenUsage(usage?: Partial<TokenUsage>): DisjointTokenBreakdown {
  const uncachedInputTokens = Math.max(0, Math.floor(usage?.inputTokens ?? 0))
  const cacheReadTokens = Math.max(0, Math.floor(usage?.cacheReadTokens ?? 0))
  const cacheWriteTokens = Math.max(0, Math.floor(usage?.cacheWriteTokens ?? 0))
  const outputTokens = Math.max(0, Math.floor(usage?.outputTokens ?? 0))
  const reasoningTokens = Math.max(0, Math.floor(usage?.reasoningTokens ?? 0))
  const totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens

  return {
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    outputTokens,
    reasoningTokens,
  }
}

function matchesPrefixBoundary(candidate: string, prefix: string): boolean {
  if (!candidate.startsWith(prefix)) return false
  if (candidate.length === prefix.length) return true
  const nextChar = candidate[prefix.length]
  return nextChar === '-' || nextChar === '@' || nextChar === ':' || nextChar === '.'
}

export function matchModelPricingRate(
  model: string,
  customRates: readonly ModelPricingRatePerMillion[] = [],
): ModelPricingRatePerMillion | null {
  const normalizedModel = model.trim().toLowerCase().replace(/^models\//, '')
  if (!normalizedModel) return null
  const basename = normalizedModel.includes('/') ? normalizedModel.split('/').pop()! : normalizedModel

  // 1. Custom exact match -> Default exact match
  for (const rate of customRates) {
    const key = rate.matchPrefix.trim().toLowerCase()
    if (normalizedModel === key || basename === key) return rate
  }
  for (const rate of DEFAULT_PRICING_TABLE) {
    const key = rate.matchPrefix.trim().toLowerCase()
    if (normalizedModel === key || basename === key) return rate
  }

  // 2. Longest boundary-aware prefix fallback (custom overrides win on equal length)
  const sortedPrefixes = [...customRates, ...DEFAULT_PRICING_TABLE].sort(
    (a, b) => b.matchPrefix.length - a.matchPrefix.length,
  )
  for (const rate of sortedPrefixes) {
    const key = rate.matchPrefix.trim().toLowerCase()
    if (matchesPrefixBoundary(normalizedModel, key) || matchesPrefixBoundary(basename, key)) {
      return rate
    }
  }

  return null
}

export function estimateModelCallCostUsd(
  model: string,
  tokens: DisjointTokenBreakdown,
  customRates: readonly ModelPricingRatePerMillion[] = [],
): number | null {
  const matched = matchModelPricingRate(model, customRates)
  if (!matched) return null

  const usd =
    (tokens.uncachedInputTokens * matched.inputUsd +
      tokens.cacheReadTokens * matched.cacheReadUsd +
      tokens.cacheWriteTokens * matched.cacheWriteUsd +
      tokens.outputTokens * matched.outputUsd) /
    1_000_000

  return Number(usd.toFixed(8))
}

export interface RecordBackgroundUsageInput {
  readonly category: string
  /** Optional explicit budget bucket override; inferred from `category` when omitted. */
  readonly budgetClass?: UsageBudgetClass
  readonly slot: AuxiliaryModelSlotId | 'custom'
  readonly provider: string
  readonly model: string
  readonly scopeKey?: string
  readonly durationMs: number
  readonly status: 'ok' | 'aborted' | 'error'
  readonly usage?: Partial<TokenUsage>
  /** Optional per-request surcharge in USD (e.g. Anthropic/Gemini/OpenRouter web search fees). */
  readonly extraCostUsd?: number
}

export interface BackgroundUsageLedgerOptions {
  readonly storageFilePath?: string
  readonly maxRecentRecords?: number
  readonly customPricingRates?: readonly ModelPricingRatePerMillion[]
  readonly getDailyTokenBudget?: () => number
  readonly getDailyForegroundTokenBudget?: () => number
  readonly onChange?: () => void
}

interface PersistedDailyUsageCounter {
  readonly date: string
  /** Daily background token total (enforced against `dailyBackgroundTokenBudget`). */
  readonly totalTokens: number
  /** Daily foreground auxiliary token total (tracked separately from Dreaming budget). */
  readonly foregroundTokens?: number
}

interface PersistedUsageLedgerFile {
  readonly totals?: UsageBucket
  readonly byBudgetClass?: {
    readonly background?: UsageBucket
    readonly foreground?: UsageBucket
  }
  readonly byCategory?: Record<string, UsageBucket>
  readonly byModel?: Record<string, UsageBucket>
  readonly recentRecords?: UsageRecord[]
  readonly dailyUsage?: PersistedDailyUsageCounter
  readonly updatedAt?: number
}

function formatLocalCalendarDate(tsMs: number): string {
  const d = new Date(tsMs)
  const y = String(d.getFullYear())
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function resolveRecordBudgetClass(rec: Pick<UsageRecord, 'budgetClass' | 'category'>): UsageBudgetClass {
  return rec.budgetClass === 'foreground' || rec.budgetClass === 'background'
    ? rec.budgetClass
    : inferUsageBudgetClass(rec.category)
}

export class BackgroundUsageLedger {
  private totals: UsageBucket = emptyBucket()
  private byBudgetClass: { background: UsageBucket; foreground: UsageBucket } = {
    background: emptyBucket(),
    foreground: emptyBucket(),
  }
  private byCategory: Record<string, UsageBucket> = {}
  private byModel: Record<string, UsageBucket> = {}
  private recentRecords: UsageRecord[] = []
  private dailyUsage: PersistedDailyUsageCounter = {
    date: formatLocalCalendarDate(Date.now()),
    totalTokens: 0,
    foregroundTokens: 0,
  }
  private updatedAt = Date.now()
  private revision = 1
  private readonly maxRecent: number
  private customRates: ModelPricingRatePerMillion[]

  constructor(private readonly options: BackgroundUsageLedgerOptions = {}) {
    this.maxRecent = Math.max(10, options.maxRecentRecords ?? 200)
    this.customRates = [...(options.customPricingRates ?? [])]
    this.loadFromDisk()
  }

  registerPricingRate(rate: ModelPricingRatePerMillion): void {
    const normalizedKey = rate.matchPrefix.trim().toLowerCase()
    const idx = this.customRates.findIndex(item => item.matchPrefix.trim().toLowerCase() === normalizedKey)
    if (idx !== -1) {
      this.customRates[idx] = rate
    } else {
      this.customRates.unshift(rate)
    }
    this.revision += 1
    this.options.onChange?.()
  }

  record(input: RecordBackgroundUsageInput): UsageRecord {
    const breakdown = normalizeDisjointTokenUsage(input.usage)
    const tokenCostUsd = estimateModelCallCostUsd(input.model, breakdown, this.customRates)
    const extraUsd =
      typeof input.extraCostUsd === 'number' && Number.isFinite(input.extraCostUsd) && input.extraCostUsd > 0
        ? input.extraCostUsd
        : 0
    const estimatedCostUsd =
      tokenCostUsd !== null
        ? Number((tokenCostUsd + extraUsd).toFixed(8))
        : extraUsd > 0
          ? Number(extraUsd.toFixed(8))
          : null
    const modelKey = `${input.provider}/${input.model}`
    const budgetClass: UsageBudgetClass = input.budgetClass ?? inferUsageBudgetClass(input.category)

    const record: UsageRecord = {
      id: `u_${randomUUID().slice(0, 10)}`,
      timestamp: Date.now(),
      category: input.category,
      budgetClass,
      slot: input.slot,
      provider: input.provider,
      model: input.model,
      ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
      durationMs: Math.max(0, Math.round(input.durationMs)),
      status: input.status,
      ...breakdown,
      estimatedCostUsd,
    }

    this.totals = accumulateBucket(this.totals, record)
    this.byBudgetClass = {
      ...this.byBudgetClass,
      [budgetClass]: accumulateBucket(this.byBudgetClass[budgetClass], record),
    }
    this.byCategory[input.category] = accumulateBucket(
      this.byCategory[input.category] ?? emptyBucket(),
      record,
    )
    this.byModel[modelKey] = accumulateBucket(this.byModel[modelKey] ?? emptyBucket(), record)

    const todayStr = formatLocalCalendarDate(record.timestamp)
    const callTokens = computeRecordTotalTokens(record)
    const sameDay = this.dailyUsage.date === todayStr
    const prevBg = sameDay ? this.dailyUsage.totalTokens : 0
    const prevFg = sameDay ? (this.dailyUsage.foregroundTokens ?? 0) : 0
    this.dailyUsage = {
      date: todayStr,
      totalTokens: budgetClass === 'background' ? prevBg + callTokens : prevBg,
      foregroundTokens: budgetClass === 'foreground' ? prevFg + callTokens : prevFg,
    }

    this.recentRecords.unshift(record)
    if (this.recentRecords.length > this.maxRecent) {
      this.recentRecords.length = this.maxRecent
    }

    this.updatedAt = record.timestamp
    this.revision += 1
    this.saveToDiskBestEffort()
    this.options.onChange?.()
    return record
  }

  getTodayBackgroundTokens(nowMs = Date.now()): number {
    const todayStr = formatLocalCalendarDate(nowMs)
    const counterVal = this.dailyUsage.date === todayStr ? this.dailyUsage.totalTokens : 0
    let fromRecent = 0
    for (const rec of this.recentRecords) {
      if (
        formatLocalCalendarDate(rec.timestamp) === todayStr &&
        resolveRecordBudgetClass(rec) === 'background'
      ) {
        fromRecent += computeRecordTotalTokens(rec)
      }
    }
    return Math.max(counterVal, fromRecent)
  }

  getTodayForegroundTokens(nowMs = Date.now()): number {
    const todayStr = formatLocalCalendarDate(nowMs)
    const counterVal = this.dailyUsage.date === todayStr ? (this.dailyUsage.foregroundTokens ?? 0) : 0
    let fromRecent = 0
    for (const rec of this.recentRecords) {
      if (
        formatLocalCalendarDate(rec.timestamp) === todayStr &&
        resolveRecordBudgetClass(rec) === 'foreground'
      ) {
        fromRecent += computeRecordTotalTokens(rec)
      }
    }
    return Math.max(counterVal, fromRecent)
  }

  getTodayTotalTokens(nowMs = Date.now()): number {
    return this.getTodayBackgroundTokens(nowMs) + this.getTodayForegroundTokens(nowMs)
  }

  isDailyBackgroundBudgetExceeded(budgetOverride?: number, nowMs = Date.now()): boolean {
    const rawBudget = budgetOverride ?? this.options.getDailyTokenBudget?.() ?? 0
    if (!Number.isFinite(rawBudget) || rawBudget <= 0) return false
    return this.getTodayBackgroundTokens(nowMs) >= rawBudget
  }

  isDailyForegroundBudgetExceeded(budgetOverride?: number, nowMs = Date.now()): boolean {
    const rawBudget = budgetOverride ?? this.options.getDailyForegroundTokenBudget?.() ?? 0
    if (!Number.isFinite(rawBudget) || rawBudget <= 0) return false
    return this.getTodayForegroundTokens(nowMs) >= rawBudget
  }

  /** Checks the unattended daily background token circuit-breaker budget (excludes foreground auxiliary calls). */
  isDailyBudgetExceeded(budgetOverride?: number, nowMs = Date.now()): boolean {
    return this.isDailyBackgroundBudgetExceeded(budgetOverride, nowMs)
  }

  reset(): void {
    this.totals = emptyBucket()
    this.byBudgetClass = {
      background: emptyBucket(),
      foreground: emptyBucket(),
    }
    this.byCategory = {}
    this.byModel = {}
    this.recentRecords = []
    this.dailyUsage = {
      date: formatLocalCalendarDate(Date.now()),
      totalTokens: 0,
      foregroundTokens: 0,
    }
    this.updatedAt = Date.now()
    this.revision += 1
    this.saveToDiskBestEffort()
    this.options.onChange?.()
  }

  getSnapshot(): UsageLedgerSnapshot {
    const nowMs = Date.now()
    const todayDate = formatLocalCalendarDate(nowMs)
    const todayBackgroundTokens = this.getTodayBackgroundTokens(nowMs)
    const todayForegroundTokens = this.getTodayForegroundTokens(nowMs)
    const todayTokens = todayBackgroundTokens + todayForegroundTokens
    const dailyTokenBudget = this.options.getDailyTokenBudget?.()
    const dailyForegroundTokenBudget = this.options.getDailyForegroundTokenBudget?.()
    return {
      revision: this.revision,
      totals: { ...this.totals },
      byBudgetClass: {
        background: { ...this.byBudgetClass.background },
        foreground: { ...this.byBudgetClass.foreground },
      },
      byCategory: { ...this.byCategory },
      byModel: { ...this.byModel },
      recordCount: this.recentRecords.length,
      todayDate,
      todayTokens,
      todayBackgroundTokens,
      todayForegroundTokens,
      ...(dailyTokenBudget !== undefined ? { dailyTokenBudget } : {}),
      ...(dailyForegroundTokenBudget !== undefined ? { dailyForegroundTokenBudget } : {}),
      updatedAt: this.updatedAt,
    }
  }

  getRecordsPage(offset = 0, limit = 50): UsageRecordsPage {
    const safeOffset = Math.max(0, Math.floor(offset))
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    return {
      offset: safeOffset,
      limit: safeLimit,
      total: this.recentRecords.length,
      records: this.recentRecords.slice(safeOffset, safeOffset + safeLimit),
    }
  }

  private loadFromDisk(): void {
    const filePath = this.options.storageFilePath
    if (!filePath || !existsSync(filePath)) return
    try {
      const parsed = JSON.parse(readUtf8SyncWithRetry(filePath)) as PersistedUsageLedgerFile
      if (parsed.totals && typeof parsed.totals === 'object') {
        this.totals = { ...emptyBucket(), ...parsed.totals }
      }
      if (parsed.byCategory && typeof parsed.byCategory === 'object') {
        this.byCategory = { ...parsed.byCategory }
      }
      if (parsed.byBudgetClass && typeof parsed.byBudgetClass === 'object') {
        this.byBudgetClass = {
          background: { ...emptyBucket(), ...(parsed.byBudgetClass.background ?? {}) },
          foreground: { ...emptyBucket(), ...(parsed.byBudgetClass.foreground ?? {}) },
        }
      } else {
        // Backfill budgetClass breakdown from legacy `byCategory` buckets
        let bg = emptyBucket()
        let fg = emptyBucket()
        for (const [cat, bucket] of Object.entries(this.byCategory)) {
          const merged = { ...emptyBucket(), ...bucket }
          if (inferUsageBudgetClass(cat) === 'foreground') {
            fg = mergeBuckets(fg, merged)
          } else {
            bg = mergeBuckets(bg, merged)
          }
        }
        this.byBudgetClass = { background: bg, foreground: fg }
      }
      if (parsed.byModel && typeof parsed.byModel === 'object') {
        this.byModel = { ...parsed.byModel }
      }
      if (Array.isArray(parsed.recentRecords)) {
        this.recentRecords = parsed.recentRecords.slice(0, this.maxRecent)
      }
      if (
        parsed.dailyUsage &&
        typeof parsed.dailyUsage === 'object' &&
        typeof parsed.dailyUsage.date === 'string' &&
        typeof parsed.dailyUsage.totalTokens === 'number'
      ) {
        const hasExplicitFg = typeof parsed.dailyUsage.foregroundTokens === 'number'
        if (hasExplicitFg) {
          this.dailyUsage = {
            date: parsed.dailyUsage.date,
            totalTokens: Math.max(0, Math.floor(parsed.dailyUsage.totalTokens)),
            foregroundTokens: Math.max(0, Math.floor(parsed.dailyUsage.foregroundTokens!)),
          }
        } else {
          // Legacy ledger combined background + foreground in `totalTokens`; separate any same-day recent foreground records cleanly
          let recentFg = 0
          for (const rec of this.recentRecords) {
            if (
              formatLocalCalendarDate(rec.timestamp) === parsed.dailyUsage.date &&
              resolveRecordBudgetClass(rec) === 'foreground'
            ) {
              recentFg += computeRecordTotalTokens(rec)
            }
          }
          const rawTotal = Math.max(0, Math.floor(parsed.dailyUsage.totalTokens))
          this.dailyUsage = {
            date: parsed.dailyUsage.date,
            totalTokens: Math.max(0, rawTotal - recentFg),
            foregroundTokens: recentFg,
          }
        }
      }
      if (typeof parsed.updatedAt === 'number') {
        this.updatedAt = parsed.updatedAt
      }
    } catch {
      // Corrupted ledger falls back cleanly to empty state
    }
  }

  private saveToDiskBestEffort(): void {
    const filePath = this.options.storageFilePath
    if (!filePath) return
    const persisted: PersistedUsageLedgerFile = {
      totals: this.totals,
      byBudgetClass: this.byBudgetClass,
      byCategory: this.byCategory,
      byModel: this.byModel,
      recentRecords: this.recentRecords,
      dailyUsage: this.dailyUsage,
      updatedAt: this.updatedAt,
    }
    try {
      writeJsonAtomicSync(filePath, persisted)
    } catch {
      // Best-effort persistence
    }
  }
}
