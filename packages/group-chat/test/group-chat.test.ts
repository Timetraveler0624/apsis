import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  LlmRuntime,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type Message,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  createStoreSession,
  createTestSession,
  PersistedSessionDataService,
  pluginRecordOf,
  SessionStore,
} from './_dsh-session-helper.js'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import AgentProfilePlugin from '@apsis-ai/agent-profile'
import { GroupOrchestrator } from '../src/orchestrator.js'
import GroupChatPlugin, {
  buildNeutralGroupTranscript,
  buildRewrittenCompactionStreamFieldsForGroup,
  compactGroupSession,
  inferProtocolFamily,
  parseGroupMentions,
  parseJudgeDecision,
  projectMessagesForSpeaker,
  selectNextGroupSpeakers,
  type GroupMemberInfo,
  type GroupProtocolFamily,
  type HistoricalSpeakerAttribution,
} from '../src/index.js'

const tempDirs: string[] = []
let savedDshHome: string | undefined

function makeTempDir(prefix = 'apsis-group-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  savedDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = makeTempDir('apsis-group-dsh-home-')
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

/**
 * Validate projected messages against strict multi-vendor wire constraints mirroring
 * `dsh-llm-deepseek/serialize.ts` (UNSUPPORTED_CONTENT, tool pairing, replay alignment)
 * and `dsh-llm-pi-ai/context.ts` + `prefix-binding.ts` (alternation, Anthropic prefix safety).
 */
function assertWireSafeForProtocol(
  projected: ReturnType<typeof projectMessagesForSpeaker>,
  targetProvider: string,
  targetModel: string,
): void {
  expect(projected.messages.length).toBeGreaterThan(0)
  expect(projected.messages[0]!.role).toBe('user')
  expect(projected.messages[projected.messages.length - 1]!.role).toBe('user')

  for (let i = 0; i < projected.messages.length; i += 1) {
    const msg = projected.messages[i]!
    // Strict alternation: no two adjacent messages share the same role
    if (i > 0) {
      expect(msg.role).not.toBe(projected.messages[i - 1]!.role)
    }
    // No system, developer, or dangling tool roles survive inside projected messages
    expect(msg.role === 'user' || msg.role === 'assistant').toBe(true)

    for (const block of msg.content) {
      // Forbidden blocks that throw UNSUPPORTED_CONTENT or dangling tool errors
      expect(block.type).not.toBe('tool-call')
      expect(block.type).not.toBe('tool-addition')
      expect(block.type).not.toBe('tool-removal')
      expect(block.type).not.toBe('file')

      if (msg.role === 'user') {
        expect(block.type === 'text' || block.type === 'image').toBe(true)
      } else if (msg.role === 'assistant') {
        expect(block.type === 'text' || block.type === 'reasoning').toBe(true)
        if (block.type === 'reasoning') {
          expect(msg.source.kind).toBe('model')
          if (msg.source.kind === 'model') {
            expect(msg.source.provider).toBe(targetProvider)
            expect(msg.source.model).toBe(targetModel)
          }
        }
      }
    }

    // If `replayState` is retained on an assistant message, its blocks length MUST align 1:1
    // with `message.content.length` (required by both `dsh-llm-deepseek/replay.ts` and `dsh-llm-pi-ai/replay.ts`).
    if (msg.role === 'assistant' && msg.source.replayState !== undefined) {
      const env = msg.source.replayState as { blocks?: unknown[] }
      expect(Array.isArray(env.blocks)).toBe(true)
      expect(env.blocks?.length).toBe(msg.content.length)
    }
  }
}

describe('Five-Protocol-Family Golden Regression Fixtures (projectMessagesForSpeaker)', () => {
  const roster: GroupMemberInfo[] = [
    { agentId: 'lyra', displayName: '沐瑶', bio: 'Creative architect', accentColor: '#8B9DC3' },
    { agentId: 'celia', displayName: '栖桐', bio: 'Systems reviewer', accentColor: '#7FA99B' },
  ]

  const fiveProtocolFamilies: ReadonlyArray<{
    readonly label: string
    readonly provider: string
    readonly model: string
    readonly switchedModel: string
    readonly expectedFamily: GroupProtocolFamily
    readonly replayEnvelopeKind: 'deepseek-messages' | 'pi-ai'
    readonly expectThinkingStrippedOnPrefixBound: boolean
  }> = [
    {
      label: 'Claude / Anthropic-compatible (bindThinkingToPrefix)',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      switchedModel: 'claude-opus-4-1',
      expectedFamily: 'anthropic-messages',
      replayEnvelopeKind: 'pi-ai',
      expectThinkingStrippedOnPrefixBound: true,
    },
    {
      label: 'Gemini (google-generative-ai)',
      provider: 'google',
      model: 'gemini-2.5-pro',
      switchedModel: 'gemini-2.5-flash',
      expectedFamily: 'google-generative-ai',
      replayEnvelopeKind: 'pi-ai',
      expectThinkingStrippedOnPrefixBound: false,
    },
    {
      label: 'OpenAI Responses / Completions',
      provider: 'openai',
      model: 'gpt-5',
      switchedModel: 'gpt-4.1',
      expectedFamily: 'openai-responses',
      replayEnvelopeKind: 'pi-ai',
      expectThinkingStrippedOnPrefixBound: false,
    },
    {
      label: 'DeepSeek Native (dsh-llm-deepseek)',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      switchedModel: 'deepseek-chat',
      expectedFamily: 'deepseek-messages',
      replayEnvelopeKind: 'deepseek-messages',
      // G-P3-02: Conservatively strip unverified DeepSeek thinking blocks by default in projected group rooms
      expectThinkingStrippedOnPrefixBound: true,
    },
    {
      label: 'Domestic Reasoning Models (Qwen / GLM / Kimi)',
      provider: 'qwen',
      model: 'qwen3-235b-thinking',
      switchedModel: 'glm-4.5-thinking',
      expectedFamily: 'reasoning-compat',
      replayEnvelopeKind: 'pi-ai',
      expectThinkingStrippedOnPrefixBound: false,
    },
  ]

  for (const fixture of fiveProtocolFamilies) {
    it(`handles multi-turn alternation, model switch, foreign recall isolation & post-compaction safely for ${fixture.label}`, () => {
      expect(inferProtocolFamily(fixture.provider, fixture.model)).toBe(fixture.expectedFamily)

      const ownReplayState =
        fixture.replayEnvelopeKind === 'deepseek-messages'
          ? {
              response: { kind: 'deepseek-messages', version: 1, model: fixture.model },
              blocks: [
                { type: 'reasoning', signature: 'sig-own-ds-1' },
                { type: 'text' },
              ],
            }
          : {
              response: {
                kind: 'pi-ai',
                version: 2,
                api: fixture.expectedFamily,
                provider: fixture.provider,
                model: fixture.model,
                stopReason: 'stop',
                prefixDigest: 'stale-prefix-digest-v1',
              },
              blocks: [
                { type: 'reasoning', thinkingSignature: 'sig-own-pi-1' },
                { type: 'text' },
              ],
            }

      const compactionCheckpoint = createUserMessage({
        content: [
          {
            type: 'text',
            text: '<summary>\n- User proposed designing Phase 3 group chat.\n- Lyra (@lyra) and Celia (@celia) agreed on pure-function projection.\n</summary>',
          },
        ],
        source: { kind: 'compact-checkpoint', compactionId: 'cmp_1' } as unknown as Message['source'],
      })

      const foreignRecall = createUserMessage({
        content: [{ type: 'text', text: '<private>LYRA_SECRET_SHOULD_VANISH_FOR_CELIA</private>' }],
        source: { kind: 'apsis:memory-recall', visibleTo: 'lyra' } as unknown as Message['source'],
      })

      const ownRecall = createUserMessage({
        content: [{ type: 'text', text: '<private>CELIA_OWN_PRIVATE_NOTE_OK</private>' }],
        source: { kind: 'apsis:memory-recall', visibleTo: 'celia' } as unknown as Message['source'],
      })

      const humanTurn1 = createUserMessage({
        content: [{ type: 'text', text: '大家好，我们来聊聊群聊架构吧。' }],
        source: { kind: 'user' },
      })

      const lyraMsgWithTool = createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'LYRA_HIDDEN_THOUGHT_MUST_BE_STRIPPED' },
          { type: 'text', text: '我觉得应该把每个发言人的视角做纯函数投影。' },
          {
            type: 'tool-call',
            id: brandString<ToolCallId>('call_foreign_1'),
            name: 'web_search',
            arguments: '{"query":"test"}',
          },
        ],
        source: {
          provider: 'google',
          model: 'gemini-2.5-pro',
        },
      })

      const danglingToolResult = createToolResultMessage({
        callId: brandString<ToolCallId>('call_foreign_1'),
        content: [{ type: 'text', text: 'foreign tool output' }],
        isError: false,
      })

      const celiaSameModelMsg = createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'CELIA_OWN_REASONING_SAME_MODEL' },
          { type: 'text', text: '同意，而且跨成员私域记忆必须物理剔除。' },
        ],
        source: {
          provider: fixture.provider,
          model: fixture.model,
          replayState: ownReplayState,
        },
      })

      const humanTurn2 = createUserMessage({
        content: [{ type: 'text', text: '@栖桐 你觉得压缩边界之后接话会出问题吗？' }],
        source: { kind: 'user' },
      })

      const history: Message[] = [
        compactionCheckpoint,
        foreignRecall,
        humanTurn1,
        lyraMsgWithTool,
        danglingToolResult,
        ownRecall,
        celiaSameModelMsg,
        humanTurn2,
      ]

      const speakerByMessageId = new Map<string, HistoricalSpeakerAttribution>([
        [String(lyraMsgWithTool.id), { agentId: 'lyra', displayName: '沐瑶' }],
        [String(celiaSameModelMsg.id), { agentId: 'celia', displayName: '栖桐' }],
      ])

      // 1) Same-model projection for Celia
      const sameModelProjected = projectMessagesForSpeaker({
        speaker: {
          agentId: 'celia',
          displayName: '栖桐',
          provider: fixture.provider,
          model: fixture.model,
        },
        roster,
        speakerPersonaPrompt: 'You are Celia.',
        speakerFrozenMemoryPrompt: '### Celia Private Core\n- Prefers crisp diffs.',
        historyMessages: history,
        speakerByMessageId,
        humanDisplayName: '阿澈',
      })

      assertWireSafeForProtocol(sameModelProjected, fixture.provider, fixture.model)
      expect(sameModelProjected.diagnostics.crossedCompactionBoundary).toBe(true)
      expect(sameModelProjected.diagnostics.droppedForeignRecalls).toBe(1)
      expect(sameModelProjected.diagnostics.droppedToolMessages).toBe(1)
      expect(sameModelProjected.diagnostics.projectedOtherAgentMessages).toBe(1)
      expect(sameModelProjected.diagnostics.mergedAdjacentUserMessages).toBeGreaterThanOrEqual(1)

      const serializedSame = JSON.stringify(sameModelProjected)
      expect(serializedSame).not.toContain('LYRA_SECRET_SHOULD_VANISH_FOR_CELIA')
      expect(serializedSame).not.toContain('LYRA_HIDDEN_THOUGHT_MUST_BE_STRIPPED')
      expect(serializedSame).toContain('CELIA_OWN_PRIVATE_NOTE_OK')
      expect(serializedSame).toContain('[沐瑶 (@lyra)]: 我觉得应该把每个发言人的视角做纯函数投影。')
      expect(serializedSame).toContain('[阿澈]: 大家好，我们来聊聊群聊架构吧。')

      // Check protocol-specific own reasoning behavior
      const assistantMsgs = sameModelProjected.messages.filter(m => m.role === 'assistant')
      expect(assistantMsgs.length).toBe(1)
      const hasOwnReasoning = assistantMsgs[0]!.content.some(b => b.type === 'reasoning')
      if (fixture.expectThinkingStrippedOnPrefixBound) {
        // Anthropic-messages prefix-bound route strips stale thinking when projected prefix altered
        expect(hasOwnReasoning).toBe(false)
        expect(assistantMsgs[0]!.source.replayState).toBeUndefined()
      } else {
        // Non-prefix-bound same provider+model keeps own reasoning + aligned replayState
        expect(hasOwnReasoning).toBe(true)
        expect(assistantMsgs[0]!.source.replayState).toBeDefined()
      }

      // 2) Mid-conversation model switch MUST strip own reasoning & replayState across ALL 5 families
      const switchedProjected = projectMessagesForSpeaker({
        speaker: {
          agentId: 'celia',
          displayName: '栖桐',
          provider: fixture.provider,
          model: fixture.switchedModel,
        },
        roster,
        speakerPersonaPrompt: 'You are Celia.',
        historyMessages: history,
        speakerByMessageId,
        humanDisplayName: '阿澈',
      })

      assertWireSafeForProtocol(switchedProjected, fixture.provider, fixture.switchedModel)
      const switchedAssistant = switchedProjected.messages.find(m => m.role === 'assistant')
      expect(switchedAssistant).toBeDefined()
      expect(switchedAssistant!.content.some(b => b.type === 'reasoning')).toBe(false)
      expect(switchedAssistant!.source.replayState).toBeUndefined()
    })
  }
})

describe('Mention Parser & Fault-Tolerant <think> Judge Router', () => {
  const members: GroupMemberInfo[] = [
    { agentId: 'lyra', displayName: '沐瑶', bio: 'Architect & artist', accentColor: '#8B9DC3' },
    { agentId: 'celia', displayName: '栖桐', bio: 'Code reviewer', accentColor: '#7FA99B' },
    { agentId: 'nova', displayName: '诺娃', bio: 'Research helper', accentColor: '#C9A86A' },
  ]

  it('parses @agentId, @ChineseDisplayName, and @all in appearance order without duplicates', () => {
    expect(parseGroupMentions('先请 @栖桐 看看，然后 @lyra 补充一下 @栖桐', members)).toEqual([
      'celia',
      'lyra',
    ])
    expect(parseGroupMentions('@all 大家晚安', members)).toEqual(['lyra', 'celia', 'nova'])
    expect(parseGroupMentions('发邮件到 test@lyra.dev 不算点名', members)).toEqual([])
  })

  it('strips <think> reasoning tags and code fences, allows empty [], and blocks self-chatter on AI hops', () => {
    const rawWithThink = `<think>
用户问了架构问题，沐瑶刚说完，栖桐还没发表审阅意见，让栖桐接话比较自然。
</think>
\`\`\`json
{ "speakers": ["lyra", "celia"], "reason": "Celia should review" }
\`\`\``

    const parsedOnAiHop = parseJudgeDecision(rawWithThink, {
      memberAgentIds: ['lyra', 'celia', 'nova'],
      forbiddenAgentId: 'lyra',
      maxPick: 2,
    })
    expect(parsedOnAiHop.parsedValidJson).toBe(true)
    // Hard anti-self-chatter: `lyra` MUST be excluded even though the model emitted it!
    expect(parsedOnAiHop.speakers).toEqual(['celia'])

    const rawEmpty = '<think>Nothing more to add</think>{"speakers": [], "reason": "natural pause"}'
    const parsedEmpty = parseJudgeDecision(rawEmpty, {
      memberAgentIds: ['lyra', 'celia'],
    })
    expect(parsedEmpty.parsedValidJson).toBe(true)
    expect(parsedEmpty.speakers).toEqual([])
  })

  it('respects mention_only, round_robin (all members in order), mention_and_judge (contextual), and disables AI relay hops cleanly', async () => {
    const mentionOnlyNone = await selectNextGroupSpeakers({
      routingMode: 'mention_only',
      members,
      latestText: '今天天气真好',
      isAiRelayHop: false,
      recentTranscript: [],
    })
    expect(mentionOnlyNone.speakers).toEqual([])
    expect(mentionOnlyNone.strategyUsed).toBe('silent')

    const rrAll = await selectNextGroupSpeakers({
      routingMode: 'round_robin',
      members,
      latestText: '大家一起聊聊',
      isAiRelayHop: false,
      recentTranscript: [],
    })
    expect(rrAll.speakers).toEqual(['lyra', 'celia', 'nova'])
    expect(rrAll.strategyUsed).toBe('round_robin')

    // AI relay hops MUST always fail closed even if AI text contains @mentions
    const aiHopBlocked = await selectNextGroupSpeakers({
      routingMode: 'mention_and_judge',
      members,
      latestText: '@celia @nova 帮我看看',
      isAiRelayHop: true,
      lastSpeakerAgentId: 'lyra',
      recentTranscript: [],
    })
    expect(aiHopBlocked.speakers).toEqual([])
    expect(aiHopBlocked.strategyUsed).toBe('silent')
  })
})

describe('Neutral Third-Party Group Compaction', () => {
  it('strips all private recalls & reasoning blocks, labels speakers neutrally, and rewrites compaction stream side-channel', async () => {
    const ctx = new Context()
    ctx.plugin(SessionStore)
    ctx.plugin(PersistedSessionDataService)
    await new Promise(resolve => setTimeout(resolve, 40))
    try {
    const session = await createStoreSession(ctx, brandString<SessionId>('grp-compact-1'), {
      meta: { agentPreset: 'apsis-chat' },
    })

    const m1 = createUserMessage({ content: [{ type: 'text', text: '我们定一下周末计划。' }], source: { kind: 'user' } })
    const secretRecall = createUserMessage({
      content: [{ type: 'text', text: 'PRIVATE_DIARY_SECRET_001' }],
      source: { kind: 'apsis:memory-recall', visibleTo: 'lyra' } as unknown as Message['source'],
    })
    const a1 = createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'INTERNAL_THOUGHT_002' },
        { type: 'text', text: '周六可以先画画，周日写代码。' },
      ],
      source: { provider: 'mock', model: 'm1' },
    })
    const a2 = createAssistantMessage({
      content: [{ type: 'text', text: '我同意，周日下午留出两小时做代码复盘。' }],
      source: { provider: 'mock', model: 'm1' },
    })
    const m2 = createUserMessage({ content: [{ type: 'text', text: '好，就这么定了！' }], source: { kind: 'user' } })

    session.append('user/message', m1, { surfaceOp: 'append' })
    session.append('user/message', secretRecall, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: 1, step: 1, message: a1, stream: [] }, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: 1, step: 2, message: a2, stream: [] }, { surfaceOp: 'append' })
    session.append('user/message', m2, { surfaceOp: 'append' })

    const speakerMap = new Map<string, HistoricalSpeakerAttribution>([
      [String(a1.id), { agentId: 'lyra', displayName: '沐瑶' }],
      [String(a2.id), { agentId: 'celia', displayName: '栖桐' }],
    ])

    let capturedPrompt = ''
    let capturedSystem = ''
    const result = await compactGroupSession({
      session,
      speakerByMessageId: speakerMap,
      participantLabels: ['阿澈', '沐瑶 (@lyra)', '栖桐 (@celia)'],
      humanDisplayName: '阿澈',
      keepRecentMessages: 1,
      summarizeWithModel: async ({ system, prompt }) => {
        capturedSystem = system
        capturedPrompt = prompt
        return '<think>summarizing neutrally</think><summary>\n- 阿澈 proposed making weekend plans.\n- 沐瑶 (@lyra) suggested drawing on Saturday and coding on Sunday.\n- 栖桐 (@celia) agreed and reserved two hours on Sunday afternoon for code review.\n</summary>'
      },
    })

    expect(result.compacted).toBe(true)
    expect(result.strippedPrivateRecallCount).toBe(1)
    expect(result.strippedReasoningBlockCount).toBe(1)
    expect(capturedSystem).toContain('NEVER use first-person pronouns')
    expect(capturedPrompt).not.toContain('PRIVATE_DIARY_SECRET_001')
    expect(capturedPrompt).not.toContain('INTERNAL_THOUGHT_002')
    expect(capturedPrompt).toContain('[沐瑶 (@lyra)]: 周六可以先画画，周日写代码。')
    expect(capturedPrompt).toContain('[栖桐 (@celia)]: 我同意，周日下午留出两小时做代码复盘。')
    expect(result.summaryText).toContain('<summary>')
    expect(result.summaryText).not.toContain('<think>')

    // Verify side-channel stream rewriter strips recalls too
    const transcript = buildNeutralGroupTranscript([m1, secretRecall, a1], speakerMap, '阿澈')
    expect(transcript.strippedPrivateRecallCount).toBe(1)
    expect(transcript.strippedReasoningBlockCount).toBe(1)

    const streamOpts: GenerateOptions = Object.freeze({
      provider: 'mock',
      model: 'm1',
      messages: [m1, secretRecall, a1],
      purpose: 'compaction',
    })
    const rewritten = buildRewrittenCompactionStreamFieldsForGroup(
      streamOpts,
      speakerMap,
      ['阿澈', '沐瑶 (@lyra)'],
      '阿澈',
    )
    expect(rewritten).not.toBeNull()
    expect(JSON.stringify(rewritten)).not.toContain('PRIVATE_DIARY_SECRET_001')
    expect(JSON.stringify(rewritten)).not.toContain('INTERNAL_THOUGHT_002')
    expect(JSON.stringify(rewritten)).toContain('[沐瑶 (@lyra)]: 周六可以先画画，周日写代码。')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

class ScriptedGroupAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly respond: (options: GenerateOptions) => AsyncIterable<StreamChunk>

  constructor(respond: (options: GenerateOptions) => AsyncIterable<StreamChunk>) {
    super()
    this.respond = respond
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    return this.respond(options)
  }
}

describe('GroupChatPlugin Live Orchestration: Contextual Single-Shot Routing, Instant Brake & Loose Coupling', () => {
  it('runs single-shot contextual judge without AI relay loops, supports instant human-interruption braking, records judge ledger usage, and runs without apsisMemory', async () => {
    const dshHome = makeTempDir('apsis-group-live-')
    const storageDir = makeTempDir('apsis-group-storage-')

    const ctx = new Context()
    ctx.plugin(SessionStore)
    ctx.plugin(PersistedSessionDataService)
    ctx.plugin(LlmRuntime)
    ctx.plugin(CoreInfraPlugin, {
      storageDir,
      judgeModel: { provider: 'mock', model: 'judge-mini' },
      organizerModel: { provider: 'mock', model: 'org-mini' },
    })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
    // Deliberately DO NOT mount `@apsis-ai/memory` to prove strict `required: false` loose coupling!
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_and_judge',
      defaultMaxRelayHops: 3,
      humanDisplayName: '阿澈',
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    const sessions = ctx.sessions

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Creative partner',
        primaryModel: { provider: 'mock', model: 'lyra-m1' },
        managedPersonaContent: 'You are Lyra.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'celia',
        displayName: '栖桐',
        bio: 'Engineering reviewer',
        primaryModel: { provider: 'mock', model: 'celia-m1' },
        managedPersonaContent: 'You are Celia.',
      })

      let judgeCalls = 0
      let holdSecondHopRelease: (() => void) | null = null
      let notifySecondHopStarted: (() => void) | null = null
      const secondHopStarted = new Promise<void>(resolve => {
        notifySecondHopStarted = resolve
      })
      let enablePauseOnHop2 = false
      let speakerCalls = 0

      const adapter = new ScriptedGroupAdapter(async function* (options) {
        // Auxiliary judge model path
        if (options.model === 'judge-mini') {
          judgeCalls += 1
          yield {
            type: 'text-delta',
            text: '<think>both should weigh in</think>{"speakers":["lyra","celia"],"reason":"group question"}',
          }
          yield {
            type: 'finish',
            reason: { kind: 'stop' },
            usage: { inputTokens: 80, outputTokens: 20 },
          }
          return
        }

        speakerCalls += 1
        if (enablePauseOnHop2 && speakerCalls === 2) {
          notifySecondHopStarted?.()
          await new Promise<void>(resolve => {
            holdSecondHopRelease = resolve
            options.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          if (options.signal?.aborted) {
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } },
            }
            return
          }
        }

        yield { type: 'text-delta', text: `Reply #${String(speakerCalls)} from ${options.model} (quoting @celia @lyra)` }
        yield {
          type: 'finish',
          reason: { kind: 'stop' },
          usage: { inputTokens: 100, outputTokens: 30 },
        }
      })

      ctx.llm.registerAdapter(['mock'], adapter)

      // 1) Create group session and verify envelope + v1 pure-conversation preset lock + no invalid origin
      const group = await ctx.apsisGroupChat.createGroupSession({
        title: '客厅茶话会',
        memberAgentIds: ['lyra', 'celia'],
        maxRelayHops: 3,
        routingMode: 'mention_and_judge',
      })
      const liveSession = sessions.get(group.sessionId as SessionId)!
      expect(liveSession.header.agentPreset).toBe('apsis-chat')
      expect(liveSession.header.origin).toBeUndefined()
      expect(
        liveSession.snapshotEvents().some(ev => pluginRecordOf(ev)?.type === 'plugin:apsis-group-chat/session'),
      ).toBe(true)

      // Standalone without memory plugin reports `memoryConnected: false` cleanly
      expect(ctx.apsisGroupChat.getSnapshot().memoryConnected).toBe(false)

      // 2) Run a contextual turn -> Judge called strictly ONCE, both selected members reply once,
      //    and AI replies quoting `@celia @lyra` NEVER trigger any recursive relay hops!
      const turn1 = await ctx.apsisGroupChat.sendGroupMessage(group.sessionId, '聊聊今晚看什么电影？')
      expect(judgeCalls).toBe(1)
      expect(turn1.relayHopsUsed).toBe(2)
      expect(turn1.spokenAgentIds).toEqual(['lyra', 'celia'])
      expect(turn1.interrupted).toBe(false)

      // Judge router calls were recorded to BackgroundUsageLedger under `group:router`
      const usagePage = ctx.apsisCoreInfra.getUsageRecordsPage(0, 20)
      expect(usagePage.records.some(r => r.category === 'group:router')).toBe(true)

      // Verify durable `plugin:apsis-group-chat/turn-speaker` envelopes match committed assistant messages
      const updatedGroup = ctx.apsisGroupChat.getGroup(group.sessionId)!
      expect(Object.keys(updatedGroup.speakerByMessageId).length).toBe(2)

      // 3) Instant human-interruption brake: @all queues both members, interrupt mid-hop-2
      speakerCalls = 0
      enablePauseOnHop2 = true
      const pendingTurn = ctx.apsisGroupChat.sendGroupMessage(
        group.sessionId,
        '@all 大家依次发表一下长看法！',
      )

      await secondHopStarted
      const stopped = ctx.apsisGroupChat.stopGroupRelay(group.sessionId, { abortActiveStream: true })
      expect(stopped).toBe(true)
      const midState = ctx.apsisGroupChat.getRelayState(group.sessionId)
      expect(midState.interruptedByUser).toBe(true)
      expect(midState.queuedAgentIds).toEqual([])
      expect(midState.remainingRelayHops).toBe(0)

      holdSecondHopRelease?.()
      const turn2 = await pendingTurn
      expect(turn2.interrupted).toBe(true)
      expect(turn2.spokenAgentIds.length).toBeLessThan(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R5-P1-02: revalidates sharing & strips shared frozen memory and recall after proactive (false/throw) and overflow compaction awaits', async () => {
    for (const mode of ['proactive_false', 'proactive_throw', 'overflow_retry'] as const) {
      const ctx = new Context()
      ctx.plugin(LlmRuntime)
      await new Promise(resolve => setTimeout(resolve, 20))
      try {
        let shareOn = true
        let streamAttempt = 0
        const outboundReqs: GenerateOptions[] = []
        const adapter = new ScriptedGroupAdapter(async function* (options) {
          streamAttempt += 1
          outboundReqs.push(options)
          if (mode === 'overflow_retry' && streamAttempt === 1) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'CONTEXT_LENGTH_EXCEEDED',
                  message: 'maximum context length exceeded',
                },
              },
            }
            return
          }
          yield { type: 'text-delta', text: '收到。' }
          yield {
            type: 'finish',
            reason: { kind: 'stop' },
            usage: { inputTokens: 20, outputTokens: 5 },
          }
        })
        ctx.llm.registerAdapter(['mock'], adapter)
        ;(
          ctx.llm as unknown as {
            resolveModelInfo?: () => Promise<{ context: { contextWindow: number }; defaultMaxTokens: number }>
          }
        ).resolveModelInfo = async () => ({
          context: { contextWindow: mode === 'overflow_retry' ? 200_000 : 200 },
          defaultMaxTokens: 32,
        })
        let compactInvoked = false

        const orchestrator = new GroupOrchestrator({
          getLlm: () => ctx.llm,
          getRosterMembers: () => [
            { agentId: 'lyra', displayName: '沐瑶', bio: 'Partner', enabled: true },
          ],
          readPersonaPrompt: () => 'You are Lyra.',
          resolveModelForMember: () => ({ provider: 'mock', model: 'm1' }),
          getOptionalMemory: () => ({
            isDisposed: false,
            isMemoryEnabled: () => true,
            isSharePublicFactsEnabled: () => shareOn,
            getSessionMode: () => 'readonly',
            buildFrozenMemoryForAgent: (_aid, opts) =>
              opts?.includeShared
                ? '<apsis-memory-snapshot>\n## Shared Facts\n- SHARED_SECRET_FROZEN\n## Core\n- PRIVATE_CORE_OK\n</apsis-memory-snapshot>'
                : '<apsis-memory-snapshot>\n## Core\n- PRIVATE_CORE_OK\n</apsis-memory-snapshot>',
            searchMemory: async () => ({
              hits: [
                {
                  itemId: 'm_sh',
                  category: 'shared_facts',
                  sinceDate: '2026-12-12',
                  textPreview: 'SHARED_SECRET_RECALL',
                },
                {
                  itemId: 'm_pr',
                  category: 'facts_and_prefs',
                  sinceDate: '2026-12-12',
                  textPreview: 'PRIVATE_RECALL_OK',
                },
              ],
              timedOut: false,
            }),
          }),
          getJudgeInvoker: () => undefined,
          getHumanDisplayName: () => '阿澈',
          getInterruptActiveStreamOnUserMessage: () => true,
          getEnablePerTurnMemoryRecall: () => true,
          getSharePublicFactsInGroup: () => shareOn,
          autoCompactSession: async () => {
            compactInvoked = true
            // Flip sharing OFF during compaction await!
            shareOn = false
            if (mode === 'proactive_throw') {
              throw new Error('simulated compaction error')
            }
            return { compacted: mode === 'overflow_retry' }
          },
          getAutoCompactionThresholdRatio: () => 0.15,
          onRelayStateChange: () => {},
          onSpeakerMessageCommitted: () => {},
          onError: () => {},
        })

        const sess = createTestSession(brandString<SessionId>(`grp-r5-${mode}`))
        await orchestrator.runHumanTurn(
          {
            session: sess,
            groupId: `grp-r5-${mode}`,
            memberAgentIds: ['lyra'],
            routingMode: 'mention_only',
            maxRelayHops: 1,
            memoryMode: 'readonly',
            speakerByMessageId: new Map(),
            humanSpeakerByMessageId: new Map(),
          },
          `@lyra ${'很长的上下文消息触发主动压缩阈值测试。'.repeat(20)}`,
        )

        expect(compactInvoked).toBe(true)
        const finalReq = outboundReqs.at(-1)!
        expect(finalReq).toBeDefined()
        const serializedReq = JSON.stringify({ system: finalReq.system, messages: finalReq.messages })
        expect(serializedReq).not.toContain('SHARED_SECRET_FROZEN')
        expect(serializedReq).not.toContain('SHARED_SECRET_RECALL')
        expect(serializedReq).toContain('PRIVATE_CORE_OK')
        expect(serializedReq).toContain('PRIVATE_RECALL_OK')
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })
})
