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
import {
  isRoomRelayActive,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeMember,
  type LoungeMessage,
  type LoungeRoomSummary,
  type LoungeRosterUpdateInput,
} from '../types.js'
import type { LoungeCodeBlockRenderContext } from '../markdown.js'
import type { LoungeRetainRelease, LoungeRetainRoomOptions } from '../adapters.js'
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
  isDefaultHumanPlaceholder,
  markLoungeRoomDraftDeleted,
  resolveSafeMentionToken,
  useLoungeState,
  useLoungeTranslator,
  type ImageLightboxTarget,
} from './LoungeShared.js'
import css from './ApsisEmbeddedLounge.module.css'

const SUCCESS_BANNER_TIMEOUT_MS = 3500
const INFO_BANNER_TIMEOUT_MS = 4000
const OVERLAY_SETTINGS_BREAKPOINT_PX = 680

interface EmbeddedLoungeNotice {
  readonly tone: 'info' | 'success' | 'warn' | 'danger'
  readonly message: string
}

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
  const [savingDrawerCount, setSavingDrawerCount] = useState(0)
  const [savingHideHuman, setSavingHideHuman] = useState(false)
  const [pendingRetries, setPendingRetries] = useState<readonly PendingRetryEntry[]>([])
  const [compacting, setCompacting] = useState(false)
  const [compactTargetRoom, setCompactTargetRoom] = useState<CompactTargetRoom | null>(null)
  const [compactModalError, setCompactModalError] = useState<string | null>(null)
  const [lightboxTarget, setLightboxTarget] = useState<ImageLightboxTarget | null>(null)
  const [notice, setNotice] = useState<EmbeddedLoungeNotice | null>(null)
  const [dismissedStreamErrorSig, setDismissedStreamErrorSig] = useState<string | null>(null)
  const [isOverlaySettings, setIsOverlaySettings] = useState<boolean>(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const drawerFlushRef = useRef<(() => void) | null>(null)
  const mentionReqSeqRef = useRef(0)
  const lastNotifiedCancelSeqRef = useRef(0)
  const roomRef = useRef<LoungeRoomSummary | null>(room)
  roomRef.current = room
  const settingsOpenRef = useRef(settingsOpen)
  settingsOpenRef.current = settingsOpen
  const onCloseSettingsRef = useRef(onCloseSettings)
  onCloseSettingsRef.current = onCloseSettings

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

  // Ref-counted multi-room retention: wakes cold indexed rooms, loads history, and maintains 1 shared SSE stream.
  // UX6-P1-04: Forward `active` (visible vs hidden keep-alive tab) so idle hidden tabs release their SSE socket
  // without exhausting the browser's HTTP/1.1 6-connection pool, while re-activating immediately rebinds & catches up.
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

  const dismissNotice = useCallback(() => {
    clearNoticeTimer()
    setNotice(null)
  }, [clearNoticeTimer])

  const showNotice = useCallback(
    (tone: EmbeddedLoungeNotice['tone'], message: string) => {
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

  // Clean up transient modals when switching `sessionId` or when a keep-alive tab becomes inactive.
  const prevScopeRef = useRef(sessionId)
  useEffect(() => {
    if (prevScopeRef.current !== sessionId) {
      prevScopeRef.current = sessionId
      setPendingMention(null)
      setCompactTargetRoom(null)
      setCompactModalError(null)
      setLightboxTarget(null)
      setDismissedStreamErrorSig(null)
      dismissNotice()
    }
  }, [sessionId, dismissNotice])

  const prevActiveRef = useRef(active)
  useEffect(() => {
    if (prevActiveRef.current && !active) {
      drawerFlushRef.current?.()
      setCompactTargetRoom(null)
      setCompactModalError(null)
      setLightboxTarget(null)
    }
    prevActiveRef.current = active
  }, [active])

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
      setCompactTargetRoom(null)
      setCompactModalError(null)
      setLightboxTarget(null)
      if (settingsOpenRef.current) {
        onCloseSettingsRef.current()
      }
    }
  }, [snapshot.available, snapshot.roomsAuthoritative, room, targetNorm, draftStore])

  // Clear local dismissed error signature once streamError clears so repeated errors resurface.
  useEffect(() => {
    if (!timeline?.streamError) {
      setDismissedStreamErrorSig(null)
    }
  }, [timeline?.streamError])

  // Auto-fading info notice on user-cancelled retry (`APSIS_GROUP_RETRY_CANCELLED`).
  useEffect(() => {
    const errors = timeline?.recentStreamErrors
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
  }, [timeline?.recentStreamErrors, showNotice, t])

  // Reconcile pending speaker retries against committed messages, SSE errors, and authoritative relay state.
  useEffect(() => {
    if (pendingRetries.length === 0) return
    setPendingRetries(prev => {
      if (prev.length === 0) return prev
      let changed = false
      const next: PendingRetryEntry[] = []
      for (const entry of prev) {
        const entryNorm = normalizeApsisSessionId(entry.sessionId)
        const matchedRoom = snapshot.rooms.find(
          r => normalizeApsisSessionId(r.sessionId) === entryNorm,
        )
        if (!matchedRoom) {
          changed = true
          continue
        }
        const tl =
          snapshot.timelines[matchedRoom.sessionId] ??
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
        const activeNow = isRoomRelayActive(matchedRoom.relay)
        const authPendingIds = matchedRoom.relay.pendingRetryMessageIds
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

  const pendingRetryIds = useMemo(() => {
    const ids = new Set<string>()
    if (!room) return ids
    if (Array.isArray(room.relay.pendingRetryMessageIds)) {
      for (const id of room.relay.pendingRetryMessageIds) {
        ids.add(id)
      }
    }
    const roomNorm = normalizeApsisSessionId(room.sessionId)
    for (const entry of pendingRetries) {
      if (normalizeApsisSessionId(entry.sessionId) === roomNorm) {
        ids.add(entry.messageId)
      }
    }
    return ids
  }, [room, pendingRetries])

  const resolvedHumanDisplayName = useMemo(() => {
    const fromRoomEffective = room?.effectiveHumanDisplayName?.trim()
    if (fromRoomEffective && !isDefaultHumanPlaceholder(fromRoomEffective)) {
      return fromRoomEffective
    }
    const roomPersonaId = room?.userPersonaId?.trim()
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
    room?.effectiveHumanDisplayName,
    room?.userPersonaId,
    snapshot.userPersonas,
    snapshot.defaultUserPersonaId,
    snapshot.humanDisplayName,
    t,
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

  const handleSendMessage = useCallback(
    async (text: string, attachments: readonly LoungeAttachmentDraft[]) => {
      const targetRoom = roomRef.current
      if (!targetRoom) return
      drawerFlushRef.current?.()
      try {
        await adapter.sendMessage({
          sessionId: targetRoom.sessionId,
          ...(text ? { text } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        })
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
        throw err
      }
    },
    [adapter, showNotice, t],
  )

  const handleStopRelay = useCallback(async () => {
    const targetRoom = roomRef.current
    if (!targetRoom) return
    try {
      await adapter.stopRelay(targetRoom.sessionId, true)
      showNotice('info', t('lounge.status.interrupted'))
    } catch (err) {
      showNotice('danger', formatLoungeError(err, t))
    }
  }, [adapter, showNotice, t])

  const handleRetryMessage = useCallback(
    (message: LoungeMessage) => {
      const targetRoom = roomRef.current
      if (
        !targetRoom ||
        !adapter.retrySpeaker ||
        isRoomRelayActive(targetRoom.relay) ||
        pendingRetryIds.has(message.id)
      ) {
        return
      }
      const targetSessionId = targetRoom.sessionId
      const roomNorm = normalizeApsisSessionId(targetSessionId)
      const targetMessageId = message.id
      const targetAgentId = message.speaker?.agentId
      const minErrorSeq =
        timeline?.recentStreamErrors?.reduce((max, ev) => Math.max(max, ev.seq), 0) ?? 0
      const minRelaySyncSeq = timeline?.relaySyncSeq ?? 0
      const removeEntry = (): void => {
        setPendingRetries(prev =>
          prev.filter(
            entry =>
              !(
                entry.messageId === targetMessageId &&
                normalizeApsisSessionId(entry.sessionId) === roomNorm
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
          setPendingRetries(prev =>
            prev.map(entry =>
              entry.messageId === targetMessageId &&
              normalizeApsisSessionId(entry.sessionId) === roomNorm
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
    [adapter, timeline, pendingRetryIds, showNotice, t],
  )

  const handleLoadEarlier = useCallback(() => {
    const targetRoom = roomRef.current
    if (!targetRoom) return
    void adapter.loadEarlierMessages(targetRoom.sessionId).catch(err => {
      showNotice('danger', formatLoungeError(err, t))
    })
  }, [adapter, showNotice, t])

  // Recover connection / timeline WITHOUT mutating Focus Lounge's global `activeRoomId`.
  const handleRetryConnection = useCallback(() => {
    const targetRoom = roomRef.current
    const targetId = targetRoom?.sessionId ?? sessionId
    setDismissedStreamErrorSig(null)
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
  }, [adapter, sessionId, showNotice, t])

  const handleDismissTimelineError = useCallback(() => {
    const targetRoom = roomRef.current
    if (!targetRoom) return
    adapter.clearStreamError?.(targetRoom.sessionId)
    if (timeline?.streamError) {
      setDismissedStreamErrorSig(
        `${targetRoom.sessionId}|${String(timeline.streamErrorSeq ?? 0)}|${timeline.streamError}`,
      )
    }
  }, [adapter, timeline?.streamError, timeline?.streamErrorSeq])

  const handleSaveDrawer = useCallback(
    async (input: LoungeRosterUpdateInput) => {
      setSavingDrawerCount(c => c + 1)
      try {
        await adapter.updateRoom(input)
      } catch (err) {
        showNotice('danger', formatLoungeError(err, t))
        throw err
      } finally {
        if (mountedRef.current) {
          setSavingDrawerCount(c => Math.max(0, c - 1))
        }
      }
    },
    [adapter, showNotice, t],
  )

  const handleToggleHideHumanIdentity = useCallback(
    async (nextChecked: boolean) => {
      const targetRoom = roomRef.current
      if (!targetRoom || savingHideHuman) return
      setSavingHideHuman(true)
      try {
        await adapter.updateRoom({
          sessionId: targetRoom.sessionId,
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
    [savingHideHuman, adapter, showNotice, t],
  )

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

  const handleOpenCompactModal = useCallback(() => {
    const targetRoom = roomRef.current
    if (!targetRoom || isRoomRelayActive(targetRoom.relay)) return
    setCompactModalError(null)
    setCompactTargetRoom({
      sessionId: targetRoom.sessionId,
      title: targetRoom.title,
    })
  }, [])

  const handleConfirmCompact = useCallback(() => {
    if (!compactTargetRoom || compacting) return
    const liveRoom = roomRef.current
    if (!liveRoom) {
      setCompactTargetRoom(null)
      return
    }
    if (isRoomRelayActive(liveRoom.relay)) {
      const msg = t('lounge.error.roomBusy')
      setCompactModalError(msg)
      showNotice('warn', msg)
      return
    }
    if (liveRoom.contextUsage && liveRoom.contextUsage.canCompact === false) {
      setCompactTargetRoom(null)
      showNotice('info', t('lounge.drawer.compactNothingNotice'))
      return
    }
    setCompacting(true)
    setCompactModalError(null)
    void adapter
      .compactRoom(compactTargetRoom.sessionId)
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
  }, [compactTargetRoom, compacting, adapter, showNotice, t])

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

  const showStreamClosed = Boolean(room && room.state === 'loaded' && timeline?.streamClosed)
  const showStreamDisconnected = Boolean(
    room && room.state === 'loaded' && !showStreamClosed && timeline?.streamDisconnected,
  )
  const currentStreamErrorSig =
    room && timeline?.streamError
      ? `${room.sessionId}|${String(timeline.streamErrorSeq ?? 0)}|${timeline.streamError}`
      : null
  const visibleStreamError =
    currentStreamErrorSig && currentStreamErrorSig !== dismissedStreamErrorSig
      ? timeline!.streamError!
      : null
  const activeTimelineError = room ? (visibleStreamError || timeline?.error || null) : null
  const isPureStreamError = Boolean(visibleStreamError && !timeline?.error)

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
              embeddedInRightbar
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
              hasTopModalOpen={compactTargetRoom !== null || lightboxTarget !== null}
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
        onCancel={() => setCompactTargetRoom(null)}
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
