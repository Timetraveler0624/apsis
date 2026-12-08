import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { ApsisBorderBeam } from '../../fx/ApsisBorderBeam.js'
import { ApsisMetalSend } from '../../fx/ApsisMetalSend.js'
import type { ShellTranslate } from '../../i18n.js'
import {
  getSharedApsisDraftStore,
  type ApsisDraftStore,
} from '../../navigation/draft-store.js'
import { scoreFuzzyMatch } from '../../navigation/session-model.js'
import { SettingsButton } from '../../settings/components/SettingsControls.js'
import {
  isRoomRelayActive,
  LOUNGE_MAX_ATTACHMENTS,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeAttachmentFileLike,
  type LoungeMember,
  type LoungeRoomSummary,
} from '../types.js'
import {
  cx,
  formatAttachmentValidationError,
  formatByteSize,
  LoungeAvatarBadge,
} from './LoungeShared.js'
import css from './LoungeComposer.module.css'

export interface LoungeComposerProps {
  readonly room: LoungeRoomSummary
  readonly adapter: LoungeAdapter
  readonly disabled?: boolean
  readonly initialMentionOpen?: boolean
  readonly draftStore?: ApsisDraftStore
  readonly onSend: (text: string, attachments: readonly LoungeAttachmentDraft[]) => Promise<void>
  readonly onStopRelay: () => Promise<void>
  readonly t: ShellTranslate
}

interface ActiveMentionSpan {
  readonly start: number
  readonly end: number
  readonly query: string
}

type MentionOption =
  | {
      readonly kind: 'all'
      readonly key: 'all'
      readonly label: string
      readonly description: string
      readonly insertToken: string
    }
  | {
      readonly kind: 'member'
      readonly key: string
      readonly member: LoungeMember
      readonly insertToken: string
    }

const EMAIL_PREFIX_RE = /[a-zA-Z0-9._%+-]/
const MENTION_ALL_DRAFT_RE = /(?:^|[^a-zA-Z0-9._%+-])@(?:all|everyone|全体成员|全体)(?![a-zA-Z0-9_-])/i

function detectActiveMention(value: string, cursor: number): ActiveMentionSpan | null {
  const safeCursor = Math.max(0, Math.min(cursor, value.length))
  let i = safeCursor - 1
  while (i >= 0) {
    const ch = value[i]!
    if (ch === '@') {
      if (i > 0 && EMAIL_PREFIX_RE.test(value[i - 1]!)) {
        return null
      }
      return {
        start: i,
        end: safeCursor,
        query: value.slice(i + 1, safeCursor),
      }
    }
    if (/\s/.test(ch)) {
      return null
    }
    i -= 1
  }
  return null
}

export function LoungeComposer({
  room,
  adapter,
  disabled = false,
  initialMentionOpen = false,
  draftStore: providedDraftStore,
  onSend,
  onStopRelay,
  t,
}: LoungeComposerProps): ReactNode {
  const draftStore = useMemo(
    () => providedDraftStore ?? getSharedApsisDraftStore(),
    [providedDraftStore],
  )
  const [text, setText] = useState(() =>
    initialMentionOpen ? '@' : draftStore.getLoungeDraft(room.sessionId),
  )
  const [attachments, setAttachments] = useState<readonly LoungeAttachmentDraft[]>([])
  const [attachErrors, setAttachErrors] = useState<readonly string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [mentionSpan, setMentionSpan] = useState<ActiveMentionSpan | null>(() =>
    initialMentionOpen ? { start: 0, end: 1, query: '' } : null,
  )
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [activeMentionIdx, setActiveMentionIdx] = useState(0)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Track active room + monotonic room-switch generation so in-flight async work
  // (attachment encoding or failed-send rollback) can never leak across rooms.
  const currentRoomIdRef = useRef(room.sessionId)
  const roomGenRef = useRef(0)
  if (currentRoomIdRef.current !== room.sessionId) {
    currentRoomIdRef.current = room.sessionId
    roomGenRef.current += 1
  }

  // Restore persisted room draft & reset transient state on room switch while keeping showcase initialMentionOpen intact on initial mount.
  const prevRoomIdRef = useRef(room.sessionId)
  useEffect(() => {
    if (prevRoomIdRef.current !== room.sessionId) {
      prevRoomIdRef.current = room.sessionId
      setText(draftStore.getLoungeDraft(room.sessionId))
      setAttachments([])
      setAttachErrors([])
      setSubmitting(false)
      setMentionSpan(null)
      setMentionDismissed(false)
      setActiveMentionIdx(0)
    }
  }, [room.sessionId, draftStore])

  // Stay in sync when another surface (e.g. Star Atlas floating window or another tab) updates this room's draft.
  useEffect(() => {
    return draftStore.state.subscribe(() => {
      if (!mountedRef.current || composingRef.current || initialMentionOpen) return
      const external = draftStore.getLoungeDraft(currentRoomIdRef.current)
      setText(prev => (prev === external ? prev : external))
    })
  }, [draftStore, initialMentionOpen])

  const relayActive = isRoomRelayActive(room.relay)
  // Strict §3/§5 single-protagonist mutex: BorderBeam lights up ONLY during `speaking`.
  const beamActive = room.relay.phase === 'speaking'
  const canSend = (text.trim().length > 0 || attachments.length > 0) && !disabled && !submitting

  const mentionOptions = useMemo<readonly MentionOption[]>(() => {
    if (!mentionSpan || mentionDismissed) return []
    const query = mentionSpan.query.trim()
    const allLabel = t('lounge.composer.mentionAllLabel')
    const allOption: MentionOption = {
      kind: 'all',
      key: 'all',
      label: allLabel,
      description: t('lounge.composer.mentionAllDesc'),
      insertToken: allLabel,
    }

    const scored: Array<{ readonly option: MentionOption; readonly score: number; readonly order: number }> = []
    if (!query) {
      scored.push({ option: allOption, score: 1000, order: 0 })
    } else {
      const allTargets = ['all', 'everyone', '全体', '全体成员', allLabel.replace(/^@/, '')]
      const bestAll = allTargets.reduce((best, target) => Math.max(best, scoreFuzzyMatch(query, target)), -1)
      if (bestAll >= 0) {
        scored.push({ option: allOption, score: bestAll + 50, order: 0 })
      }
    }

    room.members.forEach((member, idx) => {
      const option: MentionOption = {
        kind: 'member',
        key: member.agentId,
        member,
        insertToken: `@${member.displayName}`,
      }
      if (!query) {
        scored.push({ option, score: 500 - idx, order: idx + 1 })
        return
      }
      const nameScore = scoreFuzzyMatch(query, member.displayName)
      const idScore = scoreFuzzyMatch(query, member.agentId)
      const best = Math.max(nameScore, idScore)
      if (best >= 0) {
        scored.push({ option, score: best, order: idx + 1 })
      }
    })

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order))
    return scored.map(entry => entry.option)
  }, [mentionSpan, mentionDismissed, room.members, t])

  const mentionOpen = mentionSpan !== null && !mentionDismissed

  useEffect(() => {
    if (activeMentionIdx >= mentionOptions.length) {
      setActiveMentionIdx(0)
    }
  }, [activeMentionIdx, mentionOptions.length])

  const highlightedOption = mentionOpen ? mentionOptions[activeMentionIdx] : undefined
  const draftMentionsAll = MENTION_ALL_DRAFT_RE.test(text)
  const showAllClippedHint =
    room.members.length > room.maxRelayHops &&
    (draftMentionsAll || highlightedOption?.kind === 'all')

  const mentionSpanRef = useRef<ActiveMentionSpan | null>(mentionSpan)
  mentionSpanRef.current = mentionSpan

  const syncMentionAtCaret = useCallback(
    (nextText: string, caret: number | null | undefined, preserveDismissedIfSameSpan = false) => {
      const pos = typeof caret === 'number' ? caret : nextText.length
      const span = detectActiveMention(nextText, pos)
      const prev = mentionSpanRef.current
      const sameSpan =
        prev !== null &&
        span !== null &&
        prev.start === span.start &&
        prev.end === span.end &&
        prev.query === span.query
      if (sameSpan && preserveDismissedIfSameSpan) {
        return
      }
      mentionSpanRef.current = span
      setMentionSpan(span)
      setMentionDismissed(false)
      if (span) {
        setActiveMentionIdx(0)
      }
    },
    [],
  )

  const applyMentionOption = useCallback(
    (option: MentionOption) => {
      if (!mentionSpan) return
      const prefix = text.slice(0, mentionSpan.start)
      const suffix = text.slice(mentionSpan.end)
      const inserted = `${option.insertToken} `
      const nextText = `${prefix}${inserted}${suffix}`
      const nextCaret = prefix.length + inserted.length
      setText(nextText)
      draftStore.setLoungeDraft(room.sessionId, nextText)
      setMentionSpan(null)
      setMentionDismissed(false)
      setActiveMentionIdx(0)

      const focusCaret = () => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        if (typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(nextCaret, nextCaret)
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusCaret)
      } else {
        focusCaret()
      }
    },
    [mentionSpan, text, draftStore, room.sessionId],
  )

  const ingestFiles = useCallback(
    async (files: readonly LoungeAttachmentFileLike[]) => {
      if (files.length === 0) return
      const targetRoomId = room.sessionId
      const targetGen = roomGenRef.current
      const prepared = await adapter.prepareAttachments(files, attachments.length)
      if (
        !mountedRef.current ||
        currentRoomIdRef.current !== targetRoomId ||
        roomGenRef.current !== targetGen
      ) {
        return
      }
      if (prepared.accepted.length > 0) {
        setAttachments(prev => [...prev, ...prepared.accepted].slice(0, LOUNGE_MAX_ATTACHMENTS))
      }
      if (prepared.errors.length > 0) {
        const messages = prepared.errors.map(err => formatAttachmentValidationError(err, t))
        setAttachErrors([...new Set(messages)])
      } else {
        setAttachErrors([])
      }
    },
    [adapter, attachments.length, room.sessionId, t],
  )

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const list = event.target.files ? Array.from(event.target.files) : []
      event.target.value = ''
      if (list.length > 0) {
        void ingestFiles(list)
      }
    },
    [ingestFiles],
  )

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const clipboardFiles: File[] = []
      const items = event.clipboardData?.items
      if (items && items.length > 0) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (item && item.kind === 'file') {
            const file = item.getAsFile()
            if (file) clipboardFiles.push(file)
          }
        }
      } else if (event.clipboardData?.files && event.clipboardData.files.length > 0) {
        clipboardFiles.push(...Array.from(event.clipboardData.files))
      }
      if (clipboardFiles.length > 0) {
        event.preventDefault()
        void ingestFiles(clipboardFiles)
      }
    },
    [ingestFiles],
  )

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments(prev => prev.filter(att => att.id !== id))
    setAttachErrors([])
  }, [])

  const handleSubmit = useCallback(async () => {
    const trimmed = text.trim()
    if ((!trimmed && attachments.length === 0) || disabled || submitting) return
    const targetRoomId = room.sessionId
    const targetGen = roomGenRef.current
    const snapshotText = trimmed
    const snapshotAttachments = attachments
    setSubmitting(true)
    setText('')
    draftStore.clearLoungeDraft(targetRoomId)
    setAttachments([])
    setAttachErrors([])
    setMentionSpan(null)
    setMentionDismissed(false)

    try {
      await onSend(snapshotText, snapshotAttachments)
    } catch {
      // Restore failed draft to its owning room only — never leak into another room after switching.
      if (snapshotText.length > 0 && draftStore.getLoungeDraft(targetRoomId).length === 0) {
        draftStore.setLoungeDraft(targetRoomId, snapshotText)
      }
      if (
        mountedRef.current &&
        currentRoomIdRef.current === targetRoomId &&
        roomGenRef.current === targetGen
      ) {
        setText(prev => (prev.length === 0 ? snapshotText : prev))
        setAttachments(prev => (prev.length === 0 ? snapshotAttachments : prev))
      }
    } finally {
      if (
        mountedRef.current &&
        currentRoomIdRef.current === targetRoomId &&
        roomGenRef.current === targetGen
      ) {
        setSubmitting(false)
      }
    }
  }, [text, attachments, disabled, submitting, room.sessionId, onSend, draftStore])

  const handleStop = useCallback(() => {
    void onStopRelay()
  }, [onStopRelay])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      // Strict CJK IME guard: never hijack Enter/Arrow/Tab/Escape during composition.
      const nativeEvent = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
      if (composingRef.current || nativeEvent.isComposing || nativeEvent.keyCode === 229) {
        return
      }

      if (mentionOpen) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          if (mentionOptions.length > 0) {
            setActiveMentionIdx(prev => (prev + 1) % mentionOptions.length)
          }
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (mentionOptions.length > 0) {
            setActiveMentionIdx(prev => (prev - 1 + mentionOptions.length) % mentionOptions.length)
          }
          return
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && mentionOptions.length > 0) {
          event.preventDefault()
          const chosen = mentionOptions[activeMentionIdx] ?? mentionOptions[0]
          if (chosen) applyMentionOption(chosen)
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          setMentionDismissed(true)
          return
        }
      }

      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        if (canSend) {
          void handleSubmit()
        }
      }
    },
    [mentionOpen, mentionOptions, activeMentionIdx, applyMentionOption, canSend, handleSubmit],
  )

  const lineCount = Math.min(6, Math.max(1, text.split('\n').length))

  return (
    <div
      className={css.composerDock}
      data-apsis-lounge-composer="true"
      data-beam-active={beamActive ? 'true' : 'false'}
    >
      <div className={css.warmPool} aria-hidden="true" />

      <div className={css.composerWrap}>
        {attachErrors.length > 0 && (
          <div className={css.attachErrorBar} role="alert" data-testid="lounge-attach-error">
            <span>{attachErrors.join(' · ')}</span>
            <button
              type="button"
              className={css.attachErrorDismiss}
              aria-label={t('lounge.common.dismiss')}
              onClick={() => setAttachErrors([])}
            >
              ×
            </button>
          </div>
        )}

        {mentionOpen && (
          <div
            className={css.mentionPopover}
            role="listbox"
            aria-label={t('lounge.composer.mentionMenuAria')}
            data-testid="lounge-mention-popover"
          >
            {mentionOptions.length === 0 ? (
              <div className={css.mentionEmpty}>{t('lounge.composer.mentionEmpty')}</div>
            ) : (
              <div className={css.mentionList}>
                {mentionOptions.map((option, idx) => {
                  const active = idx === activeMentionIdx
                  return (
                    <button
                      key={option.key}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-mention-key={option.key}
                      data-testid={`lounge-mention-option-${option.key}`}
                      className={cx(css.mentionOption, active && css.mentionOptionActive)}
                      onMouseDown={event => {
                        event.preventDefault()
                        applyMentionOption(option)
                      }}
                      onMouseEnter={() => setActiveMentionIdx(idx)}
                    >
                      {option.kind === 'all' ? (
                        <>
                          <span className={css.mentionAllIcon} aria-hidden="true">
                            @
                          </span>
                          <span className={css.mentionTextCol}>
                            <span className={css.mentionName}>{option.label}</span>
                            <span className={css.mentionSub}>{option.description}</span>
                          </span>
                        </>
                      ) : (
                        <>
                          <LoungeAvatarBadge
                            displayName={option.member.displayName}
                            avatar={option.member.avatar}
                            accentColor={option.member.accentColor}
                          />
                          <span className={css.mentionTextCol}>
                            <span className={css.mentionName}>{option.member.displayName}</span>
                            <span className={css.mentionSlug}>@{option.member.agentId}</span>
                          </span>
                        </>
                      )}
                    </button>
                  )
                })}
              </div>
            )}

            {showAllClippedHint && (
              <div className={css.mentionClippedNote} data-testid="lounge-mention-all-clipped">
                {t('lounge.composer.mentionAllClippedHint', {
                  max: room.maxRelayHops,
                  total: room.members.length,
                })}
              </div>
            )}
          </div>
        )}

        <div className={css.composerCard}>
          <ApsisBorderBeam active={beamActive} overlayOnly />

          <div className={css.cardContent}>
            {attachments.length > 0 && (
              <div className={css.pendingAttachments} data-testid="lounge-pending-attachments">
                {attachments.map(att => (
                  <div key={att.id} className={css.pendingItem}>
                    {att.kind === 'image' && att.previewUrl ? (
                      <img
                        className={css.pendingThumb}
                        src={att.previewUrl}
                        alt={t('lounge.stream.attachmentImageAlt', { name: att.name })}
                      />
                    ) : (
                      <div className={css.pendingFile}>
                        <span className={css.pendingFileName}>{att.name}</span>
                        <span className={css.pendingFileSize}>{formatByteSize(att.sizeBytes)}</span>
                      </div>
                    )}
                    <button
                      type="button"
                      className={css.pendingRemoveBtn}
                      aria-label={t('lounge.composer.removeAttachment', { name: att.name })}
                      title={t('lounge.composer.removeAttachment', { name: att.name })}
                      onClick={() => handleRemoveAttachment(att.id)}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={lineCount}
              className={css.textarea}
              value={text}
              disabled={disabled}
              placeholder={
                disabled
                  ? t('lounge.composer.placeholderDisabled')
                  : t('lounge.composer.placeholder')
              }
              aria-label={t('lounge.composer.placeholder')}
              data-testid="lounge-composer-input"
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={event => {
                composingRef.current = false
                syncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart)
              }}
              onChange={event => {
                const next = event.target.value
                setText(next)
                draftStore.setLoungeDraft(room.sessionId, next)
                if (!composingRef.current) {
                  syncMentionAtCaret(next, event.target.selectionStart)
                }
              }}
              onSelect={event => {
                if (!composingRef.current) {
                  syncMentionAtCaret(
                    event.currentTarget.value,
                    event.currentTarget.selectionStart,
                    true,
                  )
                }
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />

            <div className={css.actionBar}>
              <div className={css.leftActions}>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className={css.hiddenFileInput}
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={handleFileInputChange}
                />
                <button
                  type="button"
                  className={css.attachBtn}
                  disabled={disabled || attachments.length >= LOUNGE_MAX_ATTACHMENTS}
                  aria-label={t('lounge.composer.attachButton')}
                  title={t('lounge.composer.attachButton')}
                  data-testid="lounge-composer-attach-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <svg
                    className={css.attachIcon}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                </button>

                {showAllClippedHint && !mentionOpen && (
                  <span className={css.inlineClippedNote} data-testid="lounge-inline-all-clipped">
                    {t('lounge.composer.mentionAllClippedHint', {
                      max: room.maxRelayHops,
                      total: room.members.length,
                    })}
                  </span>
                )}
              </div>

              <div className={css.rightActions}>
                {relayActive && canSend && (
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={submitting}
                    data-testid="lounge-composer-interrupt-btn"
                    onClick={() => void handleSubmit()}
                  >
                    {t('lounge.composer.interrupt')}
                  </SettingsButton>
                )}

                <ApsisMetalSend
                  canSend={canSend}
                  running={relayActive}
                  mode={relayActive ? 'stop' : 'send'}
                  disabled={disabled || submitting}
                  ariaBusy={submitting}
                  sendLabel={t('lounge.composer.send')}
                  stopLabel={t('lounge.composer.stop')}
                  onMouseDown={event => event.preventDefault()}
                  onSend={() => void handleSubmit()}
                  onStop={handleStop}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
