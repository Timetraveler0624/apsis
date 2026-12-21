import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import type { ShellTranslate } from '../../i18n.js'
import { MemoryTextarea } from '../../memory-page/components/MemoryPageShared.js'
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
  isDefaultHumanPlaceholder,
  LoungeAvatarBadge,
  LoungeHelpTip,
  resolveActiveApsisTheme,
  routingModeDescKey,
  routingModeLabelKey,
} from './LoungeShared.js'
import css from './LoungeRoomDrawer.module.css'

export interface LoungeRoomDrawerProps {
  readonly open: boolean
  /** When true, renders flush inside the standard shell Rightbar without creating a body Portal or separate backdrop. */
  readonly embeddedInRightbar?: boolean
  /** Incrementing signal from the host Rightbar (Esc / outside click) requesting close through dirty-state checks. */
  readonly closeRequestSeq?: number
  readonly room: LoungeRoomSummary
  readonly availableProfiles: readonly LoungeMember[]
  readonly anchorRef?: RefObject<HTMLElement | null>
  readonly userPersonas?: readonly ApsisUserPersonaRecordLike[]
  readonly defaultUserPersonaId?: string | null
  readonly humanDisplayName?: string
  readonly saving?: boolean
  readonly savingHideHuman?: boolean
  readonly compacting?: boolean
  readonly hasTopModalOpen?: boolean
  readonly initialHideIdentityModalOpen?: boolean
  /** External prompt triggered when the user tries to switch rooms / start creating with unsaved changes. */
  readonly externalDiscardPrompt?: boolean
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onConfirmExternalDiscard?: () => void
  readonly onCancelExternalDiscard?: () => void
  readonly onClose: () => void
  readonly onSave: (input: LoungeRosterUpdateInput) => Promise<void>
  readonly onToggleHideHumanIdentity?: (nextChecked: boolean) => Promise<void>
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
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

interface DrawerAnchorRect {
  readonly top: number
  readonly left: number
  readonly right: number
  readonly width: number
  readonly height: number
}

export function LoungeRoomDrawer({
  open,
  embeddedInRightbar = false,
  closeRequestSeq = 0,
  room,
  availableProfiles,
  anchorRef,
  userPersonas = [],
  defaultUserPersonaId = null,
  humanDisplayName,
  saving = false,
  savingHideHuman = false,
  compacting = false,
  hasTopModalOpen = false,
  initialHideIdentityModalOpen = false,
  externalDiscardPrompt = false,
  onDirtyChange,
  onConfirmExternalDiscard,
  onCancelExternalDiscard,
  onClose,
  onSave,
  onToggleHideHumanIdentity,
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
  const [addCandidateId, setAddCandidateId] = useState('')
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false)
  const [anchorRect, setAnchorRect] = useState<DrawerAnchorRect | null>(null)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))

  const panelRef = useRef<HTMLElement | null>(null)
  const prevServerRef = useRef({
    sessionId: room.sessionId,
    title: room.title,
    topic: room.topic,
    memberKey: room.memberAgentIds.join(','),
    routingMode: room.routingMode,
    maxRelayHops: room.maxRelayHops,
    initialPersonaValue,
  })

  const computeAnchorRect = useCallback((): DrawerAnchorRect => {
    const vw =
      (typeof document !== 'undefined' ? document.documentElement?.clientWidth : 0) ||
      (typeof window !== 'undefined' ? window.innerWidth : 0) ||
      1280
    const vh =
      (typeof document !== 'undefined' ? document.documentElement?.clientHeight : 0) ||
      (typeof window !== 'undefined' ? window.innerHeight : 0) ||
      860
    const anchorEl = anchorRef?.current ?? null
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
      return { top: 0, left: 0, right: 0, width: vw, height: vh }
    }
    const rect = anchorEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return { top: 0, left: 0, right: 0, width: vw, height: vh }
    }
    return {
      top: rect.top,
      left: rect.left,
      right: Math.max(0, vw - rect.right),
      width: rect.width,
      height: rect.height,
    }
  }, [anchorRef])

  useIsomorphicLayoutEffect(() => {
    if (!open || embeddedInRightbar) return
    const syncGeometry = (): void => {
      setPortalTheme(resolveActiveApsisTheme(anchorRef?.current ?? null))
      setAnchorRect(computeAnchorRect())
    }
    syncGeometry()
    window.addEventListener('resize', syncGeometry)
    window.addEventListener('scroll', syncGeometry, true)
    let ro: ResizeObserver | null = null
    const anchorEl = anchorRef?.current ?? null
    if (anchorEl && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncGeometry)
      ro.observe(anchorEl)
    }
    return () => {
      window.removeEventListener('resize', syncGeometry)
      window.removeEventListener('scroll', syncGeometry, true)
      ro?.disconnect()
    }
  }, [open, embeddedInRightbar, anchorRef, computeAnchorRect])

  const titleId = useId()
  const nameInputId = useId()
  const topicInputId = useId()
  const routingId = useId()
  const hopsId = useId()
  const userPersonaSelectId = useId()
  const addSelectId = useId()

  // B-P1-02: Field-level merge on same-room server updates — only sync fields the user has NOT dirtied locally,
  // so external updates (e.g. sidebar rename, SSE roster_updated, late userPersonas) never clobber unsaved edits.
  // Full room switches reset all fields cleanly (and ApsisLoungePage also keys this drawer by room.sessionId).
  const nextMemberKey = room.memberAgentIds.join(',')
  useEffect(() => {
    const prev = prevServerRef.current
    if (prev.sessionId !== room.sessionId) {
      setTitle(room.title)
      setTopic(room.topic)
      setMemberIds([...room.memberAgentIds])
      setRoutingMode(room.routingMode)
      setMaxRelayHops(room.maxRelayHops)
      setSelectedPersonaId(initialPersonaValue)
      setAddCandidateId('')
      setConfirmDiscardOpen(false)
    } else {
      if (prev.title !== room.title) {
        setTitle(curr => (curr.trim() === prev.title.trim() ? room.title : curr))
      }
      if (prev.topic !== room.topic) {
        setTopic(curr => (curr.trim() === prev.topic.trim() ? room.topic : curr))
      }
      if (prev.memberKey !== nextMemberKey) {
        setMemberIds(curr => (curr.join(',') === prev.memberKey ? [...room.memberAgentIds] : curr))
      }
      if (prev.routingMode !== room.routingMode) {
        setRoutingMode(curr => (curr === prev.routingMode ? room.routingMode : curr))
      }
      if (prev.maxRelayHops !== room.maxRelayHops) {
        setMaxRelayHops(curr => (curr === prev.maxRelayHops ? room.maxRelayHops : curr))
      }
      if (prev.initialPersonaValue !== initialPersonaValue) {
        setSelectedPersonaId(curr => (curr === prev.initialPersonaValue ? initialPersonaValue : curr))
      }
    }
    prevServerRef.current = {
      sessionId: room.sessionId,
      title: room.title,
      topic: room.topic,
      memberKey: nextMemberKey,
      routingMode: room.routingMode,
      maxRelayHops: room.maxRelayHops,
      initialPersonaValue,
    }
  }, [
    room.sessionId,
    room.title,
    room.topic,
    nextMemberKey,
    room.memberAgentIds,
    room.routingMode,
    room.maxRelayHops,
    initialPersonaValue,
  ])

  const userPersonaChanged = selectedPersonaId !== initialPersonaValue

  const isDirty = useMemo(() => {
    if (title.trim() !== room.title.trim()) return true
    if (topic.trim() !== room.topic.trim()) return true
    if (routingMode !== room.routingMode) return true
    if (maxRelayHops !== room.maxRelayHops) return true
    if (userPersonaChanged) return true
    if (memberIds.length !== room.memberAgentIds.length) return true
    return memberIds.some((id, idx) => id !== room.memberAgentIds[idx])
  }, [title, topic, routingMode, maxRelayHops, userPersonaChanged, memberIds, room])

  useEffect(() => {
    onDirtyChange?.(open && isDirty)
  }, [open, isDirty, onDirtyChange])

  useEffect(() => {
    if (!isDirty) {
      setConfirmDiscardOpen(false)
      // B-P3-02: Returning to clean (via Save or Reset) also clears any pending external discard prompt.
      if (externalDiscardPrompt) {
        onCancelExternalDiscard?.()
      }
    }
  }, [isDirty, externalDiscardPrompt, onCancelExternalDiscard])

  const resetDraft = useCallback(() => {
    setTitle(room.title)
    setTopic(room.topic)
    setMemberIds([...room.memberAgentIds])
    setRoutingMode(room.routingMode)
    setMaxRelayHops(room.maxRelayHops)
    setSelectedPersonaId(initialPersonaValue)
    setAddCandidateId('')
    setConfirmDiscardOpen(false)
    if (externalDiscardPrompt) {
      onCancelExternalDiscard?.()
    }
  }, [room, initialPersonaValue, externalDiscardPrompt, onCancelExternalDiscard])

  const requestClose = useCallback(() => {
    if (isDirty) {
      setConfirmDiscardOpen(true)
      return
    }
    setConfirmDiscardOpen(false)
    onClose()
  }, [isDirty, onClose])

  const requestCloseRef = useRef(requestClose)
  requestCloseRef.current = requestClose
  const discardPromptVisible = confirmDiscardOpen || externalDiscardPrompt
  const discardPromptVisibleRef = useRef(discardPromptVisible)
  discardPromptVisibleRef.current = discardPromptVisible

  const cancelDiscardPrompt = useCallback(() => {
    setConfirmDiscardOpen(false)
    onCancelExternalDiscard?.()
  }, [onCancelExternalDiscard])

  const cancelDiscardPromptRef = useRef(cancelDiscardPrompt)
  cancelDiscardPromptRef.current = cancelDiscardPrompt

  // Sync external close requests (from standard shell Rightbar outside-click / Esc).
  const lastCloseReqSeqRef = useRef(closeRequestSeq)
  useEffect(() => {
    if (closeRequestSeq <= 0 || closeRequestSeq === lastCloseReqSeqRef.current) return
    lastCloseReqSeqRef.current = closeRequestSeq
    if (!open || hasTopModalOpen) return
    if (discardPromptVisibleRef.current) {
      cancelDiscardPromptRef.current()
    } else {
      requestCloseRef.current()
    }
  }, [closeRequestSeq, open, hasTopModalOpen])

  // Escape key closes inline discard prompt first, otherwise requests drawer close cleanly unless a modal/tooltip sits above.
  // When `embeddedInRightbar` is true, the shell host owns the single global Escape listener (P2-02) so Escape never fires twice.
  useEffect(() => {
    if (!open || embeddedInRightbar || hasTopModalOpen) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      // R2-P3-01: Respect CJK IME composition state before intercepting Escape.
      const kev = event as KeyboardEvent & { readonly keyCode?: number }
      if (kev.isComposing || kev.keyCode === 229) return
      if (event.key === 'Escape') {
        if (typeof document !== 'undefined') {
          const activeOverlay =
            document.querySelector('[role="dialog"][aria-modal="true"]') ??
            document.querySelector('[role="tooltip"][data-apsis-lounge-portal="true"]') ??
            panelRef.current?.querySelector('[role="dialog"][aria-modal="true"]')
          if (activeOverlay) return
        }
        event.stopPropagation()
        if (discardPromptVisibleRef.current) {
          cancelDiscardPromptRef.current()
        } else {
          requestCloseRef.current()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, embeddedInRightbar, hasTopModalOpen])

  // Standalone (non-Rightbar) click-outside-anywhere dismissal: clicking ANY region outside the settings panel
  // (other than the gear toggle button or open modals/tooltips/menus) closes the drawer.
  useEffect(() => {
    if (!open || embeddedInRightbar || hasTopModalOpen || typeof document === 'undefined') return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (
        typeof target.closest === 'function' &&
        target.closest(
          '[data-apsis-lounge-settings-trigger="true"], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="tooltip"], [data-apsis-drawer-menu="true"]',
        )
      ) {
        return
      }
      requestCloseRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, embeddedInRightbar, hasTopModalOpen])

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
    const target = addCandidateId.trim()
    if (!target) return
    setMemberIds(prev => (prev.includes(target) ? prev : [...prev, target]))
    setAddCandidateId('')
  }, [addCandidateId])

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
  const fallbackDisplayName = !isDefaultHumanPlaceholder(room.effectiveHumanDisplayName)
    ? room.effectiveHumanDisplayName!.trim()
    : !isDefaultHumanPlaceholder(humanDisplayName)
      ? humanDisplayName!.trim()
      : t('lounge.stream.youLabel')

  // B-P1-01: Keep footer Save and instant hideHumanIdentity mutually exclusive while either request is in flight.
  const savingAny = saving || savingHideHuman
  const canSave = isDirty && memberIds.length >= LOUNGE_MIN_MEMBERS && !savingAny
  const relayActive = isRoomRelayActive(room.relay)

  // R2-P1-01: Send a minimal diff patch containing ONLY fields that actually changed relative to `room`,
  // so saving e.g. `topic` never overwrites an untouched field concurrently updated elsewhere (such as sidebar rename).
  const handleSave = useCallback(async () => {
    if (!canSave) return
    const trimmedTitle = title.trim()
    const trimmedTopic = topic.trim().slice(0, LOUNGE_MAX_TOPIC_LENGTH)
    const titleChanged = trimmedTitle !== room.title.trim()
    const topicChanged = trimmedTopic !== room.topic.trim()
    const membersChanged =
      memberIds.length !== room.memberAgentIds.length ||
      memberIds.some((id, idx) => id !== room.memberAgentIds[idx])
    const routingChanged = routingMode !== room.routingMode
    const maxRelayHopsChanged = maxRelayHops !== room.maxRelayHops
    const personaPatchNeeded = userPersonaChanged && selectedPersonaId !== MISSING_PERSONA_SENTINEL

    if (
      !titleChanged &&
      !topicChanged &&
      !membersChanged &&
      !routingChanged &&
      !maxRelayHopsChanged &&
      !personaPatchNeeded
    ) {
      return
    }

    await onSave({
      sessionId: room.sessionId,
      ...(titleChanged ? { title: trimmedTitle } : {}),
      ...(topicChanged ? { topic: trimmedTopic } : {}),
      ...(membersChanged ? { memberAgentIds: [...memberIds] } : {}),
      ...(routingChanged ? { routingMode } : {}),
      ...(maxRelayHopsChanged ? { maxRelayHops } : {}),
      ...(personaPatchNeeded ? { userPersonaId: selectedPersonaId || null } : {}),
    })
  }, [
    canSave,
    onSave,
    room.sessionId,
    room.title,
    room.topic,
    room.memberAgentIds,
    room.routingMode,
    room.maxRelayHops,
    title,
    topic,
    memberIds,
    routingMode,
    maxRelayHops,
    userPersonaChanged,
    selectedPersonaId,
  ])

  const handleToggleHideHuman = useCallback(
    (nextChecked: boolean) => {
      if (savingAny) return
      if (onToggleHideHumanIdentity) {
        void onToggleHideHumanIdentity(nextChecked)
        return
      }
      void onSave({
        sessionId: room.sessionId,
        hideHumanIdentity: nextChecked,
      })
    },
    [savingAny, onToggleHideHumanIdentity, onSave, room.sessionId],
  )

  const handleConfirmDiscard = useCallback(() => {
    resetDraft()
    if (externalDiscardPrompt && onConfirmExternalDiscard) {
      onConfirmExternalDiscard()
    } else {
      onClose()
    }
  }, [resetDraft, externalDiscardPrompt, onConfirmExternalDiscard, onClose])

  const resolvedPortalTheme = open
    ? resolveActiveApsisTheme(anchorRef?.current ?? null) || portalTheme
    : portalTheme
  const canPortal = typeof document !== 'undefined' && Boolean(document.body)

  const backdropStyle = useMemo<CSSProperties | undefined>(() => {
    if (!anchorRect) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from workspace getBoundingClientRect()
    return {
      top: `${String(Math.round(anchorRect.top))}px`,
      left: `${String(Math.round(anchorRect.left))}px`,
      width: `${String(Math.round(anchorRect.width))}px`,
      height: `${String(Math.round(anchorRect.height))}px`,
    }
  }, [anchorRect])

  const drawerStyle = useMemo<CSSProperties | undefined>(() => {
    if (!anchorRect) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from workspace getBoundingClientRect()
    return {
      top: `${String(Math.round(anchorRect.top))}px`,
      right: `${String(Math.round(anchorRect.right))}px`,
      height: `${String(Math.round(anchorRect.height))}px`,
      maxWidth: `${String(Math.round(anchorRect.width * 0.92))}px`,
    }
  }, [anchorRect])

  if (!open) return null

  const drawerPanel = (
    <aside
      ref={panelRef}
      className={embeddedInRightbar ? css.drawerEmbedded : css.drawer}
      style={embeddedInRightbar ? undefined : drawerStyle}
      role="complementary"
      aria-labelledby={titleId}
      data-apsis-theme={embeddedInRightbar ? undefined : resolvedPortalTheme}
      data-apsis-lounge-portal={!embeddedInRightbar && canPortal ? 'true' : undefined}
      data-apsis-rightbar-content={embeddedInRightbar ? 'true' : undefined}
      data-apsis-lounge-drawer="true"
      data-dirty={isDirty ? 'true' : 'false'}
      data-testid="lounge-room-drawer"
    >
      <header className={css.drawerHeader}>
        <h3 id={titleId} className={css.drawerTitle}>
          {t('lounge.drawer.title')}
        </h3>
      </header>

        <div className={css.drawerBody}>
          {/* 1. Basic Info */}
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
            <div className={css.sectionHeaderRow}>
              <h4 className={css.sectionTitle}>{t('lounge.drawer.rosterSection')}</h4>
              <LoungeHelpTip text={t('lounge.drawer.rosterHint')} />
            </div>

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
                    <LoungeAvatarBadge
                      displayName={displayName}
                      avatar={member?.avatar}
                      accentColor={member?.accentColor}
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
                  disabled={saving || !addCandidateId}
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

          {/* 3. Orchestration, Memory & Identity */}
          <section className={css.section}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.orchestrationSection')}</h4>

            <div className={css.field}>
              <div className={css.labelWithHelp}>
                <label htmlFor={routingId} className={css.fieldLabel}>
                  {t('lounge.create.routingLabel')}
                </label>
                <LoungeHelpTip text={t(routingModeDescKey(routingMode))} />
              </div>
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
            </div>

            <div className={css.field}>
              <div className={css.labelWithHelp}>
                <label htmlFor={hopsId} className={css.fieldLabel}>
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
                disabled={saving}
                ariaLabel={t('lounge.create.maxHopsLabel')}
                onChange={setMaxRelayHops}
              />
            </div>

            <div className={css.memoryStatusRow}>
              <span className={css.fieldLabel}>{t('lounge.create.memoryModeLabel')}</span>
              <div className={css.memoryBadges}>
                <SettingsBadge tone="neutral">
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
                <div className={css.labelWithHelp}>
                  <label htmlFor={userPersonaSelectId} className={css.fieldLabel}>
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
            </div>

            {/* Instant-save toggle: persists immediately upon confirmation without dirtying the form footer */}
            <HideHumanIdentityField
              key={room.sessionId}
              scopeKey={room.sessionId}
              checked={room.hideHumanIdentity}
              disabled={savingAny}
              initialModalOpen={initialHideIdentityModalOpen}
              testIdPrefix="lounge-drawer-hide-human"
              t={t}
              onChange={handleToggleHideHuman}
            />
          </section>

          {/* 4. Maintenance & Room Lifecycle */}
          <section className={css.maintenanceSection}>
            <div className={css.sectionHeaderRow}>
              <h4 className={css.sectionTitle}>{t('lounge.drawer.maintenanceSection')}</h4>
              <LoungeHelpTip text={t('lounge.drawer.compactDesc')} />
            </div>
            <div className={css.maintenanceActions}>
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

        {/* Sticky Footer: Single Save Bar + Unsaved Discard Light Confirmation */}
        <footer className={css.drawerFooter} data-testid="lounge-drawer-footer">
          {discardPromptVisible && (
            <div
              className={css.discardBar}
              role="alert"
              data-testid="lounge-drawer-discard-prompt"
            >
              <span className={css.discardText}>{t('lounge.drawer.unsavedPrompt')}</span>
              <div className={css.discardActions}>
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  data-testid="lounge-drawer-discard-cancel"
                  onClick={cancelDiscardPrompt}
                >
                  {t('lounge.drawer.keepEditing')}
                </SettingsButton>
                <SettingsButton
                  size="sm"
                  variant="danger"
                  data-testid="lounge-drawer-discard-confirm"
                  onClick={handleConfirmDiscard}
                >
                  {t('lounge.drawer.discardChanges')}
                </SettingsButton>
              </div>
            </div>
          )}

          <div className={css.footerBar}>
            <SettingsButton
              size="sm"
              variant="ghost"
              disabled={!isDirty || saving}
              data-testid="lounge-drawer-reset-btn"
              onClick={resetDraft}
            >
              {t('lounge.drawer.resetChanges')}
            </SettingsButton>

            <SettingsButton
              size="sm"
              variant="primary"
              disabled={!canSave}
              data-testid="lounge-drawer-save-btn"
              onClick={() => void handleSave()}
            >
              {saving ? t('lounge.common.saving') : t('lounge.drawer.saveChanges')}
            </SettingsButton>
          </div>
        </footer>
      </aside>
  )

  if (embeddedInRightbar) {
    return drawerPanel
  }

  const drawerTree = (
    <>
      <div
        className={css.backdrop}
        style={backdropStyle}
        data-apsis-theme={resolvedPortalTheme}
        data-apsis-lounge-portal={canPortal ? 'true' : undefined}
        data-testid="lounge-drawer-backdrop"
        onClick={requestClose}
      />
      {drawerPanel}
    </>
  )

  return canPortal ? createPortal(drawerTree, document.body) : drawerTree
}
