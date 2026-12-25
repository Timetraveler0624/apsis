import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  getActiveTurnVersionPreview,
  hasToolStepsInLastTurn,
  normalizeTurnVersionsPayload,
  observeSupersededTurnDomSync,
  subscribeActiveTurnVersionPreview,
  TURN_VERSIONS_PROJECTION_KEY,
  type RegenerateChatNodeLike,
  type RegenerateChatSnapshotLike,
} from '../prism/ApsisRegenerateAction.js'
import { sanitizeApsisDiagnosticText } from './ApsisTurnStatusNodes.js'
import type {
  ApsisClientsBundle,
  ApsisEditUserPromptResultLike,
  ApsisEditedPromptEntryLike,
} from './apsis-stores.js'
import styles from './ApsisEditPromptAction.module.css'
import { SingleMedia } from './MediaAttachment.js'

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

/** DOM attribute stamped onto `[data-message-bubble]` when replaced or being inline-edited (Rule 24). */
export const PROMPT_HIDDEN_DOM_ATTR = 'data-apsis-prompt-hidden'

/** DOM attribute stamped onto the native copy button while an edited row renders its authoritative copy button (Rule 24). */
export const NATIVE_COPY_HIDDEN_DOM_ATTR = 'data-apsis-native-copy-hidden'

const CHAT_FLOW_CONTAINER_SELECTOR = '[data-slot="conversation.chat.flow"], [data-chat-flow]'

export interface EditPromptChatNodeLike extends RegenerateChatNodeLike {
  readonly key?: string
  readonly id?: string
  readonly data?: RegenerateChatNodeLike['data'] & {
    readonly seq?: number
    readonly content?: readonly unknown[]
    readonly source?: { readonly kind?: string; readonly principal?: unknown } | null
  }
}

export interface EditPromptChatSnapshotLike extends RegenerateChatSnapshotLike {
  readonly nodes?: {
    get?(key: string): EditPromptChatNodeLike | undefined
    values?(): readonly EditPromptChatNodeLike[]
  }
}

export interface EditPromptSlotRuntimeProps {
  readonly sessionId?: string
  readonly kind?: string
  readonly source?: unknown
  readonly useSession?: <R>(selector: (snapshot: { readonly running?: boolean } | undefined) => R) => R
  readonly useChat?: <R>(selector: (snapshot: EditPromptChatSnapshotLike) => R) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface EditPromptSlotFactoryDeps {
  readonly getClients: () => ApsisClientsBundle
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Extracts human-readable plain text from a DSH `user/message` content array. */
export function extractTextFromUserContent(content: readonly unknown[] | undefined): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      (item as { readonly type?: unknown }).type === 'text' &&
      typeof (item as { readonly text?: unknown }).text === 'string'
    ) {
      parts.push((item as { readonly text: string }).text)
    }
  }
  return parts.join('')
}

/** Normalizes the optional `editedPrompts` list from the `turn-versions` projection. */
export function normalizeEditedPromptsPayload(raw: unknown): readonly ApsisEditedPromptEntryLike[] {
  if (!raw || typeof raw !== 'object') return []
  const list = (raw as { readonly editedPrompts?: unknown }).editedPrompts
  if (!Array.isArray(list)) return []
  const out: ApsisEditedPromptEntryLike[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<ApsisEditedPromptEntryLike>
    if (
      typeof rec.rootSeq === 'number' &&
      Number.isFinite(rec.rootSeq) &&
      typeof rec.currentSeq === 'number' &&
      Number.isFinite(rec.currentSeq) &&
      typeof rec.text === 'string'
    ) {
      out.push({
        rootSeq: Math.trunc(rec.rootSeq),
        ...(typeof rec.rootMessageId === 'string' && rec.rootMessageId.length > 0
          ? { rootMessageId: rec.rootMessageId }
          : {}),
        currentSeq: Math.trunc(rec.currentSeq),
        text: rec.text,
        editedAt: typeof rec.editedAt === 'string' ? rec.editedAt : '',
      })
    }
  }
  return out
}

/**
 * Shared editable-author predicate (P2-09): requires an explicit well-formed
 * `source.kind === 'user'` and strictly excludes Liveshare `share-viewer` authors.
 */
export function isEditableUserSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false
  const src = source as { readonly kind?: unknown; readonly principal?: unknown }
  if (src.kind !== 'user') return false
  if (
    src.principal &&
    typeof src.principal === 'object' &&
    (src.principal as { readonly kind?: unknown }).kind === 'share-viewer'
  ) {
    return false
  }
  return true
}

function isOrdinaryUserChatNode(node: EditPromptChatNodeLike | undefined): boolean {
  if (!node || node.kind !== 'user') return false
  return isEditableUserSource(node.data?.source)
}

function readNodeSeq(node: EditPromptChatNodeLike | undefined): number | undefined {
  const seq = node?.data?.seq ?? node?.anchorSeq
  return typeof seq === 'number' && Number.isFinite(seq) ? Math.trunc(seq) : undefined
}

interface CachedEditSnapshotSummary {
  readonly firstEditableUserSeq: number | undefined
  readonly latestEditableUserSeq: number | undefined
  readonly lastTurnHasTools: boolean
}

const SNAPSHOT_EDIT_SUMMARY_CACHE = new WeakMap<
  EditPromptChatSnapshotLike,
  CachedEditSnapshotSummary
>()

function getSnapshotEditSummary(
  snapshot: EditPromptChatSnapshotLike | null | undefined,
): CachedEditSnapshotSummary {
  if (!snapshot) {
    return {
      firstEditableUserSeq: undefined,
      latestEditableUserSeq: undefined,
      lastTurnHasTools: false,
    }
  }
  const cached = SNAPSHOT_EDIT_SUMMARY_CACHE.get(snapshot)
  if (cached) return cached

  let firstEditableUserSeq: number | undefined
  let latestEditableUserSeq: number | undefined
  const allNodes = snapshot.nodes?.values?.()
  if (Array.isArray(allNodes)) {
    for (const node of allNodes) {
      if (!isOrdinaryUserChatNode(node)) continue
      const seq = readNodeSeq(node)
      if (seq === undefined) continue
      if (firstEditableUserSeq === undefined || seq < firstEditableUserSeq) {
        firstEditableUserSeq = seq
      }
      if (latestEditableUserSeq === undefined || seq > latestEditableUserSeq) {
        latestEditableUserSeq = seq
      }
    }
  }
  const summary: CachedEditSnapshotSummary = {
    firstEditableUserSeq,
    latestEditableUserSeq,
    lastTurnHasTools: hasToolStepsInLastTurn(snapshot),
  }
  SNAPSHOT_EDIT_SUMMARY_CACHE.set(snapshot, summary)
  return summary
}

/**
 * Determines whether the user message at `targetSeq` is the trailing ordinary user
 * turn in `snapshot` (accounting for Path-A replacements whose `currentSeq` advances
 * past `rootSeq` while DSH's DOM row keeps `anchorSeq = rootSeq`).
 */
export function isTrailingOrdinaryUserMessage(
  snapshot: EditPromptChatSnapshotLike | null | undefined,
  targetSeq: number | undefined,
  effectiveSeq?: number,
): boolean {
  if (!snapshot || typeof targetSeq !== 'number' || !Number.isFinite(targetSeq)) return false
  const allNodes = snapshot.nodes?.values?.()
  if (!Array.isArray(allNodes) || allNodes.length === 0) return false
  const normTarget = Math.trunc(targetSeq)
  const compareSeq =
    typeof effectiveSeq === 'number' && Number.isFinite(effectiveSeq)
      ? Math.max(normTarget, Math.trunc(effectiveSeq))
      : normTarget

  let foundTarget = false
  for (const node of allNodes) {
    if (!isOrdinaryUserChatNode(node)) continue
    const seq = readNodeSeq(node)
    if (seq === undefined) continue
    if (seq === normTarget || seq === compareSeq) {
      foundTarget = true
      continue
    }
    if (seq > compareSeq) {
      return false
    }
  }
  return foundTarget
}

/**
 * Resolves the latest edited prompt entry matching this user message node by `rootSeq`,
 * `currentSeq`, or `rootMessageId`.
 */
export function matchEditedPromptForNode(
  entries: readonly ApsisEditedPromptEntryLike[],
  seq: number | undefined,
  messageId: string | undefined,
): ApsisEditedPromptEntryLike | null {
  if (entries.length === 0) return null
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (!entry) continue
    if (typeof seq === 'number' && (entry.rootSeq === seq || entry.currentSeq === seq)) {
      return entry
    }
    if (messageId && entry.rootMessageId && entry.rootMessageId === messageId) {
      return entry
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Icons (crisp 14px linework, strictly currentColor)
// ---------------------------------------------------------------------------

const EDIT_PENCIL_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.editIcon}
    aria-hidden="true"
  >
    <path d="M11.2 2.5a1.55 1.55 0 0 1 2.2 2.2L6 12.1l-3.1.8.8-3.1 7.5-7.3Z" />
    <path d="m9.8 3.9 2.2 2.2" />
  </svg>
)

const COPY_DOC_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.editIcon}
    aria-hidden="true"
  >
    <rect x="5.25" y="5.25" width="8" height="8.5" rx="1.5" />
    <path d="M10.75 5.25V3.75a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v6a1.5 1.5 0 0 0 1.5 1.5h1" />
  </svg>
)

const COPY_CHECK_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.editIcon}
    aria-hidden="true"
  >
    <path d="m3.5 8.5 3 3 6-6.5" />
  </svg>
)

async function writeTextToClipboardWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined' || !document.body) return false
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', 'true')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  document.body.appendChild(ta)
  try {
    ta.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    return ok
  } catch {
    return false
  } finally {
    ta.remove()
  }
}

const FORK_BRANCH_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="12"
    height="12"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.forkIcon}
    aria-hidden="true"
  >
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="11.5" cy="5.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <path d="M4.5 5v6" />
    <path d="M11.5 7c0 2.2-1.8 3.5-4.5 3.5H4.5" />
  </svg>
)

// ---------------------------------------------------------------------------
// Pure presentational component (easily testable in isolation)
// ---------------------------------------------------------------------------

export interface ApsisEditPromptViewProps {
  readonly editing: boolean
  readonly draftText: string
  readonly displayedText: string
  readonly isEdited: boolean
  readonly showEditedTag?: boolean
  readonly previewVersion?: number
  readonly isForkMode: boolean
  /** True when branching from a non-first turn with inherited history (locked read-only per Option ②). */
  readonly isSeededFork?: boolean
  readonly submitting: boolean
  readonly errorText: string | null
  readonly textareaRef?: React.RefObject<HTMLTextAreaElement | null>
  readonly onDraftChange: (value: string) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
  readonly t?: ShellTranslate
}

export function ApsisEditPromptView({
  editing,
  draftText,
  displayedText,
  isEdited,
  showEditedTag = isEdited,
  previewVersion,
  isForkMode,
  isSeededFork = false,
  submitting,
  errorText,
  textareaRef,
  onDraftChange,
  onSubmit,
  onCancel,
  t: providedT,
}: ApsisEditPromptViewProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!submitting) onCancel()
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
        if (event.ctrlKey || event.metaKey || (!event.ctrlKey && !event.metaKey)) {
          event.preventDefault()
          event.stopPropagation()
          if (!submitting && draftText.trim().length > 0) {
            onSubmit()
          }
        }
      }
    },
    [submitting, draftText, onCancel, onSubmit],
  )

  if (editing) {
    const canSubmit = !submitting && draftText.trim().length > 0
    return (
      <div
        className={styles.editorCard}
        data-apsis-edit-prompt-editor="true"
        data-apsis-edit-mode={isForkMode ? 'fork' : 'replace'}
      >
        <textarea
          ref={textareaRef}
          className={styles.textarea}
          value={draftText}
          onChange={e => onDraftChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('chat.editPrompt.placeholder')}
          aria-label={t('chat.editPrompt.action')}
          disabled={submitting}
          rows={3}
        />
        {errorText ? (
          <div className={styles.errorText} role="alert">
            {errorText}
          </div>
        ) : null}
        <div className={styles.editorFooter}>
          {isForkMode ? (
            <span className={styles.forkHint} data-apsis-edit-fork-hint="true">
              {FORK_BRANCH_ICON}
              <span>
                {isSeededFork
                  ? t('chat.editPrompt.forkReadonlyHint')
                  : t('chat.editPrompt.forkHint')}
              </span>
            </span>
          ) : (
            <span />
          )}
          <div className={styles.editorActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={onCancel}
              disabled={submitting}
            >
              {t('chat.editPrompt.cancel')}
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={onSubmit}
              disabled={!canSubmit}
              data-apsis-edit-submit="true"
            >
              {submitting
                ? t('chat.editPrompt.sending')
                : isForkMode
                  ? t('chat.editPrompt.forkAndSend')
                  : t('chat.editPrompt.saveAndResend')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (isEdited || previewVersion !== undefined) {
    return (
      <div
        className={styles.editedStack}
        data-apsis-edited-prompt={isEdited ? 'true' : undefined}
        data-apsis-prompt-version-preview={
          previewVersion !== undefined ? String(previewVersion) : undefined
        }
      >
        <div className={styles.editedProse}>{displayedText}</div>
        {showEditedTag ? (
          <span className={styles.editedTag}>{t('chat.editPrompt.editedTag')}</span>
        ) : null}
      </div>
    )
  }

  return null
}

// ---------------------------------------------------------------------------
// Zero-child-slot chain occupant for `conversation.chat.user.before`
// ---------------------------------------------------------------------------

export function createApsisEditPromptSlot(
  deps: EditPromptSlotFactoryDeps,
): (props: EditPromptSlotRuntimeProps) => ReactNode {
  function ApsisEditPromptSlotInner(props: EditPromptSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId

    const anchorRef = useRef<HTMLSpanElement | null>(null)
    const textareaRef = useRef<HTMLTextAreaElement | null>(null)
    const mountedRef = useRef(true)
    const activeSessionIdRef = useRef<string | undefined>(sessionId)
    activeSessionIdRef.current = sessionId
    const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    const [nodeKey, setNodeKey] = useState<string | null>(null)
    const [bubbleEl, setBubbleEl] = useState<HTMLElement | null>(null)
    const [editBtnHost, setEditBtnHost] = useState<HTMLSpanElement | null>(null)
    const [portalBlockHost, setPortalBlockHost] = useState<HTMLSpanElement | null>(null)
    const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null)

    const [editing, setEditing] = useState(false)
    const [draftText, setDraftText] = useState('')
    const [submitting, setSubmitting] = useState(false)
    const [errorText, setErrorText] = useState<string | null>(null)
    const [copiedEdited, setCopiedEdited] = useState(false)
    const [optimisticEdit, setOptimisticEdit] = useState<ApsisEditedPromptEntryLike | null>(null)
    const [localSupersededTurns, setLocalSupersededTurns] = useState<readonly number[]>([])

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        if (copyFeedbackTimerRef.current !== null) {
          clearTimeout(copyFeedbackTimerRef.current)
          copyFeedbackTimerRef.current = null
        }
      }
    }, [])

    // Reset transient edit state on session change.
    useEffect(() => {
      setEditing(false)
      setSubmitting(false)
      setErrorText(null)
      setCopiedEdited(false)
      setOptimisticEdit(null)
      setLocalSupersededTurns([])
    }, [sessionId])

    const running =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.running)) : false
    const userNode =
      typeof props.useChat === 'function'
        ? props.useChat(snapshot => (nodeKey ? snapshot?.nodes?.get?.(nodeKey) : undefined))
        : undefined
    const firstEditableUserSeq =
      typeof props.useChat === 'function'
        ? props.useChat(snapshot => getSnapshotEditSummary(snapshot).firstEditableUserSeq)
        : undefined
    const latestEditableUserSeq =
      typeof props.useChat === 'function'
        ? props.useChat(snapshot => getSnapshotEditSummary(snapshot).latestEditableUserSeq)
        : undefined
    const chatLastTurnHasToolsRaw =
      typeof props.useChat === 'function'
        ? props.useChat(snapshot => getSnapshotEditSummary(snapshot).lastTurnHasTools)
        : false
    const projectedRaw =
      typeof props.useProjection === 'function'
        ? props.useProjection<unknown>(TURN_VERSIONS_PROJECTION_KEY, v => v)
        : undefined

    const projectedMeta = useMemo(
      () => normalizeTurnVersionsPayload(projectedRaw),
      [projectedRaw],
    )
    const projectedEdits = useMemo(
      () => normalizeEditedPromptsPayload(projectedRaw),
      [projectedRaw],
    )

    // Discover enclosing user row DOM anchors & portal targets with 100% zero-residue teardown.
    useIsomorphicLayoutEffect(() => {
      const anchor = anchorRef.current
      if (!anchor || typeof document === 'undefined') return
      const flowItem = anchor.closest<HTMLElement>('[data-chat-flow-kind="user"]')
      // Slot wrapper (`[data-slot="conversation.chat.user.before"]`) is `anchor.parentElement`,
      // while the full user row (`[data-message-bubble]` + `[data-clock="start"]`) lives inside `flowItem`.
      const userRow = flowItem ?? anchor.parentElement
      setNodeKey(flowItem?.getAttribute('data-chat-node-key') ?? null)
      if (!userRow) return

      let currentActionsEl: HTMLElement | null = null
      let btnHost: HTMLSpanElement | null = null
      let currentStackEl: HTMLElement | null = null
      let blockHost: HTMLSpanElement | null = null

      const detachHosts = (): void => {
        if (btnHost) {
          btnHost.remove()
          btnHost = null
        }
        if (blockHost) {
          blockHost.remove()
          blockHost = null
        }
        currentActionsEl = null
        currentStackEl = null
      }

      const syncDom = (): boolean => {
        if (!userRow.isConnected) return false
        const nextBubble = userRow.querySelector<HTMLElement>('[data-message-bubble]')
        const nextActions = userRow.querySelector<HTMLElement>('[data-clock="start"]')
        const nextStack =
          nextBubble?.parentElement ??
          userRow.querySelector<HTMLElement>('[data-message-attachments]')?.parentElement ??
          null

        setBubbleEl(prev => (prev === nextBubble ? prev : nextBubble))
        setActionsEl(prev => (prev === nextActions ? prev : nextActions))

        if (nextActions !== currentActionsEl) {
          if (btnHost) {
            btnHost.remove()
            btnHost = null
          }
          currentActionsEl = nextActions
          if (nextActions) {
            btnHost = document.createElement('span')
            btnHost.className = styles.editBtnHost ?? ''
            btnHost.setAttribute('data-apsis-edit-btn-host', 'true')
            nextActions.appendChild(btnHost)
          }
          setEditBtnHost(btnHost)
        } else if (nextActions && btnHost && btnHost.parentElement !== nextActions) {
          nextActions.appendChild(btnHost)
        }

        if (nextStack !== currentStackEl) {
          if (blockHost) {
            blockHost.remove()
            blockHost = null
          }
          currentStackEl = nextStack
          if (nextStack) {
            blockHost = document.createElement('span')
            blockHost.className = styles.portalBlockHost ?? ''
            blockHost.setAttribute('data-apsis-edit-block-host', 'true')
            if (nextBubble && nextBubble.parentElement === nextStack) {
              nextBubble.insertAdjacentElement('afterend', blockHost)
            } else {
              nextStack.appendChild(blockHost)
            }
          }
          setPortalBlockHost(blockHost)
        } else if (nextStack && blockHost && blockHost.parentElement !== nextStack) {
          if (nextBubble && nextBubble.parentElement === nextStack) {
            nextBubble.insertAdjacentElement('afterend', blockHost)
          } else {
            nextStack.appendChild(blockHost)
          }
        }

        return Boolean(nextBubble && nextActions && nextStack && btnHost && blockHost)
      }

      const settled = syncDom()

      // D4A-19: Avoid holding O(N) persistent MutationObservers on settled historical user rows.
      // Only observe until the expected host anchors settle, then disconnect automatically.
      let observer: MutationObserver | null = null
      let rafId = 0
      if (!settled && typeof MutationObserver !== 'undefined') {
        const checkAndDisconnect = (): void => {
          rafId = 0
          if (syncDom()) {
            observer?.disconnect()
            observer = null
          }
        }
        observer = new MutationObserver(() => {
          if (typeof requestAnimationFrame === 'function') {
            if (!rafId) {
              rafId = requestAnimationFrame(checkAndDisconnect)
            }
          } else {
            checkAndDisconnect()
          }
        })
        observer.observe(userRow, { childList: true, subtree: true })
      }

      return () => {
        if (rafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = 0
        }
        observer?.disconnect()
        detachHosts()
        setBubbleEl(null)
        setActionsEl(null)
        setEditBtnHost(null)
        setPortalBlockHost(null)
      }
    }, [])

    const nodeSeq = readNodeSeq(userNode)
    const nodeMessageId = userNode?.data?.messageId
    const originalText = useMemo(() => {
      const fromSnapshot = extractTextFromUserContent(userNode?.data?.content)
      if (fromSnapshot.length > 0) return fromSnapshot
      return bubbleEl?.textContent ?? ''
    }, [userNode, bubbleEl])

    const projectedEdit = useMemo(
      () => matchEditedPromptForNode(projectedEdits, nodeSeq, nodeMessageId),
      [projectedEdits, nodeSeq, nodeMessageId],
    )

    // Clear optimistic state once projection catches up.
    useEffect(() => {
      if (
        optimisticEdit &&
        projectedEdit &&
        projectedEdit.currentSeq >= optimisticEdit.currentSeq
      ) {
        setOptimisticEdit(null)
      }
    }, [optimisticEdit, projectedEdit])

    const activeEdit =
      optimisticEdit &&
      (!projectedEdit || optimisticEdit.currentSeq > projectedEdit.currentSeq)
        ? optimisticEdit
        : projectedEdit

    const isEdited = activeEdit !== null
    const baseDisplayedText = activeEdit ? activeEdit.text : originalText

    const versionPreview = useSyncExternalStore(
      subscribeActiveTurnVersionPreview,
      () => getActiveTurnVersionPreview(sessionId),
      () => null,
    )

    const isTrailingUser = useMemo(() => {
      if (typeof nodeSeq !== 'number' || typeof latestEditableUserSeq !== 'number') return false
      const compareSeq =
        typeof activeEdit?.currentSeq === 'number' && Number.isFinite(activeEdit.currentSeq)
          ? Math.max(nodeSeq, Math.trunc(activeEdit.currentSeq))
          : nodeSeq
      return compareSeq >= latestEditableUserSeq
    }, [nodeSeq, activeEdit?.currentSeq, latestEditableUserSeq])

    const previewPromptText =
      versionPreview &&
      typeof versionPreview.previousPromptText === 'string' &&
      versionPreview.previousPromptText.length > 0 &&
      (isTrailingUser ||
        (typeof versionPreview.rootUserSeq === 'number' &&
          typeof nodeSeq === 'number' &&
          versionPreview.rootUserSeq === nodeSeq) ||
        (Boolean(versionPreview.rootUserMessageId) &&
          versionPreview.rootUserMessageId === nodeMessageId))
        ? versionPreview.previousPromptText
        : null
    const isPreviewingVersion = previewPromptText !== null
    const displayedText = previewPromptText ?? baseDisplayedText
    const showEditedTag = isPreviewingVersion ? displayedText !== originalText : isEdited
    const needsAuthoritativeCopy = isEdited || isPreviewingVersion

    useEffect(() => {
      if (isPreviewingVersion && editing) {
        setEditing(false)
        setErrorText(null)
      }
    }, [isPreviewingVersion, editing])

    const lastTurnHasExternalTools =
      isTrailingUser && (projectedMeta.lastTurnHasTools || chatLastTurnHasToolsRaw)

    // Choice A: Clean trailing turn -> Path A (in-place replace + resend).
    // Earlier user turn OR trailing turn with external side-effect tools -> Path B (auto-fork).
    const isForkMode = !isTrailingUser || lastTurnHasExternalTools
    // Non-first turns carry inherited history into the branch -> Option ② locks the branch read-only.
    const isSeededFork =
      isForkMode &&
      typeof nodeSeq === 'number' &&
      typeof firstEditableUserSeq === 'number' &&
      nodeSeq > firstEditableUserSeq

    // Hide native [data-message-bubble] while editing, when Path-A replacement text is active,
    // or while synchronized historical version preview swaps the user prompt in place.
    const shouldHideNativeBubble = editing || isEdited || isPreviewingVersion
    useIsomorphicLayoutEffect(() => {
      if (!bubbleEl || !shouldHideNativeBubble) return
      bubbleEl.setAttribute(PROMPT_HIDDEN_DOM_ATTR, 'true')
      return () => {
        bubbleEl.removeAttribute(PROMPT_HIDDEN_DOM_ATTR)
      }
    }, [bubbleEl, shouldHideNativeBubble])

    // P2-05: Replace the native pre-edit Copy trigger with a single authoritative Copy button
    // on edited or version-previewed rows (zero clipboard race, 100% cleaned on unmount).
    useIsomorphicLayoutEffect(() => {
      if (!actionsEl || !needsAuthoritativeCopy) return
      const findNativeCopyBtn = (): HTMLButtonElement | null =>
        actionsEl.querySelector<HTMLButtonElement>(
          'button:not([data-apsis-edit-prompt-btn]):not([data-apsis-edited-copy-btn])',
        )
      let hiddenBtn: HTMLButtonElement | null = null
      const syncHiddenCopy = (): void => {
        const nextBtn = findNativeCopyBtn()
        if (nextBtn === hiddenBtn) return
        if (hiddenBtn) {
          hiddenBtn.removeAttribute(NATIVE_COPY_HIDDEN_DOM_ATTR)
        }
        hiddenBtn = nextBtn
        if (hiddenBtn) {
          hiddenBtn.setAttribute(NATIVE_COPY_HIDDEN_DOM_ATTR, 'true')
        }
      }
      syncHiddenCopy()
      let observer: MutationObserver | null = null
      if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
          syncHiddenCopy()
        })
        observer.observe(actionsEl, { childList: true, subtree: true })
      }
      return () => {
        observer?.disconnect()
        if (hiddenBtn) {
          hiddenBtn.removeAttribute(NATIVE_COPY_HIDDEN_DOM_ATTR)
          hiddenBtn = null
        }
      }
    }, [actionsEl, needsAuthoritativeCopy])

    const handleCopyEdited = useCallback(() => {
      const textToCopy = displayedText
      void writeTextToClipboardWithFallback(textToCopy).then(ok => {
        if (!ok || !mountedRef.current) return
        setCopiedEdited(true)
        if (copyFeedbackTimerRef.current !== null) {
          clearTimeout(copyFeedbackTimerRef.current)
        }
        copyFeedbackTimerRef.current = setTimeout(() => {
          copyFeedbackTimerRef.current = null
          if (mountedRef.current) setCopiedEdited(false)
        }, 1500)
      })
    }, [displayedText])

    // Clear optimistic superseded turns once authoritative projection updates arrive
    // (prevents a reactivated turn from staying hidden behind stale local state).
    useEffect(() => {
      if (projectedRaw !== undefined && localSupersededTurns.length > 0) {
        setLocalSupersededTurns([])
      }
    }, [projectedRaw, localSupersededTurns.length])

    // Sync superseded turns on trailing user row too (covers failed turns with no `turn-tail`).
    const effectiveSupersededTurns = useMemo(() => {
      if (!isTrailingUser) return [] as readonly number[]
      const base =
        projectedRaw !== undefined ? projectedMeta.supersededTurns : localSupersededTurns
      return [...new Set(base)].sort((a, b) => a - b)
    }, [isTrailingUser, projectedRaw, projectedMeta.supersededTurns, localSupersededTurns])

    const supersededKey = effectiveSupersededTurns.join(',')
    useIsomorphicLayoutEffect(() => {
      if (!isTrailingUser || effectiveSupersededTurns.length === 0) return
      const flowRoot =
        anchorRef.current?.closest(CHAT_FLOW_CONTAINER_SELECTOR) ??
        anchorRef.current?.closest('[data-chat-flow]') ??
        null
      if (!flowRoot) return

      return observeSupersededTurnDomSync(flowRoot, effectiveSupersededTurns)
    }, [isTrailingUser, supersededKey, effectiveSupersededTurns])

    // Auto-focus editor textarea when entering edit mode.
    useEffect(() => {
      if (!editing) return
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const len = el.value.length
      try {
        el.setSelectionRange(len, len)
      } catch {
        // Ignore selection errors in minimal test environments.
      }
    }, [editing])

    const canEdit =
      Boolean(sessionId) &&
      typeof nodeSeq === 'number' &&
      !running &&
      !isPreviewingVersion &&
      Boolean(deps.getClients().agentProfile?.editUserPrompt)

    const handleStartEdit = useCallback(() => {
      if (!canEdit) return
      setDraftText(displayedText)
      setErrorText(null)
      setEditing(true)
    }, [canEdit, displayedText])

    const handleCancelEdit = useCallback(() => {
      if (submitting) return
      setEditing(false)
      setErrorText(null)
    }, [submitting])

    const handleSubmitEdit = useCallback(async () => {
      const submitSessionId = sessionId
      if (!submitSessionId || typeof nodeSeq !== 'number' || submitting) return
      const trimmed = draftText.trim()
      if (!trimmed) return
      const client = deps.getClients().agentProfile
      if (typeof client?.editUserPrompt !== 'function') {
        setErrorText(t('chat.editPrompt.failed'))
        return
      }

      const expectedSeq = activeEdit?.currentSeq ?? nodeSeq
      setSubmitting(true)
      setErrorText(null)
      try {
        const result: ApsisEditUserPromptResultLike = await client.editUserPrompt(submitSessionId, {
          targetSeq: expectedSeq,
          expectedCurrentSeq: expectedSeq,
          ...(nodeMessageId ? { targetMessageId: nodeMessageId } : {}),
          text: draftText,
          ...(isForkMode ? { forceFork: true } : {}),
        })
        if (!mountedRef.current || activeSessionIdRef.current !== submitSessionId) return

        if (result.mode === 'replace') {
          setEditing(false)
          if (result.editedPrompt) {
            setOptimisticEdit(result.editedPrompt)
          }
          if (Array.isArray(result.supersededTurns) && result.supersededTurns.length > 0) {
            setLocalSupersededTurns(result.supersededTurns)
          }
        } else if (result.mode === 'fork' && result.targetSessionId) {
          try {
            await deps.onOpenSession?.(result.targetSessionId)
            if (mountedRef.current && activeSessionIdRef.current === submitSessionId) {
              setEditing(false)
            }
          } catch {
            if (mountedRef.current && activeSessionIdRef.current === submitSessionId) {
              setErrorText(t('chat.editPrompt.openForkFailed'))
            }
          }
        } else {
          setEditing(false)
        }
      } catch (err) {
        if (!mountedRef.current || activeSessionIdRef.current !== submitSessionId) return
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? sanitizeApsisDiagnosticText(err.message.trim())
            : t('chat.editPrompt.failed')
        setErrorText(msg)
      } finally {
        if (mountedRef.current && activeSessionIdRef.current === submitSessionId) {
          setSubmitting(false)
        }
      }
    }, [sessionId, nodeSeq, nodeMessageId, activeEdit?.currentSeq, submitting, draftText, isForkMode, t])

    const contentView =
      editing || isEdited || isPreviewingVersion ? (
        <ApsisEditPromptView
          editing={editing}
          draftText={draftText}
          displayedText={displayedText}
          isEdited={isEdited}
          showEditedTag={showEditedTag}
          previewVersion={isPreviewingVersion ? versionPreview?.version : undefined}
          isForkMode={isForkMode}
          isSeededFork={isSeededFork}
          submitting={submitting}
          errorText={errorText}
          textareaRef={textareaRef}
          onDraftChange={setDraftText}
          onSubmit={() => {
            void handleSubmitEdit()
          }}
          onCancel={handleCancelEdit}
          t={t}
        />
      ) : null

    return (
      <>
        <span ref={anchorRef} className={styles.anchor} aria-hidden="true" />
        {sessionId && userNode?.data?.content && portalBlockHost &&
          <SingleMedia sessionId={sessionId} content={userNode.data.content} host={portalBlockHost} t={t} />}
        {contentView && portalBlockHost && typeof document !== 'undefined'
          ? createPortal(contentView, portalBlockHost)
          : contentView}
        {(needsAuthoritativeCopy || (canEdit && !editing)) && editBtnHost && typeof document !== 'undefined'
          ? createPortal(
              <>
                {needsAuthoritativeCopy ? (
                  <button
                    type="button"
                    className={styles.editBtn}
                    onClick={handleCopyEdited}
                    aria-label={copiedEdited ? t('chat.message.copied') : t('chat.message.copy')}
                    title={copiedEdited ? t('chat.message.copied') : t('chat.message.copy')}
                    data-apsis-edited-copy-btn="true"
                  >
                    {copiedEdited ? COPY_CHECK_ICON : COPY_DOC_ICON}
                  </button>
                ) : null}
                {canEdit && !editing ? (
                  <button
                    type="button"
                    className={styles.editBtn}
                    onClick={handleStartEdit}
                    aria-label={t('chat.editPrompt.action')}
                    title={t('chat.editPrompt.action')}
                    data-apsis-edit-prompt-btn="true"
                  >
                    {EDIT_PENCIL_ICON}
                  </button>
                ) : null}
              </>,
              editBtnHost,
            )
          : null}
      </>
    )
  }

  return function ApsisEditPromptSlot(props: EditPromptSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useChat === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisEditPromptSlotInner key={hookKey} {...props} />
  }
}
