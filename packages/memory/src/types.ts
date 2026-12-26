import type { ApsisLastError } from '@apsis-ai/core-infra'

/**
 * Shared neutral contracts for `@apsis-ai/memory` (safe for both Node Host and Browser Client).
 */

export type SessionMemoryMode = 'write' | 'readonly' | 'incognito'

export type SessionMemoryModeReason = 'user' | 'fork_readonly' | 'group'

export type AtomicItemCategory =
  | 'shared_facts'
  | 'facts_and_prefs'
  | 'experiences'
  | 'observations'
  | 'passersby'

/** Journal paragraphs are searchable but never atomic write targets. */
export type IndexedMemoryCategory = AtomicItemCategory | 'journal'

export interface JournalEntry {
  readonly entryId: string
  readonly date: string
  readonly paragraphIndex: number
  readonly text: string
  readonly src: string
  readonly fileSha256: string
}

export interface ListJournalEntriesOptions {
  readonly agentId: string
  readonly offset?: number
  readonly limit?: number
}

export interface ListJournalEntriesResult {
  readonly agentId: string
  readonly entries: readonly JournalEntry[]
  readonly total: number
  readonly hasMore: boolean
}

export interface JournalMutationOptions {
  readonly agentId: string
  readonly entryId: string
  readonly expectedFileSha256: string
  readonly expectedText: string
}

export interface UpdateJournalEntryOptions extends JournalMutationOptions {
  readonly text: string
}

export interface RecentJournalNote {
  readonly date: string
  readonly text: string
}

export type MemorySourceKind = 'session' | 'import' | 'manual' | 'solo'

export type SessionMemoryItemSource = 'remember' | 'dreaming' | 'quick_note'

export interface SessionMemoryItemSummary {
  readonly itemId: string
  readonly text: string
  readonly category: IndexedMemoryCategory
  readonly src: readonly string[]
  readonly sinceDate?: string
  readonly supersedes?: string
  readonly invalidAt?: string | null
  readonly updatedAt?: number
  readonly source: SessionMemoryItemSource
}

export interface ListSessionItemsOptions {
  readonly agentId?: string
  readonly includeInvalidated?: boolean
}

export interface DeleteSessionCascadeOptions {
  readonly agentId?: string
  readonly forbidLive?: boolean
  readonly activeSessionId?: string
  /**
   * When `true`, deletes the host session JSONL logs, workspace metadata, and lineage entry
   * WITHOUT running plain-text memory cascade (used when deleting a partner so either retained
   * memory stays intact or the full partner memory partition is purged cleanly afterward).
   */
  readonly preserveMemory?: boolean
  /**
   * Partner-deletion ownership constraint (`P0-01` / `P0-02`):
   * Backend verifies under lock that the root session has an explicit persisted binding to
   * `expectedOwnerAgentId` (rejecting unbound cold sessions and other partners), that NO
   * cascaded descendant belongs to another partner, and that NO Lounge group session is touched.
   */
  readonly expectedOwnerAgentId?: string
  /** When `true`, unconditionally refuses if root or any cascaded session is a Lounge group room. */
  readonly disallowGroup?: boolean
  /**
   * Group-chat deletion ownership constraint (`R5-P0-02`):
   * When `true`, refuses deletion whenever ANY resident `Session` or `Agent` (even `status === 'idle'`)
   * exists for the root session ID, preventing teardown of a concurrently restored ordinary single chat.
   */
  readonly forbidResidentRoot?: boolean
  /**
   * Group-chat deletion ownership constraint (`R5-P0-02`):
   * Verifies under the acquired cold write lease that the persisted root session log still carries a
   * `plugin:apsis-group-chat/session` envelope matching `expectedGroupId` before mutating state or disk.
   */
  readonly expectedGroupId?: string
}

export interface AgentMemoryDiskSummary {
  readonly agentId: string
  readonly exists: boolean
  readonly hasSqliteIndex: boolean
  readonly activeItemCount: number
  readonly invalidatedItemCount: number
  readonly journalCount: number
  readonly fileCount: number
  readonly totalBytes: number
  readonly lastUpdatedAt: number | null
}

export interface PurgeAgentMemoryResult {
  readonly agentId: string
  readonly memoryDirRemoved: boolean
  readonly sqliteIndexRemoved: boolean
}

export type EmbeddingProviderMode = 'local' | 'openai_compatible' | 'gemini' | 'disabled'

export interface MemoryEmbeddingConfig {
  /**
   * - `'local'` (default): Out-of-the-box quantized multilingual MiniLM ONNX inside `worker_thread`;
   * - `'openai_compatible'`: OpenAI / Ollama (`/v1/embeddings`) / SiliconFlow / custom endpoint;
   * - `'gemini'`: Google Gemini `:batchEmbedContents` endpoint;
   * - `'disabled'`: Pure Chinese/multilingual FTS5 keyword mode.
   */
  readonly mode: EmbeddingProviderMode
  /** Explicit persisted owner of `apiBaseUrl`/`apiModel`/`apiKey` across disabled/local pauses & restarts. */
  readonly apiProvider?: '' | 'openai_compatible' | 'gemini'
  readonly localModel: string
  readonly hfEndpoint: string
  readonly apiBaseUrl: string
  readonly apiKey: string
  readonly apiModel: string
}

export interface AtomicMemoryItem {
  /** Immutable unique identifier (`m_<10hex>`, backward-compatible with `m_<6+hex>`). */
  readonly id: string
  /** Plain Markdown item body (without leading `- ` or `[已失效]` prefix). */
  readonly text: string
  /** Comma-separated origin anchors (`s_<id>#t<range>`, `import_<batch>`, `manual`, `solo`). */
  readonly src: readonly string[]
  /** Cumulative supporting evidence count (>= 1). */
  readonly proof?: number
  /** Creation / first-seen date (`YYYY-MM-DD`). */
  readonly since: string
  /** Optional item ID superseded by this item. */
  readonly supersedes?: string
  /** Invalidation date (`YYYY-MM-DD`) when superseded or retracted. */
  readonly invalidAt?: string
  /** Forward-compatible unknown `key:value` metadata tokens preserved verbatim on round-trip. */
  readonly extraMeta?: Readonly<Record<string, string>>
}

export type RecallMatchChannel = 'fts' | 'vector' | 'hybrid'

export interface RecalledItemSummary {
  readonly itemId: string
  readonly textPreview: string
  readonly sinceDate: string
  readonly sourceKind: MemorySourceKind
  readonly category: IndexedMemoryCategory
  readonly score: number
  readonly channel?: RecallMatchChannel
}

export interface RecallProvenanceBadgeItem {
  readonly itemId: string
  readonly sinceDate: string
  readonly sourceKind: MemorySourceKind
  readonly category: IndexedMemoryCategory
}

export interface HandoffSessionEntry {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: string
  readonly lastEventSeq: number
  /** Latest turn deterministic summary (`User / Latest outcome`). */
  readonly summary: string
  /** Preserved compaction summary so subsequent deterministic turn updates never overwrite it. */
  readonly compactedSummary?: string
  readonly openThreads?: string
}

export interface GrowthProposalSummary {
  readonly id: string
  readonly direction: 'agent_to_user' | 'user_to_agent'
  readonly status: 'pending' | 'accepted' | 'rejected'
  readonly createdAt: string
  readonly updatedAt?: string
  readonly title: string
  readonly summary: string
  readonly evidenceSrc: readonly string[]
  readonly userApproved?: boolean
  readonly agentApproved?: boolean
  readonly agentFeedback?: string
  readonly proposedContent?: string
  readonly targetRelPath?: string
  /** Canonical physical persona file path locked when the proposal was drafted/approved (`A-P2-09`). */
  readonly resolvedTargetFilePath?: string
  readonly backupVersionId?: string
}

export interface PersonaVersionBackupSummary {
  readonly versionId: string
  readonly proposalId: string
  readonly targetRelPath: string
  readonly createdAt: string
  readonly backupFilePath: string
}

export interface DeleteSessionCascadePreview {
  readonly sessionId: string
  readonly agentId: string
  readonly cascadedSessionIds: readonly string[]
  readonly affectedAgentIds: readonly string[]
  readonly isLive: boolean
}

export interface HistoricalSessionPreviewItem {
  readonly sessionId: string
  readonly title?: string
  readonly updatedAt?: number
  readonly turnCount: number
  readonly estimatedInputTokens: number
}

export interface PreviewHistoricalSessionsOptions {
  readonly agentId?: string
  readonly cursor?: string
  readonly limit?: number
}

export interface HistoricalSessionsPreview {
  readonly agentId: string
  readonly sessionIds: readonly string[]
  readonly sessionCount: number
  readonly totalTurns: number
  readonly estimatedInputTokens: number
  readonly items: readonly HistoricalSessionPreviewItem[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export interface DeleteSessionCascadeResult {
  readonly sessionId: string
  readonly agentId: string
  readonly generationAfterBump: number | null
  readonly cascadedSessionIds: readonly string[]
  readonly removedHandoffCount: number
  readonly strippedJournalParagraphs: number
  readonly deletedJournalFiles: number
  readonly deletedItemIds: readonly string[]
  readonly prunedMultiSourceItemIds: readonly string[]
  readonly refreshedDerivedPages: readonly string[]
  readonly purgedPersistedSessionLogs: number
}

export interface MemoryOriginExcerpt {
  readonly anchor: string
  readonly sessionId: string
  readonly turnNumber: number
  readonly userText: string
  readonly assistantText: string
}

export interface MemoryEmbeddingRuntimeStatus {
  readonly mode: EmbeddingProviderMode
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
}

export const APSIS_SESSION_DELETED_EVENT = 'apsis-session/deleted' as const

export interface ApsisSessionDeletedDetail {
  readonly primarySessionId?: string
  readonly cascadedSessionIds?: readonly string[]
  readonly source?: 'memory-cascade' | 'btw-delete'
}

export interface LinearTurnReplacementResult {
  readonly sessionId: string
  readonly agentId: string
  readonly replacedTurnNumbers: readonly number[]
  readonly invalidatedItemIds: readonly string[]
  readonly prunedMultiSourceItemIds: readonly string[]
  readonly strippedJournalParagraphs: number
  readonly rewoundDreamWatermarkTo: number | null
  readonly refreshedDerivedPages: readonly string[]
  readonly sharedFactsMutated?: boolean
}

export interface ForgetItemResult {
  readonly found: boolean
  readonly itemId: string
  readonly agentId: string
  readonly tombstoneId?: string
  readonly removedFromRelPath?: string
  readonly refreshedDerivedPages: readonly string[]
}

export type RememberableCategory = 'facts_and_prefs' | 'experiences' | 'observations'

export type RememberActionCategory = RememberableCategory | 'shared_facts'

export interface RememberItemOptions {
  readonly text: string
  readonly category?: RememberableCategory
  readonly supersedesItemId?: string
  readonly agentId?: string
  readonly sessionId?: string
  readonly turnNumber?: number
  readonly pinned?: boolean
}

export interface RememberActionOptions {
  readonly text: string
  readonly category?: RememberActionCategory
  readonly agentId?: string
  readonly supersedesItemId?: string
  readonly pinned?: boolean
}

export interface RememberItemResult {
  readonly saved: boolean
  readonly itemId?: string
  readonly category?: RememberActionCategory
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

export interface MemoryBrowserItem {
  readonly itemId: string
  readonly text: string
  readonly category: AtomicItemCategory
  readonly scope: 'agent' | 'shared'
  readonly agentId: string
  /** POSIX relative path under `memoryRootDir` (e.g. `agents/main/items/facts_and_prefs.md` or `shared/facts.md`). */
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
  readonly sourceKind: MemorySourceKind
  readonly fileMtimeMs: number
  readonly fileSha256?: string
}

export interface ListMemoryItemsOptions {
  readonly agentId?: string
  readonly scope?: 'agent' | 'shared'
  readonly category?: AtomicItemCategory
  readonly includeInvalidated?: boolean
  readonly includeArchived?: boolean
  readonly offset?: number
  readonly limit?: number
}

export interface ListMemoryItemsResult {
  readonly agentId: string
  readonly scope: 'agent' | 'shared'
  readonly items: readonly MemoryBrowserItem[]
  readonly total: number
  readonly hasMore: boolean
}

export interface SearchMemoryItemsOptions {
  readonly query: string
  readonly agentId?: string
  readonly scope?: 'all' | 'agent' | 'shared'
  readonly limit?: number
  readonly includeShared?: boolean
  readonly includeInvalidated?: boolean
  readonly bypassGreetingShortCircuit?: boolean
}

export interface MemorySearchHit extends Omit<MemoryBrowserItem, 'category'> {
  readonly category: IndexedMemoryCategory
  readonly journalEntry?: JournalEntry
  readonly textPreview: string
  readonly score: number
  readonly channel: RecallMatchChannel | 'substring'
}

export interface MemorySearchResult {
  readonly agentId: string
  readonly query: string
  readonly hits: readonly MemorySearchHit[]
  readonly total: number
  readonly timedOut: boolean
  readonly shortCircuitedGreeting: boolean
  readonly elapsedMs: number
}

export interface UpdateMemoryItemOptions {
  readonly itemId: string
  readonly text: string
  readonly agentId?: string
  readonly scope?: 'agent' | 'shared'
  readonly expectedFileMtimeMs?: number
  readonly expectedFileSha256?: string
  readonly pinned?: boolean
}

export interface UpdateMemoryItemResult {
  readonly item: MemoryBrowserItem
  readonly redactedSecrets?: number
  readonly derivedRefreshDegraded?: boolean
}

export type MemoryFileKind =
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

export interface MemoryFileEntry {
  readonly relPath: string
  readonly kind: MemoryFileKind
  readonly exists: boolean
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export interface ListMemoryFilesResult {
  readonly agentId: string
  readonly files: readonly MemoryFileEntry[]
}

export interface MemoryFileReadResult {
  readonly relPath: string
  readonly content: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly truncated: boolean
}

export interface ForgottenTombstoneEntry {
  readonly tombstoneId: string
  readonly itemId?: string
  /** Source turn anchors permanently blocked from re-extraction (`e.g. s_42#t8-12`). */
  readonly srcAnchors: readonly string[]
  /** Desensitized normalized token fingerprint (never stores raw sensitive secrets). */
  readonly tokenFingerprint: readonly string[]
  readonly createdAt: string
  readonly reason?: string
}

export interface MemoryTombstoneEntry extends ForgottenTombstoneEntry {
  readonly scope: 'agent' | 'shared'
}

export interface ListTombstonesOptions {
  readonly agentId?: string
  readonly scope?: 'agent' | 'shared'
  readonly limit?: number
}

export interface ListTombstonesResult {
  readonly agentId: string
  readonly scope: 'agent' | 'shared'
  readonly entries: readonly MemoryTombstoneEntry[]
  readonly total: number
}

export interface ListGrowthProposalsOptions {
  readonly agentId?: string
  readonly status?: 'all' | 'pending' | 'accepted' | 'rejected'
}

export type MemoryTraceEventKind = 'recall' | 'dreaming' | 'governance' | 'error'

export interface MemoryTraceEntry {
  readonly ts: string
  readonly kind: MemoryTraceEventKind
  readonly agentId?: string
  readonly sessionId?: string
  readonly action?: string
  readonly outcome?: string
  readonly queryPreview?: string
  readonly queryLength?: number
  readonly elapsedMs?: number
  readonly details?: Readonly<Record<string, unknown>>
}

export interface ReadDiagnosticTracesOptions {
  readonly agentId?: string
  readonly sessionId?: string
  readonly kind?: MemoryTraceEventKind
  readonly limit?: number
}

export interface ArchiveExpiredItemsResult {
  readonly agentId: string
  readonly archivedCount: number
  readonly archivedItemIds: readonly string[]
}

export interface ExportMemoryBundleOptions {
  /** Allow overwriting existing files inside a non-empty `destinationDir` (`false` by default -> 409). */
  readonly overwrite?: boolean
}

export interface ExportMemoryBundleResult {
  readonly exportedFiles: readonly string[]
  readonly destinationDir: string
}

export interface ImportIsomorphicOptions {
  /**
   * Required when the target agent already contains non-empty memory data (`P1-9`).
   * - `'merge'`: appends new atomic items, tombstones, and journal paragraphs without clobbering existing ones.
   * - `'replace'`: backs up existing files to `.snapshots/pre-import-<ts>/` and replaces agent files.
   */
  readonly mode?: 'merge' | 'replace'
  /**
   * Whether to also import `shared/facts.md` (`false` by default so importing into one agent never silently
   * clobbers shared facts visible to all other agents!).
   */
  readonly includeShared?: boolean
  /** Explicit source slug when importing from a multi-agent bundle into a differently named agent. */
  readonly sourceAgentId?: string
}

export interface ImportReconcileError {
  readonly agentId: string
  readonly message: string
}

export interface ImportIsomorphicResult {
  readonly importedFiles: readonly string[]
  readonly snapshotDir: string | null
  readonly modeUsed: 'merge' | 'replace'
  readonly reconcileErrors?: readonly ImportReconcileError[]
}

export interface ExportMemoryBundleActionOptions {
  readonly agentId?: string
  readonly destinationDir: string
  readonly overwrite?: boolean
}

export interface ImportMemoryBundleActionOptions {
  readonly agentId?: string
  readonly sourceBundleDir: string
  readonly sourceAgentId?: string
  readonly mode?: 'merge' | 'replace'
  readonly includeShared?: boolean
}

export interface DreamingProgressView {
  readonly done: number
  readonly total: number
  readonly phase: string
}

export interface DreamingStatusView {
  readonly state: 'idle' | 'queued' | 'running'
  readonly progress?: DreamingProgressView
  readonly lastCompletedAt?: number
  readonly processedSessions?: number
  /** Total memory items, journal blocks, or growth proposals created/updated in the last completed run. */
  readonly updatedItemsCount?: number
}

export interface MemoryIndexStats {
  readonly agentId: string
  readonly activeItemCount: number
  readonly invalidatedItemCount: number
  readonly sharedFactCount: number
  readonly indexedFileCount: number
  readonly vectorizedItemCount?: number
  readonly embeddingModelKey?: string
  readonly lastIndexedAt: number | null
}

export interface AgentMemoryView {
  readonly revision: number
  readonly agentId: string
  readonly indexStats: MemoryIndexStats
  readonly embeddingStatus?: MemoryEmbeddingRuntimeStatus
  readonly handoffEntryCount: number
  readonly lastHandoffSyncedAt: number | null
  readonly pendingGrowthProposals: readonly GrowthProposalSummary[]
  /** Optional lightweight micro-summary derived from `src:solo` items while user was away. */
  readonly soloAwaySummary: string | null
  readonly dreaming: DreamingStatusView
  /** Duplicate item IDs detected across files for this agent during reconciliation, if any. */
  readonly duplicateItemIds: readonly string[]
}

export interface ApsisMemorySnapshot {
  readonly revision: number
  readonly enabled: boolean
  readonly autoDreamOnIdle: boolean
  readonly firstEnabledAt?: number | null
  readonly defaultAgentId: string
  readonly defaultSessionMemoryMode?: SessionMemoryMode
  readonly memoryRootDir: string
  readonly externalIndexDir: string
  readonly sharePublicFacts: boolean
  readonly journalRolloverHour: number
  readonly watcherActive: boolean
  /** Active mode per live/recent session (`write` by default; locked once first turn starts). */
  readonly sessionModes: Readonly<Record<string, SessionMemoryMode>>
  /** Mode lock reason per session (`user` explicit selection, `fork_readonly` child branch, or `group` shared room). */
  readonly sessionModeReasons?: Readonly<Record<string, SessionMemoryModeReason>>
  /** Durable shared group-chat session IDs (independent of whether mode is `'readonly'` or `'incognito'`). */
  readonly groupSessionIds?: readonly string[]
  /** Seeded fork/branch session IDs (excludes unpromoted `/btw` side branches; covers both `fork_readonly` and `incognito` branches). */
  readonly forkSessionIds?: readonly string[]
  /** Explicit session -> `agentId` bindings (strictly separate from DSH `agentPreset`). */
  readonly sessionAgents: Readonly<Record<string, string>>
  /** Sessions with interrupted deletion awaiting retry (`R2-P2-04`; treated as read-only). */
  readonly pendingDeleteSessionIds?: readonly string[]
  /** Per-agent bucketed memory state for side-by-side multi-agent UI views. */
  readonly agents: Readonly<Record<string, AgentMemoryView>>
  /** Safe agent slugs whose plain-text memory partition currently exists on disk under `memory/agents/`. */
  readonly diskAgentIds?: readonly string[]
  /** Isolated cloud-drive conflict files detected during directory scan. */
  readonly conflictFiles: readonly string[]
  readonly lastError: ApsisLastError | null
}

export type SessionOpeningMemoryStatus =
  | 'disabled'
  | 'incognito'
  | 'group_ephemeral'
  | 'committed'
  | 'preview'

export interface SessionOpeningMemoryOptions {
  readonly agentId?: string
}

export interface SessionOpeningMemorySnapshot {
  readonly sessionId: string
  readonly agentId: string
  readonly status: SessionOpeningMemoryStatus
  readonly mode: SessionMemoryMode
  readonly modeReason?: SessionMemoryModeReason
  readonly sharePublicFacts: boolean
  readonly coreMarkdown: string
  readonly coreLineCount: number
  readonly sharedFacts: readonly string[]
  readonly handoffEntries: readonly string[]
  readonly soloAwaySummary: string | null
  readonly recentJournal?: RecentJournalNote | null
}

/** Browser-to-Host authenticated write/governance action contract (`POST /api/apsis/memory/actions`). */
export type MemoryClientActionRequest =
  | ({ readonly action: 'list_journal_entries' } & ListJournalEntriesOptions)
  | ({ readonly action: 'update_journal_entry' } & UpdateJournalEntryOptions)
  | ({ readonly action: 'delete_journal_entry' } & JournalMutationOptions)
  | {
      readonly action: 'set_session_mode'
      readonly sessionId: string
      readonly mode: SessionMemoryMode
    }
  | {
      readonly action: 'bind_session_agent'
      readonly sessionId: string
      readonly agentId: string
    }
  | {
      readonly action: 'forget_item'
      readonly itemId: string
      readonly agentId?: string
      readonly scope?: 'agent' | 'shared'
      readonly sessionId?: string
      readonly reason?: string
      readonly expectedText?: string
    }
  | {
      readonly action: 'list_session_items'
      readonly sessionId: string
      readonly agentId?: string
      readonly includeInvalidated?: boolean
    }
  | {
      readonly action: 'get_session_opening_memory'
      readonly sessionId: string
      readonly agentId?: string
    }
  | {
      readonly action: 'preview_delete_session'
      readonly sessionId: string
      readonly agentId?: string
    }
  | {
      readonly action: 'delete_session'
      readonly sessionId: string
      readonly agentId?: string
      readonly forbidLive?: boolean
      readonly activeSessionId?: string
      readonly preserveMemory?: boolean
      readonly expectedOwnerAgentId?: string
      readonly disallowGroup?: boolean
    }
  | {
      readonly action: 'inspect_agent_memory'
      readonly agentId: string
    }
  | {
      readonly action: 'purge_agent_memory'
      readonly agentId: string
    }
  | {
      readonly action: 'review_growth_proposal'
      readonly proposalId: string
      readonly agentId?: string
      readonly sessionId?: string
      readonly decision: 'accept' | 'reject'
      readonly feedback?: string
      readonly targetRelPath?: string
    }
  | {
      readonly action: 'rollback_persona_version'
      readonly versionId: string
      readonly agentId?: string
    }
  | {
      readonly action: 'add_quick_note'
      readonly text: string
      readonly agentId?: string
      readonly sessionId?: string
    }
  | {
      readonly action: 'run_dreaming'
      readonly agentId?: string
    }
  | {
      readonly action: 'preview_historical_sessions'
      readonly agentId?: string
      readonly cursor?: string
      readonly limit?: number
    }
  | {
      readonly action: 'consolidate_historical_sessions'
      readonly agentId?: string
      readonly sessionIds?: readonly string[]
      readonly maxSessions?: number
    }
  | {
      readonly action: 'list_memory_items'
      readonly agentId?: string
      readonly scope?: 'agent' | 'shared'
      readonly category?: AtomicItemCategory
      readonly includeInvalidated?: boolean
      readonly includeArchived?: boolean
      readonly offset?: number
      readonly limit?: number
    }
  | {
      readonly action: 'search_memory'
      readonly query: string
      readonly agentId?: string
      readonly scope?: 'all' | 'agent' | 'shared'
      readonly limit?: number
      readonly includeShared?: boolean
      readonly includeInvalidated?: boolean
      readonly bypassGreetingShortCircuit?: boolean
    }
  | {
      readonly action: 'remember_item'
      readonly text: string
      readonly category?: RememberActionCategory
      readonly agentId?: string
      readonly supersedesItemId?: string
      readonly pinned?: boolean
    }
  | {
      readonly action: 'update_memory_item'
      readonly itemId: string
      readonly text: string
      readonly agentId?: string
      readonly scope?: 'agent' | 'shared'
      readonly expectedFileMtimeMs?: number
      readonly expectedFileSha256?: string
      readonly pinned?: boolean
    }
  | {
      readonly action: 'list_memory_files'
      readonly agentId?: string
    }
  | {
      readonly action: 'read_memory_file'
      readonly relPath: string
      readonly agentId?: string
    }
  | {
      readonly action: 'list_tombstones'
      readonly agentId?: string
      readonly scope?: 'agent' | 'shared'
      readonly limit?: number
    }
  | {
      readonly action: 'list_growth_proposals'
      readonly agentId?: string
      readonly status?: 'all' | 'pending' | 'accepted' | 'rejected'
    }
  | {
      readonly action: 'list_persona_versions'
      readonly agentId?: string
    }
  | {
      readonly action: 'read_diagnostic_traces'
      readonly agentId?: string
      readonly sessionId?: string
      readonly kind?: MemoryTraceEventKind
      readonly limit?: number
    }
  | {
      readonly action: 'export_bundle'
      readonly agentId?: string
      readonly destinationDir: string
      readonly overwrite?: boolean
    }
  | {
      readonly action: 'import_bundle'
      readonly agentId?: string
      readonly sourceBundleDir: string
      readonly sourceAgentId?: string
      readonly mode?: 'merge' | 'replace'
      readonly includeShared?: boolean
    }
  | {
      readonly action: 'clear_last_error'
    }

/** UI contract for `source: { kind: 'apsis:memory-recall', form: 'recall', ... }` validated against `ContextBody.tsx`. */
export interface ApsisMemoryRecallReference {
  readonly label: string
  readonly retainedMessages: number
  readonly omittedMessages: number
  readonly truncated: boolean
}

export interface ApsisMemoryRecallMessageSource {
  readonly kind: 'apsis:memory-recall'
  readonly form: 'recall'
  readonly references: readonly ApsisMemoryRecallReference[]
  readonly agentId: string
  readonly itemIds: readonly string[]
  /** Rich provenance persisted directly in the session log for Phase 4 message badges. */
  readonly items: readonly RecallProvenanceBadgeItem[]
  /** Optional group-chat visibility scope (`Phase 3` private isolation guard). */
  readonly visibleTo?: string
}

export interface SelfModelSelectionRef {
  /** `'follow_agent_primary'` dynamically follows the Agent's main model; `'custom'` uses explicit provider/model. */
  readonly mode: 'follow_agent_primary' | 'custom'
  readonly provider: string
  readonly model: string
}

export interface MemoryEditableSettings {
  enabled: boolean
  memoryRootDir: string
  defaultAgentId: string
  defaultSessionMemoryMode?: SessionMemoryMode
  sharePublicFacts: boolean
  journalRolloverHour: number
  recallTimeoutMs: number
  maxRecalledItems: number
  enableAwaySoloSummary: boolean
  archiveInvalidatedAfterDays?: number
  selfCognitionModel: SelfModelSelectionRef
  embedding?: MemoryEmbeddingConfig
}
