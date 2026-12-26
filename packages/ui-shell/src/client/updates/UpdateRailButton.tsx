import {
  useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref,
} from 'react'
import type { DesktopUpdateBridge } from '../../desktop-updates.js'
import type { ShellTranslate } from '../i18n.js'
import { SettingsButton } from '../settings/components/SettingsControls.js'
import { updateAction, type DesktopUpdates } from './desktop-updates.js'
import css from './UpdateRailButton.module.css'

const introduced = new WeakMap<DesktopUpdateBridge, string>()
const obstacles = '[data-apsis-atlas-hud], [data-composer-card], [data-apsis-lounge-composer]'
type Display = 'icon' | 'pill' | 'preview' | 'open'

/** The left edge of the input and the atlas HUD move with layout, window size and locale. */
export function updateBottomLimit(panel: Pick<DOMRect, 'left' | 'right'>, bounds: readonly DOMRect[], height: number, gap: number) {
  let limit = height - gap
  for (const rect of bounds) {
    if (rect.width && rect.height && rect.left < panel.right && rect.right > panel.left && rect.top > gap) {
      limit = Math.min(limit, rect.top - gap)
    }
  }
  return limit
}

export function UpdateNotes({ notes, t }: { readonly notes?: string; readonly t: ShellTranslate }): ReactNode {
  const lines = (notes ?? '').slice(0, 4096).split(/\r?\n/)
    .map(line => line.trim().replace(/^(?:[-*•]|\d+[.)]|#{1,6})\s+/, '').slice(0, 320))
    .filter(Boolean).slice(0, 6)
  // Release notes are untrusted. Keep even Markdown, links and HTML as ordinary text nodes.
  return (
    <div className={css.notes}>
      <h4>{t('update.notes')}</h4>
      {lines.length > 1
        ? <ul>{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
        : <p>{lines[0] ?? t('update.fallback')}</p>}
    </div>
  )
}

interface UpdateRailButtonProps {
  readonly updates: DesktopUpdates
  readonly t: ShellTranslate
  readonly buttonRef: Ref<HTMLButtonElement>
  readonly buttonClass: string
  readonly activeId: string
  readonly onOpen: () => void
}

export function UpdateRailButton({ updates, t, buttonRef, buttonClass, activeId, onOpen }: UpdateRailButtonProps): ReactNode {
  const { bridge, state } = updates
  const { status, version } = state
  const installing = status === 'installing'
  const failed = status === 'install-error'
  const manual = status === 'manual-download'
  const [display, setDisplay] = useState<Display>(() => {
    if (failed) return 'open'
    return installing || introduced.get(bridge) !== version ? 'pill' : 'icon'
  })
  const anchor = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const panelId = useId()
  const expanded = display === 'preview' || display === 'open'
  const label = installing ? t('update.installing') : failed ? t('update.installError')
    : t(manual ? 'update.railAvailable' : 'update.railReady', { version })
  const action = updateAction(updates, t)

  useEffect(() => {
    // Retrying a discarded installer unmounts the rail until the same version is verified again.
    if (failed) introduced.delete(bridge)
    else if (version && !installing) introduced.set(bridge, version)
    return () => clearTimeout(hover.current)
  }, [bridge, version, installing, failed])

  useEffect(() => {
    if (display !== 'pill' || installing) return
    const timeout = setTimeout(() => setDisplay('icon'), 10_000)
    return () => clearTimeout(timeout)
  }, [display, installing])

  useLayoutEffect(() => {
    const root = anchor.current
    const surface = panel.current
    if (!root || !surface) return
    let observed = new Set<Element>()
    const position = () => {
      const avoid = Array.from(document.querySelectorAll(obstacles))
      const current = new Set(avoid)
      for (const node of observed) if (!current.has(node)) resize?.unobserve(node)
      for (const node of current) if (!observed.has(node)) resize?.observe(node)
      observed = current
      const gap = parseFloat(getComputedStyle(surface).paddingLeft) || 0
      const rect = root.getBoundingClientRect()
      const popup = surface.getBoundingClientRect()
      const occupied = avoid
        .filter(node => !node.closest('[aria-hidden="true"], [inert]') &&
          node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false)
        .map(node => node.getBoundingClientRect())
      const limit = updateBottomLimit(popup, occupied, window.innerHeight, gap)
      const bottom = Math.min(limit, Math.max(rect.bottom - Math.max(0, (rect.height - popup.height) / 2), popup.height + gap))
      surface.style.bottom = (rect.bottom - bottom) + 'px'
      surface.style.maxHeight = Math.max(0, limit - gap) + 'px'
    }
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position)
    for (const node of [root.closest('nav'), surface]) if (node) resize?.observe(node)
    // Lazy views can mount without resizing anything we already observe.
    const containsObstacle = (node: Node) =>
      node instanceof Element && (node.matches(obstacles) || !!node.querySelector(obstacles))
    const changes = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(records => {
      if (records.some(record => record.type === 'attributes'
        ? observed.has(record.target as Element) || containsObstacle(record.target)
        : Array.from(record.addedNodes).some(containsObstacle) || Array.from(record.removedNodes).some(containsObstacle))) {
        position()
      }
    })
    changes?.observe(document.body, {
      subtree: true, childList: true,
      attributeFilter: ['inert', 'aria-hidden', 'data-apsis-atlas-hud', 'data-composer-card', 'data-apsis-lounge-composer'],
    })
    position()
    window.addEventListener('resize', position)
    return () => {
      changes?.disconnect()
      resize?.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [display, activeId])

  useEffect(() => {
    if (!expanded) return
    const outside = (event: Event) => {
      if (!anchor.current?.contains(event.target as Node)) setDisplay('icon')
    }
    const leaveByTab = (event: FocusEvent) => {
      // A restored shell may autofocus its composer. Only close when the user tabs out of this control.
      if (event.relatedTarget instanceof Node && anchor.current?.contains(event.relatedTarget)) outside(event)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setDisplay('icon')
      if (anchor.current?.contains(document.activeElement)) anchor.current?.querySelector('button')?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', leaveByTab)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', leaveByTab)
      document.removeEventListener('keydown', escape, true)
    }
  }, [expanded])

  const toggle = () => {
    clearTimeout(hover.current)
    if (installing) return
    onOpen()
    setDisplay(display === 'open' ? 'icon' : 'open')
  }
  const later = () => {
    clearTimeout(hover.current)
    anchor.current?.querySelector('button')?.focus()
    setDisplay('icon')
  }

  return (
    <div
      className={css.anchor}
      ref={anchor}
      onPointerEnter={event => {
        clearTimeout(hover.current)
        if (event.pointerType !== 'mouse' || installing || expanded) return
        hover.current = setTimeout(() => {
          onOpen()
          setDisplay('preview')
        }, 260)
      }}
      onPointerLeave={() => {
        clearTimeout(hover.current)
        if (display === 'preview') hover.current = setTimeout(() => setDisplay('icon'), 220)
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={buttonClass + ' ' + css.beacon}
        data-apsis-rail-id="update"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        aria-label={label}
        title={label}
        aria-disabled={installing}
        onClick={toggle}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M7.4 4.1a9.1 9.1 0 1 0 9.2 0" />
          <path d="M12 16V6m-4 4 4-4 4 4" />
        </svg>
      </button>
      {display !== 'icon' && (
        <div ref={panel} className={css.positioner}>
          {expanded ? (
            <section id={panelId} className={css.card} aria-label={label} data-apsis-update-card={status}>
              <h3>{t('update.title', { version })}</h3>
              <p role="status">
                {failed ? t('update.installError') : t(manual ? 'update.manualDescription' : 'update.readyDescription')}
              </p>
              {!failed && <UpdateNotes notes={state.notes} t={t} />}
              <div className={css.actions}>
                <SettingsButton variant="ghost" size="sm" onClick={later}>{t('update.later')}</SettingsButton>
                {failed && (
                  <SettingsButton size="sm" onClick={() => { void bridge.openUpdateDownload().catch(() => {}) }}>
                    {t('update.releases')}
                  </SettingsButton>
                )}
                {action && (
                  <SettingsButton variant="primary" size="sm" onClick={() => { void action.run().catch(() => {}) }}>
                    {action.label}
                  </SettingsButton>
                )}
              </div>
            </section>
          ) : (
            <button className={css.pill} type="button" disabled={installing} onClick={toggle} data-apsis-update-pill={status}>
              {installing ? t('update.installing') : t(manual ? 'update.availablePill' : 'update.readyPill')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
