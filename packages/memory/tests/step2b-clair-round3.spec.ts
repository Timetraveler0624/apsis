import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { PersistedSessionDataService, pluginRecordOf, SessionStore } from './_dsh-session-helper.js'
import {
  loadSessionLineageLedger,
  upsertSessionLineageEntry,
} from '../src/governance.js'
import {
  normalizeGrowthProposalFields,
  parseGrowthProposalRecords,
  reviewAndApplyGrowthProposal,
  rollbackPersonaToVersion,
  serializeGrowthProposalRecords,
  type GrowthProposalRecord,
} from '../src/growth-cards.js'
import ApsisMemory, {
  CasFileStore,
  createMemoryTopology,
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
  const dir = mkdtempSync(join(tmpdir(), `apsis-clair-r3-${label}-`))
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

interface BootOptions {
  readonly rootDir?: string
  readonly memory?: boolean
  readonly organizer?: boolean
  readonly reply?: string | (() => string)
  readonly onBeforeStream?: () => Promise<void> | void
  readonly memoryConfig?: Record<string, unknown>
}

async function bootRealHost(label: string, opts: BootOptions = {}) {
  const root = opts.rootDir ?? makeSandbox(label)
  const ctx = new Context()
  const llmCalls: string[] = []

  await ctx.plugin(LlmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Projections)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions-jsonl') })
  await ctx.plugin(SqliteQuery, { path: join(root, 'session-query.sqlite') })
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})

  class MockAdapter extends LlmAdapter {
    override resolveModel(provider: string, model: string) {
      return Promise.resolve({ provider, id: model, name: model })
    }
    override async *stream(request: unknown) {
      await opts.onBeforeStream?.()
      llmCalls.push(JSON.stringify(request ?? null))
      const text =
        typeof opts.reply === 'function' ? opts.reply() : (opts.reply ?? '好的，记住啦。')
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 40, outputTokens: 10 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    ...(opts.organizer ? { organizerModel: { provider: 'mock', model: 'organizer' } } : {}),
  })

  let memScope: { update(cfg: any): void } | undefined
  const baseMemoryCfg = {
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: 'liora',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
    ...opts.memoryConfig,
  }
  if (opts.memory !== false) {
    memScope = ctx.plugin(ApsisMemory, baseMemoryCfg as any) as any
  }

  await sleep(60)
  return { root, ctx, mem: ctx.apsisMemory, memScope, baseMemoryCfg, llmCalls }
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

describe('Step 2B Clair Round-3 Final Closure Suite (2 P1 + 3 P2 + Lightweight P3s)', () => {
  it('1. [R3-P1-01, R3-P2-01] seals disabled-only sessions from history preview/import via metadata-only event marker + firstEnabledAt, and reconstructs agent ownership & disabled windows after ledger quarantine', async () => {
    const offOnlyRoot = makeSandbox('r3-p1-01')
    {
      const { ctx } = await bootRealHost('r3-off1', {
        rootDir: offOnlyRoot,
        memoryConfig: { enabled: false },
      })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('off-only-room'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await say(agent, '关着记忆时说的：我最近在吃抗焦虑的药。')

        // Verify event-stream seal stores ONLY numeric seq range and ZERO conversation text!
        const sealRecs = agent.session
          .snapshotEvents()
          .map(ev => pluginRecordOf(ev))
          .filter(r => r?.type === 'plugin:apsis-memory/disabled-window')
        expect(sealRecs.length).toBe(1)
        expect(JSON.stringify(sealRecs)).not.toContain('抗焦虑')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    {
      const { ctx, mem, llmCalls } = await bootRealHost('r3-off2', {
        rootDir: offOnlyRoot,
        organizer: true,
        reply: '{"operations":[]}',
      })
      try {
        const preview = await mem.previewHistoricalSessions('liora')
        expect(preview.sessionIds).not.toContain('off-only-room')
        expect(preview.sessionCount).toBe(0)

        const imported = await mem.consolidateHistoricalSessions({ agentId: 'liora' })
        expect(imported.processedSessions).toBe(0)
        expect(organizerCallsOf(llmCalls).some(c => c.includes('抗焦虑'))).toBe(false)
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Quarantine scenario (`R3-P2-01`): Clair's session + disabled window survives torn `.session-lineage.json`!
    const quarantineRoot = makeSandbox('r3-p2-01')
    let ledgerPath = ''
    {
      const { ctx, mem } = await bootRealHost('r3-q1', { rootDir: quarantineRoot })
      try {
        ledgerPath = mem.topology.sessionLineageFile
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('clair-room'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.bindSessionToAgent(agent.session, 'clair')
        await say(agent, '只对澄澄说：我的小名叫阿澄。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }
    {
      const { ctx } = await bootRealHost('r3-q2', {
        rootDir: quarantineRoot,
        memoryConfig: { enabled: false },
      })
      try {
        const resumed = await ctx.agents.resume({
          resumeSessionId: brandString<SessionId>('clair-room'),
          agentOptions: { provider: 'mock', model: 'm' },
        } as any)
        await say(resumed.agent, '关着记忆时：我下周要去做体检复查。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // Corrupt `.session-lineage.json` as in a sync-drive conflict
    writeFileSync(ledgerPath, '{"sessions": {"clair-room": {"agentId": "cla', 'utf8')

    const { ctx, mem, llmCalls } = await bootRealHost('r3-q3', {
      rootDir: quarantineRoot,
      organizer: true,
      reply: '{"operations":[]}',
    })
    try {
      const lioraPreview = await mem.previewHistoricalSessions('liora')
      expect(lioraPreview.sessionIds).toEqual([])
      await mem.consolidateHistoricalSessions({ agentId: 'liora' })
      expect(organizerCallsOf(llmCalls)).toHaveLength(0)

      const rebuilt = loadSessionLineageLedger(ledgerPath).sessions['clair-room']
      expect(rebuilt?.agentId).toBe('clair')
      expect((rebuilt?.disabledSeqRanges ?? []).length).toBeGreaterThan(0)

      // When Clair herself dreams, she sees her enabled turn ('阿澄') and NEVER the disabled window ('体检复查')!
      const clairPrompts: string[] = []
      await mem.runDreaming({
        agentId: 'clair',
        async customInvokeLlm(call) {
          clairPrompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 40 }
        },
      })
      const joinedClair = clairPrompts.join('\n')
      expect(joinedClair).toContain('阿澄')
      expect(joinedClair).not.toContain('体检复查')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('2. [R3-P1-02] drops compaction summaries and compact-checkpoints whose shadowedRange overlaps a disabled window while preserving clean summaries', async () => {
    const sharedRoot = makeSandbox('r3-p1-02')
    {
      const { ctx } = await bootRealHost('r3-cmp-on1', { rootDir: sharedRoot })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: brandString<SessionId>('cmp-room'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await say(agent, '开着记忆时的第一句：最近在学水彩。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }
    {
      const { ctx } = await bootRealHost('r3-cmp-off', {
        rootDir: sharedRoot,
        memoryConfig: { enabled: false },
      })
      try {
        const resumed = await ctx.agents.resume({
          resumeSessionId: brandString<SessionId>('cmp-room'),
          agentOptions: { provider: 'mock', model: 'm' },
        } as any)
        await say(resumed.agent, '关着记忆时的私话：我其实在偷偷准备辞职。')
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    const { ctx, mem } = await bootRealHost('r3-cmp-on2', { rootDir: sharedRoot })
    try {
      const resumed = await ctx.agents.resume({
        resumeSessionId: brandString<SessionId>('cmp-room'),
        agentOptions: { provider: 'mock', model: 'm' },
      } as any)
      const evs = resumed.agent.session.snapshotEvents()
      const lastSeq = Number(evs.at(-1)!.seq)

      // Tainted compaction covering `[1, lastSeq]` (overlaps disabled window) -> MUST be dropped from Dreaming & HANDOFF.md!
      resumed.agent.session.append('compaction/summary', {
        compactionId: 'cmp_tainted_1' as any,
        summary: [
          {
            type: 'text',
            text: '此前对话摘要：用户在学水彩；用户透露自己在偷偷准备辞职。',
          },
        ],
        shadowedRange: { start: 1 as any, end: lastSeq as any },
        shadowedSeqs: [],
        shadowedTokenCount: 120,
        provider: 'mock',
        model: 'summarizer',
      })

      await say(resumed.agent, '重新打开记忆后：今晚想吃番茄牛腩面。')
      const postTurnStartSeq = lastSeq + 2
      const postTurnEndSeq = Number(resumed.agent.session.snapshotEvents().at(-1)!.seq)

      // Clean compaction covering ONLY post-disabled `[postTurnStartSeq, postTurnEndSeq]` -> preserved!
      resumed.agent.session.append('compaction/summary', {
        compactionId: 'cmp_clean_2' as any,
        summary: [{ type: 'text', text: '近期摘要：用户今晚想吃番茄牛腩面。' }],
        shadowedRange: { start: postTurnStartSeq as any, end: postTurnEndSeq as any },
        shadowedSeqs: [],
        shadowedTokenCount: 60,
        provider: 'mock',
        model: 'summarizer',
      })

      const handoffText = mem.cas.read(mem.topology.forAgent('liora').handoffFile).content
      expect(handoffText).not.toContain('辞职')
      expect(handoffText).toContain('番茄牛腩面')

      const prompts: string[] = []
      await ctx.apsisMemory.runDreaming({
        agentId: 'liora',
        async customInvokeLlm(call) {
          prompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 50 }
        },
      })
      const joined = prompts.join('\n')
      expect(joined).not.toContain('辞职')
      expect(joined).toContain('近期摘要：用户今晚想吃番茄牛腩面。')
      expect(joined).toContain('今晚想吃番茄牛腩面')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('3. [R3-P2-02, R3-P3-01, R3-P3-02] resets counterparty approval when retargeting growth cards, enforces fixed-point normalizer idempotence, and preserves CRLF/whitespace in external AGENTS.md', () => {
    const dir = makeSandbox('r3-growth')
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

    // R3-P2-02: User retargeting an Agent-proposed card clears `agentApproved` and stays `pending` until Agent confirms!
    const agentCard: GrowthProposalRecord = {
      id: 'gp_retarget1',
      direction: 'agent_to_user',
      status: 'pending',
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
      title: '关于团子的一条关系认知',
      summary: '团子喜欢被直接指出问题。',
      proposedContent: '团子更喜欢直说。',
      evidenceSrc: ['s_x#t1'],
      userApproved: false,
      agentApproved: true,
      targetRelPath: 'cognition/relations/p_dango01.md',
    }
    cas.write(paths.growthProposalsFile, serializeGrowthProposalRecords([agentCard]))
    const coreBefore = cas.read(paths.coreFile).content

    const retargeted = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: agentCard.id,
      actor: 'user',
      decision: 'accept',
      targetRelPath: 'CORE.md',
    })
    expect(retargeted.applied).toBe(false)
    expect(retargeted.proposal.status).toBe('pending')
    expect(retargeted.proposal.targetRelPath).toBe('CORE.md')
    expect(retargeted.proposal.userApproved).toBe(true)
    expect(retargeted.proposal.agentApproved).toBe(false)
    expect(cas.read(paths.coreFile).content).toBe(coreBefore)

    // Once Agent subsequently confirms the retargeted card (`CORE.md`), it applies cleanly!
    const agentConfirmed = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: agentCard.id,
      actor: 'agent',
      decision: 'accept',
    })
    expect(agentConfirmed.applied).toBe(true)
    expect(cas.read(paths.coreFile).content).toContain('团子更喜欢直说。')

    // R3-P3-01: Fixed-point idempotence on stacked `#` headings
    const stackedInput = {
      title: '标题',
      summary: '### ## # <!-- proposal id:x --> ### 三层标题式开头的摘要',
      proposedContent: '正文。',
      targetRelPath: 'cognition/self.md',
    }
    const once = normalizeGrowthProposalFields(stackedInput)
    const twice = normalizeGrowthProposalFields(once)
    expect(twice).toEqual(once)
    expect(once.summary).toBe('三层标题式开头的摘要')

    const stackedRec: GrowthProposalRecord = {
      ...agentCard,
      id: 'gp_stacked01',
      summary: '### ## # 三层标题式开头的摘要',
      userApproved: false,
      agentApproved: true,
    }
    const roundTripped = parseGrowthProposalRecords(serializeGrowthProposalRecords([stackedRec]))[0]!
    expect(roundTripped.agentApproved).toBe(true)
    expect(roundTripped.summary).toBe('三层标题式开头的摘要')

    // R3-P3-02: Preserve CRLF (`\r\n`) and triple blank lines verbatim in external `AGENTS.md`
    const extPath = join(dir, 'CRLF_AGENTS.md')
    const originalCrlf = '# Header\r\n\r\n\r\nParagraph with intentional triple CRLF.\r\n'
    writeFileSync(extPath, originalCrlf, 'utf8')

    const extCard: GrowthProposalRecord = {
      ...agentCard,
      id: 'gp_crlf01',
      title: '外部 CRLF 测试',
      summary: '外部新增段落。',
      proposedContent: '外部新增段落。',
      targetRelPath: 'AGENTS.md',
      userApproved: false,
      agentApproved: true,
    }
    cas.write(paths.growthProposalsFile, serializeGrowthProposalRecords([extCard]))
    const extApplied = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: extCard.id,
      actor: 'user',
      decision: 'accept',
      explicitPersonaFilePath: extPath,
    })
    const duringApplied = readFileSync(extPath, 'utf8')
    expect(duringApplied.startsWith(originalCrlf)).toBe(true)
    expect(duringApplied).toContain('\r\n<!-- apsis-growth:start ')

    rollbackPersonaToVersion({
      paths,
      cas,
      versionId: extApplied.backupVersion!.versionId,
    })
    expect(readFileSync(extPath, 'utf8')).toBe(originalCrlf)
  })

  it('4. [R3-P2-03, R3-P3-05] never starves cold backlog on blank or unreadable ledger entries, and shields half-turns started while memory was disabled', async () => {
    const sharedRoot = makeSandbox('r3-p2-03')
    let ledgerPath = ''
    {
      const { ctx, mem } = await bootRealHost('r3-starve-1', { rootDir: sharedRoot })
      try {
        ledgerPath = mem.topology.sessionLineageFile
        const { agent: realOld } = await ctx.agents.create({
          sessionId: brandString<SessionId>('real-old'),
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await say(realOld, '一段真正需要整理的旧对话：我养了一只叫年糕的猫。')

        // Open 6 blank sessions and inspect mode (as UI mode picker does)
        for (let k = 1; k <= 6; k += 1) {
          await sleep(10)
          const { agent: blank } = await ctx.agents.create({
            sessionId: brandString<SessionId>(`blank-${String(k)}`),
            agentOptions: { provider: 'mock', model: 'm' },
          })
          expect(mem.getSessionMode(blank.session)).toBe('write')
        }

        // Inject 5 synthetic unreadable/deleted ledger entries newer than `real-old` too!
        for (let k = 1; k <= 5; k += 1) {
          await sleep(5)
          upsertSessionLineageEntry(ledgerPath, `ghost-deleted-${String(k)}`, {
            origin: 'foreground',
            agentId: 'liora',
            mode: 'write',
            lastKnownSeq: 10,
          })
        }
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    {
      const { ctx, mem } = await bootRealHost('r3-starve-2', { rootDir: sharedRoot })
      try {
        const ledgerBefore = loadSessionLineageLedger(ledgerPath).sessions
        expect(Object.keys(ledgerBefore).filter(k => k.startsWith('blank-'))).toEqual([])

        const prompts: string[] = []
        const res = await mem.runDreaming({
          agentId: 'liora',
          async customInvokeLlm(call) {
            prompts.push(call.prompt)
            return { text: '{"operations":[]}', totalTokens: 40 }
          },
        })
        expect(res.processedSessions).toBe(1)
        expect(res.remainingBacklogSessions).toBe(0)
        expect(prompts.join('\n')).toContain('年糕')

        // Dead `ghost-deleted-*` entries absent from persistence were pruned automatically!
        const ledgerAfter = loadSessionLineageLedger(ledgerPath).sessions
        expect(Object.keys(ledgerAfter).filter(k => k.startsWith('ghost-deleted-'))).toEqual([])
      } finally {
        await ctx.fiber.dispose()
        await sleep(50)
      }
    }

    // R3-P3-05: Turn started while `enabled === false` and finished after toggling `enabled === true` is shielded!
    let flipMidTurn = false
    let memScopeRef: { update(cfg: any): void } | undefined
    let baseCfgRef: Record<string, unknown> = {}
    const { ctx, memScope, baseMemoryCfg } = await bootRealHost('r3-half-turn', {
      memoryConfig: { enabled: false },
      async onBeforeStream() {
        if (flipMidTurn && memScopeRef) {
          flipMidTurn = false
          await sleep(5)
          memScopeRef.update({ ...baseCfgRef, enabled: true })
          await sleep(20)
        }
      },
    })
    memScopeRef = memScope
    baseCfgRef = baseMemoryCfg
    try {
      const { agent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('half-off-room'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      flipMidTurn = true
      await say(agent, '发消息时记忆还是关着的：银行卡副卡放在抽屉夹层。')
      await say(agent, '下一轮记忆真正开着时说的：周末想去买一束向日葵。')

      const prompts: string[] = []
      await ctx.apsisMemory.runDreaming({
        agentId: 'liora',
        async customInvokeLlm(call) {
          prompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 40 }
        },
      })
      const joined = prompts.join('\n')
      expect(joined).not.toContain('抽屉夹层')
      expect(joined).toContain('向日葵')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)
})
