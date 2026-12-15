/**
 * Zero-patch Gemini OpenAI-compatible `extra_content.google.thought_signature`
 * capture & replay hooks for `@earendil-works/pi-ai@^1.10.0`.
 *
 * Replaces the legacy `openai-completions.js` pnpm patch using pi-ai's official
 * `onProviderStreamEvent` and `onPayload` hooks so future `pi-ai` bumps require
 * zero patch maintenance while preventing HTTP 400 errors on Gemini OpenAI-compat
 * gateways/relays during multi-turn tool-call replay.
 *
 * Alignment guarantees:
 * - Streaming capture mirrors `pi-ai`'s `ensureToolCallBlock` slot creation order
 *   (keyed by protocol `tc.index`, then `tc.id`) so out-of-order parallel tool
 *   calls never bind signatures to the wrong block.
 * - Replay binds per assistant turn & per tool-call slot (preserving unsigned
 *   slots and non-matching turns) so reused synthetic tool-call IDs (e.g. `call_0`)
 *   across multiple turns never clobber earlier turns' signatures.
 */

import type { Api, AssistantMessage, Context as PiContext, Model } from '@earendil-works/pi-ai'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Detect legacy OpenRouter/OpenAI JSON-encoded `reasoning_details` stored in
 * `toolCall.thoughtSignature` (matching `pi-ai`'s `decodeLegacyToolCallReasoningDetail`).
 * Those belong to `reasoning_details`, never to `extra_content.google.thought_signature`.
 */
export function isLegacyEncryptedReasoningDetail(signature: string): boolean {
  if (!signature.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(signature)
    return isPlainObject(parsed) && typeof parsed['type'] === 'string' && parsed['type'].length > 0
  } catch {
    return false
  }
}

interface TrackedToolCallSlot {
  streamIndex?: number
  id?: string
  signature?: string
}

export interface GeminiThoughtSignatureTracker {
  /** Observe a raw `ChatCompletionChunk` from `onProviderStreamEvent`. */
  observeChunk(chunk: unknown): void
  /** Attach any captured signatures onto the completed pi-ai `AssistantMessage`. */
  applyToMessage(message: AssistantMessage): AssistantMessage
}

/**
 * Per-stream tracker capturing `choices[0].delta.tool_calls[*].extra_content.google.thought_signature`.
 * Mirrors `pi-ai`'s `ensureToolCallBlock` allocation order (`index`, then `id`) so
 * out-of-order parallel tool calls bind accurately without cross-slot leakage.
 */
export function createGeminiThoughtSignatureTracker(): GeminiThoughtSignatureTracker {
  const slots: TrackedToolCallSlot[] = []
  const slotByStreamIndex = new Map<number, TrackedToolCallSlot>()
  const slotById = new Map<string, TrackedToolCallSlot>()

  return {
    observeChunk(chunk: unknown): void {
      if (!isPlainObject(chunk)) return
      const choices = chunk['choices']
      if (!Array.isArray(choices) || choices.length === 0) return
      const firstChoice = choices[0]
      if (!isPlainObject(firstChoice)) return
      const delta = firstChoice['delta']
      if (!isPlainObject(delta)) return
      const toolCalls = delta['tool_calls']
      if (!Array.isArray(toolCalls)) return

      for (const tc of toolCalls) {
        if (!isPlainObject(tc)) continue
        const streamIndex = typeof tc['index'] === 'number' && Number.isInteger(tc['index']) ? tc['index'] : undefined
        const id = typeof tc['id'] === 'string' && tc['id'].length > 0 ? tc['id'] : undefined

        let slot = streamIndex !== undefined ? slotByStreamIndex.get(streamIndex) : undefined
        if (slot === undefined && id !== undefined) {
          slot = slotById.get(id)
        }
        if (slot === undefined) {
          slot = {
            ...(streamIndex === undefined ? {} : { streamIndex }),
            ...(id === undefined ? {} : { id }),
          }
          slots.push(slot)
          if (streamIndex !== undefined) slotByStreamIndex.set(streamIndex, slot)
          if (id !== undefined) slotById.set(id, slot)
        } else {
          if (streamIndex !== undefined && slot.streamIndex === undefined) {
            slot.streamIndex = streamIndex
            slotByStreamIndex.set(streamIndex, slot)
          }
          if (id !== undefined && slot.id === undefined) {
            slot.id = id
            slotById.set(id, slot)
          } else if (id !== undefined) {
            slotById.set(id, slot)
          }
        }

        const extraContent = tc['extra_content']
        const google = isPlainObject(extraContent) ? extraContent['google'] : undefined
        const sig = isPlainObject(google) ? google['thought_signature'] : undefined
        if (typeof sig === 'string' && sig.length > 0) {
          slot.signature = sig
        }
      }
    },

    applyToMessage(message: AssistantMessage): AssistantMessage {
      if (!slots.some(slot => slot.signature !== undefined)) return message
      let changed = false
      let toolCallOrdinal = 0
      const nextContent = message.content.map(block => {
        if (block.type !== 'toolCall') return block
        const ordinal = toolCallOrdinal
        toolCallOrdinal += 1
        if (block.thoughtSignature !== undefined && block.thoughtSignature.length > 0) return block

        const posSlot = slots[ordinal]
        let matchedSlot: TrackedToolCallSlot | undefined
        if (
          posSlot !== undefined
          && (posSlot.id === undefined || block.id.length === 0 || posSlot.id === block.id)
        ) {
          // Exact arrival-order match (also preserves unsigned slots cleanly!).
          matchedSlot = posSlot
        } else if (block.id.length > 0) {
          matchedSlot = slotById.get(block.id)
        }

        const sig = matchedSlot?.signature
        if (sig === undefined) return block
        changed = true
        return { ...block, thoughtSignature: sig }
      })
      return changed ? { ...message, content: nextContent } : message
    },
  }
}

/** One tool call slot recorded for positional replay inside an assistant turn. */
export interface GeminiToolCallReplayEntry {
  readonly id: string
  readonly name: string
  readonly signature?: string
}

/** Per-assistant-turn replay descriptor preserving exact message & tool-call alignment. */
export interface GeminiAssistantReplayTurn {
  /** Whether this turn belongs to the same `(provider, api, model)` and may replay Gemini signatures. */
  readonly eligible: boolean
  /** Exact ordered tool-call slots emitted by this assistant turn (including unsigned slots). */
  readonly toolCalls: readonly GeminiToolCallReplayEntry[]
}

/** Return true when at least one eligible assistant turn carries a replayable Gemini signature. */
export function hasReplayableGeminiSignatures(turns: readonly GeminiAssistantReplayTurn[]): boolean {
  return turns.some(turn => turn.eligible && turn.toolCalls.some(tc => tc.signature !== undefined))
}

/**
 * Collect per-turn, per-slot replayable Gemini `thought_signature` values from assistant history.
 * Preserves unsigned slots and ineligible cross-model turns so assistant-message alignment with
 * `pi-ai`'s `convertMessages()` remains 1:1 even when synthetic IDs (`call_0`) repeat across turns.
 */
export function collectGeminiReplaySignatures(
  context: PiContext,
  model: Pick<Model<Api>, 'api' | 'provider' | 'id'>,
): readonly GeminiAssistantReplayTurn[] {
  const turns: GeminiAssistantReplayTurn[] = []
  if (model.api !== 'openai-completions') return turns

  for (const msg of context.messages) {
    if (msg.role !== 'assistant') continue
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') continue
    const toolCalls = msg.content.filter(block => block.type === 'toolCall')
    if (toolCalls.length === 0) continue

    const eligible = msg.provider === model.provider && msg.api === model.api && msg.model === model.id
    turns.push({
      eligible,
      toolCalls: toolCalls.map(block => {
        const sig = eligible ? block.thoughtSignature : undefined
        const validSig = typeof sig === 'string' && sig.length > 0 && !isLegacyEncryptedReasoningDetail(sig)
          ? sig
          : undefined
        return {
          id: block.id,
          name: block.name,
          ...(validSig === undefined ? {} : { signature: validSig }),
        }
      }),
    })
  }
  return turns
}

/**
 * Inject `extra_content: { google: { thought_signature } }` onto matching assistant function
 * tool calls inside an `openai-completions` request payload, strictly bound by assistant-turn
 * and tool-call slot order. Returns `undefined` when nothing changes.
 */
export function injectGeminiReplaySignatures(
  payload: unknown,
  replayTurns: readonly GeminiAssistantReplayTurn[],
): unknown | undefined {
  if (!hasReplayableGeminiSignatures(replayTurns) || !isPlainObject(payload)) return undefined
  const rawMessages = payload['messages']
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return undefined

  let changed = false
  let turnIndex = 0
  const nextMessages = rawMessages.map(rawMsg => {
    if (!isPlainObject(rawMsg) || rawMsg['role'] !== 'assistant') return rawMsg
    const rawToolCalls = rawMsg['tool_calls']
    if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return rawMsg

    const turn = replayTurns[turnIndex]
    turnIndex += 1
    if (turn === undefined || !turn.eligible) return rawMsg

    let msgChanged = false
    const nextToolCalls = rawToolCalls.map((rawTc, tcIdx) => {
      if (!isPlainObject(rawTc) || rawTc['type'] !== 'function') return rawTc
      const id = rawTc['id']
      if (typeof id !== 'string') return rawTc
      const entry = turn.toolCalls[tcIdx]
      if (entry === undefined || entry.signature === undefined) return rawTc
      if (entry.id !== id) return rawTc
      const fn = isPlainObject(rawTc['function']) ? rawTc['function'] : undefined
      if (typeof fn?.['name'] === 'string' && fn['name'] !== entry.name) return rawTc

      const existingExtra = isPlainObject(rawTc['extra_content']) ? rawTc['extra_content'] : undefined
      const existingGoogle = existingExtra && isPlainObject(existingExtra['google']) ? existingExtra['google'] : undefined
      if (typeof existingGoogle?.['thought_signature'] === 'string' && existingGoogle['thought_signature'].length > 0) {
        return rawTc
      }
      msgChanged = true
      return {
        ...rawTc,
        extra_content: {
          ...(existingExtra ?? {}),
          google: {
            ...(existingGoogle ?? {}),
            thought_signature: entry.signature,
          },
        },
      }
    })
    if (!msgChanged) return rawMsg
    changed = true
    return { ...rawMsg, tool_calls: nextToolCalls }
  })

  return changed ? { ...payload, messages: nextMessages } : undefined
}
