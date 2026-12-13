import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { NavigationSessionItem } from './session-model.js'
import css from './ApsisArchivedSessionModal.module.css'

export interface ArchivedSessionMessageItem {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly time?: number
  readonly seq?: number
}

export interface ArchivedReplacedSeqRange {
  readonly startSeq: number
  readonly endSeq: number
}

export interface ArchivedSessionHistoryPage {
  readonly messages: readonly ArchivedSessionMessageItem[]
  readonly hasMore: boolean
  readonly oldestSeq?: number
  readonly replacedRanges?: readonly ArchivedReplacedSeqRange[]
}

export interface ArchivedExtractPlaceholders {
  readonly imagePlaceholder?: string
  readonly attachmentPlaceholder?: string
}

export interface ApsisArchivedSessionModalProps {
  readonly session: NavigationSessionItem
  readonly loadHistory?: (
    sessionId: string,
    options?: { readonly beforeSeq?: number },
  ) => Promise<ArchivedSessionHistoryPage>
  readonly onUnarchive?: (sessionId: string) => void | Promise<void>
  readonly onRestoreAndOpen?: (sessionId: string) => void | Promise<void>
  readonly onRequestDelete?: (session: NavigationSessionItem) => void
  readonly onClose: () => void
  readonly themeAttr?: string
  readonly portalDialog?: boolean
  readonly t?: ShellTranslate
}

const INTERNAL_USER_SOURCE_KINDS = new Set<string>([
  'apsis:memory-recall',
  'apsis:memory-recall-redacted',
  'apsis:regenerate-sentinel',
  'apsis:btw-context',
  'apsis:btw-promoted',
  'compact-checkpoint',
  'runtime-context',
  'tool-registry',
  'system-reminder',
])

const IMAGE_BLOCK_TYPES = new Set<string>(['image', 'image_url', 'input_image'])
const ATTACHMENT_BLOCK_TYPES = new Set<string>([
  'file',
  'audio',
  'video',
  'document',
  'attachment',
  'resource',
])

function extractTextFromContentBlocks(
  content: unknown,
  placeholders?: ArchivedExtractPlaceholders,
): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  let hasImageBlock = false
  let hasAttachmentBlock = false
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim().length > 0) parts.push(block)
      continue
    }
    if (!block || typeof block !== 'object') continue
    const rec = block as { readonly type?: unknown; readonly text?: unknown }
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim().length > 0) {
      parts.push(rec.text)
    } else if (typeof rec.type === 'string') {
      if (IMAGE_BLOCK_TYPES.has(rec.type)) {
        hasImageBlock = true
      } else if (ATTACHMENT_BLOCK_TYPES.has(rec.type)) {
        hasAttachmentBlock = true
      }
    }
  }
  if (parts.length > 0) return parts.join('\n\n').trim()
  if (hasImageBlock) return placeholders?.imagePlaceholder ?? '[Image]'
  if (hasAttachmentBlock) return placeholders?.attachmentPlaceholder ?? '[Attachment]'
  return ''
}

function parseReplaceRange(surfaceOp: unknown): ArchivedReplacedSeqRange | null {
  if (!surfaceOp || typeof surfaceOp !== 'object') return null
  const op = surfaceOp as {
    readonly op?: unknown
    readonly startSeq?: unknown
    readonly endSeq?: unknown
  }
  if (
    op.op === 'replace' &&
    typeof op.startSeq === 'number' &&
    Number.isFinite(op.startSeq) &&
    typeof op.endSeq === 'number' &&
    Number.isFinite(op.endSeq)
  ) {
    return { startSeq: op.startSeq, endSeq: op.endSeq }
  }
  return null
}

/**
 * Pure parser converting DSH `SessionHistoryRecord[]` (`remote.session.page` / `remote.session.events`)
 * into clean chronological user & assistant messages for cold read-only archived inspection:
 * - Filters internal sources including `compact-checkpoint` auto-compaction summaries;
 * - Applies `surfaceOp.replace` ranges so regenerated turns never duplicate prompts or replaced replies;
 * - Preserves image-only and attachment-only messages with localized placeholders.
 */
export function extractArchivedMessagesFromRecords(
  records: readonly unknown[],
  placeholders?: ArchivedExtractPlaceholders,
): {
  readonly messages: readonly ArchivedSessionMessageItem[]
  readonly oldestSeq?: number
  readonly replacedRanges: readonly ArchivedReplacedSeqRange[]
} {
  let messages: ArchivedSessionMessageItem[] = []
  const replacedRanges: ArchivedReplacedSeqRange[] = []
  let oldestSeq: number | undefined

  for (let i = 0; i < records.length; i += 1) {
    const raw = records[i]
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as {
      readonly type?: unknown
      readonly event?: {
        readonly type?: unknown
        readonly seq?: unknown
        readonly time?: unknown
        readonly data?: unknown
        readonly surfaceOp?: unknown
      }
    }
    const event = entry.event ?? (raw as {
      readonly type?: unknown
      readonly seq?: unknown
      readonly time?: unknown
      readonly data?: unknown
      readonly surfaceOp?: unknown
    })
    if (!event || typeof event !== 'object') continue

    const seq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : undefined
    if (seq !== undefined && (oldestSeq === undefined || seq < oldestSeq)) {
      oldestSeq = seq
    }

    const replaceRange = parseReplaceRange(event.surfaceOp)
    if (replaceRange) {
      replacedRanges.push(replaceRange)
      messages = messages.filter(
        msg =>
          msg.seq === undefined ||
          msg.seq < replaceRange.startSeq ||
          msg.seq > replaceRange.endSeq,
      )
    }

    const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined
    const data = event.data

    if (event.type === 'user/message' && data && typeof data === 'object') {
      const payload = data as {
        readonly source?: { readonly kind?: unknown } | null
        readonly content?: unknown
      }
      const sourceKind =
        payload.source && typeof payload.source.kind === 'string' ? payload.source.kind : undefined
      if (sourceKind && INTERNAL_USER_SOURCE_KINDS.has(sourceKind)) continue

      const text = extractTextFromContentBlocks(payload.content, placeholders)
      if (!text) continue
      messages.push({
        id: seq !== undefined ? `user-${String(seq)}` : `user-idx-${String(i)}`,
        role: 'user',
        text,
        ...(time !== undefined ? { time } : {}),
        ...(seq !== undefined ? { seq } : {}),
      })
      continue
    }

    if (event.type === 'assistant/message' && data && typeof data === 'object') {
      const payload = data as {
        readonly message?: { readonly content?: unknown } | null
        readonly content?: unknown
      }
      const text = extractTextFromContentBlocks(
        payload.message?.content ?? payload.content,
        placeholders,
      )
      if (!text) continue
      messages.push({
        id: seq !== undefined ? `assistant-${String(seq)}` : `assistant-idx-${String(i)}`,
        role: 'assistant',
        text,
        ...(time !== undefined ? { time } : {}),
        ...(seq !== undefined ? { seq } : {}),
      })
    }
  }

  return {
    messages,
    ...(oldestSeq !== undefined ? { oldestSeq } : {}),
    replacedRanges,
  }
}

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" className={css.closeIcon} aria-hidden="true">
    <path d="M18 6 6 18M6 6l12 12" />
  </svg>
)

/**
 * Cold read-only archived session inspector modal.
 * Inspects archived history via `remote.session.page` without activating the session or triggering
 * DSH's `clearArchivedCurrent` navigation guard, and offers Restore & Open, Unarchive, and Delete.
 */
export function ApsisArchivedSessionModal({
  session,
  loadHistory,
  onUnarchive,
  onRestoreAndOpen,
  onRequestDelete,
  onClose,
  themeAttr,
  portalDialog = true,
  t: providedT,
}: ApsisArchivedSessionModalProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const titleId = useId()
  const requestSeqRef = useRef(0)

  const [messages, setMessages] = useState<readonly ArchivedSessionMessageItem[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [oldestSeq, setOldestSeq] = useState<number | undefined>(undefined)
  const replacedRangesRef = useRef<readonly ArchivedReplacedSeqRange[]>([])
  const [loading, setLoading] = useState(Boolean(loadHistory))
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<'unarchive' | 'restore' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    const seq = ++requestSeqRef.current
    setMessages([])
    setHasMore(false)
    setOldestSeq(undefined)
    replacedRangesRef.current = []
    setLoadError(null)
    setActionError(null)

    if (typeof loadHistory !== 'function') {
      setLoading(false)
      return
    }

    setLoading(true)
    void loadHistory(session.id).then(
      page => {
        if (requestSeqRef.current !== seq) return
        replacedRangesRef.current = page.replacedRanges ?? []
        setMessages(page.messages)
        setHasMore(Boolean(page.hasMore))
        setOldestSeq(page.oldestSeq)
        setLoading(false)
      },
      () => {
        if (requestSeqRef.current !== seq) return
        setLoadError(t('drawer.archived.loadFailed'))
        setLoading(false)
      },
    )
  }, [session.id, loadHistory, t])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && busyAction === null) {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [busyAction, onClose])

  const handleLoadOlder = useCallback(async () => {
    if (typeof loadHistory !== 'function' || loadingOlder || !hasMore || oldestSeq === undefined) {
      return
    }
    const seq = requestSeqRef.current
    setLoadingOlder(true)
    setLoadError(null)
    try {
      const page = await loadHistory(session.id, { beforeSeq: oldestSeq })
      if (requestSeqRef.current !== seq) return
      const activeRanges = [
        ...(page.replacedRanges ?? []),
        ...replacedRangesRef.current,
      ]
      replacedRangesRef.current = activeRanges
      setMessages(prev => {
        const seen = new Set(prev.map(item => item.id))
        const olderUnique = page.messages.filter(item => {
          if (seen.has(item.id)) return false
          if (
            item.seq !== undefined &&
            activeRanges.some(r => item.seq! >= r.startSeq && item.seq! <= r.endSeq)
          ) {
            return false
          }
          return true
        })
        return [...olderUnique, ...prev]
      })
      setHasMore(Boolean(page.hasMore))
      if (page.oldestSeq !== undefined) {
        setOldestSeq(page.oldestSeq)
      }
    } catch {
      if (requestSeqRef.current !== seq) return
      setLoadError(t('drawer.archived.loadFailed'))
    } finally {
      if (requestSeqRef.current === seq) {
        setLoadingOlder(false)
      }
    }
  }, [loadHistory, loadingOlder, hasMore, oldestSeq, session.id, t])

  const handleUnarchive = useCallback(async () => {
    if (busyAction !== null || typeof onUnarchive !== 'function') return
    setBusyAction('unarchive')
    setActionError(null)
    try {
      await onUnarchive(session.id)
      onClose()
    } catch {
      setActionError(t('drawer.archived.actionFailed'))
    } finally {
      setBusyAction(null)
    }
  }, [busyAction, onUnarchive, session.id, onClose, t])

  const handleRestoreAndOpen = useCallback(async () => {
    if (busyAction !== null) return
    const action = onRestoreAndOpen ?? onUnarchive
    if (typeof action !== 'function') return
    setBusyAction('restore')
    setActionError(null)
    try {
      await action(session.id)
      onClose()
    } catch {
      setActionError(t('drawer.archived.actionFailed'))
    } finally {
      setBusyAction(null)
    }
  }, [busyAction, onRestoreAndOpen, onUnarchive, session.id, onClose, t])

  const titleText = session.title?.trim() || t('drawer.untitled')
  const subtitleText = session.workspaceTitle?.trim() || session.cwd?.trim() || null

  const dialogNode = (
    <div
      className={css.backdrop}
      data-apsis-archived-backdrop="true"
      data-apsis-theme={themeAttr}
      onClick={event => {
        if (event.target === event.currentTarget && busyAction === null) {
          onClose()
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={css.card}
        data-apsis-archived-modal="true"
        data-session-id={session.id}
      >
        <div className={css.header}>
          <div className={css.titleBlock}>
            <div className={css.titleRow}>
              <h3 id={titleId} className={css.title}>
                {titleText}
              </h3>
              <span className={css.badge}>{t('drawer.archived.readonlyBadge')}</span>
            </div>
            {subtitleText && <p className={css.subtitle}>{subtitleText}</p>}
          </div>

          <button
            type="button"
            className={css.closeBtn}
            data-apsis-archived-close="true"
            aria-label={t('drawer.archived.close')}
            title={t('drawer.archived.close')}
            disabled={busyAction !== null}
            onClick={onClose}
          >
            {CLOSE_ICON}
          </button>
        </div>

        {(loadError || actionError) && (
          <p className={css.errorBar} role="alert" data-apsis-archived-error="true">
            {actionError ?? loadError}
          </p>
        )}

        <div className={css.body} data-apsis-archived-messages="true">
          {loading ? (
            <p className={css.stateText} aria-busy="true">
              {t('drawer.archived.loading')}
            </p>
          ) : (
            <>
              {hasMore && oldestSeq !== undefined && typeof loadHistory === 'function' && (
                <div className={css.loadOlderRow}>
                  <button
                    type="button"
                    className={css.loadOlderBtn}
                    data-apsis-archived-load-older="true"
                    disabled={loadingOlder}
                    onClick={() => {
                      void handleLoadOlder()
                    }}
                  >
                    {loadingOlder
                      ? t('drawer.archived.loadingOlder')
                      : t('drawer.archived.loadOlder')}
                  </button>
                </div>
              )}

              {messages.length === 0 ? (
                <p className={css.stateText}>{t('drawer.archived.empty')}</p>
              ) : (
                <div className={css.messageList}>
                  {messages.map(msg => (
                    <article
                      key={msg.id}
                      className={
                        msg.role === 'user'
                          ? `${css.messageItem} ${css.messageUser}`
                          : css.messageItem
                      }
                      data-apsis-archived-msg={msg.role}
                    >
                      <span className={css.messageRole}>
                        {msg.role === 'user'
                          ? t('drawer.archived.roleUser')
                          : t('drawer.archived.roleAssistant')}
                      </span>
                      <p className={css.messageText}>{msg.text}</p>
                    </article>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className={css.footer}>
          <div className={css.footerGroup}>
            {onRequestDelete && (
              <button
                type="button"
                className={css.btnDanger}
                data-apsis-archived-delete="true"
                disabled={busyAction !== null}
                onClick={() => {
                  onClose()
                  onRequestDelete(session)
                }}
              >
                {t('drawer.action.deletePermanent')}
              </button>
            )}
          </div>

          <div className={css.footerGroup}>
            {onUnarchive && (
              <button
                type="button"
                className={css.btn}
                data-apsis-archived-unarchive="true"
                disabled={busyAction !== null}
                onClick={() => {
                  void handleUnarchive()
                }}
              >
                {t('drawer.action.unarchive')}
              </button>
            )}
            {(onRestoreAndOpen || onUnarchive) && (
              <button
                type="button"
                className={css.btnPrimary}
                data-apsis-archived-restore-open="true"
                disabled={busyAction !== null}
                onClick={() => {
                  void handleRestoreAndOpen()
                }}
              >
                {t('drawer.action.restoreAndOpen')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )

  return portalDialog && typeof document !== 'undefined' && document.body
    ? createPortal(dialogNode, document.body)
    : dialogNode
}
