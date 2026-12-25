import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { normalizeApsisSessionId } from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import { MemoryConfirmModal } from '../../memory-page/components/MemoryPageShared.js'
import {
  getSharedApsisDraftStore,
  type ApsisDraftStore,
} from '../../navigation/draft-store.js'
import {
  SettingsBanner,
  SettingsButton,
} from '../../settings/components/SettingsControls.js'
import type {
  LoungeAdapter,
  LoungeMember,
  LoungeRoomSummary,
} from '../types.js'
import type { LoungeCodeBlockRenderContext } from '../markdown.js'
import type { LoungeRetainRelease, LoungeRetainRoomOptions } from '../adapters.js'
import { useLoungeRoomActions } from '../useLoungeRoomActions.js'
import {
  clearStagedLoungeAttachments,
  LoungeComposer,
  type LoungePendingMentionRequest,
} from './LoungeComposer.js'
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
import css from './ApsisEmbeddedLounge.module.css'

const OVERLAY_SETTINGS_BREAKPOINT_PX = 680

export interface ApsisEmbeddedLoungeProps {
  readonly sessionId: string
  readonly adapter: LoungeAdapter
  readonly draftStore?: ApsisDraftStore
  readonly t?: ShellTranslate
  readonly settingsOpen: boolean
  readonly onCloseSettings: () => void
  readonly onOpenRoom?: (sessionId: string) => void
  readonly onOpenUserPersonas?: () => void
  /** Set false inside keep-alive hidden floating tabs so portaled modals/popovers and keyboard focus dismiss cleanly. Defaults to true. */
  readonly active?: boolean
  /** Optional custom fenced code-block renderer threaded into `LoungeMarkdown` (e.g. inline ArtifactCardBlock / Mermaid preview). */
  readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
  readonly className?: string
}

/**
 * Reusable UX-5 Lounge conversation surface for 3D Star Atlas floating windows.
 *
 * Retains the room via `adapter.retainRoom(sessionId)` without touching Focus Lounge's
 * global `activeRoomId` or `rightbarBridge`, directly reuses UX-5 `LoungeMessageStream`,
 * `LoungeRelayBar`, `LoungeComposer`, `LoungeRoomDrawer`, and `ImageLightboxModal`, and
 * adapts Room Settings automatically between a 312px docked split pane (`>= 680px`) and an
 * in-window frosted crystal-glass overlay sheet (`< 680px`).
 */
export function ApsisEmbeddedLounge({
  sessionId,
  adapter,
  draftStore: providedDraftStore,
  t: explicitT,
  settingsOpen,
  onCloseSettings,
  onOpenRoom,
  onOpenUserPersonas,
  active = true,
  renderCodeBlock,
  className,
}: ApsisEmbeddedLoungeProps): ReactNode {
  const snapshot = useLoungeState(adapter)
  const t = useLoungeTranslator(adapter, explicitT)
  const draftStore = useMemo(
    () => providedDraftStore ?? getSharedApsisDraftStore(),
    [providedDraftStore],
  )

  const targetNorm = useMemo(() => normalizeApsisSessionId(sessionId), [sessionId])

  const room = useMemo<LoungeRoomSummary | null>(() => {
    if (!targetNorm) return null
    return (
      snapshot.rooms.find(r => normalizeApsisSessionId(r.sessionId) === targetNorm) ?? null
    )
  }, [snapshot.rooms, targetNorm])

  const timeline = useMemo(() => {
    const preferredKey = room?.sessionId ?? sessionId
    const direct = snapshot.timelines[preferredKey] ?? snapshot.timelines[sessionId]
    if (direct) return direct
    if (!targetNorm) return undefined
    for (const [key, value] of Object.entries(snapshot.timelines)) {
      if (normalizeApsisSessionId(key) === targetNorm) return value
    }
    return undefined
  }, [room?.sessionId, sessionId, targetNorm, snapshot.timelines])

  const [pendingMention, setPendingMention] = useState<LoungePendingMentionRequest | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [lightboxTarget, setLightboxTarget] = useState<ImageLightboxTarget | null>(null)
  const [isOverlaySettings, setIsOverlaySettings] = useState<boolean>(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const drawerFlushRef = useRef<(() => void) | null>(null)
  const mentionReqSeqRef = useRef(0)
  const roomRef = useRef<LoungeRoomSummary | null>(room)
  roomRef.current = room
  const settingsOpenRef = useRef(settingsOpen)
  settingsOpenRef.current = settingsOpen
  const onCloseSettingsRef = useRef(onCloseSettings)
  onCloseSettingsRef.current = onCloseSettings

  const {
    mountedRef,
    notice,
    showNotice,
    dismissNotice,
    savingDrawerCount,
    savingHideHuman,
    pendingRetryIds,
    compacting,
    compactTargetRoom,
    compactModalError,
    clearCompactModal,
    clearDismissedStreamError,
    resolvedHumanDisplayName,
    showStreamClosed,
    showStreamDisconnected,
    activeTimelineError,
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
    room,
    timeline,
    drawerFlushRef,
    t,
  })

  // Ref-counted multi-room retention: wakes cold indexed rooms, loads history, and maintains 1 shared SSE stream.
  const activeRetainRef = useRef(active)
  activeRetainRef.current = active
  const retainReleaseRef = useRef<LoungeRetainRelease | null>(null)
  useEffect(() => {
    const trimmed = sessionId.trim()
    if (!trimmed) return
    const retainFn = adapter.retainRoom as (
      id: string,
      options?: LoungeRetainRoomOptions,
    ) => LoungeRetainRelease
    const release = activeRetainRef.current
      ? retainFn(trimmed)
      : retainFn(trimmed, { active: false })
    retainReleaseRef.current = release
    return () => {
      if (retainReleaseRef.current === release) {
        retainReleaseRef.current = null
      }
      release()
    }
  }, [adapter, sessionId])

  useEffect(() => {
    retainReleaseRef.current?.setActive?.(active)
  }, [active])

  // Track only the boolean overlay breakpoint so resizing a floating window never triggers
  // per-pixel React re-renders of the entire Lounge message stream and composer.
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const syncWidth = (): void => {
      const width =
        typeof el.clientWidth === 'number' && el.clientWidth > 0
          ? el.clientWidth
          : typeof el.getBoundingClientRect === 'function'
            ? el.getBoundingClientRect().width
            : 0
      if (width > 0) {
        const nextOverlay = width < OVERLAY_SETTINGS_BREAKPOINT_PX
        setIsOverlaySettings(prev => (prev === nextOverlay ? prev : nextOverlay))
      }
    }
    syncWidth()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(syncWidth)
    ro.observe(el)
    return () => {
      ro.disconnect()
    }
  }, [])

  // Clean up transient modals when switching `sessionId` or when a keep-alive tab becomes inactive.
  const prevScopeRef = useRef(sessionId)
  useEffect(() => {
    if (prevScopeRef.current !== sessionId) {
      prevScopeRef.current = sessionId
      setPendingMention(null)
      clearCompactModal()
      setLightboxTarget(null)
      clearDismissedStreamError()
      dismissNotice()
    }
  }, [sessionId, clearCompactModal, clearDismissedStreamError, dismissNotice])

  const prevActiveRef = useRef(active)
  useEffect(() => {
    if (prevActiveRef.current && !active) {
      drawerFlushRef.current?.()
      clearCompactModal()
      setLightboxTarget(null)
    }
    prevActiveRef.current = active
  }, [active, clearCompactModal])

  // Evict drafts/attachments & close modals cleanly if this room is confirmed deleted on an authoritative snapshot.
  const hadAuthoritativeRoomRef = useRef(
    Boolean(snapshot.available && snapshot.roomsAuthoritative !== false && room),
  )
  useEffect(() => {
    const authoritative = snapshot.available && snapshot.roomsAuthoritative !== false
    if (!authoritative) return
    if (room) {
      hadAuthoritativeRoomRef.current = true
      return
    }
    if (hadAuthoritativeRoomRef.current && targetNorm) {
      hadAuthoritativeRoomRef.current = false
      markLoungeRoomDraftDeleted(draftStore, targetNorm)
      draftStore.clearLoungeDraft(targetNorm)
      clearStagedLoungeAttachments(draftStore, targetNorm)
      clearCompactModal()
      setLightboxTarget(null)
      if (settingsOpenRef.current) {
        onCloseSettingsRef.current()
      }
    }
  }, [snapshot.available, snapshot.roomsAuthoritative, room, targetNorm, draftStore, clearCompactModal])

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

  // Recover connection / timeline WITHOUT mutating Focus Lounge's global `activeRoomId`.
  const handleRetryConnection = useCallback(() => {
    const targetRoom = roomRef.current
    const targetId = targetRoom?.sessionId ?? sessionId
    clearDismissedStreamError()
    const run = adapter.reconnectRoom
      ? adapter.reconnectRoom(targetId)
      : targetRoom?.state === 'indexed'
        ? adapter.openRoom(targetId).then(() => adapter.loadMessages(targetId))
        : adapter.loadMessages(targetId)
    void run.catch(err => {
      if (mountedRef.current) {
        showNotice('danger', formatLoungeError(err, t))
      }
    })
  }, [adapter, clearDismissedStreamError, mountedRef, sessionId, showNotice, t])

  const handleCloseSettingsClean = useCallback(() => {
    drawerFlushRef.current?.()
    onCloseSettings()
  }, [onCloseSettings])

  const handleMentionMemberFromDrawer = useCallback(
    (member: LoungeMember) => {
      const targetRoom = roomRef.current
      const token = resolveSafeMentionToken(member, targetRoom?.members ?? [])
      const measuredW = rootRef.current?.clientWidth ?? 0
      if (
        (measuredW > 0 && measuredW < OVERLAY_SETTINGS_BREAKPOINT_PX) ||
        (measuredW === 0 && isOverlaySettings)
      ) {
        drawerFlushRef.current?.()
        onCloseSettings()
      }
      mentionReqSeqRef.current += 1
      setPendingMention({
        seq: mentionReqSeqRef.current,
        token,
      })
    },
    [isOverlaySettings, onCloseSettings],
  )

  const handleRootKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!active || !settingsOpen) return
      const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
      if (nativeEv.isComposing || nativeEv.keyCode === 229) return
      if (event.key !== 'Escape') return
      if (compactTargetRoom !== null || lightboxTarget !== null) return
      if (typeof document !== 'undefined') {
        const activeOverlay =
          document.querySelector('[role="dialog"][aria-modal="true"]') ??
          document.querySelector('[role="tooltip"][data-apsis-lounge-portal="true"]')
        if (activeOverlay) return
      }
      event.stopPropagation()
      handleCloseSettingsClean()
    },
    [active, settingsOpen, compactTargetRoom, lightboxTarget, handleCloseSettingsClean],
  )

  return (
    <div
      ref={rootRef}
      className={cx(css.embeddedRoot, className)}
      data-apsis-embedded-lounge="true"
      data-apsis-drop-scope="lounge"
      data-lounge-session-id={room?.sessionId ?? sessionId}
      data-lounge-active={active ? 'true' : 'false'}
      data-lounge-settings-open={settingsOpen ? 'true' : 'false'}
      data-settings-layout={isOverlaySettings ? 'overlay' : 'docked'}
      onKeyDown={handleRootKeyDown}
    >
      <div className={css.chatColumn}>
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
                  onClick={handleRetryConnection}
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
                    onClick={handleRetryConnection}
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

        {!snapshot.available ? (
          <section className={css.centerState} data-testid="embedded-lounge-unavailable">
            <h3 className={css.stateTitle}>{t('lounge.unavailable.title')}</h3>
            <p className={css.stateDesc}>{t('lounge.unavailable.desc')}</p>
            <SettingsButton size="sm" variant="default" disabled={refreshing} onClick={handleRefresh}>
              {t('lounge.common.retry')}
            </SettingsButton>
          </section>
        ) : !room ? (
          snapshot.roomsAuthoritative === false ? (
            <section className={css.centerState} data-testid="embedded-lounge-loading">
              <p className={css.stateDesc}>{t('lounge.common.loading')}</p>
            </section>
          ) : (
            <section className={css.centerState} data-testid="embedded-lounge-not-found">
              <p className={css.stateDesc}>{t('lounge.error.roomNotFound')}</p>
              <div className={css.bannerActions}>
                <SettingsButton size="sm" variant="default" disabled={refreshing} onClick={handleRefresh}>
                  {t('lounge.common.retry')}
                </SettingsButton>
                {onOpenRoom && (
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    data-testid="embedded-lounge-open-room-btn"
                    onClick={() => onOpenRoom(sessionId)}
                  >
                    {t('atlas.window.maximizeFocus')}
                  </SettingsButton>
                )}
              </div>
            </section>
          )
        ) : (
          <>
            <LoungeMessageStream
              room={room}
              timeline={timeline}
              humanDisplayName={resolvedHumanDisplayName}
              pendingRetryIds={pendingRetryIds}
              variant="embedded"
              active={active}
              onLoadEarlier={handleLoadEarlier}
              onRetryMessage={adapter.retrySpeaker ? handleRetryMessage : undefined}
              onPreviewImage={setLightboxTarget}
              renderCodeBlock={renderCodeBlock}
              t={t}
            />

            <div className={css.relayBarSlot}>
              <LoungeRelayBar
                room={room}
                availableProfiles={snapshot.availableProfiles}
                t={t}
              />
            </div>

            <LoungeComposer
              key={`embedded-composer:${room.sessionId}`}
              room={room}
              adapter={adapter}
              disabled={!snapshot.available}
              interruptActiveStreamOnUserMessage={snapshot.interruptActiveStreamOnUserMessage}
              draftStore={draftStore}
              autoCompactionThresholdRatio={snapshot.autoCompactionThresholdRatio}
              compacting={compacting}
              pendingMention={pendingMention}
              memberStrip={null}
              variant="embedded"
              active={active}
              onRequestCompact={handleOpenCompactModal}
              onSend={handleSendMessage}
              onStopRelay={handleStopRelay}
              t={t}
            />
          </>
        )}
      </div>

      {settingsOpen && room && (
        <>
          <div
            className={css.settingsScrim}
            aria-hidden="true"
            data-testid="embedded-lounge-settings-scrim"
            onClick={handleCloseSettingsClean}
          />
          <div
            className={css.settingsPane}
            data-testid="embedded-lounge-settings-pane"
            data-settings-layout={isOverlaySettings ? 'overlay' : 'docked'}
          >
            <LoungeRoomDrawer
              key={`embedded-drawer:${room.sessionId}`}
              open={settingsOpen}
              scopeKey={sessionId}
              active={active}
              room={room}
              availableProfiles={snapshot.availableProfiles}
              flushEditsRef={drawerFlushRef}
              userPersonas={snapshot.userPersonas}
              defaultUserPersonaId={snapshot.defaultUserPersonaId}
              humanDisplayName={snapshot.humanDisplayName}
              saving={savingDrawerCount > 0}
              savingHideHuman={savingHideHuman}
              onClose={onCloseSettings}
              onSave={handleSaveDrawer}
              onToggleHideHumanIdentity={handleToggleHideHumanIdentity}
              onMentionMember={handleMentionMemberFromDrawer}
              onOpenUserPersonas={onOpenUserPersonas}
              t={t}
            />
          </div>
        </>
      )}

      <MemoryConfirmModal
        open={active && compactTargetRoom !== null}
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
        target={active ? lightboxTarget : null}
        onClose={() => setLightboxTarget(null)}
        t={t}
      />
    </div>
  )
}
