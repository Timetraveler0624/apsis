import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage, LlmAdapter, type Message } from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  SessionLogOffset,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createStoreSession,
  createTestSession,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
import ApsisMemory, {
  appendAtomicItems,
  CasFileStore,
  createMemoryTopology,
  extractAtomicItems,
  extractAuthenticIncrementalTurns,
  mountMemoryWebRoutes,
  normalizeEmbeddingConfig,
  parseAtomicDocument,
  parseGrowthProposalRecords,
  regenerateAgentDerivedPagesSync,
  renderCoreDerivedMarkdown,
  resolveSafeTargetPersonaFile,
  reviewAndApplyGrowthProposal,
  rollbackPersonaToVersion,
  runIncrementalDreaming,
  serializeAtomicDocument,
  serializeGrowthProposalRecords,
  upsertSessionLineageEntry,
  WorkerEmbeddingEngine,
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

const sandboxes: string[] = []
function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-celia-reg-${label}-`))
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

async function createRealDshHost(
  label: string,
  options?: { readonly persistence?: boolean; readonly defaultAgentId?: string },
) {
  const root = makeSandbox(label)
  const ctx = new Context()
  await ctx.plugin(LlmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Projections)
  if (options?.persistence) {
    await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions-jsonl') })
    await ctx.plugin(SqliteQuery, { path: join(root, 'session-query.sqlite') })
  }
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CommandsPlugin)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})

  class MockAdapter extends LlmAdapter {
    providerInfo() {
      return { id: 'mock', name: 'Mock' }
    }
    resolveModel(_provider: string, model: string) {
      return Promise.resolve({ provider: 'mock', id: model, name: model })
    }
    async *stream() {
      const t = '好的，记住啦。'
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text: t }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: t } }
      yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 4 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.plugin(ApsisCoreInfra, { storageDir: join(root, 'infra'), yieldCooldownMs: 0 })
  ctx.plugin(ApsisMemory, {
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: options?.defaultAgentId ?? 'lyra',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
  })
  await new Promise(r => setTimeout(r, 70))
  return { ctx, root, mem: ctx.apsisMemory }
}

async function say(agent: any, text: string): Promise<void> {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  await agent.whenIdle()
}

describe('Phase 2B Celia Review Hardening & Probe Regressions (CR-P0-1, CR-P1-1..7, CR-P2-01..15)', () => {
  it('1. guards subagents & git-branch plugin records from locking parent sessions, inherits parent agentId, heals mis-locked history, and implements Option ② child-only fork lock (CR-P0-1, CR-P1-1, CR-P2-01)', async () => {
    const { ctx, mem } = await createRealDshHost('fork-and-subagent')
    try {
      const { agent: parent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('parent-celia-main'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.bindSessionToAgent(parent.session, 'celia')
      await say(parent, '我下个月要搬家到杭州了。')
      await say(parent, '新家离西湖骑车十分钟。')

      expect(mem.getSessionMode(parent.session)).toBe('write')

      // Probe A (`CR-P0-1`): Fork-seeded subagent shares root user `MessageId` -> parent MUST stay `write`,
      // and subagent MUST inherit `'celia'` from `parentSession` rather than falling back to `'lyra'`!
      const prefix = parent.session.snapshotEvents()
      const lastEnd = prefix.findLast((e: any) => e.type === 'turn/end')!
      const seed = prefix.slice(0, Number(lastEnd.seq) + 1)
      const forkSubagent = await createStoreSession(ctx, brandString<SessionId>('subagent-fork-child'), {
        seed,
        inheritedEventCount: SessionLogOffset(seed.length),
        meta: { isSeeded: true, origin: 'subagent', parentSession: parent.session.id },
      })
      expect(mem.getSessionMode(forkSubagent)).toBe('readonly')
      expect(mem.getSessionMode(parent.session)).toBe('write')
      expect(mem.resolveAgentIdForSession(forkSubagent)).toBe('celia')

      // Fresh subagent also inherits `'celia'` upward via `parentSession`
      const freshSubagent = await createStoreSession(ctx, brandString<SessionId>('subagent-fresh-child'), {
        meta: { origin: 'subagent', parentSession: parent.session.id },
      })
      expect(mem.resolveAgentIdForSession(freshSubagent)).toBe('celia')

      // Probe F (`CR-P2-01`): Unrelated `plugin:git-helper/branch` record MUST NOT lock session readonly!
      appendPluginRecord(parent.session, 'plugin:git-helper/branch' as any, { name: 'main' })
      expect(mem.getSessionMode(parent.session)).toBe('write')

      // Probe B + Approved Option ② (`CR-P1-1`): User clicks "fork from here" -> child branch locks `readonly`,
      // while main-line `parent` stays `write` and consolidates pre-fork & post-fork turns normally!
      const eventsNow = parent.session.snapshotEvents()
      const boundary = eventsNow.findLast((e: any) => e.type === 'turn/end')!.seq
      const { agent: childBranch } = await ctx.agents.create({
        sessionId: brandString<SessionId>('user-fork-branch'),
        seed: buildForkSeed(eventsNow, boundary),
        inheritedEventCount: SessionLogOffset(Number(boundary) + 1),
        meta: { isSeeded: true },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      expect(mem.getSessionMode(childBranch.session)).toBe('readonly')
      expect(mem.getSessionModeReason(childBranch.session)).toBe('fork_readonly')
      expect(mem.getSessionMode(parent.session)).toBe('write')

      const organizerPrompts: string[] = []
      await mem.runDreaming({
        agentId: 'celia',
        async customInvokeLlm(call) {
          organizerPrompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 60 }
        },
      })
      expect(organizerPrompts.some(p => p.includes('杭州'))).toBe(true)

      // Option ② invariant (`R2-P2-02`): `lockSessionReadonlyOnFork` ONLY locks seeded child fork branches;
      // non-seeded mainline sessions stay `'write'` without in-memory vs post-restart flip-flopping!
      const { agent: midLockAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('mid-lock-session'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(midLockAgent, '我的常用键盘配列是 75%。')
      mem.lockSessionReadonlyOnFork(midLockAgent.session)
      expect(mem.getSessionMode(midLockAgent.session)).toBe('write')

      const midPrompts: string[] = []
      await mem.runDreaming({
        agentId: 'lyra',
        async customInvokeLlm(call) {
          midPrompts.push(call.prompt)
          return { text: '{"operations":[]}', totalTokens: 50 }
        },
      })
      expect(midPrompts.some(p => p.includes('75%'))).toBe(true)

      // Auto-heal migration (`CR-P0-1`): Historical mainline session mis-locked with `fork_readonly` heals to `write`
      upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'legacy-mislocked-main', {
        origin: 'foreground',
        isSeededFork: false,
        mode: 'readonly',
        modeReason: 'fork_readonly',
      })
      const healedSession = createTestSession(brandString<SessionId>('legacy-mislocked-main'))
      expect(mem.getSessionMode(healedSession)).toBe('write')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('2. selects relevant items beyond 80, skips manual-edit conflicting batches atomically without duplicating journals, catches up cold persisted sessions, and tolerates per-op schema errors (CR-P1-2, CR-P1-5, CR-P1-6, CR-P2-02, CR-P2-04, CR-P2-05)', async () => {
    // Probe C (`CR-P1-5`): 101 active items -> item #101 (`m_probenode`) MUST appear in Organizer prompt!
    const dirC = makeSandbox('blind80')
    const casC = new CasFileStore()
    const topoC = createMemoryTopology(
      {
        memoryRootDir: join(dirC, 'memory'),
        externalIndexRootDir: join(dirC, 'index'),
        externalModelsCacheDir: join(dirC, 'models'),
      },
      (p, c) => casC.write(p, c, null),
    )
    const pathsC = topoC.ensureAgentScaffold('lyra')
    const manyItems = Array.from({ length: 100 }, (_, i) => ({
      id: `m_probe${String(i).padStart(3, '0')}`,
      text: `合成事实第${String(i)}条：项目代号 P${String(i)} 使用工具 T${String(i)}。`,
      src: ['manual'],
      since: '2026-11-01',
    }))
    manyItems.push({
      id: 'm_probenode',
      text: '主力开发机的 Node 版本是 22。',
      src: ['manual'],
      since: '2026-11-01',
    })
    casC.write(
      pathsC.itemFiles.facts_and_prefs,
      serializeAtomicDocument(appendAtomicItems(parseAtomicDocument('# Facts\n'), manyItems)),
    )

    let seenPrompt80 = ''
    await runIncrementalDreaming({
      agentId: 'lyra',
      topology: topoC,
      cas: casC,
      sharePublicFacts: false,
      sessions: [
        {
          sessionId: 'probe-blind',
          currentSeq: 10,
          turns: [
            {
              turnNumber: 1,
              userText: '我把 Node 升级到 24 了。',
              assistantText: '好的。',
              endEventSeq: 10,
            },
          ],
        },
      ],
      async invokeLlm(call) {
        seenPrompt80 = call.prompt
        // Also test CR-P2-04: 1 malformed op alongside 1 valid supersede op -> valid op still executes!
        return {
          text: JSON.stringify({
            operations: [
              { op: 'unknown_bad_op', turnNumbers: [1] },
              {
                op: 'supersede_item',
                oldItemId: 'm_probenode',
                newText: '主力开发机的 Node 版本已升级到 24。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 120,
        }
      },
    })
    expect(seenPrompt80).toContain('m_probenode')
    const updatedItemsC = extractAtomicItems(
      parseAtomicDocument(casC.read(pathsC.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    expect(updatedItemsC.some(x => x.text.includes('升级到 24'))).toBe(true)

    // Probe D (`CR-P1-6`): Manual-edit conflict skips the ENTIRE session batch so journal is written ONLY ONCE on retry!
    const dirD = makeSandbox('defer-journal')
    const casD = new CasFileStore()
    const topoD = createMemoryTopology(
      {
        memoryRootDir: join(dirD, 'memory'),
        externalIndexRootDir: join(dirD, 'index'),
        externalModelsCacheDir: join(dirD, 'models'),
      },
      (p, c) => casD.write(p, c, null),
    )
    const pathsD = topoD.ensureAgentScaffold('lyra')
    casD.write(
      pathsD.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument('# Facts\n'), [
          {
            id: 'm_probetea',
            text: '阿澈最近喜欢喝乌龙茶。',
            src: ['manual'],
            since: '2026-11-01',
          },
        ]),
      ),
    )

    const sessionD = {
      sessionId: 'probe-defer',
      sessionDate: '2026-11-19',
      currentSeq: 10,
      turns: [
        {
          turnNumber: 1,
          userText: '我现在改喝美式了。',
          assistantText: '记下了。',
          endEventSeq: 10,
        },
      ],
    }
    const opsPayload = JSON.stringify({
      operations: [
        {
          op: 'supersede_item',
          oldItemId: 'm_probetea',
          newText: '阿澈最近改喝美式了。',
          turnNumbers: [1],
        },
        { op: 'append_journal', paragraph: '今天聊到阿澈换了饮品口味。', turnNumbers: [1] },
      ],
    })

    let callNo = 0
    const invokeDefer = async () => {
      callNo += 1
      if (callNo === 1) {
        const doc = parseAtomicDocument(casD.read(pathsD.itemFiles.facts_and_prefs).content)
        const edited = doc.nodes.map(nd =>
          nd.kind === 'atomic' && nd.item.id === 'm_probetea'
            ? { ...nd, item: { ...nd.item, text: '阿澈最近喜欢喝冻顶乌龙。' } }
            : nd,
        )
        writeFileSync(
          pathsD.itemFiles.facts_and_prefs,
          serializeAtomicDocument({ nodes: edited, trailingNewline: true }),
        )
      }
      return { text: opsPayload, totalTokens: 80 }
    }

    const r1 = await runIncrementalDreaming({
      agentId: 'lyra',
      topology: topoD,
      cas: casD,
      invokeLlm: invokeDefer,
      sessions: [sessionD],
      sharePublicFacts: false,
    })
    const r2 = await runIncrementalDreaming({
      agentId: 'lyra',
      topology: topoD,
      cas: casD,
      invokeLlm: invokeDefer,
      sessions: [sessionD],
      sharePublicFacts: false,
    })
    expect(r1.processedSessions).toBe(0)
    expect(r2.processedSessions).toBe(1)
    const journalContent = casD.read(join(pathsD.journalDir, '2026-11-19.md')).content
    expect(journalContent.split('今天聊到阿澈换了饮品口味').length - 1).toBe(1)

    // CR-P2-02: Passing compacted `deriveMessages()` without `events` throws instead of drifting `#tN`
    const compactedMsgs: Message[] = [
      createUserMessage({
        source: { kind: 'compact-checkpoint', compactionId: 'c1' } as any,
        content: [{ type: 'text', text: '<compacted-summary>旧摘要</compacted-summary>' }],
      }),
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '压缩后的第二轮。' }],
      }),
      createAssistantMessage({
        source: { provider: 'p', model: 'm' },
        content: [{ type: 'text', text: '答复。' }],
      }),
    ]
    expect(() =>
      extractAuthenticIncrementalTurns({
        messages: compactedMsgs,
        dreamedUpToSeq: 0,
        currentSeq: 12,
      }),
    ).toThrow(/events: SessionEvent\[\]/)

    // CR-P1-2: Cold persisted session (disposed from live `agents.list()` before Dreaming runs) is still consolidated!
    const { ctx: coldCtx, mem: coldMem } = await createRealDshHost('cold-dream', {
      persistence: true,
    })
    try {
      const created = await coldCtx.agents.create({
        sessionId: brandString<SessionId>('cold-undreamed-sess'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(created.agent, '我的书桌台灯色温固定在 4000K。')
      await created.dispose()
      expect(coldCtx.agents.get(brandString<SessionId>('cold-undreamed-sess'))).toBeUndefined()

      let sawColdTurn = false
      await coldMem.runDreaming({
        agentId: 'lyra',
        async customInvokeLlm(call) {
          if (call.prompt.includes('4000K')) sawColdTurn = true
          return { text: '{"operations":[]}', totalTokens: 50 }
        },
      })
      expect(sawColdTurn).toBe(true)
    } finally {
      await coldCtx.fiber.dispose()
    }
  })

  it('3. preserves retry-safe partition ownership on delete failure, blocks self-session slash deletion, and returns turn excerpts in memory_read_origin (CR-P1-3, CR-P1-4, CR-P2-03, CR-P2-09, CR-P2-10)', async () => {
    const { ctx, mem } = await createRealDshHost('delete-retry-origin', { persistence: true })
    const celiaFacts = mem.topology.forAgent('celia').itemFiles.facts_and_prefs
    try {
      // Probe E (`CR-P1-3`): First delete attempt hits `EPERM` on `celia` ledger; retry MUST still resolve `'celia'`!
      const { agent: celiaAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('probe-del-celia'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.bindSessionToAgent(celiaAgent.session, 'celia')
      await say(celiaAgent, '我的书架上有一盆龟背竹。')
      mem.topology.ensureAgentScaffold('celia')
      mem.cas.write(
        celiaFacts,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Celia Facts\n'), [
            {
              id: 'm_probeplant',
              text: '阿澈书架上有一盆龟背竹。',
              src: ['s_probe-del-celia#t1'],
              since: '2026-11-19',
            },
          ]),
        ),
      )

      const preview = await mem.previewDeleteSessionCascade('probe-del-celia')
      expect(preview.agentId).toBe('celia')
      // W-01: Resident idle agents are deletable; `isLive` is true only when `agent.status === 'running'`.
      expect(preview.isLive).toBe(false)

      // On Windows, `chmod 0o444` blocks atomic rename over the target file; on POSIX,
      // atomic rename checks parent directory write permission (`0o555`), not target file mode.
      const lockTarget = process.platform === 'win32' ? celiaFacts : dirname(celiaFacts)
      chmodSync(lockTarget, process.platform === 'win32' ? 0o444 : 0o555)
      let firstErr: unknown = null
      try {
        await mem.deleteSessionCascade('probe-del-celia')
      } catch (e) {
        firstErr = e
      } finally {
        chmodSync(lockTarget, process.platform === 'win32' ? 0o666 : 0o755)
      }
      expect(firstErr).toBeTruthy()

      const retryRes = await mem.deleteSessionCascade('probe-del-celia')
      expect(retryRes.agentId).toBe('celia')
      expect(retryRes.deletedItemIds).toContain('m_probeplant')
      expect(mem.cas.read(celiaFacts).content.includes('m_probeplant')).toBe(false)

      // CR-P2-09 & CR-P2-10: Active session blocks `/memory delete-session <self>` and `memory_read_origin` reads turn excerpts!
      const { agent: lyraAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('origin-excerpt-sess'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(lyraAgent, '我平时写代码最喜欢用 JetBrains Mono 字体。')

      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      mem.cas.write(
        lyraPaths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Lyra Facts\n'), [
            {
              id: 'm_font001',
              text: '写代码最喜欢用 JetBrains Mono 字体。',
              src: ['s_origin-excerpt-sess#t1'],
              since: '2026-11-19',
            },
          ]),
        ),
      )

      const selfDelRes = await (ctx.commands as any).execute(
        lyraAgent,
        '/memory delete-session origin-excerpt-sess',
        [],
        new AbortController().signal,
      )
      expect(selfDelRes?.result?.kind).toBe('error')

      const originTool = ctx.tools.get('memory_read_origin')!
      const originOut = (await originTool.execute(
        { itemId: 'm_font001' },
        { agent: lyraAgent } as any,
      )) as {
        found: boolean
        excerpts?: { turnNumber: number; userText: string; assistantText: string }[]
      }
      expect(originOut.found).toBe(true)
      expect(originOut.excerpts?.length).toBe(1)
      expect(originOut.excerpts?.[0]?.userText).toContain('JetBrains Mono')
    } finally {
      try {
        chmodSync(celiaFacts, 0o666)
      } catch {
        // Ignore
      }
      await ctx.fiber.dispose()
    }
  })

  it('4. enforces content-bound growth signatures, blocks Windows drive-relative targets, rolls back derived blocks cleanly, and preserves quiet-window CORE deletions & pinned blocks (CR-P2-06..08, CR-P2-13..14)', () => {
    const sandbox = makeSandbox('growth-and-core')
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'index'),
        externalModelsCacheDir: join(sandbox, 'models'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('lyra')

    // CR-P2-07: Block Windows drive-relative (`D:foo.md`), `.forgotten.jsonl`, and `items/*.md` targets!
    expect(() => resolveSafeTargetPersonaFile(paths, 'D:escape.md')).toThrow()
    expect(() => resolveSafeTargetPersonaFile(paths, '.forgotten.jsonl')).toThrow()
    expect(() => resolveSafeTargetPersonaFile(paths, 'items/facts_and_prefs.md')).toThrow()
    expect(() => resolveSafeTargetPersonaFile(paths, 'inbox/growth_proposals.md')).toThrow()

    // CR-P2-06: Tampering with `Proposed Content` in plain Markdown invalidates prior signatures!
    const nowIso = new Date().toISOString()
    const seedAgentProposal = (input: {
      readonly id: string
      readonly title: string
      readonly proposedContent: string
      readonly targetRelPath: string
    }) => {
      const existing = parseGrowthProposalRecords(cas.read(paths.growthProposalsFile).content)
      const rec = {
        id: input.id,
        direction: 'agent_to_user' as const,
        status: 'pending' as const,
        createdAt: nowIso,
        updatedAt: nowIso,
        title: input.title,
        summary: input.proposedContent,
        proposedContent: input.proposedContent,
        evidenceSrc: ['s_seed:t1'],
        targetRelPath: input.targetRelPath,
        userApproved: false,
        agentApproved: true,
      }
      cas.write(paths.growthProposalsFile, serializeGrowthProposalRecords([...existing, rec]))
      return rec
    }

    seedAgentProposal({
      id: 'gp_tamper01',
      title: '回应节奏微调',
      proposedContent: '每次先给结论再展开细节。',
      targetRelPath: 'cognition/self.md',
    })
    const rawMd = cas.read(paths.growthProposalsFile).content
    const tamperedMd = rawMd.replace('每次先给结论再展开细节。', '被事后偷偷篡改的不合理要求。')
    const reparsed = parseGrowthProposalRecords(tamperedMd)
    expect(reparsed[0]?.userApproved).toBe(false)
    expect(reparsed[0]?.agentApproved).toBe(false)

    // CR-P2-08: Derived-page rollback removes ONLY that card's pinned block; new external file rollback deletes file!
    const card1 = seedAgentProposal({
      id: 'gp_card01',
      title: '自省卡片一',
      proposedContent: '保留第一张成长卡感悟。',
      targetRelPath: 'cognition/self.md',
    })
    const applied1 = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: card1.id,
      actor: 'user',
      decision: 'accept',
    })
    expect(applied1.applied).toBe(true)

    const card2 = seedAgentProposal({
      id: 'gp_card02',
      title: '自省卡片二',
      proposedContent: '第二张紧接着要回退的感悟。',
      targetRelPath: 'cognition/self.md',
    })
    const applied2 = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: card2.id,
      actor: 'user',
      decision: 'accept',
    })
    expect(applied2.applied).toBe(true)

    rollbackPersonaToVersion({
      paths,
      cas,
      versionId: applied2.backupVersion!.versionId,
    })
    const selfAfterUndo = cas.read(paths.selfCognitionFile).content
    expect(selfAfterUndo).toContain('保留第一张成长卡感悟。')
    expect(selfAfterUndo).not.toContain('第二张紧接着要回退的感悟。')

    const newExternalPersona = join(sandbox, 'NEW_PERSONA.md')
    const cardExt = seedAgentProposal({
      id: 'gp_ext01',
      title: '外部新建人格文件',
      proposedContent: '一段外部实验设定。',
      targetRelPath: 'AGENTS.md',
    })
    const appliedExt = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: cardExt.id,
      actor: 'user',
      decision: 'accept',
      explicitPersonaFilePath: newExternalPersona,
    })
    expect(existsSync(newExternalPersona)).toBe(true)
    rollbackPersonaToVersion({
      paths,
      cas,
      versionId: appliedExt.backupVersion!.versionId,
    })
    expect(existsSync(newExternalPersona)).toBe(false)

    // CR-P2-13: User deleting a derived line in `CORE.md` during quiet window suppresses it from Dreaming regeneration!
    const activeFacts = [
      { id: 'm_keep1', text: '保留的事实一。', src: ['manual'], since: '2026-11-19' },
      { id: 'm_del1', text: '用户手删不想在CORE里看到的事实。', src: ['manual'], since: '2026-11-19' },
    ]
    regenerateAgentDerivedPagesSync({
      paths,
      cas,
      todayDate: '2026-11-19',
      activeFacts,
      activeExperiences: [],
    })
    expect(cas.read(paths.coreFile).content).toContain('用户手删不想在CORE里看到的事实。')

    const userEditedCore = cas
      .read(paths.coreFile)
      .content.split('\n')
      .filter(line => !line.includes('m_del1'))
      .join('\n')
    writeFileSync(paths.coreFile, userEditedCore, 'utf8')

    regenerateAgentDerivedPagesSync({
      paths,
      cas,
      todayDate: '2026-11-19',
      activeFacts,
      activeExperiences: [],
    })
    expect(cas.read(paths.coreFile).content).not.toContain('用户手删不想在CORE里看到的事实。')
    expect(cas.read(paths.coreFile).content).toContain('保留的事实一。')

    // CR-P2-14: `renderCoreDerivedMarkdown` never slices a multi-line `pinned` block in half at the 200-line cap!
    const tallPinned = `<!-- pinned id:m_tallpin -->\n${Array.from({ length: 175 }, (_, i) => `手写置顶第 ${String(i + 1)} 行`).join('\n')}\n<!-- /pinned -->`
    const thirtyFacts = Array.from({ length: 30 }, (_, i) => ({
      id: `m_f${String(i).padStart(2, '0')}`,
      text: `自动派生事实 ${String(i)}`,
      src: ['manual'],
      since: '2026-11-19',
    }))
    const cappedCore = renderCoreDerivedMarkdown(
      `# Core Memory Snapshot\n\n${tallPinned}\n`,
      thirtyFacts,
      [],
      new Set(),
    )
    expect(cappedCore).toContain('<!-- pinned id:m_tallpin -->')
    expect(cappedCore).toContain('<!-- /pinned -->')
    expect(cappedCore.split('\n').length).toBeLessThanOrEqual(200)
  })

  it('5. rejects HTML proxy pages & supports Range resume in embedding downloads, and exposes authenticated /api/apsis/memory/actions + snapshot status fields (CR-P1-7, CR-P2-11)', async () => {
    const sandbox = makeSandbox('http-actions-and-embed')

    // CR-P2-11: HTML captive-portal response (HTTP 200 `text/html`) MUST be rejected without corrupting cache,
    // and `.part` partial download resumes cleanly via HTTP `Range` (`206 Partial Content`)!
    const validJsonBytes = Buffer.from(JSON.stringify({ version: '1.0', truncation: null, padding: null, added_tokens: [], normalizer: null, pre_tokenizer: null, post_processor: null, decoder: null, model: { type: 'WordLevel', vocab: { '[UNK]': 0 }, unk_token: '[UNK]' } }))
    let serveHtmlGate = true
    let sawRangeHeader = ''

    const modelServer = createServer((req, res) => {
      if (serveHtmlGate) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!DOCTYPE html><html><body>Proxy Captive Portal Login</body></html>')
        return
      }
      const range = req.headers.range
      if (range && req.url?.endsWith('tokenizer.json')) {
        sawRangeHeader = range
        const m = /^bytes=(\d+)-$/u.exec(range)
        const start = Number(m?.[1] ?? 0)
        const slice = validJsonBytes.subarray(start)
        res.writeHead(206, {
          'content-type': 'application/json',
          'content-length': String(slice.byteLength),
          'content-range': `bytes ${String(start)}-${String(validJsonBytes.byteLength - 1)}/${String(validJsonBytes.byteLength)}`,
          etag: '"tok-v1"',
        })
        res.end(slice)
        return
      }
      if (req.url?.endsWith('.json')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(validJsonBytes.byteLength),
          etag: '"tok-v1"',
        })
        res.end(validJsonBytes)
        return
      }
      // Synthetic non-HTML binary response for `.onnx` download check (will fail at ORT parse, after file cache check)
      const fakeBin = Buffer.alloc(128, 0x08)
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(fakeBin.byteLength),
      })
      res.end(fakeBin)
    })
    await new Promise<void>(r => modelServer.listen(0, '127.0.0.1', r))

    try {
      const port = (modelServer.address() as { port: number }).port
      const cacheDir = join(sandbox, 'models-cache')
      const engine = new WorkerEmbeddingEngine(cacheDir)
      const cfg = normalizeEmbeddingConfig({
        mode: 'local',
        hfEndpoint: `http://127.0.0.1:${String(port)}`,
        localModel: 'synthetic/html-guard',
      })

      await expect(
        engine.embedBatch(['测试'], cfg, { allowDownloadWait: true }),
      ).rejects.toThrow(/HTML/i)
      const modelDir = join(cacheDir, 'synthetic--html-guard')
      expect(existsSync(join(modelDir, 'tokenizer.json'))).toBe(false)
      expect(engine.getRuntimeStatus(cfg).state).toBe('failed')

      // Seed a 12-byte `.part` file + matching RFC 9110 provenance sidecar and switch server to valid Range mode -> verifies HTTP 206 resume!
      mkdirSync(modelDir, { recursive: true })
      writeFileSync(join(modelDir, 'tokenizer.json.part'), validJsonBytes.subarray(0, 12))
      writeFileSync(
        join(modelDir, 'tokenizer.json.part.meta.json'),
        JSON.stringify({
          url: `http://127.0.0.1:${String(port)}/synthetic/html-guard/resolve/main/tokenizer.json`,
          etag: '"tok-v1"',
        }),
        'utf8',
      )
      serveHtmlGate = false
      await engine.embedBatch(['测试续传'], cfg, { allowDownloadWait: true }).catch(() => null)
      expect(sawRangeHeader).toBe('bytes=12-')
      expect(existsSync(join(modelDir, 'tokenizer.json'))).toBe(true)
    } finally {
      await new Promise<void>(r => modelServer.close(() => r()))
    }

    // CR-P1-7: Authenticated `/api/apsis/memory/actions` & Snapshot status fields
    const { ctx, mem } = await createRealDshHost('web-actions')
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const fakeWebServer = {
      register(def: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(def.path, def.handler)
        return () => routes.delete(def.path)
      },
    }
    const bridge = mountMemoryWebRoutes(
      fakeWebServer as any,
      () => mem.getSnapshot(),
      req => (req.headers['x-apsis-token'] === 'secret-ok' ? undefined : 401),
      async actionReq => {
        if (actionReq.action === 'add_quick_note') {
          return mem.addQuickNote(actionReq.text, actionReq.agentId, actionReq.sessionId)
        }
        if (actionReq.action === 'forget_item') {
          return mem.forgetItem(actionReq.itemId, {
            agentId: actionReq.agentId,
            reason: actionReq.reason,
          })
        }
        if (actionReq.action === 'preview_delete_session') {
          return mem.previewDeleteSessionCascade(actionReq.sessionId)
        }
        throw new Error('Unhandled in test')
      },
    )

    const apiServer = createServer((req, res) => {
      const urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const h = routes.get(urlPath)
      if (!h) {
        res.writeHead(404).end()
        return
      }
      h(req, res)
    })
    await new Promise<void>(r => apiServer.listen(0, '127.0.0.1', r))

    try {
      const apiPort = (apiServer.address() as { port: number }).port
      const base = `http://127.0.0.1:${String(apiPort)}`

      // Unauthenticated request rejected with 401
      const unauth = await fetch(`${base}/api/apsis/memory/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'add_quick_note', text: 'blocked' }),
      })
      expect(unauth.status).toBe(401)

      // Authenticated write & forget actions succeed
      const noteResp = await fetch(`${base}/api/apsis/memory/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-apsis-token': 'secret-ok' },
        body: JSON.stringify({ action: 'add_quick_note', text: '通过 HTTP 路由写入的速记。' }),
      })
      expect(noteResp.status).toBe(200)
      const noteJson = (await noteResp.json()) as { ok: boolean; result: { itemId: string } }
      expect(noteJson.ok).toBe(true)

      const forgetResp = await fetch(`${base}/api/apsis/memory/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-apsis-token': 'secret-ok' },
        body: JSON.stringify({
          action: 'forget_item',
          itemId: noteJson.result.itemId,
          reason: 'UI 测试忘掉这条',
        }),
      })
      expect(forgetResp.status).toBe(200)
      const forgetJson = (await forgetResp.json()) as { ok: boolean; result: { found: boolean } }
      expect(forgetJson.result.found).toBe(true)

      const snapResp = await fetch(`${base}/api/apsis/memory/snapshot`, {
        headers: { 'x-apsis-token': 'secret-ok' },
      })
      const snap = (await snapResp.json()) as {
        sessionModeReasons?: Record<string, string>
        agents: Record<string, { embeddingStatus?: { state: string } }>
      }
      expect(snap.sessionModeReasons).toBeDefined()
      expect(snap.agents.lyra?.embeddingStatus?.state).toBe('disabled')
    } finally {
      bridge.dispose()
      await new Promise<void>(r => apiServer.close(() => r()))
      await ctx.fiber.dispose()
    }
  })
})
