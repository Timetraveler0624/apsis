import { useState, type CSSProperties, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { memorySourceLabelKey } from '../../memory-page/components/MemoryPageShared.js'
import type { ApsisMemorySourceKind } from '../../memory-page/types.js'
import {
  LoungeMarkdown,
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
  tableWrap: css.mdTableWrap,
  table: css.mdTable,
  th: css.mdTh,
  td: css.mdTd,
  inlineCode: css.mdInlineCode,
  link: css.mdLink,
  mention: css.mdMention,
  mentionAll: css.mdMentionAll,
  codeBlock: css.mdCodeBlock,
  codeHeader: css.mdCodeHeader,
  codeLang: css.mdCodeLang,
  codeCopyBtn: css.mdCodeCopyBtn,
  codeContent: css.mdCodeContent,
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
  readonly onPreviewImage?: (target: ImageLightboxTarget) => void
  readonly t: ShellTranslate
}

export function LoungeMessageItem({
  message,
  mentionTargets,
  humanDisplayName,
  onPreviewImage,
  t,
}: LoungeMessageItemProps): ReactNode {
  const [compactionExpanded, setCompactionExpanded] = useState(false)
  const [recallExpanded, setRecallExpanded] = useState(false)
  const [reasoningExpanded, setReasoningExpanded] = useState(false)

  // 1. Neutral Compaction Divider (collapsed by default)
  if (message.role === 'compaction') {
    return (
      <article
        className={css.compactionRow}
        data-apsis-lounge-message={message.id}
        data-role="compaction"
        data-testid={`lounge-compaction-${message.id}`}
      >
        <div className={css.compactionDivider}>
          <span className={css.compactionRule} aria-hidden="true" />
          <button
            type="button"
            className={css.compactionPill}
            aria-expanded={compactionExpanded}
            data-testid={`lounge-compaction-toggle-${message.id}`}
            onClick={() => setCompactionExpanded(prev => !prev)}
          >
            <span>{t('lounge.stream.compactionHeader')}</span>
            <span className={css.compactionToggleLabel}>
              {compactionExpanded
                ? t('lounge.stream.compactionCollapse')
                : t('lounge.stream.compactionExpand')}
            </span>
          </button>
          <span className={css.compactionRule} aria-hidden="true" />
        </div>

        {compactionExpanded && (
          <div className={css.compactionDigest} data-testid={`lounge-compaction-body-${message.id}`}>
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

  // 2. Frameless Right-Aligned User Message (no bubble card; left-aligned prose inside)
  if (message.role === 'user') {
    const timeLabel = formatLoungeTimestamp(message.createdAt)
    return (
      <article
        className={cx(css.userMessage, message.optimistic && css.userMessageOptimistic)}
        data-apsis-lounge-message={message.id}
        data-role="user"
        data-optimistic={message.optimistic ? 'true' : 'false'}
      >
        <div className={css.userMeta}>
          <span className={css.userAuthor}>
            {humanDisplayName?.trim() || t('lounge.stream.youLabel')}
          </span>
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

        {message.interrupted && (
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
            <span key={`${item.itemId}-${String(idx)}`} className={css.recallEntry}>
              <code className={css.recallItemId}>{item.itemId}</code>
              {item.sinceDate && <span className={css.recallMeta}>{item.sinceDate}</span>}
              <span className={css.recallMeta}>{formatRecallSource(item.sourceKind, t)}</span>
            </span>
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
        <div className={css.errorNotice} role="alert">
          {t('lounge.stream.failedNotice', {
            message: speaker.error.message || speaker.error.code,
          })}
        </div>
      )}

      {message.text.length > 0 && (
        <div className={css.agentBody}>
          <LoungeMarkdown
            text={message.text}
            mentions={mentionTargets}
            streaming={false}
            classNames={MARKDOWN_CLASS_NAMES}
            t={t}
          />
        </div>
      )}
    </article>
  )
}

export interface LoungeLiveDraftItemProps {
  readonly draft: LoungeLiveDraft
  readonly mentionTargets: readonly LoungeMentionTarget[]
  readonly t: ShellTranslate
}

export function LoungeLiveDraftItem({
  draft,
  mentionTargets,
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
            classNames={MARKDOWN_CLASS_NAMES}
            t={t}
          />
        </div>
      )}
    </article>
  )
}
