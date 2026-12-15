import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AssistantMessage as HarnessAssistantMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, AssistantMessageEvent, Context as PiContext } from '@earendil-works/pi-ai'
import {
  collectGeminiReplaySignatures,
  createGeminiThoughtSignatureTracker,
  hasReplayableGeminiSignatures,
  injectGeminiReplaySignatures,
  isLegacyEncryptedReasoningDetail,
} from '../src/gemini-openai-compat.js'
import { toPiAssistant } from '../src/replay.js'
import { toStreamChunks } from '../src/stream.js'

const ZERO_USAGE = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

describe('Gemini OpenAI-compat thought_signature hooks (zero-patch)', () => {
  it('detects legacy OpenRouter JSON-encoded reasoning_details vs opaque Gemini signatures', () => {
    expect(isLegacyEncryptedReasoningDetail(JSON.stringify({ type: 'reasoning.encrypted', data: 'abc' }))).toBe(true)
    expect(isLegacyEncryptedReasoningDetail('ErUBCkYICBgCIkA1234567890abcdef==')).toBe(false)
    expect(isLegacyEncryptedReasoningDetail('{not-json')).toBe(false)
    expect(isLegacyEncryptedReasoningDetail('{}')).toBe(false)
  })

  it('captures thought_signature across split streaming chunks and attaches to final message', () => {
    const tracker = createGeminiThoughtSignatureTracker()

    // Chunk 1: id arrives for index 0; signature arrives for index 1 before its id
    tracker.observeChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_alpha', type: 'function', function: { name: 'search', arguments: '{"q":' } },
              {
                index: 1,
                type: 'function',
                extra_content: { google: { thought_signature: 'sig_beta_early' } },
                function: { name: 'fetch', arguments: '{}' },
              },
            ],
          },
        },
      ],
    })

    // Chunk 2: signature arrives for index 0 without repeating id; id arrives for index 1
    tracker.observeChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                extra_content: { google: { thought_signature: 'sig_alpha_late' } },
                function: { arguments: '"cats"}' },
              },
              { index: 1, id: 'call_beta' },
            ],
          },
        },
      ],
    })

    const rawMessage: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'gemini-relay',
      model: 'gemini-3-pro',
      usage: ZERO_USAGE,
      stopReason: 'toolUse',
      timestamp: 0,
      content: [
        { type: 'toolCall', id: 'call_alpha', name: 'search', arguments: { q: 'cats' } },
        { type: 'toolCall', id: 'call_beta', name: 'fetch', arguments: {} },
        { type: 'toolCall', id: 'call_existing', name: 'keep', arguments: {}, thoughtSignature: 'already_present' },
      ],
    }

    const enriched = tracker.applyToMessage(rawMessage)
    const toolCalls = enriched.content.filter(b => b.type === 'toolCall')
    expect(toolCalls[0]?.thoughtSignature).toBe('sig_alpha_late')
    expect(toolCalls[1]?.thoughtSignature).toBe('sig_beta_early')
    expect(toolCalls[2]?.thoughtSignature).toBe('already_present')
  })

  it('roundtrips thought_signature through stream -> ReplayEnvelope v2 -> replay -> onPayload injection', async () => {
    const tracker = createGeminiThoughtSignatureTracker()
    tracker.observeChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_gem_1',
                type: 'function',
                extra_content: { google: { thought_signature: 'gem_opaque_sig_xyz' } },
                function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
              },
            ],
          },
        },
      ],
    })

    const finalMsg: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'gemini-relay',
      model: 'gemini-3-pro',
      usage: ZERO_USAGE,
      stopReason: 'toolUse',
      timestamp: 0,
      content: [{ type: 'toolCall', id: 'call_gem_1', name: 'read_file', arguments: { path: 'a.ts' } }],
    }

    async function* fakeEvents(): AsyncGenerator<AssistantMessageEvent> {
      yield { type: 'start', partial: finalMsg }
      yield { type: 'toolcall_start', contentIndex: 0, partial: finalMsg }
      yield { type: 'toolcall_end', contentIndex: 0, toolCall: finalMsg.content[0] as Extract<AssistantMessage['content'][number], { type: 'toolCall' }>, partial: finalMsg }
      yield { type: 'done', reason: 'toolUse', message: finalMsg }
    }

    const chunks = []
    for await (const chunk of toStreamChunks(
      fakeEvents(),
      128_000,
      undefined,
      'gemini-3-pro',
      undefined,
      msg => tracker.applyToMessage(msg),
    )) {
      chunks.push(chunk)
    }

    const finish = chunks.find(c => c.type === 'finish')
    expect(finish?.type).toBe('finish')
    expect(finish?.type === 'finish' ? finish.replayState : undefined).toBeDefined()

    // Reconstruct durable Harness assistant message into pi-ai history
    const durableAssistant: HarnessAssistantMessage = {
      id: brandString<MessageId>('msg_1'),
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          id: brandString<ToolCallId>('call_gem_1'),
          name: 'read_file',
          arguments: JSON.stringify({ path: 'a.ts' }),
        },
      ],
      source: {
        kind: 'model',
        provider: 'gemini-relay',
        model: 'gemini-3-pro',
        replayState: finish?.type === 'finish' ? finish.replayState : undefined,
      },
    }

    const reconstructed = toPiAssistant(durableAssistant)
    expect(reconstructed.api).toBe('openai-completions')
    const replayedTool = reconstructed.content[0]
    expect(replayedTool?.type === 'toolCall' ? replayedTool.thoughtSignature : undefined).toBe('gem_opaque_sig_xyz')

    // Collect replay signatures for same-model request & inject into outgoing payload
    const piContext: PiContext = {
      messages: [
        reconstructed,
        // Cross-model history must be ignored
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'gemini-relay',
          model: 'other-model',
          usage: ZERO_USAGE,
          stopReason: 'toolUse',
          timestamp: 0,
          content: [{ type: 'toolCall', id: 'call_other', name: 'noop', arguments: {}, thoughtSignature: 'cross_model_sig' }],
        },
        // Legacy OpenRouter JSON reasoning_details must be ignored
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'gemini-relay',
          model: 'gemini-3-pro',
          usage: ZERO_USAGE,
          stopReason: 'toolUse',
          timestamp: 0,
          content: [
            {
              type: 'toolCall',
              id: 'call_legacy',
              name: 'noop',
              arguments: {},
              thoughtSignature: JSON.stringify({ type: 'reasoning.encrypted', data: 'blob' }),
            },
          ],
        },
      ],
    }

    const turns = collectGeminiReplaySignatures(piContext, {
      api: 'openai-completions',
      provider: 'gemini-relay',
      id: 'gemini-3-pro',
    })
    expect(hasReplayableGeminiSignatures(turns)).toBe(true)
    expect(turns).toHaveLength(3)
    expect(turns[0]).toEqual({
      eligible: true,
      toolCalls: [{ id: 'call_gem_1', name: 'read_file', signature: 'gem_opaque_sig_xyz' }],
    })
    expect(turns[1]?.eligible).toBe(false)
    expect(turns[2]?.toolCalls[0]?.signature).toBeUndefined()

    const outgoingPayload = {
      model: 'gemini-3-pro',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_gem_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_other', type: 'function', function: { name: 'noop', arguments: '{}' } }],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_legacy', type: 'function', function: { name: 'noop', arguments: '{}' } }],
        },
      ],
    }

    const patched = injectGeminiReplaySignatures(outgoingPayload, turns) as typeof outgoingPayload & {
      messages: Array<{ tool_calls: Array<{ id: string; extra_content?: { google?: { thought_signature?: string } } }> }>
    }
    expect(patched).toBeDefined()
    expect(patched.messages[0]?.tool_calls[0]?.extra_content?.google?.thought_signature).toBe('gem_opaque_sig_xyz')
    expect(patched.messages[1]?.tool_calls[0]?.extra_content).toBeUndefined()
    expect(patched.messages[2]?.tool_calls[0]?.extra_content).toBeUndefined()

    // Re-running on already-injected payload returns undefined (no redundant clone)
    expect(injectGeminiReplaySignatures(patched, turns)).toBeUndefined()
  })

  it('Codex #8a: binds per assistant turn when synthetic tool-call IDs (call_0) repeat across turns', () => {
    const context: PiContext = {
      messages: [
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'gemini-relay',
          model: 'gemini-3-pro',
          usage: ZERO_USAGE,
          stopReason: 'toolUse',
          timestamp: 0,
          content: [{ type: 'toolCall', id: 'call_0', name: 'search', arguments: { q: 'one' }, thoughtSignature: 'sig_turn_1' }],
        },
        {
          role: 'toolResult',
          toolCallId: 'call_0',
          toolName: 'search',
          content: [{ type: 'text', text: 'res1' }],
          isError: false,
          timestamp: 0,
        },
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'gemini-relay',
          model: 'gemini-3-pro',
          usage: ZERO_USAGE,
          stopReason: 'toolUse',
          timestamp: 0,
          content: [{ type: 'toolCall', id: 'call_0', name: 'search', arguments: { q: 'two' }, thoughtSignature: 'sig_turn_2' }],
        },
      ],
    }

    const turns = collectGeminiReplaySignatures(context, {
      api: 'openai-completions',
      provider: 'gemini-relay',
      id: 'gemini-3-pro',
    })
    const payload = {
      model: 'gemini-3-pro',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'search', arguments: '{"q":"one"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_0', content: 'res1' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'search', arguments: '{"q":"two"}' } }],
        },
      ],
    }

    const patched = injectGeminiReplaySignatures(payload, turns) as {
      messages: Array<{ role: string; tool_calls?: Array<{ extra_content?: { google?: { thought_signature?: string } } }> }>
    }
    expect(patched.messages[0]?.tool_calls?.[0]?.extra_content?.google?.thought_signature).toBe('sig_turn_1')
    expect(patched.messages[2]?.tool_calls?.[0]?.extra_content?.google?.thought_signature).toBe('sig_turn_2')
  })

  it('Codex #8b: out-of-order parallel tool calls (index 1 unsigned before index 0 signed) never leak signature across slots', () => {
    const tracker = createGeminiThoughtSignatureTracker()
    // Chunk 1: index 1 arrives FIRST with NO thought_signature
    tracker.observeChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 1, id: 'call_second', type: 'function', function: { name: 'tool_b', arguments: '{}' } },
            ],
          },
        },
      ],
    })
    // Chunk 2: index 0 arrives SECOND WITH thought_signature
    tracker.observeChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_first',
                type: 'function',
                extra_content: { google: { thought_signature: 'sig_only_for_index_0' } },
                function: { name: 'tool_a', arguments: '{}' },
              },
            ],
          },
        },
      ],
    })

    // pi-ai builds message.content in first-seen arrival order: [call_second (index 1), call_first (index 0)]
    const rawMsg: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'gemini-relay',
      model: 'gemini-3-pro',
      usage: ZERO_USAGE,
      stopReason: 'toolUse',
      timestamp: 0,
      content: [
        { type: 'toolCall', id: 'call_second', name: 'tool_b', arguments: {} },
        { type: 'toolCall', id: 'call_first', name: 'tool_a', arguments: {} },
      ],
    }

    const enriched = tracker.applyToMessage(rawMsg)
    const calls = enriched.content.filter(b => b.type === 'toolCall')
    expect(calls[0]?.id).toBe('call_second')
    expect(calls[0]?.thoughtSignature).toBeUndefined()
    expect(calls[1]?.id).toBe('call_first')
    expect(calls[1]?.thoughtSignature).toBe('sig_only_for_index_0')
  })
})
