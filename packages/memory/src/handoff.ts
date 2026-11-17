import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { extractAtomicItems, parseAtomicDocument } from './parser/atomic-items.js'
import type { HandoffSessionEntry } from './types.js'

const HANDOFF_HEADING_RE = /^##\s+Session\s+`([^`]+)`(?:\s+·\s+(.*))?$/u
const HANDOFF_META_RE = /^<!--\s*handoff\s+session:([^\s]+)\s+seq:(\d+)\s+updated_at:([^\s]+)\s*-->$/u
const SUMMARY_LINE_RE = /^-\s+Summary:\s*(.+)$/u
const OPEN_THREADS_LINE_RE = /^-\s+Open Threads:\s*(.+)$/u

export interface HandoffDocument {
  readonly entries: readonly HandoffSessionEntry[]
}

export function parseHandoffDocument(markdown: string): HandoffDocument {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const entries: HandoffSessionEntry[] = []

  let i = 0
  while (i < lines.length) {
    const headingMatch = HANDOFF_HEADING_RE.exec(lines[i]?.trim() ?? '')
    if (!headingMatch) {
      i += 1
      continue
    }

    const headingSessionId = headingMatch[1] ?? ''
    const title = (headingMatch[2] ?? 'Conversation').trim()
    i += 1

    let sessionId = headingSessionId
    let lastEventSeq = 0
    let updatedAt = new Date(0).toISOString()
    let summary = ''
    let openThreads: string | undefined

    while (i < lines.length && !HANDOFF_HEADING_RE.test(lines[i]?.trim() ?? '')) {
      const line = (lines[i] ?? '').trim()
      const metaMatch = HANDOFF_META_RE.exec(line)
      if (metaMatch) {
        sessionId = metaMatch[1] ?? sessionId
        lastEventSeq = Number(metaMatch[2] ?? 0)
        updatedAt = metaMatch[3] ?? updatedAt
      } else {
        const sumMatch = SUMMARY_LINE_RE.exec(line)
        if (sumMatch?.[1]) {
          summary = sumMatch[1].trim()
        } else {
          const openMatch = OPEN_THREADS_LINE_RE.exec(line)
          if (openMatch?.[1]) {
            openThreads = openMatch[1].trim()
          }
        }
      }
      i += 1
    }

    if (sessionId && summary) {
      entries.push({
        sessionId,
        title,
        updatedAt,
        lastEventSeq,
        summary,
        ...(openThreads ? { openThreads } : {}),
      })
    }
  }

  return { entries }
}

export function serializeHandoffDocument(doc: HandoffDocument): string {
  const lines: string[] = ['# Multi-Session Handoff']

  for (const entry of doc.entries) {
    const cleanTitle = entry.title.replace(/\r?\n/g, ' ').trim() || 'Conversation'
    const cleanSummary = entry.summary.replace(/\r?\n/g, ' ').trim()
    lines.push('')
    lines.push(`## Session \`${entry.sessionId}\` · ${cleanTitle}`)
    lines.push(
      `<!-- handoff session:${entry.sessionId} seq:${String(Math.max(0, Math.floor(entry.lastEventSeq)))} updated_at:${entry.updatedAt} -->`,
    )
    lines.push(`- Summary: ${cleanSummary}`)
    if (entry.openThreads) {
      lines.push(`- Open Threads: ${entry.openThreads.replace(/\r?\n/g, ' ').trim()}`)
    }
  }

  return `${lines.join('\n')}\n`
}

export function upsertHandoffEntry(
  doc: HandoffDocument,
  nextEntry: HandoffSessionEntry,
  maxEntries = 5,
): HandoffDocument {
  const filtered = doc.entries.filter(e => e.sessionId !== nextEntry.sessionId)
  const merged = [nextEntry, ...filtered].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return {
    entries: merged.slice(0, Math.max(1, maxEntries)),
  }
}

export function removeHandoffEntry(doc: HandoffDocument, sessionId: string): HandoffDocument {
  return {
    entries: doc.entries.filter(e => e.sessionId !== sessionId),
  }
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join(' ')
    .replace(/<compacted-summary>|<\/compacted-summary>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateClean(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

/**
 * Deterministic source-filter that strips injected transient recall blocks (`apsis:memory-recall`),
 * runtime contexts, and compaction checkpoints before extracting session handoff or Dreaming input.
 */
export function filterAuthenticConversationMessages(messages: readonly Message[]): Message[] {
  return messages.filter(msg => {
    if (msg.role === 'user') {
      const kind = (msg.source as { kind?: string } | undefined)?.kind
      if (
        kind === 'apsis:memory-recall' ||
        kind === 'runtime-context' ||
        kind === 'compact-checkpoint' ||
        kind === 'tool-registry'
      ) {
        return false
      }
    }
    return true
  })
}

/**
 * Zero-LLM deterministic handoff extractor used for lazy startup catch-up and turn-end fallback.
 */
export function buildDeterministicSessionHandoff(options: {
  readonly sessionId: string
  readonly title?: string
  readonly messages: readonly Message[]
  readonly lastEventSeq: number
  readonly nowIso?: string
}): HandoffSessionEntry | null {
  const authentic = filterAuthenticConversationMessages(options.messages)
  if (authentic.length === 0) return null

  const userTexts: string[] = []
  const assistantTexts: string[] = []

  for (const msg of authentic) {
    if (msg.role === 'user') {
      const t = extractTextFromBlocks(msg.content)
      if (t) userTexts.push(t)
    } else if (msg.role === 'assistant') {
      const t = extractTextFromBlocks(msg.content)
      if (t) assistantTexts.push(t)
    }
  }

  if (userTexts.length === 0 && assistantTexts.length === 0) return null

  const latestUser = userTexts[userTexts.length - 1] ?? ''
  const latestAssistant = assistantTexts[assistantTexts.length - 1] ?? ''
  const inferredTitle = options.title?.trim() || truncateClean(latestUser || 'Active Session', 42)

  const summaryParts: string[] = []
  if (latestUser) {
    summaryParts.push(`User: ${truncateClean(latestUser, 140)}`)
  }
  if (latestAssistant) {
    summaryParts.push(`Latest outcome: ${truncateClean(latestAssistant, 160)}`)
  }

  return {
    sessionId: options.sessionId,
    title: inferredTitle,
    updatedAt: options.nowIso ?? new Date().toISOString(),
    lastEventSeq: options.lastEventSeq,
    summary: summaryParts.join(' | '),
  }
}

/**
 * Zero-cost reuse of DSH `compaction/summary` event (`<compacted-summary>`) to refresh `HANDOFF.md`.
 */
export function buildHandoffFromCompactionSummary(options: {
  readonly sessionId: string
  readonly title?: string
  readonly summaryBlocks: readonly ContentBlock[]
  readonly shadowedSeqs: readonly number[]
  readonly fallbackSeq: number
  readonly nowIso?: string
}): HandoffSessionEntry | null {
  const text = extractTextFromBlocks(options.summaryBlocks)
  if (!text) return null

  const maxShadowed =
    options.shadowedSeqs.length > 0 ? Math.max(...options.shadowedSeqs) : options.fallbackSeq

  return {
    sessionId: options.sessionId,
    title: options.title?.trim() || 'Compacted Session',
    updatedAt: options.nowIso ?? new Date().toISOString(),
    lastEventSeq: Math.max(maxShadowed, options.fallbackSeq),
    summary: truncateClean(text, 280),
  }
}

export interface FrozenMemoryPromptInput {
  readonly sharedFactsMarkdown?: string
  readonly coreMarkdown: string
  readonly handoffDoc: HandoffDocument
  readonly currentSessionId: string
  readonly soloAwaySummary?: string | null
  /** Hard ceiling on `CORE.md` lines (`<= 200` per spec §3.1). */
  readonly maxCoreLines?: number
}

/**
 * Build the session-frozen system prompt snapshot (`interpolate: false` safe) protecting Prefix KV Cache.
 */
export function buildFrozenMemoryPromptSection(input: FrozenMemoryPromptInput): string {
  const sections: string[] = []
  const maxCoreLines = Math.max(20, input.maxCoreLines ?? 200)

  if (input.sharedFactsMarkdown) {
    const activeShared = extractAtomicItems(parseAtomicDocument(input.sharedFactsMarkdown), {
      includeInvalidated: false,
    })
    if (activeShared.length > 0) {
      sections.push(
        `### Shared Environment & Project Facts\n${activeShared.map(i => `- ${i.text}`).join('\n')}`,
      )
    }
  }

  const trimmedCore = input.coreMarkdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter(line => !/^#\s+Core Memory Snapshot\s*$/i.test(line.trim()))
    .join('\n')
    .trim()

  if (trimmedCore.length > 0) {
    const coreLines = trimmedCore.split('\n').slice(0, maxCoreLines)
    sections.push(`### Core Memory\n${coreLines.join('\n')}`)
  }

  const recentOtherSessions = input.handoffDoc.entries
    .filter(e => e.sessionId !== input.currentSessionId)
    .slice(0, 2)

  if (recentOtherSessions.length > 0) {
    const handoffBullets = recentOtherSessions.map(
      e =>
        `- [${e.updatedAt.slice(0, 16).replace('T', ' ')} · ${e.title}] ${e.summary}${
          e.openThreads ? ` (Open: ${e.openThreads})` : ''
        }`,
    )
    sections.push(`### Recent Cross-Session Handoff\n${handoffBullets.join('\n')}`)
  }

  if (input.soloAwaySummary) {
    sections.push(`### Notes While Away\n- ${input.soloAwaySummary}`)
  }

  if (sections.length === 0) return ''
  return `<apsis-memory-snapshot>\n${sections.join('\n\n')}\n</apsis-memory-snapshot>`
}
