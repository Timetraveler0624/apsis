/**
 * Shared neutral contracts for `@apsis-ai/core-infra` (safe for both Node Host and Browser Client).
 */

export interface ApsisRuntimeInfo {
  readonly version: string
  readonly profileName: string
  readonly startedAt: number
}

export interface ApsisRuntime {
  readonly info: ApsisRuntimeInfo
  readonly isDisposed: boolean
}

/** UI metadata attached via Schemastery `.extra('apsisUi', meta)` per roadmap §4. */
export interface ApsisFieldUiMeta {
  readonly group: string
  readonly order: number
  readonly advanced?: boolean
  readonly i18nKey: string
}

export interface ModelRouteConfig {
  readonly provider: string
  readonly model: string
}

export type AuxiliaryModelSlotId = 'organizer' | 'judge'

export interface ResolvedModelRoute {
  readonly provider: string
  readonly model: string
  readonly source: 'configured' | 'explicit' | 'default_fallback'
}

export interface ModelSlotView {
  readonly slotId: AuxiliaryModelSlotId
  readonly configured: ModelRouteConfig | null
  readonly effective: ResolvedModelRoute | null
}

export type BackgroundTaskPriority = 'high' | 'normal' | 'low'

export type BackgroundTaskPreemptPolicy = 'requeue' | 'cancel'

export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'stale_aborted'
  | 'failed'

export interface BackgroundTaskSummary {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly scopeKey: string
  readonly expectedGeneration: number
  readonly priority: BackgroundTaskPriority
  readonly preemptible: boolean
  readonly preemptCount: number
  readonly enqueuedAt: number
  readonly startedAt?: number
}

export interface SchedulerSnapshot {
  readonly foregroundBusy: boolean
  readonly yieldCooldownActive: boolean
  readonly maxConcurrent: number
  readonly yieldCooldownMs: number
  readonly runningTasks: readonly BackgroundTaskSummary[]
  readonly queuedTasks: readonly BackgroundTaskSummary[]
  readonly generations: Readonly<Record<string, number>>
  readonly stats: {
    readonly completedCount: number
    readonly preemptedCount: number
    readonly staleAbortedCount: number
    readonly cancelledCount: number
    readonly failedCount: number
  }
}

export interface DisjointTokenBreakdown {
  /** Uncached input tokens (`TokenUsage.inputTokens`, disjoint from cache fields in DSH). */
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  /** Sum of uncached + cacheRead + cacheWrite input tokens. */
  readonly totalInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
}

export interface UsageRecord extends DisjointTokenBreakdown {
  readonly id: string
  readonly timestamp: number
  readonly category: string
  readonly slot: AuxiliaryModelSlotId | 'custom'
  readonly provider: string
  readonly model: string
  readonly scopeKey?: string
  readonly durationMs: number
  readonly status: 'ok' | 'aborted' | 'error'
  /** Estimated cost in USD when model matches pricing table; `null` when model pricing is unknown. */
  readonly estimatedCostUsd: number | null
}

export interface UsageBucket extends DisjointTokenBreakdown {
  readonly callCount: number
  readonly errorCount: number
  readonly abortedCount: number
  readonly estimatedCostUsd: number
  readonly unpricedCallCount: number
}

export interface UsageLedgerSnapshot {
  readonly totals: UsageBucket
  readonly byCategory: Readonly<Record<string, UsageBucket>>
  readonly byModel: Readonly<Record<string, UsageBucket>>
  readonly recentRecords: readonly UsageRecord[]
  readonly updatedAt: number
}

export interface ApsisCoreInfraSnapshot {
  readonly runtime: ApsisRuntimeInfo
  readonly scheduler: SchedulerSnapshot
  readonly modelSlots: {
    readonly organizer: ModelSlotView
    readonly judge: ModelSlotView
  }
  readonly usage: UsageLedgerSnapshot
}

export type ApsisCoreInfraSseFrame =
  | { readonly type: 'baseline'; readonly snapshot: ApsisCoreInfraSnapshot }
  | { readonly type: 'changed'; readonly snapshot: ApsisCoreInfraSnapshot }

export interface CoreInfraEditableSettings {
  organizerModel: ModelRouteConfig
  judgeModel: ModelRouteConfig
  yieldCooldownMs: number
  maxConcurrentTasks: number
}
