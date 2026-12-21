import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  getLoungeArchiveBridgeSnapshot,
  isLoungeRoomArchived,
  normalizeApsisSessionId,
  subscribeLoungeArchiveBridge,
} from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import {
  getSharedApsisDraftStore,
  type ApsisDraftStore,
} from '../../navigation/draft-store.js'
import { MemoryConfirmModal } from '../../memory-page/components/MemoryPageShared.js'
import {
  ApsisPageCloseButton,
  SettingsBanner,
  SettingsButton,
  usePageEscapeToClose,
} from '../../settings/components/SettingsControls.js'
import {
  isRoomRelayActive,
  resolveLoungeDeepLink,
  type HostObservable,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeCreateInput,
  type LoungeDeepLinkEnvelope,
  type LoungeDeepLinkTarget,
  type LoungeMessage,
  type LoungeRoomSummary,
  type LoungeRosterUpdateInput,
} from '../types.js'
import type { LoungeRightbarBridge } from '../lounge-rightbar-bridge.js'
import { LoungeComposer } from './LoungeComposer.js'
import { LoungeCreateView } from './LoungeCreateView.js'
import { LoungeHeader } from './LoungeHeader.js'
import { LoungeMessageStream } from './LoungeMessageStream.js'
import { LoungeRelayBar } from './LoungeRelayBar.js'
import { LoungeRoomDrawer } from './LoungeRoomDrawer.js'
import { LoungeRoomList } from './LoungeRoomList.js'
import {
  cx,
  formatLoungeError,
  ImageLightboxModal,
  isDefaultHumanPlaceholder,
  markLoungeRoomDraftDeleted,
  useLoungeState,
  useLoungeTranslator,
  type ImageLightboxTarget,
} from './LoungeShared.js'
import css from './ApsisLoungePage.module.css'

const SUCCESS_BANNER_TIMEOUT_MS = 3500
const INFO_BANNER_TIMEOUT_MS = 4000
const NOOP_UNSUB = (): void => {}
const NOOP_SUB = (): (() => void) => NOOP_UNSUB
const NULL_ENVELOPE = (): LoungeDeepLinkEnvelope | null => null

function isDeepLinkObservable(
  value: HostObservable<LoungeDeepLinkEnvelope | null> | LoungeDeepLinkTarget | null | undefined,
): value is HostObservable<LoungeDeepLinkEnvelope | null> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'subscribe' in value &&
    typeof value.subscribe === 'function' &&
    'getSnapshot' in value &&
    typeof value.getSnapshot === 'function'
  )
}

interface LoungeNotice {
  readonly tone: 'info' | 'success' | 'warn' | 'danger'
  readonly message: string
}

type PendingNavigationAction =
  | { readonly kind: 'select-room'; readonly room: LoungeRoomSummary }
  | { readonly kind: 'start-create' }
  | { readonly kind: 'deep-link'; readonly target: LoungeDeepLinkTarget }
  | { readonly kind: 'open-user-personas' }
  | { readonly kind: 'archive-room'; readonly sessionId: string }
  | { readonly kind: 'start-rename'; readonly room: LoungeRoomSummary }
  | { readonly kind: 'close-drawer' }

interface CompactTargetRoom {
  readonly sessionId: string
  readonly title: string
}

interface PendingRetryEntry {
  readonly sessionId: string
  readonly messageId: string
  readonly agentId?: string
  readonly minErrorSeq: number
  readonly minRelaySyncSeq: number
  readonly accepted: boolean
  readonly sawActive: boolean
  readonly sawPendingInRelay: boolean
}

export interface ApsisLoungePageProps {
  readonly adapter: LoungeAdapter
  readonly t?: ShellTranslate
  readonly draftStore?: ApsisDraftStore
  readonly deepLink?:
    | HostObservable<LoungeDeepLinkEnvelope | null>
    | LoungeDeepLinkTarget
    | null
  readonly onConsumeDeepLink?: (seq: number) => void
  readonly onOpenUserPersonas?: () => void
  readonly onMinimizeToAtlas?: (sessionId: string) => void
  readonly archivedSessionIds?: ReadonlySet<string>
  readonly onArchiveRoom?: (sessionId: string) => Promise<void>
  readonly onUnarchiveRoom?: (sessionId: string) => Promise<void>
  readonly onClose?: () => void
  /** When true (unified Focus single-chat shell mode), omits the legacy internal `LoungeRoomList` sidebar because rooms live in `ApsisSessionDrawer`. */
  readonly hideRoomList?: boolean
  /** Optional host Rightbar bridge: when supplied, projects Lounge room settings directly into `ApsisShellFrame`'s standard crystal-glass Rightbar. */
  readonly rightbarBridge?: LoungeRightbarBridge
  readonly initialDrawerOpen?: boolean
  readonly initialCreateMode?: boolean
  readonly initialMentionOpen?: boolean
  readonly initialHideIdentityModalOpen?: boolean
  readonly className?: string
}

export function ApsisLoungePage({
  adapter,
  t: explicitT,
  draftStore: providedDraftStore,
  deepLink,
  onConsumeDeepLink,
  onOpenUserPersonas,
  onMinimizeToAtlas,
  archivedSessionIds: explicitArchivedIds,
  onArchiveRoom: explicitArchiveRoom,
  onUnarchiveRoom: explicitUnarchiveRoom,
  onClose,
  hideRoomList = false,
  rightbarBridge,
  initialDrawerOpen = false,
  initialCreateMode = false,
  initialMentionOpen = false,
  initialHideIdentityModalOpen = false,
  className,
}: ApsisLoungePageProps): ReactNode {
  const snapshot = useLoungeState(adapter)
  const t = useLoungeTranslator(adapter, explicitT)
  const draftStore = useMemo(
    () => providedDraftStore ?? getSharedApsisDraftStore(),
    [providedDraftStore],
  )
  const draftSnapshot = useSyncExternalStore(
    draftStore.state.subscribe,
    draftStore.state.getSnapshot,
    draftStore.state.getSnapshot,
  )
  const archiveBridge = useSyncExternalStore(
    subscribeLoungeArchiveBridge,
    getLoungeArchiveBridgeSnapshot,
    getLoungeArchiveBridgeSnapshot,
  )

  const archivedSessionIds = explicitArchivedIds ?? archiveBridge.archivedSessionIds
  const archiveRoomFn = explicitArchiveRoom ?? archiveBridge.archiveRoom
  const unarchiveRoomFn = explicitUnarchiveRoom ?? archiveBridge.unarchiveRoom

  const deepLinkObs = isDeepLinkObservable(deepLink) ? deepLink : null
  const subscribeDeepLink = useCallback(
    (listener: () => void) => (deepLinkObs ? deepLinkObs.subscribe(listener) : NOOP_SUB()),
    [deepLinkObs],
  )
  const getDeepLinkSnap = useCallback(
    () => (deepLinkObs ? deepLinkObs.getSnapshot() : NULL_ENVELOPE()),
    [deepLinkObs],
  )
  const deepLinkEnvelope = useSyncExternalStore(
    subscribeDeepLink,
    getDeepLinkSnap,
    getDeepLinkSnap,
  )

  const [createMode, setCreateMode] = useState<boolean>(initialCreateMode)
  const [drawerOpen, setDrawerOpen] = useState<boolean>(
    Boolean(initialDrawerOpen || (initialHideIdentityModalOpen && !initialCreateMode)),
  )
  const [drawerCloseRequestSeq, setDrawerCloseRequestSeq] = useState(0)
  const [drawerDirty, setDrawerDirty] = useState(false)
  const [pendingNavAction, setPendingNavAction] = useState<PendingNavigationAction | null>(null)
  const [pendingRenameRoomId, setPendingRenameRoomId] = useState<string | null>(null)
  const [openingRoomId, setOpeningRoomId] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [createSubmitError, setCreateSubmitError] = useState<string | null>(null)
  const [savingDrawer, setSavingDrawer] = useState(false)
  const [savingHideHuman, setSavingHideHuman] = useState(false)
  const [pendingRetries, setPendingRetries] = useState<readonly PendingRetryEntry[]>([])
  const [compacting, setCompacting] = useState(false)
  const [compactTargetRoom, setCompactTargetRoom] = useState<CompactTargetRoom | null>(null)
  const [compactModalError, setCompactModalError] = useState<string | null>(null)
  const [deletingRoom, setDeletingRoom] = useState(false)
  const [deleteTargetRoom, setDeleteTargetRoom] = useState<LoungeRoomSummary | null>(null)
  const [deleteModalError, setDeleteModalError] = useState<string | null>(null)
  const [lightboxTarget, setLightboxTarget] = useState<ImageLightboxTarget | null>(null)
  const [notice, setNotice] = useState<LoungeNotice | null>(null)
  const [dismissedStreamErrorSig, setDismissedStreamErrorSig] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const workspaceRef = useRef<HTMLElement | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastConsumedSeqRef = useRef<number>(-1)
  const lastDirectLinkKeyRef = useRef<string | null>(null)
  const autoSelectedInitialRef = useRef(false)
  const selectionSeqRef = useRef(0)
  const navSeqRef = useRef(0)
  const lastNotifiedCancelSeqRef = useRef(0)

  // Priority Escape: when in create mode and existing rooms are available, return to the previous room before closing Lounge.
  const handlePageEscape = useCallback(() => {
    if (createMode && snapshot.rooms.length > 0) {
      navSeqRef.current += 1
      setCreateMode(false)
      setCreateSubmitError(null)
      return
    }
    onClose?.()
  }, [createMode, snapshot.rooms.length, onClose])

  usePageEscapeToClose(onClose || (createMode && snapshot.rooms.length > 0) ? handlePageEscape : undefined)

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearNoticeTimer()
    }
  }, [clearNoticeTimer])

  const dismissNotice = useCallback(() => {
    clearNoticeTimer()
    setNotice(null)
  }, [clearNoticeTimer])

  const showNotice = useCallback(
    (tone: LoungeNotice['tone'], message: string) => {
      clearNoticeTimer()
      if (!mountedRef.current) return
      setNotice({ tone, message })
      if (tone === 'success' || tone === 'info') {
        const timeoutMs = tone === 'success' ? SUCCESS_BANNER_TIMEOUT_MS : INFO_BANNER_TIMEOUT_MS
        noticeTimerRef.current = setTimeout(() => {
          noticeTimerRef.current = null
          if (mountedRef.current) {
            setNotice(null)
          }
        }, timeoutMs)
      }
    },
    [clearNoticeTimer],
  )

  const nonArchivedRooms = useMemo(
    () =>
      snapshot.rooms.filter(
        room => !isLoungeRoomArchived(room.sessionId, archivedSessionIds),
      ),
    [snapshot.rooms, archivedSessionIds],
  )

  const activeRoom = useMemo<LoungeRoomSummary | null>(() => {
    if (snapshot.rooms.length === 0) return null
    if (snapshot.activeRoomId) {
      const wantedNorm = normalizeApsisSessionId(snapshot.activeRoomId)
      const matched = snapshot.rooms.find(
        room => normalizeApsisSessionId(room.sessionId) === wantedNorm,
      )
      if (matched) return matched
    }
    return nonArchivedRooms[0] ?? snapshot.rooms[0] ?? null
  }, [snapshot.rooms, snapshot.activeRoomId, nonArchivedRooms])

  const activeTimeline = useMemo(() => {
    if (!activeRoom) return undefined
    const direct = snapshot.timelines[activeRoom.sessionId]
    if (direct) return direct
    const norm = normalizeApsisSessionId(activeRoom.sessionId)
    for (const [key, value] of Object.entries(snapshot.timelines)) {
      if (normalizeApsisSessionId(key) === norm) return value
    }
    return undefined
  }, [activeRoom, snapshot.timelines])

  // Track live UI & room state in refs so async callbacks (e.g. archive, delete, create, retry) never act on stale closures.
  const roomsRef = useRef<readonly LoungeRoomSummary[]>(snapshot.rooms)
  roomsRef.current = snapshot.rooms
  const activeRoomIdRef = useRef<string | null>(activeRoom?.sessionId ?? null)
  activeRoomIdRef.current = activeRoom?.sessionId ?? null
  const nonArchivedRoomsRef = useRef<readonly LoungeRoomSummary[]>(nonArchivedRooms)
  nonArchivedRoomsRef.current = nonArchivedRooms
  const createModeRef = useRef<boolean>(createMode)
  createModeRef.current = createMode
  const drawerOpenRef = useRef<boolean>(drawerOpen)
  drawerOpenRef.current = drawerOpen
  const drawerDirtyRef = useRef<boolean>(drawerDirty)
  drawerDirtyRef.current = drawerDirty
  const drawerOwnerRoomNormRef = useRef<string>(
    drawerOpen && activeRoom ? normalizeApsisSessionId(activeRoom.sessionId) : '',
  )
  const knownRoomNormsRef = useRef<Set<string>>(
    new Set(
      snapshot.available && snapshot.roomsAuthoritative !== false
        ? snapshot.rooms.map(r => normalizeApsisSessionId(r.sessionId)).filter(Boolean)
        : [],
    ),
  )

  // B-P1-03, R3-B-P1-03, R4-B-P1-01 & R4-B-P1-02: Auto-dismiss frozen modals, clean up drafts ONLY
  // on authoritative available snapshots (never on hot-disable!), and keep `drawerOwnerRoomNormRef`
  // aligned across normal room switches so deleting an old room never closes the new room's drawer.
  const prevActiveRoomIdRef = useRef<string | null>(activeRoom?.sessionId ?? null)
  useEffect(() => {
    const activeNorm = activeRoom ? normalizeApsisSessionId(activeRoom.sessionId) : ''
    const prevNorm = prevActiveRoomIdRef.current
      ? normalizeApsisSessionId(prevActiveRoomIdRef.current)
      : ''
    const roomNorms = new Set(snapshot.rooms.map(r => normalizeApsisSessionId(r.sessionId)).filter(Boolean))
    const authoritativeRooms = snapshot.available && snapshot.roomsAuthoritative !== false

    let closedDrawerForVanishedOwner = false
    if (authoritativeRooms) {
      for (const prevRoomNorm of knownRoomNormsRef.current) {
        if (!roomNorms.has(prevRoomNorm)) {
          markLoungeRoomDraftDeleted(draftStore, prevRoomNorm)
          draftStore.clearLoungeDraft(prevRoomNorm)
          if (
            drawerOwnerRoomNormRef.current === prevRoomNorm &&
            (activeNorm === '' || activeNorm === prevRoomNorm || prevNorm === prevRoomNorm)
          ) {
            drawerOwnerRoomNormRef.current = ''
            drawerOpenRef.current = false
            setDrawerOpen(false)
            closedDrawerForVanishedOwner = true
          }
        }
      }
      knownRoomNormsRef.current = roomNorms
    }

    if (compactTargetRoom) {
      const targetNorm = normalizeApsisSessionId(compactTargetRoom.sessionId)
      if ((authoritativeRooms && !roomNorms.has(targetNorm)) || (activeNorm && targetNorm !== activeNorm)) {
        setCompactTargetRoom(null)
        setCompactModalError(null)
      }
    }
    if (deleteTargetRoom) {
      const delNorm = normalizeApsisSessionId(deleteTargetRoom.sessionId)
      if (authoritativeRooms && !roomNorms.has(delNorm)) {
        setDeleteTargetRoom(null)
        setDeleteModalError(null)
      }
    }

    if (prevNorm !== activeNorm) {
      prevActiveRoomIdRef.current = activeRoom?.sessionId ?? null
      setDrawerDirty(false)
      setPendingNavAction(null)
      setDismissedStreamErrorSig(null)
      // R4-B-P1-02: Migrate open drawer ownership to the newly active room on normal room switches
      // (unless the drawer was just closed because the previous room vanished).
      if (!closedDrawerForVanishedOwner && drawerOpenRef.current) {
        drawerOwnerRoomNormRef.current = activeNorm
      }
    }
  }, [
    snapshot.available,
    snapshot.roomsAuthoritative,
    snapshot.rooms,
    activeRoom,
    compactTargetRoom,
    deleteTargetRoom,
    draftStore,
  ])

  // R4-B-P3-02: Clear local dismissed signature whenever streamError clears so repeated errors resurface.
  useEffect(() => {
    if (!activeTimeline?.streamError) {
      setDismissedStreamErrorSig(null)
    }
  }, [activeTimeline?.streamError])

  // R3-B-P2-04: Emit a gentle auto-fading notice when a retry is cancelled (`APSIS_GROUP_RETRY_CANCELLED`)
  // instead of sticking a permanent danger banner.
  useEffect(() => {
    const errors = activeTimeline?.recentStreamErrors
    if (!errors || errors.length === 0) return
    let maxCancelSeq = lastNotifiedCancelSeqRef.current
    for (const ev of errors) {
      if (ev.code === 'APSIS_GROUP_RETRY_CANCELLED' && ev.seq > maxCancelSeq) {
        maxCancelSeq = ev.seq
      }
    }
    if (maxCancelSeq > lastNotifiedCancelSeqRef.current) {
      lastNotifiedCancelSeqRef.current = maxCancelSeq
      showNotice('info', t('lounge.status.retryCancelled'))
    }
  }, [activeTimeline?.recentStreamErrors, showNotice, t])

  // B-P2-04, R2-P2-05 & R3-B-P2-02: Track pending retries until the retried message commits (`retryOfMessageId`),
  // a matching room SSE error/cancellation arrives (`recentStreamErrors`), authoritative `relay.pendingRetryMessageIds`
  // clears after accept/reconnect/room-return, or the relay cycle finishes.
  useEffect(() => {
    if (pendingRetries.length === 0) return
    setPendingRetries(prev => {
      if (prev.length === 0) return prev
      let changed = false
      const next: PendingRetryEntry[] = []
      for (const entry of prev) {
        const entryNorm = normalizeApsisSessionId(entry.sessionId)
        const room = snapshot.rooms.find(r => normalizeApsisSessionId(r.sessionId) === entryNorm)
        if (!room) {
          changed = true
          continue
        }
        const tl =
          snapshot.timelines[room.sessionId] ??
          Object.entries(snapshot.timelines).find(
            ([k]) => normalizeApsisSessionId(k) === entryNorm,
          )?.[1]
        const committedRetry = Boolean(
          tl?.messages.some(m => m.speaker?.retryOfMessageId === entry.messageId),
        )
        if (committedRetry) {
          changed = true
          continue
        }
        const matchedStreamError = Boolean(
          tl?.recentStreamErrors?.some(errEv => {
            if (errEv.seq <= entry.minErrorSeq) return false
            if (errEv.retryOfMessageId) {
              return errEv.retryOfMessageId === entry.messageId
            }
            return Boolean(errEv.agentId && entry.agentId && errEv.agentId === entry.agentId)
          }),
        )
        if (matchedStreamError) {
          changed = true
          continue
        }
        const activeNow = isRoomRelayActive(room.relay)
        const authPendingIds = room.relay.pendingRetryMessageIds
        const hasAuthPending = Array.isArray(authPendingIds)
        const listedAsPending = hasAuthPending && authPendingIds.includes(entry.messageId)
        const currentRelaySyncSeq = tl?.relaySyncSeq ?? 0

        if (listedAsPending) {
          if (!entry.sawPendingInRelay || (activeNow && !entry.sawActive)) {
            changed = true
            next.push({
              ...entry,
              sawPendingInRelay: true,
              sawActive: entry.sawActive || activeNow,
            })
          } else {
            next.push(entry)
          }
          continue
        }

        if (hasAuthPending && !activeNow) {
          // Authoritative server list does NOT include this retry: unlock if it was previously listed as pending
          // OR if a fresh post-accept SSE relay_phase (e.g. reconnect / room switch back) confirmed idle `[]`.
          if (entry.sawPendingInRelay || (entry.accepted && currentRelaySyncSeq > entry.minRelaySyncSeq)) {
            changed = true
            continue
          }
        }

        if (entry.sawActive && !activeNow) {
          changed = true
          continue
        }
        if (activeNow && !entry.sawActive) {
          changed = true
          next.push({ ...entry, sawActive: true })
          continue
        }
        next.push(entry)
      }
      return changed ? next : prev
    })
  }, [pendingRetries, snapshot.rooms, snapshot.timelines])

  const pendingRetryIdsForActiveRoom = useMemo(() => {
    const ids = new Set<string>()
    if (!activeRoom) return ids
    // R4-B-P2-02: Include server-authoritative `pendingRetryMessageIds` directly so fresh mounts
    // and alternate tabs immediately honor in-flight retries.
    if (Array.isArray(activeRoom.relay.pendingRetryMessageIds)) {
      for (const id of activeRoom.relay.pendingRetryMessageIds) {
        ids.add(id)
      }
    }
    const activeNorm = normalizeApsisSessionId(activeRoom.sessionId)
    for (const entry of pendingRetries) {
      if (normalizeApsisSessionId(entry.sessionId) === activeNorm) {
        ids.add(entry.messageId)
      }
    }
    return ids
  }, [activeRoom, pendingRetries])

  const activateRoom = useCallback(
    async (room: LoungeRoomSummary, opts?: { readonly forceRefresh?: boolean }): Promise<void> => {
      const seq = ++selectionSeqRef.current
      if (!opts?.forceRefresh) {
        navSeqRef.current += 1
        if (drawerOpenRef.current) {
          drawerOwnerRoomNormRef.current = normalizeApsisSessionId(room.sessionId)
        }
      }
      createModeRef.current = false
      setCreateMode(false)
      setCreateSubmitError(null)
      setCompactTargetRoom(null)
      setDeleteTargetRoom(null)
      setPendingNavAction(null)
      const isCold = room.state === 'indexed'
      setOpeningRoomId(isCold ? room.sessionId : null)
      try {
        if (opts?.forceRefresh) {
          await adapter.selectRoom(room.sessionId, { forceRefresh: true })
        } else {
          await adapter.selectRoom(room.sessionId)
        }
      } catch (err) {
        if (mountedRef.current && selectionSeqRef.current === seq) {
          showNotice('danger', formatLoungeError(err, t))
        }
      } finally {
        if (mountedRef.current) {
          setOpeningRoomId(prev => (prev === room.sessionId ? null : prev))
        }
      }
    },
    [adapter, showNotice, t],
  )

  const requestSelectRoom = useCallback(
    (room: LoungeRoomSummary) => {
      if (
        drawerOpen &&
        drawerDirty &&
        activeRoom &&
        normalizeApsisSessionId(room.sessionId) !== normalizeApsisSessionId(activeRoom.sessionId)
      ) {
        setPendingNavAction({ kind: 'select-room', room })
        return
      }
      void activateRoom(room)
    },
    [drawerOpen, drawerDirty, activeRoom, activateRoom],
  )

  const executeDeepLinkTarget = useCallback(
    (target: LoungeDeepLinkTarget) => {
      const resolved = resolveLoungeDeepLink(target, snapshot.rooms)
      if (resolved.mode === 'create') {
        navSeqRef.current += 1
        createModeRef.current = true
        drawerOwnerRoomNormRef.current = ''
        drawerOpenRef.current = false
        setCreateMode(true)
        setCreateSubmitError(null)
        setDrawerOpen(false)
        setPendingNavAction(null)
        return
      }
      const targetSessionId = resolved.sessionId ?? target.sessionId?.trim() ?? null
      const norm = targetSessionId ? normalizeApsisSessionId(targetSessionId) : ''
      const activeNorm = activeRoom ? normalizeApsisSessionId(activeRoom.sessionId) : ''
      const isSameActiveRoom = !createModeRef.current && norm.length > 0 && norm === activeNorm

      createModeRef.current = false
      setCreateMode(false)
      setCreateSubmitError(null)
      setPendingNavAction(null)
      // R2-P1-02: Never silently close an open dirty drawer when a same-room deep link arrives.
      if (!isSameActiveRoom) {
        drawerOwnerRoomNormRef.current = resolved.openDrawer ? norm : ''
        drawerOpenRef.current = resolved.openDrawer
        setDrawerOpen(resolved.openDrawer)
      } else if (resolved.openDrawer) {
        drawerOwnerRoomNormRef.current = norm
        drawerOpenRef.current = true
        setDrawerOpen(true)
      } else if (!(drawerOpenRef.current && drawerDirtyRef.current)) {
        drawerOwnerRoomNormRef.current = ''
        drawerOpenRef.current = false
        setDrawerOpen(false)
      }
      if (!targetSessionId) return
      const matched = snapshot.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (matched) {
        void activateRoom(matched)
      } else {
        navSeqRef.current += 1
        void adapter.selectRoom(targetSessionId).catch(err => {
          showNotice('danger', formatLoungeError(err, t))
        })
      }
    },
    [snapshot.rooms, activeRoom, activateRoom, adapter, showNotice, t],
  )

  // B-P1-02 & R2-P1-02: Cross-room, create-mode, or explicit drawer-close deep links honor dirty drawer confirmation.
  const applyDeepLinkTarget = useCallback(
    (target: LoungeDeepLinkTarget) => {
      if (drawerOpen && drawerDirty) {
        const resolved = resolveLoungeDeepLink(target, snapshot.rooms)
        const targetNorm = normalizeApsisSessionId(resolved.sessionId ?? target.sessionId ?? '')
        const activeNorm = activeRoom ? normalizeApsisSessionId(activeRoom.sessionId) : ''
        const leavesCurrentRoom =
          resolved.mode === 'create' || (targetNorm.length > 0 && targetNorm !== activeNorm)
        const explicitlyClosesDirtyDrawer = target.openDrawer === false
        if (leavesCurrentRoom || explicitlyClosesDirtyDrawer) {
          setPendingNavAction({ kind: 'deep-link', target })
          return
        }
      }
      executeDeepLinkTarget(target)
    },
    [drawerOpen, drawerDirty, snapshot.rooms, activeRoom, executeDeepLinkTarget],
  )

  // Consume observable deep-link envelopes (live shell path).
  useEffect(() => {
    if (!deepLinkEnvelope) return
    if (deepLinkEnvelope.seq === lastConsumedSeqRef.current) return
    lastConsumedSeqRef.current = deepLinkEnvelope.seq
    applyDeepLinkTarget(deepLinkEnvelope.target)
    onConsumeDeepLink?.(deepLinkEnvelope.seq)
  }, [deepLinkEnvelope, applyDeepLinkTarget, onConsumeDeepLink])

  // Consume direct object deep-link targets (standalone/test path).
  const directDeepLink: LoungeDeepLinkTarget | null =
    deepLink && !isDeepLinkObservable(deepLink) ? deepLink : null
  useEffect(() => {
    if (!directDeepLink) {
      lastDirectLinkKeyRef.current = null
      return
    }
    // R3-B-P3-01: Preserve tri-state `openDrawer` (`undefined` / `false` / `true`) in dedup signature.
    const openDrawerSig =
      directDeepLink.openDrawer === undefined
        ? 'undefined'
        : directDeepLink.openDrawer
          ? 'true'
          : 'false'
    const sig = `${directDeepLink.mode ?? 'room'}|${directDeepLink.sessionId ?? ''}|${openDrawerSig}`
    if (lastDirectLinkKeyRef.current === sig) return
    lastDirectLinkKeyRef.current = sig
    applyDeepLinkTarget(directDeepLink)
    onConsumeDeepLink?.(0)
  }, [directDeepLink, applyDeepLinkTarget, onConsumeDeepLink])

  // Auto-select first active (non-archived) room once when available and no active room is bound.
  useEffect(() => {
    if (autoSelectedInitialRef.current) return
    if (!snapshot.available || createMode || snapshot.rooms.length === 0) return
    if (snapshot.activeRoomId) {
      autoSelectedInitialRef.current = true
      return
    }
    if (deepLinkEnvelope || directDeepLink) return
    autoSelectedInitialRef.current = true
    const first = nonArchivedRooms[0] ?? snapshot.rooms[0]
    if (first) {
      void activateRoom(first)
    }
  }, [
    snapshot.available,
    snapshot.rooms,
    snapshot.activeRoomId,
    nonArchivedRooms,
    createMode,
    deepLinkEnvelope,
    directDeepLink,
    activateRoom,
  ])

  const handleRefresh = useCallback(() => {
    if (refreshing) return
    setRefreshing(true)
    void adapter
      .refresh()
      .catch(err => {
        showNotice('danger', formatLoungeError(err, t))
      })
      .finally(() => {
        if (mountedRef.current) {
          setRefreshing(false)
        }
      })
  }, [adapter, refreshing, showNotice, t])

  const handleStartCreate = useCallback(() => {
    if (drawerOpen && drawerDirty) {
      setPendingNavAction({ kind: 'start-create' })
      return
    }
    navSeqRef.current += 1
    createModeRef.current = true
    drawerOwnerRoomNormRef.current = ''
    drawerOpenRef.current = false
    setDrawerOpen(false)
    setCreateSubmitError(null)
    setCreateMode(true)
  }, [drawerOpen, drawerDirty])

  // R3-B-P2-05: Header members/settings button honors dirty-drawer confirmation instead of blindly closing.
  const handleToggleDrawer = useCallback(() => {
    if (drawerOpen) {
      if (drawerDirty) {
        setPendingNavAction({ kind: 'close-drawer' })
        return
      }
      drawerOwnerRoomNormRef.current = ''
      drawerOpenRef.current = false
      setDrawerOpen(false)
      return
    }
    drawerOwnerRoomNormRef.current = activeRoom
      ? normalizeApsisSessionId(activeRoom.sessionId)
      : ''
    drawerOpenRef.current = true
    setDrawerOpen(true)
  }, [drawerOpen, drawerDirty, activeRoom])

  const handleRequestOpenUserPersonas = useCallback(() => {
    if (!onOpenUserPersonas) return
    if (drawerOpen && drawerDirty) {
      setPendingNavAction({ kind: 'open-user-personas' })
      return
    }
    onOpenUserPersonas()
  }, [onOpenUserPersonas, drawerOpen, drawerDirty])

  const handleBeforeStartRename = useCallback(
    (room: LoungeRoomSummary): boolean => {
      if (
        drawerOpen &&
        drawerDirty &&
        activeRoom &&
        normalizeApsisSessionId(room.sessionId) === normalizeApsisSessionId(activeRoom.sessionId)
      ) {
        setPendingNavAction({ kind: 'start-rename', room })
        return false
      }
      return true
    },
    [drawerOpen, drawerDirty, activeRoom],
  )

  const executeArchiveRoom = useCallback(
    (sessionId: string) => {
      if (!archiveRoomFn) return
      const roomNorm = normalizeApsisSessionId(sessionId)
      // R2-P2-06: Always re-verify the live room & relay busy state right before archiving.
      const liveRoom = roomsRef.current.find(
        r => normalizeApsisSessionId(r.sessionId) === roomNorm,
      )
      if (!liveRoom) {
        showNotice('warn', t('lounge.error.roomNotFound'))
        return
      }
      if (isRoomRelayActive(liveRoom.relay)) {
        showNotice('warn', t('lounge.error.roomBusy'))
        return
      }
      const startNavSeq = navSeqRef.current
      void Promise.resolve()
        .then(() => archiveRoomFn(liveRoom.sessionId))
        .then(() => {
          if (!mountedRef.current) return
          showNotice('info', t('lounge.sidebar.archivedNotice'))
          // R2-P1-03: Only close drawer & auto-switch rooms if the user has not navigated away,
          // entered create mode, or dirtied the drawer while the archive write was in flight.
          const currentActiveNorm = activeRoomIdRef.current
            ? normalizeApsisSessionId(activeRoomIdRef.current)
            : ''
          if (
            navSeqRef.current === startNavSeq &&
            !createModeRef.current &&
            !drawerDirtyRef.current &&
            currentActiveNorm === roomNorm
          ) {
            drawerOwnerRoomNormRef.current = ''
            drawerOpenRef.current = false
            setDrawerOpen(false)
            const nextActive = nonArchivedRoomsRef.current.find(
              r => normalizeApsisSessionId(r.sessionId) !== roomNorm,
            )
            if (nextActive) {
              void activateRoom(nextActive)
            }
          }
        })
        .catch(err => {
          if (mountedRef.current) {
            showNotice('danger', formatLoungeError(err, t))
          }
        })
    },
    [archiveRoomFn, activateRoom, showNotice, t],
  )

  const handleConfirmExternalDiscard = useCallback(() => {
    const action = pendingNavAction
    setPendingNavAction(null)
    drawerDirtyRef.current = false
    drawerOpenRef.current = false
    drawerOwnerRoomNormRef.current = ''
    setDrawerDirty(false)
    setDrawerOpen(false)
    if (!action) return
    switch (action.kind) {
      case 'start-create':
        navSeqRef.current += 1
        createModeRef.current = true
        setCreateSubmitError(null)
        setCreateMode(true)
        break
      case 'select-room':
        void activateRoom(action.room)
        break
      case 'deep-link':
        executeDeepLinkTarget(action.target)
        break
      case 'open-user-personas':
        onOpenUserPersonas?.()
        break
      case 'archive-room':
        executeArchiveRoom(action.sessionId)
        break
      case 'start-rename':
        setPendingRenameRoomId(action.room.sessionId)
        break
      case 'close-drawer':
        break
    }
  }, [
    pendingNavAction,
    activateRoom,
    executeDeepLinkTarget,
    onOpenUserPersonas,
    executeArchiveRoom,
  ])

  const handleCancelExternalDiscard = useCallback(() => {
    setPendingNavAction(null)
  }, [])

  const handleDrawerDirtyChange = useCallback((dirty: boolean) => {
    setDrawerDirty(dirty)
    if (!dirty) {
      setPendingNavAction(null)
    }
  }, [])

  // R3-B-P1-02: Only auto-activate the newly created room & exit create mode if the user has not
  // navigated to another room while `createRoom` was in flight.
  const handleCreateRoom = useCallback(
    async (input: LoungeCreateInput) => {
      const startNavSeq = navSeqRef.current
      const shouldActivate = (): boolean =>
        mountedRef.current && createModeRef.current && navSeqRef.current === startNavSeq
      setCreatingRoom(true)
      setCreateSubmitError(null)
      try {
        await adapter.createRoom(input, { shouldActivate })
        if (!mountedRef.current) return
        if (shouldActivate()) {
          navSeqRef.current += 1
          createModeRef.current = false
          drawerOwnerRoomNormRef.current = ''
          drawerOpenRef.current = false
          setCreateMode(false)
          setDrawerOpen(false)
        }
      } catch (err) {
        if (mountedRef.current && createModeRef.current && navSeqRef.current === startNavSeq) {
          setCreateSubmitError(formatLoungeError(err, t))
        }
      } finally {
        if (mountedRef.current) {
          setCreatingRoom(false)
        }
      }
    },
    [adapter, t],
  )

  const handleSendMessage = useCallback(
    async (text: string, attachments: readonly LoungeAttachmentDraft[]) => {
      if (!activeRoom) return
      try {
        await adapter.sendMessage({
          sessionId: activeRoom.sessionId,
          ...(text ? { text } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        })
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
        throw err
      }
    },
    [activeRoom, adapter, showNotice, t],
  )

  const handleStopRelay = useCallback(async () => {
    if (!activeRoom) return
    try {
      await adapter.stopRelay(activeRoom.sessionId, true)
      showNotice('info', t('lounge.status.interrupted'))
    } catch (err) {
      showNotice('danger', formatLoungeError(err, t))
    }
  }, [activeRoom, adapter, showNotice, t])

  const handleRetryMessage = useCallback(
    (message: LoungeMessage) => {
      if (
        !activeRoom ||
        !adapter.retrySpeaker ||
        isRoomRelayActive(activeRoom.relay) ||
        pendingRetryIdsForActiveRoom.has(message.id)
      ) {
        return
      }
      const targetSessionId = activeRoom.sessionId
      const targetNorm = normalizeApsisSessionId(targetSessionId)
      const targetMessageId = message.id
      const targetAgentId = message.speaker?.agentId
      const minErrorSeq =
        activeTimeline?.recentStreamErrors?.reduce((max, ev) => Math.max(max, ev.seq), 0) ?? 0
      const minRelaySyncSeq = activeTimeline?.relaySyncSeq ?? 0
      const removeEntry = (): void => {
        setPendingRetries(prev =>
          prev.filter(
            entry =>
              !(
                entry.messageId === targetMessageId &&
                normalizeApsisSessionId(entry.sessionId) === targetNorm
              ),
          ),
        )
      }
      setPendingRetries(prev => [
        ...prev,
        {
          sessionId: targetSessionId,
          messageId: targetMessageId,
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
          minErrorSeq,
          minRelaySyncSeq,
          accepted: false,
          sawActive: false,
          sawPendingInRelay: false,
        },
      ])
      void adapter
        .retrySpeaker(targetSessionId, {
          messageId: targetMessageId,
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
        })
        .then(result => {
          if (!mountedRef.current) return
          const accepted = (result as { readonly accepted?: boolean } | undefined)?.accepted
          if (accepted === false) {
            removeEntry()
            return
          }
          // R4-B-P2-02: Keep pre-request `minRelaySyncSeq` so if a returning-room SSE handshake
          // (`idle + pendingRetryMessageIds: []`) landed before this delayed HTTP ack, reconciliation
          // unlocks cleanly on the very next pass instead of locking permanently.
          setPendingRetries(prev =>
            prev.map(entry =>
              entry.messageId === targetMessageId &&
              normalizeApsisSessionId(entry.sessionId) === targetNorm
                ? { ...entry, accepted: true }
                : entry,
            ),
          )
        })
        .catch(err => {
          if (mountedRef.current) {
            removeEntry()
            showNotice('danger', formatLoungeError(err, t))
          }
        })
    },
    [activeRoom, activeTimeline, adapter, pendingRetryIdsForActiveRoom, showNotice, t],
  )

  const handleLoadEarlier = useCallback(() => {
    if (!activeRoom) return
    void adapter.loadEarlierMessages(activeRoom.sessionId).catch(err => {
      showNotice('danger', formatLoungeError(err, t))
    })
  }, [activeRoom, adapter, showNotice, t])

  // B-P2-01, B-P2-02 & R2-P2-02: Retry runs forced `selectRoom` wake + SSE rebind + message reload chain.
  const handleRetryLoadMessages = useCallback(() => {
    if (!activeRoom) return
    setDismissedStreamErrorSig(null)
    void activateRoom(activeRoom, { forceRefresh: true })
  }, [activeRoom, activateRoom])

  const handleDismissTimelineError = useCallback(() => {
    if (!activeRoom) return
    adapter.clearStreamError?.(activeRoom.sessionId)
    if (activeTimeline?.streamError) {
      setDismissedStreamErrorSig(
        `${activeRoom.sessionId}|${String(activeTimeline.streamErrorSeq ?? 0)}|${activeTimeline.streamError}`,
      )
    }
  }, [activeRoom, activeTimeline?.streamError, activeTimeline?.streamErrorSeq, adapter])

  const handleSaveDrawer = useCallback(
    async (input: LoungeRosterUpdateInput) => {
      if (savingDrawer || savingHideHuman) return
      setSavingDrawer(true)
      try {
        await adapter.updateRoom(input)
        if (mountedRef.current) {
          setPendingNavAction(null)
          showNotice('success', t('lounge.drawer.savedNotice'))
        }
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
      } finally {
        if (mountedRef.current) {
          setSavingDrawer(false)
        }
      }
    },
    [savingDrawer, savingHideHuman, adapter, showNotice, t],
  )

  const handleToggleHideHumanIdentity = useCallback(
    async (nextChecked: boolean) => {
      if (!activeRoom || savingHideHuman || savingDrawer) return
      setSavingHideHuman(true)
      try {
        await adapter.updateRoom({
          sessionId: activeRoom.sessionId,
          hideHumanIdentity: nextChecked,
        })
        showNotice(
          'success',
          nextChecked
            ? t('lounge.drawer.hideHumanEnabledNotice')
            : t('lounge.drawer.hideHumanDisabledNotice'),
        )
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
      } finally {
        if (mountedRef.current) {
          setSavingHideHuman(false)
        }
      }
    },
    [activeRoom, savingHideHuman, savingDrawer, adapter, showNotice, t],
  )

  const handleRenameRoom = useCallback(
    async (room: LoungeRoomSummary, nextTitle: string) => {
      try {
        await adapter.updateRoom({
          sessionId: room.sessionId,
          title: nextTitle,
        })
        showNotice('success', t('lounge.sidebar.renamedNotice'))
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
      }
    },
    [adapter, showNotice, t],
  )

  const handleArchiveRoom = useCallback(
    (room: LoungeRoomSummary) => {
      if (!archiveRoomFn) return
      if (isRoomRelayActive(room.relay)) {
        showNotice('warn', t('lounge.error.roomBusy'))
        return
      }
      const roomNorm = normalizeApsisSessionId(room.sessionId)
      if (
        drawerOpen &&
        drawerDirty &&
        activeRoom &&
        normalizeApsisSessionId(activeRoom.sessionId) === roomNorm
      ) {
        setPendingNavAction({ kind: 'archive-room', sessionId: room.sessionId })
        return
      }
      executeArchiveRoom(room.sessionId)
    },
    [archiveRoomFn, drawerOpen, drawerDirty, activeRoom, executeArchiveRoom, showNotice, t],
  )

  const handleUnarchiveRoom = useCallback(
    (room: LoungeRoomSummary) => {
      if (!unarchiveRoomFn) return
      void Promise.resolve()
        .then(() => unarchiveRoomFn(room.sessionId))
        .then(() => {
          if (!mountedRef.current) return
          showNotice('success', t('lounge.sidebar.unarchivedNotice'))
        })
        .catch(err => {
          if (mountedRef.current) {
            showNotice('danger', formatLoungeError(err, t))
          }
        })
    },
    [unarchiveRoomFn, showNotice, t],
  )

  const handleOpenCompactModal = useCallback(() => {
    if (!activeRoom || isRoomRelayActive(activeRoom.relay)) return
    setCompactModalError(null)
    setCompactTargetRoom({
      sessionId: activeRoom.sessionId,
      title: activeRoom.title,
    })
  }, [activeRoom])

  const handleConfirmCompact = useCallback(() => {
    if (!compactTargetRoom || compacting) return
    const targetSessionId = compactTargetRoom.sessionId
    setCompacting(true)
    setCompactModalError(null)
    void adapter
      .compactRoom(targetSessionId)
      .then(result => {
        if (!mountedRef.current) return
        setCompactTargetRoom(null)
        if (result?.refreshFailed) {
          showNotice(
            'warn',
            result.compacted === false
              ? t('lounge.drawer.compactNothingRefreshWarnNotice')
              : t('lounge.drawer.compactRefreshWarnNotice'),
          )
        } else if (result && result.compacted === false) {
          showNotice('info', t('lounge.drawer.compactNothingNotice'))
        } else if (result?.shadowedSeqs && result.shadowedSeqs.length > 0) {
          showNotice(
            'success',
            t('lounge.drawer.compactSuccessCountNotice', {
              count: result.shadowedSeqs.length,
            }),
          )
        } else {
          showNotice('success', t('lounge.drawer.compactSuccessNotice'))
        }
      })
      .catch(err => {
        if (!mountedRef.current) return
        const msg = formatLoungeError(err, t)
        setCompactModalError(msg)
        showNotice('danger', msg)
      })
      .finally(() => {
        if (mountedRef.current) {
          setCompacting(false)
        }
      })
  }, [compactTargetRoom, adapter, compacting, showNotice, t])

  const handleOpenDeleteModal = useCallback(
    (target?: LoungeRoomSummary) => {
      const roomToDelete = target ?? activeRoom
      if (!roomToDelete) return
      setDeleteModalError(null)
      setDeleteTargetRoom(roomToDelete)
    },
    [activeRoom],
  )

  const handleConfirmDelete = useCallback(() => {
    if (!deleteTargetRoom || deletingRoom) return
    setDeletingRoom(true)
    setDeleteModalError(null)
    const deletingSessionId = deleteTargetRoom.sessionId
    const deletingNorm = normalizeApsisSessionId(deletingSessionId)
    const deletePromise = explicitArchivedIds
      ? adapter.deleteRoom(deletingSessionId, { archivedSessionIds: explicitArchivedIds })
      : adapter.deleteRoom(deletingSessionId)
    void deletePromise
      .then(() => {
        markLoungeRoomDraftDeleted(draftStore, deletingSessionId)
        draftStore.clearLoungeDraft(deletingSessionId)
        if (!mountedRef.current) return
        setDeleteTargetRoom(null)
        // R3-B-P1-03 & R4-B-P1-02: Only close the drawer if it still belongs to the deleted room
        // AND the user is not viewing/editing another active room's drawer.
        const currentActiveNorm = activeRoomIdRef.current
          ? normalizeApsisSessionId(activeRoomIdRef.current)
          : ''
        if (
          currentActiveNorm === deletingNorm ||
          (drawerOwnerRoomNormRef.current === deletingNorm && !currentActiveNorm)
        ) {
          drawerOwnerRoomNormRef.current = ''
          drawerOpenRef.current = false
          setDrawerOpen(false)
        }
        showNotice('success', t('lounge.error.roomDeleted'))
      })
      .catch(err => {
        if (!mountedRef.current) return
        const msg = formatLoungeError(err, t)
        setDeleteModalError(msg)
      })
      .finally(() => {
        if (mountedRef.current) {
          setDeletingRoom(false)
        }
      })
  }, [deleteTargetRoom, deletingRoom, activeRoom, adapter, explicitArchivedIds, draftStore, showNotice, t])

  const workspaceView: 'unavailable' | 'create' | 'empty' | 'room' = !snapshot.available
    ? 'unavailable'
    : createMode
      ? 'create'
      : activeRoom
        ? 'room'
        : 'empty'

  const showStreamClosed =
    workspaceView === 'room' &&
    activeRoom?.state === 'loaded' &&
    Boolean(activeTimeline?.streamClosed)

  const showStreamDisconnected =
    workspaceView === 'room' &&
    activeRoom?.state === 'loaded' &&
    !showStreamClosed &&
    Boolean(activeTimeline?.streamDisconnected)

  // R4-B-P3-02: Key banner dismissal by monotonic `streamErrorSeq` so dismissing one error
  // never suppresses a subsequent independent error carrying the same message text.
  const currentStreamErrorSig =
    activeRoom && activeTimeline?.streamError
      ? `${activeRoom.sessionId}|${String(activeTimeline.streamErrorSeq ?? 0)}|${activeTimeline.streamError}`
      : null
  const visibleStreamError =
    currentStreamErrorSig && currentStreamErrorSig !== dismissedStreamErrorSig
      ? activeTimeline!.streamError!
      : null
  const activeTimelineError =
    workspaceView === 'room' ? (visibleStreamError || activeTimeline?.error || null) : null
  const isPureStreamError = Boolean(visibleStreamError && !activeTimeline?.error)

  const deleteTargetDisplayName =
    deleteTargetRoom?.title.trim() || t('lounge.common.untitledRoom')

  const resolvedHumanDisplayName = useMemo(() => {
    const fromRoomEffective = activeRoom?.effectiveHumanDisplayName?.trim()
    if (fromRoomEffective && !isDefaultHumanPlaceholder(fromRoomEffective)) {
      return fromRoomEffective
    }
    const roomPersonaId = activeRoom?.userPersonaId?.trim()
    if (roomPersonaId) {
      const matchedRoomPersona = snapshot.userPersonas.find(
        persona => persona.personaId === roomPersonaId,
      )
      if (matchedRoomPersona?.displayName.trim()) {
        return matchedRoomPersona.displayName.trim()
      }
    }
    if (snapshot.defaultUserPersonaId) {
      const defaultPersona = snapshot.userPersonas.find(
        persona => persona.personaId === snapshot.defaultUserPersonaId,
      )
      if (defaultPersona?.displayName.trim()) {
        return defaultPersona.displayName.trim()
      }
    }
    if (!isDefaultHumanPlaceholder(snapshot.humanDisplayName)) {
      return snapshot.humanDisplayName.trim()
    }
    return t('lounge.stream.youLabel')
  }, [
    activeRoom?.effectiveHumanDisplayName,
    activeRoom?.userPersonaId,
    snapshot.userPersonas,
    snapshot.defaultUserPersonaId,
    snapshot.humanDisplayName,
    t,
  ])

  const showFloatingClose = Boolean(onClose) && workspaceView !== 'room'

  // Forward host Rightbar outside-click / Esc close requests cleanly: close immediately when clean,
  // or ask `LoungeRoomDrawer` to show its unsaved-changes discard prompt when dirty.
  useEffect(() => {
    if (!rightbarBridge) return
    return rightbarBridge.subscribeCloseRequest(() => {
      if (!drawerOpenRef.current) return
      if (!drawerDirtyRef.current || workspaceView !== 'room' || !activeRoomIdRef.current) {
        setPendingNavAction(null)
        drawerOwnerRoomNormRef.current = ''
        drawerOpenRef.current = false
        setDrawerOpen(false)
        return
      }
      setDrawerCloseRequestSeq(seq => seq + 1)
    })
  }, [rightbarBridge, workspaceView])

  const roomSettingsElement =
    workspaceView === 'room' && activeRoom ? (
      <LoungeRoomDrawer
        key={`drawer:${activeRoom.sessionId}`}
        open={drawerOpen}
        embeddedInRightbar={Boolean(rightbarBridge)}
        closeRequestSeq={drawerCloseRequestSeq}
        room={activeRoom}
        availableProfiles={snapshot.availableProfiles}
        anchorRef={workspaceRef}
        userPersonas={snapshot.userPersonas}
        defaultUserPersonaId={snapshot.defaultUserPersonaId}
        humanDisplayName={snapshot.humanDisplayName}
        saving={savingDrawer}
        savingHideHuman={savingHideHuman}
        compacting={compacting}
        hasTopModalOpen={
          compactTargetRoom !== null || deleteTargetRoom !== null || lightboxTarget !== null
        }
        initialHideIdentityModalOpen={initialHideIdentityModalOpen}
        externalDiscardPrompt={pendingNavAction !== null}
        onDirtyChange={handleDrawerDirtyChange}
        onConfirmExternalDiscard={handleConfirmExternalDiscard}
        onCancelExternalDiscard={handleCancelExternalDiscard}
        onClose={() => {
          setPendingNavAction(null)
          drawerOwnerRoomNormRef.current = ''
          drawerOpenRef.current = false
          setDrawerOpen(false)
        }}
        onSave={handleSaveDrawer}
        onToggleHideHumanIdentity={handleToggleHideHumanIdentity}
        onRequestCompact={handleOpenCompactModal}
        onRequestDelete={() => handleOpenDeleteModal(activeRoom)}
        onOpenUserPersonas={onOpenUserPersonas ? handleRequestOpenUserPersonas : undefined}
        t={t}
      />
    ) : null

  const rightbarPortalHost = useSyncExternalStore(
    useCallback(
      (listener: () => void) => (rightbarBridge ? rightbarBridge.state.subscribe(listener) : NOOP_SUB()),
      [rightbarBridge],
    ),
    () => (rightbarBridge ? rightbarBridge.state.getSnapshot().portalHost : null),
    () => (rightbarBridge ? rightbarBridge.state.getSnapshot().portalHost : null),
  )

  const openInRightbar = Boolean(rightbarBridge && drawerOpen && workspaceView === 'room' && activeRoom)

  useEffect(() => {
    if (!rightbarBridge) return
    rightbarBridge.setOpen(openInRightbar)
  }, [rightbarBridge, openInRightbar])

  useEffect(() => {
    if (!rightbarBridge) return
    return () => {
      rightbarBridge.reset()
    }
  }, [rightbarBridge])

  return (
    <div
      className={cx(css.pageShell, hideRoomList && css.pageShellSingleCol, className)}
      data-apsis-lounge-page="true"
      data-lounge-available={snapshot.available ? 'true' : 'false'}
      data-lounge-view={workspaceView}
    >
      {!hideRoomList && (
        <LoungeRoomList
          rooms={snapshot.rooms}
          activeRoomId={activeRoom?.sessionId ?? null}
          createMode={createMode}
          openingRoomId={openingRoomId}
          available={snapshot.available}
          draftRoomIds={draftSnapshot.loungeDraftIds}
          archivedSessionIds={archivedSessionIds}
          onSelectRoom={requestSelectRoom}
          onStartCreate={handleStartCreate}
          onBeforeStartRename={handleBeforeStartRename}
          pendingRenameRoomId={pendingRenameRoomId}
          onConsumePendingRename={() => setPendingRenameRoomId(null)}
          onRenameRoom={handleRenameRoom}
          onArchiveRoom={archiveRoomFn ? handleArchiveRoom : undefined}
          onUnarchiveRoom={unarchiveRoomFn ? handleUnarchiveRoom : undefined}
          onDeleteRoom={room => handleOpenDeleteModal(room)}
          t={t}
        />
      )}

      <main ref={workspaceRef} className={css.workspace}>
        {showFloatingClose && onClose && (
          <ApsisPageCloseButton
            className={css.workspaceCloseSlot}
            label={t('lounge.backToChat')}
            onClose={onClose}
            data-testid="lounge-page-close"
          />
        )}

        {notice && (
          <div className={cx(css.bannerSlot, showFloatingClose && css.bannerSlotWithClose)}>
            <SettingsBanner
              tone={notice.tone}
              data-testid="lounge-status-banner"
              action={
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  ariaLabel={t('lounge.common.dismiss')}
                  data-testid="lounge-status-banner-dismiss"
                  onClick={dismissNotice}
                >
                  {t('lounge.common.dismiss')}
                </SettingsButton>
              }
            >
              {notice.message}
            </SettingsBanner>
          </div>
        )}

        {showStreamClosed && !notice && (
          <div className={cx(css.bannerSlot, showFloatingClose && css.bannerSlotWithClose)}>
            <SettingsBanner
              tone="warn"
              data-testid="lounge-stream-closed-banner"
              action={
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  data-testid="lounge-stream-closed-retry"
                  onClick={handleRetryLoadMessages}
                >
                  {t('lounge.common.retry')}
                </SettingsButton>
              }
            >
              {t('lounge.error.streamClosed')}
            </SettingsBanner>
          </div>
        )}

        {showStreamDisconnected && !notice && (
          <div className={cx(css.bannerSlot, showFloatingClose && css.bannerSlotWithClose)}>
            <SettingsBanner tone="warn" data-testid="lounge-stream-disconnected-banner">
              {t('lounge.error.disconnected')}
            </SettingsBanner>
          </div>
        )}

        {!showStreamClosed && !showStreamDisconnected && !notice && activeTimelineError && (
          <div className={cx(css.bannerSlot, showFloatingClose && css.bannerSlotWithClose)}>
            <SettingsBanner
              tone="danger"
              data-testid="lounge-timeline-error-banner"
              action={
                <div className={css.bannerActions}>
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    data-testid="lounge-timeline-error-retry"
                    onClick={handleRetryLoadMessages}
                  >
                    {t('lounge.common.retry')}
                  </SettingsButton>
                  {isPureStreamError && (
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      ariaLabel={t('lounge.common.dismiss')}
                      data-testid="lounge-timeline-error-dismiss"
                      onClick={handleDismissTimelineError}
                    >
                      {t('lounge.common.dismiss')}
                    </SettingsButton>
                  )}
                </div>
              }
            >
              {formatLoungeError(activeTimelineError, t)}
            </SettingsBanner>
          </div>
        )}

        {workspaceView === 'unavailable' && (
          <section className={css.centerState} data-testid="lounge-unavailable-view">
            <h2 className={css.stateTitle}>{t('lounge.unavailable.title')}</h2>
            <p className={css.stateDesc}>{t('lounge.unavailable.desc')}</p>
            <SettingsButton size="sm" variant="default" onClick={handleRefresh}>
              {t('lounge.common.retry')}
            </SettingsButton>
          </section>
        )}

        {workspaceView === 'empty' && (
          <section className={css.centerState} data-testid="lounge-empty-view">
            <h2 className={css.stateTitle}>{t('lounge.sidebar.emptyTitle')}</h2>
            <p className={css.stateDesc}>{t('lounge.sidebar.emptyDesc')}</p>
            <SettingsButton
              size="md"
              variant="primary"
              data-testid="lounge-empty-new-room-btn"
              onClick={handleStartCreate}
            >
              + {t('lounge.sidebar.newRoom')}
            </SettingsButton>
          </section>
        )}

        {workspaceView === 'create' && (
          <LoungeCreateView
            availableProfiles={snapshot.availableProfiles}
            defaultRoutingMode={snapshot.defaultRoutingMode}
            defaultMaxRelayHops={snapshot.defaultMaxRelayHops}
            userPersonas={snapshot.userPersonas}
            defaultUserPersonaId={snapshot.defaultUserPersonaId}
            humanDisplayName={snapshot.humanDisplayName}
            submitting={creatingRoom}
            submitError={createSubmitError}
            canCancel={snapshot.rooms.length > 0}
            hasTopCloseButton={showFloatingClose}
            initialHideIdentityModalOpen={initialHideIdentityModalOpen}
            onSubmit={handleCreateRoom}
            onCancel={() => {
              navSeqRef.current += 1
              createModeRef.current = false
              setCreateMode(false)
              setCreateSubmitError(null)
            }}
            onOpenUserPersonas={onOpenUserPersonas}
            t={t}
          />
        )}

        {workspaceView === 'room' && activeRoom && (
          <div className={css.roomStage}>
            <LoungeHeader
              room={activeRoom}
              drawerOpen={drawerOpen}
              onToggleDrawer={handleToggleDrawer}
              onMinimizeToAtlas={
                onMinimizeToAtlas ? () => onMinimizeToAtlas(activeRoom.sessionId) : undefined
              }
              onClose={onClose}
              t={t}
            />

            <LoungeMessageStream
              room={activeRoom}
              timeline={activeTimeline}
              humanDisplayName={resolvedHumanDisplayName}
              pendingRetryIds={pendingRetryIdsForActiveRoom}
              onLoadEarlier={handleLoadEarlier}
              onRetryMessage={adapter.retrySpeaker ? handleRetryMessage : undefined}
              onPreviewImage={setLightboxTarget}
              t={t}
            />

            <div className={css.relayBarSlot}>
              <LoungeRelayBar
                room={activeRoom}
                availableProfiles={snapshot.availableProfiles}
                t={t}
              />
            </div>

            <LoungeComposer
              key={`composer:${activeRoom.sessionId}`}
              room={activeRoom}
              adapter={adapter}
              disabled={!snapshot.available}
              interruptActiveStreamOnUserMessage={snapshot.interruptActiveStreamOnUserMessage}
              initialMentionOpen={initialMentionOpen}
              draftStore={draftStore}
              onSend={handleSendMessage}
              onStopRelay={handleStopRelay}
              t={t}
            />

            {!rightbarBridge
              ? roomSettingsElement
              : openInRightbar && rightbarPortalHost && roomSettingsElement
                ? createPortal(roomSettingsElement, rightbarPortalHost)
                : null}
          </div>
        )}
      </main>

      <MemoryConfirmModal
        open={compactTargetRoom !== null}
        title={t('lounge.header.compactConfirmTitle')}
        description={t('lounge.header.compactConfirmDesc')}
        confirmLabel={t('lounge.header.compactConfirmSubmit')}
        busyLabel={t('lounge.header.compacting')}
        cancelLabel={t('lounge.common.cancel')}
        confirmVariant="primary"
        busy={compacting}
        error={compactModalError}
        onConfirm={handleConfirmCompact}
        onCancel={() => setCompactTargetRoom(null)}
        data-testid="lounge-compact-confirm-modal"
      />

      <MemoryConfirmModal
        open={deleteTargetRoom !== null}
        title={t('lounge.drawer.deleteConfirmTitle', { name: deleteTargetDisplayName })}
        description={t('lounge.drawer.deleteConfirmDesc')}
        confirmLabel={t('lounge.drawer.deleteConfirmSubmit')}
        busyLabel={t('lounge.drawer.deleting')}
        cancelLabel={t('lounge.common.cancel')}
        confirmVariant="danger"
        busy={deletingRoom}
        error={deleteModalError}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTargetRoom(null)}
        data-testid="lounge-delete-confirm-modal"
      />

      <ImageLightboxModal
        target={lightboxTarget}
        onClose={() => setLightboxTarget(null)}
        t={t}
      />
    </div>
  )
}
