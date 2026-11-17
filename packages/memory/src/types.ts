/**
 * Shared neutral contracts for `@apsis-ai/memory` (safe for both Node Host and Browser Client).
 */

export type SessionMemoryMode = 'write' | 'readonly' | 'incognito'

export type AtomicItemCategory =
  | 'shared_facts'
  | 'facts_and_prefs'
  | 'experiences'
  | 'observations'
  | 'passersby'

export type MemorySourceKind = 'session' | 'import' | 'manual' | 'solo'

export interface AtomicMemoryItem {
  /** Immutable unique identifier (`m_<hex>`). */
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
}

export interface RecalledItemSummary {
  readonly itemId: string
  readonly textPreview: string
  readonly sinceDate: string
  readonly sourceKind: MemorySourceKind
  readonly category: AtomicItemCategory
  readonly score: number
}

export interface SessionRecallTurnRecord {
  readonly sessionId: string
  readonly turn: number
  readonly timestamp: number
  readonly items: readonly RecalledItemSummary[]
}

export interface HandoffSessionEntry {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: string
  readonly lastEventSeq: number
  readonly summary: string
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
}

export interface DreamingStatusView {
  readonly state: 'idle' | 'queued' | 'running'
  readonly activeAgentId?: string
  readonly lastCompletedAt?: number
  readonly processedSessions?: number
}

export interface MemoryIndexStats {
  readonly agentId: string
  readonly activeItemCount: number
  readonly invalidatedItemCount: number
  readonly sharedFactCount: number
  readonly indexedFileCount: number
  readonly lastIndexedAt: number | null
}

export interface ApsisMemorySnapshot {
  readonly defaultAgentId: string
  readonly memoryRootDir: string
  readonly externalIndexDir: string
  readonly sharePublicFacts: boolean
  readonly journalRolloverHour: number
  /** Active mode per live session (`write` by default). */
  readonly sessionModes: Readonly<Record<string, SessionMemoryMode>>
  /** Most recent recall trace per session (for lightweight UI provenance badge). */
  readonly recentRecallsBySession: Readonly<Record<string, readonly SessionRecallTurnRecord[]>>
  readonly dreaming: DreamingStatusView
  readonly pendingGrowthProposals: readonly GrowthProposalSummary[]
  readonly lastHandoffSyncedAt: number | null
  readonly handoffEntryCount: number
  /** Optional lightweight micro-summary derived from `src:solo` items while user was away. */
  readonly soloAwaySummary: string | null
  /** Isolated cloud-drive conflict files detected during directory scan. */
  readonly conflictFiles: readonly string[]
  readonly indexStats: MemoryIndexStats
}

export type ApsisMemorySseFrame =
  | { readonly type: 'baseline'; readonly snapshot: ApsisMemorySnapshot }
  | { readonly type: 'changed'; readonly snapshot: ApsisMemorySnapshot }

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
  sharePublicFacts: boolean
  journalRolloverHour: number
  recallTimeoutMs: number
  maxRecalledItems: number
  enableAwaySoloSummary: boolean
  selfCognitionModel: SelfModelSelectionRef
}
