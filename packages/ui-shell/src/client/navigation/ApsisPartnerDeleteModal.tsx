import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { normalizeHexColor } from '../memory-page/avatar-utils.js'
import type { NavigationSessionItem } from './session-model.js'
import css from './ApsisSessionActionModals.module.css'

const MAX_PREVIEW_SESSIONS = 8

export interface PartnerDeleteTarget {
  readonly agentId: string
  readonly displayName: string
  readonly accentColor?: string
  readonly bio?: string
}

export interface ApsisPartnerDeleteModalProps {
  readonly target: PartnerDeleteTarget | null
  /** Non-blank 1v1 sessions owned by this partner (active + archived, excluding Lounge groups & unpromoted `/btw`). */
  readonly ownedSessions: readonly NavigationSessionItem[]
  /** Extra running session count (e.g. blank+running or running attached `/btw` children) not already in `ownedSessions`. */
  readonly extraRunningCount?: number
  /** Count of unpromoted `/btw` side-question branches attached to `ownedSessions` that will cascade-delete with their parent. */
  readonly attachedBtwCount?: number
  /** Blocking reason when partner is actively speaking in Lounge, dreaming, or running a background trigger. */
  readonly activeBackgroundReason?: string | null
  /** Blocking reason when ownership snapshots are still syncing or partner deletion service is unavailable. */
  readonly notReadyReason?: string | null
  /** Initial state of the purge-memory checkbox (defaults to `true` per UX-2.5B). */
  readonly defaultPurgeMemory?: boolean
  readonly deleting?: boolean
  readonly errorMessage?: string | null
  readonly onCancel: () => void
  readonly onConfirm: (options: { readonly purgeMemory: boolean }) => void | Promise<void>
  readonly themeAttr?: string
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
}

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

/**
 * Shared crystal-glass high-risk confirmation dialog for deleting a partner together with
 * all owned 1v1 sessions (active, archived, and attached unpromoted `/btw`), while explicitly
 * keeping multi-partner Lounge group rooms & shared public facts untouched, and letting the user
 * choose whether to permanently purge private long-term memory & SQLite index (checked by default).
 *
 * Used identically from both surfaces:
 * 1. Companions & Memory -> Partner Profile -> Danger Zone
 * 2. 3D Star Atlas partner-star drag into Black Hole singularity
 */
export function ApsisPartnerDeleteModal({
  target,
  ownedSessions,
  extraRunningCount = 0,
  attachedBtwCount = 0,
  activeBackgroundReason = null,
  notReadyReason = null,
  defaultPurgeMemory = true,
  deleting = false,
  errorMessage = null,
  onCancel,
  onConfirm,
  themeAttr,
  portalDialog = true,
  t: providedT,
}: ApsisPartnerDeleteModalProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const dialogTitleId = useId()
  const purgeCheckboxId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  const [purgeMemory, setPurgeMemory] = useState<boolean>(defaultPurgeMemory)
  const deletingRef = useRef(deleting)
  deletingRef.current = deleting
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  // Reset checkbox back to default whenever a new partner target opens.
  useEffect(() => {
    if (target) {
      setPurgeMemory(defaultPurgeMemory)
    }
  }, [target?.agentId, defaultPurgeMemory])

  // P2-06: Stabilize focus save/restore lifecycle on dialog open/close only (never release background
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
  const isBlockedByBackground = Boolean(activeBackgroundReason)
  const isBlockedByNotReady = Boolean(notReadyReason)
  const confirmDisabled =
    deleting || isBlockedByLive || isBlockedByBackground || isBlockedByNotReady

  const safeAccent = target.accentColor ? normalizeHexColor(target.accentColor) : undefined
  const dotStyle: CSSProperties | undefined = safeAccent
    ? ({ '--apsis-agent-dot': safeAccent } as CSSProperties)
    : undefined

  const node = (
    <div
      className={css.dialogBackdrop}
      data-apsis-modal-backdrop="true"
      data-apsis-partner-delete-backdrop="true"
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
        data-apsis-partner-delete-dialog="true"
        data-agent-id={target.agentId}
        data-deleting={deleting ? 'true' : 'false'}
      >
        <h3 id={dialogTitleId} className={css.dialogTitle}>
          {t('partner.delete.title')}
        </h3>

        <div className={css.dialogTargetBlock} title={`${target.displayName} (${target.agentId})`}>
          <div className={css.dialogTargetHeaderRow}>
            <span className={css.dialogAccentDot} style={dotStyle} aria-hidden="true" />
            <div className={css.dialogTargetTitle}>{target.displayName}</div>
          </div>
          <div className={css.dialogTargetPath}>@{target.agentId}</div>
        </div>

        <p className={css.dialogBody}>
          {t('partner.delete.desc', { name: target.displayName })}
        </p>

        <p className={css.dialogSafeNote} data-apsis-partner-lounge-safe="true">
          {t('partner.delete.loungeSafe')}
        </p>

        {isBlockedByNotReady && (
          <p className={css.dialogWarning} role="alert" data-apsis-partner-delete-not-ready="true">
            {notReadyReason}
          </p>
        )}

        {isBlockedByLive && (
          <p className={css.dialogWarning} role="alert" data-apsis-partner-delete-live="true">
            {t('partner.delete.liveWarning', { count: totalRunningCount })}
          </p>
        )}

        {isBlockedByBackground && !isBlockedByLive && (
          <p className={css.dialogWarning} role="alert" data-apsis-partner-delete-bg="true">
            {activeBackgroundReason}
          </p>
        )}

        {ownedSessions.length > 0 ? (
          <>
            <p className={css.dialogBody} data-apsis-partner-delete-summary="true">
              {archivedCount > 0
                ? t('partner.delete.sessionsWithArchived', {
                    count: ownedSessions.length,
                    archived: archivedCount,
                  })
                : t('partner.delete.sessionsHeading', { count: ownedSessions.length })}
            </p>
            <ul className={css.cascadeList} data-apsis-partner-session-list="true">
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
                  {t('partner.delete.moreSessions', { count: hiddenCount })}
                </li>
              )}
            </ul>
            {attachedBtwCount > 0 && (
              <p className={css.dialogBody} data-apsis-partner-delete-btw="true">
                {t('partner.delete.attachedBtw', { count: attachedBtwCount })}
              </p>
            )}
          </>
        ) : !isBlockedByNotReady ? (
          <p className={css.dialogBody} data-apsis-partner-delete-empty="true">
            {t('partner.delete.sessionsEmpty')}
          </p>
        ) : null}

        <div
          className={cx(css.dialogCheckboxCard, purgeMemory && css.dialogCheckboxCardDanger)}
          data-apsis-partner-purge-box="true"
        >
          <label className={css.dialogCheckboxLabel} htmlFor={purgeCheckboxId}>
            <input
              id={purgeCheckboxId}
              type="checkbox"
              className={css.dialogCheckboxInput}
              checked={purgeMemory}
              disabled={deleting}
              data-apsis-partner-purge-checkbox="true"
              onChange={e => setPurgeMemory(e.target.checked)}
            />
            <span>{t('partner.delete.purgeMemoryLabel')}</span>
          </label>
          <p className={css.dialogCheckboxHint} data-apsis-partner-purge-hint="true">
            {purgeMemory
              ? t('partner.delete.purgeMemoryHintChecked')
              : t('partner.delete.purgeMemoryHintUnchecked')}
          </p>
        </div>

        {errorMessage && (
          <p className={css.dialogError} role="alert" data-apsis-partner-delete-error="true">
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
            {t('partner.delete.cancel')}
          </button>
          <button
            type="button"
            className={css.dialogConfirmBtn}
            data-apsis-partner-delete-confirm="true"
            disabled={confirmDisabled}
            onClick={() => {
              void onConfirm({ purgeMemory })
            }}
          >
            {deleting ? t('partner.delete.deleting') : t('partner.delete.confirm')}
          </button>
        </div>
      </div>
    </div>
  )

  return portalDialog && typeof document !== 'undefined' && document.body
    ? createPortal(node, document.body)
    : node
}
