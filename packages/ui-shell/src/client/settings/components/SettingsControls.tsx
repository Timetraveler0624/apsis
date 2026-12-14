import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type SyntheticEvent,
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
  readonly label: ReactNode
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
  readonly onCommit?: (value: number) => void
  readonly displayValue?: string
  readonly disabled?: boolean
  readonly id?: string
  readonly ariaLabel?: string
  readonly 'data-testid'?: string
}

export function SettingsSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  onCommit,
  displayValue,
  disabled = false,
  id,
  ariaLabel,
  'data-testid': testId,
}: SettingsSliderProps): ReactNode {
  const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const parsed = Number(event.target.value)
    if (Number.isFinite(parsed)) {
      onChange(parsed)
    }
  }
  const handleCommit = onCommit
    ? (event: SyntheticEvent<HTMLInputElement>): void => {
        const parsed = Number(event.currentTarget.value)
        if (Number.isFinite(parsed)) {
          onCommit(parsed)
        }
      }
    : undefined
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
        data-testid={testId}
        onChange={handleChange}
        onPointerUp={handleCommit}
        onMouseUp={handleCommit}
        onTouchEnd={handleCommit}
        onKeyUp={handleCommit}
        onBlur={handleCommit}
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
  readonly title?: string
}

export function SettingsBadge({
  tone = 'neutral',
  dot = false,
  children,
  className,
  title,
}: SettingsBadgeProps): ReactNode {
  return (
    <span
      title={title}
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
  readonly children: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}

export function SettingsDisclosure({
  label,
  defaultOpen = false,
  open: controlledOpen,
  onToggle,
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
    <div className={cx(css.disclosure, className)} data-apsis-disclosure={testId}>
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
      {action && <div className={css.sectionActions}>{action}</div>}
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
  '[role="dialog"][aria-modal="true"], dialog[open], [role="alertdialog"], [role="menu"], [role="listbox"], [data-apsis-lounge-drawer="true"], [data-apsis-popover], [data-apsis-memory-drawer], [data-apsis-workshop-popover="open"]'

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
    readonly isContentEditable?: unknown
    readonly getAttribute?: (name: string) => string | null
    readonly closest?: (selector: string) => unknown
  }
  if (typeof el.tagName === 'string') {
    const tag = el.tagName.toUpperCase()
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
 * Closes a full-page Apsis overlay (`Settings`, `Partners & Memory`, `Lounge`) on `Escape`,
 * while staying strictly passive inside inputs/editors, hotkey recorders, or open modals/drawers.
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
