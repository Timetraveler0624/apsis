import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'

// ---------------------------------------------------------------------------
// Step classification (aligned with ApsisThinkingOrb states)
// ---------------------------------------------------------------------------

export type ProcessStepCategory = 'thinking' | 'search' | 'tool'

export type ThinkingOrbState = 'solving' | 'working' | 'searching'

export type ProcessStepStatus = 'running' | 'done' | 'error'

export interface ProcessStepClassification {
  readonly category: ProcessStepCategory
  readonly orbState: ThinkingOrbState
  readonly runningLabelKey: ApsisShellLocaleKey
  readonly settledLabelKey: ApsisShellLocaleKey
}

const THINKING_KINDS = new Set(['reasoning', 'thinking', 'thought', 'cot'])
const HISTORY_LOOKUP_TOOL_NAMES = new Set(['session_history_lookup'])
const SEARCH_TOOL_NAMES = new Set(['web_search', 'websearch', 'search_web', 'web-search'])
const FETCH_TOOL_NAMES = new Set(['web_fetch', 'webfetch', 'fetch_web', 'web-fetch'])
const READ_FILE_TOOL_NAMES = new Set([
  'read_file',
  'readfile',
  'read',
  'view_file',
  'file_read',
  'read_text_file',
])
const RUN_COMMAND_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'execute_command',
  'terminal',
  'powershell',
  'pwsh',
  'cmd',
])

function normalizeToken(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * Classifies a reasoning or tool step into a single-chat process category
 * and maps it to the corresponding `ApsisThinkingOrb` animation state:
 * - reasoning -> `'thinking'` (`orbState: 'solving'`)
 * - `web_search` / `web_fetch` -> `'search'` (`orbState: 'searching'`)
 * - other tools -> `'tool'` (`orbState: 'working'`)
 */
export function classifyProcessStep(
  kind: string,
  toolName?: string | null,
): ProcessStepClassification {
  const normalizedKind = normalizeToken(kind)
  const normalizedTool = normalizeToken(toolName)

  if (THINKING_KINDS.has(normalizedKind)) {
    return {
      category: 'thinking',
      orbState: 'solving',
      runningLabelKey: 'chat.process.step.thinkingRunning',
      settledLabelKey: 'chat.process.step.thinkingDone',
    }
  }

  if (HISTORY_LOOKUP_TOOL_NAMES.has(normalizedTool) || normalizedKind === 'session_history_lookup') {
    return {
      category: 'search',
      orbState: 'searching',
      runningLabelKey: 'chat.process.step.historyLookup',
      settledLabelKey: 'chat.process.step.historyLookup',
    }
  }

  if (SEARCH_TOOL_NAMES.has(normalizedTool) || normalizedKind === 'web_search' || normalizedKind === 'search') {
    return {
      category: 'search',
      orbState: 'searching',
      runningLabelKey: 'chat.process.step.search',
      settledLabelKey: 'chat.process.step.search',
    }
  }

  if (FETCH_TOOL_NAMES.has(normalizedTool) || normalizedKind === 'web_fetch') {
    return {
      category: 'search',
      orbState: 'searching',
      runningLabelKey: 'chat.process.step.fetch',
      settledLabelKey: 'chat.process.step.fetch',
    }
  }

  if (READ_FILE_TOOL_NAMES.has(normalizedTool)) {
    return {
      category: 'tool',
      orbState: 'working',
      runningLabelKey: 'chat.process.step.readFile',
      settledLabelKey: 'chat.process.step.readFile',
    }
  }

  if (RUN_COMMAND_TOOL_NAMES.has(normalizedTool)) {
    return {
      category: 'tool',
      orbState: 'working',
      runningLabelKey: 'chat.process.step.runCommand',
      settledLabelKey: 'chat.process.step.runCommand',
    }
  }

  return {
    category: 'tool',
    orbState: 'working',
    runningLabelKey: 'chat.process.step.tool',
    settledLabelKey: 'chat.process.step.tool',
  }
}

/**
 * Resolves a localized human-readable label for known Apsis wire tool names
 * (e.g. `session_history_lookup`), falling back to the raw trimmed name for unknown tools.
 */
export function resolveKnownToolDisplayLabel(
  toolName: string | null | undefined,
  t: ShellTranslate,
): string {
  const raw = typeof toolName === 'string' ? toolName.trim() : ''
  if (!raw) return ''
  const normalized = raw.toLowerCase()
  if (HISTORY_LOOKUP_TOOL_NAMES.has(normalized)) {
    return t('chat.tool.historyLookup.title')
  }
  return raw
}

// ---------------------------------------------------------------------------
// Two-stage process folding presentation state machine
// ---------------------------------------------------------------------------

export type ProcessPresentationMode =
  | 'hidden'
  | 'live-list'
  | 'collapsed-summary'
  | 'expanded-timeline'

export interface ResolveProcessPresentationInput {
  readonly running: boolean
  readonly hasAnswerStarted: boolean
  readonly userExpandedOverride?: boolean | null
  readonly stepCount: number
}

export interface ProcessPresentationState {
  readonly mode: ProcessPresentationMode
  /** `0`: hidden (no steps), `1`: live step list while working, `2`: auto-collapsed summary or expanded timeline. */
  readonly stage: 0 | 1 | 2
  readonly showSummaryLine: boolean
  readonly showLiveRows: boolean
  readonly showTimeline: boolean
  /** True only during Stage 1 so `thinking-orbs` yields to `border-beam` once final prose starts streaming. */
  readonly showActiveOrb: boolean
  readonly canToggleSummary: boolean
}

/**
 * Resolves the two-stage process folding mode for an assistant turn:
 * - Stage 1 (`running && !hasAnswerStarted`): `'live-list'` (compact 1-line rows, details collapsed by default).
 * - Stage 2 (`!running || hasAnswerStarted`): auto-collapses to `'collapsed-summary'` unless
 *   `userExpandedOverride === true`, in which case `'expanded-timeline'`.
 */
export function resolveProcessPresentation(
  input: ResolveProcessPresentationInput,
): ProcessPresentationState {
  const safeCount = Number.isFinite(input.stepCount) ? Math.max(0, Math.floor(input.stepCount)) : 0
  if (safeCount === 0) {
    return {
      mode: 'hidden',
      stage: 0,
      showSummaryLine: false,
      showLiveRows: false,
      showTimeline: false,
      showActiveOrb: false,
      canToggleSummary: false,
    }
  }

  if (input.running && !input.hasAnswerStarted) {
    return {
      mode: 'live-list',
      stage: 1,
      showSummaryLine: false,
      showLiveRows: true,
      showTimeline: false,
      showActiveOrb: true,
      canToggleSummary: false,
    }
  }

  if (input.userExpandedOverride === true) {
    return {
      mode: 'expanded-timeline',
      stage: 2,
      showSummaryLine: true,
      showLiveRows: false,
      showTimeline: true,
      showActiveOrb: false,
      canToggleSummary: true,
    }
  }

  return {
    mode: 'collapsed-summary',
    stage: 2,
    showSummaryLine: true,
    showLiveRows: false,
    showTimeline: false,
    showActiveOrb: false,
    canToggleSummary: true,
  }
}

/**
 * Pure toggle helper for individual step detail disclosure sets (works in both Stage 1 and Stage 2).
 */
export function toggleExpandedStepId(
  expandedIds: ReadonlySet<string>,
  stepId: string,
): Set<string> {
  const next = new Set(expandedIds)
  if (next.has(stepId)) {
    next.delete(stepId)
  } else {
    next.add(stepId)
  }
  return next
}

// ---------------------------------------------------------------------------
// Duration formatting & neutral summary builder
// ---------------------------------------------------------------------------

/**
 * Formats an elapsed millisecond duration into a compact localized string.
 */
export function formatProcessDuration(ms: number, lang: 'zh' | 'en' = 'zh'): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return lang === 'en' ? '0s' : '0 秒'
  }
  if (ms < 1000) {
    return lang === 'en' ? '<1s' : '<1 秒'
  }

  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) {
    return lang === 'en' ? `${String(totalSec)}s` : `${String(totalSec)} 秒`
  }

  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60)
    const seconds = totalSec % 60
    if (lang === 'en') {
      return seconds > 0 ? `${String(minutes)}m ${String(seconds)}s` : `${String(minutes)}m`
    }
    return seconds > 0 ? `${String(minutes)} 分 ${String(seconds)} 秒` : `${String(minutes)} 分钟`
  }

  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  if (lang === 'en') {
    return minutes > 0 ? `${String(hours)}h ${String(minutes)}m` : `${String(hours)}h`
  }
  return minutes > 0 ? `${String(hours)} 小时 ${String(minutes)} 分` : `${String(hours)} 小时`
}

export interface ProcessStepLike {
  readonly id?: string
  readonly kind: string
  readonly toolName?: string | null
  readonly status?: ProcessStepStatus
  readonly durationMs?: number
}

export interface BuildProcessSummaryInput {
  readonly steps: readonly ProcessStepLike[] | number
  readonly durationMs?: number | null
  readonly t?: ShellTranslate
  readonly lang?: 'zh' | 'en'
  readonly outcome?: 'completed' | 'stopped' | 'failed'
}

/**
 * Builds the neutral Stage 2 single-line summary placed directly above settled prose.
 */
export function buildProcessSummary(input: BuildProcessSummaryInput): string {
  const inferredLang: 'zh' | 'en' =
    input.lang ??
    (input.t && !/[\u4e00-\u9fff]/.test(input.t('chat.process.step.thinkingDone')) ? 'en' : 'zh')
  const lang = inferredLang
  const translate = input.t ?? createShellTranslator(lang)

  if (input.outcome === 'stopped') {
    return translate('chat.process.summary.stopped')
  }
  if (input.outcome === 'failed') {
    return translate('chat.process.summary.failed')
  }

  const stepList = Array.isArray(input.steps) ? input.steps : null
  const stepCount = stepList
    ? stepList.length
    : Number.isFinite(input.steps)
      ? Math.max(0, Math.floor(input.steps as number))
      : 0

  const hasDuration =
    typeof input.durationMs === 'number' &&
    Number.isFinite(input.durationMs) &&
    input.durationMs > 0
  const duration = hasDuration ? formatProcessDuration(input.durationMs as number, lang) : ''

  const allThinking =
    stepList !== null &&
    stepList.length > 0 &&
    stepList.every(step => classifyProcessStep(step.kind, step.toolName).category === 'thinking')

  if (allThinking) {
    return duration
      ? translate('chat.process.summary.thoughtWithDuration', { duration })
      : translate('chat.process.summary.thoughtOnly')
  }

  if (stepCount > 0) {
    if (duration) {
      return stepCount === 1
        ? translate('chat.process.summary.singleStepWithDuration', { steps: 1, duration })
        : translate('chat.process.summary.stepsWithDuration', { steps: stepCount, duration })
    }
    return stepCount === 1
      ? translate('chat.process.summary.singleStepOnly', { steps: 1 })
      : translate('chat.process.summary.stepsOnly', { steps: stepCount })
  }

  return duration ? translate('chat.process.summary.thoughtWithDuration', { duration }) : ''
}

// ---------------------------------------------------------------------------
// Memory recall provenance parser (`apsis:memory-recall`)
// ---------------------------------------------------------------------------

export type ParsedMemorySourceKind = 'session' | 'import' | 'manual' | 'solo'

export type ParsedMemoryCategory =
  | 'shared_facts'
  | 'facts_and_prefs'
  | 'experiences'
  | 'observations'
  | 'passersby'
  | 'journal'

export interface ParsedMemoryRecallItem {
  readonly itemId: string
  readonly sinceDate: string
  readonly sourceKind: ParsedMemorySourceKind
  readonly category: ParsedMemoryCategory
  /** True when the raw source carried an explicit valid category (false on legacy/malformed fallback). */
  readonly categoryExplicit?: boolean
}

export interface ParsedMemoryRecallReference {
  readonly label: string
  readonly retainedMessages: number
  readonly omittedMessages: number
  readonly truncated: boolean
}

export interface ParsedMemoryRecall {
  readonly kind: 'apsis:memory-recall'
  readonly form: 'recall'
  readonly agentId: string
  readonly visibleTo?: string
  readonly itemIds: readonly string[]
  readonly items: readonly ParsedMemoryRecallItem[]
  readonly references: readonly ParsedMemoryRecallReference[]
  readonly totalCount: number
  readonly retainedMessages: number
  readonly omittedMessages: number
  readonly truncated: boolean
  readonly timedOut: boolean
}

const VALID_MEMORY_SOURCE_KINDS = new Set<ParsedMemorySourceKind>([
  'session',
  'import',
  'manual',
  'solo',
])

const VALID_MEMORY_CATEGORIES = new Set<ParsedMemoryCategory>([
  'shared_facts',
  'facts_and_prefs',
  'experiences',
  'observations',
  'passersby',
  'journal',
])

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

/**
 * Safely parses `ContextMessageNode.source` emitted by `@apsis-ai/memory`
 * (`source.kind === 'apsis:memory-recall'`). Returns `null` for all non-recall
 * or malformed context messages so native DSH rendering can cleanly fall back.
 */
export function parseMemoryRecallSource(source: unknown): ParsedMemoryRecall | null {
  const record = asPlainRecord(source)
  if (!record || record.kind !== 'apsis:memory-recall') {
    return null
  }

  if (record.form !== undefined && record.form !== 'recall') {
    return null
  }

  const agentId = typeof record.agentId === 'string' ? record.agentId.trim() : ''
  const visibleTo =
    typeof record.visibleTo === 'string' && record.visibleTo.trim().length > 0
      ? record.visibleTo.trim()
      : undefined

  const items: ParsedMemoryRecallItem[] = []
  const seenItems = new Set<string>()
  if (Array.isArray(record.items)) {
    for (const rawItem of record.items) {
      const entry = asPlainRecord(rawItem)
      if (!entry) continue
      const itemId = typeof entry.itemId === 'string' ? entry.itemId.trim() : ''
      if (!itemId || seenItems.has(itemId)) continue
      seenItems.add(itemId)
      const sinceDate = typeof entry.sinceDate === 'string' ? entry.sinceDate.trim() : ''
      const rawSourceKind = entry.sourceKind
      const sourceKind: ParsedMemorySourceKind =
        typeof rawSourceKind === 'string' &&
        VALID_MEMORY_SOURCE_KINDS.has(rawSourceKind as ParsedMemorySourceKind)
          ? (rawSourceKind as ParsedMemorySourceKind)
          : 'session'
      const rawCategory = entry.category
      const categoryExplicit =
        typeof rawCategory === 'string' &&
        VALID_MEMORY_CATEGORIES.has(rawCategory as ParsedMemoryCategory)
      const category: ParsedMemoryCategory = categoryExplicit
        ? (rawCategory as ParsedMemoryCategory)
        : 'facts_and_prefs'
      items.push({ itemId, sinceDate, sourceKind, category, categoryExplicit })
    }
  }

  const itemIds: string[] = []
  const seenItemIds = new Set<string>()
  if (Array.isArray(record.itemIds)) {
    for (const rawId of record.itemIds) {
      if (typeof rawId !== 'string') continue
      const id = rawId.trim()
      if (!id || seenItemIds.has(id)) continue
      seenItemIds.add(id)
      itemIds.push(id)
    }
  }
  for (const item of items) {
    if (!seenItemIds.has(item.itemId)) {
      seenItemIds.add(item.itemId)
      itemIds.push(item.itemId)
    }
  }

  const references: ParsedMemoryRecallReference[] = []
  if (Array.isArray(record.references)) {
    for (const rawRef of record.references) {
      const entry = asPlainRecord(rawRef)
      if (!entry) continue
      const label = typeof entry.label === 'string' ? entry.label.trim() : ''
      const retained = asNonNegativeInt(entry.retainedMessages)
      const omitted = asNonNegativeInt(entry.omittedMessages)
      const truncatedFlag = entry.truncated
      if (!label || retained === null || omitted === null || typeof truncatedFlag !== 'boolean') {
        continue
      }
      references.push({
        label,
        retainedMessages: retained,
        omittedMessages: omitted,
        truncated: truncatedFlag,
      })
    }
  }

  if (items.length === 0 && itemIds.length === 0 && references.length === 0) {
    return null
  }

  const retainedMessages =
    references.length > 0
      ? references.reduce((sum, ref) => sum + ref.retainedMessages, 0)
      : (asNonNegativeInt(record.retainedMessages) ?? Math.max(items.length, itemIds.length))

  const omittedMessages =
    references.length > 0
      ? references.reduce((sum, ref) => sum + ref.omittedMessages, 0)
      : (asNonNegativeInt(record.omittedMessages) ?? 0)

  const truncated = references.some(ref => ref.truncated) || record.truncated === true

  const timedOut =
    items.length === 0 &&
    itemIds.length === 0 &&
    references.some(ref => /\btimeout\b/i.test(ref.label))

  const totalCount =
    items.length > 0
      ? items.length
      : itemIds.length > 0
        ? itemIds.length
        : retainedMessages

  return {
    kind: 'apsis:memory-recall',
    form: 'recall',
    agentId,
    ...(visibleTo ? { visibleTo } : {}),
    itemIds,
    items,
    references,
    totalCount,
    retainedMessages,
    omittedMessages,
    truncated,
    timedOut,
  }
}

const RECALL_LINE_RE = /^-\s+\[([^\s·\]]+)(?:\s*·[^\]]*)?\]\s+(.+)$/

/**
 * Extracts per-`itemId` preview snippets from the text content blocks of an
 * `apsis:memory-recall` context node (`- [<itemId> · since:<date>] <preview>`).
 */
export function extractRecallPreviewsFromContent(content: unknown): ReadonlyMap<string, string> {
  const previews = new Map<string, string>()
  if (!Array.isArray(content)) return previews

  for (const block of content) {
    const rec = asPlainRecord(block)
    if (!rec || rec.type !== 'text' || typeof rec.text !== 'string') continue
    const lines = rec.text.split(/\r?\n/)
    for (const rawLine of lines) {
      const match = RECALL_LINE_RE.exec(rawLine.trim())
      if (!match) continue
      const itemId = match[1]?.trim()
      const preview = match[2]?.trim()
      if (itemId && preview && !previews.has(itemId)) {
        previews.set(itemId, preview)
      }
    }
  }

  return previews
}
