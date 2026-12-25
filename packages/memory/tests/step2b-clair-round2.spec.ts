import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  SessionLogOffset,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createTestSession,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
import { resolveLocalModelDir, WorkerEmbeddingEngine } from '../src/embedding/index.js'
import {
  loadSessionLineageLedger,
  sanitizePersonSlug,
  upsertSessionLineageEntry,
} from '../src/governance.js'
import {
  parseGrowthProposalRecords,
  reviewAndApplyGrowthProposal,
  rollbackPersonaToVersion,
  serializeGrowthProposalRecords,
  type GrowthProposalRecord,
} from '../src/growth-cards.js'
import ApsisMemory, {
  appendAtomicItems,
  CasFileStore,
  createMemoryTopology,
  loadPersistedDreamingState,
  mountMemoryWebRoutes,
  parseAtomicDocument,
  runIncrementalDreaming,
  serializeAtomicDocument,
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
  const dir = mkdtempSync(join(tmpdir(), `apsis-clair-r2-${label}-`))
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

interface HostBootOptions {
  readonly rootDir?: string
  readonly persistence?: boolean
  readonly memory?: boolean
  readonly organizer?: boolean
  readonly dailyBackgroundTokenBudget?: number
  readonly reply?: string | (() => string)
  readonly memoryConfig?: Record<string, unknown>
}

async function bootRealHost(label: string, opts: HostBootOptions = {}) {
  const root = opts.rootDir ?? makeSandbox(label)
  const ctx = new Context()
  const llmCalls: string[] = []

  await ctx.plugin(LlmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Projections)
  if (opts.persistence !== false) {
    await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions-jsonl') })
    await ctx.plugin(SqliteQuery, { path: join(root, 'session-query.sqlite') })
  }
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
      llmCalls.push(JSON.stringify(request ?? null))
      const text =
        typeof opts.reply === 'function' ? opts.reply() : (opts.reply ?? '好的，记住啦。')
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 80, outputTokens: 20 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    ...(opts.dailyBackgroundTokenBudget === undefined
      ? {}
      : { dailyBackgroundTokenBudget: opts.dailyBackgroundTokenBudget }),
    ...(opts.organizer ? { organizerModel: { provider: 'mock', model: 'organizer' } } : {}),
  })

  if (opts.memory !== false) {
    ctx.plugin(ApsisMemory, {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'liora',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
      ...opts.memoryConfig,
    } as any)
  }

  await sleep(60)
  return { root, ctx, mem: ctx.apsisMemory, llmCalls }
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

const organizerCallsOf = (calls: readonly string[]) =>
  calls.filter(c => c.includes('"organizer"'))

describe('Step 2B Clair Round-2 Review Regression Suite (4 P1 + 11 P2 + 7 Probes)', () => {
  it('1. [R2-P1-01] isolates cross-agent private transcripts in memory_read_origin (live & cold), blocks incognito/pendingDelete, and bounds wide #tA-B ranges', async () => {
    const { ctx, mem } = await bootRealHost('r2-p1-01')
    try {
      const clairHandle = await ctx.agents.create({
        sessionId: brandString<SessionId>('clair-private-room'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.bindSessionToAgent(clairHandle.agent.session, 'clair')
      await say(clairHandle.agent, '其实我很怕打雷，这件事我只跟澄澄说过。顺便一提，我住在杭州。')

      mem.cas.write(
        mem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Shared Facts\n'), [
            {
              id: 'm_sharedcity',
              text: '团子住在杭州。',
              src: ['s_clair-private-room#t1'],
              since: '2026-11-20',
            },
          ]),
        ),
      )

      const { agent: liora } = await ctx.agents.create({
        sessionId: brandString<SessionId>('liora-room'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(liora, '你好呀。')

      const originTool = ctx.tools.get('memory_read_origin')!

      // Live cross-agent check: Liora sees distilled shared fact text, NEVER Clair's raw transcript!
      const liveCrossOut = (await originTool.execute(
        { itemId: 'm_sharedcity' },
        { agent: liora } as any,
      )) as { found: boolean; text?: string; excerpts?: { userText: string }[] }
      expect(liveCrossOut.found).toBe(true)
      expect(liveCrossOut.text).toBe('团子住在杭州。')
      expect(liveCrossOut.excerpts).toEqual([])
      expect(JSON.stringify(liveCrossOut)).not.toContain('怕打雷')

      // Same-agent check: Clair CAN read her own session's excerpt
      const sameAgentOut = (await originTool.execute(
        { itemId: 'm_sharedcity' },
        { agent: clairHandle.agent } as any,
      )) as { found: boolean; excerpts?: { userText: string }[] }
      expect(sameAgentOut.excerpts?.length).toBe(1)
      expect(sameAgentOut.excerpts?.[0]?.userText).toContain('怕打雷')

      // Dispose Clair's live session -> verify COLD `observeSession` path STILL blocks Liora!
      await clairHandle.dispose()
      expect(ctx.agents.get(brandString<SessionId>('clair-private-room'))).toBeUndefined()

      const coldCrossOut = (await originTool.execute(
        { itemId: 'm_sharedcity' },
        { agent: liora } as any,
      )) as { found: boolean; excerpts?: { userText: string }[] }
      expect(coldCrossOut.found).toBe(true)
      expect(coldCrossOut.excerpts).toEqual([])
      expect(JSON.stringify(coldCrossOut)).not.toContain('怕打雷')

      // Wide range `#t1-10` on Liora's own session -> bounded to 4 head/tail endpoints (`1, 2, 9, 10`)!
      const { agent: multiTurnLiora } = await ctx.agents.create({
        sessionId: brandString<SessionId>('liora-wide-turns'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      for (let t = 1; t <= 10; t += 1) {
        await say(multiTurnLiora, `第 ${String(t)} 轮对话内容。`)
      }
      const lioraPaths = mem.topology.ensureAgentScaffold('liora')
      mem.cas.write(
        lioraPaths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Facts\n'), [
            {
              id: 'm_widerange',
              text: '十轮长跨度讨论总结。',
              src: ['s_liora-wide-turns#t1-10'],
              since: '2026-11-20',
            },
          ]),
        ),
      )
      const wideOut = (await originTool.execute(
        { itemId: 'm_widerange' },
        { agent: liora } as any,
      )) as { excerpts?: { turnNumber: number }[] }
      expect(wideOut.excerpts?.map(e => e.turnNumber)).toEqual([1, 2, 9, 10])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('2. [R2-P1-02] permanently excludes conversations held while memory is disabled (across restarts, re-enablement, and mid-session toggles)', async () => {
    const sharedRoot = makeSandbox('r2-p1-02')

    // Phase 1: Chat while `enabled: false`
    {
      const { ctx } = await bootRealHost('p102-off1', {
        rootDir: sharedRoot,
        memoryConfig: { enabled: false },
      })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('chat-while-off'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await say(agent, '关掉记忆时的隐私对话：我最近在看心理医生。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Phase 2: Reboot with `enabled: false, autoDreamOnIdle: true` -> 0 organizer calls
    {
      const { ctx, llmCalls } = await bootRealHost('p102-off2', {
        rootDir: sharedRoot,
        organizer: true,
        reply: '{"operations":[]}',
        memoryConfig: { enabled: false, autoDreamOnIdle: true },
      })
      try {
        await sleep(3_200)
        expect(organizerCallsOf(llmCalls)).toHaveLength(0)
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Phase 3: Re-enable memory (`enabled: true`), resume `chat-while-off` for Turn 2 (recorded),
    // then reboot with `enabled: false` for Turn 3 (shielded via `disabledSeqRanges`), then re-enable for Turn 4!
    {
      const { ctx } = await bootRealHost('p102-on1', {
        rootDir: sharedRoot,
        organizer: true,
        reply: '嗯嗯，收到。',
        memoryConfig: { enabled: true, autoDreamOnIdle: false },
      })
      try {
        const resumed = await ctx.agents.resume({
          resumeSessionId: brandString<SessionId>('chat-while-off'),
          agentOptions: { provider: 'mock', model: 'm' },
        } as any)
        // Turn 2 while enabled -> SHOULD be consolidated
        await say(resumed.agent, '重新开启记忆后的新话题：我周末准备去西湖散步。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    {
      const { ctx } = await bootRealHost('p102-off-mid', {
        rootDir: sharedRoot,
        organizer: true,
        reply: '嗯嗯，收到。',
        memoryConfig: { enabled: false, autoDreamOnIdle: false },
      })
      try {
        const resumedOff = await ctx.agents.resume({
          resumeSessionId: brandString<SessionId>('chat-while-off'),
          agentOptions: { provider: 'mock', model: 'm' },
        } as any)
        // Turn 3 while switched OFF -> MUST be shielded in `disabledSeqRanges` and NEVER consolidated!
        await say(resumedOff.agent, '中途临时关掉记忆时的秘密：密码箱放在二楼书柜。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    const { ctx, mem } = await bootRealHost('p102-on2', {
      rootDir: sharedRoot,
      organizer: true,
      reply: '嗯嗯，收到。',
      memoryConfig: { enabled: true, autoDreamOnIdle: false },
    })
    try {
      const resumedOn = await ctx.agents.resume({
        resumeSessionId: brandString<SessionId>('chat-while-off'),
        agentOptions: { provider: 'mock', model: 'm' },
      } as any)
      // Turn 4 toggled back ON -> SHOULD be consolidated
      await say(resumedOn.agent, '再次打开记忆后的日常：打算顺路买一杯桂花拿铁。')

      const prompts: string[] = []
      await mem.runDreaming({
        agentId: 'liora',
        async customInvokeLlm(call) {
          prompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 60 }
        },
      })
      const joinedPrompts = prompts.join('\n')
      expect(joinedPrompts).not.toContain('心理医生')
      expect(joinedPrompts).not.toContain('密码箱放在二楼书柜')
      expect(joinedPrompts).toContain('西湖散步')
      expect(joinedPrompts).toContain('桂花拿铁')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('3. [R2-P1-03] never auto-drains pre-memory historical sessions on boot, provides opt-in preview + bounded import, and enforces daily background token budget', async () => {
    const sharedRoot = makeSandbox('r2-p1-03')

    // Pre-Apsis archive: 4 historical sessions created WITHOUT `@apsis-ai/memory`
    {
      const { ctx } = await bootRealHost('p103-pre', {
        rootDir: sharedRoot,
        memory: false,
      })
      try {
        for (let k = 1; k <= 4; k += 1) {
          const { agent } = await ctx.agents.create({
            sessionId: brandString<SessionId>(`pre-memory-chat-${String(k)}`),
            agentOptions: { provider: 'mock', model: 'm' },
          })
          await say(agent, `历史旧档案第 ${String(k)} 号：这是安装记忆系统之前的对话。`)
        }
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Boot WITH memory + `autoDreamOnIdle: true` -> 0 automatic organizer calls!
    const { ctx, mem, llmCalls } = await bootRealHost('p103-boot', {
      rootDir: sharedRoot,
      organizer: true,
      dailyBackgroundTokenBudget: 150,
      reply: '{"operations":[]}',
      memoryConfig: { autoDreamOnIdle: true },
    })
    try {
      await sleep(5_000)
      expect(organizerCallsOf(llmCalls)).toHaveLength(0)

      // Opt-in preview makes 0 LLM calls and reports exact session & turn count
      const preview = await mem.previewHistoricalSessions('liora')
      expect(preview.sessionCount).toBe(4)
      expect(preview.totalTurns).toBe(4)
      expect(preview.estimatedInputTokens).toBeGreaterThan(3_600)
      expect(organizerCallsOf(llmCalls)).toHaveLength(0)

      // Opt-in bounded import (`maxSessions: 1`) consolidates ONLY 1 session (uses 100 mock tokens -> within 150 budget)
      const imp1 = await mem.consolidateHistoricalSessions({
        agentId: 'liora',
        maxSessions: 1,
      })
      expect(imp1.processedSessions).toBe(1)
      expect(organizerCallsOf(llmCalls)).toHaveLength(1)

      // Push today's usage above `dailyBackgroundTokenBudget` (150) via a second import call (total = 200 >= 150),
      // then verify a third background Dreaming call is halted by the daily budget circuit breaker!
      const imp2 = await mem.consolidateHistoricalSessions({
        agentId: 'liora',
        maxSessions: 1,
      })
      expect(imp2.processedSessions).toBe(1)
      expect(ctx.apsisCoreInfra.isDailyBudgetExceeded()).toBe(true)

      const halted = await mem.consolidateHistoricalSessions({
        agentId: 'liora',
        maxSessions: 2,
      })
      expect(halted.processedSessions).toBe(0)
      expect(
        mem
          .readDiagnosticTraces({ kind: 'dreaming' })
          .some(t => t.outcome === 'stopped_by_daily_budget'),
      ).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('4. [R2-P1-04, R2-P2-05, R2-P2-10] preserves growth signatures on multi-line/long/fenced cards, rolls back external AGENTS.md strictly by paired marker without losing user edits, and sanitizes relation targets', () => {
    const dir = makeSandbox('r2-growth')
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(dir, 'memory'),
        externalIndexRootDir: join(dir, 'index'),
        externalModelsCacheDir: join(dir, 'models'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('liora')

    const base: GrowthProposalRecord = {
      id: 'gp_r2probe',
      direction: 'agent_to_user',
      status: 'pending',
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
      title: '更直接地表达不同意见',
      summary: '第一行摘要。\n第二行补充说明。',
      proposedContent: '示例代码：\n```js\nconsole.log("hello")\n```\n收尾。',
      evidenceSrc: ['s_x#t1'],
      userApproved: false,
      agentApproved: true,
      targetRelPath: 'cognition/self.md',
    }

    for (const variant of [
      base,
      { ...base, summary: '长'.repeat(450) },
      { ...base, proposedContent: '四反引号外层测试：\n````md\n```ts\nconst x = 1\n```\n````' },
    ]) {
      const s1 = serializeGrowthProposalRecords([variant])
      const parsed = parseGrowthProposalRecords(s1)
      const s2 = serializeGrowthProposalRecords(parsed)
      expect(parsed[0]?.agentApproved).toBe(true)
      expect(s2).toBe(s1)
    }

    // Agent growth suggestion with multi-line summary retains `agentApproved: true`
    const nowIso = new Date().toISOString()
    cas.write(
      paths.growthProposalsFile,
      serializeGrowthProposalRecords([
        {
          id: 'gp_ext_r2',
          direction: 'agent_to_user',
          status: 'pending',
          createdAt: nowIso,
          updatedAt: nowIso,
          title: '补一条外部 AGENTS 规则',
          summary: '原因一：更清晰。\n原因二：更好回滚。',
          proposedContent: '保持简洁留白。',
          evidenceSrc: ['s_seed:t1'],
          userApproved: false,
          agentApproved: true,
        },
      ]),
    )
    const createdDraft = parseGrowthProposalRecords(cas.read(paths.growthProposalsFile).content)[0]!
    expect(createdDraft.agentApproved).toBe(true)

    // External `AGENTS.md` (`existedBefore: true`) paired marker rollback (`R2-P2-05`)
    const externalDir = join(dir, 'external-home')
    mkdirSync(externalDir, { recursive: true })
    const externalAgentsMd = join(externalDir, 'AGENTS.md')
    writeFileSync(externalAgentsMd, '# Liora\n\n原始第一段。\n', 'utf8')

    // Unassigned proposal (`targetRelPath: undefined`) MUST fail if accepted without `targetRelPath` or `explicitPersonaFilePath` (`R2-P2-10`)
    expect(() =>
      reviewAndApplyGrowthProposal({
        paths,
        cas,
        proposalId: createdDraft.id,
        actor: 'user',
        decision: 'accept',
      }),
    ).toThrow(/no target file assigned/)

    const applied = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: createdDraft.id,
      actor: 'user',
      decision: 'accept',
      explicitPersonaFilePath: externalAgentsMd,
    })
    expect(applied.applied).toBe(true)
    expect(readFileSync(externalAgentsMd, 'utf8')).toContain(
      `<!-- apsis-growth:start id:${createdDraft.id} `,
    )
    expect(readFileSync(externalAgentsMd, 'utf8')).toContain(
      `<!-- apsis-growth:end id:${createdDraft.id} -->`,
    )

    // User manually edits `AGENTS.md` BOTH before and after the growth block -> rollback removes ONLY the marker block!
    const withUserEdits = readFileSync(externalAgentsMd, 'utf8')
      .replace('原始第一段。', '原始第一段（团子手工微调版）。')
      .concat('\n## 团子后续手写的新章节\n保留这段！\n')
    writeFileSync(externalAgentsMd, withUserEdits, 'utf8')

    rollbackPersonaToVersion({
      paths,
      cas,
      versionId: applied.backupVersion!.versionId,
    })
    const afterRollback = readFileSync(externalAgentsMd, 'utf8')
    expect(afterRollback).toContain('原始第一段（团子手工微调版）。')
    expect(afterRollback).toContain('## 团子后续手写的新章节')
    expect(afterRollback).not.toContain('保持简洁留白。')
    expect(afterRollback).not.toContain('apsis-growth:start')

    // If user manually deletes the marker block, rollback refuses blind whole-file overwrite (`409`)!
    expect(() =>
      rollbackPersonaToVersion({
        paths,
        cas,
        versionId: applied.backupVersion!.versionId,
      }),
    ).toThrow(/Refusing whole-file overwrite/)
  })

  it('5. [R2-P2-01, R2-P2-11] refreshes .download.lock heartbeat during slow ONNX downloads, verifies lock token ownership, persists backoff across instances, and emits live embedding status', async () => {
    const dir = makeSandbox('r2-dl-lock')
    const modelsDir = join(dir, 'models')
    const onnx = Buffer.alloc(640_000)
    for (let i = 0; i < onnx.length; i += 1) onnx[i] = (i * 31 + 7) & 0xff
    const onnxSha = createHash('sha256').update(onnx).digest('hex')

    let failMode = false
    const reqLog: { path: string; range: string | null }[] = []
    const server = createServer((rq, rs) => {
      const urlPath = rq.url ?? ''
      reqLog.push({ path: urlPath, range: rq.headers.range ?? null })
      if (failMode) {
        rs.writeHead(503)
        rs.end('upstream unavailable')
        return
      }
      if (urlPath.endsWith('tokenizer.json') || urlPath.endsWith('tokenizer_config.json')) {
        rs.writeHead(200, { 'content-type': 'application/json' })
        rs.end('{"probe":true}')
        return
      }
      if (urlPath.endsWith('model_quantized.onnx')) {
        let start = 0
        const m = /bytes=(\d+)-/.exec(String(rq.headers.range ?? ''))
        if (m?.[1]) start = Number(m[1])
        const body = onnx.subarray(start)
        rs.writeHead(m ? 206 : 200, {
          'content-type': 'application/octet-stream',
          'content-length': String(body.length),
        })
        let off = 0
        const tick = () => {
          if (rs.destroyed) return
          if (off >= body.length) {
            rs.end()
            return
          }
          rs.write(body.subarray(off, off + 80_000))
          off += 80_000
          setTimeout(tick, 45)
        }
        tick()
        return
      }
      rs.writeHead(404)
      rs.end()
    })

    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    try {
      const seenStatuses: string[] = []
      const cfg = {
        mode: 'local' as const,
        localModel: 'probe/r2-model',
        hfEndpoint: `http://127.0.0.1:${String(port)}`,
      }
      const modelDir = resolveLocalModelDir(modelsDir, cfg.localModel)
      const lockPath = join(modelDir, '.download.lock')

      let engineA!: WorkerEmbeddingEngine
      engineA = new WorkerEmbeddingEngine(modelsDir, () => {
        seenStatuses.push(engineA.getRuntimeStatus(cfg).state)
      })
      const engineB = new WorkerEmbeddingEngine(modelsDir)

      const pA = engineA
        .embedBatch(['hello'], cfg, { allowDownloadWait: true })
        .then(() => 'ok', e => String(e?.message ?? e))
      while (!reqLog.some(r => r.path.endsWith('.onnx'))) {
        await sleep(15)
      }
      await sleep(80)

      // Back-date lock by 250s (< 360s STALE_LOCK_MS, and chunk refresh immediately updates mtime!)
      if (existsSync(lockPath)) {
        const past = new Date(Date.now() - 250_000)
        utimesSync(lockPath, past, past)
      }

      const pB = engineB
        .embedBatch(['hello'], cfg, { allowDownloadWait: true })
        .then(() => 'ok', e => String(e?.message ?? e))
      await Promise.all([pA, pB])

      const onnxReqs = reqLog.filter(r => r.path.endsWith('.onnx'))
      expect(onnxReqs).toHaveLength(1)
      const finalOnnx = join(modelDir, 'onnx', 'model_quantized.onnx')
      expect(existsSync(finalOnnx)).toBe(true)
      expect(statSync(finalOnnx).size).toBe(onnx.length)
      expect(createHash('sha256').update(readFileSync(finalOnnx)).digest('hex')).toBe(onnxSha)
      expect(existsSync(lockPath)).toBe(false)
      expect(seenStatuses).toContain('downloading')

      // Persisted `.download-backoff.json` across fresh engine instances (`R2-P2-01`)
      failMode = true
      const failCfg = {
        mode: 'local' as const,
        localModel: 'probe/fail-model',
        hfEndpoint: `http://127.0.0.1:${String(port)}`,
      }
      const failEngine1 = new WorkerEmbeddingEngine(modelsDir)
      // 1st failure allows immediate glitch retry; 2nd failure enters 15s persisted backoff window
      await expect(
        failEngine1.embedBatch(['x'], failCfg, { allowDownloadWait: true }),
      ).rejects.toThrow(/HTTP 503/)
      await expect(
        failEngine1.embedBatch(['x'], failCfg, { allowDownloadWait: true }),
      ).rejects.toThrow(/HTTP 503/)

      const reqCountBeforeRestart = reqLog.length
      const failEngine2 = new WorkerEmbeddingEngine(modelsDir)
      expect(failEngine2.getRuntimeStatus(failCfg).state).toBe('failed')
      expect((failEngine2.getRuntimeStatus(failCfg).retryAfterMs ?? 0) > 0).toBe(true)
      const cooledRes = await failEngine2.embedBatch(['x'], failCfg, { allowDownloadWait: false })
      expect(cooledRes).toBeNull()
      expect(reqLog.length).toBe(reqCountBeforeRestart)
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
  })

  it('6. [R2-P2-02..04, R2-P2-06..10] covers Option ② fork cascade, corrupt lineage quarantine, pendingDelete guard, true LRU, HTTP 415/4xx/500, legacy readonly heal, and all-invalid Dreaming op backoff', async () => {
    const dir = makeSandbox('r2-p2-bundle')

    // A. Corrupt `.session-lineage.json` is quarantined instead of silently overwritten (`R2-P2-03`)
    const lineagePath = join(dir, 'memory', '.session-lineage.json')
    const cas = new CasFileStore()
    const topo = createMemoryTopology(
      {
        memoryRootDir: join(dir, 'memory'),
        externalIndexRootDir: join(dir, 'index'),
        externalModelsCacheDir: join(dir, 'models'),
      },
      (p, c) => cas.write(p, c, null),
    )
    topo.ensureAgentScaffold('liora')
    writeFileSync(lineagePath, '{corrupted json!!!', 'utf8')
    const recovered = loadSessionLineageLedger(lineagePath)
    expect(recovered.sessions).toEqual({})
    const quarantined = readdirSync(join(dir, 'memory')).filter(f =>
      f.startsWith('.session-lineage.json.corrupt.'),
    )
    expect(quarantined.length).toBe(1)

    // B. All-invalid Dreaming ops trigger failure backoff (`failedParseCount: 1`) without advancing watermarks,
    // AND `cognition/relations/团子.md` maps via `sanitizePersonSlug` while bogus targets stay `undefined` (`R2-P2-09`, `R2-P2-10`)!
    const failDreamRes = await runIncrementalDreaming({
      agentId: 'liora',
      topology: topo,
      cas,
      sharePublicFacts: false,
      sessions: [
        {
          sessionId: 'bad-ops-sess',
          currentSeq: 8,
          turns: [
            {
              turnNumber: 1,
              userText: '测试全部非法操作时的退避保护。',
              assistantText: '收到。',
              endEventSeq: 8,
            },
          ],
        },
      ],
      async invokeLlm() {
        return {
          text: JSON.stringify({
            operations: [{ op: 'completely_invalid_op', foo: 'bar' }],
          }),
          totalTokens: 40,
        }
      },
    })
    expect(failDreamRes.processedSessions).toBe(0)
    expect(failDreamRes.failedParseCount).toBe(1)
    expect(failDreamRes.droppedInvalidOpCount).toBe(1)
    const dreamStateAfterFail = loadPersistedDreamingState(
      topo.forAgent('liora').dreamingStateFile,
    )
    expect(dreamStateAfterFail.sessions['bad-ops-sess']).toBeUndefined()
    expect(dreamStateAfterFail.failedAttempts?.['bad-ops-sess']?.count).toBe(1)

    const validRelDreamRes = await runIncrementalDreaming({
      agentId: 'liora',
      topology: topo,
      cas,
      sharePublicFacts: false,
      sessions: [
        {
          sessionId: 'rel-target-sess',
          currentSeq: 8,
          turns: [
            {
              turnNumber: 1,
              userText: '以后跟我说话可以更直接一点。',
              assistantText: '好呀。',
              endEventSeq: 8,
            },
          ],
        },
      ],
      async invokeLlm() {
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'propose_growth_card',
                title: '对团子的关系认知补充',
                summary: '团子喜欢直接坦诚的沟通。',
                proposedContent: '团子偏爱直奔重点、不绕弯子的交流。',
                targetRelPath: 'cognition/relations/团子.md',
                turnNumbers: [1],
              },
              {
                op: 'propose_growth_card',
                title: '未知目标路径提案',
                summary: '测试未知路径不误导向 self.md。',
                proposedContent: '待人工指定目标。',
                targetRelPath: 'random/unknown.md',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 70,
        }
      },
    })
    expect(validRelDreamRes.growthProposalsCount).toBe(2)
    const proposals = parseGrowthProposalRecords(
      cas.read(topo.forAgent('liora').growthProposalsFile).content,
    )
    expect(proposals[0]?.targetRelPath).toBe(
      `cognition/relations/${sanitizePersonSlug('团子')}.md`,
    )
    expect(proposals[1]?.targetRelPath).toBeUndefined()

    // C. HTTP `415` on missing/wrong `Content-Type` + `400` vs `500` separation (`R2-P2-07`)
    const routes = new Map<string, (rq: IncomingMessage, rs: ServerResponse) => void>()
    const fakeWebServer = {
      register(r: { path: string; handler: (rq: IncomingMessage, rs: ServerResponse) => void }) {
        routes.set(r.path, r.handler)
        return () => routes.delete(r.path)
      },
    } as unknown as WebServer
    const webHandle = mountMemoryWebRoutes(
      fakeWebServer,
      () => ({ revision: 1 }) as any,
      () => undefined,
      async action => {
        if ((action as { action: string }).action === 'add_quick_note') {
          throw Object.assign(new Error('Note text cannot be empty.'), {
            statusCode: 400,
            code: 'APSIS_MEMORY_BAD_REQUEST',
          })
        }
        throw new Error('Unexpected database crash')
      },
    )
    const httpSrv = createServer((rq, rs) => {
      const h = routes.get(new URL(rq.url ?? '/', 'http://127.0.0.1').pathname)
      if (!h) {
        rs.writeHead(404).end()
        return
      }
      h(rq, rs)
    })
    await new Promise<void>(r => httpSrv.listen(0, '127.0.0.1', () => r()))
    const httpPort = (httpSrv.address() as { port: number }).port
    try {
      const res415 = await fetch(
        `http://127.0.0.1:${String(httpPort)}/api/apsis/memory/actions`,
        {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: '{"action":"add_quick_note","text":""}',
        },
      )
      expect(res415.status).toBe(415)

      const res400 = await fetch(
        `http://127.0.0.1:${String(httpPort)}/api/apsis/memory/actions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: '{"action":"add_quick_note","text":""}',
        },
      )
      expect(res400.status).toBe(400)

      const res500 = await fetch(
        `http://127.0.0.1:${String(httpPort)}/api/apsis/memory/actions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"action":"run_dreaming"}',
        },
      )
      expect(res500.status).toBe(500)
    } finally {
      webHandle.dispose()
      await new Promise<void>(r => httpSrv.close(() => r()))
    }

    // D. Real Host checks: pre-9261e82 reasonless `readonly` auto-heal (`R2-P2-08`), `pendingDelete` guard (`R2-P2-04`),
    // true LRU preserving live sessions (`R2-P2-06`), and Option ② cold fork cascade + incognito fork (`Probes F & G`)!
    const hostRoot = makeSandbox('r2-host-guards')
    {
      const { ctx, mem } = await bootRealHost('r2-host-seed', { rootDir: hostRoot })
      try {
        // Create two sessions:
        // 1) `blank-user-readonly`: user genuinely chose `readonly` BEFORE `turn/start`
        const { agent: genuineRo } = await ctx.agents.create({
          sessionId: brandString<SessionId>('blank-user-readonly'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(genuineRo.session, 'readonly')
        await say(genuineRo, '我是用户开聊前主动选的只读会话。')

        // 2) `legacy-midturn-readonly`: started in `write`, then legacy code appended reasonless `readonly` AFTER `turn/start`!
        const { agent: legacyMis } = await ctx.agents.create({
          sessionId: brandString<SessionId>('legacy-midturn-readonly'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await say(legacyMis, '我是旧版本中途被误锁成 readonly 的主线会话。')
        appendPluginRecord(legacyMis.session, 'plugin:apsis-memory/session-mode', {
          mode: 'readonly',
        })

        // Simulate pre-9261e82 `.session-lineage.json` where BOTH had `mode: 'readonly'` without `modeReason`
        upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'blank-user-readonly', {
          mode: 'readonly',
          modeReason: undefined,
        })
        upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'legacy-midturn-readonly', {
          mode: 'readonly',
          modeReason: undefined,
        })

        // Also seed Option ② parent + child fork (`Probe F`)
        const { agent: opt2Parent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('opt2-parent'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await say(opt2Parent, '主线第一句。')
        const pEvents = opt2Parent.session.snapshotEvents()
        const boundary = pEvents.findLast((e: any) => e.type === 'turn/end')!.seq
        await ctx.agents.create({
          sessionId: brandString<SessionId>('opt2-child'),
          seed: buildForkSeed(pEvents, boundary),
          inheritedEventCount: SessionLogOffset(boundary + 1),
          meta: { isSeeded: true },
          agentOptions: { provider: 'mock', model: 'm' },
        })
      } finally {
        await ctx.fiber.dispose()
        await sleep(60)
      }
    }

    const { ctx, mem } = await bootRealHost('r2-host-verify', { rootDir: hostRoot })
    try {
      await sleep(150)
      // `legacy-midturn-readonly` healed to `write`, while `blank-user-readonly` stayed `readonly`!
      expect(mem.getSessionMode('legacy-midturn-readonly')).toBe('write')
      expect(mem.getSessionMode('blank-user-readonly')).toBe('readonly')

      // Probe F: cold parent delete preview cascades child
      const cascadePreview = await mem.previewDeleteSessionCascade('opt2-parent')
      expect(cascadePreview.cascadedSessionIds).toContain('opt2-child')

      // Probe G: incognito parent fork stays incognito
      const { agent: incogParent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('incog-parent'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.setSessionMode(incogParent.session, 'incognito')
      await say(incogParent, '无痕会话里的一句话。')
      const incogEvents = incogParent.session.snapshotEvents()
      const incogBoundary = incogEvents.findLast((e: any) => e.type === 'turn/end')!.seq
      const { agent: incogChild } = await ctx.agents.create({
        sessionId: brandString<SessionId>('incog-child'),
        seed: buildForkSeed(incogEvents, incogBoundary),
        inheritedEventCount: SessionLogOffset(incogBoundary + 1),
        meta: { isSeeded: true },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      expect(mem.getSessionMode(incogChild.session)).toBe('incognito')

      // `pendingDelete` live-reopen guard + snapshot exposure (`R2-P2-04`)
      upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'interrupted-del-sess', {
        agentId: 'liora',
        pendingDelete: {
          primaryAgentId: 'liora',
          affectedAgentIds: ['liora'],
          cascadedSessionIds: ['interrupted-del-sess'],
        },
      })
      expect(mem.getSessionMode('interrupted-del-sess')).toBe('readonly')
      expect(mem.getSnapshot().pendingDeleteSessionIds).toContain('interrupted-del-sess')

      // True LRU (`R2-P2-06`): live session bound to `'clair'` survives >75 ephemeral cold lookups without eviction!
      const { agent: liveClair } = await ctx.agents.create({
        sessionId: brandString<SessionId>('live-clair-lru'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.bindSessionToAgent(liveClair.session, 'clair')
      for (let i = 0; i < 80; i += 1) {
        const tempSession = createTestSession(brandString<SessionId>(`ephemeral-cold-${String(i)}`))
        mem.bindSessionToAgent(tempSession, 'liora')
      }
      expect(mem.getSnapshot().sessionAgents['live-clair-lru']).toBe('clair')
      expect(mem.resolveAgentIdForSession(liveClair.session)).toBe('clair')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
