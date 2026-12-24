import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ApsisShellLocaleKey } from '../../i18n.js'
import type {
  SettingsPluginPhase,
  SettingsPluginRow,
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
 * Filters out pure Cordis engine directives (e.g. `cordis:include`) that are
 * not user-manageable runtime modules.
 */
export function isEngineNoisePlugin(plugin: SettingsPluginRow): boolean {
  const mod = plugin.moduleName.trim().toLowerCase()
  return mod.startsWith('cordis:') || mod === '@deepseek-ai/cordis'
}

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
): { readonly tone: SettingsBadgeProps['tone']; readonly labelKey: ApsisShellLocaleKey } | null {
  const phase: SettingsPluginPhase = plugin.phase
  if (plugin.enabled && phase === 'active') {
    return null
  }
  if (!plugin.enabled && (phase === null || (phase as string) === 'inactive')) {
    return plugin.diagnostic
      ? { tone: 'warn', labelKey: 'settings.plugins.list.phase.inactive' }
      : null
  }
  switch (phase) {
    case 'failed':
      return { tone: 'danger', labelKey: 'settings.plugins.list.phase.failed' }
    case 'loading':
      return { tone: 'neutral', labelKey: 'settings.plugins.list.phase.loading' }
    case 'pending':
      return {
        tone: plugin.diagnostic ? 'warn' : 'neutral',
        labelKey: 'settings.plugins.list.phase.pending',
      }
    case 'unloading':
      return { tone: 'neutral', labelKey: 'settings.plugins.list.phase.unloading' }
    case 'active':
      return { tone: 'warn', labelKey: 'settings.plugins.list.phase.active' }
    default:
      return {
        tone: plugin.diagnostic ? 'warn' : 'neutral',
        labelKey: 'settings.plugins.list.phase.pending',
      }
  }
}

export interface RuntimeModulesInventoryProps {
  readonly adapter: SettingsSectionProps['adapter']
  readonly t: ReturnType<typeof useSettingsTranslator>
  readonly autoLoadOnMount?: boolean
}

export function RuntimeModulesInventory({
  adapter,
  t,
  autoLoadOnMount = false,
}: RuntimeModulesInventoryProps): ReactNode {
  const state = useSettingsObservable(adapter.plugins.state)

  const [query, setQuery] = useState('')
  const [pluginFilter, setPluginFilter] = useState<SettingsPluginsFilter>('all')
  const [builtinsOpenOverride, setBuiltinsOpenOverride] = useState<boolean | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const requestedInitialLoadRef = useRef(false)

  const searchId = useId()

  useEffect(() => {
    if (autoLoadOnMount && state.status === 'idle' && !requestedInitialLoadRef.current) {
      requestedInitialLoadRef.current = true
      void adapter.plugins.load().catch(() => {
        // Error state is reflected on adapter.plugins.state
      })
    }
  }, [adapter.plugins, autoLoadOnMount, state.status])

  const visiblePlugins = useMemo(
    () => state.plugins.filter(plugin => !isEngineNoisePlugin(plugin)),
    [state.plugins],
  )

  const pluginCounts = useMemo(() => {
    let apsis = 0
    let enabled = 0
    let disabled = 0
    for (const plugin of visiblePlugins) {
      if (classifyPluginOrigin(plugin) === 'apsis') apsis += 1
      if (plugin.enabled) enabled += 1
      else disabled += 1
    }
    return { total: visiblePlugins.length, apsis, enabled, disabled }
  }, [visiblePlugins])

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

    for (const plugin of visiblePlugins) {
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
  }, [normalizedQuery, pluginFilter, visiblePlugins])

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
            <span
              className={opsCss.pluginCardTitle}
              title={`${plugin.title} (${plugin.moduleName})`}
            >
              {plugin.title}
            </span>
            {phaseMeta && (
              <SettingsBadge tone={phaseMeta.tone} dot>
                {t(phaseMeta.labelKey)}
              </SettingsBadge>
            )}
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
    <div className={settingsControlsCss.sectionStack}>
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

      {state.status === 'loading' && visiblePlugins.length === 0 ? (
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
    </div>
  )
}

export function PluginsAdvancedSection({
  adapter,
  t: explicitT,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.plugins.state)

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="plugins">
      <SettingsSectionHeader
        title={t('settings.plugins.title')}
        subtitle={t('settings.plugins.subtitle')}
      />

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
        <RuntimeModulesInventory adapter={adapter} t={t} autoLoadOnMount />
      </SettingsCard>
    </div>
  )
}
