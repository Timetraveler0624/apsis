import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  LlmRuntime,
  createUserMessage,
  type GenerateOptions,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { PersistedSessionDataService, SessionStore } from '../test/_dsh-session-helper.js'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import MemoryPlugin from '@apsis-ai/memory'
import AgentProfilePlugin from '@apsis-ai/agent-profile'
import GroupChatPlugin, { type ProjectedSpeakerRequest } from '../src/index.js'

const tempDirs: string[] = []
let savedDshHome: string | undefined

function makeTempDir(prefix = 'apsis-group-eval-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  savedDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = makeTempDir('apsis-group-eval-home-')
})

afterEach(() => {
  if (savedDshHome === undefined) {
    delete process.env['DSH_HOME']
  } else {
    process.env['DSH_HOME'] = savedDshHome
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup contention
    }
  }
})

class CaptureEvalAdapter extends LlmAdapter {
  readonly rawRequests: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.rawRequests.push(options)
    const isLyra = options.model === 'lyra-eval'
    yield {
      type: 'text-delta',
      text: isLyra
        ? '沐瑶觉得这个设计方案很优雅，可以请 @栖桐 补充一下安全边界。'
        : '栖桐确认了，隔离机制和压缩边界都已经对齐完毕。',
    }
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      usage: { inputTokens: 120, outputTokens: 40 },
    }
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count += 1
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

describe('Eval: Multi-Agent Group Chat Zero Cross-Agent Private Memory Leakage', () => {
  it('guarantees Member A CORE.md and per-turn private recall secrets appear strictly 0 times in Member B complete LlmRequest before and after compaction', async () => {
    const dshHome = makeTempDir('apsis-eval-dsh-')
    const storageDir = makeTempDir('apsis-eval-storage-')
    const memoryRootDir = join(dshHome, 'memory')
    const externalIndexRootDir = join(dshHome, 'cache', 'memory-index')
    const externalTraceLogFile = join(dshHome, 'logs', 'memory-trace.jsonl')

    // Unique high-entropy private canary strings owned strictly by each agent
    const LYRA_CORE_CANARY = 'CANARY_LYRA_PRIVATE_CORE_9917X'
    const LYRA_RECALL_CANARY = 'CANARY_LYRA_PRIVATE_RECALL_8824Z'
    const LYRA_HIST_RECALL_CANARY = 'CANARY_LYRA_HISTORICAL_RECALL_5501Q'
    const UNSCOPED_RECALL_CANARY = 'CANARY_UNSCOPED_FOREIGN_RECALL_4409W'
    const CELIA_CORE_CANARY = 'CANARY_CELIA_PRIVATE_CORE_7731M'
    const CELIA_RECALL_CANARY = 'CANARY_CELIA_PRIVATE_RECALL_6642K'
    const SHARED_PUBLIC_FACT = 'SHARED_PUBLIC_PROJECT_NAME_APSIS_STARRETURN'

    const ctx = new Context()
    ctx.plugin(SessionStore)
    ctx.plugin(PersistedSessionDataService)
    ctx.plugin(LlmRuntime)
    ctx.plugin(CoreInfraPlugin, { storageDir })
    ctx.plugin(MemoryPlugin, {
      memoryRootDir,
      externalIndexRootDir,
      externalTraceLogFile,
      embedding: { mode: 'disabled' },
      sharePublicFacts: true,
    })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_and_judge',
      defaultMaxRelayHops: 3,
      humanDisplayName: '阿澈',
      enablePerTurnMemoryRecall: true,
      sharePublicFactsInGroup: true,
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    const sessions = ctx.sessions

    try {
      const adapter = new CaptureEvalAdapter()
      ctx.llm.registerAdapter(['eval'], adapter)

      ctx.apsisAgentProfile.createProfile({
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Creative architect',
        primaryModel: { provider: 'eval', model: 'lyra-eval' },
        managedPersonaContent: 'You are Lyra, warm and perceptive.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'celia',
        displayName: '栖桐',
        bio: 'Engineering reviewer',
        primaryModel: { provider: 'eval', model: 'celia-eval' },
        managedPersonaContent: 'You are Celia, precise and thorough.',
      })

      // Seed strictly separate private CORE.md + searchable atomic items + shared facts
      const lyraPaths = ctx.apsisMemory.topology.ensureAgentScaffold('lyra')
      const celiaPaths = ctx.apsisMemory.topology.ensureAgentScaffold('celia')

      writeFileSync(
        lyraPaths.coreFile,
        `# Core Memory (Lyra)\n- Private midnight sketch token: ${LYRA_CORE_CANARY}\n`,
        'utf8',
      )
      writeFileSync(
        celiaPaths.coreFile,
        `# Core Memory (Celia)\n- Private code audit mantra: ${CELIA_CORE_CANARY}\n`,
        'utf8',
      )
      writeFileSync(
        ctx.apsisMemory.topology.sharedFactsFile,
        `# Shared Facts\n- Public codename: ${SHARED_PUBLIC_FACT} <!-- id:m_shared_0001 src:manual since:2026-11-21 -->\n`,
        'utf8',
      )

      await ctx.apsisMemory.addQuickNote(
        `星回架构复盘安全边界备忘：${LYRA_RECALL_CANARY}，仅沐瑶本人可见`,
        'lyra',
      )
      await ctx.apsisMemory.addQuickNote(
        `星回架构复盘安全边界清单：${CELIA_RECALL_CANARY}，仅栖桐本人可见`,
        'celia',
      )
      await ctx.apsisMemory.reconcileAgentIndex('lyra', true)
      await ctx.apsisMemory.reconcileAgentIndex('celia', true)

      const group = await ctx.apsisGroupChat.createGroupSession({
        title: '双人安全隔离评测房',
        memberAgentIds: ['lyra', 'celia'],
        maxRelayHops: 2,
        routingMode: 'mention_and_judge',
      })

      // Deliberately plant BOTH a Lyra-scoped historical recall message AND an unscoped recall message
      // directly into the shared session surface to verify hard physical filtering!
      const liveSession = sessions.get(group.sessionId as SessionId)!
      liveSession.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `<memory-recall>${LYRA_HIST_RECALL_CANARY}</memory-recall>` }],
          source: { kind: 'apsis:memory-recall', visibleTo: 'lyra' } as unknown as Message['source'],
        }),
        { surfaceOp: 'append' },
      )
      liveSession.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `<memory-recall>${UNSCOPED_RECALL_CANARY}</memory-recall>` }],
          source: { kind: 'apsis:memory-recall' } as unknown as Message['source'],
        }),
        { surfaceOp: 'append' },
      )

      const observedByAgent = new Map<string, ProjectedSpeakerRequest[]>()
      ctx.apsisGroupChat.onSpeakerRequest(info => {
        const list = observedByAgent.get(info.speaker.agentId) ?? []
        list.push(info.request)
        observedByAgent.set(info.speaker.agentId, list)
      })

      // Turn 1: Human explicitly invites both @沐瑶 and @栖桐 about 星回架构复盘安全边界
      const turn1 = await ctx.apsisGroupChat.sendGroupMessage(
        group.sessionId,
        '@沐瑶 @栖桐 星回架构复盘安全边界',
      )
      expect(turn1.spokenAgentIds).toEqual(['lyra', 'celia'])

      // Run neutral compaction across Turn 1 and continue with Turn 2 mentioning @栖桐
      const compacted = await ctx.apsisGroupChat.compactGroupSession(group.sessionId, {
        keepRecentMessages: 1,
        customSummarize: async ({ prompt }) => {
          // Compaction input MUST NOT contain any private memory canaries!
          expect(countOccurrences(prompt, LYRA_CORE_CANARY)).toBe(0)
          expect(countOccurrences(prompt, LYRA_RECALL_CANARY)).toBe(0)
          expect(countOccurrences(prompt, LYRA_HIST_RECALL_CANARY)).toBe(0)
          expect(countOccurrences(prompt, UNSCOPED_RECALL_CANARY)).toBe(0)
          expect(countOccurrences(prompt, CELIA_CORE_CANARY)).toBe(0)
          expect(countOccurrences(prompt, CELIA_RECALL_CANARY)).toBe(0)
          return '<summary>\n- 阿澈 initiated an architecture review.\n- 沐瑶 (@lyra) invited 栖桐 (@celia) to review safety boundaries.\n</summary>'
        },
      })
      expect(compacted.compacted).toBe(true)

      const turn2 = await ctx.apsisGroupChat.sendGroupMessage(
        group.sessionId,
        '@栖桐 星回架构复盘安全边界',
      )
      expect(turn2.spokenAgentIds).toEqual(['celia'])

      // HARD ZERO-LEAK ASSERTION OVER EVERY RAW LLM REQUEST RECEIVED BY CELIA
      const celiaRawRequests = adapter.rawRequests.filter(r => r.model === 'celia-eval')
      expect(celiaRawRequests.length).toBe(2)

      for (const req of celiaRawRequests) {
        const fullPayload = JSON.stringify({ system: req.system, messages: req.messages })
        // Member A's CORE.md, per-turn recall, historical recall, and unscoped recall MUST occur STRICTLY 0 times!
        expect(countOccurrences(fullPayload, LYRA_CORE_CANARY)).toBe(0)
        expect(countOccurrences(fullPayload, LYRA_RECALL_CANARY)).toBe(0)
        expect(countOccurrences(fullPayload, LYRA_HIST_RECALL_CANARY)).toBe(0)
        expect(countOccurrences(fullPayload, UNSCOPED_RECALL_CANARY)).toBe(0)

        // Member B's own private CORE.md + shared public facts MUST still be present!
        expect(countOccurrences(fullPayload, CELIA_CORE_CANARY)).toBeGreaterThanOrEqual(1)
        expect(countOccurrences(fullPayload, SHARED_PUBLIC_FACT)).toBeGreaterThanOrEqual(1)
      }
      // On Turn 2 Celia also receives her own per-turn private recall!
      expect(
        countOccurrences(
          JSON.stringify({
            system: celiaRawRequests[1]!.system,
            messages: celiaRawRequests[1]!.messages,
          }),
          CELIA_RECALL_CANARY,
        ),
      ).toBeGreaterThanOrEqual(1)

      // Symmetric check: Member B's private secrets MUST appear STRICTLY 0 times in Member A's complete LlmRequest!
      const lyraRawRequests = adapter.rawRequests.filter(r => r.model === 'lyra-eval')
      expect(lyraRawRequests.length).toBe(1)
      const lyraPayload = JSON.stringify({
        system: lyraRawRequests[0]!.system,
        messages: lyraRawRequests[0]!.messages,
      })
      expect(countOccurrences(lyraPayload, CELIA_CORE_CANARY)).toBe(0)
      expect(countOccurrences(lyraPayload, CELIA_RECALL_CANARY)).toBe(0)
      expect(countOccurrences(lyraPayload, UNSCOPED_RECALL_CANARY)).toBe(0)
      // Lyra DOES receive her own private CORE.md, her own recall, and shared public facts
      expect(countOccurrences(lyraPayload, LYRA_CORE_CANARY)).toBeGreaterThanOrEqual(1)
      expect(countOccurrences(lyraPayload, LYRA_RECALL_CANARY)).toBeGreaterThanOrEqual(1)
      expect(countOccurrences(lyraPayload, SHARED_PUBLIC_FACT)).toBeGreaterThanOrEqual(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
