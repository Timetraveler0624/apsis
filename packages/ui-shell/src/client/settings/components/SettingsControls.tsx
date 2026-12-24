import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type SyntheticEvent,
} from 'react'
import type { HostObservable } from '../../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../../i18n.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import type { ApsisSettingsAdapter } from '../types.js'
import css from './SettingsControls.module.css'

export { css as settingsControlsCss }

// ---------------------------------------------------------------------------
// Shared section prop contract, observable helpers & transient saved notice
// ---------------------------------------------------------------------------

export interface SettingsSectionProps {
  readonly adapter: ApsisSettingsAdapter
  readonly t?: ShellTranslate
  readonly onSaved?: (label?: string) => void
  readonly onClearSaved?: () => void
}

export const DEFAULT_SAVED_NOTICE_DURATION_MS = 1800

export interface TransientSavedNoticeHandle {
  readonly visible: boolean
  readonly label: string | null
  readonly seq: number
  readonly notifySaved: (label?: string) => void
  readonly clear: () => void
}

export function useTransientSavedNotice(options?: {
  readonly durationMs?: number
  readonly resetKey?: string
}): TransientSavedNoticeHandle {
  const durationMs = options?.durationMs ?? DEFAULT_SAVED_NOTICE_DURATION_MS
  const resetKey = options?.resetKey
  const [state, setState] = useState<{
    readonly visible: boolean
    readonly label: string | null
    readonly seq: number
  }>({ visible: false, label: null, seq: 0 })
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const prevResetKeyRef = useRef<string | undefined>(resetKey)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const clear = useCallback(() => {
    clearTimer()
    if (!mountedRef.current) return
    setState(prev => (prev.visible || prev.label !== null ? { ...prev, visible: false, label: null } : prev))
  }, [clearTimer])

  const notifySaved = useCallback(
    (label?: string) => {
      clearTimer()
      if (!mountedRef.current) return
      const normalized = typeof label === 'string' && label.trim().length > 0 ? label.trim() : null
      setState(prev => ({ visible: true, label: normalized, seq: prev.seq + 1 }))
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (!mountedRef.current) return
        setState(prev => (prev.visible ? { ...prev, visible: false } : prev))
      }, durationMs)
    },
    [clearTimer, durationMs],
  )

  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey
      clear()
    }
  }, [resetKey, clear])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimer()
    }
  }, [clearTimer])

  return {
    visible: state.visible,
    label: state.label,
    seq: state.seq,
    notifySaved,
    clear,
  }
}

export function useSettingsObservable<T>(observable: HostObservable<T>): T {
  return useSyncExternalStore(
    observable.subscribe,
    observable.getSnapshot,
    observable.getSnapshot,
  )
}

export function useSettingsTranslator(
  adapter: ApsisSettingsAdapter,
  explicitT?: ShellTranslate,
): ShellTranslate {
  const localeState = useSettingsObservable(adapter.appearance.locale)
  const lang: 'zh' | 'en' = localeState.active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const fallbackT = useMemo(() => createShellTranslator(lang), [lang])
  return explicitT ?? fallbackT
}

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

// ---------------------------------------------------------------------------
// Section header & calm card containers
// ---------------------------------------------------------------------------

export interface SettingsSectionHeaderProps {
  readonly title: string
  readonly subtitle?: string
  readonly actions?: ReactNode
}

export function SettingsSectionHeader({
  title,
  subtitle,
  actions,
}: SettingsSectionHeaderProps): ReactNode {
  return (
    <header className={css.sectionHeader}>
      <div className={css.sectionHeaderText}>
        <h2 className={css.sectionTitle}>{title}</h2>
        {subtitle && <p className={css.sectionSubtitle}>{subtitle}</p>}
      </div>
      {actions && <div className={css.sectionActions}>{actions}</div>}
    </header>
  )
}

export interface SettingsCardProps {
  readonly title?: string
  readonly description?: string
  readonly actions?: ReactNode
  readonly children?: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsCard({
  title,
  description,
  actions,
  children,
  className,
  'data-testid': testId,
}: SettingsCardProps): ReactNode {
  return (
    <section className={cx(css.card, className)} data-testid={testId}>
      {(title || description || actions) && (
        <div className={css.cardHeader}>
          <div className={css.cardHeaderText}>
            {title && <h3 className={css.cardTitle}>{title}</h3>}
            {description && <p className={css.cardDescription}>{description}</p>}
          </div>
          {actions && <div className={css.sectionActions}>{actions}</div>}
        </div>
      )}
      {children != null && <div className={css.cardBody}>{children}</div>}
    </section>
  )
}

export interface SettingsRowProps {
  readonly label: ReactNode
  readonly labelId?: string
  readonly helpTip?: string
  readonly helpTipTestId?: string
  readonly description?: string
  readonly htmlFor?: string
  readonly control: ReactNode
  readonly stacked?: boolean
  readonly muted?: boolean
  readonly divided?: boolean
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsRow({
  label,
  labelId,
  helpTip,
  helpTipTestId,
  description,
  htmlFor,
  control,
  stacked = false,
  muted = false,
  divided = false,
  className,
  'data-testid': testId,
}: SettingsRowProps): ReactNode {
  return (
    <div
      data-testid={testId}
      className={cx(
        css.row,
        stacked && css.rowStacked,
        muted && css.rowMuted,
        divided && css.rowDivided,
        className,
      )}
    >
      <div className={css.rowMeta}>
        <div className={css.rowLabelLine}>
          {htmlFor ? (
            <label id={labelId} className={css.rowLabel} htmlFor={htmlFor}>
              {label}
            </label>
          ) : (
            <span id={labelId} className={css.rowLabel}>
              {label}
            </span>
          )}
          {helpTip && <FieldHelpTip text={helpTip} data-testid={helpTipTestId} />}
        </div>
        {description && <span className={css.rowDesc}>{description}</span>}
      </div>
      <div className={css.rowControl}>{control}</div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Interactive controls
// ---------------------------------------------------------------------------

export interface SettingsToggleProps {
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly disabled?: boolean
  readonly id?: string
  readonly ariaLabel?: string
  readonly ariaLabelledBy?: string
  readonly 'data-testid'?: string
}

export function SettingsToggle({
  checked,
  onChange,
  disabled = false,
  id,
  ariaLabel,
  ariaLabelledBy,
  'data-testid': testId,
}: SettingsToggleProps): ReactNode {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      disabled={disabled}
      className={css.switchBtn}
      data-testid={testId}
      onClick={() => onChange(!checked)}
    >
      <span className={css.switchThumb} aria-hidden="true" />
    </button>
  )
}

export interface SettingsSegmentOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly disabled?: boolean
  readonly title?: string
}

export interface SettingsSegmentProps<T extends string> {
  readonly value: T
  readonly options: readonly SettingsSegmentOption<T>[]
  readonly onChange: (value: T) => void
  readonly disabled?: boolean
  readonly ariaLabel?: string
  readonly compact?: boolean
  readonly 'data-testid'?: string
}

export function SettingsSegment<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  ariaLabel,
  compact = false,
  'data-testid': testId,
}: SettingsSegmentProps<T>): ReactNode {
  return (
    <div
      className={css.segmentGroup}
      role="radiogroup"
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {options.map(opt => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={opt.title}
            disabled={disabled || opt.disabled}
            data-segment-value={opt.value}
            className={cx(
              css.segmentBtn,
              compact && css.segmentBtnCompact,
              active && css.segmentBtnActive,
            )}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export interface SettingsButtonProps {
  readonly variant?: 'default' | 'primary' | 'ghost' | 'danger'
  readonly size?: 'sm' | 'md'
  readonly disabled?: boolean
  readonly type?: 'button' | 'submit'
  readonly onClick?: () => void
  readonly onMouseDown?: () => void
  readonly skipSliderBlurCommit?: boolean
  readonly title?: string
  readonly ariaLabel?: string
  readonly ariaExpanded?: boolean
  readonly ariaControls?: string
  readonly buttonRef?: Ref<HTMLButtonElement>
  readonly children: ReactNode
  readonly className?: string
  readonly [attribute: `data-${string}`]: string | undefined
}

export function SettingsButton({
  variant = 'default',
  size = 'md',
  disabled = false,
  type = 'button',
  onClick,
  onMouseDown,
  skipSliderBlurCommit = false,
  title,
  ariaLabel,
  ariaExpanded,
  ariaControls,
  buttonRef,
  children,
  className,
  ...dataAttributes
}: SettingsButtonProps): ReactNode {
  return (
    <button
      {...dataAttributes}
      ref={buttonRef}
      type={type}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      data-apsis-slider-skip-blur={skipSliderBlurCommit ? 'true' : undefined}
      className={cx(
        css.button,
        size === 'sm' && css.buttonSm,
        variant === 'primary' && css.buttonPrimary,
        variant === 'ghost' && css.buttonGhost,
        variant === 'danger' && css.buttonDanger,
        className,
      )}
      onClick={onClick}
      onMouseDown={onMouseDown}
    >
      {children}
    </button>
  )
}

export interface SettingsInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'className'> {
  readonly mono?: boolean
  readonly inputRef?: Ref<HTMLInputElement>
  readonly className?: string
}

export function SettingsInput({
  mono = false,
  inputRef,
  className,
  ...rest
}: SettingsInputProps): ReactNode {
  return <input ref={inputRef} className={cx(css.input, mono && css.inputMono, className)} {...rest} />
}

export interface SettingsCheckboxProps {
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly label?: ReactNode
  readonly description?: string
  readonly disabled?: boolean
  readonly id?: string
  readonly ariaLabel?: string
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsCheckbox({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  id,
  ariaLabel,
  className,
  'data-testid': testId,
}: SettingsCheckboxProps): ReactNode {
  return (
    <label
      htmlFor={id}
      className={cx(
        css.checkboxRow,
        Boolean(description) && css.checkboxRowWithDesc,
        disabled && css.checkboxRowDisabled,
        className,
      )}
      data-apsis-checkbox=""
    >
      <span className={css.checkboxControl}>
        <input
          id={id}
          type="checkbox"
          className={css.checkboxNative}
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel}
          data-testid={testId}
          onChange={event => onChange(event.target.checked)}
        />
        <span className={css.checkboxBox} aria-hidden="true">
          <svg
            className={css.checkboxCheck}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3.25 8.4L6.5 11.6L12.75 4.8" />
          </svg>
        </span>
      </span>
      {(label !== undefined || description) && (
        <span className={css.checkboxText}>
          {label !== undefined && <span className={css.checkboxLabel}>{label}</span>}
          {description && <span className={css.checkboxDesc}>{description}</span>}
        </span>
      )}
    </label>
  )
}

export interface SettingsSelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className'> {
  readonly mono?: boolean
  readonly className?: string
}

export function SettingsSelect({
  mono = false,
  className,
  children,
  ...rest
}: SettingsSelectProps): ReactNode {
  return (
    <span className={cx(css.selectWrap, className)} data-apsis-select-wrap="">
      <select className={cx(css.select, mono && css.inputMono)} {...rest}>
        {children}
      </select>
      <svg
        className={css.selectChevron}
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
    </span>
  )
}

export interface SettingsSliderProps {
  readonly value: number
  readonly committedValue?: number
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly onChange: (value: number) => void
  readonly onCommit?: (value: number) => void
  readonly onRawDraftDirtyChange?: (dirty: boolean) => void
  readonly commitDebounceMs?: number
  readonly displayValue?: string
  readonly compact?: boolean
  readonly showNumberInput?: boolean
  readonly numberSuffix?: string
  readonly numberInputAriaLabel?: string
  readonly numberInputTestId?: string
  readonly trailing?: ReactNode
  readonly disabled?: boolean
  readonly id?: string
  readonly ariaLabel?: string
  readonly className?: string
  readonly 'data-testid'?: string
}

function clampSliderStep(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, raw))
  if (!Number.isFinite(step) || step <= 0) return clamped
  const steps = Math.round((clamped - min) / step)
  const snapped = min + steps * step
  const decimals = String(step).includes('.') ? String(step).split('.')[1]!.length : 0
  const fixed = decimals > 0 ? Number(snapped.toFixed(decimals)) : Math.round(snapped)
  return Math.min(max, Math.max(min, fixed))
}

export function SettingsSlider({
  value,
  committedValue,
  min,
  max,
  step = 1,
  onChange,
  onCommit,
  onRawDraftDirtyChange,
  commitDebounceMs = 0,
  displayValue,
  compact = false,
  showNumberInput = false,
  numberSuffix,
  numberInputAriaLabel,
  numberInputTestId,
  trailing,
  disabled = false,
  id,
  ariaLabel,
  className,
  'data-testid': testId,
}: SettingsSliderProps): ReactNode {
  const hasCommittedValueProp = committedValue !== undefined
  const authoritativeValue = hasCommittedValueProp ? committedValue : value
  const [numberDraft, setNumberDraft] = useState(() => String(value))
  const lastCommittedRef = useRef<number>(authoritativeValue)
  const pendingDraftRef = useRef<number | null>(null)
  const skipNextBlurActionRef = useRef<'none' | 'ignore' | 'revert'>('none')
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit
  const onRawDraftDirtyChangeRef = useRef(onRawDraftDirtyChange)
  onRawDraftDirtyChangeRef.current = onRawDraftDirtyChange

  const clearPendingCommit = useCallback(() => {
    if (commitTimerRef.current !== null) {
      clearTimeout(commitTimerRef.current)
      commitTimerRef.current = null
    }
  }, [])

  useEffect(() => clearPendingCommit, [clearPendingCommit])

  useEffect(() => {
    if (!hasCommittedValueProp) return
    clearPendingCommit()
    pendingDraftRef.current = null
    skipNextBlurActionRef.current = 'none'
    lastCommittedRef.current = committedValue
    setNumberDraft(String(committedValue))
  }, [hasCommittedValueProp, committedValue, clearPendingCommit])

  useEffect(() => {
    if (pendingDraftRef.current === value) return
    clearPendingCommit()
    pendingDraftRef.current = null
    skipNextBlurActionRef.current = 'none'
    lastCommittedRef.current = hasCommittedValueProp ? committedValue : value
    setNumberDraft(String(value))
  }, [value, hasCommittedValueProp, committedValue, clearPendingCommit])

  const rawDraftDirty = showNumberInput && numberDraft.trim() !== String(authoritativeValue)
  useEffect(() => {
    onRawDraftDirtyChangeRef.current?.(rawDraftDirty)
  }, [rawDraftDirty])

  const emitCommit = useCallback(
    (nextVal: number, immediate = false): void => {
      const commitFn = onCommitRef.current
      if (!commitFn) return
      const clamped = clampSliderStep(nextVal, min, max, step)
      clearPendingCommit()
      const flush = (): void => {
        commitTimerRef.current = null
        if (clamped === lastCommittedRef.current) return
        lastCommittedRef.current = clamped
        pendingDraftRef.current = null
        onCommitRef.current?.(clamped)
      }
      if (!immediate && commitDebounceMs > 0) {
        commitTimerRef.current = setTimeout(flush, commitDebounceMs)
      } else {
        flush()
      }
    },
    [min, max, step, commitDebounceMs, clearPendingCommit],
  )

  const revertDraftToLastCommitted = useCallback((): void => {
    clearPendingCommit()
    const reverted = lastCommittedRef.current
    const prevPending = pendingDraftRef.current
    pendingDraftRef.current = null
    setNumberDraft(String(reverted))
    if (reverted !== value || (prevPending !== null && prevPending !== reverted)) {
      onChange(reverted)
    }
  }, [clearPendingCommit, onChange, value])

  const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const parsed = Number(event.target.value)
    if (Number.isFinite(parsed)) {
      clearPendingCommit()
      const clamped = clampSliderStep(parsed, min, max, step)
      pendingDraftRef.current = clamped
      setNumberDraft(String(clamped))
      onChange(clamped)
    }
  }

  const handleRangeCommit = onCommit
    ? (event: SyntheticEvent<HTMLInputElement>): void => {
        const parsed = Number(event.currentTarget.value)
        if (Number.isFinite(parsed)) {
          emitCommit(parsed, false)
        }
      }
    : undefined

  const handleNumberInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    clearPendingCommit()
    skipNextBlurActionRef.current = 'none'
    const raw = event.target.value
    setNumberDraft(raw)
    const trimmed = raw.trim()
    if (!trimmed) return
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
      const snapped = clampSliderStep(parsed, min, max, step)
      pendingDraftRef.current = snapped
      onChange(snapped)
    }
  }

  const commitNumberDraft = (): void => {
    const trimmed = numberDraft.trim()
    if (!trimmed) {
      revertDraftToLastCommitted()
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      revertDraftToLastCommitted()
      return
    }
    const clamped = clampSliderStep(parsed, min, max, step)
    setNumberDraft(String(clamped))
    if (clamped !== value) {
      pendingDraftRef.current = clamped
      onChange(clamped)
    }
    emitCommit(clamped, true)
  }

  const handleNumberInputBlur = (): void => {
    const action = skipNextBlurActionRef.current
    skipNextBlurActionRef.current = 'none'
    if (action === 'ignore') return
    if (action === 'revert') {
      revertDraftToLastCommitted()
      return
    }
    commitNumberDraft()
  }

  const handleNumberInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
    if (nativeEv.isComposing || nativeEv.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commitNumberDraft()
      skipNextBlurActionRef.current = 'ignore'
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      revertDraftToLastCommitted()
      skipNextBlurActionRef.current = 'ignore'
      event.currentTarget.blur()
    }
  }

  const handleTrailingPointerDown = (event: SyntheticEvent<HTMLSpanElement>): void => {
    const buttonNum = (event as unknown as { readonly button?: number }).button
    if (typeof buttonNum === 'number' && buttonNum !== 0) return
    const target = event.target as HTMLElement | null
    const skipHost = target?.closest?.('[data-apsis-slider-skip-blur="true"]') as
      | (HTMLElement & { readonly disabled?: boolean })
      | null
    if (!skipHost) return
    const button = target?.closest?.('button') as HTMLButtonElement | null
    if (skipHost.disabled || button?.disabled) return
    clearPendingCommit()
    skipNextBlurActionRef.current = 'revert'
  }

  const handleTrailingPointerCancel = (): void => {
    if (skipNextBlurActionRef.current === 'revert') {
      skipNextBlurActionRef.current = 'none'
    }
  }

  return (
    <div
      className={cx(
        css.sliderWrap,
        (compact || showNumberInput || Boolean(trailing)) && css.sliderWrapCompact,
        className,
      )}
    >
      <input
        id={id}
        type="range"
        className={cx(css.slider, (compact || showNumberInput) && css.sliderCompact)}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
        onChange={handleChange}
        onPointerUp={handleRangeCommit}
        onMouseUp={handleRangeCommit}
        onTouchEnd={handleRangeCommit}
        onKeyUp={handleRangeCommit}
        onBlur={handleRangeCommit}
      />
      {showNumberInput ? (
        <span className={cx(css.sliderNumberBox, disabled && css.sliderNumberBoxDisabled)}>
          <input
            type="number"
            inputMode="numeric"
            className={css.sliderNumberInput}
            min={min}
            max={max}
            step={step}
            value={numberDraft}
            disabled={disabled}
            aria-label={numberInputAriaLabel ?? ariaLabel}
            data-testid={numberInputTestId}
            onFocus={() => {
              skipNextBlurActionRef.current = 'none'
            }}
            onChange={handleNumberInputChange}
            onBlur={handleNumberInputBlur}
            onKeyDown={handleNumberInputKeyDown}
          />
          {numberSuffix && (
            <span className={css.sliderNumberSuffix} aria-hidden="true">
              {numberSuffix}
            </span>
          )}
        </span>
      ) : (
        displayValue !== undefined && <span className={css.sliderValue}>{displayValue}</span>
      )}
      {trailing && (
        <span
          className={css.sliderTrailing}
          onPointerDownCapture={handleTrailingPointerDown}
          onMouseDownCapture={handleTrailingPointerDown}
          onPointerCancelCapture={handleTrailingPointerCancel}
        >
          {trailing}
        </span>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Status badges, banners, disclosure, progress bar, keycaps & empty states
// ---------------------------------------------------------------------------

export interface SettingsBadgeProps {
  readonly tone?: 'neutral' | 'success' | 'warn' | 'danger' | 'warm'
  readonly dot?: boolean
  readonly children: ReactNode
  readonly className?: string
  readonly title?: string
  readonly 'data-testid'?: string
  readonly [dataAttr: `data-${string}`]: string | number | boolean | undefined
}

export function SettingsBadge({
  tone = 'neutral',
  dot = false,
  children,
  className,
  title,
  'data-testid': testId,
  ...rest
}: SettingsBadgeProps): ReactNode {
  return (
    <span
      {...rest}
      title={title}
      data-testid={testId}
      className={cx(
        css.badge,
        tone === 'success' && css.badgeSuccess,
        tone === 'warn' && css.badgeWarn,
        tone === 'danger' && css.badgeDanger,
        tone === 'warm' && css.badgeWarm,
        className,
      )}
    >
      {dot && <span className={css.statusDot} aria-hidden="true" />}
      <span className={css.badgeLabel}>{children}</span>
    </span>
  )
}

export interface SettingsBannerProps {
  readonly tone?: 'info' | 'warn' | 'danger' | 'success'
  readonly children: ReactNode
  readonly action?: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsBanner({
  tone = 'info',
  children,
  action,
  className,
  'data-testid': testId,
}: SettingsBannerProps): ReactNode {
  return (
    <div
      role={tone === 'danger' || tone === 'warn' ? 'alert' : 'status'}
      data-testid={testId}
      className={cx(
        css.banner,
        tone === 'warn' && css.bannerWarn,
        tone === 'danger' && css.bannerDanger,
        tone === 'success' && css.bannerSuccess,
        className,
      )}
    >
      <div className={css.bannerBody}>{children}</div>
      {action && <div className={css.sectionActions}>{action}</div>}
    </div>
  )
}

export interface SettingsDisclosureProps {
  readonly label: string
  readonly defaultOpen?: boolean
  readonly open?: boolean
  readonly onToggle?: (nextOpen: boolean) => void
  readonly muted?: boolean
  readonly badge?: ReactNode
  readonly children: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsDisclosure({
  label,
  defaultOpen = false,
  open: controlledOpen,
  onToggle,
  muted,
  badge,
  children,
  className,
  'data-testid': testId,
}: SettingsDisclosureProps): ReactNode {
  const [internalOpen, setInternalOpen] = useState(defaultOpen)
  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen

  const handleToggle = (): void => {
    const next = !isOpen
    if (controlledOpen === undefined) {
      setInternalOpen(next)
    }
    onToggle?.(next)
  }

  return (
    <div
      className={cx(css.disclosure, muted && css.disclosureMuted, className)}
      data-apsis-disclosure={testId}
    >
      <button
        type="button"
        className={css.disclosureTrigger}
        aria-expanded={isOpen}
        data-testid={testId}
        onClick={handleToggle}
      >
        <span
          className={cx(css.disclosureChevron, isOpen && css.disclosureChevronOpen)}
          aria-hidden="true"
        >
          ▸
        </span>
        <span className={css.disclosureLabel}>{label}</span>
        {badge && <span className={css.disclosureBadge}>{badge}</span>}
      </button>
      {isOpen && <div className={css.disclosureBody}>{children}</div>}
    </div>
  )
}

export interface SettingsProgressBarProps {
  readonly ratio: number
  readonly tone?: 'normal' | 'warn' | 'danger'
  readonly label?: string
  readonly detail?: string
  readonly ariaLabel?: string
}

export function SettingsProgressBar({
  ratio,
  tone = 'normal',
  label,
  detail,
  ariaLabel,
}: SettingsProgressBarProps): ReactNode {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
  const pct = Math.round(clamped * 100)
  return (
    <div className={css.progressWrap}>
      {(label || detail) && (
        <div className={css.progressHeader}>
          <span>{label}</span>
          {detail && <span className={css.progressDetail}>{detail}</span>}
        </div>
      )}
      <div
        className={css.progressTrack}
        role="progressbar"
        aria-label={ariaLabel ?? label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div
          className={cx(
            css.progressFill,
            tone === 'warn' && css.progressFillWarn,
            tone === 'danger' && css.progressFillDanger,
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

export type SettingsKbdMode = 'auto' | 'combo' | 'or' | 'sequence'

export interface SettingsKbdProps {
  readonly keys: readonly string[]
  readonly mode?: SettingsKbdMode
  readonly emptyLabel?: string
  readonly ariaLabel?: string
  readonly className?: string
}

const ARROW_ALTERNATIVE_KEYS = new Set(['↑', '↓', '←', '→'])

function extractKbdParts(
  keys: readonly string[],
  explicitMode: SettingsKbdMode = 'auto',
): { readonly tokens: readonly string[]; readonly resolvedMode: 'combo' | 'or' | 'sequence' } {
  const nonEmpty: string[] = []
  for (const raw of keys) {
    const token = raw.trim()
    if (token) nonEmpty.push(token)
  }

  let sawPlusSep = false
  let sawSlashSep = false
  const tokens: string[] = []
  let expectingKey = true

  for (let i = 0; i < nonEmpty.length; i += 1) {
    const token = nonEmpty[i]!
    const hasNext = i < nonEmpty.length - 1
    if (token === '+' && !expectingKey && hasNext) {
      sawPlusSep = true
      expectingKey = true
      continue
    }
    if (
      token === '/' &&
      !expectingKey &&
      hasNext &&
      (explicitMode === 'or' || explicitMode === 'auto')
    ) {
      sawSlashSep = true
      expectingKey = true
      continue
    }
    tokens.push(token)
    expectingKey = false
  }

  if (explicitMode !== 'auto') {
    return { tokens, resolvedMode: explicitMode }
  }
  if (tokens.length <= 1) {
    return { tokens, resolvedMode: 'combo' }
  }
  if (sawSlashSep && !sawPlusSep) {
    return { tokens, resolvedMode: 'or' }
  }
  if (sawPlusSep) {
    return { tokens, resolvedMode: 'combo' }
  }
  if (tokens.every(tok => tok === tokens[0])) {
    return { tokens, resolvedMode: 'sequence' }
  }
  if (tokens.every(tok => ARROW_ALTERNATIVE_KEYS.has(tok))) {
    return { tokens, resolvedMode: 'or' }
  }
  return { tokens, resolvedMode: 'combo' }
}

export function SettingsKbd({
  keys,
  mode = 'auto',
  emptyLabel,
  ariaLabel,
  className,
}: SettingsKbdProps): ReactNode {
  const { tokens, resolvedMode } = extractKbdParts(keys, mode)
  if (tokens.length === 0) {
    return emptyLabel ? <span className={css.kbdEmpty}>{emptyLabel}</span> : null
  }
  const computedAriaLabel =
    ariaLabel ??
    (resolvedMode === 'or'
      ? tokens.join(' / ')
      : resolvedMode === 'sequence'
        ? tokens.join(' ')
        : tokens.join(' + '))

  return (
    <span
      className={cx(
        css.kbdGroup,
        resolvedMode === 'sequence' && css.kbdGroupSequence,
        className,
      )}
      aria-label={computedAriaLabel}
      data-apsis-kbd-group=""
      data-apsis-kbd-mode={resolvedMode}
    >
      {tokens.map((key, idx) => (
        <Fragment key={`${key}-${String(idx)}`}>
          {idx > 0 && resolvedMode === 'combo' && (
            <span className={css.kbdSep} aria-hidden="true" data-apsis-kbd-sep="+">
              +
            </span>
          )}
          {idx > 0 && resolvedMode === 'or' && (
            <span className={css.kbdSep} aria-hidden="true" data-apsis-kbd-sep="/">
              /
            </span>
          )}
          <kbd className={css.kbd}>{key}</kbd>
        </Fragment>
      ))}
    </span>
  )
}

export interface SettingsStatLabelProps {
  readonly label: ReactNode
  readonly value?: ReactNode
  readonly className?: string
  readonly title?: string
}

export function SettingsStatLabel({
  label,
  value,
  className,
  title,
}: SettingsStatLabelProps): ReactNode {
  return (
    <span className={cx(css.statLabel, className)} title={title}>
      <span>{label}</span>
      {value !== undefined && <span className={css.statValue}>{value}</span>}
    </span>
  )
}

export interface SettingsEmptyStateProps {
  readonly message: string
  readonly action?: ReactNode
  readonly className?: string
}

export function SettingsEmptyState({
  message,
  action,
  className,
}: SettingsEmptyStateProps): ReactNode {
  return (
    <div className={cx(css.emptyState, className)}>
      <span>{message}</span>
      {action && <div className={css.emptyStateAction}>{action}</div>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared full-page overlay close button & Escape-to-close hook
// ---------------------------------------------------------------------------

export interface ApsisPageCloseButtonProps {
  readonly label: string
  readonly onClose: () => void
  readonly className?: string
  readonly 'data-testid'?: string
}

export function ApsisPageCloseButton({
  label,
  onClose,
  className,
  'data-testid': testId,
}: ApsisPageCloseButtonProps): ReactNode {
  return (
    <button
      type="button"
      className={cx(css.pageCloseBtn, className)}
      title={label}
      aria-label={label}
      data-apsis-page-close=""
      data-testid={testId}
      onClick={onClose}
    >
      <svg
        className={css.pageCloseIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M4 4l8 8M12 4l-8 8" />
      </svg>
    </button>
  )
}

const PAGE_ESCAPE_BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"][aria-modal="true"], dialog[open], [role="alertdialog"], [role="menu"], [role="listbox"], [data-apsis-lounge-drawer="true"], [data-apsis-popover], [data-apsis-memory-drawer], [data-apsis-workshop-popover="open"], [data-apsis-help-tip-bubble="true"]'

const PAGE_ESCAPE_EXTERNAL_SURFACE_SELECTOR =
  '[data-dockkit-float], [data-apsis-slot="rightbar"]'

function isInsideExternalSurface(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const el = node as {
    readonly closest?: (selector: string) => unknown
    readonly hasAttribute?: (name: string) => boolean
    readonly getAttribute?: (name: string) => string | null
    readonly parentElement?: unknown
    readonly parentNode?: unknown
  }
  if (typeof el.closest === 'function') {
    try {
      return Boolean(el.closest(PAGE_ESCAPE_EXTERNAL_SURFACE_SELECTOR))
    } catch {
      // Fall through to ancestor walk in minimal DOM shims.
    }
  }
  let cur: unknown = node
  while (cur && typeof cur === 'object') {
    const candidate = cur as {
      readonly hasAttribute?: (name: string) => boolean
      readonly getAttribute?: (name: string) => string | null
      readonly parentElement?: unknown
      readonly parentNode?: unknown
    }
    if (
      candidate.hasAttribute?.('data-dockkit-float') ||
      (typeof candidate.getAttribute === 'function' &&
        candidate.getAttribute('data-dockkit-float') !== null)
    ) {
      return true
    }
    if (
      typeof candidate.getAttribute === 'function' &&
      candidate.getAttribute('data-apsis-slot') === 'rightbar'
    ) {
      return true
    }
    cur = candidate.parentElement ?? candidate.parentNode ?? null
  }
  return false
}

function isEditableOrInteractiveKeyTarget(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const el = node as {
    readonly tagName?: unknown
    readonly value?: unknown
    readonly isContentEditable?: unknown
    readonly getAttribute?: (name: string) => string | null
    readonly closest?: (selector: string) => unknown
  }
  if (typeof el.tagName === 'string') {
    const tag = el.tagName.toUpperCase()
    // A search field may opt into page dismissal once it has nothing left to clear.
    if (tag === 'INPUT' && el.value === '' && el.getAttribute?.('data-apsis-page-escape') === 'when-empty') {
      return false
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return true
    }
  }
  if (el.isContentEditable === true) {
    return true
  }
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable')
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') {
      return true
    }
    const role = el.getAttribute('role')
    if (role === 'combobox' || role === 'listbox') {
      return true
    }
  }
  if (typeof el.closest === 'function') {
    try {
      if (el.closest('[role="combobox"], [role="listbox"], [contenteditable="true"]')) {
        return true
      }
    } catch {
      // Ignore unsupported selectors in minimal DOM shims.
    }
  }
  return false
}

function hasBlockingPageOverlay(doc: Document | undefined): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false
  try {
    if (doc.querySelector(PAGE_ESCAPE_BLOCKING_OVERLAY_SELECTOR) !== null) {
      return true
    }
  } catch {
    // Ignore selector errors in minimal DOM shims.
  }
  // Guard against active hotkey recorders even if synthetic window events fire at AT_TARGET order.
  try {
    if (doc.querySelector('[data-testid="settings-desktop-hotkey-recorder"]') !== null) {
      return true
    }
    if (doc.querySelector('[data-testid^="settings-shortcut-recorder-"]') !== null) {
      return true
    }
  } catch {
    if (typeof doc.querySelectorAll === 'function') {
      const statusNodes = doc.querySelectorAll('[role="status"]')
      for (let i = 0; i < statusNodes.length; i += 1) {
        const tid = statusNodes[i]?.getAttribute?.('data-testid')
        if (tid && tid.startsWith('settings-shortcut-recorder-')) {
          return true
        }
      }
    }
  }
  return false
}

/**
 * Closes a full-page Apsis overlay on Escape. Inputs block dismissal unless they
 * opt in while empty. Editors, hotkey recorders and blocking overlays keep priority.
 */
export function usePageEscapeToClose(onClose?: () => void): void {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const enabled = typeof onClose === 'function'

  useEffect(() => {
    if (!enabled) return
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return
      }
      const doc = typeof document !== 'undefined' ? document : undefined
      if (
        isEditableOrInteractiveKeyTarget(event.target) ||
        isEditableOrInteractiveKeyTarget(doc?.activeElement) ||
        isInsideExternalSurface(event.target) ||
        isInsideExternalSurface(doc?.activeElement)
      ) {
        return
      }
      if (hasBlockingPageOverlay(doc)) {
        return
      }
      event.preventDefault()
      onCloseRef.current?.()
    }

    window.addEventListener('keydown', handleKeyDown, false)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, false)
    }
  }, [enabled])
}
