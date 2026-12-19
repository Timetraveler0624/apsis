import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisMemory, {
  buildFrozenMemoryPromptSection,
  hasSharedFactsSection,
  MEMORY_ACTIONS_PATH,
  parseFrozenMemoryPromptSection,
  parseHandoffDocument,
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
const SessionModule = await imp(req.resolve('@deepseek-ai/dsh-session'))
const AgentRegistry = (await imp(req.resolve('@deepseek-ai/dsh-agent'))).default
const SystemPrompt = (await imp(req.resolve('@deepseek-ai/dsh-system-prompt'))).default
const ToolRuntime = (await imp(req.resolve('@deepseek-ai/dsh-tools'))).default
const AgentLoop = (await imp(baseReq.resolve('@deepseek-ai/dsh-agent-loop'))).default
const NativeToolExecutorMod = await imp(baseReq.resolve('@deepseek-ai/dsh-tool-executor-native'))
const NativeToolExecutor = NativeToolExecutorMod.default ?? NativeToolExecutorMod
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

async function bootMemoryHost(root: string, opts?: { enabled?: boolean; sharePublicFacts?: boolean }) {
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
  await ctx.plugin(SessionModule.default)
  await ctx.plugin(Projections)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions-jsonl') })
  await ctx.plugin(SqliteQuery, { path: join(root, 'session-query.sqlite') })
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })

  class MockAdapter extends LlmAdapter {
    resolveModel(provider: string, model: string) {
      return Promise.resolve({ provider, id: model, name: model })
    }
    async *stream() {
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
  ctx.plugin(ApsisMemory, {
    enabled: opts?.enabled ?? true,
    sharePublicFacts: opts?.sharePublicFacts ?? true,
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: 'liora',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
  })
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
        '- 推送前务必等团子确认',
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
  it('returns preview for blank sessions, committed snapshot for started sessions, and enforces incognito / group / subagent / disabled isolation', async () => {
    const root = makeSandbox('e2e')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('liora')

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
        ['# Core Memory Snapshot', '- 团子喜欢干净克制的暗色玻璃', '- 夜间写代码偏爱安静节奏'].join(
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

      // 1. Blank foreground session -> preview (strictly read-only, no phantom directory creation for unknown agent)
      const previewResp = await host.postAction({
        action: 'get_session_opening_memory',
        sessionId: 's_blank_1',
        agentId: 'liora',
      })
      expect(previewResp.status).toBe(200)
      const preview = previewResp.body.result as SessionOpeningMemorySnapshot
      expect(preview.status).toBe('preview')
      expect(preview.mode).toBe('write')
      expect(preview.sharedFacts).toEqual(['主屏分辨率为 2560x1440'])
      expect(preview.coreMarkdown).toContain('团子喜欢干净克制的暗色玻璃')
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
      const incognitoSession = await host.ctx.sessions.create('s_incognito_1' as never)
      mem.setSessionMode(incognitoSession, 'incognito')
      const incognitoSnap = await mem.getSessionOpeningMemory(String(incognitoSession.id))
      expect(incognitoSnap.status).toBe('incognito')
      expect(incognitoSnap.mode).toBe('incognito')
      expect(incognitoSnap.coreMarkdown).toBe('')
      expect(incognitoSnap.sharedFacts).toEqual([])
      expect(incognitoSnap.handoffEntries).toEqual([])
      expect(incognitoSnap.soloAwaySummary).toBeNull()

      // 3. Group session -> group_ephemeral zero leak
      const groupSession = await host.ctx.sessions.create('s_group_1' as never)
      appendPluginRecord(groupSession, 'plugin:apsis-group-chat/session', {
        members: ['liora', 'clair'],
      })
      const groupSnap = await mem.getSessionOpeningMemory(String(groupSession.id))
      expect(groupSnap.status).toBe('group_ephemeral')
      expect(groupSnap.coreMarkdown).toBe('')
      expect(groupSnap.sharedFacts).toEqual([])

      // 4. Subagent session -> committed empty (never leaks foreground preview)
      const subagentSession = await host.ctx.sessions.create('s_subagent_1' as never, {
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
      await startedAgent.followup(createUserMessage('你好呀'))
      // Wait for mock turn completion
      for (let i = 0; i < 40 && startedAgent.status === 'running'; i += 1) {
        await sleep(25)
      }
      await sleep(50)
      // Mutate disk after commit to prove committed snapshot stays faithful
      writeFileSync(paths.coreFile, '# Core Memory Snapshot\n- 后续修改的新核心记忆\n', 'utf8')
      const committedSnap = await mem.getSessionOpeningMemory(String(startedAgent.session.id))
      expect(committedSnap.status).toBe('committed')
      expect(committedSnap.sharedFacts).toEqual(['主屏分辨率为 2560x1440'])
      expect(committedSnap.coreMarkdown).toContain('团子喜欢干净克制的暗色玻璃')
      expect(committedSnap.coreMarkdown).not.toContain('后续修改的新核心记忆')
      expect(committedSnap.coreMarkdown).not.toContain('Memory Recall & Tool Discipline')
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
})
