import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  PreemptedByForegroundError,
  SchedulerDisposedError,
  StaleGenerationError,
  TaskCancelledError,
} from './errors.js'
import type {
  BackgroundTaskPreemptPolicy,
  BackgroundTaskPriority,
  BackgroundTaskSummary,
  SchedulerSnapshot,
} from './types.js'

const PRIORITY_WEIGHT: Readonly<Record<BackgroundTaskPriority, number>> = {
  high: 0,
  normal: 1,
  low: 2,
}

export interface BackgroundTaskExecutionContext {
  readonly taskId: string
  readonly scopeKey: string
  readonly expectedGeneration: number
  readonly attempt: number
  readonly signal: AbortSignal
  /** Returns true iff the task is neither aborted nor superseded by a newer scope generation. */
  isGenerationCurrent(): boolean
  /**
   * Synchronous commit barrier: throws `StaleGenerationError` or the abort reason
   * if the scope generation advanced or the task was preempted/cancelled right before disk write.
   */
  assertCommitAllowed(): void
}

export interface EnqueueBackgroundTaskInput<T> {
  readonly id?: string
  readonly kind: string
  readonly label: string
  readonly scopeKey?: string
  readonly expectedGeneration?: number
  readonly priority?: BackgroundTaskPriority
  /** Whether active foreground conversation should immediately preempt this task. @default true */
  readonly preemptible?: boolean
  /** Behavior when preempted by foreground activity. @default 'requeue' */
  readonly onPreempt?: BackgroundTaskPreemptPolicy
  /** Maximum times a preempted task can be re-queued before failing safe. @default 16 */
  readonly maxPreemptRequeues?: number
  /** Optional caller cancellation signal. */
  readonly signal?: AbortSignal
  readonly run: (ctx: BackgroundTaskExecutionContext) => Promise<T>
}

export interface BackgroundTaskHandle<T> {
  readonly id: string
  readonly scopeKey: string
  readonly expectedGeneration: number
  readonly result: Promise<T>
  cancel(reason?: string): boolean
}

interface InternalTaskEntry<T = unknown> {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly scopeKey: string
  readonly expectedGeneration: number
  readonly priority: BackgroundTaskPriority
  readonly preemptible: boolean
  readonly onPreempt: BackgroundTaskPreemptPolicy
  readonly maxPreemptRequeues: number
  readonly externalSignal?: AbortSignal
  readonly run: (ctx: BackgroundTaskExecutionContext) => Promise<T>
  readonly enqueuedAt: number
  readonly seq: number
  preemptCount: number
  startedAt?: number
  abortController?: AbortController
  abortKind?: 'preempt' | 'stale' | 'cancel' | 'dispose'
  abortReason?: string
  externalAbortListener?: () => void
  readonly resolve: (value: T) => void
  readonly reject: (reason: unknown) => void
}

export interface BackgroundTaskSchedulerOptions {
  readonly generationsFilePath?: string
  readonly getYieldCooldownMs: () => number
  readonly getMaxConcurrent: () => number
  readonly isExternalForegroundBusy?: () => boolean
  readonly onChange?: () => void
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${String(Date.now())}.tmp`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

export class BackgroundTaskScheduler {
  private readonly generations = new Map<string, number>()
  private readonly queue: InternalTaskEntry[] = []
  private readonly running = new Map<string, InternalTaskEntry>()
  private readonly activeRunPromises = new Set<Promise<void>>()

  private manualForegroundBusy = false
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private nextSeq = 1

  private completedCount = 0
  private preemptedCount = 0
  private staleAbortedCount = 0
  private cancelledCount = 0
  private failedCount = 0

  constructor(private readonly options: BackgroundTaskSchedulerOptions) {
    this.loadPersistedGenerations()
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get isForegroundBusy(): boolean {
    return this.manualForegroundBusy || Boolean(this.options.isExternalForegroundBusy?.())
  }

  get isYieldCooldownActive(): boolean {
    return this.cooldownTimer !== undefined
  }

  getGeneration(scopeKey = 'global'): number {
    return this.generations.get(scopeKey) ?? 1
  }

  /**
   * Monotonically increment the generation counter for `scopeKey`, immediately
   * aborting any in-flight tasks and purging queued tasks bound to older generations.
   */
  bumpGeneration(scopeKey = 'global'): number {
    const nextGen = this.getGeneration(scopeKey) + 1
    this.generations.set(scopeKey, nextGen)
    this.persistGenerationsBestEffort()

    // 1. Purge queued stale tasks for this scope immediately
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const entry = this.queue[i]!
      if (entry.scopeKey === scopeKey && entry.expectedGeneration !== nextGen) {
        this.queue.splice(i, 1)
        this.detachExternalSignal(entry)
        this.staleAbortedCount += 1
        entry.reject(new StaleGenerationError(scopeKey, entry.expectedGeneration, nextGen))
      }
    }

    // 2. Abort running stale tasks for this scope immediately
    for (const entry of this.running.values()) {
      if (entry.scopeKey === scopeKey && entry.expectedGeneration !== nextGen) {
        entry.abortKind = 'stale'
        entry.abortController?.abort(new StaleGenerationError(scopeKey, entry.expectedGeneration, nextGen))
      }
    }

    this.notifyChanged()
    this.pump()
    return nextGen
  }

  /**
   * Notify the scheduler of foreground activity changes.
   * Entering busy state immediately preempts running preemptible tasks;
   * leaving busy state arms the yield cooldown timer before resuming background work.
   */
  notifyForegroundActivity(busyNow?: boolean): void {
    if (this.disposed) return
    if (busyNow !== undefined) {
      this.manualForegroundBusy = busyNow
    }

    if (this.isForegroundBusy) {
      this.clearCooldownTimer()
      this.preemptRunningTasks()
      this.notifyChanged()
      return
    }

    // Foreground just became idle -> arm or refresh yield cooldown before draining preemptible tasks
    this.armCooldownTimer()
    this.notifyChanged()
    // Non-preemptible urgent tasks can still run even during cooldown
    this.pump()
  }

  enqueue<T>(input: EnqueueBackgroundTaskInput<T>): BackgroundTaskHandle<T> {
    if (this.disposed) {
      const err = new SchedulerDisposedError()
      const rejected = Promise.reject<T>(err)
      rejected.catch(() => {})
      return {
        id: input.id ?? `task_${randomUUID().slice(0, 8)}`,
        scopeKey: input.scopeKey ?? 'global',
        expectedGeneration: input.expectedGeneration ?? 1,
        result: rejected,
        cancel: () => false,
      }
    }

    const id = input.id ?? `task_${randomUUID().slice(0, 8)}`
    const scopeKey = input.scopeKey ?? 'global'
    const currentGen = this.getGeneration(scopeKey)
    const expectedGeneration = input.expectedGeneration ?? currentGen

    let resolveResult!: (value: T) => void
    let rejectResult!: (reason: unknown) => void
    const result = new Promise<T>((res, rej) => {
      resolveResult = res
      rejectResult = rej
    })
    // Prevent unhandled rejection crashes when callers only fire-and-forget or await later
    result.catch(() => {})

    if (expectedGeneration !== currentGen) {
      this.staleAbortedCount += 1
      rejectResult(new StaleGenerationError(scopeKey, expectedGeneration, currentGen))
      this.notifyChanged()
      return {
        id,
        scopeKey,
        expectedGeneration,
        result,
        cancel: () => false,
      }
    }

    if (input.signal?.aborted) {
      this.cancelledCount += 1
      rejectResult(new TaskCancelledError(id, 'Caller signal already aborted'))
      this.notifyChanged()
      return {
        id,
        scopeKey,
        expectedGeneration,
        result,
        cancel: () => false,
      }
    }

    const entry: InternalTaskEntry<T> = {
      id,
      kind: input.kind,
      label: input.label,
      scopeKey,
      expectedGeneration,
      priority: input.priority ?? 'normal',
      preemptible: input.preemptible ?? true,
      onPreempt: input.onPreempt ?? 'requeue',
      maxPreemptRequeues: input.maxPreemptRequeues ?? 16,
      externalSignal: input.signal,
      run: input.run,
      enqueuedAt: Date.now(),
      seq: this.nextSeq++,
      preemptCount: 0,
      resolve: resolveResult,
      reject: rejectResult,
    }

    if (input.signal) {
      const onExternalAbort = (): void => {
        this.cancelTask(id, 'Aborted via caller signal')
      }
      entry.externalAbortListener = onExternalAbort
      input.signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    this.insertIntoQueue(entry as InternalTaskEntry)
    this.notifyChanged()
    this.pump()

    return {
      id,
      scopeKey,
      expectedGeneration,
      result,
      cancel: (reason?: string) => this.cancelTask(id, reason),
    }
  }

  cancelTask(taskId: string, reason?: string): boolean {
    const queuedIdx = this.queue.findIndex(item => item.id === taskId)
    if (queuedIdx !== -1) {
      const [entry] = this.queue.splice(queuedIdx, 1)
      if (entry) {
        this.detachExternalSignal(entry)
        this.cancelledCount += 1
        entry.reject(new TaskCancelledError(taskId, reason))
        this.notifyChanged()
        return true
      }
    }

    const runningEntry = this.running.get(taskId)
    if (runningEntry && !runningEntry.abortKind) {
      runningEntry.abortKind = 'cancel'
      runningEntry.abortReason = reason
      runningEntry.abortController?.abort(new TaskCancelledError(taskId, reason))
      this.notifyChanged()
      return true
    }

    return false
  }

  cancelByScope(scopeKey: string, reason?: string): number {
    let count = 0
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const entry = this.queue[i]!
      if (entry.scopeKey === scopeKey) {
        this.queue.splice(i, 1)
        this.detachExternalSignal(entry)
        this.cancelledCount += 1
        entry.reject(new TaskCancelledError(entry.id, reason))
        count += 1
      }
    }
    for (const entry of this.running.values()) {
      if (entry.scopeKey === scopeKey && !entry.abortKind) {
        entry.abortKind = 'cancel'
        entry.abortReason = reason
        entry.abortController?.abort(new TaskCancelledError(entry.id, reason))
        count += 1
      }
    }
    if (count > 0) {
      this.notifyChanged()
      this.pump()
    }
    return count
  }

  getSnapshot(): SchedulerSnapshot {
    const generationsObj: Record<string, number> = {}
    for (const [k, v] of this.generations.entries()) {
      generationsObj[k] = v
    }

    return {
      foregroundBusy: this.isForegroundBusy,
      yieldCooldownActive: this.isYieldCooldownActive,
      maxConcurrent: this.effectiveMaxConcurrent(),
      yieldCooldownMs: this.effectiveCooldownMs(),
      runningTasks: [...this.running.values()].map(entry => this.toSummary(entry)),
      queuedTasks: this.queue.map(entry => this.toSummary(entry)),
      generations: generationsObj,
      stats: {
        completedCount: this.completedCount,
        preemptedCount: this.preemptedCount,
        staleAbortedCount: this.staleAbortedCount,
        cancelledCount: this.cancelledCount,
        failedCount: this.failedCount,
      },
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearCooldownTimer()

    while (this.queue.length > 0) {
      const entry = this.queue.shift()!
      this.detachExternalSignal(entry)
      entry.reject(new SchedulerDisposedError())
    }

    for (const entry of this.running.values()) {
      entry.abortKind = 'dispose'
      entry.abortController?.abort(new SchedulerDisposedError())
    }

    if (this.activeRunPromises.size > 0) {
      await Promise.allSettled([...this.activeRunPromises])
    }
  }

  private effectiveMaxConcurrent(): number {
    const raw = this.options.getMaxConcurrent()
    if (!Number.isFinite(raw)) return 1
    return Math.max(1, Math.min(8, Math.floor(raw)))
  }

  private effectiveCooldownMs(): number {
    const raw = this.options.getYieldCooldownMs()
    if (!Number.isFinite(raw)) return 1500
    return Math.max(0, Math.min(60_000, Math.floor(raw)))
  }

  private armCooldownTimer(): void {
    this.clearCooldownTimer()
    const delay = this.effectiveCooldownMs()
    if (delay <= 0) {
      this.pump()
      return
    }
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = undefined
      this.notifyChanged()
      this.pump()
    }, delay)
    this.cooldownTimer.unref?.()
  }

  private clearCooldownTimer(): void {
    if (this.cooldownTimer !== undefined) {
      clearTimeout(this.cooldownTimer)
      this.cooldownTimer = undefined
    }
  }

  private preemptRunningTasks(): void {
    for (const entry of this.running.values()) {
      if (entry.preemptible && !entry.abortKind) {
        entry.abortKind = 'preempt'
        entry.abortController?.abort(new PreemptedByForegroundError(entry.id))
      }
    }
  }

  private insertIntoQueue(entry: InternalTaskEntry, frontWithinPriority = false): void {
    const entryWeight = PRIORITY_WEIGHT[entry.priority]
    const idx = this.queue.findIndex(existing => {
      const existingWeight = PRIORITY_WEIGHT[existing.priority]
      if (entryWeight !== existingWeight) {
        return entryWeight < existingWeight
      }
      return frontWithinPriority ? true : entry.seq < existing.seq
    })
    if (idx === -1) {
      this.queue.push(entry)
    } else {
      this.queue.splice(idx, 0, entry)
    }
  }

  private pump(): void {
    if (this.disposed) return

    const maxConcurrent = this.effectiveMaxConcurrent()
    const foregroundYielding = this.isForegroundBusy || this.isYieldCooldownActive

    let i = 0
    while (this.running.size < maxConcurrent && i < this.queue.length) {
      const candidate = this.queue[i]!
      if (candidate.preemptible && foregroundYielding) {
        i += 1
        continue
      }

      this.queue.splice(i, 1)

      // Gate 1: Verify generation before starting execution
      const currentGen = this.getGeneration(candidate.scopeKey)
      if (candidate.expectedGeneration !== currentGen) {
        this.detachExternalSignal(candidate)
        this.staleAbortedCount += 1
        candidate.reject(new StaleGenerationError(candidate.scopeKey, candidate.expectedGeneration, currentGen))
        this.notifyChanged()
        continue
      }

      this.startEntry(candidate)
    }
  }

  private startEntry(entry: InternalTaskEntry): void {
    const abortController = new AbortController()
    entry.abortController = abortController
    entry.abortKind = undefined
    entry.abortReason = undefined
    entry.startedAt = Date.now()
    this.running.set(entry.id, entry)
    this.notifyChanged()

    const execCtx: BackgroundTaskExecutionContext = {
      taskId: entry.id,
      scopeKey: entry.scopeKey,
      expectedGeneration: entry.expectedGeneration,
      attempt: entry.preemptCount + 1,
      signal: abortController.signal,
      isGenerationCurrent: () =>
        !abortController.signal.aborted &&
        this.getGeneration(entry.scopeKey) === entry.expectedGeneration,
      assertCommitAllowed: () => {
        const liveGen = this.getGeneration(entry.scopeKey)
        if (liveGen !== entry.expectedGeneration) {
          throw new StaleGenerationError(entry.scopeKey, entry.expectedGeneration, liveGen)
        }
        if (abortController.signal.aborted) {
          const reason = abortController.signal.reason
          throw reason instanceof Error ? reason : new TaskCancelledError(entry.id, String(reason ?? 'aborted'))
        }
      },
    }

    let runPromise: Promise<void> | undefined
    runPromise = (async () => {
      try {
        const output = await entry.run(execCtx)
        // Gate 3: Final generation & cancellation check even if `run` forgot to call `assertCommitAllowed()`
        const liveGen = this.getGeneration(entry.scopeKey)
        if (liveGen !== entry.expectedGeneration) {
          throw new StaleGenerationError(entry.scopeKey, entry.expectedGeneration, liveGen)
        }
        if (entry.abortKind === 'preempt') {
          throw new PreemptedByForegroundError(entry.id)
        }
        if (entry.abortKind === 'cancel') {
          throw new TaskCancelledError(entry.id, entry.abortReason)
        }
        if (entry.abortKind === 'dispose' || this.disposed) {
          throw new SchedulerDisposedError()
        }

        this.running.delete(entry.id)
        this.detachExternalSignal(entry)
        this.completedCount += 1
        entry.resolve(output)
      } catch (err) {
        this.running.delete(entry.id)

        const liveGen = this.getGeneration(entry.scopeKey)
        const isStale =
          entry.abortKind === 'stale' ||
          err instanceof StaleGenerationError ||
          liveGen !== entry.expectedGeneration

        if (this.disposed || entry.abortKind === 'dispose') {
          this.detachExternalSignal(entry)
          entry.reject(err instanceof SchedulerDisposedError ? err : new SchedulerDisposedError())
        } else if (isStale) {
          this.detachExternalSignal(entry)
          this.staleAbortedCount += 1
          entry.reject(
            err instanceof StaleGenerationError
              ? err
              : new StaleGenerationError(entry.scopeKey, entry.expectedGeneration, liveGen),
          )
        } else if (entry.abortKind === 'cancel' || entry.externalSignal?.aborted) {
          this.detachExternalSignal(entry)
          this.cancelledCount += 1
          entry.reject(err instanceof TaskCancelledError ? err : new TaskCancelledError(entry.id, entry.abortReason))
        } else if (entry.abortKind === 'preempt' || err instanceof PreemptedByForegroundError) {
          this.preemptedCount += 1
          if (entry.onPreempt === 'requeue' && entry.preemptCount < entry.maxPreemptRequeues) {
            entry.preemptCount += 1
            entry.startedAt = undefined
            entry.abortController = undefined
            entry.abortKind = undefined
            this.insertIntoQueue(entry, true)
          } else {
            this.detachExternalSignal(entry)
            this.cancelledCount += 1
            entry.reject(
              err instanceof PreemptedByForegroundError ? err : new PreemptedByForegroundError(entry.id),
            )
          }
        } else {
          this.detachExternalSignal(entry)
          this.failedCount += 1
          entry.reject(err)
        }
      } finally {
        if (runPromise !== undefined) {
          this.activeRunPromises.delete(runPromise)
        }
        this.notifyChanged()
        this.pump()
      }
    })()

    this.activeRunPromises.add(runPromise)
  }

  private detachExternalSignal(entry: InternalTaskEntry): void {
    if (entry.externalSignal && entry.externalAbortListener) {
      entry.externalSignal.removeEventListener('abort', entry.externalAbortListener)
      entry.externalAbortListener = undefined
    }
  }

  private toSummary(entry: InternalTaskEntry): BackgroundTaskSummary {
    return {
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      scopeKey: entry.scopeKey,
      expectedGeneration: entry.expectedGeneration,
      priority: entry.priority,
      preemptible: entry.preemptible,
      preemptCount: entry.preemptCount,
      enqueuedAt: entry.enqueuedAt,
      ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
    }
  }

  private loadPersistedGenerations(): void {
    const filePath = this.options.generationsFilePath
    if (!filePath || !existsSync(filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof val === 'number' && Number.isInteger(val) && val >= 1) {
            this.generations.set(key, val)
          }
        }
      }
    } catch {
      // Ignore corrupted state file and start fresh monotonically
    }
  }

  private persistGenerationsBestEffort(): void {
    const filePath = this.options.generationsFilePath
    if (!filePath) return
    const obj: Record<string, number> = {}
    for (const [k, v] of this.generations.entries()) {
      obj[k] = v
    }
    try {
      writeJsonAtomic(filePath, obj)
    } catch {
      // Best-effort persistence
    }
  }

  private notifyChanged(): void {
    this.options.onChange?.()
  }
}
