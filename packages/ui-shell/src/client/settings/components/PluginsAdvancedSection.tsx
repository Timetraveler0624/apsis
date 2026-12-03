import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ApsisShellLocaleKey } from '../../i18n.js'
import type {
  SettingsBusyEnterBehavior,
  SettingsLinkOpeningMode,
  SettingsPerformanceUsageMode,
  SettingsPluginPhase,
  SettingsPluginRow,
  SettingsTranscriptViewMode,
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
  SettingsSegment,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'

export type SettingsPluginOrigin = 'apsis' | 'external' | 'builtin'
export type SettingsPluginsFilter = 'all' | 'apsis' | 'enabled' | 'disabled'

/**
 * Classifies a plugin row by package origin so Apsis & external plugins appear
 * upfront while core DSH built-in plugins stay neatly tucked behind a disclosure.
 */
export function classifyPluginOrigin(plugin: SettingsPluginRow): SettingsPluginOrigin {
  const mod = plugin.moduleName.trim().toLowerCase()
  const id = plugin.id.trim().toLowerCase()
  if (mod.startsWith('@apsis-ai/') || id.startsWith('apsis-')) {
    return 'apsis'
  }
  if (
    mod.startsWith('@deepseek-ai/dsh-') ||
    mod.startsWith('@deepseek-ai/cordis') ||
    mod.startsWith('@cordisjs/') ||
    mod.startsWith('cordis:') ||
    mod.startsWith('cordis-plugin-')
  ) {
    return 'builtin'
  }
  return 'external'
}

function resolvePluginPhaseMeta(
  plugin: SettingsPluginRow,
): { readonly tone: SettingsBadgeProps['tone']; readonly labelKey: ApsisShellLocaleKey } {
  const phase: SettingsPluginPhase = plugin.phase
  if (!plugin.enabled && phase === null) {
    return { tone: 'neutral', labelKey: 'settings.plugins.list.phase.inactive' }
  }
  switch (phase) {
    case 'active':
      return { tone: 'success', labelKey: 'settings.plugins.list.phase.active' }
    case 'loading':
      return { tone: 'warn', labelKey: 'settings.plugins.list.phase.loading' }
    case 'pending':
      return { tone: 'warn', labelKey: 'settings.plugins.list.phase.pending' }
    case 'failed':
      return { tone: 'danger', labelKey: 'settings.plugins.list.phase.failed' }
    case 'unloading':
      return { tone: 'neutral', labelKey: 'settings.plugins.list.phase.unloading' }
    default:
      return plugin.enabled
        ? { tone: 'neutral', labelKey: 'settings.plugins.list.phase.pending' }
        : { tone: 'neutral', labelKey: 'settings.plugins.list.phase.inactive' }
  }
}

export function PluginsAdvancedSection({
  adapter,
  t: explicitT,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.plugins.state)

  const [query, setQuery] = useState('')
  const [pluginFilter, setPluginFilter] = useState<SettingsPluginsFilter>('all')
  const [builtinsOpenOverride, setBuiltinsOpenOverride] = useState<boolean | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [openingDoc, setOpeningDoc] = useState(false)
  const requestedInitialLoadRef = useRef(false)

  const searchId = useId()
  const devToolsId = useId()

  useEffect(() => {
    if (state.status === 'idle' && !requestedInitialLoadRef.current) {
      requestedInitialLoadRef.current = true
      void adapter.plugins.load().catch(() => {
        // Error state is reflected on adapter.plugins.state
      })
    }
  }, [adapter.plugins, state.status])

  const pluginCounts = useMemo(() => {
    let apsis = 0
    let enabled = 0
    let disabled = 0
    for (const plugin of state.plugins) {
      if (classifyPluginOrigin(plugin) === 'apsis') apsis += 1
      if (plugin.enabled) enabled += 1
      else disabled += 1
    }
    return { total: state.plugins.length, apsis, enabled, disabled }
  }, [state.plugins])

  const normalizedQuery = query.trim().toLowerCase()
  const hasQuery = normalizedQuery.length > 0

  const { primaryPlugins, builtinPlugins } = useMemo(() => {
    const primary: Array<{
      readonly plugin: SettingsPluginRow
      readonly origin: SettingsPluginOrigin
    }> = []
    const builtins: Array<{
      readonly plugin: SettingsPluginRow
      readonly origin: SettingsPluginOrigin
    }> = []

    for (const plugin of state.plugins) {
      const origin = classifyPluginOrigin(plugin)
      if (pluginFilter === 'apsis' && origin !== 'apsis') continue
      if (pluginFilter === 'enabled' && !plugin.enabled) continue
      if (pluginFilter === 'disabled' && plugin.enabled) continue
      if (
        normalizedQuery &&
        !(
          plugin.title.toLowerCase().includes(normalizedQuery) ||
          plugin.moduleName.toLowerCase().includes(normalizedQuery) ||
          plugin.id.toLowerCase().includes(normalizedQuery) ||
          (plugin.description?.toLowerCase().includes(normalizedQuery) ?? false)
        )
      ) {
        continue
      }
      if (origin === 'builtin') {
        builtins.push({ plugin, origin })
      } else {
        primary.push({ plugin, origin })
      }
    }

    return { primaryPlugins: primary, builtinPlugins: builtins }
  }, [normalizedQuery, pluginFilter, state.plugins])

  const hasZeroPrimaryMatches = primaryPlugins.length === 0
  const autoExpandBuiltins = hasQuery || hasZeroPrimaryMatches

  useEffect(() => {
    setBuiltinsOpenOverride(null)
  }, [hasQuery, hasZeroPrimaryMatches, pluginFilter])

  const builtinsExpanded = builtinsOpenOverride ?? autoExpandBuiltins
  const totalMatchedPlugins = primaryPlugins.length + builtinPlugins.length

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleTogglePlugin = (plugin: SettingsPluginRow, nextEnabled: boolean): void => {
    if (!plugin.entryId) return
    void runAction(() => adapter.plugins.setPluginEnabled(plugin.entryId!, nextEnabled))
  }

  const handleOpenSettingsDocument = (): void => {
    setOpeningDoc(true)
    void runAction(() => adapter.plugins.openSettingsDocument()).finally(() => {
      setOpeningDoc(false)
    })
  }

  const { generalPrefs } = state
  const showBusyEnter = generalPrefs.busyEnter !== undefined || generalPrefs.busyEnterWritable
  const showLinkOpening = generalPrefs.linkOpening !== undefined || generalPrefs.chatPrefsWritable
  const showTranscriptView =
    generalPrefs.transcriptView !== undefined || generalPrefs.chatPrefsWritable
  const showPerformanceUsage =
    generalPrefs.performanceUsage !== undefined || generalPrefs.chatPrefsWritable
  const showDevTools =
    generalPrefs.developerTools !== undefined || generalPrefs.developerToolsWritable
  const hasAnyHostPref =
    showBusyEnter ||
    showLinkOpening ||
    showTranscriptView ||
    showPerformanceUsage ||
    showDevTools

  const renderPluginCard = (
    plugin: SettingsPluginRow,
    origin: SettingsPluginOrigin,
  ): ReactNode => {
    const phaseMeta = resolvePluginPhaseMeta(plugin)
    const toggleKey = plugin.entryId ?? plugin.id
    const isToggling = state.togglingIds.includes(toggleKey)
    const toggleDisabled =
      !state.managementAvailable ||
      !plugin.entryId ||
      Boolean(plugin.isProtected) ||
      Boolean(plugin.readOnlyReason) ||
      isToggling

    return (
      <div
        key={plugin.id}
        role="listitem"
        className={opsCss.pluginCard}
        data-apsis-plugin-row={plugin.id}
        data-plugin-origin={origin}
      >
        <div className={opsCss.pluginCardHead}>
          <div className={opsCss.pluginCardTitleGroup}>
            <span className={opsCss.pluginCardTitle} title={plugin.title}>
              {plugin.title}
            </span>
            <SettingsBadge tone={phaseMeta.tone} dot>
              {t(phaseMeta.labelKey)}
            </SettingsBadge>
            {origin === 'external' && (
              <SettingsBadge tone="neutral">
                {t('settings.plugins.list.externalOrigin')}
              </SettingsBadge>
            )}
          </div>

          <div className={opsCss.pluginControls}>
            <SettingsToggle
              checked={plugin.enabled}
              disabled={toggleDisabled}
              ariaLabel={plugin.title}
              data-testid={`settings-plugin-toggle-${plugin.id}`}
              onChange={next => handleTogglePlugin(plugin, next)}
            />
          </div>
        </div>

        <span className={opsCss.pluginCardModule} title={plugin.moduleName}>
          {plugin.moduleName}
        </span>

        {plugin.description && (
          <span className={opsCss.pluginCardDesc} title={plugin.description}>
            {plugin.description}
          </span>
        )}

        {plugin.isProtected && (
          <span className={opsCss.subtleNote}>
            {t('settings.plugins.list.protectedHint')}
          </span>
        )}
        {plugin.readOnlyReason && (
          <span className={opsCss.subtleNote}>{plugin.readOnlyReason}</span>
        )}
        {plugin.diagnostic && (
          <span className={opsCss.pluginDiagnostic}>{plugin.diagnostic}</span>
        )}
      </div>
    )
  }

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="plugins">
      <SettingsSectionHeader
        title={t('settings.plugins.title')}
        subtitle={t('settings.plugins.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={state.status === 'loading'}
            onClick={() => void runAction(() => adapter.plugins.load())}
          >
            {t('settings.common.refresh')}
          </SettingsButton>
        }
      />

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() => void runAction(() => adapter.plugins.load())}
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

      {/* Installed Plugins Inventory */}
      <SettingsCard
        title={t('settings.plugins.list.title')}
        data-testid="settings-plugins-inventory"
        actions={
          <SettingsButton
            variant="default"
            size="sm"
            disabled={!state.canOpenPluginManager}
            data-testid="settings-open-plugin-manager"
            onClick={() => adapter.plugins.openPluginManager()}
          >
            {t('settings.plugins.list.openManager')}
          </SettingsButton>
        }
      >
        <div className={settingsControlsCss.filterToolbar}>
          <div className={settingsControlsCss.filterQueryBox}>
            <SettingsInput
              id={searchId}
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('settings.plugins.list.searchPlaceholder')}
              aria-label={t('settings.plugins.list.searchPlaceholder')}
              data-testid="settings-plugins-search"
            />
          </div>
          <SettingsSegment<SettingsPluginsFilter>
            compact
            value={pluginFilter}
            onChange={setPluginFilter}
            ariaLabel={t('settings.plugins.list.title')}
            data-testid="settings-plugins-filter"
            options={[
              {
                value: 'all',
                label: t('settings.plugins.list.filterAll', { count: pluginCounts.total }),
              },
              {
                value: 'apsis',
                label: t('settings.plugins.list.filterApsis', { count: pluginCounts.apsis }),
              },
              {
                value: 'enabled',
                label: t('settings.plugins.list.filterEnabled', { count: pluginCounts.enabled }),
              },
              {
                value: 'disabled',
                label: t('settings.plugins.list.filterDisabled', { count: pluginCounts.disabled }),
              },
            ]}
          />
        </div>

        {state.status === 'loading' && state.plugins.length === 0 ? (
          <SettingsEmptyState message={t('settings.common.loading')} />
        ) : totalMatchedPlugins === 0 ? (
          <SettingsEmptyState message={t('settings.plugins.list.empty')} />
        ) : (
          <div
            className={opsCss.pluginScrollViewport}
            data-testid="settings-plugins-scroll-viewport"
          >
            {primaryPlugins.length > 0 && (
              <div className={opsCss.pluginCardGrid} role="list">
                {primaryPlugins.map(({ plugin, origin }) => renderPluginCard(plugin, origin))}
              </div>
            )}

            {pluginFilter !== 'apsis' && builtinPlugins.length > 0 && (
              <SettingsDisclosure
                label={t('settings.plugins.list.builtinsDisclosure', {
                  count: builtinPlugins.length,
                })}
                open={builtinsExpanded}
                onToggle={next => setBuiltinsOpenOverride(next)}
                data-testid="settings-plugins-builtin-disclosure"
              >
                <div className={opsCss.pluginCardGrid} role="list">
                  {builtinPlugins.map(({ plugin, origin }) => renderPluginCard(plugin, origin))}
                </div>
              </SettingsDisclosure>
            )}
          </div>
        )}
      </SettingsCard>

      {/* Host Interaction Preferences */}
      {hasAnyHostPref && (
        <SettingsCard
          title={t('settings.plugins.hostPrefs.title')}
          data-testid="settings-host-prefs"
        >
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
                  onChange={next => void runAction(() => adapter.plugins.setBusyEnter(next))}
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
                  onChange={next => void runAction(() => adapter.plugins.setLinkOpening(next))}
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
                  onChange={next => void runAction(() => adapter.plugins.setTranscriptView(next))}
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
                  onChange={next => void runAction(() => adapter.plugins.setPerformanceUsage(next))}
                />
              }
            />
          )}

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
        </SettingsCard>
      )}

      {/* Raw Config & Escape Hatches */}
      <SettingsCard
        title={t('settings.plugins.escape.title')}
        data-testid="settings-escape-hatches"
      >
        <div className={opsCss.escapeActions}>
          <SettingsButton
            disabled={!state.canOpenSettingsDocument || openingDoc}
            data-testid="settings-open-raw-config"
            onClick={handleOpenSettingsDocument}
          >
            {t('settings.plugins.escape.openDocument')}
          </SettingsButton>

          <SettingsButton
            variant="ghost"
            disabled={!state.canOpenClassicSettings}
            data-testid="settings-open-classic"
            onClick={() => adapter.plugins.openClassicSettings()}
          >
            {t('settings.plugins.escape.openClassic')}
          </SettingsButton>
        </div>
      </SettingsCard>
    </div>
  )
}
