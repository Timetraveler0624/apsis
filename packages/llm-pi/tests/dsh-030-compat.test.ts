import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, type ImageBlock } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, AssistantMessageEvent, ProviderResponse } from '@earendil-works/pi-ai'
import { PiAiAdapter, type PiAiAuthInjection } from '../src/adapter.js'
import { resolveProfiles, type PiAiProviderProfile } from '../src/config.js'
import { requestImageTarget } from '../src/context.js'
import { resolveImageRequestBudget } from '../src/image-policy.js'
import { mapStopReason, toStreamChunks } from '../src/stream.js'

const noopAuth = {
  credentials: {
    read: async () => undefined,
    modify: async () => undefined,
    delete: async () => {},
    list: async () => [],
  },
  authContext: {
    env: async () => undefined,
    fileExists: async () => false,
  },
} satisfies PiAiAuthInjection

const sampleRef = {
  attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  width: 2400,
  height: 1200,
  bytes: 900_000,
  name: 'shot.png',
} satisfies ImageAttachmentRef

function makeBaseAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'openai',
    model: 'gpt-4o',
    usage: {
      input: 100,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    timestamp: 0,
    ...overrides,
  }
}

describe('@apsis-ai/llm-pi DSH 0.3.0-rc.5 compatibility', () => {
  it('computes per-image hard cap & dimensions via resolveImageRequestBudget and requestImageTarget', () => {
    const profiles = resolveProfiles({
      custom: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        models: [{ id: 'vision-1', input: ['text', 'image'] }],
      },
    })
    const profile = profiles.get('custom')!
    expect(profile.requestImageBudgetCount).toBe(20)
    expect(profile.maxImageBytes).toBeUndefined()

    // Default allocation: floor(20 MiB / 20 / 4) * 3 = 786432 (0.75 MiB), smaller than 1 MiB fallback.
    const defaultBudget = resolveImageRequestBudget({ inputLimits: undefined }, profile)
    expect(defaultBudget.maxImageBytes).toBe(786_432)
    expect(defaultBudget.maxWidth).toBeUndefined()
    expect(defaultBudget.maxHeight).toBeUndefined()

    // Model catalog resize limits smaller than allocation win and propagate maxWidth/maxHeight.
    const catalogBudget = resolveImageRequestBudget(
      { inputLimits: { images: { resize: { maxWidth: 1600, maxHeight: 1000, maxBytes: 400_000 } } } },
      profile,
    )
    expect(catalogBudget.maxImageBytes).toBe(300_000)
    expect(catalogBudget.maxWidth).toBe(1600)
    expect(catalogBudget.maxHeight).toBe(1000)

    const target = requestImageTarget(sampleRef, catalogBudget)
    expect(target.maxImageBytes).toBe(300_000)
    expect(target.imageTargetBytes).toBe(300_000)
    expect(target.width).toBeLessThanOrEqual(1600)
    expect(target.height).toBeLessThanOrEqual(1000)

    // Explicit requestImageMaxDimension & requestImageMaxBytes override catalog values.
    const overridden = resolveProfiles({
      custom: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        maxRequestImageBytes: 32 * 1024 * 1024,
        requestImageBudgetCount: 20,
        requestImageMaxDimension: 1024,
        requestImageMaxBytes: 1_048_576,
        models: [{ id: 'vision-1', input: ['text', 'image'] }],
      },
    }).get('custom')!
    const customBudget = resolveImageRequestBudget(
      { inputLimits: { images: { resize: { maxWidth: 4096, maxHeight: 4096, maxBytes: 200_000 } } } },
      overridden,
    )
    expect(customBudget.maxWidth).toBe(1024)
    expect(customBudget.maxHeight).toBe(1024)
    expect(customBudget.maxImageBytes).toBe(1_048_576)
  })

  it('rejects internal/unsupported image fields and impossible budget divisors', () => {
    expect(() => resolveProfiles({
      custom: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        models: [{ id: 'm1' }],
        imageTargetBytes: 1024,
      } as unknown as PiAiProviderProfile,
    })).toThrow(/imageTargetBytes is not configurable/)

    expect(() => resolveProfiles({
      custom: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        models: [{ id: 'm1' }],
        maxImageBytes: 1024,
      } as unknown as PiAiProviderProfile,
    })).toThrow(/must use requestImageMaxBytes/)

    expect(() => resolveProfiles({
      custom: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        models: [{ id: 'm1' }],
        maxRequestImageBytes: 12,
        requestImageBudgetCount: 4,
      },
    })).toThrow(/four base64 bytes per requestImageBudgetCount/)
  })

  it('accepts all six new DSH 0.3.0 compat switches on their supported protocols', () => {
    const resolved = resolveProfiles({
      oai: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        compat: {
          requiresNonNullAssistantContent: true,
          requiresToolsWithToolHistory: true,
          promptCacheKeyMode: 'disabled',
        },
        models: [{ id: 'm-oai' }],
      },
      anth: {
        api: 'anthropic-messages',
        baseURL: 'https://example.test/v1',
        compat: {
          supportsMessageThreads: false,
          supportsMidConvoSystemMessages: true,
          supportsMidConvoToolChanges: true,
        },
        models: [{ id: 'm-anth' }],
      },
    })
    expect(resolved.get('oai')?.compat?.promptCacheKeyMode).toBe('disabled')
    expect(resolved.get('oai')?.compat?.requiresNonNullAssistantContent).toBe(true)
    expect(resolved.get('oai')?.compat?.requiresToolsWithToolHistory).toBe(true)
    expect(resolved.get('anth')?.compat?.supportsMessageThreads).toBe(false)
    expect(resolved.get('anth')?.compat?.supportsMidConvoSystemMessages).toBe(true)
    expect(resolved.get('anth')?.compat?.supportsMidConvoToolChanges).toBe(true)
  })

  it('implements imageRequestPricing and impliedReasoningLevel on PiAiAdapter', async () => {
    const profiles = resolveProfiles({
      custom: {
        api: 'openai-completions',
        baseURL: 'https://example.test/v1',
        models: [
          {
            id: 'vision-reasoner',
            input: ['text', 'image'],
            reasoningEfforts: { off: null, low: 'low', high: 'high' },
          },
          { id: 'text-only', input: ['text'] },
        ],
      },
    })
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: async () => 'sk-test',
      auth: noopAuth,
    })

    // impliedReasoningLevel reports 'off' when profile.reasoning is unset and model supports 'off'.
    const info = await adapter.resolveModel('custom', 'vision-reasoner')
    expect(info.reasoning?.defaultEffort).toBe('off')

    expect(adapter.imageRequestPricing('custom', 'nonexistent')).toBeUndefined()

    const liveImageBlock = {
      type: 'image',
      attachment: sampleRef,
    } satisfies ImageBlock
    const offloadedImageBlock = {
      type: 'image',
      attachment: sampleRef,
      offloaded: true,
    } satisfies ImageBlock

    const textPricing = adapter.imageRequestPricing('custom', 'text-only')
    expect(textPricing).toBeDefined()
    const textBlocks = [liveImageBlock] satisfies readonly ImageBlock[]
    const textPrices = textPricing!.priceImages(textBlocks)
    expect(textPrices[0]?.visualTokens).toBe(0)
    expect(textPrices[0]?.text).toContain('text only')
    expect(textPrices[0]?.text).toContain('sha256:aaaaaaaa')

    const visionPricing = adapter.imageRequestPricing('custom', 'vision-reasoner')
    expect(visionPricing).toBeDefined()
    const visionBlocks = [liveImageBlock, offloadedImageBlock] satisfies readonly ImageBlock[]
    const visionPrices = visionPricing!.priceImages(visionBlocks)
    expect(visionPrices[0]?.visualTokens).toBeGreaterThan(0)
    expect(visionPrices[0]?.text).toContain('sha256:aaaaaaaa')
    expect(visionPrices[1]?.visualTokens).toBe(0)
    expect(visionPrices[1]?.text).toContain('image omitted to fit request image limits')
  })

  it('throws INVALID_TOOL_ARGUMENTS on invalid completed tool arguments and extracts response facts on errors', async () => {
    const doneMsg = makeBaseAssistant({
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: {}, argumentsError: 'unexpected EOF' }],
    })
    async function* badArgsEvents(): AsyncGenerator<AssistantMessageEvent> {
      yield { type: 'start', partial: doneMsg }
      yield {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: doneMsg.content[0] as Extract<AssistantMessage['content'][number], { type: 'toolCall' }>,
        partial: doneMsg,
      }
      yield { type: 'done', reason: 'toolUse', message: doneMsg }
    }

    let caught: unknown
    try {
      for await (const _chunk of toStreamChunks(badArgsEvents(), 128_000)) {
        // drain
      }
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('INVALID_TOOL_ARGUMENTS')

    // onResponse HTTP status, retry-after-ms, and x-request-id extraction
    const rateLimitedResponse: ProviderResponse = {
      status: 429,
      headers: { 'Retry-After-Ms': '2500', 'X-Request-Id': 'req_abc123' },
    }
    const rateLimited = mapStopReason(
      makeBaseAssistant({ errorMessage: 'Upstream JSON error body without numeric code' }),
      128_000,
      rateLimitedResponse,
    )
    expect(rateLimited.kind).toBe('error')
    if (rateLimited.kind === 'error') {
      expect(rateLimited.failure.code).toBe('RATE_LIMIT')
      expect(rateLimited.failure.status).toBe(429)
      expect(rateLimited.failure.providerRetryAfterMs).toBe(2500)
      expect(rateLimited.failure.requestId).toBe('req_abc123')
    }

    // HTTP 413 mapped to CONTEXT_WINDOW_EXCEEDED via pi-ai isContextOverflow with response facts attached
    const overflow413 = mapStopReason(
      makeBaseAssistant({ errorMessage: '413 Request entity too large' }),
      128_000,
      { status: 413, headers: { 'request-id': 'req_413' } },
    )
    expect(overflow413.kind).toBe('error')
    if (overflow413.kind === 'error') {
      expect(overflow413.failure.code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE)
      expect(overflow413.failure.status).toBe(413)
      expect(overflow413.failure.requestId).toBe('req_413')
    }

    // Transport failure overrides an earlier stale 4xx response that is not mentioned in the error text
    const stale4xxThenDrop = mapStopReason(
      makeBaseAssistant({ errorMessage: 'terminated' }),
      128_000,
      { status: 400, headers: { 'x-request-id': 'stale_req' } },
    )
    expect(stale4xxThenDrop.kind).toBe('error')
    if (stale4xxThenDrop.kind === 'error') {
      expect(stale4xxThenDrop.failure.code).toBe('TRANSPORT')
      expect(stale4xxThenDrop.failure.status).toBeUndefined()
      expect(stale4xxThenDrop.failure.requestId).toBeUndefined()
    }

    // Gemini MALFORMED_RESPONSE rawStopReason -> SERVER (retryable)
    const geminiTransient = mapStopReason(
      makeBaseAssistant({ errorMessage: 'generation stopped', rawStopReason: 'MALFORMED_RESPONSE' }),
      128_000,
    )
    expect(geminiTransient.kind).toBe('error')
    if (geminiTransient.kind === 'error') {
      expect(geminiTransient.failure.code).toBe('SERVER')
    }
  })
})
