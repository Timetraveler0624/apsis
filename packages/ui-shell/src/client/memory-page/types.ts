import type { ShellTranslate } from '../i18n.js'
import { formatCatalogGroupLabel, formatProviderDisplayName } from '../shared/provider-display.js'
import type {
  ApsisAgentDefaultMode,
  ApsisAgentMemoryViewLike,
  ApsisAgentProfileClientLike,
  ApsisAgentProfileSnapshotLike,
  ApsisAgentProfileSummaryLike,
  ApsisAllowedAvatarMimeType,
  ApsisAtomicItemCategory,
  ApsisCreateAgentProfileInputLike,
  ApsisCreateUserPersonaInputLike,
  ApsisCustomBundleBackupSummaryLike,
  ApsisDeleteAgentProfileOptionsLike,
  ApsisDeleteAgentProfileResultLike,
  ApsisDreamingProgressLike,
  ApsisDreamingStatusLike,
  ApsisExportMemoryBundleInputLike,
  ApsisExportMemoryBundleResultLike,
  ApsisForgetItemInputLike,
  ApsisForgetItemResultLike,
  ApsisGetAgentProfileResultLike,
  ApsisGrowthProposalSummaryLike,
  ApsisHistoricalSessionPreviewItemLike,
  ApsisHistoricalSessionsPreviewLike,
  ApsisImportMemoryBundleInputLike,
  ApsisImportMemoryBundleResultLike,
  ApsisLastErrorLike,
  ApsisListGrowthProposalsOptionsLike,
  ApsisListMemoryFilesResultLike,
  ApsisListMemoryItemsOptionsLike,
  ApsisListMemoryItemsResultLike,
  ApsisListTombstonesOptionsLike,
  ApsisListTombstonesResultLike,
  ApsisManagedPersonaVersionDetailLike,
  ApsisManagedPersonaVersionReason,
  ApsisManagedPersonaVersionSummaryLike,
  ApsisMemoryBrowserItemLike,
  ApsisMemoryClientLike,
  ApsisMemoryFileEntryLike,
  ApsisMemoryFileKind,
  ApsisMemoryFileReadResultLike,
  ApsisMemorySearchHitLike,
  ApsisMemorySearchResultLike,
  ApsisMemorySnapshotLike,
  ApsisMemorySourceKind,
  ApsisMemoryTombstoneEntryLike,
  ApsisMemoryTraceEntryLike,
  ApsisMemoryTraceEventKind,
  ApsisModePresetViewLike,
  ApsisModelRouteConfigLike,
  ApsisOrphanAgentMemorySummaryLike,
  ApsisPersonaReadResultLike,
  ApsisPersonaSourceConfigLike,
  ApsisPersonaSourceLike,
  ApsisPersonaStatusLike,
  ApsisPersonaStatusState,
  ApsisPersonaVersionBackupSummaryLike,
  ApsisPreviewHistoricalSessionsOptionsLike,
  ApsisPurgeOrphanAgentResultLike,
  ApsisReadDiagnosticTracesOptionsLike,
  ApsisRememberActionCategory,
  ApsisRememberActionOptionsLike,
  ApsisRememberItemResultLike,
  ApsisRestoreOrphanAgentResultLike,
  ApsisRollbackManagedPersonaVersionResultLike,
  ApsisSearchMemoryItemsOptionsLike,
  ApsisSkillFilterLike,
  ApsisTriggersSnapshotLike,
  ApsisUpdateAgentProfileInputLike,
  ApsisUpdateMemoryItemInputLike,
  ApsisUpdateMemoryItemOptionsLike,
  ApsisUpdateMemoryItemResultLike,
  ApsisUpdateUserPersonaInputLike,
  ApsisUploadAgentAvatarInputLike,
  ApsisUploadAgentAvatarResultLike,
  ApsisUploadUserPersonaAvatarInputLike,
  ApsisUploadUserPersonaAvatarResultLike,
  ApsisUserPersonaRecordLike,
  HostObservable,
} from '../chat/apsis-stores.js'

export type {
  ApsisAgentDefaultMode,
  ApsisAgentMemoryViewLike,
  ApsisAgentProfileClientLike,
  ApsisAgentProfileSnapshotLike,
  ApsisAgentProfileSummaryLike,
  ApsisAllowedAvatarMimeType,
  ApsisAtomicItemCategory,
  ApsisCreateAgentProfileInputLike,
  ApsisCreateUserPersonaInputLike,
  ApsisCustomBundleBackupSummaryLike,
  ApsisDeleteAgentProfileOptionsLike,
  ApsisDeleteAgentProfileResultLike,
  ApsisDreamingProgressLike,
  ApsisDreamingStatusLike,
  ApsisExportMemoryBundleInputLike,
  ApsisExportMemoryBundleResultLike,
  ApsisForgetItemInputLike,
  ApsisForgetItemResultLike,
  ApsisGetAgentProfileResultLike,
  ApsisGrowthProposalSummaryLike,
  ApsisHistoricalSessionPreviewItemLike,
  ApsisHistoricalSessionsPreviewLike,
  ApsisImportMemoryBundleInputLike,
  ApsisImportMemoryBundleResultLike,
  ApsisLastErrorLike,
  ApsisListGrowthProposalsOptionsLike,
  ApsisListMemoryFilesResultLike,
  ApsisListMemoryItemsOptionsLike,
  ApsisListMemoryItemsResultLike,
  ApsisListTombstonesOptionsLike,
  ApsisListTombstonesResultLike,
  ApsisManagedPersonaVersionDetailLike,
  ApsisManagedPersonaVersionReason,
  ApsisManagedPersonaVersionSummaryLike,
  ApsisMemoryBrowserItemLike,
  ApsisMemoryClientLike,
  ApsisMemoryFileEntryLike,
  ApsisMemoryFileKind,
  ApsisMemoryFileReadResultLike,
  ApsisMemorySearchHitLike,
  ApsisMemorySearchResultLike,
  ApsisMemorySnapshotLike,
  ApsisMemorySourceKind,
  ApsisMemoryTombstoneEntryLike,
  ApsisMemoryTraceEntryLike,
  ApsisMemoryTraceEventKind,
  ApsisModePresetViewLike,
  ApsisModelRouteConfigLike,
  ApsisOrphanAgentMemorySummaryLike,
  ApsisPersonaReadResultLike,
  ApsisPersonaSourceConfigLike,
  ApsisPersonaSourceLike,
  ApsisPersonaStatusLike,
  ApsisPersonaStatusState,
  ApsisPersonaVersionBackupSummaryLike,
  ApsisPreviewHistoricalSessionsOptionsLike,
  ApsisPurgeOrphanAgentResultLike,
  ApsisReadDiagnosticTracesOptionsLike,
  ApsisRememberActionCategory,
  ApsisRememberActionOptionsLike,
  ApsisRememberItemResultLike,
  ApsisRestoreOrphanAgentResultLike,
  ApsisRollbackManagedPersonaVersionResultLike,
  ApsisSearchMemoryItemsOptionsLike,
  ApsisSkillFilterLike,
  ApsisTriggersSnapshotLike,
  ApsisUpdateAgentProfileInputLike,
  ApsisUpdateMemoryItemInputLike,
  ApsisUpdateMemoryItemOptionsLike,
  ApsisUpdateMemoryItemResultLike,
  ApsisUpdateUserPersonaInputLike,
  ApsisUploadAgentAvatarInputLike,
  ApsisUploadAgentAvatarResultLike,
  ApsisUploadUserPersonaAvatarInputLike,
  ApsisUploadUserPersonaAvatarResultLike,
  ApsisUserPersonaRecordLike,
  HostObservable,
}

// ---------------------------------------------------------------------------
// Navigation, Tabs & Deep-Link Resolution
// ---------------------------------------------------------------------------

export type MemoryPageTab = 'profile' | 'memories'

export const MEMORY_PAGE_TABS: readonly MemoryPageTab[] = Object.freeze([
  'profile',
  'memories',
])

export type MemoryPageNavSelection =
  | { readonly kind: 'agent'; readonly agentId: string; readonly tab: MemoryPageTab }
  | { readonly kind: 'user-personas' }
  | { readonly kind: 'shared' }
  | { readonly kind: 'idle-memories' }
  | { readonly kind: 'create-agent' }

export interface MemoryPageDeepLinkTarget {
  readonly agentId?: string
  /** Supports current 2-tab IDs plus legacy `'settings'` / `'growth'` / `'dreaming'` deep links cleanly. */
  readonly tab?: MemoryPageTab | 'settings' | 'growth' | 'dreaming'
  readonly kind?: string
}

export function isMemoryPageTab(value: unknown): value is MemoryPageTab {
  return value === 'profile' || value === 'memories'
}

function inferTabFromDeepLink(target: MemoryPageDeepLinkTarget | null | undefined): MemoryPageTab {
  if (isMemoryPageTab(target?.tab)) return target.tab
  if (target?.tab === 'growth' || target?.tab === 'settings') return 'profile'
  if (target?.tab === 'dreaming') return 'memories'
  const rawKind = typeof target?.kind === 'string' ? target.kind.trim().toLowerCase() : ''
  if (
    rawKind === 'growth' ||
    rawKind === 'profile' ||
    rawKind === 'persona' ||
    rawKind === 'settings' ||
    rawKind === 'defaults' ||
    rawKind === 'triggers'
  ) {
    return 'profile'
  }
  if (
    rawKind === 'solo' ||
    rawKind === 'memories' ||
    rawKind === 'memory' ||
    rawKind === 'dreaming' ||
    rawKind === 'task' ||
    rawKind === 'diagnostics'
  ) {
    return 'memories'
  }
  return 'profile'
}

/**
 * Resolves a deep-link target (e.g. from Home "While You Were Away", Settings, or Rail)
 * into a validated `MemoryPageNavSelection`.
 */
export function resolveMemoryPageDeepLink(
  target: MemoryPageDeepLinkTarget | null | undefined,
  profiles: readonly ApsisAgentProfileSummaryLike[],
  activeAgentId?: string | null,
): MemoryPageNavSelection {
  const rawKind = typeof target?.kind === 'string' ? target.kind.trim().toLowerCase() : ''
  if (rawKind === 'user-personas' || rawKind === 'identities') {
    return { kind: 'user-personas' }
  }
  if (rawKind === 'shared') {
    return { kind: 'shared' }
  }
  if (rawKind === 'idle-memories' || rawKind === 'idle' || rawKind === 'orphans') {
    return { kind: 'idle-memories' }
  }
  if (rawKind === 'create-agent' || rawKind === 'create') {
    return { kind: 'create-agent' }
  }

  const tab = inferTabFromDeepLink(target)
  const targetAgent = typeof target?.agentId === 'string' ? target.agentId.trim() : ''
  const activeAgent = typeof activeAgentId === 'string' ? activeAgentId.trim() : ''

  if (profiles.length === 0) {
    return {
      kind: 'agent',
      agentId: targetAgent || activeAgent || 'default',
      tab,
    }
  }

  const knownIds = new Set(profiles.map(profile => profile.agentId))
  if (targetAgent && knownIds.has(targetAgent)) {
    return { kind: 'agent', agentId: targetAgent, tab }
  }
  if (activeAgent && knownIds.has(activeAgent)) {
    return { kind: 'agent', agentId: activeAgent, tab }
  }
  return {
    kind: 'agent',
    agentId: profiles[0]?.agentId ?? 'default',
    tab,
  }
}

// ---------------------------------------------------------------------------
// Validation & Backend Error / Status Helpers
// ---------------------------------------------------------------------------

const SAFE_AGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MEMORY_CAS_CONFLICT_CODE = 'APSIS_MEMORY_CAS_CONFLICT'
const MEMORY_CONFLICT_CODE = 'APSIS_MEMORY_CONFLICT'
const MEMORY_AMBIGUOUS_BUNDLE_CODE = 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT'

/**
 * Mirrors `@apsis-ai/agent-profile`'s `assertSafeAgentSlug` validation rules.
 */
export function isValidAgentSlug(raw: string): boolean {
  const trimmed = raw.trim()
  if (!SAFE_AGENT_SLUG_RE.test(trimmed)) return false
  if (WINDOWS_RESERVED_DEVICE_RE.test(trimmed)) return false
  return true
}

function inspectErrorField(
  err: unknown,
  predicate: (rec: Record<string, unknown>, message: string) => boolean,
  depth = 0,
  seen = new Set<unknown>(),
): boolean {
  if (err === null || err === undefined || depth > 3) return false
  if (typeof err === 'string') {
    return predicate({}, err)
  }
  if (typeof err !== 'object') return false
  if (seen.has(err)) return false
  seen.add(err)

  const rec = err as Record<string, unknown>
  const message =
    typeof rec.message === 'string'
      ? rec.message
      : typeof rec.error === 'string'
        ? rec.error
        : ''
  if (predicate(rec, message)) return true
  if ('cause' in rec && inspectErrorField(rec.cause, predicate, depth + 1, seen)) return true
  if ('response' in rec && inspectErrorField(rec.response, predicate, depth + 1, seen)) return true
  return false
}

/**
 * Detects `APSIS_MEMORY_CAS_CONFLICT` (HTTP 409 optimistic concurrency conflict on `update_memory_item`).
 */
export function isMemoryCasConflictError(err: unknown): boolean {
  return inspectErrorField(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === MEMORY_CAS_CONFLICT_CODE) return true
    if (code !== '') return false
    return message.includes(MEMORY_CAS_CONFLICT_CODE) || /\bcas conflict\b/i.test(message)
  })
}

/**
 * Detects `APSIS_MEMORY_CONFLICT` raised when writes are attempted while memory is disabled.
 */
export function isMemoryDisabledError(err: unknown): boolean {
  return inspectErrorField(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === MEMORY_CONFLICT_CODE && /disabled/i.test(message)) return true
    return /memory.*disabled/i.test(message)
  })
}

/**
 * Extracts `availableSlugs` from an `APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT` error (traversing `cause`/`response`).
 */
export function extractAmbiguousBundleSlugs(err: unknown): readonly string[] | null {
  const seen = new Set<unknown>()
  const visit = (node: unknown, depth: number): readonly string[] | null => {
    if (node === null || node === undefined || typeof node !== 'object' || depth > 3) return null
    if (seen.has(node)) return null
    seen.add(node)
    const rec = node as Record<string, unknown>
    if (Array.isArray(rec.availableSlugs)) {
      const slugs = rec.availableSlugs
        .filter((s): s is string => typeof s === 'string')
        .map(s => s.trim())
        .filter(Boolean)
      if (slugs.length > 0) {
        return [...new Set(slugs)]
      }
    }
    if ('cause' in rec) {
      const found = visit(rec.cause, depth + 1)
      if (found) return found
    }
    if ('response' in rec) {
      const found = visit(rec.response, depth + 1)
      if (found) return found
    }
    return null
  }
  return visit(err, 0)
}

/**
 * Detects `APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT` thrown when importing a multi-partner bundle without `sourceAgentId`.
 */
export function isAmbiguousBundleAgentError(err: unknown): boolean {
  if (extractAmbiguousBundleSlugs(err) !== null) return true
  return inspectErrorField(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === MEMORY_AMBIGUOUS_BUNDLE_CODE) return true
    if (code !== '') return false
    return message.includes(MEMORY_AMBIGUOUS_BUNDLE_CODE)
  })
}

/**
 * Normalizes `profile.personaStatus` (structured Wave 1 object or legacy string fallback)
 * into a consistent `ApsisPersonaStatusLike` view.
 */
export function normalizePersonaStatus(
  status: ApsisPersonaStatusLike | string | undefined,
  source?: ApsisPersonaSourceLike,
): ApsisPersonaStatusLike {
  if (status && typeof status === 'object') {
    const state: ApsisPersonaStatusState =
      status.state === 'ready' ||
      status.state === 'empty' ||
      status.state === 'cached_fallback' ||
      status.state === 'missing_empty'
        ? status.state
        : 'empty'
    return {
      state,
      targetFilePath:
        typeof status.targetFilePath === 'string'
          ? status.targetFilePath
          : source?.kind === 'external'
            ? (source.filePath ?? '')
            : (source?.relPath ?? 'SOUL.md'),
      charCount: typeof status.charCount === 'number' && Number.isFinite(status.charCount) ? status.charCount : 0,
      ...(typeof status.contentSha256 === 'string' && status.contentSha256.trim()
        ? { contentSha256: status.contentSha256.trim() }
        : {}),
      ...(typeof status.warning === 'string' && status.warning.trim() ? { warning: status.warning } : {}),
      ...(typeof status.lastSyncedAt === 'string' && status.lastSyncedAt.trim()
        ? { lastSyncedAt: status.lastSyncedAt }
        : {}),
    }
  }

  const rawState = typeof status === 'string' ? status.trim() : ''
  const state: ApsisPersonaStatusState =
    rawState === 'ready' ||
    rawState === 'empty' ||
    rawState === 'cached_fallback' ||
    rawState === 'missing_empty'
      ? rawState
      : 'empty'
  return {
    state,
    targetFilePath:
      source?.kind === 'external' ? (source.filePath ?? '') : (source?.relPath ?? 'SOUL.md'),
    charCount: 0,
  }
}

/**
 * Returns `true` when `personaStatus.warning` flags an overlap with workspace `AGENTS.md`.
 */
export function hasAgentsMdOverlapWarning(
  status: ApsisPersonaStatusLike | string | undefined,
): boolean {
  if (!status || typeof status !== 'object') return false
  return typeof status.warning === 'string' && /AGENTS\.md/i.test(status.warning)
}

// ---------------------------------------------------------------------------
// Memory & Agent Profile Page Adapter Contract
// ---------------------------------------------------------------------------

export type MemoryPageLocale = 'zh' | 'en'

export type MemoryPageLocaleSource =
  | HostObservable<MemoryPageLocale>
  | HostObservable<{ readonly active: string }>

export interface MemoryPageModelCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

export interface MemoryPageDefaultModelSelection {
  readonly provider: string
  readonly model: string
}

export interface FormatFollowGlobalDefaultModelLabelInput {
  readonly defaultModel: MemoryPageDefaultModelSelection | null | undefined
  readonly modelCatalogGroups: readonly MemoryPageModelCatalogGroup[]
  readonly locale?: MemoryPageLocale
  readonly t?: ShellTranslate
}

/**
 * Formats the "Follow global default" `<option>` label for partner model pickers:
 * - When the model catalog has 0 available models: concise `Follow global default`.
 * - When `defaultModel` matches an available catalog entry: includes friendly provider + model name.
 * - When `defaultModel` is configured but missing from available groups: honestly marks it as unavailable.
 * - Otherwise falls back to concise `Follow global default`.
 */
export function formatFollowGlobalDefaultModelLabel(
  input: FormatFollowGlobalDefaultModelLabelInput,
): string {
  const { defaultModel, modelCatalogGroups, locale = 'zh', t } = input
  const fallback = t
    ? t('agentProfile.field.primaryModelFollowDefault')
    : locale === 'en'
      ? 'Follow global default'
      : '跟随全局默认'

  const hasAvailableModel = modelCatalogGroups.some(group => group.models.length > 0)
  if (!hasAvailableModel) {
    return fallback
  }

  const providerId = typeof defaultModel?.provider === 'string' ? defaultModel.provider.trim() : ''
  const modelId = typeof defaultModel?.model === 'string' ? defaultModel.model.trim() : ''
  if (!providerId || !modelId) {
    return fallback
  }

  const matchedGroup = modelCatalogGroups.find(group => group.id === providerId)
  const matchedModel = matchedGroup?.models.find(entry => entry.id === modelId)

  const providerDisplayName = matchedGroup
    ? t
      ? formatCatalogGroupLabel(matchedGroup, [], t, modelCatalogGroups)
      : formatProviderDisplayName(matchedGroup.id, matchedGroup.name)
    : t
      ? formatCatalogGroupLabel({ id: providerId, name: providerId }, [], t, modelCatalogGroups)
      : formatProviderDisplayName(providerId)

  if (matchedModel) {
    const modelDisplayName = matchedModel.name.trim() || matchedModel.id
    return t
      ? t('agentProfile.field.primaryModelFollowDefaultWithModel', {
          provider: providerDisplayName,
          model: modelDisplayName,
        })
      : locale === 'en'
        ? `Follow global default (${providerDisplayName} · ${modelDisplayName})`
        : `跟随全局默认（${providerDisplayName} · ${modelDisplayName}）`
  }

  return t
    ? t('agentProfile.field.primaryModelFollowDefaultUnavailable', {
        provider: providerDisplayName,
        model: modelId,
      })
    : locale === 'en'
      ? `Follow global default (${providerDisplayName} · ${modelId} · unavailable)`
      : `跟随全局默认（${providerDisplayName} · ${modelId} · 未就绪）`
}

export interface MemoryPageAdapterState {
  readonly memoryAvailable: boolean
  readonly profilesAvailable: boolean
  readonly memorySnapshot: ApsisMemorySnapshotLike | null
  readonly agentsSnapshot: ApsisAgentProfileSnapshotLike | null
  /** Effective global memory master toggle (`configForms['apsis-memory'].enabled ?? memorySnapshot?.enabled ?? true`). */
  readonly memoryEnabled: boolean
  /** Whether the host exposes a writable persistence path (`configForms` or `remote.settings`) for toggling `enabled`. */
  readonly memoryEnabledWritable: boolean
  readonly autoDreamOnIdle: boolean
  readonly modelCatalogGroups: readonly MemoryPageModelCatalogGroup[]
  readonly defaultModel: MemoryPageDefaultModelSelection | null
  readonly modelCatalogStatus: 'idle' | 'loading' | 'ready' | 'error'
  readonly modelCatalogError: string | null
  readonly profiles: readonly ApsisAgentProfileSummaryLike[]
  readonly orphanAgents: readonly ApsisOrphanAgentMemorySummaryLike[]
  readonly activeAgentId: string
  readonly defaultAgentId: string
  readonly userPersonas: readonly ApsisUserPersonaRecordLike[]
  readonly activeUserPersonaId: string | null
  readonly availablePresets: readonly ApsisModePresetViewLike[]
  readonly customBundleBackups: readonly ApsisCustomBundleBackupSummaryLike[]
  readonly lastMemoryError: ApsisLastErrorLike | null
  readonly lastAgentsError: ApsisLastErrorLike | null
  readonly triggersAvailable?: boolean
  readonly triggersSnapshot?: ApsisTriggersSnapshotLike | null
}

export type MemoryPageSnapshot = MemoryPageAdapterState

export interface MemoryPageMemoryActions {
  listItems(options?: ApsisListMemoryItemsOptionsLike): Promise<ApsisListMemoryItemsResultLike>
  search(options: ApsisSearchMemoryItemsOptionsLike): Promise<ApsisMemorySearchResultLike>
  rememberItem(options: ApsisRememberActionOptionsLike): Promise<ApsisRememberItemResultLike>
  updateItem(options: ApsisUpdateMemoryItemOptionsLike): Promise<ApsisUpdateMemoryItemResultLike>
  forgetItem(
    itemId: string,
    options?: ApsisForgetItemInputLike,
  ): Promise<ApsisForgetItemResultLike>
  listFiles(agentId?: string): Promise<ApsisListMemoryFilesResultLike>
  readFile(relPath: string, agentId?: string): Promise<ApsisMemoryFileReadResultLike>
  listTombstones(options?: ApsisListTombstonesOptionsLike): Promise<ApsisListTombstonesResultLike>
  listGrowthProposals(
    options?: string | ApsisListGrowthProposalsOptionsLike,
  ): Promise<readonly ApsisGrowthProposalSummaryLike[]>
  reviewGrowthProposal(
    proposalId: string,
    options: {
      readonly agentId?: string
      readonly sessionId?: string
      readonly decision: 'accept' | 'reject'
      readonly feedback?: string
      readonly targetRelPath?: string
    },
  ): Promise<{ readonly proposal: ApsisGrowthProposalSummaryLike; readonly applied: boolean }>
  listGrowthPersonaVersions(agentId?: string): Promise<readonly ApsisPersonaVersionBackupSummaryLike[]>
  rollbackGrowthPersonaVersion(
    versionId: string,
    agentId?: string,
  ): Promise<ApsisPersonaVersionBackupSummaryLike>
  runDreaming(agentId?: string): Promise<unknown>
  previewHistoricalSessions(
    options?: string | ApsisPreviewHistoricalSessionsOptionsLike,
  ): Promise<ApsisHistoricalSessionsPreviewLike>
  consolidateHistoricalSessions(options?: {
    readonly agentId?: string
    readonly sessionIds?: readonly string[]
    readonly maxSessions?: number
  }): Promise<unknown>
  readDiagnosticTraces(
    options?: ApsisReadDiagnosticTracesOptionsLike,
  ): Promise<readonly ApsisMemoryTraceEntryLike[]>
  exportBundle(
    options: ApsisExportMemoryBundleInputLike,
  ): Promise<ApsisExportMemoryBundleResultLike>
  importBundle(
    options: ApsisImportMemoryBundleInputLike,
  ): Promise<ApsisImportMemoryBundleResultLike>
  clearLastError(): Promise<{ readonly cleared: boolean }>
}

export interface MemoryPageAgentProfileActions {
  listProfiles(): Promise<readonly ApsisAgentProfileSummaryLike[]>
  getProfile(
    agentId: string,
    options?: { readonly includePersonaContent?: boolean },
  ): Promise<ApsisGetAgentProfileResultLike>
  createProfile(input: ApsisCreateAgentProfileInputLike): Promise<ApsisAgentProfileSummaryLike>
  updateProfile(
    agentId: string,
    patch: ApsisUpdateAgentProfileInputLike,
  ): Promise<ApsisAgentProfileSummaryLike>
  deleteProfile(
    agentId: string,
    options?: ApsisDeleteAgentProfileOptionsLike,
  ): Promise<ApsisDeleteAgentProfileResultLike>
  listOrphanAgents(): Promise<readonly ApsisOrphanAgentMemorySummaryLike[]>
  restoreOrphanAgent(agentId: string): Promise<ApsisRestoreOrphanAgentResultLike>
  purgeOrphanAgent(agentId: string): Promise<ApsisPurgeOrphanAgentResultLike>
  setActiveAgent(agentId: string): Promise<{ readonly activeAgentId: string }>
  uploadAvatar(input: ApsisUploadAgentAvatarInputLike): Promise<ApsisUploadAgentAvatarResultLike>
  listUserPersonas(): Promise<{
    readonly activeUserPersonaId: string | null
    readonly userPersonas: readonly ApsisUserPersonaRecordLike[]
  }>
  createUserPersona(input: ApsisCreateUserPersonaInputLike): Promise<ApsisUserPersonaRecordLike>
  updateUserPersona(
    personaId: string,
    patch: ApsisUpdateUserPersonaInputLike,
  ): Promise<ApsisUserPersonaRecordLike>
  deleteUserPersona(personaId: string): Promise<{
    readonly deletedPersonaId: string
    readonly activeUserPersonaId: string | null
  }>
  setActiveUserPersona(
    personaId: string | null,
  ): Promise<{ readonly activeUserPersonaId: string | null }>
  uploadUserAvatar(
    input: ApsisUploadUserPersonaAvatarInputLike,
  ): Promise<ApsisUploadUserPersonaAvatarResultLike>
  writeManagedPersona(
    agentId: string,
    content: string,
    options?: { readonly expectedBaseSha256?: string },
  ): Promise<ApsisPersonaReadResultLike>
  linkExternalPersona(agentId: string, filePath: string): Promise<ApsisPersonaReadResultLike>
  unlinkExternalPersona(
    agentId: string,
    copyCachedToManaged?: boolean,
  ): Promise<ApsisPersonaReadResultLike>
  refreshExternalPersona(agentId: string): Promise<ApsisPersonaReadResultLike>
  listPersonaVersions(agentId: string): Promise<readonly ApsisManagedPersonaVersionSummaryLike[]>
  getPersonaVersion(
    agentId: string,
    versionId: string,
  ): Promise<ApsisManagedPersonaVersionDetailLike>
  rollbackPersonaVersion(
    agentId: string,
    versionId: string,
  ): Promise<ApsisRollbackManagedPersonaVersionResultLike>
  listCustomBundleBackups(): Promise<readonly ApsisCustomBundleBackupSummaryLike[]>
  backupCustomBundle(
    bundleId: string,
    note?: string,
  ): Promise<ApsisCustomBundleBackupSummaryLike>
  rollbackCustomBundle(backupId: string): Promise<ApsisCustomBundleBackupSummaryLike>
}

export interface ApsisMemoryPageAdapter {
  readonly state: HostObservable<MemoryPageAdapterState>
  readonly locale: HostObservable<MemoryPageLocale>
  setLocale?(locale: MemoryPageLocale): void
  refresh(): Promise<void>
  loadModelCatalog(): Promise<readonly MemoryPageModelCatalogGroup[]>
  setMemoryEnabled(enabled: boolean): Promise<void>
  readonly memory: MemoryPageMemoryActions
  readonly profiles: MemoryPageAgentProfileActions
  toggleTriggerRule?(ruleId: string, enabled: boolean): Promise<void>
  openTriggersSettings?(agentId: string): void
  dispose(): void
}

export type MockMemoryPageScenario = 'default' | 'disabled' | 'dreaming' | 'empty' | 'error'

export interface MockMemoryPageAdapterOptions {
  readonly scenario?: MockMemoryPageScenario
  readonly initialLocale?: MemoryPageLocale
  readonly localeObservable?: MemoryPageLocaleSource
  readonly nowMs?: number
  readonly dreamingStepDelayMs?: number
  readonly defaultModel?: MemoryPageDefaultModelSelection | null
  readonly openTriggersSettings?: (agentId: string) => void
}

export interface LiveMemoryPageContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
}

export interface LiveMemoryPageAdapterOptions {
  readonly localeObservable?: MemoryPageLocaleSource
  readonly openTriggersSettings?: (agentId: string) => void
}
