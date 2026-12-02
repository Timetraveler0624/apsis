import {
  useMemo,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react'
import type { HostObservable } from '../../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../../i18n.js'
import type { ApsisSettingsAdapter } from '../types.js'
import css from './SettingsControls.module.css'

export { css as settingsControlsCss }

// ---------------------------------------------------------------------------
// Shared section prop contract & observable helpers
// ---------------------------------------------------------------------------

export interface SettingsSectionProps {
  readonly adapter: ApsisSettingsAdapter
  readonly t?: ShellTranslate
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
  readonly children: ReactNode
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
      <div className={css.cardBody}>{children}</div>
    </section>
  )
}

export interface SettingsRowProps {
  readonly label: string
  readonly description?: string
  readonly htmlFor?: string
  readonly control: ReactNode
  readonly stacked?: boolean
  readonly muted?: boolean
  readonly className?: string
}

export function SettingsRow({
  label,
  description,
  htmlFor,
  control,
  stacked = false,
  muted = false,
  className,
}: SettingsRowProps): ReactNode {
  return (
    <div
      className={cx(
        css.row,
        stacked && css.rowStacked,
        muted && css.rowMuted,
        className,
      )}
    >
      <div className={css.rowMeta}>
        {htmlFor ? (
          <label className={css.rowLabel} htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className={css.rowLabel}>{label}</span>
        )}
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
  readonly 'data-testid'?: string
}

export function SettingsToggle({
  checked,
  onChange,
  disabled = false,
  id,
  ariaLabel,
  'data-testid': testId,
}: SettingsToggleProps): ReactNode {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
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
}

export function SettingsSegment<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  ariaLabel,
  compact = false,
}: SettingsSegmentProps<T>): ReactNode {
  return (
    <div className={css.segmentGroup} role="radiogroup" aria-label={ariaLabel}>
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
  readonly title?: string
  readonly ariaLabel?: string
  readonly children: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsButton({
  variant = 'default',
  size = 'md',
  disabled = false,
  type = 'button',
  onClick,
  title,
  ariaLabel,
  children,
  className,
  'data-testid': testId,
}: SettingsButtonProps): ReactNode {
  return (
    <button
      type={type}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      data-testid={testId}
      className={cx(
        css.button,
        size === 'sm' && css.buttonSm,
        variant === 'primary' && css.buttonPrimary,
        variant === 'ghost' && css.buttonGhost,
        variant === 'danger' && css.buttonDanger,
        className,
      )}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

export interface SettingsInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'className'> {
  readonly mono?: boolean
  readonly className?: string
}

export function SettingsInput({ mono = false, className, ...rest }: SettingsInputProps): ReactNode {
  return <input className={cx(css.input, mono && css.inputMono, className)} {...rest} />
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
    <select className={cx(css.select, mono && css.inputMono, className)} {...rest}>
      {children}
    </select>
  )
}

export interface SettingsSliderProps {
  readonly value: number
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly onChange: (value: number) => void
  readonly displayValue?: string
  readonly disabled?: boolean
  readonly id?: string
  readonly ariaLabel?: string
}

export function SettingsSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  displayValue,
  disabled = false,
  id,
  ariaLabel,
}: SettingsSliderProps): ReactNode {
  const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const parsed = Number(event.target.value)
    if (Number.isFinite(parsed)) {
      onChange(parsed)
    }
  }
  return (
    <div className={css.sliderWrap}>
      <input
        id={id}
        type="range"
        className={css.slider}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={handleChange}
      />
      {displayValue !== undefined && <span className={css.sliderValue}>{displayValue}</span>}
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
}

export function SettingsBadge({
  tone = 'neutral',
  dot = false,
  children,
  className,
}: SettingsBadgeProps): ReactNode {
  return (
    <span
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
      {children}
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
  readonly children: ReactNode
  readonly className?: string
}

export function SettingsDisclosure({
  label,
  defaultOpen = false,
  open: controlledOpen,
  onToggle,
  children,
  className,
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
    <div className={cx(css.disclosure, className)}>
      <button
        type="button"
        className={css.disclosureTrigger}
        aria-expanded={isOpen}
        onClick={handleToggle}
      >
        <span
          className={cx(css.disclosureChevron, isOpen && css.disclosureChevronOpen)}
          aria-hidden="true"
        >
          ▸
        </span>
        <span>{label}</span>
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

export interface SettingsKbdProps {
  readonly keys: readonly string[]
  readonly emptyLabel?: string
  readonly className?: string
}

export function SettingsKbd({ keys, emptyLabel, className }: SettingsKbdProps): ReactNode {
  if (keys.length === 0) {
    return emptyLabel ? <span className={css.kbdEmpty}>{emptyLabel}</span> : null
  }
  return (
    <span className={cx(css.kbdGroup, className)}>
      {keys.map((key, idx) => (
        <kbd key={`${key}-${String(idx)}`} className={css.kbd}>
          {key}
        </kbd>
      ))}
    </span>
  )
}

export interface SettingsEmptyStateProps {
  readonly message: string
  readonly className?: string
}

export function SettingsEmptyState({ message, className }: SettingsEmptyStateProps): ReactNode {
  return <div className={cx(css.emptyState, className)}>{message}</div>
}
