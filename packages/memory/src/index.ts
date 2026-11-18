import type { IncomingMessage } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PreemptedByForegroundError,
  SchedulerDisposedError,
  StaleGenerationError,
  TaskCancelledError,
  writeJsonAtomicSync,
  type ApsisFieldUiMeta,
  type ApsisLastError,
  type ModelRouteConfig,
} from '@apsis-ai/core-infra'
import { symbols as cordisSymbols, type Context, type Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  appendPluginRecord,
  pluginRecordOf,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { CasFileStore, MemoryFileWatcher } from './cas-fs.js'
import {
  buildDeterministicSessionHandoff,
  buildFrozenMemoryPromptSection,
  buildHandoffFromCompactionSummary,
  parseHandoffDocument,
  serializeHandoffDocument,
  upsertHandoffEntry,
  type HandoffDocument,
} from './handoff.js'
import { MemoryIndexWorkerClient, type SearchFtsOptions, type SearchFtsOutcome } from './index-worker/client.js'
import {
  assertSafeAgentSlug,
  computeJournalDate,
  createMemoryTopology,
  toPosixRelPath,
  type MemoryStorageTopology,
} from './layout.js'
import {
  appendAtomicItems,
  generateDeterministicItemId,
  parseAtomicDocument,
  serializeAtomicDocument,
  upsertAtomicItemsById,
} from './parser/atomic-items.js'
import { reconcileDerivedPageManualEdit, serializeDerivedPage } from './parser/derived-page.js'
import {
  exportMemoryBundle,
  importExternalMarkdownDir,
  importIsomorphicBundle,
  rollbackImportBatch,
  type ExportMemoryBundleResult,
  type ImportExternalMarkdownResult,
  type ImportIsomorphicOptions,
  type ImportIsomorphicResult,
  type RollbackImportBatchResult,
} from './porter.js'
import {
  buildMemoryRecallUserMessage,
  buildSoloAwayMicroSummary,
  parseGrowthProposalsMarkdown,
} from './recall-builder.js'
import {
  runIncrementalDreaming,
  type DreamingLlmCallInput,
  type DreamingLlmCallOutput,
  type DreamSessionInput,
  type RunDreamingResult,
} from './dreaming.js'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  normalizeEmbeddingConfig,
} from './embedding/index.js'
import {
  archiveExpiredInvalidatedItemsSync,
  collectCascadedSessionIds,
  executeExplicitForgetItemSync,
  executeLinearTurnReplacementSync,
  executeSessionMemoryCascadeSync,
  extractReplacedTurnsFromLog,
  extractRootUserMessageId,
  filterPurgedItemsFromRecallMessages,
  isBranchingPluginEvent,
  isSeededForkSession,
  isUserConversationReplacementEvent,
  loadSessionLineageLedger,
  purgeHostSessionArtifactsAsync,
  redactPurgedRecallNodesOnSession,
  removeSessionsFromLineageLedger,
  upsertSessionLineageEntry,
} from './governance.js'
import {
  applyAgentEvaluationToProposal,
  createUserGrowthDraft,
  listPersonaVersionBackups,
  parseAgentGrowthEvaluationJson,
  parseGrowthProposalRecords,
  reviewAndApplyGrowthProposal,
  rollbackPersonaToVersion,
  type AgentGrowthEvaluationOutput,
  type GrowthProposalRecord,
  type ReviewGrowthProposalResult,
} from './growth-cards.js'
import { mountMemoryWebRoutes, type MemoryWebBridgeHandle } from './sse-bridge.js'
import { readAgentTombstones } from './tombstone.js'
import { MemoryTraceLogger, type MemoryTraceEntry, type MemoryTraceEventKind } from './trace-logger.js'
import type {
  AgentMemoryView,
  ApsisMemorySnapshot,
  ArchiveExpiredItemsResult,
  DeleteSessionCascadeResult,
  DreamingStatusView,
  ForgetItemResult,
  GrowthProposalSummary,
  LinearTurnReplacementResult,
  MemoryEmbeddingConfig,
  MemoryIndexStats,
  PersonaVersionBackupSummary,
  SelfModelSelectionRef,
  SessionMemoryMode,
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
      readonly reason?: 'user' | 'fork_readonly'
    }
    'plugin:apsis-memory/agent-binding': {
      readonly agentId: string
    }
  }
}

export class SessionModeLockedError extends Error {
  readonly code = 'APSIS_MEMORY_SESSION_MODE_LOCKED' as const
  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" has already started; memory mode is locked for the lifetime of this session. Open a new session to switch modes.`,
    )
    this.name = 'SessionModeLockedError'
  }
}

export class SessionMemoryPermissionError extends Error {
  readonly code = 'APSIS_MEMORY_PERMISSION_DENIED' as const
  readonly mode: SessionMemoryMode
  constructor(sessionId: string, mode: SessionMemoryMode, action: 'read' | 'write') {
    super(`Session "${sessionId}" is in "${mode}" memory mode; memory ${action} operations are disabled.`)
    this.name = 'SessionMemoryPermissionError'
    this.mode = mode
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
  /** Select session memory mode BEFORE the first turn starts; throws `SessionModeLockedError` once started. */
  setSessionMode(sessionOrId: Session | string, mode: SessionMemoryMode): void
  /** System-only unilateral `write -> readonly` downgrade used on multi-branch fork detection (Step 2B-2). */
  lockSessionReadonlyOnFork(sessionOrId: Session | string): void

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
  runDreaming(options?: {
    readonly agentId?: string
    readonly sessions?: readonly DreamSessionInput[]
    readonly maxSessionsPerRun?: number
    readonly maxTokensPerRun?: number
    readonly customInvokeLlm?: (input: DreamingLlmCallInput) => Promise<DreamingLlmCallOutput>
    readonly agentPrimaryModel?: ModelRouteConfig | null
    readonly agentPersonaPrompt?: string
  }): Promise<RunDreamingResult>
  addQuickNote(text: string, agentId?: string, sessionId?: string): Promise<{ readonly itemId: string }>
  syncSessionHandoff(agent: Agent): void

  // --- Step 2B-2 Governance, Deletion, Tombstones & Growth Cards ---
  reconcileSessionTurnReplacement(options: {
    readonly sessionId: string
    readonly agentId?: string
    readonly replacedTurnNumbers: readonly number[]
    readonly rewindDreamSeqTo?: number
  }): Promise<LinearTurnReplacementResult>
  deleteSessionCascade(
    sessionId: string,
    options?: { readonly agentId?: string },
  ): Promise<DeleteSessionCascadeResult>
  /** Register an explicit lifecycle disposer for custom-hosted live sessions outside `ReactLoopAgent`. */
  registerSessionDisposer(
    sessionId: string,
    dispose: () => Promise<void> | void,
  ): () => void
  forgetItem(
    itemId: string,
    options?: { readonly agentId?: string; readonly sessionId?: string; readonly reason?: string },
  ): Promise<ForgetItemResult>
  archiveExpiredItems(options?: {
    readonly agentId?: string
    readonly archiveAfterDays?: number
    readonly todayDate?: string
  }): Promise<ArchiveExpiredItemsResult>
  wipeExternalSqliteIndex(agentId?: string): Promise<void>

  listGrowthProposals(agentId?: string): readonly GrowthProposalRecord[]
  proposeUserGrowthDraft(options: {
    readonly agentId?: string
    readonly sessionId?: string
    readonly title: string
    readonly summary?: string
    readonly proposedContent: string
    readonly targetRelPath?: string
  }): GrowthProposalRecord
  evaluateGrowthProposalByAgent(
    proposalId: string,
    options?: {
      readonly agentId?: string
      readonly agentPersonaPrompt?: string
      readonly customInvokeLlm?: (input: DreamingLlmCallInput) => Promise<DreamingLlmCallOutput>
      readonly explicitEvaluation?: AgentGrowthEvaluationOutput
    },
  ): Promise<GrowthProposalRecord>
  reviewGrowthProposal(
    proposalId: string,
    options: {
      readonly agentId?: string
      readonly sessionId?: string
      readonly actor: 'user' | 'agent'
      readonly decision: 'accept' | 'reject'
      readonly feedback?: string
      readonly explicitPersonaFilePath?: string
    },
  ): Promise<ReviewGrowthProposalResult>
  listPersonaVersions(agentId?: string): readonly PersonaVersionBackupSummary[]
  rollbackPersonaVersion(versionId: string, agentId?: string): Promise<PersonaVersionBackupSummary>

  exportBundle(destinationDir: string, agentId?: string): ExportMemoryBundleResult
  importBundle(
    sourceBundleDir: string,
    agentId?: string,
    options?: ImportIsomorphicOptions,
  ): Promise<ImportIsomorphicResult>
  importExternalMarkdown(
    externalSourceDir: string,
    options?: { readonly agentId?: string; readonly batchId?: string },
  ): Promise<ImportExternalMarkdownResult>
  rollbackImportBatch(batchId: string, agentId?: string): Promise<RollbackImportBatchResult>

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
}

const SelfModelRefSchema = z.object({
  mode: z.union(['follow_agent_primary', 'custom']).default('follow_agent_primary'),
  provider: z.string().default(''),
  model: z.string().default(''),
})

const EmbeddingConfigSchema = z.object({
  mode: z.union(['local', 'openai_compatible', 'gemini', 'disabled']).default('local'),
  localModel: z.string().default(DEFAULT_LOCAL_EMBEDDING_MODEL),
  hfEndpoint: z.string().default('https://huggingface.co'),
  apiBaseUrl: z.string().default('https://api.openai.com/v1'),
  apiKey: z.string().default(''),
  apiModel: z.string().default('text-embedding-3-small'),
})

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
  maxDreamSessionsPerRun?: number
  maxDreamTokensPerRun?: number
  archiveInvalidatedAfterDays?: Volatile<number> | number
  defaultAgentId?: Volatile<string> | string
  sharePublicFacts?: Volatile<boolean> | boolean
  journalRolloverHour?: Volatile<number> | number
  recallTimeoutMs?: Volatile<number> | number
  maxRecalledItems?: Volatile<number> | number
  enableAwaySoloSummary?: Volatile<boolean> | boolean
  selfCognitionModel?: Volatile<SelfModelSelectionRef> | SelfModelSelectionRef
  embedding?: Volatile<Partial<MemoryEmbeddingConfig>> | Partial<MemoryEmbeddingConfig>
}

export const name = 'apsis-memory'

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

interface AgentRuntimeState {
  revision: number
  stats: MemoryIndexStats
  lastHandoffSyncedAt: number | null
  dreaming: DreamingStatusView
  duplicateItemIds: readonly string[]
  handoffCache?: { sha256: string | null; doc: HandoffDocument }
  proposalsCache?: { sha256: string | null; pending: readonly GrowthProposalSummary[] }
  soloCache?: { sha256: string | null; summary: string | null }
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false
  const logger = ctx.logger('apsis-memory')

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
    const raw = readVolatile(config.defaultAgentId, 'default').trim() || 'default'
    try {
      return assertSafeAgentSlug(raw)
    } catch {
      return 'default'
    }
  }

  const workerClients = new Map<string, MemoryIndexWorkerClient>()
  const agentStates = new Map<string, AgentRuntimeState>()
  const sessionModes = new Map<string, SessionMemoryMode>()
  const sessionAgentBindings = new Map<string, string>()
  const sessionStartedCache = new Set<string>()
  const sessionRootUserMsgIds = new Map<string, string>()
  const purgedItemIds = new Set<string>()
  const hydratedSessions = new WeakSet<object>()
  const frozenPromptCache = new Map<string, string>()
  const quietTagTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingDerivedPagesByAgent = new Map<string, Set<string>>()
  const listeners = new Set<(snapshot: ApsisMemorySnapshot) => void>()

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
        dreaming: { state: 'idle' },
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

  const getEffectiveEmbeddingConfig = (): MemoryEmbeddingConfig =>
    normalizeEmbeddingConfig(readVolatile(config.embedding, DEFAULT_MEMORY_EMBEDDING_CONFIG))

  const getWorkerForAgent = (rawAgentId?: string): MemoryIndexWorkerClient => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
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
      })
      workerClients.set(agentId, client)
      workerEmbeddingSignatures.set(agentId, embedSig)
    } else if (workerEmbeddingSignatures.get(agentId) !== embedSig) {
      workerEmbeddingSignatures.set(agentId, embedSig)
      void client
        .configureEmbedding(embedCfg)
        .then(() => client!.syncAllEmbeddings({ allowDownloadWait: false }))
        .catch(() => {})
    }
    return client
  }

  const getAllKnownAgentIds = (): string[] => {
    const all = new Set<string>([
      getDefaultAgentId(),
      ...topology.listAgentIds(),
      ...workerClients.keys(),
      ...agentStates.keys(),
    ])
    return [...all].sort()
  }

  const getKnownVocativeList = (): string[] => {
    const configured = readVolatile<readonly string[]>(config.knownVocatives, [])
    return [...new Set([...getAllKnownAgentIds(), ...configured])]
  }

  const reconcileAgentIndex = async (
    rawAgentId?: string,
    forceFull = false,
    persistNormalizedManualTags = false,
  ): Promise<MemoryIndexStats> => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const worker = getWorkerForAgent(agentId)
    const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const reconcileRes = await worker.reconcileFromPlaintext({
      topology,
      cas,
      todayDate,
      forceFull,
      persistNormalizedManualTags,
    })
    const stats = await worker.getStats()
    const st = bumpAgentRevision(agentId)
    st.stats = stats
    st.duplicateItemIds = reconcileRes.duplicateItemIds
    conflictFiles = topology.scanConflictFiles()
    emitChange()
    return stats
  }

  const attachTaskErrorReporter = (where: string, resultPromise: Promise<unknown>): void => {
    resultPromise.catch(err => {
      if (
        err instanceof TaskCancelledError ||
        err instanceof PreemptedByForegroundError ||
        err instanceof StaleGenerationError ||
        err instanceof SchedulerDisposedError
      ) {
        return
      }
      reportError(where, err)
    })
  }

  const recordSuppressedDerivedKeys = (suppressedFilePath: string, keys: readonly string[]): void => {
    if (keys.length === 0) return
    let existing: string[] = []
    if (existsSync(suppressedFilePath)) {
      try {
        const parsed = JSON.parse(readFileSync(suppressedFilePath, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          existing = parsed.filter((x): x is string => typeof x === 'string')
        }
      } catch {
        existing = []
      }
    }
    const merged = [...new Set([...existing, ...keys])].sort()
    writeJsonAtomicSync(suppressedFilePath, merged)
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
      recordSuppressedDerivedKeys(paths.suppressedDerivedFile, diffRes.deletedDerivedKeys)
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
        const agentIds = getAllKnownAgentIds()
        for (const id of agentIds) {
          await reconcileAgentIndex(id, false, false)
        }
        if (!ev.deleted) {
          scheduleQuietMaintenanceWriteback(getDefaultAgentId())
        }
        return
      }

      if (target.kind === 'agent') {
        const { agentId, agentRelPath } = target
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

  const registeredSessionDisposers = new Map<string, () => Promise<void> | void>()
  const capturedSessionDetachers = new Map<string, () => void>()
  const registerSessionDisposer: ApsisMemoryService['registerSessionDisposer'] = (
    rawSessionId,
    disposeFn,
  ) => {
    const sid = rawSessionId.trim().replace(/^s_/, '')
    registeredSessionDisposers.set(sid, disposeFn)
    return () => {
      if (registeredSessionDisposers.get(sid) === disposeFn) {
        registeredSessionDisposers.delete(sid)
      }
    }
  }

  // Automatically retain real `AgentHandle.dispose()` & `SessionStore.enter()` teardown closures
  // even when upstream callers (`dsh-api-session-controller`) discard `(await ctx.agents.create(...)).dispose` (`C-P1-01`)!
  ctx.inject(['agents'], child => {
    child.effect(() => {
      const svc = child.agents as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as {
        create?: (...args: unknown[]) => Promise<{ agent?: { id?: unknown }; dispose?: () => Promise<void> }>
        resume?: (...args: unknown[]) => Promise<{ agent?: { id?: unknown }; dispose?: () => Promise<void> }>
        register?: (agent: { id?: unknown }) => () => Promise<void> | void
      }
      const origCreate = raw.create
      const origResume = raw.resume
      const origRegister = raw.register

      if (typeof origCreate === 'function') {
        raw.create = async function (this: unknown, ...args: unknown[]) {
          const handle = await Reflect.apply(origCreate, this, args)
          if (handle?.agent?.id && typeof handle.dispose === 'function') {
            registeredSessionDisposers.set(String(handle.agent.id), () => handle.dispose!())
          }
          return handle
        }
      }
      if (typeof origResume === 'function') {
        raw.resume = async function (this: unknown, ...args: unknown[]) {
          const handle = await Reflect.apply(origResume, this, args)
          if (handle?.agent?.id && typeof handle.dispose === 'function') {
            registeredSessionDisposers.set(String(handle.agent.id), () => handle.dispose!())
          }
          return handle
        }
      }
      if (typeof origRegister === 'function') {
        raw.register = function (this: unknown, agent: { id?: unknown }) {
          const disposer = Reflect.apply(origRegister, this, [agent]) as () => Promise<void> | void
          if (agent?.id && typeof disposer === 'function' && !registeredSessionDisposers.has(String(agent.id))) {
            registeredSessionDisposers.set(String(agent.id), disposer)
          }
          return disposer
        }
      }

      return () => {
        if (origCreate) raw.create = origCreate
        if (origResume) raw.resume = origResume
        if (origRegister) raw.register = origRegister
      }
    })
  })

  ctx.inject(['sessions'], child => {
    child.effect(() => {
      const svc = child.sessions as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as {
        enter?: (session: { id?: unknown }) => () => void
      }
      const origEnter = raw.enter
      if (typeof origEnter === 'function') {
        raw.enter = function (this: unknown, session: { id?: unknown }) {
          const detach = Reflect.apply(origEnter, this, [session]) as () => void
          if (session?.id && typeof detach === 'function') {
            capturedSessionDetachers.set(String(session.id), detach)
          }
          return detach
        }
      }
      return () => {
        if (origEnter) raw.enter = origEnter
      }
    })
  })

  // Initialize scaffold, warm forgotten tombstones + session lineage, & kick off non-blocking initial index sync
  try {
    const bootAgentId = getDefaultAgentId()
    topology.ensureAgentScaffold(bootAgentId)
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
    const bootLineage = loadSessionLineageLedger(topology.sessionLineageFile)
    for (const [sid, entry] of Object.entries(bootLineage.sessions)) {
      if (entry.mode) sessionModes.set(sid, entry.mode)
      if (entry.agentId) sessionAgentBindings.set(sid, entry.agentId)
      if (entry.rootUserMessageId) sessionRootUserMsgIds.set(sid, entry.rootUserMessageId)
    }
    watcher.start()
    void reconcileAgentIndex(bootAgentId, false, false).catch(err =>
      reportError('memory:initial-reconcile', err),
    )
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

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') return sessionOrId
    const sessionsSvc = (ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }).get('sessions')
    const fromSessions = sessionsSvc?.get(sessionOrId as SessionId)
    if (fromSessions) return fromSessions
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    return agentsSvc?.get(sessionOrId as SessionId)?.session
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

  const recordForkLineageAndLockIfDiverged = (
    sid: string,
    session: Session,
    events: readonly SessionEvent[],
  ): void => {
    const ledger = loadSessionLineageLedger(topology.sessionLineageFile)
    for (const [knownSid, entry] of Object.entries(ledger.sessions)) {
      if (entry.rootUserMessageId && !sessionRootUserMsgIds.has(knownSid)) {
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
      ...(rootMsgId ? { rootUserMessageId: rootMsgId } : {}),
      ...(seededFork ? { isSeededFork: true } : {}),
      ...(explicitParent ? { parentSessionId: explicitParent } : {}),
    })

    if (seededFork) {
      lockSessionReadonlyOnFork(session)
      if (explicitParent) {
        lockSessionReadonlyOnFork(explicitParent)
      }
    }

    if (rootMsgId) {
      for (const [otherSid, otherRootMsgId] of sessionRootUserMsgIds.entries()) {
        if (otherSid !== sid && otherRootMsgId === rootMsgId) {
          lockSessionReadonlyOnFork(session)
          lockSessionReadonlyOnFork(otherSid)
          // Persist parent-child fork edge in `.session-lineage.json` even when parent was offline/cold (`C-P1-07`)
          const otherSeeded = Boolean(
            loadSessionLineageLedger(topology.sessionLineageFile).sessions[otherSid]?.isSeededFork,
          )
          if (seededFork && !otherSeeded) {
            upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
              parentSessionId: otherSid,
              isSeededFork: true,
            })
          } else if (!seededFork && otherSeeded) {
            upsertSessionLineageEntry(topology.sessionLineageFile, otherSid, {
              parentSessionId: sid,
              isSeededFork: true,
            })
          }
        }
      }
    }
  }

  const hydrateSessionFromLog = (session: Session): void => {
    if (hydratedSessions.has(session)) return
    hydratedSessions.add(session)
    const sid = String(session.id)
    const events = readSessionEventsSafe(session)
    const persistedEntry = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]

    let logMode: SessionMemoryMode | undefined
    let logAgentId: string | undefined

    for (const ev of events) {
      if (ev.type === 'turn/start') {
        sessionStartedCache.add(sid)
      }
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (rec.type === 'plugin:apsis-memory/session-mode' && rec.data && typeof rec.data === 'object') {
        const mode = (rec.data as { mode?: unknown }).mode
        if (mode === 'write' || mode === 'readonly' || mode === 'incognito') {
          logMode = mode
        }
      } else if (rec.type === 'plugin:apsis-memory/agent-binding' && rec.data && typeof rec.data === 'object') {
        const rawAgent = (rec.data as { agentId?: unknown }).agentId
        if (typeof rawAgent === 'string') {
          try {
            logAgentId = assertSafeAgentSlug(rawAgent)
          } catch {
            // Ignore malformed slug in historical record
          }
        }
      }
    }

    const effectiveAgentId = logAgentId ?? persistedEntry?.agentId
    if (effectiveAgentId) {
      sessionAgentBindings.set(sid, effectiveAgentId)
    }

    // Honor offline `readonly` fork downgrade persisted in `.session-lineage.json` even if cold log had `'write'`
    const effectiveMode: SessionMemoryMode | undefined =
      persistedEntry?.mode === 'readonly' && (logMode === undefined || logMode === 'write')
        ? 'readonly'
        : (logMode ?? persistedEntry?.mode)
    if (effectiveMode) {
      sessionModes.set(sid, effectiveMode)
    }

    if (effectiveAgentId || effectiveMode) {
      upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
        ...(effectiveMode ? { mode: effectiveMode } : {}),
      })
    }

    // Spec §5.3: Autonomous multi-branch fork detection from session event log
    recordForkLineageAndLockIfDiverged(sid, session, events)
  }

  const hasSessionStarted = (sessionOrId: Session | string): boolean => {
    const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    if (sessionStartedCache.has(sid)) return true
    const session = lookupLiveSession(sessionOrId)
    if (!session) return false
    hydrateSessionFromLog(session)
    if (sessionStartedCache.has(sid)) return true

    const events = readSessionEventsSafe(session)
    if (events.some(ev => ev.type === 'turn/start')) {
      sessionStartedCache.add(sid)
      return true
    }

    // Fallback for lightweight unit-test stub sessions without full `Session` event logs
    const maybeDerive = session as unknown as { deriveMessages?: () => readonly unknown[] }
    if (events.length === 0 && typeof maybeDerive.deriveMessages === 'function') {
      try {
        const derived = maybeDerive.deriveMessages()
        if (Array.isArray(derived) && derived.length > 0) {
          sessionStartedCache.add(sid)
          return true
        }
      } catch {
        // Ignore
      }
    }
    return false
  }

  const tryAppendPluginRecord = <K extends keyof import('@deepseek-ai/dsh-session').PluginRecordMap>(
    session: Session | undefined,
    type: K,
    data: import('@deepseek-ai/dsh-session').PluginRecordMap[K],
  ): void => {
    if (!session) return
    try {
      appendPluginRecord(session, type, data)
    } catch {
      // Lightweight test doubles or unentered sessions skip durable record append gracefully
    }
  }

  const resolveAgentIdForSession = (sessionOrId: Session | string): string => {
    const session = lookupLiveSession(sessionOrId)
    if (session) hydrateSessionFromLog(session)
    const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    const cached = sessionAgentBindings.get(sid)
    if (cached) return cached
    const persisted = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]?.agentId
    if (persisted) {
      sessionAgentBindings.set(sid, persisted)
      return persisted
    }
    return getDefaultAgentId()
  }

  const bindSessionToAgent = (sessionOrId: Session | string, rawAgentId: string): void => {
    const agentId = assertSafeAgentSlug(rawAgentId)
    const session = lookupLiveSession(sessionOrId)
    const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    if (hasSessionStarted(session ?? sid)) {
      throw new SessionModeLockedError(sid)
    }
    sessionAgentBindings.set(sid, agentId)
    frozenPromptCache.delete(sid)
    upsertSessionLineageEntry(topology.sessionLineageFile, sid, { agentId })
    tryAppendPluginRecord(session, 'plugin:apsis-memory/agent-binding', { agentId })
    topology.ensureAgentScaffold(agentId)
    emitChange()
  }

  const getSessionMode = (sessionOrId: Session | string): SessionMemoryMode => {
    const session = lookupLiveSession(sessionOrId)
    if (session) hydrateSessionFromLog(session)
    const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    const cached = sessionModes.get(sid)
    if (cached) return cached
    const persisted = loadSessionLineageLedger(topology.sessionLineageFile).sessions[sid]?.mode
    if (persisted) {
      sessionModes.set(sid, persisted)
      return persisted
    }
    return 'write'
  }

  const setSessionMode = (sessionOrId: Session | string, mode: SessionMemoryMode): void => {
    const session = lookupLiveSession(sessionOrId)
    const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    if (hasSessionStarted(session ?? sid)) {
      throw new SessionModeLockedError(sid)
    }
    sessionModes.set(sid, mode)
    frozenPromptCache.delete(sid)
    upsertSessionLineageEntry(topology.sessionLineageFile, sid, { mode })
    tryAppendPluginRecord(session, 'plugin:apsis-memory/session-mode', { mode, reason: 'user' })
    emitChange()
  }

  const lockSessionReadonlyOnFork = (sessionOrId: Session | string): void => {
    const session = lookupLiveSession(sessionOrId)
    const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
    const current = getSessionMode(session ?? sid)
    if (current !== 'write') return
    sessionModes.set(sid, 'readonly')
    upsertSessionLineageEntry(topology.sessionLineageFile, sid, { mode: 'readonly' })
    tryAppendPluginRecord(session, 'plugin:apsis-memory/session-mode', {
      mode: 'readonly',
      reason: 'fork_readonly',
    })
    traceLogger.record({
      kind: 'governance',
      sessionId: sid,
      action: 'fork_readonly_locked',
      outcome: 'readonly',
    })
    emitChange()
  }

  // Hydrate newly created/resumed sessions & release per-session caches on disposal (`P1-4`, `P2`)
  ctx.on('session/created', session => {
    try {
      if (session.header.origin === 'subagent') return
      hydrateSessionFromLog(session)
    } catch (err) {
      reportError('memory:session-created', err)
    }
  })

  const cleanupDisposedSession = (sid: string, session?: Session): void => {
    if (session) {
      hydratedSessions.delete(session)
    } else {
      const live = lookupLiveSession(sid)
      if (live) hydratedSessions.delete(live)
    }
    frozenPromptCache.delete(sid)
    sessionModes.delete(sid)
    sessionAgentBindings.delete(sid)
    sessionStartedCache.delete(sid)
    sessionRootUserMsgIds.delete(sid)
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
   * Lazy background handoff catch-up (moved OUT of `systemPrompt.section` `text()` per `P0-1`).
   */
  const catchUpStaleHandoffsSafe = (agentId: string, excludeSessionId: string): void => {
    try {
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
        if (sid === excludeSessionId || getSessionMode(liveAgent.session) !== 'write') continue
        if (resolveAgentIdForSession(liveAgent.session) !== agentId) continue

        const currentSeq = Number(liveAgent.session.seq ?? 0)
        const recordedSeq = knownSeqBySession.get(sid) ?? 0
        if (currentSeq <= recordedSeq) continue

        const entry = buildDeterministicSessionHandoff({
          sessionId: sid,
          messages: liveAgent.session.deriveMessages(),
          lastEventSeq: currentSeq,
        })
        if (entry) {
          handoffDoc = upsertHandoffEntry(handoffDoc, entry, 5)
          mutated = true
        }
      }

      if (mutated) {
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

  const syncSessionHandoff = (agent: Agent): void => {
    try {
      if (!readVolatile(config.enabled, true) || !isForegroundAgent(agent)) return
      if (getSessionMode(agent.session) !== 'write') return

      const sid = String(agent.session.id)
      const agentId = resolveAgentIdForSession(agent.session)
      const paths = topology.ensureAgentScaffold(agentId)
      const entry = buildDeterministicSessionHandoff({
        sessionId: sid,
        messages: agent.session.deriveMessages(),
        lastEventSeq: Number(agent.session.seq ?? 0),
      })
      if (!entry) return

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

  const isSharedGroupSession = (session: Session): boolean => {
    const origin = (session.header as { origin?: string } | undefined)?.origin
    if (origin === 'group-chat' || origin === 'group') return true
    const events = readSessionEventsSafe(session)
    return events.some(ev => {
      const rec = pluginRecordOf(ev)
      return (rec as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session'
    })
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
            if (!readVolatile(config.enabled, true) || !agent || !isForegroundAgent(agent)) {
              return ''
            }
            const sid = String(agent.session.id)
            if (getSessionMode(agent.session) === 'incognito') {
              return ''
            }
            // Spec §4.1.1: Private CORE.md & HANDOFF.md must NEVER enter a shared multi-agent group prompt!
            if (isSharedGroupSession(agent.session)) {
              return ''
            }

            const cached = frozenPromptCache.get(sid)
            if (cached !== undefined) {
              return cached
            }

            const agentId = resolveAgentIdForSession(agent.session)
            const paths = topology.ensureAgentScaffold(agentId)
            const sharedMarkdown = readVolatile(config.sharePublicFacts, true)
              ? cas.read(topology.sharedFactsFile).content
              : ''
            const coreMarkdown = cas.read(paths.coreFile).content
            const handoffDoc = parseHandoffDocument(cas.read(paths.handoffFile).content)
            const soloAwaySummary = readVolatile(config.enableAwaySoloSummary, true)
              ? buildSoloAwayMicroSummary(cas.read(paths.itemFiles.experiences).content)
              : null

            const built = buildFrozenMemoryPromptSection({
              sharedFactsMarkdown: sharedMarkdown,
              coreMarkdown,
              handoffDoc,
              currentSessionId: sid,
              soloAwaySummary,
              maxCoreLines: 200,
              maxSharedItems: 80,
            })

            frozenPromptCache.set(sid, built)
            return built
          } catch (err) {
            reportError('memory:system-prompt', err)
            return ''
          }
        },
      }),
    )
  })

  const redactPurgedRecallsAcrossLiveSessions = (
    position?: { readonly turn?: number; readonly step?: number },
  ): void => {
    if (purgedItemIds.size === 0) return
    const sessionsSvc = (
      ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }
    ).get('sessions')
    if (sessionsSvc) {
      for (const s of sessionsSvc.list()) {
        redactPurgedRecallNodesOnSession(s, purgedItemIds, position)
      }
    }
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get(
      'agents',
    )
    if (agentsSvc) {
      for (const a of agentsSvc.list()) {
        if (a?.session) {
          redactPurgedRecallNodesOnSession(a.session, purgedItemIds, position)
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

      // Redact any purged/forgotten historical recall nodes on the live Session surface BEFORE `AgentLoop.buildRequest` freezes `options` (`C-P1-02`)!
      if (purgedItemIds.size > 0) {
        redactPurgedRecallNodesOnSession(payload.agent.session, purgedItemIds, {
          turn: payload.turn,
          step: payload.step,
        })
      }

      const sid = String(payload.agent.session.id)
      // Once the first step enters, this session's memory mode is permanently locked!
      sessionStartedCache.add(sid)

      if (!readVolatile(config.enabled, true)) {
        return decision
      }

      const mode = getSessionMode(payload.agent.session)
      if (mode === 'incognito') {
        return decision
      }

      const agentId = resolveAgentIdForSession(payload.agent.session)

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

      const worker = getWorkerForAgent(agentId)
      const outcome = await worker.searchHybrid({
        query: queryText,
        includeShared: readVolatile(config.sharePublicFacts, true),
        limit: readVolatile(config.maxRecalledItems, 3),
        maxTokens: 600,
        knownVocatives: getKnownVocativeList(),
        allowDownloadWait: false,
        timeoutMs: readVolatile(config.recallTimeoutMs, 800),
      })

      const recallOutcomeLabel = outcome.timedOut
        ? 'timeout'
        : outcome.shortCircuitedGreeting
          ? 'greeting_shortcircuit'
          : outcome.hits.length > 0
            ? 'hit'
            : 'gated_out'

      traceLogger.record({
        kind: 'recall',
        agentId,
        sessionId: sid,
        action: 'pre_step',
        outcome: recallOutcomeLabel,
        queryPreview: queryText,
        elapsedMs: outcome.elapsedMs,
        details: {
          mode,
          turn: payload.turn,
          step: payload.step,
          hitCount: outcome.hits.length,
          hits: outcome.hits.map(h => ({
            itemId: h.itemId,
            score: h.score,
            channel: h.channel,
            category: h.category,
          })),
          ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
        },
      })

      if (outcome.hits.length === 0) {
        return decision
      }

      const isGroup = isSharedGroupSession(payload.agent.session)
      const recallMsg = buildMemoryRecallUserMessage({
        agentId,
        hits: outcome.hits,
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
  ctx.on('llm/stream', (options, next) => {
    try {
      if (Array.isArray(options.messages) && !Object.isFrozen(options)) {
        if ((options as { purpose?: string }).purpose === 'compaction') {
          options.messages = options.messages.filter(
            msg =>
              !(
                msg.role === 'user' &&
                (msg.source as { kind?: string } | undefined)?.kind === 'apsis:memory-recall'
              ),
          )
        } else if (purgedItemIds.size > 0) {
          options.messages = filterPurgedItemsFromRecallMessages(options.messages, purgedItemIds)
        }
      }
    } catch (err) {
      reportError('memory:compaction-filter', err)
    }
    return next()
  })

  // 4. Track `turn/start` lock, Autonomous Fork/Replacement Governance & Zero-Cost Compaction Summary Reuse (`Spec §4.2 & §5.3`)
  ctx.on('session/event', (session, event) => {
    try {
      if (session.header.origin === 'subagent') return
      const sid = String(session.id)

      if (event.type === 'turn/start') {
        sessionStartedCache.add(sid)
        return
      }

      if (isBranchingPluginEvent(event)) {
        lockSessionReadonlyOnFork(session)
        return
      }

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
        const ledger = upsertSessionLineageEntry(topology.sessionLineageFile, sid, {
          rootUserMessageId: msgId,
        })
        for (const [knownSid, entry] of Object.entries(ledger.sessions)) {
          if (entry.rootUserMessageId) {
            sessionRootUserMsgIds.set(knownSid, entry.rootUserMessageId)
          }
        }
        for (const [otherSid, otherMsgId] of sessionRootUserMsgIds.entries()) {
          if (otherSid !== sid && otherMsgId === msgId) {
            lockSessionReadonlyOnFork(session)
            lockSessionReadonlyOnFork(otherSid)
          }
        }
      }

      if (!readVolatile(config.enabled, true)) return
      if (getSessionMode(session) !== 'write') return

      // Spec §5.3: Linear trailing turn replacement (`ReplacementSurfaceEvent`) deterministically invalidates replaced `src` items!
      if (isUserConversationReplacementEvent(event)) {
        const events = readSessionEventsSafe(session)
        const parsedRep = extractReplacedTurnsFromLog(events, event)
        if (parsedRep && parsedRep.replacedTurnNumbers.length > 0) {
          const agentId = resolveAgentIdForSession(session)
          frozenPromptCache.delete(sid)
          void reconcileSessionTurnReplacement({
            sessionId: sid,
            agentId,
            replacedTurnNumbers: parsedRep.replacedTurnNumbers,
            rewindDreamSeqTo: Math.max(0, parsedRep.startSeq - 1),
          }).catch(err => reportError('memory:replacement-reconcile', err))
        }
        return
      }

      if (event.type !== 'compaction/summary') return

      const data = event.data as {
        summary?: readonly ContentBlock[]
        shadowedSeqs?: readonly number[]
      }
      if (!data.summary || data.summary.length === 0) return

      const agentId = resolveAgentIdForSession(session)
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

  const idleDreamTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const collectDreamSessionsForAgent = (agentId: string): DreamSessionInput[] => {
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (!agentsSvc) return []

    const collected: DreamSessionInput[] = []
    for (const liveAgent of agentsSvc.list()) {
      if (!isForegroundAgent(liveAgent)) continue
      if (getSessionMode(liveAgent.session) !== 'write') continue
      if (resolveAgentIdForSession(liveAgent.session) !== agentId) continue

      const sid = String(liveAgent.session.id)
      const currentSeq = Number(liveAgent.session.seq ?? 0)
      if (currentSeq <= 0) continue

      const events = readSessionEventsSafe(liveAgent.session)
      const compactedSummaries: string[] = []
      for (const ev of events) {
        if (ev.type === 'compaction/summary' && ev.data && typeof ev.data === 'object') {
          const blocks = (ev.data as { summary?: readonly ContentBlock[] }).summary
          if (Array.isArray(blocks)) {
            const text = blocks
              .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
              .map(b => b.text)
              .join('\n')
              .trim()
            if (text) compactedSummaries.push(text)
          }
        }
      }

      collected.push({
        sessionId: sid,
        currentSeq,
        events,
        messages: liveAgent.session.deriveMessages(),
        ...(compactedSummaries.length > 0 ? { compactedSummaries } : {}),
      })
    }
    return collected
  }

  const resolveAgentPrimaryModelFallback = (agentId: string): ModelRouteConfig | null => {
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (agentsSvc) {
      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        if (resolveAgentIdForSession(liveAgent.session) !== agentId) continue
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

  const runDreaming: ApsisMemoryService['runDreaming'] = async opts => {
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const coreInfra = getCoreInfra()
    const sessions = opts?.sessions ?? collectDreamSessionsForAgent(agentId)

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
        ...(call.signal ? { signal: call.signal } : {}),
      })
      return {
        text: res.text,
        ...(res.usage?.totalTokens === undefined ? {} : { totalTokens: res.usage.totalTokens }),
      }
    }

    const invokeFn = opts?.customInvokeLlm ?? defaultInvokeLlm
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
      const st = ensureAgentState(agentId)
      st.dreaming = {
        state: 'running',
        progress: { done: 0, total: sessions.length, phase: 'starting' },
      }
      bumpAgentRevision(agentId)
      emitChange()

      const dreamStartMs = performance.now()
      try {
        const res = await runIncrementalDreaming({
          agentId,
          topology,
          cas,
          sessions,
          invokeLlm: invokeFn,
          selfCognitionModel: selfModelCfg,
          agentPrimaryModel: primaryRoute,
          ...(opts?.agentPersonaPrompt ? { agentPersonaPrompt: opts.agentPersonaPrompt } : {}),
          sharePublicFacts: readVolatile(config.sharePublicFacts, true),
          journalRolloverHour: readVolatile(config.journalRolloverHour, 4),
          maxSessionsPerRun: opts?.maxSessionsPerRun ?? (config.maxDreamSessionsPerRun ?? 3),
          maxTokensPerRun: opts?.maxTokensPerRun ?? (config.maxDreamTokensPerRun ?? 24_000),
          archiveInvalidatedAfterDays: readVolatile(config.archiveInvalidatedAfterDays, 30),
          ...(signal ? { signal } : {}),
          ...(commitSync ? { commitSync } : {}),
          onProgress(done, total, phase) {
            st.dreaming = {
              state: 'running',
              progress: { done, total, phase },
            }
            emitChange()
          },
        })

        // Refresh FTS5 + Vector index immediately after atomic disk commit!
        await reconcileAgentIndex(agentId, false, true)
        frozenPromptCache.clear()

        traceLogger.record({
          kind: 'dreaming',
          agentId,
          action: 'run_dreaming',
          outcome: res.stoppedByTokenBudget ? 'stopped_by_budget' : 'completed',
          elapsedMs: performance.now() - dreamStartMs,
          details: {
            candidateSessionIds: sessions.map(s => s.sessionId),
            processedSessions: res.processedSessions,
            skippedSecondaryOnlySessions: res.skippedSecondaryOnlySessions,
            addedCount: res.addedCount,
            supersededCount: res.supersededCount,
            proofIncrementedCount: res.proofIncrementedCount,
            promotedCount: res.promotedCount,
            journalAppendedCount: res.journalAppendedCount,
            growthProposalsCount: res.growthProposalsCount,
            blockedByTombstoneCount: res.blockedByTombstoneCount,
            consumedTokens: res.consumedTokens,
          },
        })

        const doneSt = bumpAgentRevision(agentId)
        doneSt.dreaming = {
          state: 'idle',
          lastCompletedAt: Date.now(),
          processedSessions: res.processedSessions,
        }
        emitChange()
        return res
      } catch (err) {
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
          ...(st.dreaming.lastCompletedAt === undefined
            ? {}
            : { lastCompletedAt: st.dreaming.lastCompletedAt }),
        }
        emitChange()
        throw err
      }
    }

    if (coreInfra) {
      const st = bumpAgentRevision(agentId)
      st.dreaming = { state: 'queued' }
      emitChange()

      const handle = coreInfra.enqueueTask({
        kind: 'memory:dreaming',
        label: `Dreaming consolidation for ${agentId}`,
        scopeKey: `agent:${agentId}`,
        priority: 'low',
        preemptible: true,
        async run(taskCtx) {
          return executeCore(taskCtx.signal, fn => taskCtx.commit(fn))
        },
      })
      attachTaskErrorReporter('memory:dreaming', handle.result)
      return handle.result
    }

    return executeCore()
  }

  const scheduleIdleDreaming = (agentId: string): void => {
    if (!readVolatile(config.autoDreamOnIdle, true)) return
    const coreInfra = getCoreInfra()
    if (!coreInfra || !coreInfra.resolveModelSlot('organizer')) return

    const prev = idleDreamTimers.get(agentId)
    if (prev !== undefined) clearTimeout(prev)

    const timer = setTimeout(() => {
      idleDreamTimers.delete(agentId)
      if (disposed) return
      void runDreaming({ agentId }).catch(() => {
        // Handled via attachTaskErrorReporter
      })
    }, 30_000)
    timer.unref?.()
    idleDreamTimers.set(agentId, timer)
  }

  // 5. Turn-End Handoff Refresh + Idle Dreaming Schedule (via `@apsis-ai/core-infra` background scheduler)
  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      if (!readVolatile(config.enabled, true) || !isForegroundAgent(agent)) return
      if (getSessionMode(agent.session) !== 'write') return

      const sid = String(agent.session.id)
      const agentId = resolveAgentIdForSession(agent.session)
      const coreInfra = getCoreInfra()
      if (coreInfra) {
        const handle = coreInfra.enqueueTask({
          kind: 'memory:handoff',
          label: `Refresh HANDOFF.md for session ${sid.slice(0, 8)}`,
          scopeKey: `agent:${agentId}`,
          priority: 'high',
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
    if (sessionId) {
      const mode = getSessionMode(sessionId)
      if (mode !== 'write') {
        throw new SessionMemoryPermissionError(sessionId, mode, 'write')
      }
    }

    const clean = text.trim()
    if (!clean) throw new Error('Note text cannot be empty.')
    const agentId = assertSafeAgentSlug(rawAgentId ?? (sessionId ? resolveAgentIdForSession(sessionId) : getDefaultAgentId()))
    const paths = topology.ensureAgentScaffold(agentId)
    const today = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const srcTag = sessionId ? `s_${sessionId}` : 'manual'
    const itemId = generateDeterministicItemId(`${srcTag}:${String(Date.now())}:${clean}`)

    const curNotes = cas.read(paths.quickNotesFile)
    cas.write(
      paths.quickNotesFile,
      `${curNotes.content.trimEnd()}\n- [${today}] ${clean}\n`,
      curNotes.exists ? curNotes.sha256 : null,
    )

    const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
    const nextFacts = appendAtomicItems(parseAtomicDocument(curFacts.content), [
      {
        id: itemId,
        text: clean,
        src: [srcTag],
        since: today,
      },
    ])
    cas.write(
      paths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(nextFacts),
      curFacts.exists ? curFacts.sha256 : null,
    )

    await reconcileAgentIndex(agentId, false, false)
    return { itemId }
  }

  // --- Step 2B-2 Governance, Cascade Deletion, Tombstones & Growth Card Implementations ---

  const reconcileSessionTurnReplacement: ApsisMemoryService['reconcileSessionTurnReplacement'] =
    async opts => {
      const cleanSid = opts.sessionId.replace(/^s_/, '')
      const agentId = assertSafeAgentSlug(
        opts.agentId ?? sessionAgentBindings.get(cleanSid) ?? getDefaultAgentId(),
      )
      const coreInfra = getCoreInfra()
      // Bump generation immediately so any in-flight Dreaming reading pre-replacement turns aborts at commit!
      coreInfra?.bumpGeneration(`agent:${agentId}`)

      const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
      const sharePublicFacts = readVolatile(config.sharePublicFacts, true)

      const runSync = (): LinearTurnReplacementResult =>
        executeLinearTurnReplacementSync({
          agentId,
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
          scopeKey: `agent:${agentId}`,
          priority: 'high',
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
      return res
    }

  const deleteSessionCascade: ApsisMemoryService['deleteSessionCascade'] = async (
    rawSessionId,
    opts,
  ) => {
    const cleanSid = rawSessionId.trim().replace(/^s_/, '')
    if (!cleanSid) {
      throw new Error('[apsis-memory] Session ID cannot be empty.')
    }

    const liveTarget = lookupLiveSession(cleanSid)
    if (liveTarget) {
      hydrateSessionFromLog(liveTarget)
    }

    const lineageLedger = loadSessionLineageLedger(topology.sessionLineageFile)
    const persistedBoundAgent =
      sessionAgentBindings.get(cleanSid) ?? lineageLedger.sessions[cleanSid]?.agentId

    if (opts?.agentId !== undefined && persistedBoundAgent !== undefined) {
      const requestedSlug = assertSafeAgentSlug(opts.agentId)
      if (requestedSlug !== persistedBoundAgent) {
        throw new Error(
          `[apsis-memory] Session "${cleanSid}" is bound to agent "${persistedBoundAgent}", not "${requestedSlug}".`,
        )
      }
    }

    const agentId = assertSafeAgentSlug(
      opts?.agentId ?? persistedBoundAgent ?? getDefaultAgentId(),
    )
    const coreInfra = getCoreInfra()

    // STEP 1A (`Spec §5.4.2`): IMMEDIATELY bump generation BEFORE any `await` so in-flight Dreaming
    // tasks that may have read this session are guaranteed to throw `StaleGenerationError` at `commit()`!
    let generationAfterBump: number | null = null
    const allKnownBeforeDelete = new Set<string>([agentId, ...getAllKnownAgentIds()])
    for (const entry of Object.values(lineageLedger.sessions)) {
      if (entry.agentId) allKnownBeforeDelete.add(entry.agentId)
    }
    if (coreInfra) {
      generationAfterBump = coreInfra.bumpGeneration(`agent:${agentId}`)
      for (const otherId of allKnownBeforeDelete) {
        if (otherId !== agentId) {
          coreInfra.bumpGeneration(`agent:${otherId}`)
        }
      }
    }

    // STEP 1B: Collect live & persisted session headers + lineage edges to find forked/subagent child sessions (`C-P1-07`)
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
              stat(
                id: SessionId,
              ): Promise<{ location?: { kind: string; path: string } } | undefined>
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
    if (sessionsSvc) {
      for (const s of sessionsSvc.list()) {
        if (s.header) knownHeaders.push(s.header)
        const evs = readSessionEventsSafe(s)
        const rMsg = extractRootUserMessageId(evs)
        if (rMsg) sessionRootUserMsgIds.set(String(s.id), rMsg)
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

    // Also inspect cold persisted observation of `cleanSid` if its `agentId` or `rootUserMessageId` wasn't cached yet
    let coldObservedAgentId: string | undefined
    if (sessionQuerySvc?.observeSession && !sessionRootUserMsgIds.has(cleanSid)) {
      try {
        const obs = await sessionQuerySvc.observeSession(cleanSid as SessionId)
        try {
          const rMsg = extractRootUserMessageId(obs.events)
          if (rMsg) sessionRootUserMsgIds.set(cleanSid, rMsg)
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

    const resolvedPrimaryAgentId =
      opts?.agentId !== undefined
        ? agentId
        : (persistedBoundAgent ?? coldObservedAgentId ?? agentId)

    const cascadedSessionIds = collectCascadedSessionIds(cleanSid, knownHeaders, {
      ledger: lineageLedger,
      rootUserMessageIdBySession: sessionRootUserMsgIds,
    })

    // Purge live Agent/Session handles, physical JSONL logs, and reconcile `session-query-sqlite` FTS rows (`C-P1-01`)
    const purgedPersistedSessionLogs = await purgeHostSessionArtifactsAsync({
      sessionIds: cascadedSessionIds,
      ...(sessionsSvc ? { sessionsSvc } : {}),
      ...(agentsSvc ? { agentsSvc } : {}),
      ...(persistenceSvc ? { persistenceSvc } : {}),
      ...(sessionQuerySvc ? { sessionQuerySvc } : {}),
      async disposeLiveSession(sidToDispose) {
        const fn = registeredSessionDisposers.get(sidToDispose)
        if (fn) {
          registeredSessionDisposers.delete(sidToDispose)
          await fn()
        }
        const detachFn = capturedSessionDetachers.get(sidToDispose)
        if (detachFn) {
          capturedSessionDetachers.delete(sidToDispose)
          detachFn()
        }
      },
    })

    // Determine all Agent partitions touched by `cascadedSessionIds` (`C-P1-06`)
    const affectedAgentIds = new Set<string>([resolvedPrimaryAgentId])
    for (const sid of cascadedSessionIds) {
      const bound = sessionAgentBindings.get(sid) ?? lineageLedger.sessions[sid]?.agentId
      if (bound) affectedAgentIds.add(bound)
      cleanupDisposedSession(sid)
    }
    removeSessionsFromLineageLedger(topology.sessionLineageFile, cascadedSessionIds)
    frozenPromptCache.clear()

    // STEP 2: Deterministic plain-text cascade + derived synthesis page regeneration + baseline sync
    const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const sharePublicFacts = readVolatile(config.sharePublicFacts, true)

    let primaryCascadeRes: ReturnType<typeof executeSessionMemoryCascadeSync> | null = null
    for (const targetAgent of affectedAgentIds) {
      const runCascadeCommit = () =>
        executeSessionMemoryCascadeSync({
          agentId: targetAgent,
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
            scopeKey: `agent:${targetAgent}`,
            priority: 'high',
            preemptible: false,
            async run(taskCtx) {
              return taskCtx.commit(runCascadeCommit)
            },
          }).result
        : runCascadeCommit()

      for (const delId of resForAgent.deletedItemIds) {
        purgedItemIds.add(delId)
      }
      if (targetAgent === resolvedPrimaryAgentId) {
        primaryCascadeRes = resForAgent
      }
    }

    redactPurgedRecallsAcrossLiveSessions()
    traceLogger.scrubSessions(cascadedSessionIds)
    traceLogger.record({
      kind: 'governance',
      agentId: resolvedPrimaryAgentId,
      action: 'delete_session_cascade',
      outcome: 'purged',
      details: {
        cascadedCount: cascadedSessionIds.length,
        deletedItemCount: primaryCascadeRes!.deletedItemIds.length,
        prunedMultiSourceCount: primaryCascadeRes!.prunedMultiSourceItemIds.length,
        purgedPersistedSessionLogs,
      },
    })
    const cascadeRes = primaryCascadeRes!

    const toReconcile = new Set<string>([
      ...affectedAgentIds,
      ...(sharePublicFacts ? getAllKnownAgentIds() : []),
    ])
    for (const idToRec of toReconcile) {
      await reconcileAgentIndex(idToRec, true, false)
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
  }

  const forgetItem: ApsisMemoryService['forgetItem'] = async (itemId, opts) => {
    if (opts?.sessionId) {
      const mode = getSessionMode(opts.sessionId)
      if (mode !== 'write') {
        throw new SessionMemoryPermissionError(opts.sessionId, mode, 'write')
      }
    }

    const agentId = assertSafeAgentSlug(
      opts?.agentId ?? (opts?.sessionId ? resolveAgentIdForSession(opts.sessionId) : getDefaultAgentId()),
    )
    const sharePublicFacts = readVolatile(config.sharePublicFacts, true)
    const coreInfra = getCoreInfra()
    // Fence any concurrent Dreaming run across primary & shared Agents so stale extractions cannot commit (`C-P1-03`)
    if (coreInfra) {
      coreInfra.bumpGeneration(`agent:${agentId}`)
      if (sharePublicFacts) {
        for (const otherId of getAllKnownAgentIds()) {
          if (otherId !== agentId) {
            coreInfra.bumpGeneration(`agent:${otherId}`)
          }
        }
      }
    }

    const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))

    const runForgetCommit = (): ForgetItemResult =>
      executeExplicitForgetItemSync({
        agentId,
        itemId,
        ...(opts?.reason ? { reason: opts.reason } : {}),
        topology,
        cas,
        sharePublicFacts,
        todayDate,
      })

    const res = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:forget-item',
          label: `Forget memory item ${itemId}`,
          scopeKey: `agent:${agentId}`,
          priority: 'high',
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
      // When forgetting a shared fact (`shared/facts.md`), immediately refresh all other Agents' indexes too (`C-P1-03`)!
      if (res.removedFromRelPath === 'shared/facts.md') {
        for (const otherId of getAllKnownAgentIds()) {
          if (otherId !== agentId) {
            await reconcileAgentIndex(otherId, true, false)
          }
        }
      }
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

  const archiveExpiredItems: ApsisMemoryService['archiveExpiredItems'] = async opts => {
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const todayDate =
      opts?.todayDate ?? computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const archiveAfterDays =
      opts?.archiveAfterDays ?? readVolatile(config.archiveInvalidatedAfterDays, 30)
    const coreInfra = getCoreInfra()

    const runArchive = (): ArchiveExpiredItemsResult =>
      archiveExpiredInvalidatedItemsSync({
        agentId,
        topology,
        cas,
        todayDate,
        archiveAfterDays,
      })

    const res = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:archive-expired',
          label: `Archive expired invalidated items for ${agentId}`,
          scopeKey: `agent:${agentId}`,
          priority: 'low',
          preemptible: true,
          async run(taskCtx) {
            return taskCtx.commit(runArchive)
          },
        }).result
      : runArchive()

    if (res.archivedCount > 0) {
      await reconcileAgentIndex(agentId, true, false)
      emitChange()
    }
    return res
  }

  const wipeExternalSqliteIndex: ApsisMemoryService['wipeExternalSqliteIndex'] = async rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const worker = getWorkerForAgent(agentId)
    await worker.resetAndWipeSqliteIndex()
    bumpAgentRevision(agentId)
    emitChange()
  }

  const listGrowthProposals: ApsisMemoryService['listGrowthProposals'] = rawAgentId => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.ensureAgentScaffold(agentId)
    return parseGrowthProposalRecords(cas.read(paths.growthProposalsFile).content)
  }

  const proposeUserGrowthDraft: ApsisMemoryService['proposeUserGrowthDraft'] = opts => {
    if (opts.sessionId) {
      const mode = getSessionMode(opts.sessionId)
      if (mode !== 'write') {
        throw new SessionMemoryPermissionError(opts.sessionId, mode, 'write')
      }
    }
    const agentId = assertSafeAgentSlug(
      opts.agentId ?? (opts.sessionId ? resolveAgentIdForSession(opts.sessionId) : getDefaultAgentId()),
    )
    const paths = topology.ensureAgentScaffold(agentId)
    const created = createUserGrowthDraft({
      paths,
      cas,
      title: opts.title,
      ...(opts.summary ? { summary: opts.summary } : {}),
      proposedContent: opts.proposedContent,
      ...(opts.targetRelPath ? { targetRelPath: opts.targetRelPath } : {}),
    })
    bumpAgentRevision(agentId)
    emitChange()
    return created
  }

  const evaluateGrowthProposalByAgent: ApsisMemoryService['evaluateGrowthProposalByAgent'] = async (
    proposalId,
    opts,
  ) => {
    const agentId = assertSafeAgentSlug(opts?.agentId ?? getDefaultAgentId())
    const paths = topology.ensureAgentScaffold(agentId)

    let evaluation = opts?.explicitEvaluation
    if (!evaluation) {
      const allProps = parseGrowthProposalRecords(cas.read(paths.growthProposalsFile).content)
      const target = allProps.find(p => p.id === proposalId)
      if (!target) {
        throw new Error(`[apsis-memory] Growth proposal "${proposalId}" not found.`)
      }

      const selfMarkdown = cas.read(paths.selfCognitionFile).content.slice(0, 2000)
      const coreMarkdown = cas.read(paths.coreFile).content.slice(0, 2000)
      const personaHeader = opts?.agentPersonaPrompt?.trim()
        ? `Persona Identity Reference:\n${opts.agentPersonaPrompt.trim().slice(0, 1500)}\n\n`
        : ''

      const systemPrompt = `${personaHeader}You are evaluating a proposed persona/style growth update drafted by your user partner.
Read your current self-cognition and core memory, reflect genuinely from your own perspective, and output ONLY valid JSON:
{
  "decision": "approve" | "suggest_revision" | "decline",
  "feedback": "Your candid first-person feedback in the same language as the draft",
  "revisedContent": "Optional counter-wording if decision is suggest_revision"
}`

      const userPrompt = [
        `<current-self-cognition>\n${selfMarkdown}\n</current-self-cognition>`,
        `<current-core-memory>\n${coreMarkdown}\n</current-core-memory>`,
        `<user-growth-draft title="${target.title}">`,
        target.proposedContent ?? target.summary,
        `</user-growth-draft>`,
      ].join('\n\n')

      const selfModelCfg = readVolatile<SelfModelSelectionRef>(config.selfCognitionModel, {
        mode: 'follow_agent_primary',
        provider: '',
        model: '',
      })
      const explicitRoute =
        selfModelCfg.mode === 'custom' && selfModelCfg.provider.trim() && selfModelCfg.model.trim()
          ? { provider: selfModelCfg.provider.trim(), model: selfModelCfg.model.trim() }
          : resolveAgentPrimaryModelFallback(agentId) ?? undefined

      if (opts?.customInvokeLlm) {
        const out = await opts.customInvokeLlm({
          category: 'memory:self-cognition',
          role: 'self_cognition',
          ...(explicitRoute ? { explicitRoute } : {}),
          system: systemPrompt,
          prompt: userPrompt,
        })
        evaluation = parseAgentGrowthEvaluationJson(out.text)
      } else {
        const coreInfra = getCoreInfra()
        if (!coreInfra) {
          throw new Error(
            '[apsis-memory] `@apsis-ai/core-infra` or `customInvokeLlm` is required for Agent growth evaluation.',
          )
        }
        const out = await coreInfra.invokeAuxiliaryModel({
          category: 'memory:self-cognition',
          slot: explicitRoute ?? 'organizer',
          scopeKey: `agent:${agentId}`,
          system: systemPrompt,
          prompt: userPrompt,
          temperature: 0.25,
        })
        evaluation = parseAgentGrowthEvaluationJson(out.text)
      }
    }

    const updated = applyAgentEvaluationToProposal({
      paths,
      cas,
      proposalId,
      evaluation,
    })
    bumpAgentRevision(agentId)
    emitChange()
    return updated
  }

  const reviewGrowthProposal: ApsisMemoryService['reviewGrowthProposal'] = async (
    proposalId,
    opts,
  ) => {
    if (opts.sessionId) {
      const mode = getSessionMode(opts.sessionId)
      if (mode !== 'write') {
        throw new SessionMemoryPermissionError(opts.sessionId, mode, 'write')
      }
    }
    const agentId = assertSafeAgentSlug(
      opts.agentId ?? (opts.sessionId ? resolveAgentIdForSession(opts.sessionId) : getDefaultAgentId()),
    )
    const paths = topology.ensureAgentScaffold(agentId)
    const coreInfra = getCoreInfra()

    const runReview = (): ReviewGrowthProposalResult =>
      reviewAndApplyGrowthProposal({
        paths,
        cas,
        proposalId,
        actor: opts.actor,
        decision: opts.decision,
        ...(opts.feedback ? { feedback: opts.feedback } : {}),
        ...(opts.explicitPersonaFilePath
          ? { explicitPersonaFilePath: opts.explicitPersonaFilePath }
          : {}),
      })

    const res = coreInfra
      ? await coreInfra.enqueueTask({
          kind: 'memory:review-growth-proposal',
          label: `Review growth proposal ${proposalId}`,
          scopeKey: `agent:${agentId}`,
          priority: 'high',
          preemptible: false,
          async run(taskCtx) {
            return taskCtx.commit(runReview)
          },
        }).result
      : runReview()

    if (res.applied) {
      frozenPromptCache.clear()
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
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.ensureAgentScaffold(agentId)
    const restored = rollbackPersonaToVersion({
      paths,
      cas,
      versionId,
    })
    frozenPromptCache.clear()
    await reconcileAgentIndex(agentId, false, false)
    bumpAgentRevision(agentId)
    emitChange()
    return restored
  }

  // 6. Register `/memory` Slash Command with strict `readonly` / `incognito` & blank-lock enforcement (`P1-4`)
  ctx.inject(['commands'], child => {
    child.effect(() =>
      child.commands.register({
        definitionId: '@apsis-ai/memory:memory' as NonNullable<CommandDefinition['definitionId']>,
        name: 'memory',
        description:
          'Inspect, search, note, forget, govern, or select blank-session memory mode (/memory status|search|note|forget|delete-session|proposals|handoff|dream|mode|rebuild)',
        input: {
          hint: '[status | search <q> | note <text> | forget <itemId> [reason] | delete-session <sid> | proposals | handoff | dream | mode <write|readonly|incognito> | rebuild]',
        },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id)
          const agentId = resolveAgentIdForSession(agent.session)
          const mode = getSessionMode(agent.session)
          const locked = hasSessionStarted(agent.session)

          if (!trimmed || trimmed === 'status') {
            if (mode === 'incognito') {
              return {
                kind: 'success',
                text: `[Apsis Memory · agent=${agentId} · mode=incognito (${locked ? 'locked' : 'blank'})] Memory read and write are strictly isolated in incognito mode.`,
              }
            }
            const stats = await reconcileAgentIndex(agentId, false, false)
            const conflictHint =
              conflictFiles.length > 0 ? `\nConflicts isolated: ${conflictFiles.join(', ')}` : ''
            return {
              kind: 'success',
              text: `[Apsis Memory · agent=${agentId} · mode=${mode} (${locked ? 'locked' : 'blank'})] Active items: ${String(stats.activeItemCount)}, Shared facts: ${String(stats.sharedFactCount)}, Invalidated: ${String(stats.invalidatedItemCount)}, Indexed files: ${String(stats.indexedFileCount)}.${conflictHint}`,
            }
          }

          if (trimmed.startsWith('mode ')) {
            const nextMode = trimmed.slice(5).trim() as SessionMemoryMode
            if (nextMode !== 'write' && nextMode !== 'readonly' && nextMode !== 'incognito') {
              return { kind: 'error', text: 'Usage: /memory mode <write|readonly|incognito>' }
            }
            try {
              setSessionMode(agent.session, nextMode)
              return {
                kind: 'success',
                text: `Session memory mode set to "${nextMode}" (will lock once the first message is sent).`,
              }
            } catch (err) {
              if (err instanceof SessionModeLockedError) {
                return {
                  kind: 'error',
                  text: `Session has already started (current mode: "${mode}"). Memory mode cannot be changed mid-session; please open a new session.`,
                }
              }
              throw err
            }
          }

          if (mode === 'incognito') {
            return {
              kind: 'error',
              text: 'This session is in "incognito" memory mode; all memory reads and writes are disabled.',
            }
          }

          if (trimmed === 'rebuild') {
            if (mode === 'write') {
              await flushQuietMaintenance(agentId)
            }
            const stats = await reconcileAgentIndex(agentId, true, mode === 'write')
            return {
              kind: 'success',
              text: `Rebuilt external SQLite index for "${agentId}": ${String(stats.activeItemCount)} active items indexed.`,
            }
          }

          if (trimmed === 'handoff') {
            const paths = topology.forAgent(agentId)
            const doc = parseHandoffDocument(cas.read(paths.handoffFile).content)
            if (doc.entries.length === 0) {
              return { kind: 'success', text: 'HANDOFF.md currently has no recorded sessions.' }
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
                text: `This session is in "${mode}" memory mode; Dreaming consolidation is disabled.`,
              }
            }
            const dreamRes = await runDreaming({ agentId })
            return {
              kind: 'success',
              text: `[Dreaming · ${agentId}] Processed ${String(dreamRes.processedSessions)} session(s): +${String(dreamRes.addedCount)} items, ${String(dreamRes.supersededCount)} superseded, ${String(dreamRes.proofIncrementedCount)} proof updates (${String(dreamRes.promotedCount)} promoted), ${String(dreamRes.journalAppendedCount)} journal blocks.`,
            }
          }

          if (trimmed.startsWith('search ')) {
            const q = trimmed.slice(7).trim()
            const res = await getWorkerForAgent(agentId).searchHybrid({
              query: q,
              includeShared: readVolatile(config.sharePublicFacts, true),
              limit: 5,
              knownVocatives: getKnownVocativeList(),
            })
            if (res.hits.length === 0) {
              return { kind: 'success', text: `No memory items matched "${q}".` }
            }
            return {
              kind: 'success',
              text: res.hits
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
                text: `This session is in "${mode}" memory mode; writing notes is disabled.`,
              }
            }
            const noteBody = trimmed.slice(5).trim()
            if (!noteBody) return { kind: 'error', text: 'Usage: /memory note <text>' }
            const { itemId } = await addQuickNote(noteBody, agentId, sid)
            return { kind: 'success', text: `Saved atomic memory item ${itemId} to facts_and_prefs.md & inbox.` }
          }

          if (trimmed.startsWith('forget ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: `This session is in "${mode}" memory mode; forgetting items is disabled.`,
              }
            }
            const rest = trimmed.slice(7).trim()
            const spaceIdx = rest.indexOf(' ')
            const targetItemId = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx).trim()
            const reason = spaceIdx === -1 ? undefined : rest.slice(spaceIdx + 1).trim()
            if (!targetItemId) {
              return { kind: 'error', text: 'Usage: /memory forget <itemId> [reason]' }
            }
            const fRes = await forgetItem(targetItemId, {
              agentId,
              sessionId: sid,
              ...(reason ? { reason } : {}),
            })
            if (!fRes.found) {
              return { kind: 'error', text: `Memory item "${targetItemId}" not found.` }
            }
            return {
              kind: 'success',
              text: `Explicitly forgot item ${fRes.itemId} -> tombstone ${fRes.tombstoneId ?? ''} recorded in .forgotten.jsonl.`,
            }
          }

          if (trimmed.startsWith('delete-session ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: `This session is in "${mode}" memory mode; session deletion cascade is disabled.`,
              }
            }
            const targetSid = trimmed.slice('delete-session '.length).trim()
            if (!targetSid) {
              return { kind: 'error', text: 'Usage: /memory delete-session <sessionId>' }
            }
            const delRes = await deleteSessionCascade(targetSid)
            return {
              kind: 'success',
              text: `[Session Cascade · ${delRes.sessionId}] Deleted ${String(delRes.deletedItemIds.length)} item(s), pruned ${String(delRes.prunedMultiSourceItemIds.length)} multi-source item(s), stripped ${String(delRes.strippedJournalParagraphs)} journal paragraph(s).`,
            }
          }

          if (trimmed === 'proposals') {
            const props = listGrowthProposals(agentId)
            if (props.length === 0) {
              return { kind: 'success', text: 'No growth proposals recorded.' }
            }
            return {
              kind: 'success',
              text: props
                .map(
                  p =>
                    `• [${p.status}] ${p.id} (${p.direction}, user:${String(p.userApproved)}, agent:${String(p.agentApproved)}) · ${p.title}`,
                )
                .join('\n'),
            }
          }

          if (trimmed.startsWith('proposal-accept ') || trimmed.startsWith('proposal-reject ')) {
            if (mode !== 'write') {
              return {
                kind: 'error',
                text: `This session is in "${mode}" memory mode; reviewing growth proposals is disabled.`,
              }
            }
            const isAccept = trimmed.startsWith('proposal-accept ')
            const propId = trimmed
              .slice((isAccept ? 'proposal-accept ' : 'proposal-reject ').length)
              .trim()
            if (!propId) {
              return {
                kind: 'error',
                text: 'Usage: /memory proposal-accept <id> | /memory proposal-reject <id>',
              }
            }
            const revRes = await reviewGrowthProposal(propId, {
              agentId,
              sessionId: sid,
              actor: 'user',
              decision: isAccept ? 'accept' : 'reject',
            })
            return {
              kind: 'success',
              text: `Proposal ${revRes.proposal.id} -> status=${revRes.proposal.status}, applied=${String(revRes.applied)}${revRes.backupVersion ? ` (backup: ${revRes.backupVersion.versionId})` : ''}.`,
            }
          }

          return {
            kind: 'error',
            text: 'Unknown subcommand. Supported: status, search <q>, note <text>, forget <id>, delete-session <sid>, proposals, handoff, dream, mode <write|readonly|incognito>, rebuild.',
          }
        },
      }),
    )
  })

  // 7. Register On-Demand Agent Tools: `memory_search` & `memory_read_origin` (strict `incognito` & `sharePublicFacts` gates!)
  ctx.inject(['tools'], child => {
    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_search',
          description:
            'Search long-term plain-text memory items (facts, preferences, experiences) using Chinese/multilingual FTS5.',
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
            if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
              return { blockedByMode: 'incognito', hits: [] }
            }
            const agentId = exec.agent
              ? resolveAgentIdForSession(exec.agent.session)
              : getDefaultAgentId()
            const lim = Math.max(1, Math.min(10, args.limit ?? 5))
            const outcome = await getWorkerForAgent(agentId).searchHybrid({
              query: args.query,
              includeShared: readVolatile(config.sharePublicFacts, true),
              limit: lim,
              knownVocatives: getKnownVocativeList(),
            })
            return {
              hits: outcome.hits.map(h => ({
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

    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_read_origin',
          description:
            'Inspect the full atomic item metadata and origin anchors (`src`) for a specific memory item ID (`m_...`).',
          parameters: {
            itemId: {
              type: 'string',
              required: true,
              description: 'Memory item ID such as m_8f3a2c10ab.',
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
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
            },
          },
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            if (exec.agent && getSessionMode(exec.agent.session) === 'incognito') {
              return {
                found: false,
                itemId: args.itemId,
                blockedByMode: 'incognito',
              }
            }
            const agentId = exec.agent
              ? resolveAgentIdForSession(exec.agent.session)
              : getDefaultAgentId()
            const paths = topology.forAgent(agentId)
            const includeShared = readVolatile(config.sharePublicFacts, true)
            const candidateFiles = [
              ...(includeShared ? [topology.sharedFactsFile] : []),
              ...Object.values(paths.itemFiles),
            ]

            for (const f of candidateFiles) {
              if (!existsSync(f)) continue
              const doc = parseAtomicDocument(cas.read(f).content)
              for (const node of doc.nodes) {
                if (node.kind === 'atomic' && node.item.id === args.itemId) {
                  return {
                    found: true,
                    itemId: node.item.id,
                    text: node.item.text,
                    src: [...node.item.src],
                    since: node.item.since,
                    fileRelPath: toPosixRelPath(topology.memoryRootDir, f),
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
  })

  // 8. Mount Authenticated Standalone Snapshot Route on Host `webServer`
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (ctx as unknown as { get(k: 'connection'): HostConnectionGate | undefined }).get('connection')
        if (!conn || typeof conn.requestRejection !== 'function') {
          return 503
        }
        return conn.requestRejection(req)
      }
      webBridge = mountMemoryWebRoutes(child.webServer, buildSnapshot, rejectUnauthorized)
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
    const readCachedHandoff = (): HandoffDocument => {
      const known = cas.getKnownHash(paths.handoffFile)
      if (known !== undefined && st.handoffCache?.sha256 === known) {
        return st.handoffCache.doc
      }
      const res = cas.read(paths.handoffFile)
      const doc = parseHandoffDocument(res.content)
      st.handoffCache = { sha256: res.sha256, doc }
      return doc
    }

    const readCachedProposals = (): readonly GrowthProposalSummary[] => {
      const known = cas.getKnownHash(paths.growthProposalsFile)
      if (known !== undefined && st.proposalsCache?.sha256 === known) {
        return st.proposalsCache.pending
      }
      const res = cas.read(paths.growthProposalsFile)
      const pending = parseGrowthProposalsMarkdown(res.content).filter(p => p.status === 'pending')
      st.proposalsCache = { sha256: res.sha256, pending }
      return pending
    }

    const readCachedSolo = (): string | null => {
      if (!readVolatile(config.enableAwaySoloSummary, true)) return null
      const known = cas.getKnownHash(paths.itemFiles.experiences)
      if (known !== undefined && st.soloCache?.sha256 === known) {
        return st.soloCache.summary
      }
      const res = cas.read(paths.itemFiles.experiences)
      const summary = buildSoloAwayMicroSummary(res.content)
      st.soloCache = { sha256: res.sha256, summary }
      return summary
    }

    return {
      revision: st.revision,
      agentId,
      indexStats: st.stats,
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

    const bindingsObj: Record<string, string> = {}
    for (const [k, v] of sessionAgentBindings.entries()) {
      bindingsObj[k] = v
    }

    return {
      revision: globalRevision,
      defaultAgentId,
      memoryRootDir: topology.memoryRootDir,
      externalIndexDir: topology.externalIndexRootDir,
      sharePublicFacts: readVolatile(config.sharePublicFacts, true),
      journalRolloverHour: readVolatile(config.journalRolloverHour, 4),
      watcherActive: watcher.isActive,
      sessionModes: modesObj,
      sessionAgents: bindingsObj,
      agents: agentsRecord,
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
    setSessionMode,
    lockSessionReadonlyOnFork,
    reconcileAgentIndex,
    flushQuietMaintenance,
    async searchMemory(opts) {
      if (opts.sessionId) {
        const mode = getSessionMode(opts.sessionId)
        if (mode === 'incognito') {
          throw new SessionMemoryPermissionError(opts.sessionId, 'incognito', 'read')
        }
      }
      const targetAgent = opts.agentId ?? (opts.sessionId ? resolveAgentIdForSession(opts.sessionId) : undefined)
      const worker = getWorkerForAgent(targetAgent)
      return worker.searchHybrid({
        query: opts.query,
        includeShared: opts.includeShared ?? readVolatile(config.sharePublicFacts, true),
        limit: opts.limit ?? readVolatile(config.maxRecalledItems, 3),
        maxTokens: opts.maxTokens ?? 600,
        knownVocatives: opts.knownVocatives ?? getKnownVocativeList(),
        timeoutMs: opts.timeoutMs ?? readVolatile(config.recallTimeoutMs, 800),
        ...(opts.minCoverage === undefined ? {} : { minCoverage: opts.minCoverage }),
        ...(opts.minVectorSimilarity === undefined
          ? {}
          : { minVectorSimilarity: opts.minVectorSimilarity }),
        ...(opts.allowDownloadWait === undefined
          ? {}
          : { allowDownloadWait: opts.allowDownloadWait }),
        ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
        ...(opts.simulateBlockMs === undefined ? {} : { simulateBlockMs: opts.simulateBlockMs }),
      })
    },
    runDreaming,
    addQuickNote,
    syncSessionHandoff,
    reconcileSessionTurnReplacement,
    deleteSessionCascade,
    registerSessionDisposer,
    forgetItem,
    archiveExpiredItems,
    wipeExternalSqliteIndex,
    listGrowthProposals,
    proposeUserGrowthDraft,
    evaluateGrowthProposalByAgent,
    reviewGrowthProposal,
    listPersonaVersions,
    rollbackPersonaVersion,
    exportBundle: (destDir, agentId) => exportMemoryBundle(topology, agentId ?? getDefaultAgentId(), destDir),
    async importBundle(srcDir, agentId, options) {
      const targetId = agentId ?? getDefaultAgentId()
      const res = importIsomorphicBundle(topology, cas, srcDir, targetId, options)
      if (options?.includeShared) {
        for (const id of getAllKnownAgentIds()) {
          await reconcileAgentIndex(id, true, false)
        }
      } else {
        await reconcileAgentIndex(targetId, true, false)
      }
      return res
    },
    async importExternalMarkdown(extDir, opts) {
      const targetId = opts?.agentId ?? getDefaultAgentId()
      const res = importExternalMarkdownDir({
        topology,
        cas,
        agentId: targetId,
        externalSourceDir: extDir,
        ...(opts?.batchId ? { batchId: opts.batchId } : {}),
        todayDate: computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4)),
      })
      await reconcileAgentIndex(targetId, false, false)
      return res
    },
    async rollbackImportBatch(batchId, agentId) {
      const targetId = agentId ?? getDefaultAgentId()
      const res = rollbackImportBatch(topology, cas, targetId, batchId)
      await reconcileAgentIndex(targetId, true, false)
      return res
    },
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

  ctx.provide('apsisMemory', memoryService)

  ctx.effect(() => async () => {
    disposed = true
    for (const timer of quietTagTimers.values()) {
      clearTimeout(timer)
    }
    quietTagTimers.clear()
    for (const timer of idleDreamTimers.values()) {
      clearTimeout(timer)
    }
    idleDreamTimers.clear()
    pendingDerivedPagesByAgent.clear()
    watcher.dispose()
    unregisterMultiplexTopic?.()
    unregisterMultiplexTopic = undefined
    webBridge?.dispose()
    webBridge = undefined
    listeners.clear()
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
