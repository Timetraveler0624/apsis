import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ApsisMemoryEmbeddingRuntimeStatusLike,
  ApsisSessionMemoryMode,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey } from '../../i18n.js'
import type {
  SettingsEmbeddingMode,
  SettingsGroupRoutingMode,
  SettingsMemoryEmbeddingConfig,
} from '../types.js'
import opsCss from './OpsSections.module.css'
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
  SettingsSlider,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'

const MODEL_VALUE_SEPARATOR = '::'
const DEFAULT_COMPACTION_THRESHOLD_PCT = 30
const MIN_COMPACTION_THRESHOLD_PCT = 15
const MAX_COMPACTION_THRESHOLD_PCT = 85

function clampCompactionPct(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_COMPACTION_THRESHOLD_PCT
  return Math.min(
    MAX_COMPACTION_THRESHOLD_PCT,
    Math.max(MIN_COMPACTION_THRESHOLD_PCT, Math.round(value)),
  )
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
  const { formValues, embeddingStatus, agentDefaults, groupDefaults } = state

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

  // Auto-compaction threshold slider draft (commits only on pointer/key release or blur)
  const committedCompactionPct = clampCompactionPct(state.autoCompactionThresholdRatio * 100)
  const [compactionDraftPct, setCompactionDraftPct] = useState(committedCompactionPct)
  const lastCommittedCompactionPctRef = useRef(committedCompactionPct)

  // Lounge text/numeric drafts
  const [maxRelayHopsDraft, setMaxRelayHopsDraft] = useState(
    String(groupDefaults.defaultMaxRelayHops),
  )
  const [humanNameDraft, setHumanNameDraft] = useState(groupDefaults.humanDisplayName)

  // Copy feedback for read-only storage paths
  const [copiedPath, setCopiedPath] = useState<'root' | 'index' | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isMountedRef = useRef(true)
  const loadedModelsRef = useRef(false)

  // Sync local drafts when adapter values refresh externally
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
    setCompactionDraftPct(committedCompactionPct)
    lastCommittedCompactionPctRef.current = committedCompactionPct
  }, [committedCompactionPct])

  useEffect(() => {
    setMaxRelayHopsDraft(String(groupDefaults.defaultMaxRelayHops))
    setHumanNameDraft(groupDefaults.humanDisplayName)
  }, [groupDefaults.defaultMaxRelayHops, groupDefaults.humanDisplayName])

  useEffect(() => {
    if (
      formValues.selfCognitionModel.mode === 'custom' &&
      modelsState.status === 'idle' &&
      !loadedModelsRef.current
    ) {
      loadedModelsRef.current = true
      void adapter.models.load().catch(() => {
        // Reflected in modelsState
      })
    }
  }, [adapter.models, formValues.selfCognitionModel.mode, modelsState.status])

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
  const compactionThresholdId = useId()
  const embModeId = useId()
  const embLocalModelId = useId()
  const embHfEndpointId = useId()
  const embApiBaseUrlId = useId()
  const embApiModelId = useId()
  const embApiKeyId = useId()
  const selfModelSelectId = useId()
  const rolloverHourId = useId()
  const recallTimeoutId = useId()
  const maxRecalledId = useId()
  const archiveDaysId = useId()
  const autoApplyAgentId = useId()
  const allowUncId = useId()
  const loungeMaxHopsId = useId()
  const loungeHumanNameId = useId()
  const loungeInterruptId = useId()
  const loungePerTurnRecallId = useId()
  const loungeShareFactsId = useId()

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

  const handleCompactionDraftChange = (nextPct: number): void => {
    setCompactionDraftPct(clampCompactionPct(nextPct))
  }

  const commitCompactionPct = (rawPct: number): void => {
    const clamped = clampCompactionPct(rawPct)
    if (clamped === lastCommittedCompactionPctRef.current) {
      setCompactionDraftPct(clamped)
      return
    }
    lastCommittedCompactionPctRef.current = clamped
    setCompactionDraftPct(clamped)
    void runAction('compaction-threshold', async () => {
      try {
        await adapter.memory.updateCompactionThresholdRatio(clamped / 100)
      } catch (err) {
        // Restore from the latest authoritative adapter snapshot (never stale closure `prevPct`)
        // so concurrent cross-tab updates synced during a version conflict are preserved.
        const latestPct = clampCompactionPct(
          adapter.memory.state.getSnapshot().autoCompactionThresholdRatio * 100,
        )
        lastCommittedCompactionPctRef.current = latestPct
        setCompactionDraftPct(latestPct)
        throw err
      }
    })
  }

  const handleResetCompactionThreshold = (): void => {
    commitCompactionPct(DEFAULT_COMPACTION_THRESHOLD_PCT)
  }

  const handleSaveLoungeFields = (): void => {
    const parsedHops = Math.max(1, Math.round(Number(maxRelayHopsDraft)))
    const nextName = humanNameDraft.trim()
    void runAction('lounge-fields', async () => {
      if (Number.isFinite(parsedHops) && parsedHops !== groupDefaults.defaultMaxRelayHops) {
        await adapter.memory.updateGroupDefaultField('defaultMaxRelayHops', parsedHops)
      }
      if (nextName && nextName !== groupDefaults.humanDisplayName) {
        await adapter.memory.updateGroupDefaultField('humanDisplayName', nextName)
      }
    })
  }

  const currentSelfModelKey =
    formValues.selfCognitionModel.provider && formValues.selfCognitionModel.model
      ? `${formValues.selfCognitionModel.provider}${MODEL_VALUE_SEPARATOR}${formValues.selfCognitionModel.model}`
      : ''

  const hasCurrentSelfModelInCatalog = useMemo(() => {
    if (!currentSelfModelKey) return true
    for (const group of modelsState.catalogGroups) {
      for (const m of group.models) {
        if (`${group.id}${MODEL_VALUE_SEPARATOR}${m.id}` === currentSelfModelKey) return true
      }
    }
    return false
  }, [currentSelfModelKey, modelsState.catalogGroups])

  const memoryReadOnly = !state.writable
  const compactionReadOnly = !state.compactionWritable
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

  const compactionCard = state.compactionAvailable ? (
    <SettingsCard
      title={t('settings.memory.compaction.title')}
      data-testid="settings-memory-compaction"
    >
      <SettingsRow
        label={t('settings.memory.compaction.threshold')}
        description={t('settings.memory.compaction.thresholdDesc')}
        htmlFor={compactionThresholdId}
        control={
          <SettingsSlider
            id={compactionThresholdId}
            data-testid="settings-compaction-threshold-slider"
            min={MIN_COMPACTION_THRESHOLD_PCT}
            max={MAX_COMPACTION_THRESHOLD_PCT}
            step={1}
            value={compactionDraftPct}
            displayValue={`${compactionDraftPct}%`}
            disabled={compactionReadOnly || savingTarget === 'compaction-threshold'}
            ariaLabel={t('settings.memory.compaction.threshold')}
            onChange={handleCompactionDraftChange}
            onCommit={commitCompactionPct}
          />
        }
      />
      <div className={opsCss.statusStrip}>
        <span className={opsCss.metaMuted}>{t('settings.memory.compaction.rangeHint')}</span>
        <SettingsButton
          size="sm"
          variant="ghost"
          data-testid="settings-compaction-reset-default"
          disabled={
            compactionReadOnly ||
            savingTarget === 'compaction-threshold' ||
            (compactionDraftPct === DEFAULT_COMPACTION_THRESHOLD_PCT &&
              committedCompactionPct === DEFAULT_COMPACTION_THRESHOLD_PCT)
          }
          onClick={handleResetCompactionThreshold}
        >
          {t('settings.memory.compaction.resetDefault')}
        </SettingsButton>
      </div>
    </SettingsCard>
  ) : null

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
        <>
          <SettingsEmptyState message={t('settings.common.loading')} />
          {compactionCard}
        </>
      ) : !state.available ? (
        <>
          <SettingsEmptyState message={t('settings.common.unavailable')} />
          {compactionCard}
        </>
      ) : (
        <>
          {memoryReadOnly && (
            <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
          )}

          {/* Global Memory Rules */}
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

            <SettingsDisclosure label={t('settings.common.advancedToggle')}>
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
                    disabled={memoryReadOnly}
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
                    disabled={memoryReadOnly}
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
                    disabled={memoryReadOnly}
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
                    disabled={memoryReadOnly}
                    value={archiveDaysDraft}
                    onChange={e => setArchiveDaysDraft(e.target.value)}
                  />
                </div>
              </div>
              <div className={opsCss.inlineGroup}>
                <SettingsButton
                  size="sm"
                  disabled={memoryReadOnly || savingTarget === 'memory-advanced'}
                  onClick={handleSaveMemoryAdvanced}
                >
                  {savingTarget === 'memory-advanced'
                    ? t('settings.common.saving')
                    : t('settings.common.save')}
                </SettingsButton>
              </div>
            </SettingsDisclosure>
          </SettingsCard>

          {compactionCard}

          {/* Embedding Engine Card */}
          <SettingsCard
            title={t('settings.memory.embedding.title')}
            data-testid="settings-memory-embedding"
          >
            <SettingsRow
              label={t('settings.memory.embedding.mode')}
              htmlFor={embModeId}
              control={
                <SettingsSelect
                  id={embModeId}
                  value={embeddingMode}
                  disabled={memoryReadOnly}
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
                      disabled={memoryReadOnly}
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
                      disabled={memoryReadOnly}
                      value={hfEndpointDraft}
                      onChange={e => setHfEndpointDraft(e.target.value)}
                    />
                  </div>
                </div>
                <div className={opsCss.inlineGroup}>
                  <SettingsButton
                    size="sm"
                    disabled={memoryReadOnly || savingTarget === 'embedding-local'}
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
                        disabled={memoryReadOnly}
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
                      disabled={memoryReadOnly}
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
                      disabled={memoryReadOnly}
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
                    disabled={memoryReadOnly || savingTarget === 'embedding-remote'}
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

          {/* Self-Cognition Model Slot */}
          <SettingsCard
            title={t('settings.memory.selfModel.title')}
            data-testid="settings-memory-self-model"
          >
            <SettingsRow
              label={t('settings.memory.selfModel.mode')}
              control={
                <SettingsSegment<'follow_agent_primary' | 'custom'>
                  value={formValues.selfCognitionModel.mode}
                  disabled={memoryReadOnly}
                  ariaLabel={t('settings.memory.selfModel.mode')}
                  options={[
                    {
                      value: 'follow_agent_primary',
                      label: t('settings.memory.selfModel.followPrimary'),
                    },
                    { value: 'custom', label: t('settings.memory.selfModel.custom') },
                  ]}
                  onChange={nextMode =>
                    void runAction('self-model-mode', () =>
                      adapter.memory.updateMemoryField('selfCognitionModel', {
                        mode: nextMode,
                        provider:
                          nextMode === 'custom' ? formValues.selfCognitionModel.provider : '',
                        model: nextMode === 'custom' ? formValues.selfCognitionModel.model : '',
                      }),
                    )
                  }
                />
              }
            />

            {formValues.selfCognitionModel.mode === 'custom' && (
              <SettingsRow
                label={t('settings.memory.selfModel.custom')}
                htmlFor={selfModelSelectId}
                control={
                  <SettingsSelect
                    id={selfModelSelectId}
                    disabled={memoryReadOnly}
                    value={currentSelfModelKey}
                    data-testid="settings-memory-self-model-select"
                    onChange={e => {
                      const raw = e.target.value
                      if (!raw) return
                      const sepIdx = raw.indexOf(MODEL_VALUE_SEPARATOR)
                      if (sepIdx === -1) return
                      const provider = raw.slice(0, sepIdx)
                      const model = raw.slice(sepIdx + MODEL_VALUE_SEPARATOR.length)
                      void runAction('self-model-pick', () =>
                        adapter.memory.updateMemoryField('selfCognitionModel', {
                          mode: 'custom',
                          provider,
                          model,
                        }),
                      )
                    }}
                  >
                    <option value="">{t('settings.memory.selfModel.selectPlaceholder')}</option>
                    {!hasCurrentSelfModelInCatalog && currentSelfModelKey && (
                      <option value={currentSelfModelKey}>
                        {`${formValues.selfCognitionModel.provider} / ${formValues.selfCognitionModel.model}`}
                      </option>
                    )}
                    {modelsState.catalogGroups.map(group => (
                      <optgroup key={group.id} label={group.name}>
                        {group.models.map(m => {
                          const val = `${group.id}${MODEL_VALUE_SEPARATOR}${m.id}`
                          return (
                            <option key={val} value={val}>
                              {m.name}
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

          {/* Read-only Storage Paths */}
          {(state.memoryRootDir || state.externalIndexDir) && (
            <SettingsCard
              title={t('settings.memory.paths.title')}
              data-testid="settings-memory-paths"
            >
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
            </SettingsCard>
          )}
        </>
      )}

      {/* Agent & Lounge Defaults */}
      {state.agentDefaultsAvailable && (
        <SettingsCard
          title={t('settings.memory.agentDefaults.title')}
          data-testid="settings-agent-defaults"
        >
          <SettingsRow
            label={t('settings.memory.agentDefaults.autoApplyActive')}
            htmlFor={autoApplyAgentId}
            control={
              <SettingsToggle
                id={autoApplyAgentId}
                checked={agentDefaults.autoApplyActiveAgentOnNewSession}
                disabled={!state.agentDefaultsWritable}
                ariaLabel={t('settings.memory.agentDefaults.autoApplyActive')}
                onChange={next =>
                  void runAction('agent-auto-apply', () =>
                    adapter.memory.updateAgentDefaultField('autoApplyActiveAgentOnNewSession', next),
                  )
                }
              />
            }
          />
          <SettingsRow
            label={t('settings.memory.agentDefaults.allowUnc')}
            htmlFor={allowUncId}
            control={
              <SettingsToggle
                id={allowUncId}
                checked={agentDefaults.allowUncExternalPersona}
                disabled={!state.agentDefaultsWritable}
                ariaLabel={t('settings.memory.agentDefaults.allowUnc')}
                onChange={next =>
                  void runAction('agent-allow-unc', () =>
                    adapter.memory.updateAgentDefaultField('allowUncExternalPersona', next),
                  )
                }
              />
            }
          />
        </SettingsCard>
      )}

      {state.groupDefaultsAvailable && (
        <SettingsCard
          title={t('settings.memory.loungeDefaults.title')}
          data-testid="settings-lounge-defaults"
        >
          <SettingsRow
            label={t('settings.memory.loungeDefaults.routingMode')}
            control={
              <SettingsSegment<SettingsGroupRoutingMode>
                compact
                value={groupDefaults.defaultRoutingMode}
                disabled={!state.groupDefaultsWritable}
                ariaLabel={t('settings.memory.loungeDefaults.routingMode')}
                options={[
                  {
                    value: 'mention_and_judge',
                    label: t('settings.memory.loungeDefaults.routing.mentionAndJudge'),
                  },
                  {
                    value: 'mention_only',
                    label: t('settings.memory.loungeDefaults.routing.mentionOnly'),
                  },
                  {
                    value: 'round_robin',
                    label: t('settings.memory.loungeDefaults.routing.roundRobin'),
                  },
                ]}
                onChange={next =>
                  void runAction('lounge-routing', () =>
                    adapter.memory.updateGroupDefaultField('defaultRoutingMode', next),
                  )
                }
              />
            }
          />

          <SettingsRow
            label={t('settings.memory.loungeDefaults.maxHops')}
            htmlFor={loungeMaxHopsId}
            control={
              <div className={opsCss.inlineGroup}>
                <SettingsInput
                  id={loungeMaxHopsId}
                  type="number"
                  min={1}
                  max={20}
                  mono
                  disabled={!state.groupDefaultsWritable}
                  className={opsCss.compactNumberInput}
                  value={maxRelayHopsDraft}
                  onChange={e => setMaxRelayHopsDraft(e.target.value)}
                />
                <SettingsButton
                  size="sm"
                  disabled={!state.groupDefaultsWritable || savingTarget === 'lounge-fields'}
                  onClick={handleSaveLoungeFields}
                >
                  {t('settings.common.save')}
                </SettingsButton>
              </div>
            }
          />

          <SettingsRow
            label={t('settings.memory.loungeDefaults.humanName')}
            htmlFor={loungeHumanNameId}
            control={
              <div className={opsCss.inlineGroup}>
                <SettingsInput
                  id={loungeHumanNameId}
                  disabled={!state.groupDefaultsWritable}
                  className={opsCss.compactInput}
                  value={humanNameDraft}
                  onChange={e => setHumanNameDraft(e.target.value)}
                />
                <SettingsButton
                  size="sm"
                  disabled={!state.groupDefaultsWritable || savingTarget === 'lounge-fields'}
                  onClick={handleSaveLoungeFields}
                >
                  {t('settings.common.save')}
                </SettingsButton>
              </div>
            }
          />

          <SettingsRow
            label={t('settings.memory.loungeDefaults.interruptStream')}
            htmlFor={loungeInterruptId}
            control={
              <SettingsToggle
                id={loungeInterruptId}
                checked={groupDefaults.interruptActiveStreamOnUserMessage}
                disabled={!state.groupDefaultsWritable}
                ariaLabel={t('settings.memory.loungeDefaults.interruptStream')}
                onChange={next =>
                  void runAction('lounge-interrupt', () =>
                    adapter.memory.updateGroupDefaultField(
                      'interruptActiveStreamOnUserMessage',
                      next,
                    ),
                  )
                }
              />
            }
          />

          <SettingsDisclosure label={t('settings.common.advancedToggle')}>
            <SettingsRow
              label={t('settings.memory.loungeDefaults.perTurnRecall')}
              htmlFor={loungePerTurnRecallId}
              control={
                <SettingsToggle
                  id={loungePerTurnRecallId}
                  checked={groupDefaults.enablePerTurnMemoryRecall !== false}
                  disabled={!state.groupDefaultsWritable}
                  ariaLabel={t('settings.memory.loungeDefaults.perTurnRecall')}
                  onChange={next =>
                    void runAction('lounge-per-turn', () =>
                      adapter.memory.updateGroupDefaultField('enablePerTurnMemoryRecall', next),
                    )
                  }
                />
              }
            />
            <SettingsRow
              label={t('settings.memory.loungeDefaults.sharePublicFacts')}
              htmlFor={loungeShareFactsId}
              control={
                <SettingsToggle
                  id={loungeShareFactsId}
                  checked={groupDefaults.sharePublicFactsInGroup !== false}
                  disabled={!state.groupDefaultsWritable}
                  ariaLabel={t('settings.memory.loungeDefaults.sharePublicFacts')}
                  onChange={next =>
                    void runAction('lounge-share-facts', () =>
                      adapter.memory.updateGroupDefaultField('sharePublicFactsInGroup', next),
                    )
                  }
                />
              }
            />
          </SettingsDisclosure>
        </SettingsCard>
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
