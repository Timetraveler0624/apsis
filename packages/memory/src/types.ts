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

export type MemorySourceKind = 'session' | 'import' | 'manual' | 'solo'

export type SessionMemoryItemSource = 'remember' | 'dreaming' | 'quick_note'

export interface SessionMemoryItemSummary {
  readonly itemId: string
  readonly text: string
  readonly category: AtomicItemCategory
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
  readonly category: AtomicItemCategory
  readonly score: number
  readonly channel?: RecallMatchChannel
}

export interface RecallProvenanceBadgeItem {
  readonly itemId: string
  readonly sinceDate: string
  readonly sourceKind: MemorySourceKind
  readonly category: AtomicItemCategory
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

export interface HistoricalSessionsPreview {
  readonly agentId: string
  readonly sessionIds: readonly string[]
  readonly sessionCount: number
  readonly totalTurns: number
  readonly estimatedInputTokens: number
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
  readonly activeCount: number
  readonly coverageRatio: number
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

export interface RememberItemOptions {
  readonly text: string
  readonly category?: RememberableCategory
  readonly supersedesItemId?: string
  readonly agentId?: string
  readonly sessionId?: string
  readonly turnNumber?: number
}

export interface RememberItemResult {
  readonly saved: boolean
  readonly itemId?: string
  readonly category?: RememberableCategory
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

export interface ArchiveExpiredItemsResult {
  readonly agentId: string
  readonly archivedCount: number
  readonly archivedItemIds: readonly string[]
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
  /** Explicit session -> `agentId` bindings (strictly separate from DSH `agentPreset`). */
  readonly sessionAgents: Readonly<Record<string, string>>
  /** Sessions with interrupted deletion awaiting retry (`R2-P2-04`; treated as read-only). */
  readonly pendingDeleteSessionIds?: readonly string[]
  /** Per-agent bucketed memory state for side-by-side multi-agent UI views. */
  readonly agents: Readonly<Record<string, AgentMemoryView>>
  /** Isolated cloud-drive conflict files detected during directory scan. */
  readonly conflictFiles: readonly string[]
  readonly lastError: ApsisLastError | null
}

/** Browser-to-Host authenticated write/governance action contract (`POST /api/apsis/memory/actions`). */
export type MemoryClientActionRequest =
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
      readonly sessionId?: string
      readonly reason?: string
    }
  | {
      readonly action: 'list_session_items'
      readonly sessionId: string
      readonly agentId?: string
      readonly includeInvalidated?: boolean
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
    }
  | {
      readonly action: 'propose_growth_draft'
      readonly agentId?: string
      readonly sessionId?: string
      readonly title: string
      readonly summary?: string
      readonly proposedContent: string
      readonly targetRelPath?: string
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
    }
  | {
      readonly action: 'consolidate_historical_sessions'
      readonly agentId?: string
      readonly sessionIds?: readonly string[]
      readonly maxSessions?: number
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
