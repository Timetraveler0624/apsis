import { useEffect, useId, useState, type ReactNode } from 'react'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsRow,
  SettingsSectionHeader,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

export function SystemSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const uiModeState = useSettingsObservable(adapter.appearance.uiMode)
  const pluginsState = useSettingsObservable(adapter.plugins.state)
  const { generalPrefs } = pluginsState

  const [uiSwitchError, setUiSwitchError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [openingDoc, setOpeningDoc] = useState(false)

  const devToolsId = useId()

  useEffect(() => {
    if (uiModeState.status === 'idle') {
      void adapter.appearance.refreshUiMode()
    }
  }, [adapter.appearance, uiModeState.status])

  const handleSwitchNative = async (): Promise<void> => {
    setUiSwitchError(null)
    try {
      await adapter.appearance.switchToNativeUi()
    } catch (err) {
      setUiSwitchError(err instanceof Error ? err.message : String(err))
    }
  }

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenSettingsDocument = (): void => {
    setOpeningDoc(true)
    void runAction(() => adapter.plugins.openSettingsDocument()).finally(() => {
      setOpeningDoc(false)
    })
  }

  const showDevTools =
    generalPrefs.developerTools !== undefined || generalPrefs.developerToolsWritable

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="system">
      <SettingsSectionHeader
        title={t('settings.system.title')}
        subtitle={t('settings.system.subtitle')}
      />

      {actionError && (
        <SettingsBanner tone="danger">
          {`${t('settings.common.errorPrefix')}: ${actionError}`}
        </SettingsBanner>
      )}

      {/* 1. Interface Shell Mode */}
      <SettingsCard
        title={t('settings.appearance.uiMode.title')}
        description={t('settings.system.uiMode.desc')}
        data-testid="settings-system-uimode"
      >
        <SettingsRow
          label={
            uiModeState.mode === 'native'
              ? t('settings.appearance.uiMode.currentNative')
              : t('settings.appearance.uiMode.currentApsis')
          }
          description={
            uiModeState.overriddenByCliPatch
              ? uiModeState.requestedMode === 'native' && uiModeState.mode === 'apsis'
                ? t('settings.appearance.uiMode.cliOverridePersisted')
                : t('settings.appearance.uiMode.cliOverride')
              : uiModeState.restartRequired
                ? t('settings.appearance.uiMode.restartRequired')
                : !uiModeState.hotSwitchAvailable
                  ? t('settings.appearance.uiMode.hotSwitchUnavailable')
                  : undefined
          }
          control={
            <div className={opsCss.inlineGroup}>
              <SettingsBadge tone="neutral" dot>
                {uiModeState.mode === 'native' ? 'DSH' : 'Apsis'}
              </SettingsBadge>
              <SettingsButton
                disabled={uiModeState.status === 'switching' || uiModeState.mode === 'native'}
                data-testid="switch-native-ui-btn"
                onClick={() => {
                  void handleSwitchNative()
                }}
              >
                {uiModeState.status === 'switching'
                  ? t('settings.appearance.uiMode.switching')
                  : t('settings.appearance.uiMode.switchToNative')}
              </SettingsButton>
            </div>
          }
        />

        {(uiSwitchError || uiModeState.error) && (
          <SettingsBanner tone="danger">
            {`${t('settings.common.errorPrefix')}: ${uiSwitchError ?? uiModeState.error}`}
          </SettingsBanner>
        )}
      </SettingsCard>

      {/* 2. Diagnostics & Raw Configuration Escape Hatches */}
      <SettingsCard
        title={t('settings.system.diagnostics.title')}
        data-testid="settings-escape-hatches"
      >
        {showDevTools && (
          <SettingsRow
            label={t('settings.plugins.hostPrefs.developerTools')}
            htmlFor={devToolsId}
            control={
              <SettingsToggle
                id={devToolsId}
                checked={Boolean(generalPrefs.developerTools)}
                disabled={!generalPrefs.developerToolsWritable}
                ariaLabel={t('settings.plugins.hostPrefs.developerTools')}
                data-testid="settings-devtools-toggle"
                onChange={next => void runAction(() => adapter.plugins.setDeveloperTools(next))}
              />
            }
          />
        )}

        <SettingsRow
          label={t('settings.system.escape.openDocumentTitle')}
          description={t('settings.system.escape.openDocumentDesc')}
          control={
            <SettingsButton
              disabled={!pluginsState.canOpenSettingsDocument || openingDoc}
              data-testid="settings-open-raw-config"
              onClick={handleOpenSettingsDocument}
            >
              {t('settings.system.escape.openDocumentBtn')}
            </SettingsButton>
          }
        />

        <SettingsRow
          label={t('settings.system.escape.openClassicTitle')}
          description={t('settings.system.escape.openClassicDesc')}
          control={
            <SettingsButton
              variant="ghost"
              disabled={!pluginsState.canOpenClassicSettings}
              data-testid="settings-open-classic"
              onClick={() => adapter.plugins.openClassicSettings()}
            >
              {t('settings.system.escape.openClassicBtn')}
            </SettingsButton>
          }
        />
      </SettingsCard>
    </div>
  )
}
