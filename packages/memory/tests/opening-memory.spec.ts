import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createStoreSession,
  foldSurface,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApsisMemory, {
  buildFrozenMemoryPromptSection,
  computeJournalDate,
  type JournalEntry,
  type ListJournalEntriesResult,
  hasSharedFactsSection,
  MEMORY_ACTIONS_PATH,
  parseFrozenMemoryPromptSection,
  parseHandoffDocument,
  SessionModeLockedError,
  type SessionOpeningMemorySnapshot,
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
const tempDirs: string[] = []

function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-mem-opening-${label}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore transient Windows lock cleanup
    }
  }
})

function makeUserMsg(text: string) {
  return createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  })
}

async function runCompletedTurn(
  agent: {
    followup(m: ReturnType<typeof createUserMessage>): void
    whenIdle(): Promise<void>
    readonly session: { snapshotEvents(): readonly { type: string; data?: unknown }[] }
  },
  text: string,
  capturedRequests?: readonly unknown[],
) {
  const reqCountBefore = capturedRequests?.length ?? 0
  const turnEndsBefore = agent.session.snapshotEvents().filter(ev => ev.type === 'turn/end').length
  agent.followup(makeUserMsg(text))
  await agent.whenIdle()
  await sleep(40)
  const events = agent.session.snapshotEvents()
  const turnEnds = events.filter(ev => ev.type === 'turn/end')
  expect(turnEnds.length).toBeGreaterThan(turnEndsBefore)
  const lastTurnEnd = turnEnds.at(-1)?.data as { reason?: { kind?: string } } | undefined
  expect(lastTurnEnd?.reason?.kind).toBe('completed')
  expect(events.some(ev => ev.type === 'user/message')).toBe(true)
  expect(events.some(ev => ev.type === 'request/header')).toBe(true)
  if (capturedRequests) {
    expect(capturedRequests.length).toBeGreaterThan(reqCountBefore)
  }
}

async function bootMemoryHost(
  root: string,
  opts?: { enabled?: boolean; sharePublicFacts?: boolean; withoutMemory?: boolean },
) {
  const capturedRequests: unknown[] = []
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const httpServer = createServer((httpReq, httpRes) => {
    const urlObj = new URL(httpReq.url ?? '/', 'http://127.0.0.1')
    const handler = routes.get(urlObj.pathname)
    if (!handler) {
      httpRes.writeHead(404).end()
      return
    }
    handler(httpReq, httpRes)
  })
  await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen))
  const port = (httpServer.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${String(port)}`

  const ctx = new Context()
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
    resolveModel(provider: string, model: string) {
      return Promise.resolve({ provider, id: model, name: model })
    }
    async *stream(request: unknown) {
      capturedRequests.push(request)
      const text = 'ok'
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 8, outputTokens: 4 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.provide('connection', {
    requestRejection(httpReq: IncomingMessage) {
      return httpReq.headers['x-apsis-token'] === 'ok' ? undefined : 401
    },
  } as never)
  ctx.provide('webServer', {
    register(spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
      routes.set(spec.path, spec.handler)
      return () => {
        routes.delete(spec.path)
      }
    },
  } as never)

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    organizerModel: { provider: 'mock', model: 'organizer' },
  })
  let memoryEnabled = opts?.enabled ?? true
  if (!opts?.withoutMemory) {
    ctx.plugin(child => {
      ApsisMemory.apply(child, {
        enabled: { get: () => memoryEnabled } as never,
        sharePublicFacts: opts?.sharePublicFacts ?? true,
        memoryRootDir: join(root, 'memory'),
        externalIndexRootDir: join(root, 'cache', 'memory-index'),
        externalModelsCacheDir: join(root, 'cache', 'models'),
        externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
        defaultAgentId: 'lyra',
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
      })
    })
  }
  await sleep(100)

  const postAction = async (body: Record<string, unknown>) => {
    const resp = await fetch(`${baseUrl}${MEMORY_ACTIONS_PATH}`, {
      method: 'POST',
      headers: {
        'x-apsis-token': 'ok',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const json = (await resp.json()) as { ok?: boolean; result?: unknown; error?: string }
    return { status: resp.status, body: json }
  }

  return {
    ctx,
    postAction,
    capturedRequests,
    setMemoryEnabled(next: boolean) {
      memoryEnabled = next
    },
    async dispose() {
      await ctx.fiber.dispose()
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()))
      await sleep(40)
    },
  }
}

describe('UX-4A · parseFrozenMemoryPromptSection & shared-facts heading detection', () => {
  it('parses all user-facing sections, preserves nested CORE headings, and strips internal tool discipline', () => {
    const prompt = buildFrozenMemoryPromptSection({
      sharedFactsMarkdown: [
        '# Shared Facts',
        '- 工作区根目录为 D:/workspace/agy_workspace/Apsis <!-- id:m_sh1 since:2026-12-01 src:manual pinned:true -->',
        '- 临时单次观测不应进静态头 <!-- id:m_sh2 since:2026-12-01 src:sess_a#t1 -->',
        '- 多次验证环境为 Windows 11 + Node 24 <!-- id:m_sh3 since:2026-12-02 src:sess_a#t1,sess_b#t2 proof:2 -->',
      ].join('\n'),
      coreMarkdown: [
        '# Core Memory Snapshot',
        '### 偏好与审美',
        '- 偏爱克制清透玻璃感，拒绝 0.5px 细线',
        '### 协作节奏',
        '- 推送前务必等阿澈确认',
      ].join('\n'),
      handoffDoc: parseHandoffDocument(
        [
          '# Multi-Session Handoff',
          '## Session `s_cur` · 当前对话',
          '<!-- handoff session:s_cur seq:5 updated_at:2026-12-19T10:00:00Z -->',
          '- Summary: 不应出现在当前会话自身衔接里',
          '## Session `s_prev` · UX-3 收尾',
          '<!-- handoff session:s_prev seq:18 updated_at:2026-12-19T09:00:00Z -->',
          '- Summary: 完成版本切换与消息原地替换',
          '- Open Threads: 推进 UX-4 右栏',
        ].join('\n'),
      ),
      currentSessionId: 'cur',
      soloAwaySummary: '整理了雨夜配色灵感',
      includeUsageGuide: true,
      sessionMode: 'write',
    })

    expect(hasSharedFactsSection(prompt)).toBe(true)
    expect(hasSharedFactsSection('## Shared Facts\n- legacy')).toBe(true)
    expect(hasSharedFactsSection('### Core Memory\n- only core')).toBe(false)

    const parsed = parseFrozenMemoryPromptSection(prompt)
    expect(parsed.sharedFacts).toEqual([
      '工作区根目录为 D:/workspace/agy_workspace/Apsis',
      '多次验证环境为 Windows 11 + Node 24',
    ])
    expect(parsed.coreMarkdown).toContain('### 偏好与审美')
    expect(parsed.coreMarkdown).toContain('### 协作节奏')
    expect(parsed.coreMarkdown).not.toContain('Memory Recall & Tool Discipline')
    expect(parsed.coreLineCount).toBe(4)
    expect(parsed.handoffEntries).toHaveLength(1)
    expect(parsed.handoffEntries[0]).toContain('UX-3 收尾')
    expect(parsed.handoffEntries[0]).not.toContain('当前对话')
    expect(parsed.soloAwaySummary).toBe('整理了雨夜配色灵感')
  })
})

describe('UX-4A · get_session_opening_memory endpoint & isolation guards', () => {
  it('selects one logical-week note, excludes mixed current origins and adds zero bytes for older notes', () => {
    const input = {
      todayDate: '2026-03-03', currentSessionId: 's_42', coreMarkdown: 'core',
      handoffDoc: parseHandoffDocument(''), includeUsageGuide: true,
    }
    const old = { date: '2026-02-24', src: 'solo', text: 'Too old' }
    const excluded = [
      { date: '2026-03-04', src: 'solo', text: 'Future' },
      { date: '2026-03-03', src: 's_3#t4,s_42#t8-9', text: 'Mixed source' },
      { date: '2026-03-02', src: 's_42', text: 'This session' },
    ]
    const base = buildFrozenMemoryPromptSection(input)
    expect(buildFrozenMemoryPromptSection({ ...input, journalEntries: [...excluded, old] })).toBe(base)
    const snapshot = buildFrozenMemoryPromptSection({
      ...input, journalEntries: [
        ...excluded,
        { date: '2026-02-25', src: 's_420#t1', text: 'Light\nsk-12345678901234567890 ' + '星'.repeat(300) },
        { date: '2026-02-25', src: 'solo', text: 'Earlier note' }, old,
      ],
    })
    expect(snapshot).toContain('### Recent Journal Note\n- [2026-02-25] Light [REDACTED_API_KEY]')
    expect(snapshot).not.toMatch(/sk-123|Earlier note|This session|Mixed source|Future/u)
    expect(parseFrozenMemoryPromptSection(snapshot).recentJournal?.text).toHaveLength(240)
    expect(parseFrozenMemoryPromptSection(base).recentJournal).toBeFalsy()
  })

  it('paginates journal actions, verifies both CAS inputs and removes only the final paragraph’s file', async () => {
    const host = await bootMemoryHost(makeSandbox('journal-actions'))
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('lyra')
      const file = join(paths.journalDir, '2026-01-08.md')
      const baseline = join(paths.baselineDir, 'journal', '2026-01-08.md')
      const previous = join(paths.journalDir, '2026-01-07.md')
      writeFileSync(previous, 'Earlier day <!-- src:solo -->\n')
      writeFileSync(file, '# Notes\n\nOther note <!-- src:solo -->\n\nFirst line\nSecond line\n<!-- src:s_42#t8-12 -->\n')
      writeFileSync(join(paths.journalDir, '2026-02-31.md'), 'Invalid calendar day')
      await mem.reconcileAgentIndex('lyra')
      const list = async (offset: number) => {
        const res = await host.postAction({ action: 'list_journal_entries', agentId: 'lyra', offset, limit: 1 })
        expect(res.status).toBe(200)
        return res.body.result as ListJournalEntriesResult
      }
      const page = await list(0)
      expect(page).toMatchObject({ agentId: 'lyra', total: 3, hasMore: true })
      const entry = page.entries[0]!
      expect(entry).toMatchObject({
        paragraphIndex: 1, date: '2026-01-08', text: 'First line\nSecond line', src: 's_42#t8-12',
      })
      const sibling = (await list(1)).entries[0]!
      expect((await list(2)).hasMore).toBe(false)
      expect(mem.listJournalEntries({ agentId: 'celia' }).total).toBe(0)
      const cas = (e: JournalEntry) => ({
        agentId: 'lyra', entryId: e.entryId, expectedFileSha256: e.fileSha256, expectedText: e.text,
      })
      const update = { action: 'update_journal_entry', ...cas(entry), text: 'NorthCliff\nSunrise sk-12345678901234567890' }
      const del = { action: 'delete_journal_entry', ...cas(entry) }
      expect((await host.postAction({ ...del, expectedText: 'Wrong text' })).status).toBe(409)
      expect((await host.postAction({ ...update, expectedText: 'Wrong text' })).status).toBe(409)
      expect((await host.postAction({ ...del, entryId: '../other' })).status).toBe(400)
      expect((await host.postAction({ ...update, text: 'split\n\nbody' })).status).toBe(400)
      expect((await host.postAction({ ...update, text: 'spoof <!-- src:solo -->' })).status).toBe(400)
      const attempts = await Promise.all([host.postAction(update), host.postAction(update)])
      expect(attempts.map(r => r.status).sort()).toEqual([200, 409])
      const updated = (await list(0)).entries[0]!
      expect(updated.entryId).not.toBe(entry.entryId)
      expect(updated.text).toBe('NorthCliff\nSunrise [REDACTED_API_KEY]')
      expect(readFileSync(file, 'utf8')).toContain(updated.text + '\n<!-- src:s_42#t8-12 -->')
      expect(readFileSync(baseline, 'utf8')).toBe(readFileSync(file, 'utf8'))
      expect((await list(1)).entries[0]!.entryId).toBe(sibling.entryId)
      expect((await host.postAction({ action: del.action, ...cas(sibling) })).status).toBe(409)
      const search = await mem.searchMemoryItems({
        agentId: 'lyra', query: 'NorthCliff', bypassGreetingShortCircuit: true,
      })
      expect(search.hits[0]).toMatchObject({ category: 'journal', journalEntry: updated })
      expect((await host.postAction({ action: del.action, ...cas(updated) })).status).toBe(200)
      expect(readFileSync(file, 'utf8')).toContain('Other note')
      expect(readFileSync(file, 'utf8')).not.toContain('NorthCliff')
      expect((await mem.searchMemory({ query: 'NorthCliff', agentId: 'lyra' })).hits).toEqual([])
      expect((await host.postAction({ action: del.action, ...cas((await list(0)).entries[0]!) })).status).toBe(200)
      expect(existsSync(file)).toBe(false)
      expect(existsSync(baseline)).toBe(false)
      expect(readFileSync(previous, 'utf8')).toContain('Earlier day')
      expect((await host.postAction(del)).status).toBe(409)
      expect(JSON.stringify(mem.readDiagnosticTraces({ agentId: 'lyra' }))).not.toMatch(/NorthCliff|First line|Other note/)
    } finally {
      await host.dispose()
    }
  })

  it('mirrors external journal edits and file removals without manual reindexing', async () => {
    const host = await bootMemoryHost(makeSandbox('journal-watcher'))
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('lyra')
      const file = join(paths.journalDir, '2026-06-11.md')
      const baseline = join(paths.baselineDir, 'journal', '2026-06-11.md')
      await mem.reconcileAgentIndex('lyra')
      const waitFor = (check: () => void) => vi.waitFor(check, { interval: 100, timeout: 7000 })
      const search = (query: string) => mem.searchMemory({ agentId: 'lyra', query, timeoutMs: 2000 })
      writeFileSync(file, 'TwilightPeak 登顶那天的光 <!-- src:solo -->\n')
      await waitFor(() => expect(mem.cas.peek(baseline).content).toContain('TwilightPeak'))
      await waitFor(async () => expect((await search('TwilightPeak')).hits[0]?.category).toBe('journal'))
      writeFileSync(file, 'AmberForest 重逢 <!-- src:s_8#t1 -->\n')
      await waitFor(() => expect(mem.cas.peek(baseline).content).toContain('AmberForest'))
      await waitFor(async () => expect((await search('AmberForest')).hits[0]?.category).toBe('journal'))
      expect((await search('TwilightPeak')).hits).toEqual([])
      rmSync(file)
      await waitFor(() => expect(existsSync(baseline)).toBe(false))
      expect((await search('AmberForest')).hits).toEqual([])
    } finally {
      await host.dispose()
    }
  }, 30_000)

  it('returns preview for blank sessions, committed snapshot for started sessions, and enforces incognito / group / subagent / disabled isolation', async () => {
    const root = makeSandbox('e2e')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('lyra')

      writeFileSync(
        mem.topology.sharedFactsFile,
        [
          '# Shared Facts',
          '- 主屏分辨率为 2560x1440 <!-- id:m_sh_pin since:2026-12-10 src:manual pinned:true -->',
          '- 未确认的偶发观测 <!-- id:m_sh_once since:2026-12-10 src:s_other#t1 -->',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        paths.coreFile,
        ['# Core Memory Snapshot', '- 阿澈喜欢干净克制的暗色玻璃', '- 夜间写代码偏爱安静节奏'].join(
          '\n',
        ),
        'utf8',
      )
      writeFileSync(
        paths.handoffFile,
        [
          '# Multi-Session Handoff',
          '## Session `s_prev_1` · 上一段对话',
          '<!-- handoff session:s_prev_1 seq:10 updated_at:2026-12-19T08:00:00Z -->',
          '- Summary: 聊完了右栏架构规划',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        paths.itemFiles.experiences,
        ['# Experiences', '- 独处时研究了星图渲染细节 <!-- id:m_solo1 since:2026-12-18 src:solo -->'].join(
          '\n',
        ),
        'utf8',
      )

      const date = computeJournalDate()
      const journalPath = join(paths.journalDir, date + '.md')
      writeFileSync(journalPath, 'Earlier <!-- src:s_other#t2 -->\n\nMorning light <!-- src:solo -->\n')
      // 1. Blank foreground session -> preview (strictly read-only, no phantom directory creation for unknown agent)
      const previewResp = await host.postAction({
        action: 'get_session_opening_memory',
        sessionId: 's_blank_1',
        agentId: 'lyra',
      })
      expect(previewResp.status).toBe(200)
      const preview = previewResp.body.result as SessionOpeningMemorySnapshot
      expect(preview.status).toBe('preview')
      expect(preview.mode).toBe('write')
      expect(preview.recentJournal).toEqual({ date, text: 'Morning light' })
      expect(preview.sharedFacts).toEqual(['主屏分辨率为 2560x1440'])
      expect(preview.coreMarkdown).toContain('阿澈喜欢干净克制的暗色玻璃')
      expect(preview.coreLineCount).toBe(2)
      expect(preview.handoffEntries).toHaveLength(1)
      expect(preview.handoffEntries[0]).toContain('上一段对话')
      expect(preview.soloAwaySummary).toBe('独处时研究了星图渲染细节')

      // Pure read-only check: querying a brand-new slug must not scaffold a folder on disk
      const ghostPreview = await mem.getSessionOpeningMemory('s_blank_ghost', { agentId: 'ghost' })
      expect(ghostPreview.status).toBe('preview')
      expect(ghostPreview.coreLineCount).toBe(0)
      expect(existsSync(mem.topology.forAgent('ghost').agentDir)).toBe(false)

      // 2. Incognito session -> zero leak
      const incognitoSession = await createStoreSession(host.ctx, 's_incognito_1' as SessionId)
      mem.setSessionMode(incognitoSession, 'incognito')
      const incognitoSnap = await mem.getSessionOpeningMemory(String(incognitoSession.id))
      expect(incognitoSnap.status).toBe('incognito')
      expect(incognitoSnap.mode).toBe('incognito')
      expect(incognitoSnap.coreMarkdown).toBe('')
      expect(incognitoSnap.sharedFacts).toEqual([])
      expect(incognitoSnap.handoffEntries).toEqual([])
      expect(incognitoSnap.soloAwaySummary).toBeNull()
      expect(incognitoSnap.recentJournal).toBeFalsy()

      // 3. Group session -> group_ephemeral zero leak
      const groupSession = await createStoreSession(host.ctx, 's_group_1' as SessionId)
      appendPluginRecord(groupSession, 'plugin:apsis-group-chat/session', {
        members: ['lyra', 'celia'],
      })
      const groupSnap = await mem.getSessionOpeningMemory(String(groupSession.id))
      expect(groupSnap.status).toBe('group_ephemeral')
      expect(groupSnap.coreMarkdown).toBe('')
      expect(groupSnap.sharedFacts).toEqual([])
      expect(groupSnap.recentJournal).toBeFalsy()
      expect(mem.buildFrozenMemoryForAgent('lyra', { sessionId: String(groupSession.id) })).toContain('Morning light')
      expect(mem.buildFrozenMemoryForAgent('celia', { sessionId: String(groupSession.id) })).not.toContain('Morning light')

      const groupId = String(groupSession.id)
      const groupSearch = { sessionId: groupId, query: 'Morning light' }
      await expect(mem.searchMemory(groupSearch)).rejects.toThrow(/speaker/u)
      await expect(mem.searchMemory({ ...groupSearch, agentId: 'third' })).rejects.toThrow(/member/u)
      expect(mem.buildFrozenMemoryForAgent('third', { sessionId: groupId })).toBe('')
      expect((await mem.searchMemory({ ...groupSearch, agentId: 'lyra' })).hits.some(h => h.category === 'journal')).toBe(true)
      expect((await mem.searchMemory({ ...groupSearch, agentId: 'celia' })).hits.some(h => h.category === 'journal')).toBe(false)
      const exec = { agent: { session: groupSession } } as never
      const j = mem.listJournalEntries({ agentId: 'lyra' }).entries[0]!
      expect(await host.ctx.tools.get('memory_search')!.execute({ query: groupSearch.query }, exec))
        .toMatchObject({ blockedByMode: 'group_ephemeral', hits: [] })
      expect(await host.ctx.tools.get('memory_read_origin')!.execute({ itemId: j.entryId }, exec))
        .toMatchObject({ blockedByMode: 'group_ephemeral', found: false })

      // 4. Subagent session -> committed empty (never leaks foreground preview)
      const subagentSession = await createStoreSession(host.ctx, 's_subagent_1' as SessionId, {
        meta: { origin: 'subagent' },
      })
      const subagentSnap = await mem.getSessionOpeningMemory(String(subagentSession.id))
      expect(subagentSnap.status).toBe('committed')
      expect(subagentSnap.coreMarkdown).toBe('')
      expect(subagentSnap.sharedFacts).toEqual([])

      // 5. Started session with real agent turn -> committed snapshot stays faithful over later disk edits
      const { agent: startedAgent } = await host.ctx.agents.create({
        sessionId: 's_started_1' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await runCompletedTurn(startedAgent, '你好呀', host.capturedRequests)
      // Mutate disk after commit to prove committed snapshot stays faithful
      writeFileSync(journalPath, 'Newer text <!-- src:solo -->\n')
      writeFileSync(paths.coreFile, '# Core Memory Snapshot\n- 后续修改的新核心记忆\n', 'utf8')
      const committedSnap = await mem.getSessionOpeningMemory(String(startedAgent.session.id))
      expect(committedSnap.status).toBe('committed')
      expect(committedSnap.recentJournal).toEqual({ date, text: 'Morning light' })
      host.setMemoryEnabled(false)
      expect((await mem.getSessionOpeningMemory(String(startedAgent.session.id))).recentJournal).toBeFalsy()
      expect(committedSnap.sharedFacts).toEqual(['主屏分辨率为 2560x1440'])
      expect(committedSnap.coreMarkdown).toContain('阿澈喜欢干净克制的暗色玻璃')
      expect(committedSnap.coreMarkdown).not.toContain('后续修改的新核心记忆')
      expect(committedSnap.coreMarkdown).not.toContain('Memory Recall & Tool Discipline')
    } finally {
      await host.dispose()
    }
  })

  it('keeps committed journal bytes (including absence) after a hot disable/enable clears the prompt cache', async () => {
    const host = await bootMemoryHost(makeSandbox('journal-prefix'))
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('lyra')
      const file = join(paths.journalDir, computeJournalDate() + '.md')
      const start = async (sessionId: string) => {
        const { agent } = await host.ctx.agents.create({
          sessionId: sessionId as SessionId, agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(agent, '早上好', host.capturedRequests)
        return agent
      }
      const older = await start('s_no_journal_yet')
      writeFileSync(file, 'First sunrise <!-- src:solo -->\n')
      const newer = await start('s_has_journal')
      expect((await mem.getSessionOpeningMemory(String(newer.session.id))).recentJournal?.text).toBe('First sunrise')
      writeFileSync(file, 'Second sunrise <!-- src:solo -->\n')
      const events = host.ctx as unknown as { emit(name: string): void }
      for (const enabled of [false, true]) {
        host.setMemoryEnabled(enabled)
        events.emit('loader/volatile-update')
      }
      const section = async (agent: typeof older) => (await host.ctx.systemPrompt.assemble({ agent, session: agent.session } as never))
        .sections.find(s => s.name === 'apsis:memory-core')?.text
      expect(await section(older)).not.toContain('### Recent Journal Note')
      expect(await section(newer)).toContain('First sunrise')
      expect(await section(newer)).not.toContain('Second sunrise')
    } finally {
      await host.dispose()
    }
  })

  it('returns status disabled when memory is globally turned off', async () => {
    const root = makeSandbox('disabled')
    const host = await bootMemoryHost(root, { enabled: false })
    try {
      const snap = await host.ctx.apsisMemory.getSessionOpeningMemory('s_disabled_1')
      expect(snap.status).toBe('disabled')
      expect(snap.coreMarkdown).toBe('')
      expect(snap.sharedFacts).toEqual([])
      expect(snap.handoffEntries).toEqual([])
    } finally {
      await host.dispose()
    }
  })

  it('UX4-P1-01: never leaks parent partner preview when a cold subagent cannot be read or is recorded in lineage', async () => {
    const root = makeSandbox('p1-01')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- 私密核心记忆绝不能漏给子代理\n', 'utf8')

      // 1. Cold subagent recorded in `.session-lineage.json` with parentSessionId -> blocked BEFORE sessionQuery
      writeFileSync(
        mem.topology.sessionLineageFile,
        JSON.stringify(
          {
            version: 1,
            sessions: {
              parent_1: { origin: 'foreground', agentId: 'lyra', mode: 'write' },
              sub_cold_1: {
                origin: 'subagent',
                parentSessionId: 'parent_1',
                mode: 'readonly',
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )

      const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
      let inspectCalls = 0
      ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
        async (..._args) => {
          inspectCalls += 1
          throw new Error('EIO: simulated cold read failure')
        }

      // Lineage-identified subagent returns empty committed immediately without hitting preview
      const subSnap = await mem.getSessionOpeningMemory('s_sub_cold_1')
      expect(subSnap.status).toBe('committed')
      expect(subSnap.coreMarkdown).toBe('')
      expect(inspectCalls).toBe(0)

      // Unlisted cold session whose inspectSession throws non-NOT_FOUND error MUST reject (never fall through to preview)
      await expect(mem.getSessionOpeningMemory('s_unlisted_cold_sub')).rejects.toThrow(
        /simulated cold read failure/u,
      )
      expect(inspectCalls).toBeGreaterThan(0)
    } finally {
      await host.dispose()
    }
  })

  it('UX4-P1-02: authoritative session binding/owner always overrides caller explicit agentId', async () => {
    const root = makeSandbox('p1-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- 沐瑶的专属核心记忆\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- 栖桐的专属核心记忆\n', 'utf8')

      // Case 1: Blank session explicitly bound to `lyra`, caller passes conflicting `agentId: 'celia'`
      const boundBlank = await createStoreSession(host.ctx, 's_bound_lyra' as SessionId)
      mem.bindSessionToAgent(boundBlank, 'lyra')
      const boundSnap = await mem.getSessionOpeningMemory(String(boundBlank.id), {
        agentId: 'celia',
      })
      expect(boundSnap.agentId).toBe('lyra')
      expect(boundSnap.status).toBe('preview')
      expect(boundSnap.coreMarkdown).toContain('沐瑶的专属核心记忆')
      expect(boundSnap.coreMarkdown).not.toContain('栖桐的专属核心记忆')

      // Case 2: Started session with committed snapshot under default `lyra`, caller passes `agentId: 'ghost'`
      const { agent } = await host.ctx.agents.create({
        sessionId: 's_started_owner' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await runCompletedTurn(agent, '测试归属锁', host.capturedRequests)
      const startedSnap = await mem.getSessionOpeningMemory(String(agent.session.id), {
        agentId: 'ghost',
      })
      expect(startedSnap.status).toBe('committed')
      expect(startedSnap.agentId).toBe('lyra')
      expect(startedSnap.coreMarkdown).toContain('沐瑶的专属核心记忆')
    } finally {
      await host.dispose()
    }
  })

  it('UX4-P1-03: re-verifies global memory switch after async cold-session read', async () => {
    const root = makeSandbox('p1-03')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- 关闭后不可泄漏\n', 'utf8')

      const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
      let releaseRead!: () => void
      const readGate = new Promise<void>(resolveGate => {
        releaseRead = resolveGate
      })
      let startedInspect!: () => void
      const inspectEntered = new Promise<void>(resolveEntered => {
        startedInspect = resolveEntered
      })
      ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
        async () => {
          startedInspect()
          await readGate
          const events = [
            {
              seq: 0,
              type: 'system/message',
              data: {
                message: {
                  role: 'system',
                  content: [
                    {
                      type: 'text',
                      text: '<apsis-memory-snapshot>\n### Core Memory\n- 关闭后不可泄漏\n</apsis-memory-snapshot>',
                    },
                  ],
                },
              },
            },
          ]
          return {
            header: { origin: 'foreground' },
            events,
            inheritedEventCount: 0,
            [Symbol.dispose]: () => {},
          } as never
        }

      const pendingSnap = mem.getSessionOpeningMemory('s_race_disable')
      await inspectEntered
      host.setMemoryEnabled(false)
      releaseRead()

      const snap = await pendingSnap
      expect(snap.status).toBe('disabled')
      expect(snap.coreMarkdown).toBe('')
      expect(snap.sharedFacts).toEqual([])
    } finally {
      await host.dispose()
    }
  })

  it('UX4-P2-01: remains strictly read-only without mutating lineage or appending session-mode events', async () => {
    const root = makeSandbox('p2-01')
    const host = await bootMemoryHost(root, { enabled: false })
    try {
      const mem = host.ctx.apsisMemory
      const { agent } = await host.ctx.agents.create({
        sessionId: 's_readonly_query' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await runCompletedTurn(agent, '在记忆关闭期间聊一轮', host.capturedRequests)

      const seqBefore = agent.session.seq
      const lineageBefore = existsSync(mem.topology.sessionLineageFile)
        ? readFileSync(mem.topology.sessionLineageFile, 'utf8')
        : null
      if (lineageBefore !== null) {
        expect(lineageBefore).not.toContain('lastKnownSeq')
        expect(lineageBefore).not.toContain('disabledSeqRanges')
      }

      // Re-enable memory, then run read-only opening memory query before any lifecycle turn
      host.setMemoryEnabled(true)
      const snap = await mem.getSessionOpeningMemory(String(agent.session.id))
      expect(snap.status).toBe('committed')
      expect(agent.session.seq).toBe(seqBefore)
      const lineageAfter = existsSync(mem.topology.sessionLineageFile)
        ? readFileSync(mem.topology.sessionLineageFile, 'utf8')
        : null
      expect(lineageAfter).toBe(lineageBefore)
    } finally {
      await host.dispose()
    }
  })

  it('UX4-P2-02: selects last non-empty system/message in effective surface order identically for live and cold sessions', async () => {
    const root = makeSandbox('p2-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const snapText =
        '<apsis-memory-snapshot>\n### Core Memory\n- 有效尾部非空快照\n</apsis-memory-snapshot>'
      const eventsWithClearedTail = [
        {
          seq: SessionSeq(0),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: { message: { role: 'system', content: [{ type: 'text', text: 'stale' }] } },
        },
        {
          seq: SessionSeq(1),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: { op: 'replace' as const, startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
          sourceEventSeqs: [SessionSeq(0)],
          data: { message: { role: 'system', content: [{ type: 'text', text: snapText }] } },
        },
        {
          seq: SessionSeq(2),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: { message: { role: 'system', content: [] } },
        },
      ]
      const eventsWithNonEmptyOverride = [
        ...eventsWithClearedTail,
        {
          seq: SessionSeq(3),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            message: { role: 'system', content: [{ type: 'text', text: 'Plain override prompt' }] },
          },
        },
      ]

      const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
      ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
        async id => {
          const isOverride = String(id).includes('override')
          const evs = isOverride ? eventsWithNonEmptyOverride : eventsWithClearedTail
          return {
            header: { origin: 'foreground' },
            events: evs,
            inheritedEventCount: 0,
            [Symbol.dispose]: () => {},
          } as never
        }

      // Cold session with surface [3, 2] where tail node 2 is cleared -> picks node 3 CORE
      const clearedTailSnap = await mem.getSessionOpeningMemory('s_cold_cleared_tail')
      expect(clearedTailSnap.status).toBe('committed')
      expect(clearedTailSnap.coreMarkdown).toContain('有效尾部非空快照')

      // Cold session with surface [3, 4] where node 4 is non-empty without memory block -> empty committed (never resurrects node 3)
      const overrideSnap = await mem.getSessionOpeningMemory('s_cold_override_plain')
      expect(overrideSnap.status).toBe('committed')
      expect(overrideSnap.coreMarkdown).toBe('')
      expect(overrideSnap.coreLineCount).toBe(0)
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R2-P1-03: cold setSessionMode(incognito) overrides stale write log during in-flight inspectSession', async () => {
    const root = makeSandbox('r2-p1-03')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- 严禁冷无痕泄漏\n', 'utf8')

      let releaseRead!: () => void
      const readGate = new Promise<void>(resolveGate => {
        releaseRead = resolveGate
      })
      let inspectEnteredResolve!: () => void
      const inspectEntered = new Promise<void>(resolveEntered => {
        inspectEnteredResolve = resolveEntered
      })

      let firstInspectIntercepted = false
      ;(host.ctx.sessionQuery as unknown as { observeSession: (...args: unknown[]) => unknown }).observeSession =
        async () => {
          if (!firstInspectIntercepted) {
            firstInspectIntercepted = true
            inspectEnteredResolve()
            await readGate
          }
          const staleWriteEvents = [
            {
              seq: 0,
              ignorable: true,
              type: 'plugin:apsis-memory/session-mode',
              data: { mode: 'write', reason: 'user' },
            },
          ]
          return {
            header: { origin: 'foreground' },
            events: staleWriteEvents,
            inheritedEventCount: 0,
            [Symbol.dispose]: () => {},
          }
        }

      const pendingSnap = mem.getSessionOpeningMemory('s_cold_race_incog')
      await inspectEntered
      expect(
        (await host.postAction({ action: 'set_session_mode', sessionId: 's_cold_race_incog', mode: 'incognito' })).status,
      ).toBe(200)
      releaseRead()

      const snap = await pendingSnap
      expect(snap.status).toBe('incognito')
      expect(snap.mode).toBe('incognito')
      expect(snap.coreMarkdown).toBe('')
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R2-P1-01: throws instead of downgrading to preview when snapshotEvents() throws inside inspectSession', async () => {
    const root = makeSandbox('r2-p1-01')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- other private\n', 'utf8')

      ;(host.ctx.sessionQuery as unknown as { observeSession: (...args: unknown[]) => unknown }).observeSession =
        async () => ({
          header: { origin: 'foreground' },
          get events() {
            throw new Error('corrupt event buffer')
          },
          inheritedEventCount: 0,
          [Symbol.dispose]: () => {},
        })

      await expect(
        mem.getSessionOpeningMemory('s_snapshot_throws', { agentId: 'other' }),
      ).rejects.toThrow('corrupt event buffer')
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R2-P1-02: blocks preview when lineage has rootUserMessageId and honors plugin:apsis-agent-profile/binding logs', async () => {
    const root = makeSandbox('r2-p1-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- 沐瑶的私密核心\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- 栖桐的私密核心\n', 'utf8')

      // Case A: lineage records `rootUserMessageId` (started session), JSONL missing -> MUST NOT leak preview
      writeFileSync(
        mem.topology.sessionLineageFile,
        JSON.stringify({
          sessions: {
            lost_log_started: {
              sessionId: 'lost_log_started',
              origin: 'foreground',
              rootUserMessageId: 'u_msg_1',
              updatedAt: Date.now(),
            },
          },
        }),
        'utf8',
      )
      ;(host.ctx.sessionQuery as unknown as { observeSession: (...args: unknown[]) => unknown }).observeSession =
        async (id: string) => {
          if (String(id).includes('lost_log_started')) {
            const err = new Error('not found') as Error & { code: string }
            err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
            throw err
          }
          if (String(id).includes('profile_unstarted')) {
            return {
              header: { origin: 'foreground' },
              events: [
                {
                  seq: 0,
                  ignorable: true,
                  type: 'plugin:apsis-agent-profile/binding',
                  data: { agentId: 'celia' },
                },
              ],
              inheritedEventCount: 0,
              [Symbol.dispose]: () => {},
            }
          }
          return {
            header: { origin: 'foreground' },
            events: [
              {
                seq: 0,
                ignorable: true,
                type: 'plugin:apsis-agent-profile/binding',
                data: { agentId: 'celia' },
              },
              {
                seq: 1,
                type: 'system/message',
                data: {
                  message: {
                    role: 'system',
                    content: [
                      {
                        type: 'text',
                        text: '<apsis-memory-snapshot>\n### Core Memory\n- 栖桐已冻结核心\n</apsis-memory-snapshot>',
                      },
                    ],
                  },
                },
              },
            ],
            inheritedEventCount: 0,
            [Symbol.dispose]: () => {},
          }
        }

      const lostSnap = await mem.getSessionOpeningMemory('s_lost_log_started', { agentId: 'celia' })
      expect(lostSnap.status).toBe('committed')
      expect(lostSnap.agentId).toBe('lyra')
      expect(lostSnap.coreMarkdown).toBe('')

      // Case B1: log has ONLY `plugin:apsis-agent-profile/binding` for `celia`, caller asks for `lyra`
      const profileBlankSnap = await mem.getSessionOpeningMemory('s_profile_unstarted', {
        agentId: 'lyra',
      })
      expect(profileBlankSnap.status).toBe('preview')
      expect(profileBlankSnap.agentId).toBe('celia')
      expect(profileBlankSnap.coreMarkdown).toContain('栖桐的私密核心')
      expect(profileBlankSnap.coreMarkdown).not.toContain('沐瑶的私密核心')

      // Case B2: log has ONLY `plugin:apsis-agent-profile/binding` for `celia` + committed snapshot -> tagged `celia`
      const profileCommittedSnap = await mem.getSessionOpeningMemory('s_profile_committed')
      expect(profileCommittedSnap.status).toBe('committed')
      expect(profileCommittedSnap.agentId).toBe('celia')
      expect(profileCommittedSnap.coreMarkdown).toContain('栖桐已冻结核心')
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R2-P2-01: corrupt lineage ledger causes zero rename/meta writes and fails closed without preview', async () => {
    const root = makeSandbox('r2-p2-01')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- 损坏时不泄露\n', 'utf8')

      const govMetaPath = join(dirname(mem.topology.sessionLineageFile), '.governance-meta.json')
      const govMetaBefore = existsSync(govMetaPath) ? readFileSync(govMetaPath, 'utf8') : null
      writeFileSync(mem.topology.sessionLineageFile, '{corrupt json', 'utf8')

      const snap = await mem.getSessionOpeningMemory('s_corrupt_ledger_test', { agentId: 'lyra' })
      expect(snap.status).toBe('committed')
      expect(snap.coreMarkdown).toBe('')
      // Corrupt lineage file was NOT renamed/quarantined and `.governance-meta.json` was NOT mutated
      expect(readFileSync(mem.topology.sessionLineageFile, 'utf8')).toBe('{corrupt json')
      const govMetaAfter = existsSync(govMetaPath) ? readFileSync(govMetaPath, 'utf8') : null
      expect(govMetaAfter).toBe(govMetaBefore)
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R2-P2-02: observeSession fallback folds surface ops and never resurrects replaced CORE', async () => {
    const root = makeSandbox('r2-p2-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const oldSysMsg = createSystemMessage(
        '<apsis-memory-snapshot>\n### Core Memory\n- 旧核心已被清空\n</apsis-memory-snapshot>',
      )
      const emptyReplacementMsg = createSystemMessage('')
      const foldedEvents = [
        {
          seq: SessionSeq(0),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append',
          data: { message: oldSysMsg },
        },
        {
          seq: SessionSeq(1),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: { op: 'replace' as const, startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
          sourceEventSeqs: [SessionSeq(0)],
          data: { message: emptyReplacementMsg },
        },
      ]
      expect(foldSurface(foldedEvents as never).nodes).toEqual([SessionSeq(1)])

      const origQuery = host.ctx.sessionQuery as unknown as Record<string, unknown>
      origQuery.inspectSession = undefined
      origQuery.observeSession = async () => ({
        header: { origin: 'foreground' },
        events: foldedEvents,
        [Symbol.dispose]: () => {},
      })

      const snap = await mem.getSessionOpeningMemory('s_observe_folded')
      expect(snap.status).toBe('committed')
      expect(snap.coreMarkdown).toBe('')
      expect(snap.coreLineCount).toBe(0)
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R3-P1-03: preserves cold incognito across resume, in-flight opening read, Turn 1 system/message, and post-turn read (bare & s_-prefixed IDs)', async () => {
    const root = makeSandbox('r3-p1-03')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R3_INCOGNITO_SECRET_CORE\n', 'utf8')

      for (const sessionId of ['r3_bare_incog', 's_r3_prefixed_incog']) {
        // 1. Create blank session, set write, then close (dispose agent/session)
        const created = await host.ctx.agents.create({
          sessionId: sessionId as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(created.agent.session, 'write')
        await sleep(40)
        await created.dispose()
        await sleep(40)

        // 2. Pause cold `observeSession`
        const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
        let releaseRead!: () => void
        const readGate = new Promise<void>(r => {
          releaseRead = r
        })
        let enteredRead!: () => void
        const enteredPromise = new Promise<void>(r => {
          enteredRead = r
        })
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          async (id, opts) => {
            enteredRead()
            await readGate
            return origObserve(id, opts)
          }

        const pendingOpening = mem.getSessionOpeningMemory(sessionId)
        await enteredPromise

        // Restore original observeSession before resuming/querying again
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve

        // 3. Switch cold session to incognito, verify cold query returns incognito + empty CORE
        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId, mode: 'incognito' })).status,
        ).toBe(200)
        const coldCheck = await mem.getSessionOpeningMemory(sessionId)
        expect(coldCheck.status).toBe('incognito')
        expect(coldCheck.mode).toBe('incognito')
        expect(coldCheck.coreMarkdown).toBe('')

        // 4. Resume session BEFORE releasing the paused cold read
        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sessionId as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(40)

        // 5. Release paused cold read -> MUST still return incognito with empty CORE
        releaseRead()
        const resumedRead = await pendingOpening
        expect(resumedRead.status).toBe('incognito')
        expect(resumedRead.mode).toBe('incognito')
        expect(resumedRead.coreMarkdown).toBe('')

        // 6. Send Turn 1 user message -> real `system/message` & LLM request MUST NOT contain CORE
        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, '无痕首轮验证', host.capturedRequests)

        const sysText = resumed.agent.session
          .snapshotEvents()
          .filter(ev => ev.type === 'system/message')
          .map(ev => JSON.stringify(ev.data))
          .join('\n')
        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sysText).not.toContain('R3_INCOGNITO_SECRET_CORE')
        expect(sysText).not.toContain('<apsis-memory-snapshot>')
        expect(sentPayload).not.toContain('R3_INCOGNITO_SECRET_CORE')
        expect(sentPayload).not.toContain('<apsis-memory-snapshot>')

        // 7. Post-turn read -> still incognito with empty CORE
        const afterTurn = await mem.getSessionOpeningMemory(sessionId)
        expect(afterTurn.status).toBe('incognito')
        expect(afterTurn.mode).toBe('incognito')
        expect(afterTurn.coreMarkdown).toBe('')

        await resumed.dispose()
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R3-P1-02: aligns preview, resume, Turn 1 prompt injection, and post-turn read for profile-only binding and conflicting bindings', async () => {
    const root = makeSandbox('r3-p1-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R3_LYRA_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R3_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R3_OTHER_CORE\n', 'utf8')

      // Scenario A: only `plugin:apsis-agent-profile/binding` = `celia`
      {
        const sid = 's_r3_profile_only_celia'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await sleep(40)
        await created.dispose()
        await sleep(40)

        // Stage 1: Cold opening preview -> celia + R3_CELIA_CORE
        const preview = await mem.getSessionOpeningMemory(sid)
        expect(preview.status).toBe('preview')
        expect(preview.agentId).toBe('celia')
        expect(preview.coreMarkdown).toContain('R3_CELIA_CORE')
        expect(preview.coreMarkdown).not.toContain('R3_LYRA_CORE')

        // Stage 2 & 3: Resume & Turn 1 real injection -> injects R3_CELIA_CORE (NOT R3_LYRA_CORE)
        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        const reqBeforeA = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, 'profile 绑定首轮验证', host.capturedRequests)

        const sysText = resumed.agent.session
          .snapshotEvents()
          .filter(ev => ev.type === 'system/message')
          .map(ev => JSON.stringify(ev.data))
          .join('\n')
        const sentPayloadA = JSON.stringify(host.capturedRequests.slice(reqBeforeA))
        expect(sysText).toContain('R3_CELIA_CORE')
        expect(sysText).not.toContain('R3_LYRA_CORE')
        expect(sentPayloadA).toContain('R3_CELIA_CORE')
        expect(sentPayloadA).not.toContain('R3_LYRA_CORE')

        // Stage 4: Post-turn read -> committed, agentId=celia, R3_CELIA_CORE
        const postTurn = await mem.getSessionOpeningMemory(sid)
        expect(postTurn.status).toBe('committed')
        expect(postTurn.agentId).toBe('celia')
        expect(postTurn.coreMarkdown).toContain('R3_CELIA_CORE')
        expect(postTurn.coreMarkdown).not.toContain('R3_LYRA_CORE')

        await resumed.dispose()
      }

      // Scenario B: conflicting `plugin:apsis-memory/agent-binding` = `other` vs `plugin:apsis-agent-profile/binding` = `celia`
      {
        const sid = 's_r3_conflict_other_celia'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-memory/agent-binding', {
          agentId: 'other',
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await sleep(40)
        await created.dispose()
        await sleep(40)

        // Stage 1: Cold opening preview -> fail closed (empty committed, no mismatched agentId)
        const preview = await mem.getSessionOpeningMemory(sid)
        expect(preview.status).toBe('committed')
        expect(preview.agentId).toBe('')
        expect(preview.coreMarkdown).toBe('')

        // Stage 2 & 3: Resume & Turn 1 real injection -> injects NO private CORE
        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        const reqBeforeB = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, '冲突绑定首轮验证', host.capturedRequests)

        const sysText = resumed.agent.session
          .snapshotEvents()
          .filter(ev => ev.type === 'system/message')
          .map(ev => JSON.stringify(ev.data))
          .join('\n')
        const sentPayloadB = JSON.stringify(host.capturedRequests.slice(reqBeforeB))
        expect(sysText).not.toContain('R3_OTHER_CORE')
        expect(sysText).not.toContain('R3_CELIA_CORE')
        expect(sysText).not.toContain('R3_LYRA_CORE')
        expect(sentPayloadB).not.toContain('R3_OTHER_CORE')
        expect(sentPayloadB).not.toContain('R3_CELIA_CORE')
        expect(sentPayloadB).not.toContain('R3_LYRA_CORE')

        // Stage 4: Post-turn read -> still fail closed (empty committed, agentId='')
        const postTurn = await mem.getSessionOpeningMemory(sid)
        expect(postTurn.status).toBe('committed')
        expect(postTurn.agentId).toBe('')
        expect(postTurn.coreMarkdown).toBe('')

        await resumed.dispose()
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R3-P2-01: stays fail-closed after getSnapshot quarantines corrupt lineage and rejects malformed entry shapes', async () => {
    const root = makeSandbox('r3-p2-01')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R3_QUARANTINE_GUARD\n', 'utf8')

      // Part 1: Valid JSON with invalid entry shape (`"session-test": "oops"`) -> zero writes, no preview
      writeFileSync(
        mem.topology.sessionLineageFile,
        JSON.stringify({ sessions: { 'session-test': 'oops' } }),
        'utf8',
      )
      const badShapeSnap = await mem.getSessionOpeningMemory('session-test', { agentId: 'lyra' })
      expect(badShapeSnap.status).toBe('committed')
      expect(badShapeSnap.coreMarkdown).toBe('')
      expect(readFileSync(mem.topology.sessionLineageFile, 'utf8')).toContain('"oops"')

      // Part 2: Corrupt JSON -> normal `mem.getSnapshot()` quarantines file and sets `lineageQuarantinedNeedsRebuild: true` -> still NO preview!
      writeFileSync(mem.topology.sessionLineageFile, '{broken', 'utf8')
      const beforeQuarantine = await mem.getSessionOpeningMemory('s_missing_incog', { agentId: 'lyra' })
      expect(beforeQuarantine.status).toBe('committed')
      expect(beforeQuarantine.coreMarkdown).toBe('')

      mem.getSnapshot()
      expect(existsSync(mem.topology.sessionLineageFile)).toBe(false)

      const afterQuarantine = await mem.getSessionOpeningMemory('s_missing_incog', { agentId: 'lyra' })
      expect(afterQuarantine.status).toBe('committed')
      expect(afterQuarantine.coreMarkdown).toBe('')
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R3-P2-02: observeSession fallback passes ctx.sessions.messageProjections to foldSurface so projected events preserve CORE', async () => {
    const root = makeSandbox('r3-p2-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const disposeProjection = host.ctx.sessions.registerMessageProjection({
        type: 'image/offload' as never,
        project: () => new Map(),
      })
      try {
        const sysMsg = createSystemMessage(
          '<apsis-memory-snapshot>\n### Core Memory\n- R3_PROJECTED_CORE\n</apsis-memory-snapshot>',
        )
        const userMsg = makeUserMsg('with image')
        const eventsWithProjection = [
          {
            seq: SessionSeq(0),
            time: Date.now(),
            type: 'system/message',
            surfaceOp: 'append',
            data: { message: sysMsg },
          },
          {
            seq: SessionSeq(1),
            time: Date.now(),
            type: 'user/message',
            surfaceOp: 'append',
            data: { message: userMsg },
          },
          {
            seq: SessionSeq(2),
            time: Date.now(),
            type: 'image/offload',
            data: { targetSeq: SessionSeq(1) },
          },
        ]

        // Bare foldSurface without projections throws; with `ctx.sessions.messageProjections` it succeeds!
        expect(() => foldSurface(eventsWithProjection as never)).toThrow()
        expect(
          foldSurface(eventsWithProjection as never, host.ctx.sessions.messageProjections).nodes,
        ).toEqual([SessionSeq(0), SessionSeq(1)])

        const origQuery = host.ctx.sessionQuery as unknown as Record<string, unknown>
        origQuery.inspectSession = undefined
        origQuery.observeSession = async () => ({
          header: { origin: 'foreground' },
          events: eventsWithProjection,
          [Symbol.dispose]: () => {},
        })

        const snap = await mem.getSessionOpeningMemory('s_observe_projection')
        expect(snap.status).toBe('committed')
        expect(snap.coreMarkdown).toContain('R3_PROJECTED_CORE')
      } finally {
        await disposeProjection()
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R4-P1-02: isolates private recall, handoff catch-up, and tools under ownership conflict, honors cold rebind, and prevents cache shadowing', async () => {
    const root = makeSandbox('r4-p1-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')

      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R4_LYRA_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R4_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R4_OTHER_CORE\n', 'utf8')

      const fillerLines = [
        '- 日常饮食偏好：早上喜欢喝温热的美式咖啡 <!-- id:m_f1000001 since:2026-12-20 src:manual -->',
        '- 桌面快捷键设置：截图呼出绑定在 Alt+Shift+S <!-- id:m_f1000002 since:2026-12-20 src:manual -->',
        '- 周末休息习惯：下雨天喜欢听白噪音看书 <!-- id:m_f1000003 since:2026-12-20 src:manual -->',
        '- 键盘轴体偏好：平时打字偏爱轻压力线性轴 <!-- id:m_f1000004 since:2026-12-20 src:manual -->',
      ]
      writeFileSync(
        lyraPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillerLines,
          '- 折光棱镜方案对应 LYRA_RECALL_SECRET <!-- id:m_a1100001 since:2026-12-20 src:manual -->',
        ].join('\n') + '\n',
        'utf8',
      )
      writeFileSync(
        celiaPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillerLines,
          '- 折光棱镜方案对应 CELIA_RECALL_SECRET <!-- id:m_c1a10001 since:2026-12-20 src:manual -->',
        ].join('\n') + '\n',
        'utf8',
      )
      writeFileSync(
        otherPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillerLines,
          '- 折光棱镜方案对应 OTHER_RECALL_SECRET <!-- id:m_07be0001 since:2026-12-20 src:manual -->',
        ].join('\n') + '\n',
        'utf8',
      )

      await mem.reconcileAgentIndex('lyra')
      await mem.reconcileAgentIndex('celia')
      await mem.reconcileAgentIndex('other')

      const searchTool = host.ctx.tools.get('memory_search')!
      const originTool = host.ctx.tools.get('memory_read_origin')!
      const rememberTool = host.ctx.tools.get('memory_remember')!

      // Part 1: Profile-only `celia` receives BOTH `celia` CORE AND `celia` private recall (zero `lyra` leak)
      {
        const sid = 's_r4_profile_recall_celia'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, '帮我查一下折光棱镜方案的设定', host.capturedRequests)

        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sentPayload).toContain('R4_CELIA_CORE')
        expect(sentPayload).toContain('CELIA_RECALL_SECRET')
        expect(sentPayload).not.toContain('R4_LYRA_CORE')
        expect(sentPayload).not.toContain('LYRA_RECALL_SECRET')
        await resumed.dispose()
      }

      // Part 2: Conflicted `memory=other` vs `profile=celia` blocks CORE, auto-recall, memory tools, and handoff catch-up
      {
        const sid = 's_r4_conflict_full_isolation'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-memory/agent-binding', {
          agentId: 'other',
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(
          resumed.agent,
          '帮我查一下折光棱镜方案以及 CONFLICTED_SESSION_PRIVATE_PHRASE_99',
          host.capturedRequests,
        )

        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sentPayload).not.toContain('R4_LYRA_CORE')
        expect(sentPayload).not.toContain('R4_CELIA_CORE')
        expect(sentPayload).not.toContain('R4_OTHER_CORE')
        expect(sentPayload).not.toContain('LYRA_RECALL_SECRET')
        expect(sentPayload).not.toContain('CELIA_RECALL_SECRET')
        expect(sentPayload).not.toContain('OTHER_RECALL_SECRET')

        const searchRes = (await searchTool.execute(
          { query: '折光棱镜方案' },
          { agent: resumed.agent } as never,
        )) as { blockedByMode?: string; hits?: unknown[] }
        expect(searchRes.blockedByMode).toBe('ownership_conflict')
        expect(searchRes.hits).toEqual([])

        const originRes = (await originTool.execute(
          { itemId: 'm_a1100001' },
          { agent: resumed.agent } as never,
        )) as { found?: boolean; blockedByMode?: string }
        expect(originRes.found).toBe(false)
        expect(originRes.blockedByMode).toBe('ownership_conflict')

        const rememberRes = (await rememberTool.execute(
          { text: '不应写入默认伙伴记忆', category: 'facts_and_prefs' },
          { agent: resumed.agent } as never,
        )) as { saved?: boolean; blockedByMode?: string }
        expect(rememberRes.saved).toBe(false)
        expect(rememberRes.blockedByMode).toBe('agent_mismatch')

        // Keep conflicted session open while another `lyra` session triggers stale handoff catch-up
        const normalLyra = await host.ctx.agents.create({
          sessionId: 's_r4_trigger_catchup' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(normalLyra.agent, '触发一次沐瑶会话衔接扫描', host.capturedRequests)
        await sleep(60)

        await resumed.dispose()
        await normalLyra.dispose()
        await sleep(60)

        for (const p of [lyraPaths.handoffFile, celiaPaths.handoffFile, otherPaths.handoffFile]) {
          const content = existsSync(p) ? readFileSync(p, 'utf8') : ''
          expect(content).not.toContain('CONFLICTED_SESSION_PRIVATE_PHRASE_99')
        }
      }

      // Part 3: Cold rebinding (`other -> celia`) for both bare & `s_`-prefixed blank sessions
      for (const sid of ['r4_cold_rebind_bare', 's_r4_cold_rebind_prefixed']) {
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.bindSessionToAgent(created.agent.session, 'other')
        // Warm opening preview/prompt state before close so `cleanupDisposedSession` normalization is also exercised
        const preCloseSnap = await mem.getSessionOpeningMemory(sid)
        expect(preCloseSnap.agentId).toBe('other')
        expect(preCloseSnap.coreMarkdown).toContain('R4_OTHER_CORE')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(200)
        const coldReboundPreview = await mem.getSessionOpeningMemory(sid)
        expect(coldReboundPreview.status).toBe('preview')
        expect(coldReboundPreview.agentId).toBe('celia')
        expect(coldReboundPreview.coreMarkdown).toContain('R4_CELIA_CORE')
        expect(coldReboundPreview.coreMarkdown).not.toContain('R4_OTHER_CORE')

        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, '核对折光棱镜方案的冷重绑结果', host.capturedRequests)

        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sentPayload).toContain('R4_CELIA_CORE')
        expect(sentPayload).toContain('CELIA_RECALL_SECRET')
        expect(sentPayload).not.toContain('R4_OTHER_CORE')
        expect(sentPayload).not.toContain('OTHER_RECALL_SECRET')

        const postSnap = await mem.getSessionOpeningMemory(sid)
        expect(postSnap.status).toBe('committed')
        expect(postSnap.agentId).toBe('celia')
        expect(postSnap.coreMarkdown).toContain('R4_CELIA_CORE')

        const lineage = JSON.parse(readFileSync(mem.topology.sessionLineageFile, 'utf8')) as {
          sessions?: Record<string, { agentId?: string; pendingAgentSyncToLog?: boolean }>
        }
        const cleanKey = sid.replace(/^s_/, '')
        expect(lineage.sessions?.[cleanKey]?.agentId).toBe('celia')
        expect(lineage.sessions?.[cleanKey]?.pendingAgentSyncToLog).toBe(false)

        await resumed.dispose()
      }

      // Part 4: Hot cache must NOT shadow a later conflicting `plugin:apsis-memory/agent-binding`
      {
        const sid = 's_r4_no_cache_shadow'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        // Warm resolveAgentIdForSession on profile-only session (must NOT cache into memory-binding map)
        expect(mem.resolveAgentIdForSession(created.agent.session)).toBe('celia')

        // Now append conflicting memory binding -> conflict MUST be caught immediately
        appendPluginRecord(created.agent.session, 'plugin:apsis-memory/agent-binding', {
          agentId: 'other',
        })
        const snap = await mem.getSessionOpeningMemory(sid)
        expect(snap.status).toBe('committed')
        expect(snap.agentId).toBe('')
        expect(snap.coreMarkdown).toBe('')

        const searchRes = (await searchTool.execute(
          { query: '折光棱镜方案' },
          { agent: created.agent } as never,
        )) as { blockedByMode?: string; hits?: unknown[] }
        expect(searchRes.blockedByMode).toBe('ownership_conflict')
        expect(searchRes.hits).toEqual([])
        await created.dispose()
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R4-P1-03: enforces permanent cold lock on started sessions, preserves pending sync across rolled-back resume, and honors blank cold incognito->write', async () => {
    const root = makeSandbox('r4-p1-03')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R4_LOCK_LYRA_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R4_LOCK_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R4_LOCK_OTHER_CORE\n', 'utf8')

      // Part 1: Started bare & `s_`-prefixed sessions reject cold `setSessionMode` and `bindSessionToAgent` permanently
      for (const sid of ['r4_started_readonly_bare', 's_r4_started_write_prefixed']) {
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        if (sid === 'r4_started_readonly_bare') {
          mem.setSessionMode(created.agent.session, 'readonly')
        }
        await runCompletedTurn(created.agent, '已开聊永久锁验证', host.capturedRequests)

        const cleanKey = sid.replace(/^s_/, '')
        const lineage = JSON.parse(readFileSync(mem.topology.sessionLineageFile, 'utf8')) as {
          sessions?: Record<string, { rootUserMessageId?: string }>
        }
        expect(typeof lineage.sessions?.[cleanKey]?.rootUserMessageId).toBe('string')

        await created.dispose()
        await sleep(30)

        expect(() => mem.setSessionMode(sid, 'incognito')).toThrow(SessionModeLockedError)
        expect(() => mem.setSessionMode(sid, 'write')).toThrow(SessionModeLockedError)
        expect(() => mem.bindSessionToAgent(sid, 'celia')).toThrow(SessionModeLockedError)
      }

      // Part 2: Rolled-back `session/created` MUST NOT clear `pendingModeSyncToLog` / `pendingAgentSyncToLog`
      {
        const sid = 's_r4_rollback_retry'
        const cleanKey = sid.replace(/^s_/, '')
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(created.agent.session, 'write')
        mem.bindSessionToAgent(created.agent.session, 'other')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        // Cold switch `write -> readonly` AND `other -> celia`
        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId: sid, mode: 'readonly' })).status,
        ).toBe(200)
        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(200)

        const disposeBoom = host.ctx.on('session/created', session => {
          if (String(session.id) === sid) {
            throw new Error('simulated session/created listener rollback')
          }
        })
        let failedFirstResume = false
        try {
          await host.ctx.agents.resume({
            resumeSessionId: sid as never,
            agentOptions: { provider: 'mock', model: 'm' },
          } as never)
        } catch {
          failedFirstResume = true
        } finally {
          disposeBoom()
        }
        await sleep(40)
        expect(failedFirstResume).toBe(true)

        // Both pending flags MUST survive the rolled-back resume!
        const lineageAfterRollback = JSON.parse(
          readFileSync(mem.topology.sessionLineageFile, 'utf8'),
        ) as {
          sessions?: Record<
            string,
            {
              mode?: string
              agentId?: string
              pendingModeSyncToLog?: boolean
              pendingAgentSyncToLog?: boolean
            }
          >
        }
        expect(lineageAfterRollback.sessions?.[cleanKey]?.mode).toBe('readonly')
        expect(lineageAfterRollback.sessions?.[cleanKey]?.agentId).toBe('celia')
        expect(lineageAfterRollback.sessions?.[cleanKey]?.pendingModeSyncToLog).toBe(true)
        expect(lineageAfterRollback.sessions?.[cleanKey]?.pendingAgentSyncToLog).toBe(true)

        // Second resume succeeds, commits both records to the real log, clears pending flags, and runs Turn 1 in readonly + celia!
        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(40)

        const lineageAfterRetry = JSON.parse(
          readFileSync(mem.topology.sessionLineageFile, 'utf8'),
        ) as {
          sessions?: Record<
            string,
            {
              mode?: string
              agentId?: string
              pendingModeSyncToLog?: boolean
              pendingAgentSyncToLog?: boolean
            }
          >
        }
        expect(lineageAfterRetry.sessions?.[cleanKey]?.pendingModeSyncToLog).toBe(false)
        expect(lineageAfterRetry.sessions?.[cleanKey]?.pendingAgentSyncToLog).toBe(false)

        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, 'READONLY_RETRY_NO_HANDOFF_99', host.capturedRequests)
        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sentPayload).toContain('R4_LOCK_CELIA_CORE')
        expect(sentPayload).not.toContain('R4_LOCK_OTHER_CORE')

        const postSnap = await mem.getSessionOpeningMemory(sid)
        expect(postSnap.status).toBe('committed')
        expect(postSnap.mode).toBe('readonly')
        expect(postSnap.agentId).toBe('celia')

        await resumed.dispose()
        await sleep(40)
        const celiaHandoff = existsSync(celiaPaths.handoffFile)
          ? readFileSync(celiaPaths.handoffFile, 'utf8')
          : ''
        expect(celiaHandoff).not.toContain('READONLY_RETRY_NO_HANDOFF_99')
      }

      // Part 3: Blank cold `incognito -> write` stays consistent across preview, resume, Turn 1, and post-turn read
      {
        const sid = 's_r4_blank_incog_to_write'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(created.agent.session, 'incognito')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId: sid, mode: 'write' })).status,
        ).toBe(200)
        const coldPreview = await mem.getSessionOpeningMemory(sid)
        expect(coldPreview.status).toBe('preview')
        expect(coldPreview.mode).toBe('write')
        expect(coldPreview.coreMarkdown).toContain('R4_LOCK_LYRA_CORE')

        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)

        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, '空白无痕切回写入首轮验证', host.capturedRequests)
        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sentPayload).toContain('R4_LOCK_LYRA_CORE')

        const postSnap = await mem.getSessionOpeningMemory(sid)
        expect(postSnap.status).toBe('committed')
        expect(postSnap.mode).toBe('write')
        expect(postSnap.coreMarkdown).toContain('R4_LOCK_LYRA_CORE')

        await resumed.dispose()
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R4-P2-01: rejects malformed governance meta types and invalid lineage agentId slugs without mutating disk', async () => {
    const root = makeSandbox('r4-p2-01')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R4_SEMANTIC_GUARD_SECRET\n', 'utf8')

      const govMetaPath = join(dirname(mem.topology.sessionLineageFile), '.governance-meta.json')

      // 1. Malformed `.governance-meta.json` semantic field types must fail closed with zero disk writes
      for (const rawBadGov of [
        JSON.stringify({ lineageQuarantinedNeedsRebuild: 'true' }),
        JSON.stringify({ lineageQuarantinedNeedsRebuild: 1 }),
        JSON.stringify({ firstEnabledAt: 'not-a-timestamp' }),
        JSON.stringify({ disabledTimeIntervals: 'not-an-array' }),
      ]) {
        writeFileSync(govMetaPath, rawBadGov, 'utf8')
        const snap = await mem.getSessionOpeningMemory('s_bad_gov_meta', { agentId: 'lyra' })
        expect(snap.status).toBe('committed')
        expect(snap.coreMarkdown).toBe('')
        expect(readFileSync(govMetaPath, 'utf8')).toBe(rawBadGov)
      }

      // 2. Restore valid `.governance-meta.json`, then write invalid `agentId` slug in `.session-lineage.json`
      writeFileSync(govMetaPath, JSON.stringify({ firstEnabledAt: Date.now() }), 'utf8')
      const badSlugLineage = JSON.stringify({
        sessions: {
          bad_slug_sess: {
            agentId: 'Bad Agent',
            updatedAt: Date.now(),
          },
        },
      })
      writeFileSync(mem.topology.sessionLineageFile, badSlugLineage, 'utf8')

      const badSlugSnap = await mem.getSessionOpeningMemory('s_bad_slug_sess', { agentId: 'lyra' })
      expect(badSlugSnap.status).toBe('committed')
      expect(badSlugSnap.coreMarkdown).toBe('')
      expect(readFileSync(mem.topology.sessionLineageFile, 'utf8')).toBe(badSlugLineage)
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R5-P1-01: preserves pre-boot malformed .governance-meta.json without overwriting disabled intervals, blocks historical import, and tolerates bad interval elements', async () => {
    // Case A: Pre-boot `.governance-meta.json` with valid `disabledTimeIntervals` + bad `lineageQuarantinedNeedsRebuild: "true"`
    // and a historical session inside that interval WITHOUT any `disabled-window` event record
    {
      const root = makeSandbox('r5-p1-01-a')
      const host1 = await bootMemoryHost(root, { withoutMemory: true })
      let turnTimeBefore = Date.now()
      let turnTimeAfter = Date.now()
      try {
        turnTimeBefore = Date.now() - 5_000
        const created = await host1.ctx.agents.create({
          sessionId: 's_r5_disabled_hist' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(created.agent, '停用区间内绝不可进入整理模型的私密内容', host1.capturedRequests)
        turnTimeAfter = Date.now() + 5_000
        await created.dispose()
      } finally {
        await host1.dispose()
      }

      const memDir = join(root, 'memory')
      mkdirSync(memDir, { recursive: true })
      const govMetaPath = join(memDir, '.governance-meta.json')
      const rawMalformed = JSON.stringify({
        firstEnabledAt: turnTimeAfter + 60_000,
        disabledTimeIntervals: [[turnTimeBefore, turnTimeAfter]],
        lineageQuarantinedNeedsRebuild: 'true',
      })
      writeFileSync(govMetaPath, rawMalformed, 'utf8')

      const host2 = await bootMemoryHost(root, { enabled: true })
      try {
        // Boot MUST NOT overwrite the malformed `.governance-meta.json`
        expect(readFileSync(govMetaPath, 'utf8')).toBe(rawMalformed)
        const preview = await host2.ctx.apsisMemory.previewHistoricalSessions({ agentId: 'lyra' })
        expect(preview.sessionCount).toBe(0)
        await expect(
          host2.ctx.apsisMemory.consolidateHistoricalSessions({ agentId: 'lyra' }),
        ).rejects.toThrow(/malformed/u)
        expect(host2.capturedRequests).toHaveLength(0)
      } finally {
        await host2.dispose()
      }
    }

    // Case B: Valid `lineageQuarantinedNeedsRebuild: true` + bad `firstEnabledAt` survives boot and blocks preview
    {
      const root = makeSandbox('r5-p1-01-b')
      const memDir = join(root, 'memory')
      mkdirSync(join(memDir, 'agents', 'lyra'), { recursive: true })
      writeFileSync(
        join(memDir, 'agents', 'lyra', 'CORE.md'),
        '# Core Memory Snapshot\n- R5_CORRUPT_BOOT_SECRET\n',
        'utf8',
      )
      const govMetaPath = join(memDir, '.governance-meta.json')
      const rawBadFirstEnabled = JSON.stringify({
        lineageQuarantinedNeedsRebuild: true,
        firstEnabledAt: 'bad-timestamp',
      })
      writeFileSync(govMetaPath, rawBadFirstEnabled, 'utf8')

      const host = await bootMemoryHost(root, { enabled: true })
      try {
        expect(readFileSync(govMetaPath, 'utf8')).toBe(rawBadFirstEnabled)
        const snap = await host.ctx.apsisMemory.getSessionOpeningMemory('s_r5_corrupt_b', {
          agentId: 'lyra',
        })
        expect(snap.status).toBe('committed')
        expect(snap.coreMarkdown).toBe('')
      } finally {
        await host.dispose()
      }
    }

    // Case C: `disabledTimeIntervals: [null]` does not crash boot and blocks preview
    {
      const root = makeSandbox('r5-p1-01-c')
      const memDir = join(root, 'memory')
      mkdirSync(join(memDir, 'agents', 'lyra'), { recursive: true })
      writeFileSync(
        join(memDir, 'agents', 'lyra', 'CORE.md'),
        '# Core Memory Snapshot\n- R5_NULL_INTERVAL_SECRET\n',
        'utf8',
      )
      const govMetaPath = join(memDir, '.governance-meta.json')
      const rawNullPair = JSON.stringify({ disabledTimeIntervals: [null] })
      writeFileSync(govMetaPath, rawNullPair, 'utf8')

      const host = await bootMemoryHost(root, { enabled: true })
      try {
        expect(readFileSync(govMetaPath, 'utf8')).toBe(rawNullPair)
        const snap = await host.ctx.apsisMemory.getSessionOpeningMemory('s_r5_null_pair', {
          agentId: 'lyra',
        })
        expect(snap.status).toBe('committed')
        expect(snap.coreMarkdown).toBe('')
      } finally {
        await host.dispose()
      }
    }
  })

  it('UX4-R5-P1-02 & P1-03: routes cold profile-only rememberItem to profile owner and blocks live/cold ownership conflicts across all session entrypoints', async () => {
    const root = makeSandbox('r5-p1-02-03')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R5_LYRA_CORE <!-- pinned -->\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R5_CELIA_CORE <!-- pinned -->\n', 'utf8')

      const fillers = [
        '- 日常习惯一：清晨喜欢温热美式 <!-- id:m_f5000001 since:2026-12-20 src:manual -->',
        '- 日常习惯二：快捷键固定 Alt+Shift+S <!-- id:m_f5000002 since:2026-12-20 src:manual -->',
        '- 日常习惯三：下雨天喜欢听白噪音 <!-- id:m_f5000003 since:2026-12-20 src:manual -->',
        '- 日常习惯四：键盘偏爱轻压力线性轴 <!-- id:m_f5000004 since:2026-12-20 src:manual -->',
      ]
      writeFileSync(
        lyraPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillers,
          '- 折光棱镜归属 LYRA_PRIVATE_FACT_R5 <!-- id:m_5a000001 since:2026-12-20 src:manual -->',
        ].join('\n') + '\n',
        'utf8',
      )
      await mem.reconcileAgentIndex('lyra')

      // Part A: Cold profile-only blank session (`bare` & `s_`) -> rememberItem writes into `agents/celia/`, zero conflict after resume
      for (const sid of ['r5_cold_profile_bare', 's_r5_cold_profile_prefixed']) {
        writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R5_CELIA_CORE\n', 'utf8')
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const resumedOnce = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        await resumedOnce.dispose()
        await sleep(30)

        const coldPreview = await mem.getSessionOpeningMemory(sid)
        expect(coldPreview.agentId).toBe('celia')
        expect(coldPreview.coreMarkdown).toContain('R5_CELIA_CORE')

        const rem = await mem.rememberItem({
          sessionId: sid,
          text: `冷态 profile 专属记录_${sid}`,
          category: 'facts_and_prefs',
        })
        expect(rem.saved).toBe(true)
        expect(readFileSync(celiaPaths.itemFiles.facts_and_prefs, 'utf8')).toContain(
          `冷态 profile 专属记录_${sid}`,
        )
        expect(readFileSync(lyraPaths.itemFiles.facts_and_prefs, 'utf8')).not.toContain(
          `冷态 profile 专属记录_${sid}`,
        )

        const resumedTwice = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        const snapAfterResume = await mem.getSessionOpeningMemory(sid)
        expect(snapAfterResume.status).toBe('preview')
        expect(snapAfterResume.agentId).toBe('celia')
        expect(snapAfterResume.coreMarkdown).toContain(`冷态 profile 专属记录_${sid}`)
        await resumedTwice.dispose()
      }

      // Part B: Live AND cold conflicted session (`memory=other` + `profile=celia`) blocked across ALL official session APIs
      {
        const sid = 's_r5_conflict_all_apis'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-memory/agent-binding', {
          agentId: 'other',
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await runCompletedTurn(created.agent, '冲突会话全入口检查', host.capturedRequests)

        // Live checks
        await expect(mem.searchMemory({ sessionId: sid, query: '折光棱镜' })).rejects.toThrow(
          /conflicting agent ownership/u,
        )
        const liveQn = await host.postAction({
          action: 'add_quick_note',
          sessionId: sid,
          text: '不应写入沐瑶速记',
        })
        expect(liveQn.status).toBe(403)
        const liveList = await host.postAction({
          action: 'list_session_items',
          sessionId: sid,
        })
        expect(liveList.status).toBe(403)
        const liveForget = await host.postAction({
          action: 'forget_item',
          sessionId: sid,
          itemId: 'm_5a000001',
        })
        expect(liveForget.status).toBe(403)

        // Dispose -> Cold checks
        await created.dispose()
        await sleep(30)

        const coldRem = await mem.rememberItem({
          sessionId: sid,
          text: '冷态冲突绝不可写入默认分区',
        })
        expect(coldRem.saved).toBe(false)
        expect(coldRem.blockedByMode).toBe('agent_mismatch')

        await expect(mem.searchMemory({ sessionId: sid, query: '折光棱镜' })).rejects.toThrow(
          /conflicting agent ownership/u,
        )
        const coldQn = await host.postAction({
          action: 'add_quick_note',
          sessionId: sid,
          text: '冷态冲突速记拦截',
        })
        expect(coldQn.status).toBe(403)
        const coldList = await host.postAction({
          action: 'list_session_items',
          sessionId: sid,
        })
        expect(coldList.status).toBe(403)
        const coldForget = await host.postAction({
          action: 'forget_item',
          sessionId: sid,
          itemId: 'm_5a000001',
        })
        expect(coldForget.status).toBe(403)

        // Standalone non-session memory search continues working normally
        const standalone = await mem.searchMemory({
          agentId: 'lyra',
          query: '折光棱镜',
          bypassGreetingShortCircuit: true,
        })
        expect(standalone.hits.some(h => h.textPreview.includes('LYRA_PRIVATE_FACT_R5'))).toBe(true)
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R5-P1-04 & P1-05: Dreaming cold scan preserves cold rebind/mode and s_-prefixed lineage, and cold locks stay 409 after Dreaming, rebuild, and memory-off start', async () => {
    const root = makeSandbox('r5-p1-04-05')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R5_LOCK_LYRA_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R5_LOCK_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R5_LOCK_OTHER_CORE\n', 'utf8')

      // Part A: Cold rebind survives `run_dreaming` for BOTH bare and `s_`-prefixed IDs
      for (const sid of ['r5_dream_rebind_bare', 's_r5_dream_rebind_prefixed']) {
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(created.agent.session, 'write')
        mem.bindSessionToAgent(created.agent.session, 'other')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const rebindRes = await host.postAction({
          action: 'bind_session_agent',
          sessionId: sid,
          agentId: 'celia',
        })
        expect(rebindRes.status).toBe(200)

        const dreamRes = await host.postAction({ action: 'run_dreaming', agentId: 'celia' })
        expect(dreamRes.status).toBe(200)

        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, 'Dreaming 后冷重绑验证', host.capturedRequests)
        const payload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(payload).toContain('R5_LOCK_CELIA_CORE')
        expect(payload).not.toContain('R5_LOCK_OTHER_CORE')
        await resumed.dispose()
      }

      // Part B: Blank `s_` cold `incognito -> write` survives `run_dreaming`
      {
        const sid = 's_r5_dream_incog_write'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(created.agent.session, 'incognito')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const switchRes = await host.postAction({
          action: 'set_session_mode',
          sessionId: sid,
          mode: 'write',
        })
        expect(switchRes.status).toBe(200)

        await host.postAction({ action: 'run_dreaming', agentId: 'lyra' })

        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(resumed.agent, 'Dreaming 后空白切回写入验证', host.capturedRequests)
        const payload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(payload).toContain('R5_LOCK_LYRA_CORE')
        await resumed.dispose()
      }

      // Part C1 & C2: Started `s_`-prefixed session stays 409 after Dreaming AND after corrupt lineage quarantine + rebuild
      {
        const sid = 's_r5_started_rebuild_lock'
        const cleanKey = sid.replace(/^s_/, '')
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(created.agent, '重建永久冷锁测试', host.capturedRequests)
        await created.dispose()
        await sleep(30)

        await host.postAction({ action: 'run_dreaming', agentId: 'lyra' })
        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(409)
        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId: sid, mode: 'incognito' })).status,
        ).toBe(409)

        // Corrupt `.session-lineage.json`, quarantine via `getSnapshot()`, rebuild via `run_dreaming`
        writeFileSync(mem.topology.sessionLineageFile, '{corrupt', 'utf8')
        mem.getSnapshot()
        await host.postAction({ action: 'run_dreaming', agentId: 'lyra' })

        const rebuiltLedger = JSON.parse(readFileSync(mem.topology.sessionLineageFile, 'utf8')) as {
          sessions?: Record<string, { rootUserMessageId?: string }>
        }
        expect(rebuiltLedger.sessions?.[cleanKey]?.rootUserMessageId).toBeTruthy()
        expect(rebuiltLedger.sessions?.[sid]).toBeUndefined()

        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(409)
        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId: sid, mode: 'readonly' })).status,
        ).toBe(409)
      }
    } finally {
      await host.dispose()
    }

    // Part C3: Started while memory was OFF, closed, then fresh cold Host restart with memory ON -> HTTP 409!
    {
      const offRoot = makeSandbox('r5-p1-05-memoff')
      const sid = 's_r5_started_while_off'
      const hostOff = await bootMemoryHost(offRoot, { enabled: false })
      try {
        const created = await hostOff.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(created.agent, '记忆关闭期间首轮对话', hostOff.capturedRequests)
        await created.dispose()
      } finally {
        await hostOff.dispose()
      }

      const hostOn = await bootMemoryHost(offRoot, { enabled: true })
      try {
        expect(
          (await hostOn.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(409)
        expect(
          (await hostOn.postAction({ action: 'set_session_mode', sessionId: sid, mode: 'incognito' })).status,
        ).toBe(409)
      } finally {
        await hostOn.dispose()
      }
    }
  })

  it('UX4-R5-P1-06: unmanaged historical session preview and import respect profile-only bindings and exclude conflicting bindings', async () => {
    const root = makeSandbox('r5-p1-06')
    const hostPre = await bootMemoryHost(root, { withoutMemory: true })
    try {
      // Historical session 1: Profile-only `celia`
      const sCelia = await hostPre.ctx.agents.create({
        sessionId: 's_r5_hist_profile_celia' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      appendPluginRecord(sCelia.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
        agentId: 'celia',
      } as never)
      await runCompletedTurn(sCelia.agent, 'CELIA_HISTORICAL_SECRET 只能归栖桐', hostPre.capturedRequests)
      await sCelia.dispose()

      // Historical session 2: Conflicted `memory=other` + `profile=celia`
      const sConflict = await hostPre.ctx.agents.create({
        sessionId: 's_r5_hist_conflict' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      appendPluginRecord(sConflict.agent.session, 'plugin:apsis-memory/agent-binding', {
        agentId: 'other',
      })
      appendPluginRecord(sConflict.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
        agentId: 'celia',
      } as never)
      await runCompletedTurn(sConflict.agent, 'CONFLICT_HISTORICAL_SECRET 不可被任何人导入', hostPre.capturedRequests)
      await sConflict.dispose()
    } finally {
      await hostPre.dispose()
    }

    await sleep(40)
    const hostOn = await bootMemoryHost(root, { enabled: true })
    try {
      const mem = hostOn.ctx.apsisMemory
      const lyraPreview = await mem.previewHistoricalSessions({ agentId: 'lyra' })
      expect(lyraPreview.sessionCount).toBe(0)
      const lyraImport = await mem.consolidateHistoricalSessions({ agentId: 'lyra' })
      expect(lyraImport.processedSessions).toBe(0)

      const otherPreview = await mem.previewHistoricalSessions({ agentId: 'other' })
      expect(otherPreview.sessionCount).toBe(0)
      const otherImport = await mem.consolidateHistoricalSessions({ agentId: 'other' })
      expect(otherImport.processedSessions).toBe(0)

      const celiaPreview = await mem.previewHistoricalSessions({ agentId: 'celia' })
      expect(celiaPreview.sessionIds).toEqual(['s_r5_hist_profile_celia'])
      expect(hostOn.capturedRequests).toHaveLength(0)
    } finally {
      await hostOn.dispose()
    }
  })

  it('UX4-R5-P2: guards pre-assembled cache ownership/quarantine, bare-ID cold conflict symmetry, in-flight tool conflict recheck, and ABA cold-read retry', async () => {
    const root = makeSandbox('r5-p2')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R5_P2_LYRA_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R5_P2_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R5_P2_OTHER_CORE\n', 'utf8')

      // P2 #1: Blank session pre-assembles `systemPrompt`, then appends `profile/binding = celia` -> preview switches to `celia`
      {
        const sid = 's_r5_p2_preassemble_profile'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await host.ctx.systemPrompt.assemble({
          session: created.agent.session,
          agent: created.agent,
        } as never)
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        const snap = await mem.getSessionOpeningMemory(sid)
        expect(snap.status).toBe('preview')
        expect(snap.agentId).toBe('celia')
        expect(snap.coreMarkdown).toContain('R5_P2_CELIA_CORE')
        expect(snap.coreMarkdown).not.toContain('R5_P2_LYRA_CORE')
        await created.dispose()
      }

      // P2 #2: Blank 0-event pre-assembled session respects `lineageQuarantinedNeedsRebuild: true`
      {
        const sid = 's_r5_p2_preassemble_quarantine'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await host.ctx.systemPrompt.assemble({
          session: created.agent.session,
          agent: created.agent,
        } as never)
        const govMetaPath = join(dirname(mem.topology.sessionLineageFile), '.governance-meta.json')
        const prevGov = existsSync(govMetaPath) ? readFileSync(govMetaPath, 'utf8') : null
        writeFileSync(govMetaPath, JSON.stringify({ lineageQuarantinedNeedsRebuild: true }), 'utf8')
        try {
          const snap = await mem.getSessionOpeningMemory(sid)
          expect(snap.status).toBe('committed')
          expect(snap.coreMarkdown).toBe('')
        } finally {
          if (prevGov !== null) writeFileSync(govMetaPath, prevGov, 'utf8')
          await created.dispose()
        }
      }

      // P2 #3: Cold bare-ID query matches `s_`-prefixed conflicted session symmetrically
      {
        const rawSid = 's_r5_p2_blank_conflict'
        const bareSid = 'r5_p2_blank_conflict'
        const created = await host.ctx.agents.create({
          sessionId: rawSid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-memory/agent-binding', {
          agentId: 'other',
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        await sleep(30)
        expect((await mem.getSessionOpeningMemory(bareSid)).coreMarkdown).toBe('')
        await created.dispose()
        await sleep(30)

        const coldBareSnap = await mem.getSessionOpeningMemory(bareSid)
        expect(coldBareSnap.status).toBe('committed')
        expect(coldBareSnap.agentId).toBe('')
        expect(coldBareSnap.coreMarkdown).toBe('')
      }

      // P2 #4: In-flight `memory_read_origin` & `searchMemory` re-check ownership conflict before returning private text
      {
        const sid = 's_r5_p2_inflight_tool_conflict'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(created.agent, '在途读取前正常会话', host.capturedRequests)
        const fillers = [
          '- 日常习惯甲：清晨喝温水 <!-- id:m_f6000001 since:2026-12-20 src:manual -->',
          '- 日常习惯乙：夜间护眼色温 <!-- id:m_f6000002 since:2026-12-20 src:manual -->',
          '- 日常习惯丙：雨天听白噪音 <!-- id:m_f6000003 since:2026-12-20 src:manual -->',
          '- 日常习惯丁：周末整理备份 <!-- id:m_f6000004 since:2026-12-20 src:manual -->',
        ]
        const coldAnchor = await host.ctx.agents.create({
          sessionId: 's_r5_p2_cold_origin_src' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(coldAnchor.agent, '冷源锚点对话正文', host.capturedRequests)
        await coldAnchor.dispose()
        await sleep(30)
        writeFileSync(
          lyraPaths.itemFiles.facts_and_prefs,
          [
            '# Facts & Preferences',
            ...fillers,
            '- 星海望远镜对应 R5_P2_INFLIGHT_SECRET <!-- id:m_5b000001 since:2026-12-20 src:s_r5_p2_cold_origin_src#t1 -->',
          ].join('\n') + '\n',
          'utf8',
        )
        await mem.reconcileAgentIndex('lyra')

        const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
        let enteredOrigin!: () => void
        const originEnteredP = new Promise<void>(r => {
          enteredOrigin = r
        })
        let releaseOrigin!: () => void
        const originGate = new Promise<void>(r => {
          releaseOrigin = r
        })
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          async (id, opts) => {
            if (String(id).includes('r5_p2_cold_origin_src')) {
              enteredOrigin()
              await originGate
            }
            return origObserve(id, opts)
          }

        const originTool = host.ctx.tools.get('memory_read_origin')!
        const inFlightOrigin = originTool.execute(
          { itemId: 'm_5b000001' },
          { agent: created.agent } as never,
        ) as Promise<{ found?: boolean; blockedByMode?: string; text?: string }>
        const inFlightSearchSettled = mem
          .searchMemory({
            sessionId: sid,
            query: '星海望远镜',
            simulateBlockMs: 120,
            timeoutMs: 2_000,
            bypassGreetingShortCircuit: true,
          })
          .then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          )
        await originEnteredP

        // Append conflicting binding BEFORE either in-flight read resolves!
        appendPluginRecord(created.agent.session, 'plugin:apsis-memory/agent-binding', {
          agentId: 'other',
        })
        appendPluginRecord(created.agent.session, 'plugin:apsis-agent-profile/binding' as never, {
          agentId: 'celia',
        } as never)
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve
        releaseOrigin()

        const [originRes, searchSettled] = await Promise.all([inFlightOrigin, inFlightSearchSettled])
        expect(originRes.found).toBe(false)
        expect(originRes.blockedByMode).toBe('ownership_conflict')
        expect(originRes.text).toBeUndefined()
        expect(searchSettled.ok).toBe(false)
        if (!searchSettled.ok) {
          expect(String(searchSettled.error)).toMatch(/ownership changed or conflicts/u)
        }
        await created.dispose()
      }

      // P2 #5: ABA cold-read race (pause `inspectSession` -> cold rebind + readonly + resume + close -> release) retries & returns fresh `readonly / celia`
      {
        const sid = 's_r5_p2_aba_cold_race'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.setSessionMode(created.agent.session, 'write')
        mem.bindSessionToAgent(created.agent.session, 'other')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
        let enteredFirst!: () => void
        const firstEnteredP = new Promise<void>(r => {
          enteredFirst = r
        })
        let releaseFirst!: () => void
        const firstGate = new Promise<void>(r => {
          releaseFirst = r
        })
        let firstIntercepted = false
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          async (id, opts) => {
            if (!firstIntercepted) {
              firstIntercepted = true
              const staleSnap = await origObserve(id, opts)
              enteredFirst()
              await firstGate
              return staleSnap
            }
            return origObserve(id, opts)
          }

        const oldReadP = mem.getSessionOpeningMemory(sid)
        await firstEnteredP

        // While old read holds stale `write / other`, cold rebind to `readonly / celia`, resume (committing to log), and close again!
        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId: sid, mode: 'readonly' })).status,
        ).toBe(200)
        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(200)
        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(40)
        await resumed.dispose()
        await sleep(30)

        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve
        releaseFirst()

        const oldReadRes = await oldReadP
        expect(oldReadRes.mode).toBe('readonly')
        expect(oldReadRes.agentId).toBe('celia')
        expect(oldReadRes.coreMarkdown).toContain('R5_P2_CELIA_CORE')
        expect(oldReadRes.coreMarkdown).not.toContain('R5_P2_OTHER_CORE')
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R6-P1-01 & P1-02: enforces single-generation cold resolution across ABA mutations, final live listSessionItems conflict checks, and legacy s_-key ledger upgrade', async () => {
    const root = makeSandbox('r6-p1-01-02')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R6_LYRA_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R6_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R6_OTHER_CORE\n', 'utf8')

      const fillers = [
        '- 日常偏好一：晨跑五公里 <!-- id:m_f7000001 since:2026-12-20 src:manual -->',
        '- 日常偏好二：夜间暖色屏 <!-- id:m_f7000002 since:2026-12-20 src:manual -->',
        '- 日常偏好三：雨天白噪音 <!-- id:m_f7000003 since:2026-12-20 src:manual -->',
        '- 日常偏好四：线性轴键盘 <!-- id:m_f7000004 since:2026-12-20 src:manual -->',
      ]
      writeFileSync(
        otherPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillers,
          '- 量子灯塔归属 OTHER_ABA_SECRET <!-- id:m_6a000001 since:2026-12-20 src:s_r6_aba_sess#t1 -->',
        ].join('\n') + '\n',
        'utf8',
      )
      writeFileSync(
        celiaPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillers,
          '- 量子灯塔归属 CELIA_ABA_SECRET <!-- id:m_6c000001 since:2026-12-20 src:s_r6_aba_sess#t1 -->',
        ].join('\n') + '\n',
        'utf8',
      )
      await mem.reconcileAgentIndex('other')
      await mem.reconcileAgentIndex('celia')

      // R6-P1-01: ABA cold mutation during `resolveSessionContextAsync` retries to `celia` instead of acting on stale `other`
      {
        const sid = 's_r6_aba_sess'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.bindSessionToAgent(created.agent.session, 'other')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
        let enteredOnce!: () => void
        const enteredP = new Promise<void>(r => {
          enteredOnce = r
        })
        let releaseGate!: () => void
        const gateP = new Promise<void>(r => {
          releaseGate = r
        })
        let pausedCount = 0
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          async (id, opts) => {
            if (String(id).includes('r6_aba_sess') && pausedCount < 1) {
              pausedCount += 1
              const snap = await origObserve(id, opts)
              enteredOnce()
              await gateP
              return snap
            }
            return origObserve(id, opts)
          }

        const inFlightSearchP = mem.searchMemory({
          sessionId: sid,
          query: '量子灯塔',
          bypassGreetingShortCircuit: true,
        })
        await enteredP

        // Rebind `other -> celia`, resume (committing to JSONL), and close BEFORE releasing old `observeSession`
        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'celia' })).status,
        ).toBe(200)
        const resumed = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        await resumed.dispose()
        await sleep(30)
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve
        releaseGate()

        const searchOut = await inFlightSearchP
        expect(searchOut.hits.some(h => h.textPreview.includes('CELIA_ABA_SECRET'))).toBe(true)
        expect(searchOut.hits.some(h => h.textPreview.includes('OTHER_ABA_SECRET'))).toBe(false)

        // Verify `forget_item` and `add_quick_note` under ABA also act on `celia`, NEVER deleting `other`'s item!
        pausedCount = 0
        let entered2!: () => void
        const enteredP2 = new Promise<void>(r => {
          entered2 = r
        })
        let release2!: () => void
        const gateP2 = new Promise<void>(r => {
          release2 = r
        })
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          async (id, opts) => {
            if (String(id).includes('r6_aba_sess') && pausedCount < 1) {
              pausedCount += 1
              const snap = await origObserve(id, opts)
              entered2()
              await gateP2
              return snap
            }
            return origObserve(id, opts)
          }
        const inFlightForgetP = host.postAction({
          action: 'forget_item',
          sessionId: sid,
          itemId: 'm_6a000001',
        })
        await enteredP2
        // Rebind `celia -> other`? No, switch `celia -> lyra` + resume + close, so `m_6a000001` in `other` is NOT touched!
        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: sid, agentId: 'lyra' })).status,
        ).toBe(200)
        const resumed2 = await host.ctx.agents.resume({
          resumeSessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        } as never)
        await sleep(30)
        await resumed2.dispose()
        await sleep(30)
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve
        release2()
        await inFlightForgetP
        expect(readFileSync(otherPaths.itemFiles.facts_and_prefs, 'utf8')).toContain('OTHER_ABA_SECRET')
      }

      // R6-P1-02: Legacy `sessions.s_oldline` upgraded & deduplicated so `s_oldline` and `oldline` agree 100%
      {
        const rawSid = 's_r6_oldline'
        const bareSid = 'r6_oldline'
        const created = await host.ctx.agents.create({
          sessionId: rawSid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.bindSessionToAgent(created.agent.session, 'other')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        // Inject legacy `sessions.s_r6_oldline` duplicate like `ebdafc3` rebuild produced
        writeFileSync(
          mem.topology.sessionLineageFile,
          JSON.stringify({
            sessions: {
              [rawSid]: { agentId: 'other', mode: 'write', updatedAt: Date.now() - 10_000 },
            },
          }),
          'utf8',
        )

        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: rawSid, agentId: 'celia' })).status,
        ).toBe(200)

        const ledgerAfter = JSON.parse(readFileSync(mem.topology.sessionLineageFile, 'utf8')) as {
          sessions?: Record<string, { agentId?: string }>
        }
        expect(ledgerAfter.sessions?.[bareSid]?.agentId).toBe('celia')
        expect(ledgerAfter.sessions?.[rawSid]).toBeUndefined()

        expect(
          (await host.postAction({ action: 'add_quick_note', sessionId: rawSid, text: 'R6_OLDLINE_NOTE_RAW' })).status,
        ).toBe(200)
        expect(readFileSync(celiaPaths.quickNotesFile, 'utf8')).toContain('R6_OLDLINE_NOTE_RAW')
        expect(existsSync(otherPaths.quickNotesFile) ? readFileSync(otherPaths.quickNotesFile, 'utf8') : '').not.toContain(
          'R6_OLDLINE_NOTE_RAW',
        )
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R6-P1-03 & P1-04: blocks managed Dreaming on corrupt governance, shields cold historical rememberItem, and deduplicates live/cold s_ Dreaming', async () => {
    // Part A (R6-P1-03): Corrupt `.governance-meta.json` blocks managed Dreaming with 0 LLM calls
    {
      const root = makeSandbox('r6-p1-03')
      const host1 = await bootMemoryHost(root)
      const now = Date.now()
      try {
        const created = await host1.ctx.agents.create({
          sessionId: 's_r6_corrupt_dream' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(
          created.agent,
          '停用区间里的已纳管对话绝不可进入整理模型',
          host1.capturedRequests,
        )
        await created.dispose()
      } finally {
        await host1.dispose()
      }

      const govPath = join(root, 'memory', '.governance-meta.json')
      const malformedGov = JSON.stringify({
        firstEnabledAt: now - 60_000,
        disabledTimeIntervals: [[now - 5_000, now + 60_000]],
        lineageQuarantinedNeedsRebuild: 'true',
      })
      writeFileSync(govPath, malformedGov, 'utf8')

      const host2 = await bootMemoryHost(root)
      try {
        expect(readFileSync(govPath, 'utf8')).toBe(malformedGov)
        const dreamRes = await host2.ctx.apsisMemory.runDreaming({ agentId: 'lyra' })
        expect(dreamRes.processedSessions).toBe(0)
        expect(host2.capturedRequests).toHaveLength(0)
      } finally {
        await host2.dispose()
      }
    }

    // Part B (R6-P1-04): Live `s_`-prefixed session is NOT double-dreamed, and cold historical rememberItem shields pre-memory turns
    {
      const root = makeSandbox('r6-p1-04')
      // Step 1: Create an unmanaged pre-memory `s_`-prefixed historical session
      const preHost = await bootMemoryHost(root, { withoutMemory: true })
      try {
        const hist = await preHost.ctx.agents.create({
          sessionId: 's_r6_unmanaged_hist' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(hist.agent, 'UNMANAGED_PRE_MEMORY_SECRET_R6 不可被普通整理吸收', preHost.capturedRequests)
        await hist.dispose()
      } finally {
        await preHost.dispose()
      }
      await sleep(40)

      // Step 2: Boot memory-enabled host; run cold `rememberItem` on that unmanaged historical session,
      // then run normal `runDreaming` -> MUST NOT send UNMANAGED_PRE_MEMORY_SECRET_R6 to organizer!
      const host = await bootMemoryHost(root)
      try {
        const mem = host.ctx.apsisMemory
        const rem = await mem.rememberItem({
          sessionId: 's_r6_unmanaged_hist',
          text: '用户主动记住的一条独立事实',
        })
        expect(rem.saved).toBe(true)

        const reqBeforeHistDream = host.capturedRequests.length
        await mem.runDreaming({ agentId: 'lyra' })
        const dreamPayload = JSON.stringify(host.capturedRequests.slice(reqBeforeHistDream))
        expect(dreamPayload).not.toContain('UNMANAGED_PRE_MEMORY_SECRET_R6')

        // Step 3: Live `s_`-prefixed session -> single `runDreaming` sends it ONCE (no duplicate live+cold)
        const livePrefixed = await host.ctx.agents.create({
          sessionId: 's_r6_live_dedupe' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(livePrefixed.agent, 'LIVE_PREFIXED_SINGLE_DREAM_99 偏好深灰玻璃', host.capturedRequests)
        const reqBeforeLiveDream = host.capturedRequests.length
        await mem.runDreaming({ agentId: 'lyra' })
        const organizerCalls = host.capturedRequests.slice(reqBeforeLiveDream)
        const matchingCalls = organizerCalls.filter(r =>
          JSON.stringify(r).includes('LIVE_PREFIXED_SINGLE_DREAM_99'),
        )
        expect(matchingCalls).toHaveLength(1)
        await livePrefixed.dispose()
      } finally {
        await host.dispose()
      }
    }
  })

  it('UX4-R6-P1-05 & P1-06: supports per-member group recall + cold group envelope incognito, and blocks sync cold lock bypass & degraded sessionQuery', async () => {
    const root = makeSandbox('r6-p1-05-06')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const fillers = [
        '- 习惯一：晨间咖啡 <!-- id:m_f8000001 since:2026-12-20 src:manual -->',
        '- 习惯二：暖色护眼 <!-- id:m_f8000002 since:2026-12-20 src:manual -->',
        '- 习惯三：雨声白噪 <!-- id:m_f8000003 since:2026-12-20 src:manual -->',
        '- 习惯四：线性轴体 <!-- id:m_f8000004 since:2026-12-20 src:manual -->',
      ]
      writeFileSync(
        celiaPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          ...fillers,
          '- 银月星图归属 CELIA_GROUP_RECALL_R6 <!-- id:m_6e000001 since:2026-12-20 src:manual -->',
        ].join('\n') + '\n',
        'utf8',
      )
      await mem.reconcileAgentIndex('celia')

      // R6-P1-05A & R7-P1-01: Normal group session uses real `memberAgentIds` + `roster-updated` protocol:
      // allows current member `celia`, rejects non-member `other`, and immediately rejects `celia` after roster removal!
      const groupNormal = await createStoreSession(host.ctx, 's_r6_group_normal' as SessionId)
      appendPluginRecord(groupNormal, 'plugin:apsis-group-chat/session', {
        groupId: 'grp_r6_normal',
        memberAgentIds: ['lyra', 'celia'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
      } as never)
      const celiaRecall = await mem.searchMemory({
        sessionId: 's_r6_group_normal',
        agentId: 'celia',
        query: '银月星图',
        bypassGreetingShortCircuit: true,
      })
      expect(celiaRecall.hits.some(h => h.textPreview.includes('CELIA_GROUP_RECALL_R6'))).toBe(true)
      await expect(
        mem.searchMemory({
          sessionId: 's_r6_group_normal',
          agentId: 'other',
          query: '银月星图',
          bypassGreetingShortCircuit: true,
        }),
      ).rejects.toThrow(/not a member/u)

      // Remove `celia` via real `roster-updated` event -> immediately rejected!
      appendPluginRecord(groupNormal, 'plugin:apsis-group-chat/roster-updated' as never, {
        groupId: 'grp_r6_normal',
        memberAgentIds: ['lyra'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
        updatedAt: new Date().toISOString(),
      } as never)
      await expect(
        mem.searchMemory({
          sessionId: 's_r6_group_normal',
          agentId: 'celia',
          query: '银月星图',
          bypassGreetingShortCircuit: true,
        }),
      ).rejects.toThrow(/not a member/u)

      // R6-P1-05B: Cold group session with ONLY envelope `memoryMode: 'incognito'` blocks `searchMemory`
      const groupIncog = await host.ctx.agents.create({
        sessionId: 's_r6_group_env_incog' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      appendPluginRecord(groupIncog.agent.session, 'plugin:apsis-group-chat/session', {
        groupId: 'grp_r6_incog',
        memberAgentIds: ['lyra', 'celia'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
        memoryMode: 'incognito',
      } as never)
      await sleep(30)
      await groupIncog.dispose()
      await sleep(30)

      await expect(
        mem.searchMemory({
          sessionId: 's_r6_group_env_incog',
          agentId: 'celia',
          query: '银月星图',
          bypassGreetingShortCircuit: true,
        }),
      ).rejects.toThrow(/incognito/u)

      // R6-P1-06A: Sync `bindSessionToAgent` / `setSessionMode` reject unverified cold string IDs on persisted host
      const coldBlank = await host.ctx.agents.create({
        sessionId: 's_r6_sync_cold_guard' as never,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      await sleep(30)
      await coldBlank.dispose()
      await sleep(30)
      expect(() => mem.bindSessionToAgent('s_r6_sync_cold_guard', 'celia')).toThrow(
        SessionModeLockedError,
      )
      expect(() => mem.setSessionMode('s_r6_sync_cold_guard', 'incognito')).toThrow(
        SessionModeLockedError,
      )

      // R6-P1-06B: Degraded `sessionQuery` (both inspectSession & observeSession unavailable) fails closed on HTTP cold mutations & rememberItem
      const origQuery = host.ctx.sessionQuery as unknown as Record<string, unknown>
      const savedInspect = origQuery.inspectSession
      const savedObserve = origQuery.observeSession
      origQuery.inspectSession = undefined
      origQuery.observeSession = undefined
      try {
        expect(
          (await host.postAction({ action: 'set_session_mode', sessionId: 's_r6_sync_cold_guard', mode: 'incognito' })).status,
        ).toBe(409)
        expect(
          (await host.postAction({ action: 'bind_session_agent', sessionId: 's_r6_sync_cold_guard', agentId: 'celia' })).status,
        ).toBe(409)
        const degRem = await mem.rememberItem({
          sessionId: 's_r6_sync_cold_guard',
          text: '降级查询不可盲写',
        })
        expect(degRem.saved).toBe(false)
        expect(degRem.blockedByMode).toBe('agent_mismatch')
      } finally {
        origQuery.inspectSession = savedInspect
        origQuery.observeSession = savedObserve
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R6-P2: prevents pending blanks from starving Dreaming, keeps pre-assembled preview aligned with Turn 1 after rememberItem, and fails closed on ABA retry exhaustion', async () => {
    const root = makeSandbox('r6-p2')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      const celiaPaths = mem.topology.ensureAgentScaffold('celia')
      const otherPaths = mem.topology.ensureAgentScaffold('other')
      writeFileSync(lyraPaths.coreFile, '# Core Memory Snapshot\n- R6_P2_INITIAL_CORE\n', 'utf8')
      writeFileSync(celiaPaths.coreFile, '# Core Memory Snapshot\n- R6_P2_CELIA_CORE\n', 'utf8')
      writeFileSync(otherPaths.coreFile, '# Core Memory Snapshot\n- R6_P2_OTHER_CORE\n', 'utf8')

      // R6-P2-02: Blank session pre-assembles `systemPrompt` -> `rememberItem()` updates CORE -> Turn 1 & committed snapshot match preview!
      {
        const sid = 's_r6_p2_preassemble_remember'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await host.ctx.systemPrompt.assemble({
          session: created.agent.session,
          agent: created.agent,
        } as never)

        const rem = await mem.rememberItem({
          agentId: 'lyra',
          text: 'R6_P2_FRESH_REMEMBERED_FACT 偏好柔和低对比玻璃',
        })
        expect(rem.saved).toBe(true)

        const preview = await mem.getSessionOpeningMemory(sid)
        expect(preview.coreMarkdown).toContain('R6_P2_FRESH_REMEMBERED_FACT')

        const reqBefore = host.capturedRequests.length
        await runCompletedTurn(created.agent, '检查首轮是否拿到最新核心记忆', host.capturedRequests)
        const sentPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(sentPayload).toContain('R6_P2_FRESH_REMEMBERED_FACT')

        const postSnap = await mem.getSessionOpeningMemory(sid)
        expect(postSnap.status).toBe('committed')
        expect(postSnap.coreMarkdown).toContain('R6_P2_FRESH_REMEMBERED_FACT')
        await created.dispose()
      }

      // R6-P2-03: 3 consecutive ABA mutations exhaust retries -> fail closed (empty committed, never stale `other-CORE`)
      {
        const sid = 's_r6_p2_aba_exhaust'
        const created = await host.ctx.agents.create({
          sessionId: sid as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        mem.bindSessionToAgent(created.agent.session, 'other')
        await sleep(30)
        await created.dispose()
        await sleep(30)

        const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)
        let callNum = 0
        let inMutation = false
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          async (id, opts) => {
            const snap = await origObserve(id, opts)
            if (!inMutation && String(id).includes('r6_p2_aba_exhaust') && callNum < 3) {
              callNum += 1
              inMutation = true
              try {
                const nextAgent = callNum % 2 === 1 ? 'celia' : 'lyra'
                await host.postAction({
                  action: 'bind_session_agent',
                  sessionId: sid,
                  agentId: nextAgent,
                })
              } finally {
                inMutation = false
              }
            }
            return snap
          }
        try {
          const exhaustedSnap = await mem.getSessionOpeningMemory(sid)
          expect(exhaustedSnap.status).toBe('committed')
          expect(exhaustedSnap.coreMarkdown).toBe('')
        } finally {
          ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
            origObserve
        }
      }

      // R6-P2-01: 40 pending blank cold sessions MUST NOT starve 1 older ready cold session during Dreaming
      {
        const readySess = await host.ctx.agents.create({
          sessionId: 's_r6_p2_older_ready' as never,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await runCompletedTurn(readySess.agent, 'R6_OLDER_READY_SESSION_TEXT 必须被首轮扫描到', host.capturedRequests)
        await readySess.dispose()
        await sleep(20)

        // Add 40 newer pending-sync blank cold entries into lineage
        const ledger = JSON.parse(readFileSync(mem.topology.sessionLineageFile, 'utf8')) as {
          sessions: Record<string, Record<string, unknown>>
        }
        const baseTs = Date.now() + 10_000
        for (let i = 0; i < 40; i += 1) {
          ledger.sessions[`r6_pending_blank_${String(i)}`] = {
            origin: 'foreground',
            agentId: 'lyra',
            mode: 'write',
            pendingModeSyncToLog: true,
            updatedAt: baseTs + i,
          }
        }
        writeFileSync(mem.topology.sessionLineageFile, JSON.stringify(ledger, null, 2), 'utf8')

        const reqBefore = host.capturedRequests.length
        await mem.runDreaming({ agentId: 'lyra' })
        const dreamPayload = JSON.stringify(host.capturedRequests.slice(reqBefore))
        expect(dreamPayload).toContain('R6_OLDER_READY_SESSION_TEXT')
      }
    } finally {
      await host.dispose()
    }
  })

  it('UX4-R7-polish: deterministic canonical-first boot migration preserves safety fields and rewind converges legacy s_ dreaming watermarks', async () => {
    const root = makeSandbox('r7-polish')
    const memDir = join(root, 'memory')
    mkdirSync(join(memDir, 'agents', 'lyra'), { recursive: true })
    // Canonical key `case07` BEFORE legacy `s_case07` (even with older updatedAt on canonical!) -> canonical `celia` MUST win while keeping `s_case07`'s `disabledSeqRanges` & `rootUserMessageId`
    writeFileSync(
      join(memDir, '.session-lineage.json'),
      JSON.stringify({
        sessions: {
          case07: {
            agentId: 'celia',
            mode: 'write',
            pendingAgentSyncToLog: true,
            updatedAt: 1_000,
          },
          s_case07: {
            agentId: 'other',
            mode: 'write',
            rootUserMessageId: 'msg_root_07',
            disabledSeqRanges: [[1, 9]],
            updatedAt: 9_000,
          },
        },
      }),
      'utf8',
    )

    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const migrated = JSON.parse(readFileSync(mem.topology.sessionLineageFile, 'utf8')) as {
        sessions: Record<
          string,
          { agentId?: string; rootUserMessageId?: string; disabledSeqRanges?: [number, number][] }
        >
      }
      expect(migrated.sessions.case07?.agentId).toBe('celia')
      expect(migrated.sessions.case07?.rootUserMessageId).toBe('msg_root_07')
      expect(migrated.sessions.case07?.disabledSeqRanges).toEqual([[1, 9]])
      expect(migrated.sessions.s_case07).toBeUndefined()

      // Verify legacy `s_` watermark in `dreaming_state.json` is cleanly removed on rewind
      const lyraPaths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(
        lyraPaths.dreamingStateFile,
        JSON.stringify({
          sessions: {
            prev: { dreamedUpToSeq: 22, lastDreamedAt: 1000 },
            s_prev: { dreamedUpToSeq: 12, lastDreamedAt: 900 },
          },
        }),
        'utf8',
      )
      await mem.reconcileSessionTurnReplacement({
        sessionId: 's_prev',
        agentId: 'lyra',
        replacedTurnNumbers: [1],
        rewindDreamSeqTo: 0,
      })
      const afterRewind = JSON.parse(readFileSync(lyraPaths.dreamingStateFile, 'utf8')) as {
        sessions: Record<string, { dreamedUpToSeq: number }>
      }
      expect(afterRewind.sessions.prev?.dreamedUpToSeq).toBe(0)
      expect(afterRewind.sessions.s_prev).toBeUndefined()
    } finally {
      await host.dispose()
    }
  })

  it('DSH 0.3.0: folds incremental system/message section deltas (active, retired, reset) and intercepts ctx.agents.createFromData lifecycle handles', async () => {
    const root = makeSandbox('dsh-030-regressions')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const snapText =
        '<apsis-memory-snapshot>\n### Core Memory\n- DSH 0.3.0 增量节快照\n</apsis-memory-snapshot>'
      const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)

      // 1. Incremental section delta for unrelated section MUST preserve `apsis:memory-core`
      const deltaPreservedEvents = [
        {
          seq: SessionSeq(0),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            message: {
              role: 'system',
              content: [
                { type: 'text', text: 'Base instructions' },
                { type: 'text', text: snapText },
              ],
              source: {
                kind: 'system-prompt',
                reset: true,
                sections: [
                  { name: 'base', state: 'active', order: 10, contentIndex: 0 },
                  { name: 'apsis:memory-core', state: 'active', order: 250, contentIndex: 1 },
                ],
              },
            },
          },
        },
        {
          seq: SessionSeq(1),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            message: {
              role: 'system',
              content: [{ type: 'text', text: 'Plan mode active' }],
              source: {
                kind: 'system-prompt',
                sections: [{ name: 'plan-mode', state: 'active', order: 500, contentIndex: 0 }],
              },
            },
          },
        },
      ]
      // 2. Retiring `apsis:memory-core` clears committed snapshot (never resurrects seq 0)
      const retiredEvents = [
        ...deltaPreservedEvents,
        {
          seq: SessionSeq(2),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            message: {
              role: 'system',
              content: [{ type: 'text', text: 'Memory section retired' }],
              source: {
                kind: 'system-prompt',
                sections: [{ name: 'apsis:memory-core', state: 'retired', noticeIndex: [0] }],
              },
            },
          },
        },
      ]
      // 3. Reset without memory section also clears committed snapshot
      const resetEvents = [
        ...deltaPreservedEvents,
        {
          seq: SessionSeq(2),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            message: {
              role: 'system',
              content: [{ type: 'text', text: 'Fresh compacted base' }],
              source: {
                kind: 'system-prompt',
                reset: true,
                sections: [{ name: 'base', state: 'active', order: 10, contentIndex: 0 }],
              },
            },
          },
        },
      ]

      ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
        async id => {
          const sid = String(id)
          const events = sid.includes('retired')
            ? retiredEvents
            : sid.includes('reset')
              ? resetEvents
              : deltaPreservedEvents
          return {
            header: { origin: 'foreground' },
            events,
            inheritedEventCount: 0,
            [Symbol.dispose]: () => {},
          } as never
        }

      try {
        const preservedSnap = await mem.getSessionOpeningMemory('s_dsh030_delta_keep')
        expect(preservedSnap.status).toBe('committed')
        expect(preservedSnap.coreMarkdown).toContain('DSH 0.3.0 增量节快照')

        const retiredSnap = await mem.getSessionOpeningMemory('s_dsh030_delta_retired')
        expect(retiredSnap.status).toBe('committed')
        expect(retiredSnap.coreMarkdown).toBe('')

        const resetSnap = await mem.getSessionOpeningMemory('s_dsh030_delta_reset')
        expect(resetSnap.status).toBe('committed')
        expect(resetSnap.coreMarkdown).toBe('')
      } finally {
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve
      }

      // 4. `ctx.agents.createFromData` MUST capture `handle.dispose` on `ctx[Context.root]` so delete tears down live agent
      const createdData = await host.ctx.sessionData.create('s_from_data_030' as SessionId, {
        cwd: root,
      })
      const createdFromData = await host.ctx.agents.createFromData(createdData, {
        mode: 'create',
        agentOptions: { provider: 'mock', model: 'm' },
      })
      expect(host.ctx.agents.get('s_from_data_030' as SessionId)).toBe(createdFromData.agent)
      const rootReg = (host.ctx[Context.root] as unknown as Record<symbol, unknown>)[
        Symbol.for('apsis.memory.liveSessionRegistry.v1')
      ] as { disposers: Map<string, () => Promise<void> | void> } | undefined
      expect(rootReg?.disposers.has('s_from_data_030')).toBe(true)

      await mem.deleteSessionCascade('s_from_data_030')
      expect(host.ctx.agents.get('s_from_data_030' as SessionId)).toBeUndefined()
      expect(host.ctx.sessions.get('s_from_data_030' as SessionId)).toBeUndefined()
    } finally {
      await host.dispose()
    }
  })

  it('P2-04 & P1-06: ignores <apsis-memory-snapshot> example text in unrelated structured sections after retirement AND preserves peer method hooks on out-of-order memory hot-unload', async () => {
    const root = makeSandbox('p204-p106')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const fakeExampleSnap =
        '<apsis-memory-snapshot>\n### Core Memory\n- FAKE_DOC_EXAMPLE_DO_NOT_EXTRACT\n</apsis-memory-snapshot>'
      const realSnap =
        '<apsis-memory-snapshot>\n### Core Memory\n- REAL_COMMITTED_MEMORY_FACT\n</apsis-memory-snapshot>'
      const origObserve = host.ctx.sessionQuery.observeSession.bind(host.ctx.sessionQuery)

      // 1) Structured message where `apsis:memory-core` is retired while `skill:docs` carries an example block
      const retiredWithDocExampleEvents = [
        {
          seq: SessionSeq(0),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            turn: 1,
            step: 1,
            message: {
              ...createSystemMessage('placeholder'),
              content: [
                { type: 'text' as const, text: `Skill doc example:\n${fakeExampleSnap}` },
                { type: 'text' as const, text: realSnap },
              ],
              source: {
                kind: 'system-prompt' as const,
                reset: true,
                sections: [
                  { name: 'skill:docs', state: 'active' as const, order: 100, contentIndex: 0 },
                  { name: 'apsis:memory-core', state: 'active' as const, order: 250, contentIndex: 1 },
                ],
              },
            },
          },
        },
        {
          seq: SessionSeq(1),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            turn: 2,
            step: 1,
            message: {
              ...createSystemMessage('placeholder'),
              content: [{ type: 'text' as const, text: 'Memory section retired' }],
              source: {
                kind: 'system-prompt' as const,
                sections: [{ name: 'apsis:memory-core', state: 'retired' as const, noticeIndex: [0] }],
              },
            },
          },
        },
      ]

      // 2) Legacy unstructured `system/message` (no `source.sections`) still extracts full-text snapshot
      const legacyUnstructuredEvents = [
        {
          seq: SessionSeq(0),
          time: Date.now(),
          type: 'system/message',
          surfaceOp: 'append' as const,
          data: {
            message: createSystemMessage(`Base\n\n${realSnap}`),
          },
        },
      ]

      ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
        async id => {
          const sid = String(id)
          const events = sid.includes('legacy')
            ? legacyUnstructuredEvents
            : retiredWithDocExampleEvents
          return {
            header: { origin: 'foreground' },
            events,
            inheritedEventCount: 0,
            [Symbol.dispose]: () => {},
          } as never
        }

      try {
        // Inspector path (`getSessionOpeningMemory`): retired `apsis:memory-core` MUST yield empty coreMarkdown
        const retiredSnap = await mem.getSessionOpeningMemory('s_p204_retired_with_example')
        expect(retiredSnap.status).toBe('committed')
        expect(retiredSnap.coreMarkdown).toBe('')
        expect(retiredSnap.coreMarkdown).not.toContain('FAKE_DOC_EXAMPLE_DO_NOT_EXTRACT')

        // Legacy whole-prompt path still extracts `<apsis-memory-snapshot>`
        const legacySnap = await mem.getSessionOpeningMemory('s_p204_legacy_fulltext')
        expect(legacySnap.status).toBe('committed')
        expect(legacySnap.coreMarkdown).toContain('REAL_COMMITTED_MEMORY_FACT')
      } finally {
        ;(host.ctx.sessionQuery as unknown as { observeSession: typeof origObserve }).observeSession =
          origObserve
      }

      // Live seeded fork path (`extractCommittedMemorySnapshotFromSession` inside `apsis:memory-core` contributor):
      // Seed a live fork session whose structured system/message retired `apsis:memory-core` while `skill:docs`
      // still contains an example `<apsis-memory-snapshot>`; assembling systemPrompt MUST NOT inherit the fake doc example!
      const liveForkSession = await createStoreSession(
        host.ctx,
        's_p204_live_fork_retired' as SessionId,
        {
          seed: retiredWithDocExampleEvents as never,
          inheritedEventCount: SessionLogOffset(retiredWithDocExampleEvents.length),
          meta: { isSeeded: true, parentSession: 's_p204_parent' as SessionId },
        },
      )
      const forkAgent = { id: liveForkSession.id, session: liveForkSession }
      const assembled = await host.ctx.systemPrompt.assemble(forkAgent as never)
      const memorySectionText = assembled.sections
        .filter((s: { name: string }) => s.name === 'apsis:memory-core')
        .map((s: { content?: string }) => s.content ?? '')
        .join('\n')
      expect(memorySectionText).not.toContain('FAKE_DOC_EXAMPLE_DO_NOT_EXTRACT')

      // P1-06 (shared Symbol hook chain): attach a peer hook on `agents.create` & `sessions.enter` AFTER memory loaded,
      // then hot-unload memory — peer hook MUST keep receiving callbacks and restore original once peer also unloads!
      const hookSym = Symbol.for('apsis.lifecycle.methodHookChain.v1')
      const rawAgents = (
        (host.ctx.agents as unknown as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')] ??
        host.ctx.agents
      ) as Record<PropertyKey, unknown>
      const rawSessions = (
        (host.ctx.sessions as unknown as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')] ??
        host.ctx.sessions
      ) as Record<PropertyKey, unknown>
      const agentsRegistry = rawAgents[hookSym] as
        | Map<string, { hooks: Set<{ after?: (r: unknown, a: readonly unknown[]) => void }> }>
        | undefined
      const sessionsRegistry = rawSessions[hookSym] as
        | Map<string, { hooks: Set<{ after?: (r: unknown, a: readonly unknown[]) => void }> }>
        | undefined
      expect(agentsRegistry?.has('create')).toBe(true)
      expect(agentsRegistry?.has('createFromData')).toBe(true)
      expect(sessionsRegistry?.has('enter')).toBe(true)

      const peerSeenCreates: string[] = []
      const peerCreateHook = {
        after(res: unknown) {
          const id = (res as { agent?: { id?: unknown } } | undefined)?.agent?.id
          if (id) peerSeenCreates.push(String(id))
        },
      }
      agentsRegistry!.get('create')!.hooks.add(peerCreateHook)

      // Hot-unload ApsisMemory while peer hook is still registered
      const memDisposer = (host.ctx as unknown as { registry: Map<unknown, { dispose: () => Promise<void> }> }).registry
      for (const [plugin, fork] of memDisposer.entries()) {
        if (plugin === ApsisMemory) {
          await fork.dispose()
        }
      }

      // Peer hook MUST still be active after memory unloaded!
      const createdAfterUnload = await host.ctx.agents.create({
        sessionId: 's_p106_after_mem_unload' as SessionId,
        agentOptions: { provider: 'mock', model: 'm' },
      })
      expect(peerSeenCreates).toContain('s_p106_after_mem_unload')
      await createdAfterUnload.dispose()
      agentsRegistry!.get('create')!.hooks.delete(peerCreateHook)
    } finally {
      await host.dispose()
    }
  })

  it('R2-P1-07: snapshots active hooks at async invocation start so in-flight create and createFromData still register AgentHandle.dispose into root registry when memory unloads mid-flight', async () => {
    const root = makeSandbox('r2-p107-inflight-unload')
    const host = await bootMemoryHost(root, { withoutMemory: true })
    const memConfig = {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' as const },
      autoDreamOnIdle: false,
    }
    try {
      const rawAgents = (
        (host.ctx.agents as unknown as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')] ??
        host.ctx.agents
      ) as Record<PropertyKey, unknown>
      const origCreate = rawAgents['create'] as (...args: unknown[]) => Promise<unknown>
      const origCreateFromData = rawAgents['createFromData'] as (
        ...args: unknown[]
      ) => Promise<unknown>

      let pauseCreate = false
      let hitCreate!: () => void
      let releaseCreate!: () => void
      const createPaused = new Promise<void>(r => {
        hitCreate = r
      })
      const createGate = new Promise<void>(r => {
        releaseCreate = r
      })

      let pauseCreateFromData = false
      let hitCreateFromData!: () => void
      let releaseCreateFromData!: () => void
      const createFromDataPaused = new Promise<void>(r => {
        hitCreateFromData = r
      })
      const createFromDataGate = new Promise<void>(r => {
        releaseCreateFromData = r
      })

      rawAgents['create'] = async function (this: unknown, ...args: unknown[]) {
        if (pauseCreate) {
          hitCreate()
          await createGate
        }
        return await Reflect.apply(origCreate, this, args)
      }
      rawAgents['createFromData'] = async function (this: unknown, ...args: unknown[]) {
        if (pauseCreateFromData) {
          hitCreateFromData()
          await createFromDataGate
        }
        return await Reflect.apply(origCreateFromData, this, args)
      }

      try {
        // Mount ApsisMemory so it wraps our gated `create` & `createFromData`
        const memFork1 = host.ctx.plugin(ApsisMemory, memConfig)
        await memFork1

        const sidCreate = 's_r2_p107_inflight_create' as SessionId
        const sidFromData = 's_r2_p107_inflight_from_data' as SessionId
        const sidAfterUnload = 's_r2_p107_after_unload' as SessionId

        const seededData = await host.ctx.sessionData.create(sidFromData, { cwd: root })

        pauseCreate = true
        pauseCreateFromData = true
        const createPromise = host.ctx.agents.create({
          sessionId: sidCreate,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        const createFromDataPromise = host.ctx.agents.createFromData(seededData, {
          mode: 'create',
          agentOptions: { provider: 'mock', model: 'm' },
        })

        // Wait until BOTH calls entered the wrapped method while ApsisMemory was mounted
        await Promise.all([createPaused, createFromDataPaused])

        // Hot-unload ApsisMemory BEFORE either call settles!
        await memFork1.dispose()

        // Now allow both in-flight calls to complete
        releaseCreate()
        releaseCreateFromData()
        const [createdHandle, fromDataHandle] = await Promise.all([
          createPromise,
          createFromDataPromise,
        ])
        expect(host.ctx.agents.get(sidCreate)).toBe(createdHandle.agent)
        expect(host.ctx.agents.get(sidFromData)).toBe(fromDataHandle.agent)

        // Root lifecycle registry MUST retain both real `AgentHandle.dispose` handles!
        const rootReg = (host.ctx[Context.root] as unknown as Record<symbol, unknown>)[
          Symbol.for('apsis.memory.liveSessionRegistry.v1')
        ] as
          | {
              disposers: Map<string, () => Promise<void> | void>
              inFlight: Set<string>
            }
          | undefined
        expect(rootReg?.disposers.has(sidCreate)).toBe(true)
        expect(rootReg?.disposers.has(sidFromData)).toBe(true)
        expect(rootReg?.inFlight.has(sidCreate)).toBe(false)
        expect(rootReg?.inFlight.has(sidFromData)).toBe(false)

        // New call starting AFTER memory unloaded must NOT be tracked by the detached hook
        pauseCreate = false
        pauseCreateFromData = false
        const afterUnloadHandle = await host.ctx.agents.create({
          sessionId: sidAfterUnload,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        expect(rootReg?.disposers.has(sidAfterUnload)).toBe(false)
        await afterUnloadHandle.dispose()

        // Reload ApsisMemory and verify `deleteSessionCascade` cleanly tears down both live agents
        const memFork2 = host.ctx.plugin(ApsisMemory, memConfig)
        await memFork2
        await host.ctx.apsisMemory.deleteSessionCascade(sidCreate)
        await host.ctx.apsisMemory.deleteSessionCascade(sidFromData)
        expect(host.ctx.agents.get(sidCreate)).toBeUndefined()
        expect(host.ctx.sessions.get(sidCreate)).toBeUndefined()
        expect(host.ctx.agents.get(sidFromData)).toBeUndefined()
        expect(host.ctx.sessions.get(sidFromData)).toBeUndefined()
        await memFork2.dispose()
      } finally {
        rawAgents['create'] = origCreate
        rawAgents['createFromData'] = origCreateFromData
      }
    } finally {
      await host.dispose()
    }
  })
})
