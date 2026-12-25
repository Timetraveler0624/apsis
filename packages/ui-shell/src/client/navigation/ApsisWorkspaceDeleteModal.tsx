import { useEffect, useId, useMemo, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { NavigationSessionItem } from './session-model.js'
import css from './ApsisSessionActionModals.module.css'

const MAX_PREVIEW_SESSIONS = 8

export interface WorkspaceDeleteTarget {
  readonly workspaceId: string
  readonly title: string
  readonly path?: string | null
}

export interface ApsisWorkspaceDeleteModalProps {
  readonly target: WorkspaceDeleteTarget | null
  /** Non-blank sessions owned by this workspace (active + archived, excluding Daily Chat / Lounge / `/btw`). */
  readonly ownedSessions: readonly NavigationSessionItem[]
  /** Extra running session count (e.g. blank+running or running attached `/btw` children) not already in `ownedSessions`. */
  readonly extraRunningCount?: number
  /** Count of unpromoted `/btw` side-question branches attached to `ownedSessions` that will cascade-delete with their parent. */
  readonly attachedBtwCount?: number
  /** Count of cold sessions attached to this workspace whose mode metadata is missing (`hasExplicitMode === false`). */
  readonly uncertainSessionCount?: number
  /** Blocking reason when ownership snapshots are still syncing or workspace deletion service is unavailable. */
  readonly notReadyReason?: string | null
  readonly deleting?: boolean
  readonly errorMessage?: string | null
  readonly onCancel: () => void
  readonly onConfirm: () => void | Promise<void>
  readonly themeAttr?: string
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
}

/**
 * Shared crystal-glass high-risk confirmation dialog for deleting a project workspace
 * together with all sessions (and their exclusive memories) belonging to it, while
 * explicitly reassuring the user that local files on disk are NEVER touched.
 *
 * Used identically from all 3 surfaces:
 * 1. Home Hero workspace picker dropdown
 * 2. Left Session Drawer workspace group header
 * 3. 3D Star Atlas workspace-star drag into Black Hole singularity
 */
export function ApsisWorkspaceDeleteModal({
  target,
  ownedSessions,
  extraRunningCount = 0,
  attachedBtwCount = 0,
  uncertainSessionCount = 0,
  notReadyReason = null,
  deleting = false,
  errorMessage = null,
  onCancel,
  onConfirm,
  themeAttr,
  portalDialog = true,
  t: providedT,
}: ApsisWorkspaceDeleteModalProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const dialogTitleId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const deletingRef = useRef(deleting)
  deletingRef.current = deleting
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  // D4A-17: Stabilize focus save/restore lifecycle on dialog open/close only (never release background
  // focus early when `deleting` toggles to `true` and disables child buttons), and keep focus trapped
  // on the dialog container itself when all child controls are temporarily disabled.
  const isOpen = Boolean(target)
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (cancelBtnRef.current && !cancelBtnRef.current.disabled) {
      cancelBtnRef.current.focus?.()
    } else {
      dialogRef.current?.focus?.()
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!deletingRef.current) onCancelRef.current()
        return
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusables.length === 0) {
          event.preventDefault()
          dialogRef.current.focus?.()
          return
        }
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        const active = document.activeElement as HTMLElement | null
        if (event.shiftKey) {
          if (!active || active === first || !dialogRef.current.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (!active || active === last || !dialogRef.current.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [isOpen])

  // Keep focus anchored inside the dialog while deleting disables all buttons.
  useEffect(() => {
    if (!isOpen || !deleting || typeof document === 'undefined') return
    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      dialogRef.current.focus?.()
    }
  }, [isOpen, deleting])

  if (!target) return null

  const runningSessions = ownedSessions.filter(s => Boolean(s.running))
  const totalRunningCount = runningSessions.length + Math.max(0, extraRunningCount)
  const archivedCount = ownedSessions.filter(s => Boolean(s.archived)).length
  const visibleSessions = ownedSessions.slice(0, MAX_PREVIEW_SESSIONS)
  const hiddenCount = Math.max(0, ownedSessions.length - visibleSessions.length)
  const isBlockedByLive = totalRunningCount > 0
  const isBlockedByNotReady = Boolean(notReadyReason)
  const isBlockedByUncertain = uncertainSessionCount > 0
  const confirmDisabled =
    deleting || isBlockedByLive || isBlockedByNotReady || isBlockedByUncertain

  const node = (
    <div
      className={css.dialogBackdrop}
      data-apsis-modal-backdrop="true"
      data-apsis-workspace-delete-backdrop="true"
      data-apsis-theme={themeAttr}
      onClick={event => {
        if (event.target === event.currentTarget && !deleting) {
          onCancel()
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        className={css.dialogCard}
        data-apsis-workspace-delete-dialog="true"
        data-workspace-id={target.workspaceId}
        data-deleting={deleting ? 'true' : 'false'}
      >
        <h3 id={dialogTitleId} className={css.dialogTitle}>
          {t('workspace.delete.title')}
        </h3>

        <div className={css.dialogTargetBlock} title={target.path || target.title}>
          <div className={css.dialogTargetTitle}>{target.title}</div>
          {target.path && <div className={css.dialogTargetPath}>{target.path}</div>}
        </div>

        <p className={css.dialogBody}>
          {t('workspace.delete.desc', { name: target.title })}
        </p>

        <p className={css.dialogSafeNote} data-apsis-workspace-files-safe="true">
          {t('workspace.delete.filesSafe')}
        </p>

        {isBlockedByNotReady && (
          <p className={css.dialogWarning} role="alert" data-apsis-workspace-delete-not-ready="true">
            {notReadyReason}
          </p>
        )}

        {isBlockedByUncertain && !isBlockedByNotReady && (
          <p className={css.dialogWarning} role="alert" data-apsis-workspace-delete-uncertain="true">
            {t('workspace.delete.uncertainWarning', { count: uncertainSessionCount })}
          </p>
        )}

        {isBlockedByLive && (
          <p className={css.dialogWarning} role="alert" data-apsis-workspace-delete-live="true">
            {t('workspace.delete.liveWarning', { count: totalRunningCount })}
          </p>
        )}

        {ownedSessions.length > 0 ? (
          <>
            <p className={css.dialogBody} data-apsis-workspace-delete-summary="true">
              {archivedCount > 0
                ? t('workspace.delete.sessionsWithArchived', {
                    count: ownedSessions.length,
                    archived: archivedCount,
                  })
                : t('workspace.delete.sessionsHeading', { count: ownedSessions.length })}
            </p>
            <ul className={css.cascadeList} data-apsis-workspace-session-list="true">
              {visibleSessions.map(session => (
                <li key={session.id} className={css.cascadeItem}>
                  <div className={css.cascadeItemRow}>
                    <span className={css.cascadeItemTitle}>
                      {session.title?.trim() || t('drawer.untitled')}
                    </span>
                    {session.running ? (
                      <span className={css.cascadeItemBadge}>{t('drawer.badge.running')}</span>
                    ) : session.archived ? (
                      <span className={css.cascadeItemBadge}>{t('drawer.archived.badge')}</span>
                    ) : null}
                  </div>
                </li>
              ))}
              {hiddenCount > 0 && (
                <li className={css.cascadeMore}>
                  {t('workspace.delete.moreSessions', { count: hiddenCount })}
                </li>
              )}
            </ul>
            {attachedBtwCount > 0 && (
              <p className={css.dialogBody} data-apsis-workspace-delete-btw="true">
                {t('workspace.delete.attachedBtw', { count: attachedBtwCount })}
              </p>
            )}
          </>
        ) : !isBlockedByNotReady ? (
          <p className={css.dialogBody} data-apsis-workspace-delete-empty="true">
            {t('workspace.delete.sessionsEmpty')}
          </p>
        ) : null}

        {errorMessage && (
          <p className={css.dialogError} role="alert" data-apsis-workspace-delete-error="true">
            {errorMessage}
          </p>
        )}

        <div className={css.dialogActions}>
          <button
            ref={cancelBtnRef}
            type="button"
            className={css.dialogCancelBtn}
            disabled={deleting}
            onClick={onCancel}
          >
            {t('workspace.delete.cancel')}
          </button>
          <button
            type="button"
            className={css.dialogConfirmBtn}
            data-apsis-workspace-delete-confirm="true"
            disabled={confirmDisabled}
            onClick={() => {
              void onConfirm()
            }}
          >
            {deleting ? t('workspace.delete.deleting') : t('workspace.delete.confirm')}
          </button>
        </div>
      </div>
    </div>
  )

  return portalDialog && typeof document !== 'undefined' && document.body
    ? createPortal(node, document.body)
    : node
}
