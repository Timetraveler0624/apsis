import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { PersistedSessionDataService, SessionStore } from './_dsh-session-helper.js'
import { afterAll, describe, expect, it } from 'vitest'
import {
  deriveLastDreamingOutcomeFromPersistedState,
  isTrivialGreetingOnlyTurns,
  loadPersistedDreamingState,
  previewDreamingActionability,
  runIncrementalDreaming,
  withArchiveDatePreservingOutcome,
} from '../src/dreaming.js'
import { CasFileStore } from '../src/cas-fs.js'
import { createMemoryTopology } from '../src/layout.js'
import ApsisMemory, {
  DEFAULT_BOOT_SWEEP_DELAY_MS,
  DEFAULT_IDLE_DREAM_DELAY_MS,
} from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const req = createRequire(join(here, '../package.json'))
const baseReq = createRequire(
  realpathSync(
    join(repoRoot, 'packages/bundle-app/node_modules/@deepseek-ai/dsh-base/package.json'),
  ),
)
const imp = <T = any>(spec: string): Promise<T> => import(pathToFileURL(spec).href) as Promise<T>

const LlmMod = await imp(req.resolve('@deepseek-ai/dsh-llm'))
const AgentRegistry = (await imp(req.resolve('@deepseek-ai/dsh-agent'))).default
const SystemPrompt = (await imp(req.resolve('@deepseek-ai/dsh-system-prompt'))).default
const ToolRuntime = (await imp(req.resolve('@deepseek-ai/dsh-tools'))).default
const CommandsMod = await imp(req.resolve('@deepseek-ai/dsh-commands'))
const CommandsPlugin = CommandsMod.default ?? CommandsMod
const AgentLoop = (await imp(baseReq.resolve('@deepseek-ai/dsh-agent-loop'))).default
const NativeToolRegistryMod = await imp(baseReq.resolve('@deepseek-ai/dsh-tool-registry-native'))
const NativeToolRegistry = NativeToolRegistryMod.default ?? NativeToolRegistryMod
const Projections = (await imp(baseReq.resolve('@deepseek-ai/dsh-session-projection'))).default
const JsonlPersistenceMod = await imp(
  baseReq.resolve('@deepseek-ai/dsh-session-persistence-jsonl'),
)
const JsonlPersistence = JsonlPersistenceMod.default ?? JsonlPersistenceMod
const SqliteQueryMod = await imp(baseReq.resolve('@deepseek-ai/dsh-session-query-sqlite'))
const SqliteQuery = SqliteQueryMod.default ?? SqliteQueryMod

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const sandboxes: string[] = []
function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-m2-${label}-`))
  sandboxes.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of sandboxes) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors on Windows
    }
  }
})

interface BootOpts {
  readonly rootDir?: string
  readonly organizerReply?: string | ((req: string) => string)
  readonly chatReply?: string
  readonly memoryConfig?: Record<string, unknown>
}

async function bootRealHost(label: string, opts: BootOpts = {}) {
  const root = opts.rootDir ?? makeSandbox(label)
  const ctx = new Context()
  const llmCalls: { readonly model: string; readonly raw: string }[] = []

  await ctx.plugin(LlmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Projections)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions-jsonl') })
  await ctx.plugin(SqliteQuery, { path: join(root, 'session-query.sqlite') })
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(CommandsPlugin)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})

  class MockAdapter extends LlmAdapter {
    override resolveModel(provider: string, model: string) {
      return Promise.resolve({ provider, id: model, name: model })
    }
    override async *stream(request: unknown) {
      const raw = JSON.stringify(request ?? null)
      const isOrganizer = raw.includes('"organizer-flash"')
      const modelId = isOrganizer ? 'organizer-flash' : 'chat-main'
      llmCalls.push({ model: modelId, raw })
      const text = isOrganizer
        ? typeof opts.organizerReply === 'function'
          ? opts.organizerReply(raw)
          : (opts.organizerReply ?? '{"operations":[]}')
        : (opts.chatReply ?? '好的，我知道了。')
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 60, outputTokens: 20 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    organizerModel: { provider: 'mock', model: 'organizer-flash' },
  })

  ctx.plugin(ApsisMemory, {
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: 'guzhou',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: true,
    knownVocatives: ['顾舟'],
    ...opts.memoryConfig,
  } as any)

  await sleep(60)
  return { root, ctx, mem: ctx.apsisMemory, infra: ctx.apsisCoreInfra, llmCalls }
}

async function say(agent: { followup(m: any): void; whenIdle(): Promise<void> }, text: string) {
  agent.followup(
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    }),
  )
  await agent.whenIdle()
}

const waitUntil = async (predicate: () => boolean, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(40)
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe('M2 Dreaming Trigger Strategy, Greeting Fast-Path & Persisted Outcome', () => {
  it('1. exports 30-minute default idle delay and 15-second boot sweep delay, and evaluates pure trivial-greeting filter conservatively', () => {
    expect(DEFAULT_IDLE_DREAM_DELAY_MS).toBe(30 * 60 * 1000)
    expect(DEFAULT_BOOT_SWEEP_DELAY_MS).toBe(15_000)

    // Trivial greetings / vocative pings with short replies -> skip
    expect(
      isTrivialGreetingOnlyTurns(
        [{ turnNumber: 1, userText: '早安', assistantText: '早安呀，今天过得怎么样？', endEventSeq: 3 }],
        ['顾舟'],
      ),
    ).toBe(true)
    expect(
      isTrivialGreetingOnlyTurns(
        [{ turnNumber: 1, userText: '顾舟在吗', assistantText: '在的，随时聊。', endEventSeq: 3 }],
        ['顾舟'],
      ),
    ).toBe(true)
    expect(
      isTrivialGreetingOnlyTurns([
        { turnNumber: 1, userText: '你好', assistantText: '你好呀。', endEventSeq: 3 },
        { turnNumber: 2, userText: '谢谢', assistantText: '不客气。', endEventSeq: 6 },
      ]),
    ).toBe(true)

    // Short high-signal user fact MUST NOT be skipped
    expect(
      isTrivialGreetingOnlyTurns([
        {
          turnNumber: 1,
          userText: '我下周搬去上海，以后别给我推荐香菜',
          assistantText: '记住了。',
          endEventSeq: 3,
        },
      ]),
    ).toBe(false)

    // Substantive assistant reply (>160 chars) MUST NOT be skipped even if user said "ok"
    expect(
      isTrivialGreetingOnlyTurns([
        {
          turnNumber: 1,
          userText: 'ok',
          assistantText: '这是一段很长的总结内容。'.repeat(20),
          endEventSeq: 3,
        },
      ]),
    ).toBe(false)

    // >2 turns MUST NOT be skipped
    expect(
      isTrivialGreetingOnlyTurns([
        { turnNumber: 1, userText: '在吗', assistantText: '在', endEventSeq: 2 },
        { turnNumber: 2, userText: '好的', assistantText: '嗯', endEventSeq: 4 },
        { turnNumber: 3, userText: '谢谢', assistantText: '不客气', endEventSeq: 6 },
      ]),
    ).toBe(false)

    // P1-03: Single-character answers ("茶", "好") and state expressions ("唔舒服") MUST NOT be skipped
    expect(
      isTrivialGreetingOnlyTurns([
        { turnNumber: 1, userText: '茶', assistantText: '记住了，你更喜欢喝茶。', endEventSeq: 3 },
      ]),
    ).toBe(false)
    expect(
      isTrivialGreetingOnlyTurns([
        { turnNumber: 1, userText: '唔舒服', assistantText: '怎么啦，快休息一下。', endEventSeq: 3 },
      ]),
    ).toBe(false)

    // Legacy dreaming_state.json (without stateVersion) fallback hydration vs v2 state without lastCompletedAt (P2-05)
    expect(
      deriveLastDreamingOutcomeFromPersistedState({
        sessions: {
          s1: { dreamedUpToSeq: 4, lastDreamedAt: 1_700_000_000_000 },
          s2: { dreamedUpToSeq: 8, lastDreamedAt: 1_700_000_500_000 },
        },
      }),
    ).toEqual({ lastCompletedAt: 1_700_000_500_000 })
    expect(
      deriveLastDreamingOutcomeFromPersistedState({
        stateVersion: 2,
        sessions: {
          s_greeting: { dreamedUpToSeq: 4, lastDreamedAt: 1_700_000_999_000 },
        },
      }),
    ).toEqual({})
    // M4: daily archive upgrade carries legacy lastCompletedAt forward and recovers previously upgraded v2+lastRunAt files
    const upgradedLegacy = withArchiveDatePreservingOutcome(
      {
        sessions: { s1: { dreamedUpToSeq: 24, lastDreamedAt: 1_700_000_800_000 } },
        lastRunAt: 1_700_000_800_000,
      },
      '2026-12-13',
    )
    expect(upgradedLegacy.stateVersion).toBe(3)
    expect(upgradedLegacy.lastCompletedAt).toBe(1_700_000_800_000)
    expect(
      deriveLastDreamingOutcomeFromPersistedState({
        stateVersion: 2,
        lastArchiveDate: '2026-12-13',
        lastRunAt: 1_700_000_800_000,
        sessions: { s1: { dreamedUpToSeq: 24, lastDreamedAt: 1_700_000_800_000 } },
      }),
    ).toEqual({ lastCompletedAt: 1_700_000_800_000 })
    // M4 P2-01: pre-M4 v2 greeting-only state (lastRunAt without lastArchiveDate) must NOT fabricate lastCompletedAt
    expect(
      deriveLastDreamingOutcomeFromPersistedState({
        stateVersion: 2,
        lastRunAt: 1_700_000_999_000,
        sessions: { s_greeting: { dreamedUpToSeq: 4, lastDreamedAt: 1_700_000_999_000 } },
      }),
    ).toEqual({})
    // M4 P2-01: v3 state without lastCompletedAt never falls back
    expect(
      deriveLastDreamingOutcomeFromPersistedState({
        stateVersion: 3,
        lastArchiveDate: '2026-12-13',
        lastRunAt: 1_700_000_999_000,
        sessions: { s_greeting: { dreamedUpToSeq: 4, lastDreamedAt: 1_700_000_999_000 } },
      }),
    ).toEqual({})

    // P2-04: previewDreamingActionability honors maxSessionsPerRun slice (1 old fact + 3 newer greetings -> 0 LLM in first batch)
    const slicePreview = previewDreamingActionability({
      maxSessionsPerRun: 3,
      skipTrivialGreetingSessions: true,
      persistedState: { stateVersion: 2, sessions: {} },
      sessions: [
        {
          sessionId: 'old-fact',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '我平时用 Rust 写后端。', assistantText: '收到。', endEventSeq: 4 }],
        },
        {
          sessionId: 'greet-1',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '早安', assistantText: '早安呀。', endEventSeq: 4 }],
        },
        {
          sessionId: 'greet-2',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '你好', assistantText: '你好呀。', endEventSeq: 4 }],
        },
        {
          sessionId: 'greet-3',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '晚安', assistantText: '晚安。', endEventSeq: 4 }],
        },
      ],
    })
    expect(slicePreview).toEqual({ llmRequiredSessions: 0, zeroLlmWatermarkSessions: 3 })
  })

  it('2. debounces continuous turns into ONE Dreaming run and logs organizerModel + affectedItemIds', async () => {
    const { ctx, mem, llmCalls } = await bootRealHost('debounce', {
      memoryConfig: {
        idleDreamDelayMs: 650,
        bootSweepDelayMs: 60_000,
      },
      organizerReply: () =>
        JSON.stringify({
          operations: [
            {
              op: 'add_item',
              target: 'facts_and_prefs',
              text: '用户计划下周搬去上海，且不吃香菜。',
              turnNumbers: [1, 2],
            },
          ],
        }),
    })

    try {
      const { agent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('m2-debounce-chat'),
        agentOptions: { provider: 'mock', model: 'chat-main' },
      })

      // Turn 1 ends; pause 350ms (< 650ms idle threshold) -> must NOT fire yet
      await say(agent, '我下周准备搬去上海住了。')
      await sleep(350)
      expect(llmCalls.filter(c => c.model === 'organizer-flash')).toHaveLength(0)

      // Turn 2 resets the idle timer; pause another 350ms -> still must NOT fire
      await say(agent, '对了，以后聊天别给我推荐带香菜的菜。')
      await sleep(350)
      expect(llmCalls.filter(c => c.model === 'organizer-flash')).toHaveLength(0)

      // Wait for full idle window -> consolidates BOTH turns in a SINGLE organizer call
      await waitUntil(() => llmCalls.filter(c => c.model === 'organizer-flash').length === 1)
      await waitUntil(() => mem.getSnapshot().agents['guzhou']?.dreaming.state === 'idle')
      const orgCalls = llmCalls.filter(c => c.model === 'organizer-flash')
      expect(orgCalls).toHaveLength(1)
      expect(orgCalls[0]!.raw).toContain('搬去上海')
      expect(orgCalls[0]!.raw).toContain('香菜')

      // Trace log includes organizerModel, organizerModelSource, and non-empty affectedItemIds
      const traces = mem.readDiagnosticTraces({ kind: 'dreaming', agentId: 'guzhou' })
      expect(traces).toHaveLength(1)
      const details = traces[0]!.details as Record<string, unknown>
      expect(details.organizerModel).toBe('mock/organizer-flash')
      expect(details.organizerModelSource).toBe('configured')
      expect(Array.isArray(details.affectedItemIds)).toBe(true)
      const affectedIds = details.affectedItemIds as string[]
      expect(affectedIds.length).toBe(1)

      // P2-12: Forgetting an item scrubs its ID from trace `details.affectedItemIds`
      await mem.forgetItem(affectedIds[0]!, { agentId: 'guzhou', reason: 'test scrub' })
      const tracesAfterForget = mem.readDiagnosticTraces({ kind: 'dreaming', agentId: 'guzhou' })
      expect(
        (tracesAfterForget[0]?.details as Record<string, unknown> | undefined)?.affectedItemIds,
      ).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('3. skips trivial greeting-only increments with 0 LLM calls, 0 user tasks, and 0 empty traces while still consolidating short substantive 1-turn facts', async () => {
    const { root, ctx, mem, infra, llmCalls } = await bootRealHost('trivial-filter', {
      chatReply: '早安呀。',
      memoryConfig: {
        idleDreamDelayMs: 400,
        bootSweepDelayMs: 60_000,
      },
      organizerReply: () =>
        JSON.stringify({
          operations: [
            {
              op: 'add_item',
              target: 'facts_and_prefs',
              text: '用户决定把主力编辑器换成 Neovim。',
              turnNumbers: [1],
            },
          ],
        }),
    })

    try {
      // Session A: pure greeting only
      const greetingHandle = await ctx.agents.create({
        sessionId: brandString<SessionId>('m2-greeting-only'),
        agentOptions: { provider: 'mock', model: 'chat-main' },
      })
      await say(greetingHandle.agent, '顾舟在吗')

      // Wait past idle window -> watermark advances silently with 0 LLM calls and 0 noise logs
      const statePath = join(root, 'memory', 'agents', 'guzhou', '.snapshots', 'dreaming_state.json')
      await waitUntil(() => {
        if (!existsSync(statePath)) return false
        const st = loadPersistedDreamingState(statePath)
        return (st.sessions['m2-greeting-only']?.dreamedUpToSeq ?? 0) > 0
      })

      expect(llmCalls.filter(c => c.model === 'organizer-flash')).toHaveLength(0)
      expect(mem.readDiagnosticTraces({ kind: 'dreaming', agentId: 'guzhou' })).toHaveLength(0)
      const userTasks = infra
        .getSnapshot()
        .scheduler.recentFinishedTasks.filter(
          t => t.kind === 'memory:dreaming' && t.visibility !== 'internal',
        )
      expect(userTasks).toHaveLength(0)
      expect(mem.getSnapshot().agents['guzhou']?.dreaming.lastCompletedAt).toBeUndefined()

      // Session B: 1 short substantive sentence -> MUST still run Dreaming after idle window
      const factHandle = await ctx.agents.create({
        sessionId: brandString<SessionId>('m2-short-fact'),
        agentOptions: { provider: 'mock', model: 'chat-main' },
      })
      await say(factHandle.agent, '我换用 Neovim 了')

      await waitUntil(() => llmCalls.filter(c => c.model === 'organizer-flash').length === 1)
      await waitUntil(() => mem.getSnapshot().agents['guzhou']?.dreaming.updatedItemsCount === 1)
      expect(mem.readDiagnosticTraces({ kind: 'dreaming', agentId: 'guzhou' })).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('4. hydrates lastCompletedAt across restarts, stays silent on clean boot (0 queue/0 traces), and catches up leftover undreamed sessions on boot', async () => {
    const sharedRoot = makeSandbox('boot-and-persist')
    let firstCompletedAt = 0

    // Phase 1: Produce 1 real Dreaming run and persist outcome
    {
      const { ctx, mem } = await bootRealHost('boot-p1', {
        rootDir: sharedRoot,
        memoryConfig: { autoDreamOnIdle: false, bootSweepDelayMs: 60_000 },
        organizerReply: () =>
          JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'facts_and_prefs',
                text: '用户喜欢在雨天喝热红茶。',
                turnNumbers: [1],
              },
            ],
          }),
      })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('m2-boot-done'),
          agentOptions: { provider: 'mock', model: 'chat-main' },
        })
        await say(agent, '我下雨天最喜欢泡一杯热红茶。')
        const res = await mem.runDreaming({ agentId: 'guzhou' })
        expect(res.processedSessions).toBe(1)
        expect(res.addedCount).toBe(1)
        firstCompletedAt = mem.getSnapshot().agents['guzhou']?.dreaming.lastCompletedAt ?? 0
        expect(firstCompletedAt).toBeGreaterThan(0)
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Phase 2: Clean restart with ZERO new sessions -> hydrates lastCompletedAt immediately,
    // and boot sweep enqueues ZERO dreaming tasks, makes ZERO LLM calls, writes ZERO new traces!
    {
      const { ctx, mem, infra, llmCalls } = await bootRealHost('boot-p2-clean', {
        rootDir: sharedRoot,
        memoryConfig: {
          autoDreamOnIdle: true,
          bootSweepDelayMs: 250,
          idleDreamDelayMs: 60_000,
        },
      })
      try {
        const snapBefore = mem.getSnapshot()
        expect(snapBefore.agents['guzhou']?.dreaming).toMatchObject({
          state: 'idle',
          lastCompletedAt: firstCompletedAt,
          processedSessions: 1,
          updatedItemsCount: 1,
        })
        const traceCountBefore = mem.readDiagnosticTraces({
          kind: 'dreaming',
          agentId: 'guzhou',
        }).length

        await sleep(800)

        expect(llmCalls.filter(c => c.model === 'organizer-flash')).toHaveLength(0)
        expect(
          infra
            .getSnapshot()
            .scheduler.recentFinishedTasks.filter(t => t.kind === 'memory:dreaming'),
        ).toHaveLength(0)
        expect(
          mem.readDiagnosticTraces({ kind: 'dreaming', agentId: 'guzhou' }),
        ).toHaveLength(traceCountBefore)
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Phase 3: Chat and close app BEFORE idle timer fires (leaving 1 undreamed write session)
    {
      const { ctx, llmCalls } = await bootRealHost('boot-p3-leftover', {
        rootDir: sharedRoot,
        memoryConfig: {
          autoDreamOnIdle: true,
          idleDreamDelayMs: 60_000,
          bootSweepDelayMs: 60_000,
        },
      })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('m2-boot-leftover'),
          agentOptions: { provider: 'mock', model: 'chat-main' },
        })
        await say(agent, '刚换了一台 32 寸 4K 显示器写代码，特别舒服。')
        await sleep(100)
        expect(llmCalls.filter(c => c.model === 'organizer-flash')).toHaveLength(0)
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Phase 4: Restart -> local boot check detects leftover undreamed session and catches it up!
    {
      const { ctx, mem, llmCalls } = await bootRealHost('boot-p4-catchup', {
        rootDir: sharedRoot,
        memoryConfig: {
          autoDreamOnIdle: true,
          bootSweepDelayMs: 250,
          idleDreamDelayMs: 60_000,
        },
        organizerReply: () =>
          JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'shared_facts',
                text: '用户使用 32 寸 4K 显示器进行开发。',
                turnNumbers: [1],
              },
            ],
          }),
      })
      try {
        await waitUntil(() => llmCalls.filter(c => c.model === 'organizer-flash').length === 1, 5_000)
        await waitUntil(
          () => (mem.getSnapshot().agents['guzhou']?.dreaming.lastCompletedAt ?? 0) > firstCompletedAt,
          4_000,
        )
        const orgCalls = llmCalls.filter(c => c.model === 'organizer-flash')
        expect(orgCalls).toHaveLength(1)
        expect(orgCalls[0]!.raw).toContain('32 寸 4K 显示器')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Phase 5: Legacy dreaming_state.json without lastCompletedAt still hydrates from sessions[].lastDreamedAt
    {
      const legacyRoot = makeSandbox('legacy-hydrate')
      const legacySnapDir = join(legacyRoot, 'memory', 'agents', 'guzhou', '.snapshots')
      mkdirSync(legacySnapDir, { recursive: true })
      writeFileSync(
        join(legacySnapDir, 'dreaming_state.json'),
        JSON.stringify({
          sessions: {
            old_sess: { dreamedUpToSeq: 12, lastDreamedAt: 1_760_000_000_000 },
          },
          lastRunAt: 1_760_000_000_000,
        }),
        'utf8',
      )
      const { ctx, mem } = await bootRealHost('boot-p5-legacy', {
        rootDir: legacyRoot,
        memoryConfig: { autoDreamOnIdle: false, bootSweepDelayMs: 60_000 },
      })
      try {
        expect(mem.getSnapshot().agents['guzhou']?.dreaming.lastCompletedAt).toBe(
          1_760_000_000_000,
        )
      } finally {
        await ctx.fiber.dispose()
      }
    }
  }, 25_000)

  it('5. Codex M2 regressions: greeting skip never jumps past unclosed turns (P1-02), boot sweep never overrides fresh post-boot debounce (P2-01), and v2 greeting-only restart stays without fake lastCompletedAt (P2-05)', async () => {
    // P1-02: Turn 1 greeting closed at seq 4 + Turn 2 substantive unclosed open turn ending at seq 8 -> watermark MUST stop at seq 4!
    {
      const root = makeSandbox('p1-02-unclosed')
      const topology = createMemoryTopology({
        memoryRootDir: join(root, 'memory'),
        externalIndexRootDir: join(root, 'cache', 'memory-index'),
      })
      const cas = new CasFileStore()
      const llmCalled = { count: 0 }
      const events = [
        { seq: 1, type: 'turn/start', timestamp: 1000, data: {} },
        {
          seq: 2,
          type: 'user/message',
          timestamp: 1001,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '早安' }] },
        },
        {
          seq: 3,
          type: 'assistant/message',
          timestamp: 1002,
          data: { content: [{ type: 'text', text: '早安呀。' }] },
        },
        { seq: 4, type: 'turn/end', timestamp: 1003, data: {} },
        { seq: 5, type: 'turn/start', timestamp: 2000, data: {} },
        {
          seq: 6,
          type: 'user/message',
          timestamp: 2001,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '我下周准备搬去杭州了。' }],
          },
        },
        {
          seq: 7,
          type: 'assistant/message',
          timestamp: 2002,
          data: { content: [{ type: 'text', text: '杭州很棒！' }] },
        },
      ] as any[]

      const res1 = await runIncrementalDreaming({
        agentId: 'guzhou',
        topology,
        cas,
        skipTrivialGreetingSessions: true,
        sessions: [{ sessionId: 'sess-unclosed', currentSeq: 7, events }],
        async invokeLlm() {
          llmCalled.count += 1
          return { text: '{"operations":[]}', totalTokens: 10 }
        },
      })
      expect(res1.skippedTrivialGreetingSessions).toBe(1)
      expect(llmCalled.count).toBe(0)
      const persistedAfter1 = loadPersistedDreamingState(
        topology.forAgent('guzhou').dreamingStateFile,
      )
      expect(persistedAfter1.sessions['sess-unclosed']?.dreamedUpToSeq).toBe(4)

      // Once Turn 2 closes at seq 8, the next run sees Turn 2 and consolidates it!
      const closedEvents = [...events, { seq: 8, type: 'turn/end', timestamp: 2005, data: {} }] as any[]
      const seenPrompts: string[] = []
      const res2 = await runIncrementalDreaming({
        agentId: 'guzhou',
        topology,
        cas,
        skipTrivialGreetingSessions: true,
        sessions: [{ sessionId: 'sess-unclosed', currentSeq: 8, events: closedEvents }],
        async invokeLlm(call) {
          seenPrompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 20 }
        },
      })
      expect(res2.processedSessions).toBe(1)
      expect(seenPrompts.join('\n')).toContain('搬去杭州')
    }

    // P2-01 & P2-05: Chat started right after boot with long idle window MUST NOT be preempted by bootSweep,
    // and restarting after a greeting-only skip MUST NOT fabricate lastCompletedAt!
    const sharedRoot = makeSandbox('p2-01-p2-05')
    {
      const { ctx, llmCalls } = await bootRealHost('p2-01', {
        rootDir: sharedRoot,
        chatReply: '早安呀。',
        memoryConfig: {
          autoDreamOnIdle: true,
          bootSweepDelayMs: 300,
          idleDreamDelayMs: 60_000,
        },
      })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('m2-post-boot-chat'),
          agentOptions: { provider: 'mock', model: 'chat-main' },
        })
        await say(agent, '我刚开机就在写 M2 的测试，过一会儿再继续聊。')
        // Wait well past bootSweepDelayMs (300ms) + 1000ms -> 60s idle debounce must remain intact!
        await sleep(1_600)
        expect(llmCalls.filter(c => c.model === 'organizer-flash')).toHaveLength(0)
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // P2-05: Greeting-only skip persists v2 state, and rebooting MUST keep lastCompletedAt undefined
    const v2Root = makeSandbox('p2-05-v2-greet')
    {
      const { ctx, mem } = await bootRealHost('p2-05-run1', {
        rootDir: v2Root,
        chatReply: '早安呀。',
        memoryConfig: {
          autoDreamOnIdle: true,
          idleDreamDelayMs: 350,
          bootSweepDelayMs: 60_000,
        },
      })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('m2-v2-greet'),
          agentOptions: { provider: 'mock', model: 'chat-main' },
        })
        await say(agent, '早安')
        const statePath = join(v2Root, 'memory', 'agents', 'guzhou', '.snapshots', 'dreaming_state.json')
        await waitUntil(() => {
          if (!existsSync(statePath)) return false
          return (loadPersistedDreamingState(statePath).sessions['m2-v2-greet']?.dreamedUpToSeq ?? 0) > 0
        })
        expect(mem.getSnapshot().agents['guzhou']?.dreaming.lastCompletedAt).toBeUndefined()
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }
    {
      const { ctx, mem } = await bootRealHost('p2-05-run2', {
        rootDir: v2Root,
        memoryConfig: {
          autoDreamOnIdle: false,
          bootSweepDelayMs: 60_000,
        },
      })
      try {
        expect(mem.getSnapshot().agents['guzhou']?.dreaming.lastCompletedAt).toBeUndefined()
      } finally {
        await ctx.fiber.dispose()
      }
    }
  }, 20_000)
})
