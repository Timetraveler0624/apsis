import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ApsisDeleteSessionPreviewLike,
  ApsisDeleteSessionResultLike,
} from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { AtlasSessionNode } from './atlasTypes.js'
import css from './ApsisAtlasDeleteModal.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

function resolveNearestApsisTheme(anchorEl: Element | null): string | undefined {
  if (typeof document === 'undefined') return undefined
  if (anchorEl && typeof anchorEl.closest === 'function') {
    const themedAncestor = anchorEl.closest('[data-apsis-theme]')
    const ancestorTheme = themedAncestor?.getAttribute('data-apsis-theme')?.trim()
    if (ancestorTheme) return ancestorTheme
  }
  const rootTheme = document.documentElement?.getAttribute?.('data-apsis-theme')?.trim()
  if (rootTheme) return rootTheme
  const shellTheme = document
    .querySelector?.('[data-apsis-root-shell][data-apsis-theme], [data-apsis-theme]')
    ?.getAttribute('data-apsis-theme')
    ?.trim()
  return shellTheme || undefined
}

export interface ApsisAtlasDeleteModalProps {
  readonly session: AtlasSessionNode | null
  readonly previewDeleteSession?: (
    sessionId: string,
    agentId?: string,
  ) => Promise<ApsisDeleteSessionPreviewLike>
  readonly deleteSession?: (
    sessionId: string,
    options?: {
      readonly agentId?: string
      readonly forbidLive?: boolean
    },
  ) => Promise<ApsisDeleteSessionResultLike | void>
  /** Permanent delete callback for UX-5 Lounge multi-partner rooms (`session.isGroup === true`). */
  readonly deleteLoungeRoom?: (sessionId: string) => Promise<void>
  readonly onArchiveInstead?: (sessionId: string) => void | Promise<void>
  readonly onDeleted?: (sessionId: string) => void
  readonly onClose: () => void
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
}

export function ApsisAtlasDeleteModal({
  session,
  previewDeleteSession,
  deleteSession,
  deleteLoungeRoom,
  onArchiveInstead,
  onDeleted,
  onClose,
  portalDialog = true,
  t: providedT,
}: ApsisAtlasDeleteModalProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const titleId = useId()

  const [phase, setPhase] = useState<'loading' | 'ready' | 'deleting' | 'error'>('loading')
  const [preview, setPreview] = useState<ApsisDeleteSessionPreviewLike | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [retrySeq, setRetrySeq] = useState<number>(0)
  const [resolvedTheme, setResolvedTheme] = useState<string | undefined>(() =>
    resolveNearestApsisTheme(null),
  )
  const mountedRef = useRef(true)
  const portalAnchorRef = useRef<HTMLSpanElement | null>(null)
  const inlineBackdropRef = useRef<HTMLDivElement | null>(null)
  const activeSessionIdRef = useRef<string | null>(session?.id ?? null)
  activeSessionIdRef.current = session?.id ?? null
  const sessionRef = useRef<AtlasSessionNode | null>(session)
  sessionRef.current = session

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (!session) return
    const anchorEl = portalDialog
      ? portalAnchorRef.current
      : (inlineBackdropRef.current?.parentElement ?? null)
    const nextTheme = resolveNearestApsisTheme(anchorEl)
    setResolvedTheme(prev => (prev === nextTheme ? prev : nextTheme))
  }, [session?.id, portalDialog])

  const sessionId = session?.id ?? null
  const sessionPartnerId = session?.partnerId ?? ''
  const sessionIsGroup = Boolean(session?.isGroup)

  useEffect(() => {
    if (!sessionId) return
    const current = sessionRef.current
    if (!current || current.id !== sessionId) return
    let cancelled = false
    setErrorMsg(null)
    setPreview(null)

    if (sessionIsGroup) {
      if (typeof deleteLoungeRoom === 'function') {
        setPreview({
          sessionId: current.id,
          agentId: current.partnerId,
          cascadedSessionIds: [current.id],
          affectedAgentIds: [...(current.participants ?? [])],
          isLive: current.streaming,
        })
        setPhase('ready')
      } else {
        setErrorMsg(t('atlas.delete.groupUnsupported'))
        setPhase('error')
      }
      return () => {
        cancelled = true
      }
    }

    if (typeof previewDeleteSession !== 'function') {
      setPreview({
        sessionId: current.id,
        agentId: current.partnerId,
        cascadedSessionIds: [current.id],
        affectedAgentIds: [current.partnerId],
        isLive: current.streaming,
      })
      setPhase('ready')
      return () => {
        cancelled = true
      }
    }

    setPhase('loading')
    void previewDeleteSession(sessionId, sessionPartnerId).then(
      res => {
        if (cancelled) return
        setPreview(res)
        setPhase('ready')
      },
      () => {
        if (cancelled) return
        setErrorMsg(t('drawer.delete.failed'))
        setPhase('error')
      },
    )
    return () => {
      cancelled = true
    }
  }, [sessionId, sessionPartnerId, sessionIsGroup, previewDeleteSession, deleteLoungeRoom, retrySeq, t])

  // Keep Lounge preview `isLive` synchronized when the live session's `streaming` flag changes while modal stays open
  useEffect(() => {
    if (!session || !session.isGroup) return
    setPreview(prev => {
      if (!prev || prev.sessionId !== session.id || prev.isLive === session.streaming) return prev
      return { ...prev, isLive: session.streaming }
    })
  }, [session?.id, session?.isGroup, session?.streaming])

  useEffect(() => {
    if (!session || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (phase !== 'deleting') {
          onClose()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [session, phase, onClose])

  const canDeleteCurrentSession = session?.isGroup
    ? typeof deleteLoungeRoom === 'function'
    : typeof deleteSession === 'function'

  const isPreviewVerified =
    Boolean(session) &&
    phase === 'ready' &&
    preview !== null &&
    preview.sessionId === session?.id &&
    !preview.isLive &&
    !session?.streaming &&
    canDeleteCurrentSession

  const handleConfirmDelete = useCallback(async () => {
    const liveSession = sessionRef.current
    if (!liveSession || !isPreviewVerified) return
    // Re-check live busy/streaming state immediately before invoking destructive deletion (`UX6-P1-01`).
    if (liveSession.streaming) {
      setErrorMsg(t('drawer.delete.liveWarning'))
      return
    }
    const targetId = liveSession.id
    setPhase('deleting')
    setErrorMsg(null)
    try {
      if (liveSession.isGroup) {
        if (typeof deleteLoungeRoom !== 'function') return
        await deleteLoungeRoom(targetId)
      } else {
        if (typeof deleteSession !== 'function') return
        await deleteSession(targetId, {
          agentId: liveSession.partnerId,
          forbidLive: true,
        })
      }
      if (!mountedRef.current || activeSessionIdRef.current !== targetId) return
      onDeleted?.(targetId)
      onClose()
    } catch (err) {
      if (!mountedRef.current || activeSessionIdRef.current !== targetId) return
      const rawMsg = err instanceof Error ? err.message.trim() : ''
      const isBusyErr =
        liveSession.streaming ||
        /busy|running|live|relay|active|运行|忙碌|发言/iu.test(rawMsg)
      if (isBusyErr) {
        setErrorMsg(rawMsg || t('drawer.delete.liveWarning'))
      } else if (liveSession.isGroup && rawMsg) {
        setErrorMsg(rawMsg)
      } else {
        setErrorMsg(t('drawer.delete.failed'))
      }
      setPhase('error')
    }
  }, [isPreviewVerified, deleteLoungeRoom, deleteSession, onDeleted, onClose, t])

  const handleArchiveInstead = useCallback(async () => {
    if (!session || phase === 'deleting' || typeof onArchiveInstead !== 'function') return
    const targetId = session.id
    setPhase('deleting')
    setErrorMsg(null)
    try {
      await onArchiveInstead(targetId)
      if (!mountedRef.current || activeSessionIdRef.current !== targetId) return
      onClose()
    } catch {
      if (!mountedRef.current || activeSessionIdRef.current !== targetId) return
      setErrorMsg(t('drawer.archived.actionFailed'))
      setPhase('error')
    }
  }, [session, phase, onArchiveInstead, onClose, t])

  if (!session) return null

  const isLive = Boolean(preview?.isLive || session.streaming)
  const cascadeCount = Math.max(0, (preview?.cascadedSessionIds?.length ?? 1) - 1)
  const themeAttr = resolvedTheme

  const modalNode = (
    <div
      ref={portalDialog ? undefined : inlineBackdropRef}
      className={css.backdrop}
      data-apsis-atlas-delete-modal="true"
      data-apsis-theme={themeAttr}
      onClick={event => {
        if (event.target === event.currentTarget && phase !== 'deleting') {
          onClose()
        }
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={css.card}
      >
        <h3 id={titleId} className={css.title}>
          {t('atlas.delete.title')}
        </h3>

        <p className={css.desc}>
          {t('atlas.delete.descPrefix')}
          <span className={css.target}>{session.title}</span>
          {t('atlas.delete.descSuffix')}
        </p>

        {phase === 'loading' && (
          <p className={css.hint} aria-busy="true">
            {t('drawer.delete.loading')}
          </p>
        )}

        {phase === 'ready' && preview && (
          <p className={css.hint}>
            {cascadeCount > 0
              ? t('drawer.delete.summary', { count: cascadeCount })
              : t('drawer.delete.singleSummary')}
          </p>
        )}

        {isLive && (
          <p className={css.warning} role="alert">
            {t('drawer.delete.liveWarning')}
          </p>
        )}

        {errorMsg && (
          <p className={css.warning} role="alert">
            {errorMsg}
          </p>
        )}

        <div className={css.actions}>
          <button
            type="button"
            className={css.btnGhost}
            disabled={phase === 'deleting'}
            onClick={onClose}
          >
            {t('atlas.delete.cancel')}
          </button>

          {phase === 'error' &&
            ((!session.isGroup && typeof previewDeleteSession === 'function') ||
              (session.isGroup && typeof deleteLoungeRoom === 'function')) && (
              <button
                type="button"
                className={css.btnGhost}
                data-atlas-delete-retry="true"
                onClick={() => setRetrySeq(prev => prev + 1)}
              >
                {t('atlas.delete.retryPreview')}
              </button>
            )}

          {!session.archived && onArchiveInstead && (
            <button
              type="button"
              className={css.btnWarm}
              disabled={phase === 'deleting'}
              onClick={() => void handleArchiveInstead()}
            >
              {t('atlas.delete.archiveInstead')}
            </button>
          )}

          <button
            type="button"
            className={css.btnDanger}
            data-atlas-delete-confirm="true"
            disabled={!isPreviewVerified}
            onClick={() => void handleConfirmDelete()}
          >
            {phase === 'deleting'
              ? t('drawer.delete.deleting')
              : t('atlas.delete.confirm')}
          </button>
        </div>
      </div>
    </div>
  )

  return portalDialog && typeof document !== 'undefined' && document.body ? (
    <>
      <span ref={portalAnchorRef} hidden aria-hidden="true" />
      {createPortal(modalNode, document.body)}
    </>
  ) : (
    modalNode
  )
}
