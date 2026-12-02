import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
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
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSelect,
  settingsControlsCss as css,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

const ROUTE_DELIMITER = '::'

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
  const rowEditable = writable && row.editable !== false
  const supportsProtocol = row.settingsNs !== 'llm-deepseek'
  const showProviderIdTag = row.displayName.toLowerCase() !== row.provider.toLowerCase()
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
      await onSaveConfig(row.provider, {
        baseURL: baseUrlDraft.trim(),
        ...(supportsProtocol ? { api: apiDraft } : {}),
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

  return (
    <div className={css.itemRow} data-apsis-provider-row={row.provider}>
      <div className={css.itemHeader}>
        <div className={css.itemMain}>
          <div className={css.itemTitleRow}>
            <span className={css.itemTitle}>{row.displayName}</span>
            {showProviderIdTag && <span className={css.inlineCode}>{row.provider}</span>}
            <SettingsBadge tone={row.active ? 'success' : 'neutral'} dot>
              {row.active
                ? t('settings.models.providers.statusActive')
                : t('settings.models.providers.statusInactive')}
            </SettingsBadge>
            <SettingsBadge tone={row.keyConfigured ? 'success' : 'warn'}>
              {row.keyConfigured
                ? row.keyMasked || t('settings.models.providers.keyStored')
                : t('settings.models.providers.keyMissing')}
            </SettingsBadge>
            <SettingsBadge tone="neutral">
              {t('settings.models.providers.modelsCount', { count: row.models.length })}
            </SettingsBadge>
          </div>
          {(row.baseURL || row.defaultBaseURL) && (
            <span className={css.itemSub}>{row.baseURL || row.defaultBaseURL}</span>
          )}
        </div>

        <div className={css.itemActions}>
          {row.editable === false ? (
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

      {row.error && <SettingsBanner tone="warn">{row.error}</SettingsBanner>}

      {expanded && row.editable !== false && (
        <div className={css.itemEditor} data-testid={`provider-editor-${row.provider}`}>
          {feedback && <SettingsBanner tone={feedback.tone}>{feedback.text}</SettingsBanner>}

          {/* API Key row */}
          <SettingsRow
            label={t('settings.models.providers.apiKey')}
            description={t('settings.models.providers.apiKeyRef', { ref: keyRef })}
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
                {row.keyConfigured && (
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
            <span className={css.itemSub}>{t('settings.models.providers.noModels')}</span>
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

  const [expandedProviderId, setExpandedProviderId] = useState<string | null>(null)
  const [addFormOpen, setAddFormOpen] = useState(false)
  const [newProviderId, setNewProviderId] = useState('')
  const [newBaseUrl, setNewBaseUrl] = useState('')
  const [newProtocol, setNewProtocol] = useState(
    state.protocolChoices[0] ?? 'openai-completions',
  )
  const [addingProvider, setAddingProvider] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [slotFilter, setSlotFilter] = useState('')
  const [slotSaving, setSlotSaving] = useState<'organizer' | 'judge' | null>(null)
  const [slotError, setSlotError] = useState<string | null>(null)

  const newProviderIdInputId = useId()
  const newBaseUrlInputId = useId()
  const newProtocolSelectId = useId()
  const organizerSelectId = useId()
  const judgeSelectId = useId()

  useEffect(() => {
    if (state.status === 'idle') {
      void adapter.models.load()
    }
  }, [adapter, state.status])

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
      setAddFormOpen(false)
      setExpandedProviderId(id)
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

  const formatSlotStatus = (slot: ApsisModelSlotViewLike): string | undefined => {
    if (slot.configured?.provider && slot.configured?.model) {
      return t('settings.models.slots.effectiveConfigured', {
        provider: slot.configured.provider,
        model: slot.configured.model,
      })
    }
    if (slot.effective?.provider && slot.effective?.model) {
      return t('settings.models.slots.effectiveFallback', {
        provider: slot.effective.provider,
        model: slot.effective.model,
      })
    }
    return undefined
  }

  const totalCatalogModels = state.catalogGroups.reduce((acc, g) => acc + g.models.length, 0)

  return (
    <div className={css.sectionStack} data-apsis-settings-section="models">
      <SettingsSectionHeader
        title={t('settings.models.title')}
        subtitle={t('settings.models.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={state.status === 'loading'}
            onClick={() => {
              void adapter.models.load()
            }}
          >
            {t('settings.common.refresh')}
          </SettingsButton>
        }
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

        {state.providers.length === 0 && state.status !== 'loading' ? (
          <SettingsEmptyState message={t('settings.models.providers.empty')} />
        ) : (
          <div className={css.itemList}>
            {state.providers.map(row => (
              <ProviderRowEditor
                key={row.provider}
                row={row}
                writable={state.writable}
                protocolChoices={state.protocolChoices}
                expanded={expandedProviderId === row.provider}
                onToggleExpand={() =>
                  setExpandedProviderId(prev => (prev === row.provider ? null : row.provider))
                }
                onSaveConfig={(providerId, patch) =>
                  adapter.models.saveProviderConfig(providerId, patch)
                }
                onRemoveProvider={async providerId => {
                  await adapter.models.removeProviderConfig(providerId)
                  setExpandedProviderId(prev => (prev === providerId ? null : prev))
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
          description={
            formatSlotStatus(state.auxiliarySlots.organizer) ??
            t('settings.models.slots.organizerHint')
          }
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
          description={
            formatSlotStatus(state.auxiliarySlots.judge) ?? t('settings.models.slots.judgeHint')
          }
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
      </SettingsCard>
    </div>
  )
}
