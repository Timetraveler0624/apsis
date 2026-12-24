import { Ellipsis } from 'lucide-react'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { SettingsButton } from '../settings/components/SettingsControls.js'
import css from './ApsisAutomationPage.module.css'

export type AutomationOverlay = 'pageMenu' | 'ruleMenu' | 'delete' | { discard: () => void } | null

interface AutomationMenuProps {
  readonly label: string
  readonly id: 'pageMenu' | 'ruleMenu'
  readonly overlay: AutomationOverlay
  readonly setOverlay: (overlay: AutomationOverlay) => void
  readonly disabled?: boolean
  readonly children: ReactNode
}

export function AutomationMenu({ label, id, overlay, setOverlay, disabled, children }: AutomationMenuProps) {
  const open = overlay === id
  const root = useRef<HTMLDivElement>(null)
  const menuId = useId()

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: Event) => {
      if (event.target && !root.current?.contains(event.target as Node)) setOverlay(null)
    }
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('focusin', closeOutside, true)
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('focusin', closeOutside, true)
    }
  }, [open, setOverlay])

  return (
    <div ref={root} className={css.menuAnchor}>
      <SettingsButton
        variant="default"
        className={css.iconButton}
        ariaLabel={label}
        title={label}
        disabled={disabled}
        ariaExpanded={open}
        ariaControls={open ? menuId : undefined}
        data-automation-menu-trigger={id}
        data-testid={`automation-${id}`}
        onClick={() => setOverlay(open ? null : id)}
      >
        <Ellipsis size={17} aria-hidden="true" />
      </SettingsButton>
      {open && (
        <div
          id={menuId}
          className={css.menu}
          role="menu"
          aria-label={label}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
            if (!items.length) return
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            event.preventDefault()
            items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
          }}
        >
          {children}
        </div>
      )}
    </div>
  )
}
