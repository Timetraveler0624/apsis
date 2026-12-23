import { HelpCircle } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import css from './FieldHelpTip.module.css'

export interface FieldHelpTipProps {
  readonly text: string
  readonly ariaLabel?: string
  readonly className?: string
  readonly tooltipTestId?: string
  readonly 'data-testid'?: string
}

export interface FieldHelpTipCoords {
  readonly top: number
  readonly left: number
  readonly placement: 'above' | 'below'
}

const TOOLTIP_SAFE_MARGIN = 12
const TOOLTIP_MAX_WIDTH = 280
const TOOLTIP_GAP = 8
const TOOLTIP_ESTIMATED_HEIGHT = 76

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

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

/**
 * Computes clamped fixed viewport coordinates for a help tooltip bubble so it never
 * overflows the left, right, top, or bottom edges of the viewport.
 */
export function computeClampedHelpTipCoords(params: {
  readonly triggerRect: {
    readonly left: number
    readonly top: number
    readonly right: number
    readonly bottom: number
    readonly width: number
    readonly height: number
  }
  readonly bubbleWidth: number
  readonly bubbleHeight: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly safeMargin?: number
  readonly gap?: number
}): FieldHelpTipCoords {
  const margin = params.safeMargin ?? TOOLTIP_SAFE_MARGIN
  const gap = params.gap ?? TOOLTIP_GAP
  const vw = Math.max(margin * 2 + 1, params.viewportWidth)
  const vh = Math.max(margin * 2 + 1, params.viewportHeight)
  const maxAllowedW = Math.max(1, vw - margin * 2)
  const bubbleW = Math.min(Math.max(1, params.bubbleWidth), maxAllowedW)
  const bubbleH = Math.max(1, params.bubbleHeight)

  const triggerCenterX = params.triggerRect.left + params.triggerRect.width / 2
  const rawLeft = triggerCenterX - bubbleW / 2
  const maxLeft = Math.max(margin, vw - margin - bubbleW)
  const left = Math.max(margin, Math.min(maxLeft, rawLeft))

  const spaceAbove = params.triggerRect.top - margin
  const spaceBelow = vh - params.triggerRect.bottom - margin
  const needed = bubbleH + gap
  const placement: 'above' | 'below' =
    spaceAbove >= needed || spaceAbove >= spaceBelow ? 'above' : 'below'

  const rawTop =
    placement === 'above'
      ? params.triggerRect.top - gap - bubbleH
      : params.triggerRect.bottom + gap
  const maxTop = Math.max(margin, vh - margin - bubbleH)
  const top = Math.max(margin, Math.min(maxTop, rawTop))

  return { top, left, placement }
}

/**
 * Compact inline `?` help icon that reveals secondary field guidance on hover, focus, or click
 * inside a high-opacity frosted-glass portaled tooltip clamped strictly inside viewport bounds.
 */
function isEditableElement(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName?.toUpperCase()
  if (tag === 'INPUT') {
    const inputType = ((el as HTMLInputElement).type || 'text').toLowerCase()
    return !['button', 'submit', 'reset', 'image'].includes(inputType)
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  const contentEditableAttr = el.getAttribute?.('contenteditable')
  if (contentEditableAttr === 'true' || contentEditableAttr === '') return true
  return (el as HTMLElement).isContentEditable === true
}

let activeHelpTipCloser: (() => void) | null = null

export function FieldHelpTip({
  text,
  ariaLabel,
  className,
  tooltipTestId,
  'data-testid': testId,
}: FieldHelpTipProps): ReactNode {
  const tipId = useId()
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [focusOpen, setFocusOpen] = useState(false)
  const [coords, setCoords] = useState<FieldHelpTipCoords | null>(null)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveTheme(null))

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const bubbleRef = useRef<HTMLSpanElement | null>(null)

  const open = pinnedOpen || hoverOpen || focusOpen

  const measureAndPlace = useCallback((): void => {
    const trigger = triggerRef.current
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
    if (!trigger || typeof trigger.getBoundingClientRect !== 'function') {
      setCoords({
        top: TOOLTIP_SAFE_MARGIN,
        left: TOOLTIP_SAFE_MARGIN,
        placement: 'below',
      })
      return
    }
    const triggerRect = trigger.getBoundingClientRect()
    if (triggerRect.bottom < 0 || triggerRect.top > vh) {
      setPinnedOpen(false)
      setHoverOpen(false)
      setFocusOpen(false)
      return
    }
    const bubbleRect =
      bubbleRef.current && typeof bubbleRef.current.getBoundingClientRect === 'function'
        ? bubbleRef.current.getBoundingClientRect()
        : null
    const estimatedW = Math.min(TOOLTIP_MAX_WIDTH, Math.max(160, vw - TOOLTIP_SAFE_MARGIN * 2))
    const bubbleWidth =
      bubbleRect && bubbleRect.width > 0 ? bubbleRect.width : estimatedW
    const bubbleHeight =
      bubbleRect && bubbleRect.height > 0 ? bubbleRect.height : TOOLTIP_ESTIMATED_HEIGHT

    setCoords(
      computeClampedHelpTipCoords({
        triggerRect,
        bubbleWidth,
        bubbleHeight,
        viewportWidth: vw,
        viewportHeight: vh,
      }),
    )
  }, [])

  const syncAnchor = useCallback(() => {
    setPortalTheme(resolveActiveTheme(triggerRef.current))
    measureAndPlace()
  }, [measureAndPlace])

  const closeAll = useCallback(() => {
    setPinnedOpen(false)
    setHoverOpen(false)
    setFocusOpen(false)
  }, [])

  useEffect(() => {
    if (!open) {
      if (activeHelpTipCloser === closeAll) {
        activeHelpTipCloser = null
      }
      return
    }
    if (activeHelpTipCloser && activeHelpTipCloser !== closeAll) {
      activeHelpTipCloser()
    }
    activeHelpTipCloser = closeAll
    return () => {
      if (activeHelpTipCloser === closeAll) {
        activeHelpTipCloser = null
      }
    }
  }, [open, closeAll])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    measureAndPlace()
  }, [open, text, measureAndPlace])

  useEffect(() => {
    if (!open) return
    if (typeof window === 'undefined' || typeof document === 'undefined') return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const keyCode = (event as KeyboardEvent & { readonly keyCode?: number }).keyCode
      if (event.isComposing || keyCode === 229) return

      const active = document.activeElement
      const activeInsideTip = Boolean(
        active &&
          ((triggerRef.current && triggerRef.current.contains(active)) ||
            (bubbleRef.current && bubbleRef.current.contains(active))),
      )
      if (isEditableElement(active) && !activeInsideTip) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      closeAll()
    }
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (
        target &&
        (triggerRef.current?.contains(target) || bubbleRef.current?.contains(target))
      ) {
        return
      }
      closeAll()
    }
    const handleFocusIn = (event: FocusEvent): void => {
      const target = event.target as Node | null
      if (
        target &&
        (triggerRef.current?.contains(target) || bubbleRef.current?.contains(target))
      ) {
        return
      }
      closeAll()
    }
    const handleReposition = (): void => {
      measureAndPlace()
    }

    window.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    window.addEventListener('scroll', handleReposition, true)
    window.addEventListener('resize', handleReposition)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
      window.removeEventListener('scroll', handleReposition, true)
      window.removeEventListener('resize', handleReposition)
    }
  }, [open, measureAndPlace, closeAll])

  const canPortal = typeof document !== 'undefined' && Boolean(document.body)
  const resolvedTheme = open
    ? resolveActiveTheme(triggerRef.current) || portalTheme
    : portalTheme

  const bubbleStyle = useMemo<CSSProperties | undefined>(() => {
    if (!canPortal || !coords) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from trigger and bubble getBoundingClientRect()
    return { top: `${String(Math.round(coords.top))}px`, left: `${String(Math.round(coords.left))}px` }
  }, [canPortal, coords])

  const bubbleNode = open ? (
    <span
      ref={bubbleRef}
      id={tipId}
      role="tooltip"
      data-apsis-help-tip-bubble="true"
      data-apsis-theme={resolvedTheme}
      data-placement={coords?.placement ?? 'above'}
      data-testid={tooltipTestId}
      className={canPortal ? `${css.bubble} ${css.bubblePortaled}` : css.bubble}
      style={bubbleStyle}
    >
      {text}
    </span>
  ) : null

  return (
    <span
      className={className ? `${css.wrap} ${className}` : css.wrap}
      onMouseEnter={() => {
        syncAnchor()
        setHoverOpen(true)
      }}
      onMouseLeave={() => {
        setHoverOpen(false)
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={ariaLabel ?? 'Help'}
        aria-describedby={open ? tipId : undefined}
        aria-expanded={open}
        data-testid={testId}
        onFocus={() => {
          syncAnchor()
          setFocusOpen(true)
        }}
        onBlur={event => {
          const next = event.relatedTarget as Node | null
          const staysInside = Boolean(
            next &&
              ((triggerRef.current && triggerRef.current.contains(next)) ||
                (bubbleRef.current && bubbleRef.current.contains(next))),
          )
          if (!staysInside) {
            closeAll()
          }
        }}
        onClick={() => {
          if (pinnedOpen) {
            closeAll()
          } else {
            syncAnchor()
            setPinnedOpen(true)
          }
        }}
      >
        <HelpCircle size={13} strokeWidth={1.7} aria-hidden="true" />
      </button>
      {bubbleNode && (canPortal ? createPortal(bubbleNode, document.body) : bubbleNode)}
    </span>
  )
}
