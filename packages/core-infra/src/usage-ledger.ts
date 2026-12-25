import { randomUUID } from 'node:crypto'
import { copyFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { readUtf8SyncWithRetry, writeJsonAtomicSync } from './fs-atomic.js'
import type {
  AuxiliaryModelSlotId,
  DisjointTokenBreakdown,
  UsageBillingKind,
  UsageBucket,
  UsageBudgetClass,
  UsageDailyActivity,
  UsageDailyModelBucket,
  UsageLedgerSnapshot,
  UsageLedgerStorageHealth,
  UsagePricingSource,
  UsageRecord,
  UsageRecordsPage,
} from './types.js'

export interface ModelPricingTier {
  readonly inputTokensAbove: number
  readonly inputUsd: number
  readonly cacheReadUsd: number
  readonly cacheWriteUsd: number
  readonly outputUsd: number
}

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
  readonly tiers?: readonly ModelPricingTier[]
  /** When true, an authoritative catalog provider matched this model at explicit zero cost; stop fallback pricing. */
  readonly skipFallback?: true
}

export type ModelPricingResolver = (
  provider: string,
  model: string,
) => ModelPricingRatePerMillion | null

export function isAccountQuotaProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === 'deepseek-account'
}

export const PRICING_TABLE_VERIFIED_AT = '2026-12' as const

const V = PRICING_TABLE_VERIFIED_AT

const DEFAULT_PRICING_TABLE: readonly ModelPricingRatePerMillion[] = [
  // DeepSeek family
  { matchPrefix: 'deepseek-flash', inputUsd: 0.3, cacheReadUsd: 0.006, cacheWriteUsd: 0, outputUsd: 1.2, verifiedAt: V },
  { matchPrefix: 'deepseek-v4-pro', inputUsd: 1.32, cacheReadUsd: 0.044, cacheWriteUsd: 0, outputUsd: 3.96, verifiedAt: V },
  { matchPrefix: 'deepseek-chat', inputUsd: 0.27, cacheReadUsd: 0.07, cacheWriteUsd: 0.27, outputUsd: 1.1, verifiedAt: V },
  { matchPrefix: 'deepseek-reasoner', inputUsd: 0.55, cacheReadUsd: 0.14, cacheWriteUsd: 0.55, outputUsd: 2.19, verifiedAt: V },
  // Google Gemini family
  { matchPrefix: 'gemini-4-argon', inputUsd: 4, cacheReadUsd: 0.2, cacheWriteUsd: 0, outputUsd: 20, verifiedAt: V },
  { matchPrefix: 'gemini-4-carbon', inputUsd: 4, cacheReadUsd: 0.2, cacheWriteUsd: 0, outputUsd: 20, verifiedAt: V },
  { matchPrefix: 'gemini-4-neon', inputUsd: 3, cacheReadUsd: 0.15, cacheWriteUsd: 0, outputUsd: 15, verifiedAt: V },
  { matchPrefix: 'gemini-4-hydrogen', inputUsd: 1.5, cacheReadUsd: 0.075, cacheWriteUsd: 0, outputUsd: 7.5, verifiedAt: V },
  { matchPrefix: 'gemini-3.8-flash', inputUsd: 0.75, cacheReadUsd: 0.075, cacheWriteUsd: 0, outputUsd: 3.75, verifiedAt: V },
  { matchPrefix: 'gemini-3.7-flash', inputUsd: 0.75, cacheReadUsd: 0.075, cacheWriteUsd: 0, outputUsd: 3.75, verifiedAt: V },
  { matchPrefix: 'gemini-3.6-flash', inputUsd: 0.75, cacheReadUsd: 0.075, cacheWriteUsd: 0, outputUsd: 3.75, verifiedAt: V },
  { matchPrefix: 'gemini-3.5-flash-lite', inputUsd: 0.3, cacheReadUsd: 0.03, cacheWriteUsd: 0, outputUsd: 2.5, verifiedAt: V },
  { matchPrefix: 'gemini-3.5-flash', inputUsd: 1.5, cacheReadUsd: 0.15, cacheWriteUsd: 0, outputUsd: 9, verifiedAt: V },
  {
    matchPrefix: 'gemini-3.1-pro',
    inputUsd: 2,
    cacheReadUsd: 0.2,
    cacheWriteUsd: 0,
    outputUsd: 12,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 200_000, inputUsd: 4, cacheReadUsd: 0.4, cacheWriteUsd: 0, outputUsd: 18 }],
  },
  { matchPrefix: 'gemini-3.1-flash-lite', inputUsd: 0.25, cacheReadUsd: 0.025, cacheWriteUsd: 0, outputUsd: 1.5, verifiedAt: V },
  { matchPrefix: 'gemini-3-flash', inputUsd: 0.5, cacheReadUsd: 0.05, cacheWriteUsd: 0, outputUsd: 3, verifiedAt: V },
  { matchPrefix: 'gemini-3-pro', inputUsd: 1.25, cacheReadUsd: 0.3125, cacheWriteUsd: 1.25, outputUsd: 10, verifiedAt: V },
  { matchPrefix: 'gemini-2.5-pro', inputUsd: 0.75, cacheReadUsd: 0.075, cacheWriteUsd: 0, outputUsd: 3.75, verifiedAt: V },
  { matchPrefix: 'gemini-2.5-flash-lite', inputUsd: 0.1, cacheReadUsd: 0.01, cacheWriteUsd: 0, outputUsd: 0.4, verifiedAt: V },
  { matchPrefix: 'gemini-2.5-flash', inputUsd: 0.3, cacheReadUsd: 0.03, cacheWriteUsd: 0, outputUsd: 2.5, verifiedAt: V },
  // Anthropic Claude family
  { matchPrefix: 'claude-opus-5-5', inputUsd: 4, cacheReadUsd: 0.2, cacheWriteUsd: 5, outputUsd: 20, verifiedAt: V },
  { matchPrefix: 'claude-opus-5', inputUsd: 5, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25, verifiedAt: V },
  { matchPrefix: 'claude-opus-4-8', inputUsd: 5, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25, verifiedAt: V },
  { matchPrefix: 'claude-opus-4-7', inputUsd: 5, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25, verifiedAt: V },
  { matchPrefix: 'claude-opus-4-6', inputUsd: 5, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25, verifiedAt: V },
  { matchPrefix: 'claude-opus-4-5', inputUsd: 5, cacheReadUsd: 0.5, cacheWriteUsd: 6.25, outputUsd: 25, verifiedAt: V },
  { matchPrefix: 'claude-opus-4-1', inputUsd: 15, cacheReadUsd: 1.5, cacheWriteUsd: 18.75, outputUsd: 75, verifiedAt: V },
  { matchPrefix: 'claude-opus-4', inputUsd: 15, cacheReadUsd: 1.5, cacheWriteUsd: 18.75, outputUsd: 75, verifiedAt: V },
  { matchPrefix: 'claude-sonnet-5-5', inputUsd: 2, cacheReadUsd: 0.1, cacheWriteUsd: 2.5, outputUsd: 10, verifiedAt: V },
  { matchPrefix: 'claude-sonnet-5', inputUsd: 2, cacheReadUsd: 0.2, cacheWriteUsd: 2.5, outputUsd: 10, verifiedAt: V },
  { matchPrefix: 'claude-sonnet-4-6', inputUsd: 3, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15, verifiedAt: V },
  { matchPrefix: 'claude-sonnet-4-5', inputUsd: 3, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15, verifiedAt: V },
  { matchPrefix: 'claude-sonnet-4', inputUsd: 3, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15, verifiedAt: V },
  { matchPrefix: 'claude-3-7-sonnet', inputUsd: 3, cacheReadUsd: 0.3, cacheWriteUsd: 3.75, outputUsd: 15, verifiedAt: V },
  {
    matchPrefix: 'claude-haiku-5-5',
    inputUsd: 0.1,
    cacheReadUsd: 0.01,
    cacheWriteUsd: 0.125,
    outputUsd: 0.5,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 100_000, inputUsd: 0.5, cacheReadUsd: 0.05, cacheWriteUsd: 0.625, outputUsd: 2.5 }],
  },
  { matchPrefix: 'claude-haiku-4-5', inputUsd: 1, cacheReadUsd: 0.1, cacheWriteUsd: 1.25, outputUsd: 5, verifiedAt: V },
  { matchPrefix: 'claude-haiku-4', inputUsd: 1, cacheReadUsd: 0.1, cacheWriteUsd: 1.25, outputUsd: 5, verifiedAt: V },
  { matchPrefix: 'claude-3-5-haiku', inputUsd: 0.8, cacheReadUsd: 0.08, cacheWriteUsd: 1, outputUsd: 4, verifiedAt: V },
  // OpenAI GPT family
  {
    matchPrefix: 'gpt-6.3-astra',
    inputUsd: 8,
    cacheReadUsd: 0.4,
    cacheWriteUsd: 10,
    outputUsd: 40,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 16, cacheReadUsd: 0.8, cacheWriteUsd: 20, outputUsd: 60 }],
  },
  {
    matchPrefix: 'gpt-6.2-astra',
    inputUsd: 8,
    cacheReadUsd: 0.4,
    cacheWriteUsd: 10,
    outputUsd: 40,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 16, cacheReadUsd: 0.8, cacheWriteUsd: 20, outputUsd: 60 }],
  },
  {
    matchPrefix: 'gpt-6.2-sol',
    inputUsd: 2,
    cacheReadUsd: 0.1,
    cacheWriteUsd: 2.5,
    outputUsd: 10,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 4, cacheReadUsd: 0.2, cacheWriteUsd: 5, outputUsd: 15 }],
  },
  {
    matchPrefix: 'gpt-6.1-sol',
    inputUsd: 2,
    cacheReadUsd: 0.1,
    cacheWriteUsd: 2.5,
    outputUsd: 10,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 4, cacheReadUsd: 0.2, cacheWriteUsd: 5, outputUsd: 15 }],
  },
  {
    matchPrefix: 'gpt-6-sol',
    inputUsd: 2,
    cacheReadUsd: 0.1,
    cacheWriteUsd: 2.5,
    outputUsd: 10,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 4, cacheReadUsd: 0.2, cacheWriteUsd: 5, outputUsd: 15 }],
  },
  {
    matchPrefix: 'gpt-6.1-terra',
    inputUsd: 1,
    cacheReadUsd: 0.05,
    cacheWriteUsd: 1.25,
    outputUsd: 5,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 2, cacheReadUsd: 0.1, cacheWriteUsd: 2.5, outputUsd: 7.5 }],
  },
  {
    matchPrefix: 'gpt-6-astra',
    inputUsd: 10,
    cacheReadUsd: 1,
    cacheWriteUsd: 12.5,
    outputUsd: 50,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 20, cacheReadUsd: 2, cacheWriteUsd: 25, outputUsd: 75 }],
  },
  {
    matchPrefix: 'gpt-6-cyber',
    inputUsd: 20,
    cacheReadUsd: 2,
    cacheWriteUsd: 25,
    outputUsd: 100,
    verifiedAt: V,
    tiers: [{ inputTokensAbove: 272_000, inputUsd: 40, cacheReadUsd: 4, cacheWriteUsd: 50, outputUsd: 150 }],
  },
  { matchPrefix: 'gpt-6-luna', inputUsd: 0.1, cacheReadUsd: 0.01, cacheWriteUsd: 0.125, outputUsd: 0.5, verifiedAt: V },
  { matchPrefix: 'gpt-5.6-cyber', inputUsd: 12.5, cacheReadUsd: 1.25, cacheWriteUsd: 15.625, outputUsd: 75, verifiedAt: V },
  { matchPrefix: 'gpt-5.6-sol', inputUsd: 4, cacheReadUsd: 0.4, cacheWriteUsd: 5, outputUsd: 20, verifiedAt: V },
  { matchPrefix: 'gpt-5.6-terra', inputUsd: 2, cacheReadUsd: 0.2, cacheWriteUsd: 2.5, outputUsd: 12, verifiedAt: V },
  { matchPrefix: 'gpt-5.6-luna', inputUsd: 0.2, cacheReadUsd: 0.02, cacheWriteUsd: 0.25, outputUsd: 1.2, verifiedAt: V },
  { matchPrefix: 'gpt-5.5-pro', inputUsd: 30, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 180, verifiedAt: V },
  { matchPrefix: 'gpt-5.4-pro', inputUsd: 30, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 180, verifiedAt: V },
  { matchPrefix: 'gpt-5.5', inputUsd: 5, cacheReadUsd: 0.5, cacheWriteUsd: 0, outputUsd: 30, verifiedAt: V },
  { matchPrefix: 'gpt-5.4-nano', inputUsd: 0.2, cacheReadUsd: 0.02, cacheWriteUsd: 0, outputUsd: 1.25, verifiedAt: V },
  { matchPrefix: 'gpt-5.4-mini', inputUsd: 0.75, cacheReadUsd: 0.075, cacheWriteUsd: 0, outputUsd: 4.5, verifiedAt: V },
  { matchPrefix: 'gpt-5.4', inputUsd: 2.5, cacheReadUsd: 0.25, cacheWriteUsd: 0, outputUsd: 15, verifiedAt: V },
  { matchPrefix: 'gpt-5.3-codex', inputUsd: 1.75, cacheReadUsd: 0.175, cacheWriteUsd: 0, outputUsd: 14, verifiedAt: V },
  { matchPrefix: 'gpt-5.2-pro', inputUsd: 21, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 168, verifiedAt: V },
  { matchPrefix: 'gpt-5.2', inputUsd: 1.75, cacheReadUsd: 0.175, cacheWriteUsd: 0, outputUsd: 14, verifiedAt: V },
  { matchPrefix: 'gpt-5.1', inputUsd: 1.25, cacheReadUsd: 0.125, cacheWriteUsd: 0, outputUsd: 10, verifiedAt: V },
  { matchPrefix: 'gpt-5', inputUsd: 1.25, cacheReadUsd: 0.125, cacheWriteUsd: 0, outputUsd: 10, verifiedAt: V },
  { matchPrefix: 'gpt-5-pro', inputUsd: 15, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 120, verifiedAt: V },
  { matchPrefix: 'gpt-5-mini', inputUsd: 0.25, cacheReadUsd: 0.025, cacheWriteUsd: 0, outputUsd: 2, verifiedAt: V },
  { matchPrefix: 'gpt-5-nano', inputUsd: 0.05, cacheReadUsd: 0.005, cacheWriteUsd: 0, outputUsd: 0.4, verifiedAt: V },
  { matchPrefix: 'gpt-4.1-nano', inputUsd: 0.1, cacheReadUsd: 0.025, cacheWriteUsd: 0.1, outputUsd: 0.4, verifiedAt: V },
  { matchPrefix: 'gpt-4.1-mini', inputUsd: 0.4, cacheReadUsd: 0.1, cacheWriteUsd: 0.4, outputUsd: 1.6, verifiedAt: V },
  { matchPrefix: 'gpt-4.1', inputUsd: 2.0, cacheReadUsd: 0.5, cacheWriteUsd: 2.0, outputUsd: 8.0, verifiedAt: V },
  { matchPrefix: 'gpt-4o-mini', inputUsd: 0.15, cacheReadUsd: 0.075, cacheWriteUsd: 0.15, outputUsd: 0.6, verifiedAt: V },
  { matchPrefix: 'gpt-4o', inputUsd: 2.5, cacheReadUsd: 1.25, cacheWriteUsd: 2.5, outputUsd: 10.0, verifiedAt: V },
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
    accountQuotaCallCount: 0,
  }
}

function isRecordUnpriced(rec: Pick<UsageRecord, 'billingKind' | 'tokenCostPriced' | 'estimatedCostUsd'>): boolean {
  if (rec.billingKind === 'account_quota') return false
  if (rec.tokenCostPriced === false) return true
  if (rec.tokenCostPriced === undefined && rec.estimatedCostUsd === null) return true
  return false
}

function accumulateBucket(prev: UsageBucket, rec: UsageRecord): UsageBucket {
  const estimatedCostUsd = Number(
    (prev.estimatedCostUsd + (rec.estimatedCostUsd ?? 0)).toFixed(8),
  )
  const isAccountQuota = rec.billingKind === 'account_quota'
  const isUnpriced = isRecordUnpriced(rec)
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
    unpricedCallCount: prev.unpricedCallCount + (isUnpriced ? 1 : 0),
    accountQuotaCallCount: (prev.accountQuotaCallCount ?? 0) + (isAccountQuota ? 1 : 0),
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
    accountQuotaCallCount: (a.accountQuotaCallCount ?? 0) + (b.accountQuotaCallCount ?? 0),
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

function selectEffectiveRate(
  rate: ModelPricingRatePerMillion,
  tokens: DisjointTokenBreakdown,
): {
  readonly inputUsd: number
  readonly cacheReadUsd: number
  readonly cacheWriteUsd: number
  readonly outputUsd: number
} {
  if (!rate.tiers || rate.tiers.length === 0) {
    return rate
  }
  let chosen: ModelPricingTier | null = null
  for (const tier of rate.tiers) {
    if (tokens.totalInputTokens > tier.inputTokensAbove) {
      if (chosen === null || tier.inputTokensAbove >= chosen.inputTokensAbove) {
        chosen = tier
      }
    }
  }
  return chosen ?? rate
}

interface ResolvedPricingRateWithSource {
  readonly rate: ModelPricingRatePerMillion
  readonly source: UsagePricingSource
  readonly skipFallback?: true
}

function resolveModelPricingRateWithSource(
  provider: string | undefined,
  model: string,
  customRates: readonly ModelPricingRatePerMillion[] = [],
  resolvers: readonly ModelPricingResolver[] = [],
): ResolvedPricingRateWithSource | null {
  if (provider !== undefined && isAccountQuotaProvider(provider)) {
    return null
  }
  const normalizedModel = model.trim().toLowerCase().replace(/^models\//, '')
  if (!normalizedModel) return null
  const basename = normalizedModel.includes('/') ? normalizedModel.split('/').pop()! : normalizedModel
  const providerNorm = (provider ?? '').trim()

  // 1. Custom exact match
  for (const rate of customRates) {
    const key = rate.matchPrefix.trim().toLowerCase()
    if (normalizedModel === key || basename === key) {
      return { rate, source: 'custom' }
    }
  }

  // 2. Registered dynamic resolvers (safe error isolation)
  for (const resolver of resolvers) {
    try {
      const resolved = resolver(providerNorm, model)
      if (resolved) {
        if (resolved.skipFallback) {
          return { rate: resolved, source: 'catalog', skipFallback: true }
        }
        return { rate: resolved, source: 'catalog' }
      }
    } catch {
      // Ignore resolver errors
    }
  }

  // 3. Default exact match
  for (const rate of DEFAULT_PRICING_TABLE) {
    const key = rate.matchPrefix.trim().toLowerCase()
    if (normalizedModel === key || basename === key) {
      return { rate, source: 'fallback' }
    }
  }

  // 4. Longest boundary-aware prefix fallback (custom overrides win on equal length)
  const customSet = new Set(customRates)
  const sortedPrefixes = [...customRates, ...DEFAULT_PRICING_TABLE].sort(
    (a, b) => b.matchPrefix.length - a.matchPrefix.length,
  )
  for (const rate of sortedPrefixes) {
    const key = rate.matchPrefix.trim().toLowerCase()
    if (matchesPrefixBoundary(normalizedModel, key) || matchesPrefixBoundary(basename, key)) {
      return { rate, source: customSet.has(rate) ? 'custom' : 'fallback' }
    }
  }

  return null
}

export function resolveModelPricingRate(
  provider: string | undefined,
  model: string,
  customRates: readonly ModelPricingRatePerMillion[] = [],
  resolvers: readonly ModelPricingResolver[] = [],
): ModelPricingRatePerMillion | null {
  const resolved = resolveModelPricingRateWithSource(provider, model, customRates, resolvers)
  if (!resolved || resolved.skipFallback) return null
  return resolved.rate
}

export function matchModelPricingRate(
  model: string,
  customRates: readonly ModelPricingRatePerMillion[] = [],
  provider?: string,
  resolvers: readonly ModelPricingResolver[] = [],
): ModelPricingRatePerMillion | null {
  return resolveModelPricingRate(provider, model, customRates, resolvers)
}

function computeCostFromRate(
  matched: ModelPricingRatePerMillion,
  tokens: DisjointTokenBreakdown,
): number {
  const effective = selectEffectiveRate(matched, tokens)
  const usd =
    (tokens.uncachedInputTokens * effective.inputUsd +
      tokens.cacheReadTokens * effective.cacheReadUsd +
      tokens.cacheWriteTokens * effective.cacheWriteUsd +
      tokens.outputTokens * effective.outputUsd) /
    1_000_000
  return Number(usd.toFixed(8))
}

export function estimateModelCallCostUsd(
  model: string,
  tokens: DisjointTokenBreakdown,
  customRates: readonly ModelPricingRatePerMillion[] = [],
  provider?: string,
  resolvers: readonly ModelPricingResolver[] = [],
): number | null {
  const matched = resolveModelPricingRate(provider, model, customRates, resolvers)
  if (!matched) return null
  return computeCostFromRate(matched, tokens)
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
  readonly onStorageError?: (
    health: Exclude<UsageLedgerStorageHealth, 'ok'>,
    err: unknown,
    corruptBackupPath?: string,
  ) => void
  /** Optional low-level file read hook for deterministic fault-injection testing. */
  readonly readFileImpl?: (filePath: string, encoding: BufferEncoding) => string
  /** Optional low-level atomic JSON write hook for deterministic fault-injection testing. */
  readonly writeJsonImpl?: (filePath: string, payload: unknown) => void
}

interface PersistedDailyUsageCounter {
  readonly date: string
  /** Daily background token total (enforced against `dailyBackgroundTokenBudget`). */
  readonly totalTokens: number
  /** Daily foreground auxiliary token total (tracked separately from Dreaming budget). */
  readonly foregroundTokens?: number
}

interface PersistedPendingSidecarFile {
  readonly version: 1
  readonly batchId: string
  readonly writerId: string
  readonly createdAt: number
  readonly records: readonly UsageRecord[]
}

interface PersistedUsageLedgerFile {
  readonly writerId?: string
  readonly writeSeq?: number
  readonly mergedPendingBatchIds?: readonly string[]
  readonly totals?: UsageBucket
  readonly byBudgetClass?: {
    readonly background?: UsageBucket
    readonly foreground?: UsageBucket
  }
  readonly byCategory?: Record<string, UsageBucket>
  readonly byModel?: Record<string, UsageBucket>
  readonly byDate?: Record<string, UsageDailyActivity>
  readonly recentRecords?: UsageRecord[]
  readonly dailyUsage?: PersistedDailyUsageCounter
  readonly updatedAt?: number
}

interface ParsedLedgerState {
  totals: UsageBucket
  byBudgetClass: { background: UsageBucket; foreground: UsageBucket }
  byCategory: Record<string, UsageBucket>
  byModel: Record<string, UsageBucket>
  byDate: Record<string, UsageDailyActivity>
  recentRecords: UsageRecord[]
  dailyUsage: PersistedDailyUsageCounter
  mergedPendingBatchIds: string[]
  updatedAt: number
  writerId?: string
  writeSeq: number
}

type DiskLedgerReadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly state: ParsedLedgerState }
  | { readonly kind: 'unreadable'; readonly error: unknown }
  | { readonly kind: 'corrupt'; readonly error: unknown }

function normalizeLedgerPathKey(filePath?: string): string | undefined {
  if (!filePath) return undefined
  const resolved = resolvePath(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

const liveLedgersByPath = new Map<string, Set<BackgroundUsageLedger>>()
const liveShutdownFlushers = new Map<BackgroundUsageLedger, () => void>()
let processExitFlushRegistered = false

function ensureProcessExitFlushHook(): void {
  if (processExitFlushRegistered) return
  processExitFlushRegistered = true
  process.on('exit', () => {
    for (const flush of [...liveShutdownFlushers.values()]) {
      try {
        flush()
      } catch {
        // Best-effort durable sidecar flush on process exit
      }
    }
  })
}

const MAX_DAILY_ACTIVITY_DAYS = 370
const MAX_MERGED_PENDING_BATCH_IDS = 128
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNonNegNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validateUsageBucket(raw: unknown, fieldPath: string): UsageBucket {
  if (!isPlainObject(raw)) {
    throw new Error(`Malformed usage bucket at ${fieldPath}: expected object`)
  }
  const numericFields = [
    'callCount',
    'errorCount',
    'abortedCount',
    'uncachedInputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'totalInputTokens',
    'outputTokens',
    'reasoningTokens',
    'estimatedCostUsd',
    'unpricedCallCount',
    'accountQuotaCallCount',
  ] as const
  for (const key of numericFields) {
    if (raw[key] !== undefined && !isFiniteNonNegNumber(raw[key])) {
      throw new Error(`Malformed usage bucket field ${fieldPath}.${key}`)
    }
  }
  return { ...emptyBucket(), ...(raw as Partial<UsageBucket>) }
}

function validateUsageRecord(raw: unknown, label: string): UsageRecord {
  if (!isPlainObject(raw)) {
    throw new Error(`Malformed usage record at ${label}: expected object`)
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new Error(`Malformed ${label}.id`)
  }
  if (!isFiniteNonNegNumber(raw.timestamp)) {
    throw new Error(`Malformed ${label}.timestamp`)
  }
  if (typeof raw.category !== 'string' || raw.category.trim().length === 0) {
    throw new Error(`Malformed ${label}.category`)
  }
  if (
    raw.budgetClass !== undefined &&
    raw.budgetClass !== 'background' &&
    raw.budgetClass !== 'foreground'
  ) {
    throw new Error(`Malformed ${label}.budgetClass`)
  }
  if (
    raw.slot !== 'auxiliary' &&
    raw.slot !== 'organizer' &&
    raw.slot !== 'judge' &&
    raw.slot !== 'custom'
  ) {
    throw new Error(`Malformed ${label}.slot`)
  }
  if (typeof raw.provider !== 'string' || raw.provider.trim().length === 0) {
    throw new Error(`Malformed ${label}.provider`)
  }
  if (typeof raw.model !== 'string' || raw.model.trim().length === 0) {
    throw new Error(`Malformed ${label}.model`)
  }
  if (raw.scopeKey !== undefined && typeof raw.scopeKey !== 'string') {
    throw new Error(`Malformed ${label}.scopeKey`)
  }
  if (!isFiniteNonNegNumber(raw.durationMs)) {
    throw new Error(`Malformed ${label}.durationMs`)
  }
  if (raw.status !== 'ok' && raw.status !== 'aborted' && raw.status !== 'error') {
    throw new Error(`Malformed ${label}.status`)
  }
  const tokenKeys = [
    'uncachedInputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'totalInputTokens',
    'outputTokens',
    'reasoningTokens',
  ] as const
  for (const key of tokenKeys) {
    if (!isFiniteNonNegNumber(raw[key])) {
      throw new Error(`Malformed ${label}.${key}`)
    }
  }
  if (raw.extraCostUsd !== undefined && !isFiniteNonNegNumber(raw.extraCostUsd)) {
    throw new Error(`Malformed ${label}.extraCostUsd`)
  }
  if (
    raw.billingKind !== undefined &&
    raw.billingKind !== 'api' &&
    raw.billingKind !== 'account_quota' &&
    raw.billingKind !== 'unpriced'
  ) {
    throw new Error(`Malformed ${label}.billingKind`)
  }
  if (
    raw.pricingSource !== undefined &&
    raw.pricingSource !== 'custom' &&
    raw.pricingSource !== 'catalog' &&
    raw.pricingSource !== 'fallback'
  ) {
    throw new Error(`Malformed ${label}.pricingSource`)
  }
  if (raw.tokenCostPriced !== undefined && typeof raw.tokenCostPriced !== 'boolean') {
    throw new Error(`Malformed ${label}.tokenCostPriced`)
  }
  if (raw.estimatedCostUsd !== null && !isFiniteNonNegNumber(raw.estimatedCostUsd)) {
    throw new Error(`Malformed ${label}.estimatedCostUsd`)
  }
  return raw as unknown as UsageRecord
}

function validateDailyModelBucketMap(
  raw: unknown,
  fieldPath: string,
): Record<string, UsageDailyModelBucket> {
  if (!isPlainObject(raw)) {
    throw new Error(`Malformed daily model bucket map at ${fieldPath}: expected object`)
  }
  const out: Record<string, UsageDailyModelBucket> = {}
  for (const [k, b] of Object.entries(raw)) {
    if (!isPlainObject(b)) {
      throw new Error(`Malformed daily bucket at ${fieldPath}[${k}]: expected object`)
    }
    const fields = [
      'callCount',
      'totalTokens',
      'estimatedCostUsd',
      'accountQuotaCallCount',
      'unpricedCallCount',
    ] as const
    for (const f of fields) {
      if (b[f] !== undefined && !isFiniteNonNegNumber(b[f])) {
        throw new Error(`Malformed daily bucket field ${fieldPath}[${k}].${f}`)
      }
    }
    out[k] = {
      callCount: Math.max(0, Math.floor((b.callCount as number | undefined) ?? 0)),
      totalTokens: Math.max(0, Math.floor((b.totalTokens as number | undefined) ?? 0)),
      estimatedCostUsd: Number((((b.estimatedCostUsd as number | undefined) ?? 0)).toFixed(8)),
      accountQuotaCallCount: Math.max(
        0,
        Math.floor((b.accountQuotaCallCount as number | undefined) ?? 0),
      ),
      unpricedCallCount: Math.max(0, Math.floor((b.unpricedCallCount as number | undefined) ?? 0)),
    }
  }
  return out
}

function validateDailyActivityEntry(dateKey: string, raw: unknown): UsageDailyActivity {
  if (!CALENDAR_DATE_RE.test(dateKey)) {
    throw new Error(`Malformed byDate key "${dateKey}": expected YYYY-MM-DD`)
  }
  if (!isPlainObject(raw)) {
    throw new Error(`Malformed byDate[${dateKey}]: expected object`)
  }
  if (raw.date !== undefined && (typeof raw.date !== 'string' || raw.date !== dateKey)) {
    throw new Error(`Malformed byDate[${dateKey}].date`)
  }
  const numericFields = [
    'callCount',
    'errorCount',
    'abortedCount',
    'uncachedInputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'totalInputTokens',
    'outputTokens',
    'reasoningTokens',
    'totalTokens',
    'estimatedCostUsd',
    'accountQuotaCallCount',
    'unpricedCallCount',
  ] as const
  for (const f of numericFields) {
    if (raw[f] !== undefined && !isFiniteNonNegNumber(raw[f])) {
      throw new Error(`Malformed byDate[${dateKey}].${f}`)
    }
  }
  const byModel = validateDailyModelBucketMap(raw.byModel, `byDate[${dateKey}].byModel`)
  const byCategory =
    raw.byCategory !== undefined
      ? validateDailyModelBucketMap(raw.byCategory, `byDate[${dateKey}].byCategory`)
      : {}
  return {
    date: dateKey,
    callCount: Math.max(0, Math.floor((raw.callCount as number | undefined) ?? 0)),
    errorCount: Math.max(0, Math.floor((raw.errorCount as number | undefined) ?? 0)),
    abortedCount: Math.max(0, Math.floor((raw.abortedCount as number | undefined) ?? 0)),
    uncachedInputTokens: Math.max(
      0,
      Math.floor((raw.uncachedInputTokens as number | undefined) ?? 0),
    ),
    cacheReadTokens: Math.max(0, Math.floor((raw.cacheReadTokens as number | undefined) ?? 0)),
    cacheWriteTokens: Math.max(0, Math.floor((raw.cacheWriteTokens as number | undefined) ?? 0)),
    totalInputTokens: Math.max(0, Math.floor((raw.totalInputTokens as number | undefined) ?? 0)),
    outputTokens: Math.max(0, Math.floor((raw.outputTokens as number | undefined) ?? 0)),
    reasoningTokens: Math.max(0, Math.floor((raw.reasoningTokens as number | undefined) ?? 0)),
    totalTokens: Math.max(0, Math.floor((raw.totalTokens as number | undefined) ?? 0)),
    estimatedCostUsd: Number(((raw.estimatedCostUsd as number | undefined) ?? 0).toFixed(8)),
    accountQuotaCallCount: Math.max(
      0,
      Math.floor((raw.accountQuotaCallCount as number | undefined) ?? 0),
    ),
    unpricedCallCount: Math.max(0, Math.floor((raw.unpricedCallCount as number | undefined) ?? 0)),
    byModel,
    byCategory,
  }
}

function listPendingSidecarFiles(filePath: string): string[] {
  const dir = dirname(filePath)
  const prefix = `${basename(filePath)}.pending.`
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries
    .filter(
      name =>
        name.startsWith(prefix) &&
        name.endsWith('.json') &&
        !name.includes('.corrupt.') &&
        !name.endsWith('.tmp'),
    )
    .sort()
    .map(name => join(dir, name))
}

function emptyDailyModelBucket(): UsageDailyModelBucket {
  return {
    callCount: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    accountQuotaCallCount: 0,
    unpricedCallCount: 0,
  }
}

function normalizeDailyModelBucketMap(
  raw?: Readonly<Record<string, UsageDailyModelBucket>>,
): Record<string, UsageDailyModelBucket> {
  const out: Record<string, UsageDailyModelBucket> = {}
  if (raw && typeof raw === 'object') {
    for (const [k, b] of Object.entries(raw)) {
      out[k] = {
        callCount: Math.max(0, Math.floor(b?.callCount ?? 0)),
        totalTokens: Math.max(0, Math.floor(b?.totalTokens ?? 0)),
        estimatedCostUsd: Number((b?.estimatedCostUsd ?? 0).toFixed(8)),
        accountQuotaCallCount: Math.max(0, Math.floor(b?.accountQuotaCallCount ?? 0)),
        unpricedCallCount: Math.max(0, Math.floor(b?.unpricedCallCount ?? 0)),
      }
    }
  }
  return out
}

function normalizeDailyActivity(
  date: string,
  raw?: Partial<UsageDailyActivity>,
): UsageDailyActivity {
  return {
    date,
    callCount: Math.max(0, Math.floor(raw?.callCount ?? 0)),
    errorCount: Math.max(0, Math.floor(raw?.errorCount ?? 0)),
    abortedCount: Math.max(0, Math.floor(raw?.abortedCount ?? 0)),
    uncachedInputTokens: Math.max(0, Math.floor(raw?.uncachedInputTokens ?? 0)),
    cacheReadTokens: Math.max(0, Math.floor(raw?.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, Math.floor(raw?.cacheWriteTokens ?? 0)),
    totalInputTokens: Math.max(0, Math.floor(raw?.totalInputTokens ?? 0)),
    outputTokens: Math.max(0, Math.floor(raw?.outputTokens ?? 0)),
    reasoningTokens: Math.max(0, Math.floor(raw?.reasoningTokens ?? 0)),
    totalTokens: Math.max(0, Math.floor(raw?.totalTokens ?? 0)),
    estimatedCostUsd: Number((raw?.estimatedCostUsd ?? 0).toFixed(8)),
    accountQuotaCallCount: Math.max(0, Math.floor(raw?.accountQuotaCallCount ?? 0)),
    unpricedCallCount: Math.max(0, Math.floor(raw?.unpricedCallCount ?? 0)),
    byModel: normalizeDailyModelBucketMap(raw?.byModel),
    byCategory: normalizeDailyModelBucketMap(raw?.byCategory),
  }
}

function addRecordToDailyActivity(
  byDate: Record<string, UsageDailyActivity>,
  rec: UsageRecord,
): void {
  const dateStr = formatLocalCalendarDate(rec.timestamp)
  const prev = byDate[dateStr] ?? normalizeDailyActivity(dateStr)
  const modelKey = `${rec.provider}/${rec.model}`
  const prevModel = prev.byModel[modelKey] ?? emptyDailyModelBucket()
  const prevCategory = (prev.byCategory ?? {})[rec.category] ?? emptyDailyModelBucket()
  const callTokens = computeRecordTotalTokens(rec)
  const isAccountQuota = rec.billingKind === 'account_quota'
  const isUnpriced = isRecordUnpriced(rec)
  const cost = rec.estimatedCostUsd ?? 0

  const nextModel: UsageDailyModelBucket = {
    callCount: prevModel.callCount + 1,
    totalTokens: prevModel.totalTokens + callTokens,
    estimatedCostUsd: Number((prevModel.estimatedCostUsd + cost).toFixed(8)),
    accountQuotaCallCount: prevModel.accountQuotaCallCount + (isAccountQuota ? 1 : 0),
    unpricedCallCount: prevModel.unpricedCallCount + (isUnpriced ? 1 : 0),
  }
  const nextCategory: UsageDailyModelBucket = {
    callCount: prevCategory.callCount + 1,
    totalTokens: prevCategory.totalTokens + callTokens,
    estimatedCostUsd: Number((prevCategory.estimatedCostUsd + cost).toFixed(8)),
    accountQuotaCallCount: prevCategory.accountQuotaCallCount + (isAccountQuota ? 1 : 0),
    unpricedCallCount: prevCategory.unpricedCallCount + (isUnpriced ? 1 : 0),
  }
  byDate[dateStr] = {
    date: dateStr,
    callCount: prev.callCount + 1,
    errorCount: prev.errorCount + (rec.status === 'error' ? 1 : 0),
    abortedCount: prev.abortedCount + (rec.status === 'aborted' ? 1 : 0),
    uncachedInputTokens: prev.uncachedInputTokens + rec.uncachedInputTokens,
    cacheReadTokens: prev.cacheReadTokens + rec.cacheReadTokens,
    cacheWriteTokens: prev.cacheWriteTokens + rec.cacheWriteTokens,
    totalInputTokens: prev.totalInputTokens + rec.totalInputTokens,
    outputTokens: prev.outputTokens + rec.outputTokens,
    reasoningTokens: prev.reasoningTokens + rec.reasoningTokens,
    totalTokens: prev.totalTokens + callTokens,
    estimatedCostUsd: Number((prev.estimatedCostUsd + cost).toFixed(8)),
    accountQuotaCallCount: prev.accountQuotaCallCount + (isAccountQuota ? 1 : 0),
    unpricedCallCount: prev.unpricedCallCount + (isUnpriced ? 1 : 0),
    byModel: {
      ...prev.byModel,
      [modelKey]: nextModel,
    },
    byCategory: {
      ...(prev.byCategory ?? {}),
      [rec.category]: nextCategory,
    },
  }
}

function shiftLocalCalendarDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const utc = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + deltaDays))
  const uy = String(utc.getUTCFullYear())
  const um = String(utc.getUTCMonth() + 1).padStart(2, '0')
  const ud = String(utc.getUTCDate()).padStart(2, '0')
  return `${uy}-${um}-${ud}`
}

function getDailyActivityCutoffDate(referenceMs: number): string {
  const todayStr = formatLocalCalendarDate(referenceMs)
  return shiftLocalCalendarDate(todayStr, -(MAX_DAILY_ACTIVITY_DAYS - 1))
}

function pruneOldDailyActivity(byDate: Record<string, UsageDailyActivity>, referenceMs: number): void {
  const cutoffStr = getDailyActivityCutoffDate(referenceMs)
  for (const key of Object.keys(byDate)) {
    if (key < cutoffStr) {
      delete byDate[key]
    }
  }
}

function formatLocalCalendarDate(tsMs: number): string {
  const d = new Date(tsMs)
  const y = String(d.getFullYear())
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const LEGACY_DEEPSEEK_PRE_7_8_RATES: Record<
  string,
  { readonly inputUsd: number; readonly cacheReadUsd: number; readonly outputUsd: number }
> = {
  'deepseek-chat': { inputUsd: 0.14, cacheReadUsd: 0.014, outputUsd: 0.28 },
  'deepseek-reasoner': { inputUsd: 0.55, cacheReadUsd: 0.14, outputUsd: 2.19 },
}

// Exact set of prefixes that already existed in the pre-UX-7.8 static pricing table.
// Legacy `web:grounding` records for these models already include token cost inside `estimatedCostUsd`;
// legacy `web:grounding` records for models outside this set had null token pricing and stored ONLY `extraCostUsd`.
const PRE_UX_7_8_STATIC_PRICED_PREFIXES: readonly string[] = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-3-flash',
  'gemini-3-pro',
  'claude-3-5-haiku',
  'claude-haiku-4-5',
  'claude-haiku-4',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-sonnet-4',
  'claude-3-7-sonnet',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-opus-4-1',
  'claude-opus-4',
  'deepseek-chat',
  'deepseek-reasoner',
  'gpt-4.1-nano',
  'gpt-4.1-mini',
  'gpt-4.1',
  'gpt-4o-mini',
  'gpt-4o',
]

function wasPricedByPreUx78Table(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^models\//, '')
  if (!normalized) return false
  const basename = normalized.includes('/') ? normalized.split('/').pop()! : normalized
  for (const prefix of PRE_UX_7_8_STATIC_PRICED_PREFIXES) {
    if (
      normalized === prefix ||
      basename === prefix ||
      matchesPrefixBoundary(normalized, prefix) ||
      matchesPrefixBoundary(basename, prefix)
    ) {
      return true
    }
  }
  return false
}

function detectLegacySearchOnlySurcharge(rec: UsageRecord): number | null {
  if (
    rec.category !== 'web:grounding' ||
    rec.tokenCostPriced !== undefined ||
    rec.pricingSource !== undefined ||
    rec.extraCostUsd !== undefined ||
    rec.estimatedCostUsd === null ||
    !Number.isFinite(rec.estimatedCostUsd) ||
    rec.estimatedCostUsd <= 0
  ) {
    return null
  }
  if (computeRecordTotalTokens(rec) <= 0) return null
  if (wasPricedByPreUx78Table(rec.model)) return null
  return Number(rec.estimatedCostUsd.toFixed(8))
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
  private byDate: Record<string, UsageDailyActivity> = {}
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
  private pricingResolvers: ModelPricingResolver[] = []
  private readonly writerId = `w_${randomUUID().slice(0, 12)}`
  private writeSeq = 0
  private lastPersistedWriterId: string | undefined
  private lastPersistedWriteSeq = 0
  private readonly pathKey: string | undefined
  private readonly appliedRecordIds = new Set<string>()
  /** Unbounded durable queue of records not yet confirmed written to main ledger or sidecar (decoupled from UI `maxRecent` cap). */
  private readonly pendingUnflushedRecords: UsageRecord[] = []
  private mergedPendingBatchIds: string[] = []
  private storageHealth: UsageLedgerStorageHealth = 'ok'
  private storageError: string | undefined
  private corruptBackupPath: string | undefined
  private disposed = false

  constructor(private readonly options: BackgroundUsageLedgerOptions = {}) {
    this.maxRecent = Math.max(10, options.maxRecentRecords ?? 200)
    this.customRates = [...(options.customPricingRates ?? [])]
    this.pathKey = normalizeLedgerPathKey(options.storageFilePath)
    if (this.pathKey) {
      let bucket = liveLedgersByPath.get(this.pathKey)
      if (!bucket) {
        bucket = new Set<BackgroundUsageLedger>()
        liveLedgersByPath.set(this.pathKey, bucket)
      }
      bucket.add(this)
      liveShutdownFlushers.set(this, () => this.flushPendingForShutdown())
      ensureProcessExitFlushHook()
    }
    this.loadFromDisk()
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  getStorageHealth(): UsageLedgerStorageHealth {
    return this.storageHealth
  }

  getStorageError(): string | undefined {
    return this.storageError
  }

  getCorruptBackupPath(): string | undefined {
    return this.corruptBackupPath
  }

  isBudgetUnknown(): boolean {
    return this.storageHealth !== 'ok'
  }

  /**
   * Attempt to re-read a temporarily unreadable ledger file from disk and merge any
   * unflushed in-memory records + on-disk pending sidecars into it. Returns true when storage health is `'ok'`.
   */
  reloadFromDisk(): boolean {
    if (this.storageHealth === 'corrupt') return false
    const filePath = this.options.storageFilePath
    if (!filePath) return true
    const readRes = this.readDiskLedger(filePath)
    if (readRes.kind === 'unreadable') {
      this.enterUnreadableState(readRes.error)
      return false
    }
    if (readRes.kind === 'corrupt') {
      this.enterCorruptState(filePath, readRes.error)
      return false
    }

    const pending = [...this.pendingUnflushedRecords]
    try {
      if (readRes.kind === 'ok') {
        this.adoptParsedState(readRes.state)
        this.reconcileUnpricedRecords()
      }
    } catch (err) {
      this.resetInMemoryAggregates()
      this.enterCorruptState(filePath, err)
      return false
    }

    this.storageHealth = 'ok'
    this.storageError = undefined
    const sidecarMerge = this.absorbPendingSidecarsIntoMemory(filePath)
    for (const rec of pending) {
      this.applySingleRecordInMemory(rec)
    }
    if (pending.length > 0 || sidecarMerge.mergedPaths.length > 0) {
      const persistedOk = this.persistFullStateBestEffort(true)
      if (persistedOk && sidecarMerge.mergedPaths.length > 0) {
        this.cleanupMergedSidecars(sidecarMerge.mergedPaths)
      }
    }
    this.revision += 1
    this.options.onChange?.()
    return this.storageHealth === 'ok'
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    liveShutdownFlushers.delete(this)
    if (this.pathKey) {
      const bucket = liveLedgersByPath.get(this.pathKey)
      if (bucket) {
        bucket.delete(this)
        if (bucket.size === 0) {
          liveLedgersByPath.delete(this.pathKey)
        }
      }
    }
    this.flushPendingForShutdown()
  }

  private flushPendingForShutdown(): void {
    if (this.pendingUnflushedRecords.length === 0) return
    if (this.storageHealth !== 'corrupt') {
      this.persistWithDiskMerge()
    }
    if (this.pendingUnflushedRecords.length > 0) {
      this.persistPendingSidecar()
    }
  }

  registerPricingRate(rate: ModelPricingRatePerMillion): void {
    const normalizedKey = rate.matchPrefix.trim().toLowerCase()
    const idx = this.customRates.findIndex(item => item.matchPrefix.trim().toLowerCase() === normalizedKey)
    if (idx !== -1) {
      this.customRates[idx] = rate
    } else {
      this.customRates.unshift(rate)
    }
    const changed = this.reconcileUnpricedRecords()
    if (changed && this.storageHealth === 'ok') {
      this.persistFullStateBestEffort(false)
    }
    this.revision += 1
    this.options.onChange?.()
  }

  registerPricingResolver(resolver: ModelPricingResolver): () => void {
    this.pricingResolvers.push(resolver)
    const changed = this.reconcileUnpricedRecords({ allowFallbackUpgrade: true })
    if (changed) {
      if (this.storageHealth === 'ok') {
        this.persistFullStateBestEffort(false)
      }
      this.revision += 1
      this.options.onChange?.()
    }
    return () => {
      const idx = this.pricingResolvers.indexOf(resolver)
      if (idx !== -1) this.pricingResolvers.splice(idx, 1)
    }
  }

  private resolveCallPricing(
    provider: string,
    model: string,
    tokens: DisjointTokenBreakdown,
    extraUsd: number,
  ): {
    readonly billingKind: UsageBillingKind
    readonly pricingSource?: UsagePricingSource
    readonly tokenCostPriced: boolean
    readonly estimatedCostUsd: number | null
  } {
    if (isAccountQuotaProvider(provider)) {
      return {
        billingKind: 'account_quota',
        tokenCostPriced: false,
        estimatedCostUsd: extraUsd > 0 ? Number(extraUsd.toFixed(8)) : null,
      }
    }
    const matched = resolveModelPricingRateWithSource(
      provider,
      model,
      this.customRates,
      this.pricingResolvers,
    )
    if (matched && !matched.skipFallback) {
      const tokenCostUsd = computeCostFromRate(matched.rate, tokens)
      return {
        billingKind: 'api',
        pricingSource: matched.source,
        tokenCostPriced: true,
        estimatedCostUsd: Number((tokenCostUsd + extraUsd).toFixed(8)),
      }
    }
    return {
      billingKind: 'unpriced',
      tokenCostPriced: false,
      estimatedCostUsd: extraUsd > 0 ? Number(extraUsd.toFixed(8)) : null,
    }
  }

  private matchesLegacyAccountQuotaEstimate(rec: UsageRecord, cost: number): boolean {
    const lookupProvider =
      rec.provider.trim().toLowerCase() === 'deepseek-account' ? 'deepseek' : undefined
    const currentRate = resolveModelPricingRate(
      lookupProvider,
      rec.model,
      this.customRates,
      this.pricingResolvers,
    )
    if (currentRate) {
      const currentEst = computeCostFromRate(currentRate, rec)
      if (Math.abs(currentEst - cost) <= 1e-6) return true
    }
    const normModel = rec.model.trim().toLowerCase().replace(/^models\//, '')
    const basename = normModel.includes('/') ? normModel.split('/').pop()! : normModel
    const legacy = LEGACY_DEEPSEEK_PRE_7_8_RATES[normModel] ?? LEGACY_DEEPSEEK_PRE_7_8_RATES[basename]
    if (legacy) {
      const legacyEst = Number(
        (
          (rec.uncachedInputTokens * legacy.inputUsd +
            rec.cacheReadTokens * legacy.cacheReadUsd +
            rec.outputTokens * legacy.outputUsd) /
          1_000_000
        ).toFixed(8),
      )
      if (Math.abs(legacyEst - cost) <= 1e-6) return true
    }
    return false
  }

  private evaluateReconciledRecord(
    rec: UsageRecord,
    options: { readonly allowFallbackUpgrade?: boolean } = {},
  ): UsageRecord | null {
    const extraUsd =
      typeof rec.extraCostUsd === 'number' && Number.isFinite(rec.extraCostUsd) && rec.extraCostUsd > 0
        ? rec.extraCostUsd
        : 0

    if (isAccountQuotaProvider(rec.provider)) {
      if (rec.billingKind === 'account_quota' && rec.tokenCostPriced === false) {
        return null
      }
      let nextCost: number | null = extraUsd > 0 ? Number(extraUsd.toFixed(8)) : null
      if (extraUsd === 0 && rec.estimatedCostUsd !== null && rec.estimatedCostUsd > 0) {
        if (!this.matchesLegacyAccountQuotaEstimate(rec, rec.estimatedCostUsd)) {
          nextCost = rec.estimatedCostUsd
        }
      }
      return {
        ...rec,
        billingKind: 'account_quota',
        tokenCostPriced: false,
        pricingSource: undefined,
        estimatedCostUsd: nextCost,
      }
    }

    const unpriced = isRecordUnpriced(rec)
    const legacySearchSurcharge = extraUsd === 0 ? detectLegacySearchOnlySurcharge(rec) : null
    const canUpgradeFallback =
      options.allowFallbackUpgrade === true && rec.pricingSource === 'fallback'
    if (!unpriced && !canUpgradeFallback && legacySearchSurcharge === null) {
      return null
    }

    const matched = resolveModelPricingRateWithSource(
      rec.provider,
      rec.model,
      this.customRates,
      this.pricingResolvers,
    )
    if (!matched) {
      if (legacySearchSurcharge !== null) {
        return {
          ...rec,
          extraCostUsd: legacySearchSurcharge,
          estimatedCostUsd: legacySearchSurcharge,
          billingKind: 'unpriced',
          tokenCostPriced: false,
          pricingSource: undefined,
        }
      }
      return null
    }

    if (matched.skipFallback) {
      // Authoritative catalog explicitly declares zero cost: undo any tentative boot-time fallback pricing
      if (canUpgradeFallback && !unpriced) {
        return {
          ...rec,
          billingKind: 'unpriced',
          tokenCostPriced: false,
          pricingSource: undefined,
          estimatedCostUsd: extraUsd > 0 ? Number(extraUsd.toFixed(8)) : null,
        }
      }
      if (legacySearchSurcharge !== null) {
        return {
          ...rec,
          extraCostUsd: legacySearchSurcharge,
          estimatedCostUsd: legacySearchSurcharge,
          billingKind: 'unpriced',
          tokenCostPriced: false,
          pricingSource: undefined,
        }
      }
      return null
    }

    if (canUpgradeFallback && !unpriced && legacySearchSurcharge === null) {
      if (matched.source !== 'custom' && matched.source !== 'catalog') {
        return null
      }
    }

    const effectiveExtraUsd = extraUsd > 0 ? extraUsd : (legacySearchSurcharge ?? 0)
    const tokenCostUsd = computeCostFromRate(matched.rate, rec)
    if (legacySearchSurcharge !== null && tokenCostUsd <= 0) {
      return null
    }
    const nextCost = Number((tokenCostUsd + effectiveExtraUsd).toFixed(8))
    const changed =
      rec.estimatedCostUsd !== nextCost ||
      rec.billingKind !== 'api' ||
      rec.pricingSource !== matched.source ||
      rec.tokenCostPriced !== true ||
      (legacySearchSurcharge !== null && rec.extraCostUsd !== legacySearchSurcharge)
    if (!changed) return null

    return {
      ...rec,
      ...(legacySearchSurcharge !== null ? { extraCostUsd: legacySearchSurcharge } : {}),
      estimatedCostUsd: nextCost,
      billingKind: 'api',
      pricingSource: matched.source,
      tokenCostPriced: true,
    }
  }

  private applyRecordDeltaToDailyActivity(
    dateStr: string,
    rec: UsageRecord,
    costDelta: number,
    unpricedDelta: number,
    quotaDelta: number,
  ): void {
    const prev = this.byDate[dateStr]
    if (!prev) return
    const modelKey = `${rec.provider}/${rec.model}`
    const prevModel = prev.byModel[modelKey]
    const prevCategory = (prev.byCategory ?? {})[rec.category]
    this.byDate[dateStr] = {
      ...prev,
      estimatedCostUsd: Number((prev.estimatedCostUsd + costDelta).toFixed(8)),
      unpricedCallCount: Math.max(0, prev.unpricedCallCount + unpricedDelta),
      accountQuotaCallCount: Math.max(0, prev.accountQuotaCallCount + quotaDelta),
      ...(prevModel
        ? {
            byModel: {
              ...prev.byModel,
              [modelKey]: {
                ...prevModel,
                estimatedCostUsd: Number((prevModel.estimatedCostUsd + costDelta).toFixed(8)),
                unpricedCallCount: Math.max(0, prevModel.unpricedCallCount + unpricedDelta),
                accountQuotaCallCount: Math.max(0, prevModel.accountQuotaCallCount + quotaDelta),
              },
            },
          }
        : {}),
      ...(prevCategory
        ? {
            byCategory: {
              ...(prev.byCategory ?? {}),
              [rec.category]: {
                ...prevCategory,
                estimatedCostUsd: Number((prevCategory.estimatedCostUsd + costDelta).toFixed(8)),
                unpricedCallCount: Math.max(0, prevCategory.unpricedCallCount + unpricedDelta),
                accountQuotaCallCount: Math.max(0, prevCategory.accountQuotaCallCount + quotaDelta),
              },
            },
          }
        : {}),
    }
  }

  private reconcileUnpricedRecords(options: { readonly allowFallbackUpgrade?: boolean } = {}): boolean {
    let changed = false
    const completeHistory =
      this.totals.callCount === this.recentRecords.length && this.recentRecords.length > 0

    if (completeHistory) {
      const nextRecords = this.recentRecords.map(rec => {
        const next = this.evaluateReconciledRecord(rec, options)
        if (!next) return rec
        changed = true
        return next
      })

      if (changed) {
        this.recentRecords = nextRecords
        let totals = emptyBucket()
        const byBudgetClass = { background: emptyBucket(), foreground: emptyBucket() }
        const byCategory: Record<string, UsageBucket> = {}
        const byModel: Record<string, UsageBucket> = {}
        const rebuiltByDate: Record<string, UsageDailyActivity> = {}

        for (const rec of nextRecords) {
          totals = accumulateBucket(totals, rec)
          const bc = resolveRecordBudgetClass(rec)
          byBudgetClass[bc] = accumulateBucket(byBudgetClass[bc], rec)
          byCategory[rec.category] = accumulateBucket(byCategory[rec.category] ?? emptyBucket(), rec)
          const modelKey = `${rec.provider}/${rec.model}`
          byModel[modelKey] = accumulateBucket(byModel[modelKey] ?? emptyBucket(), rec)
          addRecordToDailyActivity(rebuiltByDate, rec)
        }
        pruneOldDailyActivity(rebuiltByDate, Date.now())

        this.totals = totals
        this.byBudgetClass = byBudgetClass
        this.byCategory = byCategory
        this.byModel = byModel
        this.byDate = rebuiltByDate
      }
      return changed
    }

    // Truncated history: Step 1 (retained recentRecords with exact deltas)
    for (let i = 0; i < this.recentRecords.length; i += 1) {
      const rec = this.recentRecords[i]!
      const next = this.evaluateReconciledRecord(rec, options)
      if (!next) continue
      changed = true

      const costDelta = (next.estimatedCostUsd ?? 0) - (rec.estimatedCostUsd ?? 0)
      const unpricedDelta = (isRecordUnpriced(next) ? 1 : 0) - (isRecordUnpriced(rec) ? 1 : 0)
      const quotaDelta =
        (next.billingKind === 'account_quota' ? 1 : 0) -
        (rec.billingKind === 'account_quota' ? 1 : 0)

      this.totals = {
        ...this.totals,
        estimatedCostUsd: Number((this.totals.estimatedCostUsd + costDelta).toFixed(8)),
        unpricedCallCount: Math.max(0, this.totals.unpricedCallCount + unpricedDelta),
        accountQuotaCallCount: Math.max(0, (this.totals.accountQuotaCallCount ?? 0) + quotaDelta),
      }

      const bc = resolveRecordBudgetClass(next)
      const prevBc = this.byBudgetClass[bc]
      this.byBudgetClass[bc] = {
        ...prevBc,
        estimatedCostUsd: Number((prevBc.estimatedCostUsd + costDelta).toFixed(8)),
        unpricedCallCount: Math.max(0, prevBc.unpricedCallCount + unpricedDelta),
        accountQuotaCallCount: Math.max(0, (prevBc.accountQuotaCallCount ?? 0) + quotaDelta),
      }

      const prevCat = this.byCategory[next.category]
      if (prevCat) {
        this.byCategory[next.category] = {
          ...prevCat,
          estimatedCostUsd: Number((prevCat.estimatedCostUsd + costDelta).toFixed(8)),
          unpricedCallCount: Math.max(0, prevCat.unpricedCallCount + unpricedDelta),
          accountQuotaCallCount: Math.max(0, (prevCat.accountQuotaCallCount ?? 0) + quotaDelta),
        }
      }

      const modelKey = `${next.provider}/${next.model}`
      const prevModel = this.byModel[modelKey]
      if (prevModel) {
        this.byModel[modelKey] = {
          ...prevModel,
          estimatedCostUsd: Number((prevModel.estimatedCostUsd + costDelta).toFixed(8)),
          unpricedCallCount: Math.max(0, prevModel.unpricedCallCount + unpricedDelta),
          accountQuotaCallCount: Math.max(0, (prevModel.accountQuotaCallCount ?? 0) + quotaDelta),
        }
      }

      this.applyRecordDeltaToDailyActivity(
        formatLocalCalendarDate(next.timestamp),
        next,
        costDelta,
        unpricedDelta,
        quotaDelta,
      )
      this.recentRecords[i] = next
    }

    // Truncated pre-recentRecords calls no longer retain per-call category, budgetClass, date, or
    // per-request input size (needed for tiered pricing), so we intentionally do not mutate
    // totals/byModel with estimated remainder patches that would diverge from byBudgetClass/byCategory/byDate.
    return changed
  }

  private applySingleRecordInMemory(record: UsageRecord): boolean {
    if (this.appliedRecordIds.has(record.id)) {
      return false
    }
    this.appliedRecordIds.add(record.id)
    const modelKey = `${record.provider}/${record.model}`
    const budgetClass: UsageBudgetClass = resolveRecordBudgetClass(record)

    this.totals = accumulateBucket(this.totals, record)
    this.byBudgetClass = {
      ...this.byBudgetClass,
      [budgetClass]: accumulateBucket(this.byBudgetClass[budgetClass], record),
    }
    this.byCategory[record.category] = accumulateBucket(
      this.byCategory[record.category] ?? emptyBucket(),
      record,
    )
    this.byModel[modelKey] = accumulateBucket(this.byModel[modelKey] ?? emptyBucket(), record)
    addRecordToDailyActivity(this.byDate, record)
    pruneOldDailyActivity(this.byDate, record.timestamp)

    const todayStr = formatLocalCalendarDate(record.timestamp)
    const callTokens = computeRecordTotalTokens(record)
    if (todayStr > this.dailyUsage.date) {
      this.dailyUsage = {
        date: todayStr,
        totalTokens: budgetClass === 'background' ? callTokens : 0,
        foregroundTokens: budgetClass === 'foreground' ? callTokens : 0,
      }
    } else if (todayStr === this.dailyUsage.date) {
      const prevBg = this.dailyUsage.totalTokens
      const prevFg = this.dailyUsage.foregroundTokens ?? 0
      this.dailyUsage = {
        date: todayStr,
        totalTokens: budgetClass === 'background' ? prevBg + callTokens : prevBg,
        foregroundTokens: budgetClass === 'foreground' ? prevFg + callTokens : prevFg,
      }
    }

    this.recentRecords.unshift(record)
    if (this.recentRecords.length > this.maxRecent) {
      this.recentRecords.length = this.maxRecent
    }

    this.updatedAt = Math.max(this.updatedAt, record.timestamp)
    return true
  }

  private queuePendingUnflushedRecord(record: UsageRecord): void {
    // Strictly decoupled from UI `maxRecent` (200) cap: never evict unpersisted records!
    if (this.pendingUnflushedRecords.some(r => r.id === record.id)) return
    this.pendingUnflushedRecords.push(record)
  }

  private findLivePeerForSamePath(): BackgroundUsageLedger | undefined {
    if (!this.pathKey) return undefined
    const bucket = liveLedgersByPath.get(this.pathKey)
    if (!bucket) return undefined
    let chosen: BackgroundUsageLedger | undefined
    for (const candidate of bucket) {
      if (candidate !== this && !candidate.disposed) {
        chosen = candidate
      }
    }
    return chosen
  }

  /**
   * Idempotently absorb a settled usage record handed off by a disposed predecessor instance
   * targeting the same ledger file (hot-reload safety, `C06`).
   */
  private ingestDelegatedRecord(record: UsageRecord): void {
    if (!this.applySingleRecordInMemory(record)) return
    this.queuePendingUnflushedRecord(record)
    this.revision += 1
    this.persistWithDiskMerge()
    this.options.onChange?.()
  }

  record(input: RecordBackgroundUsageInput): UsageRecord {
    const breakdown = normalizeDisjointTokenUsage(input.usage)
    const extraUsd =
      typeof input.extraCostUsd === 'number' && Number.isFinite(input.extraCostUsd) && input.extraCostUsd > 0
        ? input.extraCostUsd
        : 0
    const { billingKind, pricingSource, tokenCostPriced, estimatedCostUsd } = this.resolveCallPricing(
      input.provider,
      input.model,
      breakdown,
      extraUsd,
    )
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
      ...(extraUsd > 0 ? { extraCostUsd: extraUsd } : {}),
      billingKind,
      ...(pricingSource === undefined ? {} : { pricingSource }),
      tokenCostPriced,
      estimatedCostUsd,
    }

    // Hot-reload safety (`C06`): if this ledger belongs to a disposed core-infra instance and
    // a newer live instance owns the same file, delegate idempotently so the live owner merges
    // and persists once without any stale-snapshot overwrite.
    if (this.disposed) {
      const livePeer = this.findLivePeerForSamePath()
      if (livePeer) {
        this.applySingleRecordInMemory(record)
        livePeer.ingestDelegatedRecord(record)
        return record
      }
    }

    this.applySingleRecordInMemory(record)
    this.queuePendingUnflushedRecord(record)
    this.revision += 1
    this.persistWithDiskMerge()
    if (this.disposed && this.pendingUnflushedRecords.length > 0) {
      this.persistPendingSidecar()
    }
    if (!this.disposed) {
      this.options.onChange?.()
    }
    return record
  }

  getTodayBackgroundTokens(nowMs = Date.now()): number {
    if (this.storageHealth === 'unreadable') {
      this.trySilentRecoverFromUnreadable()
    }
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
    if (this.storageHealth === 'unreadable') {
      this.trySilentRecoverFromUnreadable()
    }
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
    const usedToday = this.getTodayBackgroundTokens(nowMs)
    if (this.isBudgetUnknown()) return true
    return usedToday >= rawBudget
  }

  isDailyForegroundBudgetExceeded(budgetOverride?: number, nowMs = Date.now()): boolean {
    const rawBudget = budgetOverride ?? this.options.getDailyForegroundTokenBudget?.() ?? 0
    if (!Number.isFinite(rawBudget) || rawBudget <= 0) return false
    const usedToday = this.getTodayForegroundTokens(nowMs)
    if (this.isBudgetUnknown()) return true
    return usedToday >= rawBudget
  }

  /** Checks the unattended daily background token circuit-breaker budget (excludes foreground auxiliary calls). */
  isDailyBudgetExceeded(budgetOverride?: number, nowMs = Date.now()): boolean {
    return this.isDailyBackgroundBudgetExceeded(budgetOverride, nowMs)
  }

  private resetInMemoryAggregates(): void {
    this.totals = emptyBucket()
    this.byBudgetClass = {
      background: emptyBucket(),
      foreground: emptyBucket(),
    }
    this.byCategory = {}
    this.byModel = {}
    this.byDate = {}
    this.recentRecords = []
    this.appliedRecordIds.clear()
    this.mergedPendingBatchIds = []
    this.dailyUsage = {
      date: formatLocalCalendarDate(Date.now()),
      totalTokens: 0,
      foregroundTokens: 0,
    }
  }

  reset(): void {
    this.resetInMemoryAggregates()
    this.pendingUnflushedRecords.length = 0
    this.storageHealth = 'ok'
    this.storageError = undefined
    this.corruptBackupPath = undefined
    this.updatedAt = Date.now()
    this.revision += 1
    const filePath = this.options.storageFilePath
    if (filePath) {
      this.cleanupMergedSidecars(listPendingSidecarFiles(filePath))
    }
    this.persistFullStateBestEffort(true)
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
    const cutoffDate = getDailyActivityCutoffDate(nowMs)
    const dailyActivity = Object.keys(this.byDate)
      .filter(d => d >= cutoffDate)
      .sort()
      .map(d => normalizeDailyActivity(d, this.byDate[d]))
    return {
      revision: this.revision,
      totals: { ...this.totals },
      byBudgetClass: {
        background: { ...this.byBudgetClass.background },
        foreground: { ...this.byBudgetClass.foreground },
      },
      byCategory: { ...this.byCategory },
      byModel: { ...this.byModel },
      dailyActivity,
      recordCount: this.recentRecords.length,
      todayDate,
      todayTokens,
      todayBackgroundTokens,
      todayForegroundTokens,
      ...(dailyTokenBudget !== undefined ? { dailyTokenBudget } : {}),
      ...(dailyForegroundTokenBudget !== undefined ? { dailyForegroundTokenBudget } : {}),
      storageHealth: this.storageHealth,
      ...(this.storageHealth !== 'ok' ? { budgetUnknown: true } : { budgetUnknown: false }),
      ...(this.storageError !== undefined ? { storageError: this.storageError } : {}),
      ...(this.corruptBackupPath !== undefined ? { corruptBackupPath: this.corruptBackupPath } : {}),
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

  private readDiskLedger(
    filePath: string,
    options: { readonly noRetry?: boolean } = {},
  ): DiskLedgerReadResult {
    let rawText: string
    try {
      rawText = readUtf8SyncWithRetry(filePath, {
        ...(this.options.readFileImpl ? { readImpl: this.options.readFileImpl } : {}),
        ...(options.noRetry ? { backoffScheduleMs: [] } : {}),
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return { kind: 'missing' }
      }
      return { kind: 'unreadable', error: err }
    }

    try {
      const parsedRaw = JSON.parse(rawText) as unknown
      if (!isPlainObject(parsedRaw)) {
        throw new Error('Usage ledger JSON root must be an object')
      }

      const parsed = parsedRaw as Record<string, unknown>
      if (parsed.writerId !== undefined && typeof parsed.writerId !== 'string') {
        throw new Error('Malformed usage ledger field: writerId')
      }
      if (parsed.writeSeq !== undefined && !isFiniteNonNegNumber(parsed.writeSeq)) {
        throw new Error('Malformed usage ledger field: writeSeq')
      }
      if (parsed.updatedAt !== undefined && !isFiniteNonNegNumber(parsed.updatedAt)) {
        throw new Error('Malformed usage ledger field: updatedAt')
      }

      const mergedPendingBatchIds: string[] = []
      if (parsed.mergedPendingBatchIds !== undefined) {
        if (!Array.isArray(parsed.mergedPendingBatchIds)) {
          throw new Error('Malformed usage ledger field: mergedPendingBatchIds')
        }
        for (let i = 0; i < parsed.mergedPendingBatchIds.length; i += 1) {
          const item = parsed.mergedPendingBatchIds[i]
          if (typeof item !== 'string' || item.trim().length === 0) {
            throw new Error(`Malformed mergedPendingBatchIds[${String(i)}]`)
          }
          mergedPendingBatchIds.push(item)
        }
      }

      const totals =
        parsed.totals !== undefined ? validateUsageBucket(parsed.totals, 'totals') : emptyBucket()

      const byCategory: Record<string, UsageBucket> = {}
      if (parsed.byCategory !== undefined) {
        if (!isPlainObject(parsed.byCategory)) {
          throw new Error('Malformed usage ledger field: byCategory')
        }
        for (const [cat, bucket] of Object.entries(parsed.byCategory)) {
          byCategory[cat] = validateUsageBucket(bucket, `byCategory[${cat}]`)
        }
      }

      let byBudgetClass: { background: UsageBucket; foreground: UsageBucket }
      if (parsed.byBudgetClass !== undefined) {
        if (!isPlainObject(parsed.byBudgetClass)) {
          throw new Error('Malformed usage ledger field: byBudgetClass')
        }
        byBudgetClass = {
          background:
            parsed.byBudgetClass.background !== undefined
              ? validateUsageBucket(parsed.byBudgetClass.background, 'byBudgetClass.background')
              : emptyBucket(),
          foreground:
            parsed.byBudgetClass.foreground !== undefined
              ? validateUsageBucket(parsed.byBudgetClass.foreground, 'byBudgetClass.foreground')
              : emptyBucket(),
        }
      } else {
        let bg = emptyBucket()
        let fg = emptyBucket()
        for (const [cat, bucket] of Object.entries(byCategory)) {
          if (inferUsageBudgetClass(cat) === 'foreground') {
            fg = mergeBuckets(fg, bucket)
          } else {
            bg = mergeBuckets(bg, bucket)
          }
        }
        byBudgetClass = { background: bg, foreground: fg }
      }

      const byModel: Record<string, UsageBucket> = {}
      if (parsed.byModel !== undefined) {
        if (!isPlainObject(parsed.byModel)) {
          throw new Error('Malformed usage ledger field: byModel')
        }
        for (const [modelKey, bucket] of Object.entries(parsed.byModel)) {
          byModel[modelKey] = validateUsageBucket(bucket, `byModel[${modelKey}]`)
        }
      }

      const validatedRecords: UsageRecord[] = []
      if (parsed.recentRecords !== undefined) {
        if (!Array.isArray(parsed.recentRecords)) {
          throw new Error('Malformed usage ledger field: recentRecords')
        }
        for (let i = 0; i < parsed.recentRecords.length; i += 1) {
          validatedRecords.push(validateUsageRecord(parsed.recentRecords[i], `recentRecords[${String(i)}]`))
        }
      }
      const recentRecords = validatedRecords.slice(0, this.maxRecent)

      let byDate: Record<string, UsageDailyActivity> = {}
      if (parsed.byDate !== undefined) {
        if (!isPlainObject(parsed.byDate)) {
          throw new Error('Malformed usage ledger field: byDate')
        }
        const loadedByDate: Record<string, UsageDailyActivity> = {}
        for (const [dateKey, entry] of Object.entries(parsed.byDate)) {
          loadedByDate[dateKey] = validateDailyActivityEntry(dateKey, entry)
        }
        pruneOldDailyActivity(loadedByDate, Date.now())
        byDate = loadedByDate
      } else if (recentRecords.length > 0) {
        const backfilled: Record<string, UsageDailyActivity> = {}
        for (const rec of recentRecords) {
          addRecordToDailyActivity(backfilled, rec)
        }
        pruneOldDailyActivity(backfilled, Date.now())
        byDate = backfilled
      }

      let dailyUsage: PersistedDailyUsageCounter = {
        date: formatLocalCalendarDate(Date.now()),
        totalTokens: 0,
        foregroundTokens: 0,
      }
      if (parsed.dailyUsage !== undefined) {
        if (!isPlainObject(parsed.dailyUsage)) {
          throw new Error('Malformed usage ledger field: dailyUsage')
        }
        const rawDate = parsed.dailyUsage.date
        const rawTotal = parsed.dailyUsage.totalTokens
        const rawFg = parsed.dailyUsage.foregroundTokens
        if (typeof rawDate !== 'string' || !CALENDAR_DATE_RE.test(rawDate)) {
          throw new Error('Malformed usage ledger field: dailyUsage.date')
        }
        if (!isFiniteNonNegNumber(rawTotal)) {
          throw new Error('Malformed usage ledger field: dailyUsage.totalTokens')
        }
        if (rawFg !== undefined && !isFiniteNonNegNumber(rawFg)) {
          throw new Error('Malformed usage ledger field: dailyUsage.foregroundTokens')
        }
        if (rawFg !== undefined) {
          dailyUsage = {
            date: rawDate,
            totalTokens: Math.max(0, Math.floor(rawTotal)),
            foregroundTokens: Math.max(0, Math.floor(rawFg)),
          }
        } else {
          let recentFg = 0
          for (const rec of recentRecords) {
            if (
              formatLocalCalendarDate(rec.timestamp) === rawDate &&
              resolveRecordBudgetClass(rec) === 'foreground'
            ) {
              recentFg += computeRecordTotalTokens(rec)
            }
          }
          const safeTotal = Math.max(0, Math.floor(rawTotal))
          dailyUsage = {
            date: rawDate,
            totalTokens: Math.max(0, safeTotal - recentFg),
            foregroundTokens: recentFg,
          }
        }
      }

      const updatedAt =
        typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now()
      const writeSeq =
        typeof parsed.writeSeq === 'number' ? Math.max(0, Math.floor(parsed.writeSeq)) : 0

      return {
        kind: 'ok',
        state: {
          totals,
          byBudgetClass,
          byCategory,
          byModel,
          byDate,
          recentRecords,
          dailyUsage,
          mergedPendingBatchIds: mergedPendingBatchIds.slice(-MAX_MERGED_PENDING_BATCH_IDS),
          updatedAt,
          ...(typeof parsed.writerId === 'string' ? { writerId: parsed.writerId } : {}),
          writeSeq,
        },
      }
    } catch (err) {
      return { kind: 'corrupt', error: err }
    }
  }

  private adoptParsedState(state: ParsedLedgerState): void {
    this.totals = state.totals
    this.byBudgetClass = state.byBudgetClass
    this.byCategory = state.byCategory
    this.byModel = state.byModel
    this.byDate = state.byDate
    this.recentRecords = [...state.recentRecords]
    this.dailyUsage = { ...state.dailyUsage }
    this.mergedPendingBatchIds = [...state.mergedPendingBatchIds]
    this.updatedAt = state.updatedAt
    this.lastPersistedWriterId = state.writerId
    this.lastPersistedWriteSeq = state.writeSeq
    this.writeSeq = Math.max(this.writeSeq, state.writeSeq)
    this.appliedRecordIds.clear()
    for (const rec of this.recentRecords) {
      if (typeof rec?.id === 'string' && rec.id) {
        this.appliedRecordIds.add(rec.id)
      }
    }
  }

  private recordMergedBatchId(batchId: string): void {
    if (this.mergedPendingBatchIds.includes(batchId)) return
    this.mergedPendingBatchIds.push(batchId)
    if (this.mergedPendingBatchIds.length > MAX_MERGED_PENDING_BATCH_IDS) {
      this.mergedPendingBatchIds.splice(
        0,
        this.mergedPendingBatchIds.length - MAX_MERGED_PENDING_BATCH_IDS,
      )
    }
  }

  private persistPendingSidecar(): boolean {
    const filePath = this.options.storageFilePath
    if (!filePath || this.pendingUnflushedRecords.length === 0) return false
    const batchId = `${String(Date.now())}_${randomUUID().slice(0, 12)}`
    const sidecarPath = join(dirname(filePath), `${basename(filePath)}.pending.${batchId}.json`)
    const payload: PersistedPendingSidecarFile = {
      version: 1,
      batchId,
      writerId: this.writerId,
      createdAt: Date.now(),
      records: [...this.pendingUnflushedRecords],
    }
    try {
      writeJsonAtomicSync(sidecarPath, payload)
      this.pendingUnflushedRecords.length = 0
      return true
    } catch {
      return false
    }
  }

  private absorbPendingSidecarsIntoMemory(filePath: string): {
    readonly mergedPaths: string[]
    readonly appliedRecords: number
  } {
    const mergedPaths: string[] = []
    let appliedRecords = 0
    const sidecarPaths = listPendingSidecarFiles(filePath)
    for (const sidecarPath of sidecarPaths) {
      let rawText: string
      try {
        rawText = readUtf8SyncWithRetry(sidecarPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          continue
        }
        // Leave transiently locked sidecar untouched for the next recovery pass
        continue
      }

      try {
        const parsed = JSON.parse(rawText) as unknown
        if (
          !isPlainObject(parsed) ||
          typeof parsed.batchId !== 'string' ||
          parsed.batchId.trim().length === 0 ||
          !Array.isArray(parsed.records)
        ) {
          throw new Error('Malformed pending sidecar envelope')
        }
        const validated = parsed.records.map((item, idx) =>
          validateUsageRecord(item, `pendingSidecar.records[${String(idx)}]`),
        )
        const batchId = parsed.batchId.trim()
        if (!this.mergedPendingBatchIds.includes(batchId)) {
          for (const rec of validated) {
            if (this.applySingleRecordInMemory(rec)) {
              appliedRecords += 1
            }
          }
          this.recordMergedBatchId(batchId)
        }
        mergedPaths.push(sidecarPath)
      } catch {
        // Quarantine corrupt sidecar without crashing or blocking valid sidecars
        try {
          renameSync(sidecarPath, `${sidecarPath}.corrupt.${String(Date.now())}.json`)
        } catch {
          // Ignore quarantine failure
        }
      }
    }
    return { mergedPaths, appliedRecords }
  }

  private cleanupMergedSidecars(paths: readonly string[]): void {
    for (const p of paths) {
      try {
        rmSync(p, { force: true })
      } catch {
        // Best-effort cleanup; `mergedPendingBatchIds` keeps re-read idempotent
      }
    }
  }

  private enterUnreadableState(err: unknown): void {
    this.storageHealth = 'unreadable'
    this.storageError = err instanceof Error ? err.message : String(err)
    this.options.onStorageError?.('unreadable', err)
  }

  private enterCorruptState(filePath: string, err: unknown): void {
    this.storageHealth = 'corrupt'
    this.storageError = err instanceof Error ? err.message : String(err)
    if (!this.corruptBackupPath) {
      const backupCandidate = `${filePath}.corrupt.${String(Date.now())}.json`
      try {
        copyFileSync(filePath, backupCandidate)
        this.corruptBackupPath = backupCandidate
      } catch {
        // Keep original file untouched even if creating an additional backup fails
      }
    }
    this.options.onStorageError?.('corrupt', err, this.corruptBackupPath)
  }

  private trySilentRecoverFromUnreadable(): void {
    const filePath = this.options.storageFilePath
    if (!filePath || this.storageHealth !== 'unreadable') return
    const readRes = this.readDiskLedger(filePath, { noRetry: true })
    if (readRes.kind === 'unreadable') return
    if (readRes.kind === 'corrupt') {
      this.enterCorruptState(filePath, readRes.error)
      return
    }
    const pending = [...this.pendingUnflushedRecords]
    try {
      if (readRes.kind === 'ok') {
        this.adoptParsedState(readRes.state)
        this.reconcileUnpricedRecords()
      }
    } catch (err) {
      this.resetInMemoryAggregates()
      this.enterCorruptState(filePath, err)
      return
    }
    this.storageHealth = 'ok'
    this.storageError = undefined
    const sidecarMerge = this.absorbPendingSidecarsIntoMemory(filePath)
    for (const rec of pending) {
      this.applySingleRecordInMemory(rec)
    }
    if (pending.length > 0 || sidecarMerge.mergedPaths.length > 0) {
      const persistedOk = this.persistFullStateBestEffort(true)
      if (persistedOk && sidecarMerge.mergedPaths.length > 0) {
        this.cleanupMergedSidecars(sidecarMerge.mergedPaths)
      }
    }
  }

  private loadFromDisk(): void {
    const filePath = this.options.storageFilePath
    if (!filePath) return
    const readRes = this.readDiskLedger(filePath)
    if (readRes.kind === 'missing') {
      this.storageHealth = 'ok'
      const sidecarMerge = this.absorbPendingSidecarsIntoMemory(filePath)
      if (sidecarMerge.mergedPaths.length > 0) {
        const persistedOk = this.persistFullStateBestEffort(true)
        if (persistedOk) {
          this.cleanupMergedSidecars(sidecarMerge.mergedPaths)
        }
      }
      return
    }
    if (readRes.kind === 'unreadable') {
      this.enterUnreadableState(readRes.error)
      return
    }
    if (readRes.kind === 'corrupt') {
      this.enterCorruptState(filePath, readRes.error)
      return
    }

    let reconciled = false
    try {
      this.adoptParsedState(readRes.state)
      this.storageHealth = 'ok'
      this.storageError = undefined

      // Run unified reconciliation directly against unmodified loaded records so both complete
      // and truncated ledgers apply exact cost/count deltas across totals, byBudgetClass,
      // byCategory, byModel, and byDate (and tag legacy records with pricingSource for later upgrades).
      reconciled = this.reconcileUnpricedRecords()
    } catch (err) {
      this.resetInMemoryAggregates()
      this.enterCorruptState(filePath, err)
      return
    }

    const sidecarMerge = this.absorbPendingSidecarsIntoMemory(filePath)
    if (sidecarMerge.mergedPaths.length > 0) {
      const persistedOk = this.persistFullStateBestEffort(true)
      if (persistedOk) {
        this.cleanupMergedSidecars(sidecarMerge.mergedPaths)
      }
    } else if (reconciled) {
      this.persistFullStateBestEffort(false)
    }
  }

  private persistWithDiskMerge(): void {
    const filePath = this.options.storageFilePath
    if (!filePath) {
      this.pendingUnflushedRecords.length = 0
      return
    }
    // Never overwrite a corrupted original ledger file (`C02`).
    if (this.storageHealth === 'corrupt') {
      return
    }

    const disk = this.readDiskLedger(filePath, { noRetry: this.storageHealth === 'unreadable' })
    if (disk.kind === 'unreadable') {
      this.enterUnreadableState(disk.error)
      return
    }
    if (disk.kind === 'corrupt') {
      this.enterCorruptState(filePath, disk.error)
      return
    }

    let mergedSidecarPaths: string[] = []
    if (disk.kind === 'ok') {
      const externalChanged =
        this.storageHealth === 'unreadable' ||
        this.disposed ||
        disk.state.writerId !== this.writerId ||
        disk.state.writeSeq !== this.lastPersistedWriteSeq

      if (externalChanged) {
        const pending = [...this.pendingUnflushedRecords]
        try {
          this.adoptParsedState(disk.state)
        } catch (err) {
          this.resetInMemoryAggregates()
          this.enterCorruptState(filePath, err)
          return
        }
        this.storageHealth = 'ok'
        this.storageError = undefined
        mergedSidecarPaths = this.absorbPendingSidecarsIntoMemory(filePath).mergedPaths
        for (const rec of pending) {
          this.applySingleRecordInMemory(rec)
        }
      } else {
        this.storageHealth = 'ok'
        this.storageError = undefined
        mergedSidecarPaths = this.absorbPendingSidecarsIntoMemory(filePath).mergedPaths
      }
    } else {
      // `missing` (ENOENT): fresh file creation
      this.storageHealth = 'ok'
      this.storageError = undefined
      mergedSidecarPaths = this.absorbPendingSidecarsIntoMemory(filePath).mergedPaths
    }

    const persistedOk = this.persistFullStateBestEffort(true)
    if (persistedOk && mergedSidecarPaths.length > 0) {
      this.cleanupMergedSidecars(mergedSidecarPaths)
    }
  }

  private persistFullStateBestEffort(clearPendingOnSuccess: boolean): boolean {
    const filePath = this.options.storageFilePath
    if (!filePath || this.storageHealth === 'corrupt') return false
    const nextSeq = Math.max(this.writeSeq, this.lastPersistedWriteSeq) + 1
    const persisted: PersistedUsageLedgerFile = {
      writerId: this.writerId,
      writeSeq: nextSeq,
      ...(this.mergedPendingBatchIds.length > 0
        ? { mergedPendingBatchIds: [...this.mergedPendingBatchIds] }
        : {}),
      totals: this.totals,
      byBudgetClass: this.byBudgetClass,
      byCategory: this.byCategory,
      byModel: this.byModel,
      byDate: this.byDate,
      recentRecords: this.recentRecords,
      dailyUsage: this.dailyUsage,
      updatedAt: this.updatedAt,
    }
    try {
      if (this.options.writeJsonImpl) {
        this.options.writeJsonImpl(filePath, persisted)
      } else {
        writeJsonAtomicSync(filePath, persisted)
      }
      this.writeSeq = nextSeq
      this.lastPersistedWriterId = this.writerId
      this.lastPersistedWriteSeq = nextSeq
      if (clearPendingOnSuccess) {
        this.pendingUnflushedRecords.length = 0
      }
      return true
    } catch (err) {
      // Do not silently lose pending records on transient write lock failures
      this.enterUnreadableState(err)
      return false
    }
  }
}
