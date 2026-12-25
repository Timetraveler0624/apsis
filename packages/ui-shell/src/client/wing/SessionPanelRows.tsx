import { ChevronDown, ChevronUp, File, FileCode, Image, Puzzle, PanelsTopLeft } from 'lucide-react'
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import type { ShellTranslate } from '../i18n.js'
import {
  formatByteSize,
  formatWingArtifactBadge,
  type WingArtifactItem,
  type WingChangedFileItem,
  type WingMediaAttachmentItem,
  type WingSkillItem,
} from './wing-model.js'
import styles from './SessionPanel.module.css'

type FoldProps = {
  expanded: boolean
  label: string
  name: string
  onToggle: () => void
}

export interface ListProps {
  readonly t: ShellTranslate
  readonly renderFactorySlot?: (
    name: 'conversation.session.panel.fold',
    props: FoldProps,
    options: { fallback: ReactNode },
  ) => ReactNode
}

export type ReportCount = (count: number) => () => void

// Native collapse keeps the body mounted. Publish its exact visible model to the read-only
// header, including when a refresh, policy change or cross-view forget removes the last row.
export function usePanelCount(report: ReportCount | undefined, count: number): void {
  useLayoutEffect(() => report?.(count), [report, count])
}

export function PanelList<T>({ items, label, children, t, renderFactorySlot }: ListProps & {
  readonly items: readonly T[]
  readonly label: string
  readonly children: (item: T, index: number) => ReactNode
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const hidden = items.length - 5
  if (!items.length) return null
  if (hidden <= 0) return items.map(children)

  const text = expanded ? t('wing.section.showLess') : t('wing.section.showMore', { count: hidden })
  const fold = { expanded, label: text, name: `${text} · ${label}`, onToggle: () => setExpanded(value => !value) }
  const fallback = (
    <div data-session-panel-row="fold">
      <button type="button" data-row-part="body" aria-expanded={expanded} aria-label={fold.name} onClick={fold.onToggle}>
        <span data-row-part="icon" aria-hidden="true">{expanded ? <ChevronUp /> : <ChevronDown />}</span>
        <span data-row-part="content">{text}</span>
      </button>
    </div>
  )
  return (
    <>
      {(expanded ? items : items.slice(0, 5)).map(children)}
      {renderFactorySlot?.('conversation.session.panel.fold', fold, { fallback }) ?? fallback}
    </>
  )
}

export function PanelRow({ icon, title, text, detail, trailing, onOpen, buttonData }: {
  readonly buttonData?: Readonly<Record<`data-${string}`, string>>
  readonly icon: ReactNode
  readonly title: string
  readonly text: string
  readonly detail?: string
  readonly trailing?: ReactNode
  readonly onOpen?: () => void
}): ReactNode {
  const content = <span data-row-part="content">{text}</span>
  const body = (
    <>
      <span data-row-part="icon" aria-hidden="true">{icon}</span>
      {detail ? (
        <span data-row-part="lines">
          {content}
          <span data-row-part="detail">{detail}</span>
        </span>
      ) : content}
      {trailing && <span className={styles.meta}>{trailing}</span>}
    </>
  )
  return (
    <div data-session-panel-row="" title={title}>
      {onOpen
        ? <button type="button" data-row-part="body" {...buttonData} onClick={onOpen}>{body}</button>
        : <div data-row-part="body">{body}</div>}
    </div>
  )
}

export function ArtifactRows({ items, onOpen, ...list }: ListProps & {
  readonly items: readonly WingArtifactItem[]
  readonly onOpen?: (item: WingArtifactItem) => void
}): ReactNode {
  return (
    <PanelList {...list} items={items} label={list.t('wing.section.artifacts')}>
      {item => (
        <div key={item.id} data-wing-artifact-id={item.id}>
          <PanelRow
            icon={<PanelsTopLeft />}
            text={item.title}
            title={`${item.title} · ${list.t('wing.section.artifactsOpen')}`}
            trailing={[
              formatWingArtifactBadge(item.kind, item.lang),
              item.revisionCount && item.revisionCount > 1
                ? list.t('artifact.card.versionBadge', { version: item.revisionCount }) : '',
            ].filter(Boolean).join(' · ')}
            onOpen={onOpen && (() => onOpen(item))}
          />
        </div>
      )}
    </PanelList>
  )
}

export function FileRows({ items, onOpen, failedCount = 0, onRetryFailed, ...list }: ListProps & {
  readonly items: readonly WingChangedFileItem[]
  readonly onOpen?: (item: WingChangedFileItem) => void
  readonly failedCount?: number
  readonly onRetryFailed?: () => void
}): ReactNode {
  const displayCounts = new Map<string, number>()
  for (const item of items) {
    const label = item.display ?? item.path
    displayCounts.set(label, (displayCounts.get(label) ?? 0) + 1)
  }

  return (
    <>
      <PanelList {...list} items={items} label={list.t('wing.section.files')}>
        {item => {
          const diff = item.sourceKind !== 'presented' && item.sourceKind !== 'produced' &&
            item.turn !== undefined && item.seq !== undefined
          const action = list.t(diff ? 'wing.section.filesOpenDiff' : 'wing.section.mediaOpen')
          const displayLabel = item.display ?? item.path
          const duplicateDisplay = (displayCounts.get(displayLabel) ?? 0) > 1
          const detail = duplicateDisplay && item.cwd
            ? (item.directory ? `${item.cwd} · ${item.directory}` : item.cwd)
            : (item.directory ?? item.cwd)
          const rowKey = item.identityKey ?? (item.cwd ? `${item.cwd}::${item.path}` : item.path)
          const titlePath = item.cwd && duplicateDisplay ? `${item.cwd}/${displayLabel}` : displayLabel
          return (
            <div
              key={rowKey}
              data-wing-file-path={item.path}
              data-wing-file-cwd={item.cwd}
            >
              <PanelRow
                icon={<FileCode className={styles[item.status]} />}
                text={item.basename}
                title={`${titlePath} · ${action}`}
                detail={detail}
                trailing={(item.added > 0 || item.deleted > 0) && (
                  <>
                    {item.added > 0 && <span className={styles.added}>+{item.added}</span>}
                    {item.deleted > 0 && <span className={styles.deleted}>-{item.deleted}</span>}
                  </>
                )}
                onOpen={onOpen && (() => onOpen(item))}
              />
            </div>
          )
        }}
      </PanelList>
      {failedCount > 0 && onRetryFailed && (
        <div data-session-panel-row="retry" data-wing-files-retry-count={failedCount}>
          <button
            type="button"
            data-row-part="body"
            data-wing-files-retry="true"
            onClick={onRetryFailed}
          >
            <span data-row-part="content" className={styles.quiet}>
              {list.t('chat.error.retry')}
            </span>
          </button>
        </div>
      )}
    </>
  )
}

type LoadImage = (imageRef: NonNullable<WingMediaAttachmentItem['imageRef']>) => Promise<string | undefined>

// Only mounted rows resolve durable references. Folded screenshots do not start reads,
// and DSH owns the shared object URLs, including their release with the session binding.
function MediaIcon({ item, loadImage }: { item: WingMediaAttachmentItem; loadImage?: LoadImage }) {
  const { thumbnailUrl, imageRef, mediaKind } = item
  const [resolved, setResolved] = useState<string>()
  useEffect(() => {
    if (thumbnailUrl || !imageRef || !loadImage) return
    let current = true
    void loadImage(imageRef).then(url => { if (current) setResolved(url) }, () => {
      // Keep the image glyph when the attachment is no longer available.
    })
    return () => { current = false }
  }, [imageRef, thumbnailUrl, loadImage])
  const url = thumbnailUrl ?? resolved
  if (url) return <img className={styles.thumb} alt="" src={url} loading="lazy" />
  const Icon = mediaKind === 'image' ? Image : mediaKind === 'code' ? FileCode : File
  return <Icon />
}

export function MediaRows({ items, screenshots, onOpen, loadImage, ...list }: ListProps & {
  readonly items: readonly WingMediaAttachmentItem[]
  readonly screenshots: readonly WingMediaAttachmentItem[]
  readonly loadImage?: LoadImage
  readonly onOpen?: (path: string) => void
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const render = (item: WingMediaAttachmentItem, index: number): ReactNode => {
    const path = item.path
    const name = item.name || list.t('wing.section.mediaScreenshot', { count: index + 1 })
    return (
      <div key={item.id} data-wing-media-id={item.id} data-wing-media-kind={item.mediaKind}>
        <PanelRow
          icon={<MediaIcon item={item} loadImage={loadImage} />}
          text={name}
          title={path ? `${path} · ${list.t('wing.section.mediaOpen')}` : name}
          detail={item.language ?? item.mimeType}
          trailing={formatByteSize(item.sizeBytes)}
          onOpen={path && onOpen ? () => onOpen(path) : undefined}
        />
      </div>
    )
  }
  const label = list.t('wing.section.media')
  return (
    <>
      <PanelList {...list} items={items} label={label}>{render}</PanelList>
      {screenshots.length > 0 && (
        <>
          <div data-session-panel-row="fold" data-wing-media-screenshots-note="true">
            <button type="button" data-row-part="body" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <span data-row-part="icon" aria-hidden="true">{expanded ? <ChevronUp /> : <ChevronDown />}</span>
              <span data-row-part="content" className={styles.quiet}>
                {expanded ? list.t('wing.section.showLess') : list.t('wing.section.mediaScreenshotsHidden', { count: screenshots.length })}
              </span>
            </button>
          </div>
          {expanded && <PanelList {...list} items={screenshots} label={label}>{render}</PanelList>}
        </>
      )}
    </>
  )
}

export function SkillRows({ items, ...list }: ListProps & { readonly items: readonly WingSkillItem[] }): ReactNode {
  return (
    <PanelList {...list} items={items} label={list.t('wing.section.skills')}>
      {item => (
        <div key={item.id} data-wing-skill-name={item.name} data-wing-skill-source={item.source}>
          <PanelRow
            icon={<Puzzle />}
            title={[item.name, item.description].filter(Boolean).join(' · ')}
            text={item.name}
            detail={item.description}
          />
        </div>
      )}
    </PanelList>
  )
}
