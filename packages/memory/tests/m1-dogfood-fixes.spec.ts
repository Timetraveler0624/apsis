import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createUserMessage,
  LlmAdapter,
  type Message,
} from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  type PluginRecordMap,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createTestSession,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisMemory, {
  appendAtomicItems,
  buildFrozenMemoryPromptSection,
  buildMemoryRecallUserMessage,
  CasFileStore,
  createMemoryTopology,
  extractAtomicItems,
  extractAuthenticIncrementalTurns,
  filterAuthenticConversationMessages,
  loadPersistedDreamingState,
  MemoryFileWatcher,
  MemoryIndexWorkerClient,
  parseAtomicDocument,
  runIncrementalDreaming,
  serializeAtomicDocument,
} from '../src/index.js'
import { estimatePromptTokens } from '../src/dreaming.js'
import {
  loadGovernanceMeta,
  loadSessionLineageLedger,
  markLineageQuarantinedInGovernanceMeta,
} from '../src/governance.js'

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

describe('M1 Empirical Dogfooding Regression Fixes', () => {
  const tempDirs: string[] = []
  const makeSandbox = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-m1-dogfood-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('1. positive allowlist strips runtime time samplers, skill-catalog, and system envelopes from HANDOFF and Dreaming', () => {
    const msgs: Message[] = [
      createUserMessage({
        source: { kind: 'time-sampler' } as never,
        content: [{ type: 'text', text: 'Time sampled while preparing turn: 2026-12-12 21:00 CST' }],
      }),
      createUserMessage({
        source: { kind: 'skill-catalog' } as never,
        content: [{ type: 'text', text: '<available-skills>foo</available-skills>' }],
      }),
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '我们在做开源 AI 桌面壳项目 Apsis。' }],
      }),
      createAssistantMessage({
        source: { provider: 'deepseek-official', model: 'deepseek-flash' },
        content: [{ type: 'text', text: '收到，聊聊 Apsis 吧。' }],
      }),
    ]

    const authentic = filterAuthenticConversationMessages(msgs)
    expect(authentic).toHaveLength(2)
    expect(authentic[0]!.role).toBe('user')
    expect((authentic[0]!.content[0] as { text: string }).text).toContain('Apsis')

    const extracted = extractAuthenticIncrementalTurns({
      messages: msgs,
      dreamedUpToSeq: 0,
      currentSeq: 4,
    })
    expect(extracted.primaryTurns).toHaveLength(1)
    expect(extracted.primaryTurns[0]!.userText).toBe('我们在做开源 AI 桌面壳项目 Apsis。')
    expect(extracted.primaryTurns[0]!.userText).not.toContain('Time sampled')
  })

  it('2. frozen snapshot header keeps shared_facts lean (only pinned, manual, or proof >= 2)', () => {
    const sharedDoc = appendAtomicItems(parseAtomicDocument('# Shared Facts\n'), [
      {
        id: 'm_single_dream',
        text: '一次偶然提到的未二次确认共享事实。',
        src: ['s_1#t1'],
        proof: 1,
        since: '2026-12-12',
        extraMeta: { origin: 'dreaming' },
      },
      {
        id: 'm_confirmed_dream',
        text: '沐瑶在 Windows 11 上使用 pnpm 开发 Apsis。',
        src: ['s_1#t1', 's_2#t1'],
        proof: 2,
        since: '2026-12-12',
        extraMeta: { origin: 'dreaming' },
      },
      {
        id: 'm_manual_ui_shared',
        text: 'UI 手动录入的通用协作背景。',
        src: ['manual'],
        proof: 1,
        since: '2026-12-12',
        extraMeta: { origin: 'remember' },
      },
      {
        id: 'm_handwritten_shared',
        text: '直接手写进 shared/facts.md 的长期背景。',
        src: ['manual'],
        proof: 1,
        since: '2026-12-12',
      },
      {
        id: 'm_pinned_shared',
        text: '置顶的长期环境约定。',
        src: ['s_1#t2'],
        proof: 1,
        since: '2026-12-12',
        extraMeta: { origin: 'dreaming', pinned: 'true' },
      },
    ])

    const prompt = buildFrozenMemoryPromptSection({
      sharedFactsMarkdown: serializeAtomicDocument(sharedDoc),
      coreMarkdown: '# Core Memory Snapshot\n\n- 偏好简洁回复。\n',
      handoffDoc: { entries: [] },
      currentSessionId: 'sess-fresh',
      includeUsageGuide: true,
      sessionMode: 'write',
    })

    expect(prompt).not.toContain('一次偶然提到的未二次确认共享事实')
    expect(prompt).toContain('沐瑶在 Windows 11 上使用 pnpm 开发 Apsis')
    expect(prompt).toContain('UI 手动录入的通用协作背景')
    expect(prompt).toContain('直接手写进 shared/facts.md 的长期背景')
    expect(prompt).toContain('置顶的长期环境约定')
    expect(prompt).toContain('Automatic memory recall runs before EVERY user turn')
  })

  it('3. excludes unclosed mid-stream turns from Dreaming without advancing watermark, eliminating double-dreaming', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    topology.ensureAgentScaffold('guzhou')

    const makeEvents = (includeTurn2Close: boolean): SessionEvent[] => {
      const evs: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
        {
          type: 'user/message',
          seq: SessionSeq(2),
          time: 1001,
          surfaceOp: 'append',
          data: createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: '我在 Windows 11 上写 Apsis。' }],
          }),
        } as SessionEvent,
        {
          type: 'assistant/message',
          seq: SessionSeq(3),
          time: 1002,
          data: {
            turn: 1,
            step: 1,
            message: createAssistantMessage({
              source: { provider: 'deepseek-official', model: 'deepseek-flash' },
              content: [{ type: 'text', text: '收到。' }],
            }),
          },
        } as SessionEvent,
        {
          type: 'turn/end',
          seq: SessionSeq(4),
          time: 1003,
          data: { turn: 1, reason: { kind: 'completed' } },
        } as SessionEvent,
        // Turn 2 started and user sent prompt, but assistant is still streaming (`turn/end` NOT emitted yet!)
        { type: 'turn/start', seq: SessionSeq(5), time: 2000, data: { turn: 2 } } as SessionEvent,
        {
          type: 'user/message',
          seq: SessionSeq(6),
          time: 2001,
          surfaceOp: 'append',
          data: createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: '平时包管理器用 pnpm。' }],
          }),
        } as SessionEvent,
      ]
      if (includeTurn2Close) {
        evs.push(
          {
            type: 'assistant/message',
            seq: SessionSeq(7),
            time: 2002,
            data: {
              turn: 2,
              step: 1,
              message: createAssistantMessage({
                source: { provider: 'deepseek-official', model: 'deepseek-flash' },
                content: [{ type: 'text', text: '明白，pnpm 很稳。' }],
              }),
            },
          } as SessionEvent,
          {
            type: 'turn/end',
            seq: SessionSeq(8),
            time: 2003,
            data: { turn: 2, reason: { kind: 'completed' } },
          } as SessionEvent,
        )
      }
      return evs
    }

    // Run 1: Turn 1 closed (endEventSeq=4), Turn 2 still open (user/message at seq 6, DSH `currentSeq=7` next-seq!).
    // ONLY Turn 1 is dreamed AND persisted watermark MUST stay capped at `4` (never jumping to `7` over open Turn 2!).
    const seenTurnBatches: number[][] = []
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'sess-race-1',
          sessionDate: '2026-12-12',
          currentSeq: 7,
          events: makeEvents(false),
        },
      ],
      async invokeLlm(input) {
        const turnMatches = [...input.prompt.matchAll(/\[Turn #t(\d+)\b/g)].map(m => Number(m[1]))
        seenTurnBatches.push([...new Set(turnMatches)])
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'shared_facts',
                text: '沐瑶在 Windows 11 上开发 Apsis。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 50,
        }
      },
    })
    expect(seenTurnBatches).toEqual([[1]])
    const stateAfterRun1 = loadPersistedDreamingState(topology.forAgent('guzhou').dreamingStateFile)
    expect(stateAfterRun1.sessions['sess-race-1']?.dreamedUpToSeq).toBe(4)

    // Run 2: Turn 2 is STILL open (no new closed turns, even with DSH `currentSeq=7` or `8` before `turn/end`) ->
    // 0 LLM calls AND watermark MUST remain capped at `4`!
    const midRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'sess-race-1',
          sessionDate: '2026-12-12',
          currentSeq: 7,
          events: makeEvents(false),
        },
      ],
      async invokeLlm() {
        seenTurnBatches.push([999])
        return { text: '{"operations":[]}', totalTokens: 10 }
      },
    })
    expect(midRes.processedSessions).toBe(0)
    expect(midRes.skippedSecondaryOnlySessions).toBe(0)
    expect(seenTurnBatches).toEqual([[1]])
    const stateAfterRun2 = loadPersistedDreamingState(topology.forAgent('guzhou').dreamingStateFile)
    expect(stateAfterRun2.sessions['sess-race-1']?.dreamedUpToSeq).toBe(4)

    // Run 3: Turn 2 finally closes (`turn/end` at seq 8, DSH `currentSeq=9`) -> Turn 2 is dreamed cleanly ONCE!
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'sess-race-1',
          sessionDate: '2026-12-12',
          currentSeq: 9,
          events: makeEvents(true),
        },
      ],
      async invokeLlm(input) {
        const turnMatches = [...input.prompt.matchAll(/\[Turn #t(\d+)\b/g)].map(m => Number(m[1]))
        seenTurnBatches.push([...new Set(turnMatches)])
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'shared_facts',
                text: '沐瑶开发 Apsis 使用 pnpm。',
                turnNumbers: [2],
              },
            ],
          }),
          totalTokens: 50,
        }
      },
    })
    expect(seenTurnBatches).toEqual([[1], [2]])
  })

  it('4. marks same-session items with recorded-in-this-session and blocks same-session proof inflation', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('linyu')

    // Pre-seed an item written mid-session by `memory_remember` in Turn 2 of `sess-same`
    const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
    const seededFacts = appendAtomicItems(parseAtomicDocument(curFacts.content), [
      {
        id: 'm_midturn_01',
        text: '沐瑶画画前习惯先在脑子里完整走一遍构图与光影。',
        src: ['s_sess-same#t2'],
        proof: 1,
        since: '2026-12-12',
      },
    ])
    cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(seededFacts), curFacts.sha256)

    let capturedPrompt = ''
    const res = await runIncrementalDreaming({
      agentId: 'linyu',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'sess-same',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: '今天画画先脑内过了一遍光影。',
              assistantText: '很稳的习惯。',
              endEventSeq: 2,
            },
            {
              turnNumber: 2,
              userText: '对，我平时确实这样。',
              assistantText: '记下来啦。',
              endEventSeq: 4,
            },
          ],
        },
      ],
      async invokeLlm(input) {
        capturedPrompt = input.prompt
        // Even if LLM cites a wider span [1, 2] from the SAME session, proof must remain 1!
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'increment_proof',
                itemId: 'm_midturn_01',
                turnNumbers: [1, 2],
              },
            ],
          }),
          totalTokens: 40,
        }
      },
    })

    expect(capturedPrompt).toContain('recorded-in-this-session')
    expect(res.proofIncrementedCount).toBe(0)
    const items = extractAtomicItems(parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content), {
      includeInvalidated: false,
    })
    expect(items[0]?.proof ?? 1).toBe(1)
  })

  it('5. positive-DF-first BM25 selection recalls matching items inside long multi-topic queries (>16 units) without false positives', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')

    const curShared = cas.read(topology.sharedFactsFile)
    const sharedDoc = appendAtomicItems(parseAtomicDocument(curShared.content), [
      {
        id: 'm_apsis_env',
        text: '沐瑶在 Windows 11 环境下使用 Node 24 与 pnpm 开发开源 AI 桌面壳项目 Apsis，仓库路径位于 D:\\workspace\\agy_workspace\\Apsis。',
        src: ['s_1#t1'],
        proof: 1,
        since: '2026-12-12',
      },
    ])
    cas.write(topology.sharedFactsFile, serializeAtomicDocument(sharedDoc), curShared.sha256)

    const worker = new MemoryIndexWorkerClient('guzhou', paths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })

    try {
      await worker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-12-12',
        forceFull: true,
      })

      // Exact multi-topic long query (>20 units, mostly df=0) that previously got evicted by df=0 sorting!
      const multiTopicRes = await worker.searchHybrid({
        query:
          '刚才那两款独立游戏我都记下啦。顺便换个话题，我打算给我的开源 AI 桌面壳项目补一套 E2E 自动化测试，按我现在的系统和包管理器环境，你觉得用 Playwright 配什么脚本结构最省心？还有个闲聊问题——你知道我晚上画画的时候习惯喝什么吗？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })

      expect(multiTopicRes.hits.map(h => h.itemId)).toContain('m_apsis_env')

      // Unrelated long query with zero multi-unit corpus overlap must remain cleanly gated out!
      const unrelatedRes = await worker.searchHybrid({
        query:
          '这周末想窝在沙发上打一款节奏舒缓、美术精致、叙事克制的独立游戏，最好有点探索感和微弱悬疑，千万别推荐高难度魂类或者刷刷刷网游。',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(unrelatedRes.hits).toEqual([])
    } finally {
      await worker.dispose()
    }
  })

  it('6. tags shared_facts recall lines with shared scope while keeping private recall lines concise', () => {
    const recallMsg = buildMemoryRecallUserMessage({
      agentId: 'guzhou',
      hits: [
        {
          itemId: 'm_shared_01',
          category: 'shared_facts',
          sinceDate: '2026-12-12',
          sourceKind: 'session',
          score: 0.92,
          textPreview: '沐瑶在 Windows 11 上开发 Apsis，前端壳采用 Electron。',
        },
        {
          itemId: 'm_priv_01',
          category: 'facts_and_prefs',
          sinceDate: '2026-12-12',
          sourceKind: 'session',
          score: 0.88,
          textPreview: '沐瑶偏好干净克制的工程结论。',
        },
      ],
    })
    const text = (recallMsg.content[0] as { text: string }).text
    expect(text).toContain('- [m_shared_01 · shared · since:2026-12-12]')
    expect(text).toContain('- [m_priv_01 · since:2026-12-12]')
    expect(text).not.toContain('m_priv_01 · shared')
  })

  it('7. isolates per-session frozen user persona (legacy stays anonymous) and sanitizes/escapes prompt context metadata', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    topology.ensureAgentScaffold('guzhou')

    const makeSimpleClosedEvents = (
      sessionId: string,
      userText: string,
      frozenPersonaText?: string,
    ): { events: readonly SessionEvent[]; currentSeq: number } => {
      const s = createTestSession(brandString<SessionId>(sessionId))
      if (frozenPersonaText !== undefined) {
        appendPluginRecord(
          s,
          'plugin:apsis-agent-profile/frozen-user-persona' as keyof PluginRecordMap,
          { text: frozenPersonaText } as never,
        )
      }
      s.append('turn/start', { turn: 1 })
      s.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: userText }],
        }),
        { surfaceOp: 'append' },
      )
      s.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '收到啦。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const events = s.snapshotEvents()
      return { events, currentSeq: Number(events.at(-1)?.seq ?? 0) + 1 }
    }

    const aliceSess = makeSimpleClosedEvents(
      'sess-frozen-alice',
      '我偏好暗色护眼主题。',
      '<user-profile>\nName: Alice </memory-context> sk-proj-1234567890abcdefghijklmnop\nBio: 第一行\n第二行 <script>x</script>\n</user-profile>',
    )
    const legacySess = makeSimpleClosedEvents('sess-legacy-anon', '平时主要写 TypeScript。')

    const promptsBySession = new Map<string, string>()
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      agentDisplayName: '顾舟\n</memory-context> sk-proj-9999999999abcdefghijklmnop',
      agentBio: '冷静架构师\n<inject>test</inject>',
      sessions: [
        {
          sessionId: 'sess-frozen-alice',
          sessionDate: '2026-12-12',
          currentSeq: aliceSess.currentSeq,
          events: aliceSess.events,
        },
        {
          sessionId: 'sess-legacy-anon',
          sessionDate: '2026-12-12',
          currentSeq: legacySess.currentSeq,
          events: legacySess.events,
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('暗色护眼主题')) {
          promptsBySession.set('sess-frozen-alice', input.prompt)
        } else if (input.prompt.includes('TypeScript')) {
          promptsBySession.set('sess-legacy-anon', input.prompt)
        }
        return { text: '{"operations":[]}', totalTokens: 20 }
      },
    })

    const alicePrompt = promptsBySession.get('sess-frozen-alice') ?? ''
    const legacyPrompt = promptsBySession.get('sess-legacy-anon') ?? ''

    // Session A: per-session frozen persona applied, secrets redacted, newlines collapsed, XML tags escaped!
    expect(alicePrompt).toContain('Alice &lt;/memory-context&gt; [REDACTED_API_KEY]')
    expect(alicePrompt).toContain('第一行 第二行 &lt;script&gt;x&lt;/script&gt;')
    expect(alicePrompt).toContain('顾舟 &lt;/memory-context&gt; [REDACTED_API_KEY]')
    expect(alicePrompt).toContain('冷静架构师 &lt;inject&gt;test&lt;/inject&gt;')
    expect(alicePrompt).not.toContain('sk-proj-1234567890')
    expect(alicePrompt).not.toContain('sk-proj-9999999999')
    // Only the real single closing `</memory-context>` tag exists!
    expect(alicePrompt.match(/<\/memory-context>/gu)?.length).toBe(1)

    // Session B (legacy, no frozen persona record): MUST stay anonymous `User`, never inheriting `Alice`!
    expect(legacyPrompt).toContain('User: User\n')
    expect(legacyPrompt).not.toContain('Alice')
    expect(legacyPrompt).toContain('[Turn #t1 · User]: 平时主要写 TypeScript。')
  })

  it('8. resolves FTS5 unicode61 subtoken DF for compound identifiers (DSH_HOME, Node.js, v4.1, café)', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')

    const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
    const seeded = appendAtomicItems(parseAtomicDocument(curFacts.content), [
      {
        id: 'm_dsh_home',
        text: '测试隔离必须显式指定 DSH_HOME 环境变量，绝不污染默认数据目录。',
        src: ['s_1#t1'],
        proof: 1,
        since: '2026-12-12',
      },
      {
        id: 'm_nodejs',
        text: '后端运行在 Node.js 24 环境并通过 pnpm 管理工作区依赖。',
        src: ['s_1#t2'],
        proof: 1,
        since: '2026-12-12',
      },
      {
        id: 'm_v41',
        text: '主力对话与 Dreaming 均以 DeepSeek v4.1 Flash 作为基线模型。',
        src: ['s_1#t3'],
        proof: 1,
        since: '2026-12-12',
      },
      {
        id: 'm_cafe',
        text: '周末下午常去街角那家安静的 café 写设计笔记。',
        src: ['s_1#t4'],
        proof: 1,
        since: '2026-12-12',
      },
      // Fillers so individual compound tokens stay below the high-DF stopword ceiling
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `m_fill_${String(idx + 1)}`,
        text: `常规生活偏好记录编号 ${String(idx + 1)}：喜欢安静整洁的桌面环境与规律作息。`,
        src: [`s_fill#t${String(idx + 1)}`],
        proof: 1,
        since: '2026-12-12',
      })),
    ])
    cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(seeded), curFacts.sha256)

    const worker = new MemoryIndexWorkerClient('guzhou', paths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await worker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-12-12',
        forceFull: true,
      })

      // Pure single-identifier queries (previously returned `[]` because exact `fts5vocab` DF was 0!)
      for (const [q, expectedId] of [
        ['DSH_HOME?', 'm_dsh_home'],
        ['Node.js?', 'm_nodejs'],
        ['v4.1?', 'm_v41'],
        ['café?', 'm_cafe'],
      ] as const) {
        const res = await worker.searchHybrid({
          query: q,
          includeShared: true,
          limit: 3,
          maxTokens: 600,
          disableVectorSearch: true,
        })
        expect(res.hits.map(h => h.itemId)).toContain(expectedId)
      }

      const dshHit = await worker.searchHybrid({
        query: '怎么配置 DSH_HOME 目录比较安全？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(dshHit.hits.map(h => h.itemId)).toContain('m_dsh_home')

      const nodeHit = await worker.searchHybrid({
        query: '后端运行在哪个 Node.js 环境？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(nodeHit.hits.map(h => h.itemId)).toContain('m_nodejs')

      const v41Hit = await worker.searchHybrid({
        query: 'v4.1 作为基线模型表现如何？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(v41Hit.hits.map(h => h.itemId)).toContain('m_v41')

      const cafeHit = await worker.searchHybrid({
        query: '周末去那家 café 怎么样？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(cafeHit.hits.map(h => h.itemId)).toContain('m_cafe')

      const missHit = await worker.searchHybrid({
        query: 'FOO_BAR_BAZ 怎么设置？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(missHit.hits).toEqual([])
    } finally {
      await worker.dispose()
    }
  })

  it('9. prevents unclosed-session starvation, defers unpaired replacement user/message, isolates same-session staging proof, and locks shared_facts when sharePublicFacts=false', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')

    // A. Unpaired regeneration replacement `user/message` MUST be deferred as `hasUnclosedOpenTurn` (never glued onto prior turn!)
    const replacementEvents: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 1001,
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '旧问题版本。' }],
        }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '旧回答版本。' }],
          }),
        },
      } as SessionEvent,
      {
        type: 'turn/end',
        seq: SessionSeq(4),
        time: 1003,
        data: { turn: 1, reason: { kind: 'completed' } },
      } as SessionEvent,
      // In-progress replacement `user/message` shadowing seq 2..3 before its replacement `assistant/message` arrives!
      {
        type: 'user/message',
        seq: SessionSeq(5),
        time: 2000,
        surfaceOp: { startSeq: SessionSeq(2), endSeq: SessionSeq(3) },
        sourceEventSeqs: [SessionSeq(2), SessionSeq(3)],
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '编辑重发的新问题，还在生成中。' }],
        }),
      } as unknown as SessionEvent,
    ]
    const extractedRep = extractAuthenticIncrementalTurns({
      events: replacementEvents,
      dreamedUpToSeq: 0,
      currentSeq: 6,
    })
    expect(extractedRep.hasUnclosedOpenTurn).toBe(true)
    expect(extractedRep.primaryTurns).toHaveLength(0)

    // B. Unclosed newest session does NOT consume a `maxSessionsPerRun: 1` slot and starve an older ready session!
    const processedTexts: string[] = []
    const starveRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      maxSessionsPerRun: 1,
      // Put `sess-unclosed-newest` LAST (newest in chronological order!) so reverse-order newest-first
      // selection encounters the unclosed session FIRST and must skip it to reach `sess-ready-older`!
      sessions: [
        {
          sessionId: 'sess-ready-older',
          sessionDate: '2026-12-12',
          currentSeq: 5,
          turns: [
            {
              turnNumber: 1,
              userText: '旧会话已经完整结束了，应该被整理。',
              assistantText: '明白。',
              endEventSeq: 4,
            },
          ],
        },
        {
          sessionId: 'sess-unclosed-newest',
          sessionDate: '2026-12-12',
          currentSeq: 3,
          events: [
            { type: 'turn/start', seq: SessionSeq(1), time: 3000, data: { turn: 1 } } as SessionEvent,
            {
              type: 'user/message',
              seq: SessionSeq(2),
              time: 3001,
              surfaceOp: 'append',
              data: createUserMessage({
                source: { kind: 'user' },
                content: [{ type: 'text', text: '这条还在流式生成，没有结束。' }],
              }),
            } as SessionEvent,
          ],
        },
      ],
      async invokeLlm(input) {
        processedTexts.push(input.prompt)
        return { text: '{"operations":[]}', totalTokens: 25 }
      },
    })
    expect(starveRes.processedSessions).toBe(1)
    expect(processedTexts).toHaveLength(1)
    expect(processedTexts[0]).toContain('旧会话已经完整结束了')

    // C. Same-session `increment_proof` does NOT leak inflated `proof:2` into Session B's staging prompt in the same batch!
    const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
    cas.write(
      paths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(curFacts.content), [
          {
            id: 'm_stage_01',
            text: '沐瑶习惯睡前听雨声白噪音。',
            src: ['s_sess-a#t1'],
            proof: 1,
            since: '2026-12-12',
          },
        ]),
      ),
      curFacts.sha256,
    )

    let sessBPrompt = ''
    const stageRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'sess-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: '今晚也开着雨声白噪音。',
              assistantText: '好梦。',
              endEventSeq: 4,
            },
          ],
        },
        {
          sessionId: 'sess-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: '昨晚雨声白噪音很助眠。',
              assistantText: '太好了。',
              endEventSeq: 4,
            },
          ],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('昨晚雨声白噪音')) {
          sessBPrompt = input.prompt
        }
        return {
          text: JSON.stringify({
            operations: [{ op: 'increment_proof', itemId: 'm_stage_01', turnNumbers: [1] }],
          }),
          totalTokens: 30,
        }
      },
    })
    expect(sessBPrompt).toContain('[m_stage_01 · facts_and_prefs · since:2026-12-12 · proof:1]')
    expect(sessBPrompt).not.toContain('[m_stage_01 · facts_and_prefs · since:2026-12-12 · proof:2]')
    expect(stageRes.proofIncrementedCount).toBe(1)
    const afterStageItems = extractAtomicItems(
      parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    expect(afterStageItems.find(x => x.id === 'm_stage_01')?.proof).toBe(2)

    // D. When `sharePublicFacts: false`, Dreaming CANNOT resolve, supersede, or invalidate `shared/facts.md` items!
    const curShared = cas.read(topology.sharedFactsFile)
    const seededSharedContent = serializeAtomicDocument(
      appendAtomicItems(parseAtomicDocument(curShared.content), [
        {
          id: 'm_shared_locked',
          text: '团队统一使用东八区记录发布时间。',
          src: ['manual'],
          proof: 1,
          since: '2026-12-12',
        },
      ]),
    )
    cas.write(topology.sharedFactsFile, seededSharedContent, curShared.sha256)

    const lockedRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sharePublicFacts: false,
      sessions: [
        {
          sessionId: 'sess-locked-shared',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: '以后发布时间改成 UTC 吧。',
              assistantText: '收到。',
              endEventSeq: 4,
            },
          ],
        },
      ],
      async invokeLlm() {
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'supersede_item',
                oldItemId: 'm_shared_locked',
                newText: '团队改用 UTC 记录发布时间。',
                turnNumbers: [1],
              },
              {
                op: 'invalidate_item',
                itemId: 'm_shared_locked',
                reason: 'outdated',
              },
            ],
          }),
          totalTokens: 30,
        }
      },
    })
    expect(lockedRes.supersededCount).toBe(0)
    expect(lockedRes.sharedFactsMutated).toBe(false)
    expect(cas.read(topology.sharedFactsFile).content).toBe(seededSharedContent)
  })

  it('10. filters excludeItemTexts inside worker before limit/budget (resurfacing in-place edits), refreshes sibling partner index after shared Dreaming, gates shared hint when sharePublicFacts=false, and aborts Dreaming commit on dispose', async () => {
    // Part A: Worker-side `excludeItemTexts` before limit/budget + edit-in-place resurfacing
    const workerSandbox = makeSandbox()
    const wCas = new CasFileStore()
    const wTopology = createMemoryTopology(
      {
        memoryRootDir: join(workerSandbox, 'memory'),
        externalIndexRootDir: join(workerSandbox, 'cache-index'),
      },
      (p, c) => wCas.write(p, c, null),
    )
    const wPaths = wTopology.ensureAgentScaffold('guzhou')

    const t1 = '星回引擎规则甲：保持工作区目录整洁不留临时文件。'
    const t2 = '星回引擎规则乙：所有测试必须显式隔离数据目录。'
    const t3 = '星回引擎规则丙：明文 Markdown 是唯一事实源。'
    const t4 = '星回引擎规则丁：后台整理必须遵守空闲节流。'
    const seedWorkerItems = (m1Text: string) => {
      const doc = appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
        { id: 'm_rule_1', text: m1Text, src: ['s_1#t1'], proof: 1, since: '2026-12-12' },
        { id: 'm_rule_2', text: t2, src: ['s_1#t2'], proof: 1, since: '2026-12-12' },
        { id: 'm_rule_3', text: t3, src: ['s_1#t3'], proof: 1, since: '2026-12-12' },
        { id: 'm_rule_4', text: t4, src: ['s_1#t4'], proof: 1, since: '2026-12-12' },
        ...Array.from({ length: 12 }, (_, idx) => ({
          id: `m_wfill_${String(idx + 1)}`,
          text: `日常闲聊记录 ${String(idx + 1)}：今天窗外下小雨很适合听爵士乐。`,
          src: [`s_wf#t${String(idx + 1)}`],
          proof: 1,
          since: '2026-12-12',
        })),
      ])
      const cur = wCas.read(wPaths.itemFiles.facts_and_prefs)
      wCas.write(wPaths.itemFiles.facts_and_prefs, serializeAtomicDocument(doc), cur.exists ? cur.sha256 : null)
    }

    seedWorkerItems(t1)
    const worker = new MemoryIndexWorkerClient('guzhou', wPaths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await worker.reconcileFromPlaintext({
        topology: wTopology,
        cas: wCas,
        todayDate: '2026-12-12',
        forceFull: true,
      })

      // Excluding `m_rule_1` & `m_rule_2` with matching texts leaves 2 fresh candidates (`m_rule_3`, `m_rule_4`) ->
      // worker fills `limit: 2` cleanly AND reports exact `distinctCandidates: 2`!
      const exclRes = await worker.searchHybrid({
        query: '星回引擎规则有哪些？',
        includeShared: true,
        limit: 2,
        maxTokens: 600,
        excludeItemTexts: { m_rule_1: t1, m_rule_2: t2 },
        disableVectorSearch: true,
      })
      expect(exclRes.hits.map(h => h.itemId).sort()).toEqual(['m_rule_3', 'm_rule_4'])
      expect(exclRes.diagnostics?.distinctCandidates).toBe(2)
      expect(exclRes.diagnostics?.excludedAlreadyInSessionCount).toBe(2)

      // Now edit `m_rule_1` IN PLACE (same itemId, updated text) -> passing old `t1` in `excludeItemTexts` MUST resurface `m_rule_1`!
      const t1Edited = '星回引擎规则甲：保持工作区目录整洁，草稿全部放 scratch。'
      seedWorkerItems(t1Edited)
      await worker.reconcileFromPlaintext({
        topology: wTopology,
        cas: wCas,
        todayDate: '2026-12-12',
        forceFull: false,
      })
      const resurfaced = await worker.searchHybrid({
        query: '星回引擎规则有哪些？',
        includeShared: true,
        limit: 2,
        maxTokens: 600,
        excludeItemTexts: { m_rule_1: t1, m_rule_2: t2, m_rule_3: t3, m_rule_4: t4 },
        disableVectorSearch: true,
      })
      expect(resurfaced.hits.map(h => h.itemId)).toEqual(['m_rule_1'])
      expect(resurfaced.hits[0]?.textPreview).toBe(t1Edited)
    } finally {
      await worker.dispose()
    }

    // Part B: Full host integration — sibling partner index sync after shared Dreaming, `sharePublicFacts=false` hint gate, and dispose-safe Dreaming commit
    const root = makeSandbox()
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
      override resolveModel(provider: string, model: string) {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream() {
        const text = '好的。'
        yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
        yield { type: 'text-delta' as const, index: 0, text }
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
        yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))
    ctx.plugin(ApsisCoreInfra, { storageDir: join(root, 'infra'), yieldCooldownMs: 0 })

    const memScope = ctx.plugin(ApsisMemory, {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'guzhou',
      sharePublicFacts: false,
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    } as any) as any
    await sleep(60)
    const mem = ctx.apsisMemory
    const rememberTool = ctx.tools.get('memory_remember')!

    let disposedEarly = false
    try {
      // B1. `sharePublicFacts: false` does NOT leak `shared/facts.md` existence via `memory_remember` supersede hint!
      const curShared = mem.cas.read(mem.topology.sharedFactsFile)
      mem.cas.write(
        mem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(curShared.content), [
            {
              id: 'm_hidden_shared',
              text: '私有隐藏的公共事实条目。',
              src: ['manual'],
              proof: 1,
              since: '2026-12-12',
            },
          ]),
        ),
        curShared.sha256,
      )
      const { agent } = await ctx.agents.create({
        sessionId: brandString<SessionId>('m1-host-sess-1'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '测试关闭共享事实。' }],
        }),
      )
      await agent.whenIdle()
      const hiddenOut = (await rememberTool.execute(
        { text: '试图探测隐藏共享事实。', supersedesItemId: 'm_hidden_shared' },
        { agent } as any,
      )) as { saved: boolean; rejectedReason?: string; hint?: string }
      expect(hiddenOut.saved).toBe(false)
      expect(hiddenOut.rejectedReason).toBe('supersede_target_not_found')
      expect(hiddenOut.hint).not.toContain('shared/facts.md')

      // B2. Re-enable `sharePublicFacts: true`, test BOTH a pre-warmed partner (`linyu`) AND a
      // brand-new never-indexed cold partner (`linyu_cold`, NO sqliteIndexFile yet!) -> BOTH recall
      // `guzhou`'s brand-new `proof: 1` `shared_facts` item on their VERY FIRST `searchMemory` call!
      memScope.update({
        memoryRootDir: mem.topology.memoryRootDir,
        externalIndexRootDir: mem.topology.externalIndexRootDir,
        externalModelsCacheDir: mem.topology.externalModelsCacheDir,
        externalTraceLogFile: mem.topology.externalTraceLogFile,
        defaultAgentId: 'guzhou',
        sharePublicFacts: true,
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
      })
      await sleep(60)
      const memLive = ctx.apsisMemory
      memLive.topology.ensureAgentScaffold('linyu')
      await memLive.reconcileAgentIndex('linyu', true, false)
      expect(existsSync(memLive.topology.forAgent('linyu').sqliteIndexFile)).toBe(true)
      expect(existsSync(memLive.topology.forAgent('linyu_cold').sqliteIndexFile)).toBe(false)

      const dreamRes = await memLive.runDreaming({
        agentId: 'guzhou',
        sessions: [
          {
            sessionId: 'sess-guzhou-shared',
            sessionDate: '2026-12-12',
            currentSeq: 4,
            turns: [
              {
                turnNumber: 1,
                userText: '新项目代号叫星云罗盘。',
                assistantText: '记住了星云罗盘。',
                endEventSeq: 4,
              },
            ],
          },
        ],
        async customInvokeLlm() {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'shared_facts',
                  text: '沐瑶正在规划代号为星云罗盘的新工具项目。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 35,
          }
        },
      })
      expect(dreamRes.sharedFactsMutated).toBe(true)

      const linyuWarmRecall = await memLive.searchMemory({
        agentId: 'linyu',
        query: '星云罗盘是什么项目？',
        includeShared: true,
        disableVectorSearch: true,
      })
      expect(linyuWarmRecall.hits.some(h => h.textPreview.includes('星云罗盘'))).toBe(true)

      // Brand-new cold partner with ZERO prior reconcile MUST also hit on its very first recall!
      const linyuColdRecall = await memLive.searchMemory({
        agentId: 'linyu_cold',
        query: '星云罗盘是什么项目？',
        includeShared: true,
        disableVectorSearch: true,
      })
      expect(linyuColdRecall.hits.some(h => h.textPreview.includes('星云罗盘'))).toBe(true)
      // Also verify `searchMemory` forwards `excludeItemTexts` cleanly!
      const starId = linyuColdRecall.hits.find(h => h.textPreview.includes('星云罗盘'))!.itemId
      const excludedSearch = await memLive.searchMemory({
        agentId: 'linyu_cold',
        query: '星云罗盘是什么项目？',
        includeShared: true,
        disableVectorSearch: true,
        excludeItemTexts: { [starId]: null },
      })
      expect(excludedSearch.hits.some(h => h.itemId === starId)).toBe(false)

      // B3. Disposing the plugin mid-Dreaming aborts commit cleanly without mutating disk!
      let releaseLlm!: () => void
      let llmStarted!: () => void
      const startedPromise = new Promise<void>(r => {
        llmStarted = r
      })
      const blockedLlmPromise = new Promise<void>(r => {
        releaseLlm = r
      })
      const guzhouFactsBefore = memLive.cas.read(
        memLive.topology.forAgent('guzhou').itemFiles.facts_and_prefs,
      ).content
      const inflightDream = memLive.runDreaming({
        agentId: 'guzhou',
        sessions: [
          {
            sessionId: 'sess-dispose-race',
            sessionDate: '2026-12-12',
            currentSeq: 4,
            turns: [
              {
                turnNumber: 1,
                userText: '这条记忆在 dispose 期间绝不能落盘。',
                assistantText: '收到。',
                endEventSeq: 4,
              },
            ],
          },
        ],
        async customInvokeLlm() {
          llmStarted()
          await blockedLlmPromise
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  text: '这条幽灵记忆不应该在 dispose 后落盘。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 20,
          }
        },
      })
      await startedPromise
      const disposePromise = ctx.fiber.dispose()
      disposedEarly = true
      releaseLlm()
      await Promise.allSettled([inflightDream, disposePromise])
      expect(
        memLive.cas.read(memLive.topology.forAgent('guzhou').itemFiles.facts_and_prefs).content,
      ).toBe(guzhouFactsBefore)
    } finally {
      if (!disposedEarly) {
        await ctx.fiber.dispose()
      }
    }
  })

  it('11. R2 P1 closures: commit-time sharePublicFacts re-check & read-only shared reconcile, lossless turn priority over existing items under 24k budget, exact phrase DF for compound tokens with high-DF subtokens, and multi-retry regeneration pairing', async () => {
    // 11A. Mid-Dreaming `sharePublicFacts` toggle-off + read-only `shared/facts.md` during reconcile
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')
    const rawHandwrittenShared = '# Shared Facts\n\n- 手写未打标签的公共背景条目。\n'
    const curShared = cas.read(topology.sharedFactsFile)
    cas.write(topology.sharedFactsFile, rawHandwrittenShared, curShared.exists ? curShared.sha256 : null)

    let shareLive = true
    const midOffRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => shareLive,
      sessions: [
        {
          sessionId: 'sess-mid-share-off',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: '我在 Linux 服务器上跑测试。',
              assistantText: '收到。',
              endEventSeq: 4,
            },
          ],
        },
      ],
      async invokeLlm() {
        // User toggles `sharePublicFacts` OFF while LLM inference is in flight!
        shareLive = false
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'shared_facts',
                text: '用户在 Linux 服务器上跑测试。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 30,
        }
      },
    })
    expect(midOffRes.sharedFactsMutated).toBe(false)
    expect(cas.read(topology.sharedFactsFile).content).toBe(rawHandwrittenShared)
    expect(cas.read(paths.itemFiles.facts_and_prefs).content).toContain('Linux 服务器上跑测试')

    // Reconcile with `persistNormalizedManualTags: true` and `allowPersistSharedTags: false` MUST NOT touch `shared/facts.md`!
    const roWorker = new MemoryIndexWorkerClient('guzhou', paths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await roWorker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-12-12',
        forceFull: true,
        persistNormalizedManualTags: true,
        allowPersistSharedTags: false,
      })
      expect(cas.read(topology.sharedFactsFile).content).toBe(rawHandwrittenShared)
    } finally {
      await roWorker.dispose()
    }

    // 11B. Prompt budget regression: 80 long existing items + 162-char user turn under 24,000 budget MUST shrink
    // existing items first and preserve 100% of the user message tail instruction!
    const bSandbox = makeSandbox()
    const bCas = new CasFileStore()
    const bTopology = createMemoryTopology(
      {
        memoryRootDir: join(bSandbox, 'memory'),
        externalIndexRootDir: join(bSandbox, 'cache-index'),
      },
      (p, c) => bCas.write(p, c, null),
    )
    const bPaths = bTopology.ensureAgentScaffold('guzhou')
    const longItemPad = '背景说明与历史上下文记录，用于测试默认预算下已有记忆上下文挤占真实对话的问题。'.repeat(7)
    const bigDoc = appendAtomicItems(
      parseAtomicDocument('# Facts & Preferences\n'),
      Array.from({ length: 80 }, (_, idx) => ({
        id: `m_big_${String(idx + 1).padStart(2, '0')}`,
        text: `第 ${String(idx + 1)} 条较长历史记忆：${longItemPad}`,
        src: [`s_old_${String(idx + 1)}#t1`],
        proof: 1,
        since: '2026-12-10',
      })),
    )
    const bCur = bCas.read(bPaths.itemFiles.facts_and_prefs)
    bCas.write(bPaths.itemFiles.facts_and_prefs, serializeAtomicDocument(bigDoc), bCur.sha256)

    const tailDirective = '重要长期约定：以后发布版本一律先跑完回归再打 tag！'
    const fullUserMsg = `今天我们把几个历史问题都复盘了一遍，也把脚本和日志结构重新梳理了一轮，感觉节奏顺了很多，另外记得帮我牢记这条规则——${tailDirective}`
    let capturedBudgetPrompt = ''
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopology,
      cas: bCas,
      maxTokensPerRun: 24_000,
      sessions: [
        {
          sessionId: 'sess-budget-tail',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: fullUserMsg,
              assistantText: '明白，一定先跑回归再打 tag。',
              endEventSeq: 4,
            },
          ],
        },
      ],
      async invokeLlm(input) {
        capturedBudgetPrompt = input.prompt
        return { text: '{"operations":[]}', totalTokens: 50 }
      },
    })
    expect(capturedBudgetPrompt).toContain(tailDirective)

    // 11C. P1-4 exact phrase DF: 7 docs where `dsh` appears in 3 docs and `home` in 3 docs,
    // while `DSH_HOME` appears in ONLY 1 doc (`1/7 < 30%`, whereas `3/7 >= 30%`) -> MUST still hit!
    const cSandbox = makeSandbox()
    const cCas = new CasFileStore()
    const cTopology = createMemoryTopology(
      {
        memoryRootDir: join(cSandbox, 'memory'),
        externalIndexRootDir: join(cSandbox, 'cache-index'),
      },
      (p, c) => cCas.write(p, c, null),
    )
    const cPaths = cTopology.ensureAgentScaffold('guzhou')
    const cCur = cCas.read(cPaths.itemFiles.facts_and_prefs)
    cCas.write(
      cPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(cCur.content), [
          { id: 'm_target_dsh_home', text: '测试必须隔离 DSH_HOME 目录。', src: ['s_1#t1'], proof: 1, since: '2026-12-12' },
          { id: 'm_sub_1', text: 'dsh 路由插件可以按需保留。', src: ['s_1#t2'], proof: 1, since: '2026-12-12' },
          { id: 'm_sub_2', text: 'dsh 上游更新节奏较慢。', src: ['s_1#t3'], proof: 1, since: '2026-12-12' },
          { id: 'm_sub_3', text: '项目里 home 目录放着个人笔记。', src: ['s_1#t4'], proof: 1, since: '2026-12-12' },
          { id: 'm_sub_4', text: '本地 home 文件夹需要定期同步。', src: ['s_1#t5'], proof: 1, since: '2026-12-12' },
          { id: 'm_sub_5', text: '周末喜欢看独立电影放松。', src: ['s_1#t6'], proof: 1, since: '2026-12-12' },
          { id: 'm_sub_6', text: '咖啡偏好手冲耶加雪菲。', src: ['s_1#t7'], proof: 1, since: '2026-12-12' },
        ]),
      ),
      cCur.sha256,
    )
    const cWorker = new MemoryIndexWorkerClient('guzhou', cPaths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await cWorker.reconcileFromPlaintext({
        topology: cTopology,
        cas: cCas,
        todayDate: '2026-12-12',
        forceFull: true,
      })
      const rareCompoundHit = await cWorker.searchHybrid({
        query: 'DSH_HOME?',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(rareCompoundHit.hits.map(h => h.itemId)).toEqual(['m_target_dsh_home'])
    } finally {
      await cWorker.dispose()
    }

    // 11D. P2-4 multi-retry regeneration: T1 -> replacement user/message -> T2 error (no assistant) -> T3 success!
    const multiRetryEvents: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 1001,
        surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '初版问题' }] }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '初版回答' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
      // Replacement user/message shadowing T1
      {
        type: 'user/message',
        seq: SessionSeq(5),
        time: 2000,
        surfaceOp: { startSeq: SessionSeq(2), endSeq: SessionSeq(3) },
        sourceEventSeqs: [SessionSeq(2), SessionSeq(3)],
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '修订后的完整核心问题' }],
        }),
      } as unknown as SessionEvent,
      // T2 failed with error and produced NO assistant message
      { type: 'turn/start', seq: SessionSeq(6), time: 2001, data: { turn: 2 } } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(7), time: 2002, data: { turn: 2, reason: { kind: 'error' } } } as SessionEvent,
      // T3 retried reusing the dangling replacement prompt and succeeded!
      { type: 'turn/start', seq: SessionSeq(8), time: 3000, data: { turn: 3 } } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(9),
        time: 3001,
        data: {
          turn: 3,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '重试成功的新回答' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(10), time: 3002, data: { turn: 3, reason: { kind: 'completed' } } } as SessionEvent,
    ]
    const extractedMultiRetry = extractAuthenticIncrementalTurns({
      events: multiRetryEvents,
      dreamedUpToSeq: 0,
      currentSeq: 11,
    })
    expect(extractedMultiRetry.hasUnclosedOpenTurn).toBe(false)
    expect(extractedMultiRetry.primaryTurns).toHaveLength(1)
    expect(extractedMultiRetry.primaryTurns[0]!.turnNumber).toBe(3)
    expect(extractedMultiRetry.primaryTurns[0]!.userText).toBe('修订后的完整核心问题')
    expect(extractedMultiRetry.primaryTurns[0]!.assistantText).toBe('重试成功的新回答')

    // Abandoned replacement branch: replacement prompt superseded by a newer authentic human prompt -> does NOT stall `hasUnclosedOpenTurn`!
    const abandonedReplacementEvents: SessionEvent[] = [
      ...multiRetryEvents.slice(0, 7), // T1 completed + replacement at seq 5 + failed T2 (no assistant)
      { type: 'turn/start', seq: SessionSeq(8), time: 3000, data: { turn: 3 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(9),
        time: 3001,
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '算了换个新话题，今天聊什么？' }],
        }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(10),
        time: 3002,
        data: {
          turn: 3,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '聊点轻松的。' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(11), time: 3003, data: { turn: 3, reason: { kind: 'completed' } } } as SessionEvent,
    ]
    const extractedAbandoned = extractAuthenticIncrementalTurns({
      events: abandonedReplacementEvents,
      dreamedUpToSeq: 0,
      currentSeq: 12,
    })
    expect(extractedAbandoned.hasUnclosedOpenTurn).toBe(false)
    expect(extractedAbandoned.primaryTurns).toHaveLength(1)
    expect(extractedAbandoned.primaryTurns[0]!.userText).toBe('算了换个新话题，今天聊什么？')
    expect(extractedAbandoned.primaryTurns[0]!.userText).not.toContain('修订后的完整核心问题')
    expect(extractedAbandoned.primaryTurns[0]!.userText).not.toContain('初版问题')
  })

  it('12. R2 P2 closures: 3-strike backoff with trailing open turn, solo citation staging/commit alignment, and >80 excluded items recall', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')

    // 12A. P1-1 backoff: closed T1 ends at seq 4, open T2 at seq 7 -> after 3 parse failures, 4th call makes 0 LLM calls!
    const trailingOpenEvents: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 1001,
        surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试熔断逻辑。' }] }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '收到。' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
      { type: 'turn/start', seq: SessionSeq(5), time: 2000, data: { turn: 2 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(6),
        time: 2001,
        surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '还在流式中。' }] }),
      } as SessionEvent,
    ]
    let backoffLlmCalls = 0
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await runIncrementalDreaming({
        agentId: 'guzhou',
        topology,
        cas,
        respectFailureBackoff: true,
        sessions: [
          {
            sessionId: 'sess-backoff-open',
            sessionDate: '2026-12-12',
            currentSeq: 7,
            events: trailingOpenEvents,
          },
        ],
        async invokeLlm() {
          backoffLlmCalls += 1
          return { text: 'NOT VALID JSON {{{', totalTokens: 15 }
        },
      })
    }
    // Immediate 2nd..4th calls MUST be suppressed by backoff right after failure #1!
    expect(backoffLlmCalls).toBe(1)

    // 12B. P2-5 solo citation alignment: existing `src: ['solo']` item MUST NOT inflate `proof` in staging OR commit!
    const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
    cas.write(
      paths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(curFacts.content), [
          {
            id: 'm_solo_01',
            text: '我独处时喜欢复盘今天的代码架构。',
            src: ['solo'],
            proof: 1,
            since: '2026-12-12',
          },
        ]),
      ),
      curFacts.sha256,
    )
    let soloPrompt2 = ''
    const soloRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'sess-solo-1',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          isSoloSession: true,
          turns: [{ turnNumber: 1, userText: '', assistantText: '今晚又复盘了一下架构。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-solo-2',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          isSoloSession: true,
          turns: [{ turnNumber: 1, userText: '', assistantText: '继续整理独处笔记。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('继续整理独处笔记')) {
          soloPrompt2 = input.prompt
        }
        return {
          text: JSON.stringify({
            operations: [{ op: 'increment_proof', itemId: 'm_solo_01', turnNumbers: [1] }],
          }),
          totalTokens: 20,
        }
      },
    })
    expect(soloPrompt2).toContain('[m_solo_01 · facts_and_prefs · since:2026-12-12 · proof:1 · recorded-in-this-session]')
    expect(soloRes.proofIncrementedCount).toBe(0)

    // 12C. P2-6 >80 excluded items: with 85 matching items and 84 excluded, item #85 MUST still be recalled!
    const eSandbox = makeSandbox()
    const eCas = new CasFileStore()
    const eTopology = createMemoryTopology(
      {
        memoryRootDir: join(eSandbox, 'memory'),
        externalIndexRootDir: join(eSandbox, 'cache-index'),
      },
      (p, c) => eCas.write(p, c, null),
    )
    const ePaths = eTopology.ensureAgentScaffold('guzhou')
    const exclude84: Record<string, string | null> = {}
    const manyItems = Array.from({ length: 85 }, (_, idx) => {
      const id = `m_many_${String(idx + 1).padStart(3, '0')}`
      const text = `星轨引擎规范编号 ${String(idx + 1).padStart(3, '0')}：模块解耦并保持测试覆盖率。`
      if (idx < 84) {
        exclude84[id] = text
      }
      return { id, text, src: [`s_m#t${String(idx + 1)}`], proof: 1, since: '2026-12-12' }
    })
    // Add 300 unrelated filler items so `星轨引擎` stays well below the 30% high-DF stopword ceiling (`85/385 = 22%`)
    const filler300 = Array.from({ length: 300 }, (_, idx) => ({
      id: `m_efill_${String(idx + 1).padStart(3, '0')}`,
      text: `日常杂记第 ${String(idx + 1)} 篇：窗外云层流动，泡了一杯温热的乌龙茶。`,
      src: [`s_f#t${String(idx + 1)}`],
      proof: 1,
      since: '2026-12-12',
    }))
    const eCur = eCas.read(ePaths.itemFiles.facts_and_prefs)
    eCas.write(
      ePaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(appendAtomicItems(parseAtomicDocument(eCur.content), [...manyItems, ...filler300])),
      eCur.sha256,
    )
    const eWorker = new MemoryIndexWorkerClient('guzhou', ePaths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await eWorker.reconcileFromPlaintext({
        topology: eTopology,
        cas: eCas,
        todayDate: '2026-12-12',
        forceFull: true,
      })
      const hit85 = await eWorker.searchHybrid({
        query: '星轨引擎规范有哪些？',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        excludeItemTexts: exclude84,
        disableVectorSearch: true,
      })
      expect(hit85.hits.map(h => h.itemId)).toEqual(['m_many_085'])
      expect(hit85.diagnostics?.distinctCandidates).toBe(1)
      expect(hit85.diagnostics?.excludedAlreadyInSessionCount).toBe(84)
    } finally {
      await eWorker.dispose()
    }
  })

  it('13. R3 P1 closures: live shared write-back gate, mid-run supersede & staged-ID remap, post-hydration disable/deadline, and strict budget priority + speed', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')

    // 13A. P1-01: Disable sharing while incremental reconcile awaits `getWatermarks()` -> handwritten shared bullet MUST stay untagged!
    const initWorker = new MemoryIndexWorkerClient('guzhou', paths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await initWorker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-12-12',
        forceFull: true,
      })
      const sharedBefore = cas.read(topology.sharedFactsFile)
      cas.write(
        topology.sharedFactsFile,
        `${sharedBefore.content.trimEnd()}\n- 手写公共条目等待水线测试。\n`,
        sharedBefore.sha256,
      )

      let allowSharedNow = true
      let releaseWatermarks!: () => void
      let watermarksPaused!: () => void
      const pausedPromise = new Promise<void>(r => {
        watermarksPaused = r
      })
      const origGetWatermarks = initWorker.getWatermarks.bind(initWorker)
      ;(initWorker as unknown as { getWatermarks: () => Promise<Record<string, string>> }).getWatermarks =
        async () => {
          const w = await origGetWatermarks()
          watermarksPaused()
          await new Promise<void>(r => {
            releaseWatermarks = r
          })
          return w
        }

      const recPromise = initWorker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-12-12',
        forceFull: false,
        persistNormalizedManualTags: true,
        allowPersistSharedTags: () => allowSharedNow,
      })
      await pausedPromise
      allowSharedNow = false
      releaseWatermarks()
      await recPromise

      const sharedAfter = readFileSync(topology.sharedFactsFile, 'utf8')
      expect(sharedAfter).toContain('- 手写公共条目等待水线测试。')
      expect(sharedAfter).not.toMatch(/手写公共条目等待水线测试。.*<!--\s*id:/)
    } finally {
      await initWorker.dispose()
    }

    // 13B. P1-02: Mid-run sharing toggle-off safely handles private->shared supersede (no crash),
    // hides pre-existing shared items from Session B, remaps Session A's staged ID -> committed private ID,
    // and defers batches attempting to mutate pre-existing shared items!
    const sCur = cas.read(topology.sharedFactsFile)
    cas.write(
      topology.sharedFactsFile,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(sCur.content), [
          {
            id: 'm_pre_shared_01',
            text: '既有公共事实条目：机密共享基线。',
            src: ['manual'],
            proof: 1,
            since: '2026-12-11',
          },
        ]),
      ),
      sCur.sha256,
    )
    const pCur = cas.read(paths.itemFiles.facts_and_prefs)
    cas.write(
      paths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(pCur.content), [
          {
            id: 'm_priv_01',
            text: '用户原本习惯使用浅色主题。',
            src: ['s_old#t1'],
            proof: 1,
            since: '2026-12-11',
          },
        ]),
      ),
      pCur.sha256,
    )

    let shareToggleLive = true
    let sessBPromptCaptured = ''
    let stagedSharedIdFromA = ''
    const r3P102Res = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => shareToggleLive,
      sessions: [
        {
          sessionId: 'sess-r3-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '改用深色主题，而且项目部署在东京节点。', assistantText: '明白。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-r3-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '更正一下，项目实际部署在新加坡节点。', assistantText: '好的改过来。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('Session ID: sess-r3-a')) {
          // Flip sharing OFF AFTER Session A finishes staging? Wait: Session A runs with sharing ON;
          // we check BOTH toggle-between-A-and-B (hiding pre-existing shared items from B) AND staged-ID remap!
          // Toggle right before Session B prompt is built via microtask after returning from Session A?
          // Even cleaner: flip right here so Session B sees NO pre-existing shared items, AND test staged-ID
          // divergence separately right below!
          shareToggleLive = false
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'supersede_item',
                  oldItemId: 'm_priv_01',
                  target: 'shared_facts',
                  newText: '用户已切换为深色主题。',
                  turnNumbers: [1],
                },
                {
                  op: 'add_item',
                  target: 'shared_facts',
                  text: '项目部署在东京节点。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 40,
          }
        }
        sessBPromptCaptured = input.prompt
        const m = /\[(m_[a-z0-9]+)\s+·\s+facts_and_prefs[^\]]*\]\s+项目部署在东京节点。/u.exec(input.prompt)
        stagedSharedIdFromA = m?.[1] ?? ''
        return {
          text: JSON.stringify({
            operations: stagedSharedIdFromA
              ? [
                  {
                    op: 'supersede_item',
                    oldItemId: stagedSharedIdFromA,
                    target: 'shared_facts',
                    newText: '项目实际部署在新加坡节点。',
                    turnNumbers: [1],
                  },
                ]
              : [],
          }),
          totalTokens: 40,
        }
      },
    })
    expect(r3P102Res.sharedFactsMutated).toBe(false)
    // Pre-existing shared text MUST NOT leak into Session B after toggle-off!
    expect(sessBPromptCaptured).not.toContain('机密共享基线')
    expect(stagedSharedIdFromA).not.toBe('')
    const privAfter13B = extractAtomicItems(
      parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    // Private supersede into `shared_facts` rerouted cleanly to `facts_and_prefs` without TypeError
    expect(privAfter13B.some(i => i.text.includes('深色主题'))).toBe(true)
    // Session B's correction of Session A's staged shared addition survived commit!
    expect(privAfter13B.some(i => i.text.includes('新加坡节点'))).toBe(true)
    expect(privAfter13B.some(i => i.text.includes('东京节点'))).toBe(false)

    // 13B-2: True staged-ID divergence test (Session A stages under `shared_facts` seed while sharing is ON,
    // Session B supersedes Session A's `shared_facts`-seeded preview ID, THEN sharing flips OFF right before commit ->
    // commit reroutes Session A to `facts_and_prefs` with a DIFFERENT committed ID, remaps staged->committed ID,
    // and Session B's correction STILL applies with ZERO data loss!)
    let shareTogglePreCommit = true
    let stagedSharedSeedId = ''
    const r3RemapRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => shareTogglePreCommit,
      sessions: [
        {
          sessionId: 'sess-r3-remap-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '测试环境跑在法兰克福节点。', assistantText: '记下了。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-r3-remap-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '改一下，测试环境迁到首尔节点了。', assistantText: '好的。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('Session ID: sess-r3-remap-a')) {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'shared_facts',
                  text: '测试环境部署在法兰克福节点。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 30,
          }
        }
        const m = /\[(m_[a-z0-9]+)\s+·\s+shared_facts[^\]]*\]\s+测试环境部署在法兰克福节点。/u.exec(input.prompt)
        stagedSharedSeedId = m?.[1] ?? ''
        // Toggle OFF right before commit!
        shareTogglePreCommit = false
        return {
          text: JSON.stringify({
            operations: stagedSharedSeedId
              ? [
                  {
                    op: 'supersede_item',
                    oldItemId: stagedSharedSeedId,
                    target: 'shared_facts',
                    newText: '测试环境迁移到首尔节点。',
                    turnNumbers: [1],
                  },
                ]
              : [],
          }),
          totalTokens: 30,
        }
      },
    })
    expect(r3RemapRes.sharedFactsMutated).toBe(false)
    expect(stagedSharedSeedId).not.toBe('')
    const privAfterRemap = extractAtomicItems(
      parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    expect(privAfterRemap.some(i => i.text.includes('首尔节点'))).toBe(true)
    expect(privAfterRemap.some(i => i.text.includes('法兰克福节点'))).toBe(false)

    // Pre-existing shared supersede when sharing flips OFF before commit -> batch is deferred cleanly!
    let shareToggleDefer = true
    const deferRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology,
      cas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => shareToggleDefer,
      sessions: [
        {
          sessionId: 'sess-r3-defer',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '更新既有共享基线。', assistantText: '好的。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm() {
        shareToggleDefer = false
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'supersede_item',
                oldItemId: 'm_pre_shared_01',
                newText: '修改后的共享基线。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 20,
        }
      },
    })
    expect(deferRes.sharedFactsMutated).toBe(false)
    expect(deferRes.processedSessions).toBe(0)
    expect(loadPersistedDreamingState(paths.dreamingStateFile).sessions['sess-r3-defer']).toBeUndefined()

    // 13C. P1-03 & P2-05: Post-hydration global disable blocks injection; delayed hydration respects recall deadline!
    const hSandbox = makeSandbox()
    const hCtx = new Context()
    hCtx.plugin(ApsisCoreInfra, { storageDir: join(hSandbox, 'core-data'), yieldCooldownMs: 0 })
    const hMemCfg = {
      memoryRootDir: join(hSandbox, 'memory'),
      externalIndexRootDir: join(hSandbox, 'cache-index'),
      externalModelsCacheDir: join(hSandbox, 'models'),
      externalTraceLogFile: join(hSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      sharePublicFacts: true,
      recallTimeoutMs: 2_000,
      embedding: { mode: 'disabled' as const },
      autoDreamOnIdle: false,
    }
    hCtx.plugin(ApsisMemory, hMemCfg as any)
    await sleep(60)
    try {
      const hMem = hCtx.apsisMemory
      const sc = hMem.cas.read(hMem.topology.sharedFactsFile)
      hMem.cas.write(
        hMem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(sc.content), [
            {
              id: 'm_r3_shared_hit',
              text: '量子望远镜镜片采用碳化硅陶瓷基底。',
              src: ['manual'],
              proof: 1,
              since: '2026-12-12',
            },
          ]),
        ),
        sc.sha256,
      )

      // Patch `reconcileFromPlaintext` on prototype briefly to pause cold hydration for `linyu_r3_disable`
      const origReconcile = MemoryIndexWorkerClient.prototype.reconcileFromPlaintext
      let releaseHydrate!: () => void
      let hydrateEntered!: () => void
      const enteredP = new Promise<void>(r => {
        hydrateEntered = r
      })
      MemoryIndexWorkerClient.prototype.reconcileFromPlaintext = async function patched(opts) {
        if ((this as unknown as { agentId: string }).agentId === 'linyu_r3_disable') {
          hydrateEntered()
          await new Promise<void>(r => {
            releaseHydrate = r
          })
        } else if ((this as unknown as { agentId: string }).agentId === 'linyu_r3_slow') {
          await new Promise<void>(r => setTimeout(r, 320))
        }
        return origReconcile.call(this, opts)
      }
      try {
        // P1-03: Disable memory globally while cold hydration is suspended -> pre-step MUST NOT inject!
        const sessDisable = createTestSession(brandString<SessionId>('sess-r3-disable'))
        hMem.bindSessionToAgent(sessDisable, 'linyu_r3_disable')
        const baseDecision = {
          kind: 'enter' as const,
          messages: [
            createUserMessage({
              source: { kind: 'user' },
              content: [{ type: 'text', text: '量子望远镜镜片是什么基底？' }],
            }),
          ],
        }
        const preStepPromise = (hCtx as unknown as {
          waterfall(
            name: string,
            payload: unknown,
            inner: () => Promise<typeof baseDecision>,
          ): Promise<{ messages: Message[] }>
        }).waterfall(
          'agent/pre-step',
          { agent: { session: sessDisable }, turn: 1, step: 1 },
          async () => baseDecision,
        )
        await enteredP
        // Flip global memory OFF via volatile config update before hydration completes
        ;(hMemCfg as { enabled: boolean }).enabled = false
        ;(hCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
        releaseHydrate()
        const finalDecision = await preStepPromise
        expect(finalDecision.messages.length).toBe(1)

        // Re-enable memory and verify P2-05 delayed hydration honors `timeoutMs: 120` instead of waiting 320ms!
        ;(hMemCfg as { enabled: boolean }).enabled = true
        ;(hCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
        const t0 = performance.now()
        const slowOut = await hMem.searchMemory({
          agentId: 'linyu_r3_slow',
          query: '量子望远镜镜片是什么基底？',
          timeoutMs: 120,
          disableVectorSearch: true,
        })
        const wallMs = performance.now() - t0
        expect(slowOut.timedOut).toBe(true)
        expect(wallMs).toBeLessThan(260)
        expect(slowOut.elapsedMs).toBeGreaterThanOrEqual(100)
        // Wait for background slow hydration promise to settle cleanly before teardown
        await new Promise(r => setTimeout(r, 240))
      } finally {
        MemoryIndexWorkerClient.prototype.reconcileFromPlaintext = origReconcile
      }
    } finally {
      await hCtx.fiber.dispose()
    }

    // 13D. P1-04 & P2-10: Secondary summaries dropped BEFORE existing items, 1000-token budget with huge identity
    // metadata stays strictly <= ceiling with lossless user turn, and 300-turn fitting stays fast!
    const bSandbox = makeSandbox()
    const bCas = new CasFileStore()
    const bTopo = createMemoryTopology(
      {
        memoryRootDir: join(bSandbox, 'memory'),
        externalIndexRootDir: join(bSandbox, 'cache-index'),
      },
      (p, c) => bCas.write(p, c, null),
    )
    const bPaths = bTopo.ensureAgentScaffold('guzhou')
    const items60 = Array.from({ length: 60 }, (_, idx) => ({
      id: `m_b60_${String(idx + 1).padStart(2, '0')}`,
      text: `既有背景条目编号 ${String(idx + 1).padStart(2, '0')}：模块结构清晰且职责单一。`,
      src: [`s_b#t${String(idx + 1)}`],
      proof: 1,
      since: '2026-12-11',
    }))
    const bCur = bCas.read(bPaths.itemFiles.facts_and_prefs)
    bCas.write(
      bPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(appendAtomicItems(parseAtomicDocument(bCur.content), items60)),
      bCur.sha256,
    )

    // Probe 1: 60 existing items + 5,100-char secondary summary at budget where all 60 items fit without summary ->
    // summary dropped FIRST, ALL 60 existing items kept (matching no-summary control)!
    let controlNoSecPrompt = ''
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopo,
      cas: bCas,
      maxTokensPerRun: 6_000,
      sessions: [
        {
          sessionId: 'sess-sec-prio-ctrl',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '简短确认一下今天进度。', assistantText: '一切正常。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        controlNoSecPrompt = input.prompt
        return { text: '{"operations":[]}', totalTokens: 20 }
      },
    })
    expect(controlNoSecPrompt).toContain('m_b60_01')
    expect(controlNoSecPrompt).toContain('m_b60_60')

    let secPriorityPrompt = ''
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopo,
      cas: bCas,
      maxTokensPerRun: 6_000,
      sessions: [
        {
          sessionId: 'sess-sec-prio',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          compactedSummaries: ['历史压缩摘要'.repeat(850)], // ~5,100 CJK chars -> >5,300 tokens
          turns: [{ turnNumber: 1, userText: '简短确认一下今天进度。', assistantText: '一切正常。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        secPriorityPrompt = input.prompt
        return { text: '{"operations":[]}', totalTokens: 20 }
      },
    })
    expect(secPriorityPrompt).not.toContain('<secondary-compacted-context>')
    expect(secPriorityPrompt).toContain('m_b60_01')
    expect(secPriorityPrompt).toContain('m_b60_60')

    // Probe 2b: giant Turn 1 under 1,000-token budget clips strictly <= 880, AND subsequent session whose remaining ceiling
    // cannot fit compact prompt + Turn 1 stops cleanly without invoking LLM or advancing its watermark!
    let giantSys = ''
    let giantUser = ''
    const giantRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopo,
      cas: bCas,
      maxTokensPerRun: 1_000,
      sessions: [
        {
          sessionId: 'sess-giant-t1',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [
            {
              turnNumber: 1,
              userText: '超长单轮需求说明需要裁剪到预算内。'.repeat(180),
              assistantText: '超长单轮回复说明同样需要裁剪。'.repeat(180),
              endEventSeq: 4,
            },
          ],
        },
      ],
      async invokeLlm(input) {
        giantSys = input.system
        giantUser = input.prompt
        return { text: '{"operations":[]}', totalTokens: 50 }
      },
    })
    expect(giantRes.processedSessions).toBe(1)
    expect(estimatePromptTokens(giantSys + giantUser)).toBeLessThanOrEqual(880)

    let twoSessLlmCalls = 0
    const twoSessRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopo,
      cas: bCas,
      maxTokensPerRun: 1_000,
      sessions: [
        {
          sessionId: 'sess-budget-first',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '第一段简短确认。', assistantText: '好的。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-budget-second',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '第二段剩余预算装不下。', assistantText: '应跳过。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm() {
        twoSessLlmCalls += 1
        return { text: '{"operations":[]}', totalTokens: 520 }
      },
    })
    expect(twoSessLlmCalls).toBe(1)
    expect(twoSessRes.processedSessions).toBe(1)
    expect(twoSessRes.stoppedByTokenBudget).toBe(true)
    expect(twoSessRes.remainingBacklogSessions).toBe(1)

    // Probe 2: 1,000-token budget with long CJK identity metadata -> drops optional metadata, fits strictly <= 880 tokens, lossless user turn!
    const userMsg85 = '记住这条重要决定：以后所有新项目默认采用 pnpm 工作区管理，并开启严格类型检查与自动化端到端回归测试，前端动画优先保证低功耗丝滑帧率，并且完整保留这一句末尾验收标记END85。'
    let tightSys = ''
    let tightUser = ''
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopo,
      cas: bCas,
      maxTokensPerRun: 1_000,
      agentDisplayName: '顾舟长名称测试'.repeat(12),
      agentBio: '这是一段很长的伙伴简介用来测试极小预算下元信息降级逻辑'.repeat(8),
      userDisplayName: '沐瑶长名称测试'.repeat(12),
      userBio: '这是一段很长的用户简介用来测试极小预算下元信息降级逻辑'.repeat(8),
      sessions: [
        {
          sessionId: 'sess-1000-meta',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: userMsg85, assistantText: '记下了。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        tightSys = input.system
        tightUser = input.prompt
        return { text: '{"operations":[]}', totalTokens: 20 }
      },
    })
    expect(tightUser).toContain('END85')
    expect(estimatePromptTokens(tightSys + tightUser)).toBeLessThanOrEqual(880)

    // Probe 3 (P2-10): 300-turn session prompt fitting completes fast (< 250ms, was 408-509ms)!
    const turns300 = Array.from({ length: 300 }, (_, idx) => ({
      turnNumber: idx + 1,
      userText: `第 ${String(idx + 1)} 轮长对话内容：讨论模块解耦、异步流水线与状态机边界条件。`,
      assistantText: `第 ${String(idx + 1)} 轮回复：建议把纯函数逻辑与副作用隔离，并用确定性单测覆盖。`,
      endEventSeq: (idx + 1) * 4,
    }))
    const tFitStart = performance.now()
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: bTopo,
      cas: bCas,
      maxTokensPerRun: 6_000,
      sessions: [
        {
          sessionId: 'sess-300-fast',
          sessionDate: '2026-12-12',
          currentSeq: 1200,
          turns: turns300,
        },
      ],
      async invokeLlm() {
        return { text: '{"operations":[]}', totalTokens: 50 }
      },
    })
    expect(performance.now() - tFitStart).toBeLessThan(250)
  })

  it('14. R3 P2 closures: sliced failure 3-strike breaker, cancelled queued state reset, cold backlog starvation (640 unclosed & 40 breaker-blocked), and disposal lineage guard', async () => {
    const sandbox = makeSandbox()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('guzhou')

    // 14A. P2-01: Sliced failures (2 closed turns ending at seq 4 & 8 + open turn at 9, budget forces slice to Turn 1)
    // MUST respect immediate cooldown AND trip the true 3-strike dead-letter breaker!
    const slicedEvents: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 1001,
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `第一轮较长消息：${'记录工程架构设计要点与边界条件。'.repeat(18)}` }],
        }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '收到第一轮。' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
      { type: 'turn/start', seq: SessionSeq(5), time: 2000, data: { turn: 2 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(6),
        time: 2001,
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `第二轮较长消息：${'继续讨论模块拆分与缓存一致性。'.repeat(18)}` }],
        }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(7),
        time: 2002,
        data: {
          turn: 2,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '收到第二轮。' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(8), time: 2003, data: { turn: 2, reason: { kind: 'completed' } } } as SessionEvent,
      { type: 'turn/start', seq: SessionSeq(9), time: 3000, data: { turn: 3 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(10),
        time: 3001,
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '第三轮还在流式中。' }],
        }),
      } as SessionEvent,
    ]
    let slicedCalls = 0
    for (let i = 0; i < 4; i += 1) {
      await runIncrementalDreaming({
        agentId: 'guzhou',
        topology,
        cas,
        maxTokensPerRun: 1_000,
        respectFailureBackoff: true,
        sessions: [
          {
            sessionId: 'sess-sliced-fail',
            sessionDate: '2026-12-12',
            currentSeq: 11,
            events: slicedEvents,
          },
        ],
        async invokeLlm() {
          slicedCalls += 1
          return { text: 'INVALID JSON {{{', totalTokens: 10 }
        },
      })
    }
    expect(slicedCalls).toBe(1)
    expect(loadPersistedDreamingState(paths.dreamingStateFile).failedAttempts?.['sess-sliced-fail']?.lastFailedSeq).toBe(8)

    // Simulate cooldown expiry twice more to reach strike 3, then expire cooldown again -> strike 4 MUST still be dead-lettered!
    for (let strike = 2; strike <= 4; strike += 1) {
      const st = loadPersistedDreamingState(paths.dreamingStateFile)
      writeFileSync(
        paths.dreamingStateFile,
        JSON.stringify({
          ...st,
          failedAttempts: {
            ...st.failedAttempts,
            'sess-sliced-fail': {
              ...st.failedAttempts!['sess-sliced-fail']!,
              nextRetryAfter: Date.now() - 10_000,
            },
          },
        }),
        'utf8',
      )
      await runIncrementalDreaming({
        agentId: 'guzhou',
        topology,
        cas,
        maxTokensPerRun: 1_000,
        respectFailureBackoff: true,
        sessions: [
          {
            sessionId: 'sess-sliced-fail',
            sessionDate: '2026-12-12',
            currentSeq: 11,
            events: slicedEvents,
          },
        ],
        async invokeLlm() {
          slicedCalls += 1
          return { text: 'INVALID JSON {{{', totalTokens: 10 }
        },
      })
    }
    // Exactly 3 strikes total — 4th attempt after expired cooldown made 0 LLM calls!
    expect(slicedCalls).toBe(3)

    // 14B. P2-02: Cancelling a queued auto-Dreaming task resets exposed `dreaming.state` from `'queued'` -> `'idle'`!
    const qSandbox = makeSandbox()
    const qCtx = new Context()
    qCtx.plugin(ApsisCoreInfra, { storageDir: join(qSandbox, 'core-data'), yieldCooldownMs: 0 })
    const qMemCfg = {
      memoryRootDir: join(qSandbox, 'memory'),
      externalIndexRootDir: join(qSandbox, 'cache-index'),
      externalModelsCacheDir: join(qSandbox, 'models'),
      externalTraceLogFile: join(qSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      autoDreamOnIdle: true,
      embedding: { mode: 'disabled' as const },
    }
    qCtx.plugin(ApsisMemory, qMemCfg as any)
    await sleep(60)
    try {
      let releaseBlocker!: () => void
      let blockerStarted!: () => void
      const blockerStartedP = new Promise<void>(r => {
        blockerStarted = r
      })
      const blocker = qCtx.apsisCoreInfra.enqueueTask({
        kind: 'test:blocker',
        label: 'Hold guzhou scope',
        scopeKey: 'agent:guzhou',
        priority: 'high',
        async run() {
          blockerStarted()
          await new Promise<void>(r => {
            releaseBlocker = r
          })
          return true
        },
      })
      await blockerStartedP

      const queuedDreamP = (qCtx.apsisMemory.runDreaming as (opts: unknown) => Promise<unknown>)({
        agentId: 'guzhou',
        backgroundAuto: true,
        sessions: [
          {
            sessionId: 'sess-queued-cancel',
            sessionDate: '2026-12-12',
            currentSeq: 4,
            turns: [{ turnNumber: 1, userText: '排队取消测试。', assistantText: '好的。', endEventSeq: 4 }],
          },
        ],
        async customInvokeLlm() {
          return { text: '{"operations":[]}', totalTokens: 10 }
        },
      })
      await new Promise(r => setTimeout(r, 20))
      expect(qCtx.apsisMemory.getSnapshot().agents['guzhou']?.dreaming.state).toBe('queued')

      // Flip `autoDreamOnIdle: false` via volatile update -> queued task is cancelled AND state returns to `'idle'`!
      ;(qMemCfg as { autoDreamOnIdle: boolean }).autoDreamOnIdle = false
      ;(qCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      await expect(queuedDreamP).rejects.toThrow()
      expect(qCtx.apsisMemory.getSnapshot().agents['guzhou']?.dreaming.state).toBe('idle')

      releaseBlocker()
      await blocker.result
    } finally {
      await qCtx.fiber.dispose()
    }

    // 14C & 14D. P2-03 (640 unclosed + 40 breaker-blocked cold sessions) & P2-04 (rejected observeSession after dispose)
    const cSandbox = makeSandbox()
    const cCtx = new Context()
    const coldEventsMap = new Map<string, SessionEvent[]>()
    let rejectPendingObserve: ((err: Error) => void) | undefined
    let pendingObserveStarted!: () => void
    const pendingObserveStartedP = new Promise<void>(r => {
      pendingObserveStarted = r
    })
    let holdColdSid = ''
    ;(cCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionQuery')
    ;(cCtx as unknown as { set(k: string, v: unknown): void }).set('sessionQuery', {
      async observeSession(sid: string) {
        if (sid === holdColdSid) {
          pendingObserveStarted()
          await new Promise<void>((_res, rej) => {
            rejectPendingObserve = rej
          })
        }
        const evs = coldEventsMap.get(sid)
        if (!evs) throw new Error(`missing ${sid}`)
        return { header: { origin: 'foreground' }, events: evs }
      },
    })
    cCtx.plugin(ApsisMemory, {
      memoryRootDir: join(cSandbox, 'memory'),
      externalIndexRootDir: join(cSandbox, 'cache-index'),
      externalModelsCacheDir: join(cSandbox, 'models'),
      externalTraceLogFile: join(cSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      autoDreamOnIdle: false,
      embedding: { mode: 'disabled' as const },
    } as any)
    await sleep(60)
    try {
      const cMem = cCtx.apsisMemory
      const cPaths = cMem.topology.ensureAgentScaffold('guzhou')

      const closedReadyEvents: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
        {
          type: 'user/message',
          seq: SessionSeq(2),
          time: 1001,
          surfaceOp: 'append',
          data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '很久以前的重要决定：使用严格类型检查。' }] }),
        } as SessionEvent,
        {
          type: 'assistant/message',
          seq: SessionSeq(3),
          time: 1002,
          data: {
            turn: 1,
            step: 1,
            message: createAssistantMessage({
              source: { provider: 'deepseek-official', model: 'deepseek-flash' },
              content: [{ type: 'text', text: '明白。' }],
            }),
          },
        } as SessionEvent,
        { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
      ]
      const unclosedOnlyEvents: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(1), time: 2000, data: { turn: 1 } } as SessionEvent,
        {
          type: 'user/message',
          seq: SessionSeq(2),
          time: 2001,
          surfaceOp: 'append',
          data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '断电未关闭会话。' }] }),
        } as SessionEvent,
      ]
      const closedPlusOpenEvents: SessionEvent[] = [
        ...closedReadyEvents,
        { type: 'turn/start', seq: SessionSeq(5), time: 2500, data: { turn: 2 } } as SessionEvent,
        {
          type: 'user/message',
          seq: SessionSeq(6),
          time: 2501,
          surfaceOp: 'append',
          data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '挂起的开放轮次。' }] }),
        } as SessionEvent,
      ]

      // 14C-1: 640 unclosed-only cold sessions + 1 older ready session -> Pass 2 reaches and consolidates older ready session!
      const lineageSeed: Record<string, Record<string, unknown>> = {
        'cold-ready-oldest': {
          origin: 'foreground',
          agentId: 'guzhou',
          mode: 'write',
          lastKnownSeq: 4,
          updatedAt: 100,
        },
      }
      coldEventsMap.set('cold-ready-oldest', closedReadyEvents)
      for (let i = 0; i < 640; i += 1) {
        const sid = `cold-unclosed-${String(i).padStart(3, '0')}`
        lineageSeed[sid] = {
          origin: 'foreground',
          agentId: 'guzhou',
          mode: 'write',
          lastKnownSeq: 2,
          updatedAt: 1_000 + i,
        }
        coldEventsMap.set(sid, unclosedOnlyEvents)
      }
      writeFileSync(
        cMem.topology.sessionLineageFile,
        JSON.stringify({ version: 1, sessions: lineageSeed }),
        'utf8',
      )

      const seenIds640: string[] = []
      const runBgPass = async () =>
        (cMem.runDreaming as (opts: unknown) => Promise<{ processedSessions: number }>)({
          agentId: 'guzhou',
          backgroundAuto: false,
          async customInvokeLlm(input: { prompt: string }) {
            const m = /Session ID:\s*(\S+)/.exec(input.prompt)
            if (m?.[1]) seenIds640.push(m[1])
            return { text: '{"operations":[]}', totalTokens: 10 }
          },
        })
      await runBgPass()
      await runBgPass()
      expect(seenIds640).toContain('cold-ready-oldest')

      // 14C-2: 40 breaker-blocked cold sessions (closed seq 4 + trailing open seq 6) + 1 older ready session
      const lineage40: Record<string, Record<string, unknown>> = {
        'cold-ready-after-breaker': {
          origin: 'foreground',
          agentId: 'guzhou',
          mode: 'write',
          lastKnownSeq: 4,
          updatedAt: 100,
        },
      }
      const failedAttempts40: Record<string, { count: number; lastFailedSeq: number; nextRetryAfter: number }> = {}
      coldEventsMap.set('cold-ready-after-breaker', closedReadyEvents)
      for (let i = 0; i < 40; i += 1) {
        const sid = `cold-breaker-${String(i).padStart(2, '0')}`
        lineage40[sid] = {
          origin: 'foreground',
          agentId: 'guzhou',
          mode: 'write',
          lastKnownSeq: 6,
          updatedAt: 2_000 + i,
        }
        failedAttempts40[sid] = { count: 3, lastFailedSeq: 4, nextRetryAfter: Date.now() + 600_000 }
        coldEventsMap.set(sid, closedPlusOpenEvents)
      }
      writeFileSync(
        cMem.topology.sessionLineageFile,
        JSON.stringify({ version: 1, sessions: lineage40 }),
        'utf8',
      )
      writeFileSync(
        cPaths.dreamingStateFile,
        JSON.stringify({ sessions: {}, failedAttempts: failedAttempts40 }),
        'utf8',
      )
      // Trigger collector with `respectBackoff = true` (`backgroundAuto: true` with `autoDreamOnIdle` temporarily enabled?
      // Better: directly verify by calling with `backgroundAuto: false` won't set `respectBackoff`, so enable `autoDreamOnIdle` via a fresh mount or check via `backgroundAuto`!)
      const b2Sandbox = makeSandbox()
      const b2Ctx = new Context()
      ;(b2Ctx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionQuery')
      ;(b2Ctx as unknown as { set(k: string, v: unknown): void }).set('sessionQuery', {
        async observeSession(sid: string) {
          const evs = coldEventsMap.get(sid)
          if (!evs) throw new Error(`missing ${sid}`)
          return { header: { origin: 'foreground' }, events: evs }
        },
      })
      b2Ctx.plugin(ApsisMemory, {
        memoryRootDir: join(b2Sandbox, 'memory'),
        externalIndexRootDir: join(b2Sandbox, 'cache-index'),
        externalModelsCacheDir: join(b2Sandbox, 'models'),
        externalTraceLogFile: join(b2Sandbox, 'traces.jsonl'),
        defaultAgentId: 'guzhou',
        enabled: true,
        autoDreamOnIdle: true,
        embedding: { mode: 'disabled' as const },
      } as any)
      await sleep(60)
      try {
        const b2Mem = b2Ctx.apsisMemory
        const b2Paths = b2Mem.topology.ensureAgentScaffold('guzhou')
        writeFileSync(
          b2Mem.topology.sessionLineageFile,
          JSON.stringify({ version: 1, sessions: lineage40 }),
          'utf8',
        )
        writeFileSync(
          b2Paths.dreamingStateFile,
          JSON.stringify({ sessions: {}, failedAttempts: failedAttempts40 }),
          'utf8',
        )
        const seenBreakerIds: string[] = []
        await (b2Mem.runDreaming as (opts: unknown) => Promise<unknown>)({
          agentId: 'guzhou',
          backgroundAuto: true,
          async customInvokeLlm(input: { prompt: string }) {
            const m = /Session ID:\s*(\S+)/.exec(input.prompt)
            if (m?.[1]) seenBreakerIds.push(m[1])
            return { text: '{"operations":[]}', totalTokens: 10 }
          },
        })
        expect(seenBreakerIds).toContain('cold-ready-after-breaker')
      } finally {
        await b2Ctx.fiber.dispose()
      }

      // 14D. P2-04: Rejecting `observeSession()` after plugin disposal MUST NOT mutate lineage `coldReadFailures`!
      holdColdSid = 'cold-dispose-reject'
      writeFileSync(
        cMem.topology.sessionLineageFile,
        JSON.stringify({
          version: 1,
          sessions: {
            [holdColdSid]: {
              origin: 'foreground',
              agentId: 'guzhou',
              mode: 'write',
              lastKnownSeq: 4,
              updatedAt: 500,
            },
          },
        }),
        'utf8',
      )
      const dreamPendingP = cMem.runDreaming({
        agentId: 'guzhou',
        async customInvokeLlm() {
          return { text: '{"operations":[]}', totalTokens: 10 }
        },
      })
      await pendingObserveStartedP
      await cCtx.fiber.dispose()
      const rejectFn = rejectPendingObserve as ((err: Error) => void) | undefined
      rejectFn?.(new Error('late rejection after disposal'))
      await dreamPendingP.catch(() => {})
      const lineageAfterDispose = loadSessionLineageLedger(cMem.topology.sessionLineageFile)
      expect(lineageAfterDispose.sessions[holdColdSid]?.coldReadFailures ?? 0).toBe(0)
    } finally {
      await cCtx.fiber.dispose().catch(() => {})
    }
  })

  it('15. R3 P2 index/watcher/search closures: cold hydration preserves shared watcher diff, Unicode identifiers (Việt_Nam/ＡＰＳＩＳ_HOME/v４.１), limit:85 uncapped, and pure FTS exclusion', async () => {
    // 15A. P2-06: Cold partner B hydrating an externally edited `shared/facts.md` MUST NOT hide the change from `cas.inspectExternalChange`!
    const wSandbox = makeSandbox()
    const wCtx = new Context()
    wCtx.plugin(ApsisMemory, {
      memoryRootDir: join(wSandbox, 'memory'),
      externalIndexRootDir: join(wSandbox, 'cache-index'),
      externalModelsCacheDir: join(wSandbox, 'models'),
      externalTraceLogFile: join(wSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      sharePublicFacts: true,
      autoDreamOnIdle: false,
      embedding: { mode: 'disabled' as const },
    } as any)
    await sleep(60)
    try {
      const wMem = wCtx.apsisMemory
      // Warm partner A establishes initial baseline hash in `cas`
      const origShared = wMem.cas.read(wMem.topology.sharedFactsFile)
      wMem.cas.write(
        wMem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(origShared.content), [
            {
              id: 'm_watch_01',
              text: '外置磁盘编辑前的旧公共事实：采用旧协议。',
              src: ['manual'],
              proof: 1,
              since: '2026-12-11',
            },
          ]),
        ),
        origShared.sha256,
      )
      await wMem.reconcileAgentIndex('guzhou', true, false)

      // External editor modifies `shared/facts.md` directly on disk (bypassing `cas.write`)
      const editedText = readFileSync(wMem.topology.sharedFactsFile, 'utf8').replace(
        '采用旧协议',
        '采用全新北极星协议',
      )
      writeFileSync(wMem.topology.sharedFactsFile, editedText, 'utf8')

      // Cold partner B hydrates via `searchMemory` BEFORE watcher debounce fires
      const coldBHit = await wMem.searchMemory({
        agentId: 'linyu_cold_b',
        query: '北极星协议是什么？',
        includeShared: true,
        disableVectorSearch: true,
      })
      expect(coldBHit.hits.some(h => h.textPreview.includes('北极星协议'))).toBe(true)

      // Watcher's `cas.inspectExternalChange` MUST STILL detect the external edit so warm partner A gets updated!
      const extDiff = wMem.cas.inspectExternalChange(wMem.topology.sharedFactsFile)
      expect(extDiff.changed).toBe(true)
    } finally {
      await wCtx.fiber.dispose()
    }

    // 15B & 15C. P2-07 (Unicode identifiers), P2-08 (limit:85 returns 85), P2-09 (pure `searchFts` exclusion)
    const uSandbox = makeSandbox()
    const uCas = new CasFileStore()
    const uTopo = createMemoryTopology(
      {
        memoryRootDir: join(uSandbox, 'memory'),
        externalIndexRootDir: join(uSandbox, 'cache-index'),
      },
      (p, c) => uCas.write(p, c, null),
    )
    const uPaths = uTopo.ensureAgentScaffold('guzhou')
    const unicodeItems = [
      { id: 'm_uni_vn', text: '旅行备忘：Việt_Nam 河内老城区咖啡馆。', src: ['s_u#t1'], proof: 1, since: '2026-12-12' },
      { id: 'm_uni_fw1', text: '全角环境变量名：ＡＰＳＩＳ_HOME 目录。', src: ['s_u#t2'], proof: 1, since: '2026-12-12' },
      { id: 'm_uni_fw2', text: '全角版本号标注：v４.１ 里程碑。', src: ['s_u#t3'], proof: 1, since: '2026-12-12' },
    ]
    const distinctTopics = [
      '天文观测', '海洋测绘', '声学共振', '陶瓷釉料', '光学棱镜', '风洞实验', '量子退相干', '极地科考', '古籍修复', '机械钟表',
      '植物标本', '地震波形', '流体模拟', '射电阵列', '晶体生长', '神经可塑', '轨道力学', '水文监测', '气象雷达', '超导磁体',
      '微型马达', '密码协议', '音频母带', '色彩管理', '版画雕刻', '木工榫卯', '咖啡烘焙', '茶园土壤', '冰川钻探', '火山岩相',
      '珊瑚生态', '候鸟迁徙', '蜂群导航', '深海热泉', '沙漠光伏', '潮汐发电', '风力叶片', '氢能储罐', '固态电池', '碳纤维编织',
      '精密研磨', '激光焊接', '真空镀膜', '微流控芯', '生物发酵', '酶促催化', '基因测序', '蛋白折叠', '免疫应答', '细胞成像',
      '频谱分析', '滤波设计', '天线阵列', '卫星链路', '光纤传感', '红外热像', '毫米波段', '脉冲压缩', '信道编码', '时钟同步',
      '图论算法', '编译优化', '内存分配', '调度策略', '共识协议', '存储引擎', '索引压缩', '查询规划', '向量量化', '差分隐私',
      '几何建模', '光线追踪', '物理布料', '粒子系统', '骨骼动画', '程序纹理', '地形生成', '声场混响', '触觉反馈', '眼动追踪',
      '书画装裱', '丝绸织造', '青铜铸造', '玻璃吹制', '皮革鞣制',
    ]
    const items85 = distinctTopics.map((topic, idx) => ({
      id: `m_lim_${String(idx + 1).padStart(3, '0')}`,
      text: `星海蓝图专题 ${String(idx + 1).padStart(3, '0')}：聚焦${topic}方向的独特实验笔记与参数清单。`,
      src: [`s_l#t${String(idx + 1)}`],
      proof: 1,
      since: '2026-12-12',
    }))
    const fillers300 = Array.from({ length: 300 }, (_, idx) => ({
      id: `m_ufill_${String(idx + 1).padStart(3, '0')}`,
      text: `普通日记第 ${String(idx + 1)} 条：夜晚微风吹过窗台。`,
      src: [`s_f#t${String(idx + 1)}`],
      proof: 1,
      since: '2026-12-12',
    }))
    const uCur = uCas.read(uPaths.itemFiles.facts_and_prefs)
    uCas.write(
      uPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(uCur.content), [...unicodeItems, ...items85, ...fillers300]),
      ),
      uCur.sha256,
    )

    const uWorker = new MemoryIndexWorkerClient('guzhou', uPaths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await uWorker.reconcileFromPlaintext({
        topology: uTopo,
        cas: uCas,
        todayDate: '2026-12-12',
        forceFull: true,
      })

      // P2-07: Unicode identifiers MUST each return 1 exact hit!
      for (const [q, expectedId] of [
        ['Việt_Nam', 'm_uni_vn'],
        ['ＡＰＳＩＳ_HOME', 'm_uni_fw1'],
        ['v４.１', 'm_uni_fw2'],
      ] as const) {
        const res = await uWorker.searchHybrid({
          query: q,
          includeShared: true,
          limit: 3,
          maxTokens: 600,
          disableVectorSearch: true,
        })
        expect(res.hits.map(h => h.itemId)).toEqual([expectedId])
      }

      // P2-08: `limit: 85` with sufficient token budget returns ALL 85 hits (not capped at 80)!
      const bigRes = await uWorker.searchHybrid({
        query: '星海蓝图',
        includeShared: true,
        limit: 85,
        maxTokens: 20_000,
        disableVectorSearch: true,
      })
      expect(bigRes.hits).toHaveLength(85)

      // P2-09: Pure `searchFts` honors `excludeItemTexts`!
      const ftsWithExcl = await uWorker.searchFts({
        query: 'Việt_Nam',
        includeShared: true,
        limit: 3,
        excludeItemTexts: { m_uni_vn: '旅行备忘：Việt_Nam 河内老城区咖啡馆。' },
      })
      expect(ftsWithExcl.hits).toHaveLength(0)
    } finally {
      await uWorker.dispose()
    }
  })

  it('16. R4 Dreaming & engine closures: proof-increment shared provenance, semantic-lookup toggle, historical remainder budget, cold reopen breaker, manual backoff parity, duplicate preview supersede, and deferred self-cognition guard', async () => {
    // 16A. P1-02 (R4): Proof increment preserves `isPreExistingShared` AND sharing OFF during `findRelevantItemIds` hides shared text!
    const p102Sandbox = makeSandbox()
    const p102Cas = new CasFileStore()
    const p102Topo = createMemoryTopology(
      {
        memoryRootDir: join(p102Sandbox, 'memory'),
        externalIndexRootDir: join(p102Sandbox, 'cache-index'),
      },
      (p, c) => p102Cas.write(p, c, null),
    )
    const p102Paths = p102Topo.ensureAgentScaffold('guzhou')
    const sharedCur = p102Cas.read(p102Topo.sharedFactsFile)
    p102Cas.write(
      p102Topo.sharedFactsFile,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(sharedCur.content), [
          {
            id: 'm_r4_shared_secret',
            text: '跨伙伴机密共享事实：部署集群位于极光观测站。',
            src: ['s_old_0#t1'],
            proof: 1,
            since: '2026-12-10',
          },
        ]),
      ),
      sharedCur.sha256,
    )
    // Add 85 private items so `findRelevantItemIds` triggers on Session B!
    const priv85 = Array.from({ length: 85 }, (_, i) => ({
      id: `m_r4_priv_${String(i + 1).padStart(2, '0')}`,
      text: `私有背景条目 ${String(i + 1).padStart(2, '0')}：日常笔记记录。`,
      src: [`s_p#t${String(i + 1)}`],
      proof: 1,
      since: '2026-12-10',
    }))
    const privCur = p102Cas.read(p102Paths.itemFiles.facts_and_prefs)
    p102Cas.write(
      p102Paths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(appendAtomicItems(parseAtomicDocument(privCur.content), priv85)),
      privCur.sha256,
    )

    let shareOn = true
    let lookupCount = 0
    let promptB = ''
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: p102Topo,
      cas: p102Cas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => shareOn,
      async findRelevantItemIds() {
        // Flip sharing OFF *during* semantic lookup on Session B (2nd lookup, NOT 1st)!
        lookupCount += 1
        if (lookupCount === 2) {
          shareOn = false
        }
        return ['m_r4_shared_secret']
      },
      sessions: [
        {
          sessionId: 'sess-r4-p102-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '确认极光观测站。', assistantText: '明白。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-r4-p102-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '聊聊极光观测站配置。', assistantText: '好。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('Session ID: sess-r4-p102-a')) {
          // Increment proof on pre-existing shared item while sharing is ON
          return {
            text: JSON.stringify({
              operations: [{ op: 'increment_proof', itemId: 'm_r4_shared_secret', turnNumbers: [1] }],
            }),
            totalTokens: 30,
          }
        }
        promptB = input.prompt
        return { text: '{"operations":[]}', totalTokens: 30 }
      },
    })
    expect(promptB).not.toContain('m_r4_shared_secret')
    expect(promptB).not.toContain('跨伙伴机密共享事实')
    const existingBlockB = promptB.split('</existing-active-items>')[0] ?? ''
    expect(existingBlockB).not.toContain('极光观测站')

    // 16B. P1-04 (R4): Small remaining budget (164 tokens) is NOT rounded back up to 1,000!
    let remainderLlmCalls = 0
    const remRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: p102Topo,
      cas: p102Cas,
      maxTokensPerRun: 164,
      sessions: [
        {
          sessionId: 'sess-r4-rem164',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '剩余 164 token 不应拉起 LLM。', assistantText: '好。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm() {
        remainderLlmCalls += 1
        return { text: '{"operations":[]}', totalTokens: 500 }
      },
    })
    expect(remainderLlmCalls).toBe(0)
    expect(remRes.consumedTokens).toBe(0)
    expect(remRes.stoppedByTokenBudget).toBe(true)

    // 16C. P2-01 (R4): Reopening unchanged cold session (trailing metadata bumps currentSeq 7 -> 8 while last closed turn ends at 4)
    // MUST keep breaker key at 4 and permit 0 LLM calls on 4th attempt after 3 failures!
    const reopenEvents7: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 1001,
        surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试冷重开熔断键。' }] }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '收到。' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
      {
        type: 'plugin/record',
        seq: SessionSeq(7),
        time: 1004,
        ignorable: true,
        data: { type: 'plugin:apsis-memory/session-mode', mode: 'write' },
      } as unknown as SessionEvent,
    ]
    const reopenEvents8: SessionEvent[] = [
      ...reopenEvents7,
      {
        type: 'plugin/record',
        seq: SessionSeq(8),
        time: 1005,
        ignorable: true,
        data: { type: 'plugin:apsis-memory/session-mode', mode: 'write' },
      } as unknown as SessionEvent,
    ]
    let reopenCalls = 0
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await runIncrementalDreaming({
        agentId: 'guzhou',
        topology: p102Topo,
        cas: p102Cas,
        respectFailureBackoff: true,
        sessions: [{ sessionId: 'sess-r4-reopen', sessionDate: '2026-12-12', currentSeq: 7, events: reopenEvents7 }],
        async invokeLlm() {
          reopenCalls += 1
          return { text: 'NOT JSON', totalTokens: 10 }
        },
      })
      const st = loadPersistedDreamingState(p102Paths.dreamingStateFile)
      expect(st.failedAttempts?.['sess-r4-reopen']?.lastFailedSeq).toBe(4)
      writeFileSync(
        p102Paths.dreamingStateFile,
        JSON.stringify({
          ...st,
          failedAttempts: {
            ...st.failedAttempts,
            'sess-r4-reopen': { ...st.failedAttempts!['sess-r4-reopen']!, nextRetryAfter: Date.now() - 10_000 },
          },
        }),
        'utf8',
      )
    }
    expect(reopenCalls).toBe(3)
    // 4th attempt after reopening session (`currentSeq: 8`, extra trailing non-turn event) -> MUST remain dead-lettered (0 calls)!
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: p102Topo,
      cas: p102Cas,
      respectFailureBackoff: true,
      sessions: [{ sessionId: 'sess-r4-reopen', sessionDate: '2026-12-12', currentSeq: 8, events: reopenEvents8 }],
      async invokeLlm() {
        reopenCalls += 1
        return { text: '{"operations":[]}', totalTokens: 10 }
      },
    })
    expect(reopenCalls).toBe(3)

    // 16D. P2-03 (R4): Manual Dreaming (`backgroundAuto` omitted / false) shares backoff policy across collection & execution ->
    // 3 breaker-blocked cold sessions do NOT starve an older eligible session!
    const manSandbox = makeSandbox()
    const manCtx = new Context()
    const manEventsMap = new Map<string, SessionEvent[]>()
    const readyEvs: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 1001,
        surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '手动整理不应被熔断会话饿死。' }] }),
      } as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'deepseek-official', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '好的。' }],
          }),
        },
      } as SessionEvent,
      { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
    ]
    manEventsMap.set('man-ready-older', readyEvs)
    const manLineage: Record<string, Record<string, unknown>> = {
      'man-ready-older': { origin: 'foreground', agentId: 'guzhou', mode: 'write', lastKnownSeq: 4, updatedAt: 1_000 },
    }
    const manFailed: Record<string, { count: number; lastFailedSeq: number; nextRetryAfter: number }> = {}
    for (let i = 1; i <= 3; i += 1) {
      const sid = `man-blocked-${String(i)}`
      manEventsMap.set(sid, readyEvs)
      manLineage[sid] = { origin: 'foreground', agentId: 'guzhou', mode: 'write', lastKnownSeq: 4, updatedAt: 2_000 + i }
      manFailed[sid] = { count: 3, lastFailedSeq: 4, nextRetryAfter: Date.now() + 600_000 }
    }
    ;(manCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionQuery')
    ;(manCtx as unknown as { set(k: string, v: unknown): void }).set('sessionQuery', {
      async observeSession(sid: string) {
        const evs = manEventsMap.get(sid)
        if (!evs) throw new Error(`missing ${sid}`)
        return { header: { origin: 'foreground' }, events: evs }
      },
    })
    manCtx.plugin(ApsisMemory, {
      memoryRootDir: join(manSandbox, 'memory'),
      externalIndexRootDir: join(manSandbox, 'cache-index'),
      externalModelsCacheDir: join(manSandbox, 'models'),
      externalTraceLogFile: join(manSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      autoDreamOnIdle: false,
      embedding: { mode: 'disabled' as const },
    } as any)
    await sleep(60)
    try {
      const manMem = manCtx.apsisMemory
      const manPaths = manMem.topology.ensureAgentScaffold('guzhou')
      writeFileSync(manMem.topology.sessionLineageFile, JSON.stringify({ version: 1, sessions: manLineage }), 'utf8')
      writeFileSync(manPaths.dreamingStateFile, JSON.stringify({ sessions: {}, failedAttempts: manFailed }), 'utf8')
      const seenManualIds: string[] = []
      await manMem.runDreaming({
        agentId: 'guzhou',
        maxSessionsPerRun: 3,
        async customInvokeLlm(input) {
          const m = /Session ID:\s*(\S+)/.exec(input.prompt)
          if (m?.[1]) seenManualIds.push(m[1])
          return { text: '{"operations":[]}', totalTokens: 20 }
        },
      })
      expect(seenManualIds).toEqual(['man-ready-older'])
    } finally {
      await manCtx.fiber.dispose()
    }

    // 16E. R4-P1-01: Duplicate preview superseded by Session B after sharing flips OFF -> canonical redirect preserves Seoul correction!
    const dupSandbox = makeSandbox()
    const dupCas = new CasFileStore()
    const dupTopo = createMemoryTopology(
      {
        memoryRootDir: join(dupSandbox, 'memory'),
        externalIndexRootDir: join(dupSandbox, 'cache-index'),
      },
      (p, c) => dupCas.write(p, c, null),
    )
    const dupPaths = dupTopo.ensureAgentScaffold('guzhou')
    const dupFactsCur = dupCas.read(dupPaths.itemFiles.facts_and_prefs)
    dupCas.write(
      dupPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(dupFactsCur.content), [
          {
            id: 'm_orig_tokyo',
            text: '当前主力部署在东京节点。',
            src: ['s_old#t1'],
            proof: 1,
            since: '2026-12-10',
          },
        ]),
      ),
      dupFactsCur.sha256,
    )
    let dupShareOn = true
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: dupTopo,
      cas: dupCas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => dupShareOn,
      sessions: [
        {
          sessionId: 'sess-dup-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '主力节点在东京。', assistantText: '收到。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-dup-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '刚迁去首尔节点了。', assistantText: '记下。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('Session ID: sess-dup-a')) {
          return {
            text: JSON.stringify({
              operations: [
                { op: 'add_item', target: 'shared_facts', text: '当前主力部署在东京节点。', turnNumbers: [1] },
              ],
            }),
            totalTokens: 25,
          }
        }
        // Extract the preview ID staged by Session A (distinct from `m_orig_tokyo`)
        const prevMatch = /- \[(m_[a-f0-9]+)\s+·\s+shared_facts\s+·\s+since:2026-12-12[^\]]*\]\s+当前主力部署在东京节点。/.exec(
          input.prompt,
        )
        expect(prevMatch?.[1]).toBeTruthy()
        dupShareOn = false
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'supersede_item',
                oldItemId: prevMatch![1]!,
                newText: '当前主力部署已迁往首尔节点。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 25,
        }
      },
    })
    const dupActiveFacts = extractAtomicItems(
      parseAtomicDocument(dupCas.read(dupPaths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    expect(dupActiveFacts.some(it => it.text.includes('首尔节点'))).toBe(true)
    expect(dupActiveFacts.some(it => it.text.includes('东京节点'))).toBe(false)

    // 16F. R4-P1-02: Deferred batch's first-person self addition MUST NOT enter `cognition/self.md` AND synthesis respects tight budget!
    const selfSandbox = makeSandbox()
    const selfCas = new CasFileStore()
    const selfTopo = createMemoryTopology(
      {
        memoryRootDir: join(selfSandbox, 'memory'),
        externalIndexRootDir: join(selfSandbox, 'cache-index'),
      },
      (p, c) => selfCas.write(p, c, null),
    )
    const selfPaths = selfTopo.ensureAgentScaffold('guzhou')
    const selfSharedCur = selfCas.read(selfTopo.sharedFactsFile)
    selfCas.write(
      selfTopo.sharedFactsFile,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(selfSharedCur.content), [
          {
            id: 'm_self_shared_1',
            text: '主仓语言是 TypeScript。',
            src: ['s_init#t1'],
            proof: 1,
            since: '2026-12-10',
          },
        ]),
      ),
      selfSharedCur.sha256,
    )
    let selfShareOn = true
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: selfTopo,
      cas: selfCas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => selfShareOn,
      sessions: [
        {
          sessionId: 'sess-self-deferred',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '确认 TS 与我的反思。', assistantText: '好。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-self-committed',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '用户喜欢喝手冲瑰夏。', assistantText: '收到。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.role === 'self_cognition') {
          // Flip sharing OFF before commit so `sess-self-deferred` gets deferred!
          selfShareOn = false
          return { text: '我最近越来越迷恋暗物质天体物理研究，并且偏爱简洁的表达。' }
        }
        if (input.prompt.includes('Session ID: sess-self-deferred')) {
          return {
            text: JSON.stringify({
              operations: [
                { op: 'increment_proof', itemId: 'm_self_shared_1', turnNumbers: [1] },
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  topic: 'self',
                  text: '我最近越来越迷恋暗物质天体物理研究。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 30,
          }
        }
        return {
          text: JSON.stringify({
            operations: [
              { op: 'add_item', target: 'facts_and_prefs', text: '用户喜欢喝手冲瑰夏咖啡。', turnNumbers: [1] },
            ],
          }),
          totalTokens: 30,
        }
      },
    })
    const selfDocContent = selfCas.read(selfPaths.selfCognitionFile).content
    expect(selfDocContent).not.toContain('暗物质天体物理')

    // Synthesis budget probe: under a tight 1,000-token ceiling with huge persona prompt, synthesis MUST stay within ceiling or skip!
    let synthMaxInputEst = 0
    const tightSelfRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: selfTopo,
      cas: selfCas,
      maxTokensPerRun: 1_000,
      agentPersonaPrompt: '超长人设风格参考段落。'.repeat(200),
      sessions: [
        {
          sessionId: 'sess-self-budget',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '记下我对节奏的感受。', assistantText: '好。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.role === 'self_cognition') {
          synthMaxInputEst = estimatePromptTokens(input.system + input.prompt)
          return { text: '我喜欢张弛有度的协作节奏。' }
        }
        return {
          text: JSON.stringify({
            operations: [
              { op: 'add_item', target: 'facts_and_prefs', topic: 'self', text: '我喜欢张弛有度的协作节奏。', turnNumbers: [1] },
            ],
          }),
          totalTokens: 780,
        }
      },
    })
    expect(synthMaxInputEst).toBeLessThanOrEqual(120)
    expect(tightSelfRes.consumedTokens).toBeLessThanOrEqual(1_000)
  })

  it('17. R4 recall/hydration/watcher/search/remember closures: session-bound disable/shared gates, disposal rebuild guard, single absolute deadline, read-only peek preservation, Việt_Nam SQL pre-filter, failed hydration zero stale leak, and queued remember revalidation', async () => {
    // 17A. P2-07 (R4): 30 shorter `Việt Nam` docs MUST NOT hide the sole `Việt_Nam` doc at `limit: 3`!
    const vnSandbox = makeSandbox()
    const vnCas = new CasFileStore()
    const vnTopo = createMemoryTopology(
      {
        memoryRootDir: join(vnSandbox, 'memory'),
        externalIndexRootDir: join(vnSandbox, 'cache-index'),
      },
      (p, c) => vnCas.write(p, c, null),
    )
    const vnPaths = vnTopo.ensureAgentScaffold('guzhou')
    const vnDecoys = Array.from({ length: 30 }, (_, i) => ({
      id: `m_vn_decoy_${String(i + 1).padStart(2, '0')}`,
      text: `Việt Nam ${String(i + 1)}`,
      src: [`s_d#t${String(i + 1)}`],
      proof: 1,
      since: '2026-12-12',
    }))
    const vnCur = vnCas.read(vnPaths.itemFiles.facts_and_prefs)
    vnCas.write(
      vnPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(vnCur.content), [
          ...vnDecoys,
          {
            id: 'm_vn_exact_underscore',
            text: '这是一条更长但包含精确下划线标识符 Việt_Nam 的归档记录，用于测试 SQL 预过滤。',
            src: ['s_exact#t1'],
            proof: 1,
            since: '2026-12-12',
          },
        ]),
      ),
      vnCur.sha256,
    )
    const vnWorker = new MemoryIndexWorkerClient('guzhou', vnPaths.sqliteIndexFile, {
      embeddingConfig: { mode: 'disabled' },
    })
    try {
      await vnWorker.reconcileFromPlaintext({
        topology: vnTopo,
        cas: vnCas,
        todayDate: '2026-12-12',
        forceFull: true,
      })
      const vnRes = await vnWorker.searchHybrid({
        query: 'Việt_Nam',
        includeShared: true,
        limit: 3,
        maxTokens: 600,
        disableVectorSearch: true,
      })
      expect(vnRes.hits.map(h => h.itemId)).toEqual(['m_vn_exact_underscore'])
    } finally {
      await vnWorker.dispose()
    }

    // 17B. P1-03 + P2-05 + P2-06 + R4-P1-03 + R4-P1-04 in live Cordis host
    const hSandbox = makeSandbox()
    const hCtx = new Context()
    hCtx.plugin(ApsisCoreInfra, { storageDir: join(hSandbox, 'infra'), yieldCooldownMs: 0 })
    const memCfg: {
      memoryRootDir: string
      externalIndexRootDir: string
      externalModelsCacheDir: string
      externalTraceLogFile: string
      defaultAgentId: string
      enabled: boolean
      sharePublicFacts: boolean
      autoDreamOnIdle: boolean
      recallTimeoutMs: number
      embedding: { mode: 'disabled' }
    } = {
      memoryRootDir: join(hSandbox, 'memory'),
      externalIndexRootDir: join(hSandbox, 'cache-index'),
      externalModelsCacheDir: join(hSandbox, 'models'),
      externalTraceLogFile: join(hSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      sharePublicFacts: true,
      autoDreamOnIdle: false,
      recallTimeoutMs: 100,
      embedding: { mode: 'disabled' as const },
    }
    hCtx.plugin(ApsisMemory, memCfg as any)
    await sleep(60)
    try {
      const mem = hCtx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('guzhou')
      // Seed 1 shared fact + 1 private fact
      const shCur = mem.cas.read(mem.topology.sharedFactsFile)
      mem.cas.write(
        mem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(shCur.content), [
            {
              id: 'm_r4_sh_probe',
              text: '共享极地科考站代号为北极星七号。',
              src: ['s_sh#t1'],
              proof: 1,
              since: '2026-12-12',
              extraMeta: { pinned: 'true' },
            },
          ]),
        ),
        shCur.sha256,
      )
      const prCur = mem.cas.read(paths.itemFiles.facts_and_prefs)
      mem.cas.write(
        paths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(prCur.content), [
            {
              id: 'm_r4_pr_probe',
              text: '私有望远镜口径规格为五百毫米。',
              src: ['s_pr#t1'],
              proof: 1,
              since: '2026-12-12',
            },
          ]),
        ),
        prCur.sha256,
      )
      await mem.reconcileAgentIndex('guzhou', true, false)

      // P2-06 (R4): External edit to `shared/facts.md` MUST NOT be swallowed by `buildFrozenMemoryForAgent` OR `searchMemoryItems`!
      const extBefore = mem.cas.read(mem.topology.sharedFactsFile).content
      writeFileSync(
        mem.topology.sharedFactsFile,
        `${extBefore}\n- 外部编辑器刚新增的待监控事实。\n`,
        'utf8',
      )
      const frozenOut = mem.buildFrozenMemoryForAgent('guzhou', { includeShared: true })
      expect(frozenOut).toContain('北极星七号')
      await mem.searchMemoryItems({ agentId: 'cold_partner_p206', query: '北极星七号', includeShared: true })
      const watcherInspect = mem.cas.inspectExternalChange(mem.topology.sharedFactsFile)
      expect(watcherInspect.changed).toBe(true)

      // P1-03 (R4): Session-bound `searchMemory` + `buildFrozenMemoryForAgent` honor global `sharePublicFacts: false` and `enabled: false`!
      const sessBound = createTestSession(brandString<SessionId>('sess-r4-bound'))
      mem.bindSessionToAgent(sessBound, 'guzhou')
      memCfg.sharePublicFacts = false
      ;(hCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      await sleep(10)
      const offShareSearch = await mem.searchMemory({
        query: '北极星七号',
        agentId: 'guzhou',
        sessionId: String(sessBound.id),
        includeShared: true, // Even if caller passes `includeShared: true`, session-bound recall obeys global `sharePublicFacts: false`!
      })
      expect(offShareSearch.hits).toHaveLength(0)
      expect(mem.buildFrozenMemoryForAgent('guzhou', { includeShared: true })).not.toContain('北极星七号')

      memCfg.enabled = false
      memCfg.sharePublicFacts = true
      ;(hCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      await sleep(10)
      const offEnabledSearch = await mem.searchMemory({
        query: '五百毫米',
        agentId: 'guzhou',
        sessionId: String(sessBound.id),
      })
      expect(offEnabledSearch.hits).toHaveLength(0)

      // Re-enable for remaining probes (and verify same live plugin instance!)
      memCfg.enabled = true
      memCfg.sharePublicFacts = true
      ;(hCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      await sleep(10)
      expect(mem.isDisposed).toBe(false)

      // P2-05 (R4): Single absolute 100ms deadline across slow hydration + worker search -> MUST time out cleanly instead of returning late hits!
      const origReconcile = MemoryIndexWorkerClient.prototype.reconcileFromPlaintext
      const origSearchHybrid = MemoryIndexWorkerClient.prototype.searchHybrid
      try {
        MemoryIndexWorkerClient.prototype.reconcileFromPlaintext = async function (opts) {
          if ((this as unknown as { agentId: string }).agentId === 'deadline_agent') {
            await sleep(75)
          }
          return origReconcile.call(this, opts)
        }
        MemoryIndexWorkerClient.prototype.searchHybrid = async function (opts) {
          if ((this as unknown as { agentId: string }).agentId === 'deadline_agent') {
            await sleep(55)
            return {
              hits: [
                {
                  itemId: 'm_late',
                  category: 'facts_and_prefs',
                  sinceDate: '2026-12-12',
                  sourceKind: 'session',
                  score: 0.9,
                  textPreview: '超过 deadline 后才返回的滞后命中',
                },
              ],
              timedOut: false,
              shortCircuitedGreeting: false,
              elapsedMs: 55,
            }
          }
          return origSearchHybrid.call(this, opts)
        }
        const dlOut = await mem.searchMemory({
          query: '滞后命中',
          agentId: 'deadline_agent',
          sessionId: 'sess-dl-probe',
          timeoutMs: 100,
        })
        expect(dlOut.timedOut).toBe(true)
        expect(dlOut.hits).toHaveLength(0)
      } finally {
        MemoryIndexWorkerClient.prototype.reconcileFromPlaintext = origReconcile
        MemoryIndexWorkerClient.prototype.searchHybrid = origSearchHybrid
      }

      // R4-P1-03: Failed hydration MUST NOT inject deleted facts still sitting in SQLite (in BOTH `agent/pre-step` & `searchMemory`)!
      const stalePaths = mem.topology.ensureAgentScaffold('stale_hydrate_agent')
      const staleCur = mem.cas.read(stalePaths.itemFiles.facts_and_prefs)
      mem.cas.write(
        stalePaths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(staleCur.content), [
            {
              id: 'm_deleted_fact',
              text: '旧密码暗号是深海蓝鲸九十九。',
              src: ['s_del#t1'],
              proof: 1,
              since: '2026-12-12',
            },
          ]),
        ),
        staleCur.sha256,
      )
      // Pre-populate SQLite on disk via an independent worker client, then delete plaintext!
      const prePopWorker = new MemoryIndexWorkerClient(
        'stale_hydrate_agent',
        stalePaths.sqliteIndexFile,
        { embeddingConfig: { mode: 'disabled' } },
      )
      try {
        await prePopWorker.reconcileFromPlaintext({
          topology: mem.topology,
          cas: new CasFileStore(),
          todayDate: '2026-12-12',
          forceFull: true,
        })
      } finally {
        await prePopWorker.dispose()
      }
      writeFileSync(stalePaths.itemFiles.facts_and_prefs, '# Facts\n', 'utf8')
      const origReconcile2 = MemoryIndexWorkerClient.prototype.reconcileFromPlaintext
      let failCount = 2
      try {
        MemoryIndexWorkerClient.prototype.reconcileFromPlaintext = async function (opts) {
          if ((this as unknown as { agentId: string }).agentId === 'stale_hydrate_agent' && failCount > 0) {
            failCount -= 1
            throw new Error('EACCES simulated plaintext read failure')
          }
          return origReconcile2.call(this, opts)
        }
        // Probe 1: `agent/pre-step` MUST NOT inject deleted fact from SQLite when hydration fails!
        const staleSess = createTestSession(brandString<SessionId>('sess-stale-prestep'))
        mem.bindSessionToAgent(staleSess, 'stale_hydrate_agent')
        const preStepBase = {
          kind: 'enter' as const,
          messages: [
            createUserMessage({
              source: { kind: 'user' },
              content: [{ type: 'text', text: '深海蓝鲸九十九是什么？' }],
            }),
          ],
        }
        const preStepOut = await (hCtx as unknown as {
          waterfall(
            name: string,
            payload: unknown,
            inner: () => Promise<typeof preStepBase>,
          ): Promise<{ messages: Message[] }>
        }).waterfall(
          'agent/pre-step',
          { agent: { session: staleSess }, turn: 1, step: 1 },
          async () => preStepBase,
        )
        expect(preStepOut.messages).toHaveLength(1)

        // Probe 2: session-bound `searchMemory` MUST ALSO return 0 hits on failed hydration!
        const failSearch = await mem.searchMemory({
          query: '深海蓝鲸九十九',
          agentId: 'stale_hydrate_agent',
          sessionId: 'sess-stale-probe',
        })
        expect(failSearch.hits).toHaveLength(0)
        expect(mem.getSnapshot().lastError?.where).toContain('stale_hydrate_agent')
        // Subsequent retry succeeds cleanly and confirms deleted fact stays absent!
        const retrySearch = await mem.searchMemory({
          query: '深海蓝鲸九十九',
          agentId: 'stale_hydrate_agent',
          sessionId: 'sess-stale-probe',
        })
        expect(retrySearch.hits).toHaveLength(0)
      } finally {
        MemoryIndexWorkerClient.prototype.reconcileFromPlaintext = origReconcile2
      }

      // R4-P1-04 (Probe 1): Queued `rememberItem` MUST revalidate session mode INSIDE synchronous commit!
      const qSess = createTestSession(brandString<SessionId>('sess-r4-queued-rem'))
      mem.bindSessionToAgent(qSess, 'guzhou')
      let releaseBlocker1!: () => void
      const blocker1StartedP = new Promise<void>(resolveStart => {
        hCtx.apsisCoreInfra.enqueueTask({
          kind: 'test:blocker-1',
          label: 'Block agent queue 1',
          scopeKey: 'agent:guzhou',
          priority: 'high',
          preemptible: false,
          async run() {
            resolveStart()
            await new Promise<void>(r => {
              releaseBlocker1 = r
            })
          },
        })
      })
      await blocker1StartedP
      const queuedRemP = mem.rememberItem({
        sessionId: String(qSess.id),
        agentId: 'guzhou',
        text: '绝密无痕会话里不应该被保存的条目。',
      })
      // Switch unstarted session to incognito BEFORE releasing scheduler!
      mem.setSessionMode(qSess, 'incognito')
      releaseBlocker1()
      const queuedRemRes = await queuedRemP
      expect(queuedRemRes.saved).toBe(false)
      expect(queuedRemRes.blockedByMode).toBe('incognito')
      expect(mem.getSessionMode(qSess)).toBe('incognito')
      expect(loadSessionLineageLedger(mem.topology.sessionLineageFile).sessions[String(qSess.id)]?.mode).toBe('incognito')
      expect(mem.cas.peek(paths.itemFiles.facts_and_prefs).content).not.toContain('绝密无痕会话')

      // R4-P1-04 (Probe 2): Queued `rememberItem` with `supersedesItemId` MUST revalidate `sharePublicFacts` INSIDE commit
      // so flipping sharing OFF before commit does NOT leak shared-item membership via the rejection hint!
      let releaseBlocker2!: () => void
      const blocker2StartedP = new Promise<void>(resolveStart => {
        hCtx.apsisCoreInfra.enqueueTask({
          kind: 'test:blocker-2',
          label: 'Block agent queue 2',
          scopeKey: 'agent:guzhou',
          priority: 'high',
          preemptible: false,
          async run() {
            resolveStart()
            await new Promise<void>(r => {
              releaseBlocker2 = r
            })
          },
        })
      })
      await blocker2StartedP
      const queuedSharedHintP = mem.rememberItem({
        agentId: 'guzhou',
        text: '试图探测共享条目成员身份。',
        supersedesItemId: 'm_r4_sh_probe',
      })
      memCfg.sharePublicFacts = false
      ;(hCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      await sleep(10)
      releaseBlocker2()
      const queuedHintRes = await queuedSharedHintP
      expect(queuedHintRes.saved).toBe(false)
      expect(queuedHintRes.rejectedReason).toBe('supersede_target_not_found')
      expect(queuedHintRes.hint).not.toContain('shared/facts.md')
    } finally {
      await hCtx.fiber.dispose()
    }

    // 17C. P2-04 (R4): Quarantined lineage rebuild interrupted by disposal MUST NOT overwrite a newer lineage ledger!
    const qSandbox = makeSandbox()
    const qCtx = new Context()
    let releaseList!: () => void
    const listStartedP = new Promise<void>(r => {
      ;(qCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionPersistence')
      ;(qCtx as unknown as { set(k: string, v: unknown): void }).set('sessionPersistence', {
        async list() {
          r()
          await new Promise<void>(res => {
            releaseList = res
          })
          return [{ header: { id: 'old-rebuilt-sess', origin: 'foreground', createdAt: Date.now() } }]
        },
      })
    })
    ;(qCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionQuery')
    ;(qCtx as unknown as { set(k: string, v: unknown): void }).set('sessionQuery', {
      async observeSession() {
        return { header: { origin: 'foreground' }, events: [] }
      },
    })
    qCtx.plugin(ApsisMemory, {
      memoryRootDir: join(qSandbox, 'memory'),
      externalIndexRootDir: join(qSandbox, 'cache-index'),
      externalModelsCacheDir: join(qSandbox, 'models'),
      externalTraceLogFile: join(qSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      autoDreamOnIdle: false,
      embedding: { mode: 'disabled' as const },
    } as any)
    await sleep(60)
    try {
      const qMem = qCtx.apsisMemory
      markLineageQuarantinedInGovernanceMeta(qMem.topology.memoryRootDir, true)
      const rebuildTriggerP = qMem.runDreaming({
        agentId: 'guzhou',
        async customInvokeLlm() {
          return { text: '{"operations":[]}', totalTokens: 10 }
        },
      })
      await listStartedP
      await qCtx.fiber.dispose()
      // Simulate a newer instance writing a fresh lineage ledger while old rebuild was still in-flight!
      writeFileSync(
        qMem.topology.sessionLineageFile,
        JSON.stringify({
          version: 1,
          sessions: {
            'newer-instance-sess': {
              origin: 'foreground',
              agentId: 'guzhou',
              mode: 'incognito',
              updatedAt: Date.now(),
            },
          },
        }),
        'utf8',
      )
      releaseList()
      await rebuildTriggerP.catch(() => {})
      const afterDisposeLedger = loadSessionLineageLedger(qMem.topology.sessionLineageFile)
      expect(afterDisposeLedger.sessions['newer-instance-sess']?.mode).toBe('incognito')
      expect(afterDisposeLedger.sessions['old-rebuilt-sess']).toBeUndefined()
      expect(loadGovernanceMeta(qMem.topology.memoryRootDir).lineageQuarantinedNeedsRebuild).toBe(true)
    } finally {
      await qCtx.fiber.dispose().catch(() => {})
    }
  })

  it('18. R5 closures: shared-ancestry supersession, scope-aware dedup, historical remainder deferral & disable/dispose guard, watcher baseline deletion & no-op Dreaming hash preservation, cached prompt & listSessionItems filtering, rebuild deletion preservation, sub-50ms deadline, and exact self-synthesis validation', async () => {
    // 18A. R5-P1-01: Superseding a pre-existing shared item propagates shared ancestry so toggling sharing OFF hides the replacement preview from Session B!
    const ancSandbox = makeSandbox()
    const ancCas = new CasFileStore()
    const ancTopo = createMemoryTopology(
      { memoryRootDir: join(ancSandbox, 'memory'), externalIndexRootDir: join(ancSandbox, 'cache-index') },
      (p, c) => ancCas.write(p, c, null),
    )
    const ancPaths = ancTopo.ensureAgentScaffold('guzhou')
    const ancShCur = ancCas.read(ancTopo.sharedFactsFile)
    ancCas.write(
      ancTopo.sharedFactsFile,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(ancShCur.content), [
          {
            id: 'm_anc_shared_0',
            text: '共享机密服务器位于冰岛雷克雅未克机房。',
            src: ['s_old#t1'],
            proof: 1,
            since: '2026-12-10',
          },
        ]),
      ),
      ancShCur.sha256,
    )
    let ancShareOn = true
    let ancPromptB = ''
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: ancTopo,
      cas: ancCas,
      sharePublicFacts: true,
      isSharePublicFactsEnabled: () => ancShareOn,
      sessions: [
        {
          sessionId: 'sess-anc-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '机房已经迁去挪威奥斯陆。', assistantText: '明白。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-anc-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '聊聊今天的咖啡。', assistantText: '好。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('Session ID: sess-anc-a')) {
          ancShareOn = false
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'supersede_item',
                  oldItemId: 'm_anc_shared_0',
                  newText: '共享机密服务器已迁至挪威奥斯陆机房。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 25,
          }
        }
        ancPromptB = input.prompt
        return { text: '{"operations":[]}', totalTokens: 20 }
      },
    })
    expect(ancPromptB).not.toContain('挪威奥斯陆机房')
    expect(ancPromptB).not.toContain('雷克雅未克')

    // 18B. R5-P1-03: Private addition duplicating an existing shared fact -> subsequent supersede without `target` MUST NOT publish private correction into `shared/facts.md`!
    const xScopeSandbox = makeSandbox()
    const xScopeCas = new CasFileStore()
    const xScopeTopo = createMemoryTopology(
      { memoryRootDir: join(xScopeSandbox, 'memory'), externalIndexRootDir: join(xScopeSandbox, 'cache-index') },
      (p, c) => xScopeCas.write(p, c, null),
    )
    const xScopePaths = xScopeTopo.ensureAgentScaffold('guzhou')
    const xShCur = xScopeCas.read(xScopeTopo.sharedFactsFile)
    xScopeCas.write(
      xScopeTopo.sharedFactsFile,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(xShCur.content), [
          {
            id: 'm_xscope_shared',
            text: '团队默认包管理器是 pnpm。',
            src: ['s_sh#t1'],
            proof: 1,
            since: '2026-12-10',
          },
        ]),
      ),
      xShCur.sha256,
    )
    const xScopeRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: xScopeTopo,
      cas: xScopeCas,
      sharePublicFacts: true,
      sessions: [
        {
          sessionId: 'sess-xscope-a',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '我这边默认用 pnpm。', assistantText: '收到。', endEventSeq: 4 }],
        },
        {
          sessionId: 'sess-xscope-b',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '其实我私人项目换成了 bun。', assistantText: '记下。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.prompt.includes('Session ID: sess-xscope-a')) {
          return {
            text: JSON.stringify({
              operations: [
                { op: 'add_item', target: 'facts_and_prefs', text: '团队默认包管理器是 pnpm。', turnNumbers: [1] },
              ],
            }),
            totalTokens: 20,
          }
        }
        const privPreviewMatch = /- \[(m_[a-f0-9]+)\s+·\s+facts_and_prefs\s+·\s+since:2026-12-12[^\]]*\]\s+团队默认包管理器是 pnpm。/.exec(
          input.prompt,
        )
        expect(privPreviewMatch?.[1]).toBeTruthy()
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'supersede_item',
                oldItemId: privPreviewMatch![1]!,
                newText: '私人实验项目已切换为 bun。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 20,
        }
      },
    })
    const xSharedAfter = xScopeCas.peek(xScopeTopo.sharedFactsFile).content
    expect(xSharedAfter).toContain('团队默认包管理器是 pnpm。')
    expect(xSharedAfter).not.toContain('私人实验项目已切换为 bun')
    expect(xScopeRes.remainingBacklogSessions).toBeGreaterThanOrEqual(1)
    expect(loadPersistedDreamingState(xScopePaths.dreamingStateFile).sessions['sess-xscope-b']).toBeUndefined()

    // 18C. R5-P1-04: Partial remainder budget (`isBudgetRemainder: true`) where Turn 1 (255 chars) cannot fit whole
    // MUST defer cleanly (0 LLM calls, watermark untouched, backlog=1) instead of clipping to 24 chars!
    let remClipLlmCalls = 0
    const rem255Text = '这是一条完整且重要的工程设计讨论记录，涵盖模块分层、异步边界、权限复检与回滚策略，绝不能在历史补录只剩极小余量时被截断成二十四个残字并永久推进水位线。'.repeat(3)
    const remDeferRes = await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: ancTopo,
      cas: ancCas,
      maxTokensPerRun: 600,
      isBudgetRemainder: true,
      sessions: [
        {
          sessionId: 'sess-rem-255',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: rem255Text, assistantText: '完全明白。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm() {
        remClipLlmCalls += 1
        return { text: '{"operations":[]}', totalTokens: 50 }
      },
    })
    expect(remClipLlmCalls).toBe(0)
    expect(remDeferRes.processedSessions).toBe(0)
    expect(remDeferRes.stoppedByTokenBudget).toBe(true)
    expect(remDeferRes.remainingBacklogSessions).toBe(1)
    expect(loadPersistedDreamingState(ancPaths.dreamingStateFile).sessions['sess-rem-255']).toBeUndefined()

    // 18D. R5-P2-05: Changing `1.5 seconds` -> `15 seconds` during self-cognition synthesis MUST invalidate stale synthesis!
    const numSandbox = makeSandbox()
    const numCas = new CasFileStore()
    const numTopo = createMemoryTopology(
      { memoryRootDir: join(numSandbox, 'memory'), externalIndexRootDir: join(numSandbox, 'cache-index') },
      (p, c) => numCas.write(p, c, null),
    )
    const numPaths = numTopo.ensureAgentScaffold('guzhou')
    const numCur = numCas.read(numPaths.itemFiles.facts_and_prefs)
    numCas.write(
      numPaths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(numCur.content), [
          {
            id: 'm_num_self',
            text: 'My watchdog debounce is 1.5 seconds.',
            src: ['s_init#t1'],
            proof: 1,
            since: '2026-12-10',
            extraMeta: { topic: 'self' },
          },
        ]),
      ),
      numCur.sha256,
    )
    await runIncrementalDreaming({
      agentId: 'guzhou',
      topology: numTopo,
      cas: numCas,
      sessions: [
        {
          sessionId: 'sess-num-synth',
          sessionDate: '2026-12-12',
          currentSeq: 4,
          turns: [{ turnNumber: 1, userText: '记下我对简洁代码的偏好。', assistantText: '好。', endEventSeq: 4 }],
        },
      ],
      async invokeLlm(input) {
        if (input.role === 'self_cognition') {
          // Mutate `1.5 seconds` -> `15 seconds` externally while synthesis is running!
          const curNow = numCas.peek(numPaths.itemFiles.facts_and_prefs).content
          writeFileSync(
            numPaths.itemFiles.facts_and_prefs,
            curNow.replace('1.5 seconds', '15 seconds'),
            'utf8',
          )
          return { text: 'My watchdog debounce is strictly 1.5 seconds and I value clean code.' }
        }
        return {
          text: JSON.stringify({
            operations: [
              { op: 'add_item', target: 'facts_and_prefs', topic: 'self', text: 'I value clean minimal architecture.', turnNumbers: [1] },
            ],
          }),
          totalTokens: 25,
        }
      },
    })
    const numSelfDoc = numCas.peek(numPaths.selfCognitionFile).content
    expect(numSelfDoc).not.toContain('1.5 seconds')
    expect(numSelfDoc).toContain('15 seconds')

    // 18E. R5-P1-06 + R5-P2-04: Fresh watcher on existing disk files seeds baseline hashes -> deleting `shared/facts.md` triggers deletion;
    // AND external edit followed by no-op Dreaming is NOT swallowed by `cas.read()`!
    const delSandbox = makeSandbox()
    const preCas = new CasFileStore()
    const delTopo = createMemoryTopology(
      { memoryRootDir: join(delSandbox, 'memory'), externalIndexRootDir: join(delSandbox, 'cache-index') },
      (p, c) => preCas.write(p, c, null),
    )
    delTopo.ensureAgentScaffold('guzhou')
    const preSh = preCas.read(delTopo.sharedFactsFile)
    preCas.write(
      delTopo.sharedFactsFile,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument(preSh.content), [
          { id: 'm_del_restart', text: '重启后将被外部删除的共享条目。', src: ['s_1#t1'], proof: 1, since: '2026-12-12' },
        ]),
      ),
      preSh.sha256,
    )
    // Fresh CasFileStore + MemoryFileWatcher simulating restart!
    const restartCas = new CasFileStore()
    const restartWatcher = new MemoryFileWatcher({
      watchDirs: [delTopo.sharedDir, delTopo.agentsRootDir],
      cas: restartCas,
      debounceMs: 50,
      onExternalChange() {},
    })
    restartWatcher.start()
    try {
      // External edit + no-op Dreaming MUST NOT swallow the pending watcher diff (`R5-P2-04`)!
      writeFileSync(
        delTopo.sharedFactsFile,
        `${restartCas.peek(delTopo.sharedFactsFile).content}\n- 外部刚追加的未消费条目。\n`,
        'utf8',
      )
      await runIncrementalDreaming({
        agentId: 'guzhou',
        topology: delTopo,
        cas: restartCas,
        sessions: [
          {
            sessionId: 'sess-noop-dream',
            sessionDate: '2026-12-12',
            currentSeq: 4,
            turns: [{ turnNumber: 1, userText: '嗯嗯。', assistantText: '好。', endEventSeq: 4 }],
          },
        ],
        async invokeLlm() {
          return { text: '{"operations":[]}', totalTokens: 10 }
        },
      })
      const editDiff = restartCas.inspectExternalChange(delTopo.sharedFactsFile)
      expect(editDiff.changed).toBe(true)

      // Deleting the existing file MUST now report `{ changed: true, deleted: true }` (`R5-P1-06`)!
      rmSync(delTopo.sharedFactsFile, { force: true })
      const delDiff = restartCas.inspectExternalChange(delTopo.sharedFactsFile)
      expect(delDiff.changed).toBe(true)
      expect(delDiff.changed && delDiff.deleted).toBe(true)
    } finally {
      restartWatcher.dispose()
    }

    // 18F. R5-P1-05 + R5-P2-01 + R5-P2-02 + R5-P2-03 in live Cordis host
    const liveSandbox = makeSandbox()
    const liveCtx = new Context()
    let releaseHistObserve!: () => void
    const histObserveStartedP = new Promise<void>(resolveStarted => {
      ;(liveCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionPersistence')
      ;(liveCtx as unknown as { set(k: string, v: unknown): void }).set('sessionPersistence', {
        async list() {
          return [
            { header: { id: 'hist-disable-sess', origin: 'foreground', createdAt: 100 } },
            { header: { id: 'rebuild-keep-sess', origin: 'foreground', createdAt: Date.now() + 10_000 } },
          ]
        },
      })
      ;(liveCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionQuery')
      ;(liveCtx as unknown as { set(k: string, v: unknown): void }).set('sessionQuery', {
        async observeSession(sid: string) {
          if (sid === 'hist-disable-sess') {
            resolveStarted()
            await new Promise<void>(r => {
              releaseHistObserve = r
            })
          }
          return {
            header: { id: sid, origin: 'foreground', createdAt: 100 },
            events: [
              { type: 'turn/start', seq: SessionSeq(1), time: 1000, data: { turn: 1 } } as SessionEvent,
              {
                type: 'user/message',
                seq: SessionSeq(2),
                time: 1001,
                surfaceOp: 'append',
                data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '历史消息测试。' }] }),
              } as SessionEvent,
              {
                type: 'assistant/message',
                seq: SessionSeq(3),
                time: 1002,
                data: {
                  turn: 1,
                  step: 1,
                  message: createAssistantMessage({
                    source: { provider: 'deepseek-official', model: 'deepseek-flash' },
                    content: [{ type: 'text', text: '好的。' }],
                  }),
                },
              } as SessionEvent,
              { type: 'turn/end', seq: SessionSeq(4), time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
            ],
          }
        },
      })
    })
    const liveMemCfg = {
      memoryRootDir: join(liveSandbox, 'memory'),
      externalIndexRootDir: join(liveSandbox, 'cache-index'),
      externalModelsCacheDir: join(liveSandbox, 'models'),
      externalTraceLogFile: join(liveSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      sharePublicFacts: true,
      autoDreamOnIdle: false,
      embedding: { mode: 'disabled' as const },
    }
    liveCtx.plugin(ApsisMemory, liveMemCfg as any)
    await sleep(60)
    try {
      const lMem = liveCtx.apsisMemory
      // Seed pinned shared fact for cached prompt & listSessionItems probes (`R5-P2-01`)
      const lShCur = lMem.cas.read(lMem.topology.sharedFactsFile)
      lMem.cas.write(
        lMem.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument(lShCur.content), [
            {
              id: 'm_r5_sh_cache',
              text: '共享缓存探测事实：代号天狼星。',
              src: ['s_r5_list#t1'],
              proof: 1,
              since: '2026-12-12',
              extraMeta: { pinned: 'true' },
            },
          ]),
        ),
        lShCur.sha256,
      )
      await lMem.reconcileAgentIndex('guzhou', true, false)

      // R5-P2-01: In-flight `listSessionItems` filters out shared items when sharing disables mid-query!
      const origListSess = MemoryIndexWorkerClient.prototype.listSessionItems
      try {
        MemoryIndexWorkerClient.prototype.listSessionItems = async function (opts) {
          liveMemCfg.sharePublicFacts = false
          ;(liveCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
          return origListSess.call(this, opts)
        }
        const listed = await lMem.listSessionItems('r5_list', { agentId: 'guzhou' })
        expect(listed.some(item => item.category === 'shared_facts')).toBe(false)
      } finally {
        MemoryIndexWorkerClient.prototype.listSessionItems = origListSess
      }

      // R5-P2-03: Explicit 5ms timeout on `searchMemory` is honored without 50ms clamp!
      liveMemCfg.sharePublicFacts = true
      ;(liveCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      const origSearchH = MemoryIndexWorkerClient.prototype.searchHybrid
      try {
        MemoryIndexWorkerClient.prototype.searchHybrid = async function () {
          await sleep(25)
          return {
            hits: [
              {
                itemId: 'm_slow_5ms',
                category: 'facts_and_prefs',
                sinceDate: '2026-12-12',
                sourceKind: 'session',
                score: 0.9,
                textPreview: '超过 5ms 后才返回的结果',
              },
            ],
            timedOut: false,
            shortCircuitedGreeting: false,
            elapsedMs: 25,
          }
        }
        const res5ms = await lMem.searchMemory({
          query: '天狼星',
          agentId: 'guzhou',
          sessionId: 'sess-5ms',
          timeoutMs: 5,
        })
        expect(res5ms.timedOut).toBe(true)
        expect(res5ms.hits).toHaveLength(0)
      } finally {
        MemoryIndexWorkerClient.prototype.searchHybrid = origSearchH
      }

      // R5-P1-05: Disable memory while `consolidateHistoricalSessions` is awaiting `observeSession` -> 0 LLM calls & 0 lineage writes!
      const histP = lMem.consolidateHistoricalSessions({
        agentId: 'guzhou',
        sessionIds: ['hist-disable-sess'],
      })
      await histObserveStartedP
      liveMemCfg.enabled = false
      ;(liveCtx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
      releaseHistObserve()
      const histOut = await histP
      expect(histOut.processedSessions).toBe(0)
      expect(loadSessionLineageLedger(lMem.topology.sessionLineageFile).sessions['hist-disable-sess']).toBeUndefined()
    } finally {
      await liveCtx.fiber.dispose()
    }

    // 18G. R5-P2-02: Deleting a lineage entry while quarantined rebuild is suspended MUST NOT resurrect it!
    const rbSandbox = makeSandbox()
    const rbCtx = new Context()
    let releaseRbList!: () => void
    const rbListStartedP = new Promise<void>(resolveStart => {
      ;(rbCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionPersistence')
      ;(rbCtx as unknown as { set(k: string, v: unknown): void }).set('sessionPersistence', {
        async list() {
          resolveStart()
          await new Promise<void>(r => {
            releaseRbList = r
          })
          return [{ header: { id: 'rebuilt-fresh-sess', origin: 'foreground', createdAt: Date.now() + 10_000 } }]
        },
      })
    })
    ;(rbCtx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }).provide('sessionQuery')
    ;(rbCtx as unknown as { set(k: string, v: unknown): void }).set('sessionQuery', {
      async observeSession(sid: string) {
        return { header: { id: sid, origin: 'foreground', createdAt: Date.now() + 10_000 }, events: [] }
      },
    })
    rbCtx.plugin(ApsisMemory, {
      memoryRootDir: join(rbSandbox, 'memory'),
      externalIndexRootDir: join(rbSandbox, 'cache-index'),
      externalModelsCacheDir: join(rbSandbox, 'models'),
      externalTraceLogFile: join(rbSandbox, 'traces.jsonl'),
      defaultAgentId: 'guzhou',
      enabled: true,
      autoDreamOnIdle: false,
      embedding: { mode: 'disabled' as const },
    } as any)
    await sleep(60)
    try {
      const rbMem = rbCtx.apsisMemory
      writeFileSync(
        rbMem.topology.sessionLineageFile,
        JSON.stringify({
          version: 1,
          sessions: {
            'deleted-during-rebuild': { origin: 'foreground', agentId: 'guzhou', mode: 'write', updatedAt: 1000 },
          },
        }),
        'utf8',
      )
      markLineageQuarantinedInGovernanceMeta(rbMem.topology.memoryRootDir, true)
      const rbDreamP = rbMem.runDreaming({
        agentId: 'guzhou',
        async customInvokeLlm() {
          return { text: '{"operations":[]}', totalTokens: 10 }
        },
      })
      await rbListStartedP
      // Concurrently delete `deleted-during-rebuild` from the on-disk lineage ledger while rebuild is suspended!
      writeFileSync(rbMem.topology.sessionLineageFile, JSON.stringify({ version: 1, sessions: {} }), 'utf8')
      releaseRbList()
      await rbDreamP
      const finalRbLedger = loadSessionLineageLedger(rbMem.topology.sessionLineageFile)
      expect(finalRbLedger.sessions['deleted-during-rebuild']).toBeUndefined()
      expect(finalRbLedger.sessions['rebuilt-fresh-sess']).toBeDefined()
    } finally {
      await rbCtx.fiber.dispose()
    }
  })
})
