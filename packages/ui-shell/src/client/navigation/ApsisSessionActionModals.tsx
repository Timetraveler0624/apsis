import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  normalizeApsisSessionId,
  type ApsisDeleteSessionPreviewLike,
} from '../chat/apsis-stores.js'
import type { NavigationSessionItem } from './session-model.js'
import css from './ApsisSessionActionModals.module.css'

export interface SessionDeleteModalState {
  readonly session: NavigationSessionItem
  readonly agentId?: string
  readonly phase: 'loading' | 'ready' | 'deleting' | 'error'
  readonly preview: ApsisDeleteSessionPreviewLike | null
  readonly errorMessage: string | null
}

export interface ApsisSessionDeleteModalProps {
  readonly state: SessionDeleteModalState | null
  readonly sessionTitleById?: ReadonlyMap<string, string>
  readonly onCancel: () => void
  readonly onConfirm: () => void | Promise<void>
  readonly themeAttr?: string
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
}

/**
 * Shared crystal-glass cascade deletion confirmation dialog used by both
 * `ApsisSessionDrawer` and the conversation header `⋯` session action center.
 */
export function ApsisSessionDeleteModal({
  state,
  sessionTitleById,
  onCancel,
  onConfirm,
  themeAttr,
  portalDialog = true,
  t: providedT,
}: ApsisSessionDeleteModalProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const dialogTitleId = useId()

  useEffect(() => {
    if (!state || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && state.phase !== 'deleting') {
        event.stopPropagation()
        onCancel()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [state, onCancel])

  if (!state) return null

  const targetNorm = normalizeApsisSessionId(state.session.id)
  const derivedCascadeIds = state.preview
    ? state.preview.cascadedSessionIds.filter(cid => normalizeApsisSessionId(cid) !== targetNorm)
    : []

  const node = (
    <div
      className={css.dialogBackdrop}
      data-apsis-delete-backdrop="true"
      data-apsis-theme={themeAttr}
      onClick={event => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        className={css.dialogCard}
        data-apsis-delete-dialog="true"
        data-phase={state.phase}
      >
        <h3 id={dialogTitleId} className={css.dialogTitle}>
          {t('drawer.delete.title')}
        </h3>

        <div className={css.dialogTarget}>
          {state.session.title?.trim() || t('drawer.untitled')}
        </div>

        {state.phase === 'loading' ? (
          <p className={css.dialogBody} aria-busy="true">
            {t('drawer.delete.loading')}
          </p>
        ) : state.preview?.isLive ? (
          <p className={css.dialogWarning} role="alert" data-apsis-delete-live="true">
            {t('drawer.delete.liveWarning')}
          </p>
        ) : state.preview ? (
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
                    {sessionTitleById?.get(cid) ??
                      sessionTitleById?.get(normalizeApsisSessionId(cid)) ??
                      cid}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}

        {state.errorMessage && (
          <p className={css.dialogError} role="alert" data-apsis-delete-error="true">
            {state.errorMessage}
          </p>
        )}

        <div className={css.dialogActions}>
          <button
            type="button"
            className={css.dialogCancelBtn}
            disabled={state.phase === 'deleting'}
            onClick={onCancel}
          >
            {t('drawer.delete.cancel')}
          </button>
          <button
            type="button"
            className={css.dialogConfirmBtn}
            data-apsis-delete-confirm="true"
            disabled={
              state.phase !== 'ready' ||
              !state.preview ||
              state.preview.isLive
            }
            onClick={() => {
              void onConfirm()
            }}
          >
            {state.phase === 'deleting'
              ? t('drawer.delete.deleting')
              : t('drawer.delete.confirm')}
          </button>
        </div>
      </div>
    </div>
  )

  return portalDialog && typeof document !== 'undefined' && document.body
    ? createPortal(node, document.body)
    : node
}

export interface ApsisSessionRenameModalProps {
  readonly sessionId: string | null
  readonly initialTitle: string
  readonly onSubmit: (sessionId: string, nextTitle: string) => void | Promise<void>
  readonly onCancel: () => void
  readonly themeAttr?: string
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
}

/**
 * Compact crystal-glass modal for renaming a session from the conversation header `⋯` menu
 * (when the left session drawer may be closed).
 */
export function ApsisSessionRenameModal({
  sessionId,
  initialTitle,
  onSubmit,
  onCancel,
  themeAttr,
  portalDialog = true,
  t: providedT,
}: ApsisSessionRenameModalProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const dialogTitleId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [draft, setDraft] = useState(initialTitle)
  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const sessionIdRef = useRef<string | null>(sessionId)
  sessionIdRef.current = sessionId

  useEffect(() => {
    if (sessionId === null) return
    setDraft(initialTitle)
    setSaving(false)
    setErrorMessage(null)
    const timer = setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => {
      clearTimeout(timer)
    }
  }, [sessionId, initialTitle])

  useEffect(() => {
    if (sessionId === null || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !saving) {
        event.stopPropagation()
        onCancel()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [sessionId, saving, onCancel])

  if (sessionId === null) return null

  const trimmed = draft.trim()
  const canSubmit = trimmed.length > 0 && !saving

  const handleCommit = async (): Promise<void> => {
    if (!canSubmit) return
    const targetId = sessionId
    setSaving(true)
    setErrorMessage(null)
    try {
      await onSubmit(targetId, trimmed)
      if (sessionIdRef.current === targetId) {
        setSaving(false)
      }
    } catch {
      if (sessionIdRef.current === targetId) {
        setSaving(false)
        setErrorMessage(t('header.session.renameFailed'))
      }
    }
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void handleCommit()
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape' && !saving) {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
  }

  const node = (
    <div
      className={css.dialogBackdrop}
      data-apsis-rename-backdrop="true"
      data-apsis-theme={themeAttr}
      onClick={event => {
        if (event.target === event.currentTarget && !saving) onCancel()
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        className={css.dialogCard}
        data-apsis-rename-dialog="true"
        onSubmit={handleFormSubmit}
      >
        <h3 id={dialogTitleId} className={css.dialogTitle}>
          {t('header.session.renameTitle')}
        </h3>

        <input
          ref={inputRef}
          type="text"
          className={css.renameModalInput}
          data-apsis-rename-modal-input="true"
          value={draft}
          placeholder={t('header.session.renamePlaceholder')}
          aria-label={t('header.session.renameTitle')}
          disabled={saving}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={handleInputKeyDown}
        />

        {errorMessage && (
          <p className={css.dialogError} role="alert" data-apsis-rename-error="true">
            {errorMessage}
          </p>
        )}

        <div className={css.dialogActions}>
          <button
            type="button"
            className={css.dialogCancelBtn}
            disabled={saving}
            onClick={onCancel}
          >
            {t('drawer.action.renameCancel')}
          </button>
          <button
            type="submit"
            className={css.dialogPrimaryBtn}
            data-apsis-rename-modal-submit="true"
            disabled={!canSubmit}
          >
            {t('header.session.renameSave')}
          </button>
        </div>
      </form>
    </div>
  )

  return portalDialog && typeof document !== 'undefined' && document.body
    ? createPortal(node, document.body)
    : node
}
