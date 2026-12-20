import {
  Fragment,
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
  captureBtwSelectionToken,
  clearBtwDraft,
  clearBtwDraftIfVersion,
  closeBtwCard,
  commitBtwSelectionIfCurrent,
  getBtwBranchesForParent,
  getBtwCardUiState,
  getBtwDraftVersion,
  getBtwDraftsMap,
  isBtwSelectionTokenCurrent,
  selectBtwBranch,
  setBtwComposingNew,
  setBtwDraft,
  subscribeBtwCardUi,
  useApsisStore,
  type ApsisBtwBranchViewLike,
  type ApsisBtwClientLike,
  type ApsisBtwMessageItemLike,
} from '../chat/apsis-stores.js'
import {
  parseMarkdownBlocks,
  parseMarkdownInline,
  sanitizeMarkdownUrl,
  type MarkdownBlockNode,
  type MarkdownInlineToken,
} from '../artifacts/markdown-lite.js'
import { ApsisBtwIcon } from './ApsisRightbarIcons.js'
import styles from './ApsisBtwCard.module.css'

const NEW_BRANCH_DRAFT_KEY = '__new__'
const AUTO_SCROLL_THRESHOLD_PX = 40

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

const PLUS_ICON = (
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
    <path d="M8 3.25v9.5M3.25 8h9.5" />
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

function renderInlineTokens(tokens: readonly MarkdownInlineToken[], keyPrefix: string): ReactNode[] {
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}:${idx}`
    switch (tok.type) {
      case 'text':
        return <Fragment key={key}>{tok.text}</Fragment>
      case 'code':
        return <code key={key}>{tok.text}</code>
      case 'strong':
        return <strong key={key}>{renderInlineTokens(tok.children, key)}</strong>
      case 'em':
        return <em key={key}>{renderInlineTokens(tok.children, key)}</em>
      case 'del':
        return <del key={key}>{renderInlineTokens(tok.children, key)}</del>
      case 'link': {
        const safeHref = sanitizeMarkdownUrl(tok.href, 'link')
        if (!safeHref) return <Fragment key={key}>{renderInlineTokens(tok.children, key)}</Fragment>
        return (
          <a key={key} href={safeHref} target="_blank" rel="noopener noreferrer">
            {renderInlineTokens(tok.children, key)}
          </a>
        )
      }
      case 'image':
        return <Fragment key={key}>{tok.alt || tok.src}</Fragment>
    }
  })
}

function renderMarkdownBlockNodes(blocks: readonly MarkdownBlockNode[], keyPrefix: string): ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}:${idx}`
    switch (block.type) {
      case 'heading': {
        const content = renderInlineTokens(parseMarkdownInline(block.text), key)
        if (block.level === 1) return <h1 key={key}>{content}</h1>
        if (block.level === 2) return <h2 key={key}>{content}</h2>
        if (block.level === 3) return <h3 key={key}>{content}</h3>
        return <h4 key={key}>{content}</h4>
      }
      case 'paragraph':
        return <p key={key}>{renderInlineTokens(parseMarkdownInline(block.text), key)}</p>
      case 'code':
        return (
          <pre key={key} data-lang={block.lang || undefined}>
            <code>{block.code}</code>
          </pre>
        )
      case 'blockquote':
        return <blockquote key={key}>{renderMarkdownBlockNodes(block.blocks, key)}</blockquote>
      case 'list': {
        const ListTag = block.ordered ? 'ol' : 'ul'
        return (
          <ListTag key={key}>
            {block.items.map((item, i) => (
              <li key={`${key}:${i}`}>
                {renderInlineTokens(parseMarkdownInline(item.text), `${key}:${i}`)}
              </li>
            ))}
          </ListTag>
        )
      }
      case 'table':
        return (
          <pre key={key}>
            <code>
              {[block.headers.join(' | '), ...block.rows.map(r => r.join(' | '))].join('\n')}
            </code>
          </pre>
        )
      case 'hr':
        return <hr key={key} />
    }
  })
}

const BtwMarkdownBody = memo(function BtwMarkdownBody({ text }: { readonly text: string }): ReactNode {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text])
  if (!text) return null
  return <div className={styles.mdBody}>{renderMarkdownBlockNodes(blocks, 'md')}</div>
})

const BtwReasoningDisclosure = memo(function BtwReasoningDisclosure({
  reasoning,
  label,
}: {
  readonly reasoning: string
  readonly label: string
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className={styles.reasoningWrap}>
      <button
        type="button"
        className={styles.reasoningToggle}
        aria-expanded={expanded}
        data-apsis-btw-reasoning-toggle="true"
        onClick={() => setExpanded(prev => !prev)}
      >
        <span>{expanded ? '▾' : '▸'}</span>
        <span>{label}</span>
      </button>
      {expanded ? (
        <div className={styles.reasoningBox} data-apsis-btw-reasoning-body="true">
          {reasoning}
        </div>
      ) : null}
    </div>
  )
})

export interface ApsisBtwCardProps {
  readonly variant?: 'floating' | 'docked'
  readonly branches: readonly ApsisBtwBranchViewLike[]
  readonly activeBranchSessionId?: string | null
  readonly messages: readonly ApsisBtwMessageItemLike[]
  readonly loadingMessages?: boolean
  readonly errorMessage?: string | null
  readonly busyAction?: 'create' | 'followup' | 'promote' | 'delete' | 'cancel' | null
  readonly parentSessionBlank?: boolean
  readonly parentIneligibleReason?: 'blank' | 'subagent' | 'group' | null
  /** Optional controlled `+ New` compose mode (shared with external `/btw` store, `UX4-P2-06`). */
  readonly composingNew?: boolean
  readonly onComposingNewChange?: (next: boolean) => void
  /** Optional controlled external drafts map (persists across rightbar tab unmounts, `UX4-P2-07`). */
  readonly draftsByKey?: Readonly<Record<string, string>>
  readonly onDraftChange?: (draftKey: string, value: string) => void
  readonly onSelectBranch?: (sessionId: string) => void
  readonly onCreateBranch?: (question: string) => void | boolean | Promise<void | boolean>
  readonly onFollowup?: (sessionId: string, text: string) => void | boolean | Promise<void | boolean>
  readonly onCancel?: (sessionId: string) => void | Promise<void>
  readonly onPromote?: (sessionId: string) => void | Promise<void>
  readonly onDelete?: (sessionId: string) => void | Promise<void>
  /** Optional full DSH main-conversation element rendered for the active branch (UX-4 R2-C). */
  readonly embeddedConversation?: ReactNode
  readonly onCollapse?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

function localizeBtwError(err: unknown, t: ShellTranslate): string {
  const raw = err instanceof Error ? err.message : String(err)
  const lower = raw.toLowerCase()
  if (lower.includes('apsis_btw_empty_question') || lower.includes('empty question')) {
    return t('btw.command.emptyQuestion')
  }
  if (lower.includes('subagent')) {
    return t('btw.card.subagentDisabled')
  }
  if (lower.includes('group')) {
    return t('btw.card.groupDisabled')
  }
  if (lower.includes('blank') || lower.includes('no messages') || lower.includes('empty session')) {
    return t('btw.card.blankDisabled')
  }
  return raw
}

/**
 * Translucent glass `/btw` side-question panel (docked natively inside the right sidebar
 * tab in UX-4, with `'floating'` layout preserved for standalone previews & unit tests).
 */
export const ApsisBtwCard = memo(function ApsisBtwCard({
  variant = 'floating',
  branches,
  activeBranchSessionId,
  messages,
  loadingMessages = false,
  errorMessage = null,
  busyAction = null,
  parentSessionBlank = false,
  parentIneligibleReason = null,
  composingNew: controlledComposingNew,
  onComposingNewChange,
  draftsByKey: controlledDraftsByKey,
  onDraftChange,
  onSelectBranch,
  onCreateBranch,
  onFollowup,
  onCancel,
  onPromote,
  onDelete,
  embeddedConversation,
  onCollapse,
  t: providedT,
  className,
}: ApsisBtwCardProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [localDraftsByKey, setLocalDraftsByKey] = useState<Readonly<Record<string, string>>>({})
  const [localComposingNew, setLocalComposingNew] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const messagesRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const stickToBottomRef = useRef<boolean>(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef<boolean>(true)

  const effectiveIneligibleReason =
    parentIneligibleReason ?? (parentSessionBlank ? 'blank' : null)
  const isParentIneligible = effectiveIneligibleReason !== null

  const composingNew =
    controlledComposingNew !== undefined ? controlledComposingNew : localComposingNew
  const setComposingNew = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(composingNew) : next
      if (onComposingNewChange) {
        onComposingNewChange(resolved)
      } else {
        setLocalComposingNew(resolved)
      }
    },
    [composingNew, onComposingNewChange],
  )

  const isControlledDrafts = controlledDraftsByKey !== undefined && onDraftChange !== undefined
  const draftsByKey = controlledDraftsByKey ?? localDraftsByKey
  const draftsRef = useRef(draftsByKey)
  draftsRef.current = draftsByKey

  const activeBranch = useMemo(() => {
    if (branches.length === 0) return null
    if (activeBranchSessionId) {
      const matched = branches.find(b => b.sessionId === activeBranchSessionId)
      if (matched) return matched
    }
    return branches[0] ?? null
  }, [branches, activeBranchSessionId])

  // In docked mode with zero branches, allow direct creation right inside the rightbar tab.
  const isNewMode = composingNew || (variant === 'docked' && activeBranch === null)
  const draftKey = isNewMode ? NEW_BRANCH_DRAFT_KEY : (activeBranch?.sessionId ?? NEW_BRANCH_DRAFT_KEY)
  const draft = draftsByKey[draftKey] ?? ''

  const setDraftForKey = useCallback(
    (targetKey: string, nextValue: string) => {
      if (onDraftChange) {
        onDraftChange(targetKey, nextValue)
      } else {
        setLocalDraftsByKey(prev =>
          (prev[targetKey] ?? '') === nextValue ? prev : { ...prev, [targetKey]: nextValue },
        )
      }
    },
    [onDraftChange],
  )

  const setCurrentDraft = useCallback(
    (nextValue: string) => {
      setDraftForKey(draftKey, nextValue)
    },
    [draftKey, setDraftForKey],
  )

  useEffect(() => {
    setConfirmingDelete(false)
    stickToBottomRef.current = true
  }, [activeBranch?.sessionId, isNewMode])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  // Auto-resize composer textarea cleanly between 1 and ~4 lines
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    if (el.scrollHeight > 0) {
      el.style.height = `${String(el.scrollHeight)}px`
    }
  }, [draft, draftKey])

  // Track streaming content growth of the latest message so auto-scroll follows incremental
  // assistant tokens even when `messages.length` stays constant (`UX4-P3-01`).
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined
  const streamingContentDigest = `${String(messages.length)}:${lastMsg?.id ?? ''}:${String(lastMsg?.text?.length ?? 0)}:${String(lastMsg?.reasoning?.length ?? 0)}`

  // Follow streaming output ONLY while user remains near bottom (never fight manual scroll-up)
  useEffect(() => {
    const el = messagesRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [streamingContentDigest, activeBranch?.streamRevision, activeBranch?.sessionId])

  const handleMessagesScroll = useCallback(() => {
    const el = messagesRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX
  }, [])

  // Wait for `clipboard.writeText` resolution before showing "已复制" (`UX4-P3-02`).
  const handleCopyText = useCallback(async (id: string, text: string) => {
    if (!text) return
    const writeText = navigator?.clipboard?.writeText
    if (typeof writeText !== 'function') return
    try {
      await writeText.call(navigator.clipboard, text)
    } catch {
      return
    }
    if (!mountedRef.current) return
    setCopiedId(id)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopiedId(prev => (prev === id ? null : prev))
    }, 1500)
  }, [])

  const handleSubmit = useCallback(async () => {
    const submittedRaw = draft
    const trimmed = submittedRaw.trim()
    if (!trimmed || busyAction !== null) return
    if (isNewMode) {
      if (!onCreateBranch || isParentIneligible) return
      const targetKey = NEW_BRANCH_DRAFT_KEY
      stickToBottomRef.current = true
      try {
        const result = await onCreateBranch(trimmed)
        if (result === false) return
        // In controlled mode the store owner performs a single version-checked clear;
        // inner fallback clearing applies strictly to uncontrolled standalone mounts (`UX4-P2-07`).
        if (!isControlledDrafts && (draftsRef.current[targetKey] ?? '') === submittedRaw) {
          setDraftForKey(targetKey, '')
        }
        if (controlledComposingNew === undefined && mountedRef.current) {
          setLocalComposingNew(false)
        }
      } catch {
        // Keep draft and composing state intact so user can retry cleanly (`UX4-P2-07`).
      }
      return
    }
    if (!activeBranch || !onFollowup) return
    const targetBranchId = activeBranch.sessionId
    stickToBottomRef.current = true
    try {
      const result = await onFollowup(targetBranchId, trimmed)
      if (result === false) return
      if (!isControlledDrafts && (draftsRef.current[targetBranchId] ?? '') === submittedRaw) {
        setDraftForKey(targetBranchId, '')
      }
    } catch {
      // Keep draft intact on followup failure so user never loses text (`UX4-P2-07`).
    }
  }, [
    draft,
    busyAction,
    isNewMode,
    onCreateBranch,
    isParentIneligible,
    isControlledDrafts,
    setDraftForKey,
    controlledComposingNew,
    activeBranch,
    onFollowup,
  ])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit],
  )

  if (variant === 'floating' && !activeBranch) return null

  const memoryBadgeText = activeBranch
    ? activeBranch.memoryMode === 'incognito'
      ? t('btw.card.memoryIncognito')
      : t('btw.card.memoryReadonly')
    : null

  const trimmedDraft = draft.trim()
  const showStop =
    !isNewMode && Boolean(activeBranch?.running) && trimmedDraft.length === 0 && Boolean(onCancel)

  const composerDisabled =
    busyAction === 'promote' ||
    busyAction === 'delete' ||
    busyAction === 'create' ||
    (isNewMode && (isParentIneligible || !onCreateBranch))

  const placeholderText = isNewMode
    ? effectiveIneligibleReason === 'subagent'
      ? t('btw.card.subagentDisabled')
      : effectiveIneligibleReason === 'group'
        ? t('btw.card.groupDisabled')
        : effectiveIneligibleReason === 'blank'
          ? t('btw.card.blankDisabled')
          : t('btw.card.newPlaceholder')
    : t('btw.card.inputPlaceholder')

  const emptyStateCopy =
    effectiveIneligibleReason === 'subagent'
      ? t('btw.card.subagentDisabled')
      : effectiveIneligibleReason === 'group'
        ? t('btw.card.groupDisabled')
        : effectiveIneligibleReason === 'blank'
          ? t('btw.card.blankDisabled')
          : branches.length > 0
            ? t('btw.card.newBranchHint')
            : t('btw.card.emptyTab')

  const useEmbeddedPane = !isNewMode && activeBranch !== null && embeddedConversation != null
  const showHeader = variant === 'floating' || branches.length > 0

  return (
    <section
      className={cx(styles.card, variant === 'docked' && styles.cardDocked, className)}
      aria-label={t('btw.card.title')}
      data-apsis-btw-card="true"
      data-btw-variant={variant}
      data-btw-session-id={activeBranch?.sessionId ?? ''}
      data-btw-memory-mode={activeBranch?.memoryMode ?? 'readonly'}
      data-btw-running={activeBranch?.running ? 'true' : 'false'}
    >
      {showHeader ? (
      <header className={styles.header}>
        <div className={styles.headerLead}>
          {variant === 'floating' ? <h3 className={styles.title}>{t('btw.card.title')}</h3> : null}
          {memoryBadgeText && activeBranch && !isNewMode ? (
            <span
              className={cx(
                styles.memoryBadge,
                activeBranch.memoryMode === 'incognito' && styles.memoryBadgeIncognito,
              )}
              data-apsis-btw-memory-badge={activeBranch.memoryMode}
            >
              {memoryBadgeText}
            </span>
          ) : variant === 'docked' ? (
            <span className={styles.title}>{t('btw.card.newBranch')}</span>
          ) : null}
        </div>

        <div className={styles.headerActions}>
          {confirmingDelete && activeBranch && !isNewMode ? (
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
              {onCreateBranch && branches.length > 0 && !isParentIneligible ? (
                <button
                  type="button"
                  className={cx(styles.iconBtn, composingNew && styles.iconBtnActive)}
                  disabled={busyAction !== null}
                  aria-label={t('btw.card.newBranch')}
                  aria-pressed={composingNew}
                  title={t('btw.card.newBranch')}
                  data-apsis-btw-action="new-branch"
                  onClick={() => {
                    setComposingNew(prev => !prev)
                    textareaRef.current?.focus()
                  }}
                >
                  {PLUS_ICON}
                </button>
              ) : null}
              {composingNew && branches.length > 0 ? (
                <button
                  type="button"
                  className={styles.actionPill}
                  disabled={busyAction !== null}
                  data-apsis-btw-action="cancel-new"
                  onClick={() => setComposingNew(false)}
                >
                  {t('btw.card.cancelNew')}
                </button>
              ) : null}
              {activeBranch && !isNewMode && onPromote ? (
                <button
                  type="button"
                  className={styles.actionPill}
                  disabled={busyAction !== null}
                  data-apsis-btw-action="promote"
                  onClick={() => void onPromote(activeBranch.sessionId)}
                >
                  {busyAction === 'promote' ? t('btw.card.promoting') : t('btw.card.promote')}
                </button>
              ) : null}
              {activeBranch && !isNewMode && onDelete ? (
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
              ) : null}
              {variant === 'floating' && onCollapse ? (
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
              ) : null}
            </>
          )}
        </div>
      </header>
      ) : null}

      {(branches.length > 1 || (branches.length > 0 && composingNew)) && (
        <div className={styles.branchBar} role="tablist" data-apsis-btw-branch-bar="true">
          {branches.map(branch => {
            const selected = !isNewMode && branch.sessionId === activeBranch?.sessionId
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
                onClick={() => {
                  setComposingNew(false)
                  onSelectBranch?.(branch.sessionId)
                }}
              >
                {branch.running && <span className={styles.runningDot} aria-hidden="true" />}
                <span className={styles.branchTabTitle}>{label}</span>
              </button>
            )
          })}
          {composingNew ? (
            <button
              type="button"
              role="tab"
              aria-selected={true}
              className={cx(styles.branchTab, styles.branchTabActive)}
              data-apsis-btw-branch-tab="__new__"
            >
              <span className={styles.branchTabTitle}>+ {t('btw.card.newBranch')}</span>
            </button>
          ) : null}
        </div>
      )}

      {useEmbeddedPane ? (
        <>
          {errorMessage && (
            <div className={styles.errorBannerTop} role="alert" data-apsis-btw-error="true">
              {errorMessage}
            </div>
          )}
          <div className={styles.embeddedWrap} data-apsis-btw-embedded-pane="true">
            {embeddedConversation}
          </div>
        </>
      ) : (
        <>
          <div
            ref={messagesRef}
            className={styles.messages}
            data-apsis-btw-messages="true"
            onScroll={handleMessagesScroll}
          >
            {errorMessage && (
              <div className={styles.errorBanner} role="alert" data-apsis-btw-error="true">
                {errorMessage}
              </div>
            )}

            {isNewMode ? (
              <div className={styles.emptyState} data-apsis-btw-empty="true">
                <div className={styles.emptyIconBadge} aria-hidden="true">
                  <ApsisBtwIcon size={18} />
                </div>
                <p className={styles.emptyTitle}>{t('btw.card.emptyTitle')}</p>
                <p className={styles.emptyDesc}>{emptyStateCopy}</p>
              </div>
            ) : messages.length === 0 ? (
              <p className={styles.emptyNotice}>
                {loadingMessages || activeBranch?.running
                  ? t('btw.card.emptyMessages')
                  : activeBranch?.firstQuestion || t('btw.card.emptyMessages')}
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
                const isCopied = copiedId === item.id
                return (
                  <div key={item.id} className={styles.msgAssistant} data-btw-role="assistant">
                    {item.reasoning ? (
                      <BtwReasoningDisclosure
                        reasoning={item.reasoning}
                        label={t('btw.card.reasoningToggle')}
                      />
                    ) : null}
                    <BtwMarkdownBody text={item.text} />
                    {item.text ? (
                      <div
                        className={cx(
                          styles.assistantFooter,
                          isCopied && styles.assistantFooterVisible,
                        )}
                      >
                        <button
                          type="button"
                          className={styles.copyBtn}
                          data-apsis-btw-copy={item.id}
                          onClick={() => void handleCopyText(item.id, item.text)}
                        >
                          {isCopied ? t('btw.card.copied') : t('btw.card.copy')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })
            )}

            {!isNewMode && activeBranch?.running && (
              <div className={styles.streamingRow} role="status" data-apsis-btw-streaming="true">
                <span className={styles.runningDot} aria-hidden="true" />
                <span>{t('btw.card.streaming')}</span>
              </div>
            )}
          </div>

          <div className={styles.composer}>
            <textarea
              ref={textareaRef}
              rows={1}
              className={styles.input}
              value={draft}
              placeholder={placeholderText}
              aria-label={placeholderText}
              data-apsis-btw-input="true"
              disabled={composerDisabled}
              onChange={event => setCurrentDraft(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            {showStop && activeBranch ? (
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
                disabled={trimmedDraft.length === 0 || busyAction !== null || composerDisabled}
                data-apsis-btw-action="send"
                onClick={() => void handleSubmit()}
              >
                {t('btw.card.send')}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  )
})

export interface ApsisBtwFloatingOverlayProps {
  readonly variant?: 'floating' | 'docked'
  readonly parentSessionId: string | null | undefined
  readonly parentSessionBlank?: boolean
  readonly parentIneligibleReason?: 'blank' | 'subagent' | 'group' | null
  readonly btwClient: ApsisBtwClientLike | undefined
  readonly renderEmbeddedBranchConversation?: (
    branchSessionId: string,
    branch?: ApsisBtwBranchViewLike,
  ) => ReactNode
  readonly onOpenPromotedSession?: (sessionId: string) => void | Promise<void>
  readonly t?: ShellTranslate
}

/**
 * Connected `/btw` panel subscribed to `btwClient.store` and the cross-slot `btwCardUi` state.
 * Renders cleanly inside the right sidebar (`variant="docked"`) or as a floating card (`variant="floating"`).
 */
export function ApsisBtwFloatingOverlay({
  variant = 'floating',
  parentSessionId,
  parentSessionBlank = false,
  parentIneligibleReason = null,
  btwClient,
  renderEmbeddedBranchConversation,
  onOpenPromotedSession,
  t: providedT,
}: ApsisBtwFloatingOverlayProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const btwSnapshot = useApsisStore(btwClient?.store)
  const uiState = useSyncExternalStore(
    subscribeBtwCardUi,
    () => getBtwCardUiState(parentSessionId),
    () => getBtwCardUiState(parentSessionId),
  )
  const draftsByKey = useSyncExternalStore(
    subscribeBtwCardUi,
    () => getBtwDraftsMap(parentSessionId),
    () => getBtwDraftsMap(parentSessionId),
  )

  const branches = useMemo(
    () => getBtwBranchesForParent(btwSnapshot, parentSessionId),
    [btwSnapshot, parentSessionId],
  )
  const branchesRef = useRef(branches)
  branchesRef.current = branches

  const activeBranch = useMemo(() => {
    if (branches.length === 0) return null
    if (uiState.activeBranchSessionId) {
      const matched = branches.find(b => b.sessionId === uiState.activeBranchSessionId)
      if (matched) return matched
    }
    return branches[0] ?? null
  }, [branches, uiState.activeBranchSessionId])

  const isVisible = variant === 'docked' ? Boolean(parentSessionId) : Boolean(uiState.open && parentSessionId && branches.length > 0)

  const [messages, setMessages] = useState<readonly ApsisBtwMessageItemLike[]>([])
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<
    'create' | 'followup' | 'promote' | 'delete' | 'cancel' | null
  >(null)

  const activeBranchId = activeBranch?.sessionId ?? null
  const activeStreamRev = activeBranch?.streamRevision ?? 0
  const activeRunning = Boolean(activeBranch?.running)
  const activeMessageCount = activeBranch?.messageCount ?? 0

  const activeBranchIdRef = useRef<string | null>(activeBranchId)
  activeBranchIdRef.current = activeBranchId
  const parentSessionIdRef = useRef<string | null | undefined>(parentSessionId)
  parentSessionIdRef.current = parentSessionId
  const isVisibleRef = useRef<boolean>(isVisible)
  isVisibleRef.current = isVisible
  const useEmbeddedForActive = Boolean(
    renderEmbeddedBranchConversation && !uiState.composingNew && activeBranchId,
  )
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
      if (!mountedRef.current || !isVisibleRef.current || !btwClient) return
      if (branchId !== activeBranchIdRef.current) return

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
            !isVisibleRef.current ||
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
            !isVisibleRef.current ||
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
          if (!mountedRef.current || !isVisibleRef.current || activeBranchIdRef.current !== branchId) {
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

  // Reset transient error/busy states cleanly whenever the parent session switches.
  useEffect(() => {
    setErrorMessage(null)
    setBusyAction(null)
  }, [parentSessionId])

  useEffect(() => {
    abortInFlight()
    appliedRevisionRef.current = -1
    setMessages([])
    setErrorMessage(null)
    setLoadingMessages(Boolean(isVisible && activeBranchId && btwClient && !useEmbeddedForActive))
  }, [isVisible, activeBranchId, btwClient, useEmbeddedForActive, abortInFlight])

  useEffect(() => {
    if (!isVisible || !activeBranchId || !btwClient || useEmbeddedForActive) return
    syncBranchMessages(activeBranchId)
  }, [
    isVisible,
    activeBranchId,
    activeStreamRev,
    activeRunning,
    activeMessageCount,
    btwClient,
    useEmbeddedForActive,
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

  const handleComposingNewChange = useCallback(
    (next: boolean) => {
      setBtwComposingNew(parentSessionId, next)
    },
    [parentSessionId],
  )

  const handleDraftChange = useCallback(
    (draftKey: string, value: string) => {
      setBtwDraft(parentSessionId, draftKey, value)
    },
    [parentSessionId],
  )

  const handleCreateBranch = useCallback(
    async (question: string): Promise<boolean> => {
      if (!btwClient || !parentSessionId) return false
      const requestParentId = parentSessionId
      const commitToken = captureBtwSelectionToken(requestParentId)
      const submittedDraftVersion = getBtwDraftVersion(requestParentId, NEW_BRANCH_DRAFT_KEY)
      setBusyAction('create')
      setErrorMessage(null)
      try {
        const res = await btwClient.create(requestParentId, question)
        const branchId = res?.branch?.sessionId
        clearBtwDraftIfVersion(requestParentId, NEW_BRANCH_DRAFT_KEY, submittedDraftVersion)
        if (branchId) {
          // Commit branch selection only if user didn't pick another branch or reset/dispose meanwhile,
          // and NEVER hijack host rightbar tab focus if user switched to Files/Terminal in this session (`UX4-P2-06`).
          commitBtwSelectionIfCurrent(requestParentId, commitToken, {
            open: true,
            activeBranchSessionId: branchId,
            composingNew: false,
            openHostTab: false,
          })
        }
        return true
      } catch (err) {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setErrorMessage(localizeBtwError(err, t))
        }
        return false
      } finally {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setBusyAction(null)
        }
      }
    },
    [btwClient, parentSessionId, t],
  )

  const handleFollowup = useCallback(
    async (branchSessionId: string, text: string): Promise<boolean> => {
      if (!btwClient) return false
      const requestParentId = parentSessionId
      const submittedDraftVersion = getBtwDraftVersion(requestParentId, branchSessionId)
      setBusyAction('followup')
      setErrorMessage(null)
      try {
        await btwClient.followup(branchSessionId, text)
        clearBtwDraftIfVersion(requestParentId, branchSessionId, submittedDraftVersion)
        if (mountedRef.current && activeBranchIdRef.current === branchSessionId && !useEmbeddedForActive) {
          syncBranchMessages(branchSessionId)
        }
        return true
      } catch (err) {
        if (
          mountedRef.current &&
          parentSessionIdRef.current === requestParentId &&
          activeBranchIdRef.current === branchSessionId
        ) {
          setErrorMessage(localizeBtwError(err, t))
        }
        return false
      } finally {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setBusyAction(null)
        }
      }
    },
    [btwClient, parentSessionId, useEmbeddedForActive, syncBranchMessages, t],
  )

  const handleCancel = useCallback(
    async (branchSessionId: string) => {
      if (!btwClient) return
      const requestParentId = parentSessionId
      setBusyAction('cancel')
      setErrorMessage(null)
      try {
        await btwClient.cancel(branchSessionId)
      } catch (err) {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setErrorMessage(localizeBtwError(err, t))
        }
      } finally {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setBusyAction(null)
        }
      }
    },
    [btwClient, parentSessionId, t],
  )

  const handlePromote = useCallback(
    async (branchSessionId: string) => {
      if (!btwClient) return
      const requestParentId = parentSessionId
      const promoteToken = captureBtwSelectionToken(requestParentId)
      setBusyAction('promote')
      setErrorMessage(null)
      try {
        await btwClient.promote(branchSessionId)
        clearBtwDraft(requestParentId, branchSessionId)
        const remaining = branchesRef.current.filter(b => b.sessionId !== branchSessionId)
        if (variant === 'floating') {
          closeBtwCard(requestParentId)
        } else if (isBtwSelectionTokenCurrent(requestParentId, promoteToken)) {
          commitBtwSelectionIfCurrent(requestParentId, promoteToken, {
            activeBranchSessionId: remaining[0]?.sessionId ?? null,
            composingNew: false,
          })
        }
        await onOpenPromotedSession?.(branchSessionId)
      } catch (err) {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setErrorMessage(localizeBtwError(err, t))
        }
      } finally {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setBusyAction(null)
        }
      }
    },
    [btwClient, variant, parentSessionId, onOpenPromotedSession, t],
  )

  const handleDelete = useCallback(
    async (branchSessionId: string) => {
      if (!btwClient) return
      const requestParentId = parentSessionId
      const deleteToken = captureBtwSelectionToken(requestParentId)
      setBusyAction('delete')
      setErrorMessage(null)
      try {
        await btwClient.deleteBranch(branchSessionId)
        clearBtwDraft(requestParentId, branchSessionId)
        const remaining = branchesRef.current.filter(b => b.sessionId !== branchSessionId)
        // Only update branch selection if the user has NOT changed branch, entered `+ 新追问`,
        // deleted the parent session, or disposed the controller while deletion was in-flight (`UX4-P2-06`).
        if (isBtwSelectionTokenCurrent(requestParentId, deleteToken)) {
          if (remaining.length === 0) {
            if (variant === 'floating') {
              closeBtwCard(requestParentId)
            } else {
              commitBtwSelectionIfCurrent(requestParentId, deleteToken, {
                activeBranchSessionId: null,
                composingNew: false,
              })
            }
          } else {
            commitBtwSelectionIfCurrent(requestParentId, deleteToken, {
              activeBranchSessionId: remaining[0]!.sessionId,
              composingNew: false,
            })
          }
        }
      } catch (err) {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setErrorMessage(localizeBtwError(err, t))
        }
      } finally {
        if (mountedRef.current && parentSessionIdRef.current === requestParentId) {
          setBusyAction(null)
        }
      }
    },
    [btwClient, variant, parentSessionId, t],
  )

  const handleCollapse = useCallback(() => {
    closeBtwCard(parentSessionId)
  }, [parentSessionId])

  if (!isVisible) {
    return null
  }

  const effectiveIneligibleReason =
    parentIneligibleReason ?? (parentSessionBlank ? 'blank' : null)
  const canCreateNew = Boolean(btwClient) && effectiveIneligibleReason === null

  const embeddedConversationNode =
    useEmbeddedForActive && activeBranchId && renderEmbeddedBranchConversation
      ? renderEmbeddedBranchConversation(activeBranchId, activeBranch ?? undefined)
      : undefined

  return (
    <ApsisBtwCard
      variant={variant}
      branches={branches}
      activeBranchSessionId={activeBranchId}
      messages={messages}
      loadingMessages={loadingMessages}
      errorMessage={errorMessage}
      busyAction={busyAction}
      parentSessionBlank={effectiveIneligibleReason === 'blank'}
      parentIneligibleReason={effectiveIneligibleReason}
      composingNew={uiState.composingNew}
      onComposingNewChange={handleComposingNewChange}
      draftsByKey={draftsByKey}
      onDraftChange={handleDraftChange}
      onSelectBranch={handleSelectBranch}
      onCreateBranch={canCreateNew ? handleCreateBranch : undefined}
      onFollowup={handleFollowup}
      onCancel={handleCancel}
      onPromote={handlePromote}
      onDelete={handleDelete}
      embeddedConversation={embeddedConversationNode}
      onCollapse={variant === 'floating' ? handleCollapse : undefined}
      t={t}
    />
  )
}
