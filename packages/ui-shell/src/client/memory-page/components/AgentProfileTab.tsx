import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type ReactNode,
} from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsSelect,
  SettingsToggle,
  settingsControlsCss,
  type SettingsBadgeProps,
} from '../../settings/components/SettingsControls.js'
import {
  AGENT_ACCENT_PRESETS,
  AVATAR_ACCEPT_ATTRIBUTE,
  AvatarProcessingError,
  computeAvatarInitial,
  isValidHexColor,
  normalizeHexColor,
  prepareAvatarUploadPayload,
} from '../avatar-utils.js'
import {
  hasAgentsMdOverlapWarning,
  normalizePersonaStatus,
  type ApsisAgentDefaultMode,
  type ApsisAgentProfileSummaryLike,
  type ApsisManagedPersonaVersionDetailLike,
  type ApsisManagedPersonaVersionReason,
  type ApsisManagedPersonaVersionSummaryLike,
  type ApsisMemoryPageAdapter,
  type ApsisModelRouteConfigLike,
  type ApsisPersonaStatusState,
  type ApsisSkillFilterLike,
  type ApsisUpdateAgentProfileInputLike,
} from '../types.js'
import css from './AgentProfileTab.module.css'

export interface AgentProfileTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
  readonly onAgentDeleted?: (fallbackAgentId: string) => void
}

const MAX_HOME_GREETING_LENGTH = 160
const MODEL_VALUE_SEPARATOR = '::'
const SAVED_NOTICE_DURATION_MS = 2400

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function isImageAvatarUrl(avatar: string | undefined): boolean {
  if (!avatar) return false
  return (
    avatar.startsWith('/') ||
    avatar.startsWith('http://') ||
    avatar.startsWith('https://') ||
    avatar.startsWith('data:image/')
  )
}

function computeAvatarGlyph(
  displayName: string | undefined,
  avatar: string | undefined,
  agentId: string,
): string {
  return computeAvatarInitial(displayName, agentId, avatar)
}

function resolveAccentCssValue(rawColor: string | undefined): string | undefined {
  if (!rawColor) return undefined
  const normalized = normalizeHexColor(rawColor)
  if (!normalized) return undefined
  const matched = AGENT_ACCENT_PRESETS.find(
    preset => normalizeHexColor(preset.hex) === normalized,
  )
  return matched ? `var(${matched.tokenVar})` : normalized
}

function sanitizeHomeGreeting(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').slice(0, MAX_HOME_GREETING_LENGTH)
}

function serializeModelRoute(route: ApsisModelRouteConfigLike | null | undefined): string {
  if (!route?.provider || !route?.model) return ''
  return `${route.provider}${MODEL_VALUE_SEPARATOR}${route.model}`
}

function parseModelRoute(serialized: string): ApsisModelRouteConfigLike | null {
  if (!serialized) return null
  const sepIdx = serialized.indexOf(MODEL_VALUE_SEPARATOR)
  if (sepIdx <= 0) return null
  const provider = serialized.slice(0, sepIdx).trim()
  const model = serialized.slice(sepIdx + MODEL_VALUE_SEPARATOR.length).trim()
  if (!provider || !model) return null
  return { provider, model }
}

function parseSkillList(raw: string): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，\n]/)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function formatSkillList(list: readonly string[] | undefined): string {
  return list && list.length > 0 ? list.join(', ') : ''
}

function formatActionError(err: unknown, t: ShellTranslate): string {
  const rec = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : null
  const statusCode = typeof rec?.statusCode === 'number' ? rec.statusCode : undefined
  const code = typeof rec?.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined
  const message =
    err instanceof Error
      ? err.message
      : typeof rec?.message === 'string'
        ? rec.message
        : String(err)
  const tag = [statusCode !== undefined ? String(statusCode) : null, code ?? null]
    .filter(Boolean)
    .join(' ')
  const detail = tag ? `[${tag}] ${message}` : message
  return `${t('settings.common.errorPrefix')}: ${detail}`
}

function mapAvatarError(err: unknown, t: ShellTranslate): string {
  if (err instanceof AvatarProcessingError) {
    if (err.code === 'unsupported_type') {
      return t('agentProfile.field.avatarErrorType')
    }
    if (err.code === 'file_too_large' || err.code === 'output_too_large') {
      return t('agentProfile.field.avatarErrorSize')
    }
    return t('agentProfile.field.avatarErrorProcess')
  }
  return formatActionError(err, t)
}

function formatDateTime(input: string | number | undefined, locale: 'zh' | 'en'): string {
  if (input === undefined || input === '') return ''
  const date = typeof input === 'number' ? new Date(input) : new Date(input)
  if (Number.isNaN(date.getTime())) return String(input)
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

function personaStatusBadgeMeta(state: ApsisPersonaStatusState): {
  readonly tone: SettingsBadgeProps['tone']
  readonly labelKey: ApsisShellLocaleKey
} {
  switch (state) {
    case 'ready':
      return { tone: 'neutral', labelKey: 'agentProfile.persona.status.ready' }
    case 'cached_fallback':
      return { tone: 'warn', labelKey: 'agentProfile.persona.status.cached_fallback' }
    case 'missing_empty':
      return { tone: 'danger', labelKey: 'agentProfile.persona.status.missing_empty' }
    default:
      return { tone: 'neutral', labelKey: 'agentProfile.persona.status.empty' }
  }
}

function versionReasonLabelKey(reason: ApsisManagedPersonaVersionReason): ApsisShellLocaleKey {
  switch (reason) {
    case 'unlink_copy':
      return 'agentProfile.persona.historyReason.unlink_copy'
    case 'rollback_before':
      return 'agentProfile.persona.historyReason.rollback_before'
    default:
      return 'agentProfile.persona.historyReason.manual_edit'
  }
}

function modeKindLabelKey(modeKind: string): ApsisShellLocaleKey {
  switch (modeKind) {
    case 'chat':
      return 'chat.mode.chat'
    case 'task':
      return 'chat.mode.task'
    case 'creator':
      return 'chat.mode.creator'
    case 'custom':
      return 'chat.mode.custom'
    default:
      return 'chat.mode.legacy'
  }
}

interface ProfileFormBaseline {
  readonly displayName: string
  readonly bio: string
  readonly homeGreeting: string
  readonly accentColor: string
  readonly defaultMode: ApsisAgentDefaultMode
  readonly defaultWorkspace: string
  readonly primaryModelKey: string
  readonly chatAllowedSkills: string
  readonly blockedSkills: string
}

function extractProfileBaseline(profile: ApsisAgentProfileSummaryLike): ProfileFormBaseline {
  return {
    displayName: (profile.displayName ?? '').trim(),
    bio: (profile.bio ?? '').trim(),
    homeGreeting: sanitizeHomeGreeting(profile.homeGreeting ?? '').trim(),
    accentColor: (profile.accentColor ?? '').trim().toUpperCase(),
    defaultMode: profile.defaultMode ?? 'task',
    defaultWorkspace: (profile.defaultWorkspace ?? '').trim(),
    primaryModelKey: serializeModelRoute(profile.primaryModel),
    chatAllowedSkills: parseSkillList(formatSkillList(profile.skillFilter?.chatAllowedSkills)).join(','),
    blockedSkills: parseSkillList(formatSkillList(profile.skillFilter?.blockedSkills)).join(','),
  }
}

function baselinesEqual(a: ProfileFormBaseline, b: ProfileFormBaseline): boolean {
  return (
    a.displayName === b.displayName &&
    a.bio === b.bio &&
    a.homeGreeting === b.homeGreeting &&
    a.accentColor === b.accentColor &&
    a.defaultMode === b.defaultMode &&
    a.defaultWorkspace === b.defaultWorkspace &&
    a.primaryModelKey === b.primaryModelKey &&
    a.chatAllowedSkills === b.chatAllowedSkills &&
    a.blockedSkills === b.blockedSkills
  )
}

function mergeUpdatedProfilePreservingStatus(
  prev: ApsisAgentProfileSummaryLike | null,
  updated: ApsisAgentProfileSummaryLike,
): ApsisAgentProfileSummaryLike {
  const samePrev = prev && prev.agentId === updated.agentId ? prev : null
  return {
    ...(samePrev ?? {}),
    ...updated,
    ...(updated.personaSource
      ? { personaSource: updated.personaSource }
      : samePrev?.personaSource
        ? { personaSource: samePrev.personaSource }
        : {}),
    ...(updated.personaStatus
      ? { personaStatus: updated.personaStatus }
      : samePrev?.personaStatus
        ? { personaStatus: samePrev.personaStatus }
        : {}),
  }
}

export function AgentProfileTab({
  adapter,
  agentId,
  t,
  onAgentDeleted,
}: AgentProfileTabProps): ReactNode {
  const state = useSyncExternalStore(
    adapter.state.subscribe,
    adapter.state.getSnapshot,
    adapter.state.getSnapshot,
  )
  const locale = useSyncExternalStore(
    adapter.locale.subscribe,
    adapter.locale.getSnapshot,
    adapter.locale.getSnapshot,
  )

  const snapshotProfile = useMemo(
    () => state.profiles.find(p => p.agentId === agentId) ?? null,
    [state.profiles, agentId],
  )

  // Loaded profile & persona state
  const [loadedProfile, setLoadedProfile] = useState<ApsisAgentProfileSummaryLike | null>(null)
  const [detailLoadedForAgentId, setDetailLoadedForAgentId] = useState<string | null>(null)
  const [profileBaseline, setProfileBaseline] = useState<ProfileFormBaseline | null>(null)
  const [externalConflict, setExternalConflict] = useState(false)
  const [loadingProfile, setLoadingProfile] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Section 1 & 2 editable drafts
  const [displayNameDraft, setDisplayNameDraft] = useState('')
  const [bioDraft, setBioDraft] = useState('')
  const [homeGreetingDraft, setHomeGreetingDraft] = useState('')
  const [accentDraft, setAccentDraft] = useState('')
  const [defaultModeDraft, setDefaultModeDraft] = useState<ApsisAgentDefaultMode>('task')
  const [defaultWorkspaceDraft, setDefaultWorkspaceDraft] = useState('')
  const [primaryModelKeyDraft, setPrimaryModelKeyDraft] = useState('')
  const [chatAllowedSkillsDraft, setChatAllowedSkillsDraft] = useState('')
  const [blockedSkillsDraft, setBlockedSkillsDraft] = useState('')

  // Avatar state
  const [avatarImgFailed, setAvatarImgFailed] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)

  // Section 3 persona & version history state
  const [personaTrackTab, setPersonaTrackTab] = useState<'managed' | 'external'>('managed')
  const [savedPersonaContent, setSavedPersonaContent] = useState('')
  const [personaDraft, setPersonaDraft] = useState('')
  const [externalPathDraft, setExternalPathDraft] = useState('')
  const [copyCachedToManaged, setCopyCachedToManaged] = useState(true)
  const [versions, setVersions] = useState<readonly ApsisManagedPersonaVersionSummaryLike[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null)
  const [selectedVersionDetail, setSelectedVersionDetail] =
    useState<ApsisManagedPersonaVersionDetailLike | null>(null)
  const [loadingVersionDetail, setLoadingVersionDetail] = useState(false)
  const [confirmRollbackVersionId, setConfirmRollbackVersionId] = useState<string | null>(null)

  // Section 4 custom bundle rollback confirmation
  const [confirmRollbackBackupId, setConfirmRollbackBackupId] = useState<string | null>(null)

  // Section 5 danger zone delete confirmation
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [deleteConfirmSlug, setDeleteConfirmSlug] = useState('')

  // Operation feedback & busy locks
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [togglingTriggerIds, setTogglingTriggerIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const [triggerToggleError, setTriggerToggleError] = useState<string | null>(null)

  useEffect(() => {
    setTriggerToggleError(null)
  }, [agentId])

  const handleTogglePartnerTrigger = useCallback(
    async (ruleId: string, nextEnabled: boolean) => {
      if (!adapter.toggleTriggerRule) return
      setTriggerToggleError(null)
      setTogglingTriggerIds(prev => {
        const next = new Set(prev)
        next.add(ruleId)
        return next
      })
      try {
        await adapter.toggleTriggerRule(ruleId, nextEnabled)
      } catch (err) {
        setTriggerToggleError(formatActionError(err, t))
      } finally {
        setTogglingTriggerIds(prev => {
          if (!prev.has(ruleId)) return prev
          const next = new Set(prev)
          next.delete(ruleId)
          return next
        })
      }
    },
    [adapter, t],
  )
  const [actionError, setActionError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState<'profile' | 'persona' | null>(null)

  // Monotonic request & lifecycle refs
  const mountedRef = useRef(true)
  const currentAgentIdRef = useRef(agentId)
  currentAgentIdRef.current = agentId
  const loadSeqRef = useRef(0)
  const statusRefreshSeqRef = useRef(0)
  const versionDetailSeqRef = useRef(0)
  const catalogRequestedRef = useRef(false)
  const savedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const loadedProfileRef = useRef<ApsisAgentProfileSummaryLike | null>(loadedProfile)
  loadedProfileRef.current = loadedProfile
  const snapshotProfileRef = useRef<ApsisAgentProfileSummaryLike | null>(snapshotProfile)
  snapshotProfileRef.current = snapshotProfile
  const baselineRef = useRef<ProfileFormBaseline | null>(profileBaseline)
  baselineRef.current = profileBaseline
  const lastObservedSnapshotRef = useRef<{
    readonly agentId: string
    readonly base: ProfileFormBaseline
    readonly avatar?: string
  } | null>(null)
  const draftsRef = useRef({
    displayNameDraft,
    bioDraft,
    homeGreetingDraft,
    accentDraft,
    defaultModeDraft,
    defaultWorkspaceDraft,
    primaryModelKeyDraft,
    chatAllowedSkillsDraft,
    blockedSkillsDraft,
  })
  draftsRef.current = {
    displayNameDraft,
    bioDraft,
    homeGreetingDraft,
    accentDraft,
    defaultModeDraft,
    defaultWorkspaceDraft,
    primaryModelKeyDraft,
    chatAllowedSkillsDraft,
    blockedSkillsDraft,
  }

  // Accessibility IDs
  const displayNameId = useId()
  const bioId = useId()
  const greetingId = useId()
  const customHexId = useId()
  const workspaceId = useId()
  const primaryModelId = useId()
  const chatAllowedSkillsId = useId()
  const blockedSkillsId = useId()
  const managedPersonaId = useId()
  const externalPathId = useId()
  const deleteConfirmId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (savedNoticeTimerRef.current !== null) {
        clearTimeout(savedNoticeTimerRef.current)
      }
    }
  }, [])

  const flashSavedNotice = useCallback((kind: 'profile' | 'persona') => {
    if (savedNoticeTimerRef.current !== null) {
      clearTimeout(savedNoticeTimerRef.current)
    }
    setSavedNotice(kind)
    savedNoticeTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setSavedNotice(prev => (prev === kind ? null : prev))
      }
    }, SAVED_NOTICE_DURATION_MS)
  }, [])

  const hydrateDraftsFromProfile = useCallback((profile: ApsisAgentProfileSummaryLike) => {
    setDisplayNameDraft(profile.displayName ?? '')
    setBioDraft(profile.bio ?? '')
    setHomeGreetingDraft(sanitizeHomeGreeting(profile.homeGreeting ?? ''))
    setAccentDraft(profile.accentColor ?? '')
    setDefaultModeDraft(profile.defaultMode ?? 'task')
    setDefaultWorkspaceDraft(profile.defaultWorkspace ?? '')
    setPrimaryModelKeyDraft(serializeModelRoute(profile.primaryModel))
    setChatAllowedSkillsDraft(formatSkillList(profile.skillFilter?.chatAllowedSkills))
    setBlockedSkillsDraft(formatSkillList(profile.skillFilter?.blockedSkills))
    const nextTrack = profile.personaSource?.kind === 'external' ? 'external' : 'managed'
    setPersonaTrackTab(nextTrack)
    setExternalPathDraft(
      profile.personaSource?.kind === 'external' ? (profile.personaSource.filePath ?? '') : '',
    )
  }, [])

  const loadAgentData = useCallback(
    async (targetAgentId: string, options: { readonly hydrateForm: boolean }) => {
      const seq = ++loadSeqRef.current
      if (options.hydrateForm) {
        setLoadingProfile(true)
      }
      setLoadError(null)
      setVersionsLoading(true)

      const [profileRes, versionsRes] = await Promise.allSettled([
        adapter.profiles.getProfile(targetAgentId, { includePersonaContent: true }),
        adapter.profiles.listPersonaVersions(targetAgentId),
      ])

      if (!mountedRef.current || loadSeqRef.current !== seq) return

      if (profileRes.status === 'fulfilled') {
        const result = profileRes.value
        setLoadedProfile(result.profile)
        setDetailLoadedForAgentId(targetAgentId)
        const content = result.personaContent ?? ''
        setSavedPersonaContent(content)
        const snap = snapshotProfileRef.current
        const nextBaseline = extractProfileBaseline(result.profile)
        if (options.hydrateForm) {
          setProfileBaseline(nextBaseline)
          setExternalConflict(false)
          hydrateDraftsFromProfile(result.profile)
          setPersonaDraft(content)
          lastObservedSnapshotRef.current = {
            agentId: targetAgentId,
            base:
              snap && snap.agentId === targetAgentId
                ? extractProfileBaseline(snap)
                : nextBaseline,
            avatar: snap && snap.agentId === targetAgentId ? snap.avatar : result.profile.avatar,
          }
        }
      } else {
        setLoadError(formatActionError(profileRes.reason, t))
      }

      if (versionsRes.status === 'fulfilled') {
        setVersions(versionsRes.value)
      } else {
        setVersions([])
      }

      setLoadingProfile(false)
      setVersionsLoading(false)
    },
    [adapter.profiles, hydrateDraftsFromProfile, t],
  )

  const refreshProfileStatusSilently = useCallback(
    async (targetAgentId: string) => {
      const seq = ++statusRefreshSeqRef.current
      try {
        const result = await adapter.profiles.getProfile(targetAgentId, {
          includePersonaContent: false,
        })
        if (
          !mountedRef.current ||
          currentAgentIdRef.current !== targetAgentId ||
          statusRefreshSeqRef.current !== seq
        ) {
          return
        }
        setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, result.profile))
        setDetailLoadedForAgentId(targetAgentId)
      } catch {
        // Keep preserved personaStatus on best-effort detail refresh failure.
      }
    },
    [adapter.profiles],
  )

  const refreshPersonaVersions = useCallback(
    async (targetAgentId: string) => {
      setVersionsLoading(true)
      try {
        const list = await adapter.profiles.listPersonaVersions(targetAgentId)
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgentId) return
        setVersions(list)
      } catch {
        // Leave prior version list intact if background refresh fails.
      } finally {
        if (mountedRef.current && currentAgentIdRef.current === targetAgentId) {
          setVersionsLoading(false)
        }
      }
    },
    [adapter.profiles],
  )

  // Reset per-agent UI state and load fresh profile + versions on agentId switch.
  useEffect(() => {
    versionDetailSeqRef.current += 1
    statusRefreshSeqRef.current += 1
    lastObservedSnapshotRef.current = null
    setLoadedProfile(null)
    setDetailLoadedForAgentId(null)
    setProfileBaseline(null)
    setExternalConflict(false)
    setActionError(null)
    setAvatarError(null)
    setAvatarImgFailed(false)
    setSavedNotice(null)
    setHistoryOpen(false)
    setSelectedVersionId(null)
    setSelectedVersionDetail(null)
    setConfirmRollbackVersionId(null)
    setConfirmRollbackBackupId(null)
    setDeleteConfirmOpen(false)
    setDeleteConfirmSlug('')
    setCopyCachedToManaged(true)

    if (!state.profilesAvailable) {
      setLoadingProfile(false)
      return
    }
    void loadAgentData(agentId, { hydrateForm: true })
  }, [agentId, loadAgentData, state.profilesAvailable])

  // Merge non-dirty external snapshot updates (e.g. from another window) while preserving
  // active user drafts and surfacing a non-destructive conflict banner on same-field edits.
  useEffect(() => {
    if (
      !snapshotProfile ||
      snapshotProfile.agentId !== agentId ||
      detailLoadedForAgentId !== agentId ||
      busyAction !== null
    ) {
      return
    }
    const curBase = baselineRef.current
    if (!curBase) return

    const curLoaded = loadedProfileRef.current
    if (
      curLoaded &&
      curLoaded.agentId === agentId &&
      typeof curLoaded.updatedAt === 'string' &&
      typeof snapshotProfile.updatedAt === 'string' &&
      snapshotProfile.updatedAt < curLoaded.updatedAt
    ) {
      return
    }

    const nextSnapBase = extractProfileBaseline(snapshotProfile)
    const prevObserved = lastObservedSnapshotRef.current
    if (!prevObserved || prevObserved.agentId !== agentId) {
      lastObservedSnapshotRef.current = {
        agentId,
        base: nextSnapBase,
        avatar: snapshotProfile.avatar,
      }
      return
    }
    if (
      baselinesEqual(prevObserved.base, nextSnapBase) &&
      prevObserved.avatar === snapshotProfile.avatar
    ) {
      return
    }

    lastObservedSnapshotRef.current = {
      agentId,
      base: nextSnapBase,
      avatar: snapshotProfile.avatar,
    }

    setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, snapshotProfile))

    const d = draftsRef.current
    const draftNorm: ProfileFormBaseline = {
      displayName: d.displayNameDraft.trim(),
      bio: d.bioDraft.trim(),
      homeGreeting: sanitizeHomeGreeting(d.homeGreetingDraft).trim(),
      accentColor: d.accentDraft.trim().toUpperCase(),
      defaultMode: d.defaultModeDraft,
      defaultWorkspace: d.defaultWorkspaceDraft.trim(),
      primaryModelKey: d.primaryModelKeyDraft,
      chatAllowedSkills: parseSkillList(d.chatAllowedSkillsDraft).join(','),
      blockedSkills: parseSkillList(d.blockedSkillsDraft).join(','),
    }

    let hadConflict = false
    let baselineChanged = false

    const applyField = <K extends keyof ProfileFormBaseline>(
      key: K,
      applyDraft: () => void,
    ): void => {
      if (nextSnapBase[key] === curBase[key]) return
      baselineChanged = true
      const isLocallyDirty = draftNorm[key] !== curBase[key]
      if (!isLocallyDirty) {
        applyDraft()
      } else if (draftNorm[key] !== nextSnapBase[key]) {
        hadConflict = true
      }
    }

    applyField('displayName', () => setDisplayNameDraft(snapshotProfile.displayName ?? ''))
    applyField('bio', () => setBioDraft(snapshotProfile.bio ?? ''))
    applyField('homeGreeting', () =>
      setHomeGreetingDraft(sanitizeHomeGreeting(snapshotProfile.homeGreeting ?? '')),
    )
    applyField('accentColor', () => setAccentDraft(snapshotProfile.accentColor ?? ''))
    applyField('defaultMode', () => setDefaultModeDraft(snapshotProfile.defaultMode ?? 'task'))
    applyField('defaultWorkspace', () =>
      setDefaultWorkspaceDraft(snapshotProfile.defaultWorkspace ?? ''),
    )
    applyField('primaryModelKey', () =>
      setPrimaryModelKeyDraft(serializeModelRoute(snapshotProfile.primaryModel)),
    )
    applyField('chatAllowedSkills', () =>
      setChatAllowedSkillsDraft(formatSkillList(snapshotProfile.skillFilter?.chatAllowedSkills)),
    )
    applyField('blockedSkills', () =>
      setBlockedSkillsDraft(formatSkillList(snapshotProfile.skillFilter?.blockedSkills)),
    )

    if (baselineChanged) {
      setProfileBaseline(nextSnapBase)
    }
    if (hadConflict) {
      setExternalConflict(true)
    }
  }, [agentId, busyAction, detailLoadedForAgentId, snapshotProfile])

  // Load model catalog once when idle.
  useEffect(() => {
    if (state.modelCatalogStatus === 'idle' && !catalogRequestedRef.current) {
      catalogRequestedRef.current = true
      void adapter.loadModelCatalog().catch(() => {
        // Handled by adapter state.
      })
    }
  }, [adapter, state.modelCatalogStatus])

  const effectiveProfile: ApsisAgentProfileSummaryLike | null =
    loadedProfile && loadedProfile.agentId === agentId ? loadedProfile : snapshotProfile

  // Reset image load error whenever the avatar source URL changes.
  useEffect(() => {
    setAvatarImgFailed(false)
  }, [effectiveProfile?.avatar])

  const isActiveAgent = state.activeAgentId === agentId
  const isDefaultAgent = agentId === state.defaultAgentId
  const isDetailLoaded = detailLoadedForAgentId === agentId && profileBaseline !== null
  const persistedTrack: 'managed' | 'external' =
    effectiveProfile?.personaSource?.kind === 'external' ? 'external' : 'managed'

  const personaStatus = useMemo(
    () =>
      normalizePersonaStatus(
        effectiveProfile?.personaStatus,
        effectiveProfile?.personaSource,
      ),
    [effectiveProfile?.personaSource, effectiveProfile?.personaStatus],
  )
  const statusBadge = personaStatusBadgeMeta(personaStatus.state)
  const hasOverlapWarning = hasAgentsMdOverlapWarning(personaStatus)

  // Dirty & validation tracking across Section 1 (identity) and Section 2 (runtime defaults)
  const dirtyFields = useMemo(() => {
    if (!isDetailLoaded || !profileBaseline) {
      return {
        displayName: false,
        bio: false,
        homeGreeting: false,
        accentColor: false,
        defaultMode: false,
        defaultWorkspace: false,
        primaryModel: false,
        chatAllowedSkills: false,
        blockedSkills: false,
        skillFilter: false,
      }
    }
    const normalizedAccent = normalizeHexColor(accentDraft)
    const chatAllowedDirty =
      parseSkillList(chatAllowedSkillsDraft).join(',') !== profileBaseline.chatAllowedSkills
    const blockedDirty =
      parseSkillList(blockedSkillsDraft).join(',') !== profileBaseline.blockedSkills
    return {
      displayName: displayNameDraft.trim() !== profileBaseline.displayName,
      bio: bioDraft.trim() !== profileBaseline.bio,
      homeGreeting:
        sanitizeHomeGreeting(homeGreetingDraft).trim() !== profileBaseline.homeGreeting,
      accentColor:
        normalizedAccent !== null &&
        normalizedAccent.toUpperCase() !== profileBaseline.accentColor,
      defaultMode: defaultModeDraft !== profileBaseline.defaultMode,
      defaultWorkspace: defaultWorkspaceDraft.trim() !== profileBaseline.defaultWorkspace,
      primaryModel: primaryModelKeyDraft !== profileBaseline.primaryModelKey,
      chatAllowedSkills: chatAllowedDirty,
      blockedSkills: blockedDirty,
      skillFilter: chatAllowedDirty || blockedDirty,
    }
  }, [
    accentDraft,
    bioDraft,
    blockedSkillsDraft,
    chatAllowedSkillsDraft,
    defaultModeDraft,
    defaultWorkspaceDraft,
    displayNameDraft,
    homeGreetingDraft,
    isDetailLoaded,
    primaryModelKeyDraft,
    profileBaseline,
  ])

  const section1Dirty =
    dirtyFields.displayName ||
    dirtyFields.bio ||
    dirtyFields.homeGreeting ||
    dirtyFields.accentColor
  const section2Dirty =
    dirtyFields.defaultMode ||
    dirtyFields.defaultWorkspace ||
    dirtyFields.primaryModel ||
    dirtyFields.skillFilter

  const isProfileDirty = section1Dirty || section2Dirty
  const isDisplayNameValid = displayNameDraft.trim().length > 0
  const isAccentValid = accentDraft.trim().length === 0 || isValidHexColor(accentDraft)
  const canSaveProfile =
    isDetailLoaded &&
    Boolean(effectiveProfile) &&
    isProfileDirty &&
    isDisplayNameValid &&
    isAccentValid &&
    busyAction === null

  const isPersonaDirty = personaDraft !== savedPersonaContent

  const hasSelectedModelInCatalog = useMemo(() => {
    if (!primaryModelKeyDraft) return true
    for (const group of state.modelCatalogGroups) {
      for (const model of group.models) {
        if (`${group.id}${MODEL_VALUE_SEPARATOR}${model.id}` === primaryModelKeyDraft) {
          return true
        }
      }
    }
    return false
  }, [primaryModelKeyDraft, state.modelCatalogGroups])

  const fallbackModelRoute = useMemo(
    () => (hasSelectedModelInCatalog ? null : parseModelRoute(primaryModelKeyDraft)),
    [hasSelectedModelInCatalog, primaryModelKeyDraft],
  )

  const selectedPresetHex = normalizeHexColor(accentDraft)
  const liveAccentCss = resolveAccentCssValue(accentDraft || effectiveProfile?.accentColor)
  const customDotStyle: CSSProperties | undefined =
    isValidHexColor(accentDraft) && liveAccentCss
      ? ({ '--apsis-swatch-color': liveAccentCss } as CSSProperties)
      : undefined
  const avatarTintStyle: CSSProperties | undefined = liveAccentCss
    ? ({ '--apsis-char-accent': liveAccentCss } as CSSProperties)
    : undefined

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------

  const handleSetActive = async (): Promise<void> => {
    const targetAgent = agentId
    setActionError(null)
    setBusyAction('set-active')
    try {
      await adapter.profiles.setActiveAgent(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'set-active' ? null : prev))
      }
    }
  }

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    const targetAgent = agentId
    setAvatarError(null)
    setActionError(null)
    setBusyAction('upload-avatar')
    try {
      const prepared = await prepareAvatarUploadPayload(file)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      const uploaded = await adapter.profiles.uploadAvatar({
        agentId: targetAgent,
        mimeType: prepared.mimeType,
        dataBase64: prepared.dataBase64,
      })
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, uploaded.profile))
      setAvatarImgFailed(false)
      void refreshProfileStatusSilently(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setAvatarError(mapAvatarError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'upload-avatar' ? null : prev))
      }
    }
  }

  const handleClearAvatar = async (): Promise<void> => {
    const targetAgent = agentId
    setAvatarError(null)
    setActionError(null)
    setBusyAction('clear-avatar')
    try {
      const updated = await adapter.profiles.updateProfile(targetAgent, { avatar: null })
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, updated))
      setAvatarImgFailed(false)
      void refreshProfileStatusSilently(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setAvatarError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'clear-avatar' ? null : prev))
      }
    }
  }

  const handleSaveProfile = async (): Promise<void> => {
    if (!effectiveProfile || !canSaveProfile) return
    const targetAgent = agentId

    const trimmedName = displayNameDraft.trim()
    const trimmedGreeting = sanitizeHomeGreeting(homeGreetingDraft).trim()
    const normalizedAccent = normalizeHexColor(accentDraft)
    const trimmedWorkspace = defaultWorkspaceDraft.trim()
    const parsedModel = parseModelRoute(primaryModelKeyDraft)
    const allowedSkills = parseSkillList(chatAllowedSkillsDraft)
    const blockedSkills = parseSkillList(blockedSkillsDraft)
    const nextSkillFilter: ApsisSkillFilterLike | null =
      allowedSkills.length > 0 || blockedSkills.length > 0
        ? {
            ...(allowedSkills.length > 0 ? { chatAllowedSkills: allowedSkills } : {}),
            ...(blockedSkills.length > 0 ? { blockedSkills } : {}),
          }
        : null

    // [P1-13] Send ONLY fields the user actually modified so concurrent edits to other
    // fields in another window are never clobbered.
    const patch: ApsisUpdateAgentProfileInputLike = {
      ...(dirtyFields.displayName ? { displayName: trimmedName } : {}),
      ...(dirtyFields.bio ? { bio: bioDraft.trim() } : {}),
      ...(dirtyFields.homeGreeting
        ? { homeGreeting: trimmedGreeting.length > 0 ? trimmedGreeting : null }
        : {}),
      ...(dirtyFields.accentColor && normalizedAccent ? { accentColor: normalizedAccent } : {}),
      ...(dirtyFields.defaultMode ? { defaultMode: defaultModeDraft } : {}),
      ...(dirtyFields.defaultWorkspace
        ? { defaultWorkspace: trimmedWorkspace.length > 0 ? trimmedWorkspace : null }
        : {}),
      ...(dirtyFields.primaryModel ? { primaryModel: parsedModel } : {}),
      ...(dirtyFields.skillFilter ? { skillFilter: nextSkillFilter } : {}),
    }

    if (Object.keys(patch).length === 0) return

    setActionError(null)
    setBusyAction('save-profile')

    try {
      const updated = await adapter.profiles.updateProfile(targetAgent, patch)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      const merged = mergeUpdatedProfilePreservingStatus(loadedProfileRef.current, updated)
      const savedBase = extractProfileBaseline(merged)
      setLoadedProfile(merged)
      setProfileBaseline(savedBase)
      setExternalConflict(false)
      hydrateDraftsFromProfile(merged)
      lastObservedSnapshotRef.current = {
        agentId: targetAgent,
        base: savedBase,
        avatar: merged.avatar,
      }
      flashSavedNotice('profile')
      void refreshProfileStatusSilently(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'save-profile' ? null : prev))
      }
    }
  }

  const applyPersonaReadResult = useCallback(
    (
      targetAgent: string,
      res: {
        readonly content: string
        readonly source: ApsisAgentProfileSummaryLike['personaSource']
        readonly status: ApsisAgentProfileSummaryLike['personaStatus']
      },
    ) => {
      setSavedPersonaContent(res.content)
      setPersonaDraft(res.content)
      const nextTrack = res.source?.kind === 'external' ? 'external' : 'managed'
      setPersonaTrackTab(nextTrack)
      if (res.source?.kind === 'external') {
        setExternalPathDraft(res.source.filePath ?? '')
      }
      setLoadedProfile(prev => {
        const base =
          prev && prev.agentId === targetAgent
            ? prev
            : (snapshotProfile ?? { agentId: targetAgent, displayName: targetAgent })
        return {
          ...base,
          ...(res.source ? { personaSource: res.source } : {}),
          ...(res.status ? { personaStatus: res.status } : {}),
        }
      })
    },
    [snapshotProfile],
  )

  const handleSaveManagedPersona = async (): Promise<void> => {
    const targetAgent = agentId
    setActionError(null)
    setBusyAction('save-persona')
    try {
      const res = await adapter.profiles.writeManagedPersona(targetAgent, personaDraft)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      applyPersonaReadResult(targetAgent, res)
      flashSavedNotice('persona')
      void refreshPersonaVersions(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'save-persona' ? null : prev))
      }
    }
  }

  const handleLinkExternalPersona = async (): Promise<void> => {
    const pathValue = externalPathDraft.trim()
    if (!pathValue) return
    const targetAgent = agentId
    setActionError(null)
    setBusyAction('link-external')
    try {
      const res = await adapter.profiles.linkExternalPersona(targetAgent, pathValue)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      applyPersonaReadResult(targetAgent, res)
      setHistoryOpen(false)
      setSelectedVersionId(null)
      setSelectedVersionDetail(null)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'link-external' ? null : prev))
      }
    }
  }

  const handleRefreshExternalPersona = async (): Promise<void> => {
    const targetAgent = agentId
    setActionError(null)
    setBusyAction('refresh-external')
    try {
      const res = await adapter.profiles.refreshExternalPersona(targetAgent)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      applyPersonaReadResult(targetAgent, res)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'refresh-external' ? null : prev))
      }
    }
  }

  const handleUnlinkExternalPersona = async (): Promise<void> => {
    const targetAgent = agentId
    setActionError(null)
    setBusyAction('unlink-external')
    try {
      const res = await adapter.profiles.unlinkExternalPersona(targetAgent, copyCachedToManaged)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      applyPersonaReadResult(targetAgent, res)
      void refreshPersonaVersions(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'unlink-external' ? null : prev))
      }
    }
  }

  const handleSelectVersion = async (versionId: string): Promise<void> => {
    const targetAgent = agentId
    const seq = ++versionDetailSeqRef.current
    setSelectedVersionId(versionId)
    setConfirmRollbackVersionId(null)
    setLoadingVersionDetail(true)
    setActionError(null)
    try {
      const detail = await adapter.profiles.getPersonaVersion(targetAgent, versionId)
      if (
        !mountedRef.current ||
        currentAgentIdRef.current !== targetAgent ||
        versionDetailSeqRef.current !== seq
      ) {
        return
      }
      setSelectedVersionDetail(detail)
    } catch (err) {
      if (
        mountedRef.current &&
        currentAgentIdRef.current === targetAgent &&
        versionDetailSeqRef.current === seq
      ) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (
        mountedRef.current &&
        currentAgentIdRef.current === targetAgent &&
        versionDetailSeqRef.current === seq
      ) {
        setLoadingVersionDetail(false)
      }
    }
  }

  const handleRollbackPersonaVersion = async (versionId: string): Promise<void> => {
    const targetAgent = agentId
    setActionError(null)
    setBusyAction(`rollback-version:${versionId}`)
    try {
      const res = await adapter.profiles.rollbackPersonaVersion(targetAgent, versionId)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      applyPersonaReadResult(targetAgent, res.persona)
      setConfirmRollbackVersionId(null)
      flashSavedNotice('persona')
      void refreshPersonaVersions(targetAgent)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === `rollback-version:${versionId}` ? null : prev))
      }
    }
  }

  const handleBackupCustomBundle = async (bundleId: string): Promise<void> => {
    setActionError(null)
    setBusyAction(`backup-bundle:${bundleId}`)
    try {
      await adapter.profiles.backupCustomBundle(bundleId)
    } catch (err) {
      if (mountedRef.current) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === `backup-bundle:${bundleId}` ? null : prev))
      }
    }
  }

  const handleRollbackCustomBundle = async (backupId: string): Promise<void> => {
    setActionError(null)
    setBusyAction(`rollback-bundle:${backupId}`)
    try {
      await adapter.profiles.rollbackCustomBundle(backupId)
      if (mountedRef.current) {
        setConfirmRollbackBackupId(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === `rollback-bundle:${backupId}` ? null : prev))
      }
    }
  }

  const handleDeleteAgent = async (): Promise<void> => {
    if (isDefaultAgent || deleteConfirmSlug.trim() !== agentId) return
    const targetAgent = agentId
    setActionError(null)
    setBusyAction('delete-agent')
    try {
      const res = await adapter.profiles.deleteProfile(targetAgent)
      if (!mountedRef.current) return
      setDeleteConfirmOpen(false)
      setDeleteConfirmSlug('')
      onAgentDeleted?.(res.activeAgentId)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'delete-agent' ? null : prev))
      }
    }
  }

  // -------------------------------------------------------------------------
  // Render guards
  // -------------------------------------------------------------------------

  if (!state.profilesAvailable) {
    return (
      <div className={css.root} data-testid="agent-profile-tab">
        <SettingsSectionHeader title={t('agentProfile.title')} subtitle={t('agentProfile.subtitle')} />
        <SettingsEmptyState message={t('memoryPage.unavailable.profiles')} />
      </div>
    )
  }

  if (loadingProfile && !effectiveProfile) {
    return (
      <div className={css.root} data-testid="agent-profile-tab">
        <SettingsSectionHeader title={t('agentProfile.title')} subtitle={t('agentProfile.subtitle')} />
        <SettingsEmptyState message={t('memoryPage.common.loading')} />
      </div>
    )
  }

  if (!effectiveProfile) {
    return (
      <div className={css.root} data-testid="agent-profile-tab">
        <SettingsSectionHeader title={t('agentProfile.title')} subtitle={t('agentProfile.subtitle')} />
        {loadError && (
          <SettingsBanner
            tone="danger"
            action={
              <SettingsButton
                size="sm"
                onClick={() => void loadAgentData(agentId, { hydrateForm: true })}
              >
                {t('memoryPage.common.retry')}
              </SettingsButton>
            }
          >
            {loadError}
          </SettingsBanner>
        )}
        <SettingsEmptyState message={t('memoryPage.common.empty')} />
      </div>
    )
  }

  const showAvatarImage = isImageAvatarUrl(effectiveProfile.avatar) && !avatarImgFailed
  const glyphText = computeAvatarGlyph(
    displayNameDraft || effectiveProfile.displayName,
    effectiveProfile.avatar,
    agentId,
  )
  const displayCharCount =
    personaTrackTab === 'managed' ? personaDraft.length : personaStatus.charCount

  return (
    <div className={css.root} data-testid="agent-profile-tab" data-agent-id={agentId}>
      <SettingsSectionHeader
        title={t('agentProfile.title')}
        subtitle={t('agentProfile.subtitle')}
      />

      {loadError && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() => void loadAgentData(agentId, { hydrateForm: true })}
            >
              {t('memoryPage.common.retry')}
            </SettingsButton>
          }
        >
          {loadError}
        </SettingsBanner>
      )}

      {actionError && <SettingsBanner tone="danger">{actionError}</SettingsBanner>}

      {externalConflict && (
        <SettingsBanner
          tone="warn"
          data-testid="agent-profile-external-conflict"
          action={
            <SettingsButton
              size="sm"
              disabled={busyAction !== null}
              data-testid="agent-profile-external-conflict-reload"
              onClick={() => void loadAgentData(agentId, { hydrateForm: true })}
            >
              {t('memoryPage.memories.casConflictReload')}
            </SettingsButton>
          }
        >
          <strong>{t('memoryPage.memories.casConflictTitle')}</strong>{' '}
          {t('memoryPage.memories.casConflictDesc')}
        </SettingsBanner>
      )}

      {/* ── Section 1: Identity & Home Presence Card ── */}
      <SettingsCard data-testid="agent-profile-identity-card">
        <div className={css.identityHeader}>
          <div
            className={cx(css.avatarPreview, !showAvatarImage && css.avatarPreviewTinted)}
            style={!showAvatarImage ? avatarTintStyle : undefined}
            data-testid="agent-profile-avatar-preview"
          >
            {showAvatarImage ? (
              <img
                src={effectiveProfile.avatar}
                alt={effectiveProfile.displayName}
                className={css.avatarImg}
                onError={() => setAvatarImgFailed(true)}
              />
            ) : (
              <span className={css.avatarGlyph} aria-hidden="true">
                {glyphText}
              </span>
            )}
          </div>

          <div className={css.identityMeta}>
            {!isActiveAgent && (
              <div className={css.identityTopRow}>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={busyAction !== null}
                  data-testid="agent-profile-set-active"
                  onClick={() => void handleSetActive()}
                >
                  {t('agentProfile.action.setActive')}
                </SettingsButton>
              </div>
            )}

            <div className={css.avatarActions}>
              <input
                ref={avatarInputRef}
                type="file"
                accept={AVATAR_ACCEPT_ATTRIBUTE}
                className={css.hiddenFileInput}
                data-testid="agent-profile-avatar-input"
                onChange={e => void handleAvatarFileChange(e)}
              />
              <SettingsButton
                size="sm"
                variant="default"
                disabled={busyAction !== null}
                data-testid="agent-profile-avatar-upload"
                onClick={() => avatarInputRef.current?.click()}
              >
                {busyAction === 'upload-avatar'
                  ? t('agentProfile.field.avatarUploading')
                  : effectiveProfile.avatar
                    ? t('agentProfile.field.avatarReplace')
                    : t('agentProfile.field.avatarUpload')}
              </SettingsButton>
              {effectiveProfile.avatar && (
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={busyAction !== null}
                  data-testid="agent-profile-avatar-clear"
                  onClick={() => void handleClearAvatar()}
                >
                  {t('agentProfile.field.avatarClear')}
                </SettingsButton>
              )}
            </div>

            {avatarError && (
              <p className={css.fieldError} role="alert" data-testid="agent-profile-avatar-error">
                {avatarError}
              </p>
            )}
          </div>
        </div>

        <SettingsRow
          label={t('agentProfile.field.displayName')}
          htmlFor={displayNameId}
          stacked
          control={
            <SettingsInput
              id={displayNameId}
              value={displayNameDraft}
              disabled={busyAction !== null}
              placeholder={t('agentProfile.field.displayNamePlaceholder')}
              data-testid="agent-profile-display-name"
              onChange={e => setDisplayNameDraft(e.target.value)}
            />
          }
        />

        <SettingsRow
          label={t('agentProfile.field.bio')}
          htmlFor={bioId}
          stacked
          control={
            <textarea
              id={bioId}
              className={css.textarea}
              rows={3}
              value={bioDraft}
              disabled={busyAction !== null}
              placeholder={t('agentProfile.field.bioPlaceholder')}
              data-testid="agent-profile-bio"
              onChange={e => setBioDraft(e.target.value)}
            />
          }
        />

        <SettingsRow
          label={t('agentProfile.field.homeGreeting')}
          htmlFor={greetingId}
          stacked
          control={
            <div className={css.greetingControl}>
              <SettingsInput
                id={greetingId}
                value={homeGreetingDraft}
                maxLength={MAX_HOME_GREETING_LENGTH}
                disabled={busyAction !== null}
                placeholder={t('agentProfile.field.homeGreetingPlaceholder')}
                data-testid="agent-profile-home-greeting"
                onChange={e => setHomeGreetingDraft(sanitizeHomeGreeting(e.target.value))}
              />
              <div className={css.counterLine} data-testid="agent-profile-greeting-counter">
                {t('agentProfile.field.homeGreetingCounter', {
                  count: homeGreetingDraft.length,
                  max: MAX_HOME_GREETING_LENGTH,
                })}
              </div>
            </div>
          }
        />

        <SettingsRow
          label={t('agentProfile.field.accentColor')}
          htmlFor={customHexId}
          stacked
          control={
            <div className={css.accentControl}>
              <div className={css.swatchRow}>
                <div
                  className={css.swatchGroup}
                  role="radiogroup"
                  aria-label={t('agentProfile.field.accentColor')}
                >
                  {AGENT_ACCENT_PRESETS.map(preset => {
                    const isSelected = selectedPresetHex === normalizeHexColor(preset.hex)
                    const swatchStyle = {
                      '--apsis-swatch-color': `var(${preset.tokenVar})`,
                    } as CSSProperties
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        aria-label={t(preset.labelKey)}
                        title={t(preset.labelKey)}
                        disabled={busyAction !== null}
                        className={cx(css.swatchBtn, isSelected && css.swatchBtnActive)}
                        style={swatchStyle}
                        data-testid={`agent-profile-swatch-${preset.id}`}
                        onClick={() => setAccentDraft(preset.hex)}
                      />
                    )
                  })}
                </div>

                <div className={css.customHexWrap}>
                  <span
                    className={css.customHexDot}
                    style={customDotStyle}
                    aria-hidden="true"
                  />
                  <SettingsInput
                    id={customHexId}
                    mono
                    maxLength={7}
                    value={accentDraft}
                    disabled={busyAction !== null}
                    placeholder={t('agentProfile.field.accentCustomPlaceholder')}
                    className={css.customHexInput}
                    data-testid="agent-profile-accent-input"
                    onChange={e => setAccentDraft(e.target.value)}
                  />
                </div>
              </div>

              {!isAccentValid && (
                <p className={css.fieldError} role="alert" data-testid="agent-profile-accent-error">
                  {t('agentProfile.field.accentInvalid')}
                </p>
              )}
            </div>
          }
        />

        <div className={css.cardFooter}>
          <div className={css.footerStatus}>
            {savedNotice === 'profile' && (
              <span data-testid="agent-profile-saved-badge">
                <SettingsBadge tone="success" dot>
                  {t('memoryPage.common.saved')}
                </SettingsBadge>
              </span>
            )}
          </div>
          <div className={css.actionGroup}>
            <SettingsButton
              variant={canSaveProfile ? 'primary' : 'default'}
              disabled={!canSaveProfile}
              data-testid="agent-profile-save"
              onClick={() => void handleSaveProfile()}
            >
              {busyAction === 'save-profile'
                ? t('memoryPage.common.saving')
                : t('agentProfile.action.saveProfile')}
            </SettingsButton>
          </div>
        </div>
      </SettingsCard>

      {/* ── Section 2: Defaults & Model Card ── */}
      <SettingsCard data-testid="agent-profile-defaults-card">
        <SettingsRow
          label={t('agentProfile.field.defaultMode')}
          control={
            <SettingsSegment<ApsisAgentDefaultMode>
              value={defaultModeDraft}
              disabled={busyAction !== null}
              ariaLabel={t('agentProfile.field.defaultMode')}
              options={[
                { value: 'chat', label: t('chat.mode.chat') },
                { value: 'task', label: t('chat.mode.task') },
              ]}
              onChange={setDefaultModeDraft}
            />
          }
        />

        <SettingsRow
          label={t('agentProfile.field.defaultWorkspace')}
          htmlFor={workspaceId}
          stacked
          control={
            <SettingsInput
              id={workspaceId}
              mono
              value={defaultWorkspaceDraft}
              disabled={busyAction !== null}
              placeholder={t('agentProfile.field.defaultWorkspacePlaceholder')}
              data-testid="agent-profile-workspace"
              onChange={e => setDefaultWorkspaceDraft(e.target.value)}
            />
          }
        />

        <SettingsRow
          label={t('agentProfile.field.primaryModel')}
          description={
            state.modelCatalogStatus === 'loading'
              ? t('agentProfile.field.primaryModelLoading')
              : undefined
          }
          htmlFor={primaryModelId}
          stacked
          control={
            <SettingsSelect
              id={primaryModelId}
              value={primaryModelKeyDraft}
              disabled={busyAction !== null}
              aria-label={t('agentProfile.field.primaryModel')}
              data-testid="agent-profile-primary-model"
              onChange={e => setPrimaryModelKeyDraft(e.target.value)}
            >
              <option value="">{t('agentProfile.field.primaryModelFollowDefault')}</option>
              {fallbackModelRoute && (
                <option value={primaryModelKeyDraft}>
                  {`${fallbackModelRoute.provider} / ${fallbackModelRoute.model}`}
                </option>
              )}
              {state.modelCatalogGroups.map(group => (
                <optgroup key={group.id} label={group.name}>
                  {group.models.map(model => {
                    const value = `${group.id}${MODEL_VALUE_SEPARATOR}${model.id}`
                    return (
                      <option key={value} value={value}>
                        {`${group.id} / ${model.id}`}
                      </option>
                    )
                  })}
                </optgroup>
              ))}
            </SettingsSelect>
          }
        />

        <SettingsDisclosure label={t('settings.common.advancedToggle')}>
          <div className={settingsControlsCss.fieldGrid}>
            <div className={settingsControlsCss.fieldCell}>
              <label className={settingsControlsCss.fieldCellLabel} htmlFor={chatAllowedSkillsId}>
                <code className={css.fieldKey}>chatAllowedSkills</code>
              </label>
              <SettingsInput
                id={chatAllowedSkillsId}
                mono
                value={chatAllowedSkillsDraft}
                disabled={busyAction !== null}
                aria-label="chatAllowedSkills"
                data-testid="agent-profile-chat-allowed-skills"
                onChange={e => setChatAllowedSkillsDraft(e.target.value)}
              />
            </div>

            <div className={settingsControlsCss.fieldCell}>
              <label className={settingsControlsCss.fieldCellLabel} htmlFor={blockedSkillsId}>
                <code className={css.fieldKey}>blockedSkills</code>
              </label>
              <SettingsInput
                id={blockedSkillsId}
                mono
                value={blockedSkillsDraft}
                disabled={busyAction !== null}
                aria-label="blockedSkills"
                data-testid="agent-profile-blocked-skills"
                onChange={e => setBlockedSkillsDraft(e.target.value)}
              />
            </div>
          </div>
        </SettingsDisclosure>

        {section2Dirty && (
          <div className={css.cardFooter}>
            <div className={css.footerStatus} />
            <div className={css.actionGroup}>
              <SettingsButton
                size="sm"
                variant="default"
                disabled={!canSaveProfile}
                data-testid="agent-profile-defaults-save"
                onClick={() => void handleSaveProfile()}
              >
                {busyAction === 'save-profile'
                  ? t('memoryPage.common.saving')
                  : t('agentProfile.action.saveProfile')}
              </SettingsButton>
            </div>
          </div>
        )}
      </SettingsCard>

      {/* ── Section 2B: Partner-Linked Autonomous Triggers Card ── */}
      {(() => {
        const partnerTriggers = (state.triggersSnapshot?.rules ?? []).filter(
          rule => rule.agentId === agentId,
        )
        return (
          <SettingsCard
            title={t('agentProfile.triggers.title')}
            description={t('agentProfile.triggers.desc')}
            actions={
              adapter.openTriggersSettings && (
                <SettingsButton
                  size="sm"
                  data-testid="agent-profile-manage-triggers"
                  onClick={() => adapter.openTriggersSettings?.(agentId)}
                >
                  {t('agentProfile.triggers.manageInSettings')}
                </SettingsButton>
              )
            }
            data-testid="agent-profile-triggers-card"
          >
            {triggerToggleError && (
              <SettingsBanner tone="danger" data-testid="agent-profile-triggers-error">
                {triggerToggleError}
              </SettingsBanner>
            )}
            {state.triggersAvailable === false ? (
              <SettingsEmptyState message={t('agentProfile.triggers.unavailable')} />
            ) : partnerTriggers.length === 0 ? (
              <SettingsEmptyState message={t('agentProfile.triggers.empty')} />
            ) : (
              partnerTriggers.map(rule => (
                <SettingsRow
                  key={rule.id}
                  label={rule.name}
                  description={
                    rule.nextRunAt
                      ? t('triggers.rules.nextRun', {
                          time: formatDateTime(rule.nextRunAt, locale),
                        })
                      : rule.lastSummary ?? t(`triggers.kind.${rule.kind}` as ApsisShellLocaleKey)
                  }
                  control={
                    <SettingsToggle
                      checked={rule.enabled}
                      disabled={
                        !adapter.toggleTriggerRule ||
                        busyAction !== null ||
                        togglingTriggerIds.has(rule.id)
                      }
                      ariaLabel={rule.name}
                      data-testid={`agent-profile-trigger-toggle-${rule.id}`}
                      onChange={next => {
                        void handleTogglePartnerTrigger(rule.id, next)
                      }}
                    />
                  }
                />
              ))
            )}
          </SettingsCard>
        )
      })()}

      {/* ── Section 3: Persona Source (SOUL.md vs External .md) Card ── */}
      <SettingsCard
        title={t('agentProfile.persona.title')}
        actions={
          <SettingsSegment<'managed' | 'external'>
            value={personaTrackTab}
            disabled={busyAction !== null}
            ariaLabel={t('agentProfile.persona.title')}
            options={[
              { value: 'managed', label: t('agentProfile.persona.modeManaged') },
              { value: 'external', label: t('agentProfile.persona.modeExternal') },
            ]}
            onChange={setPersonaTrackTab}
          />
        }
        data-testid="agent-profile-persona-card"
      >
        <div className={css.personaMetaStrip}>
          <div className={css.personaMetaGroup}>
            <SettingsBadge tone={statusBadge.tone} dot>
              {t(statusBadge.labelKey)}
            </SettingsBadge>
            <span className={css.metaText}>
              {t('memoryPage.common.charsCount', { count: displayCharCount })}
            </span>
          </div>
          <div className={css.personaMetaGroup}>
            {personaStatus.targetFilePath && (
              <span className={css.metaMono}>
                {t('agentProfile.persona.targetFile', { path: personaStatus.targetFilePath })}
              </span>
            )}
            {personaStatus.lastSyncedAt && (
              <span className={css.metaText}>
                {t('agentProfile.persona.lastSynced', {
                  time: formatDateTime(personaStatus.lastSyncedAt, locale),
                })}
              </span>
            )}
          </div>
        </div>

        {personaTrackTab === 'managed' ? (
          <>
            {persistedTrack === 'external' && (
              <div className={css.unlinkBar} data-testid="agent-persona-switch-to-managed">
                <label className={css.checkboxLabel}>
                  <input
                    type="checkbox"
                    className={css.checkbox}
                    checked={copyCachedToManaged}
                    disabled={busyAction !== null}
                    onChange={e => setCopyCachedToManaged(e.target.checked)}
                  />
                  <span>{t('agentProfile.persona.unlinkKeepCopy')}</span>
                </label>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={busyAction !== null}
                  onClick={() => void handleUnlinkExternalPersona()}
                >
                  {copyCachedToManaged
                    ? t('agentProfile.persona.unlinkKeepCopy')
                    : t('agentProfile.persona.unlinkPlain')}
                </SettingsButton>
              </div>
            )}

            <textarea
              id={managedPersonaId}
              className={css.personaEditor}
              value={personaDraft}
              disabled={busyAction !== null}
              aria-label={t('agentProfile.persona.modeManaged')}
              placeholder={t('agentProfile.persona.managedPlaceholder')}
              data-testid="agent-persona-managed-editor"
              onChange={e => setPersonaDraft(e.target.value)}
            />

            <div className={css.cardFooter}>
              <div className={css.footerStatus}>
                <span className={css.metaText} data-testid="agent-persona-char-count">
                  {t('memoryPage.common.charsCount', { count: personaDraft.length })}
                </span>
                {savedNotice === 'persona' && (
                  <SettingsBadge tone="success" dot>
                    {t('memoryPage.common.saved')}
                  </SettingsBadge>
                )}
              </div>

              <div className={css.actionGroup}>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={busyAction !== null}
                  data-testid="agent-persona-history-toggle"
                  onClick={() => {
                    const next = !historyOpen
                    setHistoryOpen(next)
                    if (next) {
                      void refreshPersonaVersions(agentId)
                    }
                  }}
                >
                  {t('agentProfile.persona.historyButton', { count: versions.length })}
                </SettingsButton>

                <SettingsButton
                  variant={
                    (isPersonaDirty || persistedTrack !== 'managed') && !canSaveProfile
                      ? 'primary'
                      : 'default'
                  }
                  disabled={
                    busyAction !== null || (!isPersonaDirty && persistedTrack === 'managed')
                  }
                  data-testid="agent-persona-save"
                  onClick={() => void handleSaveManagedPersona()}
                >
                  {busyAction === 'save-persona'
                    ? t('memoryPage.common.saving')
                    : t('agentProfile.persona.saveManaged')}
                </SettingsButton>
              </div>
            </div>

            {historyOpen && (
              <div className={css.historyPanel} data-testid="agent-persona-history-panel">
                <div className={css.historyHeader}>
                  <h4 className={css.subHeading}>{t('agentProfile.persona.historyTitle')}</h4>
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setHistoryOpen(false)}
                  >
                    {t('memoryPage.common.close')}
                  </SettingsButton>
                </div>

                {versionsLoading && versions.length === 0 ? (
                  <SettingsEmptyState message={t('memoryPage.common.loading')} />
                ) : versions.length === 0 ? (
                  <SettingsEmptyState message={t('agentProfile.persona.historyEmpty')} />
                ) : (
                  <ul className={css.historyList}>
                    {versions.map(version => {
                      const isSelected = selectedVersionId === version.versionId
                      return (
                        <li
                          key={version.versionId}
                          className={cx(css.historyItem, isSelected && css.historyItemSelected)}
                        >
                          <div className={css.historyItemMain}>
                            <div className={css.historyItemMeta}>
                              <SettingsBadge tone="neutral">
                                {t(versionReasonLabelKey(version.reason))}
                              </SettingsBadge>
                              <span className={css.metaText}>
                                {formatDateTime(version.createdAt, locale)}
                              </span>
                              <span className={css.metaText}>
                                {t('memoryPage.common.charsCount', { count: version.charCount })}
                              </span>
                            </div>
                            <span className={css.historyPreviewText}>
                              {version.preview || t('memoryPage.common.empty')}
                            </span>
                          </div>
                          <SettingsButton
                            size="sm"
                            variant="ghost"
                            disabled={busyAction !== null}
                            data-testid={`agent-persona-version-${version.versionId}`}
                            onClick={() => void handleSelectVersion(version.versionId)}
                          >
                            {t('agentProfile.persona.historyPreview')}
                          </SettingsButton>
                        </li>
                      )
                    })}
                  </ul>
                )}

                {loadingVersionDetail && (
                  <SettingsEmptyState message={t('memoryPage.common.loading')} />
                )}

                {!loadingVersionDetail && selectedVersionDetail && (
                  <div className={css.versionDetailPane} data-testid="agent-persona-version-detail">
                    <div className={css.versionDetailHeader}>
                      <div className={css.personaMetaGroup}>
                        <code className={css.slugBadge}>
                          {selectedVersionDetail.version.versionId}
                        </code>
                        <span className={css.metaText}>
                          {formatDateTime(selectedVersionDetail.version.createdAt, locale)}
                        </span>
                        <span className={css.metaText}>
                          {t('memoryPage.common.charsCount', {
                            count: selectedVersionDetail.version.charCount,
                          })}
                        </span>
                      </div>

                      {confirmRollbackVersionId !== selectedVersionDetail.version.versionId && (
                        <SettingsButton
                          size="sm"
                          variant="default"
                          disabled={busyAction !== null}
                          data-testid="agent-persona-version-rollback-trigger"
                          onClick={() =>
                            setConfirmRollbackVersionId(selectedVersionDetail.version.versionId)
                          }
                        >
                          {t('agentProfile.persona.historyRollback')}
                        </SettingsButton>
                      )}
                    </div>

                    {confirmRollbackVersionId === selectedVersionDetail.version.versionId && (
                      <div className={css.confirmBar} role="alert">
                        <span>
                          {t('agentProfile.persona.historyConfirmRollback', {
                            versionId: selectedVersionDetail.version.versionId,
                          })}
                        </span>
                        <div className={css.actionGroup}>
                          <SettingsButton
                            size="sm"
                            variant="default"
                            disabled={busyAction !== null}
                            data-testid="agent-persona-version-rollback-confirm"
                            onClick={() =>
                              void handleRollbackPersonaVersion(
                                selectedVersionDetail.version.versionId,
                              )
                            }
                          >
                            {t('memoryPage.common.confirm')}
                          </SettingsButton>
                          <SettingsButton
                            size="sm"
                            variant="ghost"
                            disabled={busyAction !== null}
                            onClick={() => setConfirmRollbackVersionId(null)}
                          >
                            {t('memoryPage.common.cancel')}
                          </SettingsButton>
                        </div>
                      </div>
                    )}

                    <pre className={css.readonlyPreview}>
                      {selectedVersionDetail.content || t('memoryPage.common.empty')}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {hasOverlapWarning && (
              <SettingsBanner tone="warn">
                <div data-testid="agent-persona-overlap-warning">
                  <strong>{t('agentProfile.persona.overlapWarningTitle')}</strong>
                  {personaStatus.warning ? ` — ${personaStatus.warning}` : ''}
                </div>
              </SettingsBanner>
            )}

            <SettingsRow
              label={t('agentProfile.persona.externalPathLabel')}
              htmlFor={externalPathId}
              stacked
              control={
                <div className={css.externalPathRow}>
                  <SettingsInput
                    id={externalPathId}
                    mono
                    value={externalPathDraft}
                    disabled={busyAction !== null}
                    placeholder={t('agentProfile.persona.externalPathPlaceholder')}
                    className={css.externalPathInput}
                    data-testid="agent-persona-external-path"
                    onChange={e => setExternalPathDraft(e.target.value)}
                  />
                  <SettingsButton
                    variant="default"
                    disabled={busyAction !== null || externalPathDraft.trim().length === 0}
                    data-testid="agent-persona-link-external"
                    onClick={() => void handleLinkExternalPersona()}
                  >
                    {t('agentProfile.persona.linkExternal')}
                  </SettingsButton>
                </div>
              }
            />

            {persistedTrack === 'external' && (
              <>
                <div className={css.unlinkBar}>
                  <div className={css.actionGroup}>
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={busyAction !== null}
                      data-testid="agent-persona-refresh-external"
                      onClick={() => void handleRefreshExternalPersona()}
                    >
                      {t('agentProfile.persona.refreshExternal')}
                    </SettingsButton>
                  </div>

                  <div className={css.actionGroup}>
                    <label className={css.checkboxLabel}>
                      <input
                        type="checkbox"
                        className={css.checkbox}
                        checked={copyCachedToManaged}
                        disabled={busyAction !== null}
                        data-testid="agent-persona-unlink-copy"
                        onChange={e => setCopyCachedToManaged(e.target.checked)}
                      />
                      <span>{t('agentProfile.persona.unlinkCopyCheckbox')}</span>
                    </label>
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={busyAction !== null}
                      data-testid="agent-persona-unlink-external"
                      onClick={() => void handleUnlinkExternalPersona()}
                    >
                      {t('agentProfile.persona.unlinkSwitchAction')}
                    </SettingsButton>
                  </div>
                </div>

                <SettingsDisclosure label={t('agentProfile.persona.externalPreviewTitle')}>
                  <pre className={css.readonlyPreview} data-testid="agent-persona-external-preview">
                    {savedPersonaContent || t('memoryPage.common.empty')}
                  </pre>
                </SettingsDisclosure>
              </>
            )}
          </>
        )}
      </SettingsCard>

      {/* ── Section 4: Custom Mode Presets & Bundle Backups (Collapsed by Default) ── */}
      <SettingsCard
        title={t('agentProfile.presets.title')}
        description={t('agentProfile.presets.subtitle')}
        data-testid="agent-profile-presets-card"
      >
        <SettingsDisclosure label={t('settings.common.advancedToggle')} defaultOpen={false}>
          <div className={css.presetSubSection}>
            {state.availablePresets.length === 0 ? (
              <SettingsEmptyState message={t('agentProfile.presets.empty')} />
            ) : (
              <ul className={css.flatList}>
                {state.availablePresets.map(preset => (
                  <li key={preset.presetId} className={css.flatRow}>
                    <div className={css.flatRowMain}>
                      <div className={css.flatRowTitleLine}>
                        <span className={css.flatRowTitle}>{preset.name || preset.presetId}</span>
                        <code className={css.slugBadge}>{preset.presetId}</code>
                        <SettingsBadge tone="neutral">
                          {t(modeKindLabelKey(preset.modeKind))}
                        </SettingsBadge>
                        {preset.isDefault && (
                          <SettingsBadge tone="neutral">
                            {t('memoryPage.common.activeBadge')}
                          </SettingsBadge>
                        )}
                        {preset.broken && (
                          <SettingsBadge tone="danger">
                            {t('agentProfile.presets.brokenBadge')}
                          </SettingsBadge>
                        )}
                      </div>
                      {preset.description && (
                        <span className={css.metaText}>{preset.description}</span>
                      )}
                      {preset.broken && <span className={css.fieldError}>{preset.broken}</span>}
                    </div>

                    {preset.modeKind === 'custom' && (
                      <SettingsButton
                        size="sm"
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() => void handleBackupCustomBundle(preset.presetId)}
                      >
                        {t('agentProfile.presets.backupAction')}
                      </SettingsButton>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className={css.presetSubSection}>
            <h4 className={css.subHeading}>{t('agentProfile.presets.backupsTitle')}</h4>
            {state.customBundleBackups.length === 0 ? (
              <SettingsEmptyState message={t('agentProfile.presets.backupsEmpty')} />
            ) : (
              <ul className={css.flatList}>
                {state.customBundleBackups.map(backup => {
                  const isConfirming = confirmRollbackBackupId === backup.backupId
                  return (
                    <li key={backup.backupId} className={css.flatRow}>
                      <div className={css.flatRowMain}>
                        <div className={css.flatRowTitleLine}>
                          <span className={css.flatRowTitle}>{backup.bundleId}</span>
                          <code className={css.slugBadge}>{backup.backupId}</code>
                          <span className={css.metaText}>
                            {formatDateTime(backup.createdAt, locale)}
                          </span>
                        </div>
                        {backup.note && <span className={css.metaText}>{backup.note}</span>}
                      </div>

                      <div className={css.actionGroup}>
                        {isConfirming ? (
                          <>
                            <SettingsButton
                              size="sm"
                              variant="default"
                              disabled={busyAction !== null}
                              data-testid={`agent-bundle-rollback-confirm-${backup.backupId}`}
                              onClick={() => void handleRollbackCustomBundle(backup.backupId)}
                            >
                              {t('memoryPage.common.confirm')}
                            </SettingsButton>
                            <SettingsButton
                              size="sm"
                              variant="ghost"
                              disabled={busyAction !== null}
                              onClick={() => setConfirmRollbackBackupId(null)}
                            >
                              {t('memoryPage.common.cancel')}
                            </SettingsButton>
                          </>
                        ) : (
                          <SettingsButton
                            size="sm"
                            variant="default"
                            disabled={busyAction !== null}
                            data-testid={`agent-bundle-rollback-${backup.backupId}`}
                            onClick={() => setConfirmRollbackBackupId(backup.backupId)}
                          >
                            {t('agentProfile.presets.rollbackBackup')}
                          </SettingsButton>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </SettingsDisclosure>
      </SettingsCard>

      {/* ── Section 5: Danger Zone (Compact Footer Row) ── */}
      <SettingsCard data-testid="agent-profile-danger-zone">
        <SettingsRow
          label={t('agentProfile.danger.title')}
          description={
            isDefaultAgent
              ? t('agentProfile.danger.defaultProtected')
              : t('agentProfile.danger.desc')
          }
          control={
            <SettingsButton
              size="sm"
              variant="danger"
              disabled={isDefaultAgent || busyAction !== null}
              data-testid="agent-profile-delete-trigger"
              onClick={() => {
                setDeleteConfirmOpen(prev => !prev)
                setDeleteConfirmSlug('')
              }}
            >
              {t('agentProfile.danger.deleteButton')}
            </SettingsButton>
          }
        />

        {deleteConfirmOpen && !isDefaultAgent && (
          <div className={css.dangerConfirmBox} role="alert" data-testid="agent-profile-delete-confirm">
            <p className={css.dangerConfirmTitle}>
              {t('agentProfile.danger.confirmTitle', { name: effectiveProfile.displayName })}
            </p>
            <p className={css.dangerConfirmDesc}>{t('agentProfile.danger.desc')}</p>
            <p className={css.dangerConfirmDesc}>
              {t('agentProfile.danger.confirmDesc', { agentId })}
            </p>
            <div className={css.dangerConfirmControls}>
              <SettingsInput
                id={deleteConfirmId}
                mono
                value={deleteConfirmSlug}
                disabled={busyAction !== null}
                aria-label={t('agentProfile.danger.confirmDesc', { agentId })}
                placeholder={t('agentProfile.danger.confirmPlaceholder', { agentId })}
                className={css.dangerConfirmInput}
                data-testid="agent-profile-delete-input"
                onChange={e => setDeleteConfirmSlug(e.target.value)}
              />
              <SettingsButton
                size="sm"
                variant="danger"
                disabled={deleteConfirmSlug.trim() !== agentId || busyAction !== null}
                data-testid="agent-profile-delete-submit"
                onClick={() => void handleDeleteAgent()}
              >
                {t('agentProfile.danger.confirmSubmit')}
              </SettingsButton>
              <SettingsButton
                size="sm"
                variant="ghost"
                disabled={busyAction !== null}
                onClick={() => {
                  setDeleteConfirmOpen(false)
                  setDeleteConfirmSlug('')
                }}
              >
                {t('memoryPage.common.cancel')}
              </SettingsButton>
            </div>
          </div>
        )}
      </SettingsCard>
    </div>
  )
}
