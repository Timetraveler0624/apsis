import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, type GenerateOptions, type Message, type UserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import MemoryPlugin, {
  appendAtomicItems,
  buildFrozenMemoryPromptSection,
  filterAuthenticConversationMessages,
  parseAtomicDocument,
  parseHandoffDocument,
  serializeAtomicDocument,
  type ApsisMemoryRecallMessageSource,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('Session Recall Persistence (`form: recall`), Compaction Guard & Multi-Session Handoff', () => {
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

  it('persists `{ kind: apsis:memory-recall, form: recall, references }` on pre-step, strips it from compaction/handoff, and freezes template-safe system prompt', async () => {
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
      await sleep(60)
      const mem = ctx.apsisMemory
      expect(mem).toBeDefined()

      const paths = mem.topology.forAgent('liora')

      // Seed CORE.md containing literal `{{custom_mustache}}` syntax to assert `interpolate: false` safety
      mem.cas.write(
        paths.coreFile,
        '# Core Memory Snapshot\n\n- 模板花括号原样保留测试：{{literal_placeholder}} 绝不能抛错。\n',
      )

      // Seed an active atomic memory item + a solo item
      const factsDoc = appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
        {
          id: 'm_port3180',
          text: '日常 dev 模式固定使用 3180 端口以保持 localStorage 状态跨重启持久。',
          src: ['s_08#t5'],
          since: '2026-11-18',
        },
      ])
      mem.cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(factsDoc))

      const expDoc = appendAtomicItems(parseAtomicDocument('# Experiences\n'), [
        {
          id: 'm_solo01',
          text: '趁空闲整理完了 15 张无损审美参考图索引',
          src: ['solo'],
          since: '2026-11-18',
        },
      ])
      mem.cas.write(paths.itemFiles.experiences, serializeAtomicDocument(expDoc))

      await mem.reconcileAgentIndex('liora', true)

      // Simulate AgentLoop `agent/pre-step` -> `session.append('user/message')` persistence contract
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

      // Mirror `agent-loop/src/agent.ts:470-479` persistence loop
      for (const msg of decision.messages) {
        fakeSession.append('user/message', msg)
      }

      expect(persistedSessionLog).toHaveLength(2)
      const persistedRecall = persistedSessionLog[0]!
      const recallSource = persistedRecall.source as unknown as ApsisMemoryRecallMessageSource
      expect(recallSource.kind).toBe('apsis:memory-recall')
      expect(recallSource.form).toBe('recall')
      expect(recallSource.itemIds).toEqual(['m_port3180'])
      // Strict `ui-chat/ContextBody.tsx` 4-field contract verification
      expect(recallSource.references).toEqual([
        {
          label: 'Long-Term Memory (1)',
          retainedMessages: 1,
          omittedMessages: 0,
          truncated: false,
        },
      ])

      // Verify UI snapshot exposes lightweight recall provenance for this session turn
      const uiSnap = mem.getSnapshot()
      expect(uiSnap.recentRecallsBySession.sess_alpha?.[0]?.items[0]?.itemId).toBe('m_port3180')
      expect(uiSnap.soloAwaySummary).toContain('15 张无损审美参考图索引')

      // Verify deterministic stripping removes `apsis:memory-recall` before handoff/Dreaming
      const authenticOnly = filterAuthenticConversationMessages(fakeSession.deriveMessages())
      expect(authenticOnly.some(m => (m.source as { kind?: string }).kind === 'apsis:memory-recall')).toBe(
        false,
      )
      expect(authenticOnly).toHaveLength(2) // 1 real user msg + 1 assistant msg

      // Verify `llm/stream` compaction filter strips `apsis:memory-recall` in-place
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
      expect((compactionOptions.messages[0]?.source as { kind?: string }).kind).toBe('user')

      // Verify zero-cost reuse of `compaction/summary` updates `HANDOFF.md` without calling LLM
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

      const handoffDoc = parseHandoffDocument(mem.cas.read(paths.handoffFile).content)
      expect(handoffDoc.entries).toHaveLength(1)
      expect(handoffDoc.entries[0]?.sessionId).toBe('sess_alpha')
      expect(handoffDoc.entries[0]?.lastEventSeq).toBe(18)
      expect(handoffDoc.entries[0]?.summary).toContain('完成了 Phase 2A 核心底座验证')

      // Verify new session `sess_beta` receives frozen snapshot including `sess_alpha` handoff & literal `{{...}}`
      const frozenPrompt = buildFrozenMemoryPromptSection({
        coreMarkdown: mem.cas.read(paths.coreFile).content,
        handoffDoc,
        currentSessionId: 'sess_beta',
        soloAwaySummary: uiSnap.soloAwaySummary,
      })
      expect(frozenPrompt).toContain('{{literal_placeholder}}')
      expect(frozenPrompt).toContain('完成了 Phase 2A 核心底座验证')
      expect(frozenPrompt).toContain('15 张无损审美参考图索引')
    } finally {
      fork.dispose()
      await ctx.fiber.dispose()
    }
  })
})
