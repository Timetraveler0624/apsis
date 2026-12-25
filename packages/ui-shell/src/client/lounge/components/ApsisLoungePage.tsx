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
  SettingsBanner,
  SettingsButton,
  usePageEscapeToClose,
} from '../../settings/components/SettingsControls.js'
import {
  resolveLoungeDeepLink,
  type HostObservable,
  type LoungeAdapter,
  type LoungeCreateInput,
  type LoungeDeepLinkEnvelope,
  type LoungeDeepLinkTarget,
  type LoungeMember,
  type LoungeRoomSummary,
} from '../types.js'
import type { LoungeRightbarBridge } from '../lounge-rightbar-bridge.js'
import { useLoungeRoomActions } from '../useLoungeRoomActions.js'
import {
  clearStagedLoungeAttachments,
  LoungeComposer,
  type LoungePendingMentionRequest,
} from './LoungeComposer.js'
import { LoungeCreateView } from './LoungeCreateView.js'
import { LoungeHeader } from './LoungeHeader.js'
import { LoungeMemberStrip } from './LoungeMemberStrip.js'
import { LoungeMessageStream } from './LoungeMessageStream.js'
import { LoungeRelayBar } from './LoungeRelayBar.js'
import { LoungeRoomDrawer } from './LoungeRoomDrawer.js'
import {
  cx,
  formatLoungeError,
  ImageLightboxModal,
  markLoungeRoomDraftDeleted,
  resolveSafeMentionToken,
  useLoungeState,
  useLoungeTranslator,
  type ImageLightboxTarget,
} from './LoungeShared.js'
import css from './ApsisLoungePage.module.css'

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
  /** @deprecated Lounge always renders in single-column shell mode; retained temporarily for host stitch compatibility. */
  readonly hideRoomList?: boolean
  /** Host Rightbar bridge: projects Lounge room settings directly into `ApsisShellFrame`'s standard crystal-glass Rightbar. */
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
  const archiveBridge = useSyncExternalStore(
    subscribeLoungeArchiveBridge,
    getLoungeArchiveBridgeSnapshot,
    getLoungeArchiveBridgeSnapshot,
  )
  const archivedSessionIds = archiveBridge.archivedSessionIds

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
  const [pendingMention, setPendingMention] = useState<LoungePendingMentionRequest | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [createSubmitError, setCreateSubmitError] = useState<string | null>(null)
  const [lightboxTarget, setLightboxTarget] = useState<ImageLightboxTarget | null>(null)

  const lastConsumedSeqRef = useRef<number>(-1)
  const lastDirectLinkKeyRef = useRef<string | null>(null)
  const autoSelectedInitialRef = useRef(false)
  const selectionSeqRef = useRef(0)
  const navSeqRef = useRef(0)
  const drawerFlushRef = useRef<(() => void) | null>(null)
  const mentionReqSeqRef = useRef(0)

  // Priority Escape: when in create mode and existing rooms are available, return to the active room.
  const handleExitCreateEscape = useCallback(() => {
    if (createMode && snapshot.rooms.length > 0) {
      navSeqRef.current += 1
      createModeRef.current = false
      setCreateMode(false)
      setCreateSubmitError(null)
    }
  }, [createMode, snapshot.rooms.length])

  usePageEscapeToClose(createMode && snapshot.rooms.length > 0 ? handleExitCreateEscape : undefined)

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

  const {
    mountedRef,
    notice,
    showNotice,
    dismissNotice,
    savingDrawerCount,
    savingHideHuman,
    pendingRetryIds: pendingRetryIdsForActiveRoom,
    compacting,
    compactTargetRoom,
    compactModalError,
    clearCompactModal,
    clearDismissedStreamError,
    resolvedHumanDisplayName,
    showStreamClosed: roomStreamClosed,
    showStreamDisconnected: roomStreamDisconnected,
    activeTimelineError: roomTimelineError,
    isPureStreamError,
    handleSendMessage,
    handleStopRelay,
    handleRetryMessage,
    handleLoadEarlier,
    handleDismissTimelineError,
    handleSaveDrawer,
    handleToggleHideHumanIdentity,
    handleOpenCompactModal,
    handleConfirmCompact,
  } = useLoungeRoomActions({
    adapter,
    snapshot,
    room: activeRoom,
    timeline: activeTimeline,
    drawerFlushRef,
    t,
  })

  const createModeRef = useRef<boolean>(createMode)
  createModeRef.current = createMode
  const drawerOpenRef = useRef<boolean>(drawerOpen)
  drawerOpenRef.current = drawerOpen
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

  // Auto-dismiss frozen modals, clean up drafts ONLY on authoritative available snapshots (never on hot-disable!),
  // and keep `drawerOwnerRoomNormRef` aligned across normal room switches.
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
          clearStagedLoungeAttachments(draftStore, prevRoomNorm, { revokeBlobUrls: true })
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
        clearCompactModal()
      }
    }

    if (prevNorm !== activeNorm) {
      prevActiveRoomIdRef.current = activeRoom?.sessionId ?? null
      setPendingMention(null)
      clearDismissedStreamError()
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
    clearCompactModal,
    clearDismissedStreamError,
    draftStore,
  ])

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
      clearCompactModal()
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
      }
    },
    [adapter, clearCompactModal, mountedRef, showNotice, t],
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
        return
      }
      const targetSessionId = resolved.sessionId ?? target.sessionId?.trim() ?? null
      const norm = targetSessionId ? normalizeApsisSessionId(targetSessionId) : ''
      const activeNorm = activeRoom ? normalizeApsisSessionId(activeRoom.sessionId) : ''
      const isSameActiveRoom = !createModeRef.current && norm.length > 0 && norm === activeNorm

      createModeRef.current = false
      setCreateMode(false)
      setCreateSubmitError(null)
      if (!isSameActiveRoom) {
        drawerOwnerRoomNormRef.current = resolved.openDrawer ? norm : ''
        drawerOpenRef.current = resolved.openDrawer
        setDrawerOpen(resolved.openDrawer)
      } else if (target.openDrawer === true) {
        drawerOwnerRoomNormRef.current = norm
        drawerOpenRef.current = true
        setDrawerOpen(true)
      } else if (target.openDrawer === false) {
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

  // Consume observable deep-link envelopes (live shell path).
  useEffect(() => {
    if (!deepLinkEnvelope) return
    if (deepLinkEnvelope.seq === lastConsumedSeqRef.current) return
    lastConsumedSeqRef.current = deepLinkEnvelope.seq
    executeDeepLinkTarget(deepLinkEnvelope.target)
    onConsumeDeepLink?.(deepLinkEnvelope.seq)
  }, [deepLinkEnvelope, executeDeepLinkTarget, onConsumeDeepLink])

  // Consume direct object deep-link targets (standalone/test path).
  const directDeepLink: LoungeDeepLinkTarget | null =
    deepLink && !isDeepLinkObservable(deepLink) ? deepLink : null
  useEffect(() => {
    if (!directDeepLink) {
      lastDirectLinkKeyRef.current = null
      return
    }
    const openDrawerSig =
      directDeepLink.openDrawer === undefined
        ? 'undefined'
        : directDeepLink.openDrawer
          ? 'true'
          : 'false'
    const sig = `${directDeepLink.mode ?? 'room'}|${directDeepLink.sessionId ?? ''}|${openDrawerSig}`
    if (lastDirectLinkKeyRef.current === sig) return
    lastDirectLinkKeyRef.current = sig
    executeDeepLinkTarget(directDeepLink)
    onConsumeDeepLink?.(0)
  }, [directDeepLink, executeDeepLinkTarget, onConsumeDeepLink])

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
  }, [adapter, mountedRef, refreshing, showNotice, t])

  const handleStartCreate = useCallback(() => {
    navSeqRef.current += 1
    createModeRef.current = true
    drawerOwnerRoomNormRef.current = ''
    drawerOpenRef.current = false
    setDrawerOpen(false)
    setCreateSubmitError(null)
    setCreateMode(true)
  }, [])

  const handleToggleDrawer = useCallback(() => {
    if (drawerOpen) {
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
  }, [drawerOpen, activeRoom])

  const handleRequestOpenUserPersonas = useCallback(() => {
    onOpenUserPersonas?.()
  }, [onOpenUserPersonas])

  const handleMentionMember = useCallback(
    (member: LoungeMember, opts?: { readonly fromDrawer?: boolean }) => {
      const token = resolveSafeMentionToken(member, activeRoom?.members ?? [])
      if (
        opts?.fromDrawer &&
        typeof window !== 'undefined' &&
        window.innerWidth > 0 &&
        window.innerWidth <= 768
      ) {
        drawerFlushRef.current?.()
        drawerOwnerRoomNormRef.current = ''
        drawerOpenRef.current = false
        setDrawerOpen(false)
      }
      mentionReqSeqRef.current += 1
      setPendingMention({
        seq: mentionReqSeqRef.current,
        token,
      })
    },
    [activeRoom?.members],
  )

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
    [adapter, mountedRef, t],
  )

  const handleRetryLoadMessages = useCallback(() => {
    if (!activeRoom) return
    clearDismissedStreamError()
    void activateRoom(activeRoom, { forceRefresh: true })
  }, [activeRoom, activateRoom, clearDismissedStreamError])

  const workspaceView: 'unavailable' | 'create' | 'empty' | 'room' = !snapshot.available
    ? 'unavailable'
    : createMode
      ? 'create'
      : activeRoom
        ? 'room'
        : 'empty'

  const showStreamClosed = workspaceView === 'room' && roomStreamClosed
  const showStreamDisconnected = workspaceView === 'room' && roomStreamDisconnected
  const activeTimelineError = workspaceView === 'room' ? roomTimelineError : null

  // Forward host Rightbar outside-click / Esc close requests cleanly (settings are instant-save).
  useEffect(() => {
    if (!rightbarBridge) return
    return rightbarBridge.subscribeCloseRequest(() => {
      if (!drawerOpenRef.current) return
      drawerOwnerRoomNormRef.current = ''
      drawerOpenRef.current = false
      setDrawerOpen(false)
    })
  }, [rightbarBridge])

  const roomSettingsElement =
    workspaceView === 'room' && activeRoom ? (
      <LoungeRoomDrawer
        key={`drawer:${activeRoom.sessionId}`}
        open={drawerOpen}
        room={activeRoom}
        availableProfiles={snapshot.availableProfiles}
        flushEditsRef={drawerFlushRef}
        userPersonas={snapshot.userPersonas}
        defaultUserPersonaId={snapshot.defaultUserPersonaId}
        humanDisplayName={snapshot.humanDisplayName}
        saving={savingDrawerCount > 0}
        savingHideHuman={savingHideHuman}
        initialHideIdentityModalOpen={initialHideIdentityModalOpen}
        onClose={() => {
          drawerOwnerRoomNormRef.current = ''
          drawerOpenRef.current = false
          setDrawerOpen(false)
        }}
        onSave={handleSaveDrawer}
        onToggleHideHumanIdentity={handleToggleHideHumanIdentity}
        onMentionMember={member => handleMentionMember(member, { fromDrawer: true })}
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
      className={cx(css.pageShell, className)}
      data-apsis-lounge-page="true"
      data-apsis-drop-scope="lounge"
      data-lounge-available={snapshot.available ? 'true' : 'false'}
      data-lounge-view={workspaceView}
    >
      <main className={css.workspace}>
        {notice && (
          <div className={css.bannerSlot}>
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
          <div className={css.bannerSlot}>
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
          <div className={css.bannerSlot}>
            <SettingsBanner tone="warn" data-testid="lounge-stream-disconnected-banner">
              {t('lounge.error.disconnected')}
            </SettingsBanner>
          </div>
        )}

        {!showStreamClosed && !showStreamDisconnected && !notice && activeTimelineError && (
          <div className={css.bannerSlot}>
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
            userPersonas={snapshot.userPersonas}
            defaultUserPersonaId={snapshot.defaultUserPersonaId}
            humanDisplayName={snapshot.humanDisplayName}
            submitting={creatingRoom}
            submitError={createSubmitError}
            canCancel={snapshot.rooms.length > 0}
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
              autoCompactionThresholdRatio={snapshot.autoCompactionThresholdRatio}
              compacting={compacting}
              pendingMention={pendingMention}
              memberStrip={
                <LoungeMemberStrip
                  members={activeRoom.members}
                  activeSpeakerAgentId={activeRoom.relay.thinkingAgentId}
                  disabled={!snapshot.available}
                  onMentionMember={handleMentionMember}
                  t={t}
                />
              }
              onRequestCompact={handleOpenCompactModal}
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
        onCancel={clearCompactModal}
        data-testid="lounge-compact-confirm-modal"
      />

      <ImageLightboxModal
        target={lightboxTarget}
        onClose={() => setLightboxTarget(null)}
        t={t}
      />
    </div>
  )
}
