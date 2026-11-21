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
import type { HistoricalSpeakerAttribution } from './projection.js'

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
    src?.kind === 'skill-catalog'
  )
}

/**
 * Strip all private memory recall messages (`apsis:memory-recall`), all `reasoning` blocks,
 * and all `system`/`developer`/`tool` blocks, and emit an explicitly attributed public
 * transcript labeled `[User]` / `[DisplayName (@agentId)]`.
 */
export function buildNeutralGroupTranscript(
  messages: readonly (Message | RequestMessage)[],
  speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>,
  humanDisplayName = 'User',
): NeutralGroupTranscriptResult {
  const cleanHuman = humanDisplayName.trim() || 'User'
  const lines: NeutralGroupTranscriptLine[] = []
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
      lines.push({
        label: isPriorCheckpoint ? '[Prior Meeting Summary]' : `[${cleanHuman}]`,
        text: body,
      })
    } else if (msg.role === 'assistant') {
      const id = 'id' in msg ? String(msg.id) : ''
      const author = id ? speakerByMessageId.get(id) : undefined
      const label = author
        ? `[${author.displayName} (@${author.agentId})]`
        : '[Assistant]'
      lines.push({ label, text: body })
    }
  }

  const text = lines.map(l => `${l.label}: ${l.text}`).join('\n')
  return {
    lines,
    text,
    strippedPrivateRecallCount,
    strippedReasoningBlockCount,
  }
}

/**
 * Construct the neutral third-party meeting-recorder compaction prompt.
 * Explicitly forbids first-person ("I"/"我") synthesis so no single persona hijacks the room.
 */
export function buildNeutralCompactionPrompt(
  transcriptText: string,
  participants: readonly string[],
): { readonly system: string; readonly prompt: string } {
  const rosterSummary = participants.length > 0 ? participants.join(', ') : 'the group participants'
  const system = [
    'You are a strictly neutral third-party meeting recorder summarizing a multi-participant group chat.',
    `Participants in this conversation: ${rosterSummary}.`,
    'Hard rules:',
    '- Always write from an objective third-person recorder perspective using explicit participant names (e.g., "User", "Liora (@liora)", "Clair (@clair)").',
    '- NEVER use first-person pronouns ("I", "me", "my", "我", "本人") to speak as any participant or assistant.',
    '- Only record facts, decisions, disagreements, preferences, and open questions that were explicitly stated in the public transcript.',
    '- NEVER invent or reference private memories that do not appear in the transcript.',
    '- Wrap the final concise structured summary inside <summary>...</summary> tags.',
  ].join('\n')

  const prompt = [
    'Condense the following public group chat transcript into a neutral third-party meeting summary wrapped in <summary>...</summary>.',
    'Include sections: Key Topics, Participant Positions & Consensus, Decisions & Open Questions.',
    '',
    '### Public Group Transcript',
    transcriptText || '(empty transcript)',
  ].join('\n')

  return { system, prompt }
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
  readonly participantLabels: readonly string[]
  readonly humanDisplayName?: string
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
  )

  const promptSpec = buildNeutralCompactionPrompt(transcript.text, options.participantLabels)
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
        text: `Neutral third-party summary of earlier group conversation:\n\n${summaryText}`,
      },
    ],
    source: compactCheckpointSource(compactionId),
  })

  options.session.append('compaction/start', {
    compactionId,
    turn: null,
  })
  try {
    options.session.append('user/message', checkpointMessage, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [...targetSeqs],
    })
    options.session.append('compaction/end', {
      compactionId,
      turn: null,
    })
  } catch (err) {
    try {
      options.session.append('compaction/end', {
        compactionId,
        turn: null,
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
): boolean {
  if (Object.isFrozen(options) || !Array.isArray(options.messages)) {
    return false
  }
  const transcript = buildNeutralGroupTranscript(
    options.messages,
    speakerByMessageId,
    humanDisplayName,
  )
  const neutral = buildNeutralCompactionPrompt(transcript.text, participantLabels)
  options.system = neutral.system
  options.messages = [
    createUserMessage({
      content: [{ type: 'text', text: neutral.prompt }],
      source: { kind: 'user' },
    }),
  ]
  return true
}
