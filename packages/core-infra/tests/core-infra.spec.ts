import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { afterEach, describe, expect, it } from 'vitest'
import CoreInfraPlugin, {
  APSIS_MULTIPLEX_SNAPSHOT_PATH,
  APSIS_MULTIPLEX_STREAM_PATH,
  APSIS_SESSION_TITLE_PROVIDER_ID,
  AuxiliaryModelGateway,
  AuxiliaryModelUnconfiguredError,
  BackgroundTaskScheduler,
  BackgroundUsageLedger,
  buildApsisSessionTitleProvider,
  CORE_INFRA_LSP_AUTO_SNAPSHOT_PATH,
  computeRecordTotalTokens,
  createApsisActionHandler,
  createApsisSnapshotHandler,
  DailyBackgroundBudgetExceededError,
  estimateModelCallCostUsd,
  inferUsageBudgetClass,
  isSubpathOrSameCanonical,
  mountCoreInfraWebRoutes,
  normalizeDisjointTokenUsage,
  PreemptedByForegroundError,
  registerApsisSessionTitleProvider,
  resolveConnectionRequestAdmission,
  StaleGenerationError,
  TaskCancelledError,
  validateApsisExternalPath,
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
      expect(ctx.apsisCoreInfra.getAutoCompactionThresholdRatio()).toBe(0.3)
      expect(ctx.apsisCoreInfra.getSnapshot().compaction).toEqual({
        autoThresholdRatio: 0.3,
        defaultThresholdRatio: 0.3,
        minThresholdRatio: 0.15,
        maxThresholdRatio: 0.85,
      })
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

  it('tracks live volatile autoCompactionThresholdRatio updates and clamps into [0.15, 0.85]', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-plugin-compaction-vol-'))
    const ctx = new Context()
    let ratio = 0.45

    try {
      const fork = ctx.plugin(childCtx => {
        CoreInfraPlugin.apply(childCtx, {
          version: '0.1.0-test',
          storageDir: dir,
          autoCompactionThresholdRatio: { get: () => ratio } as never,
        })
      })

      await sleep(30)
      expect(ctx.apsisCoreInfra.getAutoCompactionThresholdRatio()).toBe(0.45)
      expect(ctx.apsisCoreInfra.getSnapshot().compaction?.autoThresholdRatio).toBe(0.45)

      // Clamp below min & above max
      ratio = 0.05
      expect(ctx.apsisCoreInfra.getAutoCompactionThresholdRatio()).toBe(0.15)
      ratio = 0.95
      expect(ctx.apsisCoreInfra.getAutoCompactionThresholdRatio()).toBe(0.85)
      ratio = 0.25
      ;(ctx as unknown as { emit(event: string): void }).emit('loader/volatile-update')
      expect(ctx.apsisCoreInfra.getSnapshot().compaction?.autoThresholdRatio).toBe(0.25)

      fork.dispose()
      await sleep(30)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Phase 3 Review Batch 1: Budget Isolation (§5-②), Reasoning Token Accounting (W-P2-04) & Shared HTTP Action Helper', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('does not double-count reasoningTokens (subset of outputTokens) and accounts per-call extraCostUsd (W-P2-04)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ledger-reasoning-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'usage.json')
    const ledger = new BackgroundUsageLedger({ storageFilePath: filePath })

    // OpenAI / DSH invariant: outputTokens=1700 already includes reasoningTokens=1500 -> real total is 2700
    const rec = ledger.record({
      category: 'web:grounding',
      slot: 'custom',
      provider: 'openai',
      model: 'gpt-4.1-mini',
      durationMs: 120,
      status: 'ok',
      usage: { inputTokens: 1000, outputTokens: 1700, reasoningTokens: 1500 },
      extraCostUsd: 0.01,
    })

    expect(computeRecordTotalTokens(rec)).toBe(2700)
    expect(ledger.getTodayTotalTokens()).toBe(2700)
    expect(ledger.getTodayForegroundTokens()).toBe(2700)
    expect(ledger.getTodayBackgroundTokens()).toBe(0)
    // Token cost: (1000 * 0.4 + 1700 * 1.6) / 1e6 = 0.00312, plus $0.01 search surcharge = 0.01312
    expect(rec.estimatedCostUsd).toBeCloseTo(0.01312, 8)
    expect(rec.budgetClass).toBe('foreground')

    const reloaded = new BackgroundUsageLedger({ storageFilePath: filePath })
    expect(reloaded.getTodayTotalTokens()).toBe(2700)
    expect(reloaded.getTodayForegroundTokens()).toBe(2700)
    expect(reloaded.getTodayBackgroundTokens()).toBe(0)
  })

  it('isolates foreground auxiliary calls from the daily background Dreaming token budget (§5-②)', async () => {
    expect(inferUsageBudgetClass('web:grounding')).toBe('foreground')
    expect(inferUsageBudgetClass('group:router')).toBe('foreground')
    expect(inferUsageBudgetClass('group:compaction')).toBe('foreground')
    expect(inferUsageBudgetClass('agent:handoff')).toBe('foreground')
    expect(inferUsageBudgetClass('memory:dreaming')).toBe('background')
    expect(inferUsageBudgetClass('memory:embedding')).toBe('background')

    let fgBudget = 0
    const ledger = new BackgroundUsageLedger({
      getDailyTokenBudget: () => 5_000,
      getDailyForegroundTokenBudget: () => fgBudget,
    })

    const fakeLlm = {
      async prepareCall(cfg: { provider: string; model: string }) {
        return {
          config: cfg,
          async *stream(): AsyncIterable<StreamChunk> {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
            yield { type: 'usage', usage: { inputTokens: 2000, outputTokens: 1000 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    } as unknown as LlmRuntime

    const gateway = new AuxiliaryModelGateway({
      getConfiguredSlot: () => ({ provider: 'mock', model: 'm' }),
      getDefaultModelFallback: () => null,
      getLlmRuntime: () => fakeLlm,
      getDailyTokenBudget: () => 5_000,
      getDailyForegroundTokenBudget: () => fgBudget,
      ledger,
    })

    // 1. Heavy foreground web/group usage (20,000 tokens >> 5,000 background cap) must NOT trip Dreaming!
    ledger.record({
      category: 'web:grounding',
      slot: 'custom',
      provider: 'google',
      model: 'gemini-2.5-flash',
      durationMs: 50,
      status: 'ok',
      usage: { inputTokens: 15_000, outputTokens: 5_000 },
    })
    expect(ledger.getTodayForegroundTokens()).toBe(20_000)
    expect(ledger.getTodayBackgroundTokens()).toBe(0)
    expect(ledger.isDailyBudgetExceeded()).toBe(false)

    // Background Dreaming calls still proceed normally
    const bg1 = await gateway.invoke({ category: 'memory:dreaming', slot: 'organizer', prompt: 'dream 1' })
    expect(bg1.text).toBe('ok')
    expect(ledger.getTodayBackgroundTokens()).toBe(3_000)
    expect(ledger.isDailyBudgetExceeded()).toBe(false)

    const bg2 = await gateway.invoke({ category: 'memory:dreaming', slot: 'organizer', prompt: 'dream 2' })
    expect(bg2.text).toBe('ok')
    expect(ledger.getTodayBackgroundTokens()).toBe(6_000)
    expect(ledger.isDailyBudgetExceeded()).toBe(true)

    // 2. Now background Dreaming is tripped, BUT foreground router/compaction/handoff keep working!
    await expect(
      gateway.invoke({ category: 'memory:dreaming', slot: 'organizer', prompt: 'dream 3' }),
    ).rejects.toMatchObject({ name: 'DailyBackgroundBudgetExceededError', budgetClass: 'background' })

    const fgRes = await gateway.invoke({ category: 'group:router', slot: 'judge', prompt: 'route' })
    expect(fgRes.text).toBe('ok')
    expect(fgRes.ledgerRecord.budgetClass).toBe('foreground')

    // 3. Optional foreground cap independently enforces foreground calls when configured > 0
    fgBudget = 20_000
    expect(ledger.isDailyForegroundBudgetExceeded()).toBe(true)
    await expect(
      gateway.invoke({ category: 'agent:handoff', slot: 'judge', prompt: 'handoff' }),
    ).rejects.toMatchObject({ name: 'DailyBackgroundBudgetExceededError', budgetClass: 'foreground' })

    const snap = ledger.getSnapshot()
    expect(snap.todayBackgroundTokens).toBe(6_000)
    expect(snap.todayForegroundTokens).toBe(23_000)
    expect(snap.todayTokens).toBe(29_000)
    expect(snap.byBudgetClass?.background.callCount).toBe(2)
    expect(snap.byBudgetClass?.foreground.callCount).toBe(2)
  })

  it('standardizes HTTP snapshot & action validation (401/405/415/413/400) and shields raw internal TypeErrors', async () => {
    const callMock = async (
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
      opts: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      const req = Readable.from(opts.body ? [Buffer.from(opts.body)] : []) as unknown as IncomingMessage
      Object.assign(req, {
        method: opts.method ?? 'POST',
        url: '/api/test',
        headers: opts.headers ?? {},
      })
      const mockRes = {
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: '',
        setHeader(k: string, v: string) {
          this.headers[k.toLowerCase()] = v
        },
        end(b?: string) {
          this.body = String(b ?? '')
        },
      }
      await handler(req, mockRes as unknown as ServerResponse)
      return {
        status: mockRes.statusCode,
        headers: mockRes.headers,
        body: JSON.parse(mockRes.body) as Record<string, unknown>,
      }
    }

    const snapHandler = createApsisSnapshotHandler({
      rejectUnauthorized: req => (req.headers['x-auth'] === 'ok' ? undefined : 401),
      getSnapshot: () => ({ healthy: true }),
    })

    expect((await callMock(snapHandler, { method: 'GET' })).status).toBe(401)
    const delSnap = await callMock(snapHandler, { method: 'DELETE', headers: { 'x-auth': 'ok' } })
    expect(delSnap.status).toBe(405)
    expect(delSnap.headers.allow).toBe('GET')
    const okSnap = await callMock(snapHandler, { method: 'GET', headers: { 'x-auth': 'ok' } })
    expect(okSnap.status).toBe(200)
    expect(okSnap.body.healthy).toBe(true)

    const actionHandler = createApsisActionHandler<{ action: string; count?: number; nullableField?: string | null }>({
      rejectUnauthorized: req => (req.headers['x-auth'] === 'ok' ? undefined : 503),
      maxBodyBytes: 256,
      actionSchemas: {
        update: {
          schema: z.object({
            action: z.const('update').required(),
            count: z.number().min(1).required(),
            nullableField: z.string(),
          }),
          allowNullPaths: ['nullableField'],
        },
        explode: z.object({ action: z.const('explode').required() }),
      },
      async dispatch(payload) {
        if (payload.action === 'explode') {
          throw new TypeError("Cannot read properties of null (reading 'secretInternal')")
        }
        return { echoed: payload.count, nullableField: payload.nullableField ?? null }
      },
    })

    const authHeaders = { 'x-auth': 'ok', 'content-type': 'application/json' }
    expect((await callMock(actionHandler, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(503)
    expect((await callMock(actionHandler, { method: 'GET', headers: authHeaders })).status).toBe(405)
    expect((await callMock(actionHandler, { method: 'POST', headers: { 'x-auth': 'ok', 'content-type': 'text/plain' }, body: '{"action":"update","count":1}' })).status).toBe(415)
    expect((await callMock(actionHandler, { method: 'POST', headers: { 'x-auth': 'ok' }, body: '{"action":"update","count":1}' })).status).toBe(415)
    expect((await callMock(actionHandler, { method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'update', count: 1, pad: 'x'.repeat(400) }) })).status).toBe(413)
    expect((await callMock(actionHandler, { method: 'POST', headers: authHeaders, body: '{"action":' })).status).toBe(400)
    expect((await callMock(actionHandler, { method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'nope' }) })).status).toBe(400)
    // Wrong field type (`"three"` instead of number) -> 400
    expect((await callMock(actionHandler, { method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'update', count: 'three' }) })).status).toBe(400)
    // Disallowed null on non-nullable field -> 400
    expect((await callMock(actionHandler, { method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'update', count: null }) })).status).toBe(400)
    // Allowed null path passes cleanly
    const validWithNull = await callMock(actionHandler, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'update', count: 3, nullableField: null }),
    })
    expect(validWithNull.status).toBe(200)
    expect(validWithNull.body).toEqual({ ok: true, result: { echoed: 3, nullableField: null } })

    // Internal TypeError returns safe 500 without leaking raw internal message
    const exploded = await callMock(actionHandler, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'explode' }),
    })
    expect(exploded.status).toBe(500)
    expect(exploded.body.error).toBe('Internal server error')
    expect(String(exploded.body.error)).not.toContain('Cannot read properties')
  })

  it('recomputes model slots, scheduler, and usage budgets and publishes SSE topic on loader/volatile-update', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'apsis-core-infra-volatile-'))
    const ctx = new Context()
    let organizer = { provider: '', model: '' }
    let judge = { provider: '', model: '' }
    let yieldCooldownMs = 1500
    let maxConcurrentTasks = 1
    let dailyBackgroundTokenBudget = 500_000
    let dailyForegroundTokenBudget = 0

    // Mount a minimal mock webServer + connection gate so SSE publishing is exercised end-to-end
    const sseHandlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    ctx.provide('connection' as never, {
      requestRejection: () => undefined,
    } as never)
    ctx.provide('webServer' as never, {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        sseHandlers.set(route.path, route.handler)
        return () => sseHandlers.delete(route.path)
      },
    } as never)

    try {
      ctx.plugin(childCtx => {
        CoreInfraPlugin.apply(childCtx, {
          storageDir: tempDir,
          organizerModel: { get: () => organizer } as never,
          judgeModel: { get: () => judge } as never,
          yieldCooldownMs: { get: () => yieldCooldownMs } as never,
          maxConcurrentTasks: { get: () => maxConcurrentTasks } as never,
          dailyBackgroundTokenBudget: { get: () => dailyBackgroundTokenBudget } as never,
          dailyForegroundTokenBudget: { get: () => dailyForegroundTokenBudget } as never,
        })
      })

      await sleep(30)
      const core = ctx.apsisCoreInfra
      const initial = core.getSnapshot()
      expect(initial.modelSlots.organizer.configured).toBeNull()
      expect(initial.scheduler.maxConcurrent).toBe(1)
      expect(initial.scheduler.yieldCooldownMs).toBe(1500)
      expect(initial.usage.dailyTokenBudget).toBe(500_000)
      expect(initial.usage.dailyForegroundTokenBudget).toBe(0)

      // Open a mock SSE subscriber to verify `'core-infra'` push frame
      const sseChunks: string[] = []
      const sseReq = Readable.from([]) as unknown as IncomingMessage
      sseReq.method = 'GET'
      sseReq.url = APSIS_MULTIPLEX_STREAM_PATH
      sseReq.headers = {}
      const sseRes = {
        writableEnded: false,
        destroyed: false,
        writeHead: () => sseRes,
        flushHeaders: () => {},
        write: (chunk: string) => {
          sseChunks.push(chunk)
          return true
        },
        once: () => {},
        end: () => {
          sseRes.writableEnded = true
        },
      } as unknown as ServerResponse
      sseHandlers.get(APSIS_MULTIPLEX_STREAM_PATH)?.(sseReq, sseRes)
      expect(sseChunks.length).toBe(1) // welcome frame

      const observed: Array<ReturnType<typeof core.getSnapshot>> = []
      const unsub = core.subscribe(snap => observed.push(snap))

      // Mutate all 6 volatile fields and emit `loader/volatile-update`
      organizer = { provider: 'openai', model: 'gpt-4.1-mini' }
      judge = { provider: 'deepseek', model: 'deepseek-chat' }
      yieldCooldownMs = 400
      maxConcurrentTasks = 3
      dailyBackgroundTokenBudget = 1_200_000
      dailyForegroundTokenBudget = 250_000
      ;(ctx as unknown as { emit(name: string): void }).emit('loader/volatile-update')

      expect(observed).toHaveLength(1)
      const updated = observed[0]!
      expect(updated.revision).toBeGreaterThan(initial.revision)
      expect(updated.modelSlots.revision).toBeGreaterThan(initial.modelSlots.revision)
      expect(updated.modelSlots.organizer.configured).toEqual({ provider: 'openai', model: 'gpt-4.1-mini' })
      expect(updated.modelSlots.judge.configured).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
      expect(updated.scheduler.maxConcurrent).toBe(3)
      expect(updated.scheduler.yieldCooldownMs).toBe(400)
      expect(updated.usage.dailyTokenBudget).toBe(1_200_000)
      expect(updated.usage.dailyForegroundTokenBudget).toBe(250_000)

      // Wait for throttled SSE flush (150ms default) and verify pushed `'core-infra'` topic frame
      await sleep(220)
      const topicFrameRaw = sseChunks.find(c => c.includes('"type":"topic"') && c.includes('"topic":"core-infra"'))
      expect(topicFrameRaw).toBeDefined()
      const frame = JSON.parse(topicFrameRaw!.replace(/^data:\s*/, '').trim()) as {
        data: {
          modelSlots: { organizer: { configured: { model: string } } }
          scheduler: { maxConcurrent: number }
          usage: { dailyTokenBudget: number; dailyForegroundTokenBudget: number }
        }
      }
      expect(frame.data.modelSlots.organizer.configured.model).toBe('gpt-4.1-mini')
      expect(frame.data.scheduler.maxConcurrent).toBe(3)
      expect(frame.data.usage.dailyTokenBudget).toBe(1_200_000)
      expect(frame.data.usage.dailyForegroundTokenBudget).toBe(250_000)

      unsub()
    } finally {
      await ctx.fiber.dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('[P2-13] reschedules or immediately releases active scheduler cooldown when yieldCooldownMs shrinks to a smaller non-zero value', async () => {
    let cooldownMs = 2000
    const scheduler = new BackgroundTaskScheduler({
      getYieldCooldownMs: () => cooldownMs,
      getMaxConcurrent: () => 1,
    })

    try {
      // Trigger foreground busy -> idle so a 2000ms cooldown timer is armed
      scheduler.notifyForegroundActivity(true)
      scheduler.notifyForegroundActivity(false)
      expect(scheduler.getSnapshot().yieldCooldownActive).toBe(true)

      let ranAt: number | null = null
      const t0 = Date.now()
      const handle = scheduler.enqueue({
        kind: 'test:cooldown-shrink',
        label: 'Cooldown shrink test',
        preemptible: true,
        run: async () => {
          ranAt = Date.now()
          return 'ok'
        },
      })

      await sleep(15)
      expect(ranAt).toBeNull()

      // Shrink cooldown from 2000ms -> 5ms (still non-zero!) and notifyConfigUpdated()
      cooldownMs = 5
      scheduler.notifyConfigUpdated()

      const res = await handle.result
      expect(res).toBe('ok')
      expect(ranAt).not.toBeNull()
      // Must release promptly instead of waiting out the original 2000ms timer
      expect((ranAt ?? 0) - t0).toBeLessThan(350)
      expect(scheduler.getSnapshot().yieldCooldownActive).toBe(false)
    } finally {
      await scheduler.dispose()
    }
  })

  it('[P2-5a] preserves monotonic SSE topic revision across unregistration and re-registration (e.g. ui-weather hot-reload)', async () => {
    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const webServer = {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        handlers.set(route.path, route.handler)
        return () => handlers.delete(route.path)
      },
    } as never

    const bridge = mountCoreInfraWebRoutes({
      webServer,
      getCoreSnapshot: () => ({ ok: true }) as never,
      getUsageRecordsPage: () => ({ offset: 0, limit: 20, total: 0, records: [] }),
      rejectUnauthorized: () => undefined,
      throttleMs: 20,
    })

    try {
      const sseChunks: string[] = []
      const sseReq = Readable.from([]) as unknown as IncomingMessage
      sseReq.method = 'GET'
      sseReq.url = APSIS_MULTIPLEX_STREAM_PATH
      sseReq.headers = {}
      const sseRes = {
        writableEnded: false,
        destroyed: false,
        writeHead: () => sseRes,
        flushHeaders: () => {},
        write: (chunk: string) => {
          sseChunks.push(chunk)
          return true
        },
        once: () => {},
        end: () => {
          sseRes.writableEnded = true
        },
      } as unknown as ServerResponse
      handlers.get(APSIS_MULTIPLEX_STREAM_PATH)?.(sseReq, sseRes)

      let state = { seq: 'v1' }
      const unreg1 = bridge.registerTopic('ui-weather', () => state)
      state = { seq: 'v2' }
      bridge.publishTopic('ui-weather')
      state = { seq: 'v3' }
      bridge.publishTopic('ui-weather')
      await sleep(50)

      // Unregister topic (hot-disable ui-shell) and re-register (hot-re-enable ui-shell)
      unreg1()
      state = { seq: 'v4-re-enabled' }
      const unreg2 = bridge.registerTopic('ui-weather', () => state)
      await sleep(50)

      const weatherFrames = sseChunks
        .filter(c => c.includes('"topic":"ui-weather"'))
        .map(c => JSON.parse(c.replace(/^data:\s*/, '').trim()) as { revision: number; data: { seq: string } })

      expect(weatherFrames.length).toBeGreaterThanOrEqual(2)
      const firstBatchRev = weatherFrames[0]!.revision
      const reRegisteredFrame = weatherFrames.at(-1)!
      expect(reRegisteredFrame.data.seq).toBe('v4-re-enabled')
      expect(reRegisteredFrame.revision).toBeGreaterThan(firstBatchRev)
      expect(reRegisteredFrame.revision).toBe(4)

      unreg2()
    } finally {
      bridge.dispose()
    }
  })

  it('[P1-04] treats a `..foo` child directory inside a protected root as contained rather than parent traversal', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'apsis-path-guard-dotdot-'))
    try {
      const protectedRoot = join(tempDir, '.dsh')
      const dotDotChildDir = join(protectedRoot, '..foo')
      const dotDotNestedFile = join(dotDotChildDir, 'persona.md')
      const outsideSiblingDir = join(tempDir, 'outside-safe')
      const outsideDotDotSibling = join(tempDir, '..foo')
      mkdirSync(dotDotChildDir, { recursive: true })
      mkdirSync(outsideSiblingDir, { recursive: true })
      mkdirSync(outsideDotDotSibling, { recursive: true })

      // Child directory literally named `..foo` INSIDE protectedRoot MUST be detected as a subpath
      expect(isSubpathOrSameCanonical(protectedRoot, dotDotChildDir)).toBe(true)
      expect(isSubpathOrSameCanonical(protectedRoot, dotDotNestedFile)).toBe(true)
      expect(isSubpathOrSameCanonical(protectedRoot, join(protectedRoot, '..nonexistent'))).toBe(true)

      // Genuine parent and sibling directories (even sibling named `..foo`) remain outside
      expect(isSubpathOrSameCanonical(protectedRoot, dirname(protectedRoot))).toBe(false)
      expect(isSubpathOrSameCanonical(protectedRoot, outsideSiblingDir)).toBe(false)
      expect(isSubpathOrSameCanonical(protectedRoot, outsideDotDotSibling)).toBe(false)

      // validateApsisExternalPath MUST reject `..foo` inside forbidden root while allowing outside sibling
      const rejected = validateApsisExternalPath({
        rawPath: dotDotNestedFile,
        requireMarkdownExtension: true,
        forbiddenRoots: [{ rootDir: protectedRoot, label: '~/.dsh' }],
      })
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) {
        expect(rejected.reason).toBe('forbidden_root')
      }

      const allowed = validateApsisExternalPath({
        rawPath: join(outsideSiblingDir, 'persona.md'),
        requireMarkdownExtension: true,
        forbiddenRoots: [{ rootDir: protectedRoot, label: '~/.dsh' }],
      })
      expect(allowed.ok).toBe(true)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('[M0] propagates task visibility ("user" default vs "internal") into running, queued, and recentFinishedTasks snapshots', async () => {
    const scheduler = new BackgroundTaskScheduler({
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })

    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    try {
      const internalRunning = scheduler.enqueue({
        kind: 'memory:normalize-tags',
        label: 'Persist manual edits & item IDs for default',
        scopeKey: 'agent:default',
        visibility: 'internal',
        run: async () => {
          await firstGate
          return 'internal-done'
        },
      })
      const userQueued = scheduler.enqueue({
        kind: 'memory:dreaming',
        label: 'Dreaming consolidation for default',
        scopeKey: 'agent:default',
        run: async () => 'user-done',
      })

      await sleep(10)
      const midSnap = scheduler.getSnapshot()
      expect(midSnap.runningTasks).toHaveLength(1)
      expect(midSnap.runningTasks[0]?.visibility).toBe('internal')
      expect(midSnap.queuedTasks).toHaveLength(1)
      expect(midSnap.queuedTasks[0]?.visibility).toBe('user')

      releaseFirst()
      expect(await internalRunning.result).toBe('internal-done')
      expect(await userQueued.result).toBe('user-done')

      const doneSnap = scheduler.getSnapshot()
      const userRec = doneSnap.recentFinishedTasks.find(t => t.id === userQueued.id)
      const internalRec = doneSnap.recentFinishedTasks.find(t => t.id === internalRunning.id)
      expect(userRec?.visibility).toBe('user')
      expect(internalRec?.visibility).toBe('internal')
    } finally {
      releaseFirst()
      await scheduler.dispose()
    }
  })
})

describe('UX-7.4: Unified auxiliaryModel, Cross-Fiber agent-default-model Sync & Session Title Provider', () => {
  it('unifies auxiliaryModel with smooth legacy fallback and recomputes default fallback on cross-fiber app-boot/config-reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ux74-slots-'))
    const ctx = new Context()
    let defaultRoute: { provider: string; model: string } = {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }
    let auxCfg: { provider: string; model: string } = { provider: '', model: '' }
    let legacyOrgCfg: { provider: string; model: string } = {
      provider: 'google',
      model: 'gemini-2.5-flash',
    }
    let legacyJudgeCfg: { provider: string; model: string } = { provider: '', model: '' }

    try {
      ctx.provide('agentDefaultModel' as never, {
        currentSelection: () => defaultRoute,
      })

      const fork = ctx.plugin(childCtx => {
        CoreInfraPlugin.apply(childCtx, {
          version: '0.1.0-ux74',
          storageDir: dir,
          auxiliaryModel: { get: () => auxCfg } as never,
          organizerModel: { get: () => legacyOrgCfg } as never,
          judgeModel: { get: () => legacyJudgeCfg } as never,
        })
      })

      await sleep(30)

      // 1. Legacy fallback when auxiliaryModel is unset: reads organizerModel cleanly
      const snap1 = ctx.apsisCoreInfra.getSnapshot()
      expect(snap1.modelSlots.auxiliary?.configured).toEqual({
        provider: 'google',
        model: 'gemini-2.5-flash',
      })
      expect(snap1.modelSlots.organizer.configured).toEqual({
        provider: 'google',
        model: 'gemini-2.5-flash',
      })
      expect(snap1.modelSlots.judge.configured).toEqual({
        provider: 'google',
        model: 'gemini-2.5-flash',
      })

      // 2. Explicit auxiliaryModel takes precedence over legacy organizer/judge keys
      auxCfg = { provider: 'openai', model: 'gpt-4.1-mini' }
      ;(ctx as unknown as { emit(event: string): void }).emit('loader/volatile-update')
      const snap2 = ctx.apsisCoreInfra.getSnapshot()
      expect(snap2.modelSlots.auxiliary?.configured).toEqual({
        provider: 'openai',
        model: 'gpt-4.1-mini',
      })
      expect(snap2.modelSlots.organizer.effective).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1-mini',
        source: 'configured',
      })
      expect(snap2.modelSlots.judge.effective).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1-mini',
        source: 'configured',
      })

      // 3. Clearing all slots falls back to agentDefaultModel and updates live on cross-fiber app-boot/config-reload
      auxCfg = { provider: '', model: '' }
      legacyOrgCfg = { provider: '', model: '' }
      legacyJudgeCfg = { provider: '', model: '' }
      ;(ctx as unknown as { emit(event: string): void }).emit('loader/volatile-update')

      const snap3 = ctx.apsisCoreInfra.getSnapshot()
      expect(snap3.modelSlots.auxiliary?.effective).toEqual({
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        source: 'default_fallback',
      })

      let observedChange = 0
      const unsub = ctx.apsisCoreInfra.subscribe(() => {
        observedChange += 1
      })
      const revBeforeReload = ctx.apsisCoreInfra.getSnapshot().revision
      defaultRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' }

      // P2-03 regression: calling getSnapshot() BEFORE cross-fiber app-boot/config-reload fires
      // must NOT swallow the subsequent broadcast notification or revision increment!
      const intermediateSnap = ctx.apsisCoreInfra.getSnapshot()
      expect(intermediateSnap.modelSlots.auxiliary?.effective).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        source: 'default_fallback',
      })
      expect(observedChange).toBe(0)

      ;(ctx as unknown as { emit(event: string): void }).emit('app-boot/config-reload')

      const snap4 = ctx.apsisCoreInfra.getSnapshot()
      expect(snap4.revision).toBeGreaterThan(revBeforeReload)
      expect(observedChange).toBeGreaterThanOrEqual(1)
      expect(snap4.modelSlots.auxiliary?.effective).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        source: 'default_fallback',
      })
      unsub()
      fork.dispose()
      await sleep(30)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('routes session auto-title through unified auxiliaryModel (or request.route / agentDefaultModel) and records foreground usage in BackgroundUsageLedger', async () => {
    expect(inferUsageBudgetClass('session:title')).toBe('foreground')

    const preparedCalls: Array<{ provider: string; model: string }> = []
    let failNextCall = false
    const fakeLlm = {
      async prepareCall(cfg: { provider: string; model: string }) {
        preparedCalls.push({ provider: cfg.provider, model: cfg.model })
        // P1-01 regression: Match real `@deepseek-ai/dsh-llm` which returns `Object.freeze({...})`
        // with a non-configurable, non-writable `stream` own property.
        return Object.freeze({
          config: Object.freeze({ ...cfg }),
          model: Object.freeze({ provider: cfg.provider, id: cfg.model, name: cfg.model }),
          async *stream(): AsyncIterable<StreamChunk> {
            if (failNextCall) {
              throw new Error('Synthetic title provider failure')
            }
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield {
              type: 'block-end',
              index: 0,
              block: { type: 'text', text: 'Refactored Model Picker' },
            }
            yield {
              type: 'usage',
              usage: { inputTokens: 320, outputTokens: 18, cacheReadTokens: 100 },
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        })
      },
    } as unknown as LlmRuntime

    let foregroundBudget = 0
    const ledger = new BackgroundUsageLedger({
      getDailyTokenBudget: () => 500_000,
      getDailyForegroundTokenBudget: () => foregroundBudget,
    })

    let configuredAux: { provider: string; model: string } | null = {
      provider: 'google',
      model: 'gemini-2.5-flash',
    }
    let defaultFallback: { provider: string; model: string } | null = {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }

    const ctx = new Context()
    const registered: Array<{ id: string; generate: unknown }> = []
    try {
      ctx.provide('llm' as never, fakeLlm)
      ctx.provide('sessionTitle' as never, {
        register(provider: { id: string; generate: unknown }) {
          registered.push({ id: provider.id, generate: provider.generate })
          return async () => {}
        },
      })

      const disposeReg = registerApsisSessionTitleProvider(ctx, {
        ledger,
        getConfiguredAuxiliaryRoute: () => configuredAux,
        getDefaultModelFallback: () => defaultFallback,
      })
      expect(registered).toHaveLength(1)
      expect(registered[0]?.id).toBe(APSIS_SESSION_TITLE_PROVIDER_ID)
      await disposeReg()

      const provider = buildApsisSessionTitleProvider(ctx, {
        ledger,
        getConfiguredAuxiliaryRoute: () => configuredAux,
        getDefaultModelFallback: () => defaultFallback,
      })

      const makeReq = (
        text: string,
        route?: { provider: string; model: string },
      ) => ({
        session: { id: 's_title_test', append: () => {} } as never,
        messages: [{ seq: 1 as never, text }],
        ...(route ? { route } : {}),
        signal: new AbortController().signal,
      })

      // Case 1: Explicit auxiliaryModel overrides request.route
      const res1 = await provider.generate(
        makeReq('Help me redesign the model picker modal', {
          provider: 'openai',
          model: 'gpt-4.1',
        }),
      )
      expect(res1.title).toBe('Refactored Model Picker')
      expect(preparedCalls.at(-1)).toEqual({ provider: 'google', model: 'gemini-2.5-flash' })

      // Case 2: Unset auxiliaryModel follows current session request.route
      configuredAux = null
      const res2 = await provider.generate(
        makeReq('Discuss group chat compaction', {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
        }),
      )
      expect(res2.title).toBe('Refactored Model Picker')
      expect(preparedCalls.at(-1)).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      })

      // Case 3: No auxiliaryModel and no request.route -> falls back to agentDefaultModel
      const res3 = await provider.generate(makeReq('Quick greeting'))
      expect(res3.title).toBe('Refactored Model Picker')
      expect(preparedCalls.at(-1)).toEqual({
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })

      // Case 4: Ledger captured all 3 calls under category='session:title', budgetClass='foreground', slot='auxiliary'
      const page = ledger.getRecordsPage(0, 10)
      expect(page.total).toBe(3)
      for (const rec of page.records) {
        expect(rec.category).toBe('session:title')
        expect(rec.budgetClass).toBe('foreground')
        expect(rec.slot).toBe('auxiliary')
        expect(rec.status).toBe('ok')
        expect(rec.uncachedInputTokens).toBe(320)
        expect(rec.cacheReadTokens).toBe(100)
        expect(rec.totalInputTokens).toBe(420)
        expect(rec.outputTokens).toBe(18)
      }

      // Case 5: Error path records error entry into ledger and rethrows
      failNextCall = true
      await expect(provider.generate(makeReq('Trigger error'))).rejects.toThrow(
        'Synthetic title provider failure',
      )
      const afterErr = ledger.getRecordsPage(0, 10)
      expect(afterErr.total).toBe(4)
      expect(afterErr.records[0]?.status).toBe('error')
      expect(afterErr.records[0]?.category).toBe('session:title')

      // Case 6 (P2-01): When dailyForegroundTokenBudget is exceeded, silently return upstream fallback
      // title without dispatching LLM calls or appending error/usage records to the ledger.
      failNextCall = false
      foregroundBudget = 100 // Already used 3 * 438 = 1314 foreground tokens today
      expect(ledger.isDailyForegroundBudgetExceeded()).toBe(true)
      const callsBeforeGate = preparedCalls.length
      const recordsBeforeGate = ledger.getRecordsPage(0, 20).total

      const gatedWithCurrent = await provider.generate({
        ...makeReq('A very long user prompt that should not trigger an LLM call'),
        currentTitle: { title: 'Fallback Prompt Title' } as never,
      })
      expect(gatedWithCurrent.title).toBe('Fallback Prompt Title')
      expect(gatedWithCurrent.messageSeqs).toEqual([1])

      const gatedWithoutCurrent = await provider.generate(
        makeReq('Normalized fallback prompt'),
      )
      expect(gatedWithoutCurrent.title).toBe('Normalized fallback prompt')
      expect(preparedCalls.length).toBe(callsBeforeGate)
      expect(ledger.getRecordsPage(0, 20).total).toBe(recordsBeforeGate)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('UX-7.8: prices deepseek-flash & gemini-4, classifies deepseek-account quota, retroactively upgrades legacy files with dailyActivity backfill, and supports dynamic pricing resolvers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ux78-ledger-'))
    const ledgerPath = join(dir, 'apsis-background-usage.json')
    try {
      const now = Date.now()
      // Legacy file with previously unpriced deepseek-official/deepseek-flash & deepseek-account/deepseek-flash, and NO byDate
      writeFileSync(
        ledgerPath,
        JSON.stringify({
          totals: {
            callCount: 2,
            errorCount: 0,
            abortedCount: 0,
            uncachedInputTokens: 15_000,
            cacheReadTokens: 5_000,
            cacheWriteTokens: 0,
            totalInputTokens: 20_000,
            outputTokens: 3_000,
            reasoningTokens: 0,
            estimatedCostUsd: 0,
            unpricedCallCount: 2,
          },
          byCategory: {
            'memory:dreaming': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 10_000,
              cacheReadTokens: 5_000,
              cacheWriteTokens: 0,
              totalInputTokens: 15_000,
              outputTokens: 2_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0,
              unpricedCallCount: 1,
            },
            'session:title': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 5_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 5_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0,
              unpricedCallCount: 1,
            },
          },
          byModel: {
            'deepseek-official/deepseek-flash': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 10_000,
              cacheReadTokens: 5_000,
              cacheWriteTokens: 0,
              totalInputTokens: 15_000,
              outputTokens: 2_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0,
              unpricedCallCount: 1,
            },
            'deepseek-account/deepseek-flash': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 5_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 5_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0,
              unpricedCallCount: 1,
            },
          },
          recentRecords: [
            {
              id: 'u_legacy_1',
              timestamp: now - 120_000,
              category: 'memory:dreaming',
              budgetClass: 'background',
              slot: 'auxiliary',
              provider: 'deepseek-official',
              model: 'deepseek-flash',
              durationMs: 500,
              status: 'ok',
              uncachedInputTokens: 10_000,
              cacheReadTokens: 5_000,
              cacheWriteTokens: 0,
              totalInputTokens: 15_000,
              outputTokens: 2_000,
              reasoningTokens: 0,
              estimatedCostUsd: null,
            },
            {
              id: 'u_legacy_2',
              timestamp: now - 60_000,
              category: 'session:title',
              budgetClass: 'foreground',
              slot: 'auxiliary',
              provider: 'deepseek-account',
              model: 'deepseek-flash',
              durationMs: 300,
              status: 'ok',
              uncachedInputTokens: 5_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 5_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: null,
            },
          ],
          updatedAt: now - 60_000,
        }),
        'utf8',
      )

      const ledger = new BackgroundUsageLedger({ storageFilePath: ledgerPath })
      const snap = ledger.getSnapshot()

      // deepseek-official/deepseek-flash retroactively priced: (10000*0.3 + 5000*0.006 + 2000*1.2) / 1e6 = 0.00543
      expect(snap.totals.unpricedCallCount).toBe(0)
      expect(snap.totals.accountQuotaCallCount).toBe(1)
      expect(snap.totals.estimatedCostUsd).toBeCloseTo(0.00543, 6)
      expect(snap.byModel['deepseek-official/deepseek-flash']?.estimatedCostUsd).toBeCloseTo(0.00543, 6)
      expect(snap.byModel['deepseek-account/deepseek-flash']?.accountQuotaCallCount).toBe(1)
      expect(snap.byModel['deepseek-account/deepseek-flash']?.unpricedCallCount).toBe(0)
      // Backfilled dailyActivity from recentRecords
      expect(snap.dailyActivity?.length).toBeGreaterThanOrEqual(1)
      expect(snap.dailyActivity?.[0]?.byModel['deepseek-official/deepseek-flash']?.callCount).toBe(1)

      // Dynamic resolver prices custom model + reconciles unpriced call cleanly
      const recCustom = ledger.record({
        category: 'web:grounding',
        slot: 'auxiliary',
        provider: 'custom-proxy',
        model: 'my-frontier-model-x',
        durationMs: 400,
        status: 'ok',
        usage: { inputTokens: 1_000_000, outputTokens: 100_000 },
      })
      expect(recCustom.estimatedCostUsd).toBeNull()
      expect(ledger.getSnapshot().totals.unpricedCallCount).toBe(1)

      const disposeResolver = ledger.registerPricingResolver((_provider, model) =>
        model === 'my-frontier-model-x'
          ? { matchPrefix: model, inputUsd: 2, cacheReadUsd: 0.2, cacheWriteUsd: 0, outputUsd: 10 }
          : null,
      )
      expect(ledger.getSnapshot().totals.unpricedCallCount).toBe(0)
      expect(ledger.getSnapshot().byModel['custom-proxy/my-frontier-model-x']?.estimatedCostUsd).toBeCloseTo(3.0, 6)
      disposeResolver()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('UX-7.8: serves authenticated read-only GET /api/apsis/lsp-auto/snapshot and fails closed without auth', async () => {
    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const fakeWebServer = {
      register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        handlers.set(entry.path, entry.handler)
        return () => handlers.delete(entry.path)
      },
    } as unknown as WebServer

    const mockLspSnap = {
      enabled: true,
      settled: true,
      probeTimeoutMs: 5000,
      activeCount: 1,
      servers: [
        { id: 'typescript', providerId: 'apsis-auto-typescript', status: 'active', command: 'vtsls', extensions: ['.ts'] },
      ],
    }

    let authed = false
    const handle = mountCoreInfraWebRoutes({
      webServer: fakeWebServer,
      getCoreSnapshot: () => ({}) as never,
      getUsageRecordsPage: () => ({ offset: 0, limit: 20, total: 0, records: [] }),
      getLspAutoSnapshot: () => mockLspSnap,
      rejectUnauthorized: () => (authed ? undefined : 401),
    })

    try {
      const route = handlers.get(CORE_INFRA_LSP_AUTO_SNAPSHOT_PATH)
      expect(route).toBeDefined()

      const invoke = (method: string) => {
        let statusCode = 0
        let bodyText = ''
        const req = { method, url: CORE_INFRA_LSP_AUTO_SNAPSHOT_PATH, headers: {} } as IncomingMessage
        const res = {
          writeHead(code: number) {
            statusCode = code
            return res
          },
          end(chunk?: string) {
            if (chunk) bodyText += chunk
          },
        } as unknown as ServerResponse
        route!(req, res)
        return { statusCode, body: bodyText ? JSON.parse(bodyText) : null }
      }

      expect(invoke('GET').statusCode).toBe(401)
      authed = true
      expect(invoke('POST').statusCode).toBe(405)
      const ok = invoke('GET')
      expect(ok.statusCode).toBe(200)
      expect(ok.body).toEqual({ available: true, snapshot: mockLspSnap })
    } finally {
      handle.dispose()
    }
  })

  it('UX-7.8 Gleam R1 regressions (P1-01/P1-02/P2-01/P2-02/P2-03/P3-01): preserves tiered truncated costs, syncs all aggregates, upgrades boot fallback rates, keeps extraCostUsd, migrates legacy priced deepseek-account, and enforces 370-day inclusive retention', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ux78-r1-'))
    const ledgerPath = join(dir, 'apsis-background-usage.json')
    const pad2 = (n: number) => String(n).padStart(2, '0')
    const localIso = (daysAgo: number) => {
      const d = new Date()
      d.setHours(12, 0, 0, 0)
      d.setDate(d.getDate() - daysAgo)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    }
    const today = localIso(0)
    const day369 = localIso(369)
    const day370 = localIso(370)

    try {
      // Seed truncated history (byModel has 5 calls totaling 300k input > 200k tier threshold,
      // while recentRecords only retains 1 of those calls + 1 legacy already-priced deepseek-account call)
      // plus byDate entries at today, 369 days ago (kept), and 370 days ago (pruned).
      writeFileSync(
        ledgerPath,
        JSON.stringify({
          totals: {
            callCount: 6,
            errorCount: 0,
            abortedCount: 0,
            uncachedInputTokens: 310_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalInputTokens: 310_000,
            outputTokens: 6_000,
            reasoningTokens: 0,
            estimatedCostUsd: 0.0038, // legacy priced deepseek-account/deepseek-chat had (10k*0.27+1k*1.1)/1e6 = $0.0038
            accountQuotaCallCount: 0,
            unpricedCallCount: 5,
          },
          byBudgetClass: {
            background: {
              callCount: 6,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 310_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 310_000,
              outputTokens: 6_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0038,
              accountQuotaCallCount: 0,
              unpricedCallCount: 5,
            },
            foreground: {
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
              accountQuotaCallCount: 0,
              unpricedCallCount: 0,
            },
          },
          byCategory: {
            'memory:dreaming': {
              callCount: 6,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 310_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 310_000,
              outputTokens: 6_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0038,
              accountQuotaCallCount: 0,
              unpricedCallCount: 5,
            },
          },
          byModel: {
            'google/gemini-3.1-pro': {
              callCount: 5,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 300_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 300_000,
              outputTokens: 5_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0,
              accountQuotaCallCount: 0,
              unpricedCallCount: 5,
            },
            'deepseek-account/deepseek-chat': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 10_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0038,
              accountQuotaCallCount: 0,
              unpricedCallCount: 0,
            },
          },
          byDate: {
            [today]: {
              date: today,
              callCount: 6,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 310_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 310_000,
              outputTokens: 6_000,
              reasoningTokens: 0,
              totalTokens: 316_000,
              estimatedCostUsd: 0.0038,
              accountQuotaCallCount: 0,
              unpricedCallCount: 5,
              byModel: {
                'google/gemini-3.1-pro': {
                  callCount: 5,
                  totalTokens: 305_000,
                  estimatedCostUsd: 0,
                  accountQuotaCallCount: 0,
                  unpricedCallCount: 5,
                },
                'deepseek-account/deepseek-chat': {
                  callCount: 1,
                  totalTokens: 11_000,
                  estimatedCostUsd: 0.0038,
                  accountQuotaCallCount: 0,
                  unpricedCallCount: 0,
                },
              },
              byCategory: {
                'memory:dreaming': {
                  callCount: 6,
                  totalTokens: 316_000,
                  estimatedCostUsd: 0.0038,
                  accountQuotaCallCount: 0,
                  unpricedCallCount: 5,
                },
              },
            },
            [day369]: {
              date: day369,
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 100,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 100,
              outputTokens: 50,
              reasoningTokens: 0,
              totalTokens: 150,
              estimatedCostUsd: 0,
              accountQuotaCallCount: 0,
              unpricedCallCount: 0,
              byModel: {},
              byCategory: {},
            },
            [day370]: {
              date: day370,
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 100,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 100,
              outputTokens: 50,
              reasoningTokens: 0,
              totalTokens: 150,
              estimatedCostUsd: 0,
              accountQuotaCallCount: 0,
              unpricedCallCount: 0,
              byModel: {},
              byCategory: {},
            },
          },
          recentRecords: [
            {
              id: 'u_tier_1',
              timestamp: Date.now() - 10_000,
              category: 'memory:dreaming',
              budgetClass: 'background',
              slot: 'auxiliary',
              provider: 'google',
              model: 'gemini-3.1-pro',
              durationMs: 200,
              status: 'ok',
              uncachedInputTokens: 60_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 60_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: null,
            },
            {
              id: 'u_ds_legacy_priced',
              timestamp: Date.now() - 5_000,
              category: 'memory:dreaming',
              budgetClass: 'background',
              slot: 'auxiliary',
              provider: 'deepseek-account',
              model: 'deepseek-chat',
              durationMs: 200,
              status: 'ok',
              uncachedInputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 10_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0038,
            },
          ],
          updatedAt: Date.now(),
        }),
        'utf8',
      )

      const ledger = new BackgroundUsageLedger({ storageFilePath: ledgerPath })
      const snap = ledger.getSnapshot()

      // P1-01: The 4 truncated gemini-3.1-pro calls have tiers, so they MUST NOT be retroactively
      // bulk-priced at the >200k high tier! Only the 1 retained record (60k input * $2 + 1k out * $12)/1e6 = $0.132 is priced.
      expect(snap.byModel['google/gemini-3.1-pro']?.estimatedCostUsd).toBeCloseTo(0.132, 6)
      expect(snap.byModel['google/gemini-3.1-pro']?.unpricedCallCount).toBe(4)

      // P2-03: Legacy priced deepseek-account record is stripped of $0.0038 and moved to accountQuotaCallCount
      expect(snap.byModel['deepseek-account/deepseek-chat']?.estimatedCostUsd).toBeCloseTo(0, 8)
      expect(snap.byModel['deepseek-account/deepseek-chat']?.accountQuotaCallCount).toBe(1)

      // P1-02: totals, byBudgetClass, byCategory, and byDate all match $0.132 and unpricedCallCount === 4
      expect(snap.totals.estimatedCostUsd).toBeCloseTo(0.132, 6)
      expect(snap.totals.unpricedCallCount).toBe(4)
      expect(snap.totals.accountQuotaCallCount).toBe(1)
      expect(snap.byBudgetClass?.background.estimatedCostUsd).toBeCloseTo(0.132, 6)
      expect(snap.byCategory['memory:dreaming']?.estimatedCostUsd).toBeCloseTo(0.132, 6)
      const todayEntry = snap.dailyActivity?.find(d => d.date === today)
      expect(todayEntry?.estimatedCostUsd).toBeCloseTo(0.132, 6)
      expect(todayEntry?.byCategory?.['memory:dreaming']?.estimatedCostUsd).toBeCloseTo(0.132, 6)

      // P3-01: 370-day inclusive window keeps day369 and prunes day370
      expect(snap.dailyActivity?.some(d => d.date === day369)).toBe(true)
      expect(snap.dailyActivity?.some(d => d.date === day370)).toBe(false)

      // P2-01: Boot-time fallback pricing gets upgraded when live catalog resolver registers
      const fallbackRec = ledger.record({
        category: 'session:title',
        slot: 'auxiliary',
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        durationMs: 100,
        status: 'ok',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      })
      expect(fallbackRec.estimatedCostUsd).toBeCloseTo(0.3, 6)
      expect(fallbackRec.pricingSource).toBe('fallback')

      // P2-02: Unpriced model with extraCostUsd surcharge retains surcharge and later adds token cost cleanly
      const surchargeRec = ledger.record({
        category: 'web:grounding',
        slot: 'auxiliary',
        provider: 'custom-search',
        model: 'brand-new-model-z',
        durationMs: 150,
        status: 'ok',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
        extraCostUsd: 0.01,
      })
      expect(surchargeRec.estimatedCostUsd).toBeCloseTo(0.01, 6)
      expect(surchargeRec.tokenCostPriced).toBe(false)
      expect(ledger.getSnapshot().byModel['custom-search/brand-new-model-z']?.unpricedCallCount).toBe(1)

      const dispose = ledger.registerPricingResolver((_p, model) => {
        if (model === 'deepseek-flash') {
          return { matchPrefix: 'deepseek-flash', inputUsd: 0.5, cacheReadUsd: 0.01, cacheWriteUsd: 0, outputUsd: 2 }
        }
        if (model === 'brand-new-model-z') {
          return { matchPrefix: 'brand-new-model-z', inputUsd: 1.0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 2 }
        }
        return null
      })

      const afterCatalog = ledger.getSnapshot()
      expect(afterCatalog.byModel['deepseek-official/deepseek-flash']?.estimatedCostUsd).toBeCloseTo(0.5, 6)
      // $1.00 token cost + $0.01 search surcharge = $1.01, and unpricedCallCount drops from 1 to 0
      expect(afterCatalog.byModel['custom-search/brand-new-model-z']?.estimatedCostUsd).toBeCloseTo(1.01, 6)
      expect(afterCatalog.byModel['custom-search/brand-new-model-z']?.unpricedCallCount).toBe(0)

      // R2 P2-01: Authoritative resolver returning skipFallback: true blocks static fallback table pricing
      const disposeZero = ledger.registerPricingResolver((prov, model) =>
        prov === 'qwen-token-plan' && model === 'deepseek-v4-pro'
          ? {
              matchPrefix: 'deepseek-v4-pro',
              inputUsd: 0,
              cacheReadUsd: 0,
              cacheWriteUsd: 0,
              outputUsd: 0,
              skipFallback: true,
            }
          : null,
      )
      const zeroCostRec = ledger.record({
        category: 'session:title',
        slot: 'auxiliary',
        provider: 'qwen-token-plan',
        model: 'deepseek-v4-pro',
        durationMs: 90,
        status: 'ok',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      })
      expect(zeroCostRec.estimatedCostUsd).toBeNull()
      expect(zeroCostRec.billingKind).toBe('unpriced')
      disposeZero()
      dispose()

      // R3 P2-01: Restarting without catalog resolver tentatively prices qwen-token-plan/deepseek-v4-pro
      // via static fallback, and re-registering the authoritative zero-cost resolver MUST undo it cleanly!
      const restartedLedger = new BackgroundUsageLedger({ storageFilePath: ledgerPath })
      const beforeCatalogReattach = restartedLedger.getSnapshot()
      expect(beforeCatalogReattach.byModel['qwen-token-plan/deepseek-v4-pro']?.estimatedCostUsd).toBeGreaterThan(0)
      const disposeZeroReattach = restartedLedger.registerPricingResolver((prov, model) =>
        prov === 'qwen-token-plan' && model === 'deepseek-v4-pro'
          ? {
              matchPrefix: 'deepseek-v4-pro',
              inputUsd: 0,
              cacheReadUsd: 0,
              cacheWriteUsd: 0,
              outputUsd: 0,
              skipFallback: true,
            }
          : null,
      )
      const afterCatalogReattach = restartedLedger.getSnapshot()
      expect(afterCatalogReattach.byModel['qwen-token-plan/deepseek-v4-pro']?.estimatedCostUsd).toBeCloseTo(0, 8)
      expect(afterCatalogReattach.byModel['qwen-token-plan/deepseek-v4-pro']?.unpricedCallCount).toBe(1)
      disposeZeroReattach()

      // R2 P2-03 + R3 P2-02/P2-03: Legacy web:grounding records for pre-UX-7.8 priced models
      // (claude-haiku-4-5) are NOT double-counted, while post-UX-7.8 models (gemini-4-hydrogen,
      // gpt-5.4) with any search surcharge ($0.035, $0.0275) get exact token cost added!
      const legacySearchPath = join(dir, 'legacy-search-surcharge.json')
      writeFileSync(
        legacySearchPath,
        JSON.stringify({
          totals: {
            callCount: 3,
            errorCount: 0,
            abortedCount: 0,
            uncachedInputTokens: 25_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalInputTokens: 25_000,
            outputTokens: 1_000,
            reasoningTokens: 0,
            estimatedCostUsd: 0.0825,
            unpricedCallCount: 0,
          },
          byCategory: {
            'web:grounding': {
              callCount: 3,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 25_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 25_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0825,
              unpricedCallCount: 0,
            },
          },
          byModel: {
            'google/gemini-4-hydrogen': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 10_000,
              outputTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0.035,
              unpricedCallCount: 0,
            },
            'anthropic/claude-haiku-4-5': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 5_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 5_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.02, // already includes $0.01 token + $0.01 search!
              unpricedCallCount: 0,
            },
            'openai/gpt-5.4': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 10_000,
              outputTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0275, // legacy OpenAI search surcharge only
              unpricedCallCount: 0,
            },
          },
          recentRecords: [
            {
              id: 'u_legacy_grounding',
              timestamp: Date.now() - 3_000,
              category: 'web:grounding',
              budgetClass: 'foreground',
              slot: 'auxiliary',
              provider: 'google',
              model: 'gemini-4-hydrogen',
              durationMs: 300,
              status: 'ok',
              uncachedInputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 10_000,
              outputTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0.035,
            },
            {
              id: 'u_legacy_haiku_priced',
              timestamp: Date.now() - 2_000,
              category: 'web:grounding',
              budgetClass: 'foreground',
              slot: 'auxiliary',
              provider: 'anthropic',
              model: 'claude-haiku-4-5',
              durationMs: 250,
              status: 'ok',
              uncachedInputTokens: 5_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 5_000,
              outputTokens: 1_000,
              reasoningTokens: 0,
              estimatedCostUsd: 0.02,
            },
            {
              id: 'u_legacy_gpt54_search',
              timestamp: Date.now() - 1_000,
              category: 'web:grounding',
              budgetClass: 'foreground',
              slot: 'auxiliary',
              provider: 'openai',
              model: 'gpt-5.4',
              durationMs: 320,
              status: 'ok',
              uncachedInputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 10_000,
              outputTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0.0275,
            },
          ],
          updatedAt: Date.now(),
        }),
        'utf8',
      )
      const legacySearchLedger = new BackgroundUsageLedger({ storageFilePath: legacySearchPath })
      const legacySnap = legacySearchLedger.getSnapshot()
      // gemini-4-hydrogen: $0.015 token + $0.035 search = $0.050
      expect(legacySnap.byModel['google/gemini-4-hydrogen']?.estimatedCostUsd).toBeCloseTo(0.05, 6)
      // claude-haiku-4-5: already priced in pre-UX-7.8 table -> stays $0.02 (NOT double-counted to $0.03!)
      expect(legacySnap.byModel['anthropic/claude-haiku-4-5']?.estimatedCostUsd).toBeCloseTo(0.02, 6)
      // gpt-5.4: not in pre-UX-7.8 table -> adds $0.025 token (10k * $2.5/1M) + $0.0275 search = $0.0525
      expect(legacySnap.byModel['openai/gpt-5.4']?.estimatedCostUsd).toBeCloseTo(0.0525, 6)
      expect(legacySearchLedger.getRecordsPage(0, 5).records.find(r => r.id === 'u_legacy_grounding')?.extraCostUsd).toBeCloseTo(0.035, 6)

      // R4 P2-03: Legacy web:grounding record for an unpriced model (openrouter/auto) still migrates
      // its search surcharge into extraCostUsd and increments unpricedCallCount to 1!
      const unpricedSearchPath = join(dir, 'legacy-unpriced-search.json')
      writeFileSync(
        unpricedSearchPath,
        JSON.stringify({
          totals: {
            callCount: 1,
            errorCount: 0,
            abortedCount: 0,
            uncachedInputTokens: 2_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalInputTokens: 2_000,
            outputTokens: 500,
            reasoningTokens: 0,
            estimatedCostUsd: 0.004,
            unpricedCallCount: 0,
          },
          byCategory: {
            'web:grounding': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 2_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 2_000,
              outputTokens: 500,
              reasoningTokens: 0,
              estimatedCostUsd: 0.004,
              unpricedCallCount: 0,
            },
          },
          byModel: {
            'openrouter/auto': {
              callCount: 1,
              errorCount: 0,
              abortedCount: 0,
              uncachedInputTokens: 2_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 2_000,
              outputTokens: 500,
              reasoningTokens: 0,
              estimatedCostUsd: 0.004,
              unpricedCallCount: 0,
            },
          },
          recentRecords: [
            {
              id: 'u_legacy_or_auto',
              timestamp: Date.now() - 1_000,
              category: 'web:grounding',
              budgetClass: 'foreground',
              slot: 'auxiliary',
              provider: 'openrouter',
              model: 'auto',
              durationMs: 220,
              status: 'ok',
              uncachedInputTokens: 2_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 2_000,
              outputTokens: 500,
              reasoningTokens: 0,
              estimatedCostUsd: 0.004,
            },
          ],
          updatedAt: Date.now(),
        }),
        'utf8',
      )
      const unpricedSearchLedger = new BackgroundUsageLedger({ storageFilePath: unpricedSearchPath })
      const unpricedSearchSnap = unpricedSearchLedger.getSnapshot()
      expect(unpricedSearchSnap.totals.estimatedCostUsd).toBeCloseTo(0.004, 6)
      expect(unpricedSearchSnap.totals.unpricedCallCount).toBe(1)
      expect(unpricedSearchLedger.getRecordsPage(0, 5).records[0]?.extraCostUsd).toBeCloseTo(0.004, 6)
      expect(unpricedSearchLedger.getRecordsPage(0, 5).records[0]?.tokenCostPriced).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[P1-01] preserves admitted peer.signal via resolveConnectionRequestAdmission and terminates /api/apsis/stream immediately on login revocation', async () => {
    const reqDummy = { headers: {} } as IncomingMessage
    const livePeerCtrl = new AbortController()
    const revokedPeerCtrl = new AbortController()
    revokedPeerCtrl.abort()

    // 1. Direct unit coverage of resolveConnectionRequestAdmission (including Cordis proxy unwrap)
    const rawConn = {
      admit: (req: IncomingMessage) => {
        const token = req.headers['x-peer']
        if (token === 'owner-live') {
          return { peer: { principal: { kind: 'owner' }, signal: livePeerCtrl.signal } }
        }
        if (token === 'owner-revoked') {
          return { peer: { principal: { kind: 'owner' }, signal: revokedPeerCtrl.signal } }
        }
        if (token === 'guest') {
          return { peer: { principal: { kind: 'guest' }, signal: livePeerCtrl.signal } }
        }
        return { rejection: 401 }
      },
    }
    const wrappedProxy = { [Symbol.for('cordis.original')]: rawConn }

    const admitted = resolveConnectionRequestAdmission(
      wrappedProxy as never,
      { headers: { 'x-peer': 'owner-live' } } as unknown as IncomingMessage,
      503,
    )
    expect(admitted.ok).toBe(true)
    if (admitted.ok) {
      expect(admitted.peer?.signal).toBe(livePeerCtrl.signal)
    }

    expect(
      resolveConnectionRequestAdmission(
        wrappedProxy as never,
        { headers: { 'x-peer': 'owner-revoked' } } as unknown as IncomingMessage,
        503,
      ),
    ).toEqual({ ok: false, status: 401 })

    expect(
      resolveConnectionRequestAdmission(
        wrappedProxy as never,
        { headers: { 'x-peer': 'guest' } } as unknown as IncomingMessage,
        503,
      ),
    ).toEqual({ ok: false, status: 403 })

    expect(resolveConnectionRequestAdmission(undefined, reqDummy, 503)).toEqual({ ok: false, status: 503 })
    expect(
      resolveConnectionRequestAdmission({ requestRejection: () => undefined }, reqDummy, 503),
    ).toEqual({ ok: true })

    // 2. End-to-end CoreInfraPlugin integration: aborting Peer A stops pushes & ends stream while Peer B stays live
    const dir = mkdtempSync(join(tmpdir(), 'apsis-core-infra-sse-revoke-'))
    const ctx = new Context()
    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const fakeWebServer = {
      register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        handlers.set(entry.path, entry.handler)
        return () => handlers.delete(entry.path)
      },
    } as unknown as WebServer

    const peerA = new AbortController()
    const peerB = new AbortController()
    ctx.provide('webServer' as never, fakeWebServer as never)
    ctx.provide('connection' as never, {
      admit: (req: IncomingMessage) => {
        const who = req.headers['x-peer']
        if (who === 'A') return { peer: { principal: { kind: 'owner' }, signal: peerA.signal } }
        if (who === 'B') return { peer: { principal: { kind: 'owner' }, signal: peerB.signal } }
        return { rejection: 401 }
      },
    } as never)

    const fork = ctx.plugin(CoreInfraPlugin, {
      version: '0.1.0-sse-revoke',
      storageDir: dir,
      yieldCooldownMs: 20,
      maxConcurrentTasks: 1,
    })

    try {
      await sleep(30)
      const streamHandler = handlers.get(APSIS_MULTIPLEX_STREAM_PATH)
      expect(streamHandler).toBeDefined()

      let topicValue = 1
      ctx.apsisCoreInfra.registerStreamTopic('revoke-test', () => ({ seq: topicValue }))

      const openClient = (peerName: string) => {
        const chunks: string[] = []
        let statusCode = 0
        let endCount = 0
        const req = Readable.from([]) as unknown as IncomingMessage
        req.method = 'GET'
        req.url = APSIS_MULTIPLEX_STREAM_PATH
        req.headers = { 'x-peer': peerName }
        const res = {
          writableEnded: false,
          destroyed: false,
          writeHead(code: number) {
            statusCode = code
            return res
          },
          flushHeaders: () => {},
          write(chunk: string) {
            chunks.push(String(chunk))
            return true
          },
          once: () => {},
          removeListener: () => {},
          end(chunk?: string) {
            if (chunk !== undefined) chunks.push(String(chunk))
            endCount += 1
            res.writableEnded = true
          },
        } as unknown as ServerResponse
        streamHandler!(req, res)
        return { chunks, res, getStatus: () => statusCode, getEndCount: () => endCount }
      }

      const clientA = openClient('A')
      const clientB = openClient('B')
      expect(clientA.getStatus()).toBe(200)
      expect(clientB.getStatus()).toBe(200)
      expect(clientA.chunks.join('')).toContain('"type":"welcome"')
      expect(clientB.chunks.join('')).toContain('"type":"welcome"')

      // Baseline topic push reaches both live peers
      topicValue = 2
      ctx.apsisCoreInfra.publishStreamTopic('revoke-test')
      await sleep(190)
      expect(clientA.chunks.join('')).toContain('"seq":2')
      expect(clientB.chunks.join('')).toContain('"seq":2')

      // Schedule a throttled update and immediately revoke Peer A's login before the flush fires
      topicValue = 3
      ctx.apsisCoreInfra.publishStreamTopic('revoke-test')
      const chunksBeforeAbortA = clientA.chunks.length
      peerA.abort()

      // Peer A's SSE response terminates synchronously on abort
      expect(clientA.res.writableEnded).toBe(true)
      expect(clientA.getEndCount()).toBe(1)
      expect(clientB.res.writableEnded).toBe(false)

      // Pending throttled update + subsequent updates MUST NOT be written to revoked Peer A, while Peer B receives them
      await sleep(190)
      topicValue = 4
      ctx.apsisCoreInfra.publishStreamTopic('revoke-test')
      await sleep(190)

      expect(clientA.chunks.length).toBe(chunksBeforeAbortA)
      expect(clientA.chunks.join('')).not.toContain('"seq":3')
      expect(clientA.chunks.join('')).not.toContain('"seq":4')
      expect(clientB.chunks.join('')).toContain('"seq":3')
      expect(clientB.chunks.join('')).toContain('"seq":4')

      // Reconnect attempt with revoked Peer A is rejected with 401
      const reconnectA = openClient('A')
      expect(reconnectA.getStatus()).toBe(401)
      expect(reconnectA.res.writableEnded).toBe(true)
    } finally {
      fork.dispose()
      await sleep(25)
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[R2-P2-05] synchronously ends SSE response on serialization or write error so no zombie HTTP response remains open', async () => {
    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const webServer = {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        handlers.set(route.path, route.handler)
        return () => handlers.delete(route.path)
      },
    } as never

    const bridge = mountCoreInfraWebRoutes({
      webServer,
      getCoreSnapshot: () => ({ ok: true }) as never,
      getUsageRecordsPage: () => ({ offset: 0, limit: 20, total: 0, records: [] }),
      rejectUnauthorized: () => undefined,
      throttleMs: 20,
    })

    const openMockSseClient = (opts?: {
      readonly throwWriteOnCall?: number
      readonly throwOnEnd?: boolean
    }) => {
      const chunks: string[] = []
      let writeCalls = 0
      let endCalls = 0
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = 'GET'
      req.url = APSIS_MULTIPLEX_STREAM_PATH
      req.headers = {}
      const res = {
        writableEnded: false,
        destroyed: false,
        writeHead: () => res,
        flushHeaders: () => {},
        write(chunk: string) {
          writeCalls += 1
          if (opts?.throwWriteOnCall === writeCalls) {
            throw new Error('simulated synchronous write failure')
          }
          chunks.push(String(chunk))
          return true
        },
        once: () => {},
        removeListener: () => {},
        end() {
          endCalls += 1
          res.writableEnded = true
          if (opts?.throwOnEnd) {
            throw new Error('simulated end failure')
          }
        },
      } as unknown as ServerResponse
      handlers.get(APSIS_MULTIPLEX_STREAM_PATH)?.(req, res)
      return { chunks, res, getWriteCalls: () => writeCalls, getEndCalls: () => endCalls }
    }

    try {
      // 1. Synchronous `write()` throw on throttled push MUST invoke `res.end()` immediately,
      //    tolerate throwing `res.end()`, and leave healthy sibling subscribers unaffected.
      let payload: Record<string, unknown> = { seq: 1 }
      const unregTopic = bridge.registerTopic('write-err-topic', () => payload)

      const failingWriteClient = openMockSseClient({ throwWriteOnCall: 2 })
      const failingWriteAndEndClient = openMockSseClient({ throwWriteOnCall: 2, throwOnEnd: true })
      const healthyClient = openMockSseClient()

      expect(failingWriteClient.res.writableEnded).toBe(false)
      expect(failingWriteAndEndClient.res.writableEnded).toBe(false)
      expect(healthyClient.res.writableEnded).toBe(false)

      payload = { seq: 2 }
      bridge.publishTopic('write-err-topic')
      await sleep(50)

      expect(failingWriteClient.getEndCalls()).toBe(1)
      expect(failingWriteClient.res.writableEnded).toBe(true)
      expect(failingWriteAndEndClient.getEndCalls()).toBe(1)
      expect(failingWriteAndEndClient.res.writableEnded).toBe(true)
      expect(healthyClient.res.writableEnded).toBe(false)
      expect(healthyClient.chunks.join('')).toContain('"seq":2')

      // Subsequent updates must not touch ended clients while healthy client keeps receiving frames
      const failedCallsAfterCleanup = failingWriteClient.getWriteCalls()
      payload = { seq: 3 }
      bridge.publishTopic('write-err-topic')
      await sleep(50)
      expect(failingWriteClient.getWriteCalls()).toBe(failedCallsAfterCleanup)
      expect(healthyClient.chunks.join('')).toContain('"seq":3')

      // 2. Serialization failure (BigInt in JSON.stringify) during welcome frame MUST also end `res` synchronously!
      payload = { unserializable: BigInt(42) }
      const badWelcomeClient = openMockSseClient()
      expect(badWelcomeClient.getEndCalls()).toBe(1)
      expect(badWelcomeClient.res.writableEnded).toBe(true)
      expect(badWelcomeClient.chunks).toHaveLength(0)

      unregTopic()
    } finally {
      bridge.dispose()
    }
  })
})
