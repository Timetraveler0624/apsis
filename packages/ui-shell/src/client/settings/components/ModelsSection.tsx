import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import type { ApsisModelSlotViewLike } from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import type {
  SettingsModelCatalogGroup,
  SettingsProviderModelEntry,
  SettingsProviderRow,
} from '../types.js'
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
  settingsControlsCss as css,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

const ROUTE_DELIMITER = '::'

export type SettingsProvidersFilter = 'configured' | 'all'

/**
 * Collapses long runs of bullet/asterisk masking characters from full-length credential previews
 * (e.g. 73-char OpenRouter keys) into a compact 4-dot ellipsis so badges stay scannable and never
 * overflow provider cards or expose raw secret length.
 */
export function formatCompactMaskedKey(masked: string): string {
  return masked.replace(/[•*]{5,}/gu, '••••')
}

/**
 * Classifies whether a provider row is already active, configured, custom-added,
 * or carrying models/custom endpoints/diagnostics so it surfaces upfront ahead of
 * unconfigured built-in providers.
 */
export function isConfiguredOrCustomProvider(row: SettingsProviderRow): boolean {
  return (
    row.active ||
    row.keyConfigured ||
    row.removable ||
    row.models.length > 0 ||
    Boolean(row.baseURL && row.baseURL !== row.defaultBaseURL) ||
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
    row.removable ||
    row.models.length > 0 ||
    Boolean(row.error) ||
    row.settingsNs !== 'llm-pi-ai'
  ) {
    return false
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

function matchesProviderQuery(row: SettingsProviderRow, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  if (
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

interface ProviderRowEditorProps {
  readonly row: SettingsProviderRow
  readonly writable: boolean
  readonly protocolChoices: readonly string[]
  readonly expanded: boolean
  readonly onToggleExpand: () => void
  readonly onSaveConfig: (
    providerId: string,
    patch: {
      readonly baseURL?: string
      readonly api?: string
      readonly models?: readonly SettingsProviderModelEntry[]
      readonly expectedRevision?: number
    },
  ) => Promise<void>
  readonly onRemoveProvider: (providerId: string) => Promise<void>
  readonly onSetApiKey: (ref: string, value: string, providerId: string) => Promise<void>
  readonly onUnsetApiKey: (ref: string) => Promise<void>
  readonly onDiscoverModels: (
    row: SettingsProviderRow,
    opts: {
      readonly baseURL?: string
      readonly api?: string
      readonly apiKey?: string
      readonly expectedRevision?: number
    },
  ) => Promise<number>
  readonly t: ShellTranslate
}

function ProviderRowEditor({
  row,
  writable,
  protocolChoices,
  expanded,
  onToggleExpand,
  onSaveConfig,
  onRemoveProvider,
  onSetApiKey,
  onUnsetApiKey,
  onDiscoverModels,
  t,
}: ProviderRowEditorProps): ReactNode {
  const keyInputId = useId()
  const baseUrlInputId = useId()
  const protocolSelectId = useId()
  const addModelInputId = useId()

  const [keyDraft, setKeyDraft] = useState('')
  const [baseUrlDraft, setBaseUrlDraft] = useState(row.baseURL ?? '')
  const [apiDraft, setApiDraft] = useState(row.api ?? protocolChoices[0] ?? 'openai-completions')
  const [newModelDraft, setNewModelDraft] = useState('')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{
    readonly tone: 'info' | 'success' | 'danger'
    readonly text: string
  } | null>(null)

  useEffect(() => {
    setBaseUrlDraft(row.baseURL ?? '')
  }, [row.baseURL])

  useEffect(() => {
    if (row.api) {
      setApiDraft(row.api)
    }
  }, [row.api])

  const keyRef = row.apiKeyEnv || row.derivedKeyRef
  const isDeepSeekAccount = row.provider === 'deepseek-account'
  const rowEditable = writable && row.editable !== false && !isDeepSeekAccount
  const supportsProtocol =
    row.settingsNs !== 'llm-deepseek' &&
    (row.declared !== false || row.removable || Boolean(row.api))
  const supportsDiscovery = row.settingsNs === 'llm-pi-ai'
  const showProviderIdTag = row.displayName.toLowerCase() !== row.provider.toLowerCase()
  const isFileStoredKey = row.keyConfigured && (!row.keySource || row.keySource === 'file')
  const isEnvKey = row.keyConfigured && row.keySource === 'env'
  const isDotenvKey =
    row.keyConfigured && (row.keySource === 'project-env' || row.keySource === 'user-env')
  const activeMissingKey =
    row.active &&
    !isDeepSeekAccount &&
    !row.keyConfigured &&
    Boolean(
      row.apiKeyEnv ||
        row.settingsNs === 'llm-deepseek' ||
        (row.nativeAuthEnv && row.nativeAuthEnv.length > 0),
    )
  const canQuickEnable =
    !row.active &&
    row.keyConfigured &&
    rowEditable &&
    row.settingsNs === 'llm-pi-ai' &&
    row.settingsPath.length > 0
  const effectiveModelCount =
    row.models.length > 0 ? row.models.length : (row.catalogModelCount ?? 0)
  const wasExpandedRef = useRef(false)
  const syncRevisionAfterSelfSaveRef = useRef(false)
  const editStartRevisionRef = useRef<number | undefined>(row.revision)

  useEffect(() => {
    if (expanded && !wasExpandedRef.current) {
      // Snapshot revision once when opening the editor so concurrent edits trigger conflict checks.
      editStartRevisionRef.current = row.revision
      syncRevisionAfterSelfSaveRef.current = false
    } else if (!expanded) {
      syncRevisionAfterSelfSaveRef.current = false
    } else if (syncRevisionAfterSelfSaveRef.current) {
      editStartRevisionRef.current = row.revision
      syncRevisionAfterSelfSaveRef.current = false
    }
    wasExpandedRef.current = expanded
  }, [expanded, row.revision])

  const runAction = async (name: string, fn: () => Promise<void>): Promise<void> => {
    setBusyAction(name)
    setFeedback(null)
    try {
      await fn()
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: `${t('settings.common.errorPrefix')}: ${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setBusyAction(null)
    }
  }

  const handleSaveKey = async (): Promise<void> => {
    const trimmed = keyDraft.trim()
    if (!trimmed) return
    await runAction('save-key', async () => {
      syncRevisionAfterSelfSaveRef.current = true
      await onSetApiKey(keyRef, trimmed, row.provider)
      setKeyDraft('')
      setFeedback({ tone: 'success', text: t('settings.common.saved') })
    })
  }

  const handleClearKey = async (): Promise<void> => {
    await runAction('clear-key', async () => {
      await onUnsetApiKey(keyRef)
      setKeyDraft('')
      setFeedback({ tone: 'info', text: t('settings.models.providers.keyMissing') })
    })
  }

  const handleSaveConfig = async (): Promise<void> => {
    await runAction('save-config', async () => {
      syncRevisionAfterSelfSaveRef.current = true
      const trimmedBaseUrl = baseUrlDraft.trim()
      const currentBaseUrl = row.baseURL ?? ''
      await onSaveConfig(row.provider, {
        ...(trimmedBaseUrl !== currentBaseUrl ? { baseURL: trimmedBaseUrl } : {}),
        ...(supportsProtocol && apiDraft !== (row.api ?? '') ? { api: apiDraft } : {}),
        ...(editStartRevisionRef.current !== undefined
          ? { expectedRevision: editStartRevisionRef.current }
          : {}),
      })
      setFeedback({ tone: 'success', text: t('settings.common.saved') })
    })
  }

  const handleEnableProvider = async (): Promise<void> => {
    await runAction('enable-provider', async () => {
      syncRevisionAfterSelfSaveRef.current = true
      await onSaveConfig(row.provider, {
        ...(editStartRevisionRef.current !== undefined
          ? { expectedRevision: editStartRevisionRef.current }
          : {}),
      })
      setFeedback({ tone: 'success', text: t('settings.common.saved') })
    })
  }

  const handleDiscover = async (): Promise<void> => {
    await runAction('discover', async () => {
      syncRevisionAfterSelfSaveRef.current = true
      const count = await onDiscoverModels(row, {
        ...(baseUrlDraft.trim() ? { baseURL: baseUrlDraft.trim() } : {}),
        ...(supportsProtocol ? { api: apiDraft } : {}),
        ...(keyDraft.trim() ? { apiKey: keyDraft.trim() } : {}),
        ...(editStartRevisionRef.current !== undefined
          ? { expectedRevision: editStartRevisionRef.current }
          : {}),
      })
      setFeedback({
        tone: 'success',
        text: t('settings.models.providers.discoveredCount', { count }),
      })
    })
  }

  const handleAddModel = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const id = newModelDraft.trim()
    if (!id) return
    if (row.models.some(m => m.id === id)) {
      setNewModelDraft('')
      return
    }
    await runAction('add-model', async () => {
      syncRevisionAfterSelfSaveRef.current = true
      await onSaveConfig(row.provider, {
        models: [...row.models, { id, name: id }],
        ...(editStartRevisionRef.current !== undefined
          ? { expectedRevision: editStartRevisionRef.current }
          : {}),
      })
      setNewModelDraft('')
      setFeedback({ tone: 'success', text: t('settings.common.saved') })
    })
  }

  const handleRemoveModel = async (modelId: string): Promise<void> => {
    await runAction(`remove-model:${modelId}`, async () => {
      syncRevisionAfterSelfSaveRef.current = true
      await onSaveConfig(row.provider, {
        models: row.models.filter(m => m.id !== modelId),
        ...(editStartRevisionRef.current !== undefined
          ? { expectedRevision: editStartRevisionRef.current }
          : {}),
      })
    })
  }

  const handleRemoveProvider = async (): Promise<void> => {
    await runAction('remove-provider', async () => {
      await onRemoveProvider(row.provider)
    })
  }

  const handleCardHeaderClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (row.editable === false || isDeepSeekAccount) return
    const target = event.target as { closest?: (selector: string) => unknown } | null
    if (target?.closest?.('button, a, input, select, textarea')) return
    onToggleExpand()
  }

  const endpointDisplay = row.baseURL || row.defaultBaseURL
  const isCustomProvider = row.removable
  const statusTone = isDeepSeekAccount
    ? 'success'
    : activeMissingKey
      ? 'warn'
      : row.active
        ? 'success'
        : 'neutral'
  const statusLabel = isDeepSeekAccount
    ? t('settings.models.providers.accountSignedIn')
    : activeMissingKey
      ? t('settings.models.providers.statusNeedsKey')
      : row.active
        ? t('settings.models.providers.statusActive')
        : t('settings.models.providers.statusInactive')
  const keyBadgeLabel = isEnvKey
    ? t('settings.models.providers.keyEnv')
    : isDotenvKey
      ? t('settings.models.providers.keyDotenv')
      : row.keyConfigured
        ? row.keyMasked
          ? formatCompactMaskedKey(row.keyMasked)
          : t('settings.models.providers.keyStored')
        : t('settings.models.providers.keyMissing')
  const keyDescription = isEnvKey
    ? t('settings.models.providers.apiKeyRefEnvHint', { ref: keyRef })
    : isDotenvKey
      ? t('settings.models.providers.apiKeyRefDotenvHint', { ref: keyRef })
      : t('settings.models.providers.apiKeyRef', { ref: keyRef })

  return (
    <div
      className={expanded ? `${css.compactCard} ${css.compactCardExpanded}` : css.compactCard}
      data-apsis-provider-row={row.provider}
      data-provider-expanded={expanded ? 'true' : 'false'}
    >
      <div
        className={
          row.editable !== false && !isDeepSeekAccount
            ? `${css.compactCardHead} ${css.compactCardHeadInteractive}`
            : css.compactCardHead
        }
        onClick={handleCardHeaderClick}
      >
        <div className={css.compactCardTitleGroup}>
          <span className={css.compactCardTitle} title={row.displayName}>
            {row.displayName}
          </span>
          <SettingsBadge tone={statusTone} dot>
            {statusLabel}
          </SettingsBadge>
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
          {isDeepSeekAccount ? (
            <SettingsBadge tone="neutral">
              {t('settings.models.providers.accountAuth')}
            </SettingsBadge>
          ) : row.editable === false ? (
            <SettingsBadge tone="neutral">{t('settings.common.readOnly')}</SettingsBadge>
          ) : (
            <SettingsButton
              size="sm"
              variant={expanded ? 'default' : 'ghost'}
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

      <div className={css.compactCardMeta}>
        {!isDeepSeekAccount && (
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
        {expanded && showProviderIdTag && <span className={css.inlineCode}>{row.provider}</span>}
      </div>

      {expanded && endpointDisplay && (
        <span className={css.compactCardSub} title={endpointDisplay}>
          {endpointDisplay}
        </span>
      )}

      {row.error && <SettingsBanner tone="warn">{row.error}</SettingsBanner>}

      {expanded && row.editable !== false && !isDeepSeekAccount && (
        <div className={css.itemEditor} data-testid={`provider-editor-${row.provider}`}>
          {feedback && <SettingsBanner tone={feedback.tone}>{feedback.text}</SettingsBanner>}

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
                  value={keyDraft}
                  disabled={!row.keyWritable || busyAction !== null}
                  placeholder={t('settings.models.providers.apiKeyPlaceholder')}
                  onChange={e => setKeyDraft(e.target.value)}
                />
                <SettingsButton
                  size="sm"
                  variant="primary"
                  disabled={!row.keyWritable || !keyDraft.trim() || busyAction !== null}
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
                    variant="ghost"
                    disabled={!row.keyWritable || busyAction !== null}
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

          {/* Base URL & Protocol */}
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
                disabled={!rowEditable || busyAction !== null}
                placeholder={
                  row.defaultBaseURL || t('settings.models.providers.baseUrlPlaceholder')
                }
                onChange={e => setBaseUrlDraft(e.target.value)}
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
                  disabled={!rowEditable || busyAction !== null}
                  onChange={e => setApiDraft(e.target.value)}
                >
                  {protocolChoices.map(choice => (
                    <option key={choice} value={choice}>
                      {choice}
                    </option>
                  ))}
                  {!protocolChoices.includes(apiDraft) && (
                    <option value={apiDraft}>{apiDraft}</option>
                  )}
                </SettingsSelect>
              </div>
            )}
          </div>

          <div className={css.inlineActionRow}>
            <SettingsButton
              size="sm"
              disabled={!rowEditable || busyAction !== null}
              onClick={() => {
                void handleSaveConfig()
              }}
            >
              {busyAction === 'save-config'
                ? t('settings.common.saving')
                : t('settings.models.providers.saveConfig')}
            </SettingsButton>

            {supportsDiscovery && (
              <SettingsButton
                size="sm"
                disabled={busyAction !== null}
                data-testid={`provider-discover-${row.provider}`}
                onClick={() => {
                  void handleDiscover()
                }}
              >
                {busyAction === 'discover'
                  ? t('settings.models.providers.discovering')
                  : t('settings.models.providers.discover')}
              </SettingsButton>
            )}

            {row.removable && (
              <SettingsButton
                size="sm"
                variant="danger"
                disabled={!rowEditable || busyAction !== null}
                onClick={() => {
                  void handleRemoveProvider()
                }}
              >
                {t('settings.models.providers.removeCustom')}
              </SettingsButton>
            )}
          </div>

          {/* Model list + manual add */}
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
              disabled={!rowEditable || busyAction !== null}
              placeholder={t('settings.models.providers.addModelPlaceholder')}
              aria-label={t('settings.models.providers.addModel')}
              onChange={e => setNewModelDraft(e.target.value)}
            />
            <SettingsButton
              size="sm"
              type="submit"
              disabled={!rowEditable || !newModelDraft.trim() || busyAction !== null}
            >
              {t('settings.models.providers.addModel')}
            </SettingsButton>
          </form>

          {row.models.length > 0 ? (
            <div className={css.chipList}>
              {row.models.map(model => (
                <span key={model.id} className={css.chip}>
                  <span>{model.id}</span>
                  {rowEditable && (
                    <button
                      type="button"
                      className={css.chipRemove}
                      disabled={busyAction !== null}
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
          ) : (
            <span className={css.itemSub}>
              {(row.catalogModelCount ?? 0) > 0
                ? t('settings.models.providers.catalogInheritedHint', {
                    count: row.catalogModelCount ?? 0,
                  })
                : supportsDiscovery
                  ? t('settings.models.providers.noModels')
                  : t('settings.models.providers.noModelsManualOnly')}
            </span>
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
  readonly writable: boolean
  readonly disabled: boolean
  readonly onChange: (route: { readonly provider: string; readonly model: string }) => void
  readonly t: ShellTranslate
}

function AuxiliarySlotSelect({
  id,
  slot,
  groups,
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
      value={currentVal}
      disabled={!writable || disabled}
      data-testid={`aux-slot-${slot.slotId}`}
      onChange={e => onChange(decodeRouteValue(e.target.value))}
    >
      <option value="">{t('settings.common.followDefault')}</option>
      {!hasCurrentInGroups && slot.configured && (
        <option value={currentVal}>
          {`${slot.configured.provider} / ${slot.configured.model}`}
        </option>
      )}
      {groups.map(group => (
        <optgroup key={group.id} label={group.name}>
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

export function ModelsSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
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
  const [providerFilter, setProviderFilter] = useState<SettingsProvidersFilter>('all')
  const [builtinsOpenOverride, setBuiltinsOpenOverride] = useState<boolean | null>(null)
  const [addFormOpen, setAddFormOpen] = useState(false)
  const [newProviderId, setNewProviderId] = useState('')
  const [newBaseUrl, setNewBaseUrl] = useState('')
  const [newProtocol, setNewProtocol] = useState(
    state.protocolChoices[0] ?? 'openai-completions',
  )
  const [addingProvider, setAddingProvider] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [slotFilter, setSlotFilter] = useState('')
  const [slotSaving, setSlotSaving] = useState<'organizer' | 'judge' | 'self-cognition' | null>(null)
  const [slotError, setSlotError] = useState<string | null>(null)

  const providerSearchId = useId()
  const newProviderIdInputId = useId()
  const newBaseUrlInputId = useId()
  const newProtocolSelectId = useId()
  const organizerSelectId = useId()
  const judgeSelectId = useId()
  const selfModelSelectId = useId()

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

  const normalizedProviderQuery = providerQuery.trim().toLowerCase()
  const hasProviderQuery = normalizedProviderQuery.length > 0

  const allConfiguredCount = useMemo(
    () =>
      state.providers.filter(
        row =>
          isConfiguredOrCustomProvider(row) &&
          !isShadowedByActiveOfficialProvider(row, state.providers),
      ).length,
    [state.providers],
  )

  const { configuredRows, unconfiguredRows } = useMemo(() => {
    const configured: SettingsProviderRow[] = []
    const unconfigured: SettingsProviderRow[] = []
    for (const row of state.providers) {
      if (!matchesProviderQuery(row, normalizedProviderQuery)) continue
      const isPinnedExpanded = expandedProvider?.providerId === row.provider
      if (isPinnedExpanded && expandedProvider.section === 'builtin' && providerFilter === 'all') {
        // Keep an expanded built-in card pinned in place while editing so saving an API key
        // never unmounts ProviderRowEditor and wipes unsaved baseURL/protocol/model drafts.
        unconfigured.push(row)
      } else if (isPinnedExpanded && expandedProvider.section === 'configured') {
        configured.push(row)
      } else if (
        isConfiguredOrCustomProvider(row) &&
        !isShadowedByActiveOfficialProvider(row, state.providers)
      ) {
        configured.push(row)
      } else {
        unconfigured.push(row)
      }
    }
    return { configuredRows: configured, unconfiguredRows: unconfigured }
  }, [expandedProvider, normalizedProviderQuery, providerFilter, state.providers])

  const hasPinnedBuiltinExpanded =
    providerFilter === 'all' &&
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

  const filteredCatalogGroups = useMemo<readonly SettingsModelCatalogGroup[]>(() => {
    const q = slotFilter.trim().toLowerCase()
    if (!q) return state.catalogGroups
    const out: SettingsModelCatalogGroup[] = []
    for (const group of state.catalogGroups) {
      const groupHit =
        group.id.toLowerCase().includes(q) || group.name.toLowerCase().includes(q)
      const matchedModels = groupHit
        ? group.models
        : group.models.filter(
            m => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
          )
      if (matchedModels.length > 0) {
        out.push({ ...group, models: matchedModels })
      }
    }
    return out
  }, [slotFilter, state.catalogGroups])

  const handleAddCustomProvider = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const id = newProviderId.trim()
    if (!id) return
    setAddingProvider(true)
    setAddError(null)
    try {
      await adapter.models.addCustomProvider(id, {
        api: newProtocol,
        ...(newBaseUrl.trim() ? { baseURL: newBaseUrl.trim() } : {}),
      })
      setNewProviderId('')
      setNewBaseUrl('')
      setProviderQuery('')
      setAddFormOpen(false)
      setExpandedProvider({ providerId: id, section: 'configured' })
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err))
    } finally {
      setAddingProvider(false)
    }
  }

  const handleDiscoverAndMerge = async (
    row: SettingsProviderRow,
    opts: {
      readonly baseURL?: string
      readonly api?: string
      readonly apiKey?: string
      readonly expectedRevision?: number
    },
  ): Promise<number> => {
    const discovered = await adapter.models.discoverModels(row.settingsNs, {
      provider: row.provider,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.api ? { api: opts.api } : {}),
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      apiKeyEnv: row.apiKeyEnv || row.derivedKeyRef,
    })
    if (discovered.length > 0 && state.writable && row.editable !== false) {
      const existingIds = new Set(row.models.map(m => m.id))
      const merged: SettingsProviderModelEntry[] = [...row.models]
      for (const item of discovered) {
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id)
          merged.push({
            id: item.id,
            ...(item.name ? { name: item.name } : {}),
            ...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
            ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
            ...(item.maxTokens !== undefined ? { maxTokens: item.maxTokens } : {}),
          })
        }
      }
      await adapter.models.saveProviderConfig(row.provider, {
        models: merged,
        ...(opts.expectedRevision !== undefined ? { expectedRevision: opts.expectedRevision } : {}),
      })
    }
    return discovered.length
  }

  const handleSlotChange = async (
    slotId: 'organizer' | 'judge',
    route: { readonly provider: string; readonly model: string },
  ): Promise<void> => {
    setSlotSaving(slotId)
    setSlotError(null)
    try {
      await adapter.models.setAuxiliarySlot(slotId, route)
    } catch (err) {
      setSlotError(err instanceof Error ? err.message : String(err))
    } finally {
      setSlotSaving(null)
    }
  }

  const handleSelfCognitionModeChange = async (
    nextMode: 'follow_agent_primary' | 'custom',
  ): Promise<void> => {
    setSlotSaving('self-cognition')
    setSlotError(null)
    try {
      await adapter.memory.updateMemoryField('selfCognitionModel', {
        mode: nextMode,
        provider: nextMode === 'custom' ? selfCognitionModel.provider : '',
        model: nextMode === 'custom' ? selfCognitionModel.model : '',
      })
    } catch (err) {
      setSlotError(err instanceof Error ? err.message : String(err))
    } finally {
      setSlotSaving(null)
    }
  }

  const handleSelfCognitionPick = async (raw: string): Promise<void> => {
    if (!raw) return
    const decoded = decodeRouteValue(raw)
    if (!decoded.provider || !decoded.model) return
    setSlotSaving('self-cognition')
    setSlotError(null)
    try {
      await adapter.memory.updateMemoryField('selfCognitionModel', {
        mode: 'custom',
        provider: decoded.provider,
        model: decoded.model,
      })
    } catch (err) {
      setSlotError(err instanceof Error ? err.message : String(err))
    } finally {
      setSlotSaving(null)
    }
  }

  const currentSelfModelKey =
    selfCognitionModel.provider && selfCognitionModel.model
      ? encodeRouteValue(selfCognitionModel.provider, selfCognitionModel.model)
      : ''

  const hasCurrentSelfModelInCatalog = useMemo(() => {
    if (!currentSelfModelKey) return true
    for (const group of filteredCatalogGroups) {
      for (const m of group.models) {
        if (encodeRouteValue(group.id, m.id) === currentSelfModelKey) return true
      }
    }
    return false
  }, [currentSelfModelKey, filteredCatalogGroups])

  const totalCatalogModels = state.catalogGroups.reduce((acc, g) => acc + g.models.length, 0)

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

      {/* 1. LLM Providers */}
      <SettingsCard
        title={t('settings.models.providers.title')}
        actions={
          <SettingsButton
            size="sm"
            disabled={!state.writable}
            data-testid="add-custom-provider-btn"
            onClick={() => {
              setAddFormOpen(prev => !prev)
              setAddError(null)
            }}
          >
            {addFormOpen ? t('settings.common.cancel') : t('settings.models.providers.addCustom')}
          </SettingsButton>
        }
      >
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

        {state.providers.length > 0 && (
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
            <SettingsSegment<SettingsProvidersFilter>
              compact
              value={providerFilter}
              onChange={next => {
                setProviderFilter(next)
                if (next === 'configured') {
                  setExpandedProvider(prev => (prev?.section === 'builtin' ? null : prev))
                }
              }}
              ariaLabel={t('settings.models.providers.title')}
              data-testid="settings-providers-filter"
              options={[
                {
                  value: 'all',
                  label: t('settings.models.providers.filterAll', {
                    count: state.providers.length,
                  }),
                },
                {
                  value: 'configured',
                  label: t('settings.models.providers.filterConfigured', {
                    count: allConfiguredCount,
                  }),
                },
              ]}
            />
          </div>
        )}

        {state.providers.length === 0 && state.status !== 'loading' ? (
          <SettingsEmptyState message={t('settings.models.providers.empty')} />
        ) : providerFilter === 'configured' && configuredRows.length === 0 ? (
          <SettingsEmptyState
            message={
              hasProviderQuery
                ? t('settings.models.providers.noMatches')
                : t('settings.models.providers.noConfigured')
            }
          />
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
                    writable={state.writable}
                    protocolChoices={state.protocolChoices}
                    expanded={expandedProviderId === row.provider}
                    onToggleExpand={() =>
                      setExpandedProvider(prev =>
                        prev?.providerId === row.provider
                          ? null
                          : { providerId: row.provider, section: 'configured' },
                      )
                    }
                    onSaveConfig={(providerId, patch) =>
                      adapter.models.saveProviderConfig(providerId, patch)
                    }
                    onRemoveProvider={async providerId => {
                      await adapter.models.removeProviderConfig(providerId)
                      setExpandedProvider(prev => (prev?.providerId === providerId ? null : prev))
                    }}
                    onSetApiKey={(ref, value, providerId) =>
                      adapter.models.setApiKey(ref, value, providerId)
                    }
                    onUnsetApiKey={ref => adapter.models.unsetApiKey(ref)}
                    onDiscoverModels={handleDiscoverAndMerge}
                    t={t}
                  />
                ))}
              </div>
            )}

            {providerFilter === 'all' && unconfiguredRows.length > 0 && (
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
                      writable={state.writable}
                      protocolChoices={state.protocolChoices}
                      expanded={expandedProviderId === row.provider}
                      onToggleExpand={() =>
                        setExpandedProvider(prev =>
                          prev?.providerId === row.provider
                            ? null
                            : { providerId: row.provider, section: 'builtin' },
                        )
                      }
                      onSaveConfig={(providerId, patch) =>
                        adapter.models.saveProviderConfig(providerId, patch)
                      }
                      onRemoveProvider={async providerId => {
                        await adapter.models.removeProviderConfig(providerId)
                        setExpandedProvider(prev =>
                          prev?.providerId === providerId ? null : prev,
                        )
                      }}
                      onSetApiKey={(ref, value, providerId) =>
                        adapter.models.setApiKey(ref, value, providerId)
                      }
                      onUnsetApiKey={ref => adapter.models.unsetApiKey(ref)}
                      onDiscoverModels={handleDiscoverAndMerge}
                      t={t}
                    />
                  ))}
                </div>
              </SettingsDisclosure>
            )}
          </>
        )}
      </SettingsCard>

      {/* 2. Auxiliary Model Slots (Organizer & Judge) */}
      <SettingsCard
        title={t('settings.models.slots.title')}
        description={t('settings.models.slots.desc')}
      >
        {slotError && <SettingsBanner tone="danger">{slotError}</SettingsBanner>}

        {totalCatalogModels > 4 && (
          <SettingsInput
            type="search"
            value={slotFilter}
            placeholder={t('model.searchPlaceholder')}
            aria-label={t('model.searchPlaceholder')}
            onChange={e => setSlotFilter(e.target.value)}
          />
        )}

        <SettingsRow
          label={t('settings.models.slots.organizer')}
          description={t('settings.models.slots.organizerHint')}
          htmlFor={organizerSelectId}
          stacked
          control={
            <AuxiliarySlotSelect
              id={organizerSelectId}
              slot={state.auxiliarySlots.organizer}
              groups={filteredCatalogGroups}
              writable={state.auxiliarySlots.writable}
              disabled={slotSaving !== null}
              onChange={route => {
                void handleSlotChange('organizer', route)
              }}
              t={t}
            />
          }
        />

        <SettingsRow
          label={t('settings.models.slots.judge')}
          description={t('settings.models.slots.judgeHint')}
          htmlFor={judgeSelectId}
          stacked
          control={
            <AuxiliarySlotSelect
              id={judgeSelectId}
              slot={state.auxiliarySlots.judge}
              groups={filteredCatalogGroups}
              writable={state.auxiliarySlots.writable}
              disabled={slotSaving !== null}
              onChange={route => {
                void handleSlotChange('judge', route)
              }}
              t={t}
            />
          }
        />

        {memoryState.available && (
          <div data-testid="settings-memory-self-model">
            <SettingsRow
              label={t('settings.memory.selfModel.title')}
              description={t('settings.memory.selfModel.hint')}
              control={
                <SettingsSegment<'follow_agent_primary' | 'custom'>
                  value={selfCognitionModel.mode}
                  disabled={!memoryState.writable || slotSaving !== null}
                  ariaLabel={t('settings.memory.selfModel.title')}
                  options={[
                    {
                      value: 'follow_agent_primary',
                      label: t('settings.memory.selfModel.followPrimary'),
                    },
                    { value: 'custom', label: t('settings.memory.selfModel.custom') },
                  ]}
                  onChange={nextMode => {
                    void handleSelfCognitionModeChange(nextMode)
                  }}
                />
              }
            />

            {selfCognitionModel.mode === 'custom' && (
              <SettingsRow
                label={t('settings.memory.selfModel.custom')}
                htmlFor={selfModelSelectId}
                stacked
                control={
                  <SettingsSelect
                    id={selfModelSelectId}
                    disabled={!memoryState.writable || slotSaving !== null}
                    value={currentSelfModelKey}
                    data-testid="settings-memory-self-model-select"
                    onChange={e => {
                      void handleSelfCognitionPick(e.target.value)
                    }}
                  >
                    <option value="">{t('settings.memory.selfModel.selectPlaceholder')}</option>
                    {!hasCurrentSelfModelInCatalog && currentSelfModelKey && (
                      <option value={currentSelfModelKey}>
                        {`${selfCognitionModel.provider} / ${selfCognitionModel.model}`}
                      </option>
                    )}
                    {filteredCatalogGroups.map(group => (
                      <optgroup key={group.id} label={group.name}>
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
          </div>
        )}
      </SettingsCard>
    </div>
  )
}
