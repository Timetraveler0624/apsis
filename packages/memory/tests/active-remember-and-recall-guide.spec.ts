import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import ApsisMemory, {
  appendAtomicItems,
  extractAtomicItems,
  parseAtomicDocument,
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
import { PersistedSessionDataService, SessionStore } from './_dsh-session-helper.js'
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
  const dir = mkdtempSync(join(tmpdir(), `apsis-active-mem-${label}-`))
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

async function bootRealHost(label: string, memoryConfig: Record<string, unknown> = {}) {
  const root = makeSandbox(label)
  const ctx = new Context()
  const llmRequests: any[] = []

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
      llmRequests.push(request)
      const text = '好的，我已经记下来啦。'
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 36, outputTokens: 10 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
  })

  const memScope = ctx.plugin(ApsisMemory, {
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: 'lyra',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
    ...memoryConfig,
  } as any) as any

  await sleep(60)
  return { root, ctx, mem: ctx.apsisMemory, memScope, llmRequests }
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

describe('Active Memory Write (`memory_remember`) & Anti-Duplicate Recall Discipline', () => {
  it('indexes Dreaming journals, recalls one alongside facts and only traces origins for the owner', async () => {
    const { ctx, mem, llmRequests } = await bootRealHost('journal-tools', { maxRecalledItems: 1 })
    try {
      const makeAgent = async (id: string) => (await ctx.agents.create({
        sessionId: brandString<SessionId>(id), agentOptions: { provider: 'mock', model: 'm' },
      })).agent
      const source = await makeAgent('source-journal')
      await say(source, '在 MeridianGlade 看到了第一颗流星。')
      const result = await mem.runDreaming({
        agentId: 'lyra',
        async customInvokeLlm() {
          return {
            text: JSON.stringify({ operations: [
              { op: 'append_journal', paragraph: '在 MeridianGlade 第一次看见流星，大家都安静了下来。', turnNumbers: [1] },
            ] }),
            totalTokens: 50,
          }
        },
      })
      expect(result.journalAppendedCount).toBe(1)
      const { entries } = mem.listJournalEntries({ agentId: 'lyra' })
      expect(entries).toHaveLength(1)
      const entry = entries[0]!
      expect(entry.entryId).toMatch(/^j_\d{8}_[a-f0-9]+$/u)
      const paths = mem.topology.forAgent('lyra')
      const day = join(paths.journalDir, entry.date + '.md')
      const original = mem.cas.peek(day)
      mem.cas.write(day, original.content + '\nMeridianGlade 的木屋旁开满了紫色的花。 <!-- src:solo -->\n', original.sha256)
      const facts = Array.from({ length: 15 }, (_, n) => ({
        id: 'm_' + (900000 + n), since: entry.date, src: ['manual'],
        text: n === 0 ? 'MeridianGlade 的天文台开放时间是周六。' : '无关的烘焙笔记第 ' + n + ' 条。',
      }))
      mem.cas.write(paths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(appendAtomicItems(parseAtomicDocument(''), facts)))
      await mem.reconcileAgentIndex('lyra')
      const agent = await makeAgent('journal-reader')
      const searchTool = ctx.tools.get('memory_search')!
      const originTool = ctx.tools.get('memory_read_origin')!
      const query = 'MeridianGlade'
      const explicit = await searchTool.execute({ query }, { agent } as never) as {
        hits: { category: string; itemId: string }[]
      }
      expect(explicit.hits.filter(h => h.category === 'journal')).toHaveLength(2)
      const origin = await originTool.execute({ itemId: entry.entryId }, { agent } as never)
      expect(origin).toMatchObject({
        found: true, src: [entry.src], since: entry.date,
        excerpts: [expect.objectContaining({ turnNumber: 1, userText: expect.stringContaining('第一颗流星') })],
      })
      expect(await mem.listSessionItems('source-journal')).toContainEqual(
        expect.objectContaining({ category: 'journal', itemId: entry.entryId, source: 'dreaming' }))
      const update = await ctx.tools.get('memory_remember')!.execute({
        supersedesItemId: entry.entryId, text: 'Does not replace a journal.',
      }, { agent } as never)
      expect(update).toMatchObject({ saved: false, rejectedReason: 'supersede_target_not_found' })
      await say(agent, query)
      const recall = llmRequests.at(-1).messages.find((m: any) => m.source?.kind === 'apsis:memory-recall')
      expect(recall.source.itemIds).toHaveLength(2)
      expect(recall.source.itemIds[0]).toBe('m_900000')
      expect(recall.content[0].text.match(/ · journal · /gu)).toHaveLength(1)
      expect(recall.content[0].text).toContain(' · journal · ' + entry.date)
      const other = await makeAgent('journal-other')
      mem.bindSessionToAgent(other.session, 'celia')
      expect(await searchTool.execute({ query }, { agent: other } as never)).toMatchObject({ hits: [] })
      expect(await originTool.execute({ itemId: entry.entryId }, { agent: other } as never)).toMatchObject({ found: false })
      const incognito = await makeAgent('journal-incognito')
      mem.setSessionMode(incognito.session, 'incognito')
      await say(incognito, query)
      expect(JSON.stringify(llmRequests.at(-1))).not.toContain('第一颗流星')
      expect(await searchTool.execute({ query }, { agent: incognito } as never)).toMatchObject({
        blockedByMode: 'incognito', hits: [],
      })
      expect(await originTool.execute({ itemId: entry.entryId }, { agent: incognito } as never))
        .toMatchObject({ blockedByMode: 'incognito', found: false })
      const cascade = await mem.deleteSessionCascade('source-journal')
      expect(cascade.strippedJournalParagraphs).toBe(1)
      expect((await mem.searchMemory({ query, agentId: 'lyra' })).hits.map(h => h.itemId)).not.toContain(entry.entryId)
      expect(mem.listJournalEntries({ agentId: 'lyra' }).entries.map(e => e.src)).toEqual(['solo'])
      expect(mem.cas.peek(join(paths.baselineDir, 'journal', entry.date + '.md')).content).not.toContain('流星')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('1. actively persists & supersedes items with session `#tN` provenance, refreshes CORE.md without false `pinned` locks, deduplicates in Dreaming, and cascades cleanly on session delete', async () => {
    const { ctx, mem } = await bootRealHost('e2e-remember')
    try {
      const rememberTool = ctx.tools.get('memory_remember')!
      const searchTool = ctx.tools.get('memory_search')!
      const originTool = ctx.tools.get('memory_read_origin')!
      expect(rememberTool).toBeDefined()
      expect(searchTool).toBeDefined()
      expect(originTool).toBeDefined()

      const { agent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('remember-main-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })

      // Turn 1: User states an explicit preference and asks to remember it on the spot
      await say(agent, '当场记住：我主力包管理器只用 pnpm，严禁用 npm。')

      const saved1 = (await rememberTool.execute(
        {
          text: '用户主力包管理器固定使用 pnpm，禁用 npm。',
          category: 'facts_and_prefs',
        },
        { agent } as any,
      )) as {
        saved: boolean
        itemId?: string
        src?: string
        category?: string
      }

      expect(saved1.saved).toBe(true)
      expect(saved1.itemId).toMatch(/^m_[a-f0-9]+$/)
      expect(saved1.src).toBe('s_remember-main-01#t1')

      // Verify `CORE.md` updated in-place AND flushing quiet maintenance does NOT falsely mark `pinned`!
      await mem.flushQuietMaintenance('lyra')
      const paths = mem.topology.forAgent('lyra')
      const coreAfterSave = mem.cas.read(paths.coreFile).content
      expect(coreAfterSave).toContain('pnpm')
      expect(coreAfterSave).not.toContain('<!-- pinned')

      // Immediately searchable via `memory_search` AND verbatim `#t1` excerpt readable via `memory_read_origin`
      const searchOut1 = (await searchTool.execute({ query: 'pnpm' }, { agent } as any)) as {
        hits: { itemId: string; text: string }[]
      }
      expect(searchOut1.hits.some(h => h.itemId === saved1.itemId)).toBe(true)

      const originOut1 = (await originTool.execute(
        { itemId: saved1.itemId! },
        { agent } as any,
      )) as {
        found: boolean
        src?: string[]
        excerpts?: { turnNumber: number; userText: string }[]
      }
      expect(originOut1.found).toBe(true)
      expect(originOut1.src).toEqual(['s_remember-main-01#t1'])
      expect(originOut1.excerpts?.[0]?.turnNumber).toBe(1)
      expect(originOut1.excerpts?.[0]?.userText).toContain('严禁用 npm')

      // Turn 2: User updates the rule on the spot -> `supersedesItemId` invalidates old item atomically
      await say(agent, '改一下刚才那条：现在 pnpm 和 bun 都可以用啦。')
      const saved2 = (await rememberTool.execute(
        {
          text: '用户主力包管理器使用 pnpm 与 bun，禁用 npm。',
          supersedesItemId: saved1.itemId!,
        },
        { agent } as any,
      )) as {
        saved: boolean
        itemId?: string
        src?: string
        supersededItemId?: string
      }
      expect(saved2.saved).toBe(true)
      expect(saved2.supersededItemId).toBe(saved1.itemId)
      expect(saved2.src).toBe('s_remember-main-01#t2')

      // Subsequent offline Dreaming sees existing active item and neither duplicates it nor double-counts proof!
      let organizerPromptSawExisting = false
      await mem.runDreaming({
        agentId: 'lyra',
        async customInvokeLlm(input) {
          if (input.prompt.includes(saved2.itemId!)) {
            organizerPromptSawExisting = true
          }
          // Even if organizer LLM tries to re-add the exact same text AND increment proof on the same turn `#t2`:
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  text: '用户主力包管理器使用 pnpm 与 bun，禁用 npm。',
                  turnNumbers: [2],
                },
                {
                  op: 'increment_proof',
                  itemId: saved2.itemId,
                  turnNumbers: [2],
                },
              ],
            }),
            totalTokens: 90,
          }
        },
      })
      expect(organizerPromptSawExisting).toBe(true)

      const activeAfterDream = extractAtomicItems(
        parseAtomicDocument(mem.cas.read(paths.itemFiles.facts_and_prefs).content),
        { includeInvalidated: false },
      )
      expect(activeAfterDream).toHaveLength(1)
      expect(activeAfterDream[0]?.id).toBe(saved2.itemId)
      expect(activeAfterDream[0]?.proof ?? 1).toBe(1)

      // Cascade delete of `remember-main-01` purges BOTH `saved1` (invalidated) and `saved2` (active), plus `CORE.md` & traces!
      const delRes = await mem.deleteSessionCascade('remember-main-01')
      expect(delRes.deletedItemIds).toContain(saved1.itemId)
      expect(delRes.deletedItemIds).toContain(saved2.itemId)
      expect(mem.cas.read(paths.itemFiles.facts_and_prefs).content).not.toContain('pnpm')
      expect(mem.cas.read(paths.coreFile).content).not.toContain('pnpm')
      expect(
        mem.readDiagnosticTraces({ sessionId: 'remember-main-01' }),
      ).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('2. enforces disabled, readonly, fork_readonly, incognito, subagent, secret-scrubbing, and tombstone gates', async () => {
    const { ctx, mem, memScope } = await bootRealHost('remember-gates')
    try {
      const rememberTool = ctx.tools.get('memory_remember')!
      const searchTool = ctx.tools.get('memory_search')!
      const originTool = ctx.tools.get('memory_read_origin')!

      // A. Readonly session rejects `memory_remember`
      const { agent: roAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('ro-sess-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.setSessionMode(roAgent.session, 'readonly')
      await say(roAgent, '只读模式测试。')
      const roOut = (await rememberTool.execute(
        { text: '只读模式不允许写入。' },
        { agent: roAgent } as any,
      )) as { saved: boolean; blockedByMode?: string }
      expect(roOut).toEqual({ saved: false, blockedByMode: 'readonly' })

      // B. Incognito session rejects `memory_remember`
      const { agent: incogAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('incog-sess-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.setSessionMode(incogAgent.session, 'incognito')
      await say(incogAgent, '无痕模式测试。')
      const incogOut = (await rememberTool.execute(
        { text: '无痕模式不允许写入。' },
        { agent: incogAgent } as any,
      )) as { saved: boolean; blockedByMode?: string }
      expect(incogOut).toEqual({ saved: false, blockedByMode: 'incognito' })

      // C. Seeded fork child (`fork_readonly`) & subagent both reject `memory_remember` while parent mainline stays `write`
      const { agent: mainAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('main-sess-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(mainAgent, '主线第一句话。')
      const events = mainAgent.session.snapshotEvents()

      const { agent: forkChild } = await ctx.agents.create({
        sessionId: brandString<SessionId>('fork-child-01'),
        seed: events,
        inheritedEventCount: SessionLogOffset(events.length),
        meta: { isSeeded: true },
        agentOptions: { provider: 'mock', model: 'm' },
      } as any)
      const forkOut = (await rememberTool.execute(
        { text: '分叉子会话不允许污染长期记忆。' },
        { agent: forkChild } as any,
      )) as { saved: boolean; blockedByMode?: string }
      expect(forkOut).toEqual({ saved: false, blockedByMode: 'readonly' })
      expect(mem.getSessionMode(mainAgent.session)).toBe('write')

      const { agent: subAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('subagent-01'),
        seed: events,
        inheritedEventCount: SessionLogOffset(events.length),
        meta: { isSeeded: true, origin: 'subagent', parentSession: mainAgent.session.id },
        agentOptions: { provider: 'mock', model: 'm' },
      } as any)
      const subOut = (await rememberTool.execute(
        { text: '子代理不允许直接写入长期记忆。' },
        { agent: subAgent } as any,
      )) as { saved: boolean; blockedByMode?: string }
      expect(subOut).toEqual({ saved: false, blockedByMode: 'readonly' })

      // D. Secret scrubbing: pure secret is rejected (`secret_only`), mixed fact scrubs credential before disk write
      const pureSecretOut = (await rememberTool.execute(
        { text: 'sk-proj-1234567890abcdefghijklmnop' },
        { agent: mainAgent } as any,
      )) as { saved: boolean; rejectedReason?: string }
      expect(pureSecretOut.saved).toBe(false)
      expect(pureSecretOut.rejectedReason).toBe('secret_only')

      const mixedSecretOut = (await rememberTool.execute(
        { text: '本地测试网关端口是 4310，测试密钥 sk-proj-1234567890abcdefghijklmnop' },
        { agent: mainAgent } as any,
      )) as { saved: boolean; itemId?: string; redactedSecrets?: number }
      expect(mixedSecretOut.saved).toBe(true)
      expect(mixedSecretOut.redactedSecrets).toBe(1)
      const factsRaw = mem.cas.read(mem.topology.forAgent('lyra').itemFiles.facts_and_prefs).content
      expect(factsRaw).not.toContain('sk-proj-1234567890')
      expect(factsRaw).toContain('[REDACTED_API_KEY]')

      // E. Tombstone block: once forgotten via `forgetItem`, `memory_remember` refuses to resurrect the forgotten fact
      await mem.forgetItem(mixedSecretOut.itemId!, { agentId: 'lyra', reason: 'forget gateway port' })
      const tombBlocked = (await rememberTool.execute(
        { text: '本地测试网关端口是 4310' },
        { agent: mainAgent } as any,
      )) as { saved: boolean; rejectedReason?: string }
      expect(tombBlocked.saved).toBe(false)
      expect(tombBlocked.rejectedReason).toBe('blocked_by_tombstone')

      // E2. Superseding a cross-partner `shared/facts.md` item via `memory_remember` returns an honest no-duplicate hint
      await say(mainAgent, '桌面壳确定采用 Electron 与原生 IPC 了。')
      const curShared = mem.cas.read(mem.topology.sharedFactsFile)
      const seededShared = appendAtomicItems(parseAtomicDocument(curShared.content), [
        {
          id: 'm_shared_elec',
          text: 'Apsis 桌面壳采用 Electron 与原生 IPC。',
          src: ['s_prior#t1'],
          proof: 1,
          since: '2026-12-12',
        },
      ])
      mem.cas.write(
        mem.topology.sharedFactsFile,
        serializeAtomicDocument(seededShared),
        curShared.sha256,
      )
      const sharedSupersedeOut = (await rememberTool.execute(
        {
          text: 'Apsis 桌面壳已确认使用 Electron 与原生 IPC。',
          supersedesItemId: 'm_shared_elec',
        },
        { agent: mainAgent } as any,
      )) as { saved: boolean; rejectedReason?: string; hint?: string }
      expect(sharedSupersedeOut.saved).toBe(false)
      expect(sharedSupersedeOut.rejectedReason).toBe('supersede_target_not_found')
      expect(sharedSupersedeOut.hint).toContain('shared/facts.md')
      expect(sharedSupersedeOut.hint).toContain('do NOT duplicate')

      // F. Global `enabled: false` blocks all 3 tools cleanly
      memScope.update({
        memoryRootDir: mem.topology.memoryRootDir,
        externalIndexRootDir: mem.topology.externalIndexRootDir,
        externalModelsCacheDir: mem.topology.externalModelsCacheDir,
        externalTraceLogFile: mem.topology.externalTraceLogFile,
        defaultAgentId: 'lyra',
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
        enabled: false,
      })
      await sleep(30)
      expect(
        await rememberTool.execute({ text: '关闭态禁写' }, { agent: mainAgent } as any),
      ).toEqual({ saved: false, blockedByMode: 'disabled' })
      expect(
        await searchTool.execute({ query: '网关' }, { agent: mainAgent } as any),
      ).toEqual({ blockedByMode: 'disabled', hits: [] })
      expect(
        await originTool.execute({ itemId: 'm_any' }, { agent: mainAgent } as any),
      ).toEqual({ found: false, itemId: 'm_any', blockedByMode: 'disabled' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('3. injects session-frozen anti-duplicate discipline (even on Day-1 blank CORE.md) and surfaces exact `<apsis-memory-recall omitted="N">` only when distinct matches exceed budget', async () => {
    const { ctx, mem, llmRequests } = await bootRealHost('recall-guide', {
      maxRecalledItems: 2,
    })
    try {
      const extractSystemText = (reqObj: any): string => {
        const fromField = typeof reqObj?.system === 'string' ? reqObj.system : ''
        const fromMsgs = (reqObj?.messages ?? [])
          .filter((m: any) => m.role === 'system')
          .flatMap((m: any) => m.content ?? [])
          .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
          .join('\n')
        return [fromField, fromMsgs].filter(Boolean).join('\n')
      }

      // Day-1 blank Agent in `write` mode STILL receives `### Memory Recall & Tool Discipline`!
      const { agent: writeAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('guide-write-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(writeAgent, '你好呀')
      const firstSys = extractSystemText(llmRequests.at(-1))
      expect(firstSys).toContain('### Memory Recall & Tool Discipline')
      expect(firstSys).toContain('NEVER call `memory_search` repeating keywords/concepts')
      expect(firstSys).toContain('Call `memory_remember` only when')

      // Readonly session swaps write instruction to explicit `do NOT call memory_remember`, while incognito emits zero memory prompt
      const { agent: roAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('guide-ro-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.setSessionMode(roAgent.session, 'readonly')
      await say(roAgent, '只读问候')
      const roSys = extractSystemText(llmRequests.at(-1))
      expect(roSys).toContain('do NOT call `memory_remember`')

      const { agent: incogAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('guide-incog-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.setSessionMode(incogAgent.session, 'incognito')
      await say(incogAgent, '无痕问候')
      const incogSys = extractSystemText(llmRequests.at(-1))
      expect(incogSys).not.toContain('<apsis-memory-snapshot>')

      // Seed 11 unrelated background items so 4 matching items stay below the 30% corpus high-DF stopword ceiling (`4/15 < 0.3`)
      for (const filler of [
        '日常饮食偏好：早上喜欢喝温热的美式咖啡。',
        '桌面快捷键设置：截图呼出绑定在 Alt+Shift+S。',
        '周末休息习惯：下雨天喜欢听白噪音看书。',
        '显示器的色温夜间固定调到暖色护眼档。',
        '键盘轴体偏好：平时打字偏爱轻压力线性轴。',
        '旅行出行习惯：高铁优先选靠窗安静车厢。',
        '音乐歌单偏好：深夜写代码常听器乐爵士。',
        '备份归档策略：每周末把照片同步到移动硬盘。',
        '终端配色主题：习惯低对比度深灰背景配色。',
        '天气提醒城市：默认关注杭州与上海两地天气。',
        '运动健身安排：每周三晚上固定慢跑五公里。',
      ]) {
        await mem.rememberItem({
          agentId: 'lyra',
          sessionId: 'guide-write-01',
          turnNumber: 1,
          text: filler,
        })
      }

      // Seed 2 distinct items matching "星回架构": fits within `maxRecalledItems: 2` -> NO `omitted` attribute!
      await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'guide-write-01',
        turnNumber: 1,
        text: '星回架构第一条：采用明文 Markdown 作为唯一事实源。',
      })
      await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'guide-write-01',
        turnNumber: 1,
        text: '星回架构第二条：SQLite 影子索引外置到缓存目录隔离运行。',
      })

      await say(writeAgent, '帮我回顾一下星回架构的设计要点')
      const reqWith2 = llmRequests.at(-1)
      const recallWith2 = (reqWith2?.messages ?? []).find(
        (m: any) => m.source?.kind === 'apsis:memory-recall',
      )
      expect(recallWith2).toBeDefined()
      expect(recallWith2.content[0].text).toContain('<apsis-memory-recall>\n')
      expect(recallWith2.content[0].text).not.toContain('omitted=')
      expect(recallWith2.source.references[0].omittedMessages).toBe(0)

      // Add 2 more distinct items matching "星回架构" (4 total > `maxRecalledItems: 2`).
      // In the SAME session, Turn 2 deduplicates the 2 items already surfaced in Turn 1 and delivers
      // the 2 brand-new items cleanly without falsely claiming `omitted="2"`:
      await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'guide-write-01',
        turnNumber: 2,
        text: '星回架构第三条：分叉对话只锁子分支为只读模式保护主线。',
      })
      await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'guide-write-01',
        turnNumber: 2,
        text: '星回架构第四条：双向受控成长建议卡须经双方共同审批才生效。',
      })

      await say(writeAgent, '请列出星回架构的要点')
      const reqWith4SameSession = llmRequests.at(-1)
      const recallWith4SameSession = (reqWith4SameSession?.messages ?? []).findLast(
        (m: any) => m.source?.kind === 'apsis:memory-recall',
      )
      expect(recallWith4SameSession).toBeDefined()
      expect(recallWith4SameSession.content[0].text).toContain('星回架构第三条')
      expect(recallWith4SameSession.content[0].text).toContain('星回架构第四条')
      expect(recallWith4SameSession.content[0].text).not.toContain('omitted=')
      expect(recallWith4SameSession.source.references[0].omittedMessages).toBe(0)

      // In a FRESH session where none of the 4 items have been recalled yet, `maxRecalledItems: 2`
      // surfaces `<apsis-memory-recall omitted="2">` accurately!
      const { agent: freshAgent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('guide-fresh-omitted-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await say(freshAgent, '请列出星回架构的要点')
      const reqWith4Fresh = llmRequests.at(-1)
      const recallWith4Fresh = (reqWith4Fresh?.messages ?? []).findLast(
        (m: any) => m.source?.kind === 'apsis:memory-recall',
      )
      expect(recallWith4Fresh).toBeDefined()
      expect(recallWith4Fresh.content[0].text).toContain('<apsis-memory-recall omitted="2">')
      expect(recallWith4Fresh.source.references[0].omittedMessages).toBe(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('4. closes S-P3-01..04: rejects missing supersede target, preserves live session recall KV cache on supersede, withholds/scrubs forgotten plaintext in trace logs, and injects <apsis-memory-recall status="timeout"> on recall timeout', async () => {
    // Spin up a slow loopback embedding mock (`160ms` delay) so we can deterministically trigger a `35ms` auto-recall timeout while `memory_search` (`2500ms`) succeeds!
    let embedDelayMs = 0
    const embedServer = createServer((reqHttp, resHttp) => {
      let body = ''
      reqHttp.on('data', chunk => {
        body += String(chunk)
      })
      reqHttp.on('end', () => {
        let count = 1
        try {
          const parsed = JSON.parse(body) as { input?: unknown }
          if (Array.isArray(parsed.input)) count = parsed.input.length
        } catch {
          // Ignore
        }
        setTimeout(() => {
          resHttp.writeHead(200, { 'content-type': 'application/json' })
          resHttp.end(
            JSON.stringify({
              data: Array.from({ length: count }, (_, idx) => ({
                index: idx,
                embedding: [0.6, 0.8, 0.0, 0.0],
              })),
              usage: { prompt_tokens: 8, total_tokens: 8 },
            }),
          )
        }, embedDelayMs)
      })
    })
    await new Promise<void>(resolveListen => embedServer.listen(0, '127.0.0.1', resolveListen))
    const addr = embedServer.address() as { port: number }

    const { ctx, mem, memScope, llmRequests } = await bootRealHost('sp3-closure', {
      embedding: {
        mode: 'openai_compatible',
        apiBaseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
        apiModel: 'mock-embed',
        apiKey: 'test-key',
      },
      recallTimeoutMs: 800,
    })

    try {
      const rememberTool = ctx.tools.get('memory_remember')!
      const searchTool = ctx.tools.get('memory_search')!
      expect(searchTool.description).toContain('status="timeout"')

      const { agent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('sp3-sess-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })

      // --- S-P3-01: Missing or shared `supersedesItemId` returns `supersede_target_not_found` without mutating disk ---
      await say(agent, '准备测试覆盖目标校验。')
      const paths = mem.topology.forAgent('lyra')
      mem.cas.write(
        mem.topology.sharedFactsFile,
        '# Shared Facts\n\n- 公共时区固定为东八区。 <!-- id:m_sharedtz01 src:manual since:2026-11-20 -->\n',
        mem.cas.read(mem.topology.sharedFactsFile).exists
          ? mem.cas.read(mem.topology.sharedFactsFile).sha256
          : null,
      )
      await mem.reconcileAgentIndex('lyra', true, false)

      const typoRes = (await rememberTool.execute(
        {
          text: '试图覆盖不存在的旧条目。',
          supersedesItemId: 'm_typo999999',
        },
        { agent } as any,
      )) as { saved: boolean; rejectedReason?: string; hint?: string }
      expect(typoRes.saved).toBe(false)
      expect(typoRes.rejectedReason).toBe('supersede_target_not_found')
      expect(typoRes.hint).toContain('m_typo999999')

      const sharedSupersedeRes = (await rememberTool.execute(
        {
          text: '试图覆盖公共共享事实条目。',
          supersedesItemId: 'm_sharedtz01',
        },
        { agent } as any,
      )) as { saved: boolean; rejectedReason?: string }
      expect(sharedSupersedeRes.saved).toBe(false)
      expect(sharedSupersedeRes.rejectedReason).toBe('supersede_target_not_found')
      expect(
        mem.cas.read(paths.itemFiles.facts_and_prefs).content,
      ).not.toContain('试图覆盖')

      // --- S-P3-02: Superseding an item preserves historical recall nodes on the live session surface (Prefix KV Cache intact!) ---
      const v1 = await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'sp3-sess-01',
        turnNumber: 1,
        text: '测试编译器目标版本：当前固定锁定 ES2022。',
      })
      expect(v1.saved).toBe(true)

      await say(agent, '查一下我们的测试编译器目标版本是多少？')
      const reqBeforeSupersede = llmRequests.at(-1)
      const firstRecallMsg = (reqBeforeSupersede?.messages ?? []).find(
        (m: any) => m.source?.kind === 'apsis:memory-recall',
      )
      expect(firstRecallMsg).toBeDefined()
      expect(firstRecallMsg.source.itemIds).toContain(v1.itemId)

      const v2 = await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'sp3-sess-01',
        turnNumber: 2,
        text: '测试编译器目标版本：已升级为 ES2024。',
        supersedesItemId: v1.itemId,
      })
      expect(v2.saved).toBe(true)
      expect(v2.supersededItemId).toBe(v1.itemId)

      await say(agent, '再确认一次测试编译器目标版本')
      const reqAfterSupersede = llmRequests.at(-1)
      const allRecallsInReq = (reqAfterSupersede?.messages ?? []).filter(
        (m: any) => m.source?.kind === 'apsis:memory-recall',
      )
      // Historical Turn-2 recall node STILL carries `v1.itemId` untouched (KV prefix preserved!), while new turn recalls `v2.itemId`!
      expect(allRecallsInReq.length).toBeGreaterThanOrEqual(2)
      expect(allRecallsInReq[0].source.itemIds).toContain(v1.itemId)
      expect(allRecallsInReq.at(-1).source.itemIds).toContain(v2.itemId)
      expect(allRecallsInReq.at(-1).source.itemIds).not.toContain(v1.itemId)

      // --- S-P3-03 + M08: `memory_remember` records only metadata (ID/length/source, NEVER plaintext),
      // `forgetItem` scrubs existing `itemId` trace rows, and `blocked_by_tombstone` NEVER writes raw text into `memory-trace.jsonl` ---
      const secretPhraseSaved = await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'sp3-sess-01',
        turnNumber: 3,
        text: '私人暗语备忘：秋日银杏书签夹在第三卷。',
      })
      expect(secretPhraseSaved.saved).toBe(true)
      const traceAfterRemember = readFileSync(mem.topology.externalTraceLogFile, 'utf8')
      expect(traceAfterRemember).toContain(secretPhraseSaved.itemId!)
      expect(traceAfterRemember).not.toContain('秋日银杏书签')

      await mem.forgetItem(secretPhraseSaved.itemId!, {
        agentId: 'lyra',
        reason: 'user requested forget',
      })
      // Prior `memory_remember` row referencing `secretPhraseSaved.itemId` is scrubbed from `memory-trace.jsonl`!
      const traceAfterForget = readFileSync(mem.topology.externalTraceLogFile, 'utf8')
      expect(traceAfterForget).not.toContain('秋日银杏书签')
      expect(
        mem
          .readDiagnosticTraces({ sessionId: 'sp3-sess-01' })
          .some(t => t.action === 'memory_remember' && t.details?.itemId === secretPhraseSaved.itemId),
      ).toBe(false)

      const reRememberBlocked = await mem.rememberItem({
        agentId: 'lyra',
        sessionId: 'sp3-sess-01',
        turnNumber: 3,
        text: '私人暗语备忘：秋日银杏书签夹在第三卷。',
      })
      expect(reRememberBlocked.saved).toBe(false)
      expect(reRememberBlocked.rejectedReason).toBe('blocked_by_tombstone')
      expect(existsSync(mem.topology.externalTraceLogFile)).toBe(true)
      expect(
        readFileSync(mem.topology.externalTraceLogFile, 'utf8'),
      ).not.toContain('秋日银杏书签')

      // --- S-P3-04: Auto-recall timeout (`110ms` < `280ms` embed delay) injects `<apsis-memory-recall status="timeout">` while `memory_search` still finds the item ---
      embedDelayMs = 280
      memScope.update({
        memoryRootDir: mem.topology.memoryRootDir,
        externalIndexRootDir: mem.topology.externalIndexRootDir,
        externalModelsCacheDir: mem.topology.externalModelsCacheDir,
        externalTraceLogFile: mem.topology.externalTraceLogFile,
        defaultAgentId: 'lyra',
        embedding: {
          mode: 'openai_compatible',
          apiBaseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
          apiModel: 'mock-embed',
          apiKey: 'test-key',
        },
        autoDreamOnIdle: false,
        recallTimeoutMs: 110,
      })
      await sleep(30)

      await say(agent, '编译器目标版本现在是什么？')
      const timedOutReq = llmRequests.at(-1)
      const timeoutRecallMsg = (timedOutReq?.messages ?? []).findLast(
        (m: any) => m.source?.kind === 'apsis:memory-recall',
      )
      expect(timeoutRecallMsg).toBeDefined()
      expect(timeoutRecallMsg.content[0].text).toBe(
        '<apsis-memory-recall status="timeout">\n</apsis-memory-recall>',
      )
      expect(timeoutRecallMsg.source.references[0]).toEqual({
        label: 'Long-Term Memory (timeout)',
        retainedMessages: 0,
        omittedMessages: 0,
        truncated: true,
      })

      // Following the `<apsis-memory-recall status="timeout">` fallback rule, `memory_search` (`2500ms` budget) succeeds cleanly!
      const liveSearchTool = ctx.tools.get('memory_search')!
      const fallbackSearch = (await liveSearchTool.execute(
        { query: '编译器目标版本' },
        { agent } as any,
      )) as { hits: { itemId: string }[] }
      expect(fallbackSearch.hits.some(h => h.itemId === v2.itemId)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      await new Promise<void>(resolveClose => embedServer.close(() => resolveClose()))
    }
  })
})
