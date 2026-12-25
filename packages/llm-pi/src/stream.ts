/**
 * pi-ai assistant event translation into the Harness streaming protocol.
 *
 * pi-ai tool-call arguments are parsed objects while the Harness keeps their
 * raw JSON representation. pi-ai also reports failures as terminal stream
 * events, which this module maps into Harness finish chunks.
 *
 * Upgraded for `@earendil-works/pi-ai@^1.10.0`:
 * - Maps `Usage.reasoning` to `TokenUsage.reasoningTokens` when reported.
 * - Supports optional `enrichFinalMessage` hook (used for zero-patch Gemini
 *   OpenAI-compat `thought_signature` attachment before durable replay encoding).
 *
 * @module @apsis-ai/llm-pi/stream
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmError,
  QUOTA_EXCEEDED_CODE,
} from '@deepseek-ai/dsh-llm'
import type {
  BuiltinLlmFailureCode,
  FinishReason,
  LlmFailure,
  ProviderRequestId,
  StreamChunk,
  TokenUsage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import type { AssistantMessage, AssistantMessageEvent, ProviderResponse, Usage as PiUsage } from '@earendil-works/pi-ai'
import { toPiReplayState } from './replay.js'

/**
 * Map pi-ai usage (reasoning is reported as a subset of `output` in `pi-ai@^1.10.0`).
 */
export function mapUsage(usage: PiUsage): TokenUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    ...(usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {}),
    ...(usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}),
    ...(usage.reasoning !== undefined && usage.reasoning > 0 ? { reasoningTokens: usage.reasoning } : {}),
  }
}

const LEADING_HTTP_STATUS = /^[45]\d\d\b/

function transportCode(message: string): Extract<BuiltinLlmFailureCode, 'TIMEOUT' | 'TRANSPORT'> | undefined {
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT'
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT'
  if (
    /\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    || /\bterminated\b|premature close/i.test(message)
  ) {
    return 'TRANSPORT'
  }
  return undefined
}

function classifyPiAiError(message: string, status?: number, rawStopReason?: string): BuiltinLlmFailureCode {
  // Not every protocol leads its text with the status: `openai-responses`
  // renders `<provider> API error (<status>): <body>` and Gemini renders the
  // JSON body alone, so a reported status replaces the scan of quoted bodies.
  const statusSource = status === undefined ? LEADING_HTTP_STATUS.exec(message)?.[0] ?? message : String(status)
  if (/\b(?:401|403)\b/.test(statusSource)) return 'AUTH'
  if (isQuotaExceededError(message)) return QUOTA_EXCEEDED_CODE
  if (/\b429\b/.test(statusSource) || /rate.?limit/i.test(message)) return 'RATE_LIMIT'
  // A rejected request body (gateway or provider size cap): resending the
  // same request cannot succeed, so it is invalid, not transient.
  if (
    /\b413\b/.test(statusSource)
    || /failed to buffer the request body:\s*length limit exceeded|payload too large|request body too large/i.test(message)
  ) {
    return 'INVALID_REQUEST'
  }
  if (/\b400\b/.test(statusSource) || /invalid.?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(statusSource)) return 'SERVER'
  // pi-ai renders this gateway wording with or without its error code, depending on the stream event that carried it.
  if (status === undefined && /upstream.?sse.?stream.?failed/i.test(message)) return 'TRANSPORT'
  // Gemini ends a generation with this stop for a transient failure on its side, which pi-ai
  // retries. `MALFORMED_FUNCTION_CALL` reports invalid model output and keeps `PI_AI_ERROR`.
  if (status === undefined && rawStopReason === 'MALFORMED_RESPONSE') return 'SERVER'
  // pi-ai gives the same Gemini stop this wording when OpenRouter relays it as a completed turn without visible output.
  if (status === undefined && /returned an empty response/i.test(message)) return EMPTY_RESPONSE_CODE
  if (status === undefined && /^Throttling error:/i.test(message)) return 'RATE_LIMIT'
  return transportCode(message) ?? 'PI_AI_ERROR'
}

/**
 * The error response that failed the call, when the last reported response is one.
 * A resend that fails without any response leaves an earlier status as the last one
 * reported, so a transport/timeout wording that does not name that status wins.
 */
function failedResponse(message: string, response: ProviderResponse | undefined): ProviderResponse | undefined {
  if (response === undefined || !(response.status >= 400)) return undefined
  if (transportCode(message) !== undefined && !new RegExp(`\\b${String(response.status)}\\b`).test(message)) return undefined
  return response
}

/**
 * Read the provider-requested retry delay: `retry-after-ms` in ms, then `retry-after` in seconds or HTTP date.
 */
function retryAfterMs(headers: Readonly<Record<string, string>>): number | undefined {
  const milliseconds = Number.parseFloat(headers['retry-after-ms'] ?? '')
  if (Number.isFinite(milliseconds)) return milliseconds > 0 ? milliseconds : undefined
  const retryAfter = headers['retry-after']
  if (retryAfter === undefined) return undefined
  const seconds = Number.parseFloat(retryAfter)
  const delay = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000
  return Number.isFinite(delay) && delay > 0 ? delay : undefined
}

function responseFacts(
  message: string,
  response: ProviderResponse | undefined,
): Pick<LlmFailure, 'status' | 'providerRetryAfterMs' | 'requestId'> {
  if (response === undefined) return {}
  const failed = failedResponse(message, response)
  // An error response the text contradicts belongs to an earlier request of this call.
  if (failed === undefined && response.status >= 400) return {}
  const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]))
  // Anthropic names the request `request-id`, OpenAI-compatible endpoints `x-request-id`, Bedrock `x-amzn-requestid`.
  const requestId = headers['request-id'] ?? headers['x-request-id'] ?? headers['x-amzn-requestid']
  const delay = failed === undefined ? undefined : retryAfterMs(headers)
  return {
    ...(failed === undefined ? {} : { status: failed.status }),
    ...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
    ...(requestId === undefined || requestId.length === 0 ? {} : { requestId: brandString<ProviderRequestId>(requestId) }),
  }
}

/** Map a terminal pi-ai event to the harness finish reason. */
export function mapStopReason(
  message: AssistantMessage,
  contextWindow?: number,
  response?: ProviderResponse,
): FinishReason {
  const piAiOverflow = isContextOverflow(message, contextWindow)
  const harnessOverflow = message.stopReason === 'error'
    && message.errorMessage !== undefined
    && isContextWindowExceededError(message.errorMessage)
  if (piAiOverflow || harnessOverflow) {
    return {
      kind: 'error',
      failure: {
        message: message.errorMessage ?? `pi-ai detected context overflow for model "${message.model}"`,
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
        ...(message.errorMessage === undefined ? {} : responseFacts(message.errorMessage, response)),
      },
    }
  }

  switch (message.stopReason) {
    case 'stop':
      if (message.content.length === 0) {
        return {
          kind: 'error',
          failure: {
            message: `model "${message.model}" returned a completed response with no content`,
            code: EMPTY_RESPONSE_CODE,
          },
        }
      }
      return { kind: 'stop' }
    case 'length':
      return { kind: 'max-tokens' }
    case 'toolUse':
      return { kind: 'tool-calls' }
    case 'pending':
      return {
        kind: 'error',
        failure: {
          message: `pi-ai stream for model "${message.model}" ended pending`,
          code: 'PI_AI_ERROR' satisfies BuiltinLlmFailureCode,
        },
      }
    case 'deferred':
      return {
        kind: 'error',
        failure: {
          message: `pi-ai deferred response for model "${message.model}" is not supported`,
          code: 'PI_AI_ERROR' satisfies BuiltinLlmFailureCode,
        },
      }
    case 'aborted':
      return {
        kind: 'aborted',
        failure: {
          message: message.errorMessage ?? 'pi-ai stream aborted',
          code: 'ABORTED' satisfies BuiltinLlmFailureCode,
        },
      }
    case 'error': {
      const text = message.errorMessage ?? 'pi-ai stream error'
      return {
        kind: 'error',
        failure: {
          message: text,
          code: classifyPiAiError(text, failedResponse(text, response)?.status, message.rawStopReason),
          ...responseFacts(text, response),
        },
      }
    }
  }
}

/**
 * Translate the pi-ai event stream into StreamChunks.
 */
export async function* toStreamChunks(
  events: AsyncIterable<AssistantMessageEvent>,
  contextWindow?: number,
  callerSignal?: AbortSignal,
  requestedModel?: string,
  prefixDigest?: string,
  enrichFinalMessage?: (message: AssistantMessage) => AssistantMessage,
  lastResponse?: () => ProviderResponse | undefined,
): AsyncGenerator<StreamChunk> {
  const toolIds = new Map<number, { id: string; name: string }>()
  let argumentsError: string | undefined

  for await (const event of events) {
    switch (event.type) {
      case 'start':
        break
      case 'text_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }
        break
      case 'text_delta':
        yield { type: 'text-delta', index: event.contentIndex, text: event.delta }
        break
      case 'text_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }
        break
      case 'thinking_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'reasoning' }
        break
      case 'thinking_delta':
        yield { type: 'reasoning-delta', index: event.contentIndex, text: event.delta }
        break
      case 'thinking_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'reasoning', text: event.content } }
        break
      case 'toolcall_start': {
        const partial = event.partial.content[event.contentIndex]
        const id = partial?.type === 'toolCall' ? partial.id : ''
        const name = partial?.type === 'toolCall' ? partial.name : ''
        toolIds.set(event.contentIndex, { id, name })
        yield { type: 'block-start', index: event.contentIndex, blockType: 'tool-call' }
        break
      }
      case 'toolcall_delta': {
        const partial = event.partial.content[event.contentIndex]
        const prev = toolIds.get(event.contentIndex)
        const id = (partial?.type === 'toolCall' && partial.id.length > 0 ? partial.id : prev?.id) ?? ''
        const name = (partial?.type === 'toolCall' && partial.name.length > 0 ? partial.name : prev?.name) ?? ''
        if (id !== prev?.id || name !== prev?.name) {
          toolIds.set(event.contentIndex, { id, name })
        }
        yield {
          type: 'tool-call-delta',
          index: event.contentIndex,
          id: brandString<ToolCallId>(id),
          ...(name.length > 0 ? { name } : {}),
          argumentsDelta: event.delta,
        }
        break
      }
      case 'toolcall_end':
        if (event.toolCall.argumentsError !== undefined) {
          argumentsError ??= `Tool call "${event.toolCall.name}": ${event.toolCall.argumentsError}`
          break
        }
        yield {
          type: 'block-end',
          index: event.contentIndex,
          block: {
            type: 'tool-call',
            id: brandString<ToolCallId>(event.toolCall.id),
            name: event.toolCall.name,
            arguments: JSON.stringify(event.toolCall.arguments),
          },
        }
        break
      case 'done': {
        const finalMessage = enrichFinalMessage ? enrichFinalMessage(event.message) : event.message
        yield { type: 'usage', usage: mapUsage(finalMessage.usage) }
        if (argumentsError !== undefined && finalMessage.stopReason !== 'length') {
          throw new LlmError(argumentsError, 'INVALID_TOOL_ARGUMENTS')
        }
        yield {
          type: 'finish',
          reason: mapStopReason(finalMessage, contextWindow),
          replayState: toPiReplayState(finalMessage, requestedModel, prefixDigest),
        }
        return
      }
      case 'error':
        yield { type: 'usage', usage: mapUsage(event.error.usage) }
        yield {
          type: 'finish',
          reason: mapStopReason(
            callerSignal?.aborted ? { ...event.error, stopReason: 'aborted' } : event.error,
            contextWindow,
            lastResponse?.(),
          ),
        }
        return
    }
  }
  throw new LlmError('pi-ai event stream ended without done/error', 'STREAM_CLOSED')
}
