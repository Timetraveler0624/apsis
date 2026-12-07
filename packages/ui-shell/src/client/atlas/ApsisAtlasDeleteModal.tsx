import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type {
  ApsisDeleteSessionPreviewLike,
  ApsisDeleteSessionResultLike,
} from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { AtlasSessionNode } from './atlasTypes.js'
import css from './ApsisAtlasDeleteModal.module.css'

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
  const mountedRef = useRef(true)
  const activeSessionIdRef = useRef<string | null>(session?.id ?? null)
  activeSessionIdRef.current = session?.id ?? null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!session) return
    let cancelled = false
    setErrorMsg(null)
    setPreview(null)

    if (session.isGroup) {
      setErrorMsg(t('atlas.delete.groupUnsupported'))
      setPhase('error')
      return () => {
        cancelled = true
      }
    }

    if (typeof previewDeleteSession !== 'function') {
      setPreview({
        sessionId: session.id,
        agentId: session.partnerId,
        cascadedSessionIds: [session.id],
        affectedAgentIds: [session.partnerId],
        isLive: session.streaming,
      })
      setPhase('ready')
      return () => {
        cancelled = true
      }
    }

    setPhase('loading')
    void previewDeleteSession(session.id, session.partnerId).then(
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
  }, [session, previewDeleteSession, retrySeq, t])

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

  const isPreviewVerified =
    Boolean(session) &&
    !session?.isGroup &&
    phase === 'ready' &&
    preview !== null &&
    preview.sessionId === session?.id &&
    !preview.isLive &&
    !session?.streaming &&
    typeof deleteSession === 'function'

  const handleConfirmDelete = useCallback(async () => {
    if (!session || !isPreviewVerified || typeof deleteSession !== 'function') return
    const targetId = session.id
    setPhase('deleting')
    setErrorMsg(null)
    try {
      await deleteSession(targetId, {
        agentId: session.partnerId,
        forbidLive: true,
      })
      if (!mountedRef.current || activeSessionIdRef.current !== targetId) return
      onDeleted?.(targetId)
      onClose()
    } catch {
      if (!mountedRef.current || activeSessionIdRef.current !== targetId) return
      setErrorMsg(t('drawer.delete.failed'))
      setPhase('error')
    }
  }, [session, isPreviewVerified, deleteSession, onDeleted, onClose, t])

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
  const themeAttr =
    typeof document !== 'undefined'
      ? (document.documentElement.getAttribute('data-apsis-theme') ?? undefined)
      : undefined

  const modalNode = (
    <div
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

          {phase === 'error' && !session.isGroup && typeof previewDeleteSession === 'function' && (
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

  return portalDialog && typeof document !== 'undefined' && document.body
    ? createPortal(modalNode, document.body)
    : modalNode
}
