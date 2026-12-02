import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsSectionHeader,
  SettingsSegment,
} from '../../settings/components/SettingsControls.js'
import type {
  ApsisGrowthProposalSummaryLike,
  ApsisMemoryPageAdapter,
  ApsisPersonaVersionBackupSummaryLike,
} from '../types.js'
import css from './GrowthProposalsTab.module.css'
import {
  formatErrorMessage,
  formatMemoryTimestamp,
  MemoryConfirmModal,
  MemoryTextarea,
  useMemoryPageState,
} from './MemoryPageShared.js'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

type ProposalStatusFilter = 'all' | 'pending' | 'accepted' | 'rejected'

export interface GrowthProposalsTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
}

function statusBadgeTone(status: string | undefined): 'neutral' | 'success' | 'danger' {
  if (status === 'accepted') return 'success'
  if (status === 'rejected') return 'danger'
  return 'neutral'
}

export function GrowthProposalsTab({ adapter, agentId, t }: GrowthProposalsTabProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { memoryAvailable, memoryEnabled, memorySnapshot } = state
  const revision = memorySnapshot?.revision ?? 0

  const [statusFilter, setStatusFilter] = useState<ProposalStatusFilter>('all')
  const [proposals, setProposals] = useState<readonly ApsisGrowthProposalSummaryLike[]>([])
  const [proposalsLoading, setProposalsLoading] = useState(false)
  const [proposalsError, setProposalsError] = useState<string | null>(null)

  const [versions, setVersions] = useState<readonly ApsisPersonaVersionBackupSummaryLike[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [versionsError, setVersionsError] = useState<string | null>(null)

  // New draft state
  const [draftOpen, setDraftOpen] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftTargetPath, setDraftTargetPath] = useState('')
  const [draftSummary, setDraftSummary] = useState('')
  const [draftContent, setDraftContent] = useState('')
  const [draftBusy, setDraftBusy] = useState(false)
  const [draftError, setDraftError] = useState<string | null>(null)

  // Per-proposal review feedback drafts & action status
  const [feedbackDrafts, setFeedbackDrafts] = useState<Readonly<Record<string, string>>>({})
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<'evaluate' | 'accept' | 'reject' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  // Rollback modal
  const [rollbackTarget, setRollbackTarget] =
    useState<ApsisPersonaVersionBackupSummaryLike | null>(null)
  const [rollbackBusy, setRollbackBusy] = useState(false)
  const [rollbackError, setRollbackError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const activeAgentRef = useRef(agentId)
  activeAgentRef.current = agentId
  const proposalsReqRef = useRef(0)
  const versionsReqRef = useRef(0)
  const actionSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const draftTitleId = useId()
  const draftTargetId = useId()
  const draftSummaryId = useId()
  const draftContentId = useId()

  // Reset transient state & invalidate in-flight async work when switching agents
  useEffect(() => {
    proposalsReqRef.current += 1
    versionsReqRef.current += 1
    actionSeqRef.current += 1
    setDraftOpen(false)
    setDraftBusy(false)
    setDraftError(null)
    setFeedbackDrafts({})
    setBusyProposalId(null)
    setBusyAction(null)
    setActionError(null)
    setRollbackTarget(null)
    setRollbackBusy(false)
    setRollbackError(null)
    setProposalsLoading(false)
    setVersionsLoading(false)
  }, [agentId])

  const loadProposals = useCallback(async () => {
    if (!memoryAvailable) return
    const reqId = ++proposalsReqRef.current
    const targetAgent = agentId
    setProposalsLoading(true)
    setProposalsError(null)
    try {
      const list = await adapter.memory.listGrowthProposals({
        agentId: targetAgent,
        status: statusFilter,
      })
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== proposalsReqRef.current
      ) {
        return
      }
      setProposals(list)
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== proposalsReqRef.current
      ) {
        return
      }
      setProposalsError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        reqId === proposalsReqRef.current
      ) {
        setProposalsLoading(false)
      }
    }
  }, [adapter, agentId, memoryAvailable, statusFilter])

  const loadVersions = useCallback(async () => {
    if (!memoryAvailable) return
    const reqId = ++versionsReqRef.current
    const targetAgent = agentId
    setVersionsLoading(true)
    setVersionsError(null)
    try {
      const list = await adapter.memory.listGrowthPersonaVersions(targetAgent)
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== versionsReqRef.current
      ) {
        return
      }
      setVersions(list)
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        reqId !== versionsReqRef.current
      ) {
        return
      }
      setVersionsError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        reqId === versionsReqRef.current
      ) {
        setVersionsLoading(false)
      }
    }
  }, [adapter, agentId, memoryAvailable])

  useEffect(() => {
    void loadProposals()
  }, [loadProposals, revision])

  useEffect(() => {
    void loadVersions()
  }, [loadVersions, revision])

  const handleSubmitDraft = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!memoryEnabled || draftBusy) return
    const title = draftTitle.trim()
    const proposedContent = draftContent.trim()
    if (!title || !proposedContent) return

    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setDraftBusy(true)
    setDraftError(null)
    try {
      await adapter.memory.proposeGrowthDraft({
        agentId: targetAgent,
        title,
        ...(draftSummary.trim() ? { summary: draftSummary.trim() } : {}),
        proposedContent,
        ...(draftTargetPath.trim() ? { targetRelPath: draftTargetPath.trim() } : {}),
      })
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setDraftTitle('')
      setDraftTargetPath('')
      setDraftSummary('')
      setDraftContent('')
      setDraftOpen(false)
      await loadProposals()
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setDraftError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setDraftBusy(false)
      }
    }
  }

  const handleEvaluate = async (proposalId: string): Promise<void> => {
    if (!memoryEnabled || busyProposalId) return
    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setBusyProposalId(proposalId)
    setBusyAction('evaluate')
    setActionError(null)
    try {
      await adapter.memory.evaluateGrowthProposal(proposalId, targetAgent)
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      await loadProposals()
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setActionError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setBusyProposalId(null)
        setBusyAction(null)
      }
    }
  }

  const handleReview = async (
    proposalId: string,
    decision: 'accept' | 'reject',
  ): Promise<void> => {
    if (!memoryEnabled || busyProposalId) return
    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setBusyProposalId(proposalId)
    setBusyAction(decision)
    setActionError(null)
    const feedback = feedbackDrafts[proposalId]?.trim()
    try {
      await adapter.memory.reviewGrowthProposal(proposalId, {
        agentId: targetAgent,
        decision,
        ...(feedback ? { feedback } : {}),
      })
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setFeedbackDrafts(prev => {
        const next = { ...prev }
        delete next[proposalId]
        return next
      })
      await Promise.all([loadProposals(), loadVersions()])
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setActionError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setBusyProposalId(null)
        setBusyAction(null)
      }
    }
  }

  const handleConfirmRollback = async (): Promise<void> => {
    if (!rollbackTarget || rollbackBusy) return
    const targetAgent = agentId
    const actionSeq = ++actionSeqRef.current
    setRollbackBusy(true)
    setRollbackError(null)
    try {
      await adapter.memory.rollbackGrowthPersonaVersion(rollbackTarget.versionId, targetAgent)
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setRollbackTarget(null)
      await loadVersions()
    } catch (err) {
      if (
        !mountedRef.current ||
        activeAgentRef.current !== targetAgent ||
        actionSeq !== actionSeqRef.current
      ) {
        return
      }
      setRollbackError(formatErrorMessage(err))
    } finally {
      if (
        mountedRef.current &&
        activeAgentRef.current === targetAgent &&
        actionSeq === actionSeqRef.current
      ) {
        setRollbackBusy(false)
      }
    }
  }

  if (!memoryAvailable) {
    return <SettingsEmptyState message={t('memoryPage.unavailable.memory')} />
  }

  return (
    <div className={css.root} data-testid="growth-proposals-tab">
      <SettingsSectionHeader
        title={t('memoryPage.growth.title')}
        subtitle={t('memoryPage.growth.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="default"
            disabled={!memoryEnabled}
            onClick={() => {
              setDraftOpen(prev => !prev)
              setDraftError(null)
            }}
            data-testid="growth-new-draft-btn"
          >
            {t('memoryPage.growth.action.proposeDraft')}
          </SettingsButton>
        }
      />

      <div className={css.filterBar}>
        <SettingsSegment<ProposalStatusFilter>
          compact
          value={statusFilter}
          ariaLabel={t('memoryPage.growth.title')}
          options={[
            { value: 'all', label: t('memoryPage.growth.filter.all') },
            { value: 'pending', label: t('memoryPage.growth.filter.pending') },
            { value: 'accepted', label: t('memoryPage.growth.filter.accepted') },
            { value: 'rejected', label: t('memoryPage.growth.filter.rejected') },
          ]}
          onChange={next => setStatusFilter(next)}
        />
        <SettingsButton
          size="sm"
          variant="ghost"
          disabled={proposalsLoading}
          onClick={() => void Promise.all([loadProposals(), loadVersions()])}
        >
          {t('memoryPage.common.refresh')}
        </SettingsButton>
      </div>

      {actionError && <SettingsBanner tone="danger">{actionError}</SettingsBanner>}

      {proposalsError && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton size="sm" variant="default" onClick={() => void loadProposals()}>
              {t('memoryPage.common.retry')}
            </SettingsButton>
          }
        >
          {proposalsError}
        </SettingsBanner>
      )}

      {/* Create Draft Inline Card */}
      {draftOpen && (
        <SettingsCard title={t('memoryPage.growth.draft.title')} data-testid="growth-draft-form">
          <form className={css.draftForm} onSubmit={event => void handleSubmitDraft(event)}>
            <div className={css.draftGrid}>
              <div className={css.field}>
                <label htmlFor={draftTitleId} className={css.fieldLabel}>
                  {t('memoryPage.growth.draft.titleLabel')}
                </label>
                <SettingsInput
                  id={draftTitleId}
                  disabled={draftBusy || !memoryEnabled}
                  value={draftTitle}
                  placeholder={t('memoryPage.growth.draft.titlePlaceholder')}
                  onChange={event => setDraftTitle(event.target.value)}
                />
              </div>

              <div className={css.field}>
                <label htmlFor={draftTargetId} className={css.fieldLabel}>
                  {t('memoryPage.growth.draft.targetLabel')}
                </label>
                <SettingsInput
                  id={draftTargetId}
                  mono
                  disabled={draftBusy || !memoryEnabled}
                  value={draftTargetPath}
                  onChange={event => setDraftTargetPath(event.target.value)}
                />
              </div>
            </div>

            <div className={css.field}>
              <label htmlFor={draftSummaryId} className={css.fieldLabel}>
                {t('memoryPage.growth.draft.summaryLabel')}
              </label>
              <SettingsInput
                id={draftSummaryId}
                disabled={draftBusy || !memoryEnabled}
                value={draftSummary}
                placeholder={t('memoryPage.growth.draft.summaryPlaceholder')}
                onChange={event => setDraftSummary(event.target.value)}
              />
            </div>

            <div className={css.field}>
              <label htmlFor={draftContentId} className={css.fieldLabel}>
                {t('memoryPage.growth.draft.contentLabel')}
              </label>
              <MemoryTextarea
                id={draftContentId}
                rows={4}
                mono
                disabled={draftBusy || !memoryEnabled}
                value={draftContent}
                placeholder={t('memoryPage.growth.draft.contentPlaceholder')}
                onChange={event => setDraftContent(event.target.value)}
              />
            </div>

            {draftError && <SettingsBanner tone="danger">{draftError}</SettingsBanner>}

            <div className={css.formActions}>
              <SettingsButton
                size="sm"
                variant="ghost"
                disabled={draftBusy}
                onClick={() => {
                  setDraftOpen(false)
                  setDraftError(null)
                }}
              >
                {t('memoryPage.common.cancel')}
              </SettingsButton>
              <SettingsButton
                type="submit"
                size="sm"
                variant="primary"
                disabled={
                  draftBusy || !memoryEnabled || !draftTitle.trim() || !draftContent.trim()
                }
                data-testid="growth-draft-submit-btn"
              >
                {draftBusy ? t('memoryPage.common.saving') : t('memoryPage.growth.draft.submit')}
              </SettingsButton>
            </div>
          </form>
        </SettingsCard>
      )}

      {/* Proposals List */}
      {proposalsLoading && proposals.length === 0 ? (
        <SettingsEmptyState message={t('memoryPage.common.loading')} />
      ) : proposals.length === 0 ? (
        <SettingsEmptyState message={t('memoryPage.growth.empty')} />
      ) : (
        <div className={css.proposalList}>
          {proposals.map((proposal, index) => {
            const proposalId = proposal.id ?? `proposal-${String(index)}`
            const isPending = proposal.status === 'pending'
            const isBusy = busyProposalId === proposalId
            const statusLabel =
              proposal.status === 'accepted'
                ? t('memoryPage.growth.status.accepted')
                : proposal.status === 'rejected'
                  ? t('memoryPage.growth.status.rejected')
                  : t('memoryPage.growth.status.pending')
            const directionLabel =
              proposal.direction === 'user_to_agent'
                ? t('memoryPage.growth.direction.userToAgent')
                : t('memoryPage.growth.direction.agentToUser')
            const targetPath = proposal.resolvedTargetFilePath || proposal.targetRelPath
            const timestamp = formatMemoryTimestamp(proposal.updatedAt ?? proposal.createdAt)
            const feedbackDraft = feedbackDrafts[proposalId] ?? ''

            return (
              <article
                key={proposalId}
                className={cx(css.proposalCard, isPending && css.proposalCardPending)}
                data-testid={`growth-proposal-${proposalId}`}
              >
                <div className={css.proposalHeader}>
                  <div className={css.proposalTitleGroup}>
                    <h3 className={css.proposalTitle}>{proposal.title || proposalId}</h3>
                    {proposal.summary && (
                      <p className={css.proposalSummary}>{proposal.summary}</p>
                    )}
                  </div>
                  <div className={css.badgeRow}>
                    <SettingsBadge tone="neutral">{directionLabel}</SettingsBadge>
                    <SettingsBadge tone={statusBadgeTone(proposal.status)} dot>
                      {statusLabel}
                    </SettingsBadge>
                  </div>
                </div>

                {/* Dual-Approval Indicators */}
                <div className={css.badgeRow}>
                  <SettingsBadge tone={proposal.userApproved ? 'success' : 'neutral'} dot>
                    {proposal.userApproved
                      ? t('memoryPage.growth.approval.userApproved')
                      : t('memoryPage.growth.approval.userPending')}
                  </SettingsBadge>
                  <SettingsBadge
                    tone={
                      proposal.agentApproved === true
                        ? 'success'
                        : proposal.agentApproved === false
                          ? 'danger'
                          : 'neutral'
                    }
                    dot
                  >
                    {proposal.agentApproved === true
                      ? t('memoryPage.growth.approval.agentApproved')
                      : proposal.agentApproved === false
                        ? t('memoryPage.growth.approval.agentRejected')
                        : t('memoryPage.growth.approval.agentPending')}
                  </SettingsBadge>
                </div>

                {/* Metadata: Target Path, Evidence, Timestamp */}
                {(targetPath || (proposal.evidenceSrc && proposal.evidenceSrc.length > 0) || timestamp) && (
                  <div className={css.metaRow}>
                    {targetPath && (
                      <span className={css.metaItem}>
                        <span>{t('memoryPage.growth.targetPathLabel')}</span>
                        <code className={css.monoPath}>{targetPath}</code>
                      </span>
                    )}
                    {proposal.evidenceSrc && proposal.evidenceSrc.length > 0 && (
                      <span className={css.metaItem}>
                        <span>{t('memoryPage.growth.evidenceLabel')}</span>
                        {proposal.evidenceSrc.map(src => (
                          <code key={src} className={css.monoPath}>
                            {src}
                          </code>
                        ))}
                      </span>
                    )}
                    {timestamp && <span>{timestamp}</span>}
                  </div>
                )}

                {/* Expandable Proposed Content */}
                {proposal.proposedContent && (
                  <SettingsDisclosure
                    label={t('memoryPage.growth.proposedContentLabel')}
                    defaultOpen={isPending}
                  >
                    <pre className={css.proposedPre}>{proposal.proposedContent}</pre>
                  </SettingsDisclosure>
                )}

                {/* Agent Feedback */}
                {proposal.agentFeedback && (
                  <div className={css.feedbackBlock}>
                    <span className={css.feedbackLabel}>
                      {t('memoryPage.growth.agentFeedbackLabel')}
                    </span>
                    <p className={css.feedbackText}>{proposal.agentFeedback}</p>
                  </div>
                )}

                {/* Review Controls for Pending Proposals */}
                {isPending && proposal.id && (() => {
                  const waitingForAgent = Boolean(proposal.userApproved && !proposal.agentApproved)
                  return (
                    <>
                      {waitingForAgent && (
                        <span
                          className={css.waitingHint}
                          data-testid={`growth-waiting-hint-${proposalId}`}
                        >
                          {t('memoryPage.growth.waitingForAgentHint')}
                        </span>
                      )}
                      <div className={css.reviewBar}>
                        <div className={css.reviewInputWrap}>
                          <SettingsInput
                            disabled={isBusy || !memoryEnabled}
                            value={feedbackDraft}
                            placeholder={t('memoryPage.growth.feedbackPlaceholder')}
                            aria-label={t('memoryPage.growth.feedbackPlaceholder')}
                            onChange={event => {
                              const nextVal = event.target.value
                              setFeedbackDrafts(prev => ({ ...prev, [proposalId]: nextVal }))
                            }}
                          />
                        </div>
                        <div className={css.reviewActions}>
                          {!proposal.agentApproved && (
                            <SettingsButton
                              size="sm"
                              variant={waitingForAgent ? 'primary' : 'default'}
                              disabled={isBusy || !memoryEnabled}
                              onClick={() => void handleEvaluate(proposal.id!)}
                              data-testid={`growth-evaluate-${proposalId}`}
                            >
                              {isBusy && busyAction === 'evaluate'
                                ? t('memoryPage.growth.action.evaluating')
                                : t('memoryPage.growth.action.evaluate')}
                            </SettingsButton>
                          )}
                          <SettingsButton
                            size="sm"
                            variant="default"
                            disabled={isBusy || !memoryEnabled}
                            onClick={() => void handleReview(proposal.id!, 'reject')}
                            data-testid={`growth-reject-${proposalId}`}
                          >
                            {t('memoryPage.growth.action.reject')}
                          </SettingsButton>
                          <SettingsButton
                            size="sm"
                            variant={!proposal.userApproved ? 'primary' : 'default'}
                            disabled={isBusy || !memoryEnabled || waitingForAgent}
                            title={
                              waitingForAgent
                                ? t('memoryPage.growth.waitingForAgentHint')
                                : undefined
                            }
                            onClick={() => void handleReview(proposal.id!, 'accept')}
                            data-testid={`growth-accept-${proposalId}`}
                          >
                            {t('memoryPage.growth.action.accept')}
                          </SettingsButton>
                        </div>
                      </div>
                    </>
                  )
                })()}
              </article>
            )
          })}
        </div>
      )}

      {/* Persona Growth Backups Collapsible Section */}
      <SettingsCard data-testid="growth-versions-card">
        <SettingsDisclosure
          className={css.versionsDisclosure}
          label={
            versions.length > 0
              ? `${t('memoryPage.growth.versions.title')} (${String(versions.length)})`
              : t('memoryPage.growth.versions.title')
          }
        >
          {versionsError && <SettingsBanner tone="danger">{versionsError}</SettingsBanner>}

          {versionsLoading && versions.length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.common.loading')} />
          ) : versions.length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.growth.versions.empty')} />
          ) : (
            <div className={css.versionsList}>
              {versions.map(ver => (
                <div key={ver.versionId} className={css.versionRow}>
                  <div className={css.versionInfo}>
                    <div className={css.versionTop}>
                      <span className={css.versionId}>{ver.versionId}</span>
                      <span className={css.versionDate}>
                        {formatMemoryTimestamp(ver.createdAt)}
                      </span>
                    </div>
                    <span className={css.versionPath}>{ver.targetRelPath}</span>
                  </div>
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={rollbackBusy}
                    onClick={() => {
                      setRollbackTarget(ver)
                      setRollbackError(null)
                    }}
                    data-testid={`growth-rollback-${ver.versionId}`}
                  >
                    {t('memoryPage.growth.versions.rollback')}
                  </SettingsButton>
                </div>
              ))}
            </div>
          )}
        </SettingsDisclosure>
      </SettingsCard>

      {/* Rollback Confirmation Modal */}
      <MemoryConfirmModal
        open={rollbackTarget !== null}
        title={t('memoryPage.growth.versions.rollback')}
        description={
          rollbackTarget
            ? t('memoryPage.growth.versions.confirmRollback', {
                versionId: rollbackTarget.versionId,
              })
            : ''
        }
        confirmLabel={t('memoryPage.growth.versions.rollback')}
        busyLabel={t('memoryPage.growth.versions.rollingBack')}
        cancelLabel={t('memoryPage.common.cancel')}
        confirmVariant="danger"
        busy={rollbackBusy}
        error={rollbackError}
        onConfirm={() => void handleConfirmRollback()}
        onCancel={() => {
          setRollbackTarget(null)
          setRollbackError(null)
        }}
        data-testid="growth-rollback-modal"
      />
    </div>
  )
}
