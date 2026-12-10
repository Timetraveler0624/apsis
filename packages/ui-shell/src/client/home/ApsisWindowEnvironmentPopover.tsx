import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import { AnchoredPrismPopover } from '../prism/prism-popover.js'
import {
  useWindowEnvironment,
  useWindowEnvironmentStore,
  type BackdropPresetId,
  type BackdropSourceKind,
  type ForegroundDensity,
  type QualityPreference,
  type WindowEnvironmentStore,
  type WindowTimeMode,
  type WindowWeatherMode,
} from './rain/index.js'
import css from './ApsisWindowEnvironmentPopover.module.css'

export interface ApsisWindowEnvironmentPopoverProps {
  /** Optional custom store (defaults to the shared process-wide `WindowEnvironmentStore`). */
  readonly environmentStore?: WindowEnvironmentStore
  /** Optional object-URL factory override (useful in pure-Node unit tests). */
  readonly createObjectURL?: (file: Blob) => string
  readonly t?: ShellTranslate
  readonly className?: string
}

const TIME_AUTO_OPTIONS: readonly { readonly value: WindowTimeMode; readonly key: ApsisShellLocaleKey }[] = [
  { value: 'real', key: 'home.env.time.real' },
  { value: 'shuffle', key: 'home.env.time.shuffle' },
]

const TIME_PHASE_OPTIONS: readonly { readonly value: WindowTimeMode; readonly key: ApsisShellLocaleKey }[] = [
  { value: 'morning', key: 'home.env.time.morning' },
  { value: 'noon', key: 'home.env.time.noon' },
  { value: 'evening', key: 'home.env.time.evening' },
  { value: 'night', key: 'home.env.time.night' },
]

const WEATHER_OPTIONS: readonly {
  readonly value: WindowWeatherMode
  readonly key: ApsisShellLocaleKey
}[] = [
  { value: 'shuffle', key: 'home.env.weather.shuffle' },
  { value: 'rain', key: 'home.env.weather.rain' },
  { value: 'clear', key: 'home.env.weather.clear' },
  { value: 'real', key: 'home.env.weather.real' },
]

const SOURCE_OPTIONS: readonly {
  readonly value: BackdropSourceKind
  readonly key: ApsisShellLocaleKey
}[] = [
  { value: 'image', key: 'home.env.source.image' },
  { value: 'procedural', key: 'home.env.source.procedural' },
  { value: 'video', key: 'home.env.source.video' },
]

const IMAGE_PRESETS: readonly {
  readonly value: Exclude<BackdropPresetId, 'custom'>
  readonly key: ApsisShellLocaleKey
}[] = [
  { value: 'city', key: 'home.env.preset.city' },
  { value: 'harbor', key: 'home.env.preset.harbor' },
]

const QUALITY_OPTIONS: readonly {
  readonly value: QualityPreference
  readonly key: ApsisShellLocaleKey
}[] = [
  { value: 'auto', key: 'home.env.quality.auto' },
  { value: 'high', key: 'home.env.quality.high' },
  { value: 'low', key: 'home.env.quality.low' },
  { value: 'static', key: 'home.env.quality.static' },
]

const DENSITY_OPTIONS: readonly {
  readonly value: ForegroundDensity
  readonly key: ApsisShellLocaleKey
}[] = [
  { value: 'standard', key: 'home.env.density.standard' },
  { value: 'airy', key: 'home.env.density.airy' },
]

const WINDOW_ICON = (
  <svg viewBox="0 0 24 24" className={css.triggerIcon} aria-hidden="true">
    <rect x="4" y="4" width="16" height="16" rx="3" />
    <path d="M12 4v16M4 12h16" />
  </svg>
)

function defaultCreateObjectUrl(file: Blob): string | null {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(file)
  }
  return null
}

/**
 * Discreet top-right ghost glass popover controlling the Rain Window Home atmosphere,
 * backdrop source/presets, custom media uploads, rendering quality tier, and foreground layout.
 * Keeps zero warm-point competition (§3) and places unavailable real-weather reasons directly
 * beneath the weather control so they vanish automatically on recovery (§0.4).
 */
export function ApsisWindowEnvironmentPopover({
  environmentStore,
  createObjectURL,
  t: providedT,
  className,
}: ApsisWindowEnvironmentPopoverProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const store = useWindowEnvironmentStore(environmentStore)
  const env = useWindowEnvironment(store)
  const { settings, media, realWeatherEvaluation } = env

  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const videoInputRef = useRef<HTMLInputElement | null>(null)
  const tintInputId = useId()
  const ceilingInputId = useId()

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handleToggle = useCallback(() => {
    setOpen(prev => !prev)
  }, [])

  const handleImageFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file) return
      const url = createObjectURL ? createObjectURL(file) : defaultCreateObjectUrl(file)
      if (!url) return
      store.setCustomImage(url, file.name, { ownsObjectUrl: true, activate: true })
    },
    [createObjectURL, store],
  )

  const handleVideoFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file) return
      const url = createObjectURL ? createObjectURL(file) : defaultCreateObjectUrl(file)
      if (!url) return
      store.setCustomVideo(url, file.name, { ownsObjectUrl: true, activate: true })
    },
    [createObjectURL, store],
  )

  const resolvedTimeLabel = t(
    env.resolvedTimePhase === 'morning'
      ? 'home.env.time.morning'
      : env.resolvedTimePhase === 'noon'
        ? 'home.env.time.noon'
        : env.resolvedTimePhase === 'evening'
          ? 'home.env.time.evening'
          : 'home.env.time.night',
  )
  const resolvedWeatherLabel = t(
    env.resolvedWeather === 'clear' ? 'home.env.weather.clear' : 'home.env.weather.rain',
  )

  const realWeatherHint =
    !realWeatherEvaluation.available && realWeatherEvaluation.reasonKey
      ? t(realWeatherEvaluation.reasonKey)
      : null

  const tintPercent = Math.round(settings.themeTintStrength * 100)
  const ceilingPercent = Math.round(settings.dayLuminanceCeiling * 100)
  const ceilingFillPercent = Math.max(0, Math.min(100, Math.round(((ceilingPercent - 35) / 50) * 100)))
  const tintSliderStyle = { '--apsis-range-pct': `${tintPercent}%` } as CSSProperties
  const ceilingSliderStyle = { '--apsis-range-pct': `${ceilingFillPercent}%` } as CSSProperties

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={className ? `${css.trigger} ${className}` : css.trigger}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('home.env.triggerAria')}
        data-apsis-env-trigger="true"
        onClick={handleToggle}
      >
        {WINDOW_ICON}
        <span>{t('home.env.trigger')}</span>
      </button>

      <AnchoredPrismPopover
        open={open}
        anchorRef={triggerRef}
        side="bottom"
        align="end"
        role="dialog"
        ariaLabel={t('home.env.title')}
        className={css.popover}
        dataTestAttr="window-env"
        onClose={handleClose}
      >
        <div className={css.header}>
          <div className={css.headerMeta}>
            <h2 className={css.title}>{t('home.env.title')}</h2>
            <span className={css.statusSummary} data-apsis-env-summary="true">
              {t('home.env.statusSummary', {
                time: resolvedTimeLabel,
                weather: resolvedWeatherLabel,
              })}
            </span>
          </div>
          <button
            type="button"
            className={css.resetBtn}
            data-apsis-env-reset="true"
            onClick={() => store.resetSettings()}
          >
            {t('home.env.reset')}
          </button>
        </div>

        {/* Time axis: Auto modes + 4 curated time phases */}
        <div className={css.section}>
          <span className={css.sectionLabel}>{t('home.env.section.time')}</span>
          <div
            className={css.segmentStack}
            role="radiogroup"
            aria-label={t('home.env.section.time')}
          >
            <div className={css.segmentGroup}>
              {TIME_AUTO_OPTIONS.map(option => {
                const selected = settings.timeMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-selected={selected ? 'true' : 'false'}
                    data-apsis-env-time={option.value}
                    className={css.segmentBtn}
                    onClick={() => store.setTimeMode(option.value)}
                  >
                    {t(option.key)}
                  </button>
                )
              })}
            </div>
            <div className={css.segmentGroup}>
              {TIME_PHASE_OPTIONS.map(option => {
                const selected =
                  settings.timeMode === option.value ||
                  (option.value === 'noon' && settings.timeMode === 'day')
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-selected={selected ? 'true' : 'false'}
                    data-apsis-env-time={option.value}
                    className={css.segmentBtn}
                    onClick={() => store.setTimeMode(option.value)}
                  >
                    {t(option.key)}
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        {/* Weather axis + §0.4 inline real-weather unavailable hint */}
        <div className={css.section}>
          <span className={css.sectionLabel}>{t('home.env.section.weather')}</span>
          <div
            className={css.segmentGroup}
            role="radiogroup"
            aria-label={t('home.env.section.weather')}
          >
            {WEATHER_OPTIONS.map(option => {
              const selected = settings.weatherMode === option.value
              const isRealDisabled = option.value === 'real' && !realWeatherEvaluation.available
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-disabled={isRealDisabled || undefined}
                  disabled={isRealDisabled}
                  data-selected={selected ? 'true' : 'false'}
                  data-apsis-env-weather={option.value}
                  className={css.segmentBtn}
                  onClick={() => store.setWeatherMode(option.value)}
                >
                  {t(option.key)}
                </button>
              )
            })}
          </div>
          {realWeatherHint !== null && (
            <p className={css.inlineHint} data-apsis-env-real-weather-hint="true">
              {realWeatherHint}
            </p>
          )}

          <div className={css.switchRow}>
            <span className={css.switchLabel}>{t('home.env.rainLayer')}</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.rainEnabled}
              aria-label={t('home.env.rainLayer')}
              data-apsis-env-rain-toggle="true"
              className={css.switchBtn}
              onClick={() => store.setRainEnabled(!settings.rainEnabled)}
            >
              <span className={css.switchThumb} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Backdrop source + curated presets / custom uploads */}
        <div className={`${css.section} ${css.sectionDivider}`}>
          <span className={css.sectionLabel}>{t('home.env.section.backdrop')}</span>
          <div
            className={css.segmentGroup}
            role="radiogroup"
            aria-label={t('home.env.section.backdrop')}
          >
            {SOURCE_OPTIONS.map(option => {
              const selected = settings.backdropSource === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-selected={selected ? 'true' : 'false'}
                  data-apsis-env-source={option.value}
                  className={css.segmentBtn}
                  onClick={() => store.setBackdropSource(option.value)}
                >
                  {t(option.key)}
                </button>
              )
            })}
          </div>

          {settings.backdropSource === 'image' && (
            <div className={css.mediaControls} data-apsis-env-image-controls="true">
              <div
                className={css.segmentGroup}
                role="radiogroup"
                aria-label={t('home.env.source.image')}
              >
                {IMAGE_PRESETS.map(preset => {
                  const selected = settings.backdropPresetId === preset.value
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-selected={selected ? 'true' : 'false'}
                      data-apsis-env-preset={preset.value}
                      className={css.segmentBtn}
                      onClick={() => store.setBackdropPresetId(preset.value)}
                    >
                      {t(preset.key)}
                    </button>
                  )
                })}
              </div>

              <div className={css.mediaActionRow}>
                <button
                  type="button"
                  className={css.actionBtn}
                  data-apsis-env-upload-image="true"
                  onClick={() => imageInputRef.current?.click()}
                >
                  {t('home.env.uploadImage')}
                </button>
                {media.customImageUrl && (
                  <button
                    type="button"
                    className={`${css.actionBtn} ${css.clearBtn}`}
                    data-apsis-env-clear-image="true"
                    onClick={() => store.clearCustomImage()}
                  >
                    {t('home.env.clearMedia')}
                  </button>
                )}
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  className={css.hiddenInput}
                  data-apsis-env-image-input="true"
                  onChange={handleImageFileChange}
                />
              </div>

              {settings.backdropPresetId === 'custom' &&
                media.customImageUrl &&
                media.customImageName && (
                  <span className={css.mediaCaption} data-apsis-env-custom-image-name="true">
                    {t('home.env.customMediaActive', { name: media.customImageName })}
                  </span>
                )}
            </div>
          )}

          {settings.backdropSource === 'video' && (
            <div className={css.mediaControls} data-apsis-env-video-controls="true">
              <div className={css.mediaActionRow}>
                <button
                  type="button"
                  className={css.actionBtn}
                  data-apsis-env-upload-video="true"
                  onClick={() => videoInputRef.current?.click()}
                >
                  {t('home.env.uploadVideo')}
                </button>
                {media.customVideoUrl && (
                  <button
                    type="button"
                    className={`${css.actionBtn} ${css.clearBtn}`}
                    data-apsis-env-clear-video="true"
                    onClick={() => store.clearCustomVideo()}
                  >
                    {t('home.env.clearMedia')}
                  </button>
                )}
                <input
                  ref={videoInputRef}
                  type="file"
                  accept="video/mp4,video/webm,.mp4,.webm"
                  className={css.hiddenInput}
                  data-apsis-env-video-input="true"
                  onChange={handleVideoFileChange}
                />
              </div>

              {media.customVideoUrl && media.customVideoName && (
                <span className={css.mediaCaption} data-apsis-env-custom-video-name="true">
                  {t('home.env.customMediaActive', { name: media.customVideoName })}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Rendering quality & tonal grading sliders */}
        <div className={`${css.section} ${css.sectionDivider}`}>
          <span className={css.sectionLabel}>{t('home.env.section.quality')}</span>
          <div
            className={css.segmentGroup}
            role="radiogroup"
            aria-label={t('home.env.section.quality')}
          >
            {QUALITY_OPTIONS.map(option => {
              const selected = settings.qualityTier === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-selected={selected ? 'true' : 'false'}
                  data-apsis-env-quality={option.value}
                  className={css.segmentBtn}
                  onClick={() => store.setQualityTier(option.value)}
                >
                  {t(option.key)}
                </button>
              )
            })}
          </div>

          <div className={css.sliderBlock}>
            <div className={css.sliderHeader}>
              <label htmlFor={tintInputId} className={css.sliderLabel}>
                {t('home.env.themeTint')}
              </label>
              <span className={css.sliderValue}>{tintPercent}%</span>
            </div>
            <input
              id={tintInputId}
              type="range"
              min={0}
              max={100}
              step={1}
              value={tintPercent}
              style={tintSliderStyle}
              className={css.rangeInput}
              data-apsis-env-tint="true"
              onChange={event => {
                const numeric = Number(event.target.value)
                if (Number.isFinite(numeric)) {
                  store.setThemeTintStrength(numeric / 100)
                }
              }}
            />
          </div>

          <div className={css.sliderBlock}>
            <div className={css.sliderHeader}>
              <label htmlFor={ceilingInputId} className={css.sliderLabel}>
                {t('home.env.dayCeiling')}
              </label>
              <span className={css.sliderValue}>{ceilingPercent}%</span>
            </div>
            <input
              id={ceilingInputId}
              type="range"
              min={35}
              max={85}
              step={1}
              value={ceilingPercent}
              style={ceilingSliderStyle}
              className={css.rangeInput}
              data-apsis-env-ceiling="true"
              onChange={event => {
                const numeric = Number(event.target.value)
                if (Number.isFinite(numeric)) {
                  store.setDayLuminanceCeiling(numeric / 100)
                }
              }}
            />
          </div>
        </div>

        {/* Foreground layout density & Away card visibility */}
        <div className={`${css.section} ${css.sectionDivider}`}>
          <span className={css.sectionLabel}>{t('home.env.section.layout')}</span>
          <div className={css.switchRow}>
            <span className={css.switchLabel}>{t('home.env.density')}</span>
            <div
              className={css.segmentGroup}
              role="radiogroup"
              aria-label={t('home.env.density')}
            >
              {DENSITY_OPTIONS.map(option => {
                const selected = settings.foregroundDensity === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-selected={selected ? 'true' : 'false'}
                    data-apsis-env-density={option.value}
                    className={css.segmentBtn}
                    onClick={() => store.setForegroundDensity(option.value)}
                  >
                    {t(option.key)}
                  </button>
                )
              })}
            </div>
          </div>

          <div className={css.switchRow}>
            <span className={css.switchLabel}>{t('home.env.hideAwayWhenEmpty')}</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.hideAwayWhenEmpty}
              aria-label={t('home.env.hideAwayWhenEmpty')}
              data-apsis-env-hide-empty="true"
              className={css.switchBtn}
              onClick={() => store.setHideAwayWhenEmpty(!settings.hideAwayWhenEmpty)}
            >
              <span className={css.switchThumb} aria-hidden="true" />
            </button>
          </div>
        </div>
      </AnchoredPrismPopover>
    </>
  )
}
