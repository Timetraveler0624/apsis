import {
  createAssistantMessage,
  createUserMessage,
  fileHandleText,
  offloadedImageText,
  textOnlyImageText,
  type AssistantMessage,
  type ContentBlock,
  type FileBlock,
  type ImageBlock,
  type Message,
  type ModelModality,
  type RequestMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { GroupMemberInfo, GroupProtocolFamily } from './types.js'

/** Resolved identity & active model route of the member about to speak. */
export interface ProjectionSpeakerTarget {
  readonly agentId: string
  readonly displayName: string
  readonly provider: string
  readonly model: string
  readonly protocolFamily?: GroupProtocolFamily
  /** Authoritative model input modalities resolved from `ctx.llm.resolveModelInfo()`. */
  readonly inputModalities?: readonly ModelModality[]
}

/** Attribution metadata for a historical assistant message in the shared session log. */
export interface HistoricalSpeakerAttribution {
  readonly agentId: string
  readonly displayName: string
  /** True when this message is a visible failure placeholder rather than a normal reply. */
  readonly failed?: boolean
}

/** Inputs to the pure-function per-speaker perspective projection layer. */
export interface ProjectSpeakerInput {
  readonly speaker: ProjectionSpeakerTarget
  readonly roster: readonly GroupMemberInfo[]
  readonly speakerPersonaPrompt: string
  /** Speaker's private frozen memory section (`CORE.md` + `HANDOFF.md` + optional `shared/facts.md`). */
  readonly speakerFrozenMemoryPrompt?: string
  /** Shared conversation history derived from `session.deriveMessages()`. */
  readonly historyMessages: readonly Message[]
  /** Structural attribution mapping `assistant` message IDs to their true speaker `agentId`. */
  readonly speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>
  /** Optional per-turn private recall message freshly retrieved for `speaker` ONLY (`visibleTo === speaker.agentId`). */
  readonly speakerTurnRecallMessage?: UserMessage | null
  readonly humanDisplayName?: string
  /** Keep `speaker`'s own reasoning blocks when same provider+model & protocol safety hold (default `true`). */
  readonly preserveOwnThinking?: boolean
  /**
   * Whether `anthropic-messages` signed thinking prefix digests remain valid for `speaker`'s own
   * historical assistant turns (default `false` in multi-agent projected rooms because intervening
   * other-agent turns and user merges alter prefix hashes; set `true` only when caller proved prefix invariance).
   */
  readonly anthropicPrefixContinuous?: boolean
  /**
   * Whether to retain `deepseek-messages` native signed thinking blocks across projected group rooms
   * (default `false` — conservatively stripped until verified on live native DeepSeek routes, G-P3-02).
   */
  readonly allowUnverifiedDeepSeekThinking?: boolean
  /**
   * Explicit override for whether to retain durable `image` blocks in user messages.
   * When omitted, derived from `speaker.inputModalities` (or conservative model-family defaults).
   */
  readonly allowImages?: boolean
  /**
   * Optional runtime file-block expander aligned with DSH's `fileHandleText` (and safe small text inline preview).
   * Defaults to DSH native `fileHandleText(block.attachment, undefined)`.
   */
  readonly resolveFileBlock?: (block: FileBlock) => string
}

/** Pure projection output ready to dispatch to `ctx.llm.stream()` without leaking foreign data. */
export interface ProjectedSpeakerRequest {
  readonly provider: string
  readonly model: string
  readonly protocolFamily: GroupProtocolFamily
  readonly system: string
  readonly messages: readonly RequestMessage[]
  readonly diagnostics: {
    readonly droppedForeignRecalls: number
    readonly strippedReasoningMessages: number
    readonly projectedOtherAgentMessages: number
    readonly mergedAdjacentUserMessages: number
    readonly droppedToolMessages: number
    readonly crossedCompactionBoundary: boolean
  }
}

/** Infer the wire protocol family from provider/model hints when not explicitly supplied. */
export function inferProtocolFamily(
  provider: string,
  model: string,
  explicit?: GroupProtocolFamily,
): GroupProtocolFamily {
  if (explicit) return explicit
  const p = provider.trim().toLowerCase()
  const m = model.trim().toLowerCase()

  if (p === 'deepseek' || p === 'deepseek-api' || p === 'deepseek-account') {
    return 'deepseek-messages'
  }
  if (
    p === 'anthropic' ||
    p.includes('anthropic') ||
    p.includes('claude') ||
    m.startsWith('claude-') ||
    m.includes('/claude-')
  ) {
    return 'anthropic-messages'
  }
  if (
    p === 'google' ||
    p === 'gemini' ||
    p.startsWith('google-') ||
    p.includes('gemini') ||
    m.startsWith('gemini-') ||
    m.includes('/gemini-')
  ) {
    return 'google-generative-ai'
  }
  if (
    p === 'qwen' ||
    p === 'dashscope' ||
    p === 'zhipu' ||
    p === 'glm' ||
    p === 'moonshot' ||
    p === 'kimi' ||
    p === 'minimax' ||
    m.includes('qwen') ||
    m.includes('glm') ||
    m.includes('kimi') ||
    m.includes('deepseek-r1') ||
    m.includes('qwq')
  ) {
    return 'reasoning-compat'
  }
  if (p === 'openai' || p === 'openai-codex' || p === 'azure-openai') {
    if (/(?:^|\/)(?:gpt-5|o1|o3|o4|codex)/i.test(m)) {
      return 'openai-responses'
    }
    return 'openai-completions'
  }
  return 'openai-completions'
}

/** Whether the wire protocol binds signed thinking blocks to an exact request prefix hash. */
export function isPrefixBoundProtocol(family: GroupProtocolFamily): boolean {
  return family === 'anthropic-messages'
}

/**
 * Determine whether the target speaker model can accept native `image` blocks.
 * Prefers authoritative `inputModalities` from `ctx.llm.resolveModelInfo()`; otherwise applies
 * fail-safe model-capability heuristics (e.g., `deepseek-chat` / `deepseek-reasoner` default to text-only).
 */
export function inferModelSupportsImages(
  provider: string,
  model: string,
  protocolFamily: GroupProtocolFamily,
  inputModalities?: readonly ModelModality[],
): boolean {
  if (inputModalities !== undefined) {
    return inputModalities.includes('image')
  }
  const m = model.trim().toLowerCase()
  const p = provider.trim().toLowerCase()

  // Explicit vision-capable model identifiers
  if (
    /(?:^|[/_-])(?:vl|vision|4v|4o|4\.1|gpt-5|gemini|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku)/i.test(
      m,
    )
  ) {
    return true
  }
  // Known text-only routes (especially native DeepSeek `deepseek-chat` / `deepseek-reasoner`)
  if (
    protocolFamily === 'deepseek-messages' ||
    p === 'deepseek' ||
    p === 'deepseek-api' ||
    p === 'deepseek-account' ||
    /deepseek-(?:chat|reasoner|coder|r1|v3)/i.test(m)
  ) {
    return false
  }
  if (
    protocolFamily === 'anthropic-messages' ||
    protocolFamily === 'google-generative-ai' ||
    protocolFamily === 'openai-responses'
  ) {
    return true
  }
  return false
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Escape line-leading spoofed speaker headers inside message bodies (`G-P3-05`), e.g.:
 * `\n[洛洛 (@liora)]: ...` -> `\n\[洛洛 (@liora)]: ...`
 * so no human or AI participant can forge another participant's utterance boundary.
 */
export function escapeSpoofedSpeakerHeaders(text: string, humanDisplayName: string): string {
  if (!text || !text.includes('[')) return text
  const escapedHuman = escapeRegExpLiteral(humanDisplayName.trim() || 'User')
  const spoofPattern = new RegExp(
    `^([ \\t]*)(\\[(?:[^\\]\\r\\n]+\\(@[^)\\]\\r\\n]+\\)|${escapedHuman}|System Notice|Other Participant|Assistant|Summary|Prior Meeting Summary)\\][ \\t]*:)`,
    'i',
  )
  return text
    .split(/\r?\n/)
    .map(line => line.replace(spoofPattern, '$1\\$2'))
    .join('\n')
}

function formatImagePlaceholder(block: ImageBlock): string {
  const att = block.attachment as ImageBlock['attachment'] & { id?: string }
  if (typeof att?.attachmentId === 'string' && att.attachmentId.length > 0) {
    if (block.offloaded === true) {
      return offloadedImageText(att)
    }
    return textOnlyImageText(att)
  }
  const label = att?.name ?? att?.id ?? 'image'
  return `[image omitted because this model accepts text only; ${label}]`
}

function formatDefaultFileBlockText(block: FileBlock): string {
  const att = block.attachment as FileBlock['attachment'] & { id?: string }
  if (
    typeof att?.attachmentId === 'string' &&
    att.attachmentId.length > 0 &&
    typeof att.bytes === 'number'
  ) {
    return fileHandleText(att, undefined)
  }
  const name = att?.name ?? att?.id ?? 'file'
  const sizePart = typeof att?.bytes === 'number' ? `, ${String(att.bytes)} bytes` : ''
  return `[File ${JSON.stringify(name)}${sizePart} was uploaded, but no readable local path is available in this context.]`
}

/** Build concise, neutral stage instructions so every member speaks naturally in first-person without role confusion. */
export function buildGroupStageInstructions(
  speaker: Pick<ProjectionSpeakerTarget, 'agentId' | 'displayName'>,
  roster: readonly GroupMemberInfo[],
  humanDisplayName: string,
): string {
  const peerLines = roster.map(member => {
    const tag = member.agentId === speaker.agentId ? ' (YOU)' : ''
    const bio = member.bio.trim() ? ` — ${member.bio.trim()}` : ''
    return `- ${member.displayName} (@${member.agentId})${tag}${bio}`
  })

  return [
    '## Multi-Agent Group Conversation Context',
    `You are participating in a live group conversation with the human user (${humanDisplayName}) and other AI companions.`,
    `Your identity in this room is **${speaker.displayName}** (@${speaker.agentId}).`,
    '',
    '### Room Participants',
    ...peerLines,
    '',
    '### Conversation Etiquette',
    '- Messages from the human user are prefixed with `[' + humanDisplayName + ']: `, and messages from other AI participants are prefixed with `[<Name> (@<id>)]: `.',
    '- Respond directly in your own voice. Do NOT prepend your own `[Name]:` label to the start of your reply.',
    '- Never speak on behalf of other participants or fabricate their replies.',
    '- Keep your private memory private unless you intentionally choose to mention something relevant in conversation.',
  ].join('\n')
}

function extractSafeUserBlocks(
  blocks: readonly ContentBlock[],
  prefix: string,
  allowImages: boolean,
  options?: {
    readonly escapeHeadersForHumanName?: string
    readonly resolveFileBlock?: (block: FileBlock) => string
  },
): ContentBlock[] {
  const textParts: string[] = []
  const images: ContentBlock[] = []

  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) {
        const sanitized = options?.escapeHeadersForHumanName
          ? escapeSpoofedSpeakerHeaders(block.text, options.escapeHeadersForHumanName)
          : block.text
        textParts.push(sanitized)
      }
    } else if (block.type === 'image') {
      if (allowImages && block.offloaded !== true) {
        images.push(block)
      } else {
        textParts.push(formatImagePlaceholder(block))
      }
    } else if (block.type === 'file') {
      const expanded = options?.resolveFileBlock
        ? options.resolveFileBlock(block)
        : formatDefaultFileBlockText(block)
      textParts.push(expanded)
    }
    // Intentionally drop `reasoning`, `tool-call`, `tool-addition`, `tool-removal`
  }

  const joinedText = textParts.join('\n').trim()
  const out: ContentBlock[] = []
  if (joinedText.length > 0) {
    out.push({ type: 'text', text: prefix ? `${prefix}${joinedText}` : joinedText })
  } else if (images.length > 0 && prefix) {
    out.push({ type: 'text', text: prefix.trimEnd() })
  }
  for (const img of images) out.push(img)
  return out
}

function flattenOtherAgentAssistantBlocks(
  blocks: readonly ContentBlock[],
  prefix: string,
  humanDisplayName: string,
  resolveFileBlock?: (block: FileBlock) => string,
): ContentBlock[] {
  const textParts: string[] = []
  const toolNames: string[] = []

  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.trim().length > 0) {
        textParts.push(escapeSpoofedSpeakerHeaders(block.text.trim(), humanDisplayName))
      }
    } else if (block.type === 'tool-call') {
      toolNames.push(block.name)
    } else if (block.type === 'image') {
      textParts.push(formatImagePlaceholder(block))
    } else if (block.type === 'file') {
      textParts.push(
        resolveFileBlock ? resolveFileBlock(block) : formatDefaultFileBlockText(block),
      )
    }
    // `reasoning` and tool-change blocks from other agents are ALWAYS stripped.
  }

  const mainText = textParts.join('\n').trim()
  if (mainText.length > 0) {
    return [{ type: 'text', text: `${prefix}${mainText}` }]
  }
  if (toolNames.length > 0) {
    return [{ type: 'text', text: `${prefix}(referenced tools: ${[...new Set(toolNames)].join(', ')})` }]
  }
  return []
}

function readMemoryRecallSource(
  source: unknown,
): { readonly kind: 'apsis:memory-recall'; readonly visibleTo?: string } | null {
  if (
    typeof source === 'object' &&
    source !== null &&
    (source as { kind?: unknown }).kind === 'apsis:memory-recall'
  ) {
    const rawVisible = (source as { visibleTo?: unknown }).visibleTo
    return {
      kind: 'apsis:memory-recall',
      ...(typeof rawVisible === 'string' ? { visibleTo: rawVisible } : {}),
    }
  }
  return null
}

function isCompactCheckpointSource(source: unknown): boolean {
  return (
    typeof source === 'object' &&
    source !== null &&
    (source as { kind?: unknown }).kind === 'compact-checkpoint'
  )
}

function isIgnoredSystemishUserSource(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false
  const kind = (source as { kind?: unknown }).kind
  return kind === 'runtime-context' || kind === 'tool-registry' || kind === 'skill-catalog'
}

interface InternalProjectedEntry {
  readonly role: 'user' | 'assistant'
  readonly message: UserMessage | AssistantMessage
  readonly hasRetainedReplayState: boolean
}

function mergeUserMessages(first: UserMessage, second: UserMessage): UserMessage {
  const merged: ContentBlock[] = []
  const pushBlocks = (blocks: readonly ContentBlock[], separateFromPrev: boolean): void => {
    let separated = !separateFromPrev
    for (const block of blocks) {
      if (block.type === 'text') {
        const last = merged.at(-1)
        if (last && last.type === 'text') {
          merged[merged.length - 1] = {
            type: 'text',
            text: `${last.text}${separated ? '\n' : '\n\n'}${block.text}`,
          }
          separated = true
        } else {
          merged.push(block)
          separated = true
        }
      } else {
        merged.push(block)
        separated = true
      }
    }
  }

  pushBlocks(first.content, false)
  pushBlocks(second.content, true)

  return createUserMessage({
    content: merged,
    source: { kind: 'user' },
  })
}

function mergeAssistantMessages(
  first: AssistantMessage,
  second: AssistantMessage,
  provider: string,
  model: string,
): AssistantMessage {
  const textParts: string[] = []
  for (const msg of [first, second]) {
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim().length > 0) {
        textParts.push(block.text.trim())
      }
    }
  }
  return createAssistantMessage({
    content: [{ type: 'text', text: textParts.join('\n\n') }],
    source: { provider, model },
  })
}

/**
 * Pure-function per-speaker perspective projection for multi-agent group chat.
 *
 * Guarantees:
 * 1. **Zero cross-agent private memory leak**: every historical `apsis:memory-recall` where
 *    `visibleTo !== speaker.agentId` (including missing `visibleTo`) is physically discarded.
 * 2. **Multi-protocol wire safety** across Anthropic/Claude (`bindThinkingToPrefix`), Gemini,
 *    OpenAI Responses/Completions, DeepSeek native `llm-deepseek` (`UNSUPPORTED_CONTENT` &
 *    index-aligned `replayState`), and Qwen/GLM/Kimi reasoning models:
 *    - Own historical messages keep `reasoning` + `replayState` ONLY when `provider + model`
 *      match, no structural blocks were stripped, and prefix-bound safety holds.
 *    - Other AI members' messages become `role: 'user'` prefixed with `[Name (@id)]: ` with
 *      all `reasoning`, `tool-call`, and `replayState` stripped.
 *    - No dangling `role: 'tool'`, `tool-call`, `tool-addition`, `tool-removal`, or `file` blocks.
 *    - Strict `user`/`assistant` alternation starting and ending with `user`.
 */
export function projectMessagesForSpeaker(input: ProjectSpeakerInput): ProjectedSpeakerRequest {
  const protocolFamily = inferProtocolFamily(
    input.speaker.provider,
    input.speaker.model,
    input.speaker.protocolFamily,
  )
  const humanDisplayName = (input.humanDisplayName ?? 'User').trim() || 'User'
  const preserveOwnThinking = input.preserveOwnThinking ?? true
  const allowImages =
    input.allowImages ??
    inferModelSupportsImages(
      input.speaker.provider,
      input.speaker.model,
      protocolFamily,
      input.speaker.inputModalities,
    )
  const prefixBound = isPrefixBoundProtocol(protocolFamily)
  const anthropicPrefixContinuous = input.anthropicPrefixContinuous ?? false
  const allowUnverifiedDeepSeekThinking = input.allowUnverifiedDeepSeekThinking ?? false
  const isUnverifiedDeepSeekThinking =
    protocolFamily === 'deepseek-messages' && !allowUnverifiedDeepSeekThinking

  const systemParts: string[] = []
  if (input.speakerPersonaPrompt.trim().length > 0) {
    systemParts.push(input.speakerPersonaPrompt.trim())
  }
  systemParts.push(buildGroupStageInstructions(input.speaker, input.roster, humanDisplayName))
  if (input.speakerFrozenMemoryPrompt && input.speakerFrozenMemoryPrompt.trim().length > 0) {
    systemParts.push(input.speakerFrozenMemoryPrompt.trim())
  }
  const system = systemParts.join('\n\n')

  let droppedForeignRecalls = 0
  let strippedReasoningMessages = 0
  let projectedOtherAgentMessages = 0
  let mergedAdjacentUserMessages = 0
  let droppedToolMessages = 0
  let crossedCompactionBoundary = false

  const rawEntries: InternalProjectedEntry[] = []

  for (const msg of input.historyMessages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      continue
    }
    if (msg.role === 'tool') {
      droppedToolMessages += 1
      continue
    }

    if (msg.role === 'user') {
      if (isIgnoredSystemishUserSource(msg.source)) {
        continue
      }
      const recallSrc = readMemoryRecallSource(msg.source)
      if (recallSrc) {
        // Hard fail-closed zero-leak filter: ONLY exact speaker visibility passes.
        if (recallSrc.visibleTo !== input.speaker.agentId) {
          droppedForeignRecalls += 1
          continue
        }
        const blocks = extractSafeUserBlocks(msg.content, '', false)
        if (blocks.length > 0) {
          rawEntries.push({
            role: 'user',
            message: createUserMessage({
              content: blocks,
              source: msg.source,
            }),
            hasRetainedReplayState: false,
          })
        }
        continue
      }
      if (isCompactCheckpointSource(msg.source)) {
        crossedCompactionBoundary = true
        const blocks = extractSafeUserBlocks(msg.content, '', false)
        if (blocks.length > 0) {
          rawEntries.push({
            role: 'user',
            message: createUserMessage({
              content: blocks,
              source: { kind: 'user' },
            }),
            hasRetainedReplayState: false,
          })
        }
        continue
      }

      const blocks = extractSafeUserBlocks(msg.content, `[${humanDisplayName}]: `, allowImages, {
        escapeHeadersForHumanName: humanDisplayName,
        ...(input.resolveFileBlock ? { resolveFileBlock: input.resolveFileBlock } : {}),
      })
      if (blocks.length > 0) {
        rawEntries.push({
          role: 'user',
          message: createUserMessage({
            content: blocks,
            source: { kind: 'user' },
          }),
          hasRetainedReplayState: false,
        })
      }
      continue
    }

    if (msg.role === 'assistant') {
      const author = input.speakerByMessageId.get(String(msg.id))
      if (author?.failed) {
        // Skip visible failure placeholders from projected model context so errors never pollute peers.
        continue
      }
      const isSelf = author !== undefined && author.agentId === input.speaker.agentId

      if (isSelf) {
        const sameRoute =
          msg.source.provider === input.speaker.provider && msg.source.model === input.speaker.model
        const hasOnlySafeOwnBlocks = msg.content.every(
          b => b.type === 'text' || b.type === 'reasoning',
        )
        const hasReasoning = msg.content.some(b => b.type === 'reasoning')
        const canPreserveReasoning =
          preserveOwnThinking &&
          sameRoute &&
          hasOnlySafeOwnBlocks &&
          (!prefixBound || anthropicPrefixContinuous) &&
          !isUnverifiedDeepSeekThinking

        if (canPreserveReasoning && msg.content.some(b => b.type === 'text' && b.text.length > 0)) {
          rawEntries.push({
            role: 'assistant',
            message: createAssistantMessage({
              content: [...msg.content],
              source: {
                provider: msg.source.provider,
                model: msg.source.model,
                ...(msg.source.replayState === undefined
                  ? {}
                  : { replayState: msg.source.replayState }),
              },
            }),
            hasRetainedReplayState: msg.source.replayState !== undefined,
          })
        } else {
          if (hasReasoning) strippedReasoningMessages += 1
          const textBlocks: ContentBlock[] = []
          for (const block of msg.content) {
            if (block.type === 'text' && block.text.length > 0) {
              textBlocks.push({ type: 'text', text: block.text })
            }
          }
          if (textBlocks.length > 0) {
            rawEntries.push({
              role: 'assistant',
              message: createAssistantMessage({
                content: textBlocks,
                // Deliberately omit `replayState` whenever blocks were stripped or model switched
                // so neither `llm-deepseek` nor `llm-pi-ai` suffers block-count mismatch or foreign signatures.
                source: {
                  provider: msg.source.provider,
                  model: msg.source.model,
                },
              }),
              hasRetainedReplayState: false,
            })
          }
        }
      } else {
        // Other AI member (or unattributed legacy assistant turn) -> projected to `role: 'user'`
        projectedOtherAgentMessages += 1
        if (msg.content.some(b => b.type === 'reasoning')) {
          strippedReasoningMessages += 1
        }
        const prefix = author
          ? `[${author.displayName} (@${author.agentId})]: `
          : '[Other Participant]: '
        const flattened = flattenOtherAgentAssistantBlocks(
          msg.content,
          prefix,
          humanDisplayName,
          input.resolveFileBlock,
        )
        if (flattened.length > 0) {
          rawEntries.push({
            role: 'user',
            message: createUserMessage({
              content: flattened,
              source: { kind: 'user' },
            }),
            hasRetainedReplayState: false,
          })
        }
      }
    }
  }

  // Inject per-turn private recall ONLY if explicitly scoped to `speaker.agentId`
  if (input.speakerTurnRecallMessage) {
    const recallSrc = readMemoryRecallSource(input.speakerTurnRecallMessage.source)
    if (recallSrc && recallSrc.visibleTo === input.speaker.agentId) {
      const blocks = extractSafeUserBlocks(input.speakerTurnRecallMessage.content, '', false)
      if (blocks.length > 0) {
        const recallEntry: InternalProjectedEntry = {
          role: 'user',
          message: createUserMessage({
            content: blocks,
            source: input.speakerTurnRecallMessage.source,
          }),
          hasRetainedReplayState: false,
        }
        // Place just before the final user utterance if present, otherwise at tail
        if (rawEntries.length > 0 && rawEntries[rawEntries.length - 1]!.role === 'user') {
          rawEntries.splice(rawEntries.length - 1, 0, recallEntry)
        } else {
          rawEntries.push(recallEntry)
        }
      }
    } else {
      droppedForeignRecalls += 1
    }
  }

  // Normalize strict user/assistant alternation (merging consecutive same-role messages)
  const normalized: InternalProjectedEntry[] = []
  for (const entry of rawEntries) {
    const prev = normalized[normalized.length - 1]
    if (!prev) {
      normalized.push(entry)
      continue
    }
    if (prev.role === 'user' && entry.role === 'user') {
      mergedAdjacentUserMessages += 1
      normalized[normalized.length - 1] = {
        role: 'user',
        message: mergeUserMessages(prev.message as UserMessage, entry.message as UserMessage),
        hasRetainedReplayState: false,
      }
    } else if (prev.role === 'assistant' && entry.role === 'assistant') {
      if (prev.hasRetainedReplayState || entry.hasRetainedReplayState) {
        strippedReasoningMessages += 1
      }
      normalized[normalized.length - 1] = {
        role: 'assistant',
        message: mergeAssistantMessages(
          prev.message as AssistantMessage,
          entry.message as AssistantMessage,
          input.speaker.provider,
          input.speaker.model,
        ),
        hasRetainedReplayState: false,
      }
    } else {
      normalized.push(entry)
    }
  }

  // Guarantee first message is `user` (required by Anthropic, Gemini, and DeepSeek Messages)
  if (normalized.length > 0 && normalized[0]!.role !== 'user') {
    normalized.unshift({
      role: 'user',
      message: createUserMessage({
        content: [{ type: 'text', text: '[Group conversation started]' }],
        source: { kind: 'user' },
      }),
      hasRetainedReplayState: false,
    })
  }

  // Guarantee last message is `user` (avoid assistant-prefill rejections across Claude/Gemini/DeepSeek)
  if (normalized.length === 0 || normalized[normalized.length - 1]!.role !== 'user') {
    normalized.push({
      role: 'user',
      message: createUserMessage({
        content: [
          {
            type: 'text',
            text: `[System Notice]: It is your turn to respond naturally as ${input.speaker.displayName} (@${input.speaker.agentId}).`,
          },
        ],
        source: { kind: 'user' },
      }),
      hasRetainedReplayState: false,
    })
  }

  return {
    provider: input.speaker.provider,
    model: input.speaker.model,
    protocolFamily,
    system,
    messages: normalized.map(entry => entry.message),
    diagnostics: {
      droppedForeignRecalls,
      strippedReasoningMessages,
      projectedOtherAgentMessages,
      mergedAdjacentUserMessages,
      droppedToolMessages,
      crossedCompactionBoundary,
    },
  }
}
