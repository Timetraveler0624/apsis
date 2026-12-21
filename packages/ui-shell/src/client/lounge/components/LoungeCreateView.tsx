import {
  useCallback,
  useId,
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { MemoryTextarea } from '../../memory-page/components/MemoryPageShared.js'
import {
  SettingsBanner,
  SettingsButton,
  SettingsInput,
  SettingsSegment,
  SettingsSelect,
  SettingsSlider,
} from '../../settings/components/SettingsControls.js'
import {
  LOUNGE_MAX_RELAY_HOPS,
  LOUNGE_MAX_TOPIC_LENGTH,
  LOUNGE_MIN_MEMBERS,
  LOUNGE_MIN_RELAY_HOPS,
  type ApsisUserPersonaRecordLike,
  type LoungeCreateInput,
  type LoungeMember,
  type LoungeMemoryMode,
  type LoungeRoutingMode,
} from '../types.js'
import {
  cx,
  HideHumanIdentityField,
  isDefaultHumanPlaceholder,
  LoungeAvatarBadge,
  LoungeHelpTip,
  routingModeDescKey,
  routingModeLabelKey,
  routingModeShortLabelKey,
  sanitizeSpeakerAccent,
} from './LoungeShared.js'
import css from './LoungeCreateView.module.css'

export interface LoungeCreateViewProps {
  readonly availableProfiles: readonly LoungeMember[]
  readonly defaultRoutingMode: LoungeRoutingMode
  readonly defaultMaxRelayHops: number
  readonly userPersonas?: readonly ApsisUserPersonaRecordLike[]
  readonly defaultUserPersonaId?: string | null
  readonly humanDisplayName?: string
  readonly submitting?: boolean
  readonly submitError?: string | null
  readonly canCancel?: boolean
  readonly hasTopCloseButton?: boolean
  readonly initialHideIdentityModalOpen?: boolean
  readonly onSubmit: (input: LoungeCreateInput) => Promise<void>
  readonly onCancel?: () => void
  readonly onOpenUserPersonas?: () => void
  readonly t: ShellTranslate
}

const ROUTING_MODES: readonly LoungeRoutingMode[] = [
  'mention_and_judge',
  'mention_only',
  'round_robin',
]

export function LoungeCreateView({
  availableProfiles,
  defaultRoutingMode,
  defaultMaxRelayHops,
  userPersonas = [],
  defaultUserPersonaId = null,
  humanDisplayName,
  submitting = false,
  submitError = null,
  canCancel = true,
  hasTopCloseButton = false,
  initialHideIdentityModalOpen = false,
  onSubmit,
  onCancel,
  onOpenUserPersonas,
  t,
}: LoungeCreateViewProps): ReactNode {
  const [title, setTitle] = useState('')
  const [topic, setTopic] = useState('')
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])
  const [routingMode, setRoutingMode] = useState<LoungeRoutingMode>(defaultRoutingMode)
  const [maxRelayHops, setMaxRelayHops] = useState<number>(defaultMaxRelayHops)
  const [memoryMode, setMemoryMode] = useState<LoungeMemoryMode>('readonly')
  const [userPersonaId, setUserPersonaId] = useState('')
  const [hideHumanIdentity, setHideHumanIdentity] = useState(false)
  const [moreOpen, setMoreOpen] = useState<boolean>(initialHideIdentityModalOpen)
  const [validationError, setValidationError] = useState<string | null>(null)

  const nameId = useId()
  const topicId = useId()
  const hopsId = useId()
  const userPersonaSelectId = useId()

  const notEnoughProfiles = availableProfiles.length < LOUNGE_MIN_MEMBERS
  const hasEnoughMembers = selectedIds.length >= LOUNGE_MIN_MEMBERS
  const canSubmit = !submitting && !notEnoughProfiles && hasEnoughMembers

  const defaultPersona = useMemo(
    () =>
      defaultUserPersonaId
        ? (userPersonas.find(persona => persona.personaId === defaultUserPersonaId) ?? null)
        : null,
    [defaultUserPersonaId, userPersonas],
  )
  const followGlobalLabel = defaultPersona
    ? t('lounge.userPersona.followGlobal', { name: defaultPersona.displayName })
    : t('lounge.userPersona.followGlobalFallback')
  const fallbackDisplayName = !isDefaultHumanPlaceholder(humanDisplayName)
    ? humanDisplayName!.trim()
    : t('lounge.stream.youLabel')

  const routingOptions = useMemo(
    () =>
      ROUTING_MODES.map(mode => ({
        value: mode,
        label: t(routingModeLabelKey(mode)),
      })),
    [t],
  )

  const memoryModeOptions = useMemo(
    () => [
      { value: 'readonly' as const, label: t('lounge.create.memoryMode.readonly') },
      { value: 'incognito' as const, label: t('lounge.create.memoryMode.incognito') },
    ],
    [t],
  )

  const moreSummary = useMemo(() => {
    const routingShort = t(routingModeShortLabelKey(routingMode))
    const hopsSummary = t('lounge.create.moreSummaryHops', { count: maxRelayHops })
    const memorySummary =
      memoryMode === 'incognito'
        ? t('lounge.header.memoryIncognito')
        : t('lounge.header.memoryReadonly')
    return `${routingShort} · ${hopsSummary} · ${memorySummary}`
  }, [routingMode, maxRelayHops, memoryMode, t])

  const toggleProfile = useCallback((agentId: string) => {
    setValidationError(null)
    setSelectedIds(prev =>
      prev.includes(agentId) ? prev.filter(id => id !== agentId) : [...prev, agentId],
    )
  }, [])

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (submitting || notEnoughProfiles) return
    if (selectedIds.length < LOUNGE_MIN_MEMBERS) {
      setValidationError(t('lounge.create.membersMinError'))
      return
    }
    setValidationError(null)
    void onSubmit({
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(topic.trim() ? { topic: topic.trim().slice(0, LOUNGE_MAX_TOPIC_LENGTH) } : {}),
      memberAgentIds: [...selectedIds],
      routingMode,
      maxRelayHops,
      memoryMode,
      hideHumanIdentity,
      ...(userPersonaId ? { userPersonaId } : {}),
    })
  }

  const inlineError = validationError || submitError

  return (
    <div className={css.createScroll} data-apsis-lounge-create="true" data-testid="lounge-create-view">
      <form className={css.createForm} onSubmit={handleSubmit}>
        <header className={cx(css.header, hasTopCloseButton && css.headerWithClose)}>
          <h2 className={css.title}>{t('lounge.create.title')}</h2>
        </header>

        {notEnoughProfiles && (
          <SettingsBanner tone="warn" data-testid="lounge-create-not-enough-profiles">
            {t('lounge.create.membersNotEnoughProfiles')}
          </SettingsBanner>
        )}

        {/* Essential 1: Participating Partners (>= 2) */}
        <section className={css.fieldGroup}>
          <div className={css.labelRow}>
            <div className={css.labelWithHelp}>
              <span className={css.label}>{t('lounge.create.membersLabel')}</span>
              <LoungeHelpTip
                text={t('lounge.create.membersHint')}
                triggerTestId="lounge-create-members-help"
                tooltipTestId="lounge-create-members-tooltip"
              />
            </div>
            <span className={css.metaCount} data-testid="lounge-create-selected-count">
              {t('lounge.create.membersSelectedCount', { count: selectedIds.length })}
            </span>
          </div>

          <div className={css.memberGrid} data-testid="lounge-create-member-grid">
            {availableProfiles.map(profile => {
              const orderIdx = selectedIds.indexOf(profile.agentId)
              const selected = orderIdx !== -1
              const safeAccent = sanitizeSpeakerAccent(profile.accentColor)
              const dotStyle: CSSProperties | undefined = safeAccent
                ? ({ '--apsis-speaker-accent': safeAccent } as CSSProperties)
                : undefined

              return (
                <button
                  key={profile.agentId}
                  type="button"
                  aria-pressed={selected}
                  disabled={submitting}
                  data-selected={selected ? 'true' : 'false'}
                  data-testid={`lounge-create-member-${profile.agentId}`}
                  className={cx(css.memberCard, selected && css.memberCardSelected)}
                  onClick={() => toggleProfile(profile.agentId)}
                >
                  <LoungeAvatarBadge
                    displayName={profile.displayName}
                    avatar={profile.avatar}
                    accentColor={profile.accentColor}
                  />
                  <div className={css.memberInfo}>
                    <div className={css.memberTopLine}>
                      <span className={css.memberName}>{profile.displayName}</span>
                      <span className={css.memberDot} style={dotStyle} aria-hidden="true" />
                    </div>
                    {profile.bio.trim() && (
                      <span className={css.memberBio}>{profile.bio.trim()}</span>
                    )}
                  </div>
                  {selected && <span className={css.orderBadge}>#{orderIdx + 1}</span>}
                </button>
              )
            })}
          </div>
        </section>

        {/* Essential 2: Optional Name */}
        <section className={css.fieldGroup}>
          <div className={css.labelRow}>
            <label htmlFor={nameId} className={css.label}>
              {t('lounge.create.nameLabel')}
            </label>
            <span className={css.metaCount}>{t('lounge.common.optional')}</span>
          </div>
          <SettingsInput
            id={nameId}
            value={title}
            disabled={submitting}
            placeholder={t('lounge.create.namePlaceholder')}
            data-testid="lounge-create-name-input"
            onChange={event => setTitle(event.target.value)}
          />
        </section>

        {/* Secondary Options (Collapsed by default with compact summary) */}
        <div className={css.disclosure} data-apsis-disclosure="lounge-create-more">
          <button
            type="button"
            className={css.disclosureTrigger}
            aria-expanded={moreOpen}
            data-testid="lounge-create-more-toggle"
            onClick={() => setMoreOpen(prev => !prev)}
          >
            <span
              className={cx(css.disclosureChevron, moreOpen && css.disclosureChevronOpen)}
              aria-hidden="true"
            >
              ▸
            </span>
            <span className={css.disclosureLabel}>{t('lounge.create.moreSettings')}</span>
            {!moreOpen && (
              <span className={css.disclosureSummary} data-testid="lounge-create-more-summary">
                {moreSummary}
              </span>
            )}
          </button>

          {moreOpen && (
            <div className={css.moreBody} data-testid="lounge-create-more-body">
              <div className={css.field}>
                <div className={css.labelRow}>
                  <label htmlFor={topicId} className={css.label}>
                    {t('lounge.create.topicLabel')}
                  </label>
                  <span className={css.metaCount}>
                    {topic.length}/{LOUNGE_MAX_TOPIC_LENGTH}
                  </span>
                </div>
                <MemoryTextarea
                  id={topicId}
                  rows={2}
                  maxLength={LOUNGE_MAX_TOPIC_LENGTH}
                  value={topic}
                  disabled={submitting}
                  placeholder={t('lounge.create.topicPlaceholder')}
                  data-testid="lounge-create-topic-input"
                  onChange={event => setTopic(event.target.value)}
                />
              </div>

              <div className={css.field}>
                <div className={css.labelWithHelp}>
                  <span className={css.label}>{t('lounge.create.routingLabel')}</span>
                  <LoungeHelpTip text={t(routingModeDescKey(routingMode))} />
                </div>
                <SettingsSegment
                  value={routingMode}
                  options={routingOptions}
                  disabled={submitting}
                  ariaLabel={t('lounge.create.routingLabel')}
                  onChange={setRoutingMode}
                />
              </div>

              <div className={css.field}>
                <div className={css.labelWithHelp}>
                  <label htmlFor={hopsId} className={css.label}>
                    {t('lounge.create.maxHopsLabel')}
                  </label>
                  <LoungeHelpTip text={t('lounge.create.maxHopsHint')} />
                </div>
                <SettingsSlider
                  id={hopsId}
                  min={LOUNGE_MIN_RELAY_HOPS}
                  max={LOUNGE_MAX_RELAY_HOPS}
                  step={1}
                  value={maxRelayHops}
                  displayValue={String(maxRelayHops)}
                  disabled={submitting}
                  ariaLabel={t('lounge.create.maxHopsLabel')}
                  onChange={setMaxRelayHops}
                />
              </div>

              <div className={css.field}>
                <div className={css.labelWithHelp}>
                  <span className={css.label}>{t('lounge.create.memoryModeLabel')}</span>
                  <LoungeHelpTip
                    text={`${memoryMode === 'incognito' ? t('lounge.create.memoryModeDesc.incognito') : t('lounge.create.memoryModeDesc.readonly')} · ${t('lounge.create.memoryModeLockNote')}`}
                  />
                </div>
                <SettingsSegment
                  value={memoryMode}
                  options={memoryModeOptions}
                  disabled={submitting}
                  ariaLabel={t('lounge.create.memoryModeLabel')}
                  onChange={setMemoryMode}
                />
              </div>

              <div className={css.field}>
                <div className={css.labelRow}>
                  <div className={css.labelWithHelp}>
                    <label htmlFor={userPersonaSelectId} className={css.label}>
                      {t('lounge.userPersona.label')}
                    </label>
                    <LoungeHelpTip
                      text={
                        userPersonas.length > 0
                          ? t('lounge.userPersona.desc')
                          : t('lounge.userPersona.emptyHint', { name: fallbackDisplayName })
                      }
                    />
                  </div>
                  {onOpenUserPersonas && (
                    <button
                      type="button"
                      className={css.manageLinkBtn}
                      disabled={submitting}
                      data-testid="lounge-manage-identities-btn"
                      onClick={onOpenUserPersonas}
                    >
                      {t('lounge.userPersona.manageLink')}
                    </button>
                  )}
                </div>
                <SettingsSelect
                  id={userPersonaSelectId}
                  value={userPersonaId}
                  disabled={submitting}
                  data-testid="lounge-create-user-persona-select"
                  onChange={event => setUserPersonaId(event.target.value)}
                >
                  <option value="">{followGlobalLabel}</option>
                  {userPersonas.map(persona => (
                    <option key={persona.personaId} value={persona.personaId}>
                      {persona.displayName}
                    </option>
                  ))}
                </SettingsSelect>
              </div>

              <HideHumanIdentityField
                checked={hideHumanIdentity}
                disabled={submitting}
                initialModalOpen={initialHideIdentityModalOpen}
                testIdPrefix="lounge-create-hide-human"
                t={t}
                onChange={setHideHumanIdentity}
              />
            </div>
          )}
        </div>

        {/* Footer Actions — inline hint / error always visible right beside submit */}
        <div className={css.actions}>
          <div className={css.actionFeedback}>
            {inlineError ? (
              <span
                className={css.actionError}
                role="alert"
                data-testid="lounge-create-validation-error"
              >
                {inlineError}
              </span>
            ) : !notEnoughProfiles && !hasEnoughMembers ? (
              <span className={css.actionHint} data-testid="lounge-create-min-hint">
                {t('lounge.create.membersMinError')}
              </span>
            ) : null}
          </div>

          <div className={css.actionButtons}>
            {canCancel && onCancel && (
              <SettingsButton
                size="md"
                variant="ghost"
                disabled={submitting}
                data-testid="lounge-create-cancel-btn"
                onClick={onCancel}
              >
                {t('lounge.create.cancel')}
              </SettingsButton>
            )}
            <SettingsButton
              type="submit"
              size="md"
              variant="primary"
              disabled={!canSubmit}
              data-testid="lounge-create-submit-btn"
            >
              {submitting ? t('lounge.create.creating') : t('lounge.create.submit')}
            </SettingsButton>
          </div>
        </div>
      </form>
    </div>
  )
}
