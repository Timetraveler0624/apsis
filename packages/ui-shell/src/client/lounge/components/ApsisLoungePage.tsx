import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { normalizeApsisSessionId } from '../../chat/apsis-stores.js'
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
  type LoungeRoomSummary,
  type LoungeRosterUpdateInput,
} from '../types.js'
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
  useLoungeState,
  useLoungeTranslator,
  type ImageLightboxTarget,
} from './LoungeShared.js'
import css from './ApsisLoungePage.module.css'

const SUCCESS_BANNER_TIMEOUT_MS = 3500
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
  readonly onClose?: () => void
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
  onClose,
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

  usePageEscapeToClose(onClose)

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
  const [openingRoomId, setOpeningRoomId] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [savingDrawer, setSavingDrawer] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [compactModalOpen, setCompactModalOpen] = useState(false)
  const [compactModalError, setCompactModalError] = useState<string | null>(null)
  const [deletingRoom, setDeletingRoom] = useState(false)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [deleteModalError, setDeleteModalError] = useState<string | null>(null)
  const [lightboxTarget, setLightboxTarget] = useState<ImageLightboxTarget | null>(null)
  const [notice, setNotice] = useState<LoungeNotice | null>(null)

  const mountedRef = useRef(true)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastConsumedSeqRef = useRef<number>(-1)
  const lastDirectLinkKeyRef = useRef<string | null>(null)
  const autoSelectedInitialRef = useRef(false)
  const selectionSeqRef = useRef(0)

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
      if (tone === 'success') {
        noticeTimerRef.current = setTimeout(() => {
          noticeTimerRef.current = null
          if (mountedRef.current) {
            setNotice(null)
          }
        }, SUCCESS_BANNER_TIMEOUT_MS)
      }
    },
    [clearNoticeTimer],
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
    return snapshot.rooms[0] ?? null
  }, [snapshot.rooms, snapshot.activeRoomId])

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

  const activateRoom = useCallback(
    async (room: LoungeRoomSummary): Promise<void> => {
      const seq = ++selectionSeqRef.current
      setCreateMode(false)
      setCompactModalOpen(false)
      setDeleteModalOpen(false)
      const isCold = room.state === 'indexed'
      setOpeningRoomId(isCold ? room.sessionId : null)
      try {
        await adapter.selectRoom(room.sessionId)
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

  const applyDeepLinkTarget = useCallback(
    (target: LoungeDeepLinkTarget) => {
      const resolved = resolveLoungeDeepLink(target, snapshot.rooms)
      if (resolved.mode === 'create') {
        setCreateMode(true)
        setDrawerOpen(false)
        return
      }
      setCreateMode(false)
      setDrawerOpen(resolved.openDrawer)
      const targetSessionId = resolved.sessionId ?? target.sessionId?.trim() ?? null
      if (!targetSessionId) return
      const norm = normalizeApsisSessionId(targetSessionId)
      const matched = snapshot.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (matched) {
        void activateRoom(matched)
      } else {
        void adapter.selectRoom(targetSessionId).catch(err => {
          showNotice('danger', formatLoungeError(err, t))
        })
      }
    },
    [snapshot.rooms, activateRoom, adapter, showNotice, t],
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
    const sig = `${directDeepLink.mode ?? 'room'}|${directDeepLink.sessionId ?? ''}|${String(Boolean(directDeepLink.openDrawer))}`
    if (lastDirectLinkKeyRef.current === sig) return
    lastDirectLinkKeyRef.current = sig
    applyDeepLinkTarget(directDeepLink)
    onConsumeDeepLink?.(0)
  }, [directDeepLink, applyDeepLinkTarget, onConsumeDeepLink])

  // Auto-select first room once when available and no active room is bound (and not in create mode).
  useEffect(() => {
    if (autoSelectedInitialRef.current) return
    if (!snapshot.available || createMode || snapshot.rooms.length === 0) return
    if (snapshot.activeRoomId) {
      autoSelectedInitialRef.current = true
      return
    }
    if (deepLinkEnvelope || directDeepLink) return
    autoSelectedInitialRef.current = true
    const first = snapshot.rooms[0]
    if (first) {
      void activateRoom(first)
    }
  }, [
    snapshot.available,
    snapshot.rooms,
    snapshot.activeRoomId,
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
    setDrawerOpen(false)
    setCreateMode(true)
  }, [])

  const handleCreateRoom = useCallback(
    async (input: LoungeCreateInput) => {
      setCreatingRoom(true)
      try {
        await adapter.createRoom(input)
        if (!mountedRef.current) return
        setCreateMode(false)
        setDrawerOpen(false)
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
      } finally {
        if (mountedRef.current) {
          setCreatingRoom(false)
        }
      }
    },
    [adapter, showNotice, t],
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

  const handleLoadEarlier = useCallback(() => {
    if (!activeRoom) return
    void adapter.loadEarlierMessages(activeRoom.sessionId).catch(err => {
      showNotice('danger', formatLoungeError(err, t))
    })
  }, [activeRoom, adapter, showNotice, t])

  const handleSaveDrawer = useCallback(
    async (input: LoungeRosterUpdateInput) => {
      setSavingDrawer(true)
      try {
        await adapter.updateRoom(input)
        showNotice('success', t('lounge.drawer.savedNotice'))
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
      } finally {
        if (mountedRef.current) {
          setSavingDrawer(false)
        }
      }
    },
    [adapter, showNotice, t],
  )

  const handleOpenCompactModal = useCallback(() => {
    if (!activeRoom || isRoomRelayActive(activeRoom.relay)) return
    setCompactModalError(null)
    setCompactModalOpen(true)
  }, [activeRoom])

  const handleConfirmCompact = useCallback(() => {
    if (!activeRoom || compacting) return
    setCompacting(true)
    setCompactModalError(null)
    void adapter
      .compactRoom(activeRoom.sessionId)
      .then(() => {
        if (!mountedRef.current) return
        setCompactModalOpen(false)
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
  }, [activeRoom, adapter, compacting, showNotice, t])

  const handleOpenDeleteModal = useCallback(() => {
    if (!activeRoom) return
    setDeleteModalError(null)
    setDeleteModalOpen(true)
  }, [activeRoom])

  const handleConfirmDelete = useCallback(() => {
    if (!activeRoom || deletingRoom) return
    setDeletingRoom(true)
    setDeleteModalError(null)
    const deletingSessionId = activeRoom.sessionId
    void adapter
      .deleteRoom(deletingSessionId)
      .then(() => {
        draftStore.clearLoungeDraft(deletingSessionId)
        if (!mountedRef.current) return
        setDeleteModalOpen(false)
        setDrawerOpen(false)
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
  }, [activeRoom, adapter, deletingRoom, draftStore, showNotice, t])

  const workspaceView: 'unavailable' | 'create' | 'empty' | 'room' = !snapshot.available
    ? 'unavailable'
    : createMode
      ? 'create'
      : activeRoom
        ? 'room'
        : 'empty'

  const showStreamDisconnected =
    workspaceView === 'room' &&
    activeRoom?.state === 'loaded' &&
    activeTimeline !== undefined &&
    !activeTimeline.streamConnected &&
    Boolean(activeTimeline.error)

  const activeRoomDisplayName =
    activeRoom?.title.trim() || t('lounge.common.untitledRoom')

  const resolvedHumanDisplayName = useMemo(() => {
    const fromRoomEffective = activeRoom?.effectiveHumanDisplayName?.trim()
    if (fromRoomEffective) return fromRoomEffective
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
    return snapshot.humanDisplayName
  }, [
    activeRoom?.effectiveHumanDisplayName,
    activeRoom?.userPersonaId,
    snapshot.userPersonas,
    snapshot.defaultUserPersonaId,
    snapshot.humanDisplayName,
  ])

  const showFloatingClose = Boolean(onClose) && workspaceView !== 'room'

  return (
    <div
      className={cx(css.pageShell, className)}
      data-apsis-lounge-page="true"
      data-lounge-available={snapshot.available ? 'true' : 'false'}
      data-lounge-view={workspaceView}
    >
      <LoungeRoomList
        rooms={snapshot.rooms}
        activeRoomId={activeRoom?.sessionId ?? null}
        createMode={createMode}
        openingRoomId={openingRoomId}
        available={snapshot.available}
        draftRoomIds={draftSnapshot.loungeDraftIds}
        onSelectRoom={room => void activateRoom(room)}
        onStartCreate={handleStartCreate}
        t={t}
      />

      <main className={css.workspace}>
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

        {showStreamDisconnected && !notice && (
          <div className={cx(css.bannerSlot, showFloatingClose && css.bannerSlotWithClose)}>
            <SettingsBanner tone="warn" data-testid="lounge-stream-disconnected-banner">
              {t('lounge.error.disconnected')}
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
            canCancel={snapshot.rooms.length > 0}
            hasTopCloseButton={showFloatingClose}
            initialHideIdentityModalOpen={initialHideIdentityModalOpen}
            onSubmit={handleCreateRoom}
            onCancel={() => setCreateMode(false)}
            onOpenUserPersonas={onOpenUserPersonas}
            t={t}
          />
        )}

        {workspaceView === 'room' && activeRoom && (
          <div className={css.roomStage}>
            <LoungeHeader
              room={activeRoom}
              drawerOpen={drawerOpen}
              onToggleDrawer={() => setDrawerOpen(prev => !prev)}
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
              onLoadEarlier={handleLoadEarlier}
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
              key={activeRoom.sessionId}
              room={activeRoom}
              adapter={adapter}
              disabled={!snapshot.available}
              initialMentionOpen={initialMentionOpen}
              draftStore={draftStore}
              onSend={handleSendMessage}
              onStopRelay={handleStopRelay}
              t={t}
            />

            <LoungeRoomDrawer
              open={drawerOpen}
              room={activeRoom}
              availableProfiles={snapshot.availableProfiles}
              userPersonas={snapshot.userPersonas}
              defaultUserPersonaId={snapshot.defaultUserPersonaId}
              humanDisplayName={snapshot.humanDisplayName}
              saving={savingDrawer}
              compacting={compacting}
              hasTopModalOpen={compactModalOpen || deleteModalOpen || lightboxTarget !== null}
              initialHideIdentityModalOpen={initialHideIdentityModalOpen}
              onClose={() => setDrawerOpen(false)}
              onSave={handleSaveDrawer}
              onRequestCompact={handleOpenCompactModal}
              onRequestDelete={handleOpenDeleteModal}
              onOpenUserPersonas={onOpenUserPersonas}
              t={t}
            />
          </div>
        )}
      </main>

      <MemoryConfirmModal
        open={compactModalOpen}
        title={t('lounge.header.compactConfirmTitle')}
        description={t('lounge.header.compactConfirmDesc')}
        confirmLabel={t('lounge.header.compactConfirmSubmit')}
        busyLabel={t('lounge.header.compacting')}
        cancelLabel={t('lounge.common.cancel')}
        confirmVariant="primary"
        busy={compacting}
        error={compactModalError}
        onConfirm={handleConfirmCompact}
        onCancel={() => setCompactModalOpen(false)}
        data-testid="lounge-compact-confirm-modal"
      />

      <MemoryConfirmModal
        open={deleteModalOpen}
        title={t('lounge.drawer.deleteConfirmTitle', { name: activeRoomDisplayName })}
        description={t('lounge.drawer.deleteConfirmDesc')}
        confirmLabel={t('lounge.drawer.deleteConfirmSubmit')}
        busyLabel={t('lounge.drawer.deleting')}
        cancelLabel={t('lounge.common.cancel')}
        confirmVariant="danger"
        busy={deletingRoom}
        error={deleteModalError}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteModalOpen(false)}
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
