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
  /**
   * Provable explicit binding (`agents.sessions[id]` / `memory.sessionAgents[id]`), strictly separated
   * from display-fallback `agentId` (`P0-01`). When present (`string | null`), destructive partner
   * ownership checks NEVER fall back to display `agentId`.
   */
  readonly explicitAgentId?: string | null
  readonly modeKind?: ApsisSessionModeKind
  readonly workspaceId?: string | null
  readonly workspaceTitle?: string | null
  readonly workspacePath?: string | null
  readonly cwd?: string | null
  readonly updatedAt?: number
  readonly createdAt?: number
  readonly running?: boolean
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly isFork?: boolean
  readonly isGroup?: boolean
  readonly loungeTopic?: string
  readonly loungeMemberNames?: readonly string[]
  readonly loungeMemberCount?: number
  readonly isSideQuestion?: boolean
  readonly isTriggerSession?: boolean
  readonly triggerRuleId?: string | null
  readonly hasUnreadTrigger?: boolean
  readonly parentSessionId?: string | null
  readonly handoffFromSessionId?: string | null
  readonly blank?: boolean
  /**
   * True when the session carries explicit mode/preset metadata (or is blank) rather than a
   * cold-session display fallback. Destructive workspace operations refuse to assume ownership
   * when this is explicitly `false`.
   */
  readonly hasExplicitMode?: boolean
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

export const DAILY_CHAT_WORKSPACE_KEY = '__daily_chat__'

export interface SessionGroup {
  readonly id: string
  readonly kind: SessionGroupMode
  readonly timeBucket?: SessionTimeBucket
  readonly workspaceId?: string | null
  readonly workspacePath?: string | null
  readonly label?: string
  readonly isDailyChat?: boolean
  readonly isDeletableWorkspace?: boolean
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
  /** Explicit scope kind disambiguating `'lounge'` from a character whose `agentId` is `'lounge'` (P2-06). */
  readonly scopeKind?: 'character' | 'lounge' | 'all'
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
 * Resolves the EXPLICITLY bound `agentId` for a session without falling back to display-only
 * `activeAgentId` or `defaultAgentId` (`P0-01`). Returns `null` when unbound or when `agents`
 * and `memory` snapshots disagree on ownership.
 */
export function resolveExplicitSessionAgentId(
  session: Pick<NavigationSessionItem, 'id' | 'agentId' | 'explicitAgentId'>,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  agentsSnapshot?: ApsisAgentProfileSnapshotLike | null,
): string | null {
  const fromAgents = nonEmpty(lookupBySessionId(agentsSnapshot?.sessions, session.id)?.agentId)
  const fromMemory = nonEmpty(lookupBySessionId(memorySnapshot?.sessionAgents, session.id))
  if (fromAgents && fromMemory && fromAgents !== fromMemory) {
    return null
  }
  if (fromAgents) return fromAgents
  if (fromMemory) return fromMemory

  // If the bridge explicitly computed `explicitAgentId` (including `null` for unbound cold sessions),
  // NEVER fall back to display-only `session.agentId` (which may carry `activeAgentId`).
  if (session.explicitAgentId !== undefined) {
    return nonEmpty(session.explicitAgentId) ?? null
  }

  return nonEmpty(session.agentId) ?? null
}

/**
 * Resolves the owning `agentId` for a session, defending against `^s_` prefix variance.
 */
export function resolveSessionAgentId(
  session: Pick<NavigationSessionItem, 'id' | 'agentId' | 'explicitAgentId'>,
  memorySnapshot?: ApsisMemorySnapshotLike | null,
  agentsSnapshot?: ApsisAgentProfileSnapshotLike | null,
): string | null {
  const explicit = resolveExplicitSessionAgentId(session, memorySnapshot, agentsSnapshot)
  if (explicit) return explicit

  const displayAgent = nonEmpty(session.agentId)
  if (displayAgent && session.explicitAgentId === undefined) return displayAgent

  return (
    nonEmpty(agentsSnapshot?.defaultAgentId) ??
    nonEmpty(memorySnapshot?.defaultAgentId) ??
    null
  )
}

/**
 * Collects all 1v1 sessions (active + archived, across Daily Chat and project workspaces) owned by
 * `agentId`, strictly excluding multi-partner Lounge group rooms and unpromoted `/btw` branches.
 */
export function collectPartnerOwnedSessions(
  sessions: readonly NavigationSessionItem[],
  agentId: string,
  options?: {
    readonly includeBlank?: boolean
    readonly includeArchived?: boolean
    readonly memorySnapshot?: ApsisMemorySnapshotLike | null
    readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
    readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
    readonly btwSnapshot?: ApsisBtwSnapshotLike | null
  },
): readonly NavigationSessionItem[] {
  const targetId = nonEmpty(agentId)
  if (!targetId) return []
  const includeBlank = options?.includeBlank === true
  const includeArchived = options?.includeArchived !== false
  const defaultAgentId =
    nonEmpty(options?.agentsSnapshot?.defaultAgentId) ??
    nonEmpty(options?.memorySnapshot?.defaultAgentId) ??
    'default'
  const groupMap = collectGroupSessionMap(options?.groupChatSnapshot)

  const out: NavigationSessionItem[] = []
  const seen = new Set<string>()
  for (const session of sessions) {
    if (!session?.id) continue
    if (!includeBlank && session.blank) continue
    if (!includeArchived && session.archived) continue
    if (session.isGroup || isSharedGroupSession(session.id, groupMap, options?.memorySnapshot)) {
      continue
    }
    if (session.isSideQuestion || isHiddenBtwSessionId(session.id, options?.btwSnapshot)) {
      continue
    }
    const owner: string | null =
      targetId === defaultAgentId
        ? resolveSessionAgentId(session, options?.memorySnapshot, options?.agentsSnapshot)
        : resolveExplicitSessionAgentId(session, options?.memorySnapshot, options?.agentsSnapshot)
    if (owner !== targetId) continue
    const norm = normalizeApsisSessionId(session.id)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(session)
  }

  return [...out].sort((a, b) => {
    if (Boolean(a.running) !== Boolean(b.running)) return a.running ? -1 : 1
    if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1
    return sessionTimestamp(b) - sessionTimestamp(a)
  })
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

const PATH_LIKE_PREFIX_RE = /^(?:[a-zA-Z]:[\\/]|[\\/]{1,2})/

/**
 * Canonical rule deciding whether a session belongs in the standalone "Daily Chat" bucket
 * across Session Drawer, Star Atlas, and workspace cascade actions.
 *
 * - `apsis-chat` (`modeKind === 'chat'`) sessions ALWAYS live in Daily Chat even if DSH
 *   internally attaches a placeholder workspaceId / cwd.
 * - Unbound sessions without a registered `workspaceId` also fall back cleanly to Daily Chat
 *   instead of fabricating synthetic folder-path groups like `D:\downloads`.
 */
export function isDailyChatSession(
  session: Pick<NavigationSessionItem, 'modeKind' | 'workspaceId'>,
): boolean {
  return session.modeKind === 'chat' || !nonEmpty(session.workspaceId)
}

/**
 * Canonical rule deciding whether a session is owned by a concrete project workspace and
 * therefore participates in workspace-level archive or cascade deletion.
 *
 * Explicitly excludes Daily Chat (`modeKind === 'chat'`), shared Lounge groups, and
 * unpromoted `/btw` side-question sessions.
 */
export function isWorkspaceOwnedSession(
  session: Pick<
    NavigationSessionItem,
    'id' | 'modeKind' | 'workspaceId' | 'isGroup' | 'isSideQuestion' | 'hasExplicitMode' | 'blank'
  >,
  workspaceId: string,
): boolean {
  const targetWsId = nonEmpty(workspaceId)
  if (!targetWsId) return false
  if (session.isGroup || session.isSideQuestion) return false
  if (session.modeKind === 'chat') return false
  if (session.hasExplicitMode === false && !session.blank) return false
  return nonEmpty(session.workspaceId) === targetWsId
}

/**
 * Counts non-blank sessions attached to `workspaceId` whose mode metadata is missing
 * (`hasExplicitMode === false`), so destructive workspace operations can pause safely instead
 * of mistaking a cold `apsis-chat` Daily Chat session for a project session.
 */
export function countUncertainWorkspaceSessions(
  sessions: readonly NavigationSessionItem[],
  workspaceId: string,
): number {
  const targetWsId = nonEmpty(workspaceId)
  if (!targetWsId) return 0
  let count = 0
  for (const session of sessions) {
    if (session.blank || session.isGroup || session.isSideQuestion) continue
    if (nonEmpty(session.workspaceId) !== targetWsId) continue
    if (session.hasExplicitMode === false) count += 1
  }
  return count
}

/**
 * Collects all non-blank sessions (both active and archived) owned by a concrete project workspace,
 * sorted pinned-first then recency descending.
 */
export function collectWorkspaceOwnedSessions(
  sessions: readonly NavigationSessionItem[],
  workspaceId: string,
  options?: { readonly includeBlank?: boolean },
): readonly NavigationSessionItem[] {
  const includeBlank = options?.includeBlank ?? false
  const owned = sessions.filter(session => {
    if (!includeBlank && session.blank) return false
    return isWorkspaceOwnedSession(session, workspaceId)
  })
  return [...owned].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return sessionTimestamp(b) - sessionTimestamp(a)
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
  if (explicit) {
    if (PATH_LIKE_PREFIX_RE.test(explicit)) {
      const explicitParts = explicit.split(PATH_SPLIT_RE).filter(part => part.length > 0)
      return explicitParts[explicitParts.length - 1] ?? explicit
    }
    return explicit
  }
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
  const isLoungeScope =
    options.scopeKind === 'lounge' || (options.scopeKind === undefined && scope === 'lounge')
  const isAllScope =
    options.scopeKind === 'all' || (options.scopeKind === undefined && scope === 'all')
  const query = options.query?.trim() ?? ''
  const archivedMode: 'exclude' | 'include' | 'only' =
    options.archivedMode ?? (options.includeArchived ? 'include' : 'exclude')
  const excludeBlank = options.excludeBlank ?? true
  const groupMap = collectGroupSessionMap(options.groupChatSnapshot)

  const filtered = sessions.filter(session => {
    if (session.isSideQuestion || isHiddenBtwSessionId(session.id, options.btwSnapshot)) {
      return false
    }
    const isGroup =
      Boolean(session.isGroup) || isSharedGroupSession(session.id, groupMap, options.memorySnapshot)
    if (isLoungeScope) {
      if (!isGroup) return false
    } else if (isGroup) {
      return false
    }
    const isArchived = Boolean(session.archived)
    if (archivedMode === 'exclude' && isArchived) return false
    if (archivedMode === 'only' && !isArchived) return false
    if (excludeBlank && session.blank) return false
    if (!isAllScope && !isLoungeScope) {
      const owner = resolveSessionAgentId(session, options.memorySnapshot, options.agentsSnapshot)
      if (owner !== scope) return false
    }
    if (query.length > 0) {
      const haystack = [
        session.title ?? '',
        session.workspaceTitle ?? '',
        session.cwd ?? '',
        session.loungeTopic ?? '',
        ...(session.loungeMemberNames ?? []),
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
 * Groups sessions by workspace with Daily Chat (`apsis-chat` & unbound sessions) as an
 * equal first-class group. Both groups and sessions are ordered by most recent activity
 * descending (pinned sessions remain first within each group).
 */
export function groupSessionsByWorkspace(
  sessions: readonly NavigationSessionItem[],
  options?: { readonly unassignedLabel?: string; readonly dailyChatLabel?: string },
): readonly SessionGroup[] {
  const dailyLabel = options?.dailyChatLabel ?? options?.unassignedLabel ?? ''
  const map = new Map<
    string,
    {
      readonly workspaceId: string | null
      workspacePath: string | null
      readonly label: string
      readonly sessions: NavigationSessionItem[]
      latestTs: number
      readonly isDailyChat: boolean
    }
  >()

  for (const session of sessions) {
    const isDaily = isDailyChatSession(session)
    const wsId = isDaily ? null : nonEmpty(session.workspaceId) ?? null
    const key = isDaily ? DAILY_CHAT_WORKSPACE_KEY : wsId!
    const wsPath = isDaily ? null : nonEmpty(session.workspacePath) ?? nonEmpty(session.cwd) ?? null
    const label = isDaily
      ? dailyLabel
      : extractWorkspaceLabel(wsPath, session.workspaceTitle, dailyLabel)
    const ts = sessionTimestamp(session)

    let entry = map.get(key)
    if (!entry) {
      entry = {
        workspaceId: wsId,
        workspacePath: wsPath,
        label,
        sessions: [],
        latestTs: ts,
        isDailyChat: isDaily,
      }
      map.set(key, entry)
    } else if (!entry.workspacePath && wsPath) {
      entry.workspacePath = wsPath
    }
    entry.sessions.push(session)
    if (ts > entry.latestTs) entry.latestTs = ts
  }

  return [...map.entries()]
    .sort(([, a], [, b]) => {
      if (b.latestTs !== a.latestTs) return b.latestTs - a.latestTs
      return a.label.localeCompare(b.label)
    })
    .map(([key, entry]) => ({
      id: `workspace:${key}`,
      kind: 'workspace' as const,
      workspaceId: entry.workspaceId,
      ...(entry.workspacePath ? { workspacePath: entry.workspacePath } : {}),
      label: entry.label,
      isDailyChat: entry.isDailyChat,
      isDeletableWorkspace: !entry.isDailyChat && entry.workspaceId !== null,
      sessions: [...entry.sessions].sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
        return sessionTimestamp(b) - sessionTimestamp(a)
      }),
    }))
}

/**
 * Unified session grouping helper supporting both `'time'` and `'workspace'` views.
 */
export function groupSessions(
  sessions: readonly NavigationSessionItem[],
  mode: SessionGroupMode,
  options?: {
    readonly nowMs?: number
    readonly unassignedLabel?: string
    readonly dailyChatLabel?: string
  },
): readonly SessionGroup[] {
  return mode === 'workspace'
    ? groupSessionsByWorkspace(sessions, options)
    : groupSessionsByTime(sessions, options)
}
