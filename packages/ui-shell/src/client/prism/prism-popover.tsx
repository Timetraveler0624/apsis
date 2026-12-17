import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import styles from './prism-popover.module.css'

export const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

const VIEWPORT_MARGIN_PX = 8
const POPOVER_GAP_PX = 8
const FALLBACK_POPOVER_WIDTH = 288
const FALLBACK_POPOVER_HEIGHT = 220

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  const rounded = Math.round(value)
  if (rounded < 1_000) return String(rounded)
  if (rounded < 1_000_000) {
    const k = rounded / 1_000
    const formatted = k >= 100 ? String(Math.round(k)) : String(Math.round(k * 10) / 10)
    return `${formatted}k`
  }
  const m = rounded / 1_000_000
  const formatted = m >= 100 ? String(Math.round(m)) : String(Math.round(m * 10) / 10)
  return `${formatted}M`
}

export function resolveAnchoredTheme(anchorEl: HTMLElement | null): string | undefined {
  if (!anchorEl || typeof anchorEl.closest !== 'function') return undefined
  const themed = anchorEl.closest<HTMLElement>('[data-apsis-theme]')
  return themed?.getAttribute('data-apsis-theme') ?? undefined
}

interface PopoverPlacement {
  readonly top: number
  readonly left: number
  readonly side: 'top' | 'bottom'
}

export interface AnchoredPrismPopoverProps {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly side?: 'top' | 'bottom'
  readonly align?: 'start' | 'end'
  readonly id?: string
  readonly role?: 'dialog' | 'menu' | 'listbox'
  readonly ariaLabel: string
  readonly className?: string
  readonly dataTestAttr?: string
  /**
   * Whether AnchoredPrismPopover attaches its default document-level Escape
   * dismissal handler (defaults to `true`). Set `false` when the host widget
   * owns a scoped Escape/Tab keyboard boundary (e.g. `ApsisModelEffortPicker`).
   */
  readonly handleEscape?: boolean
  readonly onClose: () => void
  readonly children: ReactNode
}

/**
 * Body-portaled crystal-glass popover anchored to a trigger control.
 * Automatically clamps within the viewport, flips when space is tight, inherits
 * `[data-apsis-theme]`, and dismisses on outside pointer or Escape key.
 */
export function AnchoredPrismPopover({
  open,
  anchorRef,
  side = 'top',
  align = 'end',
  id,
  role = 'dialog',
  ariaLabel,
  className,
  dataTestAttr,
  handleEscape = true,
  onClose,
  children,
}: AnchoredPrismPopoverProps): ReactNode {
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null)
  const [themeId, setThemeId] = useState<string | undefined>(undefined)

  const syncPosition = useCallback(() => {
    const anchor = anchorRef.current
    if (!anchor || typeof window === 'undefined') return
    const rect = anchor.getBoundingClientRect()
    const popoverEl = popoverRef.current
    const popW = popoverEl?.offsetWidth || FALLBACK_POPOVER_WIDTH
    const popH = popoverEl?.offsetHeight || FALLBACK_POPOVER_HEIGHT

    const viewportW = window.innerWidth || 1360
    const viewportH = window.innerHeight || 860

    const rawLeft = align === 'end' ? rect.right - popW : rect.left
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewportW - popW - VIEWPORT_MARGIN_PX)
    const left = Math.round(clampNumber(rawLeft, VIEWPORT_MARGIN_PX, maxLeft))

    const spaceAbove = rect.top - VIEWPORT_MARGIN_PX - POPOVER_GAP_PX
    const spaceBelow = viewportH - rect.bottom - VIEWPORT_MARGIN_PX - POPOVER_GAP_PX

    let effectiveSide: 'top' | 'bottom' = side
    if (side === 'top' && spaceAbove < popH && spaceBelow > spaceAbove) {
      effectiveSide = 'bottom'
    } else if (side === 'bottom' && spaceBelow < popH && spaceAbove > spaceBelow) {
      effectiveSide = 'top'
    }

    const rawTop =
      effectiveSide === 'top'
        ? rect.top - popH - POPOVER_GAP_PX
        : rect.bottom + POPOVER_GAP_PX
    const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewportH - popH - VIEWPORT_MARGIN_PX)
    const top = Math.round(clampNumber(rawTop, VIEWPORT_MARGIN_PX, maxTop))

    setPlacement(prev =>
      prev && prev.top === top && prev.left === left && prev.side === effectiveSide
        ? prev
        : { top, left, side: effectiveSide },
    )
    setThemeId(resolveAnchoredTheme(anchor))
  }, [anchorRef, side, align])

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setPlacement(null)
      return
    }
    syncPosition()
    if (typeof window === 'undefined') return
    window.addEventListener('resize', syncPosition)
    window.addEventListener('scroll', syncPosition, true)

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      resizeObserver = new ResizeObserver(() => {
        syncPosition()
      })
      resizeObserver.observe(popoverRef.current)
    }

    return () => {
      window.removeEventListener('resize', syncPosition)
      window.removeEventListener('scroll', syncPosition, true)
      resizeObserver?.disconnect()
    }
  }, [open, syncPosition])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const keyCode = (event as { readonly keyCode?: number }).keyCode
      if (event.isComposing || keyCode === 229) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        anchorRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('mousedown', onPointerDown)
    if (handleEscape) {
      document.addEventListener('keydown', onKeyDown)
    }
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('mousedown', onPointerDown)
      if (handleEscape) {
        document.removeEventListener('keydown', onKeyDown)
      }
    }
  }, [open, anchorRef, onClose, handleEscape])

  if (!open || typeof document === 'undefined' || !document.body) {
    return null
  }

  const posStyle: CSSProperties = placement
    ? { top: `${placement.top}px`, left: `${placement.left}px` }
    : { top: '0px', left: '0px', visibility: 'hidden' }

  const combinedClass = className ? `${styles.popover} ${className}` : styles.popover

  return createPortal(
    <div
      ref={popoverRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      className={combinedClass}
      data-apsis-popover="true"
      data-apsis-prism-popover={dataTestAttr ?? 'true'}
      data-side={placement?.side ?? side}
      data-apsis-theme={themeId}
      style={posStyle}
    >
      {children}
    </div>,
    document.body,
  )
}
