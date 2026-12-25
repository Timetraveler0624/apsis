import type { ApsisShellLocaleKey } from '../i18n.js'
import {
  lookupBySessionId,
  normalizeApsisSessionId,
  type ApsisAgentMemoryViewLike,
  type ApsisAgentProfileSnapshotLike,
  type ApsisAgentProfileSummaryLike,
  type ApsisBackgroundTaskSummaryLike,
  type ApsisCoreInfraSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisSessionMemoryItemLike,
  type ApsisSessionModeKind,
  type ApsisSessionOpeningMemoryLike,
} from '../chat/apsis-stores.js'
import { isInternalBackgroundTask } from '../chat/background-task-policy.js'
import {
  extractRecallPreviewsFromContent,
  parseMemoryRecallSource,
  type ParsedMemoryCategory,
  type ParsedMemorySourceKind,
} from '../chat/process-model.js'

// ---------------------------------------------------------------------------
// Section identities, ordering & default expansion policy
// ---------------------------------------------------------------------------

export type WingSectionId = 'memory' | 'artifacts' | 'files' | 'subagents' | 'media' | 'skills'

export const WING_SECTION_ORDER: readonly WingSectionId[] = Object.freeze([
  'memory',
  'artifacts',
  'files',
  'subagents',
  'media',
  'skills',
])

export const WING_SECTION_TITLE_KEYS: Readonly<Record<WingSectionId, ApsisShellLocaleKey>> =
  Object.freeze({
    memory: 'wing.section.memory',
    artifacts: 'wing.section.artifacts',
    files: 'wing.section.files',
    subagents: 'wing.section.subagents',
    media: 'wing.section.media',
    skills: 'wing.section.skills',
  })

/**
 * Default accordion expansion policy (UX-4 Round 2):
 * ALL sections start collapsed to single-row headers so the right wing opens cleanly and expands on demand.
 */
export const DEFAULT_WING_EXPANDED_SECTIONS: Readonly<Record<WingSectionId, boolean>> =
  Object.freeze({
    memory: false,
    artifacts: false,
    files: false,
    subagents: false,
    media: false,
    skills: false,
  })

export type WingExpandedSectionsMap = Readonly<Record<WingSectionId, boolean>>

// ---------------------------------------------------------------------------
// 1. Memory section view models
// ---------------------------------------------------------------------------

export interface WingRecalledMemoryItem {
  readonly itemId: string
  readonly text: string
  readonly sinceDate?: string
  readonly sourceKind: ParsedMemorySourceKind
  readonly category: ParsedMemoryCategory
  readonly recallCount: number
  /** Owning agent ID from the recall event provenance (used for scoped forget & cross-view sync). */
  readonly agentId?: string
  /** True when the recall event carried an explicit valid category (required for safe destructive forget). */
  readonly categoryExplicit?: boolean
  /** True when `text` came from the recalled preview body rather than falling back to bare `itemId`. */
  readonly hasPreviewText?: boolean
}

export type WingSavedMemorySource = 'remember' | 'dreaming' | 'quick_note'

export interface WingSavedMemoryItem {
  readonly itemId: string
  readonly text: string
  readonly category: string
  readonly sinceDate?: string
  readonly source: WingSavedMemorySource
  readonly updatedAt?: number
  readonly src?: readonly string[]
  /** Owning agent ID of the session that produced/loaded this saved item. */
  readonly agentId?: string
}

export interface WingMemorySectionData {
  readonly opening?: ApsisSessionOpeningMemoryLike | null
  readonly recalled: readonly WingRecalledMemoryItem[]
  readonly saved: readonly WingSavedMemoryItem[]
}

export interface WingArtifactItem {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly lang?: string
  readonly revisionCount?: number
  readonly groupKey?: string
  readonly fingerprint?: string
}

// ---------------------------------------------------------------------------
// 2. Workspace changed files view model
// ---------------------------------------------------------------------------

export type WingChangedFileStatus = 'modified' | 'added' | 'deleted'

export type WingChangedFileSourceKind = 'changes' | 'presented' | 'produced'

export interface WingChangedFileItem {
  readonly path: string
  readonly basename: string
  readonly directory?: string
  readonly added: number
  readonly deleted: number
  readonly status: WingChangedFileStatus
  readonly sourceKind?: WingChangedFileSourceKind
  readonly binary?: boolean
  readonly oversized?: boolean
  readonly turn?: number
  readonly seq?: number
  readonly fileIndex?: number
}

export interface WingChangedFileInput {
  readonly path: string
  readonly display?: string
  readonly basename?: string
  readonly added?: number
  readonly deleted?: number
  readonly status?: WingChangedFileStatus | string
  readonly sourceKind?: WingChangedFileSourceKind
  readonly before?: boolean
  readonly after?: boolean
  readonly binary?: boolean
  readonly oversized?: boolean
  readonly turn?: number
  readonly seq?: number
  readonly fileIndex?: number
}

export interface WingChangesAnnouncement {
  readonly turn: number
  readonly seq: number
}

export interface WingHostChangesSummaryFileLike {
  readonly path: string
  readonly display: string
  readonly added: number
  readonly deleted: number
  readonly binary?: true
  readonly oversized?: true
}

export interface WingHostChangesSummaryLike {
  readonly turn: number
  readonly files: readonly WingHostChangesSummaryFileLike[]
  readonly total: number
  readonly added: number
  readonly deleted: number
}

export interface WingDeliverablesTurnDataLike {
  readonly produced?: readonly { readonly path: string; readonly argumentPath?: string }[]
  readonly presented?: readonly {
    readonly path: string
    readonly seq?: number
    readonly index?: number
    readonly label?: string
  }[]
  readonly changes?: { readonly seq: number }
}

export interface WingTurnLocationLike {
  readonly turn?: number
  readonly data?: {
    get?(key: string): unknown
  }
}

export interface WingTimelineSnapshotLike {
  readonly turnOrder?: readonly number[]
  readonly turns?:
    | ReadonlyMap<number, WingTurnLocationLike>
    | Readonly<Record<string, WingTurnLocationLike>>
}

// ---------------------------------------------------------------------------
// 3. Subagents & background tasks view model
// ---------------------------------------------------------------------------

export type WingSubagentStatus = 'running' | 'done' | 'error'

export interface WingSubagentSessionItem {
  readonly kind: 'subagent'
  readonly id: string
  readonly sessionId: string
  readonly parentId: string
  readonly title: string
  readonly status: WingSubagentStatus
  readonly mode?: string
  /** False for external subagents (no local DSH session to open inside `subagentchat`). */
  readonly canOpen?: boolean
  readonly updatedAt?: number
}

export interface WingTeamTaskItem {
  readonly kind: 'team_task'
  readonly id: string
  readonly subject: string
  readonly status: 'in_progress' | 'pending' | 'completed'
  readonly ownerName?: string
}

export interface WingSubagentCatalogEntryLike {
  readonly id?: string
  readonly mode?: string
  readonly name?: string
  readonly label?: string
  readonly createdAt?: number
}

export interface WingTeamTaskLike {
  readonly id?: string
  readonly subject?: string
  readonly status?: string
  readonly ownerName?: string
  readonly ownerId?: string
}

export interface WingBackgroundTaskItem {
  readonly kind: 'background_task'
  readonly id: string
  readonly label: string
  readonly taskKind: string
  readonly status: 'running' | 'queued'
  readonly scopeKey?: string
  readonly priority?: 'high' | 'normal' | 'low'
}

export interface WingDreamingTaskItem {
  readonly kind: 'dreaming'
  readonly id: string
  readonly agentId: string
  readonly status: 'running' | 'queued'
  readonly phase?: string
  readonly done?: number
  readonly total?: number
}

export type WingSubagentSectionItem =
  | WingSubagentSessionItem
  | WingTeamTaskItem
  | WingBackgroundTaskItem
  | WingDreamingTaskItem

export interface WingSessionRecordLike {
  readonly id?: string
  readonly sessionId?: string
  readonly parentId?: string | null
  readonly parentSessionId?: string | null
  readonly origin?: string | null
  readonly cwd?: string | null
  readonly workspaceRoot?: string | null
  readonly title?: string | null
  readonly running?: boolean
  readonly status?: string
  readonly hasError?: boolean
  readonly error?: unknown
  readonly updatedAt?: number
}

// ---------------------------------------------------------------------------
// 4. Context media & attachments view model
// ---------------------------------------------------------------------------

export type WingMediaKind = 'image' | 'file' | 'code'

export interface WingMediaAttachmentItem {
  readonly id: string
  readonly name: string
  readonly mediaKind: WingMediaKind
  readonly mimeType?: string
  readonly sizeBytes?: number
  readonly thumbnailUrl?: string
  /** Original durable ImageBlock reference. Its URL belongs to DSH's session cache. */
  readonly imageRef?: Readonly<Record<string, unknown>>
  readonly path?: string
  readonly language?: string
}

// ---------------------------------------------------------------------------
// 5. Active skills & handoff origin view model
// ---------------------------------------------------------------------------

export interface WingSkillItem {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly source: 'profile' | 'session'
}

export interface WingHandoffAnchor {
  readonly fromSessionId: string
  readonly summary?: string
  readonly note?: string
  readonly createdAt?: string
  readonly source: 'live-store' | 'event-fallback'
}

export interface WingSkillsSectionData {
  readonly skills: readonly WingSkillItem[]
  readonly handoff: WingHandoffAnchor | null
}

// ---------------------------------------------------------------------------
// Unified right-wing ViewModel & visible-section descriptor
// ---------------------------------------------------------------------------

export interface WingConversationData {
  readonly memory: WingMemorySectionData
  readonly artifacts?: readonly WingArtifactItem[]
  readonly files: readonly WingChangedFileItem[]
  readonly subagents: readonly WingSubagentSectionItem[]
  readonly media: readonly WingMediaAttachmentItem[]
  readonly collapsedMediaScreenshotCount?: number
  readonly skills: WingSkillsSectionData
}

export interface WingVisibleSection {
  readonly id: WingSectionId
  readonly count: number
  readonly showCountBadge: boolean
  readonly titleKey: ApsisShellLocaleKey
  readonly defaultExpanded: boolean
}

export interface ParsedOpeningHandoffEntry {
  readonly timestamp?: string
  readonly title?: string
  readonly summary: string
}

const ARTIFACT_BADGE_MAP: Readonly<Record<string, string>> = Object.freeze({
  mermaid: 'MERMAID',
  markdown: 'MD',
  md: 'MD',
  html: 'HTML',
  htm: 'HTML',
  svg: 'SVG',
  react: 'REACT',
  jsx: 'REACT',
  tsx: 'REACT',
})

/**
 * Returns a clean, never-truncated artifact type badge (eliminates ugly `MERMAI` / `MARKDO` slices).
 */
export function formatWingArtifactBadge(kind: string | undefined, lang?: string): string {
  const normalizedKind = (kind ?? '').trim().toLowerCase()
  if (normalizedKind && Object.prototype.hasOwnProperty.call(ARTIFACT_BADGE_MAP, normalizedKind)) {
    return ARTIFACT_BADGE_MAP[normalizedKind]!
  }
  const normalizedLang = (lang ?? '').trim().toLowerCase()
  if (normalizedLang && Object.prototype.hasOwnProperty.call(ARTIFACT_BADGE_MAP, normalizedLang)) {
    return ARTIFACT_BADGE_MAP[normalizedLang]!
  }
  const raw = normalizedKind || normalizedLang || 'view'
  return raw.toUpperCase().slice(0, 7)
}

/**
 * Strips machine-only HTML comments (e.g. `<!-- derived_from: ... -->`) and collapses noisy blank lines
 * from opening static memory prose before rendering to users.
 */
export function sanitizeOpeningCoreMarkdown(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Parses a raw `HANDOFF.md` bullet/line into structured human-readable metadata and summary prose,
 * stripping internal protocol prefixes (`## Primary Request`, `User:`, `Latest outcome:`, HTML comments).
 */
export function parseOpeningHandoffEntry(raw: string): ParsedOpeningHandoffEntry {
  const cleaned = sanitizeOpeningCoreMarkdown(raw).replace(/^[-*•]\s+/, '').trim()
  if (!cleaned) return { summary: '' }

  let timestamp: string | undefined
  let title: string | undefined
  let rest = cleaned

  // Pattern: "[2026-12-19 18:04 · Session title] body..." or "[2026-12-19] body..."
  const bracketMatch = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(rest)
  if (bracketMatch) {
    const headerRaw = bracketMatch[1]?.trim() ?? ''
    rest = bracketMatch[2]?.trim() ?? ''
    // Split only the timestamp delimiter. Punctuation inside the title must
    // survive an exact match against the session catalog.
    const dated = /^(\d{4}-\d{2}-\d{2}.*?)\s*[·|—–-]{1,2}\s+(.+)$/u.exec(headerRaw)
    if (dated) {
      timestamp = dated[1]!.trim()
      title = dated[2]!.trim()
    } else if (/^\d{4}-\d{2}-\d{2}/.test(headerRaw)) {
      timestamp = headerRaw
    } else if (headerRaw) {
      title = headerRaw
    }
  }

  // Strip raw markdown heading walls and boilerplate prefixes inside handoff summaries
  const normalizedBody = rest
    .replace(/(?:^|\n)#{1,6}\s*(?:Primary Request|User Request|Latest Outcome|Outcome|Context|Summary)\s*:?\s*/gi, '\n')
    .replace(/\s*\|\s*(?:Latest outcome|Outcome|Result|Assistant)\s*:\s*/gi, '\n')
    .replace(/^(?:User|Request|Prompt)\s*:\s*/i, '')
    .replace(/(?:^|\n)(?:User|Assistant|Latest outcome)\s*:\s*/gi, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()

  return {
    ...(timestamp ? { timestamp } : {}),
    ...(title ? { title } : {}),
    summary: normalizedBody || title || cleaned,
  }
}

/**
 * Counts substantive opening memory units (returns 0 for policy notices like incognito/disabled/group).
 */
export function countOpeningMemoryEntries(
  opening: ApsisSessionOpeningMemoryLike | null | undefined,
): number {
  if (!opening) return 0
  if (
    opening.status === 'incognito' ||
    opening.status === 'group_ephemeral' ||
    opening.status === 'disabled'
  ) {
    return 0
  }
  const hasCore = sanitizeOpeningCoreMarkdown(opening.coreMarkdown).length > 0 || (opening.coreLineCount ?? 0) > 0
  const sharedCount = Array.isArray(opening.sharedFacts) ? opening.sharedFacts.length : 0
  const handoffCount = Array.isArray(opening.handoffEntries) ? opening.handoffEntries.length : 0
  const hasAway = Boolean(opening.soloAwaySummary && sanitizeOpeningCoreMarkdown(opening.soloAwaySummary).length > 0)
  return (hasCore ? 1 : 0) + sharedCount + handoffCount + (hasAway ? 1 : 0)
}

export const EMPTY_WING_CONVERSATION_DATA: WingConversationData = Object.freeze({
  memory: Object.freeze({
    recalled: Object.freeze([]),
    saved: Object.freeze([]),
  }),
  files: Object.freeze([]),
  subagents: Object.freeze([]),
  media: Object.freeze([]),
  skills: Object.freeze({
    skills: Object.freeze([]),
    handoff: null,
  }),
})

// ---------------------------------------------------------------------------
// Flexible session event/node input types (zero hard coupling to DSH packages)
// ---------------------------------------------------------------------------

export interface WingEventContentBlockLike {
  readonly type?: string
  readonly text?: string
  readonly url?: string
  readonly src?: string
  readonly dataUrl?: string
  readonly imageUrl?: string | { readonly url?: string }
  readonly name?: string
  readonly filename?: string
  readonly fileName?: string
  readonly path?: string
  readonly mimeType?: string
  readonly mediaType?: string
  readonly size?: number
  readonly sizeBytes?: number
  readonly language?: string
  readonly toolName?: string
  readonly args?: unknown
  readonly input?: unknown
  readonly [key: string]: unknown
}

export interface WingSessionEventLike {
  readonly kind?: string
  readonly type?: string
  readonly seq?: number
  readonly id?: string
  readonly source?: unknown
  readonly content?: readonly WingEventContentBlockLike[]
  readonly text?: string
  readonly attachments?: readonly unknown[]
  readonly skillNames?: readonly string[]
  readonly data?: {
    readonly kind?: string
    readonly source?: unknown
    readonly content?: readonly WingEventContentBlockLike[]
    readonly text?: string
    readonly attachments?: readonly unknown[]
    readonly skillNames?: readonly string[]
    readonly message?: {
      readonly source?: unknown
      readonly content?: readonly WingEventContentBlockLike[]
      readonly attachments?: readonly unknown[]
    }
    readonly [key: string]: unknown
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Checks whether a filesystem path is non-empty while preserving significant leading/trailing
 * whitespace (matching DSH `sessionFileAddress` byte-for-byte, `UX4-P3-05`).
 */
function nonEmptyPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.trim().length > 0 ? value : undefined
}

function asNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

function unwrapEventPayload(event: WingSessionEventLike | null | undefined): {
  readonly source: unknown
  readonly content: readonly WingEventContentBlockLike[] | undefined
  readonly text: string | undefined
  readonly attachments: readonly unknown[] | undefined
  readonly skillNames: readonly string[] | undefined
} {
  if (!event || typeof event !== 'object') {
    return {
      source: undefined,
      content: undefined,
      text: undefined,
      attachments: undefined,
      skillNames: undefined,
    }
  }
  const nestedMessage = event.data?.message
  const source = event.data?.source ?? nestedMessage?.source ?? event.source
  const content = event.data?.content ?? nestedMessage?.content ?? event.content
  const text = nonEmptyString(event.data?.text) ?? nonEmptyString(event.text)
  const attachments =
    event.data?.attachments ?? nestedMessage?.attachments ?? event.attachments
  const skillNames = event.data?.skillNames ?? event.skillNames
  return { source, content, text, attachments, skillNames }
}

// ---------------------------------------------------------------------------
// Pure aggregators
// ---------------------------------------------------------------------------

/**
 * Deduplicates and aggregates all `apsis:memory-recall` items from the current session's
 * event/node stream, reusing `parseMemoryRecallSource` and `extractRecallPreviewsFromContent`.
 */
export function aggregateRecalledMemories(
  events: readonly WingSessionEventLike[] | null | undefined,
): readonly WingRecalledMemoryItem[] {
  if (!Array.isArray(events) || events.length === 0) return []

  const byKey = new Map<string, WingRecalledMemoryItem>()
  const order: string[] = []

  const buildExplicitKey = (
    itemId: string,
    category: ParsedMemoryCategory,
    agentId?: string,
  ): string => {
    if (category === 'shared_facts') return `shared::*::${itemId}`
    return `agent::${agentId ?? ''}::${itemId}`
  }

  const findLegacyPlaceholderKey = (itemId: string, agentId?: string): string | undefined => {
    if (agentId) {
      const exact = `unknown::${agentId}::${itemId}`
      if (byKey.has(exact)) return exact
    }
    const bare = `unknown::::${itemId}`
    if (byKey.has(bare)) return bare
    return undefined
  }

  const findMatchingExplicitKey = (itemId: string, agentId?: string): string | undefined => {
    if (agentId) {
      const priv = `agent::${agentId}::${itemId}`
      if (byKey.has(priv)) return priv
    }
    const shared = `shared::*::${itemId}`
    if (byKey.has(shared)) return shared
    return undefined
  }

  for (const rawEvent of events) {
    const { source, content } = unwrapEventPayload(rawEvent)
    const parsed = parseMemoryRecallSource(source)
    if (!parsed || parsed.timedOut) continue

    const previews = extractRecallPreviewsFromContent(content)

    if (parsed.items.length > 0) {
      for (const item of parsed.items) {
        const rawPreview = nonEmptyString(previews.get(item.itemId))
        const previewText = rawPreview ?? item.itemId
        const isExplicit = item.categoryExplicit !== false
        const key = isExplicit
          ? buildExplicitKey(item.itemId, item.category, parsed.agentId)
          : `unknown::${parsed.agentId ?? ''}::${item.itemId}`
        const existing = byKey.get(key)
        if (existing) {
          const upgradedPreview = !existing.hasPreviewText && Boolean(rawPreview)
          const upgradedText = upgradedPreview ? rawPreview! : existing.text
          const upgradedDate = existing.sinceDate ?? (item.sinceDate || undefined)
          byKey.set(key, {
            ...existing,
            text: upgradedText,
            ...(upgradedDate ? { sinceDate: upgradedDate } : {}),
            hasPreviewText: existing.hasPreviewText || Boolean(rawPreview),
            recallCount: existing.recallCount + 1,
          })
          continue
        }

        // If a complete explicit recall arrives after an earlier legacy `itemIds`-only placeholder,
        // replace the placeholder wholesale so its fallback `'facts_and_prefs'` never contaminates scope (`P1-02`).
        if (isExplicit) {
          const placeholderKey = findLegacyPlaceholderKey(item.itemId, parsed.agentId)
          if (placeholderKey) {
            const placeholder = byKey.get(placeholderKey)!
            byKey.delete(placeholderKey)
            const orderIdx = order.indexOf(placeholderKey)
            if (orderIdx >= 0) order[orderIdx] = key
            else order.push(key)
            byKey.set(key, {
              itemId: item.itemId,
              text: rawPreview ?? (placeholder.hasPreviewText ? placeholder.text : previewText),
              ...(item.sinceDate ? { sinceDate: item.sinceDate } : {}),
              sourceKind: item.sourceKind,
              category: item.category,
              recallCount: placeholder.recallCount + 1,
              ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
              categoryExplicit: true,
              hasPreviewText: Boolean(rawPreview) || Boolean(placeholder.hasPreviewText),
            })
            continue
          }
        }

        order.push(key)
        byKey.set(key, {
          itemId: item.itemId,
          text: previewText,
          ...(item.sinceDate ? { sinceDate: item.sinceDate } : {}),
          sourceKind: item.sourceKind,
          category: item.category,
          recallCount: 1,
          ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
          categoryExplicit: isExplicit,
          hasPreviewText: Boolean(rawPreview),
        })
      }
    } else if (parsed.itemIds.length > 0) {
      for (const itemId of parsed.itemIds) {
        const rawPreview = nonEmptyString(previews.get(itemId))
        const previewText = rawPreview ?? itemId
        const explicitKey = findMatchingExplicitKey(itemId, parsed.agentId)
        if (explicitKey) {
          const existing = byKey.get(explicitKey)!
          byKey.set(explicitKey, {
            ...existing,
            recallCount: existing.recallCount + 1,
          })
          continue
        }
        const key = `unknown::${parsed.agentId ?? ''}::${itemId}`
        const existing = byKey.get(key)
        if (!existing) {
          order.push(key)
          byKey.set(key, {
            itemId,
            text: previewText,
            sourceKind: 'session',
            category: 'facts_and_prefs',
            recallCount: 1,
            ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
            categoryExplicit: false,
            hasPreviewText: Boolean(rawPreview),
          })
        } else {
          const upgradedPreview = !existing.hasPreviewText && Boolean(rawPreview)
          const upgradedText = upgradedPreview ? rawPreview! : existing.text
          byKey.set(key, {
            ...existing,
            text: upgradedText,
            hasPreviewText: existing.hasPreviewText || Boolean(rawPreview),
            recallCount: existing.recallCount + 1,
          })
        }
      }
    }
  }

  return order.map(k => byKey.get(k)!).filter(Boolean)
}

/**
 * Normalizes and filters session-saved memory items returned by `apsisMemoryClient.listSessionItems`,
 * omitting invalidated items and deduplicating by `(scope, itemId)`.
 */
export function normalizeSavedMemoryItems(
  items: readonly ApsisSessionMemoryItemLike[] | null | undefined,
  defaultAgentId?: string | null,
): readonly WingSavedMemoryItem[] {
  if (!Array.isArray(items) || items.length === 0) return []

  const cleanDefaultAgent = nonEmptyString(defaultAgentId)
  const seen = new Set<string>()
  const result: WingSavedMemoryItem[] = []

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.invalidAt === 'string' && item.invalidAt.trim().length > 0) continue

    const itemId = nonEmptyString(item.itemId)
    const text = nonEmptyString(item.text)
    if (!itemId || !text) continue

    const source: WingSavedMemorySource =
      item.source === 'dreaming' || item.source === 'quick_note' ? item.source : 'remember'
    const category = nonEmptyString(item.category) ?? 'facts_and_prefs'
    const dedupeKey = `${category === 'shared_facts' ? 'shared' : 'agent'}:${itemId}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    const sinceDate = nonEmptyString(item.sinceDate)
    const updatedAt =
      typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
        ? item.updatedAt
        : undefined
    const src = Array.isArray(item.src)
      ? item.src.filter(
          (entry: unknown): entry is string => typeof entry === 'string' && entry.length > 0,
        )
      : undefined
    const explicitAgent =
      'agentId' in item ? nonEmptyString((item as { readonly agentId?: unknown }).agentId) : undefined
    const resolvedAgent = category === 'shared_facts' ? undefined : (explicitAgent ?? cleanDefaultAgent)

    result.push({
      itemId,
      text,
      category,
      ...(sinceDate ? { sinceDate } : {}),
      source,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(src && src.length > 0 ? { src } : {}),
      ...(resolvedAgent ? { agentId: resolvedAgent } : {}),
    })
  }

  return result
}

/**
 * Computes a stable refresh key that changes whenever the active session, `memory.revision`,
 * or `agents[agentId].revision` changes so `listSessionItems(sessionId)` refreshes on demand.
 */
export function computeMemoryRefreshKey(
  memorySnapshot: ApsisMemorySnapshotLike | null | undefined,
  agentId: string | null | undefined,
  sessionId: string | null | undefined,
): string {
  const normalizedSid = normalizeApsisSessionId(sessionId)
  if (!normalizedSid) return ''

  const resolvedAgentId =
    nonEmptyString(agentId) ??
    nonEmptyString(lookupBySessionId(memorySnapshot?.sessionAgents, sessionId)) ??
    nonEmptyString(memorySnapshot?.defaultAgentId) ??
    ''

  const rootRevision =
    typeof memorySnapshot?.revision === 'number' && Number.isFinite(memorySnapshot.revision)
      ? memorySnapshot.revision
      : -1

  const agentView: (ApsisAgentMemoryViewLike & { readonly revision?: number }) | undefined =
    resolvedAgentId &&
    memorySnapshot?.agents &&
    Object.prototype.hasOwnProperty.call(memorySnapshot.agents, resolvedAgentId)
      ? (memorySnapshot.agents[resolvedAgentId] as ApsisAgentMemoryViewLike & {
          readonly revision?: number
        })
      : undefined

  const agentRevision =
    typeof agentView?.revision === 'number' && Number.isFinite(agentView.revision)
      ? agentView.revision
      : -1

  return `${normalizedSid}:${resolvedAgentId}:${String(rootRevision)}:${String(agentRevision)}`
}

/**
 * Extracts the basename and optional parent directory from a POSIX or Windows path.
 */
export function splitFilePath(filePath: string): {
  readonly basename: string
  readonly directory?: string
} {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized || normalized.trim().length === 0) {
    return { basename: filePath.trim() }
  }
  const slashIdx = normalized.lastIndexOf('/')
  if (slashIdx < 0) {
    return { basename: normalized }
  }
  const basename = normalized.slice(slashIdx + 1) || normalized
  const directory = normalized.slice(0, slashIdx)
  return directory ? { basename, directory } : { basename }
}

/**
 * Normalizes and deduplicates workspace changed file entries.
 */
export function normalizeChangedFiles(
  files: readonly WingChangedFileInput[] | null | undefined,
): readonly WingChangedFileItem[] {
  if (!Array.isArray(files) || files.length === 0) return []

  const byKey = new Map<string, WingChangedFileItem>()
  const order: string[] = []

  for (let i = 0; i < files.length; i += 1) {
    const raw = files[i]
    if (!raw || typeof raw !== 'object') continue
    const rawPath = nonEmptyPath(raw.display) ?? nonEmptyPath(raw.path)
    if (!rawPath) continue

    const normalizedKey = rawPath.replace(/\\/g, '/')
    // A projection can enrich a presented/produced path, but must never lose
    // a host diff's original turn, seq and fileIndex.
    if (byKey.get(normalizedKey)?.sourceKind === 'changes' && raw.sourceKind !== 'changes') continue
    const parts = splitFilePath(rawPath)
    const basename = nonEmptyString(raw.basename) ?? parts.basename
    const added = asNonNegativeInt(raw.added)
    const deleted = asNonNegativeInt(raw.deleted)

    let status: WingChangedFileStatus = 'modified'
    if (raw.status === 'added' || raw.status === 'deleted' || raw.status === 'modified') {
      status = raw.status
    } else if (raw.before === false && raw.after === true) {
      status = 'added'
    } else if (raw.before === true && raw.after === false) {
      status = 'deleted'
    }

    const entry: WingChangedFileItem = {
      path: rawPath,
      basename,
      ...(parts.directory ? { directory: parts.directory } : {}),
      added,
      deleted,
      status,
      ...(raw.sourceKind ? { sourceKind: raw.sourceKind } : {}),
      ...(raw.binary ? { binary: true } : {}),
      ...(raw.oversized ? { oversized: true } : {}),
      ...(typeof raw.turn === 'number' && Number.isFinite(raw.turn) ? { turn: raw.turn } : {}),
      ...(typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? { seq: raw.seq } : {}),
      fileIndex:
        typeof raw.fileIndex === 'number' && Number.isFinite(raw.fileIndex) ? raw.fileIndex : i,
    }

    if (!byKey.has(normalizedKey)) {
      order.push(normalizedKey)
    }
    byKey.set(normalizedKey, entry)
  }

  return order.map(key => byKey.get(key)!).filter(Boolean)
}

/** Browser-relative Host route serving one announced `workspace/changes` summary (mirrors DSH `ui-deliverables`). */
export const WING_CHANGES_SUMMARY_ROUTE = 'api/changes.summary'

/**
 * Builds the document-relative authenticated URL for a Host `workspace/changes` summary.
 */
export function buildChangesSummaryUrl(sessionId: string, seq: number): string {
  return `${WING_CHANGES_SUMMARY_ROUTE}?${new URLSearchParams({
    sessionId,
    seq: String(seq),
  })}`
}

/**
 * Validates decoded JSON from `api/changes.summary` (mirrors `isChangesSummary` in `ui-deliverables`).
 */
export function parseHostChangesSummary(value: unknown): WingHostChangesSummaryLike | null {
  const rec = asPlainRecord(value)
  if (!rec) return null
  const { turn, files, total, added, deleted } = rec
  if (
    typeof turn !== 'number' ||
    !Number.isSafeInteger(turn) ||
    turn < 1 ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    typeof added !== 'number' ||
    !Number.isSafeInteger(added) ||
    typeof deleted !== 'number' ||
    !Number.isSafeInteger(deleted) ||
    !Array.isArray(files)
  ) {
    return null
  }

  const parsedFiles: WingHostChangesSummaryFileLike[] = []
  for (const rawFile of files) {
    const f = asPlainRecord(rawFile)
    if (!f) return null
    if (
      typeof f.path !== 'string' ||
      f.path.length === 0 ||
      typeof f.display !== 'string' ||
      f.display.length === 0 ||
      typeof f.added !== 'number' ||
      !Number.isSafeInteger(f.added) ||
      typeof f.deleted !== 'number' ||
      !Number.isSafeInteger(f.deleted) ||
      (f.binary !== undefined && f.binary !== true) ||
      (f.oversized !== undefined && f.oversized !== true)
    ) {
      return null
    }
    parsedFiles.push({
      path: f.path,
      display: f.display,
      added: f.added,
      deleted: f.deleted,
      ...(f.binary === true ? { binary: true as const } : {}),
      ...(f.oversized === true ? { oversized: true as const } : {}),
    })
  }

  return {
    turn,
    files: parsedFiles,
    total,
    added,
    deleted,
  }
}

function readTimelineTurns(
  timeline: WingTimelineSnapshotLike | null | undefined,
): readonly { readonly turn: number; readonly deliverables: WingDeliverablesTurnDataLike }[] {
  if (!timeline || !timeline.turns) return []
  const out: Array<{ readonly turn: number; readonly deliverables: WingDeliverablesTurnDataLike }> = []

  const readTurnEntry = (turnNum: number): WingTurnLocationLike | undefined => {
    if (timeline.turns instanceof Map) {
      return timeline.turns.get(turnNum)
    }
    return (timeline.turns as Readonly<Record<string, WingTurnLocationLike>>)[String(turnNum)]
  }

  const turnNumbers: readonly number[] = Array.isArray(timeline.turnOrder)
    ? timeline.turnOrder
    : timeline.turns instanceof Map
      ? [...timeline.turns.keys()]
      : Object.keys(timeline.turns)
          .map(k => Number(k))
          .filter(n => Number.isFinite(n))

  for (const turnNum of turnNumbers) {
    if (!Number.isSafeInteger(turnNum) || turnNum < 1) continue
    const loc = readTurnEntry(turnNum)
    const rawDeliverables = loc?.data?.get?.('deliverables')
    const rec = asPlainRecord(rawDeliverables)
    if (!rec) continue
    out.push({
      turn: turnNum,
      deliverables: rec as WingDeliverablesTurnDataLike,
    })
  }
  return out
}

function extractToolMutationPath(toolName: string, rawArgs: unknown): string | null {
  let args: Record<string, unknown> | null = null
  if (typeof rawArgs === 'string') {
    try {
      args = asPlainRecord(JSON.parse(rawArgs))
    } catch {
      return null
    }
  } else {
    args = asPlainRecord(rawArgs)
  }
  if (!args) return null

  if (toolName === 'write') {
    return typeof args.content === 'string' ? (nonEmptyPath(args.file_path) ?? null) : null
  }
  if (toolName === 'edit') {
    if (
      typeof args.old_string === 'string' &&
      args.old_string.length > 0 &&
      typeof args.new_string === 'string' &&
      args.old_string !== args.new_string
    ) {
      return nonEmptyPath(args.file_path) ?? null
    }
    return null
  }
  if (toolName === 'str_replace_editor') {
    const targetPath = nonEmptyPath(args.path)
    if (!targetPath) return null
    if (args.command === 'create' && typeof args.file_text === 'string') return targetPath
    if (
      args.command === 'str_replace' &&
      typeof args.old_str === 'string' &&
      args.old_str.length > 0
    ) {
      return targetPath
    }
    if (
      args.command === 'insert' &&
      typeof args.insert_line === 'number' &&
      Number.isInteger(args.insert_line) &&
      args.insert_line >= 0 &&
      typeof args.new_str === 'string'
    ) {
      return targetPath
    }
  }
  return null
}

/**
 * Extracts all `workspace/changes` `{ turn, seq }` announcements from a DSH `ChatSnapshot.timeline`
 * and/or raw session events so the wing can fetch their Host diff summaries (`api/changes.summary`).
 */
export function extractWorkspaceChangesAnnouncements(input: {
  readonly timeline?: WingTimelineSnapshotLike | null
  readonly events?: readonly WingSessionEventLike[] | null
}): readonly WingChangesAnnouncement[] {
  const byTurn = new Map<number, WingChangesAnnouncement>()
  const turnOrder: number[] = []

  const recordAnnouncement = (turn: number, seq: number): void => {
    if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(seq) || seq < 0) return
    if (!byTurn.has(turn)) {
      turnOrder.push(turn)
    }
    // Match `ui-deliverables`: latest announcement seq for a turn wins.
    const existing = byTurn.get(turn)
    if (!existing || seq >= existing.seq) {
      byTurn.set(turn, { turn, seq })
    }
  }

  for (const { turn, deliverables } of readTimelineTurns(input.timeline)) {
    const seq = deliverables.changes?.seq
    if (typeof seq === 'number') {
      recordAnnouncement(turn, seq)
    }
  }

  if (Array.isArray(input.events)) {
    for (const rawEvent of input.events) {
      if (!rawEvent || typeof rawEvent !== 'object') continue
      if (rawEvent.type !== 'workspace/changes') continue
      const dataRec = asPlainRecord(rawEvent.data)
      const turn = dataRec?.turn
      const seq = rawEvent.seq
      if (typeof turn === 'number' && typeof seq === 'number') {
        recordAnnouncement(turn, seq)
      }
    }
  }

  return turnOrder.map(turn => byTurn.get(turn)!).filter(Boolean)
}

/**
 * Aggregates real workspace changed files from DSH `ui-deliverables` sources:
 * 1. Host-served `ChangesSummary` responses (`api/changes.summary`) carrying exact `+added / -deleted` & `turn/seq/fileIndex`
 * 2. Inline `workspace/changes` file lists (if embedded directly on events)
 * 3. `deliverables/presented` files (`timeline` deliverables & raw `deliverables/presented` events)
 * 4. Successful first-party mutation paths (`deliverables.produced` & `write`/`edit`/`str_replace_editor` tool calls)
 *
 * Deduplicates by normalized path while always preferring richer `ChangesSummary` records with diff coordinates.
 */
const ABSOLUTE_OS_TEMP_PATH_RE =
  /^(?:[A-Za-z]:[\\/]Users[\\/][^\\/]+[\\/]AppData[\\/]Local[\\/]Temp[\\/]|[A-Za-z]:[\\/]Windows[\\/]Temp[\\/]|\/(?:private\/)?var\/folders\/|\/(?:private\/)?tmp\/)/i

function isPathInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const normCandidate = candidatePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const normRoot = rootDir.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normCandidate || !normRoot) return false
  const isWin = /^[A-Za-z]:\//.test(normRoot) || /^[A-Za-z]:\//.test(normCandidate)
  const a = isWin ? normCandidate.toLowerCase() : normCandidate
  const b = isWin ? normRoot.toLowerCase() : normRoot
  return a === b || a.startsWith(`${b}/`)
}

/**
 * Identifies absolute OS temp scratch scripts (e.g. `C:\Users\...\AppData\Local\Temp\...`,
 * `/tmp/...`) outside the session's active workspace root that pollute heuristic deliverable
 * extractions. Never matches relative repository paths (`src/windows/temp/a.ts`) or files
 * inside an explicit workspace directory (`/tmp/worktree/...`) (`UX4-P2-16`).
 */
export function isTransientTempFilePath(
  rawPath: string | null | undefined,
  workspaceCwd?: string | null,
): boolean {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return false
  const candidate = rawPath.trim()
  if (workspaceCwd && workspaceCwd.trim().length > 0 && isPathInsideDirectory(candidate, workspaceCwd.trim())) {
    return false
  }
  return ABSOLUTE_OS_TEMP_PATH_RE.test(candidate)
}

export function hasOpeningMemorySignal(
  opening: ApsisSessionOpeningMemoryLike | null | undefined,
): boolean {
  if (!opening) return false
  if (
    opening.status === 'incognito' ||
    opening.status === 'group_ephemeral' ||
    opening.status === 'disabled'
  ) {
    return true
  }
  return (
    (opening.coreLineCount ?? 0) > 0 ||
    (typeof opening.coreMarkdown === 'string' && opening.coreMarkdown.trim().length > 0) ||
    (Array.isArray(opening.sharedFacts) && opening.sharedFacts.length > 0) ||
    (Array.isArray(opening.handoffEntries) && opening.handoffEntries.length > 0) ||
    Boolean(opening.soloAwaySummary && opening.soloAwaySummary.trim().length > 0)
  )
}

export function extractChangedFilesFromDeliverables(input: {
  readonly timeline?: WingTimelineSnapshotLike | null
  readonly events?: readonly WingSessionEventLike[] | null
  readonly summariesBySeq?: Readonly<Record<number, WingHostChangesSummaryLike>> | ReadonlyMap<number, WingHostChangesSummaryLike> | null
  readonly workspaceCwd?: string | null
}): readonly WingChangedFileInput[] {
  const byPath = new Map<string, { readonly input: WingChangedFileInput; readonly richness: number }>()
  const order: string[] = []

  const upsert = (entry: WingChangedFileInput, richness: number): void => {
    const rawPath = nonEmptyPath(entry.display) ?? nonEmptyPath(entry.path)
    if (!rawPath) return
    // Always preserve authoritative host `ChangesSummary` / `workspace/changes` diff records (richness >= 3);
    // only filter absolute OS scratch paths on heuristic tool/deliverable extractions (`UX4-P2-16`).
    const isAuthoritativeChange = entry.sourceKind === 'changes' || richness >= 3
    if (
      !isAuthoritativeChange &&
      (isTransientTempFilePath(entry.path, input.workspaceCwd) ||
        isTransientTempFilePath(entry.display, input.workspaceCwd))
    ) {
      return
    }
    const key = rawPath.replace(/\\/g, '/')
    const existing = byPath.get(key)
    if (!existing) {
      order.push(key)
      byPath.set(key, { input: entry, richness })
      return
    }
    if (richness >= existing.richness) {
      byPath.set(key, { input: entry, richness })
    }
  }

  const readSummary = (seq: number): WingHostChangesSummaryLike | undefined => {
    if (!input.summariesBySeq) return undefined
    if (input.summariesBySeq instanceof Map) return input.summariesBySeq.get(seq)
    return (input.summariesBySeq as Readonly<Record<number, WingHostChangesSummaryLike>>)[seq]
  }

  // 1. Collect fallback produced & presented paths from `timeline` deliverables
  const timelineEntries = readTimelineTurns(input.timeline)
  for (const { turn, deliverables } of timelineEntries) {
    if (Array.isArray(deliverables.produced)) {
      for (const prod of deliverables.produced) {
        const path = nonEmptyPath(prod?.path)
        if (!path) continue
        upsert({ path, added: 0, deleted: 0, status: 'modified', sourceKind: 'produced', turn }, 1)
      }
    }
    if (Array.isArray(deliverables.presented)) {
      for (let i = 0; i < deliverables.presented.length; i += 1) {
        const pres = deliverables.presented[i]
        const path = nonEmptyPath(pres?.path)
        if (!path) continue
        upsert(
          {
            path,
            added: 0,
            deleted: 0,
            status: 'modified',
            sourceKind: 'presented',
            turn,
            ...(typeof pres?.seq === 'number' ? { seq: pres.seq } : {}),
            fileIndex: typeof pres?.index === 'number' ? pres.index : i,
          },
          2,
        )
      }
    }
  }

  // 2. Scan raw session events (`deliverables/presented`, `tool/call`+`tool/result`, inline `workspace/changes`)
  if (Array.isArray(input.events)) {
    const pendingMutations = new Map<string, { readonly path: string; readonly turn?: number }>()

    for (const rawEvent of input.events) {
      if (!rawEvent || typeof rawEvent !== 'object') continue
      const dataRec = asPlainRecord(rawEvent.data)

      if (rawEvent.type === 'tool/call' && dataRec) {
        const callId = nonEmptyString(dataRec.callId) ?? (typeof dataRec.callId === 'number' ? String(dataRec.callId) : undefined)
        const toolName = nonEmptyString(dataRec.name)
        if (callId && toolName) {
          const mutPath = extractToolMutationPath(toolName, dataRec.arguments)
          if (mutPath) {
            const turn = typeof dataRec.turn === 'number' ? dataRec.turn : undefined
            pendingMutations.set(callId, { path: mutPath, ...(turn !== undefined ? { turn } : {}) })
          }
        }
      } else if (rawEvent.type === 'tool/result' && dataRec) {
        const msgRec = asPlainRecord(dataRec.message)
        if (msgRec && msgRec.isError !== true) {
          const srcRec = asPlainRecord(msgRec.source)
          const callId =
            nonEmptyString(srcRec?.callId) ??
            (typeof srcRec?.callId === 'number' ? String(srcRec.callId) : undefined)
          const pending = callId ? pendingMutations.get(callId) : undefined
          if (pending) {
            const metaRec = asPlainRecord(dataRec.meta)
            const resolvedPath = nonEmptyPath(metaRec?.path) ?? pending.path
            upsert(
              {
                path: resolvedPath,
                added: 0,
                deleted: 0,
                status: 'modified',
                sourceKind: 'produced',
                ...(pending.turn !== undefined ? { turn: pending.turn } : {}),
              },
              1,
            )
          }
        }
      } else if (rawEvent.type === 'deliverables/presented' && dataRec && Array.isArray(dataRec.files)) {
        const turn = typeof dataRec.turn === 'number' ? dataRec.turn : undefined
        const seq = typeof rawEvent.seq === 'number' ? rawEvent.seq : undefined
        for (let i = 0; i < dataRec.files.length; i += 1) {
          const fRec = asPlainRecord(dataRec.files[i])
          const path = nonEmptyPath(fRec?.path)
          if (!path) continue
          upsert(
            {
              path,
              added: 0,
              deleted: 0,
              status: 'modified',
              sourceKind: 'presented',
              ...(turn !== undefined ? { turn } : {}),
              ...(seq !== undefined ? { seq } : {}),
              fileIndex: i,
            },
            2,
          )
        }
      } else if (rawEvent.type === 'workspace/changes' && dataRec && Array.isArray(dataRec.files)) {
        const turn = typeof dataRec.turn === 'number' ? dataRec.turn : undefined
        const seq = typeof rawEvent.seq === 'number' ? rawEvent.seq : undefined
        for (let i = 0; i < dataRec.files.length; i += 1) {
          const fRec = asPlainRecord(dataRec.files[i])
          const path = nonEmptyPath(fRec?.path)
          const display = nonEmptyPath(fRec?.display) ?? path
          if (!path || !display) continue
          upsert(
            {
              path,
              display,
              added: asNonNegativeInt(fRec?.added),
              deleted: asNonNegativeInt(fRec?.deleted),
              ...(typeof fRec?.status === 'string' ? { status: fRec.status } : {}),
              sourceKind: 'changes',
              ...(fRec?.binary === true ? { binary: true } : {}),
              ...(fRec?.oversized === true ? { oversized: true } : {}),
              ...(turn !== undefined ? { turn } : {}),
              ...(seq !== undefined ? { seq } : {}),
              fileIndex: i,
            },
            3,
          )
        }
      }
    }
  }

  // 3. Overlay authoritative Host `ChangesSummary` entries (richness = 4, always wins)
  const announcements = extractWorkspaceChangesAnnouncements({
    timeline: input.timeline,
    events: input.events,
  })
  for (const { seq } of announcements) {
    const summary = readSummary(seq)
    if (!summary) continue
    for (let i = 0; i < summary.files.length; i += 1) {
      const file = summary.files[i]!
      upsert(
        {
          path: file.path,
          display: file.display,
          added: file.added,
          deleted: file.deleted,
          sourceKind: 'changes',
          ...(file.binary === true ? { binary: true } : {}),
          ...(file.oversized === true ? { oversized: true } : {}),
          turn: summary.turn,
          seq,
          fileIndex: i,
        },
        4,
      )
    }
  }

  return order.map(key => byPath.get(key)!.input)
}

/**
 * Aggregates child subagent sessions (`parentId === sessionId`), active/queued scheduler
 * background tasks, and memory dreaming progress into one unified section list.
 */
export function aggregateSubagentsAndTasks(input: {
  readonly sessionId: string | null | undefined
  readonly sessions?: readonly WingSessionRecordLike[] | null
  readonly subagentCatalog?: readonly WingSubagentCatalogEntryLike[] | null
  readonly teamTasks?: readonly WingTeamTaskLike[] | null
  readonly coreInfraSnapshot?: ApsisCoreInfraSnapshotLike | null
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly agentId?: string | null
  readonly untitledFallback?: string
}): readonly WingSubagentSectionItem[] {
  const results: WingSubagentSectionItem[] = []
  const targetSessionId = normalizeApsisSessionId(input.sessionId)
  const untitledFallback = nonEmptyString(input.untitledFallback) ?? 'Untitled session'

  const catalogById = new Map<string, WingSubagentCatalogEntryLike>()
  if (Array.isArray(input.subagentCatalog)) {
    for (const entry of input.subagentCatalog) {
      const cid = nonEmptyString(entry?.id)
      if (!cid) continue
      const norm = normalizeApsisSessionId(cid)
      if (norm) catalogById.set(norm, entry)
    }
  }

  const seenSubagents = new Set<string>()
  const sessionsById = new Map<string, WingSessionRecordLike>()
  if (Array.isArray(input.sessions)) {
    for (const sess of input.sessions) {
      const cid = nonEmptyString(sess?.id) ?? nonEmptyString(sess?.sessionId)
      const norm = normalizeApsisSessionId(cid)
      if (norm) sessionsById.set(norm, sess)
    }
  }

  // 1a. Authoritative `subagentCatalog` entries (carry clean human `name`/`label` & `mode` for rightbar chat)
  if (targetSessionId && Array.isArray(input.subagentCatalog)) {
    for (const entry of input.subagentCatalog) {
      const childId = nonEmptyString(entry?.id)
      if (!childId) continue
      const normalizedChild = normalizeApsisSessionId(childId)
      if (!normalizedChild || normalizedChild === targetSessionId || seenSubagents.has(normalizedChild)) {
        continue
      }
      seenSubagents.add(normalizedChild)
      const sess = sessionsById.get(normalizedChild)
      const rawStatus = nonEmptyString(sess?.status)?.toLowerCase()
      let status: WingSubagentStatus = 'done'
      if (sess?.running === true || rawStatus === 'running' || rawStatus === 'active') {
        status = 'running'
      } else if (
        sess?.hasError === true ||
        Boolean(sess?.error) ||
        rawStatus === 'error' ||
        rawStatus === 'failed'
      ) {
        status = 'error'
      }
      const cleanTitle =
        nonEmptyString(entry.name) ??
        nonEmptyString(entry.label) ??
        nonEmptyString(sess?.title) ??
        untitledFallback
      const mode = nonEmptyString(entry.mode)
      results.push({
        kind: 'subagent',
        id: `subagent:${normalizedChild}`,
        sessionId: childId,
        parentId: input.sessionId ?? targetSessionId,
        title: cleanTitle,
        status,
        ...(mode ? { mode } : {}),
        canOpen: mode !== 'external',
        ...(typeof sess?.updatedAt === 'number' && Number.isFinite(sess.updatedAt)
          ? { updatedAt: sess.updatedAt }
          : typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? { updatedAt: entry.createdAt }
            : {}),
      })
    }
  }

  // 1b. Fallback direct child subagent sessions (`origin === 'subagent'` & `parentId === sessionId`)
  // Strictly requires `origin === 'subagent'` (or catalog membership) so normal forks & `/btw` branches
  // are never mistaken for subagents (`UX4-P2-12`).
  if (targetSessionId && Array.isArray(input.sessions)) {
    for (const sess of input.sessions) {
      if (!sess || typeof sess !== 'object') continue
      const rawParentId = nonEmptyString(sess.parentId) ?? nonEmptyString(sess.parentSessionId)
      if (!rawParentId) continue
      if (normalizeApsisSessionId(rawParentId) !== targetSessionId) continue

      const childId = nonEmptyString(sess.id) ?? nonEmptyString(sess.sessionId)
      if (!childId) continue
      const normalizedChild = normalizeApsisSessionId(childId)
      if (!normalizedChild || normalizedChild === targetSessionId || seenSubagents.has(normalizedChild)) {
        continue
      }
      const cat = catalogById.get(normalizedChild)
      const isVerifiedSubagent =
        nonEmptyString(sess.origin)?.toLowerCase() === 'subagent' || cat !== undefined
      if (!isVerifiedSubagent) continue
      seenSubagents.add(normalizedChild)

      const rawStatus = nonEmptyString(sess.status)?.toLowerCase()
      let status: WingSubagentStatus = 'done'
      if (sess.running === true || rawStatus === 'running' || rawStatus === 'active') {
        status = 'running'
      } else if (
        sess.hasError === true ||
        Boolean(sess.error) ||
        rawStatus === 'error' ||
        rawStatus === 'failed'
      ) {
        status = 'error'
      }

      const mode = nonEmptyString(cat?.mode) ?? 'unknown'
      results.push({
        kind: 'subagent',
        id: `subagent:${normalizedChild}`,
        sessionId: childId,
        parentId: rawParentId,
        title:
          nonEmptyString(cat?.name) ??
          nonEmptyString(cat?.label) ??
          nonEmptyString(sess.title) ??
          untitledFallback,
        status,
        mode,
        canOpen: mode !== 'external',
        ...(typeof sess.updatedAt === 'number' && Number.isFinite(sess.updatedAt)
          ? { updatedAt: sess.updatedAt }
          : {}),
      })
    }
  }

  // 1c. Shared Agent Team tasks (`useProjection('agentTeam')`)
  if (Array.isArray(input.teamTasks) && input.teamTasks.length > 0) {
    const rankStatus = (s: 'in_progress' | 'pending' | 'completed'): number =>
      s === 'in_progress' ? 0 : s === 'pending' ? 1 : 2
    const activeTasks: WingTeamTaskItem[] = []
    for (const task of input.teamTasks) {
      if (!task || typeof task !== 'object') continue
      const rawStatus = nonEmptyString(task.status)?.toLowerCase()
      if (rawStatus === 'deleted') continue
      const subject = nonEmptyString(task.subject)
      if (!subject) continue
      const status: 'in_progress' | 'pending' | 'completed' =
        rawStatus === 'in_progress'
          ? 'in_progress'
          : rawStatus === 'completed'
            ? 'completed'
            : 'pending'
      const taskId = nonEmptyString(task.id) ?? subject
      const ownerName = nonEmptyString(task.ownerName)
      activeTasks.push({
        kind: 'team_task',
        id: `team_task:${taskId}`,
        subject,
        status,
        ...(ownerName ? { ownerName } : {}),
      })
    }
    activeTasks.sort((a, b) => rankStatus(a.status) - rankStatus(b.status))
    results.push(...activeTasks)
  }

  // 2. Memory dreaming progress (running or queued)
  const resolvedAgentId =
    nonEmptyString(input.agentId) ??
    nonEmptyString(lookupBySessionId(input.memorySnapshot?.sessionAgents, input.sessionId)) ??
    nonEmptyString(input.memorySnapshot?.defaultAgentId)

  const agentMemoryView =
    resolvedAgentId &&
    input.memorySnapshot?.agents &&
    Object.prototype.hasOwnProperty.call(input.memorySnapshot.agents, resolvedAgentId)
      ? input.memorySnapshot.agents[resolvedAgentId]
      : undefined

  const dreaming = agentMemoryView?.dreaming
  const hasActiveDreaming = dreaming?.state === 'running' || dreaming?.state === 'queued'
  if (hasActiveDreaming && resolvedAgentId) {
    results.push({
      kind: 'dreaming',
      id: `dreaming:${resolvedAgentId}`,
      agentId: resolvedAgentId,
      status: dreaming.state === 'running' ? 'running' : 'queued',
      ...(nonEmptyString(dreaming.progress?.phase) ? { phase: dreaming.progress!.phase.trim() } : {}),
      ...(typeof dreaming.progress?.done === 'number' && Number.isFinite(dreaming.progress.done)
        ? { done: Math.max(0, Math.floor(dreaming.progress.done)) }
        : {}),
      ...(typeof dreaming.progress?.total === 'number' && Number.isFinite(dreaming.progress.total)
        ? { total: Math.max(0, Math.floor(dreaming.progress.total)) }
        : {}),
    })
  }

  // 3. Core-infra scheduler running & queued background tasks
  const scheduler = input.coreInfraSnapshot?.scheduler
  const seenTaskIds = new Set<string>()
  const pushTasks = (
    list: readonly ApsisBackgroundTaskSummaryLike[] | undefined,
    status: 'running' | 'queued',
  ): void => {
    if (!Array.isArray(list)) return
    for (const task of list) {
      if (!task || typeof task !== 'object') continue
      if (isInternalBackgroundTask(task)) continue
      const taskId = nonEmptyString(task.id)
      const taskKind = nonEmptyString(task.kind) ?? 'task'
      const dedupeKey = taskId ?? `${status}:${taskKind}:${nonEmptyString(task.label) ?? ''}`
      if (seenTaskIds.has(dedupeKey)) continue

      // Avoid duplicating an identical dreaming row when the rich Dreaming progress entry is already shown.
      const lowerKind = taskKind.toLowerCase()
      if (hasActiveDreaming && (lowerKind === 'dreaming' || lowerKind === 'memory:dreaming')) {
        continue
      }

      seenTaskIds.add(dedupeKey)
      results.push({
        kind: 'background_task',
        id: `task:${dedupeKey}`,
        label: nonEmptyString(task.label) ?? taskKind,
        taskKind,
        status,
        ...(nonEmptyString(task.scopeKey) ? { scopeKey: task.scopeKey!.trim() } : {}),
        ...(task.priority === 'high' || task.priority === 'normal' || task.priority === 'low'
          ? { priority: task.priority }
          : {}),
      })
    }
  }

  if (scheduler) {
    pushTasks(scheduler.runningTasks, 'running')
    pushTasks(scheduler.queuedTasks, 'queued')
  }

  return results
}

const CODE_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|css|scss|less|html|xml|json|yaml|yml|toml|md|mdx)$/i

function inferMediaKindFromMeta(
  explicitKind: string | undefined,
  mimeType: string | undefined,
  name: string,
): WingMediaKind {
  const lowerKind = explicitKind?.toLowerCase()
  if (lowerKind === 'image' || lowerKind === 'image_url') return 'image'
  if (lowerKind === 'code' || lowerKind === 'code-snippet' || lowerKind === 'snippet') return 'code'
  if (mimeType && mimeType.toLowerCase().startsWith('image/')) return 'image'
  if (CODE_FILE_EXT_RE.test(name)) return 'code'
  return 'file'
}

/**
 * Formats a byte size into a compact human-readable label (e.g. `420 B`, `14.2 KB`, `2.1 MB`).
 */
export function formatByteSize(bytes: number | undefined | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024)
    return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`
  }
  const gb = bytes / (1024 * 1024 * 1024)
  return `${Math.round(gb * 10) / 10} GB`
}

export interface ContextMediaAggregationResult {
  readonly items: readonly WingMediaAttachmentItem[]
  readonly collapsedToolScreenshotCount: number
  readonly toolScreenshots: readonly WingMediaAttachmentItem[]
}

function isToolResultEvent(rawEvent: WingSessionEventLike | null | undefined): boolean {
  if (!rawEvent || typeof rawEvent !== 'object') return false
  const rawType = typeof rawEvent.type === 'string' ? rawEvent.type.toLowerCase() : ''
  if (rawType === 'tool/result' || rawType === 'tool' || rawType === 'tool-result' || rawType === 'tool-call' || rawType.includes('tool')) {
    return true
  }
  const rawRec = asPlainRecord(rawEvent)
  const rawRole = typeof rawRec?.role === 'string' ? rawRec.role.toLowerCase() : ''
  if (rawRole === 'tool' || rawRole === 'toolresult' || rawRole === 'tool_result') return true
  const rawKind = typeof rawRec?.kind === 'string' ? rawRec.kind.toLowerCase() : ''
  if (
    rawKind === 'tool' ||
    rawKind === 'tool-result' ||
    rawKind === 'tool-call' ||
    rawKind === 'tool_result' ||
    rawKind.includes('tool') ||
    typeof rawRec?.callId === 'string' ||
    typeof rawRec?.toolCallId === 'string' ||
    typeof rawRec?.toolName === 'string'
  ) {
    return true
  }
  const rawSourceKind = asPlainRecord(rawRec?.source)?.kind
  if (typeof rawSourceKind === 'string' && rawSourceKind.toLowerCase() === 'tool') {
    return true
  }
  const dataRec = asPlainRecord(rawEvent.data)
  const dataRole = typeof dataRec?.role === 'string' ? dataRec.role.toLowerCase() : ''
  const dataKind = typeof dataRec?.kind === 'string' ? dataRec.kind.toLowerCase() : ''
  const dataSourceKind = asPlainRecord(dataRec?.source)?.kind
  if (
    dataRole === 'tool' ||
    dataRole === 'toolresult' ||
    dataRole === 'tool_result' ||
    dataKind.includes('tool') ||
    (typeof dataSourceKind === 'string' && dataSourceKind.toLowerCase() === 'tool') ||
    typeof dataRec?.callId === 'string' ||
    typeof dataRec?.toolCallId === 'string' ||
    typeof dataRec?.toolName === 'string'
  ) {
    return true
  }
  const msgRec = asPlainRecord(dataRec?.message)
  const msgRole = typeof msgRec?.role === 'string' ? msgRec.role.toLowerCase() : ''
  const msgSourceKind = asPlainRecord(msgRec?.source)?.kind
  return (
    msgRole === 'tool' ||
    msgRole === 'toolresult' ||
    msgRole === 'tool_result' ||
    (typeof msgSourceKind === 'string' && msgSourceKind.toLowerCase() === 'tool') ||
    typeof msgRec?.callId === 'string' ||
    typeof msgRec?.toolCallId === 'string' ||
    typeof msgRec?.toolName === 'string'
  )
}

/**
 * Aggregates mounted images, files, and code attachments from session events and explicit inputs,
 * filtering out unnamed tool-result screenshot floods (which lack file names, paths, or previews).
 */
export function aggregateContextMediaWithMeta(
  events: readonly WingSessionEventLike[] | null | undefined,
  extraItems?: readonly WingMediaAttachmentItem[] | null,
): ContextMediaAggregationResult {
  const byKey = new Map<string, WingMediaAttachmentItem>()
  const metaByKey = new Map<
    string,
    { readonly attachmentId?: string; readonly eventSeed?: string }
  >()
  const eventScopedAttachmentKeys = new Map<string, string[]>()
  const eventScopedPathKeys = new Map<string, string[]>()
  const eventScopedNameKeys = new Map<string, string[]>()
  const order: string[] = []
  const toolScreenshots: WingMediaAttachmentItem[] = []

  const normalizeMediaPathKey = (rawPath: string | undefined): string | undefined =>
    rawPath ? rawPath.replace(/\\/g, '/') : undefined

  const normalizeMediaNameKey = (rawName: string): string | null => {
    const normalizedName = rawName.trim().toLowerCase()
    if (!normalizedName || /^image-\d+$/.test(normalizedName)) return null
    return normalizedName
  }

  const hasConflictingStrongIdentity = (
    existing: WingMediaAttachmentItem,
    existingAttachmentId: string | undefined,
    incoming: WingMediaAttachmentItem,
    incomingAttachmentId: string | undefined,
  ): boolean => {
    const existingPath = normalizeMediaPathKey(existing.path)
    const incomingPath = normalizeMediaPathKey(incoming.path)
    if (existingPath && incomingPath && existingPath !== incomingPath) return true
    if (existingAttachmentId && incomingAttachmentId && existingAttachmentId !== incomingAttachmentId) {
      return true
    }
    if (
      existing.sizeBytes !== undefined &&
      incoming.sizeBytes !== undefined &&
      existing.sizeBytes !== incoming.sizeBytes
    ) {
      return true
    }
    if (
      existing.thumbnailUrl &&
      incoming.thumbnailUrl &&
      existing.thumbnailUrl !== incoming.thumbnailUrl
    ) {
      return true
    }
    return false
  }

  const mergeMediaItems = (
    existing: WingMediaAttachmentItem,
    incoming: WingMediaAttachmentItem,
  ): WingMediaAttachmentItem => ({
    ...existing,
    ...(existing.mimeType ? {} : incoming.mimeType ? { mimeType: incoming.mimeType } : {}),
    ...(existing.sizeBytes !== undefined
      ? {}
      : incoming.sizeBytes !== undefined
        ? { sizeBytes: incoming.sizeBytes }
        : {}),
    ...(existing.thumbnailUrl
      ? {}
      : incoming.thumbnailUrl
        ? { thumbnailUrl: incoming.thumbnailUrl }
        : {}),
    ...(!existing.imageRef && incoming.imageRef ? { imageRef: incoming.imageRef } : {}),
    ...(existing.path ? {} : incoming.path ? { path: incoming.path } : {}),
    ...(existing.language ? {} : incoming.language ? { language: incoming.language } : {}),
  })

  const indexKeyForEvent = (
    key: string,
    item: WingMediaAttachmentItem,
    attachmentId: string | undefined,
    eventSeed: string | undefined,
  ): void => {
    if (!eventSeed) return
    if (attachmentId) {
      const attIdxKey = `${eventSeed}::${item.mediaKind}::att:${attachmentId}`
      const list = eventScopedAttachmentKeys.get(attIdxKey) ?? []
      if (!list.includes(key)) {
        list.push(key)
        eventScopedAttachmentKeys.set(attIdxKey, list)
      }
    }
    const normPath = normalizeMediaPathKey(item.path)
    if (normPath) {
      const pathIdxKey = `${eventSeed}::${item.mediaKind}::path:${normPath}`
      const list = eventScopedPathKeys.get(pathIdxKey) ?? []
      if (!list.includes(key)) {
        list.push(key)
        eventScopedPathKeys.set(pathIdxKey, list)
      }
    }
    const normName = normalizeMediaNameKey(item.name)
    if (normName) {
      const nameIdxKey = `${eventSeed}::${item.mediaKind}::name:${normName}`
      const list = eventScopedNameKeys.get(nameIdxKey) ?? []
      if (!list.includes(key)) {
        list.push(key)
        eventScopedNameKeys.set(nameIdxKey, list)
      }
    }
  }

  const tryMergeIntoCandidate = (
    candidateKey: string,
    item: WingMediaAttachmentItem,
    explicitAttachmentId?: string,
    eventSeed?: string,
  ): boolean => {
    const existing = byKey.get(candidateKey)
    if (!existing) return false
    const existingMeta = metaByKey.get(candidateKey)
    if (
      hasConflictingStrongIdentity(
        existing,
        existingMeta?.attachmentId,
        item,
        explicitAttachmentId,
      )
    ) {
      return false
    }
    const merged = mergeMediaItems(existing, item)
    const effectiveAttId = existingMeta?.attachmentId ?? explicitAttachmentId
    byKey.set(candidateKey, merged)
    if (!existingMeta?.attachmentId && explicitAttachmentId) {
      metaByKey.set(candidateKey, { ...existingMeta, attachmentId: explicitAttachmentId })
    }
    indexKeyForEvent(candidateKey, merged, effectiveAttId, existingMeta?.eventSeed)
    if (eventSeed && eventSeed !== existingMeta?.eventSeed) {
      indexKeyForEvent(candidateKey, merged, effectiveAttId, eventSeed)
    }
    return true
  }

  const addItem = (
    item: WingMediaAttachmentItem,
    explicitAttachmentId?: string,
    eventSeed?: string,
  ): void => {
    const normalizedPath = normalizeMediaPathKey(item.path)
    const normalizedName = normalizeMediaNameKey(item.name)
    const dedupeKey = normalizedPath
      ? `${item.mediaKind}:${normalizedPath}`
      : item.thumbnailUrl
        ? `${item.mediaKind}:${item.thumbnailUrl}`
        : explicitAttachmentId
          ? `${item.mediaKind}:att:${explicitAttachmentId}`
          : `${eventSeed ?? 'extra'}::${item.mediaKind}:${item.name}:${String(item.sizeBytes ?? '')}`

    // Within the SAME message (`eventSeed`), match strongest identities first so complementary
    // `attachments[]` + `content[]` projections pair accurately without cross-message or weak-name leaks:
    // 1) exact `attachmentId` -> 2) exact `path` -> 3) weak `name` (+ compatible `sizeBytes`).
    if (eventSeed) {
      if (explicitAttachmentId) {
        const attCandidates =
          eventScopedAttachmentKeys.get(`${eventSeed}::${item.mediaKind}::att:${explicitAttachmentId}`) ?? []
        for (const candidateKey of attCandidates) {
          if (tryMergeIntoCandidate(candidateKey, item, explicitAttachmentId, eventSeed)) return
        }
      }
      if (normalizedPath) {
        const pathCandidates =
          eventScopedPathKeys.get(`${eventSeed}::${item.mediaKind}::path:${normalizedPath}`) ?? []
        for (const candidateKey of pathCandidates) {
          if (tryMergeIntoCandidate(candidateKey, item, explicitAttachmentId, eventSeed)) return
        }
      }
      if (normalizedName) {
        const nameCandidates =
          eventScopedNameKeys.get(`${eventSeed}::${item.mediaKind}::name:${normalizedName}`) ?? []
        if (item.sizeBytes !== undefined) {
          for (const candidateKey of nameCandidates) {
            const existing = byKey.get(candidateKey)
            if (
              existing?.sizeBytes === item.sizeBytes &&
              tryMergeIntoCandidate(candidateKey, item, explicitAttachmentId, eventSeed)
            ) {
              return
            }
          }
        }
        for (const candidateKey of nameCandidates) {
          if (tryMergeIntoCandidate(candidateKey, item, explicitAttachmentId, eventSeed)) return
        }
      }
    }

    if (tryMergeIntoCandidate(dedupeKey, item, explicitAttachmentId, eventSeed)) return

    const finalKey = byKey.has(dedupeKey) ? `${dedupeKey}#${String(order.length)}` : dedupeKey
    order.push(finalKey)
    byKey.set(finalKey, item)
    metaByKey.set(finalKey, {
      ...(explicitAttachmentId ? { attachmentId: explicitAttachmentId } : {}),
      ...(eventSeed ? { eventSeed } : {}),
    })
    indexKeyForEvent(finalKey, item, explicitAttachmentId, eventSeed)
  }

  if (Array.isArray(extraItems)) {
    for (const item of extraItems) {
      if (!item || typeof item !== 'object') continue
      const name = nonEmptyString(item.name)
      if (!name) continue
      const mediaKind: WingMediaKind =
        item.mediaKind === 'image' || item.mediaKind === 'code' ? item.mediaKind : 'file'
      addItem({
        ...item,
        id: nonEmptyString(item.id) ?? `${mediaKind}:${name}`,
        name,
        mediaKind,
      })
    }
  }

  let autoIdx = 0
  const seenCollapsedToolKeys = new Set<string>()
  const inspectAttachmentObj = (
    raw: unknown,
    fromToolResult: boolean,
    eventDedupeSeed?: string,
    slotSuffix?: string,
  ): void => {
    const rec = asPlainRecord(raw)
    if (!rec) return

    const attachmentRec = asPlainRecord(rec.attachment)
    const rawType = nonEmptyString(rec.type) ?? nonEmptyString(rec.kind)
    const mimeType =
      nonEmptyString(rec.mimeType) ??
      nonEmptyString(rec.mediaType) ??
      nonEmptyString(attachmentRec?.mimeType) ??
      nonEmptyString(attachmentRec?.mediaType)
    const path = nonEmptyPath(rec.path) ?? nonEmptyPath(attachmentRec?.path)
    const imageUrlObj = asPlainRecord(rec.imageUrl)
    const thumbnailUrl =
      nonEmptyString(rec.thumbnailUrl) ??
      nonEmptyString(rec.dataUrl) ??
      nonEmptyString(rec.url) ??
      nonEmptyString(rec.src) ??
      nonEmptyString(attachmentRec?.thumbnailUrl) ??
      nonEmptyString(attachmentRec?.dataUrl) ??
      nonEmptyString(attachmentRec?.url) ??
      (typeof rec.imageUrl === 'string'
        ? nonEmptyString(rec.imageUrl)
        : nonEmptyString(imageUrlObj?.url))

    const isImageBlock =
      rawType === 'image' ||
      rawType === 'image_url' ||
      Boolean(mimeType && mimeType.toLowerCase().startsWith('image/'))
    const isFileOrCodeBlock =
      rawType === 'file' ||
      rawType === 'attachment' ||
      rawType === 'document' ||
      rawType === 'code' ||
      rawType === 'code-snippet' ||
      Boolean(path)

    if (!isImageBlock && !isFileOrCodeBlock) return

    const explicitName =
      nonEmptyString(rec.name) ??
      nonEmptyString(rec.filename) ??
      nonEmptyString(rec.fileName) ??
      nonEmptyString(attachmentRec?.name) ??
      nonEmptyString(attachmentRec?.filename) ??
      nonEmptyString(attachmentRec?.fileName) ??
      (path ? splitFilePath(path).basename : undefined)

    const attachmentId =
      nonEmptyString(attachmentRec?.attachmentId) ??
      nonEmptyString(attachmentRec?.id) ??
      nonEmptyString(rec.attachmentId) ??
      nonEmptyString(rec.id)

    const imageRef = isImageBlock && nonEmptyString(attachmentRec?.attachmentId) ? attachmentRec : null

    // Collapse ONLY anonymous tool-result screenshot floods (e.g. headless browser/Playwright
    // tool outputs without a filename or path). Real user-uploaded `ImageBlock` attachments
    // (which carry DSH `block.attachment` refs without a top-level URL) are ALWAYS preserved (`UX4-P2-15`).
    if (fromToolResult && isImageBlock && !explicitName && !path) {
      const effectiveCollapsedKey =
        eventDedupeSeed && attachmentId
          ? `${eventDedupeSeed}:id:${attachmentId}`
          : eventDedupeSeed && slotSuffix
            ? `${eventDedupeSeed}:${slotSuffix}`
            : attachmentId
              ? `id:${attachmentId}`
              : undefined
      if (effectiveCollapsedKey) {
        if (seenCollapsedToolKeys.has(effectiveCollapsedKey)) return
        seenCollapsedToolKeys.add(effectiveCollapsedKey)
      }
      toolScreenshots.push({
        id: effectiveCollapsedKey ?? `shot:${toolScreenshots.length}`,
        name: '',
        mediaKind: 'image',
        mimeType,
        thumbnailUrl,
        ...(imageRef ? { imageRef } : {}),
        sizeBytes: asNonNegativeInt(attachmentRec?.bytes ?? rec.sizeBytes) || undefined,
      })
      return
    }

    const fallbackName = isImageBlock ? `image-${String(++autoIdx)}` : undefined
    const name = explicitName ?? fallbackName
    if (!name) return

    const mediaKind = inferMediaKindFromMeta(rawType, mimeType, name)
    const rawSize =
      typeof rec.sizeBytes === 'number' && Number.isFinite(rec.sizeBytes) && rec.sizeBytes >= 0
        ? rec.sizeBytes
        : typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0
          ? rec.size
          : typeof attachmentRec?.bytes === 'number' &&
              Number.isFinite(attachmentRec.bytes) &&
              attachmentRec.bytes >= 0
            ? attachmentRec.bytes
            : typeof attachmentRec?.sizeBytes === 'number' &&
                Number.isFinite(attachmentRec.sizeBytes) &&
                attachmentRec.sizeBytes >= 0
              ? attachmentRec.sizeBytes
              : typeof attachmentRec?.size === 'number' &&
                  Number.isFinite(attachmentRec.size) &&
                  attachmentRec.size >= 0
                ? attachmentRec.size
                : undefined
    const sizeBytes = rawSize !== undefined ? Math.floor(rawSize) : undefined
    const language = nonEmptyString(rec.language)
    const id = attachmentId ?? `${mediaKind}:${path ?? name}:${String(order.length)}`

    addItem(
      {
        id,
        name,
        mediaKind,
        ...(mimeType ? { mimeType } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(imageRef ? { imageRef } : {}),
        ...(mediaKind === 'image' && thumbnailUrl ? { thumbnailUrl } : {}),
        ...(path ? { path } : {}),
        ...(language ? { language } : {}),
      },
      attachmentId,
      eventDedupeSeed,
    )
  }

  if (Array.isArray(events)) {
    for (let eventIdx = 0; eventIdx < events.length; eventIdx += 1) {
      const rawEvent = events[eventIdx]
      const fromToolResult = isToolResultEvent(rawEvent)
      const rawRec = asPlainRecord(rawEvent)
      const dataRec = asPlainRecord(rawEvent?.data)
      const msgRec = asPlainRecord(dataRec?.message)
      const msgSourceRec = asPlainRecord(msgRec?.source)
      const rawSourceRec = asPlainRecord(rawRec?.source)
      const eventDedupeSeed =
        nonEmptyString(rawRec?.callId) ??
        nonEmptyString(rawRec?.toolCallId) ??
        nonEmptyString(dataRec?.callId) ??
        nonEmptyString(dataRec?.toolCallId) ??
        nonEmptyString(msgRec?.toolCallId) ??
        nonEmptyString(msgSourceRec?.callId) ??
        nonEmptyString(rawSourceRec?.callId) ??
        (typeof rawEvent?.seq === 'number'
          ? `seq:${String(rawEvent.seq)}`
          : `idx:${String(eventIdx)}`)
      const { content, attachments } = unwrapEventPayload(rawEvent)
      if (Array.isArray(attachments)) {
        for (let i = 0; i < attachments.length; i += 1) {
          inspectAttachmentObj(attachments[i], fromToolResult, eventDedupeSeed, `att:${String(i)}`)
        }
      }
      if (Array.isArray(content)) {
        for (let i = 0; i < content.length; i += 1) {
          inspectAttachmentObj(content[i], fromToolResult, eventDedupeSeed, `blk:${String(i)}`)
        }
      }
    }
  }

  return {
    items: order.map(key => byKey.get(key)!).filter(Boolean),
    collapsedToolScreenshotCount: toolScreenshots.length,
    toolScreenshots,
  }
}

export function aggregateContextMedia(
  events: readonly WingSessionEventLike[] | null | undefined,
  extraItems?: readonly WingMediaAttachmentItem[] | null,
): readonly WingMediaAttachmentItem[] {
  return aggregateContextMediaWithMeta(events, extraItems).items
}

const HANDOFF_TAG_ATTR_FROM_RE = /from_session="([^"]+)"/
const HANDOFF_TAG_ATTR_CREATED_RE = /created_at="([^"]+)"/

/**
 * Resolves the task-handoff origin anchor for a session:
 * 1. Primary: live `agents.sessions[sid].handoffFromSessionId` & `handoffSummary` / `handoffNote`.
 * 2. Cold fallback: scans session event stream for `source.kind === 'apsis:task-handoff'`.
 */
export function resolveHandoffAnchor(input: {
  readonly sessionId: string | null | undefined
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly events?: readonly WingSessionEventLike[] | null
}): WingHandoffAnchor | null {
  const liveSession = lookupBySessionId(input.agentsSnapshot?.sessions, input.sessionId)
  const liveFrom = nonEmptyString(liveSession?.handoffFromSessionId)
  if (liveFrom) {
    const summary = nonEmptyString(liveSession?.handoffSummary)
    const note = nonEmptyString(liveSession?.handoffNote)
    const createdAt = nonEmptyString(liveSession?.handoffCreatedAt)
    return {
      fromSessionId: liveFrom,
      ...(summary ? { summary } : {}),
      ...(note ? { note } : {}),
      ...(createdAt ? { createdAt } : {}),
      source: 'live-store',
    }
  }

  if (!Array.isArray(input.events) || input.events.length === 0) {
    return null
  }

  for (const rawEvent of input.events) {
    const { source, content, text } = unwrapEventPayload(rawEvent)
    const rec = asPlainRecord(source)
    if (!rec || rec.kind !== 'apsis:task-handoff') continue

    let contentText = text ?? ''
    if (!contentText && Array.isArray(content)) {
      contentText = content
        .filter(block => block && block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text!)
        .join('\n')
    }

    const fromSessionId =
      nonEmptyString(rec.fromSessionId) ??
      nonEmptyString(HANDOFF_TAG_ATTR_FROM_RE.exec(contentText)?.[1])
    if (!fromSessionId) continue

    const summary = nonEmptyString(rec.summary)
    const note = nonEmptyString(rec.note)
    const createdAt =
      nonEmptyString(rec.createdAt) ??
      nonEmptyString(HANDOFF_TAG_ATTR_CREATED_RE.exec(contentText)?.[1])

    return {
      fromSessionId,
      ...(summary ? { summary } : {}),
      ...(note ? { note } : {}),
      ...(createdAt ? { createdAt } : {}),
      source: 'event-fallback',
    }
  }

  return null
}

/**
 * Derives active skills from the agent's `profile.skillFilter` and session-activated skills
 * (excluding any skills listed in `profile.skillFilter.blockedSkills`).
 */
export function aggregateActiveSkills(input: {
  readonly profile?: ApsisAgentProfileSummaryLike | null
  readonly modeKind?: ApsisSessionModeKind
  readonly sessionSkills?: readonly (string | { readonly name: string; readonly description?: string })[] | null
  readonly events?: readonly WingSessionEventLike[] | null
}): readonly WingSkillItem[] {
  const blocked = new Set<string>(
    (input.profile?.skillFilter?.blockedSkills ?? [])
      .map(name => name.trim())
      .filter(name => name.length > 0),
  )

  const byName = new Map<string, WingSkillItem>()
  const order: string[] = []

  const registerSkill = (
    rawName: string | undefined,
    source: 'profile' | 'session',
    description?: string,
  ): void => {
    const name = nonEmptyString(rawName)
    if (!name || blocked.has(name)) return
    const existing = byName.get(name)
    if (!existing) {
      order.push(name)
      byName.set(name, {
        id: `skill:${name}`,
        name,
        ...(nonEmptyString(description) ? { description: description!.trim() } : {}),
        source,
      })
      return
    }
    // Prefer 'session' provenance and richer description when seen from both sources.
    byName.set(name, {
      ...existing,
      source: existing.source === 'session' || source === 'session' ? 'session' : 'profile',
      ...(existing.description
        ? { description: existing.description }
        : nonEmptyString(description)
          ? { description: description!.trim() }
          : {}),
    })
  }

  // 1. Explicitly provided session-active skills
  if (Array.isArray(input.sessionSkills)) {
    for (const entry of input.sessionSkills) {
      if (typeof entry === 'string') {
        registerSkill(entry, 'session')
      } else if (entry && typeof entry === 'object') {
        registerSkill(entry.name, 'session', entry.description)
      }
    }
  }

  // 2. Skills invoked or attached inside session events
  if (Array.isArray(input.events)) {
    for (const rawEvent of input.events) {
      const { source, content, skillNames } = unwrapEventPayload(rawEvent)
      if (Array.isArray(skillNames)) {
        for (const name of skillNames) {
          registerSkill(name, 'session')
        }
      }
      const srcRec = asPlainRecord(source)
      if (srcRec?.kind === 'skill-invocation') {
        registerSkill(nonEmptyString(srcRec.skillName) ?? nonEmptyString(srcRec.name), 'session')
      }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          const toolName = nonEmptyString(block.toolName) ?? nonEmptyString(block.name)
          if (toolName === 'skill') {
            const argsRec = asPlainRecord(block.args) ?? asPlainRecord(block.input)
            registerSkill(
              nonEmptyString(argsRec?.name) ?? nonEmptyString(argsRec?.skill),
              'session',
            )
          }
        }
      }
    }
  }

  // 3. Profile-level allowed skills (`profile.skillFilter.chatAllowedSkills`)
  const profileAllowed = input.profile?.skillFilter?.chatAllowedSkills
  if (Array.isArray(profileAllowed)) {
    for (const name of profileAllowed) {
      registerSkill(name, 'profile')
    }
  }

  return order.map(name => byName.get(name)!).filter(Boolean)
}

/**
 * Convenience aggregator that assembles the complete 5-section `WingConversationData`
 * from live Apsis snapshots, session events, subagent sessions, changed files, and skills.
 */
export function buildWingConversationData(input: {
  readonly sessionId: string | null | undefined
  readonly events?: readonly WingSessionEventLike[] | null
  readonly timeline?: WingTimelineSnapshotLike | null
  readonly changesSummariesBySeq?:
    | Readonly<Record<number, WingHostChangesSummaryLike>>
    | ReadonlyMap<number, WingHostChangesSummaryLike>
    | null
  readonly openingMemory?: ApsisSessionOpeningMemoryLike | null
  readonly savedMemories?: readonly ApsisSessionMemoryItemLike[] | null
  readonly artifacts?: readonly WingArtifactItem[] | null
  readonly changedFiles?: readonly WingChangedFileInput[] | null
  readonly sessions?: readonly WingSessionRecordLike[] | null
  readonly subagentCatalog?: readonly WingSubagentCatalogEntryLike[] | null
  readonly teamTasks?: readonly WingTeamTaskLike[] | null
  readonly coreInfraSnapshot?: ApsisCoreInfraSnapshotLike | null
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly agentId?: string | null
  readonly modeKind?: ApsisSessionModeKind
  readonly extraMedia?: readonly WingMediaAttachmentItem[] | null
  readonly sessionSkills?: readonly (string | { readonly name: string; readonly description?: string })[] | null
  readonly workspaceCwd?: string | null
  readonly untitledFallback?: string
}): WingConversationData {
  const liveSession = lookupBySessionId(input.agentsSnapshot?.sessions, input.sessionId)
  const resolvedAgentId =
    nonEmptyString(input.agentId) ??
    nonEmptyString(liveSession?.agentId) ??
    nonEmptyString(lookupBySessionId(input.memorySnapshot?.sessionAgents, input.sessionId)) ??
    nonEmptyString(input.agentsSnapshot?.activeAgentId) ??
    nonEmptyString(input.agentsSnapshot?.defaultAgentId) ??
    nonEmptyString(input.memorySnapshot?.defaultAgentId) ??
    null

  const recalled = aggregateRecalledMemories(input.events)
  const saved = normalizeSavedMemoryItems(input.savedMemories, resolvedAgentId)
  const deliverableFiles = extractChangedFilesFromDeliverables({
    timeline: input.timeline,
    events: input.events,
    summariesBySeq: input.changesSummariesBySeq,
    workspaceCwd: input.workspaceCwd,
  })
  const mergedChangedFiles =
    input.changedFiles && input.changedFiles.length > 0
      ? [...deliverableFiles, ...input.changedFiles]
      : deliverableFiles
  const files = normalizeChangedFiles(mergedChangedFiles)

  const profile = resolvedAgentId
    ? input.agentsSnapshot?.profiles?.find(item => item.agentId === resolvedAgentId) ?? null
    : null

  const subagents = aggregateSubagentsAndTasks({
    sessionId: input.sessionId,
    sessions: input.sessions,
    subagentCatalog: input.subagentCatalog,
    teamTasks: input.teamTasks,
    coreInfraSnapshot: input.coreInfraSnapshot,
    memorySnapshot: input.memorySnapshot,
    agentId: resolvedAgentId,
    untitledFallback: input.untitledFallback,
  })

  const mediaRes = aggregateContextMediaWithMeta(input.events, input.extraMedia)
  const skills = aggregateActiveSkills({
    profile,
    modeKind: input.modeKind ?? liveSession?.modeKind,
    sessionSkills: input.sessionSkills,
    events: input.events,
  })
  const handoff = resolveHandoffAnchor({
    sessionId: input.sessionId,
    agentsSnapshot: input.agentsSnapshot,
    events: input.events,
  })

  return {
    memory: {
      ...(input.openingMemory !== undefined ? { opening: input.openingMemory } : {}),
      recalled,
      saved,
    },
    ...(input.artifacts && input.artifacts.length > 0 ? { artifacts: input.artifacts } : {}),
    files,
    subagents,
    media: mediaRes.items,
    ...(mediaRes.collapsedToolScreenshotCount > 0
      ? { collapsedMediaScreenshotCount: mediaRes.collapsedToolScreenshotCount }
      : {}),
    skills: { skills, handoff },
  }
}

// ---------------------------------------------------------------------------
// Zero-empty-section filter (HARD RULE)
// ---------------------------------------------------------------------------

/**
 * Counts the live entries inside a given wing section.
 */
export function countWingSectionItems(data: WingConversationData, id: WingSectionId): number {
  switch (id) {
    case 'memory': {
      const dynamicCount = data.memory.recalled.length + data.memory.saved.length
      if (dynamicCount > 0) return dynamicCount
      return countOpeningMemoryEntries(data.memory.opening)
    }
    case 'artifacts':
      return data.artifacts?.length ?? 0
    case 'files':
      return data.files.length
    case 'subagents':
      return data.subagents.length
    case 'media':
      return data.media.length
    case 'skills':
      return data.skills.skills.length + (data.skills.handoff ? 1 : 0)
  }
}

/**
 * Pure zero-empty-section filter (hard rule):
 * Automatically strips every section with no signal so no empty accordion drawer is ever rendered.
 * For `memory`, policy notices (incognito / disabled / group) still surface the section with `showCountBadge: false`
 * instead of displaying a misleading `1` count badge.
 */
export function buildVisibleWingSections(data: WingConversationData): readonly WingVisibleSection[] {
  const visible: WingVisibleSection[] = []
  for (const id of WING_SECTION_ORDER) {
    const count = countWingSectionItems(data, id)
    const hasMemoryNotice = id === 'memory' && hasOpeningMemorySignal(data.memory.opening)
    if (count <= 0 && !hasMemoryNotice) continue
    visible.push({
      id,
      count,
      showCountBadge: count > 0,
      titleKey: WING_SECTION_TITLE_KEYS[id],
      defaultExpanded: DEFAULT_WING_EXPANDED_SECTIONS[id],
    })
  }
  return visible
}

// ---------------------------------------------------------------------------
// Per-session remembered accordion expansion state
// ---------------------------------------------------------------------------

const MAX_REMEMBERED_SESSIONS = 64
const sessionExpansionStore = new Map<string, WingExpandedSectionsMap>()

export function createDefaultWingExpandedSections(
  overrides?: Partial<Readonly<Record<WingSectionId, boolean>>>,
): WingExpandedSectionsMap {
  return {
    memory: overrides?.memory ?? DEFAULT_WING_EXPANDED_SECTIONS.memory,
    artifacts: overrides?.artifacts ?? DEFAULT_WING_EXPANDED_SECTIONS.artifacts,
    files: overrides?.files ?? DEFAULT_WING_EXPANDED_SECTIONS.files,
    subagents: overrides?.subagents ?? DEFAULT_WING_EXPANDED_SECTIONS.subagents,
    media: overrides?.media ?? DEFAULT_WING_EXPANDED_SECTIONS.media,
    skills: overrides?.skills ?? DEFAULT_WING_EXPANDED_SECTIONS.skills,
  }
}

/**
 * Reads the remembered accordion expansion state for a session (falling back to default policy:
 * `memory` expanded, all other 4 sections collapsed).
 */
export function getSessionWingExpandedSections(
  sessionId: string | null | undefined,
  overrides?: Partial<Readonly<Record<WingSectionId, boolean>>>,
): WingExpandedSectionsMap {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return createDefaultWingExpandedSections(overrides)
  const stored = sessionExpansionStore.get(key)
  if (!stored) return createDefaultWingExpandedSections(overrides)
  return overrides ? { ...stored, ...overrides } : stored
}

/**
 * Persists the user's accordion expansion map for `sessionId` in memory for the current window.
 */
export function saveSessionWingExpandedSections(
  sessionId: string | null | undefined,
  state: WingExpandedSectionsMap,
): void {
  const key = normalizeApsisSessionId(sessionId)
  if (!key) return
  sessionExpansionStore.delete(key)
  sessionExpansionStore.set(key, state)
  if (sessionExpansionStore.size > MAX_REMEMBERED_SESSIONS) {
    const oldest = sessionExpansionStore.keys().next().value
    if (oldest !== undefined) {
      sessionExpansionStore.delete(oldest)
    }
  }
}

/**
 * Pure toggle helper for one section inside the accordion expansion map.
 */
export function toggleWingSectionExpanded(
  current: WingExpandedSectionsMap,
  sectionId: WingSectionId,
): WingExpandedSectionsMap {
  return {
    ...current,
    [sectionId]: !current[sectionId],
  }
}

/**
 * Resets per-session in-memory expansion cache between unit tests.
 */
export function resetSessionWingExpansionForTest(): void {
  sessionExpansionStore.clear()
}
