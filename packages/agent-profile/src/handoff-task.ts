import type { Context } from '@deepseek-ai/cordis'
import { mediaLabel, mediaMime } from '@apsis-ai/core-infra/media'
import { createUserMessage, type ContentBlock, type Message, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { TaskHandoffRecord } from './types.js'

export interface ApsisTaskHandoffMessageSource {
  readonly kind: 'apsis:task-handoff'
  readonly form: 'notice'
  readonly summary: string
  readonly fromSessionId: string
  readonly agentId: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'apsis:task-handoff': ApsisTaskHandoffMessageSource
  }
}

function extractTextFromBlocks(blocks: readonly ContentBlock[] | undefined): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const b of blocks) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      const t = b.text.trim()
      if (t) parts.push(t)
    } else if (b?.type === 'file' && mediaMime(b.attachment.name)) {
      parts.push(mediaLabel(b.attachment))
    }
  }
  return parts.join('\n').trim()
}

function truncateLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(20, maxChars - 1))}…`
}

/**
 * Pure deterministic fallback summarizer for `handoffToTaskSession`:
 * preserves the latest active `compact-checkpoint` (so compacted long-chat goals and
 * constraints survive handoff) followed by recent genuine user/assistant dialogue turns,
 * while filtering out internal recall/catalog/notice injections.
 */
export function buildDeterministicChatSummary(
  messages: readonly Message[],
  options: { readonly maxTurns?: number; readonly maxTotalChars?: number } = {},
): string {
  const maxEntries = Math.max(2, (options.maxTurns ?? 6) * 2)
  const maxChars = Math.max(300, options.maxTotalChars ?? 1600)

  let latestCheckpoint = ''
  const dialogue: { readonly role: 'User' | 'Assistant'; readonly text: string }[] = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.role === 'user') {
      const srcKind = (msg.source as { kind?: string } | undefined)?.kind
      if (srcKind === 'compact-checkpoint') {
        const rawCheckpoint = extractTextFromBlocks(msg.content)
          .replace(/<\/?compacted-summary>/gi, '')
          .trim()
        if (rawCheckpoint) {
          latestCheckpoint = rawCheckpoint
        }
        continue
      }
      if (srcKind && srcKind !== 'user' && srcKind !== 'retry') continue
      const text = extractTextFromBlocks(msg.content)
      if (text) dialogue.push({ role: 'User', text })
    } else if (msg.role === 'assistant') {
      const text = extractTextFromBlocks(msg.content)
      if (text) dialogue.push({ role: 'Assistant', text })
    }
  }

  if (dialogue.length === 0 && !latestCheckpoint) {
    return 'Handoff from previous chat session (no prior dialogue messages recorded).'
  }

  const lines: string[] = []
  let usedChars = 0
  if (latestCheckpoint) {
    const checkpointBudget = dialogue.length > 0 ? Math.min(800, Math.floor(maxChars * 0.5)) : maxChars
    const checkpointLine = `- **Prior Context (Compacted)**: ${truncateLine(latestCheckpoint, checkpointBudget)}`
    lines.push(checkpointLine)
    usedChars += checkpointLine.length + 1
  }

  const tail = dialogue.slice(-maxEntries)
  for (const entry of tail) {
    const line = `- **${entry.role}**: ${truncateLine(entry.text, 280)}`
    if (usedChars + line.length > maxChars && lines.length > 0) break
    lines.push(line)
    usedChars += line.length + 1
  }
  return lines.join('\n')
}

export const DEFAULT_TASK_HANDOFF_SUMMARY_TIMEOUT_MS = 15_000

export async function summarizeSessionForTaskHandoff(options: {
  readonly ctx: Context
  readonly agentId: string
  readonly messages: readonly Message[]
  readonly note?: string
  readonly useAuxiliaryLlm?: boolean
  readonly timeoutMs?: number
}): Promise<string> {
  const deterministic = buildDeterministicChatSummary(options.messages)
  if (options.useAuxiliaryLlm === false || options.messages.length === 0) {
    return deterministic
  }

  const coreInfra = (
    options.ctx as unknown as {
      get(k: 'apsisCoreInfra'): Context['apsisCoreInfra'] | undefined
    }
  ).get('apsisCoreInfra')
  if (!coreInfra) return deterministic

  // Only attempt auxiliary LLM summarization when a route is actually configured/resolvable,
  // with a realistic foreground timeout (`A-P2-06`) and `budgetClass: 'foreground'` (§5-②).
  const route = coreInfra.resolveModelSlot('judge')
  if (!route) return deterministic

  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_TASK_HANDOFF_SUMMARY_TIMEOUT_MS)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Task handoff summary timeout')), timeoutMs)
  timer.unref?.()

  try {
    const res = await coreInfra.invokeAuxiliaryModel({
      category: 'agent:handoff',
      budgetClass: 'foreground',
      slot: 'judge',
      scopeKey: `agent:${options.agentId}`,
      system:
        'Summarize the key goals, decisions, constraints, and open action items from this conversation so a newly opened Task Mode session can immediately continue or execute them. Output concise bullet points in the same language and script as the conversation (never translate; max 250 words).',
      prompt: [
        '<conversation-excerpt>',
        deterministic,
        '</conversation-excerpt>',
        ...(options.note?.trim()
          ? [`<user-handoff-note>\n${options.note.trim()}\n</user-handoff-note>`]
          : []),
      ].join('\n\n'),
      temperature: 0.2,
      signal: controller.signal,
    })
    const cleaned = res.text
      .replace(/<think>[\s\S]*?<\/think>/giu, '')
      .trim()
    return cleaned.length > 0 ? cleaned.slice(0, 2000) : deterministic
  } catch {
    return deterministic
  } finally {
    clearTimeout(timer)
  }
}

export function buildTaskHandoffNoticeMessage(record: TaskHandoffRecord): UserMessage {
  const lines = [
    `<apsis-task-handoff from_session="${record.fromSessionId}" agent="${record.agentId}" created_at="${record.createdAt}">`,
    'Context carried over from your previous Chat Mode discussion with the user:',
    record.summary.trim(),
    ...(record.note?.trim() ? ['', `Task Handoff Note: ${record.note.trim()}`] : []),
    '</apsis-task-handoff>',
  ]
  const summaryOneLine = record.note?.trim()
    ? `Task handoff from ${record.fromSessionId.slice(0, 8)}: ${record.note.trim().slice(0, 120)}`
    : `Task handoff context from chat session ${record.fromSessionId.slice(0, 8)}`
  return createUserMessage({
    source: {
      kind: 'apsis:task-handoff',
      form: 'notice',
      summary: summaryOneLine,
      fromSessionId: record.fromSessionId,
      agentId: record.agentId,
    },
    content: [{ type: 'text', text: lines.join('\n') }],
  })
}
