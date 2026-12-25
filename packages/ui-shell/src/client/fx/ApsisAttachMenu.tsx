import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Liquid } from 'liquid-gooey'
import { useEffectiveMotionLevel } from '../motion/index.js'
import styles from './ApsisAttachMenu.module.css'
import { usePrefersReducedMotion } from './reduced-motion.js'
import { APSIS_ATTACH_MENU_DEFAULTS, type ApsisAttachMenuMode } from './stage.js'

export interface ApsisAttachMenuItem {
  readonly id: string
  readonly label: string
  readonly icon?: ReactNode
  readonly disabled?: boolean
  readonly onSelect?: () => void
}

export type ApsisAttachMenuDirection = 'up' | 'down'

export interface ApsisAttachMenuProps {
  readonly items: readonly ApsisAttachMenuItem[]
  readonly onSelect?: (item: ApsisAttachMenuItem) => void
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
  /** Expansion direction: `'up'` (active bottom composer) or `'down'` (centered Hero composer). Defaults to `'up'`. */
  readonly direction?: ApsisAttachMenuDirection
  /** Locked L default: `'gooey'`. Automatically degrades to crisp non-filter popover under reduced motion. */
  readonly mode?: ApsisAttachMenuMode
  /** Gooey SVG blur sigma (px). Locked L default: `7`. */
  readonly gooeyBlurPx?: number
  /** Explicit reduced-motion override; defaults to `(prefers-reduced-motion: reduce)`. */
  readonly reducedMotion?: boolean
  readonly triggerLabel?: string
  readonly disabled?: boolean
  readonly className?: string
}

const PLUS_GLYPH = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    className={styles.plusIcon}
    aria-hidden="true"
  >
    <path d="M12 5v14M5 12h14" />
  </svg>
)

// Vertical spacing offsets (px) for each liquid pill item budding upward from the "+" origin.
const DROP_STEP_PX = 40
const DROP_BASE_OFFSET_PX = 44
const CLOSED_PILL_X_PX = -48
const CLOSED_PILL_Y_PX = 2
const CLOSED_PILL_SCALE = 0.22
const PILL_RADIUS_PX = 17
const TRIGGER_RADIUS_PX = 15
const FILTER_PADDING_PX = 36

interface ResolvedGooeySurface {
  readonly fill: string
  readonly shadow: string | undefined
  readonly blurPx: number
}

let cachedGlobalGooeyKey = ''
let cachedGlobalGooeySurface: ResolvedGooeySurface | null = null

function getGlobalThemeCacheKey(): string {
  if (typeof document === 'undefined') return ''
  const root = document.documentElement
  if (!root) return ''
  return `${root.getAttribute('data-apsis-theme') ?? ''}|${root.className ?? ''}|${root.getAttribute('style') ?? ''}`
}

function hasScopedThemeOverride(host: Element | null): boolean {
  if (!host || typeof host.closest !== 'function' || typeof document === 'undefined') return false
  const themeEl = host.closest('[data-apsis-theme]')
  return Boolean(themeEl && themeEl !== document.documentElement && themeEl !== document.body)
}

function readGooeySurfaceTokens(
  host: Element | null,
  forceRefresh = false,
): ResolvedGooeySurface {
  if (
    typeof document === 'undefined' ||
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return {
      fill: 'currentColor',
      shadow: undefined,
      blurPx: APSIS_ATTACH_MENU_DEFAULTS.gooeyBlurPx,
    }
  }
  const scoped = hasScopedThemeOverride(host)
  const cacheKey = scoped ? '' : getGlobalThemeCacheKey()
  if (!scoped && !forceRefresh && cachedGlobalGooeySurface && cacheKey === cachedGlobalGooeyKey) {
    return cachedGlobalGooeySurface
  }
  const parent = host ?? document.documentElement
  const probe = document.createElement('span')
  probe.style.color = 'var(--apsis-gooey-fill)'
  probe.style.boxShadow = 'var(--apsis-gooey-shadow)'
  probe.style.display = 'none'
  parent.appendChild(probe)
  const cs = window.getComputedStyle(probe)
  const fill = cs.color || 'currentColor'
  const rawShadow = cs.boxShadow
  const rawBlur = cs?.getPropertyValue?.('--apsis-gooey-blur')?.trim()
  const parsedBlur = rawBlur ? Number.parseFloat(rawBlur) : Number.NaN
  const blurPx =
    Number.isFinite(parsedBlur) && parsedBlur >= 0
      ? parsedBlur
      : APSIS_ATTACH_MENU_DEFAULTS.gooeyBlurPx
  probe.remove()
  const resolved: ResolvedGooeySurface = {
    fill,
    shadow: rawShadow && rawShadow !== 'none' ? rawShadow : undefined,
    blurPx,
  }
  if (!scoped) {
    cachedGlobalGooeyKey = cacheKey
    cachedGlobalGooeySurface = resolved
  }
  return resolved
}

export function ApsisAttachMenu({
  items,
  onSelect,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  direction = 'up',
  mode = APSIS_ATTACH_MENU_DEFAULTS.mode,
  gooeyBlurPx: gooeyBlurPxProp,
  reducedMotion: reducedMotionOverride,
  triggerLabel = 'Attach',
  disabled = false,
  className,
}: ApsisAttachMenuProps) {
  const prefersReduced = usePrefersReducedMotion(reducedMotionOverride)
  const motionLevel = useEffectiveMotionLevel()
  const reducedMotion = reducedMotionOverride ?? (prefersReduced || motionLevel === 'off')
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next)
      }
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange],
  )

  const wrapRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const prevDirectionRef = useRef<ApsisAttachMenuDirection>(direction)
  const menuId = useId()

  // Close menu cleanly if expansion direction flips (e.g. Hero -> Active transition)
  // while open so pills never appear detached mid-flight.
  useEffect(() => {
    if (prevDirectionRef.current !== direction) {
      prevDirectionRef.current = direction
      if (isOpen) {
        setOpen(false)
      }
    }
  }, [direction, isOpen, setOpen])

  // Resolve SVG-safe concrete color & shadow from tokens.css (cached by theme to avoid forced
  // style-recalc probes on every composer mount while still respecting scoped Showcase themes).
  const [surface, setSurface] = useState<ResolvedGooeySurface>(() => {
    if (cachedGlobalGooeySurface && getGlobalThemeCacheKey() === cachedGlobalGooeyKey) {
      return cachedGlobalGooeySurface
    }
    return {
      fill: 'currentColor',
      shadow: undefined,
      blurPx: APSIS_ATTACH_MENU_DEFAULTS.gooeyBlurPx,
    }
  })

  const gooeyBlurPx = gooeyBlurPxProp ?? surface.blurPx

  useEffect(() => {
    const sync = (forceRefresh = false) => {
      const next = readGooeySurfaceTokens(wrapRef.current, forceRefresh)
      setSurface((prev) =>
        prev.fill === next.fill && prev.shadow === next.shadow && prev.blurPx === next.blurPx
          ? prev
          : next,
      )
    }
    sync(false)
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const observer = new MutationObserver(() => sync(true))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-apsis-theme', 'class', 'style'],
    })
    return () => observer.disconnect()
  }, [])

  // Dismiss on outside click or Escape key.
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, setOpen])

  const handleToggle = useCallback(() => {
    if (disabled) return
    setOpen(!isOpen)
  }, [disabled, isOpen, setOpen])

  const handlePick = useCallback(
    (item: ApsisAttachMenuItem) => {
      if (item.disabled) return
      item.onSelect?.()
      onSelect?.(item)
      setOpen(false)
    },
    [onSelect, setOpen],
  )

  const handleMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (!isOpen || items.length === 0) return
      const focusable = itemRefs.current.filter(
        (el): el is HTMLButtonElement => Boolean(el && !el.disabled),
      )
      if (focusable.length === 0) return
      const activeIdx = focusable.findIndex((el) => el === document.activeElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const next = activeIdx < 0 ? 0 : (activeIdx + 1) % focusable.length
        focusable[next]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prev = activeIdx <= 0 ? focusable.length - 1 : activeIdx - 1
        focusable[prev]?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        focusable[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        focusable[focusable.length - 1]?.focus()
      }
    },
    [isOpen, items.length],
  )

  const supportsGooeyLayout = typeof ResizeObserver === 'function'
  const effectiveMode: ApsisAttachMenuMode =
    reducedMotion || !supportsGooeyLayout ? 'glass' : mode
  const isDown = direction === 'down'
  const closedPillY = isDown ? -CLOSED_PILL_Y_PX : CLOSED_PILL_Y_PX
  const gooeyTransition = useMemo(() => ({ stiffness: 360, damping: 24, mass: 0.9 }), [])

  return (
    <div
      ref={wrapRef}
      className={className ? `${styles.wrap} ${className}` : styles.wrap}
      data-apsis-attach-menu="true"
      data-apsis-attach-mode={effectiveMode}
      data-apsis-attach-direction={direction}
      data-apsis-attach-open={isOpen ? 'true' : 'false'}
      data-apsis-reduced-motion={reducedMotion ? 'true' : 'false'}
      onKeyDown={handleMenuKeyDown}
    >
      {effectiveMode === 'gooey' ? (
        <div className={styles.gooeyAnchor}>
          <Liquid
            key={direction}
            blur={gooeyBlurPx}
            contrast={APSIS_ATTACH_MENU_DEFAULTS.gooeyContrast}
            fill={surface.fill}
            shadow={surface.shadow}
            filterPadding={FILTER_PADDING_PX}
            className={styles.gooeyStage}
            role={isOpen ? 'menu' : undefined}
            id={menuId}
            aria-label={isOpen ? triggerLabel : undefined}
          >
            {items.map((item, idx) => {
              const offsetPx = DROP_BASE_OFFSET_PX + idx * DROP_STEP_PX
              const targetY = isDown ? offsetPx : -offsetPx
              const staggerMs = isOpen ? idx * 28 : (items.length - 1 - idx) * 18
              return (
                <Liquid.Item
                  key={item.id}
                  x={isOpen ? 0 : CLOSED_PILL_X_PX}
                  y={isOpen ? targetY : closedPillY}
                  scale={isOpen ? 1 : CLOSED_PILL_SCALE}
                  radius={PILL_RADIUS_PX}
                  transition={gooeyTransition}
                  delay={staggerMs}
                  className={styles.gooeyPillItem}
                >
                  <button
                    ref={(el) => {
                      itemRefs.current[idx] = el
                    }}
                    type="button"
                    role={isOpen ? 'menuitem' : undefined}
                    disabled={item.disabled}
                    tabIndex={isOpen ? 0 : -1}
                    data-open={isOpen ? 'true' : 'false'}
                    className={styles.gooeyPillBtn}
                    onClick={() => handlePick(item)}
                  >
                    {item.icon ? <span className={styles.itemIcon}>{item.icon}</span> : null}
                    <span>{item.label}</span>
                  </button>
                </Liquid.Item>
              )
            })}

            <Liquid.Item x={0} y={0} radius={TRIGGER_RADIUS_PX} className={styles.gooeyTriggerItem}>
              <button
                ref={triggerRef}
                type="button"
                className={styles.gooeyTriggerBtn}
                disabled={disabled}
                aria-label={triggerLabel}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                aria-controls={isOpen ? menuId : undefined}
                onClick={handleToggle}
              >
                <span className={styles.plusGlyph} data-open={isOpen ? 'true' : 'false'}>
                  {PLUS_GLYPH}
                </span>
              </button>
            </Liquid.Item>
          </Liquid>
        </div>
      ) : (
        <div className={styles.glassAnchor}>
          <button
            ref={triggerRef}
            type="button"
            className={styles.glassTriggerBtn}
            disabled={disabled}
            data-open={isOpen ? 'true' : 'false'}
            aria-label={triggerLabel}
            aria-haspopup="menu"
            aria-expanded={isOpen}
            aria-controls={isOpen ? menuId : undefined}
            onClick={handleToggle}
          >
            <span className={styles.plusGlyph} data-open={isOpen ? 'true' : 'false'}>
              {PLUS_GLYPH}
            </span>
          </button>

          <div
            id={menuId}
            role={isOpen ? 'menu' : undefined}
            aria-label={isOpen ? triggerLabel : undefined}
            aria-hidden={!isOpen}
            data-open={isOpen ? 'true' : 'false'}
            className={styles.popover}
          >
            {items.map((item, idx) => (
              <button
                key={item.id}
                ref={(el) => {
                  itemRefs.current[idx] = el
                }}
                type="button"
                role={isOpen ? 'menuitem' : undefined}
                disabled={item.disabled}
                tabIndex={isOpen ? 0 : -1}
                className={styles.popoverItem}
                onClick={() => handlePick(item)}
              >
                {item.icon ? <span className={styles.itemIcon}>{item.icon}</span> : null}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
