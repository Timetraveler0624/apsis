/**
 * Pure adaptive compaction threshold & budget math shared by `@apsis-ai/core-infra`
 * (host runtime + browser settings UI) and `@apsis-ai/group-chat`.
 *
 * Kept strictly free of Node and `@deepseek-ai/*` runtime imports so browser bundles
 * can import the exact same constants and clamp logic without pulling host modules.
 */

/** Default automatic context-compaction trigger ratio (30% of context window). */
export const DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO = 0.3

/** Minimum user-configurable automatic compaction threshold ratio (15%). */
export const MIN_AUTO_COMPACTION_THRESHOLD_RATIO = 0.15

/** Maximum user-configurable automatic compaction threshold ratio (85%). */
export const MAX_AUTO_COMPACTION_THRESHOLD_RATIO = 0.85

/** Upstream baseline compaction headroom tokens for large (1M+) context windows. */
export const DEFAULT_ADAPTIVE_HEADROOM_TOKENS = 65_536

/** Upper cap on verbatim-tail retainRatio (matches upstream dsh-compaction-basic default). */
export const DEFAULT_MAX_RETAIN_RATIO = 0.16

/** Safe summarization output cap across 64k / 128k / 200k / 1M context windows. */
export const DEFAULT_SUMMARY_MAX_TOKENS = 16_384

/** Cap adaptive headroom at 15% of message budget so small windows (64k/128k) keep ample pressure budget. */
const ADAPTIVE_HEADROOM_BUDGET_FRACTION = 0.15

/** Scale retainRatio at most 40% of thresholdRatio so each compaction frees >=60% of trigger context. */
const ADAPTIVE_RETAIN_THRESHOLD_FRACTION = 0.4

/** Target-specific pressure configuration error eligible for warning deduplication. */
export class AdaptivePressureConfigError extends Error {
  readonly targetKey: string

  constructor(targetKey: string, message: string) {
    super(message)
    this.name = 'AdaptivePressureConfigError'
    this.targetKey = targetKey
  }
}

/**
 * Clamp a user-supplied automatic compaction threshold ratio into `[0.15, 0.85]`,
 * falling back to `0.3` for non-finite inputs and normalizing float drift to 4 decimals.
 */
export function clampAutoCompactionThresholdRatio(
  value: unknown,
  fallback: number = DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? Math.max(
          MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
          Math.min(MAX_AUTO_COMPACTION_THRESHOLD_RATIO, fallback),
        )
      : DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.round(safeFallback * 10_000) / 10_000
  }
  const clamped = Math.max(
    MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
    Math.min(MAX_AUTO_COMPACTION_THRESHOLD_RATIO, value),
  )
  return Math.round(clamped * 10_000) / 10_000
}

/**
 * Normalize an explicit per-model `modelPolicies[].thresholdRatio` override in `(0, 1]`
 * without silently clamping operator overrides to the UI slider bounds `[0.15, 0.85]`.
 */
export function normalizePolicyThresholdRatio(
  value: unknown,
  fallback: number = DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1) {
    return Math.round(value * 10_000) / 10_000
  }
  return clampAutoCompactionThresholdRatio(fallback)
}

/**
 * Derive a retainRatio strictly smaller than `thresholdRatio`:
 * - At `thresholdRatio = 0.80` -> `0.16` (upstream parity)
 * - At `thresholdRatio = 0.30` -> `0.12` (retains ~40% of trigger threshold, frees ~60%)
 * - At `thresholdRatio = 0.15` -> `0.06` (never violates `retainRatio < thresholdRatio`)
 */
export function computeAdaptiveRetainRatio(
  thresholdRatio: number,
  maxRetainRatio: number = DEFAULT_MAX_RETAIN_RATIO,
): number {
  const safeThreshold =
    typeof thresholdRatio === 'number' && Number.isFinite(thresholdRatio) && thresholdRatio > 0
      ? Math.min(1, thresholdRatio)
      : DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO
  const cap =
    typeof maxRetainRatio === 'number' && Number.isFinite(maxRetainRatio) && maxRetainRatio > 0
      ? Math.min(1, maxRetainRatio)
      : DEFAULT_MAX_RETAIN_RATIO
  const scaled = Math.min(cap, safeThreshold * ADAPTIVE_RETAIN_THRESHOLD_FRACTION)
  // Guarantee strict inequality even if a caller passes a tiny thresholdRatio.
  const bounded = Math.min(scaled, safeThreshold * 0.9)
  return Math.round(bounded * 10_000) / 10_000
}

/**
 * Resolve the effective completion output tokens reserved out of `contextWindow`.
 * When an adapter default (e.g. `128_000`) equals or exceeds a smaller model's `contextWindow`
 * (e.g. `65_536`), clamps consistently to `floor(contextWindow * 0.25)` so compaction budgets
 * and outbound LLM requests agree on the exact same output cap.
 */
export function resolveEffectiveReservedOutputTokens(
  contextWindow: number,
  reservedCompletionTokens: number,
): number {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    return Number.isInteger(reservedCompletionTokens) && reservedCompletionTokens >= 0
      ? reservedCompletionTokens
      : 0
  }
  if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) {
    return 0
  }
  return reservedCompletionTokens >= contextWindow
    ? Math.floor(contextWindow * 0.25)
    : reservedCompletionTokens
}

/**
 * Cap summarization output tokens so small context-window models (e.g. 32k/64k)
 * never receive an oversized `maxTokens` request (such as upstream's 65,536 default).
 */
export function computeAdaptiveSummaryMaxTokens(
  contextWindow: number,
  configuredMaxTokens: number = DEFAULT_SUMMARY_MAX_TOKENS,
): number {
  const safeConfigured =
    Number.isInteger(configuredMaxTokens) && configuredMaxTokens > 0
      ? configuredMaxTokens
      : DEFAULT_SUMMARY_MAX_TOKENS
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    return safeConfigured
  }
  const windowQuarter = Math.max(1, Math.floor(contextWindow * 0.25))
  return Math.max(1, Math.min(safeConfigured, windowQuarter))
}

export interface AdaptiveCompactSpecInput {
  readonly target: { readonly provider: string; readonly model: string }
  readonly contextWindow: number
  readonly reservedCompletionTokens: number
  readonly thresholdRatio: number
  /** When true, preserves explicit per-model policy overrides in `(0, 1]` instead of clamping to `[0.15, 0.85]`. */
  readonly preserveExactThresholdRatio?: boolean
  readonly configuredHeadroomTokens?: number
  readonly configuredRetainRatio?: number
  readonly configuredRetainTokens?: number
  readonly configuredMaxTokens?: number
  readonly compactionRetries?: number
  readonly maxOverflowRetries?: number
}

export interface AdaptiveCompactSpec {
  readonly target: { readonly provider: string; readonly model: string }
  readonly contextWindow: number
  readonly reservedCompletionTokens: number
  readonly effectiveReservedCompletionTokens: number
  readonly messageBudgetTokens: number
  readonly effectiveHeadroomTokens: number
  readonly pressureBudgetTokens: number
  readonly thresholdRatio: number
  readonly thresholdTokens: number
  readonly retainRatio: number
  readonly retainTokens: number
  readonly maxTokens: number
  readonly compactionRetries: number
  readonly maxOverflowRetries: number
}

/**
 * Compute adaptive pressure and verbatim-retention token budgets for any model window
 * (`64k`, `128k`, `200k`, `1M+`) across the full `15%–85%` threshold range.
 *
 * Guarantees:
 * - `messageBudgetTokens > 0` (clamping oversized default `reservedCompletionTokens >= W` safely)
 * - `pressureBudgetTokens = messageBudgetTokens - effectiveHeadroomTokens > 0`
 * - `thresholdTokens <= pressureBudgetTokens`
 * - `0 <= retainTokens < thresholdTokens` (strictly prevents `retainTokens >= thresholdTokens` stalls)
 */
export function resolveAdaptiveCompactSpec(input: AdaptiveCompactSpecInput): AdaptiveCompactSpec {
  const targetKey = `${input.target.provider}/${input.target.model}`
  const { contextWindow, reservedCompletionTokens } = input

  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new AdaptivePressureConfigError(
      targetKey,
      `ApsisCompactionEngine: contextWindow (${String(contextWindow)}) must be a positive integer`,
    )
  }
  if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) {
    throw new AdaptivePressureConfigError(
      targetKey,
      `ApsisCompactionEngine: reservedCompletionTokens (${String(reservedCompletionTokens)}) must be a non-negative integer`,
    )
  }

  // Guard against adapter defaults (e.g. llm-pi-ai DEFAULT_MAX_TOKENS=128k or llm-deepseek 256k)
  // that equal or exceed a smaller model's contextWindow (64k/128k), shared with outbound requests.
  const effectiveReservedCompletionTokens = resolveEffectiveReservedOutputTokens(
    contextWindow,
    reservedCompletionTokens,
  )

  const messageBudgetTokens = Math.max(1, contextWindow - effectiveReservedCompletionTokens)

  const configuredHeadroom =
    input.configuredHeadroomTokens !== undefined &&
    Number.isInteger(input.configuredHeadroomTokens) &&
    input.configuredHeadroomTokens >= 0
      ? input.configuredHeadroomTokens
      : DEFAULT_ADAPTIVE_HEADROOM_TOKENS

  // On 1M models (`messageBudget ≈ 792k`), `0.15 * messageBudget ≈ 118k` -> preserves full 65,536 headroom.
  // On 64k/128k/200k models, scales down to <=15% of messageBudget so pressureBudget stays strictly positive.
  const effectiveHeadroomTokens = Math.min(
    configuredHeadroom,
    Math.floor(messageBudgetTokens * ADAPTIVE_HEADROOM_BUDGET_FRACTION),
  )
  const pressureBudgetTokens = Math.max(1, messageBudgetTokens - effectiveHeadroomTokens)

  const thresholdRatio = input.preserveExactThresholdRatio
    ? normalizePolicyThresholdRatio(input.thresholdRatio)
    : clampAutoCompactionThresholdRatio(input.thresholdRatio)
  const rawThresholdTokens = Math.floor(
    Math.min(contextWindow * thresholdRatio, pressureBudgetTokens),
  )
  const thresholdTokens =
    pressureBudgetTokens >= 2 ? Math.max(2, rawThresholdTokens) : pressureBudgetTokens

  const retainRatio = computeAdaptiveRetainRatio(thresholdRatio, input.configuredRetainRatio)
  const maxAllowedRetainTokens =
    thresholdTokens >= 2 ? Math.floor(thresholdTokens * 0.5) : 0

  let retainTokens: number
  if (
    input.configuredRetainTokens !== undefined &&
    Number.isInteger(input.configuredRetainTokens) &&
    input.configuredRetainTokens >= 0
  ) {
    retainTokens = Math.min(input.configuredRetainTokens, maxAllowedRetainTokens)
  } else {
    retainTokens = Math.min(
      Math.floor(messageBudgetTokens * retainRatio),
      maxAllowedRetainTokens,
    )
  }
  // Hard invariant backstop: retainTokens MUST stay strictly less than thresholdTokens.
  if (retainTokens >= thresholdTokens) {
    retainTokens = Math.max(0, thresholdTokens - 1)
  }

  const maxTokens = computeAdaptiveSummaryMaxTokens(contextWindow, input.configuredMaxTokens)
  const compactionRetries =
    input.compactionRetries !== undefined &&
    Number.isInteger(input.compactionRetries) &&
    input.compactionRetries >= 0
      ? input.compactionRetries
      : 1
  const maxOverflowRetries =
    input.maxOverflowRetries !== undefined &&
    Number.isInteger(input.maxOverflowRetries) &&
    input.maxOverflowRetries >= 0
      ? input.maxOverflowRetries
      : 1

  return Object.freeze({
    target: Object.freeze({ provider: input.target.provider, model: input.target.model }),
    contextWindow,
    reservedCompletionTokens,
    effectiveReservedCompletionTokens,
    messageBudgetTokens,
    effectiveHeadroomTokens,
    pressureBudgetTokens,
    thresholdRatio,
    thresholdTokens,
    retainRatio,
    retainTokens,
    maxTokens,
    compactionRetries,
    maxOverflowRetries,
  })
}
