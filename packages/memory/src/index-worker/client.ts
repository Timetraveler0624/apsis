import { existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { CasFileStore } from '../cas-fs.js'
import {
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  normalizeEmbeddingConfig,
  type EmbeddingUsageMeta,
} from '../embedding/index.js'
import {
  journalDates,
  readJournalDay,
  syncJournalBaseline,
  type JournalDayStatEntry,
} from '../journal.js'
import { toPosixRelPath, type MemoryStorageTopology } from '../layout.js'
import {
  extractAtomicItems,
  normalizeUntaggedBullets,
  parseAtomicDocument,
  serializeAtomicDocument,
  type AtomicMarkdownDocument,
} from '../parser/atomic-items.js'
import { isTrivialGreetingOrAck } from '../tokenizer.js'
import type {
  AtomicItemCategory,
  MemoryEmbeddingConfig,
  MemoryEmbeddingRuntimeStatus,
  MemoryIndexStats,
  RecalledItemSummary,
} from '../types.js'
import type {
  HybridSearchDiagnostics,
  HybridSearchResponseData,
  IndexedFilePayload,
  IndexWorkerRequest,
  IndexWorkerResponse,
  SqliteSessionItemRow,
  SyncEmbeddingsResponseData,
  WorkerInitData,
} from './worker-script.js'

export type { HybridSearchDiagnostics, SqliteSessionItemRow }

export interface SearchFtsOptions {
  /** Protect the atomic MMR budget, then add at most one separate journal note. */
  readonly automaticRecall?: boolean
  readonly query: string
  readonly includeShared?: boolean
  readonly scope?: 'all' | 'agent' | 'shared'
  readonly limit?: number
  readonly maxTokens?: number
  readonly minCoverage?: number
  readonly minVectorSimilarity?: number
  readonly knownVocatives?: readonly string[]
  /** Already-recalled `(itemId -> shownText | null)` map to exclude BEFORE limit/token packing & `omitted` counting. */
  readonly excludeItemTexts?: Readonly<Record<string, string | null>>
  /** Skip trivial greeting/ack short-circuit (for interactive Memory Page search ONLY, never auto-recall). */
  readonly bypassGreetingShortCircuit?: boolean
  /** Whether to wait for local ONNX download if not yet cached (`false` on foreground `800ms` hot path). */
  readonly allowDownloadWait?: boolean
  /** Force pure local FTS5 search with ZERO vector/embedding provider calls or missing-vector backfill (used when memory is disabled). */
  readonly disableVectorSearch?: boolean
  readonly nowMs?: number
  /** Hard circuit-breaker deadline on main thread (`800ms` default per spec §4.1). */
  readonly timeoutMs?: number
  /** Test-only delay injection inside worker thread. */
  readonly simulateBlockMs?: number
}

export interface SearchFtsOutcome {
  readonly hits: readonly RecalledItemSummary[]
  readonly timedOut: boolean
  readonly shortCircuitedGreeting: boolean
  readonly elapsedMs: number
  readonly apiUsage?: EmbeddingUsageMeta
  readonly diagnostics?: HybridSearchDiagnostics
}

export interface MemoryIndexWorkerClientOptions {
  readonly modelsCacheDir?: string
  readonly embeddingConfig?: Partial<MemoryEmbeddingConfig>
  readonly onEmbeddingUsage?: (usage: EmbeddingUsageMeta) => void
  readonly onEmbeddingStatus?: (status: MemoryEmbeddingRuntimeStatus) => void
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

function spawnIndexWorker(initData: WorkerInitData): Worker {
  const isSourceTs = import.meta.url.endsWith('.ts')
  if (!isSourceTs) {
    return new Worker(new URL('./worker-script.js', import.meta.url), {
      workerData: initData,
    })
  }

  return new Worker(new URL('./worker-script.ts', import.meta.url), {
    workerData: initData,
    execArgv: ['--import', 'tsx'],
  })
}

interface ManagedWorkerState {
  nativeBusy: boolean
  exited: boolean
  readonly exitPromise: Promise<number>
  readonly onNativeIdleCallbacks: Set<() => void>
}

const NATIVE_IDLE_DRAIN_MAX_MS = 15_000
const GRACEFUL_EXIT_WAIT_MS = 500

export class MemoryIndexWorkerClient {
  private worker: Worker | null = null
  private pendingTermination: Promise<unknown> | null = null
  private readonly workerStates = new WeakMap<Worker, ManagedWorkerState>()
  private readonly retiringWorkers = new Set<Promise<void>>()
  private nextReqId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private activeWriteCount = 0
  private readonly failedJournalBaselineDates = new Set<string>()
  private journalBaselineDirFailed = false
  private disposed = false
  private embeddingConfigGeneration = 0
  private embeddingConfig: MemoryEmbeddingConfig
  private readonly modelsCacheDir: string
  private readonly liveWorkers = new Set<Worker>()
  private readonly reportedUsageBatchIds = new Set<string>()
  private readonly onEmbeddingUsage?: (usage: EmbeddingUsageMeta) => void
  private readonly onEmbeddingStatus?: (status: MemoryEmbeddingRuntimeStatus) => void

  constructor(
    public readonly agentId: string,
    public readonly sqliteFilePath: string,
    options?: MemoryIndexWorkerClientOptions,
  ) {
    this.modelsCacheDir =
      options?.modelsCacheDir ?? join(dirname(dirname(sqliteFilePath)), 'models')
    this.embeddingConfig = normalizeEmbeddingConfig(
      options?.embeddingConfig ?? DEFAULT_MEMORY_EMBEDDING_CONFIG,
    )
    this.onEmbeddingUsage = options?.onEmbeddingUsage
    this.onEmbeddingStatus = options?.onEmbeddingStatus
  }

  get isWriting(): boolean {
    return this.activeWriteCount > 0
  }

  get isIdle(): boolean {
    return this.activeWriteCount === 0 && this.pending.size === 0
  }

  private reportEmbeddingUsageOnce(usage: EmbeddingUsageMeta | undefined): void {
    if (!usage) return
    if (usage.batchId) {
      if (this.reportedUsageBatchIds.has(usage.batchId)) return
      this.reportedUsageBatchIds.add(usage.batchId)
      if (this.reportedUsageBatchIds.size > 512) {
        const oldest = this.reportedUsageBatchIds.values().next().value
        if (oldest !== undefined) this.reportedUsageBatchIds.delete(oldest)
      }
    }
    this.onEmbeddingUsage?.(usage)
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error(`[apsis-memory] Index worker client for "${this.agentId}" is disposed.`)
    }
    if (this.worker) return this.worker

    const w = spawnIndexWorker({
      agentId: this.agentId,
      sqliteFilePath: this.sqliteFilePath,
      modelsCacheDir: this.modelsCacheDir,
      initialEmbeddingConfig: this.embeddingConfig,
    })

    let resolveExit!: (code: number) => void
    const exitPromise = new Promise<number>(resolve => {
      resolveExit = resolve
    })
    const state: ManagedWorkerState = {
      nativeBusy: false,
      exited: false,
      exitPromise,
      onNativeIdleCallbacks: new Set(),
    }
    this.workerStates.set(w, state)
    this.liveWorkers.add(w)

    const notifyNativeIdle = (): void => {
      if (state.onNativeIdleCallbacks.size === 0) return
      const cbs = [...state.onNativeIdleCallbacks]
      state.onNativeIdleCallbacks.clear()
      for (const cb of cbs) cb()
    }

    w.on('message', (msg: IndexWorkerResponse) => {
      if ('event' in msg) {
        if (msg.event === 'native_busy') {
          state.nativeBusy = msg.busy
          if (!msg.busy) {
            notifyNativeIdle()
          }
          return
        }
        if (msg.event === 'embedding_status' && this.worker === w) {
          this.onEmbeddingStatus?.(msg.status)
        } else if (msg.event === 'embedding_usage' && this.worker === w) {
          this.reportEmbeddingUsageOnce(msg.usage)
        }
        return
      }
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (entry.timer !== undefined) clearTimeout(entry.timer)

      if (msg.ok) {
        entry.resolve(msg.data)
      } else {
        entry.reject(new Error(`[apsis-memory-worker] ${msg.error}`))
      }
    })

    w.on('error', err => {
      if (this.worker !== w) return
      this.failAllPending(err instanceof Error ? err : new Error(String(err)))
      this.worker = null
    })

    w.on('exit', code => {
      state.exited = true
      state.nativeBusy = false
      this.liveWorkers.delete(w)
      notifyNativeIdle()
      resolveExit(code)
      if (this.worker !== w) return
      if (code !== 0 && !this.disposed) {
        this.failAllPending(
          new Error(`[apsis-memory-worker] Exited unexpectedly with code ${String(code)}`),
        )
      }
      this.worker = null
    })

    this.worker = w
    return w
  }

  private waitForWorkerExit(state: ManagedWorkerState, timeoutMs: number): Promise<boolean> {
    if (state.exited) return Promise.resolve(true)
    return new Promise<boolean>(resolve => {
      let settled = false
      const done = (exited: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(exited)
      }
      const timer = setTimeout(() => done(state.exited), timeoutMs)
      timer.unref?.()
      void state.exitPromise.then(() => done(true))
    })
  }

  private waitForNativeIdleOrExit(state: ManagedWorkerState, maxWaitMs: number): Promise<void> {
    if (state.exited || !state.nativeBusy) return Promise.resolve()
    return new Promise<void>(resolve => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        state.onNativeIdleCallbacks.delete(done)
        resolve()
      }
      const timer = setTimeout(done, maxWaitMs)
      timer.unref?.()
      state.onNativeIdleCallbacks.add(done)
      void state.exitPromise.then(done)
    })
  }

  /**
   * Retire a worker without ever calling `worker.terminate()` while native `onnxruntime-node`
   * C++ work (`InferenceSession.create` / `run` / `release`) is in flight — avoiding Windows
   * `0xC0000409` (`3221226505`) CRT `__fastfail` crashes that otherwise abort the entire Host.
   */
  private retireWorkerSafely(
    w: Worker,
    options: { readonly sendCloseFirst: boolean; readonly gracefulWaitMs?: number },
  ): { readonly promise: Promise<void>; readonly deferredForNative: boolean } {
    const state = this.workerStates.get(w)
    if (!state || state.exited) {
      return { promise: Promise.resolve(), deferredForNative: false }
    }

    const deferredForNative = state.nativeBusy
    const run = (async (): Promise<void> => {
      const waitMs = options.gracefulWaitMs ?? GRACEFUL_EXIT_WAIT_MS
      if (options.sendCloseFirst) {
        try {
          w.postMessage({ id: this.nextReqId++, type: 'close' })
        } catch {
          // Worker channel may already be closing
        }
        if (state.nativeBusy) {
          await this.waitForNativeIdleOrExit(state, NATIVE_IDLE_DRAIN_MAX_MS)
        }
        const exitedCleanly = await this.waitForWorkerExit(state, waitMs)
        if (!exitedCleanly && !state.exited && !state.nativeBusy) {
          await w.terminate().catch(() => {})
        }
        return
      }

      // Read circuit-breaker reset path:
      if (state.nativeBusy) {
        try {
          w.postMessage({ id: this.nextReqId++, type: 'retire' })
        } catch {
          // Ignore channel error
        }
        await this.waitForNativeIdleOrExit(state, NATIVE_IDLE_DRAIN_MAX_MS)
        const exitedCleanly = await this.waitForWorkerExit(state, waitMs)
        if (!exitedCleanly && !state.exited && !state.nativeBusy) {
          await w.terminate().catch(() => {})
        }
        return
      }

      // Pure JS wedge with zero native ONNX work in flight: immediate hard terminate is safe
      await w.terminate().catch(() => {})
    })()

    this.retiringWorkers.add(run)
    void run.finally(() => {
      this.retiringWorkers.delete(run)
    })
    return { promise: run, deferredForNative }
  }

  private failAllPending(err: Error): void {
    for (const [, entry] of this.pending.entries()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }

  private async sendRpc<T>(
    payload: { [K in IndexWorkerRequest as K['type']]: Omit<K, 'id'> }[IndexWorkerRequest['type']],
    timeoutMs = 15_000,
  ): Promise<T> {
    if (this.pendingTermination) {
      await this.pendingTermination.catch(() => {})
      this.pendingTermination = null
    }
    const worker = this.ensureWorker()
    const id = this.nextReqId++

    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new Error(`APSIS_WORKER_TIMEOUT:${String(timeoutMs)}ms`))
            }, timeoutMs)
          : undefined
      timer?.unref?.()

      this.pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      })

      worker.postMessage({ ...payload, id })
    })
  }

  async configureEmbedding(config: Partial<MemoryEmbeddingConfig>): Promise<{ modelKey: string }> {
    this.embeddingConfig = normalizeEmbeddingConfig(config)
    this.embeddingConfigGeneration += 1
    if (!this.worker) {
      return { modelKey: '' }
    }
    return this.sendRpc<{ modelKey: string }>(
      {
        type: 'configure_embedding',
        config: this.embeddingConfig,
      },
      10_000,
    )
  }

  async syncEmbeddings(options?: {
    readonly batchSize?: number
    readonly allowDownloadWait?: boolean
    readonly timeoutMs?: number
  }): Promise<SyncEmbeddingsResponseData> {
    if (this.disposed || this.embeddingConfig.mode === 'disabled') {
      return { embeddedCount: 0, totalActiveCount: 0, modelKey: '' }
    }
    this.activeWriteCount += 1
    try {
      const res = await this.sendRpc<SyncEmbeddingsResponseData>(
        {
          type: 'sync_embeddings',
          ...(options?.batchSize === undefined ? {} : { batchSize: options.batchSize }),
          ...(options?.allowDownloadWait === undefined
            ? {}
            : { allowDownloadWait: options.allowDownloadWait }),
        },
        options?.timeoutMs ?? 180_000,
      )
      if (res.apiUsage) {
        this.reportEmbeddingUsageOnce(res.apiUsage)
      }
      return res
    } finally {
      this.activeWriteCount = Math.max(0, this.activeWriteCount - 1)
    }
  }

  /** Backfill all remaining active item embeddings in bounded batches. */
  async syncAllEmbeddings(options?: {
    readonly batchSize?: number
    readonly allowDownloadWait?: boolean
    readonly shouldContinue?: () => boolean
  }): Promise<number> {
    if (this.disposed || this.embeddingConfig.mode === 'disabled') return 0
    if (options?.shouldContinue && !options.shouldContinue()) return 0
    const startGen = this.embeddingConfigGeneration
    const batchSize = Math.max(4, Math.min(128, options?.batchSize ?? 32))
    let totalEmbedded = 0
    for (let round = 0; round < 200; round += 1) {
      if (
        this.disposed ||
        this.embeddingConfigGeneration !== startGen ||
        (options?.shouldContinue && !options.shouldContinue())
      ) {
        break
      }
      const step = await this.syncEmbeddings({
        batchSize,
        allowDownloadWait: options?.allowDownloadWait ?? true,
      })
      totalEmbedded += step.embeddedCount
      if (step.embeddedCount < batchSize) break
    }
    return totalEmbedded
  }

  async getWatermarks(): Promise<Readonly<Record<string, string>>> {
    return this.sendRpc<Record<string, string>>({ type: 'get_watermarks' })
  }

  async getStats(): Promise<MemoryIndexStats> {
    return this.sendRpc<MemoryIndexStats>({ type: 'get_stats' })
  }

  async getEmbeddingStatus(): Promise<MemoryEmbeddingRuntimeStatus> {
    return this.sendRpc<MemoryEmbeddingRuntimeStatus>({ type: 'get_embedding_status' })
  }

  async listSessionItems(options: {
    readonly sessionId: string
    readonly includeInvalidated?: boolean
    readonly includeShared?: boolean
    readonly timeoutMs?: number
  }): Promise<readonly SqliteSessionItemRow[]> {
    return this.sendRpc<SqliteSessionItemRow[]>(
      {
        type: 'list_session_items',
        sessionId: options.sessionId,
        includeInvalidated: Boolean(options.includeInvalidated),
        includeShared: options.includeShared ?? true,
      },
      Math.max(200, options.timeoutMs ?? 2_000),
    )
  }

  async syncFiles(
    files: readonly IndexedFilePayload[],
    removeMissingRelPaths = false,
    simulateWriteBlockMs?: number,
  ): Promise<number> {
    this.activeWriteCount += 1
    try {
      const res = await this.sendRpc<{ indexedItems: number }>(
        {
          type: 'sync_files',
          files,
          removeMissingRelPaths,
          ...(simulateWriteBlockMs === undefined ? {} : { simulateWriteBlockMs }),
        },
        30_000,
      )
      return res.indexedItems
    } finally {
      this.activeWriteCount = Math.max(0, this.activeWriteCount - 1)
    }
  }

  async removeFile(relPath: string): Promise<void> {
    this.activeWriteCount += 1
    try {
      await this.sendRpc<boolean>({ type: 'remove_file', relPath }, 15_000)
    } finally {
      this.activeWriteCount = Math.max(0, this.activeWriteCount - 1)
    }
  }

  async reconcileFromPlaintext(options: {
    readonly topology: MemoryStorageTopology
    readonly cas: CasFileStore
    readonly todayDate: string
    readonly forceFull?: boolean
    readonly persistNormalizedManualTags?: boolean
    /** When `false` (or callback returns `false`), never write normalized tags back to `shared/facts.md` (`P1-01`). */
    readonly allowPersistSharedTags?: boolean | (() => boolean)
    /** When `true`, read via `cas.peek()` so read-only hydration never swallows pending external watcher diffs (`P2-06`). */
    readonly preserveCasWatcherHashes?: boolean
    /** Whether to synchronously await embedding backfill when local model is already cached. */
    readonly syncEmbeddingsIfCached?: boolean
    /** Live continuation predicate checked before and between embedding backfill batches (`P1-07`). */
    readonly shouldContinueEmbedding?: () => boolean
    /** Optional stat-validated journal day-count cache populated during reconcile (`P2-11`). */
    readonly journalDayStatCache?: Map<string, JournalDayStatEntry>
    /** Non-fatal hook called when mirroring a journal baseline fails (`P2-07`). */
    readonly onBaselineError?: (err: unknown) => void
  }): Promise<{
    readonly syncedFiles: number
    readonly normalizedManualItems: number
    readonly duplicateItemIds: readonly string[]
    readonly journalDateCounts: Readonly<Record<string, number>>
  }> {
    const sqliteExisted = existsSync(this.sqliteFilePath)
    const watermarks = !options.forceFull && sqliteExisted ? await this.getWatermarks() : {}
    const paths = options.topology.ensureAgentScaffold(this.agentId)
    const persistTags = options.persistNormalizedManualTags ?? false

    const targetFiles: {
      readonly absPath: string
      readonly scope: 'shared' | 'agent'
      readonly category: AtomicItemCategory
    }[] = [
      {
        absPath: options.topology.sharedFactsFile,
        scope: 'shared',
        category: 'shared_facts',
      },
      {
        absPath: paths.itemFiles.facts_and_prefs,
        scope: 'agent',
        category: 'facts_and_prefs',
      },
      {
        absPath: paths.itemFiles.experiences,
        scope: 'agent',
        category: 'experiences',
      },
      {
        absPath: paths.itemFiles.observations,
        scope: 'agent',
        category: 'observations',
      },
      {
        absPath: paths.itemFiles.passersby,
        scope: 'agent',
        category: 'passersby',
      },
    ]

    const loadedFiles: {
      readonly absPath: string
      readonly relPath: string
      readonly scope: 'shared' | 'agent'
      readonly category: AtomicItemCategory
      sha256: string
      doc: AtomicMarkdownDocument
    }[] = []
    const globalUsedIds = new Set<string>()
    const duplicates = new Set<string>()
    const allRelPaths = new Set<string>()

    for (const entry of targetFiles) {
      if (!existsSync(entry.absPath)) continue
      const relPath = toPosixRelPath(options.topology.memoryRootDir, entry.absPath)
      allRelPaths.add(relPath)

      // Read synchronously via `cas.peek()` (never `fs.promises.readFile`) so no Windows NTFS handle
      // remains open across event-loop ticks where `renameSyncWithRetry` (`Atomics.wait`) could self-deadlock with `EPERM`.
      const readRes = options.preserveCasWatcherHashes
        ? options.cas.peek(entry.absPath)
        : options.cas.read(entry.absPath)
      if (!readRes.exists || !readRes.sha256) continue

      const doc = parseAtomicDocument(readRes.content)
      for (const node of doc.nodes) {
        if (node.kind === 'atomic') {
          if (globalUsedIds.has(node.item.id)) {
            duplicates.add(node.item.id)
          } else {
            globalUsedIds.add(node.item.id)
          }
        }
      }

      loadedFiles.push({
        absPath: entry.absPath,
        relPath,
        scope: entry.scope,
        category: entry.category,
        sha256: readRes.sha256,
        doc,
      })
    }

    const dirtyPayloads: IndexedFilePayload[] = []
    let normalizedManualItems = 0

    for (const file of loadedFiles) {
      const norm = normalizeUntaggedBullets(file.doc, {
        defaultDate: options.todayDate,
        defaultSrc: 'manual',
        fileSeed: file.relPath,
        usedIds: globalUsedIds,
      })

      if (norm.newlyTaggedItems.length > 0) {
        normalizedManualItems += norm.newlyTaggedItems.length
        file.doc = norm.doc

        const canPersistSharedTagsNow =
          typeof options.allowPersistSharedTags === 'function'
            ? options.allowPersistSharedTags()
            : options.allowPersistSharedTags !== false
        if (persistTags && (file.scope !== 'shared' || canPersistSharedTagsNow)) {
          const nextContent = serializeAtomicDocument(file.doc)
          try {
            file.sha256 = options.cas.write(file.absPath, nextContent, file.sha256)
          } catch {
            // Concurrent user edit -> skip writeback safely
          }
        }
      }

      if (!options.forceFull && watermarks[file.relPath] === file.sha256) {
        continue
      }

      dirtyPayloads.push({
        relPath: file.relPath,
        sha256: file.sha256,
        scope: file.scope,
        category: file.category,
        items: extractAtomicItems(file.doc, { includeInvalidated: true }),
      })
    }

    // Authoritative day files participate in the same watermark, FTS and vector lifecycle.
    const root = options.topology.memoryRootDir
    let baselineDirEnumerated = false
    const baselines = new Set<string>()
    try {
      for (const d of journalDates(root, paths, true)) baselines.add(d)
      baselineDirEnumerated = true
    } catch (err) {
      this.journalBaselineDirFailed = true
      options.onBaselineError?.(err)
    }
    const retryAllBaselines = this.journalBaselineDirFailed && baselineDirEnumerated
    let anyBaselineFailure = !baselineDirEnumerated
    const journalDateCounts: Record<string, number> = {}
    for (const date of journalDates(root, paths)) {
      const day = readJournalDay(root, paths, date, options.journalDayStatCache)
      if (!day) continue
      journalDateCounts[date] = day.entries.length
      const relPath = toPosixRelPath(root, day.path)
      allRelPaths.add(relPath)
      const dirty = options.forceFull || watermarks[relPath] !== day.sha256
      const missingBaseline = !baselines.delete(date)
      const needsBaselineSync =
        missingBaseline || dirty || retryAllBaselines || this.failedJournalBaselineDates.has(date)
      if (needsBaselineSync) {
        try {
          syncJournalBaseline(root, paths, options.cas, date, day.content)
          this.failedJournalBaselineDates.delete(date)
        } catch (err) {
          // Baseline is a derived mirror; never let a mirror IO failure block authoritative indexing.
          // Record the date so the next normal reconcile retries mirroring once disk recovers.
          this.failedJournalBaselineDates.add(date)
          anyBaselineFailure = true
          options.onBaselineError?.(err)
        }
      }
      if (!dirty) continue
      dirtyPayloads.push({
        relPath, sha256: day.sha256, scope: 'agent', category: 'journal',
        items: day.entries.map(entry => ({
          id: entry.entryId, since: entry.date, text: entry.text,
          src: entry.src.split(','), extraMeta: { origin: 'dreaming' },
        })),
      })
    }
    for (const date of baselines) {
      try {
        syncJournalBaseline(root, paths, options.cas, date, null)
        this.failedJournalBaselineDates.delete(date)
      } catch (err) {
        this.failedJournalBaselineDates.add(date)
        anyBaselineFailure = true
        options.onBaselineError?.(err)
      }
    }
    if (baselineDirEnumerated && !anyBaselineFailure) {
      this.journalBaselineDirFailed = false
    }

    if (options.forceFull || !sqliteExisted) {
      await this.syncFiles(dirtyPayloads, true)
    } else {
      if (dirtyPayloads.length > 0) {
        await this.syncFiles(dirtyPayloads, false)
      }
      for (const knownRel of Object.keys(watermarks)) {
        if (!allRelPaths.has(knownRel)) {
          await this.removeFile(knownRel)
        }
      }
    }

    if (
      options.syncEmbeddingsIfCached !== false &&
      (dirtyPayloads.length > 0 || options.forceFull || !sqliteExisted) &&
      this.embeddingConfig.mode !== 'disabled' &&
      (!options.shouldContinueEmbedding || options.shouldContinueEmbedding())
    ) {
      // Non-blocking download (`allowDownloadWait: false`): embeds immediately in <80ms if local ONNX is cached,
      // or starts background model download without blocking reconcile!
      await this.syncAllEmbeddings({
        allowDownloadWait: false,
        ...(options.shouldContinueEmbedding
          ? { shouldContinue: options.shouldContinueEmbedding }
          : {}),
      }).catch(() => {})
    }

    // Seed baselines for `CORE.md`, `cognition/*.md` & `cognition/relations/*.md`
    const derivedFiles = [paths.coreFile, paths.selfCognitionFile, paths.worldviewFile]
    if (existsSync(paths.relationsDir)) {
      for (const entry of readdirSync(paths.relationsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          derivedFiles.push(join(paths.relationsDir, entry.name))
        }
      }
    }
    for (const derivedFile of derivedFiles) {
      if (!existsSync(derivedFile)) continue
      const rel = toPosixRelPath(paths.agentDir, derivedFile)
      const baselineTarget = join(paths.baselineDir, rel)
      if (!existsSync(baselineTarget)) {
        const cur = options.cas.read(derivedFile)
        if (cur.exists) {
          options.cas.write(baselineTarget, cur.content)
        }
      }
    }

    return {
      syncedFiles: dirtyPayloads.length,
      normalizedManualItems,
      duplicateItemIds: [...duplicates].sort(),
      journalDateCounts,
    }
  }

  /**
   * Pre-RRF gated Hybrid Recall (`FTS5 + Vector + Recency/Proof + MMR + 600-token packing`)
   * inside `800ms` circuit breaker (`Spec §4.1.2`).
   */
  async searchHybrid(options: SearchFtsOptions): Promise<SearchFtsOutcome> {
    const start = performance.now()
    if (
      !options.bypassGreetingShortCircuit &&
      isTrivialGreetingOrAck(options.query, options.knownVocatives)
    ) {
      return {
        hits: [],
        timedOut: false,
        shortCircuitedGreeting: true,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }

    // Honor exact remaining deadline slices from callers without artificially bumping back to 50ms (`P2-05`).
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 800))
    try {
      const data = await this.sendRpc<HybridSearchResponseData>(
        {
          type: 'search_hybrid',
          automaticRecall: options.automaticRecall === true,
          query: options.query,
          includeShared: options.includeShared ?? true,
          ...(options.scope ? { scope: options.scope } : {}),
          limit: options.limit ?? 3,
          ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          ...(options.minCoverage === undefined ? {} : { minFtsCoverage: options.minCoverage }),
          ...(options.minVectorSimilarity === undefined
            ? {}
            : { minVectorSimilarity: options.minVectorSimilarity }),
          ...(options.knownVocatives === undefined
            ? {}
            : { knownVocatives: options.knownVocatives }),
          ...(options.excludeItemTexts === undefined
            ? {}
            : { excludeItemTexts: options.excludeItemTexts }),
          ...(options.bypassGreetingShortCircuit === undefined
            ? {}
            : { bypassGreetingShortCircuit: options.bypassGreetingShortCircuit }),
          ...(options.allowDownloadWait === undefined
            ? {}
            : { allowDownloadWait: options.allowDownloadWait }),
          ...(options.disableVectorSearch === undefined
            ? {}
            : { disableVectorSearch: options.disableVectorSearch }),
          ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
          ...(options.simulateBlockMs === undefined
            ? {}
            : { simulateBlockMs: options.simulateBlockMs }),
        },
        timeoutMs,
      )
      if (data.apiUsage) {
        this.reportEmbeddingUsageOnce(data.apiUsage)
      }
      return {
        hits: data.hits,
        timedOut: false,
        shortCircuitedGreeting: false,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
        ...(data.apiUsage ? { apiUsage: data.apiUsage } : {}),
        ...(data.diagnostics ? { diagnostics: data.diagnostics } : {}),
      }
    } catch (err) {
      const isTimeout = err instanceof Error && err.message.startsWith('APSIS_WORKER_TIMEOUT:')
      if (isTimeout && this.worker && this.activeWriteCount === 0) {
        const staleWorker = this.worker
        this.worker = null
        this.failAllPending(
          new Error(
            `[apsis-memory] Index worker for "${this.agentId}" reset after read circuit-breaker timeout.`,
          ),
        )
        const retired = this.retireWorkerSafely(staleWorker, { sendCloseFirst: false })
        this.pendingTermination = retired.deferredForNative ? null : retired.promise
      }
      return {
        hits: [],
        timedOut: isTimeout,
        shortCircuitedGreeting: false,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }
  }

  /** Pure FTS5 search (`search_fts` RPC) retained for backward compatibility and targeted keyword checks. */
  async searchFts(options: SearchFtsOptions): Promise<SearchFtsOutcome> {
    const start = performance.now()
    if (isTrivialGreetingOrAck(options.query, options.knownVocatives)) {
      return {
        hits: [],
        timedOut: false,
        shortCircuitedGreeting: true,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }

    // Honor exact remaining deadline slices from callers without artificially bumping back to 50ms (`P2-05`).
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 800))
    try {
      const hits = await this.sendRpc<RecalledItemSummary[]>(
        {
          type: 'search_fts',
          query: options.query,
          includeShared: options.includeShared ?? true,
          ...(options.scope ? { scope: options.scope } : {}),
          limit: options.limit ?? 3,
          ...(options.minCoverage === undefined ? {} : { minCoverage: options.minCoverage }),
          ...(options.knownVocatives === undefined
            ? {}
            : { knownVocatives: options.knownVocatives }),
          ...(options.excludeItemTexts === undefined
            ? {}
            : { excludeItemTexts: options.excludeItemTexts }),
          ...(options.simulateBlockMs === undefined
            ? {}
            : { simulateBlockMs: options.simulateBlockMs }),
        },
        timeoutMs,
      )
      return {
        hits,
        timedOut: false,
        shortCircuitedGreeting: false,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    } catch (err) {
      const isTimeout = err instanceof Error && err.message.startsWith('APSIS_WORKER_TIMEOUT:')
      if (isTimeout && this.worker && this.activeWriteCount === 0) {
        const staleWorker = this.worker
        this.worker = null
        this.failAllPending(
          new Error(
            `[apsis-memory] Index worker for "${this.agentId}" reset after read circuit-breaker timeout.`,
          ),
        )
        const retired = this.retireWorkerSafely(staleWorker, { sendCloseFirst: false })
        this.pendingTermination = retired.deferredForNative ? null : retired.promise
      }
      return {
        hits: [],
        timedOut: isTimeout,
        shortCircuitedGreeting: false,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }
  }

  /**
   * Gracefully close the worker's SQLite handle without permanently disposing the client,
   * then physically remove `index.sqlite` (`+ -wal / -shm`) on disk (`Windows EBUSY`-safe).
   * Subsequent calls automatically respawn a fresh worker and rebuild from plain-text `.md`.
   */
  async resetAndWipeSqliteIndex(): Promise<void> {
    if (this.disposed) return
    const w = this.worker
    this.worker = null
    this.failAllPending(new Error('Index worker reset for SQLite wipe'))
    if (w) {
      await this.retireWorkerSafely(w, { sendCloseFirst: true }).promise
    }
    if (this.retiringWorkers.size > 0) {
      await Promise.allSettled([...this.retiringWorkers])
    }

    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${this.sqliteFilePath}${suffix}`, { force: true })
    }
  }

  /** Returns `true` when every spawned worker has definitively exited and released SQLite handles. */
  isFullyExited(): boolean {
    return this.liveWorkers.size === 0 && this.retiringWorkers.size === 0
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      if (this.retiringWorkers.size > 0) {
        await Promise.allSettled([...this.retiringWorkers])
      }
      return
    }
    this.disposed = true
    const w = this.worker
    this.worker = null
    this.failAllPending(new Error('Index worker disposed'))
    if (w) {
      await this.retireWorkerSafely(w, { sendCloseFirst: true }).promise
    }
    if (this.retiringWorkers.size > 0) {
      await Promise.allSettled([...this.retiringWorkers])
    }
  }
}
