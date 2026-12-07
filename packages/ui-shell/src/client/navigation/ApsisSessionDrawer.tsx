import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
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
import css from './ApsisSessionDrawer.module.css'

export type SessionDrawerScope = 'character' | 'all'

export interface ApsisSessionDrawerProps {
  /** All available sessions (unfiltered; drawer filters by scope & `[H24]` fuzzy query). */
  readonly sessions: readonly NavigationSessionItem[]
  /** Active foreground session ID (highlighted & protected against blind deletion). */
  readonly activeSessionId?: string | null
  /** Currently focused character ID (used when `scope === 'character'`). */
  readonly activeCharacterId?: string | null
  /** Display name of the currently focused character (neutral fallback used if omitted). */
  readonly activeCharacterName?: string | null
  /** Controlled scope (`'character' | 'all'`); uncontrolled if omitted. */
  readonly scope?: SessionDrawerScope
  readonly defaultScope?: SessionDrawerScope
  readonly onScopeChange?: (scope: SessionDrawerScope) => void
  /** Controlled grouping (`'time' | 'workspace'`); uncontrolled if omitted. */
  readonly groupMode?: SessionGroupMode
  readonly defaultGroupMode?: SessionGroupMode
  readonly onGroupModeChange?: (mode: SessionGroupMode) => void
  /** Whether the drawer is pinned full-height in flow. */
  readonly pinned?: boolean
  readonly onTogglePin?: (nextPinned: boolean) => void
  readonly onNewSession?: (agentId?: string | null) => void
  readonly onSelectSession?: (sessionId: string) => void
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
  /** Current clock epoch in ms for deterministic time bucketing (`today / yesterday / earlier`). */
  readonly nowMs?: number
  /** Portal delete confirmation dialog to `document.body` (default `true`). */
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

interface DeleteModalState {
  readonly session: NavigationSessionItem
  readonly agentId?: string
  readonly phase: 'loading' | 'ready' | 'deleting' | 'error'
  readonly preview: ApsisDeleteSessionPreviewLike | null
  readonly errorMessage: string | null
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

/**
 * v0.3 Fit-content sliding / full-height pinnable session drawer with `[H24]` fuzzy search,
 * character / overview scope toggle, time / workspace grouping, inline rename, pin, fork,
 * handoff-to-task, archive, and preview-gated cascade deletion.
 */
export function ApsisSessionDrawer({
  sessions,
  activeSessionId = null,
  activeCharacterId = null,
  activeCharacterName = null,
  scope: controlledScope,
  defaultScope = 'character',
  onScopeChange,
  groupMode: controlledGroupMode,
  defaultGroupMode = 'time',
  onGroupModeChange,
  pinned = false,
  onTogglePin,
  onNewSession,
  onSelectSession,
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
  nowMs,
  portalDialog = true,
  t: providedT,
  className,
}: ApsisSessionDrawerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const rootRef = useRef<HTMLDivElement | null>(null)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const dialogTitleId = useId()

  const [uncontrolledScope, setUncontrolledScope] = useState<SessionDrawerScope>(
    activeCharacterId ? defaultScope : 'all',
  )
  const [uncontrolledGroupMode, setUncontrolledGroupMode] =
    useState<SessionGroupMode>(defaultGroupMode)
  const [query, setQuery] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [blockedNotice, setBlockedNotice] = useState<{
    readonly reason: 'active' | 'live'
    readonly message: string
  } | null>(null)
  const [deleteModal, setDeleteModal] = useState<DeleteModalState | null>(null)
  const deleteRequestSeqRef = useRef(0)
  const [archivedExpanded, setArchivedExpanded] = useState(false)
  const [inspectedArchivedId, setInspectedArchivedId] = useState<string | null>(null)

  const effectiveScope: SessionDrawerScope =
    controlledScope ?? (activeCharacterId ? uncontrolledScope : 'all')
  const effectiveGroupMode: SessionGroupMode = controlledGroupMode ?? uncontrolledGroupMode

  const setScope = useCallback(
    (next: SessionDrawerScope) => {
      if (controlledScope === undefined) setUncontrolledScope(next)
      onScopeChange?.(next)
    },
    [controlledScope, onScopeChange],
  )

  const toggleGroupMode = useCallback(() => {
    const next: SessionGroupMode = effectiveGroupMode === 'time' ? 'workspace' : 'time'
    if (controlledGroupMode === undefined) setUncontrolledGroupMode(next)
    onGroupModeChange?.(next)
  }, [controlledGroupMode, effectiveGroupMode, onGroupModeChange])

  useEffect(() => {
    if (renamingId !== null) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [renamingId])

  useEffect(() => {
    if (!deleteModal || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && deleteModal.phase !== 'deleting') {
        event.stopPropagation()
        deleteRequestSeqRef.current += 1
        setDeleteModal(null)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [deleteModal])

  const normalizedActiveId = normalizeApsisSessionId(activeSessionId)

  const filterScope =
    effectiveScope === 'character' && activeCharacterId ? activeCharacterId : 'all'

  const filteredSessions = useMemo(
    () =>
      filterSessions(sessions, {
        scope: filterScope,
        query,
        archivedMode: 'exclude',
        memorySnapshot,
        agentsSnapshot,
        btwSnapshot,
      }),
    [sessions, filterScope, query, memorySnapshot, agentsSnapshot, btwSnapshot],
  )

  const archivedSessions = useMemo(
    () =>
      filterSessions(sessions, {
        scope: filterScope,
        query,
        archivedMode: 'only',
        memorySnapshot,
        agentsSnapshot,
        btwSnapshot,
      }),
    [sessions, filterScope, query, memorySnapshot, agentsSnapshot, btwSnapshot],
  )

  const inspectedArchivedSession = useMemo(() => {
    if (!inspectedArchivedId) return null
    return (
      sessions.find(s => s.id === inspectedArchivedId && Boolean(s.archived)) ?? null
    )
  }, [sessions, inspectedArchivedId])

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
        nowMs,
        unassignedLabel: t('drawer.workspace.unassigned'),
      }),
    [filteredSessions, effectiveGroupMode, nowMs, t],
  )

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of sessions) {
      const label = s.title?.trim() || t('drawer.untitled')
      map.set(s.id, label)
      map.set(normalizeApsisSessionId(s.id), label)
    }
    return map
  }, [sessions, t])

  const startRename = useCallback(
    (session: NavigationSessionItem) => {
      setBlockedNotice(null)
      setRenamingId(session.id)
      setRenameDraft(session.title?.trim() ?? '')
    },
    [],
  )

  const cancelRename = useCallback(() => {
    setRenamingId(null)
    setRenameDraft('')
  }, [])

  const commitRename = useCallback(
    (sessionId: string) => {
      const trimmed = renameDraft.trim()
      setRenamingId(null)
      setRenameDraft('')
      if (!trimmed) return
      void onRenameSession?.(sessionId, trimmed)
    },
    [renameDraft, onRenameSession],
  )

  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>, sessionId: string) => {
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
      const ownerAgentId =
        resolveSessionAgentId(session, memorySnapshot, agentsSnapshot) ?? undefined
      const reqSeq = ++deleteRequestSeqRef.current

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

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteModal || deleteModal.phase !== 'ready' || !deleteModal.preview) return
    if (deleteModal.preview.isLive) return
    if (typeof deleteSession !== 'function') {
      setDeleteModal(null)
      return
    }

    const reqSeq = ++deleteRequestSeqRef.current
    const targetSession = deleteModal.session
    const resolvedAgentId = deleteModal.preview.agentId || deleteModal.agentId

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
  }, [deleteModal, deleteSession, activeSessionId, t])

  const closeDeleteModal = useCallback(() => {
    if (deleteModal?.phase === 'deleting') return
    deleteRequestSeqRef.current += 1
    setDeleteModal(null)
  }, [deleteModal?.phase])

  const characterScopeLabel = activeCharacterName?.trim() || t('chat.agent.fallbackName')

  const resolveThemeAttr = (): string | undefined => {
    if (!rootRef.current || typeof rootRef.current.closest !== 'function') return undefined
    return rootRef.current.closest<HTMLElement>('[data-apsis-theme]')?.getAttribute('data-apsis-theme') ?? undefined
  }

  const deleteDialogNode = deleteModal ? (
    <div
      className={css.dialogBackdrop}
      data-apsis-delete-backdrop="true"
      data-apsis-theme={resolveThemeAttr()}
      onClick={event => {
        if (event.target === event.currentTarget) closeDeleteModal()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        className={css.dialogCard}
        data-apsis-delete-dialog="true"
        data-phase={deleteModal.phase}
      >
        <h3 id={dialogTitleId} className={css.dialogTitle}>
          {t('drawer.delete.title')}
        </h3>

        <div className={css.dialogTarget}>
          {deleteModal.session.title?.trim() || t('drawer.untitled')}
        </div>

        {deleteModal.phase === 'loading' ? (
          <p className={css.dialogBody} aria-busy="true">
            {t('drawer.delete.loading')}
          </p>
        ) : deleteModal.preview?.isLive ? (
          <p className={css.dialogWarning} role="alert" data-apsis-delete-live="true">
            {t('drawer.delete.liveWarning')}
          </p>
        ) : deleteModal.preview ? (() => {
          const targetNorm = normalizeApsisSessionId(deleteModal.session.id)
          const derivedCascadeIds = deleteModal.preview.cascadedSessionIds.filter(
            cid => normalizeApsisSessionId(cid) !== targetNorm,
          )
          return (
            <>
              <p className={css.dialogBody}>
                {derivedCascadeIds.length > 0
                  ? t('drawer.delete.summary', {
                      count: derivedCascadeIds.length,
                    })
                  : t('drawer.delete.singleSummary')}
              </p>
              {derivedCascadeIds.length > 0 && (
                <ul className={css.cascadeList} data-apsis-cascade-list="true">
                  {derivedCascadeIds.map(cid => (
                    <li key={cid} className={css.cascadeItem}>
                      {sessionTitleById.get(cid) ??
                        sessionTitleById.get(normalizeApsisSessionId(cid)) ??
                        cid}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )
        })() : null}

        {deleteModal.errorMessage && (
          <p className={css.dialogError} role="alert" data-apsis-delete-error="true">
            {deleteModal.errorMessage}
          </p>
        )}

        <div className={css.dialogActions}>
          <button
            type="button"
            className={css.dialogCancelBtn}
            disabled={deleteModal.phase === 'deleting'}
            onClick={closeDeleteModal}
          >
            {t('drawer.delete.cancel')}
          </button>
          <button
            type="button"
            className={css.dialogConfirmBtn}
            data-apsis-delete-confirm="true"
            disabled={
              deleteModal.phase !== 'ready' ||
              !deleteModal.preview ||
              deleteModal.preview.isLive
            }
            onClick={() => {
              void handleConfirmDelete()
            }}
          >
            {deleteModal.phase === 'deleting'
              ? t('drawer.delete.deleting')
              : t('drawer.delete.confirm')}
          </button>
        </div>
      </div>
    </div>
  ) : null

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
          {activeCharacterId && (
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
            aria-label={t('rail.newSession')}
            title={t('drawer.newChat')}
            onClick={() => onNewSession?.(activeCharacterId)}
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

      {/* Search bar + Time/Workspace grouping toggle */}
      <div className={css.searchRow}>
        <div className={css.searchBox}>
          {SEARCH_ICON}
          <input
            type="search"
            className={css.queryInput}
            data-apsis-drawer-search="true"
            value={query}
            placeholder={t('drawer.search.placeholder')}
            aria-label={t('drawer.search.placeholder')}
            onChange={event => setQuery(event.target.value)}
          />
          {query.length > 0 && (
            <button
              type="button"
              className={css.searchClearBtn}
              aria-label={t('drawer.search.clear')}
              title={t('drawer.search.clear')}
              onClick={() => setQuery('')}
            >
              {CLOSE_ICON}
            </button>
          )}
        </div>

        <button
          type="button"
          className={css.groupToggle}
          data-apsis-group-toggle="true"
          onClick={toggleGroupMode}
        >
          {effectiveGroupMode === 'time' ? t('drawer.group.time') : t('drawer.group.workspace')}
        </button>
      </div>

      {/* Non-blocking inline feedback when active or live deletion is intercepted */}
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
      <div className={css.list} role="list" data-apsis-session-list="true">
        {groups.length === 0 && archivedSessions.length === 0 ? (
          <div className={css.emptyState} data-apsis-drawer-empty="true">
            {query.trim().length > 0 ? t('drawer.search.empty') : t('drawer.empty')}
          </div>
        ) : (
          <>
            {groups.map(group => {
              const heading =
                group.kind === 'time' && group.timeBucket
                  ? t(timeBucketLocaleKey(group.timeBucket))
                  : group.label || t('drawer.workspace.unassigned')

              return (
                <div key={group.id} className={css.groupBlock} data-apsis-group-id={group.id}>
                  <div className={css.groupTitle}>
                    <span>{heading}</span>
                    <span className={css.groupCount}>{group.sessions.length}</span>
                  </div>

                  {group.sessions.map(session => {
                    const isActive =
                      normalizedActiveId.length > 0 &&
                      normalizeApsisSessionId(session.id) === normalizedActiveId
                    const isRenaming = renamingId === session.id
                    const titleText = session.title?.trim() || t('drawer.untitled')
                    const isTaskLike =
                      session.modeKind === 'task' || session.modeKind === 'creator'
                    const canHandoff = !isTaskLike && Boolean(onHandoffToTask)

                    return (
                      <div
                        key={session.id}
                        role="listitem"
                        className={cx(css.row, isActive && css.rowActive)}
                        data-apsis-session-row={session.id}
                        data-active={isActive ? 'true' : 'false'}
                        data-running={session.running ? 'true' : 'false'}
                        data-pinned={session.pinned ? 'true' : 'false'}
                        data-trigger-unread={session.hasUnreadTrigger ? 'true' : undefined}
                        onPointerEnter={onHoverSession ? () => onHoverSession(session.id) : undefined}
                        onPointerLeave={onHoverSession ? () => onHoverSession(null) : undefined}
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
                              aria-current={isActive ? 'page' : undefined}
                              onClick={() => onSelectSession?.(session.id)}
                            >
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
                              <span className={css.rowMain}>
                                <span className={css.rowTitle}>{titleText}</span>
                                {(session.isFork ||
                                  isTaskLike ||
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
                                    {isTaskLike && (
                                      <span className={cx(css.badge, css.badgeTask)}>
                                        {t('drawer.badge.task')}
                                      </span>
                                    )}
                                    {session.pinned && (
                                      <span className={css.badge}>{t('drawer.action.pin')}</span>
                                    )}
                                  </span>
                                )}
                              </span>
                            </button>

                            <div className={css.rowActions} role="group" aria-label={titleText}>
                              {onTogglePinSession && (
                                <button
                                  type="button"
                                  className={cx(css.actBtn, session.pinned && css.actBtnOn)}
                                  data-apsis-row-action="pin"
                                  aria-label={
                                    session.pinned
                                      ? t('drawer.action.unpin')
                                      : t('drawer.action.pin')
                                  }
                                  title={
                                    session.pinned
                                      ? t('drawer.action.unpin')
                                      : t('drawer.action.pin')
                                  }
                                  onClick={() => {
                                    void onTogglePinSession(session.id, !session.pinned)
                                  }}
                                >
                                  {PIN_ICON}
                                </button>
                              )}
                              {onRenameSession && (
                                <button
                                  type="button"
                                  className={css.actBtn}
                                  data-apsis-row-action="rename"
                                  aria-label={t('drawer.action.rename')}
                                  title={t('drawer.action.rename')}
                                  onClick={() => startRename(session)}
                                >
                                  {RENAME_ICON}
                                </button>
                              )}
                              {onForkSession && (
                                <button
                                  type="button"
                                  className={css.actBtn}
                                  data-apsis-row-action="fork"
                                  aria-label={t('drawer.action.fork')}
                                  title={t('drawer.action.fork')}
                                  onClick={() => {
                                    void onForkSession(session.id)
                                  }}
                                >
                                  {FORK_ICON}
                                </button>
                              )}
                              {canHandoff && (
                                <button
                                  type="button"
                                  className={css.actBtn}
                                  data-apsis-row-action="handoff"
                                  aria-label={t('drawer.action.handoffTask')}
                                  title={t('drawer.action.handoffTask')}
                                  onClick={() => {
                                    void onHandoffToTask?.(session.id)
                                  }}
                                >
                                  {HANDOFF_ICON}
                                </button>
                              )}
                              {onArchiveSession && (
                                <button
                                  type="button"
                                  className={css.actBtn}
                                  data-apsis-row-action="archive"
                                  aria-label={t('drawer.action.archive')}
                                  title={t('drawer.action.archive')}
                                  onClick={() => {
                                    void onArchiveSession(session.id)
                                  }}
                                >
                                  {ARCHIVE_ICON}
                                </button>
                              )}
                              {(previewDeleteSession || deleteSession) && (
                                <button
                                  type="button"
                                  className={cx(css.actBtn, css.actBtnDanger)}
                                  data-apsis-row-action="delete"
                                  aria-label={t('drawer.action.delete')}
                                  title={t('drawer.action.delete')}
                                  onClick={() => requestDelete(session)}
                                >
                                  {DELETE_ICON}
                                </button>
                              )}
                            </div>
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
                      return (
                        <div
                          key={session.id}
                          role="listitem"
                          className={cx(css.row, css.rowArchived)}
                          data-apsis-session-row={session.id}
                          data-archived="true"
                          data-active="false"
                          data-running={session.running ? 'true' : 'false'}
                          onPointerEnter={onHoverSession ? () => onHoverSession(session.id) : undefined}
                          onPointerLeave={onHoverSession ? () => onHoverSession(null) : undefined}
                        >
                          <button
                            type="button"
                            className={css.rowTrigger}
                            title={t('drawer.action.inspectArchived')}
                            onClick={() => setInspectedArchivedId(session.id)}
                          >
                            <span className={css.statusDot} aria-hidden="true" />
                            <span className={css.rowMain}>
                              <span className={css.rowTitle}>{titleText}</span>
                              <span className={css.rowMeta}>
                                <span className={cx(css.badge, css.badgeArchived)}>
                                  {t('drawer.archived.badge')}
                                </span>
                              </span>
                            </span>
                          </button>

                          <div className={css.rowActions} role="group" aria-label={titleText}>
                            {onUnarchiveSession && (
                              <button
                                type="button"
                                className={css.actBtn}
                                data-apsis-row-action="unarchive"
                                aria-label={t('drawer.action.unarchive')}
                                title={t('drawer.action.unarchive')}
                                onClick={() => {
                                  void onUnarchiveSession(session.id)
                                }}
                              >
                                {UNARCHIVE_ICON}
                              </button>
                            )}
                            {(previewDeleteSession || deleteSession) && (
                              <button
                                type="button"
                                className={cx(css.actBtn, css.actBtnDanger)}
                                data-apsis-row-action="delete"
                                aria-label={t('drawer.action.deletePermanent')}
                                title={t('drawer.action.deletePermanent')}
                                onClick={() => requestDelete(session)}
                              >
                                {DELETE_ICON}
                              </button>
                            )}
                          </div>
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
            previewDeleteSession || deleteSession ? session => requestDelete(session) : undefined
          }
          onClose={() => setInspectedArchivedId(null)}
          themeAttr={resolveThemeAttr()}
          portalDialog={portalDialog}
          t={t}
        />
      )}

      {deleteDialogNode &&
        (portalDialog && typeof document !== 'undefined' && document.body
          ? createPortal(deleteDialogNode, document.body)
          : deleteDialogNode)}
    </div>
  )
}
