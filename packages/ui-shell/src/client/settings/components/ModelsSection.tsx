import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import type { ApsisModelSlotViewLike } from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import {
  DEEPSEEK_OFFICIAL_DEFAULT_ORIGIN,
  PROVIDER_DISPLAY_NAMES,
  formatCatalogGroupLabel,
  formatProviderDisplayName,
  hasCustomRelayOrigin,
  normalizeUrlOrigin,
} from '../../shared/provider-display.js'
import {
  validateCustomProviderId,
} from '../settings-adapters.js'
import type {
  SettingsDeepSeekAccountState,
  SettingsDiscoveredModel,
  SettingsModelCatalogGroup,
  SettingsProviderConfigPatch,
  SettingsProviderModelEntry,
  SettingsProviderRow,
} from '../types.js'
import { ModelCatalogPickerModal } from './ModelCatalogPickerModal.js'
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
  SettingsSelect,
  SettingsToggle,
  settingsControlsCss as css,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'
import modelsCss from './ModelsSection.module.css'

export {
  PROVIDER_DISPLAY_NAMES,
  formatCatalogGroupLabel,
  formatProviderDisplayName,
  hasCustomRelayOrigin,
}

const ROUTE_DELIMITER = '::'
const SELECTED_MODELS_PREVIEW_LIMIT = 12

/**
 * Collapses long runs of bullet/asterisk masking characters from full-length credential previews
 * (e.g. 73-char OpenRouter keys) into a compact 4-dot ellipsis so badges stay scannable and never
 * overflow provider cards or expose raw secret length.
 */
export function formatCompactMaskedKey(masked: string): string {
  return masked.replace(/[•*]{5,}/gu, '••••')
}

function isLocalEndpointUrl(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return false
  try {
    const host = new URL(trimmed).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

function isLocalProviderSlug(providerId: string): boolean {
  const lower = providerId.trim().toLowerCase()
  return (
    lower.includes('ollama') ||
    lower.includes('lmstudio') ||
    lower.includes('lm-studio') ||
    lower.includes('vllm') ||
    lower.includes('local')
  )
}

export interface OfficialDeepSeekModelsView {
  readonly isEmptyOverride: boolean
  readonly isCustomOverride: boolean
  readonly accountModels: readonly { readonly id: string; readonly name?: string }[]
  readonly apiKeyModels: readonly { readonly id: string; readonly name?: string }[]
  readonly syncedModels: readonly { readonly id: string; readonly name?: string }[]
  readonly mergedCount: number
}

/**
 * Resolves the deduplicated available models and count across the merged DeepSeek Account
 * (`deepseek-account`) and Official DeepSeek API Key (`deepseek-official`) channels.
 * Never counts unauthenticated DSH schema defaults as available models.
 */
export function resolveOfficialDeepSeekModels(
  row: SettingsProviderRow,
  catalogGroups: readonly SettingsModelCatalogGroup[],
  accountRow?: SettingsProviderRow,
  deepSeekAccount?: SettingsDeepSeekAccountState,
  catalogLoaded?: boolean,
): OfficialDeepSeekModelsView {
  const accountCatalogGroup = catalogGroups.find(g => g.id === 'deepseek-account')
  const officialCatalogGroup = catalogGroups.find(g => g.id === 'deepseek-official')
  const isCustomOverride = Boolean(row.hasUserModelsOverride)
  const isEmptyOverride = isCustomOverride && row.models.length === 0

  const accountAuthenticated =
    deepSeekAccount !== undefined
      ? Boolean(deepSeekAccount.signedIn)
      : Boolean(
          accountRow?.accountAvailable ||
            (accountCatalogGroup && accountCatalogGroup.models.length > 0),
        )
  const accountModels: readonly { readonly id: string; readonly name?: string }[] =
    !accountAuthenticated
      ? []
      : accountCatalogGroup && accountCatalogGroup.models.length > 0
        ? accountCatalogGroup.models
        : accountRow && accountRow.models.length > 0
          ? accountRow.models
          : []
  const accountFallbackCount =
    accountAuthenticated && accountModels.length === 0 ? (accountRow?.catalogModelCount ?? 0) : 0

  let apiKeyModels: readonly { readonly id: string; readonly name?: string }[]
  if (!row.keyConfigured || isEmptyOverride) {
    apiKeyModels = []
  } else if (officialCatalogGroup && officialCatalogGroup.models.length > 0) {
    apiKeyModels = officialCatalogGroup.models
  } else if (catalogLoaded === true) {
    apiKeyModels = []
  } else {
    apiKeyModels = row.models
  }

  const seen = new Set<string>()
  const syncedModels: { readonly id: string; readonly name?: string }[] = []
  for (const item of [...accountModels, ...apiKeyModels]) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    syncedModels.push(item)
  }

  const mergedCount =
    syncedModels.length > 0
      ? syncedModels.length
      : accountFallbackCount > 0
        ? accountFallbackCount
        : row.keyConfigured && !isEmptyOverride && catalogLoaded !== true
          ? (row.catalogModelCount ?? 0)
          : 0

  return {
    isEmptyOverride,
    isCustomOverride,
    accountModels,
    apiKeyModels,
    syncedModels,
    mergedCount,
  }
}

function serializeModelsSignature(models: readonly SettingsProviderModelEntry[]): string {
  return JSON.stringify(
    models.map(m => {
      if (m.raw) {
        const sorted: Record<string, unknown> = {}
        for (const key of Object.keys(m.raw).sort()) {
          sorted[key] = m.raw[key]
        }
        return sorted
      }
      return {
        id: m.id,
        ...(m.name !== undefined ? { name: m.name } : {}),
        ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
        ...(m.input !== undefined ? { input: m.input } : {}),
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
      }
    }),
  )
}

function findOfficialDeepSeekRow(
  allRows: readonly SettingsProviderRow[],
): SettingsProviderRow | undefined {
  return allRows.find(
    other => other.provider === 'deepseek-official' || other.settingsNs === 'llm-deepseek',
  )
}

/**
 * P1-04 (guard 1): Identifies a DORMANT built-in `llm-pi-ai/deepseek` row when the built-in
 * official DeepSeek entry exists above and no third-party relay `baseURL` has been entered.
 * Prevents accidental activation of a duplicate official DeepSeek route via quick-enable,
 * key save, model picker, or manual model add until a non-official relay URL is entered.
 */
export function isDormantOfficialDeepSeekClone(
  row: SettingsProviderRow,
  allRows: readonly SettingsProviderRow[],
): boolean {
  if (row.settingsNs !== 'llm-pi-ai' || row.provider !== 'deepseek') return false
  if (row.declared === true) return false
  if (row.configured || row.active) return false
  if (hasCustomRelayOrigin(row)) return false
  return Boolean(findOfficialDeepSeekRow(allRows))
}

/**
 * P1-04 (guard 2): Identifies a CONFIGURED/ACTIVE built-in `llm-pi-ai/deepseek` entry that is
 * genuinely redundant with an active, key-configured official `deepseek-official` route sharing
 * the EXACT SAME credential reference on the official DeepSeek origin.
 *
 * Strictly protects:
 * - Third-party relay `baseURL` entries (`hasCustomRelayOrigin(row)`)
 * - Entries bound to an independent credential reference (e.g. `TEAM_DEEPSEEK_API_KEY`)
 * - Entries where `deepseek-official` has no working API key (even if adapter is registered)
 */
export function isDuplicateOfficialDeepSeek(
  row: SettingsProviderRow,
  allRows: readonly SettingsProviderRow[],
): boolean {
  if (row.settingsNs !== 'llm-pi-ai' || row.provider !== 'deepseek') return false
  if (row.declared === true) return false
  if (!row.configured && !row.active) return false
  if (hasCustomRelayOrigin(row)) return false
  const official = findOfficialDeepSeekRow(allRows)
  if (!official || !official.active || !official.keyConfigured) return false
  // P1-03: Compare BOTH sides' origins — if official DeepSeek itself points to a different
  // custom relay origin while PI DeepSeek targets the official endpoint, they are NOT duplicates.
  if (hasCustomRelayOrigin(official)) return false
  const rowOrigin = normalizeUrlOrigin(
    row.baseURL || row.defaultBaseURL || DEEPSEEK_OFFICIAL_DEFAULT_ORIGIN,
  )
  const officialOrigin = normalizeUrlOrigin(
    official.baseURL || official.defaultBaseURL || DEEPSEEK_OFFICIAL_DEFAULT_ORIGIN,
  )
  if (!rowOrigin || !officialOrigin || rowOrigin !== officialOrigin) return false
  const rowCredRef = (row.apiKeyEnv || row.derivedKeyRef || '').trim()
  const officialCredRef = (official.apiKeyEnv || official.derivedKeyRef || '').trim()
  if (!rowCredRef || !officialCredRef) return false
  return rowCredRef === officialCredRef
}

/**
 * P1-01 (Round 4): Protects official DeepSeek's shared credential purely by comparing the actual
 * effective credential reference (`row.apiKeyEnv || row.derivedKeyRef`) against official DeepSeek's
 * reference, completely independent of dormant/active status or uncommitted Base URL drafts.
 * Key editing/clearing unlocks ONLY after a third-party relay is committed AND its effective ref
 * is isolated (e.g. `DEEPSEEK_RELAY_API_KEY` or an independent `TEAM_DEEPSEEK_API_KEY`).
 */
export function isSharingOfficialDeepSeekCredential(
  row: Pick<
    SettingsProviderRow,
    'provider' | 'settingsNs' | 'declared' | 'apiKeyEnv' | 'derivedKeyRef' | 'baseURL' | 'defaultBaseURL'
  >,
  allRows: readonly SettingsProviderRow[],
): boolean {
  if (row.settingsNs !== 'llm-pi-ai' || row.provider !== 'deepseek') return false
  if (row.declared === true) return false
  const official = findOfficialDeepSeekRow(allRows)
  if (!official) return false
  const effectiveRef = (row.apiKeyEnv || row.derivedKeyRef || '').trim()
  const officialRef = (official.apiKeyEnv || official.derivedKeyRef || '').trim()
  if (!effectiveRef || !officialRef) return false
  return effectiveRef === officialRef
}

/**
 * P1-03: Resolves the credential reference that saving an API key on `row` should write to.
 * Preserves any explicit user-configured `apiKeyEnv`. When configuring a committed third-party
 * relay on built-in `llm-pi-ai/deepseek` alongside an official DeepSeek entry sharing
 * `DEEPSEEK_API_KEY`, defaults to an isolated `DEEPSEEK_RELAY_API_KEY`.
 */
export function resolveEffectiveProviderKeyRef(
  row: Pick<
    SettingsProviderRow,
    'provider' | 'settingsNs' | 'apiKeyEnv' | 'derivedKeyRef' | 'baseURL' | 'defaultBaseURL'
  >,
  allRows: readonly SettingsProviderRow[],
  draftHasCustomRelay = false,
): string {
  if (row.apiKeyEnv) return row.apiKeyEnv
  const isPiDeepSeekRelay =
    row.provider === 'deepseek' &&
    row.settingsNs === 'llm-pi-ai' &&
    (hasCustomRelayOrigin(row) || draftHasCustomRelay)
  if (isPiDeepSeekRelay) {
    const official = findOfficialDeepSeekRow(allRows)
    const officialCredRef = (official?.apiKeyEnv || official?.derivedKeyRef || '').trim()
    if (!official || !officialCredRef || officialCredRef === row.derivedKeyRef) {
      return 'DEEPSEEK_RELAY_API_KEY'
    }
  }
  return row.derivedKeyRef
}

/**
 * Classifies whether a provider row is already active, configured, custom-added,
 * or carrying models/custom endpoints/diagnostics so it surfaces upfront ahead of
 * unconfigured built-in providers.
 */
export function isConfiguredOrCustomProvider(
  row: SettingsProviderRow,
  deepSeekAccount?: SettingsDeepSeekAccountState,
): boolean {
  if (row.provider === 'deepseek-official' && deepSeekAccount?.signedIn) {
    return true
  }
  return (
    row.active ||
    row.keyConfigured ||
    row.declared === true ||
    row.removable ||
    Boolean(row.allowUnauthenticated) ||
    row.models.length > 0 ||
    hasCustomRelayOrigin(row) ||
    Boolean(row.error) ||
    (row.configured && row.settingsPath.length > 0)
  )
}

/**
 * Prevents dormant `llm-pi-ai` catalog rows (such as `deepseek`) from popping into the top
 * "Configured" grid merely because they share an ambient/stored credential reference (e.g.
 * `DEEPSEEK_API_KEY`) with an already-active official provider (`deepseek-official`).
 */
export function isShadowedByActiveOfficialProvider(
  row: SettingsProviderRow,
  allRows: readonly SettingsProviderRow[],
): boolean {
  if (
    row.active ||
    row.configured ||
    row.declared === true ||
    row.removable ||
    Boolean(row.allowUnauthenticated) ||
    row.models.length > 0 ||
    hasCustomRelayOrigin(row) ||
    Boolean(row.error) ||
    row.settingsNs !== 'llm-pi-ai'
  ) {
    return false
  }
  if (isDormantOfficialDeepSeekClone(row, allRows)) {
    return true
  }
  const candidateRefs = new Set<string>(
    [row.apiKeyEnv, row.derivedKeyRef, ...(row.nativeAuthEnv ?? [])].filter(
      (ref): ref is string => Boolean(ref),
    ),
  )
  if (candidateRefs.size === 0) return false
  return allRows.some(other => {
    if (other.provider === row.provider || !other.active || other.settingsNs !== 'llm-deepseek') {
      return false
    }
    const otherRef = other.apiKeyEnv || other.derivedKeyRef
    return Boolean(otherRef && candidateRefs.has(otherRef))
  })
}

/**
 * P2-03: Backend `PiAiAdapter.listModels()` already filters unauthenticated providers via real
 * `checkAuth()` (including native OAuth grants like GitHub Copilot, AWS/ADC profiles, and env vars).
 * Only veto in the UI for official DeepSeek without auth or routes whose explicitly bound
 * `apiKeyEnv` is known to be missing.
 */
function isProviderReadyForGlobalSelect(
  row: SettingsProviderRow,
  deepSeekAccount?: SettingsDeepSeekAccountState,
): boolean {
  if (row.provider === 'deepseek-account') return Boolean(row.accountAvailable ?? row.active)
  const isOfficialDs = row.provider === 'deepseek-official' || row.settingsNs === 'llm-deepseek'
  if (isOfficialDs) return Boolean(deepSeekAccount?.signedIn || row.keyConfigured)
  if (row.allowUnauthenticated === true || row.keyConfigured) return true
  if (row.apiKeyEnv) return false
  return true
}

function matchesProviderQuery(row: SettingsProviderRow, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  const friendlyName = formatProviderDisplayName(row.provider, row.displayName, row.declared)
  if (
    friendlyName.toLowerCase().includes(normalizedQuery) ||
    row.displayName.toLowerCase().includes(normalizedQuery) ||
    row.provider.toLowerCase().includes(normalizedQuery) ||
    (row.baseURL?.toLowerCase().includes(normalizedQuery) ?? false) ||
    (row.defaultBaseURL?.toLowerCase().includes(normalizedQuery) ?? false)
  ) {
    return true
  }
  return row.models.some(
    model =>
      model.id.toLowerCase().includes(normalizedQuery) ||
      (model.name?.toLowerCase().includes(normalizedQuery) ?? false),
  )
}

function encodeRouteValue(provider: string, model: string): string {
  const p = provider.trim()
  const m = model.trim()
  if (!p || !m) return ''
  return `${p}${ROUTE_DELIMITER}${m}`
}

function decodeRouteValue(value: string): { readonly provider: string; readonly model: string } {
  if (!value) return { provider: '', model: '' }
  const idx = value.indexOf(ROUTE_DELIMITER)
  if (idx <= 0) return { provider: '', model: '' }
  return {
    provider: value.slice(0, idx),
    model: value.slice(idx + ROUTE_DELIMITER.length),
  }
}

function toProviderModelEntry(item: SettingsDiscoveredModel): SettingsProviderModelEntry {
  return {
    id: item.id,
    ...(item.name ? { name: item.name } : {}),
    ...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
    ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
    ...(item.maxTokens !== undefined ? { maxTokens: item.maxTokens } : {}),
  }
}

function catalogGroupToDiscovered(group: SettingsModelCatalogGroup): SettingsDiscoveredModel[] {
  return group.models.map(item => ({
    id: item.id,
    ...(item.name ? { name: item.name } : {}),
  }))
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /\b409\b|revision|conflict|stale/iu.test(msg)
}

function formatModelMutationError(err: unknown, t: ShellTranslate): string {
  const raw = err instanceof Error ? err.message : String(err)
  if (/needs an api/iu.test(raw)) {
    return t('settings.models.picker.protocolRequiredHint')
  }
  return raw
}

function buildDiscoveryCacheKey(
  providerId: string,
  baseURL: string | undefined,
  api: string | undefined,
  row: SettingsProviderRow,
  draftApiKey: string | undefined,
  draftKeyVersion: number,
  catalogEpoch: number,
): string {
  const endpoint = (baseURL ?? row.baseURL ?? row.defaultBaseURL ?? '').trim()
  const proto = (api ?? row.api ?? '').trim()
  const authSig = [
    row.keyConfigured ? 'k1' : 'k0',
    row.keySource ?? '',
    row.keyMasked ?? '',
    row.apiKeyEnv ?? '',
    row.allowUnauthenticated ? 'u1' : 'u0',
    draftApiKey?.trim() ? `dkv:${String(draftKeyVersion)}` : '',
  ].join(':')
  return `${providerId}|${endpoint}|${proto}|${authSig}|${String(catalogEpoch)}`
}

type ProviderModelIntent =
  | { readonly kind: 'add'; readonly model: SettingsProviderModelEntry }
  | { readonly kind: 'remove'; readonly modelId: string }
  | { readonly kind: 'batchAdd'; readonly models: readonly SettingsDiscoveredModel[] }
  | { readonly kind: 'clearAll' }
  | { readonly kind: 'resetToDefault'; readonly expectedModelsSignature?: string }

function applyProviderModelIntent(
  baseModels: readonly SettingsProviderModelEntry[],
  intent: Exclude<ProviderModelIntent, { readonly kind: 'resetToDefault' }>,
): readonly SettingsProviderModelEntry[] | null {
  switch (intent.kind) {
    case 'add': {
      if (baseModels.some(item => item.id === intent.model.id)) return null
      return [...baseModels, intent.model]
    }
    case 'remove': {
      if (!baseModels.some(item => item.id === intent.modelId)) return null
      return baseModels.filter(item => item.id !== intent.modelId)
    }
    case 'batchAdd': {
      const existingIds = new Set(baseModels.map(item => item.id))
      const additions: SettingsProviderModelEntry[] = []
      for (const item of intent.models) {
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id)
          additions.push(toProviderModelEntry(item))
        }
      }
      if (additions.length === 0) return null
      return [...baseModels, ...additions]
    }
    case 'clearAll': {
      return []
    }
  }
}

interface ProviderRowEditorProps {
  readonly row: SettingsProviderRow
  readonly allProviders: readonly SettingsProviderRow[]
  readonly catalogGroups: readonly SettingsModelCatalogGroup[]
  readonly catalogLoaded?: boolean
  readonly mergedAccountRow?: SettingsProviderRow
  readonly displayName: string
  readonly unconfiguredBuiltin: boolean
  readonly dormantDeepSeekClone: boolean
  readonly duplicateOfficialDeepSeek: boolean
  readonly deepSeekAccount?: SettingsDeepSeekAccountState
  readonly writable: boolean
  readonly protocolChoices: readonly string[]
  readonly expanded: boolean
  readonly catalogEpoch: number
  readonly keyDraftVersion: number
  readonly clearedKeyDraftVersion: number
  readonly onBumpKeyDraftVersion: (providerId: string) => number
  readonly onBaseUrlDirtyChange: (providerId: string, dirty: boolean) => void
  readonly hasCachedDiscoveryForKey: (cacheKey: string) => boolean
  readonly discovering: boolean
  readonly externalError: string | null
  readonly onClearExternalError: () => void
  readonly onToggleExpand: () => void
  readonly onEnqueueConfigPatch: (
    providerId: string,
    patch: SettingsProviderConfigPatch,
    preEditFields?: {
      readonly baseURL?: string
      readonly api?: string
      readonly allowUnauthenticated?: boolean
    },
  ) => Promise<void>
  readonly onEnqueueModelIntent: (
    providerId: string,
    intent: ProviderModelIntent,
    expectedEndpoint?: { readonly baseURL: string; readonly api: string },
  ) => Promise<void>
  readonly onEnqueueSetApiKey: (
    ref: string,
    value: string,
    providerId: string,
    expectedKeyOrigin?: string | null,
    draftVersion?: number,
  ) => Promise<void>
  readonly onEnqueueUnsetApiKey: (ref: string, providerId: string) => Promise<void>
  readonly onEnqueueRemoveProvider: (providerId: string) => Promise<void>
  readonly onOpenModelPicker: (
    row: SettingsProviderRow,
    opts: {
      readonly triggerDiscovery: boolean
      readonly cacheKey: string
      readonly keyDraftVersion: number
      readonly baseURL?: string
      readonly api?: string
      readonly apiKey?: string
      readonly apiKeyOrigin?: string | null
    },
  ) => void
  readonly onStartDeepSeekSignIn?: () => Promise<void>
  readonly onCancelDeepSeekSignIn?: () => Promise<void>
  readonly onSignOutDeepSeek?: () => Promise<void>
  readonly onSaved?: (label?: string) => void
  readonly onClearSaved?: () => void
  readonly t: ShellTranslate
}

function ProviderRowEditor({
  row,
  allProviders,
  catalogGroups,
  catalogLoaded,
  mergedAccountRow,
  displayName,
  unconfiguredBuiltin,
  dormantDeepSeekClone,
  duplicateOfficialDeepSeek,
  deepSeekAccount,
  writable,
  protocolChoices,
  expanded,
  catalogEpoch,
  keyDraftVersion,
  clearedKeyDraftVersion,
  onBumpKeyDraftVersion,
  onBaseUrlDirtyChange,
  hasCachedDiscoveryForKey,
  discovering,
  externalError,
  onClearExternalError,
  onToggleExpand,
  onEnqueueConfigPatch,
  onEnqueueModelIntent,
  onEnqueueSetApiKey,
  onEnqueueUnsetApiKey,
  onEnqueueRemoveProvider,
  onOpenModelPicker,
  onStartDeepSeekSignIn,
  onCancelDeepSeekSignIn,
  onSignOutDeepSeek,
  onSaved,
  onClearSaved,
  t,
}: ProviderRowEditorProps): ReactNode {
  const keyInputId = useId()
  const baseUrlInputId = useId()
  const protocolSelectId = useId()
  const allowUnauthSwitchId = useId()
  const addModelInputId = useId()

  const isCustomProvider = row.declared === true
  // P2-02: Built-in providers explicitly distinguish "" ("Default / provider protocol") from
  // explicit `api` overrides so UI, discovery probing, and runtime execution never diverge.
  const initialApi = isCustomProvider
    ? (row.api ?? protocolChoices[0] ?? 'openai-completions')
    : (row.api ?? '')
  const [keyDraft, setKeyDraft] = useState('')
  const keyDraftOriginRef = useRef<string | null>(null)
  const localKeyDraftVersionRef = useRef<number>(keyDraftVersion)
  if (keyDraftVersion > localKeyDraftVersionRef.current) {
    localKeyDraftVersionRef.current = keyDraftVersion
  }
  const lastAppliedClearKeyVerRef = useRef<number>(clearedKeyDraftVersion)
  useEffect(() => {
    if (clearedKeyDraftVersion <= lastAppliedClearKeyVerRef.current) return
    lastAppliedClearKeyVerRef.current = clearedKeyDraftVersion
    if (localKeyDraftVersionRef.current <= clearedKeyDraftVersion) {
      setKeyDraft('')
      keyDraftOriginRef.current = null
    }
  }, [clearedKeyDraftVersion])
  const [baseUrlDraft, setBaseUrlDraft] = useState(row.baseURL ?? '')
  const [apiDraft, setApiDraft] = useState(initialApi)
  const [allowUnauthDraft, setAllowUnauthDraft] = useState(Boolean(row.allowUnauthenticated))
  const [newModelDraft, setNewModelDraft] = useState('')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false)
  const [confirmClearModelsOpen, setConfirmClearModelsOpen] = useState(false)
  const [showAllSelectedModels, setShowAllSelectedModels] = useState(false)

  // P2-02: Explicit (latestDraft, pending, committed) refs prevent stale async responses from
  // clobbering newer user edits and prevent A -> B -> A from being falsely deduped against stale props.
  const committedBaseUrlRef = useRef<string>(row.baseURL ?? '')
  const baseUrlEditStartCommittedRef = useRef<string>(row.baseURL ?? '')
  const submittedBaseUrlRef = useRef<string>(row.baseURL ?? '')
  const baseUrlDirtyRef = useRef(false)
  const baseUrlEditSeqRef = useRef(0)
  const pendingBaseUrlWritesRef = useRef(0)
  const skipNextBaseUrlBlurRef = useRef(false)

  const committedApiRef = useRef<string>(initialApi)
  const submittedApiRef = useRef<string>(initialApi)
  const apiEditSeqRef = useRef(0)
  const pendingApiWritesRef = useRef(0)

  const committedAllowUnauthRef = useRef<boolean>(Boolean(row.allowUnauthenticated))
  const allowUnauthEditSeqRef = useRef(0)
  const pendingAllowUnauthWritesRef = useRef(0)

  useEffect(() => {
    const incoming = row.baseURL ?? ''
    committedBaseUrlRef.current = incoming
    if (!baseUrlDirtyRef.current && pendingBaseUrlWritesRef.current === 0) {
      baseUrlEditStartCommittedRef.current = incoming
      submittedBaseUrlRef.current = incoming
      setBaseUrlDraft(incoming)
    }
  }, [row.baseURL])

  useEffect(() => {
    const incomingApi = isCustomProvider
      ? (row.api ?? protocolChoices[0] ?? 'openai-completions')
      : (row.api ?? '')
    committedApiRef.current = incomingApi
    if (pendingApiWritesRef.current === 0) {
      submittedApiRef.current = incomingApi
      setApiDraft(incomingApi)
    }
  }, [isCustomProvider, row.api, protocolChoices])

  useEffect(() => {
    const incomingAllow = Boolean(row.allowUnauthenticated)
    committedAllowUnauthRef.current = incomingAllow
    if (pendingAllowUnauthWritesRef.current === 0) {
      setAllowUnauthDraft(incomingAllow)
    }
  }, [row.allowUnauthenticated])

  useEffect(() => {
    if (!expanded) {
      setConfirmRemoveOpen(false)
      setConfirmClearModelsOpen(false)
      baseUrlDirtyRef.current = false
      onBaseUrlDirtyChange(row.provider, false)
    }
  }, [expanded, onBaseUrlDirtyChange, row.provider])

  useEffect(() => {
    if (row.models.length <= SELECTED_MODELS_PREVIEW_LIMIT) {
      setShowAllSelectedModels(false)
    }
    if (row.models.length === 0) {
      setConfirmClearModelsOpen(false)
    }
  }, [row.models.length])

  useEffect(() => {
    return () => {
      onBaseUrlDirtyChange(row.provider, false)
    }
  }, [onBaseUrlDirtyChange, row.provider])

  const isDeepSeekOfficial = row.provider === 'deepseek-official' || row.settingsNs === 'llm-deepseek'
  const isStandaloneDeepSeekAccount = row.provider === 'deepseek-account'
  const rowEditable = writable && row.editable !== false && !isStandaloneDeepSeekAccount
  const hasCustomEndpoint = !isCustomProvider && hasCustomRelayOrigin(row)
  const draftHasCustomRelay = hasCustomRelayOrigin({
    provider: row.provider,
    baseURL: baseUrlDraft,
    defaultBaseURL: row.defaultBaseURL,
  })
  // P1-01 (Round 4): Effective key ref is derived from the COMMITTED row (not uncommitted URL draft).
  // Key write/clear stays locked whenever PI `deepseek` shares official DeepSeek's credential ref
  // until a third-party relay is committed and isolated onto its own ref (`DEEPSEEK_RELAY_API_KEY`).
  const keyRef = resolveEffectiveProviderKeyRef(row, allProviders, false)
  const storedKeyRef = row.apiKeyEnv || row.derivedKeyRef
  // P1-04: Block activating dormant official DeepSeek clone until user supplies a third-party relay URL.
  const dormantDeepSeekBlocked = dormantDeepSeekClone && !draftHasCustomRelay
  const sharedOfficialDeepSeekKeyLocked =
    dormantDeepSeekBlocked || isSharingOfficialDeepSeekCredential(row, allProviders)

  const supportsProtocol =
    row.settingsNs !== 'llm-deepseek' &&
    (isCustomProvider || row.removable || Boolean(row.api) || hasCustomEndpoint || draftHasCustomRelay)
  // P2-04: Only expose keyless toggle on custom providers, local endpoints, or custom non-official relays.
  const supportsAllowUnauthenticated =
    row.settingsNs === 'llm-pi-ai' &&
    row.settingsPath.length > 0 &&
    (isCustomProvider ||
      Boolean(row.allowUnauthenticated) ||
      hasCustomEndpoint ||
      draftHasCustomRelay ||
      isLocalProviderSlug(row.provider) ||
      isLocalEndpointUrl(baseUrlDraft || row.baseURL || row.defaultBaseURL))
  const supportsDiscovery = row.settingsNs === 'llm-pi-ai'
  // Only show the raw internal provider ID monospace tag on custom-declared providers (`declared: true`);
  // hide raw internal IDs on all built-in providers (such as `google`, `deepseek-official`, etc.).
  const showProviderIdTag =
    isCustomProvider && displayName.toLowerCase() !== row.provider.toLowerCase()
  const isFileStoredKey =
    row.keyConfigured &&
    (!row.keySource || row.keySource === 'file') &&
    keyRef === storedKeyRef
  const isEnvKey = row.keyConfigured && row.keySource === 'env'
  const isDotenvKey =
    row.keyConfigured && (row.keySource === 'project-env' || row.keySource === 'user-env')

  const officialAccountSignedIn = isDeepSeekOfficial && Boolean(deepSeekAccount?.signedIn)
  const isKeylessEnabled = Boolean(row.allowUnauthenticated)
  const activeMissingKey =
    row.active &&
    !isStandaloneDeepSeekAccount &&
    !officialAccountSignedIn &&
    !isKeylessEnabled &&
    !row.keyConfigured &&
    Boolean(
      row.apiKeyEnv ||
        row.settingsNs === 'llm-deepseek' ||
        (row.nativeAuthEnv && row.nativeAuthEnv.length > 0),
    )

  const canQuickEnable =
    !row.active &&
    !dormantDeepSeekClone &&
    !duplicateOfficialDeepSeek &&
    row.keyConfigured &&
    rowEditable &&
    row.settingsNs === 'llm-pi-ai' &&
    row.settingsPath.length > 0

  const isCuratedMode = row.modelSelectionMode === 'curated'
  const officialDeepSeekModels = useMemo(
    () =>
      isDeepSeekOfficial
        ? resolveOfficialDeepSeekModels(
            row,
            catalogGroups,
            mergedAccountRow,
            deepSeekAccount,
            catalogLoaded,
          )
        : null,
    [isDeepSeekOfficial, row, catalogGroups, mergedAccountRow, deepSeekAccount, catalogLoaded],
  )
  const effectiveModelCount = isDeepSeekOfficial
    ? (officialDeepSeekModels?.mergedCount ?? 0)
    : isCuratedMode || row.models.length > 0
      ? row.models.length
      : (row.catalogModelCount ?? 0)

  const currentDiscoveryCacheKey = buildDiscoveryCacheKey(
    row.provider,
    baseUrlDraft.trim() || undefined,
    supportsProtocol && apiDraft.trim() ? apiDraft.trim() : undefined,
    row,
    keyDraft.trim() || undefined,
    keyDraftVersion,
    catalogEpoch,
  )
  const hasCachedDiscovery = hasCachedDiscoveryForKey(currentDiscoveryCacheKey)
  const showSelectModelsButton =
    supportsDiscovery &&
    (hasCachedDiscovery || (row.catalogModelCount ?? 0) > 0 || row.declared === false)

  const runAction = async (name: string, fn: () => Promise<void>): Promise<void> => {
    setBusyAction(name)
    setErrorBanner(null)
    onClearExternalError()
    try {
      await fn()
    } catch (err) {
      onClearSaved?.()
      setErrorBanner(
        `${t('settings.common.errorPrefix')}: ${formatModelMutationError(err, t)}`,
      )
    } finally {
      setBusyAction(current => (current === name ? null : current))
    }
  }

  const handleSaveKey = async (): Promise<void> => {
    const trimmed = keyDraft.trim()
    if (!trimmed || sharedOfficialDeepSeekKeyLocked) return
    const boundOrigin = keyDraftOriginRef.current
    const boundVersion = localKeyDraftVersionRef.current
    await runAction('save-key', async () => {
      await onEnqueueSetApiKey(keyRef, trimmed, row.provider, boundOrigin, boundVersion)
      if (localKeyDraftVersionRef.current === boundVersion) {
        setKeyDraft('')
        keyDraftOriginRef.current = null
        localKeyDraftVersionRef.current = onBumpKeyDraftVersion(row.provider)
      }
      onSaved?.()
    })
  }

  const handleClearKey = async (): Promise<void> => {
    // P1-01 (Round 4): Never allow PI DeepSeek card to clear a credential shared with official DeepSeek.
    if (sharedOfficialDeepSeekKeyLocked) return
    await runAction('clear-key', async () => {
      await onEnqueueUnsetApiKey(keyRef, row.provider)
      setKeyDraft('')
      keyDraftOriginRef.current = null
      localKeyDraftVersionRef.current = onBumpKeyDraftVersion(row.provider)
      onSaved?.()
    })
  }

  const commitBaseUrl = async (rawValue: string): Promise<void> => {
    if (!rowEditable) return
    const trimmed = rawValue.trim()
    // P1-01 (Round 3): Do NOT auto-create/activate a dormant PI DeepSeek entry when the user
    // types an official-origin URL (e.g. `https://api.deepseek.com/v1`); require a third-party relay.
    if (
      dormantDeepSeekClone &&
      trimmed.length > 0 &&
      !hasCustomRelayOrigin({
        provider: row.provider,
        baseURL: trimmed,
        defaultBaseURL: row.defaultBaseURL,
      })
    ) {
      baseUrlEditSeqRef.current += 1
      baseUrlDirtyRef.current = false
      onBaseUrlDirtyChange(row.provider, false)
      submittedBaseUrlRef.current = committedBaseUrlRef.current
      setBaseUrlDraft(committedBaseUrlRef.current)
      onClearSaved?.()
      setErrorBanner(t('settings.models.providers.dormantOfficialUrlBlocked'))
      return
    }
    if (trimmed === submittedBaseUrlRef.current) {
      baseUrlDirtyRef.current = false
      onBaseUrlDirtyChange(row.provider, false)
      return
    }
    const prevCommitted = baseUrlEditStartCommittedRef.current
    const mySeq = ++baseUrlEditSeqRef.current
    submittedBaseUrlRef.current = trimmed
    baseUrlDirtyRef.current = false
    pendingBaseUrlWritesRef.current += 1
    await runAction('save-base-url', async () => {
      try {
        await onEnqueueConfigPatch(row.provider, { baseURL: trimmed }, { baseURL: prevCommitted })
        if (mySeq === baseUrlEditSeqRef.current) {
          committedBaseUrlRef.current = trimmed
          baseUrlEditStartCommittedRef.current = trimmed
        }
        onSaved?.()
      } catch (err) {
        if (mySeq === baseUrlEditSeqRef.current) {
          submittedBaseUrlRef.current = committedBaseUrlRef.current
          baseUrlEditStartCommittedRef.current = committedBaseUrlRef.current
          baseUrlDirtyRef.current = false
          setBaseUrlDraft(committedBaseUrlRef.current)
        }
        throw err
      } finally {
        pendingBaseUrlWritesRef.current = Math.max(0, pendingBaseUrlWritesRef.current - 1)
        if (!baseUrlDirtyRef.current) {
          onBaseUrlDirtyChange(row.provider, false)
        }
      }
    })
  }

  const handleBaseUrlBlur = (event: FocusEvent<HTMLInputElement>): void => {
    if (skipNextBaseUrlBlurRef.current) {
      skipNextBaseUrlBlurRef.current = false
      return
    }
    void commitBaseUrl(event.currentTarget.value)
  }

  const handleBaseUrlKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
    if (nativeEv.isComposing || nativeEv.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      skipNextBaseUrlBlurRef.current = true
      void commitBaseUrl(event.currentTarget.value)
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      skipNextBaseUrlBlurRef.current = true
      baseUrlEditSeqRef.current += 1
      baseUrlDirtyRef.current = false
      onBaseUrlDirtyChange(row.provider, false)
      submittedBaseUrlRef.current = committedBaseUrlRef.current
      setBaseUrlDraft(committedBaseUrlRef.current)
      event.currentTarget.blur()
    }
  }

  const handleProtocolChange = (nextApi: string): void => {
    setApiDraft(nextApi)
    if (!rowEditable || nextApi === submittedApiRef.current) return
    const prevCommitted = committedApiRef.current
    const mySeq = ++apiEditSeqRef.current
    submittedApiRef.current = nextApi
    pendingApiWritesRef.current += 1
    void runAction('save-protocol', async () => {
      try {
        await onEnqueueConfigPatch(row.provider, { api: nextApi }, { api: prevCommitted })
        if (mySeq === apiEditSeqRef.current) {
          committedApiRef.current = nextApi
        }
        onSaved?.()
      } catch (err) {
        if (mySeq === apiEditSeqRef.current) {
          submittedApiRef.current = committedApiRef.current
          setApiDraft(committedApiRef.current)
        }
        throw err
      } finally {
        pendingApiWritesRef.current = Math.max(0, pendingApiWritesRef.current - 1)
      }
    })
  }

  const handleAllowUnauthenticatedChange = (nextAllowed: boolean): void => {
    if (!rowEditable || dormantDeepSeekBlocked) return
    const prevCommitted = committedAllowUnauthRef.current
    setAllowUnauthDraft(nextAllowed)
    const mySeq = ++allowUnauthEditSeqRef.current
    pendingAllowUnauthWritesRef.current += 1
    void runAction('save-allow-unauth', async () => {
      try {
        await onEnqueueConfigPatch(
          row.provider,
          {
            allowUnauthenticated: nextAllowed,
            ...(nextAllowed ? { clearApiKeyEnv: true } : {}),
          },
          { allowUnauthenticated: prevCommitted },
        )
        if (mySeq === allowUnauthEditSeqRef.current) {
          committedAllowUnauthRef.current = nextAllowed
        }
        onSaved?.()
      } catch (err) {
        if (mySeq === allowUnauthEditSeqRef.current) {
          setAllowUnauthDraft(committedAllowUnauthRef.current)
        }
        throw err
      } finally {
        pendingAllowUnauthWritesRef.current = Math.max(0, pendingAllowUnauthWritesRef.current - 1)
      }
    })
  }

  const handleEnableProvider = async (): Promise<void> => {
    if (dormantDeepSeekBlocked) return
    await runAction('enable-provider', async () => {
      await onEnqueueConfigPatch(row.provider, {})
      onSaved?.()
    })
  }

  const handleAddModel = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const id = newModelDraft.trim()
    if (!id || dormantDeepSeekBlocked) return
    setNewModelDraft('')
    await runAction('add-model', async () => {
      await onEnqueueModelIntent(row.provider, {
        kind: 'add',
        model: { id, name: id },
      })
      onSaved?.()
    })
  }

  const handleRemoveModel = async (modelId: string): Promise<void> => {
    await runAction(`remove-model:${modelId}`, async () => {
      await onEnqueueModelIntent(row.provider, { kind: 'remove', modelId })
      onSaved?.()
    })
  }

  const handleClearAllModels = async (): Promise<void> => {
    await runAction('clear-all-models', async () => {
      await onEnqueueModelIntent(row.provider, { kind: 'clearAll' })
      setConfirmClearModelsOpen(false)
      setShowAllSelectedModels(false)
      onSaved?.()
    })
  }

  const handleResetOfficialDeepSeekModels = async (): Promise<void> => {
    const expectedModelsSignature = serializeModelsSignature(row.models)
    await runAction('reset-default-models', async () => {
      await onEnqueueModelIntent(row.provider, {
        kind: 'resetToDefault',
        expectedModelsSignature,
      })
      setConfirmClearModelsOpen(false)
      setShowAllSelectedModels(false)
      onSaved?.()
    })
  }

  const handleRemoveProvider = async (): Promise<void> => {
    await runAction('remove-provider', async () => {
      await onEnqueueRemoveProvider(row.provider)
      setConfirmRemoveOpen(false)
      onSaved?.()
    })
  }

  const handleDeepSeekSignIn = async (): Promise<void> => {
    if (!onStartDeepSeekSignIn) return
    await runAction('deepseek-signin', async () => {
      await onStartDeepSeekSignIn()
    })
  }

  const handleDeepSeekCancel = async (): Promise<void> => {
    if (!onCancelDeepSeekSignIn) return
    await runAction('deepseek-cancel', async () => {
      await onCancelDeepSeekSignIn()
    })
  }

  const handleDeepSeekSignOut = async (): Promise<void> => {
    if (!onSignOutDeepSeek) return
    await runAction('deepseek-signout', async () => {
      await onSignOutDeepSeek()
      onSaved?.()
    })
  }

  const handleCardHeaderClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (row.editable === false || isStandaloneDeepSeekAccount) return
    const target = event.target as { closest?: (selector: string) => unknown } | null
    if (target?.closest?.('button, a, input, select, textarea')) return
    onToggleExpand()
  }

  const endpointDisplay = row.baseURL || row.defaultBaseURL
  const statusTone = isStandaloneDeepSeekAccount || officialAccountSignedIn
    ? 'success'
    : activeMissingKey
      ? 'warn'
      : row.active
        ? 'success'
        : 'neutral'
  const statusLabel = isStandaloneDeepSeekAccount
    ? t('settings.models.providers.accountSignedIn')
    : officialAccountSignedIn
      ? t('settings.models.providers.statusActive')
      : activeMissingKey
        ? t('settings.models.providers.statusNeedsKey')
        : row.active
          ? t('settings.models.providers.statusActive')
          : t('settings.models.providers.statusInactive')

  const keyBadgeLabel = isKeylessEnabled && !row.keyConfigured
    ? t('settings.models.providers.keylessBadge')
    : isEnvKey
      ? t('settings.models.providers.keyEnv')
      : isDotenvKey
        ? t('settings.models.providers.keyDotenv')
        : row.keyConfigured
          ? row.keyMasked
            ? formatCompactMaskedKey(row.keyMasked)
            : t('settings.models.providers.keyStored')
          : t('settings.models.providers.keyMissing')

  // Suppress redundant "Key not set" badge when header already shows "Key needed" or account is signed in.
  const showKeyBadge =
    !isStandaloneDeepSeekAccount &&
    !unconfiguredBuiltin &&
    !(activeMissingKey && !row.keyConfigured && !isKeylessEnabled) &&
    !(officialAccountSignedIn && !row.keyConfigured)

  const keyDescription = isEnvKey
    ? t('settings.models.providers.apiKeyRefEnvHint', { ref: keyRef })
    : isDotenvKey
      ? t('settings.models.providers.apiKeyRefDotenvHint', { ref: keyRef })
      : t('settings.models.providers.apiKeyRef', { ref: keyRef })

  const addModelPlaceholder =
    row.provider === 'deepseek-official' || row.provider === 'deepseek'
      ? t('settings.models.providers.addModelPlaceholderDeepSeek')
      : t('settings.models.providers.addModelPlaceholder')

  const visibleSelectedModels =
    showAllSelectedModels || row.models.length <= SELECTED_MODELS_PREVIEW_LIMIT
      ? row.models
      : row.models.slice(0, SELECTED_MODELS_PREVIEW_LIMIT)
  const hasOverflowSelectedModels = row.models.length > SELECTED_MODELS_PREVIEW_LIMIT
  const showDuplicateBanner = duplicateOfficialDeepSeek

  const accountLabel =
    deepSeekAccount?.profileName || deepSeekAccount?.profileContact || null

  const removeButtonLabel = isCustomProvider
    ? t('settings.models.providers.deleteCustom')
    : t('settings.models.providers.removeCustom')
  const removeConfirmPrompt = isCustomProvider
    ? t('settings.models.providers.deleteCustomConfirmPrompt')
    : t('settings.models.providers.removeConfirmPrompt')
  const removeConfirmYes = isCustomProvider
    ? t('settings.models.providers.deleteCustomConfirmYes')
    : t('settings.models.providers.removeConfirmYes')

  const combinedCardError = errorBanner ?? externalError

  return (
    <div
      className={expanded ? `${css.compactCard} ${css.compactCardExpanded}` : css.compactCard}
      data-apsis-provider-row={row.provider}
      data-provider-expanded={expanded ? 'true' : 'false'}
    >
      <div
        className={
          row.editable !== false && !isStandaloneDeepSeekAccount
            ? `${css.compactCardHead} ${css.compactCardHeadInteractive}`
            : css.compactCardHead
        }
        onClick={handleCardHeaderClick}
      >
        <div className={css.compactCardTitleGroup}>
          <span className={css.compactCardTitle} title={displayName}>
            {displayName}
          </span>
          {!unconfiguredBuiltin && (
            <SettingsBadge tone={statusTone} dot>
              {statusLabel}
            </SettingsBadge>
          )}
          {showDuplicateBanner && (
            <SettingsBadge tone="warn" data-testid={`provider-duplicate-badge-${row.provider}`}>
              {t('settings.models.providers.duplicateBadge')}
            </SettingsBadge>
          )}
        </div>

        <div className={css.itemActions}>
          {canQuickEnable && (
            <SettingsButton
              size="sm"
              variant="primary"
              disabled={busyAction !== null}
              data-testid={`provider-enable-${row.provider}`}
              onClick={() => {
                void handleEnableProvider()
              }}
            >
              {busyAction === 'enable-provider'
                ? t('settings.models.providers.enabling')
                : t('settings.models.providers.enable')}
            </SettingsButton>
          )}
          {isStandaloneDeepSeekAccount ? (
            <SettingsBadge tone="neutral">
              {t('settings.models.providers.accountAuth')}
            </SettingsBadge>
          ) : row.editable === false ? (
            <SettingsBadge tone="neutral">{t('settings.common.readOnly')}</SettingsBadge>
          ) : (
            <SettingsButton
              size="sm"
              variant="default"
              data-testid={`provider-expand-${row.provider}`}
              onClick={onToggleExpand}
            >
              {expanded
                ? t('settings.models.providers.collapse')
                : t('settings.models.providers.expand')}
            </SettingsButton>
          )}
        </div>
      </div>

      {!unconfiguredBuiltin && (
        <div className={css.compactCardMeta}>
          {officialAccountSignedIn && (
            <SettingsBadge tone="success">
              {accountLabel
                ? t('settings.models.providers.accountSignedInAs', { account: accountLabel })
                : t('settings.models.providers.accountSignedIn')}
            </SettingsBadge>
          )}
          {showKeyBadge && (
            <SettingsBadge
              tone="neutral"
              title={row.keyConfigured ? keyRef : undefined}
            >
              {keyBadgeLabel}
            </SettingsBadge>
          )}
          <SettingsBadge tone="neutral">
            {t('settings.models.providers.modelsCount', { count: effectiveModelCount })}
          </SettingsBadge>
          {isCustomProvider && (
            <SettingsBadge tone="neutral">
              {t('settings.models.providers.customBadge')}
            </SettingsBadge>
          )}
          {hasCustomEndpoint && (
            <SettingsBadge tone="neutral">
              {t('settings.models.providers.customEndpointBadge')}
            </SettingsBadge>
          )}
          {expanded && showProviderIdTag && (
            <span className={css.inlineCode} data-testid={`provider-id-tag-${row.provider}`}>
              {row.provider}
            </span>
          )}
        </div>
      )}

      {expanded && endpointDisplay && (
        <span className={css.compactCardSub} title={endpointDisplay}>
          {endpointDisplay}
        </span>
      )}

      {showDuplicateBanner && (
        <SettingsBanner
          tone="warn"
          data-testid={`provider-duplicate-banner-${row.provider}`}
          action={
            row.removable && rowEditable ? (
              <SettingsButton
                size="sm"
                variant="default"
                disabled={busyAction !== null}
                data-testid={`provider-remove-duplicate-${row.provider}`}
                onClick={() => {
                  void handleRemoveProvider()
                }}
              >
                {t('settings.models.providers.removeDuplicate')}
              </SettingsButton>
            ) : undefined
          }
        >
          {t('settings.models.providers.duplicateNotice')}
        </SettingsBanner>
      )}

      {row.error && <SettingsBanner tone="warn">{row.error}</SettingsBanner>}

      {!expanded && combinedCardError && (
        <SettingsBanner tone="danger" data-testid={`provider-error-${row.provider}`}>
          {combinedCardError}
        </SettingsBanner>
      )}

      {expanded && row.editable !== false && !isStandaloneDeepSeekAccount && (
        <div className={css.itemEditor} data-testid={`provider-editor-${row.provider}`}>
          {combinedCardError && (
            <SettingsBanner tone="danger" data-testid={`provider-error-${row.provider}`}>
              {combinedCardError}
            </SettingsBanner>
          )}

          {dormantDeepSeekClone && (
            <SettingsBanner tone="info" data-testid={`provider-dormant-hint-${row.provider}`}>
              {t('settings.models.providers.dormantDuplicateHint')}
            </SettingsBanner>
          )}

          {/* DeepSeek Account one-click OAuth inside Official DeepSeek card */}
          {isDeepSeekOfficial && deepSeekAccount && (deepSeekAccount.available || deepSeekAccount.signedIn) && (
            <div className={modelsCss.accountBox} data-testid="deepseek-account-section">
              <div className={modelsCss.accountRow}>
                <div className={modelsCss.accountMeta}>
                  <span className={modelsCss.accountTitle}>
                    {t('settings.models.providers.accountSectionLabel')}
                  </span>
                  <span className={modelsCss.accountSub}>
                    {deepSeekAccount.signedIn
                      ? accountLabel
                        ? t('settings.models.providers.accountSignedInAs', {
                            account: accountLabel,
                          })
                        : t('settings.models.providers.accountSignedIn')
                      : deepSeekAccount.phase === 'waiting'
                        ? t('settings.models.providers.accountSigningIn')
                        : t('settings.models.providers.accountSectionDesc')}
                  </span>
                </div>

                <div className={modelsCss.accountActions}>
                  {deepSeekAccount.signedIn ? (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={busyAction !== null}
                      data-testid="deepseek-account-signout-btn"
                      onClick={() => {
                        void handleDeepSeekSignOut()
                      }}
                    >
                      {t('settings.models.providers.accountSignOut')}
                    </SettingsButton>
                  ) : deepSeekAccount.phase === 'waiting' ? (
                    <>
                      {deepSeekAccount.authorizeUrl && (
                        <a
                          className={modelsCss.accountLink}
                          href={deepSeekAccount.authorizeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('settings.models.providers.accountOpenBrowser')}
                        </a>
                      )}
                      <SettingsButton
                        size="sm"
                        variant="ghost"
                        disabled={busyAction !== null}
                        data-testid="deepseek-account-cancel-btn"
                        onClick={() => {
                          void handleDeepSeekCancel()
                        }}
                      >
                        {t('settings.common.cancel')}
                      </SettingsButton>
                    </>
                  ) : (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={busyAction !== null}
                      data-testid="deepseek-account-signin-btn"
                      onClick={() => {
                        void handleDeepSeekSignIn()
                      }}
                    >
                      {t('settings.models.providers.accountSignIn')}
                    </SettingsButton>
                  )}
                </div>
              </div>

              {deepSeekAccount.phase === 'failed' && (
                <SettingsBanner tone="danger">
                  {t('settings.models.providers.accountSignInFailed')}
                </SettingsBanner>
              )}
              {deepSeekAccount.phase === 'expired' && (
                <SettingsBanner tone="warn">
                  {t('settings.models.providers.accountSignInExpired')}
                </SettingsBanner>
              )}
            </div>
          )}

          {/* API Key row */}
          <SettingsRow
            label={t('settings.models.providers.apiKey')}
            description={keyDescription}
            htmlFor={keyInputId}
            stacked
            control={
              <div className={css.inlineActionRow}>
                <SettingsInput
                  id={keyInputId}
                  type="password"
                  autoComplete="off"
                  mono
                  className={css.inlineGrow}
                  data-testid={`provider-key-input-${row.provider}`}
                  value={keyDraft}
                  disabled={
                    !row.keyWritable ||
                    sharedOfficialDeepSeekKeyLocked ||
                    busyAction === 'save-key' ||
                    busyAction === 'clear-key'
                  }
                  placeholder={t('settings.models.providers.apiKeyPlaceholder')}
                  onChange={e => {
                    const nextVal = e.target.value
                    setKeyDraft(nextVal)
                    // P1-02 (Round 4/5): Bind draft API key to the exact endpoint origin currently
                    // displayed in the Base URL field (empty draft => official defaultBaseURL,
                    // never falling back to a previous custom relay `row.baseURL` being cleared).
                    keyDraftOriginRef.current = nextVal.trim()
                      ? normalizeUrlOrigin(baseUrlDraft.trim() || row.defaultBaseURL)
                      : null
                    localKeyDraftVersionRef.current = onBumpKeyDraftVersion(row.provider)
                  }}
                />
                <SettingsButton
                  size="sm"
                  variant="default"
                  data-testid={`provider-save-key-${row.provider}`}
                  disabled={
                    !row.keyWritable ||
                    sharedOfficialDeepSeekKeyLocked ||
                    !keyDraft.trim() ||
                    busyAction === 'save-key'
                  }
                  onClick={() => {
                    void handleSaveKey()
                  }}
                >
                  {busyAction === 'save-key'
                    ? t('settings.common.saving')
                    : t('settings.models.providers.saveKey')}
                </SettingsButton>
                {isFileStoredKey && (
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={
                      !row.keyWritable ||
                      sharedOfficialDeepSeekKeyLocked ||
                      busyAction === 'clear-key'
                    }
                    data-testid={`provider-clear-key-${row.provider}`}
                    onClick={() => {
                      void handleClearKey()
                    }}
                  >
                    {t('settings.models.providers.clearKey')}
                  </SettingsButton>
                )}
              </div>
            }
          />

          {/* Base URL (auto-save on blur/Enter) & Protocol (auto-save on change) */}
          <div className={css.fieldGrid}>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={baseUrlInputId}>
                {t('settings.models.providers.baseUrl')}
              </label>
              <SettingsInput
                id={baseUrlInputId}
                type="url"
                mono
                value={baseUrlDraft}
                disabled={!rowEditable}
                data-testid={`provider-baseurl-${row.provider}`}
                placeholder={
                  row.defaultBaseURL || t('settings.models.providers.baseUrlPlaceholder')
                }
                onChange={e => {
                  if (!baseUrlDirtyRef.current) {
                    baseUrlEditStartCommittedRef.current = committedBaseUrlRef.current
                  }
                  baseUrlEditSeqRef.current += 1
                  baseUrlDirtyRef.current = true
                  onBaseUrlDirtyChange(row.provider, true)
                  setBaseUrlDraft(e.target.value)
                }}
                onBlur={handleBaseUrlBlur}
                onKeyDown={handleBaseUrlKeyDown}
              />
            </div>

            {supportsProtocol && (
              <div className={css.fieldCell}>
                <label className={css.fieldCellLabel} htmlFor={protocolSelectId}>
                  {t('settings.models.providers.protocol')}
                </label>
                <SettingsSelect
                  id={protocolSelectId}
                  mono
                  value={apiDraft}
                  disabled={!rowEditable}
                  data-testid={`provider-protocol-${row.provider}`}
                  onChange={e => handleProtocolChange(e.target.value)}
                >
                  {!isCustomProvider && (
                    <option value="">{t('settings.models.providers.protocolDefault')}</option>
                  )}
                  {protocolChoices.map(choice => (
                    <option key={choice} value={choice}>
                      {choice}
                    </option>
                  ))}
                  {apiDraft.length > 0 && !protocolChoices.includes(apiDraft) && (
                    <option value={apiDraft}>{apiDraft}</option>
                  )}
                </SettingsSelect>
              </div>
            )}
          </div>

          {/* Allow keyless local endpoint toggle (only on custom, local, or custom-relay endpoints) */}
          {supportsAllowUnauthenticated && (
            <SettingsRow
              label={t('settings.models.providers.allowUnauthenticated')}
              helpTip={t('settings.models.providers.allowUnauthenticatedHint')}
              htmlFor={allowUnauthSwitchId}
              control={
                <SettingsToggle
                  id={allowUnauthSwitchId}
                  checked={allowUnauthDraft}
                  disabled={!rowEditable || dormantDeepSeekBlocked}
                  ariaLabel={t('settings.models.providers.allowUnauthenticated')}
                  data-testid={`provider-allow-unauth-${row.provider}`}
                  onChange={handleAllowUnauthenticatedChange}
                />
              }
            />
          )}

          {/* Action bar: Discover / Select models + inline two-step remove/delete */}
          {(supportsDiscovery || row.removable) && (
            <div className={css.inlineActionRow}>
              {supportsDiscovery && (
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={discovering || dormantDeepSeekBlocked}
                  data-testid={`provider-discover-${row.provider}`}
                  onClick={() => {
                    onOpenModelPicker(row, {
                      triggerDiscovery: true,
                      cacheKey: currentDiscoveryCacheKey,
                      keyDraftVersion: localKeyDraftVersionRef.current,
                      ...(baseUrlDraft.trim() ? { baseURL: baseUrlDraft.trim() } : {}),
                      ...(supportsProtocol && apiDraft.trim() ? { api: apiDraft.trim() } : {}),
                      ...(keyDraft.trim()
                        ? { apiKey: keyDraft.trim(), apiKeyOrigin: keyDraftOriginRef.current }
                        : {}),
                    })
                  }}
                >
                  {discovering
                    ? t('settings.models.providers.discovering')
                    : t('settings.models.providers.discover')}
                </SettingsButton>
              )}

              {showSelectModelsButton && (
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={dormantDeepSeekBlocked}
                  data-testid={`provider-select-models-${row.provider}`}
                  onClick={() => {
                    onOpenModelPicker(row, {
                      triggerDiscovery: !hasCachedDiscovery,
                      cacheKey: currentDiscoveryCacheKey,
                      keyDraftVersion: localKeyDraftVersionRef.current,
                      ...(baseUrlDraft.trim() ? { baseURL: baseUrlDraft.trim() } : {}),
                      ...(supportsProtocol && apiDraft.trim() ? { api: apiDraft.trim() } : {}),
                      ...(keyDraft.trim()
                        ? { apiKey: keyDraft.trim(), apiKeyOrigin: keyDraftOriginRef.current }
                        : {}),
                    })
                  }}
                >
                  {t('settings.models.providers.selectModels')}
                </SettingsButton>
              )}

              {row.removable && !confirmRemoveOpen && (
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={!rowEditable || busyAction !== null}
                  data-testid={`provider-remove-${row.provider}`}
                  onClick={() => setConfirmRemoveOpen(true)}
                >
                  {removeButtonLabel}
                </SettingsButton>
              )}

              {row.removable && confirmRemoveOpen && (
                <div
                  className={modelsCss.inlineConfirm}
                  data-testid={`provider-remove-confirm-bar-${row.provider}`}
                >
                  <span className={modelsCss.inlineConfirmText}>{removeConfirmPrompt}</span>
                  <SettingsButton
                    size="sm"
                    variant="danger"
                    className={modelsCss.inlineConfirmDangerBtn}
                    disabled={!rowEditable || busyAction === 'remove-provider'}
                    data-testid={`provider-remove-confirm-${row.provider}`}
                    onClick={() => {
                      void handleRemoveProvider()
                    }}
                  >
                    {removeConfirmYes}
                  </SettingsButton>
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={busyAction === 'remove-provider'}
                    data-testid={`provider-remove-cancel-${row.provider}`}
                    onClick={() => setConfirmRemoveOpen(false)}
                  >
                    {t('settings.common.cancel')}
                  </SettingsButton>
                </div>
              )}
            </div>
          )}

          {isDeepSeekOfficial ? (
            <>
              <span className={css.itemSub} data-testid="deepseek-official-sync-note">
                {t('settings.models.providers.officialDeepSeekAutoSync')}
              </span>

              {row.hasUserModelsOverride && (
                <SettingsBanner
                  tone={row.models.length === 0 ? 'warn' : 'info'}
                  data-testid="deepseek-override-banner"
                  action={
                    rowEditable ? (
                      <SettingsButton
                        size="sm"
                        variant="default"
                        disabled={busyAction !== null}
                        data-testid="deepseek-reset-default-models-btn"
                        onClick={() => {
                          void handleResetOfficialDeepSeekModels()
                        }}
                      >
                        {busyAction === 'reset-default-models'
                          ? t('settings.common.saving')
                          : t('settings.models.providers.restoreOfficialModels')}
                      </SettingsButton>
                    ) : undefined
                  }
                >
                  {row.models.length === 0
                    ? t('settings.models.providers.officialDeepSeekEmptyOverrideNotice')
                    : t('settings.models.providers.officialDeepSeekCustomOverrideNotice')}
                </SettingsBanner>
              )}

              {/* Read-only synced official models when not overridden, or read-only account models alongside custom API Key overrides */}
              {!row.hasUserModelsOverride &&
                officialDeepSeekModels &&
                officialDeepSeekModels.syncedModels.length > 0 && (
                  <div
                    className={modelsCss.selectedModelsBox}
                    data-testid="deepseek-official-synced-models"
                  >
                    <div className={modelsCss.selectedModelsHead}>
                      <span className={modelsCss.selectedModelsTitle}>
                        {t('settings.models.providers.officialDeepSeekSyncedHeading', {
                          count: officialDeepSeekModels.syncedModels.length,
                        })}
                      </span>
                    </div>
                    <div className={css.chipList}>
                      {officialDeepSeekModels.syncedModels.map(model => (
                        <span
                          key={model.id}
                          className={css.chip}
                          data-synced-model={model.id}
                        >
                          <span>{model.id}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

              {row.hasUserModelsOverride &&
                officialDeepSeekModels &&
                officialDeepSeekModels.accountModels.length > 0 && (
                  <div
                    className={modelsCss.selectedModelsBox}
                    data-testid="deepseek-account-synced-models"
                  >
                    <div className={modelsCss.selectedModelsHead}>
                      <span className={modelsCss.selectedModelsTitle}>
                        {t('settings.models.providers.officialDeepSeekAccountSyncedHeading', {
                          count: officialDeepSeekModels.accountModels.length,
                        })}
                      </span>
                    </div>
                    <div className={css.chipList}>
                      {officialDeepSeekModels.accountModels.map(model => (
                        <span
                          key={model.id}
                          className={css.chip}
                          data-synced-model={model.id}
                        >
                          <span>{model.id}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

              {/* Editable custom override chips ONLY when user has explicitly overridden `models` */}
              {row.hasUserModelsOverride && row.models.length > 0 && (
                <div
                  className={modelsCss.selectedModelsBox}
                  data-testid={`provider-selected-models-${row.provider}`}
                >
                  <div className={modelsCss.selectedModelsHead}>
                    <span className={modelsCss.selectedModelsTitle}>
                      {t('settings.models.providers.officialDeepSeekCustomModelsHeading', {
                        count: row.models.length,
                      })}
                    </span>
                    {hasOverflowSelectedModels && (
                      <div className={modelsCss.selectedModelsActions}>
                        <SettingsButton
                          size="sm"
                          variant="default"
                          data-testid={`provider-models-expand-${row.provider}`}
                          onClick={() => setShowAllSelectedModels(prev => !prev)}
                        >
                          {showAllSelectedModels
                            ? t('settings.models.providers.showFewerModels')
                            : t('settings.models.providers.showAllModels', {
                                count: row.models.length,
                              })}
                        </SettingsButton>
                      </div>
                    )}
                  </div>
                  <div
                    className={
                      showAllSelectedModels ? modelsCss.selectedModelsScroll : undefined
                    }
                  >
                    <div className={css.chipList}>
                      {visibleSelectedModels.map(model => (
                        <span
                          key={model.id}
                          className={css.chip}
                          data-selected-model={model.id}
                        >
                          <span>{model.id}</span>
                          {rowEditable && (
                            <button
                              type="button"
                              className={css.chipRemove}
                              disabled={
                                busyAction === 'reset-default-models' ||
                                busyAction === `remove-model:${model.id}`
                              }
                              aria-label={t('settings.common.remove')}
                              onClick={() => {
                                void handleRemoveModel(model.id)
                              }}
                            >
                              ×
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Low-key optional manual override input at bottom */}
              <div className={modelsCss.selectedModelsBox}>
                <span className={css.itemSub} data-testid="deepseek-manual-override-hint">
                  {t('settings.models.providers.officialDeepSeekManualHint')}
                </span>
                <form
                  className={css.inlineActionRow}
                  onSubmit={e => {
                    void handleAddModel(e)
                  }}
                >
                  <SettingsInput
                    id={addModelInputId}
                    mono
                    className={css.inlineGrow}
                    value={newModelDraft}
                    disabled={!rowEditable || busyAction === 'reset-default-models'}
                    placeholder={addModelPlaceholder}
                    aria-label={t('settings.models.providers.addModel')}
                    data-testid={`provider-add-model-input-${row.provider}`}
                    onChange={e => setNewModelDraft(e.target.value)}
                  />
                  <SettingsButton
                    size="sm"
                    variant="default"
                    type="submit"
                    disabled={
                      !rowEditable ||
                      busyAction === 'reset-default-models' ||
                      !newModelDraft.trim()
                    }
                    data-testid={`provider-add-model-btn-${row.provider}`}
                  >
                    {t('settings.models.providers.addModel')}
                  </SettingsButton>
                </form>
              </div>
            </>
          ) : (
            <>
              {/* Manual model ID add */}
              <form
                className={css.inlineActionRow}
                onSubmit={e => {
                  void handleAddModel(e)
                }}
              >
                <SettingsInput
                  id={addModelInputId}
                  mono
                  className={css.inlineGrow}
                  value={newModelDraft}
                  disabled={!rowEditable || dormantDeepSeekBlocked}
                  placeholder={addModelPlaceholder}
                  aria-label={t('settings.models.providers.addModel')}
                  data-testid={`provider-add-model-input-${row.provider}`}
                  onChange={e => setNewModelDraft(e.target.value)}
                />
                <SettingsButton
                  size="sm"
                  variant="default"
                  type="submit"
                  disabled={!rowEditable || dormantDeepSeekBlocked || !newModelDraft.trim()}
                  data-testid={`provider-add-model-btn-${row.provider}`}
                >
                  {t('settings.models.providers.addModel')}
                </SettingsButton>
              </form>

              {/* Selected models list with overflow collapse + two-step clear all */}
              {row.models.length > 0 ? (
                <div
                  className={modelsCss.selectedModelsBox}
                  data-testid={`provider-selected-models-${row.provider}`}
                >
                  <div className={modelsCss.selectedModelsHead}>
                    <span className={modelsCss.selectedModelsTitle}>
                      {t('settings.models.providers.selectedModelsHeading', {
                        count: row.models.length,
                      })}
                    </span>
                    <div className={modelsCss.selectedModelsActions}>
                      {hasOverflowSelectedModels && (
                        <SettingsButton
                          size="sm"
                          variant="default"
                          data-testid={`provider-models-expand-${row.provider}`}
                          onClick={() => setShowAllSelectedModels(prev => !prev)}
                        >
                          {showAllSelectedModels
                            ? t('settings.models.providers.showFewerModels')
                            : t('settings.models.providers.showAllModels', {
                                count: row.models.length,
                              })}
                        </SettingsButton>
                      )}
                      {rowEditable && !confirmClearModelsOpen && (
                        <SettingsButton
                          size="sm"
                          variant="default"
                          data-testid={`provider-clear-models-${row.provider}`}
                          onClick={() => setConfirmClearModelsOpen(true)}
                        >
                          {t('settings.models.providers.clearAllModels')}
                        </SettingsButton>
                      )}
                      {rowEditable && confirmClearModelsOpen && (
                        <div
                          className={modelsCss.inlineConfirm}
                          data-testid={`provider-clear-models-confirm-bar-${row.provider}`}
                        >
                          <span className={modelsCss.inlineConfirmText}>
                            {t('settings.models.providers.clearAllConfirmPrompt', {
                              count: row.models.length,
                            })}
                          </span>
                          <SettingsButton
                            size="sm"
                            variant="danger"
                            className={modelsCss.inlineConfirmDangerBtn}
                            disabled={busyAction === 'clear-all-models'}
                            data-testid={`provider-clear-models-confirm-${row.provider}`}
                            onClick={() => {
                              void handleClearAllModels()
                            }}
                          >
                            {t('settings.models.providers.clearAllConfirmYes')}
                          </SettingsButton>
                          <SettingsButton
                            size="sm"
                            variant="ghost"
                            disabled={busyAction === 'clear-all-models'}
                            onClick={() => setConfirmClearModelsOpen(false)}
                          >
                            {t('settings.common.cancel')}
                          </SettingsButton>
                        </div>
                      )}
                    </div>
                  </div>

                  <div
                    className={
                      showAllSelectedModels ? modelsCss.selectedModelsScroll : undefined
                    }
                  >
                    <div className={css.chipList}>
                      {visibleSelectedModels.map(model => (
                        <span
                          key={model.id}
                          className={css.chip}
                          data-selected-model={model.id}
                        >
                          <span>{model.id}</span>
                          {rowEditable && (
                            <button
                              type="button"
                              className={css.chipRemove}
                              aria-label={t('settings.common.remove')}
                              onClick={() => {
                                void handleRemoveModel(model.id)
                              }}
                            >
                              ×
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <span className={css.itemSub}>
                  {isCuratedMode
                    ? t('settings.models.providers.curatedEmptyHint')
                    : (row.catalogModelCount ?? 0) > 0
                      ? t('settings.models.providers.catalogInheritedHint', {
                          count: row.catalogModelCount ?? 0,
                        })
                      : supportsDiscovery
                        ? t('settings.models.providers.noModels')
                        : t('settings.models.providers.noModelsManualOnly')}
                </span>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

interface AuxiliarySlotSelectProps {
  readonly id: string
  readonly slot: ApsisModelSlotViewLike
  readonly groups: readonly SettingsModelCatalogGroup[]
  readonly providers: readonly SettingsProviderRow[]
  readonly writable: boolean
  readonly disabled: boolean
  readonly onChange: (route: { readonly provider: string; readonly model: string }) => void
  readonly t: ShellTranslate
}

function AuxiliarySlotSelect({
  id,
  slot,
  groups,
  providers,
  writable,
  disabled,
  onChange,
  t,
}: AuxiliarySlotSelectProps): ReactNode {
  const currentVal = slot.configured
    ? encodeRouteValue(slot.configured.provider, slot.configured.model)
    : ''

  const hasCurrentInGroups = useMemo(() => {
    if (!currentVal) return true
    for (const g of groups) {
      if (g.models.some(m => encodeRouteValue(g.id, m.id) === currentVal)) {
        return true
      }
    }
    return false
  }, [currentVal, groups])

  return (
    <SettingsSelect
      id={id}
      className={modelsCss.modelSlotSelect}
      value={currentVal}
      disabled={!writable || disabled}
      data-testid={`aux-slot-${slot.slotId}`}
      onChange={e => onChange(decodeRouteValue(e.target.value))}
    >
      <option value="">{t('settings.common.followDefault')}</option>
      {!hasCurrentInGroups && slot.configured && (
        <option value={currentVal}>
          {t('settings.models.slots.unavailableOption', {
            provider: formatCatalogGroupLabel(
              { id: slot.configured.provider, name: slot.configured.provider },
              providers,
              t,
              groups,
            ),
            model: slot.configured.model,
          })}
        </option>
      )}
      {groups.map(group => (
        <optgroup key={group.id} label={formatCatalogGroupLabel(group, providers, t, groups)}>
          {group.models.map(model => {
            const val = encodeRouteValue(group.id, model.id)
            return (
              <option key={val} value={val}>
                {model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id}
              </option>
            )
          })}
        </optgroup>
      ))}
    </SettingsSelect>
  )
}

interface ActivePickerState {
  readonly providerId: string
  readonly cacheKey: string
  readonly loading: boolean
  readonly error: string | null
  /** Committed provider endpoint & protocol snapshot when picker opened/discovered (P2-05). */
  readonly expectedBaseURL: string
  readonly expectedApi: string
  /** Parent-scoped monotonic draft key version used for this picker session (P2-06). */
  readonly keyDraftVersion: number
  /** Endpoint origin bound to `lastOpts.apiKey` so cross-origin rediscover never leaks it (P1-02). */
  readonly lastKeyOrigin: string | null
  readonly lastOpts: {
    readonly baseURL?: string
    readonly api?: string
    readonly apiKey?: string
  }
}

export function ModelsSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.models.state)
  const memoryState = useSettingsObservable(adapter.memory.state)
  const selfCognitionModel = memoryState.formValues.selfCognitionModel

  const [expandedProvider, setExpandedProvider] = useState<{
    readonly providerId: string
    readonly section: 'configured' | 'builtin'
  } | null>(null)
  const expandedProviderId = expandedProvider?.providerId ?? null
  const [providerQuery, setProviderQuery] = useState('')
  const [builtinsOpenOverride, setBuiltinsOpenOverride] = useState<boolean | null>(null)
  const [addFormOpen, setAddFormOpen] = useState(false)
  const [newProviderId, setNewProviderId] = useState('')
  const [newBaseUrl, setNewBaseUrl] = useState('')
  const [newProtocol, setNewProtocol] = useState(
    state.protocolChoices[0] ?? 'openai-completions',
  )
  const [newAllowUnauth, setNewAllowUnauth] = useState(false)
  const [addingProvider, setAddingProvider] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const [catalogRefreshError, setCatalogRefreshError] = useState<string | null>(null)
  const [catalogEpoch, setCatalogEpoch] = useState(0)

  const [defaultModelSaving, setDefaultModelSaving] = useState(false)
  const [defaultModelError, setDefaultModelError] = useState<string | null>(null)
  const [slotSaving, setSlotSaving] = useState<'auxiliary' | 'self-cognition' | null>(null)
  const [slotError, setSlotError] = useState<string | null>(null)

  const [discoveredCandidatesByKey, setDiscoveredCandidatesByKey] = useState<
    Readonly<Record<string, readonly SettingsDiscoveredModel[]>>
  >({})
  const discoveredCandidatesByKeyRef = useRef<
    Readonly<Record<string, readonly SettingsDiscoveredModel[]>>
  >({})
  discoveredCandidatesByKeyRef.current = discoveredCandidatesByKey
  const [activePicker, setActivePicker] = useState<ActivePickerState | null>(null)
  const [providerErrorsById, setProviderErrorsById] = useState<Readonly<Record<string, string>>>({})
  const pickerDiscoverySeqRef = useRef(0)
  // P2-06: Parent-scoped monotonic draft key versions share the exact same lifecycle as the
  // discovery cache, preventing collisions across Re-discover or search-filter remounts.
  const nextKeyDraftVersionRef = useRef(0)
  const keyDraftVersionByProviderRef = useRef<Record<string, number>>({})
  const [keyDraftVersionByProvider, setKeyDraftVersionByProvider] = useState<
    Readonly<Record<string, number>>
  >({})
  const [clearedKeyDraftVersionByProvider, setClearedKeyDraftVersionByProvider] = useState<
    Readonly<Record<string, number>>
  >({})
  const bumpKeyDraftVersion = useCallback((providerId: string): number => {
    const nextVer = ++nextKeyDraftVersionRef.current
    keyDraftVersionByProviderRef.current = {
      ...keyDraftVersionByProviderRef.current,
      [providerId]: nextVer,
    }
    setKeyDraftVersionByProvider(keyDraftVersionByProviderRef.current)
    return nextVer
  }, [])
  const invalidateProviderKeyDraft = useCallback((providerId: string, version: number): void => {
    if (version <= 0) return
    setClearedKeyDraftVersionByProvider(prev => {
      if ((prev[providerId] ?? 0) >= version) return prev
      return { ...prev, [providerId]: version }
    })
  }, [])
  // P2-07: Track providers with uncommitted dirty Base URL drafts so external updates arriving
  // before blur never advance the baseline and silently overwrite the other window's edit.
  const dirtyBaseUrlProvidersRef = useRef<Set<string>>(new Set())
  const handleBaseUrlDirtyChange = useCallback((providerId: string, dirty: boolean): void => {
    if (dirty) {
      dirtyBaseUrlProvidersRef.current.add(providerId)
    } else {
      dirtyBaseUrlProvidersRef.current.delete(providerId)
    }
  }, [])
  const lastConnectionGenRef = useRef<number | undefined>(state.connectionGeneration)

  // P1-03: Namespace-scoped serialized FIFO write queue (`settingsNs`) + mutation-response
  // revision tracking + intent-based model updates so cross-provider writes never collide
  // and concurrent external window updates are merged rather than silently overwritten.
  const writeQueuesByNsRef = useRef<Map<string, Promise<void>>>(new Map())
  const pendingWritesByNsRef = useRef<Map<string, number>>(new Map())
  const nsBaselineRevisionRef = useRef<Map<string, number | undefined>>(new Map())
  const syntheticModelsByProviderRef = useRef<Map<string, readonly SettingsProviderModelEntry[]>>(
    new Map(),
  )
  const [optimisticModelsByProvider, setOptimisticModelsByProvider] = useState<
    Readonly<Record<string, readonly SettingsProviderModelEntry[]>>
  >({})

  const defaultModelSelectId = useId()
  const auxiliarySelectId = useId()
  const selfModelSelectId = useId()
  const providerSearchId = useId()
  const newProviderIdInputId = useId()
  const newBaseUrlInputId = useId()
  const newProtocolSelectId = useId()
  const newAllowUnauthId = useId()

  const retriedEmptyRemoteRef = useRef(false)
  useEffect(() => {
    if (state.status === 'idle') {
      void adapter.models.load()
      return
    }
    if (
      state.status === 'ready' &&
      !state.writable &&
      state.providers.length === 0 &&
      !retriedEmptyRemoteRef.current
    ) {
      retriedEmptyRemoteRef.current = true
      void adapter.models.load()
    }
  }, [adapter, state.status, state.writable, state.providers.length])

  const getLatestLiveRow = useCallback(
    (providerId: string): SettingsProviderRow | undefined =>
      adapter.models.state.getSnapshot().providers.find(p => p.provider === providerId),
    [adapter],
  )

  const resolveProviderNamespace = useCallback(
    (providerId: string): string => {
      const liveRow = getLatestLiveRow(providerId)
      return liveRow?.settingsNs || (providerId === 'deepseek-official' ? 'llm-deepseek' : 'llm-pi-ai')
    },
    [getLatestLiveRow],
  )

  const readLiveNamespaceRevision = useCallback(
    (ns: string): number | undefined => {
      const snap = adapter.models.state.getSnapshot()
      let maxRowRev: number | undefined
      for (const p of snap.providers) {
        if (p.settingsNs === ns && typeof p.revision === 'number') {
          maxRowRev = maxRowRev === undefined ? p.revision : Math.max(maxRowRev, p.revision)
        }
      }
      const mutatedRev = snap.lastMutatedRevisions?.[ns]
      if (maxRowRev === undefined) return mutatedRev
      if (mutatedRev === undefined) return maxRowRev
      return Math.max(maxRowRev, mutatedRev)
    },
    [adapter],
  )

  // P2-08: Reset client namespace revision baselines immediately whenever the host connection
  // generation changes (host restart resets DSH revision counters to 0).
  useEffect(() => {
    if (state.connectionGeneration !== lastConnectionGenRef.current) {
      lastConnectionGenRef.current = state.connectionGeneration
      nsBaselineRevisionRef.current.clear()
    }
  }, [state.connectionGeneration])

  // Snapshot and keep namespace baseline revision synced when idle (P2-01 / P2-07) so external
  // edits reflected in the Store never leave open editors stuck on stale revisions, while
  // preserving the pre-edit baseline whenever a dirty Base URL draft is still uncommitted.
  useEffect(() => {
    const activeNamespaces = new Set<string>()
    if (expandedProviderId) activeNamespaces.add(resolveProviderNamespace(expandedProviderId))
    if (activePicker) activeNamespaces.add(resolveProviderNamespace(activePicker.providerId))

    for (const ns of [...nsBaselineRevisionRef.current.keys()]) {
      if (!activeNamespaces.has(ns) && (pendingWritesByNsRef.current.get(ns) ?? 0) === 0) {
        nsBaselineRevisionRef.current.delete(ns)
      }
    }
    for (const ns of activeNamespaces) {
      const rev = readLiveNamespaceRevision(ns)
      if (rev === undefined) continue
      const existing = nsBaselineRevisionRef.current.get(ns)
      let hasDirtyDraftInNs = false
      for (const dirtyProviderId of dirtyBaseUrlProvidersRef.current) {
        if (resolveProviderNamespace(dirtyProviderId) === ns) {
          hasDirtyDraftInNs = true
          break
        }
      }
      if (
        existing === undefined ||
        ((pendingWritesByNsRef.current.get(ns) ?? 0) === 0 && !hasDirtyDraftInNs && rev > existing)
      ) {
        nsBaselineRevisionRef.current.set(ns, rev)
      }
    }
  }, [
    expandedProviderId,
    activePicker,
    state.providers,
    state.lastMutatedRevisions,
    state.connectionGeneration,
    readLiveNamespaceRevision,
    resolveProviderNamespace,
  ])

  const clearProviderError = useCallback((providerId: string): void => {
    setProviderErrorsById(prev => {
      if (!Object.prototype.hasOwnProperty.call(prev, providerId)) return prev
      const next = { ...prev }
      delete next[providerId]
      return next
    })
  }, [])

  const recordProviderError = useCallback((providerId: string, err: unknown): void => {
    const msg = `${t('settings.common.errorPrefix')}: ${err instanceof Error ? err.message : String(err)}`
    setProviderErrorsById(prev => ({ ...prev, [providerId]: msg }))
  }, [t])

  const invalidateProviderDiscoveryCache = useCallback((providerId: string): void => {
    const prefix = `${providerId}|`
    setDiscoveredCandidatesByKey(prev => {
      const keys = Object.keys(prev).filter(k => k.startsWith(prefix))
      if (keys.length === 0) return prev
      const next = { ...prev }
      for (const k of keys) delete next[k]
      return next
    })
  }, [])

  const enqueueNamespaceTask = useCallback(
    (ns: string, task: () => Promise<void>): Promise<void> => {
      const prevTail = writeQueuesByNsRef.current.get(ns) ?? Promise.resolve()
      const nextCount = (pendingWritesByNsRef.current.get(ns) ?? 0) + 1
      pendingWritesByNsRef.current.set(ns, nextCount)

      const run = prevTail.then(async () => {
        try {
          await task()
        } finally {
          const remaining = Math.max(0, (pendingWritesByNsRef.current.get(ns) ?? 1) - 1)
          pendingWritesByNsRef.current.set(ns, remaining)
          if (remaining === 0) {
            syntheticModelsByProviderRef.current.clear()
            setOptimisticModelsByProvider(prev => (Object.keys(prev).length === 0 ? prev : {}))
          }
        }
      })

      writeQueuesByNsRef.current.set(
        ns,
        run.catch(() => {}),
      )
      return run
    },
    [],
  )

  const syncNamespaceBaselineAfterSelfWrite = useCallback(
    (ns: string): void => {
      const freshRev = readLiveNamespaceRevision(ns)
      if (freshRev !== undefined) {
        nsBaselineRevisionRef.current.set(ns, freshRev)
      } else {
        nsBaselineRevisionRef.current.delete(ns)
      }
    },
    [readLiveNamespaceRevision],
  )

  const enqueueProviderConfigPatch = useCallback(
    (
      providerId: string,
      patch: SettingsProviderConfigPatch,
      preEditFields?: {
        readonly baseURL?: string
        readonly api?: string
        readonly allowUnauthenticated?: boolean
      },
    ): Promise<void> => {
      const ns = resolveProviderNamespace(providerId)
      return enqueueNamespaceTask(ns, async () => {
        const preRow = getLatestLiveRow(providerId)
        const baseBefore = preEditFields?.baseURL ?? (preRow?.baseURL ?? '')
        const apiBefore = preEditFields?.api ?? (preRow?.api ?? '')
        const allowBefore =
          preEditFields?.allowUnauthenticated ?? Boolean(preRow?.allowUnauthenticated)
        const apiKeyEnvBefore = preRow?.apiKeyEnv ?? ''

        const runPatchAttempt = async (allowConflictRetry: boolean): Promise<void> => {
          const expectedRevision = nsBaselineRevisionRef.current.has(ns)
            ? nsBaselineRevisionRef.current.get(ns)
            : readLiveNamespaceRevision(ns)

          try {
            await adapter.models.saveProviderConfig(providerId, {
              ...patch,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            })
            syncNamespaceBaselineAfterSelfWrite(ns)
            clearProviderError(providerId)
          } catch (err) {
            if (allowConflictRetry && isRevisionConflictError(err)) {
              // P2-01 / P2-07: Reload authoritative snapshot and sync baseline so open editors recover
              // immediately; auto-retry once ONLY if no patched or implicitly unset field (`apiKeyEnv`
              // when enabling keyless) was modified externally.
              await adapter.models.load()
              syncNamespaceBaselineAfterSelfWrite(ns)
              const freshRow = getLatestLiveRow(providerId)
              const baseChangedExternally =
                patch.baseURL !== undefined && (freshRow?.baseURL ?? '') !== baseBefore
              const apiChangedExternally =
                patch.api !== undefined && (freshRow?.api ?? '') !== apiBefore
              const allowChangedExternally =
                patch.allowUnauthenticated !== undefined &&
                Boolean(freshRow?.allowUnauthenticated) !== allowBefore
              const apiKeyEnvChangedExternally =
                (patch.allowUnauthenticated === true || patch.clearApiKeyEnv === true) &&
                (freshRow?.apiKeyEnv ?? '') !== apiKeyEnvBefore
              if (
                !baseChangedExternally &&
                !apiChangedExternally &&
                !allowChangedExternally &&
                !apiKeyEnvChangedExternally
              ) {
                await runPatchAttempt(false)
                return
              }
            }
            throw err
          }
        }

        await runPatchAttempt(true)
      })
    },
    [
      adapter,
      clearProviderError,
      enqueueNamespaceTask,
      getLatestLiveRow,
      readLiveNamespaceRevision,
      resolveProviderNamespace,
      syncNamespaceBaselineAfterSelfWrite,
    ],
  )

  const enqueueProviderModelIntent = useCallback(
    (
      providerId: string,
      intent: ProviderModelIntent,
      expectedEndpoint?: { readonly baseURL: string; readonly api: string },
    ): Promise<void> => {
      const ns = resolveProviderNamespace(providerId)
      return enqueueNamespaceTask(ns, async () => {
        const assertEndpointMatches = (row: SettingsProviderRow | undefined): void => {
          if (!expectedEndpoint || !row) return
          const liveBaseUrl = (row.baseURL ?? '').trim()
          const liveApi = (row.api ?? '').trim()
          if (liveBaseUrl !== expectedEndpoint.baseURL || liveApi !== expectedEndpoint.api) {
            invalidateProviderDiscoveryCache(providerId)
            throw new Error(t('settings.models.picker.endpointChangedError'))
          }
        }

        const executeAttempt = async (allowConflictRetry: boolean): Promise<void> => {
          const preSnap = adapter.models.state.getSnapshot()
          const preRow = preSnap.providers.find(p => p.provider === providerId)
          // P2-05: Refuse writing stale-endpoint candidates if another window changed baseURL/api.
          assertEndpointMatches(preRow)
          const preRev = readLiveNamespaceRevision(ns)
          const preMutatedRev = preSnap.lastMutatedRevisions?.[ns]

          if (intent.kind === 'resetToDefault') {
            const expectedModelsSig =
              intent.expectedModelsSignature ?? serializeModelsSignature(preRow?.models ?? [])
            // P1-01: Guard BEFORE first write too — if an earlier queued task already cleared
            // overrides or merged external models (advancing revision), never blindly unset!
            if (!preRow?.hasUserModelsOverride) {
              clearProviderError(providerId)
              return
            }
            if (
              intent.expectedModelsSignature !== undefined &&
              serializeModelsSignature(preRow.models) !== expectedModelsSig
            ) {
              throw new Error(t('settings.models.providers.resetModelsConflict'))
            }

            const expectedRevision = nsBaselineRevisionRef.current.has(ns)
              ? nsBaselineRevisionRef.current.get(ns)
              : preRev

            syntheticModelsByProviderRef.current.delete(providerId)
            setOptimisticModelsByProvider(prev => {
              if (!Object.prototype.hasOwnProperty.call(prev, providerId)) return prev
              const next = { ...prev }
              delete next[providerId]
              return next
            })

            try {
              await adapter.models.saveProviderConfig(providerId, {
                resetModels: true,
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              })
            } catch (err) {
              if (allowConflictRetry && isRevisionConflictError(err)) {
                await adapter.models.load()
                syncNamespaceBaselineAfterSelfWrite(ns)
                const latestRow = getLatestLiveRow(providerId)
                // 1) Another window already restored official defaults -> treat as success.
                if (!latestRow?.hasUserModelsOverride) {
                  clearProviderError(providerId)
                  return
                }
                // 2) Only retry unset when `models` itself was not modified externally (e.g. only baseURL changed).
                if (serializeModelsSignature(latestRow.models) === expectedModelsSig) {
                  await executeAttempt(false)
                  return
                }
                // 3) External window edited `models` (e.g. added a model) -> preserve it and surface conflict.
                throw err
              }
              throw err
            }

            syncNamespaceBaselineAfterSelfWrite(ns)
            clearProviderError(providerId)
            return
          }

          // P2-01: On official DeepSeek (`llm-deepseek`), never apply or retry a chip-removal
          // intent once user overrides have already been cleared back to official auto-sync.
          if (
            intent.kind === 'remove' &&
            (ns === 'llm-deepseek' || providerId === 'deepseek-official') &&
            !preRow?.hasUserModelsOverride
          ) {
            syntheticModelsByProviderRef.current.delete(providerId)
            setOptimisticModelsByProvider(prev => {
              if (!Object.prototype.hasOwnProperty.call(prev, providerId)) return prev
              const next = { ...prev }
              delete next[providerId]
              return next
            })
            clearProviderError(providerId)
            return
          }

          // Authoritative base: prefer latest confirmed snapshot models (including any external-window
          // additions), falling back to synthetic models ONLY when an adapter spy doesn't mutate state.
          const baseModels =
            syntheticModelsByProviderRef.current.get(providerId) ?? preRow?.models ?? []
          const nextModels = applyProviderModelIntent(baseModels, intent)
          if (nextModels === null) return

          const expectedRevision = nsBaselineRevisionRef.current.has(ns)
            ? nsBaselineRevisionRef.current.get(ns)
            : preRev

          setOptimisticModelsByProvider(prev => ({
            ...prev,
            [providerId]: nextModels,
          }))

          const builtInCuratedPatch =
            ns === 'llm-pi-ai' && preRow?.declared === false
              ? { modelSelectionMode: 'curated' as const }
              : {}

          try {
            await adapter.models.saveProviderConfig(providerId, {
              models: nextModels,
              ...builtInCuratedPatch,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            })
          } catch (err) {
            if (allowConflictRetry && intent.kind !== 'clearAll' && isRevisionConflictError(err)) {
              // External window modified the namespace before our mutate: reload authoritative snapshot,
              // verify endpoint/protocol still match (P2-05), and re-apply ONLY our incremental intent.
              syntheticModelsByProviderRef.current.delete(providerId)
              await adapter.models.load()
              syncNamespaceBaselineAfterSelfWrite(ns)
              const reloadedRow = getLatestLiveRow(providerId)
              try {
                assertEndpointMatches(reloadedRow)
              } catch (endpointErr) {
                setOptimisticModelsByProvider(prev => {
                  if (!Object.prototype.hasOwnProperty.call(prev, providerId)) return prev
                  const next = { ...prev }
                  delete next[providerId]
                  return next
                })
                throw endpointErr
              }
              await executeAttempt(false)
              return
            }
            syntheticModelsByProviderRef.current.delete(providerId)
            setOptimisticModelsByProvider(prev => {
              if (!Object.prototype.hasOwnProperty.call(prev, providerId)) return prev
              const next = { ...prev }
              delete next[providerId]
              return next
            })
            throw err
          }

          const postSnap = adapter.models.state.getSnapshot()
          const postRow = postSnap.providers.find(p => p.provider === providerId)
          const postRev = readLiveNamespaceRevision(ns)
          const postMutatedRev = postSnap.lastMutatedRevisions?.[ns]
          const storeMutated =
            postRev !== preRev ||
            postMutatedRev !== preMutatedRev ||
            postRow?.models !== preRow?.models

          if (storeMutated) {
            // Store reflects authoritative server state (including any external edits landed before loadModels).
            syntheticModelsByProviderRef.current.delete(providerId)
            syncNamespaceBaselineAfterSelfWrite(ns)
          } else {
            // Non-mutating test spy: carry synthetic list across rapid queued steps.
            syntheticModelsByProviderRef.current.set(providerId, nextModels)
          }
          clearProviderError(providerId)
        }

        await executeAttempt(true)
      })
    },
    [
      adapter,
      clearProviderError,
      enqueueNamespaceTask,
      getLatestLiveRow,
      invalidateProviderDiscoveryCache,
      readLiveNamespaceRevision,
      resolveProviderNamespace,
      syncNamespaceBaselineAfterSelfWrite,
      t,
    ],
  )

  const enqueueSetApiKey = useCallback(
    (
      ref: string,
      value: string,
      providerId: string,
      expectedKeyOrigin?: string | null,
      draftVersion?: number,
    ): Promise<void> => {
      const ns = resolveProviderNamespace(providerId)
      return enqueueNamespaceTask(ns, async () => {
        // P1-01 (Round 4): Re-validate at queue execution time so PI `deepseek` can never
        // overwrite official DeepSeek's shared credential ref even after a failed URL save.
        const liveProviders = adapter.models.state.getSnapshot().providers
        const liveRow = liveProviders.find(p => p.provider === providerId)
        if (liveRow && isSharingOfficialDeepSeekCredential(liveRow, liveProviders)) {
          throw new Error(t('settings.models.providers.dormantDuplicateHint'))
        }
        const officialDs = findOfficialDeepSeekRow(liveProviders)
        const officialRef = (officialDs?.apiKeyEnv || officialDs?.derivedKeyRef || '').trim()
        if (
          liveRow?.provider === 'deepseek' &&
          liveRow.settingsNs === 'llm-pi-ai' &&
          officialRef &&
          ref.trim() === officialRef
        ) {
          throw new Error(t('settings.models.providers.dormantDuplicateHint'))
        }
        // P1-02 (Round 5): Re-verify draft key's bound endpoint origin against the latest
        // committed row before persisting so a failed URL save (A -> B failing back to A)
        // can never commit B's key onto A's credential slot.
        if (liveRow && expectedKeyOrigin !== undefined) {
          const targetOrigin = normalizeUrlOrigin(
            (liveRow.baseURL ?? '').trim() || liveRow.defaultBaseURL,
          )
          if (expectedKeyOrigin !== targetOrigin) {
            if (draftVersion !== undefined) {
              invalidateProviderKeyDraft(providerId, draftVersion)
            }
            throw new Error(t('settings.models.picker.keyOriginMismatchError'))
          }
        }
        try {
          await adapter.models.setApiKey(ref, value, providerId)
          syncNamespaceBaselineAfterSelfWrite(ns)
          clearProviderError(providerId)
        } catch (err) {
          if (isRevisionConflictError(err)) {
            nsBaselineRevisionRef.current.delete(ns)
            syncNamespaceBaselineAfterSelfWrite(ns)
          }
          throw err
        }
      })
    },
    [
      adapter,
      clearProviderError,
      enqueueNamespaceTask,
      invalidateProviderKeyDraft,
      resolveProviderNamespace,
      syncNamespaceBaselineAfterSelfWrite,
      t,
    ],
  )

  const enqueueUnsetApiKey = useCallback(
    (ref: string, providerId: string): Promise<void> => {
      const ns = resolveProviderNamespace(providerId)
      return enqueueNamespaceTask(ns, async () => {
        // P1-01 (Round 4): Re-validate at queue execution time so PI `deepseek` can never
        // unset official DeepSeek's shared credential ref even if a preceding URL save failed.
        const liveProviders = adapter.models.state.getSnapshot().providers
        const liveRow = liveProviders.find(p => p.provider === providerId)
        if (liveRow && isSharingOfficialDeepSeekCredential(liveRow, liveProviders)) {
          throw new Error(t('settings.models.providers.dormantDuplicateHint'))
        }
        const officialDs = findOfficialDeepSeekRow(liveProviders)
        const officialRef = (officialDs?.apiKeyEnv || officialDs?.derivedKeyRef || '').trim()
        if (
          liveRow?.provider === 'deepseek' &&
          liveRow.settingsNs === 'llm-pi-ai' &&
          officialRef &&
          ref.trim() === officialRef
        ) {
          throw new Error(t('settings.models.providers.dormantDuplicateHint'))
        }
        await adapter.models.unsetApiKey(ref)
        syncNamespaceBaselineAfterSelfWrite(ns)
        clearProviderError(providerId)
      })
    },
    [
      adapter,
      clearProviderError,
      enqueueNamespaceTask,
      resolveProviderNamespace,
      syncNamespaceBaselineAfterSelfWrite,
      t,
    ],
  )

  const enqueueRemoveProvider = useCallback(
    (providerId: string): Promise<void> => {
      const ns = resolveProviderNamespace(providerId)
      return enqueueNamespaceTask(ns, async () => {
        await adapter.models.removeProviderConfig(providerId)
        syncNamespaceBaselineAfterSelfWrite(ns)
        invalidateProviderDiscoveryCache(providerId)
        clearProviderError(providerId)
        setExpandedProvider(prev => (prev?.providerId === providerId ? null : prev))
        setActivePicker(prev => (prev?.providerId === providerId ? null : prev))
      })
    },
    [
      adapter,
      clearProviderError,
      enqueueNamespaceTask,
      invalidateProviderDiscoveryCache,
      resolveProviderNamespace,
      syncNamespaceBaselineAfterSelfWrite,
    ],
  )

  // Merge standalone `deepseek-account` row into official `deepseek-official` card when both exist.
  const hasOfficialDeepSeekRow = useMemo(
    () =>
      state.providers.some(
        row => row.provider === 'deepseek-official' || row.settingsNs === 'llm-deepseek',
      ),
    [state.providers],
  )

  const mergedDeepSeekAccountRow = useMemo(
    () =>
      hasOfficialDeepSeekRow
        ? state.providers.find(row => row.provider === 'deepseek-account')
        : undefined,
    [hasOfficialDeepSeekRow, state.providers],
  )

  const effectiveProviders = useMemo(() => {
    const filtered = hasOfficialDeepSeekRow
      ? state.providers.filter(row => row.provider !== 'deepseek-account')
      : state.providers
    return filtered.map(row => {
      const optimistic = optimisticModelsByProvider[row.provider]
      return optimistic ? { ...row, models: optimistic } : row
    })
  }, [hasOfficialDeepSeekRow, optimisticModelsByProvider, state.providers])

  // P1-02: Filter global model dropdowns to ready providers only (exclude unauthenticated providers
  // whose keys are missing and `allowUnauthenticated !== true`).
  const readyCatalogGroups = useMemo<readonly SettingsModelCatalogGroup[]>(() => {
    const byProvider = new Map<string, SettingsProviderRow>()
    for (const row of state.providers) {
      byProvider.set(row.provider, row)
    }
    return state.catalogGroups.filter(group => {
      if (group.models.length === 0) return false
      const row = byProvider.get(group.id)
      if (!row) return true
      return isProviderReadyForGlobalSelect(row, state.deepSeekAccount)
    })
  }, [state.catalogGroups, state.deepSeekAccount, state.providers])

  const normalizedProviderQuery = providerQuery.trim().toLowerCase()
  const hasProviderQuery = normalizedProviderQuery.length > 0

  const allConfiguredCount = useMemo(
    () =>
      effectiveProviders.filter(
        row =>
          isConfiguredOrCustomProvider(row, state.deepSeekAccount) &&
          !isShadowedByActiveOfficialProvider(row, effectiveProviders),
      ).length,
    [effectiveProviders, state.deepSeekAccount],
  )

  const { configuredRows, unconfiguredRows } = useMemo(() => {
    const configured: SettingsProviderRow[] = []
    const unconfigured: SettingsProviderRow[] = []
    for (const row of effectiveProviders) {
      if (!matchesProviderQuery(row, normalizedProviderQuery)) continue
      const isPinnedExpanded = expandedProvider?.providerId === row.provider
      if (isPinnedExpanded && expandedProvider.section === 'builtin') {
        unconfigured.push(row)
      } else if (isPinnedExpanded && expandedProvider.section === 'configured') {
        configured.push(row)
      } else if (
        isConfiguredOrCustomProvider(row, state.deepSeekAccount) &&
        !isShadowedByActiveOfficialProvider(row, effectiveProviders)
      ) {
        configured.push(row)
      } else {
        unconfigured.push(row)
      }
    }
    return { configuredRows: configured, unconfiguredRows: unconfigured }
  }, [effectiveProviders, expandedProvider, normalizedProviderQuery, state.deepSeekAccount])

  const hasPinnedBuiltinExpanded =
    expandedProvider?.section === 'builtin' &&
    unconfiguredRows.some(row => row.provider === expandedProvider.providerId)

  const autoExpandBuiltins =
    (hasProviderQuery && unconfiguredRows.length > 0) ||
    allConfiguredCount === 0 ||
    hasPinnedBuiltinExpanded

  useEffect(() => {
    setBuiltinsOpenOverride(null)
  }, [hasProviderQuery, allConfiguredCount === 0])

  const builtinsExpanded = builtinsOpenOverride ?? autoExpandBuiltins

  // Default primary model select state
  const totalCatalogModels = readyCatalogGroups.reduce((acc, g) => acc + g.models.length, 0)
  const currentDefaultVal = state.defaultModel
    ? encodeRouteValue(state.defaultModel.provider, state.defaultModel.model)
    : ''
  const defaultModelInCatalog = useMemo(() => {
    if (!currentDefaultVal) return true
    for (const group of readyCatalogGroups) {
      if (group.models.some(m => encodeRouteValue(group.id, m.id) === currentDefaultVal)) {
        return true
      }
    }
    return false
  }, [currentDefaultVal, readyCatalogGroups])
  const isSavedDefaultUnavailable =
    Boolean(state.defaultModel) &&
    state.status === 'ready' &&
    state.catalogLoaded !== false &&
    !defaultModelInCatalog

  const handleDefaultModelChange = async (rawValue: string): Promise<void> => {
    const decoded = decodeRouteValue(rawValue)
    if (!decoded.provider || !decoded.model || !adapter.models.setDefaultModel) return
    setDefaultModelSaving(true)
    setDefaultModelError(null)
    try {
      await adapter.models.setDefaultModel(decoded)
      onSaved?.()
    } catch (err) {
      onClearSaved?.()
      setDefaultModelError(err instanceof Error ? err.message : String(err))
    } finally {
      setDefaultModelSaving(false)
    }
  }

  // Unified auxiliary model + self-cognition select state
  const unifiedAuxiliarySlot: ApsisModelSlotViewLike =
    state.auxiliarySlots.auxiliary ?? state.auxiliarySlots.organizer
  const legacySplit = state.auxiliarySlots.legacySplit ?? null

  const handleAuxiliarySlotChange = async (route: {
    readonly provider: string
    readonly model: string
  }): Promise<void> => {
    setSlotSaving('auxiliary')
    setSlotError(null)
    try {
      await adapter.models.setAuxiliarySlot('auxiliary', route)
      onSaved?.()
    } catch (err) {
      onClearSaved?.()
      setSlotError(err instanceof Error ? err.message : String(err))
    } finally {
      setSlotSaving(null)
    }
  }

  const currentSelfModelKey =
    selfCognitionModel.mode === 'custom' &&
    selfCognitionModel.provider &&
    selfCognitionModel.model
      ? encodeRouteValue(selfCognitionModel.provider, selfCognitionModel.model)
      : ''

  const hasCurrentSelfModelInCatalog = useMemo(() => {
    if (!currentSelfModelKey) return true
    for (const group of readyCatalogGroups) {
      if (group.models.some(m => encodeRouteValue(group.id, m.id) === currentSelfModelKey)) {
        return true
      }
    }
    return false
  }, [currentSelfModelKey, readyCatalogGroups])

  const handleSelfCognitionSelectChange = async (rawValue: string): Promise<void> => {
    setSlotSaving('self-cognition')
    setSlotError(null)
    try {
      if (!rawValue) {
        await adapter.memory.updateMemoryField('selfCognitionModel', {
          mode: 'follow_agent_primary',
          provider: '',
          model: '',
        })
      } else {
        const decoded = decodeRouteValue(rawValue)
        if (!decoded.provider || !decoded.model) return
        await adapter.memory.updateMemoryField('selfCognitionModel', {
          mode: 'custom',
          provider: decoded.provider,
          model: decoded.model,
        })
      }
      onSaved?.()
    } catch (err) {
      onClearSaved?.()
      setSlotError(err instanceof Error ? err.message : String(err))
    } finally {
      setSlotSaving(null)
    }
  }

  // Add custom provider (coordinated through `llm-pi-ai` namespace FIFO queue!) & Refresh model catalog
  const handleAddCustomProvider = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const validation = validateCustomProviderId(newProviderId)
    if (!validation.ok) {
      onClearSaved?.()
      setAddError(validation.message)
      return
    }
    const id = validation.id
    setAddingProvider(true)
    setAddError(null)
    try {
      await enqueueNamespaceTask('llm-pi-ai', async () => {
        await adapter.models.addCustomProvider(id, {
          api: newProtocol,
          ...(newBaseUrl.trim() ? { baseURL: newBaseUrl.trim() } : {}),
          ...(newAllowUnauth ? { allowUnauthenticated: true } : {}),
        })
        syncNamespaceBaselineAfterSelfWrite('llm-pi-ai')
        invalidateProviderDiscoveryCache(id)
      })
      setNewProviderId('')
      setNewBaseUrl('')
      setNewAllowUnauth(false)
      setProviderQuery('')
      setAddFormOpen(false)
      setExpandedProvider({ providerId: id, section: 'configured' })
      onSaved?.()
    } catch (err) {
      onClearSaved?.()
      setAddError(err instanceof Error ? err.message : String(err))
    } finally {
      setAddingProvider(false)
    }
  }

  const handleRefreshCatalog = async (): Promise<void> => {
    if (!adapter.models.refreshCatalog) return
    setRefreshingCatalog(true)
    setCatalogRefreshError(null)
    try {
      const outcome = await adapter.models.refreshCatalog()
      setCatalogEpoch(prev => prev + 1)
      setDiscoveredCandidatesByKey({})
      if (!outcome.ok || outcome.status === 'error') {
        onClearSaved?.()
        setCatalogRefreshError(outcome.error || t('settings.common.errorPrefix'))
      } else if (outcome.status === 'skipped') {
        onSaved?.(t('settings.models.providers.catalogSkipped'))
      } else if (outcome.status === 'updated' && outcome.changedProviders.length > 0) {
        onSaved?.(
          t('settings.models.providers.catalogUpdated', {
            count: outcome.changedProviders.length,
          }),
        )
      } else {
        onSaved?.(t('settings.models.providers.catalogRefreshed'))
      }
    } catch (err) {
      onClearSaved?.()
      setCatalogRefreshError(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshingCatalog(false)
    }
  }

  // Pure read-only discovery + Model Catalog Picker modal orchestration
  const runPickerDiscovery = useCallback(
    async (
      row: SettingsProviderRow,
      cacheKey: string,
      opts: {
        readonly baseURL?: string
        readonly api?: string
        readonly apiKey?: string
        readonly apiKeyOrigin?: string | null
        readonly keyDraftVersion: number
        readonly fromRediscover?: boolean
      },
    ): Promise<void> => {
      const seq = ++pickerDiscoverySeqRef.current
      const ns = resolveProviderNamespace(row.provider)
      const hadPendingWrite = (pendingWritesByNsRef.current.get(ns) ?? 0) > 0

      // P2-05: Wait for any in-flight config save (such as blur-saving Base URL) in this
      // namespace to settle BEFORE discovering so probe endpoint & commit-check snapshot match.
      if (hadPendingWrite) {
        setActivePicker({
          providerId: row.provider,
          cacheKey,
          loading: true,
          error: null,
          expectedBaseURL: (row.baseURL ?? '').trim(),
          expectedApi: (row.api ?? '').trim(),
          keyDraftVersion: opts.keyDraftVersion,
          lastKeyOrigin: opts.apiKeyOrigin ?? null,
          lastOpts: {
            ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
            ...(opts.api ? { api: opts.api } : {}),
            ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
          },
        })
        await (writeQueuesByNsRef.current.get(ns) ?? Promise.resolve())
        if (seq !== pickerDiscoverySeqRef.current) return
      }

      const liveRow = getLatestLiveRow(row.provider) ?? row
      const committedBaseURL = (liveRow.baseURL ?? '').trim()
      const committedApi = (liveRow.api ?? '').trim()
      // When rediscovering OR after waiting for a pending config save, use strictly the fresh
      // committed endpoint/protocol (cleared field => undefined, never falling back to stale opts).
      const useCommittedOnly = Boolean(opts.fromRediscover || hadPendingWrite)
      const effectiveBaseURL = useCommittedOnly
        ? committedBaseURL
        : (opts.baseURL ?? committedBaseURL).trim()
      const effectiveApi = useCommittedOnly
        ? committedApi
        : (opts.api ?? committedApi).trim()

      // P1-02 (Round 4/5): NEVER transmit a draft API key bound to origin A when discovery targets
      // a different origin B (e.g. pending URL save failed back to A, or external window changed A->B).
      const targetOrigin = normalizeUrlOrigin(effectiveBaseURL || liveRow.defaultBaseURL)
      if (
        opts.apiKey &&
        opts.apiKeyOrigin !== undefined &&
        opts.apiKeyOrigin !== targetOrigin
      ) {
        const errMsg = t('settings.models.picker.keyOriginMismatchError')
        invalidateProviderKeyDraft(liveRow.provider, opts.keyDraftVersion)
        setActivePicker({
          providerId: liveRow.provider,
          cacheKey,
          loading: false,
          error: errMsg,
          expectedBaseURL: committedBaseURL,
          expectedApi: committedApi,
          keyDraftVersion: opts.keyDraftVersion,
          lastKeyOrigin: null,
          lastOpts: {
            ...(effectiveBaseURL ? { baseURL: effectiveBaseURL } : {}),
            ...(effectiveApi ? { api: effectiveApi } : {}),
          },
        })
        recordProviderError(liveRow.provider, new Error(errMsg))
        return
      }

      const effectiveCacheKey = buildDiscoveryCacheKey(
        liveRow.provider,
        effectiveBaseURL || undefined,
        effectiveApi || undefined,
        liveRow,
        opts.apiKey,
        opts.keyDraftVersion,
        catalogEpoch,
      )
      const effectiveOpts = {
        ...(effectiveBaseURL ? { baseURL: effectiveBaseURL } : {}),
        ...(effectiveApi ? { api: effectiveApi } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      }

      setActivePicker({
        providerId: liveRow.provider,
        cacheKey: effectiveCacheKey,
        loading: true,
        error: null,
        expectedBaseURL: committedBaseURL,
        expectedApi: committedApi,
        keyDraftVersion: opts.keyDraftVersion,
        lastKeyOrigin: opts.apiKey ? (opts.apiKeyOrigin ?? targetOrigin) : null,
        lastOpts: effectiveOpts,
      })
      try {
        const discovered = await adapter.models.discoverModels(liveRow.settingsNs, {
          provider: liveRow.provider,
          ...(effectiveBaseURL ? { baseURL: effectiveBaseURL } : {}),
          ...(effectiveApi ? { api: effectiveApi } : {}),
          ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
          apiKeyEnv: liveRow.apiKeyEnv || liveRow.derivedKeyRef,
        })
        if (seq !== pickerDiscoverySeqRef.current) return
        setDiscoveredCandidatesByKey(prev => ({
          ...prev,
          [effectiveCacheKey]: discovered,
        }))
        setActivePicker(prev =>
          prev && prev.providerId === liveRow.provider && prev.cacheKey === effectiveCacheKey
            ? { ...prev, loading: false, error: null }
            : prev,
        )
      } catch (err) {
        if (seq !== pickerDiscoverySeqRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        // P2-05: Invalidate failed key so stale catalog from another endpoint never lingers under the error.
        setDiscoveredCandidatesByKey(prev => {
          if (!Object.prototype.hasOwnProperty.call(prev, effectiveCacheKey)) return prev
          const next = { ...prev }
          delete next[effectiveCacheKey]
          return next
        })
        setActivePicker(prev =>
          prev && prev.providerId === liveRow.provider && prev.cacheKey === effectiveCacheKey
            ? { ...prev, loading: false, error: msg }
            : prev,
        )
      }
    },
    [
      adapter,
      catalogEpoch,
      getLatestLiveRow,
      invalidateProviderKeyDraft,
      recordProviderError,
      resolveProviderNamespace,
      t,
    ],
  )

  const handleOpenModelPicker = useCallback(
    (
      row: SettingsProviderRow,
      opts: {
        readonly triggerDiscovery: boolean
        readonly cacheKey: string
        readonly keyDraftVersion: number
        readonly baseURL?: string
        readonly api?: string
        readonly apiKey?: string
        readonly apiKeyOrigin?: string | null
      },
    ): void => {
      const requestOpts = {
        ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
        ...(opts.api ? { api: opts.api } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      }
      if (!opts.triggerDiscovery) {
        const ns = resolveProviderNamespace(row.provider)
        const hadPendingWrite = (pendingWritesByNsRef.current.get(ns) ?? 0) > 0
        if (!hadPendingWrite) {
          const immediateTargetOrigin = normalizeUrlOrigin(
            (opts.baseURL ?? row.baseURL ?? '').trim() || row.defaultBaseURL,
          )
          if (
            opts.apiKey &&
            opts.apiKeyOrigin !== undefined &&
            opts.apiKeyOrigin !== immediateTargetOrigin
          ) {
            const errMsg = t('settings.models.picker.keyOriginMismatchError')
            invalidateProviderKeyDraft(row.provider, opts.keyDraftVersion)
            setActivePicker({
              providerId: row.provider,
              cacheKey: opts.cacheKey,
              loading: false,
              error: errMsg,
              expectedBaseURL: (row.baseURL ?? '').trim(),
              expectedApi: (row.api ?? '').trim(),
              keyDraftVersion: opts.keyDraftVersion,
              lastKeyOrigin: null,
              lastOpts: {
                ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
                ...(opts.api ? { api: opts.api } : {}),
              },
            })
            recordProviderError(row.provider, new Error(errMsg))
            return
          }
          const origin = opts.apiKey ? (opts.apiKeyOrigin ?? immediateTargetOrigin) : null
          setActivePicker({
            providerId: row.provider,
            cacheKey: opts.cacheKey,
            loading: false,
            error: null,
            expectedBaseURL: (row.baseURL ?? '').trim(),
            expectedApi: (row.api ?? '').trim(),
            keyDraftVersion: opts.keyDraftVersion,
            lastKeyOrigin: origin,
            lastOpts: requestOpts,
          })
          return
        }
        // P2-05 (Round 4): Even cache-hit "Select models" clicks MUST wait for pending namespace
        // writes to settle, rebuild the cache key from the committed row, and verify cache/origin.
        const seq = ++pickerDiscoverySeqRef.current
        setActivePicker({
          providerId: row.provider,
          cacheKey: opts.cacheKey,
          loading: true,
          error: null,
          expectedBaseURL: (row.baseURL ?? '').trim(),
          expectedApi: (row.api ?? '').trim(),
          keyDraftVersion: opts.keyDraftVersion,
          lastKeyOrigin: opts.apiKeyOrigin ?? null,
          lastOpts: requestOpts,
        })
        void (async () => {
          await (writeQueuesByNsRef.current.get(ns) ?? Promise.resolve())
          if (seq !== pickerDiscoverySeqRef.current) return
          const liveRow = getLatestLiveRow(row.provider) ?? row
          const committedBaseURL = (liveRow.baseURL ?? '').trim()
          const committedApi = (liveRow.api ?? '').trim()
          const targetOrigin = normalizeUrlOrigin(committedBaseURL || liveRow.defaultBaseURL)
          if (
            opts.apiKey &&
            opts.apiKeyOrigin !== undefined &&
            opts.apiKeyOrigin !== targetOrigin
          ) {
            const errMsg = t('settings.models.picker.keyOriginMismatchError')
            invalidateProviderKeyDraft(liveRow.provider, opts.keyDraftVersion)
            setActivePicker({
              providerId: liveRow.provider,
              cacheKey: opts.cacheKey,
              loading: false,
              error: errMsg,
              expectedBaseURL: committedBaseURL,
              expectedApi: committedApi,
              keyDraftVersion: opts.keyDraftVersion,
              lastKeyOrigin: null,
              lastOpts: {
                ...(committedBaseURL ? { baseURL: committedBaseURL } : {}),
                ...(committedApi ? { api: committedApi } : {}),
              },
            })
            recordProviderError(liveRow.provider, new Error(errMsg))
            return
          }
          const freshCacheKey = buildDiscoveryCacheKey(
            liveRow.provider,
            committedBaseURL || undefined,
            committedApi || undefined,
            liveRow,
            opts.apiKey,
            opts.keyDraftVersion,
            catalogEpoch,
          )
          if (Object.prototype.hasOwnProperty.call(discoveredCandidatesByKeyRef.current, freshCacheKey)) {
            setActivePicker({
              providerId: liveRow.provider,
              cacheKey: freshCacheKey,
              loading: false,
              error: null,
              expectedBaseURL: committedBaseURL,
              expectedApi: committedApi,
              keyDraftVersion: opts.keyDraftVersion,
              lastKeyOrigin: opts.apiKey ? (opts.apiKeyOrigin ?? targetOrigin) : null,
              lastOpts: {
                ...(committedBaseURL ? { baseURL: committedBaseURL } : {}),
                ...(committedApi ? { api: committedApi } : {}),
                ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
              },
            })
            return
          }
          await runPickerDiscovery(liveRow, freshCacheKey, {
            ...(opts.apiKey ? { apiKey: opts.apiKey, apiKeyOrigin: opts.apiKeyOrigin } : {}),
            keyDraftVersion: opts.keyDraftVersion,
            fromRediscover: true,
          })
        })()
        return
      }
      void runPickerDiscovery(row, opts.cacheKey, {
        ...requestOpts,
        ...(opts.apiKey ? { apiKeyOrigin: opts.apiKeyOrigin } : {}),
        keyDraftVersion: opts.keyDraftVersion,
      })
    },
    [
      catalogEpoch,
      getLatestLiveRow,
      invalidateProviderKeyDraft,
      recordProviderError,
      resolveProviderNamespace,
      runPickerDiscovery,
      t,
    ],
  )

  const activePickerRow = useMemo(
    () =>
      activePicker
        ? effectiveProviders.find(p => p.provider === activePicker.providerId) ?? null
        : null,
    [activePicker, effectiveProviders],
  )

  const activePickerCandidates = useMemo<readonly SettingsDiscoveredModel[]>(() => {
    if (!activePicker) return []
    // P2-05 (Round 5): While waiting for pending endpoint writes or discovery, hide cached
    // candidates from any previous/unverified endpoint so models cannot be added prematurely.
    if (activePicker.loading) return []
    // P2-05: Never show stale candidates when discovery failed.
    if (activePicker.error) return []
    const cached = discoveredCandidatesByKey[activePicker.cacheKey]
    if (cached) return cached
    const group = state.catalogGroups.find(g => g.id === activePicker.providerId)
    return group ? catalogGroupToDiscovered(group) : []
  }, [activePicker, discoveredCandidatesByKey, state.catalogGroups])

  const handlePickerToggleModel = useCallback(
    (model: SettingsDiscoveredModel, nextSelected: boolean): void => {
      if (!activePicker || activePicker.loading || !activePickerRow) return
      const providerId = activePickerRow.provider
      const intent: ProviderModelIntent = nextSelected
        ? { kind: 'add', model: toProviderModelEntry(model) }
        : { kind: 'remove', modelId: model.id }
      const expectedEndpoint = {
        baseURL: activePicker.expectedBaseURL,
        api: activePicker.expectedApi,
      }
      void enqueueProviderModelIntent(providerId, intent, expectedEndpoint)
        .then(() => {
          onSaved?.()
        })
        .catch(err => {
          onClearSaved?.()
          const friendlyMsg = formatModelMutationError(err, t)
          // P2-04 / P2-08: Record actionable error on the provider card so failures stay visible even if modal closed!
          recordProviderError(providerId, new Error(friendlyMsg))
          setActivePicker(prev =>
            prev && prev.providerId === providerId
              ? { ...prev, error: friendlyMsg }
              : prev,
          )
        })
    },
    [activePicker, activePickerRow, enqueueProviderModelIntent, onClearSaved, onSaved, recordProviderError, t],
  )

  const handlePickerAddBatchModels = useCallback(
    (modelsToAdd: readonly SettingsDiscoveredModel[]): void => {
      if (!activePicker || activePicker.loading || !activePickerRow || modelsToAdd.length === 0) return
      const providerId = activePickerRow.provider
      const expectedEndpoint = {
        baseURL: activePicker.expectedBaseURL,
        api: activePicker.expectedApi,
      }
      void enqueueProviderModelIntent(
        providerId,
        { kind: 'batchAdd', models: modelsToAdd },
        expectedEndpoint,
      )
        .then(() => {
          onSaved?.()
        })
        .catch(err => {
          onClearSaved?.()
          const friendlyMsg = formatModelMutationError(err, t)
          recordProviderError(providerId, new Error(friendlyMsg))
          setActivePicker(prev =>
            prev && prev.providerId === providerId
              ? { ...prev, error: friendlyMsg }
              : prev,
          )
        })
    },
    [activePicker, activePickerRow, enqueueProviderModelIntent, onClearSaved, onSaved, recordProviderError, t],
  )

  const formatPickerGroupLabel = useCallback(
    (prefix: string): string => formatProviderDisplayName(prefix),
    [],
  )

  const hasCachedDiscoveryForKey = useCallback(
    (cacheKey: string): boolean => Object.prototype.hasOwnProperty.call(discoveredCandidatesByKey, cacheKey),
    [discoveredCandidatesByKey],
  )

  const canRefreshCatalog =
    Boolean(adapter.models.refreshCatalog) && state.catalogRefreshAvailable !== false

  return (
    <div className={css.sectionStack} data-apsis-settings-section="models">
      <SettingsSectionHeader
        title={t('settings.models.title')}
        subtitle={t('settings.models.subtitle')}
      />

      {state.status === 'loading' && (
        <SettingsBanner tone="info">{t('settings.common.loading')}</SettingsBanner>
      )}

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              variant="default"
              onClick={() => {
                void adapter.models.load()
              }}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {state.error}
        </SettingsBanner>
      )}

      {state.credentialError && <SettingsBanner tone="warn">{state.credentialError}</SettingsBanner>}

      {state.status === 'ready' && !state.writable && (
        <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
      )}

      {/* 1. Default Primary Model */}
      <SettingsCard
        title={t('settings.models.defaultModel.title')}
        data-testid="settings-default-model-card"
      >
        {defaultModelError && <SettingsBanner tone="danger">{defaultModelError}</SettingsBanner>}

        {isSavedDefaultUnavailable && state.defaultModel && (
          <SettingsBanner tone="warn" data-testid="settings-default-model-unavailable-banner">
            {t('settings.models.defaultModel.unavailableNotice', {
              provider: formatCatalogGroupLabel(
                { id: state.defaultModel.provider, name: state.defaultModel.provider },
                state.providers,
                t,
              ),
              model: state.defaultModel.model,
            })}
          </SettingsBanner>
        )}

        {totalCatalogModels === 0 && !state.defaultModel ? (
          <SettingsEmptyState message={t('settings.models.defaultModel.noModelsHint')} />
        ) : (
          <SettingsRow
            label={t('settings.models.defaultModel.label')}
            helpTip={t('settings.models.defaultModel.helpTip')}
            helpTipTestId="settings-default-model-help"
            htmlFor={defaultModelSelectId}
            control={
              <SettingsSelect
                id={defaultModelSelectId}
                className={modelsCss.modelSlotSelect}
                value={currentDefaultVal}
                disabled={
                  state.defaultModelWritable === false ||
                  defaultModelSaving ||
                  (totalCatalogModels === 0 && !isSavedDefaultUnavailable)
                }
                data-testid="settings-default-model-select"
                onChange={e => {
                  void handleDefaultModelChange(e.target.value)
                }}
              >
                {!currentDefaultVal && (
                  <option value="">{t('settings.models.defaultModel.placeholder')}</option>
                )}
                {isSavedDefaultUnavailable && state.defaultModel && (
                  <option value={currentDefaultVal} disabled>
                    {t('settings.models.defaultModel.unavailableOption', {
                      provider: formatCatalogGroupLabel(
                        { id: state.defaultModel.provider, name: state.defaultModel.provider },
                        state.providers,
                        t,
                      ),
                      model: state.defaultModel.model,
                    })}
                  </option>
                )}
                {readyCatalogGroups.map(group => (
                  <optgroup
                    key={group.id}
                    label={formatCatalogGroupLabel(group, state.providers, t, readyCatalogGroups)}
                  >
                    {group.models.map(model => {
                      const val = encodeRouteValue(group.id, model.id)
                      return (
                        <option key={val} value={val}>
                          {model.name && model.name !== model.id
                            ? `${model.name} (${model.id})`
                            : model.id}
                        </option>
                      )
                    })}
                  </optgroup>
                ))}
              </SettingsSelect>
            }
          />
        )}
      </SettingsCard>

      {/* 2. Unified Auxiliary Models + Self-Cognition Model */}
      <SettingsCard
        title={t('settings.models.slots.title')}
        description={t('settings.models.slots.desc')}
        data-testid="settings-auxiliary-models-card"
      >
        {slotError && <SettingsBanner tone="danger">{slotError}</SettingsBanner>}
        {state.auxiliarySlots.available === false && (
          <SettingsBanner tone="info" data-testid="aux-slot-unavailable-notice">
            {t('settings.common.unavailable')}
          </SettingsBanner>
        )}

        <SettingsRow
          label={t('settings.models.slots.auxiliary')}
          description={t('settings.models.slots.auxiliaryHint')}
          htmlFor={auxiliarySelectId}
          control={
            <AuxiliarySlotSelect
              id={auxiliarySelectId}
              slot={unifiedAuxiliarySlot}
              groups={readyCatalogGroups}
              providers={state.providers}
              writable={state.auxiliarySlots.writable && state.auxiliarySlots.available !== false}
              disabled={slotSaving !== null}
              onChange={route => {
                void handleAuxiliarySlotChange(route)
              }}
              t={t}
            />
          }
        />

        {legacySplit && (
          <p className={modelsCss.legacySplitNotice} data-testid="aux-slot-legacy-split-notice">
            {t('settings.models.slots.legacySplitNotice', {
              organizer: `${formatCatalogGroupLabel({ id: legacySplit.organizer.provider, name: legacySplit.organizer.provider }, state.providers, t)} / ${legacySplit.organizer.model}`,
              judge: `${formatCatalogGroupLabel({ id: legacySplit.judge.provider, name: legacySplit.judge.provider }, state.providers, t)} / ${legacySplit.judge.model}`,
            })}
          </p>
        )}

        {memoryState.available && (
          <SettingsRow
            label={t('settings.memory.selfModel.title')}
            description={t('settings.memory.selfModel.hint')}
            htmlFor={selfModelSelectId}
            data-testid="settings-memory-self-model"
            control={
              <SettingsSelect
                id={selfModelSelectId}
                className={modelsCss.modelSlotSelect}
                disabled={!memoryState.writable || slotSaving !== null}
                value={currentSelfModelKey}
                data-testid="settings-memory-self-model-select"
                onChange={e => {
                  void handleSelfCognitionSelectChange(e.target.value)
                }}
              >
                <option value="">{t('settings.memory.selfModel.followPrimary')}</option>
                {!hasCurrentSelfModelInCatalog && currentSelfModelKey && (
                  <option value={currentSelfModelKey}>
                    {t('settings.models.slots.unavailableOption', {
                      provider: formatCatalogGroupLabel(
                        { id: selfCognitionModel.provider, name: selfCognitionModel.provider },
                        state.providers,
                        t,
                      ),
                      model: selfCognitionModel.model,
                    })}
                  </option>
                )}
                {readyCatalogGroups.map(group => (
                  <optgroup
                    key={group.id}
                    label={formatCatalogGroupLabel(group, state.providers, t, readyCatalogGroups)}
                  >
                    {group.models.map(m => {
                      const val = encodeRouteValue(group.id, m.id)
                      return (
                        <option key={val} value={val}>
                          {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                        </option>
                      )
                    })}
                  </optgroup>
                ))}
              </SettingsSelect>
            }
          />
        )}
      </SettingsCard>

      {/* 3. LLM Providers */}
      <SettingsCard
        title={t('settings.models.providers.title')}
        data-testid="settings-providers-card"
        actions={
          <>
            {canRefreshCatalog && (
              <SettingsButton
                size="sm"
                variant="default"
                disabled={refreshingCatalog}
                data-testid="refresh-model-catalog-btn"
                onClick={() => {
                  void handleRefreshCatalog()
                }}
              >
                {refreshingCatalog
                  ? t('settings.models.providers.refreshingCatalog')
                  : t('settings.models.providers.refreshCatalog')}
              </SettingsButton>
            )}
            {!addFormOpen && (
              <SettingsButton
                size="sm"
                variant="default"
                disabled={!state.writable}
                data-testid="add-custom-provider-btn"
                onClick={() => {
                  setAddFormOpen(true)
                  setAddError(null)
                }}
              >
                {t('settings.models.providers.addCustom')}
              </SettingsButton>
            )}
          </>
        }
      >
        {catalogRefreshError && (
          <SettingsBanner tone="danger">{catalogRefreshError}</SettingsBanner>
        )}

        {addFormOpen && (
          <form
            className={css.itemEditor}
            data-testid="add-custom-provider-form"
            onSubmit={e => {
              void handleAddCustomProvider(e)
            }}
          >
            {addError && <SettingsBanner tone="danger">{addError}</SettingsBanner>}
            <div className={css.fieldGrid}>
              <div className={css.fieldCell}>
                <label className={css.fieldCellLabel} htmlFor={newProviderIdInputId}>
                  {t('settings.models.providers.providerId')}
                </label>
                <SettingsInput
                  id={newProviderIdInputId}
                  mono
                  required
                  value={newProviderId}
                  disabled={addingProvider}
                  placeholder={t('settings.models.providers.providerIdPlaceholder')}
                  onChange={e => setNewProviderId(e.target.value)}
                />
              </div>
              <div className={css.fieldCell}>
                <label className={css.fieldCellLabel} htmlFor={newProtocolSelectId}>
                  {t('settings.models.providers.protocol')}
                </label>
                <SettingsSelect
                  id={newProtocolSelectId}
                  mono
                  value={newProtocol}
                  disabled={addingProvider}
                  onChange={e => setNewProtocol(e.target.value)}
                >
                  {state.protocolChoices.map(choice => (
                    <option key={choice} value={choice}>
                      {choice}
                    </option>
                  ))}
                </SettingsSelect>
              </div>
            </div>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={newBaseUrlInputId}>
                {t('settings.models.providers.baseUrl')}
              </label>
              <SettingsInput
                id={newBaseUrlInputId}
                type="url"
                mono
                value={newBaseUrl}
                disabled={addingProvider}
                placeholder={t('settings.models.providers.baseUrlPlaceholder')}
                onChange={e => setNewBaseUrl(e.target.value)}
              />
            </div>
            <SettingsRow
              label={t('settings.models.providers.allowUnauthenticated')}
              helpTip={t('settings.models.providers.allowUnauthenticatedHint')}
              htmlFor={newAllowUnauthId}
              control={
                <SettingsToggle
                  id={newAllowUnauthId}
                  checked={newAllowUnauth}
                  disabled={addingProvider}
                  ariaLabel={t('settings.models.providers.allowUnauthenticated')}
                  data-testid="add-provider-allow-unauthenticated"
                  onChange={setNewAllowUnauth}
                />
              }
            />
            <div className={css.inlineActionRow}>
              <SettingsButton
                size="sm"
                variant="primary"
                type="submit"
                disabled={addingProvider || !newProviderId.trim()}
              >
                {addingProvider ? t('settings.common.saving') : t('settings.common.add')}
              </SettingsButton>
              <SettingsButton
                size="sm"
                variant="ghost"
                disabled={addingProvider}
                data-testid="add-custom-provider-cancel-btn"
                onClick={() => {
                  setAddFormOpen(false)
                  setAddError(null)
                }}
              >
                {t('settings.common.cancel')}
              </SettingsButton>
            </div>
          </form>
        )}

        {effectiveProviders.length > 0 && (
          <div className={css.filterToolbar}>
            <div className={css.filterQueryBox}>
              <SettingsInput
                id={providerSearchId}
                type="search"
                value={providerQuery}
                onChange={e => setProviderQuery(e.target.value)}
                placeholder={t('settings.models.providers.searchPlaceholder')}
                aria-label={t('settings.models.providers.searchPlaceholder')}
                data-testid="settings-providers-search"
              />
            </div>
          </div>
        )}

        {effectiveProviders.length === 0 && state.status !== 'loading' ? (
          <SettingsEmptyState message={t('settings.models.providers.empty')} />
        ) : configuredRows.length === 0 && unconfiguredRows.length === 0 ? (
          <SettingsEmptyState message={t('settings.models.providers.noMatches')} />
        ) : (
          <>
            {configuredRows.length > 0 && (
              <div className={css.compactCardGrid} data-testid="settings-providers-configured-grid">
                {configuredRows.map(row => (
                  <ProviderRowEditor
                    key={row.provider}
                    row={row}
                    allProviders={effectiveProviders}
                    catalogGroups={state.catalogGroups}
                    catalogLoaded={state.catalogLoaded}
                    mergedAccountRow={
                      row.provider === 'deepseek-official' || row.settingsNs === 'llm-deepseek'
                        ? mergedDeepSeekAccountRow
                        : undefined
                    }
                    displayName={formatProviderDisplayName(row.provider, row.displayName, row.declared)}
                    unconfiguredBuiltin={false}
                    dormantDeepSeekClone={isDormantOfficialDeepSeekClone(row, effectiveProviders)}
                    duplicateOfficialDeepSeek={isDuplicateOfficialDeepSeek(row, effectiveProviders)}
                    deepSeekAccount={state.deepSeekAccount}
                    writable={state.writable}
                    protocolChoices={state.protocolChoices}
                    expanded={expandedProviderId === row.provider}
                    catalogEpoch={catalogEpoch}
                    keyDraftVersion={keyDraftVersionByProvider[row.provider] ?? 0}
                    clearedKeyDraftVersion={clearedKeyDraftVersionByProvider[row.provider] ?? 0}
                    onBumpKeyDraftVersion={bumpKeyDraftVersion}
                    onBaseUrlDirtyChange={handleBaseUrlDirtyChange}
                    hasCachedDiscoveryForKey={hasCachedDiscoveryForKey}
                    discovering={
                      activePicker?.providerId === row.provider && activePicker.loading
                    }
                    externalError={providerErrorsById[row.provider] ?? null}
                    onClearExternalError={() => clearProviderError(row.provider)}
                    onToggleExpand={() =>
                      setExpandedProvider(prev =>
                        prev?.providerId === row.provider
                          ? null
                          : { providerId: row.provider, section: 'configured' },
                      )
                    }
                    onEnqueueConfigPatch={enqueueProviderConfigPatch}
                    onEnqueueModelIntent={enqueueProviderModelIntent}
                    onEnqueueSetApiKey={enqueueSetApiKey}
                    onEnqueueUnsetApiKey={enqueueUnsetApiKey}
                    onEnqueueRemoveProvider={enqueueRemoveProvider}
                    onOpenModelPicker={handleOpenModelPicker}
                    onStartDeepSeekSignIn={adapter.models.startDeepSeekSignIn}
                    onCancelDeepSeekSignIn={adapter.models.cancelDeepSeekSignIn}
                    onSignOutDeepSeek={adapter.models.signOutDeepSeek}
                    onSaved={onSaved}
                    onClearSaved={onClearSaved}
                    t={t}
                  />
                ))}
              </div>
            )}

            {unconfiguredRows.length > 0 && (
              <SettingsDisclosure
                label={t('settings.models.providers.moreBuiltins', {
                  count: unconfiguredRows.length,
                })}
                open={builtinsExpanded}
                onToggle={next => {
                  setBuiltinsOpenOverride(next)
                  if (!next) {
                    setExpandedProvider(prev => (prev?.section === 'builtin' ? null : prev))
                  }
                }}
                data-testid="settings-providers-builtin-disclosure"
              >
                <div className={css.compactCardGrid} data-testid="settings-providers-builtin-grid">
                  {unconfiguredRows.map(row => (
                    <ProviderRowEditor
                      key={row.provider}
                      row={row}
                      allProviders={effectiveProviders}
                      catalogGroups={state.catalogGroups}
                      catalogLoaded={state.catalogLoaded}
                      mergedAccountRow={
                        row.provider === 'deepseek-official' || row.settingsNs === 'llm-deepseek'
                          ? mergedDeepSeekAccountRow
                          : undefined
                      }
                      displayName={formatProviderDisplayName(
                        row.provider,
                        row.displayName,
                        row.declared,
                      )}
                      unconfiguredBuiltin={
                        !isConfiguredOrCustomProvider(row, state.deepSeekAccount) ||
                        isShadowedByActiveOfficialProvider(row, effectiveProviders)
                      }
                      dormantDeepSeekClone={isDormantOfficialDeepSeekClone(row, effectiveProviders)}
                      duplicateOfficialDeepSeek={isDuplicateOfficialDeepSeek(row, effectiveProviders)}
                      deepSeekAccount={state.deepSeekAccount}
                      writable={state.writable}
                      protocolChoices={state.protocolChoices}
                      expanded={expandedProviderId === row.provider}
                      catalogEpoch={catalogEpoch}
                      keyDraftVersion={keyDraftVersionByProvider[row.provider] ?? 0}
                      clearedKeyDraftVersion={clearedKeyDraftVersionByProvider[row.provider] ?? 0}
                      onBumpKeyDraftVersion={bumpKeyDraftVersion}
                      onBaseUrlDirtyChange={handleBaseUrlDirtyChange}
                      hasCachedDiscoveryForKey={hasCachedDiscoveryForKey}
                      discovering={
                        activePicker?.providerId === row.provider && activePicker.loading
                      }
                      externalError={providerErrorsById[row.provider] ?? null}
                      onClearExternalError={() => clearProviderError(row.provider)}
                      onToggleExpand={() =>
                        setExpandedProvider(prev =>
                          prev?.providerId === row.provider
                            ? null
                            : { providerId: row.provider, section: 'builtin' },
                        )
                      }
                      onEnqueueConfigPatch={enqueueProviderConfigPatch}
                      onEnqueueModelIntent={enqueueProviderModelIntent}
                      onEnqueueSetApiKey={enqueueSetApiKey}
                      onEnqueueUnsetApiKey={enqueueUnsetApiKey}
                      onEnqueueRemoveProvider={enqueueRemoveProvider}
                      onOpenModelPicker={handleOpenModelPicker}
                      onStartDeepSeekSignIn={adapter.models.startDeepSeekSignIn}
                      onCancelDeepSeekSignIn={adapter.models.cancelDeepSeekSignIn}
                      onSignOutDeepSeek={adapter.models.signOutDeepSeek}
                      onSaved={onSaved}
                      onClearSaved={onClearSaved}
                      t={t}
                    />
                  ))}
                </div>
              </SettingsDisclosure>
            )}
          </>
        )}
      </SettingsCard>

      {/* 4. Portal Model Catalog Picker Modal */}
      <ModelCatalogPickerModal
        open={Boolean(activePicker && activePickerRow)}
        providerId={activePicker?.providerId ?? ''}
        providerDisplayName={
          activePickerRow
            ? formatProviderDisplayName(
                activePickerRow.provider,
                activePickerRow.displayName,
                activePickerRow.declared,
              )
            : ''
        }
        candidates={activePickerCandidates}
        selectedModels={activePickerRow?.models ?? []}
        loading={Boolean(activePicker?.loading)}
        error={activePicker?.error ?? null}
        writable={Boolean(
          state.writable && activePickerRow?.editable !== false && !activePicker?.loading,
        )}
        formatGroupLabel={formatPickerGroupLabel}
        onToggleModel={handlePickerToggleModel}
        onAddBatchModels={handlePickerAddBatchModels}
        onRediscover={() => {
          if (activePicker && activePickerRow) {
            // P1-02 / P2-05 / P2-06: Always rediscover using strictly the fresh committed row
            // endpoint/protocol, real parent-scoped draft key version, and bound key origin check.
            const liveKeyVersion =
              keyDraftVersionByProviderRef.current[activePickerRow.provider] ??
              activePicker.keyDraftVersion
            void runPickerDiscovery(activePickerRow, activePicker.cacheKey, {
              ...(activePicker.lastOpts.apiKey
                ? {
                    apiKey: activePicker.lastOpts.apiKey,
                    apiKeyOrigin: activePicker.lastKeyOrigin,
                  }
                : {}),
              keyDraftVersion: liveKeyVersion,
              fromRediscover: true,
            })
          }
        }}
        onClose={() => {
          pickerDiscoverySeqRef.current += 1
          setActivePicker(null)
        }}
        t={t}
      />
    </div>
  )
}
