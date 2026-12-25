import {
  createElement,
  useCallback,
  useMemo,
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
  normalizeApsisSessionId,
  readApsisClients,
  resolveSessionAgentView,
  type ApsisServiceLookupLike,
} from '../chat/apsis-stores.js'
import { isDailyChatSession } from '../navigation/session-model.js'
import type { ArtifactStore } from '../artifacts/scanner.js'
import type { HostObservable } from '../shell/layout-store.js'
import { registerSessionPanelSections } from './register-session-panel.js'
import {
  ApsisRightbarGuide,
  type GuideTerminalLaunchShells,
  type GuideTerminalShellsAdapter,
  type RightbarGuideEntryItem,
  type RightbarGuideRegistryView,
} from './ApsisRightbarGuide.js'
import {
  pruneTabKindsFromPersistedSidebarLayouts,
  type SidebarLayoutStorageLike,
} from './sidebar-layout-pruner.js'
import {
  resolveChangedFilePathWithCwd,
  type WingChangedFileInput,
  type WingChangedFileItem,
  type WingHostChangesSummaryLike,
  type WingMediaAttachmentItem,
  type WingSessionEventLike,
  type WingSessionRecordLike,
} from './wing-model.js'

/** DSH `ui-sidebar-right` per-session layout persistence prefix. */
export const DSH_SIDEBAR_RIGHT_STORAGE_PREFIX = 'dsh.sidebar-right.v1.'

/** DSH `ui-deliverables` changes-review resource prefix for diff opening. */
const CHANGES_REVIEW_ADDRESS_PREFIX = 'dsh-resource://changes-review/session/'
/** DSH `ui-sidebar-files` / `ui-sidebar-documentpreview` resource prefix for direct file preview opening. */
const FILE_RESOURCE_ADDRESS_PREFIX = 'dsh-resource://file/'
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
  readonly order?: number
  readonly label?: () => string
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

export type ResolveWingTranslate = (
  slotT?: (key: string, params?: Record<string, unknown>) => string,
) => ShellTranslate

export interface RegisterRightWingOptions {
  readonly resolveT?: ResolveWingTranslate
  readonly storage?: SidebarLayoutStorageLike | null
  /** Optional jump handler to open the active partner's Memory page directly. */
  readonly onOpenPartnerMemory?: (agentId?: string) => void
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
  /** Optional override callbacks for diff / handoff navigation. */
  readonly onOpenFileDiff?: (file: WingChangedFileItem, sessionId: string) => void
  readonly onSelectSession?: (targetSessionId: string) => void
  /** Optional shared ArtifactStore + canvas opener for the session panel. */
  readonly artifactStore?: ArtifactStore
  readonly onOpenArtifact?: (sessionId: string, artifactId: string) => void
}

export interface RightWingControllerHandle {
  readonly dispose: () => void
}

function resolveDefaultStorage(
  provided?: SidebarLayoutStorageLike | null,
): SidebarLayoutStorageLike | null {
  if (provided !== undefined) return provided
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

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

function openFile(
  sidebar: SidebarRightServiceLike | undefined,
  sessionId: string,
  path: string,
  diff?: WingChangedFileItem,
): void {
  if (!sidebar) return
  if (sidebar.openResource) {
    if (diff?.seq !== undefined && diff.turn !== undefined &&
        diff.sourceKind !== 'presented' && diff.sourceKind !== 'produced') {
      try {
        const address = `${CHANGES_REVIEW_ADDRESS_PREFIX}${encodeURIComponent(sessionId)}/${diff.seq}/${diff.turn}`
        sidebar.openResource(address, diff.fileIndex === undefined ? undefined : { params: { index: diff.fileIndex } })
        return
      } catch {
        // No diff provider. A file viewer may still be available.
      }
    }
    const openTargetPath = diff?.cwd ? resolveChangedFilePathWithCwd(path, diff.cwd) : path
    const address = buildSessionFileAddress(sessionId, openTargetPath)
    if (address) {
      try {
        sidebar.openResource(address)
        return
      } catch {
        // Fall through to the file explorer.
      }
    }
  }
  sidebar.openTab('files')
}

// A previous version may already have been adopted by DockKit before this plugin loads.
// Take a snapshot first: closing a tab can synchronously publish a new inventory.
function retireContextTabs(
  sidebar: SidebarRightServiceLike | undefined,
  storage: SidebarLayoutStorageLike | null,
): void {
  const knownSessions = new Set<string>()
  if (sidebar) {
    // One provider may already be offline during teardown. Keep the other views
    // independent so a missing active pane cannot strand tabs from the inventory.
    const read = <T>(query: () => T): T | undefined => {
      try { return query() } catch { return undefined }
    }
    const mounted = read(() => sidebar.mounted.getSnapshot())
    const obsolete = new Map<string | undefined, Set<string>>()
    const collect = (sessionId: string | undefined, kind: string, id: string) => {
      if (sessionId) knownSessions.add(sessionId)
      if (kind !== 'apsis-context') return
      const ids = obsolete.get(sessionId) ?? new Set<string>()
      ids.add(id)
      obsolete.set(sessionId, ids)
    }
    for (const entry of read(() => sidebar.openTabs?.getSnapshot()) ?? []) {
      collect(entry.sessionId, entry.kind, entry.tabId)
    }
    if (mounted) {
      knownSessions.add(mounted)
      for (const tab of read(() => sidebar.tabsIn?.(mounted)) ?? []) collect(mounted, tab.kind, tab.id)
    }
    const active = read(() => sidebar.active?.())
    if (active) collect(mounted, active.kind, active.id)
    for (const [sessionId, ids] of obsolete) {
      for (const id of ids) {
        try {
          if (sessionId && sidebar.closeIn) sidebar.closeIn(sessionId, id)
          else if (sessionId === mounted) sidebar.close?.(id)
        } catch {
          // A surface can disappear during hot-disable.
        }
      }
    }
  }
  pruneTabKindsFromPersistedSidebarLayouts(storage, ['apsis-context'], DSH_SIDEBAR_RIGHT_STORAGE_PREFIX, knownSessions)
}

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
  retireContextTabs(sidebarRight, storage)
  const disposers: Array<() => void> = []
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const off of disposers.reverse()) {
      try {
        off()
      } catch {
        // One unavailable provider must not leave the others registered.
      }
    }
    disposers.length = 0
    retireContextTabs(sidebarRight, storage)
  }

  // Replace native DSH Guide body with Apsis crystal-glass launcher (with native Terminal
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

  try {
    disposers.push(ctx.slots.inject
      ? ctx.slots.inject('sidebar.right.tab.guide', registerGuideSlot)
      : registerGuideSlot())
    disposers.push(registerSessionPanelSections(ctx, options, resolveT, {
      openFile: (sessionId, path, diff) => {
        if (diff && options.onOpenFileDiff) options.onOpenFileDiff(diff, sessionId)
        else openFile(sidebarRight, sessionId, path, diff)
      },
      openArtifact: (sessionId, item) => {
        if (options.onOpenArtifact) return options.onOpenArtifact(sessionId, item.id)
        options.artifactStore?.selectArtifact(sessionId, {
          artifactId: item.id,
          fingerprint: item.fingerprint,
          groupKey: item.groupKey,
        })
        sidebarRight?.openTab('apsis-artifact')
      },
      selectSession: options.onSelectSession ?? (id => selectHostSession(ctx, id)),
    }))
  } catch (error) {
    dispose()
    throw error
  }
  return { dispose }
}

export function registerRightWing(
  ctx: RightWingContextLike,
  options: RegisterRightWingOptions = {},
): () => void {
  const controller = createRightWingController(ctx, options)
  return controller.dispose
}
