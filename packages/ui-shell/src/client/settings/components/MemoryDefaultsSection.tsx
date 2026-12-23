import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ApsisMemoryEmbeddingRuntimeStatusLike,
  ApsisModelSlotViewLike,
  ApsisSessionMemoryMode,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey } from '../../i18n.js'
import type {
  SettingsEmbeddingMode,
  SettingsMemoryEmbeddingConfig,
  SettingsModelCatalogGroup,
} from '../types.js'
import opsCss from './OpsSections.module.css'
import { MemoryMaintenancePanel } from './MemoryMaintenancePanel.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsProgressBar,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsSelect,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'

const ROUTE_DELIMITER = '::'

function encodeModelRoute(provider: string, model: string): string {
  const p = provider.trim()
  const m = model.trim()
  if (!p || !m) return ''
  return `${p}${ROUTE_DELIMITER}${m}`
}

function decodeModelRoute(value: string): { readonly provider: string; readonly model: string } {
  if (!value) return { provider: '', model: '' }
  const idx = value.indexOf(ROUTE_DELIMITER)
  if (idx <= 0) return { provider: '', model: '' }
  return {
    provider: value.slice(0, idx),
    model: value.slice(idx + ROUTE_DELIMITER.length),
  }
}

function resolveEffectiveModelDisplayName(
  slot: ApsisModelSlotViewLike,
  groups: readonly SettingsModelCatalogGroup[],
): string | null {
  const eff = slot.effective
  if (!eff?.provider || !eff?.model) return null
  for (const g of groups) {
    if (g.id !== eff.provider) continue
    const found = g.models.find(m => m.id === eff.model)
    if (found) {
      return found.name && found.name !== found.id ? found.name : found.id
    }
  }
  return `${eff.provider}/${eff.model}`
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

function resolveEmbeddingBadgeMeta(status: ApsisMemoryEmbeddingRuntimeStatusLike): {
  readonly tone: SettingsBadgeProps['tone']
  readonly labelKey: ApsisShellLocaleKey
  readonly percent?: number
} {
  switch (status.state) {
    case 'ready':
      return { tone: 'success', labelKey: 'settings.memory.embedding.status.ready' }
    case 'downloading': {
      const ratio =
        status.totalBytes && status.totalBytes > 0 && status.downloadedBytes !== undefined
          ? Math.max(0, Math.min(1, status.downloadedBytes / status.totalBytes))
          : 0
      return {
        tone: 'neutral',
        labelKey: 'settings.memory.embedding.status.downloading',
        percent: Math.round(ratio * 100),
      }
    }
    case 'failed':
      return { tone: 'danger', labelKey: 'settings.memory.embedding.status.failed' }
    case 'disabled':
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.disabled' }
    default:
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.idle' }
  }
}

export function MemoryDefaultsSection({
  adapter,
  t: explicitT,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.memory.state)
  const modelsState = useSettingsObservable(adapter.models.state)
  const { formValues, embeddingStatus } = state

  useEffect(() => {
    if (modelsState.status === 'idle') {
      void adapter.models.load()
    }
  }, [adapter.models, modelsState.status])

  const [actionError, setActionError] = useState<string | null>(null)
  const [savingTarget, setSavingTarget] = useState<string | null>(null)

  // Embedding form drafts (apiKey is intentionally write-only and cleared after save)
  const [localModelDraft, setLocalModelDraft] = useState(formValues.embedding.localModel)
  const [hfEndpointDraft, setHfEndpointDraft] = useState(formValues.embedding.hfEndpoint)
  const [apiBaseUrlDraft, setApiBaseUrlDraft] = useState(formValues.embedding.apiBaseUrl)
  const [apiModelDraft, setApiModelDraft] = useState(formValues.embedding.apiModel)
  const [apiKeyDraft, setApiKeyDraft] = useState('')

  // Memory advanced numeric drafts
  const [rolloverHourDraft, setRolloverHourDraft] = useState(String(formValues.journalRolloverHour))
  const [recallTimeoutDraft, setRecallTimeoutDraft] = useState(String(formValues.recallTimeoutMs))
  const [maxRecalledDraft, setMaxRecalledDraft] = useState(String(formValues.maxRecalledItems))
  const [archiveDaysDraft, setArchiveDaysDraft] = useState(
    String(formValues.archiveInvalidatedAfterDays),
  )

  // Copy feedback for read-only storage paths
  const [copiedPath, setCopiedPath] = useState<'root' | 'index' | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    setLocalModelDraft(formValues.embedding.localModel)
    setHfEndpointDraft(formValues.embedding.hfEndpoint)
    setApiBaseUrlDraft(formValues.embedding.apiBaseUrl)
    setApiModelDraft(formValues.embedding.apiModel)
  }, [
    formValues.embedding.localModel,
    formValues.embedding.hfEndpoint,
    formValues.embedding.apiBaseUrl,
    formValues.embedding.apiModel,
  ])

  useEffect(() => {
    setRolloverHourDraft(String(formValues.journalRolloverHour))
    setRecallTimeoutDraft(String(formValues.recallTimeoutMs))
    setMaxRecalledDraft(String(formValues.maxRecalledItems))
    setArchiveDaysDraft(String(formValues.archiveInvalidatedAfterDays))
  }, [
    formValues.journalRolloverHour,
    formValues.recallTimeoutMs,
    formValues.maxRecalledItems,
    formValues.archiveInvalidatedAfterDays,
  ])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const enabledId = useId()
  const sharePublicId = useId()
  const awaySummaryId = useId()
  const autoDreamId = useId()
  const organizerModelId = useId()
  const embModeId = useId()
  const embLocalModelId = useId()
  const embHfEndpointId = useId()
  const embApiBaseUrlId = useId()
  const embApiModelId = useId()
  const embApiKeyId = useId()
  const rolloverHourId = useId()
  const recallTimeoutId = useId()
  const maxRecalledId = useId()
  const archiveDaysId = useId()

  const runAction = async (target: string, fn: () => Promise<void>): Promise<void> => {
    setActionError(null)
    setSavingTarget(target)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingTarget(prev => (prev === target ? null : prev))
    }
  }

  const handleCopyPath = async (which: 'root' | 'index', text: string): Promise<void> => {
    if (!text) return
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (typeof clipboard?.writeText !== 'function') {
      if (isMountedRef.current) setCopiedPath(null)
      return
    }
    try {
      await clipboard.writeText(text)
    } catch {
      if (isMountedRef.current) setCopiedPath(null)
      return
    }
    if (!isMountedRef.current) return
    setCopiedPath(which)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      if (isMountedRef.current) setCopiedPath(null)
    }, 1500)
  }

  const handleSaveLocalEmbedding = (): void => {
    void runAction('embedding-local', () =>
      adapter.memory.updateEmbeddingConfig({
        localModel: localModelDraft.trim(),
        hfEndpoint: hfEndpointDraft.trim(),
      }),
    )
  }

  const handleSaveRemoteEmbedding = (): void => {
    const patch: Partial<SettingsMemoryEmbeddingConfig> = {
      ...(formValues.embedding.mode === 'openai_compatible'
        ? { apiBaseUrl: apiBaseUrlDraft.trim() }
        : {}),
      apiModel: apiModelDraft.trim(),
      ...(apiKeyDraft.trim().length > 0 ? { apiKey: apiKeyDraft.trim() } : {}),
    }
    void runAction('embedding-remote', async () => {
      await adapter.memory.updateEmbeddingConfig(patch)
      setApiKeyDraft('')
    })
  }

  const handleSaveMemoryAdvanced = (): void => {
    const nextRollover = Math.max(0, Math.min(12, Math.round(Number(rolloverHourDraft))))
    const nextTimeout = Math.max(50, Math.round(Number(recallTimeoutDraft)))
    const nextMaxItems = Math.max(1, Math.round(Number(maxRecalledDraft)))
    const nextArchiveDays = Math.max(1, Math.round(Number(archiveDaysDraft)))
    void runAction('memory-advanced', async () => {
      if (Number.isFinite(nextRollover) && nextRollover !== formValues.journalRolloverHour) {
        await adapter.memory.updateMemoryField('journalRolloverHour', nextRollover)
      }
      if (Number.isFinite(nextTimeout) && nextTimeout !== formValues.recallTimeoutMs) {
        await adapter.memory.updateMemoryField('recallTimeoutMs', nextTimeout)
      }
      if (Number.isFinite(nextMaxItems) && nextMaxItems !== formValues.maxRecalledItems) {
        await adapter.memory.updateMemoryField('maxRecalledItems', nextMaxItems)
      }
      if (
        Number.isFinite(nextArchiveDays) &&
        nextArchiveDays !== formValues.archiveInvalidatedAfterDays
      ) {
        await adapter.memory.updateMemoryField('archiveInvalidatedAfterDays', nextArchiveDays)
      }
    })
  }

  const memoryReadOnly = !state.writable
  const memoryControlsDisabled = memoryReadOnly || !formValues.enabled
  const organizerSlot = modelsState.auxiliarySlots.auxiliary ?? modelsState.auxiliarySlots.organizer
  const organizerLegacySplit = modelsState.auxiliarySlots.legacySplit ?? null
  const organizerCurrentVal = organizerSlot.configured
    ? encodeModelRoute(organizerSlot.configured.provider, organizerSlot.configured.model)
    : ''
  const hasOrganizerCurrentInGroups = useMemo(() => {
    if (!organizerCurrentVal) return true
    for (const group of modelsState.catalogGroups) {
      if (group.models.some(m => encodeModelRoute(group.id, m.id) === organizerCurrentVal)) {
        return true
      }
    }
    return false
  }, [organizerCurrentVal, modelsState.catalogGroups])
  const organizerFollowDefaultLabel = useMemo(() => {
    if (!organizerSlot.configured && organizerSlot.effective?.source === 'default_fallback') {
      const display = resolveEffectiveModelDisplayName(organizerSlot, modelsState.catalogGroups)
      if (display) {
        return t('settings.memory.core.followDefaultWithModel', { model: display })
      }
    }
    return t('settings.common.followDefault')
  }, [organizerSlot, modelsState.catalogGroups, t])
  const organizerSelectDisabled =
    memoryReadOnly ||
    !formValues.enabled ||
    !modelsState.auxiliarySlots.writable ||
    savingTarget === 'organizerModel'
  const embeddingMode = formValues.embedding.mode
  const downloadRatio =
    embeddingStatus?.state === 'downloading' &&
    embeddingStatus.totalBytes &&
    embeddingStatus.totalBytes > 0 &&
    embeddingStatus.downloadedBytes !== undefined
      ? Math.max(0, Math.min(1, embeddingStatus.downloadedBytes / embeddingStatus.totalBytes))
      : 0
  const downloadPercent = Math.round(downloadRatio * 100)
  const coveragePercent =
    embeddingStatus && embeddingStatus.activeCount > 0
      ? Math.round((embeddingStatus.vectorizedCount / embeddingStatus.activeCount) * 100)
      : 0

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="memory">
      <SettingsSectionHeader
        title={t('settings.memory.title')}
        subtitle={t('settings.memory.subtitle')}
      />

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() => void runAction('refresh', () => adapter.memory.refresh())}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {state.error}
        </SettingsBanner>
      )}

      {actionError && (
        <SettingsBanner tone="danger">
          {`${t('settings.common.errorPrefix')}: ${actionError}`}
        </SettingsBanner>
      )}

      {state.status === 'loading' && !state.snapshot ? (
        <SettingsEmptyState message={t('settings.common.loading')} />
      ) : !state.available ? (
        <SettingsEmptyState message={t('settings.common.unavailable')} />
      ) : (
        <>
          {memoryReadOnly && (
            <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
          )}

          {/* 1. Global Long-Term Memory Rules + Advanced Tuning & Read-Only Storage Paths */}
          <SettingsCard title={t('settings.memory.core.title')} data-testid="settings-memory-core">
            <SettingsRow
              label={t('settings.memory.core.enabled')}
              description={t('settings.memory.core.enabledDesc')}
              htmlFor={enabledId}
              control={
                <SettingsToggle
                  id={enabledId}
                  checked={formValues.enabled}
                  disabled={memoryReadOnly}
                  ariaLabel={t('settings.memory.core.enabled')}
                  data-testid="settings-memory-enabled"
                  onChange={next =>
                    void runAction('enabled', () =>
                      adapter.memory.updateMemoryField('enabled', next),
                    )
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.defaultSessionMode')}
              description={t('settings.memory.core.defaultSessionModeDesc')}
              muted={!formValues.enabled}
              control={
                <SettingsSegment<ApsisSessionMemoryMode>
                  value={formValues.defaultSessionMemoryMode}
                  disabled={memoryReadOnly || !formValues.enabled}
                  ariaLabel={t('settings.memory.core.defaultSessionMode')}
                  options={[
                    { value: 'write', label: t('chat.memory.mode.write') },
                    { value: 'readonly', label: t('chat.memory.mode.readonly') },
                    { value: 'incognito', label: t('chat.memory.mode.incognito') },
                  ]}
                  onChange={next =>
                    void runAction('defaultSessionMode', () =>
                      adapter.memory.updateMemoryField('defaultSessionMemoryMode', next),
                    )
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.sharePublicFacts')}
              description={t('settings.memory.core.sharePublicFactsDesc')}
              htmlFor={sharePublicId}
              muted={!formValues.enabled}
              control={
                <SettingsToggle
                  id={sharePublicId}
                  checked={formValues.sharePublicFacts}
                  disabled={memoryReadOnly || !formValues.enabled}
                  ariaLabel={t('settings.memory.core.sharePublicFacts')}
                  onChange={next =>
                    void runAction('sharePublicFacts', () =>
                      adapter.memory.updateMemoryField('sharePublicFacts', next),
                    )
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.awaySoloSummary')}
              description={t('settings.memory.core.awaySoloSummaryDesc')}
              htmlFor={awaySummaryId}
              muted={!formValues.enabled}
              control={
                <SettingsToggle
                  id={awaySummaryId}
                  checked={formValues.enableAwaySoloSummary}
                  disabled={memoryReadOnly || !formValues.enabled}
                  ariaLabel={t('settings.memory.core.awaySoloSummary')}
                  onChange={next =>
                    void runAction('awaySoloSummary', () =>
                      adapter.memory.updateMemoryField('enableAwaySoloSummary', next),
                    )
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.autoDreamOnIdle')}
              description={t('settings.memory.core.autoDreamOnIdleDesc')}
              htmlFor={autoDreamId}
              muted={!formValues.enabled}
              control={
                <SettingsToggle
                  id={autoDreamId}
                  checked={formValues.autoDreamOnIdle}
                  disabled={memoryReadOnly || !formValues.enabled}
                  ariaLabel={t('settings.memory.core.autoDreamOnIdle')}
                  onChange={next =>
                    void runAction('autoDreamOnIdle', () =>
                      adapter.memory.updateMemoryField('autoDreamOnIdle', next),
                    )
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.organizerModel')}
              description={t('settings.memory.core.organizerModelDesc')}
              htmlFor={organizerModelId}
              muted={!formValues.enabled}
              control={
                <SettingsSelect
                  id={organizerModelId}
                  className={opsCss.modelSelect}
                  value={organizerCurrentVal}
                  disabled={organizerSelectDisabled}
                  aria-label={t('settings.memory.core.organizerModel')}
                  data-testid="settings-memory-organizer-model"
                  onChange={e => {
                    const route = decodeModelRoute(e.target.value)
                    void runAction('organizerModel', () =>
                      adapter.models.setAuxiliarySlot('organizer', route),
                    )
                  }}
                >
                  <option value="">{organizerFollowDefaultLabel}</option>
                  {!hasOrganizerCurrentInGroups && organizerSlot.configured && (
                    <option value={organizerCurrentVal}>
                      {`${organizerSlot.configured.provider} / ${organizerSlot.configured.model}`}
                    </option>
                  )}
                  {modelsState.catalogGroups.map(group => (
                    <optgroup key={group.id} label={group.name}>
                      {group.models.map(model => {
                        const val = encodeModelRoute(group.id, model.id)
                        return (
                          <option key={val} value={val}>
                            {model.name || model.id}
                          </option>
                        )
                      })}
                    </optgroup>
                  ))}
                </SettingsSelect>
              }
            />
            {organizerLegacySplit && (
              <SettingsBanner tone="info" data-testid="settings-memory-organizer-legacy-split">
                {t('settings.models.slots.legacySplitNotice', {
                  organizer: `${organizerLegacySplit.organizer.provider} / ${organizerLegacySplit.organizer.model}`,
                  judge: `${organizerLegacySplit.judge.provider} / ${organizerLegacySplit.judge.model}`,
                })}
              </SettingsBanner>
            )}

            <SettingsDisclosure
              label={t('settings.common.advancedToggle')}
              data-testid="settings-memory-advanced-disclosure"
            >
              <div className={settingsControlsCss.fieldGrid}>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={rolloverHourId}>
                    {t('settings.memory.advanced.rolloverHour')}
                  </label>
                  <SettingsInput
                    id={rolloverHourId}
                    type="number"
                    min={0}
                    max={12}
                    mono
                    disabled={memoryControlsDisabled}
                    value={rolloverHourDraft}
                    onChange={e => setRolloverHourDraft(e.target.value)}
                  />
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={recallTimeoutId}>
                    {t('settings.memory.advanced.recallTimeoutMs')}
                  </label>
                  <SettingsInput
                    id={recallTimeoutId}
                    type="number"
                    min={50}
                    step={50}
                    mono
                    disabled={memoryControlsDisabled}
                    value={recallTimeoutDraft}
                    onChange={e => setRecallTimeoutDraft(e.target.value)}
                  />
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={maxRecalledId}>
                    {t('settings.memory.advanced.maxRecalledItems')}
                  </label>
                  <SettingsInput
                    id={maxRecalledId}
                    type="number"
                    min={1}
                    max={50}
                    mono
                    disabled={memoryControlsDisabled}
                    value={maxRecalledDraft}
                    onChange={e => setMaxRecalledDraft(e.target.value)}
                  />
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={archiveDaysId}>
                    {t('settings.memory.advanced.archiveDays')}
                  </label>
                  <SettingsInput
                    id={archiveDaysId}
                    type="number"
                    min={1}
                    mono
                    disabled={memoryControlsDisabled}
                    value={archiveDaysDraft}
                    onChange={e => setArchiveDaysDraft(e.target.value)}
                  />
                </div>
              </div>
              <div className={opsCss.inlineGroup}>
                <SettingsButton
                  size="sm"
                  disabled={memoryControlsDisabled || savingTarget === 'memory-advanced'}
                  onClick={handleSaveMemoryAdvanced}
                >
                  {savingTarget === 'memory-advanced'
                    ? t('settings.common.saving')
                    : t('settings.common.save')}
                </SettingsButton>
              </div>

              {(state.memoryRootDir || state.externalIndexDir) && (
                <div data-testid="settings-memory-paths">
                  {state.memoryRootDir && (
                    <SettingsRow
                      stacked
                      label={t('settings.memory.paths.rootDir')}
                      control={
                        <div className={opsCss.pathRow}>
                          <code className={opsCss.pathValue} data-testid="settings-memory-root-dir">
                            {state.memoryRootDir}
                          </code>
                          <SettingsButton
                            size="sm"
                            variant="ghost"
                            data-testid="settings-memory-copy-root"
                            onClick={() => {
                              void handleCopyPath('root', state.memoryRootDir)
                            }}
                          >
                            {copiedPath === 'root'
                              ? t('chat.message.copied')
                              : t('chat.message.copy')}
                          </SettingsButton>
                        </div>
                      }
                    />
                  )}
                  {state.externalIndexDir && (
                    <SettingsRow
                      stacked
                      label={t('settings.memory.paths.indexDir')}
                      control={
                        <div className={opsCss.pathRow}>
                          <code className={opsCss.pathValue} data-testid="settings-memory-index-dir">
                            {state.externalIndexDir}
                          </code>
                          <SettingsButton
                            size="sm"
                            variant="ghost"
                            data-testid="settings-memory-copy-index"
                            onClick={() => {
                              void handleCopyPath('index', state.externalIndexDir)
                            }}
                          >
                            {copiedPath === 'index'
                              ? t('chat.message.copied')
                              : t('chat.message.copy')}
                          </SettingsButton>
                        </div>
                      }
                    />
                  )}
                </div>
              )}
            </SettingsDisclosure>
          </SettingsCard>

          {/* 2. Vector Semantic Retrieval Engine */}
          <SettingsCard
            title={t('settings.memory.embedding.title')}
            data-testid="settings-memory-embedding"
          >
            <SettingsRow
              label={t('settings.memory.embedding.mode')}
              htmlFor={embModeId}
              muted={!formValues.enabled}
              control={
                <SettingsSelect
                  id={embModeId}
                  value={embeddingMode}
                  disabled={memoryControlsDisabled}
                  aria-label={t('settings.memory.embedding.mode')}
                  data-testid="settings-embedding-mode"
                  onChange={e =>
                    void runAction('embedding-mode', () =>
                      adapter.memory.updateEmbeddingConfig({
                        mode: e.target.value as SettingsEmbeddingMode,
                      }),
                    )
                  }
                >
                  <option value="local">{t('settings.memory.embedding.mode.local')}</option>
                  <option value="openai_compatible">
                    {t('settings.memory.embedding.mode.openai')}
                  </option>
                  <option value="gemini">{t('settings.memory.embedding.mode.gemini')}</option>
                  <option value="disabled">{t('settings.memory.embedding.mode.disabled')}</option>
                </SettingsSelect>
              }
            />

            {embeddingStatus && (
              <div className={opsCss.statusStrip} data-testid="settings-embedding-status">
                {(() => {
                  const badge = resolveEmbeddingBadgeMeta(embeddingStatus)
                  return (
                    <SettingsBadge tone={badge.tone} dot>
                      {t(
                        badge.labelKey,
                        badge.percent !== undefined ? { percent: badge.percent } : undefined,
                      )}
                    </SettingsBadge>
                  )
                })()}
                {embeddingMode !== 'disabled' && (
                  <span className={opsCss.metaMuted}>
                    {t('settings.memory.embedding.coverage', {
                      vectorized: embeddingStatus.vectorizedCount,
                      active: embeddingStatus.activeCount,
                      percent: coveragePercent,
                    })}
                  </span>
                )}
              </div>
            )}

            {embeddingMode === 'local' && embeddingStatus?.state === 'downloading' && (
              <div data-testid="settings-embedding-download-progress">
                <SettingsProgressBar
                  ratio={downloadRatio}
                  tone="normal"
                  label={t('settings.memory.embedding.status.downloading', {
                    percent: downloadPercent,
                  })}
                  detail={
                    embeddingStatus.downloadedBytes !== undefined &&
                    embeddingStatus.totalBytes !== undefined
                      ? `${formatByteSize(embeddingStatus.downloadedBytes)} / ${formatByteSize(embeddingStatus.totalBytes)}`
                      : `${downloadPercent}%`
                  }
                />
              </div>
            )}

            {embeddingStatus?.state === 'failed' && embeddingMode !== 'disabled' && (
              <SettingsBanner
                tone="danger"
                action={
                  <SettingsButton
                    size="sm"
                    onClick={() => void runAction('refresh', () => adapter.memory.refresh())}
                  >
                    {t('settings.common.retry')}
                  </SettingsButton>
                }
              >
                {embeddingStatus.errorMessage || t('settings.memory.embedding.status.failed')}
              </SettingsBanner>
            )}

            {embeddingMode === 'local' && (
              <SettingsDisclosure label={t('settings.common.advancedToggle')}>
                <div className={settingsControlsCss.fieldGrid}>
                  <div className={settingsControlsCss.fieldCell}>
                    <label
                      className={settingsControlsCss.fieldCellLabel}
                      htmlFor={embLocalModelId}
                    >
                      {t('settings.memory.embedding.localModel')}
                    </label>
                    <SettingsInput
                      id={embLocalModelId}
                      mono
                      disabled={memoryControlsDisabled}
                      value={localModelDraft}
                      onChange={e => setLocalModelDraft(e.target.value)}
                    />
                  </div>
                  <div className={settingsControlsCss.fieldCell}>
                    <label
                      className={settingsControlsCss.fieldCellLabel}
                      htmlFor={embHfEndpointId}
                    >
                      {t('settings.memory.embedding.hfEndpoint')}
                    </label>
                    <SettingsInput
                      id={embHfEndpointId}
                      mono
                      disabled={memoryControlsDisabled}
                      value={hfEndpointDraft}
                      onChange={e => setHfEndpointDraft(e.target.value)}
                    />
                  </div>
                </div>
                <div className={opsCss.inlineGroup}>
                  <SettingsButton
                    size="sm"
                    disabled={memoryControlsDisabled || savingTarget === 'embedding-local'}
                    onClick={handleSaveLocalEmbedding}
                  >
                    {savingTarget === 'embedding-local'
                      ? t('settings.common.saving')
                      : t('settings.common.save')}
                  </SettingsButton>
                </div>
              </SettingsDisclosure>
            )}

            {(embeddingMode === 'openai_compatible' || embeddingMode === 'gemini') && (
              <>
                <div className={settingsControlsCss.fieldGrid}>
                  {embeddingMode === 'openai_compatible' && (
                    <div className={settingsControlsCss.fieldCell}>
                      <label
                        className={settingsControlsCss.fieldCellLabel}
                        htmlFor={embApiBaseUrlId}
                      >
                        {t('settings.memory.embedding.apiBaseUrl')}
                      </label>
                      <SettingsInput
                        id={embApiBaseUrlId}
                        mono
                        disabled={memoryControlsDisabled}
                        value={apiBaseUrlDraft}
                        onChange={e => setApiBaseUrlDraft(e.target.value)}
                      />
                    </div>
                  )}
                  <div className={settingsControlsCss.fieldCell}>
                    <label className={settingsControlsCss.fieldCellLabel} htmlFor={embApiModelId}>
                      {t('settings.memory.embedding.apiModel')}
                    </label>
                    <SettingsInput
                      id={embApiModelId}
                      mono
                      disabled={memoryControlsDisabled}
                      value={apiModelDraft}
                      onChange={e => setApiModelDraft(e.target.value)}
                    />
                  </div>
                  <div className={settingsControlsCss.fieldCell}>
                    <label className={settingsControlsCss.fieldCellLabel} htmlFor={embApiKeyId}>
                      {t('settings.memory.embedding.apiKey')}
                    </label>
                    <SettingsInput
                      id={embApiKeyId}
                      type="password"
                      autoComplete="off"
                      mono
                      disabled={memoryControlsDisabled}
                      value={apiKeyDraft}
                      placeholder={t('settings.memory.embedding.apiKeyPlaceholder')}
                      data-testid="settings-embedding-apikey"
                      onChange={e => setApiKeyDraft(e.target.value)}
                    />
                  </div>
                </div>
                <div className={opsCss.inlineGroup}>
                  <SettingsButton
                    size="sm"
                    disabled={memoryControlsDisabled || savingTarget === 'embedding-remote'}
                    data-testid="settings-embedding-remote-save"
                    onClick={handleSaveRemoteEmbedding}
                  >
                    {savingTarget === 'embedding-remote'
                      ? t('settings.common.saving')
                      : t('settings.common.save')}
                  </SettingsButton>
                </div>
              </>
            )}
          </SettingsCard>

          {/* 3. Advanced Maintenance (Collapsed by Default) */}
          <SettingsDisclosure
            label={t('settings.memory.maintenance.disclosure')}
            data-testid="settings-memory-maintenance-disclosure"
          >
            <MemoryMaintenancePanel memoryAdapter={adapter.memory} state={state} t={t} />
          </SettingsDisclosure>
        </>
      )}

      <div className={opsCss.statusStrip}>
        <p className={opsCss.subtleNote}>{t('settings.memory.pageLinkNote')}</p>
        {adapter.openMemoryPage && (
          <SettingsButton
            size="sm"
            variant="default"
            data-testid="apsis-settings-open-memory-page"
            onClick={() => adapter.openMemoryPage?.()}
          >
            {t('settings.memory.openMemoryPage')}
          </SettingsButton>
        )}
      </div>
    </div>
  )
}
