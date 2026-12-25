import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { normalizeApsisSessionId } from '../chat/apsis-stores.js'
import type { ShellTranslate } from '../i18n.js'
import {
  isRoomRelayActive,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeMessage,
  type LoungeRoomSummary,
  type LoungeRoomTimelineState,
  type LoungeRosterUpdateInput,
  type LoungeSnapshot,
} from './types.js'
import { formatLoungeError, isDefaultHumanPlaceholder } from './components/LoungeShared.js'

const SUCCESS_BANNER_TIMEOUT_MS = 3500
const INFO_BANNER_TIMEOUT_MS = 4000

export interface LoungeNotice {
  readonly tone: 'info' | 'success' | 'warn' | 'danger'
  readonly message: string
}

export interface CompactTargetRoom {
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

export interface UseLoungeRoomActionsOptions {
  readonly adapter: LoungeAdapter
  readonly snapshot: LoungeSnapshot
  readonly room: LoungeRoomSummary | null
  readonly timeline: LoungeRoomTimelineState | undefined
  readonly drawerFlushRef: MutableRefObject<(() => void) | null>
  readonly t: ShellTranslate
}

export interface UseLoungeRoomActionsResult {
  readonly mountedRef: MutableRefObject<boolean>
  readonly notice: LoungeNotice | null
  readonly showNotice: (tone: LoungeNotice['tone'], message: string) => void
  readonly dismissNotice: () => void
  readonly savingDrawerCount: number
  readonly savingHideHuman: boolean
  readonly pendingRetryIds: ReadonlySet<string>
  readonly compacting: boolean
  readonly compactTargetRoom: CompactTargetRoom | null
  readonly compactModalError: string | null
  readonly clearCompactModal: () => void
  readonly clearDismissedStreamError: () => void
  readonly resolvedHumanDisplayName: string
  readonly showStreamClosed: boolean
  readonly showStreamDisconnected: boolean
  readonly activeTimelineError: string | null
  readonly isPureStreamError: boolean
  readonly handleSendMessage: (
    text: string,
    attachments: readonly LoungeAttachmentDraft[],
  ) => Promise<void>
  readonly handleStopRelay: () => Promise<void>
  readonly handleRetryMessage: (message: LoungeMessage) => void
  readonly handleLoadEarlier: () => void
  readonly handleDismissTimelineError: () => void
  readonly handleSaveDrawer: (input: LoungeRosterUpdateInput) => Promise<void>
  readonly handleToggleHideHumanIdentity: (nextChecked: boolean) => Promise<void>
  readonly handleOpenCompactModal: () => void
  readonly handleConfirmCompact: () => void
}

/**
 * Shared Lounge room action state machine used by both full-page `ApsisLoungePage` and
 * Star Atlas `ApsisEmbeddedLounge` (eliminates ~250 lines of duplicated retry reconciliation,
 * compaction verification, human identity resolution, and notice/stream-error handling).
 */
export function useLoungeRoomActions({
  adapter,
  snapshot,
  room,
  timeline,
  drawerFlushRef,
  t,
}: UseLoungeRoomActionsOptions): UseLoungeRoomActionsResult {
  const [savingDrawerCount, setSavingDrawerCount] = useState(0)
  const [savingHideHuman, setSavingHideHuman] = useState(false)
  const [pendingRetries, setPendingRetries] = useState<readonly PendingRetryEntry[]>([])
  const [compacting, setCompacting] = useState(false)
  const [compactTargetRoom, setCompactTargetRoom] = useState<CompactTargetRoom | null>(null)
  const [compactModalError, setCompactModalError] = useState<string | null>(null)
  const [notice, setNotice] = useState<LoungeNotice | null>(null)
  const [dismissedStreamErrorSig, setDismissedStreamErrorSig] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastNotifiedCancelSeqRef = useRef(0)
  const roomRef = useRef<LoungeRoomSummary | null>(room)
  roomRef.current = room
  const roomsRef = useRef<readonly LoungeRoomSummary[]>(snapshot.rooms)
  roomsRef.current = snapshot.rooms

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

  const clearCompactModal = useCallback(() => {
    setCompactTargetRoom(null)
    setCompactModalError(null)
  }, [])

  const clearDismissedStreamError = useCallback(() => {
    setDismissedStreamErrorSig(null)
  }, [])

  // Clear local dismissed signature once streamError clears so repeated errors resurface.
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
          if (
            entry.sawPendingInRelay ||
            (entry.accepted && currentRelaySyncSeq > entry.minRelaySyncSeq)
          ) {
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
    [adapter, drawerFlushRef, showNotice, t],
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
      const targetNorm = normalizeApsisSessionId(targetSessionId)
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
    [adapter, timeline, pendingRetryIds, showNotice, t],
  )

  const handleLoadEarlier = useCallback(() => {
    const targetRoom = roomRef.current
    if (!targetRoom) return
    void adapter.loadEarlierMessages(targetRoom.sessionId).catch(err => {
      showNotice('danger', formatLoungeError(err, t))
    })
  }, [adapter, showNotice, t])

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
    const targetSessionId = compactTargetRoom.sessionId
    const targetNorm = normalizeApsisSessionId(targetSessionId)
    const liveRoom =
      roomsRef.current.find(r => normalizeApsisSessionId(r.sessionId) === targetNorm) ??
      roomRef.current
    if (!liveRoom || normalizeApsisSessionId(liveRoom.sessionId) !== targetNorm) {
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
  }, [compactTargetRoom, compacting, adapter, showNotice, t])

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

  return {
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
  }
}
