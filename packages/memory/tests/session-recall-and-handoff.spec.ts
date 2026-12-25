import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type Message,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { createTestSession, restoreTestSession } from './_dsh-session-helper.js'
import { afterEach, describe, expect, it } from 'vitest'
import MemoryPlugin, {
  appendAtomicItems,
  buildFrozenMemoryPromptSection,
  filterAuthenticConversationMessages,
  parseAtomicDocument,
  parseHandoffDocument,
  serializeAtomicDocument,
  SessionMemoryPermissionError,
  SessionModeLockedError,
  type ApsisMemoryRecallMessageSource,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('Session Recall Provenance, Durable Blank-Locked Modes & Multi-Agent Watcher', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'apsis-mem-session-'))
    tempDirs.push(d)
    return d
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('persists rich provenance in recall message source, preserves compaction summary across turns, and freezes template-safe prompt', async () => {
    const sandbox = makeTempDir()
    const ctx = new Context()

    const fork = ctx.plugin(MemoryPlugin, {
      enabled: true,
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache-index'),
      defaultAgentId: 'liora',
      sharePublicFacts: true,
    })

    try {
      await sleep(80)
      const mem = ctx.apsisMemory
      expect(mem).toBeDefined()

      const paths = mem.topology.forAgent('liora')
      mem.cas.write(
        paths.coreFile,
        '# Core Memory Snapshot\n\n- 模板花括号原样保留测试：{{literal_placeholder}} 绝不能抛错。\n',
      )

      const factsDoc = appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
        {
          id: 'm_port318000',
          text: '日常 dev 模式固定使用 3180 端口以保持 localStorage 状态跨重启持久。',
          src: ['s_08#t5'],
          since: '2026-11-18',
        },
      ])
      mem.cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(factsDoc))

      const expDoc = appendAtomicItems(parseAtomicDocument('# Experiences\n'), [
        {
          id: 'm_solo000001',
          text: '趁空闲整理完了 15 张无损审美参考图索引',
          src: ['solo'],
          since: '2026-11-18',
        },
      ])
      mem.cas.write(paths.itemFiles.experiences, serializeAtomicDocument(expDoc))
      await mem.reconcileAgentIndex('liora', true)

      const persistedSessionLog: UserMessage[] = []
      const fakeSession = {
        id: 'sess_alpha',
        seq: 4,
        header: { id: 'sess_alpha' },
        deriveMessages(): Message[] {
          return [
            ...persistedSessionLog,
            createAssistantMessage({
              source: { provider: 'google', model: 'gemini-2.5-pro' },
              content: [{ type: 'text', text: '桌面端日常使用 3180 固定端口。' }],
            }),
          ]
        },
        append(_type: 'user/message', msg: UserMessage) {
          persistedSessionLog.push(msg)
        },
      }
      const fakeAgent = {
        id: 'sess_alpha',
        session: fakeSession,
        status: 'running',
      }

      const incomingUserMsg = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '我们日常固定用的是哪个端口保 localStorage 来着？' }],
      })

      const decision = await (
        ctx as unknown as {
          waterfall(
            name: 'agent/pre-step',
            payload: unknown,
            next: () => Promise<{ kind: 'enter'; messages: UserMessage[] }>,
          ): Promise<{ kind: 'enter'; messages: UserMessage[] }>
        }
      ).waterfall(
        'agent/pre-step',
        {
          agent: fakeAgent,
          messages: [incomingUserMsg],
          turn: 1,
          step: 1,
          signal: new AbortController().signal,
          modelSelection: { provider: 'google', model: 'gemini-2.5-pro' },
        },
        async () => ({ kind: 'enter', messages: [incomingUserMsg] }),
      )

      for (const msg of decision.messages) {
        fakeSession.append('user/message', msg)
      }

      expect(persistedSessionLog).toHaveLength(2)
      const recallSource = persistedSessionLog[0]!.source as unknown as ApsisMemoryRecallMessageSource
      expect(recallSource.kind).toBe('apsis:memory-recall')
      expect(recallSource.form).toBe('recall')
      expect(recallSource.itemIds).toEqual(['m_port318000'])
      // Target 4.2: Rich provenance persisted directly in message source!
      expect(recallSource.items).toEqual([
        {
          itemId: 'm_port318000',
          sinceDate: '2026-11-18',
          sourceKind: 'session',
          category: 'facts_and_prefs',
        },
      ])
      expect(recallSource.references[0]?.retainedMessages).toBe(1)

      // Target 4.1: Per-agent bucketed snapshot
      const uiSnap = mem.getSnapshot()
      expect(uiSnap.agents.liora?.soloAwaySummary).toContain('15 张无损审美参考图索引')
      expect(uiSnap.agents.liora?.indexStats.activeItemCount).toBe(2)

      // Compaction side-channel guard
      const authenticOnly = filterAuthenticConversationMessages(fakeSession.deriveMessages())
      expect(authenticOnly).toHaveLength(2)

      const compactionOptions = {
        purpose: 'compaction',
        messages: [...persistedSessionLog],
      } as unknown as GenerateOptions
      ;(
        ctx as unknown as {
          waterfall(name: 'llm/stream', opts: GenerateOptions, next: () => AsyncIterable<never>): unknown
        }
      ).waterfall('llm/stream', compactionOptions, async function* () {})
      expect(compactionOptions.messages).toHaveLength(1)

      // Compaction summary written to HANDOFF.md
      ;(
        ctx as unknown as {
          emit(name: 'session/event', session: unknown, event: unknown): void
        }
      ).emit('session/event', fakeSession, {
        type: 'compaction/summary',
        seq: 18,
        data: {
          summary: [{ type: 'text', text: '<compacted-summary>完成了 Phase 2A 核心底座验证。</compacted-summary>' }],
          shadowedSeqs: [1, 5, 17],
        },
      })

      // Subsequent turn-end deterministic handoff MUST preserve `compactedSummary` instead of erasing it (P2)!
      fakeSession.seq = 22
      mem.syncSessionHandoff(fakeAgent as never)

      const handoffDoc = parseHandoffDocument(mem.cas.read(paths.handoffFile).content)
      expect(handoffDoc.entries).toHaveLength(1)
      expect(handoffDoc.entries[0]?.lastEventSeq).toBe(22)
      expect(handoffDoc.entries[0]?.compactedSummary).toContain('完成了 Phase 2A 核心底座验证')
      expect(handoffDoc.entries[0]?.summary).toContain('3180')

      const frozenPrompt = buildFrozenMemoryPromptSection({
        coreMarkdown: mem.cas.read(paths.coreFile).content,
        handoffDoc,
        currentSessionId: 'sess_beta',
        soloAwaySummary: uiSnap.agents.liora?.soloAwaySummary,
      })
      expect(frozenPrompt).toContain('{{literal_placeholder}}')
      expect(frozenPrompt).toContain('完成了 Phase 2A 核心底座验证')
      expect(frozenPrompt).toContain('3180')
      expect(frozenPrompt).toContain('UTC')
    } finally {
      fork.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('persists session mode & agentId via ignorable plugin records, locks on first turn, enforces strict readonly/incognito, and watches non-default agents (P0-3, P1-4)', async () => {
    const sandbox = makeTempDir()
    const ctx = new Context()

    const fork = ctx.plugin(MemoryPlugin, {
      enabled: true,
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache-index'),
      defaultAgentId: 'liora',
      sharePublicFacts: true,
    })

    try {
      await sleep(80)
      const mem = ctx.apsisMemory

      // 1. Real DSH `Session` with `agentPreset: 'work'` bound to `agentId: 'clair'` in `incognito` mode while blank!
      const sid = SessionId('session-incog-clair')
      const blankSession = createTestSession(sid, undefined, {
        version: SESSION_FORMAT_VERSION,
        id: sid,
        createdAt: Date.now(),
        isSeeded: false,
        agentPreset: 'work',
      })

      mem.bindSessionToAgent(blankSession, 'clair')
      mem.setSessionMode(blankSession, 'incognito')
      expect(mem.resolveAgentIdForSession(blankSession)).toBe('clair')
      expect(mem.getSessionMode(blankSession)).toBe('incognito')

      // Simulate Host restart OR session disposal + re-hydration -> `hydratedSessions` WeakSet MUST NOT drop incognito!
      const savedEvents = blankSession.snapshotEvents()
      expect(savedEvents.some(e => e.ignorable === true)).toBe(true)

      ;(ctx as unknown as { emit(n: 'session/disposed', s: unknown): void }).emit(
        'session/disposed',
        blankSession,
      )
      expect(mem.getSessionMode(blankSession)).toBe('incognito')

      const restoredSession = restoreTestSession(
        sid,
        [...savedEvents],
        blankSession.header,
        SessionLogOffset(0),
        undefined,
        'shared-frozen',
      )

      const ctx2 = new Context()
      const fork2 = ctx2.plugin(MemoryPlugin, {
        enabled: true,
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
        defaultAgentId: 'liora',
      })
      try {
        await sleep(60)
        expect(ctx2.apsisMemory.getSessionMode(restoredSession)).toBe('incognito')
        expect(ctx2.apsisMemory.resolveAgentIdForSession(restoredSession)).toBe('clair')
      } finally {
        fork2.dispose()
        await ctx2.fiber.dispose()
      }

      // Strict incognito blocks both reads and writes with zero exceptions!
      await expect(
        mem.searchMemory({ query: '星回', sessionId: String(sid) }),
      ).rejects.toBeInstanceOf(SessionMemoryPermissionError)
      await expect(
        mem.addQuickNote('无痕窗口绝不允许写笔记', 'clair', String(sid)),
      ).rejects.toBeInstanceOf(SessionMemoryPermissionError)

      // 2. Readonly session allows reads, strictly blocks writes, and locks permanently once `turn/start` enters!
      const roId = SessionId('session-readonly-01')
      const roSession = createTestSession(roId)
      mem.setSessionMode(roSession, 'readonly')
      await expect(
        mem.addQuickNote('只读窗口也绝不允许写笔记', 'liora', String(roId)),
      ).rejects.toBeInstanceOf(SessionMemoryPermissionError)

      // First turn starts -> mode is now permanently locked!
      roSession.append('turn/start', { turn: 1 })
      expect(() => mem.setSessionMode(roSession, 'write')).toThrow(SessionModeLockedError)
      expect(() => mem.bindSessionToAgent(roSession, 'clair')).toThrow(SessionModeLockedError)

      // 3. P0-3 + R-P1-2: External edit on non-default agent `clair/CORE.md` does NOT clobber open editor at 1.5s,
      // and pins + extracts items cleanly once the quiet maintenance window flushes!
      const clairPaths = mem.topology.ensureAgentScaffold('clair')
      const baselineClairCore = '# Core Memory Snapshot\n\n澄澄初始派生设定。 <!-- derived_from: m_c1 -->\n'
      mem.cas.write(clairPaths.coreFile, baselineClairCore)
      mem.cas.write(join(clairPaths.baselineDir, 'CORE.md'), baselineClairCore)
      await mem.reconcileAgentIndex('clair', true)

      const editedClairCore =
        '# Core Memory Snapshot\n\n澄澄人工微调后的核心审美设定。 <!-- derived_from: m_c1 -->\n'
      writeFileSync(clairPaths.coreFile, editedClairCore, 'utf8')
      // Wait past 1.5s watcher debounce -> open editor buffer on disk MUST remain untouched before quiet window!
      await sleep(1900)
      expect(mem.cas.read(clairPaths.coreFile).content).toBe(editedClairCore)

      // Once quiet window flushes, facts are persisted FIRST and `CORE.md` receives `<!-- pinned id:m_... -->`
      await mem.flushQuietMaintenance('clair')
      const updatedClairCore = mem.cas.read(clairPaths.coreFile).content
      expect(updatedClairCore).toContain('<!-- pinned id:m_')
      expect(updatedClairCore).toContain('澄澄人工微调后的核心审美设定。')
      expect(mem.cas.read(clairPaths.itemFiles.facts_and_prefs).content).toContain(
        '澄澄人工微调后的核心审美设定。',
      )

      // Simulate external edit to `shared/facts.md` -> BOTH `liora` and `clair` indexes reconcile!
      writeFileSync(
        mem.topology.sharedFactsFile,
        '# Shared Facts\n\n- 公共事实多角色联动刷新测试\n',
        'utf8',
      )
      await sleep(1900)

      const finalSnap = mem.getSnapshot()
      expect(finalSnap.agents.liora?.indexStats.sharedFactCount).toBe(1)
      expect(finalSnap.agents.clair?.indexStats.sharedFactCount).toBe(1)
    } finally {
      fork.dispose()
      await ctx.fiber.dispose()
    }
  })
})
