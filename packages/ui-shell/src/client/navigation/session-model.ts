import type { ShellTranslate } from '../i18n.js'
import {
  includesSessionId,
  lookupBySessionId,
  normalizeApsisSessionId,
  type ApsisAgentProfileSnapshotLike,
  type ApsisAgentProfileSummaryLike,
  type ApsisBtwSnapshotLike,
  type ApsisCoreInfraSnapshotLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisGroupSessionViewLike,
  type ApsisMemorySnapshotLike,
  type ApsisSessionModeKind,
  type ApsisTriggersSnapshotLike,
} from '../chat/apsis-stores.js'

import { isInternalBackgroundTask } from '../chat/background-task-policy.js'

export type CharacterPresenceState = 'busy' | 'awake' | 'solo' | 'sleep'

export type SessionGroupMode = 'time' | 'workspace'

export type SessionTimeBucket = 'today' | 'yesterday' | 'earlier'

export interface NavigationSessionItem {
  readonly id: string
  readonly title?: string | null
  readonly agentId?: string | null
  readonly modeKind?: ApsisSessionModeKind
  readonly workspaceId?: string | null
  readonly workspaceTitle?: string | null
  readonly cwd?: string | null
  readonly updatedAt?: number
  readonly createdAt?: number
  readonly running?: boolean
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly isFork?: boolean
  readonly isGroup?: boolean
  readonly isSideQuestion?: boolean
  readonly isTriggerSession?: boolean
  readonly triggerRuleId?: string | null
  readonly hasUnreadTrigger?: boolean
  readonly parentSessionId?: string | null
  readonly handoffFromSessionId?: string | null
  readonly blank?: boolean
}

export interface NavigationCharacterItem {
  readonly agentId: string
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor?: string
  readonly bio?: string
  readonly presence: CharacterPresenceState
  readonly activeSessionCount: number
  readonly runningSessionCount: number
  readonly latestSessionId: string | null
  /** Active (non-archived, non-blank) sessions owned by this character, sorted running -> pinned -> updatedAt desc. */
  readonly sessions?: readonly NavigationSessionItem[]
}

export interface SessionGroup {
  readonly id: string
  readonly kind: SessionGroupMode
  readonly timeBucket?: SessionTimeBucket
  readonly workspaceId?: string | null
  readonly label?: string
  readonly sessions: readonly NavigationSessionItem[]
}

export interface PresenceResolutionOptions {
  /** Current epoch time in ms (defaults to `Date.now()`). */
  readonly nowMs?: number
  /** Recency window in ms during which an idle session keeps the character `awake` (default 24h). */
  readonly awakeWindowMs?: number
  /** Currently active foreground session ID (always keeps its owning character at least `awake`). */
  readonly activeSessionId?: string | null
  /** Optional agent-profile snapshot used to map sessions without explicit `agentId`. */
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  /** Optional Lounge group-chat snapshot used to elevate actively speaking members to `busy` (§9.2). */
  readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
  /** Optional `@apsis-ai/triggers` snapshot so background trigger executions light `solo` instead of `busy`. */
  readonly triggersSnapshot?: ApsisTriggersSnapshotLike | null
  /** Optional `@apsis-ai/btw` snapshot so unpromoted side-question sessions stay hidden from drawer & presence. */
  readonly btwSnapshot?: ApsisBtwSnapshotLike | null
}

export interface FilterSessionsOptions {
  /** `'all'` for cross-character overview, or a specific `agentId`. */
  readonly scope: 'all' | string
  /** Optional free-text `[H24]` fuzzy query matched against title, workspace, cwd, and id. */
  readonly query?: string
  /** Include archived sessions (default `false`). Superseded by `archivedMode` when set. */
  readonly includeArchived?: boolean
  /**
   * Explicit archived visibility filter:
   * - `'exclude'` (default when `includeArchived` is false): non-archived sessions only
   * - `'include'`: both active and archived sessions
   * - `'only'`: archived sessions only
   */
  readonly archivedMode?: 'exclude' | 'include' | 'only'
  /** Exclude blank sessions with no messages (default `true`, matching Home & Star Atlas per W-24). */
  readonly excludeBlank?: boolean
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
  readonly btwSnapshot?: ApsisBtwSnapshotLike | null
}

const DEFAULT_AWAKE_WINDOW_MS = 24 * 60 * 60 * 1000
const FUZZY_SEPARATOR_RE = /[\s\-_./\\:]+/g
const PATH_SPLIT_RE = /[\\/]+/

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isImageAvatarUrl(avatar: string | undefined): boolean {
  if (!avatar) return false
  return (
    avatar.startsWith('http://') ||
    avatar.startsWith('https://') ||
    avatar.startsWith('data:image/') ||
    avatar.startsWith('/')
  )
}

/**
 * Standardizes non-image avatar fallback text to strictly 1 visible character:
 * first CJK / emoji / symbol code point, or uppercase first Latin letter.
 * Never returns 2+ characters.
 */
export function formatSingleAvatarInitial(displayName: string, avatar?: string): string {
  const customGlyph = avatar && !isImageAvatarUrl(avatar) ? avatar.trim() : ''
  const source = customGlyph || displayName.trim()
  if (!source) return '?'
  const firstChar = Array.from(source)[0]
  return firstChar ? firstChar.toLocaleUpperCase() : '?'
}

function stripFuzzySeparators(text: string): string {
  return text.toLowerCase().replace(FUZZY_SEPARATOR_RE, '')
}

function matchSubsequenceScore(needle: string, haystack: string): number {
  if (needle.length === 0) return 100
  if (haystack.length === 0 || needle.length > haystack.length) return -1

  const directIndex = haystack.indexOf(needle)
  if (directIndex !== -1) {
    const startBonus = directIndex === 0 ? 40 : 16
    return 80 + startBonus - Math.min(30, directIndex)
  }

  let needleIdx = 0
  let score = 0
  let consecutive = 0
  let firstMatch = -1

  for (let i = 0; i < haystack.length && needleIdx < needle.length; i += 1) {
    if (haystack.charCodeAt(i) === needle.charCodeAt(needleIdx)) {
      if (firstMatch === -1) firstMatch = i
      consecutive += 1
      score += 10 + Math.min(18, consecutive * 4)
      needleIdx += 1
    } else {
      consecutive = 0
    }
  }

  if (needleIdx < needle.length) return -1
  const penalty = firstMatch > 0 ? Math.min(20, firstMatch) : 0
  return Math.max(1, score - penalty)
}

/**
 * Computes a `[H24]` tolerant fuzzy match score (`-1` when unmatched, `>= 0` when matched).
 * Tolerates case differences, spaces, hyphens, underscores, slashes, dots, multi-token
 * queries, and ordered character subsequences.
 */
export function scoreFuzzyMatch(query: string, target: string): number {
  const trimmedQuery = query.trim()
  if (trimmedQuery.length === 0) return 100
  if (!target || target.trim().length === 0) return -1

  const compactTarget = stripFuzzySeparators(target)
  const compactQuery = stripFuzzySeparators(trimmedQuery)
  if (compactQuery.length === 0) return 100

  // 1. Direct or subsequence match on the full separator-normalized string
  const wholeScore = matchSubsequenceScore(compactQuery, compactTarget)
  if (wholeScore >= 0) {
    return wholeScore
  }

  // 2. Multi-token tolerant match (every whitespace-delimited token must match target)
  const tokens = trimmedQuery
    .toLowerCase()
    .split(/\s+/)
    .map(tok => stripFuzzySeparators(tok))
    .filter(tok => tok.length > 0)

  if (tokens.length <= 1) return -1

  let tokenSum = 0
  for (const token of tokens) {
    const tokScore = matchSubsequenceScore(token, compactTarget)
    if (tokScore < 0) return -1
    tokenSum += tokScore
  }
  return Math.max(1, Math.round(tokenSum / tokens.length))
}

/**
 * Tolerant `[H24]` fuzzy matcher for session titles, workspaces, and character filters.
 */
export function fuzzyMatchSession(query: string, target: string): boolean {
  return scoreFuzzyMatch(query, target) >= 0
}

/**
 * Resolves the owning `agentId` for a session, defending against `^s_` prefix variance.
 */
export function resolveSessionAgentId(
  session: Pick<NavigationSessionItem, 'id' | 'agentId'>,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  agentsSnapshot?: ApsisAgentProfileSnapshotLike | null,
): string | null {
  const direct = nonEmpty(session.agentId)
  if (direct) return direct

  const fromAgents = lookupBySessionId(agentsSnapshot?.sessions, session.id)
  const agentFromAgents = nonEmpty(fromAgents?.agentId)
  if (agentFromAgents) return agentFromAgents

  const fromMemory = lookupBySessionId(memorySnapshot?.sessionAgents, session.id)
  const agentFromMemory = nonEmpty(fromMemory)
  if (agentFromMemory) return agentFromMemory

  return (
    nonEmpty(agentsSnapshot?.defaultAgentId) ??
    nonEmpty(memorySnapshot?.defaultAgentId) ??
    null
  )
}

function sessionTimestamp(session: NavigationSessionItem): number {
  if (typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)) {
    return session.updatedAt
  }
  if (typeof session.createdAt === 'number' && Number.isFinite(session.createdAt)) {
    return session.createdAt
  }
  return 0
}

function matchesAgentScopeKey(
  scopeKey: string | undefined,
  agentId: string,
  ownedSessionIds: ReadonlySet<string>,
): boolean {
  const raw = nonEmpty(scopeKey)
  if (!raw) return false
  if (raw === agentId || raw === `agent:${agentId}` || raw.startsWith(`agent:${agentId}:`)) {
    return true
  }
  const normalized = normalizeApsisSessionId(raw)
  if (ownedSessionIds.has(normalized)) {
    return true
  }
  if (raw.startsWith('session:')) {
    const sid = normalizeApsisSessionId(raw.slice('session:'.length))
    if (ownedSessionIds.has(sid)) return true
  }
  return false
}

function collectGroupSessionMap(
  groupChatSnapshot: ApsisGroupChatSnapshotLike | null | undefined,
): ReadonlyMap<string, ApsisGroupSessionViewLike> {
  const map = new Map<string, ApsisGroupSessionViewLike>()
  const groups = groupChatSnapshot?.groups
  if (!Array.isArray(groups)) return map
  for (const group of groups) {
    const norm = normalizeApsisSessionId(group?.sessionId)
    if (norm) map.set(norm, group)
  }
  return map
}

function isSharedGroupSession(
  sessionId: string,
  groupMap: ReadonlyMap<string, ApsisGroupSessionViewLike>,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
): boolean {
  const norm = normalizeApsisSessionId(sessionId)
  if (norm && groupMap.has(norm)) return true
  if (includesSessionId(memorySnapshot?.groupSessionIds, sessionId)) return true
  return lookupBySessionId(memorySnapshot?.sessionModeReasons, sessionId) === 'group'
}

/**
 * Checks whether a session ID belongs to a shared Lounge group room (via
 * `@apsis-ai/group-chat` snapshot, `@apsis-ai/memory` `groupSessionIds`, or
 * `@apsis-ai/memory` `sessionModeReasons === 'group'`), defending against `^s_` prefix variance.
 */
export function isSharedGroupSessionId(
  sessionId: string | undefined | null,
  groupChatSnapshot?: ApsisGroupChatSnapshotLike | null,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
): boolean {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false
  const groupMap = collectGroupSessionMap(groupChatSnapshot)
  return isSharedGroupSession(sessionId, groupMap, memorySnapshot)
}

/**
 * Checks whether a session ID is an unpromoted `/btw` side-question branch hidden from main navigation.
 */
export function isHiddenBtwSessionId(
  sessionId: string | undefined | null,
  btwSnapshot?: ApsisBtwSnapshotLike | null,
): boolean {
  if (!btwSnapshot || typeof sessionId !== 'string' || sessionId.trim().length === 0) return false
  return includesSessionId(btwSnapshot.hiddenSessionIds, sessionId)
}

function isRunningTriggerSessionId(
  sessionId: string | undefined | null,
  triggersSnapshot?: ApsisTriggersSnapshotLike | null,
): boolean {
  if (!triggersSnapshot || typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    return false
  }
  return includesSessionId(triggersSnapshot.runningSessionIds, sessionId)
}

function parseIsoTimestampMs(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function sortCharacterSessions(
  items: readonly NavigationSessionItem[],
): readonly NavigationSessionItem[] {
  return [...items].sort((a, b) => {
    if (Boolean(a.running) !== Boolean(b.running)) return a.running ? -1 : 1
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return sessionTimestamp(b) - sessionTimestamp(a)
  })
}

/**
 * Resolves the 4-state character presence (`busy` | `awake` | `solo` | `sleep`) per §9.2:
 * 1. `busy`: at least one non-archived non-group session for this character is currently running,
 *    OR the character is the active speaking member (`relay.thinkingAgentId`) in a Lounge group.
 * 2. `solo`: character is dreaming or executing a scoped background task in core-infra.
 * 3. `awake`: character has the active session or a non-archived recent session waiting.
 * 4. `sleep`: no active/recent session and no background activity.
 */
export function resolveCharacterPresence(
  agentId: string,
  sessions: readonly NavigationSessionItem[],
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  coreInfraSnapshot?: ApsisCoreInfraSnapshotLike | null,
  options?: PresenceResolutionOptions,
): CharacterPresenceState {
  const targetId = nonEmpty(agentId)
  if (!targetId) return 'sleep'

  const nowMs = options?.nowMs ?? Date.now()
  const awakeWindowMs = options?.awakeWindowMs ?? DEFAULT_AWAKE_WINDOW_MS
  const activeSessionNorm = normalizeApsisSessionId(options?.activeSessionId)
  const groupMap = collectGroupSessionMap(options?.groupChatSnapshot)

  const ownedSessions: NavigationSessionItem[] = []
  const ownedSessionIds = new Set<string>()
  let hasForegroundRunningSession = false
  let hasTriggerRunningSession = false

  for (const session of sessions) {
    if (session.archived) continue
    // Exclude unpromoted `/btw` side-question branches and shared Lounge group sessions.
    if (session.isSideQuestion || isHiddenBtwSessionId(session.id, options?.btwSnapshot)) continue
    if (isSharedGroupSession(session.id, groupMap, memorySnapshot)) continue
    const owner = resolveSessionAgentId(session, memorySnapshot, options?.agentsSnapshot)
    if (owner !== targetId) continue
    ownedSessions.push(session)
    const normId = normalizeApsisSessionId(session.id)
    if (normId) ownedSessionIds.add(normId)
    if (session.running) {
      if (isRunningTriggerSessionId(session.id, options?.triggersSnapshot)) {
        hasTriggerRunningSession = true
      } else {
        hasForegroundRunningSession = true
      }
    }
  }

  if (hasForegroundRunningSession) {
    return 'busy'
  }

  // §9.2: Attribute active Lounge group relay strictly to its live speaking member.
  const groups = options?.groupChatSnapshot?.groups
  if (Array.isArray(groups)) {
    for (const group of groups) {
      if (nonEmpty(group?.relay?.thinkingAgentId) === targetId) {
        return 'busy'
      }
    }
  }

  const agentMemory =
    memorySnapshot?.agents &&
    Object.prototype.hasOwnProperty.call(memorySnapshot.agents, targetId)
      ? memorySnapshot.agents[targetId]
      : undefined

  if (agentMemory?.dreaming?.state === 'running') {
    return 'solo'
  }

  if (
    hasTriggerRunningSession ||
    (Array.isArray(options?.triggersSnapshot?.runningAgentIds) &&
      options!.triggersSnapshot!.runningAgentIds.includes(targetId))
  ) {
    return 'solo'
  }

  const runningTasks = coreInfraSnapshot?.scheduler?.runningTasks ?? []
  for (const task of runningTasks) {
    if (isInternalBackgroundTask(task)) continue
    if (matchesAgentScopeKey(task.scopeKey, targetId, ownedSessionIds)) {
      return 'solo'
    }
  }

  for (const session of ownedSessions) {
    const normId = normalizeApsisSessionId(session.id)
    if (activeSessionNorm && normId === activeSessionNorm) {
      return 'awake'
    }
    if (session.blank) continue
    const ts = sessionTimestamp(session)
    if (ts === 0) {
      // Sessions without timestamps are treated as active open sessions.
      return 'awake'
    }
    if (nowMs - ts <= awakeWindowMs) {
      return 'awake'
    }
  }

  return 'sleep'
}

/**
 * Finds the most relevant recent session for a character (running first, then pinned, then latest updated).
 */
export function findLatestSessionForAgent(
  sessions: readonly NavigationSessionItem[],
  agentId: string,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  agentsSnapshot?: ApsisAgentProfileSnapshotLike | null,
  groupChatSnapshot?: ApsisGroupChatSnapshotLike | null,
  btwSnapshot?: ApsisBtwSnapshotLike | null,
): NavigationSessionItem | null {
  const targetId = nonEmpty(agentId)
  if (!targetId) return null

  const groupMap = collectGroupSessionMap(groupChatSnapshot)
  const candidates = sessions.filter(session => {
    if (session.archived || session.blank) return false
    if (session.isSideQuestion || isHiddenBtwSessionId(session.id, btwSnapshot)) return false
    if (isSharedGroupSession(session.id, groupMap, memorySnapshot)) return false
    return resolveSessionAgentId(session, memorySnapshot, agentsSnapshot) === targetId
  })

  if (candidates.length === 0) return null

  return sortCharacterSessions(candidates)[0] ?? null
}

/**
 * Builds character navigation entries enriched with live presence, active non-blank sessions
 * (plus any active Lounge group chat where the character is speaking), and latest session ID.
 */
export function buildCharacterNavItems(
  profiles: readonly ApsisAgentProfileSummaryLike[],
  sessions: readonly NavigationSessionItem[],
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  coreInfraSnapshot?: ApsisCoreInfraSnapshotLike | null,
  options?: PresenceResolutionOptions,
): readonly NavigationCharacterItem[] {
  const groupMap = collectGroupSessionMap(options?.groupChatSnapshot)
  const sessionByNormId = new Map<string, NavigationSessionItem>()
  for (const session of sessions) {
    const norm = normalizeApsisSessionId(session.id)
    if (norm) sessionByNormId.set(norm, session)
  }

  return profiles.map(profile => {
    const visibleSessions: NavigationSessionItem[] = []
    const seenSessionIds = new Set<string>()

    for (const s of sessions) {
      if (s.archived || s.blank) continue
      if (s.isSideQuestion || isHiddenBtwSessionId(s.id, options?.btwSnapshot)) continue
      if (isSharedGroupSession(s.id, groupMap, memorySnapshot)) continue
      if (resolveSessionAgentId(s, memorySnapshot, options?.agentsSnapshot) !== profile.agentId) {
        continue
      }
      const norm = normalizeApsisSessionId(s.id)
      if (norm && seenSessionIds.has(norm)) continue
      if (norm) seenSessionIds.add(norm)
      visibleSessions.push(s)
    }

    // Surface any active Lounge group chat where this character is the live speaking member.
    const groups = options?.groupChatSnapshot?.groups
    if (Array.isArray(groups)) {
      for (const group of groups) {
        if (nonEmpty(group?.relay?.thinkingAgentId) !== profile.agentId) continue
        const norm = normalizeApsisSessionId(group.sessionId)
        if (!norm || seenSessionIds.has(norm)) continue
        const hostSession = sessionByNormId.get(norm)
        if (hostSession?.archived) continue
        seenSessionIds.add(norm)
        const groupUpdatedAt = parseIsoTimestampMs(group.updatedAt)
        visibleSessions.push({
          ...(hostSession ?? {}),
          id: hostSession?.id ?? group.sessionId,
          title: nonEmpty(group.title) ?? hostSession?.title,
          agentId: profile.agentId,
          ...(hostSession?.updatedAt === undefined && groupUpdatedAt !== undefined
            ? { updatedAt: groupUpdatedAt }
            : {}),
          running: true,
          isGroup: true,
          blank: false,
          archived: false,
        })
      }
    }

    const sortedSessions = sortCharacterSessions(visibleSessions)
    const runningSessionCount = sortedSessions.filter(s => Boolean(s.running)).length
    const latest = sortedSessions[0] ?? null
    const presence = resolveCharacterPresence(
      profile.agentId,
      sessions,
      memorySnapshot,
      coreInfraSnapshot,
      options,
    )

    return {
      agentId: profile.agentId,
      displayName: profile.displayName,
      ...(profile.avatar ? { avatar: profile.avatar } : {}),
      ...(profile.accentColor ? { accentColor: profile.accentColor } : {}),
      ...(profile.bio ? { bio: profile.bio } : {}),
      presence,
      activeSessionCount: sortedSessions.length,
      runningSessionCount,
      latestSessionId: latest?.id ?? null,
      sessions: sortedSessions,
    }
  })
}

/**
 * Extracts a concise basename label for a workspace directory or fallback label.
 */
export function extractWorkspaceLabel(
  cwd: string | null | undefined,
  workspaceTitle: string | null | undefined,
  unassignedLabel: string,
): string {
  const explicit = nonEmpty(workspaceTitle)
  if (explicit) return explicit
  const rawCwd = nonEmpty(cwd)
  if (!rawCwd) return unassignedLabel
  const parts = rawCwd.split(PATH_SPLIT_RE).filter(part => part.length > 0)
  return parts[parts.length - 1] ?? rawCwd
}

/**
 * Filters sessions by character scope (`'all'` or `agentId`) and `[H24]` fuzzy search query,
 * sorting pinned sessions first and then by recency descending.
 */
export function filterSessions(
  sessions: readonly NavigationSessionItem[],
  options: FilterSessionsOptions,
): readonly NavigationSessionItem[] {
  const scope = options.scope
  const query = options.query?.trim() ?? ''
  const archivedMode: 'exclude' | 'include' | 'only' =
    options.archivedMode ?? (options.includeArchived ? 'include' : 'exclude')
  const excludeBlank = options.excludeBlank ?? true
  const groupMap = collectGroupSessionMap(options.groupChatSnapshot)

  const filtered = sessions.filter(session => {
    if (session.isSideQuestion || isHiddenBtwSessionId(session.id, options.btwSnapshot)) {
      return false
    }
    if (session.isGroup || isSharedGroupSession(session.id, groupMap, options.memorySnapshot)) {
      return false
    }
    const isArchived = Boolean(session.archived)
    if (archivedMode === 'exclude' && isArchived) return false
    if (archivedMode === 'only' && !isArchived) return false
    if (excludeBlank && session.blank) return false
    if (scope !== 'all') {
      const owner = resolveSessionAgentId(session, options.memorySnapshot, options.agentsSnapshot)
      if (owner !== scope) return false
    }
    if (query.length > 0) {
      const haystack = [
        session.title ?? '',
        session.workspaceTitle ?? '',
        session.cwd ?? '',
        session.id,
      ].join(' ')
      if (!fuzzyMatchSession(query, haystack)) return false
    }
    return true
  })

  return [...filtered].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return sessionTimestamp(b) - sessionTimestamp(a)
  })
}

/**
 * Classifies a timestamp into local calendar buckets: `'today' | 'yesterday' | 'earlier'`.
 */
export function resolveTimeBucket(
  timestampMs: number | undefined,
  nowMs: number = Date.now(),
): SessionTimeBucket {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return 'earlier'
  }
  const nowDate = new Date(nowMs)
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime()
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000

  if (timestampMs >= startOfToday) return 'today'
  if (timestampMs >= startOfYesterday) return 'yesterday'
  return 'earlier'
}

function padTwo(value: number): string {
  return value < 10 ? `0${String(value)}` : String(value)
}

/**
 * Formats a session's last-active timestamp for compact drawer row display:
 * `< 1m` -> "Just now" / "刚刚"
 * `< 60m` -> "12m ago" / "12 分钟前"
 * Today -> `HH:MM`
 * Yesterday -> "Yesterday" / "昨天"
 * Same calendar year -> `MM-DD`
 * Earlier year -> `YYYY-MM-DD`
 */
export function formatSessionActivityTime(
  timestampMs: number | undefined,
  nowMs: number,
  t: ShellTranslate,
): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return ''
  }

  const diffMs = nowMs - timestampMs
  if (diffMs < 60_000) {
    return t('drawer.time.justNow')
  }
  if (diffMs < 60 * 60_000) {
    return t('drawer.time.minutesAgo', { count: Math.max(1, Math.floor(diffMs / 60_000)) })
  }

  const nowDate = new Date(nowMs)
  const targetDate = new Date(timestampMs)
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime()
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000

  if (timestampMs >= startOfToday) {
    return `${padTwo(targetDate.getHours())}:${padTwo(targetDate.getMinutes())}`
  }
  if (timestampMs >= startOfYesterday) {
    return t('drawer.time.yesterday')
  }
  const monthDay = `${padTwo(targetDate.getMonth() + 1)}-${padTwo(targetDate.getDate())}`
  if (targetDate.getFullYear() === nowDate.getFullYear()) {
    return monthDay
  }
  return `${String(targetDate.getFullYear())}-${monthDay}`
}

/**
 * Formats an exact local `YYYY-MM-DD HH:MM` tooltip string for a session timestamp.
 */
export function formatSessionFullTimestamp(timestampMs: number | undefined): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return ''
  }
  const d = new Date(timestampMs)
  return `${String(d.getFullYear())}-${padTwo(d.getMonth() + 1)}-${padTwo(d.getDate())} ${padTwo(d.getHours())}:${padTwo(d.getMinutes())}`
}

/**
 * Groups sessions into non-empty `'today' | 'yesterday' | 'earlier'` buckets.
 */
export function groupSessionsByTime(
  sessions: readonly NavigationSessionItem[],
  options?: { readonly nowMs?: number },
): readonly SessionGroup[] {
  const nowMs = options?.nowMs ?? Date.now()
  const buckets: Record<SessionTimeBucket, NavigationSessionItem[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  }

  for (const session of sessions) {
    const bucket = resolveTimeBucket(sessionTimestamp(session), nowMs)
    buckets[bucket].push(session)
  }

  const order: readonly SessionTimeBucket[] = ['today', 'yesterday', 'earlier']
  const groups: SessionGroup[] = []
  for (const bucket of order) {
    if (buckets[bucket].length === 0) continue
    groups.push({
      id: `time:${bucket}`,
      kind: 'time',
      timeBucket: bucket,
      sessions: buckets[bucket],
    })
  }
  return groups
}

/**
 * Groups sessions by workspace (with unassigned sessions grouped last).
 */
export function groupSessionsByWorkspace(
  sessions: readonly NavigationSessionItem[],
  options?: { readonly unassignedLabel?: string },
): readonly SessionGroup[] {
  const unassignedLabel = options?.unassignedLabel ?? ''
  const map = new Map<
    string,
    {
      readonly workspaceId: string | null
      readonly label: string
      readonly sessions: NavigationSessionItem[]
      latestTs: number
      readonly isUnassigned: boolean
    }
  >()

  for (const session of sessions) {
    const wsId = nonEmpty(session.workspaceId) ?? nonEmpty(session.cwd) ?? null
    const key = wsId ?? '__unassigned__'
    const label = extractWorkspaceLabel(session.cwd, session.workspaceTitle, unassignedLabel)
    const ts = sessionTimestamp(session)

    let entry = map.get(key)
    if (!entry) {
      entry = {
        workspaceId: wsId,
        label,
        sessions: [],
        latestTs: ts,
        isUnassigned: wsId === null,
      }
      map.set(key, entry)
    }
    entry.sessions.push(session)
    if (ts > entry.latestTs) entry.latestTs = ts
  }

  return [...map.entries()]
    .sort(([, a], [, b]) => {
      if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1
      return b.latestTs - a.latestTs
    })
    .map(([key, entry]) => ({
      id: `workspace:${key}`,
      kind: 'workspace' as const,
      workspaceId: entry.workspaceId,
      label: entry.label,
      sessions: entry.sessions,
    }))
}

/**
 * Unified session grouping helper supporting both `'time'` and `'workspace'` views.
 */
export function groupSessions(
  sessions: readonly NavigationSessionItem[],
  mode: SessionGroupMode,
  options?: { readonly nowMs?: number; readonly unassignedLabel?: string },
): readonly SessionGroup[] {
  return mode === 'workspace'
    ? groupSessionsByWorkspace(sessions, options)
    : groupSessionsByTime(sessions, options)
}
