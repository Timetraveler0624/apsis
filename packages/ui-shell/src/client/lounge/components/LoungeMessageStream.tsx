import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { attachLongCodeFoldManager } from '../../prism/long-code-fold.js'
import { SettingsButton } from '../../settings/components/SettingsControls.js'
import type { LoungeCodeBlockRenderContext, LoungeMentionTarget } from '../markdown.js'
import { isRoomRelayActive, type LoungeMessage, type LoungeRoomSummary, type LoungeRoomTimelineState } from '../types.js'
import { LoungeLiveDraftItem, LoungeMessageItem } from './LoungeMessageItem.js'
import { cx, type ImageLightboxTarget } from './LoungeShared.js'
import css from './LoungeMessageStream.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const NEAR_BOTTOM_THRESHOLD_PX = 96

export interface LoungeMessageStreamProps {
  readonly room: LoungeRoomSummary
  readonly timeline: LoungeRoomTimelineState | undefined
  readonly humanDisplayName?: string
  readonly pendingRetryIds?: ReadonlySet<string>
  readonly variant?: 'focus' | 'embedded'
  /** Set false when hosted inside a hidden keep-alive tab (`display: none`) so stick-to-bottom state is preserved and restored on reveal. Defaults to true. */
  readonly active?: boolean
  readonly onLoadEarlier: () => void
  readonly onRetryMessage?: (message: LoungeMessage) => void
  readonly onPreviewImage?: (target: ImageLightboxTarget) => void
  /** Optional custom fenced code-block renderer threaded to `LoungeMarkdown` (e.g. inline ArtifactCardBlock / Mermaid). */
  readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
  readonly t: ShellTranslate
}

export function LoungeMessageStream({
  room,
  timeline,
  humanDisplayName,
  pendingRetryIds,
  variant = 'focus',
  active = true,
  onLoadEarlier,
  onRetryMessage,
  onPreviewImage,
  renderCodeBlock,
  t,
}: LoungeMessageStreamProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const nearBottomRef = useRef(true)
  const stickToBottomBeforeHideRef = useRef(true)
  const pendingRevealRestoreRef = useRef(false)
  const activeRef = useRef(active)
  activeRef.current = active
  const prevActiveRef = useRef(active)
  const [showJumpLatest, setShowJumpLatest] = useState(false)
  const prevScrollHeightRef = useRef<number | null>(null)
  const prevFirstMsgIdRef = useRef<string | null>(null)

  const messages = timeline?.messages ?? []
  const liveDrafts = timeline?.liveDrafts ?? []
  const loading = timeline?.loading ?? false
  const loadingOlder = timeline?.loadingOlder ?? false
  const hasMore = timeline?.hasMore ?? false
  const relayActive = isRoomRelayActive(room.relay)

  const mentionTargets = useMemo<readonly LoungeMentionTarget[]>(
    () =>
      room.members.map(member => ({
        agentId: member.agentId,
        displayName: member.displayName,
        accentColor: member.accentColor,
      })),
    [room.members],
  )

  const retriedMessageIds = useMemo(() => {
    const ids = new Set<string>()
    for (const msg of messages) {
      const targetId = msg.speaker?.retryOfMessageId?.trim()
      if (targetId) ids.add(targetId)
    }
    return ids
  }, [messages])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current
    if (!el) return
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior })
    } else {
      el.scrollTop = el.scrollHeight
    }
    nearBottomRef.current = true
    stickToBottomBeforeHideRef.current = true
    setShowJumpLatest(false)
  }, [])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    // P2-05: Ignore zero-size scroll reads while hidden (`display: none`) or during active-reveal snapback
    // so stick-to-bottom tracking is never clobbered by layout collapse/expansion.
    if (!activeRef.current || pendingRevealRestoreRef.current) return
    if (el.scrollHeight <= 0 && el.clientHeight <= 0) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX
    nearBottomRef.current = nearBottom
    stickToBottomBeforeHideRef.current = nearBottom
    setShowJumpLatest(!nearBottom && el.scrollHeight > el.clientHeight + NEAR_BOTTOM_THRESHOLD_PX)
  }, [])

  // Reset scroll to bottom when switching rooms.
  useEffect(() => {
    nearBottomRef.current = true
    stickToBottomBeforeHideRef.current = true
    pendingRevealRestoreRef.current = false
    setShowJumpLatest(false)
    prevScrollHeightRef.current = null
    prevFirstMsgIdRef.current = null
    if (activeRef.current) {
      scrollToBottom('auto')
    }
  }, [room.sessionId, scrollToBottom])

  // P2-05: Preserve stick-to-bottom across keep-alive tab hide (`display: none`) and snap back to latest on reveal.
  useIsomorphicLayoutEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (wasActive && !active) {
      stickToBottomBeforeHideRef.current = nearBottomRef.current
      pendingRevealRestoreRef.current = false
      return
    }
    if (!wasActive && active) {
      if (stickToBottomBeforeHideRef.current || nearBottomRef.current) {
        pendingRevealRestoreRef.current = true
        const el = scrollRef.current
        if (el && el.scrollHeight > 0) {
          scrollToBottom('auto')
        }
        if (typeof requestAnimationFrame === 'function') {
          let cancelled = false
          const rafId = requestAnimationFrame(() => {
            if (cancelled) return
            if (stickToBottomBeforeHideRef.current || nearBottomRef.current) {
              scrollToBottom('auto')
            }
            pendingRevealRestoreRef.current = false
          })
          return () => {
            cancelled = true
            pendingRevealRestoreRef.current = false
            if (typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(rafId)
            }
          }
        }
        pendingRevealRestoreRef.current = false
      }
    }
  }, [active, scrollToBottom])

  // Preserve viewport position when older messages are prepended, or follow bottom if near bottom.
  const latestDraftSignature = liveDrafts
    .map(draft => `${draft.attemptId}:${String(draft.text.length)}:${String(draft.reasoning.length)}`)
    .join('|')
  const firstMessageId = messages[0]?.id ?? null
  const lastMessageId = messages[messages.length - 1]?.id ?? null

  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (!active || (el.scrollHeight <= 0 && el.clientHeight <= 0)) {
      prevFirstMsgIdRef.current = firstMessageId
      return
    }

    // If older messages were prepended (first message changed while scrollHeight snapshot exists), preserve offset.
    if (
      prevScrollHeightRef.current !== null &&
      prevFirstMsgIdRef.current !== null &&
      firstMessageId !== null &&
      firstMessageId !== prevFirstMsgIdRef.current
    ) {
      const delta = el.scrollHeight - prevScrollHeightRef.current
      if (delta > 0) {
        el.scrollTop += delta
      }
      prevScrollHeightRef.current = null
      prevFirstMsgIdRef.current = firstMessageId
      return
    }

    prevFirstMsgIdRef.current = firstMessageId
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [active, firstMessageId, lastMessageId, messages.length, latestDraftSignature])

  // Attach long-code-fold fallback ONLY when mounted standalone (outside ApsisSpatialBridge root shell).
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (typeof el.closest === 'function' && el.closest('[data-apsis-root-shell]') !== null) {
      return
    }
    const controller = attachLongCodeFoldManager(el, {
      scrollContainer: el,
      defaultFolded: true,
      t,
    })
    return () => {
      controller.dispose()
    }
  }, [t])

  const handleLoadEarlierClick = useCallback(() => {
    const el = scrollRef.current
    if (el) {
      prevScrollHeightRef.current = el.scrollHeight
      prevFirstMsgIdRef.current = messages[0]?.id ?? null
    }
    onLoadEarlier()
  }, [messages, onLoadEarlier])

  const isEmpty = !loading && messages.length === 0 && liveDrafts.length === 0

  return (
    <div
      className={cx(css.streamHost, variant === 'embedded' && css.streamHostEmbedded)}
      data-lounge-variant={variant}
    >
      <div
        ref={scrollRef}
        className={css.scrollArea}
        data-conversation-scroll="true"
        data-apsis-lounge-stream="true"
        onScroll={handleScroll}
      >
        <div className={css.streamInner}>
          {hasMore && (
            <div className={css.loadEarlierRow}>
              <SettingsButton
                size="sm"
                variant="ghost"
                disabled={loadingOlder}
                data-testid="lounge-load-earlier-btn"
                onClick={handleLoadEarlierClick}
              >
                {loadingOlder
                  ? t('lounge.stream.loadingEarlier')
                  : t('lounge.stream.loadEarlier')}
              </SettingsButton>
            </div>
          )}

          {loading && messages.length === 0 && liveDrafts.length === 0 ? (
            <div className={css.emptyState} data-testid="lounge-stream-loading">
              <p className={css.emptyDesc}>{t('lounge.common.loading')}</p>
            </div>
          ) : isEmpty ? (
            <div className={css.emptyState} data-testid="lounge-stream-empty">
              <h3 className={css.emptyTitle}>{t('lounge.stream.emptyTitle')}</h3>
              <p className={css.emptyDesc}>{t('lounge.stream.emptyDesc')}</p>
            </div>
          ) : (
            <div className={css.messageStack}>
              {messages.map(message => (
                <LoungeMessageItem
                  key={message.id}
                  message={message}
                  mentionTargets={mentionTargets}
                  humanDisplayName={humanDisplayName}
                  relayActive={relayActive}
                  retrying={Boolean(pendingRetryIds?.has(message.id))}
                  retried={retriedMessageIds.has(message.id)}
                  onRetryMessage={onRetryMessage}
                  onPreviewImage={onPreviewImage}
                  renderCodeBlock={renderCodeBlock}
                  t={t}
                />
              ))}

              {liveDrafts.map(draft => (
                <LoungeLiveDraftItem
                  key={draft.attemptId}
                  draft={draft}
                  mentionTargets={mentionTargets}
                  renderCodeBlock={renderCodeBlock}
                  t={t}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {showJumpLatest && (
        <button
          type="button"
          className={css.jumpLatestBtn}
          aria-label={t('lounge.stream.scrollToLatest')}
          title={t('lounge.stream.scrollToLatest')}
          data-testid="lounge-scroll-latest-btn"
          onClick={() => scrollToBottom('smooth')}
        >
          ↓ {t('lounge.stream.scrollToLatest')}
        </button>
      )}
    </div>
  )
}
