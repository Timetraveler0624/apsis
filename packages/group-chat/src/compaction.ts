import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compactCheckpointSource,
  type CompactionId,
} from '@deepseek-ai/dsh-compaction'
import {
  createUserMessage,
  type GenerateOptions,
  type Message,
  type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { stripReasoningAndCodeFences } from './router.js'
import {
  deterministicShuffleBySeed,
  escapeSpoofedSpeakerHeaders,
  resolveProjectedHumanDisplayName,
  sanitizeCheckpointTextForHiddenIdentity,
  type HistoricalSpeakerAttribution,
} from './projection.js'
import type { GroupMemberInfo } from './types.js'

/** Input message entry formatted cleanly for neutral third-party group compaction. */
export interface NeutralGroupTranscriptLine {
  readonly label: string
  readonly text: string
}

/** Result of rendering a raw group session slice into a leak-free neutral transcript. */
export interface NeutralGroupTranscriptResult {
  readonly lines: readonly NeutralGroupTranscriptLine[]
  readonly text: string
  readonly strippedPrivateRecallCount: number
  readonly strippedReasoningBlockCount: number
  /** Distinct human display names that actually spoke in this transcript window (`P1-14`). */
  readonly humanDisplayNames: readonly string[]
}

/**
 * Lightweight, multilingual token estimator (CJK ~1.5 chars/token, ASCII ~4 chars/token)
 * used by automatic neutral group compaction to gauge pressure against each member's context window.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let asciiCount = 0
  let nonAsciiCount = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) {
      asciiCount += 1
    } else {
      nonAsciiCount += 1
    }
  }
  return Math.ceil(asciiCount / 4 + nonAsciiCount / 1.5)
}

/** Estimate total input tokens of a projected per-speaker LLM request. */
export function estimateProjectedRequestTokens(
  system: string,
  messages: readonly RequestMessage[],
): number {
  let total = estimateTextTokens(system) + 16
  for (const msg of messages) {
    total += 6
    for (const block of msg.content) {
      if (block.type === 'text' || block.type === 'reasoning') {
        total += estimateTextTokens(block.text)
      } else if (block.type === 'image') {
        total += 1000
      } else if (block.type === 'tool-call') {
        total += estimateTextTokens(block.name) + estimateTextTokens(block.arguments) + 8
      }
    }
  }
  return total
}

function isMemoryRecallMessage(msg: Message | RequestMessage): boolean {
  if (msg.role !== 'user') return false
  const src = (msg as { source?: { kind?: string } }).source
  return src?.kind === 'apsis:memory-recall'
}

function isRuntimeOrToolMetaUserMessage(msg: Message | RequestMessage): boolean {
  if (msg.role !== 'user') return false
  const src = (msg as { source?: { kind?: string } }).source
  return (
    src?.kind === 'runtime-context' ||
    src?.kind === 'tool-registry' ||
    src?.kind === 'skill-catalog' ||
    src?.kind === 'apsis:btw-context' ||
    src?.kind === 'apsis:btw-promoted'
  )
}

/**
 * Detect DSH `compaction-basic`'s appended synthetic `COMPACTION_INSTRUCTION` user message
 * (`role: 'user'`, no durable `id` or `source`) so side-channel rewriting never mislabels it as human speech (`G-P3-01`).
 */
function isUpstreamCompactionInstructionMessage(msg: Message | RequestMessage): boolean {
  if (msg.role !== 'user') return false
  const hasDurableMeta =
    ('id' in msg && msg.id !== undefined) || ('source' in msg && msg.source !== undefined)
  if (hasDurableMeta) return false
  const joined = msg.content
    .filter((b): b is Extract<(typeof msg.content)[number], { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n')
  return (
    /acting as a compaction engine/i.test(joined) ||
    /condense the conversation above into a structured checkpoint/i.test(joined)
  )
}

/**
 * Strip all private memory recall messages (`apsis:memory-recall`), all `reasoning` blocks,
 * and all `system`/`developer`/`tool` blocks, and emit an explicitly attributed public
 * transcript labeled `[User]` / `[DisplayName (@agentId)]` (or uniformly `[DisplayName]`
 * when `hideHumanIdentity` is enabled).
 */
export function buildNeutralGroupTranscript(
  messages: readonly (Message | RequestMessage)[],
  speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>,
  humanDisplayName = 'User',
  options?: {
    readonly hideHumanIdentity?: boolean
    readonly memberDisplayNames?: readonly string[]
    readonly roster?: readonly Pick<GroupMemberInfo, 'agentId' | 'displayName'>[]
    readonly humanSpeakerByMessageId?: ReadonlyMap<string, string>
  },
): NeutralGroupTranscriptResult {
  const hideHumanIdentity = options?.hideHumanIdentity === true
  const rawCleanHuman = humanDisplayName.trim() || 'User'
  const cleanHuman = resolveProjectedHumanDisplayName(rawCleanHuman, {
    hideHumanIdentity,
    ...(options?.roster ? { roster: options.roster } : {}),
  })
  const extraDisplayNames: string[] = []
  const seenExtraNames = new Set<string>()
  const addExtraName = (raw: string | undefined): void => {
    const clean = raw?.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seenExtraNames.has(key)) return
    seenExtraNames.add(key)
    extraDisplayNames.push(clean)
  }
  addExtraName(cleanHuman)
  addExtraName(rawCleanHuman)
  const rawHistoricalHumanNames: string[] = []
  if (options?.humanSpeakerByMessageId) {
    for (const hName of options.humanSpeakerByMessageId.values()) {
      const clean = hName.trim()
      if (clean) {
        const mapped = resolveProjectedHumanDisplayName(clean, {
          hideHumanIdentity,
          ...(options?.roster ? { roster: options.roster } : {}),
        })
        rawHistoricalHumanNames.push(clean)
        addExtraName(clean)
        addExtraName(mapped)
      }
    }
  }
  for (const name of options?.memberDisplayNames ?? []) {
    addExtraName(name)
  }
  for (const member of options?.roster ?? []) {
    addExtraName(member.displayName)
  }
  for (const attr of speakerByMessageId.values()) {
    addExtraName(attr.displayName)
  }
  const lines: NeutralGroupTranscriptLine[] = []
  const spokenHumanDisplayNames: string[] = []
  const seenSpokenHumanNames = new Set<string>()
  let strippedPrivateRecallCount = 0
  let strippedReasoningBlockCount = 0

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer' || msg.role === 'tool') {
      continue
    }
    if (isMemoryRecallMessage(msg)) {
      strippedPrivateRecallCount += 1
      continue
    }
    if (isRuntimeOrToolMetaUserMessage(msg)) {
      continue
    }
    if (isUpstreamCompactionInstructionMessage(msg)) {
      continue
    }

    if (msg.role === 'assistant') {
      const id = 'id' in msg ? String(msg.id) : ''
      const author = id ? speakerByMessageId.get(id) : undefined
      if (author?.failed) {
        continue
      }
    }

    const textParts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'reasoning') {
        strippedReasoningBlockCount += 1
        continue
      }
      if (block.type === 'text' && block.text.trim().length > 0) {
        textParts.push(block.text.trim())
      } else if (block.type === 'image') {
        textParts.push(`[image: ${block.attachment.name ?? 'attachment'}]`)
      } else if (block.type === 'file') {
        textParts.push(`[file: ${block.attachment.name}]`)
      }
    }

    const body = textParts.join('\n').trim()
    if (!body) continue

    if (msg.role === 'user') {
      const isPriorCheckpoint =
        (msg as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint'
      const msgId = 'id' in msg && msg.id !== undefined ? String(msg.id) : ''
      const recordedHumanName = msgId
        ? options?.humanSpeakerByMessageId?.get(msgId)?.trim()
        : undefined
      const effectiveMsgHumanName = resolveProjectedHumanDisplayName(
        recordedHumanName || rawCleanHuman,
        {
          hideHumanIdentity,
          ...(options?.roster ? { roster: options.roster } : {}),
        },
      )
      if (!isPriorCheckpoint) {
        const key = effectiveMsgHumanName.toLowerCase()
        if (!seenSpokenHumanNames.has(key)) {
          seenSpokenHumanNames.add(key)
          spokenHumanDisplayNames.push(effectiveMsgHumanName)
        }
      }
      const checkpointText =
        isPriorCheckpoint && hideHumanIdentity
          ? sanitizeCheckpointTextForHiddenIdentity(body, {
              speakerByMessageId,
              ...(options?.roster ? { roster: options.roster } : {}),
              humanDisplayName: rawCleanHuman,
              ...(rawHistoricalHumanNames.length > 0
                ? { extraHumanDisplayNames: rawHistoricalHumanNames }
                : {}),
            })
          : body
      lines.push({
        label: isPriorCheckpoint ? '[Prior Meeting Summary]' : `[${effectiveMsgHumanName}]`,
        text: isPriorCheckpoint
          ? checkpointText
          : escapeSpoofedSpeakerHeaders(body, effectiveMsgHumanName, extraDisplayNames),
      })
    } else if (msg.role === 'assistant') {
      const id = 'id' in msg ? String(msg.id) : ''
      const author = id ? speakerByMessageId.get(id) : undefined
      const label = author
        ? hideHumanIdentity
          ? `[${author.displayName}]`
          : `[${author.displayName} (@${author.agentId})]`
        : hideHumanIdentity
          ? '[Participant]'
          : '[Assistant]'
      lines.push({
        label,
        text: escapeSpoofedSpeakerHeaders(body, cleanHuman, extraDisplayNames),
      })
    }
  }

  const text = lines.map(l => `${l.label}: ${l.text}`).join('\n')
  return {
    lines,
    text,
    strippedPrivateRecallCount,
    strippedReasoningBlockCount,
    humanDisplayNames: spokenHumanDisplayNames,
  }
}

function mergeCompactionParticipantLabels(
  baseLabels: readonly string[],
  observedHumanNames: readonly string[],
  options?: { readonly hideHumanIdentity?: boolean; readonly groupId?: string },
): readonly string[] {
  const seen = new Set(baseLabels.map(l => l.trim().toLowerCase()))
  const added: string[] = []
  for (const raw of observedHumanNames) {
    const clean = raw.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    added.push(clean)
  }
  if (added.length === 0) return baseLabels
  if (options?.hideHumanIdentity) {
    return deterministicShuffleBySeed([...baseLabels, ...added], options.groupId?.trim() || 'group')
  }
  return [...added, ...baseLabels]
}

/**
 * Construct the neutral third-party meeting-recorder compaction prompt.
 * Explicitly forbids first-person ("I"/"我") synthesis so no single persona hijacks the room.
 */
export function buildNeutralCompactionPrompt(
  transcriptText: string,
  participants: readonly string[],
  options?: {
    readonly wrapSummaryTag?: boolean
    readonly hideHumanIdentity?: boolean
  },
): { readonly system: string; readonly prompt: string } {
  const wrapSummaryTag = options?.wrapSummaryTag ?? true
  const hideHumanIdentity = options?.hideHumanIdentity === true
  const rosterSummary = participants.length > 0 ? participants.join(', ') : 'the group participants'
  const sampleNames = participants
    .slice(0, 3)
    .map(label => `"${label}"`)
    .join(', ')
  const perspectiveRule = hideHumanIdentity
    ? '- Always write from an objective third-person recorder perspective using explicit participant display names exactly as labeled in the transcript.'
    : sampleNames
      ? `- Always write from an objective third-person recorder perspective using explicit participant names exactly as labeled in the transcript (e.g., ${sampleNames}).`
      : '- Always write from an objective third-person recorder perspective using explicit participant names exactly as labeled in the transcript.'
  const system = [
    'You are a strictly neutral third-party meeting recorder summarizing a multi-participant group chat.',
    `Participants in this conversation: ${rosterSummary}.`,
    'Hard rules:',
    perspectiveRule,
    ...(hideHumanIdentity
      ? [
          '- Do NOT identify, label, or speculate which participants are human versus AI; refer to every participant neutrally by display name only.',
        ]
      : []),
    "- Write the summary in the same language and script as the public transcript (preserving each participant's language in mixed-language conversations). Never translate. Preserve participant names, identifiers, and verbatim quotes.",
    '- NEVER use first-person pronouns ("I", "me", "my", "我", "本人") to speak as any participant or assistant.',
    '- Only record facts, decisions, disagreements, preferences, and open questions that were explicitly stated in the public transcript.',
    '- NEVER invent or reference private memories that do not appear in the transcript.',
    wrapSummaryTag
      ? '- Wrap the final concise structured summary inside <summary>...</summary> tags.'
      : '- Output clean structured Markdown minutes directly without outer <summary> or <compacted-summary> wrapper tags.',
  ].join('\n')

  const prompt = [
    wrapSummaryTag
      ? 'Condense the following public group chat transcript into a neutral third-party meeting summary wrapped in <summary>...</summary>.'
      : 'Condense the following public group chat transcript into neutral third-party meeting minutes in plain Markdown (no <summary> wrapper tags).',
    'Include sections: Key Topics, Participant Positions & Consensus, Decisions & Open Questions.',
    '',
    '### Public Group Transcript',
    transcriptText || '(empty transcript)',
  ].join('\n')

  return { system, prompt }
}

const LEGACY_COMPACTION_PREFIX_RE =
  /^Neutral third-party summary of earlier group conversation:\s*/i

/**
 * Normalize stored or freshly generated group compaction summary text for timeline presentation:
 * removes legacy English header prefixes and unwraps outer `<summary>` / `<compacted-summary>` tags
 * while preserving the underlying Markdown minutes verbatim.
 */
export function formatCompactionTimelineText(rawText: string): string {
  const withoutPrefix = rawText.trim().replace(LEGACY_COMPACTION_PREFIX_RE, '').trim()
  const summaryMatch = withoutPrefix.match(/^<summary>([\s\S]*?)<\/summary>$/i)
  if (summaryMatch) {
    return summaryMatch[1]!.trim()
  }
  const compactedMatch = withoutPrefix.match(/^<compacted-summary>([\s\S]*?)<\/compacted-summary>$/i)
  if (compactedMatch) {
    return compactedMatch[1]!.trim()
  }
  return withoutPrefix
}

/** Normalize model output into clean `<summary>...</summary>` neutral checkpoint text. */
export function sanitizeNeutralCompactionSummary(rawOutput: string): string {
  const stripped = stripReasoningAndCodeFences(rawOutput).trim()
  const match = stripped.match(/<summary>([\s\S]*?)<\/summary>/i)
  const inner = (match?.[1] ?? stripped).trim()
  if (!inner) {
    return '<summary>\n- (No public conversation details to summarize.)\n</summary>'
  }
  return `<summary>\n${inner}\n</summary>`
}

/** Deterministic fallback summarizer when no auxiliary LLM is available. */
export function buildDeterministicNeutralGroupSummary(
  transcript: NeutralGroupTranscriptResult,
): string {
  if (transcript.lines.length === 0) {
    return '<summary>\n- (Empty group transcript)\n</summary>'
  }
  const bullets = transcript.lines.slice(-12).map(line => {
    const singleLine = line.text.replace(/\s+/g, ' ').trim()
    const clipped = singleLine.length > 160 ? `${singleLine.slice(0, 159)}…` : singleLine
    return `- ${line.label}: ${clipped}`
  })
  return `<summary>\n### Neutral Meeting Minutes\n${bullets.join('\n')}\n</summary>`
}

export interface CompactGroupSessionOptions {
  readonly session: Session
  readonly speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>
  readonly humanSpeakerByMessageId?: ReadonlyMap<string, string>
  readonly participantLabels: readonly string[]
  readonly humanDisplayName?: string
  readonly hideHumanIdentity?: boolean
  readonly groupId?: string
  readonly memberDisplayNames?: readonly string[]
  readonly roster?: readonly Pick<GroupMemberInfo, 'agentId' | 'displayName'>[]
  /** Open turn number when auto-compacting inside a turn, or `null` when compacting while idle (default `null`). */
  readonly turn?: number | null
  /** Keep this many recent surface messages verbatim (default `4`). */
  readonly keepRecentMessages?: number
  /** Optional model invoker (backed by `apsisCoreInfra.invokeAuxiliaryModel` slot `organizer`). */
  readonly summarizeWithModel?: (input: {
    readonly system: string
    readonly prompt: string
    readonly signal?: AbortSignal
  }) => Promise<string>
  readonly signal?: AbortSignal
}

export interface CompactGroupSessionResult {
  readonly compacted: boolean
  readonly compactionId?: string
  readonly shadowedSeqs: readonly number[]
  readonly summaryText: string
  readonly strippedPrivateRecallCount: number
  readonly strippedReasoningBlockCount: number
  readonly checkpointMessageId?: string
  readonly checkpointSeq?: number
  readonly checkpointCreatedAt?: number
}

/**
 * Perform neutral third-party compaction over the older prefix of a group session's surface,
 * emitting standard `compaction/start`, replacement `user/message` (`compact-checkpoint`),
 * and `compaction/end` events.
 */
export async function compactGroupSession(
  options: CompactGroupSessionOptions,
): Promise<CompactGroupSessionResult> {
  const surfaceNodes = options.session.surface.nodes
  const keepRecent = Math.max(0, Math.floor(options.keepRecentMessages ?? 4))
  if (surfaceNodes.length <= keepRecent + 1) {
    return {
      compacted: false,
      shadowedSeqs: [],
      summaryText: '',
      strippedPrivateRecallCount: 0,
      strippedReasoningBlockCount: 0,
    }
  }

  // Skip leading system/message node if present
  let startIdx = 0
  const firstEvent = options.session.eventAt(surfaceNodes[0]!)
  if (firstEvent?.type === 'system/message') {
    startIdx = 1
  }
  const endIdx = surfaceNodes.length - keepRecent - 1
  if (endIdx < startIdx) {
    return {
      compacted: false,
      shadowedSeqs: [],
      summaryText: '',
      strippedPrivateRecallCount: 0,
      strippedReasoningBlockCount: 0,
    }
  }

  const targetSeqs = surfaceNodes.slice(startIdx, endIdx + 1)
  const targetMessages: Message[] = []
  for (const seq of targetSeqs) {
    const ev = options.session.eventAt(seq)
    if (!ev) continue
    if (ev.type === 'user/message') {
      targetMessages.push(ev.data)
    } else if (ev.type === 'assistant/message') {
      targetMessages.push(ev.data.message)
    }
  }

  const transcript = buildNeutralGroupTranscript(
    targetMessages,
    options.speakerByMessageId,
    options.humanDisplayName ?? 'User',
    {
      ...(options.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
      ...(options.memberDisplayNames ? { memberDisplayNames: options.memberDisplayNames } : {}),
      ...(options.roster ? { roster: options.roster } : {}),
      ...(options.humanSpeakerByMessageId
        ? { humanSpeakerByMessageId: options.humanSpeakerByMessageId }
        : {}),
    },
  )

  const effectiveParticipantLabels = mergeCompactionParticipantLabels(
    options.participantLabels,
    transcript.humanDisplayNames,
    {
      ...(options.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
      ...(options.groupId ? { groupId: options.groupId } : {}),
    },
  )

  const promptSpec = buildNeutralCompactionPrompt(transcript.text, effectiveParticipantLabels, {
    ...(options.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
  })
  let summaryText: string
  if (options.summarizeWithModel) {
    const raw = await options.summarizeWithModel({
      system: promptSpec.system,
      prompt: promptSpec.prompt,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    summaryText = sanitizeNeutralCompactionSummary(raw)
  } else {
    summaryText = buildDeterministicNeutralGroupSummary(transcript)
  }

  const compactionId = brandString<CompactionId>(randomUUID())
  const startSeq = targetSeqs[0]! as SessionSeq
  const endSeq = targetSeqs[targetSeqs.length - 1]! as SessionSeq

  const checkpointMessage = createUserMessage({
    content: [
      {
        type: 'text',
        text: summaryText,
      },
    ],
    source: compactCheckpointSource(compactionId),
  })

  const ownerTurn = options.turn ?? null
  let checkpointEvent: ReturnType<Session['append']> | undefined
  options.session.append('compaction/start', {
    compactionId,
    turn: ownerTurn,
  })
  try {
    options.session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: summaryText }],
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs: [...targetSeqs],
      shadowedTokenCount: Math.max(1, Math.ceil(transcript.text.length / 4)),
      provider: 'apsis-group-chat',
      model: options.summarizeWithModel ? 'organizer' : 'deterministic',
    })
    checkpointEvent = options.session.append('user/message', checkpointMessage, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [...targetSeqs],
    })
    options.session.append('compaction/end', {
      compactionId,
      turn: ownerTurn,
    })
  } catch (err) {
    try {
      options.session.append('compaction/end', {
        compactionId,
        turn: ownerTurn,
        error: err instanceof Error ? err.message : String(err),
      })
    } catch {
      // Best effort close
    }
    throw err
  }

  return {
    compacted: true,
    compactionId: String(compactionId),
    shadowedSeqs: targetSeqs.map(Number),
    summaryText,
    strippedPrivateRecallCount: transcript.strippedPrivateRecallCount,
    strippedReasoningBlockCount: transcript.strippedReasoningBlockCount,
    checkpointMessageId: String(checkpointMessage.id),
    ...(checkpointEvent
      ? { checkpointSeq: Number(checkpointEvent.seq), checkpointCreatedAt: checkpointEvent.time }
      : {}),
  }
}

/**
 * Build leak-free neutral third-party compaction `system` and `messages` fields for a host
 * `llm/stream` call (`purpose: 'compaction'`) targeting a group session. Works for both
 * mutable and frozen `GenerateOptions` objects.
 */
export function buildRewrittenCompactionStreamFieldsForGroup(
  options: GenerateOptions,
  speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>,
  participantLabels: readonly string[],
  humanDisplayName = 'User',
  opts?: {
    readonly hideHumanIdentity?: boolean
    readonly groupId?: string
    readonly memberDisplayNames?: readonly string[]
    readonly roster?: readonly Pick<GroupMemberInfo, 'agentId' | 'displayName'>[]
    readonly humanSpeakerByMessageId?: ReadonlyMap<string, string>
  },
): { readonly system: string; readonly messages: RequestMessage[] } | null {
  if (!Array.isArray(options.messages)) {
    return null
  }
  const transcript = buildNeutralGroupTranscript(
    options.messages,
    speakerByMessageId,
    humanDisplayName,
    opts,
  )
  const effectiveParticipantLabels = mergeCompactionParticipantLabels(
    participantLabels,
    transcript.humanDisplayNames,
    {
      ...(opts?.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
      ...(opts?.groupId ? { groupId: opts.groupId } : {}),
    },
  )
  // Upstream `compaction-basic` wraps model output in `<compacted-summary>` itself (`frameSummary`),
  // so disable `<summary>` wrapping here to avoid double-wrapped summary tags (`G-P3-01`).
  const neutral = buildNeutralCompactionPrompt(transcript.text, effectiveParticipantLabels, {
    wrapSummaryTag: false,
    ...(opts?.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
  })
  return {
    system: neutral.system,
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: neutral.prompt }],
        source: { kind: 'user' },
      }),
    ],
  }
}

/**
 * Side-channel interceptor for host `llm/stream` calls with `purpose === 'compaction'`
 * targeting a group session: rewrites unfrozen request messages into a leak-free neutral
 * third-party meeting-recorder compaction request.
 */
export function rewriteCompactionStreamOptionsForGroup(
  options: GenerateOptions,
  speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>,
  participantLabels: readonly string[],
  humanDisplayName = 'User',
  opts?: {
    readonly hideHumanIdentity?: boolean
    readonly groupId?: string
    readonly memberDisplayNames?: readonly string[]
    readonly roster?: readonly Pick<GroupMemberInfo, 'agentId' | 'displayName'>[]
    readonly humanSpeakerByMessageId?: ReadonlyMap<string, string>
  },
): boolean {
  if (Object.isFrozen(options)) {
    return false
  }
  const rewritten = buildRewrittenCompactionStreamFieldsForGroup(
    options,
    speakerByMessageId,
    participantLabels,
    humanDisplayName,
    opts,
  )
  if (!rewritten) {
    return false
  }
  options.system = rewritten.system
  options.messages = rewritten.messages
  return true
}
