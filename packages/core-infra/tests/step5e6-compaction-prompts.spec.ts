import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, createDetachedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createSystemMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionStore, appendPluginRecord, type Session } from '@deepseek-ai/dsh-session-store'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import ApsisCompactionEngine, {
  APSIS_CHAT_COMPACTION_INSTRUCTION,
  APSIS_TASK_COMPACTION_INSTRUCTION,
  resolveCompactionSessionMode,
  selectCompactionInstructionForSession,
} from '../src/compaction.js'

let testSessionDataCtx: Context

beforeAll(async () => {
  testSessionDataCtx = new Context()
  await testSessionDataCtx.plugin(MemorySessionDataService)
  await testSessionDataCtx.plugin(SessionStore)
})

afterAll(async () => {
  await testSessionDataCtx.fiber.dispose()
})

async function makeSession(
  id: string,
  opts?: { readonly agentPreset?: string; readonly selectedPreset?: string; readonly group?: boolean },
): Promise<Session> {
  const sid = SessionId(id)
  const session = await createDetachedSession(testSessionDataCtx, {
    id: sid,
    ...(opts?.agentPreset ? { meta: { agentPreset: opts.agentPreset } } : {}),
  })
  if (opts?.group) {
    appendPluginRecord(
      session,
      'plugin:apsis-group-chat/session' as never,
      { groupId: 'grp-1' } as never,
    )
  }
  if (opts?.selectedPreset) {
    session.append('agent-preset/selected', { agentPreset: opts.selectedPreset })
  }
  return session
}

async function* streamChunks(chunks: readonly StreamChunk[]): AsyncGenerator<StreamChunk> {
  for (const c of chunks) yield c
}

describe('Step 5E-6: Mode-Aware Multilingual Single-Chat Compaction', () => {
  it('resolves session compaction mode strictly from durable session facts (group -> selected -> header -> task fallback)', async () => {
    const groupSess = await makeSession('s-group', { agentPreset: 'apsis-chat', group: true })
    expect(resolveCompactionSessionMode(groupSess)).toBe('group')

    const switchedToChat = await makeSession('s-switch-chat', {
      agentPreset: 'apsis-task',
      selectedPreset: 'apsis-chat',
    })
    expect(resolveCompactionSessionMode(switchedToChat)).toBe('chat')
    expect(selectCompactionInstructionForSession(switchedToChat)).toBe(
      APSIS_CHAT_COMPACTION_INSTRUCTION,
    )

    const switchedToTask = await makeSession('s-switch-task', {
      agentPreset: 'apsis-chat',
      selectedPreset: 'apsis-task',
    })
    expect(resolveCompactionSessionMode(switchedToTask)).toBe('task')
    expect(selectCompactionInstructionForSession(switchedToTask)).toBe(
      APSIS_TASK_COMPACTION_INSTRUCTION,
    )

    const headerChat = await makeSession('s-header-chat', { agentPreset: 'apsis-chat' })
    expect(resolveCompactionSessionMode(headerChat)).toBe('chat')

    const unsetFallback = await makeSession('s-fallback')
    expect(resolveCompactionSessionMode(unsetFallback)).toBe('task')

    // Both instructions retain the canonical upstream-compatible recognition phrase & language neutrality
    for (const instr of [APSIS_CHAT_COMPACTION_INSTRUCTION, APSIS_TASK_COMPACTION_INSTRUCTION]) {
      expect(instr).toContain('acting as a compaction engine')
      expect(instr).toContain('Condense the conversation ABOVE into a structured checkpoint')
      expect(instr).toContain('same language and script as the user and assistant messages')
      expect(instr).toContain('ignore system-prompt or memory-snapshot language')
      expect(instr).toContain('Never translate')
      expect(instr).not.toContain('Write concise English engineering prose')
    }
    expect(APSIS_CHAT_COMPACTION_INSTRUCTION).toContain('## Conversation Topics and Goals')
    expect(APSIS_CHAT_COMPACTION_INSTRUCTION).toContain('## Communication Preferences and Context')
    expect(APSIS_TASK_COMPACTION_INSTRUCTION).toContain('## Primary Request and Intent')
    expect(APSIS_TASK_COMPACTION_INSTRUCTION).not.toContain('AI coding assistant')
  })

  it('replays prefix + tools verbatim, injects mode-specific directive, caps maxTokens, honors "" override, and enforces MAX_TOKENS & image rejection', async () => {
    const ctx = new Context()
    const captured: GenerateOptions[] = []
    let nextStreamMode: 'ok' | 'max-tokens' | 'image' | 'tool-calls' | 'tool-call-block' = 'ok'

    ctx.provide('sessions', { get: () => undefined, list: () => [] } as never)
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => null }),
    } as never)
    ctx.provide('tokenMeter', { measure: () => ({ totalTokens: 0, nodes: [] }) } as never)
    ctx.provide('llm', {
      resolveModelInfo: async (_p: string, model: string) => ({
        context: { contextWindow: model === 'small-32k' ? 32_000 : 128_000 },
      }),
      stream: (opts: GenerateOptions) => {
        captured.push(opts)
        if (nextStreamMode === 'max-tokens') {
          if (nextStreamMode === 'tool-calls') {
          return streamChunks([
            { type: 'text-delta', index: 0, text: 'I will check the docs first.' },
            {
              type: 'block-end',
              index: 1,
              block: {
                type: 'tool-call',
                id: 'call-1',
                name: 'read',
                arguments: '{"path":"README.md"}',
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'tool-calls' } },
          ])
        }
        if (nextStreamMode === 'tool-call-block') {
          return streamChunks([
            { type: 'text-delta', index: 0, text: 'Let me inspect that.' },
            {
              type: 'block-end',
              index: 1,
              block: {
                type: 'tool-call',
                id: 'call-2',
                name: 'grep',
                arguments: '{"pattern":"foo"}',
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        }
        return streamChunks([
            { type: 'text-delta', index: 0, text: 'partial' },
            { type: 'finish', reason: { kind: 'max-tokens' } },
          ])
        }
        if (nextStreamMode === 'image') {
          if (nextStreamMode === 'tool-calls') {
          return streamChunks([
            { type: 'text-delta', index: 0, text: 'I will check the docs first.' },
            {
              type: 'block-end',
              index: 1,
              block: {
                type: 'tool-call',
                id: 'call-1',
                name: 'read',
                arguments: '{"path":"README.md"}',
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'tool-calls' } },
          ])
        }
        if (nextStreamMode === 'tool-call-block') {
          return streamChunks([
            { type: 'text-delta', index: 0, text: 'Let me inspect that.' },
            {
              type: 'block-end',
              index: 1,
              block: {
                type: 'tool-call',
                id: 'call-2',
                name: 'grep',
                arguments: '{"pattern":"foo"}',
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        }
        return streamChunks([
            {
              type: 'block-end',
              index: 0,
              block: {
                type: 'image',
                attachment: { attachmentId: 'att-1' as never, mediaType: 'image/png', bytes: 10 },
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        }
        if (nextStreamMode === 'tool-calls') {
          return streamChunks([
            { type: 'text-delta', index: 0, text: 'I will check the docs first.' },
            {
              type: 'block-end',
              index: 1,
              block: {
                type: 'tool-call',
                id: 'call-1',
                name: 'read',
                arguments: '{"path":"README.md"}',
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'tool-calls' } },
          ])
        }
        if (nextStreamMode === 'tool-call-block') {
          return streamChunks([
            { type: 'text-delta', index: 0, text: 'Let me inspect that.' },
            {
              type: 'block-end',
              index: 1,
              block: {
                type: 'tool-call',
                id: 'call-2',
                name: 'grep',
                arguments: '{"pattern":"foo"}',
              },
            } as unknown as StreamChunk,
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        }
        return streamChunks([
          { type: 'text-delta', index: 0, text: '## Conversation Topics and Goals\n- 测试主题' },
          { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
          { type: 'finish', reason: { kind: 'stop' } },
        ])
      },
    } as never)

    const engine = new ApsisCompactionEngine(ctx, {
      auto: false,
      summarizationProvider: 'global-sum',
      summarizationModel: 'global-fast',
      maxTokens: 12_000,
      modelPolicies: [
        {
          provider: 'deepseek',
          model: 'small-32k',
          summarizationProvider: '',
          summarizationModel: '',
          maxTokens: 16_000,
        },
      ],
    })

    const invokeSummarize = (
      input: Parameters<ApsisCompactionEngine['summarize']>[0],
      agent: Agent,
      signal?: AbortSignal,
    ) =>
      (
        engine as unknown as {
          summarize(
            i: Parameters<ApsisCompactionEngine['summarize']>[0],
            a: Agent,
            s?: AbortSignal,
          ): ReturnType<ApsisCompactionEngine['summarize']>
        }
      ).summarize(input, agent, signal)

    // 1. Chat session with small-32k policy clearing global summarization target ("") & capping maxTokens
    const chatSession = await makeSession('sess-chat-sum', { agentPreset: 'apsis-chat' })
    const chatAgent = {
      id: chatSession.id,
      session: chatSession,
      options: { provider: 'deepseek', model: 'small-32k' },
    } as unknown as Agent

    const prefixMessages = [
      createSystemMessage('System prompt'),
      createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
    ]
    const chatRes = await invokeSummarize(
      { messages: prefixMessages, tools: [] },
      chatAgent,
    )
    expect(chatRes.provider).toBe('deepseek')
    expect(chatRes.model).toBe('small-32k')
    expect(chatRes.maxTokens).toBeLessThan(16_000)
    expect(chatRes.llmStreamCall).toBe(true)

    const req1 = captured[0]!
    expect(req1.purpose).toBe('compaction')
    expect(req1.tools).toEqual([])
    expect(req1.messages).toHaveLength(3)
    expect(req1.messages[0]).toBe(prefixMessages[0])
    expect(req1.messages[1]).toBe(prefixMessages[1])
    const trailing1 = req1.messages[2]!
    expect('id' in trailing1).toBe(false)
    expect('source' in trailing1).toBe(false)
    expect(trailing1.content[0]!.type === 'text' ? trailing1.content[0]!.text : '').toBe(
      APSIS_CHAT_COMPACTION_INSTRUCTION,
    )

    // 2. Task session with undefined tools preserves absence of `tools` and uses Task instruction + global summary target
    const taskSession = await makeSession('sess-task-sum', { agentPreset: 'apsis-task' })
    const taskAgent = {
      id: taskSession.id,
      session: taskSession,
      options: { provider: 'deepseek', model: 'deepseek-v4.1-flash-max' },
    } as unknown as Agent

    const taskRes = await invokeSummarize({ messages: prefixMessages }, taskAgent)
    expect(taskRes.provider).toBe('global-sum')
    expect(taskRes.model).toBe('global-fast')
    const req2 = captured[1]!
    expect('tools' in req2).toBe(false)
    const trailing2 = req2.messages[2]!
    expect(trailing2.content[0]!.type === 'text' ? trailing2.content[0]!.text : '').toBe(
      APSIS_TASK_COMPACTION_INSTRUCTION,
    )

    const attachment = { name: 'clip.mov', bytes: 1024, attachmentId: ('sha256:' + 'a'.repeat(64)) as never }
    const clip = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file', attachment }] })
    await invokeSummarize({ messages: [clip] }, chatAgent)
    expect(captured[2]!.messages[0]!.content).toEqual([
      { type: 'text', text: '[File "clip.mov" (1024 bytes, video/quicktime, sha256:aaaaaaaa)]' },
    ])
    expect(clip.content[0]!.type).toBe('file')

    // 3. MAX_TOKENS throws fail-closed with code === 'MAX_TOKENS'
    nextStreamMode = 'max-tokens'
    await expect(invokeSummarize({ messages: prefixMessages }, taskAgent)).rejects.toMatchObject({
      code: 'MAX_TOKENS',
    })

    // 4. Image output throws UNSUPPORTED_CONTENT
    nextStreamMode = 'image'
    await expect(invokeSummarize({ messages: prefixMessages }, taskAgent)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
    })

    // 5. Tool-call finish or tool-call output blocks MUST be rejected so transitional text cannot overwrite history
    nextStreamMode = 'tool-calls'
    await expect(invokeSummarize({ messages: prefixMessages }, taskAgent)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
    })

    nextStreamMode = 'tool-call-block'
    await expect(invokeSummarize({ messages: prefixMessages }, taskAgent)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
    })

    await ctx.fiber.dispose()
  })
})
