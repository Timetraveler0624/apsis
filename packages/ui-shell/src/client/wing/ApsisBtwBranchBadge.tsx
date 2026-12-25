import { memo, useMemo, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  getBtwBranchesForParent,
  openBtwCard,
  useApsisStore,
  type ApsisBtwBranchViewLike,
  type ApsisBtwClientLike,
} from '../chat/apsis-stores.js'
import { PanelList, PanelRow, usePanelCount, type ListProps, type ReportCount } from './SessionPanelRows.js'
import styles from './SessionPanel.module.css'

export interface ApsisBtwBranchBadgeProps {
  readonly parentSessionId: string
  readonly branches: readonly ApsisBtwBranchViewLike[]
  readonly onOpenBranch?: (branchSessionId: string) => void
  readonly t?: ShellTranslate
  readonly renderFactorySlot?: ListProps['renderFactorySlot']
  readonly reportCount?: ReportCount
}

export const ApsisBtwBranchBadge = memo(function ApsisBtwBranchBadge({
  parentSessionId,
  branches,
  onOpenBranch,
  t: providedT,
  renderFactorySlot,
  reportCount,
}: ApsisBtwBranchBadgeProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  usePanelCount(reportCount, branches.length)
  if (branches.length === 0) return null
  return (
    <div data-apsis-btw-wing-entry="true" data-parent-session-id={parentSessionId}>
      <PanelList items={branches} t={t} renderFactorySlot={renderFactorySlot} label={t('btw.wing.sectionTitle')}>
        {branch => {
          const title = branch.title?.trim() || branch.firstQuestion?.trim() || t('btw.card.title')
          const preview = branch.lastAssistantPreview?.trim() || branch.firstQuestion?.trim()
          return (
            <PanelRow
              key={branch.sessionId}
              buttonData={{ 'data-apsis-btw-wing-branch': branch.sessionId }}
              icon={<span className={branch.running ? styles.running : styles.dot} />}
              text={title}
              title={`${title} · ${t('btw.wing.openCard')}`}
              detail={preview !== title ? preview : undefined}
              trailing={t(branch.memoryMode === 'incognito' ? 'btw.card.memoryIncognito' : 'btw.card.memoryReadonly')}
              onOpen={() => onOpenBranch ? onOpenBranch(branch.sessionId) : openBtwCard(parentSessionId, branch.sessionId)}
            />
          )
        }}
      </PanelList>
    </div>
  )
})

export function ConnectedWingBtwBranchBadge({
  parentSessionId,
  btwClient,
  dismissOverlay,
  ...rest
}: {
  readonly parentSessionId: string
  readonly dismissOverlay?: () => void
  readonly btwClient: ApsisBtwClientLike | undefined
  readonly t?: ShellTranslate
  readonly renderFactorySlot?: ListProps['renderFactorySlot']
  readonly reportCount?: ReportCount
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
      onOpenBranch={branchId => {
        openBtwCard(parentSessionId, branchId)
        dismissOverlay?.()
      }}
      {...rest}
    />
  )
}
