import { ChevronDown, MessageSquarePlus, Plus, SquarePen } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import css from './AiCreateSplitButton.module.css'

export interface AiCreateSplitMenuItem {
  readonly id: string
  readonly label: string
  readonly icon?: 'chat' | 'manual'
  readonly disabled?: boolean
  readonly testId?: string
  readonly onSelect: () => void
}

export interface AiCreateSplitButtonProps {
  readonly label: string
  readonly variant?: 'primary' | 'default'
  readonly pill?: boolean
  readonly disabled?: boolean
  readonly primaryDisabled?: boolean
  readonly menuAriaLabel: string
  readonly items: readonly AiCreateSplitMenuItem[]
  readonly primaryTestId?: string
  readonly menuButtonTestId?: string
  readonly menuTestId?: string
  readonly onPrimaryClick: () => void
}

interface MenuCoords {
  readonly top: number
  readonly left: number
}

const MENU_GAP = 6
const MENU_SAFE_MARGIN = 12
const MENU_ESTIMATED_WIDTH = 176
const MENU_ESTIMATED_HEIGHT = 96

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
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

/**
 * Reusable split primary action button modeled after DSH's creation pattern:
 * main half launches the guided "Create in a session" AI flow, while the right
 * chevron opens a crystal-glass dropdown choosing between AI session creation
 * and manual form creation. Shared by MCP settings (UX-7.6) and Workshop Automation (UX-7.10).
 */
export function AiCreateSplitButton({
  label,
  variant = 'primary',
  pill = false,
  disabled = false,
  primaryDisabled = false,
  menuAriaLabel,
  items,
  primaryTestId,
  menuButtonTestId,
  menuTestId,
  onPrimaryClick,
}: AiCreateSplitButtonProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<MenuCoords | null>(null)
  const [theme, setTheme] = useState('nord')
  const menuId = useId()

  const rootRef = useRef<HTMLDivElement | null>(null)
  const caretBtnRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])

  const canPortal =
    typeof document !== 'undefined' &&
    Boolean(document.body) &&
    typeof rootRef.current?.getBoundingClientRect === 'function'

  const updateCoords = useCallback(() => {
    const anchor = rootRef.current
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return
    if (typeof window === 'undefined') return
    const rect = anchor.getBoundingClientRect()
    const menuEl = menuRef.current
    const menuW =
      menuEl && typeof menuEl.getBoundingClientRect === 'function'
        ? Math.max(menuEl.getBoundingClientRect().width, MENU_ESTIMATED_WIDTH)
        : MENU_ESTIMATED_WIDTH
    const menuH =
      menuEl && typeof menuEl.getBoundingClientRect === 'function'
        ? Math.max(menuEl.getBoundingClientRect().height, MENU_ESTIMATED_HEIGHT)
        : MENU_ESTIMATED_HEIGHT
    const vw = window.innerWidth || 1360
    const vh = window.innerHeight || 860

    const rawLeft = rect.right - menuW
    const maxLeft = Math.max(MENU_SAFE_MARGIN, vw - MENU_SAFE_MARGIN - menuW)
    const left = Math.max(MENU_SAFE_MARGIN, Math.min(maxLeft, rawLeft))

    const spaceBelow = vh - rect.bottom - MENU_SAFE_MARGIN
    const spaceAbove = rect.top - MENU_SAFE_MARGIN
    const openAbove = spaceBelow < menuH + MENU_GAP && spaceAbove > spaceBelow
    const rawTop = openAbove ? rect.top - MENU_GAP - menuH : rect.bottom + MENU_GAP
    const maxTop = Math.max(MENU_SAFE_MARGIN, vh - MENU_SAFE_MARGIN - menuH)
    const top = Math.max(MENU_SAFE_MARGIN, Math.min(maxTop, rawTop))

    setTheme(resolveActiveTheme(anchor))
    setCoords({ top, left })
  }, [])

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) {
      caretBtnRef.current?.focus()
    }
  }, [])

  useEffect(() => {
    if (disabled && open) {
      setOpen(false)
    }
  }, [disabled, open])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    updateCoords()
  }, [open, updateCoords])

  useEffect(() => {
    if (!open) return
    const firstEnabled = itemRefs.current.find(el => el && !el.disabled)
    firstEnabled?.focus()
  }, [open])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return

    const handlePointerDown = (event: Event): void => {
      const target = event.target as Node | null
      if (!target) return
      if (rootRef.current?.contains?.(target) || menuRef.current?.contains?.(target)) {
        return
      }
      setOpen(false)
    }

    const handleWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (
        event.isComposing ||
        (event as globalThis.KeyboardEvent & { readonly keyCode?: number }).keyCode === 229
      ) {
        return
      }
      const target = event.target as Node | null
      const doc = typeof document !== 'undefined' ? document : undefined
      const insideMenuOrTrigger = Boolean(
        target && (rootRef.current?.contains?.(target) || menuRef.current?.contains?.(target)),
      )
      const isBlankTarget = !target || target === doc?.body || target === doc?.documentElement
      if (insideMenuOrTrigger || isBlankTarget) {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
      } else {
        setOpen(false)
      }
    }

    const handleReposition = (): void => updateCoords()

    document.addEventListener?.('mousedown', handlePointerDown, true)
    window.addEventListener?.('keydown', handleWindowKeyDown, true)
    window.addEventListener?.('resize', handleReposition)
    window.addEventListener?.('scroll', handleReposition, true)
    return () => {
      document.removeEventListener?.('mousedown', handlePointerDown, true)
      window.removeEventListener?.('keydown', handleWindowKeyDown, true)
      window.removeEventListener?.('resize', handleReposition)
      window.removeEventListener?.('scroll', handleReposition, true)
    }
  }, [open, closeMenu, updateCoords])

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const nativeEv = event.nativeEvent as
      | (globalThis.KeyboardEvent & { readonly keyCode?: number })
      | undefined
    if (nativeEv?.isComposing || nativeEv?.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
      return
    }
    const enabledEls = itemRefs.current.filter(
      (el): el is HTMLButtonElement => Boolean(el && !el.disabled),
    )
    if (enabledEls.length === 0) return
    const currentIdx = enabledEls.indexOf(
      (typeof document !== 'undefined' ? document.activeElement : null) as HTMLButtonElement,
    )
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      enabledEls[(currentIdx + 1) % enabledEls.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      enabledEls[(currentIdx - 1 + enabledEls.length) % enabledEls.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      enabledEls[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      enabledEls[enabledEls.length - 1]?.focus()
    }
  }

  const renderIcon = (icon?: 'chat' | 'manual'): ReactNode => {
    if (icon === 'chat') {
      return <MessageSquarePlus size={14} strokeWidth={1.75} className={css.menuItemIcon} aria-hidden="true" />
    }
    if (icon === 'manual') {
      return <SquarePen size={14} strokeWidth={1.75} className={css.menuItemIcon} aria-hidden="true" />
    }
    return null
  }

  const isPrimaryVariant = variant === 'primary'
  const menuStyle: CSSProperties | undefined =
    canPortal && coords ? { top: `${String(coords.top)}px`, left: `${String(coords.left)}px` } : undefined

  const menuNode = open ? (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label={menuAriaLabel}
      data-apsis-theme={canPortal ? theme : undefined}
      data-apsis-split-menu="true"
      data-testid={menuTestId}
      className={cx(css.menu, canPortal && coords !== null && css.menuPortaled)}
      style={menuStyle}
      onKeyDown={handleMenuKeyDown}
    >
      {items.map((item, idx) => (
        <button
          key={item.id}
          ref={el => {
            itemRefs.current[idx] = el
          }}
          type="button"
          role="menuitem"
          disabled={disabled || item.disabled}
          className={css.menuItem}
          data-testid={item.testId}
          onClick={() => {
            if (disabled || item.disabled) return
            setOpen(false)
            item.onSelect()
          }}
        >
          {renderIcon(item.icon)}
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  ) : null

  return (
    <div
      ref={rootRef}
      className={cx(
        css.root,
        pill && css.rootPill,
        !isPrimaryVariant && !disabled && css.rootDefault,
        disabled && css.rootDisabled,
      )}
    >
      <button
        type="button"
        disabled={disabled || primaryDisabled}
        data-variant={variant}
        data-testid={primaryTestId}
        className={cx(
          css.segment,
          css.primaryHalf,
          isPrimaryVariant ? css.buttonPrimary : css.buttonDefault,
        )}
        onClick={() => {
          setOpen(false)
          onPrimaryClick()
        }}
      >
        <Plus size={14} strokeWidth={2} aria-hidden="true" />
        <span>{label}</span>
      </button>
      <button
        ref={caretBtnRef}
        type="button"
        disabled={disabled}
        aria-label={menuAriaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid={menuButtonTestId}
        className={cx(
          css.segment,
          css.caretHalf,
          isPrimaryVariant ? css.buttonPrimary : css.buttonDefault,
          isPrimaryVariant ? css.caretPrimary : css.caretDefault,
        )}
        onClick={() => setOpen(prev => !prev)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        <ChevronDown
          size={13}
          strokeWidth={2}
          className={cx(css.caretIcon, open && css.caretIconOpen)}
          aria-hidden="true"
        />
      </button>
      {menuNode ? (canPortal && document.body ? createPortal(menuNode, document.body) : menuNode) : null}
    </div>
  )
}
