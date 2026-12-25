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

export interface ApsisLastError {
  readonly at: number
  readonly where: string
  readonly message: string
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

export type AuxiliaryModelSlotId = 'auxiliary' | 'organizer' | 'judge'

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

export type BackgroundTaskVisibility = 'user' | 'internal'

export type BackgroundTaskPreemptPolicy = 'requeue' | 'cancel'

export type BackgroundTaskTerminalStatus =
  | 'completed'
  | 'cancelled'
  | 'stale_aborted'
  | 'failed'

export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
  | BackgroundTaskTerminalStatus

export interface BackgroundTaskSummary {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly scopeKey: string
  readonly expectedGeneration: number
  readonly priority: BackgroundTaskPriority
  /** Distinguishes user-facing background jobs from silent internal housekeeping/mutex tasks. @default 'user' */
  readonly visibility?: BackgroundTaskVisibility
  readonly preemptible: boolean
  readonly preemptCount: number
  readonly committed: boolean
  readonly enqueuedAt: number
  readonly startedAt?: number
}

export interface CompletedTaskRecord {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly scopeKey: string
  readonly expectedGeneration: number
  /** Distinguishes user-facing background jobs from silent internal housekeeping/mutex tasks. @default 'user' */
  readonly visibility?: BackgroundTaskVisibility
  readonly status: BackgroundTaskTerminalStatus
  readonly preemptCount: number
  readonly enqueuedAt: number
  readonly startedAt?: number
  readonly finishedAt: number
  readonly errorMessage?: string
}

export interface SchedulerSnapshot {
  readonly revision: number
  readonly foregroundBusy: boolean
  readonly yieldCooldownActive: boolean
  readonly maxConcurrent: number
  readonly yieldCooldownMs: number
  readonly runningTasks: readonly BackgroundTaskSummary[]
  readonly queuedTasks: readonly BackgroundTaskSummary[]
  readonly recentFinishedTasks: readonly CompletedTaskRecord[]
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

export type UsageBudgetClass = 'background' | 'foreground'

export type UsageBillingKind = 'api' | 'account_quota' | 'unpriced'

export type UsagePricingSource = 'custom' | 'catalog' | 'fallback'

export interface UsageRecord extends DisjointTokenBreakdown {
  readonly id: string
  readonly timestamp: number
  readonly category: string
  /** Budget classification: `'background'` shares the unattended daily Dreaming cap; `'foreground'` is tracked separately. */
  readonly budgetClass?: UsageBudgetClass
  readonly slot: AuxiliaryModelSlotId | 'custom'
  readonly provider: string
  readonly model: string
  readonly scopeKey?: string
  readonly durationMs: number
  readonly status: 'ok' | 'aborted' | 'error'
  /** Optional per-request surcharge in USD (e.g. web search fees). */
  readonly extraCostUsd?: number
  /** Billing classification for this call. */
  readonly billingKind?: UsageBillingKind
  /** Origin of the pricing rate applied to token cost (`'custom'`, `'catalog'`, or `'fallback'`). */
  readonly pricingSource?: UsagePricingSource
  /** Whether token cost itself was matched against a pricing rate (disjoint from `extraCostUsd`). */
  readonly tokenCostPriced?: boolean
  /** Estimated cost in USD when model matches pricing table (or explicit surcharge provided); `null` when unknown. */
  readonly estimatedCostUsd: number | null
}

export interface UsageBucket extends DisjointTokenBreakdown {
  readonly callCount: number
  readonly errorCount: number
  readonly abortedCount: number
  readonly estimatedCostUsd: number
  readonly unpricedCallCount: number
  readonly accountQuotaCallCount?: number
}

export interface UsageDailyModelBucket {
  readonly callCount: number
  readonly totalTokens: number
  readonly estimatedCostUsd: number
  readonly accountQuotaCallCount: number
  readonly unpricedCallCount: number
}

export interface UsageDailyActivity {
  readonly date: string // YYYY-MM-DD (local calendar date)
  readonly callCount: number
  readonly errorCount: number
  readonly abortedCount: number
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
  readonly estimatedCostUsd: number
  readonly accountQuotaCallCount: number
  readonly unpricedCallCount: number
  readonly byModel: Readonly<Record<string, UsageDailyModelBucket>>
  readonly byCategory?: Readonly<Record<string, UsageDailyModelBucket>>
}

export interface ApsisLspAutoHttpServerEntry {
  readonly id: string
  readonly providerId: string
  readonly status: string
  readonly command?: string
  readonly executable?: string
  readonly args?: readonly string[]
  readonly extensions: readonly string[]
  readonly reason?: string
}

export interface ApsisLspAutoHttpSnapshot {
  readonly enabled: boolean
  readonly settled: boolean
  readonly probeTimeoutMs: number
  readonly activeCount: number
  readonly servers: readonly ApsisLspAutoHttpServerEntry[]
}

export interface ApsisLspAutoSnapshotResponse {
  readonly available: boolean
  readonly snapshot: ApsisLspAutoHttpSnapshot | null
}

/**
 * Lightweight summary pushed over SSE (omits bulky `recentRecords` array; fetch records via paginated endpoint).
 */
export type UsageLedgerStorageHealth = 'ok' | 'unreadable' | 'corrupt'

export interface UsageLedgerSnapshot {
  readonly revision: number
  readonly totals: UsageBucket
  readonly byBudgetClass?: Readonly<{
    readonly background: UsageBucket
    readonly foreground: UsageBucket
  }>
  readonly byCategory: Readonly<Record<string, UsageBucket>>
  readonly byModel: Readonly<Record<string, UsageBucket>>
  readonly dailyActivity?: readonly UsageDailyActivity[]
  readonly recordCount: number
  readonly todayDate?: string
  /** Combined today tokens across background + foreground auxiliary calls. */
  readonly todayTokens?: number
  /** Today background tokens counted against `dailyTokenBudget` (e.g. Dreaming circuit breaker). */
  readonly todayBackgroundTokens?: number
  /** Today foreground auxiliary tokens (`web:grounding`, `group:router`, `group:compaction`, `agent:handoff`). */
  readonly todayForegroundTokens?: number
  readonly dailyTokenBudget?: number
  readonly dailyForegroundTokenBudget?: number
  /** Persisted ledger health: `'unreadable'` or `'corrupt'` indicates original file was preserved untouched and budget totals may be incomplete. */
  readonly storageHealth?: UsageLedgerStorageHealth
  /** True when historical usage could not be loaded cleanly and daily budget status is unknown/degraded. */
  readonly budgetUnknown?: boolean
  readonly storageError?: string
  readonly corruptBackupPath?: string
  readonly updatedAt: number
}

export interface UsageRecordsPage {
  readonly offset: number
  readonly limit: number
  readonly total: number
  readonly records: readonly UsageRecord[]
}

export type CompactionTriggerKind = 'pressure' | 'context-overflow' | 'model-switch' | 'manual'

export interface CompactionActivityEntry {
  readonly sessionId: string
  readonly trigger: CompactionTriggerKind
  readonly startedAt: number
}

export interface CompactionErrorEntry {
  readonly sessionId: string
  readonly trigger: CompactionTriggerKind
  readonly at: number
  readonly message: string
}

export interface CompactionConfigSnapshot {
  readonly autoThresholdRatio: number
  readonly defaultThresholdRatio: number
  readonly minThresholdRatio: number
  readonly maxThresholdRatio: number
  readonly activeSessions?: Readonly<Record<string, CompactionActivityEntry>>
  readonly lastErrors?: Readonly<Record<string, CompactionErrorEntry>>
}

export interface ApsisCoreInfraSnapshot {
  readonly feedbackRedaction?: import('./feedback-shared.js').FeedbackRedactionHints
  readonly feedbackEnvironment?: import('./feedback-shared.js').FeedbackEnvironment
  readonly revision: number
  readonly runtime: ApsisRuntimeInfo
  readonly scheduler: SchedulerSnapshot
  readonly modelSlots: {
    readonly revision: number
    readonly auxiliary: ModelSlotView
    readonly organizer: ModelSlotView
    readonly judge: ModelSlotView
  }
  readonly usage: UsageLedgerSnapshot
  readonly compaction?: CompactionConfigSnapshot
  readonly lastError: ApsisLastError | null
}

export interface MultiplexTopicEnvelope<T = unknown> {
  readonly revision: number
  readonly producerId?: string
  readonly data?: T
  readonly error?: string
}

export type MultiplexTopicAvailability = 'loading' | 'ready' | 'unavailable' | 'disconnected'

export type ApsisMultiplexSseFrame =
  | {
      readonly type: 'welcome'
      readonly instanceId?: string
      readonly topics: Readonly<Record<string, MultiplexTopicEnvelope>>
    }
  | {
      readonly type: 'topic'
      readonly instanceId?: string
      readonly producerId?: string
      readonly topic: string
      readonly revision: number
      readonly data?: unknown
      readonly error?: string
    }
  | {
      readonly type: 'topic-removed'
      readonly instanceId?: string
      readonly producerId?: string
      readonly topic: string
      readonly revision: number
    }

export interface CoreInfraEditableSettings {
  auxiliaryModel?: ModelRouteConfig
  organizerModel?: ModelRouteConfig
  judgeModel?: ModelRouteConfig
  yieldCooldownMs: number
  maxConcurrentTasks: number
  dailyBackgroundTokenBudget?: number
  dailyForegroundTokenBudget?: number
  autoCompactionThresholdRatio?: number
}

export type ApsisUiMode = 'apsis' | 'native'

export interface ApsisUiModeStatus {
  readonly ok: true
  readonly mode: ApsisUiMode
  readonly hotSwitchAvailable: boolean
  readonly overriddenByCliPatch: boolean
}

export interface ApsisUiModeSwitchResult {
  readonly mode: ApsisUiMode
  readonly requestedMode: ApsisUiMode
  readonly changed: boolean
  readonly hotSwitched: boolean
  readonly restartRequired: boolean
  readonly overriddenByCliPatch: boolean
  readonly warnings?: readonly string[]
}

export interface SetUiModeActionRequest {
  readonly action: 'setUiMode'
  readonly mode: ApsisUiMode
}
