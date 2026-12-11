import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type {
  SettingsBusyEnterBehavior,
  SettingsGroupRoutingMode,
  SettingsLinkOpeningMode,
  SettingsPerformanceUsageMode,
  SettingsTranscriptViewMode,
  StartupLandingMode,
} from '../types.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsSlider,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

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

export function GeneralSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const appearance = useSettingsObservable(adapter.appearance.appearanceStore.state)
  const pluginsState = useSettingsObservable(adapter.plugins.state)
  const memoryState = useSettingsObservable(adapter.memory.state)
  const { generalPrefs } = pluginsState
  const { agentDefaults, groupDefaults } = memoryState

  const [actionError, setActionError] = useState<string | null>(null)
  const [savingTarget, setSavingTarget] = useState<string | null>(null)

  const committedCompactionPct = clampCompactionPct(memoryState.autoCompactionThresholdRatio * 100)
  const [compactionDraftPct, setCompactionDraftPct] = useState(committedCompactionPct)
  const lastCommittedCompactionPctRef = useRef(committedCompactionPct)

  const [maxRelayHopsDraft, setMaxRelayHopsDraft] = useState(
    String(groupDefaults.defaultMaxRelayHops),
  )
  const [humanNameDraft, setHumanNameDraft] = useState(groupDefaults.humanDisplayName)

  useEffect(() => {
    setCompactionDraftPct(committedCompactionPct)
    lastCommittedCompactionPctRef.current = committedCompactionPct
  }, [committedCompactionPct])

  useEffect(() => {
    setMaxRelayHopsDraft(String(groupDefaults.defaultMaxRelayHops))
  }, [groupDefaults.defaultMaxRelayHops])

  useEffect(() => {
    setHumanNameDraft(groupDefaults.humanDisplayName)
  }, [groupDefaults.humanDisplayName])

  const compactionThresholdId = useId()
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
        const latestPct = clampCompactionPct(
          adapter.memory.state.getSnapshot().autoCompactionThresholdRatio * 100,
        )
        lastCommittedCompactionPctRef.current = latestPct
        setCompactionDraftPct(latestPct)
        throw err
      }
    })
  }

  const handleSaveLoungeFields = (): void => {
    const trimmedHops = maxRelayHopsDraft.trim()
    const rawHops = trimmedHops ? Number(trimmedHops) : Number.NaN
    const parsedHops = Number.isFinite(rawHops)
      ? Math.max(1, Math.min(10, Math.round(rawHops)))
      : null
    if (parsedHops === null) {
      setActionError(t('settings.browser.invalidNumber'))
      setMaxRelayHopsDraft(String(groupDefaults.defaultMaxRelayHops))
      return
    }
    setMaxRelayHopsDraft(String(parsedHops))
    const nextName = humanNameDraft.trim()
    void runAction('lounge-fields', async () => {
      if (parsedHops !== groupDefaults.defaultMaxRelayHops) {
        await adapter.memory.updateGroupDefaultField('defaultMaxRelayHops', parsedHops)
      }
      if (nextName && nextName !== groupDefaults.humanDisplayName) {
        await adapter.memory.updateGroupDefaultField('humanDisplayName', nextName)
      }
    })
  }

  const showBusyEnter = generalPrefs.busyEnter !== undefined || generalPrefs.busyEnterWritable
  const showLinkOpening = generalPrefs.linkOpening !== undefined || generalPrefs.chatPrefsWritable
  const showTranscriptView =
    generalPrefs.transcriptView !== undefined || generalPrefs.chatPrefsWritable
  const showPerformanceUsage =
    generalPrefs.performanceUsage !== undefined || generalPrefs.chatPrefsWritable
  const compactionReadOnly = !memoryState.compactionWritable

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="general">
      <SettingsSectionHeader
        title={t('settings.general.title')}
        subtitle={t('settings.general.subtitle')}
      />

      {actionError && (
        <SettingsBanner tone="danger">
          {`${t('settings.common.errorPrefix')}: ${actionError}`}
        </SettingsBanner>
      )}

      {/* 1. Startup & Chat Interaction Preferences */}
      <SettingsCard title={t('settings.general.startupChat.title')} data-testid="settings-host-prefs">
        <SettingsRow
          label={t('settings.appearance.startup.label')}
          description={t('settings.appearance.startup.desc')}
          control={
            <SettingsSegment<StartupLandingMode>
              value={appearance.startupLanding}
              ariaLabel={t('settings.appearance.startup.label')}
              options={[
                { value: 'home', label: t('settings.appearance.startup.home') },
                { value: 'last-session', label: t('settings.appearance.startup.lastSession') },
              ]}
              onChange={mode => adapter.appearance.appearanceStore.setStartupLanding(mode)}
            />
          }
        />

        {showBusyEnter && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.busyEnter')}
            control={
              <SettingsSegment<SettingsBusyEnterBehavior>
                value={generalPrefs.busyEnter ?? 'queue'}
                disabled={!generalPrefs.busyEnterWritable}
                ariaLabel={t('settings.plugins.hostPrefs.busyEnter')}
                options={[
                  { value: 'queue', label: t('settings.plugins.hostPrefs.busyEnter.queue') },
                  { value: 'steer', label: t('settings.plugins.hostPrefs.busyEnter.steer') },
                ]}
                onChange={next =>
                  void runAction('busy-enter', () => adapter.plugins.setBusyEnter(next))
                }
              />
            }
          />
        )}

        {showLinkOpening && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.linkOpening')}
            control={
              <SettingsSegment<SettingsLinkOpeningMode>
                value={generalPrefs.linkOpening ?? 'sidebar'}
                disabled={!generalPrefs.chatPrefsWritable}
                ariaLabel={t('settings.plugins.hostPrefs.linkOpening')}
                options={[
                  { value: 'sidebar', label: t('settings.plugins.hostPrefs.linkOpening.sidebar') },
                  { value: 'new-tab', label: t('settings.plugins.hostPrefs.linkOpening.newTab') },
                ]}
                onChange={next =>
                  void runAction('link-opening', () => adapter.plugins.setLinkOpening(next))
                }
              />
            }
          />
        )}

        {showTranscriptView && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.transcriptView')}
            control={
              <SettingsSegment<SettingsTranscriptViewMode>
                compact
                value={generalPrefs.transcriptView ?? 'standard'}
                disabled={!generalPrefs.chatPrefsWritable}
                ariaLabel={t('settings.plugins.hostPrefs.transcriptView')}
                options={[
                  { value: 'compact', label: t('settings.plugins.hostPrefs.transcriptView.compact') },
                  { value: 'standard', label: t('settings.plugins.hostPrefs.transcriptView.standard') },
                  { value: 'detailed', label: t('settings.plugins.hostPrefs.transcriptView.detailed') },
                  { value: 'verbose', label: t('settings.plugins.hostPrefs.transcriptView.verbose') },
                ]}
                onChange={next =>
                  void runAction('transcript-view', () => adapter.plugins.setTranscriptView(next))
                }
              />
            }
          />
        )}

        {showPerformanceUsage && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.performanceUsage')}
            control={
              <SettingsSegment<SettingsPerformanceUsageMode>
                value={generalPrefs.performanceUsage ?? 'compact'}
                disabled={!generalPrefs.chatPrefsWritable}
                ariaLabel={t('settings.plugins.hostPrefs.performanceUsage')}
                options={[
                  {
                    value: 'compact',
                    label: t('settings.plugins.hostPrefs.performanceUsage.compact'),
                  },
                  {
                    value: 'detailed',
                    label: t('settings.plugins.hostPrefs.performanceUsage.detailed'),
                  },
                ]}
                onChange={next =>
                  void runAction('perf-usage', () => adapter.plugins.setPerformanceUsage(next))
                }
              />
            }
          />
        )}
      </SettingsCard>

      {/* 2. Automatic Context Compaction */}
      {memoryState.compactionAvailable && (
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
              onClick={() => commitCompactionPct(DEFAULT_COMPACTION_THRESHOLD_PCT)}
            >
              {t('settings.memory.compaction.resetDefault')}
            </SettingsButton>
          </div>
        </SettingsCard>
      )}

      {/* 3. Partner Defaults */}
      {memoryState.agentDefaultsAvailable && (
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
                disabled={!memoryState.agentDefaultsWritable}
                ariaLabel={t('settings.memory.agentDefaults.autoApplyActive')}
                onChange={next =>
                  void runAction('agent-auto-apply', () =>
                    adapter.memory.updateAgentDefaultField('autoApplyActiveAgentOnNewSession', next),
                  )
                }
              />
            }
          />

          <SettingsDisclosure
            label={t('settings.common.advancedToggle')}
            data-testid="settings-agent-defaults-advanced"
          >
            <SettingsRow
              label={t('settings.memory.agentDefaults.allowUnc')}
              htmlFor={allowUncId}
              control={
                <SettingsToggle
                  id={allowUncId}
                  checked={agentDefaults.allowUncExternalPersona}
                  disabled={!memoryState.agentDefaultsWritable}
                  ariaLabel={t('settings.memory.agentDefaults.allowUnc')}
                  onChange={next =>
                    void runAction('agent-allow-unc', () =>
                      adapter.memory.updateAgentDefaultField('allowUncExternalPersona', next),
                    )
                  }
                />
              }
            />
          </SettingsDisclosure>
        </SettingsCard>
      )}

      {/* 4. Lounge Defaults */}
      {memoryState.groupDefaultsAvailable && (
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
                disabled={!memoryState.groupDefaultsWritable}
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
              <div className={opsCss.inlineGroupNowrap}>
                <SettingsInput
                  id={loungeMaxHopsId}
                  type="number"
                  min={1}
                  max={10}
                  mono
                  disabled={!memoryState.groupDefaultsWritable}
                  className={opsCss.compactNumberInput}
                  value={maxRelayHopsDraft}
                  onChange={e => setMaxRelayHopsDraft(e.target.value)}
                />
                <SettingsButton
                  size="sm"
                  disabled={!memoryState.groupDefaultsWritable || savingTarget === 'lounge-fields'}
                  onClick={handleSaveLoungeFields}
                >
                  {t('settings.common.save')}
                </SettingsButton>
              </div>
            }
          />

          <SettingsRow
            label={t('settings.memory.loungeDefaults.humanName')}
            description={t('settings.memory.loungeDefaults.humanNameDesc')}
            htmlFor={loungeHumanNameId}
            control={
              <div className={opsCss.inlineGroupNowrap}>
                <SettingsInput
                  id={loungeHumanNameId}
                  disabled={!memoryState.groupDefaultsWritable}
                  className={opsCss.compactInput}
                  value={humanNameDraft}
                  onChange={e => setHumanNameDraft(e.target.value)}
                />
                <SettingsButton
                  size="sm"
                  disabled={!memoryState.groupDefaultsWritable || savingTarget === 'lounge-fields'}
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
                disabled={!memoryState.groupDefaultsWritable}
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

          <SettingsDisclosure
            label={t('settings.common.advancedToggle')}
            data-testid="settings-lounge-defaults-advanced"
          >
            <SettingsRow
              label={t('settings.memory.loungeDefaults.perTurnRecall')}
              htmlFor={loungePerTurnRecallId}
              control={
                <SettingsToggle
                  id={loungePerTurnRecallId}
                  checked={groupDefaults.enablePerTurnMemoryRecall !== false}
                  disabled={!memoryState.groupDefaultsWritable}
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
                  disabled={!memoryState.groupDefaultsWritable}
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
    </div>
  )
}
