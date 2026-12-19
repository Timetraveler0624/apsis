import { createElement, memo, useCallback, useSyncExternalStore, type ComponentType, type ReactElement } from 'react'
import type { ShellTranslate } from '../i18n.js'
import { ApsisToolFallbackIcon } from './ApsisRightbarIcons.js'
import styles from './ApsisRightbarGuide.module.css'

export interface RightbarGuideEntryItem {
  readonly id: string
  readonly kind: string
  readonly providerId?: string
  readonly order: number
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: ComponentType<{ readonly size?: number | string; readonly className?: string }>
}

export interface RightbarGuideRegistryView {
  guide?(): readonly RightbarGuideEntryItem[]
  subscribe?(listener: () => void): () => void
}

export interface ApsisRightbarGuideProps {
  readonly registry?: RightbarGuideRegistryView
  readonly onOpenKind: (kind: string) => void
  readonly t: ShellTranslate
}

const EMPTY_GUIDE_ITEMS: readonly RightbarGuideEntryItem[] = Object.freeze([])

function readGuideSnapshot(registry?: RightbarGuideRegistryView): readonly RightbarGuideEntryItem[] {
  if (!registry || typeof registry.guide !== 'function') return EMPTY_GUIDE_ITEMS
  try {
    const list = registry.guide()
    return Array.isArray(list) ? list : EMPTY_GUIDE_ITEMS
  } catch {
    return EMPTY_GUIDE_ITEMS
  }
}

function safeCallText(fn?: () => string): string {
  if (typeof fn !== 'function') return ''
  try {
    return fn() ?? ''
  } catch {
    return ''
  }
}

export const ApsisRightbarGuide = memo(function ApsisRightbarGuide({
  registry,
  onOpenKind,
  t,
}: ApsisRightbarGuideProps): ReactElement {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!registry || typeof registry.subscribe !== 'function') {
        return () => {}
      }
      return registry.subscribe(listener)
    },
    [registry],
  )
  const getSnapshot = useCallback(() => readGuideSnapshot(registry), [registry])
  const entries = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return (
    <div
      className={styles.root}
      data-apsis-rightbar-guide="true"
      data-sidebar-right-guide=""
    >
      <div className={styles.header}>
        <h3 className={styles.title}>{t('wing.guide.heading')}</h3>
        <p className={styles.subtitle}>{t('wing.guide.subtitle')}</p>
      </div>

      {entries.length === 0 ? (
        <p className={styles.empty}>{t('wing.guide.empty')}</p>
      ) : (
        <div className={styles.list} role="list">
          {entries.map(entry => {
            const title = safeCallText(entry.title) || entry.kind
            const desc = safeCallText(entry.description)
            const IconComp = entry.icon ?? ApsisToolFallbackIcon
            const key = `${entry.providerId ?? entry.kind}:${entry.id}`
            return (
              <button
                key={key}
                type="button"
                role="listitem"
                className={styles.card}
                data-apsis-guide-entry={entry.kind}
                data-sidebar-right-guide-entry={entry.kind}
                onClick={() => onOpenKind(entry.kind)}
              >
                <span className={styles.iconBox}>
                  {createElement(IconComp, { size: 16 })}
                </span>
                <span className={styles.textGroup}>
                  <span className={styles.cardTitle}>{title}</span>
                  {desc ? <span className={styles.cardDesc}>{desc}</span> : null}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
