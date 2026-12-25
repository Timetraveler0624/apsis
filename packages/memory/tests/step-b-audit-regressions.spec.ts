import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MemorySessionDataService, SessionStore } from './_dsh-session-helper.js'
import ApsisMemory, {
  APSIS_SESSION_DELETED_EVENT,
  CasConflictError,
  appendAtomicItems,
  buildFrozenMemoryPromptSection,
  computeTimeWindowDisabledSeqRanges,
  MemoryIndexWorkerClient,
  MemoryTraceLogger,
  parseAtomicDocument,
  parseHandoffDocument,
  serializeAtomicDocument,
  serializeGrowthProposalRecords,
  type ApsisMemorySnapshot,
  type GrowthProposalRecord,
} from '../src/index.js'
import MemoryClientPlugin from '../src/client/index.js'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let current = initial
    const subs = new Set<() => void>()
    return {
      getSnapshot: () => current,
      set(next: T) {
        current = next
        for (const fn of subs) fn()
      },
      subscribe(fn: () => void) {
        subs.add(fn)
        return () => {
          subs.delete(fn)
        }
      },
    }
  },
}))

const baseReq = createRequire(
  realpathSync(
    join(
      dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      '../../bundle-app/node_modules/@deepseek-ai/dsh-base/package.json',
    ),
  ),
)

async function importDshBaseModule<T = any>(pkgName: string): Promise<T> {
  return (await import(pathToFileURL(baseReq.resolve(pkgName)).href)) as T
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const tempDirs: string[] = []
function makeSandbox(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `apsis-mem-stepb-${prefix}-`))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Ignore transient Windows handle lag
    }
  }
})

async function bootRealAgentHost(options: {
  readonly sandbox: string
  readonly enabledRef?: { value: boolean }
  readonly shareRef?: { value: boolean }
  readonly autoDreamRef?: { value: boolean }
  readonly defaultAgentId?: string
  readonly maxActiveWorkers?: number
  readonly bootSweepDelayMs?: number
  readonly replyForRequest?: (req: GenerateOptions) => string
}) {
  const { default: AgentLoop } = await importDshBaseModule('@deepseek-ai/dsh-agent-loop')
  const { default: SessionProjectionRegistry } = await importDshBaseModule(
    '@deepseek-ai/dsh-session-projection',
  )
  const NativeToolRegistry = await importDshBaseModule('@deepseek-ai/dsh-tool-registry-native')
  const ctx = new Context()
  const capturedRequests: GenerateOptions[] = []

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})

  class MockAdapter extends LlmAdapter {
    override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      return Promise.resolve({ provider, id: model, name: model })
    }
    async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
      capturedRequests.push(req)
      const text = options.replyForRequest?.(req) ?? '收到，没问题。'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 8 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(options.sandbox, 'storages'),
    yieldCooldownMs: 0,
  })

  const enabledRef = options.enabledRef ?? { value: true }
  const shareRef = options.shareRef ?? { value: true }
  const autoDreamRef = options.autoDreamRef ?? { value: false }

  ctx.plugin(child => {
    ApsisMemory.apply(child, {
      memoryRootDir: join(options.sandbox, 'memory'),
      externalIndexRootDir: join(options.sandbox, 'cache', 'memory-index'),
      externalModelsCacheDir: join(options.sandbox, 'cache', 'models'),
      externalTraceLogFile: join(options.sandbox, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: options.defaultAgentId ?? 'agent_alpha',
      embedding: { mode: 'disabled' },
      enabled: { get: () => enabledRef.value } as never,
      sharePublicFacts: { get: () => shareRef.value } as never,
      autoDreamOnIdle: { get: () => autoDreamRef.value } as never,
      ...(options.bootSweepDelayMs !== undefined ? { bootSweepDelayMs: options.bootSweepDelayMs } : {}),
      ...(options.maxActiveWorkers !== undefined
        ? ({ maxActiveWorkers: options.maxActiveWorkers } as Record<string, unknown>)
        : {}),
    })
  })

  await sleep(60)
  return {
    ctx,
    capturedRequests,
    enabledRef,
    shareRef,
    autoDreamRef,
    emitVolatileUpdate: () => {
      ;(ctx as unknown as { emit(ev: string): void }).emit('loader/volatile-update')
    },
  }
}

describe('Step B Audit Regressions (@apsis-ai/memory)', () => {
  it('M01: never leaks disabled-window or unclosed-turn dialogue into HANDOFF.md or next session request after re-enabling memory', async () => {
    const sandbox = makeSandbox('m01')
    const enabledRef = { value: false }
    const host = await bootRealAgentHost({
      sandbox,
      enabledRef,
      replyForRequest: () => '好的，我记下这个禁用区间的回复。',
    })

    try {
      const mem = host.ctx.apsisMemory
      const canary = 'M01_DISABLED_WINDOW_CANARY_9941'

      // 1. While memory is OFF, chat in resident Session A (write mode)
      const handleA = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m01-session-a'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      handleA.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `请记住测试暗语 ${canary}` }],
        }),
      )
      await handleA.agent.whenIdle()

      // Verify disabled-window was recorded on Session A
      const disabledRecs = handleA.agent.session
        .snapshotEvents()
        .map(ev => pluginRecordOf(ev))
        .filter(rec => rec?.type === 'plugin:apsis-memory/disabled-window')
      expect(disabledRecs.length).toBeGreaterThanOrEqual(1)

      // 2. Re-enable memory and open Session B -> triggers catchUpStaleHandoffsSafe scanning resident Session A!
      enabledRef.value = true
      host.emitVolatileUpdate()

      const handleB = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m01-session-b'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      handleB.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '开启新会话 B 打个招呼' }],
        }),
      )
      await handleB.agent.whenIdle()
      await sleep(80)

      // HANDOFF.md must NEVER contain Session A's disabled-window canary!
      const handoffPath = mem.topology.forAgent('agent_alpha').handoffFile
      const handoffContent = existsSync(handoffPath) ? readFileSync(handoffPath, 'utf8') : ''
      expect(handoffContent).not.toContain(canary)

      // 3. Open Session C -> frozen memory snapshot sent to LLM must NEVER contain canary!
      const handleC = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m01-session-c'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      handleC.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '会话 C 测试请求检查' }],
        }),
      )
      await handleC.agent.whenIdle()

      const reqC = host.capturedRequests.at(-1)!
      expect(JSON.stringify(reqC)).not.toContain(canary)

      // 4. Subsequent ENABLED turn in Session A IS allowed into HANDOFF.md, still excluding Turn 1's canary!
      const allowedText = 'M01_ENABLED_TURN_ALLOWED_2208'
      handleA.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `启用后的正常对话 ${allowedText}` }],
        }),
      )
      await handleA.agent.whenIdle()
      await sleep(80)

      const handoffAfterAllowed = readFileSync(handoffPath, 'utf8')
      expect(handoffAfterAllowed).toContain(allowedText)
      expect(handoffAfterAllowed).not.toContain(canary)

      // 5. Unclosed turn appended on Session A must NOT enter HANDOFF.md on syncSessionHandoff
      const unclosedCanary = 'M01_UNCLOSED_OPEN_TURN_7712'
      handleA.agent.session.append('turn/start', { turn: 99 })
      handleA.agent.session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: unclosedCanary }],
        }),
        { surfaceOp: 'append' },
      )
      mem.syncSessionHandoff(handleA.agent)
      expect(readFileSync(handoffPath, 'utf8')).not.toContain(unclosedCanary)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M02: sanitizes credentials in deterministic handoff, compaction handoff, quick notes, and pre-existing on-disk HANDOFF.md injection', async () => {
    const sandbox = makeSandbox('m02')
    const synthOpenAiKey = 'sk-proj-TestSyntheticKey0123456789ABCDEF'
    const synthGhToken = 'ghp_TestSyntheticGithubToken0123456789'
    const synthCompactionKey = 'sk-ant-TestCompactionSecret9876543210ZYX'
    const synthLegacyDiskKey = 'AIzaSyTestLegacyDiskSecret0123456789ABCD'

    const host = await bootRealAgentHost({
      sandbox,
      replyForRequest: () => `好的，已收到你的临时测试密钥 ${synthGhToken}。`,
    })

    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.forAgent('agent_alpha')

      // 1. Live turn containing synthetic keys -> HANDOFF.md must redact BOTH user & assistant keys
      const handleA = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m02-session-a'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      handleA.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `请帮我检查这段配置里的 ${synthOpenAiKey} 怎么写` }],
        }),
      )
      await handleA.agent.whenIdle()
      await sleep(80)

      const handoffAfterTurn = readFileSync(paths.handoffFile, 'utf8')
      expect(handoffAfterTurn).not.toContain(synthOpenAiKey)
      expect(handoffAfterTurn).not.toContain(synthGhToken)
      expect(handoffAfterTurn).toContain('[REDACTED_API_KEY]')
      expect(handoffAfterTurn).toContain('[REDACTED_TOKEN]')

      // 2. Compaction summary handoff must also sanitize before truncation
      ;(
        handleA.agent.session.append as (
          type: string,
          data: unknown,
        ) => unknown
      )('compaction/summary', {
        summary: [{ type: 'text', text: `压缩摘要提及 ${synthCompactionKey} 用于联调。` }],
        shadowedSeqs: [1, 2],
      })
      const handoffAfterCompaction = readFileSync(paths.handoffFile, 'utf8')
      expect(handoffAfterCompaction).not.toContain(synthCompactionKey)
      expect(handoffAfterCompaction).toContain('[REDACTED_API_KEY]')

      // 3. Quick notes must sanitize before writing BOTH inbox/quick_notes.md and items/facts_and_prefs.md
      await mem.addQuickNote(`开发环境配置了测试凭据 ${synthOpenAiKey} 供本地验证`, 'agent_alpha')
      const quickNotesRaw = readFileSync(paths.quickNotesFile, 'utf8')
      const factsRaw = readFileSync(paths.itemFiles.facts_and_prefs, 'utf8')
      expect(quickNotesRaw).not.toContain(synthOpenAiKey)
      expect(factsRaw).not.toContain(synthOpenAiKey)
      expect(quickNotesRaw).toContain('[REDACTED_API_KEY]')
      expect(factsRaw).toContain('[REDACTED_API_KEY]')

      // 4. Pre-existing legacy un-sanitized HANDOFF.md on disk MUST be re-sanitized before injection into next session!
      writeFileSync(
        paths.handoffFile,
        [
          '# Multi-Session Handoff',
          '',
          `## Session \`legacy-sess\` · 调试 ${synthLegacyDiskKey}`,
          '<!-- handoff session:legacy-sess seq:5 updated_at:2026-12-25T10:00:00.000Z -->',
          `- Summary: User: 旧交接残留 ${synthLegacyDiskKey}`,
          '',
        ].join('\n'),
        'utf8',
      )

      const parsedLegacy = parseHandoffDocument(readFileSync(paths.handoffFile, 'utf8'))
      const frozenPrompt = buildFrozenMemoryPromptSection({
        coreMarkdown: '',
        handoffDoc: parsedLegacy,
        currentSessionId: 'm02-session-next',
      })
      expect(frozenPrompt).not.toContain(synthLegacyDiskKey)
      expect(frozenPrompt).toContain('[REDACTED_API_KEY]')

      const handleB = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m02-session-b'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      handleB.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '继续下一个任务' }],
        }),
      )
      await handleB.agent.whenIdle()
      const reqB = host.capturedRequests.at(-1)!
      expect(JSON.stringify(reqB)).not.toContain(synthLegacyDiskKey)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M04: broadcast invalidates & rebuilds warmed sibling SQLite indexes when a source turn invalidates a shared fact', async () => {
    const sandbox = makeSandbox('m04')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_a' })

    try {
      const mem = host.ctx.apsisMemory
      const canary = 'M04_RETRACTED_SHARED_ORBIT_7731'

      // Seed a shared fact sourced from agent_a's session turn 1
      const sharedDoc = appendAtomicItems(parseAtomicDocument('# Shared Facts\n'), [
        {
          id: 'm_m04shared1',
          text: `主项目共享代号为 ${canary}，用于全团队对齐。`,
          src: ['s_m04-src-sess#t1'],
          proof: 1,
          since: '2026-12-25',
        },
      ])
      mem.cas.write(mem.topology.sharedFactsFile, serializeAtomicDocument(sharedDoc))

      // Warm BOTH agent_a and agent_b SQLite indexes!
      await mem.reconcileAgentIndex('agent_a', true)
      await mem.reconcileAgentIndex('agent_b', true)

      // Confirm agent_b currently finds the shared fact
      const beforeB = await mem.searchMemory({ query: canary, agentId: 'agent_b', includeShared: true })
      expect(beforeB.hits.map(h => h.itemId)).toContain('m_m04shared1')

      // Withdraw turn 1 on agent_a -> invalidates shared fact & broadcasts to agent_b!
      const rollbackRes = await mem.reconcileSessionTurnReplacement({
        sessionId: 'm04-src-sess',
        agentId: 'agent_a',
        replacedTurnNumbers: [1],
      })
      expect(rollbackRes.invalidatedItemIds).toContain('m_m04shared1')
      expect(rollbackRes.sharedFactsMutated).toBe(true)

      // Neither agent_a nor warmed agent_b may recall the invalidated shared fact!
      const afterA = await mem.searchMemory({ query: canary, agentId: 'agent_a', includeShared: true })
      const afterB = await mem.searchMemory({ query: canary, agentId: 'agent_b', includeShared: true })
      expect(afterA.hits.map(h => h.itemId)).not.toContain('m_m04shared1')
      expect(afterB.hits.map(h => h.itemId)).not.toContain('m_m04shared1')

      // Verify a brand-new real session for agent_b NEVER injects the retracted shared fact into LLM request!
      const handleB = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m04-agentb-new'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.bindSessionToAgent(handleB.agent.session, 'agent_b')
      handleB.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `请查询 ${canary}` }],
        }),
      )
      await handleB.agent.whenIdle()

      const reqB = host.capturedRequests.at(-1)!
      const recallMsgsB = reqB.messages.filter(
        m => (m.source as { kind?: string } | undefined)?.kind === 'apsis:memory-recall',
      )
      expect(JSON.stringify(recallMsgsB)).not.toContain(canary)
      expect(JSON.stringify(reqB.system ?? '')).not.toContain(canary)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M06: deletes single-source & prunes multi-source shared facts during session delete even while sharePublicFacts is OFF, preventing resurrection when re-enabled', async () => {
    const sandbox = makeSandbox('m06')
    const shareRef = { value: true }
    const host = await bootRealAgentHost({ sandbox, shareRef, defaultAgentId: 'agent_a' })

    try {
      const mem = host.ctx.apsisMemory
      const soloCanary = 'M06_SOLO_SHARED_CANARY_5519'
      const multiCanary = 'M06_MULTI_SHARED_CANARY_8824'
      const preserveCanary = 'M06_PRESERVED_SHARED_CANARY_3301'

      const sharedDoc = appendAtomicItems(parseAtomicDocument('# Shared Facts\n'), [
        {
          id: 'm_m06solo001',
          text: `独源共享事实：${soloCanary}`,
          src: ['s_m06-sess-del#t1'],
          proof: 1,
          since: '2026-12-25',
        },
        {
          id: 'm_m06multi01',
          text: `多源共享事实：${multiCanary}`,
          src: ['s_m06-sess-del#t2', 's_m06-sess-keep#t1'],
          proof: 2,
          since: '2026-12-25',
        },
        {
          id: 'm_m06pres001',
          text: `保留记忆模式共享事实：${preserveCanary}`,
          src: ['s_m06-sess-pres#t1'],
          proof: 1,
          since: '2026-12-25',
        },
      ])
      mem.cas.write(mem.topology.sharedFactsFile, serializeAtomicDocument(sharedDoc))
      await mem.reconcileAgentIndex('agent_a', true)
      await mem.reconcileAgentIndex('agent_b', true)

      // Turn OFF shared memory reading toggle!
      shareRef.value = false
      host.emitVolatileUpdate()

      // Delete s_m06-sess-del (normal cascade, preserveMemory=false) while sharePublicFacts is OFF
      const delRes = await mem.deleteSessionCascade('m06-sess-del', { agentId: 'agent_a' })
      expect(delRes.deletedItemIds).toContain('m_m06solo001')
      expect(delRes.prunedMultiSourceItemIds).toContain('m_m06multi01')

      // Delete s_m06-sess-pres WITH preserveMemory=true -> MUST NOT delete shared fact!
      const presRes = await mem.deleteSessionCascade('m06-sess-pres', {
        agentId: 'agent_a',
        preserveMemory: true,
      })
      expect(presRes.deletedItemIds).toHaveLength(0)

      // Turn shared memory BACK ON -> solo canary MUST NOT resurrect for agent_b!
      shareRef.value = true
      host.emitVolatileUpdate()

      const resSolo = await mem.searchMemory({ query: soloCanary, agentId: 'agent_b', includeShared: true })
      expect(resSolo.hits.map(h => h.itemId)).not.toContain('m_m06solo001')

      const resMulti = await mem.searchMemory({ query: multiCanary, agentId: 'agent_b', includeShared: true })
      expect(resMulti.hits.map(h => h.itemId)).toContain('m_m06multi01')

      const resPres = await mem.searchMemory({ query: preserveCanary, agentId: 'agent_b', includeShared: true })
      expect(resPres.hits.map(h => h.itemId)).toContain('m_m06pres001')

      // Verify multi-source item on disk now only cites `s_m06-sess-keep#t1`
      const diskShared = readFileSync(mem.topology.sharedFactsFile, 'utf8')
      expect(diskShared).not.toContain(soloCanary)
      expect(diskShared).toContain('s_m06-sess-keep#t1')
      expect(diskShared).not.toContain('s_m06-sess-del')
      expect(diskShared).toContain(preserveCanary)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M08 / D2-02: withholds manual remember plaintext from traces, scrubs recall hits on forget, scrubs active+rotated logs on purgeAgentMemory, and rejects missing-agentId rows', async () => {
    const sandbox = makeSandbox('m08')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'default' })

    try {
      const mem = host.ctx.apsisMemory
      const privateCanary = 'M08_PRIVATE_MANUAL_MEMO_6642'
      const otherAgentCanary = 'M08_OTHER_AGENT_SAFE_1102'

      // 1. Manual remember (no sessionId) must NOT log plaintext body
      const savedX = await mem.rememberActionItem({
        agentId: 'agent_x',
        text: `秘密私密信息：${privateCanary}`,
        category: 'facts_and_prefs',
      })
      expect(savedX.saved).toBe(true)
      const traceRawAfterRemember = readFileSync(mem.topology.externalTraceLogFile, 'utf8')
      expect(traceRawAfterRemember).not.toContain(privateCanary)
      expect(traceRawAfterRemember).toContain(savedX.itemId!)

      // 2. Unit-test MemoryTraceLogger directly for recall hit scrubbing, rotated `.prev.jsonl` purge, and missing agentId filter
      const isolatedTracePath = join(sandbox, 'logs', 'isolated-trace.jsonl')
      const logger = new MemoryTraceLogger(isolatedTracePath, { maxBytes: 16_384 })
      logger.record({
        kind: 'recall',
        agentId: 'agent_x',
        sessionId: 'sess-x',
        action: 'pre_step',
        outcome: 'hit',
        queryPreview: '查询忘记的秘密',
        details: {
          hitCount: 1,
          hits: [{ itemId: 'm_forget_me', score: 0.9, channel: 'fts', category: 'facts_and_prefs' }],
        },
      })
      logger.record({
        kind: 'error',
        action: 'global_err',
        outcome: 'failed',
        details: { message: 'missing agentId record' },
      })
      logger.record({
        kind: 'recall',
        agentId: 'agent_y',
        sessionId: 'sess-y',
        action: 'pre_step',
        outcome: 'hit',
        queryPreview: otherAgentCanary,
        details: {
          hitCount: 1,
          hits: [{ itemId: 'm_keep_y', score: 0.85, channel: 'fts', category: 'facts_and_prefs' }],
        },
      })

      // readRecent({ agentId: 'agent_x' }) MUST NOT return rows missing `agentId`!
      const recentX = logger.readRecent({ agentId: 'agent_x' })
      expect(recentX.every(r => r.agentId === 'agent_x')).toBe(true)
      expect(recentX.some(r => r.action === 'global_err')).toBe(false)

      // scrubItems MUST scrub `recall` `details.hits[].itemId`!
      const scrubbed = logger.scrubItems(['m_forget_me'])
      expect(scrubbed).toBeGreaterThanOrEqual(1)
      expect(logger.readRecent({ agentId: 'agent_x' })).toHaveLength(0)
      expect(readFileSync(isolatedTracePath, 'utf8')).not.toContain('m_forget_me')

      // 3. Seed BOTH active AND rotated `.prev.jsonl` for `agent_x` & `agent_y`, then call `purgeAgentMemory('agent_x')`
      const prevTracePath = mem.topology.externalTraceLogFile.replace(/\.jsonl$/, '.prev.jsonl')
      mkdirSync(dirname(prevTracePath), { recursive: true })
      writeFileSync(
        prevTracePath,
        [
          JSON.stringify({
            ts: new Date().toISOString(),
            kind: 'recall',
            agentId: 'agent_x',
            queryPreview: `轮转旧日志泄露 ${privateCanary}`,
          }),
          JSON.stringify({
            ts: new Date().toISOString(),
            kind: 'recall',
            agentId: 'agent_y',
            action: 'pre_step',
            outcome: 'hit',
            queryPreview: otherAgentCanary,
            details: { hitCount: 1, hits: [{ itemId: 'm_keep_y_prev', score: 0.88 }] },
          }),
          '',
        ].join('\n'),
        'utf8',
      )

      const purgeRes = await mem.purgeAgentMemory('agent_x', { allowActiveProfile: true })
      expect(purgeRes.memoryDirRemoved).toBe(true)

      const tracesXAfterPurge = mem.readDiagnosticTraces({ agentId: 'agent_x' })
      expect(JSON.stringify(tracesXAfterPurge)).not.toContain(privateCanary)
      expect(JSON.stringify(tracesXAfterPurge)).not.toContain(savedX.itemId!)
      expect(readFileSync(prevTracePath, 'utf8')).not.toContain(privateCanary)
      // Other agent's trace entry survives, while legacy `queryPreview` plaintext is stripped on disk & read (`M08`)!
      expect(readFileSync(prevTracePath, 'utf8')).toContain('m_keep_y_prev')
      expect(readFileSync(prevTracePath, 'utf8')).not.toContain(otherAgentCanary)
      const tracesYAfterPurge = mem.readDiagnosticTraces({ agentId: 'agent_y' })
      expect(tracesYAfterPurge.length).toBeGreaterThanOrEqual(1)
      expect(tracesYAfterPurge.every(t => t.queryPreview === undefined)).toBe(true)
      expect(tracesYAfterPurge.some(t => t.queryLength === otherAgentCanary.length)).toBe(true)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M03: tags inbox/quick_notes.md with itemId, removes forgotten/deleted notes from quick_notes.md & exports, and preserves legacy untagged lines', async () => {
    const sandbox = makeSandbox('m03')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_alpha' })

    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('agent_alpha')
      const noteText = 'M03_FORGETTABLE_QUICK_NOTE_4410'
      const legacyOnlyText = 'M03_LEGACY_UNTAGGED_SAME_LINE'

      // Seed a legacy untagged line BEFORE adding tagged quick notes
      mem.cas.write(
        paths.quickNotesFile,
        `# Quick Notes Inbox\n\n- [2026-12-01] ${noteText}\n- [2026-12-02] ${legacyOnlyText}\n`,
      )

      const added = await mem.addQuickNote(noteText, 'agent_alpha')
      const quickBefore = mem.readMemoryFile('inbox/quick_notes.md', 'agent_alpha').content
      expect(quickBefore).toContain(`<!-- id:${added.itemId} -->`)

      // Forget the tagged item -> tagged line disappears, legacy untagged line is NOT mistakenly deleted!
      const forgetRes = await mem.forgetItem(added.itemId, { agentId: 'agent_alpha' })
      expect(forgetRes.found).toBe(true)

      const quickAfterForget = mem.readMemoryFile('inbox/quick_notes.md', 'agent_alpha').content
      expect(quickAfterForget).not.toContain(`<!-- id:${added.itemId} -->`)
      expect(quickAfterForget).toContain(`- [2026-12-01] ${noteText}`)
      expect(quickAfterForget).toContain(legacyOnlyText)

      // Add a session-scoped quick note, then delete the session -> quick note line disappears from quick_notes.md AND exported bundle!
      const sessionNoteText = 'M03_SESSION_CASCADE_NOTE_9090'
      const sessNote = await mem.addQuickNote(sessionNoteText, 'agent_alpha', 'm03-sess-del')
      expect(mem.readMemoryFile('inbox/quick_notes.md', 'agent_alpha').content).toContain(
        `<!-- id:${sessNote.itemId} -->`,
      )

      await mem.deleteSessionCascade('m03-sess-del', { agentId: 'agent_alpha' })
      const quickAfterCascade = mem.readMemoryFile('inbox/quick_notes.md', 'agent_alpha').content
      expect(quickAfterCascade).not.toContain(sessionNoteText)
      expect(quickAfterCascade).not.toContain(sessNote.itemId)

      const exportDir = join(sandbox, 'export-m03')
      mem.exportBundle(exportDir, 'agent_alpha')
      const exportedQuick = readFileSync(
        join(exportDir, 'agents', 'agent_alpha', 'inbox', 'quick_notes.md'),
        'utf8',
      )
      expect(exportedQuick).not.toContain(sessionNoteText)
      expect(exportedQuick).not.toContain(added.itemId)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('D2-05: disabling autoDreamOnIdle alone does NOT cancel pending background daily archive tasks in pendingAutoMaintenanceTasks', async () => {
    const sandbox = makeSandbox('d2-05')
    const enabledRef = { value: true }
    const autoDreamRef = { value: true }

    // Pre-seed an expired (>30 days old) invalidated item BEFORE boot so the real boot sweep
    // invokes `maybeScheduleDailyExpiredArchiveQuietly` -> `archiveExpiredItemsInternal({ backgroundAuto: true })`
    // and registers the task handle in `pendingAutoMaintenanceTasks`!
    const itemsDir = join(sandbox, 'memory', 'agents', 'agent_alpha', 'items')
    mkdirSync(itemsDir, { recursive: true })
    writeFileSync(
      join(itemsDir, 'facts_and_prefs.md'),
      '# Facts & Preferences\n\n- [已失效] 已过期的旧偏好，等待每日自动归档。 <!-- id:m_d205old1 src:s_old#t1 since:2026-01-01 invalid_at:2026-01-10 -->\n',
      'utf8',
    )

    const host = await bootRealAgentHost({
      sandbox,
      enabledRef,
      autoDreamRef,
      defaultAgentId: 'agent_alpha',
      bootSweepDelayMs: 600,
    })

    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.forAgent('agent_alpha')

      const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 2500): Promise<void> => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (predicate()) return
          await sleep(25)
        }
        throw new Error(`Timed out waiting for: ${label}`)
      }

      // Hold the single-concurrency scheduler slot BEFORE the 600ms boot sweep fires so the real
      // background `memory:archive-expired` task sits queued inside `pendingAutoMaintenanceTasks`!
      let releaseBlocker: (() => void) | undefined
      try {
        let blockerRunning = false
        void host.ctx.apsisCoreInfra.enqueueTask({
          kind: 'test:blocker',
          label: 'Block scheduler slot briefly',
          scopeKey: 'agent:agent_alpha',
          priority: 'high',
          visibility: 'internal',
          preemptible: false,
          async run() {
            blockerRunning = true
            await new Promise<void>(r => {
              releaseBlocker = r
            })
          },
        })
        await waitUntil(() => blockerRunning, 'blockerStarted', 1500)

        // Wait until the real background daily archive task is queued inside `pendingAutoMaintenanceTasks`
        await waitUntil(
          () =>
            host.ctx.apsisCoreInfra
              .getSnapshot()
              .scheduler.queuedTasks.some(t => t.kind === 'memory:archive-expired'),
          'memory:archive-expired queued',
          2000,
        )

        // Toggle ONLY `autoDreamOnIdle` OFF while memory stays ENABLED!
        autoDreamRef.value = false
        host.emitVolatileUpdate()
        await sleep(60)

        // Must NOT have been cancelled by turning off `autoDreamOnIdle`!
        const schedAfterToggle = host.ctx.apsisCoreInfra.getSnapshot().scheduler
        expect(schedAfterToggle.stats.cancelledCount).toBe(0)
        expect(
          schedAfterToggle.queuedTasks.some(t => t.kind === 'memory:archive-expired'),
        ).toBe(true)

        // Release blocker -> background daily archive MUST complete and archive `m_d205old1`!
        releaseBlocker?.()
        releaseBlocker = undefined

        await waitUntil(
          () =>
            host.ctx.apsisCoreInfra
              .getSnapshot()
              .scheduler.recentFinishedTasks.some(
                t => t.kind === 'memory:archive-expired' && t.status === 'completed',
              ),
          'memory:archive-expired completed',
          2500,
        )

        const archiveFile = join(paths.archiveDir, 'facts_and_prefs.md')
        expect(existsSync(archiveFile)).toBe(true)
        expect(readFileSync(archiveFile, 'utf8')).toContain('m_d205old1')
      } finally {
        releaseBlocker?.()
      }
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M05: lazily starts SQLite workers on first use, enforces active worker cap, and releases workers when memory is disabled', async () => {
    const sandbox = makeSandbox('m05')
    const enabledRef = { value: true }

    // Pre-create 6 agent partitions on disk before booting
    for (let i = 1; i <= 6; i += 1) {
      const agentDir = join(sandbox, 'memory', 'agents', `partner_${String(i)}`, 'items')
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(
        join(agentDir, 'facts_and_prefs.md'),
        `# Facts\n\n- 分区 ${String(i)} 的初始事实条目。\n`,
        'utf8',
      )
    }

    const host = await bootRealAgentHost({
      sandbox,
      enabledRef,
      defaultAgentId: 'partner_1',
      maxActiveWorkers: 2,
    })

    try {
      const mem = host.ctx.apsisMemory
      // 1. At boot, ZERO SQLite files / workers were eagerly spawned for the 6 partitions!
      for (let i = 1; i <= 6; i += 1) {
        expect(existsSync(mem.topology.forAgent(`partner_${String(i)}`).sqliteIndexFile)).toBe(false)
      }
      // Snapshot still reports accurate plaintext item counts without spawning workers!
      const bootSnap = mem.getSnapshot()
      expect(bootSnap.agents.partner_1?.indexStats.activeItemCount).toBe(1)
      expect(bootSnap.agents.partner_6?.indexStats.activeItemCount).toBe(1)

      // 2. Track live disposals as we touch 4 partitions sequentially with cap = 2
      const disposeSpy = vi.spyOn(MemoryIndexWorkerClient.prototype, 'dispose')
      await mem.reconcileAgentIndex('partner_1', false, false)
      await mem.reconcileAgentIndex('partner_2', false, false)
      expect(disposeSpy).toHaveBeenCalledTimes(0)

      // Accessing partner_3 & partner_4 must evict LRU idle workers to respect maxActiveWorkers = 2
      await mem.reconcileAgentIndex('partner_3', false, false)
      await mem.reconcileAgentIndex('partner_4', false, false)
      await sleep(60)
      expect(disposeSpy.mock.calls.length).toBeGreaterThanOrEqual(2)

      // 3. Disabling memory via volatile update disposes remaining active workers!
      const disposalsBeforeDisable = disposeSpy.mock.calls.length
      enabledRef.value = false
      host.emitVolatileUpdate()
      await sleep(80)
      expect(disposeSpy.mock.calls.length).toBeGreaterThanOrEqual(disposalsBeforeDisable + 2)
      disposeSpy.mockRestore()
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('M07: reports remote embedding apiUsage for BOTH search-triggered backfill (sync wait & queued) and query without duplicate counting', async () => {
    const sandbox = makeSandbox('m07')
    let remoteEmbedCalls = 0
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        remoteEmbedCalls += 1
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] }
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input)]
        const data = inputs.map((_, idx) => ({
          index: idx,
          embedding: [0.6, 0.8, 0.0, 0.0],
        }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data,
            usage: { prompt_tokens: inputs.length * 11, total_tokens: inputs.length * 11 },
          }),
        )
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const apiBaseUrl = `http://127.0.0.1:${String(addr.port)}/v1`

    const usages: Array<{ promptTokens: number; batchId?: string }> = []
    const worker = new MemoryIndexWorkerClient('m07_agent', join(sandbox, 'm07.sqlite'), {
      modelsCacheDir: join(sandbox, 'models'),
      embeddingConfig: {
        mode: 'openai_compatible',
        apiBaseUrl,
        apiKey: 'sk-local-test',
        apiModel: 'mock-embed-v1',
      },
      onEmbeddingUsage(usage) {
        usages.push({ promptTokens: usage.promptTokens, ...(usage.batchId ? { batchId: usage.batchId } : {}) })
      },
    })

    try {
      // Sync 1 item WITHOUT pre-computing its vector
      await worker.syncFiles(
        [
          {
            relPath: 'items/facts_and_prefs.md',
            sha256: 'sha-m07-1',
            scope: 'agent',
            category: 'facts_and_prefs',
            items: [
              {
                id: 'm_m07item1',
                text: '星回使用远程向量模型验证计量上报。',
                src: ['s_m07#t1'],
                since: '2026-12-25',
              },
            ],
          },
        ],
        true,
      )

      // Path A: `allowDownloadWait: true` triggers inline syncEmbeddings backfill + query embedding -> 2 HTTP calls, 2 usage reports!
      await worker.searchHybrid({
        query: '远程向量计量',
        allowDownloadWait: true,
        timeoutMs: 3000,
      })
      expect(remoteEmbedCalls).toBe(2)
      expect(usages).toHaveLength(2)
      expect(new Set(usages.map(u => u.batchId)).size).toBe(2)

      // Path B: Add a second unvectorized item and search with `allowDownloadWait: false` -> triggers queued background backfill!
      await worker.syncFiles(
        [
          {
            relPath: 'items/facts_and_prefs.md',
            sha256: 'sha-m07-2',
            scope: 'agent',
            category: 'facts_and_prefs',
            items: [
              {
                id: 'm_m07item1',
                text: '星回使用远程向量模型验证计量上报。',
                src: ['s_m07#t1'],
                since: '2026-12-25',
              },
              {
                id: 'm_m07item2',
                text: '后台补齐向量也需要完整写入用量账本。',
                src: ['s_m07#t2'],
                since: '2026-12-25',
              },
            ],
          },
        ],
        false,
      )
      await worker.searchHybrid({
        query: '后台补齐用量',
        allowDownloadWait: false,
        timeoutMs: 3000,
      })
      await sleep(150)
      // Total HTTP calls = 2 (Path A) + 1 (Path B query) + 1 (Path B background backfill) = 4; usage count MUST match 1:1!
      expect(remoteEmbedCalls).toBe(4)
      expect(usages).toHaveLength(4)
      expect(new Set(usages.map(u => u.batchId)).size).toBe(4)
    } finally {
      await worker.dispose()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('D2-10 + D2-11/M09 + D2-14: /memory search cold-hydrates, /memory proposals filters legacy user_to_agent & localizes help/responses, and purge clears dailyArchivedAgents prefix', async () => {
    const sandbox = makeSandbox('d2-10-m09')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_cmd' })

    let registeredCommand:
      | {
          readonly description?: string
          readonly input?: { readonly hint?: string }
          handler(args: { agent: unknown; rawInput: string }): Promise<{ kind: string; text: string }>
        }
      | undefined
    host.ctx.provide('locale' as never, { current: () => 'zh-CN' } as never)
    host.ctx.provide('commands' as never, {
      register(def: typeof registeredCommand) {
        registeredCommand = def
        return () => {}
      },
    } as never)
    await sleep(40)

    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('agent_cmd')

      // Seed plaintext WITHOUT prior reconcileAgentIndex (cold start!)
      mem.cas.write(
        paths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Facts\n'), [
            {
              id: 'm_coldcmd1',
              text: '冷启动命令检索测试标记：ZEPHYR_COLD_981',
              src: ['manual'],
              since: '2026-12-25',
            },
          ]),
        ),
      )

      // Seed both legacy pending `user_to_agent` and active `agent_to_user` proposals
      const nowIso = new Date().toISOString()
      const proposals: GrowthProposalRecord[] = [
        {
          id: 'gp_old_u2a',
          direction: 'user_to_agent',
          status: 'pending',
          createdAt: nowIso,
          updatedAt: nowIso,
          title: '旧反向提案不可审批',
          summary: '旧反向摘要',
          evidenceSrc: ['manual'],
          userApproved: true,
          agentApproved: false,
        },
        {
          id: 'gp_new_a2u',
          direction: 'agent_to_user',
          status: 'pending',
          createdAt: nowIso,
          updatedAt: nowIso,
          title: '新单向成长建议',
          summary: '新单向摘要',
          evidenceSrc: ['s_1#t1'],
          userApproved: false,
          agentApproved: true,
          targetRelPath: 'cognition/self.md',
        },
      ]
      mem.cas.write(paths.growthProposalsFile, serializeGrowthProposalRecords(proposals))

      // Re-trigger command registration with zh locale by checking registered handler
      expect(registeredCommand).toBeDefined()
      expect(registeredCommand?.description).toContain('proposal-accept')
      expect(registeredCommand?.description).toContain('proposal-reject')
      expect(registeredCommand?.input?.hint).toContain('proposal-accept')

      const fakeAgent = {
        id: 'cmd-sess',
        session: {
          id: 'cmd-sess',
          header: { id: 'cmd-sess' },
          snapshotEvents: () => [],
        },
      }

      // 1. D2-10: `/memory search` on cold-start agent MUST hydrate & find the item!
      const searchRes = await registeredCommand!.handler({
        agent: fakeAgent,
        rawInput: 'search ZEPHYR_COLD_981',
      })
      expect(searchRes.kind).toBe('success')
      expect(searchRes.text).toContain('m_coldcmd1')

      // 2. D2-11/M09: `/memory proposals` hides legacy pending `user_to_agent`, omits dead `agent:true`, and lists `gp_new_a2u`
      const propRes = await registeredCommand!.handler({
        agent: fakeAgent,
        rawInput: 'proposals',
      })
      expect(propRes.kind).toBe('success')
      expect(propRes.text).toContain('gp_new_a2u')
      expect(propRes.text).not.toContain('gp_old_u2a')
      expect(propRes.text).not.toContain('agent:')

      // 3. Unknown subcommand help lists `proposal-accept` & `proposal-reject` in Chinese
      const helpRes = await registeredCommand!.handler({
        agent: fakeAgent,
        rawInput: 'nonexistent-cmd',
      })
      expect(helpRes.kind).toBe('error')
      expect(helpRes.text).toContain('proposal-accept')
      expect(helpRes.text).toContain('proposal-reject')
      expect(helpRes.text).toContain('未知子命令')

      // 4. D2-14 + Y03: deleteSessionCascade emits `apsis-session/deleted` after disk purge
      const deletedEvents: string[] = []
      ;(host.ctx as unknown as { on(e: string, cb: (sid: string) => void): () => void }).on(
        APSIS_SESSION_DELETED_EVENT,
        sid => deletedEvents.push(String(sid)),
      )
      await mem.deleteSessionCascade('m09-ephemeral-del', { agentId: 'agent_cmd' })
      expect(deletedEvents).toContain('m09-ephemeral-del')
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('C03: invalidates in-flight direct snapshot fetch when switching to shared core-infra SSE stream so stale v1 cannot overwrite v10', async () => {
    const ctx = new Context()
    const origFetch = globalThis.fetch

    let resolveStaleFetch!: (val: Response) => void
    const staleFetchStarted = new Promise<void>(resolve => {
      globalThis.fetch = vi.fn().mockImplementation(
        () =>
          new Promise<Response>(r => {
            resolveStaleFetch = r
            resolve()
          }),
      ) as unknown as typeof fetch
    })

    ctx.provide('slots' as never, {
      provideRoot: () => {},
      inject: () => {},
      register: () => () => {},
    } as never)
    ctx.provide('locale' as never, {
      register: () => () => {},
      bind: () => (k: string) => k,
    } as never)
    ctx.provide('configForms' as never, {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => true,
      }),
    } as never)

    try {
      // 1. Mount memory client BEFORE core-infra client -> starts direct fetch (v1)
      ctx.plugin(MemoryClientPlugin)
      await staleFetchStarted

      // 2. Mount shared core-infra SSE client -> pushes newer snapshot (revision = 10)
      const sharedSubs = new Set<() => void>()
      let sharedSnap: ApsisMemorySnapshot | null = {
        revision: 10,
        enabled: true,
        defaultAgentId: 'default',
        defaultSessionMemoryMode: 'write',
        sharePublicFacts: true,
        journalRolloverHour: 4,
        memoryRootDir: '/tmp/mem',
        externalIndexDir: '/tmp/idx',
        watcherActive: true,
        conflictFiles: [],
        lastError: null,
        sessionModes: {},
        sessionModeReasons: {},
        sessionAgentBindings: {},
        pendingDeleteSessionIds: [],
        durableGroupSessionIds: [],
        durableForkSessionIds: [],
        agents: {},
      }
      const sharedTopicStore = {
        getSnapshot: () => sharedSnap,
        set(next: ApsisMemorySnapshot | null) {
          sharedSnap = next
          for (const fn of sharedSubs) fn()
        },
        subscribe(fn: () => void) {
          sharedSubs.add(fn)
          return () => {
            sharedSubs.delete(fn)
          }
        },
      }
      ctx.provide('apsisCoreInfraClient' as never, {
        topicStore: () => sharedTopicStore,
        refresh: async () => {},
      } as never)
      await sleep(30)

      expect(ctx.apsisMemoryClient.store.getSnapshot()?.revision).toBe(10)

      // 3. Now resolve the earlier in-flight direct fetch with stale revision = 1!
      resolveStaleFetch(
        new Response(
          JSON.stringify({
            revision: 1,
            enabled: true,
            defaultAgentId: 'default',
            defaultSessionMemoryMode: 'write',
            sharePublicFacts: true,
            journalRolloverHour: 4,
            memoryRootDir: '/tmp/mem',
            externalIndexDir: '/tmp/idx',
            watcherActive: true,
            conflictFiles: [],
            lastError: null,
            sessionModes: {},
            sessionModeReasons: {},
            sessionAgentBindings: {},
            pendingDeleteSessionIds: [],
            durableGroupSessionIds: [],
            durableForkSessionIds: [],
            agents: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await sleep(30)

      // Stale v1 MUST NOT overwrite fresh shared v10!
      expect(ctx.apsisMemoryClient.store.getSnapshot()?.revision).toBe(10)
    } finally {
      globalThis.fetch = origFetch
      await ctx.fiber.dispose()
    }
  })

  it('#8 (M01): excludes a turn when memory is toggled OFF and back ON mid-turn (span intersection + active-turn enrollment + compaction handoff)', async () => {
    // 1. Direct unit check on span intersection vs endpoint-only bug
    const syntheticEvents = [
      { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 1 } },
      { type: 'turn/end', seq: 4, time: 2_500, data: { turn: 1 } },
      { type: 'turn/start', seq: 5, time: 2_600, data: { turn: 2 } },
      { type: 'turn/end', seq: 8, time: 3_000, data: { turn: 2 } },
    ] as unknown as readonly import('@deepseek-ai/dsh-session').SessionEvent[]
    // Disabled strictly inside Turn 1 (`[1500, 2000]`) -> Turn 1 MUST be excluded, Turn 2 MUST remain allowed!
    expect(computeTimeWindowDisabledSeqRanges(syntheticEvents, [[1_500, 2_000]])).toEqual([[1, 4]])
    // Turn starting right at re-enable boundary `2000` is NOT falsely excluded
    const boundaryEvents = [
      { type: 'turn/start', seq: 1, time: 2_000, data: { turn: 1 } },
      { type: 'turn/end', seq: 3, time: 2_200, data: { turn: 1 } },
    ] as unknown as readonly import('@deepseek-ai/dsh-session').SessionEvent[]
    expect(computeTimeWindowDisabledSeqRanges(boundaryEvents, [[1_500, 2_000]])).toEqual([])

    // 2. Real AgentLoop mid-turn blink OFF -> ON before `turn/end`
    const sandbox = makeSandbox('m01-midturn-blink')
    const enabledRef = { value: true }
    let releaseTurn1Stream: (() => void) | undefined
    let turn1StreamStarted!: () => void
    const turn1StreamStartedP = new Promise<void>(r => {
      turn1StreamStarted = r
    })
    let streamCount = 0

    const { default: AgentLoop } = await importDshBaseModule('@deepseek-ai/dsh-agent-loop')
    const { default: SessionProjectionRegistry } = await importDshBaseModule(
      '@deepseek-ai/dsh-session-projection',
    )
    const NativeToolRegistry = await importDshBaseModule('@deepseek-ai/dsh-tool-registry-native')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, {})

    const midTurnAssistantCanary = 'M01_MIDTURN_ASSISTANT_SECRET_6204'
    class PausingMockAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      async *stream(): AsyncIterable<StreamChunk> {
        streamCount += 1
        if (streamCount === 1) {
          turn1StreamStarted()
          await new Promise<void>(r => {
            releaseTurn1Stream = r
          })
        }
        const text =
          streamCount === 1
            ? `好的，记住 ${midTurnAssistantCanary}。`
            : '这是完全启用期间的正常回复。'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 16, outputTokens: 8 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new PausingMockAdapter()))
    ctx.plugin(ApsisCoreInfra, {
      storageDir: join(sandbox, 'storages'),
      yieldCooldownMs: 0,
    })
    ctx.plugin(child => {
      ApsisMemory.apply(child, {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
        externalModelsCacheDir: join(sandbox, 'cache', 'models'),
        externalTraceLogFile: join(sandbox, 'logs', 'memory-trace.jsonl'),
        defaultAgentId: 'agent_alpha',
        embedding: { mode: 'disabled' },
        enabled: { get: () => enabledRef.value } as never,
        autoDreamOnIdle: { get: () => false } as never,
      })
    })
    await sleep(60)

    try {
      const mem = ctx.apsisMemory
      const emitVolatileUpdate = () => {
        ;(ctx as unknown as { emit(ev: string): void }).emit('loader/volatile-update')
      }
      const userCanary = 'M01_MIDTURN_USER_SECRET_8491'
      const compactionCanary = 'M01_MIDTURN_COMPACTION_SUMMARY_3319'

      const handleA = await ctx.agents.create({
        sessionId: brandString<SessionId>('m01-blink-a'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })

      // Start Turn 1 with memory ON -> pause mid-turn inside LLM stream
      handleA.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `单回合中途关闭测试暗语 ${userCanary}` }],
        }),
      )
      await turn1StreamStartedP

      // Toggle memory OFF then back ON strictly INSIDE Turn 1!
      await sleep(10)
      enabledRef.value = false
      emitVolatileUpdate()
      await sleep(15)
      enabledRef.value = true
      emitVolatileUpdate()
      await sleep(10)

      // Resume Turn 1 -> finishes while memory is ON!
      releaseTurn1Stream?.()
      await handleA.agent.whenIdle()
      await sleep(80)

      // 1. Disabled-window record MUST be stamped for Turn 1
      const disabledRecs = handleA.agent.session
        .snapshotEvents()
        .map(ev => pluginRecordOf(ev))
        .filter(rec => rec?.type === 'plugin:apsis-memory/disabled-window')
      expect(disabledRecs.length).toBeGreaterThanOrEqual(1)

      // 2. Neither turn-end handoff, manual syncSessionHandoff, nor opening Session B may leak Turn 1!
      mem.syncSessionHandoff(handleA.agent)
      const handoffPath = mem.topology.forAgent('agent_alpha').handoffFile
      const handoffAfterTurn1 = existsSync(handoffPath) ? readFileSync(handoffPath, 'utf8') : ''
      expect(handoffAfterTurn1).not.toContain(userCanary)
      expect(handoffAfterTurn1).not.toContain(midTurnAssistantCanary)

      // 3. Compaction summary shadowing Turn 1 MUST reuse the exact same filter and refuse writing!
      const turn1EndSeq = Number(handleA.agent.session.seq)
      ;(handleA.agent.session.append as (type: string, data: unknown) => unknown)(
        'compaction/summary',
        {
          summary: [{ type: 'text', text: `压缩摘要包含 ${compactionCanary}` }],
          shadowedRange: { start: 1, end: turn1EndSeq },
          shadowedSeqs: [1, turn1EndSeq],
        },
      )
      const handoffAfterCompaction = existsSync(handoffPath) ? readFileSync(handoffPath, 'utf8') : ''
      expect(handoffAfterCompaction).not.toContain(compactionCanary)
      expect(handoffAfterCompaction).not.toContain(userCanary)

      // 4. Subsequent fully-enabled Turn 2 IS allowed into HANDOFF.md, still excluding Turn 1!
      const allowedTurn2Canary = 'M01_CLEAN_TURN2_ALLOWED_5501'
      handleA.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `第二轮正常内容 ${allowedTurn2Canary}` }],
        }),
      )
      await handleA.agent.whenIdle()
      await sleep(80)

      const handoffAfterTurn2 = readFileSync(handoffPath, 'utf8')
      expect(handoffAfterTurn2).toContain(allowedTurn2Canary)
      expect(handoffAfterTurn2).not.toContain(userCanary)
      expect(handoffAfterTurn2).not.toContain(midTurnAssistantCanary)
      expect(handoffAfterTurn2).not.toContain(compactionCanary)
    } finally {
      releaseTurn1Stream?.()
      await ctx.fiber.dispose()
    }
  })

  it('#9 (M04/M06): interleaved A/B turn replacements & governance writes under single-concurrency scheduler all succeed with zero StaleGenerationError', async () => {
    const sandbox = makeSandbox('m04-interleaved-ab')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_a' })

    try {
      const mem = host.ctx.apsisMemory
      const pathsA = mem.topology.ensureAgentScaffold('agent_a')
      const pathsB = mem.topology.ensureAgentScaffold('agent_b')

      const sharedCanaryA = 'M04_INTERLEAVED_SHARED_A_9101'
      const privCanaryB = 'M04_INTERLEAVED_PRIV_B_9102'
      const forgetCanaryB = 'M04_INTERLEAVED_FORGET_B_9103'

      mem.cas.write(
        mem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Shared Facts\n'), [
            {
              id: 'm_inter_sh_a',
              text: `共享事实 A：${sharedCanaryA}`,
              src: ['s_inter-sess-a#t1'],
              proof: 1,
              since: '2026-12-25',
            },
          ]),
        ),
      )
      mem.cas.write(
        pathsB.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
            {
              id: 'm_inter_pb_1',
              text: `伙伴 B 私有事实：${privCanaryB}`,
              src: ['s_inter-sess-b#t1'],
              proof: 1,
              since: '2026-12-25',
            },
            {
              id: 'm_inter_pb_2',
              text: `伙伴 B 待遗忘事实：${forgetCanaryB}`,
              src: ['manual'],
              proof: 1,
              since: '2026-12-25',
            },
          ]),
        ),
      )
      await mem.reconcileAgentIndex('agent_a', true)
      await mem.reconcileAgentIndex('agent_b', true)

      // Hold the single-concurrency scheduler slot so A & B governance tasks queue concurrently!
      let releaseBlocker!: () => void
      let blockerStarted!: () => void
      const blockerStartedP = new Promise<void>(r => {
        blockerStarted = r
      })
      const blocker = host.ctx.apsisCoreInfra.enqueueTask({
        kind: 'test:single-slot-blocker',
        label: 'Hold single scheduler slot',
        scopeKey: 'test:blocker',
        priority: 'high',
        visibility: 'internal',
        preemptible: false,
        async run() {
          blockerStarted()
          await new Promise<void>(r => {
            releaseBlocker = r
          })
        },
      })
      await blockerStartedP

      // Interleave A turn-replacement, B turn-replacement, B forget, and B quick-note while queued!
      const pRepA = mem.reconcileSessionTurnReplacement({
        sessionId: 'inter-sess-a',
        agentId: 'agent_a',
        replacedTurnNumbers: [1],
      })
      const pRepB = mem.reconcileSessionTurnReplacement({
        sessionId: 'inter-sess-b',
        agentId: 'agent_b',
        replacedTurnNumbers: [1],
      })
      const pForgetB = mem.forgetItem('m_inter_pb_2', { agentId: 'agent_b' })
      const pNoteA = mem.addQuickNote('交错速记保持完好', 'agent_a')

      await sleep(25)
      releaseBlocker()
      await blocker.result

      const [resRepA, resRepB, resForgetB, resNoteA] = await Promise.all([
        pRepA,
        pRepB,
        pForgetB,
        pNoteA,
      ])

      expect(resRepA.invalidatedItemIds).toContain('m_inter_sh_a')
      expect(resRepA.sharedFactsMutated).toBe(true)
      expect(resRepB.invalidatedItemIds).toContain('m_inter_pb_1')
      expect(resForgetB.found).toBe(true)
      expect(resNoteA.itemId).toBeTruthy()
      expect(host.ctx.apsisCoreInfra.getSnapshot().scheduler.stats.staleAbortedCount).toBe(0)

      // Both A and B indexes reflect the shared fact invalidation cleanly!
      const searchA = await mem.searchMemory({
        query: sharedCanaryA,
        agentId: 'agent_a',
        includeShared: true,
      })
      const searchB = await mem.searchMemory({
        query: sharedCanaryA,
        agentId: 'agent_b',
        includeShared: true,
      })
      expect(searchA.hits.map(h => h.itemId)).not.toContain('m_inter_sh_a')
      expect(searchB.hits.map(h => h.itemId)).not.toContain('m_inter_sh_a')
      expect(readFileSync(pathsA.quickNotesFile, 'utf8')).toContain('交错速记保持完好')
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('#10 (M08): gated_out recall traces never write raw queryPreview plaintext and legacy queryPreview is stripped on read and scrub', async () => {
    const sandbox = makeSandbox('m08-gated-out-no-preview')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_alpha' })

    try {
      const mem = host.ctx.apsisMemory
      const secretQueryCanary = 'M08_GATED_OUT_PRIVATE_QUERY_CANARY_7391'
      const handle = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('m08-gated-sess'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      const userPrompt = `请帮我思考一个完全未命中记忆的私密话题 ${secretQueryCanary}`
      handle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: userPrompt }],
        }),
      )
      await handle.agent.whenIdle()
      await sleep(60)

      // 1. Raw disk trace file MUST NOT contain raw user prompt plaintext or `queryPreview`!
      const rawTrace = readFileSync(mem.topology.externalTraceLogFile, 'utf8')
      expect(rawTrace).not.toContain(secretQueryCanary)
      expect(rawTrace).not.toContain('"queryPreview"')

      const recallTraces = mem.readDiagnosticTraces({
        agentId: 'agent_alpha',
        sessionId: 'm08-gated-sess',
        kind: 'recall',
      })
      expect(recallTraces.length).toBeGreaterThanOrEqual(1)
      const gatedTrace = recallTraces.find(t => t.outcome === 'gated_out')
      expect(gatedTrace).toBeDefined()
      expect(gatedTrace!.queryPreview).toBeUndefined()
      expect(gatedTrace!.queryLength).toBe(userPrompt.length)
      expect(typeof gatedTrace!.elapsedMs).toBe('number')

      // 2. Historical residual `queryPreview` on disk is stripped on BOTH `readRecent` AND `scrubItems`/`scrubAgent`
      const legacyCanary = 'M08_LEGACY_RESIDUAL_PREVIEW_4409'
      const isolatedTracePath = join(sandbox, 'logs', 'legacy-trace.jsonl')
      const logger = new MemoryTraceLogger(isolatedTracePath)
      mkdirSync(dirname(isolatedTracePath), { recursive: true })
      writeFileSync(
        isolatedTracePath,
        [
          JSON.stringify({
            ts: new Date().toISOString(),
            kind: 'recall',
            agentId: 'agent_alpha',
            sessionId: 'legacy-s1',
            outcome: 'gated_out',
            queryPreview: legacyCanary,
            details: { hitCount: 0, hits: [] },
          }),
          '',
        ].join('\n'),
        'utf8',
      )

      const readRes = logger.readRecent({ agentId: 'agent_alpha' })
      expect(readRes).toHaveLength(1)
      expect(readRes[0]!.queryPreview).toBeUndefined()
      expect(readRes[0]!.queryLength).toBe(legacyCanary.length)
      expect(JSON.stringify(readRes)).not.toContain(legacyCanary)

      logger.scrubItems(['m_unrelated_trigger'])
      const diskAfterScrubItems = readFileSync(isolatedTracePath, 'utf8')
      expect(diskAfterScrubItems).not.toContain(legacyCanary)
      expect(diskAfterScrubItems).not.toContain('"queryPreview"')
      expect(diskAfterScrubItems).toContain(`"queryLength":${String(legacyCanary.length)}`)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('#12 (Y02/Y03): deleteSessionCascade fails closed BEFORE memory cascade/detach/apsis-session/deleted when persistence has no delete() and no location.path', async () => {
    const sandbox = makeSandbox('y02-sqlite-fail-closed')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_alpha' })

    try {
      const mem = host.ctx.apsisMemory
      const handle = await host.ctx.agents.create({
        sessionId: brandString<SessionId>('y02-sqlite-sess'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      const sid = String(handle.agent.session.id)
      mem.registerSessionDisposer(sid, () => handle.dispose())
      const note = await mem.addQuickNote('SQLite 持久层拒绝删除时应保留的记忆', 'agent_alpha', sid)

      // Mount a SQLite-style `sessionPersistence`: returns snapshot WITHOUT `location.path` and NO `delete()`!
      const sqliteStubFork = await host.ctx.plugin(child => {
        child.provide('sessionPersistence', {
          list: async () => [{ header: handle.agent.session.header }],
          stat: async (id: SessionId) =>
            String(id) === sid
              ? { header: handle.agent.session.header, revision: 'rev-1' }
              : undefined,
          flush: async () => {},
        } as unknown as Context['sessionPersistence'])
      })

      const deletedEvents: string[] = []
      const removedEvents: string[] = []
      ;(host.ctx as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        APSIS_SESSION_DELETED_EVENT,
        id => deletedEvents.push(String(id)),
      )
      ;(host.ctx as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        'api-session/removed',
        id => removedEvents.push(String(id)),
      )

      await expect(
        mem.deleteSessionCascade(sid, { agentId: 'agent_alpha', forbidLive: false }),
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'APSIS_MEMORY_DELETE_UNAVAILABLE',
      })

      // ZERO delete events emitted, live session intact, memory item intact!
      expect(deletedEvents).toHaveLength(0)
      expect(removedEvents).toHaveLength(0)
      expect(host.ctx.sessions.get(brandString<SessionId>(sid))).toBeDefined()
      expect(host.ctx.agents.get(brandString<SessionId>(sid))).toBeDefined()
      expect(
        readFileSync(mem.topology.forAgent('agent_alpha').itemFiles.facts_and_prefs, 'utf8'),
      ).toContain(note.itemId)

      await sqliteStubFork.dispose()

      // Also verify a persistence backend exposing `delete()` is invoked AND post-checked fail-closed
      let storedPresent = true
      let deleteCalled = 0
      const deletableFork = await host.ctx.plugin(child => {
        child.provide('sessionPersistence', {
          list: async () => (storedPresent ? [{ header: handle.agent.session.header }] : []),
          stat: async (id: SessionId) =>
            storedPresent && String(id) === sid
              ? { header: handle.agent.session.header, revision: 'rev-1' }
              : undefined,
          delete: async (id: SessionId) => {
            if (String(id) === sid) {
              deleteCalled += 1
              storedPresent = false
            }
          },
          flush: async () => {},
        } as unknown as Context['sessionPersistence'])
      })

      const delRes = await mem.deleteSessionCascade(sid, {
        agentId: 'agent_alpha',
        forbidLive: false,
      })
      expect(deleteCalled).toBe(1)
      expect(delRes.purgedPersistedSessionLogs).toBe(1)
      expect(deletedEvents).toContain(sid)

      await deletableFork.dispose()
    } finally {
      await host.ctx.fiber.dispose()
    }
  })

  it('P2 M03: idempotently cleans residual inbox/quick_notes.md line when retrying forgetItem after second CAS write failure', async () => {
    const sandbox = makeSandbox('m03-cas-retry')
    const host = await bootRealAgentHost({ sandbox, defaultAgentId: 'agent_alpha' })

    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('agent_alpha')
      const canary = 'M03_CAS_RETRY_QUICK_NOTE_6014'
      const added = await mem.addQuickNote(canary, 'agent_alpha')

      expect(readFileSync(paths.itemFiles.facts_and_prefs, 'utf8')).toContain(added.itemId)
      expect(readFileSync(paths.quickNotesFile, 'utf8')).toContain(`<!-- id:${added.itemId} -->`)

      // Inject a CAS conflict specifically on the second write (`inbox/quick_notes.md`) during Attempt 1!
      const origWrite = mem.cas.write.bind(mem.cas)
      let failedQuickNotesOnce = false
      const writeSpy = vi.spyOn(mem.cas, 'write').mockImplementation((filePath, content, expectedSha) => {
        if (!failedQuickNotesOnce && filePath === paths.quickNotesFile) {
          failedQuickNotesOnce = true
          throw new CasConflictError(filePath, expectedSha ?? '<none>', 'simulated-concurrent-sha')
        }
        return origWrite(filePath, content, expectedSha)
      })

      await expect(mem.forgetItem(added.itemId, { agentId: 'agent_alpha' })).rejects.toThrow(
        CasConflictError,
      )
      writeSpy.mockRestore()

      // After Attempt 1 failed at Step 2b: fact item is ALREADY gone from `facts_and_prefs.md`,
      // tombstone ALREADY exists, while `inbox/quick_notes.md` still has the residual tagged line!
      expect(readFileSync(paths.itemFiles.facts_and_prefs, 'utf8')).not.toContain(added.itemId)
      expect(readFileSync(paths.quickNotesFile, 'utf8')).toContain(`<!-- id:${added.itemId} -->`)

      // Attempt 2 (idempotent retry): MUST NOT short-circuit; cleans `inbox/quick_notes.md` & derived pages!
      const retryRes = await mem.forgetItem(added.itemId, { agentId: 'agent_alpha' })
      expect(retryRes.found).toBe(true)
      expect(retryRes.tombstoneId).toBeTruthy()
      expect(readFileSync(paths.quickNotesFile, 'utf8')).not.toContain(added.itemId)
      expect(readFileSync(paths.quickNotesFile, 'utf8')).not.toContain(canary)
      if (existsSync(paths.coreFile)) {
        expect(readFileSync(paths.coreFile, 'utf8')).not.toContain(canary)
      }

      // Attempt 3: nothing left to clean -> returns `found: false`
      const thirdRes = await mem.forgetItem(added.itemId, { agentId: 'agent_alpha' })
      expect(thirdRes.found).toBe(false)
    } finally {
      await host.ctx.fiber.dispose()
    }
  })
})
