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
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsSegment,
  SettingsSelect,
  type SettingsBadgeProps,
} from '../../settings/components/SettingsControls.js'
import type { ApsisDesktopBridgeLike } from '../../settings/types.js'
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
  type ApsisAgentProfileSummaryLike,
  type ApsisGrowthProposalSummaryLike,
  type ApsisManagedPersonaVersionDetailLike,
  type ApsisManagedPersonaVersionReason,
  type ApsisManagedPersonaVersionSummaryLike,
  type ApsisMemoryPageAdapter,
  type ApsisModelRouteConfigLike,
  type ApsisPersonaStatusState,
  type ApsisPersonaVersionBackupSummaryLike,
  type ApsisUpdateAgentProfileInputLike,
} from '../types.js'
import css from './AgentProfileTab.module.css'

export interface AgentProfileTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
  readonly onAgentDeleted?: (fallbackAgentId: string) => void
  readonly onDirtyChange?: (dirty: boolean) => void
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

interface ProfileFormBaseline {
  readonly displayName: string
  readonly bio: string
  readonly homeGreeting: string
  readonly accentColor: string
  readonly primaryModelKey: string
}

function extractProfileBaseline(profile: ApsisAgentProfileSummaryLike): ProfileFormBaseline {
  return {
    displayName: (profile.displayName ?? '').trim(),
    bio: (profile.bio ?? '').trim(),
    homeGreeting: sanitizeHomeGreeting(profile.homeGreeting ?? '').trim(),
    accentColor: (profile.accentColor ?? '').trim().toUpperCase(),
    primaryModelKey: serializeModelRoute(profile.primaryModel),
  }
}

function baselinesEqual(a: ProfileFormBaseline, b: ProfileFormBaseline): boolean {
  return (
    a.displayName === b.displayName &&
    a.bio === b.bio &&
    a.homeGreeting === b.homeGreeting &&
    a.accentColor === b.accentColor &&
    a.primaryModelKey === b.primaryModelKey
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
  onDirtyChange,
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

  const desktopBridge = (globalThis as { apsisDesktop?: ApsisDesktopBridgeLike }).apsisDesktop
  const canPickFile = typeof desktopBridge?.pickFile === 'function'

  // Loaded profile & baseline
  const [loadedProfile, setLoadedProfile] = useState<ApsisAgentProfileSummaryLike | null>(null)
  const [detailLoadedForAgentId, setDetailLoadedForAgentId] = useState<string | null>(null)
  const [profileBaseline, setProfileBaseline] = useState<ProfileFormBaseline | null>(null)
  const [externalConflict, setExternalConflict] = useState(false)
  const [loadingProfile, setLoadingProfile] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Editable profile drafts
  const [displayNameDraft, setDisplayNameDraft] = useState('')
  const [bioDraft, setBioDraft] = useState('')
  const [homeGreetingDraft, setHomeGreetingDraft] = useState('')
  const [accentDraft, setAccentDraft] = useState('')
  const [primaryModelKeyDraft, setPrimaryModelKeyDraft] = useState('')

  // Avatar state
  const [avatarImgFailed, setAvatarImgFailed] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)

  // Persona & history state
  const [personaTrackTab, setPersonaTrackTab] = useState<'managed' | 'external'>('managed')
  const [savedPersonaContent, setSavedPersonaContent] = useState('')
  const [personaDraft, setPersonaDraft] = useState('')
  const [externalPathDraft, setExternalPathDraft] = useState('')
  const [copyCachedToManaged, setCopyCachedToManaged] = useState(false)
  const [pickingFile, setPickingFile] = useState(false)
  const [versions, setVersions] = useState<readonly ApsisManagedPersonaVersionSummaryLike[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null)
  const [selectedVersionDetail, setSelectedVersionDetail] =
    useState<ApsisManagedPersonaVersionDetailLike | null>(null)
  const [loadingVersionDetail, setLoadingVersionDetail] = useState(false)
  const [confirmRollbackVersionId, setConfirmRollbackVersionId] = useState<string | null>(null)

  // AI persona suggestions banner (hidden when 0)
  const [suggestionsExpanded, setSuggestionsExpanded] = useState(false)
  const [growthBackups, setGrowthBackups] = useState<readonly ApsisPersonaVersionBackupSummaryLike[]>([])
  const [confirmRollbackGrowthId, setConfirmRollbackGrowthId] = useState<string | null>(null)

  // Danger zone delete confirmation
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [deleteConfirmSlug, setDeleteConfirmSlug] = useState('')

  // Busy & feedback state
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [savedNoticeVisible, setSavedNoticeVisible] = useState(false)

  // Lifecycle & scroll refs
  const mountedRef = useRef(true)
  const currentAgentIdRef = useRef(agentId)
  currentAgentIdRef.current = agentId
  const loadSeqRef = useRef(0)
  const statusRefreshSeqRef = useRef(0)
  const versionDetailSeqRef = useRef(0)
  const catalogRequestedRef = useRef(false)
  const savedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const historyPanelRef = useRef<HTMLDivElement | null>(null)
  const versionDetailRef = useRef<HTMLDivElement | null>(null)
  const loadedProfileRef = useRef<ApsisAgentProfileSummaryLike | null>(loadedProfile)
  loadedProfileRef.current = loadedProfile
  const snapshotProfileRef = useRef<ApsisAgentProfileSummaryLike | null>(snapshotProfile)
  snapshotProfileRef.current = snapshotProfile
  const baselineRef = useRef<ProfileFormBaseline | null>(profileBaseline)
  baselineRef.current = profileBaseline
  const personaDraftRef = useRef(personaDraft)
  personaDraftRef.current = personaDraft
  const savedPersonaContentRef = useRef(savedPersonaContent)
  savedPersonaContentRef.current = savedPersonaContent
  const lastObservedSnapshotRef = useRef<{
    readonly agentId: string
    readonly base: ProfileFormBaseline
    readonly avatar?: string
    readonly personaKey: string
  } | null>(null)
  const serializePersonaSourceKey = (
    src: ApsisAgentProfileSummaryLike['personaSource'],
  ): string =>
    src?.kind === 'external' ? `external:${(src.filePath ?? '').trim()}` : 'managed'
  const draftsRef = useRef({
    displayNameDraft,
    bioDraft,
    homeGreetingDraft,
    accentDraft,
    primaryModelKeyDraft,
  })
  draftsRef.current = {
    displayNameDraft,
    bioDraft,
    homeGreetingDraft,
    accentDraft,
    primaryModelKeyDraft,
  }

  // Accessibility IDs
  const displayNameId = useId()
  const bioId = useId()
  const greetingId = useId()
  const customHexId = useId()
  const primaryModelId = useId()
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

  const flashSavedNotice = useCallback(() => {
    if (savedNoticeTimerRef.current !== null) {
      clearTimeout(savedNoticeTimerRef.current)
    }
    setSavedNoticeVisible(true)
    savedNoticeTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setSavedNoticeVisible(false)
      }
    }, SAVED_NOTICE_DURATION_MS)
  }, [])

  const hydrateDraftsFromProfile = useCallback((profile: ApsisAgentProfileSummaryLike) => {
    setDisplayNameDraft(profile.displayName ?? '')
    setBioDraft(profile.bio ?? '')
    setHomeGreetingDraft(sanitizeHomeGreeting(profile.homeGreeting ?? ''))
    setAccentDraft(profile.accentColor ?? '')
    setPrimaryModelKeyDraft(serializeModelRoute(profile.primaryModel))
    const nextTrack = profile.personaSource?.kind === 'external' ? 'external' : 'managed'
    setPersonaTrackTab(nextTrack)
    setExternalPathDraft(
      profile.personaSource?.kind === 'external' ? (profile.personaSource.filePath ?? '') : '',
    )
  }, [])

  const loadAgentData = useCallback(
    async (
      targetAgentId: string,
      options: { readonly hydrateForm: boolean; readonly syncPersonaDraftIfClean?: boolean },
    ) => {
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
        const wasPersonaClean = personaDraftRef.current === savedPersonaContentRef.current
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
            personaKey: serializePersonaSourceKey(
              snap && snap.agentId === targetAgentId ? snap.personaSource : result.profile.personaSource,
            ),
          }
        } else if (options.syncPersonaDraftIfClean) {
          if (wasPersonaClean) {
            setPersonaDraft(content)
          } else if (content !== personaDraftRef.current) {
            setExternalConflict(true)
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
        // Keep preserved personaStatus on best-effort refresh failure.
      }
    },
    [adapter.profiles],
  )

  const refreshPersonaVersions = useCallback(
    async (targetAgentId: string) => {
      setVersionsLoading(true)
      try {
        const [list, gBackups] = await Promise.all([
          adapter.profiles.listPersonaVersions(targetAgentId),
          state.memoryAvailable
            ? adapter.memory.listGrowthPersonaVersions(targetAgentId).catch(() => [])
            : Promise.resolve([]),
        ])
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgentId) return
        setVersions(list)
        setGrowthBackups(gBackups)
      } catch {
        // Leave prior version list intact.
      } finally {
        if (mountedRef.current && currentAgentIdRef.current === targetAgentId) {
          setVersionsLoading(false)
        }
      }
    },
    [adapter.memory, adapter.profiles, state.memoryAvailable],
  )

  // Reset per-agent UI state on agentId switch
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
    setSavedNoticeVisible(false)
    setHistoryOpen(false)
    setSelectedVersionId(null)
    setSelectedVersionDetail(null)
    setConfirmRollbackVersionId(null)
    setConfirmRollbackGrowthId(null)
    setSuggestionsExpanded(false)
    setGrowthBackups([])
    setDeleteConfirmOpen(false)
    setDeleteConfirmSlug('')
    setCopyCachedToManaged(false)

    if (!state.profilesAvailable) {
      setLoadingProfile(false)
      return
    }
    void loadAgentData(agentId, { hydrateForm: true })
  }, [agentId, loadAgentData, state.profilesAvailable])

  // Smoothly scroll version history & preview into view when expanded
  useEffect(() => {
    if (historyOpen) {
      historyPanelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    }
  }, [historyOpen])

  useEffect(() => {
    if (selectedVersionDetail) {
      versionDetailRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    }
  }, [selectedVersionDetail])

  // Merge non-dirty external snapshot updates without clobbering active edits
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
    const nextPersonaKey = serializePersonaSourceKey(snapshotProfile.personaSource)
    const prevObserved = lastObservedSnapshotRef.current
    if (!prevObserved || prevObserved.agentId !== agentId) {
      lastObservedSnapshotRef.current = {
        agentId,
        base: nextSnapBase,
        avatar: snapshotProfile.avatar,
        personaKey: nextPersonaKey,
      }
      return
    }
    const personaSourceChanged = prevObserved.personaKey !== nextPersonaKey
    if (
      baselinesEqual(prevObserved.base, nextSnapBase) &&
      prevObserved.avatar === snapshotProfile.avatar &&
      !personaSourceChanged
    ) {
      return
    }

    lastObservedSnapshotRef.current = {
      agentId,
      base: nextSnapBase,
      avatar: snapshotProfile.avatar,
      personaKey: nextPersonaKey,
    }

    setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, snapshotProfile))

    const d = draftsRef.current
    const draftNorm: ProfileFormBaseline = {
      displayName: d.displayNameDraft.trim(),
      bio: d.bioDraft.trim(),
      homeGreeting: sanitizeHomeGreeting(d.homeGreetingDraft).trim(),
      accentColor: d.accentDraft.trim().toUpperCase(),
      primaryModelKey: d.primaryModelKeyDraft,
    }

    let hadConflict = false
    let baselineChanged = false

    if (personaSourceChanged) {
      const localPersonaDirty = personaDraftRef.current !== savedPersonaContentRef.current
      if (localPersonaDirty) {
        hadConflict = true
      } else {
        const nextTrack = snapshotProfile.personaSource?.kind === 'external' ? 'external' : 'managed'
        setPersonaTrackTab(nextTrack)
        setExternalPathDraft(
          snapshotProfile.personaSource?.kind === 'external'
            ? (snapshotProfile.personaSource.filePath ?? '')
            : '',
        )
        void loadAgentData(agentId, { hydrateForm: false, syncPersonaDraftIfClean: true })
      }
    }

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
    applyField('primaryModelKey', () =>
      setPrimaryModelKeyDraft(serializeModelRoute(snapshotProfile.primaryModel)),
    )

    if (baselineChanged) {
      setProfileBaseline(nextSnapBase)
    }
    if (hadConflict) {
      setExternalConflict(true)
    }
  }, [agentId, busyAction, detailLoadedForAgentId, snapshotProfile])

  // Load model catalog once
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

  useEffect(() => {
    setAvatarImgFailed(false)
  }, [effectiveProfile?.avatar])

  const isActiveAgent = state.activeAgentId === agentId
  const isDefaultAgent = agentId === state.defaultAgentId
  const isDetailLoaded = detailLoadedForAgentId === agentId && profileBaseline !== null
  const persistedTrack: 'managed' | 'external' =
    effectiveProfile?.personaSource?.kind === 'external' ? 'external' : 'managed'
  const savedExternalPath =
    effectiveProfile?.personaSource?.kind === 'external'
      ? (effectiveProfile.personaSource.filePath ?? '').trim()
      : ''

  const personaStatus = useMemo(
    () =>
      normalizePersonaStatus(
        effectiveProfile?.personaStatus,
        effectiveProfile?.personaSource,
      ),
    [effectiveProfile?.personaSource, effectiveProfile?.personaStatus],
  )
  const hasOverlapWarning = hasAgentsMdOverlapWarning(personaStatus)

  // Only allow optional "copy external content" when the external file actually has readable content
  const canCopyExternalOnUnlink =
    persistedTrack === 'external' &&
    (personaStatus.state === 'ready' || personaStatus.state === 'cached_fallback') &&
    savedPersonaContent.trim().length > 0

  useEffect(() => {
    if (!canCopyExternalOnUnlink && copyCachedToManaged) {
      setCopyCachedToManaged(false)
    }
  }, [canCopyExternalOnUnlink, copyCachedToManaged])

  const dirtyFields = useMemo(() => {
    if (!isDetailLoaded || !profileBaseline) {
      return {
        displayName: false,
        bio: false,
        homeGreeting: false,
        accentColor: false,
        primaryModel: false,
      }
    }
    const normalizedAccent = normalizeHexColor(accentDraft)
    return {
      displayName: displayNameDraft.trim() !== profileBaseline.displayName,
      bio: bioDraft.trim() !== profileBaseline.bio,
      homeGreeting:
        sanitizeHomeGreeting(homeGreetingDraft).trim() !== profileBaseline.homeGreeting,
      accentColor:
        normalizedAccent !== null &&
        normalizedAccent.toUpperCase() !== profileBaseline.accentColor,
      primaryModel: primaryModelKeyDraft !== profileBaseline.primaryModelKey,
    }
  }, [
    accentDraft,
    bioDraft,
    displayNameDraft,
    homeGreetingDraft,
    isDetailLoaded,
    primaryModelKeyDraft,
    profileBaseline,
  ])

  const profileFieldsDirty =
    dirtyFields.displayName ||
    dirtyFields.bio ||
    dirtyFields.homeGreeting ||
    dirtyFields.accentColor ||
    dirtyFields.primaryModel

  const isPersonaDirty =
    isDetailLoaded &&
    persistedTrack === 'managed' &&
    personaDraft !== savedPersonaContent

  const isExternalPathDirty =
    isDetailLoaded &&
    personaTrackTab === 'external' &&
    externalPathDraft.trim().length > 0 &&
    (persistedTrack !== 'external' || externalPathDraft.trim() !== savedExternalPath)

  const hasAnyUnsavedChanges = profileFieldsDirty || isPersonaDirty || isExternalPathDirty

  useEffect(() => {
    onDirtyChange?.(hasAnyUnsavedChanges)
    return () => {
      onDirtyChange?.(false)
    }
  }, [hasAnyUnsavedChanges, onDirtyChange])

  const isDisplayNameValid = displayNameDraft.trim().length > 0
  const isAccentValid = accentDraft.trim().length === 0 || isValidHexColor(accentDraft)
  const canSaveAll =
    isDetailLoaded &&
    Boolean(effectiveProfile) &&
    hasAnyUnsavedChanges &&
    !externalConflict &&
    isDisplayNameValid &&
    isAccentValid &&
    busyAction === null

  const pendingGrowthSuggestions = useMemo<readonly ApsisGrowthProposalSummaryLike[]>(() => {
    const raw = state.memorySnapshot?.agents?.[agentId]?.pendingGrowthProposals ?? []
    return raw.filter(p => p.status === 'pending' && p.direction !== 'user_to_agent')
  }, [agentId, state.memorySnapshot?.agents])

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

  const applyPersonaReadResult = useCallback(
    (
      targetAgent: string,
      res: {
        readonly content: string
        readonly source: ApsisAgentProfileSummaryLike['personaSource']
        readonly status: ApsisAgentProfileSummaryLike['personaStatus']
      },
    ) => {
      // Invalidate any earlier silent status refresh so stale responses never clobber new persona state
      statusRefreshSeqRef.current += 1
      setSavedPersonaContent(res.content)
      setPersonaDraft(res.content)
      const nextTrack = res.source?.kind === 'external' ? 'external' : 'managed'
      setPersonaTrackTab(nextTrack)
      setCopyCachedToManaged(false)
      if (res.source?.kind === 'external') {
        setExternalPathDraft(res.source.filePath ?? '')
      } else {
        setExternalPathDraft('')
      }
      if (lastObservedSnapshotRef.current && lastObservedSnapshotRef.current.agentId === targetAgent) {
        lastObservedSnapshotRef.current = {
          ...lastObservedSnapshotRef.current,
          personaKey: serializePersonaSourceKey(res.source),
        }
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

  // Single unified Save button: commits modified profile metadata and/or persona edits together
  const handleSaveAll = async (): Promise<void> => {
    if (!effectiveProfile || !canSaveAll) return
    const targetAgent = agentId

    const trimmedName = displayNameDraft.trim()
    const trimmedGreeting = sanitizeHomeGreeting(homeGreetingDraft).trim()
    const normalizedAccent = normalizeHexColor(accentDraft)
    const parsedModel = parseModelRoute(primaryModelKeyDraft)

    const patch: ApsisUpdateAgentProfileInputLike = {
      ...(dirtyFields.displayName ? { displayName: trimmedName } : {}),
      ...(dirtyFields.bio ? { bio: bioDraft.trim() } : {}),
      ...(dirtyFields.homeGreeting
        ? { homeGreeting: trimmedGreeting.length > 0 ? trimmedGreeting : null }
        : {}),
      ...(dirtyFields.accentColor && normalizedAccent ? { accentColor: normalizedAccent } : {}),
      ...(dirtyFields.primaryModel ? { primaryModel: parsedModel } : {}),
    }

    const shouldSaveProfile = Object.keys(patch).length > 0
    const shouldSaveManagedPersona = isPersonaDirty && personaTrackTab === 'managed'
    const shouldLinkExternal = isExternalPathDirty && personaTrackTab === 'external'

    if (!shouldSaveProfile && !shouldSaveManagedPersona && !shouldLinkExternal) return

    setActionError(null)
    setBusyAction('save-all')

    try {
      if (shouldSaveProfile) {
        const updated = await adapter.profiles.updateProfile(targetAgent, patch)
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        const merged = mergeUpdatedProfilePreservingStatus(loadedProfileRef.current, updated)
        const savedBase = extractProfileBaseline(merged)
        setLoadedProfile(merged)
        setProfileBaseline(savedBase)
        setExternalConflict(false)
        setDisplayNameDraft(merged.displayName ?? '')
        setBioDraft(merged.bio ?? '')
        setHomeGreetingDraft(sanitizeHomeGreeting(merged.homeGreeting ?? ''))
        setAccentDraft(merged.accentColor ?? '')
        setPrimaryModelKeyDraft(serializeModelRoute(merged.primaryModel))
        lastObservedSnapshotRef.current = {
          agentId: targetAgent,
          base: savedBase,
          avatar: merged.avatar,
          personaKey: serializePersonaSourceKey(merged.personaSource),
        }
      }

      if (shouldSaveManagedPersona) {
        const res = await adapter.profiles.writeManagedPersona(targetAgent, personaDraft)
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        applyPersonaReadResult(targetAgent, res)
        void refreshPersonaVersions(targetAgent)
      } else if (shouldLinkExternal) {
        const res = await adapter.profiles.linkExternalPersona(
          targetAgent,
          externalPathDraft.trim(),
        )
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        applyPersonaReadResult(targetAgent, res)
        setHistoryOpen(false)
        setSelectedVersionId(null)
        setSelectedVersionDetail(null)
      }

      flashSavedNotice()
      if (shouldSaveProfile) {
        void refreshProfileStatusSilently(targetAgent)
      }
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'save-all' ? null : prev))
      }
    }
  }

  const handlePickExternalFile = async (): Promise<void> => {
    if (!desktopBridge?.pickFile || pickingFile || busyAction !== null) return
    setPickingFile(true)
    setActionError(null)
    try {
      const res = await desktopBridge.pickFile({
        title: t('agentProfile.persona.browseFileTitle'),
        defaultPath: externalPathDraft.trim() || undefined,
        filters: [{ name: t('agentProfile.persona.browseFileFilter'), extensions: ['md', 'markdown'] }],
      })
      if (!mountedRef.current) return
      if (res.ok && !res.canceled && res.path) {
        setExternalPathDraft(res.path)
      } else if (!res.ok && res.error) {
        setActionError(res.error)
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setPickingFile(false)
      }
    }
  }

  const handleLinkExternalPersona = async (): Promise<void> => {
    const pathValue = externalPathDraft.trim()
    if (!pathValue || externalConflict) return
    if (profileFieldsDirty) {
      if (canSaveAll) {
        await handleSaveAll()
      }
      return
    }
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
      flashSavedNotice()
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
    const shouldCopy = canCopyExternalOnUnlink && copyCachedToManaged
    setActionError(null)
    setBusyAction('unlink-external')
    try {
      const res = await adapter.profiles.unlinkExternalPersona(targetAgent, shouldCopy)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      applyPersonaReadResult(targetAgent, res)
      setCopyCachedToManaged(false)
      void refreshPersonaVersions(targetAgent)
      flashSavedNotice()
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

  const handleReviewSuggestion = async (
    proposal: ApsisGrowthProposalSummaryLike,
    decision: 'accept' | 'reject',
  ): Promise<void> => {
    const proposalId = proposal.id?.trim()
    if (!proposalId || !state.memoryAvailable || !state.memoryEnabled) return
    const targetAgent = agentId
    setActionError(null)
    const actionKey = `review-suggestion:${proposalId}`
    setBusyAction(actionKey)
    try {
      await adapter.memory.reviewGrowthProposal(proposalId, {
        agentId: targetAgent,
        decision,
        ...(decision === 'accept'
          ? { targetRelPath: proposal.targetRelPath?.trim() || 'cognition/self.md' }
          : {}),
      })
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      if (decision === 'accept') {
        await Promise.all([
          loadAgentData(targetAgent, { hydrateForm: false, syncPersonaDraftIfClean: true }),
          refreshPersonaVersions(targetAgent),
        ])
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        flashSavedNotice()
      }
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === actionKey ? null : prev))
      }
    }
  }

  const handleRollbackGrowthBackup = async (versionId: string): Promise<void> => {
    const targetAgent = agentId
    setActionError(null)
    const actionKey = `rollback-growth:${versionId}`
    setBusyAction(actionKey)
    try {
      await adapter.memory.rollbackGrowthPersonaVersion(versionId, targetAgent)
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      setConfirmRollbackGrowthId(null)
      await Promise.all([
        loadAgentData(targetAgent, { hydrateForm: false, syncPersonaDraftIfClean: true }),
        refreshPersonaVersions(targetAgent),
      ])
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      flashSavedNotice()
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === actionKey ? null : prev))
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
      flashSavedNotice()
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
      onDirtyChange?.(false)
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
        <SettingsEmptyState message={t('memoryPage.unavailable.profiles')} />
      </div>
    )
  }

  if (loadingProfile && !effectiveProfile) {
    return (
      <div className={css.root} data-testid="agent-profile-tab">
        <SettingsEmptyState message={t('memoryPage.common.loading')} />
      </div>
    )
  }

  if (!effectiveProfile) {
    return (
      <div className={css.root} data-testid="agent-profile-tab">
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
    personaTrackTab === 'managed' && persistedTrack === 'managed'
      ? personaDraft.length
      : personaStatus.charCount

  // Honest status badge: reflect live draft state instead of stale "Empty · 27 chars"
  const liveStatusBadge: {
    readonly tone: SettingsBadgeProps['tone']
    readonly labelKey: ApsisShellLocaleKey
  } =
    personaTrackTab === 'managed' && persistedTrack === 'managed'
      ? isPersonaDirty
        ? { tone: 'warn', labelKey: 'agentProfile.persona.status.editing' }
        : personaDraft.trim().length > 0
          ? { tone: 'neutral', labelKey: 'agentProfile.persona.status.ready' }
          : { tone: 'neutral', labelKey: 'agentProfile.persona.status.empty' }
      : personaStatusBadgeMeta(personaStatus.state)

  return (
    <div className={css.root} data-testid="agent-profile-tab" data-agent-id={agentId}>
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

      {/* ── Conditional AI Persona Suggestions Strip (hidden when 0) ── */}
      {pendingGrowthSuggestions.length > 0 && (
        <section
          className={css.suggestionBanner}
          data-testid="agent-profile-growth-suggestions"
          aria-label={t('agentProfile.suggestions.bannerTitle', {
            count: pendingGrowthSuggestions.length,
          })}
        >
          <div className={css.suggestionBannerHeader}>
            <div className={css.suggestionBannerLead}>
              <span className={css.suggestionBannerTitle}>
                {t('agentProfile.suggestions.bannerTitle', {
                  count: pendingGrowthSuggestions.length,
                })}
              </span>
              <span className={css.suggestionBannerHint}>
                {t('agentProfile.suggestions.bannerHint')}
              </span>
            </div>
            <SettingsButton
              size="sm"
              variant="ghost"
              data-testid="agent-profile-growth-suggestions-toggle"
              onClick={() => setSuggestionsExpanded(prev => !prev)}
            >
              {suggestionsExpanded
                ? t('agentProfile.suggestions.collapse')
                : t('agentProfile.suggestions.expand')}
            </SettingsButton>
          </div>

          {suggestionsExpanded && (
            <ul className={css.suggestionList} data-testid="agent-profile-growth-suggestions-list">
              {pendingGrowthSuggestions.map((proposal, idx) => {
                const pid = proposal.id ?? `suggestion-${String(idx)}`
                const isReviewing = busyAction === `review-suggestion:${pid}`
                return (
                  <li
                    key={pid}
                    className={css.suggestionItem}
                    data-testid={`agent-growth-suggestion-${pid}`}
                  >
                    <div className={css.suggestionItemHead}>
                      <span className={css.suggestionItemTitle}>{proposal.title || pid}</span>
                      {proposal.createdAt && (
                        <span className={css.metaText}>
                          {formatDateTime(proposal.createdAt, locale)}
                        </span>
                      )}
                    </div>
                    {proposal.summary && (
                      <p className={css.suggestionSummary}>{proposal.summary}</p>
                    )}
                    {proposal.proposedContent && (
                      <pre className={css.suggestionPreview}>{proposal.proposedContent}</pre>
                    )}
                    <div className={css.suggestionActions}>
                      <SettingsButton
                        size="sm"
                        variant="primary"
                        disabled={!state.memoryEnabled || busyAction !== null}
                        data-testid={`agent-growth-accept-${pid}`}
                        onClick={() => void handleReviewSuggestion(proposal, 'accept')}
                      >
                        {isReviewing
                          ? t('memoryPage.common.saving')
                          : t('agentProfile.suggestions.accept')}
                      </SettingsButton>
                      <SettingsButton
                        size="sm"
                        variant="ghost"
                        disabled={!state.memoryEnabled || busyAction !== null}
                        data-testid={`agent-growth-reject-${pid}`}
                        onClick={() => void handleReviewSuggestion(proposal, 'reject')}
                      >
                        {t('agentProfile.suggestions.dismiss')}
                      </SettingsButton>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      {/* ── Core 1: Compact Avatar + Name + Active toggle ── */}
      <div className={css.fieldGroup} data-testid="agent-profile-identity-card">
        <label className={css.fieldLabel} htmlFor={displayNameId}>
          {t('agentProfile.field.displayName')}
        </label>
        <div className={css.topRow}>
          <input
            ref={avatarInputRef}
            type="file"
            accept={AVATAR_ACCEPT_ATTRIBUTE}
            className={css.hiddenFileInput}
            data-testid="agent-profile-avatar-input"
            onChange={e => void handleAvatarFileChange(e)}
          />
          <button
            type="button"
            className={cx(css.avatarBtn, !showAvatarImage && css.avatarPreviewTinted)}
            style={!showAvatarImage ? avatarTintStyle : undefined}
            disabled={busyAction !== null}
            title={
              effectiveProfile.avatar
                ? t('agentProfile.field.avatarReplace')
                : t('agentProfile.field.avatarUpload')
            }
            aria-label={
              effectiveProfile.avatar
                ? t('agentProfile.field.avatarReplace')
                : t('agentProfile.field.avatarUpload')
            }
            data-testid="agent-profile-avatar-upload"
            onClick={() => avatarInputRef.current?.click()}
          >
            {showAvatarImage ? (
              <img
                src={effectiveProfile.avatar}
                alt={effectiveProfile.displayName}
                className={css.avatarImg}
                data-testid="agent-profile-avatar-preview"
                onError={() => setAvatarImgFailed(true)}
              />
            ) : (
              <span
                className={css.avatarGlyph}
                aria-hidden="true"
                data-testid="agent-profile-avatar-preview"
              >
                {glyphText}
              </span>
            )}
          </button>

          <div className={css.nameInputWrap}>
            <SettingsInput
              id={displayNameId}
              value={displayNameDraft}
              disabled={busyAction !== null}
              placeholder={t('agentProfile.field.displayNamePlaceholder')}
              data-testid="agent-profile-display-name"
              onChange={e => setDisplayNameDraft(e.target.value)}
            />
          </div>

          <div className={css.topActions}>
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
            {!isActiveAgent && (
              <SettingsButton
                size="sm"
                variant="default"
                disabled={busyAction !== null}
                data-testid="agent-profile-set-active"
                onClick={() => void handleSetActive()}
              >
                {t('agentProfile.action.setActive')}
              </SettingsButton>
            )}
          </div>
        </div>
        {avatarError && (
          <p className={css.fieldError} role="alert" data-testid="agent-profile-avatar-error">
            {avatarError}
          </p>
        )}
      </div>

      {/* ── Core 2: Persona Editor (Custom / Link External Markdown) ── */}
      <div className={css.fieldGroup} data-testid="agent-profile-persona-card">
        <div className={css.fieldHeader}>
          <div
            className={css.personaHeadLeft}
            title={
              personaStatus.targetFilePath
                ? t('agentProfile.persona.targetFile', { path: personaStatus.targetFilePath })
                : undefined
            }
          >
            <label
              className={css.fieldLabel}
              htmlFor={personaTrackTab === 'managed' ? managedPersonaId : externalPathId}
            >
              {t('agentProfile.persona.title')}
            </label>
            <SettingsBadge tone={liveStatusBadge.tone} dot>
              {t(liveStatusBadge.labelKey)}
            </SettingsBadge>
            <span className={css.metaText} data-testid="agent-persona-char-count">
              {t('memoryPage.common.charsCount', { count: displayCharCount })}
            </span>
            {personaTrackTab === 'external' && personaStatus.lastSyncedAt && (
              <span className={css.metaText}>
                {t('agentProfile.persona.lastSynced', {
                  time: formatDateTime(personaStatus.lastSyncedAt, locale),
                })}
              </span>
            )}
          </div>

          <SettingsSegment<'managed' | 'external'>
            compact
            value={personaTrackTab}
            disabled={busyAction !== null}
            ariaLabel={t('agentProfile.persona.title')}
            options={[
              { value: 'managed', label: t('agentProfile.persona.modeManaged') },
              { value: 'external', label: t('agentProfile.persona.modeExternal') },
            ]}
            onChange={setPersonaTrackTab}
          />
        </div>

        {personaTrackTab === 'managed' ? (
          <>
            {persistedTrack === 'external' && (
              <div className={css.unlinkBar} data-testid="agent-persona-switch-to-managed">
                {canCopyExternalOnUnlink ? (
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
                ) : (
                  <span className={css.metaText}>{t('agentProfile.persona.unlinkPlain')}</span>
                )}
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
            )}

            <textarea
              id={managedPersonaId}
              className={css.personaEditor}
              value={personaDraft}
              disabled={busyAction !== null || persistedTrack === 'external'}
              aria-label={t('agentProfile.persona.modeManaged')}
              placeholder={t('agentProfile.persona.managedPlaceholder')}
              data-testid="agent-persona-managed-editor"
              onChange={e => setPersonaDraft(e.target.value)}
            />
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

            <div className={css.externalPathRow}>
              <SettingsInput
                id={externalPathId}
                mono
                value={externalPathDraft}
                disabled={busyAction !== null}
                placeholder={
                  canPickFile
                    ? t('agentProfile.persona.externalPathPlaceholder')
                    : t('agentProfile.persona.externalPathPlaceholderManual')
                }
                className={css.externalPathInput}
                data-testid="agent-persona-external-path"
                onChange={e => setExternalPathDraft(e.target.value)}
              />
              {canPickFile && (
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={busyAction !== null || pickingFile}
                  data-testid="agent-persona-external-browse"
                  onClick={() => void handlePickExternalFile()}
                >
                  {t('agentProfile.persona.browseFileBtn')}
                </SettingsButton>
              )}
              <SettingsButton
                size="sm"
                variant="default"
                disabled={busyAction !== null || externalPathDraft.trim().length === 0}
                data-testid="agent-persona-link-external"
                onClick={() => void handleLinkExternalPersona()}
              >
                {t('agentProfile.persona.linkExternal')}
              </SettingsButton>
            </div>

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
                    {canCopyExternalOnUnlink && (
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
                    )}
                    <SettingsButton
                      size="sm"
                      variant="ghost"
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

        {/* ── Single Unified Save & History Footer ── */}
        <div className={css.saveFooter}>
          <div className={css.footerLeft}>
            {((personaTrackTab === 'managed' && persistedTrack === 'managed') ||
              growthBackups.length > 0) && (
              <SettingsButton
                size="sm"
                variant="ghost"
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
                {t('agentProfile.persona.historyButton', {
                  count:
                    personaTrackTab === 'managed' && persistedTrack === 'managed'
                      ? versions.length + growthBackups.length
                      : growthBackups.length,
                })}
              </SettingsButton>
            )}
            {savedNoticeVisible && (
              <span data-testid="agent-profile-saved-badge">
                <SettingsBadge tone="success" dot>
                  {t('memoryPage.common.saved')}
                </SettingsBadge>
              </span>
            )}
          </div>

          <div className={css.actionGroup}>
            <SettingsButton
              variant={canSaveAll ? 'primary' : 'default'}
              disabled={!canSaveAll}
              data-testid="agent-profile-save"
              onClick={() => void handleSaveAll()}
            >
              {busyAction === 'save-all'
                ? t('memoryPage.common.saving')
                : t('agentProfile.action.saveProfile')}
            </SettingsButton>
          </div>
        </div>

        {/* ── Inline Version History (auto-scrolls into view) ── */}
        {historyOpen &&
          ((personaTrackTab === 'managed' && persistedTrack === 'managed') ||
            growthBackups.length > 0) && (
          <div
            ref={historyPanelRef}
            className={css.historyPanel}
            data-testid="agent-persona-history-panel"
          >
            <div className={css.historyHeader}>
              <h4 className={css.subHeading}>{t('agentProfile.persona.historyTitle')}</h4>
              <SettingsButton size="sm" variant="ghost" onClick={() => setHistoryOpen(false)}>
                {t('memoryPage.common.close')}
              </SettingsButton>
            </div>

            {personaTrackTab === 'managed' && persistedTrack === 'managed' ? (
              versionsLoading && versions.length === 0 ? (
                <SettingsEmptyState message={t('memoryPage.common.loading')} />
              ) : versions.length === 0 && growthBackups.length === 0 ? (
                <SettingsEmptyState message={t('agentProfile.persona.historyEmpty')} />
              ) : versions.length > 0 ? (
                <ul className={css.historyList}>
                {versions.map(version => {
                  const isSelected = selectedVersionId === version.versionId
                  return (
                    <li
                      key={version.versionId}
                      title={version.versionId}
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
              ) : null
            ) : null}

            {loadingVersionDetail && (
              <SettingsEmptyState message={t('memoryPage.common.loading')} />
            )}

            {!loadingVersionDetail && selectedVersionDetail && (
              <div
                ref={versionDetailRef}
                className={css.versionDetailPane}
                data-testid="agent-persona-version-detail"
              >
                <div className={css.versionDetailHeader}>
                  <div
                    className={css.personaHeadLeft}
                    title={selectedVersionDetail.version.versionId}
                  >
                    <SettingsBadge tone="neutral">
                      {t(versionReasonLabelKey(selectedVersionDetail.version.reason))}
                    </SettingsBadge>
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
                      {t(
                        isPersonaDirty
                          ? 'agentProfile.persona.historyConfirmRollbackDirty'
                          : 'agentProfile.persona.historyConfirmRollback',
                        {
                          time: formatDateTime(selectedVersionDetail.version.createdAt, locale),
                        },
                      )}
                    </span>
                    <div className={css.actionGroup}>
                      <SettingsButton
                        size="sm"
                        variant="default"
                        disabled={busyAction !== null}
                        data-testid="agent-persona-version-rollback-confirm"
                        onClick={() =>
                          void handleRollbackPersonaVersion(selectedVersionDetail.version.versionId)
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

            {growthBackups.length > 0 && (
              <div className={css.fieldGroup}>
                <h4 className={css.subHeading}>{t('memoryPage.growth.versions.title')}</h4>
                <ul className={css.flatList}>
                  {growthBackups.map(backup => {
                    const isConfirming = confirmRollbackGrowthId === backup.versionId
                    return (
                      <li key={backup.versionId} title={backup.versionId} className={css.flatRow}>
                        <div className={css.flatRowMain}>
                          <span className={css.metaText}>{backup.targetRelPath}</span>
                          <span className={css.metaText}>
                            {formatDateTime(backup.createdAt, locale)}
                          </span>
                        </div>
                        <div className={css.actionGroup}>
                          {isConfirming ? (
                            <>
                              <SettingsButton
                                size="sm"
                                variant="default"
                                disabled={busyAction !== null}
                                data-testid={`agent-growth-rollback-confirm-${backup.versionId}`}
                                onClick={() => void handleRollbackGrowthBackup(backup.versionId)}
                              >
                                {t('memoryPage.common.confirm')}
                              </SettingsButton>
                              <SettingsButton
                                size="sm"
                                variant="ghost"
                                disabled={busyAction !== null}
                                onClick={() => setConfirmRollbackGrowthId(null)}
                              >
                                {t('memoryPage.common.cancel')}
                              </SettingsButton>
                            </>
                          ) : (
                            <SettingsButton
                              size="sm"
                              variant="ghost"
                              disabled={busyAction !== null}
                              data-testid={`agent-growth-rollback-${backup.versionId}`}
                              onClick={() => setConfirmRollbackGrowthId(backup.versionId)}
                            >
                              {t('memoryPage.growth.versions.rollback')}
                            </SettingsButton>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Collapsible Secondary Options (compact, no heavy per-row dividers) ── */}
      <SettingsDisclosure label={t('agentProfile.moreToggle')} defaultOpen={false}>
        <div className={css.moreBody} data-testid="agent-profile-more-options">
          {/* Bio */}
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor={bioId}>
              {t('agentProfile.field.bio')}
            </label>
            <textarea
              id={bioId}
              className={css.textarea}
              rows={2}
              value={bioDraft}
              disabled={busyAction !== null}
              placeholder={t('agentProfile.field.bioPlaceholder')}
              data-testid="agent-profile-bio"
              onChange={e => setBioDraft(e.target.value)}
            />
          </div>

          {/* Home Greeting */}
          <div className={css.fieldGroup}>
            <div className={css.fieldHeader}>
              <label className={css.fieldLabel} htmlFor={greetingId}>
                {t('agentProfile.field.homeGreeting')}
              </label>
              <span className={css.counterLine} data-testid="agent-profile-greeting-counter">
                {t('agentProfile.field.homeGreetingCounter', {
                  count: homeGreetingDraft.length,
                  max: MAX_HOME_GREETING_LENGTH,
                })}
              </span>
            </div>
            <SettingsInput
              id={greetingId}
              value={homeGreetingDraft}
              maxLength={MAX_HOME_GREETING_LENGTH}
              disabled={busyAction !== null}
              placeholder={t('agentProfile.field.homeGreetingPlaceholder')}
              data-testid="agent-profile-home-greeting"
              onChange={e => setHomeGreetingDraft(sanitizeHomeGreeting(e.target.value))}
            />
          </div>

          {/* Accent Color */}
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor={customHexId}>
              {t('agentProfile.field.accentColor')}
            </label>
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
                <span className={css.customHexDot} style={customDotStyle} aria-hidden="true" />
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

          {/* Model (friendly model names) */}
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor={primaryModelId}>
              {t('agentProfile.field.primaryModel')}
            </label>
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
                <option value={primaryModelKeyDraft}>{fallbackModelRoute.model}</option>
              )}
              {state.modelCatalogGroups.map(group => (
                <optgroup key={group.id} label={group.name}>
                  {group.models.map(model => {
                    const value = `${group.id}${MODEL_VALUE_SEPARATOR}${model.id}`
                    return (
                      <option key={value} value={value}>
                        {model.name || model.id}
                      </option>
                    )
                  })}
                </optgroup>
              ))}
            </SettingsSelect>
          </div>

          {/* Danger Zone: Delete Partner */}
          <div className={css.dangerSection} data-testid="agent-profile-danger-zone">
            <div className={css.dangerRow}>
              <div className={css.dangerText}>
                <span className={css.fieldLabel}>{t('agentProfile.danger.title')}</span>
                <span className={css.metaText}>
                  {isDefaultAgent
                    ? t('agentProfile.danger.defaultProtected')
                    : t('agentProfile.danger.desc')}
                </span>
              </div>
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
            </div>

            {deleteConfirmOpen && !isDefaultAgent && (
              <div
                className={css.dangerConfirmBox}
                role="alert"
                data-testid="agent-profile-delete-confirm"
              >
                <p className={css.dangerConfirmTitle}>
                  {t('agentProfile.danger.confirmTitle', { name: effectiveProfile.displayName })}
                </p>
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
          </div>
        </div>
      </SettingsDisclosure>
    </div>
  )
}
