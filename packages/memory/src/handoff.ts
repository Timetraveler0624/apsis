import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { extractAtomicItems, parseAtomicDocument } from './parser/atomic-items.js'
import { sanitizeSecrets } from './sanitizer.js'
import { computeJournalDate } from './layout.js'
import type { HandoffSessionEntry, JournalEntry, RecentJournalNote } from './types.js'

const HANDOFF_HEADING_RE = /^##\s+Session\s+`([^`]+)`(?:\s+·\s+(.*))?$/u
const HANDOFF_META_RE = /^<!--\s*handoff\s+session:([^\s]+)\s+seq:(\d+)\s+updated_at:([^\s]+)\s*-->$/u
const COMPACTED_LINE_RE = /^-\s+Compacted Context:\s*(.+)$/u
const SUMMARY_LINE_RE = /^-\s+Summary:\s*(.+)$/u
const OPEN_THREADS_LINE_RE = /^-\s+Open Threads:\s*(.+)$/u

export interface HandoffDocument {
  readonly entries: readonly HandoffSessionEntry[]
}

export function parseHandoffDocument(markdown: string): HandoffDocument {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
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
    let compactedSummary: string | undefined
    let openThreads: string | undefined

    while (i < lines.length && !HANDOFF_HEADING_RE.test(lines[i]?.trim() ?? '')) {
      const line = (lines[i] ?? '').trim()
      const metaMatch = HANDOFF_META_RE.exec(line)
      if (metaMatch) {
        sessionId = metaMatch[1] ?? sessionId
        lastEventSeq = Number(metaMatch[2] ?? 0)
        updatedAt = metaMatch[3] ?? updatedAt
      } else {
        const compMatch = COMPACTED_LINE_RE.exec(line)
        if (compMatch?.[1]) {
          compactedSummary = compMatch[1].trim()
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
      }
      i += 1
    }

    if (sessionId && (summary || compactedSummary)) {
      entries.push({
        sessionId,
        title,
        updatedAt,
        lastEventSeq,
        summary: summary || compactedSummary || '',
        ...(compactedSummary ? { compactedSummary } : {}),
        ...(openThreads ? { openThreads } : {}),
      })
    }
  }

  return { entries }
}

export function serializeHandoffDocument(doc: HandoffDocument): string {
  const lines: string[] = ['# Multi-Session Handoff']

  for (const entry of doc.entries) {
    const cleanTitle =
      sanitizeSecrets(entry.title).sanitizedText.replace(/\r?\n/g, ' ').trim() || 'Conversation'
    const cleanSummary = sanitizeSecrets(entry.summary).sanitizedText.replace(/\r?\n/g, ' ').trim()
    const cleanCompacted = entry.compactedSummary
      ? sanitizeSecrets(entry.compactedSummary).sanitizedText.replace(/\r?\n/g, ' ').trim()
      : undefined
    const cleanOpenThreads = entry.openThreads
      ? sanitizeSecrets(entry.openThreads).sanitizedText.replace(/\r?\n/g, ' ').trim()
      : undefined
    lines.push('')
    lines.push(`## Session \`${entry.sessionId}\` · ${cleanTitle}`)
    lines.push(
      `<!-- handoff session:${entry.sessionId} seq:${String(Math.max(0, Math.floor(entry.lastEventSeq)))} updated_at:${entry.updatedAt} -->`,
    )
    if (cleanCompacted) {
      lines.push(`- Compacted Context: ${cleanCompacted}`)
    }
    if (cleanSummary && cleanSummary !== cleanCompacted) {
      lines.push(`- Summary: ${cleanSummary}`)
    } else if (!cleanCompacted && cleanSummary) {
      lines.push(`- Summary: ${cleanSummary}`)
    }
    if (cleanOpenThreads) {
      lines.push(`- Open Threads: ${cleanOpenThreads}`)
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Upsert a session entry into `HANDOFF.md` while preserving `compactedSummary` across subsequent
 * deterministic turn-end updates (preventing turn-end refresh from erasing compaction summaries!).
 */
export function upsertHandoffEntry(
  doc: HandoffDocument,
  nextEntry: HandoffSessionEntry,
  maxEntries = 5,
): HandoffDocument {
  const prev = doc.entries.find(e => e.sessionId === nextEntry.sessionId)
  const filtered = doc.entries.filter(e => e.sessionId !== nextEntry.sessionId)

  const preservedCompacted = nextEntry.compactedSummary ?? prev?.compactedSummary
  const preservedOpenThreads = nextEntry.openThreads ?? prev?.openThreads
  const preservedTitle =
    nextEntry.title === 'Compacted Session' && prev?.title ? prev.title : nextEntry.title

  const combinedEntry: HandoffSessionEntry = {
    sessionId: nextEntry.sessionId,
    title: preservedTitle,
    updatedAt: nextEntry.updatedAt,
    lastEventSeq: Math.max(prev?.lastEventSeq ?? 0, nextEntry.lastEventSeq),
    summary: nextEntry.summary,
    ...(preservedCompacted ? { compactedSummary: preservedCompacted } : {}),
    ...(preservedOpenThreads ? { openThreads: preservedOpenThreads } : {}),
  }

  const merged = [combinedEntry, ...filtered].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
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
 * Format an ISO timestamp in local system wall-clock time with explicit UTC offset
 * (e.g. `2026-11-18 07:45 UTC+8`) so the model never misreads UTC timestamps as the previous night.
 */
export function formatLocalTimestampWithOffset(isoString: string): string {
  const parsed = new Date(isoString)
  if (Number.isNaN(parsed.getTime())) {
    return isoString.slice(0, 16).replace('T', ' ')
  }
  const pad = (n: number): string => String(n).padStart(2, '0')
  const yyyy = parsed.getFullYear()
  const mm = pad(parsed.getMonth() + 1)
  const dd = pad(parsed.getDate())
  const hh = pad(parsed.getHours())
  const min = pad(parsed.getMinutes())

  const offsetMin = -parsed.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  const offH = Math.floor(absMin / 60)
  const offM = absMin % 60
  const tzLabel = offM === 0 ? `UTC${sign}${String(offH)}` : `UTC${sign}${String(offH)}:${pad(offM)}`

  return `${String(yyyy)}-${mm}-${dd} ${hh}:${min} ${tzLabel}`
}

/**
 * Strict positive allowlist for authentic human-authored DSH `UserMessage` sources.
 * Any internal/plugin-injected `user` envelope (runtime time samplers, `runtime-context`,
 * `skill-catalog`, `tool-registry`, `apsis:memory-recall`, `compact-checkpoint`, trigger wakes,
 * or future DSH system envelopes) is automatically excluded without maintaining an endless denylist.
 */
export function isAuthenticHumanUserSourceKind(kind: string | undefined): boolean {
  return kind === 'user' || kind === 'retry'
}

/**
 * Deterministic source-filter that retains ONLY authentic human conversation turns and assistant
 * replies before extracting session handoff or Dreaming input.
 */
export function filterAuthenticConversationMessages(messages: readonly Message[]): Message[] {
  return messages.filter(msg => {
    if (msg.role === 'user') {
      const kind = (msg.source as { kind?: string } | undefined)?.kind
      return isAuthenticHumanUserSourceKind(kind)
    }
    return true
  })
}

function extractCompactTriggerWakeLabel(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== 'user') continue
    const src = msg.source as
      | {
          readonly kind?: string
          readonly wakeKind?: unknown
          readonly label?: unknown
          readonly ruleName?: unknown
        }
      | undefined
    if (src?.kind !== 'apsis:trigger-wake') continue
    const parts: string[] = []
    if (typeof src.wakeKind === 'string' && src.wakeKind.trim()) {
      parts.push(src.wakeKind.trim())
    }
    // Prefer trusted configured `ruleName` over legacy `label` so untrusted webhook/probe summaries
    // never bypass `<untrusted-trigger-data>` into cross-session `HANDOFF.md` / system prompts.
    const label =
      typeof src.ruleName === 'string' && src.ruleName.trim()
        ? src.ruleName.trim()
        : typeof src.label === 'string' && src.label.trim()
          ? src.label.trim()
          : ''
    if (label && !parts.includes(label)) {
      parts.push(label)
    }
    return parts.length > 0 ? parts.join(' · ') : 'system_trigger'
  }
  return ''
}

function sanitizeInlineText(raw: string): string {
  return sanitizeSecrets(raw)
    .sanitizedText.replace(/<compacted-summary>|<\/compacted-summary>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildSanitizedDeterministicHandoff(options: {
  readonly sessionId: string
  readonly title?: string
  readonly latestUser: string
  readonly latestAssistant: string
  readonly latestTriggerWakeLabel: string
  readonly lastEventSeq: number
  readonly nowIso?: string
}): HandoffSessionEntry | null {
  // Always run credential sanitization BEFORE truncation so a secret spanning the truncation
  // boundary can never be split in half and escape regex detection (`M02`).
  const sanitizedUser = sanitizeInlineText(options.latestUser)
  const sanitizedAssistant = sanitizeInlineText(options.latestAssistant)
  const sanitizedTriggerWakeLabel = sanitizedUser ? '' : sanitizeInlineText(options.latestTriggerWakeLabel)
  if (!sanitizedUser && !sanitizedAssistant && !sanitizedTriggerWakeLabel) return null

  const sanitizedExplicitTitle = options.title ? sanitizeInlineText(options.title) : ''
  const inferredTitle =
    sanitizedExplicitTitle ||
    truncateClean(sanitizedUser || sanitizedTriggerWakeLabel || 'Active Session', 42)

  const summaryParts: string[] = []
  if (sanitizedUser) {
    summaryParts.push(`User: ${truncateClean(sanitizedUser, 140)}`)
  } else if (sanitizedTriggerWakeLabel) {
    summaryParts.push(`System trigger: ${truncateClean(sanitizedTriggerWakeLabel, 100)}`)
  }
  if (sanitizedAssistant) {
    summaryParts.push(`Latest outcome: ${truncateClean(sanitizedAssistant, 160)}`)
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
 * Zero-LLM deterministic handoff extractor from event-sequence-verified allowed closed turns
 * (excluding `disabled-window`, unclosed open turns, and superseded/system envelopes — `M01`).
 */
export function buildDeterministicSessionHandoffFromTurns(options: {
  readonly sessionId: string
  readonly title?: string
  readonly turns: readonly {
    readonly userText: string
    readonly assistantText: string
    readonly systemWakeLabel?: string
    readonly endEventSeq: number
  }[]
  readonly lastEventSeq: number
  readonly nowIso?: string
}): HandoffSessionEntry | null {
  if (options.turns.length === 0) return null

  let latestUser = ''
  let latestAssistant = ''
  let latestTriggerWakeLabel = ''
  for (const turn of options.turns) {
    const u = turn.userText.trim()
    if (u) latestUser = u
    const a = turn.assistantText.trim()
    if (a) latestAssistant = a
    const wake = turn.systemWakeLabel?.trim() ?? ''
    if (wake) latestTriggerWakeLabel = wake
  }

  return buildSanitizedDeterministicHandoff({
    sessionId: options.sessionId,
    ...(options.title !== undefined ? { title: options.title } : {}),
    latestUser,
    latestAssistant,
    latestTriggerWakeLabel,
    lastEventSeq: options.lastEventSeq,
    ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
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
  const latestTriggerWakeLabel = latestUser ? '' : extractCompactTriggerWakeLabel(options.messages)

  return buildSanitizedDeterministicHandoff({
    sessionId: options.sessionId,
    ...(options.title !== undefined ? { title: options.title } : {}),
    latestUser,
    latestAssistant,
    latestTriggerWakeLabel,
    lastEventSeq: options.lastEventSeq,
    ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
  })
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
  const rawText = extractTextFromBlocks(options.summaryBlocks)
  if (!rawText) return null
  const text = sanitizeInlineText(rawText)
  if (!text) return null

  const maxShadowed =
    options.shadowedSeqs.length > 0 ? Math.max(...options.shadowedSeqs) : options.fallbackSeq
  const cleanCompacted = truncateClean(text, 280)
  const cleanTitle = options.title ? sanitizeInlineText(options.title) : ''

  return {
    sessionId: options.sessionId,
    title: cleanTitle || 'Compacted Session',
    updatedAt: options.nowIso ?? new Date().toISOString(),
    lastEventSeq: Math.max(maxShadowed, options.fallbackSeq),
    summary: cleanCompacted,
    compactedSummary: cleanCompacted,
  }
}

export const SHARED_FACTS_SECTION_HEADING = '### Shared Environment & Project Facts'
const SHARED_FACTS_SECTION_RE = /^###?\s+(?:Shared Environment & Project Facts|Shared Facts)\s*$/mu

/**
 * Returns true if a serialized `<apsis-memory-snapshot>` contains a shared-facts section
 * (matching both the current `### Shared Environment & Project Facts` heading and legacy `## Shared Facts`).
 */
export function hasSharedFactsSection(snapshot: string): boolean {
  return SHARED_FACTS_SECTION_RE.test(snapshot)
}

export interface ParsedFrozenMemoryPrompt {
  readonly sharedFacts: readonly string[]
  readonly coreMarkdown: string
  readonly coreLineCount: number
  readonly handoffEntries: readonly string[]
  readonly soloAwaySummary: string | null
  readonly recentJournal?: RecentJournalNote | null
}

type SnapshotSectionKey = 'shared' | 'core' | 'handoff' | 'solo' | 'journal' | 'guide'

const KNOWN_SNAPSHOT_SECTION_HEADINGS: ReadonlyArray<{
  readonly key: SnapshotSectionKey
  readonly pattern: RegExp
}> = [
  { key: 'shared', pattern: SHARED_FACTS_SECTION_RE },
  { key: 'core', pattern: /^###\s+Core Memory\s*$/u },
  { key: 'handoff', pattern: /^###\s+Recent Cross-Session Handoff\s*$/u },
  { key: 'journal', pattern: /^###\s+Recent Journal Note\s*$/u },
  { key: 'solo', pattern: /^###\s+Notes While Away\s*$/u },
  { key: 'guide', pattern: /^###\s+Memory Recall & Tool Discipline\s*$/u },
]

function extractBulletItems(lines: readonly string[]): string[] {
  const items: string[] = []
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('- ')) {
      const body = trimmed.slice(2).trim()
      if (body) items.push(body)
    } else if (items.length > 0) {
      items[items.length - 1] = `${items[items.length - 1]}\n${trimmed}`
    } else {
      items.push(trimmed)
    }
  }
  return items
}

/**
 * Parse a committed or preview `<apsis-memory-snapshot>` back into structured user-facing sections,
 * preserving nested headings inside `CORE.md` while stripping internal tool-discipline instructions.
 */
export function parseFrozenMemoryPromptSection(snapshot: string): ParsedFrozenMemoryPrompt {
  const normalized = snapshot
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/^<apsis-memory-snapshot>\s*\n?/u, '')
    .replace(/\n?<\/apsis-memory-snapshot>\s*$/u, '')
    .trim()

  if (!normalized) {
    return {
      sharedFacts: [],
      coreMarkdown: '',
      coreLineCount: 0,
      handoffEntries: [],
      soloAwaySummary: null,
    }
  }

  const buckets: Record<SnapshotSectionKey, string[]> = {
    shared: [],
    core: [],
    handoff: [],
    solo: [],
    journal: [],
    guide: [],
  }

  let activeSection: SnapshotSectionKey | null = null
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim()
    const matched = KNOWN_SNAPSHOT_SECTION_HEADINGS.find(entry => entry.pattern.test(trimmed))
    if (matched) {
      activeSection = matched.key
      continue
    }
    if (activeSection) {
      buckets[activeSection].push(line)
    }
  }

  const sharedFacts = extractBulletItems(buckets.shared)
  const coreMarkdown = buckets.core.join('\n').trim()
  const coreLineCount = coreMarkdown
    ? coreMarkdown.split('\n').filter(line => line.trim().length > 0).length
    : 0
  const handoffEntries = extractBulletItems(buckets.handoff)
  const note = /^- \[(\d{4}-\d{2}-\d{2})\] (.+)$/u.exec(buckets.journal[0] ?? '')
  const soloItems = extractBulletItems(buckets.solo)
  const soloAwaySummary = soloItems.length > 0 ? soloItems.join('\n') : null

  return {
    sharedFacts,
    coreMarkdown,
    coreLineCount,
    handoffEntries,
    soloAwaySummary,
    ...(note?.[1] && note[2] ? { recentJournal: { date: note[1], text: note[2] } } : {}),
  }
}

export interface FrozenMemoryPromptInput {
  /** Null freezes the absence of a note. Undefined permits selection from the live journal. */
  readonly committedJournal?: RecentJournalNote | null
  /** Lazy, newest first, including reverse paragraph order for the same day. */
  readonly journalEntries?: Iterable<Pick<JournalEntry, 'date' | 'text' | 'src'>>
  readonly todayDate?: string
  readonly sharedFactsMarkdown?: string
  readonly coreMarkdown: string
  readonly handoffDoc: HandoffDocument
  readonly currentSessionId: string
  readonly soloAwaySummary?: string | null
  /** Hard ceiling on `CORE.md` lines (`<= 200` per spec §3.1). */
  readonly maxCoreLines?: number
  /** Hard ceiling on `shared/facts.md` items (`<= 80`). */
  readonly maxSharedItems?: number
  /** Append concise anti-duplicate recall & active write tool discipline (`interpolate: false` safe). */
  readonly includeUsageGuide?: boolean
  readonly sessionMode?: 'write' | 'readonly'
}

/**
 * Build the session-frozen system prompt snapshot (`interpolate: false` safe) protecting Prefix KV Cache.
 */
export function buildFrozenMemoryPromptSection(input: FrozenMemoryPromptInput): string {
  const sections: string[] = []
  const maxCoreLines = Math.max(20, input.maxCoreLines ?? 200)
  const maxSharedItems = Math.max(1, input.maxSharedItems ?? 12)

  if (input.sharedFactsMarkdown) {
    const isPinned = (meta?: Readonly<Record<string, string>>): boolean =>
      meta?.pinned === 'true' || meta?.pinned === '1'
    const isManualSharedFact = (item: {
      readonly src: readonly string[]
      readonly extraMeta?: Readonly<Record<string, string>>
    }): boolean =>
      item.extraMeta?.origin === 'manual' ||
      item.extraMeta?.origin === 'remember' ||
      item.src.includes('manual')

    // Keep the always-on cross-agent prompt header lean: only pinned, user-authored (`manual` / UI `remember`),
    // or multi-session confirmed (`proof >= 2`) shared facts belong in every partner's frozen header.
    // Single-observation Dreaming shared facts stay indexed and surface on demand via `<apsis-memory-recall>`.
    const activeShared = extractAtomicItems(parseAtomicDocument(input.sharedFactsMarkdown), {
      includeInvalidated: false,
    })
      .filter(item => isPinned(item.extraMeta) || isManualSharedFact(item) || (item.proof ?? 1) >= 2)
      .sort(
        (a, b) =>
          Number(isPinned(b.extraMeta)) - Number(isPinned(a.extraMeta)) ||
          Number(isManualSharedFact(b)) - Number(isManualSharedFact(a)) ||
          (b.proof ?? 1) - (a.proof ?? 1) ||
          b.since.localeCompare(a.since),
      )
      .slice(0, maxSharedItems)
    if (activeShared.length > 0) {
      sections.push(
        `${SHARED_FACTS_SECTION_HEADING}\n${activeShared.map(i => `- ${i.text}`).join('\n')}`,
      )
    }
  }

  const trimmedCore = input.coreMarkdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter(line => !/^#\s+Core Memory Snapshot\s*$/i.test(line.trim()))
    .join('\n')
    .trim()

  if (trimmedCore.length > 0) {
    const coreLines = trimmedCore.split('\n').slice(0, maxCoreLines)
    sections.push(`### Core Memory\n${coreLines.join('\n')}`)
  }

  const normalizedCurrentSid = input.currentSessionId.trim().replace(/^s_/, '')
  const recentOtherSessions = input.handoffDoc.entries
    .filter(e => e.sessionId.trim().replace(/^s_/, '') !== normalizedCurrentSid)
    .slice(0, 2)

  if (recentOtherSessions.length > 0) {
    const handoffBullets = recentOtherSessions.map(e => {
      const timeStr = formatLocalTimestampWithOffset(e.updatedAt)
      // Re-sanitize on-disk handoff fields prior to model injection (`M02`) so even legacy
      // pre-fix HANDOFF.md entries can never leak credentials into subsequent requests.
      const safeTitle = sanitizeInlineText(e.title) || 'Conversation'
      const safeCompacted = e.compactedSummary ? sanitizeInlineText(e.compactedSummary) : ''
      const safeSummary = e.summary ? sanitizeInlineText(e.summary) : ''
      const safeOpenThreads = e.openThreads ? sanitizeInlineText(e.openThreads) : ''
      const bodyParts: string[] = []
      if (safeCompacted) {
        bodyParts.push(safeCompacted)
      }
      if (safeSummary && safeSummary !== safeCompacted) {
        bodyParts.push(safeSummary)
      }
      return `- [${timeStr} · ${safeTitle}] ${bodyParts.join(' — ')}${
        safeOpenThreads ? ` (Open: ${safeOpenThreads})` : ''
      }`
    })
    sections.push(`### Recent Cross-Session Handoff\n${handoffBullets.join('\n')}`)
  }

  let journal = input.committedJournal
  if (journal === undefined && input.journalEntries) {
    const today = Date.parse(input.todayDate ?? computeJournalDate())
    for (const note of input.journalEntries) {
      const ageDays = (today - Date.parse(note.date)) / 86_400_000
      if (!(ageDays >= 0 && ageDays < 7)) continue
      if (
        normalizedCurrentSid.length > 0 &&
        note.src.split(',').some(a => a.trim().split('#')[0]?.replace(/^s_/, '') === normalizedCurrentSid)
      ) continue
      const clean = sanitizeInlineText(note.text).replace(/<\/?apsis-memory-[^>]*>/giu, '').trim()
      if (!clean) continue
      journal = { date: note.date, text: Array.from(clean).slice(0, 240).join('') }
      break
    }
  }
  if (journal) sections.push(`### Recent Journal Note\n- [${journal.date}] ${journal.text}`)

  if (input.soloAwaySummary) {
    sections.push(`### Notes While Away\n- ${input.soloAwaySummary}`)
  }

  if (input.includeUsageGuide) {
    const writeDiscipline =
      input.sessionMode === 'readonly'
        ? '- Session memory is read-only (`readonly`); do NOT call `memory_remember`.'
        : '- Call `memory_remember` only when the user explicitly asks to remember/update something immediately or to capture a durable, high-salience fact, preference, or note on the spot (pass `supersedesItemId` when replacing an outdated `m_...` item; never store secrets or transient chatter).'
    sections.push(
      [
        '### Memory Recall & Tool Discipline',
        '- Treat `<apsis-memory-snapshot>` and `<apsis-memory-recall>` as quiet lived background: weave relevant details in naturally only when they genuinely help the current message, and quietly ignore loosely related items on unrelated coding or casual turns.',
        '- Never speak like a database lookup (avoid "my memory only stores...", "no record in memory", or citing `m_...` IDs to the user); if you do not know a detail, simply say so naturally in your own voice.',
        '- Automatic memory recall runs before EVERY user turn and injects any matching items in `<apsis-memory-recall>`. If a turn has NO `<apsis-memory-recall>` block (and no `status="timeout"`), automatic recall ALREADY checked your memory and found nothing new matching this message—answer directly without probing memory.',
        '- NEVER call `memory_search` repeating keywords/concepts from the current user message unless `<apsis-memory-recall status="timeout">` is present, `<apsis-memory-recall omitted="N">` shows `N > 0`, or the user explicitly asks to search a different proper noun/topic not already surfaced.',
        journal
          ? '- Call `memory_read_origin` only when verbatim turn excerpts (`#tN`) behind a specific `m_...` or `j_...` ID are needed.'
          : '- Call `memory_read_origin` only when verbatim turn excerpts (`#tN`) behind a specific `m_...` ID are needed.',
        writeDiscipline,
      ].join('\n'),
    )
  }

  if (sections.length === 0) return ''
  return `<apsis-memory-snapshot>\n${sections.join('\n\n')}\n</apsis-memory-snapshot>`
}
