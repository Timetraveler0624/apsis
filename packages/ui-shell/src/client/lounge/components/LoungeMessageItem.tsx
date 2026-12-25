import { memo, useState, type CSSProperties, type ReactNode } from 'react'
import { MediaAttachment } from '../../chat/MediaAttachment.js'
import { mediaMime } from '@apsis-ai/core-infra/media'
import type { ShellTranslate } from '../../i18n.js'
import { memorySourceLabelKey } from '../../memory-page/components/MemoryPageShared.js'
import type { ApsisMemorySourceKind } from '../../memory-page/types.js'
import { SettingsButton } from '../../settings/components/SettingsControls.js'
import {
  LoungeMarkdown,
  type LoungeCodeBlockRenderContext,
  type LoungeMarkdownClassNames,
  type LoungeMentionTarget,
} from '../markdown.js'
import type {
  LoungeLiveDraft,
  LoungeMessage,
  LoungeMessageAttachment,
} from '../types.js'
import {
  cx,
  formatByteSize,
  formatLoungeTimestamp,
  isDefaultHumanPlaceholder,
  LoungeAvatarBadge,
  sanitizeSpeakerAccent,
  type ImageLightboxTarget,
} from './LoungeShared.js'
import css from './LoungeMessageStream.module.css'

const MARKDOWN_CLASS_NAMES: LoungeMarkdownClassNames = {
  root: css.mdRoot,
  paragraph: css.mdParagraph,
  heading: css.mdHeading,
  blockquote: css.mdBlockquote,
  list: css.mdList,
  listItem: css.mdListItem,
  hr: css.mdHr,
  tableShell: css.mdTableShell,
  tableWrap: css.mdTableWrap,
  table: css.mdTable,
  th: css.mdTh,
  td: css.mdTd,
  inlineCode: css.mdInlineCode,
  link: css.mdLink,
  image: css.mdImage,
  mention: css.mdMention,
  mentionAll: css.mdMentionAll,
  codeBlock: css.mdCodeBlock,
  codeHeader: css.mdCodeHeader,
  codeLang: css.mdCodeLang,
  codeCopyBtn: css.mdCodeCopyBtn,
  codeContent: css.mdCodeContent,
}

const LEGACY_COMPACTION_PREFIX_RE =
  /^Neutral third-party summary of earlier group conversation:\s*/i
const LEGACY_FAILED_PLACEHOLDER_RE = /^\[[^\]]+\bfailed to reply\b[^\]]*\](?:\s*:\s*.*)?$/is

const COMPACT_LEAD_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={css.compactionLeadIcon}
    aria-hidden="true"
  >
    <path d="M3 4.25h10M4.75 8h6.5M6.5 11.75h3" />
  </svg>
)

const COMPACT_CHEVRON_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={css.compactionChevron}
    aria-hidden="true"
  >
    <path d="m6 4 4 4-4 4" />
  </svg>
)

function stripLegacyCompactionWrapper(raw: string): string {
  let cleaned = raw.trim().replace(LEGACY_COMPACTION_PREFIX_RE, '').trim()
  const summaryMatch = /^<summary>([\s\S]*?)<\/summary>$/i.exec(cleaned)
  if (summaryMatch) {
    cleaned = summaryMatch[1]!.trim()
  }
  return cleaned
}

function isLegacyFailedReplyPlaceholder(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  return LEGACY_FAILED_PLACEHOLDER_RE.test(trimmed)
}

function formatRecallSource(sourceKind: string, t: ShellTranslate): string {
  if (
    sourceKind === 'session' ||
    sourceKind === 'import' ||
    sourceKind === 'manual' ||
    sourceKind === 'solo'
  ) {
    return t(memorySourceLabelKey(sourceKind as ApsisMemorySourceKind))
  }
  return sourceKind
}

function AttachmentStrip({
  attachments,
  onPreviewImage,
  t,
}: {
  readonly attachments: readonly LoungeMessageAttachment[]
  readonly onPreviewImage?: (target: ImageLightboxTarget) => void
  readonly t: ShellTranslate
}): ReactNode {
  if (attachments.length === 0) return null

  return (
    <div className={css.attachmentStrip} data-apsis-lounge-attachments="true">
      {attachments.map((att, idx) => {
        const key = att.id ?? `${att.name}-${String(idx)}`
        if (att.previewUrl?.startsWith('/api/apsis/groups/attachments/') && mediaMime(att.name)) {
          return <MediaAttachment key={key + idx} name={att.name} bytes={att.sizeBytes ?? 0} src={att.previewUrl} t={t} />
        }
        if (att.kind === 'image' && att.previewUrl) {
          const alt = t('lounge.stream.attachmentImageAlt', { name: att.name })
          return (
            <button
              key={key}
              type="button"
              className={css.imageAttachmentBtn}
              title={att.name}
              onClick={() =>
                onPreviewImage?.({
                  src: att.previewUrl!,
                  alt,
                  name: att.name,
                })
              }
            >
              <img className={css.imageAttachmentThumb} src={att.previewUrl} alt={alt} />
            </button>
          )
        }
        const sizeLabel = formatByteSize(att.sizeBytes)
        return (
          <span
            key={key}
            className={css.fileAttachmentChip}
            title={att.textPreview ?? att.name}
          >
            <span className={css.fileAttachmentName}>{att.name}</span>
            <span className={css.fileAttachmentMeta}>
              {sizeLabel || t('lounge.stream.attachmentFile')}
            </span>
          </span>
        )
      })}
    </div>
  )
}

export interface LoungeMessageItemProps {
  readonly message: LoungeMessage
  readonly mentionTargets: readonly LoungeMentionTarget[]
  readonly humanDisplayName?: string
  readonly relayActive?: boolean
  readonly retrying?: boolean
  /** True when a later committed reply carries `speaker.retryOfMessageId === message.id`. */
  readonly retried?: boolean
  readonly onRetryMessage?: (message: LoungeMessage) => void
  readonly onPreviewImage?: (target: ImageLightboxTarget) => void
  /** Optional custom fenced code-block renderer (e.g. inline ArtifactCardBlock / Mermaid in Atlas floating Lounge). */
  readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
  readonly t: ShellTranslate
}

export const LoungeMessageItem = memo(function LoungeMessageItem({
  message,
  mentionTargets,
  humanDisplayName,
  relayActive = false,
  retrying = false,
  retried = false,
  onRetryMessage,
  onPreviewImage,
  renderCodeBlock,
  t,
}: LoungeMessageItemProps): ReactNode {
  const [compactionExpanded, setCompactionExpanded] = useState(false)
  const [recallExpanded, setRecallExpanded] = useState(false)
  const [reasoningExpanded, setReasoningExpanded] = useState(false)

  // 1. Frameless Left-Aligned Compaction Row (mirrors single-chat ApsisCompactionNode)
  if (message.role === 'compaction') {
    const cleanText = stripLegacyCompactionWrapper(message.text)
    const expandable = cleanText.length > 0
    const open = expandable && compactionExpanded
    return (
      <article
        className={css.compactionRow}
        data-apsis-lounge-message={message.id}
        data-role="compaction"
        data-open={open ? 'true' : 'false'}
        data-testid={`lounge-compaction-${message.id}`}
      >
        <button
          type="button"
          className={css.compactionHeaderBtn}
          disabled={!expandable}
          aria-expanded={expandable ? open : undefined}
          data-testid={`lounge-compaction-toggle-${message.id}`}
          onClick={() => {
            if (expandable) setCompactionExpanded(prev => !prev)
          }}
        >
          {COMPACT_LEAD_ICON}
          <span className={css.compactionTitle}>{t('lounge.stream.compactionHeader')}</span>
          <span className={css.compactionRule} aria-hidden="true" />
          <span className={css.compactionToggleLabel}>
            {open ? t('lounge.stream.compactionCollapse') : t('lounge.stream.compactionExpand')}
          </span>
          {expandable ? COMPACT_CHEVRON_ICON : null}
        </button>

        {open && (
          <div className={css.compactionDigest} data-testid={`lounge-compaction-body-${message.id}`}>
            <LoungeMarkdown
              text={cleanText}
              mentions={mentionTargets}
              classNames={MARKDOWN_CLASS_NAMES}
              t={t}
            />
          </div>
        )}
      </article>
    )
  }

  // 2. Frameless Right-Aligned User Message (fit-content right-seated, left-aligned prose, NO bubble)
  if (message.role === 'user') {
    const timeLabel = formatLoungeTimestamp(message.createdAt)
    // B-P2-05: A persisted `senderDisplayName` of `'User'` represents the default human identity at send time
    // and localizes directly to "你 / You" instead of retro-falling back to a later-switched persona.
    const trimmedPersisted =
      typeof message.senderDisplayName === 'string' ? message.senderDisplayName.trim() : ''
    const resolvedAuthor =
      trimmedPersisted.length > 0
        ? isDefaultHumanPlaceholder(trimmedPersisted)
          ? t('lounge.stream.youLabel')
          : trimmedPersisted
        : !isDefaultHumanPlaceholder(humanDisplayName)
          ? humanDisplayName!.trim()
          : t('lounge.stream.youLabel')

    return (
      <article
        className={cx(css.userMessage, message.optimistic && css.userMessageOptimistic)}
        data-apsis-lounge-message={message.id}
        data-role="user"
        data-optimistic={message.optimistic ? 'true' : 'false'}
      >
        <div className={css.userMeta}>
          <span className={css.userAuthor}>{resolvedAuthor}</span>
          {timeLabel && <span className={css.metaTime}>{timeLabel}</span>}
        </div>

        {message.attachments && message.attachments.length > 0 && (
          <AttachmentStrip
            attachments={message.attachments}
            onPreviewImage={onPreviewImage}
            t={t}
          />
        )}

        {message.text.trim().length > 0 && (
          <div className={css.userBody}>
            <LoungeMarkdown
              text={message.text}
              mentions={mentionTargets}
              classNames={MARKDOWN_CLASS_NAMES}
              t={t}
            />
          </div>
        )}
      </article>
    )
  }

  // 3. Frameless Agent Message (Option A: 2px speaker accent hairline, zero nested card)
  const speaker = message.speaker
  const speakerName = speaker?.displayName ?? t('chat.agent.fallbackName')
  const safeAccent = sanitizeSpeakerAccent(speaker?.accentColor)
  const accentStyle: CSSProperties | undefined = safeAccent
    ? ({ '--apsis-speaker-accent': safeAccent } as CSSProperties)
    : undefined
  const timeLabel = formatLoungeTimestamp(message.createdAt)
  const recallSummary = speaker?.recallSummary ?? []
  const hasRecall = recallSummary.length > 0
  const recallLabel =
    recallSummary.length === 1
      ? t('lounge.stream.recallChipSingle')
      : t('lounge.stream.recallChip', { count: recallSummary.length })

  const hasSpeakerError = Boolean(speaker?.error)
  // Never mislabel a failed speaker reply as user-interrupted, and suppress legacy `[Name failed to reply]` placeholder text.
  const showInterruptedBadge = Boolean(message.interrupted) && !hasSpeakerError
  const showBodyText =
    message.text.trim().length > 0 &&
    (!hasSpeakerError || !isLegacyFailedReplyPlaceholder(message.text))
  const canRetry = Boolean(hasSpeakerError && onRetryMessage && !speaker?.removed && !retried)

  return (
    <article
      className={css.agentMessage}
      style={accentStyle}
      data-apsis-lounge-message={message.id}
      data-role="assistant"
      data-speaker-agent-id={speaker?.agentId ?? ''}
    >
      <header className={css.agentHeader}>
        <LoungeAvatarBadge
          displayName={speakerName}
          avatar={speaker?.avatar}
          accentColor={speaker?.accentColor}
        />
        <span className={css.speakerName}>{speakerName}</span>

        {speaker?.removed && (
          <span className={css.subtleBadge}>{t('lounge.stream.removedMember')}</span>
        )}

        {timeLabel && <span className={css.metaTime}>{timeLabel}</span>}

        {hasRecall && (
          <button
            type="button"
            className={cx(css.recallPill, recallExpanded && css.recallPillExpanded)}
            aria-expanded={recallExpanded}
            title={t('lounge.stream.recallTooltip')}
            data-testid={`lounge-recall-pill-${message.id}`}
            onClick={() => setRecallExpanded(prev => !prev)}
          >
            {recallLabel}
          </button>
        )}

        {showInterruptedBadge && (
          <span className={css.interruptedBadge}>{t('lounge.stream.interruptedBadge')}</span>
        )}

        {((speaker && speaker.relayHop > 1) || speaker?.model) && (
          <span className={css.hoverMeta} data-apsis-lounge-hover-meta="true">
            {speaker && speaker.relayHop > 1 && (
              <span className={css.subtleBadge} data-apsis-lounge-meta="relay-hop">
                {t('lounge.stream.relayHopBadge', { hop: speaker.relayHop })}
              </span>
            )}
            {speaker?.model && (
              <span className={css.metaModel} data-apsis-lounge-meta="model">
                {speaker.model}
              </span>
            )}
          </span>
        )}
      </header>

      {hasRecall && recallExpanded && (
        <div className={css.recallList} data-testid={`lounge-recall-list-${message.id}`}>
          {recallSummary.map((item, idx) => (
            <div key={`${item.itemId}-${String(idx)}`} className={css.recallEntry}>
              {item.summary ? (
                <span className={css.recallSummaryText}>{item.summary}</span>
              ) : (
                <code className={css.recallItemId}>{item.itemId}</code>
              )}
              <span className={css.recallMetaCluster}>
                {item.sinceDate && <span className={css.recallMeta}>{item.sinceDate}</span>}
                <span className={css.recallMeta}>{formatRecallSource(item.sourceKind, t)}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      {message.reasoning && message.reasoning.trim().length > 0 && (
        <div className={css.reasoningWrap}>
          <button
            type="button"
            className={css.reasoningTrigger}
            aria-expanded={reasoningExpanded}
            onClick={() => setReasoningExpanded(prev => !prev)}
          >
            <span aria-hidden="true">{reasoningExpanded ? '▾' : '▸'}</span>
            <span>{t('lounge.stream.reasoningLabel')}</span>
          </button>
          {reasoningExpanded && <p className={css.reasoningBody}>{message.reasoning}</p>}
        </div>
      )}

      {speaker?.error && (
        <div
          className={cx(css.errorNotice, retried && css.errorNoticeRetried)}
          role={retried ? 'status' : 'alert'}
          data-retried={retried ? 'true' : 'false'}
          data-testid={`lounge-error-notice-${message.id}`}
        >
          <span className={css.errorNoticeText}>
            {t('lounge.stream.failedNotice', {
              message: speaker.error.message || speaker.error.code,
            })}
          </span>
          {retried ? (
            <span
              className={css.retriedBadge}
              data-testid={`lounge-retried-badge-${message.id}`}
            >
              {t('lounge.stream.retriedBadge')}
            </span>
          ) : (
            canRetry && (
              <SettingsButton
                size="sm"
                variant="default"
                disabled={relayActive || retrying}
                data-testid={`lounge-retry-speaker-${message.id}`}
                onClick={() => onRetryMessage?.(message)}
              >
                {retrying ? t('lounge.stream.retryingSpeaker') : t('lounge.common.retry')}
              </SettingsButton>
            )
          )}
        </div>
      )}

      {showBodyText && (
        <div className={css.agentBody}>
          <LoungeMarkdown
            text={message.text}
            mentions={mentionTargets}
            streaming={false}
            renderCodeBlock={renderCodeBlock}
            classNames={MARKDOWN_CLASS_NAMES}
            t={t}
          />
        </div>
      )}
    </article>
  )
})

export interface LoungeLiveDraftItemProps {
  readonly draft: LoungeLiveDraft
  readonly mentionTargets: readonly LoungeMentionTarget[]
  readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
  readonly t: ShellTranslate
}

export const LoungeLiveDraftItem = memo(function LoungeLiveDraftItem({
  draft,
  mentionTargets,
  renderCodeBlock,
  t,
}: LoungeLiveDraftItemProps): ReactNode {
  const [reasoningExpanded, setReasoningExpanded] = useState(false)
  const safeAccent = sanitizeSpeakerAccent(draft.accentColor)
  const accentStyle: CSSProperties | undefined = safeAccent
    ? ({ '--apsis-speaker-accent': safeAccent } as CSSProperties)
    : undefined

  return (
    <article
      className={cx(css.agentMessage, css.liveDraftMessage)}
      style={accentStyle}
      data-apsis-lounge-draft={draft.attemptId}
      data-speaker-agent-id={draft.agentId}
      data-streaming={!draft.ended ? 'true' : 'false'}
      data-testid={`lounge-live-draft-${draft.attemptId}`}
    >
      <header className={css.agentHeader}>
        <LoungeAvatarBadge
          displayName={draft.displayName}
          avatar={draft.avatar}
          accentColor={draft.accentColor}
        />
        <span className={css.speakerName}>{draft.displayName}</span>

        {draft.interrupted ? (
          <span className={css.interruptedBadge}>{t('lounge.stream.interruptedBadge')}</span>
        ) : (
          <span className={css.streamingBadge}>{t('lounge.stream.streamingBadge')}</span>
        )}

        {draft.relayHop > 1 && (
          <span className={css.hoverMeta} data-apsis-lounge-hover-meta="true">
            <span className={css.subtleBadge} data-apsis-lounge-meta="relay-hop">
              {t('lounge.stream.relayHopBadge', { hop: draft.relayHop })}
            </span>
          </span>
        )}
      </header>

      {draft.reasoning.trim().length > 0 && (
        <div className={css.reasoningWrap}>
          <button
            type="button"
            className={css.reasoningTrigger}
            aria-expanded={reasoningExpanded}
            onClick={() => setReasoningExpanded(prev => !prev)}
          >
            <span aria-hidden="true">{reasoningExpanded ? '▾' : '▸'}</span>
            <span>{t('lounge.stream.reasoningLabel')}</span>
          </button>
          {reasoningExpanded && <p className={css.reasoningBody}>{draft.reasoning}</p>}
        </div>
      )}

      {draft.text.length > 0 && (
        <div className={css.agentBody}>
          <LoungeMarkdown
            text={draft.text}
            mentions={mentionTargets}
            streaming={!draft.ended}
            renderCodeBlock={renderCodeBlock}
            classNames={MARKDOWN_CLASS_NAMES}
            t={t}
          />
        </div>
      )}
    </article>
  )
})
