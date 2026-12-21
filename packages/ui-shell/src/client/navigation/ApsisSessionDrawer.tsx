import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  normalizeApsisSessionId,
  type ApsisAgentProfileSnapshotLike,
  type ApsisBtwSnapshotLike,
  type ApsisDeleteSessionPreviewLike,
  type ApsisDeleteSessionResultLike,
  type ApsisMemorySnapshotLike,
} from '../chat/apsis-stores.js'
import {
  filterSessions,
  formatSessionActivityTime,
  formatSessionFullTimestamp,
  groupSessions,
  resolveSessionAgentId,
  type NavigationSessionItem,
  type SessionGroupMode,
  type SessionTimeBucket,
} from './session-model.js'
import {
  ApsisArchivedSessionModal,
  type ArchivedSessionHistoryPage,
} from './ApsisArchivedSessionModal.js'
import {
  ApsisSessionDeleteModal,
  type SessionDeleteModalState,
} from './ApsisSessionActionModals.js'
import css from './ApsisSessionDrawer.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

const MENU_VIEWPORT_MARGIN_PX = 8
const MENU_ESTIMATED_WIDTH_PX = 184
const MENU_ESTIMATED_HEIGHT_PX = 240
const LIVE_TIME_REFRESH_MS = 60_000

export type SessionDrawerScope = 'character' | 'lounge' | 'all'

export interface ApsisSessionDrawerProps {
  /** All available single-chat sessions (unfiltered; drawer filters by scope & `[H24]` fuzzy query). */
  readonly sessions: readonly NavigationSessionItem[]
  /** Dedicated Lounge group-chat rooms rendered when `scope === 'lounge'` (kept strictly separate from 1v1 sessions). */
  readonly loungeSessions?: readonly NavigationSessionItem[]
  /** Active foreground Lounge room ID when `scope === 'lounge'`. */
  readonly activeLoungeRoomId?: string | null
  /** Normalized Lounge room IDs currently holding non-empty unsent drafts. */
  readonly loungeDraftSessionIds?: ReadonlySet<string>
  /** Active foreground session ID (highlighted & protected against blind deletion). */
  readonly activeSessionId?: string | null
  /** Currently focused character ID (used when `scope === 'character'`). */
  readonly activeCharacterId?: string | null
  /** Display name of the currently focused character (neutral fallback used if omitted). */
  readonly activeCharacterName?: string | null
  /** Controlled scope (`'character' | 'lounge' | 'all'`); uncontrolled if omitted. */
  readonly scope?: SessionDrawerScope
  readonly defaultScope?: SessionDrawerScope
  readonly onScopeChange?: (scope: SessionDrawerScope) => void
  /** Deprecated compatibility prop; drawer now groups strictly by workspace & Daily Chat by default. */
  readonly groupMode?: SessionGroupMode
  readonly defaultGroupMode?: SessionGroupMode
  readonly onGroupModeChange?: (mode: SessionGroupMode) => void
  /** Whether the drawer is pinned full-height in flow. */
  readonly pinned?: boolean
  readonly onTogglePin?: (nextPinned: boolean) => void
  /** Incrementing sequence signal (e.g. from Ctrl+K) to focus and select the drawer search input. */
  readonly searchFocusSeq?: number
  /** Callback to close the floating drawer when pressing Esc on an empty search box. */
  readonly onRequestCloseFloatingDrawer?: () => void
  /** Opens the shared high-risk workspace deletion confirmation modal for a real project workspace. */
  readonly onRequestDeleteWorkspace?: (workspaceId: string) => void
  readonly onNewSession?: (agentId?: string | null) => void
  readonly onSelectSession?: (sessionId: string) => void
  readonly onNewLoungeRoom?: () => void
  readonly onSelectLoungeRoom?: (sessionId: string) => void
  readonly onRenameLoungeRoom?: (sessionId: string, nextTitle: string) => void | Promise<void>
  readonly onArchiveLoungeRoom?: (sessionId: string) => void | Promise<void>
  readonly onUnarchiveLoungeRoom?: (sessionId: string) => void | Promise<void>
  readonly onRestoreAndOpenLoungeRoom?: (sessionId: string) => void | Promise<void>
  readonly onDeleteLoungeRoom?: (sessionId: string) => Promise<void>
  /** Optional hover callback for cross-highlighting sessions in Star Atlas 3D view. */
  readonly onHoverSession?: (sessionId: string | null) => void
  readonly onRenameSession?: (sessionId: string, nextTitle: string) => void | Promise<void>
  readonly onTogglePinSession?: (sessionId: string, pinned: boolean) => void | Promise<void>
  readonly onForkSession?: (sessionId: string) => void | Promise<void>
  readonly onHandoffToTask?: (sessionId: string) => void | Promise<void>
  readonly onArchiveSession?: (sessionId: string) => void | Promise<void>
  readonly onUnarchiveSession?: (sessionId: string) => void | Promise<void>
  readonly onRestoreAndOpenSession?: (sessionId: string) => void | Promise<void>
  readonly loadArchivedHistory?: (
    sessionId: string,
    options?: { readonly beforeSeq?: number },
  ) => Promise<ArchivedSessionHistoryPage>
  /** Required preview hook invoked BEFORE any cascade deletion confirmation. */
  readonly previewDeleteSession?: (
    sessionId: string,
    agentId?: string,
  ) => Promise<ApsisDeleteSessionPreviewLike>
  /** Destructive cascade delete callback invoked ONLY after explicit preview confirmation. */
  readonly deleteSession?: (
    sessionId: string,
    options?: {
      readonly agentId?: string
      readonly forbidLive?: boolean
      readonly activeSessionId?: string
    },
  ) => Promise<ApsisDeleteSessionResultLike | void>
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly btwSnapshot?: ApsisBtwSnapshotLike | null
  /** Normalized session IDs currently holding non-empty unsent drafts (`W-10`). */
  readonly draftSessionIds?: ReadonlySet<string>
  /** Current clock epoch in ms for deterministic time bucketing (`today / yesterday / earlier`). */
  readonly nowMs?: number
  /** Portal delete confirmation dialog & context menu to `document.body` (default `true`). */
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

interface RowMenuState {
  readonly sessionId: string
  readonly archived: boolean
  readonly anchorX: number
  readonly anchorY: number
  readonly alignEnd: boolean
  readonly triggerEl: HTMLButtonElement | null
}

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

function timeBucketLocaleKey(bucket: SessionTimeBucket) {
  switch (bucket) {
    case 'today':
      return 'drawer.time.today' as const
    case 'yesterday':
      return 'drawer.time.yesterday' as const
    case 'earlier':
      return 'drawer.time.earlier' as const
  }
}

const PLUS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
)

const PIN_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1V4H8v1a1 1 0 0 1 1 1z" />
  </svg>
)

const PIN_SMALL_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1V4H8v1a1 1 0 0 1 1 1z" />
  </svg>
)

const MORE_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
  </svg>
)

const SEARCH_ICON = (
  <svg viewBox="0 0 24 24" className={css.searchIconSvg} aria-hidden="true">
    <circle cx="11" cy="11" r="7" />
    <path d="M21 21l-4.35-4.35" />
  </svg>
)

const RENAME_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
)

const DRAFT_PENCIL_ICON = (
  <svg viewBox="0 0 24 24" className={css.draftIconSvg} aria-hidden="true">
    <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
  </svg>
)

const FORK_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <circle cx="6" cy="6" r="2.5" />
    <circle cx="18" cy="6" r="2.5" />
    <circle cx="12" cy="18" r="2.5" />
    <path d="M6 8.5v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2M12 13.5v2" />
  </svg>
)

const HANDOFF_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M7 17 17 7M9 7h8v8" />
  </svg>
)

const ARCHIVE_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <rect x="3" y="4" width="18" height="4" rx="1" />
    <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
  </svg>
)

const UNARCHIVE_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <rect x="3" y="4" width="18" height="4" rx="1" />
    <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
    <path d="M12 16v-5M9.5 13.5 12 11l2.5 2.5" />
  </svg>
)

const INSPECT_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
    <circle cx="12" cy="12" r="2.5" />
  </svg>
)

const CHEVRON_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="m9 6 6 6-6 6" />
  </svg>
)

const DELETE_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6" />
  </svg>
)

const CHECK_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M5 13l4 4L19 7" />
  </svg>
)

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" className={css.actIconSvg} aria-hidden="true">
    <path d="M18 6 6 18M6 6l12 12" />
  </svg>
)

function clampMenuCoords(
  anchorX: number,
  anchorY: number,
  alignEnd: boolean,
  menuW: number,
  menuH: number,
): { readonly left: number; readonly top: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1360
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 860
  const rawLeft = alignEnd ? anchorX - menuW : anchorX
  const maxLeft = Math.max(MENU_VIEWPORT_MARGIN_PX, vw - menuW - MENU_VIEWPORT_MARGIN_PX)
  const left = Math.min(Math.max(MENU_VIEWPORT_MARGIN_PX, rawLeft), maxLeft)
  const rawTop =
    anchorY + menuH + MENU_VIEWPORT_MARGIN_PX > vh
      ? Math.max(MENU_VIEWPORT_MARGIN_PX, anchorY - menuH - 4)
      : anchorY
  const maxTop = Math.max(MENU_VIEWPORT_MARGIN_PX, vh - menuH - MENU_VIEWPORT_MARGIN_PX)
  const top = Math.min(Math.max(MENU_VIEWPORT_MARGIN_PX, rawTop), maxTop)
  return { left, top }
}

/**
 * v0.3 Fit-content sliding / full-height pinnable session drawer with `[H24]` fuzzy search,
 * character / overview scope toggle, time / workspace grouping, quiet last-active timestamps,
 * unified `⋯` & right-click context menu, inline rename, pin, fork, handoff-to-task, archive,
 * and preview-gated cascade deletion.
 */
export function ApsisSessionDrawer({
  sessions,
  loungeSessions,
  activeLoungeRoomId = null,
  loungeDraftSessionIds,
  activeSessionId = null,
  activeCharacterId = null,
  activeCharacterName = null,
  scope: controlledScope,
  defaultScope = 'character',
  onScopeChange,
  groupMode: controlledGroupMode,
  defaultGroupMode = 'workspace',
  onGroupModeChange: _onGroupModeChange,
  pinned = false,
  onTogglePin,
  searchFocusSeq = 0,
  onRequestCloseFloatingDrawer,
  onRequestDeleteWorkspace,
  onNewSession,
  onSelectSession,
  onNewLoungeRoom,
  onSelectLoungeRoom,
  onRenameLoungeRoom,
  onArchiveLoungeRoom,
  onUnarchiveLoungeRoom,
  onRestoreAndOpenLoungeRoom,
  onDeleteLoungeRoom,
  onHoverSession,
  onRenameSession,
  onTogglePinSession,
  onForkSession,
  onHandoffToTask,
  onArchiveSession,
  onUnarchiveSession,
  onRestoreAndOpenSession,
  loadArchivedHistory,
  previewDeleteSession,
  deleteSession,
  memorySnapshot,
  agentsSnapshot,
  btwSnapshot,
  draftSessionIds,
  nowMs,
  portalDialog = true,
  t: providedT,
  className,
}: ApsisSessionDrawerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const rootRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now())
  useEffect(() => {
    if (nowMs !== undefined) return
    const timer = setInterval(() => {
      setLiveNowMs(Date.now())
    }, LIVE_TIME_REFRESH_MS)
    return () => {
      clearInterval(timer)
    }
  }, [nowMs])
  const effectiveNowMs = nowMs ?? liveNowMs

  const [uncontrolledScope, setUncontrolledScope] = useState<SessionDrawerScope>(
    activeCharacterId ? defaultScope : 'all',
  )
  const [query, setQuery] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [blockedNotice, setBlockedNotice] = useState<{
    readonly reason: 'active' | 'live'
    readonly message: string
  } | null>(null)
  const [deleteModal, setDeleteModal] = useState<SessionDeleteModalState | null>(null)
  const deleteRequestSeqRef = useRef(0)
  const [archivedExpanded, setArchivedExpanded] = useState(false)
  const [inspectedArchivedId, setInspectedArchivedId] = useState<string | null>(null)
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null)
  const [menuCoords, setMenuCoords] = useState<{ readonly left: number; readonly top: number } | null>(
    null,
  )

  const effectiveScope: SessionDrawerScope =
    controlledScope ?? (activeCharacterId ? uncontrolledScope : 'all')
  const isLoungeScope = effectiveScope === 'lounge'
  const effectiveGroupMode: SessionGroupMode = isLoungeScope
    ? 'time'
    : (controlledGroupMode ?? defaultGroupMode)
  const sourceSessions = isLoungeScope ? (loungeSessions ?? []) : sessions
  const effectiveDraftIds = isLoungeScope
    ? (loungeDraftSessionIds ?? draftSessionIds)
    : draftSessionIds
  const effectiveSelectSession = isLoungeScope
    ? (onSelectLoungeRoom ?? onSelectSession)
    : onSelectSession
  const effectiveRenameSession = isLoungeScope ? onRenameLoungeRoom : onRenameSession
  const effectiveArchiveSession = isLoungeScope
    ? (onArchiveLoungeRoom ?? onArchiveSession)
    : onArchiveSession
  const effectiveUnarchiveSession = isLoungeScope
    ? (onUnarchiveLoungeRoom ?? onUnarchiveSession)
    : onUnarchiveSession
  const effectiveRestoreAndOpenSession = isLoungeScope
    ? (onRestoreAndOpenLoungeRoom ?? onRestoreAndOpenSession)
    : onRestoreAndOpenSession

  const setScope = useCallback(
    (next: SessionDrawerScope) => {
      if (controlledScope === undefined) setUncontrolledScope(next)
      onScopeChange?.(next)
    },
    [controlledScope, onScopeChange],
  )

  const lastHandledFocusSeqRef = useRef(searchFocusSeq)
  useEffect(() => {
    if (searchFocusSeq <= 0 || searchFocusSeq === lastHandledFocusSeqRef.current) return
    lastHandledFocusSeqRef.current = searchFocusSeq
    const input = searchInputRef.current
    if (!input) return
    const focusAndSelect = (): void => {
      input.focus()
      if (typeof input.select === 'function') {
        input.select()
      }
    }
    focusAndSelect()
    let rafId: number | null = null
    if (
      typeof document !== 'undefined' &&
      document.activeElement !== input &&
      typeof requestAnimationFrame === 'function'
    ) {
      rafId = requestAnimationFrame(() => {
        rafId = null
        focusAndSelect()
      })
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [searchFocusSeq])

  useEffect(() => {
    if (renamingId !== null) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [renamingId])

  const closeRowMenu = useCallback((restoreFocus = false) => {
    setRowMenu(prev => {
      if (restoreFocus && prev?.triggerEl && typeof prev.triggerEl.focus === 'function') {
        prev.triggerEl.focus()
      }
      return null
    })
    setMenuCoords(null)
  }, [])

  const openMenuForSession = useCallback(
    (
      session: NavigationSessionItem,
      anchorX: number,
      anchorY: number,
      alignEnd: boolean,
      triggerEl: HTMLButtonElement | null,
    ) => {
      setRowMenu({
        sessionId: session.id,
        archived: Boolean(session.archived),
        anchorX,
        anchorY,
        alignEnd,
        triggerEl,
      })
      setMenuCoords(
        clampMenuCoords(
          anchorX,
          anchorY,
          alignEnd,
          MENU_ESTIMATED_WIDTH_PX,
          MENU_ESTIMATED_HEIGHT_PX,
        ),
      )
    },
    [],
  )

  const handleToggleRowMenuButton = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, session: NavigationSessionItem) => {
      event.stopPropagation()
      if (rowMenu && rowMenu.sessionId === session.id && rowMenu.triggerEl === event.currentTarget) {
        closeRowMenu(false)
        return
      }
      const btn = event.currentTarget
      const rect =
        typeof btn.getBoundingClientRect === 'function'
          ? btn.getBoundingClientRect()
          : { right: 260, bottom: 120 }
      openMenuForSession(session, rect.right, rect.bottom + 4, true, btn)
    },
    [rowMenu, closeRowMenu, openMenuForSession],
  )

  const handleRowContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, session: NavigationSessionItem) => {
      if (renamingId === session.id) return
      event.preventDefault()
      event.stopPropagation()
      const x = typeof event.clientX === 'number' ? event.clientX : 180
      const y = typeof event.clientY === 'number' ? event.clientY : 120
      openMenuForSession(session, x, y, false, null)
    },
    [renamingId, openMenuForSession],
  )

  // Refine exact clamped coordinates once the menu DOM has measured dimensions.
  useIsomorphicLayoutEffect(() => {
    if (!rowMenu || !menuRef.current) return
    const el = menuRef.current
    const rect =
      typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect()
        : { width: MENU_ESTIMATED_WIDTH_PX, height: MENU_ESTIMATED_HEIGHT_PX }
    const measuredW = rect.width > 0 ? rect.width : MENU_ESTIMATED_WIDTH_PX
    const measuredH = rect.height > 0 ? rect.height : MENU_ESTIMATED_HEIGHT_PX
    const clamped = clampMenuCoords(
      rowMenu.anchorX,
      rowMenu.anchorY,
      rowMenu.alignEnd,
      measuredW,
      measuredH,
    )
    setMenuCoords(prev =>
      prev && prev.left === clamped.left && prev.top === clamped.top ? prev : clamped,
    )
  }, [rowMenu])

  // Dismiss row menu on outside click, Escape, window resize, or list scroll.
  useEffect(() => {
    if (!rowMenu || typeof document === 'undefined') return
    const onOutsidePress = (event: Event): void => {
      const target = event.target as Node | null
      if (!target) return
      if (menuRef.current?.contains(target)) return
      if (rowMenu.triggerEl?.contains(target)) return
      closeRowMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRowMenu(true)
        return
      }
      if (!menuRef.current) return
      if (
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      const items = Array.from(
        menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
      )
      if (items.length === 0) return
      event.preventDefault()
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)
      let nextIdx = 0
      if (event.key === 'ArrowDown') {
        nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length
      } else if (event.key === 'ArrowUp') {
        nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1
      } else if (event.key === 'Home') {
        nextIdx = 0
      } else {
        nextIdx = items.length - 1
      }
      items[nextIdx]?.focus()
    }
    const onDismissViewport = (): void => {
      closeRowMenu(false)
    }
    const listEl = listRef.current
    document.addEventListener('pointerdown', onOutsidePress, true)
    document.addEventListener('mousedown', onOutsidePress, true)
    document.addEventListener('keydown', onKeyDown)
    window?.addEventListener?.('resize', onDismissViewport)
    listEl?.addEventListener('scroll', onDismissViewport, { passive: true })
    return () => {
      document.removeEventListener('pointerdown', onOutsidePress, true)
      document.removeEventListener('mousedown', onOutsidePress, true)
      document.removeEventListener('keydown', onKeyDown)
      window?.removeEventListener?.('resize', onDismissViewport)
      listEl?.removeEventListener('scroll', onDismissViewport)
    }
  }, [rowMenu, closeRowMenu])

  const normalizedActiveId = normalizeApsisSessionId(
    isLoungeScope ? activeLoungeRoomId : activeSessionId,
  )

  const filterScopeKind: 'character' | 'lounge' | 'all' = isLoungeScope
    ? 'lounge'
    : effectiveScope === 'character' && activeCharacterId
      ? 'character'
      : 'all'
  const filterScope =
    filterScopeKind === 'character' && activeCharacterId ? activeCharacterId : 'all'

  const filteredSessions = useMemo(
    () =>
      filterSessions(sourceSessions, {
        scope: filterScope,
        scopeKind: filterScopeKind,
        query,
        archivedMode: 'exclude',
        excludeBlank: !isLoungeScope,
        memorySnapshot,
        agentsSnapshot,
        btwSnapshot,
      }),
    [
      sourceSessions,
      filterScope,
      filterScopeKind,
      query,
      isLoungeScope,
      memorySnapshot,
      agentsSnapshot,
      btwSnapshot,
    ],
  )

  const archivedSessions = useMemo(
    () =>
      filterSessions(sourceSessions, {
        scope: filterScope,
        scopeKind: filterScopeKind,
        query,
        archivedMode: 'only',
        excludeBlank: !isLoungeScope,
        memorySnapshot,
        agentsSnapshot,
        btwSnapshot,
      }),
    [
      sourceSessions,
      filterScope,
      filterScopeKind,
      query,
      isLoungeScope,
      memorySnapshot,
      agentsSnapshot,
      btwSnapshot,
    ],
  )

  const menuSession = useMemo(() => {
    if (!rowMenu) return null
    return sourceSessions.find(s => s.id === rowMenu.sessionId) ?? null
  }, [sourceSessions, rowMenu])

  useEffect(() => {
    if (rowMenu !== null && menuSession === null) {
      closeRowMenu(false)
    }
  }, [rowMenu, menuSession, closeRowMenu])

  const inspectedArchivedSession = useMemo(() => {
    if (!inspectedArchivedId) return null
    return (
      sourceSessions.find(s => s.id === inspectedArchivedId && Boolean(s.archived)) ?? null
    )
  }, [sourceSessions, inspectedArchivedId])

  useEffect(() => {
    if (inspectedArchivedId !== null && inspectedArchivedSession === null) {
      setInspectedArchivedId(null)
    }
  }, [inspectedArchivedId, inspectedArchivedSession])

  const effectiveArchivedExpanded =
    archivedExpanded || (query.trim().length > 0 && archivedSessions.length > 0)

  const groups = useMemo(
    () =>
      groupSessions(filteredSessions, effectiveGroupMode, {
        nowMs: effectiveNowMs,
        unassignedLabel: t('drawer.workspace.dailyChat'),
        dailyChatLabel: t('drawer.workspace.dailyChat'),
      }),
    [filteredSessions, effectiveGroupMode, effectiveNowMs, t],
  )

  const handleSearchKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      // Never intercept IME composition confirmation (e.g. Chinese/Japanese Enter/Escape/Arrows).
      const nativeEvt = event.nativeEvent as { readonly isComposing?: boolean; readonly keyCode?: number } | undefined
      if (
        nativeEvt?.isComposing ||
        nativeEvt?.keyCode === 229 ||
        event.keyCode === 229 ||
        event.key === 'Process'
      ) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (query.length > 0) {
          setQuery('')
        } else {
          event.currentTarget.blur()
          if (!pinned) {
            onRequestCloseFloatingDrawer?.()
          }
        }
        return
      }
      if (event.key === 'ArrowDown') {
        const firstTrigger = listRef.current?.querySelector<HTMLButtonElement>(
          '[data-apsis-session-row] button[data-apsis-row-trigger="true"]',
        )
        if (firstTrigger) {
          event.preventDefault()
          firstTrigger.focus()
        }
        return
      }
      if (event.key === 'Enter' && query.trim().length > 0) {
        const topSession = groups[0]?.sessions[0] ?? filteredSessions[0]
        if (topSession) {
          event.preventDefault()
          effectiveSelectSession?.(topSession.id)
          return
        }
        const topArchived = archivedSessions[0]
        if (topArchived) {
          event.preventDefault()
          if (topArchived.isGroup) {
            if (effectiveRestoreAndOpenSession) {
              void effectiveRestoreAndOpenSession(topArchived.id)
            } else {
              effectiveSelectSession?.(topArchived.id)
            }
          } else {
            setInspectedArchivedId(topArchived.id)
          }
        }
      }
    },
    [
      query,
      pinned,
      onRequestCloseFloatingDrawer,
      groups,
      filteredSessions,
      archivedSessions,
      effectiveSelectSession,
      effectiveRestoreAndOpenSession,
    ],
  )

  const handleListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const target = event.target as HTMLElement | null
      if (!target || target.tagName === 'INPUT') return
      const triggers = Array.from(
        listRef.current?.querySelectorAll<HTMLButtonElement>(
          '[data-apsis-session-row] button[data-apsis-row-trigger="true"]',
        ) ?? [],
      )
      if (triggers.length === 0) return
      const idx = triggers.indexOf(target as HTMLButtonElement)
      if (idx < 0) return
      event.preventDefault()
      if (event.key === 'ArrowDown') {
        triggers[Math.min(triggers.length - 1, idx + 1)]?.focus()
      } else if (idx === 0) {
        searchInputRef.current?.focus()
      } else {
        triggers[idx - 1]?.focus()
      }
    },
    [],
  )

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of [...sessions, ...(loungeSessions ?? [])]) {
      const label = s.title?.trim() || t('drawer.untitled')
      map.set(s.id, label)
      map.set(normalizeApsisSessionId(s.id), label)
    }
    return map
  }, [sessions, loungeSessions, t])

  const startRename = useCallback((session: NavigationSessionItem) => {
    setBlockedNotice(null)
    setRenamingId(session.id)
    setRenameDraft(session.title?.trim() ?? '')
  }, [])

  const cancelRename = useCallback(() => {
    setRenamingId(null)
    setRenameDraft('')
  }, [])

  const commitRename = useCallback(
    (sessionId: string) => {
      const trimmed = renameDraft.trim()
      if (!trimmed) {
        setRenamingId(null)
        setRenameDraft('')
        return
      }
      if (!effectiveRenameSession) {
        setRenamingId(null)
        setRenameDraft('')
        return
      }
      setBlockedNotice(null)
      setRenamingId(null)
      setRenameDraft('')
      void Promise.resolve(effectiveRenameSession(sessionId, trimmed)).catch(err => {
        setRenamingId(sessionId)
        setRenameDraft(trimmed)
        setBlockedNotice({
          reason: 'active',
          message:
            err instanceof Error && err.message.trim()
              ? err.message
              : t('drawer.action.rename'),
        })
      })
    },
    [renameDraft, effectiveRenameSession, t],
  )

  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>, sessionId: string) => {
      // P2-05: Respect IME composition so confirming CJK candidates never submits or cancels rename.
      const nativeEvt = event.nativeEvent as
        | { readonly isComposing?: boolean; readonly keyCode?: number }
        | undefined
      if (
        nativeEvt?.isComposing ||
        nativeEvt?.keyCode === 229 ||
        event.keyCode === 229 ||
        event.key === 'Process'
      ) {
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        commitRename(sessionId)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancelRename()
      }
    },
    [commitRename, cancelRename],
  )

  const requestDelete = useCallback(
    (session: NavigationSessionItem) => {
      if (session.running) {
        setBlockedNotice({
          reason: 'live',
          message: t('drawer.delete.liveWarning'),
        })
        return
      }

      setBlockedNotice(null)
      const reqSeq = ++deleteRequestSeqRef.current

      if (session.isGroup) {
        setDeleteModal({
          session,
          agentId: undefined,
          phase: 'ready',
          preview: {
            sessionId: session.id,
            agentId: '',
            cascadedSessionIds: [],
            affectedAgentIds: [],
            isLive: Boolean(session.running),
          },
          errorMessage: null,
        })
        return
      }

      const ownerAgentId =
        resolveSessionAgentId(session, memorySnapshot, agentsSnapshot) ?? undefined

      if (typeof previewDeleteSession !== 'function') {
        setDeleteModal({
          session,
          agentId: ownerAgentId,
          phase: 'ready',
          preview: {
            sessionId: session.id,
            agentId: ownerAgentId ?? '',
            cascadedSessionIds: [],
            affectedAgentIds: ownerAgentId ? [ownerAgentId] : [],
            isLive: Boolean(session.running),
          },
          errorMessage: null,
        })
        return
      }

      setDeleteModal({
        session,
        agentId: ownerAgentId,
        phase: 'loading',
        preview: null,
        errorMessage: null,
      })

      void previewDeleteSession(session.id, ownerAgentId).then(
        preview => {
          if (deleteRequestSeqRef.current !== reqSeq) return
          setDeleteModal(prev =>
            prev
              ? {
                  ...prev,
                  phase: 'ready',
                  preview,
                  errorMessage: null,
                }
              : null,
          )
        },
        () => {
          if (deleteRequestSeqRef.current !== reqSeq) return
          setDeleteModal(prev =>
            prev
              ? {
                  ...prev,
                  phase: 'error',
                  preview: null,
                  errorMessage: t('drawer.delete.failed'),
                }
              : null,
          )
        },
      )
    },
    [memorySnapshot, agentsSnapshot, previewDeleteSession, t],
  )

  // P1-05: Re-read live running status while delete confirmation modal is open so a room that
  // became busy mid-confirmation immediately blocks deletion and reflects live state in the modal.
  const effectiveDeleteModal = useMemo<SessionDeleteModalState | null>(() => {
    if (!deleteModal) return null
    const targetNorm = normalizeApsisSessionId(deleteModal.session.id)
    const liveMatch = [...sessions, ...(loungeSessions ?? [])].find(
      s => s.id === deleteModal.session.id || normalizeApsisSessionId(s.id) === targetNorm,
    )
    if (!liveMatch || !deleteModal.preview) return deleteModal
    const isNowLive = Boolean(deleteModal.preview.isLive) || Boolean(liveMatch.running)
    if (isNowLive === Boolean(deleteModal.preview.isLive)) return deleteModal
    return {
      ...deleteModal,
      session: liveMatch,
      preview: {
        ...deleteModal.preview,
        isLive: isNowLive,
      },
    }
  }, [deleteModal, sessions, loungeSessions])

  const handleConfirmDelete = useCallback(async () => {
    if (!effectiveDeleteModal || effectiveDeleteModal.phase !== 'ready' || !effectiveDeleteModal.preview) {
      return
    }
    if (effectiveDeleteModal.preview.isLive) return

    const reqSeq = ++deleteRequestSeqRef.current
    const targetSession = effectiveDeleteModal.session

    if (targetSession.isGroup) {
      const targetNorm = normalizeApsisSessionId(targetSession.id)
      const latestRoom = (loungeSessions ?? []).find(
        s => s.id === targetSession.id || normalizeApsisSessionId(s.id) === targetNorm,
      )
      if (latestRoom?.running) {
        setDeleteModal(prev =>
          prev && prev.preview
            ? { ...prev, session: latestRoom, preview: { ...prev.preview, isLive: true } }
            : prev,
        )
        return
      }
      if (typeof onDeleteLoungeRoom !== 'function') {
        setDeleteModal(null)
        return
      }
      setDeleteModal(prev => (prev ? { ...prev, phase: 'deleting', errorMessage: null } : null))
      try {
        await onDeleteLoungeRoom(targetSession.id)
        if (deleteRequestSeqRef.current !== reqSeq) return
        setDeleteModal(null)
      } catch (err) {
        if (deleteRequestSeqRef.current !== reqSeq) return
        setDeleteModal(prev =>
          prev
            ? {
                ...prev,
                phase: 'ready',
                errorMessage:
                  err instanceof Error && err.message.trim()
                    ? err.message
                    : t('drawer.delete.failed'),
              }
            : null,
        )
      }
      return
    }

    if (typeof deleteSession !== 'function') {
      setDeleteModal(null)
      return
    }

    const resolvedAgentId = effectiveDeleteModal.preview.agentId || effectiveDeleteModal.agentId

    setDeleteModal(prev => (prev ? { ...prev, phase: 'deleting', errorMessage: null } : null))
    try {
      await deleteSession(targetSession.id, {
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        forbidLive: true,
        ...(activeSessionId ? { activeSessionId } : {}),
      })
      if (deleteRequestSeqRef.current !== reqSeq) return
      setDeleteModal(null)
    } catch {
      if (deleteRequestSeqRef.current !== reqSeq) return
      setDeleteModal(prev =>
        prev
          ? {
              ...prev,
              phase: 'ready',
              errorMessage: t('drawer.delete.failed'),
            }
          : null,
      )
    }
  }, [effectiveDeleteModal, loungeSessions, onDeleteLoungeRoom, deleteSession, activeSessionId, t])

  const closeDeleteModal = useCallback(() => {
    if (deleteModal?.phase === 'deleting') return
    deleteRequestSeqRef.current += 1
    setDeleteModal(null)
  }, [deleteModal?.phase])

  const characterScopeLabel = activeCharacterName?.trim() || t('chat.agent.fallbackName')

  const resolveThemeAttr = (): string | undefined => {
    if (!rootRef.current || typeof rootRef.current.closest !== 'function') return undefined
    return (
      rootRef.current.closest<HTMLElement>('[data-apsis-theme]')?.getAttribute('data-apsis-theme') ??
      undefined
    )
  }

  const hasDeleteHandler = isLoungeScope
    ? Boolean(onDeleteLoungeRoom)
    : Boolean(previewDeleteSession || deleteSession)

  const hasActiveSessionMenuItems = Boolean(
    (!isLoungeScope && onTogglePinSession) ||
      effectiveRenameSession ||
      (!isLoungeScope && onForkSession) ||
      (!isLoungeScope && onHandoffToTask) ||
      effectiveArchiveSession ||
      hasDeleteHandler,
  )

  const hasArchivedSessionMenuItems = Boolean(
    loadArchivedHistory ||
      effectiveRestoreAndOpenSession ||
      effectiveUnarchiveSession ||
      hasDeleteHandler,
  )

  const renderRowMenu = (): ReactNode => {
    if (!rowMenu || !menuSession) return null
    const session = menuSession
    const isArchived = Boolean(session.archived)
    const isGroupRow = Boolean(session.isGroup)
    const isTaskLike = session.modeKind === 'task' || session.modeKind === 'creator'
    const canHandoff = !isGroupRow && !isArchived && !isTaskLike && Boolean(onHandoffToTask)
    const canPin = !isGroupRow && Boolean(onTogglePinSession)
    const canFork = !isGroupRow && Boolean(onForkSession)
    const posStyle: CSSProperties = menuCoords
      ? { left: `${menuCoords.left}px`, top: `${menuCoords.top}px` }
      : { left: `${rowMenu.anchorX}px`, top: `${rowMenu.anchorY}px` }

    const runAndClose = (fn: () => void | Promise<void>) => {
      closeRowMenu(false)
      void fn()
    }

    const menuNode = (
      <div
        ref={menuRef}
        role="menu"
        aria-label={t('drawer.action.menuLabel')}
        className={css.actionMenu}
        style={posStyle}
        data-apsis-drawer-menu="true"
        data-apsis-drawer-menu-session={session.id}
        data-apsis-theme={resolveThemeAttr()}
        onContextMenu={event => event.preventDefault()}
      >
        {isArchived ? (
          <>
            {!isGroupRow && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="inspect"
                onClick={() => runAndClose(() => setInspectedArchivedId(session.id))}
              >
                {INSPECT_ICON}
                <span>{t('drawer.action.inspectArchived')}</span>
              </button>
            )}
            {(effectiveRestoreAndOpenSession || effectiveUnarchiveSession) && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="restore"
                onClick={() =>
                  runAndClose(async () => {
                    if (effectiveRestoreAndOpenSession) {
                      await effectiveRestoreAndOpenSession(session.id)
                    } else if (effectiveUnarchiveSession) {
                      await effectiveUnarchiveSession(session.id)
                      effectiveSelectSession?.(session.id)
                    }
                  })
                }
              >
                {HANDOFF_ICON}
                <span>{t('drawer.action.restoreAndOpen')}</span>
              </button>
            )}
            {effectiveUnarchiveSession && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="unarchive"
                onClick={() => runAndClose(() => effectiveUnarchiveSession(session.id))}
              >
                {UNARCHIVE_ICON}
                <span>{t('drawer.action.unarchive')}</span>
              </button>
            )}
            {hasDeleteHandler && (
              <>
                <div className={css.menuDivider} role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className={cx(css.menuItem, css.menuItemDanger)}
                  data-apsis-row-action="delete"
                  onClick={() => runAndClose(() => requestDelete(session))}
                >
                  {DELETE_ICON}
                  <span>{t('drawer.action.deletePermanent')}</span>
                </button>
              </>
            )}
          </>
        ) : (
          <>
            {canPin && onTogglePinSession && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="pin"
                onClick={() => runAndClose(() => onTogglePinSession(session.id, !session.pinned))}
              >
                {PIN_SMALL_ICON}
                <span>{session.pinned ? t('drawer.action.unpin') : t('drawer.action.pin')}</span>
              </button>
            )}
            {effectiveRenameSession && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="rename"
                onClick={() => runAndClose(() => startRename(session))}
              >
                {RENAME_ICON}
                <span>{t('drawer.action.rename')}</span>
              </button>
            )}
            {canFork && onForkSession && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="fork"
                onClick={() => runAndClose(() => onForkSession(session.id))}
              >
                {FORK_ICON}
                <span>{t('drawer.action.fork')}</span>
              </button>
            )}
            {canHandoff && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="handoff"
                onClick={() => runAndClose(() => onHandoffToTask?.(session.id))}
              >
                {HANDOFF_ICON}
                <span>{t('drawer.action.handoffTask')}</span>
              </button>
            )}
            {(effectiveArchiveSession || hasDeleteHandler) &&
              Boolean(canPin || effectiveRenameSession || canFork || canHandoff) && (
                <div className={css.menuDivider} role="separator" />
              )}
            {effectiveArchiveSession && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-apsis-row-action="archive"
                onClick={() => runAndClose(() => effectiveArchiveSession(session.id))}
              >
                {ARCHIVE_ICON}
                <span>{t('drawer.action.archive')}</span>
              </button>
            )}
            {hasDeleteHandler && (
              <button
                type="button"
                role="menuitem"
                className={cx(css.menuItem, css.menuItemDanger)}
                data-apsis-row-action="delete"
                onClick={() => runAndClose(() => requestDelete(session))}
              >
                {DELETE_ICON}
                <span>{t('drawer.action.delete')}</span>
              </button>
            )}
          </>
        )}
      </div>
    )

    return portalDialog && typeof document !== 'undefined' && document.body
      ? createPortal(menuNode, document.body)
      : menuNode
  }

  return (
    <div
      ref={rootRef}
      className={cx(css.drawerRoot, pinned && css.drawerPinned, className)}
      data-apsis-session-drawer="true"
      data-scope={effectiveScope}
      data-group-mode={effectiveGroupMode}
      data-pinned={pinned ? 'true' : 'false'}
    >
      {/* Header: scope switcher + new session + pin button */}
      <div className={css.header}>
        <div className={css.scopeGroup} role="tablist" aria-label={t('drawer.allOverview')}>
          {isLoungeScope ? (
            <button
              type="button"
              role="tab"
              aria-selected={true}
              className={cx(css.scopeBtn, css.scopeBtnActive)}
              data-apsis-scope="lounge"
              title={t('drawer.loungeScope')}
              onClick={() => setScope('lounge')}
            >
              {t('drawer.loungeScope')}
            </button>
          ) : (
            activeCharacterId && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveScope === 'character'}
                className={cx(
                  css.scopeBtn,
                  effectiveScope === 'character' && css.scopeBtnActive,
                )}
                data-apsis-scope="character"
                title={t('drawer.characterSessions', { name: characterScopeLabel })}
                onClick={() => setScope('character')}
              >
                {characterScopeLabel}
              </button>
            )
          )}
          <button
            type="button"
            role="tab"
            aria-selected={effectiveScope === 'all'}
            className={cx(css.scopeBtn, effectiveScope === 'all' && css.scopeBtnActive)}
            data-apsis-scope="all"
            onClick={() => setScope('all')}
          >
            {t('drawer.allOverview')}
          </button>
        </div>

        <div className={css.tools}>
          <button
            type="button"
            className={css.iconBtn}
            data-apsis-drawer-new="true"
            aria-label={isLoungeScope ? t('drawer.newLounge') : t('rail.newSession')}
            title={isLoungeScope ? t('drawer.newLounge') : t('drawer.newChat')}
            onClick={() => {
              if (isLoungeScope) {
                onNewLoungeRoom?.()
              } else {
                onNewSession?.(activeCharacterId)
              }
            }}
          >
            {PLUS_ICON}
          </button>

          <button
            type="button"
            className={cx(css.iconBtn, pinned && css.iconBtnPinned)}
            data-apsis-drawer-pin="true"
            aria-pressed={pinned}
            aria-label={pinned ? t('drawer.unpin') : t('drawer.pin')}
            title={pinned ? t('drawer.unpin') : t('drawer.pin')}
            onClick={() => onTogglePin?.(!pinned)}
          >
            {PIN_ICON}
          </button>
        </div>
      </div>

      {/* Full-width search bar (unified workspace & Daily Chat grouping) */}
      <div className={css.searchRow}>
        <div className={css.searchBox}>
          {SEARCH_ICON}
          <input
            ref={searchInputRef}
            type="search"
            className={css.queryInput}
            data-apsis-drawer-search="true"
            value={query}
            placeholder={
              isLoungeScope
                ? t('drawer.loungeSearchPlaceholder')
                : t('drawer.search.placeholder')
            }
            aria-label={
              isLoungeScope
                ? t('drawer.loungeSearchPlaceholder')
                : t('drawer.search.placeholder')
            }
            onChange={event => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {query.length > 0 && (
            <button
              type="button"
              className={css.searchClearBtn}
              aria-label={t('drawer.search.clear')}
              title={t('drawer.search.clear')}
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
            >
              {CLOSE_ICON}
            </button>
          )}
        </div>
      </div>

      {/* Non-blocking inline feedback when live deletion is intercepted */}
      {blockedNotice && (
        <div
          className={css.blockedNotice}
          role="status"
          data-apsis-delete-blocked={blockedNotice.reason}
        >
          <span className={css.blockedText}>{blockedNotice.message}</span>
          <button
            type="button"
            className={css.blockedDismiss}
            aria-label={t('chat.error.dismiss')}
            onClick={() => setBlockedNotice(null)}
          >
            {CLOSE_ICON}
          </button>
        </div>
      )}

      {/* Session list */}
      <div
        ref={listRef}
        className={css.list}
        role="list"
        data-apsis-session-list="true"
        onKeyDown={handleListKeyDown}
      >
        {groups.length === 0 && archivedSessions.length === 0 ? (
          <div className={css.emptyState} data-apsis-drawer-empty="true">
            {query.trim().length > 0
              ? t('drawer.search.empty')
              : isLoungeScope
                ? t('drawer.loungeEmpty')
                : t('drawer.empty')}
          </div>
        ) : (
          <>
            {groups.map(group => {
              const heading =
                group.kind === 'time' && group.timeBucket
                  ? t(timeBucketLocaleKey(group.timeBucket))
                  : group.label || t('drawer.workspace.dailyChat')
              const canDeleteWorkspace = Boolean(
                group.isDeletableWorkspace && group.workspaceId && onRequestDeleteWorkspace,
              )

              return (
                <div
                  key={group.id}
                  className={css.groupBlock}
                  data-apsis-group-id={group.id}
                  data-apsis-group-daily={group.isDailyChat ? 'true' : undefined}
                >
                  <div
                    className={cx(
                      css.groupTitle,
                      canDeleteWorkspace && css.groupTitleManageable,
                    )}
                    title={group.workspacePath || heading}
                  >
                    <span className={css.groupHeading}>{heading}</span>
                    <div className={css.groupTrailing}>
                      <span className={css.groupCount}>{group.sessions.length}</span>
                      {canDeleteWorkspace && group.workspaceId && (
                        <button
                          type="button"
                          className={css.groupDeleteBtn}
                          data-apsis-workspace-delete-trigger={group.workspaceId}
                          aria-label={t('drawer.workspace.deleteTitle', { name: heading })}
                          title={t('drawer.workspace.deleteTitle', { name: heading })}
                          onClick={event => {
                            event.stopPropagation()
                            onRequestDeleteWorkspace?.(group.workspaceId!)
                          }}
                        >
                          {DELETE_ICON}
                        </button>
                      )}
                    </div>
                  </div>

                  {group.sessions.map(session => {
                    const sessionNorm = normalizeApsisSessionId(session.id)
                    const isActive =
                      normalizedActiveId.length > 0 && sessionNorm === normalizedActiveId
                    const isRenaming = renamingId === session.id
                    const isMenuOpen = rowMenu?.sessionId === session.id
                    const hasDraft = Boolean(
                      effectiveDraftIds &&
                        (effectiveDraftIds.has(session.id) ||
                          (sessionNorm.length > 0 && effectiveDraftIds.has(sessionNorm))),
                    )
                    const titleText = session.title?.trim() || t('drawer.untitled')
                    const showStatusDot = Boolean(session.running || session.hasUnreadTrigger)
                    const ts = session.updatedAt ?? session.createdAt
                    const shortTime = formatSessionActivityTime(ts, effectiveNowMs, t)
                    const fullTime = formatSessionFullTimestamp(ts)

                    return (
                      <div
                        key={session.id}
                        role="listitem"
                        className={cx(
                          css.row,
                          isActive && css.rowActive,
                          isMenuOpen && css.rowMenuOpen,
                        )}
                        data-apsis-session-row={session.id}
                        data-active={isActive ? 'true' : 'false'}
                        data-running={session.running ? 'true' : 'false'}
                        data-pinned={session.pinned ? 'true' : 'false'}
                        data-has-draft={hasDraft ? 'true' : undefined}
                        data-menu-open={isMenuOpen ? 'true' : undefined}
                        data-trigger-unread={session.hasUnreadTrigger ? 'true' : undefined}
                        onPointerEnter={onHoverSession ? () => onHoverSession(session.id) : undefined}
                        onPointerLeave={onHoverSession ? () => onHoverSession(null) : undefined}
                        onContextMenu={
                          hasActiveSessionMenuItems
                            ? event => handleRowContextMenu(event, session)
                            : undefined
                        }
                      >
                        {isRenaming ? (
                          <div className={css.renameRow}>
                            <input
                              ref={renameInputRef}
                              type="text"
                              className={css.renameInput}
                              data-apsis-rename-input="true"
                              value={renameDraft}
                              aria-label={t('drawer.action.rename')}
                              onChange={event => setRenameDraft(event.target.value)}
                              onKeyDown={event => handleRenameKeyDown(event, session.id)}
                            />
                            <button
                              type="button"
                              className={css.actBtn}
                              aria-label={t('drawer.action.renameSave')}
                              title={t('drawer.action.renameSave')}
                              onClick={() => commitRename(session.id)}
                            >
                              {CHECK_ICON}
                            </button>
                            <button
                              type="button"
                              className={css.actBtn}
                              aria-label={t('drawer.action.renameCancel')}
                              title={t('drawer.action.renameCancel')}
                              onClick={cancelRename}
                            >
                              {CLOSE_ICON}
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={css.rowTrigger}
                              data-apsis-row-trigger="true"
                              aria-current={isActive ? 'page' : undefined}
                              onClick={() => effectiveSelectSession?.(session.id)}
                            >
                              {showStatusDot && (
                                <span
                                  className={cx(
                                    css.statusDot,
                                    session.running && css.statusDotRunning,
                                    !session.running &&
                                      session.hasUnreadTrigger &&
                                      css.statusDotTriggerUnread,
                                  )}
                                  data-apsis-trigger-unread-dot={
                                    !session.running && session.hasUnreadTrigger ? 'true' : undefined
                                  }
                                  title={
                                    !session.running && session.hasUnreadTrigger
                                      ? t('drawer.unreadTriggerAria')
                                      : undefined
                                  }
                                  aria-hidden="true"
                                />
                              )}
                              <span className={css.rowMain}>
                                <span className={css.rowTitle}>{titleText}</span>
                                {(session.isFork ||
                                  session.isTriggerSession ||
                                  session.running ||
                                  session.pinned) && (
                                  <span className={css.rowMeta}>
                                    {session.running && (
                                      <span className={cx(css.badge, css.badgeRunning)}>
                                        {t('drawer.badge.running')}
                                      </span>
                                    )}
                                    {session.isTriggerSession && (
                                      <span className={cx(css.badge, css.badgeTrigger)}>
                                        {t('drawer.badge.trigger')}
                                      </span>
                                    )}
                                    {session.isFork && (
                                      <span className={css.badge}>{t('drawer.badge.fork')}</span>
                                    )}
                                    {session.pinned && (
                                      <span className={css.badge}>{t('drawer.action.pin')}</span>
                                    )}
                                  </span>
                                )}
                              </span>
                            </button>

                            {(hasDraft || shortTime || hasActiveSessionMenuItems) && (
                              <div className={css.rowTrailing}>
                                {(hasDraft || shortTime) && (
                                  <span className={css.rowQuietMeta}>
                                    {hasDraft && (
                                      <span
                                        className={css.draftIndicator}
                                        data-apsis-row-draft="true"
                                        role="img"
                                        aria-label={t('drawer.draft.indicator')}
                                        title={t('drawer.draft.indicator')}
                                      >
                                        {DRAFT_PENCIL_ICON}
                                      </span>
                                    )}
                                    {shortTime && (
                                      <time
                                        className={css.rowTime}
                                        data-apsis-row-time="true"
                                        dateTime={
                                          typeof ts === 'number' && Number.isFinite(ts)
                                            ? new Date(ts).toISOString()
                                            : undefined
                                        }
                                        title={fullTime || undefined}
                                      >
                                        {shortTime}
                                      </time>
                                    )}
                                  </span>
                                )}
                                {hasActiveSessionMenuItems && (
                                  <button
                                    type="button"
                                    className={css.rowMenuBtn}
                                    data-apsis-row-menu-trigger="true"
                                    aria-haspopup="menu"
                                    aria-expanded={isMenuOpen}
                                    aria-label={t('drawer.action.more')}
                                    title={t('drawer.action.more')}
                                    onClick={event => handleToggleRowMenuButton(event, session)}
                                  >
                                    {MORE_ICON}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })}

            {archivedSessions.length > 0 && (
              <div className={css.archivedSection} data-apsis-archived-section="true">
                <button
                  type="button"
                  className={css.archivedToggle}
                  data-apsis-archived-toggle="true"
                  aria-expanded={effectiveArchivedExpanded}
                  onClick={() => setArchivedExpanded(prev => !prev)}
                >
                  <span className={css.archivedToggleLeft}>
                    <span
                      className={cx(
                        css.archivedChevron,
                        effectiveArchivedExpanded && css.archivedChevronOpen,
                      )}
                      aria-hidden="true"
                    >
                      {CHEVRON_ICON}
                    </span>
                    <span>{t('drawer.archived.section')}</span>
                  </span>
                  <span className={css.groupCount}>{archivedSessions.length}</span>
                </button>

                {effectiveArchivedExpanded && (
                  <div className={css.archivedList} data-apsis-archived-list="true">
                    {archivedSessions.map(session => {
                      const titleText = session.title?.trim() || t('drawer.untitled')
                      const isMenuOpen = rowMenu?.sessionId === session.id
                      const ts = session.updatedAt ?? session.createdAt
                      const shortTime = formatSessionActivityTime(ts, effectiveNowMs, t)
                      const fullTime = formatSessionFullTimestamp(ts)

                      return (
                        <div
                          key={session.id}
                          role="listitem"
                          className={cx(
                            css.row,
                            css.rowArchived,
                            isMenuOpen && css.rowMenuOpen,
                          )}
                          data-apsis-session-row={session.id}
                          data-archived="true"
                          data-active="false"
                          data-running={session.running ? 'true' : 'false'}
                          data-menu-open={isMenuOpen ? 'true' : undefined}
                          onPointerEnter={onHoverSession ? () => onHoverSession(session.id) : undefined}
                          onPointerLeave={onHoverSession ? () => onHoverSession(null) : undefined}
                          onContextMenu={
                            hasArchivedSessionMenuItems
                              ? event => handleRowContextMenu(event, session)
                              : undefined
                          }
                        >
                          <button
                            type="button"
                            className={css.rowTrigger}
                            data-apsis-row-trigger="true"
                            title={
                              session.isGroup
                                ? t('drawer.action.restoreAndOpen')
                                : t('drawer.action.inspectArchived')
                            }
                            onClick={() => {
                              if (session.isGroup) {
                                if (effectiveRestoreAndOpenSession) {
                                  void effectiveRestoreAndOpenSession(session.id)
                                } else {
                                  effectiveSelectSession?.(session.id)
                                }
                              } else {
                                setInspectedArchivedId(session.id)
                              }
                            }}
                          >
                            <span className={css.rowMain}>
                              <span className={css.rowTitle}>{titleText}</span>
                              <span className={css.rowMeta}>
                                <span className={cx(css.badge, css.badgeArchived)}>
                                  {t('drawer.archived.badge')}
                                </span>
                              </span>
                            </span>
                          </button>

                          {(shortTime || hasArchivedSessionMenuItems) && (
                            <div className={css.rowTrailing}>
                              {shortTime && (
                                <time
                                  className={css.rowTime}
                                  data-apsis-row-time="true"
                                  dateTime={
                                    typeof ts === 'number' && Number.isFinite(ts)
                                      ? new Date(ts).toISOString()
                                      : undefined
                                  }
                                  title={fullTime || undefined}
                                >
                                  {shortTime}
                                </time>
                              )}
                              {hasArchivedSessionMenuItems && (
                                <button
                                  type="button"
                                  className={css.rowMenuBtn}
                                  data-apsis-row-menu-trigger="true"
                                  aria-haspopup="menu"
                                  aria-expanded={isMenuOpen}
                                  aria-label={t('drawer.action.more')}
                                  title={t('drawer.action.more')}
                                  onClick={event => handleToggleRowMenuButton(event, session)}
                                >
                                  {MORE_ICON}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {renderRowMenu()}

      {inspectedArchivedSession && (
        <ApsisArchivedSessionModal
          session={inspectedArchivedSession}
          loadHistory={loadArchivedHistory}
          onUnarchive={onUnarchiveSession}
          onRestoreAndOpen={
            onRestoreAndOpenSession ??
            (onUnarchiveSession
              ? async sid => {
                  await onUnarchiveSession(sid)
                  onSelectSession?.(sid)
                }
              : undefined)
          }
          onRequestDelete={
            hasDeleteHandler ? session => requestDelete(session) : undefined
          }
          onClose={() => setInspectedArchivedId(null)}
          themeAttr={resolveThemeAttr()}
          portalDialog={portalDialog}
          t={t}
        />
      )}

      <ApsisSessionDeleteModal
        state={effectiveDeleteModal}
        sessionTitleById={sessionTitleById}
        onCancel={closeDeleteModal}
        onConfirm={handleConfirmDelete}
        themeAttr={resolveThemeAttr()}
        portalDialog={portalDialog}
        t={t}
      />
    </div>
  )
}
