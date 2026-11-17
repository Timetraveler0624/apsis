import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import CoreInfraPlugin, {
  AuxiliaryModelGateway,
  AuxiliaryModelUnconfiguredError,
  BackgroundTaskScheduler,
  BackgroundUsageLedger,
  estimateModelCallCostUsd,
  normalizeDisjointTokenUsage,
  StaleGenerationError,
  TaskCancelledError,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('BackgroundTaskScheduler: Foreground Yielding, Priority & Generation Fencing', () => {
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

    cooldownMs = 0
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
        // Even if task ignores signal, assertCommitAllowed() must block stale generation write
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

    // Unrelated agent scope must NOT be affected by bumping agent:liora!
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

    // Simulate session deletion bumping agent:liora generation -> 2
    const nextGen = scheduler.bumpGeneration('agent:liora')
    expect(nextGen).toBe(2)

    await expect(inFlight.result).rejects.toBeInstanceOf(StaleGenerationError)
    await expect(queuedBehind.result).rejects.toBeInstanceOf(StaleGenerationError)
    expect(commitReached).toBe(false)
    expect(await otherScopeTask.result).toBe('clair-ok')

    await scheduler.dispose()

    // Restarting scheduler from disk preserves monotonic generation (never regresses to 1)
    const restarted = new BackgroundTaskScheduler({
      generationsFilePath: genPath,
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })
    expect(restarted.getGeneration('agent:liora')).toBe(2)
    await restarted.dispose()
  })

  it('supports explicit task cancellation via handle and AbortSignal', async () => {
    const scheduler = new BackgroundTaskScheduler({
      getYieldCooldownMs: () => 0,
      getMaxConcurrent: () => 1,
    })

    const ac = new AbortController()
    const h = scheduler.enqueue({
      kind: 'test',
      label: 'Cancellable work',
      signal: ac.signal,
      async run(ctx) {
        await new Promise<void>((_res, rej) => {
          ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason), { once: true })
        })
      },
    })

    await sleep(10)
    ac.abort()
    await expect(h.result).rejects.toBeInstanceOf(TaskCancelledError)
    await scheduler.dispose()
  })
})

describe('BackgroundUsageLedger & AuxiliaryModelGateway', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('accurately accounts disjoint DSH TokenUsage and persists ledger atomically across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ledger-test-'))
    tempDirs.push(dir)
    const ledgerFile = join(dir, 'usage.json')

    const breakdown = normalizeDisjointTokenUsage({
      inputTokens: 1_000, // uncached only
      cacheReadTokens: 9_000,
      cacheWriteTokens: 500,
      outputTokens: 400,
      reasoningTokens: 100,
    })
    expect(breakdown.totalInputTokens).toBe(10_500)
    expect(estimateModelCallCostUsd('gemini-2.5-flash', breakdown)).toBeGreaterThan(0)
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
      usage: {
        inputTokens: 2000,
        cacheReadTokens: 8000,
        outputTokens: 500,
      },
    })
    ledger.record({
      category: 'group:router',
      slot: 'judge',
      provider: 'ollama',
      model: 'qwen3-4b-local',
      durationMs: 95,
      status: 'ok',
      usage: {
        inputTokens: 300,
        outputTokens: 20,
      },
    })

    const rehydrated = new BackgroundUsageLedger({ storageFilePath: ledgerFile })
    const snap = rehydrated.getSnapshot()
    expect(snap.totals.callCount).toBe(2)
    expect(snap.totals.uncachedInputTokens).toBe(2300)
    expect(snap.totals.cacheReadTokens).toBe(8000)
    expect(snap.totals.totalInputTokens).toBe(10300)
    expect(snap.totals.outputTokens).toBe(520)
    expect(snap.totals.unpricedCallCount).toBe(1)
    expect(snap.byCategory['memory:dreaming']?.callCount).toBe(1)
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

    // Unconfigured without fallback -> throws clean error
    await expect(
      gateway.invoke({ category: 'memory:dreaming', slot: 'organizer', prompt: 'extract' }),
    ).rejects.toBeInstanceOf(AuxiliaryModelUnconfiguredError)

    // Fallback to default agent model works automatically
    defaultFallback = { provider: 'google', model: 'gemini-2.5-flash' }
    expect(gateway.resolveSlot('organizer')).toEqual({
      provider: 'google',
      model: 'gemini-2.5-flash',
      source: 'default_fallback',
    })

    // Explicit slot configuration overrides default fallback
    configuredOrganizer = { provider: 'anthropic', model: 'claude-haiku-4-5' }
    const res = await gateway.invoke({
      category: 'memory:dreaming',
      slot: 'organizer',
      scopeKey: 'agent:liora',
      system: 'Output JSON only.',
      prompt: 'Summarize turn.',
    })

    expect(res.text).toBe('{"ops":[]}')
    expect(res.route).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      source: 'configured',
    })
    expect(ledger.getSnapshot().totals.totalInputTokens).toBe(1000)
    expect(ledger.getSnapshot().totals.estimatedCostUsd).toBeGreaterThan(0)
  })
})

describe('@apsis-ai/core-infra Cordis Plugin Integration', () => {
  it('mounts apsisCoreInfra + apsisRuntime and reacts to Host foreground agent events', async () => {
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
      expect(ctx.apsisRuntime.info.version).toBe('0.1.0-phase2a')
      expect(ctx.apsisCoreInfra.getModelSlotView('organizer').configured).toEqual({
        provider: 'google',
        model: 'gemini-2.5-flash',
      })

      fork.dispose()
      await sleep(30)
      expect((ctx as unknown as { get(k: string): unknown }).get('apsisCoreInfra')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
