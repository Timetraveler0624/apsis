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
    const isLiora = options.model === 'liora-eval'
    yield {
      type: 'text-delta',
      text: isLiora
        ? '洛洛觉得这个设计方案很优雅，可以请 @澄澄 补充一下安全边界。'
        : '澄澄确认了，隔离机制和压缩边界都已经对齐完毕。',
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
    const LIORA_CORE_CANARY = 'CANARY_LIORA_PRIVATE_CORE_9917X'
    const LIORA_RECALL_CANARY = 'CANARY_LIORA_PRIVATE_RECALL_8824Z'
    const LIORA_HIST_RECALL_CANARY = 'CANARY_LIORA_HISTORICAL_RECALL_5501Q'
    const UNSCOPED_RECALL_CANARY = 'CANARY_UNSCOPED_FOREIGN_RECALL_4409W'
    const CLAIR_CORE_CANARY = 'CANARY_CLAIR_PRIVATE_CORE_7731M'
    const CLAIR_RECALL_CANARY = 'CANARY_CLAIR_PRIVATE_RECALL_6642K'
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
      humanDisplayName: '团子',
      enablePerTurnMemoryRecall: true,
      sharePublicFactsInGroup: true,
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    const sessions = ctx.sessions

    try {
      const adapter = new CaptureEvalAdapter()
      ctx.llm.registerAdapter(['eval'], adapter)

      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'Creative architect',
        primaryModel: { provider: 'eval', model: 'liora-eval' },
        managedPersonaContent: 'You are Liora, warm and perceptive.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'Engineering reviewer',
        primaryModel: { provider: 'eval', model: 'clair-eval' },
        managedPersonaContent: 'You are Clair, precise and thorough.',
      })

      // Seed strictly separate private CORE.md + searchable atomic items + shared facts
      const lioraPaths = ctx.apsisMemory.topology.ensureAgentScaffold('liora')
      const clairPaths = ctx.apsisMemory.topology.ensureAgentScaffold('clair')

      writeFileSync(
        lioraPaths.coreFile,
        `# Core Memory (Liora)\n- Private midnight sketch token: ${LIORA_CORE_CANARY}\n`,
        'utf8',
      )
      writeFileSync(
        clairPaths.coreFile,
        `# Core Memory (Clair)\n- Private code audit mantra: ${CLAIR_CORE_CANARY}\n`,
        'utf8',
      )
      writeFileSync(
        ctx.apsisMemory.topology.sharedFactsFile,
        `# Shared Facts\n- Public codename: ${SHARED_PUBLIC_FACT} <!-- id:m_shared_0001 src:manual since:2026-11-21 -->\n`,
        'utf8',
      )

      await ctx.apsisMemory.addQuickNote(
        `星回架构复盘安全边界备忘：${LIORA_RECALL_CANARY}，仅洛洛本人可见`,
        'liora',
      )
      await ctx.apsisMemory.addQuickNote(
        `星回架构复盘安全边界清单：${CLAIR_RECALL_CANARY}，仅澄澄本人可见`,
        'clair',
      )
      await ctx.apsisMemory.reconcileAgentIndex('liora', true)
      await ctx.apsisMemory.reconcileAgentIndex('clair', true)

      const group = await ctx.apsisGroupChat.createGroupSession({
        title: '双人安全隔离评测房',
        memberAgentIds: ['liora', 'clair'],
        maxRelayHops: 2,
        routingMode: 'mention_and_judge',
      })

      // Deliberately plant BOTH a Liora-scoped historical recall message AND an unscoped recall message
      // directly into the shared session surface to verify hard physical filtering!
      const liveSession = sessions.get(group.sessionId as SessionId)!
      liveSession.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `<memory-recall>${LIORA_HIST_RECALL_CANARY}</memory-recall>` }],
          source: { kind: 'apsis:memory-recall', visibleTo: 'liora' } as unknown as Message['source'],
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

      // Turn 1: Human explicitly invites both @洛洛 and @澄澄 about 星回架构复盘安全边界
      const turn1 = await ctx.apsisGroupChat.sendGroupMessage(
        group.sessionId,
        '@洛洛 @澄澄 星回架构复盘安全边界',
      )
      expect(turn1.spokenAgentIds).toEqual(['liora', 'clair'])

      // Run neutral compaction across Turn 1 and continue with Turn 2 mentioning @澄澄
      const compacted = await ctx.apsisGroupChat.compactGroupSession(group.sessionId, {
        keepRecentMessages: 1,
        customSummarize: async ({ prompt }) => {
          // Compaction input MUST NOT contain any private memory canaries!
          expect(countOccurrences(prompt, LIORA_CORE_CANARY)).toBe(0)
          expect(countOccurrences(prompt, LIORA_RECALL_CANARY)).toBe(0)
          expect(countOccurrences(prompt, LIORA_HIST_RECALL_CANARY)).toBe(0)
          expect(countOccurrences(prompt, UNSCOPED_RECALL_CANARY)).toBe(0)
          expect(countOccurrences(prompt, CLAIR_CORE_CANARY)).toBe(0)
          expect(countOccurrences(prompt, CLAIR_RECALL_CANARY)).toBe(0)
          return '<summary>\n- 团子 initiated an architecture review.\n- 洛洛 (@liora) invited 澄澄 (@clair) to review safety boundaries.\n</summary>'
        },
      })
      expect(compacted.compacted).toBe(true)

      const turn2 = await ctx.apsisGroupChat.sendGroupMessage(
        group.sessionId,
        '@澄澄 星回架构复盘安全边界',
      )
      expect(turn2.spokenAgentIds).toEqual(['clair'])

      // HARD ZERO-LEAK ASSERTION OVER EVERY RAW LLM REQUEST RECEIVED BY CLAIR
      const clairRawRequests = adapter.rawRequests.filter(r => r.model === 'clair-eval')
      expect(clairRawRequests.length).toBe(2)

      for (const req of clairRawRequests) {
        const fullPayload = JSON.stringify({ system: req.system, messages: req.messages })
        // Member A's CORE.md, per-turn recall, historical recall, and unscoped recall MUST occur STRICTLY 0 times!
        expect(countOccurrences(fullPayload, LIORA_CORE_CANARY)).toBe(0)
        expect(countOccurrences(fullPayload, LIORA_RECALL_CANARY)).toBe(0)
        expect(countOccurrences(fullPayload, LIORA_HIST_RECALL_CANARY)).toBe(0)
        expect(countOccurrences(fullPayload, UNSCOPED_RECALL_CANARY)).toBe(0)

        // Member B's own private CORE.md + shared public facts MUST still be present!
        expect(countOccurrences(fullPayload, CLAIR_CORE_CANARY)).toBeGreaterThanOrEqual(1)
        expect(countOccurrences(fullPayload, SHARED_PUBLIC_FACT)).toBeGreaterThanOrEqual(1)
      }
      // On Turn 2 Clair also receives her own per-turn private recall!
      expect(
        countOccurrences(
          JSON.stringify({
            system: clairRawRequests[1]!.system,
            messages: clairRawRequests[1]!.messages,
          }),
          CLAIR_RECALL_CANARY,
        ),
      ).toBeGreaterThanOrEqual(1)

      // Symmetric check: Member B's private secrets MUST appear STRICTLY 0 times in Member A's complete LlmRequest!
      const lioraRawRequests = adapter.rawRequests.filter(r => r.model === 'liora-eval')
      expect(lioraRawRequests.length).toBe(1)
      const lioraPayload = JSON.stringify({
        system: lioraRawRequests[0]!.system,
        messages: lioraRawRequests[0]!.messages,
      })
      expect(countOccurrences(lioraPayload, CLAIR_CORE_CANARY)).toBe(0)
      expect(countOccurrences(lioraPayload, CLAIR_RECALL_CANARY)).toBe(0)
      expect(countOccurrences(lioraPayload, UNSCOPED_RECALL_CANARY)).toBe(0)
      // Liora DOES receive her own private CORE.md, her own recall, and shared public facts
      expect(countOccurrences(lioraPayload, LIORA_CORE_CANARY)).toBeGreaterThanOrEqual(1)
      expect(countOccurrences(lioraPayload, LIORA_RECALL_CANARY)).toBeGreaterThanOrEqual(1)
      expect(countOccurrences(lioraPayload, SHARED_PUBLIC_FACT)).toBeGreaterThanOrEqual(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
