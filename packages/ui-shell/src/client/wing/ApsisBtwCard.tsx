import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { resolveKnownToolDisplayLabel } from '../chat/process-model.js'
import {
  closeBtwCard,
  getBtwBranchesForParent,
  getBtwCardUiState,
  selectBtwBranch,
  subscribeBtwCardUi,
  useApsisStore,
  type ApsisBtwBranchViewLike,
  type ApsisBtwClientLike,
  type ApsisBtwMessageItemLike,
} from '../chat/apsis-stores.js'
import styles from './ApsisBtwCard.module.css'

const CLOSE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.iconSvg}
    aria-hidden="true"
  >
    <path d="m4 4 8 8M12 4l-8 8" />
  </svg>
)

const TRASH_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.iconSvg}
    aria-hidden="true"
  >
    <path d="M2.75 4.25h10.5M6 4.25V3h4v1.25M4.25 4.25l.6 8.5h6.3l.6-8.5" />
  </svg>
)

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

export interface ApsisBtwCardProps {
  readonly branches: readonly ApsisBtwBranchViewLike[]
  readonly activeBranchSessionId?: string | null
  readonly messages: readonly ApsisBtwMessageItemLike[]
  readonly loadingMessages?: boolean
  readonly errorMessage?: string | null
  readonly busyAction?: 'followup' | 'promote' | 'delete' | 'cancel' | null
  readonly onSelectBranch?: (sessionId: string) => void
  readonly onFollowup?: (sessionId: string, text: string) => void | Promise<void>
  readonly onCancel?: (sessionId: string) => void | Promise<void>
  readonly onPromote?: (sessionId: string) => void | Promise<void>
  readonly onDelete?: (sessionId: string) => void | Promise<void>
  readonly onCollapse?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Pure presentational translucent glass `/btw` side-question floating card.
 * Supports multi-branch switching, monotonic `readonly`/`incognito` badge,
 * live streaming transcript, bottom multi-turn follow-up input, one-click
 * promotion to formal session, delete confirmation, and collapse.
 */
export const ApsisBtwCard = memo(function ApsisBtwCard({
  branches,
  activeBranchSessionId,
  messages,
  loadingMessages = false,
  errorMessage = null,
  busyAction = null,
  onSelectBranch,
  onFollowup,
  onCancel,
  onPromote,
  onDelete,
  onCollapse,
  t: providedT,
  className,
}: ApsisBtwCardProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [draft, setDraft] = useState('')
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const messagesRef = useRef<HTMLDivElement | null>(null)

  const activeBranch = useMemo(() => {
    if (branches.length === 0) return null
    if (activeBranchSessionId) {
      const matched = branches.find(b => b.sessionId === activeBranchSessionId)
      if (matched) return matched
    }
    return branches[0] ?? null
  }, [branches, activeBranchSessionId])

  useEffect(() => {
    setConfirmingDelete(false)
  }, [activeBranch?.sessionId])

  useEffect(() => {
    const el = messagesRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages.length, activeBranch?.streamRevision, activeBranch?.sessionId])

  const handleSubmit = useCallback(() => {
    if (!activeBranch || !onFollowup) return
    const trimmed = draft.trim()
    if (!trimmed || busyAction !== null) return
    setDraft('')
    void onFollowup(activeBranch.sessionId, trimmed)
  }, [activeBranch, onFollowup, draft, busyAction])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault()
        handleSubmit()
      }
    },
    [handleSubmit],
  )

  if (!activeBranch) return null

  const memoryBadgeText =
    activeBranch.memoryMode === 'incognito'
      ? t('btw.card.memoryIncognito')
      : t('btw.card.memoryReadonly')

  const trimmedDraft = draft.trim()
  const showStop = activeBranch.running && trimmedDraft.length === 0 && Boolean(onCancel)

  return (
    <section
      className={className ? `${styles.card} ${className}` : styles.card}
      aria-label={t('btw.card.title')}
      data-apsis-btw-card="true"
      data-btw-session-id={activeBranch.sessionId}
      data-btw-memory-mode={activeBranch.memoryMode}
      data-btw-running={activeBranch.running ? 'true' : 'false'}
    >
      <header className={styles.header}>
        <div className={styles.headerLead}>
          <h3 className={styles.title}>{t('btw.card.title')}</h3>
          <span
            className={cx(
              styles.memoryBadge,
              activeBranch.memoryMode === 'incognito' && styles.memoryBadgeIncognito,
            )}
            data-apsis-btw-memory-badge={activeBranch.memoryMode}
          >
            {memoryBadgeText}
          </span>
        </div>

        <div className={styles.headerActions}>
          {confirmingDelete ? (
            <>
              <button
                type="button"
                className={cx(styles.actionPill, styles.actionPillDanger)}
                disabled={busyAction !== null}
                data-apsis-btw-action="confirm-delete"
                onClick={() => {
                  setConfirmingDelete(false)
                  void onDelete?.(activeBranch.sessionId)
                }}
              >
                {t('btw.card.deleteConfirm')}
              </button>
              <button
                type="button"
                className={styles.actionPill}
                disabled={busyAction !== null}
                data-apsis-btw-action="cancel-delete"
                onClick={() => setConfirmingDelete(false)}
              >
                {t('btw.card.cancelDelete')}
              </button>
            </>
          ) : (
            <>
              {onPromote && (
                <button
                  type="button"
                  className={styles.actionPill}
                  disabled={busyAction !== null}
                  data-apsis-btw-action="promote"
                  onClick={() => void onPromote(activeBranch.sessionId)}
                >
                  {busyAction === 'promote' ? t('btw.card.promoting') : t('btw.card.promote')}
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  className={cx(styles.iconBtn, styles.iconBtnDanger)}
                  disabled={busyAction !== null}
                  aria-label={t('btw.card.delete')}
                  title={t('btw.card.delete')}
                  data-apsis-btw-action="delete"
                  onClick={() => setConfirmingDelete(true)}
                >
                  {TRASH_ICON}
                </button>
              )}
              {onCollapse && (
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={t('btw.card.collapse')}
                  title={t('btw.card.collapse')}
                  data-apsis-btw-action="collapse"
                  onClick={onCollapse}
                >
                  {CLOSE_ICON}
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {branches.length > 1 && (
        <div className={styles.branchBar} role="tablist" data-apsis-btw-branch-bar="true">
          {branches.map(branch => {
            const selected = branch.sessionId === activeBranch.sessionId
            const label = branch.title?.trim() || branch.firstQuestion?.trim() || t('btw.card.title')
            return (
              <button
                key={branch.sessionId}
                type="button"
                role="tab"
                aria-selected={selected}
                className={cx(styles.branchTab, selected && styles.branchTabActive)}
                data-apsis-btw-branch-tab={branch.sessionId}
                title={label}
                onClick={() => onSelectBranch?.(branch.sessionId)}
              >
                {branch.running && <span className={styles.runningDot} aria-hidden="true" />}
                <span className={styles.branchTabTitle}>{label}</span>
              </button>
            )
          })}
        </div>
      )}

      <div ref={messagesRef} className={styles.messages} data-apsis-btw-messages="true">
        {errorMessage && (
          <div className={styles.errorBanner} role="alert" data-apsis-btw-error="true">
            {errorMessage}
          </div>
        )}

        {messages.length === 0 ? (
          <p className={styles.emptyNotice}>
            {loadingMessages || activeBranch.running
              ? t('btw.card.emptyMessages')
              : activeBranch.firstQuestion || t('btw.card.emptyMessages')}
          </p>
        ) : (
          messages.map(item => {
            if (item.role === 'user') {
              return (
                <div key={item.id} className={styles.msgUser} data-btw-role="user">
                  {item.text}
                </div>
              )
            }
            if (item.role === 'tool') {
              const toolLabel = resolveKnownToolDisplayLabel(item.toolName, t) || 'tool'
              const text =
                item.toolStatus === 'error'
                  ? t('btw.card.toolError', { tool: toolLabel })
                  : item.toolStatus === 'done'
                    ? t('btw.card.toolDone', { tool: toolLabel })
                    : t('btw.card.toolRunning', { tool: toolLabel })
              return (
                <div
                  key={item.id}
                  className={cx(styles.msgTool, item.toolStatus === 'error' && styles.msgToolError)}
                  data-btw-role="tool"
                >
                  {item.toolStatus === 'running' && (
                    <span className={styles.runningDot} aria-hidden="true" />
                  )}
                  <span>{text}</span>
                </div>
              )
            }
            return (
              <div key={item.id} className={styles.msgAssistant} data-btw-role="assistant">
                {item.reasoning ? (
                  <div className={styles.reasoningBox}>{item.reasoning}</div>
                ) : null}
                {item.text}
              </div>
            )
          })
        )}

        {activeBranch.running && (
          <div className={styles.streamingRow} role="status" data-apsis-btw-streaming="true">
            <span className={styles.runningDot} aria-hidden="true" />
            <span>{t('btw.card.streaming')}</span>
          </div>
        )}
      </div>

      <div className={styles.composer}>
        <textarea
          rows={1}
          className={styles.input}
          value={draft}
          placeholder={t('btw.card.inputPlaceholder')}
          aria-label={t('btw.card.inputPlaceholder')}
          data-apsis-btw-input="true"
          disabled={busyAction === 'promote' || busyAction === 'delete'}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        {showStop ? (
          <button
            type="button"
            className={cx(styles.sendBtn, styles.sendBtnStop)}
            disabled={busyAction !== null}
            data-apsis-btw-action="stop"
            onClick={() => void onCancel?.(activeBranch.sessionId)}
          >
            {t('btw.card.stop')}
          </button>
        ) : (
          <button
            type="button"
            className={styles.sendBtn}
            disabled={trimmedDraft.length === 0 || busyAction !== null}
            data-apsis-btw-action="send"
            onClick={handleSubmit}
          >
            {t('btw.card.send')}
          </button>
        )}
      </div>
    </section>
  )
})

export interface ApsisBtwFloatingOverlayProps {
  readonly parentSessionId: string | null | undefined
  readonly btwClient: ApsisBtwClientLike | undefined
  readonly onOpenPromotedSession?: (sessionId: string) => void | Promise<void>
  readonly t?: ShellTranslate
}

/**
 * Connected floating `/btw` overlay subscribed to `btwClient.store` and the cross-slot
 * `btwCardUi` state. Automatically re-syncs branch messages whenever `streamRevision` advances.
 */
export function ApsisBtwFloatingOverlay({
  parentSessionId,
  btwClient,
  onOpenPromotedSession,
  t,
}: ApsisBtwFloatingOverlayProps): ReactNode {
  const btwSnapshot = useApsisStore(btwClient?.store)
  const uiState = useSyncExternalStore(
    subscribeBtwCardUi,
    () => getBtwCardUiState(parentSessionId),
    () => getBtwCardUiState(parentSessionId),
  )

  const branches = useMemo(
    () => getBtwBranchesForParent(btwSnapshot, parentSessionId),
    [btwSnapshot, parentSessionId],
  )

  const activeBranch = useMemo(() => {
    if (branches.length === 0) return null
    if (uiState.activeBranchSessionId) {
      const matched = branches.find(b => b.sessionId === uiState.activeBranchSessionId)
      if (matched) return matched
    }
    return branches[0] ?? null
  }, [branches, uiState.activeBranchSessionId])

  const [messages, setMessages] = useState<readonly ApsisBtwMessageItemLike[]>([])
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<'followup' | 'promote' | 'delete' | 'cancel' | null>(
    null,
  )

  const activeBranchId = activeBranch?.sessionId ?? null
  const activeStreamRev = activeBranch?.streamRevision ?? 0
  const activeRunning = Boolean(activeBranch?.running)
  const activeMessageCount = activeBranch?.messageCount ?? 0

  const activeBranchIdRef = useRef<string | null>(activeBranchId)
  activeBranchIdRef.current = activeBranchId
  const isOpenRef = useRef<boolean>(uiState.open)
  isOpenRef.current = uiState.open
  const mountedRef = useRef<boolean>(true)
  const inFlightBranchRef = useRef<string | null>(null)
  const dirtyRef = useRef<boolean>(false)
  const appliedRevisionRef = useRef<number>(-1)
  const abortControllerRef = useRef<AbortController | null>(null)

  const abortInFlight = useCallback(() => {
    const ctrl = abortControllerRef.current
    abortControllerRef.current = null
    if (ctrl) {
      try {
        ctrl.abort()
      } catch {
        // Ignore abort errors.
      }
    }
    inFlightBranchRef.current = null
    dirtyRef.current = false
  }, [])

  const syncBranchMessages = useCallback(
    (branchId: string) => {
      if (!mountedRef.current || !isOpenRef.current || !btwClient) return
      if (branchId !== activeBranchIdRef.current) return

      // Coalesce concurrent triggers for the same branch so slow networks never starve.
      if (inFlightBranchRef.current === branchId) {
        dirtyRef.current = true
        return
      }
      if (inFlightBranchRef.current !== null && inFlightBranchRef.current !== branchId) {
        abortInFlight()
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      abortControllerRef.current = controller
      inFlightBranchRef.current = branchId
      dirtyRef.current = false

      void btwClient
        .getMessages(branchId, controller ? { signal: controller.signal } : undefined)
        .then(result => {
          if (
            !mountedRef.current ||
            controller?.signal.aborted ||
            !isOpenRef.current ||
            activeBranchIdRef.current !== branchId
          ) {
            return
          }
          const incomingRev =
            typeof result.streamRevision === 'number' && Number.isFinite(result.streamRevision)
              ? result.streamRevision
              : null
          if (incomingRev !== null && incomingRev > 0) {
            if (incomingRev < appliedRevisionRef.current) {
              return
            }
            appliedRevisionRef.current = incomingRev
          }
          setMessages(result.items ?? [])
          setErrorMessage(null)
        })
        .catch(err => {
          if (
            !mountedRef.current ||
            controller?.signal.aborted ||
            !isOpenRef.current ||
            activeBranchIdRef.current !== branchId
          ) {
            return
          }
          setErrorMessage(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null
          }
          if (inFlightBranchRef.current === branchId) {
            inFlightBranchRef.current = null
          }
          if (!mountedRef.current || !isOpenRef.current || activeBranchIdRef.current !== branchId) {
            return
          }
          if (dirtyRef.current) {
            dirtyRef.current = false
            syncBranchMessages(branchId)
          } else {
            setLoadingMessages(false)
          }
        })
    },
    [btwClient, abortInFlight],
  )

  // Immediately isolate & clear stale transcript whenever switching branches or closing.
  useEffect(() => {
    abortInFlight()
    appliedRevisionRef.current = -1
    setMessages([])
    setErrorMessage(null)
    setLoadingMessages(Boolean(uiState.open && activeBranchId && btwClient))
  }, [uiState.open, activeBranchId, btwClient, abortInFlight])

  // Single-flight coalesced sync on open, branch switch, or streamRevision/running/count updates.
  useEffect(() => {
    if (!uiState.open || !activeBranchId || !btwClient) return
    syncBranchMessages(activeBranchId)
  }, [
    uiState.open,
    activeBranchId,
    activeStreamRev,
    activeRunning,
    activeMessageCount,
    btwClient,
    syncBranchMessages,
  ])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortInFlight()
    }
  }, [abortInFlight])

  const handleSelectBranch = useCallback(
    (branchSessionId: string) => {
      selectBtwBranch(parentSessionId, branchSessionId)
    },
    [parentSessionId],
  )

  const handleFollowup = useCallback(
    async (branchSessionId: string, text: string) => {
      if (!btwClient) return
      setBusyAction('followup')
      setErrorMessage(null)
      try {
        await btwClient.followup(branchSessionId, text)
        if (mountedRef.current && activeBranchIdRef.current === branchSessionId) {
          syncBranchMessages(branchSessionId)
        }
      } catch (err) {
        if (mountedRef.current && activeBranchIdRef.current === branchSessionId) {
          setErrorMessage(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) {
          setBusyAction(null)
        }
      }
    },
    [btwClient, syncBranchMessages],
  )

  const handleCancel = useCallback(
    async (branchSessionId: string) => {
      if (!btwClient) return
      setBusyAction('cancel')
      setErrorMessage(null)
      try {
        await btwClient.cancel(branchSessionId)
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyAction(null)
      }
    },
    [btwClient],
  )

  const handlePromote = useCallback(
    async (branchSessionId: string) => {
      if (!btwClient) return
      setBusyAction('promote')
      setErrorMessage(null)
      try {
        await btwClient.promote(branchSessionId)
        closeBtwCard(parentSessionId)
        await onOpenPromotedSession?.(branchSessionId)
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyAction(null)
      }
    },
    [btwClient, parentSessionId, onOpenPromotedSession],
  )

  const handleDelete = useCallback(
    async (branchSessionId: string) => {
      if (!btwClient) return
      setBusyAction('delete')
      setErrorMessage(null)
      try {
        await btwClient.deleteBranch(branchSessionId)
        const remaining = branches.filter(b => b.sessionId !== branchSessionId)
        if (remaining.length === 0) {
          closeBtwCard(parentSessionId)
        } else {
          selectBtwBranch(parentSessionId, remaining[0]!.sessionId)
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyAction(null)
      }
    },
    [btwClient, branches, parentSessionId],
  )

  const handleCollapse = useCallback(() => {
    closeBtwCard(parentSessionId)
  }, [parentSessionId])

  if (!uiState.open || !parentSessionId || branches.length === 0) {
    return null
  }

  return (
    <ApsisBtwCard
      branches={branches}
      activeBranchSessionId={activeBranchId}
      messages={messages}
      loadingMessages={loadingMessages}
      errorMessage={errorMessage}
      busyAction={busyAction}
      onSelectBranch={handleSelectBranch}
      onFollowup={handleFollowup}
      onCancel={handleCancel}
      onPromote={handlePromote}
      onDelete={handleDelete}
      onCollapse={handleCollapse}
      t={t}
    />
  )
}
