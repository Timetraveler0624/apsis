import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react'
import type { CuratedWeatherCity } from '../../../shared/weather-cities.js'
import type {
  BackdropPresetId,
  BackdropSourceKind,
  ForegroundDensity,
  QualityPreference,
  WindowTimeMode,
  WindowWeatherMode,
} from '../../home/rain/types.js'
import type { ShellTranslate } from '../../i18n.js'
import type { MotionLevel } from '../../motion/springEngine.js'
import {
  APSIS_MONO_FONT_PRESETS,
  APSIS_SANS_FONT_PRESETS,
  APSIS_THEME_CATALOG,
  BODY_FONT_SIZE_MAX,
  BODY_FONT_SIZE_MIN,
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
} from '../appearance-store.js'
import type {
  ApsisMonoFontId,
  ApsisSansFontId,
  ApsisThemeMeta,
  RealWeatherProviderId,
  StartupLandingMode,
} from '../types.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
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
import css from './AppearanceSection.module.css'

interface FontComboboxOption {
  readonly key: string
  readonly label: string
  readonly group: 'curated' | 'local'
  readonly previewFamily: string
  readonly badge?: string
  readonly active: boolean
  readonly onSelect: () => void
}

interface SearchableFontComboboxProps {
  readonly id: string
  readonly currentLabel: string
  readonly currentPreviewFamily: string
  readonly options: readonly FontComboboxOption[]
  readonly t: ShellTranslate
  readonly 'data-testid'?: string
}

function SearchableFontCombobox({
  id,
  currentLabel,
  currentPreviewFamily,
  options,
  t,
  'data-testid': testId,
}: SearchableFontComboboxProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const handlePointerDown = (event: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      opt =>
        opt.label.toLowerCase().includes(q) || opt.previewFamily.toLowerCase().includes(q),
    )
  }, [options, query])

  const curatedOptions = filtered.filter(opt => opt.group === 'curated')
  const localOptions = filtered.filter(opt => opt.group === 'local')

  return (
    <div className={css.comboboxWrap} ref={wrapRef} data-testid={testId}>
      <div className={css.comboboxTriggerRow}>
        <button
          id={id}
          type="button"
          className={css.comboboxTrigger}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => {
            setOpen(prev => !prev)
            setQuery('')
          }}
        >
          <span
            className={css.comboboxTriggerLabel}
            style={{ fontFamily: currentPreviewFamily }}
          >
            {currentLabel}
          </span>
          <span aria-hidden="true">▾</span>
        </button>
      </div>
      {open && (
        <div className={css.comboboxMenu} role="listbox" aria-labelledby={id}>
          <SettingsInput
            type="search"
            value={query}
            placeholder={t('settings.appearance.typography.searchFonts')}
            autoFocus
            onChange={e => setQuery(e.target.value)}
          />
          <div className={css.comboboxList}>
            {curatedOptions.length > 0 && (
              <>
                <div className={css.comboboxGroupTitle}>
                  {t('settings.appearance.typography.curatedGroup')}
                </div>
                {curatedOptions.map(opt => (
                  <button
                    key={opt.key}
                    type="button"
                    role="option"
                    aria-selected={opt.active}
                    className={`${css.comboboxOption} ${opt.active ? css.comboboxOptionActive : ''}`}
                    style={{ fontFamily: opt.previewFamily }}
                    onClick={() => {
                      opt.onSelect()
                      setOpen(false)
                    }}
                  >
                    <span>{opt.label}</span>
                    {opt.badge && <span className={css.comboboxOptionMeta}>{opt.badge}</span>}
                  </button>
                ))}
              </>
            )}
            {localOptions.length > 0 && (
              <>
                <div className={css.comboboxGroupTitle}>
                  {t('settings.appearance.typography.localFontsGroup')}
                </div>
                {localOptions.map(opt => (
                  <button
                    key={opt.key}
                    type="button"
                    role="option"
                    aria-selected={opt.active}
                    className={`${css.comboboxOption} ${opt.active ? css.comboboxOptionActive : ''}`}
                    style={{ fontFamily: opt.previewFamily }}
                    onClick={() => {
                      opt.onSelect()
                      setOpen(false)
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </>
            )}
            {filtered.length === 0 && (
              <div className={css.comboboxEmpty}>
                {t('settings.appearance.typography.noMatchingFonts')}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function formatShortClock(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function AppearanceSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const appearance = useSettingsObservable(adapter.appearance.appearanceStore.state)
  const envState = useSettingsObservable(adapter.appearance.windowEnvironmentStore.state)
  const weatherState = useSettingsObservable(adapter.appearance.weatherClient.state)
  const localeState = useSettingsObservable(adapter.appearance.locale)
  const motionState = useSettingsObservable(adapter.appearance.motionLevel)
  const uiModeState = useSettingsObservable(adapter.appearance.uiMode)

  const sansFieldId = useId()
  const monoFieldId = useId()
  const bodySizeId = useId()
  const codeSizeId = useId()
  const cityInputId = useId()
  const imageInputRef = useRef<HTMLInputElement>(null)
  const videoInputRef = useRef<HTMLInputElement>(null)

  const [cityOpen, setCityOpen] = useState(false)
  const [cityDraft, setCityDraft] = useState(weatherState.serverState?.city ?? '')
  const [weatherExpandedManually, setWeatherExpandedManually] = useState(false)
  const [weatherActionError, setWeatherActionError] = useState<string | null>(null)
  const [uiSwitchError, setUiSwitchError] = useState<string | null>(null)
  const cityWrapRef = useRef<HTMLDivElement>(null)

  // Keep draft synced when server state arrives and user is not mid-edit
  const serverCity = weatherState.serverState?.city ?? ''
  useEffect(() => {
    if (!cityOpen && serverCity) {
      setCityDraft(serverCity)
    }
  }, [serverCity, cityOpen])

  useEffect(() => {
    if (uiModeState.status === 'idle') {
      void adapter.appearance.refreshUiMode()
    }
  }, [adapter, uiModeState.status])

  useEffect(() => {
    if (!cityOpen || typeof document === 'undefined') return
    const handleOutside = (event: MouseEvent): void => {
      if (cityWrapRef.current && !cityWrapRef.current.contains(event.target as Node)) {
        setCityOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
    }
  }, [cityOpen])

  const softThemes = useMemo<readonly ApsisThemeMeta[]>(
    () => APSIS_THEME_CATALOG.filter(theme => theme.group === 'soft'),
    [],
  )
  const deepThemes = useMemo<readonly ApsisThemeMeta[]>(
    () => APSIS_THEME_CATALOG.filter(theme => theme.group === 'deep'),
    [],
  )

  const { typography } = appearance

  const sansOptions = useMemo<readonly FontComboboxOption[]>(() => {
    const curated: FontComboboxOption[] = APSIS_SANS_FONT_PRESETS.map(preset => ({
      key: `sans:${preset.id}`,
      label: t(preset.labelKey),
      group: 'curated',
      previewFamily: preset.stack,
      badge: preset.bundled
        ? t('settings.appearance.typography.bundledBadge')
        : preset.id === 'custom'
          ? t('settings.appearance.typography.customBadge')
          : t('settings.appearance.typography.systemBadge'),
      active: typography.sansFontId === preset.id,
      onSelect: () => {
        adapter.appearance.appearanceStore.setTypography({
          sansFontId: preset.id as ApsisSansFontId,
        })
      },
    }))
    const local: FontComboboxOption[] = appearance.localFontFamilies.map(family => ({
      key: `sans-local:${family}`,
      label: family,
      group: 'local',
      previewFamily: `"${family}", sans-serif`,
      active:
        typography.sansFontId === 'custom' &&
        typography.customSansFamily.toLowerCase() === family.toLowerCase(),
      onSelect: () => {
        adapter.appearance.appearanceStore.setTypography({
          sansFontId: 'custom',
          customSansFamily: family,
        })
      },
    }))
    return [...curated, ...local]
  }, [adapter, appearance.localFontFamilies, t, typography.customSansFamily, typography.sansFontId])

  const monoOptions = useMemo<readonly FontComboboxOption[]>(() => {
    const curated: FontComboboxOption[] = APSIS_MONO_FONT_PRESETS.map(preset => ({
      key: `mono:${preset.id}`,
      label: t(preset.labelKey),
      group: 'curated',
      previewFamily: preset.stack,
      badge: preset.bundled
        ? t('settings.appearance.typography.bundledBadge')
        : preset.id === 'custom'
          ? t('settings.appearance.typography.customBadge')
          : t('settings.appearance.typography.systemBadge'),
      active: typography.monoFontId === preset.id,
      onSelect: () => {
        adapter.appearance.appearanceStore.setTypography({
          monoFontId: preset.id as ApsisMonoFontId,
        })
      },
    }))
    const local: FontComboboxOption[] = appearance.localFontFamilies.map(family => ({
      key: `mono-local:${family}`,
      label: family,
      group: 'local',
      previewFamily: `"${family}", monospace`,
      active:
        typography.monoFontId === 'custom' &&
        typography.customMonoFamily.toLowerCase() === family.toLowerCase(),
      onSelect: () => {
        adapter.appearance.appearanceStore.setTypography({
          monoFontId: 'custom',
          customMonoFamily: family,
        })
      },
    }))
    return [...curated, ...local]
  }, [adapter, appearance.localFontFamilies, t, typography.customMonoFamily, typography.monoFontId])

  const activeSansPreset = APSIS_SANS_FONT_PRESETS.find(p => p.id === typography.sansFontId)
  const activeSansLabel =
    typography.sansFontId === 'custom' && typography.customSansFamily
      ? typography.customSansFamily
      : activeSansPreset
        ? t(activeSansPreset.labelKey)
        : typography.sansFontId

  const activeMonoPreset = APSIS_MONO_FONT_PRESETS.find(p => p.id === typography.monoFontId)
  const activeMonoLabel =
    typography.monoFontId === 'custom' && typography.customMonoFamily
      ? typography.customMonoFamily
      : activeMonoPreset
        ? t(activeMonoPreset.labelKey)
        : typography.monoFontId

  const matchedCities = useMemo<readonly CuratedWeatherCity[]>(
    () => adapter.appearance.searchCities(cityDraft, 12),
    [adapter, cityDraft],
  )

  const currentProvider: RealWeatherProviderId =
    weatherState.serverState?.provider ?? 'met-norway'

  // Low-key Reference City UX: hidden by default while weatherMode !== 'real' unless user opens it
  const showReferenceCityConsole =
    envState.settings.weatherMode === 'real' || weatherExpandedManually

  const handleWeatherModeChange = (mode: WindowWeatherMode): void => {
    adapter.appearance.windowEnvironmentStore.setWeatherMode(mode)
    setWeatherExpandedManually(mode === 'real')
  }

  const handleApplyCity = async (nextCity: string): Promise<void> => {
    const trimmed = nextCity.trim()
    setWeatherActionError(null)
    try {
      // Only update `city`; never flip `enabled: true` implicitly when sync is off.
      await adapter.appearance.weatherClient.configure({ city: trimmed })
      setCityOpen(false)
    } catch (err) {
      setWeatherActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleChangeWeatherProvider = async (
    nextProvider: RealWeatherProviderId,
  ): Promise<void> => {
    setWeatherActionError(null)
    try {
      // Only update `provider`; never flip `enabled: true` implicitly when sync is off.
      await adapter.appearance.weatherClient.configure({ provider: nextProvider })
    } catch (err) {
      setWeatherActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleToggleRealWeatherSync = async (enabled: boolean): Promise<void> => {
    setWeatherActionError(null)
    try {
      const trimmed = cityDraft.trim()
      await adapter.appearance.weatherClient.configure(
        enabled
          ? {
              enabled: true,
              ...(trimmed ? { city: trimmed } : {}),
              provider: currentProvider,
            }
          : { enabled: false },
      )
    } catch (err) {
      setWeatherActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRefreshWeather = async (): Promise<void> => {
    setWeatherActionError(null)
    try {
      await adapter.appearance.weatherClient.refresh()
    } catch (err) {
      setWeatherActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSelectImageFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
    const url = URL.createObjectURL(file)
    adapter.appearance.windowEnvironmentStore.setCustomImage(url, file.name, {
      ownsObjectUrl: true,
      activate: true,
    })
  }

  const handleSelectVideoFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
    const url = URL.createObjectURL(file)
    adapter.appearance.windowEnvironmentStore.setCustomVideo(url, file.name, {
      ownsObjectUrl: true,
      activate: true,
    })
  }

  const handleSwitchNative = async (): Promise<void> => {
    setUiSwitchError(null)
    try {
      await adapter.appearance.switchToNativeUi()
    } catch (err) {
      setUiSwitchError(err instanceof Error ? err.message : String(err))
    }
  }

  const isZh = localeState.active.toLowerCase().startsWith('zh')
  const localeSegmentValue = isZh ? 'zh' : 'en'

  const renderThemeGroup = (
    label: string,
    themes: readonly ApsisThemeMeta[],
    group: 'soft' | 'deep',
  ): ReactNode => (
    <div className={css.themeGroup}>
      <span className={css.themeGroupLabel}>{label}</span>
      <div
        className={group === 'soft' ? css.themeGridSoft : css.themeGridDeep}
        role="radiogroup"
        aria-label={label}
      >
        {themes.map(theme => {
          const active = appearance.themeId === theme.id
          return (
            <button
              key={theme.id}
              type="button"
              role="radio"
              aria-checked={active}
              title={t(theme.descKey)}
              className={`${css.themeCard} ${active ? css.themeCardActive : ''}`}
              data-apsis-theme-option={theme.id}
              onClick={() => adapter.appearance.appearanceStore.setThemeId(theme.id)}
            >
              <div className={css.themeSwatch} data-apsis-theme={theme.id} aria-hidden="true">
                <div className={css.swatchGlassStrip}>
                  <span className={css.swatchBarPrimary} />
                  <span className={css.swatchWarmDot} />
                </div>
                <div className={css.swatchFooterBars}>
                  <span className={css.swatchBarMuted} />
                  <span className={css.swatchBarDim} />
                </div>
              </div>
              <div className={css.themeMetaRow}>
                <span className={css.themeName}>{t(theme.labelKey)}</span>
                {active && <span className={css.themeActiveDot} aria-hidden="true" />}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )

  const localFontsHint =
    appearance.localFontsStatus === 'loaded'
      ? t('settings.appearance.typography.localFontsLoaded', {
          count: appearance.localFontFamilies.length,
        })
      : appearance.localFontsStatus === 'unsupported'
        ? t('settings.appearance.typography.localFontsUnsupported')
        : appearance.localFontsStatus === 'denied'
          ? t('settings.appearance.typography.localFontsDenied')
          : appearance.localFontsStatus === 'error'
            ? t('settings.appearance.typography.localFontsError')
            : null

  const activeWeatherKindLabel =
    weatherState.serverState?.feed.weatherKind === 'rain'
      ? t('settings.appearance.weather.statusRain')
      : t('settings.appearance.weather.statusClear')

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="appearance">
      <SettingsSectionHeader
        title={t('settings.appearance.title')}
        subtitle={t('settings.appearance.subtitle')}
      />

      {/* 1. Themes (6 Soft + 4 Deep) */}
      <SettingsCard
        title={t('settings.appearance.themes.title')}
        description={t('settings.appearance.themes.desc')}
      >
        <div className={css.themeGroups}>
          {renderThemeGroup(t('settings.appearance.themes.group.soft'), softThemes, 'soft')}
          {renderThemeGroup(t('settings.appearance.themes.group.deep'), deepThemes, 'deep')}
        </div>
      </SettingsCard>

      {/* 2. Language, Motion Level & Startup Landing */}
      <SettingsCard title={t('settings.appearance.general.title')}>
        <SettingsRow
          label={t('settings.appearance.locale.label')}
          control={
            <SettingsSegment<'zh' | 'en'>
              value={localeSegmentValue}
              ariaLabel={t('settings.appearance.locale.label')}
              options={[
                { value: 'zh', label: t('settings.appearance.locale.zh') },
                { value: 'en', label: t('settings.appearance.locale.en') },
              ]}
              onChange={next => adapter.appearance.setLocale(next)}
            />
          }
        />
        <SettingsRow
          label={t('settings.appearance.motion.label')}
          description={
            motionState.systemReducedMotion
              ? t('settings.appearance.motion.reducedNotice')
              : undefined
          }
          control={
            <SettingsSegment<MotionLevel>
              value={motionState.preferred}
              ariaLabel={t('settings.appearance.motion.label')}
              options={[
                { value: 'standard', label: t('settings.appearance.motion.standard') },
                { value: 'subtle', label: t('settings.appearance.motion.subtle') },
                { value: 'off', label: t('settings.appearance.motion.off') },
              ]}
              onChange={level => adapter.appearance.setMotionLevel(level)}
            />
          }
        />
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
      </SettingsCard>

      {/* 3. Typography (Bundled + System + window.queryLocalFonts + Sliders + Live Preview) */}
      <SettingsCard
        title={t('settings.appearance.typography.title')}
        description={t('settings.appearance.typography.desc')}
        actions={
          <SettingsButton
            variant="ghost"
            size="sm"
            onClick={() => adapter.appearance.appearanceStore.resetTypography()}
          >
            {t('settings.common.reset')}
          </SettingsButton>
        }
      >
        <div className={css.fontToolbar}>
          <SettingsButton
            size="sm"
            disabled={appearance.localFontsStatus === 'loading'}
            data-testid="load-local-fonts-btn"
            onClick={() => {
              void adapter.appearance.appearanceStore.loadLocalSystemFonts()
            }}
          >
            {appearance.localFontsStatus === 'loading'
              ? t('settings.appearance.typography.loadingLocalFonts')
              : t('settings.appearance.typography.loadLocalFonts')}
          </SettingsButton>
          {localFontsHint && <span className={css.fontHint}>{localFontsHint}</span>}
        </div>

        <SettingsRow
          label={t('settings.appearance.typography.sansLabel')}
          htmlFor={sansFieldId}
          stacked
          control={
            <>
              <SearchableFontCombobox
                id={sansFieldId}
                currentLabel={activeSansLabel}
                currentPreviewFamily={appearance.resolvedSansStack}
                options={sansOptions}
                t={t}
                data-testid="sans-font-combobox"
              />
              {typography.sansFontId === 'custom' && (
                <SettingsInput
                  value={typography.customSansFamily}
                  placeholder={t('settings.appearance.typography.customSansPlaceholder')}
                  onChange={e =>
                    adapter.appearance.appearanceStore.setTypography({
                      sansFontId: 'custom',
                      customSansFamily: e.target.value,
                    })
                  }
                />
              )}
            </>
          }
        />

        <SettingsRow
          label={t('settings.appearance.typography.monoLabel')}
          htmlFor={monoFieldId}
          stacked
          control={
            <>
              <SearchableFontCombobox
                id={monoFieldId}
                currentLabel={activeMonoLabel}
                currentPreviewFamily={appearance.resolvedMonoStack}
                options={monoOptions}
                t={t}
                data-testid="mono-font-combobox"
              />
              {typography.monoFontId === 'custom' && (
                <SettingsInput
                  mono
                  value={typography.customMonoFamily}
                  placeholder={t('settings.appearance.typography.customMonoPlaceholder')}
                  onChange={e =>
                    adapter.appearance.appearanceStore.setTypography({
                      monoFontId: 'custom',
                      customMonoFamily: e.target.value,
                    })
                  }
                />
              )}
            </>
          }
        />

        <SettingsRow
          label={t('settings.appearance.typography.bodySize')}
          htmlFor={bodySizeId}
          control={
            <SettingsSlider
              id={bodySizeId}
              value={typography.bodyFontSize}
              min={BODY_FONT_SIZE_MIN}
              max={BODY_FONT_SIZE_MAX}
              step={1}
              displayValue={t('settings.appearance.typography.sizeValue', {
                size: typography.bodyFontSize,
              })}
              onChange={bodyFontSize =>
                adapter.appearance.appearanceStore.setTypography({ bodyFontSize })
              }
            />
          }
        />

        <SettingsRow
          label={t('settings.appearance.typography.codeSize')}
          htmlFor={codeSizeId}
          control={
            <SettingsSlider
              id={codeSizeId}
              value={typography.codeFontSize}
              min={CODE_FONT_SIZE_MIN}
              max={CODE_FONT_SIZE_MAX}
              step={1}
              displayValue={t('settings.appearance.typography.sizeValue', {
                size: typography.codeFontSize,
              })}
              onChange={codeFontSize =>
                adapter.appearance.appearanceStore.setTypography({ codeFontSize })
              }
            />
          }
        />

        <div className={css.fontPreviewBox} data-testid="typography-preview">
          <span className={css.fontPreviewLabel}>
            {t('settings.appearance.typography.previewTitle')}
          </span>
          <p
            className={css.fontPreviewProse}
            style={{
              fontFamily: appearance.resolvedSansStack,
              fontSize: `${typography.bodyFontSize}px`,
            }}
          >
            {t('settings.appearance.typography.previewProse')}
          </p>
          <pre
            className={css.fontPreviewCode}
            style={{
              fontFamily: appearance.resolvedMonoStack,
              fontSize: `${typography.codeFontSize}px`,
            }}
          >
            <code>{t('settings.appearance.typography.previewCode')}</code>
          </pre>
        </div>
      </SettingsCard>

      {/* 4. Window Environment & Low-Key Reference City Weather Console */}
      <SettingsCard
        title={t('settings.appearance.window.title')}
        description={t('settings.appearance.window.desc')}
        actions={
          <SettingsButton
            variant="ghost"
            size="sm"
            onClick={() => adapter.appearance.windowEnvironmentStore.resetSettings()}
          >
            {t('home.env.reset')}
          </SettingsButton>
        }
      >
        <SettingsRow
          label={t('home.env.section.time')}
          control={
            <SettingsSegment<WindowTimeMode>
              value={envState.settings.timeMode}
              ariaLabel={t('home.env.section.time')}
              options={[
                { value: 'real', label: t('home.env.time.real') },
                { value: 'night', label: t('home.env.time.night') },
                { value: 'day', label: t('home.env.time.day') },
                { value: 'shuffle', label: t('home.env.time.shuffle') },
              ]}
              onChange={mode => adapter.appearance.windowEnvironmentStore.setTimeMode(mode)}
            />
          }
        />

        <SettingsRow
          label={t('home.env.section.weather')}
          control={
            <SettingsSegment<WindowWeatherMode>
              value={envState.settings.weatherMode}
              ariaLabel={t('home.env.section.weather')}
              options={[
                { value: 'shuffle', label: t('home.env.weather.shuffle') },
                { value: 'rain', label: t('home.env.weather.rain') },
                { value: 'clear', label: t('home.env.weather.clear') },
                { value: 'real', label: t('home.env.weather.real') },
              ]}
              onChange={handleWeatherModeChange}
            />
          }
        />

        {!showReferenceCityConsole && (
          <div className={css.weatherStatusRow}>
            <span>
              {weatherState.serverState?.enabled && weatherState.serverState.resolvedCityName
                ? t('settings.appearance.weather.statusOk', {
                    city: weatherState.serverState.resolvedCityName,
                    weather: activeWeatherKindLabel,
                  })
                : t('settings.appearance.weather.statusIdle')}
            </span>
            <SettingsButton
              variant="ghost"
              size="sm"
              data-testid="expand-reference-city-btn"
              onClick={() => setWeatherExpandedManually(true)}
            >
              {t('settings.appearance.weather.configureCity')}
            </SettingsButton>
          </div>
        )}

        {showReferenceCityConsole && (
          <div className={css.weatherBox} data-testid="reference-city-console">
            <SettingsRow
              label={t('settings.appearance.weather.enable')}
              control={
                <SettingsToggle
                  checked={Boolean(weatherState.serverState?.enabled)}
                  disabled={weatherState.saving}
                  ariaLabel={t('settings.appearance.weather.enable')}
                  onChange={next => {
                    void handleToggleRealWeatherSync(next)
                  }}
                />
              }
            />

            <SettingsRow
              label={t('settings.appearance.weather.cityLabel')}
              description={t('settings.appearance.weather.cityHint')}
              htmlFor={cityInputId}
              stacked
              control={
                <div className={css.comboboxWrap} ref={cityWrapRef}>
                  <div className={css.cityInputRow}>
                    <SettingsInput
                      id={cityInputId}
                      value={cityDraft}
                      placeholder={t('settings.appearance.weather.cityPlaceholder')}
                      data-testid="reference-city-input"
                      onFocus={() => setCityOpen(true)}
                      onChange={e => {
                        setCityDraft(e.target.value)
                        setCityOpen(true)
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleApplyCity(cityDraft)
                        } else if (e.key === 'Escape') {
                          setCityOpen(false)
                        }
                      }}
                    />
                    <SettingsButton
                      size="sm"
                      disabled={weatherState.saving}
                      data-testid="apply-reference-city-btn"
                      onClick={() => {
                        void handleApplyCity(cityDraft)
                      }}
                    >
                      {t('settings.appearance.weather.applyCity')}
                    </SettingsButton>
                    <SettingsButton
                      variant="ghost"
                      size="sm"
                      disabled={weatherState.refreshing || !weatherState.serverState?.enabled}
                      onClick={() => {
                        void handleRefreshWeather()
                      }}
                    >
                      {weatherState.refreshing
                        ? t('settings.appearance.weather.refreshing')
                        : t('settings.appearance.weather.refreshNow')}
                    </SettingsButton>
                  </div>

                  {cityOpen && matchedCities.length > 0 && (
                    <div className={css.comboboxMenu} role="listbox">
                      <div className={css.comboboxList}>
                        {matchedCities.map(city => {
                          const display = isZh ? `${city.zh} · ${city.en}` : `${city.en} · ${city.zh}`
                          return (
                            <button
                              key={city.id}
                              type="button"
                              role="option"
                              aria-selected={cityDraft.trim() === city.zh || cityDraft.trim() === city.en}
                              className={css.comboboxOption}
                              onClick={() => {
                                const picked = isZh ? city.zh : city.en
                                setCityDraft(picked)
                                void handleApplyCity(picked)
                              }}
                            >
                              <span>{display}</span>
                              <span className={css.comboboxOptionMeta}>{city.region}</span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              }
            />

            <SettingsRow
              label={t('settings.appearance.weather.providerLabel')}
              control={
                <SettingsSegment<RealWeatherProviderId>
                  compact
                  value={currentProvider}
                  ariaLabel={t('settings.appearance.weather.providerLabel')}
                  options={[
                    {
                      value: 'met-norway',
                      label: t('settings.appearance.weather.provider.metNorway'),
                    },
                    {
                      value: 'open-meteo',
                      label: t('settings.appearance.weather.provider.openMeteo'),
                    },
                  ]}
                  onChange={nextProvider => {
                    void handleChangeWeatherProvider(nextProvider)
                  }}
                />
              }
            />

            {!envState.realWeatherEvaluation.available &&
              envState.realWeatherEvaluation.reasonKey && (
                <SettingsBanner tone="warn">
                  {t(envState.realWeatherEvaluation.reasonKey)}
                </SettingsBanner>
              )}

            {(weatherActionError || weatherState.error || weatherState.serverState?.lastFetchError) && (
              <SettingsBanner tone="danger">
                {t('settings.appearance.weather.statusError', {
                  message:
                    weatherActionError ??
                    weatherState.error ??
                    weatherState.serverState?.lastFetchError ??
                    '',
                })}
              </SettingsBanner>
            )}

            <div className={css.weatherStatusRow}>
              <span>
                {weatherState.serverState?.enabled && weatherState.serverState.resolvedCityName
                  ? t('settings.appearance.weather.statusOk', {
                      city: weatherState.serverState.resolvedCityName,
                      weather: activeWeatherKindLabel,
                    })
                  : t('settings.appearance.weather.statusIdle')}
                {weatherState.serverState?.feed.updatedAtMs
                  ? ` · ${t('settings.appearance.weather.lastUpdated', {
                      time: formatShortClock(weatherState.serverState.feed.updatedAtMs),
                    })}`
                  : ''}
              </span>
              {weatherState.serverState?.sourceAttribution && (
                <span className={css.weatherAttribution}>
                  {t('settings.appearance.weather.attribution', {
                    source: weatherState.serverState.sourceAttribution,
                  })}
                </span>
              )}
            </div>
          </div>
        )}

        <SettingsRow
          label={t('home.env.rainLayer')}
          control={
            <SettingsToggle
              checked={envState.settings.rainEnabled}
              ariaLabel={t('home.env.rainLayer')}
              onChange={enabled => adapter.appearance.windowEnvironmentStore.setRainEnabled(enabled)}
            />
          }
        />

        <SettingsRow
          label={t('home.env.section.backdrop')}
          control={
            <SettingsSegment<BackdropSourceKind>
              value={envState.settings.backdropSource}
              ariaLabel={t('home.env.section.backdrop')}
              options={[
                { value: 'image', label: t('home.env.source.image') },
                { value: 'procedural', label: t('home.env.source.procedural') },
                { value: 'video', label: t('home.env.source.video') },
              ]}
              onChange={src => adapter.appearance.windowEnvironmentStore.setBackdropSource(src)}
            />
          }
        />

        {envState.settings.backdropSource === 'image' && (
          <SettingsRow
            label={t('settings.appearance.window.presetLabel')}
            description={
              envState.media.customImageName
                ? t('home.env.customMediaActive', { name: envState.media.customImageName })
                : undefined
            }
            control={
              <div className={css.mediaControls}>
                <SettingsSegment<BackdropPresetId>
                  compact
                  value={envState.settings.backdropPresetId}
                  options={[
                    { value: 'city', label: t('home.env.preset.city') },
                    { value: 'harbor', label: t('home.env.preset.harbor') },
                  ]}
                  onChange={preset =>
                    adapter.appearance.windowEnvironmentStore.setBackdropPresetId(preset)
                  }
                />
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  className={css.hiddenFileInput}
                  onChange={handleSelectImageFile}
                />
                <SettingsButton size="sm" onClick={() => imageInputRef.current?.click()}>
                  {t('home.env.uploadImage')}
                </SettingsButton>
                {envState.media.customImageUrl && (
                  <SettingsButton
                    variant="ghost"
                    size="sm"
                    onClick={() => adapter.appearance.windowEnvironmentStore.clearCustomImage()}
                  >
                    {t('home.env.clearMedia')}
                  </SettingsButton>
                )}
              </div>
            }
          />
        )}

        {envState.settings.backdropSource === 'video' && (
          <SettingsRow
            label={t('home.env.source.video')}
            description={
              envState.media.customVideoName
                ? t('home.env.customMediaActive', { name: envState.media.customVideoName })
                : undefined
            }
            control={
              <div className={css.mediaControls}>
                <input
                  ref={videoInputRef}
                  type="file"
                  accept="video/mp4,video/webm"
                  className={css.hiddenFileInput}
                  onChange={handleSelectVideoFile}
                />
                <SettingsButton size="sm" onClick={() => videoInputRef.current?.click()}>
                  {t('home.env.uploadVideo')}
                </SettingsButton>
                {envState.media.customVideoUrl && (
                  <SettingsButton
                    variant="ghost"
                    size="sm"
                    onClick={() => adapter.appearance.windowEnvironmentStore.clearCustomVideo()}
                  >
                    {t('home.env.clearMedia')}
                  </SettingsButton>
                )}
              </div>
            }
          />
        )}

        <SettingsRow
          label={t('home.env.section.quality')}
          control={
            <SettingsSegment<QualityPreference>
              value={envState.settings.qualityTier}
              ariaLabel={t('home.env.section.quality')}
              options={[
                { value: 'auto', label: t('home.env.quality.auto') },
                { value: 'high', label: t('home.env.quality.high') },
                { value: 'low', label: t('home.env.quality.low') },
                { value: 'static', label: t('home.env.quality.static') },
              ]}
              onChange={tier => adapter.appearance.windowEnvironmentStore.setQualityTier(tier)}
            />
          }
        />

        <SettingsRow
          label={t('home.env.themeTint')}
          control={
            <SettingsSlider
              value={Math.round(envState.settings.themeTintStrength * 100)}
              min={0}
              max={100}
              step={1}
              displayValue={`${Math.round(envState.settings.themeTintStrength * 100)}%`}
              ariaLabel={t('home.env.themeTint')}
              onChange={pct =>
                adapter.appearance.windowEnvironmentStore.setThemeTintStrength(pct / 100)
              }
            />
          }
        />

        <SettingsRow
          label={t('home.env.dayCeiling')}
          control={
            <SettingsSlider
              value={Math.round(envState.settings.dayLuminanceCeiling * 100)}
              min={35}
              max={85}
              step={1}
              displayValue={`${Math.round(envState.settings.dayLuminanceCeiling * 100)}%`}
              ariaLabel={t('home.env.dayCeiling')}
              onChange={pct =>
                adapter.appearance.windowEnvironmentStore.setDayLuminanceCeiling(pct / 100)
              }
            />
          }
        />

        <SettingsRow
          label={t('home.env.density')}
          control={
            <SettingsSegment<ForegroundDensity>
              value={envState.settings.foregroundDensity}
              ariaLabel={t('home.env.density')}
              options={[
                { value: 'standard', label: t('home.env.density.standard') },
                { value: 'airy', label: t('home.env.density.airy') },
              ]}
              onChange={density =>
                adapter.appearance.windowEnvironmentStore.setForegroundDensity(density)
              }
            />
          }
        />

        <SettingsRow
          label={t('home.env.hideAwayWhenEmpty')}
          control={
            <SettingsToggle
              checked={envState.settings.hideAwayWhenEmpty}
              ariaLabel={t('home.env.hideAwayWhenEmpty')}
              onChange={hide =>
                adapter.appearance.windowEnvironmentStore.setHideAwayWhenEmpty(hide)
              }
            />
          }
        />
      </SettingsCard>

      {/* 5. Interface Shell Mode (One-click atomic Switch back to Native UI) */}
      <SettingsCard title={t('settings.appearance.uiMode.title')}>
        <SettingsRow
          label={
            uiModeState.mode === 'native'
              ? t('settings.appearance.uiMode.currentNative')
              : t('settings.appearance.uiMode.currentApsis')
          }
          description={
            uiModeState.overriddenByCliPatch
              ? t('settings.appearance.uiMode.cliOverride')
              : !uiModeState.hotSwitchAvailable
                ? t('settings.appearance.uiMode.hotSwitchUnavailable')
                : undefined
          }
          control={
            <div className={css.mediaControls}>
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
            {t('settings.common.errorPrefix')}: {uiSwitchError ?? uiModeState.error}
          </SettingsBanner>
        )}
      </SettingsCard>
    </div>
  )
}
