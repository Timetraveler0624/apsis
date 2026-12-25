import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import {
  createStoreSession,
  createTestSession,
  MemorySessionDataService,
  PersistedSessionDataService,
  restoreTestSession,
  SessionStore,
} from './_dsh-session-helper.js'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApsisMemory, {
  CasFileStore,
  WorkerEmbeddingEngine,
  appendAtomicItems,
  createMemoryTopology,
  executeExplicitForgetItemSync,
  extractAuthenticIncrementalTurns,
  extractAtomicItems,
  extractReplacedTurnsFromLog,
  loadPersistedDreamingState,
  normalizeEmbeddingConfig,
  parseAtomicDocument,
  readAgentTombstones,
  regenerateAgentDerivedPagesSync,
  reviewAndApplyGrowthProposal,
  runIncrementalDreaming,
  serializeAtomicDocument,
  serializeGrowthProposalRecords,
} from '../src/index.js'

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

const tempDirs: string[] = []
function makeSandbox(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `apsis-mem-hardening-${prefix}-`))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // Ignore Windows transient handle release lag
    }
  }
})

describe('Phase 2B Review Hardening Suite (Real DSH Integration & Edge Governance)', () => {
  it('1. redacts forgotten recalls upstream before AgentLoop request freeze and tears down live DSH Agent + JSONL + SessionQuery on delete (C-P1-01, C-P1-02)', async () => {
    const sandbox = makeSandbox('real-loop')
    const { default: AgentLoop } = await importDshBaseModule('@deepseek-ai/dsh-agent-loop')
    const { default: SessionProjectionRegistry } = await importDshBaseModule(
      '@deepseek-ai/dsh-session-projection',
    )
    const JsonlPersistence = await importDshBaseModule('@deepseek-ai/dsh-session-persistence-jsonl')
    const { default: SqliteSessionQuery } = await importDshBaseModule(
      '@deepseek-ai/dsh-session-query-sqlite',
    )
    const NativeToolRegistry = await importDshBaseModule('@deepseek-ai/dsh-tool-registry-native')

    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(JsonlPersistence, { root: join(sandbox, 'sessions-jsonl') })
      await ctx.plugin(SqliteSessionQuery, { path: join(sandbox, 'session-query.sqlite') })
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})

      const capturedRequests: GenerateOptions[] = []
      class TestLoopAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }

        async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          capturedRequests.push(options)
          const reply = '收到啦。'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
          yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 4 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.effect(() => ctx.llm.registerAdapter(['mock-provider'], new TestLoopAdapter()))

      ctx.plugin(ApsisCoreInfra, {
        storageDir: join(sandbox, 'infra'),
        yieldCooldownMs: 0,
      })
      ctx.plugin(ApsisMemory, {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
        externalModelsCacheDir: join(sandbox, 'cache', 'models'),
        defaultAgentId: 'lyra',
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
      })
      await new Promise(resolve => setTimeout(resolve, 80))

      const memory = ctx.apsisMemory
      const note = await memory.addQuickNote(
        '阿澈的备用实验台代号是 polarisworkstation77。',
        'lyra',
      )

      const sid = brandString<SessionId>('session-real-loop-01')
      const { agent } = await ctx.agents.create({
        sessionId: sid,
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock-provider', model: 'mock-model' },
      })

      // Turn 1: triggers dynamic memory recall of `polarisworkstation77`
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '请问实验台代号 polarisworkstation77 是什么？' }],
        }),
      )
      await agent.whenIdle()

      expect(capturedRequests).toHaveLength(1)
      expect(Object.isFrozen(capturedRequests[0]!)).toBe(true)
      expect(JSON.stringify(capturedRequests[0]!.messages)).toContain('polarisworkstation77')

      // Verify diagnostic flight recorder captured Turn-1 recall hit BEFORE forgetting
      const tracesBeforeForget = memory.readDiagnosticTraces({ sessionId: String(sid) })
      expect(tracesBeforeForget.some(t => t.kind === 'recall' && t.outcome === 'hit')).toBe(true)

      // Explicitly forget the recalled item (`D2-02`: also scrubs recall trace hit referencing `note.itemId`)
      const forgetRes = await memory.forgetItem(note.itemId, { agentId: 'lyra' })
      expect(forgetRes.found).toBe(true)

      // Turn 2: real AgentLoop builds a frozen request; historical recall node MUST be redacted cleanly before freeze!
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '今天天气真不错。' }],
        }),
      )
      await agent.whenIdle()

      expect(capturedRequests).toHaveLength(2)
      expect(Object.isFrozen(capturedRequests[1]!)).toBe(true)
      // Turn 1 user query still mentions the query word, so check `apsis:memory-recall` messages specifically:
      const recallMessagesInTurn2 = capturedRequests[1]!.messages.filter(
        m => (m.source as { kind?: string } | undefined)?.kind === 'apsis:memory-recall',
      )
      expect(recallMessagesInTurn2).toHaveLength(0)
      expect(memory.getSnapshot().lastError).toBeNull()

      // Verify diagnostic flight recorder (`memory-trace.jsonl`) scrubbed forgotten Turn-1 recall hit (`D2-02`)
      // while retaining unrelated `gated_out` recall outside `memory/`
      expect(memory.topology.externalTraceLogFile.startsWith(memory.topology.memoryRootDir)).toBe(false)
      const tracesBeforeDel = memory.readDiagnosticTraces({ sessionId: String(sid) })
      expect(tracesBeforeDel.some(t => t.kind === 'recall' && t.outcome === 'hit')).toBe(false)
      expect(tracesBeforeDel.some(t => t.kind === 'recall' && t.outcome === 'gated_out')).toBe(true)

      // Verify live session is searchable in real SqliteSessionQueryEngine BEFORE deletion
      const beforeSearch = await ctx.sessionQuery.searchSessions({
        query: 'polarisworkstation77',
        limit: 10,
      })
      expect(JSON.stringify(beforeSearch)).toContain('session-real-loop-01')

      // Delete live session end-to-end (`C-P1-01`)
      const delRes = await memory.deleteSessionCascade(String(sid))
      expect(delRes.purgedPersistedSessionLogs).toBeGreaterThanOrEqual(1)
      expect(ctx.agents.get(sid)).toBeUndefined()
      expect(ctx.sessions.get(sid)).toBeUndefined()
      expect(memory.readDiagnosticTraces({ sessionId: String(sid) })).toHaveLength(0)

      const afterSearch = await ctx.sessionQuery.searchSessions({
        query: 'polarisworkstation77',
        limit: 10,
      })
      expect(JSON.stringify(afterSearch)).not.toContain('session-real-loop-01')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('2. propagates shared fact forget across Agents, writes idempotent tombstones before deleting items, and scrubs pre-import snapshots (C-P1-03, C-P1-04, C-P1-05)', async () => {
    const sandbox = makeSandbox('shared-and-tombstone')
    const ctx = new Context()
    try {
      ctx.plugin(ApsisCoreInfra, {
        storageDir: join(sandbox, 'infra'),
        yieldCooldownMs: 0,
      })
      ctx.plugin(ApsisMemory, {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
        externalModelsCacheDir: join(sandbox, 'cache', 'models'),
        defaultAgentId: 'lyra',
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
      })
      await new Promise(resolve => setTimeout(resolve, 60))

      const memory = ctx.apsisMemory
      memory.topology.ensureAgentScaffold('celia')

      // Seed shared fact & index across both `lyra` and `celia` (`C-P1-03`)
      memory.cas.write(
        memory.topology.sharedFactsFile,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Shared Facts\n'), [
            {
              id: 'm_shared_host',
              text: '公共开发服务器代号是 zephyrbox99。',
              src: ['s_origin_shared#t1'],
              since: '2026-11-19',
            },
          ]),
        ),
      )
      await memory.reconcileAgentIndex('lyra', true)
      await memory.reconcileAgentIndex('celia', true)

      const celiaBefore = await memory.searchMemory({
        agentId: 'celia',
        query: 'zephyrbox99',
        includeShared: true,
      })
      expect(celiaBefore.hits.some(h => h.itemId === 'm_shared_host')).toBe(true)

      await memory.forgetItem('m_shared_host', { agentId: 'lyra' })

      const celiaAfter = await memory.searchMemory({
        agentId: 'celia',
        query: 'zephyrbox99',
        includeShared: true,
      })
      expect(celiaAfter.hits).toHaveLength(0)

      const celiaDream = await memory.runDreaming({
        agentId: 'celia',
        sessions: [
          {
            sessionId: 'origin_shared',
            sessionDate: '2026-11-19',
            currentSeq: 6,
            turns: [
              {
                turnNumber: 1,
                userText: '公共开发服务器代号是 zephyrbox99。',
                assistantText: '记下了。',
                endEventSeq: 6,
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
                  text: '公共开发服务器代号是 zephyrbox99。',
                  turnNumbers: [1],
                },
              ],
            }),
          }
        },
      })
      expect(celiaDream.blockedByTombstoneCount).toBe(1)
      expect(memory.cas.read(memory.topology.sharedFactsFile).content).not.toContain('zephyrbox99')

      // Fault-injection on tombstone write (`C-P1-05`): item stays intact when tombstone write throws, then succeeds on retry!
      const lyraPaths = memory.topology.forAgent('lyra')
      memory.cas.write(
        lyraPaths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Facts\n'), [
            {
              id: 'm_retry_tomb',
              text: '临时敏感口令测试条目。',
              src: ['s_retry#t1'],
              since: '2026-11-19',
            },
            {
              id: 'm_snap_target',
              text: '将在会话级联删除中被清理的导入备份条目。',
              src: ['s_snap_del#t1'],
              since: '2026-11-19',
            },
          ]),
        ),
      )

      // Seed nested pre-import backup + persona backup (`C-P1-04`)
      const nestedSnap = join(
        lyraPaths.snapshotsDir,
        'pre-import-999',
        'agent',
        'items',
        'facts_and_prefs.md',
      )
      mkdirSync(dirname(nestedSnap), { recursive: true })
      writeFileSync(nestedSnap, readFileSync(lyraPaths.itemFiles.facts_and_prefs))
      const personaBackup = join(lyraPaths.personaVersionsDir, 'pv_keep.bak.md')
      mkdirSync(dirname(personaBackup), { recursive: true })
      writeFileSync(personaBackup, '# Persona Backup Keep\n', 'utf8')

      const origWrite = memory.cas.write.bind(memory.cas)
      memory.cas.write = ((p: string, content: string, expectedSha?: string | null) => {
        if (p === lyraPaths.forgottenFile) {
          throw new Error('simulated transient EBUSY')
        }
        return origWrite(p, content, expectedSha)
      }) as typeof memory.cas.write

      expect(() =>
        executeExplicitForgetItemSync({
          agentId: 'lyra',
          itemId: 'm_retry_tomb',
          topology: memory.topology,
          cas: memory.cas,
          sharePublicFacts: true,
          todayDate: '2026-11-19',
        }),
      ).toThrow(/simulated transient EBUSY/)

      memory.cas.write = origWrite
      const retryForget = executeExplicitForgetItemSync({
        agentId: 'lyra',
        itemId: 'm_retry_tomb',
        topology: memory.topology,
        cas: memory.cas,
        sharePublicFacts: true,
        todayDate: '2026-11-19',
      })
      expect(retryForget.found).toBe(true)
      expect(readAgentTombstones(memory.cas, lyraPaths.forgottenFile)).toHaveLength(1)

      await memory.deleteSessionCascade('snap_del', { agentId: 'lyra' })
      expect(readFileSync(nestedSnap, 'utf8')).not.toContain('m_snap_target')
      expect(existsSync(personaBackup)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('3. preserves cold session Agent bindings and offline Fork parent/child lineage across restarts (C-P1-06, C-P1-07)', async () => {
    const sandbox = makeSandbox('cold-lineage')
    const memRoot = join(sandbox, 'memory')
    const idxRoot = join(sandbox, 'cache', 'memory-index')
    const modRoot = join(sandbox, 'cache', 'models')

    // Build an offline historical parent session log
    const parent = createTestSession(brandString<SessionId>('cold-parent-01'))
    parent.append('turn/start', { turn: 1 })
    parent.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '第一轮原始分叉起点消息。' }],
      }),
      { surfaceOp: 'append' },
    )
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const parentEvents = parent.snapshotEvents()
    const forkSeed = buildForkSeed(parentEvents, parentEvents.at(-1)!.seq)

    const ctx1 = new Context()
    await ctx1.plugin(SessionStore)
    await ctx1.plugin(MemorySessionDataService)
    ctx1.plugin(ApsisCoreInfra, { storageDir: join(sandbox, 'infra'), yieldCooldownMs: 0 })
    ctx1.plugin(ApsisMemory, {
      memoryRootDir: memRoot,
      externalIndexRootDir: idxRoot,
      externalModelsCacheDir: modRoot,
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    try {
      // Cold session bound to `celia`, then disposed from RAM (`C-P1-06`)
      const celiaSess = createTestSession(brandString<SessionId>('cold-celia-sess'))
      ctx1.apsisMemory.bindSessionToAgent(celiaSess, 'celia')
      const celiaPaths = ctx1.apsisMemory.topology.forAgent('celia')
      ctx1.apsisMemory.cas.write(
        celiaPaths.itemFiles.facts_and_prefs,
        serializeAtomicDocument(
          appendAtomicItems(parseAtomicDocument('# Celia Facts\n'), [
            {
              id: 'm_celia_only',
              text: '栖桐独有的冷会话测试记忆。',
              src: ['s_cold-celia-sess#t1'],
              since: '2026-11-19',
            },
          ]),
        ),
      )
      ctx1.emit('session/disposed', celiaSess)

      // Explicit wrong agentId must be rejected; omitted agentId resolves `celia` from persistent lineage!
      await expect(
        ctx1.apsisMemory.deleteSessionCascade('cold-celia-sess', { agentId: 'lyra' }),
      ).rejects.toThrow(/bound to agent "celia"/)

      const delCelia = await ctx1.apsisMemory.deleteSessionCascade('cold-celia-sess')
      expect(delCelia.agentId).toBe('celia')
      expect(delCelia.deletedItemIds).toContain('m_celia_only')

      // Create forked child while `parent` was never loaded in `ctx1` (`C-P1-07`)
      const child = await createStoreSession(ctx1, brandString<SessionId>('cold-child-fork'), {
        seed: forkSeed,
        inheritedEventCount: SessionLogOffset(parentEvents.length),
        meta: { isSeeded: true },
      })
      expect(ctx1.apsisMemory.getSessionMode(child)).toBe('readonly')
    } finally {
      await ctx1.fiber.dispose()
    }

    // Reopen fresh process context and restore `parent` -> must lock to `readonly` and cascade to `cold-child-fork`!
    const ctx2 = new Context()
    ctx2.plugin(ApsisCoreInfra, { storageDir: join(sandbox, 'infra2'), yieldCooldownMs: 0 })
    ctx2.plugin(ApsisMemory, {
      memoryRootDir: memRoot,
      externalIndexRootDir: idxRoot,
      externalModelsCacheDir: modRoot,
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    try {
      const restoredParent = restoreTestSession(
        parent.id,
        parentEvents,
        {
          id: parent.id,
          version: SESSION_FORMAT_VERSION,
          createdAt: 100,
          isSeeded: false,
        },
        SessionLogOffset(0),
        undefined,
        'shared-frozen',
      )
      // Option ②: Restored parent stays in `'write'` mode while retaining delete-cascade edge to `cold-child-fork`!
      expect(ctx2.apsisMemory.getSessionMode(restoredParent)).toBe('write')

      const cascadeParent = await ctx2.apsisMemory.deleteSessionCascade('cold-parent-01')
      expect(cascadeParent.cascadedSessionIds).toEqual(
        expect.arrayContaining(['cold-parent-01', 'cold-child-fork']),
      )
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('4. aligns Dreaming event-log turns across compaction, guards invalid JSON & concurrent manual edits, chains multi-session updates, scrubs existing secrets, and enforces token budget & model.current() (C-P1-08..12, 14, C-P2-01..02)', async () => {
    const sandbox = makeSandbox('dream-hardening')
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

    // C-P1-08: Authentic event-log turn numbering does NOT drift after `compact-checkpoint` replacement
    const session = createTestSession(brandString<SessionId>('compacted-turn-align'))
    session.append('turn/start', { turn: 1 })
    const u1 = session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '第一轮历史偏好。' }],
      }),
      { surfaceOp: 'append' },
    )
    const a1 = session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          source: { provider: 'p', model: 'm' },
          content: [{ type: 'text', text: '收到一。' }],
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    const end1 = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'compact-checkpoint', compactionId: 'c1' },
        content: [{ type: 'text', text: '<compacted-summary>摘要一</compacted-summary>' }],
      }),
      {
        surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
        sourceEventSeqs: [u1.seq, a1.seq],
      },
    )

    session.append('turn/start', { turn: 2 })
    const u2 = session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '第二轮新偏好。' }],
      }),
      { surfaceOp: 'append' },
    )
    const a2 = session.append(
      'assistant/message',
      {
        turn: 2,
        step: 1,
        message: createAssistantMessage({
          source: { provider: 'p', model: 'm' },
          content: [{ type: 'text', text: '收到二。' }],
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const fromZero = extractAuthenticIncrementalTurns({
      events: session.snapshotEvents(),
      dreamedUpToSeq: 0,
      currentSeq: session.seq,
    })
    expect(fromZero.primaryTurns.map(t => t.turnNumber)).toEqual([1, 2])

    const afterTurn1 = extractAuthenticIncrementalTurns({
      events: session.snapshotEvents(),
      dreamedUpToSeq: Number(end1.seq),
      currentSeq: session.seq,
    })
    expect(afterTurn1.primaryTurns.map(t => t.turnNumber)).toEqual([2])

    const rep2 = session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '修订第二轮。' }],
      }),
      {
        surfaceOp: { op: 'replace', startSeq: u2.seq, endSeq: a2.seq },
        sourceEventSeqs: [u2.seq, a2.seq],
      },
    )
    expect(extractReplacedTurnsFromLog(session.snapshotEvents(), rep2)?.replacedTurnNumbers).toEqual([
      2,
    ])

    // C-P1-09: Truncated JSON must NOT advance watermark; subsequent valid run succeeds
    let invalidRetryCalls = 0
    const badRun = await runIncrementalDreaming({
      agentId: 'lyra',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'bad_json_sess',
          sessionDate: '2026-11-19',
          currentSeq: 8,
          turns: [{ turnNumber: 1, userText: '喜欢喝乌龙茶。', assistantText: '好', endEventSeq: 8 }],
        },
      ],
      async invokeLlm() {
        invalidRetryCalls += 1
        return { text: '{"operations":[' }
      },
    })
    expect(badRun.processedSessions).toBe(0)
    expect(loadPersistedDreamingState(paths.dreamingStateFile).sessions.bad_json_sess).toBeUndefined()

    const goodRetry = await runIncrementalDreaming({
      agentId: 'lyra',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'bad_json_sess',
          sessionDate: '2026-11-19',
          currentSeq: 8,
          turns: [{ turnNumber: 1, userText: '喜欢喝乌龙茶。', assistantText: '好', endEventSeq: 8 }],
        },
      ],
      async invokeLlm() {
        invalidRetryCalls += 1
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'facts_and_prefs',
                text: '平时喜欢喝乌龙茶。',
                turnNumbers: [1],
              },
            ],
          }),
        }
      },
    })
    expect(invalidRetryCalls).toBe(2)
    expect(goodRetry.addedCount).toBe(1)

    // C-P1-10 + C-P1-14: Multi-session chaining (`tea -> coffee -> juice`) & existing secret scrubbing
    const oolongItem = extractAtomicItems(
      parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )[0]!
    const syntheticKey = 'sk-testSyntheticKeyNeverSend0123456789'
    cas.write(
      paths.itemFiles.experiences,
      serializeAtomicDocument(
        appendAtomicItems(parseAtomicDocument('# Exp\n'), [
          {
            id: 'm_secret_existing',
            text: `本地调试 api_key=${syntheticKey}`,
            src: ['manual'],
            since: '2026-11-19',
          },
        ]),
      ),
    )

    const seenPrompts: string[] = []
    await runIncrementalDreaming({
      agentId: 'lyra',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'multi_1',
          sessionDate: '2026-11-19',
          currentSeq: 5,
          turns: [{ turnNumber: 1, userText: '改喝手冲咖啡。', assistantText: '好', endEventSeq: 5 }],
        },
        {
          sessionId: 'multi_2',
          sessionDate: '2026-11-19',
          currentSeq: 5,
          turns: [{ turnNumber: 1, userText: '现在改喝鲜榨橙汁。', assistantText: '好', endEventSeq: 5 }],
        },
      ],
      async invokeLlm(call) {
        seenPrompts.push(call.prompt)
        if (seenPrompts.length === 1) {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'supersede_item',
                  oldItemId: oolongItem.id,
                  newText: '平时喜欢喝手冲咖啡。',
                  turnNumbers: [1],
                },
              ],
            }),
          }
        }
        // Session 2 sees the newly planned coffee item ID in `<existing-active-items>`, AND even if citing old ID, redirect chains cleanly!
        const coffeeMatch = /-\s+\[(m_[a-z0-9]+)\s+·\s+facts_and_prefs[^\]]*\]\s+平时喜欢喝手冲咖啡。/u.exec(
          call.prompt,
        )
        expect(coffeeMatch?.[1]).toBeTruthy()
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'supersede_item',
                oldItemId: coffeeMatch![1]!,
                newText: '平时喜欢喝鲜榨橙汁。',
                turnNumbers: [1],
              },
            ],
          }),
        }
      },
    })

    expect(seenPrompts.every(p => !p.includes(syntheticKey))).toBe(true)
    const activePrefs = extractAtomicItems(
      parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    expect(activePrefs.map(x => x.text)).toEqual(['平时喜欢喝鲜榨橙汁。'])

    // C-P1-11: Manual edit during LLM inference wins over stale Dreaming supersede
    const juiceItem = activePrefs[0]!
    await runIncrementalDreaming({
      agentId: 'lyra',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'race_manual_edit',
          sessionDate: '2026-11-19',
          currentSeq: 6,
          turns: [{ turnNumber: 1, userText: '旧对话提过苏打水', assistantText: '好', endEventSeq: 6 }],
        },
      ],
      async invokeLlm() {
        // User manually edits `juiceItem` on disk while LLM is in flight!
        writeFileSync(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument('# Facts\n'), [
              { ...juiceItem, text: '人工手改锁定：最爱热可可。' },
            ]),
          ),
          'utf8',
        )
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'supersede_item',
                oldItemId: juiceItem.id,
                newText: '平时喜欢喝苏打水。',
                turnNumbers: [1],
              },
            ],
          }),
        }
      },
    })

    const postRaceActive = extractAtomicItems(
      parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content),
      { includeInvalidated: false },
    )
    expect(postRaceActive.map(x => x.text)).toEqual(['人工手改锁定：最爱热可可。'])
    expect(
      loadPersistedDreamingState(paths.dreamingStateFile).sessions.race_manual_edit,
    ).toBeUndefined()

    // C-P1-12: Unflushed manual edit on relation card is auto-pinned instead of deleted
    const aliceCard = join(paths.relationsDir, 'alice.md')
    const initialAlice = '# Alice\n\n- 系统旧派生行 <!-- derived_from: m_gone -->\n'
    cas.write(aliceCard, initialAlice)
    cas.write(join(paths.baselineDir, 'cognition/relations/alice.md'), initialAlice)
    writeFileSync(aliceCard, '# Alice\n\n这是刚手改还没到 45 秒的新人物备注。\n', 'utf8')

    regenerateAgentDerivedPagesSync({
      paths,
      cas,
      todayDate: '2026-11-19',
      activeFacts: [],
      activeExperiences: [],
    })
    expect(existsSync(aliceCard)).toBe(true)
    expect(cas.read(aliceCard).content).toContain('这是刚手改还没到 45 秒的新人物备注。')

    // C-P2-01 & C-P2-02: `liveAgent.model.current()` + first-session token budget pre-check
    const ctxModel = new Context()
    try {
      ctxModel.provide('agents', {
        get: () => undefined,
        list: () => [
          {
            session: { id: 's_model_cur', seq: 0, header: { origin: 'user' }, snapshotEvents: () => [] },
            model: { current: () => ({ provider: 'anthropic-live', model: 'claude-sonnet-live' }) },
          },
        ],
      } as unknown as Context['agents'])
      ctxModel.provide('agentDefaultModel', {
        currentSelection: () => ({ provider: 'global-fallback', model: 'global-model' }),
      } as unknown as Context['agentDefaultModel'])
      ctxModel.plugin(ApsisCoreInfra, { storageDir: join(sandbox, 'infra-m'), yieldCooldownMs: 0 })
      ctxModel.plugin(ApsisMemory, {
        memoryRootDir: join(sandbox, 'mem-m'),
        externalIndexRootDir: join(sandbox, 'idx-m'),
        externalModelsCacheDir: join(sandbox, 'mod-m'),
        defaultAgentId: 'lyra',
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
      })
      await new Promise(resolve => setTimeout(resolve, 50))

      let observedSelfRoute: unknown
      let sentTokensEst = 0
      const budgetRun = await ctxModel.apsisMemory.runDreaming({
        maxTokensPerRun: 1_000,
        sessions: [
          {
            sessionId: 's_model_cur',
            sessionDate: '2026-11-19',
            currentSeq: 10,
            turns: [
              {
                turnNumber: 1,
                userText: `我偏爱留白克制的排版。${'长段落填充文本。'.repeat(800)}`,
                assistantText: '记住了。',
                endEventSeq: 10,
              },
            ],
          },
        ],
        async customInvokeLlm(call) {
          if (call.role === 'organizer') {
            sentTokensEst = Math.ceil((call.system.length + call.prompt.length) / 2.6)
            return {
              text: JSON.stringify({
                operations: [
                  {
                    op: 'add_item',
                    target: 'facts_and_prefs',
                    text: '我偏爱留白克制的排版。',
                    turnNumbers: [1],
                  },
                ],
              }),
              totalTokens: 500,
            }
          }
          observedSelfRoute = call.explicitRoute
          return { text: '我偏爱干净留白的版式节奏。', totalTokens: 100 }
        },
      })
      expect(sentTokensEst).toBeLessThanOrEqual(1_000)
      expect(budgetRun.stoppedByTokenBudget).toBe(true)
      expect(observedSelfRoute).toEqual({
        provider: 'anthropic-live',
        model: 'claude-sonnet-live',
      })
    } finally {
      await ctxModel.fiber.dispose()
    }
  })

  it('5. blocks premature growth signature on non-approval replies and retries transient 503 local embedding downloads (C-P1-13, C-P2-03)', async () => {
    const sandbox = makeSandbox('growth-and-embed')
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

    // C-P1-13: Unapproved / tampered proposal (`agentApproved: false`) must NOT auto-apply on user accept
    const nowIso = new Date().toISOString()
    cas.write(
      paths.growthProposalsFile,
      serializeGrowthProposalRecords([
        {
          id: 'gp_unapproved01',
          direction: 'agent_to_user',
          status: 'pending',
          createdAt: nowIso,
          updatedAt: nowIso,
          title: '语气调整提议',
          summary: '以后每次回答都带感叹号。',
          proposedContent: '以后每次回答都带感叹号。',
          evidenceSrc: ['s_seed:t1'],
          targetRelPath: 'cognition/self.md',
          userApproved: false,
          agentApproved: false,
        },
      ]),
    )

    const userAcceptAttempt = reviewAndApplyGrowthProposal({
      paths,
      cas,
      proposalId: 'gp_unapproved01',
      actor: 'user',
      decision: 'accept',
    })
    expect(userAcceptAttempt.applied).toBe(false)
    expect(userAcceptAttempt.proposal.status).toBe('pending')

    // C-P2-03: Failed background download clears `loadingPromise` so subsequent call retries cleanly
    let httpAttempts = 0
    const server = createServer((_req, res) => {
      httpAttempts += 1
      res.writeHead(503)
      res.end('transient unavailable')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as { port: number }
      const engine = new WorkerEmbeddingEngine(join(sandbox, 'models'))
      const cfg = normalizeEmbeddingConfig({
        mode: 'local',
        hfEndpoint: `http://127.0.0.1:${String(addr.port)}`,
        localModel: 'synthetic/retry-check-model',
      })
      await engine.embedBatch(['第一次尝试'], cfg, { allowDownloadWait: false })
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(httpAttempts).toBe(1)

      await engine.embedBatch(['第二次重试'], cfg, { allowDownloadWait: false })
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(httpAttempts).toBe(2)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
