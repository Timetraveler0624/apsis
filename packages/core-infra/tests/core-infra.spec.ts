import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import CoreInfraPlugin, {
  APSIS_MULTIPLEX_SNAPSHOT_PATH,
  APSIS_MULTIPLEX_STREAM_PATH,
  AuxiliaryModelGateway,
  AuxiliaryModelUnconfiguredError,
  BackgroundTaskScheduler,
  BackgroundUsageLedger,
  DailyBackgroundBudgetExceededError,
  estimateModelCallCostUsd,
  mountCoreInfraWebRoutes,
  normalizeDisjointTokenUsage,
  PreemptedByForegroundError,
  StaleGenerationError,
  TaskCancelledError,
  writeUtf8AtomicSync,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('BackgroundTaskScheduler: Foreground Yielding, Commit Latch & Generation Fencing', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-core-infra-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preempts running task when foreground turns busy and resumes cleanly after cooldown', async () => {
    let cooldownMs = 40
    const scheduler = new BackgroundTaskScheduler({
      getYieldCooldownMs: () => cooldownMs,
      getMaxConcurrent: () => 1,
    })

    const events: string[] = []
    let firstAttemptEnteredResolve!: () => void
    const firstAttemptEntered = new Promise<void>(res => {
      firstAttemptEnteredResolve = res
    })

    const handle = scheduler.enqueue({
      id: 'dream_1',
      kind: 'memory:dreaming',
      label: 'Consolidate episodic items',
      scopeKey: 'agent:liora',
      preemptible: true,
      async run(ctx) {
        events.push(`start:attempt-${String(ctx.attempt)}`)
        if (ctx.attempt === 1) {
          firstAttemptEnteredResolve()
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true })
          })
        }
        ctx.assertCommitAllowed()
        events.push(`done:attempt-${String(ctx.attempt)}`)
        return 'consolidated-ok'
      },
    })

    await firstAttemptEntered
    expect(scheduler.getSnapshot().runningTasks).toHaveLength(1)

    // User sends a foreground message -> preempt immediately
    scheduler.notifyForegroundActivity(true)
    await sleep(15)

    const midSnap = scheduler.getSnapshot()
    expect(midSnap.foregroundBusy).toBe(true)
    expect(midSnap.runningTasks).toHaveLength(0)
    expect(midSnap.queuedTasks).toHaveLength(1)
    expect(midSnap.stats.preemptedCount).toBe(1)

    // Non-preemptible urgent task can still run while foreground is busy
    const urgentHandle = scheduler.enqueue({
      id: 'urgent_handoff',
      kind: 'memory:handoff',
      label: 'Lazy handoff flush',
      preemptible: false,
      priority: 'high',
      async run() {
        events.push('urgent:ran')
        return 42
      },
    })
    expect(await urgentHandle.result).toBe(42)

    // Foreground finishes -> enters cooldown -> resumes dream_1
    scheduler.notifyForegroundActivity(false)
    expect(scheduler.isYieldCooldownActive).toBe(true)

    const finalOutput = await handle.result
    expect(finalOutput).toBe('consolidated-ok')
    expect(events).toEqual(['start:attempt-1', 'urgent:ran', 'start:attempt-2', 'done:attempt-2'])
    expect(scheduler.getSnapshot().recentFinishedTasks[0]?.status).toBe('completed')

    cooldownMs = 0
    await scheduler.dispose()
  })

  it('never re-runs or fails a task that already passed its commit barrier (P1-2)', async () => {
    const scheduler = new BackgroundTaskScheduler({
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })

    let executionCount = 0
    let committedResolve!: () => void
    const committedGate = new Promise<void>(res => {
      committedResolve = res
    })

    const handle = scheduler.enqueue({
      id: 'dream_commit_safe',
      kind: 'memory:dreaming',
      label: 'Dreaming with post-commit index refresh',
      scopeKey: 'agent:liora',
      async run(ctx) {
        executionCount += 1
        ctx.commit(() => {
          // Synchronous disk write succeeded!
        })
        committedResolve()
        // Simulate async post-commit cleanup (e.g. awaiting worker index sync)
        await sleep(35)
        return 'committed-once'
      },
    })

    await committedGate
    // Preempt AND bump generation AFTER disk commit already happened
    scheduler.notifyForegroundActivity(true)
    scheduler.bumpGeneration('agent:liora')

    const result = await handle.result
    expect(result).toBe('committed-once')
    expect(executionCount).toBe(1)
    expect(scheduler.getSnapshot().queuedTasks).toHaveLength(0)

    // Reject accidental async/thenable functions passed to synchronous `commit()` without latching committed
    // AND swallow any late rejection on that returned Promise so `installFailLoud` never triggers `unhandledRejection`
    let unhandledCount = 0
    const onUnhandled = (): void => {
      unhandledCount += 1
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      scheduler.notifyForegroundActivity(false)
      const badAsyncCommit = scheduler.enqueue({
        id: 'bad_async_commit',
        kind: 'test',
        label: 'Async commit misuse guard',
        async run(ctx) {
          return (ctx.commit as unknown as (fn: () => unknown) => unknown)(
            () =>
              new Promise((_, rej) => {
                setTimeout(() => rej(new Error('late async rejection')), 15)
              }),
          )
        },
      })
      await expect(badAsyncCommit.result).rejects.toBeInstanceOf(TypeError)
      await sleep(35)
      expect(unhandledCount).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    await scheduler.dispose()
  })

  it('upgrades mid-preemption cancel() to terminal cancellation and avoids double-counting stats (P1-3)', async () => {
    const scheduler = new BackgroundTaskScheduler({
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })

    let enteredResolve!: () => void
    const entered = new Promise<void>(res => {
      enteredResolve = res
    })
    let releaseRunResolve!: () => void
    const releaseRun = new Promise<void>(res => {
      releaseRunResolve = res
    })

    const handle = scheduler.enqueue({
      id: 'mid_preempt_cancel',
      kind: 'test',
      label: 'Preempted then explicitly cancelled before exit',
      async run() {
        enteredResolve()
        await releaseRun
        return 'done'
      },
    })

    await entered
    // 1. Trigger foreground preemption while `run` is still winding down
    scheduler.notifyForegroundActivity(true)
    // 2. Explicitly cancel via handle while `abortKind === 'preempt'`
    expect(handle.cancel('User deleted target')).toBe(true)
    releaseRunResolve()

    await expect(handle.result).rejects.toBeInstanceOf(TaskCancelledError)
    scheduler.notifyForegroundActivity(false)
    await sleep(15)
    expect(scheduler.getSnapshot().queuedTasks).toHaveLength(0)
    expect(scheduler.getSnapshot().stats.cancelledCount).toBe(1)
    expect(scheduler.getSnapshot().stats.preemptedCount).toBe(0)

    // Also verify maxPreemptRequeues = 0 counts once in cancelledCount without inflating preemptedCount
    const zeroRetry = scheduler.enqueue({
      id: 'no_requeue',
      kind: 'test',
      label: 'Zero requeue budget',
      maxPreemptRequeues: 0,
      async run(ctx) {
        await new Promise<void>((_r, rej) => {
          ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason), { once: true })
        })
      },
    })
    await sleep(10)
    scheduler.notifyForegroundActivity(true)
    await expect(zeroRetry.result).rejects.toBeInstanceOf(PreemptedByForegroundError)
    expect(scheduler.getSnapshot().stats.cancelledCount).toBe(2)
    expect(scheduler.getSnapshot().stats.preemptedCount).toBe(0)

    await scheduler.dispose()
  })

  it('enforces monotonic generation fencing across queued, running, and persisted states', async () => {
    const dir = makeTempDir()
    const genPath = join(dir, 'generations.json')

    const scheduler = new BackgroundTaskScheduler({
      generationsFilePath: genPath,
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })

    expect(scheduler.getGeneration('agent:liora')).toBe(1)

    let taskStartedResolve!: () => void
    const taskStarted = new Promise<void>(res => {
      taskStartedResolve = res
    })

    let commitReached = false
    const inFlight = scheduler.enqueue({
      id: 'dream_race',
      kind: 'memory:dreaming',
      label: 'In-flight dreaming during session deletion',
      scopeKey: 'agent:liora',
      async run(ctx) {
        taskStartedResolve()
        await sleep(50)
        ctx.assertCommitAllowed()
        commitReached = true
        return 'should-never-commit'
      },
    })

    const queuedBehind = scheduler.enqueue({
      id: 'dream_queued',
      kind: 'memory:dreaming',
      label: 'Queued behind in-flight',
      scopeKey: 'agent:liora',
      async run() {
        return 'should-never-start'
      },
    })

    const otherScopeTask = scheduler.enqueue({
      id: 'clair_task',
      kind: 'memory:dreaming',
      label: 'Clair independent dreaming',
      scopeKey: 'agent:clair',
      async run() {
        await sleep(10)
        return 'clair-ok'
      },
    })

    await taskStarted
    const nextGen = scheduler.bumpGeneration('agent:liora')
    expect(nextGen).toBe(2)

    await expect(inFlight.result).rejects.toBeInstanceOf(StaleGenerationError)
    await expect(queuedBehind.result).rejects.toBeInstanceOf(StaleGenerationError)
    expect(commitReached).toBe(false)
    expect(await otherScopeTask.result).toBe('clair-ok')

    await scheduler.dispose()

    const restarted = new BackgroundTaskScheduler({
      generationsFilePath: genPath,
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })
    expect(restarted.getGeneration('agent:liora')).toBe(2)
    await restarted.dispose()
  })

  it('retries atomic rename on transient Windows EBUSY/EPERM locks before succeeding (P0-2)', () => {
    const dir = makeTempDir()
    const targetFile = join(dir, 'locked.json')
    let attempts = 0

    writeUtf8AtomicSync(targetFile, '{"ok":true}\n', {
      forceRetryOnLock: true,
      backoffScheduleMs: [5, 10, 15],
      renameImpl(src, dest) {
        attempts += 1
        if (attempts < 3) {
          const err = Object.assign(new Error('File locked by sync client'), {
            code: attempts === 1 ? 'EBUSY' : 'EPERM',
          })
          throw err
        }
        const content = readFileSync(src, 'utf8')
        rmSync(src, { force: true })
        writeUtf8AtomicSync(dest, content, { forceRetryOnLock: false })
      },
    })

    expect(attempts).toBe(3)
    expect(readFileSync(targetFile, 'utf8')).toBe('{"ok":true}\n')
  })
})

describe('BackgroundUsageLedger, Pricing Disambiguation & Multiplexed SSE Hub', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('accurately prices newer sub-models (Opus 4.5 vs Opus 4) and paginates usage records', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ledger-test-'))
    tempDirs.push(dir)
    const ledgerFile = join(dir, 'usage.json')

    const breakdown = normalizeDisjointTokenUsage({
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    })
    // Opus 4.5 is $5/1M input, whereas legacy Opus 4 is $15/1M input
    expect(estimateModelCallCostUsd('claude-opus-4-5-20251101', breakdown)).toBe(5)
    expect(estimateModelCallCostUsd('claude-opus-4-20250514', breakdown)).toBe(15)
    expect(estimateModelCallCostUsd('custom-local-llama-8b', breakdown)).toBeNull()

    const ledger = new BackgroundUsageLedger({ storageFilePath: ledgerFile })
    ledger.record({
      category: 'memory:dreaming',
      slot: 'organizer',
      provider: 'google',
      model: 'gemini-2.5-flash',
      scopeKey: 'agent:liora',
      durationMs: 620,
      status: 'ok',
      usage: { inputTokens: 2000, cacheReadTokens: 8000, outputTokens: 500 },
    })
    ledger.record({
      category: 'group:router',
      slot: 'judge',
      provider: 'ollama',
      model: 'qwen3-4b-local',
      durationMs: 95,
      status: 'ok',
      usage: { inputTokens: 300, outputTokens: 20 },
    })

    const rehydrated = new BackgroundUsageLedger({ storageFilePath: ledgerFile })
    const snap = rehydrated.getSnapshot()
    expect(snap.totals.callCount).toBe(2)
    expect(snap.recordCount).toBe(2)
    expect('recentRecords' in snap).toBe(false)

    const page = rehydrated.getRecordsPage(0, 1)
    expect(page.total).toBe(2)
    expect(page.records).toHaveLength(1)
    expect(page.records[0]?.category).toBe('group:router')
  })

  it('resolves auxiliary model slots with fallback and streams via BlockAssembler into ledger', async () => {
    const ledger = new BackgroundUsageLedger()
    let configuredOrganizer = { provider: '', model: '' }
    let defaultFallback: { provider: string; model: string } | null = null

    const fakeLlm = {
      async prepareCall(cfg: { provider: string; model: string; maxTokens?: number; temperature?: number }) {
        return {
          config: cfg,
          async *stream(): AsyncIterable<StreamChunk> {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: '{"ops":[' }
            yield { type: 'text-delta', index: 0, text: ']}' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"ops":[]}' } }
            yield {
              type: 'usage',
              usage: { inputTokens: 400, cacheReadTokens: 600, outputTokens: 50 },
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    } as unknown as LlmRuntime

    const gateway = new AuxiliaryModelGateway({
      getConfiguredSlot: slotId => (slotId === 'organizer' ? configuredOrganizer : null),
      getDefaultModelFallback: () => defaultFallback,
      getLlmRuntime: () => fakeLlm,
      ledger,
    })

    await expect(
      gateway.invoke({ category: 'memory:dreaming', slot: 'organizer', prompt: 'extract' }),
    ).rejects.toBeInstanceOf(AuxiliaryModelUnconfiguredError)

    defaultFallback = { provider: 'google', model: 'gemini-2.5-flash' }
    expect(gateway.resolveSlot('organizer')).toEqual({
      provider: 'google',
      model: 'gemini-2.5-flash',
      source: 'default_fallback',
    })

    configuredOrganizer = { provider: 'anthropic', model: 'claude-haiku-4-5' }
    const res = await gateway.invoke({
      category: 'memory:dreaming',
      slot: 'organizer',
      scopeKey: 'agent:liora',
      system: 'Output JSON only.',
      prompt: 'Summarize turn.',
    })

    expect(res.text).toBe('{"ops":[]}')
    expect(res.route.source).toBe('configured')
    expect(ledger.getSnapshot().totals.totalInputTokens).toBe(1000)

    // R2-P1-03: Daily background token budget survives 200-record ring truncation and blocks unattended calls,
    // while allowing foreground/explicit user-confirmed calls with `bypassDailyBudget: true`!
    for (let i = 0; i < 210; i += 1) {
      ledger.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        durationMs: 10,
        status: 'ok',
        usage: { inputTokens: 100, outputTokens: 20 },
      })
    }
    // 1050 + 210 * 120 = 26,250 tokens today (even though recentRecords capped at 200 -> 24,000)
    expect(ledger.getTodayTotalTokens()).toBe(26_250)
    expect(ledger.isDailyBudgetExceeded(25_000)).toBe(true)

    const budgetedGateway = new AuxiliaryModelGateway({
      getConfiguredSlot: slotId => (slotId === 'organizer' ? configuredOrganizer : null),
      getDefaultModelFallback: () => defaultFallback,
      getLlmRuntime: () => fakeLlm,
      ledger,
      getDailyTokenBudget: () => 25_000,
    })

    await expect(
      budgetedGateway.invoke({
        category: 'memory:dreaming',
        slot: 'organizer',
        prompt: 'unattended background call',
      }),
    ).rejects.toBeInstanceOf(DailyBackgroundBudgetExceededError)

    const bypassed = await budgetedGateway.invoke({
      category: 'memory:self-cognition',
      slot: 'organizer',
      prompt: 'explicit user-confirmed call',
      bypassDailyBudget: true,
    })
    expect(bypassed.text).toBe('{"ops":[]}')
  })

  it('multiplexes multiple plugin topics over a single authenticated /api/apsis/stream connection', async () => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const fakeWebServer = {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(route.path, route.handler)
        return () => {
          routes.delete(route.path)
        }
      },
    } as unknown as WebServer

    let memoryItems = 3
    const bridge = mountCoreInfraWebRoutes({
      webServer: fakeWebServer,
      getCoreSnapshot: () => ({
        revision: 1,
        runtime: { version: '0.1.0', profileName: 'apsis', startedAt: 1 },
        scheduler: {
          revision: 1,
          foregroundBusy: false,
          yieldCooldownActive: false,
          maxConcurrent: 1,
          yieldCooldownMs: 1500,
          runningTasks: [],
          queuedTasks: [],
          recentFinishedTasks: [],
          generations: {},
          stats: {
            completedCount: 0,
            preemptedCount: 0,
            staleAbortedCount: 0,
            cancelledCount: 0,
            failedCount: 0,
          },
        },
        modelSlots: {
          revision: 1,
          organizer: { slotId: 'organizer', configured: null, effective: null },
          judge: { slotId: 'judge', configured: null, effective: null },
        },
        usage: {
          revision: 1,
          totals: {
            callCount: 0,
            errorCount: 0,
            abortedCount: 0,
            uncachedInputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalInputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            estimatedCostUsd: 0,
            unpricedCallCount: 0,
          },
          byCategory: {},
          byModel: {},
          recordCount: 0,
          updatedAt: 1,
        },
        lastError: null,
      }),
      getUsageRecordsPage: () => ({ offset: 0, limit: 50, total: 0, records: [] }),
      rejectUnauthorized: req => (req.headers['x-auth'] === 'ok' ? undefined : 401),
      throttleMs: 25,
    })

    bridge.registerTopic('memory', () => ({ activeItems: memoryItems }))

    const server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const h = routes.get(pathname)
      if (!h) {
        res.writeHead(404).end()
        return
      }
      h(req, res)
    })

    await new Promise<void>(res => server.listen(0, '127.0.0.1', () => res()))
    const port = (server.address() as { port: number }).port

    try {
      // Unauthenticated request -> 401 fail-closed
      const unauth = await fetch(`http://127.0.0.1:${String(port)}${APSIS_MULTIPLEX_SNAPSHOT_PATH}`)
      expect(unauth.status).toBe(401)

      // Authenticated snapshot -> contains both `core-infra` and `memory` topics!
      const authSnap = await fetch(
        `http://127.0.0.1:${String(port)}${APSIS_MULTIPLEX_SNAPSHOT_PATH}`,
        { headers: { 'x-auth': 'ok' } },
      )
      expect(authSnap.status).toBe(200)
      const body = (await authSnap.json()) as {
        topics: Record<string, { revision: number; data: { activeItems?: number } }>
      }
      expect(body.topics['core-infra']?.revision).toBe(1)
      expect(body.topics['memory']?.data.activeItems).toBe(3)

      // Open single SSE stream -> receives welcome + dirty topic delta
      const streamResp = await fetch(
        `http://127.0.0.1:${String(port)}${APSIS_MULTIPLEX_STREAM_PATH}`,
        { headers: { 'x-auth': 'ok' } },
      )
      expect(streamResp.status).toBe(200)
      const reader = streamResp.body!.getReader()
      const dec = new TextDecoder()

      const firstChunk = dec.decode((await reader.read()).value)
      expect(firstChunk).toContain('"type":"welcome"')
      expect(firstChunk).toContain('"memory"')

      memoryItems = 9
      bridge.publishTopic('memory')
      const secondChunk = dec.decode((await reader.read()).value)
      expect(secondChunk).toContain('"type":"topic"')
      expect(secondChunk).toContain('"topic":"memory"')
      expect(secondChunk).toContain('"activeItems":9')

      // Topic producer throwing emits `error` field WITHOUT setting `data` (never overwrites valid client snapshot)
      bridge.registerTopic('broken-topic', () => {
        throw new Error('Producer read boom')
      })
      const thirdChunk = dec.decode((await reader.read()).value)
      expect(thirdChunk).toContain('"topic":"broken-topic"')
      expect(thirdChunk).toContain('"error":"Producer read boom"')
      expect(thirdChunk).not.toContain('"data":')

      await reader.cancel()
    } finally {
      bridge.dispose()
      await new Promise<void>(res => server.close(() => res()))
    }
  })
})

describe('@apsis-ai/core-infra Cordis Plugin Integration', () => {
  it('mounts apsisCoreInfra + apsisRuntime, tracks errors safely, and awaits scheduler dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-plugin-test-'))
    const ctx = new Context()

    try {
      const fork = ctx.plugin(CoreInfraPlugin, {
        version: '0.1.0-phase2a',
        storageDir: dir,
        organizerModel: { provider: 'google', model: 'gemini-2.5-flash' },
        judgeModel: { provider: '', model: '' },
        yieldCooldownMs: 20,
        maxConcurrentTasks: 1,
      })

      await sleep(30)
      expect(ctx.apsisCoreInfra).toBeDefined()
      expect(ctx.apsisRuntime).toBeDefined()
      ctx.apsisCoreInfra.reportError('test:probe', new Error('Simulated non-fatal warning'))
      expect(ctx.apsisCoreInfra.getSnapshot().lastError?.where).toBe('test:probe')
      ctx.apsisCoreInfra.clearLastError()
      expect(ctx.apsisCoreInfra.getSnapshot().lastError).toBeNull()

      fork.dispose()
      await sleep(30)
      expect((ctx as unknown as { get(k: string): unknown }).get('apsisCoreInfra')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
