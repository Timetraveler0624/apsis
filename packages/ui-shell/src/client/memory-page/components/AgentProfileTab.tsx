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
import { ApsisPartnerDeleteModal } from '../../navigation/ApsisPartnerDeleteModal.js'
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
import { renderNonImageAvatarGlyph } from '../../shared/avatar-presets.js'
import { AvatarPickerPopover } from '../../shared/AvatarPickerPopover.js'
import { canPickLocalFile, pickLocalFile } from '../../shared/local-path-picker.js'
import { getAutosaveCoordinator } from '../autosave-coordinator.js'
import {
  AGENT_ACCENT_PRESETS,
  AVATAR_ACCEPT_ATTRIBUTE,
  AvatarProcessingError,
  isValidHexColor,
  normalizeHexColor,
  prepareAvatarUploadPayload,
} from '../avatar-utils.js'
import {
  formatFollowGlobalDefaultModelLabel,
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
import { MemoryTransientNotice, useMemoryTransientNotice } from './MemoryPageShared.js'
import css from './AgentProfileTab.module.css'

export interface AgentProfileTabProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
  readonly onRequestDeletePartner?: (
    agentId: string,
    options?: { readonly onDeleted?: (nextAgentId: string | null) => void },
  ) => void
  readonly onAgentDeleted?: (fallbackAgentId: string) => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

const MAX_HOME_GREETING_LENGTH = 160
const MODEL_VALUE_SEPARATOR = '::'
const PERSONA_DEBOUNCE_MS = 1500

type EditableProfileField =
  | 'displayName'
  | 'bio'
  | 'homeGreeting'
  | 'accentColor'
  | 'primaryModel'

interface FieldVersionMap {
  displayName: number
  bio: number
  homeGreeting: number
  accentColor: number
  primaryModel: number
  persona: number
  externalPath: number
}

function createZeroFieldVersions(): FieldVersionMap {
  return {
    displayName: 0,
    bio: 0,
    homeGreeting: 0,
    accentColor: 0,
    primaryModel: 0,
    persona: 0,
    externalPath: 0,
  }
}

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

function isPersonaConflictError(err: unknown): boolean {
  const rec = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : null
  if (rec?.code === 'APSIS_AGENT_CONFLICT' || rec?.statusCode === 409) return true
  const msg =
    err instanceof Error ? err.message : typeof rec?.message === 'string' ? rec.message : ''
  return msg.includes('APSIS_AGENT_CONFLICT')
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

/**
 * P2-02: `updateProfile` returns the authoritative `AgentProfileRecord` where cleared optional
 * fields (`homeGreeting`, `primaryModel`, `avatar`) are intentionally omitted. Never spread
 * `samePrev` across the whole object (which would resurrect cleared optional fields); preserve
 * only runtime-only status fields not returned by `updateProfile`.
 */
function mergeUpdatedProfilePreservingStatus(
  prev: ApsisAgentProfileSummaryLike | null,
  updated: ApsisAgentProfileSummaryLike,
): ApsisAgentProfileSummaryLike {
  const samePrev = prev && prev.agentId === updated.agentId ? prev : null
  return {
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
  onRequestDeletePartner,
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

  const canPickFile = canPickLocalFile()

  // Loaded profile & baseline
  const [loadedProfile, setLoadedProfile] = useState<ApsisAgentProfileSummaryLike | null>(null)
  const [detailLoadedForAgentId, setDetailLoadedForAgentId] = useState<string | null>(null)
  const [profileBaseline, setProfileBaseline] = useState<ProfileFormBaseline | null>(null)
  const [externalConflict, setExternalConflict] = useState(false)
  const [loadingProfile, setLoadingProfile] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Editable profile drafts
  const [displayNameDraft, setDisplayNameDraft] = useState('')
  const [displayNameValidationError, setDisplayNameValidationError] = useState(false)
  const [bioDraft, setBioDraft] = useState('')
  const [homeGreetingDraft, setHomeGreetingDraft] = useState('')
  const [accentDraft, setAccentDraft] = useState('')
  const [primaryModelKeyDraft, setPrimaryModelKeyDraft] = useState('')

  // Avatar state
  const [avatarImgFailed, setAvatarImgFailed] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false)

  // Persona & history state
  const [personaTrackTab, setPersonaTrackTab] = useState<'managed' | 'external'>('managed')
  const [savedPersonaContent, setSavedPersonaContent] = useState('')
  const [personaDraft, setPersonaDraft] = useState('')
  const [externalPathDraft, setExternalPathDraft] = useState('')
  const [linkingExternal, setLinkingExternal] = useState(false)
  const [managedBodyReady, setManagedBodyReady] = useState(false)
  const managedBodyReadyRef = useRef(false)
  managedBodyReadyRef.current = managedBodyReady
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

  // Fallback standalone delete confirmation modal state (used only when no host-level shared modal bridge is supplied)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [deleteModalError, setDeleteModalError] = useState<string | null>(null)

  // Busy & feedback state
  const coordinator = useMemo(() => getAutosaveCoordinator(adapter), [adapter])
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const savedNotice = useMemoryTransientNotice({ resetKey: agentId })
  const notifySavedRef = useRef(savedNotice.notify)
  notifySavedRef.current = savedNotice.notify
  const tRef = useRef(t)
  tRef.current = t

  // Lifecycle, concurrency & scroll refs
  const mountedRef = useRef(true)
  const currentAgentIdRef = useRef(agentId)
  currentAgentIdRef.current = agentId
  const agentSessionTokenRef = useRef(0)
  const loadSeqRef = useRef(0)
  const statusRefreshSeqRef = useRef(0)
  const versionDetailSeqRef = useRef(0)
  const catalogRequestedRef = useRef(false)
  const personaDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fieldVersionsRef = useRef<FieldVersionMap>(createZeroFieldVersions())
  const committedVersionsRef = useRef<FieldVersionMap>(createZeroFieldVersions())
  const inFlightFieldsRef = useRef<FieldVersionMap>(createZeroFieldVersions())
  /** Fields suspended from automatic overwrite after an SSE conflict until explicit reload or fresh edit (`P1-06`, `R2-P1-04`). */
  const conflictSuspendedFieldsRef = useRef<Set<keyof FieldVersionMap>>(new Set())
  /** Fields actually edited by the user during this mounted instance (`R2-P1-01`). */
  const localTouchedFieldsRef = useRef<Set<keyof FieldVersionMap>>(new Set())
  const incarnationKeyRef = useRef<string | null>(
    loadedProfile?.agentId === agentId
      ? (loadedProfile.createdAt ?? null)
      : (snapshotProfile?.createdAt ?? null),
  )
  incarnationKeyRef.current =
    loadedProfile?.agentId === agentId
      ? (loadedProfile.createdAt ?? null)
      : (snapshotProfile?.createdAt ?? null)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const avatarAnchorRef = useRef<HTMLDivElement | null>(null)
  const historyPanelRef = useRef<HTMLDivElement | null>(null)
  const versionDetailRef = useRef<HTMLDivElement | null>(null)
  const loadedProfileRef = useRef<ApsisAgentProfileSummaryLike | null>(loadedProfile)
  loadedProfileRef.current = loadedProfile
  const detailLoadedForAgentIdRef = useRef<string | null>(detailLoadedForAgentId)
  detailLoadedForAgentIdRef.current = detailLoadedForAgentId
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
  const extractPersonaSha256 = (
    status: ApsisAgentProfileSummaryLike['personaStatus'],
  ): string | null =>
    status &&
    typeof status === 'object' &&
    typeof status.contentSha256 === 'string' &&
    status.contentSha256.trim()
      ? status.contentSha256.trim()
      : null

  const serializePersonaSourceKey = (
    src: ApsisAgentProfileSummaryLike['personaSource'],
    status?: ApsisAgentProfileSummaryLike['personaStatus'],
  ): string => {
    if (src?.kind === 'external') {
      return `external:${(src.filePath ?? '').trim()}`
    }
    const sha = extractPersonaSha256(status)
    return sha ? `managed:${sha}` : 'managed'
  }
  const draftsRef = useRef({
    displayNameDraft,
    bioDraft,
    homeGreetingDraft,
    accentDraft,
    primaryModelKeyDraft,
    personaTrackTab,
    externalPathDraft,
  })
  draftsRef.current = {
    displayNameDraft,
    bioDraft,
    homeGreetingDraft,
    accentDraft,
    primaryModelKeyDraft,
    personaTrackTab,
    externalPathDraft,
  }
  const flushPendingForAgentRef = useRef<(boundAgentId: string) => void>(() => {})

  // Accessibility IDs
  const displayNameId = useId()
  const bioId = useId()
  const greetingId = useId()
  const customHexId = useId()
  const primaryModelId = useId()
  const managedPersonaId = useId()
  const externalPathId = useId()

  const cancelPersonaDebounce = useCallback(() => {
    if (personaDebounceTimerRef.current !== null) {
      clearTimeout(personaDebounceTimerRef.current)
      personaDebounceTimerRef.current = null
    }
  }, [])

  /** P1-01 / R2-P1-04 / R3-P1-07: Adapter-scoped serialization with strict slot identity survives remounts. */
  const enqueueAgentSave = useCallback(
    (
      targetAgentId: string,
      task: () => Promise<void>,
      options?: {
        readonly isPersonaOp?: boolean
        readonly incarnationKey?: string | null
        readonly slot?: ReturnType<typeof coordinator.getAgentSlot>
      },
    ): Promise<void> => {
      return coordinator.enqueueAgentTask(targetAgentId, task, {
        ...(options?.isPersonaOp !== undefined ? { isPersonaOp: options.isPersonaOp } : {}),
        ...(options?.slot !== undefined ? { slot: options.slot } : {}),
        incarnationKey:
          options?.incarnationKey !== undefined
            ? options.incarnationKey
            : currentAgentIdRef.current === targetAgentId
              ? incarnationKeyRef.current
              : null,
      })
    },
    [coordinator],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const notifySaved = useCallback(() => {
    notifySavedRef.current(tRef.current('memoryPage.common.saved'), 'success')
  }, [])

  const loadAgentData = useCallback(
    async (
      targetAgentId: string,
      options: {
        readonly hydrateForm: boolean
        readonly forceOverwriteLocalDrafts?: boolean
        readonly syncPersonaDraftIfClean?: boolean
      },
    ) => {
      const seq = ++loadSeqRef.current
      const slotBefore = coordinator.getAgentSlot(
        targetAgentId,
        currentAgentIdRef.current === targetAgentId ? incarnationKeyRef.current : null,
      )
      // R4-P1-06 & R5-P1-05: Forced Reload immediately invalidates pre-reload queued tasks AND seals
      // the current editing session (clearing localTouched & detailLoaded) so unmounting mid-reload
      // can never re-enqueue discarded drafts under the new queueGeneration!
      if (options.hydrateForm && options.forceOverwriteLocalDrafts === true) {
        coordinator.invalidateAgentQueue(targetAgentId, slotBefore)
        localTouchedFieldsRef.current.clear()
        conflictSuspendedFieldsRef.current.clear()
        detailLoadedForAgentIdRef.current = null
        setDetailLoadedForAgentId(null)
        setManagedBodyReady(false)
        managedBodyReadyRef.current = false
      }
      const startMutationSeq = slotBefore.mutationSeq
      if (options.hydrateForm) {
        cancelPersonaDebounce()
        setLoadingProfile(true)
      }
      setLoadError(null)
      setVersionsLoading(true)

      const [profileRes, versionsRes] = await Promise.allSettled([
        adapter.profiles.getProfile(targetAgentId, { includePersonaContent: true }),
        adapter.profiles.listPersonaVersions(targetAgentId),
      ])

      if (!mountedRef.current || loadSeqRef.current !== seq || currentAgentIdRef.current !== targetAgentId) {
        return
      }

      if (profileRes.status === 'fulfilled') {
        const result = profileRes.value
        const incarnationKey = result.profile.createdAt ?? null
        incarnationKeyRef.current = incarnationKey
        const slot = coordinator.getAgentSlot(targetAgentId, incarnationKey)
        const mutatedDuringLoad = slot.mutationSeq !== startMutationSeq
        const hasPending = coordinator.hasPendingAgentTask(targetAgentId)
        const hasPendingPersona = coordinator.hasPendingAgentPersonaOp(targetAgentId)
        const content = result.personaContent ?? ''
        const serverSha = extractPersonaSha256(result.profile.personaStatus)
        const serverExternalPath =
          result.profile.personaSource?.kind === 'external'
            ? (result.profile.personaSource.filePath ?? '').trim()
            : ''
        const serverTrack: 'managed' | 'external' =
          result.profile.personaSource?.kind === 'external' ? 'external' : 'managed'
        const forceOverwrite = options.hydrateForm && options.forceOverwriteLocalDrafts === true
        // R2-P2-02, R3-P2-02 & R6-P1-01: Keep persona body/SHA/source adoption strictly independent
        // of unrelated profile-field mutations (`hasPendingPersona`), and tie `managedBodyReady` to
        // actually adopting the managed body & SHA together.
        const useServerAuthoritative = forceOverwrite || (!mutatedDuringLoad && !hasPending)
        const useServerPersonaAuthoritative = forceOverwrite || !hasPendingPersona

        setLoadedProfile(result.profile)
        setDetailLoadedForAgentId(targetAgentId)
        if (serverTrack === 'managed') {
          const hasConsistentManagedSlot =
            useServerPersonaAuthoritative ||
            ((slot.lastCommittedExternalPath ?? '') === '' &&
              (slot.lastCommittedPersonaSha256 !== null || serverSha === null))
          setManagedBodyReady(hasConsistentManagedSlot)
          managedBodyReadyRef.current = hasConsistentManagedSlot
        } else {
          setManagedBodyReady(false)
          managedBodyReadyRef.current = false
        }

        const wasPersonaClean =
          !localTouchedFieldsRef.current.has('persona') &&
          !slot.conflictFields.has('persona') &&
          slot.failedDraft?.managedContent === undefined &&
          fieldVersionsRef.current.persona === committedVersionsRef.current.persona &&
          personaDraftRef.current === savedPersonaContentRef.current &&
          inFlightFieldsRef.current.persona === 0 &&
          !hasPendingPersona

        if (useServerPersonaAuthoritative || slot.lastCommittedPersona === null) {
          slot.lastCommittedPersona = content
          slot.lastCommittedPersonaSha256 = serverSha
        }
        if (useServerPersonaAuthoritative || slot.lastCommittedExternalPath === null) {
          slot.lastCommittedExternalPath = serverExternalPath
        }
        // R6-P2-01: Sync `intendedPersonaMode` with authoritative server track when no persona op is pending
        // so an external partner unlinked while the page was closed never stays stuck in `'external'`.
        if (useServerPersonaAuthoritative) {
          slot.intendedPersonaMode = serverTrack
        }
        const effectivePersonaContent = slot.lastCommittedPersona ?? content
        const effectiveExternalPath = slot.lastCommittedExternalPath ?? serverExternalPath

        setSavedPersonaContent(effectivePersonaContent)
        savedPersonaContentRef.current = effectivePersonaContent

        const snap = snapshotProfileRef.current
        const nextBaseline = extractProfileBaseline(result.profile)
        if (useServerAuthoritative || slot.lastCommittedBaseline === null) {
          slot.lastCommittedBaseline = nextBaseline
          slot.lastCommittedUpdatedAt = result.profile.updatedAt ?? slot.lastCommittedUpdatedAt
        }
        const effectiveBaseline = slot.lastCommittedBaseline ?? nextBaseline

        if (options.hydrateForm) {
          if (forceOverwrite) {
            fieldVersionsRef.current = createZeroFieldVersions()
            committedVersionsRef.current = createZeroFieldVersions()
            localTouchedFieldsRef.current.clear()
            conflictSuspendedFieldsRef.current.clear()
            coordinator.invalidateAgentQueue(targetAgentId, slot)
            slot.intendedPersonaMode = serverTrack
            setActionError(null)
          } else {
            // R4-P1-01: If a recovered failed managed draft was based on an older SHA/epoch than
            // the current server state, promote it to a conflict draft instead of letting it inherit
            // the newer remote SHA and silently clobber remote D on blur!
            if (slot.failedDraft?.managedContent !== undefined) {
              const failedBaseSha = slot.failedDraft.basePersonaSha256
              const failedBaseEpoch = slot.failedDraft.basePersonaEpoch
              const serverMovedOn =
                serverTrack === 'external' ||
                (failedBaseSha && serverSha && failedBaseSha !== serverSha) ||
                (failedBaseEpoch !== undefined && failedBaseEpoch !== slot.personaEpoch)
              if (serverMovedOn && slot.failedDraft.managedContent !== effectivePersonaContent) {
                const staleDraft = slot.failedDraft.managedContent
                coordinator.markAgentConflict(
                  targetAgentId,
                  'persona',
                  { managedContent: staleDraft },
                  slot,
                )
                coordinator.clearAgentFailedFields(targetAgentId, ['managedContent'], slot)
              }
            }
            // R3-P1-04: Restore persisted conflict suspension across remounts.
            conflictSuspendedFieldsRef.current = new Set(slot.conflictFields)
            if (slot.intendedPersonaMode === null) {
              slot.intendedPersonaMode = serverTrack
            }
          }

          setProfileBaseline(effectiveBaseline)
          setExternalConflict(!forceOverwrite && slot.conflictFields.size > 0)

          const failed = forceOverwrite ? null : slot.failedDraft
          const conflictDrafts = forceOverwrite ? {} : slot.conflictDrafts
          const queued = forceOverwrite || (!hasPending && !mutatedDuringLoad) ? {} : slot.queuedIntent

          // R2-P1-02, R3-P1-04 & R2-P2-02: Precedence `queued > conflictDraft > failed > committed/server`.
          if (forceOverwrite || fieldVersionsRef.current.displayName === 0) {
            const val =
              queued.displayName ??
              conflictDrafts.displayName ??
              failed?.displayName ??
              (mutatedDuringLoad ? effectiveBaseline.displayName : (result.profile.displayName ?? ''))
            setDisplayNameDraft(val)
            setDisplayNameValidationError(false)
            if (
              (conflictDrafts.displayName !== undefined || failed?.displayName !== undefined) &&
              queued.displayName === undefined
            ) {
              fieldVersionsRef.current.displayName += 1
            }
          }
          if (forceOverwrite || fieldVersionsRef.current.bio === 0) {
            const val =
              queued.bio ??
              conflictDrafts.bio ??
              failed?.bio ??
              (mutatedDuringLoad ? effectiveBaseline.bio : (result.profile.bio ?? ''))
            setBioDraft(val)
            if (
              (conflictDrafts.bio !== undefined || failed?.bio !== undefined) &&
              queued.bio === undefined
            ) {
              fieldVersionsRef.current.bio += 1
            }
          }
          if (forceOverwrite || fieldVersionsRef.current.homeGreeting === 0) {
            const val =
              queued.homeGreeting ??
              conflictDrafts.homeGreeting ??
              failed?.homeGreeting ??
              (mutatedDuringLoad
                ? effectiveBaseline.homeGreeting
                : sanitizeHomeGreeting(result.profile.homeGreeting ?? ''))
            setHomeGreetingDraft(val)
            if (
              (conflictDrafts.homeGreeting !== undefined || failed?.homeGreeting !== undefined) &&
              queued.homeGreeting === undefined
            ) {
              fieldVersionsRef.current.homeGreeting += 1
            }
          }
          if (forceOverwrite || fieldVersionsRef.current.accentColor === 0) {
            const val =
              queued.accentColor ??
              conflictDrafts.accentColor ??
              failed?.accentColor ??
              (mutatedDuringLoad ? effectiveBaseline.accentColor : (result.profile.accentColor ?? ''))
            setAccentDraft(val)
            if (
              (conflictDrafts.accentColor !== undefined || failed?.accentColor !== undefined) &&
              queued.accentColor === undefined
            ) {
              fieldVersionsRef.current.accentColor += 1
            }
          }
          if (forceOverwrite || fieldVersionsRef.current.primaryModel === 0) {
            const val =
              queued.primaryModelKey ??
              conflictDrafts.primaryModelKey ??
              failed?.primaryModelKey ??
              (mutatedDuringLoad
                ? effectiveBaseline.primaryModelKey
                : serializeModelRoute(result.profile.primaryModel))
            setPrimaryModelKeyDraft(val)
            if (
              (conflictDrafts.primaryModelKey !== undefined || failed?.primaryModelKey !== undefined) &&
              queued.primaryModelKey === undefined
            ) {
              fieldVersionsRef.current.primaryModel += 1
            }
          }
          if (forceOverwrite || fieldVersionsRef.current.persona === 0) {
            const val =
              queued.managedContent ??
              conflictDrafts.managedContent ??
              failed?.managedContent ??
              effectivePersonaContent
            setPersonaDraft(val)
            personaDraftRef.current = val
            if (
              (conflictDrafts.managedContent !== undefined || failed?.managedContent !== undefined) &&
              queued.managedContent === undefined
            ) {
              fieldVersionsRef.current.persona += 1
            }
          }
          if (forceOverwrite || fieldVersionsRef.current.externalPath === 0) {
            const val =
              queued.externalPath ??
              conflictDrafts.externalPath ??
              failed?.externalPath ??
              (mutatedDuringLoad
                ? effectiveExternalPath
                : result.profile.personaSource?.kind === 'external'
                  ? (result.profile.personaSource.filePath ?? '')
                  : '')
            setExternalPathDraft(val)
            if (
              (conflictDrafts.externalPath !== undefined || failed?.externalPath !== undefined) &&
              queued.externalPath === undefined
            ) {
              fieldVersionsRef.current.externalPath += 1
            }
          }
          const resolvedTrack =
            forceOverwrite
              ? serverTrack
              : (queued.personaMode ??
                  failed?.personaMode ??
                  (hasPendingPersona ? slot.intendedPersonaMode : null) ??
                  serverTrack)
          setPersonaTrackTab(resolvedTrack)
          if (failed?.errorMessage) {
            setActionError(failed.errorMessage)
          }

          lastObservedSnapshotRef.current = {
            agentId: targetAgentId,
            base:
              snap && snap.agentId === targetAgentId
                ? extractProfileBaseline(snap)
                : effectiveBaseline,
            avatar: snap && snap.agentId === targetAgentId ? snap.avatar : result.profile.avatar,
            personaKey: serializePersonaSourceKey(
              result.profile.personaSource,
              result.profile.personaStatus,
            ),
          }

          // R3-P2-02: If a newer SSE arrived while `listPersonaVersions` was still pending, sync it now.
          const latestSnapKey =
            snap && snap.agentId === targetAgentId
              ? serializePersonaSourceKey(snap.personaSource, snap.personaStatus)
              : null
          const loadedKey = serializePersonaSourceKey(
            result.profile.personaSource,
            result.profile.personaStatus,
          )
          if (latestSnapKey && latestSnapKey !== loadedKey && !hasPendingPersona) {
            void loadAgentData(targetAgentId, { hydrateForm: false, syncPersonaDraftIfClean: true })
          }
        } else if (options.syncPersonaDraftIfClean) {
          if (wasPersonaClean) {
            setPersonaDraft(effectivePersonaContent)
            personaDraftRef.current = effectivePersonaContent
            committedVersionsRef.current.persona = fieldVersionsRef.current.persona
          } else if (effectivePersonaContent !== personaDraftRef.current) {
            cancelPersonaDebounce()
            conflictSuspendedFieldsRef.current.add('persona')
            coordinator.markAgentConflict(
              targetAgentId,
              'persona',
              { managedContent: personaDraftRef.current },
              slot,
            )
            setExternalConflict(true)
          }
        }
      } else {
        setLoadError(formatActionError(profileRes.reason, tRef.current))
      }

      if (versionsRes.status === 'fulfilled') {
        setVersions(versionsRes.value)
      } else {
        setVersions([])
      }

      setLoadingProfile(false)
      setVersionsLoading(false)
    },
    [adapter.profiles, cancelPersonaDebounce, coordinator],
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

  // Flush any pending debounced persona edits or unblurred dirty fields before switching agentId or unmounting
  useEffect(() => {
    const boundAgentId = agentId
    return () => {
      flushPendingForAgentRef.current(boundAgentId)
    }
  }, [agentId])

  // Reset per-agent UI state on agentId switch OR recreated slug incarnation (`R3-P1-07`)
  const observedCreatedAt = snapshotProfile?.createdAt ?? null
  useEffect(() => {
    agentSessionTokenRef.current += 1
    versionDetailSeqRef.current += 1
    statusRefreshSeqRef.current += 1
    cancelPersonaDebounce()
    fieldVersionsRef.current = createZeroFieldVersions()
    committedVersionsRef.current = createZeroFieldVersions()
    inFlightFieldsRef.current = createZeroFieldVersions()
    localTouchedFieldsRef.current.clear()
    conflictSuspendedFieldsRef.current.clear()
    lastObservedSnapshotRef.current = null
    incarnationKeyRef.current =
      snapshotProfileRef.current?.agentId === agentId
        ? (snapshotProfileRef.current.createdAt ?? null)
        : null
    setLoadedProfile(null)
    setDetailLoadedForAgentId(null)
    setProfileBaseline(null)
    setDisplayNameValidationError(false)
    setExternalConflict(false)
    setActionError(null)
    setAvatarError(null)
    setAvatarImgFailed(false)
    setAvatarPickerOpen(false)
    setHistoryOpen(false)
    setSelectedVersionId(null)
    setSelectedVersionDetail(null)
    setConfirmRollbackVersionId(null)
    setConfirmRollbackGrowthId(null)
    setSuggestionsExpanded(false)
    setGrowthBackups([])
    setDeleteModalOpen(false)
    setDeleteModalError(null)
    setCopyCachedToManaged(false)
    setLinkingExternal(false)
    setManagedBodyReady(false)
    managedBodyReadyRef.current = false

    if (!state.profilesAvailable) {
      setLoadingProfile(false)
      return
    }
    void loadAgentData(agentId, { hydrateForm: true })
  }, [agentId, observedCreatedAt, cancelPersonaDebounce, loadAgentData, state.profilesAvailable])

  // R2-P1-01, R3-P1-02, R3-P1-04 & R3-P2-03: Live-sync coordinator completions, conflicts & error clearing
  useEffect(() => {
    return coordinator.subscribeAgent(agentId, () => {
      if (
        !mountedRef.current ||
        currentAgentIdRef.current !== agentId ||
        detailLoadedForAgentIdRef.current !== agentId
      ) {
        return
      }
      const slot = coordinator.peekAgentSlot(agentId)
      if (!slot) return

      // Mirror coordinator conflict suspension into component state (`R3-P1-04`, `R3-P1-05`).
      if (slot.conflictFields.size > 0) {
        for (const f of slot.conflictFields) {
          conflictSuspendedFieldsRef.current.add(f)
        }
        setExternalConflict(true)
      }

      // R6-P2-02: If an unmounted unlink completed in the background while this mount is open,
      // immediately unlock the managed editor and switch track to Managed.
      if (
        slot.lastPersonaCommitOrigin === 'external' &&
        slot.intendedPersonaMode === 'managed' &&
        slot.lastCommittedExternalPath === '' &&
        !managedBodyReadyRef.current
      ) {
        setManagedBodyReady(true)
        managedBodyReadyRef.current = true
        setPersonaTrackTab('managed')
      }

      if (
        slot.lastCommittedPersona !== null &&
        slot.lastCommittedPersona !== savedPersonaContentRef.current
      ) {
        const committedPersona = slot.lastCommittedPersona
        setSavedPersonaContent(committedPersona)
        savedPersonaContentRef.current = committedPersona

        // R3-P1-02: If a newer local managed write C is queued behind B, never overwrite C with B's ACK
        // and never treat our own prior local save ACK as an external conflict while typing C!
        const hasNewerQueuedPersona = slot.queuedIntent.managedContent !== undefined
        const isOwnLocalCommit = slot.lastPersonaCommitOrigin === 'local'
        const hasLocalOrFailedPersona =
          localTouchedFieldsRef.current.has('persona') ||
          slot.failedDraft?.managedContent !== undefined ||
          slot.conflictFields.has('persona')

        if (!hasNewerQueuedPersona) {
          if (!hasLocalOrFailedPersona) {
            setPersonaDraft(committedPersona)
            personaDraftRef.current = committedPersona
            committedVersionsRef.current.persona = fieldVersionsRef.current.persona
          } else if (!isOwnLocalCommit && committedPersona !== personaDraftRef.current) {
            cancelPersonaDebounce()
            conflictSuspendedFieldsRef.current.add('persona')
            coordinator.markAgentConflict(
              agentId,
              'persona',
              { managedContent: personaDraftRef.current },
              slot,
            )
            setExternalConflict(true)
          }
        }
      }
      if (slot.lastCommittedBaseline && baselineRef.current) {
        const nextBase = slot.lastCommittedBaseline
        const curBase = baselineRef.current
        if (!baselinesEqual(nextBase, curBase)) {
          setProfileBaseline(nextBase)
          if (
            nextBase.displayName !== curBase.displayName &&
            slot.queuedIntent.displayName === undefined &&
            !localTouchedFieldsRef.current.has('displayName') &&
            !slot.conflictFields.has('displayName') &&
            slot.failedDraft?.displayName === undefined
          ) {
            setDisplayNameDraft(nextBase.displayName)
          }
          if (
            nextBase.bio !== curBase.bio &&
            slot.queuedIntent.bio === undefined &&
            !localTouchedFieldsRef.current.has('bio') &&
            !slot.conflictFields.has('bio') &&
            slot.failedDraft?.bio === undefined
          ) {
            setBioDraft(nextBase.bio)
          }
          if (
            nextBase.homeGreeting !== curBase.homeGreeting &&
            slot.queuedIntent.homeGreeting === undefined &&
            !localTouchedFieldsRef.current.has('homeGreeting') &&
            !slot.conflictFields.has('homeGreeting') &&
            slot.failedDraft?.homeGreeting === undefined
          ) {
            setHomeGreetingDraft(nextBase.homeGreeting)
          }
          if (
            nextBase.accentColor !== curBase.accentColor &&
            slot.queuedIntent.accentColor === undefined &&
            !localTouchedFieldsRef.current.has('accentColor') &&
            !slot.conflictFields.has('accentColor') &&
            slot.failedDraft?.accentColor === undefined
          ) {
            setAccentDraft(nextBase.accentColor)
          }
          if (
            nextBase.primaryModelKey !== curBase.primaryModelKey &&
            slot.queuedIntent.primaryModelKey === undefined &&
            !localTouchedFieldsRef.current.has('primaryModel') &&
            !slot.conflictFields.has('primaryModel') &&
            slot.failedDraft?.primaryModelKey === undefined
          ) {
            setPrimaryModelKeyDraft(nextBase.primaryModelKey)
          }
        }
      }
      if (slot.failedDraft?.errorMessage) {
        setActionError(slot.failedDraft.errorMessage)
      } else if (!coordinator.hasPendingAgentTask(agentId)) {
        setActionError(null)
      }
    })
  }, [agentId, cancelPersonaDebounce, coordinator])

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
    const nextPersonaKey = serializePersonaSourceKey(
      snapshotProfile.personaSource,
      snapshotProfile.personaStatus,
    )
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
    let nextMergedBase: ProfileFormBaseline = curBase

    if (personaSourceChanged) {
      // R2-P1-04b: Only in-flight persona/link ops mask SSE persona conflicts (never an unrelated displayName save).
      const personaInFlight =
        inFlightFieldsRef.current.persona > 0 ||
        inFlightFieldsRef.current.externalPath > 0 ||
        coordinator.hasPendingAgentPersonaOp(agentId)
      const prevIsExternal = prevObserved.personaKey.startsWith('external:')
      const nextIsExternal = nextPersonaKey.startsWith('external:')
      const sourceModeOrPathChanged =
        prevIsExternal !== nextIsExternal ||
        (prevIsExternal && nextIsExternal && prevObserved.personaKey !== nextPersonaKey)
      const localPersonaDirty =
        localTouchedFieldsRef.current.has('persona') ||
        fieldVersionsRef.current.persona !== committedVersionsRef.current.persona ||
        personaDraftRef.current !== savedPersonaContentRef.current
      const localExternalPathDirty =
        localTouchedFieldsRef.current.has('externalPath') ||
        fieldVersionsRef.current.externalPath !== committedVersionsRef.current.externalPath
      if (!personaInFlight) {
        const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
        const nextSnapSha = extractPersonaSha256(snapshotProfile.personaStatus)
        // R4-P2-01: Ignore delayed self-echo SSE matching our own just-committed managed SHA.
        const isOwnPersonaEcho =
          !sourceModeOrPathChanged &&
          nextSnapSha !== null &&
          slot.lastCommittedPersonaSha256 === nextSnapSha
        if (!isOwnPersonaEcho) {
          slot.personaEpoch += 1
          slot.lastPersonaCommitOrigin = 'external'
          if (
            sourceModeOrPathChanged ? localPersonaDirty || localExternalPathDirty : localPersonaDirty
          ) {
            // P1-06, R2-P1-05 & R3-P1-04: Persist conflict & draft in coordinator so it survives unmount!
            cancelPersonaDebounce()
            conflictSuspendedFieldsRef.current.add('persona')
            coordinator.markAgentConflict(
              agentId,
              'persona',
              { managedContent: personaDraftRef.current },
              slot,
            )
            if (sourceModeOrPathChanged) {
              conflictSuspendedFieldsRef.current.add('externalPath')
              coordinator.markAgentConflict(
                agentId,
                'externalPath',
                { externalPath: d.externalPathDraft },
                slot,
              )
            }
            hadConflict = true
          } else {
            if (sourceModeOrPathChanged) {
              const nextTrack =
                snapshotProfile.personaSource?.kind === 'external' ? 'external' : 'managed'
              slot.intendedPersonaMode = nextTrack
              slot.sourceSeq += 1
              // R5-P1-01: Invalidate previous body readiness on source switch until the new managed SOUL.md read succeeds!
              setManagedBodyReady(false)
              managedBodyReadyRef.current = false
              setPersonaTrackTab(nextTrack)
              setExternalPathDraft(
                snapshotProfile.personaSource?.kind === 'external'
                  ? (snapshotProfile.personaSource.filePath ?? '')
                  : '',
              )
            }
            void loadAgentData(agentId, { hydrateForm: false, syncPersonaDraftIfClean: true })
          }
        }
      }
    }

    const activeSlot = coordinator.peekAgentSlot(agentId)
    const applyField = <K extends keyof ProfileFormBaseline>(
      key: K,
      versionKey: EditableProfileField,
      applyDraft: () => void,
    ): void => {
      if (nextSnapBase[key] === curBase[key]) return
      // R4-P2-01 & R5-P2-03: Recognize our own in-flight / just-committed value echoing via SSE (even across remounts!).
      const isOwnEcho =
        activeSlot?.lastCommittedBaseline?.[key] === nextSnapBase[key] ||
        activeSlot?.inFlightProfileValues[key] === nextSnapBase[key] ||
        (activeSlot &&
          coordinator.hasPendingAgentTask(agentId) &&
          activeSlot.queuedIntent[key] === nextSnapBase[key])
      if (isOwnEcho) {
        baselineChanged = true
        nextMergedBase = { ...nextMergedBase, [key]: nextSnapBase[key] }
        return
      }
      const isInFlight = inFlightFieldsRef.current[versionKey] > 0
      const isLocallyDirty =
        fieldVersionsRef.current[versionKey] !== committedVersionsRef.current[versionKey] ||
        draftNorm[key] !== curBase[key]
      if (!isLocallyDirty && !isInFlight) {
        baselineChanged = true
        nextMergedBase = { ...nextMergedBase, [key]: nextSnapBase[key] }
        applyDraft()
      } else if (!isInFlight && draftNorm[key] !== nextSnapBase[key]) {
        baselineChanged = true
        nextMergedBase = { ...nextMergedBase, [key]: nextSnapBase[key] }
        // P1-06 & R3-P1-04: Persist conflict & draft in coordinator so it survives tab switch.
        conflictSuspendedFieldsRef.current.add(versionKey)
        const draftPatch =
          key === 'displayName'
            ? { displayName: d.displayNameDraft }
            : key === 'bio'
              ? { bio: d.bioDraft }
              : key === 'homeGreeting'
                ? { homeGreeting: d.homeGreetingDraft }
                : key === 'accentColor'
                  ? { accentColor: d.accentDraft }
                  : { primaryModelKey: d.primaryModelKeyDraft }
        coordinator.markAgentConflict(agentId, versionKey, draftPatch)
        hadConflict = true
      }
    }

    applyField('displayName', 'displayName', () =>
      setDisplayNameDraft(snapshotProfile.displayName ?? ''),
    )
    applyField('bio', 'bio', () => setBioDraft(snapshotProfile.bio ?? ''))
    applyField('homeGreeting', 'homeGreeting', () =>
      setHomeGreetingDraft(sanitizeHomeGreeting(snapshotProfile.homeGreeting ?? '')),
    )
    applyField('accentColor', 'accentColor', () =>
      setAccentDraft(snapshotProfile.accentColor ?? ''),
    )
    applyField('primaryModelKey', 'primaryModel', () =>
      setPrimaryModelKeyDraft(serializeModelRoute(snapshotProfile.primaryModel)),
    )

    if (baselineChanged) {
      setProfileBaseline(nextMergedBase)
      coordinator.getAgentSlot(agentId, incarnationKeyRef.current).lastCommittedBaseline =
        nextMergedBase
    }
    if (hadConflict) {
      setExternalConflict(true)
    }
  }, [agentId, busyAction, cancelPersonaDebounce, coordinator, detailLoadedForAgentId, loadAgentData, snapshotProfile])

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
  // R2-P2-01 & R3-P1-10: Disable editable controls during both initial hydration AND forced Reload.
  const isDetailLoaded =
    detailLoadedForAgentId === agentId && profileBaseline !== null && !loadingProfile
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

  const isPersonaDirty =
    isDetailLoaded &&
    persistedTrack === 'managed' &&
    personaDraft !== savedPersonaContent

  const isExternalPathDirty =
    isDetailLoaded &&
    personaTrackTab === 'external' &&
    externalPathDraft.trim().length > 0 &&
    (persistedTrack !== 'external' || externalPathDraft.trim() !== savedExternalPath)

  // Compatibility no-op: auto-save flushes on switch/unmount without blocking navigation
  useEffect(() => {
    onDirtyChange?.(false)
  }, [agentId, onDirtyChange])

  const isAccentValid = accentDraft.trim().length === 0 || isValidHexColor(accentDraft)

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

  const followDefaultModelLabel = useMemo(
    () =>
      formatFollowGlobalDefaultModelLabel({
        defaultModel: state.defaultModel,
        modelCatalogGroups: state.modelCatalogGroups,
        locale,
        t,
      }),
    [locale, state.defaultModel, state.modelCatalogGroups, t],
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
  // Serialized Auto-Save Helpers & Handlers
  // -------------------------------------------------------------------------

  const applyPersonaReadResult = useCallback(
    (
      targetAgent: string,
      res: {
        readonly content: string
        readonly source: ApsisAgentProfileSummaryLike['personaSource']
        readonly status: ApsisAgentProfileSummaryLike['personaStatus']
      },
      options?: {
        readonly fullContentOverride?: string
        readonly forceSyncPersonaDraft?: boolean
        readonly expectedPersonaVersion?: number
        readonly forceSyncExternalPath?: boolean
        readonly expectedExternalPathVersion?: number
        readonly expectedSourceSeq?: number
      },
    ) => {
      // Invalidate any earlier silent status refresh so stale responses never clobber new persona state
      statusRefreshSeqRef.current += 1
      const slot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
      const sourceSeqMatches =
        options?.expectedSourceSeq === undefined || slot.sourceSeq === options.expectedSourceSeq

      // R2-P1-06: Stale source-transition responses must never overwrite a newer source track or draft.
      if (!sourceSeqMatches) {
        return
      }

      const effectiveContent = options?.fullContentOverride ?? res.content
      setSavedPersonaContent(effectiveContent)
      savedPersonaContentRef.current = effectiveContent
      slot.lastCommittedPersona = effectiveContent
      slot.lastCommittedPersonaSha256 = extractPersonaSha256(res.status)

      const shouldSyncPersona =
        options?.forceSyncPersonaDraft === true ||
        (options?.expectedPersonaVersion !== undefined &&
          fieldVersionsRef.current.persona === options.expectedPersonaVersion)
      if (shouldSyncPersona) {
        setPersonaDraft(effectiveContent)
        personaDraftRef.current = effectiveContent
        committedVersionsRef.current.persona = fieldVersionsRef.current.persona
        localTouchedFieldsRef.current.delete('persona')
      }

      const nextTrack = res.source?.kind === 'external' ? 'external' : 'managed'
      setPersonaTrackTab(nextTrack)
      slot.intendedPersonaMode = nextTrack
      setManagedBodyReady(nextTrack === 'managed')
      managedBodyReadyRef.current = nextTrack === 'managed'
      setCopyCachedToManaged(false)

      const nextExternalPath = res.source?.kind === 'external' ? (res.source.filePath ?? '') : ''
      slot.lastCommittedExternalPath = nextExternalPath.trim()

      const shouldSyncExternalPath =
        options?.forceSyncExternalPath === true ||
        (options?.expectedExternalPathVersion !== undefined &&
          fieldVersionsRef.current.externalPath === options.expectedExternalPathVersion)
      if (shouldSyncExternalPath) {
        setExternalPathDraft(nextExternalPath)
        committedVersionsRef.current.externalPath = fieldVersionsRef.current.externalPath
        localTouchedFieldsRef.current.delete('externalPath')
      }

      if (lastObservedSnapshotRef.current && lastObservedSnapshotRef.current.agentId === targetAgent) {
        lastObservedSnapshotRef.current = {
          ...lastObservedSnapshotRef.current,
          personaKey: serializePersonaSourceKey(res.source, res.status),
        }
      }
      setLoadedProfile(prev => {
        const base =
          prev && prev.agentId === targetAgent
            ? prev
            : (snapshotProfileRef.current ?? { agentId: targetAgent, displayName: targetAgent })
        return {
          ...base,
          ...(res.source ? { personaSource: res.source } : {}),
          ...(res.status ? { personaStatus: res.status } : {}),
        }
      })
    },
    [coordinator],
  )

  const commitProfilePatch = useCallback(
    (
      targetAgent: string,
      patch: ApsisUpdateAgentProfileInputLike,
      commitVersions: Partial<Record<EditableProfileField, number>>,
    ): Promise<void> => {
      const patchFields = (Object.keys(commitVersions) as EditableProfileField[]).filter(
        key => commitVersions[key] !== undefined,
      )
      if (patchFields.length === 0) return Promise.resolve()

      const taskIncarnation =
        currentAgentIdRef.current === targetAgent ? incarnationKeyRef.current : null
      const slot = coordinator.getAgentSlot(targetAgent, taskIncarnation)
      const queuedDisplayName = patch.displayName !== undefined ? patch.displayName.trim() : undefined
      const queuedBio = patch.bio !== undefined ? patch.bio.trim() : undefined
      const queuedGreeting =
        patch.homeGreeting !== undefined
          ? sanitizeHomeGreeting(patch.homeGreeting ?? '').trim()
          : undefined
      const queuedAccent =
        patch.accentColor !== undefined ? patch.accentColor.trim().toUpperCase() : undefined
      const queuedModelKey =
        patch.primaryModel !== undefined ? serializeModelRoute(patch.primaryModel) : undefined

      const retriedKeys: (
        | 'displayName'
        | 'bio'
        | 'homeGreeting'
        | 'accentColor'
        | 'primaryModelKey'
      )[] = []
      if (queuedDisplayName !== undefined) {
        slot.queuedIntent.displayName = queuedDisplayName
        retriedKeys.push('displayName')
      }
      if (queuedBio !== undefined) {
        slot.queuedIntent.bio = queuedBio
        retriedKeys.push('bio')
      }
      if (queuedGreeting !== undefined) {
        slot.queuedIntent.homeGreeting = queuedGreeting
        retriedKeys.push('homeGreeting')
      }
      if (queuedAccent !== undefined) {
        slot.queuedIntent.accentColor = queuedAccent
        retriedKeys.push('accentColor')
      }
      if (queuedModelKey !== undefined) {
        slot.queuedIntent.primaryModelKey = queuedModelKey
        retriedKeys.push('primaryModelKey')
      }
      // R2-P1-02: Superseding a previously failed field immediately clears its stale failedDraft.
      if (retriedKeys.length > 0) {
        coordinator.clearAgentFailedFields(targetAgent, retriedKeys)
      }

      const baseAtEnqueue =
        slot.lastCommittedBaseline ??
        (loadedProfileRef.current?.agentId === targetAgent ? baselineRef.current : null)
      const capturedQueueGen = slot.queueGeneration
      const sessionToken = agentSessionTokenRef.current

      return enqueueAgentSave(
        targetAgent,
        async () => {
          let markedInFlight = false
          try {
            // R3-P1-07 & R4-P1-06: Strict slot identity + forced-reload generation guard.
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            const confirmed =
              slot.lastCommittedBaseline ??
              (loadedProfileRef.current?.agentId === targetAgent ? baselineRef.current : null)

            // R4-P1-05: Read LIVE adapter snapshot at dequeue time (works even when old component unmounted,
            // when a different field B was ahead in queue, or when prior B failed!) and compare against base.
            const liveSnapBefore =
              adapter.state.getSnapshot().profiles.find(p => p.agentId === targetAgent) ?? null
            const liveSnapBase = liveSnapBefore ? extractProfileBaseline(liveSnapBefore) : null
            const liveSnapIsNewer =
              liveSnapBefore !== null &&
              typeof liveSnapBefore.updatedAt === 'string' &&
              (slot.lastCommittedUpdatedAt === null ||
                liveSnapBefore.updatedAt > slot.lastCommittedUpdatedAt)

            const checkRemoteDiverged = (
              field: EditableProfileField,
              baseKey: keyof ProfileFormBaseline,
            ): boolean => {
              if (slot.conflictFields.has(field)) return true
              if (!liveSnapIsNewer || !liveSnapBase) return false
              const remoteVal = liveSnapBase[baseKey]
              const expectedPrev = baseAtEnqueue?.[baseKey] ?? confirmed?.[baseKey]
              if (
                expectedPrev !== undefined &&
                remoteVal !== expectedPrev &&
                remoteVal !== slot.lastCommittedBaseline?.[baseKey]
              ) {
                return true
              }
              return false
            }

            // R3-P1-05 & R4-P1-05: Suspend any field whose remote value diverged before dequeue!
            const skipNameConflict =
              patch.displayName !== undefined && checkRemoteDiverged('displayName', 'displayName')
            const skipBioConflict =
              patch.bio !== undefined && checkRemoteDiverged('bio', 'bio')
            const skipGreetingConflict =
              patch.homeGreeting !== undefined &&
              checkRemoteDiverged('homeGreeting', 'homeGreeting')
            const skipAccentConflict =
              patch.accentColor !== undefined && checkRemoteDiverged('accentColor', 'accentColor')
            const skipModelConflict =
              patch.primaryModel !== undefined &&
              checkRemoteDiverged('primaryModel', 'primaryModelKey')

            if (skipNameConflict && queuedDisplayName !== undefined) {
              if (slot.queuedIntent.displayName === queuedDisplayName) delete slot.queuedIntent.displayName
              coordinator.markAgentConflict(targetAgent, 'displayName', { displayName: queuedDisplayName }, slot)
            }
            if (skipBioConflict && queuedBio !== undefined) {
              if (slot.queuedIntent.bio === queuedBio) delete slot.queuedIntent.bio
              coordinator.markAgentConflict(targetAgent, 'bio', { bio: queuedBio }, slot)
            }
            if (skipGreetingConflict && queuedGreeting !== undefined) {
              if (slot.queuedIntent.homeGreeting === queuedGreeting) delete slot.queuedIntent.homeGreeting
              coordinator.markAgentConflict(targetAgent, 'homeGreeting', { homeGreeting: queuedGreeting }, slot)
            }
            if (skipAccentConflict && queuedAccent !== undefined) {
              if (slot.queuedIntent.accentColor === queuedAccent) delete slot.queuedIntent.accentColor
              coordinator.markAgentConflict(targetAgent, 'accentColor', { accentColor: queuedAccent }, slot)
            }
            if (skipModelConflict && queuedModelKey !== undefined) {
              if (slot.queuedIntent.primaryModelKey === queuedModelKey) delete slot.queuedIntent.primaryModelKey
              coordinator.markAgentConflict(targetAgent, 'primaryModel', { primaryModelKey: queuedModelKey }, slot)
            }

            const nextDisplayName =
              !skipNameConflict &&
              patch.displayName !== undefined &&
              (!confirmed || patch.displayName.trim() !== confirmed.displayName)
                ? patch.displayName
                : undefined
            const nextBio =
              !skipBioConflict &&
              patch.bio !== undefined &&
              (!confirmed || patch.bio.trim() !== confirmed.bio)
                ? patch.bio
                : undefined
            const nextHomeGreeting =
              !skipGreetingConflict &&
              patch.homeGreeting !== undefined &&
              (!confirmed ||
                sanitizeHomeGreeting(patch.homeGreeting ?? '').trim() !== confirmed.homeGreeting)
                ? patch.homeGreeting
                : undefined
            const nextAccentColor =
              !skipAccentConflict &&
              patch.accentColor !== undefined &&
              (!confirmed || patch.accentColor.trim().toUpperCase() !== confirmed.accentColor)
                ? patch.accentColor
                : undefined
            const nextPrimaryModel =
              !skipModelConflict &&
              patch.primaryModel !== undefined &&
              (!confirmed || serializeModelRoute(patch.primaryModel) !== confirmed.primaryModelKey)
                ? patch.primaryModel
                : undefined

            const effectivePatch: ApsisUpdateAgentProfileInputLike = {
              ...(nextDisplayName !== undefined ? { displayName: nextDisplayName } : {}),
              ...(nextBio !== undefined ? { bio: nextBio } : {}),
              ...(nextHomeGreeting !== undefined ? { homeGreeting: nextHomeGreeting } : {}),
              ...(nextAccentColor !== undefined ? { accentColor: nextAccentColor } : {}),
              ...(nextPrimaryModel !== undefined ? { primaryModel: nextPrimaryModel } : {}),
            }

            if (Object.keys(effectivePatch).length === 0) {
              if (queuedDisplayName !== undefined && slot.queuedIntent.displayName === queuedDisplayName) {
                delete slot.queuedIntent.displayName
              }
              if (queuedBio !== undefined && slot.queuedIntent.bio === queuedBio) {
                delete slot.queuedIntent.bio
              }
              if (queuedGreeting !== undefined && slot.queuedIntent.homeGreeting === queuedGreeting) {
                delete slot.queuedIntent.homeGreeting
              }
              if (queuedAccent !== undefined && slot.queuedIntent.accentColor === queuedAccent) {
                delete slot.queuedIntent.accentColor
              }
              if (queuedModelKey !== undefined && slot.queuedIntent.primaryModelKey === queuedModelKey) {
                delete slot.queuedIntent.primaryModelKey
              }
              coordinator.clearAgentFailedFields(targetAgent, retriedKeys, slot)
              if (
                mountedRef.current &&
                currentAgentIdRef.current === targetAgent &&
                agentSessionTokenRef.current === sessionToken
              ) {
                if (slot.conflictFields.size > 0) {
                  for (const f of slot.conflictFields) conflictSuspendedFieldsRef.current.add(f)
                  setExternalConflict(true)
                }
                for (const field of patchFields) {
                  if (slot.conflictFields.has(field)) continue
                  const ver = commitVersions[field]
                  if (ver !== undefined && fieldVersionsRef.current[field] === ver) {
                    committedVersionsRef.current[field] = ver
                    localTouchedFieldsRef.current.delete(field)
                  }
                }
              }
              return
            }

            if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
              setActionError(null)
            }

            // R4-P1-05 & R5-P2-03: Mark fields in-flight on both ref and shared coordinator slot right before HTTP call.
            if (
              currentAgentIdRef.current === targetAgent &&
              agentSessionTokenRef.current === sessionToken
            ) {
              markedInFlight = true
              for (const field of patchFields) {
                inFlightFieldsRef.current[field] += 1
              }
            }
            if (nextDisplayName !== undefined) slot.inFlightProfileValues.displayName = nextDisplayName.trim()
            if (nextBio !== undefined) slot.inFlightProfileValues.bio = nextBio.trim()
            if (nextHomeGreeting !== undefined) {
              slot.inFlightProfileValues.homeGreeting = sanitizeHomeGreeting(nextHomeGreeting ?? '').trim()
            }
            if (nextAccentColor !== undefined) {
              slot.inFlightProfileValues.accentColor = nextAccentColor.trim().toUpperCase()
            }
            if (nextPrimaryModel !== undefined) {
              slot.inFlightProfileValues.primaryModelKey = serializeModelRoute(nextPrimaryModel)
            }

            const updated = await adapter.profiles.updateProfile(targetAgent, effectivePatch)
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            const prevForAgent =
              loadedProfileRef.current?.agentId === targetAgent ? loadedProfileRef.current : null
            const merged = mergeUpdatedProfilePreservingStatus(prevForAgent, updated)
            const savedBase = extractProfileBaseline(merged)

            // P2-03 & R4-P1-05: Read LIVE adapter snapshot (never stale unmounted ref!) after response.
            const latestSnap =
              adapter.state.getSnapshot().profiles.find(p => p.agentId === targetAgent) ??
              snapshotProfileRef.current
            const hasNewerRemoteSnap =
              latestSnap !== null &&
              latestSnap.agentId === targetAgent &&
              typeof latestSnap.updatedAt === 'string' &&
              typeof updated.updatedAt === 'string' &&
              latestSnap.updatedAt > updated.updatedAt
            const authoritativeProfile = hasNewerRemoteSnap
              ? mergeUpdatedProfilePreservingStatus(merged, latestSnap)
              : merged
            const authoritativeBase = extractProfileBaseline(authoritativeProfile)

            // R5-P1-02 & R6-P1-02: Before absorbing `authoritativeBase` / `updatedAt` into the slot,
            // ALWAYS check whether any OTHER queued field diverged from `prevSlotBase` (even when B's
            // own response already carried remote D with the same `updatedAt`!).
            const prevSlotBase = slot.lastCommittedBaseline
            if (prevSlotBase) {
              const checkOtherQueuedField = (
                field: EditableProfileField,
                key: keyof ProfileFormBaseline,
                wasInThisPatch: boolean,
              ): void => {
                if (wasInThisPatch) return
                const queuedVal = slot.queuedIntent[key]
                if (queuedVal === undefined) return
                if (
                  authoritativeBase[key] !== prevSlotBase[key] &&
                  authoritativeBase[key] !== queuedVal
                ) {
                  coordinator.markAgentConflict(
                    targetAgent,
                    field,
                    { [key]: queuedVal } as Partial<typeof slot.conflictDrafts>,
                    slot,
                  )
                }
              }
              checkOtherQueuedField('displayName', 'displayName', nextDisplayName !== undefined)
              checkOtherQueuedField('bio', 'bio', nextBio !== undefined)
              checkOtherQueuedField('homeGreeting', 'homeGreeting', nextHomeGreeting !== undefined)
              checkOtherQueuedField('accentColor', 'accentColor', nextAccentColor !== undefined)
              checkOtherQueuedField('primaryModel', 'primaryModelKey', nextPrimaryModel !== undefined)
            }

            slot.lastCommittedBaseline = authoritativeBase
            slot.lastCommittedUpdatedAt =
              authoritativeProfile.updatedAt ?? updated.updatedAt ?? slot.lastCommittedUpdatedAt
            if (queuedDisplayName !== undefined && slot.queuedIntent.displayName === queuedDisplayName) {
              delete slot.queuedIntent.displayName
            }
            if (queuedBio !== undefined && slot.queuedIntent.bio === queuedBio) {
              delete slot.queuedIntent.bio
            }
            if (queuedGreeting !== undefined && slot.queuedIntent.homeGreeting === queuedGreeting) {
              delete slot.queuedIntent.homeGreeting
            }
            if (queuedAccent !== undefined && slot.queuedIntent.accentColor === queuedAccent) {
              delete slot.queuedIntent.accentColor
            }
            if (queuedModelKey !== undefined && slot.queuedIntent.primaryModelKey === queuedModelKey) {
              delete slot.queuedIntent.primaryModelKey
            }
            coordinator.clearAgentFailedFields(targetAgent, retriedKeys, slot)

            // R3-P1-04 & R3-P1-05: Record conflicts into coordinator even if unmounted, so queued C is blocked!
            let remoteConflictDetected = false
            const markRemoteConflictIfDiverged = (
              field: EditableProfileField,
              wasInPatch: boolean,
              savedVal: string,
              remoteVal: string,
              draftPatch: Partial<typeof slot.conflictDrafts>,
            ): boolean => {
              if (!wasInPatch) return false
              if (hasNewerRemoteSnap && remoteVal !== savedVal) {
                conflictSuspendedFieldsRef.current.add(field)
                coordinator.markAgentConflict(targetAgent, field, draftPatch, slot)
                remoteConflictDetected = true
                return true
              }
              return false
            }

            // R6-P1-04: Never let an older unmounted closure's `draftsRef` downgrade an already-preserved newer conflict draft!
            const pickConflictDraft = <K extends keyof typeof slot.conflictDrafts>(
              key: K,
              localDraft: (typeof slot.conflictDrafts)[K],
            ): (typeof slot.conflictDrafts)[K] =>
              slot.conflictDrafts[key] ??
              slot.queuedIntent[key] ??
              (mountedRef.current &&
              currentAgentIdRef.current === targetAgent &&
              agentSessionTokenRef.current === sessionToken
                ? localDraft
                : undefined)

            const nameConflicted = markRemoteConflictIfDiverged(
              'displayName',
              nextDisplayName !== undefined,
              savedBase.displayName,
              authoritativeBase.displayName,
              {
                displayName:
                  pickConflictDraft('displayName', draftsRef.current.displayNameDraft) ??
                  savedBase.displayName,
              },
            )
            const bioConflicted = markRemoteConflictIfDiverged(
              'bio',
              nextBio !== undefined,
              savedBase.bio,
              authoritativeBase.bio,
              { bio: pickConflictDraft('bio', draftsRef.current.bioDraft) ?? savedBase.bio },
            )
            const greetingConflicted = markRemoteConflictIfDiverged(
              'homeGreeting',
              nextHomeGreeting !== undefined,
              savedBase.homeGreeting,
              authoritativeBase.homeGreeting,
              {
                homeGreeting:
                  pickConflictDraft('homeGreeting', draftsRef.current.homeGreetingDraft) ??
                  savedBase.homeGreeting,
              },
            )
            const accentConflicted = markRemoteConflictIfDiverged(
              'accentColor',
              nextAccentColor !== undefined,
              savedBase.accentColor,
              authoritativeBase.accentColor,
              {
                accentColor:
                  pickConflictDraft('accentColor', draftsRef.current.accentDraft) ??
                  savedBase.accentColor,
              },
            )
            const modelConflicted = markRemoteConflictIfDiverged(
              'primaryModel',
              nextPrimaryModel !== undefined,
              savedBase.primaryModelKey,
              authoritativeBase.primaryModelKey,
              {
                primaryModelKey:
                  pickConflictDraft('primaryModelKey', draftsRef.current.primaryModelKeyDraft) ??
                  savedBase.primaryModelKey,
              },
            )

            if (
              !mountedRef.current ||
              currentAgentIdRef.current !== targetAgent ||
              agentSessionTokenRef.current !== sessionToken
            ) {
              return
            }

            setLoadedProfile(authoritativeProfile)
            setProfileBaseline(prev => {
              if (!prev) return authoritativeBase
              return {
                displayName:
                  nextDisplayName !== undefined || hasNewerRemoteSnap
                    ? authoritativeBase.displayName
                    : prev.displayName,
                bio:
                  nextBio !== undefined || hasNewerRemoteSnap ? authoritativeBase.bio : prev.bio,
                homeGreeting:
                  nextHomeGreeting !== undefined || hasNewerRemoteSnap
                    ? authoritativeBase.homeGreeting
                    : prev.homeGreeting,
                accentColor:
                  nextAccentColor !== undefined || hasNewerRemoteSnap
                    ? authoritativeBase.accentColor
                    : prev.accentColor,
                primaryModelKey:
                  nextPrimaryModel !== undefined || hasNewerRemoteSnap
                    ? authoritativeBase.primaryModelKey
                    : prev.primaryModelKey,
              }
            })

            const reconcileField = (
              field: EditableProfileField,
              wasInPatch: boolean,
              conflicted: boolean,
              applyRemoteDraft: () => void,
            ): void => {
              if (!wasInPatch || conflicted) return
              const ver = commitVersions[field]
              if (ver === undefined || fieldVersionsRef.current[field] !== ver) return
              committedVersionsRef.current[field] = ver
              localTouchedFieldsRef.current.delete(field)
              conflictSuspendedFieldsRef.current.delete(field)
              coordinator.clearAgentConflictField(targetAgent, field, slot)
              applyRemoteDraft()
            }

            reconcileField('displayName', nextDisplayName !== undefined, nameConflicted, () =>
              setDisplayNameDraft(authoritativeProfile.displayName ?? ''),
            )
            reconcileField('bio', nextBio !== undefined, bioConflicted, () =>
              setBioDraft(authoritativeProfile.bio ?? ''),
            )
            reconcileField('homeGreeting', nextHomeGreeting !== undefined, greetingConflicted, () =>
              setHomeGreetingDraft(sanitizeHomeGreeting(authoritativeProfile.homeGreeting ?? '')),
            )
            reconcileField('accentColor', nextAccentColor !== undefined, accentConflicted, () =>
              setAccentDraft(authoritativeProfile.accentColor ?? ''),
            )
            reconcileField('primaryModel', nextPrimaryModel !== undefined, modelConflicted, () =>
              setPrimaryModelKeyDraft(serializeModelRoute(authoritativeProfile.primaryModel)),
            )

            if (remoteConflictDetected || slot.conflictFields.size > 0) {
              setExternalConflict(true)
            } else if (conflictSuspendedFieldsRef.current.size === 0) {
              setExternalConflict(false)
            }

            lastObservedSnapshotRef.current = {
              agentId: targetAgent,
              base: authoritativeBase,
              avatar: authoritativeProfile.avatar,
              personaKey: serializePersonaSourceKey(
                authoritativeProfile.personaSource,
                authoritativeProfile.personaStatus,
              ),
            }

            notifySaved()
            void refreshProfileStatusSilently(targetAgent)
          } catch (err) {
            // R5-P2-02: Late failures from pre-reload tasks must NEVER resurrect discarded drafts!
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            const errMsg = formatActionError(err, tRef.current)
            if (queuedDisplayName !== undefined && slot.queuedIntent.displayName === queuedDisplayName) {
              delete slot.queuedIntent.displayName
            }
            if (queuedBio !== undefined && slot.queuedIntent.bio === queuedBio) {
              delete slot.queuedIntent.bio
            }
            if (queuedGreeting !== undefined && slot.queuedIntent.homeGreeting === queuedGreeting) {
              delete slot.queuedIntent.homeGreeting
            }
            if (queuedAccent !== undefined && slot.queuedIntent.accentColor === queuedAccent) {
              delete slot.queuedIntent.accentColor
            }
            if (queuedModelKey !== undefined && slot.queuedIntent.primaryModelKey === queuedModelKey) {
              delete slot.queuedIntent.primaryModelKey
            }
            coordinator.recordAgentFailure(
              targetAgent,
              {
                ...(queuedDisplayName !== undefined ? { displayName: queuedDisplayName } : {}),
                ...(queuedBio !== undefined ? { bio: queuedBio } : {}),
                ...(queuedGreeting !== undefined ? { homeGreeting: queuedGreeting } : {}),
                ...(queuedAccent !== undefined ? { accentColor: queuedAccent } : {}),
                ...(queuedModelKey !== undefined ? { primaryModelKey: queuedModelKey } : {}),
              },
              errMsg,
              slot,
            )
            if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
              setActionError(errMsg)
            }
          } finally {
            if (queuedDisplayName !== undefined && slot.inFlightProfileValues.displayName === queuedDisplayName) {
              delete slot.inFlightProfileValues.displayName
            }
            if (queuedBio !== undefined && slot.inFlightProfileValues.bio === queuedBio) {
              delete slot.inFlightProfileValues.bio
            }
            if (queuedGreeting !== undefined && slot.inFlightProfileValues.homeGreeting === queuedGreeting) {
              delete slot.inFlightProfileValues.homeGreeting
            }
            if (queuedAccent !== undefined && slot.inFlightProfileValues.accentColor === queuedAccent) {
              delete slot.inFlightProfileValues.accentColor
            }
            if (queuedModelKey !== undefined && slot.inFlightProfileValues.primaryModelKey === queuedModelKey) {
              delete slot.inFlightProfileValues.primaryModelKey
            }
            if (markedInFlight && agentSessionTokenRef.current === sessionToken) {
              for (const field of patchFields) {
                inFlightFieldsRef.current[field] = Math.max(
                  0,
                  inFlightFieldsRef.current[field] - 1,
                )
              }
            }
          }
        },
        { incarnationKey: taskIncarnation, slot },
      )
    },
    [
      adapter.profiles,
      adapter.state,
      coordinator,
      enqueueAgentSave,
      notifySaved,
      refreshProfileStatusSilently,
    ],
  )

  const commitManagedPersona = useCallback(
    (targetAgent: string, text: string, commitVersion: number): Promise<void> => {
      const taskIncarnation =
        currentAgentIdRef.current === targetAgent ? incarnationKeyRef.current : null
      const slot = coordinator.getAgentSlot(targetAgent, taskIncarnation)
      // R3-P1-01 & R5-P1-01: Never write managed persona if an external link is queued OR if the
      // current managed source body failed to load (prevents no-CAS overwrites after 503!).
      if (slot.queuedIntent.externalPath !== undefined) {
        return Promise.resolve()
      }
      if (currentAgentIdRef.current === targetAgent && !managedBodyReadyRef.current) {
        return Promise.resolve()
      }
      const capturedSourceSeq = slot.sourceSeq
      const capturedQueueGen = slot.queueGeneration
      // R3-P1-03 & R4-P1-01: Bind the draft to its original base SHA & epoch (preserving failed draft's base on retry!).
      const isRetryingFailedDraft = slot.failedDraft?.managedContent === text
      const capturedPersonaEpoch =
        isRetryingFailedDraft && slot.failedDraft?.basePersonaEpoch !== undefined
          ? slot.failedDraft.basePersonaEpoch
          : slot.personaEpoch
      const capturedBaseSha =
        isRetryingFailedDraft && slot.failedDraft?.basePersonaSha256 !== undefined
          ? slot.failedDraft.basePersonaSha256
          : slot.lastCommittedPersonaSha256
      slot.intendedPersonaMode = 'managed'
      slot.queuedIntent.personaMode = 'managed'
      slot.queuedIntent.managedContent = text
      // R2-P1-02: Superseding a failed managed write clears stale failedDraft immediately.
      coordinator.clearAgentFailedFields(targetAgent, ['managedContent'], slot)

      const sessionToken = agentSessionTokenRef.current
      if (currentAgentIdRef.current === targetAgent) {
        inFlightFieldsRef.current.persona += 1
      }

      const resolveLatestDraftOnConflict = (): string => {
        if (
          mountedRef.current &&
          currentAgentIdRef.current === targetAgent &&
          agentSessionTokenRef.current === sessionToken &&
          fieldVersionsRef.current.persona > commitVersion
        ) {
          cancelPersonaDebounce()
          return personaDraftRef.current
        }
        // R5-P1-03: Fall back to shared slot `latestUnsavedPersonaDraft` so even an unmounted old
        // closure preserves a newer debounced C typed in a remounted editor instance!
        return slot.latestUnsavedPersonaDraft ?? slot.queuedIntent.managedContent ?? text
      }

      let requestBaseSha = capturedBaseSha

      return enqueueAgentSave(
        targetAgent,
        async () => {
          try {
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            // P1-04 & R2-P1-06: Abort stale managed save and clean up queuedIntent when a real source switch occurred.
            if (
              slot.queuedIntent.externalPath !== undefined ||
              slot.sourceSeq !== capturedSourceSeq
            ) {
              if (slot.queuedIntent.managedContent === text) {
                delete slot.queuedIntent.managedContent
              }
              if (slot.queuedIntent.personaMode === 'managed') {
                delete slot.queuedIntent.personaMode
              }
              return
            }
            // R3-P1-03 & R3-P1-05: If a growth accept/rollback or external conflict advanced personaEpoch
            // before our turn, never overwrite the newer server content with stale M — preserve newest draft as conflict!
            if (
              slot.personaEpoch !== capturedPersonaEpoch ||
              slot.conflictFields.has('persona')
            ) {
              const latestText = resolveLatestDraftOnConflict()
              if (slot.queuedIntent.managedContent === text) {
                delete slot.queuedIntent.managedContent
              }
              if (slot.queuedIntent.personaMode === 'managed') {
                delete slot.queuedIntent.personaMode
              }
              coordinator.markAgentConflict(
                targetAgent,
                'persona',
                { managedContent: latestText },
                slot,
              )
              if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
                conflictSuspendedFieldsRef.current.add('persona')
                setExternalConflict(true)
              }
              return
            }
            if (slot.lastCommittedPersona !== null && slot.lastCommittedPersona === text) {
              coordinator.clearAgentFailedFields(targetAgent, ['managedContent'], slot)
              if (slot.queuedIntent.managedContent === text) {
                delete slot.queuedIntent.managedContent
              }
              if (
                mountedRef.current &&
                currentAgentIdRef.current === targetAgent &&
                agentSessionTokenRef.current === sessionToken &&
                fieldVersionsRef.current.persona === commitVersion
              ) {
                committedVersionsRef.current.persona = commitVersion
                localTouchedFieldsRef.current.delete('persona')
              }
              return
            }

            if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
              setActionError(null)
            }

            const snapBefore =
              adapter.state.getSnapshot().profiles.find(p => p.agentId === targetAgent) ??
              snapshotProfileRef.current
            const snapKeyBefore =
              snapBefore && snapBefore.agentId === targetAgent
                ? serializePersonaSourceKey(snapBefore.personaSource, snapBefore.personaStatus)
                : null
            // Use the base SHA captured at enqueue time (`R3-P1-03`), OR latest sequential local commit SHA if another
            // local write in the same epoch already succeeded cleanly right before us.
            const effectiveBaseSha =
              slot.lastPersonaCommitOrigin === 'local'
                ? (slot.lastCommittedPersonaSha256 ?? capturedBaseSha)
                : capturedBaseSha
            requestBaseSha = effectiveBaseSha
            const res = effectiveBaseSha
              ? await adapter.profiles.writeManagedPersona(targetAgent, text, {
                  expectedBaseSha256: effectiveBaseSha,
                })
              : await adapter.profiles.writeManagedPersona(targetAgent, text)
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            if (slot.queuedIntent.managedContent === text) {
              delete slot.queuedIntent.managedContent
            }
            if (slot.latestUnsavedPersonaDraft === text) {
              slot.latestUnsavedPersonaDraft = null
            }
            const resSha = extractPersonaSha256(res.status)
            if (slot.sourceSeq === capturedSourceSeq) {
              // P1-03 & R3-P1-02: Preserve full submitted text and tag commit origin as 'local'.
              slot.lastCommittedPersona = text
              slot.lastCommittedPersonaSha256 = resSha
              slot.lastPersonaCommitOrigin = 'local'
            }
            // R4-P2-05: Saving managed content cleanly clears any stale failed externalPath banner too.
            coordinator.clearAgentFailedFields(
              targetAgent,
              ['managedContent', 'externalPath', 'personaMode'],
              slot,
            )

            // R3-P1-06 & R4-P1-03: Check LIVE adapter snapshot for divergence while write B was in flight,
            // preserving any newer debounced C draft instead of reverting to B!
            const snapAfter =
              adapter.state.getSnapshot().profiles.find(p => p.agentId === targetAgent) ??
              snapshotProfileRef.current
            const snapKeyAfter =
              snapAfter && snapAfter.agentId === targetAgent
                ? serializePersonaSourceKey(snapAfter.personaSource, snapAfter.personaStatus)
                : null
            const resKey = serializePersonaSourceKey(res.source, res.status)
            const remoteDivergedDuringWrite =
              snapKeyAfter !== null &&
              snapKeyAfter !== snapKeyBefore &&
              snapKeyAfter !== resKey

            if (remoteDivergedDuringWrite) {
              const latestText = resolveLatestDraftOnConflict()
              slot.personaEpoch += 1
              coordinator.markAgentConflict(
                targetAgent,
                'persona',
                { managedContent: latestText },
                slot,
              )
              if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
                conflictSuspendedFieldsRef.current.add('persona')
                setExternalConflict(true)
              }
              return
            }

            if (
              !mountedRef.current ||
              currentAgentIdRef.current !== targetAgent ||
              agentSessionTokenRef.current !== sessionToken
            ) {
              return
            }

            applyPersonaReadResult(targetAgent, res, {
              fullContentOverride: text,
              expectedPersonaVersion: commitVersion,
              expectedSourceSeq: capturedSourceSeq,
            })
            conflictSuspendedFieldsRef.current.delete('persona')
            coordinator.clearAgentConflictField(targetAgent, 'persona', slot)
            notifySaved()
            void refreshPersonaVersions(targetAgent)
          } catch (err) {
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            if (slot.queuedIntent.managedContent === text) {
              delete slot.queuedIntent.managedContent
            }
            // R3-P1-06 & R4-P1-03: Strict backend 409 CAS conflict preserves latest local/debounced draft C!
            if (isPersonaConflictError(err)) {
              const latestText = resolveLatestDraftOnConflict()
              slot.personaEpoch += 1
              coordinator.markAgentConflict(
                targetAgent,
                'persona',
                { managedContent: latestText },
                slot,
              )
              if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
                conflictSuspendedFieldsRef.current.add('persona')
                setExternalConflict(true)
              }
              return
            }
            const errMsg = formatActionError(err, tRef.current)
            // R4-P1-01 & R5-P2-04: Record the ACTUAL `requestBaseSha` used by this write!
            coordinator.recordAgentFailure(
              targetAgent,
              {
                personaMode: 'managed',
                managedContent: text,
                basePersonaSha256: requestBaseSha,
                basePersonaEpoch: capturedPersonaEpoch,
              },
              errMsg,
              slot,
            )
            if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
              setActionError(errMsg)
            }
          } finally {
            // Cleanup runs in outer `.finally()` below so skipped generation-gated tasks still release counter.
          }
        },
        { isPersonaOp: true, incarnationKey: taskIncarnation, slot },
      ).finally(() => {
        if (agentSessionTokenRef.current === sessionToken) {
          inFlightFieldsRef.current.persona = Math.max(0, inFlightFieldsRef.current.persona - 1)
        }
      })
    },
    [
      adapter.profiles,
      adapter.state,
      applyPersonaReadResult,
      cancelPersonaDebounce,
      coordinator,
      enqueueAgentSave,
      notifySaved,
      refreshPersonaVersions,
    ],
  )

  const commitExternalPersonaPath = useCallback(
    (targetAgent: string, rawPath: string, commitVersion: number): Promise<void> => {
      const trimmed = rawPath.trim()
      if (!trimmed) return Promise.resolve()

      // P1-04: Cancel any pending managed debounce and bump sourceSeq so older managed writes cannot undo this link.
      cancelPersonaDebounce()
      const taskIncarnation =
        currentAgentIdRef.current === targetAgent ? incarnationKeyRef.current : null
      const slot = coordinator.getAgentSlot(targetAgent, taskIncarnation)
      slot.intendedPersonaMode = 'external'
      slot.sourceSeq += 1
      const capturedSourceSeq = slot.sourceSeq
      const capturedQueueGen = slot.queueGeneration
      const baseSourceKeyAtEnqueue =
        loadedProfileRef.current?.agentId === targetAgent
          ? serializePersonaSourceKey(loadedProfileRef.current.personaSource)
          : snapshotProfileRef.current?.agentId === targetAgent
            ? serializePersonaSourceKey(snapshotProfileRef.current.personaSource)
            : null
      slot.queuedIntent.personaMode = 'external'
      slot.queuedIntent.externalPath = trimmed
      delete slot.queuedIntent.managedContent
      coordinator.clearAgentFailedFields(targetAgent, ['externalPath'], slot)

      const sessionToken = agentSessionTokenRef.current
      if (currentAgentIdRef.current === targetAgent) {
        inFlightFieldsRef.current.externalPath += 1
        setLinkingExternal(true)
      }

      return enqueueAgentSave(
        targetAgent,
        async () => {
          try {
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            if (slot.sourceSeq !== capturedSourceSeq) {
              if (slot.queuedIntent.externalPath === trimmed) {
                delete slot.queuedIntent.externalPath
              }
              if (slot.queuedIntent.personaMode === 'external') {
                delete slot.queuedIntent.personaMode
              }
              return
            }
            // R6-P1-03: Re-verify live adapter persona source before linking so a queued external
            // link behind a slow name save never silently overwrites a remote source switch D!
            const liveSnapBeforeLink =
              adapter.state.getSnapshot().profiles.find(p => p.agentId === targetAgent) ?? null
            if (liveSnapBeforeLink && baseSourceKeyAtEnqueue !== null) {
              const liveSourceKey = serializePersonaSourceKey(liveSnapBeforeLink.personaSource)
              const ownExpectedSourceKey = slot.lastCommittedExternalPath
                ? `external:${slot.lastCommittedExternalPath}`
                : 'managed'
              if (
                liveSourceKey !== baseSourceKeyAtEnqueue &&
                liveSourceKey !== ownExpectedSourceKey
              ) {
                if (slot.queuedIntent.externalPath === trimmed) {
                  delete slot.queuedIntent.externalPath
                }
                coordinator.markAgentConflict(
                  targetAgent,
                  'externalPath',
                  { externalPath: trimmed },
                  slot,
                )
                if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
                  conflictSuspendedFieldsRef.current.add('externalPath')
                  setExternalConflict(true)
                }
                return
              }
            }
            if (slot.lastCommittedExternalPath === trimmed) {
              coordinator.clearAgentFailedFields(targetAgent, ['externalPath'], slot)
              if (slot.queuedIntent.externalPath === trimmed) {
                delete slot.queuedIntent.externalPath
              }
              if (
                mountedRef.current &&
                currentAgentIdRef.current === targetAgent &&
                agentSessionTokenRef.current === sessionToken &&
                fieldVersionsRef.current.externalPath === commitVersion
              ) {
                committedVersionsRef.current.externalPath = commitVersion
                localTouchedFieldsRef.current.delete('externalPath')
              }
              return
            }

            if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
              setActionError(null)
            }

            const res = await adapter.profiles.linkExternalPersona(targetAgent, trimmed)
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            if (slot.queuedIntent.externalPath === trimmed) {
              delete slot.queuedIntent.externalPath
            }
            // R3-P2-01: ALWAYS advance `lastCommittedExternalPath` to what the server actually committed
            // even when a newer link request (A -> B -> A) already incremented `sourceSeq`, so A is not skipped!
            slot.lastCommittedExternalPath =
              res.source?.kind === 'external' ? (res.source.filePath ?? '').trim() : ''
            slot.lastCommittedPersona = res.content
            slot.lastCommittedPersonaSha256 = null
            slot.personaEpoch += 1
            slot.lastPersonaCommitOrigin = 'external'
            coordinator.clearAgentFailedFields(targetAgent, ['externalPath', 'personaMode'], slot)

            if (
              !mountedRef.current ||
              currentAgentIdRef.current !== targetAgent ||
              agentSessionTokenRef.current !== sessionToken
            ) {
              return
            }

            applyPersonaReadResult(targetAgent, res, {
              forceSyncPersonaDraft: true,
              expectedExternalPathVersion: commitVersion,
              expectedSourceSeq: capturedSourceSeq,
            })
            conflictSuspendedFieldsRef.current.delete('externalPath')
            coordinator.clearAgentConflictField(targetAgent, 'externalPath', slot)
            setHistoryOpen(false)
            setSelectedVersionId(null)
            setSelectedVersionDetail(null)
            notifySaved()
          } catch (err) {
            if (
              !coordinator.isCurrentAgentSlot(targetAgent, slot) ||
              slot.queueGeneration !== capturedQueueGen
            ) {
              return
            }
            const errMsg = formatActionError(err, tRef.current)
            if (slot.queuedIntent.externalPath === trimmed) {
              delete slot.queuedIntent.externalPath
            }
            // R3-P1-01: Failed external link must restore intendedPersonaMode so switching back to Managed still saves!
            if (slot.queuedIntent.externalPath === undefined) {
              const currentKind =
                loadedProfileRef.current?.agentId === targetAgent
                  ? loadedProfileRef.current.personaSource?.kind
                  : snapshotProfileRef.current?.agentId === targetAgent
                    ? snapshotProfileRef.current.personaSource?.kind
                    : undefined
              slot.intendedPersonaMode = currentKind === 'external' ? 'external' : 'managed'
            }
            coordinator.recordAgentFailure(
              targetAgent,
              { personaMode: 'external', externalPath: trimmed },
              errMsg,
              slot,
            )
            if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
              setActionError(errMsg)
            }
          } finally {
            // Cleanup runs in outer `.finally()` below so skipped generation-gated tasks still release UI state (`R5-P2-01`).
          }
        },
        { isPersonaOp: true, incarnationKey: taskIncarnation, slot },
      ).finally(() => {
        if (agentSessionTokenRef.current === sessionToken) {
          inFlightFieldsRef.current.externalPath = Math.max(
            0,
            inFlightFieldsRef.current.externalPath - 1,
          )
          if (inFlightFieldsRef.current.externalPath === 0 && mountedRef.current) {
            setLinkingExternal(false)
          }
        }
      })
    },
    [
      adapter.profiles,
      applyPersonaReadResult,
      cancelPersonaDebounce,
      coordinator,
      enqueueAgentSave,
      notifySaved,
    ],
  )

  const flushPendingForAgent = useCallback(
    (boundAgentId: string) => {
      cancelPersonaDebounce()
      if (detailLoadedForAgentIdRef.current !== boundAgentId) return
      const boundProfile = loadedProfileRef.current
      const boundBaseline = baselineRef.current
      if (!boundProfile || boundProfile.agentId !== boundAgentId || !boundBaseline) return

      // R3-P1-07: Never flush or recreate a coordinator slot if this partner was deleted or recreated externally!
      const liveProfile = adapter.state
        .getSnapshot()
        .profiles.find(p => p.agentId === boundAgentId)
      if (!liveProfile) return
      if (
        boundProfile.createdAt &&
        liveProfile.createdAt &&
        liveProfile.createdAt !== boundProfile.createdAt
      ) {
        return
      }

      const slot = coordinator.getAgentSlot(boundAgentId, boundProfile.createdAt ?? null)
      const suspended = conflictSuspendedFieldsRef.current
      // R2-P1-01: Only flush fields actually edited during this mounted instance so a stale mount
      // never overwrites background growth/saves on unmount.
      const touched = localTouchedFieldsRef.current
      const d = draftsRef.current
      const versions = fieldVersionsRef.current
      const committed = committedVersionsRef.current

      // P2-01: Compare against newest queued intent (not just acknowledged baseline) so A -> B(in-flight) -> A flushes A!
      const effectiveName =
        slot.queuedIntent.displayName ?? slot.lastCommittedBaseline?.displayName ?? boundBaseline.displayName
      const effectiveBio =
        slot.queuedIntent.bio ?? slot.lastCommittedBaseline?.bio ?? boundBaseline.bio
      const effectiveGreeting =
        slot.queuedIntent.homeGreeting ??
        slot.lastCommittedBaseline?.homeGreeting ??
        boundBaseline.homeGreeting
      const effectiveAccent =
        slot.queuedIntent.accentColor ?? slot.lastCommittedBaseline?.accentColor ?? boundBaseline.accentColor
      const effectiveModel =
        slot.queuedIntent.primaryModelKey ??
        slot.lastCommittedBaseline?.primaryModelKey ??
        boundBaseline.primaryModelKey

      const trimmedName = d.displayNameDraft.trim()
      const shouldCommitName =
        touched.has('displayName') &&
        !suspended.has('displayName') &&
        trimmedName.length > 0 &&
        trimmedName !== effectiveName
      if (touched.has('displayName') && trimmedName === effectiveName && slot.failedDraft?.displayName !== undefined) {
        coordinator.clearAgentFailedFields(boundAgentId, ['displayName'])
      }

      const trimmedBio = d.bioDraft.trim()
      const shouldCommitBio =
        touched.has('bio') && !suspended.has('bio') && trimmedBio !== effectiveBio
      if (touched.has('bio') && trimmedBio === effectiveBio && slot.failedDraft?.bio !== undefined) {
        coordinator.clearAgentFailedFields(boundAgentId, ['bio'])
      }

      const trimmedGreeting = sanitizeHomeGreeting(d.homeGreetingDraft).trim()
      const shouldCommitGreeting =
        touched.has('homeGreeting') && !suspended.has('homeGreeting') && trimmedGreeting !== effectiveGreeting
      if (
        touched.has('homeGreeting') &&
        trimmedGreeting === effectiveGreeting &&
        slot.failedDraft?.homeGreeting !== undefined
      ) {
        coordinator.clearAgentFailedFields(boundAgentId, ['homeGreeting'])
      }

      const normalizedAccent = normalizeHexColor(d.accentDraft)
      const shouldCommitAccent =
        touched.has('accentColor') &&
        !suspended.has('accentColor') &&
        normalizedAccent !== null &&
        normalizedAccent.toUpperCase() !== effectiveAccent
      if (
        touched.has('accentColor') &&
        normalizedAccent !== null &&
        normalizedAccent.toUpperCase() === effectiveAccent &&
        slot.failedDraft?.accentColor !== undefined
      ) {
        coordinator.clearAgentFailedFields(boundAgentId, ['accentColor'])
      }

      const shouldCommitModel =
        touched.has('primaryModel') &&
        !suspended.has('primaryModel') &&
        d.primaryModelKeyDraft !== effectiveModel
      if (
        touched.has('primaryModel') &&
        d.primaryModelKeyDraft === effectiveModel &&
        slot.failedDraft?.primaryModelKey !== undefined
      ) {
        coordinator.clearAgentFailedFields(boundAgentId, ['primaryModelKey'])
      }

      const patch: ApsisUpdateAgentProfileInputLike = {
        ...(shouldCommitName ? { displayName: trimmedName } : {}),
        ...(shouldCommitBio ? { bio: trimmedBio } : {}),
        ...(shouldCommitGreeting
          ? { homeGreeting: trimmedGreeting.length > 0 ? trimmedGreeting : null }
          : {}),
        ...(shouldCommitAccent && normalizedAccent ? { accentColor: normalizedAccent } : {}),
        ...(shouldCommitModel ? { primaryModel: parseModelRoute(d.primaryModelKeyDraft) } : {}),
      }

      const patchVersions: Partial<Record<EditableProfileField, number>> = {
        ...(shouldCommitName ? { displayName: versions.displayName } : {}),
        ...(shouldCommitBio ? { bio: versions.bio } : {}),
        ...(shouldCommitGreeting ? { homeGreeting: versions.homeGreeting } : {}),
        ...(shouldCommitAccent ? { accentColor: versions.accentColor } : {}),
        ...(shouldCommitModel ? { primaryModel: versions.primaryModel } : {}),
      }

      if (Object.keys(patch).length > 0) {
        void commitProfilePatch(boundAgentId, patch, patchVersions)
      }

      const boundPersistedTrack: 'managed' | 'external' =
        boundProfile.personaSource?.kind === 'external' ? 'external' : 'managed'
      const effectiveExternalPath =
        slot.queuedIntent.externalPath ??
        slot.lastCommittedExternalPath ??
        (boundProfile.personaSource?.kind === 'external'
          ? (boundProfile.personaSource.filePath ?? '').trim()
          : '')
      const effectiveManagedContent =
        slot.queuedIntent.managedContent ??
        slot.lastCommittedPersona ??
        savedPersonaContentRef.current

      // P1-04, P1-06, R2-P1-01 & R2-P1-06: Only switch to external mode on unmount when the user
      // actually entered an external path; simply peeking at the External tab never drops managed edits.
      const nextExt = d.externalPathDraft.trim()
      const shouldFlushExternal =
        (d.personaTrackTab === 'external' || slot.intendedPersonaMode === 'external') &&
        touched.has('externalPath') &&
        !suspended.has('externalPath') &&
        nextExt.length > 0 &&
        (boundPersistedTrack !== 'external' || nextExt !== effectiveExternalPath)
      if (shouldFlushExternal) {
        void commitExternalPersonaPath(boundAgentId, nextExt, versions.externalPath)
      } else if (
        d.personaTrackTab === 'external' &&
        touched.has('externalPath') &&
        nextExt === effectiveExternalPath &&
        slot.failedDraft?.externalPath !== undefined
      ) {
        coordinator.clearAgentFailedFields(boundAgentId, ['externalPath'])
      } else if (
        slot.intendedPersonaMode !== 'external' &&
        touched.has('persona') &&
        boundPersistedTrack === 'managed' &&
        !suspended.has('persona') &&
        personaDraftRef.current !== effectiveManagedContent
      ) {
        void commitManagedPersona(boundAgentId, personaDraftRef.current, versions.persona)
      } else if (
        touched.has('persona') &&
        boundPersistedTrack === 'managed' &&
        personaDraftRef.current === effectiveManagedContent
      ) {
        if (versions.persona !== committed.persona) {
          committed.persona = versions.persona
        }
        if (slot.failedDraft?.managedContent !== undefined) {
          coordinator.clearAgentFailedFields(boundAgentId, ['managedContent'])
        }
      }
    },
    [
      adapter.state,
      cancelPersonaDebounce,
      commitExternalPersonaPath,
      commitManagedPersona,
      commitProfilePatch,
      coordinator,
    ],
  )
  flushPendingForAgentRef.current = flushPendingForAgent

  const handleDisplayNameBlur = (): void => {
    if (!isDetailLoaded) return
    // R2-P1-04a: Blur must never clear SSE conflict suspension and overwrite remote value.
    if (conflictSuspendedFieldsRef.current.has('displayName')) return
    const trimmed = displayNameDraft.trim()
    if (trimmed.length === 0) {
      setDisplayNameValidationError(true)
      return
    }
    setDisplayNameValidationError(false)
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.displayName ??
      slot.lastCommittedBaseline?.displayName ??
      baselineRef.current?.displayName
    if (trimmed !== effective) {
      void commitProfilePatch(
        agentId,
        { displayName: trimmed },
        { displayName: fieldVersionsRef.current.displayName },
      )
    } else {
      // P1-06 & R2-P1-02: Reverting back to baseline settles dirty version and clears failedDraft.
      committedVersionsRef.current.displayName = fieldVersionsRef.current.displayName
      localTouchedFieldsRef.current.delete('displayName')
      if (slot.failedDraft?.displayName !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['displayName'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleBioBlur = (): void => {
    if (!isDetailLoaded) return
    if (conflictSuspendedFieldsRef.current.has('bio')) return
    const trimmed = bioDraft.trim()
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.bio ?? slot.lastCommittedBaseline?.bio ?? baselineRef.current?.bio
    if (trimmed !== effective) {
      void commitProfilePatch(
        agentId,
        { bio: trimmed },
        { bio: fieldVersionsRef.current.bio },
      )
    } else {
      committedVersionsRef.current.bio = fieldVersionsRef.current.bio
      localTouchedFieldsRef.current.delete('bio')
      if (slot.failedDraft?.bio !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['bio'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleHomeGreetingBlur = (): void => {
    if (!isDetailLoaded) return
    if (conflictSuspendedFieldsRef.current.has('homeGreeting')) return
    const trimmed = sanitizeHomeGreeting(homeGreetingDraft).trim()
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.homeGreeting ??
      slot.lastCommittedBaseline?.homeGreeting ??
      baselineRef.current?.homeGreeting
    if (trimmed !== effective) {
      void commitProfilePatch(
        agentId,
        { homeGreeting: trimmed.length > 0 ? trimmed : null },
        { homeGreeting: fieldVersionsRef.current.homeGreeting },
      )
    } else {
      committedVersionsRef.current.homeGreeting = fieldVersionsRef.current.homeGreeting
      localTouchedFieldsRef.current.delete('homeGreeting')
      if (slot.failedDraft?.homeGreeting !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['homeGreeting'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleSelectAccentPreset = (hex: string): void => {
    if (!isDetailLoaded) return
    fieldVersionsRef.current.accentColor += 1
    const editVersion = fieldVersionsRef.current.accentColor
    localTouchedFieldsRef.current.add('accentColor')
    conflictSuspendedFieldsRef.current.delete('accentColor')
    coordinator.clearAgentConflictField(agentId, 'accentColor')
    setAccentDraft(hex)
    draftsRef.current = { ...draftsRef.current, accentDraft: hex }
    const normalized = normalizeHexColor(hex)
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.accentColor ??
      slot.lastCommittedBaseline?.accentColor ??
      baselineRef.current?.accentColor
    if (normalized && normalized.toUpperCase() !== effective) {
      void commitProfilePatch(
        agentId,
        { accentColor: normalized },
        { accentColor: editVersion },
      )
    } else if (normalized) {
      committedVersionsRef.current.accentColor = editVersion
      localTouchedFieldsRef.current.delete('accentColor')
      if (slot.failedDraft?.accentColor !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['accentColor'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleAccentCustomBlur = (): void => {
    if (!isDetailLoaded) return
    if (conflictSuspendedFieldsRef.current.has('accentColor')) return
    const trimmed = accentDraft.trim()
    if (trimmed.length === 0 || !isValidHexColor(trimmed)) return
    const normalized = normalizeHexColor(trimmed)
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.accentColor ??
      slot.lastCommittedBaseline?.accentColor ??
      baselineRef.current?.accentColor
    if (normalized && normalized.toUpperCase() !== effective) {
      void commitProfilePatch(
        agentId,
        { accentColor: normalized },
        { accentColor: fieldVersionsRef.current.accentColor },
      )
    } else if (normalized) {
      committedVersionsRef.current.accentColor = fieldVersionsRef.current.accentColor
      localTouchedFieldsRef.current.delete('accentColor')
      if (slot.failedDraft?.accentColor !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['accentColor'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleSelectPrimaryModel = (nextKey: string): void => {
    if (!isDetailLoaded) return
    fieldVersionsRef.current.primaryModel += 1
    const editVersion = fieldVersionsRef.current.primaryModel
    localTouchedFieldsRef.current.add('primaryModel')
    conflictSuspendedFieldsRef.current.delete('primaryModel')
    coordinator.clearAgentConflictField(agentId, 'primaryModel')
    setPrimaryModelKeyDraft(nextKey)
    draftsRef.current = { ...draftsRef.current, primaryModelKeyDraft: nextKey }
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.primaryModelKey ??
      slot.lastCommittedBaseline?.primaryModelKey ??
      baselineRef.current?.primaryModelKey
    if (nextKey !== effective) {
      void commitProfilePatch(
        agentId,
        { primaryModel: parseModelRoute(nextKey) },
        { primaryModel: editVersion },
      )
    } else {
      committedVersionsRef.current.primaryModel = editVersion
      localTouchedFieldsRef.current.delete('primaryModel')
      if (slot.failedDraft?.primaryModelKey !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['primaryModelKey'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleSwitchPersonaTrack = (nextTrack: 'managed' | 'external'): void => {
    // R2-P1-06 & R3-P1-01: Clicking the already-selected track is a no-op; previewing External
    // without linking never bumps `sourceSeq`, and returning to Managed when persisted is Managed
    // clears any stale failed external intent so subsequent managed edits always save.
    if (nextTrack === draftsRef.current.personaTrackTab) return
    if (nextTrack === 'external') {
      cancelPersonaDebounce()
    } else if (persistedTrack === 'managed') {
      const slot = coordinator.peekAgentSlot(agentId)
      if (slot && slot.queuedIntent.externalPath === undefined) {
        slot.intendedPersonaMode = 'managed'
      }
    }
    setPersonaTrackTab(nextTrack)
    draftsRef.current = { ...draftsRef.current, personaTrackTab: nextTrack }
  }

  const handlePersonaDraftChange = (nextText: string): void => {
    if (!isDetailLoaded || persistedTrack !== 'managed' || !managedBodyReady) return
    fieldVersionsRef.current.persona += 1
    const editVersion = fieldVersionsRef.current.persona
    localTouchedFieldsRef.current.add('persona')
    conflictSuspendedFieldsRef.current.delete('persona')
    coordinator.clearAgentConflictField(agentId, 'persona')
    setPersonaDraft(nextText)
    personaDraftRef.current = nextText
    cancelPersonaDebounce()
    const targetAgent = agentId
    const slot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
    // R5-P1-03: Persist newest unsaved draft on shared slot so any remounted/unmounted 409 callback preserves it.
    slot.latestUnsavedPersonaDraft = nextText
    const effective =
      slot.queuedIntent.managedContent ?? slot.lastCommittedPersona ?? savedPersonaContentRef.current
    if (nextText === effective) {
      committedVersionsRef.current.persona = editVersion
      localTouchedFieldsRef.current.delete('persona')
      slot.latestUnsavedPersonaDraft = null
      if (slot.failedDraft?.managedContent !== undefined) {
        coordinator.clearAgentFailedFields(targetAgent, ['managedContent'])
        if (!coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
      return
    }
    personaDebounceTimerRef.current = setTimeout(() => {
      personaDebounceTimerRef.current = null
      if (conflictSuspendedFieldsRef.current.has('persona')) return
      void commitManagedPersona(targetAgent, nextText, editVersion)
    }, PERSONA_DEBOUNCE_MS)
  }

  const handlePersonaDraftBlur = (): void => {
    cancelPersonaDebounce()
    if (!isDetailLoaded || persistedTrack !== 'managed') return
    if (conflictSuspendedFieldsRef.current.has('persona')) return
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    const effective =
      slot.queuedIntent.managedContent ?? slot.lastCommittedPersona ?? savedPersonaContentRef.current
    if (personaDraftRef.current !== effective) {
      void commitManagedPersona(
        agentId,
        personaDraftRef.current,
        fieldVersionsRef.current.persona,
      )
    } else {
      committedVersionsRef.current.persona = fieldVersionsRef.current.persona
      localTouchedFieldsRef.current.delete('persona')
      if (slot.failedDraft?.managedContent !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['managedContent'])
        if (!coordinator.getAgentSlot(agentId, incarnationKeyRef.current).failedDraft) {
          setActionError(null)
        }
      }
    }
  }

  const handleExternalPathBlur = (): void => {
    if (!isDetailLoaded) return
    if (conflictSuspendedFieldsRef.current.has('externalPath')) return
    const trimmed = externalPathDraft.trim()
    const slot = coordinator.getAgentSlot(agentId, incarnationKeyRef.current)
    // R4-P2-05: Clearing an invalid external path back to empty clears its stale failedDraft & error banner.
    if (!trimmed) {
      if (persistedTrack === 'managed' && slot.failedDraft?.externalPath !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['externalPath'], slot)
        if (!slot.failedDraft) setActionError(null)
      }
      return
    }
    const effective = slot.queuedIntent.externalPath ?? slot.lastCommittedExternalPath ?? savedExternalPath
    if (persistedTrack !== 'external' || trimmed !== effective) {
      void commitExternalPersonaPath(agentId, trimmed, fieldVersionsRef.current.externalPath)
    } else {
      committedVersionsRef.current.externalPath = fieldVersionsRef.current.externalPath
      localTouchedFieldsRef.current.delete('externalPath')
      if (slot.failedDraft?.externalPath !== undefined) {
        coordinator.clearAgentFailedFields(agentId, ['externalPath'], slot)
        if (!slot.failedDraft) {
          setActionError(null)
        }
      }
    }
  }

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
      await enqueueAgentSave(targetAgent, async () => {
        const uploaded = await adapter.profiles.uploadAvatar({
          agentId: targetAgent,
          mimeType: prepared.mimeType,
          dataBase64: prepared.dataBase64,
        })
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, uploaded.profile))
        if (
          lastObservedSnapshotRef.current &&
          lastObservedSnapshotRef.current.agentId === targetAgent
        ) {
          lastObservedSnapshotRef.current = {
            ...lastObservedSnapshotRef.current,
            avatar: uploaded.profile.avatar,
          }
        }
        setAvatarImgFailed(false)
        notifySaved()
        void refreshProfileStatusSilently(targetAgent)
      })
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

  const handleSelectPresetAvatar = async (presetValue: string): Promise<void> => {
    const targetAgent = agentId
    setAvatarError(null)
    setActionError(null)
    setBusyAction('select-avatar')
    try {
      await enqueueAgentSave(targetAgent, async () => {
        const updated = await adapter.profiles.updateProfile(targetAgent, { avatar: presetValue })
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, updated))
        if (
          lastObservedSnapshotRef.current &&
          lastObservedSnapshotRef.current.agentId === targetAgent
        ) {
          lastObservedSnapshotRef.current = {
            ...lastObservedSnapshotRef.current,
            avatar: updated.avatar,
          }
        }
        setAvatarImgFailed(false)
        notifySaved()
        void refreshProfileStatusSilently(targetAgent)
      })
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setAvatarError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(prev => (prev === 'select-avatar' ? null : prev))
      }
    }
  }

  const handleClearAvatar = async (): Promise<void> => {
    const targetAgent = agentId
    setAvatarError(null)
    setActionError(null)
    setBusyAction('clear-avatar')
    try {
      await enqueueAgentSave(targetAgent, async () => {
        const updated = await adapter.profiles.updateProfile(targetAgent, { avatar: null })
        if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
        setLoadedProfile(prev => mergeUpdatedProfilePreservingStatus(prev, updated))
        if (
          lastObservedSnapshotRef.current &&
          lastObservedSnapshotRef.current.agentId === targetAgent
        ) {
          lastObservedSnapshotRef.current = {
            ...lastObservedSnapshotRef.current,
            avatar: updated.avatar,
          }
        }
        setAvatarImgFailed(false)
        notifySaved()
        void refreshProfileStatusSilently(targetAgent)
      })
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

  const handlePickExternalFile = async (): Promise<void> => {
    if (!canPickFile || pickingFile || busyAction !== null) return
    const targetAgent = agentId
    setPickingFile(true)
    setActionError(null)
    try {
      const res = await pickLocalFile({
        title: t('agentProfile.persona.browseFileTitle'),
        defaultPath: externalPathDraft.trim() || undefined,
        filters: [{ name: t('agentProfile.persona.browseFileFilter'), extensions: ['md', 'markdown'] }],
      })
      if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
      if (res.ok && !res.canceled && res.path) {
        fieldVersionsRef.current.externalPath += 1
        const editVersion = fieldVersionsRef.current.externalPath
        localTouchedFieldsRef.current.add('externalPath')
        conflictSuspendedFieldsRef.current.delete('externalPath')
        coordinator.clearAgentConflictField(targetAgent, 'externalPath')
        setExternalPathDraft(res.path)
        draftsRef.current = { ...draftsRef.current, externalPathDraft: res.path }
        const trimmed = res.path.trim()
        // R4-P2-04: Compare against newest queued external path so A -> B(in-flight) -> A via picker submits A!
        const slot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
        const effectiveExternal =
          slot.queuedIntent.externalPath ?? slot.lastCommittedExternalPath ?? savedExternalPath
        if (trimmed && (persistedTrack !== 'external' || trimmed !== effectiveExternal)) {
          void commitExternalPersonaPath(targetAgent, trimmed, editVersion)
        }
      } else if (!res.ok && res.error) {
        setActionError(res.error)
      }
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        setActionError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setPickingFile(false)
      }
    }
  }

  const handleRefreshExternalPersona = async (): Promise<void> => {
    const targetAgent = agentId
    cancelPersonaDebounce()
    const slot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
    const capturedSourceSeq = slot.sourceSeq
    setActionError(null)
    setBusyAction('refresh-external')
    try {
      await enqueueAgentSave(
        targetAgent,
        async () => {
          const res = await adapter.profiles.refreshExternalPersona(targetAgent)
          if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
          applyPersonaReadResult(targetAgent, res, {
            forceSyncPersonaDraft: true,
            forceSyncExternalPath: true,
            expectedSourceSeq: capturedSourceSeq,
          })
        },
        { isPersonaOp: true },
      )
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
    cancelPersonaDebounce()
    const slot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
    slot.intendedPersonaMode = 'managed'
    slot.sourceSeq += 1
    const capturedSourceSeq = slot.sourceSeq
    delete slot.queuedIntent.externalPath
    setActionError(null)
    setBusyAction('unlink-external')
    try {
      await enqueueAgentSave(
        targetAgent,
        async () => {
          const res = await adapter.profiles.unlinkExternalPersona(targetAgent, shouldCopy)
          slot.lastCommittedPersona = res.content
          slot.lastCommittedPersonaSha256 = extractPersonaSha256(res.status)
          slot.lastCommittedExternalPath = ''
          slot.personaEpoch += 1
          slot.lastPersonaCommitOrigin = 'external'
          coordinator.clearAgentFailedFields(
            targetAgent,
            ['externalPath', 'managedContent', 'personaMode'],
            slot,
          )
          coordinator.clearAgentConflictField(targetAgent, 'persona', slot)
          coordinator.clearAgentConflictField(targetAgent, 'externalPath', slot)
          if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
          applyPersonaReadResult(targetAgent, res, {
            forceSyncPersonaDraft: true,
            forceSyncExternalPath: true,
            expectedSourceSeq: capturedSourceSeq,
          })
          setCopyCachedToManaged(false)
          void refreshPersonaVersions(targetAgent)
          notifySaved()
        },
        { isPersonaOp: true, slot },
      )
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
    cancelPersonaDebounce()
    setActionError(null)
    const actionKey = `review-suggestion:${proposalId}`
    setBusyAction(actionKey)
    const boundSlot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
    try {
      // P1-05, R2-P1-03, R3-P1-03 & R3-P1-04: Serialize growth accept/reject, bump personaEpoch,
      // and persist conflict state in coordinator if an unresolved manual draft exists.
      await enqueueAgentSave(
        targetAgent,
        async () => {
          if (!coordinator.isCurrentAgentSlot(targetAgent, boundSlot)) return
          await adapter.memory.reviewGrowthProposal(proposalId, {
            agentId: targetAgent,
            decision,
            ...(decision === 'accept'
              ? { targetRelPath: proposal.targetRelPath?.trim() || 'cognition/self.md' }
              : {}),
          })
          if (decision === 'accept') {
            const refreshed = await adapter.profiles.getProfile(targetAgent, {
              includePersonaContent: true,
            })
            if (!coordinator.isCurrentAgentSlot(targetAgent, boundSlot)) return
            const nextContent = refreshed.personaContent ?? ''
            // R4-P1-04: Preserve recovered conflict drafts & queued edits too (not just failedDraft / localTouched).
            const hadUnresolvedConflictDraft =
              boundSlot.conflictFields.has('persona') ||
              boundSlot.conflictDrafts.managedContent !== undefined
            const hadUnresolvedFailedDraft = boundSlot.failedDraft?.managedContent !== undefined
            const hadQueuedManualDraft = boundSlot.queuedIntent.managedContent !== undefined
            const hasUnsavedLocalPersona =
              mountedRef.current &&
              currentAgentIdRef.current === targetAgent &&
              localTouchedFieldsRef.current.has('persona') &&
              personaDraftRef.current !== savedPersonaContentRef.current
            const preserveManualDraft =
              hadUnresolvedConflictDraft ||
              hadUnresolvedFailedDraft ||
              hadQueuedManualDraft ||
              hasUnsavedLocalPersona
            const preservedManualText = hasUnsavedLocalPersona
              ? personaDraftRef.current
              : (boundSlot.queuedIntent.managedContent ??
                  boundSlot.conflictDrafts.managedContent ??
                  boundSlot.failedDraft?.managedContent ??
                  personaDraftRef.current)

            boundSlot.lastCommittedPersona = nextContent
            boundSlot.lastCommittedPersonaSha256 = extractPersonaSha256(
              refreshed.profile.personaStatus,
            )
            boundSlot.personaEpoch += 1
            boundSlot.lastPersonaCommitOrigin = 'growth'
            delete boundSlot.queuedIntent.managedContent
            if (!preserveManualDraft) {
              coordinator.clearAgentFailedFields(targetAgent, ['managedContent'], boundSlot)
            } else if (nextContent !== preservedManualText) {
              // R3-P1-04: Persist conflict & manual draft in coordinator so it survives tab switches!
              coordinator.markAgentConflict(
                targetAgent,
                'persona',
                { managedContent: preservedManualText },
                boundSlot,
              )
            }
            if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
            setLoadedProfile(refreshed.profile)
            setSavedPersonaContent(nextContent)
            savedPersonaContentRef.current = nextContent
            if (lastObservedSnapshotRef.current?.agentId === targetAgent) {
              lastObservedSnapshotRef.current = {
                ...lastObservedSnapshotRef.current,
                personaKey: serializePersonaSourceKey(
                  refreshed.profile.personaSource,
                  refreshed.profile.personaStatus,
                ),
              }
            }
            if (preserveManualDraft && nextContent !== preservedManualText) {
              conflictSuspendedFieldsRef.current.add('persona')
              setExternalConflict(true)
            } else {
              setPersonaDraft(nextContent)
              personaDraftRef.current = nextContent
              committedVersionsRef.current.persona = fieldVersionsRef.current.persona
              localTouchedFieldsRef.current.delete('persona')
              conflictSuspendedFieldsRef.current.delete('persona')
              coordinator.clearAgentConflictField(targetAgent, 'persona', boundSlot)
            }
            await refreshPersonaVersions(targetAgent)
            if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
            notifySaved()
          }
        },
        { isPersonaOp: true, slot: boundSlot },
      )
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
    cancelPersonaDebounce()
    setActionError(null)
    const actionKey = `rollback-growth:${versionId}`
    setBusyAction(actionKey)
    const boundSlot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
    try {
      // P1-05, R2-P1-03, R3-P1-03 & R3-P1-04: Serialize growth rollback, bump personaEpoch,
      // and preserve unresolved drafts in coordinator across remounts.
      await enqueueAgentSave(
        targetAgent,
        async () => {
          if (!coordinator.isCurrentAgentSlot(targetAgent, boundSlot)) return
          await adapter.memory.rollbackGrowthPersonaVersion(versionId, targetAgent)
          const refreshed = await adapter.profiles.getProfile(targetAgent, {
            includePersonaContent: true,
          })
          if (!coordinator.isCurrentAgentSlot(targetAgent, boundSlot)) return
          const nextContent = refreshed.personaContent ?? ''
          const hadUnresolvedConflictDraft =
            boundSlot.conflictFields.has('persona') ||
            boundSlot.conflictDrafts.managedContent !== undefined
          const hadUnresolvedFailedDraft = boundSlot.failedDraft?.managedContent !== undefined
          const hadQueuedManualDraft = boundSlot.queuedIntent.managedContent !== undefined
          const hasUnsavedLocalPersona =
            mountedRef.current &&
            currentAgentIdRef.current === targetAgent &&
            localTouchedFieldsRef.current.has('persona') &&
            personaDraftRef.current !== savedPersonaContentRef.current
          const preserveManualDraft =
            hadUnresolvedConflictDraft ||
            hadUnresolvedFailedDraft ||
            hadQueuedManualDraft ||
            hasUnsavedLocalPersona
          const preservedManualText = hasUnsavedLocalPersona
            ? personaDraftRef.current
            : (boundSlot.queuedIntent.managedContent ??
                boundSlot.conflictDrafts.managedContent ??
                boundSlot.failedDraft?.managedContent ??
                personaDraftRef.current)

          boundSlot.lastCommittedPersona = nextContent
          boundSlot.lastCommittedPersonaSha256 = extractPersonaSha256(
            refreshed.profile.personaStatus,
          )
          boundSlot.personaEpoch += 1
          boundSlot.lastPersonaCommitOrigin = 'growth'
          delete boundSlot.queuedIntent.managedContent
          if (!preserveManualDraft) {
            coordinator.clearAgentFailedFields(targetAgent, ['managedContent'], boundSlot)
          } else if (nextContent !== preservedManualText) {
            coordinator.markAgentConflict(
              targetAgent,
              'persona',
              { managedContent: preservedManualText },
              boundSlot,
            )
          }
          if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
          setConfirmRollbackGrowthId(null)
          setLoadedProfile(refreshed.profile)
          setSavedPersonaContent(nextContent)
          savedPersonaContentRef.current = nextContent
          if (lastObservedSnapshotRef.current?.agentId === targetAgent) {
            lastObservedSnapshotRef.current = {
              ...lastObservedSnapshotRef.current,
              personaKey: serializePersonaSourceKey(
                refreshed.profile.personaSource,
                refreshed.profile.personaStatus,
              ),
            }
          }
          if (preserveManualDraft && nextContent !== preservedManualText) {
            conflictSuspendedFieldsRef.current.add('persona')
            setExternalConflict(true)
          } else {
            setPersonaDraft(nextContent)
            personaDraftRef.current = nextContent
            committedVersionsRef.current.persona = fieldVersionsRef.current.persona
            localTouchedFieldsRef.current.delete('persona')
            conflictSuspendedFieldsRef.current.delete('persona')
            coordinator.clearAgentConflictField(targetAgent, 'persona', boundSlot)
          }
          await refreshPersonaVersions(targetAgent)
          if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
          notifySaved()
        },
        { isPersonaOp: true, slot: boundSlot },
      )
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
    cancelPersonaDebounce()
    const slot = coordinator.getAgentSlot(targetAgent, incarnationKeyRef.current)
    const capturedSourceSeq = slot.sourceSeq
    setActionError(null)
    setBusyAction(`rollback-version:${versionId}`)
    try {
      await enqueueAgentSave(
        targetAgent,
        async () => {
          const res = await adapter.profiles.rollbackPersonaVersion(targetAgent, versionId)
          if (!coordinator.isCurrentAgentSlot(targetAgent, slot)) return
          // R2-P1-02 & R3-P1-03: Explicit rollback advances personaEpoch and supersedes stale failed/conflict drafts.
          delete slot.queuedIntent.managedContent
          slot.lastCommittedPersona = res.persona.content
          slot.lastCommittedPersonaSha256 = extractPersonaSha256(res.persona.status)
          slot.personaEpoch += 1
          slot.lastPersonaCommitOrigin = 'rollback'
          coordinator.clearAgentFailedFields(
            targetAgent,
            ['managedContent', 'externalPath', 'personaMode'],
            slot,
          )
          coordinator.clearAgentConflictField(targetAgent, 'persona', slot)
          if (!mountedRef.current || currentAgentIdRef.current !== targetAgent) return
          applyPersonaReadResult(targetAgent, res.persona, {
            forceSyncPersonaDraft: true,
            forceSyncExternalPath: true,
            expectedSourceSeq: capturedSourceSeq,
          })
          conflictSuspendedFieldsRef.current.delete('persona')
          setConfirmRollbackVersionId(null)
          notifySaved()
          void refreshPersonaVersions(targetAgent)
        },
        { isPersonaOp: true, slot },
      )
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

  const handleStandaloneDeleteAgent = async (opts: {
    readonly purgeMemory: boolean
  }): Promise<void> => {
    if (isDefaultAgent) return
    const targetAgent = agentId
    setActionError(null)
    setDeleteModalError(null)
    setBusyAction('delete-agent')
    try {
      const res = await adapter.profiles.deleteProfile(targetAgent, {
        purgeMemory: opts.purgeMemory,
      })
      coordinator.deleteAgentSlot(targetAgent)
      if (!mountedRef.current) return
      setDeleteModalOpen(false)
      onDirtyChange?.(false)
      onAgentDeleted?.(res.activeAgentId)
    } catch (err) {
      if (mountedRef.current && currentAgentIdRef.current === targetAgent) {
        const msg = formatActionError(err, t)
        setDeleteModalError(msg)
        setActionError(msg)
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
  const avatarGlyph = renderNonImageAvatarGlyph(
    displayNameDraft || effectiveProfile.displayName,
    effectiveProfile.avatar,
    { fallback: agentId, iconSize: 22 },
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
      : isExternalPathDirty
        ? { tone: 'warn', labelKey: 'agentProfile.persona.status.editing' }
        : personaStatusBadgeMeta(personaStatus.state)

  return (
    <div className={css.root} data-testid="agent-profile-tab" data-agent-id={agentId}>
      {savedNotice.visible && (
        <div className={css.transientNoticeFloat}>
          <MemoryTransientNotice
            notice={savedNotice}
            dismissLabel={t('memoryPage.common.close')}
            className={css.savedNotice}
            data-testid="agent-profile-saved-badge"
            dismissTestId="agent-profile-saved-badge-dismiss"
          />
        </div>
      )}

      {loadError && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() =>
                void loadAgentData(agentId, { hydrateForm: true, forceOverwriteLocalDrafts: true })
              }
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
              onClick={() =>
                void loadAgentData(agentId, { hydrateForm: true, forceOverwriteLocalDrafts: true })
              }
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
          <div className={css.avatarAnchor} ref={avatarAnchorRef}>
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
              style={avatarTintStyle}
              disabled={busyAction !== null}
              aria-expanded={avatarPickerOpen}
              aria-haspopup="dialog"
              title={t('avatarPicker.title')}
              aria-label={t('avatarPicker.title')}
              data-testid="agent-profile-avatar-upload"
              onClick={() => setAvatarPickerOpen(prev => !prev)}
            >
              <span className={css.avatarMedia}>
                {showAvatarImage ? (
                  <img
                    src={effectiveProfile.avatar}
                    alt={effectiveProfile.displayName}
                    className={css.avatarImg}
                    draggable={false}
                    data-testid="agent-profile-avatar-preview"
                    onError={() => setAvatarImgFailed(true)}
                  />
                ) : (
                  <span
                    className={css.avatarGlyph}
                    aria-hidden="true"
                    data-testid="agent-profile-avatar-preview"
                  >
                    {avatarGlyph}
                  </span>
                )}
              </span>
              <span className={css.avatarEditBadge} aria-hidden="true">
                <svg
                  className={css.avatarEditIcon}
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M11.2 2.8a1.4 1.4 0 0 1 2 2L6 12l-3 .8.8-3 7.4-7Z" />
                </svg>
              </span>
            </button>
            <AvatarPickerPopover
              open={avatarPickerOpen}
              currentAvatar={effectiveProfile.avatar}
              accentCss={liveAccentCss}
              anchorRef={avatarAnchorRef}
              busy={busyAction !== null}
              t={t}
              data-testid="agent-profile-avatar-popover"
              onSelectPreset={val => {
                void handleSelectPresetAvatar(val)
              }}
              onUploadClick={() => {
                avatarInputRef.current?.click()
              }}
              onClear={
                effectiveProfile.avatar
                  ? () => {
                      void handleClearAvatar()
                    }
                  : undefined
              }
              onClose={() => setAvatarPickerOpen(false)}
            />
          </div>

          <div className={css.nameInputWrap}>
            <SettingsInput
              id={displayNameId}
              value={displayNameDraft}
              disabled={busyAction !== null || !isDetailLoaded}
              placeholder={t('agentProfile.field.displayNamePlaceholder')}
              data-testid="agent-profile-display-name"
              onChange={e => {
                const next = e.target.value
                fieldVersionsRef.current.displayName += 1
                localTouchedFieldsRef.current.add('displayName')
                conflictSuspendedFieldsRef.current.delete('displayName')
                coordinator.clearAgentConflictField(agentId, 'displayName')
                setDisplayNameDraft(next)
                if (next.trim().length > 0) {
                  setDisplayNameValidationError(false)
                }
              }}
              onBlur={handleDisplayNameBlur}
            />
          </div>

          {!isActiveAgent && (
            <div className={css.topActions}>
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
        </div>
        {displayNameValidationError && (
          <p
            className={css.fieldError}
            role="alert"
            data-testid="agent-profile-display-name-error"
          >
            {t('agentProfile.field.displayNameRequired')}
          </p>
        )}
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
            disabled={busyAction !== null || !isDetailLoaded}
            ariaLabel={t('agentProfile.persona.title')}
            options={[
              { value: 'managed', label: t('agentProfile.persona.modeManaged') },
              { value: 'external', label: t('agentProfile.persona.modeExternal') },
            ]}
            onChange={handleSwitchPersonaTrack}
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
              disabled={
                busyAction !== null ||
                !isDetailLoaded ||
                !managedBodyReady ||
                persistedTrack === 'external' ||
                linkingExternal ||
                coordinator.peekAgentSlot(agentId)?.queuedIntent.externalPath !== undefined
              }
              aria-label={t('agentProfile.persona.modeManaged')}
              placeholder={t('agentProfile.persona.managedPlaceholder')}
              data-testid="agent-persona-managed-editor"
              onChange={e => handlePersonaDraftChange(e.target.value)}
              onBlur={handlePersonaDraftBlur}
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
                disabled={busyAction !== null || !isDetailLoaded}
                placeholder={
                  canPickFile
                    ? t('agentProfile.persona.externalPathPlaceholder')
                    : t('agentProfile.persona.externalPathPlaceholderManual')
                }
                className={css.externalPathInput}
                data-testid="agent-persona-external-path"
                onChange={e => {
                  const nextPath = e.target.value
                  fieldVersionsRef.current.externalPath += 1
                  localTouchedFieldsRef.current.add('externalPath')
                  conflictSuspendedFieldsRef.current.delete('externalPath')
                  coordinator.clearAgentConflictField(agentId, 'externalPath')
                  setExternalPathDraft(nextPath)
                  if (!nextPath.trim() && persistedTrack === 'managed') {
                    const slot = coordinator.peekAgentSlot(agentId)
                    if (slot?.failedDraft?.externalPath !== undefined) {
                      coordinator.clearAgentFailedFields(agentId, ['externalPath'], slot)
                      if (!slot.failedDraft) setActionError(null)
                    }
                  }
                }}
                onBlur={handleExternalPathBlur}
              />
              {canPickFile && (
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={busyAction !== null || pickingFile || !isDetailLoaded}
                  data-testid="agent-persona-external-browse"
                  onClick={() => void handlePickExternalFile()}
                >
                  {t('agentProfile.persona.browseFileBtn')}
                </SettingsButton>
              )}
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

        {/* ── Version History Toggle ── */}
        {((personaTrackTab === 'managed' && persistedTrack === 'managed') ||
          growthBackups.length > 0) && (
          <div className={css.saveFooter}>
            <div className={css.footerLeft}>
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
            </div>
          </div>
        )}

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
              disabled={busyAction !== null || !isDetailLoaded}
              placeholder={t('agentProfile.field.bioPlaceholder')}
              data-testid="agent-profile-bio"
              onChange={e => {
                fieldVersionsRef.current.bio += 1
                localTouchedFieldsRef.current.add('bio')
                conflictSuspendedFieldsRef.current.delete('bio')
                coordinator.clearAgentConflictField(agentId, 'bio')
                setBioDraft(e.target.value)
              }}
              onBlur={handleBioBlur}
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
              disabled={busyAction !== null || !isDetailLoaded}
              placeholder={t('agentProfile.field.homeGreetingPlaceholder')}
              data-testid="agent-profile-home-greeting"
              onChange={e => {
                fieldVersionsRef.current.homeGreeting += 1
                localTouchedFieldsRef.current.add('homeGreeting')
                conflictSuspendedFieldsRef.current.delete('homeGreeting')
                coordinator.clearAgentConflictField(agentId, 'homeGreeting')
                setHomeGreetingDraft(sanitizeHomeGreeting(e.target.value))
              }}
              onBlur={handleHomeGreetingBlur}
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
                      disabled={busyAction !== null || !isDetailLoaded}
                      className={cx(css.swatchBtn, isSelected && css.swatchBtnActive)}
                      style={swatchStyle}
                      data-testid={`agent-profile-swatch-${preset.id}`}
                      onClick={() => handleSelectAccentPreset(preset.hex)}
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
                  disabled={busyAction !== null || !isDetailLoaded}
                  placeholder={t('agentProfile.field.accentCustomPlaceholder')}
                  className={css.customHexInput}
                  data-testid="agent-profile-accent-input"
                  onChange={e => {
                    fieldVersionsRef.current.accentColor += 1
                    localTouchedFieldsRef.current.add('accentColor')
                    conflictSuspendedFieldsRef.current.delete('accentColor')
                    coordinator.clearAgentConflictField(agentId, 'accentColor')
                    setAccentDraft(e.target.value)
                  }}
                  onBlur={handleAccentCustomBlur}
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
              disabled={busyAction !== null || !isDetailLoaded}
              aria-label={t('agentProfile.field.primaryModel')}
              data-testid="agent-profile-primary-model"
              onChange={e => handleSelectPrimaryModel(e.target.value)}
            >
              <option value="">{followDefaultModelLabel}</option>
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
                  if (onRequestDeletePartner) {
                    onRequestDeletePartner(agentId, {
                      onDeleted: nextAgentId => {
                        onDirtyChange?.(false)
                        onAgentDeleted?.(nextAgentId || state.defaultAgentId)
                      },
                    })
                  } else {
                    setDeleteModalError(null)
                    setDeleteModalOpen(true)
                  }
                }}
              >
                {t('agentProfile.danger.deleteButton')}
              </SettingsButton>
            </div>
          </div>
        </div>
      </SettingsDisclosure>

      {!onRequestDeletePartner && !isDefaultAgent && (
        <ApsisPartnerDeleteModal
          target={
            deleteModalOpen
              ? {
                  agentId,
                  displayName: effectiveProfile.displayName,
                  ...(effectiveProfile.accentColor
                    ? { accentColor: effectiveProfile.accentColor }
                    : {}),
                  ...(effectiveProfile.bio ? { bio: effectiveProfile.bio } : {}),
                }
              : null
          }
          ownedSessions={[]}
          deleting={busyAction === 'delete-agent'}
          errorMessage={deleteModalError}
          onCancel={() => {
            if (busyAction === 'delete-agent') return
            setDeleteModalOpen(false)
            setDeleteModalError(null)
          }}
          onConfirm={handleStandaloneDeleteAgent}
          t={t}
        />
      )}
    </div>
  )
}
