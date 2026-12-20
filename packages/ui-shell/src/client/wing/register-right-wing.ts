import {
  createElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import {
  APSIS_SHELL_LOCALE_NS,
  createShellTranslator,
  type ShellTranslate,
} from '../i18n.js'
import {
  classifyApsisPresetModeKind,
  createApsisStoreHooks,
  lookupBySessionId,
  normalizeApsisSessionId,
  readApsisClients,
  resolveSessionAgentView,
  resolveSessionMemoryView,
  useApsisStoreSlice,
  type ApsisServiceLookupLike,
  type ApsisSessionMemoryItemLike,
  type ApsisSessionOpeningMemoryLike,
} from '../chat/apsis-stores.js'
import { isDailyChatSession } from '../navigation/session-model.js'
import {
  buildArtifactFingerprint,
  normalizeArtifactSessionKey,
  resolveSessionArtifactAssistantTexts,
  scanArtifactsFromSources,
  type ArtifactStore,
  type ArtifactStoreSnapshot,
} from '../artifacts/scanner.js'
import {
  readPersistedRightbarWidth,
  resolveShellGeometry,
  type ApsisLayoutStore,
  type HostObservable,
  type StorageLike,
} from '../shell/layout-store.js'
import { ApsisConversationWing, type WingForgetMemoryMeta } from './ApsisConversationWing.js'
import {
  ApsisRightbarGuide,
  type GuideTerminalLaunchShells,
  type GuideTerminalShellsAdapter,
  type RightbarGuideEntryItem,
  type RightbarGuideRegistryView,
} from './ApsisRightbarGuide.js'
import { ApsisContextIcon } from './ApsisRightbarIcons.js'
import {
  pruneTabKindsFromPersistedSidebarLayouts,
  type SidebarLayoutStorageLike,
} from './sidebar-layout-pruner.js'
import {
  buildChangesSummaryUrl,
  buildWingConversationData,
  computeMemoryRefreshKey,
  extractWorkspaceChangesAnnouncements,
  parseHostChangesSummary,
  type WingArtifactItem,
  type WingCardMode,
  type WingChangedFileInput,
  type WingChangedFileItem,
  type WingHostChangesSummaryLike,
  type WingMediaAttachmentItem,
  type WingSessionEventLike,
  type WingSessionRecordLike,
  type WingSubagentCatalogEntryLike,
  type WingTeamTaskLike,
  type WingTimelineSnapshotLike,
} from './wing-model.js'

// ---------------------------------------------------------------------------
// DSH `ui-sidebar-right` contract constants
// ---------------------------------------------------------------------------

/** Stage 1 tab definition ID & Stage 2 keyed slot key (`sidebar.right.pane.tab`). */
export const APSIS_CONTEXT_TAB_ID = 'apsis-context-tab'

/** Tab kind passed to `ctx.sidebarRight.openTab('apsis-context')`. */
export const APSIS_CONTEXT_TAB_KIND = 'apsis-context'

/** Native DSH guide kind opened by the `+` button (preserves terminal/browser/files/documentpreview). */
export const DSH_SIDEBAR_GUIDE_KIND = 'guide'

/** DSH `ui-sidebar-right` per-session layout persistence prefix. */
export const DSH_SIDEBAR_RIGHT_STORAGE_PREFIX = 'dsh.sidebar-right.v1.'

/** Default viewport width breakpoint (px) above which unpersisted sessions auto-open `apsis-context`. */
export const DEFAULT_WING_AUTO_OPEN_BREAKPOINT = 1600

/** DSH `ui-deliverables` changes-review resource prefix for diff opening. */
const CHANGES_REVIEW_ADDRESS_PREFIX = 'dsh-resource://changes-review/session/'
/** DSH `ui-sidebar-files` / `ui-sidebar-documentpreview` resource prefix for direct file preview opening. */
const FILE_RESOURCE_ADDRESS_PREFIX = 'dsh-resource://file/'
/** DSH `ui-subagent` embedded rightbar chat resource prefix. */
const SUBAGENT_CHAT_ADDRESS_PREFIX = 'dsh-resource://subagentchat/session/'

function encodeFileSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

export function buildSessionFileAddress(sessionId: string, rawPath: string): string | null {
  const sid = sessionId.trim()
  if (!sid || rawPath.trim().length === 0) return null
  // Match `@deepseek-ai/dsh-util-workspace-path` `sessionFileAddress` byte-for-byte:
  // preserve significant leading/trailing filename whitespace (`UX4-P3-05`), while allowing
  // `ui-sidebar-documentpreview` (`scope === 'session'`) to claim both relative & absolute paths.
  const normalized = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (!normalized) return null
  const encodedPath = normalized.split('/').map(encodeFileSegment).join('/')
  return `${FILE_RESOURCE_ADDRESS_PREFIX}session/${encodeFileSegment(sid)}/${encodedPath}`
}

const MAX_AUTO_OPEN_RETRIES = 5

// ---------------------------------------------------------------------------
// Defensive DSH `ui-sidebar-right` & slot interfaces (zero hard coupling)
// ---------------------------------------------------------------------------

export interface SidebarRightGuideEntryLike {
  readonly id: string
  readonly order: number
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: ComponentType<{ readonly size?: number | string; readonly className?: string }>
}

export interface SidebarRightTabDefinitionLike {
  readonly id: string
  readonly kind: string
  readonly multiple?: boolean
  readonly keepMounted?: boolean
  readonly patterns?: readonly string[]
  readonly priority?: 'extension' | 'builtin' | 'fallback'
  readonly canOpen?: (address: string) => boolean
  readonly title: (address: string) => string
  readonly guide?: readonly SidebarRightGuideEntryLike[]
}

export interface SidebarRightTabsRegistryLike extends RightbarGuideRegistryView {
  register(definition: SidebarRightTabDefinitionLike): () => void
  guide?(): readonly RightbarGuideEntryItem[]
  subscribe?(listener: () => void): () => void
}

export interface SidebarRightTabRecordLike {
  readonly id: string
  readonly kind: string
  readonly contentId?: string
  readonly title?: string
}

export interface SidebarRightOpenTabEntryLike {
  readonly sessionId: string
  readonly tabId: string
  readonly kind: string
  readonly contentId?: string
}

export interface SidebarRightServiceLike {
  readonly mounted: HostObservable<string | undefined>
  readonly openTabs?: HostObservable<readonly SidebarRightOpenTabEntryLike[]>
  openTab(kind: string, options?: Record<string, unknown>): void
  openResource?(address: string, options?: Record<string, unknown>): void
  isExpanded?(): boolean
  toggleExpanded?(): void
  active?(): SidebarRightTabRecordLike | undefined
  tabsIn?(sessionId: string): readonly SidebarRightTabRecordLike[]
  close?(tabId: string): void
  closeIn?(sessionId: string, tabId: string): void
}

export interface RightWingSlotRegisterOptions {
  readonly name: string
  readonly key?: string
  readonly id?: string
  readonly priority?: number
  readonly select?: (owner: unknown) => unknown
  readonly locale?: string
  readonly children?: Readonly<Record<string, { readonly kind: string; readonly scope?: string }>>
}

export interface RightWingSlotRegistryLike {
  register(
    options: RightWingSlotRegisterOptions,
    component: (props: never) => ReactNode,
  ): () => void
  inject?(slotName: string, callback: () => () => void): () => void
  entriesOfSlot?(
    slotName: string,
  ): readonly {
    readonly id?: string
    readonly options?: { readonly key?: string; readonly id?: string }
  }[]
  subscribe?(slotName: string, listener: () => void): () => void
}

export interface RightWingContextLike extends ApsisServiceLookupLike {
  readonly slots: RightWingSlotRegistryLike
  readonly sidebarRightTabs?: SidebarRightTabsRegistryLike
  readonly sidebarRight?: SidebarRightServiceLike
}

export interface SidebarRightTabActionsLike {
  openResource?(address: string, options?: Record<string, unknown>): void
  openTab?(kind: string, options?: Record<string, unknown>): void
  close?(): void
}

export interface SidebarRightTabInfoLike {
  readonly sidebar?: {
    readonly expanded?: boolean
    readonly fullscreen?: boolean
  }
  readonly panel?: {
    readonly id?: string
    readonly isFloating?: boolean
  }
  readonly tab?: {
    readonly id?: string
    readonly kind?: string
    readonly contentId?: string
    readonly title?: string
    readonly visible?: boolean
    readonly actions?: SidebarRightTabActionsLike
  }
}

export interface ApsisContextTabSlotRuntimeProps {
  readonly sessionId?: string
  readonly useTabInfo?: () => SidebarRightTabInfoLike | undefined
  readonly useChat?: <R>(selector: (snapshot: unknown) => R) => R
  readonly useSession?: <R>(selector: (snapshot: unknown) => R) => R
  readonly useSessions?: <R>(selector: (snapshot: unknown) => R) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export type ResolveWingTranslate = (
  slotT?: (key: string, params?: Record<string, unknown>) => string,
) => ShellTranslate

export interface RegisterRightWingOptions {
  readonly resolveT?: ResolveWingTranslate
  /** Notifies the outer shell when presentation should switch between floating card and full-height docked wing. */
  readonly onCardModeChange?: (mode: WingCardMode) => void
  /** Reads current application/viewport width in px (defaults to `window.innerWidth`). */
  readonly getViewportWidth?: () => number
  /** Viewport threshold for auto-opening `apsis-context` on unpersisted sessions (default `1600`). */
  readonly autoOpenBreakpoint?: number
  /** Storage inspected for `dsh.sidebar-right.v1.<sessionId>` (defaults to `localStorage`). */
  readonly storage?: Pick<StorageLike, 'getItem'> | null
  /** Optional jump handler to open the active partner's Memory page directly. */
  readonly onOpenPartnerMemory?: (agentId?: string) => void
  /** Optional shell layout store used to detect manual drag-resize width & fullscreen state. */
  readonly layoutStore?: Pick<ApsisLayoutStore, 'state' | 'getState'>
  /** Explicit predicate overriding manual-width detection. */
  readonly hasManualWidth?: () => boolean
  /** Optional observable that notifies when active rightbar tab changes (useful in tests/hosts). */
  readonly activeTabObservable?: HostObservable<SidebarRightTabRecordLike | undefined>
  /** Optional supplemental data providers when not available directly from slot hooks. */
  readonly getSessionEvents?: (sessionId: string) => readonly WingSessionEventLike[] | undefined
  readonly getChangedFiles?: (sessionId: string) => readonly WingChangedFileInput[] | undefined
  readonly getSessions?: () => readonly WingSessionRecordLike[] | undefined
  readonly getExtraMedia?: (sessionId: string) => readonly WingMediaAttachmentItem[] | undefined
  readonly getSessionSkills?: (
    sessionId: string,
  ) => readonly (string | { readonly name: string; readonly description?: string })[] | undefined
  /** Optional Host `api/changes.summary` fetcher override (defaults to `globalThis.fetch`). */
  readonly fetchChangesSummary?: (
    sessionId: string,
    seq: number,
    signal: AbortSignal,
  ) => Promise<WingHostChangesSummaryLike | null>
  /** Optional override callbacks for diff / subagent / handoff navigation. */
  readonly onOpenFileDiff?: (file: WingChangedFileItem, sessionId: string) => void
  readonly onSelectSession?: (targetSessionId: string) => void
  /** Optional shared ArtifactStore + canvas opener to surface generated artifacts inside the wing. */
  readonly artifactStore?: ArtifactStore
  readonly onOpenArtifact?: (sessionId: string, artifactId: string) => void
  /** Reserved Phase 5 `/btw` side-question extension mount point. */
  readonly sideQuestionSlot?: ReactNode
  readonly renderSideQuestionSlot?: (sessionId: string, t: ShellTranslate) => ReactNode
}

export interface RightWingControllerHandle {
  /** Idempotent teardown unregistering tab definition, keyed slot, subscriptions, and timers. */
  readonly dispose: () => void
  /** Re-evaluates active rightbar tab + manual width state and notifies `onCardModeChange` if changed. */
  readonly syncCardMode: () => WingCardMode
  /** Sets or clears the user's explicit floating-card / docked-wing toggle override. */
  readonly setManualModeOverride: (mode: WingCardMode | null) => WingCardMode
  /** Returns the current resolved card mode. */
  readonly getCardMode: () => WingCardMode
}

// ---------------------------------------------------------------------------
// Pure decision helpers (100% unit-testable)
// ---------------------------------------------------------------------------

function resolveDefaultStorage(
  provided?: Pick<StorageLike, 'getItem'> | null,
): Pick<StorageLike, 'getItem'> | null {
  if (provided !== undefined) return provided
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * Checks whether DSH `ui-sidebar-right` has already persisted a layout for `sessionId`
 * under `localStorage['dsh.sidebar-right.v1.<sessionId>']`.
 */
export function hasPersistedSidebarRightLayout(
  sessionId: string | null | undefined,
  storage?: Pick<StorageLike, 'getItem'> | null,
): boolean {
  if (typeof sessionId !== 'string') return false
  const trimmed = sessionId.trim()
  if (!trimmed) return false
  const store = resolveDefaultStorage(storage)
  if (!store) return false
  try {
    return store.getItem(`${DSH_SIDEBAR_RIGHT_STORAGE_PREFIX}${trimmed}`) !== null
  } catch {
    return false
  }
}

export interface ShouldAutoOpenApsisContextInput {
  readonly sessionId: string | null | undefined
  readonly viewportWidth: number
  readonly breakpoint?: number
  readonly storage?: Pick<StorageLike, 'getItem'> | null
  readonly openTabsForSession?: readonly { readonly kind: string }[]
  readonly alreadyAutoOpened?: boolean
}

/**
 * Determines whether mounting `sessionId` should auto-open the `apsis-context` tab:
 * - Requires `viewportWidth >= breakpoint` (`1600` by default); `< 1600` stays collapsed.
 * - Requires no persisted `dsh.sidebar-right.v1.<sessionId>` entry in `localStorage`.
 * - Skips sessions already auto-opened or already holding open tabs in memory.
 */
export function shouldAutoOpenApsisContext(input: ShouldAutoOpenApsisContextInput): boolean {
  if (typeof input.sessionId !== 'string' || input.sessionId.trim().length === 0) {
    return false
  }
  const breakpoint = input.breakpoint ?? DEFAULT_WING_AUTO_OPEN_BREAKPOINT
  if (!Number.isFinite(input.viewportWidth) || input.viewportWidth < breakpoint) {
    return false
  }
  if (input.alreadyAutoOpened) {
    return false
  }
  if (Array.isArray(input.openTabsForSession) && input.openTabsForSession.length > 0) {
    // Allow replacing a lone DSH auto-seeded `'guide'` placeholder tab so sessions open directly on "这段对话".
    const onlyLonelyGuide =
      input.openTabsForSession.length === 1 &&
      input.openTabsForSession[0]?.kind === DSH_SIDEBAR_GUIDE_KIND
    if (!onlyLonelyGuide) {
      return false
    }
  }
  return !hasPersistedSidebarRightLayout(input.sessionId, input.storage)
}

export interface ResolveWingCardModeInput {
  readonly activeTabKind: string | null | undefined
  readonly openTabKinds?: readonly string[]
  readonly hasManualWidth?: boolean
  readonly manualModeOverride?: WingCardMode | null
  readonly isFullscreen?: boolean
  readonly isFloatingOverlay?: boolean
}

/**
 * Resolves whether the outer shell should present the right wing as a content-fitted
 * `'floating-card'` or a full-height `'docked-wing'`:
 * - Heavy engineering tabs (`terminal`, `files`, `browser`, `changes-review`, `diff`,
 *   `documentpreview`, `guide`, etc.), fullscreen mode, or narrow-screen floating overlays
 *   ALWAYS resolve to `'docked-wing'`.
 * - When `apsis-context` is active: respects explicit user toggle (`manualModeOverride`),
 *   otherwise expands to `'docked-wing'` when manually drag-widened, else `'floating-card'`.
 */
export function resolveWingCardMode(input: ResolveWingCardModeInput): WingCardMode {
  if (input.isFullscreen || input.isFloatingOverlay) {
    return 'docked-wing'
  }

  const activeKind = typeof input.activeTabKind === 'string' ? input.activeTabKind.trim() : ''
  if (activeKind.length > 0 && activeKind !== APSIS_CONTEXT_TAB_KIND) {
    return 'docked-wing'
  }

  if (activeKind === APSIS_CONTEXT_TAB_KIND) {
    if (input.manualModeOverride === 'floating-card') {
      return 'floating-card'
    }
    return 'docked-wing'
  }

  // Fallback when `active()` is unavailable: inspect open tabs for non-context engineering tabs.
  if (Array.isArray(input.openTabKinds) && input.openTabKinds.length > 0) {
    const hasHeavyEngineeringTab = input.openTabKinds.some(
      kind => typeof kind === 'string' && kind.trim().length > 0 && kind.trim() !== APSIS_CONTEXT_TAB_KIND,
    )
    if (hasHeavyEngineeringTab) {
      return 'docked-wing'
    }
  }

  if (input.manualModeOverride === 'floating-card') {
    return 'floating-card'
  }
  return 'docked-wing'
}

// ---------------------------------------------------------------------------
// Defensive DSH snapshot extractors (referentially stable for useSyncExternalStore)
// ---------------------------------------------------------------------------

const EMPTY_EVENTS: readonly WingSessionEventLike[] = Object.freeze([])
const EMPTY_SESSIONS: readonly WingSessionRecordLike[] = Object.freeze([])
const EMPTY_SKILLS: readonly (string | { readonly name: string; readonly description?: string })[] =
  Object.freeze([])
const EMPTY_CHANGED_FILES: readonly WingChangedFileInput[] = Object.freeze([])
const EMPTY_MEDIA: readonly WingMediaAttachmentItem[] = Object.freeze([])
const EMPTY_SAVED_ITEMS: readonly ApsisSessionMemoryItemLike[] = Object.freeze([])
const EMPTY_SUMMARIES_BY_SEQ: Readonly<Record<number, WingHostChangesSummaryLike>> =
  Object.freeze({})
const EMPTY_SUBAGENT_CATALOG: readonly WingSubagentCatalogEntryLike[] = Object.freeze([])
const EMPTY_TEAM_TASKS: readonly WingTeamTaskLike[] = Object.freeze([])
const EMPTY_ARTIFACTS: readonly WingArtifactItem[] = Object.freeze([])

const subagentCatalogCache = new WeakMap<object, readonly WingSubagentCatalogEntryLike[]>()
const teamTasksCache = new WeakMap<object, readonly WingTeamTaskLike[]>()

function extractSubagentCatalogFromProjection(value: unknown): readonly WingSubagentCatalogEntryLike[] {
  if (!value || typeof value !== 'object') return EMPTY_SUBAGENT_CATALOG
  const cached = subagentCatalogCache.get(value)
  if (cached) return cached
  const list = Array.isArray(value)
    ? (value as readonly WingSubagentCatalogEntryLike[])
    : Array.isArray((value as { entries?: unknown }).entries)
      ? ((value as { entries: readonly WingSubagentCatalogEntryLike[] }).entries)
      : EMPTY_SUBAGENT_CATALOG
  subagentCatalogCache.set(value, list)
  return list
}

function extractAgentTeamTasksFromProjection(value: unknown): readonly WingTeamTaskLike[] {
  if (!value || typeof value !== 'object') return EMPTY_TEAM_TASKS
  const cached = teamTasksCache.get(value)
  if (cached) return cached
  const rec = value as { enabled?: unknown; tasks?: unknown }
  const list = Array.isArray(rec.tasks) ? (rec.tasks as readonly WingTeamTaskLike[]) : EMPTY_TEAM_TASKS
  teamTasksCache.set(value, list)
  return list
}

const chatEventsCache = new WeakMap<object, readonly WingSessionEventLike[]>()
const bindingEventsCache = new WeakMap<object, readonly WingSessionEventLike[]>()
const sessionsListCache = new WeakMap<object, readonly WingSessionRecordLike[]>()
const skillsProjectionCache = new WeakMap<
  object,
  readonly (string | { readonly name: string; readonly description?: string })[]
>()

function extractChatEventsFromSnapshot(snapshot: unknown): readonly WingSessionEventLike[] {
  if (!snapshot || typeof snapshot !== 'object') return EMPTY_EVENTS
  const cached = chatEventsCache.get(snapshot)
  if (cached) return cached

  const rec = snapshot as Record<string, unknown>
  let resolved: readonly WingSessionEventLike[] = EMPTY_EVENTS

  const legacy = rec.legacy as Record<string, unknown> | undefined
  if (legacy && Array.isArray(legacy.nodes)) {
    resolved = legacy.nodes as readonly WingSessionEventLike[]
  } else {
    const nodesStore = rec.nodes as { values?: () => readonly unknown[] } | undefined
    if (nodesStore && typeof nodesStore.values === 'function') {
      const values = nodesStore.values()
      if (Array.isArray(values)) {
        resolved = values as readonly WingSessionEventLike[]
      }
    } else if (Array.isArray(rec.events)) {
      resolved = rec.events as readonly WingSessionEventLike[]
    } else if (Array.isArray(rec.nodes)) {
      resolved = rec.nodes as readonly WingSessionEventLike[]
    }
  }

  chatEventsCache.set(snapshot, resolved)
  return resolved
}

function extractChatTimelineFromSnapshot(snapshot: unknown): WingTimelineSnapshotLike | undefined {
  if (!snapshot || typeof snapshot !== 'object') return undefined
  const timeline = (snapshot as Record<string, unknown>).timeline
  if (!timeline || typeof timeline !== 'object') return undefined
  return timeline as WingTimelineSnapshotLike
}

function extractBindingEventsFromSnapshot(snapshot: unknown): readonly WingSessionEventLike[] {
  if (!snapshot || typeof snapshot !== 'object') return EMPTY_EVENTS
  const cached = bindingEventsCache.get(snapshot)
  if (cached) return cached

  const rec = snapshot as Record<string, unknown>
  let resolved: readonly WingSessionEventLike[] = EMPTY_EVENTS
  if (Array.isArray(rec.entries)) {
    const out: WingSessionEventLike[] = []
    for (const entry of rec.entries) {
      if (!entry || typeof entry !== 'object') continue
      const ev = (entry as { readonly event?: unknown }).event ?? entry
      if (ev && typeof ev === 'object') {
        out.push(ev as WingSessionEventLike)
      }
    }
    resolved = out.length > 0 ? out : EMPTY_EVENTS
  } else if (Array.isArray(rec.events)) {
    resolved = rec.events as readonly WingSessionEventLike[]
  }

  bindingEventsCache.set(snapshot, resolved)
  return resolved
}

function resolveSessionEventSource(
  ctx: RightWingContextLike,
  sessionId: string,
): HostObservable<unknown> | undefined {
  if (!sessionId || typeof ctx.get !== 'function') return undefined
  try {
    const sessionsSvc = ctx.get('sessions') as
      | {
          binding?(id: string): {
            readonly eventSource?: HostObservable<unknown>
          } | undefined
        }
      | undefined
    const eventSource = sessionsSvc?.binding?.(sessionId)?.eventSource
    if (
      eventSource &&
      typeof eventSource.getSnapshot === 'function' &&
      typeof eventSource.subscribe === 'function'
    ) {
      return eventSource
    }
  } catch {
    // Session binding may not exist yet for cold/unmounted sessions.
  }
  return undefined
}

async function defaultFetchHostChangesSummary(
  sessionId: string,
  seq: number,
  signal: AbortSignal,
): Promise<WingHostChangesSummaryLike | null> {
  if (typeof fetch !== 'function') return null
  const url = buildChangesSummaryUrl(sessionId, seq)
  const response = await fetch(url, { signal })
  if (!response.ok) return null
  const json: unknown = await response.json()
  return parseHostChangesSummary(json)
}

function extractSessionsListFromSnapshot(snapshot: unknown): readonly WingSessionRecordLike[] {
  if (!snapshot || typeof snapshot !== 'object') return EMPTY_SESSIONS
  const cached = sessionsListCache.get(snapshot)
  if (cached) return cached

  const rec = snapshot as Record<string, unknown>
  let resolved: readonly WingSessionRecordLike[] = EMPTY_SESSIONS
  if (Array.isArray(rec.sessions)) {
    resolved = rec.sessions as readonly WingSessionRecordLike[]
  } else if (Array.isArray(rec.items)) {
    resolved = rec.items as readonly WingSessionRecordLike[]
  } else if (rec.byId && typeof rec.byId === 'object') {
    resolved = Object.values(rec.byId as Record<string, unknown>) as readonly WingSessionRecordLike[]
  }

  sessionsListCache.set(snapshot, resolved)
  return resolved
}

function extractSkillsFromProjection(
  value: unknown,
): readonly (string | { readonly name: string; readonly description?: string })[] {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_SKILLS
  const cached = skillsProjectionCache.get(value)
  if (cached) return cached

  const out: Array<string | { readonly name: string; readonly description?: string }> = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      out.push(entry.trim())
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>
      if (typeof rec.name === 'string' && rec.name.trim().length > 0) {
        out.push({
          name: rec.name.trim(),
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
        })
      }
    }
  }
  const resolved = out.length > 0 ? out : EMPTY_SKILLS
  skillsProjectionCache.set(value, resolved)
  return resolved
}

function extractChangedFilesFromProjection(value: unknown): readonly WingChangedFileInput[] {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_CHANGED_FILES
  return value as readonly WingChangedFileInput[]
}

const isMediaPathOpenable = (item: WingMediaAttachmentItem): boolean => Boolean(item.path)

function resolveSidebarRightTabs(ctx: RightWingContextLike): SidebarRightTabsRegistryLike | undefined {
  if (typeof ctx.get === 'function') {
    try {
      const fetched = ctx.get('sidebarRightTabs') as Partial<SidebarRightTabsRegistryLike> | undefined
      if (fetched && typeof fetched.register === 'function') {
        return fetched as SidebarRightTabsRegistryLike
      }
    } catch {
      // Fall through to direct property.
    }
  }
  const direct = ctx.sidebarRightTabs
  return direct && typeof direct.register === 'function' ? direct : undefined
}

function resolveSidebarRightService(ctx: RightWingContextLike): SidebarRightServiceLike | undefined {
  if (typeof ctx.get === 'function') {
    try {
      const fetched = ctx.get('sidebarRight') as Partial<SidebarRightServiceLike> | undefined
      if (fetched && fetched.mounted && typeof fetched.openTab === 'function') {
        return fetched as SidebarRightServiceLike
      }
    } catch {
      // Fall through to direct property.
    }
  }
  const direct = ctx.sidebarRight
  return direct && direct.mounted && typeof direct.openTab === 'function' ? direct : undefined
}

/**
 * Navigates to another session (subagent or handoff origin), preferring the real DSH
 * `uiWorkspace.openSession(targetSessionId)` service before falling back to optional
 * `sessions.select` / `sessions.open` interfaces.
 */
export function selectHostSession(ctx: RightWingContextLike, targetSessionId: string): void {
  const trimmed = targetSessionId.trim()
  if (!trimmed) return

  try {
    const uiWorkspace = ctx.get?.('uiWorkspace') as
      | { openSession?(target: string): void }
      | undefined
    if (typeof uiWorkspace?.openSession === 'function') {
      uiWorkspace.openSession(trimmed)
      return
    }
  } catch {
    // Fall through to legacy/optional session selectors.
  }

  try {
    const sessionsSvc = ctx.get?.('sessions') as
      | { select?(id: string): void; open?(id: string): void }
      | undefined
    if (typeof sessionsSvc?.select === 'function') {
      sessionsSvc.select(trimmed)
    } else if (typeof sessionsSvc?.open === 'function') {
      sessionsSvc.open(trimmed)
    }
  } catch {
    // Host session service may be absent in standalone / test runs.
  }
}

// ---------------------------------------------------------------------------
// Connected DSH `sidebar.right.pane.tab` slot component factory
// ---------------------------------------------------------------------------

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const GET_NULL_LAYOUT_STATE = (): null => null
const GET_NULL_ARTIFACT_SNAPSHOT = (): ArtifactStoreSnapshot | null => null

interface InternalCardModeStore {
  readonly observable: HostObservable<WingCardMode>
  get(): WingCardMode
  set(mode: WingCardMode): void
  toggleManual(): WingCardMode
  sync(): WingCardMode
}

function createApsisContextTabSlot(deps: {
  readonly ctx: RightWingContextLike
  readonly resolveT: ResolveWingTranslate
  readonly options: RegisterRightWingOptions
  readonly cardModeStore: InternalCardModeStore
}): (props: ApsisContextTabSlotRuntimeProps) => ReactNode {
  const getClients = () => readApsisClients(deps.ctx)
  const hooks = createApsisStoreHooks(getClients)

  const ApsisContextTabSlotInner = memo(function ApsisContextTabSlotInner(
    props: ApsisContextTabSlotRuntimeProps,
  ): ReactNode {
    const t = deps.resolveT(props.t)
    const tRef = useRef<ShellTranslate>(t)
    tRef.current = t
    const untitledFallback = t('drawer.untitled')

    const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
    const sidebarRight = resolveSidebarRightService(deps.ctx)
    const sessionId = props.sessionId ?? sidebarRight?.mounted.getSnapshot() ?? ''

    const memorySnapshot = hooks.useMemory()
    const agentsSnapshot = hooks.useAgents()
    const coreInfraSnapshot = hooks.useCoreInfra()

    const chatSnapshot =
      typeof props.useChat === 'function' ? props.useChat(snap => snap) : undefined
    const chatEventsFromHook =
      typeof props.useChat === 'function' ? props.useChat(extractChatEventsFromSnapshot) : undefined
    const chatTimelineFromHook =
      typeof props.useChat === 'function'
        ? props.useChat(extractChatTimelineFromSnapshot)
        : undefined
    const sessionsFromHook =
      typeof props.useSessions === 'function'
        ? props.useSessions(extractSessionsListFromSnapshot)
        : undefined
    const skillsProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection('skills', extractSkillsFromProjection)
        : undefined
    const changedFilesProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection('changedFiles', extractChangedFilesFromProjection)
        : undefined
    const subagentCatalogProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection('subagentCatalog', extractSubagentCatalogFromProjection)
        : undefined
    const agentTeamTasksProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection('agentTeam', extractAgentTeamTasksFromProjection)
        : undefined

    // Subscribe directly to live DSH `sessions.binding(sessionId).eventSource` so real
    // `workspace/changes`, `deliverables/presented`, `apsis:memory-recall` and `apsis:task-handoff`
    // events flow into the right wing even when `useChat` is absent on `sidebar.right.pane.tab`.
    const sessionEventSource = resolveSessionEventSource(deps.ctx, sessionId)
    const bindingEvents = useApsisStoreSlice(sessionEventSource, extractBindingEventsFromSnapshot)
    const rawEventSourceSnapshot = useApsisStoreSlice(sessionEventSource, snap => snap)

    const artifactStore = deps.options.artifactStore
    const artifactSnapshot = useSyncExternalStore(
      artifactStore ? artifactStore.subscribe : NOOP_SUBSCRIBE,
      artifactStore ? artifactStore.getSnapshot : GET_NULL_ARTIFACT_SNAPSHOT,
      artifactStore ? artifactStore.getSnapshot : GET_NULL_ARTIFACT_SNAPSHOT,
    )

    const presentationMode = useSyncExternalStore(
      deps.cardModeStore.observable.subscribe,
      deps.cardModeStore.observable.getSnapshot,
      deps.cardModeStore.observable.getSnapshot,
    )

    const layoutStore = deps.options.layoutStore
    const layoutState = useSyncExternalStore(
      layoutStore ? layoutStore.state.subscribe : NOOP_SUBSCRIBE,
      layoutStore ? layoutStore.state.getSnapshot : GET_NULL_LAYOUT_STATE,
      layoutStore ? layoutStore.state.getSnapshot : GET_NULL_LAYOUT_STATE,
    )

    // Keep card mode synced whenever tab visibility/focus or sidebar expansion changes in this pane.
    const tabVisible = tabInfo?.tab?.visible
    const tabKind = tabInfo?.tab?.kind
    const sidebarExpanded = tabInfo?.sidebar?.expanded
    const sidebarFullscreen = tabInfo?.sidebar?.fullscreen
    useEffect(() => {
      deps.cardModeStore.sync()
    }, [tabVisible, tabKind, sidebarExpanded, sidebarFullscreen])

    const isTabFullscreen = Boolean(sidebarFullscreen)
    const canTogglePresentationMode = layoutState
      ? !isTabFullscreen && resolveShellGeometry(layoutState).rightbarMode === 'docked'
      : !isTabFullscreen
    const effectivePresentationMode: WingCardMode = canTogglePresentationMode
      ? presentationMode
      : 'docked-wing'

    const resolvedAgent = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId,
          agentsSnapshot,
          memorySnapshot,
        }),
      [sessionId, agentsSnapshot, memorySnapshot],
    )

    // Refresh session-saved memories whenever sessionId, `memory.revision`, or `agents[agentId].revision` changes.
    const refreshKey = useMemo(
      () => computeMemoryRefreshKey(memorySnapshot, resolvedAgent.agentId, sessionId),
      [memorySnapshot, resolvedAgent.agentId, sessionId],
    )

    const [savedItemsState, setSavedItemsState] = useState<{
      readonly sessionId: string | undefined
      readonly agentId: string | null | undefined
      readonly items: readonly ApsisSessionMemoryItemLike[]
    }>(() => ({
      sessionId: undefined,
      agentId: undefined,
      items: EMPTY_SAVED_ITEMS,
    }))
    const [memoryLoading, setMemoryLoading] = useState(false)
    const [memoryError, setMemoryError] = useState<string | null>(null)
    const [retryNonce, setRetryNonce] = useState(0)
    const requestSeqRef = useRef(0)

    const hasExplicitSessionBinding = useMemo(() => {
      const boundInAgents = lookupBySessionId(agentsSnapshot?.sessions, sessionId)?.agentId
      const boundInMemory = lookupBySessionId(memorySnapshot?.sessionAgents, sessionId)
      return Boolean(
        (typeof boundInAgents === 'string' && boundInAgents.trim().length > 0) ||
          (typeof boundInMemory === 'string' && boundInMemory.trim().length > 0),
      )
    }, [sessionId, agentsSnapshot, memorySnapshot])

    // Only pass an `agentId` hint for unbound blank sessions; bound/started sessions resolve
    // authoritatively on the backend (`UX4-P1-02`).
    const openingRequestAgentHint = hasExplicitSessionBinding ? null : resolvedAgent.agentId

    const liveMemView = useMemo(
      () =>
        resolveSessionMemoryView({
          sessionId,
          sessionBlank: false,
          memorySnapshot,
        }),
      [sessionId, memorySnapshot],
    )

    // Track committed `system/message` events directly from raw `bindingEvents` (plus optional
    // `getSessionEvents` / `chatEventsFromHook` fallback) so non-empty `useChat` `legacy.nodes`
    // (which never carry `type: 'system/message'`) can NEVER shadow Turn 1 `system/message` commits (`UX4-P2-03`).
    const committedSystemSignal = useMemo(() => {
      const seenSeqs = new Set<number>()
      const sources: readonly (readonly WingSessionEventLike[])[] = [
        bindingEvents,
        deps.options.getSessionEvents?.(sessionId) ?? EMPTY_EVENTS,
        chatEventsFromHook ?? EMPTY_EVENTS,
      ]
      let count = 0
      let lastSeq = -1
      let totalChars = 0
      for (const sourceEvents of sources) {
        for (const ev of sourceEvents) {
          if (ev?.type !== 'system/message') continue
          if (typeof ev.seq === 'number') {
            if (seenSeqs.has(ev.seq)) continue
            seenSeqs.add(ev.seq)
            if (ev.seq > lastSeq) lastSeq = ev.seq
          }
          count += 1
          const content = (ev.data as { readonly message?: { readonly content?: readonly unknown[] } } | undefined)
            ?.message?.content
          if (Array.isArray(content)) {
            for (const blk of content) {
              const text = (blk as { readonly text?: unknown } | null)?.text
              if (typeof text === 'string') totalChars += text.length
            }
          }
        }
      }
      return `${String(count)}:${String(lastSeq)}:${String(totalChars)}`
    }, [chatEventsFromHook, bindingEvents, sessionId])

    const openingVisibilityKey = useMemo(
      () =>
        [
          memorySnapshot?.enabled === false ? 'off' : 'on',
          liveMemView.mode,
          liveMemView.reason ?? '',
          String(memorySnapshot?.sharePublicFacts ?? ''),
        ].join(':'),
      [memorySnapshot?.enabled, memorySnapshot?.sharePublicFacts, liveMemView.mode, liveMemView.reason],
    )

    const [openingState, setOpeningState] = useState<{
      readonly sessionId: string | undefined
      readonly requestedAgentHint: string | null | undefined
      readonly visibilityKey: string
      readonly snapshot: ApsisSessionOpeningMemoryLike | null
      readonly loading: boolean
      readonly error: string | null
    }>(() => ({
      sessionId: undefined,
      requestedAgentHint: undefined,
      visibilityKey: '',
      snapshot: null,
      loading: false,
      error: null,
    }))
    const openingRequestSeqRef = useRef(0)

    // Synchronously obey current live visibility policy (`UX4-P1-03`):
    // entering incognito / disabled / group_ephemeral masks any stale opening snapshot immediately,
    // even while a refresh request is in-flight or if the request fails.
    const openingMemory = useMemo<ApsisSessionOpeningMemoryLike | null>(() => {
      const normalizedSid = normalizeApsisSessionId(sessionId)
      if (!normalizedSid) return null
      const normalizedModeReason =
        liveMemView.reason === 'user' ||
        liveMemView.reason === 'fork_readonly' ||
        liveMemView.reason === 'group'
          ? liveMemView.reason
          : undefined
      if (memorySnapshot?.enabled === false) {
        return {
          sessionId,
          agentId: resolvedAgent.agentId ?? '',
          status: 'disabled',
          mode: liveMemView.mode,
          ...(normalizedModeReason ? { modeReason: normalizedModeReason } : {}),
          sharePublicFacts: false,
          coreMarkdown: '',
          coreLineCount: 0,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        }
      }
      if (liveMemView.mode === 'incognito') {
        return {
          sessionId,
          agentId: resolvedAgent.agentId ?? '',
          status: 'incognito',
          mode: 'incognito',
          ...(normalizedModeReason ? { modeReason: normalizedModeReason } : {}),
          sharePublicFacts: Boolean(memorySnapshot?.sharePublicFacts),
          coreMarkdown: '',
          coreLineCount: 0,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        }
      }
      if (liveMemView.reason === 'group') {
        return {
          sessionId,
          agentId: resolvedAgent.agentId ?? '',
          status: 'group_ephemeral',
          mode: liveMemView.mode,
          modeReason: 'group',
          sharePublicFacts: Boolean(memorySnapshot?.sharePublicFacts),
          coreMarkdown: '',
          coreLineCount: 0,
          sharedFacts: [],
          handoffEntries: [],
          soloAwaySummary: null,
        }
      }
      if (
        openingState.sessionId !== sessionId ||
        openingState.requestedAgentHint !== openingRequestAgentHint ||
        openingState.visibilityKey !== openingVisibilityKey
      ) {
        return null
      }
      const snap = openingState.snapshot
      if (!snap) return null
      if (hasExplicitSessionBinding && resolvedAgent.agentId && snap.agentId && snap.agentId !== resolvedAgent.agentId) {
        return null
      }
      return snap
    }, [
      sessionId,
      memorySnapshot?.enabled,
      memorySnapshot?.sharePublicFacts,
      liveMemView.mode,
      liveMemView.reason,
      resolvedAgent.agentId,
      hasExplicitSessionBinding,
      openingState,
      openingRequestAgentHint,
      openingVisibilityKey,
    ])

    const openingMemoryRefreshKey = useMemo(
      () => [refreshKey, openingVisibilityKey, committedSystemSignal].join('|'),
      [refreshKey, openingVisibilityKey, committedSystemSignal],
    )

    useEffect(() => {
      const normalizedSid = normalizeApsisSessionId(sessionId)
      const memoryClient = getClients().memory
      const blockedByPolicy =
        memorySnapshot?.enabled === false ||
        liveMemView.mode === 'incognito' ||
        liveMemView.reason === 'group'

      if (
        !normalizedSid ||
        blockedByPolicy ||
        !memoryClient ||
        typeof memoryClient.getSessionOpeningMemory !== 'function'
      ) {
        setOpeningState(prev =>
          prev.sessionId === sessionId &&
          prev.requestedAgentHint === openingRequestAgentHint &&
          prev.visibilityKey === openingVisibilityKey &&
          prev.snapshot === null &&
          !prev.loading &&
          prev.error === null
            ? prev
            : {
                sessionId,
                requestedAgentHint: openingRequestAgentHint,
                visibilityKey: openingVisibilityKey,
                snapshot: null,
                loading: false,
                error: null,
              },
        )
        return
      }

      const seq = ++openingRequestSeqRef.current
      let cancelled = false
      setOpeningState(prev => ({
        sessionId,
        requestedAgentHint: openingRequestAgentHint,
        visibilityKey: openingVisibilityKey,
        snapshot:
          prev.sessionId === sessionId &&
          prev.requestedAgentHint === openingRequestAgentHint &&
          prev.visibilityKey === openingVisibilityKey
            ? prev.snapshot
            : null,
        loading: true,
        error: null,
      }))
      void memoryClient
        .getSessionOpeningMemory(sessionId, {
          ...(openingRequestAgentHint ? { agentId: openingRequestAgentHint } : {}),
        })
        .then(
          snap => {
            if (cancelled || openingRequestSeqRef.current !== seq) return
            setOpeningState({
              sessionId,
              requestedAgentHint: openingRequestAgentHint,
              visibilityKey: openingVisibilityKey,
              snapshot: snap ?? null,
              loading: false,
              error: null,
            })
          },
          err => {
            if (cancelled || openingRequestSeqRef.current !== seq) return
            // Clear stale snapshot on failure so outdated memory content never lingers (`UX4-P1-03`).
            const message =
              err instanceof Error && err.message
                ? err.message
                : tRef.current('wing.section.memoryOpeningError')
            setOpeningState({
              sessionId,
              requestedAgentHint: openingRequestAgentHint,
              visibilityKey: openingVisibilityKey,
              snapshot: null,
              loading: false,
              error: message,
            })
          },
        )
      return () => {
        cancelled = true
      }
    }, [
      sessionId,
      openingMemoryRefreshKey,
      retryNonce,
      openingRequestAgentHint,
      openingVisibilityKey,
      memorySnapshot?.enabled,
      liveMemView.mode,
      liveMemView.reason,
    ])

    const savedItems =
      savedItemsState.sessionId === sessionId &&
      savedItemsState.agentId === resolvedAgent.agentId
        ? savedItemsState.items
        : EMPTY_SAVED_ITEMS

    useEffect(() => {
      const normalizedSid = normalizeApsisSessionId(sessionId)
      const targetAgentId = resolvedAgent.agentId
      const memoryClient = getClients().memory
      if (!normalizedSid || !memoryClient || typeof memoryClient.listSessionItems !== 'function') {
        setSavedItemsState(prev =>
          prev.sessionId === sessionId &&
          prev.agentId === targetAgentId &&
          prev.items.length === 0
            ? prev
            : { sessionId, agentId: targetAgentId, items: EMPTY_SAVED_ITEMS },
        )
        setMemoryLoading(prev => (prev ? false : prev))
        setMemoryError(prev => (prev === null ? prev : null))
        return
      }

      // Immediately clear saved items from any previously viewed session/partner (`P2-03`),
      // while preserving current items smoothly on same-session revision refreshes.
      setSavedItemsState(prev =>
        prev.sessionId === sessionId && prev.agentId === targetAgentId
          ? prev
          : { sessionId, agentId: targetAgentId, items: EMPTY_SAVED_ITEMS },
      )

      const seq = ++requestSeqRef.current
      let cancelled = false
      setMemoryLoading(true)
      setMemoryError(prev => (prev === null ? prev : null))

      void memoryClient
        .listSessionItems(sessionId, {
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
        })
        .then(
          items => {
            if (cancelled || requestSeqRef.current !== seq) return
            const nextItems = Array.isArray(items) && items.length > 0 ? items : EMPTY_SAVED_ITEMS
            setSavedItemsState(prev =>
              prev.sessionId === sessionId &&
              prev.agentId === targetAgentId &&
              prev.items.length === 0 &&
              nextItems.length === 0
                ? prev
                : { sessionId, agentId: targetAgentId, items: nextItems },
            )
            setMemoryLoading(false)
          },
          err => {
            if (cancelled || requestSeqRef.current !== seq) return
            const message =
              err instanceof Error && err.message ? err.message : tRef.current('slotError.title')
            setMemoryError(message)
            setMemoryLoading(false)
          },
        )

      return () => {
        cancelled = true
      }
    }, [sessionId, refreshKey, retryNonce, resolvedAgent.agentId])

    const handleRetryLoadMemory = useCallback(() => {
      setRetryNonce(n => n + 1)
    }, [])

    const handleForgetMemory = useCallback(
      async (itemId: string, meta?: WingForgetMemoryMeta) => {
        const memoryClient = getClients().memory
        if (!memoryClient || typeof memoryClient.forgetItem !== 'function') {
          throw new Error('apsisMemoryClient.forgetItem unavailable')
        }
        const expectedSessionId = sessionId
        const expectedOwnerAgentId = resolvedAgent.agentId
        const targetScope =
          meta?.scope ?? (meta?.category === 'shared_facts' ? 'shared' : 'agent')
        const effectiveAgentId =
          targetScope === 'shared' ? undefined : (meta?.agentId ?? expectedOwnerAgentId)
        const result = await memoryClient.forgetItem(itemId, {
          ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
          ...(targetScope ? { scope: targetScope } : {}),
          ...(expectedSessionId ? { sessionId: expectedSessionId } : {}),
          ...(meta?.expectedText ? { expectedText: meta.expectedText } : {}),
        })
        setSavedItemsState(prev => {
          if (prev.sessionId !== expectedSessionId || prev.agentId !== expectedOwnerAgentId) {
            return prev
          }
          const next = prev.items.filter(item => {
            if (item.itemId !== itemId) return true
            const itemScope = item.category === 'shared_facts' ? 'shared' : 'agent'
            return itemScope !== targetScope
          })
          if (next.length === prev.items.length) return prev
          return {
            ...prev,
            items: next.length === 0 ? EMPTY_SAVED_ITEMS : next,
          }
        })
        return result
      },
      [resolvedAgent.agentId, sessionId],
    )

    const events = useMemo(() => {
      const hasChat = Boolean(chatEventsFromHook && chatEventsFromHook.length > 0)
      const hasBinding = bindingEvents.length > 0
      if (hasChat && hasBinding) {
        return [...chatEventsFromHook!, ...bindingEvents]
      }
      if (hasChat) return chatEventsFromHook!
      if (hasBinding) return bindingEvents
      return deps.options.getSessionEvents?.(sessionId) ?? EMPTY_EVENTS
    }, [chatEventsFromHook, bindingEvents, sessionId])

    // Fetch Host `api/changes.summary` once per announced `(sessionId, seq)` (mirrors `ui-deliverables`).
    const changesAnnouncements = useMemo(
      () =>
        extractWorkspaceChangesAnnouncements({
          timeline: chatTimelineFromHook,
          events,
        }),
      [chatTimelineFromHook, events],
    )
    const announcementsKey = useMemo(
      () => changesAnnouncements.map(item => `${String(item.turn)}:${String(item.seq)}`).join(','),
      [changesAnnouncements],
    )

    const [changesSummariesBySeq, setChangesSummariesBySeq] =
      useState<Readonly<Record<number, WingHostChangesSummaryLike>>>(EMPTY_SUMMARIES_BY_SEQ)
    const fetchedSummaryKeysRef = useRef<Set<string>>(new Set())
    const resolvedSummaryKeysRef = useRef<Set<string>>(new Set())
    const summarySessionRef = useRef<string>(sessionId)

    useEffect(() => {
      if (summarySessionRef.current !== sessionId) {
        summarySessionRef.current = sessionId
        fetchedSummaryKeysRef.current.clear()
        resolvedSummaryKeysRef.current.clear()
        setChangesSummariesBySeq(prev =>
          Object.keys(prev).length === 0 ? prev : EMPTY_SUMMARIES_BY_SEQ,
        )
      }

      if (!sessionId || !announcementsKey) return

      const seqsToFetch: number[] = []
      for (const pair of announcementsKey.split(',')) {
        const colonIdx = pair.indexOf(':')
        if (colonIdx < 0) continue
        const seq = Number(pair.slice(colonIdx + 1))
        if (!Number.isSafeInteger(seq) || seq < 0) continue
        const cacheKey = `${sessionId}:${String(seq)}`
        if (fetchedSummaryKeysRef.current.has(cacheKey)) continue
        fetchedSummaryKeysRef.current.add(cacheKey)
        seqsToFetch.push(seq)
      }

      if (seqsToFetch.length === 0) return

      const abortController = new AbortController()
      const fetcher = deps.options.fetchChangesSummary ?? defaultFetchHostChangesSummary

      for (const seq of seqsToFetch) {
        const cacheKey = `${sessionId}:${String(seq)}`
        void fetcher(sessionId, seq, abortController.signal).then(
          summary => {
            if (abortController.signal.aborted) return
            resolvedSummaryKeysRef.current.add(cacheKey)
            if (!summary) return
            setChangesSummariesBySeq(prev =>
              prev[seq] === summary ? prev : { ...prev, [seq]: summary },
            )
          },
          () => {
            if (abortController.signal.aborted) {
              fetchedSummaryKeysRef.current.delete(cacheKey)
            } else {
              resolvedSummaryKeysRef.current.add(cacheKey)
            }
          },
        )
      }

      return () => {
        abortController.abort()
        for (const seq of seqsToFetch) {
          const cacheKey = `${sessionId}:${String(seq)}`
          if (!resolvedSummaryKeysRef.current.has(cacheKey)) {
            fetchedSummaryKeysRef.current.delete(cacheKey)
          }
        }
      }
    }, [sessionId, announcementsKey])

    const sessions = useMemo(
      () =>
        sessionsFromHook && sessionsFromHook.length > 0
          ? sessionsFromHook
          : (deps.options.getSessions?.() ?? EMPTY_SESSIONS),
      [sessionsFromHook],
    )

    const explicitChangedFiles = useMemo(() => {
      const fromOption = deps.options.getChangedFiles?.(sessionId)
      if (fromOption && fromOption.length > 0) return fromOption
      return changedFilesProjection ?? EMPTY_CHANGED_FILES
    }, [sessionId, changedFilesProjection])

    const extraMedia = useMemo(
      () => deps.options.getExtraMedia?.(sessionId) ?? EMPTY_MEDIA,
      [sessionId],
    )

    const sessionSkills = useMemo(() => {
      const fromOption = deps.options.getSessionSkills?.(sessionId) ?? EMPTY_SKILLS
      if (!skillsProjection || skillsProjection.length === 0) return fromOption
      return [...fromOption, ...skillsProjection]
    }, [sessionId, skillsProjection])

    const wingArtifacts = useMemo<readonly WingArtifactItem[]>(() => {
      if (!artifactStore && !chatSnapshot && !rawEventSourceSnapshot) return EMPTY_ARTIFACTS
      const sessionKey = normalizeArtifactSessionKey(sessionId)
      const liveBlocks = artifactSnapshot?.liveBySession[sessionKey] ?? []
      const assistantTexts = resolveSessionArtifactAssistantTexts(
        chatSnapshot,
        rawEventSourceSnapshot,
      )
      if (liveBlocks.length === 0 && assistantTexts.length === 0) return EMPTY_ARTIFACTS
      const scanned = scanArtifactsFromSources(assistantTexts, liveBlocks)
      if (scanned.groups.length === 0) return EMPTY_ARTIFACTS
      return scanned.groups.map(group => ({
        id: group.latest.id,
        kind: group.latest.kind,
        title: group.latest.title,
        lang: group.latest.lang,
        revisionCount: group.versions.length,
        groupKey: group.groupKey,
        fingerprint: buildArtifactFingerprint(
          group.latest.kind,
          group.latest.lang,
          group.latest.code,
          group.latest.meta,
        ),
      }))
    }, [artifactStore, artifactSnapshot, chatSnapshot, rawEventSourceSnapshot, sessionId])

    const activeWorkspaceCwd = useMemo(() => {
      const targetNorm = normalizeApsisSessionId(sessionId)
      if (!targetNorm) return undefined
      for (const sess of sessions) {
        const sid = sess?.id ?? sess?.sessionId
        if (sid && normalizeApsisSessionId(sid) === targetNorm) {
          return sess.cwd ?? sess.workspaceRoot ?? undefined
        }
      }
      return undefined
    }, [sessions, sessionId])

    const data = useMemo(
      () =>
        buildWingConversationData({
          sessionId,
          events,
          timeline: chatTimelineFromHook,
          changesSummariesBySeq,
          openingMemory,
          savedMemories: savedItems,
          artifacts: wingArtifacts,
          changedFiles: explicitChangedFiles,
          sessions,
          subagentCatalog: subagentCatalogProjection,
          teamTasks: agentTeamTasksProjection,
          coreInfraSnapshot,
          memorySnapshot,
          agentsSnapshot,
          agentId: resolvedAgent.agentId,
          modeKind: resolvedAgent.modeKind,
          extraMedia,
          sessionSkills,
          workspaceCwd: activeWorkspaceCwd,
          untitledFallback,
        }),
      [
        sessionId,
        events,
        chatTimelineFromHook,
        changesSummariesBySeq,
        openingMemory,
        savedItems,
        wingArtifacts,
        explicitChangedFiles,
        sessions,
        subagentCatalogProjection,
        agentTeamTasksProjection,
        coreInfraSnapshot,
        memorySnapshot,
        agentsSnapshot,
        resolvedAgent.agentId,
        resolvedAgent.modeKind,
        extraMedia,
        sessionSkills,
        activeWorkspaceCwd,
        untitledFallback,
      ],
    )

    const handleOpenTools = useCallback(() => {
      const tabActions = tabInfo?.tab?.actions
      if (typeof tabActions?.openTab === 'function') {
        tabActions.openTab(DSH_SIDEBAR_GUIDE_KIND, { revealIfOpened: false })
        return
      }
      resolveSidebarRightService(deps.ctx)?.openTab(DSH_SIDEBAR_GUIDE_KIND, {
        revealIfOpened: false,
      })
    }, [tabInfo])

    const handleTogglePresentationMode = useCallback(() => {
      deps.cardModeStore.toggleManual()
    }, [])

    const handleOpenFileDiff = useCallback(
      (file: WingChangedFileItem) => {
        if (deps.options.onOpenFileDiff) {
          deps.options.onOpenFileDiff(file, sessionId)
          return
        }
        const tabActions = tabInfo?.tab?.actions
        const svc = resolveSidebarRightService(deps.ctx)
        const hasChangesReviewCoords =
          file.sourceKind !== 'presented' &&
          file.sourceKind !== 'produced' &&
          file.seq !== undefined &&
          file.turn !== undefined &&
          Boolean(sessionId)
        if (hasChangesReviewCoords) {
          const address = `${CHANGES_REVIEW_ADDRESS_PREFIX}${encodeURIComponent(sessionId)}/${String(file.seq)}/${String(file.turn)}`
          const params = file.fileIndex !== undefined ? { index: file.fileIndex } : undefined
          if (typeof tabActions?.openResource === 'function') {
            tabActions.openResource(address, params ? { params } : undefined)
            return
          }
          if (typeof svc?.openResource === 'function') {
            svc.openResource(address, params ? { params } : undefined)
            return
          }
        }
        const fileAddress = buildSessionFileAddress(sessionId, file.path)
        if (fileAddress) {
          try {
            if (typeof tabActions?.openResource === 'function') {
              tabActions.openResource(fileAddress)
              return
            }
            if (typeof svc?.openResource === 'function') {
              svc.openResource(fileAddress)
              return
            }
          } catch {
            // Fall through to workspace files explorer if no viewer claims the address
          }
        }
        if (typeof tabActions?.openTab === 'function') {
          tabActions.openTab('files')
        } else {
          svc?.openTab('files')
        }
      },
      [sessionId, tabInfo],
    )

    const handleOpenArtifact = useCallback(
      (artifactId: string, item?: WingArtifactItem) => {
        if (deps.options.onOpenArtifact) {
          deps.options.onOpenArtifact(sessionId, artifactId)
          return
        }
        deps.options.artifactStore?.selectArtifact(sessionId, {
          artifactId,
          ...(item?.fingerprint ? { fingerprint: item.fingerprint } : {}),
          ...(item?.groupKey ? { groupKey: item.groupKey } : {}),
        })
        const tabActions = tabInfo?.tab?.actions
        if (typeof tabActions?.openTab === 'function') {
          tabActions.openTab('apsis-artifact')
        } else {
          resolveSidebarRightService(deps.ctx)?.openTab('apsis-artifact')
        }
      },
      [sessionId, tabInfo],
    )

    const handleOpenMedia = useCallback(
      (item: WingMediaAttachmentItem) => {
        if (!item.path) return
        const fileAddress = buildSessionFileAddress(sessionId, item.path)
        if (!fileAddress) return
        const tabActions = tabInfo?.tab?.actions
        try {
          if (typeof tabActions?.openResource === 'function') {
            tabActions.openResource(fileAddress)
            return
          }
          resolveSidebarRightService(deps.ctx)?.openResource?.(fileAddress)
        } catch {
          // Ignore unclaimed media paths cleanly
        }
      },
      [sessionId, tabInfo],
    )

    const handleSelectSession = useCallback((targetSessionId: string) => {
      if (deps.options.onSelectSession) {
        deps.options.onSelectSession(targetSessionId)
        return
      }
      selectHostSession(deps.ctx, targetSessionId)
    }, [])

    const handleOpenSubagent = useCallback(
      (targetSessionId: string, mode?: string) => {
        // External subagents (ACP/external agents) have no local session; never route into `subagentchat` (`UX4-P2-13`).
        if (mode === 'external') return
        if (deps.options.onSelectSession) {
          deps.options.onSelectSession(targetSessionId)
          return
        }
        const tabActions = tabInfo?.tab?.actions
        const svc = resolveSidebarRightService(deps.ctx)
        if (sessionId && (typeof tabActions?.openResource === 'function' || typeof svc?.openResource === 'function')) {
          // Default to `'unknown'` when catalog mode is absent so continuable subagents are not rejected (`UX4-P2-12`).
          const safeMode = mode?.trim() || 'unknown'
          const addr = `${SUBAGENT_CHAT_ADDRESS_PREFIX}${encodeURIComponent(targetSessionId)}?parent=${encodeURIComponent(sessionId)}&mode=${encodeURIComponent(safeMode)}`
          try {
            if (typeof tabActions?.openResource === 'function') {
              tabActions.openResource(addr, { kind: 'subagentchat' })
              return
            }
            if (typeof svc?.openResource === 'function') {
              svc.openResource(addr, { kind: 'subagentchat' })
              return
            }
          } catch {
            // Fall back safely if host rejects the subagent resource URI.
          }
        }
        selectHostSession(deps.ctx, targetSessionId)
      },
      [sessionId, tabInfo],
    )

    const sideQuestionSlot = deps.options.renderSideQuestionSlot
      ? deps.options.renderSideQuestionSlot(sessionId, t)
      : deps.options.sideQuestionSlot

    const memoryClient = getClients().memory
    const sessionWritable = useMemo(() => {
      const cleanSid = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!cleanSid) return false
      if (!memorySnapshot) return false
      if (memorySnapshot.enabled === false) return false
      const resolved = resolveSessionMemoryView({
        sessionId: cleanSid,
        sessionBlank: false,
        memorySnapshot,
      })
      return (
        resolved.availability === 'ready' &&
        resolved.mode === 'write' &&
        !resolved.isPendingDelete &&
        !resolved.isForkReadonly
      )
    }, [sessionId, memorySnapshot])
    const canForget = Boolean(
      sessionWritable && memoryClient && typeof memoryClient.forgetItem === 'function',
    )

    // Only show "Manage" jump when target partner actually exists (avoids silently opening a different partner for deleted-agent old sessions)
    const partnerTargetValid = Boolean(
      resolvedAgent.agentId &&
        (!agentsSnapshot?.profiles ||
          agentsSnapshot.profiles.some(profile => profile.agentId === resolvedAgent.agentId)),
    )

    const openingMatchesActive =
      openingState.sessionId === sessionId &&
      openingState.requestedAgentHint === openingRequestAgentHint &&
      openingState.visibilityKey === openingVisibilityKey
    const openingLoading = openingMatchesActive && openingState.loading
    const openingError = openingMatchesActive ? openingState.error : null

    return createElement(ApsisConversationWing, {
      data,
      sessionId,
      presentationMode: effectivePresentationMode,
      ...(canTogglePresentationMode
        ? { onTogglePresentationMode: handleTogglePresentationMode }
        : {}),
      onOpenTools: handleOpenTools,
      ...(canForget ? { onForgetMemory: handleForgetMemory } : {}),
      ...(deps.options.onOpenPartnerMemory && partnerTargetValid
        ? {
            onOpenPartnerMemory: () =>
              deps.options.onOpenPartnerMemory?.(resolvedAgent.agentId ?? undefined),
          }
        : {}),
      memoryLoading,
      memoryError,
      onRetryLoadMemory: handleRetryLoadMemory,
      openingLoading,
      openingError,
      onRetryOpeningMemory: handleRetryLoadMemory,
      onOpenFileDiff: handleOpenFileDiff,
      onOpenArtifact: wingArtifacts.length > 0 ? handleOpenArtifact : undefined,
      onOpenSubagent: handleOpenSubagent,
      onOpenMedia: handleOpenMedia,
      canOpenMedia: isMediaPathOpenable,
      onJumpToHandoffSource: handleSelectSession,
      sideQuestionSlot,
      t,
    })
  })

  return function ApsisContextTabSlot(props: ApsisContextTabSlotRuntimeProps): ReactNode {
    const hookKey = [
      Number(typeof props.useTabInfo === 'function'),
      Number(typeof props.useChat === 'function'),
      Number(typeof props.useSessions === 'function'),
      Number(typeof props.useProjection === 'function'),
    ].join(':')
    return createElement(ApsisContextTabSlotInner, { ...props, key: hookKey })
  }
}

// ---------------------------------------------------------------------------
// Two-stage DSH `ui-sidebar-right` adapter registration
// ---------------------------------------------------------------------------

/**
 * Registers the Apsis right wing (`apsis-context-tab` / `apsis-context`) through DSH
 * `ui-sidebar-right`'s two-stage contract and returns a controller with an idempotent `dispose()`.
 */
export function createRightWingController(
  ctx: RightWingContextLike,
  options: RegisterRightWingOptions = {},
): RightWingControllerHandle {
  const fallbackT = createShellTranslator()
  const resolveT: ResolveWingTranslate =
    options.resolveT ??
    (slotT =>
      slotT
        ? (key, params) => slotT(key, params as Record<string, unknown> | undefined)
        : fallbackT)

  const sidebarRightTabs = resolveSidebarRightTabs(ctx)
  const sidebarRight = resolveSidebarRightService(ctx)
  const storage = resolveDefaultStorage(options.storage)
  const breakpoint = options.autoOpenBreakpoint ?? DEFAULT_WING_AUTO_OPEN_BREAKPOINT

  const getViewportWidth = (): number => {
    if (options.getViewportWidth) return options.getViewportWidth()
    if (options.layoutStore) {
      const appW = options.layoutStore.getState().appWidth
      if (Number.isFinite(appW) && appW > 0) return appW
    }
    if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth)) {
      return window.innerWidth
    }
    return 0
  }

  const getHasManualWidth = (): boolean => {
    if (options.hasManualWidth) return options.hasManualWidth()
    if (options.layoutStore) {
      return options.layoutStore.getState().rightbarWidth !== null
    }
    if (options.storage !== undefined) {
      return readPersistedRightbarWidth(
        options.storage ? { getItem: k => options.storage!.getItem(k), setItem: () => {} } : null,
      ) !== null
    }
    return false
  }

  const getIsFullscreen = (): boolean =>
    Boolean(options.layoutStore?.getState().rightbarFullscreen)

  const getIsFloatingOverlay = (): boolean => {
    if (!options.layoutStore) return false
    const layoutState = options.layoutStore.getState()
    if (layoutState.rightbarFullscreen) return false
    return layoutState.appWidth < breakpoint
  }

  let manualModeOverride: WingCardMode | null = null
  let currentCardMode: WingCardMode = 'docked-wing'
  let hasReportedMode = false
  let disposed = false
  const modeListeners = new Set<() => void>()
  const autoOpenedSessions = new Set<string>()
  const replacedInitialGuideSessions = new Set<string>()
  const unpersistedMountedSessions = new Set<string>()
  const AUTO_OPEN_RETRY_DELAYS_MS = [0, 25, 75, 160, 320] as const
  let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null

  const clearRetryTimer = (): void => {
    if (pendingRetryTimer !== null) {
      clearTimeout(pendingRetryTimer)
      pendingRetryTimer = null
    }
  }

  const emitModeChange = (nextMode: WingCardMode): void => {
    const changed = !hasReportedMode || nextMode !== currentCardMode
    currentCardMode = nextMode
    hasReportedMode = true
    if (!changed) return
    options.onCardModeChange?.(nextMode)
    for (const listener of [...modeListeners]) {
      listener()
    }
  }

  const readActiveTabKind = (): {
    readonly activeTabKind: string | undefined
    readonly openTabKinds: readonly string[]
  } => {
    const activeFromObs = options.activeTabObservable?.getSnapshot()
    const activeFromSvc = sidebarRight?.active?.()
    const activeTab = activeFromObs ?? activeFromSvc

    const mountedSession = sidebarRight?.mounted.getSnapshot()
    let openTabKinds: readonly string[] = []
    if (mountedSession) {
      if (typeof sidebarRight?.tabsIn === 'function') {
        openTabKinds = sidebarRight.tabsIn(mountedSession).map(tab => tab.kind)
      } else if (sidebarRight?.openTabs) {
        openTabKinds = sidebarRight.openTabs
          .getSnapshot()
          .filter(entry => entry.sessionId === mountedSession)
          .map(entry => entry.kind)
      }
    }

    return {
      activeTabKind: activeTab?.kind,
      openTabKinds,
    }
  }

  const syncCardMode = (): WingCardMode => {
    if (disposed) return currentCardMode
    const { activeTabKind, openTabKinds } = readActiveTabKind()

    // Leaving `apsis-context` for a heavy tool clears any floating override so returning later behaves predictably.
    if (activeTabKind && activeTabKind !== APSIS_CONTEXT_TAB_KIND && manualModeOverride === 'floating-card') {
      manualModeOverride = null
    }

    const nextMode = resolveWingCardMode({
      activeTabKind,
      openTabKinds,
      hasManualWidth: getHasManualWidth(),
      manualModeOverride,
      isFullscreen: getIsFullscreen(),
      isFloatingOverlay: getIsFloatingOverlay(),
    })
    emitModeChange(nextMode)
    return nextMode
  }

  const setManualModeOverride = (mode: WingCardMode | null): WingCardMode => {
    manualModeOverride = mode
    return syncCardMode()
  }

  const cardModeStore: InternalCardModeStore = {
    observable: {
      getSnapshot: () => currentCardMode,
      subscribe: listener => {
        modeListeners.add(listener)
        return () => {
          modeListeners.delete(listener)
        }
      },
    },
    get: () => currentCardMode,
    set: mode => {
      emitModeChange(mode)
    },
    toggleManual: () => {
      const next: WingCardMode = currentCardMode === 'docked-wing' ? 'floating-card' : 'docked-wing'
      return setManualModeOverride(next)
    },
    sync: syncCardMode,
  }

  const disposers: Array<() => void> = []

  // Stage 1: Register `apsis-context` tab definition in `ctx.sidebarRightTabs`
  if (sidebarRightTabs) {
    disposers.push(
      sidebarRightTabs.register({
        id: APSIS_CONTEXT_TAB_ID,
        kind: APSIS_CONTEXT_TAB_KIND,
        priority: 'extension',
        title: () => resolveT()('wing.title'),
        guide: [
          {
            id: APSIS_CONTEXT_TAB_KIND,
            order: -10,
            title: () => resolveT()('wing.title'),
            description: () => resolveT()('wing.guideDesc'),
            icon: ApsisContextIcon,
          },
        ],
      }),
    )
  }

  // Stage 2: Register keyed slot `sidebar.right.pane.tab` with key STRICTLY equal to `definition.id`
  const ApsisContextTabSlot = createApsisContextTabSlot({
    ctx,
    resolveT,
    options,
    cardModeStore,
  })

  const ApsisContextTabTitleSlot = (props?: {
    readonly t?: (key: string, params?: Record<string, unknown>) => string
  }): ReactNode => {
    const t = resolveT(props?.t)
    return createElement(
      'span',
      {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 'var(--apsis-space-1)',
          minWidth: 0,
        },
      },
      createElement(ApsisContextIcon, { size: 14 }),
      createElement(
        'span',
        {
          style: {
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        t('wing.title'),
      ),
    )
  }

  const registerKeyedSlot = (): (() => void) =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: APSIS_CONTEXT_TAB_ID,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisContextTabSlot as (props: never) => ReactNode,
    )

  const registerKeyedTitleSlot = (): (() => void) =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: APSIS_CONTEXT_TAB_ID,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisContextTabTitleSlot as (props: never) => ReactNode,
    )

  if (typeof ctx.slots.inject === 'function') {
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', registerKeyedSlot))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', registerKeyedTitleSlot))
  } else {
    disposers.push(registerKeyedSlot())
    disposers.push(registerKeyedTitleSlot())
  }

  // Stage 2b: Replace native DSH Guide body with Apsis crystal-glass launcher (with native Terminal
  // multi-shell picker via `ctx.webTerminals`, yielding cleanly to DSH `GuideBody` if any unknown
  // third-party provider registers `sidebar.right.tab.guide.entry` or `sidebar.right.tab.guide.actions`,
  // while explicitly excluding DSH's built-in `entry-customization` action because the left rail already hosts Workshop).
  const BUILTIN_TERMINAL_GUIDE_PROVIDER_ID = '@deepseek-ai/dsh-client-ui-sidebar-terminal'
  const BUILTIN_DUPLICATE_GUIDE_ACTION_IDS = new Set(['entry-customization'])
  const shouldUseApsisGuide = (): boolean => {
    try {
      const customEntries = ctx.slots.entriesOfSlot?.('sidebar.right.tab.guide.entry') ?? []
      for (const entry of customEntries) {
        const providerKey = entry?.options?.key
        if (providerKey && providerKey !== BUILTIN_TERMINAL_GUIDE_PROVIDER_ID) {
          return false
        }
      }
      const customActions = ctx.slots.entriesOfSlot?.('sidebar.right.tab.guide.actions') ?? []
      for (const entry of customActions) {
        const actionId = entry?.options?.id ?? entry?.id ?? entry?.options?.key
        if (!actionId || !BUILTIN_DUPLICATE_GUIDE_ACTION_IDS.has(actionId)) {
          return false
        }
      }
    } catch {
      // Fall through to Apsis Guide if inspection is unavailable.
    }
    return true
  }

  const resolveWebTerminalsService = ():
    | {
        launchShells?(sessionId: string, signal: AbortSignal): Promise<GuideTerminalLaunchShells>
        selectShell?(path: string): void
      }
    | undefined => {
    if (typeof ctx.get !== 'function') return undefined
    try {
      return ctx.get('webTerminals') as
        | {
            launchShells?(sessionId: string, signal: AbortSignal): Promise<GuideTerminalLaunchShells>
            selectShell?(path: string): void
          }
        | undefined
    } catch {
      return undefined
    }
  }

  const ApsisGuideSlot = (props?: {
    readonly sessionId?: string
    readonly useTabInfo?: () => SidebarRightTabInfoLike | undefined
    readonly t?: (key: string, params?: Record<string, unknown>) => string
  }): ReactNode => {
    const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined
    const t = resolveT(props?.t)
    const activeSessionId = props?.sessionId ?? sidebarRight?.mounted.getSnapshot() ?? ''
    const openKinds = useMemo<ReadonlySet<string>>(() => {
      if (!activeSessionId) return new Set()
      if (typeof sidebarRight?.tabsIn === 'function') {
        try {
          return new Set(sidebarRight.tabsIn(activeSessionId).map(tab => tab.kind))
        } catch {
          return new Set()
        }
      }
      if (sidebarRight?.openTabs) {
        return new Set(
          sidebarRight.openTabs
            .getSnapshot()
            .filter(entry => entry.sessionId === activeSessionId)
            .map(entry => entry.kind),
        )
      }
      return new Set()
    }, [activeSessionId, tabInfo])

    const sessionsListObs = useMemo(() => {
      if (typeof ctx.get !== 'function') return undefined
      try {
        const svc = ctx.get('sessions') as
          | {
              readonly list?: HostObservable<{
                readonly byId?: Readonly<
                  Record<
                    string,
                    | {
                        readonly id?: string
                        readonly blank?: boolean
                        readonly cwd?: string
                        readonly projectionValues?: { readonly agentPreset?: string | null }
                      }
                    | undefined
                  >
                >
              }>
            }
          | undefined
        return svc?.list
      } catch {
        return undefined
      }
    }, [])

    const workspacesListObs = useMemo(() => {
      if (typeof ctx.get !== 'function') return undefined
      try {
        const svc = ctx.get('workspaces') as
          | {
              readonly list?: HostObservable<{
                readonly items?: readonly {
                  readonly workspaceId?: string
                  readonly sessionIds?: readonly string[]
                }[]
              }>
            }
          | undefined
        return svc?.list
      } catch {
        return undefined
      }
    }, [])

    const shortcutsCatalogObs = useMemo(() => {
      if (typeof ctx.get !== 'function') return undefined
      try {
        const svc = ctx.get('shortcuts') as
          | {
              readonly catalog?: HostObservable<
                readonly { readonly id?: string; readonly keys?: readonly string[] }[]
              >
            }
          | undefined
        return svc?.catalog
      } catch {
        return undefined
      }
    }, [])

    const subscribeSessions = useCallback(
      (cb: () => void) =>
        sessionsListObs?.subscribe ? sessionsListObs.subscribe(cb) : () => {},
      [sessionsListObs],
    )
    const getSessionsSnap = useCallback(
      () => sessionsListObs?.getSnapshot?.(),
      [sessionsListObs],
    )
    const sessionsSnap = useSyncExternalStore(subscribeSessions, getSessionsSnap, getSessionsSnap)

    const subscribeWorkspaces = useCallback(
      (cb: () => void) =>
        workspacesListObs?.subscribe ? workspacesListObs.subscribe(cb) : () => {},
      [workspacesListObs],
    )
    const getWorkspacesSnap = useCallback(
      () => workspacesListObs?.getSnapshot?.(),
      [workspacesListObs],
    )
    const workspacesSnap = useSyncExternalStore(
      subscribeWorkspaces,
      getWorkspacesSnap,
      getWorkspacesSnap,
    )

    const subscribeShortcuts = useCallback(
      (cb: () => void) =>
        shortcutsCatalogObs?.subscribe ? shortcutsCatalogObs.subscribe(cb) : () => {},
      [shortcutsCatalogObs],
    )
    const getShortcutsSnap = useCallback(
      () => shortcutsCatalogObs?.getSnapshot?.(),
      [shortcutsCatalogObs],
    )
    const shortcutsCatalog = useSyncExternalStore(
      subscribeShortcuts,
      getShortcutsSnap,
      getShortcutsSnap,
    )

    const guideClients = readApsisClients(ctx)
    const agentsStoreObs = guideClients.agentProfile?.store
    const subscribeAgents = useCallback(
      (cb: () => void) => (agentsStoreObs?.subscribe ? agentsStoreObs.subscribe(cb) : () => {}),
      [agentsStoreObs],
    )
    const getAgentsSnap = useCallback(
      () => agentsStoreObs?.getSnapshot?.() ?? null,
      [agentsStoreObs],
    )
    const agentsSnap = useSyncExternalStore(subscribeAgents, getAgentsSnap, getAgentsSnap)

    const shortcutHints = useMemo<Readonly<Record<string, string>> | undefined>(() => {
      if (!shortcutsCatalog || !Array.isArray(shortcutsCatalog)) return undefined
      const formatShortcutKeys = (keys: readonly string[]): string => {
        if (keys.length === 0) return ''
        // DSH Windows `presentBinding` already includes literal `'+'` tokens (`['Ctrl', '+', 'Alt', '+', 'P']`).
        if (keys.includes('+')) return keys.join(' ')
        // macOS symbol keycaps (`['⌘', 'P']`, `['⌃', '`']`) stay compact without inserting `'+'`.
        if (keys.some(k => /[⌘⌃⌥⇧]/.test(k))) return keys.join(' ')
        return keys.join(' + ')
      }
      const hints: Record<string, string> = {}
      for (const item of shortcutsCatalog) {
        if (!item || !Array.isArray(item.keys) || item.keys.length === 0) continue
        const label = formatShortcutKeys(item.keys)
        if (!label) continue
        if (item.id === 'workspace.files') {
          hints.files = label
        } else if (item.id === 'terminal.new') {
          hints.terminal = label
        }
      }
      return hints
    }, [shortcutsCatalog])

    const hasWorkspace = useMemo<boolean>(() => {
      if (!activeSessionId) return true
      const targetNorm = normalizeApsisSessionId(activeSessionId)
      const byId = sessionsSnap?.byId
      const summary =
        byId?.[activeSessionId] ??
        (byId && targetNorm
          ? Object.values(byId).find(
              entry => entry?.id && normalizeApsisSessionId(entry.id) === targetNorm,
            )
          : undefined)

      let matchedWorkspaceId: string | null = null
      const wsItems = workspacesSnap?.items
      if (Array.isArray(wsItems) && targetNorm) {
        for (const ws of wsItems) {
          if (!ws?.workspaceId || !Array.isArray(ws.sessionIds)) continue
          if (ws.sessionIds.some((sid: string) => normalizeApsisSessionId(sid) === targetNorm)) {
            matchedWorkspaceId = ws.workspaceId
            break
          }
        }
      }

      const resolvedAgent = resolveSessionAgentView({
        sessionId: activeSessionId,
        sessionBlank: summary?.blank,
        presetProjection: summary?.projectionValues?.agentPreset ?? null,
        agentsSnapshot: agentsSnap,
        memorySnapshot: null,
      })
      const modeKind =
        resolvedAgent.modeKind ??
        classifyApsisPresetModeKind(summary?.projectionValues?.agentPreset)

      // When workspaces service is available, follow canonical `isDailyChatSession` directly.
      if (Array.isArray(wsItems)) {
        return !isDailyChatSession({ modeKind, workspaceId: matchedWorkspaceId })
      }
      if (modeKind === 'chat') return false
      if (!summary) return true
      const cwd = typeof summary.cwd === 'string' ? summary.cwd.trim() : ''
      if (!cwd) return false
      return !/(?:^|[\\/])\.apsis-daily-chat(?:[\\/]|$)/i.test(cwd)
    }, [activeSessionId, sessionsSnap, workspacesSnap, agentsSnap])

    const handleOpenKind = useCallback(
      (kind: string) => {
        const actions = tabInfo?.tab?.actions
        if (actions?.openTab) {
          actions.openTab(kind, { replaceTab: true })
          actions.close?.()
          return
        }
        sidebarRight?.openTab(kind)
      },
      [tabInfo],
    )
    const terminalShells = useMemo<GuideTerminalShellsAdapter | undefined>(() => {
      const svc = resolveWebTerminalsService()
      if (!activeSessionId || !svc || typeof svc.launchShells !== 'function') {
        return undefined
      }
      return {
        loadShells: signal => svc.launchShells!(activeSessionId, signal),
        selectShell: path => {
          svc.selectShell?.(path)
        },
        onOpenWithShell: path => {
          const actions = tabInfo?.tab?.actions
          if (actions?.openTab) {
            actions.openTab('terminal', { replaceTab: true, params: { shellPath: path } })
            actions.close?.()
            return
          }
          sidebarRight?.openTab('terminal', { params: { shellPath: path } })
        },
      }
    }, [activeSessionId, tabInfo])

    return createElement(ApsisRightbarGuide, {
      registry: sidebarRightTabs,
      onOpenKind: handleOpenKind,
      hasWorkspace,
      openKinds,
      ...(shortcutHints ? { shortcutHints } : {}),
      ...(terminalShells ? { terminalShells } : {}),
      t,
    })
  }

  const registerGuideSlot = (): (() => void) => {
    const doRegister = (): (() => void) =>
      ctx.slots.register(
        {
          name: 'sidebar.right.tab.guide',
          priority: -10,
          // DSH chain-slot election checks `matched !== null` (`scoped-slots.tsx:1451-1479`),
          // so returning `null` (not `false`) cleanly yields to DSH `GuideBody` when unknown
          // third-party `guide.entry` / `guide.actions` providers exist (`UX4-P2-11`).
          select: () => (shouldUseApsisGuide() ? true : null),
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ApsisGuideSlot as (props: never) => ReactNode,
      )

    if (typeof ctx.slots.subscribe !== 'function') {
      return doRegister()
    }

    // Subscribe to both `guide.entry` and `guide.actions` slot mutations so hot-registering or
    // unloading a third-party provider while Guide is open immediately bumps `sidebar.right.tab.guide`
    // and forces DSH `SlotOutlet` to re-elect (`R2-11`).
    let activeDispose: (() => void) | null = shouldUseApsisGuide() ? doRegister() : null
    const syncRegistration = (): void => {
      const wantApsis = shouldUseApsisGuide()
      if (wantApsis && !activeDispose) {
        activeDispose = doRegister()
      } else if (!wantApsis && activeDispose) {
        const prev = activeDispose
        activeDispose = null
        prev()
      }
    }
    const unsubEntry = ctx.slots.subscribe('sidebar.right.tab.guide.entry', syncRegistration)
    const unsubActions = ctx.slots.subscribe('sidebar.right.tab.guide.actions', syncRegistration)
    return () => {
      unsubEntry()
      unsubActions()
      activeDispose?.()
      activeDispose = null
    }
  }

  if (typeof ctx.slots.inject === 'function') {
    disposers.push(ctx.slots.inject('sidebar.right.tab.guide', registerGuideSlot))
  } else {
    disposers.push(registerGuideSlot())
  }

  // Auto-open `apsis-context` on >=1600px viewports when switching to an unpersisted session
  if (sidebarRight) {
    const attemptAutoOpen = (sessionId: string, attempt: number): void => {
      if (disposed) return
      if (sidebarRight.mounted.getSnapshot() !== sessionId) return

      const openTabsForSession =
        typeof sidebarRight.tabsIn === 'function'
          ? sidebarRight.tabsIn(sessionId)
          : sidebarRight.openTabs
              ?.getSnapshot()
              .filter(entry => entry.sessionId === sessionId)

      const treatAsUnpersisted = unpersistedMountedSessions.has(sessionId)
      const shouldOpen = shouldAutoOpenApsisContext({
        sessionId,
        viewportWidth: getViewportWidth(),
        breakpoint,
        storage: treatAsUnpersisted ? null : storage,
        openTabsForSession,
        alreadyAutoOpened:
          autoOpenedSessions.has(sessionId) || replacedInitialGuideSessions.has(sessionId),
      })
      if (!shouldOpen) return

      try {
        const lonelyGuideId =
          openTabsForSession?.length === 1 && openTabsForSession[0]?.kind === DSH_SIDEBAR_GUIDE_KIND
            ? ('id' in openTabsForSession[0]
                ? openTabsForSession[0].id
                : 'tabId' in openTabsForSession[0]
                  ? openTabsForSession[0].tabId
                  : undefined)
            : undefined
        if (lonelyGuideId) {
          sidebarRight.openTab(APSIS_CONTEXT_TAB_KIND, { replaceTab: lonelyGuideId })
        } else {
          sidebarRight.openTab(APSIS_CONTEXT_TAB_KIND)
        }
        autoOpenedSessions.add(sessionId)
        replacedInitialGuideSessions.add(sessionId)
        unpersistedMountedSessions.delete(sessionId)
        syncCardMode()
      } catch {
        // React seat may not have minted/adopted the session's right-sidebar store yet.
        const maxRetries = Math.min(MAX_AUTO_OPEN_RETRIES, AUTO_OPEN_RETRY_DELAYS_MS.length)
        if (!disposed && attempt < maxRetries) {
          clearRetryTimer()
          const delayMs = AUTO_OPEN_RETRY_DELAYS_MS[attempt] ?? 0
          pendingRetryTimer = setTimeout(() => {
            pendingRetryTimer = null
            attemptAutoOpen(sessionId, attempt + 1)
          }, delayMs)
        }
      }
    }

    const handleMountedChange = (): void => {
      if (disposed) return
      clearRetryTimer()
      const sessionId = sidebarRight.mounted.getSnapshot()
      if (sessionId) {
        // Snapshot persistence BEFORE DSH's seat expands/auto-seeds `'guide'` and writes localStorage.
        if (
          !replacedInitialGuideSessions.has(sessionId) &&
          !autoOpenedSessions.has(sessionId) &&
          !hasPersistedSidebarRightLayout(sessionId, storage)
        ) {
          unpersistedMountedSessions.add(sessionId)
        }
        attemptAutoOpen(sessionId, 0)
      }
      syncCardMode()
    }

    const maybeReplaceInitialEmptyGuide = (): void => {
      if (disposed) return
      const sessionId = sidebarRight.mounted.getSnapshot()
      if (!sessionId || replacedInitialGuideSessions.has(sessionId)) return
      const openTabsForSession =
        typeof sidebarRight.tabsIn === 'function'
          ? sidebarRight.tabsIn(sessionId)
          : sidebarRight.openTabs
              ?.getSnapshot()
              .filter(entry => entry.sessionId === sessionId)
      // Once ANY real tool tab or multi-tab layout is observed for this session, permanently retire
      // initial-guide replacement eligibility so an explicit user-opened `+` Guide is never hijacked (`UX4-P2-10`).
      if (
        openTabsForSession &&
        (openTabsForSession.length > 1 ||
          openTabsForSession.some(tab => tab.kind !== DSH_SIDEBAR_GUIDE_KIND))
      ) {
        replacedInitialGuideSessions.add(sessionId)
        unpersistedMountedSessions.delete(sessionId)
        return
      }
      const expanded =
        typeof sidebarRight.isExpanded === 'function'
          ? sidebarRight.isExpanded()
          : Boolean(options.layoutStore?.getState().rightbarShown)
      if (!expanded) return
      if (!openTabsForSession || openTabsForSession.length !== 1) return
      const soleTab = openTabsForSession[0]
      if (!soleTab || soleTab.kind !== DSH_SIDEBAR_GUIDE_KIND) return
      // Only auto-replace an unpersisted initial guide seed when expanding a fresh session rightbar.
      if (!unpersistedMountedSessions.has(sessionId) && hasPersistedSidebarRightLayout(sessionId, storage)) {
        replacedInitialGuideSessions.add(sessionId)
        return
      }
      replacedInitialGuideSessions.add(sessionId)
      unpersistedMountedSessions.delete(sessionId)
      const lonelyGuideId = 'id' in soleTab ? soleTab.id : soleTab.tabId
      try {
        if (lonelyGuideId) {
          sidebarRight.openTab(APSIS_CONTEXT_TAB_KIND, { replaceTab: lonelyGuideId })
        } else {
          sidebarRight.openTab(APSIS_CONTEXT_TAB_KIND)
        }
      } catch {
        // Ignore transient mount timing
      }
    }

    let pendingTabsSyncMicrotask = false
    const handleTabsChange = (): void => {
      syncCardMode()
      // Eagerly retire initial-guide eligibility the moment any real tool tab or multi-tab layout appears (`UX4-P2-10`).
      const activeSid = sidebarRight.mounted.getSnapshot()
      if (activeSid && !replacedInitialGuideSessions.has(activeSid)) {
        const currentTabs =
          typeof sidebarRight.tabsIn === 'function'
            ? sidebarRight.tabsIn(activeSid)
            : sidebarRight.openTabs?.getSnapshot().filter(entry => entry.sessionId === activeSid)
        if (
          currentTabs &&
          (currentTabs.length > 1 || currentTabs.some(tab => tab.kind !== DSH_SIDEBAR_GUIDE_KIND))
        ) {
          replacedInitialGuideSessions.add(activeSid)
          unpersistedMountedSessions.delete(activeSid)
        }
      }
      if (pendingTabsSyncMicrotask) return
      pendingTabsSyncMicrotask = true
      // Defer `openTab` past DSH `SidebarRightController.adopt` sync so `tabDomain.sync()`
      // finishes committing occurrences before any replacement tab opens (avoids TabDomain re-entrancy).
      queueMicrotask(() => {
        pendingTabsSyncMicrotask = false
        if (disposed) return
        const sessionId = sidebarRight.mounted.getSnapshot()
        if (sessionId && unpersistedMountedSessions.has(sessionId) && !autoOpenedSessions.has(sessionId)) {
          attemptAutoOpen(sessionId, 0)
        }
        maybeReplaceInitialEmptyGuide()
        syncCardMode()
      })
    }

    disposers.push(sidebarRight.mounted.subscribe(handleMountedChange))
    if (sidebarRight.openTabs) {
      disposers.push(sidebarRight.openTabs.subscribe(handleTabsChange))
    }
    if (options.layoutStore) {
      disposers.push(options.layoutStore.state.subscribe(handleTabsChange))
    }

    // Evaluate immediately for the currently mounted session (if any).
    handleMountedChange()
    maybeReplaceInitialEmptyGuide()
  } else if (options.layoutStore) {
    disposers.push(options.layoutStore.state.subscribe(syncCardMode))
  }

  if (options.activeTabObservable) {
    disposers.push(options.activeTabObservable.subscribe(syncCardMode))
  }

  // Ensure initial card mode is evaluated once even when `sidebarRight` was absent.
  if (!hasReportedMode) {
    syncCardMode()
  }

  const closeOpenApsisContextTabs = (): void => {
    const knownSessions = new Set<string>(autoOpenedSessions)
    if (sidebarRight) {
      const mountedSession = sidebarRight.mounted.getSnapshot()
      if (mountedSession) knownSessions.add(mountedSession)
      const closedKeys = new Set<string>()

      const tryCloseTab = (tabSessionId: string | undefined, tabId: string): void => {
        if (tabSessionId) knownSessions.add(tabSessionId)
        const dedupeKey = `${tabSessionId ?? ''}:${tabId}`
        if (closedKeys.has(dedupeKey)) return
        closedKeys.add(dedupeKey)
        try {
          if (tabSessionId && typeof sidebarRight.closeIn === 'function') {
            sidebarRight.closeIn(tabSessionId, tabId)
            return
          }
          if (
            typeof sidebarRight.close === 'function' &&
            (!tabSessionId || tabSessionId === mountedSession)
          ) {
            sidebarRight.close(tabId)
          }
        } catch {
          // Session surface may already be unmounted or non-adopted.
        }
      }

      // 1. Cross-session inventory (`openTabs`)
      const inventory = sidebarRight.openTabs?.getSnapshot() ?? []
      for (const entry of inventory) {
        if (entry.kind === APSIS_CONTEXT_TAB_KIND) {
          tryCloseTab(entry.sessionId, entry.tabId)
        }
      }

      // 2. Mounted session + any sessions we auto-opened (`tabsIn`)
      if (typeof sidebarRight.tabsIn === 'function') {
        const candidateSessions = new Set<string>(autoOpenedSessions)
        if (mountedSession) candidateSessions.add(mountedSession)
        for (const sid of candidateSessions) {
          try {
            for (const tab of sidebarRight.tabsIn(sid)) {
              if (tab.kind === APSIS_CONTEXT_TAB_KIND) {
                tryCloseTab(sid, tab.id)
              }
            }
          } catch {
            // Ignore un-adopted sessions.
          }
        }
      }

      // 3. Active tab fallback (when `openTabs` / `tabsIn` are not exposed by a host)
      try {
        const activeTab = sidebarRight.active?.()
        if (activeTab && activeTab.kind === APSIS_CONTEXT_TAB_KIND) {
          tryCloseTab(mountedSession, activeTab.id)
        }
      } catch {
        // Ignore active tab lookup failure on teardown.
      }
    }

    // 4. Prune cold (non-adopted) persisted layouts so switching back to Native UI leaves zero orphan tabs (`UX4-P2-09`).
    pruneTabKindsFromPersistedSidebarLayouts(
      storage as SidebarLayoutStorageLike | null | undefined,
      [APSIS_CONTEXT_TAB_KIND],
      DSH_SIDEBAR_RIGHT_STORAGE_PREFIX,
      knownSessions,
    )
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      clearRetryTimer()
      // Close any open `apsis-context` tab instances BEFORE unregistering the tab type & slot
      // so hot-switching back to native UI never leaves an unavailable orphan tab.
      try {
        closeOpenApsisContextTabs()
      } catch {
        // Never allow malformed storage or host teardown errors to block slot/tab unregistration (`UX4-P2-09`).
      }
    } finally {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          disposers[i]?.()
        } catch {
          // Isolate individual disposer failures so all remaining registrations clean up.
        }
      }
      disposers.length = 0
      modeListeners.clear()
      autoOpenedSessions.clear()
      replacedInitialGuideSessions.clear()
      unpersistedMountedSessions.clear()
      manualModeOverride = null
    }
  }

  return {
    dispose,
    syncCardMode,
    setManualModeOverride,
    getCardMode: () => currentCardMode,
  }
}

/**
 * Convenience entry returning a single idempotent `dispose()` function for `ctx.effect(...)`
 * wiring inside `ui-shell`, unregistering all tab definitions, keyed slots, and listeners cleanly.
 */
export function registerRightWing(
  ctx: RightWingContextLike,
  options: RegisterRightWingOptions = {},
): () => void {
  const controller = createRightWingController(ctx, options)
  return controller.dispose
}
