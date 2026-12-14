import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { ApsisShellLocaleKey } from '../../i18n.js'
import { canPickLocalFile, pickLocalFile } from '../../shared/local-path-picker.js'
import type {
  SettingsBrowserCdpTestResult,
  SettingsBrowserFormValues,
  SettingsBrowserRunMode,
  SettingsBrowserStatus,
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
  SettingsRow,
  SettingsSectionHeader,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'

function resolveBrowserStatusMeta(status: SettingsBrowserStatus): {
  readonly tone: SettingsBadgeProps['tone']
  readonly labelKey: ApsisShellLocaleKey
} {
  switch (status) {
    case 'running':
      return { tone: 'success', labelKey: 'settings.browser.status.running' }
    case 'paused_for_human':
      return { tone: 'warm', labelKey: 'settings.browser.status.pausedForHuman' }
    case 'starting':
      return { tone: 'neutral', labelKey: 'settings.browser.status.starting' }
    case 'error':
      return { tone: 'danger', labelKey: 'settings.browser.status.error' }
    default:
      return { tone: 'neutral', labelKey: 'settings.browser.status.idle' }
  }
}

function resolveBrowserModeKey(mode: SettingsBrowserRunMode): ApsisShellLocaleKey {
  switch (mode) {
    case 'visible':
      return 'settings.browser.mode.visible'
    case 'remote_cdp':
      return 'settings.browser.mode.remoteCdp'
    default:
      return 'settings.browser.mode.headless'
  }
}

function parseBoundedInteger(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return null
  return Math.max(min, Math.min(max, Math.round(num)))
}

function isValidOptionalCdpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed = new URL(trimmed)
    return (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'ws:' ||
      parsed.protocol === 'wss:'
    )
  } catch {
    return false
  }
}

export function BrowserSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.browser.state)
  const { formValues, snapshot } = state

  const [idleMinutesDraft, setIdleMinutesDraft] = useState(String(formValues.idleTimeoutMinutes))
  const [viewportWidthDraft, setViewportWidthDraft] = useState(String(formValues.viewportWidth))
  const [viewportHeightDraft, setViewportHeightDraft] = useState(String(formValues.viewportHeight))
  const [executablePathDraft, setExecutablePathDraft] = useState(formValues.executablePath)
  const [pickingExecutable, setPickingExecutable] = useState(false)
  const canPickFile = canPickLocalFile()
  const [customCdpUrlDraft, setCustomCdpUrlDraft] = useState(formValues.customCdpUrl)

  const [busyTarget, setBusyTarget] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)
  const [cdpResult, setCdpResult] = useState<SettingsBrowserCdpTestResult | null>(null)

  const requestedInitialLoadRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!requestedInitialLoadRef.current && state.status !== 'loading' && !state.snapshot) {
      requestedInitialLoadRef.current = true
      void adapter.browser.refresh().catch(() => {
        // Reflected in adapter.browser.state
      })
    }
  }, [adapter.browser, state.status, state.snapshot])

  useEffect(() => {
    setIdleMinutesDraft(String(formValues.idleTimeoutMinutes))
  }, [formValues.idleTimeoutMinutes])

  useEffect(() => {
    setViewportWidthDraft(String(formValues.viewportWidth))
  }, [formValues.viewportWidth])

  useEffect(() => {
    setViewportHeightDraft(String(formValues.viewportHeight))
  }, [formValues.viewportHeight])

  useEffect(() => {
    setExecutablePathDraft(formValues.executablePath)
  }, [formValues.executablePath])

  useEffect(() => {
    setCustomCdpUrlDraft(formValues.customCdpUrl)
  }, [formValues.customCdpUrl])

  const enabledId = useId()
  const headlessId = useId()
  const idleTimeoutId = useId()
  const viewportWidthId = useId()
  const viewportHeightId = useId()
  const executablePathId = useId()
  const customCdpUrlId = useId()

  const readOnly = !state.writable

  const runAction = async (target: string, fn: () => Promise<void>): Promise<void> => {
    setActionError(null)
    setSavedNotice(false)
    setBusyTarget(target)
    try {
      await fn()
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setBusyTarget(prev => (prev === target ? null : prev))
      }
    }
  }

  const handleSaveIdleTimeout = (): void => {
    const parsed = parseBoundedInteger(idleMinutesDraft, 1, 240)
    if (parsed === null) {
      setActionError(t('settings.browser.invalidNumber'))
      setIdleMinutesDraft(String(formValues.idleTimeoutMinutes))
      return
    }
    setIdleMinutesDraft(String(parsed))
    void runAction('idle-timeout', async () => {
      await adapter.browser.updateField('idleTimeoutMinutes', parsed)
      if (mountedRef.current) setSavedNotice(true)
    })
  }

  const handleSaveAdvanced = (): void => {
    const nextWidth = parseBoundedInteger(viewportWidthDraft, 360, 3840)
    const nextHeight = parseBoundedInteger(viewportHeightDraft, 320, 2160)
    if (nextWidth === null || nextHeight === null) {
      setActionError(t('settings.browser.invalidNumber'))
      if (nextWidth === null) setViewportWidthDraft(String(formValues.viewportWidth))
      if (nextHeight === null) setViewportHeightDraft(String(formValues.viewportHeight))
      return
    }
    const nextExec = executablePathDraft.trim()
    const nextCdp = customCdpUrlDraft.trim()
    if (!isValidOptionalCdpUrl(nextCdp)) {
      setActionError(t('settings.browser.invalidCdpUrl'))
      return
    }

    const patch: Partial<SettingsBrowserFormValues> = {
      ...(nextWidth !== formValues.viewportWidth ? { viewportWidth: nextWidth } : {}),
      ...(nextHeight !== formValues.viewportHeight ? { viewportHeight: nextHeight } : {}),
      ...(nextExec !== formValues.executablePath ? { executablePath: nextExec } : {}),
      ...(nextCdp !== formValues.customCdpUrl ? { customCdpUrl: nextCdp } : {}),
    }
    setViewportWidthDraft(String(nextWidth))
    setViewportHeightDraft(String(nextHeight))
    if (Object.keys(patch).length === 0) return

    void runAction('browser-advanced', async () => {
      if (typeof adapter.browser.updateFields === 'function') {
        await adapter.browser.updateFields(patch)
      } else {
        for (const [k, v] of Object.entries(patch)) {
          await adapter.browser.updateField(k as keyof SettingsBrowserFormValues, v as never)
        }
      }
      if (mountedRef.current) setSavedNotice(true)
    })
  }

  const handleTestRemoteCdp = (): void => {
    setCdpResult(null)
    void runAction('test-cdp', async () => {
      const res = await adapter.browser.testRemoteCdp(customCdpUrlDraft.trim())
      if (mountedRef.current) {
        setCdpResult(res)
      }
    })
  }

  const statusMeta = resolveBrowserStatusMeta(snapshot?.status ?? 'idle')
  const isInstanceActive =
    snapshot?.status === 'running' ||
    snapshot?.status === 'paused_for_human' ||
    snapshot?.status === 'starting'

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="browser">
      <SettingsSectionHeader
        title={t('settings.browser.title')}
        subtitle={t('settings.browser.subtitle')}
      />

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() => void runAction('refresh', () => adapter.browser.refresh())}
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

      {savedNotice && !actionError && (
        <SettingsBanner tone="success">{t('settings.common.saved')}</SettingsBanner>
      )}

      {state.status === 'loading' && !snapshot && !state.available ? (
        <SettingsEmptyState message={t('settings.common.loading')} />
      ) : !state.available ? (
        <SettingsEmptyState
          message={t('settings.common.unavailable')}
          action={
            <SettingsButton
              size="sm"
              disabled={busyTarget !== null}
              data-testid="settings-browser-retry-btn"
              onClick={() => void runAction('refresh', () => adapter.browser.refresh())}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        />
      ) : (
        <>
          {readOnly && (
            <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
          )}

          <SettingsCard
            title={t('settings.browser.core.title')}
            data-testid="settings-browser-core"
            actions={
              <div className={opsCss.inlineGroup}>
                <SettingsBadge tone={statusMeta.tone} dot>
                  {t(statusMeta.labelKey)}
                </SettingsBadge>
                {isInstanceActive && snapshot && (
                  <SettingsBadge tone="neutral">
                    {t(resolveBrowserModeKey(snapshot.mode))}
                  </SettingsBadge>
                )}
                {isInstanceActive && (
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={busyTarget !== null}
                    data-testid="settings-browser-close-btn"
                    onClick={() => void runAction('close', () => adapter.browser.closeBrowser())}
                  >
                    {t('settings.browser.closeNow')}
                  </SettingsButton>
                )}
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={busyTarget !== null}
                  data-testid="settings-browser-refresh-btn"
                  onClick={() => void runAction('refresh', () => adapter.browser.refresh())}
                >
                  {t('settings.common.refresh')}
                </SettingsButton>
              </div>
            }
          >
            {snapshot?.executableLabel && (
              <div className={opsCss.statusStrip}>
                <span className={opsCss.metaMuted}>
                  {t('settings.browser.detectedExecutable', { label: snapshot.executableLabel })}
                </span>
              </div>
            )}

            <SettingsRow
              label={t('settings.browser.enabled')}
              description={t('settings.browser.enabledDesc')}
              htmlFor={enabledId}
              control={
                <SettingsToggle
                  id={enabledId}
                  checked={formValues.enabled}
                  disabled={readOnly || busyTarget !== null}
                  ariaLabel={t('settings.browser.enabled')}
                  data-testid="settings-browser-enabled"
                  onChange={next =>
                    void runAction('enabled', async () => {
                      await adapter.browser.updateField('enabled', next)
                      if (mountedRef.current) setSavedNotice(true)
                    })
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.browser.defaultHeadless')}
              description={t('settings.browser.defaultHeadlessDesc')}
              htmlFor={headlessId}
              muted={!formValues.enabled}
              control={
                <SettingsToggle
                  id={headlessId}
                  checked={formValues.defaultHeadless}
                  disabled={readOnly || !formValues.enabled || busyTarget !== null}
                  ariaLabel={t('settings.browser.defaultHeadless')}
                  data-testid="settings-browser-headless"
                  onChange={next =>
                    void runAction('headless', async () => {
                      await adapter.browser.updateField('defaultHeadless', next)
                      if (mountedRef.current) setSavedNotice(true)
                    })
                  }
                />
              }
            />

            <SettingsRow
              label={t('settings.browser.idleTimeoutMinutes')}
              description={t('settings.browser.idleTimeoutMinutesDesc')}
              htmlFor={idleTimeoutId}
              muted={!formValues.enabled}
              control={
                <div className={opsCss.inlineGroupNowrap}>
                  <SettingsInput
                    id={idleTimeoutId}
                    type="number"
                    min={1}
                    max={240}
                    mono
                    disabled={readOnly || !formValues.enabled || busyTarget !== null}
                    className={opsCss.compactNumberInput}
                    data-testid="settings-browser-idle-timeout"
                    value={idleMinutesDraft}
                    onChange={e => setIdleMinutesDraft(e.target.value)}
                  />
                  <SettingsButton
                    size="sm"
                    disabled={readOnly || !formValues.enabled || busyTarget !== null}
                    data-testid="settings-browser-idle-save"
                    onClick={handleSaveIdleTimeout}
                  >
                    {t('settings.common.save')}
                  </SettingsButton>
                </div>
              }
            />

            <SettingsDisclosure
              label={t('settings.common.advancedToggle')}
              data-testid="settings-browser-advanced"
            >
              <div className={settingsControlsCss.fieldGrid}>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={viewportWidthId}>
                    {t('settings.browser.viewportWidth')}
                  </label>
                  <SettingsInput
                    id={viewportWidthId}
                    type="number"
                    min={360}
                    max={3840}
                    mono
                    disabled={readOnly || busyTarget !== null}
                    data-testid="settings-browser-viewport-width"
                    value={viewportWidthDraft}
                    onChange={e => setViewportWidthDraft(e.target.value)}
                  />
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={viewportHeightId}>
                    {t('settings.browser.viewportHeight')}
                  </label>
                  <SettingsInput
                    id={viewportHeightId}
                    type="number"
                    min={320}
                    max={2160}
                    mono
                    disabled={readOnly || busyTarget !== null}
                    data-testid="settings-browser-viewport-height"
                    value={viewportHeightDraft}
                    onChange={e => setViewportHeightDraft(e.target.value)}
                  />
                </div>
              </div>

              <div className={settingsControlsCss.fieldCell}>
                <label className={settingsControlsCss.fieldCellLabel} htmlFor={executablePathId}>
                  {t('settings.browser.executablePath')}
                </label>
                <div className={opsCss.inlineInputRow}>
                  <SettingsInput
                    id={executablePathId}
                    mono
                    className={opsCss.flexInput}
                    disabled={readOnly || busyTarget !== null}
                    placeholder={t('settings.browser.executablePathPlaceholder')}
                    data-testid="settings-browser-executable-path"
                    value={executablePathDraft}
                    onChange={e => setExecutablePathDraft(e.target.value)}
                  />
                  {canPickFile && (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={readOnly || busyTarget !== null || pickingExecutable}
                      data-testid="settings-browser-executable-browse"
                      onClick={() => {
                        if (pickingExecutable) return
                        setPickingExecutable(true)
                        void pickLocalFile({
                          title: t('settings.browser.executablePath'),
                          defaultPath: executablePathDraft.trim() || undefined,
                        })
                          .then(res => {
                            if (res.ok && !res.canceled && res.path) {
                              setExecutablePathDraft(res.path)
                            }
                          })
                          .finally(() => setPickingExecutable(false))
                      }}
                    >
                      {t('agentProfile.persona.browseFileBtn')}
                    </SettingsButton>
                  )}
                </div>
              </div>

              <div className={settingsControlsCss.fieldCell}>
                <label className={settingsControlsCss.fieldCellLabel} htmlFor={customCdpUrlId}>
                  {t('settings.browser.customCdpUrl')}
                </label>
                <div className={opsCss.inlineInputRow}>
                  <SettingsInput
                    id={customCdpUrlId}
                    type="url"
                    mono
                    className={opsCss.flexInput}
                    disabled={readOnly || busyTarget !== null}
                    placeholder={t('settings.browser.customCdpUrlPlaceholder')}
                    data-testid="settings-browser-cdp-url"
                    value={customCdpUrlDraft}
                    onChange={e => {
                      setCustomCdpUrlDraft(e.target.value)
                      setCdpResult(null)
                    }}
                  />
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={busyTarget !== null || !customCdpUrlDraft.trim()}
                    data-testid="settings-browser-test-cdp"
                    onClick={handleTestRemoteCdp}
                  >
                    {busyTarget === 'test-cdp'
                      ? t('settings.browser.testingCdp')
                      : t('settings.browser.testCdp')}
                  </SettingsButton>
                </div>
              </div>

              {cdpResult && (
                <SettingsBanner
                  tone={cdpResult.ok ? 'success' : 'danger'}
                  data-testid="settings-browser-cdp-result"
                >
                  {cdpResult.ok
                    ? cdpResult.browser
                      ? typeof cdpResult.targetsCount === 'number'
                        ? t('settings.browser.testCdpOk', {
                            browser: cdpResult.browser,
                            targets: cdpResult.targetsCount,
                          })
                        : t('settings.browser.testCdpOkBrowserOnly', {
                            browser: cdpResult.browser,
                          })
                      : (cdpResult.summary ?? t('settings.browser.testCdpOkSimple'))
                    : t('settings.browser.testCdpFailed', {
                        error: cdpResult.error ?? t('settings.common.errorPrefix'),
                      })}
                </SettingsBanner>
              )}

              <div className={opsCss.inlineGroup}>
                <SettingsButton
                  size="sm"
                  disabled={readOnly || busyTarget !== null}
                  data-testid="settings-browser-advanced-save"
                  onClick={handleSaveAdvanced}
                >
                  {busyTarget === 'browser-advanced'
                    ? t('settings.common.saving')
                    : t('settings.common.save')}
                </SettingsButton>
              </div>
            </SettingsDisclosure>
          </SettingsCard>
        </>
      )}
    </div>
  )
}
