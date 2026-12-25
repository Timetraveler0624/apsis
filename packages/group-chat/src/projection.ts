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
import { MEDIA_INLINE_LIMIT, mediaLabel, mediaMime, supportsMedia, validMediaRef, type MediaCapabilities } from '@apsis-ai/core-infra/media'

/** Resolved identity & active model route of the member about to speak. */
export interface ProjectionSpeakerTarget {
  readonly media?: MediaCapabilities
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
  /** Historical per-message human speaker names (`messageId -> displayName`) preserving attribution across persona switches (`P1-14`). */
  readonly humanSpeakerByMessageId?: ReadonlyMap<string, string>
  /** Optional per-turn private recall message freshly retrieved for `speaker` ONLY (`visibleTo === speaker.agentId`). */
  readonly speakerTurnRecallMessage?: UserMessage | null
  readonly humanDisplayName?: string
  /** Experimental: hide human vs AI identity cues in stage roster and speaker prefixes (default `false`). */
  readonly hideHumanIdentity?: boolean
  /** Group identifier used as deterministic shuffle seed when `hideHumanIdentity` is enabled. */
  readonly groupId?: string
  /** Shared room scenario setting (`topic`) permanently visible to every participant in the room. */
  readonly roomTopic?: string
  /** Reserved for future User Persona integration. */
  readonly humanBio?: string
  /** Reserved for future User Persona integration. */
  readonly userPersonaId?: string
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

function hashSeed32(seed: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * Deterministic Fisher-Yates shuffle seeded by an arbitrary string (e.g. `groupId`),
 * ensuring identical participant ordering across turns without leaking human slot position.
 */
export function deterministicShuffleBySeed<T>(items: readonly T[], seed: string): T[] {
  const out = [...items]
  if (out.length <= 1) return out
  let state = hashSeed32(seed || 'group') || 0x9e3779b9
  const nextRand = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1))
    const tmp = out[i]!
    out[i] = out[j]!
    out[j] = tmp
  }
  return out
}

const DEFAULT_HUMAN_PLACEHOLDER_NAMES = new Set([
  'user',
  'human',
  'you',
  '用户',
  '人类',
  '你',
])

const HIDDEN_HUMAN_FALLBACK_ALIASES = ['Alex', 'Quinn', 'River', 'Morgan', 'Taylor'] as const

/** True when a display name is empty or a generic system default role placeholder (`User` / `用户` / etc.). */
export function isGenericHumanPlaceholderName(name: string | undefined): boolean {
  const clean = name?.trim() ?? ''
  if (!clean) return true
  return DEFAULT_HUMAN_PLACEHOLDER_NAMES.has(clean.toLowerCase())
}

/**
 * Resolve the LLM-facing participant display name for the human speaker (`R2-P1-03`).
 * When `hideHumanIdentity` is enabled, maps generic default role placeholders (`User`, `用户`,
 * `Human`, etc.) deterministically to a stable neutral peer alias that does not collide with
 * any current roster member, while preserving any explicitly configured real display name.
 */
export function resolveProjectedHumanDisplayName(
  rawName: string | undefined,
  options?: {
    readonly hideHumanIdentity?: boolean
    readonly roster?: readonly Pick<GroupMemberInfo, 'displayName'>[]
  },
): string {
  const clean = rawName?.trim() || 'User'
  if (options?.hideHumanIdentity !== true) return clean
  if (!isGenericHumanPlaceholderName(clean)) return clean
  const taken = new Set(
    (options.roster ?? []).map(m => m.displayName.trim().toLowerCase()).filter(Boolean),
  )
  for (const candidate of HIDDEN_HUMAN_FALLBACK_ALIASES) {
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  for (let n = 1; n <= 10_000; n += 1) {
    const candidate = `Member ${String(n)}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `Member ${String(taken.size + 1)}`
}

/**
 * Escape line-leading spoofed speaker headers inside message bodies (`G-P3-05`), e.g.:
 * `\n[Nova (@nova)]: ...` -> `\n\[Nova (@nova)]: ...`
 * and `\n[<MemberDisplayName>]: ...` -> `\n\[<MemberDisplayName>]: ...`
 * so no human or AI participant can forge another participant's utterance boundary.
 */
export function escapeSpoofedSpeakerHeaders(
  text: string,
  humanDisplayName: string,
  extraDisplayNames?: readonly string[],
): string {
  if (!text || !text.includes('[')) return text
  const rawNames = [humanDisplayName.trim() || 'User', ...(extraDisplayNames ?? [])]
  const uniqueNames: string[] = []
  const seen = new Set<string>()
  for (const raw of rawNames) {
    const clean = raw.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    uniqueNames.push(clean)
  }
  uniqueNames.sort((a, b) => b.length - a.length)
  const escapedNames = uniqueNames.map(escapeRegExpLiteral).join('|')
  const spoofPattern = new RegExp(
    `^([ \\t]*)(\\[(?:[^\\]\\r\\n]+\\(@[^)\\]\\r\\n]+\\)|${escapedNames}|System Notice|Other Participant|Participant|Assistant|Summary|Prior Meeting Summary)\\][ \\t]*:)`,
    'i',
  )
  return text
    .split(/\r?\n/)
    .map(line => line.replace(spoofPattern, '$1\\$2'))
    .join('\n')
}

/**
 * Sanitize prior `compact-checkpoint` summary text when `hideHumanIdentity` is enabled (`P1-06`):
 * - Uniformly rewrites `[DisplayName (@agentId)]` -> `[DisplayName]`
 * - Strips `(@agentId)` tags for roster and historical speakers (replacing bare `(@agentId)` with `DisplayName`)
 * - Strips explicit `(human)` / `(AI)` role annotations and rewrites `[Assistant]` -> `[Participant]`
 */
export function sanitizeCheckpointTextForHiddenIdentity(
  text: string,
  options?: {
    readonly roster?: readonly Pick<GroupMemberInfo, 'agentId' | 'displayName'>[]
    readonly speakerByMessageId?: ReadonlyMap<string, HistoricalSpeakerAttribution>
    readonly humanDisplayName?: string
    readonly extraHumanDisplayNames?: readonly string[]
  },
): string {
  if (!text) return text
  let out = text
  // 1. Uniformly rewrite bracketed `[DisplayName (@agentId)]` -> `[DisplayName]`
  out = out.replace(
    /\[([^\]\r\n]+?)[ \t]*\(@[^)\]\r\n]+\)\]/g,
    (_match, name: string) => `[${name.trim()}]`,
  )
  // 2. Neutralize `[Assistant]` label
  out = out.replace(/\[Assistant\]/gi, '[Participant]')

  // 3. Collect all known agentId -> displayName mappings from current roster and historical speakers
  const nameByAgentId = new Map<string, string>()
  if (options?.speakerByMessageId) {
    for (const attr of options.speakerByMessageId.values()) {
      const id = attr.agentId.trim()
      const name = attr.displayName.trim()
      if (id && !nameByAgentId.has(id.toLowerCase())) {
        nameByAgentId.set(id.toLowerCase(), name || id)
      }
    }
  }
  if (options?.roster) {
    for (const member of options.roster) {
      const id = member.agentId.trim()
      const name = member.displayName.trim()
      if (id) {
        nameByAgentId.set(id.toLowerCase(), name || id)
      }
    }
  }

  const sortedIds = [...nameByAgentId.entries()].sort((a, b) => b[0].length - a[0].length)
  for (const [lowerId, displayName] of sortedIds) {
    const escapedId = escapeRegExpLiteral(lowerId)
    const escapedName = escapeRegExpLiteral(displayName)
    if (escapedName) {
      out = out.replace(new RegExp(`(${escapedName})[ \\t]*\\(@${escapedId}\\)`, 'gi'), '$1')
    }
    out = out.replace(new RegExp(`([^\\s\\[\\]()\\r\\n])[ \\t]*\\(@${escapedId}\\)`, 'gi'), '$1')
    out = out.replace(new RegExp(`\\(@${escapedId}\\)`, 'gi'), displayName)
  }

  // 4. First replace full human-identity phrases like `The human user (Human)` / `The human (人类)`
  //    BEFORE stripping standalone parenthetical role annotations `(human)` / `(AI)` (`R4-P1-07`).
  const neutralHumanAlias = resolveProjectedHumanDisplayName(options?.humanDisplayName, {
    hideHumanIdentity: true,
    ...(options?.roster ? { roster: options.roster } : {}),
  })

  const humanNamesToSanitize: string[] = []
  const seenHumanNames = new Set<string>()
  for (const candidate of [
    options?.humanDisplayName,
    ...(options?.extraHumanDisplayNames ?? []),
    'User',
    'Human',
    'You',
    '用户',
    '人类',
    '你',
  ]) {
    const clean = candidate?.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seenHumanNames.has(key)) continue
    seenHumanNames.add(key)
    humanNamesToSanitize.push(clean)
  }
  humanNamesToSanitize.sort((a, b) => b.length - a.length)
  for (const cleanHuman of humanNamesToSanitize) {
    const escapedHuman = escapeRegExpLiteral(cleanHuman)
    const mappedHuman = isGenericHumanPlaceholderName(cleanHuman)
      ? neutralHumanAlias
      : resolveProjectedHumanDisplayName(cleanHuman, {
          hideHumanIdentity: true,
          ...(options?.roster ? { roster: options.roster } : {}),
        })
    out = out.replace(
      new RegExp(`(?:the[ \\t]+)?human(?:[ \\t]+user)?[ \\t]*\\(${escapedHuman}\\)`, 'gi'),
      mappedHuman,
    )
  }

  out = out.replace(/\[(?:User|Human|You|用户|人类|你)\]/gi, `[${neutralHumanAlias}]`)

  // 5. Strip remaining standalone `(human)` / `(AI)` role annotations
  out = out.replace(
    /[ \t]*\((?:human(?:[ \t]+(?:user|participant|member))?|ai(?:[ \t]+(?:assistant|companion|participant|member|agent))?|assistant|人类(?:用户|成员|参与者)?|人工智能|智能体|AI(?:助手|伙伴|成员|参与者)?)\)/gi,
    '',
  )

  return out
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
  options?: {
    readonly hideHumanIdentity?: boolean
    readonly groupId?: string
    readonly humanBio?: string
    readonly roomTopic?: string
    /** Historical human persona display names used earlier in this room (applied only when `hideHumanIdentity` is false). */
    readonly priorHumanDisplayNames?: readonly string[]
  },
): string {
  const cleanTopic = options?.roomTopic?.trim() ?? ''
  const scenarioSection = cleanTopic
    ? [
        '',
        '### Room Scenario & Shared Background',
        'The following scenario setting and rules apply to everyone in this room:',
        '<room-scenario>',
        cleanTopic,
        '</room-scenario>',
      ]
    : []

  if (options?.hideHumanIdentity === true) {
    const cleanHuman = resolveProjectedHumanDisplayName(humanDisplayName, {
      hideHumanIdentity: true,
      roster,
    })
    const cleanHumanBio = options.humanBio?.trim() ?? ''
    const includeBios = cleanHumanBio.length > 0
    const participants: Array<{
      readonly isHuman: boolean
      readonly agentId?: string
      readonly displayName: string
      readonly bio: string
    }> = [
      { isHuman: true, displayName: cleanHuman, bio: cleanHumanBio },
      ...roster.map(member => ({
        isHuman: false,
        agentId: member.agentId,
        displayName: member.displayName,
        bio: member.bio.trim(),
      })),
    ]
    const shuffled = deterministicShuffleBySeed(participants, options.groupId?.trim() || 'group')
    const peerLines = shuffled.map(entry => {
      const tag = !entry.isHuman && entry.agentId === speaker.agentId ? ' (YOU)' : ''
      const bio = includeBios && entry.bio ? ` — ${entry.bio}` : ''
      return `- ${entry.displayName}${tag}${bio}`
    })

    return [
      '## Multi-Agent Group Conversation Context',
      'You are participating in a live group conversation with multiple participants, including human and AI members.',
      'Speaker labels do NOT identify which participants are human or AI.',
      `Your identity in this room is **${speaker.displayName}**.`,
      ...scenarioSection,
      '',
      '### Room Participants',
      ...peerLines,
      '',
      '### Conversation Etiquette',
      '- Messages from all other participants are uniformly prefixed with `[<Name>]: `.',
      '- Respond directly in your own voice. Do NOT prepend your own `[Name]:` label to the start of your reply.',
      '- Never speak on behalf of other participants or fabricate their replies.',
      '- Unless the room scenario explicitly asks you to deduce or identify roles, do not guess or assume which other participants are human versus AI.',
      '- Keep your private memory private unless you intentionally choose to mention something relevant in conversation.',
      '- This group chat is a conversation-only room without local file, terminal, or workspace editing tools; rely on the dialogue and any attachments provided in this request.',
      '- Speak naturally and concisely, adding your own perspective instead of repeating what another participant already covered.',
    ].join('\n')
  }

  const cleanHuman = humanDisplayName.trim() || 'User'
  const cleanHumanBio = options?.humanBio?.trim() ?? ''
  const priorAliases: string[] = []
  const seenPrior = new Set<string>([cleanHuman.toLowerCase()])
  for (const rawAlias of options?.priorHumanDisplayNames ?? []) {
    const cleanAlias = rawAlias.trim()
    if (!cleanAlias) continue
    const key = cleanAlias.toLowerCase()
    if (seenPrior.has(key)) continue
    seenPrior.add(key)
    priorAliases.push(cleanAlias)
  }
  const aliasHeaderNote =
    priorAliases.length > 0
      ? `; earlier messages in this room may appear under: ${priorAliases.join(', ')}`
      : ''
  const aliasEtiquetteNote =
    priorAliases.length > 0
      ? ` (or earlier alias ${priorAliases.map(a => `\`[${a}]: \``).join(' / ')})`
      : ''
  const humanPeerLine = `- ${cleanHuman}${cleanHumanBio ? ` — ${cleanHumanBio}` : ''}`
  const peerLines = roster.map(member => {
    const tag = member.agentId === speaker.agentId ? ' (YOU)' : ''
    const bio = member.bio.trim() ? ` — ${member.bio.trim()}` : ''
    return `- ${member.displayName} (@${member.agentId})${tag}${bio}`
  })

  return [
    '## Multi-Agent Group Conversation Context',
    `You are participating in a live group conversation with the human user (${cleanHuman}${aliasHeaderNote}) and other AI participants.`,
    `Your identity in this room is **${speaker.displayName}** (@${speaker.agentId}).`,
    ...scenarioSection,
    '',
    '### Room Participants',
    humanPeerLine,
    ...peerLines,
    '',
    '### Conversation Etiquette',
    `- Messages from the human user are prefixed with \`[${cleanHuman}]: \`${aliasEtiquetteNote}, and messages from other AI participants are prefixed with \`[<Name> (@<id>)]: \`.`,
    '- Respond directly in your own voice. Do NOT prepend your own `[Name]:` label to the start of your reply.',
    '- Never speak on behalf of other participants or fabricate their replies.',
    '- Keep your private memory private unless you intentionally choose to mention something relevant in conversation.',
    '- This group chat is a conversation-only room without local file, terminal, or workspace editing tools; rely on the dialogue and any attachments provided in this request.',
    '- Speak naturally and concisely, adding your own perspective instead of repeating what another participant already covered.',
  ].join('\n')
}

function extractSafeUserBlocks(
  blocks: readonly ContentBlock[],
  prefix: string,
  allowImages: boolean,
  options?: {
    readonly escapeHeadersForHumanName?: string
    readonly media?: MediaCapabilities
    readonly extraDisplayNames?: readonly string[]
    readonly resolveFileBlock?: (block: FileBlock) => string
  },
): ContentBlock[] {
  const textParts: string[] = []
  const attachments: ContentBlock[] = []

  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) {
        const sanitized = options?.escapeHeadersForHumanName
          ? escapeSpoofedSpeakerHeaders(
              block.text,
              options.escapeHeadersForHumanName,
              options.extraDisplayNames,
            )
          : block.text
        textParts.push(sanitized)
      }
    } else if (block.type === 'image') {
      if (allowImages && block.offloaded !== true) {
        attachments.push(block)
      } else {
        textParts.push(formatImagePlaceholder(block))
      }
    } else if (block.type === 'file') {
      if (mediaMime(block.attachment.name)) {
        const caps = options?.media
        const supported = caps && supportsMedia(caps, block.attachment.name)
          && (block.attachment.bytes <= MEDIA_INLINE_LIMIT || caps.supportsLargeFileApi)
        if (supported && validMediaRef(block.attachment)) attachments.push(block)
        else textParts.push(mediaLabel(block.attachment))
        continue
      }
      const expanded = options?.resolveFileBlock
        ? options.resolveFileBlock(block)
        : formatDefaultFileBlockText(block)
      const sanitized = options?.escapeHeadersForHumanName
        ? escapeSpoofedSpeakerHeaders(
            expanded,
            options.escapeHeadersForHumanName,
            options.extraDisplayNames,
          )
        : expanded
      textParts.push(sanitized)
    }
    // Intentionally drop `reasoning`, `tool-call`, `tool-addition`, `tool-removal`
  }

  const joinedText = textParts.join('\n').trim()
  const out: ContentBlock[] = []
  if (joinedText.length > 0) {
    out.push({ type: 'text', text: prefix ? `${prefix}${joinedText}` : joinedText })
  } else if (attachments.length > 0 && prefix) {
    out.push({ type: 'text', text: prefix.trimEnd() })
  }
  out.push(...attachments)
  return out
}

function flattenOtherAgentAssistantBlocks(
  blocks: readonly ContentBlock[],
  prefix: string,
  humanDisplayName: string,
  resolveFileBlock?: (block: FileBlock) => string,
  extraDisplayNames?: readonly string[],
): ContentBlock[] {
  const textParts: string[] = []
  const toolNames: string[] = []

  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.trim().length > 0) {
        textParts.push(
          escapeSpoofedSpeakerHeaders(block.text.trim(), humanDisplayName, extraDisplayNames),
        )
      }
    } else if (block.type === 'tool-call') {
      toolNames.push(block.name)
    } else if (block.type === 'image') {
      textParts.push(formatImagePlaceholder(block))
    } else if (block.type === 'file') {
      const expanded = resolveFileBlock ? resolveFileBlock(block) : formatDefaultFileBlockText(block)
      textParts.push(escapeSpoofedSpeakerHeaders(expanded, humanDisplayName, extraDisplayNames))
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
  return (
    kind === 'runtime-context' ||
    kind === 'tool-registry' ||
    kind === 'skill-catalog' ||
    kind === 'apsis:btw-context' ||
    kind === 'apsis:btw-promoted'
  )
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
  const rawHumanDisplayName = (input.humanDisplayName ?? 'User').trim() || 'User'
  const hideHumanIdentity = input.hideHumanIdentity === true
  const humanDisplayName = resolveProjectedHumanDisplayName(rawHumanDisplayName, {
    hideHumanIdentity,
    roster: input.roster,
  })
  const candidateSpeakerDisplayNames: string[] = []
  const seenCandidateNames = new Set<string>()
  const addCandidateName = (raw: string | undefined): void => {
    const clean = raw?.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seenCandidateNames.has(key)) return
    seenCandidateNames.add(key)
    candidateSpeakerDisplayNames.push(clean)
  }
  addCandidateName(input.speaker.displayName)
  addCandidateName(humanDisplayName)
  addCandidateName(rawHumanDisplayName)
  const historicalHumanNames: string[] = []
  const rawHistoricalHumanNames: string[] = []
  if (input.humanSpeakerByMessageId) {
    for (const hName of input.humanSpeakerByMessageId.values()) {
      const clean = hName.trim()
      if (clean) {
        const projectedAlias = resolveProjectedHumanDisplayName(clean, {
          hideHumanIdentity,
          roster: input.roster,
        })
        historicalHumanNames.push(projectedAlias)
        rawHistoricalHumanNames.push(clean)
        addCandidateName(clean)
        addCandidateName(projectedAlias)
      }
    }
  }
  for (const member of input.roster) {
    addCandidateName(member.displayName)
  }
  for (const attr of input.speakerByMessageId.values()) {
    addCandidateName(attr.displayName)
  }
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
  systemParts.push(
    buildGroupStageInstructions(input.speaker, input.roster, humanDisplayName, {
      hideHumanIdentity,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.humanBio ? { humanBio: input.humanBio } : {}),
      ...(input.roomTopic ? { roomTopic: input.roomTopic } : {}),
      ...(!hideHumanIdentity && historicalHumanNames.length > 0
        ? { priorHumanDisplayNames: historicalHumanNames }
        : {}),
    }),
  )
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
        const rawBlocks = extractSafeUserBlocks(msg.content, '', false)
        const blocks = hideHumanIdentity
          ? rawBlocks.map(block =>
              block.type === 'text'
                ? {
                    type: 'text' as const,
                    text: sanitizeCheckpointTextForHiddenIdentity(block.text, {
                      roster: input.roster,
                      speakerByMessageId: input.speakerByMessageId,
                      humanDisplayName: rawHumanDisplayName,
                      ...(rawHistoricalHumanNames.length > 0
                        ? { extraHumanDisplayNames: rawHistoricalHumanNames }
                        : {}),
                    }),
                  }
                : block,
            )
          : rawBlocks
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

      const msgId = 'id' in msg && msg.id !== undefined ? String(msg.id) : ''
      const recordedHumanName = msgId ? input.humanSpeakerByMessageId?.get(msgId)?.trim() : undefined
      const effectiveMsgHumanName = resolveProjectedHumanDisplayName(
        recordedHumanName || rawHumanDisplayName,
        { hideHumanIdentity, roster: input.roster },
      )
      const blocks = extractSafeUserBlocks(msg.content, `[${effectiveMsgHumanName}]: `, allowImages, {
        escapeHeadersForHumanName: effectiveMsgHumanName,
        media: msg.source?.kind === 'user' ? input.speaker.media : undefined,
        extraDisplayNames: candidateSpeakerDisplayNames,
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
          ? hideHumanIdentity
            ? `[${author.displayName}]: `
            : `[${author.displayName} (@${author.agentId})]: `
          : '[Other Participant]: '
        const flattened = flattenOtherAgentAssistantBlocks(
          msg.content,
          prefix,
          humanDisplayName,
          input.resolveFileBlock,
          candidateSpeakerDisplayNames,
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
            text: hideHumanIdentity
              ? `[System Notice]: It is your turn to respond naturally as ${input.speaker.displayName}.`
              : `[System Notice]: It is your turn to respond naturally as ${input.speaker.displayName} (@${input.speaker.agentId}).`,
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
