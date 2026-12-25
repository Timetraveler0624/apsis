import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { CuratedWeatherCity } from '../../../shared/weather-cities.js'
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
  DEFAULT_APSIS_TYPOGRAPHY,
} from '../appearance-store.js'
import type {
  ApsisMonoFontId,
  ApsisSansFontId,
  ApsisThemeMeta,
  RealWeatherProviderId,
  RealWeatherServerState,
} from '../types.js'
import {
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsSelect,
  SettingsSlider,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'
import css from './AppearanceSection.module.css'

const MAX_WEATHER_CITY_LENGTH = 160
const WEATHER_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const COMBOBOX_SAFE_MARGIN = 12
const COMBOBOX_GAP = 4
const COMBOBOX_ESTIMATED_HEIGHT = 280
const COMBOBOX_MIN_WIDTH = 200

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface PortaledMenuCoords {
  readonly placement: 'below' | 'above'
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly width: number
  readonly maxHeight: number
}

function buildPortaledMenuStyle(
  coords: PortaledMenuCoords | null,
  canPortal: boolean,
): CSSProperties | undefined {
  if (!canPortal || !coords) return undefined
  // apsis-token-allow: dynamic viewport anchor coordinates and available-space maxHeight computed from trigger getBoundingClientRect()
  const base: CSSProperties = {
    left: `${String(Math.round(coords.left))}px`,
    width: `${String(Math.round(coords.width))}px`,
    maxHeight: `${String(Math.round(coords.maxHeight))}px`,
  }
  if (coords.placement === 'above') {
    return {
      ...base,
      bottom: `${String(Math.round(coords.bottom))}px`,
    }
  }
  return {
    ...base,
    top: `${String(Math.round(coords.top))}px`,
  }
}

function resolveActiveTheme(anchorEl: Element | null): string {
  const fromAncestor = anchorEl
    ?.closest?.('[data-apsis-theme]')
    ?.getAttribute?.('data-apsis-theme')
    ?.trim()
  if (fromAncestor) return fromAncestor
  if (typeof document !== 'undefined') {
    const fromRoot = document.documentElement?.getAttribute?.('data-apsis-theme')?.trim()
    if (fromRoot) return fromRoot
    const fromBody = document.body?.getAttribute?.('data-apsis-theme')?.trim()
    if (fromBody) return fromBody
    const fromAny = document
      .querySelector?.('[data-apsis-theme]')
      ?.getAttribute?.('data-apsis-theme')
      ?.trim()
    if (fromAny) return fromAny
  }
  return 'nord'
}

export function computeComboboxMenuCoords(
  anchorEl: HTMLElement | null,
  menuEl: HTMLElement | null,
): PortaledMenuCoords | null {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
  if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
    const maxHeight = Math.max(1, vh - COMBOBOX_SAFE_MARGIN * 2)
    return {
      placement: 'below',
      top: COMBOBOX_SAFE_MARGIN,
      bottom: COMBOBOX_SAFE_MARGIN,
      left: COMBOBOX_SAFE_MARGIN,
      width: Math.min(320, Math.max(COMBOBOX_MIN_WIDTH, vw - COMBOBOX_SAFE_MARGIN * 2)),
      maxHeight,
    }
  }
  const rect = anchorEl.getBoundingClientRect()
  if (rect.bottom < 0 || rect.top > vh) {
    return null
  }
  const maxAllowedW = Math.max(1, vw - COMBOBOX_SAFE_MARGIN * 2)
  const width = Math.min(Math.max(COMBOBOX_MIN_WIDTH, rect.width || COMBOBOX_MIN_WIDTH), maxAllowedW)
  const maxLeft = Math.max(COMBOBOX_SAFE_MARGIN, vw - COMBOBOX_SAFE_MARGIN - width)
  const left = Math.max(COMBOBOX_SAFE_MARGIN, Math.min(maxLeft, rect.left))

  const measuredRect =
    menuEl && typeof menuEl.getBoundingClientRect === 'function'
      ? menuEl.getBoundingClientRect()
      : null
  const measuredHeight = measuredRect && measuredRect.height > 0 ? measuredRect.height : 0
  let desiredHeight = measuredHeight > 0 ? measuredHeight : COMBOBOX_ESTIMATED_HEIGHT
  if (menuEl && measuredHeight > 0) {
    const listEl =
      typeof menuEl.querySelector === 'function'
        ? (menuEl.querySelector('[data-apsis-combobox-list]') as HTMLElement | null)
        : null
    const listOverflow =
      listEl &&
      typeof listEl.scrollHeight === 'number' &&
      typeof listEl.clientHeight === 'number' &&
      listEl.scrollHeight > listEl.clientHeight
        ? listEl.scrollHeight - listEl.clientHeight
        : 0
    if (listOverflow > 0) {
      desiredHeight = Math.max(
        measuredHeight,
        Math.min(COMBOBOX_ESTIMATED_HEIGHT, measuredHeight + listOverflow),
      )
    }
  }

  const belowTop = Math.max(COMBOBOX_SAFE_MARGIN, rect.bottom + COMBOBOX_GAP)
  const availableBelow = Math.max(0, vh - COMBOBOX_SAFE_MARGIN - belowTop)
  const aboveBottomY = Math.min(vh - COMBOBOX_SAFE_MARGIN, rect.top - COMBOBOX_GAP)
  const availableAbove = Math.max(0, aboveBottomY - COMBOBOX_SAFE_MARGIN)

  const placeBelow = availableBelow >= desiredHeight || availableBelow >= availableAbove
  if (placeBelow) {
    const maxHeight = Math.max(1, availableBelow)
    const renderedHeight = Math.min(desiredHeight, maxHeight)
    return {
      placement: 'below',
      top: belowTop,
      bottom: Math.max(COMBOBOX_SAFE_MARGIN, vh - (belowTop + renderedHeight)),
      left,
      width,
      maxHeight,
    }
  }

  const maxHeight = Math.max(1, availableAbove)
  const renderedHeight = Math.min(desiredHeight, maxHeight)
  const top = Math.max(COMBOBOX_SAFE_MARGIN, aboveBottomY - renderedHeight)
  const bottom = Math.max(COMBOBOX_SAFE_MARGIN, vh - aboveBottomY)
  return {
    placement: 'above',
    top,
    bottom,
    left,
    width,
    maxHeight,
  }
}

function isImeComposing(
  event: ReactKeyboardEvent<HTMLElement>,
  composingRef: { readonly current: boolean },
): boolean {
  const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
  return (
    composingRef.current ||
    nativeEv?.isComposing === true ||
    (event as unknown as { isComposing?: boolean }).isComposing === true ||
    nativeEv?.keyCode === 229 ||
    event.keyCode === 229
  )
}

function isValidCityName(trimmed: string): boolean {
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_WEATHER_CITY_LENGTH &&
    !WEATHER_CONTROL_CHAR_RE.test(trimmed)
  )
}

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
  const [coords, setCoords] = useState<PortaledMenuCoords | null>(null)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveTheme(null))
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const measureAndPlace = useCallback((): void => {
    const next = computeComboboxMenuCoords(triggerRef.current, menuRef.current)
    if (next === null) {
      setOpen(false)
      return
    }
    setCoords(next)
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    setPortalTheme(resolveActiveTheme(triggerRef.current))
    measureAndPlace()
  }, [open, query, options.length, measureAndPlace])

  useEffect(() => {
    if (!open || typeof document === 'undefined' || typeof window === 'undefined') return
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (
        target &&
        (wrapRef.current?.contains(target) || menuRef.current?.contains(target))
      ) {
        return
      }
      setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
    }
    const handleScroll = (event: Event): void => {
      const target = event.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      measureAndPlace()
    }
    const handleResize = (): void => {
      measureAndPlace()
    }
    document.addEventListener('mousedown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
    }
  }, [open, measureAndPlace])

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

  const canPortal = typeof document !== 'undefined' && Boolean(document.body)
  const resolvedTheme = open
    ? resolveActiveTheme(triggerRef.current) || portalTheme
    : portalTheme

  const menuStyle = useMemo<CSSProperties | undefined>(
    () => buildPortaledMenuStyle(coords, canPortal),
    [canPortal, coords],
  )

  const menuNode = open ? (
    <div
      ref={menuRef}
      className={canPortal ? `${css.comboboxMenu} ${css.comboboxMenuPortaled}` : css.comboboxMenu}
      role="listbox"
      aria-labelledby={id}
      data-apsis-theme={resolvedTheme}
      data-apsis-combobox-menu={testId ?? id}
      data-apsis-combobox-placement={coords?.placement}
      data-apsis-popover="true"
      style={menuStyle}
      onKeyDown={e => {
        if (e.key === 'Escape' && !isImeComposing(e, { current: false })) {
          e.preventDefault()
          e.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <SettingsInput
        type="search"
        value={query}
        placeholder={t('settings.appearance.typography.searchFonts')}
        autoFocus
        onChange={e => setQuery(e.target.value)}
      />
      <div className={css.comboboxList} data-apsis-combobox-list="true">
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
                  if (!opt.active) {
                    opt.onSelect()
                  }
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
                  if (!opt.active) {
                    opt.onSelect()
                  }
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
  ) : null

  return (
    <div className={css.comboboxWrap} ref={wrapRef} data-testid={testId}>
      <div className={css.comboboxTriggerRow}>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          className={css.comboboxTrigger}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => {
            setOpen(prev => {
              const next = !prev
              if (next) {
                setPortalTheme(resolveActiveTheme(triggerRef.current))
                const measured = computeComboboxMenuCoords(triggerRef.current, menuRef.current)
                if (measured) setCoords(measured)
              }
              return next
            })
            setQuery('')
          }}
        >
          <span
            className={css.comboboxTriggerLabel}
            style={{ fontFamily: currentPreviewFamily }}
          >
            {currentLabel}
          </span>
          <svg
            className={css.comboboxChevron}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4.5 6.25L8 9.75l3.5-3.5" />
          </svg>
        </button>
      </div>
      {menuNode && (canPortal ? createPortal(menuNode, document.body) : menuNode)}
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

export function AppearanceSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const appearance = useSettingsObservable(adapter.appearance.appearanceStore.state)
  const envState = useSettingsObservable(adapter.appearance.windowEnvironmentStore.state)
  const weatherState = useSettingsObservable(adapter.appearance.weatherClient.state)
  const localeState = useSettingsObservable(adapter.appearance.locale)
  const motionState = useSettingsObservable(adapter.appearance.motionLevel)

  const sansFieldId = useId()
  const monoFieldId = useId()
  const bodySizeId = useId()
  const codeSizeId = useId()
  const cityInputId = useId()
  const weatherProviderId = useId()

  const mountedRef = useRef(true)
  const savedSeqRef = useRef(0)
  const weatherTargetSeqRef = useRef<Record<string, number>>({})
  const weatherFieldErrorsRef = useRef<Record<string, string>>({})
  const [weatherFieldErrors, setWeatherFieldErrors] = useState<Readonly<Record<string, string>>>({})
  const [toggleSaving, setToggleSaving] = useState(false)
  const [providerSaving, setProviderSaving] = useState(false)
  const [refreshingWeather, setRefreshingWeather] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const { typography } = appearance

  // Custom font family inputs: commit on Enter / Blur with IME composition protection & Escape revert
  const [customSansDraft, setCustomSansDraft] = useState(typography.customSansFamily)
  const [customMonoDraft, setCustomMonoDraft] = useState(typography.customMonoFamily)
  const customSansDraftRef = useRef(typography.customSansFamily)
  const customMonoDraftRef = useRef(typography.customMonoFamily)
  const customSansInputRef = useRef<HTMLInputElement>(null)
  const customMonoInputRef = useRef<HTMLInputElement>(null)
  const sansComposingRef = useRef(false)
  const monoComposingRef = useRef(false)
  const sansPendingBlurCommitRef = useRef(false)
  const monoPendingBlurCommitRef = useRef(false)
  const skipSansBlurRef = useRef(false)
  const skipMonoBlurRef = useRef(false)

  const updateCustomSansDraft = (next: string): void => {
    customSansDraftRef.current = next
    setCustomSansDraft(next)
  }

  const updateCustomMonoDraft = (next: string): void => {
    customMonoDraftRef.current = next
    setCustomMonoDraft(next)
  }

  useEffect(() => {
    updateCustomSansDraft(typography.customSansFamily)
  }, [typography.customSansFamily])

  useEffect(() => {
    updateCustomMonoDraft(typography.customMonoFamily)
  }, [typography.customMonoFamily])

  // Font size sliders: smooth live preview while dragging, commit once on release
  const [bodySizeDraft, setBodySizeDraft] = useState(typography.bodyFontSize)
  const [codeSizeDraft, setCodeSizeDraft] = useState(typography.codeFontSize)

  useEffect(() => {
    setBodySizeDraft(typography.bodyFontSize)
  }, [typography.bodyFontSize])

  useEffect(() => {
    setCodeSizeDraft(typography.codeFontSize)
  }, [typography.codeFontSize])

  // Reference city input & portaled autocomplete (race-safe, IME-safe, keyboard-navigable, toggle-safe)
  const weatherClient = adapter.appearance.weatherClient
  const serverCity = (weatherState.serverState?.city ?? '').trim()
  const cityListboxId = `${cityInputId}-listbox`
  const [cityOpen, setCityOpen] = useState(false)
  const [cityDraft, setCityDraft] = useState(serverCity)
  const [activeCityIndex, setActiveCityIndex] = useState(-1)
  const [cityMenuCoords, setCityMenuCoords] = useState<PortaledMenuCoords | null>(null)
  const [cityPortalTheme, setCityPortalTheme] = useState<string>(() => resolveActiveTheme(null))

  const prevWeatherClientRef = useRef(weatherClient)
  const cityDraftRef = useRef(serverCity)
  const cityDirtyRef = useRef(false)
  const lastPersistedCityRef = useRef<string>(serverCity)
  const lastPersistedCitySeqRef = useRef(0)
  const failedEnabledTargetRef = useRef<{
    readonly enabledSeq: number
    readonly targetEnabled: boolean
  } | null>(null)
  const inFlightCityRef = useRef<{ readonly value: string; readonly seq: number } | null>(null)
  const inFlightCityCountRef = useRef(0)
  const cityWrapRef = useRef<HTMLDivElement>(null)
  const cityInputRef = useRef<HTMLInputElement>(null)
  const cityMenuRef = useRef<HTMLDivElement>(null)
  const cityFocusedRef = useRef(false)
  const cityComposingRef = useRef(false)
  const cityPendingBlurCommitRef = useRef(false)
  const skipCityBlurRef = useRef(false)
  const pendingTogglePointerRef = useRef(false)
  const pendingToggleAfterImeRef = useRef<boolean | null>(null)
  const toggleFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cleanupTogglePointerListenersRef = useRef<(() => void) | null>(null)

  const clearToggleFallbackTimer = useCallback((): void => {
    if (toggleFallbackTimerRef.current !== null) {
      clearTimeout(toggleFallbackTimerRef.current)
      toggleFallbackTimerRef.current = null
    }
  }, [])

  const clearTogglePointerListeners = useCallback((): void => {
    cleanupTogglePointerListenersRef.current?.()
    cleanupTogglePointerListenersRef.current = null
  }, [])

  useEffect(() => {
    return () => {
      clearToggleFallbackTimer()
      clearTogglePointerListeners()
    }
  }, [clearToggleFallbackTimer, clearTogglePointerListeners])

  const updateCityDraft = useCallback((next: string, markDirty: boolean): void => {
    cityDraftRef.current = next
    cityDirtyRef.current = markDirty
    setCityDraft(next)
  }, [])

  // Reset per-client local tracking if the weatherClient instance itself changes while mounted.
  useEffect(() => {
    if (prevWeatherClientRef.current === weatherClient) return
    prevWeatherClientRef.current = weatherClient
    clearToggleFallbackTimer()
    clearTogglePointerListeners()
    inFlightCityRef.current = null
    inFlightCityCountRef.current = 0
    lastPersistedCitySeqRef.current = 0
    failedEnabledTargetRef.current = null
    pendingTogglePointerRef.current = false
    pendingToggleAfterImeRef.current = null
    cityPendingBlurCommitRef.current = false
    weatherFieldErrorsRef.current = {}
    setWeatherFieldErrors({})
    setToggleSaving(false)
    setProviderSaving(false)
    setRefreshingWeather(false)
    lastPersistedCityRef.current = serverCity
    updateCityDraft(serverCity, false)
    setActiveCityIndex(-1)
    setCityOpen(false)
  }, [
    clearToggleFallbackTimer,
    clearTogglePointerListeners,
    serverCity,
    updateCityDraft,
    weatherClient,
  ])

  // Backend guarantees `serverCity` only reflects persisted state, so always keep
  // `lastPersistedCityRef` updated whenever no local city write is in flight; only shield
  // active dirty drafts or unresolved failed city drafts from being clobbered.
  useEffect(() => {
    if (inFlightCityCountRef.current > 0) return
    if (serverCity !== lastPersistedCityRef.current) {
      lastPersistedCityRef.current = serverCity
      if (!cityDirtyRef.current && !('city' in weatherFieldErrorsRef.current)) {
        updateCityDraft(serverCity, false)
      }
    }
  }, [serverCity, updateCityDraft])

  const measureCityMenu = useCallback((): void => {
    const anchor = cityInputRef.current ?? cityWrapRef.current
    const next = computeComboboxMenuCoords(anchor, cityMenuRef.current)
    if (next === null) {
      setCityOpen(false)
      setActiveCityIndex(-1)
      return
    }
    setCityMenuCoords(next)
  }, [])

  const clearWeatherFieldError = useCallback((target: string): void => {
    if (target in weatherFieldErrorsRef.current) {
      const next = { ...weatherFieldErrorsRef.current }
      delete next[target]
      weatherFieldErrorsRef.current = next
      setWeatherFieldErrors(next)
    }
  }, [])

  const revertCityAndClose = useCallback((): void => {
    skipCityBlurRef.current = true
    cityFocusedRef.current = false
    cityPendingBlurCommitRef.current = false
    updateCityDraft(lastPersistedCityRef.current, false)
    clearWeatherFieldError('city')
    setActiveCityIndex(-1)
    setCityOpen(false)
    if (typeof document !== 'undefined') {
      const active = document.activeElement as HTMLElement | null
      if (
        active &&
        (cityWrapRef.current?.contains(active) || cityMenuRef.current?.contains(active))
      ) {
        active.blur?.()
      }
    }
  }, [clearWeatherFieldError, updateCityDraft])

  useIsomorphicLayoutEffect(() => {
    if (!cityOpen) return
    setCityPortalTheme(resolveActiveTheme(cityWrapRef.current))
    measureCityMenu()
  }, [cityOpen, cityDraft, measureCityMenu])

  useEffect(() => {
    if (!cityOpen || typeof document === 'undefined' || typeof window === 'undefined') return
    const handleOutside = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (
        target &&
        (cityWrapRef.current?.contains(target) || cityMenuRef.current?.contains(target))
      ) {
        return
      }
      setActiveCityIndex(-1)
      setCityOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const keyCode = (event as KeyboardEvent & { readonly keyCode?: number }).keyCode
      if (cityComposingRef.current || event.isComposing || keyCode === 229) return
      const active = document.activeElement
      const insideCity = Boolean(
        active &&
          (cityWrapRef.current?.contains(active) || cityMenuRef.current?.contains(active)),
      )
      if (!insideCity && !cityOpen) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation?.()
      revertCityAndClose()
    }
    const handleScroll = (event: Event): void => {
      const target = event.target as Node | null
      if (target && cityMenuRef.current?.contains(target)) return
      measureCityMenu()
    }
    const handleResize = (): void => {
      measureCityMenu()
    }
    document.addEventListener('mousedown', handleOutside, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize)
    return () => {
      document.removeEventListener('mousedown', handleOutside, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
    }
  }, [cityOpen, measureCityMenu, revertCityAndClose])

  const notifySyncSaved = useCallback((): void => {
    savedSeqRef.current += 1
    onClearSaved?.()
    onSaved?.()
  }, [onClearSaved, onSaved])

  const beginWeatherAction = useCallback(
    (target: string): { readonly targetSeq: number; readonly savedSeq: number } => {
      const targetSeq = (weatherTargetSeqRef.current[target] ?? 0) + 1
      weatherTargetSeqRef.current[target] = targetSeq
      const savedSeq = ++savedSeqRef.current
      clearWeatherFieldError(target)
      onClearSaved?.()
      return { targetSeq, savedSeq }
    },
    [clearWeatherFieldError, onClearSaved],
  )

  const finishWeatherSuccess = useCallback(
    (target: string, targetSeq: number, savedSeq: number, emitSaved: boolean): void => {
      if (!mountedRef.current) return
      if (weatherTargetSeqRef.current[target] === targetSeq) {
        clearWeatherFieldError(target)
      }
      if (
        emitSaved &&
        savedSeqRef.current === savedSeq &&
        Object.keys(weatherFieldErrorsRef.current).length === 0
      ) {
        onSaved?.()
      }
    },
    [clearWeatherFieldError, onSaved],
  )

  const finishWeatherError = useCallback(
    (target: string, targetSeq: number, err: unknown): void => {
      if (!mountedRef.current) return
      if (weatherTargetSeqRef.current[target] !== targetSeq) return
      savedSeqRef.current += 1
      const message = err instanceof Error ? err.message : String(err)
      const next = { ...weatherFieldErrorsRef.current, [target]: message }
      weatherFieldErrorsRef.current = next
      setWeatherFieldErrors(next)
      onClearSaved?.()
    },
    [onClearSaved],
  )

  const softThemes = useMemo<readonly ApsisThemeMeta[]>(
    () => APSIS_THEME_CATALOG.filter(theme => theme.group === 'soft'),
    [],
  )
  const deepThemes = useMemo<readonly ApsisThemeMeta[]>(
    () => APSIS_THEME_CATALOG.filter(theme => theme.group === 'deep'),
    [],
  )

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
        notifySyncSaved()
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
        updateCustomSansDraft(family)
        adapter.appearance.appearanceStore.setTypography({
          sansFontId: 'custom',
          customSansFamily: family,
        })
        notifySyncSaved()
      },
    }))
    return [...curated, ...local]
  }, [
    adapter,
    appearance.localFontFamilies,
    notifySyncSaved,
    t,
    typography.customSansFamily,
    typography.sansFontId,
  ])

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
        notifySyncSaved()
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
        updateCustomMonoDraft(family)
        adapter.appearance.appearanceStore.setTypography({
          monoFontId: 'custom',
          customMonoFamily: family,
        })
        notifySyncSaved()
      },
    }))
    return [...curated, ...local]
  }, [
    adapter,
    appearance.localFontFamilies,
    notifySyncSaved,
    t,
    typography.customMonoFamily,
    typography.monoFontId,
  ])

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

  // Matches `appearance-store.ts` `areTypographyEqual` across all 6 persisted typography fields
  const isDefaultTypography =
    typography.sansFontId === DEFAULT_APSIS_TYPOGRAPHY.sansFontId &&
    typography.customSansFamily === DEFAULT_APSIS_TYPOGRAPHY.customSansFamily &&
    typography.monoFontId === DEFAULT_APSIS_TYPOGRAPHY.monoFontId &&
    typography.customMonoFamily === DEFAULT_APSIS_TYPOGRAPHY.customMonoFamily &&
    typography.bodyFontSize === DEFAULT_APSIS_TYPOGRAPHY.bodyFontSize &&
    typography.codeFontSize === DEFAULT_APSIS_TYPOGRAPHY.codeFontSize &&
    bodySizeDraft === DEFAULT_APSIS_TYPOGRAPHY.bodyFontSize &&
    codeSizeDraft === DEFAULT_APSIS_TYPOGRAPHY.codeFontSize

  const commitCustomSans = useCallback(
    (raw: string): void => {
      const trimmed = raw.trim().slice(0, 200)
      updateCustomSansDraft(trimmed)
      if (trimmed === typography.customSansFamily) return
      adapter.appearance.appearanceStore.setTypography({
        sansFontId: 'custom',
        customSansFamily: trimmed,
      })
      notifySyncSaved()
    },
    [adapter, notifySyncSaved, typography.customSansFamily],
  )

  const commitCustomMono = useCallback(
    (raw: string): void => {
      const trimmed = raw.trim().slice(0, 200)
      updateCustomMonoDraft(trimmed)
      if (trimmed === typography.customMonoFamily) return
      adapter.appearance.appearanceStore.setTypography({
        monoFontId: 'custom',
        customMonoFamily: trimmed,
      })
      notifySyncSaved()
    },
    [adapter, notifySyncSaved, typography.customMonoFamily],
  )

  const handleResetTypography = (): void => {
    if (isDefaultTypography) return
    updateCustomSansDraft(DEFAULT_APSIS_TYPOGRAPHY.customSansFamily)
    updateCustomMonoDraft(DEFAULT_APSIS_TYPOGRAPHY.customMonoFamily)
    setBodySizeDraft(DEFAULT_APSIS_TYPOGRAPHY.bodyFontSize)
    setCodeSizeDraft(DEFAULT_APSIS_TYPOGRAPHY.codeFontSize)
    adapter.appearance.appearanceStore.resetTypography()
    notifySyncSaved()
  }

  const commitBodyFontSize = (nextSize: number): void => {
    setBodySizeDraft(nextSize)
    if (nextSize === typography.bodyFontSize) return
    adapter.appearance.appearanceStore.setTypography({ bodyFontSize: nextSize })
    notifySyncSaved()
  }

  const commitCodeFontSize = (nextSize: number): void => {
    setCodeSizeDraft(nextSize)
    if (nextSize === typography.codeFontSize) return
    adapter.appearance.appearanceStore.setTypography({ codeFontSize: nextSize })
    notifySyncSaved()
  }

  const matchedCities = useMemo<readonly CuratedWeatherCity[]>(
    () => adapter.appearance.searchCities(cityDraft, 12),
    [adapter, cityDraft],
  )
  const safeActiveCityIndex =
    cityOpen && activeCityIndex >= 0 && activeCityIndex < matchedCities.length
      ? activeCityIndex
      : -1
  const activeCityOptionId =
    safeActiveCityIndex >= 0
      ? `${cityListboxId}-option-${matchedCities[safeActiveCityIndex]!.id}`
      : undefined

  useEffect(() => {
    if (!cityOpen || !activeCityOptionId || typeof document === 'undefined') return
    const optEl = document.getElementById?.(activeCityOptionId)
    if (optEl && typeof optEl.scrollIntoView === 'function') {
      optEl.scrollIntoView({ block: 'nearest' })
    }
  }, [cityOpen, activeCityOptionId])

  const currentProvider: RealWeatherProviderId =
    weatherState.serverState?.provider ?? 'met-norway'
  const syncEnabled = Boolean(weatherState.serverState?.enabled)
  const hasConfiguredCity = Boolean(serverCity || weatherState.serverState?.resolvedCityName)

  const recordConfirmedCity = useCallback((confirmed: string, seq: number): void => {
    if (seq > lastPersistedCitySeqRef.current) {
      lastPersistedCitySeqRef.current = seq
      lastPersistedCityRef.current = confirmed
    }
  }, [])

  const clearFailedEnabledIfConfirmed = useCallback(
    (result: RealWeatherServerState | null): void => {
      const pending = failedEnabledTargetRef.current
      if (
        pending &&
        weatherTargetSeqRef.current.enabled === pending.enabledSeq &&
        result !== null &&
        result.enabled === pending.targetEnabled
      ) {
        failedEnabledTargetRef.current = null
        clearWeatherFieldError('enabled')
      }
    },
    [clearWeatherFieldError],
  )

  const commitCity = useCallback(
    async (rawCity: string): Promise<void> => {
      const trimmed = rawCity.trim()
      if (!isValidCityName(trimmed)) {
        updateCityDraft(lastPersistedCityRef.current, false)
        clearWeatherFieldError('city')
        setActiveCityIndex(-1)
        setCityOpen(false)
        return
      }
      const effectiveTarget = inFlightCityRef.current
        ? inFlightCityRef.current.value
        : lastPersistedCityRef.current
      const hasCityError = 'city' in weatherFieldErrorsRef.current
      if (!hasCityError && trimmed === effectiveTarget) {
        if (cityDraftRef.current !== trimmed || cityDirtyRef.current) {
          updateCityDraft(trimmed, false)
        }
        setActiveCityIndex(-1)
        setCityOpen(false)
        return
      }

      const { targetSeq, savedSeq } = beginWeatherAction('city')
      cityDirtyRef.current = false
      inFlightCityRef.current = { value: trimmed, seq: targetSeq }
      inFlightCityCountRef.current += 1
      setActiveCityIndex(-1)
      setCityOpen(false)

      try {
        // Only update `city`; never flip `enabled: true` implicitly when sync is off.
        const result = await weatherClient.configure({ city: trimmed })
        recordConfirmedCity(trimmed, targetSeq)
        if (weatherTargetSeqRef.current.city !== targetSeq) {
          return
        }
        inFlightCityRef.current = null
        if (mountedRef.current && !cityDirtyRef.current) {
          updateCityDraft(trimmed, false)
        }
        // If a prior `enabled` write failed (standalone or joint) and this persisted response
        // confirms the same `enabled` target, clear the stale `enabled` error too.
        clearFailedEnabledIfConfirmed(result)
        finishWeatherSuccess('city', targetSeq, savedSeq, true)
      } catch (err) {
        if (weatherTargetSeqRef.current.city === targetSeq) {
          inFlightCityRef.current = null
          finishWeatherError('city', targetSeq, err)
        }
      } finally {
        inFlightCityCountRef.current = Math.max(0, inFlightCityCountRef.current - 1)
      }
    },
    [
      beginWeatherAction,
      clearFailedEnabledIfConfirmed,
      clearWeatherFieldError,
      finishWeatherError,
      finishWeatherSuccess,
      recordConfirmedCity,
      updateCityDraft,
      weatherClient,
    ],
  )

  const handleToggleRealWeatherSync = async (enabled: boolean): Promise<void> => {
    clearToggleFallbackTimer()
    clearTogglePointerListeners()
    pendingTogglePointerRef.current = false

    // If user clicked the sync toggle while IME composition is still active, defer the single
    // combined configure call until `compositionend` delivers finalized text (never submit raw pinyin).
    if (cityComposingRef.current) {
      pendingToggleAfterImeRef.current = enabled
      setToggleSaving(true)
      return
    }

    const { targetSeq, savedSeq } = beginWeatherAction('enabled')
    failedEnabledTargetRef.current = null
    const trimmed = cityDraftRef.current.trim()
    let validDraftCity = ''
    if (isValidCityName(trimmed)) {
      validDraftCity = trimmed
    } else {
      // Reuse normal blur revert rule when the input was cleared to blank before clicking the toggle.
      if (cityDraftRef.current !== lastPersistedCityRef.current || cityDirtyRef.current) {
        updateCityDraft(lastPersistedCityRef.current, false)
      }
      clearWeatherFieldError('city')
      setActiveCityIndex(-1)
      setCityOpen(false)
    }

    const effectiveCity = inFlightCityRef.current
      ? inFlightCityRef.current.value
      : lastPersistedCityRef.current
    // Only bundle `city` when the user actually has an uncommitted/failed city edit;
    // clean Escape-reverted text must never overwrite an in-flight city commit.
    const hasCityIntent = cityDirtyRef.current || 'city' in weatherFieldErrorsRef.current
    const includesCity =
      hasCityIntent &&
      Boolean(validDraftCity) &&
      (validDraftCity !== effectiveCity || 'city' in weatherFieldErrorsRef.current)

    let citySeqForToggle: number | null = null
    if (includesCity) {
      citySeqForToggle = (weatherTargetSeqRef.current.city ?? 0) + 1
      weatherTargetSeqRef.current.city = citySeqForToggle
      clearWeatherFieldError('city')
      cityDirtyRef.current = false
      inFlightCityRef.current = { value: validDraftCity, seq: citySeqForToggle }
      inFlightCityCountRef.current += 1
      setActiveCityIndex(-1)
      setCityOpen(false)
    }

    setToggleSaving(true)
    try {
      // Omit `provider` so backend preserves any concurrent/persisted provider choice.
      await weatherClient.configure({
        enabled,
        ...(includesCity ? { city: validDraftCity } : {}),
      })
      if (citySeqForToggle !== null) {
        recordConfirmedCity(validDraftCity, citySeqForToggle)
        if (weatherTargetSeqRef.current.city === citySeqForToggle) {
          inFlightCityRef.current = null
          if (mountedRef.current && !cityDirtyRef.current) {
            updateCityDraft(validDraftCity, false)
          }
        }
      }
      finishWeatherSuccess('enabled', targetSeq, savedSeq, true)
    } catch (err) {
      if (citySeqForToggle !== null && weatherTargetSeqRef.current.city === citySeqForToggle) {
        inFlightCityRef.current = null
        finishWeatherError('city', citySeqForToggle, err)
      }
      if (weatherTargetSeqRef.current.enabled === targetSeq) {
        failedEnabledTargetRef.current = {
          enabledSeq: targetSeq,
          targetEnabled: enabled,
        }
      }
      finishWeatherError('enabled', targetSeq, err)
    } finally {
      if (citySeqForToggle !== null) {
        inFlightCityCountRef.current = Math.max(0, inFlightCityCountRef.current - 1)
      }
      if (mountedRef.current && weatherTargetSeqRef.current.enabled === targetSeq) {
        setToggleSaving(false)
      }
    }
  }

  const commitCityRef = useRef(commitCity)
  commitCityRef.current = commitCity
  const toggleSyncRef = useRef(handleToggleRealWeatherSync)
  toggleSyncRef.current = handleToggleRealWeatherSync

  // Native DOM IME compositionstart/compositionend listeners for all 3 inputs so blur-during-composition
  // deferral works deterministically across real browsers and minimal DOM test harnesses (P2-4).
  useEffect(() => {
    const el = customSansInputRef.current
    if (!el || typeof el.addEventListener !== 'function') return
    const onStart = (): void => {
      sansComposingRef.current = true
      sansPendingBlurCommitRef.current = false
    }
    const onEnd = (): void => {
      sansComposingRef.current = false
      const finalized = el.value
      updateCustomSansDraft(finalized)
      if (sansPendingBlurCommitRef.current) {
        sansPendingBlurCommitRef.current = false
        commitCustomSans(finalized)
      }
    }
    el.addEventListener('compositionstart', onStart)
    el.addEventListener('compositionend', onEnd)
    return () => {
      el.removeEventListener('compositionstart', onStart)
      el.removeEventListener('compositionend', onEnd)
    }
  }, [typography.sansFontId, commitCustomSans])

  useEffect(() => {
    const el = customMonoInputRef.current
    if (!el || typeof el.addEventListener !== 'function') return
    const onStart = (): void => {
      monoComposingRef.current = true
      monoPendingBlurCommitRef.current = false
    }
    const onEnd = (): void => {
      monoComposingRef.current = false
      const finalized = el.value
      updateCustomMonoDraft(finalized)
      if (monoPendingBlurCommitRef.current) {
        monoPendingBlurCommitRef.current = false
        commitCustomMono(finalized)
      }
    }
    el.addEventListener('compositionstart', onStart)
    el.addEventListener('compositionend', onEnd)
    return () => {
      el.removeEventListener('compositionstart', onStart)
      el.removeEventListener('compositionend', onEnd)
    }
  }, [typography.monoFontId, commitCustomMono])

  useEffect(() => {
    const el = cityInputRef.current
    if (!el || typeof el.addEventListener !== 'function') return
    const onStart = (): void => {
      cityComposingRef.current = true
      cityPendingBlurCommitRef.current = false
    }
    const onEnd = (): void => {
      cityComposingRef.current = false
      const finalized = el.value
      updateCityDraft(finalized, true)
      if (pendingToggleAfterImeRef.current !== null) {
        const queuedEnabled = pendingToggleAfterImeRef.current
        pendingToggleAfterImeRef.current = null
        cityPendingBlurCommitRef.current = false
        void toggleSyncRef.current(queuedEnabled)
        return
      }
      if (pendingTogglePointerRef.current) {
        // Toggle gesture owns this blur; upcoming toggle click (or drag-off fallback) consumes finalized text.
        return
      }
      if (cityPendingBlurCommitRef.current) {
        cityPendingBlurCommitRef.current = false
        void commitCityRef.current(finalized)
      }
    }
    el.addEventListener('compositionstart', onStart)
    el.addEventListener('compositionend', onEnd)
    return () => {
      el.removeEventListener('compositionstart', onStart)
      el.removeEventListener('compositionend', onEnd)
    }
  }, [updateCityDraft])

  const handleCityBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const related = event.relatedTarget as Node | null
    if (
      related &&
      (cityWrapRef.current?.contains(related) || cityMenuRef.current?.contains(related))
    ) {
      return
    }
    cityFocusedRef.current = false
    setActiveCityIndex(-1)
    setCityOpen(false)
    if (skipCityBlurRef.current) {
      skipCityBlurRef.current = false
      return
    }
    if (pendingTogglePointerRef.current) {
      return
    }
    if (cityComposingRef.current) {
      cityPendingBlurCommitRef.current = true
      return
    }
    if (!cityDirtyRef.current && !('city' in weatherFieldErrorsRef.current)) {
      return
    }
    void commitCity(cityDraftRef.current)
  }

  const handlePickCityOption = (picked: string): void => {
    skipCityBlurRef.current = true
    cityFocusedRef.current = false
    cityPendingBlurCommitRef.current = false
    updateCityDraft(picked, true)
    setActiveCityIndex(-1)
    setCityOpen(false)
    void commitCity(picked)
  }

  // Separate real host locale (`localeState.active`, which may be e.g. `'ja'` or provisional `'en'`)
  // from the 2-option UI display value (`'zh' | 'en'`), where non-zh falls back to `'en'` (`U07`).
  const isZh = localeState.active.trim().toLowerCase().startsWith('zh')
  const localeDisplayValue: 'zh' | 'en' = isZh ? 'zh' : 'en'

  const handleCityKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event, cityComposingRef)) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (matchedCities.length === 0) return
      if (!cityOpen) {
        setCityPortalTheme(resolveActiveTheme(cityWrapRef.current))
        const measured = computeComboboxMenuCoords(
          cityInputRef.current ?? cityWrapRef.current,
          cityMenuRef.current,
        )
        if (measured) setCityMenuCoords(measured)
        setCityOpen(true)
        setActiveCityIndex(0)
      } else {
        setActiveCityIndex(prev => (prev < 0 || prev >= matchedCities.length - 1 ? 0 : prev + 1))
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (matchedCities.length === 0) return
      if (!cityOpen) {
        setCityPortalTheme(resolveActiveTheme(cityWrapRef.current))
        const measured = computeComboboxMenuCoords(
          cityInputRef.current ?? cityWrapRef.current,
          cityMenuRef.current,
        )
        if (measured) setCityMenuCoords(measured)
        setCityOpen(true)
        setActiveCityIndex(matchedCities.length - 1)
      } else {
        setActiveCityIndex(prev => (prev <= 0 ? matchedCities.length - 1 : prev - 1))
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (cityOpen && safeActiveCityIndex >= 0 && matchedCities[safeActiveCityIndex]) {
        const pickedCity = matchedCities[safeActiveCityIndex]!
        handlePickCityOption(isZh ? pickedCity.zh : pickedCity.en)
        event.currentTarget.blur()
        return
      }
      skipCityBlurRef.current = true
      cityFocusedRef.current = false
      cityPendingBlurCommitRef.current = false
      setActiveCityIndex(-1)
      setCityOpen(false)
      if (cityDirtyRef.current || 'city' in weatherFieldErrorsRef.current) {
        void commitCity(cityDraftRef.current)
      }
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      revertCityAndClose()
    }
  }

  const handleTogglePointerDown = (event: SyntheticEvent<HTMLSpanElement>): void => {
    const buttonNum = (event as unknown as { readonly button?: number }).button
    if (typeof buttonNum === 'number' && buttonNum !== 0) return
    if (toggleSaving) return
    clearToggleFallbackTimer()
    clearTogglePointerListeners()
    pendingTogglePointerRef.current = true
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const flushIfStillPending = (): void => {
        if (!pendingTogglePointerRef.current) return
        pendingTogglePointerRef.current = false
        if (!cityFocusedRef.current && mountedRef.current) {
          if (cityComposingRef.current) {
            cityPendingBlurCommitRef.current = true
            return
          }
          if (!cityDirtyRef.current && !('city' in weatherFieldErrorsRef.current)) {
            return
          }
          void commitCityRef.current(cityDraftRef.current)
        }
      }
      const onPointerCancel = (): void => {
        clearTogglePointerListeners()
        clearToggleFallbackTimer()
        flushIfStillPending()
      }
      const onMouseUp = (): void => {
        clearTogglePointerListeners()
        if (!pendingTogglePointerRef.current) return
        // Schedule macrotask after `click` in the same gesture; if user dragged off toggle and no click arrives, flush blur commit.
        clearToggleFallbackTimer()
        toggleFallbackTimerRef.current = setTimeout(() => {
          toggleFallbackTimerRef.current = null
          flushIfStillPending()
        }, 0)
      }
      window.addEventListener('pointercancel', onPointerCancel, true)
      window.addEventListener('mouseup', onMouseUp, true)
      cleanupTogglePointerListenersRef.current = () => {
        window.removeEventListener('pointercancel', onPointerCancel, true)
        window.removeEventListener('mouseup', onMouseUp, true)
      }
    }
  }

  const handleChangeWeatherProvider = async (
    nextProvider: RealWeatherProviderId,
  ): Promise<void> => {
    if (nextProvider === currentProvider) return
    const { targetSeq, savedSeq } = beginWeatherAction('provider')
    setProviderSaving(true)
    try {
      // Only update `provider`; never flip `enabled: true` implicitly when sync is off.
      const result = await weatherClient.configure({ provider: nextProvider })
      clearFailedEnabledIfConfirmed(result)
      finishWeatherSuccess('provider', targetSeq, savedSeq, true)
    } catch (err) {
      finishWeatherError('provider', targetSeq, err)
    } finally {
      if (mountedRef.current && weatherTargetSeqRef.current.provider === targetSeq) {
        setProviderSaving(false)
      }
    }
  }

  const handleRefreshWeather = async (): Promise<void> => {
    const { targetSeq, savedSeq } = beginWeatherAction('refresh')
    setRefreshingWeather(true)
    try {
      await weatherClient.refresh()
      finishWeatherSuccess('refresh', targetSeq, savedSeq, false)
    } catch (err) {
      finishWeatherError('refresh', targetSeq, err)
    } finally {
      if (mountedRef.current && weatherTargetSeqRef.current.refresh === targetSeq) {
        setRefreshingWeather(false)
      }
    }
  }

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
              onClick={() => {
                if (appearance.themeId === theme.id) return
                adapter.appearance.appearanceStore.setThemeId(theme.id)
                notifySyncSaved()
              }}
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

  const weatherActionErrors = Array.from(new Set(Object.values(weatherFieldErrors)))
  const weatherActionError = weatherActionErrors.length > 0 ? weatherActionErrors.join(' · ') : null
  const syncErrorMessage =
    weatherActionError ??
    weatherState.error ??
    (syncEnabled ? weatherState.serverState?.lastFetchError : null) ??
    null

  const weatherWarnKey =
    syncEnabled && !syncErrorMessage
      ? !hasConfiguredCity
        ? 'home.env.realWeather.noCity'
        : !envState.realWeatherEvaluation.available &&
            envState.realWeatherEvaluation.reason !== 'service-error'
          ? envState.realWeatherEvaluation.reasonKey
          : null
      : null

  const canPortalCityMenu = typeof document !== 'undefined' && Boolean(document.body)
  const resolvedCityTheme = cityOpen
    ? resolveActiveTheme(cityWrapRef.current) || cityPortalTheme
    : cityPortalTheme
  const cityMenuStyle = useMemo<CSSProperties | undefined>(
    () => buildPortaledMenuStyle(cityMenuCoords, canPortalCityMenu),
    [canPortalCityMenu, cityMenuCoords],
  )

  const cityMenuNode =
    cityOpen && matchedCities.length > 0 ? (
      <div
        ref={cityMenuRef}
        id={cityListboxId}
        className={
          canPortalCityMenu ? `${css.comboboxMenu} ${css.comboboxMenuPortaled}` : css.comboboxMenu
        }
        role="listbox"
        aria-labelledby={cityInputId}
        data-apsis-theme={resolvedCityTheme}
        data-apsis-combobox-menu="reference-city-menu"
        data-apsis-combobox-placement={cityMenuCoords?.placement}
        data-apsis-popover="true"
        style={cityMenuStyle}
        onBlur={handleCityBlur}
        onKeyDown={e => {
          if (e.key === 'Escape' && !isImeComposing(e, cityComposingRef)) {
            e.preventDefault()
            e.stopPropagation()
            revertCityAndClose()
          }
        }}
      >
        <div className={css.comboboxList} data-apsis-combobox-list="true">
          {matchedCities.map((city, index) => {
            const display = isZh ? `${city.zh} · ${city.en}` : `${city.en} · ${city.zh}`
            const selected = cityDraft.trim() === city.zh || cityDraft.trim() === city.en
            const isHighlighted = safeActiveCityIndex === index
            const optionId = `${cityListboxId}-option-${city.id}`
            return (
              <button
                key={city.id}
                id={optionId}
                type="button"
                role="option"
                aria-selected={safeActiveCityIndex >= 0 ? isHighlighted : selected}
                data-active={isHighlighted ? 'true' : undefined}
                className={`${css.comboboxOption} ${selected ? css.comboboxOptionActive : ''} ${isHighlighted ? css.comboboxOptionHighlighted : ''}`}
                onMouseEnter={() => setActiveCityIndex(index)}
                onMouseDown={e => e.preventDefault()}
                onClick={() => {
                  handlePickCityOption(isZh ? city.zh : city.en)
                }}
              >
                <span>{display}</span>
                <span className={css.comboboxOptionMeta}>{city.region}</span>
              </button>
            )
          })}
        </div>
      </div>
    ) : null

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="appearance">
      <SettingsSectionHeader
        title={t('settings.appearance.title')}
        subtitle={t('settings.appearance.subtitle')}
      />

      {/* 1. Themes (6 Soft + 4 Deep) */}
      <SettingsCard title={t('settings.appearance.themes.title')}>
        <div className={css.themeGroups}>
          {renderThemeGroup(t('settings.appearance.themes.group.soft'), softThemes, 'soft')}
          {renderThemeGroup(t('settings.appearance.themes.group.deep'), deepThemes, 'deep')}
        </div>
      </SettingsCard>

      {/* 2. Interface (Language & Motion) */}
      <SettingsCard title={t('settings.appearance.general.title')} data-testid="settings-appearance-interface">
        <SettingsRow
          label={t('settings.appearance.locale.label')}
          control={
            <SettingsSegment<'zh' | 'en'>
              value={localeDisplayValue}
              ariaLabel={t('settings.appearance.locale.label')}
              options={[
                { value: 'zh', label: t('settings.appearance.locale.zh') },
                { value: 'en', label: t('settings.appearance.locale.en') },
              ]}
              onChange={next => {
                // Always forward explicit selection to the host locale service even when it
                // matches the displayed fallback value (e.g. third-language `'ja'` or
                // auto-detected provisional `'en'`) so the user's choice is persisted (`U07`).
                adapter.appearance.setLocale(next)
                notifySyncSaved()
              }}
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
              onChange={level => {
                if (level === motionState.preferred) return
                adapter.appearance.setMotionLevel(level)
                notifySyncSaved()
              }}
            />
          }
        />
      </SettingsCard>

      {/* 3. Typography (Curated + System + window.queryLocalFonts + Sliders + Live Preview) */}
      <SettingsCard
        title={t('settings.appearance.typography.title')}
        data-testid="settings-appearance-typography"
        actions={
          <>
            <SettingsButton
              variant="default"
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
            <SettingsButton
              variant="default"
              size="sm"
              disabled={isDefaultTypography}
              data-testid="typography-reset-default"
              onClick={handleResetTypography}
            >
              {t('settings.common.reset')}
            </SettingsButton>
          </>
        }
      >
        {localFontsHint && (
          <p className={css.fontHint} data-testid="local-fonts-hint">
            {localFontsHint}
          </p>
        )}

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
                  inputRef={customSansInputRef}
                  value={customSansDraft}
                  placeholder={t('settings.appearance.typography.customSansPlaceholder')}
                  data-testid="custom-sans-font-input"
                  onFocus={() => {
                    skipSansBlurRef.current = false
                    sansPendingBlurCommitRef.current = false
                  }}
                  onChange={e => {
                    skipSansBlurRef.current = false
                    updateCustomSansDraft(e.target.value)
                  }}
                  onKeyDown={e => {
                    if (isImeComposing(e, sansComposingRef)) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      skipSansBlurRef.current = true
                      sansPendingBlurCommitRef.current = false
                      commitCustomSans(customSansDraftRef.current)
                      e.currentTarget.blur()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      skipSansBlurRef.current = true
                      sansPendingBlurCommitRef.current = false
                      updateCustomSansDraft(typography.customSansFamily)
                      e.currentTarget.blur()
                    }
                  }}
                  onBlur={() => {
                    if (skipSansBlurRef.current) {
                      skipSansBlurRef.current = false
                      return
                    }
                    if (sansComposingRef.current) {
                      sansPendingBlurCommitRef.current = true
                      return
                    }
                    commitCustomSans(customSansDraftRef.current)
                  }}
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
                  inputRef={customMonoInputRef}
                  mono
                  value={customMonoDraft}
                  placeholder={t('settings.appearance.typography.customMonoPlaceholder')}
                  data-testid="custom-mono-font-input"
                  onFocus={() => {
                    skipMonoBlurRef.current = false
                    monoPendingBlurCommitRef.current = false
                  }}
                  onChange={e => {
                    skipMonoBlurRef.current = false
                    updateCustomMonoDraft(e.target.value)
                  }}
                  onKeyDown={e => {
                    if (isImeComposing(e, monoComposingRef)) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      skipMonoBlurRef.current = true
                      monoPendingBlurCommitRef.current = false
                      commitCustomMono(customMonoDraftRef.current)
                      e.currentTarget.blur()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      skipMonoBlurRef.current = true
                      monoPendingBlurCommitRef.current = false
                      updateCustomMonoDraft(typography.customMonoFamily)
                      e.currentTarget.blur()
                    }
                  }}
                  onBlur={() => {
                    if (skipMonoBlurRef.current) {
                      skipMonoBlurRef.current = false
                      return
                    }
                    if (monoComposingRef.current) {
                      monoPendingBlurCommitRef.current = true
                      return
                    }
                    commitCustomMono(customMonoDraftRef.current)
                  }}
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
              data-testid="typography-body-size-slider"
              value={bodySizeDraft}
              committedValue={typography.bodyFontSize}
              min={BODY_FONT_SIZE_MIN}
              max={BODY_FONT_SIZE_MAX}
              step={1}
              displayValue={t('settings.appearance.typography.sizeValue', {
                size: bodySizeDraft,
              })}
              onChange={setBodySizeDraft}
              onCommit={commitBodyFontSize}
            />
          }
        />

        <SettingsRow
          label={t('settings.appearance.typography.codeSize')}
          htmlFor={codeSizeId}
          control={
            <SettingsSlider
              id={codeSizeId}
              data-testid="typography-code-size-slider"
              value={codeSizeDraft}
              committedValue={typography.codeFontSize}
              min={CODE_FONT_SIZE_MIN}
              max={CODE_FONT_SIZE_MAX}
              step={1}
              displayValue={t('settings.appearance.typography.sizeValue', {
                size: codeSizeDraft,
              })}
              onChange={setCodeSizeDraft}
              onCommit={commitCodeFontSize}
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
              fontSize: `${bodySizeDraft}px`,
            }}
          >
            {t('settings.appearance.typography.previewProse')}
          </p>
          <pre
            className={css.fontPreviewCode}
            style={{
              fontFamily: appearance.resolvedMonoStack,
              fontSize: `${codeSizeDraft}px`,
            }}
          >
            <code>{t('settings.appearance.typography.previewCode')}</code>
          </pre>
        </div>
      </SettingsCard>

      {/* 4. Live Weather (Settings-only reference city & provider; home window visuals live on Home) */}
      <SettingsCard
        title={t('settings.appearance.weather.title')}
        description={t('settings.appearance.weather.windowHint')}
        data-testid="reference-city-console"
      >
        <SettingsRow
          label={t('settings.appearance.weather.enable')}
          control={
            <span
              onPointerDownCapture={handleTogglePointerDown}
              onMouseDownCapture={handleTogglePointerDown}
            >
              <SettingsToggle
                checked={syncEnabled}
                disabled={toggleSaving}
                ariaLabel={t('settings.appearance.weather.enable')}
                data-testid="live-weather-sync-toggle"
                onChange={next => {
                  void handleToggleRealWeatherSync(next)
                }}
              />
            </span>
          }
        />

        <SettingsRow
          label={t('settings.appearance.weather.cityLabel')}
          helpTip={t('settings.appearance.weather.cityHint')}
          helpTipTestId="settings-weather-city-help"
          htmlFor={cityInputId}
          stacked
          control={
            <div className={css.comboboxWrap} ref={cityWrapRef} onBlur={handleCityBlur}>
              <SettingsInput
                inputRef={cityInputRef}
                id={cityInputId}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={cityOpen && matchedCities.length > 0}
                aria-controls={cityOpen && matchedCities.length > 0 ? cityListboxId : undefined}
                aria-activedescendant={activeCityOptionId}
                value={cityDraft}
                maxLength={MAX_WEATHER_CITY_LENGTH}
                placeholder={t('settings.appearance.weather.cityPlaceholder')}
                data-testid="reference-city-input"
                onFocus={() => {
                  cityFocusedRef.current = true
                  skipCityBlurRef.current = false
                  cityPendingBlurCommitRef.current = false
                  setCityPortalTheme(resolveActiveTheme(cityWrapRef.current))
                  const measured = computeComboboxMenuCoords(
                    cityInputRef.current ?? cityWrapRef.current,
                    cityMenuRef.current,
                  )
                  if (measured) setCityMenuCoords(measured)
                  setActiveCityIndex(-1)
                  setCityOpen(true)
                }}
                onChange={e => {
                  skipCityBlurRef.current = false
                  setActiveCityIndex(-1)
                  updateCityDraft(e.target.value, true)
                  setCityOpen(true)
                }}
                onKeyDown={handleCityKeyDown}
              />

              {cityMenuNode &&
                (canPortalCityMenu ? createPortal(cityMenuNode, document.body) : cityMenuNode)}
            </div>
          }
        />

        <SettingsRow
          label={t('settings.appearance.weather.providerLabel')}
          htmlFor={weatherProviderId}
          control={
            <div className={css.weatherProviderControl}>
              <SettingsSelect
                id={weatherProviderId}
                className={css.weatherProviderSelect}
                value={currentProvider}
                disabled={providerSaving}
                aria-label={t('settings.appearance.weather.providerLabel')}
                data-testid="live-weather-provider-select"
                onChange={e => {
                  void handleChangeWeatherProvider(e.target.value as RealWeatherProviderId)
                }}
              >
                <option value="met-norway">
                  {t('settings.appearance.weather.provider.metNorway')}
                </option>
                <option value="open-meteo">
                  {t('settings.appearance.weather.provider.openMeteo')}
                </option>
              </SettingsSelect>
              <SettingsButton
                variant="default"
                size="sm"
                data-testid="live-weather-refresh-btn"
                disabled={
                  refreshingWeather ||
                  weatherState.refreshing ||
                  !syncEnabled ||
                  !hasConfiguredCity
                }
                onClick={() => {
                  void handleRefreshWeather()
                }}
              >
                {refreshingWeather || weatherState.refreshing
                  ? t('settings.appearance.weather.refreshing')
                  : t('settings.appearance.weather.refreshNow')}
              </SettingsButton>
            </div>
          }
        />

        {weatherWarnKey && (
          <SettingsBanner tone="warn" data-testid="live-weather-warn-banner">
            {t(weatherWarnKey)}
          </SettingsBanner>
        )}

        {syncErrorMessage && (
          <SettingsBanner tone="danger" data-testid="live-weather-error-banner">
            {t('settings.appearance.weather.statusError', {
              message: syncErrorMessage,
            })}
          </SettingsBanner>
        )}

        <div className={css.weatherStatusRow}>
          <span>
            {syncEnabled && weatherState.serverState?.resolvedCityName
              ? t('settings.appearance.weather.statusOk', {
                  city: weatherState.serverState.resolvedCityName,
                  weather: activeWeatherKindLabel,
                })
              : t('settings.appearance.weather.statusIdle')}
            {syncEnabled && weatherState.serverState?.feed.updatedAtMs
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
      </SettingsCard>
    </div>
  )
}
