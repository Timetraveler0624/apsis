import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { ApsisShellLocaleKey } from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'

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
  readonly enqueuedAt?: number
  readonly startedAt?: number
}

export type ApsisCompletedTaskStatus = 'completed' | 'cancelled' | 'stale_aborted' | 'failed'

export interface ApsisCompletedTaskRecordLike {
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly scopeKey?: string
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
  readonly slotId: 'organizer' | 'judge'
  readonly configured: ApsisModelRouteConfigLike | null
  readonly effective: ApsisResolvedModelRouteLike | null
}

export interface ApsisModelSlotsSnapshotLike {
  readonly revision?: number
  readonly organizer: ApsisModelSlotViewLike
  readonly judge: ApsisModelSlotViewLike
}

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
  readonly unpricedCallCount: number
}

export interface ApsisUsageRecordLike {
  readonly id: string
  readonly timestamp: number
  readonly category: string
  readonly budgetClass?: 'background' | 'foreground'
  readonly slot: 'organizer' | 'judge' | 'custom'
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
  readonly recordCount?: number
  readonly todayDate?: string
  readonly todayTokens?: number
  readonly todayBackgroundTokens?: number
  readonly todayForegroundTokens?: number
  readonly dailyTokenBudget?: number
  readonly dailyForegroundTokenBudget?: number
  readonly updatedAt?: number
}

export interface ApsisCompactionConfigSnapshotLike {
  readonly autoThresholdRatio?: number
  readonly defaultThresholdRatio?: number
  readonly minThresholdRatio?: number
  readonly maxThresholdRatio?: number
}

export interface ApsisCoreInfraSnapshotLike {
  readonly revision?: number
  readonly runtime?: ApsisRuntimeInfoLike
  readonly scheduler?: ApsisSchedulerSnapshotLike
  readonly modelSlots?: ApsisModelSlotsSnapshotLike
  readonly usage?: ApsisUsageLedgerSnapshotLike
  readonly compaction?: ApsisCompactionConfigSnapshotLike
  readonly lastError?: ApsisLastErrorLike | null
}

export interface ApsisCoreInfraClientLike {
  readonly store: HostObservable<ApsisCoreInfraSnapshotLike | null>
  topicStore?<T>(topic: string, fallbackSnapshotUrl?: string): HostObservable<T | null>
  refresh?(topic?: string): Promise<void>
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
  readonly activeCount: number
  readonly coverageRatio: number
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
  readonly pendingDeleteSessionIds?: readonly string[]
  readonly agents?: Readonly<Record<string, ApsisAgentMemoryViewLike>>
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
}

export interface ApsisForgetItemResultLike {
  readonly found: boolean
  readonly itemId: string
  readonly agentId: string
  readonly tombstoneId?: string
  readonly removedFromRelPath?: string
  readonly refreshedDerivedPages: readonly string[]
}

export interface ApsisMemoryBrowserItemLike {
  readonly itemId: string
  readonly text: string
  readonly category: ApsisAtomicItemCategory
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
        },
  ): Promise<ApsisDeleteSessionResultLike>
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
  proposeGrowthDraft?(options: {
    readonly agentId?: string
    readonly sessionId?: string
    readonly title: string
    readonly summary?: string
    readonly proposedContent: string
    readonly targetRelPath?: string
  }): Promise<ApsisGrowthProposalSummaryLike>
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
  evaluateGrowthProposal?(
    proposalId: string,
    agentId?: string,
  ): Promise<ApsisGrowthProposalSummaryLike>
  listPersonaVersions?(agentId?: string): Promise<readonly ApsisPersonaVersionBackupSummaryLike[]>
  rollbackPersonaVersion?(
    versionId: string,
    agentId?: string,
  ): Promise<ApsisPersonaVersionBackupSummaryLike>
  runDreaming?(agentId?: string): Promise<unknown>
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
  clearLastError?(): Promise<{ readonly cleared: boolean }>
}

// -- @apsis-ai/agent-profile ------------------------------------------------

export type ApsisSessionModeKind = 'chat' | 'task' | 'creator' | 'custom' | 'legacy'

export type ApsisAgentDefaultMode = 'chat' | 'task'

export type ApsisPersonaStatusState = 'ready' | 'empty' | 'cached_fallback' | 'missing_empty'

export interface ApsisPersonaStatusLike {
  readonly state: ApsisPersonaStatusState
  readonly targetFilePath: string
  readonly charCount: number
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
  readonly agentId: string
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

export interface ApsisCustomBundleBackupSummaryLike {
  readonly backupId: string
  readonly bundleId: string
  readonly bundleDir: string
  readonly existedBefore: boolean
  readonly createdAt: string
  readonly note?: string
}

export interface ApsisTurnVersionEntryLike {
  readonly version: number
  readonly replacedAt: string
  readonly startSeq: number
  readonly endSeq: number
  readonly assistantText: string
}

export interface ApsisTurnVersionsListResultLike {
  readonly versions: readonly ApsisTurnVersionEntryLike[]
  readonly supersededTurns?: readonly number[]
  readonly lastTurnHasTools?: boolean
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

export interface ApsisAgentProfileSnapshotLike {
  readonly revision?: number
  readonly defaultAgentId?: string
  readonly activeAgentId?: string
  readonly profiles?: readonly ApsisAgentProfileSummaryLike[]
  readonly activeUserPersonaId?: string | null
  readonly userPersonas?: readonly ApsisUserPersonaRecordLike[]
  readonly availablePresets?: readonly ApsisModePresetViewLike[]
  readonly sessions?: Readonly<Record<string, ApsisSessionAgentModeViewLike>>
  readonly customBundleBackups?: readonly ApsisCustomBundleBackupSummaryLike[]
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
  deleteProfile?(
    agentId: string,
  ): Promise<{ readonly deletedAgentId: string; readonly activeAgentId: string }>
  setActiveAgent?(agentId: string): Promise<unknown>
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
  writeManagedPersona?(agentId: string, content: string): Promise<ApsisPersonaReadResultLike>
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
  listTurnVersions?(
    sessionId: string,
  ): Promise<readonly ApsisTurnVersionEntryLike[] | ApsisTurnVersionsListResultLike>
  listCustomBundleBackups?(): Promise<readonly ApsisCustomBundleBackupSummaryLike[]>
  backupCustomBundle?(
    bundleId: string,
    note?: string,
  ): Promise<ApsisCustomBundleBackupSummaryLike>
  rollbackCustomBundle?(backupId: string): Promise<ApsisCustomBundleBackupSummaryLike>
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
  readonly fallbackThirdPartyProvider?: 'auto' | 'bocha' | 'tavily' | 'brave' | 'searxng'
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
  readonly remainingRelayHops?: number
  readonly interruptedByUser?: boolean
  readonly activeTurn?: number
  readonly currentRelayHop?: number
  readonly lastSpeakerAgentId?: string | null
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
  readonly groups?: readonly ApsisGroupSessionViewLike[]
  readonly lastError?: ApsisLastErrorLike | null
}

export interface ApsisGroupAttachmentInputLike {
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

  const agentId =
    nonEmptyString(liveSession?.agentId) ??
    nonEmptyString(memoryAgentId) ??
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
  readonly hasSnapshot: boolean
}

/**
 * Extracts background scheduler & memory dreaming activity for lightweight header status pills.
 */
export function resolveBackgroundActivityView(
  coreInfraSnapshot: ApsisCoreInfraSnapshotLike | null | undefined,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  agentId?: string | null,
): ResolvedBackgroundActivityView {
  const scheduler = coreInfraSnapshot?.scheduler
  const runningTasks = Array.isArray(scheduler?.runningTasks) ? scheduler.runningTasks : []
  const queuedTasks = Array.isArray(scheduler?.queuedTasks) ? scheduler.queuedTasks : []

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
// Safe runtime service extractor & React subscription helpers
// ---------------------------------------------------------------------------

/**
 * Safely reads the 4 optional Apsis backend client services from a Cordis context
 * via `ctx.get?.(...)`, degrading to `undefined` for any missing/disabled plugin.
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

  return {
    ...(coreInfra ? { coreInfra } : {}),
    ...(memory ? { memory } : {}),
    ...(agentProfile ? { agentProfile } : {}),
    ...(webProviders ? { webProviders } : {}),
    ...(groupChat ? { groupChat } : {}),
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
