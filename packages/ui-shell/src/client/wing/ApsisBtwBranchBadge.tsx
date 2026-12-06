import { memo, useMemo, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  getBtwBranchesForParent,
  openBtwCard,
  useApsisStore,
  type ApsisBtwBranchViewLike,
  type ApsisBtwClientLike,
} from '../chat/apsis-stores.js'
import styles from './ApsisBtwBranchBadge.module.css'

export interface ApsisBtwBranchBadgeProps {
  readonly parentSessionId: string
  readonly branches: readonly ApsisBtwBranchViewLike[]
  readonly onOpenBranch?: (branchSessionId: string) => void
  readonly t?: ShellTranslate
}

/**
 * Compact right-wing entry badge/list rendered inside `ApsisConversationWing`'s
 * reserved `sideQuestionSlot` (`data-apsis-wing-btw-slot="true"`).
 */
export const ApsisBtwBranchBadge = memo(function ApsisBtwBranchBadge({
  parentSessionId,
  branches,
  onOpenBranch,
  t: providedT,
}: ApsisBtwBranchBadgeProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  if (branches.length === 0) return null

  return (
    <div
      className={styles.root}
      data-apsis-btw-wing-entry="true"
      data-parent-session-id={parentSessionId}
    >
      <div className={styles.header}>
        <span className={styles.title}>{t('btw.wing.sectionTitle')}</span>
        <span className={styles.count}>{branches.length}</span>
      </div>
      <div className={styles.list}>
        {branches.map(branch => {
          const title = branch.title?.trim() || branch.firstQuestion?.trim() || t('btw.card.title')
          const preview = branch.lastAssistantPreview?.trim() || branch.firstQuestion?.trim()
          const memLabel =
            branch.memoryMode === 'incognito'
              ? t('btw.card.memoryIncognito')
              : t('btw.card.memoryReadonly')
          return (
            <button
              key={branch.sessionId}
              type="button"
              className={styles.item}
              data-apsis-btw-wing-branch={branch.sessionId}
              onClick={() => {
                if (onOpenBranch) {
                  onOpenBranch(branch.sessionId)
                } else {
                  openBtwCard(parentSessionId, branch.sessionId)
                }
              }}
            >
              <div className={styles.itemTop}>
                <span className={styles.itemLead}>
                  <span
                    className={branch.running ? `${styles.dot} ${styles.dotRunning}` : styles.dot}
                    aria-hidden="true"
                  />
                  <span className={styles.itemTitle}>{title}</span>
                </span>
                <span className={styles.itemBadge}>{memLabel}</span>
              </div>
              {preview && preview !== title && <p className={styles.itemPreview}>{preview}</p>}
            </button>
          )
        })}
      </div>
    </div>
  )
})

export function ConnectedWingBtwBranchBadge({
  parentSessionId,
  btwClient,
  t,
}: {
  readonly parentSessionId: string
  readonly btwClient: ApsisBtwClientLike | undefined
  readonly t?: ShellTranslate
}): ReactNode {
  const snapshot = useApsisStore(btwClient?.store)
  const branches = useMemo(
    () => getBtwBranchesForParent(snapshot, parentSessionId),
    [snapshot, parentSessionId],
  )
  return (
    <ApsisBtwBranchBadge
      parentSessionId={parentSessionId}
      branches={branches}
      onOpenBranch={branchId => openBtwCard(parentSessionId, branchId)}
      t={t}
    />
  )
}
