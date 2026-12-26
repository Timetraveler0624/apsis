import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { isEngineNoisePlugin, RuntimeModulesInventory } from './PluginsAdvancedSection.js'
import { useDesktopUpdates } from '../../updates/desktop-updates.js'
import { AppUpdatesCard } from './AppUpdatesCard.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsRow,
  SettingsSectionHeader,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

function formatLanguageLabel(id: string): string {
  const normalized = id.trim().toLowerCase().replace(/^apsis-auto-/, '')
  switch (normalized) {
    case 'typescript':
    case 'ts':
      return 'TypeScript / JS'
    case 'python':
    case 'py':
      return 'Python'
    case 'rust':
      return 'Rust'
    case 'go':
      return 'Go'
    case 'cpp':
      return 'C / C++'
    case 'lua':
      return 'Lua'
    case 'java':
      return 'Java'
    case 'zig':
      return 'Zig'
    default:
      return id
  }
}

function formatExecutableBasename(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const parts = trimmed.split(/[\\/]/)
  const base = parts[parts.length - 1] ?? trimmed
  return base.replace(/\.(?:exe|cmd|bat)$/i, '')
}

export function SystemSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const updates = useDesktopUpdates()
  const uiModeState = useSettingsObservable(adapter.appearance.uiMode)
  const pluginsState = useSettingsObservable(adapter.plugins.state)
  const { generalPrefs, lspAutoSnapshot } = pluginsState

  const [uiSwitchError, setUiSwitchError] = useState<string | null>(null)
  const [confirmingNativeSwitch, setConfirmingNativeSwitch] = useState(false)
  const [modulesOpen, setModulesOpen] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [openingDoc, setOpeningDoc] = useState(false)
  const requestedLspLoadRef = useRef(false)
  const requestedModulesLoadRef = useRef(false)
  const lspAutoRetryCountRef = useRef(0)

  const devToolsId = useId()

  useEffect(() => {
    if (uiModeState.status === 'idle') {
      void adapter.appearance.refreshUiMode()
    }
  }, [adapter.appearance, uiModeState.status])

  useEffect(() => {
    if (pluginsState.lspAutoStatus === 'idle' && !requestedLspLoadRef.current) {
      requestedLspLoadRef.current = true
      lspAutoRetryCountRef.current = 0
      void adapter.plugins.loadLspAuto().catch(() => {
        // Error state is reflected on adapter.plugins.state
      })
    }
  }, [adapter.plugins, pluginsState.lspAutoStatus])

  useEffect(() => {
    if (
      !lspAutoSnapshot ||
      lspAutoSnapshot.settled ||
      pluginsState.lspAutoStatus !== 'ready' ||
      lspAutoRetryCountRef.current >= 3
    ) {
      return
    }
    const timer = setTimeout(() => {
      lspAutoRetryCountRef.current += 1
      void adapter.plugins.loadLspAuto().catch(() => {
        // Error state is reflected on adapter.plugins.state
      })
    }, 1500)
    return () => clearTimeout(timer)
  }, [adapter.plugins, lspAutoSnapshot, pluginsState.lspAutoStatus])

  const handleConfirmSwitchNative = async (): Promise<void> => {
    setUiSwitchError(null)
    setConfirmingNativeSwitch(false)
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

  const handleModulesToggle = (nextOpen: boolean): void => {
    setModulesOpen(nextOpen)
    if (nextOpen && pluginsState.status === 'idle' && !requestedModulesLoadRef.current) {
      requestedModulesLoadRef.current = true
      void adapter.plugins.load().catch(() => {
        // Error state is reflected on adapter.plugins.state
      })
    }
  }

  const visibleModulesCount = useMemo(
    () => pluginsState.plugins.filter(p => !isEngineNoisePlugin(p)).length,
    [pluginsState.plugins],
  )

  const lspServers = lspAutoSnapshot?.servers ?? []
  const lspActiveServers = useMemo(
    () => lspServers.filter(s => s.status === 'active'),
    [lspServers],
  )
  const lspOtherServers = useMemo(
    () => lspServers.filter(s => s.status !== 'active'),
    [lspServers],
  )

  const lspSummaryText = useMemo(() => {
    if (pluginsState.lspAutoStatus === 'loading' && !lspAutoSnapshot) {
      return t('settings.system.lspAuto.probing')
    }
    if (pluginsState.lspAutoStatus === 'error' && !lspAutoSnapshot) {
      return pluginsState.lspAutoError ?? t('settings.system.lspAuto.error')
    }
    if (!pluginsState.lspAutoAvailable || !lspAutoSnapshot) {
      return t('settings.system.lspAuto.unavailable')
    }
    if (!lspAutoSnapshot.enabled) {
      return t('settings.system.lspAuto.disabled')
    }
    if (lspAutoSnapshot.activeCount === 0 && !lspAutoSnapshot.settled) {
      return t('settings.system.lspAuto.probing')
    }
    if (lspAutoSnapshot.activeCount === 0) {
      return t('settings.system.lspAuto.noneActive')
    }
    return t('settings.system.lspAuto.activeSummary', {
      active: lspAutoSnapshot.activeCount,
      total: lspServers.length,
    })
  }, [lspAutoSnapshot, lspServers.length, pluginsState.lspAutoAvailable, pluginsState.lspAutoError, pluginsState.lspAutoStatus, t])

  const showDevTools =
    generalPrefs.developerTools !== undefined || generalPrefs.developerToolsWritable

  const modulesDisclosureLabel =
    pluginsState.status === 'idle' && visibleModulesCount === 0
      ? t('settings.system.modules.disclosureIdle')
      : t('settings.system.modules.disclosure', { count: visibleModulesCount })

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

      <AppUpdatesCard updates={updates} t={t} />

      {/* 1. Auto-LSP Status Card */}
      <SettingsCard
        title={t('settings.system.lspAuto.title')}
        description={lspSummaryText}
        data-testid="settings-system-lsp-auto"
        actions={
          <SettingsButton
            variant="default"
            size="sm"
            disabled={pluginsState.lspAutoStatus === 'loading'}
            data-testid="settings-lsp-auto-refresh"
            onClick={() => {
              lspAutoRetryCountRef.current = 0
              void runAction(() => adapter.plugins.loadLspAuto())
            }}
          >
            {t('settings.common.refresh')}
          </SettingsButton>
        }
      >
        {pluginsState.lspAutoError && (
          <SettingsBanner tone="danger">{pluginsState.lspAutoError}</SettingsBanner>
        )}
        {lspServers.length > 0 && (
          <div className={opsCss.lspChipGrid} role="list">
            {lspActiveServers.map(server => {
              const binary = formatExecutableBasename(server.command ?? server.executable)
              return (
                <div
                  key={server.id}
                  role="listitem"
                  className={`${opsCss.lspChip} ${opsCss.lspChipActive}`}
                  title={server.executable ?? server.command ?? server.providerId}
                >
                  <span className={opsCss.lspChipDot} aria-hidden="true" />
                  <span>{formatLanguageLabel(server.id)}</span>
                  {binary && <span className={opsCss.lspChipCmd}>{binary}</span>}
                </div>
              )
            })}
            {lspOtherServers.map(server => {
              const statusLabel =
                server.status === 'disabled'
                  ? t('settings.system.lspAuto.status.disabled')
                  : server.status === 'conflict'
                    ? t('settings.system.lspAuto.status.conflict')
                    : server.status === 'timeout'
                      ? t('settings.system.lspAuto.status.timeout')
                      : server.status === 'error'
                        ? t('settings.system.lspAuto.status.error')
                        : server.status === 'pending'
                          ? t('settings.system.lspAuto.status.pending')
                          : null
              const tooltip =
                server.reason ??
                (server.status === 'not-found'
                  ? t('settings.system.lspAuto.status.notFound')
                  : statusLabel ?? server.status)
              return (
                <div key={server.id} role="listitem" className={opsCss.lspChip} title={tooltip}>
                  <span>{formatLanguageLabel(server.id)}</span>
                  {statusLabel && <span className={opsCss.lspChipCmd}>{statusLabel}</span>}
                </div>
              )
            })}
          </div>
        )}
        <span className={opsCss.subtleNote}>{t('settings.system.lspAuto.aiHint')}</span>
      </SettingsCard>

      {/* 2. Plugins & Runtime Modules */}
      <SettingsCard
        title={t('settings.plugins.title')}
        data-testid="settings-system-plugins"
      >
        <SettingsRow
          label={t('settings.system.plugins.managerTitle')}
          description={t('settings.system.plugins.managerDesc')}
          control={
            <SettingsButton
              variant="default"
              disabled={!pluginsState.canOpenPluginManager}
              data-testid="settings-open-plugin-manager"
              onClick={() => adapter.plugins.openPluginManager()}
            >
              {t('settings.plugins.list.openManager')}
            </SettingsButton>
          }
        />

        <SettingsDisclosure
          label={modulesDisclosureLabel}
          open={modulesOpen}
          onToggle={handleModulesToggle}
          data-testid="settings-system-modules-disclosure"
        >
          <RuntimeModulesInventory adapter={adapter} t={t} />
        </SettingsDisclosure>
      </SettingsCard>

      {/* 3. Interface Shell Mode */}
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
                variant="default"
                disabled={uiModeState.status === 'switching' || uiModeState.mode === 'native'}
                data-testid="switch-native-ui-btn"
                onClick={() => setConfirmingNativeSwitch(prev => !prev)}
              >
                {uiModeState.status === 'switching'
                  ? t('settings.appearance.uiMode.switching')
                  : t('settings.appearance.uiMode.switchToNative')}
              </SettingsButton>
            </div>
          }
        />

        {confirmingNativeSwitch && uiModeState.mode !== 'native' && (
          <div className={opsCss.confirmInlineBar} data-testid="switch-native-ui-confirm-bar">
            <span className={opsCss.confirmInlineText}>
              {t('settings.system.uiMode.confirmNotice')}
            </span>
            <div className={opsCss.inlineGroup}>
              <SettingsButton
                variant="default"
                size="sm"
                data-testid="switch-native-ui-confirm"
                onClick={() => {
                  void handleConfirmSwitchNative()
                }}
              >
                {t('settings.system.uiMode.confirmBtn')}
              </SettingsButton>
              <SettingsButton
                variant="ghost"
                size="sm"
                data-testid="switch-native-ui-cancel"
                onClick={() => setConfirmingNativeSwitch(false)}
              >
                {t('settings.common.cancel')}
              </SettingsButton>
            </div>
          </div>
        )}

        {(uiSwitchError || uiModeState.error) && (
          <SettingsBanner tone="danger">
            {`${t('settings.common.errorPrefix')}: ${uiSwitchError ?? uiModeState.error}`}
          </SettingsBanner>
        )}
      </SettingsCard>

      {/* 4. Diagnostics */}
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
              variant="default"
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
              variant="default"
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
