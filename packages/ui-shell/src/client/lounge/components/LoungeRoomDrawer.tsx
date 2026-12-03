import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  AgentAvatarBadge,
  MemoryTextarea,
} from '../../memory-page/components/MemoryPageShared.js'
import {
  SettingsBadge,
  SettingsButton,
  SettingsInput,
  SettingsSelect,
  SettingsSlider,
} from '../../settings/components/SettingsControls.js'
import {
  isRoomRelayActive,
  LOUNGE_MAX_RELAY_HOPS,
  LOUNGE_MAX_TOPIC_LENGTH,
  LOUNGE_MIN_MEMBERS,
  LOUNGE_MIN_RELAY_HOPS,
  type ApsisUserPersonaRecordLike,
  type LoungeMember,
  type LoungeRoomSummary,
  type LoungeRosterUpdateInput,
  type LoungeRoutingMode,
} from '../types.js'
import {
  HideHumanIdentityField,
  routingModeDescKey,
  routingModeLabelKey,
} from './LoungeShared.js'
import css from './LoungeRoomDrawer.module.css'

export interface LoungeRoomDrawerProps {
  readonly open: boolean
  readonly room: LoungeRoomSummary
  readonly availableProfiles: readonly LoungeMember[]
  readonly userPersonas?: readonly ApsisUserPersonaRecordLike[]
  readonly defaultUserPersonaId?: string | null
  readonly humanDisplayName?: string
  readonly saving?: boolean
  readonly compacting?: boolean
  readonly hasTopModalOpen?: boolean
  readonly initialHideIdentityModalOpen?: boolean
  readonly onClose: () => void
  readonly onSave: (input: LoungeRosterUpdateInput) => Promise<void>
  readonly onRequestCompact: () => void
  readonly onRequestDelete: () => void
  readonly onOpenUserPersonas?: () => void
  readonly t: ShellTranslate
}

const ROUTING_MODES: readonly LoungeRoutingMode[] = [
  'mention_and_judge',
  'mention_only',
  'round_robin',
]

const MISSING_PERSONA_SENTINEL = '__apsis_missing_persona__'

export function LoungeRoomDrawer({
  open,
  room,
  availableProfiles,
  userPersonas = [],
  defaultUserPersonaId = null,
  humanDisplayName,
  saving = false,
  compacting = false,
  hasTopModalOpen = false,
  initialHideIdentityModalOpen = false,
  onClose,
  onSave,
  onRequestCompact,
  onRequestDelete,
  onOpenUserPersonas,
  t,
}: LoungeRoomDrawerProps): ReactNode {
  const explicitPersonaId = room.userPersonaId?.trim() ?? ''

  const isPersonaMissing = Boolean(
    room.userPersonaMissing ||
      (explicitPersonaId &&
        userPersonas.length > 0 &&
        !userPersonas.some(persona => persona.personaId === explicitPersonaId)),
  )

  const initialPersonaValue = useMemo(
    () => (isPersonaMissing ? MISSING_PERSONA_SENTINEL : explicitPersonaId),
    [explicitPersonaId, isPersonaMissing],
  )

  const [title, setTitle] = useState(room.title)
  const [topic, setTopic] = useState(room.topic)
  const [memberIds, setMemberIds] = useState<readonly string[]>(() => [...room.memberAgentIds])
  const [routingMode, setRoutingMode] = useState<LoungeRoutingMode>(room.routingMode)
  const [maxRelayHops, setMaxRelayHops] = useState<number>(room.maxRelayHops)
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>(initialPersonaValue)
  const [hideHumanIdentity, setHideHumanIdentity] = useState<boolean>(room.hideHumanIdentity)
  const [addCandidateId, setAddCandidateId] = useState('')

  const panelRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const titleId = useId()
  const nameInputId = useId()
  const topicInputId = useId()
  const routingId = useId()
  const hopsId = useId()
  const userPersonaSelectId = useId()
  const addSelectId = useId()

  // Sync draft state when switching rooms or receiving updated server metadata.
  const roomSyncKey = [
    room.sessionId,
    room.title,
    room.topic,
    room.memberAgentIds.join(','),
    room.routingMode,
    String(room.maxRelayHops),
    String(room.hideHumanIdentity),
    explicitPersonaId,
    initialPersonaValue,
    String(isPersonaMissing),
  ].join('|')

  useEffect(() => {
    setTitle(room.title)
    setTopic(room.topic)
    setMemberIds([...room.memberAgentIds])
    setRoutingMode(room.routingMode)
    setMaxRelayHops(room.maxRelayHops)
    setSelectedPersonaId(initialPersonaValue)
    setHideHumanIdentity(room.hideHumanIdentity)
    setAddCandidateId('')
  }, [roomSyncKey])

  // Escape key closes drawer cleanly unless a confirmation modal sits above it.
  useEffect(() => {
    if (!open || hasTopModalOpen) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (typeof document !== 'undefined') {
          const activeModal =
            document.querySelector('[role="dialog"][aria-modal="true"]') ??
            panelRef.current?.querySelector('[role="dialog"][aria-modal="true"]')
          if (activeModal) return
        }
        event.stopPropagation()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, hasTopModalOpen])

  const profileById = useMemo(() => {
    const map = new Map<string, LoungeMember>()
    for (const member of room.members) map.set(member.agentId, member)
    for (const profile of availableProfiles) map.set(profile.agentId, profile)
    return map
  }, [room.members, availableProfiles])

  const addableProfiles = useMemo(
    () => availableProfiles.filter(profile => !memberIds.includes(profile.agentId)),
    [availableProfiles, memberIds],
  )

  const handleMoveMember = useCallback((index: number, delta: -1 | 1) => {
    setMemberIds(prev => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const temp = next[index]!
      next[index] = next[target]!
      next[target] = temp
      return next
    })
  }, [])

  const handleRemoveMember = useCallback((agentId: string) => {
    setMemberIds(prev => {
      if (prev.length <= LOUNGE_MIN_MEMBERS) return prev
      return prev.filter(id => id !== agentId)
    })
  }, [])

  const handleAddMember = useCallback(() => {
    const target = addCandidateId || addableProfiles[0]?.agentId || ''
    if (!target) return
    setMemberIds(prev => (prev.includes(target) ? prev : [...prev, target]))
    setAddCandidateId('')
  }, [addCandidateId, addableProfiles])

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
  const fallbackDisplayName =
    room.effectiveHumanDisplayName?.trim() || humanDisplayName?.trim() || 'User'

  const userPersonaChanged = selectedPersonaId !== initialPersonaValue

  const isDirty = useMemo(() => {
    if (title.trim() !== room.title.trim()) return true
    if (topic.trim() !== room.topic.trim()) return true
    if (routingMode !== room.routingMode) return true
    if (maxRelayHops !== room.maxRelayHops) return true
    if (userPersonaChanged) return true
    if (hideHumanIdentity !== room.hideHumanIdentity) return true
    if (memberIds.length !== room.memberAgentIds.length) return true
    return memberIds.some((id, idx) => id !== room.memberAgentIds[idx])
  }, [
    title,
    topic,
    routingMode,
    maxRelayHops,
    userPersonaChanged,
    hideHumanIdentity,
    memberIds,
    room,
  ])

  const canSave = isDirty && memberIds.length >= LOUNGE_MIN_MEMBERS && !saving
  const relayActive = isRoomRelayActive(room.relay)

  const handleSave = useCallback(() => {
    if (!canSave) return
    void onSave({
      sessionId: room.sessionId,
      title: title.trim(),
      topic: topic.trim().slice(0, LOUNGE_MAX_TOPIC_LENGTH),
      memberAgentIds: [...memberIds],
      routingMode,
      maxRelayHops,
      hideHumanIdentity,
      ...(userPersonaChanged && selectedPersonaId !== MISSING_PERSONA_SENTINEL
        ? { userPersonaId: selectedPersonaId || null }
        : {}),
    })
  }, [
    canSave,
    onSave,
    room.sessionId,
    title,
    topic,
    memberIds,
    routingMode,
    maxRelayHops,
    hideHumanIdentity,
    userPersonaChanged,
    selectedPersonaId,
  ])

  if (!open) return null

  return (
    <>
      <div
        className={css.backdrop}
        data-testid="lounge-drawer-backdrop"
        onClick={onClose}
      />

      <aside
        ref={panelRef}
        className={css.drawer}
        role="complementary"
        aria-labelledby={titleId}
        data-apsis-lounge-drawer="true"
        data-testid="lounge-room-drawer"
      >
        <header className={css.drawerHeader}>
          <h3 id={titleId} className={css.drawerTitle}>
            {t('lounge.drawer.title')}
          </h3>
          <SettingsButton
            size="sm"
            variant="ghost"
            ariaLabel={t('lounge.drawer.close')}
            data-testid="lounge-drawer-close-btn"
            onClick={onClose}
          >
            {t('lounge.common.close')}
          </SettingsButton>
        </header>

        <div className={css.drawerBody}>
          {/* 1. Room Details */}
          <section className={css.section}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.detailsSection')}</h4>

            <div className={css.field}>
              <label htmlFor={nameInputId} className={css.fieldLabel}>
                {t('lounge.drawer.nameLabel')}
              </label>
              <SettingsInput
                id={nameInputId}
                value={title}
                disabled={saving}
                placeholder={t('lounge.common.untitledRoom')}
                data-testid="lounge-drawer-title-input"
                onChange={event => setTitle(event.target.value)}
              />
            </div>

            <div className={css.field}>
              <div className={css.fieldLabelRow}>
                <label htmlFor={topicInputId} className={css.fieldLabel}>
                  {t('lounge.drawer.topicLabel')}
                </label>
                <span className={css.charCount}>
                  {topic.length}/{LOUNGE_MAX_TOPIC_LENGTH}
                </span>
              </div>
              <MemoryTextarea
                id={topicInputId}
                rows={2}
                maxLength={LOUNGE_MAX_TOPIC_LENGTH}
                value={topic}
                disabled={saving}
                placeholder={t('lounge.drawer.topicEmpty')}
                data-testid="lounge-drawer-topic-input"
                onChange={event => setTopic(event.target.value)}
              />
            </div>
          </section>

          {/* 2. Member Roster */}
          <section className={css.section}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.rosterSection')}</h4>
            <p className={css.sectionHint}>{t('lounge.drawer.rosterHint')}</p>

            <div className={css.rosterList} data-testid="lounge-drawer-roster-list">
              {memberIds.map((agentId, idx) => {
                const member = profileById.get(agentId)
                const displayName = member?.displayName ?? agentId
                const atMin = memberIds.length <= LOUNGE_MIN_MEMBERS

                return (
                  <div
                    key={agentId}
                    className={css.rosterRow}
                    data-testid={`lounge-drawer-member-${agentId}`}
                  >
                    <AgentAvatarBadge
                      displayName={displayName}
                      avatar={member?.avatar}
                      accentColor={member?.accentColor}
                      size="sm"
                    />
                    <div className={css.rosterMeta}>
                      <span className={css.rosterName}>{displayName}</span>
                      <span className={css.rosterSlug}>@{agentId}</span>
                    </div>
                    <div className={css.rosterActions}>
                      <button
                        type="button"
                        className={css.iconActionBtn}
                        disabled={saving || idx === 0}
                        aria-label={t('lounge.drawer.rosterMoveUp')}
                        title={t('lounge.drawer.rosterMoveUp')}
                        onClick={() => handleMoveMember(idx, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className={css.iconActionBtn}
                        disabled={saving || idx === memberIds.length - 1}
                        aria-label={t('lounge.drawer.rosterMoveDown')}
                        title={t('lounge.drawer.rosterMoveDown')}
                        onClick={() => handleMoveMember(idx, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className={css.iconActionBtn}
                        disabled={saving || atMin}
                        aria-label={t('lounge.drawer.rosterRemove')}
                        title={
                          atMin
                            ? t('lounge.drawer.rosterMinGuard')
                            : t('lounge.drawer.rosterRemove')
                        }
                        data-testid={`lounge-drawer-remove-${agentId}`}
                        onClick={() => handleRemoveMember(agentId)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>

            {addableProfiles.length > 0 ? (
              <div className={css.addMemberRow}>
                <SettingsSelect
                  id={addSelectId}
                  value={addCandidateId}
                  disabled={saving}
                  aria-label={t('lounge.drawer.rosterAdd')}
                  data-testid="lounge-drawer-add-select"
                  onChange={event => setAddCandidateId(event.target.value)}
                >
                  <option value="">{t('lounge.drawer.rosterAddPlaceholder')}</option>
                  {addableProfiles.map(profile => (
                    <option key={profile.agentId} value={profile.agentId}>
                      {profile.displayName} (@{profile.agentId})
                    </option>
                  ))}
                </SettingsSelect>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={saving || (!addCandidateId && addableProfiles.length === 0)}
                  data-testid="lounge-drawer-add-btn"
                  onClick={handleAddMember}
                >
                  {t('lounge.drawer.rosterAdd')}
                </SettingsButton>
              </div>
            ) : (
              <p className={css.sectionHint}>{t('lounge.drawer.rosterAllAdded')}</p>
            )}
          </section>

          {/* 3. Orchestration & Memory Privacy */}
          <section className={css.section}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.orchestrationSection')}</h4>

            <div className={css.field}>
              <label htmlFor={routingId} className={css.fieldLabel}>
                {t('lounge.create.routingLabel')}
              </label>
              <SettingsSelect
                id={routingId}
                value={routingMode}
                disabled={saving}
                data-testid="lounge-drawer-routing-select"
                onChange={event => setRoutingMode(event.target.value as LoungeRoutingMode)}
              >
                {ROUTING_MODES.map(mode => (
                  <option key={mode} value={mode}>
                    {t(routingModeLabelKey(mode))}
                  </option>
                ))}
              </SettingsSelect>
              <p className={css.sectionHint}>{t(routingModeDescKey(routingMode))}</p>
            </div>

            <div className={css.field}>
              <label htmlFor={hopsId} className={css.fieldLabel}>
                {t('lounge.create.maxHopsLabel')}
              </label>
              <SettingsSlider
                id={hopsId}
                min={LOUNGE_MIN_RELAY_HOPS}
                max={LOUNGE_MAX_RELAY_HOPS}
                step={1}
                value={maxRelayHops}
                displayValue={String(maxRelayHops)}
                disabled={saving}
                ariaLabel={t('lounge.create.maxHopsLabel')}
                onChange={setMaxRelayHops}
              />
              <p className={css.sectionHint}>{t('lounge.create.maxHopsHint')}</p>
            </div>

            <div className={css.memoryStatusRow}>
              <span className={css.fieldLabel}>{t('lounge.create.memoryModeLabel')}</span>
              <div className={css.memoryBadges}>
                <SettingsBadge tone={room.memoryMode === 'readonly' ? 'warn' : 'neutral'}>
                  {room.memoryMode === 'incognito'
                    ? t('lounge.create.memoryMode.incognito')
                    : t('lounge.create.memoryMode.readonly')}
                </SettingsBadge>
                {room.memoryModeLocked && (
                  <SettingsBadge tone="neutral">{t('lounge.header.memoryLocked')}</SettingsBadge>
                )}
              </div>
            </div>

            <div className={css.field}>
              <div className={css.fieldLabelRow}>
                <label htmlFor={userPersonaSelectId} className={css.fieldLabel}>
                  {t('lounge.userPersona.label')}
                </label>
                {onOpenUserPersonas && (
                  <button
                    type="button"
                    className={css.manageLinkBtn}
                    disabled={saving}
                    data-testid="lounge-manage-identities-btn"
                    onClick={onOpenUserPersonas}
                  >
                    {t('lounge.userPersona.manageLink')}
                  </button>
                )}
              </div>
              <SettingsSelect
                id={userPersonaSelectId}
                value={selectedPersonaId}
                disabled={saving}
                data-testid="lounge-drawer-user-persona-select"
                onChange={event => setSelectedPersonaId(event.target.value)}
              >
                {isPersonaMissing && (
                  <option value={MISSING_PERSONA_SENTINEL}>
                    {t('lounge.userPersona.missingOption', { name: fallbackDisplayName })}
                  </option>
                )}
                <option value="">{followGlobalLabel}</option>
                {userPersonas.map(persona => (
                  <option key={persona.personaId} value={persona.personaId}>
                    {persona.displayName}
                  </option>
                ))}
              </SettingsSelect>
              {isPersonaMissing && (
                <p
                  className={css.personaMissingNotice}
                  role="status"
                  data-testid="lounge-drawer-user-persona-missing"
                >
                  {t('lounge.userPersona.missingNotice', { name: fallbackDisplayName })}
                </p>
              )}
              <p className={css.sectionHint}>
                {userPersonas.length > 0
                  ? t('lounge.userPersona.desc')
                  : t('lounge.userPersona.emptyHint', { name: fallbackDisplayName })}
              </p>
            </div>

            <HideHumanIdentityField
              checked={hideHumanIdentity}
              disabled={saving}
              initialModalOpen={initialHideIdentityModalOpen}
              testIdPrefix="lounge-drawer-hide-human"
              t={t}
              onChange={setHideHumanIdentity}
            />

            <div className={css.saveRow}>
              <SettingsButton
                size="sm"
                variant="primary"
                disabled={!canSave}
                data-testid="lounge-drawer-save-btn"
                onClick={handleSave}
              >
                {saving ? t('lounge.common.saving') : t('lounge.drawer.saveChanges')}
              </SettingsButton>
            </div>
          </section>

          {/* 4. Context Maintenance */}
          <section className={css.section}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.maintenanceSection')}</h4>
            <p className={css.sectionHint}>{t('lounge.drawer.compactDesc')}</p>
            <div>
              <SettingsButton
                size="sm"
                variant="default"
                disabled={relayActive || compacting}
                title={
                  relayActive
                    ? t('lounge.header.compactBusyHint')
                    : t('lounge.header.compactAction')
                }
                data-testid="lounge-drawer-compact-btn"
                onClick={onRequestCompact}
              >
                {compacting ? t('lounge.header.compacting') : t('lounge.header.compactAction')}
              </SettingsButton>
            </div>
          </section>

          {/* 5. Danger Zone */}
          <section className={css.dangerSection}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.dangerSection')}</h4>
            <div>
              <SettingsButton
                size="sm"
                variant="danger"
                data-testid="lounge-drawer-delete-btn"
                onClick={onRequestDelete}
              >
                {t('lounge.drawer.deleteRoom')}
              </SettingsButton>
            </div>
          </section>
        </div>
      </aside>
    </>
  )
}
