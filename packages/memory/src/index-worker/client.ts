import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { CasFileStore } from '../cas-fs.js'
import { toPosixRelPath, type MemoryStorageTopology } from '../layout.js'
import {
  extractAtomicItems,
  normalizeUntaggedBullets,
  parseAtomicDocument,
  serializeAtomicDocument,
} from '../parser/atomic-items.js'
import { isTrivialGreetingOrAck } from '../tokenizer.js'
import type { AtomicItemCategory, MemoryIndexStats, RecalledItemSummary } from '../types.js'
import type {
  IndexedFilePayload,
  IndexWorkerRequest,
  IndexWorkerResponse,
  WorkerInitData,
} from './worker-script.js'

export interface SearchFtsOptions {
  readonly query: string
  readonly includeShared?: boolean
  readonly limit?: number
  readonly minCoverage?: number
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

export class MemoryIndexWorkerClient {
  private worker: Worker | null = null
  private pendingTermination: Promise<unknown> | null = null
  private nextReqId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private disposed = false

  constructor(
    public readonly agentId: string,
    public readonly sqliteFilePath: string,
  ) {}

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error(`[apsis-memory] Index worker client for "${this.agentId}" is disposed.`)
    }
    if (this.worker) return this.worker

    const w = spawnIndexWorker({
      agentId: this.agentId,
      sqliteFilePath: this.sqliteFilePath,
    })

    w.on('message', (msg: IndexWorkerResponse) => {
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
      if (this.worker !== w) return
      if (code !== 0 && !this.disposed) {
        this.failAllPending(new Error(`[apsis-memory-worker] Exited unexpectedly with code ${String(code)}`))
      }
      this.worker = null
    })

    this.worker = w
    return w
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
    timeoutMs = 10_000,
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

  async getWatermarks(): Promise<Readonly<Record<string, string>>> {
    return this.sendRpc<Record<string, string>>({ type: 'get_watermarks' })
  }

  async getStats(): Promise<MemoryIndexStats> {
    return this.sendRpc<MemoryIndexStats>({ type: 'get_stats' })
  }

  async syncFiles(files: readonly IndexedFilePayload[], removeMissingRelPaths = false): Promise<number> {
    const res = await this.sendRpc<{ indexedItems: number }>({
      type: 'sync_files',
      files,
      removeMissingRelPaths,
    })
    return res.indexedItems
  }

  async removeFile(relPath: string): Promise<void> {
    await this.sendRpc<boolean>({ type: 'remove_file', relPath })
  }

  /**
   * Reconcile plain-text `.md` item ledgers against SQLite watermarks (or full rebuild when forceFull=true
   * or `index.sqlite` was deleted). Also normalizes any freehand untagged user bullets into `src:manual` items.
   */
  async reconcileFromPlaintext(options: {
    readonly topology: MemoryStorageTopology
    readonly cas: CasFileStore
    readonly todayDate: string
    readonly forceFull?: boolean
  }): Promise<{ readonly syncedFiles: number; readonly normalizedManualItems: number }> {
    const sqliteExisted = existsSync(this.sqliteFilePath)
    const watermarks = !options.forceFull && sqliteExisted ? await this.getWatermarks() : {}
    const paths = options.topology.ensureAgentScaffold(this.agentId)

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

    const dirtyPayloads: IndexedFilePayload[] = []
    const allRelPaths = new Set<string>()
    let normalizedManualItems = 0

    for (const entry of targetFiles) {
      if (!existsSync(entry.absPath)) continue
      const relPath = toPosixRelPath(options.topology.memoryRootDir, entry.absPath)
      allRelPaths.add(relPath)

      let readRes = options.cas.read(entry.absPath)
      if (!readRes.exists || !readRes.sha256) continue

      let doc = parseAtomicDocument(readRes.content)
      const norm = normalizeUntaggedBullets(doc, { defaultDate: options.todayDate, defaultSrc: 'manual' })
      if (norm.newlyTaggedItems.length > 0) {
        normalizedManualItems += norm.newlyTaggedItems.length
        doc = norm.doc
        const nextContent = serializeAtomicDocument(doc)
        const nextHash = options.cas.write(entry.absPath, nextContent, readRes.sha256)
        readRes = { exists: true, content: nextContent, sha256: nextHash }
      }

      if (!options.forceFull && watermarks[relPath] === readRes.sha256) {
        continue
      }

      dirtyPayloads.push({
        relPath,
        sha256: readRes.sha256 ?? '',
        scope: entry.scope,
        category: entry.category,
        items: extractAtomicItems(doc, { includeInvalidated: true }),
      })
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

    // Ensure baseline copies exist for `CORE.md` & `cognition/*.md` so future manual edits can be diffed
    for (const derivedFile of [paths.coreFile, paths.selfCognitionFile, paths.worldviewFile]) {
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
    }
  }

  /**
   * Non-blocking FTS5 search with conversational greeting short-circuit and true `800ms` circuit breaker.
   * If the worker is blocked in synchronous SQLite I/O past `timeoutMs`, the main thread immediately
   * resolves `{ hits: [], timedOut: true }` and replaces the stalled worker cleanly in the background.
   */
  async searchFts(options: SearchFtsOptions): Promise<SearchFtsOutcome> {
    const start = performance.now()
    if (isTrivialGreetingOrAck(options.query)) {
      return {
        hits: [],
        timedOut: false,
        shortCircuitedGreeting: true,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }

    const timeoutMs = Math.max(50, options.timeoutMs ?? 800)
    try {
      const hits = await this.sendRpc<RecalledItemSummary[]>(
        {
          type: 'search_fts',
          query: options.query,
          includeShared: options.includeShared ?? true,
          limit: options.limit ?? 3,
          ...(options.minCoverage === undefined ? {} : { minCoverage: options.minCoverage }),
          ...(options.simulateBlockMs === undefined ? {} : { simulateBlockMs: options.simulateBlockMs }),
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
      if (isTimeout && this.worker) {
        // Terminate wedged worker and track promise so next RPC cleanly awaits SQLite file-lock release
        const staleWorker = this.worker
        this.worker = null
        this.pendingTermination = staleWorker.terminate()
      }
      return {
        hits: [],
        timedOut: isTimeout,
        shortCircuitedGreeting: false,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const w = this.worker
    this.worker = null
    if (!w) return

    try {
      await new Promise<void>(resolve => {
        const id = this.nextReqId++
        const timer = setTimeout(() => {
          this.pending.delete(id)
          resolve()
        }, 500)
        timer.unref?.()
        this.pending.set(id, {
          resolve: () => resolve(),
          reject: () => resolve(),
          timer,
        })
        w.postMessage({ id, type: 'close' })
      })
    } finally {
      this.failAllPending(new Error('Index worker disposed'))
      await w.terminate()
    }
  }
}
