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
import { isLoungeRoomArchived, normalizeApsisSessionId } from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import { scoreFuzzyMatch } from '../../navigation/session-model.js'
import { SettingsButton } from '../../settings/components/SettingsControls.js'
import { isRoomRelayActive, type LoungeRoomSummary } from '../types.js'
import {
  cx,
  MemberAvatarStack,
  relayPhaseBadgeKey,
  resolveActiveApsisTheme,
} from './LoungeShared.js'
import css from './LoungeRoomList.module.css'

export interface LoungeRoomListProps {
  readonly rooms: readonly LoungeRoomSummary[]
  readonly activeRoomId: string | null
  readonly createMode: boolean
  readonly openingRoomId: string | null
  readonly available: boolean
  /** Normalized Lounge room session IDs currently holding non-empty unsent drafts (`W-10`). */
  readonly draftRoomIds?: ReadonlySet<string>
  /** Archived room session IDs synced from Star Atlas black-hole archive state. */
  readonly archivedSessionIds?: ReadonlySet<string>
  readonly onSelectRoom: (room: LoungeRoomSummary) => void
  readonly onStartCreate: () => void
  readonly onBeforeStartRename?: (room: LoungeRoomSummary) => boolean
  readonly pendingRenameRoomId?: string | null
  readonly onConsumePendingRename?: () => void
  readonly onRenameRoom?: (room: LoungeRoomSummary, nextTitle: string) => Promise<void>
  readonly onArchiveRoom?: (room: LoungeRoomSummary) => void
  readonly onUnarchiveRoom?: (room: LoungeRoomSummary) => void
  readonly onDeleteRoom?: (room: LoungeRoomSummary) => void
  readonly t: ShellTranslate
}

function matchesRoomQuery(room: LoungeRoomSummary, query: string): boolean {
  const trimmed = query.trim()
  if (!trimmed) return true
  if (scoreFuzzyMatch(trimmed, room.title) >= 0) return true
  if (room.topic && scoreFuzzyMatch(trimmed, room.topic) >= 0) return true
  return room.members.some(
    member =>
      scoreFuzzyMatch(trimmed, member.displayName) >= 0 ||
      scoreFuzzyMatch(trimmed, member.agentId) >= 0,
  )
}

const LOUNGE_DRAFT_PENCIL_ICON = (
  <svg viewBox="0 0 24 24" className={css.draftIconSvg} aria-hidden="true">
    <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
  </svg>
)

interface RoomActionMenuState {
  /** B-P2-07: Store only roomId and trigger element so menu always reads live room/relay/archive state. */
  readonly roomId: string
  readonly triggerEl: HTMLButtonElement | null
  readonly anchorRect: {
    readonly top: number
    readonly bottom: number
    readonly left: number
    readonly right: number
  }
  readonly top: number
  readonly left: number
  readonly theme: string
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const MENU_ESTIMATED_W = 144
const MENU_ITEM_ESTIMATED_H = 34
const MENU_PADDING_ESTIMATED_H = 12
const MENU_GAP = 4
const MENU_SAFE_MARGIN = 10

function computeMenuCoords(
  anchorRect: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number },
  menuW: number,
  menuH: number,
): { readonly top: number; readonly left: number } {
  const vw =
    (typeof document !== 'undefined' ? document.documentElement?.clientWidth : 0) ||
    (typeof window !== 'undefined' ? window.innerWidth : 0) ||
    1280
  const vh =
    (typeof document !== 'undefined' ? document.documentElement?.clientHeight : 0) ||
    (typeof window !== 'undefined' ? window.innerHeight : 0) ||
    860
  const rawLeft = anchorRect.right - menuW
  const left = Math.max(MENU_SAFE_MARGIN, Math.min(vw - menuW - MENU_SAFE_MARGIN, rawLeft))
  const belowTop = anchorRect.bottom + MENU_GAP
  const aboveTop = anchorRect.top - MENU_GAP - menuH
  let top = belowTop
  if (belowTop + menuH + MENU_SAFE_MARGIN > vh) {
    if (aboveTop >= MENU_SAFE_MARGIN) {
      top = aboveTop
    } else {
      top = Math.max(MENU_SAFE_MARGIN, Math.min(vh - menuH - MENU_SAFE_MARGIN, belowTop))
    }
  }
  return { top, left }
}

export function LoungeRoomList({
  rooms,
  activeRoomId,
  createMode,
  openingRoomId,
  available,
  draftRoomIds,
  archivedSessionIds,
  onSelectRoom,
  onStartCreate,
  onBeforeStartRename,
  pendingRenameRoomId,
  onConsumePendingRename,
  onRenameRoom,
  onArchiveRoom,
  onUnarchiveRoom,
  onDeleteRoom,
  t,
}: LoungeRoomListProps): ReactNode {
  const [query, setQuery] = useState('')
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [actionMenu, setActionMenu] = useState<RoomActionMenuState | null>(null)
  const [renamingRoomId, setRenamingRoomId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)

  const menuRef = useRef<HTMLDivElement | null>(null)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const renameComposingRef = useRef(false)
  const renamingRoomIdRef = useRef<string | null>(renamingRoomId)
  renamingRoomIdRef.current = renamingRoomId
  const renameBusyRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const activeNorm = activeRoomId ? normalizeApsisSessionId(activeRoomId) : ''
  const openingNorm = openingRoomId ? normalizeApsisSessionId(openingRoomId) : ''

  const { activeRooms, archivedRooms } = useMemo(() => {
    const activeList: LoungeRoomSummary[] = []
    const archivedList: LoungeRoomSummary[] = []
    for (const room of rooms) {
      if (isLoungeRoomArchived(room.sessionId, archivedSessionIds ?? null)) {
        archivedList.push(room)
      } else {
        activeList.push(room)
      }
    }
    return { activeRooms: activeList, archivedRooms: archivedList }
  }, [rooms, archivedSessionIds])

  const filteredActiveRooms = useMemo(
    () => activeRooms.filter(room => matchesRoomQuery(room, query)),
    [activeRooms, query],
  )

  const filteredArchivedRooms = useMemo(
    () => archivedRooms.filter(room => matchesRoomQuery(room, query)),
    [archivedRooms, query],
  )

  const showArchivedExpanded =
    archivedOpen || (query.trim().length > 0 && filteredArchivedRooms.length > 0)

  const hasQuickActions = Boolean(onRenameRoom || onArchiveRoom || onUnarchiveRoom || onDeleteRoom)

  const closeMenu = useCallback(() => {
    setActionMenu(null)
  }, [])

  // Live lookup of the room targeted by the open action menu (B-P2-07).
  const menuRoom = useMemo(
    () => (actionMenu ? (rooms.find(r => r.sessionId === actionMenu.roomId) ?? null) : null),
    [actionMenu, rooms],
  )
  const menuArchived = menuRoom
    ? isLoungeRoomArchived(menuRoom.sessionId, archivedSessionIds ?? null)
    : false

  // B-P3-03: Clean up open menu & rename state if plugin becomes unavailable or targeted room disappears.
  useEffect(() => {
    if (!available) {
      setActionMenu(null)
      renamingRoomIdRef.current = null
      renameBusyRef.current = false
      setRenamingRoomId(null)
      setRenameValue('')
      setRenameBusy(false)
      return
    }
    if (actionMenu && !menuRoom) {
      setActionMenu(null)
    }
  }, [available, actionMenu, menuRoom])

  // B-P2-08: Refine vertical flip & viewport clamp using measured menu height once mounted.
  useIsomorphicLayoutEffect(() => {
    if (!actionMenu || !menuRoom) return
    const el = menuRef.current
    if (!el || typeof el.getBoundingClientRect !== 'function') return
    const measured = el.getBoundingClientRect()
    if (measured.height <= 0 && measured.width <= 0) return
    const next = computeMenuCoords(
      actionMenu.anchorRect,
      measured.width > 0 ? measured.width : MENU_ESTIMATED_W,
      measured.height,
    )
    if (Math.round(next.top) !== Math.round(actionMenu.top) || Math.round(next.left) !== Math.round(actionMenu.left)) {
      setActionMenu(prev => (prev ? { ...prev, top: next.top, left: next.left } : null))
    }
  }, [actionMenu?.roomId, menuRoom?.sessionId])

  useEffect(() => {
    if (!actionMenu || !available || !menuRoom) return
    const triggerEl = actionMenu.triggerEl
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      // B-P3-03: Exclude trigger button so clicking `⋯` toggles cleanly closed instead of close-then-reopen.
      if (target && (menuRef.current?.contains(target) || triggerEl?.contains(target))) return
      closeMenu()
    }
    const handleFocusIn = (event: FocusEvent): void => {
      const target = event.target as Node | null
      if (target && (menuRef.current?.contains(target) || triggerEl?.contains(target))) return
      closeMenu()
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', closeMenu, true)
    window.addEventListener('resize', closeMenu)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('resize', closeMenu)
    }
  }, [actionMenu, available, menuRoom, closeMenu])

  useEffect(() => {
    if (renamingRoomId) {
      renameInputRef.current?.focus?.()
      renameInputRef.current?.select?.()
    }
  }, [renamingRoomId])

  // B-P1-02 & R2-P3-02: Resume deferred inline rename once user confirms discarding dirty drawer edits
  // (deferred while another rename commit is still in flight).
  useEffect(() => {
    if (!pendingRenameRoomId || renameBusy) return
    const target = rooms.find(r => r.sessionId === pendingRenameRoomId)
    onConsumePendingRename?.()
    if (target) {
      setActionMenu(null)
      renamingRoomIdRef.current = target.sessionId
      setRenamingRoomId(target.sessionId)
      setRenameValue(target.title)
    }
  }, [pendingRenameRoomId, renameBusy, rooms, onConsumePendingRename])

  const openMenuForRoom = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, room: LoungeRoomSummary, archived: boolean) => {
      event.stopPropagation()
      event.preventDefault()
      const btn = event.currentTarget
      if (actionMenu?.roomId === room.sessionId) {
        setActionMenu(null)
        return
      }
      const rect =
        typeof btn.getBoundingClientRect === 'function'
          ? btn.getBoundingClientRect()
          : { top: 0, bottom: 32, left: 0, right: 200, width: 24, height: 24 }
      const itemCount =
        (onRenameRoom ? 1 : 0) +
        ((!archived && onArchiveRoom) || (archived && onUnarchiveRoom) ? 1 : 0) +
        (onDeleteRoom ? 1 : 0)
      const estH = Math.max(1, itemCount) * MENU_ITEM_ESTIMATED_H + MENU_PADDING_ESTIMATED_H
      const anchorRect = {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      }
      const coords = computeMenuCoords(anchorRect, MENU_ESTIMATED_W, estH)
      setActionMenu({
        roomId: room.sessionId,
        triggerEl: btn,
        anchorRect,
        top: coords.top,
        left: coords.left,
        theme: resolveActiveApsisTheme(btn),
      })
    },
    [actionMenu, onRenameRoom, onArchiveRoom, onUnarchiveRoom, onDeleteRoom],
  )

  const startRename = useCallback(
    (room: LoungeRoomSummary) => {
      // R2-P3-02: Do not open a second inline rename while an earlier rename commit is still in flight.
      if (renameBusyRef.current) return
      setActionMenu(null)
      if (onBeforeStartRename && !onBeforeStartRename(room)) {
        return
      }
      renamingRoomIdRef.current = room.sessionId
      setRenamingRoomId(room.sessionId)
      setRenameValue(room.title)
    },
    [onBeforeStartRename],
  )

  const cancelRename = useCallback(() => {
    if (renameBusyRef.current) return
    renamingRoomIdRef.current = null
    setRenamingRoomId(null)
    setRenameValue('')
    setRenameBusy(false)
  }, [])

  const commitRename = useCallback(
    async (room: LoungeRoomSummary) => {
      if (renameBusyRef.current) return
      if (!onRenameRoom) {
        cancelRename()
        return
      }
      const targetId = room.sessionId
      const trimmed = renameValue.trim()
      if (trimmed === room.title.trim()) {
        cancelRename()
        return
      }
      renameBusyRef.current = true
      setRenameBusy(true)
      try {
        await onRenameRoom(room, trimmed)
      } finally {
        renameBusyRef.current = false
        if (mountedRef.current) {
          setRenameBusy(false)
          if (renamingRoomIdRef.current === targetId) {
            renamingRoomIdRef.current = null
            setRenamingRoomId(null)
            setRenameValue('')
          }
        }
      }
    },
    [onRenameRoom, renameValue, cancelRename],
  )

  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>, room: LoungeRoomSummary) => {
      // B-P2-10: Respect CJK IME composition state before committing or canceling rename.
      const nativeEvent = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
      if (renameComposingRef.current || nativeEvent.isComposing || nativeEvent.keyCode === 229) {
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        void commitRename(room)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancelRename()
      }
    },
    [commitRename, cancelRename],
  )

  const renderRoomRow = (room: LoungeRoomSummary, archived: boolean): ReactNode => {
    const roomNorm = normalizeApsisSessionId(room.sessionId)
    const active = !createMode && Boolean(activeNorm) && roomNorm === activeNorm
    const isOpening = Boolean(openingNorm) && roomNorm === openingNorm
    const hasDraft = Boolean(
      draftRoomIds &&
        (draftRoomIds.has(room.sessionId) ||
          (roomNorm.length > 0 && draftRoomIds.has(roomNorm))),
    )
    const relayActive = isRoomRelayActive(room.relay)
    const phaseKey = relayActive ? relayPhaseBadgeKey(room.relay.phase) : null
    const displayTitle = room.title.trim() || t('lounge.common.untitledRoom')
    const isRenaming = renamingRoomId === room.sessionId
    const isMenuOpen = actionMenu?.roomId === room.sessionId

    return (
      <div
        key={room.sessionId}
        className={cx(
          css.roomRowWrap,
          active && css.roomRowWrapActive,
          archived && css.roomRowWrapArchived,
          isMenuOpen && css.roomRowWrapMenuOpen,
        )}
        data-archived={archived ? 'true' : 'false'}
      >
        {isRenaming ? (
          <div className={css.renameWrap}>
            <input
              ref={renameInputRef}
              type="text"
              className={css.renameInput}
              value={renameValue}
              disabled={renameBusy}
              placeholder={t('lounge.common.untitledRoom')}
              aria-label={t('lounge.sidebar.actionRename')}
              data-testid={`lounge-room-rename-input-${room.sessionId}`}
              onCompositionStart={() => {
                renameComposingRef.current = true
              }}
              onCompositionEnd={() => {
                renameComposingRef.current = false
              }}
              onChange={event => setRenameValue(event.target.value)}
              onKeyDown={event => handleRenameKeyDown(event, room)}
              onBlur={() => void commitRename(room)}
            />
          </div>
        ) : (
          <button
            type="button"
            aria-current={active ? 'page' : undefined}
            data-testid={`lounge-room-item-${room.sessionId}`}
            data-active={active ? 'true' : 'false'}
            data-room-state={room.state}
            data-relay-active={relayActive ? 'true' : 'false'}
            data-has-draft={hasDraft ? 'true' : undefined}
            className={cx(css.roomItem, active && css.roomItemActive)}
            onClick={() => onSelectRoom(room)}
          >
            <div className={css.roomTopRow}>
              <span className={css.roomTitle} title={displayTitle}>
                {displayTitle}
              </span>
              {(hasDraft || relayActive) && (
                <span className={css.roomTopTrailing}>
                  {hasDraft && (
                    <span
                      className={css.draftIndicator}
                      data-apsis-lounge-draft="true"
                      data-testid={`lounge-room-draft-${room.sessionId}`}
                      role="img"
                      aria-label={t('lounge.sidebar.draftIndicator')}
                      title={t('lounge.sidebar.draftIndicator')}
                    >
                      {LOUNGE_DRAFT_PENCIL_ICON}
                    </span>
                  )}
                  {relayActive && (
                    <span
                      className={css.livePulseDot}
                      aria-hidden="true"
                      data-testid={`lounge-room-live-dot-${room.sessionId}`}
                    />
                  )}
                </span>
              )}
            </div>

            <div className={css.roomMetaRow}>
              <MemberAvatarStack members={room.members} maxVisible={3} />
              <span className={css.memberCount}>
                {t('lounge.sidebar.memberCount', { count: room.members.length })}
              </span>

              {isOpening ? (
                <span className={css.stateTag}>{t('lounge.sidebar.openingRoom')}</span>
              ) : phaseKey ? (
                <span className={cx(css.stateTag, css.stateTagLive)}>{t(phaseKey)}</span>
              ) : null}
            </div>
          </button>
        )}

        {!isRenaming && hasQuickActions && (
          <button
            type="button"
            className={css.rowMoreBtn}
            aria-label={t('lounge.sidebar.moreActions')}
            title={t('lounge.sidebar.moreActions')}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            data-testid={`lounge-room-more-${room.sessionId}`}
            onClick={event => openMenuForRoom(event, room, archived)}
          >
            ⋯
          </button>
        )}
      </div>
    )
  }

  const menuStyle: CSSProperties | undefined =
    actionMenu && menuRoom
      ? // apsis-token-allow: dynamic viewport anchor coordinates computed from trigger getBoundingClientRect()
        {
          top: `${String(Math.round(actionMenu.top))}px`,
          left: `${String(Math.round(actionMenu.left))}px`,
        }
      : undefined

  const menuNode =
    actionMenu && menuRoom && available ? (
      <div
        ref={menuRef}
        role="menu"
        className={css.actionMenu}
        style={menuStyle}
        data-apsis-theme={actionMenu.theme}
        data-apsis-lounge-portal="true"
        data-testid="lounge-room-action-menu"
      >
        {onRenameRoom && (
          <button
            type="button"
            role="menuitem"
            className={css.actionMenuItem}
            disabled={renameBusy}
            data-testid="lounge-room-action-rename"
            onClick={() => startRename(menuRoom)}
          >
            {t('lounge.sidebar.actionRename')}
          </button>
        )}
        {!menuArchived && onArchiveRoom && (
          <button
            type="button"
            role="menuitem"
            className={css.actionMenuItem}
            disabled={isRoomRelayActive(menuRoom.relay)}
            data-testid="lounge-room-action-archive"
            onClick={() => {
              const target = menuRoom
              setActionMenu(null)
              onArchiveRoom(target)
            }}
          >
            {t('lounge.sidebar.actionArchive')}
          </button>
        )}
        {menuArchived && onUnarchiveRoom && (
          <button
            type="button"
            role="menuitem"
            className={css.actionMenuItem}
            data-testid="lounge-room-action-unarchive"
            onClick={() => {
              const target = menuRoom
              setActionMenu(null)
              onUnarchiveRoom(target)
            }}
          >
            {t('lounge.sidebar.actionUnarchive')}
          </button>
        )}
        {onDeleteRoom && (
          <button
            type="button"
            role="menuitem"
            className={cx(css.actionMenuItem, css.actionMenuItemDanger)}
            data-testid="lounge-room-action-delete"
            onClick={() => {
              const target = menuRoom
              setActionMenu(null)
              onDeleteRoom(target)
            }}
          >
            {t('lounge.sidebar.actionDelete')}
          </button>
        )}
      </div>
    ) : null

  return (
    <aside className={css.navColumn} aria-label={t('lounge.sidebar.aria')}>
      <div className={css.navHeader}>
        <div className={css.titleRow}>
          <h1 className={css.navTitle}>{t('lounge.title')}</h1>
          <SettingsButton
            size="sm"
            variant="default"
            className={createMode ? css.newRoomBtnActive : undefined}
            disabled={!available}
            data-testid="lounge-new-room-btn"
            onClick={onStartCreate}
          >
            + {t('lounge.sidebar.newRoom')}
          </SettingsButton>
        </div>

        <div className={css.queryFieldWrap}>
          <svg
            className={css.queryIcon}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input
            type="text"
            className={css.roomQueryInput}
            value={query}
            disabled={!available}
            placeholder={t('lounge.sidebar.filterPlaceholder')}
            aria-label={t('lounge.sidebar.filterPlaceholder')}
            data-testid="lounge-room-filter"
            onChange={event => setQuery(event.target.value)}
          />
          {query.length > 0 && (
            <button
              type="button"
              className={css.queryClearBtn}
              aria-label={t('lounge.sidebar.filterClear')}
              title={t('lounge.sidebar.filterClear')}
              onClick={() => setQuery('')}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <nav className={css.roomScroll} aria-label={t('lounge.sidebar.title')}>
        <span className={css.sectionLabel}>{t('lounge.sidebar.title')}</span>

        {!available ? null : filteredActiveRooms.length === 0 ? (
          <div className={css.emptyHint} data-testid="lounge-room-list-empty">
            {activeRooms.length === 0
              ? t('lounge.sidebar.emptyTitle')
              : t('lounge.sidebar.filterEmpty')}
          </div>
        ) : (
          <div className={css.roomList}>
            {filteredActiveRooms.map(room => renderRoomRow(room, false))}
          </div>
        )}

        {available && archivedRooms.length > 0 && (
          <div className={css.archivedSection} data-testid="lounge-archived-section">
            <button
              type="button"
              className={css.archivedToggle}
              aria-expanded={showArchivedExpanded}
              data-testid="lounge-archived-toggle"
              onClick={() => setArchivedOpen(prev => !prev)}
            >
              <span
                className={cx(css.archivedChevron, showArchivedExpanded && css.archivedChevronOpen)}
                aria-hidden="true"
              >
                ▸
              </span>
              <span>
                {t('lounge.sidebar.archivedSection', { count: archivedRooms.length })}
              </span>
            </button>

            {showArchivedExpanded && (
              <div className={css.roomList} data-testid="lounge-archived-list">
                {filteredArchivedRooms.length === 0 ? (
                  <div className={css.emptyHint}>{t('lounge.sidebar.filterEmpty')}</div>
                ) : (
                  filteredArchivedRooms.map(room => renderRoomRow(room, true))
                )}
              </div>
            )}
          </div>
        )}
      </nav>

      {menuNode &&
        (typeof document !== 'undefined' && document.body
          ? createPortal(menuNode, document.body)
          : menuNode)}
    </aside>
  )
}
