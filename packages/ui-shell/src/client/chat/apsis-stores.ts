import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { ApsisShellLocaleKey } from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import {
  isInternalBackgroundTask,
  type ApsisBackgroundTaskVisibilityLike,
} from './background-task-policy.js'

export type { HostObservable } from '../shell/layout-store.js'

// ---------------------------------------------------------------------------
// Session ID normalization (`^s_` strip defense across Apsis backend stores)
// ---------------------------------------------------------------------------

const SESSION_PREFIX_RE = /^s_/

/**
 * Strips the leading `s_` prefix emitted by some DSH client call sites so keys
 * match the canonical IDs persisted by `@apsis-ai/memory` and `@apsis-ai/agent-profile`.
 */
export function normalizeApsisSessionId(sessionId: string | undefined | null): string {
  if (typeof sessionId !== 'string') return ''
  const trimmed = sessionId.trim()
  if (!trimmed) return ''
  return trimmed.replace(SESSION_PREFIX_RE, '')
}

/**
 * Looks up a session-keyed record defending against the `s_` prefix mismatch:
 * 1. Exact raw trimmed key
 * 2. Prefix-stripped normalized key (`sessionId.replace(/^s_/, '')`)
 * 3. Prefixed fallback (`s_${normalized}`) when the caller passed a bare ID
 */
export function lookupBySessionId<T>(
  map: Readonly<Record<string, T>> | undefined | null,
  sessionId: string | undefined | null,
): T | undefined {
  if (!map || typeof sessionId !== 'string') return undefined
  const raw = sessionId.trim()
  if (!raw) return undefined
  if (Object.prototype.hasOwnProperty.call(map, raw)) {
    return map[raw]
  }
  const normalized = normalizeApsisSessionId(raw)
  if (normalized && normalized !== raw && Object.prototype.hasOwnProperty.call(map, normalized)) {
    return map[normalized]
  }
  if (normalized && !raw.startsWith('s_')) {
    const prefixed = `s_${normalized}`
    if (Object.prototype.hasOwnProperty.call(map, prefixed)) {
      return map[prefixed]
    }
  }
  return undefined
}

/**
 * Checks whether a session ID list (e.g. `pendingDeleteSessionIds`) contains `sessionId`,
 * matching both raw and `^s_`-stripped forms.
 */
export function includesSessionId(
  list: readonly string[] | undefined | null,
  sessionId: string | undefined | null,
): boolean {
  if (!list || list.length === 0 || typeof sessionId !== 'string') return false
  const raw = sessionId.trim()
  if (!raw) return false
  const normalized = normalizeApsisSessionId(raw)
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const trimmedEntry = entry.trim()
    if (!trimmedEntry) continue
    if (trimmedEntry === raw || normalizeApsisSessionId(trimmedEntry) === normalized) {
      return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Defensive snapshot & client interfaces (zero runtime coupling to other plugins)
// ---------------------------------------------------------------------------

export interface ApsisLastErrorLike {
  readonly at: number
  readonly where: string
  readonly message: string
}

// -- @apsis-ai/core-infra ---------------------------------------------------

export interface ApsisBackgroundTaskSummaryLike {
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly scopeKey?: string
  readonly priority?: 'high' | 'normal' | 'low'
  readonly visibility?: ApsisBackgroundTaskVisibilityLike
  readonly enqueuedAt?: number
  readonly startedAt?: number
}

export type ApsisCompletedTaskStatus = 'completed' | 'cancelled' | 'stale_aborted' | 'failed'

export interface ApsisCompletedTaskRecordLike {
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly scopeKey?: string
  readonly visibility?: ApsisBackgroundTaskVisibilityLike
  readonly status: ApsisCompletedTaskStatus
  readonly enqueuedAt?: number
  readonly startedAt?: number
  readonly finishedAt: number
  readonly errorMessage?: string
}

export interface ApsisSchedulerStatsLike {
  readonly completedCount: number
  readonly preemptedCount: number
  readonly staleAbortedCount: number
  readonly cancelledCount: number
  readonly failedCount: number
}

export interface ApsisSchedulerSnapshotLike {
  readonly revision?: number
  readonly foregroundBusy: boolean
  readonly yieldCooldownActive: boolean
  readonly maxConcurrent?: number
  readonly yieldCooldownMs?: number
  readonly runningTasks: readonly ApsisBackgroundTaskSummaryLike[]
  readonly queuedTasks: readonly ApsisBackgroundTaskSummaryLike[]
  readonly recentFinishedTasks?: readonly ApsisCompletedTaskRecordLike[]
  readonly stats?: ApsisSchedulerStatsLike
}

export interface ApsisRuntimeInfoLike {
  readonly version?: string
  readonly profileName?: string
  readonly startedAt?: number
}

export interface ApsisModelRouteConfigLike {
  readonly provider: string
  readonly model: string
}

export interface ApsisResolvedModelRouteLike {
  readonly provider: string
  readonly model: string
  readonly source: 'configured' | 'explicit' | 'default_fallback'
}

export interface ApsisModelSlotViewLike {
  readonly slotId: 'auxiliary' | 'organizer' | 'judge'
  readonly configured: ApsisModelRouteConfigLike | null
  readonly effective: ApsisResolvedModelRouteLike | null
}

export interface ApsisModelSlotsSnapshotLike {
  readonly revision?: number
  readonly auxiliary?: ApsisModelSlotViewLike
  readonly organizer: ApsisModelSlotViewLike
  readonly judge: ApsisModelSlotViewLike
}

export type ApsisUsageBillingKind = 'api' | 'account_quota' | 'unpriced'
export type ApsisUsagePricingSource = 'custom' | 'catalog' | 'fallback'

export interface ApsisUsageBucketLike {
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly callCount: number
  readonly errorCount: number
  readonly abortedCount: number
  readonly estimatedCostUsd: number
  readonly accountQuotaCallCount?: number
  readonly unpricedCallCount: number
}

export interface ApsisUsageDailyModelBucketLike {
  readonly callCount: number
  readonly totalTokens: number
  readonly estimatedCostUsd: number
  readonly accountQuotaCallCount: number
  readonly unpricedCallCount: number
}

export interface ApsisUsageDailyActivityLike {
  readonly date: string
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
  readonly byModel: Readonly<Record<string, ApsisUsageDailyModelBucketLike>>
  readonly byCategory?: Readonly<Record<string, ApsisUsageDailyModelBucketLike>>
}

export interface ApsisUsageRecordLike {
  readonly id: string
  readonly timestamp: number
  readonly category: string
  readonly budgetClass?: 'background' | 'foreground'
  readonly slot: 'auxiliary' | 'organizer' | 'judge' | 'custom'
  readonly provider: string
  readonly model: string
  readonly scopeKey?: string
  readonly durationMs: number
  readonly status: 'ok' | 'aborted' | 'error'
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly estimatedCostUsd: number | null
  readonly extraCostUsd?: number
  readonly billingKind?: ApsisUsageBillingKind
  readonly pricingSource?: ApsisUsagePricingSource
  readonly tokenCostPriced?: boolean
}

export interface ApsisUsageLedgerSnapshotLike {
  readonly revision?: number
  readonly totals: ApsisUsageBucketLike
  readonly byBudgetClass?: Readonly<{
    readonly background: ApsisUsageBucketLike
    readonly foreground: ApsisUsageBucketLike
  }>
  readonly byCategory?: Readonly<Record<string, ApsisUsageBucketLike>>
  readonly byModel?: Readonly<Record<string, ApsisUsageBucketLike>>
  readonly dailyActivity?: readonly ApsisUsageDailyActivityLike[]
  readonly recordCount?: number
  readonly todayDate?: string
  readonly todayTokens?: number
  readonly todayBackgroundTokens?: number
  readonly todayForegroundTokens?: number
  readonly dailyTokenBudget?: number
  readonly dailyForegroundTokenBudget?: number
  readonly updatedAt?: number
}

export type ApsisCompactionTriggerKind = 'pressure' | 'context-overflow' | 'model-switch' | 'manual'

export interface ApsisCompactionActivityEntryLike {
  readonly sessionId: string
  readonly trigger: ApsisCompactionTriggerKind
  readonly startedAt: number
}

export interface ApsisCompactionErrorEntryLike {
  readonly sessionId: string
  readonly trigger: ApsisCompactionTriggerKind
  readonly at: number
  readonly message: string
}

export interface ApsisCompactionConfigSnapshotLike {
  readonly autoThresholdRatio?: number
  readonly defaultThresholdRatio?: number
  readonly minThresholdRatio?: number
  readonly maxThresholdRatio?: number
  readonly activeSessions?: Readonly<Record<string, ApsisCompactionActivityEntryLike>>
  readonly lastErrors?: Readonly<Record<string, ApsisCompactionErrorEntryLike>>
}

export interface ApsisCoreInfraSnapshotLike {
  readonly feedbackRedaction?: import('@apsis-ai/core-infra/feedback-shared').FeedbackRedactionHints
  readonly feedbackEnvironment?: import('@apsis-ai/core-infra/feedback-shared').FeedbackEnvironment
  readonly revision?: number
  readonly runtime?: ApsisRuntimeInfoLike
  readonly scheduler?: ApsisSchedulerSnapshotLike
  readonly modelSlots?: ApsisModelSlotsSnapshotLike
  readonly usage?: ApsisUsageLedgerSnapshotLike
  readonly compaction?: ApsisCompactionConfigSnapshotLike
  readonly lastError?: ApsisLastErrorLike | null
}

export type ApsisTopicAvailability = 'loading' | 'ready' | 'unavailable' | 'disconnected'

export interface ApsisCoreInfraClientLike {
  readonly store: HostObservable<ApsisCoreInfraSnapshotLike | null>
  topicStore?<T>(topic: string, fallbackSnapshotUrl?: string): HostObservable<T | null>
  refresh?(topic?: string): Promise<void>
  clearCompactionError?(sessionId: string): Promise<boolean | void>
  getInstanceId?(): string | null
  getTopicStatus?(topic: string): ApsisTopicAvailability
  subscribeTopicStatus?(topic: string, listener: () => void): () => void
  subscribeInstanceChange?(listener: (nextInstanceId: string) => void): () => void
  subscribeTopicReset?(topic: string, listener: () => void): () => void
}

// -- @apsis-ai/memory -------------------------------------------------------

export type ApsisSessionMemoryMode = 'write' | 'readonly' | 'incognito'

export type ApsisSessionMemoryModeReason = 'user' | 'fork_readonly' | 'group'

export type ApsisEffectiveMemoryModeReason = ApsisSessionMemoryModeReason | 'pending_delete'

export type ApsisAtomicItemCategory =
  | 'shared_facts'
  | 'facts_and_prefs'
  | 'experiences'
  | 'observations'
  | 'passersby'

export type ApsisRememberActionCategory =
  | 'facts_and_prefs'
  | 'experiences'
  | 'observations'
  | 'shared_facts'

export type ApsisMemorySourceKind = 'session' | 'import' | 'manual' | 'solo'

export type ApsisRecallMatchChannel = 'fts' | 'vector' | 'hybrid'

export interface ApsisDreamingProgressLike {
  readonly done: number
  readonly total: number
  readonly phase: string
}

export interface ApsisDreamingStatusLike {
  readonly state: 'idle' | 'queued' | 'running'
  readonly progress?: ApsisDreamingProgressLike
  readonly lastCompletedAt?: number
  readonly processedSessions?: number
  readonly updatedItemsCount?: number
}

export interface ApsisGrowthProposalSummaryLike {
  readonly id?: string
  readonly direction?: 'agent_to_user' | 'user_to_agent'
  readonly status?: 'pending' | 'accepted' | 'rejected' | string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly title?: string
  readonly summary?: string
  readonly evidenceSrc?: readonly string[]
  readonly userApproved?: boolean
  readonly agentApproved?: boolean
  readonly agentFeedback?: string
  readonly proposedContent?: string
  readonly targetRelPath?: string
  readonly resolvedTargetFilePath?: string
  readonly backupVersionId?: string
}

export interface ApsisPersonaVersionBackupSummaryLike {
  readonly versionId: string
  readonly proposalId: string
  readonly targetRelPath: string
  readonly createdAt: string
  readonly backupFilePath: string
}

export interface ApsisMemoryEmbeddingRuntimeStatusLike {
  readonly mode: 'local' | 'openai_compatible' | 'gemini' | 'disabled'
  readonly modelKey: string
  readonly state: 'disabled' | 'idle' | 'downloading' | 'ready' | 'failed'
  readonly downloadedBytes?: number
  readonly totalBytes?: number
  readonly errorMessage?: string
  readonly retryAfterMs?: number
  readonly vectorizedCount: number
  readonly sharedVectorizedCount?: number
  readonly privateVectorizedCount?: number
  readonly activeCount: number
  readonly coverageRatio: number
  readonly mixedModelKeys?: boolean
}

export interface ApsisMemoryIndexStatsLike {
  readonly agentId?: string
  readonly activeItemCount: number
  readonly invalidatedItemCount?: number
  readonly sharedFactCount?: number
  readonly indexedFileCount?: number
  readonly vectorizedItemCount?: number
  readonly embeddingModelKey?: string
  readonly lastIndexedAt?: number | null
}

export interface ApsisAgentMemoryViewLike {
  readonly revision?: number
  readonly agentId?: string
  readonly indexStats?: ApsisMemoryIndexStatsLike
  readonly embeddingStatus?: ApsisMemoryEmbeddingRuntimeStatusLike
  readonly handoffEntryCount?: number
  readonly lastHandoffSyncedAt?: number | null
  readonly dreaming?: ApsisDreamingStatusLike
  readonly soloAwaySummary?: string | null
  readonly pendingGrowthProposals?: readonly ApsisGrowthProposalSummaryLike[]
  readonly duplicateItemIds?: readonly string[]
}

export interface ApsisMemorySnapshotLike {
  readonly revision?: number
  readonly enabled?: boolean
  readonly autoDreamOnIdle?: boolean
  readonly firstEnabledAt?: number | null
  readonly defaultAgentId?: string
  readonly defaultSessionMemoryMode?: ApsisSessionMemoryMode
  readonly memoryRootDir?: string
  readonly externalIndexDir?: string
  readonly sharePublicFacts?: boolean
  readonly journalRolloverHour?: number
  readonly watcherActive?: boolean
  readonly sessionModes?: Readonly<Record<string, ApsisSessionMemoryMode>>
  readonly sessionModeReasons?: Readonly<Record<string, ApsisSessionMemoryModeReason>>
  readonly sessionAgents?: Readonly<Record<string, string>>
  readonly groupSessionIds?: readonly string[]
  readonly forkSessionIds?: readonly string[]
  readonly pendingDeleteSessionIds?: readonly string[]
  readonly agents?: Readonly<Record<string, ApsisAgentMemoryViewLike>>
  readonly diskAgentIds?: readonly string[]
  readonly conflictFiles?: readonly string[]
  readonly lastError?: ApsisLastErrorLike | null
}

export interface ApsisSessionMemoryItemLike {
  readonly itemId: string
  readonly text: string
  readonly category: string
  readonly src: readonly string[]
  readonly sinceDate?: string
  readonly supersedes?: string
  readonly invalidAt?: string | null
  readonly updatedAt?: number
  readonly source: 'remember' | 'dreaming' | 'quick_note'
}

export interface ApsisDeleteSessionPreviewLike {
  readonly sessionId: string
  readonly agentId: string
  readonly cascadedSessionIds: readonly string[]
  readonly affectedAgentIds: readonly string[]
  readonly isLive: boolean
}

export interface ApsisDeleteSessionResultLike {
  readonly sessionId: string
  readonly agentId: string
  readonly cascadedSessionIds: readonly string[]
  readonly deletedItemIds: readonly string[]
}

export interface ApsisForgetItemInputLike {
  readonly agentId?: string
  readonly sessionId?: string
  readonly reason?: string
  readonly scope?: 'agent' | 'shared'
  readonly expectedText?: string
}

export interface ApsisForgetItemResultLike {
  readonly found: boolean
  readonly itemId: string
  readonly agentId: string
  readonly tombstoneId?: string
  readonly removedFromRelPath?: string
  readonly refreshedDerivedPages: readonly string[]
}

export interface ApsisJournalEntryLike {
  readonly entryId: string
  readonly date: string
  readonly paragraphIndex: number
  readonly text: string
  readonly src: string
  readonly fileSha256: string
}

export interface ApsisJournalListOptionsLike {
  readonly agentId: string
  readonly offset?: number
  readonly limit?: number
}

export interface ApsisJournalListResultLike {
  readonly agentId: string
  readonly entries: readonly ApsisJournalEntryLike[]
  readonly total: number
  readonly hasMore: boolean
}

export interface ApsisJournalMutationLike {
  readonly agentId: string
  readonly entryId: string
  readonly expectedText: string
  readonly expectedFileSha256: string
}

export interface ApsisMemoryBrowserItemLike {
  readonly itemId: string
  readonly text: string
  readonly category: ApsisAtomicItemCategory | 'journal'
  readonly journalEntry?: ApsisJournalEntryLike
  readonly scope: 'agent' | 'shared'
  readonly agentId: string
  readonly fileRelPath: string
  readonly since: string
  readonly updatedAt?: number
  readonly invalidAt?: string
  readonly invalidReason?: string
  readonly supersedes?: string
  readonly archived: boolean
  readonly pinned: boolean
  readonly src: readonly string[]
  readonly proofCount: number
  readonly sourceKind: ApsisMemorySourceKind
  readonly fileMtimeMs: number
  readonly fileSha256?: string
}

export interface ApsisListMemoryItemsOptionsLike {
  readonly agentId?: string
  readonly scope?: 'agent' | 'shared'
  readonly category?: ApsisAtomicItemCategory
  readonly includeInvalidated?: boolean
  readonly includeArchived?: boolean
  readonly offset?: number
  readonly limit?: number
}

export interface ApsisListMemoryItemsResultLike {
  readonly agentId: string
  readonly scope: 'agent' | 'shared'
  readonly items: readonly ApsisMemoryBrowserItemLike[]
  readonly total: number
  readonly hasMore: boolean
}

export interface ApsisSearchMemoryItemsOptionsLike {
  readonly query: string
  readonly agentId?: string
  readonly scope?: 'all' | 'agent' | 'shared'
  readonly limit?: number
  readonly includeShared?: boolean
  readonly includeInvalidated?: boolean
  readonly bypassGreetingShortCircuit?: boolean
}

export interface ApsisMemorySearchHitLike extends ApsisMemoryBrowserItemLike {
  readonly textPreview: string
  readonly score: number
  readonly channel: ApsisRecallMatchChannel | 'substring'
}

export interface ApsisMemorySearchResultLike {
  readonly agentId: string
  readonly query: string
  readonly hits: readonly ApsisMemorySearchHitLike[]
  readonly total: number
  readonly timedOut: boolean
  readonly shortCircuitedGreeting: boolean
  readonly elapsedMs: number
}

export interface ApsisRememberActionOptionsLike {
  readonly text: string
  readonly category?: ApsisRememberActionCategory
  readonly agentId?: string
  readonly supersedesItemId?: string
  readonly pinned?: boolean
}

export interface ApsisRememberItemResultLike {
  readonly saved: boolean
  readonly itemId?: string
  readonly category?: ApsisRememberActionCategory
  readonly src?: string
  readonly fileRelPath?: string
  readonly supersededItemId?: string
  readonly deduplicated?: boolean
  readonly redactedSecrets?: number
  readonly blockedByMode?: string
  readonly rejectedReason?:
    | 'empty'
    | 'secret_only'
    | 'blocked_by_tombstone'
    | 'supersede_target_not_found'
  readonly hint?: string
}

export interface ApsisUpdateMemoryItemOptionsLike {
  readonly itemId: string
  readonly text: string
  readonly agentId?: string
  readonly scope?: 'agent' | 'shared'
  readonly expectedFileMtimeMs?: number
  readonly expectedFileSha256?: string
  readonly pinned?: boolean
}

export type ApsisUpdateMemoryItemInputLike = ApsisUpdateMemoryItemOptionsLike

export interface ApsisUpdateMemoryItemResultLike {
  readonly item: ApsisMemoryBrowserItemLike
  readonly redactedSecrets?: number
  readonly derivedRefreshDegraded?: boolean
}

export type ApsisMemoryFileKind =
  | 'core'
  | 'handoff'
  | 'cognition'
  | 'journal'
  | 'items'
  | 'archive'
  | 'inbox'
  | 'tombstone'
  | 'shared'
  | 'conflict'

export interface ApsisMemoryFileEntryLike {
  readonly relPath: string
  readonly kind: ApsisMemoryFileKind
  readonly exists: boolean
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export interface ApsisListMemoryFilesResultLike {
  readonly agentId: string
  readonly files: readonly ApsisMemoryFileEntryLike[]
}

export interface ApsisMemoryFileReadResultLike {
  readonly relPath: string
  readonly content: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly truncated: boolean
}

export interface ApsisMemoryTombstoneEntryLike {
  readonly tombstoneId: string
  readonly itemId?: string
  readonly srcAnchors: readonly string[]
  readonly tokenFingerprint: readonly string[]
  readonly createdAt: string
  readonly reason?: string
  readonly scope: 'agent' | 'shared'
}

export interface ApsisListTombstonesOptionsLike {
  readonly agentId?: string
  readonly scope?: 'agent' | 'shared'
  readonly limit?: number
}

export interface ApsisListTombstonesResultLike {
  readonly agentId: string
  readonly scope: 'agent' | 'shared'
  readonly entries: readonly ApsisMemoryTombstoneEntryLike[]
  readonly total: number
}

export interface ApsisListGrowthProposalsOptionsLike {
  readonly agentId?: string
  readonly status?: 'all' | 'pending' | 'accepted' | 'rejected'
}

export interface ApsisHistoricalSessionPreviewItemLike {
  readonly sessionId: string
  readonly title?: string
  readonly updatedAt?: number
  readonly turnCount: number
  readonly estimatedInputTokens: number
}

export interface ApsisPreviewHistoricalSessionsOptionsLike {
  readonly agentId?: string
  readonly cursor?: string
  readonly limit?: number
}

export interface ApsisHistoricalSessionsPreviewLike {
  readonly agentId: string
  readonly sessionIds: readonly string[]
  readonly sessionCount: number
  readonly totalTurns: number
  readonly estimatedInputTokens: number
  readonly items: readonly ApsisHistoricalSessionPreviewItemLike[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export type ApsisMemoryTraceEventKind = 'recall' | 'dreaming' | 'governance' | 'error'

export interface ApsisMemoryTraceEntryLike {
  readonly ts: string
  readonly kind: ApsisMemoryTraceEventKind
  readonly agentId?: string
  readonly sessionId?: string
  readonly action?: string
  readonly outcome?: string
  readonly queryPreview?: string
  readonly elapsedMs?: number
  readonly details?: Readonly<Record<string, unknown>>
}

export interface ApsisReadDiagnosticTracesOptionsLike {
  readonly agentId?: string
  readonly sessionId?: string
  readonly kind?: ApsisMemoryTraceEventKind
  readonly limit?: number
}

export interface ApsisExportMemoryBundleInputLike {
  readonly agentId?: string
  readonly destinationDir: string
  readonly overwrite?: boolean
}

export interface ApsisExportMemoryBundleResultLike {
  readonly exportedFiles: readonly string[]
  readonly destinationDir: string
}

export interface ApsisImportMemoryBundleInputLike {
  readonly agentId?: string
  readonly sourceBundleDir: string
  readonly sourceAgentId?: string
  readonly mode?: 'merge' | 'replace'
  readonly includeShared?: boolean
}

export interface ApsisImportMemoryBundleResultLike {
  readonly importedFiles: readonly string[]
  readonly snapshotDir: string | null
  readonly modeUsed: 'merge' | 'replace'
}

export type ApsisOpeningMemoryStatus =
  | 'disabled'
  | 'incognito'
  | 'group_ephemeral'
  | 'committed'
  | 'preview'

export interface ApsisSessionOpeningMemoryLike {
  readonly sessionId: string
  readonly agentId: string
  readonly status: ApsisOpeningMemoryStatus
  readonly mode: ApsisSessionMemoryMode
  readonly modeReason?: 'user' | 'fork_readonly' | 'group'
  readonly sharePublicFacts: boolean
  readonly coreMarkdown: string
  readonly coreLineCount: number
  readonly sharedFacts: readonly string[]
  readonly handoffEntries: readonly string[]
  readonly soloAwaySummary: string | null
  readonly recentJournal?: { readonly date: string; readonly text: string } | null
}

export interface ApsisMemoryClientLike {
  readonly store: HostObservable<ApsisMemorySnapshotLike | null>
  refresh?(): Promise<void>
  invokeAction?<R = unknown>(
    request: Readonly<Record<string, unknown>>,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R>
  setSessionMode?(sessionId: string, mode: ApsisSessionMemoryMode): Promise<void>
  bindSessionToAgent?(sessionId: string, agentId: string): Promise<void>
  listSessionItems?(
    sessionId: string,
    options?: { readonly agentId?: string; readonly includeInvalidated?: boolean },
  ): Promise<readonly ApsisSessionMemoryItemLike[]>
  getSessionOpeningMemory?(
    sessionId: string,
    options?: { readonly agentId?: string },
  ): Promise<ApsisSessionOpeningMemoryLike>
  forgetItem?(
    itemId: string,
    options?: ApsisForgetItemInputLike,
  ): Promise<ApsisForgetItemResultLike | unknown>
  previewDeleteSession?(
    sessionId: string,
    agentId?: string,
  ): Promise<ApsisDeleteSessionPreviewLike>
  deleteSession?(
    sessionId: string,
    options?:
      | string
      | {
          readonly agentId?: string
          readonly forbidLive?: boolean
          readonly activeSessionId?: string
          readonly preserveMemory?: boolean
          readonly expectedOwnerAgentId?: string
          readonly disallowGroup?: boolean
        },
  ): Promise<ApsisDeleteSessionResultLike>
  listJournalEntries?(opts: ApsisJournalListOptionsLike): Promise<ApsisJournalListResultLike>
  updateJournalEntry?(opts: ApsisJournalMutationLike & { text: string }): Promise<ApsisJournalEntryLike>
  deleteJournalEntry?(opts: ApsisJournalMutationLike): Promise<{ deleted: boolean }>
  listMemoryItems?(options?: ApsisListMemoryItemsOptionsLike): Promise<ApsisListMemoryItemsResultLike>
  searchMemory?(options: ApsisSearchMemoryItemsOptionsLike): Promise<ApsisMemorySearchResultLike>
  rememberItem?(options: ApsisRememberActionOptionsLike): Promise<ApsisRememberItemResultLike>
  updateMemoryItem?(
    options: ApsisUpdateMemoryItemOptionsLike,
  ): Promise<ApsisUpdateMemoryItemResultLike>
  listMemoryFiles?(agentId?: string): Promise<ApsisListMemoryFilesResultLike>
  readMemoryFile?(relPath: string, agentId?: string): Promise<ApsisMemoryFileReadResultLike>
  listTombstones?(options?: ApsisListTombstonesOptionsLike): Promise<ApsisListTombstonesResultLike>
  listGrowthProposals?(
    options?: string | ApsisListGrowthProposalsOptionsLike,
  ): Promise<readonly ApsisGrowthProposalSummaryLike[]>
  reviewGrowthProposal?(
    proposalId: string,
    options: {
      readonly agentId?: string
      readonly sessionId?: string
      readonly decision: 'accept' | 'reject'
      readonly feedback?: string
      readonly targetRelPath?: string
    },
  ): Promise<{ readonly proposal: ApsisGrowthProposalSummaryLike; readonly applied: boolean }>
  listPersonaVersions?(agentId?: string): Promise<readonly ApsisPersonaVersionBackupSummaryLike[]>
  rollbackPersonaVersion?(
    versionId: string,
    agentId?: string,
  ): Promise<ApsisPersonaVersionBackupSummaryLike>
  runDreaming?(agentId?: string): Promise<unknown>
  clearLastError?(): Promise<{ readonly cleared: boolean }>
  previewHistoricalSessions?(
    options?: string | ApsisPreviewHistoricalSessionsOptionsLike,
  ): Promise<ApsisHistoricalSessionsPreviewLike>
  consolidateHistoricalSessions?(options?: {
    readonly agentId?: string
    readonly sessionIds?: readonly string[]
    readonly maxSessions?: number
  }): Promise<unknown>
  readDiagnosticTraces?(
    options?: ApsisReadDiagnosticTracesOptionsLike,
  ): Promise<readonly ApsisMemoryTraceEntryLike[]>
  exportBundle?(
    options: ApsisExportMemoryBundleInputLike,
  ): Promise<ApsisExportMemoryBundleResultLike>
  importBundle?(
    options: ApsisImportMemoryBundleInputLike,
  ): Promise<ApsisImportMemoryBundleResultLike>
}

// -- @apsis-ai/agent-profile ------------------------------------------------

export type ApsisSessionModeKind = 'chat' | 'task' | 'creator' | 'custom' | 'legacy'

export type ApsisAgentDefaultMode = 'chat' | 'task'

export type ApsisPersonaStatusState = 'ready' | 'empty' | 'cached_fallback' | 'missing_empty'

export interface ApsisPersonaStatusLike {
  readonly state: ApsisPersonaStatusState
  readonly targetFilePath: string
  readonly charCount: number
  readonly contentSha256?: string
  readonly warning?: string
  readonly lastSyncedAt?: string
}

export interface ApsisPersonaSourceLike {
  readonly kind: 'managed' | 'external'
  readonly relPath?: string
  readonly filePath?: string
}

export type ApsisPersonaSourceConfigLike =
  | { readonly kind: 'managed'; readonly relPath: string }
  | { readonly kind: 'external'; readonly filePath: string }

export interface ApsisSkillFilterLike {
  readonly chatAllowedSkills?: readonly string[]
  readonly blockedSkills?: readonly string[]
}

export type ApsisAllowedAvatarMimeType = 'image/png' | 'image/jpeg' | 'image/webp'

export interface ApsisUploadAgentAvatarInputLike {
  readonly agentId: string
  readonly mimeType: ApsisAllowedAvatarMimeType
  readonly dataBase64: string
}

export interface ApsisAgentProfileSummaryLike {
  readonly agentId: string
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor?: string
  readonly bio?: string
  readonly homeGreeting?: string
  readonly defaultMode?: ApsisAgentDefaultMode
  readonly defaultWorkspace?: string
  readonly personaSource?: ApsisPersonaSourceLike
  readonly personaStatus?: ApsisPersonaStatusLike | string
  readonly primaryModel?: { readonly provider: string; readonly model: string } | null
  readonly skillFilter?: ApsisSkillFilterLike | null
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface ApsisUploadAgentAvatarResultLike {
  readonly avatar: string
  readonly profile: ApsisAgentProfileSummaryLike
}

export interface ApsisUserPersonaRecordLike {
  readonly personaId: string
  readonly displayName: string
  readonly bio: string
  readonly avatar?: string
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface ApsisCreateUserPersonaInputLike {
  readonly personaId?: string
  readonly displayName: string
  readonly bio?: string
  readonly avatar?: string | null
}

export interface ApsisUpdateUserPersonaInputLike {
  readonly displayName?: string
  readonly bio?: string
  readonly avatar?: string | null
}

export interface ApsisUploadUserPersonaAvatarInputLike {
  readonly personaId: string
  readonly mimeType: ApsisAllowedAvatarMimeType
  readonly dataBase64: string
}

export interface ApsisUploadUserPersonaAvatarResultLike {
  readonly avatar: string
  readonly persona: ApsisUserPersonaRecordLike
}

export interface ApsisPersonaReadResultLike {
  readonly agentId: string
  readonly content: string
  readonly source: ApsisPersonaSourceLike
  readonly status: ApsisPersonaStatusLike
}

export interface ApsisGetAgentProfileResultLike {
  readonly profile: ApsisAgentProfileSummaryLike
  readonly personaContent?: string
}

export interface ApsisCreateAgentProfileInputLike {
  readonly agentId?: string
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor?: string
  readonly bio?: string
  readonly homeGreeting?: string | null
  readonly personaSource?: ApsisPersonaSourceConfigLike
  readonly initialPersonaContent?: string
  readonly primaryModel?: ApsisModelRouteConfigLike | null
  readonly defaultWorkspace?: string | null
  readonly defaultMode?: ApsisAgentDefaultMode
  readonly skillFilter?: ApsisSkillFilterLike
}

export interface ApsisUpdateAgentProfileInputLike {
  readonly displayName?: string
  readonly avatar?: string | null
  readonly accentColor?: string
  readonly bio?: string
  readonly homeGreeting?: string | null
  readonly personaSource?: ApsisPersonaSourceConfigLike
  readonly primaryModel?: ApsisModelRouteConfigLike | null
  readonly defaultWorkspace?: string | null
  readonly defaultMode?: ApsisAgentDefaultMode
  readonly skillFilter?: ApsisSkillFilterLike | null
}

export type ApsisManagedPersonaVersionReason = 'manual_edit' | 'unlink_copy' | 'rollback_before'

export interface ApsisManagedPersonaVersionSummaryLike {
  readonly versionId: string
  readonly agentId: string
  readonly createdAt: number
  readonly reason: ApsisManagedPersonaVersionReason
  readonly charCount: number
  readonly preview: string
}

export interface ApsisManagedPersonaVersionDetailLike {
  readonly version: ApsisManagedPersonaVersionSummaryLike
  readonly content: string
}

export interface ApsisRollbackManagedPersonaVersionResultLike {
  readonly version: ApsisManagedPersonaVersionSummaryLike
  readonly persona: ApsisPersonaReadResultLike
}

export interface ApsisTurnVersionEntryLike {
  readonly version: number
  readonly replacedAt: string
  readonly startSeq: number
  readonly endSeq: number
  readonly assistantText: string
  readonly editedPrompt?: boolean
  readonly promptText?: string
  readonly previousPromptText?: string
  readonly rootUserSeq?: number
  readonly rootUserMessageId?: string
}

export interface ApsisTurnVersionsListResultLike {
  readonly versions: readonly ApsisTurnVersionEntryLike[]
  readonly supersededTurns?: readonly number[]
  readonly lastTurnHasTools?: boolean
}

export interface ApsisEditedPromptEntryLike {
  readonly rootSeq: number
  readonly rootMessageId?: string
  readonly currentSeq: number
  readonly text: string
  readonly editedAt?: string
}

export interface ApsisEditUserPromptResultLike {
  readonly mode: 'replace' | 'fork'
  readonly sessionId: string
  readonly targetSessionId: string
  readonly startSeq?: number
  readonly endSeq?: number
  readonly forkedFromSeq?: number | null
  readonly editedPrompt?: ApsisEditedPromptEntryLike
  readonly supersededTurns?: readonly number[]
  readonly lastTurnHasTools?: boolean
  readonly previousVersions?: readonly ApsisTurnVersionEntryLike[]
}

export interface ApsisActivateTurnVersionResultLike {
  readonly sessionId: string
  readonly activatedVersion: number
  readonly activatedTurn?: number
  readonly startSeq: number
  readonly endSeq: number
  readonly supersededTurns: readonly number[]
  readonly lastTurnHasTools: boolean
  readonly previousVersions: readonly ApsisTurnVersionEntryLike[]
  readonly editedPrompts?: readonly ApsisEditedPromptEntryLike[]
}

export interface ApsisRegenerateLastTurnResultLike {
  readonly sessionId: string
  readonly startSeq: number
  readonly endSeq: number
  readonly versionIndex: number
  readonly totalVersions: number
  readonly supersededRange: { readonly startSeq: number; readonly endSeq: number }
  readonly previousVersions: readonly ApsisTurnVersionEntryLike[]
}

export interface ApsisSessionAgentModeViewLike {
  readonly sessionId: string
  readonly agentId: string
  readonly presetId: string | null
  readonly modeKind: ApsisSessionModeKind
  readonly locked: boolean
  readonly planModeActive?: boolean
  readonly planModePending?: boolean
  readonly handoffFromSessionId?: string
  readonly handoffSummary?: string
  readonly handoffNote?: string
  readonly handoffCreatedAt?: string
}

export interface ApsisModePresetViewLike {
  readonly presetId: string
  readonly modeKind: ApsisSessionModeKind
  readonly name?: string
  readonly description?: string
  readonly isDefault?: boolean
  readonly broken?: string
}

export interface ApsisOrphanAgentMemorySummaryLike {
  readonly agentId: string
  readonly displayName: string
  readonly accentColor?: string
  readonly bio?: string
  readonly hasArchivedProfile: boolean
  readonly hasManagedSoul: boolean
  readonly archivedAt: string | null
  readonly hasMemoryDir: boolean
  readonly hasSqliteIndex: boolean
  readonly restorable?: boolean
  readonly activeItemCount: number
  readonly invalidatedItemCount: number
  readonly journalCount: number
  readonly fileCount: number
  readonly totalBytes: number
  readonly lastUpdatedAt: number | null
}

export interface ApsisDeleteAgentProfileOptionsLike {
  readonly purgeMemory?: boolean
  readonly expectedUpdatedAt?: string
}

export interface ApsisPreflightDeleteAgentProfileResultLike {
  readonly agentId: string
  readonly expectedUpdatedAt: string
  readonly purgeMemory: boolean
}

export interface ApsisDeleteAgentProfileResultLike {
  readonly deletedAgentId: string
  readonly activeAgentId: string
  readonly memoryPurged?: boolean
  readonly agentDirRemoved?: boolean
  readonly memoryPurgeError?: string
  readonly agentDirPurgeError?: string
}

export interface ApsisRestoreOrphanAgentResultLike {
  readonly profile: ApsisAgentProfileSummaryLike
  readonly restoredFromSnapshot: boolean
  readonly preservedSoul: boolean
}

export interface ApsisPurgeOrphanAgentResultLike {
  readonly agentId: string
  readonly memoryDirRemoved: boolean
  readonly sqliteIndexRemoved: boolean
  readonly agentDirRemoved: boolean
}

export interface ApsisAgentProfileSnapshotLike {
  readonly revision?: number
  readonly defaultAgentId?: string
  readonly activeAgentId?: string
  readonly profiles?: readonly ApsisAgentProfileSummaryLike[]
  readonly orphanAgents?: readonly ApsisOrphanAgentMemorySummaryLike[]
  readonly activeUserPersonaId?: string | null
  readonly userPersonas?: readonly ApsisUserPersonaRecordLike[]
  readonly availablePresets?: readonly ApsisModePresetViewLike[]
  readonly sessions?: Readonly<Record<string, ApsisSessionAgentModeViewLike>>
  readonly lastError?: ApsisLastErrorLike | null
}

export interface ApsisAgentProfileClientLike {
  readonly store: HostObservable<ApsisAgentProfileSnapshotLike | null>
  refresh?(): Promise<void>
  invokeAction?<R = unknown>(
    request: Readonly<Record<string, unknown>>,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R>
  listProfiles?(): Promise<readonly ApsisAgentProfileSummaryLike[]>
  getProfile?(
    agentId: string,
    options?: { readonly includePersonaContent?: boolean },
  ): Promise<ApsisGetAgentProfileResultLike>
  createProfile?(input: ApsisCreateAgentProfileInputLike): Promise<ApsisAgentProfileSummaryLike>
  updateProfile?(
    agentId: string,
    patch: ApsisUpdateAgentProfileInputLike,
  ): Promise<ApsisAgentProfileSummaryLike>
  preflightDeleteProfile?(
    agentId: string,
    options?: { readonly purgeMemory?: boolean },
  ): Promise<ApsisPreflightDeleteAgentProfileResultLike>
  deleteProfile?(
    agentId: string,
    options?: ApsisDeleteAgentProfileOptionsLike,
  ): Promise<ApsisDeleteAgentProfileResultLike>
  listOrphanAgents?(): Promise<readonly ApsisOrphanAgentMemorySummaryLike[]>
  restoreOrphanAgent?(agentId: string): Promise<ApsisRestoreOrphanAgentResultLike>
  purgeOrphanAgent?(agentId: string): Promise<ApsisPurgeOrphanAgentResultLike>
  setActiveAgent?(agentId: string): Promise<unknown>
  reorderProfiles?(
    agentIds: readonly string[],
    options?: { readonly expectedOrder?: readonly string[] },
  ): Promise<{
    readonly agentIds: readonly string[]
    readonly profiles?: readonly ApsisAgentProfileSummaryLike[]
  }>
  uploadAvatar?(input: ApsisUploadAgentAvatarInputLike): Promise<ApsisUploadAgentAvatarResultLike>
  listUserPersonas?(): Promise<{
    readonly activeUserPersonaId: string | null
    readonly userPersonas: readonly ApsisUserPersonaRecordLike[]
  }>
  createUserPersona?(input: ApsisCreateUserPersonaInputLike): Promise<ApsisUserPersonaRecordLike>
  updateUserPersona?(
    personaId: string,
    patch: ApsisUpdateUserPersonaInputLike,
  ): Promise<ApsisUserPersonaRecordLike>
  deleteUserPersona?(personaId: string): Promise<{
    readonly deletedPersonaId: string
    readonly activeUserPersonaId: string | null
  }>
  setActiveUserPersona?(
    personaId: string | null,
  ): Promise<{ readonly activeUserPersonaId: string | null }>
  uploadUserAvatar?(
    input: ApsisUploadUserPersonaAvatarInputLike,
  ): Promise<ApsisUploadUserPersonaAvatarResultLike>
  writeManagedPersona?(
    agentId: string,
    content: string,
    options?: { readonly expectedBaseSha256?: string },
  ): Promise<ApsisPersonaReadResultLike>
  linkExternalPersona?(agentId: string, filePath: string): Promise<ApsisPersonaReadResultLike>
  unlinkExternalPersona?(
    agentId: string,
    copyCachedToManaged?: boolean,
  ): Promise<ApsisPersonaReadResultLike>
  refreshExternalPersona?(agentId: string): Promise<ApsisPersonaReadResultLike>
  listPersonaVersions?(agentId: string): Promise<readonly ApsisManagedPersonaVersionSummaryLike[]>
  getPersonaVersion?(
    agentId: string,
    versionId: string,
  ): Promise<ApsisManagedPersonaVersionDetailLike>
  rollbackPersonaVersion?(
    agentId: string,
    versionId: string,
  ): Promise<ApsisRollbackManagedPersonaVersionResultLike>
  bindSession?(sessionId: string, agentId: string, preservePreset?: boolean): Promise<unknown>
  selectSessionMode?(sessionId: string, mode: string): Promise<unknown>
  handoffToTask?(options: {
    readonly fromSessionId: string
    readonly summary?: string
    readonly note?: string
    readonly cwd?: string
  }): Promise<unknown>
  regenerateLastTurn?(sessionId: string): Promise<ApsisRegenerateLastTurnResultLike>
  editUserPrompt?(
    sessionId: string,
    input: {
      readonly text: string
      readonly targetSeq?: number
      readonly targetMessageId?: string
      readonly expectedCurrentSeq?: number
      readonly forceFork?: boolean
    },
  ): Promise<ApsisEditUserPromptResultLike>
  activateTurnVersion?(
    sessionId: string,
    input: { readonly targetVersion: number },
  ): Promise<ApsisActivateTurnVersionResultLike>
  listTurnVersions?(
    sessionId: string,
  ): Promise<readonly ApsisTurnVersionEntryLike[] | ApsisTurnVersionsListResultLike>
}

// -- @apsis-ai/web-providers ------------------------------------------------

export type ApsisWebRouteResolutionKind =
  | 'deepseek-native'
  | 'model-grounding'
  | 'third-party'
  | 'explicit-provider'
  | 'disabled'
  | 'unconfigured'

export interface ApsisWebRouteResolutionLike {
  readonly requestedProvider?: string
  readonly llmProvider?: string
  readonly resolvedProviderId: string | null
  readonly kind: ApsisWebRouteResolutionKind
  readonly reason: string
}

export interface ApsisRecentWebSearchEventLike {
  readonly timestamp: number
  readonly queryPreview: string
  readonly llmProvider?: string
  readonly resolvedProviderId: string
  readonly kind: ApsisWebRouteResolutionKind
  readonly sourceCount: number
  readonly hasSynthesizedContent: boolean
  readonly durationMs: number
  readonly status: 'ok' | 'aborted' | 'error'
  readonly errorMessage?: string
}

export interface ApsisWebSearchTestResultLike {
  readonly providerId: string
  readonly resolvedProviderId: string | null
  readonly sourceCount: number
  readonly hasContent: boolean
  readonly durationMs: number
  readonly sampleUrls: readonly string[]
}

export interface ApsisWebProviderStatusLike {
  readonly id: string
  readonly kind?: string
  readonly title?: string
  readonly enabled: boolean
  readonly configured: boolean
  readonly ready: boolean
  readonly credentialRef?: string
  readonly endpoint?: string
  readonly model?: string
  readonly note?: string
}

export interface ApsisWebProvidersSnapshotLike {
  readonly revision?: number
  readonly enableWebSearch: boolean
  readonly preferNativeModelSearch?: boolean
  readonly allowDeepSeekCrossModelSearch?: boolean
  readonly deepseekApiKeyConfigured?: boolean
  readonly deepseekCrossModelEligible?: boolean
  readonly fallbackThirdPartyProvider?:
    | 'auto'
    | 'deepseek-search-api'
    | 'bocha'
    | 'tavily'
    | 'brave'
    | 'searxng'
  readonly activeWebSearchProvider?: string
  readonly activeWebFetchProvider?: string
  readonly fetchHealthy: boolean
  readonly providers?: readonly ApsisWebProviderStatusLike[]
  readonly currentRoute?: ApsisWebRouteResolutionLike
  readonly lastSearch?: ApsisRecentWebSearchEventLike | null
  readonly recentSearches?: readonly ApsisRecentWebSearchEventLike[]
  readonly lastError?: ApsisLastErrorLike | null
}

export interface ApsisWebProvidersClientLike {
  readonly store: HostObservable<ApsisWebProvidersSnapshotLike | null>
  refresh?(): Promise<void>
  setCredential?(ref: string, value: string): Promise<void>
  unsetCredential?(ref: string): Promise<void>
  probeRoute?(llmProvider?: string): Promise<ApsisWebRouteResolutionLike>
  testSearch?(options?: {
    readonly providerId?: string
    readonly query?: string
    readonly llmProvider?: string
  }): Promise<ApsisWebSearchTestResultLike>
}

// -- @apsis-ai/group-chat (optional Lounge group chat & live relay) ---------

export type ApsisGroupRoutingMode = 'mention_and_judge' | 'mention_only' | 'round_robin'

export type ApsisGroupSessionLoadState = 'loaded' | 'indexed'

export type ApsisGroupMemoryMode = 'readonly' | 'incognito'

export type GroupRelayPhase = 'idle' | 'recalling' | 'thinking' | 'speaking' | 'compacting'

export interface ApsisGroupRecallSummaryBadgeLike {
  readonly itemId: string
  readonly sinceDate?: string
  readonly sourceKind: string
  /** Optional safe, human-readable summary excerpt for UI recall disclosure. */
  readonly summary?: string
}

export interface ApsisGroupMemberInfoLike {
  readonly agentId: string
  readonly displayName: string
  readonly bio: string
  readonly accentColor: string
  readonly avatar?: string
  readonly primaryModel?: { readonly provider: string; readonly model: string }
}

export interface ApsisGroupRelayLiveStateLike {
  readonly phase?: GroupRelayPhase
  readonly thinkingAgentId?: string | null
  readonly activeSpeakerName?: string | null
  readonly activeAttemptId?: string | null
  readonly queuedAgentIds?: readonly string[]
  readonly pendingUserQueueSize?: number
  readonly remainingRelayHops?: number
  readonly interruptedByUser?: boolean
  readonly activeTurn?: number
  readonly currentRelayHop?: number
  readonly lastSpeakerAgentId?: string | null
  /** Authoritative list of queued/in-flight retry target messageIds (explicit `[]` when idle). */
  readonly pendingRetryMessageIds?: readonly string[]
}

export interface ApsisGroupSpeakerAttributionLike {
  readonly messageId: string
  readonly turn: number
  readonly agentId: string
  readonly displayName: string
  readonly relayHop: number
  readonly provider?: string
  readonly model?: string
  readonly accentColor?: string
  readonly avatar?: string
  readonly recallSummary?: readonly ApsisGroupRecallSummaryBadgeLike[]
  readonly error?: { readonly code: string; readonly message: string }
  readonly retryOfMessageId?: string
}

export interface ApsisGroupTimelineAttachmentLike {
  readonly id?: string
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes?: number
  readonly previewUrl?: string
  readonly textPreview?: string
}

export interface ApsisGroupTimelineMessageLike {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'compaction'
  readonly text: string
  readonly reasoning?: string
  readonly attachments?: readonly ApsisGroupTimelineAttachmentLike[]
  readonly createdAt: string | number
  readonly interrupted?: boolean
  /** Historical human display name recorded when a `role: 'user'` message was sent. */
  readonly senderDisplayName?: string
  readonly speaker?: ApsisGroupSpeakerAttributionLike
}

export interface ApsisGroupSessionViewLike {
  readonly sessionId: string
  readonly groupId?: string
  readonly title?: string
  readonly topic?: string
  readonly state?: ApsisGroupSessionLoadState
  readonly memberAgentIds?: readonly string[]
  readonly members?: readonly ApsisGroupMemberInfoLike[]
  readonly maxRelayHops?: number
  readonly routingMode?: ApsisGroupRoutingMode
  readonly memoryMode?: ApsisGroupMemoryMode
  readonly memoryModeLocked?: boolean
  readonly hideHumanIdentity?: boolean
  readonly humanBio?: string
  readonly userPersonaId?: string
  readonly effectiveHumanDisplayName?: string
  readonly effectiveHumanBio?: string
  readonly effectiveHumanAvatar?: string
  readonly resolvedUserPersonaId?: string | null
  readonly userPersonaMissing?: boolean
  readonly presetId?: 'apsis-chat' | string
  readonly relay?: ApsisGroupRelayLiveStateLike | null
  readonly speakerByMessageId?: Readonly<Record<string, ApsisGroupSpeakerAttributionLike>>
  readonly speakerAttributionCount?: number
  readonly speakersTruncated?: boolean
  readonly contextUsage?: {
    readonly estimatedTokens: number
    readonly contextWindow: number | null
    readonly systemTokens?: number
    readonly messageTokens?: number
    readonly surfaceMessageCount?: number
    readonly canCompact?: boolean
    readonly usedTokens?: number
    readonly percent?: number
  }
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface ApsisGroupChatSnapshotLike {
  readonly revision?: number
  readonly defaultRoutingMode?: ApsisGroupRoutingMode
  readonly defaultMaxRelayHops?: number
  readonly humanDisplayName?: string
  readonly interruptActiveStreamOnUserMessage?: boolean
  readonly enablePerTurnMemoryRecall?: boolean
  readonly sharePublicFactsInGroup?: boolean
  readonly memoryConnected?: boolean
  readonly persistenceConnected?: boolean
  readonly autoCompactionThresholdRatio?: number
  /** True once the group-chat service has completed its initial cold-room persistence index scan. */
  readonly indexReady?: boolean
  readonly groups?: readonly ApsisGroupSessionViewLike[]
  readonly lastError?: ApsisLastErrorLike | null
}

export type ApsisGroupAttachmentInputLike = { readonly kind: 'media'; readonly receiptId: string } | {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly dataBase64: string
}

export interface ApsisGroupGetMessagesResultLike {
  readonly sessionId: string
  readonly messages: readonly ApsisGroupTimelineMessageLike[]
  readonly hasMore: boolean
  readonly nextBeforeSeq: number | null
}

export interface ApsisGroupEnqueuedTurnResultLike {
  readonly accepted: true
  readonly sessionId: string
  readonly turn: number
  readonly mode: 'agent' | 'direct'
}

export interface ApsisGroupEnqueuedRetryResultLike {
  readonly accepted: true
  readonly sessionId: string
  readonly turn: number
  readonly agentId: string
  readonly retryOfMessageId?: string
  readonly mode: 'agent' | 'direct'
}

export interface ApsisGroupCompactResultLike {
  readonly compacted: boolean
  readonly compactionId?: string
  readonly shadowedSeqs?: readonly number[]
  readonly summaryText?: string
  readonly strippedPrivateRecallCount?: number
  readonly strippedReasoningBlockCount?: number
}

export interface ApsisGroupDeleteResultLike {
  readonly deleted: boolean
  readonly sessionId: string
}

export interface ApsisGroupGetSpeakersResultLike {
  readonly sessionId: string
  readonly speakerByMessageId: Readonly<Record<string, ApsisGroupSpeakerAttributionLike>>
}

export type ApsisGroupRoomStreamEventLike =
  | {
      readonly type: 'relay_phase'
      readonly sessionId: string
      readonly relay: ApsisGroupRelayLiveStateLike
    }
  | {
      readonly type: 'stream_start'
      readonly sessionId: string
      readonly attemptId: string
      readonly agentId: string
      readonly displayName: string
      readonly accentColor?: string
      readonly avatar?: string
      readonly relayHop?: number
    }
  | {
      readonly type: 'stream_delta'
      readonly sessionId: string
      readonly attemptId: string
      readonly agentId: string
      readonly deltaText?: string
      readonly deltaReasoning?: string
    }
  | {
      readonly type: 'stream_end'
      readonly sessionId: string
      readonly attemptId: string
      readonly agentId: string
      readonly interrupted?: boolean
    }
  | {
      readonly type: 'message_committed'
      readonly sessionId: string
      readonly message: ApsisGroupTimelineMessageLike
      readonly relay?: ApsisGroupRelayLiveStateLike
    }
  | {
      readonly type: 'compacted'
      readonly sessionId: string
      readonly summaryText: string
      readonly message?: ApsisGroupTimelineMessageLike
      readonly relay?: ApsisGroupRelayLiveStateLike
    }
  | {
      readonly type: 'roster_updated'
      readonly sessionId: string
      readonly group: ApsisGroupSessionViewLike
    }
  | {
      readonly type: 'room_deleted'
      readonly sessionId: string
    }
  | {
      readonly type: 'error'
      readonly sessionId?: string
      readonly code?: string
      readonly message: string
      readonly agentId?: string
      readonly retryOfMessageId?: string
    }

export interface ApsisGroupChatClientLike {
  readonly store: HostObservable<ApsisGroupChatSnapshotLike | null>
  refresh?(): Promise<void>
  invokeAction?<R = unknown>(
    request: Readonly<Record<string, unknown>>,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R>
  createGroup?(input: {
    readonly title?: string
    readonly topic?: string
    readonly memberAgentIds: readonly string[]
    readonly maxRelayHops?: number
    readonly routingMode?: ApsisGroupRoutingMode
    readonly memoryMode?: ApsisGroupMemoryMode
    readonly hideHumanIdentity?: boolean
    readonly humanBio?: string | null
    readonly userPersonaId?: string | null
    readonly cwd?: string
  }): Promise<ApsisGroupSessionViewLike>
  openGroup?(sessionId: string): Promise<ApsisGroupSessionViewLike>
  getMessages?(
    sessionId: string,
    options?: { readonly beforeSeq?: number; readonly limit?: number },
  ): Promise<ApsisGroupGetMessagesResultLike>
  updateRoster?(input: {
    readonly sessionId: string
    readonly title?: string
    readonly topic?: string
    readonly memberAgentIds?: readonly string[]
    readonly maxRelayHops?: number
    readonly routingMode?: ApsisGroupRoutingMode
    readonly hideHumanIdentity?: boolean
    readonly humanBio?: string | null
    readonly userPersonaId?: string | null
  }): Promise<ApsisGroupSessionViewLike>
  sendMessage?(input: {
    readonly sessionId: string
    readonly text?: string
    readonly attachments?: readonly ApsisGroupAttachmentInputLike[]
  }): Promise<ApsisGroupEnqueuedTurnResultLike>
  retrySpeaker?(
    input:
      | {
          readonly sessionId: string
          readonly messageId?: string
          readonly agentId?: string
        }
      | string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<ApsisGroupEnqueuedRetryResultLike>
  stopRelay?(
    sessionId: string,
    abortActiveStream?: boolean,
  ): Promise<{ readonly stopped: boolean } | void>
  compactGroup?(
    sessionId: string,
    options?: { readonly keepRecentMessages?: number } | number,
  ): Promise<ApsisGroupCompactResultLike | void>
  deleteGroup?(sessionId: string): Promise<ApsisGroupDeleteResultLike>
  getSpeakers?(
    sessionId: string,
    options?: { readonly messageIds?: readonly string[]; readonly sinceTurn?: number },
  ): Promise<ApsisGroupGetSpeakersResultLike>
  subscribeRoomStream?(
    sessionId: string,
    onEvent: (event: ApsisGroupRoomStreamEventLike) => void,
    options?: { readonly onError?: (err: unknown) => void },
  ): () => void
}

// -- @apsis-ai/triggers -----------------------------------------------------

export const APSIS_TRIGGERS_SNAPSHOT_ENDPOINT = '/api/apsis/triggers/snapshot'
export const APSIS_TRIGGERS_ACTIONS_ENDPOINT = '/api/apsis/triggers/actions'

export type ApsisTriggerKind =
  | 'schedule'
  | 'heartbeat'
  | 'script_probe'
  | 'file_watch'
  | 'webhook'
  | 'presence_return'

export type ApsisTriggerContextMode = 'continuous' | 'stateless'

export type ApsisTriggerChannelId = 'session' | 'home-away' | 'desktop-os' | (string & {})

export type ApsisTriggerRunOutcome =
  | 'running'
  | 'completed'
  | 'silent'
  | 'failed'
  | 'skipped'
  | 'probe_noop'

export interface ApsisTriggerPolicyLike {
  readonly mode: 'convenient' | 'strict' | 'custom'
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly allowReadPaths?: readonly string[]
  readonly allowWritePaths?: readonly string[]
  readonly denyPaths?: readonly string[]
  readonly allowCommands?: readonly string[]
  readonly denyCommands?: readonly string[]
  readonly notes?: string
}

export interface ApsisTriggerRuleViewLike {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly enabled: boolean
  readonly kind: ApsisTriggerKind
  readonly agentId: string
  readonly mode: 'chat' | 'task' | 'creator' | 'custom'
  readonly customPresetId?: string
  readonly memoryMode: ApsisSessionMemoryMode
  readonly cwd?: string
  readonly contextMode: ApsisTriggerContextMode
  readonly statelessRecentSummaryCount?: number
  readonly prompt: string
  readonly channels: readonly ApsisTriggerChannelId[]
  readonly schedule?: {
    readonly cron?: string
    readonly intervalMs?: number
    readonly timezone?: string
  }
  readonly heartbeat?: {
    readonly minIntervalMs: number
    readonly maxIntervalMs: number
    readonly currentIntervalMs: number
    readonly avoidRecentChatMs?: number
  }
  readonly scriptProbe?: {
    readonly runtime: 'node' | 'python'
    readonly scriptPath: string
    readonly intervalMs: number
    readonly timeoutMs?: number
    readonly hasStateFile?: boolean
  }
  readonly fileWatch?: {
    readonly watchPaths: readonly string[]
    readonly ignorePatterns?: readonly string[]
    readonly debounceMs?: number
    readonly outputDirExclude?: readonly string[]
  }
  readonly webhook?: {
    readonly hookId: string
    readonly endpointPath: string
    readonly tokenPreview: string
  }
  readonly presenceReturn?: {
    readonly minAwayMs: number
    readonly cooldownMs: number
  }
  readonly quietHours?: {
    readonly enabled: boolean
    readonly start: string
    readonly end: string
  }
  readonly dailyBudget?: {
    readonly enabled: boolean
    readonly maxRunsPerDay: number
  }
  readonly cooldownMs?: number
  readonly policy: ApsisTriggerPolicyLike
  readonly sessionId?: string
  readonly hasUnread: boolean
  readonly unreadCount: number
  readonly running: boolean
  readonly nextRunAt?: number
  readonly lastRunAt?: number
  readonly lastOutcome?: ApsisTriggerRunOutcome
  readonly lastSummary?: string
  readonly lastError?: string
  readonly runsToday: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ApsisTriggerRunLogEntryLike {
  readonly runId: string
  readonly ruleId: string
  readonly ruleName: string
  readonly agentId: string
  readonly sessionId?: string
  readonly kind: ApsisTriggerKind
  readonly startedAt: number
  readonly finishedAt?: number
  readonly outcome: ApsisTriggerRunOutcome
  readonly summary?: string
  readonly error?: string
  readonly probeTriggered?: boolean
  readonly silent?: boolean
}

export interface ApsisTriggerAwayDeliveryItemLike {
  readonly id: string
  readonly ruleId: string
  readonly ruleName: string
  readonly agentId: string
  readonly sessionId: string
  readonly kind: 'solo' | 'task'
  readonly text: string
  readonly timestamp: number
}

export interface ApsisNativeScheduleSummaryLike {
  readonly id: string
  readonly label?: string
  readonly cron?: string
  readonly nextRunAt?: number
  readonly enabled: boolean
  readonly sessionId?: string
  readonly source: 'dsh-schedule'
}

export interface ApsisTriggerDesktopNotificationLike {
  readonly id: string
  readonly ruleId: string
  readonly sessionId: string
  readonly agentId?: string
  readonly title: string
  readonly body: string
  readonly timestamp: number
}

export interface ApsisTriggersSnapshotLike {
  readonly revision: number
  readonly globalPaused: boolean
  readonly maxConcurrency: number
  readonly runningCount: number
  readonly runningRuleIds: readonly string[]
  readonly runningAgentIds: readonly string[]
  readonly runningSessionIds: readonly string[]
  readonly unreadSessionIds: readonly string[]
  readonly registeredChannels: readonly {
    readonly id: string
    readonly label: string
    readonly available: boolean
  }[]
  readonly rules: readonly ApsisTriggerRuleViewLike[]
  readonly recentRuns: readonly ApsisTriggerRunLogEntryLike[]
  readonly awayDeliveries: readonly ApsisTriggerAwayDeliveryItemLike[]
  readonly nativeSchedules: readonly ApsisNativeScheduleSummaryLike[]
  readonly recentDesktopNotifications: readonly ApsisTriggerDesktopNotificationLike[]
}

export interface ApsisTriggerRuleDraftInput {
  readonly name: string
  readonly description?: string
  readonly enabled?: boolean
  readonly kind: ApsisTriggerKind
  readonly agentId: string
  readonly mode: 'chat' | 'task' | 'creator' | 'custom'
  readonly customPresetId?: string
  readonly memoryMode: ApsisSessionMemoryMode
  readonly cwd?: string
  readonly contextMode: ApsisTriggerContextMode
  readonly statelessRecentSummaryCount?: number
  readonly prompt: string
  readonly channels: readonly ApsisTriggerChannelId[]
  readonly schedule?: ApsisTriggerRuleViewLike['schedule']
  readonly heartbeat?: {
    readonly minIntervalMs: number
    readonly maxIntervalMs: number
    readonly currentIntervalMs?: number
    readonly avoidRecentChatMs?: number
  }
  readonly scriptProbe?: Omit<NonNullable<ApsisTriggerRuleViewLike['scriptProbe']>, 'hasStateFile'>
  readonly fileWatch?: ApsisTriggerRuleViewLike['fileWatch']
  readonly presenceReturn?: ApsisTriggerRuleViewLike['presenceReturn']
  readonly quietHours?: ApsisTriggerRuleViewLike['quietHours']
  readonly dailyBudget?: ApsisTriggerRuleViewLike['dailyBudget']
  readonly cooldownMs?: number
  readonly policy?: ApsisTriggerPolicyLike
}

export interface ApsisTriggerRulePatchInput {
  readonly name?: string
  readonly description?: string | null
  readonly enabled?: boolean
  readonly agentId?: string
  readonly mode?: 'chat' | 'task' | 'creator' | 'custom'
  readonly customPresetId?: string | null
  readonly memoryMode?: ApsisSessionMemoryMode
  readonly cwd?: string | null
  readonly contextMode?: ApsisTriggerContextMode
  readonly statelessRecentSummaryCount?: number
  readonly prompt?: string
  readonly channels?: readonly ApsisTriggerChannelId[]
  readonly schedule?: ApsisTriggerRuleViewLike['schedule'] | null
  readonly heartbeat?: {
    readonly minIntervalMs?: number
    readonly maxIntervalMs?: number
    readonly currentIntervalMs?: number
    readonly avoidRecentChatMs?: number
  } | null
  readonly scriptProbe?: Partial<Omit<NonNullable<ApsisTriggerRuleViewLike['scriptProbe']>, 'hasStateFile'>> | null
  readonly fileWatch?: Partial<NonNullable<ApsisTriggerRuleViewLike['fileWatch']>> | null
  readonly presenceReturn?: Partial<NonNullable<ApsisTriggerRuleViewLike['presenceReturn']>> | null
  readonly quietHours?: ApsisTriggerRuleViewLike['quietHours'] | null
  readonly dailyBudget?: ApsisTriggerRuleViewLike['dailyBudget'] | null
  readonly cooldownMs?: number | null
  readonly policy?: Partial<ApsisTriggerPolicyLike>
}

export interface ApsisTriggersClientLike {
  readonly store: HostObservable<ApsisTriggersSnapshotLike | null>
  refresh?(): Promise<void>
  invokeAction?<R = unknown>(request: Readonly<Record<string, unknown>>): Promise<R>
  setGlobalPaused?(paused: boolean): Promise<ApsisTriggersSnapshotLike | void>
  setMaxConcurrency?(maxConcurrency: number): Promise<ApsisTriggersSnapshotLike | void>
  createRule?(rule: ApsisTriggerRuleDraftInput): Promise<ApsisTriggerRuleViewLike | ApsisTriggersSnapshotLike | void>
  updateRule?(
    ruleId: string,
    patch: ApsisTriggerRulePatchInput,
  ): Promise<ApsisTriggerRuleViewLike | ApsisTriggersSnapshotLike | void>
  toggleRule?(ruleId: string, enabled: boolean): Promise<ApsisTriggersSnapshotLike | void>
  deleteRule?(ruleId: string): Promise<ApsisTriggersSnapshotLike | void>
  runNow?(ruleId: string): Promise<unknown>
  rotateWebhookToken?(ruleId: string): Promise<{ readonly token: string; readonly snapshot?: ApsisTriggersSnapshotLike }>
  revealWebhookToken?(ruleId: string): Promise<{ readonly token: string }>
  markSessionRead?(sessionId: string): Promise<void>
  reportUserPresenceReturn?(awayMs: number): Promise<void>
}

// -- @apsis-ai/btw ----------------------------------------------------------

export const APSIS_BTW_SNAPSHOT_ENDPOINT = '/api/apsis/btw/snapshot'
export const APSIS_BTW_MESSAGES_ENDPOINT = '/api/apsis/btw/messages'
export const APSIS_BTW_ACTIONS_ENDPOINT = '/api/apsis/btw/actions'

export interface ApsisBtwMessageItemLike {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly reasoning?: string
  readonly toolName?: string
  readonly toolStatus?: 'running' | 'done' | 'error'
  readonly timestamp?: number
}

export interface ApsisBtwBranchViewLike {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly agentId?: string
  readonly title: string
  readonly firstQuestion: string
  readonly memoryMode: 'readonly' | 'incognito'
  readonly promoted: boolean
  readonly promotedAt?: number
  readonly forkedAtSeq: number
  readonly inheritedEventCount: number
  readonly running: boolean
  readonly messageCount: number
  readonly lastAssistantPreview?: string
  readonly streamRevision: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ApsisBtwSnapshotLike {
  readonly revision: number
  readonly branches: readonly ApsisBtwBranchViewLike[]
  readonly branchesByParent: Readonly<Record<string, readonly ApsisBtwBranchViewLike[]>>
  readonly hiddenSessionIds: readonly string[]
}

export interface ApsisBtwMessagesResultLike {
  readonly sessionId: string
  readonly running: boolean
  readonly memoryMode: 'readonly' | 'incognito'
  readonly streamRevision: number
  readonly items: readonly ApsisBtwMessageItemLike[]
}

export interface ApsisBtwClientLike {
  readonly store: HostObservable<ApsisBtwSnapshotLike | null>
  refresh?(): Promise<void>
  create(
    parentSessionId: string,
    question: string,
  ): Promise<{ readonly branch: ApsisBtwBranchViewLike; readonly snapshot?: ApsisBtwSnapshotLike }>
  followup(
    sessionId: string,
    text: string,
  ): Promise<{ readonly branch?: ApsisBtwBranchViewLike; readonly snapshot?: ApsisBtwSnapshotLike }>
  cancel(sessionId: string): Promise<{ readonly snapshot?: ApsisBtwSnapshotLike } | void>
  promote(
    sessionId: string,
  ): Promise<{ readonly branch?: ApsisBtwBranchViewLike; readonly snapshot?: ApsisBtwSnapshotLike }>
  deleteBranch(sessionId: string): Promise<{ readonly snapshot?: ApsisBtwSnapshotLike } | void>
  getMessages(
    sessionId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ApsisBtwMessagesResultLike>
}

// -- Client lookup bundle ---------------------------------------------------

export interface ApsisServiceLookupLike {
  get?(name: string): unknown
}

export interface ApsisClientsBundle {
  readonly coreInfra?: ApsisCoreInfraClientLike
  readonly memory?: ApsisMemoryClientLike
  readonly agentProfile?: ApsisAgentProfileClientLike
  readonly webProviders?: ApsisWebProvidersClientLike
  readonly groupChat?: ApsisGroupChatClientLike
  readonly triggers?: ApsisTriggersClientLike
  readonly btw?: ApsisBtwClientLike
}

// ---------------------------------------------------------------------------
// Internal guards & helpers
// ---------------------------------------------------------------------------

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isHostObservableLike<T>(value: unknown): value is HostObservable<T> {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return typeof rec.getSnapshot === 'function' && typeof rec.subscribe === 'function'
}

function hasObservableStore<T>(value: unknown): value is { readonly store: HostObservable<T> } {
  if (!value || typeof value !== 'object') return false
  return isHostObservableLike((value as Record<string, unknown>).store)
}

function isValidMemoryMode(value: unknown): value is ApsisSessionMemoryMode {
  return value === 'write' || value === 'readonly' || value === 'incognito'
}

function isValidMemoryModeReason(value: unknown): value is ApsisSessionMemoryModeReason {
  return value === 'user' || value === 'fork_readonly' || value === 'group'
}

function isValidModeKind(value: unknown): value is ApsisSessionModeKind {
  return (
    value === 'chat' ||
    value === 'task' ||
    value === 'creator' ||
    value === 'custom' ||
    value === 'legacy'
  )
}

// ---------------------------------------------------------------------------
// Pure resolvers (shared by Live Host & Showcase)
// ---------------------------------------------------------------------------

/**
 * Mirrors `classifyPresetModeKind` from `@apsis-ai/agent-profile` so cold-session
 * fallbacks classify `useProjection('agentPreset')` identically.
 */
export function classifyApsisPresetModeKind(
  presetId: string | null | undefined,
): ApsisSessionModeKind {
  const normalized = nonEmptyString(presetId)
  if (!normalized) return 'task'
  if (normalized === 'apsis-chat') return 'chat'
  if (normalized === 'apsis-task') return 'task'
  if (normalized === 'apsis-creator') return 'creator'
  if (
    normalized === 'apsis' ||
    normalized === 'standard' ||
    normalized === 'ptc' ||
    normalized === 'minimal' ||
    normalized === 'cordis'
  ) {
    return 'legacy'
  }
  return 'custom'
}

export interface ResolveSessionAgentInput {
  readonly sessionId: string | undefined | null
  readonly sessionBlank?: boolean
  readonly presetProjection?: string | null
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
}

export interface ResolvedSessionAgentView {
  readonly sessionId: string
  readonly agentId: string | null
  /**
   * Provable explicit session-to-agent binding (`agents.sessions[sid]` or `memory.sessionAgents[sid]`),
   * NEVER falling back to `activeAgentId` or `defaultAgentId`, and `null` when both sources conflict (`P0-01`).
   */
  readonly explicitAgentId: string | null
  readonly displayName: string | null
  readonly avatar?: string
  readonly accentColor?: string
  readonly bio: string
  readonly presetId: string | null
  readonly modeKind: ApsisSessionModeKind
  readonly locked: boolean
  readonly planModeActive: boolean
  readonly planModePending: boolean
  readonly handoffFromSessionId?: string
  readonly handoffSummary?: string
  readonly handoffNote?: string
  readonly handoffCreatedAt?: string
  readonly isColdFallback: boolean
  readonly profileFound: boolean
}

/**
 * Resolves the active agent identity, mode, lock state, and handoff provenance
 * for a single-chat session, applying the 4-level cold-session fallback chain:
 * `agents.sessions[sid]?.agentId ?? memory.sessionAgents[sid] ?? agents.activeAgentId ?? agents.defaultAgentId`
 * (plus `memory.defaultAgentId` when `agent-profile` is disabled/loading).
 */
export function resolveSessionAgentView(
  input: ResolveSessionAgentInput,
): ResolvedSessionAgentView {
  const normalizedSessionId = normalizeApsisSessionId(input.sessionId)
  const liveSession = lookupBySessionId(input.agentsSnapshot?.sessions, input.sessionId)
  const memoryAgentId = lookupBySessionId(input.memorySnapshot?.sessionAgents, input.sessionId)
  const explicitLive = nonEmptyString(liveSession?.agentId)
  const explicitMem = nonEmptyString(memoryAgentId)
  const explicitAgentId =
    explicitLive && explicitMem && explicitLive !== explicitMem
      ? null
      : (explicitLive ?? explicitMem ?? null)

  const agentId =
    explicitLive ??
    explicitMem ??
    nonEmptyString(input.agentsSnapshot?.activeAgentId) ??
    nonEmptyString(input.agentsSnapshot?.defaultAgentId) ??
    nonEmptyString(input.memorySnapshot?.defaultAgentId) ??
    null

  const profile = agentId
    ? input.agentsSnapshot?.profiles?.find(item => item.agentId === agentId)
    : undefined

  const presetId =
    nonEmptyString(liveSession?.presetId) ?? nonEmptyString(input.presetProjection) ?? null

  const modeKind: ApsisSessionModeKind = isValidModeKind(liveSession?.modeKind)
    ? liveSession.modeKind
    : presetId !== null
      ? classifyApsisPresetModeKind(presetId)
      : profile?.defaultMode === 'chat' || profile?.defaultMode === 'task'
        ? profile.defaultMode
        : 'task'

  const locked =
    typeof liveSession?.locked === 'boolean' ? liveSession.locked : !input.sessionBlank

  const displayName = nonEmptyString(profile?.displayName) ?? agentId
  const avatar = nonEmptyString(profile?.avatar)
  const accentColor = nonEmptyString(profile?.accentColor)
  const bio = typeof profile?.bio === 'string' ? profile.bio : ''

  return {
    sessionId: normalizedSessionId,
    agentId,
    explicitAgentId,
    displayName,
    ...(avatar ? { avatar } : {}),
    ...(accentColor ? { accentColor } : {}),
    bio,
    presetId,
    modeKind,
    locked,
    planModeActive: Boolean(liveSession?.planModeActive),
    planModePending: Boolean(liveSession?.planModePending),
    ...(liveSession?.handoffFromSessionId
      ? { handoffFromSessionId: liveSession.handoffFromSessionId }
      : {}),
    ...(liveSession?.handoffSummary ? { handoffSummary: liveSession.handoffSummary } : {}),
    ...(liveSession?.handoffNote ? { handoffNote: liveSession.handoffNote } : {}),
    ...(liveSession?.handoffCreatedAt
      ? { handoffCreatedAt: liveSession.handoffCreatedAt }
      : {}),
    isColdFallback: liveSession === undefined,
    profileFound: profile !== undefined,
  }
}

export interface ResolveSessionMemoryInput {
  readonly sessionId: string | undefined | null
  readonly sessionBlank?: boolean
  readonly agentLocked?: boolean
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly hasMemoryClient?: boolean
}

export type MemoryDisplayVariant = 'ghost' | 'pill'

export type MemoryAvailability = 'ready' | 'loading' | 'unavailable'

export interface ResolvedSessionMemoryView {
  readonly sessionId: string
  readonly availability: MemoryAvailability
  readonly mode: ApsisSessionMemoryMode
  readonly reason?: ApsisEffectiveMemoryModeReason
  readonly isPendingDelete: boolean
  readonly isForkReadonly: boolean
  readonly locked: boolean
  readonly canSwitch: boolean
  readonly displayVariant: MemoryDisplayVariant
}

/**
 * Returns whether the host memory snapshot already holds an explicit `sessionModes[sessionId]`
 * entry (as opposed to a brand-new session inheriting host `defaultSessionMemoryMode`).
 */
export function hasExplicitSessionMemoryMode(
  sessionId: string | undefined | null,
  memorySnapshot: ApsisMemorySnapshotLike | null | undefined,
): boolean {
  if (!memorySnapshot) return false
  const rawMode = lookupBySessionId(memorySnapshot.sessionModes, sessionId)
  return isValidMemoryMode(rawMode)
}

/**
 * Resolves the effective session memory mode (`write` / `readonly` / `incognito`),
 * availability (`ready` / `loading` / `unavailable`), lock state, reason, and visual
 * display variant (`ghost` for default `write`, `pill` for `readonly`, `incognito`,
 * fork-readonly, or pending-delete).
 */
export function resolveSessionMemoryView(
  input: ResolveSessionMemoryInput,
): ResolvedSessionMemoryView {
  const normalizedSessionId = normalizeApsisSessionId(input.sessionId)

  if (input.hasMemoryClient === false) {
    return {
      sessionId: normalizedSessionId,
      availability: 'unavailable',
      mode: 'write',
      isPendingDelete: false,
      isForkReadonly: false,
      locked: true,
      canSwitch: false,
      displayVariant: 'ghost',
    }
  }

  if (input.memorySnapshot === null || input.memorySnapshot === undefined) {
    return {
      sessionId: normalizedSessionId,
      availability: 'loading',
      mode: 'write',
      isPendingDelete: false,
      isForkReadonly: false,
      locked: true,
      canSwitch: false,
      displayVariant: 'ghost',
    }
  }

  const isPendingDelete = includesSessionId(
    input.memorySnapshot.pendingDeleteSessionIds,
    input.sessionId,
  )

  const rawMode = lookupBySessionId(input.memorySnapshot.sessionModes, input.sessionId)
  const rawReason = lookupBySessionId(input.memorySnapshot.sessionModeReasons, input.sessionId)

  const validMode = isValidMemoryMode(rawMode) ? rawMode : undefined
  const validReason = isValidMemoryModeReason(rawReason) ? rawReason : undefined
  const hostDefaultMode: ApsisSessionMemoryMode = isValidMemoryMode(
    input.memorySnapshot.defaultSessionMemoryMode,
  )
    ? input.memorySnapshot.defaultSessionMemoryMode
    : 'write'

  const isForkReadonly = !isPendingDelete && validReason === 'fork_readonly'
  const isGroupReadonly = !isPendingDelete && validReason === 'group'
  const reason: ApsisEffectiveMemoryModeReason | undefined = isPendingDelete
    ? 'pending_delete'
    : validReason

  // Mirrors `@apsis-ai/memory`: pending-delete downgrades `'write'` -> `'readonly'`
  // while preserving `'incognito'` so incognito sessions never start reading memory.
  // Brand-new solo sessions with no explicit entry inherit host `defaultSessionMemoryMode`.
  const mode: ApsisSessionMemoryMode = isPendingDelete
    ? validMode === 'incognito'
      ? 'incognito'
      : 'readonly'
    : validMode ?? (isForkReadonly || isGroupReadonly ? 'readonly' : hostDefaultMode)

  const locked =
    !input.sessionBlank || Boolean(input.agentLocked) || isPendingDelete || isForkReadonly

  const canSwitch = !locked && normalizedSessionId.length > 0

  const displayVariant: MemoryDisplayVariant =
    mode === 'write' && !isForkReadonly && !isPendingDelete ? 'ghost' : 'pill'

  return {
    sessionId: normalizedSessionId,
    availability: 'ready',
    mode,
    ...(reason ? { reason } : {}),
    isPendingDelete,
    isForkReadonly,
    locked,
    canSwitch,
    displayVariant,
  }
}

export type WebReadinessStatus = 'ready' | 'degraded' | 'unconfigured' | 'disabled'

export interface ResolvedWebStatusView {
  readonly status: WebReadinessStatus
  readonly enableWebSearch: boolean
  readonly fetchHealthy: boolean
  readonly routeKind: ApsisWebRouteResolutionKind | 'unknown'
  readonly resolvedProviderId: string | null
  readonly routeReason: string
  readonly readyProviderIds: readonly string[]
  readonly readyCount: number
  readonly totalProviders: number
  readonly hasSnapshot: boolean
}

/**
 * Summarizes `@apsis-ai/web-providers` readiness for compact single-chat status indicators.
 */
export function resolveWebStatusView(
  webSnapshot: ApsisWebProvidersSnapshotLike | null | undefined,
): ResolvedWebStatusView {
  if (!webSnapshot) {
    return {
      status: 'unconfigured',
      enableWebSearch: false,
      fetchHealthy: false,
      routeKind: 'unknown',
      resolvedProviderId: null,
      routeReason: '',
      readyProviderIds: [],
      readyCount: 0,
      totalProviders: 0,
      hasSnapshot: false,
    }
  }

  const providers = Array.isArray(webSnapshot.providers) ? webSnapshot.providers : []
  const readyProviderIds = providers
    .filter(provider => provider.enabled !== false && provider.ready)
    .map(provider => provider.id)

  const enableWebSearch = Boolean(webSnapshot.enableWebSearch)
  const fetchHealthy = Boolean(webSnapshot.fetchHealthy)
  const routeKind = webSnapshot.currentRoute?.kind ?? 'unknown'
  const resolvedProviderId = nonEmptyString(webSnapshot.currentRoute?.resolvedProviderId) ?? null
  const routeReason =
    typeof webSnapshot.currentRoute?.reason === 'string' ? webSnapshot.currentRoute.reason : ''

  let status: WebReadinessStatus
  if (!enableWebSearch || routeKind === 'disabled') {
    status = 'disabled'
  } else if (
    routeKind === 'unconfigured' ||
    (resolvedProviderId === null && readyProviderIds.length === 0)
  ) {
    status = 'unconfigured'
  } else if (!fetchHealthy || resolvedProviderId === null) {
    status = 'degraded'
  } else {
    status = 'ready'
  }

  return {
    status,
    enableWebSearch,
    fetchHealthy,
    routeKind,
    resolvedProviderId,
    routeReason,
    readyProviderIds,
    readyCount: readyProviderIds.length,
    totalProviders: providers.length,
    hasSnapshot: true,
  }
}

export type BackgroundActivityState = 'dreaming' | 'running' | 'queued' | 'yielding' | 'idle'

export interface ResolvedBackgroundActivityView {
  readonly state: BackgroundActivityState
  readonly isActive: boolean
  readonly runningCount: number
  readonly queuedCount: number
  readonly totalPendingCount: number
  readonly foregroundBusy: boolean
  readonly yieldCooldownActive: boolean
  readonly dreamingState: 'idle' | 'queued' | 'running'
  readonly dreamingProgress?: ApsisDreamingProgressLike
  readonly runningTaskLabels: readonly string[]
  readonly runningTasks?: readonly ApsisBackgroundTaskSummaryLike[]
  readonly hasSnapshot: boolean
}

/**
 * Extracts background scheduler & memory dreaming activity for lightweight header status pills.
 */
export interface ResolvedSessionCompactionState {
  readonly autoThresholdRatio: number
  readonly active: ApsisCompactionActivityEntryLike | null
  readonly lastError: ApsisCompactionErrorEntryLike | null
}

export function resolveSessionCompactionState(
  coreInfraSnapshot: ApsisCoreInfraSnapshotLike | null | undefined,
  sessionId?: string | null,
): ResolvedSessionCompactionState {
  const compaction = coreInfraSnapshot?.compaction
  const autoThresholdRatio =
    typeof compaction?.autoThresholdRatio === 'number' &&
    Number.isFinite(compaction.autoThresholdRatio)
      ? compaction.autoThresholdRatio
      : 0.3
  const norm = sessionId ? normalizeApsisSessionId(sessionId) : ''
  const active =
    (norm && compaction?.activeSessions?.[norm]) ||
    (sessionId && compaction?.activeSessions?.[sessionId]) ||
    null
  const lastError =
    (norm && compaction?.lastErrors?.[norm]) ||
    (sessionId && compaction?.lastErrors?.[sessionId]) ||
    null
  return {
    autoThresholdRatio,
    active,
    lastError,
  }
}

export function resolveBackgroundActivityView(
  coreInfraSnapshot: ApsisCoreInfraSnapshotLike | null | undefined,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  agentId?: string | null,
): ResolvedBackgroundActivityView {
  const scheduler = coreInfraSnapshot?.scheduler
  const runningTasks = Array.isArray(scheduler?.runningTasks)
    ? scheduler.runningTasks.filter(task => !isInternalBackgroundTask(task))
    : []
  const queuedTasks = Array.isArray(scheduler?.queuedTasks)
    ? scheduler.queuedTasks.filter(task => !isInternalBackgroundTask(task))
    : []

  const runningCount = runningTasks.length
  const queuedCount = queuedTasks.length
  const foregroundBusy = Boolean(scheduler?.foregroundBusy)
  const yieldCooldownActive = Boolean(scheduler?.yieldCooldownActive)

  const targetAgentId = nonEmptyString(agentId) ?? nonEmptyString(memorySnapshot?.defaultAgentId)
  const agentView =
    targetAgentId &&
    memorySnapshot?.agents &&
    Object.prototype.hasOwnProperty.call(memorySnapshot.agents, targetAgentId)
      ? memorySnapshot.agents[targetAgentId]
      : undefined

  const rawDreamingState = agentView?.dreaming?.state
  const dreamingState: 'idle' | 'queued' | 'running' =
    rawDreamingState === 'running' || rawDreamingState === 'queued' ? rawDreamingState : 'idle'
  const dreamingProgress = agentView?.dreaming?.progress

  let state: BackgroundActivityState
  if (dreamingState === 'running') {
    state = 'dreaming'
  } else if (runningCount > 0) {
    state = 'running'
  } else if ((queuedCount > 0 || dreamingState === 'queued') && (foregroundBusy || yieldCooldownActive)) {
    state = 'yielding'
  } else if (queuedCount > 0 || dreamingState === 'queued') {
    state = 'queued'
  } else {
    state = 'idle'
  }

  const runningTaskLabels = runningTasks
    .map(task => nonEmptyString(task.label) ?? nonEmptyString(task.kind) ?? '')
    .filter(label => label.length > 0)

  return {
    state,
    isActive: state !== 'idle',
    runningCount,
    queuedCount,
    totalPendingCount: runningCount + queuedCount,
    foregroundBusy,
    yieldCooldownActive,
    dreamingState,
    ...(dreamingProgress ? { dreamingProgress } : {}),
    runningTaskLabels,
    runningTasks,
    hasSnapshot: Boolean(coreInfraSnapshot || memorySnapshot),
  }
}

const MEMORY_SESSION_MODE_LOCKED_CODE = 'APSIS_MEMORY_SESSION_MODE_LOCKED'
const HTTP_409_MESSAGE_RE = /\bHTTP\s*409\b/i

function inspectMemoryLockedError(err: unknown, depth: number, seen: Set<unknown>): boolean {
  if (err === null || err === undefined || depth > 3) return false
  if (typeof err === 'string') {
    return err.includes(MEMORY_SESSION_MODE_LOCKED_CODE) || HTTP_409_MESSAGE_RE.test(err)
  }
  if (typeof err !== 'object') return false
  if (seen.has(err)) return false
  seen.add(err)

  const rec = err as Record<string, unknown>
  const code = nonEmptyString(rec.code)
  if (code === MEMORY_SESSION_MODE_LOCKED_CODE) {
    return true
  }
  // An explicit non-lock error code (e.g. `APSIS_MEMORY_CONFLICT`) is a distinct conflict.
  if (code !== undefined) {
    return false
  }

  const status = typeof rec.status === 'number' ? rec.status : undefined
  const statusCode = typeof rec.statusCode === 'number' ? rec.statusCode : undefined
  if (status === 409 || statusCode === 409) {
    return true
  }

  const message =
    typeof rec.message === 'string'
      ? rec.message
      : typeof rec.error === 'string'
        ? rec.error
        : undefined
  if (message) {
    if (message.includes(MEMORY_SESSION_MODE_LOCKED_CODE) || HTTP_409_MESSAGE_RE.test(message)) {
      return true
    }
  }

  if ('response' in rec && inspectMemoryLockedError(rec.response, depth + 1, seen)) {
    return true
  }
  if ('cause' in rec && inspectMemoryLockedError(rec.cause, depth + 1, seen)) {
    return true
  }
  return false
}

/**
 * Detects HTTP 409 / `APSIS_MEMORY_SESSION_MODE_LOCKED` returned when switching
 * memory mode races with the first turn starting.
 */
export function isMemorySessionModeLockedError(err: unknown): boolean {
  return inspectMemoryLockedError(err, 0, new Set())
}

// ---------------------------------------------------------------------------
// SSE-backed HTTP clients for @apsis-ai/triggers & @apsis-ai/btw
// ---------------------------------------------------------------------------

export interface HttpApsisTopicClientOptions {
  readonly fetchImpl?: typeof fetch
}

function readSnapshotRevision(snapshot: unknown): number | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const rev = (snapshot as { readonly revision?: unknown }).revision
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : null
}

function createMergedTopicStore<T>(
  upstream: HostObservable<T | null> | undefined,
  subscribeReset?: (listener: () => void) => () => void,
): {
  readonly store: HostObservable<T | null>
  readonly adoptSnapshot: (snapshot: T | null | undefined) => void
} {
  let overrideSnapshot: T | null | undefined = undefined
  let lastUpstream: T | null | undefined = upstream ? upstream.getSnapshot() : undefined
  const listeners = new Set<() => void>()
  let upstreamUnsub: (() => void) | null = null
  let resetUnsub: (() => void) | null = null

  const emit = (): void => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const reconcileUpstream = (next: T | null): boolean => {
    if (Object.is(next, lastUpstream)) return false
    lastUpstream = next
    if (next === null) {
      // Explicit SSE reconnect/reset or topic removal clears the monotonic override baseline.
      overrideSnapshot = undefined
      return true
    }
    if (overrideSnapshot !== undefined) {
      const nextRev = readSnapshotRevision(next)
      const overrideRev = readSnapshotRevision(overrideSnapshot)
      if (nextRev !== null && overrideRev !== null && nextRev < overrideRev) {
        // Ignore stale in-flight SSE frame older than an already-adopted snapshot.
        return false
      }
      overrideSnapshot = undefined
    }
    return true
  }

  const ensureUpstreamSubscription = (): void => {
    if (listeners.size === 0) return
    if (upstream && !upstreamUnsub) {
      upstreamUnsub = upstream.subscribe(() => {
        const next = upstream.getSnapshot()
        if (reconcileUpstream(next)) {
          emit()
        }
      })
    }
    if (subscribeReset && !resetUnsub) {
      resetUnsub = subscribeReset(() => {
        const prevOverride = overrideSnapshot
        const live = upstream ? upstream.getSnapshot() : null
        overrideSnapshot = undefined
        lastUpstream = live
        if (prevOverride !== undefined || live === null) {
          emit()
        }
      })
    }
  }

  const releaseUpstreamIfIdle = (): void => {
    if (listeners.size === 0) {
      if (upstreamUnsub) {
        upstreamUnsub()
        upstreamUnsub = null
      }
      if (resetUnsub) {
        resetUnsub()
        resetUnsub = null
      }
    }
  }

  const getSnapshot = (): T | null => {
    const live = upstream ? upstream.getSnapshot() : null
    reconcileUpstream(live)
    if (overrideSnapshot !== undefined) {
      return overrideSnapshot
    }
    return live ?? null
  }

  return {
    store: {
      getSnapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        ensureUpstreamSubscription()
        return () => {
          listeners.delete(listener)
          releaseUpstreamIfIdle()
        }
      },
    },
    adoptSnapshot(snapshot: T | null | undefined) {
      if (snapshot === undefined) return
      const live = upstream ? upstream.getSnapshot() : null
      reconcileUpstream(live)
      if (snapshot !== null) {
        const incomingRev = readSnapshotRevision(snapshot)
        const currentEffective = overrideSnapshot !== undefined ? overrideSnapshot : live
        const currentRev = readSnapshotRevision(currentEffective)
        if (incomingRev !== null && currentRev !== null && incomingRev < currentRev) {
          // Never let an older out-of-order HTTP action response regress newer state.
          return
        }
      }
      lastUpstream = live
      overrideSnapshot = snapshot
      emit()
    },
  }
}

async function postApsisActionJson<R = Record<string, unknown>>(
  endpoint: string,
  payload: Readonly<Record<string, unknown>>,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<R> {
  const fetcher = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)
  if (!fetcher) {
    throw new Error(`Fetch unavailable for ${endpoint}`)
  }
  const response = await fetcher(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })
  let body: Record<string, unknown> | null = null
  try {
    const parsed = (await response.json()) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    body = null
  }
  if (!response.ok || body?.ok === false) {
    const errObj =
      body?.error && typeof body.error === 'object'
        ? (body.error as { readonly code?: string; readonly message?: string })
        : undefined
    const msg =
      typeof body?.error === 'string'
        ? body.error
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof body?.message === 'string'
            ? body.message
            : `HTTP ${response.status}`
    const error = new Error(msg) as Error & { status?: number; code?: string }
    error.status = response.status
    const topCode =
      typeof body?.code === 'string' && body.code.trim().length > 0 ? body.code.trim() : undefined
    const nestedCode =
      typeof errObj?.code === 'string' && errObj.code.trim().length > 0
        ? errObj.code.trim()
        : undefined
    const resolvedCode = topCode ?? nestedCode
    if (resolvedCode) error.code = resolvedCode
    throw error
  }
  return (body ?? {}) as R
}

async function fetchApsisSnapshotJson<T>(
  endpoint: string,
  fetchImpl?: typeof fetch,
): Promise<T | null> {
  const fetcher = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)
  if (!fetcher) return null
  try {
    const response = await fetcher(endpoint, {
      method: 'GET',
      credentials: 'same-origin',
    })
    if (!response.ok) return null
    const parsed = (await response.json()) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const rec = parsed as Record<string, unknown>
    if (rec.ok === true && rec.snapshot && typeof rec.snapshot === 'object') {
      return rec.snapshot as T
    }
    return parsed as T
  } catch {
    return null
  }
}

/**
 * Builds an SSE-backed HTTP client for `@apsis-ai/triggers` over `coreInfra.topicStore('triggers')`
 * and `POST /api/apsis/triggers/actions`.
 */
export function createHttpTriggersClient(
  coreInfra?: ApsisCoreInfraClientLike,
  options: HttpApsisTopicClientOptions = {},
): ApsisTriggersClientLike {
  const upstream =
    typeof coreInfra?.topicStore === 'function'
      ? coreInfra.topicStore<ApsisTriggersSnapshotLike>('triggers', APSIS_TRIGGERS_SNAPSHOT_ENDPOINT)
      : undefined
  const subscribeReset =
    typeof coreInfra?.subscribeTopicReset === 'function'
      ? (listener: () => void) => coreInfra.subscribeTopicReset!('triggers', listener)
      : undefined
  const merged = createMergedTopicStore<ApsisTriggersSnapshotLike>(upstream, subscribeReset)

  const invokeAction = async <R = Record<string, unknown>>(
    request: Readonly<Record<string, unknown>>,
  ): Promise<R> => {
    const res = await postApsisActionJson<Record<string, unknown>>(
      APSIS_TRIGGERS_ACTIONS_ENDPOINT,
      request,
      options.fetchImpl,
    )
    if (res.snapshot && typeof res.snapshot === 'object') {
      merged.adoptSnapshot(res.snapshot as ApsisTriggersSnapshotLike)
    }
    return res as R
  }

  return {
    store: merged.store,
    async refresh() {
      if (typeof coreInfra?.refresh === 'function') {
        try {
          await coreInfra.refresh('triggers')
          return
        } catch {
          // Fall back to direct snapshot GET when refresh topic fails.
        }
      }
      const next = await fetchApsisSnapshotJson<ApsisTriggersSnapshotLike>(
        APSIS_TRIGGERS_SNAPSHOT_ENDPOINT,
        options.fetchImpl,
      )
      if (next) merged.adoptSnapshot(next)
    },
    invokeAction,
    async setGlobalPaused(paused: boolean) {
      const res = await invokeAction<{ readonly snapshot?: ApsisTriggersSnapshotLike }>({
        action: 'setGlobalPaused',
        paused,
      })
      return res.snapshot
    },
    async setMaxConcurrency(maxConcurrency: number) {
      const res = await invokeAction<{ readonly snapshot?: ApsisTriggersSnapshotLike }>({
        action: 'setMaxConcurrency',
        maxConcurrency,
      })
      return res.snapshot
    },
    async createRule(rule: ApsisTriggerRuleDraftInput) {
      const res = await invokeAction<{
        readonly rule?: ApsisTriggerRuleViewLike
        readonly snapshot?: ApsisTriggersSnapshotLike
      }>({
        action: 'createRule',
        rule,
      })
      return res.rule ?? res.snapshot
    },
    async updateRule(ruleId: string, patch: ApsisTriggerRulePatchInput) {
      const res = await invokeAction<{
        readonly rule?: ApsisTriggerRuleViewLike
        readonly snapshot?: ApsisTriggersSnapshotLike
      }>({
        action: 'updateRule',
        ruleId,
        patch,
      })
      return res.rule ?? res.snapshot
    },
    async toggleRule(ruleId: string, enabled: boolean) {
      const res = await invokeAction<{ readonly snapshot?: ApsisTriggersSnapshotLike }>({
        action: 'toggleRule',
        ruleId,
        enabled,
      })
      return res.snapshot
    },
    async deleteRule(ruleId: string) {
      const res = await invokeAction<{ readonly snapshot?: ApsisTriggersSnapshotLike }>({
        action: 'deleteRule',
        ruleId,
      })
      return res.snapshot
    },
    async runNow(ruleId: string) {
      return invokeAction({ action: 'runNow', ruleId })
    },
    async rotateWebhookToken(ruleId: string) {
      return invokeAction<{
        readonly token: string
        readonly snapshot?: ApsisTriggersSnapshotLike
      }>({
        action: 'rotateWebhookToken',
        ruleId,
      })
    },
    async revealWebhookToken(ruleId: string) {
      return invokeAction<{ readonly token: string }>({
        action: 'revealWebhookToken',
        ruleId,
      })
    },
    async markSessionRead(sessionId: string) {
      const clean = sessionId.trim()
      if (!clean) return
      try {
        await invokeAction({ action: 'markSessionRead', sessionId: clean })
      } catch {
        // Non-fatal: unread state clears on next snapshot reconciliation.
      }
    },
    async reportUserPresenceReturn(awayMs: number) {
      if (!Number.isFinite(awayMs) || awayMs <= 0) return
      try {
        await invokeAction({ action: 'reportUserPresenceReturn', awayMs: Math.floor(awayMs) })
      } catch {
        // Presence return reporting is strictly best-effort.
      }
    },
  }
}

/**
 * Builds an SSE-backed HTTP client for `@apsis-ai/btw` over `coreInfra.topicStore('btw')`,
 * `GET /api/apsis/btw/messages`, and `POST /api/apsis/btw/actions`.
 */
export function createHttpBtwClient(
  coreInfra?: ApsisCoreInfraClientLike,
  options: HttpApsisTopicClientOptions = {},
): ApsisBtwClientLike {
  const upstream =
    typeof coreInfra?.topicStore === 'function'
      ? coreInfra.topicStore<ApsisBtwSnapshotLike>('btw', APSIS_BTW_SNAPSHOT_ENDPOINT)
      : undefined
  const subscribeReset =
    typeof coreInfra?.subscribeTopicReset === 'function'
      ? (listener: () => void) => coreInfra.subscribeTopicReset!('btw', listener)
      : undefined
  const merged = createMergedTopicStore<ApsisBtwSnapshotLike>(upstream, subscribeReset)

  const invokeAction = async <R = Record<string, unknown>>(
    request: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<R> => {
    const res = await postApsisActionJson<Record<string, unknown>>(
      APSIS_BTW_ACTIONS_ENDPOINT,
      request,
      options.fetchImpl,
      signal,
    )
    if (res.snapshot && typeof res.snapshot === 'object') {
      merged.adoptSnapshot(res.snapshot as ApsisBtwSnapshotLike)
    }
    return res as R
  }

  return {
    store: merged.store,
    async refresh() {
      if (typeof coreInfra?.refresh === 'function') {
        try {
          await coreInfra.refresh('btw')
          return
        } catch {
          // Fall back to direct GET snapshot.
        }
      }
      const next = await fetchApsisSnapshotJson<ApsisBtwSnapshotLike>(
        APSIS_BTW_SNAPSHOT_ENDPOINT,
        options.fetchImpl,
      )
      if (next) merged.adoptSnapshot(next)
    },
    async create(parentSessionId: string, question: string) {
      return invokeAction<{
        readonly branch: ApsisBtwBranchViewLike
        readonly snapshot?: ApsisBtwSnapshotLike
      }>({
        action: 'create',
        parentSessionId,
        question,
      })
    },
    async followup(sessionId: string, text: string) {
      return invokeAction<{
        readonly branch?: ApsisBtwBranchViewLike
        readonly snapshot?: ApsisBtwSnapshotLike
      }>({
        action: 'followup',
        sessionId,
        text,
      })
    },
    async cancel(sessionId: string) {
      return invokeAction<{ readonly snapshot?: ApsisBtwSnapshotLike }>({
        action: 'cancel',
        sessionId,
      })
    },
    async promote(sessionId: string) {
      return invokeAction<{
        readonly branch?: ApsisBtwBranchViewLike
        readonly snapshot?: ApsisBtwSnapshotLike
      }>({
        action: 'promote',
        sessionId,
      })
    },
    async deleteBranch(sessionId: string) {
      return invokeAction<{ readonly snapshot?: ApsisBtwSnapshotLike }>({
        action: 'delete',
        sessionId,
      })
    },
    async getMessages(
      sessionId: string,
      reqOptions?: { readonly signal?: AbortSignal },
    ): Promise<ApsisBtwMessagesResultLike> {
      const signal = reqOptions?.signal
      const fetcher =
        options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)
      if (fetcher) {
        try {
          const url = `${APSIS_BTW_MESSAGES_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`
          const response = await fetcher(url, {
            method: 'GET',
            credentials: 'same-origin',
            ...(signal ? { signal } : {}),
          })
          if (response.ok) {
            const parsed = (await response.json()) as Record<string, unknown>
            if (parsed && Array.isArray(parsed.items)) {
              return {
                sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : sessionId,
                running: Boolean(parsed.running),
                memoryMode: parsed.memoryMode === 'incognito' ? 'incognito' : 'readonly',
                streamRevision:
                  typeof parsed.streamRevision === 'number' ? parsed.streamRevision : 0,
                items: parsed.items as readonly ApsisBtwMessageItemLike[],
              }
            }
          }
        } catch (err) {
          if (signal?.aborted) throw err
          // Fall through to POST action `getMessages` fallback.
        }
      }
      const res = await invokeAction<ApsisBtwMessagesResultLike>(
        {
          action: 'getMessages',
          sessionId,
        },
        signal,
      )
      return {
        sessionId: typeof res.sessionId === 'string' ? res.sessionId : sessionId,
        running: Boolean(res.running),
        memoryMode: res.memoryMode === 'incognito' ? 'incognito' : 'readonly',
        streamRevision: typeof res.streamRevision === 'number' ? res.streamRevision : 0,
        items: Array.isArray(res.items) ? res.items : [],
      }
    },
  }
}

const synthesizedTriggersClientCache = new WeakMap<ApsisCoreInfraClientLike, ApsisTriggersClientLike>()
const synthesizedBtwClientCache = new WeakMap<ApsisCoreInfraClientLike, ApsisBtwClientLike>()

// ---------------------------------------------------------------------------
// Safe runtime service extractor & React subscription helpers
// ---------------------------------------------------------------------------

/**
 * Safely reads the optional Apsis backend client services from a Cordis context
 * via `ctx.get?.(...)`, degrading to `undefined` for any missing/disabled plugin.
 * For `@apsis-ai/triggers` and `@apsis-ai/btw`, prefers explicit client services
 * (`apsisTriggersClient` / `apsisBtwClient`) and falls back seamlessly to
 * `coreInfra.topicStore(...)` + REST actions when `coreInfra` exposes `topicStore`.
 */
export function readApsisClients(ctx: ApsisServiceLookupLike | null | undefined): ApsisClientsBundle {
  if (!ctx || typeof ctx.get !== 'function') {
    return {}
  }

  const readService = <T extends { readonly store: HostObservable<unknown> }>(
    serviceName: string,
  ): T | undefined => {
    try {
      const candidate = ctx.get?.(serviceName)
      return hasObservableStore(candidate) ? (candidate as T) : undefined
    } catch {
      return undefined
    }
  }

  const coreInfra = readService<ApsisCoreInfraClientLike>('apsisCoreInfraClient')
  const memory = readService<ApsisMemoryClientLike>('apsisMemoryClient')
  const agentProfile = readService<ApsisAgentProfileClientLike>('apsisAgentProfileClient')
  const webProviders = readService<ApsisWebProvidersClientLike>('apsisWebProvidersClient')
  const groupChat = readService<ApsisGroupChatClientLike>('apsisGroupChatClient')

  let triggers = readService<ApsisTriggersClientLike>('apsisTriggersClient')
  if (!triggers && coreInfra && typeof coreInfra.topicStore === 'function') {
    const triggersStatus = readApsisTopicStatus(coreInfra, 'triggers')
    if (triggersStatus !== 'unavailable') {
      let cached = synthesizedTriggersClientCache.get(coreInfra)
      if (!cached) {
        cached = createHttpTriggersClient(coreInfra)
        synthesizedTriggersClientCache.set(coreInfra, cached)
      }
      triggers = cached
    }
  }

  let btw = readService<ApsisBtwClientLike>('apsisBtwClient')
  if (!btw && coreInfra && typeof coreInfra.topicStore === 'function') {
    const btwStatus = readApsisTopicStatus(coreInfra, 'btw')
    if (btwStatus !== 'unavailable') {
      let cached = synthesizedBtwClientCache.get(coreInfra)
      if (!cached) {
        cached = createHttpBtwClient(coreInfra)
        synthesizedBtwClientCache.set(coreInfra, cached)
      }
      btw = cached
    }
  }

  return {
    ...(coreInfra ? { coreInfra } : {}),
    ...(memory ? { memory } : {}),
    ...(agentProfile ? { agentProfile } : {}),
    ...(webProviders ? { webProviders } : {}),
    ...(groupChat ? { groupChat } : {}),
    ...(triggers ? { triggers } : {}),
    ...(btw ? { btw } : {}),
  }
}

/**
 * Shallow equality helper suitable for `useApsisStoreSlice` when returning
 * small derived view objects.
 */
export function shallowEqualRecord<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true
  if (
    typeof a !== 'object' ||
    a === null ||
    typeof b !== 'object' ||
    b === null ||
    Array.isArray(a) ||
    Array.isArray(b)
  ) {
    return false
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false
    if (!Object.is(recA[key], recB[key])) return false
  }
  return true
}

const NOOP_UNSUBSCRIBE = (): void => {}
const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => NOOP_UNSUBSCRIBE

/**
 * Reads the current availability of a multiplexed core-infra topic (`C07`).
 * Returns `undefined` when `coreInfra` is absent or does not expose topic status tracking.
 */
export function readApsisTopicStatus(
  coreInfra: ApsisCoreInfraClientLike | null | undefined,
  topic: string,
): ApsisTopicAvailability | undefined {
  if (!coreInfra || typeof coreInfra.getTopicStatus !== 'function') return undefined
  try {
    return coreInfra.getTopicStatus(topic)
  } catch {
    return undefined
  }
}

/**
 * Reactively subscribes to a core-infra multiplexed topic's availability (`loading` / `ready` /
 * `unavailable` / `disconnected`) so UI guards distinguish disabled optional plugins from
 * in-flight loading or transient disconnection (`C07`).
 */
export function useApsisTopicStatus(
  coreInfra: ApsisCoreInfraClientLike | null | undefined,
  topic: string,
): ApsisTopicAvailability | undefined {
  const subscribe = useCallback(
    (listener: () => void) =>
      coreInfra && typeof coreInfra.subscribeTopicStatus === 'function'
        ? coreInfra.subscribeTopicStatus(topic, listener)
        : NOOP_UNSUBSCRIBE,
    [coreInfra, topic],
  )
  const getSnapshot = useCallback(
    () => readApsisTopicStatus(coreInfra, topic),
    [coreInfra, topic],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Subscribes to an optional `HostObservable` store without breaking hook ordering
 * when the backing plugin is disabled or not yet loaded.
 */
export function useApsisStore<T>(store: HostObservable<T> | null | undefined): T | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : NOOP_SUBSCRIBE(listener)),
    [store],
  )
  const getSnapshot = useCallback(
    () => (store ? store.getSnapshot() : undefined),
    [store],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

interface StoreSliceCache<T, R> {
  hasValue: boolean
  store: HostObservable<T> | null | undefined
  raw: T | undefined
  selector: (snapshot: T | undefined) => R
  value: R
}

/**
 * Subscribes to a derived slice of an optional `HostObservable` with referential
 * memoization so React avoids redundant re-renders and tearing loops.
 */
export function useApsisStoreSlice<T, R>(
  store: HostObservable<T> | null | undefined,
  selector: (snapshot: T | undefined) => R,
  isEqual: (a: R, b: R) => boolean = Object.is,
): R {
  const cacheRef = useRef<StoreSliceCache<T, R> | null>(null)

  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : NOOP_SUBSCRIBE(listener)),
    [store],
  )

  const getSelectedSnapshot = useCallback((): R => {
    const raw = store ? store.getSnapshot() : undefined
    const cached = cacheRef.current
    if (
      cached !== null &&
      cached.hasValue &&
      Object.is(cached.store, store) &&
      Object.is(cached.raw, raw) &&
      Object.is(cached.selector, selector)
    ) {
      return cached.value
    }

    const next = selector(raw)
    if (cached !== null && cached.hasValue && isEqual(cached.value, next)) {
      cached.store = store
      cached.raw = raw
      cached.selector = selector
      return cached.value
    }

    cacheRef.current = {
      hasValue: true,
      store,
      raw,
      selector,
      value: next,
    }
    return next
  }, [store, selector, isEqual])

  return useSyncExternalStore(subscribe, getSelectedSnapshot, getSelectedSnapshot)
}

export interface ApsisStoreHooks {
  useCoreInfra<R = ApsisCoreInfraSnapshotLike | null>(
    selector?: (snapshot: ApsisCoreInfraSnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
  useMemory<R = ApsisMemorySnapshotLike | null>(
    selector?: (snapshot: ApsisMemorySnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
  useAgents<R = ApsisAgentProfileSnapshotLike | null>(
    selector?: (snapshot: ApsisAgentProfileSnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
  useWeb<R = ApsisWebProvidersSnapshotLike | null>(
    selector?: (snapshot: ApsisWebProvidersSnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
  useGroupChat?<R = ApsisGroupChatSnapshotLike | null>(
    selector?: (snapshot: ApsisGroupChatSnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
  useTriggers?<R = ApsisTriggersSnapshotLike | null>(
    selector?: (snapshot: ApsisTriggersSnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
  useBtw?<R = ApsisBtwSnapshotLike | null>(
    selector?: (snapshot: ApsisBtwSnapshotLike | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R
}

function createSliceHook<S>(getStore: () => HostObservable<S | null> | undefined) {
  return function useBoundApsisSlice<R = S | null>(
    selector?: (snapshot: S | null) => R,
    isEqual?: (a: R, b: R) => boolean,
  ): R {
    const store = getStore()
    const effectiveSelector = useCallback(
      (raw: S | null | undefined): R => {
        const normalized = raw ?? null
        return selector ? selector(normalized) : (normalized as unknown as R)
      },
      [selector],
    )
    return useApsisStoreSlice(store, effectiveSelector, isEqual)
  }
}

/**
 * Creates a typed bundle of React selector hooks over `ApsisClientsBundle`
 * (or a lazy client getter so plugins mounted after `ui-shell` are picked up automatically).
 */
export function createApsisStoreHooks(
  clientsOrGetter: ApsisClientsBundle | (() => ApsisClientsBundle),
): ApsisStoreHooks {
  const resolveClients =
    typeof clientsOrGetter === 'function' ? clientsOrGetter : () => clientsOrGetter

  return {
    useCoreInfra: createSliceHook(() => resolveClients().coreInfra?.store),
    useMemory: createSliceHook(() => resolveClients().memory?.store),
    useAgents: createSliceHook(() => resolveClients().agentProfile?.store),
    useWeb: createSliceHook(() => resolveClients().webProviders?.store),
    useGroupChat: createSliceHook(() => resolveClients().groupChat?.store),
    useTriggers: createSliceHook(() => resolveClients().triggers?.store),
    useBtw: createSliceHook(() => resolveClients().btw?.store),
  }
}

// ---------------------------------------------------------------------------
// Cross-slot session memory mode switch & error synchronization
// ---------------------------------------------------------------------------

export interface SessionMemorySyncError {
  readonly code?: string
  readonly messageKey: ApsisShellLocaleKey
  readonly timestamp: number
}

interface PendingMemorySwitchEntry {
  readonly token: number
  readonly settled: Promise<void>
}

const MAX_SESSION_MEMORY_ERROR_ENTRIES = 128

let nextMemorySwitchToken = 0
const pendingSessionMemorySwitches = new Map<string, PendingMemorySwitchEntry>()
const sessionMemoryErrors = new Map<string, SessionMemorySyncError>()
const sessionMemorySyncListeners = new Set<() => void>()

function emitSessionMemorySync(): void {
  for (const listener of [...sessionMemorySyncListeners]) {
    listener()
  }
}

/**
 * Registers an in-flight `set_session_mode` request for `sessionId` so the composer
 * can wait for mode persistence before dispatching the first user message.
 */
export function beginSessionMemorySwitch(
  sessionId: string | undefined | null,
  promise: Promise<unknown>,
): void {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return

  const token = ++nextMemorySwitchToken
  const settled = Promise.resolve(promise).then(
    () => undefined,
    () => undefined,
  )
  pendingSessionMemorySwitches.set(key, { token, settled })
  emitSessionMemorySync()

  void settled.finally(() => {
    const current = pendingSessionMemorySwitches.get(key)
    if (current && current.token === token) {
      pendingSessionMemorySwitches.delete(key)
      emitSessionMemorySync()
    }
  })
}

/**
 * Awaits the latest in-flight memory-mode switch for `sessionId` (re-checking if
 * a newer switch supersedes the previous one while awaiting). Always resolves.
 */
export async function waitForSessionMemorySwitch(
  sessionId: string | undefined | null,
): Promise<void> {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return

  while (true) {
    const current = pendingSessionMemorySwitches.get(key)
    if (!current) return
    await current.settled
    const after = pendingSessionMemorySwitches.get(key)
    if (!after) return
    if (after.token === current.token) {
      pendingSessionMemorySwitches.delete(key)
      emitSessionMemorySync()
      return
    }
  }
}

/**
 * Returns true while `sessionId` has an unsettled memory-mode switch request.
 */
export function hasPendingSessionMemorySwitch(sessionId: string | undefined | null): boolean {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return false
  return pendingSessionMemorySwitches.has(key)
}

/**
 * Returns the persisted session-level memory-mode error (e.g. HTTP 409 lock), if any.
 */
export function getSessionMemoryError(
  sessionId: string | undefined | null,
): SessionMemorySyncError | null {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return null
  return sessionMemoryErrors.get(key) ?? null
}

/**
 * Sets or clears a session-level memory-mode error so lock/switch errors survive
 * Hero unmounting and remain visible in Header controls until dismissed.
 */
export function setSessionMemoryError(
  sessionId: string | undefined | null,
  error: { readonly code?: string; readonly messageKey: ApsisShellLocaleKey } | null,
): void {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return

  if (error === null) {
    if (!sessionMemoryErrors.has(key)) return
    sessionMemoryErrors.delete(key)
    emitSessionMemorySync()
    return
  }

  const record: SessionMemorySyncError = {
    ...(error.code !== undefined ? { code: error.code } : {}),
    messageKey: error.messageKey,
    timestamp: Date.now(),
  }
  sessionMemoryErrors.delete(key)
  sessionMemoryErrors.set(key, record)
  if (sessionMemoryErrors.size > MAX_SESSION_MEMORY_ERROR_ENTRIES) {
    const oldestKey = sessionMemoryErrors.keys().next().value
    if (oldestKey !== undefined) {
      sessionMemoryErrors.delete(oldestKey)
    }
  }
  emitSessionMemorySync()
}

/**
 * Subscribes to in-flight switch and error state transitions across chat slots.
 */
export function subscribeSessionMemorySync(listener: () => void): () => void {
  sessionMemorySyncListeners.add(listener)
  return () => {
    sessionMemorySyncListeners.delete(listener)
  }
}

/**
 * Resets cross-slot session memory sync state between unit tests.
 */
export function resetSessionMemorySyncForTest(): void {
  const hadState = pendingSessionMemorySwitches.size > 0 || sessionMemoryErrors.size > 0
  pendingSessionMemorySwitches.clear()
  sessionMemoryErrors.clear()
  if (hadState) {
    emitSessionMemorySync()
  }
}

// ---------------------------------------------------------------------------
// Cross-slot `/btw` floating glass card UI state (composer <-> wing <-> overlay)
// ---------------------------------------------------------------------------

export interface BtwCardUiState {
  readonly open: boolean
  readonly activeBranchSessionId: string | null
  readonly composingNew: boolean
  readonly selectionVersion: number
}

export interface BtwAsyncCommitToken {
  readonly generation: number
  readonly selectionVersion: number
  readonly parentDeleteCount: number
}

const DEFAULT_BTW_CARD_UI_STATE: BtwCardUiState = Object.freeze({
  open: false,
  activeBranchSessionId: null,
  composingNew: false,
  selectionVersion: 0,
})

const EMPTY_BTW_DRAFTS: Readonly<Record<string, string>> = Object.freeze({})

const btwCardUiByParent = new Map<string, BtwCardUiState>()
const btwDraftsByParent = new Map<string, Readonly<Record<string, string>>>()
const btwDraftVersionsByParent = new Map<string, Map<string, number>>()
const btwParentDeleteCount = new Map<string, number>()
const btwCardUiListeners = new Set<() => void>()
let btwStoreGeneration = 1
let btwNextDraftVersion = 1

function emitBtwCardUi(): void {
  for (const listener of [...btwCardUiListeners]) {
    listener()
  }
}

export function getBtwCardUiState(parentSessionId: string | undefined | null): BtwCardUiState {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return DEFAULT_BTW_CARD_UI_STATE
  return btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
}

export function captureBtwSelectionToken(
  parentSessionId: string | undefined | null,
): BtwAsyncCommitToken {
  const key = normalizeApsisSessionId(parentSessionId)
  return {
    generation: btwStoreGeneration,
    selectionVersion: key ? (btwCardUiByParent.get(key)?.selectionVersion ?? 0) : 0,
    parentDeleteCount: key ? (btwParentDeleteCount.get(key) ?? 0) : 0,
  }
}

export function isBtwSelectionTokenCurrent(
  parentSessionId: string | undefined | null,
  token: BtwAsyncCommitToken,
): boolean {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return false
  if (token.generation !== btwStoreGeneration) return false
  if (token.parentDeleteCount !== (btwParentDeleteCount.get(key) ?? 0)) return false
  const prev = btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
  return prev.selectionVersion === token.selectionVersion
}

export function getBtwDraftsMap(
  parentSessionId: string | undefined | null,
): Readonly<Record<string, string>> {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return EMPTY_BTW_DRAFTS
  return btwDraftsByParent.get(key) ?? EMPTY_BTW_DRAFTS
}

export function getBtwDraft(
  parentSessionId: string | undefined | null,
  draftKey: string,
): string {
  return getBtwDraftsMap(parentSessionId)[draftKey] ?? ''
}

export function getBtwDraftVersion(
  parentSessionId: string | undefined | null,
  draftKey: string,
): number {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key || !draftKey) return 0
  return btwDraftVersionsByParent.get(key)?.get(draftKey) ?? 0
}

export function setBtwDraft(
  parentSessionId: string | undefined | null,
  draftKey: string,
  value: string,
): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key || !draftKey) return
  const prev = btwDraftsByParent.get(key) ?? EMPTY_BTW_DRAFTS
  if ((prev[draftKey] ?? '') === value) return
  let versions = btwDraftVersionsByParent.get(key)
  if (!versions) {
    versions = new Map<string, number>()
    btwDraftVersionsByParent.set(key, versions)
  }
  versions.set(draftKey, btwNextDraftVersion++)
  if (value.length === 0) {
    if (!(draftKey in prev)) return
    const next: Record<string, string> = { ...prev }
    delete next[draftKey]
    if (Object.keys(next).length === 0) {
      btwDraftsByParent.delete(key)
    } else {
      btwDraftsByParent.set(key, Object.freeze(next))
    }
  } else {
    btwDraftsByParent.set(key, Object.freeze({ ...prev, [draftKey]: value }))
  }
  emitBtwCardUi()
}

export function clearBtwDraft(
  parentSessionId: string | undefined | null,
  draftKey: string,
): void {
  setBtwDraft(parentSessionId, draftKey, '')
}

/**
 * Clears a `/btw` draft ONLY when no newer edit/clear has occurred since `expectedVersion` (`UX4-P2-07`).
 */
export function clearBtwDraftIfVersion(
  parentSessionId: string | undefined | null,
  draftKey: string,
  expectedVersion: number,
): boolean {
  if (getBtwDraftVersion(parentSessionId, draftKey) !== expectedVersion) {
    return false
  }
  clearBtwDraft(parentSessionId, draftKey)
  return true
}

export function clearBtwDraftsForParent(parentSessionId: string | undefined | null): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const hadDrafts = btwDraftsByParent.delete(key)
  btwDraftVersionsByParent.delete(key)
  if (hadDrafts) {
    emitBtwCardUi()
  }
}

/**
 * Clears all `/btw` UI state (open/branch/composing) and drafts for a deleted parent session,
 * and bumps its per-parent delete generation so in-flight async requests lose commit eligibility.
 */
export function clearBtwStateForParent(parentSessionId: string | undefined | null): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const hadUi = btwCardUiByParent.delete(key)
  const hadDrafts = btwDraftsByParent.delete(key)
  btwDraftVersionsByParent.delete(key)
  btwParentDeleteCount.set(key, (btwParentDeleteCount.get(key) ?? 0) + 1)
  if (hadUi || hadDrafts) {
    emitBtwCardUi()
  }
}

export function clearAllBtwDrafts(): void {
  const hadAny = btwDraftsByParent.size > 0 || btwDraftVersionsByParent.size > 0
  btwDraftsByParent.clear()
  btwDraftVersionsByParent.clear()
  if (hadAny) {
    emitBtwCardUi()
  }
}

/**
 * Releases all `/btw` UI state and drafts on plugin disposal and increments the global store
 * generation so any stale in-flight async creates/deletes cannot commit after teardown.
 */
export function resetAllBtwUiState(): void {
  const hadAny = btwCardUiByParent.size > 0 || btwDraftsByParent.size > 0
  btwCardUiByParent.clear()
  btwDraftsByParent.clear()
  btwDraftVersionsByParent.clear()
  btwParentDeleteCount.clear()
  btwStoreGeneration += 1
  btwNextDraftVersion += 1
  if (hadAny) {
    emitBtwCardUi()
  }
}

export interface BtwTabHostAdapter {
  readonly openTab: (
    parentSessionId: string,
    branchSessionId?: string | null,
    opts?: { readonly expectedFocusToken?: string | null },
  ) => void
  readonly toggleTab?: (parentSessionId: string) => void
  readonly closeTab?: (parentSessionId: string) => void
  readonly captureFocusToken?: (parentSessionId: string) => string | null
}

let activeBtwTabHost: BtwTabHostAdapter | null = null

export function registerBtwTabHost(adapter: BtwTabHostAdapter): () => void {
  activeBtwTabHost = adapter
  return () => {
    if (activeBtwTabHost === adapter) {
      activeBtwTabHost = null
    }
  }
}

export function captureBtwHostFocusToken(
  parentSessionId: string | undefined | null,
): string | null {
  if (!activeBtwTabHost?.captureFocusToken || typeof parentSessionId !== 'string') {
    return null
  }
  const trimmed = parentSessionId.trim()
  if (!trimmed) return null
  try {
    return activeBtwTabHost.captureFocusToken(trimmed)
  } catch {
    return null
  }
}

export function openBtwCard(
  parentSessionId: string | undefined | null,
  branchSessionId?: string | null,
): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const prev = btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
  const nextBranch =
    typeof branchSessionId === 'string' && branchSessionId.trim().length > 0
      ? branchSessionId.trim()
      : prev.activeBranchSessionId
  const changed =
    !prev.open || prev.activeBranchSessionId !== nextBranch || prev.composingNew !== false
  if (changed) {
    btwCardUiByParent.set(
      key,
      Object.freeze({
        open: true,
        activeBranchSessionId: nextBranch,
        composingNew: false,
        selectionVersion: prev.selectionVersion + 1,
      }),
    )
    emitBtwCardUi()
  }
  if (activeBtwTabHost && typeof parentSessionId === 'string' && parentSessionId.trim().length > 0) {
    activeBtwTabHost.openTab(parentSessionId.trim(), nextBranch)
  }
}

export function setBtwComposingNew(
  parentSessionId: string | undefined | null,
  composingNew: boolean,
): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const prev = btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
  if (prev.composingNew === composingNew) return
  btwCardUiByParent.set(
    key,
    Object.freeze({
      open: prev.open,
      activeBranchSessionId: prev.activeBranchSessionId,
      composingNew,
      selectionVersion: prev.selectionVersion + 1,
    }),
  )
  emitBtwCardUi()
}

/**
 * Commits a branch selection from a completed async action (e.g. `create` or `delete`) ONLY
 * if the user has not made a newer branch/mode choice, deleted the parent session, or disposed
 * the controller since `expected` (`UX4-P2-06`).
 */
export function commitBtwSelectionIfCurrent(
  parentSessionId: string | undefined | null,
  expected: number | BtwAsyncCommitToken,
  patch: {
    readonly open?: boolean
    readonly activeBranchSessionId?: string | null
    readonly composingNew?: boolean
    readonly openHostTab?: boolean
    readonly expectedFocusToken?: string | null
  },
): boolean {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return false
  const prev = btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
  if (typeof expected === 'number') {
    if (prev.selectionVersion !== expected) return false
    if (expected === 0 && (btwParentDeleteCount.get(key) ?? 0) > 0) return false
  } else {
    if (!isBtwSelectionTokenCurrent(parentSessionId, expected)) return false
  }
  const nextOpen = patch.open ?? prev.open
  const nextBranch =
    patch.activeBranchSessionId === undefined
      ? prev.activeBranchSessionId
      : typeof patch.activeBranchSessionId === 'string' && patch.activeBranchSessionId.trim().length > 0
        ? patch.activeBranchSessionId.trim()
        : null
  const nextComposing = patch.composingNew ?? prev.composingNew
  btwCardUiByParent.set(
    key,
    Object.freeze({
      open: nextOpen,
      activeBranchSessionId: nextBranch,
      composingNew: nextComposing,
      selectionVersion: prev.selectionVersion + 1,
    }),
  )
  emitBtwCardUi()
  if (
    patch.openHostTab &&
    activeBtwTabHost &&
    typeof parentSessionId === 'string' &&
    parentSessionId.trim().length > 0
  ) {
    activeBtwTabHost.openTab(
      parentSessionId.trim(),
      nextBranch,
      patch.expectedFocusToken !== undefined
        ? { expectedFocusToken: patch.expectedFocusToken }
        : undefined,
    )
  }
  return true
}

export function toggleBtwTab(
  parentSessionId: string | undefined | null,
  fallbackBranchSessionId?: string | null,
): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const prev = btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
  const rememberedBranch =
    prev.activeBranchSessionId ??
    (typeof fallbackBranchSessionId === 'string' && fallbackBranchSessionId.trim().length > 0
      ? fallbackBranchSessionId.trim()
      : null)
  if (activeBtwTabHost?.toggleTab && typeof parentSessionId === 'string' && parentSessionId.trim().length > 0) {
    if (rememberedBranch && prev.activeBranchSessionId !== rememberedBranch) {
      btwCardUiByParent.set(
        key,
        Object.freeze({
          open: true,
          activeBranchSessionId: rememberedBranch,
          composingNew: false,
          selectionVersion: prev.selectionVersion + 1,
        }),
      )
      emitBtwCardUi()
    }
    activeBtwTabHost.toggleTab(parentSessionId.trim())
    return
  }
  if (prev.open) {
    closeBtwCard(parentSessionId)
  } else {
    openBtwCard(parentSessionId, rememberedBranch)
  }
}

export function closeBtwCard(parentSessionId: string | undefined | null): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const prev = btwCardUiByParent.get(key)
  if (prev && (prev.open || prev.composingNew)) {
    btwCardUiByParent.set(
      key,
      Object.freeze({
        open: false,
        activeBranchSessionId: prev.activeBranchSessionId,
        composingNew: false,
        selectionVersion: prev.selectionVersion + 1,
      }),
    )
    emitBtwCardUi()
  }
  if (activeBtwTabHost?.closeTab && typeof parentSessionId === 'string' && parentSessionId.trim().length > 0) {
    activeBtwTabHost.closeTab(parentSessionId.trim())
  }
}

export function selectBtwBranch(
  parentSessionId: string | undefined | null,
  branchSessionId: string | null,
): void {
  const key = normalizeApsisSessionId(parentSessionId)
  if (!key) return
  const prev = btwCardUiByParent.get(key) ?? DEFAULT_BTW_CARD_UI_STATE
  const nextBranch =
    typeof branchSessionId === 'string' && branchSessionId.trim().length > 0
      ? branchSessionId.trim()
      : null
  if (prev.activeBranchSessionId === nextBranch && prev.composingNew === false) return
  btwCardUiByParent.set(
    key,
    Object.freeze({
      open: prev.open,
      activeBranchSessionId: nextBranch,
      composingNew: false,
      selectionVersion: prev.selectionVersion + 1,
    }),
  )
  emitBtwCardUi()
}

export function subscribeBtwCardUi(listener: () => void): () => void {
  btwCardUiListeners.add(listener)
  return () => {
    btwCardUiListeners.delete(listener)
  }
}

export function resetBtwCardUiForTest(): void {
  resetAllBtwUiState()
}

/**
 * Looks up unpromoted `/btw` branches attached to `parentSessionId`, defending against `^s_` prefix variance.
 */
export function getBtwBranchesForParent(
  snapshot: ApsisBtwSnapshotLike | null | undefined,
  parentSessionId: string | undefined | null,
): readonly ApsisBtwBranchViewLike[] {
  if (!snapshot || !parentSessionId) return []
  const direct = lookupBySessionId(snapshot.branchesByParent, parentSessionId)
  if (Array.isArray(direct) && direct.length > 0) {
    return direct.filter(branch => !branch.promoted)
  }
  const targetNorm = normalizeApsisSessionId(parentSessionId)
  if (!targetNorm || !Array.isArray(snapshot.branches)) return []
  return snapshot.branches.filter(
    branch => !branch.promoted && normalizeApsisSessionId(branch.parentSessionId) === targetNorm,
  )
}

/**
 * Returns true when `sessionId` is currently an unpromoted `/btw` side-question branch
 * (defending against `^s_` prefix variance via both `hiddenSessionIds` and `branches`).
 */
export function isUnpromotedBtwBranchSession(
  snapshot: ApsisBtwSnapshotLike | null | undefined,
  sessionId: string | undefined | null,
): boolean {
  if (!snapshot || !sessionId) return false
  const targetNorm = normalizeApsisSessionId(sessionId)
  if (!targetNorm) return false
  if (Array.isArray(snapshot.hiddenSessionIds)) {
    for (const hiddenId of snapshot.hiddenSessionIds) {
      if (normalizeApsisSessionId(hiddenId) === targetNorm) return true
    }
  }
  if (Array.isArray(snapshot.branches)) {
    for (const branch of snapshot.branches) {
      if (!branch.promoted && normalizeApsisSessionId(branch.sessionId) === targetNorm) {
        return true
      }
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Shared Lounge Archive Bridge (Star Atlas <-> Lounge sidebar archive sync)
// ---------------------------------------------------------------------------

export interface ApsisLoungeArchiveBridgeSnapshot {
  /** Raw and normalized archived session IDs synchronized from host workspaces state. */
  readonly archivedSessionIds: ReadonlySet<string>
  /** Archives a Lounge room session so both Star Atlas and Lounge sidebar stay in sync. */
  readonly archiveRoom?: (sessionId: string) => Promise<void>
  /** Restores an archived Lounge room session back to the active list. */
  readonly unarchiveRoom?: (sessionId: string) => Promise<void>
}

const EMPTY_ARCHIVED_SESSION_IDS: ReadonlySet<string> = new Set()

const DEFAULT_LOUNGE_ARCHIVE_BRIDGE_SNAPSHOT: ApsisLoungeArchiveBridgeSnapshot = Object.freeze({
  archivedSessionIds: EMPTY_ARCHIVED_SESSION_IDS,
})

let currentLoungeArchiveBridge: ApsisLoungeArchiveBridgeSnapshot =
  DEFAULT_LOUNGE_ARCHIVE_BRIDGE_SNAPSHOT
let currentLoungeArchiveBridgeOwner: symbol | object | null = null
const loungeArchiveBridgeListeners = new Set<() => void>()

function emitLoungeArchiveBridge(): void {
  for (const listener of [...loungeArchiveBridgeListeners]) {
    listener()
  }
}

export function getLoungeArchiveBridgeSnapshot(): ApsisLoungeArchiveBridgeSnapshot {
  return currentLoungeArchiveBridge
}

export function subscribeLoungeArchiveBridge(listener: () => void): () => void {
  loungeArchiveBridgeListeners.add(listener)
  return () => {
    loungeArchiveBridgeListeners.delete(listener)
  }
}

export const loungeArchiveBridgeStore: HostObservable<ApsisLoungeArchiveBridgeSnapshot> = {
  getSnapshot: getLoungeArchiveBridgeSnapshot,
  subscribe: subscribeLoungeArchiveBridge,
}

export function publishLoungeArchiveBridge(
  next: ApsisLoungeArchiveBridgeSnapshot,
  publisherToken?: symbol | object,
): void {
  currentLoungeArchiveBridgeOwner = publisherToken ?? null
  if (
    currentLoungeArchiveBridge.archivedSessionIds === next.archivedSessionIds &&
    currentLoungeArchiveBridge.archiveRoom === next.archiveRoom &&
    currentLoungeArchiveBridge.unarchiveRoom === next.unarchiveRoom
  ) {
    return
  }
  currentLoungeArchiveBridge = Object.freeze({
    archivedSessionIds: next.archivedSessionIds,
    ...(next.archiveRoom ? { archiveRoom: next.archiveRoom } : {}),
    ...(next.unarchiveRoom ? { unarchiveRoom: next.unarchiveRoom } : {}),
  })
  emitLoungeArchiveBridge()
}

export function resetLoungeArchiveBridge(publisherToken?: symbol | object): void {
  if (
    publisherToken !== undefined &&
    currentLoungeArchiveBridgeOwner !== publisherToken
  ) {
    return
  }
  currentLoungeArchiveBridgeOwner = null
  if (currentLoungeArchiveBridge === DEFAULT_LOUNGE_ARCHIVE_BRIDGE_SNAPSHOT) return
  currentLoungeArchiveBridge = DEFAULT_LOUNGE_ARCHIVE_BRIDGE_SNAPSHOT
  emitLoungeArchiveBridge()
}

/**
 * Checks whether a Lounge room `sessionId` is archived (tolerant of `^s_` prefix variance).
 */
export function isLoungeRoomArchived(
  sessionId: string | null | undefined,
  archivedSessionIds?: ReadonlySet<string> | null,
): boolean {
  if (typeof sessionId !== 'string') return false
  const trimmed = sessionId.trim()
  if (!trimmed) return false
  const set = archivedSessionIds ?? currentLoungeArchiveBridge.archivedSessionIds
  if (!set || set.size === 0) return false
  if (set.has(trimmed)) return true
  const norm = normalizeApsisSessionId(trimmed)
  return norm.length > 0 && (set.has(norm) || set.has(`s_${norm}`))
}
