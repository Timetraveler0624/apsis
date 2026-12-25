import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { FeedbackContext } from '../../feedback/entries.js'
import type {
  SettingsLinkOpeningMode,
  SettingsTranscriptViewMode,
} from '../types.js'
import {
  SettingsBanner,
  SettingsButton,
  SettingsCard,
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

function getDefaultTranscriptViewMode(): SettingsTranscriptViewMode {
  return typeof globalThis !== 'undefined' && 'dshDesktop' in globalThis
    ? 'standard'
    : 'detailed'
}

export function GeneralSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const pluginsState = useSettingsObservable(adapter.plugins.state)
  const memoryState = useSettingsObservable(adapter.memory.state)
  const { generalPrefs } = pluginsState
  const openFeedback = useContext(FeedbackContext)
  const [savingFeedback, setSavingFeedback] = useState(false)

  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({})
  const [compactionSaving, setCompactionSaving] = useState(false)
  const [hasRawNumberDraft, setHasRawNumberDraft] = useState(false)
  const mountedRef = useRef(true)
  const fieldErrorsRef = useRef<Record<string, string>>({})
  const savedSeqRef = useRef(0)
  const targetSeqRef = useRef<Record<string, number>>({})

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const committedCompactionPct = clampCompactionPct(memoryState.autoCompactionThresholdRatio * 100)
  const [compactionDraftPct, setCompactionDraftPct] = useState(committedCompactionPct)
  const lastCommittedCompactionPctRef = useRef(committedCompactionPct)

  useEffect(() => {
    setCompactionDraftPct(committedCompactionPct)
    lastCommittedCompactionPctRef.current = committedCompactionPct
  }, [committedCompactionPct])

  const compactionThresholdId = useId()

  const beginTargetAction = (target: string): { readonly targetSeq: number; readonly savedSeq: number } => {
    const targetSeq = (targetSeqRef.current[target] ?? 0) + 1
    targetSeqRef.current[target] = targetSeq
    const savedSeq = ++savedSeqRef.current
    if (Object.keys(fieldErrorsRef.current).length > 0) {
      fieldErrorsRef.current = {}
      setFieldErrors({})
    }
    onClearSaved?.()
    return { targetSeq, savedSeq }
  }

  const finishTargetSuccess = (target: string, targetSeq: number, savedSeq: number): void => {
    if (!mountedRef.current) return
    if (targetSeqRef.current[target] === targetSeq && target in fieldErrorsRef.current) {
      const next = { ...fieldErrorsRef.current }
      delete next[target]
      fieldErrorsRef.current = next
      setFieldErrors(next)
    }
    if (savedSeqRef.current === savedSeq && Object.keys(fieldErrorsRef.current).length === 0) {
      onSaved?.()
    }
  }

  const finishTargetError = (target: string, targetSeq: number, err: unknown): void => {
    if (!mountedRef.current) return
    if (targetSeqRef.current[target] !== targetSeq) return
    savedSeqRef.current += 1
    const message = err instanceof Error ? err.message : String(err)
    const next = { ...fieldErrorsRef.current, [target]: message }
    fieldErrorsRef.current = next
    setFieldErrors(next)
    onClearSaved?.()
  }

  const runPrefAction = async (target: string, fn: () => Promise<void>): Promise<void> => {
    const { targetSeq, savedSeq } = beginTargetAction(target)
    try {
      await fn()
      finishTargetSuccess(target, targetSeq, savedSeq)
    } catch (err) {
      finishTargetError(target, targetSeq, err)
    }
  }

  const handleCompactionDraftChange = (nextPct: number): void => {
    setCompactionDraftPct(clampCompactionPct(nextPct))
  }

  const commitCompactionPct = (rawPct: number): void => {
    if (compactionSaving) return
    const clamped = clampCompactionPct(rawPct)
    if (clamped === lastCommittedCompactionPctRef.current) {
      setCompactionDraftPct(clamped)
      return
    }
    const { targetSeq, savedSeq } = beginTargetAction('compaction-threshold')
    lastCommittedCompactionPctRef.current = clamped
    setCompactionDraftPct(clamped)
    setCompactionSaving(true)
    void (async () => {
      try {
        await adapter.memory.updateCompactionThresholdRatio(clamped / 100)
        finishTargetSuccess('compaction-threshold', targetSeq, savedSeq)
      } catch (err) {
        const latestPct = clampCompactionPct(
          adapter.memory.state.getSnapshot().autoCompactionThresholdRatio * 100,
        )
        lastCommittedCompactionPctRef.current = latestPct
        if (mountedRef.current) {
          setCompactionDraftPct(latestPct)
        }
        finishTargetError('compaction-threshold', targetSeq, err)
      } finally {
        if (mountedRef.current) {
          setCompactionSaving(false)
        }
      }
    })()
  }

  const errorMessages = Object.values(fieldErrors)
  const actionError = errorMessages.length > 0 ? errorMessages.join(' · ') : null

  const chatPrefsUnavailable = generalPrefs.chatPrefsAvailable === false
  const chatPrefsEditable = generalPrefs.chatPrefsWritable && !chatPrefsUnavailable
  const showLinkOpening =
    generalPrefs.linkOpening !== undefined || chatPrefsEditable || chatPrefsUnavailable
  const showTranscriptView =
    generalPrefs.transcriptView !== undefined || chatPrefsEditable || chatPrefsUnavailable
  const compactionReadOnly = !memoryState.compactionWritable
  const compactionBusy = compactionSaving
  const isDefaultCompaction =
    compactionDraftPct === DEFAULT_COMPACTION_THRESHOLD_PCT &&
    committedCompactionPct === DEFAULT_COMPACTION_THRESHOLD_PCT &&
    !hasRawNumberDraft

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

      <SettingsCard title={t('settings.general.startupChat.title')} data-testid="settings-host-prefs">
        {chatPrefsUnavailable && (
          <SettingsBanner tone="info" data-testid="settings-chat-prefs-unavailable">
            {t('settings.common.unavailable')}
          </SettingsBanner>
        )}

        {showLinkOpening && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.linkOpening')}
            control={
              <SettingsSegment<SettingsLinkOpeningMode>
                value={generalPrefs.linkOpening ?? 'sidebar'}
                disabled={!chatPrefsEditable}
                ariaLabel={t('settings.plugins.hostPrefs.linkOpening')}
                data-testid="settings-general-link-opening"
                options={[
                  { value: 'sidebar', label: t('settings.plugins.hostPrefs.linkOpening.sidebar') },
                  { value: 'new-tab', label: t('settings.plugins.hostPrefs.linkOpening.newTab') },
                ]}
                onChange={next =>
                  void runPrefAction('link-opening', () => adapter.plugins.setLinkOpening(next))
                }
              />
            }
          />
        )}

        {showTranscriptView && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.transcriptView')}
            helpTip={t('settings.plugins.hostPrefs.transcriptViewDesc')}
            helpTipTestId="settings-transcript-view-help"
            control={
              <SettingsSegment<SettingsTranscriptViewMode>
                compact
                value={generalPrefs.transcriptView ?? getDefaultTranscriptViewMode()}
                disabled={!chatPrefsEditable}
                ariaLabel={t('settings.plugins.hostPrefs.transcriptView')}
                data-testid="settings-general-transcript-view"
                options={[
                  { value: 'compact', label: t('settings.plugins.hostPrefs.transcriptView.compact') },
                  { value: 'standard', label: t('settings.plugins.hostPrefs.transcriptView.standard') },
                  { value: 'detailed', label: t('settings.plugins.hostPrefs.transcriptView.detailed') },
                  { value: 'verbose', label: t('settings.plugins.hostPrefs.transcriptView.verbose') },
                ]}
                onChange={next =>
                  void runPrefAction('transcript-view', () => adapter.plugins.setTranscriptView(next))
                }
              />
            }
          />
        )}

        {memoryState.compactionAvailable && (
          <SettingsRow
            label={t('settings.memory.compaction.threshold')}
            helpTip={t('settings.memory.compaction.thresholdDesc')}
            helpTipTestId="settings-compaction-threshold-help"
            htmlFor={compactionThresholdId}
            data-testid="settings-memory-compaction"
            control={
              <SettingsSlider
                id={compactionThresholdId}
                compact
                showNumberInput
                numberSuffix="%"
                numberInputAriaLabel={t('settings.memory.compaction.numberInputAria')}
                numberInputTestId="settings-compaction-threshold-input"
                data-testid="settings-compaction-threshold-slider"
                min={MIN_COMPACTION_THRESHOLD_PCT}
                max={MAX_COMPACTION_THRESHOLD_PCT}
                step={1}
                value={compactionDraftPct}
                committedValue={committedCompactionPct}
                disabled={compactionReadOnly || compactionBusy}
                ariaLabel={t('settings.memory.compaction.threshold')}
                onChange={handleCompactionDraftChange}
                onCommit={commitCompactionPct}
                onRawDraftDirtyChange={setHasRawNumberDraft}
                trailing={
                  <SettingsButton
                    size="sm"
                    variant="default"
                    skipSliderBlurCommit
                    data-testid="settings-compaction-reset-default"
                    disabled={compactionReadOnly || compactionBusy || isDefaultCompaction}
                    onClick={() => commitCompactionPct(DEFAULT_COMPACTION_THRESHOLD_PCT)}
                  >
                    {t('settings.memory.compaction.resetDefault')}
                  </SettingsButton>
                }
              />
            }
          />
        )}
      </SettingsCard>
      <SettingsCard title={t('feedback.group')} data-testid="settings-feedback">
        <SettingsRow label={t('feedback.send')} control={
          <SettingsButton size="sm" onClick={() => openFeedback({ source: 'settings' })}>
            {t('feedback.open')}
          </SettingsButton>
        } />
        <SettingsRow
          label={t('feedback.proactive')}
          helpTip={t('feedback.help')}
          control={
            <SettingsToggle
              ariaLabel={t('feedback.proactive')}
              checked={generalPrefs.feedbackProactiveSuggest}
              disabled={savingFeedback || !generalPrefs.feedbackWritable}
              onChange={enabled => {
                setSavingFeedback(true)
                void runPrefAction('feedback', async () => {
                  try {
                    await adapter.plugins.setFeedbackProactiveSuggest(enabled)
                  } catch {
                    throw new Error(t('feedback.saveFailed'))
                  } finally {
                    if (mountedRef.current) setSavingFeedback(false)
                  }
                })
              }}
            />
          }
        />
      </SettingsCard>
    </div>
  )
}
