import type { IncomingMessage } from 'node:http'
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import {
  DailyBackgroundBudgetExceededError,
  PreemptedByForegroundError,
  SchedulerDisposedError,
  StaleGenerationError,
  resolveConnectionRequestRejection,
  TaskCancelledError,
  writeJsonAtomicSync,
  type ApsisFieldUiMeta,
  type ApsisLastError,
  type HostConnectionAuthLike,
  type ModelRouteConfig,
} from '@apsis-ai/core-infra'
import { Context, symbols as cordisSymbols, type Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  Session,
  SessionEvent,
  SessionId,
  SessionMessageProjection,
} from '@deepseek-ai/dsh-session'
import { appendPluginRecord, foldSurface, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  CasConflictError,
  CasFileStore,
  MemoryFileWatcher,
  normalizeLf,
  readFileWithShaReadOnly,
} from './cas-fs.js'
import {
  buildDeterministicSessionHandoff,
  buildDeterministicSessionHandoffFromTurns,
  buildFrozenMemoryPromptSection,
  buildHandoffFromCompactionSummary,
  hasSharedFactsSection,
  parseFrozenMemoryPromptSection,
  parseHandoffDocument,
  serializeHandoffDocument,
  upsertHandoffEntry,
  type HandoffDocument,
} from './handoff.js'
import {
  checkJournalEntryLiveness,
  findJournalEntry,
  getCachedJournalDayCount,
  isJournalDate,
  iterateJournal,
  journalDateFromId,
  journalDates,
  mutateJournal,
  readJournalDay,
  type JournalDayLivenessCache,
  type JournalDayStatEntry,
  type JournalLiveness,
} from './journal.js'
import { MemoryIndexWorkerClient, type SearchFtsOptions, type SearchFtsOutcome } from './index-worker/client.js'
import {
  assertNoSymlinksInMemorySubtree,
  assertSafeAgentSlug,
  computeJournalDate,
  createMemoryTopology,
  isSyncConflictFilename,
  removeContainedMemoryDirSync,
  resolveAllowedMemoryPath,
  toPosixRelPath,
  type MemoryStorageTopology,
} from './layout.js'
import {
  appendAtomicItems,
  classifyMemorySourceKind,
  extractAtomicItems,
  generateDeterministicItemId,
  normalizeUntaggedBullets,
  parseAtomicDocument,
  serializeAtomicDocument,
  upsertAtomicItemsById,
  type AtomicDocNode,
} from './parser/atomic-items.js'
import { reconcileDerivedPageManualEdit, serializeDerivedPage } from './parser/derived-page.js'
import {
  exportMemoryBundle,
  importIsomorphicBundle,
  type ExportMemoryBundleOptions,
  type ExportMemoryBundleResult,
  type ImportIsomorphicOptions,
  type ImportIsomorphicResult,
} from './porter.js'
import {
  buildMemoryRecallUserMessage,
  buildSoloAwayMicroSummary,
  parseGrowthProposalsMarkdown,
} from './recall-builder.js'
import {
  computeActionableClosedTurnSeq,
  deriveLastDreamingOutcomeFromPersistedState,
  doesCompactionOverlapDisabledRanges,
  estimatePromptTokens,
  extractAuthenticIncrementalTurns,
  isHeartbeatSoloSession,
  loadPersistedDreamingState,
  loadPersistedDreamingStateForWrite,
  previewDreamingActionability,
  runIncrementalDreaming,
  withArchiveDatePreservingOutcome,
  type DreamingLlmCallInput,
  type DreamingLlmCallOutput,
  type DreamSessionInput,
  type PersistedDreamingState,
  type RunDreamingResult,
} from './dreaming.js'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  normalizeEmbeddingConfig,
} from './embedding/index.js'
import {
  archiveExpiredInvalidatedItemsSync,
  assertHostSessionsPersistenceDeletableAsync,
  collectCascadedSessionIds,
  computeTimeWindowDisabledSeqRanges,
  executeExplicitForgetItemSync,
  executeLinearTurnReplacementSync,
  executeSessionMemoryCascadeSync,
  extractReplacedTurnsFromLog,
  extractRootUserMessageId,
  extractSessionLogGovernanceMeta,
  filterPurgedItemsFromRecallMessages,
  getPendingDeleteSessionSet,
  hasPromotedBtwRecord,
  isSeededForkSession,
  isUserConversationReplacementEvent,
  loadGovernanceMeta,
  loadSessionLineageLedger,
  markLineageQuarantinedInGovernanceMeta,
  mergeDisabledRangeLists,
  mergeDisabledSeqRanges,
  purgeHostSessionArtifactsAsync,
  readGovernanceMetaReadOnly,
  readSessionLineageLedgerReadOnly,
  recordMemoryEnabledStateInGovernanceMeta,
  redactPurgedRecallNodesOnSession,
  regenerateAgentDerivedPagesSync,
  removeSessionsFromLineageLedger,
  resolveLocalForkStartSeq,
  saveSessionLineageLedger,
  saveSuppressedDerivedKeysSync,
  teardownLiveHostSessionsAsync,
  upsertSessionLineageEntry,
  type DerivedPageScope,
  type ExtractedSessionLogGovernanceMeta,
  type PersistedMemoryGovernanceMeta,
  type PersistedSessionLineageEntry,
} from './governance.js'
import {
  filterVisibleGrowthProposals,
  listPersonaVersionBackups,
  parseGrowthProposalRecords,
  reviewAndApplyGrowthProposal,
  rollbackPersonaToVersion,
  type GrowthProposalRecord,
  type ResolvePersonaFileGuardOptions,
  type ReviewGrowthProposalResult,
} from './growth-cards.js'
import { sanitizeSecrets } from './sanitizer.js'
import { mountMemoryWebRoutes, type MemoryWebBridgeHandle } from './sse-bridge.js'
import { prepareFtsSearchQuery, tokenizeForFtsIndex } from './tokenizer.js'
import {
  isBlockedByTombstone,
  readAgentTombstones,
  readAgentTombstonesReadOnly,
} from './tombstone.js'
import { MemoryTraceLogger, type MemoryTraceEntry, type MemoryTraceEventKind } from './trace-logger.js'
import {
  APSIS_SESSION_DELETED_EVENT,
  type AgentMemoryDiskSummary,
  type AgentMemoryView,
  type ApsisMemorySnapshot,
  type ApsisSessionDeletedDetail,
  type ArchiveExpiredItemsResult,
  type AtomicItemCategory,
  type IndexedMemoryCategory,
  type JournalEntry,
  type JournalMutationOptions,
  type ListJournalEntriesOptions,
  type ListJournalEntriesResult,
  type UpdateJournalEntryOptions,
  type AtomicMemoryItem,
  type DeleteSessionCascadeOptions,
  type DeleteSessionCascadePreview,
  type DeleteSessionCascadeResult,
  type DreamingStatusView,
  type ForgetItemResult,
  type GrowthProposalSummary,
  type HistoricalSessionPreviewItem,
  type HistoricalSessionsPreview,
  type LinearTurnReplacementResult,
  type ListMemoryFilesResult,
  type ListMemoryItemsOptions,
  type ListMemoryItemsResult,
  type ListSessionItemsOptions,
  type ListTombstonesOptions,
  type ListTombstonesResult,
  type MemoryBrowserItem,
  type MemoryClientActionRequest,
  type MemoryEmbeddingConfig,
  type MemoryEmbeddingRuntimeStatus,
  type MemoryFileEntry,
  type MemoryFileKind,
  type MemoryFileReadResult,
  type MemoryIndexStats,
  type MemoryOriginExcerpt,
  type MemorySearchHit,
  type MemorySearchResult,
  type MemoryTombstoneEntry,
  type PersonaVersionBackupSummary,
  type PreviewHistoricalSessionsOptions,
  type PurgeAgentMemoryResult,
  type RememberActionOptions,
  type RememberableCategory,
  type RememberItemOptions,
  type RememberItemResult,
  type SearchMemoryItemsOptions,
  type SelfModelSelectionRef,
  type SessionMemoryItemSource,
  type SessionMemoryItemSummary,
  type SessionMemoryMode,
  type SessionMemoryModeReason,
  type SessionOpeningMemoryOptions,
  type SessionOpeningMemorySnapshot,
  type SessionOpeningMemoryStatus,
  type UpdateMemoryItemOptions,
  type UpdateMemoryItemResult,
} from './types.js'

export * from './cas-fs.js'
export * from './dreaming.js'
export * from './embedding/index.js'
export * from './governance.js'
export * from './growth-cards.js'
export * from './handoff.js'
export * from './index-worker/client.js'
export * from './layout.js'
export * from './parser/atomic-items.js'
export * from './parser/derived-page.js'
export * from './parser/journal-doc.js'
export * from './porter.js'
export * from './recall-builder.js'
export * from './sanitizer.js'
export * from './sse-bridge.js'
export * from './tokenizer.js'
export * from './tombstone.js'
export * from './trace-logger.js'
export * from './types.js'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-memory/session-mode': {
      readonly mode: SessionMemoryMode
      readonly reason?: SessionMemoryModeReason
    }
    'plugin:apsis-memory/agent-binding': {
      readonly agentId: string
    }
    'plugin:apsis-memory/disabled-window': {
      readonly startSeq: number
      readonly endSeq: number
    }
  }
}

export class SessionModeLockedError extends Error {
  readonly code = 'APSIS_MEMORY_SESSION_MODE_LOCKED' as const
  readonly statusCode = 409 as const
  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" has already started; memory mode is locked for the lifetime of this session. Open a new session to switch modes.`,
    )
    this.name = 'SessionModeLockedError'
  }
}

export class SessionMemoryPermissionError extends Error {
  readonly code = 'APSIS_MEMORY_PERMISSION_DENIED' as const
  readonly statusCode = 403 as const
  readonly mode: SessionMemoryMode
  constructor(sessionId: string, mode: SessionMemoryMode, action: 'read' | 'write') {
    super(`Session "${sessionId}" is in "${mode}" memory mode; memory ${action} operations are disabled.`)
    this.name = 'SessionMemoryPermissionError'
    this.mode = mode
  }
}

export class ActiveSessionDeleteForbiddenError extends Error {
  readonly code = 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN' as const
  readonly statusCode = 409 as const
  constructor(sessionId: string, reason?: string) {
    super(
      reason ??
        `[apsis-memory] Session "${sessionId}" is currently active or live and cannot be deleted.`,
    )
    this.name = 'ActiveSessionDeleteForbiddenError'
  }
}

function badRequestError(message: string): Error {
  return Object.assign(new Error(message), {
    statusCode: 400,
    code: 'APSIS_MEMORY_BAD_REQUEST',
  })
}

function conflictError(message: string): Error {
  return Object.assign(new Error(message), {
    statusCode: 409,
    code: 'APSIS_MEMORY_CONFLICT',
  })
}

function forbiddenError(message: string): Error {
  return Object.assign(new Error(message), {
    statusCode: 403,
    code: 'APSIS_MEMORY_PERMISSION_DENIED',
  })
}

function notFoundError(message: string): Error {
  return Object.assign(new Error(message), {
    statusCode: 404,
    code: 'APSIS_MEMORY_NOT_FOUND',
  })
}

function serviceUnavailableError(message: string): Error {
  return Object.assign(new Error(message), {
    statusCode: 503,
    code: 'APSIS_MEMORY_SERVICE_UNAVAILABLE',
  })
}

const MAX_READ_MEMORY_FILE_BYTES = 128 * 1024
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/
const SAFE_MD_BASENAME_RE = /^[^./\\][^/\\]*\.md$/iu

function readFileBoundedUtf8(
  absPath: string,
  sizeBytes: number,
  maxBytes = MAX_READ_MEMORY_FILE_BYTES,
): { readonly content: string; readonly truncated: boolean } {
  const truncated = sizeBytes > maxBytes
  const bytesToRead = Math.max(0, Math.min(sizeBytes, maxBytes))
  if (bytesToRead === 0) {
    return { content: '', truncated: false }
  }
  const buf = Buffer.allocUnsafe(bytesToRead)
  const fd = openSync(absPath, 'r')
  let totalRead = 0
  try {
    while (totalRead < bytesToRead) {
      const n = readSync(fd, buf, totalRead, bytesToRead - totalRead, totalRead)
      if (n <= 0) break
      totalRead += n
    }
  } finally {
    closeSync(fd)
  }
  let validLen = totalRead
  if (truncated && validLen > 0) {
    let idx = validLen - 1
    while (idx >= 0 && validLen - idx <= 4 && (buf[idx]! & 0xc0) === 0x80) {
      idx -= 1
    }
    if (idx >= 0) {
      const lead = buf[idx]!
      const expectedLen =
        (lead & 0x80) === 0
          ? 1
          : (lead & 0xe0) === 0xc0
            ? 2
            : (lead & 0xf0) === 0xe0
              ? 3
              : (lead & 0xf8) === 0xf0
                ? 4
                : 1
      if (validLen - idx < expectedLen) {
        validLen = idx
      }
    }
  }
  return {
    content: normalizeLf(buf.subarray(0, validLen).toString('utf8')),
    truncated,
  }
}

function uiMeta(meta: ApsisFieldUiMeta): ApsisFieldUiMeta {
  return meta
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

function isForegroundAgent(agent: Agent): boolean {
  return agent.session?.header?.origin !== 'subagent'
}

export interface ApsisMemoryService {
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly isDisposed: boolean

  getDefaultAgentId(): string
  resolveAgentIdForSession(sessionOrId: Session | string): string
  /** Bind a blank session to an explicit `agentId` slug (strictly separate from DSH `agentPreset`). */
  bindSessionToAgent(sessionOrId: Session | string, agentId: string): void

  getSessionMode(sessionOrId: Session | string): SessionMemoryMode
  getSessionModeReason(sessionOrId: Session | string): SessionMemoryModeReason | undefined
  /** Whether the global long-term memory system is currently enabled. */
  isMemoryEnabled(): boolean
  /** Whether cross-partner shared public facts (`shared/facts.md`) are currently enabled. */
  isSharePublicFactsEnabled(): boolean
  /**
   * Determine the memory mode a task-handoff session must inherit from its source session (`A-P2-05`):
   * preserves `incognito` / `readonly` and shields conversations produced while memory was disabled.
   */
  resolveInheritedHandoffMemoryMode(sessionOrId: Session | string): SessionMemoryMode
  /** Select session memory mode BEFORE the first turn starts; throws `SessionModeLockedError` once started. */
  setSessionMode(sessionOrId: Session | string, mode: SessionMemoryMode): void
  /** System-only unilateral `write -> readonly` downgrade used on child fork branch detection (`Option ②`). */
  lockSessionReadonlyOnFork(sessionOrId: Session | string, boundarySeq?: number): void
  /**
   * Monotonically lock a fork or `/btw` child session to `'readonly'` or `'incognito'`
   * (never upgrading `'incognito'` to `'readonly'` or `'write'`), persisting both
   * `plugin:apsis-memory/session-mode` (`ignorable: true`) and `.session-lineage.json`.
   */
  lockForkSessionMode(
    sessionOrId: Session | string,
    mode: 'readonly' | 'incognito',
    parentOrOptions?:
      | string
      | {
          readonly parentSessionId?: string
          readonly agentId?: string
          readonly isBtwSession?: boolean
          readonly isSeededFork?: boolean
        },
  ): void
  /**
   * Record that an `/btw` branch has been promoted into an independent formal session so
   * deleting its original parent will NOT cascade-delete it, while preserving its locked memory mode.
   */
  markBtwSessionPromoted(sessionOrId: Session | string): void

  reconcileAgentIndex(
    agentId?: string,
    forceFull?: boolean,
    persistNormalizedManualTags?: boolean,
  ): Promise<MemoryIndexStats>
  /** Flush any pending quiet-window derived-page pins and untagged bullet ID writebacks immediately. */
  flushQuietMaintenance(agentId?: string): Promise<void>
  searchMemory(
    options: SearchFtsOptions & { readonly agentId?: string; readonly sessionId?: string },
  ): Promise<SearchFtsOutcome>
  /**
   * Pure read-only helper rendering one specific agent's frozen private memory snapshot
   * (`CORE.md` + `HANDOFF.md` + optional `shared/facts.md`) for isolated speaker prompt assembly
   * in multi-agent group chat without polluting shared session state.
   */
  buildFrozenMemoryForAgent(
    agentId: string,
    options?: {
      readonly sessionId?: string
      readonly includeShared?: boolean
      readonly includeUsageGuide?: boolean
      readonly sessionMode?: 'write' | 'readonly'
    },
  ): string
  runDreaming(options?: {
    readonly agentId?: string
    readonly sessions?: readonly DreamSessionInput[]
    readonly maxSessionsPerRun?: number
    readonly maxTokensPerRun?: number
    readonly customInvokeLlm?: (input: DreamingLlmCallInput) => Promise<DreamingLlmCallOutput>
    readonly agentPrimaryModel?: ModelRouteConfig | null
    readonly agentPersonaPrompt?: string
  }): Promise<RunDreamingResult>
  /** Inspect unmanaged pre-memory historical sessions and estimate token cost without calling LLM (`R2-P1-03`, `R3-P3-03`). */
  previewHistoricalSessions(
    options?: string | PreviewHistoricalSessionsOptions,
  ): Promise<HistoricalSessionsPreview>
  /** Explicitly opt in to consolidating unmanaged pre-memory historical sessions (`R2-P1-03`). */
  consolidateHistoricalSessions(options?: {
    readonly agentId?: string
    readonly sessionIds?: readonly string[]
    readonly maxSessions?: number
  }): Promise<RunDreamingResult>
  addQuickNote(text: string, agentId?: string, sessionId?: string): Promise<{ readonly itemId: string }>
  /** Actively persist or supersede an atomic memory item on the spot with session provenance & governance guards. */
  rememberItem(options: RememberItemOptions): Promise<RememberItemResult>
  /** Persist a memory item across agent categories or `shared_facts` (used by Batch 5 Memory Page). */
  rememberActionItem(options: RememberActionOptions): Promise<RememberItemResult>
  listJournalEntries(options: ListJournalEntriesOptions): ListJournalEntriesResult
  updateJournalEntry(options: UpdateJournalEntryOptions): Promise<JournalEntry>
  deleteJournalEntry(options: JournalMutationOptions): Promise<{ deleted: boolean }>
  /** Browse paginated atomic memory items from plaintext ledgers. */
  listMemoryItems(options?: ListMemoryItemsOptions): ListMemoryItemsResult
  /** Interactive memory search with enriched browser metadata and optional greeting bypass / invalidated search. */
  searchMemoryItems(options: SearchMemoryItemsOptions): Promise<MemorySearchResult>
  /** In-place CAS edit of an atomic memory item (`items/*.md` or `shared/facts.md`). */
  updateMemoryItem(options: UpdateMemoryItemOptions): Promise<UpdateMemoryItemResult>
  /** List allowlisted readable plain-text memory files for an agent (no arbitrary host paths). */
  listMemoryFiles(agentId?: string): ListMemoryFilesResult
  /** Safely read an allowlisted plain-text memory file (up to 128 KiB UTF-8). */
  readMemoryFile(relPath: string, agentId?: string): MemoryFileReadResult
  /** List recent forgotten tombstone entries (newest first). */
  listTombstones(options?: ListTombstonesOptions): ListTombstonesResult
  /** Pure read-only query returning memory items attributed to a specific session (`remember` / `dreaming` / `quick_note`). */
  listSessionItems(
    sessionId: string,
    options?: ListSessionItemsOptions,
  ): Promise<readonly SessionMemoryItemSummary[]>
  /** Pure read-only inspection of the static opening memory backdrop (`CORE`, `HANDOFF`, `shared/facts`, away summary) for a session. */
  getSessionOpeningMemory(
    sessionId: string,
    options?: SessionOpeningMemoryOptions,
  ): Promise<SessionOpeningMemorySnapshot>
  syncSessionHandoff(agent: Agent): void

  // --- Step 2B-2 Governance, Deletion, Tombstones & Growth Cards ---
  reconcileSessionTurnReplacement(options: {
    readonly sessionId: string
    readonly agentId?: string
    readonly replacedTurnNumbers: readonly number[]
    readonly rewindDreamSeqTo?: number
  }): Promise<LinearTurnReplacementResult>
  /**
   * Awaitable per-replacement-event memory rollback (deduplicated with the `session/event` hook
   * and still executed even when the session is currently in `readonly` mode if stored items cite the replaced turn).
   */
  reconcileReplacementEvent(
    sessionOrId: Session | string,
    replacementEvent: SessionEvent,
  ): Promise<LinearTurnReplacementResult | null>
  previewDeleteSessionCascade(
    sessionId: string,
    options?: { readonly agentId?: string },
  ): Promise<DeleteSessionCascadePreview>
  deleteSessionCascade(
    sessionId: string,
    options?: DeleteSessionCascadeOptions,
  ): Promise<DeleteSessionCascadeResult>
  /** Register an explicit lifecycle disposer for custom-hosted live sessions outside `ReactLoopAgent`. */
  registerSessionDisposer(
    sessionId: string,
    dispose: () => Promise<void> | void,
  ): () => void
  forgetItem(
    itemId: string,
    options?: {
      readonly agentId?: string
      readonly scope?: 'agent' | 'shared'
      readonly sessionId?: string
      readonly reason?: string
      readonly expectedText?: string
    },
  ): Promise<ForgetItemResult>
  archiveExpiredItems(options?: {
    readonly agentId?: string
    readonly archiveAfterDays?: number
    readonly todayDate?: string
  }): Promise<ArchiveExpiredItemsResult>
  wipeExternalSqliteIndex(agentId?: string): Promise<void>
  /** Pure read-only list of safe agent slugs that have plain-text memory or external SQLite index directories on disk. */
  listDiskAgentIds(): readonly string[]
  /** Pure read-only disk summary of an agent's memory partition without creating any scaffold files. */
  inspectAgentMemorySummary(agentId: string): AgentMemoryDiskSummary
  /** Pre-flight guard verifying an agent has no active turns, Dreaming, or concurrent purge (used by both retain and purge delete modes). */
  assertAgentIdleForPartnerMutation(agentId: string): void
  /** Remove stale in-memory & lineage session-agent bindings targeting a deleted partner so blank sessions cannot resurrect its partition. */
  clearSessionAgentBindingsForAgent(agentId: string): number
  /** Pre-flight guard verifying an agent partition can safely be purged (no open turn, not default, no symlinks). */
  assertAgentMemoryPurgeable(
    agentId: string,
    options?: {
      readonly allowActiveProfile?: boolean
      readonly requireAgentProfileService?: boolean
    },
  ): void
  /**
   * Permanently remove an agent's plain-text memory directory and external SQLite shadow index
   * after cleanly cancelling timers/dreaming and disposing its SQLite worker (refuses default agent & symlinks).
   */
  purgeAgentMemory(
    agentId: string,
    options?: {
      readonly allowActiveProfile?: boolean
      readonly requireAgentProfileService?: boolean
    },
  ): Promise<PurgeAgentMemoryResult>

  listGrowthProposals(agentId?: string): readonly GrowthProposalRecord[]
  reviewGrowthProposal(
    proposalId: string,
    options: {
      readonly agentId?: string
      readonly sessionId?: string
      readonly actor: 'user' | 'agent'
      readonly decision: 'accept' | 'reject'
      readonly feedback?: string
      readonly targetRelPath?: string
      readonly explicitPersonaFilePath?: string
    },
  ): Promise<ReviewGrowthProposalResult>
  listPersonaVersions(agentId?: string): readonly PersonaVersionBackupSummary[]
  rollbackPersonaVersion(versionId: string, agentId?: string): Promise<PersonaVersionBackupSummary>

  exportBundle(
    destinationDir: string,
    agentId?: string,
    options?: ExportMemoryBundleOptions,
  ): ExportMemoryBundleResult
  importBundle(
    sourceBundleDir: string,
    agentId?: string,
    options?: ImportIsomorphicOptions,
  ): Promise<ImportIsomorphicResult>

  reportError(where: string, err: unknown): ApsisLastError
  clearLastError(): void
  /** Read externalized diagnostic flight-recorder entries (`$DSH_HOME/logs/memory-trace.jsonl`) for AI troubleshooting. */
  readDiagnosticTraces(options?: {
    readonly limit?: number
    readonly agentId?: string
    readonly sessionId?: string
    readonly kind?: MemoryTraceEventKind
  }): readonly MemoryTraceEntry[]

  getSnapshot(): ApsisMemorySnapshot
  subscribe(listener: (snapshot: ApsisMemorySnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisMemory: ApsisMemoryService
  }
  interface Events {
    'apsis-session/deleted'(sessionId: SessionId, detail?: ApsisSessionDeletedDetail): void
  }
}

const SelfModelRefSchema = z.object({
  mode: z.union(['follow_agent_primary', 'custom']).default('follow_agent_primary'),
  provider: z.string().default(''),
  model: z.string().default(''),
})

const EmbeddingConfigSchema = z.object({
  mode: z.union(['local', 'openai_compatible', 'gemini', 'disabled']).default('local'),
  apiProvider: z.union(['', 'openai_compatible', 'gemini']).default('').hidden(),
  localModel: z.string().default(DEFAULT_LOCAL_EMBEDDING_MODEL),
  hfEndpoint: z.string().default('https://huggingface.co'),
  apiBaseUrl: z.string().default('https://api.openai.com/v1'),
  apiKey: z.string().role('secret').default(''),
  apiModel: z.string().default('text-embedding-3-small'),
})

/** Default idle debounce window before automatic background Dreaming runs (M2: 30 minutes). */
export const DEFAULT_IDLE_DREAM_DELAY_MS = 30 * 60 * 1000
/** Default startup delay before checking local lineage for leftover undreamed sessions (M2: 15 seconds). */
export const DEFAULT_BOOT_SWEEP_DELAY_MS = 15_000

export const Config = z.object({
  enabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'general',
        order: 10,
        i18nKey: 'apsis.memory.fields.enabled',
      }),
    ),
  /** Storage root is fixed at plugin boot (not volatile). */
  memoryRootDir: z
    .string()
    .default('')
    .extra(
      'apsisUi',
      uiMeta({
        group: 'storage',
        order: 20,
        i18nKey: 'apsis.memory.fields.memoryRootDir',
      }),
    ),
  externalIndexRootDir: z.string().hidden(),
  externalModelsCacheDir: z.string().hidden(),
  externalTraceLogFile: z.string().hidden(),
  /** Known user/agent display names or aliases safe for vocative greeting short-circuit (`Carry-Over #1`). */
  knownVocatives: z.array(z.string()).default([]).volatile().hidden(),
  /** Quiet window (ms) before untagged user bullets in `.md` files receive persistent `<!-- id:m_... -->` tags. */
  manualTagWritebackQuietMs: z.number().default(45_000).hidden(),
  autoDreamOnIdle: z.boolean().default(true).volatile().hidden(),
  idleDreamDelayMs: z
    .number()
    .min(250)
    .max(24 * 60 * 60 * 1000)
    .default(DEFAULT_IDLE_DREAM_DELAY_MS)
    .volatile()
    .hidden(),
  bootSweepDelayMs: z
    .number()
    .min(250)
    .max(10 * 60 * 1000)
    .default(DEFAULT_BOOT_SWEEP_DELAY_MS)
    .hidden(),
  maxDreamSessionsPerRun: z.number().default(3).hidden(),
  maxDreamTokensPerRun: z.number().default(24_000).hidden(),
  archiveInvalidatedAfterDays: z.number().min(1).max(3650).default(30).volatile().hidden(),
  defaultAgentId: z
    .string()
    .default('default')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'general',
        order: 15,
        i18nKey: 'apsis.memory.fields.defaultAgentId',
      }),
    ),
  defaultSessionMemoryMode: z
    .union([z.const('write'), z.const('readonly'), z.const('incognito')])
    .default('write')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'general',
        order: 18,
        i18nKey: 'apsis.memory.fields.defaultSessionMemoryMode',
      }),
    ),
  sharePublicFacts: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'privacy',
        order: 30,
        i18nKey: 'apsis.memory.fields.sharePublicFacts',
      }),
    ),
  journalRolloverHour: z
    .number()
    .min(0)
    .max(12)
    .default(4)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'journal',
        order: 40,
        advanced: true,
        i18nKey: 'apsis.memory.fields.journalRolloverHour',
      }),
    ),
  recallTimeoutMs: z
    .number()
    .min(100)
    .max(5000)
    .default(800)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'retrieval',
        order: 50,
        advanced: true,
        i18nKey: 'apsis.memory.fields.recallTimeoutMs',
      }),
    ),
  maxRecalledItems: z
    .number()
    .min(1)
    .max(8)
    .default(3)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'retrieval',
        order: 55,
        advanced: true,
        i18nKey: 'apsis.memory.fields.maxRecalledItems',
      }),
    ),
  enableAwaySoloSummary: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'experience',
        order: 60,
        i18nKey: 'apsis.memory.fields.enableAwaySoloSummary',
      }),
    ),
  selfCognitionModel: SelfModelRefSchema.default({
    mode: 'follow_agent_primary',
    provider: '',
    model: '',
  })
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'models',
        order: 70,
        advanced: true,
        i18nKey: 'apsis.memory.fields.selfCognitionModel',
      }),
    ),
  embedding: EmbeddingConfigSchema.default({
    mode: 'local',
    localModel: DEFAULT_LOCAL_EMBEDDING_MODEL,
    hfEndpoint: 'https://huggingface.co',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    apiModel: 'text-embedding-3-small',
  })
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'models',
        order: 75,
        advanced: true,
        i18nKey: 'apsis.memory.fields.embedding',
      }),
    ),
})

export interface Config {
  enabled?: Volatile<boolean> | boolean
  memoryRootDir?: string
  externalIndexRootDir?: string
  externalModelsCacheDir?: string
  externalTraceLogFile?: string
  knownVocatives?: Volatile<readonly string[]> | readonly string[]
  manualTagWritebackQuietMs?: number
  autoDreamOnIdle?: Volatile<boolean> | boolean
  idleDreamDelayMs?: Volatile<number> | number
  bootSweepDelayMs?: number
  maxDreamSessionsPerRun?: number
  maxDreamTokensPerRun?: number
  archiveInvalidatedAfterDays?: Volatile<number> | number
  defaultAgentId?: Volatile<string> | string
  defaultSessionMemoryMode?: Volatile<SessionMemoryMode> | SessionMemoryMode
  sharePublicFacts?: Volatile<boolean> | boolean
  journalRolloverHour?: Volatile<number> | number
  recallTimeoutMs?: Volatile<number> | number
  maxRecalledItems?: Volatile<number> | number
  enableAwaySoloSummary?: Volatile<boolean> | boolean
  selfCognitionModel?: Volatile<SelfModelSelectionRef> | SelfModelSelectionRef
  embedding?: Volatile<Partial<MemoryEmbeddingConfig>> | Partial<MemoryEmbeddingConfig>
}

export const name = 'apsis-memory'

interface AgentRuntimeState {
  revision: number
  stats: MemoryIndexStats
  embeddingStatus?: MemoryEmbeddingRuntimeStatus
  lastHandoffSyncedAt: number | null
  dreaming: DreamingStatusView
  duplicateItemIds: readonly string[]
  handoffCache?: { sha256: string | null; doc: HandoffDocument }
  proposalsCache?: { sha256: string | null; pending: readonly GrowthProposalSummary[] }
  soloCache?: { sha256: string | null; summary: string | null }
  plaintextStatsCache?: { key: string; stats: MemoryIndexStats }
}

interface HostSessionLifecycleRegistry {
  readonly disposers: Map<string, () => Promise<void> | void>
  readonly detachers: Map<string, () => void>
  readonly inFlight: Set<string>
}

// Store captured AgentHandle.dispose() / SessionStore.enter() teardown closures & in-flight
// create/resume tracking on a well-known Symbol on the root context (`ctx[Context.root]`, Cordis 4.2.1
// removed the `ctx.root` instance property) so handles survive ESM/HMR module reloads and plugin
// disable/re-enable cycles (swept against live registries on `apply()`).
const HOST_SESSION_LIFECYCLE_REGISTRY_SYM = Symbol.for('apsis.memory.liveSessionRegistry.v1')

function getHostSessionLifecycleRegistry(ctx: Context): HostSessionLifecycleRegistry {
  const rootCtx = (ctx as unknown as Record<symbol, unknown>)[Context.root] as
    | Record<symbol, unknown>
    | undefined
  const hostCarrier = (rootCtx ?? (ctx as unknown as Record<symbol, unknown>)) as Record<symbol, unknown>
  let entry = hostCarrier[HOST_SESSION_LIFECYCLE_REGISTRY_SYM] as
    | HostSessionLifecycleRegistry
    | undefined
  if (!entry) {
    entry = {
      disposers: new Map<string, () => Promise<void> | void>(),
      detachers: new Map<string, () => void>(),
      inFlight: new Set<string>(),
    }
    hostCarrier[HOST_SESSION_LIFECYCLE_REGISTRY_SYM] = entry
  }
  return entry
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false
  const logger = ctx.logger('apsis-memory')
  const liveCfg = (): Config =>
    (ctx.fiber as unknown as { config?: Config } | undefined)?.config ?? config
  const isMemoryEnabled = (): boolean => {
    return readVolatile(liveCfg().enabled ?? config.enabled, true)
  }

  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const cas = new CasFileStore()
  const configuredRoot = (config.memoryRootDir ?? '').trim()
  const quietWritebackMs = Math.max(200, config.manualTagWritebackQuietMs ?? 45_000)

  const topology = createMemoryTopology(
    {
      ...(configuredRoot ? { memoryRootDir: configuredRoot } : {}),
      ...(config.externalIndexRootDir ? { externalIndexRootDir: config.externalIndexRootDir } : {}),
      ...(config.externalModelsCacheDir ? { externalModelsCacheDir: config.externalModelsCacheDir } : {}),
      ...(config.externalTraceLogFile ? { externalTraceLogFile: config.externalTraceLogFile } : {}),
    },
    (filePath, content) => {
      cas.write(filePath, content, null)
    },
  )
  const traceLogger = new MemoryTraceLogger(topology.externalTraceLogFile)

  const getDefaultAgentId = (): string => {
    const raw = readVolatile(liveCfg().defaultAgentId ?? config.defaultAgentId, 'default').trim() || 'default'
    try {
      return assertSafeAgentSlug(raw)
    } catch {
      return 'default'
    }
  }

  const openingJournal = (agentId: string) => {
    const todayDate = computeJournalDate(
      Date.now(), readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    // Walk at most seven logical dates. Stop reading files as soon as a note qualifies.
    function* recent() {
      const dates = Array.from({ length: 7 }, (_, n) =>
        new Date(Date.parse(todayDate) - n * 86_400_000).toISOString().slice(0, 10))
      for (const { entry } of iterateJournal(topology.memoryRootDir, topology.forAgent(agentId), dates)) {
        yield entry
      }
    }
    return { todayDate, journalEntries: recent() }
  }

  const getDefaultSessionMemoryMode = (): SessionMemoryMode => {
    const raw = readVolatile(
      liveCfg().defaultSessionMemoryMode ?? config.defaultSessionMemoryMode,
      'write',
    )
    return raw === 'readonly' || raw === 'incognito' ? raw : 'write'
  }

  const workerClients = new Map<string, MemoryIndexWorkerClient>()
  const workerLastUsedAt = new Map<string, number>()
  const MAX_ACTIVE_INDEX_WORKERS = Math.max(
    1,
    Math.floor((config as { readonly maxActiveWorkers?: number }).maxActiveWorkers ?? 3),
  )
  const WORKER_IDLE_EVICT_MS = Math.max(
    1_000,
    Math.floor((config as { readonly workerIdleEvictMs?: number }).workerIdleEvictMs ?? 5 * 60_000),
  )
  let sharedActiveIdsCache: {
    readonly sha256: string | null
    readonly activeIds: ReadonlySet<string>
  } | null = null
  const purgingAgentIds = new Set<string>()
  const purgedAgentEpochs = new Map<string, number>()
  const hydratedAgentIds = new Set<string>()
  const hydratedJournalDateCounts = new Map<string, Map<string, number>>()
  const journalDayStatCache = new Map<string, JournalDayStatEntry>()
  const inFlightInitialHydrate = new Map<string, Promise<'ready' | 'failed'>>()
  const nonActionableColdSkipCache = new Map<
    string,
    {
      readonly seq: number
      readonly updatedAt?: number
      readonly reason: 'unclosed' | 'backoff'
      readonly retryAfterMs: number
    }
  >()
  const pendingImportTasks = new Set<{ cancel(reason?: string): boolean }>()
  type DreamingLastOutcome = Pick<
    DreamingStatusView,
    'lastCompletedAt' | 'processedSessions' | 'updatedItemsCount'
  >
  const carryLastDreamingOutcome = (prev: DreamingStatusView | undefined): DreamingLastOutcome => ({
    ...(prev?.lastCompletedAt === undefined ? {} : { lastCompletedAt: prev.lastCompletedAt }),
    ...(prev?.processedSessions === undefined ? {} : { processedSessions: prev.processedSessions }),
    ...(prev?.updatedItemsCount === undefined ? {} : { updatedItemsCount: prev.updatedItemsCount }),
  })
  const pendingDreamTasks = new Set<{
    readonly handle: { cancel(reason?: string): boolean }
    readonly isBackgroundAuto: boolean
    readonly agentId: string
    readonly prevOutcome: DreamingLastOutcome
  }>()
  const isSharePublicFactsEnabled = (): boolean =>
    readVolatile(liveCfg().sharePublicFacts ?? config.sharePublicFacts, true)
  const isAutoDreamOnIdleEnabled = (): boolean =>
    readVolatile(liveCfg().autoDreamOnIdle ?? config.autoDreamOnIdle, true)
  const getIdleDreamDelayMs = (): number => {
    const raw = readVolatile(
      liveCfg().idleDreamDelayMs ?? config.idleDreamDelayMs,
      DEFAULT_IDLE_DREAM_DELAY_MS,
    )
    return Number.isFinite(raw)
      ? Math.max(250, Math.min(24 * 60 * 60 * 1000, Math.floor(raw)))
      : DEFAULT_IDLE_DREAM_DELAY_MS
  }
  const getBootSweepDelayMs = (): number => {
    const raw = config.bootSweepDelayMs ?? DEFAULT_BOOT_SWEEP_DELAY_MS
    return Number.isFinite(raw)
      ? Math.max(250, Math.min(10 * 60 * 1000, Math.floor(raw)))
      : DEFAULT_BOOT_SWEEP_DELAY_MS
  }
  const dailyArchivedAgents = new Set<string>()
  const sessionsTouchedSinceBoot = new Set<string>()
  const pendingAutoMaintenanceTasks = new Set<{ cancel(reason?: string): boolean }>()
  const agentStates = new Map<string, AgentRuntimeState>()
  const sessionModes = new Map<string, SessionMemoryMode>()
  const sessionModeReasons = new Map<string, SessionMemoryModeReason>()
  const groupSessionIds = new Set<string>()
  const nonGroupSessionIds = new Set<string>()
  const seededForkSessionIds = new Set<string>()
  const recordSeededForkSessionId = (rawSid: string): void => {
    const clean = rawSid.trim().replace(/^s_/, '')
    if (!clean) return
    if (seededForkSessionIds.has(clean)) {
      seededForkSessionIds.delete(clean)
      seededForkSessionIds.add(clean)
      return
    }
    seededForkSessionIds.add(clean)
    if (seededForkSessionIds.size > 4096) {
      const oldest = seededForkSessionIds.values().next().value
      if (oldest !== undefined) seededForkSessionIds.delete(oldest)
    }
  }
  const sessionLastKnownSeqs = new Map<string, number>()
  const openDisabledTurnStartSeqs = new Map<string, number>()
  /** Start `seq` of currently active open turns (`user/message` / `turn/start` without `turn/end`), keyed by normalized session ID. */
  const activeOpenTurnStartSeqs = new Map<string, number>()
  const governanceWriteScopeKey = (agentId: string): string =>
    `apsis-memory:governance:${agentId}`
  const sessionAgentBindings = new Map<string, string>()
  const sessionStartedCache = new Set<string>()
  const sessionMutationGen = new Map<string, number>()
  const normalizeLineageSessionKey = (rawId: string): string => rawId.trim().replace(/^s_/, '')
  const getOpenDisabledTurnStartSeq = (rawId: string): number | undefined => {
    const trimmed = rawId.trim()
    if (!trimmed) return undefined
    const direct = openDisabledTurnStartSeqs.get(trimmed)
    if (direct !== undefined) return direct
    const clean = normalizeLineageSessionKey(trimmed)
    return clean ? openDisabledTurnStartSeqs.get(clean) : undefined
  }
  const hasOpenDisabledTurn = (rawId: string): boolean =>
    getOpenDisabledTurnStartSeq(rawId) !== undefined
  const markOpenDisabledTurn = (rawId: string, startSeq: number): void => {
    const clean = normalizeLineageSessionKey(rawId)
    if (!clean) return
    const normalizedSeq = Math.max(1, Math.floor(Number.isFinite(startSeq) ? startSeq : 1))
    const prev = openDisabledTurnStartSeqs.get(clean)
    openDisabledTurnStartSeqs.set(
      clean,
      prev !== undefined ? Math.min(prev, normalizedSeq) : normalizedSeq,
    )
  }
  const clearOpenDisabledTurn = (rawId: string): void => {
    const trimmed = rawId.trim()
    if (trimmed) openDisabledTurnStartSeqs.delete(trimmed)
    const clean = normalizeLineageSessionKey(rawId)
    if (clean) openDisabledTurnStartSeqs.delete(clean)
  }
  const recordActiveOpenTurnStartSeq = (rawId: string, startSeq: number): void => {
    const clean = normalizeLineageSessionKey(rawId)
    if (!clean) return
    const normalizedSeq = Math.max(1, Math.floor(Number.isFinite(startSeq) ? startSeq : 1))
    const prev = activeOpenTurnStartSeqs.get(clean)
    activeOpenTurnStartSeqs.set(
      clean,
      prev !== undefined ? Math.min(prev, normalizedSeq) : normalizedSeq,
    )
  }
  const clearActiveOpenTurnStartSeq = (rawId: string): void => {
    const trimmed = rawId.trim()
    if (trimmed) activeOpenTurnStartSeqs.delete(trimmed)
    const clean = normalizeLineageSessionKey(rawId)
    if (clean) activeOpenTurnStartSeqs.delete(clean)
  }
  const buildSessionIdCandidates = (rawId: string): readonly string[] => {
    const trimmed = rawId.trim()
    if (!trimmed) return []
    const clean = trimmed.replace(/^s_/, '')
    const prefixed = clean ? `s_${clean}` : ''
    return [trimmed, clean, prefixed].filter(
      (id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx,
    )
  }
  const lookupLedgerEntry = (
    sessions: Readonly<Record<string, PersistedSessionLineageEntry>>,
    rawId: string,
  ): PersistedSessionLineageEntry | undefined => {
    const trimmed = rawId.trim()
    if (!trimmed) return undefined
    const clean = normalizeLineageSessionKey(trimmed)
    // Lineage ledger is canonically keyed by stripped `clean` ID; ALWAYS prefer `clean` over
    // any legacy `s_`-prefixed entry so `s_id` and `id` callers never diverge (`R6-P1-02`).
    if (clean && sessions[clean]) return sessions[clean]
    if (trimmed !== clean && sessions[trimmed]) return sessions[trimmed]
    const prefixed = clean ? `s_${clean}` : ''
    if (prefixed && prefixed !== trimmed && sessions[prefixed]) return sessions[prefixed]
    return undefined
  }
  const markSessionStarted = (rawId: string): void => {
    const clean = normalizeLineageSessionKey(rawId)
    if (!clean) return
    sessionStartedCache.delete(clean)
    sessionStartedCache.add(clean)
    if (sessionStartedCache.size > 4096) {
      const oldest = sessionStartedCache.values().next().value
      if (oldest !== undefined) sessionStartedCache.delete(oldest)
    }
  }
  const bumpSessionMutationGen = (rawId: string): number => {
    const clean = normalizeLineageSessionKey(rawId)
    if (!clean) return 0
    const next = (sessionMutationGen.get(clean) ?? 0) + 1
    sessionMutationGen.delete(clean)
    sessionMutationGen.set(clean, next)
    if (sessionMutationGen.size > 4096) {
      const oldest = sessionMutationGen.keys().next().value
      if (oldest !== undefined) sessionMutationGen.delete(oldest)
    }
    return next
  }
  const sessionRootUserMsgIds = new Map<string, string>()
  const purgedItemIds = new Set<string>()
  const replacementRollbackPromises = new Map<
    string,
    Promise<LinearTurnReplacementResult | null>
  >()
  const hydratedSessions = new WeakSet<object>()
  const hydratedDisabledSessions = new WeakSet<object>()
  let lastObservedEnabledState: boolean | undefined
  let lastObservedSharePublicFactsState: boolean | undefined
  let cachedGovernanceMeta: PersistedMemoryGovernanceMeta | undefined
  let activeLineageRebuildPromise: Promise<boolean> | null = null

  /** Live foreground sessions currently mid-turn (`turn/start` seen without matching `turn/end`), keyed `sid -> agentId`. */
  const activeOpenTurnSessions = new Map<string, string>()

  /**
   * Immediately scan and enroll ALL currently in-progress foreground turns into `openDisabledTurnStartSeqs`
   * whenever memory switches to OFF (`M01`), so even toggling memory OFF and back ON within a single
   * running turn conservatively excludes that entire turn from `HANDOFF.md`, compaction handoff, and Dreaming!
   */
  const markActiveOpenTurnsDisabled = (): void => {
    const snapshotSessionEvents = (session: Session): readonly SessionEvent[] => {
      try {
        return typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      } catch {
        return []
      }
    }
    const inspectOpenTurnStartSeq = (
      session: Session,
      forceOpen: boolean,
    ): number | undefined => {
      const events = snapshotSessionEvents(session)
      let prevTurnEndSeq = 0
      let sawOpenTurnMarker = false
      let firstOpenEventSeq: number | undefined
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!
        const evSeq = Number(ev.seq ?? 0)
        if (ev.type === 'turn/end') {
          prevTurnEndSeq = evSeq
          break
        }
        if (ev.type === 'turn/start') {
          sawOpenTurnMarker = true
          if (evSeq > 0) firstOpenEventSeq = evSeq
        } else if (ev.type === 'user/message' && ev.data && typeof ev.data === 'object') {
          const srcKind = (ev.data as { source?: { kind?: string } }).source?.kind
          if (srcKind === 'user' || srcKind === 'retry') {
            sawOpenTurnMarker = true
            if (evSeq > 0) firstOpenEventSeq = evSeq
          }
        }
      }
      if (!sawOpenTurnMarker && !forceOpen) return undefined
      if (prevTurnEndSeq > 0) return prevTurnEndSeq + 1
      return Math.max(1, firstOpenEventSeq ?? 1)
    }

    const handledCleanIds = new Set<string>()
    const registerLiveSessionIfOpen = (session: Session | undefined, forceOpen: boolean): void => {
      if (!session || session.header?.origin === 'subagent') return
      const sid = String(session.id)
      const clean = normalizeLineageSessionKey(sid)
      if (!clean) return
      const trackedStart = activeOpenTurnStartSeqs.get(clean)
      const isOpen =
        forceOpen ||
        activeOpenTurnSessions.has(sid) ||
        activeOpenTurnSessions.has(clean) ||
        trackedStart !== undefined
      const detectedStart = inspectOpenTurnStartSeq(session, isOpen)
      if (detectedStart !== undefined) {
        markOpenDisabledTurn(
          clean,
          trackedStart !== undefined ? Math.min(trackedStart, detectedStart) : detectedStart,
        )
        handledCleanIds.add(clean)
      }
    }

    const agentsSvc = (
      ctx as unknown as { get?(k: 'agents'): Context['agents'] | undefined }
    ).get?.('agents')
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        registerLiveSessionIfOpen(liveAgent.session, liveAgent.status === 'running')
      }
    }

    const sessionsSvc = (
      ctx as unknown as { get?(k: 'sessions'): Context['sessions'] | undefined }
    ).get?.('sessions')
    if (sessionsSvc && typeof sessionsSvc.list === 'function') {
      for (const liveSession of sessionsSvc.list()) {
        registerLiveSessionIfOpen(liveSession, false)
      }
    }

    for (const rawSid of activeOpenTurnSessions.keys()) {
      const clean = normalizeLineageSessionKey(rawSid)
      if (!clean || handledCleanIds.has(clean)) continue
      markOpenDisabledTurn(clean, activeOpenTurnStartSeqs.get(clean) ?? 1)
      handledCleanIds.add(clean)
    }
    for (const [clean, startSeq] of activeOpenTurnStartSeqs.entries()) {
      if (handledCleanIds.has(clean)) continue
      markOpenDisabledTurn(clean, startSeq)
    }
  }

  const syncEnabledGovernanceMeta = (): PersistedMemoryGovernanceMeta => {
    const enabledNow = isMemoryEnabled()
    const currentRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
    if (currentRead.corrupt) {
      if (!enabledNow) markActiveOpenTurnsDisabled()
      cachedGovernanceMeta = undefined
      return { lineageQuarantinedNeedsRebuild: true }
    }
    if (lastObservedEnabledState === enabledNow && cachedGovernanceMeta !== undefined) {
      // Always reflect fresh on-disk `disabledTimeIntervals` / flags rather than serving a stale cache (`R7-P1-03`).
      cachedGovernanceMeta = currentRead.meta
      return currentRead.meta
    }
    lastObservedEnabledState = enabledNow
    if (!enabledNow) {
      markActiveOpenTurnsDisabled()
    }
    cachedGovernanceMeta = recordMemoryEnabledStateInGovernanceMeta(
      topology.memoryRootDir,
      enabledNow,
    )
    return cachedGovernanceMeta
  }
  const frozenPromptCache = new Map<
    string,
    {
      readonly prompt: string
      readonly includeShared: boolean
      readonly agentId?: string
      readonly mode?: SessionMemoryMode
    }
  >()
  const quietTagTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const idleDreamTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const continuationRoundsByAgent = new Map<string, number>()
  /** Monotonic generation of un-consolidated write-turn work waiting per agent (`P2-1` race guard). */
  let nextIdleDreamGen = 0
  const pendingIdleDreamGenByAgent = new Map<string, number>()
  const markPendingIdleDream = (agentId: string): number => {
    nextIdleDreamGen += 1
    pendingIdleDreamGenByAgent.set(agentId, nextIdleDreamGen)
    return nextIdleDreamGen
  }
  const cancelIdleDreamTimer = (agentId: string, clearPending = false): void => {
    const timer = idleDreamTimers.get(agentId)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleDreamTimers.delete(agentId)
    }
    continuationRoundsByAgent.delete(agentId)
    if (clearPending) {
      pendingIdleDreamGenByAgent.delete(agentId)
    }
  }
  const cancelAllIdleDreamTimers = (): void => {
    for (const timer of idleDreamTimers.values()) {
      clearTimeout(timer)
    }
    idleDreamTimers.clear()
    continuationRoundsByAgent.clear()
    pendingIdleDreamGenByAgent.clear()
  }
  const hasActiveOpenTurnForAgent = (agentId: string): boolean => {
    for (const owner of activeOpenTurnSessions.values()) {
      if (owner === agentId) return true
    }
    return false
  }
  let scheduleIdleDreamingHook: ((agentId: string, delayMs?: number, isContinuation?: boolean) => void) | null = null
  const maybeReschedulePendingIdleDream = (agentId: string): void => {
    if (
      !disposed &&
      pendingIdleDreamGenByAgent.has(agentId) &&
      !idleDreamTimers.has(agentId) &&
      !hasActiveOpenTurnForAgent(agentId)
    ) {
      scheduleIdleDreamingHook?.(agentId)
    }
  }
  const pendingDerivedPagesByAgent = new Map<string, Set<string>>()
  const backgroundReconcileInFlight = new Set<string>()
  const backgroundReconcileCooldownUntil = new Map<string, number>()
  const pendingDerivedRepairTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingDerivedRepairState = new Map<
    string,
    { pages: Set<DerivedPageScope>; needsIndexReconcile: boolean }
  >()
  const listeners = new Set<(snapshot: ApsisMemorySnapshot) => void>()

  const MAX_HOT_SESSION_CACHE = 64
  const isSessionCurrentlyLive = (sid: string): boolean => {
    const clean = sid.replace(/^s_/, '')
    const sessionsSvc = (
      ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }
    ).get('sessions')
    if (sessionsSvc?.get(clean as SessionId) !== undefined) return true
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get(
      'agents',
    )
    return agentsSvc?.get(clean as SessionId) !== undefined
  }

  /** True LRU hot-session map helper (`R2-P2-06`): refreshes key order on access/set and skips evicting live sessions! */
  const setHotSessionMapEntry = <V>(map: Map<string, V>, key: string, value: V): void => {
    map.delete(key)
    map.set(key, value)
    if (map.size <= MAX_HOT_SESSION_CACHE) return
    for (const candidateKey of map.keys()) {
      if (map.size <= MAX_HOT_SESSION_CACHE) break
      if (!isSessionCurrentlyLive(candidateKey)) {
        map.delete(candidateKey)
      }
    }
    while (map.size > MAX_HOT_SESSION_CACHE * 4) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  let globalRevision = 1
  let conflictFiles: string[] = []
  let lastError: ApsisLastError | null = null
  let webBridge: MemoryWebBridgeHandle | undefined
  let unregisterMultiplexTopic: (() => void) | undefined
  let handoffCatchUpScheduled = false

  const getCoreInfra = (): Context['apsisCoreInfra'] | undefined => {
    return (ctx as unknown as { get(k: 'apsisCoreInfra'): Context['apsisCoreInfra'] | undefined }).get(
      'apsisCoreInfra',
    )
  }

  const ensureAgentState = (rawAgentId: string): AgentRuntimeState => {
    const agentId = assertSafeAgentSlug(rawAgentId)
    let st = agentStates.get(agentId)
    if (!st) {
      const persistedDreamState = loadPersistedDreamingState(
        topology.forAgent(agentId).dreamingStateFile,
      )
      const hydratedOutcome = deriveLastDreamingOutcomeFromPersistedState(persistedDreamState)
      st = {
        revision: 1,
        stats: {
          agentId,
          activeItemCount: 0,
          invalidatedItemCount: 0,
          sharedFactCount: 0,
          indexedFileCount: 0,
          lastIndexedAt: null,
        },
        lastHandoffSyncedAt: null,
        dreaming: {
          state: 'idle',
          ...hydratedOutcome,
        },
        duplicateItemIds: [],
      }
      agentStates.set(agentId, st)
    }
    return st
  }

  const bumpAgentRevision = (agentId: string): AgentRuntimeState => {
    const st = ensureAgentState(agentId)
    st.revision += 1
    return st
  }

  const emitChange = (): void => {
    if (disposed) return
    globalRevision += 1
    getCoreInfra()?.publishStreamTopic('memory')
    if (listeners.size > 0) {
      try {
        const snap = buildSnapshot()
        for (const fn of listeners) {
          try {
            fn(snap)
          } catch {
            // Isolate subscriber callback errors
          }
        }
      } catch (err) {
        logger.warn('Failed to build memory snapshot for listeners:', err)
      }
    }
  }

  const reportError = (where: string, err: unknown): ApsisLastError => {
    const message = err instanceof Error ? err.message : String(err)
    logger.warn(`[${where}] ${message}`)
    traceLogger.record({
      kind: 'error',
      action: where,
      outcome: 'error',
      details: { message },
    })
    const entry: ApsisLastError = {
      at: Date.now(),
      where,
      message,
    }
    lastError = entry
    emitChange()
    return entry
  }

  const clearLastError = (): void => {
    if (lastError === null) return
    lastError = null
    emitChange()
  }

  const workerEmbeddingSignatures = new Map<string, string>()
  const workerEmbeddingGenerations = new Map<string, number>()
  const pendingEmbeddingBackfillAgents = new Set<string>()
  const persistedSessionModeLogKeys = new Map<string, string>()
  let wasMemoryEnabledForEmbedding = isMemoryEnabled()

  const nextWorkerEmbeddingGeneration = (agentId: string): number => {
    const next = (workerEmbeddingGenerations.get(agentId) ?? 0) + 1
    workerEmbeddingGenerations.set(agentId, next)
    return next
  }

  const getEffectiveEmbeddingConfig = (): MemoryEmbeddingConfig =>
    normalizeEmbeddingConfig(
      readVolatile(liveCfg().embedding ?? config.embedding, DEFAULT_MEMORY_EMBEDDING_CONFIG),
    )

  const runGatedEmbeddingBackfill = (
    agentId: string,
    client: MemoryIndexWorkerClient,
    expectedGen: number,
  ): Promise<number | undefined> => {
    const embedCfg = getEffectiveEmbeddingConfig()
    if (embedCfg.mode === 'disabled') {
      pendingEmbeddingBackfillAgents.delete(agentId)
      return Promise.resolve(undefined)
    }
    if (disposed || !isMemoryEnabled()) {
      pendingEmbeddingBackfillAgents.add(agentId)
      return Promise.resolve(undefined)
    }
    if (workerEmbeddingGenerations.get(agentId) !== expectedGen) {
      return Promise.resolve(undefined)
    }
    pendingEmbeddingBackfillAgents.delete(agentId)
    return client.syncAllEmbeddings({
      allowDownloadWait: false,
      shouldContinue: () =>
        !disposed &&
        isMemoryEnabled() &&
        workerEmbeddingGenerations.get(agentId) === expectedGen &&
        getEffectiveEmbeddingConfig().mode !== 'disabled',
    })
  }

  const evictIdleWorkers = (options?: {
    readonly excludeAgentId?: string
    readonly enforceCap?: boolean
    readonly idleTtlMs?: number
  }): void => {
    const exclude = options?.excludeAgentId
    const now = Date.now()

    if (options?.idleTtlMs !== undefined) {
      for (const [id, client] of [...workerClients.entries()]) {
        if (id === exclude || !client.isIdle) continue
        const lastUsed = workerLastUsedAt.get(id) ?? 0
        if (now - lastUsed >= options.idleTtlMs) {
          workerClients.delete(id)
          workerLastUsedAt.delete(id)
          workerEmbeddingSignatures.delete(id)
          void client.dispose().catch(() => {})
        }
      }
    }

    if (options?.enforceCap && workerClients.size > MAX_ACTIVE_INDEX_WORKERS) {
      const candidates = [...workerClients.entries()]
        .filter(([id, client]) => id !== exclude && client.isIdle)
        .sort((a, b) => (workerLastUsedAt.get(a[0]) ?? 0) - (workerLastUsedAt.get(b[0]) ?? 0))
      let excess = workerClients.size - MAX_ACTIVE_INDEX_WORKERS
      for (const [id, client] of candidates) {
        if (excess <= 0) break
        workerClients.delete(id)
        workerLastUsedAt.delete(id)
        workerEmbeddingSignatures.delete(id)
        void client.dispose().catch(() => {})
        excess -= 1
      }
    }
  }

  const workerIdleSweepTimer = setInterval(() => {
    if (disposed) return
    evictIdleWorkers({ idleTtlMs: WORKER_IDLE_EVICT_MS, enforceCap: true })
  }, Math.min(60_000, Math.max(500, Math.floor(WORKER_IDLE_EVICT_MS / 2))))
  workerIdleSweepTimer.unref?.()

  const getActiveSharedFactIdsReadOnly = (): ReadonlySet<string> => {
    const read = cas.peek(topology.sharedFactsFile)
    if (sharedActiveIdsCache && sharedActiveIdsCache.sha256 === read.sha256) {
      return sharedActiveIdsCache.activeIds
    }
    const activeIds = new Set<string>()
    if (read.exists && read.content) {
      const items = extractAtomicItems(parseAtomicDocument(read.content), {
        includeInvalidated: false,
      })
      for (const item of items) {
        activeIds.add(item.id)
      }
    }
    sharedActiveIdsCache = { sha256: read.sha256, activeIds }
    return activeIds
  }

  const getWorkerForAgent = (rawAgentId?: string): MemoryIndexWorkerClient => {
    if (disposed) {
      throw conflictError('Memory service has been disposed; cannot open SQLite index worker.')
    }
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    if (purgingAgentIds.has(agentId)) {
      throw conflictError(
        `Memory partition for agent "${agentId}" is currently being purged; refusing to open SQLite index worker.`,
      )
    }
    ensureAgentState(agentId)
    const embedCfg = getEffectiveEmbeddingConfig()
    const embedSig = JSON.stringify(embedCfg)

    let client = workerClients.get(agentId)
    if (!client) {
      const paths = topology.ensureAgentScaffold(agentId)
      client = new MemoryIndexWorkerClient(agentId, paths.sqliteIndexFile, {
        modelsCacheDir: topology.externalModelsCacheDir,
        embeddingConfig: embedCfg,
        onEmbeddingUsage(usage) {
          getCoreInfra()?.ledger.record({
            category: 'memory:embedding',
            slot: 'custom',
            provider: usage.provider,
            model: usage.model,
            scopeKey: `agent:${agentId}`,
            durationMs: usage.durationMs,
            status: 'ok',
            usage: {
              inputTokens: usage.promptTokens,
              outputTokens: 0,
              totalTokens: usage.promptTokens,
            },
          })
        },
        onEmbeddingStatus(status) {
          if (disposed) return
          const st = bumpAgentRevision(agentId)
          st.embeddingStatus = status
          emitChange()
        },
      })
      workerClients.set(agentId, client)
      workerLastUsedAt.set(agentId, Date.now())
      workerEmbeddingSignatures.set(agentId, embedSig)
      evictIdleWorkers({ excludeAgentId: agentId, enforceCap: true })
    } else {
      workerLastUsedAt.set(agentId, Date.now())
      if (workerEmbeddingSignatures.get(agentId) !== embedSig) {
        workerEmbeddingSignatures.set(agentId, embedSig)
        const gen = nextWorkerEmbeddingGeneration(agentId)
        void client
          .configureEmbedding(embedCfg)
          .then(() => runGatedEmbeddingBackfill(agentId, client!, gen))
          .catch(() => {})
      }
    }
    return client
  }

  interface LooseAgentProfileService {
    readonly store?: {
      isUncExternalPersonaAllowed?(): boolean
    }
    listProfiles?(): readonly {
      readonly agentId: string
      readonly displayName: string
      readonly bio?: string
      readonly primaryModel?: { readonly provider: string; readonly model: string }
    }[]
    getProfile?(agentId: string):
      | {
          readonly agentId: string
          readonly displayName: string
          readonly bio?: string
          readonly primaryModel?: { readonly provider: string; readonly model: string }
        }
      | undefined
    getActiveUserPersona?():
      | {
          readonly displayName: string
          readonly bio: string
        }
      | undefined
    readPersonaPrompt?(agentId?: string): { readonly content: string }
    readPersonaPromptExact?(agentId: string): { readonly content: string } | undefined
    resolvePersonaTargetFilePath?(agentId: string): string
    notifyPersonaMutated?(agentId: string): void
  }

  const getAgentProfileSvc = (): LooseAgentProfileService | undefined => {
    return (
      ctx as unknown as { get(k: 'apsisAgentProfile'): LooseAgentProfileService | undefined }
    ).get('apsisAgentProfile')
  }

  const getPersonaGuardOptions = (): ResolvePersonaFileGuardOptions => ({
    memoryRootDir: topology.memoryRootDir,
    allowUncPaths: Boolean(getAgentProfileSvc()?.store?.isUncExternalPersonaAllowed?.()),
  })

  /**
   * Strictly read the persona prompt belonging to `agentId` ONLY (`A-P1-05`):
   * NEVER falls back to `default`'s persona when `agentId` is unknown or deleted.
   */
  const readStrictAgentPersonaPrompt = (agentId: string): string => {
    const profileSvc = getAgentProfileSvc()
    if (!profileSvc) return ''
    if (typeof profileSvc.readPersonaPromptExact === 'function') {
      return profileSvc.readPersonaPromptExact(agentId)?.content?.trim() ?? ''
    }
    if (typeof profileSvc.getProfile === 'function' && !profileSvc.getProfile(agentId)) {
      return ''
    }
    try {
      return profileSvc.readPersonaPrompt?.(agentId)?.content?.trim() ?? ''
    } catch {
      return ''
    }
  }

  /**
   * Strictly resolve the persona target file for `agentId` (`A-P1-05`):
   * throws `400 APSIS_MEMORY_BAD_REQUEST` if `agentId` has no active profile (or was deleted).
   */
  const resolveStrictPersonaTargetFilePath = (agentId: string): string => {
    const profileSvc = getAgentProfileSvc()
    if (!profileSvc || typeof profileSvc.resolvePersonaTargetFilePath !== 'function') {
      throw badRequestError(
        `[apsis-memory] Cannot resolve persona target file for agent "${agentId}": @apsis-ai/agent-profile is not mounted.`,
      )
    }
    if (typeof profileSvc.getProfile === 'function' && !profileSvc.getProfile(agentId)) {
      throw badRequestError(
        `[apsis-memory] Agent profile "${agentId}" does not exist or has been deleted; refusing to apply persona growth card.`,
      )
    }
    try {
      return profileSvc.resolvePersonaTargetFilePath(agentId)
    } catch (err) {
      throw badRequestError(
        `[apsis-memory] Unable to resolve persona target file for agent "${agentId}": ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const getAllKnownAgentIds = (): string[] => {
    const profileIds = (getAgentProfileSvc()?.listProfiles?.() ?? []).map(p => p.agentId)
    const all = new Set<string>([
      getDefaultAgentId(),
      ...profileIds,
      ...topology.listAgentIds(),
      ...workerClients.keys(),
      ...agentStates.keys(),
    ])
    return [...all].sort()
  }

  const getKnownVocativeList = (): string[] => {
    const configured = readVolatile<readonly string[]>(config.knownVocatives, [])
    const displayNames = (getAgentProfileSvc()?.listProfiles?.() ?? [])
      .map(p => p.displayName.trim())
      .filter(Boolean)
    return [...new Set([...getAllKnownAgentIds(), ...displayNames, ...configured])]
  }

  const reconcileAgentIndex = async (
    rawAgentId?: string,
    forceFull = false,
    persistNormalizedManualTags = false,
    preserveCasWatcherHashes = true,
  ): Promise<MemoryIndexStats> => {
    if (disposed) {
      throw conflictError('Memory service has been disposed; cannot reconcile SQLite index.')
    }
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    if (purgingAgentIds.has(agentId)) {
      throw conflictError(`Memory partition for agent "${agentId}" is currently being purged.`)
    }
    const purgeEpoch = purgedAgentEpochs.get(agentId) ?? 0
    const worker = getWorkerForAgent(agentId)
    const todayDate = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    const embedGen = workerEmbeddingGenerations.get(agentId) ?? 0
    const reconcileRes = await worker.reconcileFromPlaintext({
      topology,
      cas,
      todayDate,
      forceFull,
      persistNormalizedManualTags,
      allowPersistSharedTags: isSharePublicFactsEnabled,
      preserveCasWatcherHashes,
      syncEmbeddingsIfCached: isMemoryEnabled(),
      journalDayStatCache,
      onBaselineError: err => reportError(`memory:journal-baseline:${agentId}`, err),
      shouldContinueEmbedding: () =>
        !disposed &&
        !purgingAgentIds.has(agentId) &&
        (purgedAgentEpochs.get(agentId) ?? 0) === purgeEpoch &&
        isMemoryEnabled() &&
        (workerEmbeddingGenerations.get(agentId) ?? 0) === embedGen &&
        getEffectiveEmbeddingConfig().mode !== 'disabled',
    })
    if (disposed || purgingAgentIds.has(agentId) || (purgedAgentEpochs.get(agentId) ?? 0) !== purgeEpoch) {
      throw conflictError('Memory service was disposed or agent partition was purged during index reconciliation.')
    }
    hydratedAgentIds.add(agentId)
    hydratedJournalDateCounts.set(agentId, new Map(Object.entries(reconcileRes.journalDateCounts)))
    const stats = await worker.getStats()
    const embeddingStatus = await worker.getEmbeddingStatus().catch(() => undefined)
    if (disposed || purgingAgentIds.has(agentId) || (purgedAgentEpochs.get(agentId) ?? 0) !== purgeEpoch) {
      return stats
    }
    const st = bumpAgentRevision(agentId)
    st.stats = stats
    if (embeddingStatus) {
      st.embeddingStatus = embeddingStatus
    }
    st.duplicateItemIds = reconcileRes.duplicateItemIds
    conflictFiles = topology.scanConflictFiles()
    emitChange()
    return stats
  }

  const isKnownExistingAgentForBackfill = (agentId: string): boolean =>
    agentId === getDefaultAgentId() ||
    workerClients.has(agentId) ||
    Boolean(getAgentProfileSvc()?.getProfile?.(agentId)) ||
    existsSync(topology.forAgent(agentId).agentDir)

  const scheduleBackgroundIndexReconcile = (agentId: string): void => {
    if (disposed || purgingAgentIds.has(agentId) || backgroundReconcileInFlight.has(agentId)) return
    const cooldownUntil = backgroundReconcileCooldownUntil.get(agentId) ?? 0
    if (Date.now() < cooldownUntil) return
    backgroundReconcileInFlight.add(agentId)
    void Promise.resolve()
      .then(() => {
        if (disposed) return
        return reconcileAgentIndex(agentId, false, false, true)
      })
      .then(() => {
        backgroundReconcileCooldownUntil.delete(agentId)
      })
      .catch(err => {
        backgroundReconcileCooldownUntil.set(agentId, Date.now() + 30_000)
        if (!disposed) {
          reportError(`memory:background-index-reconcile:${agentId}`, err)
        }
      })
      .finally(() => {
        backgroundReconcileInFlight.delete(agentId)
      })
  }

  /**
   * Broadcast a mutation of `shared/facts.md` across all affected agent partitions (`M04` / `M06`):
   * 1. Synchronously marks all sibling partitions stale (`hydratedAgentIds.delete`) and clears
   *    frozen prompt & active-shared caches so no concurrent search can trust stale SQLite rows;
   * 2. Reconciles every warmed or on-disk-indexed sibling partition (keeping failed siblings
   *    marked stale until a rebuild succeeds).
   */
  const broadcastSharedFactsMutation = async (
    actorAgentId?: string,
    opts?: { readonly forceFull?: boolean },
  ): Promise<void> => {
    sharedActiveIdsCache = null
    frozenPromptCache.clear()
    const affectedIds = new Set<string>([
      ...getAllKnownAgentIds(),
      ...workerClients.keys(),
      ...hydratedAgentIds,
    ])
    for (const otherId of affectedIds) {
      if (otherId === actorAgentId) continue
      hydratedAgentIds.delete(otherId)
    }
    if (disposed) return
    for (const otherId of affectedIds) {
      if (otherId === actorAgentId || purgingAgentIds.has(otherId)) continue
      if (
        workerClients.has(otherId) ||
        existsSync(topology.forAgent(otherId).sqliteIndexFile)
      ) {
        await reconcileAgentIndex(otherId, opts?.forceFull ?? false, false, true).catch(err => {
          reportError(`memory:reconcile-shared-sibling:${otherId}`, err)
        })
      }
    }
  }

  /**
   * Pre-delivery validity guard (`M04`): verifies every recalled hit against `purgedItemIds`
   * and live `shared/facts.md` active state right before delivering hits to the model. If any
   * stale shared row is caught in SQLite, invalidates `hydratedAgentIds` and triggers reconcile.
   */
  const filterValidDeliveredHits = <
    T extends { readonly itemId: string; readonly category: IndexedMemoryCategory },
  >(
    agentId: string,
    hits: readonly T[],
    allowShared: boolean,
  ): T[] => {
    let activeSharedIds: ReadonlySet<string> | null = null
    let sawStaleRow = false
    const filtered: T[] = []
    for (const hit of hits) {
      if (hit.category === 'journal') {
        // A writer or an external edit can win the race with the worker reply.
        if (!findJournalEntry(topology.memoryRootDir, topology.forAgent(agentId), hit.itemId)) {
          sawStaleRow = true
          continue
        }
      } else if (purgedItemIds.has(hit.itemId)) continue
      if (hit.category === 'shared_facts') {
        if (!allowShared) continue
        if (activeSharedIds === null) {
          activeSharedIds = getActiveSharedFactIdsReadOnly()
        }
        if (!activeSharedIds.has(hit.itemId)) {
          sawStaleRow = true
          continue
        }
      }
      filtered.push(hit)
    }
    if (sawStaleRow) {
      hydratedAgentIds.delete(agentId)
      scheduleBackgroundIndexReconcile(agentId)
    }
    return filtered
  }

  /**
   * Fast FTS-only initial hydration (`P2-9`, `P2-05`, `P2-06`, `R4-P1-03`) so a brand-new or cold-restarted partner whose
   * SQLite index has never been reconciled immediately sees existing `shared/facts.md` and its own plaintext files
   * on its VERY FIRST recall, while:
   * - Deferring synchronous disk reads onto a microtask and enforcing one absolute `deadlineMs` (`performance.now()` clock)
   *   via `Promise.race` so synchronous work never runs ahead of the caller's deadline;
   * - Reading via `cas.peek()` (`preserveCasWatcherHashes: true`) so pending external edits are never hidden from warm partners;
   * - Surfacing real hydration errors via `reportError` and returning `'failed'` so callers never inject stale/deleted SQLite hits.
   */
  const ensureInitialAgentIndexHydrated = async (
    rawAgentId?: string,
    deadlineMs?: number,
  ): Promise<'ready' | 'timed_out' | 'failed'> => {
    if (disposed) return 'ready'
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.ensureAgentScaffold(agentId)
    if (hydratedAgentIds.has(agentId) && existsSync(paths.sqliteIndexFile)) {
      return 'ready'
    }
    let pending = inFlightInitialHydrate.get(agentId)
    if (!pending) {
      pending = Promise.resolve()
        .then(async (): Promise<'ready' | 'failed'> => {
          if (disposed) return 'ready'
          const sqliteExisted = existsSync(paths.sqliteIndexFile)
          const worker = getWorkerForAgent(agentId)
          const todayDate = computeJournalDate(
            Date.now(),
            readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
          )
          const initRes = await worker.reconcileFromPlaintext({
            topology,
            cas,
            todayDate,
            forceFull: !sqliteExisted,
            persistNormalizedManualTags: false,
            allowPersistSharedTags: false,
            preserveCasWatcherHashes: true,
            syncEmbeddingsIfCached: false,
            journalDayStatCache,
            onBaselineError: err => reportError(`memory:journal-baseline:${agentId}`, err),
          })
          if (!disposed) {
            hydratedAgentIds.add(agentId)
            hydratedJournalDateCounts.set(agentId, new Map(Object.entries(initRes.journalDateCounts)))
            if (isMemoryEnabled()) {
              scheduleBackgroundIndexReconcile(agentId)
            }
          }
          return 'ready'
        })
        .catch((err): 'failed' => {
          if (!disposed) {
            reportError(`memory:initial-index-hydrate:${agentId}`, err)
          }
          return 'failed'
        })
        .finally(() => {
          inFlightInitialHydrate.delete(agentId)
        })
      inFlightInitialHydrate.set(agentId, pending)
    }

    if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) {
      return pending
    }
    const waitMs = Math.floor(deadlineMs - performance.now())
    if (waitMs <= 0) {
      return 'timed_out'
    }
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        pending,
        new Promise<'timed_out'>(resolve => {
          timeoutHandle = setTimeout(() => resolve('timed_out'), waitMs)
          timeoutHandle.unref?.()
        }),
      ])
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle)
      }
    }
  }

  const scheduleIdempotentDerivedRepair = (
    agentId: string,
    pagesToRepair: readonly DerivedPageScope[],
    needsIndexReconcile: boolean,
  ): void => {
    if (disposed) return
    let state = pendingDerivedRepairState.get(agentId)
    if (!state) {
      state = { pages: new Set<DerivedPageScope>(), needsIndexReconcile: false }
      pendingDerivedRepairState.set(agentId, state)
    }
    for (const p of pagesToRepair) {
      state.pages.add(p)
    }
    if (needsIndexReconcile) {
      state.needsIndexReconcile = true
    }

    if (pendingDerivedRepairTimers.has(agentId)) return
    const timer = setTimeout(() => {
      pendingDerivedRepairTimers.delete(agentId)
      if (disposed) return
      const curState = pendingDerivedRepairState.get(agentId)
      if (!curState) return
      pendingDerivedRepairState.delete(agentId)

      const runRepair = async (): Promise<void> => {
        if (disposed) return
        const pagesArr = [...curState.pages]
        if (pagesArr.length > 0) {
          const scaffolded = topology.ensureAgentScaffold(agentId)
          const today = computeJournalDate(
            Date.now(),
            readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
          )
          const repairDerivedSync = (): void => {
            regenerateAgentDerivedPagesSync({
              paths: scaffolded,
              cas,
              todayDate: today,
              pages: pagesArr,
            })
            frozenPromptCache.clear()
          }
          const coreInfra = getCoreInfra()
          if (coreInfra) {
            await coreInfra.enqueueTask({
              kind: 'memory:derived-repair',
              label: `Repair derived pages for ${agentId}`,
              scopeKey: `agent:${agentId}`,
              priority: 'low',
              visibility: 'internal',
              preemptible: true,
              async run(taskCtx) {
                taskCtx.commit(repairDerivedSync)
              },
            }).result
          } else {
            repairDerivedSync()
          }
        }
        if (curState.needsIndexReconcile && !disposed) {
          await reconcileAgentIndex(agentId, false, false)
        }
      }

      void runRepair().catch(err => {
        if (!disposed) {
          reportError(`memory:derived-repair:${agentId}`, err)
        }
      })
    }, 1_500)
    timer.unref?.()
    pendingDerivedRepairTimers.set(agentId, timer)
  }

  const attachTaskErrorReporter = (where: string, resultPromise: Promise<unknown>): void => {
    resultPromise.catch(err => {
      if (
        err instanceof TaskCancelledError ||
        err instanceof PreemptedByForegroundError ||
        err instanceof StaleGenerationError ||
        err instanceof SchedulerDisposedError ||
        err instanceof DailyBackgroundBudgetExceededError
      ) {
        return
      }
      reportError(where, err)
    })
  }

  const isDerivedTargetRelPath = (rel: string): boolean =>
    rel === 'CORE.md' ||
    rel === 'cognition/self.md' ||
    rel === 'cognition/worldview.md' ||
    (rel.startsWith('cognition/relations/') && rel.endsWith('.md'))

  /**
   * Flush a single derived page (`CORE.md` / `cognition/*.md`) after the quiet idle window (`R-P1-2`):
   * writes `facts_and_prefs.md` FIRST so extracted manual items are never lost if CAS conflicts on page/baseline!
   */
  const flushSingleDerivedPageEdit = (agentId: string, filePath: string): void => {
    const paths = topology.ensureAgentScaffold(agentId)
    const rel = toPosixRelPath(paths.agentDir, filePath)
    if (!isDerivedTargetRelPath(rel)) return

    const curPage = cas.read(filePath)
    if (!curPage.exists) return

    const baselinePath = join(paths.baselineDir, rel)
    const baselineRead = cas.read(baselinePath)
    const today = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const diffRes = reconcileDerivedPageManualEdit(
      baselineRead.exists ? baselineRead.content : null,
      curPage.content,
      today,
    )

    if (diffRes.deletedDerivedKeys.length > 0) {
      saveSuppressedDerivedKeysSync(paths.suppressedDerivedFile, diffRes.deletedDerivedKeys)
    }

    if (diffRes.promotedCount > 0 || diffRes.updatedPinnedCount > 0) {
      if (diffRes.extractedManualItems.length > 0) {
        const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
        const nextFacts = upsertAtomicItemsById(
          parseAtomicDocument(curFacts.content),
          diffRes.extractedManualItems,
        )
        cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(nextFacts),
          curFacts.exists ? curFacts.sha256 : null,
        )
      }

      const protectedText = serializeDerivedPage(diffRes.protectedDocument)
      cas.write(filePath, protectedText, curPage.sha256)
      cas.write(baselinePath, protectedText)
    } else if (diffRes.deletedDerivedKeys.length > 0) {
      cas.write(baselinePath, curPage.content)
    }
  }

  const flushQuietMaintenance = async (rawAgentId?: string): Promise<void> => {
    const targetIds = rawAgentId ? [assertSafeAgentSlug(rawAgentId)] : getAllKnownAgentIds()
    for (const agentId of targetIds) {
      const prevTimer = quietTagTimers.get(agentId)
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer)
        quietTagTimers.delete(agentId)
      }

      const pendingSet = pendingDerivedPagesByAgent.get(agentId)
      if (pendingSet && pendingSet.size > 0) {
        const filesToFlush = [...pendingSet]
        pendingSet.clear()
        for (const fPath of filesToFlush) {
          try {
            flushSingleDerivedPageEdit(agentId, fPath)
          } catch (err) {
            reportError('memory:derived-quiet-flush', err)
          }
        }
      }

      await reconcileAgentIndex(agentId, false, true)
    }
  }

  const scheduleQuietMaintenanceWriteback = (agentId: string): void => {
    const prev = quietTagTimers.get(agentId)
    if (prev !== undefined) clearTimeout(prev)
    const timer = setTimeout(() => {
      quietTagTimers.delete(agentId)
      if (disposed) return
      const infra = getCoreInfra()
      if (infra) {
        const handle = infra.enqueueTask({
          kind: 'memory:normalize-tags',
          label: `Persist manual edits & item IDs for ${agentId}`,
          scopeKey: `agent:${agentId}`,
          priority: 'low',
          visibility: 'internal',
          preemptible: true,
          async run() {
            await flushQuietMaintenance(agentId)
          },
        })
        attachTaskErrorReporter('memory:normalize-tags', handle.result)
      } else {
        void flushQuietMaintenance(agentId).catch(err => reportError('memory:quiet-tag-flush', err))
      }
    }, quietWritebackMs)
    timer.unref?.()
    quietTagTimers.set(agentId, timer)
  }

  // Multi-agent file watcher (`P0-1`, `P0-3`, `P1-8`, `R-P1-2`)
  const watcher = new MemoryFileWatcher({
    watchDirs: [topology.sharedDir, topology.agentsRootDir],
    cas,
    debounceMs: 1500,
    onError: reportError,
    async onExternalChange(ev) {
      if (disposed) return
      if (ev.isConflictCopy) {
        conflictFiles = topology.scanConflictFiles()
        emitChange()
        return
      }

      const target = topology.resolveFileTarget(ev.filePath)
      if (target.kind === 'shared') {
        sharedActiveIdsCache = null
        frozenPromptCache.clear()
        const agentIds = getAllKnownAgentIds()
        for (const id of agentIds) {
          hydratedAgentIds.delete(id)
        }
        for (const id of agentIds) {
          if (disposed) return
          if (purgingAgentIds.has(id) || !existsSync(topology.forAgent(id).agentDir)) {
            continue
          }
          if (!workerClients.has(id) && !existsSync(topology.forAgent(id).sqliteIndexFile)) {
            bumpAgentRevision(id)
            continue
          }
          try {
            await reconcileAgentIndex(id, false, false)
          } catch (err) {
            if (purgingAgentIds.has(id) || !existsSync(topology.forAgent(id).agentDir)) {
              continue
            }
            throw err
          }
        }
        emitChange()
        if (!ev.deleted) {
          scheduleQuietMaintenanceWriteback(getDefaultAgentId())
        }
        return
      }

      if (target.kind === 'agent') {
        const { agentId, agentRelPath } = target
        if (purgingAgentIds.has(agentId)) {
          return
        }
        const targetPaths = topology.forAgent(agentId)
        if (ev.deleted && !existsSync(targetPaths.agentDir)) {
          // Whole agent partition was removed externally or purged — drop runtime caches and NEVER recreate empty scaffolds.
          watcher.cancelPendingPrefix(targetPaths.agentDir)
          cas.forgetDirectoryPrefix(targetPaths.agentDir)
          topology.forgetScaffoldedAgent(agentId)
          agentStates.delete(agentId)
          hydratedAgentIds.delete(agentId)
          hydratedJournalDateCounts.delete(agentId)
          inFlightInitialHydrate.delete(agentId)
          pendingDerivedPagesByAgent.delete(agentId)
          const orphanClient = workerClients.get(agentId)
          if (orphanClient) {
            workerClients.delete(agentId)
            workerEmbeddingSignatures.delete(agentId)
            workerEmbeddingGenerations.delete(agentId)
            pendingEmbeddingBackfillAgents.delete(agentId)
            void orphanClient.dispose().catch(() => {})
          }
          conflictFiles = topology.scanConflictFiles()
          emitChange()
          return
        }
        if (!ev.deleted && isDerivedTargetRelPath(agentRelPath)) {
          let pendingSet = pendingDerivedPagesByAgent.get(agentId)
          if (!pendingSet) {
            pendingSet = new Set<string>()
            pendingDerivedPagesByAgent.set(agentId, pendingSet)
          }
          pendingSet.add(ev.filePath)
          scheduleQuietMaintenanceWriteback(agentId)
        }
        bumpAgentRevision(agentId)
        await reconcileAgentIndex(agentId, false, false)
        if (!ev.deleted && agentRelPath.startsWith('items/')) {
          scheduleQuietMaintenanceWriteback(agentId)
        }
      }
    },
  })

  const lifecycleRegistry = getHostSessionLifecycleRegistry(ctx)
  const registeredSessionDisposers = lifecycleRegistry.disposers
  const capturedSessionDetachers = lifecycleRegistry.detachers
  const inFlightSessionCreates = lifecycleRegistry.inFlight

  // Sweep stale lifecycle closures for sessions that closed while `@apsis-ai/memory` was disabled.
  const sweepStaleSessionLifecycleHandles = (): void => {
    const liveAgentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get(
      'agents',
    )
    const liveSessionsSvc = (
      ctx as unknown as { get(k: 'sessions'): { get(id: SessionId): Session | undefined } | undefined }
    ).get('sessions')
    if (!liveAgentsSvc && !liveSessionsSvc) return
    for (const key of [...registeredSessionDisposers.keys()]) {
      if (inFlightSessionCreates.has(key)) continue
      const inAgents = liveAgentsSvc?.get(key as SessionId) !== undefined
      const inSessions = liveSessionsSvc?.get(key as SessionId) !== undefined
      if (!inAgents && !inSessions) {
        registeredSessionDisposers.delete(key)
      }
    }
    for (const key of [...capturedSessionDetachers.keys()]) {
      if (inFlightSessionCreates.has(key)) continue
      const inAgents = liveAgentsSvc?.get(key as SessionId) !== undefined
      const inSessions = liveSessionsSvc?.get(key as SessionId) !== undefined
      if (!inAgents && !inSessions) {
        capturedSessionDetachers.delete(key)
      }
    }
  }
  sweepStaleSessionLifecycleHandles()

  const registerSessionDisposer: ApsisMemoryService['registerSessionDisposer'] = (
    rawSessionId,
    disposeFn,
  ) => {
    const sid = rawSessionId.trim()
    registeredSessionDisposers.set(sid, disposeFn)
    return () => {
      if (registeredSessionDisposers.get(sid) === disposeFn) {
        registeredSessionDisposers.delete(sid)
      }
    }
  }

  // Automatically retain real `AgentHandle.dispose()` & `SessionStore.enter()` teardown closures
  // even when upstream callers (`dsh-api-session-controller`) discard `(await ctx.agents.create(...)).dispose` (`C-P1-01`).
  // Uses a shared Symbol-keyed method hook chain on the underlying target service so `@apsis-ai/memory`
  // and `@apsis-ai/group-chat` can load/unload in ANY order without clobbering each other's hooks (`P1-06`).
  const APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM = Symbol.for('apsis.lifecycle.methodHookChain.v1')
  interface SharedLifecycleMethodHookEntry {
    readonly before?: (args: readonly unknown[]) => (() => void) | void
    readonly after?: (result: unknown, args: readonly unknown[]) => void
  }
  interface SharedLifecycleMethodHookSlot {
    readonly original: (...args: unknown[]) => unknown
    readonly hadOwnProperty: boolean
    readonly wrapper: (...args: unknown[]) => unknown
    readonly isAsync: boolean
    readonly hooks: Set<SharedLifecycleMethodHookEntry>
  }
  const attachSharedLifecycleMethodHook = (
    raw: Record<PropertyKey, unknown>,
    methodName: string,
    isAsync: boolean,
    hook: SharedLifecycleMethodHookEntry,
  ): (() => void) => {
    let registry = raw[APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM] as
      | Map<string, SharedLifecycleMethodHookSlot>
      | undefined
    if (!registry) {
      registry = new Map<string, SharedLifecycleMethodHookSlot>()
      Object.defineProperty(raw, APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM, {
        value: registry,
        configurable: true,
        writable: true,
      })
    }
    let slot = registry.get(methodName)
    if (!slot) {
      const original = raw[methodName]
      if (typeof original !== 'function') {
        return () => {}
      }
      const hadOwnProperty = Object.prototype.hasOwnProperty.call(raw, methodName)
      const origFn = original as (...args: unknown[]) => unknown
      const hooks = new Set<SharedLifecycleMethodHookEntry>()
      const wrapper = isAsync
        ? async function (this: unknown, ...args: unknown[]) {
            const invokedHooks = [...hooks]
            const cleanups: Array<() => void> = []
            for (const h of invokedHooks) {
              try {
                const cleanup = h.before?.(args)
                if (typeof cleanup === 'function') cleanups.push(cleanup)
              } catch {
                // Observer isolation
              }
            }
            try {
              const result = await Reflect.apply(origFn, this, args)
              for (const h of invokedHooks) {
                try {
                  h.after?.(result, args)
                } catch {
                  // Observer isolation
                }
              }
              return result
            } finally {
              for (const fn of cleanups) {
                try {
                  fn()
                } catch {
                  // Cleanup isolation
                }
              }
            }
          }
        : function (this: unknown, ...args: unknown[]) {
            const invokedHooks = [...hooks]
            const cleanups: Array<() => void> = []
            for (const h of invokedHooks) {
              try {
                const cleanup = h.before?.(args)
                if (typeof cleanup === 'function') cleanups.push(cleanup)
              } catch {
                // Observer isolation
              }
            }
            try {
              const result = Reflect.apply(origFn, this, args)
              for (const h of invokedHooks) {
                try {
                  h.after?.(result, args)
                } catch {
                  // Observer isolation
                }
              }
              return result
            } finally {
              for (const fn of cleanups) {
                try {
                  fn()
                } catch {
                  // Cleanup isolation
                }
              }
            }
          }
      slot = { original: origFn, hadOwnProperty, wrapper, isAsync, hooks }
      registry.set(methodName, slot)
      raw[methodName] = wrapper
    }
    slot.hooks.add(hook)
    const activeSlot = slot
    const activeRegistry = registry
    let removed = false
    return () => {
      if (removed) return
      removed = true
      activeSlot.hooks.delete(hook)
      if (activeSlot.hooks.size === 0) {
        if (activeRegistry.get(methodName) === activeSlot) {
          activeRegistry.delete(methodName)
        }
        if (raw[methodName] === activeSlot.wrapper) {
          if (activeSlot.hadOwnProperty) {
            raw[methodName] = activeSlot.original
          } else {
            delete raw[methodName]
          }
        }
        if (activeRegistry.size === 0) {
          delete raw[APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM]
        }
      }
    }
  }

  ctx.inject(['agents'], child => {
    child.effect(() => {
      sweepStaleSessionLifecycleHandles()
      const svc = child.agents as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as Record<PropertyKey, unknown>
      let hookActive = true
      const detachFns: Array<() => void> = []

      // R2-P1-07: Do NOT gate `captureHandleDispose` on `hookActive`: `detach()` removes this hook
      // from `activeSlot.hooks` synchronously on unload so new calls never invoke it, while any
      // already in-flight `create`/`resume`/`createFromData` snapshotted at call start MUST still
      // record `AgentHandle.dispose` into the root `lifecycleRegistry` when it resolves.
      const captureHandleDispose = (result: unknown): void => {
        const handle = result as { agent?: { id?: unknown }; dispose?: () => Promise<void> } | undefined
        if (handle?.agent?.id && typeof handle.dispose === 'function') {
          registeredSessionDisposers.set(String(handle.agent.id), () => handle.dispose!())
        }
      }

      detachFns.push(
        attachSharedLifecycleMethodHook(raw, 'create', true, {
          before(args) {
            const reqSid = (args[0] as { readonly sessionId?: unknown } | undefined)?.sessionId
            const trackedKey =
              typeof reqSid === 'string' && reqSid.trim().length > 0 ? reqSid.trim() : null
            if (!trackedKey) return undefined
            inFlightSessionCreates.add(trackedKey)
            return () => {
              inFlightSessionCreates.delete(trackedKey)
            }
          },
          after: captureHandleDispose,
        }),
      )

      detachFns.push(
        attachSharedLifecycleMethodHook(raw, 'resume', true, {
          before(args) {
            const reqSid = args[0] as
              | { readonly resumeSessionId?: unknown; readonly sessionId?: unknown }
              | undefined
            const rawId = reqSid?.resumeSessionId ?? reqSid?.sessionId
            const trackedKey =
              typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null
            if (!trackedKey) return undefined
            inFlightSessionCreates.add(trackedKey)
            return () => {
              inFlightSessionCreates.delete(trackedKey)
            }
          },
          after: captureHandleDispose,
        }),
      )

      // DSH 0.3.0: `session/fork`, sidechat & other data-first paths call `createFromData(data, opts)`
      // directly without passing through `create()`; the session id lives on `data.header.id`.
      detachFns.push(
        attachSharedLifecycleMethodHook(raw, 'createFromData', true, {
          before(args) {
            const header = (args[0] as { readonly header?: { readonly id?: unknown } } | undefined)
              ?.header
            const rawId = header?.id
            const trackedKey =
              typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null
            if (!trackedKey) return undefined
            inFlightSessionCreates.add(trackedKey)
            return () => {
              inFlightSessionCreates.delete(trackedKey)
            }
          },
          after: captureHandleDispose,
        }),
      )

      detachFns.push(
        attachSharedLifecycleMethodHook(raw, 'register', false, {
          after(result, args) {
            if (!hookActive) return
            const agent = args[0] as { id?: unknown } | undefined
            const disposer = result as (() => Promise<void> | void) | undefined
            if (
              agent?.id &&
              typeof disposer === 'function' &&
              !registeredSessionDisposers.has(String(agent.id))
            ) {
              registeredSessionDisposers.set(String(agent.id), disposer)
            }
          },
        }),
      )

      return () => {
        hookActive = false
        for (const detach of detachFns) {
          detach()
        }
      }
    })
  })

  ctx.inject(['sessions'], child => {
    child.effect(() => {
      sweepStaleSessionLifecycleHandles()
      const svc = child.sessions as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as Record<PropertyKey, unknown>
      let hookActive = true
      const detachEnter = attachSharedLifecycleMethodHook(raw, 'enter', false, {
        after(result, args) {
          if (!hookActive) return
          const session = args[0] as { id?: unknown } | undefined
          const detach = result as (() => void) | undefined
          if (session?.id && typeof detach === 'function') {
            capturedSessionDetachers.set(String(session.id), detach)
          }
        },
      })
      return () => {
        hookActive = false
        detachEnter()
      }
    })
  })

  // Initialize scaffold, warm forgotten tombstones, migrate any mis-locked parent sessions (`CR-P0-1` + Option ②),
  // & kick off non-blocking initial index sync + cold Dreaming catch-up (`CR-P1-2`)!
  try {
    const bootAgentId = getDefaultAgentId()
    topology.ensureAgentScaffold(bootAgentId)
    syncEnabledGovernanceMeta()
    const sharedTombs = readAgentTombstones(cas, topology.sharedForgottenFile)
    for (const t of sharedTombs) {
      if (t.itemId) purgedItemIds.add(t.itemId)
    }
    for (const id of [bootAgentId, ...topology.listAgentIds()]) {
      const tombs = readAgentTombstones(cas, topology.forAgent(id).forgottenFile)
      for (const t of tombs) {
        if (t.itemId) purgedItemIds.add(t.itemId)
      }
    }
    // Migrate historical parent sessions mis-locked by subagent fork or Option ① parent-lock (`CR-P0-1` & `R2-P2-08`),
    // prune transient `subagent` ledger clutter (`R2-P2-03`), AND avoid flooding hot caches with all cold history (`CR-P2-15`)!
    const bootLineage = loadSessionLineageLedger(topology.sessionLineageFile)
    let lineageMigrated = false
    const migratedSessions: Record<string, PersistedSessionLineageEntry> = {}
    const legacyReasonlessReadonlyIds: string[] = []

    const canonicalPresentOnBoot = new Set(
      Object.keys(bootLineage.sessions).filter(k => k === normalizeLineageSessionKey(k)),
    )
    for (const [rawKey, rawEntry] of Object.entries(bootLineage.sessions)) {
      if (rawEntry.origin === 'subagent') {
        lineageMigrated = true
        continue
      }
      const sid = normalizeLineageSessionKey(rawKey)
      if (!sid) {
        lineageMigrated = true
        continue
      }
      if (rawKey !== sid) {
        lineageMigrated = true
      }
      let entry: PersistedSessionLineageEntry = rawEntry
      const existingCanon = migratedSessions[sid]
      if (existingCanon) {
        // Order-independent merge (`R7-P1-05`): canonical key (`rawKey === sid`) ALWAYS wins over legacy
        // `s_`-prefixed duplicate regardless of JSON key iteration order, while preserving monotonic safety fields.
        const incomingIsCanon = rawKey === sid
        const existingIsCanon = !incomingIsCanon && canonicalPresentOnBoot.has(sid)
        const primary = incomingIsCanon
          ? entry
          : existingIsCanon
            ? existingCanon
            : (entry.updatedAt ?? 0) > (existingCanon.updatedAt ?? 0)
              ? entry
              : existingCanon
        const secondary = primary === entry ? existingCanon : entry
        const mergedDisabled = mergeDisabledRangeLists(
          primary.disabledSeqRanges,
          secondary.disabledSeqRanges,
        )
        entry = {
          ...secondary,
          ...primary,
          ...(primary.rootUserMessageId ?? secondary.rootUserMessageId
            ? { rootUserMessageId: primary.rootUserMessageId ?? secondary.rootUserMessageId }
            : {}),
          ...(primary.pendingDelete ?? secondary.pendingDelete
            ? { pendingDelete: primary.pendingDelete ?? secondary.pendingDelete }
            : {}),
          ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
        }
        lineageMigrated = true
      }
      if (entry.rootUserMessageId) {
        sessionRootUserMsgIds.set(sid, entry.rootUserMessageId)
      }
      if (
        !entry.isSeededFork &&
        entry.mode === 'readonly' &&
        entry.modeReason === 'fork_readonly'
      ) {
        migratedSessions[sid] = {
          ...entry,
          mode: 'write',
          modeReason: 'user',
          updatedAt: Date.now(),
        }
        lineageMigrated = true
        continue
      }
      if (
        !entry.isSeededFork &&
        entry.mode === 'readonly' &&
        entry.modeReason === undefined
      ) {
        legacyReasonlessReadonlyIds.push(sid)
      }
      migratedSessions[sid] = entry
    }
    if (lineageMigrated) {
      saveSessionLineageLedger(topology.sessionLineageFile, { sessions: migratedSessions })
    }
    if (legacyReasonlessReadonlyIds.length > 0) {
      ctx.inject(['sessionQuery'], child => {
        child.effect(() => {
          const sq = child.sessionQuery as {
            observeSession?(
              id: SessionId,
            ): Promise<{ header: Session['header']; events: readonly SessionEvent[]; [Symbol.dispose]?: () => void }>
          }
          if (!sq?.observeSession) return () => {}
          void (async () => {
            for (const sid of legacyReasonlessReadonlyIds) {
              if (disposed) break
              try {
                const obs = await sq.observeSession!(sid as SessionId)
                try {
                  if (obs.header?.origin === 'subagent' || obs.header?.isSeeded) continue
                  let sawTurnStart = false
                  let sawBlankUserReadonly = false
                  let sawMidTurnOrForkReadonly = false
                  for (const ev of obs.events) {
                    if (ev.type === 'turn/start') sawTurnStart = true
                    const rec = pluginRecordOf(ev)
                    if (
                      rec?.type === 'plugin:apsis-memory/session-mode' &&
                      rec.data &&
                      typeof rec.data === 'object'
                    ) {
                      const m = (rec.data as { mode?: unknown }).mode
                      const r = (rec.data as { reason?: unknown }).reason
                      if (m === 'readonly') {
                        if (r === 'fork_readonly' || sawTurnStart) {
                          sawMidTurnOrForkReadonly = true
                        } else {
                          sawBlankUserReadonly = true
                        }
                      }
                    }
                  }
                  if (sawMidTurnOrForkReadonly || !sawBlankUserReadonly) {
                    upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
                      mode: 'write',
                      modeReason: 'user',
                    })
                  } else {
                    upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
                      modeReason: 'user',
                    })
                  }
                } finally {
                  obs[Symbol.dispose]?.()
                }
              } catch {
                // Cold session may no longer exist on disk
              }
            }
          })()
          return () => {}
        })
      })
    }
    watcher.start()
    // Workers are lazily spawned on first use (`M05`) rather than eagerly spawning one thread
    // per known agent partition on boot. Snapshot stats read plaintext files directly until
    // a worker is hydrated for that agent.
  } catch (err) {
    reportError('memory:boot', err)
  }

  // Register `'memory'` topic onto `@apsis-ai/core-infra`'s single multiplexed `/api/apsis/stream` when available
  ctx.inject(['apsisCoreInfra'], child => {
    child.effect(() => {
      unregisterMultiplexTopic = child.apsisCoreInfra.registerStreamTopic('memory', buildSnapshot)
      return () => {
        unregisterMultiplexTopic?.()
        unregisterMultiplexTopic = undefined
      }
    })
  })

  // --- Session Mode & Agent Identity Hydration / Locking (`P1-4`) ---

  const isSubagentSession = (session?: Pick<Session, 'header'> | null): boolean =>
    session?.header?.origin === 'subagent'

  const hasPendingDeleteFlag = (rawSessionId: string): boolean => {
    const clean = rawSessionId.replace(/^s_/, '')
    if (!clean) return false
    return getPendingDeleteSessionSet(topology.sessionLineageFile).has(clean)
  }

  const isGroupHeaderOrEvents = (
    header: { readonly origin?: string } | undefined,
    events: readonly SessionEvent[],
  ): boolean => {
    const origin = header?.origin
    if (origin === 'group-chat' || origin === 'group') return true
    return events.some(ev => {
      const rec = pluginRecordOf(ev)
      return (rec as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session'
    })
  }

  /**
   * Reconstruct `.session-lineage.json` from persisted session event logs (`agent-binding`, `session-mode`,
   * `disabled-window`, `isSeeded`) whenever `.session-lineage.json` was quarantined due to corruption (`R3-P2-01`)!
   */
  const ensureQuarantinedLineageRebuiltAsync = async (): Promise<boolean> => {
    if (disposed) return false
    const govRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
    if (govRead.corrupt) return false
    const govMeta = govRead.meta
    if (!govMeta.lineageQuarantinedNeedsRebuild) {
      return true
    }
    if (activeLineageRebuildPromise) {
      return activeLineageRebuildPromise
    }

    activeLineageRebuildPromise = (async (): Promise<boolean> => {
      try {
        if (disposed) return false
        const persistenceSvc = (
          ctx as unknown as {
            get(k: 'sessionPersistence'):
              | { list(): Promise<readonly { header: Session['header'] }[]> }
              | undefined
          }
        ).get('sessionPersistence')
        const sessionQuerySvc = (
          ctx as unknown as {
            get(k: 'sessionQuery'):
              | {
                  observeSession?(
                    id: SessionId,
                  ): Promise<{
                    header: Session['header']
                    events: readonly SessionEvent[]
                    [Symbol.dispose]?: () => void
                  }>
                }
              | undefined
          }
        ).get('sessionQuery')
        if (!persistenceSvc || !sessionQuerySvc?.observeSession) {
          return false
        }

        const initialLedger = loadSessionLineageLedger(topology.sessionLineageFile)
        // Track ONLY newly reconstructed entries separately from `initialLedger.sessions` so
        // merging into the latest on-disk ledger never resurrects entries deleted during the rebuild (`R5-P2-02`)!
        const initialSessionIds = new Set(
          Object.keys(initialLedger.sessions).map(k => normalizeLineageSessionKey(k)),
        )
        const newlyRebuiltSessions: Record<string, PersistedSessionLineageEntry> = {}
        const persisted = await persistenceSvc.list()
        if (disposed) return false
        let allObservedOk = true

        for (const snap of persisted) {
          if (disposed) return false
          const rawSid = String(snap.header?.id ?? '')
          const cleanSid = normalizeLineageSessionKey(rawSid)
          if (!rawSid || !cleanSid || snap.header.origin === 'subagent') continue
          if (initialSessionIds.has(cleanSid) || newlyRebuiltSessions[cleanSid] !== undefined) continue

          try {
            const obs = await sessionQuerySvc.observeSession(rawSid as SessionId)
            try {
              if (disposed) return false
              if (obs.header?.origin === 'subagent') continue
              const obsInheritedCut = Number(
                (obs as { readonly inheritedEventCount?: unknown }).inheritedEventCount ?? 0,
              )
              const logMeta = extractSessionLogGovernanceMeta(obs.events, obsInheritedCut)
              if (logMeta.isGroupSession || isGroupHeaderOrEvents(obs.header as { origin?: string } | undefined, obs.events)) {
                newlyRebuiltSessions[cleanSid] = {
                  origin: 'foreground',
                  mode: logMeta.mode === 'incognito' ? 'incognito' : 'readonly',
                  modeReason: logMeta.mode === 'incognito' ? (logMeta.modeReason ?? 'user') : 'group',
                  isGroupSession: true,
                  updatedAt: Date.now(),
                }
                continue
              }
              const createdAfterEnable =
                govMeta.firstEnabledAt !== undefined &&
                typeof obs.header?.createdAt === 'number' &&
                obs.header.createdAt >= govMeta.firstEnabledAt
              const seeded = Boolean(obs.header?.isSeeded)

              if (!logMeta.sawMemoryPluginRecord && !createdAfterEnable && !seeded) {
                continue
              }

              const maxSeq = Number(obs.events.at(-1)?.seq ?? 0)
              const timeRanges = computeTimeWindowDisabledSeqRanges(
                obs.events,
                govMeta.disabledTimeIntervals,
              )
              const mergedDisabled = mergeDisabledRangeLists(logMeta.disabledSeqRanges, timeRanges)

              // Sessions that ONLY ran while memory was disabled (no `agentId`/`mode`, 0 enabled primary turns)
              // stay un-consolidated (`dreamCaughtUpSeq: maxSeq`)!
              const extracted =
                maxSeq > 0
                  ? extractAuthenticIncrementalTurns({
                      events: obs.events,
                      dreamedUpToSeq: 0,
                      currentSeq: maxSeq,
                      ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
                    })
                  : { primaryTurns: [] }
              const isDisabledOnly =
                extracted.primaryTurns.length === 0 &&
                !logMeta.agentId &&
                !logMeta.mode &&
                mergedDisabled.length > 0
              if (isDisabledOnly) {
                continue
              }

              const isMonotonicBranch = seeded || logMeta.isBtwSession
              const effectiveMode = isMonotonicBranch
                ? logMeta.mode === 'incognito'
                  ? 'incognito'
                  : 'readonly'
                : logMeta.mode
              const effectiveReason = isMonotonicBranch
                ? logMeta.mode === 'incognito'
                  ? (logMeta.modeReason ?? 'user')
                  : 'fork_readonly'
                : logMeta.modeReason
              const rootMsgId = extractRootUserMessageId(obs.events)

              newlyRebuiltSessions[cleanSid] = {
                origin: 'foreground',
                ...(logMeta.agentId ? { agentId: logMeta.agentId } : {}),
                ...(effectiveMode ? { mode: effectiveMode } : {}),
                ...(effectiveReason ? { modeReason: effectiveReason } : {}),
                ...(seeded ? { isSeededFork: true } : {}),
                ...(logMeta.isBtwSession ? { isBtwSession: true } : {}),
                ...(logMeta.isPromotedBtwSession ? { isPromotedBtw: true } : {}),
                ...(obs.header?.parentSession
                  ? { parentSessionId: normalizeLineageSessionKey(String(obs.header.parentSession)) }
                  : {}),
                ...(rootMsgId ? { rootUserMessageId: rootMsgId } : {}),
                ...(maxSeq > 0 ? { lastKnownSeq: maxSeq } : {}),
                ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
                updatedAt: Date.now(),
              }
            } finally {
              obs[Symbol.dispose]?.()
            }
          } catch {
            allObservedOk = false
          }
        }

        if (disposed) return false
        // Merge ONLY newly reconstructed entries into the latest on-disk ledger so concurrent deletes
        // AND concurrent writes to existing entries both win (`P2-04`, `R5-P2-02`)!
        const latestLedger = loadSessionLineageLedger(topology.sessionLineageFile)
        saveSessionLineageLedger(topology.sessionLineageFile, {
          sessions: {
            ...newlyRebuiltSessions,
            ...latestLedger.sessions,
          },
        })
        if (allObservedOk && !disposed) {
          markLineageQuarantinedInGovernanceMeta(topology.memoryRootDir, false)
          const refreshed = readGovernanceMetaReadOnly(topology.memoryRootDir)
          cachedGovernanceMeta = refreshed.corrupt ? undefined : refreshed.meta
        }
        return allObservedOk
      } finally {
        activeLineageRebuildPromise = null
      }
    })()

    return activeLineageRebuildPromise
  }

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') return sessionOrId
    const candidates = buildSessionIdCandidates(sessionOrId)
    const sessionsSvc = (ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }).get('sessions')
    for (const id of candidates) {
      const found = sessionsSvc?.get(id as SessionId)
      if (found) return found
    }
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    for (const id of candidates) {
      const found = agentsSvc?.get(id as SessionId)?.session
      if (found) return found
    }
    return undefined
  }

  const readSessionEventsSafe = (session: Session): readonly SessionEvent[] => {
    const maybe = session as unknown as { snapshotEvents?: () => readonly SessionEvent[] }
    if (typeof maybe.snapshotEvents === 'function') {
      try {
        return maybe.snapshotEvents()
      } catch {
        return []
      }
    }
    return []
  }

  /**
   * Strict read-only event reader for security-sensitive opening-memory inspection (`UX4-P1-01`).
   * Never swallows `snapshotEvents()` exceptions or missing readers into `[]` (which could look blank).
   */
  const readSessionEventsStrict = (session: Session): readonly SessionEvent[] => {
    const maybe = session as unknown as { snapshotEvents?: () => readonly SessionEvent[] }
    if (typeof maybe.snapshotEvents !== 'function') {
      throw new Error('[apsis-memory] Session does not expose snapshotEvents() for read-only inspection.')
    }
    const events = maybe.snapshotEvents()
    if (!Array.isArray(events)) {
      throw new Error('[apsis-memory] Session snapshotEvents() returned a non-array value.')
    }
    return events
  }

  const markSessionAsGroup = (sid: string, session?: Session): void => {
    const cleanSid = sid.replace(/^s_/, '')
    if (!cleanSid) return
    nonGroupSessionIds.delete(cleanSid)
    groupSessionIds.add(cleanSid)
    frozenPromptCache.delete(cleanSid)
    sessionLastKnownSeqs.delete(cleanSid)

    const existingMode = sessionModes.get(cleanSid)
    if (existingMode !== 'incognito') {
      setHotSessionMapEntry(sessionModes, cleanSid, 'readonly')
      setHotSessionMapEntry(sessionModeReasons, cleanSid, 'group')
    }

    const existingLedger = loadSessionLineageLedger(topology.sessionLineageFile).sessions[cleanSid]
    if (
      existingLedger &&
      (!existingLedger.isGroupSession ||
        (existingLedger.mode !== 'incognito' &&
          (existingLedger.mode !== 'readonly' || existingLedger.modeReason !== 'group')))
    ) {
      upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
        mode: existingLedger.mode === 'incognito' ? 'incognito' : 'readonly',
        modeReason: existingLedger.mode === 'incognito' ? (existingLedger.modeReason ?? 'user') : 'group',
        isGroupSession: true,
      })
    }
    if (session) {
      hydratedSessions.add(session)
      hydratedDisabledSessions.add(session)
    }
  }

  const isSharedGroupSession = (sessionOrId: Session | string): boolean => {
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)).replace(/^s_/, '')
    if (sid && groupSessionIds.has(sid)) return true
    if (sid && nonGroupSessionIds.has(sid)) return false

    const live = lookupLiveSession(sessionOrId)
    if (live) {
      const events = readSessionEventsSafe(live)
      if (isGroupHeaderOrEvents(live.header as { origin?: string } | undefined, events)) {
        if (sid) markSessionAsGroup(sid, live)
        return true
      }
    }

    if (sid) {
      const entry = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]
      if (entry?.isGroupSession || entry?.modeReason === 'group') {
        nonGroupSessionIds.delete(sid)
        groupSessionIds.add(sid)
        return true
      }
      // Cache negative result for store-managed live sessions (`P3R2-P2-03`): late group tagging is
      // intercepted incrementally by `session/event` -> `markSessionAsGroup`, and cleared on `session/disposed`.
      if (live && lookupLiveSession(sid) === live) {
        nonGroupSessionIds.add(sid)
      }
    }
    return false
  }

  const computeLastCompletedTurnSeq = (events: readonly SessionEvent[], fallbackSeq: number): number => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === 'turn/end') {
        return Number(events[i]!.seq)
      }
    }
    return Math.max(0, fallbackSeq)
  }

  const recordForkLineageAndLockIfDiverged = (
    sid: string,
    session: Session,
    events: readonly SessionEvent[],
  ): void => {
    // Hard subagent guard (`CR-P0-1`): DSH `subagent-fork-in-process` copies parent prefix events & root `MessageId`
    // into a child with `origin: 'subagent'`. NEVER mistake a subagent for a user conversation branch!
    if (isSubagentSession(session) || !isMemoryEnabled()) return

    const ledger = loadSessionLineageLedger(topology.sessionLineageFile)
    for (const [knownSid, entry] of Object.entries(ledger.sessions)) {
      if (
        entry.origin !== 'subagent' &&
        entry.rootUserMessageId &&
        !sessionRootUserMsgIds.has(knownSid)
      ) {
        sessionRootUserMsgIds.set(knownSid, entry.rootUserMessageId)
      }
    }

    const rootMsgId = extractRootUserMessageId(events) ?? ledger.sessions[sid]?.rootUserMessageId ?? null
    if (rootMsgId && !sessionRootUserMsgIds.has(sid)) {
      sessionRootUserMsgIds.set(sid, rootMsgId)
    }

    const seededFork = isSeededForkSession(session, events) || Boolean(ledger.sessions[sid]?.isSeededFork)
    const explicitParent = session.header?.parentSession ? String(session.header.parentSession) : undefined

    upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
      origin: 'foreground',
      ...(rootMsgId ? { rootUserMessageId: rootMsgId } : {}),
      ...(seededFork ? { isSeededFork: true } : {}),
      ...(explicitParent ? { parentSessionId: explicitParent } : {}),
    })

    // Approved Option ② (`11_phase2b_code_review_clair.md §7`):
    // Lock ONLY the branched child session (`seededFork === true`) into `readonly`;
    // the parent main-line conversation stays in `'write'` mode and consolidates normally!
    if (seededFork) {
      lockSessionReadonlyOnFork(session)
    }

    if (rootMsgId) {
      const latestLedger = loadSessionLineageLedger(topology.sessionLineageFile)
      for (const [otherSid, otherRootMsgId] of sessionRootUserMsgIds.entries()) {
        if (otherSid === sid || otherRootMsgId !== rootMsgId) continue
        const otherLive = lookupLiveSession(otherSid)
        if (isSubagentSession(otherLive) || latestLedger.sessions[otherSid]?.origin === 'subagent') {
          continue
        }

        const otherEvents = otherLive ? readSessionEventsSafe(otherLive) : []
        const otherSeeded =
          (otherLive ? isSeededForkSession(otherLive, otherEvents) : false) ||
          Boolean(latestLedger.sessions[otherSid]?.isSeededFork)

        // Persist parent -> child fork edge in `.session-lineage.json` for delete-cascade (`C-P1-07`)
        // while locking ONLY the seeded fork child (`Option ②`)!
        if (seededFork && !otherSeeded) {
          upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
            parentSessionId: otherSid,
            isSeededFork: true,
          })
          lockSessionReadonlyOnFork(session)
        } else if (!seededFork && otherSeeded) {
          upsertSessionLineageEntry(topology.sessionLineageFile, otherSid, {
            parentSessionId: sid,
            isSeededFork: true,
          })
          lockSessionReadonlyOnFork(otherLive ?? otherSid)
        } else if (seededFork && otherSeeded) {
          lockSessionReadonlyOnFork(session)
          lockSessionReadonlyOnFork(otherLive ?? otherSid)
        }
      }
    }
  }

  const isSeededForkFromIncognitoSource = (
    session: Session | undefined,
    events: readonly SessionEvent[],
    persistedEntry: { readonly parentSessionId?: string; readonly mode?: SessionMemoryMode } | undefined,
  ): boolean => {
    const parentSidRaw =
      (session?.header?.parentSession ? String(session.header.parentSession) : undefined) ??
      persistedEntry?.parentSessionId
    const cleanParentSid = parentSidRaw ? parentSidRaw.trim().replace(/^s_/, '') : undefined
    if (cleanParentSid) {
      if (sessionModes.get(cleanParentSid) === 'incognito') return true
      const parentEntry = loadSessionLineageLedger(topology.sessionLineageFile).sessions[cleanParentSid]
      if (parentEntry?.mode === 'incognito') return true
    }
    if (events.length > 0) {
      const fullLogMeta = extractSessionLogGovernanceMeta(events, 0)
      if (fullLogMeta.mode === 'incognito') return true
    }
    return false
  }

  const hydrateSessionFromLog = (session: Session, syncPersistedDisabledRanges = false): void => {
    const memoryEnabled = isMemoryEnabled()
    const govMeta = syncEnabledGovernanceMeta()
    if (memoryEnabled && hydratedSessions.has(session)) return
    if (!memoryEnabled && hydratedDisabledSessions.has(session)) return
    const sid = String(session.id)
    const cleanSid = sid.replace(/^s_/, '')

    // Subagent fast-path (`CR-P0-1` & `R2-P2-03`): inherit parent Agent/mode dynamically via `header.parentSession`
    // without writing permanent clutter entries into `.session-lineage.json`!
    if (isSubagentSession(session)) {
      if (cleanSid && lookupLiveSession(cleanSid) === session) {
        nonGroupSessionIds.add(cleanSid)
      }
      hydratedSessions.add(session)
      hydratedDisabledSessions.add(session)
      return
    }

    const prevMode = sessionModes.get(cleanSid) ?? sessionModes.get(sid)
    const prevReason = sessionModeReasons.get(cleanSid) ?? sessionModeReasons.get(sid)
    const prevAgent = sessionAgentBindings.get(cleanSid) ?? sessionAgentBindings.get(sid)
    const prevForkFlag = seededForkSessionIds.has(cleanSid)
    const revBefore = globalRevision

    const events = readSessionEventsSafe(session)
    const ledgerSessions = loadSessionLineageLedger(topology.sessionLineageFile).sessions
    const persistedEntry = ledgerSessions[cleanSid] ?? ledgerSessions[sid]
    const logMeta = extractSessionLogGovernanceMeta(
      events,
      Number(session.inheritedEventCount ?? 0),
    )
    if (logMeta.sawTurnStart) {
      sessionStartedCache.add(cleanSid)
    }

    // Shared group-chat guard (`P3-P0-01`, Approved §5-① Option A):
    // v1 group sessions are uniformly `readonly` (`modeReason: 'group'`, unless explicitly `'incognito'`).
    // Never auto-heal them to `'write'`, never register them as writable in `.session-lineage.json`, and never run fork detection.
    if (
      logMeta.isGroupSession ||
      isGroupHeaderOrEvents(session.header as { origin?: string } | undefined, events) ||
      persistedEntry?.isGroupSession ||
      persistedEntry?.modeReason === 'group'
    ) {
      const envIncognito = events.some(ev => {
        const rec = pluginRecordOf(ev) as
          | { type?: string; data?: { readonly memoryMode?: unknown } }
          | undefined
        return rec?.type === 'plugin:apsis-group-chat/session' && rec.data?.memoryMode === 'incognito'
      })
      const groupMode: SessionMemoryMode =
        prevMode === 'incognito' ||
        logMeta.mode === 'incognito' ||
        persistedEntry?.mode === 'incognito' ||
        envIncognito
          ? 'incognito'
          : 'readonly'
      const groupReason: SessionMemoryModeReason =
        groupMode === 'incognito'
          ? (prevReason ?? persistedEntry?.modeReason ?? logMeta.modeReason ?? 'user')
          : 'group'
      setHotSessionMapEntry(sessionModes, cleanSid, groupMode)
      setHotSessionMapEntry(sessionModeReasons, cleanSid, groupReason)
      markSessionAsGroup(cleanSid, session)
      return
    }

    if (cleanSid && lookupLiveSession(cleanSid) === session) {
      nonGroupSessionIds.add(cleanSid)
    }

    const logMode = logMeta.mode
    const logReason = logMeta.modeReason
    const logAgentId = logMeta.agentId
    const logProfileAgentId = logMeta.profileAgentId
    const sawBlankUserReadonly = logMeta.sawBlankUserReadonly
    const sawMemoryPluginRecord = logMeta.sawMemoryPluginRecord

    const seededFork = isSeededForkSession(session, events) || Boolean(persistedEntry?.isSeededFork)
    const isBtwFork = logMeta.isBtwSession || Boolean(persistedEntry?.isBtwSession)
    const isPromotedBtw = logMeta.isPromotedBtwSession || Boolean(persistedEntry?.isPromotedBtw)
    const isMonotonicFork = seededFork || isBtwFork
    if (seededFork && (!isBtwFork || isPromotedBtw)) {
      recordSeededForkSessionId(cleanSid)
    }
    // Share identical agent ownership rules with opening preview & Turn 1 prompt injection (`UX4-P1-02`):
    // - Recognize `plugin:apsis-agent-profile/binding` when unambiguous without polluting `sessionAgentBindings`
    //   (so a later conflicting `plugin:apsis-memory/agent-binding` is NEVER shadowed by hot cache).
    // - Honor `pendingAgentSyncToLog` ONLY on genuinely unstarted sessions (never bypass permanent lock!).
    const sessionAlreadyStarted =
      sessionStartedCache.has(cleanSid) ||
      sessionStartedCache.has(sid) ||
      Boolean(persistedEntry?.rootUserMessageId) ||
      Boolean(logMeta.sawTurnStart) ||
      events.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')
    if (sessionAlreadyStarted) {
      markSessionStarted(cleanSid)
    }

    const hasPendingColdAgent =
      !sessionAlreadyStarted &&
      persistedEntry?.pendingAgentSyncToLog === true &&
      Boolean(persistedEntry?.agentId)
    const staleRejectedColdAgent =
      sessionAlreadyStarted && persistedEntry?.pendingAgentSyncToLog === true
    const memoryAgentCandidate = hasPendingColdAgent
      ? (persistedEntry?.agentId ?? logAgentId ?? prevAgent)
      : staleRejectedColdAgent
        ? logAgentId
        : (logAgentId ?? prevAgent ?? persistedEntry?.agentId)
    const hasAgentOwnershipConflict = Boolean(
      memoryAgentCandidate && logProfileAgentId && memoryAgentCandidate !== logProfileAgentId,
    )
    const shouldSyncAgentToLog =
      !hasAgentOwnershipConflict &&
      hasPendingColdAgent &&
      Boolean(memoryAgentCandidate) &&
      logAgentId !== memoryAgentCandidate

    if (hasAgentOwnershipConflict || staleRejectedColdAgent) {
      sessionAgentBindings.delete(cleanSid)
      sessionAgentBindings.delete(sid)
      frozenPromptCache.delete(cleanSid)
      frozenPromptCache.delete(sid)
    }
    if (!hasAgentOwnershipConflict && memoryAgentCandidate) {
      setHotSessionMapEntry(sessionAgentBindings, cleanSid, memoryAgentCandidate)
    }

    // Auto-heal migration (`CR-P0-1`, `R2-P2-08` + Option ②): heal non-forked main-line sessions mis-locked
    // with `fork_readonly` OR legacy reasonless mid-session `readonly`!
    const hasPendingColdMode =
      !sessionAlreadyStarted &&
      persistedEntry?.pendingModeSyncToLog === true &&
      Boolean(persistedEntry?.mode)
    const staleRejectedColdMode =
      sessionAlreadyStarted && persistedEntry?.pendingModeSyncToLog === true
    const explicitIncognito = hasPendingColdMode
      ? (prevMode ?? persistedEntry?.mode) === 'incognito'
      : staleRejectedColdMode
        ? logMode === 'incognito'
        : prevMode === 'incognito' ||
          persistedEntry?.mode === 'incognito' ||
          logMode === 'incognito'
    const wasLegacyReasonlessMisLock =
      !isMonotonicFork &&
      !explicitIncognito &&
      !hasPendingColdMode &&
      persistedEntry?.mode === 'readonly' &&
      persistedEntry?.modeReason === undefined &&
      logReason !== 'user' &&
      !sawBlankUserReadonly
    const wasMisLockedMainline =
      !isMonotonicFork &&
      !explicitIncognito &&
      !hasPendingColdMode &&
      ((logMode === 'readonly' && logReason === 'fork_readonly') ||
        (persistedEntry?.mode === 'readonly' && persistedEntry?.modeReason === 'fork_readonly') ||
        wasLegacyReasonlessMisLock)

    let effectiveMode: SessionMemoryMode | undefined
    let effectiveReason: SessionMemoryModeReason | undefined
    let shouldSyncModeToLog = false
    if (explicitIncognito) {
      // Cold explicit `incognito` (in hot map or lineage) MUST override stale `write` in closed log (`UX4-P1-03`).
      effectiveMode = 'incognito'
      effectiveReason = prevReason ?? persistedEntry?.modeReason ?? logReason ?? 'user'
      shouldSyncModeToLog = logMode !== 'incognito'
    } else if (wasMisLockedMainline) {
      effectiveMode = 'write'
      effectiveReason = 'user'
      if (memoryEnabled) {
        tryAppendPluginRecord(session, 'plugin:apsis-memory/session-mode', {
          mode: 'write',
          reason: 'user',
        })
      }
    } else if (isMonotonicFork) {
      const isIncognito = isSeededForkFromIncognitoSource(session, events, persistedEntry)
      effectiveMode = isIncognito ? 'incognito' : 'readonly'
      effectiveReason = isIncognito
        ? (prevReason ?? persistedEntry?.modeReason ?? logReason ?? 'user')
        : logMode === 'readonly' && logReason
          ? logReason
          : (persistedEntry?.modeReason ?? 'fork_readonly')
    } else if (hasPendingColdMode && (prevMode ?? persistedEntry?.mode)) {
      effectiveMode = prevMode ?? persistedEntry?.mode
      effectiveReason = prevReason ?? persistedEntry?.modeReason ?? 'user'
      shouldSyncModeToLog = logMode !== effectiveMode
    } else {
      effectiveMode = logMode ?? prevMode ?? persistedEntry?.mode
      effectiveReason =
        logReason ??
        prevReason ??
        persistedEntry?.modeReason ??
        (effectiveMode !== undefined && sawBlankUserReadonly ? 'user' : undefined)
    }

    if (effectiveMode) {
      setHotSessionMapEntry(sessionModes, cleanSid, effectiveMode)
      if (effectiveMode === 'incognito') {
        frozenPromptCache.delete(cleanSid)
        frozenPromptCache.delete(sid)
      }
    }
    if (effectiveReason) {
      setHotSessionMapEntry(sessionModeReasons, cleanSid, effectiveReason)
    }

    // While global memory switch is OFF (`R2-P1-02`), NEVER register new sessions into `.session-lineage.json`!
    if (!memoryEnabled) {
      hydratedDisabledSessions.add(session)
      if (
        globalRevision === revBefore &&
        (sessionModes.get(cleanSid) !== prevMode ||
          sessionModeReasons.get(cleanSid) !== prevReason ||
          sessionAgentBindings.get(cleanSid) !== prevAgent ||
          seededForkSessionIds.has(cleanSid) !== prevForkFlag)
      ) {
        emitChange()
      }
      return
    }

    hydratedSessions.add(session)
    bumpSessionMutationGen(cleanSid)
    const currentSeq = Number(session.seq ?? events.at(-1)?.seq ?? 0)

    // Sync pending cold mode/agent records into the live log and clear `pending*SyncToLog` ONLY AFTER
    // the append actually commits on a live (non-rolled-back) session (`UX4-P1-03` & `UX4-P1-02`).
    let modeSyncedNow = false
    if (shouldSyncModeToLog && effectiveMode) {
      const syncedReason = effectiveReason ?? 'user'
      modeSyncedNow = tryAppendPluginRecord(
        session,
        'plugin:apsis-memory/session-mode',
        {
          mode: effectiveMode,
          reason: syncedReason,
        },
        () => {
          persistedSessionModeLogKeys.set(cleanSid, `${effectiveMode}:${syncedReason}`)
          upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
            mode: effectiveMode,
            modeReason: syncedReason,
            pendingModeSyncToLog: false,
          })
        },
      )
    }
    let agentSyncedNow = false
    if (shouldSyncAgentToLog && memoryAgentCandidate) {
      agentSyncedNow = tryAppendPluginRecord(
        session,
        'plugin:apsis-memory/agent-binding',
        { agentId: memoryAgentCandidate },
        () => {
          upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
            agentId: memoryAgentCandidate,
            pendingAgentSyncToLog: false,
          })
        },
      )
    }

    // `R3-P2-03`: Do NOT register passive 0-event blank sessions on `session/created` / `getSessionMode`;
    // wait until first `turn/end` or explicit `setSessionMode` / `bindSessionToAgent` so empty tabs never bloat `.session-lineage.json`!
    if (
      persistedEntry === undefined &&
      currentSeq <= 0 &&
      !sawMemoryPluginRecord &&
      !isMonotonicFork
    ) {
      return
    }

    const completedTurnSeq = computeLastCompletedTurnSeq(events, 0)
    const timeDisabledRanges = computeTimeWindowDisabledSeqRanges(
      events,
      govMeta.disabledTimeIntervals,
    )
    let nextDisabledRanges = mergeDisabledRangeLists(
      persistedEntry?.disabledSeqRanges,
      mergeDisabledRangeLists(logMeta.disabledSeqRanges, timeDisabledRanges),
    )

    // Approved Product Rule (`R2-P1-02` & `R2-P1-03`): if a pre-memory historical session
    // (never previously tracked in ledger or memory plugin records, yet already containing completed turns)
    // is resumed after turning memory ON, shield its historical `[1, completedTurnSeq]` range so only NEW turns consolidate!
    const isUntrackedHistoricalResume =
      persistedEntry === undefined &&
      !sawMemoryPluginRecord &&
      !isMonotonicFork &&
      completedTurnSeq > 0
    if (isUntrackedHistoricalResume) {
      nextDisabledRanges = mergeDisabledSeqRanges(nextDisabledRanges, [1, completedTurnSeq])
    }

    // Mirror persisted lineage-only historical protection intervals (e.g. cold `rememberItem` shield)
    // into durable `plugin:apsis-memory/disabled-window` records ONLY on `session/created` resume
    // (never during passive read-only hydration of a running parent session such as `/btw` fork!).
    if (
      syncPersistedDisabledRanges &&
      persistedEntry?.disabledSeqRanges &&
      persistedEntry.disabledSeqRanges.length > 0
    ) {
      for (const [lo, hi] of persistedEntry.disabledSeqRanges) {
        const coveredInLog = logMeta.disabledSeqRanges.some(([lLo, lHi]) => lLo <= lo && lHi >= hi)
        if (!coveredInLog && hi > 0) {
          tryAppendPluginRecord(session, 'plugin:apsis-memory/disabled-window', {
            startSeq: Math.max(1, lo),
            endSeq: hi,
          })
        }
      }
    }

    const canClearPendingMode =
      persistedEntry?.pendingModeSyncToLog === true &&
      (sessionAlreadyStarted || modeSyncedNow || (effectiveMode !== undefined && logMode === effectiveMode))
    const canClearPendingAgent =
      persistedEntry?.pendingAgentSyncToLog === true &&
      (sessionAlreadyStarted ||
        agentSyncedNow ||
        (memoryAgentCandidate !== undefined && logAgentId === memoryAgentCandidate))

    upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
      origin: 'foreground',
      ...(staleRejectedColdAgent
        ? { agentId: logAgentId ?? null }
        : !hasAgentOwnershipConflict && memoryAgentCandidate
          ? { agentId: memoryAgentCandidate }
          : {}),
      ...(staleRejectedColdMode
        ? { mode: logMode ?? null, modeReason: logReason ?? null }
        : {
            ...(effectiveMode ? { mode: effectiveMode } : {}),
            ...(effectiveReason ? { modeReason: effectiveReason } : {}),
          }),
      ...(canClearPendingMode ? { pendingModeSyncToLog: false } : {}),
      ...(canClearPendingAgent ? { pendingAgentSyncToLog: false } : {}),
      ...(seededFork ? { isSeededFork: true } : {}),
      ...(isBtwFork ? { isBtwSession: true } : {}),
      ...(isPromotedBtw ? { isPromotedBtw: true } : {}),
      ...(currentSeq > 0 ? { lastKnownSeq: currentSeq } : {}),
      ...(nextDisabledRanges.length > 0 ? { disabledSeqRanges: nextDisabledRanges } : {}),
    })

    // Autonomous fork detection from session event log (Option ②: locks child branch only)
    recordForkLineageAndLockIfDiverged(cleanSid, session, events)

    // Ensure freshly forked child sessions persist their own local `session-mode` record
    // and broadcast the updated snapshot even when `hydrateSessionFromLog` already set
    // `effectiveMode` to `'readonly'`/`'incognito'` before `lockSessionReadonlyOnFork` ran.
    if (seededFork && effectiveMode) {
      const inheritedCut = Number(session.inheritedEventCount ?? 0)
      const persistedReason =
        effectiveReason ?? (effectiveMode === 'incognito' ? 'user' : 'fork_readonly')
      const localHasMatchingMode = events.some(ev => {
        if (Number(ev.seq ?? 0) < inheritedCut) return false
        const rec = pluginRecordOf(ev) as
          | { type?: string; data?: { readonly mode?: unknown; readonly reason?: unknown } }
          | undefined
        return (
          rec?.type === 'plugin:apsis-memory/session-mode' &&
          rec.data?.mode === effectiveMode &&
          rec.data?.reason === persistedReason
        )
      })
      const logKey = `${effectiveMode}:${persistedReason}`
      if (!localHasMatchingMode && persistedSessionModeLogKeys.get(cleanSid) !== logKey) {
        persistedSessionModeLogKeys.set(cleanSid, logKey)
        tryAppendPluginRecord(session, 'plugin:apsis-memory/session-mode', {
          mode: effectiveMode,
          reason: persistedReason,
        })
      }
    }

    if (
      globalRevision === revBefore &&
      (sessionModes.get(cleanSid) !== prevMode ||
        sessionModeReasons.get(cleanSid) !== prevReason ||
        sessionAgentBindings.get(cleanSid) !== prevAgent ||
        seededForkSessionIds.has(cleanSid) !== prevForkFlag)
    ) {
      emitChange()
    }
  }

  const hasSessionStarted = (sessionOrId: Session | string): boolean => {
    const rawSid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    const sid = normalizeLineageSessionKey(rawSid)
    if (sessionStartedCache.has(sid) || sessionStartedCache.has(rawSid)) return true
    // Always consult persisted lineage `rootUserMessageId` across ALL normalized/prefixed keys so
    // closed/cold started sessions remain permanently locked (`UX4-P1-03` & `UX4-P1-02`).
    const ledgerSessions = loadSessionLineageLedger(topology.sessionLineageFile).sessions
    const persistedEntry = lookupLedgerEntry(ledgerSessions, rawSid)
    if (persistedEntry?.rootUserMessageId) {
      markSessionStarted(sid)
      return true
    }
    const session = lookupLiveSession(sessionOrId)
    if (!session) return false
    hydrateSessionFromLog(session)
    if (sessionStartedCache.has(sid) || sessionStartedCache.has(rawSid)) return true

    const events = readSessionEventsSafe(session)
    if (events.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')) {
      markSessionStarted(sid)
      return true
    }

    // Fallback for lightweight unit-test stub sessions without full `Session` event logs
    const maybeDerive = session as unknown as { deriveMessages?: () => readonly unknown[] }
    if (events.length === 0 && typeof maybeDerive.deriveMessages === 'function') {
      try {
        const derived = maybeDerive.deriveMessages()
        if (Array.isArray(derived) && derived.length > 0) {
          markSessionStarted(sid)
          return true
        }
      } catch {
        // Ignore
      }
    }
    return false
  }

  /**
   * Appends a plugin record to a live session (deferring once via microtask if called inside
   * `session/created` or reentrant `session/event`). Invokes `onCommitted` ONLY when the append
   * actually succeeds on a live non-rolled-back session (`UX4-P1-03`).
   * Returns `true` iff committed synchronously.
   */
  const tryAppendPluginRecord = <K extends keyof import('@deepseek-ai/dsh-session').PluginRecordMap>(
    session: Session | undefined,
    type: K,
    data: import('@deepseek-ai/dsh-session').PluginRecordMap[K],
    onCommitted?: () => void,
  ): boolean => {
    if (!session) return false
    try {
      appendPluginRecord(session, type, data)
      onCommitted?.()
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      // DSH `Session` forbids synchronous reentrant append inside `session/event` (`entry.appending`)
      // or `session/created` (`announcement !== 'complete'`); deferring to the immediate next microtask
      // commits cleanly right after publication settles and before `agent.whenIdle()` / persistence flush!
      if (msg.includes('cannot reenter') || msg.includes('before session/created completes')) {
        const targetId = String(session.id)
        queueMicrotask(() => {
          if (disposed) return
          // If `session/created` rolled back because another listener threw, `lookupLiveSession`
          // no longer resolves this instance — skip append so `pending*SyncToLog` survives for retry!
          if (lookupLiveSession(targetId) !== session) return
          try {
            appendPluginRecord(session, type, data)
            onCommitted?.()
          } catch {
            // Lightweight test doubles or concurrently detached sessions skip gracefully
          }
        })
      }
      return false
    }
  }

  const resolveAgentOwnershipForSession = (
    sessionOrId: Session | string,
  ): { readonly agentId: string; readonly conflict: boolean } => {
    const visited = new Set<string>()
    let curTarget: Session | string | undefined = sessionOrId
    const ledger = loadSessionLineageLedger(topology.sessionLineageFile)

    while (curTarget !== undefined && visited.size < 16) {
      const live: Session | undefined = lookupLiveSession(curTarget)
      if (live) hydrateSessionFromLog(live)
      const rawSid: string = typeof curTarget === 'string' ? curTarget : String(curTarget.id)
      const sid: string = rawSid.replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      const entry: PersistedSessionLineageEntry | undefined =
        ledger.sessions[sid] ?? ledger.sessions[rawSid]
      const hopEvents = live ? readSessionEventsSafe(live) : []
      const hopLogMeta =
        hopEvents.length > 0
          ? extractSessionLogGovernanceMeta(hopEvents, Number(live?.inheritedEventCount ?? 0))
          : undefined

      const hopStarted =
        sessionStartedCache.has(sid) ||
        sessionStartedCache.has(rawSid) ||
        Boolean(entry?.rootUserMessageId) ||
        Boolean(hopLogMeta?.sawTurnStart) ||
        hopEvents.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')
      const pendingColdAgent =
        !hopStarted && entry?.pendingAgentSyncToLog === true ? entry.agentId : undefined

      // Real log memory binding ALWAYS beats derived hot cache (except an unstarted pending cold rebind),
      // so appending a conflicting `memory/agent-binding` later is NEVER shadowed by hot cache (`UX4-P1-02`).
      const memoryBound =
        pendingColdAgent ??
        hopLogMeta?.agentId ??
        sessionAgentBindings.get(sid) ??
        sessionAgentBindings.get(rawSid) ??
        entry?.agentId
      const profileBound = hopLogMeta?.profileAgentId

      if (memoryBound && profileBound && memoryBound !== profileBound) {
        return { agentId: '', conflict: true }
      }

      if (memoryBound) {
        setHotSessionMapEntry(sessionAgentBindings, sid, memoryBound)
        return { agentId: memoryBound, conflict: false }
      }
      if (profileBound) {
        // Do NOT store a profile-only fallback into `sessionAgentBindings`, so it never masquerades
        // as a memory-layer binding if a conflicting memory binding arrives later (`UX4-P1-02`).
        return { agentId: profileBound, conflict: false }
      }

      // Inherit `agentId` upward along `parentSession` chain so subagents & child forks read the parent Agent's partition (`CR-P0-1`)!
      const nextParent: string | undefined =
        (live?.header?.parentSession ? String(live.header.parentSession) : undefined) ??
        entry?.parentSessionId
      curTarget = nextParent
    }

    return { agentId: getDefaultAgentId(), conflict: false }
  }

  const resolveAgentIdForSession = (sessionOrId: Session | string): string => {
    const ownership = resolveAgentOwnershipForSession(sessionOrId)
    return ownership.agentId || getDefaultAgentId()
  }

  const createOwnershipPermissionError = (message: string): Error =>
    Object.assign(new Error(message), {
      statusCode: 403,
      code: 'APSIS_MEMORY_PERMISSION_DENIED',
    })

  type ColdSessionReadResult = {
    readonly observed:
      | {
          readonly matchedId: string
          readonly header: Session['header'] | undefined
          readonly events: readonly SessionEvent[]
          readonly surfaceNodes?: readonly number[]
          readonly surfaceFoldFailed?: boolean
          readonly inheritedEventCount: number
        }
      | undefined
    readonly confirmedNotFound: boolean
    readonly queryAvailable: boolean
  }

  /**
   * Unified cold-session reader across normalized & `s_`-prefixed persistence IDs (`UX4-P1-02`/`03`).
   * Throws on real I/O or corrupt snapshot errors; returns `{ observed: undefined, confirmedNotFound: true }`
   * only when EVERY candidate ID explicitly returned `NOT_FOUND`.
   */
  const readColdSessionSnapshotAsync = async (
    rawId: string,
    opts?: { readonly includeSurface?: boolean },
  ): Promise<ColdSessionReadResult> => {
    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'): {
          observeSession?(
            id: SessionId,
          ): Promise<{
            header: Session['header']
            events: readonly SessionEvent[]
            [Symbol.dispose]?: () => void
          }>
        } | undefined
      }
    ).get('sessionQuery')

    // `sessionQuery.inspectSession()` was removed upstream (0.2.2-rc.5); `observeSession` is the only cold reader.
    const hasObserve = typeof sessionQuerySvc?.observeSession === 'function'
    if (!hasObserve) {
      return { observed: undefined, confirmedNotFound: false, queryAvailable: false }
    }

    const candidateIds = buildSessionIdCandidates(rawId)
    if (candidateIds.length === 0) {
      return { observed: undefined, confirmedNotFound: true, queryAvailable: true }
    }

    let notFoundCount = 0
    let readFailure: unknown

    for (const candidateId of candidateIds) {
      try {
        const obs = await sessionQuerySvc!.observeSession!(candidateId as SessionId)
        try {
          const obsEvents = [...obs.events]
          const obsInherited =
            typeof (obs as { readonly inheritedEventCount?: unknown }).inheritedEventCount ===
            'number'
              ? Number((obs as { readonly inheritedEventCount?: unknown }).inheritedEventCount)
              : resolveLocalForkStartSeq(obsEvents, 0)
          let obsSurfaceNodes: readonly number[] | undefined
          let obsSurfaceFoldFailed = false
          if (opts?.includeSurface && obsEvents.length > 0) {
            const hasSurfaceMarkers = obsEvents.some(
              ev => ev && typeof ev === 'object' && 'surfaceOp' in ev && ev.surfaceOp !== undefined,
            )
            if (hasSurfaceMarkers) {
              try {
                const sessionsSvc = (
                  ctx as unknown as {
                    get(k: 'sessions'): {
                      readonly messageProjections?: readonly SessionMessageProjection[]
                    } | undefined
                  }
                ).get('sessions')
                const projections = sessionsSvc?.messageProjections
                obsSurfaceNodes = foldSurface(obsEvents, projections).nodes.map(n => Number(n))
              } catch {
                obsSurfaceFoldFailed = true
              }
            }
          }
          return {
            observed: {
              matchedId: candidateId,
              header: obs.header,
              events: obsEvents,
              ...(opts?.includeSurface
                ? { surfaceNodes: obsSurfaceNodes, surfaceFoldFailed: obsSurfaceFoldFailed }
                : {}),
              inheritedEventCount: obsInherited,
            },
            confirmedNotFound: false,
            queryAvailable: true,
          }
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code)
            : undefined
        if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
          notFoundCount += 1
          continue
        }
        readFailure = err
        break
      }
    }

    if (readFailure !== undefined) {
      throw readFailure instanceof Error
        ? readFailure
        : new Error('[apsis-memory] Failed to read cold session state.')
    }
    return {
      observed: undefined,
      confirmedNotFound: notFoundCount === candidateIds.length,
      queryAvailable: true,
    }
  }

  type ResolvedSessionContext = {
    readonly rawSid: string
    readonly cleanSid: string
    readonly liveSession: Session | undefined
    readonly agentId: string
    readonly conflict: boolean
    readonly authoritative: boolean
    readonly mode: SessionMemoryMode
    readonly modeReason?: SessionMemoryModeReason
    readonly isGroup: boolean
    readonly groupMembers?: readonly string[]
    readonly isSubagent: boolean
    readonly isSeededFork: boolean
    readonly isBtwSession: boolean
    readonly hasStarted: boolean
    readonly coldObserved: boolean
    readonly coldNotFound: boolean
    readonly queryAvailable: boolean
    readonly hasColdStore: boolean
    readonly governanceCorrupt: boolean
    readonly ledgerNeedsRebuild: boolean
    readonly unmanagedHistoricalShieldEndSeq?: number
    readonly mutationGen: number
  }

  const hasHostColdStore = (): boolean => {
    const rawCtx = ctx as unknown as {
      get(k: 'sessionQuery' | 'sessionPersistence'): unknown
    }
    return Boolean(rawCtx.get('sessionQuery') || rawCtx.get('sessionPersistence'))
  }

  const extractGroupMembersFromEvents = (
    events: readonly SessionEvent[],
  ): readonly string[] | undefined => {
    let members: string[] | undefined
    for (const ev of events) {
      const rec = pluginRecordOf(ev) as
        | {
            type?: string
            data?: { readonly memberAgentIds?: unknown; readonly members?: unknown }
          }
        | undefined
      // Real `@apsis-ai/group-chat` protocol uses `memberAgentIds` on both initial `session` envelope
      // and subsequent `roster-updated` events (`R7-P1-01`); keep `members` fallback for legacy fixtures.
      if (
        rec?.type === 'plugin:apsis-group-chat/session' ||
        rec?.type === 'plugin:apsis-group-chat/roster-updated'
      ) {
        const rawList = Array.isArray(rec.data?.memberAgentIds)
          ? rec.data.memberAgentIds
          : Array.isArray(rec.data?.members)
            ? rec.data.members
            : undefined
        if (rawList) {
          members = rawList
            .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
            .map(m => m.trim())
        }
      }
    }
    return members
  }

  /**
   * Unified live + cold session ownership & governance resolver (`UX4-P1-02`/`03`, `R6-P1-01`).
   * Guarantees every returned cold snapshot belongs to ONE stable `mutationGen` (retrying on concurrent
   * mutations and failing closed if retries exhaust) and captures `queryAvailable`, group envelope
   * incognito/members, and unmanaged pre-memory historical turn shields.
   */
  const resolveSessionContextAsync = async (
    sessionOrId: Session | string,
  ): Promise<ResolvedSessionContext> => {
    const rawSid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)).trim()
    const cleanSid = normalizeLineageSessionKey(rawSid)
    const govRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
    const ledgerRead = readSessionLineageLedgerReadOnly(topology.sessionLineageFile)
    const governanceCorrupt = govRead.corrupt || ledgerRead.status === 'corrupt'
    const ledgerNeedsRebuild = Boolean(govRead.meta.lineageQuarantinedNeedsRebuild)
    const coldStorePresent = hasHostColdStore()

    const live = lookupLiveSession(sessionOrId)
    if (live) {
      hydrateSessionFromLog(live)
      const ownership = resolveAgentOwnershipForSession(live)
      const events = readSessionEventsSafe(live)
      const logMeta = extractSessionLogGovernanceMeta(events, Number(live.inheritedEventCount ?? 0))
      const entry = lookupLedgerEntry(ledgerRead.ledger.sessions, rawSid)
      const authoritative =
        ownership.conflict ||
        Boolean(
          logMeta.agentId ||
            logMeta.profileAgentId ||
            sessionAgentBindings.get(cleanSid) ||
            entry?.agentId,
        )
      const mode = getSessionMode(live)
      const modeReason = getSessionModeReason(live)
      const isSeededFork = isSeededForkSession(live, events) || Boolean(entry?.isSeededFork)
      const groupMembers = extractGroupMembersFromEvents(events)
      const completedTurnSeq = computeLastCompletedTurnSeq(events, 0)
      const unmanagedHistoricalShieldEndSeq =
        entry === undefined && !logMeta.sawMemoryPluginRecord && !isSeededFork && completedTurnSeq > 0
          ? completedTurnSeq
          : undefined
      return {
        rawSid,
        cleanSid,
        liveSession: live,
        agentId: ownership.agentId,
        conflict: ownership.conflict,
        authoritative,
        mode,
        ...(modeReason ? { modeReason } : {}),
        isGroup: isSharedGroupSession(live),
        ...(groupMembers ? { groupMembers } : {}),
        isSubagent: isSubagentSession(live),
        isSeededFork,
        isBtwSession: Boolean(logMeta.isBtwSession || entry?.isBtwSession),
        hasStarted: hasSessionStarted(live),
        coldObserved: false,
        coldNotFound: false,
        queryAvailable: true,
        hasColdStore: coldStorePresent,
        governanceCorrupt,
        ledgerNeedsRebuild,
        ...(unmanagedHistoricalShieldEndSeq !== undefined ? { unmanagedHistoricalShieldEndSeq } : {}),
        mutationGen: sessionMutationGen.get(cleanSid) ?? 0,
      }
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const genBefore = sessionMutationGen.get(cleanSid) ?? 0
      const coldRes = await readColdSessionSnapshotAsync(rawSid)
      const liveAfter = lookupLiveSession(sessionOrId)
      if (liveAfter) {
        return resolveSessionContextAsync(liveAfter)
      }

      const govReadAfter = readGovernanceMetaReadOnly(topology.memoryRootDir)
      const ledgerReadAfter = readSessionLineageLedgerReadOnly(topology.sessionLineageFile)
      const ledgerSessions = ledgerReadAfter.ledger.sessions
      const entry = lookupLedgerEntry(ledgerSessions, rawSid)
      const coldObs = coldRes.observed
      const coldEvents = coldObs?.events ?? []
      const coldHeader = coldObs?.header
      const coldLogMeta =
        coldEvents.length > 0
          ? extractSessionLogGovernanceMeta(coldEvents, coldObs?.inheritedEventCount ?? 0)
          : undefined

      const isSubagent = coldHeader?.origin === 'subagent' || entry?.origin === 'subagent'
      const isGroup =
        Boolean(coldLogMeta?.isGroupSession) ||
        isGroupHeaderOrEvents(coldHeader as { origin?: string } | undefined, coldEvents) ||
        Boolean(entry?.isGroupSession) ||
        groupSessionIds.has(cleanSid) ||
        groupSessionIds.has(rawSid)
      const groupMembers = isGroup ? extractGroupMembersFromEvents(coldEvents) : undefined
      const isSeededFork =
        Boolean(
          coldHeader?.isSeeded ||
            coldHeader?.parentSession ||
            (coldObs?.inheritedEventCount ?? 0) > 0 ||
            coldEvents.some(ev => {
              const rec = pluginRecordOf(ev) as { type?: string } | undefined
              return rec?.type === 'plugin:apsis-memory/fork-marker'
            }) ||
            entry?.isSeededFork,
        )
      const isBtwSession = Boolean(coldLogMeta?.isBtwSession || entry?.isBtwSession)
      const hasStarted =
        sessionStartedCache.has(cleanSid) ||
        sessionStartedCache.has(rawSid) ||
        Boolean(entry?.rootUserMessageId) ||
        Boolean(coldLogMeta?.sawTurnStart) ||
        coldEvents.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')

      // Walk ownership chain (hop 0 from observed cold log, parent hops from live/cold/lineage)
      let resolvedAgent = ''
      let conflict = false
      let authoritative = false
      const visited = new Set<string>()
      let curRaw: string | undefined = rawSid
      let hop = 0
      while (curRaw && visited.size < 16) {
        const curClean = normalizeLineageSessionKey(curRaw)
        if (!curClean || visited.has(curClean)) break
        visited.add(curClean)
        const hopEntry = lookupLedgerEntry(ledgerSessions, curRaw)
        let hopEvents: readonly SessionEvent[] = []
        let hopHeader: Session['header'] | undefined
        let hopLogMeta: ExtractedSessionLogGovernanceMeta | undefined
        if (hop === 0) {
          hopEvents = coldEvents
          hopHeader = coldHeader
          hopLogMeta = coldLogMeta
        } else {
          const hopLive = lookupLiveSession(curRaw)
          if (hopLive) {
            hopEvents = readSessionEventsSafe(hopLive)
            hopHeader = hopLive.header
            if (hopEvents.length > 0) {
              hopLogMeta = extractSessionLogGovernanceMeta(
                hopEvents,
                Number(hopLive.inheritedEventCount ?? 0),
              )
            }
          } else {
            try {
              const parentCold = await readColdSessionSnapshotAsync(curRaw)
              if (parentCold.observed) {
                hopEvents = parentCold.observed.events
                hopHeader = parentCold.observed.header
                if (hopEvents.length > 0) {
                  hopLogMeta = extractSessionLogGovernanceMeta(
                    hopEvents,
                    parentCold.observed.inheritedEventCount,
                  )
                }
              }
            } catch {
              // Parent cold read failure leaves parent unresolved without masking hop 0
            }
          }
        }
        const hopStarted =
          sessionStartedCache.has(curClean) ||
          sessionStartedCache.has(curRaw) ||
          Boolean(hopEntry?.rootUserMessageId) ||
          Boolean(hopLogMeta?.sawTurnStart) ||
          hopEvents.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')
        const pendingColdAgent =
          !hopStarted && hopEntry?.pendingAgentSyncToLog === true ? hopEntry.agentId : undefined
        const staleRejectedHopAgent = hopStarted && hopEntry?.pendingAgentSyncToLog === true
        const memoryBound =
          pendingColdAgent ??
          hopLogMeta?.agentId ??
          (staleRejectedHopAgent
            ? undefined
            : (sessionAgentBindings.get(curClean) ??
              sessionAgentBindings.get(curRaw) ??
              hopEntry?.agentId))
        const profileBound = hopLogMeta?.profileAgentId
        if (memoryBound && profileBound && memoryBound !== profileBound) {
          conflict = true
          resolvedAgent = ''
          authoritative = true
          break
        }
        if (memoryBound) {
          resolvedAgent = memoryBound
          authoritative = true
          break
        }
        if (profileBound) {
          resolvedAgent = profileBound
          authoritative = true
          break
        }
        curRaw =
          (hopHeader?.parentSession ? String(hopHeader.parentSession) : undefined) ??
          hopEntry?.parentSessionId
        hop += 1
      }
      if (!conflict && !resolvedAgent) {
        resolvedAgent = getDefaultAgentId()
      }

      const pendingDel =
        ledgerReadAfter.pendingDeleteSet.has(cleanSid) || ledgerReadAfter.pendingDeleteSet.has(rawSid)
      const hasPendingColdMode =
        !hasStarted && entry?.pendingModeSyncToLog === true && Boolean(entry?.mode)
      const staleRejectedColdMode = hasStarted && entry?.pendingModeSyncToLog === true
      const liveExplicitMode = sessionModes.get(cleanSid) ?? sessionModes.get(rawSid)
      const liveExplicitReason = sessionModeReasons.get(cleanSid) ?? sessionModeReasons.get(rawSid)
      const envIncognito = coldEvents.some(ev => {
        const rec = pluginRecordOf(ev) as
          | { type?: string; data?: { readonly memoryMode?: unknown } }
          | undefined
        return rec?.type === 'plugin:apsis-group-chat/session' && rec.data?.memoryMode === 'incognito'
      })
      const explicitIncognito = hasPendingColdMode
        ? (liveExplicitMode ?? entry?.mode) === 'incognito'
        : staleRejectedColdMode
          ? coldLogMeta?.mode === 'incognito'
          : liveExplicitMode === 'incognito' ||
            entry?.mode === 'incognito' ||
            coldLogMeta?.mode === 'incognito'
      let mode: SessionMemoryMode
      let modeReason: SessionMemoryModeReason | undefined
      if (isGroup) {
        const groupIncognito = explicitIncognito || envIncognito
        mode = groupIncognito ? 'incognito' : 'readonly'
        modeReason = groupIncognito
          ? (liveExplicitReason ?? entry?.modeReason ?? coldLogMeta?.modeReason ?? 'user')
          : 'group'
      } else if (isSubagent || isSeededFork || isBtwSession) {
        mode = explicitIncognito ? 'incognito' : 'readonly'
        modeReason = explicitIncognito
          ? (liveExplicitReason ?? entry?.modeReason ?? coldLogMeta?.modeReason ?? 'user')
          : isSubagent
            ? undefined
            : (liveExplicitReason ?? entry?.modeReason ?? coldLogMeta?.modeReason ?? 'fork_readonly')
      } else if (explicitIncognito) {
        mode = 'incognito'
        modeReason = liveExplicitReason ?? entry?.modeReason ?? coldLogMeta?.modeReason ?? 'user'
      } else if (hasPendingColdMode && (liveExplicitMode ?? entry?.mode)) {
        const target = liveExplicitMode ?? entry!.mode!
        mode = pendingDel && target === 'write' ? 'readonly' : target
        modeReason = liveExplicitReason ?? entry?.modeReason ?? 'user'
      } else {
        const rawMode =
          coldLogMeta?.mode ??
          (staleRejectedColdMode ? undefined : (liveExplicitMode ?? entry?.mode)) ??
          getDefaultSessionMemoryMode()
        mode = pendingDel && rawMode === 'write' ? 'readonly' : rawMode
        modeReason =
          coldLogMeta?.modeReason ??
          (staleRejectedColdMode ? undefined : (liveExplicitReason ?? entry?.modeReason))
      }

      const liveAfterWalk = lookupLiveSession(sessionOrId)
      if (liveAfterWalk) {
        return resolveSessionContextAsync(liveAfterWalk)
      }
      const genAfter = sessionMutationGen.get(cleanSid) ?? 0
      if (genAfter !== genBefore) {
        continue
      }

      const completedTurnSeq = computeLastCompletedTurnSeq(coldEvents, 0)
      const unmanagedHistoricalShieldEndSeq =
        entry === undefined &&
        !coldLogMeta?.sawMemoryPluginRecord &&
        !isSeededFork &&
        completedTurnSeq > 0
          ? completedTurnSeq
          : undefined

      return {
        rawSid,
        cleanSid,
        liveSession: undefined,
        agentId: resolvedAgent,
        conflict,
        authoritative,
        mode,
        ...(modeReason ? { modeReason } : {}),
        isGroup,
        ...(groupMembers ? { groupMembers } : {}),
        isSubagent,
        isSeededFork,
        isBtwSession,
        hasStarted,
        coldObserved: Boolean(coldObs),
        coldNotFound: coldRes.confirmedNotFound,
        queryAvailable: coldRes.queryAvailable,
        hasColdStore: coldStorePresent,
        governanceCorrupt: govReadAfter.corrupt || ledgerReadAfter.status === 'corrupt',
        ledgerNeedsRebuild: Boolean(govReadAfter.meta.lineageQuarantinedNeedsRebuild),
        ...(unmanagedHistoricalShieldEndSeq !== undefined ? { unmanagedHistoricalShieldEndSeq } : {}),
        mutationGen: genBefore,
      }
    }

    throw conflictError(
      `[apsis-memory] Session "${rawSid}" changed concurrently during cold state resolution; please retry.`,
    )
  }

  const applyBindSessionToAgentInternal = (
    sessionOrId: Session | string,
    rawAgentId: string,
    verifiedColdUnstarted: boolean,
  ): void => {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const rawSid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    const session = lookupLiveSession(sessionOrId)
    const sid = normalizeLineageSessionKey(rawSid)
    if (!session) {
      const govRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
      const ledgerRead = readSessionLineageLedgerReadOnly(topology.sessionLineageFile)
      if (govRead.corrupt || ledgerRead.status === 'corrupt') {
        throw conflictError(
          'Memory governance or session lineage metadata is malformed; refusing cold session agent rebinding.',
        )
      }
      if (!verifiedColdUnstarted && hasHostColdStore()) {
        // Sync API cannot inspect cold persistence logs to prove `!hasStarted` (`R6-P1-06`).
        // Callers modifying closed/cold sessions on a persisted host MUST go through the verified async path.
        throw new SessionModeLockedError(sid)
      }
    }
    if (isSharedGroupSession(session ?? rawSid)) {
      throw badRequestError('Group chat sessions cannot be bound to a single agent.')
    }
    if (hasSessionStarted(session ?? rawSid)) {
      throw new SessionModeLockedError(sid)
    }
    setHotSessionMapEntry(sessionAgentBindings, sid, agentId)
    frozenPromptCache.delete(sid)
    frozenPromptCache.delete(`s_${sid}`)
    bumpSessionMutationGen(sid)
    if (session) {
      upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
        agentId,
        pendingAgentSyncToLog: true,
      })
      tryAppendPluginRecord(session, 'plugin:apsis-memory/agent-binding', { agentId }, () => {
        upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
          agentId,
          pendingAgentSyncToLog: false,
        })
      })
    } else {
      // Cold rebinding cannot append to closed JSONL yet: mark `pendingAgentSyncToLog: true`
      // so resume/hydrate and Turn 1 honor the new owner over stale closed log bindings (`UX4-P1-02`).
      upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
        agentId,
        pendingAgentSyncToLog: true,
      })
    }
    topology.ensureAgentScaffold(agentId)
    emitChange()
  }

  const bindSessionToAgent = (sessionOrId: Session | string, rawAgentId: string): void => {
    applyBindSessionToAgentInternal(sessionOrId, rawAgentId, false)
  }

  const getSessionMode = (sessionOrId: Session | string): SessionMemoryMode => {
    const session = lookupLiveSession(sessionOrId)
    if (session) hydrateSessionFromLog(session)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)).replace(/^s_/, '')
    const pendingDel = hasPendingDeleteFlag(sid)

    // Shared group sessions are always `readonly` (`modeReason: 'group'`) in v1 unless explicitly `'incognito'` (`P3-P0-01`).
    if (isSharedGroupSession(session ?? sid)) {
      const existingMode =
        sessionModes.get(sid) ?? loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]?.mode
      if (existingMode === 'incognito') {
        setHotSessionMapEntry(sessionModes, sid, 'incognito')
        return 'incognito'
      }
      setHotSessionMapEntry(sessionModes, sid, 'readonly')
      setHotSessionMapEntry(sessionModeReasons, sid, 'group')
      return 'readonly'
    }

    const cached = sessionModes.get(sid)
    if (cached) {
      setHotSessionMapEntry(sessionModes, sid, cached)
      if (pendingDel && cached === 'write') return 'readonly'
      return cached
    }

    const ledger = loadSessionLineageLedger(topology.sessionLineageFile)
    const entry = ledger.sessions[sid]
    if (entry?.mode) {
      setHotSessionMapEntry(sessionModes, sid, entry.mode)
      if (entry.modeReason) {
        setHotSessionMapEntry(sessionModeReasons, sid, entry.modeReason)
      }
      if (pendingDel && entry.mode === 'write') return 'readonly'
      return entry.mode
    }

    // Subagent sessions inherit `incognito` from an incognito ancestor; otherwise they run `'readonly'` (`CR-P0-1`)
    if (isSubagentSession(session) || entry?.origin === 'subagent') {
      const parentSid =
        (session?.header?.parentSession ? String(session.header.parentSession) : undefined) ??
        entry?.parentSessionId
      if (parentSid) {
        const parentMode = getSessionMode(parentSid)
        if (parentMode === 'incognito') return 'incognito'
      }
      return 'readonly'
    }

    // Sessions awaiting interrupted delete retry are forced `'readonly'` (`R2-P2-04`)!
    if (pendingDel) return 'readonly'
    return getDefaultSessionMemoryMode()
  }

  const getSessionModeReason = (
    sessionOrId: Session | string,
  ): SessionMemoryModeReason | undefined => {
    const session = lookupLiveSession(sessionOrId)
    if (session) hydrateSessionFromLog(session)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)).replace(/^s_/, '')
    if (isSharedGroupSession(session ?? sid)) {
      const currentMode = getSessionMode(session ?? sid)
      if (currentMode !== 'incognito') {
        setHotSessionMapEntry(sessionModeReasons, sid, 'group')
        return 'group'
      }
    }
    const cached = sessionModeReasons.get(sid)
    if (cached) {
      setHotSessionMapEntry(sessionModeReasons, sid, cached)
      return cached
    }
    const persisted = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]?.modeReason
    if (persisted) {
      setHotSessionMapEntry(sessionModeReasons, sid, persisted)
    }
    return persisted
  }

  const resolveInheritedHandoffMemoryMode = (
    sessionOrId: Session | string,
  ): SessionMemoryMode => {
    const currentMode = getSessionMode(sessionOrId)
    if (currentMode === 'incognito') return 'incognito'
    if (currentMode === 'readonly') return 'readonly'
    if (!isMemoryEnabled()) return 'readonly'

    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)).replace(
      /^s_/,
      '',
    )
    if (hasOpenDisabledTurn(sid)) return 'readonly'

    const ledgerEntry = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]
    if (ledgerEntry?.disabledSeqRanges && ledgerEntry.disabledSeqRanges.length > 0) {
      return 'readonly'
    }

    const session = lookupLiveSession(sessionOrId)
    if (session) {
      const events = readSessionEventsSafe(session)
      const logMeta = extractSessionLogGovernanceMeta(events)
      if (logMeta.disabledSeqRanges.length > 0) return 'readonly'
      const govMeta = loadGovernanceMeta(topology.memoryRootDir)
      const timeRanges = computeTimeWindowDisabledSeqRanges(events, govMeta.disabledTimeIntervals)
      if (timeRanges.length > 0) return 'readonly'
    }

    return 'write'
  }

  const applySessionModeInternal = (
    sessionOrId: Session | string,
    mode: SessionMemoryMode,
    verifiedColdUnstarted: boolean,
  ): void => {
    const rawSid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    const session = lookupLiveSession(sessionOrId)
    const sid = normalizeLineageSessionKey(rawSid)
    const isGroup = isSharedGroupSession(session ?? rawSid)
    if (!session) {
      const govRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
      const ledgerRead = readSessionLineageLedgerReadOnly(topology.sessionLineageFile)
      if (govRead.corrupt || ledgerRead.status === 'corrupt') {
        throw conflictError(
          'Memory governance or session lineage metadata is malformed; refusing cold session mode change.',
        )
      }
      if (!verifiedColdUnstarted && hasHostColdStore()) {
        // Sync API cannot inspect cold persistence logs to prove `!hasStarted` (`R6-P1-06`).
        // Callers modifying closed/cold sessions on a persisted host MUST go through the verified async path.
        throw new SessionModeLockedError(sid)
      }
    }
    if (isGroup && mode === 'write') {
      throw new SessionMemoryPermissionError(sid, 'readonly', 'write')
    }
    const existingLedger = lookupLedgerEntry(
      loadSessionLineageLedger(topology.sessionLineageFile).sessions,
      rawSid,
    )
    const liveLogMeta = session
      ? extractSessionLogGovernanceMeta(
          readSessionEventsSafe(session),
          Number(session.inheritedEventCount ?? 0),
        )
      : undefined
    if (
      sessionModeReasons.get(sid) === 'fork_readonly' ||
      existingLedger?.modeReason === 'fork_readonly' ||
      existingLedger?.isBtwSession === true ||
      liveLogMeta?.isBtwSession === true ||
      liveLogMeta?.modeReason === 'fork_readonly'
    ) {
      throw new SessionModeLockedError(sid)
    }
    if (hasSessionStarted(session ?? rawSid)) {
      throw new SessionModeLockedError(sid)
    }
    const effectiveReason: SessionMemoryModeReason = isGroup && mode === 'readonly' ? 'group' : 'user'
    setHotSessionMapEntry(sessionModes, sid, mode)
    setHotSessionMapEntry(sessionModeReasons, sid, effectiveReason)
    frozenPromptCache.delete(sid)
    frozenPromptCache.delete(`s_${sid}`)
    bumpSessionMutationGen(sid)
    if (session) {
      upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
        mode,
        modeReason: effectiveReason,
        pendingModeSyncToLog: true,
        ...(isGroup ? { isGroupSession: true } : {}),
      })
      persistedSessionModeLogKeys.delete(sid)
      tryAppendPluginRecord(
        session,
        'plugin:apsis-memory/session-mode',
        { mode, reason: effectiveReason },
        () => {
          persistedSessionModeLogKeys.set(sid, `${mode}:${effectiveReason}`)
          upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
            mode,
            modeReason: effectiveReason,
            pendingModeSyncToLog: false,
            ...(isGroup ? { isGroupSession: true } : {}),
          })
        },
      )
    } else {
      // Cold session toggle cannot append to closed JSONL yet: mark `pendingModeSyncToLog: true`
      // so resume/hydrate and Turn 1 persistence honor this mode over any stale log mode (`UX4-P1-03`).
      upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
        mode,
        modeReason: effectiveReason,
        pendingModeSyncToLog: true,
        ...(isGroup ? { isGroupSession: true } : {}),
      })
      persistedSessionModeLogKeys.delete(sid)
    }
    emitChange()
  }

  const setSessionMode = (sessionOrId: Session | string, mode: SessionMemoryMode): void => {
    applySessionModeInternal(sessionOrId, mode, false)
  }

  const ensureSoloSessionModePersisted = (
    session: Session,
  ): { readonly mode: SessionMemoryMode; readonly reason?: SessionMemoryModeReason } | undefined => {
    if (isSubagentSession(session) || isSharedGroupSession(session)) {
      return undefined
    }
    hydrateSessionFromLog(session)
    const rawSid = String(session.id)
    const sid = rawSid.replace(/^s_/, '')
    const ledgerSessions = loadSessionLineageLedger(topology.sessionLineageFile).sessions
    const ledgerEntry = ledgerSessions[sid] ?? ledgerSessions[rawSid]
    const events = readSessionEventsSafe(session)
    const logMeta = extractSessionLogGovernanceMeta(
      events,
      Number(session.inheritedEventCount ?? 0),
    )
    const liveMapMode = sessionModes.get(sid) ?? sessionModes.get(rawSid)
    const liveMapReason = sessionModeReasons.get(sid) ?? sessionModeReasons.get(rawSid)
    // Note: `hydrateSessionFromLog(session)` above has already discarded any stale `pending*SyncToLog`
    // if the session was previously started before resume. Any `pending*SyncToLog === true` remaining
    // here belongs to a genuinely unstarted resume whose deferred microtask append has not settled yet.
    const hasPendingColdMode =
      ledgerEntry?.pendingModeSyncToLog === true && Boolean(ledgerEntry?.mode)
    const explicitIncognito = hasPendingColdMode
      ? (liveMapMode ?? ledgerEntry?.mode) === 'incognito'
      : liveMapMode === 'incognito' ||
        ledgerEntry?.mode === 'incognito' ||
        logMeta.mode === 'incognito'
    const resolvedMode: SessionMemoryMode = explicitIncognito
      ? 'incognito'
      : hasPendingColdMode && (liveMapMode ?? ledgerEntry?.mode)
        ? (liveMapMode ?? ledgerEntry!.mode!)
        : (logMeta.mode ?? liveMapMode ?? ledgerEntry?.mode ?? getDefaultSessionMemoryMode())
    const resolvedReason: SessionMemoryModeReason | undefined = explicitIncognito
      ? (liveMapReason ?? ledgerEntry?.modeReason ?? logMeta.modeReason ?? 'user')
      : hasPendingColdMode
        ? (liveMapReason ?? ledgerEntry?.modeReason ?? 'user')
        : (logMeta.modeReason ??
          liveMapReason ??
          ledgerEntry?.modeReason ??
          (resolvedMode === 'write' ? undefined : 'user'))

    setHotSessionMapEntry(sessionModes, sid, resolvedMode)
    if (resolvedReason) {
      setHotSessionMapEntry(sessionModeReasons, sid, resolvedReason)
    }
    if (resolvedMode === 'incognito') {
      frozenPromptCache.delete(sid)
      frozenPromptCache.delete(rawSid)
    }

    const logKey = `${resolvedMode}:${resolvedReason ?? ''}`
    let modeCommittedNow = false
    if (
      logMeta.mode !== resolvedMode &&
      (persistedSessionModeLogKeys.get(sid) !== logKey || hasPendingColdMode || explicitIncognito)
    ) {
      modeCommittedNow = tryAppendPluginRecord(
        session,
        'plugin:apsis-memory/session-mode',
        {
          mode: resolvedMode,
          ...(resolvedReason ? { reason: resolvedReason } : {}),
        },
        () => {
          persistedSessionModeLogKeys.set(sid, logKey)
          upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
            mode: resolvedMode,
            ...(resolvedReason ? { modeReason: resolvedReason } : {}),
            pendingModeSyncToLog: false,
          })
        },
      )
    } else if (logMeta.mode === resolvedMode) {
      persistedSessionModeLogKeys.set(sid, logKey)
      modeCommittedNow = true
    }

    let agentCommittedNow = false
    if (ledgerEntry?.pendingAgentSyncToLog === true && ledgerEntry.agentId) {
      const targetAgent = ledgerEntry.agentId
      if (logMeta.agentId === targetAgent) {
        agentCommittedNow = true
      } else {
        agentCommittedNow = tryAppendPluginRecord(
          session,
          'plugin:apsis-memory/agent-binding',
          { agentId: targetAgent },
          () => {
            upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
              agentId: targetAgent,
              pendingAgentSyncToLog: false,
            })
          },
        )
      }
    }

    const shouldClearPending = ledgerEntry?.pendingModeSyncToLog === true && modeCommittedNow
    const shouldClearPendingAgent = ledgerEntry?.pendingAgentSyncToLog === true && agentCommittedNow
    if (
      ledgerEntry?.mode !== resolvedMode ||
      (resolvedReason !== undefined && ledgerEntry?.modeReason !== resolvedReason) ||
      shouldClearPending ||
      shouldClearPendingAgent
    ) {
      upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
        mode: resolvedMode,
        ...(resolvedReason ? { modeReason: resolvedReason } : {}),
        ...(shouldClearPending ? { pendingModeSyncToLog: false } : {}),
        ...(shouldClearPendingAgent ? { pendingAgentSyncToLog: false } : {}),
      })
    }

    return resolvedReason ? { mode: resolvedMode, reason: resolvedReason } : { mode: resolvedMode }
  }

  const MEMORY_SNAPSHOT_BLOCK_RE = /<apsis-memory-snapshot>[\s\S]*?<\/apsis-memory-snapshot>/u

  const extractSystemEventText = (ev: SessionEvent): string => {
    const blocks = (
      ev.data as
        | { readonly message?: { readonly content?: readonly ContentBlock[] } }
        | undefined
    )?.message?.content
    if (!Array.isArray(blocks) || blocks.length === 0) return ''
    return blocks
      .filter(
        (b): b is Extract<ContentBlock, { type: 'text' }> =>
          b.type === 'text' && typeof b.text === 'string',
      )
      .map(b => b.text)
      .join('\n')
  }

  /**
   * Resolve the effective committed memory snapshot across BOTH DSH 0.3.0 incremental section-delta
   * `system/message` events (`message.source.sections` + `source.reset`) AND legacy whole-prompt
   * `system/message` events (without `source.sections`).
   * - Walks effective surface order (when `surfaceNodes` is provided) or log order.
   * - For 0.3.0 structured messages, accumulates active sections (honoring `source.reset` and
   *   `state: 'retired'`, ignoring notice blocks), then extracts `<apsis-memory-snapshot>` strictly
   *   from the active `apsis:memory-core` section (never scanning unrelated sections after retirement).
   * - For legacy whole-prompt messages, selects the last non-empty `system/message` (falling back
   *   to the head system node if all were empty), never resurrecting an overridden snapshot.
   * Returns `undefined` only when no `system/message` exists on the surface yet, `''` when the
   * effective system prompt has no `<apsis-memory-snapshot>` block.
   */
  const extractLatestCommittedMemorySnapshotFromEvents = (
    events: readonly SessionEvent[],
    surfaceNodes?: readonly number[],
  ): string | undefined => {
    if (events.length === 0) return undefined
    const systemEvents: SessionEvent[] = []
    if (surfaceNodes !== undefined) {
      for (const seq of surfaceNodes) {
        const idx = Number(seq)
        const candidate =
          events[idx]?.seq === seq ? events[idx] : events.find(ev => ev.seq === seq)
        if (candidate?.type !== 'system/message') continue
        systemEvents.push(candidate)
      }
    } else {
      for (const ev of events) {
        if (ev?.type !== 'system/message') continue
        systemEvents.push(ev)
      }
    }
    if (systemEvents.length === 0) return undefined

    type SectionStateEntry = {
      readonly name?: unknown
      readonly state?: unknown
      readonly contentIndex?: unknown
    }
    const activeSections = new Map<string, string>()
    let mode: 'none' | 'structured' | 'legacy' = 'none'
    let legacyEffectiveText = ''

    for (const ev of systemEvents) {
      const msg = (
        ev.data as
          | {
              readonly message?: {
                readonly content?: readonly ContentBlock[]
                readonly source?: {
                  readonly reset?: unknown
                  readonly sections?: readonly SectionStateEntry[]
                }
              }
            }
          | undefined
      )?.message
      const source = msg?.source
      if (Array.isArray(source?.sections)) {
        if (source.reset === true) {
          activeSections.clear()
          legacyEffectiveText = ''
        }
        mode = 'structured'
        const blocks = Array.isArray(msg?.content) ? msg.content : []
        for (const sec of source.sections) {
          if (!sec || typeof sec.name !== 'string') continue
          if (sec.state === 'retired') {
            activeSections.delete(sec.name)
          } else if (typeof sec.contentIndex === 'number') {
            const blk = blocks[sec.contentIndex]
            const txt = blk && blk.type === 'text' && typeof blk.text === 'string' ? blk.text : ''
            activeSections.set(sec.name, txt)
          }
        }
      } else {
        const txt = extractSystemEventText(ev)
        if (mode === 'none') {
          mode = 'legacy'
          legacyEffectiveText = txt
        } else if (mode === 'legacy') {
          if (txt !== '') legacyEffectiveText = txt
        } else {
          // Structured sections superseded by a legacy whole-prompt message.
          if (txt !== '') {
            activeSections.clear()
            mode = 'legacy'
            legacyEffectiveText = txt
          }
        }
      }
    }

    if (mode === 'structured') {
      const ownSection = activeSections.get('apsis:memory-core')
      if (ownSection === undefined) return ''
      const match = MEMORY_SNAPSHOT_BLOCK_RE.exec(ownSection)
      return match ? match[0] : ''
    }

    const match = MEMORY_SNAPSHOT_BLOCK_RE.exec(legacyEffectiveText)
    return match ? match[0] : ''
  }

  /**
   * Extract the exact committed `<apsis-memory-snapshot>...</apsis-memory-snapshot>` block from
   * a session's effective `system/message` surface (supporting 0.3.0 incremental section deltas
   * as well as legacy whole-prompt system messages; returning `''` if a committed `system/message`
   * exists without any memory snapshot, or `undefined` if no `system/message` has been committed yet).
   * Guarantees byte-identical Prefix KV Cache preservation for seeded forks & `/btw` branches!
   */
  const extractCommittedMemorySnapshotFromSession = (session: Session): string | undefined => {
    const events = readSessionEventsSafe(session)
    if (events.length === 0) return undefined
    const surfaceNodes = session.surface?.nodes
    return extractLatestCommittedMemorySnapshotFromEvents(
      events,
      Array.isArray(surfaceNodes) && surfaceNodes.length > 0 ? surfaceNodes : undefined,
    )
  }

  const lockSessionReadonlyOnFork = (
    sessionOrId: Session | string,
    _legacyBoundarySeq?: number,
  ): void => {
    const session = lookupLiveSession(sessionOrId)
    if (isSubagentSession(session)) return
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)).replace(/^s_/, '')
    const ledgerEntry = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]
    const events = session ? readSessionEventsSafe(session) : []
    const isChildSeed =
      (session ? isSeededForkSession(session, events) : false) || Boolean(ledgerEntry?.isSeededFork)

    // Option ② (`R2-P2-02`): ONLY authentic seeded fork child branches may be locked `fork_readonly`;
    // non-seeded mainline sessions ignore stray/legacy fork-lock calls so they never flip-flop across restarts!
    if (!isChildSeed) return

    const current = getSessionMode(session ?? sid)
    if (current !== 'write') return

    const inheritedIncognito = isSeededForkFromIncognitoSource(session, events, ledgerEntry)
    const nextMode: 'readonly' | 'incognito' = inheritedIncognito ? 'incognito' : 'readonly'
    const nextReason: SessionMemoryModeReason = inheritedIncognito ? 'user' : 'fork_readonly'

    setHotSessionMapEntry(sessionModes, sid, nextMode)
    setHotSessionMapEntry(sessionModeReasons, sid, nextReason)

    upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
      mode: nextMode,
      modeReason: nextReason,
      isSeededFork: true,
    })
    persistedSessionModeLogKeys.set(sid, `${nextMode}:${nextReason}`)
    tryAppendPluginRecord(session, 'plugin:apsis-memory/session-mode', {
      mode: nextMode,
      reason: nextReason,
    })
    traceLogger.record({
      kind: 'governance',
      sessionId: sid,
      action: inheritedIncognito ? 'fork_incognito_locked' : 'fork_readonly_locked',
      outcome: nextMode,
    })
    emitChange()
  }

  const lockForkSessionMode: ApsisMemoryService['lockForkSessionMode'] = (
    sessionOrId,
    requestedMode,
    parentOrOptions,
  ) => {
    const session = lookupLiveSession(sessionOrId)
    if (isSubagentSession(session)) return
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!sid) return

    const opts =
      typeof parentOrOptions === 'string'
        ? { parentSessionId: parentOrOptions }
        : (parentOrOptions ?? {})

    const ledger = loadSessionLineageLedger(topology.sessionLineageFile)
    const ledgerEntry = ledger.sessions[sid]
    const events = session ? readSessionEventsSafe(session) : []
    const inheritedCut = Number(session?.inheritedEventCount ?? 0)
    const logMeta =
      events.length > 0 ? extractSessionLogGovernanceMeta(events, inheritedCut) : undefined

    const parentSidRaw =
      opts.parentSessionId ??
      (session?.header?.parentSession ? String(session.header.parentSession) : undefined) ??
      ledgerEntry?.parentSessionId
    const cleanParentSid = parentSidRaw ? parentSidRaw.trim().replace(/^s_/, '') : undefined
    const parentLedgerEntry = cleanParentSid ? ledger.sessions[cleanParentSid] : undefined

    // Strictly monotonic downgrade-only: never upgrade an already-incognito session (or child of an incognito parent) to readonly!
    const alreadyIncognito =
      sessionModes.get(sid) === 'incognito' ||
      ledgerEntry?.mode === 'incognito' ||
      logMeta?.mode === 'incognito' ||
      (cleanParentSid !== undefined &&
        (sessionModes.get(cleanParentSid) === 'incognito' ||
          parentLedgerEntry?.mode === 'incognito'))
    const finalMode: 'readonly' | 'incognito' =
      alreadyIncognito || requestedMode === 'incognito' ? 'incognito' : 'readonly'
    const finalReason: SessionMemoryModeReason =
      finalMode === 'incognito' ? 'user' : 'fork_readonly'

    let safeAgentId: string | undefined
    if (opts.agentId) {
      try {
        safeAgentId = assertSafeAgentSlug(opts.agentId)
      } catch {
        safeAgentId = undefined
      }
    }
    const parentOwnership = cleanParentSid
      ? resolveAgentOwnershipForSession(cleanParentSid)
      : undefined
    const effectiveAgentId =
      safeAgentId ??
      logMeta?.agentId ??
      ledgerEntry?.agentId ??
      (parentOwnership && !parentOwnership.conflict ? parentOwnership.agentId : undefined)

    const isSeededFork =
      opts.isSeededFork ??
      Boolean(session?.header?.isSeeded || (session ? isSeededForkSession(session, events) : false) || ledgerEntry?.isSeededFork)
    const isBtwSession = opts.isBtwSession ?? true

    setHotSessionMapEntry(sessionModes, sid, finalMode)
    setHotSessionMapEntry(sessionModeReasons, sid, finalReason)
    if (isSeededFork && !isBtwSession) {
      recordSeededForkSessionId(sid)
    }
    if (effectiveAgentId) {
      setHotSessionMapEntry(sessionAgentBindings, sid, effectiveAgentId)
    }
    // Preserve parent's byte-identical frozen memory prompt prefix for Prefix KV Cache hits!
    // Never delete `frozenPromptCache` here; instead seed it from the inherited `system/message`
    // (or live parent's frozen snapshot) when not yet populated.
    if (finalMode !== 'incognito' && !frozenPromptCache.has(sid)) {
      const committedSnap = session ? extractCommittedMemorySnapshotFromSession(session) : undefined
      if (committedSnap !== undefined) {
        frozenPromptCache.set(sid, {
          prompt: committedSnap,
          includeShared: hasSharedFactsSection(committedSnap) || isSharePublicFactsEnabled(),
        })
      } else if (cleanParentSid) {
        const parentEntry = frozenPromptCache.get(cleanParentSid)
        if (parentEntry !== undefined) {
          frozenPromptCache.set(sid, parentEntry)
        }
      }
    }

    upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
      origin: 'foreground',
      mode: finalMode,
      modeReason: finalReason,
      ...(cleanParentSid ? { parentSessionId: cleanParentSid } : {}),
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(isSeededFork ? { isSeededFork: true } : {}),
      ...(isBtwSession ? { isBtwSession: true } : {}),
    })

    const logKey = `${finalMode}:${finalReason}`
    if (
      (logMeta?.mode !== finalMode || logMeta?.modeReason !== finalReason) &&
      persistedSessionModeLogKeys.get(sid) !== logKey
    ) {
      persistedSessionModeLogKeys.set(sid, logKey)
      tryAppendPluginRecord(session, 'plugin:apsis-memory/session-mode', {
        mode: finalMode,
        reason: finalReason,
      })
    } else {
      persistedSessionModeLogKeys.set(sid, logKey)
    }

    if (effectiveAgentId && logMeta?.agentId !== effectiveAgentId) {
      tryAppendPluginRecord(session, 'plugin:apsis-memory/agent-binding', {
        agentId: effectiveAgentId,
      })
    }

    traceLogger.record({
      kind: 'governance',
      sessionId: sid,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      action: 'fork_mode_locked',
      outcome: finalMode,
    })
    emitChange()
  }

  const markBtwSessionPromoted: ApsisMemoryService['markBtwSessionPromoted'] = sessionOrId => {
    const session = lookupLiveSession(sessionOrId)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (!sid) return
    const existing = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]
    const currentMode = sessionModes.get(sid) ?? existing?.mode
    const safeMode: 'readonly' | 'incognito' =
      currentMode === 'incognito' ? 'incognito' : 'readonly'
    const safeReason: SessionMemoryModeReason =
      safeMode === 'incognito'
        ? (sessionModeReasons.get(sid) ?? existing?.modeReason ?? 'user')
        : (sessionModeReasons.get(sid) ?? existing?.modeReason ?? 'fork_readonly')

    setHotSessionMapEntry(sessionModes, sid, safeMode)
    setHotSessionMapEntry(sessionModeReasons, sid, safeReason)

    upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
      origin: 'foreground',
      mode: safeMode,
      modeReason: safeReason,
      isBtwSession: true,
      isPromotedBtw: true,
    })
    traceLogger.record({
      kind: 'governance',
      sessionId: sid,
      action: 'btw_session_promoted',
      outcome: safeMode,
    })
    emitChange()
  }

  // Hydrate newly created/resumed sessions & release per-session caches + disposer handles on disposal (`CR-P1-4`)
  ctx.on('session/created', session => {
    try {
      hydrateSessionFromLog(session, true)
    } catch (err) {
      reportError('memory:session-created', err)
    }
  })

  const cleanupDisposedSession = (sid: string, session?: Session, skipSeqFlush = false): void => {
    const pendingSeq = sessionLastKnownSeqs.get(sid)
    sessionLastKnownSeqs.delete(sid)
    clearOpenDisabledTurn(sid)
    clearActiveOpenTurnStartSeq(sid)

    const isGroupDisposed = groupSessionIds.has(sid) || (session ? isSharedGroupSession(session) : false)

    if (
      !skipSeqFlush &&
      !isGroupDisposed &&
      pendingSeq !== undefined &&
      pendingSeq > 0 &&
      isMemoryEnabled() &&
      !hasPendingDeleteFlag(sid)
    ) {
      const existing = lookupLedgerEntry(
        loadSessionLineageLedger(topology.sessionLineageFile).sessions,
        sid,
      )
      if (existing && !existing.isGroupSession && (existing.mode ?? 'write') === 'write') {
        upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
          lastKnownSeq: Math.max(existing.lastKnownSeq ?? 0, pendingSeq),
        })
      }
    }

    if (session) {
      hydratedSessions.delete(session)
    } else {
      const live = lookupLiveSession(sid)
      if (live) hydratedSessions.delete(live)
    }
    // Always release retained lifecycle handles on normal close to prevent closure memory leaks (`CR-P1-4`)!
    const cleanSid = normalizeLineageSessionKey(sid)
    bumpSessionMutationGen(cleanSid)
    registeredSessionDisposers.delete(sid)
    registeredSessionDisposers.delete(cleanSid)
    capturedSessionDetachers.delete(sid)
    capturedSessionDetachers.delete(cleanSid)
    frozenPromptCache.delete(sid)
    frozenPromptCache.delete(cleanSid)
    sessionModes.delete(sid)
    sessionModes.delete(cleanSid)
    sessionModeReasons.delete(sid)
    sessionModeReasons.delete(cleanSid)
    groupSessionIds.delete(sid)
    groupSessionIds.delete(cleanSid)
    nonGroupSessionIds.delete(sid)
    nonGroupSessionIds.delete(cleanSid)
    if (skipSeqFlush || isMemoryEnabled()) {
      seededForkSessionIds.delete(sid)
      seededForkSessionIds.delete(cleanSid)
    }
    sessionAgentBindings.delete(sid)
    sessionAgentBindings.delete(cleanSid)
    // Started state is strictly monotonic across normal close/dispose (`UX4-P1-03`);
    // clear ONLY on explicit delete cascade (`skipSeqFlush === true`).
    if (skipSeqFlush) {
      sessionStartedCache.delete(sid)
      sessionStartedCache.delete(cleanSid)
    }
    sessionRootUserMsgIds.delete(sid)
    sessionRootUserMsgIds.delete(cleanSid)
    const openOwner = activeOpenTurnSessions.get(sid) ?? activeOpenTurnSessions.get(cleanSid)
    activeOpenTurnSessions.delete(sid)
    activeOpenTurnSessions.delete(cleanSid)
    persistedSessionModeLogKeys.delete(sid)
    persistedSessionModeLogKeys.delete(cleanSid)
    if (openOwner) {
      maybeReschedulePendingIdleDream(openOwner)
    }
  }

  ctx.on('session/disposed', session => {
    try {
      cleanupDisposedSession(String(session.id), session)
      emitChange()
    } catch (err) {
      reportError('memory:session-disposed', err)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      if (agent?.session?.id) {
        cleanupDisposedSession(String(agent.session.id), agent.session)
      }
    } catch (err) {
      reportError('memory:agent-disposed', err)
    }
  })

  /**
   * Shared disabled-window & `/btw` eligibility collector reused identically by BOTH deterministic
   * turn handoff (`buildAllowedHandoffEntryForSession`) and compaction handoff (`compaction/summary`) (`M01`):
   * combines lineage `disabledSeqRanges`, event-log `disabled-window` records, span-intersecting
   * `disabledTimeIntervals`, and any active turn that saw memory switched OFF (`openDisabledTurnStartSeqs`).
   */
  const collectDisabledSeqRangesForSession = (
    session: Session,
    events: readonly SessionEvent[],
  ): {
    readonly isBtwSession: boolean
    readonly disabledSeqRanges: readonly (readonly [number, number])[]
  } => {
    const sid = String(session.id)
    const lineageEntry = lookupLedgerEntry(
      loadSessionLineageLedger(topology.sessionLineageFile).sessions,
      sid,
    )
    const logMeta = extractSessionLogGovernanceMeta(
      events,
      Number(session.inheritedEventCount ?? 0),
    )
    const govNow = syncEnabledGovernanceMeta()
    const timeDisabledRanges = computeTimeWindowDisabledSeqRanges(
      events,
      govNow.disabledTimeIntervals,
    )
    let mergedDisabled = mergeDisabledRangeLists(
      lineageEntry?.disabledSeqRanges,
      mergeDisabledRangeLists(logMeta.disabledSeqRanges, timeDisabledRanges),
    )
    const openDisabledStart = getOpenDisabledTurnStartSeq(sid)
    if (openDisabledStart !== undefined) {
      mergedDisabled = mergeDisabledSeqRanges(mergedDisabled, [
        openDisabledStart,
        Number.MAX_SAFE_INTEGER,
      ])
    }
    return {
      isBtwSession: Boolean(logMeta.isBtwSession || lineageEntry?.isBtwSession),
      disabledSeqRanges: mergedDisabled,
    }
  }

  /**
   * Build a deterministic handoff entry strictly from sequence-verified allowed closed turns
   * (`M01` + `M02`), excluding:
   * - sessions when memory is currently disabled;
   * - `disabled-window` intervals (both event-stream records, ledger ranges, and time intervals);
   * - currently open/unclosed turns (including any in-progress disabled turn);
   * - sessions marked `pendingDelete`, shared group sessions, `/btw` branches, and non-`write` modes.
   */
  const buildAllowedHandoffEntryForSession = (
    session: Session,
    options?: { readonly minExclusiveSeq?: number },
  ): ReturnType<typeof buildDeterministicSessionHandoff> => {
    if (disposed || !isMemoryEnabled()) return null
    if (isSubagentSession(session) || isSharedGroupSession(session)) return null
    if (getSessionMode(session) !== 'write') return null

    const sid = String(session.id)
    const cleanSid = sid.replace(/^s_/, '')
    if (hasPendingDeleteFlag(sid)) return null

    const hasEventLog = typeof session.snapshotEvents === 'function'
    if (hasEventLog) {
      const events = readSessionEventsSafe(session)
      const currentSeq = Number(session.seq ?? events.at(-1)?.seq ?? 0)
      if (events.length === 0 || currentSeq <= 0) return null

      const { isBtwSession, disabledSeqRanges: mergedDisabled } =
        collectDisabledSeqRangesForSession(session, events)
      if (isBtwSession) return null

      const extracted = extractAuthenticIncrementalTurns({
        events,
        dreamedUpToSeq: 0,
        currentSeq,
        ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
      })
      if (extracted.primaryTurns.length === 0) return null

      const lastAllowedSeq = Math.max(...extracted.primaryTurns.map(t => t.endEventSeq))
      if (options?.minExclusiveSeq !== undefined && lastAllowedSeq <= options.minExclusiveSeq) {
        return null
      }

      return buildDeterministicSessionHandoffFromTurns({
        sessionId: sid,
        turns: extracted.primaryTurns,
        lastEventSeq: lastAllowedSeq,
      })
    }

    // Minimal unit-test stubs without `snapshotEvents`: still enforce open-turn/disabled/delete gates
    if (
      activeOpenTurnSessions.has(sid) ||
      activeOpenTurnSessions.has(cleanSid) ||
      hasOpenDisabledTurn(sid)
    ) {
      return null
    }
    const currentSeq = Number(session.seq ?? 0)
    if (options?.minExclusiveSeq !== undefined && currentSeq <= options.minExclusiveSeq) {
      return null
    }
    return buildDeterministicSessionHandoff({
      sessionId: sid,
      messages: session.deriveMessages(),
      lastEventSeq: currentSeq,
    })
  }

  /**
   * Lazy background handoff catch-up (moved OUT of `systemPrompt.section` `text()` per `P0-1`).
   */
  const catchUpStaleHandoffsSafe = (agentId: string, excludeSessionId: string): void => {
    try {
      if (disposed || !isMemoryEnabled()) return
      const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
      if (!agentsSvc) return

      const paths = topology.ensureAgentScaffold(agentId)
      const handoffRead = cas.read(paths.handoffFile)
      let handoffDoc = parseHandoffDocument(handoffRead.content)
      const knownSeqBySession = new Map(handoffDoc.entries.map(e => [e.sessionId, e.lastEventSeq]))
      let mutated = false

      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        const sid = String(liveAgent.session.id)
        if (sid === excludeSessionId) continue
        const liveOwnership = resolveAgentOwnershipForSession(liveAgent.session)
        if (liveOwnership.conflict || liveOwnership.agentId !== agentId) continue

        const recordedSeq = knownSeqBySession.get(sid) ?? 0
        const entry = buildAllowedHandoffEntryForSession(liveAgent.session, {
          minExclusiveSeq: recordedSeq,
        })
        if (entry) {
          handoffDoc = upsertHandoffEntry(handoffDoc, entry, 5)
          mutated = true
        }
      }

      if (mutated && isMemoryEnabled() && !disposed) {
        cas.write(
          paths.handoffFile,
          serializeHandoffDocument(handoffDoc),
          handoffRead.exists ? handoffRead.sha256 : null,
        )
        const st = bumpAgentRevision(agentId)
        st.lastHandoffSyncedAt = Date.now()
        emitChange()
      }
    } catch (err) {
      reportError('memory:handoff-catchup', err)
    }
  }

  const syncSessionHandoffForSession = (session: Session): void => {
    try {
      if (disposed || !isMemoryEnabled()) return
      if (isSubagentSession(session) || isSharedGroupSession(session)) return
      if (getSessionMode(session) !== 'write') return
      const sid = String(session.id)
      if (hasPendingDeleteFlag(sid)) return

      const ownership = resolveAgentOwnershipForSession(session)
      if (ownership.conflict) return
      const agentId = ownership.agentId || getDefaultAgentId()
      const entry = buildAllowedHandoffEntryForSession(session)
      if (!entry) return

      const paths = topology.ensureAgentScaffold(agentId)
      const cur = cas.read(paths.handoffFile)
      const nextDoc = upsertHandoffEntry(parseHandoffDocument(cur.content), entry, 5)
      cas.write(paths.handoffFile, serializeHandoffDocument(nextDoc), cur.exists ? cur.sha256 : null)
      const st = bumpAgentRevision(agentId)
      st.lastHandoffSyncedAt = Date.now()
      emitChange()
    } catch (err) {
      reportError('memory:handoff-sync', err)
    }
  }

  const syncSessionHandoff = (agent: Agent): void => {
    if (!isForegroundAgent(agent)) return
    syncSessionHandoffForSession(agent.session)
  }

  // 1. Mount Session-Frozen Core Memory + Handoff Snapshot onto `ctx.systemPrompt` (`interpolate: false`, pure read, fail-open!)
  ctx.inject(['systemPrompt'], child => {
    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:memory-core',
        order: 250,
        interpolate: false,
        text({ agent }) {
          try {
            if (!isMemoryEnabled() || !agent || !isForegroundAgent(agent)) {
              return ''
            }
            const sid = String(agent.session.id)
            const cleanSid = sid.replace(/^s_/, '')
            const mode = getSessionMode(agent.session)
            if (mode === 'incognito') {
              frozenPromptCache.delete(cleanSid)
              frozenPromptCache.delete(sid)
              return ''
            }
            // Spec §4.1.1: Private CORE.md & HANDOFF.md must NEVER enter a shared multi-agent group prompt!
            if (isSharedGroupSession(agent.session)) {
              return ''
            }

            // Share identical ownership & conflict check with opening preview (`UX4-P1-02`):
            // if authoritative memory binding and agent-profile binding disagree, fail closed!
            const ownership = resolveAgentOwnershipForSession(agent.session)
            if (ownership.conflict) {
              frozenPromptCache.delete(cleanSid)
              frozenPromptCache.delete(sid)
              return ''
            }

            const agentId = ownership.agentId || getDefaultAgentId()
            const shareAllowedNow = isSharePublicFactsEnabled()
            const sessionEvents = readSessionEventsSafe(agent.session)
            const isForkBranch =
              isSeededForkSession(agent.session, sessionEvents) ||
              sessionModeReasons.get(cleanSid) === 'fork_readonly' ||
              lookupLedgerEntry(loadSessionLineageLedger(topology.sessionLineageFile).sessions, sid)
                ?.isBtwSession === true
            const canFreezePrompt = hasSessionStarted(agent.session) || isForkBranch
            const cached = canFreezePrompt
              ? (frozenPromptCache.get(cleanSid) ?? frozenPromptCache.get(sid))
              : undefined
            if (
              cached !== undefined &&
              cached.agentId === agentId &&
              cached.mode === mode &&
              (cached.includeShared === shareAllowedNow ||
                (!shareAllowedNow && !hasSharedFactsSection(cached.prompt)))
            ) {
              return cached.prompt
            }

            // Preserve byte-identical parent Prefix KV Cache for seeded forks & `/btw` branches:
            // reuse the exact `<apsis-memory-snapshot>` committed in surface node 0 whenever
            // live sharing permissions still allow its contents (`R5-P2-01`)!
            if (isForkBranch) {
              const committedInherited = extractCommittedMemorySnapshotFromSession(agent.session)
              if (
                committedInherited !== undefined &&
                (shareAllowedNow || !hasSharedFactsSection(committedInherited))
              ) {
                frozenPromptCache.set(cleanSid, {
                  prompt: committedInherited,
                  includeShared: shareAllowedNow,
                  agentId,
                  mode,
                })
                return committedInherited
              }
              const parentSid = agent.session.header?.parentSession
                ? String(agent.session.header.parentSession).replace(/^s_/, '')
                : undefined
              if (parentSid) {
                const parentCached = frozenPromptCache.get(parentSid)
                if (
                  parentCached !== undefined &&
                  (!parentCached.agentId || parentCached.agentId === agentId) &&
                  (parentCached.includeShared === shareAllowedNow ||
                    (shareAllowedNow === false && !hasSharedFactsSection(parentCached.prompt)))
                ) {
                  frozenPromptCache.set(cleanSid, {
                    prompt: parentCached.prompt,
                    includeShared: shareAllowedNow,
                    agentId,
                    mode,
                  })
                  return parentCached.prompt
                }
              }
            }

            const paths = topology.ensureAgentScaffold(agentId)
            // Pure read-only frozen prompt assembly uses `cas.peek()` so pending external watcher diffs are never swallowed (`P2-06`).
            const sharedMarkdown = shareAllowedNow
              ? cas.peek(topology.sharedFactsFile).content
              : ''
            const coreMarkdown = cas.peek(paths.coreFile).content
            const handoffDoc = parseHandoffDocument(cas.peek(paths.handoffFile).content)
            const soloAwaySummary = readVolatile(config.enableAwaySoloSummary, true)
              ? buildSoloAwayMicroSummary(cas.peek(paths.itemFiles.experiences).content)
              : null

            // Cache eviction (e.g. hot reload) must never backfill a journal into an old
            // session. Keep the committed note or its absence, independently of live CORE policy.
            const committed = canFreezePrompt ? extractCommittedMemorySnapshotFromSession(agent.session) : undefined
            const built = buildFrozenMemoryPromptSection({
              ...(committed === undefined
                ? openingJournal(agentId)
                : { committedJournal: parseFrozenMemoryPromptSection(committed).recentJournal ?? null }),
              sharedFactsMarkdown: sharedMarkdown,
              coreMarkdown,
              handoffDoc,
              currentSessionId: sid,
              soloAwaySummary,
              maxCoreLines: 200,
              maxSharedItems: 12,
              includeUsageGuide: true,
              sessionMode: mode,
            })

            if (canFreezePrompt) {
              frozenPromptCache.set(cleanSid, {
                prompt: built,
                includeShared: shareAllowedNow,
                agentId,
                mode,
              })
            }
            return built
          } catch (err) {
            reportError('memory:system-prompt', err)
            return ''
          }
        },
      }),
    )
  })

  class JournalRecallUnverifiableError extends Error {
    constructor(message = 'Unable to verify historical journal recall against disk.') {
      super(message)
      this.name = 'JournalRecallUnverifiableError'
    }
  }

  // Per-pass journal liveness checker: caches day reads by `${agentId}:${date}` and separates
  // confirmed deletions (`absent`) from transient read/permission errors (`unverifiable`) so
  // temporary IO failures never permanently rewrite session history via `surfaceOp.replace`.
  const makeJournalRecallChecker = () => {
    const dayCache: JournalDayLivenessCache = new Map()
    const checkLiveness = (itemId: string, recallAgentId?: string): JournalLiveness => {
      if (purgedItemIds.has(itemId)) return 'absent'
      if (!journalDateFromId(itemId)) return 'present'
      try {
        const targetAgent = recallAgentId ? assertSafeAgentSlug(recallAgentId) : getDefaultAgentId()
        return checkJournalEntryLiveness(
          topology.memoryRootDir,
          topology.forAgent(targetAgent),
          itemId,
          dayCache,
        )
      } catch {
        return 'unverifiable'
      }
    }
    return {
      isConfirmedPurged: (itemId: string, recallAgentId?: string): boolean =>
        purgedItemIds.has(itemId) || checkLiveness(itemId, recallAgentId) === 'absent',
      isWithheldForStream: (itemId: string, recallAgentId?: string): boolean =>
        purgedItemIds.has(itemId) || checkLiveness(itemId, recallAgentId) !== 'present',
      hasUnverifiableOrPurged: (messages: readonly unknown[]): boolean => {
        for (const raw of messages) {
          const msg = raw as {
            role?: string
            source?: { kind?: string; agentId?: string; itemIds?: unknown }
          }
          if (msg?.role !== 'user' || msg.source?.kind !== 'apsis:memory-recall') continue
          if (!Array.isArray(msg.source.itemIds)) continue
          for (const id of msg.source.itemIds) {
            if (typeof id !== 'string') continue
            if (purgedItemIds.has(id) || checkLiveness(id, msg.source.agentId) !== 'present') {
              return true
            }
          }
        }
        return false
      },
    }
  }

  const redactPurgedRecallsAcrossLiveSessions = (
    position?: { readonly turn?: number; readonly step?: number },
  ): void => {
    const checker = makeJournalRecallChecker()
    const sessionsSvc = (
      ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }
    ).get('sessions')
    if (sessionsSvc) {
      for (const s of sessionsSvc.list()) {
        redactPurgedRecallNodesOnSession(s, purgedItemIds, position, checker.isConfirmedPurged)
      }
    }
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get(
      'agents',
    )
    if (agentsSvc) {
      for (const a of agentsSvc.list()) {
        if (a?.session) {
          redactPurgedRecallNodesOnSession(
            a.session,
            purgedItemIds,
            position,
            checker.isConfirmedPurged,
          )
        }
      }
    }
  }

  // 2. Dynamic Non-Blocking Hybrid Recall (`agent/pre-step` waterfall listener -> `apsis:memory-recall` with 800ms circuit breaker)
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    try {
      if (!isForegroundAgent(payload.agent)) {
        return decision
      }

      // Redact any confirmed-purged/forgotten historical recall nodes (and deleted/edited journal recalls
      // across restarts) on the live Session surface BEFORE `AgentLoop.buildRequest` freezes `options` (`C-P1-02`).
      // Transient read errors leave surface history intact and are guarded transiently in `llm/stream`.
      const preStepChecker = makeJournalRecallChecker()
      redactPurgedRecallNodesOnSession(
        payload.agent.session,
        purgedItemIds,
        {
          turn: payload.turn,
          step: payload.step,
        },
        preStepChecker.isConfirmedPurged,
      )

      const sid = String(payload.agent.session.id)
      // Once the first step enters, this session's memory mode is permanently locked and persisted (`P0-1`)!
      markSessionStarted(sid)
      ensureSoloSessionModePersisted(payload.agent.session)

      if (!isMemoryEnabled()) {
        return decision
      }

      const mode = getSessionMode(payload.agent.session)
      if (mode === 'incognito') {
        return decision
      }

      // Group chats perform per-speaker isolated recall inside `@apsis-ai/group-chat`; never inject default-agent recall here (`P3-P0-01`).
      if (isSharedGroupSession(payload.agent.session)) {
        return decision
      }

      // Fail closed on conflicting memory vs agent-profile ownership (`UX4-P1-02`):
      // never perform dynamic private recall or stale handoff catch-up under the default Agent!
      const preStepOwnership = resolveAgentOwnershipForSession(payload.agent.session)
      if (preStepOwnership.conflict) {
        return decision
      }
      const agentId = preStepOwnership.agentId || getDefaultAgentId()

      // Schedule non-blocking background catch-up of other stale foreground sessions outside prompt rendering
      if (!handoffCatchUpScheduled && payload.turn <= 1) {
        handoffCatchUpScheduled = true
        setImmediate(() => {
          handoffCatchUpScheduled = false
          if (!disposed) catchUpStaleHandoffsSafe(agentId, sid)
        })
      }

      const userMessages = decision.messages.filter(m => m.source.kind === 'user')
      if (userMessages.length === 0) {
        return decision
      }

      const queryText = userMessages
        .flatMap(m => m.content)
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join(' ')
        .trim()

      if (!queryText) return decision

      const recallStartMs = performance.now()
      const curCfgAtStart = liveCfg()
      const recallTimeoutMs = Math.max(
        50,
        readVolatile(curCfgAtStart.recallTimeoutMs ?? config.recallTimeoutMs, 800),
      )
      const recallDeadlineMs = recallStartMs + recallTimeoutMs

      const hydrateStatus = await ensureInitialAgentIndexHydrated(agentId, recallDeadlineMs)
      // Re-validate memory eligibility & ownership after async hydration (`P1-03`, `UX4-P1-02`)!
      const ownershipAfterHydrate = resolveAgentOwnershipForSession(payload.agent.session)
      if (
        disposed ||
        !isMemoryEnabled() ||
        getSessionMode(payload.agent.session) === 'incognito' ||
        isSharedGroupSession(payload.agent.session) ||
        ownershipAfterHydrate.conflict ||
        ownershipAfterHydrate.agentId !== agentId
      ) {
        return decision
      }

      // Never query stale SQLite (which could still hold deleted facts) when initial hydration failed (`R4-P1-03`)!
      if (hydrateStatus === 'failed') {
        traceLogger.record({
          kind: 'recall',
          agentId,
          sessionId: sid,
          action: 'pre_step',
          outcome: 'hydration_failed',
          queryLength: queryText.length,
          elapsedMs: Number((performance.now() - recallStartMs).toFixed(2)),
          details: { mode, turn: payload.turn, step: payload.step },
        })
        return decision
      }

      const worker = getWorkerForAgent(agentId)
      const curCfg = liveCfg()
      const desiredLimit = readVolatile(curCfg.maxRecalledItems ?? config.maxRecalledItems, 3)

      // Collect `(itemId -> latest shown text)` from currently visible `<apsis-memory-recall>` blocks
      // so the worker excludes already-shown versions BEFORE limit/token packing & `omitted` counting,
      // while allowing in-place edited items (same ID, updated text) to resurface cleanly!
      const excludeItemTexts: Record<string, string | null> = {}
      let hasExcludedItems = false
      const recallLineRe = /^- \[([^\s\]]+)(?:\s+·[^\]]*)?\]\s+(.+)$/
      try {
        const liveMsgs =
          typeof payload.agent.session.deriveMessages === 'function'
            ? payload.agent.session.deriveMessages()
            : []
        for (const msg of liveMsgs) {
          if (msg.role !== 'user') continue
          const src = msg.source as { kind?: string; itemIds?: readonly unknown[] } | undefined
          if (src?.kind !== 'apsis:memory-recall') continue
          const parsedIdsInMsg = new Set<string>()
          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (block?.type !== 'text' || typeof block.text !== 'string') continue
              for (const line of block.text.split(/\r?\n/)) {
                const m = recallLineRe.exec(line.trim())
                if (m?.[1] && m[2]) {
                  excludeItemTexts[m[1]] = m[2].trim()
                  parsedIdsInMsg.add(m[1])
                  hasExcludedItems = true
                }
              }
            }
          }
          if (Array.isArray(src.itemIds)) {
            for (const rawId of src.itemIds) {
              if (
                typeof rawId === 'string' &&
                rawId &&
                !parsedIdsInMsg.has(rawId) &&
                !Object.prototype.hasOwnProperty.call(excludeItemTexts, rawId)
              ) {
                excludeItemTexts[rawId] = null
                hasExcludedItems = true
              }
            }
          }
        }
      } catch {
        // Synthetic session stubs without `deriveMessages` skip intra-session dedup cleanly
      }

      const remainingTimeoutMs = Math.floor(recallDeadlineMs - performance.now())
      let outcome: SearchFtsOutcome =
        hydrateStatus === 'timed_out' || remainingTimeoutMs <= 1
          ? {
              hits: [],
              timedOut: true,
              shortCircuitedGreeting: false,
              elapsedMs: Number((performance.now() - recallStartMs).toFixed(2)),
            }
          : await worker.searchHybrid({
              query: queryText,
              includeShared: isSharePublicFactsEnabled(),
              limit: desiredLimit,
              automaticRecall: true,
              maxTokens: 600,
              knownVocatives: getKnownVocativeList(),
              ...(hasExcludedItems ? { excludeItemTexts } : {}),
              allowDownloadWait: false,
              timeoutMs: remainingTimeoutMs,
            })

      // Enforce the single absolute deadline even if event-loop jitter caused worker reply past deadline (`P2-05`).
      if (!outcome.timedOut && performance.now() > recallDeadlineMs) {
        outcome = {
          hits: [],
          timedOut: true,
          shortCircuitedGreeting: false,
          elapsedMs: Number((performance.now() - recallStartMs).toFixed(2)),
        }
      }

      // Final eligibility & ownership re-check right before trace & injection (`P1-03`, `UX4-P1-02`)!
      const ownershipFinal = resolveAgentOwnershipForSession(payload.agent.session)
      if (
        disposed ||
        !isMemoryEnabled() ||
        getSessionMode(payload.agent.session) === 'incognito' ||
        isSharedGroupSession(payload.agent.session) ||
        ownershipFinal.conflict ||
        ownershipFinal.agentId !== agentId
      ) {
        return decision
      }

      const totalRecallElapsedMs = Number((performance.now() - recallStartMs).toFixed(2))
      const alreadyRecalledHitCount = outcome.diagnostics?.excludedAlreadyInSessionCount ?? 0
      const freshHits = filterValidDeliveredHits(agentId, outcome.hits, isSharePublicFactsEnabled())

      const recallOutcomeLabel = outcome.timedOut
        ? 'timeout'
        : outcome.shortCircuitedGreeting
          ? 'greeting_shortcircuit'
          : freshHits.length > 0
            ? 'hit'
            : alreadyRecalledHitCount > 0
              ? 'deduped_in_session'
              : 'gated_out'

      traceLogger.record({
        kind: 'recall',
        agentId,
        sessionId: sid,
        action: 'pre_step',
        outcome: recallOutcomeLabel,
        queryLength: queryText.length,
        elapsedMs: totalRecallElapsedMs,
        details: {
          mode,
          turn: payload.turn,
          step: payload.step,
          hitCount: freshHits.length,
          ...(alreadyRecalledHitCount > 0
            ? { dedupedAlreadyInSessionCount: alreadyRecalledHitCount }
            : {}),
          hits: freshHits.map(h => ({
            itemId: h.itemId,
            score: h.score,
            channel: h.channel,
            category: h.category,
          })),
          ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
        },
      })

      if (freshHits.length === 0 && !outcome.timedOut) {
        return decision
      }

      const effectiveTotalCandidates = outcome.diagnostics?.distinctCandidates

      const isGroup = isSharedGroupSession(payload.agent.session)
      const recallMsg = buildMemoryRecallUserMessage({
        agentId,
        hits: freshHits,
        timedOut: outcome.timedOut,
        ...(effectiveTotalCandidates !== undefined
          ? { totalCandidates: effectiveTotalCandidates }
          : {}),
        ...(isGroup ? { visibleTo: agentId } : {}),
      })

      return {
        ...decision,
        messages: [recallMsg, ...decision.messages],
      }
    } catch (err) {
      reportError('memory:pre-step-recall', err)
      return decision
    }
  })

  // 3. Compaction Side-Channel Guard + Unfrozen Direct Stream Sanitizer (`Spec §4.1.3 & §5.4.2`)
  // Note: Frozen `AgentLoop` requests are sanitized upstream at the `Session` surface inside `agent/pre-step` (`C-P1-02`).
  // When a transient disk read fault prevents verifying a journal recall on a frozen request, fail closed for this turn
  // without mutating persisted session history (`P2-12`).
  ctx.on('llm/stream', (options, next) => {
    const purpose = (options as { purpose?: string }).purpose
    try {
      if (Array.isArray(options.messages)) {
        if (!Object.isFrozen(options)) {
          if (purpose === 'compaction') {
            options.messages = options.messages.filter(
              msg =>
                !(
                  msg.role === 'user' &&
                  (msg.source as { kind?: string } | undefined)?.kind === 'apsis:memory-recall'
                ),
            )
          } else {
            const checker = makeJournalRecallChecker()
            options.messages = filterPurgedItemsFromRecallMessages(
              options.messages,
              purgedItemIds,
              checker.isWithheldForStream,
            )
          }
        } else if (purpose !== 'compaction') {
          const checker = makeJournalRecallChecker()
          if (checker.hasUnverifiableOrPurged(options.messages)) {
            throw new JournalRecallUnverifiableError()
          }
        }
      }
    } catch (err) {
      if (err instanceof JournalRecallUnverifiableError) throw err
      reportError('memory:compaction-filter', err)
    }
    return next()
  })

  // 4. Track `turn/start` lock, Disabled-Window Shield (`R2-P1-02`), Autonomous Fork/Replacement Governance & Compaction Summary Reuse (`Spec §4.2 & §5.3`)
  ctx.on('session/event', (session, event) => {
    try {
      if (session.header.origin === 'subagent') return
      const sid = String(session.id)

      // Detect newly tagged shared group-chat sessions immediately (`P3-P0-01`): lock to `readonly` (`modeReason: 'group'`)
      // unless explicitly tagged `'incognito'`, and never register them as writable in `.session-lineage.json`.
      const evPluginRec = pluginRecordOf(event) as
        | { type?: string; data?: { readonly memoryMode?: unknown } }
        | undefined
      if (evPluginRec?.type === 'plugin:apsis-group-chat/session') {
        const cleanGroupSid = sid.replace(/^s_/, '')
        if (evPluginRec.data?.memoryMode === 'incognito' && cleanGroupSid) {
          setHotSessionMapEntry(sessionModes, cleanGroupSid, 'incognito')
          setHotSessionMapEntry(sessionModeReasons, cleanGroupSid, 'user')
        }
        markSessionAsGroup(sid, session)
        emitChange()
        return
      }
      if (evPluginRec?.type === 'plugin:apsis-btw/meta') {
        if (Number(event.seq ?? 0) < Number(session.inheritedEventCount ?? 0)) return
        const metaData = evPluginRec.data as
          | { readonly memoryMode?: unknown; readonly parentSessionId?: unknown; readonly agentId?: unknown }
          | undefined
        const requestedBtwMode: 'readonly' | 'incognito' =
          metaData?.memoryMode === 'incognito' ? 'incognito' : 'readonly'
        lockForkSessionMode(session, requestedBtwMode, {
          ...(typeof metaData?.parentSessionId === 'string'
            ? { parentSessionId: metaData.parentSessionId }
            : {}),
          ...(typeof metaData?.agentId === 'string' ? { agentId: metaData.agentId } : {}),
          isBtwSession: true,
        })
        return
      }
      if (evPluginRec?.type === 'plugin:apsis-btw/promoted') {
        if (Number(event.seq ?? 0) < Number(session.inheritedEventCount ?? 0)) return
        markBtwSessionPromoted(session)
        return
      }

      const memoryEnabled = isMemoryEnabled()
      syncEnabledGovernanceMeta()

      if (event.type === 'user/message' && event.data && typeof event.data === 'object') {
        const srcKind = (event.data as { source?: { kind?: string } }).source?.kind
        if (srcKind === 'user' || srcKind === 'retry') {
          markSessionStarted(sid)
          ensureSoloSessionModePersisted(session)
          recordActiveOpenTurnStartSeq(sid, Math.max(1, Number(event.seq ?? 1)))
          // Debounce any imminent idle Dreaming timer while a new prompt is entering `turn/start`
          // without losing pending work if `turn/start` never fires (e.g. validation error / readonly turn).
          const msgOwnership = resolveAgentOwnershipForSession(session)
          if (!msgOwnership.conflict && idleDreamTimers.has(msgOwnership.agentId)) {
            scheduleIdleDreamingHook?.(msgOwnership.agentId)
          }
        }
        if (!memoryEnabled) {
          if ((srcKind === 'user' || srcKind === 'retry') && !hasOpenDisabledTurn(sid)) {
            markOpenDisabledTurn(sid, Math.max(1, Number(event.seq ?? 1)))
          }
          return
        }
      }

      if (event.type === 'turn/start') {
        const turnOwnership = resolveAgentOwnershipForSession(session)
        sessionsTouchedSinceBoot.add(sid)
        const evSeq = Math.max(1, Number(event.seq ?? 1))
        recordActiveOpenTurnStartSeq(sid, evSeq)
        if (!turnOwnership.conflict) {
          activeOpenTurnSessions.set(sid, turnOwnership.agentId)
          cancelIdleDreamTimer(turnOwnership.agentId, false)
        }
        markSessionStarted(sid)
        ensureSoloSessionModePersisted(session)
        if (!memoryEnabled) {
          markOpenDisabledTurn(sid, evSeq)
        }
        return
      }

      if (event.type === 'turn/end') {
        const endOwnership = resolveAgentOwnershipForSession(session)
        const closedTurnAgentId =
          activeOpenTurnSessions.get(sid) ??
          (endOwnership.conflict ? undefined : endOwnership.agentId)
        activeOpenTurnSessions.delete(sid)
        clearActiveOpenTurnStartSeq(sid)
        const seqNum = Number(event.seq ?? session.seq ?? 0)
        const openDisabledStart = getOpenDisabledTurnStartSeq(sid)
        clearOpenDisabledTurn(sid)
        const govNow = syncEnabledGovernanceMeta()
        const evs = seqNum > 0 ? readSessionEventsSafe(session) : []
        const timeDisabledForTurn =
          seqNum > 0 &&
          computeTimeWindowDisabledSeqRanges(evs, govNow.disabledTimeIntervals).some(
            ([lo, hi]) => seqNum >= lo && seqNum <= hi,
          )

        // Approved Rule (`R2-P1-02`, `R3-P1-01`, `R3-P3-05` & `M01`): if memory is OFF, OR this turn
        // overlapped ANY disabled time window (even toggling OFF then back ON mid-turn), append a
        // metadata-only `disabled-window` seal to the session event log and NEVER consolidate or handoff it!
        if (!memoryEnabled || openDisabledStart !== undefined || timeDisabledForTurn) {
          if (seqNum > 0) {
            let prevTurnEndSeq = 0
            for (let i = evs.length - 1; i >= 0; i -= 1) {
              const eSeq = Number(evs[i]?.seq ?? 0)
              if (eSeq < seqNum && evs[i]?.type === 'turn/end') {
                prevTurnEndSeq = eSeq
                break
              }
            }
            const spanStart =
              evs.length > 0
                ? Math.max(1, prevTurnEndSeq + 1)
                : Math.max(1, openDisabledStart ?? 1)
            tryAppendPluginRecord(session, 'plugin:apsis-memory/disabled-window', {
              startSeq: spanStart,
              endSeq: seqNum,
            })
            const existingEntry = lookupLedgerEntry(
              loadSessionLineageLedger(topology.sessionLineageFile).sessions,
              sid,
            )
            const isManagedLineageEntry = Boolean(
              existingEntry &&
                (existingEntry.origin !== undefined ||
                  existingEntry.agentId !== undefined ||
                  existingEntry.lastKnownSeq !== undefined ||
                  (existingEntry.disabledSeqRanges && existingEntry.disabledSeqRanges.length > 0)),
            )
            if (isManagedLineageEntry && existingEntry) {
              const mergedDisabled = mergeDisabledSeqRanges(existingEntry.disabledSeqRanges, [
                spanStart,
                seqNum,
              ])
              upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
                disabledSeqRanges: mergedDisabled,
              })
            }
          }
          if (closedTurnAgentId) maybeReschedulePendingIdleDream(closedTurnAgentId)
          return
        }

        if (
          seqNum > 0 &&
          !hasPendingDeleteFlag(sid) &&
          !isSharedGroupSession(session) &&
          getSessionMode(session) === 'write'
        ) {
          // Record in-memory first and coalesce disk flush into `agent/turn-stopping` / `session/disposed` (`R2-P2-03`)!
          sessionLastKnownSeqs.set(sid, seqNum)
          nonActionableColdSkipCache.delete(sid)
          // Sync handoff ONLY after `turn/end` cleanly seals the turn (`M01`), never on unclosed turns.
          const turnOwnership = resolveAgentOwnershipForSession(session)
          if (!turnOwnership.conflict) {
            const turnAgentId = turnOwnership.agentId || getDefaultAgentId()
            const coreInfra = getCoreInfra()
            if (coreInfra) {
              const handle = coreInfra.enqueueTask({
                kind: 'memory:handoff',
                label: `Refresh HANDOFF.md for session ${sid.slice(0, 8)}`,
                scopeKey: governanceWriteScopeKey(turnAgentId),
                priority: 'high',
                visibility: 'internal',
                preemptible: false,
                async run(taskCtx) {
                  taskCtx.commit(() => {
                    syncSessionHandoffForSession(session)
                  })
                },
              })
              attachTaskErrorReporter('memory:handoff', handle.result)
            } else {
              syncSessionHandoffForSession(session)
            }
          }
        }
        if (closedTurnAgentId) maybeReschedulePendingIdleDream(closedTurnAgentId)
        return
      }

      if (!memoryEnabled) return
      if (isSharedGroupSession(session)) return

      if (
        event.type === 'user/message' &&
        event.data &&
        typeof event.data === 'object' &&
        (event.data as { source?: { kind?: string } }).source?.kind === 'user' &&
        typeof (event.data as { id?: unknown }).id === 'string' &&
        !sessionRootUserMsgIds.has(sid)
      ) {
        const msgId = (event.data as { id: string }).id
        sessionRootUserMsgIds.set(sid, msgId)
        const persisted = ensureSoloSessionModePersisted(session)
        const thisEvents = readSessionEventsSafe(session)
        const thisSeeded = isSeededForkSession(session, thisEvents)
        const ledger = upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
          origin: 'foreground',
          rootUserMessageId: msgId,
          ...(persisted
            ? {
                mode: persisted.mode,
                ...(persisted.reason ? { modeReason: persisted.reason } : {}),
              }
            : {}),
          ...(thisSeeded ? { isSeededFork: true } : {}),
        })
        for (const [knownSid, entry] of Object.entries(ledger.sessions)) {
          if (entry.origin !== 'subagent' && entry.rootUserMessageId) {
            sessionRootUserMsgIds.set(knownSid, entry.rootUserMessageId)
          }
        }
        if (thisSeeded) {
          lockSessionReadonlyOnFork(session)
        }
        for (const [otherSid, otherMsgId] of sessionRootUserMsgIds.entries()) {
          if (otherSid === sid || otherMsgId !== msgId) continue
          const otherLive = lookupLiveSession(otherSid)
          if (isSubagentSession(otherLive) || ledger.sessions[otherSid]?.origin === 'subagent') {
            continue
          }
          const otherSeeded =
            (otherLive ? isSeededForkSession(otherLive, readSessionEventsSafe(otherLive)) : false) ||
            Boolean(ledger.sessions[otherSid]?.isSeededFork)
          // Option ②: lock ONLY the seeded fork child branch; keep main-line parent in `write` mode!
          if (thisSeeded && !otherSeeded) {
            upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
              parentSessionId: otherSid,
              isSeededFork: true,
            })
            lockSessionReadonlyOnFork(session)
          } else if (!thisSeeded && otherSeeded) {
            upsertSessionLineageEntry(topology.sessionLineageFile, otherSid, {
              parentSessionId: sid,
              isSeededFork: true,
            })
            lockSessionReadonlyOnFork(otherLive ?? otherSid)
          } else if (thisSeeded && otherSeeded) {
            lockSessionReadonlyOnFork(session)
            lockSessionReadonlyOnFork(otherLive ?? otherSid)
          }
        }
      }

      // H4: Run `ReplacementSurfaceEvent` rollback BEFORE the `write`-mode early return so even if a session
      // later switched to `readonly`, any stored items citing the replaced turn(s) are still rolled back!
      // Deduplicated via `reconcileReplacementEvent` so `regenerate_last_turn` can await the exact same Promise.
      if (isUserConversationReplacementEvent(event)) {
        void reconcileReplacementEvent(session, event).catch(err =>
          reportError('memory:replacement-reconcile', err),
        )
        return
      }

      if (getSessionMode(session) !== 'write') return
      if (hasPendingDeleteFlag(sid)) return

      if (event.type !== 'compaction/summary') return

      const data = event.data as {
        summary?: readonly ContentBlock[]
        shadowedRange?: { start?: unknown; end?: unknown }
        shadowedSeqs?: readonly number[]
      }
      if (!data.summary || data.summary.length === 0) return

      // `R3-P1-02` & `M01`: Reuse the EXACT same disabled-window & `/btw` filter as turn handoff!
      // Never write a compaction summary into `HANDOFF.md` if its shadowed span overlaps any
      // disabled window, disabled time interval, or in-progress disabled turn!
      const liveEventsForComp = readSessionEventsSafe(session)
      const { isBtwSession: compIsBtw, disabledSeqRanges: compDisabledRanges } =
        collectDisabledSeqRangesForSession(session, liveEventsForComp)
      if (compIsBtw) return
      if (
        doesCompactionOverlapDisabledRanges({
          eventSeq: Number(event.seq ?? 0),
          shadowedRange: data.shadowedRange,
          shadowedSeqs: data.shadowedSeqs,
          disabledSeqRanges: compDisabledRanges,
        })
      ) {
        return
      }

      const compOwnership = resolveAgentOwnershipForSession(session)
      if (compOwnership.conflict) return
      const agentId = compOwnership.agentId || getDefaultAgentId()
      const paths = topology.ensureAgentScaffold(agentId)
      const entry = buildHandoffFromCompactionSummary({
        sessionId: sid,
        summaryBlocks: data.summary,
        shadowedSeqs: data.shadowedSeqs ?? [],
        fallbackSeq: Number(event.seq ?? 0),
      })
      if (!entry) return

      const cur = cas.read(paths.handoffFile)
      const nextDoc = upsertHandoffEntry(parseHandoffDocument(cur.content), entry, 5)
      cas.write(paths.handoffFile, serializeHandoffDocument(nextDoc), cur.exists ? cur.sha256 : null)
      const st = bumpAgentRevision(agentId)
      st.lastHandoffSyncedAt = Date.now()
      emitChange()
    } catch (err) {
      reportError('memory:session-event', err)
    }
  })

  /**
   * Unified live + managed cold Dreaming candidate collector (`CR-P1-1`, `CR-P1-2`, `R2-P1-02`, `R2-P1-03`, `R2-P2-04`, `R3-P1-02`, `R3-P2-01`, `R3-P2-03`):
   * - NEVER scans unmanaged `persistenceSvc.list()` pre-memory archives automatically (`R2-P1-03`);
   * - Reconstructs `.session-lineage.json` from session logs if quarantined (`R3-P2-01`);
   * - Merges ledger + event-stream `disabled-window` + time-window shields (`R3-P1-01` & `R3-P1-02`);
   * - Terminalizes blank (`seq=0`), mismatched, or unreadable cold entries without starving older real backlog (`R3-P2-03`)!
   */
  const collectDreamSessionsForAgentAsync = async (
    agentId: string,
    maxColdToInspect = 3,
    respectBackoff = false,
  ): Promise<{
    readonly sessions: DreamSessionInput[]
    readonly unreadColdCandidates: number
    readonly closedStaleColdCount: number
    readonly newlyCachedNonActionableColdCount: number
  }> => {
    if (disposed) {
      return {
        sessions: [],
        unreadColdCandidates: 0,
        closedStaleColdCount: 0,
        newlyCachedNonActionableColdCount: 0,
      }
    }
    // Fail closed immediately if `.governance-meta.json` is corrupt so disabled intervals are never bypassed (`R6-P1-03`).
    if (readGovernanceMetaReadOnly(topology.memoryRootDir).corrupt) {
      return {
        sessions: [],
        unreadColdCandidates: 0,
        closedStaleColdCount: 0,
        newlyCachedNonActionableColdCount: 0,
      }
    }
    await ensureQuarantinedLineageRebuiltAsync()
    if (disposed || readGovernanceMetaReadOnly(topology.memoryRootDir).corrupt) {
      return {
        sessions: [],
        unreadColdCandidates: 0,
        closedStaleColdCount: 0,
        newlyCachedNonActionableColdCount: 0,
      }
    }
    const govMeta = syncEnabledGovernanceMeta()
    const paths = topology.ensureAgentScaffold(agentId)
    const dreamState = loadPersistedDreamingState(paths.dreamingStateFile)
    let lineage = loadSessionLineageLedger(topology.sessionLineageFile)
    if (loadGovernanceMeta(topology.memoryRootDir).lineageQuarantinedNeedsRebuild) {
      await ensureQuarantinedLineageRebuiltAsync()
      if (disposed || readGovernanceMetaReadOnly(topology.memoryRootDir).corrupt) {
        return {
          sessions: [],
          unreadColdCandidates: 0,
          closedStaleColdCount: 0,
          newlyCachedNonActionableColdCount: 0,
        }
      }
      lineage = loadSessionLineageLedger(topology.sessionLineageFile)
    }
    const defaultAgent = getDefaultAgentId()
    const nowMs = Date.now()
    const readDreamWatermark = (rawKey: string): number => {
      const clean = normalizeLineageSessionKey(rawKey)
      return Math.max(
        dreamState.sessions[clean]?.dreamedUpToSeq ?? 0,
        dreamState.sessions[rawKey]?.dreamedUpToSeq ?? 0,
        clean ? (dreamState.sessions[`s_${clean}`]?.dreamedUpToSeq ?? 0) : 0,
      )
    }
    const readDreamFailRec = (rawKey: string) => {
      const clean = normalizeLineageSessionKey(rawKey)
      return (
        dreamState.failedAttempts?.[clean] ??
        dreamState.failedAttempts?.[rawKey] ??
        (clean ? dreamState.failedAttempts?.[`s_${clean}`] : undefined)
      )
    }

    const collected: DreamSessionInput[] = []
    const seenSessionIds = new Set<string>()

    const tryBuildFromLiveSession = (session: Session): void => {
      if (isSubagentSession(session) || isSharedGroupSession(session)) return
      const rawSid = String(session.id)
      const cleanSid = normalizeLineageSessionKey(rawSid)
      if (!cleanSid || seenSessionIds.has(cleanSid) || hasPendingDeleteFlag(cleanSid)) return

      const mode = getSessionMode(session)
      if (mode !== 'write') return
      const liveDreamOwnership = resolveAgentOwnershipForSession(session)
      if (liveDreamOwnership.conflict || liveDreamOwnership.agentId !== agentId) return

      const events = readSessionEventsSafe(session)
      const currentSeq = Number(session.seq ?? events.at(-1)?.seq ?? 0)
      if (currentSeq <= 0) return

      const prevDreamed = readDreamWatermark(rawSid)
      seenSessionIds.add(cleanSid)
      if (currentSeq <= prevDreamed) return

      const liveLineageEntry = lookupLedgerEntry(lineage.sessions, rawSid)
      const liveLogMeta = extractSessionLogGovernanceMeta(
        events,
        Number(session.inheritedEventCount ?? 0),
      )
      if (liveLogMeta.isBtwSession || liveLineageEntry?.isBtwSession) return
      const liveTimeRanges = computeTimeWindowDisabledSeqRanges(events, govMeta.disabledTimeIntervals)
      const mergedDisabled = mergeDisabledRangeLists(
        liveLineageEntry?.disabledSeqRanges,
        mergeDisabledRangeLists(liveLogMeta.disabledSeqRanges, liveTimeRanges),
      )
      const liveExtractPreview = extractAuthenticIncrementalTurns({
        events,
        dreamedUpToSeq: prevDreamed,
        currentSeq,
        ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
      })
      if (liveExtractPreview.primaryTurns.length === 0 && liveExtractPreview.hasUnclosedOpenTurn) {
        return
      }
      if (respectBackoff) {
        const failRec = readDreamFailRec(rawSid)
        const actionableLiveCeiling = computeActionableClosedTurnSeq(liveExtractPreview, currentSeq)
        if (
          failRec &&
          failRec.lastFailedSeq >= actionableLiveCeiling &&
          (failRec.count >= 3 || nowMs < failRec.nextRetryAfter)
        ) {
          return
        }
      }

      collected.push({
        sessionId: cleanSid,
        currentSeq,
        isSoloSession: isHeartbeatSoloSession(events),
        ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
        events,
      })
    }

    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (agentsSvc) {
      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        tryBuildFromLiveSession(liveAgent.session)
      }
    }

    const sessionsSvc = (ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }).get(
      'sessions',
    )
    if (sessionsSvc) {
      for (const liveSession of sessionsSvc.list()) {
        tryBuildFromLiveSession(liveSession)
      }
    }

    // Managed cold session catch-up: inspect ONLY `.session-lineage.json` entries tracked while memory was enabled!
    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              observeSession?(
                id: SessionId,
              ): Promise<{ header: Session['header']; events: readonly SessionEvent[]; [Symbol.dispose]?: () => void }>
            }
          | undefined
      }
    ).get('sessionQuery')
    const persistenceSvc = (
      ctx as unknown as {
        get(k: 'sessionPersistence'):
          | { stat?(id: SessionId): Promise<unknown> }
          | undefined
      }
    ).get('sessionPersistence')

    let unreadColdCandidates = 0
    let closedStaleColdCount = 0
    let newlyCachedNonActionableColdCount = 0
    if (sessionQuerySvc?.observeSession) {
      const candidateColdEntries: { sid: string; entry: PersistedSessionLineageEntry }[] = []
      const seenColdCleanKeys = new Set<string>()
      for (const [rawEntryKey, entry] of Object.entries(lineage.sessions)) {
        const sid = normalizeLineageSessionKey(rawEntryKey)
        if (
          !sid ||
          seenSessionIds.has(sid) ||
          seenColdCleanKeys.has(sid) ||
          entry.origin === 'subagent' ||
          entry.pendingDelete ||
          entry.isGroupSession ||
          entry.isBtwSession ||
          entry.modeReason === 'group'
        ) {
          continue
        }
        // Pre-exclude unstarted pending-sync sessions BEFORE bounded scan budget accounting (`R6-P2-01`)!
        if (
          !entry.rootUserMessageId &&
          (entry.pendingModeSyncToLog === true || entry.pendingAgentSyncToLog === true)
        ) {
          continue
        }
        if (hasPendingDeleteFlag(sid)) continue
        const boundAgent = entry.agentId ?? defaultAgent
        if (boundAgent !== agentId) continue
        const mode = entry.mode ?? 'write'
        if (mode !== 'write') continue
        if ((entry.coldReadFailures ?? 0) >= 3) continue

        const prevDreamed = readDreamWatermark(sid)
        if (entry.lastKnownSeq !== undefined && entry.lastKnownSeq <= prevDreamed) {
          continue
        }
        if (
          entry.dreamCaughtUpSeq !== undefined &&
          entry.lastKnownSeq !== undefined &&
          entry.dreamCaughtUpSeq >= entry.lastKnownSeq &&
          entry.dreamCaughtUpSeq <= prevDreamed
        ) {
          continue
        }
        if (respectBackoff && entry.lastKnownSeq !== undefined) {
          const failRec = readDreamFailRec(sid)
          if (
            failRec &&
            failRec.lastFailedSeq >= entry.lastKnownSeq &&
            (failRec.count >= 3 || nowMs < failRec.nextRetryAfter)
          ) {
            continue
          }
        }
        // Pre-exclude known unclosed-only or backoff/breaker-blocked cold sessions at unchanged seq/updatedAt
        // BEFORE bounded loop accounting so 640+ unclosed or 40+ breaker-blocked sessions NEVER starve older ready sessions (`P2-03`)!
        const cachedSkip = nonActionableColdSkipCache.get(sid)
        if (cachedSkip) {
          const matchesLineage =
            entry.lastKnownSeq !== undefined
              ? cachedSkip.seq === entry.lastKnownSeq
              : entry.updatedAt !== undefined && cachedSkip.updatedAt === entry.updatedAt
          if (matchesLineage) {
            if (cachedSkip.reason === 'unclosed') {
              continue
            }
            if (cachedSkip.reason === 'backoff' && respectBackoff && nowMs < cachedSkip.retryAfterMs) {
              continue
            }
          } else if (entry.lastKnownSeq !== undefined || entry.updatedAt !== undefined) {
            nonActionableColdSkipCache.delete(sid)
          }
        }
        seenColdCleanKeys.add(sid)
        candidateColdEntries.push({ sid, entry })
      }

      // Sort oldest-to-newest so `slice(-maxSessions)` or bounded inspection processes recent sessions predictably
      candidateColdEntries.sort((a, b) => (a.entry.updatedAt ?? 0) - (b.entry.updatedAt ?? 0))
      const maxRealObserveBudget = Math.max(1, maxColdToInspect) + 2
      const maxTotalScanCeiling = Math.max(24, maxRealObserveBudget * 8)
      const maxHardLoopIterations = Math.max(512, maxTotalScanCeiling * 16)
      let realObservedCount = 0
      let totalScannedCount = 0
      let loopIterations = 0
      let addedColdCount = 0

      for (let i = candidateColdEntries.length - 1; i >= 0; i -= 1) {
        if (disposed) break
        if (
          addedColdCount >= maxColdToInspect ||
          realObservedCount >= maxRealObserveBudget ||
          totalScannedCount >= maxTotalScanCeiling ||
          loopIterations >= maxHardLoopIterations
        ) {
          unreadColdCandidates = i + 1
          break
        }
        const { sid: coldSid, entry: coldEntry } = candidateColdEntries[i]!
        loopIterations += 1
        totalScannedCount += 1
        // Skip unstarted sessions that have unsynced cold mode/agent changes waiting for resume (`UX4-P1-02`/`03`)!
        if (
          !coldEntry.rootUserMessageId &&
          (coldEntry.pendingModeSyncToLog === true || coldEntry.pendingAgentSyncToLog === true)
        ) {
          continue
        }
        try {
          let obs:
            | {
                header: Session['header']
                events: readonly SessionEvent[]
                [Symbol.dispose]?: () => void
              }
            | undefined
          let lastObserveErr: unknown
          for (const candidateColdId of buildSessionIdCandidates(coldSid)) {
            try {
              obs = await sessionQuerySvc.observeSession(candidateColdId as SessionId)
              break
            } catch (obsErr) {
              lastObserveErr = obsErr
              const code =
                typeof obsErr === 'object' && obsErr !== null && 'code' in obsErr
                  ? String((obsErr as { code?: unknown }).code)
                  : undefined
              if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
                continue
              }
              throw obsErr
            }
          }
          if (!obs) {
            throw lastObserveErr ?? new Error('SESSION_QUERY_SESSION_NOT_FOUND')
          }
          try {
            if (disposed) break
            if (obs.header?.origin === 'subagent') {
              removeSessionsFromLineageLedger(topology.sessionLineageFile, [coldSid])
              closedStaleColdCount += 1
              continue
            }
            const coldEvents = obs.events
            const coldInheritedCut = Number(
              (obs as { readonly inheritedEventCount?: unknown }).inheritedEventCount ?? 0,
            )
            const coldLogMeta = extractSessionLogGovernanceMeta(coldEvents, coldInheritedCut)
            const coldHasStartedTurns =
              Boolean(coldEntry.rootUserMessageId) ||
              Boolean(coldLogMeta.sawTurnStart) ||
              coldEvents.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')
            if (
              !coldHasStartedTurns &&
              (coldEntry.pendingModeSyncToLog === true || coldEntry.pendingAgentSyncToLog === true)
            ) {
              continue
            }
            if (obs.header?.isSeeded || coldLogMeta.isBtwSession) {
              const preserveIncognito =
                coldLogMeta.mode === 'incognito' || coldEntry.mode === 'incognito'
              upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
                mode: preserveIncognito ? 'incognito' : 'readonly',
                modeReason: preserveIncognito
                  ? (coldLogMeta.modeReason ?? coldEntry.modeReason ?? 'user')
                  : 'fork_readonly',
                ...(obs.header?.isSeeded ? { isSeededFork: true } : {}),
                ...(coldLogMeta.isBtwSession ? { isBtwSession: true } : {}),
                ...(coldLogMeta.isPromotedBtwSession ? { isPromotedBtw: true } : {}),
              })
              closedStaleColdCount += 1
              continue
            }
            if (
              coldLogMeta.isGroupSession ||
              isGroupHeaderOrEvents(obs.header as { origin?: string } | undefined, coldEvents)
            ) {
              upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
                mode: coldLogMeta.mode === 'incognito' ? 'incognito' : 'readonly',
                modeReason:
                  coldLogMeta.mode === 'incognito' ? (coldLogMeta.modeReason ?? 'user') : 'group',
                isGroupSession: true,
              })
              closedStaleColdCount += 1
              continue
            }
            const coldSeq = Number(coldEvents.at(-1)?.seq ?? 0)
            if (coldSeq <= 0) {
              upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
                lastKnownSeq: 0,
                dreamCaughtUpSeq: 0,
                coldReadFailures: 0,
              })
              closedStaleColdCount += 1
              continue
            }

            const pendingColdAgent =
              !coldHasStartedTurns && coldEntry.pendingAgentSyncToLog === true
                ? coldEntry.agentId
                : undefined
            const pendingColdMode =
              !coldHasStartedTurns && coldEntry.pendingModeSyncToLog === true
                ? coldEntry.mode
                : undefined
            const coldMemAgent = pendingColdAgent ?? coldLogMeta.agentId ?? coldEntry.agentId
            const coldProfileAgent = coldLogMeta.profileAgentId
            if (coldMemAgent && coldProfileAgent && coldMemAgent !== coldProfileAgent) {
              continue
            }
            const coldAgent = coldMemAgent ?? coldProfileAgent
            const coldMode = pendingColdMode ?? coldLogMeta.mode ?? coldEntry.mode

            if ((coldAgent ?? defaultAgent) !== agentId) {
              if (coldAgent && coldAgent !== coldEntry.agentId && !pendingColdAgent) {
                upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
                  agentId: coldAgent,
                })
                closedStaleColdCount += 1
              }
              continue
            }
            const effectiveMode = coldMode ?? 'write'
            if (effectiveMode !== 'write') {
              if (effectiveMode !== coldEntry.mode && !pendingColdMode) {
                upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
                  mode: effectiveMode,
                  ...(coldLogMeta.modeReason ? { modeReason: coldLogMeta.modeReason } : {}),
                })
                closedStaleColdCount += 1
              }
              continue
            }

            const prevDreamed = readDreamWatermark(coldSid)
            if (coldSeq <= prevDreamed) {
              upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
                origin: 'foreground',
                agentId: coldAgent ?? defaultAgent,
                mode: 'write',
                lastKnownSeq: coldSeq,
                dreamCaughtUpSeq: coldSeq,
                coldReadFailures: 0,
              })
              closedStaleColdCount += 1
              continue
            }

            const coldTimeRanges = computeTimeWindowDisabledSeqRanges(
              coldEvents,
              govMeta.disabledTimeIntervals,
            )
            const mergedColdDisabled = mergeDisabledRangeLists(
              coldEntry.disabledSeqRanges,
              mergeDisabledRangeLists(coldLogMeta.disabledSeqRanges, coldTimeRanges),
            )
            // Never let a crashed/unclosed or backoff-blocked cold session consume our cold scan budget and starve older ready sessions (`P2-03`)!
            const coldExtractPreview = extractAuthenticIncrementalTurns({
              events: coldEvents,
              dreamedUpToSeq: prevDreamed,
              currentSeq: coldSeq,
              ...(mergedColdDisabled.length > 0 ? { disabledSeqRanges: mergedColdDisabled } : {}),
            })
            if (coldExtractPreview.primaryTurns.length === 0 && coldExtractPreview.hasUnclosedOpenTurn) {
              nonActionableColdSkipCache.set(coldSid, {
                seq: coldEntry.lastKnownSeq ?? coldSeq,
                ...(coldEntry.updatedAt === undefined ? {} : { updatedAt: coldEntry.updatedAt }),
                reason: 'unclosed',
                retryAfterMs: Number.POSITIVE_INFINITY,
              })
              newlyCachedNonActionableColdCount += 1
              totalScannedCount = Math.max(0, totalScannedCount - 1)
              continue
            }
            if (respectBackoff) {
              const failRec = readDreamFailRec(coldSid)
              const actionableColdCeiling = computeActionableClosedTurnSeq(coldExtractPreview, coldSeq)
              if (
                failRec &&
                failRec.lastFailedSeq >= actionableColdCeiling &&
                (failRec.count >= 3 || nowMs < failRec.nextRetryAfter)
              ) {
                nonActionableColdSkipCache.set(coldSid, {
                  seq: coldEntry.lastKnownSeq ?? coldSeq,
                  ...(coldEntry.updatedAt === undefined ? {} : { updatedAt: coldEntry.updatedAt }),
                  reason: 'backoff',
                  retryAfterMs: failRec.count >= 3 ? Number.POSITIVE_INFINITY : failRec.nextRetryAfter,
                })
                newlyCachedNonActionableColdCount += 1
                totalScannedCount = Math.max(0, totalScannedCount - 1)
                continue
              }
            }
            nonActionableColdSkipCache.delete(coldSid)

            realObservedCount += 1
            collected.unshift({
              sessionId: coldSid,
              currentSeq: coldSeq,
              isSoloSession: isHeartbeatSoloSession(coldEvents),
              ...(mergedColdDisabled.length > 0 ? { disabledSeqRanges: mergedColdDisabled } : {}),
              events: coldEvents,
            })
            addedColdCount += 1
          } finally {
            obs[Symbol.dispose]?.()
          }
        } catch {
          // Never mutate lineage ledger after plugin disposal (`P2-04`)!
          if (disposed) break
          // Blank unpersisted or externally deleted cold session (`R3-P2-03`): prune ONLY if absent across
          // ALL normalized & `s_`-prefixed persistence IDs (never mis-prune `s_`-prefixed sessions, `UX4-P1-02`/`03`)!
          let existsOnDisk = true
          if (typeof persistenceSvc?.stat === 'function') {
            existsOnDisk = false
            for (const candidateColdId of buildSessionIdCandidates(coldSid)) {
              try {
                const st = await persistenceSvc.stat(candidateColdId as SessionId)
                if (st !== undefined && st !== null) {
                  existsOnDisk = true
                  break
                }
              } catch {
                // Try next candidate ID
              }
            }
          }
          if (disposed) break
          const nextFailures = (coldEntry.coldReadFailures ?? 0) + 1
          if (!existsOnDisk || nextFailures >= 3) {
            removeSessionsFromLineageLedger(topology.sessionLineageFile, [coldSid])
          } else {
            upsertSessionLineageEntry(topology.sessionLineageFile, coldSid, {
              coldReadFailures: nextFailures,
            })
          }
          closedStaleColdCount += 1
        }
      }
    }

    return {
      sessions: collected,
      unreadColdCandidates,
      closedStaleColdCount,
      newlyCachedNonActionableColdCount,
    }
  }

  /**
   * Pure synchronous local pre-check for startup catch-up (`M2`, `P2-01`, `P2-03`):
   * inspects leftover cold sessions in `.session-lineage.json` against `dreaming_state.json`
   * WITHOUT creating scaffolds, reading cold session logs, enqueuing tasks, or clobbering active debounce timers.
   */
  const inspectColdBootDreamCandidates = (
    rawAgentId: string,
  ): { readonly hasImmediate: boolean; readonly nextRetryAtMs?: number } => {
    if (disposed || !isMemoryEnabled()) return { hasImmediate: false }
    const agentId = assertSafeAgentSlug(rawAgentId)
    // Never interrupt an active foreground turn or override a fresh 30-min debounce timer started after boot (`P2-01`)
    if (idleDreamTimers.has(agentId) || hasActiveOpenTurnForAgent(agentId)) {
      return { hasImmediate: false }
    }
    if (loadGovernanceMeta(topology.memoryRootDir).lineageQuarantinedNeedsRebuild) {
      return { hasImmediate: true }
    }
    const paths = topology.forAgent(agentId)
    const dreamState = loadPersistedDreamingState(paths.dreamingStateFile)
    const nowMs = Date.now()
    const defaultAgent = getDefaultAgentId()
    let earliestRetryAtMs: number | undefined

    const lineage = loadSessionLineageLedger(topology.sessionLineageFile)
    for (const [sid, entry] of Object.entries(lineage.sessions)) {
      if (
        sessionsTouchedSinceBoot.has(sid) ||
        entry.origin === 'subagent' ||
        entry.pendingDelete ||
        entry.isGroupSession ||
        entry.isBtwSession ||
        entry.modeReason === 'group' ||
        hasPendingDeleteFlag(sid)
      ) {
        continue
      }
      if ((entry.agentId ?? defaultAgent) !== agentId) continue
      if ((entry.mode ?? 'write') !== 'write') continue
      if ((entry.coldReadFailures ?? 0) >= 3) continue
      const prevDreamed = dreamState.sessions[sid]?.dreamedUpToSeq ?? 0
      if (entry.lastKnownSeq !== undefined && entry.lastKnownSeq <= prevDreamed) continue
      if (
        entry.dreamCaughtUpSeq !== undefined &&
        entry.lastKnownSeq !== undefined &&
        entry.dreamCaughtUpSeq >= entry.lastKnownSeq &&
        entry.dreamCaughtUpSeq <= prevDreamed
      ) {
        continue
      }
      if (entry.lastKnownSeq !== undefined) {
        const failRec = dreamState.failedAttempts?.[sid]
        if (failRec && failRec.lastFailedSeq >= entry.lastKnownSeq) {
          if (failRec.count >= 3) continue
          if (nowMs < failRec.nextRetryAfter) {
            if (earliestRetryAtMs === undefined || failRec.nextRetryAfter < earliestRetryAtMs) {
              earliestRetryAtMs = failRec.nextRetryAfter
            }
            continue
          }
        }
      }
      const cachedSkip = nonActionableColdSkipCache.get(sid)
      if (cachedSkip) {
        const matchesLineage =
          entry.lastKnownSeq !== undefined
            ? cachedSkip.seq === entry.lastKnownSeq
            : entry.updatedAt !== undefined && cachedSkip.updatedAt === entry.updatedAt
        if (matchesLineage) {
          if (cachedSkip.reason === 'unclosed') continue
          if (cachedSkip.reason === 'backoff' && nowMs < cachedSkip.retryAfterMs) {
            if (
              Number.isFinite(cachedSkip.retryAfterMs) &&
              (earliestRetryAtMs === undefined || cachedSkip.retryAfterMs < earliestRetryAtMs)
            ) {
              earliestRetryAtMs = cachedSkip.retryAfterMs
            }
            continue
          }
        }
      }
      return { hasImmediate: true }
    }

    return earliestRetryAtMs !== undefined
      ? { hasImmediate: false, nextRetryAtMs: earliestRetryAtMs }
      : { hasImmediate: false }
  }

  /**
   * Run expired-invalidated archiving at most once per local journal day per agent (`M2`),
   * strictly refusing to overwrite `dreaming_state.json` on transient I/O errors (`P1-01`),
   * checking both `invalid_at:` and legacy `[已失效]` markers (`P2-09`), and respecting disable cancellation (`P2-08`).
   */
  const maybeScheduleDailyExpiredArchiveQuietly = (rawAgentId: string): void => {
    if (disposed || !isMemoryEnabled()) return
    const agentId = assertSafeAgentSlug(rawAgentId)
    const todayDate = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    const dayKey = `${agentId}:${todayDate}`
    if (dailyArchivedAgents.has(dayKey)) return

    const paths = topology.forAgent(agentId)
    if (!existsSync(paths.itemsDir)) {
      dailyArchivedAgents.add(dayKey)
      return
    }
    const dreamRead = loadPersistedDreamingStateForWrite(paths.dreamingStateFile)
    if (!dreamRead.ok) {
      // Transient read error (e.g. Windows EBUSY): do NOT overwrite existing state or mark day complete
      return
    }
    if (dreamRead.state.lastArchiveDate === todayDate) {
      dailyArchivedAgents.add(dayKey)
      return
    }

    const hasAnyInvalidatedTag = Object.values(paths.itemFiles).some(filePath => {
      if (!existsSync(filePath)) return false
      try {
        const text = readFileWithShaReadOnly(filePath).content
        return text.includes('invalid_at:') || text.includes('[已失效]')
      } catch {
        return false
      }
    })
    dailyArchivedAgents.add(dayKey)
    if (!hasAnyInvalidatedTag) {
      if (dreamRead.existed) {
        try {
          writeJsonAtomicSync(
            paths.dreamingStateFile,
            withArchiveDatePreservingOutcome(dreamRead.state, todayDate),
          )
        } catch {
          // Best-effort daily marker
        }
      }
      return
    }

    void archiveExpiredItemsInternal({ agentId, todayDate, backgroundAuto: true }).catch(err => {
      if (err instanceof TaskCancelledError || err instanceof SchedulerDisposedError) return
      reportError(`memory:daily-archive:${agentId}`, err)
    })
  }

  const scheduleIdleDreaming = (
    agentId: string,
    delayMs?: number,
    isContinuation = false,
  ): void => {
    if (
      disposed ||
      !isMemoryEnabled() ||
      !isAutoDreamOnIdleEnabled()
    ) {
      return
    }
    const coreInfra = getCoreInfra()
    if (
      !coreInfra ||
      (typeof coreInfra.resolveModelSlot === 'function' && !coreInfra.resolveModelSlot('organizer'))
    ) {
      return
    }
    if (coreInfra.isDailyBudgetExceeded()) return

    if (!isContinuation) {
      continuationRoundsByAgent.delete(agentId)
    }
    markPendingIdleDream(agentId)

    const prev = idleDreamTimers.get(agentId)
    if (prev !== undefined) clearTimeout(prev)

    const effectiveDelayMs = delayMs ?? getIdleDreamDelayMs()
    const timer = setTimeout(() => {
      idleDreamTimers.delete(agentId)
      if (
        disposed ||
        !isMemoryEnabled() ||
        !isAutoDreamOnIdleEnabled()
      ) {
        pendingIdleDreamGenByAgent.delete(agentId)
        return
      }
      // Never start background idle Dreaming while this partner has a foreground turn actively streaming;
      // keep `pendingIdleDreamGenByAgent` set so `turn/end` / session disposal reschedules cleanly!
      if (hasActiveOpenTurnForAgent(agentId)) return
      if (getCoreInfra()?.isDailyBudgetExceeded()) {
        pendingIdleDreamGenByAgent.delete(agentId)
        return
      }
      void runDreamingInternal({ agentId, backgroundAuto: true }).catch(() => {
        // Handled via attachTaskErrorReporter / daily-budget guard
      })
    }, Math.max(250, effectiveDelayMs))
    timer.unref?.()
    idleDreamTimers.set(agentId, timer)
  }
  scheduleIdleDreamingHook = scheduleIdleDreaming

  const resolveAgentPrimaryModelFallback = (agentId: string): ModelRouteConfig | null => {
    const profileModel = getAgentProfileSvc()?.getProfile?.(agentId)?.primaryModel
    if (profileModel?.provider?.trim() && profileModel?.model?.trim()) {
      return {
        provider: profileModel.provider.trim(),
        model: profileModel.model.trim(),
      }
    }
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (agentsSvc) {
      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        const liveOwnership = resolveAgentOwnershipForSession(liveAgent.session)
        if (liveOwnership.conflict || liveOwnership.agentId !== agentId) continue
        const maybeModel = (
          liveAgent as unknown as {
            model?: {
              current?: () => { provider?: string; model?: string } | undefined
              provider?: string
              model?: string
            }
          }
        ).model
        const currentSel =
          typeof maybeModel?.current === 'function' ? maybeModel.current() : maybeModel
        if (currentSel?.provider && currentSel?.model) {
          return { provider: currentSel.provider, model: currentSel.model }
        }
      }
    }
    const defaultModelSvc = (
      ctx as unknown as { get(k: 'agentDefaultModel'): { currentSelection?: () => { provider?: string; model?: string } } | undefined }
    ).get('agentDefaultModel')
    const sel = defaultModelSvc?.currentSelection?.()
    if (sel?.provider && sel?.model) {
      return { provider: sel.provider, model: sel.model }
    }
    return null
  }

  const makeEmptyDreamResult = (): RunDreamingResult => ({
    processedSessions: 0,
    addedCount: 0,
    supersededCount: 0,
    proofIncrementedCount: 0,
    promotedCount: 0,
    archivedExpiredCount: 0,
    journalAppendedCount: 0,
    growthProposalsCount: 0,
    blockedByTombstoneCount: 0,
    skippedSecondaryOnlySessions: 0,
    skippedTrivialGreetingSessions: 0,
    stoppedByTokenBudget: false,
    consumedTokens: 0,
    droppedInvalidOpCount: 0,
    failedParseCount: 0,
    remainingBacklogSessions: 0,
    affectedItemIds: [],
  })

  const runDreamingInternal = async (
    opts?: Parameters<ApsisMemoryService['runDreaming']>[0] & {
      readonly backgroundAuto?: boolean
      readonly enforceDailyBudget?: boolean
      readonly enforceMemoryEnabled?: boolean
      readonly isBudgetRemainder?: boolean
    },
  ): Promise<RunDreamingResult> => {
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const isExplicitCallerSessions = opts?.sessions !== undefined
    const isBackgroundAuto = Boolean(opts?.backgroundAuto)
    const mustEnforceDailyBudget = isBackgroundAuto || Boolean(opts?.enforceDailyBudget)
    const mustEnforceEnabled = !isExplicitCallerSessions || Boolean(opts?.enforceMemoryEnabled)

    // Hard `enabled`, governance corruption & disposal switch guard (`R2-P1-02`, `R5-P1-05`, `R6-P1-03`):
    // NEVER consolidate host/historical sessions while disabled, disposed, or when `.governance-meta.json` is corrupt!
    if (
      disposed ||
      (mustEnforceEnabled && !isMemoryEnabled()) ||
      readGovernanceMetaReadOnly(topology.memoryRootDir).corrupt
    ) {
      cancelAllIdleDreamTimers()
      return makeEmptyDreamResult()
    }

    const coreInfra = getCoreInfra()
    if (mustEnforceDailyBudget && coreInfra?.isDailyBudgetExceeded()) {
      traceLogger.record({
        kind: 'dreaming',
        agentId,
        action: 'run_dreaming',
        outcome: 'stopped_by_daily_budget',
      })
      return makeEmptyDreamResult()
    }

    const capturedPendingGen = pendingIdleDreamGenByAgent.get(agentId) ?? 0
    const maxPerRun = opts?.maxSessionsPerRun ?? (config.maxDreamSessionsPerRun ?? 3)
    // Share ONE failure-backoff policy between session collection and Dreaming execution for ALL managed
    // (non-explicit-session) runs — both background auto and manual — so breaker-blocked cold sessions
    // never consume collection slots and starve older eligible sessions (`P2-03`).
    const shouldRespectFailureBackoff = !isExplicitCallerSessions
    const collectedInfo = opts?.sessions
      ? {
          sessions: opts.sessions.filter(
            s => !isGroupHeaderOrEvents(undefined, s.events ?? []) && !isSharedGroupSession(s.sessionId),
          ),
          unreadColdCandidates: 0,
          closedStaleColdCount: 0,
          newlyCachedNonActionableColdCount: 0,
        }
      : await collectDreamSessionsForAgentAsync(agentId, maxPerRun, shouldRespectFailureBackoff)
    if (
      disposed ||
      (mustEnforceEnabled && !isMemoryEnabled()) ||
      (isBackgroundAuto && !isAutoDreamOnIdleEnabled()) ||
      readGovernanceMetaReadOnly(topology.memoryRootDir).corrupt
    ) {
      return makeEmptyDreamResult()
    }
    const sessions = collectedInfo.sessions
    const knownVocatives = getKnownVocativeList()
    const rolloverHour = readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4)
    const todayDate = computeJournalDate(Date.now(), rolloverHour)
    const archiveDayKey = `${agentId}:${todayDate}`
    const preDreamState = loadPersistedDreamingState(topology.forAgent(agentId).dreamingStateFile)
    const needsDailyArchiveToday =
      !dailyArchivedAgents.has(archiveDayKey) && preDreamState.lastArchiveDate !== todayDate

    let isZeroLlmAutoSkipPass = false
    if (isBackgroundAuto) {
      const actionability = previewDreamingActionability({
        sessions,
        persistedState: preDreamState,
        maxSessionsPerRun: maxPerRun,
        respectFailureBackoff: shouldRespectFailureBackoff,
        skipTrivialGreetingSessions: true,
        knownVocatives,
      })

      // M2 Zero-Noise Fast-Path: when background auto finds ZERO actionable sessions,
      // return quietly WITHOUT enqueuing into scheduler, flashing state, or writing empty trace entries!
      if (
        actionability.llmRequiredSessions === 0 &&
        actionability.zeroLlmWatermarkSessions === 0
      ) {
        if (
          capturedPendingGen > 0 &&
          (pendingIdleDreamGenByAgent.get(agentId) ?? 0) <= capturedPendingGen
        ) {
          pendingIdleDreamGenByAgent.delete(agentId)
        }
        maybeScheduleDailyExpiredArchiveQuietly(agentId)
        const madeColdSweepProgress =
          collectedInfo.closedStaleColdCount > 0 ||
          collectedInfo.newlyCachedNonActionableColdCount > 0
        if (
          !disposed &&
          !isExplicitCallerSessions &&
          collectedInfo.unreadColdCandidates > 0 &&
          madeColdSweepProgress &&
          isMemoryEnabled()
        ) {
          const round = (continuationRoundsByAgent.get(agentId) ?? 0) + 1
          continuationRoundsByAgent.set(agentId, round)
          const nextDelay = Math.min(60_000, 5_000 * Math.pow(2, Math.min(4, round - 1)))
          scheduleIdleDreaming(agentId, nextDelay, true)
        } else {
          continuationRoundsByAgent.delete(agentId)
          maybeReschedulePendingIdleDream(agentId)
        }
        return {
          ...makeEmptyDreamResult(),
          remainingBacklogSessions: collectedInfo.unreadColdCandidates,
        }
      }

      if (actionability.llmRequiredSessions === 0 && actionability.zeroLlmWatermarkSessions > 0) {
        isZeroLlmAutoSkipPass = true
      }
    }

    const resolvedOrganizerSlot =
      typeof coreInfra?.resolveModelSlot === 'function'
        ? coreInfra.resolveModelSlot('organizer')
        : null
    let actualOrganizerRoute: {
      readonly provider: string
      readonly model: string
      readonly source?: string
    } | null = null

    const defaultInvokeLlm = async (call: DreamingLlmCallInput): Promise<DreamingLlmCallOutput> => {
      if (!coreInfra) {
        throw new Error('[apsis-memory] `@apsis-ai/core-infra` is required for LLM Dreaming execution.')
      }
      const slotTarget =
        call.role === 'self_cognition' && call.explicitRoute
          ? call.explicitRoute
          : ('organizer' as const)
      const res = await coreInfra.invokeAuxiliaryModel({
        category: call.category,
        slot: slotTarget,
        scopeKey: `agent:${agentId}`,
        system: call.system,
        prompt: call.prompt,
        temperature: call.role === 'self_cognition' ? 0.3 : 0.1,
        bypassDailyBudget: !mustEnforceDailyBudget,
        ...(call.signal ? { signal: call.signal } : {}),
      })
      if (call.role === 'organizer' && res.route?.provider && res.route?.model) {
        actualOrganizerRoute = {
          provider: res.route.provider,
          model: res.route.model,
          ...(res.route.source ? { source: res.route.source } : {}),
        }
      }
      return {
        text: res.text,
        ...(res.usage?.totalTokens === undefined ? {} : { totalTokens: res.usage.totalTokens }),
      }
    }

    const govSnapshotAtEnqueue = readGovernanceMetaReadOnly(topology.memoryRootDir)
    const govIntervalsSigAtEnqueue = JSON.stringify(
      govSnapshotAtEnqueue.meta.disabledTimeIntervals ?? [],
    )
    const assertGovernanceIntactForDreaming = (): void => {
      const curGov = readGovernanceMetaReadOnly(topology.memoryRootDir)
      if (curGov.corrupt) {
        throw new TaskCancelledError('Governance metadata became malformed during Dreaming')
      }
      if (JSON.stringify(curGov.meta.disabledTimeIntervals ?? []) !== govIntervalsSigAtEnqueue) {
        throw new TaskCancelledError('Governance disabledTimeIntervals changed while Dreaming was queued')
      }
    }

    const rawInvokeFn = opts?.customInvokeLlm ?? defaultInvokeLlm
    const invokeFn = async (call: DreamingLlmCallInput): Promise<DreamingLlmCallOutput> => {
      if (disposed) {
        throw new SchedulerDisposedError()
      }
      if (mustEnforceEnabled && !isMemoryEnabled()) {
        throw new TaskCancelledError('Memory disabled during Dreaming')
      }
      assertGovernanceIntactForDreaming()
      return rawInvokeFn(call)
    }
    const selfModelCfg = readVolatile<SelfModelSelectionRef>(config.selfCognitionModel, {
      mode: 'follow_agent_primary',
      provider: '',
      model: '',
    })
    const primaryRoute = opts?.agentPrimaryModel ?? resolveAgentPrimaryModelFallback(agentId)

    const executeCore = async (
      signal?: AbortSignal,
      commitSync?: <R>(fn: () => R extends PromiseLike<unknown> ? never : R) => R,
    ): Promise<RunDreamingResult> => {
      const govAtStart = readGovernanceMetaReadOnly(topology.memoryRootDir)
      const govChangedWhileQueued =
        govAtStart.corrupt ||
        JSON.stringify(govAtStart.meta.disabledTimeIntervals ?? []) !== govIntervalsSigAtEnqueue
      if (
        disposed ||
        (mustEnforceEnabled && !isMemoryEnabled()) ||
        (isBackgroundAuto && !isAutoDreamOnIdleEnabled()) ||
        govChangedWhileQueued
      ) {
        if (!disposed) {
          const resetSt = ensureAgentState(agentId)
          resetSt.dreaming = {
            state: 'idle',
            ...carryLastDreamingOutcome(resetSt.dreaming),
          }
          emitChange()
        }
        return makeEmptyDreamResult()
      }
      // Re-check active foreground turns at ACTUAL queued task execution time so a queued auto-Dreaming
      // task never runs concurrently with a newly started turn; keep pending so `turn/end` reschedules!
      if (isBackgroundAuto && hasActiveOpenTurnForAgent(agentId)) {
        if (!pendingIdleDreamGenByAgent.has(agentId)) {
          markPendingIdleDream(agentId)
        }
        const resetSt = ensureAgentState(agentId)
        resetSt.dreaming = {
          state: 'idle',
          ...carryLastDreamingOutcome(resetSt.dreaming),
        }
        emitChange()
        return makeEmptyDreamResult()
      }
      // If newer write turns arrived while this background auto task waited in the scheduler queue,
      // yield quietly so the fresh idle debounce timer consolidates all turns in a single batch (`P2-02`)!
      if (
        isBackgroundAuto &&
        capturedPendingGen > 0 &&
        (pendingIdleDreamGenByAgent.get(agentId) ?? 0) > capturedPendingGen
      ) {
        if (!disposed) {
          const resetSt = ensureAgentState(agentId)
          if (resetSt.dreaming.state !== 'idle') {
            resetSt.dreaming = {
              state: 'idle',
              ...carryLastDreamingOutcome(resetSt.dreaming),
            }
            emitChange()
          }
        }
        return makeEmptyDreamResult()
      }
      // Only clear pending idle work if NO newer write session finished after this task collected its snapshot (`P2-1`)!
      if (
        capturedPendingGen > 0 &&
        (pendingIdleDreamGenByAgent.get(agentId) ?? 0) <= capturedPendingGen
      ) {
        pendingIdleDreamGenByAgent.delete(agentId)
      }

      const safeCommitSync: typeof commitSync = commitSync
        ? fn =>
            commitSync(() => {
              if (disposed) {
                throw new SchedulerDisposedError()
              }
              if (mustEnforceEnabled && !isMemoryEnabled()) {
                throw new TaskCancelledError('Memory disabled before Dreaming commit')
              }
              return fn()
            })
        : fn => {
            if (disposed) {
              throw new SchedulerDisposedError()
            }
            if (mustEnforceEnabled && !isMemoryEnabled()) {
              throw new TaskCancelledError('Memory disabled before Dreaming commit')
            }
            return fn()
          }

      const st = ensureAgentState(agentId)
      const prevOutcome = carryLastDreamingOutcome(st.dreaming)
      if (!isZeroLlmAutoSkipPass) {
        st.dreaming = {
          state: 'running',
          progress: { done: 0, total: sessions.length, phase: 'starting' },
          ...prevOutcome,
        }
        bumpAgentRevision(agentId)
        emitChange()
      }

      const dreamStartMs = performance.now()
      try {
        const res = await runIncrementalDreaming({
          agentId,
          topology,
          cas,
          sessions,
          invokeLlm: invokeFn,
          respectFailureBackoff: shouldRespectFailureBackoff,
          skipTrivialGreetingSessions: isBackgroundAuto,
          knownVocatives,
          skipExpiredArchive: isBackgroundAuto && !needsDailyArchiveToday,
          async findRelevantItemIds(queryText) {
            const out = await getWorkerForAgent(agentId).searchHybrid({
              query: queryText,
              includeShared: isSharePublicFactsEnabled(),
              limit: 24,
              maxTokens: 4_000,
              minCoverage: 0.2,
              minVectorSimilarity: 0.45,
              knownVocatives,
              allowDownloadWait: false,
              timeoutMs: 1_500,
            })
            return out.hits.map(h => h.itemId)
          },
          selfCognitionModel: selfModelCfg,
          agentPrimaryModel: primaryRoute,
          ...(() => {
            const profileSvc = getAgentProfileSvc()
            const profileRec = profileSvc?.getProfile?.(agentId)
            const resolvedPersona =
              opts?.agentPersonaPrompt ?? readStrictAgentPersonaPrompt(agentId)
            // Note: NEVER stamp live global User Persona onto Dreaming batches — `dreaming.ts` reads
            // each session's own `plugin:apsis-agent-profile/frozen-user-persona` record (anonymous if absent).
            return {
              ...(resolvedPersona ? { agentPersonaPrompt: resolvedPersona } : {}),
              ...(profileRec?.displayName ? { agentDisplayName: profileRec.displayName } : {}),
              ...(profileRec?.bio ? { agentBio: profileRec.bio } : {}),
            }
          })(),
          sharePublicFacts: isSharePublicFactsEnabled(),
          isSharePublicFactsEnabled,
          journalRolloverHour: rolloverHour,
          maxSessionsPerRun: maxPerRun,
          maxTokensPerRun: opts?.maxTokensPerRun ?? (config.maxDreamTokensPerRun ?? 24_000),
          ...(opts?.isBudgetRemainder ? { isBudgetRemainder: true } : {}),
          archiveInvalidatedAfterDays: readVolatile(config.archiveInvalidatedAfterDays, 30),
          ...(signal ? { signal } : {}),
          commitSync: safeCommitSync,
          onProgress(done, total, phase) {
            if (disposed || isZeroLlmAutoSkipPass) return
            st.dreaming = {
              state: 'running',
              progress: { done, total, phase },
              ...prevOutcome,
            }
            emitChange()
          },
        })

        if (!isBackgroundAuto || needsDailyArchiveToday) {
          dailyArchivedAgents.add(archiveDayKey)
        }

        // Refresh FTS5 + Vector index immediately after atomic disk commit using hash-preserving reads
        // so no-op Dreaming never swallows pending external edits to `shared/facts.md` (`R5-P2-04`)!
        // Isolate post-commit index refresh errors so committed Dreaming outcome/status never rolls back (`P2-06`).
        if (!disposed) {
          if (!isZeroLlmAutoSkipPass || res.processedSessions > 0 || (res.archivedExpiredCount ?? 0) > 0) {
            await reconcileAgentIndex(agentId, false, false, true).catch(err => {
              reportError(`memory:reconcile-after-dream:${agentId}`, err)
            })
          }
          if (res.sharedFactsMutated) {
            await broadcastSharedFactsMutation(agentId)
          }
        }
        if (res.processedSessions > 0 || (res.archivedExpiredCount ?? 0) > 0) {
          frozenPromptCache.clear()
        }

        const totalRemainingBacklog =
          (res.remainingBacklogSessions ?? 0) + collectedInfo.unreadColdCandidates

        const isSilentNoOpAutoRun =
          isBackgroundAuto &&
          res.processedSessions === 0 &&
          res.consumedTokens === 0 &&
          (res.failedParseCount ?? 0) === 0 &&
          !res.stoppedByTokenBudget

        if (!isSilentNoOpAutoRun) {
          const effectiveOrgRoute = actualOrganizerRoute ?? resolvedOrganizerSlot
          const organizerModelLabel = effectiveOrgRoute
            ? `${effectiveOrgRoute.provider}/${effectiveOrgRoute.model}`
            : null
          const affectedIds = res.affectedItemIds ?? []
          traceLogger.record({
            kind: 'dreaming',
            agentId,
            action: 'run_dreaming',
            outcome: res.stoppedByTokenBudget ? 'stopped_by_budget' : 'completed',
            elapsedMs: performance.now() - dreamStartMs,
            details: {
              ...(organizerModelLabel ? { organizerModel: organizerModelLabel } : {}),
              ...(effectiveOrgRoute?.source
                ? { organizerModelSource: effectiveOrgRoute.source }
                : {}),
              candidateSessionIds: sessions.map(s => s.sessionId),
              processedSessions: res.processedSessions,
              skippedSecondaryOnlySessions: res.skippedSecondaryOnlySessions,
              skippedTrivialGreetingSessions: res.skippedTrivialGreetingSessions ?? 0,
              addedCount: res.addedCount,
              supersededCount: res.supersededCount,
              proofIncrementedCount: res.proofIncrementedCount,
              promotedCount: res.promotedCount,
              journalAppendedCount: res.journalAppendedCount,
              growthProposalsCount: res.growthProposalsCount,
              blockedByTombstoneCount: res.blockedByTombstoneCount,
              droppedInvalidOpCount: res.droppedInvalidOpCount ?? 0,
              failedParseCount: res.failedParseCount ?? 0,
              consumedTokens: res.consumedTokens,
              remainingBacklogSessions: totalRemainingBacklog,
              affectedItemIds: affectedIds,
              ...(affectedIds.length > 32
                ? {
                    affectedItemIdsTotal: affectedIds.length,
                    affectedItemIdsTruncated: true,
                  }
                : {}),
            },
          })
        }

        const updatedItemsCount =
          res.addedCount +
          res.supersededCount +
          res.proofIncrementedCount +
          res.journalAppendedCount +
          res.growthProposalsCount

        if (!isZeroLlmAutoSkipPass || res.processedSessions > 0) {
          const doneSt = bumpAgentRevision(agentId)
          doneSt.dreaming =
            res.processedSessions > 0
              ? {
                  state: 'idle',
                  lastCompletedAt: res.completedAt ?? Date.now(),
                  processedSessions: res.processedSessions,
                  updatedItemsCount,
                }
              : {
                  state: 'idle',
                  ...prevOutcome,
                }
          if (!disposed) {
            emitChange()
          }
        }

        // Self-schedule continuation pass with stepped backoff (`5s -> 10s -> 20s -> 40s -> 60s`) ONLY when backlog remains AND progress was made (`R2-P1-03`, `R3-P2-03`, `P2-03`)!
        const madeProgress =
          res.processedSessions > 0 ||
          res.skippedSecondaryOnlySessions > 0 ||
          (res.skippedTrivialGreetingSessions ?? 0) > 0 ||
          collectedInfo.closedStaleColdCount > 0 ||
          collectedInfo.newlyCachedNonActionableColdCount > 0
        if (
          !disposed &&
          !isExplicitCallerSessions &&
          totalRemainingBacklog > 0 &&
          madeProgress &&
          isMemoryEnabled()
        ) {
          const round = (continuationRoundsByAgent.get(agentId) ?? 0) + 1
          continuationRoundsByAgent.set(agentId, round)
          const nextDelay = Math.min(60_000, 5_000 * Math.pow(2, Math.min(4, round - 1)))
          scheduleIdleDreaming(agentId, nextDelay, true)
        } else {
          continuationRoundsByAgent.delete(agentId)
          maybeReschedulePendingIdleDream(agentId)
        }
        return {
          ...res,
          remainingBacklogSessions: totalRemainingBacklog,
        }
      } catch (err) {
        if (err instanceof DailyBackgroundBudgetExceededError) {
          traceLogger.record({
            kind: 'dreaming',
            agentId,
            action: 'run_dreaming',
            outcome: 'stopped_by_daily_budget',
            elapsedMs: performance.now() - dreamStartMs,
            details: {
              usedTokens: err.usedTokens,
              budgetTokens: err.budgetTokens,
            },
          })
          const resetSt = bumpAgentRevision(agentId)
          resetSt.dreaming = {
            state: 'idle',
            ...prevOutcome,
          }
          emitChange()
          return makeEmptyDreamResult()
        }

        traceLogger.record({
          kind: 'dreaming',
          agentId,
          action: 'run_dreaming',
          outcome: 'aborted_or_failed',
          elapsedMs: performance.now() - dreamStartMs,
          details: {
            reason: err instanceof Error ? err.message : String(err),
          },
        })
        const resetSt = bumpAgentRevision(agentId)
        resetSt.dreaming = {
          state: 'idle',
          ...prevOutcome,
        }
        emitChange()
        throw err
      }
    }

    if (coreInfra) {
      if (disposed || (isBackgroundAuto && !isAutoDreamOnIdleEnabled())) {
        return makeEmptyDreamResult()
      }
      const prevOutcome = carryLastDreamingOutcome(ensureAgentState(agentId).dreaming)
      if (!isZeroLlmAutoSkipPass) {
        const st = bumpAgentRevision(agentId)
        st.dreaming = {
          state: 'queued',
          ...prevOutcome,
        }
        emitChange()
      }

      const handle = coreInfra.enqueueTask({
        kind: 'memory:dreaming',
        label: `Dreaming consolidation for ${agentId}`,
        scopeKey: `agent:${agentId}`,
        priority: 'low',
        visibility: isZeroLlmAutoSkipPass ? 'internal' : 'user',
        preemptible: true,
        async run(taskCtx) {
          return executeCore(taskCtx.signal, fn => taskCtx.commit(fn))
        },
      })
      const dreamEntry = {
        handle,
        isBackgroundAuto,
        agentId,
        prevOutcome,
      }
      const resetQueuedIfNoLongerPending = (): void => {
        if (disposed) return
        for (const e of pendingDreamTasks) {
          if (e.agentId === agentId) return
        }
        const curSt = ensureAgentState(agentId)
        if (curSt.dreaming.state === 'queued') {
          const resetSt = bumpAgentRevision(agentId)
          resetSt.dreaming = {
            state: 'idle',
            ...prevOutcome,
          }
          emitChange()
        }
      }
      pendingDreamTasks.add(dreamEntry)
      void handle.result.then(
        () => {
          pendingDreamTasks.delete(dreamEntry)
          resetQueuedIfNoLongerPending()
        },
        () => {
          pendingDreamTasks.delete(dreamEntry)
          resetQueuedIfNoLongerPending()
        },
      )
      attachTaskErrorReporter('memory:dreaming', handle.result)
      return handle.result
    }

    return executeCore()
  }

  const runDreaming: ApsisMemoryService['runDreaming'] = opts => runDreamingInternal(opts)

  /**
   * Explicit Opt-In Pre-Memory History Scanner & Consolidator (`R2-P1-03`, `R3-P1-01`, `R3-P2-01` & `R3-P3-03`):
   * - Reconstructs `.session-lineage.json` first if it was quarantined (`R3-P2-01`);
   * - Excludes sessions created at/after `firstEnabledAt`, sessions bound to another Agent, and turns inside `disabled-window` / disabled time intervals (`R3-P1-01` & `R3-P2-01`);
   * - `previewHistoricalSessions` makes 0 LLM calls and NEVER retains full `events` arrays across sessions in memory (`R3-P3-03`);
   * - `consolidateHistoricalSessions` runs ONLY on explicit user confirmation!
   */
  interface UnmanagedHistoricalSessionSummary {
    readonly sessionId: string
    readonly boundAgentId?: string
    readonly title?: string
    readonly updatedAt?: number
    readonly currentSeq: number
    readonly turnCount: number
    readonly estimatedTokens: number
    readonly disabledSeqRanges: readonly (readonly [number, number])[]
    /** Retained ONLY when `includeEvents: true` (consolidation); omitted during preview (`R3-P3-03`). */
    readonly events?: readonly SessionEvent[]
  }

  const extractHistoricalSessionTitle = (
    snap: { readonly header?: Session['header']; readonly title?: unknown },
    events: readonly SessionEvent[],
    firstUserText?: string,
  ): string | undefined => {
    if (typeof snap.title === 'string' && snap.title.trim()) {
      return sanitizeSecrets(snap.title.trim()).sanitizedText.slice(0, 80)
    }
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || !ev.data || typeof ev.data !== 'object') continue
      const evType = String(ev.type)
      if (evType === 'session/title' || evType === 'session/rename') {
        const rawTitle = (ev.data as { title?: unknown }).title
        if (typeof rawTitle === 'string' && rawTitle.trim()) {
          return sanitizeSecrets(rawTitle.trim()).sanitizedText.slice(0, 80)
        }
      }
    }
    if (firstUserText) {
      const compact = firstUserText.replace(/\s+/gu, ' ').trim()
      if (compact) {
        return compact.length > 60 ? `${compact.slice(0, 60)}…` : compact
      }
    }
    return undefined
  }

  const extractHistoricalSessionUpdatedAt = (
    snap: { readonly header?: Session['header']; readonly updatedAt?: unknown },
    obsHeader: Session['header'] | undefined,
    events: readonly SessionEvent[],
  ): number | undefined => {
    if (typeof snap.updatedAt === 'number' && Number.isFinite(snap.updatedAt) && snap.updatedAt > 0) {
      return Math.trunc(snap.updatedAt)
    }
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const t = Number((events[i] as { time?: unknown } | undefined)?.time ?? 0)
      if (Number.isFinite(t) && t > 0) return Math.trunc(t)
    }
    const created = obsHeader?.createdAt ?? snap.header?.createdAt
    return typeof created === 'number' && Number.isFinite(created) && created > 0
      ? Math.trunc(created)
      : undefined
  }

  const compareHistoricalSummary = (
    a: { readonly updatedAt?: number; readonly sessionId: string },
    b: { readonly updatedAt?: number; readonly sessionId: string },
  ): number => {
    const ua = a.updatedAt ?? 0
    const ub = b.updatedAt ?? 0
    if (ub !== ua) return ub - ua
    if (a.sessionId < b.sessionId) return -1
    if (a.sessionId > b.sessionId) return 1
    return 0
  }

  const encodeHistoricalCursor = (updatedAt: number, sessionId: string): string => {
    return Buffer.from(
      JSON.stringify({ v: 1, updatedAt: Math.max(0, Math.trunc(updatedAt)), sessionId }),
      'utf8',
    ).toString('base64url')
  }

  const decodeHistoricalCursor = (
    rawCursor: string,
  ): { readonly updatedAt: number; readonly sessionId: string } => {
    const trimmed = rawCursor.trim()
    if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
      throw badRequestError(`Invalid historical sessions cursor "${rawCursor}".`)
    }
    try {
      const decoded = Buffer.from(trimmed, 'base64url').toString('utf8')
      const parsed = JSON.parse(decoded) as {
        readonly v?: unknown
        readonly updatedAt?: unknown
        readonly sessionId?: unknown
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        parsed.v !== 1 ||
        typeof parsed.updatedAt !== 'number' ||
        !Number.isFinite(parsed.updatedAt) ||
        parsed.updatedAt < 0 ||
        typeof parsed.sessionId !== 'string' ||
        parsed.sessionId.trim().length === 0
      ) {
        throw new Error('Malformed cursor payload')
      }
      return {
        updatedAt: Math.trunc(parsed.updatedAt),
        sessionId: parsed.sessionId,
      }
    } catch {
      throw badRequestError(`Invalid historical sessions cursor "${rawCursor}".`)
    }
  }

  const listUnmanagedHistoricalSessionsAsync = async (
    targetAgentId: string,
    options?: {
      readonly targetIdsFilter?: ReadonlySet<string>
      readonly includeEvents?: boolean
    },
  ): Promise<UnmanagedHistoricalSessionSummary[]> => {
    const targetIdsFilter = options?.targetIdsFilter
    const includeEvents = Boolean(options?.includeEvents)

    const persistenceSvc = (
      ctx as unknown as {
        get(k: 'sessionPersistence'):
          | { list(): Promise<readonly { header: Session['header']; title?: unknown; updatedAt?: unknown }[]> }
          | undefined
      }
    ).get('sessionPersistence')
    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              observeSession?(
                id: SessionId,
              ): Promise<{ header: Session['header']; events: readonly SessionEvent[]; [Symbol.dispose]?: () => void }>
            }
          | undefined
      }
    ).get('sessionQuery')
    if (!persistenceSvc || !sessionQuerySvc?.observeSession) return []

    await ensureQuarantinedLineageRebuiltAsync()
    const govRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
    if (govRead.corrupt) {
      return []
    }
    const govMeta = syncEnabledGovernanceMeta()
    const lineage = loadSessionLineageLedger(topology.sessionLineageFile)
    const persisted = await persistenceSvc.list()
    const out: UnmanagedHistoricalSessionSummary[] = []

    for (const snap of persisted) {
      const rawSid = String(snap.header?.id ?? '')
      const cleanSid = normalizeLineageSessionKey(rawSid)
      if (!rawSid || !cleanSid || snap.header.origin === 'subagent' || snap.header.isSeeded) continue
      if (targetIdsFilter && !targetIdsFilter.has(cleanSid) && !targetIdsFilter.has(rawSid)) continue
      // Only sessions NEVER registered in `.session-lineage.json` AND created BEFORE `firstEnabledAt` are pre-memory historical sessions (`R3-P1-01`)!
      if (lookupLedgerEntry(lineage.sessions, rawSid) !== undefined) continue
      if (
        govMeta.firstEnabledAt !== undefined &&
        typeof snap.header?.createdAt === 'number' &&
        snap.header.createdAt >= govMeta.firstEnabledAt
      ) {
        continue
      }

      try {
        const obs = await sessionQuerySvc.observeSession(rawSid as SessionId)
        try {
          if (obs.header?.origin === 'subagent' || obs.header?.isSeeded) continue
          if (
            govMeta.firstEnabledAt !== undefined &&
            typeof obs.header?.createdAt === 'number' &&
            obs.header.createdAt >= govMeta.firstEnabledAt
          ) {
            continue
          }

          const logMeta = extractSessionLogGovernanceMeta(obs.events)
          if (
            logMeta.isGroupSession ||
            isGroupHeaderOrEvents(obs.header as { origin?: string } | undefined, obs.events)
          ) {
            continue
          }
          // Enforce BOTH memory & agent-profile bindings and fail closed on conflict (`R3-P2-01`, `UX4-P1-02`)!
          if (
            logMeta.agentId &&
            logMeta.profileAgentId &&
            logMeta.agentId !== logMeta.profileAgentId
          ) {
            continue
          }
          const effectiveOwner = logMeta.agentId ?? logMeta.profileAgentId
          if (effectiveOwner !== undefined && effectiveOwner !== targetAgentId) {
            continue
          }
          if (logMeta.mode === 'incognito' || logMeta.mode === 'readonly') {
            continue
          }

          const maxSeq = Number(obs.events.at(-1)?.seq ?? 0)
          if (maxSeq <= 0) continue

          const timeDisabled = computeTimeWindowDisabledSeqRanges(
            obs.events,
            govMeta.disabledTimeIntervals,
          )
          const disabledSeqRanges = mergeDisabledRangeLists(
            logMeta.disabledSeqRanges,
            timeDisabled,
          )
          const extracted = extractAuthenticIncrementalTurns({
            events: obs.events,
            dreamedUpToSeq: 0,
            currentSeq: maxSeq,
            ...(disabledSeqRanges.length > 0 ? { disabledSeqRanges } : {}),
          })
          if (extracted.primaryTurns.length === 0) continue

          let estimatedTurnTokens = 0
          for (const turn of extracted.primaryTurns) {
            estimatedTurnTokens += estimatePromptTokens(`${turn.userText}\n${turn.assistantText}`)
          }
          const title = extractHistoricalSessionTitle(
            snap,
            obs.events,
            extracted.primaryTurns[0]?.userText,
          )
          const updatedAt = extractHistoricalSessionUpdatedAt(snap, obs.header, obs.events)

          out.push({
            sessionId: rawSid,
            ...(effectiveOwner ? { boundAgentId: effectiveOwner } : {}),
            ...(title ? { title } : {}),
            ...(updatedAt !== undefined ? { updatedAt } : {}),
            currentSeq: maxSeq,
            turnCount: extracted.primaryTurns.length,
            estimatedTokens: estimatedTurnTokens + 900,
            disabledSeqRanges,
            ...(includeEvents ? { events: obs.events } : {}),
          })
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        // Ignore unreadable historical session
      }
    }

    out.sort(compareHistoricalSummary)
    return out
  }

  const previewHistoricalSessions: ApsisMemoryService['previewHistoricalSessions'] = async rawOpts => {
    const opts: PreviewHistoricalSessionsOptions =
      typeof rawOpts === 'string' ? { agentId: rawOpts } : (rawOpts ?? {})
    const agentId = assertSafeAgentSlug(opts.agentId ?? getDefaultAgentId())

    const cursorKey =
      opts.cursor !== undefined && opts.cursor.trim() !== ''
        ? decodeHistoricalCursor(opts.cursor)
        : null
    const clampedLimit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 30)))

    const found = await listUnmanagedHistoricalSessionsAsync(agentId, { includeEvents: false })
    const afterCursor = cursorKey
      ? found.filter(item => compareHistoricalSummary(item, cursorKey) > 0)
      : found
    const pageSlice = afterCursor.slice(0, clampedLimit)
    const hasMore = afterCursor.length > pageSlice.length
    const lastInPage = pageSlice.at(-1)
    const nextCursor =
      hasMore && lastInPage
        ? encodeHistoricalCursor(lastInPage.updatedAt ?? 0, lastInPage.sessionId)
        : null

    const items: HistoricalSessionPreviewItem[] = pageSlice.map(x => ({
      sessionId: x.sessionId,
      ...(x.title ? { title: x.title } : {}),
      ...(x.updatedAt !== undefined ? { updatedAt: x.updatedAt } : {}),
      turnCount: x.turnCount,
      estimatedInputTokens: x.estimatedTokens,
    }))

    return {
      agentId,
      sessionIds: found.map(x => x.sessionId),
      sessionCount: found.length,
      totalTurns: found.reduce((acc, x) => acc + x.turnCount, 0),
      estimatedInputTokens: found.reduce((acc, x) => acc + x.estimatedTokens, 0),
      items,
      nextCursor,
      hasMore,
    }
  }

  const consolidateHistoricalSessions: ApsisMemoryService['consolidateHistoricalSessions'] = async opts => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before importing historical sessions.')
    }
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const govReadBeforeImport = readGovernanceMetaReadOnly(topology.memoryRootDir)
    if (govReadBeforeImport.corrupt) {
      throw conflictError(
        'Memory governance metadata (.governance-meta.json) is malformed; refusing historical import to prevent disabled-window or cross-agent leakage.',
      )
    }
    const rebuiltOk = await ensureQuarantinedLineageRebuiltAsync()
    if (!rebuiltOk && loadGovernanceMeta(topology.memoryRootDir).lineageQuarantinedNeedsRebuild) {
      throw conflictError(
        'Session lineage ledger was quarantined and could not be fully reconstructed from session logs yet; refusing historical import to prevent cross-agent or disabled-window leakage.',
      )
    }
    if (getCoreInfra()?.isDailyBudgetExceeded()) {
      traceLogger.record({
        kind: 'dreaming',
        agentId,
        action: 'consolidate_historical_sessions',
        outcome: 'stopped_by_daily_budget',
      })
      return makeEmptyDreamResult()
    }
    const filterSet =
      opts?.sessionIds && opts.sessionIds.length > 0
        ? new Set(opts.sessionIds.map(s => s.trim().replace(/^s_/, '')).filter(Boolean))
        : undefined
    // Always enforce the 1..50 session cap BEFORE opening/loading any session events for consolidation!
    const effectiveMax = Math.max(1, Math.min(50, Math.floor(opts?.maxSessions ?? 50)))

    // Phase 1: Lightweight metadata scan (`includeEvents: false`) & deterministic `(updatedAt desc, sessionId asc)` selection
    const candidates = await listUnmanagedHistoricalSessionsAsync(agentId, {
      ...(filterSet ? { targetIdsFilter: filterSet } : {}),
      includeEvents: false,
    })
    if (candidates.length === 0) {
      return makeEmptyDreamResult()
    }
    const selectedMeta = candidates.slice(0, effectiveMax)

    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              observeSession?(
                id: SessionId,
              ): Promise<{ header: Session['header']; events: readonly SessionEvent[]; [Symbol.dispose]?: () => void }>
            }
          | undefined
      }
    ).get('sessionQuery')
    if (!sessionQuerySvc?.observeSession) {
      return makeEmptyDreamResult()
    }

    // Phase 2: Open, consolidate, and release events strictly ONE session at a time for the bounded `<= 50` set!
    let processedSessions = 0
    let addedCount = 0
    let supersededCount = 0
    let proofIncrementedCount = 0
    let promotedCount = 0
    let archivedExpiredCount = 0
    let journalAppendedCount = 0
    let growthProposalsCount = 0
    let blockedByTombstoneCount = 0
    let skippedSecondaryOnlySessions = 0
    let stoppedByTokenBudget = false
    let consumedTokens = 0
    let droppedInvalidOpCount = 0
    let failedParseCount = 0
    let remainingTokens = config.maxDreamTokensPerRun ?? 24_000
    let examinedCount = 0

    for (let i = 0; i < selectedMeta.length; i += 1) {
      if (disposed || !isMemoryEnabled()) break
      if (getCoreInfra()?.isDailyBudgetExceeded()) {
        stoppedByTokenBudget = true
        break
      }
      if (remainingTokens < 352) {
        stoppedByTokenBudget = true
        break
      }

      const meta = selectedMeta[i]!
      let obs: {
        header: Session['header']
        events: readonly SessionEvent[]
        [Symbol.dispose]?: () => void
      }
      try {
        obs = await sessionQuerySvc.observeSession(meta.sessionId as SessionId)
      } catch {
        examinedCount += 1
        continue
      }

      if (disposed || !isMemoryEnabled()) {
        obs[Symbol.dispose]?.()
        break
      }

      // Re-verify governance metadata integrity, disabled intervals, ownership, conflict, group, subagent,
      // and mode in Phase 2 right before feeding events to the organizer (`UX4-P1-02`, `R6-P1-03`).
      const phase2GovRead = readGovernanceMetaReadOnly(topology.memoryRootDir)
      if (phase2GovRead.corrupt) {
        obs[Symbol.dispose]?.()
        throw conflictError(
          'Memory governance metadata (.governance-meta.json) became malformed during historical import; aborting to prevent disabled-window leakage.',
        )
      }
      const phase2LogMeta = extractSessionLogGovernanceMeta(obs.events)
      const phase2Conflict = Boolean(
        phase2LogMeta.agentId &&
          phase2LogMeta.profileAgentId &&
          phase2LogMeta.agentId !== phase2LogMeta.profileAgentId,
      )
      const phase2Owner = phase2LogMeta.agentId ?? phase2LogMeta.profileAgentId
      if (
        obs.header?.origin === 'subagent' ||
        obs.header?.isSeeded ||
        phase2LogMeta.isGroupSession ||
        isGroupHeaderOrEvents(obs.header as { origin?: string } | undefined, obs.events) ||
        phase2LogMeta.mode === 'incognito' ||
        phase2LogMeta.mode === 'readonly' ||
        phase2Conflict ||
        (phase2Owner !== undefined && phase2Owner !== agentId)
      ) {
        obs[Symbol.dispose]?.()
        examinedCount += 1
        continue
      }

      const phase2MaxSeq = Math.max(meta.currentSeq, Number(obs.events.at(-1)?.seq ?? 0))
      const phase2TimeDisabled = computeTimeWindowDisabledSeqRanges(
        obs.events,
        phase2GovRead.meta.disabledTimeIntervals,
      )
      const phase2DisabledSeqRanges = mergeDisabledRangeLists(
        meta.disabledSeqRanges,
        mergeDisabledRangeLists(phase2LogMeta.disabledSeqRanges, phase2TimeDisabled),
      )
      const phase2Extracted = extractAuthenticIncrementalTurns({
        events: obs.events,
        dreamedUpToSeq: 0,
        currentSeq: phase2MaxSeq,
        ...(phase2DisabledSeqRanges.length > 0
          ? { disabledSeqRanges: phase2DisabledSeqRanges }
          : {}),
      })
      if (phase2Extracted.primaryTurns.length === 0) {
        obs[Symbol.dispose]?.()
        examinedCount += 1
        continue
      }

      const canonicalHistSid = normalizeLineageSessionKey(meta.sessionId)
      let stepRes: RunDreamingResult
      try {
        stepRes = await runDreamingInternal({
          agentId,
          enforceDailyBudget: true,
          enforceMemoryEnabled: true,
          isBudgetRemainder: i > 0,
          maxSessionsPerRun: 1,
          maxTokensPerRun: remainingTokens,
          sessions: [
            {
              sessionId: canonicalHistSid,
              currentSeq: phase2MaxSeq,
              events: obs.events,
              ...(phase2DisabledSeqRanges.length > 0
                ? { disabledSeqRanges: phase2DisabledSeqRanges }
                : {}),
            },
          ],
        })
      } catch (err) {
        if (err instanceof TaskCancelledError || err instanceof SchedulerDisposedError) {
          break
        }
        throw err
      } finally {
        obs[Symbol.dispose]?.()
      }

      if (disposed || !isMemoryEnabled()) {
        break
      }

      // Only register opted-in historical session into managed lineage once consolidation actually made progress,
      // and only advance `examinedCount` when the session did not leave deferred/sliced backlog (`R5-P1-04`, `R5-P1-05`).
      if (stepRes.processedSessions > 0 || stepRes.skippedSecondaryOnlySessions > 0) {
        upsertSessionLineageEntry(topology.sessionLineageFile, canonicalHistSid, {
          origin: 'foreground',
          agentId: phase2Owner ?? meta.boundAgentId ?? agentId,
          mode: 'write',
          modeReason: 'user',
          lastKnownSeq: phase2MaxSeq,
          ...(phase2DisabledSeqRanges.length > 0
            ? { disabledSeqRanges: phase2DisabledSeqRanges }
            : {}),
        })
      }

      if ((stepRes.remainingBacklogSessions ?? 0) === 0) {
        examinedCount += 1
      }
      processedSessions += stepRes.processedSessions
      addedCount += stepRes.addedCount
      supersededCount += stepRes.supersededCount
      proofIncrementedCount += stepRes.proofIncrementedCount
      promotedCount += stepRes.promotedCount
      archivedExpiredCount += stepRes.archivedExpiredCount ?? 0
      journalAppendedCount += stepRes.journalAppendedCount
      growthProposalsCount += stepRes.growthProposalsCount
      blockedByTombstoneCount += stepRes.blockedByTombstoneCount
      skippedSecondaryOnlySessions += stepRes.skippedSecondaryOnlySessions
      consumedTokens += stepRes.consumedTokens
      droppedInvalidOpCount += stepRes.droppedInvalidOpCount ?? 0
      failedParseCount += stepRes.failedParseCount ?? 0
      remainingTokens = Math.max(0, remainingTokens - stepRes.consumedTokens)

      if (stepRes.stoppedByTokenBudget) {
        stoppedByTokenBudget = true
        break
      }
    }

    return {
      processedSessions,
      addedCount,
      supersededCount,
      proofIncrementedCount,
      promotedCount,
      archivedExpiredCount,
      journalAppendedCount,
      growthProposalsCount,
      blockedByTombstoneCount,
      skippedSecondaryOnlySessions,
      stoppedByTokenBudget,
      consumedTokens,
      droppedInvalidOpCount,
      failedParseCount,
      remainingBacklogSessions: Math.max(0, candidates.length - examinedCount),
    }
  }

  // Kick off one quiet local check after startup (15s default) and ONLY enqueue catch-up Dreaming
  // for partners that have cold pre-boot leftover sessions (`CR-P1-2`, `R2-P1-02`, `M2`, `P2-01`, `P2-03`)!
  ctx.inject(['apsisCoreInfra'], child => {
    child.effect(() => {
      const bootSweepTimer = setTimeout(() => {
        if (
          disposed ||
          !isMemoryEnabled() ||
          !isAutoDreamOnIdleEnabled()
        ) {
          return
        }
        const nowMs = Date.now()
        for (const id of getAllKnownAgentIds()) {
          maybeScheduleDailyExpiredArchiveQuietly(id)
          const bootCheck = inspectColdBootDreamCandidates(id)
          if (bootCheck.hasImmediate) {
            scheduleIdleDreaming(id, 1_000)
          } else if (bootCheck.nextRetryAtMs !== undefined) {
            const waitMs = Math.max(1_000, bootCheck.nextRetryAtMs - nowMs + 250)
            scheduleIdleDreaming(id, waitMs)
          }
        }
      }, getBootSweepDelayMs())
      bootSweepTimer.unref?.()
      return () => {
        clearTimeout(bootSweepTimer)
      }
    })
  })

  // 5. Turn-End Handoff Refresh + Idle Dreaming Schedule (via `@apsis-ai/core-infra` background scheduler)
  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      const sid = String(agent.session.id)
      sessionsTouchedSinceBoot.add(sid)
      // Do NOT clear `activeOpenTurnSessions` here — `agent/turn-stopping` can be followed by further steps;
      // wait for the authoritative `turn/end` (or `session/disposed`) event to release the open-turn guard.
      if (!isMemoryEnabled() || !isForegroundAgent(agent)) return
      if (
        hasPendingDeleteFlag(sid) ||
        hasOpenDisabledTurn(sid) ||
        isSharedGroupSession(agent.session) ||
        getSessionMode(agent.session) !== 'write'
      ) {
        return
      }

      const ownership = resolveAgentOwnershipForSession(agent.session)
      if (ownership.conflict) {
        return
      }
      const agentId = ownership.agentId || getDefaultAgentId()
      const cleanSid = sid.replace(/^s_/, '')
      const curSeq = Math.max(
        Number(agent.session.seq ?? 0),
        sessionLastKnownSeqs.get(sid) ?? 0,
      )
      sessionLastKnownSeqs.delete(sid)
      if (curSeq > 0) {
        upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
          origin: 'foreground',
          agentId,
          mode: 'write',
          lastKnownSeq: curSeq,
        })
      }
      const coreInfra = getCoreInfra()
      if (coreInfra) {
        const handle = coreInfra.enqueueTask({
          kind: 'memory:handoff',
          label: `Refresh HANDOFF.md for session ${sid.slice(0, 8)}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            taskCtx.commit(() => {
              syncSessionHandoff(agent)
            })
          },
        })
        attachTaskErrorReporter('memory:handoff', handle.result)
        scheduleIdleDreaming(agentId)
      } else {
        syncSessionHandoff(agent)
      }
    } catch (err) {
      reportError('memory:turn-stopping', err)
    }
  })

  const addQuickNote = async (
    text: string,
    rawAgentId?: string,
    sessionId?: string,
  ): Promise<{ readonly itemId: string }> => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before adding quick notes.')
    }
    const rawSid = sessionId?.trim() || undefined
    const cleanSid = rawSid ? normalizeLineageSessionKey(rawSid) : undefined
    let sessionCtx: ResolvedSessionContext | undefined
    if (rawSid && cleanSid) {
      sessionCtx = await resolveSessionContextAsync(rawSid)
      if (sessionCtx.governanceCorrupt) {
        throw conflictError('Memory governance metadata is malformed; cannot add session quick note.')
      }
      if (!sessionCtx.liveSession && sessionCtx.hasColdStore && !sessionCtx.queryAvailable) {
        throw conflictError(
          'Session query service is unavailable; cannot verify cold session ownership for quick note.',
        )
      }
      if (sessionCtx.isSubagent) {
        throw new SessionMemoryPermissionError(rawSid, sessionCtx.mode, 'write')
      }
      if (sessionCtx.isGroup) {
        throw new SessionMemoryPermissionError(rawSid, 'readonly', 'write')
      }
      if (sessionCtx.mode !== 'write') {
        throw new SessionMemoryPermissionError(rawSid, sessionCtx.mode, 'write')
      }
      if (sessionCtx.conflict) {
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${rawSid}" has conflicting agent ownership; refusing quick note write.`,
        )
      }
    }

    const rawClean = text.trim()
    if (!rawClean) throw badRequestError('Note text cannot be empty.')
    // Always run credential sanitization BEFORE writing to `inbox/quick_notes.md` and `facts_and_prefs.md` (`M02`).
    const clean = sanitizeSecrets(rawClean).sanitizedText.replace(/\r?\n/g, ' ').trim()
    if (!clean) throw badRequestError('Note text cannot be empty.')
    const agentId = assertSafeAgentSlug(rawAgentId ?? sessionCtx?.agentId ?? getDefaultAgentId())
    if (rawSid && sessionCtx && sessionCtx.agentId && agentId !== sessionCtx.agentId) {
      throw createOwnershipPermissionError(
        `[apsis-memory] Session "${rawSid}" belongs to agent "${sessionCtx.agentId}", not "${agentId}".`,
      )
    }
    const today = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    const srcTag = cleanSid ? `s_${cleanSid}` : 'manual'
    const itemId = generateDeterministicItemId(`${srcTag}:${String(Date.now())}:${clean}`)

    const runSync = (): { readonly itemId: string } => {
      if (!isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; enable memory before adding quick notes.')
      }
      if (rawSid && cleanSid && sessionCtx) {
        const liveNow = lookupLiveSession(rawSid)
        if (liveNow) {
          if (isSubagentSession(liveNow)) {
            throw new SessionMemoryPermissionError(rawSid, getSessionMode(liveNow), 'write')
          }
          if (isSharedGroupSession(liveNow)) {
            throw new SessionMemoryPermissionError(rawSid, 'readonly', 'write')
          }
          const liveMode = getSessionMode(liveNow)
          if (liveMode !== 'write') {
            throw new SessionMemoryPermissionError(rawSid, liveMode, 'write')
          }
          const liveOwner = resolveAgentOwnershipForSession(liveNow)
          if (liveOwner.conflict || liveOwner.agentId !== agentId) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSid}" ownership changed or conflicts with "${agentId}".`,
            )
          }
        } else {
          if ((sessionMutationGen.get(cleanSid) ?? 0) !== sessionCtx.mutationGen) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSid}" state changed while quick note was queued.`,
            )
          }
          const coldOwner = resolveAgentOwnershipForSession(rawSid)
          if (coldOwner.conflict) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSid}" has conflicting agent ownership.`,
            )
          }
        }
      }
      const paths = topology.ensureAgentScaffold(agentId)

      const curNotes = cas.read(paths.quickNotesFile)
      cas.write(
        paths.quickNotesFile,
        `${curNotes.content.trimEnd()}\n- [${today}] ${clean} <!-- id:${itemId} -->\n`,
        curNotes.exists ? curNotes.sha256 : null,
      )

      const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
      const nextFacts = appendAtomicItems(parseAtomicDocument(curFacts.content), [
        {
          id: itemId,
          text: clean,
          src: [srcTag],
          since: today,
          extraMeta: { origin: 'quick_note' },
        },
      ])
      cas.write(
        paths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(nextFacts),
        curFacts.exists ? curFacts.sha256 : null,
      )
      return { itemId }
    }

    const coreInfra = getCoreInfra()
    const committed = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:quick-note',
          label: `Persist quick note for ${agentId}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runSync)
          },
        }).result
      : runSync()

    await reconcileAgentIndex(agentId, false, false)
    return committed
  }

  const inferCurrentSessionTurnNumber = (session: Session): number | undefined => {
    const events = readSessionEventsSafe(session)
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.type === 'turn/start') {
        const t = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
        if (Number.isInteger(t) && t >= 1) return t
      }
    }
    let userCount = 0
    for (const ev of events) {
      if (ev.type === 'user/message') {
        const kind = (ev.data as { source?: { kind?: string } } | undefined)?.source?.kind
        if (kind === 'user' || kind === 'retry') userCount += 1
      }
    }
    return userCount >= 1 ? userCount : undefined
  }

  const normalizeRememberDedupKey = (input: string): string =>
    input
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '')

  const rememberItemInternal = async (
    opts: RememberItemOptions,
    throwOnDisabled = false,
  ): Promise<RememberItemResult> => {
    if (!isMemoryEnabled()) {
      if (throwOnDisabled) {
        throw conflictError('Memory system is currently disabled; enable memory before remembering new items.')
      }
      return { saved: false, blockedByMode: 'disabled' }
    }

    const rawSid = opts.sessionId?.trim() || undefined
    const cleanSid = rawSid ? normalizeLineageSessionKey(rawSid) : undefined
    if (cleanSid && hasOpenDisabledTurn(rawSid ?? cleanSid)) {
      return { saved: false, blockedByMode: 'disabled' }
    }

    let sessionCtx: ResolvedSessionContext | undefined
    if (rawSid && cleanSid) {
      sessionCtx = await resolveSessionContextAsync(rawSid)
      if (sessionCtx.governanceCorrupt) {
        return { saved: false, blockedByMode: 'disabled' }
      }
      if (!sessionCtx.liveSession && sessionCtx.hasColdStore && !sessionCtx.queryAvailable) {
        return { saved: false, blockedByMode: 'agent_mismatch' }
      }
      if (sessionCtx.isSubagent) {
        return { saved: false, blockedByMode: sessionCtx.mode }
      }
      if (sessionCtx.isGroup) {
        return { saved: false, blockedByMode: 'group_readonly' }
      }
      if (sessionCtx.mode !== 'write') {
        return { saved: false, blockedByMode: sessionCtx.mode }
      }
      if (sessionCtx.conflict) {
        return { saved: false, blockedByMode: 'agent_mismatch' }
      }
    }
    const liveSession = sessionCtx?.liveSession

    if (opts.supersedesItemId?.trim().startsWith('j_')) {
      return { saved: false, rejectedReason: 'supersede_target_not_found', hint: 'Journal entries are read-only for memory_remember.' }
    }
    if (
      opts.category !== undefined &&
      opts.category !== 'facts_and_prefs' &&
      opts.category !== 'experiences' &&
      opts.category !== 'observations'
    ) {
      throw badRequestError(`Invalid remember category "${String(opts.category)}".`)
    }

    const collapsed = opts.text.replace(/\s+/gu, ' ').trim().slice(0, 500)
    if (!collapsed) {
      return { saved: false, rejectedReason: 'empty' }
    }

    const { sanitizedText, redactionCount } = sanitizeSecrets(collapsed)
    const cleanText = sanitizedText.trim()
    const nonPlaceholderText = cleanText
      .replace(/\[REDACTED_[A-Z0-9_]+\]/gu, '')
      .replace(/[\s:='".,;!?()[\]{}<>/\\|-]+/gu, '')
      .trim()
    if (!cleanText || nonPlaceholderText.length === 0) {
      return {
        saved: false,
        rejectedReason: 'secret_only',
        ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
      }
    }

    const agentId = assertSafeAgentSlug(opts.agentId ?? sessionCtx?.agentId ?? getDefaultAgentId())
    if (sessionCtx && sessionCtx.agentId && agentId !== sessionCtx.agentId) {
      return { saved: false, blockedByMode: 'agent_mismatch' }
    }
    const resolvedTurn =
      opts.turnNumber !== undefined && Number.isInteger(opts.turnNumber) && opts.turnNumber >= 1
        ? opts.turnNumber
        : liveSession
          ? inferCurrentSessionTurnNumber(liveSession)
          : undefined
    const srcAnchor = cleanSid
      ? resolvedTurn !== undefined
        ? `s_${cleanSid}#t${String(resolvedTurn)}`
        : `s_${cleanSid}`
      : 'manual'
    const today = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    const sharePublicFacts = readVolatile(
      liveCfg().sharePublicFacts ?? config.sharePublicFacts,
      true,
    )

    const coreInfra = getCoreInfra()
    // Preempt stale in-flight background Dreaming on this agent before committing foreground active write
    coreInfra?.bumpGeneration(`agent:${agentId}`)

    const runSync = (): RememberItemResult & { readonly didMutateDisk?: boolean } => {
      if (disposed || !isMemoryEnabled()) {
        if (throwOnDisabled) {
          throw conflictError('Memory system is currently disabled; enable memory before remembering new items.')
        }
        return { saved: false, blockedByMode: 'disabled', didMutateDisk: false }
      }
      // Revalidate session mode, group status, disabled turn, subagent, ownership & sharing INSIDE the
      // synchronous commit barrier before any persistent mutation or shared lookup (`R4-P1-04`, `UX4-P1-02`)!
      if (rawSid && cleanSid && sessionCtx) {
        if (hasOpenDisabledTurn(rawSid)) {
          return { saved: false, blockedByMode: 'disabled', didMutateDisk: false }
        }
        const liveSessionNow = lookupLiveSession(rawSid)
        if (liveSessionNow) {
          if (isSubagentSession(liveSessionNow)) {
            return { saved: false, blockedByMode: getSessionMode(liveSessionNow), didMutateDisk: false }
          }
          if (isSharedGroupSession(liveSessionNow)) {
            return { saved: false, blockedByMode: 'group_readonly', didMutateDisk: false }
          }
          const liveModeNow = getSessionMode(liveSessionNow)
          if (liveModeNow !== 'write') {
            return { saved: false, blockedByMode: liveModeNow, didMutateDisk: false }
          }
          const liveOwnershipNow = resolveAgentOwnershipForSession(liveSessionNow)
          if (liveOwnershipNow.conflict || liveOwnershipNow.agentId !== agentId) {
            return { saved: false, blockedByMode: 'agent_mismatch', didMutateDisk: false }
          }
        } else {
          if (isSharedGroupSession(rawSid)) {
            return { saved: false, blockedByMode: 'group_readonly', didMutateDisk: false }
          }
          const coldModeNow = getSessionMode(rawSid)
          if (coldModeNow !== 'write') {
            return { saved: false, blockedByMode: coldModeNow, didMutateDisk: false }
          }
          if ((sessionMutationGen.get(cleanSid) ?? 0) !== sessionCtx.mutationGen) {
            return { saved: false, blockedByMode: 'agent_mismatch', didMutateDisk: false }
          }
          const coldOwnerNow = resolveAgentOwnershipForSession(rawSid)
          if (coldOwnerNow.conflict) {
            return { saved: false, blockedByMode: 'agent_mismatch', didMutateDisk: false }
          }
          // If lineage/cache now explicitly binds a different agent, reject; otherwise honor the
          // pre-commit cold-log verification (which already resolved profile-only bindings accurately).
          const latestLedgerEntry = lookupLedgerEntry(
            loadSessionLineageLedger(topology.sessionLineageFile).sessions,
            rawSid,
          )
          const explicitColdMem = sessionAgentBindings.get(cleanSid) ?? latestLedgerEntry?.agentId
          if (explicitColdMem && explicitColdMem !== agentId) {
            return { saved: false, blockedByMode: 'agent_mismatch', didMutateDisk: false }
          }
        }
      }
      const liveSharePublicFacts = isSharePublicFactsEnabled()
      const paths = topology.ensureAgentScaffold(agentId)
      if (cleanSid && rawSid) {
        const existingLineageNow = lookupLedgerEntry(
          loadSessionLineageLedger(topology.sessionLineageFile).sessions,
          rawSid,
        )
        const shieldRanges =
          existingLineageNow === undefined &&
          sessionCtx?.unmanagedHistoricalShieldEndSeq !== undefined &&
          sessionCtx.unmanagedHistoricalShieldEndSeq > 0
            ? mergeDisabledSeqRanges(undefined, [1, sessionCtx.unmanagedHistoricalShieldEndSeq])
            : undefined
        upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
          origin: 'foreground',
          agentId,
          mode: 'write',
          ...(shieldRanges && shieldRanges.length > 0 ? { disabledSeqRanges: shieldRanges } : {}),
        })
      }

      const tombstones = [
        ...readAgentTombstones(cas, paths.forgottenFile),
        ...(liveSharePublicFacts ? readAgentTombstones(cas, topology.sharedForgottenFile) : []),
      ]
      if (isBlockedByTombstone(cleanText, [srcAnchor], tombstones)) {
        return { saved: false, rejectedReason: 'blocked_by_tombstone' }
      }

      const categories: readonly RememberableCategory[] = [
        'facts_and_prefs',
        'experiences',
        'observations',
      ]
      const categoryPaths: Readonly<Record<RememberableCategory, string>> = {
        facts_and_prefs: paths.itemFiles.facts_and_prefs,
        experiences: paths.itemFiles.experiences,
        observations: paths.itemFiles.observations,
      }

      const buckets = new Map<
        RememberableCategory,
        {
          doc: ReturnType<typeof parseAtomicDocument>
          initialSha: string | null
          dirty: boolean
        }
      >()
      const existingIds = new Set<string>()
      for (const f of [topology.sharedFactsFile, ...Object.values(paths.itemFiles)]) {
        if (!existsSync(f)) continue
        const parsed = parseAtomicDocument(cas.peek(f).content)
        for (const node of parsed.nodes) {
          if (node.kind === 'atomic') existingIds.add(node.item.id)
        }
      }
      for (const cat of categories) {
        const readRes = cas.read(categoryPaths[cat])
        buckets.set(cat, {
          doc: parseAtomicDocument(readRes.content),
          initialSha: readRes.exists ? readRes.sha256 : null,
          dirty: false,
        })
      }

      const findPrivateItemById = (
        targetId: string,
      ): { category: RememberableCategory; item: ReturnType<typeof extractAtomicItems>[number] } | null => {
        for (const cat of categories) {
          const b = buckets.get(cat)!
          for (const node of b.doc.nodes) {
            if (node.kind === 'atomic' && node.item.id === targetId) {
              return { category: cat, item: node.item }
            }
          }
        }
        return null
      }

      const resolveActiveSupersedeTarget = (
        rawId: string,
      ): { category: RememberableCategory; item: ReturnType<typeof extractAtomicItems>[number] } | null => {
        let curId = rawId.trim()
        const seen = new Set<string>()
        for (let hop = 0; hop < 8 && curId && !seen.has(curId); hop += 1) {
          seen.add(curId)
          const found = findPrivateItemById(curId)
          if (!found) return null
          if (!found.item.invalidAt) return found
          // Follow forward successor if already superseded earlier
          let nextId: string | undefined
          for (const cat of categories) {
            for (const node of buckets.get(cat)!.doc.nodes) {
              if (node.kind === 'atomic' && node.item.supersedes === curId && !node.item.invalidAt) {
                nextId = node.item.id
                break
              }
            }
            if (nextId) break
          }
          if (!nextId) return null
          curId = nextId
        }
        return null
      }

      const normNew = normalizeRememberDedupKey(cleanText)
      let supersededId: string | undefined
      let supersededCategory: RememberableCategory | undefined
      let carriedExtraMeta: Readonly<Record<string, string>> | undefined

      if (opts.supersedesItemId?.trim()) {
        const requestedTargetId = opts.supersedesItemId.trim()
        const located = resolveActiveSupersedeTarget(requestedTargetId)
        if (!located) {
          const isSharedTarget =
            liveSharePublicFacts &&
            extractAtomicItems(
              parseAtomicDocument(readFileWithShaReadOnly(topology.sharedFactsFile).content),
              { includeInvalidated: false },
            ).some(item => item.id === requestedTargetId)
          return {
            saved: false,
            rejectedReason: 'supersede_target_not_found',
            hint: isSharedTarget
              ? `Target item "${requestedTargetId}" is a cross-partner shared fact (shared/facts.md), which cannot be overwritten via memory_remember (shared facts are maintained separately via Dreaming or manual editing); do NOT duplicate it into private memory.`
              : `Target private memory item "${requestedTargetId}" was not found. Check itemId via memory_search or omit supersedesItemId to append a new private item.`,
            didMutateDisk: false,
          }
        }
        if (normalizeRememberDedupKey(located.item.text) === normNew) {
          return {
            saved: true,
            deduplicated: true,
            itemId: located.item.id,
            category: located.category,
            src: located.item.src[0] ?? srcAnchor,
            fileRelPath: toPosixRelPath(topology.memoryRootDir, categoryPaths[located.category]),
            ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
            didMutateDisk: false,
          }
        }
        const oldBucket = buckets.get(located.category)!
        oldBucket.doc = {
          ...oldBucket.doc,
          nodes: oldBucket.doc.nodes.map((node): AtomicDocNode => {
            if (node.kind === 'atomic' && node.item.id === located.item.id) {
              return {
                kind: 'atomic',
                item: {
                  ...node.item,
                  invalidAt: today,
                },
                explicitProof: node.explicitProof,
              }
            }
            return node
          }),
        }
        oldBucket.dirty = true
        supersededId = located.item.id
        supersededCategory = located.category
        carriedExtraMeta = located.item.extraMeta
      }

      // Idempotent exact-duplicate check across active items
      for (const cat of categories) {
        for (const node of buckets.get(cat)!.doc.nodes) {
          if (
            node.kind === 'atomic' &&
            !node.item.invalidAt &&
            normalizeRememberDedupKey(node.item.text) === normNew
          ) {
            if (supersededId) {
              for (const [dirtyCat, st] of buckets.entries()) {
                if (!st.dirty) continue
                cas.write(categoryPaths[dirtyCat], serializeAtomicDocument(st.doc), st.initialSha)
              }
              regenerateAgentDerivedPagesSync({
                paths,
                cas,
                todayDate: today,
                activeFacts: extractAtomicItems(buckets.get('facts_and_prefs')!.doc, {
                  includeInvalidated: false,
                }),
                activeExperiences: extractAtomicItems(buckets.get('experiences')!.doc, {
                  includeInvalidated: false,
                }),
              })
            }
            return {
              saved: true,
              deduplicated: true,
              itemId: node.item.id,
              category: cat,
              src: node.item.src[0] ?? srcAnchor,
              fileRelPath: toPosixRelPath(topology.memoryRootDir, categoryPaths[cat]),
              ...(supersededId ? { supersededItemId: supersededId } : {}),
              ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
              didMutateDisk: Boolean(supersededId),
            }
          }
        }
      }

      const targetCategory: RememberableCategory =
        opts.category ?? supersededCategory ?? 'facts_and_prefs'
      let newId = generateDeterministicItemId(`${srcAnchor}:${targetCategory}:${cleanText}`)
      let salt = 1
      while (existingIds.has(newId)) {
        newId = generateDeterministicItemId(`${srcAnchor}:${targetCategory}:${cleanText}#${String(salt)}`)
        salt += 1
      }

      const destBucket = buckets.get(targetCategory)!
      const nextExtraMeta: Record<string, string> = {
        ...(carriedExtraMeta ?? {}),
        origin: 'remember',
      }
      if (opts.pinned === true) {
        nextExtraMeta.pinned = 'true'
      } else if (opts.pinned === false) {
        delete nextExtraMeta.pinned
      }
      destBucket.doc = appendAtomicItems(destBucket.doc, [
        {
          id: newId,
          text: cleanText,
          src: [srcAnchor],
          proof: 1,
          since: today,
          ...(supersededId ? { supersedes: supersededId } : {}),
          extraMeta: nextExtraMeta,
        },
      ])
      destBucket.dirty = true

      for (const [cat, st] of buckets.entries()) {
        if (!st.dirty) continue
        cas.write(categoryPaths[cat], serializeAtomicDocument(st.doc), st.initialSha)
      }

      // Refresh derived pages (`CORE.md`, `cognition/*`) + `.snapshots/baseline/` inside the same commit
      // so `MemoryFileWatcher` NEVER mistakes active AI writes for manual `pinned` edits!
      regenerateAgentDerivedPagesSync({
        paths,
        cas,
        todayDate: today,
        activeFacts: extractAtomicItems(buckets.get('facts_and_prefs')!.doc, {
          includeInvalidated: false,
        }),
        activeExperiences: extractAtomicItems(buckets.get('experiences')!.doc, {
          includeInvalidated: false,
        }),
      })

      return {
        saved: true,
        itemId: newId,
        category: targetCategory,
        src: srcAnchor,
        fileRelPath: toPosixRelPath(topology.memoryRootDir, categoryPaths[targetCategory]),
        ...(supersededId ? { supersededItemId: supersededId } : {}),
        ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
        didMutateDisk: true,
      }
    }

    let rawRes: RememberItemResult & { readonly didMutateDisk?: boolean }
    if (coreInfra) {
      const handle = coreInfra.enqueueTask({
        kind: 'memory:remember',
        label: `Persist active memory item for ${agentId}`,
        scopeKey: governanceWriteScopeKey(agentId),
        priority: 'high',
        visibility: 'internal',
        preemptible: false,
        async run(taskCtx) {
          return taskCtx.commit(runSync)
        },
      })
      rawRes = await handle.result
    } else {
      rawRes = runSync()
    }

    const { didMutateDisk, ...publicRes } = rawRes
    // Note (`S-P3-02`): Superseding an item (`invalid_at`) is fact evolution rather than explicit forgetting (`purgedItemIds`);
    // keeping historical recall nodes intact preserves the active session's Prefix KV Cache while `reconcileAgentIndex` drops old item from future recalls.
    if (didMutateDisk) {
      // Preserve Prefix KV Cache for the active session `cleanSid`, while letting newly opened sessions see updated `CORE.md`
      for (const cachedSid of [...frozenPromptCache.keys()]) {
        if (cachedSid !== cleanSid) {
          frozenPromptCache.delete(cachedSid)
        }
      }
      await reconcileAgentIndex(agentId, false, false)
    }

    traceLogger.record({
      kind: 'governance',
      agentId,
      ...(cleanSid ? { sessionId: cleanSid } : {}),
      action: 'memory_remember',
      outcome: publicRes.saved
        ? publicRes.deduplicated
          ? 'deduplicated'
          : 'saved'
        : (publicRes.blockedByMode ?? publicRes.rejectedReason ?? 'rejected'),
      // Never persist raw memory body plaintext in diagnostic governance traces (`M08` / `D2-02`):
      // record only item ID, text length, source anchor, category, and outcome.
      details: {
        category: publicRes.category ?? opts.category ?? 'facts_and_prefs',
        source: publicRes.src ?? srcAnchor,
        textLength: cleanText.length,
        ...(publicRes.itemId ? { itemId: publicRes.itemId } : {}),
        ...(publicRes.supersededItemId ? { supersededItemId: publicRes.supersededItemId } : {}),
        ...(publicRes.redactedSecrets ? { redactedSecrets: publicRes.redactedSecrets } : {}),
      },
    })

    return publicRes
  }

  const rememberItem: ApsisMemoryService['rememberItem'] = opts =>
    rememberItemInternal(opts, false)

  const matchesSessionSrcAnchor = (anchor: string, cleanSid: string): boolean => {
    const trimmed = anchor.trim()
    if (!trimmed) return false
    return (
      trimmed === `s_${cleanSid}` ||
      trimmed === cleanSid ||
      trimmed.startsWith(`s_${cleanSid}#`) ||
      trimmed.startsWith(`${cleanSid}#`)
    )
  }

  const parseQuickNoteTextSet = (markdown: string): ReadonlySet<string> => {
    const set = new Set<string>()
    for (const rawLine of markdown.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('- ')) continue
      const body = trimmed
        .slice(2)
        .replace(/^\[[^\]]+\]\s*/u, '')
        .replace(/\s*<!--\s*id:[^\s>]+\s*-->$/u, '')
        .trim()
      if (body) set.add(body)
    }
    return set
  }

  const resolveSessionItemSource = (params: {
    readonly origin?: string | null
    readonly src: readonly string[]
    readonly cleanSid: string
    readonly category: AtomicItemCategory
    readonly text: string
    readonly quickNoteTexts: ReadonlySet<string>
  }): SessionMemoryItemSource => {
    if (params.origin === 'remember' || params.origin === 'dreaming' || params.origin === 'quick_note') {
      return params.origin
    }
    if (params.quickNoteTexts.has(params.text.trim())) {
      return 'quick_note'
    }
    const matchedAnchors = params.src.filter(a => matchesSessionSrcAnchor(a, params.cleanSid))
    const allBareWithoutTurn =
      matchedAnchors.length > 0 && matchedAnchors.every(a => !a.includes('#'))
    if (allBareWithoutTurn && params.category === 'facts_and_prefs') {
      return 'quick_note'
    }
    const hasTurnRange = matchedAnchors.some(a => /#t\d+-\d+$/u.test(a))
    if (
      hasTurnRange ||
      params.src.length > 1 ||
      params.category === 'shared_facts' ||
      params.category === 'passersby'
    ) {
      return 'dreaming'
    }
    return 'remember'
  }

  const getSessionOpeningMemory: ApsisMemoryService['getSessionOpeningMemory'] = async (
    rawSessionId,
    options,
  ) => {
    const trimmedSid = rawSessionId.trim()
    const cleanSid = trimmedSid.replace(/^s_/, '')
    if (!cleanSid) {
      throw badRequestError('[apsis-memory] Session ID cannot be empty.')
    }

    const explicitAgentIdRaw = options?.agentId?.trim()
    const explicitAgentId = explicitAgentIdRaw ? assertSafeAgentSlug(explicitAgentIdRaw) : undefined

    const normalizeSlugSafe = (raw?: string): string | undefined => {
      const candidate = raw?.trim()
      if (!candidate) return undefined
      try {
        return assertSafeAgentSlug(candidate)
      } catch {
        return undefined
      }
    }

    interface ReadOnlyObservedSession {
      readonly header?: Session['header']
      readonly events: readonly SessionEvent[]
      readonly surfaceNodes?: readonly number[]
      readonly surfaceFoldFailed?: boolean
      readonly inheritedEventCount: number
    }

    const inspectReadOnlyGovernance = (
      liveSession: Session | undefined,
      coldObserved: ReadOnlyObservedSession | undefined,
    ) => {
      const ledgerSnap = readSessionLineageLedgerReadOnly(topology.sessionLineageFile)
      const ledger = ledgerSnap.ledger
      const ledgerCorrupt = ledgerSnap.status === 'corrupt'
      const ledgerNeedsRebuild = ledgerSnap.needsRebuild
      const lookupLedger = (id: string): PersistedSessionLineageEntry | undefined => {
        const c = id.trim().replace(/^s_/, '')
        return ledger.sessions[c] ?? ledger.sessions[id]
      }
      const entry = lookupLedger(trimmedSid) ?? lookupLedger(cleanSid)
      const header = liveSession?.header ?? coldObserved?.header
      const events = liveSession ? readSessionEventsStrict(liveSession) : (coldObserved?.events ?? [])
      const inheritedCut = liveSession
        ? Number(liveSession.inheritedEventCount ?? 0)
        : (coldObserved?.inheritedEventCount ?? 0)
      const logMeta = events.length > 0 ? extractSessionLogGovernanceMeta(events, inheritedCut) : undefined

      const isSubagent =
        (liveSession ? isSubagentSession(liveSession) : false) ||
        header?.origin === 'subagent' ||
        entry?.origin === 'subagent'

      const isGroup =
        groupSessionIds.has(cleanSid) ||
        groupSessionIds.has(trimmedSid) ||
        entry?.isGroupSession === true ||
        entry?.modeReason === 'group' ||
        logMeta?.isGroupSession === true ||
        isGroupHeaderOrEvents(header as { origin?: string } | undefined, events)

      // Pure read-only authoritative agent binding resolution along parentSession chain (no hydrate/write!)
      // Recognizes both `@apsis-ai/memory` bindings and `@apsis-ai/agent-profile` bindings (`UX4-P1-02`).
      let authoritativeAgentId: string | undefined
      let ownershipAmbiguous = false
      {
        const visited = new Set<string>()
        let curSid: string | undefined = cleanSid
        let curRawSid: string | undefined = trimmedSid
        let hop = 0
        while (curSid && visited.size < 16) {
          if (visited.has(curSid)) break
          visited.add(curSid)
          const hopLive: Session | undefined =
            hop === 0
              ? liveSession
              : (lookupLiveSession(curRawSid ?? curSid) ?? lookupLiveSession(curSid))
          const hopEntry: PersistedSessionLineageEntry | undefined =
            lookupLedger(curRawSid ?? curSid) ?? lookupLedger(curSid)
          const hopEvents: readonly SessionEvent[] =
            hop === 0
              ? events
              : hopLive
                ? readSessionEventsStrict(hopLive)
                : []
          const hopInherited =
            hop === 0
              ? inheritedCut
              : hopLive
                ? Number(hopLive.inheritedEventCount ?? 0)
                : 0
          const hopLogMeta =
            hop === 0
              ? logMeta
              : hopEvents.length > 0
                ? extractSessionLogGovernanceMeta(hopEvents, hopInherited)
                : undefined

          const hopStarted =
            sessionStartedCache.has(curSid) ||
            (curRawSid ? sessionStartedCache.has(curRawSid) : false) ||
            Boolean(hopEntry?.rootUserMessageId) ||
            Boolean(hopLogMeta?.sawTurnStart) ||
            hopEvents.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')
          const pendingColdAgent =
            !hopStarted && hopEntry?.pendingAgentSyncToLog === true
              ? normalizeSlugSafe(hopEntry.agentId)
              : undefined

          // Real log binding ALWAYS beats hot cache unless an unstarted cold rebind is pending (`UX4-P1-02`).
          const memoryBound =
            pendingColdAgent ??
            normalizeSlugSafe(hopLogMeta?.agentId) ??
            normalizeSlugSafe(sessionAgentBindings.get(curSid)) ??
            (curRawSid ? normalizeSlugSafe(sessionAgentBindings.get(curRawSid)) : undefined) ??
            normalizeSlugSafe(hopEntry?.agentId)
          const profileBound = normalizeSlugSafe(hopLogMeta?.profileAgentId)
          if (memoryBound && profileBound && memoryBound !== profileBound) {
            ownershipAmbiguous = true
            break
          }
          const bound = memoryBound ?? profileBound
          if (bound) {
            authoritativeAgentId = bound
            break
          }

          const hopHeader: Session['header'] | undefined = hop === 0 ? header : hopLive?.header
          const nextParentRaw: string | undefined =
            (hopHeader?.parentSession ? String(hopHeader.parentSession) : undefined) ??
            hopEntry?.parentSessionId
          const nextParentClean: string | undefined = nextParentRaw?.trim().replace(/^s_/, '')
          curRawSid = nextParentRaw?.trim()
          curSid = nextParentClean
          hop += 1
        }
      }

      // Pure read-only mode & modeReason resolution (zero side effects; reuses single ledgerSnap)
      const pendingDel =
        ledgerSnap.pendingDeleteSet.has(cleanSid) || ledgerSnap.pendingDeleteSet.has(trimmedSid)
      const isSeededFork =
        (liveSession ? isSeededForkSession(liveSession, events) : false) ||
        (!liveSession &&
          coldObserved !== undefined &&
          (Boolean(header?.parentSession) ||
            coldObserved.inheritedEventCount > 0 ||
            events.some(ev => {
              const rec = pluginRecordOf(ev) as { type?: string } | undefined
              return rec?.type === 'plugin:apsis-memory/fork-marker'
            }))) ||
        Boolean(entry?.isSeededFork)
      const isBtwFork = Boolean(logMeta?.isBtwSession || entry?.isBtwSession)
      const isMonotonicFork = isSeededFork || isBtwFork

      const parentChainHasIncognito = (): boolean => {
        const visited = new Set<string>([cleanSid])
        let parentRaw: string | undefined =
          (header?.parentSession ? String(header.parentSession) : undefined) ?? entry?.parentSessionId
        while (parentRaw && visited.size < 16) {
          const pClean = parentRaw.trim().replace(/^s_/, '')
          if (!pClean || visited.has(pClean)) break
          visited.add(pClean)
          const pLive = lookupLiveSession(parentRaw) ?? lookupLiveSession(pClean)
          const pEntry = lookupLedger(parentRaw) ?? lookupLedger(pClean)
          const pMode = sessionModes.get(pClean) ?? sessionModes.get(parentRaw) ?? pEntry?.mode
          if (pMode === 'incognito') return true
          if (pLive) {
            const pEvents = readSessionEventsStrict(pLive)
            if (pEvents.length > 0) {
              const pMeta = extractSessionLogGovernanceMeta(pEvents, 0)
              if (pMeta.mode === 'incognito') return true
            }
          }
          parentRaw =
            (pLive?.header?.parentSession ? String(pLive.header.parentSession) : undefined) ??
            pEntry?.parentSessionId
        }
        return false
      }

      const hasStartedTurns =
        sessionStartedCache.has(cleanSid) ||
        sessionStartedCache.has(trimmedSid) ||
        Boolean(entry?.rootUserMessageId) ||
        Boolean(logMeta?.sawTurnStart) ||
        events.some(ev => ev.type === 'turn/start' || ev.type === 'user/message')

      const fullLogIncognito =
        events.length > 0 && extractSessionLogGovernanceMeta(events, 0).mode === 'incognito'

      const liveExplicitMode =
        sessionModes.get(cleanSid) ?? sessionModes.get(trimmedSid)
      const liveExplicitReason =
        sessionModeReasons.get(cleanSid) ?? sessionModeReasons.get(trimmedSid)
      const hasPendingColdMode =
        !hasStartedTurns && entry?.pendingModeSyncToLog === true && Boolean(entry?.mode)
      const explicitIncognito = hasPendingColdMode
        ? (liveExplicitMode ?? entry?.mode) === 'incognito'
        : liveExplicitMode === 'incognito' ||
          entry?.mode === 'incognito' ||
          logMeta?.mode === 'incognito' ||
          fullLogIncognito

      let mode: SessionMemoryMode
      let modeReason: SessionMemoryModeReason | undefined

      if (isGroup) {
        const envIncognito = events.some(ev => {
          const rec = pluginRecordOf(ev) as
            | { type?: string; data?: { readonly memoryMode?: unknown } }
            | undefined
          return rec?.type === 'plugin:apsis-group-chat/session' && rec.data?.memoryMode === 'incognito'
        })
        const groupIncognito = explicitIncognito || envIncognito
        mode = groupIncognito ? 'incognito' : 'readonly'
        modeReason = groupIncognito
          ? (liveExplicitReason ?? entry?.modeReason ?? logMeta?.modeReason ?? 'user')
          : 'group'
      } else if (isSubagent) {
        const inheritedIncognito = explicitIncognito || parentChainHasIncognito()
        mode = inheritedIncognito ? 'incognito' : 'readonly'
        modeReason = inheritedIncognito ? 'user' : undefined
      } else if (isMonotonicFork) {
        const forkIncognito = explicitIncognito || parentChainHasIncognito()
        mode = forkIncognito ? 'incognito' : 'readonly'
        modeReason = forkIncognito
          ? (liveExplicitReason ?? entry?.modeReason ?? logMeta?.modeReason ?? 'user')
          : (liveExplicitReason ?? entry?.modeReason ?? logMeta?.modeReason ?? 'fork_readonly')
      } else if (explicitIncognito) {
        // Explicit incognito (including cold `setSessionMode` updates persisted only in
        // `sessionModes` / lineage) MUST override any stale historical `write` log record (`UX4-P1-03`).
        mode = 'incognito'
        modeReason = liveExplicitReason ?? entry?.modeReason ?? logMeta?.modeReason ?? 'user'
      } else if (hasPendingColdMode && (liveExplicitMode ?? entry?.mode)) {
        const pendingResolved = liveExplicitMode ?? entry!.mode!
        mode = pendingDel && pendingResolved === 'write' ? 'readonly' : pendingResolved
        modeReason = liveExplicitReason ?? entry?.modeReason ?? 'user'
      } else {
        const wasLegacyReasonlessMisLock =
          entry?.mode === 'readonly' &&
          entry?.modeReason === undefined &&
          logMeta?.modeReason !== 'user' &&
          !logMeta?.sawBlankUserReadonly &&
          !(liveExplicitMode === 'readonly' && liveExplicitReason === 'user')
        const wasMisLockedMainline =
          (logMeta?.mode === 'readonly' && logMeta.modeReason === 'fork_readonly') ||
          (entry?.mode === 'readonly' && entry.modeReason === 'fork_readonly') ||
          wasLegacyReasonlessMisLock
        if (wasMisLockedMainline && liveExplicitMode !== 'readonly') {
          mode = pendingDel ? 'readonly' : 'write'
          modeReason = 'user'
        } else {
          const resolved =
            logMeta?.mode ??
            liveExplicitMode ??
            entry?.mode ??
            getDefaultSessionMemoryMode()
          mode = pendingDel && resolved === 'write' ? 'readonly' : resolved
          modeReason =
            logMeta?.modeReason ??
            liveExplicitReason ??
            entry?.modeReason ??
            (mode !== 'write' && logMeta?.sawBlankUserReadonly ? 'user' : undefined)
        }
      }

      return {
        entry,
        events,
        isSubagent,
        isGroup,
        ledgerCorrupt,
        ledgerNeedsRebuild,
        ownershipAmbiguous,
        authoritativeAgentId,
        mode,
        modeReason,
        hasStartedTurns,
      }
    }

    const resolveEffectiveAgentId = (
      authoritativeAgentId: string | undefined,
      hasCommittedOrStarted: boolean,
    ): string => {
      // Authoritative session/log/lineage owner ALWAYS takes precedence over caller-supplied `agentId`.
      // A started session without an explicit binding belongs to the default agent, not an arbitrary slug.
      if (authoritativeAgentId) return authoritativeAgentId
      if (hasCommittedOrStarted) return getDefaultAgentId()
      return explicitAgentId ?? getDefaultAgentId()
    }

    const buildEmpty = (
      status: SessionOpeningMemoryStatus,
      resolvedAgentId: string,
      overrideMode: SessionMemoryMode,
      overrideReason: SessionMemoryModeReason | undefined,
    ): SessionOpeningMemorySnapshot => ({
      sessionId: trimmedSid,
      agentId: resolvedAgentId,
      status,
      mode: overrideMode,
      ...(overrideReason ? { modeReason: overrideReason } : {}),
      sharePublicFacts: isSharePublicFactsEnabled(),
      coreMarkdown: '',
      coreLineCount: 0,
      sharedFacts: [],
      handoffEntries: [],
      soloAwaySummary: null,
    })

    const initialLive = lookupLiveSession(trimmedSid) ?? lookupLiveSession(cleanSid)
    const preGov = inspectReadOnlyGovernance(initialLive, undefined)
    const preAgentId = resolveEffectiveAgentId(preGov.authoritativeAgentId, preGov.hasStartedTurns)

    if (!isMemoryEnabled()) {
      return buildEmpty('disabled', preAgentId, preGov.mode, preGov.modeReason)
    }
    if (preGov.mode === 'incognito') {
      return buildEmpty('incognito', preAgentId, 'incognito', preGov.modeReason)
    }
    if (preGov.isSubagent) {
      return buildEmpty('committed', preAgentId, preGov.mode, preGov.modeReason)
    }
    if (preGov.isGroup) {
      return buildEmpty('group_ephemeral', preAgentId, preGov.mode, preGov.modeReason ?? 'group')
    }
    if (preGov.ledgerCorrupt) {
      // Corrupt lineage ledger is indeterminate — fail closed without writing disk or assembling preview (`UX4-P2-01`).
      return buildEmpty('committed', preAgentId, preGov.mode, preGov.modeReason)
    }

    let coldObserved: ReadOnlyObservedSession | undefined
    let coldConfirmedNotFound = false
    let liveAfterAwait: Session | undefined = initialLive
    let coldReadSettled = true

    if (!liveAfterAwait) {
      // Retry cold read if the session mutated, resumed, or closed while an async read was in flight (`UX4-P1-02`/`03`).
      // If concurrent mutations exhaust retries, fail closed instead of returning a stale snapshot (`R6-P2-03`).
      coldReadSettled = false
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const genBefore = sessionMutationGen.get(cleanSid) ?? 0
        const coldRes = await readColdSessionSnapshotAsync(trimmedSid, { includeSurface: true })
        if (!coldRes.queryAvailable) {
          // Without `sessionQuery`, we cannot verify whether a non-live session is an unloaded subagent,
          // incognito session, or started session — never leak foreground partner preview.
          return buildEmpty('committed', preAgentId, preGov.mode, preGov.modeReason)
        }
        coldObserved = coldRes.observed
        coldConfirmedNotFound = coldRes.confirmedNotFound
        liveAfterAwait = lookupLiveSession(trimmedSid) ?? lookupLiveSession(cleanSid)
        if (liveAfterAwait) {
          coldReadSettled = true
          break
        }
        const genAfter = sessionMutationGen.get(cleanSid) ?? 0
        if (genAfter === genBefore) {
          coldReadSettled = true
          break
        }
      }
    }

    if (!coldReadSettled) {
      return buildEmpty('committed', '', preGov.mode, preGov.modeReason)
    }

    // Re-check live governance & global memory toggle AFTER any async `await` (`UX4-P1-03`)!
    const gov = inspectReadOnlyGovernance(liveAfterAwait, coldObserved)

    const committedFromEvents = liveAfterAwait
      ? extractLatestCommittedMemorySnapshotFromEvents(
          gov.events,
          Array.isArray(liveAfterAwait.surface?.nodes) ? liveAfterAwait.surface.nodes : undefined,
        )
      : coldObserved
        ? coldObserved.surfaceFoldFailed
          ? ''
          : extractLatestCommittedMemorySnapshotFromEvents(
              coldObserved.events,
              coldObserved.surfaceNodes,
            )
        : undefined

    const agentId = resolveEffectiveAgentId(
      gov.authoritativeAgentId,
      committedFromEvents !== undefined || gov.hasStartedTurns,
    )
    const sharePublicFacts = isSharePublicFactsEnabled()

    if (!isMemoryEnabled()) {
      return buildEmpty('disabled', agentId, gov.mode, gov.modeReason)
    }
    if (gov.mode === 'incognito') {
      return buildEmpty('incognito', agentId, 'incognito', gov.modeReason)
    }
    if (gov.isSubagent) {
      return buildEmpty('committed', agentId, gov.mode, gov.modeReason)
    }
    if (gov.isGroup) {
      return buildEmpty('group_ephemeral', agentId, gov.mode, gov.modeReason ?? 'group')
    }
    if (gov.ledgerCorrupt) {
      return buildEmpty('committed', agentId, gov.mode, gov.modeReason)
    }
    if (gov.ownershipAmbiguous) {
      // Intercept conflicting memory vs profile ownership BEFORE returning any committed or cached CORE (`UX4-P1-02`).
      return buildEmpty('committed', '', gov.mode, gov.modeReason)
    }

    // Only treat `frozenPromptCache` as a committed snapshot when the session has ACTUALLY started turns,
    // governance is healthy, AND the cached `agentId` + `mode` still match the current session state!
    // Unstarted sessions that merely pre-assembled `systemPrompt` before Turn 1 remain live previews
    // (subject to `gov.ledgerNeedsRebuild` and dynamic rebinding/mode changes).
    let committedSnapshot = committedFromEvents
    if (
      committedSnapshot === undefined &&
      gov.hasStartedTurns &&
      !gov.ledgerNeedsRebuild &&
      (liveAfterAwait || coldObserved)
    ) {
      const cached =
        (liveAfterAwait ? frozenPromptCache.get(String(liveAfterAwait.id)) : undefined) ??
        frozenPromptCache.get(trimmedSid) ??
        frozenPromptCache.get(cleanSid)
      if (cached !== undefined && cached.agentId === agentId && cached.mode === gov.mode) {
        committedSnapshot = cached.prompt
      }
    }
    if (committedSnapshot === undefined && gov.hasStartedTurns) {
      committedSnapshot = ''
    }

    if (committedSnapshot !== undefined) {
      const parsed = parseFrozenMemoryPromptSection(committedSnapshot)
      return {
        sessionId: trimmedSid,
        agentId,
        status: 'committed',
        mode: gov.mode,
        ...(gov.modeReason ? { modeReason: gov.modeReason } : {}),
        sharePublicFacts,
        coreMarkdown: parsed.coreMarkdown,
        coreLineCount: parsed.coreLineCount,
        sharedFacts: parsed.sharedFacts,
        handoffEntries: parsed.handoffEntries,
        soloAwaySummary: parsed.soloAwaySummary,
        recentJournal: parsed.recentJournal ?? null,
      }
    }

    // Only genuinely unstarted foreground sessions with trusted lineage and unambiguous ownership may assemble a preview.
    // While `.governance-meta.json` flags `lineageQuarantinedNeedsRebuild: true` (`UX4-P2-01`), stay fail-closed.
    if (
      gov.ledgerNeedsRebuild ||
      (!liveAfterAwait && !coldObserved && !coldConfirmedNotFound)
    ) {
      return buildEmpty('committed', agentId, gov.mode, gov.modeReason)
    }

    // Blank / unstarted foreground session: assemble a pure read-only preview via the exact same
    // filtering and caps used by `apsis:memory-core`, without touching disk or scaffolding folders.
    const paths = topology.forAgent(agentId)
    const sharedMarkdown =
      sharePublicFacts && existsSync(topology.sharedFactsFile)
        ? readFileWithShaReadOnly(topology.sharedFactsFile).content
        : ''
    const coreMarkdown = existsSync(paths.coreFile)
      ? readFileWithShaReadOnly(paths.coreFile).content
      : ''
    const handoffMarkdown = existsSync(paths.handoffFile)
      ? readFileWithShaReadOnly(paths.handoffFile).content
      : ''
    const handoffDoc = parseHandoffDocument(handoffMarkdown)
    const awayEnabled = readVolatile(
      liveCfg().enableAwaySoloSummary ?? config.enableAwaySoloSummary,
      true,
    )
    const soloAwaySummary =
      awayEnabled && existsSync(paths.itemFiles.experiences)
        ? buildSoloAwayMicroSummary(readFileWithShaReadOnly(paths.itemFiles.experiences).content)
        : null

    const previewPrompt = buildFrozenMemoryPromptSection({
      ...openingJournal(agentId),
      sharedFactsMarkdown: sharedMarkdown,
      coreMarkdown,
      handoffDoc,
      currentSessionId: liveAfterAwait ? String(liveAfterAwait.id) : trimmedSid,
      soloAwaySummary,
      maxCoreLines: 200,
      maxSharedItems: 12,
      includeUsageGuide: false,
      sessionMode: gov.mode === 'readonly' ? 'readonly' : 'write',
    })
    const parsedPreview = parseFrozenMemoryPromptSection(previewPrompt)

    return {
      sessionId: trimmedSid,
      agentId,
      status: 'preview',
      mode: gov.mode,
      ...(gov.modeReason ? { modeReason: gov.modeReason } : {}),
      sharePublicFacts,
      coreMarkdown: parsedPreview.coreMarkdown,
      coreLineCount: parsedPreview.coreLineCount,
      sharedFacts: parsedPreview.sharedFacts,
      handoffEntries: parsedPreview.handoffEntries,
      soloAwaySummary: parsedPreview.soloAwaySummary,
      recentJournal: parsedPreview.recentJournal ?? null,
    }
  }

  const listSessionItems: ApsisMemoryService['listSessionItems'] = async (
    rawSessionId,
    options,
  ) => {
    const trimmedRaw = rawSessionId.trim()
    const cleanSid = normalizeLineageSessionKey(trimmedRaw)
    if (!cleanSid) {
      throw badRequestError('[apsis-memory] Session ID cannot be empty.')
    }

    const sessionCtx = await resolveSessionContextAsync(trimmedRaw)
    if (!sessionCtx.liveSession && sessionCtx.hasColdStore && !sessionCtx.queryAvailable) {
      throw conflictError(
        'Session query service is unavailable; cannot verify cold session ownership for listing items.',
      )
    }
    if (sessionCtx.conflict) {
      throw createOwnershipPermissionError(
        `[apsis-memory] Session "${trimmedRaw}" has conflicting agent ownership; refusing session item read.`,
      )
    }
    const agentId = assertSafeAgentSlug(options?.agentId ?? sessionCtx.agentId)
    if (options?.agentId && sessionCtx.authoritative && agentId !== sessionCtx.agentId) {
      return []
    }
    const includeInvalidated = Boolean(options?.includeInvalidated)
    const includeShared = isSharePublicFactsEnabled()
    const paths = topology.forAgent(agentId)

    const quickNoteTexts = existsSync(paths.quickNotesFile)
      ? parseQuickNoteTextSet(readFileWithShaReadOnly(paths.quickNotesFile).content)
      : new Set<string>()

    // 1. Collect plaintext disk items (strictly read-only; works without SQLite and detects unindexed edits)
    const diskTargets: { readonly absPath: string; readonly category: AtomicItemCategory }[] = [
      ...(includeShared
        ? [{ absPath: topology.sharedFactsFile, category: 'shared_facts' as const }]
        : []),
      { absPath: paths.itemFiles.facts_and_prefs, category: 'facts_and_prefs' },
      { absPath: paths.itemFiles.experiences, category: 'experiences' },
      { absPath: paths.itemFiles.observations, category: 'observations' },
      { absPath: paths.itemFiles.passersby, category: 'passersby' },
    ]

    interface DiskCandidate {
      readonly itemId: string
      readonly text: string
      readonly category: AtomicItemCategory
      readonly src: readonly string[]
      readonly sinceDate?: string
      readonly supersedes?: string
      readonly invalidAt: string | null
      readonly origin?: string
      readonly updatedAt: number
      readonly orderIdx: number
    }

    const diskById = new Map<string, DiskCandidate>()
    let scannedAnyDiskFile = false
    let orderIdx = 0
    for (const target of diskTargets) {
      if (!existsSync(target.absPath)) continue
      scannedAnyDiskFile = true
      const readRes = readFileWithShaReadOnly(target.absPath)
      if (!readRes.exists) continue
      const fileMtimeMs = readRes.mtimeMs
      const parsed = parseAtomicDocument(readRes.content)
      for (const item of extractAtomicItems(parsed, { includeInvalidated: true })) {
        if (!item.src.some(a => matchesSessionSrcAnchor(a, cleanSid))) continue
        orderIdx += 1
        const parsedSinceMs = Date.parse(item.since)
        const fallbackTs = fileMtimeMs > 0 ? fileMtimeMs : Number.isNaN(parsedSinceMs) ? 0 : parsedSinceMs
        diskById.set(item.id, {
          itemId: item.id,
          text: item.text,
          category: target.category,
          src: item.src,
          ...(item.since ? { sinceDate: item.since } : {}),
          ...(item.supersedes ? { supersedes: item.supersedes } : {}),
          invalidAt: item.invalidAt ?? null,
          ...(item.extraMeta?.origin ? { origin: item.extraMeta.origin } : {}),
          updatedAt: fallbackTs,
          orderIdx,
        })
      }
    }

    // 2. M1: Only query an ALREADY-INITIALIZED live SQLite worker for this agent — NEVER spawn a fresh worker
    // or open/migrate SQLite just to serve a pure read-only `list_session_items` request!
    const existingWorker = workerClients.get(agentId)
    let sqliteRows: Awaited<ReturnType<MemoryIndexWorkerClient['listSessionItems']>> | null = null
    if (existingWorker && existsSync(paths.sqliteIndexFile) && !disposed) {
      try {
        sqliteRows = await existingWorker.listSessionItems({
          sessionId: cleanSid,
          includeInvalidated: true,
          includeShared,
          timeoutMs: 2_000,
        })
      } catch {
        sqliteRows = null
      }
    }

    interface RankedSummary {
      readonly summary: SessionMemoryItemSummary
      readonly updatedAt: number
      readonly sortTie: number
    }

    const ranked: RankedSummary[] = []
    const emittedIds = new Set<string>()
    const sqliteCount = sqliteRows?.length ?? 0

    if (sqliteRows && sqliteRows.length > 0) {
      for (let i = 0; i < sqliteRows.length; i += 1) {
        const row = sqliteRows[i]!
        // Read journal entries from current plaintext after the session permission recheck below.
        if (row.category === 'journal') continue
        const disk = diskById.get(row.itemId)
        // If disk files exist and this item was deleted from disk before reconcile, skip stale SQLite ghost
        if (scannedAnyDiskFile && !disk) {
          continue
        }
        const effectiveInvalidAt = disk ? disk.invalidAt : (row.invalidAt ?? null)
        if (!includeInvalidated && effectiveInvalidAt) {
          emittedIds.add(row.itemId)
          continue
        }
        const effectiveText = disk ? disk.text : row.text
        const effectiveCategory = disk ? disk.category : row.category
        const effectiveSrc = disk ? disk.src : row.src
        const effectiveSince = disk?.sinceDate ?? row.sinceDate
        const effectiveSupersedes = disk?.supersedes ?? row.supersedes
        const effectiveOrigin = disk?.origin ?? row.origin ?? null
        const source = resolveSessionItemSource({
          origin: effectiveOrigin,
          src: effectiveSrc,
          cleanSid,
          category: effectiveCategory,
          text: effectiveText,
          quickNoteTexts,
        })
        const updatedAt = row.updatedAt || disk?.updatedAt || 0
        emittedIds.add(row.itemId)
        ranked.push({
          summary: {
            itemId: row.itemId,
            text: effectiveText,
            category: effectiveCategory,
            src: effectiveSrc,
            ...(effectiveSince ? { sinceDate: effectiveSince } : {}),
            ...(effectiveSupersedes ? { supersedes: effectiveSupersedes } : {}),
            invalidAt: effectiveInvalidAt,
            updatedAt,
            source,
          },
          updatedAt,
          sortTie: sqliteCount - i,
        })
      }
    }

    // Include disk-only items (when SQLite is missing/unavailable OR when disk has newer unindexed writes)
    for (const disk of diskById.values()) {
      if (emittedIds.has(disk.itemId)) continue
      if (!includeInvalidated && disk.invalidAt) continue
      const source = resolveSessionItemSource({
        origin: disk.origin ?? null,
        src: disk.src,
        cleanSid,
        category: disk.category,
        text: disk.text,
        quickNoteTexts,
      })
      emittedIds.add(disk.itemId)
      ranked.push({
        summary: {
          itemId: disk.itemId,
          text: disk.text,
          category: disk.category,
          src: disk.src,
          ...(disk.sinceDate ? { sinceDate: disk.sinceDate } : {}),
          ...(disk.supersedes ? { supersedes: disk.supersedes } : {}),
          invalidAt: disk.invalidAt,
          updatedAt: disk.updatedAt,
          source,
        },
        updatedAt: disk.updatedAt,
        sortTie: sqliteCount + disk.orderIdx,
      })
    }

    let journalAllowed = sessionCtx.mode !== 'incognito' && !sessionCtx.isGroup &&
      !sessionCtx.isSubagent && !sessionCtx.governanceCorrupt
    // Re-check live/cold ownership, explicit-agent match & query availability before returning private items (`R6-P1-01`, `R7-P1-02`, `R7-P1-07`).
    const liveAtReturn = lookupLiveSession(trimmedRaw)
    if (liveAtReturn) {
      journalAllowed &&= getSessionMode(liveAtReturn) !== 'incognito' && !isSharedGroupSession(liveAtReturn)
      const ownerAtReturn = resolveAgentOwnershipForSession(liveAtReturn)
      if (ownerAtReturn.conflict) {
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${trimmedRaw}" ownership became conflicting during item listing.`,
        )
      }
      if (ownerAtReturn.agentId && ownerAtReturn.agentId !== agentId) {
        if (options?.agentId) {
          return []
        }
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${trimmedRaw}" ownership changed during item listing.`,
        )
      }
    } else if ((sessionMutationGen.get(cleanSid) ?? 0) !== sessionCtx.mutationGen) {
      const recheck = await resolveSessionContextAsync(trimmedRaw)
      if (!recheck.liveSession && recheck.hasColdStore && !recheck.queryAvailable) {
        throw conflictError(
          'Session query service became unavailable during item listing; refusing unverified cold result.',
        )
      }
      if (recheck.conflict) {
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${trimmedRaw}" ownership became conflicting during item listing.`,
        )
      }
      journalAllowed &&= recheck.mode !== 'incognito' && !recheck.isGroup && !recheck.isSubagent &&
        !recheck.governanceCorrupt
      if (!options?.agentId && recheck.agentId !== agentId) {
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${trimmedRaw}" ownership changed during item listing.`,
        )
      }
      if (options?.agentId && recheck.authoritative && agentId !== recheck.agentId) {
        return []
      }
    }
    if (journalAllowed && isMemoryEnabled() && !disposed) {
      // Narrow disk reads to SQLite-indexed candidate dates (+ recent 2 days for unindexed fresh writes)
      // when a hydrated worker is available; fall back to full date scan when index is absent/cold.
      let candidateDates: string[] | undefined
      if (sqliteRows !== null && hydratedAgentIds.has(agentId)) {
        const dateSet = new Set<string>()
        for (const row of sqliteRows) {
          if (row.category !== 'journal') continue
          const d = row.sinceDate ?? journalDateFromId(row.itemId)
          if (d && isJournalDate(d)) dateSet.add(d)
        }
        const nowMs = Date.now()
        dateSet.add(new Date(nowMs).toISOString().slice(0, 10))
        dateSet.add(new Date(nowMs - 86_400_000).toISOString().slice(0, 10))
        candidateDates = [...dateSet].sort().reverse()
      }
      let journalOrder = 0
      for (const { entry, mtimeMs } of iterateJournal(topology.memoryRootDir, paths, candidateDates)) {
        const src = entry.src.split(',')
        if (!src.some(anchor => matchesSessionSrcAnchor(anchor, cleanSid))) continue
        ranked.push({
          summary: {
            itemId: entry.entryId, text: entry.text, category: 'journal', sinceDate: entry.date,
            source: 'dreaming', src, updatedAt: mtimeMs,
          },
          updatedAt: mtimeMs, sortTie: --journalOrder,
        })
      }
    }
    ranked.sort((a, b) => b.updatedAt - a.updatedAt || b.sortTie - a.sortTie)
    // Re-check live sharing permission after async SQLite query so disabling sharing mid-call never leaks shared items (`R5-P2-01`).
    const allowSharedAtReturn = isSharePublicFactsEnabled()
    return ranked
      .map(entry => entry.summary)
      .filter(item => allowSharedAtReturn || item.category !== 'shared_facts')
  }

  // --- Step 2B-2 Governance, Cascade Deletion, Tombstones & Growth Card Implementations ---

  const reconcileSessionTurnReplacement: ApsisMemoryService['reconcileSessionTurnReplacement'] =
    async opts => {
      const cleanSid = opts.sessionId.replace(/^s_/, '')
      const agentId = assertSafeAgentSlug(
        opts.agentId ?? sessionAgentBindings.get(cleanSid) ?? getDefaultAgentId(),
      )
      const coreInfra = getCoreInfra()
      // Bump ONLY this agent's background Dreaming generation (`agent:${agentId}`); NEVER bump
      // other agents or governance-write scopes (`apsis-memory:governance:*`) so interleaved user
      // governance operations across partners never fail with `StaleGenerationError` (`M04`/`M06`)!
      if (coreInfra) {
        coreInfra.bumpGeneration(`agent:${agentId}`)
      }

      const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
      const sharePublicFacts = isSharePublicFactsEnabled()

      const runSync = (): LinearTurnReplacementResult =>
        executeLinearTurnReplacementSync({
          agentId,
          onJournalRemoved: id => purgedItemIds.add(id),
          sessionId: cleanSid,
          replacedTurnNumbers: opts.replacedTurnNumbers,
          ...(opts.rewindDreamSeqTo === undefined
            ? {}
            : { rewindDreamSeqTo: opts.rewindDreamSeqTo }),
          topology,
          cas,
          sharePublicFacts,
          todayDate,
        })

      let res: LinearTurnReplacementResult
      if (coreInfra) {
        const handle = coreInfra.enqueueTask({
          kind: 'memory:turn-replacement',
          label: `Invalidate replaced turns for ${cleanSid.slice(0, 8)}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runSync)
          },
        })
        res = await handle.result
      } else {
        res = runSync()
      }

      for (const id of res.invalidatedItemIds) {
        purgedItemIds.add(id)
      }
      redactPurgedRecallsAcrossLiveSessions()
      frozenPromptCache.clear()
      await reconcileAgentIndex(agentId, true, false)
      // Broadcast shared-fact invalidation/pruning across ALL warmed sibling agents (`M04`)
      // so other roles' SQLite indexes are marked stale and rebuilt immediately!
      if (res.sharedFactsMutated) {
        await broadcastSharedFactsMutation(agentId)
      }
      return res
    }

  const reconcileReplacementEvent: ApsisMemoryService['reconcileReplacementEvent'] = (
    sessionOrId,
    replacementEvent,
  ) => {
    if (!isUserConversationReplacementEvent(replacementEvent)) {
      return Promise.resolve(null)
    }
    const liveSession = lookupLiveSession(sessionOrId)
    const cleanSid = (
      typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    )
      .trim()
      .replace(/^s_/, '')
    if (!cleanSid) return Promise.resolve(null)
    if (isSubagentSession(liveSession) || isSharedGroupSession(liveSession ?? cleanSid)) {
      return Promise.resolve(null)
    }

    const dedupeKey = `${cleanSid}:${String(replacementEvent.seq)}`
    const existing = replacementRollbackPromises.get(dedupeKey)
    if (existing) return existing

    const events = liveSession ? readSessionEventsSafe(liveSession) : []
    const parsedRep = extractReplacedTurnsFromLog(events, replacementEvent)
    if (!parsedRep || parsedRep.replacedTurnNumbers.length === 0) {
      return Promise.resolve(null)
    }

    const repOwnership = resolveAgentOwnershipForSession(liveSession ?? cleanSid)
    if (repOwnership.conflict) {
      return Promise.resolve(null)
    }
    const agentId = repOwnership.agentId || getDefaultAgentId()
    frozenPromptCache.delete(cleanSid)

    const taskPromise = reconcileSessionTurnReplacement({
      sessionId: cleanSid,
      agentId,
      replacedTurnNumbers: parsedRep.replacedTurnNumbers,
      rewindDreamSeqTo: Math.max(0, parsedRep.startSeq - 1),
    })

    // Prevent unhandled rejection noise when triggered only via fire-and-forget `session/event`,
    // while keeping `taskPromise` itself rejecting for any explicit `await` caller (`H4`)!
    taskPromise.catch(() => {})

    replacementRollbackPromises.set(dedupeKey, taskPromise)
    if (replacementRollbackPromises.size > 64) {
      const oldestKey = replacementRollbackPromises.keys().next().value
      if (oldestKey !== undefined) replacementRollbackPromises.delete(oldestKey)
    }

    // Drop failed entries after a microtask so an explicit retry (`M2`) re-attempts the rollback cleanly!
    void taskPromise.then(
      () => {},
      () => {
        queueMicrotask(() => {
          if (replacementRollbackPromises.get(dedupeKey) === taskPromise) {
            replacementRollbackPromises.delete(dedupeKey)
          }
        })
      },
    )

    return taskPromise
  }

  const resolveCascadeScopeForSession = async (
    rawSessionId: string,
    opts?: { readonly agentId?: string },
  ) => {
    const cleanSid = rawSessionId.trim().replace(/^s_/, '')
    if (!cleanSid) {
      throw badRequestError('[apsis-memory] Session ID cannot be empty.')
    }

    const liveTarget = lookupLiveSession(cleanSid)
    if (liveTarget) {
      hydrateSessionFromLog(liveTarget)
    }

    const lineageLedger = loadSessionLineageLedger(topology.sessionLineageFile)
    const existingPending = lineageLedger.sessions[cleanSid]?.pendingDelete ?? undefined
    const persistedBoundAgent =
      existingPending?.primaryAgentId ??
      sessionAgentBindings.get(cleanSid) ??
      lineageLedger.sessions[cleanSid]?.agentId

    if (opts?.agentId !== undefined && persistedBoundAgent !== undefined) {
      const requestedSlug = assertSafeAgentSlug(opts.agentId)
      if (requestedSlug !== persistedBoundAgent) {
        throw conflictError(
          `[apsis-memory] Session "${cleanSid}" is bound to agent "${persistedBoundAgent}", not "${requestedSlug}".`,
        )
      }
    }

    const fallbackAgentId = assertSafeAgentSlug(
      opts?.agentId ?? persistedBoundAgent ?? getDefaultAgentId(),
    )

    const sessionsSvc = (
      ctx as unknown as {
        get(k: 'sessions'):
          | {
              get(id: SessionId): Session | undefined
              list(): readonly Session[]
              detach?(id: SessionId): boolean
              enter?: unknown
            }
          | undefined
      }
    ).get('sessions')
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get(
      'agents',
    )
    const persistenceSvc = (
      ctx as unknown as {
        get(k: 'sessionPersistence'):
          | {
              list(): Promise<readonly { header: Session['header'] }[]>
              stat?(
                id: SessionId,
              ): Promise<{ location?: { kind: string; path: string } } | undefined>
              delete?(id: SessionId): Promise<void>
              open?(
                id: SessionId,
                access: 'read' | 'write',
              ): Promise<{ close(): Promise<void> }>
              flush?(): Promise<void>
            }
          | undefined
      }
    ).get('sessionPersistence')
    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              searchSessions?(req: { query: string; limit: number }): Promise<unknown>
              observeSession?(
                id: SessionId,
              ): Promise<{ header: Session['header']; events: readonly SessionEvent[]; [Symbol.dispose]?: () => void }>
            }
          | undefined
      }
    ).get('sessionQuery')

    const knownHeaders: Session['header'][] = []
    const detachedSessionIds = new Set<string>()
    const liveSessionIdSet = new Set<string>()
    if (sessionsSvc) {
      for (const s of sessionsSvc.list()) {
        if (s.header) knownHeaders.push(s.header)
        const sClean = String(s.id).trim().replace(/^s_/, '')
        liveSessionIdSet.add(sClean)
        if (!isSubagentSession(s)) {
          const evs = readSessionEventsSafe(s)
          const rMsg = extractRootUserMessageId(evs)
          if (rMsg) sessionRootUserMsgIds.set(String(s.id), rMsg)
          if (hasPromotedBtwRecord(evs, Number(s.inheritedEventCount ?? 0))) {
            detachedSessionIds.add(sClean)
          }
        }
      }
    }
    for (const [ledgerSid, ledgerEntry] of Object.entries(lineageLedger.sessions)) {
      if (ledgerEntry.isPromotedBtw) {
        detachedSessionIds.add(ledgerSid.trim().replace(/^s_/, ''))
      }
    }
    if (persistenceSvc) {
      try {
        const persisted = await persistenceSvc.list()
        for (const snap of persisted) {
          if (snap.header) knownHeaders.push(snap.header)
        }
      } catch {
        // Ignore persistence listing errors on in-memory deployments
      }
    }

    let coldObservedAgentId: string | undefined
    let coldObservedIsGroup = false
    if (
      sessionQuerySvc?.observeSession &&
      (persistedBoundAgent === undefined || !sessionRootUserMsgIds.has(cleanSid))
    ) {
      try {
        const obs = await sessionQuerySvc.observeSession(cleanSid as SessionId)
        try {
          if (obs.header?.origin !== 'subagent') {
            const rMsg = extractRootUserMessageId(obs.events)
            if (rMsg) sessionRootUserMsgIds.set(cleanSid, rMsg)
          }
          if (isGroupHeaderOrEvents(obs.header as { origin?: string } | undefined, obs.events)) {
            coldObservedIsGroup = true
            markSessionAsGroup(cleanSid)
          }
          for (const ev of obs.events) {
            const rec = pluginRecordOf(ev)
            if (
              rec?.type === 'plugin:apsis-memory/agent-binding' &&
              rec.data &&
              typeof (rec.data as { agentId?: unknown }).agentId === 'string'
            ) {
              coldObservedAgentId = assertSafeAgentSlug(
                (rec.data as { agentId: string }).agentId,
              )
            }
          }
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        // Session may be memory-only or already purged from disk
      }
    }

    const verifiedRootAgentId = persistedBoundAgent ?? coldObservedAgentId ?? null
    if (opts?.agentId !== undefined && verifiedRootAgentId !== null) {
      const requestedSlug = assertSafeAgentSlug(opts.agentId)
      if (requestedSlug !== verifiedRootAgentId) {
        throw conflictError(
          `[apsis-memory] Session "${cleanSid}" is bound to agent "${verifiedRootAgentId}", not "${requestedSlug}".`,
        )
      }
    }

    const resolvedPrimaryAgentId =
      verifiedRootAgentId ??
      (opts?.agentId !== undefined ? fallbackAgentId : fallbackAgentId)

    // Inspect any cold candidate children for `plugin:apsis-btw/promoted` so promoted `/btw`
    // formal sessions are ALWAYS detached from parent cascade delete even after cold restarts!
    if (sessionQuerySvc?.observeSession) {
      const prelimCascaded = collectCascadedSessionIds(cleanSid, knownHeaders, {
        ledger: lineageLedger,
        rootUserMessageIdBySession: sessionRootUserMsgIds,
        detachedSessionIds,
      })
      for (const candidateSid of prelimCascaded) {
        const cleanCandidate = candidateSid.trim().replace(/^s_/, '')
        if (
          cleanCandidate === cleanSid ||
          liveSessionIdSet.has(cleanCandidate) ||
          detachedSessionIds.has(cleanCandidate)
        ) {
          continue
        }
        try {
          const obs = await sessionQuerySvc.observeSession(candidateSid as SessionId)
          try {
            const obsInheritedCut = Number(
              (obs as { readonly inheritedEventCount?: unknown }).inheritedEventCount ?? 0,
            )
            if (hasPromotedBtwRecord(obs.events, obsInheritedCut)) {
              detachedSessionIds.add(cleanCandidate)
              upsertSessionLineageEntry(topology.sessionLineageFile, cleanCandidate, {
                isBtwSession: true,
                isPromotedBtw: true,
              })
            }
          } finally {
            obs[Symbol.dispose]?.()
          }
        } catch {
          // Ignore unreadable cold child during promoted-btw probe
        }
      }
    }

    const freshCascaded = collectCascadedSessionIds(cleanSid, knownHeaders, {
      ledger: lineageLedger,
      rootUserMessageIdBySession: sessionRootUserMsgIds,
      detachedSessionIds,
    })
    const cascadedSessionIds = [
      ...new Set([...(existingPending?.cascadedSessionIds ?? []), ...freshCascaded]),
    ]

    const affectedAgentIds = new Set<string>([
      resolvedPrimaryAgentId,
      ...(existingPending?.affectedAgentIds ?? []),
    ])
    for (const sid of cascadedSessionIds) {
      const bound = sessionAgentBindings.get(sid) ?? lineageLedger.sessions[sid]?.agentId
      if (bound) affectedAgentIds.add(bound)
    }

    // Resolve the exact verified host SessionId for each normalized cascade entry so distinct
    // sessions `abc` and `s_abc` NEVER collide during live checks or teardown.
    const rawTrimmed = rawSessionId.trim()
    const resolveHostSessionId = (normalizedSid: string): string => {
      // Exact match in host registries or persistence always wins.
      if (
        agentsSvc?.get(normalizedSid as SessionId) !== undefined ||
        sessionsSvc?.get(normalizedSid as SessionId) !== undefined ||
        inFlightSessionCreates.has(normalizedSid) ||
        registeredSessionDisposers.has(normalizedSid) ||
        capturedSessionDetachers.has(normalizedSid)
      ) {
        return normalizedSid
      }
      // Only map to `s_<sid>` when the caller explicitly passed `s_<sid>` AND that exact ID exists in host registries.
      if (rawTrimmed === `s_${normalizedSid}`) {
        const prefixed = `s_${normalizedSid}`
        if (
          agentsSvc?.get(prefixed as SessionId) !== undefined ||
          sessionsSvc?.get(prefixed as SessionId) !== undefined ||
          inFlightSessionCreates.has(prefixed) ||
          registeredSessionDisposers.has(prefixed) ||
          capturedSessionDetachers.has(prefixed)
        ) {
          return prefixed
        }
      }
      return normalizedSid
    }
    const hostCascadedSessionIds = cascadedSessionIds.map(resolveHostSessionId)

    // W-01 + Codex #1/#2: Treat a session as live/non-deletable when an agent in the cascade
    // is actively running, has queued inbox work, or is mid-`create`/`resume` async setup.
    const isAgentBusy = (sid: string): boolean => {
      if (inFlightSessionCreates.has(sid)) return true
      const agent = agentsSvc?.get(sid as SessionId) as
        | { readonly status?: string; readonly inbox?: { readonly hasPending?: boolean } }
        | undefined
      if (!agent) return false
      return agent.status === 'running' || agent.inbox?.hasPending === true
    }
    const isLive = hostCascadedSessionIds.some(isAgentBusy)

    return {
      cleanSid,
      lineageLedger,
      existingPending,
      verifiedRootAgentId,
      coldObservedIsGroup,
      resolvedPrimaryAgentId,
      cascadedSessionIds,
      hostCascadedSessionIds,
      affectedAgentIds: [...affectedAgentIds],
      isLive,
      sessionsSvc,
      agentsSvc,
      persistenceSvc,
      sessionQuerySvc,
    }
  }

  const previewDeleteSessionCascade: ApsisMemoryService['previewDeleteSessionCascade'] = async (
    rawSessionId,
    opts,
  ) => {
    const scope = await resolveCascadeScopeForSession(rawSessionId, opts)
    return {
      sessionId: scope.cleanSid,
      agentId: scope.resolvedPrimaryAgentId,
      cascadedSessionIds: scope.cascadedSessionIds,
      affectedAgentIds: scope.affectedAgentIds,
      isLive: scope.isLive,
    }
  }

  const deleteSessionCascade: ApsisMemoryService['deleteSessionCascade'] = async (
    rawSessionId,
    opts,
  ) => {
    const scope = await resolveCascadeScopeForSession(rawSessionId, opts)
    const {
      cleanSid,
      lineageLedger,
      existingPending,
      verifiedRootAgentId,
      coldObservedIsGroup,
      resolvedPrimaryAgentId,
      cascadedSessionIds,
      hostCascadedSessionIds,
      affectedAgentIds,
      isLive,
      sessionsSvc,
      agentsSvc,
      persistenceSvc,
      sessionQuerySvc,
    } = scope

    if (opts?.forbidLive === true && isLive) {
      throw new ActiveSessionDeleteForbiddenError(
        cleanSid,
        `[apsis-memory] Refusing to delete session "${cleanSid}" while it or a cascaded child session is still running.`,
      )
    }

    const normalizedActiveSid = opts?.activeSessionId?.trim().replace(/^s_/, '')
    if (
      normalizedActiveSid &&
      isLive &&
      (normalizedActiveSid === cleanSid ||
        cascadedSessionIds.some(sid => sid.trim().replace(/^s_/, '') === normalizedActiveSid))
    ) {
      throw new ActiveSessionDeleteForbiddenError(
        cleanSid,
        `[apsis-memory] Refusing to delete running active session "${normalizedActiveSid}" in deletion cascade.`,
      )
    }

    const rootHostSid = hostCascadedSessionIds[0] ?? cleanSid
    const assertNoResidentRoot = (): void => {
      if (opts?.forbidResidentRoot !== true) return
      if (
        inFlightSessionCreates.has(cleanSid) ||
        inFlightSessionCreates.has(rootHostSid) ||
        agentsSvc?.get(cleanSid as SessionId) !== undefined ||
        agentsSvc?.get(rootHostSid as SessionId) !== undefined ||
        sessionsSvc?.get(cleanSid as SessionId) !== undefined ||
        sessionsSvc?.get(rootHostSid as SessionId) !== undefined
      ) {
        throw new ActiveSessionDeleteForbiddenError(
          cleanSid,
          `[apsis-memory] Refusing group delete for "${cleanSid}": a resident session or agent is currently loaded for this session ID.`,
        )
      }
    }
    assertNoResidentRoot()

    // Pre-flight teardown capability & in-flight check BEFORE mutating generations, `pendingDelete`, or disk:
    // If any resident session in the cascade is mid-bootstrap or lacks a real `AgentHandle` disposer
    // (or session detacher for session-only entries), fail cleanly up front without partial mutations.
    for (const hostSid of hostCascadedSessionIds) {
      if (inFlightSessionCreates.has(hostSid)) {
        throw new ActiveSessionDeleteForbiddenError(
          cleanSid,
          `[apsis-memory] Refusing to delete session "${hostSid}" while it is being created or resumed.`,
        )
      }
      const hasDisposer = registeredSessionDisposers.has(hostSid)
      const hasDetacher = capturedSessionDetachers.has(hostSid)
      const liveAgent = agentsSvc?.get(hostSid as SessionId) as
        | { readonly dispose?: () => Promise<void> | void }
        | undefined
      const liveSession = sessionsSvc?.get(hostSid as SessionId)
      if (liveAgent !== undefined) {
        if (!hasDisposer && typeof liveAgent.dispose !== 'function') {
          throw new Error(
            `[apsis-memory] Cannot delete resident session "${hostSid}": no registered AgentHandle disposer is available to close its session handle safely.`,
          )
        }
      } else if (liveSession !== undefined) {
        if (!hasDisposer && !hasDetacher && typeof sessionsSvc?.detach !== 'function') {
          throw new Error(
            `[apsis-memory] Cannot delete resident session "${hostSid}": no registered SessionStore detacher is available.`,
          )
        }
      }
    }

    // Codex #1 + #4: Atomically fence ALL resident agents in the cascade (via `runMaintenance` when
    // `forbidLive` is set — rejects synchronously if any turn OR `/compact` maintenance is active,
    // and prevents new work from starting during sequential teardown) AND acquire cross-process JSONL
    // write leases for cold sessions BEFORE mutating generations, `pendingDelete`, or plain-text memory!
    const maintenanceGates: Array<{ resolve(): void; readonly done: Promise<void> }> = []
    const releaseMaintenanceGates = async (): Promise<void> => {
      const gates = maintenanceGates.splice(0, maintenanceGates.length)
      for (const gate of gates) gate.resolve()
      await Promise.allSettled(gates.map(g => g.done))
    }

    const acquiredWriteHandles: Array<{ close(): Promise<void> }> = []
    const closeAcquiredWriteHandles = async (): Promise<void> => {
      const handles = acquiredWriteHandles.splice(0, acquiredWriteHandles.length)
      for (const handle of handles) {
        try {
          await handle.close()
        } catch {
          // Best-effort lease release
        }
      }
    }

    try {
      if (opts?.forbidLive === true) {
        for (const hostSid of hostCascadedSessionIds) {
          if (inFlightSessionCreates.has(hostSid)) {
            throw new ActiveSessionDeleteForbiddenError(
              cleanSid,
              `[apsis-memory] Refusing to delete session "${hostSid}" while it is being created or resumed.`,
            )
          }
          const liveAgent = agentsSvc?.get(hostSid as SessionId) as
            | {
                readonly status?: string
                readonly inbox?: { readonly hasPending?: boolean }
                runMaintenance?<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T>
              }
            | undefined
          if (!liveAgent) continue
          if (liveAgent.status === 'running' || liveAgent.inbox?.hasPending === true) {
            throw new ActiveSessionDeleteForbiddenError(
              cleanSid,
              `[apsis-memory] Refusing to delete session "${hostSid}" while it has active or queued work.`,
            )
          }
          if (typeof liveAgent.runMaintenance === 'function') {
            let resolveGate!: () => void
            const gatePromise = new Promise<void>(resolve => {
              resolveGate = resolve
            })
            let maintDone: Promise<void>
            try {
              maintDone = liveAgent.runMaintenance(async signal => {
                await new Promise<void>(resolve => {
                  if (signal.aborted) {
                    resolve()
                    return
                  }
                  const onAbort = (): void => resolve()
                  signal.addEventListener('abort', onAbort, { once: true })
                  void gatePromise.then(() => {
                    signal.removeEventListener('abort', onAbort)
                    resolve()
                  })
                })
              })
            } catch {
              throw new ActiveSessionDeleteForbiddenError(
                cleanSid,
                `[apsis-memory] Refusing to delete session "${hostSid}": agent is busy in an active turn or maintenance operation (such as /compact).`,
              )
            }
            // Suppress unhandled rejection if disposal cancels maintenance
            const settled = maintDone.then(
              () => undefined,
              () => undefined,
            )
            maintenanceGates.push({ resolve: resolveGate, done: settled })
            const hasQueuedAfterFence = Boolean(
              (liveAgent as { readonly inbox?: { readonly hasPending?: boolean } }).inbox?.hasPending,
            )
            if (hasQueuedAfterFence) {
              throw new ActiveSessionDeleteForbiddenError(
                cleanSid,
                `[apsis-memory] Refusing to delete session "${hostSid}": queued input arrived before teardown.`,
              )
            }
          }
        }
      }

      // Codex #4 & R5-P0-02: Verify cross-process JSONL write ownership for cold sessions BEFORE mutating memory!
      let rootWriteHandle:
        | {
            readonly header?: { readonly origin?: string }
            read?(offset?: number): Promise<{ readonly events: readonly SessionEvent[] }>
            close(): Promise<void>
          }
        | undefined
      if (typeof persistenceSvc?.open === 'function') {
        for (const hostSid of hostCascadedSessionIds) {
          const isRootHost = hostSid === rootHostSid || hostSid === cleanSid
          if (isRootHost) {
            assertNoResidentRoot()
          }
          const residentHere =
            agentsSvc?.get(hostSid as SessionId) !== undefined ||
            sessionsSvc?.get(hostSid as SessionId) !== undefined
          if (residentHere) continue
          try {
            const handle = (await persistenceSvc.open(hostSid as SessionId, 'write')) as {
              readonly header?: { readonly origin?: string }
              read?(offset?: number): Promise<{ readonly events: readonly SessionEvent[] }>
              close(): Promise<void>
            }
            acquiredWriteHandles.push(handle)
            if (isRootHost) {
              rootWriteHandle = handle
            }
          } catch (err) {
            const errName = err instanceof Error ? err.name : ''
            const errMsg = err instanceof Error ? err.message : String(err)
            if (
              errName === 'SessionAlreadyOwnedError' ||
              /already[-_ ]?owned|write lease|locked by another/i.test(errMsg)
            ) {
              throw new ActiveSessionDeleteForbiddenError(
                cleanSid,
                `[apsis-memory] Refusing to delete session "${hostSid}": JSONL write lease is currently held by another process or owner.`,
              )
            }
            const isNotFound =
              errName === 'SessionPersistenceNotFoundError' ||
              /not[-_ ]?found|ENOENT/i.test(errMsg)
            if (isRootHost && opts?.expectedGroupId && !isNotFound) {
              throw conflictError(
                `[apsis-memory] Refusing group delete for "${cleanSid}": unable to verify persisted group ownership under write lease.`,
              )
            }
            // Session not found on disk or corrupted cold log: safe to proceed with cleanup
          }
        }
      }

      // R5-P0-02: Under the held cold write lease, re-confirm no resident root entered AND verify
      // the persisted root log still carries the expected Lounge `groupId` before touching memory or disk!
      assertNoResidentRoot()
      const expectedGroupId = opts?.expectedGroupId?.trim() || null
      if (expectedGroupId !== null && rootWriteHandle) {
        if (rootWriteHandle.header?.origin === 'subagent') {
          throw conflictError(
            `[apsis-memory] Refusing group delete for "${cleanSid}": persisted log is a subagent session.`,
          )
        }
        if (typeof rootWriteHandle.read !== 'function') {
          throw conflictError(
            `[apsis-memory] Refusing group delete for "${cleanSid}": persistence write handle does not support ownership verification reads.`,
          )
        }
        const readRes = await rootWriteHandle.read(0)
        assertNoResidentRoot()
        let matchedGroupId: string | null = null
        for (const ev of readRes.events) {
          const rec = pluginRecordOf(ev)
          if (rec?.type === 'plugin:apsis-group-chat/session' && rec.data) {
            const rawGid = (rec.data as { readonly groupId?: unknown }).groupId
            if (typeof rawGid === 'string' && rawGid.trim().length > 0) {
              matchedGroupId = rawGid.trim()
            }
          }
        }
        if (matchedGroupId !== expectedGroupId) {
          throw conflictError(
            `[apsis-memory] Refusing group delete for "${cleanSid}": persisted groupId "${matchedGroupId ?? 'none'}" does not match expected "${expectedGroupId}".`,
          )
        }
      }

      // P0-01 & P0-02: Partner-deletion backend ownership & group-chat verification UNDER maintenance locks
      // and cold write leases, BEFORE mutating generations, `pendingDelete`, or disk!
      const expectedOwnerSlug =
        opts?.expectedOwnerAgentId !== undefined
          ? assertSafeAgentSlug(opts.expectedOwnerAgentId)
          : null
      const enforceNoGroup = opts?.disallowGroup === true || expectedOwnerSlug !== null
      if (enforceNoGroup || expectedOwnerSlug !== null) {
        const lockedScope = await resolveCascadeScopeForSession(rawSessionId, {
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        })
        const lockedSet = new Set(cascadedSessionIds)
        for (const sid of lockedScope.cascadedSessionIds) {
          if (!lockedSet.has(sid)) {
            throw conflictError(
              `[apsis-memory] Session "${cleanSid}" cascade scope changed concurrently (new child "${sid}"); aborting partner deletion.`,
            )
          }
        }
        if (expectedOwnerSlug !== null) {
          const verifiedOwner = lockedScope.verifiedRootAgentId ?? verifiedRootAgentId
          if (verifiedOwner !== expectedOwnerSlug) {
            throw conflictError(
              `[apsis-memory] Refusing partner session delete: session "${cleanSid}" is bound to "${verifiedOwner ?? 'unbound'}", expected "${expectedOwnerSlug}".`,
            )
          }
          for (const affAgent of lockedScope.affectedAgentIds) {
            if (affAgent !== expectedOwnerSlug) {
              throw conflictError(
                `[apsis-memory] Refusing partner session delete: cascade for "${cleanSid}" affects another partner "${affAgent}".`,
              )
            }
          }
        }

        for (const sid of lockedScope.cascadedSessionIds) {
          const isGroupByFastCheck =
            (sid === cleanSid && (coldObservedIsGroup || lockedScope.coldObservedIsGroup)) ||
            isSharedGroupSession(sid)
          if (enforceNoGroup && isGroupByFastCheck) {
            throw conflictError(
              `[apsis-memory] Refusing partner session delete: session "${sid}" is a shared Lounge group room.`,
            )
          }

          let childBoundOwner =
            sessionAgentBindings.get(sid) ?? lockedScope.lineageLedger.sessions[sid]?.agentId
          const liveChild = lookupLiveSession(sid)
          if (liveChild) {
            const evs = readSessionEventsSafe(liveChild)
            if (
              enforceNoGroup &&
              isGroupHeaderOrEvents(liveChild.header as { origin?: string } | undefined, evs)
            ) {
              markSessionAsGroup(sid, liveChild)
              throw conflictError(
                `[apsis-memory] Refusing partner session delete: live session "${sid}" is a shared Lounge group room.`,
              )
            }
            if (!childBoundOwner) {
              for (const ev of evs) {
                const rec = pluginRecordOf(ev)
                if (
                  rec?.type === 'plugin:apsis-memory/agent-binding' &&
                  rec.data &&
                  typeof (rec.data as { agentId?: unknown }).agentId === 'string'
                ) {
                  childBoundOwner = assertSafeAgentSlug((rec.data as { agentId: string }).agentId)
                }
              }
            }
          } else if (sessionQuerySvc?.observeSession && (enforceNoGroup || !childBoundOwner)) {
            try {
              const obs = await sessionQuerySvc.observeSession(sid as SessionId)
              try {
                if (
                  enforceNoGroup &&
                  isGroupHeaderOrEvents(obs.header as { origin?: string } | undefined, obs.events)
                ) {
                  markSessionAsGroup(sid)
                  throw conflictError(
                    `[apsis-memory] Refusing partner session delete: cold session "${sid}" is a shared Lounge group room.`,
                  )
                }
                if (!childBoundOwner) {
                  for (const ev of obs.events) {
                    const rec = pluginRecordOf(ev)
                    if (
                      rec?.type === 'plugin:apsis-memory/agent-binding' &&
                      rec.data &&
                      typeof (rec.data as { agentId?: unknown }).agentId === 'string'
                    ) {
                      childBoundOwner = assertSafeAgentSlug(
                        (rec.data as { agentId: string }).agentId,
                      )
                    }
                  }
                }
              } finally {
                obs[Symbol.dispose]?.()
              }
            } catch (err) {
              if ((err as { code?: string } | undefined)?.code === 'APSIS_MEMORY_CONFLICT') {
                throw err
              }
              // Unreadable/missing cold log is non-fatal for non-root descendant probes
            }
          }

          if (expectedOwnerSlug !== null && childBoundOwner && childBoundOwner !== expectedOwnerSlug) {
            throw conflictError(
              `[apsis-memory] Refusing partner session delete: cascaded session "${sid}" belongs to another partner "${childBoundOwner}".`,
            )
          }
        }
      }

      const coreInfra = getCoreInfra()

      // Unified authoritative persistence deletability pre-check BEFORE mutating generations,
      // `pendingDelete`, live session handles, or plain-text memory (`Y02`/`Y03`)!
      await assertHostSessionsPersistenceDeletableAsync({
        sessionIds: hostCascadedSessionIds,
        ...(persistenceSvc ? { persistenceSvc } : {}),
      })

      // P1-04: Inherit persisted `preserveMemory` intent on retry so interrupted retain-memory deletions
      // can NEVER silently downgrade into destructive memory cascade when retried from generic UI.
      const preserveMemory =
        opts?.preserveMemory === true || existingPending?.preserveMemory === true

      // STEP 1A (`Spec §5.4.2` & `M04`/`M06`): Bump ONLY the affected agents' background Dreaming
      // generations (`agent:${id}`); governance writes run on `apsis-memory:governance:*` and
      // unrelated partners are never generation-bumped!
      let generationAfterBump: number | null = null
      if (coreInfra) {
        generationAfterBump = coreInfra.bumpGeneration(`agent:${resolvedPrimaryAgentId}`)
        for (const targetAgent of affectedAgentIds) {
          if (targetAgent !== resolvedPrimaryAgentId) {
            coreInfra.bumpGeneration(`agent:${targetAgent}`)
          }
        }
      }

      assertNoResidentRoot()

      // STEP 1B (`CR-P1-3` + `P1-04`): Persist `pendingDelete` intent (including `preserveMemory`) BEFORE running the cascade!
      upsertSessionLineageEntry(topology.sessionLineageFile, cleanSid, {
        agentId: resolvedPrimaryAgentId,
        pendingDelete: {
          primaryAgentId: resolvedPrimaryAgentId,
          affectedAgentIds,
          cascadedSessionIds,
          ...(preserveMemory ? { preserveMemory: true } : {}),
        },
      })

      // STEP 2: Stop & detach resident idle Agent/Session handles strictly by exact verified `hostSid`
      // (Codex #3: never blindly dispose both `abc` and `s_abc`), while keeping durable JSONL logs &
      // lineage ledger intact until plain-text cascade succeeds!
      const disposeLiveCallback = async (sidToDispose: string): Promise<void> => {
        const fn = registeredSessionDisposers.get(sidToDispose)
        if (fn) {
          registeredSessionDisposers.delete(sidToDispose)
          await fn()
          return
        }
        const detachFn = capturedSessionDetachers.get(sidToDispose)
        if (detachFn) {
          capturedSessionDetachers.delete(sidToDispose)
          detachFn()
        }
      }

      const teardownTargetSessionIds =
        opts?.forbidResidentRoot === true
          ? hostCascadedSessionIds.filter(id => id !== rootHostSid && id !== cleanSid)
          : hostCascadedSessionIds
      assertNoResidentRoot()
      await teardownLiveHostSessionsAsync({
        sessionIds: teardownTargetSessionIds,
        ...(sessionsSvc ? { sessionsSvc } : {}),
        ...(agentsSvc ? { agentsSvc } : {}),
        disposeLiveSession: disposeLiveCallback,
      })
      await releaseMaintenanceGates()

      // STEP 3 (`CR-P1-3`): Run idempotent plain-text memory cascade FIRST (unless `preserveMemory` is active)!
      const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
      const sharePublicFacts = isSharePublicFactsEnabled()
      let anySharedFactsMutated = false

      let primaryCascadeRes: ReturnType<typeof executeSessionMemoryCascadeSync> | null = preserveMemory
        ? {
            removedHandoffCount: 0,
            strippedJournalParagraphs: 0,
            deletedJournalFiles: 0,
            deletedItemIds: [],
            prunedMultiSourceItemIds: [],
            refreshedDerivedPages: [],
            sharedFactsMutated: false,
          }
        : null
      if (!preserveMemory) {
        for (const targetAgent of affectedAgentIds) {
          const runCascadeCommit = () =>
            executeSessionMemoryCascadeSync({
              agentId: targetAgent,
              onJournalRemoved: id => purgedItemIds.add(id),
              cascadedSessionIds,
              topology,
              cas,
              sharePublicFacts,
              todayDate,
            })

          const resForAgent = coreInfra
            ? await coreInfra.enqueueTask({
                kind: 'memory:delete-session',
                label: `Delete session memory cascade for ${cleanSid.slice(0, 8)} (${targetAgent})`,
                scopeKey: governanceWriteScopeKey(targetAgent),
                priority: 'high',
                visibility: 'internal',
                preemptible: false,
                async run(taskCtx) {
                  return taskCtx.commit(runCascadeCommit)
                },
              }).result
            : runCascadeCommit()

          if (resForAgent.sharedFactsMutated) {
            anySharedFactsMutated = true
          }
          for (const delId of resForAgent.deletedItemIds) {
            purgedItemIds.add(delId)
          }
          if (targetAgent === resolvedPrimaryAgentId) {
            primaryCascadeRes = resForAgent
          }
        }
      }

      // Release our own cold write handles right before disk purge so Windows file descriptors are closed.
      await closeAcquiredWriteHandles()
      assertNoResidentRoot()

      // STEP 4: Only AFTER plain-text cascade succeeds across all Agent partitions, purge host JSONL logs & lineage ledger!
      const purgedPersistedSessionLogs = await purgeHostSessionArtifactsAsync({
        sessionIds: hostCascadedSessionIds,
        ...(sessionsSvc ? { sessionsSvc } : {}),
        ...(agentsSvc ? { agentsSvc } : {}),
        ...(persistenceSvc ? { persistenceSvc } : {}),
        ...(sessionQuerySvc ? { sessionQuerySvc } : {}),
        disposeLiveSession: disposeLiveCallback,
      })

      // Codex #7: Best-effort cleanup of archived/pinned metadata AND workspace membership (`detachSession`)
      // in DSH `workspaceRegistry` for all purged sessions.
      const workspaceRegistrySvc = (
        ctx as unknown as {
          get(k: 'workspaceRegistry'):
            | {
                list?(): readonly {
                  readonly sessionIds?: readonly SessionId[]
                  detachSession?(id: SessionId): Promise<void>
                }[]
                unarchiveSession?(id: SessionId): Promise<void>
                unpinSession?(id: SessionId): Promise<void>
              }
            | undefined
        }
      ).get('workspaceRegistry')
      if (workspaceRegistrySvc) {
        const workspaces = (() => {
          try {
            return workspaceRegistrySvc.list?.() ?? []
          } catch {
            return []
          }
        })()
        for (const hostSid of hostCascadedSessionIds) {
          try {
            await workspaceRegistrySvc.unarchiveSession?.(hostSid as SessionId)
          } catch {
            // Ignore workspace cleanup failures
          }
          try {
            await workspaceRegistrySvc.unpinSession?.(hostSid as SessionId)
          } catch {
            // Ignore workspace cleanup failures
          }
          for (const ws of workspaces) {
            try {
              if (!ws.sessionIds || ws.sessionIds.includes(hostSid as SessionId)) {
                await ws.detachSession?.(hostSid as SessionId)
              }
            } catch {
              // Ignore workspace detach failures
            }
          }
        }
      }

      // Y03 + W-01: ONLY AFTER plaintext cascade AND durable disk cleanup succeed, emit the
      // authoritative permanent-deletion event (`apsis-session/deleted`) for durable indexes
      // (`btw`, `triggers`) alongside `api-session/removed` for connected DSH UI clients.
      const hostEmit = (ctx as unknown as { emit?: (event: string, ...args: unknown[]) => void }).emit
      if (typeof hostEmit === 'function') {
        const deletedDetail: ApsisSessionDeletedDetail = {
          primarySessionId: cleanSid,
          cascadedSessionIds,
          source: 'memory-cascade',
        }
        for (const hostSid of hostCascadedSessionIds) {
          try {
            hostEmit.call(ctx, APSIS_SESSION_DELETED_EVENT, hostSid as SessionId, deletedDetail)
          } catch {
            // Ignore event emission errors in minimal test harnesses
          }
          try {
            hostEmit.call(ctx, 'api-session/removed', hostSid as SessionId)
          } catch {
            // Ignore event emission errors in minimal test harnesses
          }
        }
      }

      for (const sid of cascadedSessionIds) {
        cleanupDisposedSession(sid, undefined, true)
      }
      for (const hostSid of hostCascadedSessionIds) {
        if (!cascadedSessionIds.includes(hostSid)) {
          cleanupDisposedSession(hostSid, undefined, true)
        }
      }
      removeSessionsFromLineageLedger(topology.sessionLineageFile, cascadedSessionIds)
      frozenPromptCache.clear()

      const cascadeRes = primaryCascadeRes!
      if (!preserveMemory) {
        redactPurgedRecallsAcrossLiveSessions()
        traceLogger.scrubItems(cascadeRes.deletedItemIds)
      }
      traceLogger.scrubSessions(cascadedSessionIds)
      traceLogger.record({
        kind: 'governance',
        agentId: resolvedPrimaryAgentId,
        action: 'delete_session_cascade',
        outcome: preserveMemory ? 'purged_preserve_memory' : 'purged',
        details: {
          cascadedCount: cascadedSessionIds.length,
          deletedItemCount: cascadeRes.deletedItemIds.length,
          prunedMultiSourceCount: cascadeRes.prunedMultiSourceItemIds.length,
          purgedPersistedSessionLogs,
          ...(preserveMemory ? { preserveMemory: true } : {}),
        },
      })

      if (!preserveMemory) {
        for (const idToRec of affectedAgentIds) {
          await reconcileAgentIndex(idToRec, true, false)
        }
        // Broadcast shared-fact deletion/pruning to ALL other affected agents even when the
        // `sharePublicFacts` read switch is currently OFF (`M06`), so re-enabling sharing never
        // resurrects stale SQLite rows.
        if (anySharedFactsMutated) {
          await broadcastSharedFactsMutation(undefined, { forceFull: true })
        }
      }
      emitChange()

      return {
        sessionId: cleanSid,
        agentId: resolvedPrimaryAgentId,
        generationAfterBump,
        cascadedSessionIds,
        removedHandoffCount: cascadeRes.removedHandoffCount,
        strippedJournalParagraphs: cascadeRes.strippedJournalParagraphs,
        deletedJournalFiles: cascadeRes.deletedJournalFiles,
        deletedItemIds: cascadeRes.deletedItemIds,
        prunedMultiSourceItemIds: cascadeRes.prunedMultiSourceItemIds,
        refreshedDerivedPages: cascadeRes.refreshedDerivedPages,
        purgedPersistedSessionLogs,
      }
    } finally {
      await closeAcquiredWriteHandles()
      await releaseMaintenanceGates()
    }
  }

  const forgetItem: ApsisMemoryService['forgetItem'] = async (itemId, opts) => {
    const rawSessionId = opts?.sessionId?.trim() || undefined
    const cleanSid = rawSessionId ? normalizeLineageSessionKey(rawSessionId) : ''
    let sessionCtx: ResolvedSessionContext | undefined
    if (rawSessionId) {
      if (!isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; cannot forget memory from a session.')
      }
      sessionCtx = await resolveSessionContextAsync(rawSessionId)
      if (sessionCtx.governanceCorrupt) {
        throw conflictError('Memory governance metadata is malformed; cannot forget memory from a session.')
      }
      if (!sessionCtx.liveSession && sessionCtx.hasColdStore && !sessionCtx.queryAvailable) {
        throw conflictError(
          'Session query service is unavailable; cannot verify cold session ownership for forget_item.',
        )
      }
      if (sessionCtx.isSubagent) {
        throw new SessionMemoryPermissionError(rawSessionId, sessionCtx.mode, 'write')
      }
      if (sessionCtx.isGroup) {
        throw new SessionMemoryPermissionError(rawSessionId, 'readonly', 'write')
      }
      if (sessionCtx.mode !== 'write') {
        throw new SessionMemoryPermissionError(rawSessionId, sessionCtx.mode, 'write')
      }
      if (sessionCtx.conflict) {
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${rawSessionId}" has conflicting agent ownership; refusing forget_item.`,
        )
      }
    }

    const sessionOwnerAgent = sessionCtx?.agentId
    const agentId = assertSafeAgentSlug(opts?.agentId ?? sessionOwnerAgent ?? getDefaultAgentId())
    if (rawSessionId && sessionOwnerAgent && agentId !== sessionOwnerAgent) {
      throw createOwnershipPermissionError(
        `[apsis-memory] Session "${rawSessionId}" belongs to agent "${sessionOwnerAgent}", not "${agentId}".`,
      )
    }
    const sharePublicFacts = readVolatile(
      liveCfg().sharePublicFacts ?? config.sharePublicFacts,
      true,
    )
    const coreInfra = getCoreInfra()
    // Fence ONLY this agent's background Dreaming (`agent:${agentId}`); cross-partner Dreaming
    // re-reads fresh shared tombstones at commit and sibling governance writes are never cancelled (`M04`/`M06`)!
    if (coreInfra) {
      coreInfra.bumpGeneration(`agent:${agentId}`)
    }

    const todayDate = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )

    const runForgetCommit = (): ForgetItemResult => {
      if (disposed) {
        throw conflictError('Memory service has been disposed; cannot forget memory item.')
      }
      // Re-validate session write permission, master switch & agent binding INSIDE the
      // synchronous commit barrier so queued requests cannot mutate after mode flips (`P1-04`).
      if (rawSessionId && cleanSid && sessionCtx) {
        if (!isMemoryEnabled() || hasOpenDisabledTurn(rawSessionId)) {
          throw conflictError('Memory system is currently disabled; cannot forget memory from a session.')
        }
        const liveSessionNow = lookupLiveSession(rawSessionId)
        if (liveSessionNow) {
          if (isSubagentSession(liveSessionNow)) {
            throw new SessionMemoryPermissionError(rawSessionId, getSessionMode(liveSessionNow), 'write')
          }
          if (isSharedGroupSession(liveSessionNow)) {
            throw new SessionMemoryPermissionError(rawSessionId, 'readonly', 'write')
          }
          const liveModeNow = getSessionMode(liveSessionNow)
          if (liveModeNow !== 'write') {
            throw new SessionMemoryPermissionError(rawSessionId, liveModeNow, 'write')
          }
          const liveOwnerNow = resolveAgentOwnershipForSession(liveSessionNow)
          if (liveOwnerNow.conflict || liveOwnerNow.agentId !== agentId) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSessionId}" ownership changed or conflicts with "${agentId}".`,
            )
          }
        } else {
          if (isSharedGroupSession(rawSessionId)) {
            throw new SessionMemoryPermissionError(rawSessionId, 'readonly', 'write')
          }
          const coldModeNow = getSessionMode(rawSessionId)
          if (coldModeNow !== 'write') {
            throw new SessionMemoryPermissionError(rawSessionId, coldModeNow, 'write')
          }
          if ((sessionMutationGen.get(cleanSid) ?? 0) !== sessionCtx.mutationGen) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSessionId}" state changed while forget_item was queued.`,
            )
          }
          const coldOwnerNow = resolveAgentOwnershipForSession(rawSessionId)
          if (coldOwnerNow.conflict) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSessionId}" has conflicting agent ownership.`,
            )
          }
        }
      }
      return executeExplicitForgetItemSync({
        agentId,
        itemId,
        ...(opts?.scope ? { scope: opts.scope } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.expectedText ? { expectedText: opts.expectedText } : {}),
        topology,
        cas,
        sharePublicFacts,
        todayDate,
      })
    }

    const res = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:forget-item',
          label: `Forget memory item ${itemId}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runForgetCommit)
          },
        }).result
      : runForgetCommit()

    if (res.found) {
      purgedItemIds.add(res.itemId)
      redactPurgedRecallsAcrossLiveSessions()
      frozenPromptCache.clear()
      await reconcileAgentIndex(agentId, true, false)
      // When forgetting a shared fact (`shared/facts.md`), immediately invalidate & refresh all other Agents' indexes too (`C-P1-03`, `M04`)!
      if (res.removedFromRelPath === 'shared/facts.md') {
        await broadcastSharedFactsMutation(agentId, { forceFull: true })
      }
      traceLogger.scrubItems([res.itemId])
      traceLogger.record({
        kind: 'governance',
        agentId,
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        action: 'forget_item',
        outcome: 'tombstoned',
        details: {
          itemId: res.itemId,
          tombstoneId: res.tombstoneId,
          removedFromRelPath: res.removedFromRelPath,
        },
      })
      emitChange()
    }
    return res
  }

  const archiveExpiredItemsInternal = async (
    opts?: Parameters<ApsisMemoryService['archiveExpiredItems']>[0] & {
      readonly backgroundAuto?: boolean
    },
  ): Promise<ArchiveExpiredItemsResult> => {
    const isBackgroundAuto = Boolean(opts?.backgroundAuto)
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    if (isBackgroundAuto && (disposed || !isMemoryEnabled())) {
      return { agentId, archivedCount: 0, archivedItemIds: [] }
    }
    const todayDate =
      opts?.todayDate ?? computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const archiveAfterDays =
      opts?.archiveAfterDays ?? readVolatile(config.archiveInvalidatedAfterDays, 30)
    const coreInfra = getCoreInfra()

    const runArchive = (): ArchiveExpiredItemsResult => {
      if (isBackgroundAuto && (disposed || !isMemoryEnabled())) {
        return { agentId, archivedCount: 0, archivedItemIds: [] }
      }
      const archived = archiveExpiredInvalidatedItemsSync({
        agentId,
        topology,
        cas,
        todayDate,
        archiveAfterDays,
      })
      const dreamStatePath = topology.forAgent(agentId).dreamingStateFile
      const latestRead = loadPersistedDreamingStateForWrite(dreamStatePath)
      if (
        latestRead.ok &&
        latestRead.state.lastArchiveDate !== todayDate &&
        (archived.archivedCount > 0 || latestRead.existed)
      ) {
        writeJsonAtomicSync(
          dreamStatePath,
          withArchiveDatePreservingOutcome(latestRead.state, todayDate),
        )
      }
      dailyArchivedAgents.add(`${agentId}:${todayDate}`)
      return archived
    }

    let res: ArchiveExpiredItemsResult
    if (coreInfra) {
      const handle = coreInfra.enqueueTask({
        kind: 'memory:archive-expired',
        label: `Archive expired invalidated items for ${agentId}`,
        scopeKey: `agent:${agentId}`,
        priority: 'low',
        visibility: 'internal',
        preemptible: true,
        async run(taskCtx) {
          if (isBackgroundAuto && (disposed || !isMemoryEnabled())) {
            return { agentId, archivedCount: 0, archivedItemIds: [] }
          }
          return taskCtx.commit(runArchive)
        },
      })
      if (isBackgroundAuto) {
        pendingAutoMaintenanceTasks.add(handle)
        void handle.result.then(
          () => {
            pendingAutoMaintenanceTasks.delete(handle)
          },
          () => {
            pendingAutoMaintenanceTasks.delete(handle)
          },
        )
      }
      res = await handle.result
    } else {
      res = runArchive()
    }

    if (res.archivedCount > 0 && !disposed) {
      await reconcileAgentIndex(agentId, true, false)
      emitChange()
    }
    return res
  }

  const archiveExpiredItems: ApsisMemoryService['archiveExpiredItems'] = opts =>
    archiveExpiredItemsInternal(opts)

  const wipeExternalSqliteIndex: ApsisMemoryService['wipeExternalSqliteIndex'] = async rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const worker = getWorkerForAgent(agentId)
    await worker.resetAndWipeSqliteIndex()
    bumpAgentRevision(agentId)
    emitChange()
  }

  const listDiskAgentIds: ApsisMemoryService['listDiskAgentIds'] = () => {
    const set = new Set<string>([
      ...topology.listAgentIds(),
      ...topology.listExternalIndexAgentIds(),
    ])
    return [...set].sort()
  }

  const inspectAgentMemorySummary: ApsisMemoryService['inspectAgentMemorySummary'] = rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const paths = topology.forAgent(agentId)
    const sqliteDir = join(topology.externalIndexRootDir, agentId)
    const hasSqliteIndex = existsSync(paths.sqliteIndexFile) || existsSync(sqliteDir)

    let checkedAgentDir
    try {
      checkedAgentDir = resolveAllowedMemoryPath(
        topology.memoryRootDir,
        topology.agentsRootDir,
        paths.agentDir,
      )
    } catch {
      return {
        agentId,
        exists: false,
        hasSqliteIndex,
        activeItemCount: 0,
        invalidatedItemCount: 0,
        journalCount: 0,
        fileCount: 0,
        totalBytes: 0,
        lastUpdatedAt: null,
      }
    }

    if (!checkedAgentDir.exists || !checkedAgentDir.lstat?.isDirectory()) {
      return {
        agentId,
        exists: false,
        hasSqliteIndex,
        activeItemCount: 0,
        invalidatedItemCount: 0,
        journalCount: 0,
        fileCount: 0,
        totalBytes: 0,
        lastUpdatedAt: null,
      }
    }

    let activeItemCount = 0
    let invalidatedItemCount = 0
    for (const itemFile of Object.values(paths.itemFiles)) {
      try {
        const checkedFile = resolveAllowedMemoryPath(
          topology.memoryRootDir,
          paths.agentDir,
          itemFile,
        )
        if (!checkedFile.exists || !checkedFile.lstat?.isFile()) continue
        const snap = readFileWithShaReadOnly(checkedFile.realPath)
        const parsed = extractAtomicItems(parseAtomicDocument(snap.content))
        for (const item of parsed) {
          if (item.invalidAt) {
            invalidatedItemCount += 1
          } else {
            activeItemCount += 1
          }
        }
      } catch {
        // Ignore unreadable or symlinked item files during read-only inspection
      }
    }

    let journalCount = 0
    try {
      const checkedJournalDir = resolveAllowedMemoryPath(
        topology.memoryRootDir,
        paths.agentDir,
        paths.journalDir,
      )
      if (checkedJournalDir.exists && checkedJournalDir.lstat?.isDirectory()) {
        for (const entry of readdirSync(checkedJournalDir.realPath, { withFileTypes: true })) {
          if (
            entry.isFile() &&
            !entry.isSymbolicLink() &&
            SAFE_MD_BASENAME_RE.test(entry.name) &&
            !isSyncConflictFilename(entry.name)
          ) {
            journalCount += 1
          }
        }
      }
    } catch {
      // Ignore unreadable journal directory
    }

    let fileCount = 0
    let totalBytes = 0
    let maxMtimeMs = 0
    const walkReadOnly = (dir: string): void => {
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        try {
          const lst = lstatSync(full)
          if (lst.isSymbolicLink()) continue
          if (lst.isDirectory()) {
            walkReadOnly(full)
          } else if (lst.isFile()) {
            fileCount += 1
            totalBytes += lst.size
            if (lst.mtimeMs > maxMtimeMs) {
              maxMtimeMs = Math.trunc(lst.mtimeMs)
            }
          }
        } catch {
          // Ignore transient unreadable entries
        }
      }
    }
    walkReadOnly(checkedAgentDir.realPath)

    return {
      agentId,
      exists: true,
      hasSqliteIndex,
      activeItemCount,
      invalidatedItemCount,
      journalCount,
      fileCount,
      totalBytes,
      lastUpdatedAt: maxMtimeMs > 0 ? maxMtimeMs : null,
    }
  }

  const assertAgentIdleForPartnerMutation: ApsisMemoryService['assertAgentIdleForPartnerMutation'] =
    rawAgentId => {
      if (disposed) {
        throw conflictError('Memory service has been disposed; cannot mutate partner memory.')
      }
      const agentId = assertSafeAgentSlug(rawAgentId)
      const defaultId = getDefaultAgentId()
      if (agentId === defaultId) {
        throw conflictError(`Default agent "${defaultId}" cannot be deleted or purged.`)
      }
      if (hasActiveOpenTurnForAgent(agentId)) {
        throw conflictError(
          `Agent "${agentId}" currently has an active turn in progress; wait until it finishes.`,
        )
      }
      for (const entry of pendingDreamTasks) {
        if (entry.agentId === agentId) {
          throw conflictError(
            `Agent "${agentId}" is currently consolidating memory (Dreaming); wait until it finishes.`,
          )
        }
      }
      if (purgingAgentIds.has(agentId)) {
        throw conflictError(`Memory purge for agent "${agentId}" is already in progress.`)
      }
    }

  const clearSessionAgentBindingsForAgent: ApsisMemoryService['clearSessionAgentBindingsForAgent'] =
    rawAgentId => {
      const agentId = assertSafeAgentSlug(rawAgentId)
      const toRemoveFromLineage: string[] = []
      let cleared = 0
      for (const [sid, bound] of [...sessionAgentBindings.entries()]) {
        if (bound === agentId) {
          sessionAgentBindings.delete(sid)
          cleared += 1
        }
      }
      const ledger = loadSessionLineageLedger(topology.sessionLineageFile)
      for (const [sid, entry] of Object.entries(ledger.sessions)) {
        if (entry.agentId === agentId && !entry.pendingDelete) {
          toRemoveFromLineage.push(sid)
        }
      }
      if (toRemoveFromLineage.length > 0) {
        removeSessionsFromLineageLedger(topology.sessionLineageFile, toRemoveFromLineage)
        cleared += toRemoveFromLineage.length
      }
      if (cleared > 0) {
        emitChange()
      }
      return cleared
    }

  const assertAgentMemoryPurgeable: ApsisMemoryService['assertAgentMemoryPurgeable'] = (
    rawAgentId,
    options,
  ) => {
    assertAgentIdleForPartnerMutation(rawAgentId)
    const agentId = assertSafeAgentSlug(rawAgentId)
    const profileSvc = getAgentProfileSvc()
    if (!options?.allowActiveProfile) {
      if (options?.requireAgentProfileService && !profileSvc) {
        throw serviceUnavailableError(
          `[apsis-memory] Refusing to purge agent "${agentId}": @apsis-ai/agent-profile service is unavailable to confirm the partner is inactive.`,
        )
      }
      if (profileSvc?.getProfile?.(agentId)) {
        throw conflictError(
          `Agent "${agentId}" is still an active profile; delete the partner profile first before purging its memory.`,
        )
      }
    }

    const paths = topology.forAgent(agentId)
    const sqliteAgentDir = join(topology.externalIndexRootDir, agentId)
    assertNoSymlinksInMemorySubtree(
      topology.memoryRootDir,
      topology.agentsRootDir,
      paths.agentDir,
      topology.memoryRootContainmentSpec,
    )
    assertNoSymlinksInMemorySubtree(
      topology.externalIndexRootDir,
      topology.externalIndexRootDir,
      sqliteAgentDir,
      topology.externalIndexRootContainmentSpec,
    )
  }

  const purgeAgentMemory: ApsisMemoryService['purgeAgentMemory'] = async (
    rawAgentId,
    options,
  ) => {
    assertAgentMemoryPurgeable(rawAgentId, options)
    const agentId = assertSafeAgentSlug(rawAgentId)
    const paths = topology.forAgent(agentId)
    const sqliteAgentDir = join(topology.externalIndexRootDir, agentId)

    purgingAgentIds.add(agentId)
    purgedAgentEpochs.set(agentId, (purgedAgentEpochs.get(agentId) ?? 0) + 1)
    let memoryDirRemoved = false
    let sqliteIndexRemoved = false
    try {
      cancelIdleDreamTimer(agentId, true)
      const quietTimer = quietTagTimers.get(agentId)
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer)
        quietTagTimers.delete(agentId)
      }
      const repairTimer = pendingDerivedRepairTimers.get(agentId)
      if (repairTimer !== undefined) {
        clearTimeout(repairTimer)
        pendingDerivedRepairTimers.delete(agentId)
      }
      pendingDerivedRepairState.delete(agentId)
      pendingDerivedPagesByAgent.delete(agentId)

      for (const entry of [...pendingDreamTasks]) {
        if (entry.agentId === agentId) {
          try {
            entry.handle.cancel(`Agent "${agentId}" memory purged`)
          } catch {
            // Best-effort cancellation
          }
          pendingDreamTasks.delete(entry)
        }
      }

      getCoreInfra()?.bumpGeneration(`agent:${agentId}`)
      nextWorkerEmbeddingGeneration(agentId)
      pendingEmbeddingBackfillAgents.delete(agentId)
      workerEmbeddingSignatures.delete(agentId)

      // P1-07: Dispose existing SQLite worker and verify full exit BEFORE removing from `workerClients`
      // (while `purgingAgentIds.has(agentId)` prevents any concurrent caller from spawning a second worker).
      const existingClient = workerClients.get(agentId)
      if (existingClient) {
        await existingClient.dispose()
        if (!existingClient.isFullyExited()) {
          throw conflictError(
            `[apsis-memory] SQLite index worker for agent "${agentId}" did not finish closing; retry purge shortly.`,
          )
        }
        workerClients.delete(agentId)
      }

      watcher.cancelPendingPrefix(paths.agentDir)
      cas.forgetDirectoryPrefix(paths.agentDir)

      memoryDirRemoved = removeContainedMemoryDirSync(
        topology.memoryRootDir,
        topology.agentsRootDir,
        paths.agentDir,
        topology.memoryRootContainmentSpec,
      )
      sqliteIndexRemoved = removeContainedMemoryDirSync(
        topology.externalIndexRootDir,
        topology.externalIndexRootDir,
        sqliteAgentDir,
        topology.externalIndexRootContainmentSpec,
      )

      // Scrub all historical trace records for this purged agent across active & rotated logs
      // BEFORE writing the metadata-only purge audit entry (`D2-02` / `M08`).
      traceLogger.scrubAgent(agentId)
      traceLogger.record({
        kind: 'governance',
        agentId,
        action: 'purge_agent_memory',
        outcome: 'purged',
        details: {
          memoryDirRemoved,
          sqliteIndexRemoved,
        },
      })

      return {
        agentId,
        memoryDirRemoved,
        sqliteIndexRemoved,
      }
    } finally {
      // P1-07: Always flush runtime/CAS/watcher caches even if one of the disk removals failed partway,
      // and bump epoch again so any in-flight async loops cannot recreate deleted dirs.
      purgedAgentEpochs.set(agentId, (purgedAgentEpochs.get(agentId) ?? 0) + 1)
      watcher.cancelPendingPrefix(paths.agentDir)
      cas.forgetDirectoryPrefix(paths.agentDir)
      topology.forgetScaffoldedAgent(agentId)

      agentStates.delete(agentId)
      hydratedAgentIds.delete(agentId)
      inFlightInitialHydrate.delete(agentId)
      workerLastUsedAt.delete(agentId)
      const archivePrefix = `${agentId}:`
      for (const archiveKey of [...dailyArchivedAgents]) {
        if (archiveKey === agentId || archiveKey.startsWith(archivePrefix)) {
          dailyArchivedAgents.delete(archiveKey)
        }
      }
      backgroundReconcileInFlight.delete(agentId)
      backgroundReconcileCooldownUntil.delete(agentId)
      frozenPromptCache.clear()
      conflictFiles = topology.scanConflictFiles()
      purgingAgentIds.delete(agentId)
      emitChange()
    }
  }

  const listGrowthProposals: ApsisMemoryService['listGrowthProposals'] = rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.forAgent(agentId)
    return parseGrowthProposalRecords(readFileWithShaReadOnly(paths.growthProposalsFile).content)
  }

  const reviewGrowthProposal: ApsisMemoryService['reviewGrowthProposal'] = async (
    proposalId,
    opts,
  ) => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before reviewing growth proposals.')
    }
    const rawSessionId = opts.sessionId?.trim() || undefined
    let sessionCtx: ResolvedSessionContext | undefined
    if (rawSessionId) {
      sessionCtx = await resolveSessionContextAsync(rawSessionId)
      if (sessionCtx.governanceCorrupt) {
        throw conflictError('Memory governance metadata is malformed; cannot review growth proposal from a session.')
      }
      if (!sessionCtx.liveSession && sessionCtx.hasColdStore && !sessionCtx.queryAvailable) {
        throw conflictError(
          'Session query service is unavailable; cannot verify cold session ownership for growth proposal review.',
        )
      }
      if (sessionCtx.isSubagent) {
        throw new SessionMemoryPermissionError(rawSessionId, sessionCtx.mode, 'write')
      }
      if (sessionCtx.isGroup) {
        throw new SessionMemoryPermissionError(rawSessionId, 'readonly', 'write')
      }
      if (sessionCtx.mode !== 'write') {
        throw new SessionMemoryPermissionError(rawSessionId, sessionCtx.mode, 'write')
      }
      if (sessionCtx.conflict) {
        throw createOwnershipPermissionError(
          `[apsis-memory] Session "${rawSessionId}" has conflicting agent ownership; refusing growth proposal review.`,
        )
      }
    }
    const agentId = assertSafeAgentSlug(opts.agentId ?? sessionCtx?.agentId ?? getDefaultAgentId())
    if (rawSessionId && sessionCtx && sessionCtx.agentId && agentId !== sessionCtx.agentId) {
      throw createOwnershipPermissionError(
        `[apsis-memory] Session "${rawSessionId}" belongs to agent "${sessionCtx.agentId}", not "${agentId}".`,
      )
    }
    const paths = topology.ensureAgentScaffold(agentId)
    const coreInfra = getCoreInfra()

    const runReview = (): ReviewGrowthProposalResult => {
      if (!isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; enable memory before reviewing growth proposals.')
      }
      if (rawSessionId && sessionCtx) {
        const liveNow = lookupLiveSession(rawSessionId)
        if (liveNow) {
          if (isSubagentSession(liveNow) || isSharedGroupSession(liveNow)) {
            throw new SessionMemoryPermissionError(rawSessionId, getSessionMode(liveNow), 'write')
          }
          const liveModeNow = getSessionMode(liveNow)
          if (liveModeNow !== 'write') {
            throw new SessionMemoryPermissionError(rawSessionId, liveModeNow, 'write')
          }
          const liveOwnerNow = resolveAgentOwnershipForSession(liveNow)
          if (liveOwnerNow.conflict || liveOwnerNow.agentId !== agentId) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${rawSessionId}" ownership changed or conflicts with "${agentId}".`,
            )
          }
        } else if ((sessionMutationGen.get(sessionCtx.cleanSid) ?? 0) !== sessionCtx.mutationGen) {
          throw createOwnershipPermissionError(
            `[apsis-memory] Session "${rawSessionId}" state changed while review was queued.`,
          )
        }
      }
      let resolvedExplicitPersonaFile = opts.explicitPersonaFilePath
      if (!resolvedExplicitPersonaFile) {
        const existingProps = parseGrowthProposalRecords(cas.peek(paths.growthProposalsFile).content)
        const targetProp = existingProps.find(p => p.id === proposalId)
        const rawTargetSpec = (opts.targetRelPath ?? targetProp?.targetRelPath ?? '')
          .trim()
          .replace(/\\/g, '/')
        if (
          rawTargetSpec === 'SOUL.md' ||
          rawTargetSpec === 'PERSONA.md' ||
          rawTargetSpec === 'EXTERNAL_PERSONA'
        ) {
          resolvedExplicitPersonaFile = resolveStrictPersonaTargetFilePath(agentId)
        }
      }
      return reviewAndApplyGrowthProposal({
        paths,
        cas,
        proposalId,
        actor: opts.actor,
        decision: opts.decision,
        guardOptions: getPersonaGuardOptions(),
        ...(opts.feedback ? { feedback: opts.feedback } : {}),
        ...(opts.targetRelPath ? { targetRelPath: opts.targetRelPath } : {}),
        ...(resolvedExplicitPersonaFile
          ? { explicitPersonaFilePath: resolvedExplicitPersonaFile }
          : {}),
      })
    }

    const res = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:review-growth-proposal',
          label: `Review growth proposal ${proposalId}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runReview)
          },
        }).result
      : runReview()

    if (res.applied) {
      frozenPromptCache.clear()
      getAgentProfileSvc()?.notifyPersonaMutated?.(agentId)
      await reconcileAgentIndex(agentId, false, false)
    }
    bumpAgentRevision(agentId)
    emitChange()
    return res
  }

  const listPersonaVersions: ApsisMemoryService['listPersonaVersions'] = rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    return listPersonaVersionBackups(topology.ensureAgentScaffold(agentId))
  }

  const rollbackPersonaVersion: ApsisMemoryService['rollbackPersonaVersion'] = async (
    versionId,
    rawAgentId,
  ) => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before rolling back persona versions.')
    }
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.ensureAgentScaffold(agentId)
    const coreInfra = getCoreInfra()

    const runRollback = (): PersonaVersionBackupSummary => {
      if (!isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; enable memory before rolling back persona versions.')
      }
      return rollbackPersonaToVersion({
        paths,
        cas,
        versionId,
      })
    }

    const restored = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:rollback-persona-version',
          label: `Rollback persona version ${versionId}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runRollback)
          },
        }).result
      : runRollback()

    frozenPromptCache.clear()
    getAgentProfileSvc()?.notifyPersonaMutated?.(agentId)
    await reconcileAgentIndex(agentId, false, false)
    bumpAgentRevision(agentId)
    emitChange()
    return restored
  }

  const resolveHostIsZh = (): boolean => {
    const localeSvc = (
      ctx as unknown as { get(k: 'locale'): { current?: string | (() => string) } | undefined }
    ).get('locale')
    const raw =
      typeof localeSvc?.current === 'function'
        ? localeSvc.current()
        : typeof localeSvc?.current === 'string'
          ? localeSvc.current
          : process.env.APSIS_LOCALE ?? ''
    return /^zh/i.test(raw.trim())
  }

  const cmdText = (enText: string, zhText: string): string =>
    resolveHostIsZh() ? zhText : enText

  // 6. Register `/memory` Slash Command with strict `readonly` / `incognito`, self-delete guard (`CR-P2-09`), & i18n (`CR-P2-15`, `D2-10`, `D2-11`/`M09`)
  const MEMORY_SLASH_SUBCOMMANDS = [
    { name: 'status', syntax: 'status' },
    { name: 'search', syntax: 'search <q>' },
    { name: 'note', syntax: 'note <text>' },
    { name: 'forget', syntax: 'forget <itemId> [reason]' },
    { name: 'delete-session', syntax: 'delete-session <sid>' },
    { name: 'proposals', syntax: 'proposals' },
    { name: 'proposal-accept', syntax: 'proposal-accept <id> [targetRelPath]' },
    { name: 'proposal-reject', syntax: 'proposal-reject <id>' },
    { name: 'handoff', syntax: 'handoff' },
    { name: 'dream', syntax: 'dream' },
    { name: 'history-preview', syntax: 'history-preview' },
    { name: 'history-import', syntax: 'history-import [max]' },
    { name: 'mode', syntax: 'mode <write|readonly|incognito>' },
    { name: 'rebuild', syntax: 'rebuild' },
  ] as const
  const MEMORY_SLASH_NAMES_LIST = MEMORY_SLASH_SUBCOMMANDS.map(s => s.name).join('|')
  const MEMORY_SLASH_HINT = `[${MEMORY_SLASH_SUBCOMMANDS.map(s => s.syntax).join(' | ')}]`
  const MEMORY_SLASH_HELP_SYNTAX = MEMORY_SLASH_SUBCOMMANDS.map(s => s.syntax).join(', ')

  ctx.inject(['commands'], child => {
    child.effect(() =>
      child.commands.register({
        definitionId: '@apsis-ai/memory:memory' as NonNullable<CommandDefinition['definitionId']>,
        name: 'memory',
        description: cmdText(
          `Inspect, search, note, forget, govern, or select blank-session memory mode (/memory ${MEMORY_SLASH_NAMES_LIST})`,
          `查看、检索、速记、遗忘、治理长期记忆，或在开聊前切换会话记忆模式 (/memory ${MEMORY_SLASH_NAMES_LIST})`,
        ),
        input: {
          hint: MEMORY_SLASH_HINT,
        },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id)
          const cmdOwnership = resolveAgentOwnershipForSession(agent.session)
          if (cmdOwnership.conflict) {
            return {
              kind: 'error',
              text: cmdText(
                'Session partner ownership conflict detected; memory read/write is blocked for safety.',
                '检测到会话伙伴归属冲突，已出于安全隔离阻止长期记忆读写。',
              ),
            }
          }
          const agentId = cmdOwnership.agentId || getDefaultAgentId()
          const mode = getSessionMode(agent.session)
          const locked = hasSessionStarted(agent.session)

          if (!trimmed || trimmed === 'status') {
            if (mode === 'incognito') {
              return {
                kind: 'success',
                text: cmdText(
                  `[Apsis Memory · agent=${agentId} · mode=incognito (${locked ? 'locked' : 'blank'})] Memory read and write are strictly isolated in incognito mode.`,
                  `[Apsis 记忆 · 角色=${agentId} · 模式=incognito (${locked ? '已锁定' : '未开聊'})] 无痕模式下长期记忆读写已完全隔离。`,
                ),
              }
            }
            const stats = await reconcileAgentIndex(agentId, false, false, true)
            const conflictHint =
              conflictFiles.length > 0
                ? cmdText(
                    `\nConflicts isolated: ${conflictFiles.join(', ')}`,
                    `\n已隔离冲突副本: ${conflictFiles.join(', ')}`,
                  )
                : ''
            return {
              kind: 'success',
              text: cmdText(
                `[Apsis Memory · agent=${agentId} · mode=${mode} (${locked ? 'locked' : 'blank'})] Active items: ${String(stats.activeItemCount)}, Shared facts: ${String(stats.sharedFactCount)}, Invalidated: ${String(stats.invalidatedItemCount)}, Indexed files: ${String(stats.indexedFileCount)}.${conflictHint}`,
                `[Apsis 记忆 · 角色=${agentId} · 模式=${mode} (${locked ? '已锁定' : '未开聊'})] 生效条目: ${String(stats.activeItemCount)}, 公共事实: ${String(stats.sharedFactCount)}, 已失效: ${String(stats.invalidatedItemCount)}, 已索引文件: ${String(stats.indexedFileCount)}。${conflictHint}`,
              ),
            }
          }

          if (trimmed.startsWith('mode ')) {
            const nextMode = trimmed.slice(5).trim() as SessionMemoryMode
            if (nextMode !== 'write' && nextMode !== 'readonly' && nextMode !== 'incognito') {
              return {
                kind: 'error',
                text: cmdText(
                  'Usage: /memory mode <write|readonly|incognito>',
                  '用法: /memory mode <write|readonly|incognito>',
                ),
              }
            }
            try {
              setSessionMode(agent.session, nextMode)
              return {
                kind: 'success',
                text: cmdText(
                  `Session memory mode set to "${nextMode}" (will lock once the first message is sent).`,
                  `当前会话记忆模式已设为 "${nextMode}"（发送首条消息后自动锁定）。`,
                ),
              }
            } catch (err) {
              if (err instanceof SessionModeLockedError) {
                return {
                  kind: 'error',
                  text: cmdText(
                    `Session has already started (current mode: "${mode}"). Memory mode cannot be changed mid-session; please open a new session.`,
                    `会话已开始（当前模式: "${mode}"），中途不可切换记忆模式；请新开对话选择模式。`,
                  ),
                }
              }
              throw err
            }
          }

          if (mode === 'incognito') {
            return {
              kind: 'error',
              text: cmdText(
                'This session is in "incognito" memory mode; all memory reads and writes are disabled.',
                '当前处于 "incognito" 无痕模式，所有长期记忆读写均已禁用。',
              ),
            }
          }

          if (trimmed === 'rebuild') {
            if (mode === 'write') {
              await flushQuietMaintenance(agentId)
            }
            const stats = await reconcileAgentIndex(agentId, true, mode === 'write')
            return {
              kind: 'success',
              text: cmdText(
                `Rebuilt external SQLite index for "${agentId}": ${String(stats.activeItemCount)} active items indexed.`,
                `已重建 "${agentId}" 的外置 SQLite 索引：共索引 ${String(stats.activeItemCount)} 条生效记忆。`,
              ),
            }
          }

          if (trimmed === 'handoff') {
            const paths = topology.forAgent(agentId)
            const doc = parseHandoffDocument(cas.peek(paths.handoffFile).content)
            if (doc.entries.length === 0) {
              return {
                kind: 'success',
                text: cmdText('HANDOFF.md currently has no recorded sessions.', 'HANDOFF.md 当前暂无交接记录。'),
              }
            }
            const lines = doc.entries.map(
              e => `• [${e.sessionId.slice(0, 8)} seq:${String(e.lastEventSeq)}] ${e.title}: ${e.summary}`,
            )
            return { kind: 'success', text: lines.join('\n') }
          }

          if (trimmed === 'dream') {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: cmdText(
                  `This session is in "${mode}" memory mode; Dreaming consolidation is disabled.`,
                  `当前会话处于 "${mode}" 模式，后台记忆整理（Dreaming）已禁用。`,
                ),
              }
            }
            const dreamRes = await runDreaming({ agentId })
            return {
              kind: 'success',
              text: cmdText(
                `[Dreaming · ${agentId}] Processed ${String(dreamRes.processedSessions)} session(s): +${String(dreamRes.addedCount)} items, ${String(dreamRes.supersededCount)} superseded, ${String(dreamRes.proofIncrementedCount)} proof updates (${String(dreamRes.promotedCount)} promoted), ${String(dreamRes.journalAppendedCount)} journal blocks.`,
                `[记忆整理 · ${agentId}] 已处理 ${String(dreamRes.processedSessions)} 个会话：新增 ${String(dreamRes.addedCount)} 条，替代 ${String(dreamRes.supersededCount)} 条，印证更新 ${String(dreamRes.proofIncrementedCount)} 条（升格 ${String(dreamRes.promotedCount)} 条），追加手记 ${String(dreamRes.journalAppendedCount)} 段。`,
              ),
            }
          }

          if (trimmed.startsWith('search ')) {
            const q = trimmed.slice(7).trim()
            if (!q) {
              return {
                kind: 'error',
                text: cmdText('Usage: /memory search <query>', '用法: /memory search <关键词>'),
              }
            }
            // Cold-start index hydration before searching (`D2-10`): ensure fresh SQLite FTS rows
            // exist on first search after boot and fail closed if hydration fails.
            const searchTimeoutMs = Math.max(
              2_500,
              readVolatile(liveCfg().recallTimeoutMs ?? config.recallTimeoutMs, 800),
            )
            const deadlineMs = performance.now() + searchTimeoutMs
            const hydrateStatus = await ensureInitialAgentIndexHydrated(agentId, deadlineMs)
            if (hydrateStatus === 'failed') {
              return {
                kind: 'error',
                text: cmdText(
                  `Memory index hydration failed for "${agentId}"; try "/memory rebuild".`,
                  `角色 "${agentId}" 的记忆索引预热失败，请先执行 "/memory rebuild" 重建索引。`,
                ),
              }
            }
            const remainingMs = Math.floor(deadlineMs - performance.now())
            if (hydrateStatus === 'timed_out' || remainingMs <= 1) {
              return {
                kind: 'error',
                text: cmdText(
                  `Memory search timed out while hydrating index for "${agentId}".`,
                  `预热 "${agentId}" 记忆索引超时，请稍后重试。`,
                ),
              }
            }
            const includeSharedNow = isSharePublicFactsEnabled()
            const res = await getWorkerForAgent(agentId).searchHybrid({
              query: q,
              includeShared: includeSharedNow,
              limit: 5,
              knownVocatives: getKnownVocativeList(),
              disableVectorSearch: !isMemoryEnabled(),
              timeoutMs: remainingMs,
            })
            const validHits = filterValidDeliveredHits(agentId, res.hits, includeSharedNow)
            if (validHits.length === 0) {
              return {
                kind: 'success',
                text: cmdText(`No memory items matched "${q}".`, `未检索到匹配 "${q}" 的记忆条目。`),
              }
            }
            return {
              kind: 'success',
              text: validHits
                .map(
                  h =>
                    `[${h.itemId} · ${h.channel ?? 'fts'}:${String(h.score)} · ${h.sinceDate}] ${h.textPreview}`,
                )
                .join('\n'),
            }
          }

          if (trimmed.startsWith('note ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: cmdText(
                  `This session is in "${mode}" memory mode; writing notes is disabled.`,
                  `当前会话处于 "${mode}" 模式，不可写入速记。`,
                ),
              }
            }
            const noteBody = trimmed.slice(5).trim()
            if (!noteBody) {
              return {
                kind: 'error',
                text: cmdText('Usage: /memory note <text>', '用法: /memory note <内容>'),
              }
            }
            const { itemId } = await addQuickNote(noteBody, agentId, sid)
            return {
              kind: 'success',
              text: cmdText(
                `Saved atomic memory item ${itemId} to facts_and_prefs.md & inbox.`,
                `已保存原子记忆条目 ${itemId} 至 facts_and_prefs.md 与收件箱。`,
              ),
            }
          }

          if (trimmed.startsWith('forget ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: cmdText(
                  `This session is in "${mode}" memory mode; forgetting items is disabled.`,
                  `当前会话处于 "${mode}" 模式，不可执行遗忘操作。`,
                ),
              }
            }
            const rest = trimmed.slice(7).trim()
            const spaceIdx = rest.indexOf(' ')
            const targetItemId = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx).trim()
            const reason = spaceIdx === -1 ? undefined : rest.slice(spaceIdx + 1).trim()
            if (!targetItemId) {
              return {
                kind: 'error',
                text: cmdText(
                  'Usage: /memory forget <itemId> [reason]',
                  '用法: /memory forget <条目ID> [原因]',
                ),
              }
            }
            const fRes = await forgetItem(targetItemId, {
              agentId,
              sessionId: sid,
              ...(reason ? { reason } : {}),
            })
            if (!fRes.found) {
              return {
                kind: 'error',
                text: cmdText(`Memory item "${targetItemId}" not found.`, `未找到记忆条目 "${targetItemId}"。`),
              }
            }
            return {
              kind: 'success',
              text: cmdText(
                `Explicitly forgot item ${fRes.itemId} -> tombstone ${fRes.tombstoneId ?? ''} recorded in .forgotten.jsonl.`,
                `已显式遗忘条目 ${fRes.itemId} -> 墓碑 ${fRes.tombstoneId ?? ''} 已写入 .forgotten.jsonl。`,
              ),
            }
          }

          if (trimmed.startsWith('delete-session ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: cmdText(
                  `This session is in "${mode}" memory mode; session deletion cascade is disabled.`,
                  `当前会话处于 "${mode}" 模式，不可执行级联删除会话操作。`,
                ),
              }
            }
            const targetSid = trimmed.slice('delete-session '.length).trim()
            if (!targetSid) {
              return {
                kind: 'error',
                text: cmdText(
                  'Usage: /memory delete-session <sessionId>',
                  '用法: /memory delete-session <会话ID>',
                ),
              }
            }
            // Self-delete deadlock guard (`CR-P2-09`): forbid deleting the active session executing this command!
            if (targetSid.replace(/^s_/, '') === sid.replace(/^s_/, '')) {
              return {
                kind: 'error',
                text: cmdText(
                  'Cannot delete the currently active session from within itself. Switch to another session or close this session first.',
                  '不能在当前对话内直接删除自身会话；请切换到其他对话或关闭当前对话后再删除。',
                ),
              }
            }
            try {
              const delRes = await deleteSessionCascade(targetSid, {
                forbidLive: true,
                activeSessionId: sid,
              })
              return {
                kind: 'success',
                text: cmdText(
                  `[Session Cascade · ${delRes.sessionId}] Deleted ${String(delRes.deletedItemIds.length)} item(s), pruned ${String(delRes.prunedMultiSourceItemIds.length)} multi-source item(s), stripped ${String(delRes.strippedJournalParagraphs)} journal paragraph(s).`,
                  `[会话级联清理 · ${delRes.sessionId}] 已删除 ${String(delRes.deletedItemIds.length)} 条记忆，裁剪 ${String(delRes.prunedMultiSourceItemIds.length)} 条多源记忆，剥离 ${String(delRes.strippedJournalParagraphs)} 段手记。`,
                ),
              }
            } catch (err) {
              return {
                kind: 'error',
                text: err instanceof Error ? err.message : String(err),
              }
            }
          }

          if (trimmed === 'proposals') {
            const props = filterVisibleGrowthProposals(listGrowthProposals(agentId))
            if (props.length === 0) {
              return {
                kind: 'success',
                text: cmdText('No growth proposals recorded.', '当前暂无成长建议记录。'),
              }
            }
            return {
              kind: 'success',
              text: props
                .map(p => {
                  const targetHint = p.targetRelPath ? ` -> ${p.targetRelPath}` : ''
                  const legacyHint =
                    p.direction === 'user_to_agent'
                      ? cmdText(' [legacy read-only]', ' [历史只读]')
                      : ''
                  return `• [${p.status}] ${p.id}${targetHint}${legacyHint} · ${p.title}`
                })
                .join('\n'),
            }
          }

          if (trimmed === 'history-preview') {
            const prev = await previewHistoricalSessions(agentId)
            if (prev.sessionCount === 0) {
              return {
                kind: 'success',
                text: cmdText(
                  'No unmanaged historical sessions found.',
                  '未发现尚未纳管的历史旧会话。',
                ),
              }
            }
            return {
              kind: 'success',
              text: cmdText(
                `[Historical Sessions Preview · ${agentId}] ${String(prev.sessionCount)} unmanaged session(s), ${String(prev.totalTurns)} turn(s), ~${String(prev.estimatedInputTokens)} estimated input tokens. Run "/memory history-import [maxSessions]" to consolidate.`,
                `[历史旧会话预览 · ${agentId}] 共发现 ${String(prev.sessionCount)} 个未纳管历史会话、${String(prev.totalTurns)} 轮对话，预估消耗约 ${String(prev.estimatedInputTokens)} 输入 Token。确认导入请执行 "/memory history-import [最大数量]"。`,
              ),
            }
          }

          if (trimmed === 'history-import' || trimmed.startsWith('history-import ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: cmdText(
                  `This session is in "${mode}" memory mode; importing historical sessions is disabled.`,
                  `当前会话处于 "${mode}" 模式，不可导入整理历史旧会话。`,
                ),
              }
            }
            const arg = trimmed === 'history-import' ? '' : trimmed.slice('history-import '.length).trim()
            const parsedMax = arg ? Number(arg) : undefined
            if (arg && (!Number.isInteger(parsedMax) || (parsedMax ?? 0) <= 0)) {
              return {
                kind: 'error',
                text: cmdText(
                  'Usage: /memory history-import [maxSessions]',
                  '用法: /memory history-import [最大会话数]',
                ),
              }
            }
            const impRes = await consolidateHistoricalSessions({
              agentId,
              ...(parsedMax ? { maxSessions: parsedMax } : {}),
            })
            return {
              kind: 'success',
              text: cmdText(
                `[Historical Import · ${agentId}] Consolidated ${String(impRes.processedSessions)} historical session(s): +${String(impRes.addedCount)} items, ${String(impRes.journalAppendedCount)} journal blocks.`,
                `[历史旧会话导入 · ${agentId}] 已整理 ${String(impRes.processedSessions)} 个历史会话：新增 ${String(impRes.addedCount)} 条记忆，追加 ${String(impRes.journalAppendedCount)} 段手记。`,
              ),
            }
          }

          if (trimmed.startsWith('proposal-accept ') || trimmed.startsWith('proposal-reject ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: cmdText(
                  `This session is in "${mode}" memory mode; reviewing growth proposals is disabled.`,
                  `当前会话处于 "${mode}" 模式，不可审批成长建议。`,
                ),
              }
            }
            const isAccept = trimmed.startsWith('proposal-accept ')
            const rawRest = trimmed
              .slice((isAccept ? 'proposal-accept ' : 'proposal-reject ').length)
              .trim()
            const spaceIdx = rawRest.indexOf(' ')
            const propId = spaceIdx === -1 ? rawRest : rawRest.slice(0, spaceIdx).trim()
            const targetRelPath =
              isAccept && spaceIdx !== -1 ? rawRest.slice(spaceIdx + 1).trim() || undefined : undefined
            if (!propId) {
              return {
                kind: 'error',
                text: cmdText(
                  'Usage: /memory proposal-accept <id> [targetRelPath] | /memory proposal-reject <id>',
                  '用法: /memory proposal-accept <建议ID> [目标文件路径] | /memory proposal-reject <建议ID>',
                ),
              }
            }
            try {
              const revRes = await reviewGrowthProposal(propId, {
                agentId,
                sessionId: sid,
                actor: 'user',
                decision: isAccept ? 'accept' : 'reject',
                ...(targetRelPath ? { targetRelPath } : {}),
              })
              return {
                kind: 'success',
                text: cmdText(
                  `Proposal ${revRes.proposal.id} -> status=${revRes.proposal.status}, applied=${String(revRes.applied)}${revRes.backupVersion ? ` (backup: ${revRes.backupVersion.versionId})` : ''}.`,
                  `成长建议 ${revRes.proposal.id} -> 状态=${revRes.proposal.status}，已应用=${revRes.applied ? '是' : '否'}${revRes.backupVersion ? `（备份版本: ${revRes.backupVersion.versionId}）` : ''}。`,
                ),
              }
            } catch (err) {
              return {
                kind: 'error',
                text: err instanceof Error ? err.message : String(err),
              }
            }
          }

          return {
            kind: 'error',
            text: cmdText(
              `Unknown subcommand. Supported: ${MEMORY_SLASH_HELP_SYNTAX}.`,
              `未知子命令。支持: ${MEMORY_SLASH_HELP_SYNTAX}。`,
            ),
          }
        },
      }),
    )
  })

  // 7. Register On-Demand Agent Tools: `memory_search`, `memory_read_origin` & `memory_remember` (strict `enabled`, `incognito` & `sharePublicFacts` gates!)
  ctx.inject(['tools'], child => {
    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_search',
          description:
            'Search long-term memory items by keywords or proper nouns. Automatic recall already runs before EVERY turn; if no <apsis-memory-recall> block appeared (and no status="timeout"), nothing matched the user message—do NOT call this for routine turns unless status="timeout", omitted > 0, or pivoting to a different entity/topic.',
          parameters: {
            query: {
              type: 'string',
              required: true,
              description: 'Keywords or proper nouns to search in long-term memory.',
            },
            limit: {
              type: 'integer',
              description: 'Maximum items to return (1-10, default 5).',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                blockedByMode: { type: 'string' },
                hits: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      itemId: { type: 'string', required: true },
                      text: { type: 'string', required: true },
                      sinceDate: { type: 'string', required: true },
                      category: { type: 'string', required: true },
                      score: { type: 'number', required: true },
                    },
                  },
                  required: true,
                },
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
            },
          },
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            if (disposed || !isMemoryEnabled()) {
              return { blockedByMode: 'disabled', hits: [] }
            }
            if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
              return { blockedByMode: 'incognito', hits: [] }
            }
            if (exec.agent) {
              if (isSharedGroupSession(exec.agent.session)) return { blockedByMode: 'group_ephemeral', hits: [] }
              const searchOwnership = resolveAgentOwnershipForSession(exec.agent.session)
              if (searchOwnership.conflict) {
                return { blockedByMode: 'ownership_conflict', hits: [] }
              }
            }
            const agentId = exec.agent
              ? resolveAgentIdForSession(exec.agent.session)
              : getDefaultAgentId()
            const lim = Math.max(1, Math.min(10, args.limit ?? 5))
            const searchStartMs = performance.now()
            // On-demand `memory_search` is the explicit fallback after a pre-step recall timeout,
            // so it carries a >= 2500ms interactive deadline while still enforcing hydration & live gates.
            const toolTimeoutMs = Math.max(
              2_500,
              readVolatile(liveCfg().recallTimeoutMs ?? config.recallTimeoutMs, 800),
            )
            const deadlineMs = searchStartMs + toolTimeoutMs
            const hydrateStatus = await ensureInitialAgentIndexHydrated(agentId, deadlineMs)
            if (disposed || !isMemoryEnabled()) {
              return { blockedByMode: 'disabled', hits: [] }
            }
            if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
              return { blockedByMode: 'incognito', hits: [] }
            }
            if (exec.agent) {
              if (isSharedGroupSession(exec.agent.session)) return { blockedByMode: 'group_ephemeral', hits: [] }
              const postHydrateOwner = resolveAgentOwnershipForSession(exec.agent.session)
              if (postHydrateOwner.conflict || postHydrateOwner.agentId !== agentId) {
                return { blockedByMode: 'ownership_conflict', hits: [] }
              }
            }
            const remainingTimeoutMs = Math.floor(deadlineMs - performance.now())
            if (hydrateStatus === 'failed' || hydrateStatus === 'timed_out' || remainingTimeoutMs <= 1) {
              return { hits: [] }
            }
            const outcome = await getWorkerForAgent(agentId).searchHybrid({
              query: args.query,
              includeShared: isSharePublicFactsEnabled(),
              limit: lim,
              knownVocatives: getKnownVocativeList(),
              timeoutMs: remainingTimeoutMs,
            })
            if (disposed || !isMemoryEnabled()) {
              return { blockedByMode: 'disabled', hits: [] }
            }
            if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
              return { blockedByMode: 'incognito', hits: [] }
            }
            if (exec.agent) {
              if (isSharedGroupSession(exec.agent.session)) return { blockedByMode: 'group_ephemeral', hits: [] }
              const finalSearchOwner = resolveAgentOwnershipForSession(exec.agent.session)
              if (finalSearchOwner.conflict || finalSearchOwner.agentId !== agentId) {
                return { blockedByMode: 'ownership_conflict', hits: [] }
              }
            }
            if (outcome.timedOut || performance.now() > deadlineMs) {
              return { hits: [] }
            }
            const filteredHits = filterValidDeliveredHits(
              agentId,
              outcome.hits,
              isSharePublicFactsEnabled(),
            )
            return {
              hits: filteredHits.map(h => ({
                itemId: h.itemId,
                text: h.textPreview,
                sinceDate: h.sinceDate,
                category: h.category,
                score: h.score,
              })),
            }
          },
        }),
      ),
    )

    const readOriginTurnExcerpts = async (
      srcAnchors: readonly string[],
      allowedAgentId: string,
    ): Promise<MemoryOriginExcerpt[]> => {
      const MAX_ORIGIN_EXCERPTS = 6
      const MAX_ORIGIN_TOTAL_CHARS = 4_800
      const MAX_ORIGIN_SIDE_CHARS = 800

      const excerpts: MemoryOriginExcerpt[] = []
      let totalChars = 0

      await ensureQuarantinedLineageRebuiltAsync()
      if (readGovernanceMetaReadOnly(topology.memoryRootDir).corrupt) {
        return []
      }
      const govMeta = syncEnabledGovernanceMeta()
      const lineage = loadSessionLineageLedger(topology.sessionLineageFile)
      const sessionQuerySvc = (
        ctx as unknown as {
          get(k: 'sessionQuery'):
            | {
                observeSession?(
                  id: SessionId,
                ): Promise<{ header: Session['header']; events: readonly SessionEvent[]; [Symbol.dispose]?: () => void }>
              }
            | undefined
        }
      ).get('sessionQuery')

      const inspectColdSessionAuthAsync = async (
        sidToInspect: string,
      ): Promise<{
        readonly allowed: boolean
        readonly events?: readonly SessionEvent[]
        readonly disabledSeqRanges?: readonly (readonly [number, number])[]
      }> => {
        if (hasPendingDeleteFlag(sidToInspect)) return { allowed: false }
        const ledgerEntry = lookupLedgerEntry(lineage.sessions, sidToInspect)
        if (ledgerEntry?.origin === 'subagent' || ledgerEntry?.mode === 'incognito') {
          return { allowed: false }
        }
        if (!sessionQuerySvc?.observeSession) return { allowed: false }

        let primaryEvents: readonly SessionEvent[] | undefined
        let directMode: SessionMemoryMode | undefined = ledgerEntry?.mode
        let directAgentId: string | undefined = ledgerEntry?.agentId
        let sawMemoryPluginEvent = false
        let logDisabledRanges: readonly (readonly [number, number])[] = []
        let nextParentId: string | undefined = ledgerEntry?.parentSessionId

        try {
          const coldRes = await readColdSessionSnapshotAsync(sidToInspect)
          if (!coldRes.observed) return { allowed: false }
          const obs = coldRes.observed
          if (obs.header?.origin === 'subagent') return { allowed: false }
          primaryEvents = obs.events
          if (!nextParentId && obs.header?.parentSession) {
            nextParentId = String(obs.header.parentSession)
          }
          const coldMeta = extractSessionLogGovernanceMeta(obs.events, obs.inheritedEventCount)
          sawMemoryPluginEvent = coldMeta.sawMemoryPluginRecord
          if (coldMeta.mode) directMode = coldMeta.mode
          const coldMemOwner = coldMeta.agentId ?? directAgentId
          const coldProfileOwner = coldMeta.profileAgentId
          if (coldMemOwner && coldProfileOwner && coldMemOwner !== coldProfileOwner) {
            return { allowed: false }
          }
          directAgentId = coldMemOwner ?? coldProfileOwner
          logDisabledRanges = mergeDisabledRangeLists(
            coldMeta.disabledSeqRanges,
            computeTimeWindowDisabledSeqRanges(obs.events, govMeta.disabledTimeIntervals),
          )
        } catch {
          return { allowed: false }
        }

        // Refuse unmanaged pre-memory / disabled-window cold sessions (`R2-P1-01`, `R2-P1-02` & `R3-P1-01`)!
        if (ledgerEntry === undefined && !sawMemoryPluginEvent) {
          return { allowed: false }
        }
        if (directMode === 'incognito') {
          return { allowed: false }
        }

        // Walk ancestor chain (up to 16 hops) for `incognito` / `pendingDelete` / `agentId` inheritance!
        let inheritedAgentId: string | undefined
        const visitedAncestors = new Set<string>([sidToInspect])
        let curParent = nextParentId
        for (let hop = 0; hop < 16 && curParent && !visitedAncestors.has(curParent); hop += 1) {
          visitedAncestors.add(curParent)
          if (hasPendingDeleteFlag(curParent)) return { allowed: false }
          const ancEntry = lineage.sessions[curParent]
          if (ancEntry?.origin === 'subagent' || ancEntry?.mode === 'incognito') {
            return { allowed: false }
          }
          if (!inheritedAgentId && ancEntry?.agentId) {
            inheritedAgentId = ancEntry.agentId
          }
          let parentOfCur = ancEntry?.parentSessionId
          if (sessionQuerySvc.observeSession && (!ancEntry || !parentOfCur)) {
            try {
              const ancObs = await sessionQuerySvc.observeSession(curParent as SessionId)
              try {
                if (ancObs.header?.origin === 'subagent') return { allowed: false }
                if (!parentOfCur && ancObs.header?.parentSession) {
                  parentOfCur = String(ancObs.header.parentSession)
                }
                const ancMeta = extractSessionLogGovernanceMeta(ancObs.events)
                if (ancMeta.mode === 'incognito') {
                  return { allowed: false }
                }
                if (!inheritedAgentId && ancMeta.agentId) {
                  inheritedAgentId = ancMeta.agentId
                }
              } finally {
                ancObs[Symbol.dispose]?.()
              }
            } catch {
              // Ancestor log may already be absent
            }
          }
          curParent = parentOfCur
        }

        const resolvedOwner = directAgentId ?? inheritedAgentId ?? getDefaultAgentId()
        // CRITICAL (`R2-P1-01`): `sharePublicFacts` authorizes distilled `shared/facts.md` text ONLY,
        // NEVER raw private conversation transcripts belonging to another Agent!
        if (resolvedOwner !== allowedAgentId) {
          return { allowed: false }
        }

        const combinedDisabled = mergeDisabledRangeLists(
          ledgerEntry?.disabledSeqRanges,
          logDisabledRanges,
        )

        return {
          allowed: true,
          ...(primaryEvents ? { events: primaryEvents } : {}),
          ...(combinedDisabled.length > 0 ? { disabledSeqRanges: combinedDisabled } : {}),
        }
      }

      for (const anchor of srcAnchors.slice(0, 5)) {
        if (excerpts.length >= MAX_ORIGIN_EXCERPTS || totalChars >= MAX_ORIGIN_TOTAL_CHARS) {
          break
        }
        const m = /^s_([^#]+)#t(\d+)(?:-(\d+))?$/u.exec(anchor.trim())
        if (!m?.[1] || !m[2]) continue
        const targetSid = m[1]
        const startTurn = Number(m[2])
        const endTurn = m[3] ? Number(m[3]) : startTurn
        if (!Number.isInteger(startTurn) || startTurn < 1 || !Number.isInteger(endTurn) || endTurn < startTurn) {
          continue
        }

        let events: readonly SessionEvent[] | undefined
        let disabledSeqRanges: readonly (readonly [number, number])[] | undefined =
          lineage.sessions[targetSid]?.disabledSeqRanges

        const live = lookupLiveSession(targetSid)
        if (live) {
          if (
            isSubagentSession(live) ||
            hasPendingDeleteFlag(targetSid) ||
            getSessionMode(live) === 'incognito'
          ) {
            continue
          }
          // CRITICAL (`R2-P1-01` & `UX4-P1-02`): Strict same-Agent check — NEVER bypass via `sharePublicFacts` or conflicting ownership!
          const liveOriginOwnership = resolveAgentOwnershipForSession(live)
          if (liveOriginOwnership.conflict || liveOriginOwnership.agentId !== allowedAgentId) {
            continue
          }
          if (lineage.sessions[targetSid] === undefined && !isMemoryEnabled()) {
            continue
          }
          events = readSessionEventsSafe(live)
          const liveMeta = extractSessionLogGovernanceMeta(events)
          disabledSeqRanges = mergeDisabledRangeLists(
            disabledSeqRanges,
            mergeDisabledRangeLists(
              liveMeta.disabledSeqRanges,
              computeTimeWindowDisabledSeqRanges(events, govMeta.disabledTimeIntervals),
            ),
          )
        } else {
          const coldAuth = await inspectColdSessionAuthAsync(targetSid)
          if (!coldAuth.allowed) continue
          events = coldAuth.events
          disabledSeqRanges = coldAuth.disabledSeqRanges
        }

        if (!events || events.length === 0) continue
        const maxSeq = Number(events.at(-1)?.seq ?? 0)
        if (maxSeq <= 0) continue
        const parsed = extractAuthenticIncrementalTurns({
          events,
          dreamedUpToSeq: 0,
          currentSeq: maxSeq,
          ...(disabledSeqRanges ? { disabledSeqRanges } : {}),
        })

        // Bound wide ranges (`#t1-500`) to head + tail endpoints (`R2-P1-01`)!
        const allowedTurns =
          endTurn - startTurn + 1 > 4
            ? new Set<number>([startTurn, startTurn + 1, endTurn - 1, endTurn])
            : null

        for (const t of parsed.primaryTurns) {
          if (excerpts.length >= MAX_ORIGIN_EXCERPTS || totalChars >= MAX_ORIGIN_TOTAL_CHARS) {
            break
          }
          if (t.turnNumber < startTurn || t.turnNumber > endTurn) continue
          if (allowedTurns && !allowedTurns.has(t.turnNumber)) continue

          const remainingBudget = MAX_ORIGIN_TOTAL_CHARS - totalChars
          if (remainingBudget <= 0) break
          const sideCap = Math.max(80, Math.min(MAX_ORIGIN_SIDE_CHARS, Math.floor(remainingBudget / 2)))
          const userText = t.userText.slice(0, sideCap)
          const assistantText = t.assistantText.slice(0, sideCap)
          totalChars += userText.length + assistantText.length

          excerpts.push({
            anchor,
            sessionId: targetSid,
            turnNumber: t.turnNumber,
            userText,
            assistantText,
          })
        }
      }
      return excerpts
    }

    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_read_origin',
          description:
            'Inspect memory metadata, source anchors and original turn excerpts (#tN) for an atomic item (m_...) or a read-only journal paragraph (j_...).',
          parameters: {
            itemId: {
              type: 'string',
              required: true,
              description: 'An m_... or j_... ID from memory recall or search.',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                found: { type: 'boolean', required: true },
                itemId: { type: 'string', required: true },
                blockedByMode: { type: 'string' },
                text: { type: 'string' },
                src: { type: 'array', items: { type: 'string' } },
                since: { type: 'string' },
                fileRelPath: { type: 'string' },
                excerpts: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      anchor: { type: 'string', required: true },
                      sessionId: { type: 'string', required: true },
                      turnNumber: { type: 'integer', required: true },
                      userText: { type: 'string', required: true },
                      assistantText: { type: 'string', required: true },
                    },
                  },
                },
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
            },
          },
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            if (!isMemoryEnabled()) {
              return {
                found: false,
                itemId: args.itemId,
                blockedByMode: 'disabled',
              }
            }
            if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
              return {
                found: false,
                itemId: args.itemId,
                blockedByMode: 'incognito',
              }
            }
            if (exec.agent) {
              if (isSharedGroupSession(exec.agent.session)) {
                return { found: false, itemId: args.itemId, blockedByMode: 'group_ephemeral' }
              }
              const originOwnership = resolveAgentOwnershipForSession(exec.agent.session)
              if (originOwnership.conflict) {
                return {
                  found: false,
                  itemId: args.itemId,
                  blockedByMode: 'ownership_conflict',
                }
              }
            }
            const agentId = exec.agent
              ? resolveAgentIdForSession(exec.agent.session)
              : getDefaultAgentId()
            const paths = topology.forAgent(agentId)
            const includeShared = isSharePublicFactsEnabled()
            const journal = findJournalEntry(topology.memoryRootDir, paths, args.itemId)
            const candidateFiles = journal
              ? [join(paths.journalDir, journal.date + '.md')]
              : [
                  ...(includeShared ? [topology.sharedFactsFile] : []),
                  ...Object.values(paths.itemFiles),
                ]

            for (const f of candidateFiles) {
              if (!existsSync(f)) continue
              const items = journal
                ? [{ id: journal.entryId, text: journal.text, since: journal.date, src: journal.src.split(',') }]
                : extractAtomicItems(parseAtomicDocument(readFileWithShaReadOnly(f).content), { includeInvalidated: true })
              for (const item of items) {
                if (item.id === args.itemId) {
                  const excerpts = await readOriginTurnExcerpts(item.src, agentId)
                  if (disposed || !isMemoryEnabled()) {
                    return { found: false, itemId: args.itemId, blockedByMode: 'disabled' }
                  }
                  if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
                    return { found: false, itemId: args.itemId, blockedByMode: 'incognito' }
                  }
                  if (exec.agent) {
                    if (isSharedGroupSession(exec.agent.session)) {
                      return { found: false, itemId: args.itemId, blockedByMode: 'group_ephemeral' }
                    }
                    const finalOriginOwner = resolveAgentOwnershipForSession(exec.agent.session)
                    if (finalOriginOwner.conflict || finalOriginOwner.agentId !== agentId) {
                      return {
                        found: false,
                        itemId: args.itemId,
                        blockedByMode: 'ownership_conflict',
                      }
                    }
                  }
                  if (f === topology.sharedFactsFile && !isSharePublicFactsEnabled()) {
                    return { found: false, itemId: args.itemId }
                  }
                  if (journal && !findJournalEntry(topology.memoryRootDir, paths, args.itemId)) {
                    return { found: false, itemId: args.itemId }
                  }
                  return {
                    found: true,
                    itemId: item.id,
                    text: item.text,
                    src: [...item.src],
                    since: item.since,
                    fileRelPath: toPosixRelPath(topology.memoryRootDir, f),
                    excerpts,
                  }
                }
              }
            }

            return {
              found: false,
              itemId: args.itemId,
            }
          },
        }),
      ),
    )

    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_remember',
          description:
            'Persist or update a concise, durable atomic memory item immediately in write-mode sessions (without waiting for background Dreaming). Use only when the user explicitly asks to remember/update something on the spot or to capture a high-salience durable fact, preference, or note; never store secrets or transient chatter.',
          parameters: {
            text: {
              type: 'string',
              required: true,
              description:
                'Single-sentence self-contained memory statement in the conversation language (no secrets or credentials).',
            },
            category: {
              type: 'string',
              enum: ['facts_and_prefs', 'experiences', 'observations'],
              description:
                'Target ledger: facts_and_prefs (default), experiences, or observations.',
            },
            supersedesItemId: {
              type: 'string',
              description:
                'Optional existing private memory item ID (m_...) superseded/updated by this new statement (private items only — do not pass IDs tagged "shared", which live in the separate shared facts ledger).',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                saved: { type: 'boolean', required: true },
                itemId: { type: 'string' },
                category: { type: 'string' },
                src: { type: 'string' },
                fileRelPath: { type: 'string' },
                supersededItemId: { type: 'string' },
                deduplicated: { type: 'boolean' },
                redactedSecrets: { type: 'integer' },
                blockedByMode: { type: 'string' },
                rejectedReason: { type: 'string' },
                hint: { type: 'string' },
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
            },
          },
          isConcurrencySafe: () => false,
          async execute(args, exec) {
            if (!isMemoryEnabled()) {
              return { saved: false, blockedByMode: 'disabled' }
            }
            if (!exec.agent?.session) {
              return { saved: false, blockedByMode: 'no_session' }
            }
            if (!isForegroundAgent(exec.agent)) {
              return { saved: false, blockedByMode: getSessionMode(exec.agent.session) }
            }
            if (isSharedGroupSession(exec.agent.session)) {
              return { saved: false, blockedByMode: 'group_readonly' }
            }
            if (resolveAgentOwnershipForSession(exec.agent.session).conflict) {
              return { saved: false, blockedByMode: 'agent_mismatch' }
            }
            const sid = String(exec.agent.session.id)
            const turnNumber = inferCurrentSessionTurnNumber(exec.agent.session)
            const cat =
              args.category === 'facts_and_prefs' ||
              args.category === 'experiences' ||
              args.category === 'observations'
                ? args.category
                : undefined
            return rememberItem({
              text: args.text,
              ...(cat ? { category: cat } : {}),
              ...(args.supersedesItemId ? { supersedesItemId: args.supersedesItemId } : {}),
              sessionId: sid,
              ...(turnNumber !== undefined ? { turnNumber } : {}),
            })
          },
        }),
      ),
    )
  })

  // --- Batch 5: Full-Page Memory Browser, Search, CAS Edit, Safe File Reader & Tombstones ---

  const readFileMtimeMs = (absPath: string): number => {
    try {
      return Math.trunc(statSync(absPath).mtimeMs)
    } catch {
      return 0
    }
  }

  const isAtomicItemPinned = (item: AtomicMemoryItem): boolean =>
    item.extraMeta?.pinned === 'true' || item.extraMeta?.pinned === '1'

  interface ScannedBrowserItem {
    readonly item: MemoryBrowserItem
    readonly orderIdx: number
  }

  const scanDiskMemoryItems = (options: {
    readonly agentId: string
    readonly includeAgent: boolean
    readonly includeShared: boolean
    readonly category?: AtomicItemCategory
    readonly includeArchived?: boolean
  }): ScannedBrowserItem[] => {
    const paths = topology.forAgent(options.agentId)
    const targets: {
      readonly absPath: string
      readonly scope: 'agent' | 'shared'
      readonly category: AtomicItemCategory
      readonly archived: boolean
    }[] = []

    const agentCategories: readonly Exclude<AtomicItemCategory, 'shared_facts'>[] = [
      'facts_and_prefs',
      'experiences',
      'observations',
      'passersby',
    ]

    if (options.includeAgent) {
      for (const cat of agentCategories) {
        if (options.category && options.category !== cat) continue
        targets.push({
          absPath: paths.itemFiles[cat],
          scope: 'agent',
          category: cat,
          archived: false,
        })
        if (options.includeArchived) {
          targets.push({
            absPath: join(paths.archiveDir, `${cat}.md`),
            scope: 'agent',
            category: cat,
            archived: true,
          })
        }
      }
    }

    if (options.includeShared && (!options.category || options.category === 'shared_facts')) {
      targets.push({
        absPath: topology.sharedFactsFile,
        scope: 'shared',
        category: 'shared_facts',
        archived: false,
      })
    }

    const rawEntries: {
      readonly atomic: AtomicMemoryItem
      readonly scope: 'agent' | 'shared'
      readonly category: AtomicItemCategory
      readonly archived: boolean
      readonly fileRelPath: string
      readonly fileMtimeMs: number
      readonly fileSha256: string | null
      readonly orderIdx: number
    }[] = []
    const supersededIds = new Set<string>()
    let orderIdx = 0

    for (const target of targets) {
      const subrootDir = target.scope === 'shared' ? topology.sharedDir : paths.agentDir
      const checked = resolveAllowedMemoryPath(topology.memoryRootDir, subrootDir, target.absPath)
      if (!checked.exists) continue
      if (!checked.lstat?.isFile()) {
        throw forbiddenError(
          `Refusing non-regular memory ledger file "${toPosixRelPath(topology.memoryRootDir, target.absPath)}".`,
        )
      }
      const readRes = readFileWithShaReadOnly(checked.realPath)
      if (!readRes.exists) continue
      const fileMtimeMs = readRes.mtimeMs
      const fileRelPath = toPosixRelPath(topology.memoryRootDir, target.absPath)
      const parsed = parseAtomicDocument(readRes.content)
      for (const atomic of extractAtomicItems(parsed, { includeInvalidated: true })) {
        orderIdx += 1
        if (atomic.supersedes) {
          supersededIds.add(atomic.supersedes)
        }
        rawEntries.push({
          atomic,
          scope: target.scope,
          category: target.category,
          archived: target.archived,
          fileRelPath,
          fileMtimeMs,
          fileSha256: readRes.sha256,
          orderIdx,
        })
      }
    }

    return rawEntries.map(entry => {
      const { atomic } = entry
      const rawUpdated = atomic.extraMeta?.updated_at ? Number(atomic.extraMeta.updated_at) : NaN
      const updatedAt =
        Number.isFinite(rawUpdated) && rawUpdated > 0
          ? Math.trunc(rawUpdated)
          : entry.fileMtimeMs > 0
            ? entry.fileMtimeMs
            : undefined
      const invalidReason =
        atomic.extraMeta?.invalid_reason ||
        (atomic.invalidAt && supersededIds.has(atomic.id) ? 'superseded' : undefined)

      return {
        orderIdx: entry.orderIdx,
        item: {
          itemId: atomic.id,
          text: atomic.text,
          category: entry.category,
          scope: entry.scope,
          agentId: options.agentId,
          fileRelPath: entry.fileRelPath,
          since: atomic.since,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(atomic.invalidAt ? { invalidAt: atomic.invalidAt } : {}),
          ...(invalidReason ? { invalidReason } : {}),
          ...(atomic.supersedes ? { supersedes: atomic.supersedes } : {}),
          archived: entry.archived,
          pinned: isAtomicItemPinned(atomic),
          src: atomic.src,
          proofCount: atomic.proof ?? 1,
          sourceKind: classifyMemorySourceKind(atomic.src),
          fileMtimeMs: entry.fileMtimeMs,
          ...(entry.fileSha256 ? { fileSha256: entry.fileSha256 } : {}),
        },
      }
    })
  }

  const listJournalEntries: ApsisMemoryService['listJournalEntries'] = opts => {
    const agentId = assertSafeAgentSlug(opts.agentId)
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)))
    const paths = topology.forAgent(agentId)
    const dates = journalDates(topology.memoryRootDir, paths)
    const hydratedCounts = hydratedAgentIds.has(agentId)
      ? hydratedJournalDateCounts.get(agentId)
      : undefined
    const entries: JournalEntry[] = []
    let total = 0
    for (const date of dates) {
      const needMore = entries.length < limit
      const cachedCount = hydratedCounts?.has(date)
        ? hydratedCounts.get(date)!
        : getCachedJournalDayCount(topology.memoryRootDir, paths, date, journalDayStatCache)
      if (!needMore) {
        if (cachedCount !== undefined) {
          total += cachedCount
          continue
        }
        const day = readJournalDay(topology.memoryRootDir, paths, date, journalDayStatCache)
        if (day) total += day.entries.length
        continue
      }
      if (cachedCount !== undefined && total + cachedCount <= offset) {
        total += cachedCount
        continue
      }
      const day = readJournalDay(topology.memoryRootDir, paths, date, journalDayStatCache)
      if (!day) continue
      const ordered = [...day.entries].reverse()
      for (const entry of ordered) {
        if (total++ >= offset && entries.length < limit) entries.push(entry)
      }
    }
    return { agentId, entries, total, hasMore: offset + entries.length < total }
  }

  const commitJournalChange = async (opts: JournalMutationOptions | UpdateJournalEntryOptions) => {
    const agentId = assertSafeAgentSlug(opts.agentId)
    const epoch = purgedAgentEpochs.get(agentId) ?? 0
    const coreInfra = getCoreInfra()
    const action = 'text' in opts ? 'update_journal_entry' : 'delete_journal_entry'
    const runSync = () => {
      if (disposed || !isMemoryEnabled() || purgingAgentIds.has(agentId) ||
          (purgedAgentEpochs.get(agentId) ?? 0) !== epoch) {
        throw conflictError('Cannot change this journal while memory is unavailable.')
      }
      const mutation = mutateJournal(topology.memoryRootDir, topology.forAgent(agentId), cas, opts)
      hydratedAgentIds.delete(agentId)
      for (const id of mutation.survivingIds) purgedItemIds.delete(id)
      if (mutation.removedIds.length > 0) {
        traceLogger.scrubItems(mutation.removedIds)
        for (const id of mutation.removedIds) purgedItemIds.add(id)
        redactPurgedRecallsAcrossLiveSessions()
      }
      return mutation
    }
    const mutation = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:journal', label: action, scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high', visibility: 'internal', preemptible: false,
          async run(taskCtx) { return taskCtx.commit(runSync) },
        }).result
      : runSync()
    const result = mutation.entry
    if (mutation.baselineError !== undefined) {
      reportError('memory:journal-baseline', mutation.baselineError)
      scheduleIdempotentDerivedRepair(agentId, [], true)
    }
    // Preserve already committed opening bytes. A blank preview always reads fresh plaintext.
    traceLogger.record({
      kind: 'governance', agentId, action, outcome: result ? 'updated' : 'deleted',
      details: { itemId: opts.entryId },
    })
    try {
      await reconcileAgentIndex(agentId)
    } catch (err) {
      // The plaintext commit succeeded. Do not ask the user to replay a stale CAS mutation.
      reportError('memory:journal-reconcile', err)
      hydratedAgentIds.delete(agentId)
      scheduleIdempotentDerivedRepair(agentId, [], true)
      bumpAgentRevision(agentId)
      emitChange()
    }
    return result
  }

  const updateJournalEntry: ApsisMemoryService['updateJournalEntry'] = async opts => {
    if (typeof opts.text !== 'string') throw badRequestError('Journal text is required.')
    const entry = await commitJournalChange(opts)
    if (!entry) throw conflictError('Journal update did not produce an entry.')
    return entry
  }

  const deleteJournalEntry: ApsisMemoryService['deleteJournalEntry'] = async opts => {
    const { agentId, entryId, expectedFileSha256, expectedText } = opts
    await commitJournalChange({ agentId, entryId, expectedFileSha256, expectedText })
    return { deleted: true }
  }

  const listMemoryItems: ApsisMemoryService['listMemoryItems'] = opts => {
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const scope: 'agent' | 'shared' =
      opts?.scope ?? (opts?.category === 'shared_facts' ? 'shared' : 'agent')
    const includeInvalidated = Boolean(opts?.includeInvalidated)
    const includeArchived = Boolean(opts?.includeArchived)
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0))
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)))

    if (
      scope === 'agent' &&
      isMemoryEnabled() &&
      !hydratedAgentIds.has(agentId) &&
      isKnownExistingAgentForBackfill(agentId)
    ) {
      scheduleBackgroundIndexReconcile(agentId)
    }

    const scanned = scanDiskMemoryItems({
      agentId,
      includeAgent: scope === 'agent',
      includeShared: scope === 'shared',
      ...(opts?.category ? { category: opts.category } : {}),
      includeArchived: scope === 'agent' && includeArchived,
    })

    const filtered = scanned.filter(entry => {
      if (entry.item.archived) return includeArchived
      if (!includeInvalidated && entry.item.invalidAt) return false
      return true
    })

    filtered.sort(
      (a, b) =>
        Number(Boolean(a.item.invalidAt)) - Number(Boolean(b.item.invalidAt)) ||
        Number(a.item.archived) - Number(b.item.archived) ||
        Number(b.item.pinned) - Number(a.item.pinned) ||
        b.item.since.localeCompare(a.item.since) ||
        b.orderIdx - a.orderIdx,
    )

    const page = filtered.slice(offset, offset + limit).map(e => e.item)
    return {
      agentId,
      scope,
      items: page,
      total: filtered.length,
      hasMore: offset + page.length < filtered.length,
    }
  }

  type SearchableItem = Omit<MemorySearchHit, 'channel' | 'textPreview' | 'score'>
  const matchesInteractiveFallbackQuery = (
    item: SearchableItem,
    qLower: string,
    whitespaceTerms: readonly string[],
    conceptTokens: readonly string[],
  ): { readonly matched: boolean; readonly exactId: boolean; readonly directSubstring: boolean } => {
    const idLower = item.itemId.toLowerCase()
    if (idLower === qLower) {
      return { matched: true, exactId: true, directSubstring: true }
    }
    const textLower = item.text.toLowerCase()
    if (textLower.includes(qLower) || idLower.includes(qLower)) {
      return { matched: true, exactId: false, directSubstring: true }
    }
    if (whitespaceTerms.length > 1 && whitespaceTerms.every(t => textLower.includes(t))) {
      return { matched: true, exactId: false, directSubstring: true }
    }
    if (conceptTokens.length > 0) {
      const docTokens = new Set(tokenizeForFtsIndex(item.text).split(' ').filter(Boolean))
      const matchedCount = conceptTokens.filter(t => docTokens.has(t)).length
      if (matchedCount > 0 && matchedCount / conceptTokens.length >= 0.5) {
        return { matched: true, exactId: false, directSubstring: false }
      }
    }
    return { matched: false, exactId: false, directSubstring: false }
  }

  const searchMemoryItems: ApsisMemoryService['searchMemoryItems'] = async opts => {
    const start = performance.now()
    const agentId = assertSafeAgentSlug(opts.agentId ?? getDefaultAgentId())
    const query = opts.query.trim()
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 30)))
    const scopeFilter = opts.scope ?? 'all'
    const includeShared =
      scopeFilter === 'shared'
        ? true
        : scopeFilter === 'agent'
          ? false
          : (opts.includeShared ??
            readVolatile(liveCfg().sharePublicFacts ?? config.sharePublicFacts, true))
    const includeAgent = scopeFilter !== 'shared'
    const includeInvalidated = Boolean(opts.includeInvalidated)
    const bypassGreetingShortCircuit = Boolean(opts.bypassGreetingShortCircuit)

    if (!query) {
      return {
        agentId,
        query: '',
        hits: [],
        total: 0,
        timedOut: false,
        shortCircuitedGreeting: false,
        elapsedMs: 0,
      }
    }

    const diskScanned = scanDiskMemoryItems({
      agentId,
      includeAgent,
      includeShared,
      includeArchived: false,
    })
    const diskById = new Map<string, SearchableItem>()
    for (const entry of diskScanned) {
      diskById.set(entry.item.itemId, entry.item)
    }

    const paths = topology.forAgent(agentId)
    const memoryEnabled = isMemoryEnabled()
    const canUseWorker =
      workerClients.has(agentId) || existsSync(paths.sqliteIndexFile) || memoryEnabled

    let outcome: SearchFtsOutcome = {
      hits: [],
      timedOut: false,
      shortCircuitedGreeting: false,
      elapsedMs: 0,
    }
    if (canUseWorker) {
      if (
        memoryEnabled &&
        !workerClients.has(agentId) &&
        !existsSync(paths.sqliteIndexFile) &&
        diskScanned.length > 0
      ) {
        await reconcileAgentIndex(agentId, false, false, true)
      }
      outcome = await memoryService.searchMemory({
        query,
        agentId,
        includeShared,
        ...(scopeFilter !== 'all' ? { scope: scopeFilter } : {}),
        limit,
        maxTokens: Math.max(4000, limit * 120),
        disableVectorSearch: !memoryEnabled,
        timeoutMs: Math.max(
          1500,
          readVolatile(liveCfg().recallTimeoutMs ?? config.recallTimeoutMs, 800),
        ),
        ...(bypassGreetingShortCircuit
          ? {
              minCoverage: 0.15,
              minVectorSimilarity: 0.5,
              bypassGreetingShortCircuit: true,
            }
          : {}),
      })
    }

    // Re-read after the async worker query so neither previews nor fallback results revive a stale day.
    if (includeAgent) {
      for (const { entry, mtimeMs, path } of iterateJournal(topology.memoryRootDir, paths)) {
        const src = entry.src.split(',')
        diskById.set(entry.entryId, {
          itemId: entry.entryId, category: 'journal', journalEntry: entry, scope: 'agent', agentId,
          fileRelPath: toPosixRelPath(topology.memoryRootDir, path), fileMtimeMs: mtimeMs,
          fileSha256: entry.fileSha256, text: entry.text, src, since: entry.date,
          sourceKind: classifyMemorySourceKind(src), archived: false, pinned: false, proofCount: 1,
        })
      }
    }

    const qLower = query.toLowerCase()
    const whitespaceTerms = qLower.split(/\s+/u).filter(Boolean)
    const preparedFallback = prepareFtsSearchQuery(query, undefined, {
      bypassGreetingShortCircuit: true,
    })
    const conceptTokens = preparedFallback.informativeTerms

    const enrichedHits: MemorySearchHit[] = []
    const seenIds = new Set<string>()
    let detectedStaleIndex = false

    for (const hit of outcome.hits) {
      if (seenIds.has(hit.itemId)) continue
      const disk = diskById.get(hit.itemId)
      // NEVER let stale SQLite index hits survive when live plaintext lacks the item (even when plaintext has 0 items)!
      if (!disk) {
        detectedStaleIndex = true
        continue
      }
      if (!includeInvalidated && disk.invalidAt) {
        detectedStaleIndex = true
        continue
      }
      if (disk.text !== hit.textPreview) {
        detectedStaleIndex = true
        const liveMatch = matchesInteractiveFallbackQuery(
          disk,
          qLower,
          whitespaceTerms,
          conceptTokens,
        )
        const hasAnyConceptOverlap =
          !liveMatch.matched &&
          conceptTokens.length > 0 &&
          (() => {
            const docTokens = new Set(tokenizeForFtsIndex(disk.text).split(' ').filter(Boolean))
            return conceptTokens.some(t => docTokens.has(t))
          })()
        if (!liveMatch.matched && !hasAnyConceptOverlap) {
          continue
        }
      }
      seenIds.add(hit.itemId)
      enrichedHits.push({
        ...disk,
        textPreview: disk.text,
        score: hit.score,
        channel: hit.channel ?? 'fts',
      })
    }

    if (detectedStaleIndex) {
      scheduleBackgroundIndexReconcile(agentId)
    }

    // Interactive fallback (strictly outside normal chat recall path!):
    // - When `bypassGreetingShortCircuit: true`, ensures single terms, greetings, exact IDs, and unindexed edits match;
    // - When `includeInvalidated: true`, surfaces invalidated items cleanly without polluting SQLite active index!
    if (
      (!outcome.shortCircuitedGreeting || bypassGreetingShortCircuit) &&
      (bypassGreetingShortCircuit || includeInvalidated || !canUseWorker)
    ) {
      const fallbackHits: MemorySearchHit[] = []
      const exactIdHits: MemorySearchHit[] = []

      for (const item of diskById.values()) {
        if (seenIds.has(item.itemId)) continue
        const isInvalid = Boolean(item.invalidAt)
        if (isInvalid && !includeInvalidated) continue
        if (!isInvalid && !bypassGreetingShortCircuit && canUseWorker) continue

        const match = matchesInteractiveFallbackQuery(item, qLower, whitespaceTerms, conceptTokens)
        if (!match.matched) continue

        seenIds.add(item.itemId)
        const score = match.exactId
          ? 0.98
          : isInvalid
            ? match.directSubstring
              ? 0.28
              : 0.22
            : match.directSubstring
              ? 0.48
              : 0.42
        const searchHit: MemorySearchHit = {
          ...item,
          textPreview: item.text,
          score,
          channel: 'substring',
        }
        if (match.exactId) {
          exactIdHits.push(searchHit)
        } else {
          fallbackHits.push(searchHit)
        }
      }

      fallbackHits.sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.pinned) - Number(a.pinned) ||
          b.since.localeCompare(a.since),
      )

      const combined = [...exactIdHits, ...enrichedHits, ...fallbackHits]
      const finalHits = combined.slice(0, limit)
      return {
        agentId,
        query,
        hits: finalHits,
        total: combined.length,
        timedOut: outcome.timedOut,
        shortCircuitedGreeting: outcome.shortCircuitedGreeting,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }

    const finalHits = enrichedHits.slice(0, limit)
    return {
      agentId,
      query,
      hits: finalHits,
      total: enrichedHits.length,
      timedOut: outcome.timedOut,
      shortCircuitedGreeting: outcome.shortCircuitedGreeting,
      elapsedMs: Number((performance.now() - start).toFixed(2)),
    }
  }

  const rememberSharedFactItem = async (opts: RememberActionOptions): Promise<RememberItemResult> => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before remembering new items.')
    }

    const collapsed = opts.text.replace(/\s+/gu, ' ').trim().slice(0, 500)
    if (!collapsed) {
      return { saved: false, rejectedReason: 'empty' }
    }

    const { sanitizedText, redactionCount } = sanitizeSecrets(collapsed)
    const cleanText = sanitizedText.trim()
    const nonPlaceholderText = cleanText
      .replace(/\[REDACTED_[A-Z0-9_]+\]/gu, '')
      .replace(/[\s:='".,;!?()[\]{}<>/\\|-]+/gu, '')
      .trim()
    if (!cleanText || nonPlaceholderText.length === 0) {
      return {
        saved: false,
        rejectedReason: 'secret_only',
        ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
      }
    }

    const agentId = assertSafeAgentSlug(opts.agentId ?? getDefaultAgentId())
    const today = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    const coreInfra = getCoreInfra()
    if (coreInfra) {
      coreInfra.bumpGeneration(`agent:${agentId}`)
    }

    const runSync = (): RememberItemResult & { readonly didMutateDisk?: boolean } => {
      if (disposed || !isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; enable memory before remembering new items.')
      }
      const paths = topology.ensureAgentScaffold(agentId)
      const sharedTombstones = readAgentTombstones(cas, topology.sharedForgottenFile)
      if (isBlockedByTombstone(cleanText, ['manual'], sharedTombstones)) {
        return { saved: false, rejectedReason: 'blocked_by_tombstone', didMutateDisk: false }
      }

      const curRead = cas.read(topology.sharedFactsFile)
      let doc = parseAtomicDocument(curRead.content)
      const existingIds = new Set<string>()
      for (const f of [topology.sharedFactsFile, ...Object.values(paths.itemFiles)]) {
        if (!existsSync(f)) continue
        const parsed = parseAtomicDocument(cas.peek(f).content)
        for (const node of parsed.nodes) {
          if (node.kind === 'atomic') existingIds.add(node.item.id)
        }
      }

      const normNew = normalizeRememberDedupKey(cleanText)
      let supersededId: string | undefined
      let carriedExtraMeta: Readonly<Record<string, string>> | undefined
      let dirty = false

      const resolveActiveSharedSupersedeTarget = (rawId: string): AtomicMemoryItem | null => {
        let curId = rawId.trim()
        const seen = new Set<string>()
        for (let hop = 0; hop < 8 && curId && !seen.has(curId); hop += 1) {
          seen.add(curId)
          const node = doc.nodes.find(n => n.kind === 'atomic' && n.item.id === curId)
          if (!node || node.kind !== 'atomic') return null
          if (!node.item.invalidAt) return node.item
          const nextNode = doc.nodes.find(
            n => n.kind === 'atomic' && n.item.supersedes === curId && !n.item.invalidAt,
          )
          if (!nextNode || nextNode.kind !== 'atomic') return null
          curId = nextNode.item.id
        }
        return null
      }

      if (opts.supersedesItemId?.trim()) {
        const located = resolveActiveSharedSupersedeTarget(opts.supersedesItemId)
        if (!located) {
          return {
            saved: false,
            rejectedReason: 'supersede_target_not_found',
            hint: `Target shared memory item "${opts.supersedesItemId.trim()}" was not found in shared/facts.md.`,
            didMutateDisk: false,
          }
        }
        if (normalizeRememberDedupKey(located.text) === normNew) {
          return {
            saved: true,
            deduplicated: true,
            itemId: located.id,
            category: 'shared_facts',
            src: located.src[0] ?? 'manual',
            fileRelPath: toPosixRelPath(topology.memoryRootDir, topology.sharedFactsFile),
            ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
            didMutateDisk: false,
          }
        }
        doc = {
          ...doc,
          nodes: doc.nodes.map((node): AtomicDocNode => {
            if (node.kind === 'atomic' && node.item.id === located.id) {
              return {
                kind: 'atomic',
                item: {
                  ...node.item,
                  invalidAt: today,
                },
                explicitProof: node.explicitProof,
              }
            }
            return node
          }),
        }
        dirty = true
        supersededId = located.id
        carriedExtraMeta = located.extraMeta
      }

      // Idempotent exact-duplicate check across active shared facts
      for (const node of doc.nodes) {
        if (
          node.kind === 'atomic' &&
          !node.item.invalidAt &&
          normalizeRememberDedupKey(node.item.text) === normNew
        ) {
          if (dirty) {
            cas.write(
              topology.sharedFactsFile,
              serializeAtomicDocument(doc),
              curRead.exists ? curRead.sha256 : null,
            )
          }
          return {
            saved: true,
            deduplicated: true,
            itemId: node.item.id,
            category: 'shared_facts',
            src: node.item.src[0] ?? 'manual',
            fileRelPath: toPosixRelPath(topology.memoryRootDir, topology.sharedFactsFile),
            ...(supersededId ? { supersededItemId: supersededId } : {}),
            ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
            didMutateDisk: dirty,
          }
        }
      }

      let newId = generateDeterministicItemId(`manual:shared_facts:${cleanText}`)
      let salt = 1
      while (existingIds.has(newId)) {
        newId = generateDeterministicItemId(`manual:shared_facts:${cleanText}#${String(salt)}`)
        salt += 1
      }

      const nextExtraMeta: Record<string, string> = {
        ...(carriedExtraMeta ?? {}),
        origin: 'remember',
      }
      if (opts.pinned === true) {
        nextExtraMeta.pinned = 'true'
      } else if (opts.pinned === false) {
        delete nextExtraMeta.pinned
      }

      doc = appendAtomicItems(doc, [
        {
          id: newId,
          text: cleanText,
          src: ['manual'],
          proof: 1,
          since: today,
          ...(supersededId ? { supersedes: supersededId } : {}),
          extraMeta: nextExtraMeta,
        },
      ])

      cas.write(
        topology.sharedFactsFile,
        serializeAtomicDocument(doc),
        curRead.exists ? curRead.sha256 : null,
      )

      return {
        saved: true,
        itemId: newId,
        category: 'shared_facts',
        src: 'manual',
        fileRelPath: toPosixRelPath(topology.memoryRootDir, topology.sharedFactsFile),
        ...(supersededId ? { supersededItemId: supersededId } : {}),
        ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
        didMutateDisk: true,
      }
    }

    const rawRes = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:remember-shared',
          label: 'Persist shared memory fact',
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runSync)
          },
        }).result
      : runSync()

    const { didMutateDisk, ...publicRes } = rawRes
    if (didMutateDisk) {
      await broadcastSharedFactsMutation(undefined)
    }

    traceLogger.record({
      kind: 'governance',
      agentId,
      action: 'memory_remember',
      outcome: publicRes.saved
        ? publicRes.deduplicated
          ? 'deduplicated'
          : 'saved'
        : (publicRes.blockedByMode ?? publicRes.rejectedReason ?? 'rejected'),
      details: {
        category: 'shared_facts',
        source: 'manual',
        textLength: cleanText.length,
        ...(publicRes.itemId ? { itemId: publicRes.itemId } : {}),
        ...(publicRes.supersededItemId ? { supersededItemId: publicRes.supersededItemId } : {}),
        ...(publicRes.redactedSecrets ? { redactedSecrets: publicRes.redactedSecrets } : {}),
      },
    })

    return publicRes
  }

  const rememberActionItem: ApsisMemoryService['rememberActionItem'] = async opts => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before remembering new items.')
    }
    if (opts.supersedesItemId?.trim().startsWith('j_')) {
      return { saved: false, rejectedReason: 'supersede_target_not_found' }
    }
    if (opts.category === 'shared_facts') {
      return rememberSharedFactItem(opts)
    }
    return rememberItemInternal(
      {
        text: opts.text,
        ...(opts.category ? { category: opts.category } : {}),
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.supersedesItemId ? { supersedesItemId: opts.supersedesItemId } : {}),
        ...(opts.pinned === undefined ? {} : { pinned: opts.pinned }),
      },
      true,
    )
  }

  const updateMemoryItem: ApsisMemoryService['updateMemoryItem'] = async opts => {
    if (!isMemoryEnabled()) {
      throw conflictError('Memory system is currently disabled; enable memory before editing memory items.')
    }

    const targetItemId = opts.itemId.trim()
    if (!targetItemId) {
      throw badRequestError('itemId cannot be empty.')
    }

    const collapsed = opts.text
      .replace(/\s+/gu, ' ')
      .trim()
      .replace(/^\[已失效\]\s*/u, '')
      .trim()
    if (!collapsed) {
      throw badRequestError('Memory item text cannot be empty.')
    }
    if (collapsed.length > 500) {
      throw badRequestError('Memory item text exceeds maximum length of 500 characters.')
    }

    const { sanitizedText, redactionCount } = sanitizeSecrets(collapsed)
    const cleanText = sanitizedText.trim()
    const nonPlaceholderText = cleanText
      .replace(/\[REDACTED_[A-Z0-9_]+\]/gu, '')
      .replace(/[\s:='".,;!?()[\]{}<>/\\|-]+/gu, '')
      .trim()
    if (!cleanText || nonPlaceholderText.length === 0) {
      throw badRequestError('Memory item text contains only sensitive credentials/secrets and cannot be saved.')
    }

    const agentId = assertSafeAgentSlug(opts.agentId ?? getDefaultAgentId())
    const paths = topology.forAgent(agentId)
    const todayDate = computeJournalDate(
      Date.now(),
      readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
    )
    const sharePublicFacts = readVolatile(
      liveCfg().sharePublicFacts ?? config.sharePublicFacts,
      true,
    )

    const candidateFiles: {
      readonly absPath: string
      readonly scope: 'agent' | 'shared'
      readonly category: AtomicItemCategory
    }[] = []
    if (opts.scope !== 'shared') {
      candidateFiles.push(
        { absPath: paths.itemFiles.facts_and_prefs, scope: 'agent', category: 'facts_and_prefs' },
        { absPath: paths.itemFiles.experiences, scope: 'agent', category: 'experiences' },
        { absPath: paths.itemFiles.observations, scope: 'agent', category: 'observations' },
        { absPath: paths.itemFiles.passersby, scope: 'agent', category: 'passersby' },
      )
    }
    if (opts.scope !== 'agent') {
      candidateFiles.push({
        absPath: topology.sharedFactsFile,
        scope: 'shared',
        category: 'shared_facts',
      })
    }

    const locateTarget = (): (typeof candidateFiles)[number] | null => {
      for (const cand of candidateFiles) {
        const subrootDir = cand.scope === 'shared' ? topology.sharedDir : paths.agentDir
        const checked = resolveAllowedMemoryPath(topology.memoryRootDir, subrootDir, cand.absPath)
        if (!checked.exists) continue
        if (!checked.lstat?.isFile()) {
          throw forbiddenError(
            `Refusing non-regular memory file "${toPosixRelPath(topology.memoryRootDir, cand.absPath)}".`,
          )
        }
        const doc = parseAtomicDocument(readFileWithShaReadOnly(checked.realPath).content)
        if (doc.nodes.some(n => n.kind === 'atomic' && n.item.id === targetItemId)) {
          return cand
        }
      }
      return null
    }

    const initialTarget = locateTarget()
    if (!initialTarget) {
      if (opts.scope !== 'shared') {
        const checkedArchiveDir = resolveAllowedMemoryPath(
          topology.memoryRootDir,
          paths.agentDir,
          paths.archiveDir,
        )
        if (checkedArchiveDir.exists && checkedArchiveDir.lstat?.isDirectory()) {
          for (const entry of readdirSync(checkedArchiveDir.realPath, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.md')) continue
            const archiveAbs = join(paths.archiveDir, entry.name)
            const checkedArchFile = resolveAllowedMemoryPath(
              topology.memoryRootDir,
              paths.agentDir,
              archiveAbs,
            )
            if (!checkedArchFile.exists || !checkedArchFile.lstat?.isFile()) continue
            const doc = parseAtomicDocument(readFileWithShaReadOnly(checkedArchFile.realPath).content)
            if (doc.nodes.some(n => n.kind === 'atomic' && n.item.id === targetItemId)) {
              throw conflictError(`Memory item "${targetItemId}" is archived and cannot be edited in place.`)
            }
          }
        }
      }
      throw notFoundError(`Memory item "${targetItemId}" was not found.`)
    }

    const targetSubrootDir = initialTarget.scope === 'shared' ? topology.sharedDir : paths.agentDir

    const coreInfra = getCoreInfra()
    if (coreInfra) {
      coreInfra.bumpGeneration(`agent:${agentId}`)
    }

    interface CommittedUpdateState {
      readonly result: UpdateMemoryItemResult
      readonly affectedPages: readonly DerivedPageScope[]
      readonly derivedRefreshDegraded: boolean
      readonly degradedErrors: readonly { readonly where: string; readonly err: unknown }[]
    }

    const runSync = (): CommittedUpdateState => {
      if (!isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; enable memory before editing memory items.')
      }
      const checkedTarget = resolveAllowedMemoryPath(
        topology.memoryRootDir,
        targetSubrootDir,
        initialTarget.absPath,
      )
      if (!checkedTarget.exists) {
        throw notFoundError(`Memory file for item "${targetItemId}" no longer exists.`)
      }
      if (!checkedTarget.lstat?.isFile()) {
        throw forbiddenError(
          `Refusing non-regular memory file "${toPosixRelPath(topology.memoryRootDir, initialTarget.absPath)}".`,
        )
      }

      const curRead = readFileWithShaReadOnly(checkedTarget.realPath)
      if (!curRead.exists) {
        throw notFoundError(`Memory file for item "${targetItemId}" no longer exists.`)
      }

      const expectedShaTrimmed =
        opts.expectedFileSha256 !== undefined ? opts.expectedFileSha256.trim() : undefined
      if (expectedShaTrimmed !== undefined) {
        if (!expectedShaTrimmed || curRead.sha256 !== expectedShaTrimmed) {
          throw new CasConflictError(
            initialTarget.absPath,
            expectedShaTrimmed || '<empty>',
            curRead.sha256,
          )
        }
      }

      if (
        opts.expectedFileMtimeMs !== undefined &&
        Math.trunc(opts.expectedFileMtimeMs) !== curRead.mtimeMs
      ) {
        throw new CasConflictError(
          initialTarget.absPath,
          `mtime:${String(Math.trunc(opts.expectedFileMtimeMs))}`,
          `mtime:${String(curRead.mtimeMs)}`,
        )
      }

      const doc = parseAtomicDocument(curRead.content)
      const hitNode = doc.nodes.find(n => n.kind === 'atomic' && n.item.id === targetItemId)
      if (!hitNode || hitNode.kind !== 'atomic') {
        throw notFoundError(`Memory item "${targetItemId}" was not found.`)
      }

      const existingItem = hitNode.item

      // Always verify tombstones on BOTH text edits AND pin-only toggles against itemId, actual src anchors, and text fingerprint!
      const readTombstonesSafe = (subroot: string, filePath: string) => {
        const checkedTomb = resolveAllowedMemoryPath(topology.memoryRootDir, subroot, filePath)
        if (!checkedTomb.exists || !checkedTomb.lstat?.isFile()) return []
        return readAgentTombstonesReadOnly(checkedTomb.realPath)
      }
      const tombstones =
        initialTarget.scope === 'shared'
          ? readTombstonesSafe(topology.sharedDir, topology.sharedForgottenFile)
          : [
              ...readTombstonesSafe(paths.agentDir, paths.forgottenFile),
              ...(sharePublicFacts
                ? readTombstonesSafe(topology.sharedDir, topology.sharedForgottenFile)
                : []),
            ]
      if (
        isBlockedByTombstone(cleanText, existingItem.src, tombstones, existingItem.id) ||
        (cleanText !== existingItem.text &&
          isBlockedByTombstone(existingItem.text, existingItem.src, tombstones, existingItem.id))
      ) {
        throw conflictError(
          'Memory item or edited text matches a previously forgotten tombstone and cannot be saved.',
        )
      }

      const nextExtraMeta: Record<string, string> = { ...(existingItem.extraMeta ?? {}) }
      if (opts.pinned === true) {
        nextExtraMeta.pinned = 'true'
      } else if (opts.pinned === false) {
        delete nextExtraMeta.pinned
      }
      const { extraMeta: _prevExtra, ...baseItem } = existingItem
      const hasExtra = Object.keys(nextExtraMeta).length > 0
      const updatedAtomic: AtomicMemoryItem = {
        ...baseItem,
        text: cleanText,
        ...(hasExtra ? { extraMeta: nextExtraMeta } : {}),
      }

      const nextNodes: AtomicDocNode[] = doc.nodes.map(node => {
        if (node.kind === 'atomic' && node.item.id === targetItemId) {
          return {
            kind: 'atomic',
            item: updatedAtomic,
            explicitProof: node.explicitProof,
          }
        }
        return node
      })

      const casExpectedSha = expectedShaTrimmed ?? curRead.sha256
      const committedSha256 = cas.write(
        initialTarget.absPath,
        serializeAtomicDocument({ nodes: nextNodes, trailingNewline: true }),
        casExpectedSha,
      )

      // Immediately clear stale prompt cache right after the primary ledger commits!
      frozenPromptCache.clear()

      // Rebuild ONLY the affected derived pages (`CORE.md` + baseline; plus `worldview`/`relations` if tagged) — NEVER clobber `cognition/self.md`!
      const affectedPages: DerivedPageScope[] = []
      if (
        initialTarget.scope === 'agent' &&
        (initialTarget.category === 'facts_and_prefs' || initialTarget.category === 'experiences')
      ) {
        affectedPages.push('core')
        if (
          existingItem.extraMeta?.topic === 'worldview' ||
          updatedAtomic.extraMeta?.topic === 'worldview'
        ) {
          affectedPages.push('worldview')
        }
        if (existingItem.extraMeta?.person || updatedAtomic.extraMeta?.person) {
          affectedPages.push('relations')
        }
      }

      let derivedRefreshDegraded = false
      const degradedErrors: { readonly where: string; readonly err: unknown }[] = []
      if (affectedPages.length > 0) {
        try {
          const scaffolded = topology.ensureAgentScaffold(agentId)
          regenerateAgentDerivedPagesSync({
            paths: scaffolded,
            cas,
            todayDate,
            pages: affectedPages,
          })
        } catch (err) {
          derivedRefreshDegraded = true
          degradedErrors.push({ where: `memory:update-derived-refresh:${agentId}`, err })
        }
      }

      const nextMtimeMs = readFileMtimeMs(initialTarget.absPath)
      const fileRelPath = toPosixRelPath(topology.memoryRootDir, initialTarget.absPath)
      return {
        result: {
          item: {
            itemId: updatedAtomic.id,
            text: updatedAtomic.text,
            category: initialTarget.category,
            scope: initialTarget.scope,
            agentId,
            fileRelPath,
            since: updatedAtomic.since,
            ...(nextMtimeMs > 0 ? { updatedAt: nextMtimeMs } : {}),
            ...(updatedAtomic.invalidAt ? { invalidAt: updatedAtomic.invalidAt } : {}),
            ...(updatedAtomic.supersedes ? { supersedes: updatedAtomic.supersedes } : {}),
            archived: false,
            pinned: isAtomicItemPinned(updatedAtomic),
            src: updatedAtomic.src,
            proofCount: updatedAtomic.proof ?? 1,
            sourceKind: classifyMemorySourceKind(updatedAtomic.src),
            fileMtimeMs: nextMtimeMs,
            fileSha256: committedSha256,
          },
          ...(redactionCount > 0 ? { redactedSecrets: redactionCount } : {}),
          ...(derivedRefreshDegraded ? { derivedRefreshDegraded: true } : {}),
        },
        affectedPages,
        derivedRefreshDegraded,
        degradedErrors,
      }
    }

    const committed = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:update-item',
          label: `Update memory item ${targetItemId}`,
          scopeKey: governanceWriteScopeKey(agentId),
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runSync)
          },
        }).result
      : runSync()

    frozenPromptCache.clear()
    let derivedRefreshDegraded = committed.derivedRefreshDegraded
    const degradedErrors: { readonly where: string; readonly err: unknown }[] = [
      ...committed.degradedErrors,
    ]
    const failedIndexAgents = new Set<string>()
    const reconcileTargets =
      initialTarget.scope === 'shared' ? getAllKnownAgentIds() : [agentId]

    for (const id of reconcileTargets) {
      try {
        await reconcileAgentIndex(id, false, false)
      } catch (err) {
        derivedRefreshDegraded = true
        failedIndexAgents.add(id)
        degradedErrors.push({ where: `memory:update-index-reconcile:${id}`, err })
      }
    }

    if (derivedRefreshDegraded) {
      for (const deg of degradedErrors) {
        reportError(deg.where, deg.err)
      }
      if (committed.derivedRefreshDegraded && committed.affectedPages.length > 0) {
        scheduleIdempotentDerivedRepair(
          agentId,
          committed.affectedPages,
          failedIndexAgents.has(agentId),
        )
      }
      for (const failedId of failedIndexAgents) {
        if (failedId === agentId && committed.derivedRefreshDegraded && committed.affectedPages.length > 0) {
          continue
        }
        scheduleIdempotentDerivedRepair(failedId, [], true)
      }
      bumpAgentRevision(agentId)
      emitChange()
    }

    const finalResult: UpdateMemoryItemResult = {
      ...committed.result,
      ...(derivedRefreshDegraded ? { derivedRefreshDegraded: true } : {}),
    }

    traceLogger.record({
      kind: 'governance',
      agentId,
      action: 'update_memory_item',
      outcome: derivedRefreshDegraded ? 'updated_degraded' : 'updated',
      details: {
        itemId: finalResult.item.itemId,
        scope: finalResult.item.scope,
        fileRelPath: finalResult.item.fileRelPath,
        pinned: finalResult.item.pinned,
        ...(derivedRefreshDegraded ? { derivedRefreshDegraded: true } : {}),
        ...(finalResult.redactedSecrets ? { redactedSecrets: finalResult.redactedSecrets } : {}),
      },
    })

    return finalResult
  }

  const statMemoryFileEntry = (
    absPath: string,
    allowedSubrootDir: string,
    kind: MemoryFileKind,
  ): MemoryFileEntry => {
    const relPath = toPosixRelPath(topology.memoryRootDir, absPath)
    const checked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedSubrootDir, absPath)
    if (!checked.exists || !checked.lstat || !checked.lstat.isFile()) {
      return { relPath, kind, exists: false, sizeBytes: 0, mtimeMs: 0 }
    }
    return {
      relPath,
      kind,
      exists: true,
      sizeBytes: checked.lstat.size,
      mtimeMs: Math.trunc(checked.lstat.mtimeMs),
    }
  }

  const listMemoryFiles: ApsisMemoryService['listMemoryFiles'] = rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.forAgent(agentId)
    // Verify allowed subroots before enumerating any files or directories
    resolveAllowedMemoryPath(topology.memoryRootDir, paths.agentDir, paths.agentDir)
    resolveAllowedMemoryPath(topology.memoryRootDir, topology.sharedDir, topology.sharedDir)

    const files: MemoryFileEntry[] = []
    const seen = new Set<string>()

    const pushEntry = (
      absPath: string,
      allowedSubrootDir: string,
      kind: MemoryFileKind,
      includeIfMissing = false,
    ): void => {
      const entry = statMemoryFileEntry(absPath, allowedSubrootDir, kind)
      if (!entry.exists && !includeIfMissing) return
      if (seen.has(entry.relPath)) return
      seen.add(entry.relPath)
      files.push(entry)
    }

    const scanMdDir = (
      dirPath: string,
      allowedSubrootDir: string,
      kind: MemoryFileKind,
      reverseSort = false,
    ): void => {
      const checkedDir = resolveAllowedMemoryPath(topology.memoryRootDir, allowedSubrootDir, dirPath)
      if (!checkedDir.exists || !checkedDir.lstat?.isDirectory()) return
      let names: string[] = []
      try {
        for (const dirent of readdirSync(checkedDir.realPath, { withFileTypes: true })) {
          if (dirent.isSymbolicLink() || !dirent.isFile()) continue
          if (!SAFE_MD_BASENAME_RE.test(dirent.name)) continue
          if (isSyncConflictFilename(dirent.name)) continue
          names.push(dirent.name)
        }
      } catch {
        return
      }
      names = names.sort((a, b) => (reverseSort ? b.localeCompare(a) : a.localeCompare(b)))
      for (const name of names) {
        pushEntry(join(dirPath, name), allowedSubrootDir, kind, false)
      }
    }

    pushEntry(paths.coreFile, paths.agentDir, 'core', true)
    pushEntry(paths.handoffFile, paths.agentDir, 'handoff', true)

    // Cognition pages (canonical + dynamic + relations)
    pushEntry(paths.selfCognitionFile, paths.agentDir, 'cognition', false)
    pushEntry(paths.worldviewFile, paths.agentDir, 'cognition', false)
    scanMdDir(paths.cognitionDir, paths.agentDir, 'cognition', false)
    scanMdDir(paths.relationsDir, paths.agentDir, 'cognition', false)

    // Journal (newest-first)
    scanMdDir(paths.journalDir, paths.agentDir, 'journal', true)

    // Atomic item ledgers & archives
    scanMdDir(paths.itemsDir, paths.agentDir, 'items', false)
    scanMdDir(paths.archiveDir, paths.agentDir, 'archive', false)

    // Inbox files
    pushEntry(paths.growthProposalsFile, paths.agentDir, 'inbox', false)
    pushEntry(paths.quickNotesFile, paths.agentDir, 'inbox', false)

    // Agent tombstone ledger
    pushEntry(paths.forgottenFile, paths.agentDir, 'tombstone', true)

    // Shared files
    pushEntry(topology.sharedFactsFile, topology.sharedDir, 'shared', true)
    pushEntry(topology.sharedForgottenFile, topology.sharedDir, 'tombstone', true)

    // Isolated cloud-drive conflict files scoped to shared + this agent
    for (const conflictRel of topology.scanConflictFiles(agentId)) {
      const subrootDir = conflictRel.startsWith('shared/') ? topology.sharedDir : paths.agentDir
      pushEntry(resolve(topology.memoryRootDir, conflictRel), subrootDir, 'conflict', false)
    }

    return {
      agentId,
      files,
    }
  }

  const isAllowlistedMemoryFileRelPath = (
    relFromRoot: string,
    target: ReturnType<MemoryStorageTopology['resolveFileTarget']>,
    conflictSet: ReadonlySet<string>,
  ): boolean => {
    if (!relFromRoot || relFromRoot.startsWith('..') || relFromRoot.includes('/.snapshots/') || relFromRoot.startsWith('.snapshots/')) {
      return false
    }
    if (conflictSet.has(relFromRoot)) {
      return true
    }
    if (target.kind === 'shared') {
      return relFromRoot === 'shared/facts.md' || relFromRoot === 'shared/.forgotten.jsonl'
    }
    if (target.kind === 'agent') {
      const rel = target.agentRelPath
      if (
        rel === 'CORE.md' ||
        rel === 'HANDOFF.md' ||
        rel === '.forgotten.jsonl' ||
        rel === 'inbox/growth_proposals.md' ||
        rel === 'inbox/quick_notes.md'
      ) {
        return true
      }
      const parts = rel.split('/')
      if (parts.length === 2) {
        const [dir, file] = parts
        if (
          (dir === 'cognition' || dir === 'journal' || dir === 'items') &&
          file &&
          SAFE_MD_BASENAME_RE.test(file)
        ) {
          return true
        }
      } else if (parts.length === 3) {
        const [dir1, dir2, file] = parts
        if (
          ((dir1 === 'cognition' && dir2 === 'relations') ||
            (dir1 === 'items' && dir2 === 'archive')) &&
          file &&
          SAFE_MD_BASENAME_RE.test(file)
        ) {
          return true
        }
      }
    }
    return false
  }

  const readMemoryFile: ApsisMemoryService['readMemoryFile'] = (rawRelPath, rawAgentId) => {
    const trimmed = rawRelPath.trim()
    if (!trimmed) {
      throw badRequestError('relPath cannot be empty.')
    }
    if (
      trimmed.includes('\0') ||
      trimmed.includes('\\') ||
      trimmed.startsWith('/') ||
      WINDOWS_DRIVE_PREFIX_RE.test(trimmed) ||
      trimmed.includes(':') ||
      isAbsolute(trimmed)
    ) {
      throw forbiddenError(`Refusing unsafe memory file path "${rawRelPath}".`)
    }
    const rawSegments = trimmed.split('/')
    if (rawSegments.some(seg => seg === '' || seg === '.' || seg === '..')) {
      throw forbiddenError(`Refusing non-normalized or traversal memory file path "${rawRelPath}".`)
    }

    const explicitAgentId = rawAgentId !== undefined ? assertSafeAgentSlug(rawAgentId) : undefined
    let normalizedRelPath: string
    if (trimmed.startsWith('shared/') || trimmed.startsWith('agents/')) {
      normalizedRelPath = trimmed
    } else {
      const targetAgentId = explicitAgentId ?? getDefaultAgentId()
      normalizedRelPath = `agents/${targetAgentId}/${trimmed}`
    }

    const absPath = resolve(topology.memoryRootDir, normalizedRelPath)
    const target = topology.resolveFileTarget(absPath)
    const relFromRoot = toPosixRelPath(topology.memoryRootDir, absPath)

    if (target.kind === 'other' || relFromRoot.startsWith('..')) {
      throw forbiddenError(`Path "${rawRelPath}" resolves outside memoryRootDir.`)
    }
    if (target.kind === 'agent' && explicitAgentId && target.agentId !== explicitAgentId) {
      throw forbiddenError(
        `Path "${rawRelPath}" belongs to agent "${target.agentId}", not "${explicitAgentId}".`,
      )
    }

    const conflictSet = new Set(
      topology.scanConflictFiles(target.kind === 'agent' ? target.agentId : undefined),
    )
    if (!isAllowlistedMemoryFileRelPath(relFromRoot, target, conflictSet)) {
      throw forbiddenError(`Path "${rawRelPath}" is not in the readable memory file allowlist.`)
    }

    const allowedSubrootDir =
      target.kind === 'shared' ? topology.sharedDir : topology.forAgent(target.agentId).agentDir
    const checked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedSubrootDir, absPath)
    if (!checked.exists || !checked.lstat) {
      throw notFoundError(`Memory file "${relFromRoot}" does not exist.`)
    }
    if (!checked.lstat.isFile()) {
      throw forbiddenError(`Refusing non-regular memory file "${relFromRoot}".`)
    }

    const { content, truncated } = readFileBoundedUtf8(
      checked.realPath,
      checked.lstat.size,
      MAX_READ_MEMORY_FILE_BYTES,
    )
    return {
      relPath: relFromRoot,
      content,
      sizeBytes: checked.lstat.size,
      mtimeMs: Math.trunc(checked.lstat.mtimeMs),
      truncated,
    }
  }

  const listTombstones: ApsisMemoryService['listTombstones'] = opts => {
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const scope: 'agent' | 'shared' = opts?.scope ?? 'agent'
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 100)))
    const subrootDir = scope === 'shared' ? topology.sharedDir : topology.forAgent(agentId).agentDir
    const filePath =
      scope === 'shared' ? topology.sharedForgottenFile : topology.forAgent(agentId).forgottenFile
    const checked = resolveAllowedMemoryPath(topology.memoryRootDir, subrootDir, filePath)
    if (checked.exists && !checked.lstat?.isFile()) {
      throw forbiddenError(
        `Refusing non-regular tombstone file "${toPosixRelPath(topology.memoryRootDir, filePath)}".`,
      )
    }
    const raw = checked.exists ? readAgentTombstonesReadOnly(checked.realPath) : []

    const ranked = raw.map((entry, idx) => ({
      entry: { ...entry, scope } satisfies MemoryTombstoneEntry,
      ts: Number.isFinite(Date.parse(entry.createdAt)) ? Date.parse(entry.createdAt) : 0,
      idx,
    }))
    ranked.sort((a, b) => b.ts - a.ts || b.idx - a.idx)

    return {
      agentId,
      scope,
      entries: ranked.slice(0, limit).map(r => r.entry),
      total: ranked.length,
    }
  }

  const exportBundle = (
    destDir: string,
    rawAgentId?: string,
    options?: ExportMemoryBundleOptions,
  ): ExportMemoryBundleResult => {
    const targetId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const res = exportMemoryBundle(topology, targetId, destDir, options)
    traceLogger.record({
      kind: 'governance',
      agentId: targetId,
      action: 'memory_export_bundle',
      outcome: 'exported',
      details: {
        exportedFileCount: res.exportedFiles.length,
        overwrite: Boolean(options?.overwrite),
      },
    })
    return res
  }

  const importBundle = async (
    srcDir: string,
    rawAgentId?: string,
    options?: ImportIsomorphicOptions,
  ): Promise<ImportIsomorphicResult> => {
    const assertActiveForImport = (): void => {
      if (disposed) {
        throw conflictError('Memory service has been disposed; refusing to import memory bundle.')
      }
      if (!isMemoryEnabled()) {
        throw conflictError('Memory system is currently disabled; enable memory before importing a memory bundle.')
      }
    }

    assertActiveForImport()
    const targetId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const coreInfra = getCoreInfra()

    const runSync = (): ImportIsomorphicResult => {
      assertActiveForImport()
      return importIsomorphicBundle(topology, cas, srcDir, targetId, options)
    }

    let res: ImportIsomorphicResult
    if (coreInfra) {
      const handle = coreInfra.enqueueTask({
        kind: 'memory:import-bundle',
        label: `Import memory bundle for ${targetId}`,
        scopeKey: 'apsis-memory:import',
        priority: 'high',
        visibility: 'internal',
        preemptible: false,
        async run(taskCtx) {
          assertActiveForImport()
          return taskCtx.commit(runSync)
        },
      })
      pendingImportTasks.add(handle)
      try {
        res = await handle.result
      } finally {
        pendingImportTasks.delete(handle)
      }
    } else {
      res = runSync()
    }

    const affectedAgentIds = options?.includeShared
      ? [...new Set([...getAllKnownAgentIds(), targetId])].sort()
      : [targetId]

    if (coreInfra && !disposed) {
      for (const id of affectedAgentIds) {
        coreInfra.bumpGeneration(`agent:${id}`)
      }
    }

    // Clear per-agent parse caches and frozen prompt cache so snapshot & prompts reflect newly imported data immediately
    for (const id of affectedAgentIds) {
      const st = agentStates.get(id)
      if (st) {
        st.handoffCache = undefined
        st.proposalsCache = undefined
        st.soloCache = undefined
      }
    }
    frozenPromptCache.clear()

    // Refresh in-memory `purgedItemIds` from imported `.forgotten.jsonl` files and immediately strip
    // newly tombstoned recall entries across live sessions (`P1-05`, matching `forgetItem`).
    const newlyPurgedItemIds: string[] = []
    const absorbTombstoneFile = (allowedSubroot: string, filePath: string): void => {
      try {
        const checked = resolveAllowedMemoryPath(topology.memoryRootDir, allowedSubroot, filePath)
        if (!checked.exists || !checked.lstat?.isFile()) return
        for (const tomb of readAgentTombstones(cas, checked.realPath)) {
          if (tomb.itemId) {
            if (!purgedItemIds.has(tomb.itemId)) {
              newlyPurgedItemIds.push(tomb.itemId)
            }
            purgedItemIds.add(tomb.itemId)
          }
        }
      } catch {
        // Never mask committed import on defensive tombstone refresh errors
      }
    }
    absorbTombstoneFile(topology.forAgent(targetId).agentDir, topology.forAgent(targetId).forgottenFile)
    if (options?.includeShared) {
      absorbTombstoneFile(topology.sharedDir, topology.sharedForgottenFile)
    }
    if (!disposed) {
      if (purgedItemIds.size > 0) {
        redactPurgedRecallsAcrossLiveSessions()
      }
      if (newlyPurgedItemIds.length > 0) {
        traceLogger.scrubItems(newlyPurgedItemIds)
      }
    }

    // Reconcile each affected agent independently so one agent's SQLite failure neither skips remaining
    // agents nor masks the committed import result & snapshotDir (`P2-01`), while strictly refusing to
    // spawn new SQLite/embedding workers if the plugin was disposed or disabled (`P1-09`).
    const reconcileErrors: { readonly agentId: string; readonly message: string }[] = []
    for (const id of affectedAgentIds) {
      if (disposed || !isMemoryEnabled()) {
        reconcileErrors.push({
          agentId: id,
          message: disposed
            ? 'Memory service was disposed before index reconciliation.'
            : 'Memory system was disabled before index reconciliation.',
        })
        continue
      }
      try {
        await reconcileAgentIndex(id, true, false)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        reconcileErrors.push({ agentId: id, message })
        if (!disposed) {
          reportError(`memory:import-reconcile:${id}`, err)
        }
      }
    }

    if (!disposed) {
      traceLogger.record({
        kind: 'governance',
        agentId: targetId,
        action: 'memory_import_bundle',
        outcome: reconcileErrors.length > 0 ? 'imported_with_reconcile_errors' : 'imported',
        details: {
          modeUsed: res.modeUsed,
          includeShared: Boolean(options?.includeShared),
          importedFileCount: res.importedFiles.length,
          hasSnapshot: res.snapshotDir !== null,
          ...(reconcileErrors.length > 0 ? { reconcileErrorCount: reconcileErrors.length } : {}),
        },
      })
      if (reconcileErrors.length > 0) {
        emitChange()
      }
    }

    return reconcileErrors.length > 0 ? { ...res, reconcileErrors } : res
  }

  const dispatchMemoryClientAction = async (req: MemoryClientActionRequest): Promise<unknown> => {
    switch (req.action) {
      case 'set_session_mode': {
        if (req.mode !== 'write' && req.mode !== 'readonly' && req.mode !== 'incognito') {
          throw badRequestError(`Invalid session memory mode "${String(req.mode)}".`)
        }
        const liveNow = lookupLiveSession(req.sessionId)
        if (!liveNow) {
          const coldCtx = await resolveSessionContextAsync(req.sessionId)
          if (coldCtx.governanceCorrupt) {
            throw conflictError(
              'Memory governance metadata is malformed; refusing cold session mode change.',
            )
          }
          if (coldCtx.hasColdStore && !coldCtx.queryAvailable) {
            throw conflictError(
              'Session query service is unavailable; refusing unverified cold session mode change.',
            )
          }
          if (coldCtx.isGroup && req.mode === 'write') {
            throw new SessionMemoryPermissionError(req.sessionId, 'readonly', 'write')
          }
          if (
            coldCtx.hasStarted ||
            coldCtx.isSeededFork ||
            coldCtx.isBtwSession ||
            coldCtx.modeReason === 'fork_readonly'
          ) {
            throw new SessionModeLockedError(coldCtx.cleanSid)
          }
          applySessionModeInternal(req.sessionId, req.mode, true)
        } else {
          applySessionModeInternal(liveNow, req.mode, false)
        }
        return { sessionId: req.sessionId, mode: req.mode }
      }
      case 'bind_session_agent': {
        const liveNow = lookupLiveSession(req.sessionId)
        if (!liveNow) {
          const coldCtx = await resolveSessionContextAsync(req.sessionId)
          if (coldCtx.governanceCorrupt) {
            throw conflictError(
              'Memory governance metadata is malformed; refusing cold session agent rebinding.',
            )
          }
          if (coldCtx.hasColdStore && !coldCtx.queryAvailable) {
            throw conflictError(
              'Session query service is unavailable; refusing unverified cold session agent rebinding.',
            )
          }
          if (coldCtx.isGroup) {
            throw badRequestError('Group chat sessions cannot be bound to a single agent.')
          }
          if (coldCtx.hasStarted) {
            throw new SessionModeLockedError(coldCtx.cleanSid)
          }
          applyBindSessionToAgentInternal(req.sessionId, req.agentId, true)
        } else {
          applyBindSessionToAgentInternal(liveNow, req.agentId, false)
        }
        return { sessionId: req.sessionId, agentId: req.agentId }
      }
      case 'forget_item': {
        return forgetItem(req.itemId, {
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          ...(req.reason ? { reason: req.reason } : {}),
          ...(req.expectedText ? { expectedText: req.expectedText } : {}),
        })
      }
      case 'list_session_items': {
        return listSessionItems(req.sessionId, {
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.includeInvalidated === undefined
            ? {}
            : { includeInvalidated: req.includeInvalidated }),
        })
      }
      case 'get_session_opening_memory': {
        return getSessionOpeningMemory(req.sessionId, {
          ...(req.agentId ? { agentId: req.agentId } : {}),
        })
      }
      case 'preview_delete_session': {
        return previewDeleteSessionCascade(
          req.sessionId,
          req.agentId ? { agentId: req.agentId } : undefined,
        )
      }
      case 'delete_session': {
        return deleteSessionCascade(req.sessionId, {
          ...(req.agentId ? { agentId: req.agentId } : {}),
          // H1: Public `delete_session` entry unconditionally enforces server-side live/active session protection;
          // callers cannot omit `forbidLive` or pass `forbidLive: false` to bypass live/running session guards.
          forbidLive: true,
          ...(req.activeSessionId ? { activeSessionId: req.activeSessionId } : {}),
          ...(req.preserveMemory === true ? { preserveMemory: true } : {}),
          ...(req.expectedOwnerAgentId ? { expectedOwnerAgentId: req.expectedOwnerAgentId } : {}),
          ...(req.disallowGroup === true ? { disallowGroup: true } : {}),
        })
      }
      case 'inspect_agent_memory': {
        return inspectAgentMemorySummary(req.agentId)
      }
      case 'purge_agent_memory': {
        return purgeAgentMemory(req.agentId, { requireAgentProfileService: true })
      }
      case 'review_growth_proposal': {
        return reviewGrowthProposal(req.proposalId, {
          actor: 'user',
          decision: req.decision,
          ...(req.feedback ? { feedback: req.feedback } : {}),
          ...(req.targetRelPath ? { targetRelPath: req.targetRelPath } : {}),
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        })
      }
      case 'rollback_persona_version': {
        return rollbackPersonaVersion(req.versionId, req.agentId)
      }
      case 'add_quick_note': {
        return addQuickNote(req.text, req.agentId, req.sessionId)
      }
      case 'run_dreaming': {
        return runDreaming(req.agentId ? { agentId: req.agentId } : undefined)
      }
      case 'preview_historical_sessions': {
        return previewHistoricalSessions({
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.cursor !== undefined ? { cursor: req.cursor } : {}),
          ...(req.limit !== undefined ? { limit: req.limit } : {}),
        })
      }
      case 'consolidate_historical_sessions': {
        return consolidateHistoricalSessions({
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.sessionIds ? { sessionIds: req.sessionIds } : {}),
          ...(req.maxSessions === undefined ? {} : { maxSessions: req.maxSessions }),
        })
      }
      case 'list_journal_entries':
        return listJournalEntries(req)
      case 'update_journal_entry':
        return updateJournalEntry(req)
      case 'delete_journal_entry':
        return deleteJournalEntry(req)
      case 'list_memory_items': {
        return listMemoryItems({
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.category ? { category: req.category } : {}),
          ...(req.includeInvalidated === undefined
            ? {}
            : { includeInvalidated: req.includeInvalidated }),
          ...(req.includeArchived === undefined ? {} : { includeArchived: req.includeArchived }),
          ...(req.offset === undefined ? {} : { offset: req.offset }),
          ...(req.limit === undefined ? {} : { limit: req.limit }),
        })
      }
      case 'search_memory': {
        return searchMemoryItems({
          query: req.query,
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.limit === undefined ? {} : { limit: req.limit }),
          ...(req.includeShared === undefined ? {} : { includeShared: req.includeShared }),
          ...(req.includeInvalidated === undefined
            ? {}
            : { includeInvalidated: req.includeInvalidated }),
          ...(req.bypassGreetingShortCircuit === undefined
            ? {}
            : { bypassGreetingShortCircuit: req.bypassGreetingShortCircuit }),
        })
      }
      case 'remember_item': {
        return rememberActionItem({
          text: req.text,
          ...(req.category ? { category: req.category } : {}),
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.supersedesItemId ? { supersedesItemId: req.supersedesItemId } : {}),
          ...(req.pinned === undefined ? {} : { pinned: req.pinned }),
        })
      }
      case 'update_memory_item': {
        return updateMemoryItem({
          itemId: req.itemId,
          text: req.text,
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.expectedFileMtimeMs === undefined
            ? {}
            : { expectedFileMtimeMs: req.expectedFileMtimeMs }),
          ...(req.expectedFileSha256 === undefined
            ? {}
            : { expectedFileSha256: req.expectedFileSha256 }),
          ...(req.pinned === undefined ? {} : { pinned: req.pinned }),
        })
      }
      case 'list_memory_files': {
        return listMemoryFiles(req.agentId)
      }
      case 'read_memory_file': {
        return readMemoryFile(req.relPath, req.agentId)
      }
      case 'list_tombstones': {
        return listTombstones({
          ...(req.agentId ? { agentId: req.agentId } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.limit === undefined ? {} : { limit: req.limit }),
        })
      }
      case 'list_growth_proposals': {
        const all = filterVisibleGrowthProposals(listGrowthProposals(req.agentId))
        if (!req.status || req.status === 'all') return all
        return all.filter(p => p.status === req.status)
      }
      case 'list_persona_versions': {
        return listPersonaVersions(req.agentId)
      }
      case 'read_diagnostic_traces': {
        const clampedLimit = Math.max(1, Math.min(200, Math.floor(req.limit ?? 60)))
        const safeAgent = req.agentId ? assertSafeAgentSlug(req.agentId) : undefined
        return traceLogger.readRecent({
          limit: clampedLimit,
          ...(safeAgent ? { agentId: safeAgent } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          ...(req.kind ? { kind: req.kind } : {}),
        })
      }
      case 'export_bundle': {
        return exportBundle(
          req.destinationDir,
          req.agentId,
          req.overwrite === undefined ? undefined : { overwrite: req.overwrite },
        )
      }
      case 'import_bundle': {
        return importBundle(req.sourceBundleDir, req.agentId, {
          ...(req.sourceAgentId !== undefined ? { sourceAgentId: req.sourceAgentId } : {}),
          ...(req.mode !== undefined ? { mode: req.mode } : {}),
          ...(req.includeShared !== undefined ? { includeShared: req.includeShared } : {}),
        })
      }
      case 'clear_last_error': {
        clearLastError()
        return { cleared: true }
      }
      default: {
        throw badRequestError(`Unsupported memory action "${String((req as { action?: unknown }).action)}".`)
      }
    }
  }

  // 8. Mount Authenticated Standalone Snapshot + Write/Governance Action Routes on Host `webServer` (`CR-P1-7`)
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (ctx as unknown as { get(k: 'connection'): HostConnectionAuthLike | undefined }).get('connection')
        return resolveConnectionRequestRejection(conn, req, 503)
      }
      webBridge = mountMemoryWebRoutes(
        child.webServer,
        buildSnapshot,
        rejectUnauthorized,
        dispatchMemoryClientAction,
      )
      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })

  const buildAgentView = (agentId: string): AgentMemoryView => {
    const st = ensureAgentState(agentId)
    const paths = topology.forAgent(agentId)

    // Hash-keyed parse caches prevent repeated disk reads/parses on `buildSnapshot()` (`P2`)
    // Read via `cas.peek()` so read-only snapshot rendering never clobbers pending external watcher diffs (`P2-06`).
    const readCachedHandoff = (): HandoffDocument => {
      const known = cas.getKnownHash(paths.handoffFile)
      if (known !== undefined && st.handoffCache?.sha256 === known) {
        return st.handoffCache.doc
      }
      const res = cas.peek(paths.handoffFile)
      const doc = parseHandoffDocument(res.content)
      st.handoffCache = { sha256: res.sha256, doc }
      return doc
    }

    const readCachedProposals = (): readonly GrowthProposalSummary[] => {
      const known = cas.getKnownHash(paths.growthProposalsFile)
      if (known !== undefined && st.proposalsCache?.sha256 === known) {
        return st.proposalsCache.pending
      }
      const res = cas.peek(paths.growthProposalsFile)
      const pending = parseGrowthProposalsMarkdown(res.content).filter(
        p => p.status === 'pending' && p.direction !== 'user_to_agent',
      )
      st.proposalsCache = { sha256: res.sha256, pending }
      return pending
    }

    const readCachedSolo = (): string | null => {
      if (!readVolatile(liveCfg().enableAwaySoloSummary ?? config.enableAwaySoloSummary, true)) {
        return null
      }
      const known = cas.getKnownHash(paths.itemFiles.experiences)
      if (known !== undefined && st.soloCache?.sha256 === known) {
        return st.soloCache.summary
      }
      const res = cas.peek(paths.itemFiles.experiences)
      const summary = buildSoloAwayMicroSummary(res.content)
      st.soloCache = { sha256: res.sha256, summary }
      return summary
    }

    const readEffectiveIndexStats = (): MemoryIndexStats => {
      // Once a SQLite worker has hydrated this agent, report its authoritative stats directly.
      // Before first worker use (`M05` lazy-start), compute lightweight plaintext counts via `cas.peek()`
      // without spawning a worker thread or mutating watcher hashes!
      if (hydratedAgentIds.has(agentId) || st.stats.indexedFileCount > 0) {
        return st.stats
      }
      const agentItemPaths = [
        paths.itemFiles.facts_and_prefs,
        paths.itemFiles.experiences,
        paths.itemFiles.observations,
        paths.itemFiles.passersby,
      ]
      const sharedPeek = cas.peek(topology.sharedFactsFile)
      const agentPeeks = agentItemPaths.map(p => cas.peek(p))
      const cacheKey = `${sharedPeek.sha256 ?? 'none'}|${agentPeeks.map(p => p.sha256 ?? 'none').join('|')}`
      if (st.plaintextStatsCache?.key === cacheKey) {
        return st.plaintextStatsCache.stats
      }
      const todayDate = computeJournalDate(
        Date.now(),
        readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
      )
      let activeItemCount = 0
      let invalidatedItemCount = 0
      let indexedFileCount = 0
      for (const peek of agentPeeks) {
        if (!peek.exists) continue
        indexedFileCount += 1
        if (!peek.content) continue
        // Normalize untagged manual bullets in memory only (zero disk write, zero CAS mutation)
        const normalizedDoc = normalizeUntaggedBullets(parseAtomicDocument(peek.content), {
          defaultDate: todayDate,
        }).doc
        const items = extractAtomicItems(normalizedDoc, {
          includeInvalidated: true,
        })
        for (const item of items) {
          if (item.invalidAt) invalidatedItemCount += 1
          else activeItemCount += 1
        }
      }
      let sharedFactCount = 0
      if (sharedPeek.exists) {
        indexedFileCount += 1
        if (sharedPeek.content) {
          const normalizedShared = normalizeUntaggedBullets(
            parseAtomicDocument(sharedPeek.content),
            { defaultDate: todayDate },
          ).doc
          sharedFactCount = extractAtomicItems(normalizedShared, {
            includeInvalidated: false,
          }).length
        }
      }
      const fallbackStats: MemoryIndexStats = {
        agentId,
        activeItemCount,
        invalidatedItemCount,
        sharedFactCount,
        indexedFileCount,
        lastIndexedAt: st.stats.lastIndexedAt,
      }
      st.plaintextStatsCache = { key: cacheKey, stats: fallbackStats }
      return fallbackStats
    }

    return {
      revision: st.revision,
      agentId,
      indexStats: readEffectiveIndexStats(),
      ...(st.embeddingStatus ? { embeddingStatus: st.embeddingStatus } : {}),
      handoffEntryCount: readCachedHandoff().entries.length,
      lastHandoffSyncedAt: st.lastHandoffSyncedAt,
      pendingGrowthProposals: readCachedProposals(),
      soloAwaySummary: readCachedSolo(),
      dreaming: st.dreaming,
      duplicateItemIds: st.duplicateItemIds,
    }
  }

  function buildSnapshot(): ApsisMemorySnapshot {
    const defaultAgentId = getDefaultAgentId()
    const agentsRecord: Record<string, AgentMemoryView> = {}
    for (const id of getAllKnownAgentIds()) {
      agentsRecord[id] = buildAgentView(id)
    }

    const modesObj: Record<string, SessionMemoryMode> = {}
    for (const [k, v] of sessionModes.entries()) {
      modesObj[k] = v
    }

    const reasonsObj: Record<string, SessionMemoryModeReason> = {}
    for (const [k, v] of sessionModeReasons.entries()) {
      reasonsObj[k] = v
    }

    const bindingsObj: Record<string, string> = {}
    for (const [k, v] of sessionAgentBindings.entries()) {
      bindingsObj[k] = v
    }

    const pendingDeleteSet = new Set<string>()
    const durableGroupIds = new Set<string>()
    const durableForkIds = new Set<string>()
    const lineageSnap = loadSessionLineageLedger(topology.sessionLineageFile)
    for (const [sid, entry] of Object.entries(lineageSnap.sessions)) {
      if (entry.mode && !Object.prototype.hasOwnProperty.call(modesObj, sid)) {
        modesObj[sid] = entry.mode
      }
      if (entry.modeReason && !Object.prototype.hasOwnProperty.call(reasonsObj, sid)) {
        reasonsObj[sid] = entry.modeReason
      }
      if (
        typeof entry.agentId === 'string' &&
        entry.agentId.trim() &&
        !Object.prototype.hasOwnProperty.call(bindingsObj, sid)
      ) {
        bindingsObj[sid] = entry.agentId.trim()
      }
      if (entry.isGroupSession || entry.modeReason === 'group') {
        durableGroupIds.add(sid.replace(/^s_/, ''))
      }
      if (entry.isSeededFork && (!entry.isBtwSession || entry.isPromotedBtw)) {
        const cleanForkSid = sid.replace(/^s_/, '')
        if (cleanForkSid) durableForkIds.add(cleanForkSid)
      }
      if (entry.isGroupSession && modesObj[sid] !== 'incognito') {
        modesObj[sid] = 'readonly'
        reasonsObj[sid] = 'group'
      }
      if (entry.pendingDelete) {
        pendingDeleteSet.add(sid)
        for (const cSid of entry.pendingDelete.cascadedSessionIds) {
          pendingDeleteSet.add(cSid)
        }
      }
    }

    for (const gSid of groupSessionIds) {
      const cleanGroupSid = gSid.replace(/^s_/, '')
      if (cleanGroupSid) durableGroupIds.add(cleanGroupSid)
      if (modesObj[gSid] !== 'incognito') {
        modesObj[gSid] = 'readonly'
        reasonsObj[gSid] = 'group'
      }
    }

    for (const fSid of seededForkSessionIds) {
      const cleanForkSid = fSid.replace(/^s_/, '')
      if (cleanForkSid && !durableGroupIds.has(cleanForkSid)) {
        durableForkIds.add(cleanForkSid)
      }
    }

    const liveSessionsSvc = (
      ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }
    ).get('sessions')
    if (liveSessionsSvc) {
      for (const liveSession of liveSessionsSvc.list()) {
        if (isSubagentSession(liveSession)) continue
        const cleanLiveSid = String(liveSession.id).replace(/^s_/, '')
        if (
          cleanLiveSid &&
          !durableGroupIds.has(cleanLiveSid) &&
          liveSession.header?.isSeeded === true
        ) {
          const liveLineage =
            lineageSnap.sessions[cleanLiveSid] ?? lineageSnap.sessions[String(liveSession.id)]
          if (!(liveLineage?.isBtwSession && !liveLineage?.isPromotedBtw)) {
            durableForkIds.add(cleanLiveSid)
          }
        }
        if (!cleanLiveSid || durableGroupIds.has(cleanLiveSid) || nonGroupSessionIds.has(cleanLiveSid)) {
          continue
        }
        if (isSharedGroupSession(liveSession)) {
          durableGroupIds.add(cleanLiveSid)
          const liveMode = sessionModes.get(cleanLiveSid)
          if (liveMode) {
            modesObj[cleanLiveSid] = liveMode
          } else if (modesObj[cleanLiveSid] !== 'incognito') {
            modesObj[cleanLiveSid] = 'readonly'
          }
          const liveReason = sessionModeReasons.get(cleanLiveSid)
          if (liveReason) {
            reasonsObj[cleanLiveSid] = liveReason
          } else if (modesObj[cleanLiveSid] !== 'incognito') {
            reasonsObj[cleanLiveSid] = 'group'
          }
        }
      }
    }

    const firstEnabledAt =
      cachedGovernanceMeta?.firstEnabledAt ??
      loadGovernanceMeta(topology.memoryRootDir).firstEnabledAt ??
      null

    return {
      revision: globalRevision,
      enabled: isMemoryEnabled(),
      autoDreamOnIdle: readVolatile(liveCfg().autoDreamOnIdle ?? config.autoDreamOnIdle, true),
      firstEnabledAt,
      defaultAgentId,
      defaultSessionMemoryMode: getDefaultSessionMemoryMode(),
      memoryRootDir: topology.memoryRootDir,
      externalIndexDir: topology.externalIndexRootDir,
      sharePublicFacts: readVolatile(liveCfg().sharePublicFacts ?? config.sharePublicFacts, true),
      journalRolloverHour: readVolatile(liveCfg().journalRolloverHour ?? config.journalRolloverHour, 4),
      watcherActive: watcher.isActive,
      sessionModes: modesObj,
      sessionModeReasons: reasonsObj,
      groupSessionIds: [...durableGroupIds].sort(),
      ...(durableForkIds.size > 0 ? { forkSessionIds: [...durableForkIds].sort() } : {}),
      sessionAgents: bindingsObj,
      ...(pendingDeleteSet.size > 0
        ? { pendingDeleteSessionIds: [...pendingDeleteSet] }
        : {}),
      agents: agentsRecord,
      diskAgentIds: listDiskAgentIds(),
      conflictFiles,
      lastError,
    }
  }

  const memoryService: ApsisMemoryService = {
    topology,
    cas,
    get isDisposed(): boolean {
      return disposed
    },
    getDefaultAgentId,
    resolveAgentIdForSession,
    bindSessionToAgent,
    getSessionMode,
    getSessionModeReason,
    isMemoryEnabled,
    isSharePublicFactsEnabled,
    resolveInheritedHandoffMemoryMode,
    setSessionMode,
    lockSessionReadonlyOnFork,
    lockForkSessionMode,
    markBtwSessionPromoted,
    reconcileAgentIndex,
    flushQuietMaintenance,
    async searchMemory(opts) {
      const searchStartMs = performance.now()
      const isSessionBound = Boolean(opts.sessionId)
      const makeEmptyResult = (timedOut = false): SearchFtsOutcome => ({
        hits: [],
        timedOut,
        shortCircuitedGreeting: false,
        elapsedMs: Number((performance.now() - searchStartMs).toFixed(2)),
      })

      if (disposed) {
        return makeEmptyResult(false)
      }
      let searchSessionCtx: ResolvedSessionContext | undefined
      if (opts.sessionId) {
        searchSessionCtx = await resolveSessionContextAsync(opts.sessionId)
        if (!searchSessionCtx.liveSession && searchSessionCtx.hasColdStore && !searchSessionCtx.queryAvailable) {
          throw conflictError(
            'Session query service is unavailable; cannot verify cold session access for memory search.',
          )
        }
        if (searchSessionCtx.mode === 'incognito') {
          throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
        }
        if (searchSessionCtx.isGroup) {
          // Group chat performs per-speaker isolated recall: each member agent queries its own partition,
          // rather than being forced onto a single solo owner (`R6-P1-05`).
          if (!opts.agentId) {
            throw createOwnershipPermissionError('A group memory search requires an explicit speaker.')
          }
          if (
            searchSessionCtx.groupMembers !== undefined &&
            !searchSessionCtx.groupMembers.includes(opts.agentId)
          ) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Agent "${opts.agentId}" is not a member of group session "${opts.sessionId}".`,
            )
          }
        } else {
          if (searchSessionCtx.conflict) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${opts.sessionId}" has conflicting agent ownership; refusing memory search.`,
            )
          }
          if (opts.agentId && searchSessionCtx.authoritative && opts.agentId !== searchSessionCtx.agentId) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${opts.sessionId}" belongs to agent "${searchSessionCtx.agentId}", not "${opts.agentId}".`,
            )
          }
        }
        if (!isMemoryEnabled()) {
          return makeEmptyResult(false)
        }
      }

      const totalTimeoutMs =
        opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
          ? Math.max(1, Math.floor(opts.timeoutMs))
          : Math.max(
              50,
              readVolatile(liveCfg().recallTimeoutMs ?? config.recallTimeoutMs, 800),
            )
      const searchDeadlineMs = searchStartMs + totalTimeoutMs
      const targetAgent = opts.agentId ?? searchSessionCtx?.agentId
      const hydrateStatus = await ensureInitialAgentIndexHydrated(targetAgent, searchDeadlineMs)

      if (disposed) {
        return makeEmptyResult(false)
      }
      if (opts.sessionId && searchSessionCtx) {
        if (getSessionMode(opts.sessionId) === 'incognito') {
          throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
        }
        const liveAfterHydrate = lookupLiveSession(opts.sessionId)
        if (liveAfterHydrate) {
          if (isSharedGroupSession(liveAfterHydrate)) {
            if (getSessionMode(liveAfterHydrate) === 'incognito') {
              throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
            }
            const liveMembers = extractGroupMembersFromEvents(readSessionEventsSafe(liveAfterHydrate))
            if (targetAgent && liveMembers !== undefined && !liveMembers.includes(targetAgent)) {
              throw createOwnershipPermissionError(
                `[apsis-memory] Agent "${targetAgent}" is not a member of group session "${opts.sessionId}".`,
              )
            }
          } else {
            const ownerNow = resolveAgentOwnershipForSession(liveAfterHydrate)
            if (ownerNow.conflict || (targetAgent && ownerNow.agentId !== targetAgent)) {
              throw createOwnershipPermissionError(
                `[apsis-memory] Session "${opts.sessionId}" ownership changed or conflicts during memory search.`,
              )
            }
          }
        } else if ((sessionMutationGen.get(searchSessionCtx.cleanSid) ?? 0) !== searchSessionCtx.mutationGen) {
          const recheck = await resolveSessionContextAsync(opts.sessionId)
          if (!recheck.liveSession && recheck.hasColdStore && !recheck.queryAvailable) {
            throw conflictError(
              'Session query service became unavailable during memory search; refusing unverified cold result.',
            )
          }
          if (recheck.mode === 'incognito') {
            throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
          }
          if (recheck.isGroup) {
            if (
              targetAgent &&
              recheck.groupMembers !== undefined &&
              !recheck.groupMembers.includes(targetAgent)
            ) {
              throw createOwnershipPermissionError(
                `[apsis-memory] Agent "${targetAgent}" is not a member of group session "${opts.sessionId}".`,
              )
            }
          } else if (recheck.conflict || (targetAgent && recheck.agentId !== targetAgent)) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${opts.sessionId}" ownership changed or conflicts during memory search.`,
            )
          }
        }
        if (!isMemoryEnabled()) {
          return makeEmptyResult(false)
        }
      }
      // Never serve potentially stale/deleted SQLite rows when initial hydration failed (`R4-P1-03`).
      if (hydrateStatus === 'failed') {
        return makeEmptyResult(false)
      }

      const remainingTimeoutMs = Math.floor(searchDeadlineMs - performance.now())
      if (hydrateStatus === 'timed_out' || remainingTimeoutMs <= 1) {
        return makeEmptyResult(true)
      }

      const worker = getWorkerForAgent(targetAgent)
      const disableVectorSearch = Boolean(opts.disableVectorSearch) || !isMemoryEnabled()
      const effectiveIncludeShared = isSessionBound
        ? opts.includeShared !== false && isSharePublicFactsEnabled()
        : (opts.includeShared ?? isSharePublicFactsEnabled())
      const outcome = await worker.searchHybrid({
        query: opts.query,
        includeShared: effectiveIncludeShared,
        automaticRecall: opts.automaticRecall ?? isSessionBound,
        ...(opts.scope ? { scope: opts.scope } : {}),
        limit: opts.limit ?? readVolatile(liveCfg().maxRecalledItems ?? config.maxRecalledItems, 3),
        maxTokens: opts.maxTokens ?? 600,
        knownVocatives: opts.knownVocatives ?? getKnownVocativeList(),
        ...(opts.excludeItemTexts ? { excludeItemTexts: opts.excludeItemTexts } : {}),
        timeoutMs: remainingTimeoutMs,
        ...(opts.bypassGreetingShortCircuit === undefined
          ? {}
          : { bypassGreetingShortCircuit: opts.bypassGreetingShortCircuit }),
        ...(opts.minCoverage === undefined ? {} : { minCoverage: opts.minCoverage }),
        ...(opts.minVectorSimilarity === undefined
          ? {}
          : { minVectorSimilarity: opts.minVectorSimilarity }),
        ...(opts.allowDownloadWait === undefined
          ? {}
          : { allowDownloadWait: opts.allowDownloadWait }),
        ...(disableVectorSearch ? { disableVectorSearch: true } : {}),
        ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
        ...(opts.simulateBlockMs === undefined ? {} : { simulateBlockMs: opts.simulateBlockMs }),
      })

      // Post-search eligibility, ownership & single-deadline revalidation (`P1-03`, `P2-05`, `UX4-P1-02`, `R6-P1-05`)!
      if (disposed) {
        return makeEmptyResult(false)
      }
      if (opts.sessionId && searchSessionCtx) {
        if (getSessionMode(opts.sessionId) === 'incognito') {
          throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
        }
        const livePostSearch = lookupLiveSession(opts.sessionId)
        if (livePostSearch) {
          if (isSharedGroupSession(livePostSearch)) {
            if (getSessionMode(livePostSearch) === 'incognito') {
              throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
            }
            const liveMembers = extractGroupMembersFromEvents(readSessionEventsSafe(livePostSearch))
            if (targetAgent && liveMembers !== undefined && !liveMembers.includes(targetAgent)) {
              throw createOwnershipPermissionError(
                `[apsis-memory] Agent "${targetAgent}" is not a member of group session "${opts.sessionId}".`,
              )
            }
          } else {
            const ownerPost = resolveAgentOwnershipForSession(livePostSearch)
            if (ownerPost.conflict || (targetAgent && ownerPost.agentId !== targetAgent)) {
              throw createOwnershipPermissionError(
                `[apsis-memory] Session "${opts.sessionId}" ownership changed or conflicts during memory search.`,
              )
            }
          }
        } else if ((sessionMutationGen.get(searchSessionCtx.cleanSid) ?? 0) !== searchSessionCtx.mutationGen) {
          const recheck = await resolveSessionContextAsync(opts.sessionId)
          if (!recheck.liveSession && recheck.hasColdStore && !recheck.queryAvailable) {
            throw conflictError(
              'Session query service became unavailable during memory search; refusing unverified cold result.',
            )
          }
          if (recheck.mode === 'incognito') {
            throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
          }
          if (recheck.isGroup) {
            if (
              targetAgent &&
              recheck.groupMembers !== undefined &&
              !recheck.groupMembers.includes(targetAgent)
            ) {
              throw createOwnershipPermissionError(
                `[apsis-memory] Agent "${targetAgent}" is not a member of group session "${opts.sessionId}".`,
              )
            }
          } else if (recheck.conflict || (targetAgent && recheck.agentId !== targetAgent)) {
            throw createOwnershipPermissionError(
              `[apsis-memory] Session "${opts.sessionId}" ownership changed or conflicts during memory search.`,
            )
          }
        }
        if (!isMemoryEnabled()) {
          return makeEmptyResult(false)
        }
      }
      if (!outcome.timedOut && performance.now() > searchDeadlineMs) {
        return makeEmptyResult(true)
      }
      const allowSharedPostSearch = isSessionBound
        ? opts.includeShared !== false && isSharePublicFactsEnabled()
        : (opts.includeShared ?? isSharePublicFactsEnabled())
      const resolvedTargetAgent = assertSafeAgentSlug(targetAgent ?? getDefaultAgentId())
      const finalHits = filterValidDeliveredHits(
        resolvedTargetAgent,
        outcome.hits,
        allowSharedPostSearch,
      )

      return {
        ...outcome,
        hits: finalHits,
        elapsedMs: Number((performance.now() - searchStartMs).toFixed(2)),
      }
    },
    buildFrozenMemoryForAgent(agentId, opts) {
      if (!isMemoryEnabled()) return ''
      if (opts?.sessionId) {
        const live = lookupLiveSession(opts.sessionId)
        if (getSessionMode(live ?? opts.sessionId) === 'incognito') return ''
        if (live && isSharedGroupSession(live)) {
          const members = extractGroupMembersFromEvents(readSessionEventsSafe(live))
          if (members && !members.includes(agentId)) return ''
        } else if (live) {
          const owner = resolveAgentOwnershipForSession(live)
          if (owner.conflict || owner.agentId !== agentId) return ''
        }
      }
      const safeAgentId = assertSafeAgentSlug(agentId)
      const paths = topology.ensureAgentScaffold(safeAgentId)
      const includeShared = opts?.includeShared !== false && isSharePublicFactsEnabled()
      // Read via `cas.peek()` so read-only frozen memory builds never swallow pending external watcher diffs (`P2-06`).
      const sharedMarkdown = includeShared ? cas.peek(topology.sharedFactsFile).content : ''
      const coreMarkdown = cas.peek(paths.coreFile).content
      const handoffDoc = parseHandoffDocument(cas.peek(paths.handoffFile).content)
      const soloAwaySummary = readVolatile(
        liveCfg().enableAwaySoloSummary ?? config.enableAwaySoloSummary,
        true,
      )
        ? buildSoloAwayMicroSummary(cas.peek(paths.itemFiles.experiences).content)
        : null
      const mode: 'write' | 'readonly' = opts?.sessionMode ?? 'readonly'
      return buildFrozenMemoryPromptSection({
        ...openingJournal(safeAgentId),
        sharedFactsMarkdown: sharedMarkdown,
        coreMarkdown,
        handoffDoc,
        currentSessionId: opts?.sessionId ?? 'group-chat',
        soloAwaySummary,
        maxCoreLines: 200,
        maxSharedItems: 12,
        includeUsageGuide: opts?.includeUsageGuide ?? false,
        sessionMode: mode,
      })
    },
    runDreaming,
    previewHistoricalSessions,
    consolidateHistoricalSessions,
    addQuickNote,
    rememberItem,
    rememberActionItem,
    listMemoryItems,
    listJournalEntries,
    updateJournalEntry,
    deleteJournalEntry,
    searchMemoryItems,
    updateMemoryItem,
    listMemoryFiles,
    readMemoryFile,
    listTombstones,
    listSessionItems,
    getSessionOpeningMemory,
    syncSessionHandoff,
    reconcileSessionTurnReplacement,
    reconcileReplacementEvent,
    previewDeleteSessionCascade,
    deleteSessionCascade,
    registerSessionDisposer,
    forgetItem,
    archiveExpiredItems,
    wipeExternalSqliteIndex,
    listDiskAgentIds,
    inspectAgentMemorySummary,
    assertAgentIdleForPartnerMutation,
    clearSessionAgentBindingsForAgent,
    assertAgentMemoryPurgeable,
    purgeAgentMemory,
    listGrowthProposals,
    reviewGrowthProposal,
    listPersonaVersions,
    rollbackPersonaVersion,
    exportBundle,
    importBundle,
    reportError,
    clearLastError,
    readDiagnosticTraces: opts => traceLogger.readRecent(opts),
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.on('loader/volatile-update' as never, () => {
    try {
      if (disposed) return
      const enabledNow = isMemoryEnabled()
      const shareNow = isSharePublicFactsEnabled()
      if (
        lastObservedEnabledState !== enabledNow ||
        lastObservedSharePublicFactsState !== shareNow
      ) {
        frozenPromptCache.clear()
      }
      lastObservedSharePublicFactsState = shareNow
      const flippedBackOn = !wasMemoryEnabledForEmbedding && enabledNow
      wasMemoryEnabledForEmbedding = enabledNow
      syncEnabledGovernanceMeta()
      if (!enabledNow) {
        markActiveOpenTurnsDisabled()
        for (const handle of [...pendingAutoMaintenanceTasks]) {
          try {
            handle.cancel('Memory disabled')
          } catch {
            // Best-effort cancellation on disable
          }
          pendingAutoMaintenanceTasks.delete(handle)
        }
      }
      if (!enabledNow || !isAutoDreamOnIdleEnabled()) {
        cancelAllIdleDreamTimers()
        const cancelledAgents = new Map<string, DreamingLastOutcome>()
        for (const entry of [...pendingDreamTasks]) {
          if (entry.isBackgroundAuto || !enabledNow) {
            try {
              const cancelled = entry.handle.cancel(
                !enabledNow ? 'Memory disabled' : 'Auto Dreaming disabled',
              )
              if (cancelled) {
                pendingDreamTasks.delete(entry)
                cancelledAgents.set(entry.agentId, entry.prevOutcome)
              }
            } catch {
              // Best-effort cancellation on volatile toggle-off
            }
          }
        }
        for (const [cancelledAgentId, prevOutcome] of cancelledAgents.entries()) {
          const stillHasPending = [...pendingDreamTasks].some(e => e.agentId === cancelledAgentId)
          if (!stillHasPending) {
            const curSt = ensureAgentState(cancelledAgentId)
            if (curSt.dreaming.state === 'queued') {
              const resetSt = bumpAgentRevision(cancelledAgentId)
              resetSt.dreaming = {
                state: 'idle',
                ...prevOutcome,
              }
              emitChange()
            }
          }
        }
      }
      const embedCfg = getEffectiveEmbeddingConfig()
      const embedSig = JSON.stringify(embedCfg)
      if (!enabledNow) {
        // Immediately invalidate in-flight backfill loops AND release inactive SQLite workers
        // when memory is turned off (`M05`), instead of leaving worker threads resident forever.
        for (const [agentId, client] of [...workerClients.entries()]) {
          const sigChanged = workerEmbeddingSignatures.get(agentId) !== embedSig
          nextWorkerEmbeddingGeneration(agentId)
          if (embedCfg.mode !== 'disabled') {
            pendingEmbeddingBackfillAgents.add(agentId)
          } else {
            pendingEmbeddingBackfillAgents.delete(agentId)
            const st = bumpAgentRevision(agentId)
            st.embeddingStatus = {
              mode: 'disabled',
              modelKey: '',
              state: 'disabled',
              vectorizedCount: st.embeddingStatus?.vectorizedCount ?? 0,
              activeCount: st.embeddingStatus?.activeCount ?? st.stats.activeItemCount,
              coverageRatio: 0,
            }
          }
          workerClients.delete(agentId)
          workerLastUsedAt.delete(agentId)
          workerEmbeddingSignatures.delete(agentId)
          if (sigChanged) {
            void client
              .configureEmbedding(embedCfg)
              .catch(err => {
                reportError(`memory:embedding-reconfigure:${agentId}`, err)
              })
              .finally(() => {
                void client.dispose().catch(() => {})
              })
          } else {
            void client.dispose().catch(() => {})
          }
        }
      } else {
        const handledAgents = new Set<string>()
        for (const [agentId, client] of workerClients.entries()) {
          handledAgents.add(agentId)
          const sigChanged = workerEmbeddingSignatures.get(agentId) !== embedSig
          if (sigChanged) {
            workerEmbeddingSignatures.set(agentId, embedSig)
            const gen = nextWorkerEmbeddingGeneration(agentId)
            void client
              .configureEmbedding(embedCfg)
              .then(() => runGatedEmbeddingBackfill(agentId, client, gen))
              .catch(err => {
                reportError(`memory:embedding-reconfigure:${agentId}`, err)
              })
          } else if (
            embedCfg.mode !== 'disabled' &&
            (flippedBackOn || pendingEmbeddingBackfillAgents.has(agentId))
          ) {
            const gen = nextWorkerEmbeddingGeneration(agentId)
            void runGatedEmbeddingBackfill(agentId, client, gen).catch(err => {
              reportError(`memory:embedding-backfill:${agentId}`, err)
            })
          }
        }
        // Resume deferred embedding backfill for agents whose workers were released while disabled (`M05`)
        if (embedCfg.mode !== 'disabled') {
          for (const agentId of [...pendingEmbeddingBackfillAgents]) {
            if (handledAgents.has(agentId) || purgingAgentIds.has(agentId)) continue
            if (!existsSync(topology.forAgent(agentId).sqliteIndexFile)) {
              pendingEmbeddingBackfillAgents.delete(agentId)
              continue
            }
            const client = getWorkerForAgent(agentId)
            const gen = nextWorkerEmbeddingGeneration(agentId)
            void runGatedEmbeddingBackfill(agentId, client, gen).catch(err => {
              reportError(`memory:embedding-backfill:${agentId}`, err)
            })
          }
        } else {
          pendingEmbeddingBackfillAgents.clear()
        }
      }
      emitChange()
    } catch (err) {
      reportError('memory:volatile-update', err)
    }
  })

  ctx.provide('apsisMemory', memoryService)

  ctx.effect(() => async () => {
    disposed = true
    for (const handle of [...pendingImportTasks]) {
      try {
        handle.cancel('Memory plugin disposed')
      } catch {
        // Best-effort cancellation on plugin teardown
      }
    }
    for (const handle of [...pendingAutoMaintenanceTasks]) {
      try {
        handle.cancel('Memory plugin disposed')
      } catch {
        // Best-effort cancellation on plugin teardown
      }
    }
    pendingAutoMaintenanceTasks.clear()
    for (const entry of [...pendingDreamTasks]) {
      try {
        entry.handle.cancel('Memory plugin disposed')
      } catch {
        // Best-effort cancellation on plugin teardown
      }
    }
    pendingImportTasks.clear()
    pendingDreamTasks.clear()
    hydratedAgentIds.clear()
    hydratedJournalDateCounts.clear()
    journalDayStatCache.clear()
    inFlightInitialHydrate.clear()
    nonActionableColdSkipCache.clear()
    pendingEmbeddingBackfillAgents.clear()
    workerEmbeddingGenerations.clear()
    persistedSessionModeLogKeys.clear()
    for (const timer of quietTagTimers.values()) {
      clearTimeout(timer)
    }
    quietTagTimers.clear()
    for (const timer of idleDreamTimers.values()) {
      clearTimeout(timer)
    }
    idleDreamTimers.clear()
    dailyArchivedAgents.clear()
    sessionsTouchedSinceBoot.clear()
    activeOpenTurnSessions.clear()
    activeOpenTurnStartSeqs.clear()
    openDisabledTurnStartSeqs.clear()
    pendingIdleDreamGenByAgent.clear()
    continuationRoundsByAgent.clear()
    for (const timer of pendingDerivedRepairTimers.values()) {
      clearTimeout(timer)
    }
    pendingDerivedRepairTimers.clear()
    pendingDerivedRepairState.clear()
    backgroundReconcileInFlight.clear()
    backgroundReconcileCooldownUntil.clear()
    pendingDerivedPagesByAgent.clear()
    replacementRollbackPromises.clear()
    watcher.dispose()
    unregisterMultiplexTopic?.()
    unregisterMultiplexTopic = undefined
    webBridge?.dispose()
    webBridge = undefined
    listeners.clear()
    clearInterval(workerIdleSweepTimer)
    workerLastUsedAt.clear()
    sharedActiveIdsCache = null
    const clients = [...workerClients.values()]
    workerClients.clear()
    await Promise.allSettled(clients.map(w => w.dispose()))
  })
}

export default {
  name,
  Config,
  apply,
}
