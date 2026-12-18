import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { ApsisThinkingOrb } from '../fx/index.js'
import { animateFlipSlot, cancelSpringSlot, type FlipRectLike } from '../motion/springEngine.js'
import { renderPresetAvatarIcon } from '../shared/avatar-presets.js'
import { formatSingleAvatarInitial, type NavigationCharacterItem } from './session-model.js'
import { WorkshopPanelFallbackIcon, type WorkshopPanelItem } from './workshop-panels.js'
import css from './ApsisLeftRail.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const WORKSHOP_CLOSE_DELAY_MS = 150

export type LeftRailSystemTarget = 'home' | 'atlas' | 'lounge' | 'workshop' | 'memory' | 'settings'

export type LeftRailActiveId = LeftRailSystemTarget | `character:${string}`

export interface ApsisLeftRailProps {
  /** Active rail target (`'home' | 'atlas' | 'lounge' | 'workshop' | 'memory' | 'settings' | 'character:<agentId>'`). */
  readonly activeId: LeftRailActiveId
  /** Character entries with live 4-state presence (`busy` | `awake` | `solo` | `sleep`). */
  readonly characters: readonly NavigationCharacterItem[]
  /** Whether to show the multi-agent Lounge entry below characters (default `true`). */
  readonly showLounge?: boolean
  /** Whether the session drawer is currently open (used for `aria-expanded` on active character). */
  readonly drawerOpen?: boolean
  /** Dynamically projected host/extension full-page panels (`sidebar.panellist`) shown in the Workshop hover card. */
  readonly workshopPanels?: readonly WorkshopPanelItem[]
  /** Currently active Workshop full-page panel ID (used for active state inside the hover card). */
  readonly activeWorkshopPanelId?: string | null
  /** Show prominent warm-champagne model setup entry at the top of the rail when 0 usable models exist. */
  readonly showModelSetup?: boolean
  /** Whether the onboarding model setup card is currently expanded (softens the rail badge highlight). */
  readonly modelSetupOpen?: boolean
  /** Re-open (or toggle) the onboarding model setup card from the left rail. */
  readonly onSelectModelSetup?: () => void
  readonly onSelectHome?: () => void
  readonly onSelectAtlas?: () => void
  /** Clicking a character jumps straight to their latest session (or toggles drawer when already focused). */
  readonly onSelectCharacter?: (agentId: string, latestSessionId: string | null) => void
  /** Triggered on mouse hover over a character to preview their sessions in the drawer without mutating `activeId`. */
  readonly onHoverCharacter?: (agentId: string) => void
  /** Triggered on re-clicking the active character (or hover fallback if `onHoverCharacter` is omitted). */
  readonly onRequestOpenDrawer?: (agentId: string) => void
  readonly onSelectLounge?: () => void
  /** Clicking the Workshop button opens the last-visited (or default) Workshop panel directly. */
  readonly onSelectWorkshop?: () => void
  /** Clicking a specific entry inside the Workshop hover card opens that panel. */
  readonly onSelectWorkshopPanel?: (panelId: string) => void
  /** Fired when the Workshop hover card opens so the shell can dismiss any unpinned floating session drawer. */
  readonly onOpenWorkshopHover?: () => void
  /** Optional native icon renderer backed by DSH's `sidebar.panel.icon` factory slot. */
  readonly renderWorkshopPanelIcon?: (
    panelId: string,
    active: boolean,
    size?: number,
    fallback?: ReactNode,
  ) => ReactNode
  readonly onSelectMemory?: () => void
  readonly onSelectSettings?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

function isImageAvatar(avatar: string | undefined): boolean {
  if (!avatar) return false
  return (
    avatar.startsWith('http://') ||
    avatar.startsWith('https://') ||
    avatar.startsWith('data:image/') ||
    avatar.startsWith('/')
  )
}

function avatarGlyph(displayName: string, avatar?: string): string {
  return formatSingleAvatarInitial(displayName, avatar)
}

const MODEL_SETUP_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M12 3.5 14.1 9.4 20 11.5l-5.9 2.1L12 19.5l-2.1-5.9L4 11.5l5.9-2.1L12 3.5Z" />
  </svg>
)

const NEW_SESSION_PLUS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
)

const WORKSHOP_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <rect x="4.5" y="4.5" width="6.2" height="6.2" rx="1.6" />
    <rect x="4.5" y="13.3" width="6.2" height="6.2" rx="1.6" />
    <rect x="13.3" y="13.3" width="6.2" height="6.2" rx="1.6" />
    <path d="M16.4 4.2l3.4 3.4-3.4 3.4L13 7.6z" />
  </svg>
)

const ATLAS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <circle cx="6.5" cy="15.5" r="1.6" />
    <circle cx="12.5" cy="7.5" r="2" />
    <circle cx="18" cy="14" r="1.5" />
    <path d="M7.9 14.3l3.4-5.2M14.1 8.8l2.9 4" />
  </svg>
)

const LOUNGE_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <circle cx="9" cy="10" r="2.7" />
    <circle cx="15.5" cy="10.5" r="2.2" />
    <path d="M4.5 18.2c.6-2.4 2.4-3.7 4.8-3.7 2.4 0 4.2 1.3 4.8 3.7" />
    <path d="M14.3 14.8c1.9.2 3.3 1.3 3.9 3.4" />
  </svg>
)

const MEMORY_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4H19v15H7.5A2.5 2.5 0 0 0 5 21V6.5z" />
    <path d="M5 17.5A2.5 2.5 0 0 1 7.5 15H19" />
  </svg>
)

const SETTINGS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
)

function presenceLocaleKey(presence: NavigationCharacterItem['presence']) {
  switch (presence) {
    case 'busy':
      return 'home.whosHome.status.busy' as const
    case 'awake':
      return 'home.whosHome.status.awake' as const
    case 'solo':
      return 'home.whosHome.status.solo' as const
    case 'sleep':
      return 'home.whosHome.status.sleep' as const
  }
}

/**
 * v0.3 Left 52px floating crystal-glass character & space rail with analytical
 * spring FLIP champagne indicator and 4-state presence micro-dots.
 */
export function ApsisLeftRail({
  activeId,
  characters,
  showLounge = true,
  drawerOpen = false,
  workshopPanels,
  activeWorkshopPanelId = null,
  showModelSetup = false,
  modelSetupOpen = false,
  onSelectModelSetup,
  onSelectHome,
  onSelectAtlas,
  onSelectCharacter,
  onHoverCharacter,
  onRequestOpenDrawer,
  onSelectLounge,
  onSelectWorkshop,
  onSelectWorkshopPanel,
  onOpenWorkshopHover,
  renderWorkshopPanelIcon,
  onSelectMemory,
  onSelectSettings,
  t: providedT,
  className,
}: ApsisLeftRailProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const resolvedWorkshopPanels = workshopPanels ?? []
  const showWorkshop =
    resolvedWorkshopPanels.length > 0 ||
    activeId === 'workshop' ||
    onSelectWorkshop !== undefined ||
    onSelectWorkshopPanel !== undefined

  const navRef = useRef<HTMLElement | null>(null)
  const indicatorRef = useRef<HTMLDivElement | null>(null)
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const workshopAnchorRef = useRef<HTMLDivElement | null>(null)
  const workshopPopoverRef = useRef<HTMLDivElement | null>(null)
  const workshopItemRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const [workshopShiftY, setWorkshopShiftY] = useState(0)
  const workshopCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevIndicatorLocalRectRef = useRef<FlipRectLike | null>(null)
  const lastPointerPosRef = useRef<{ readonly x: number; readonly y: number } | null>(null)
  const [indicatorTop, setIndicatorTop] = useState<number | null>(null)
  const [workshopOpen, setWorkshopOpen] = useState(false)

  const clearWorkshopCloseTimer = useCallback(() => {
    if (workshopCloseTimerRef.current !== null) {
      clearTimeout(workshopCloseTimerRef.current)
      workshopCloseTimerRef.current = null
    }
  }, [])

  const openWorkshopCard = useCallback(() => {
    clearWorkshopCloseTimer()
    if (resolvedWorkshopPanels.length === 0) return
    setWorkshopOpen(true)
    onOpenWorkshopHover?.()
  }, [clearWorkshopCloseTimer, resolvedWorkshopPanels.length, onOpenWorkshopHover])

  const closeWorkshopCardImmediate = useCallback(() => {
    clearWorkshopCloseTimer()
    setWorkshopOpen(false)
  }, [clearWorkshopCloseTimer])

  const scheduleCloseWorkshopCard = useCallback(() => {
    clearWorkshopCloseTimer()
    workshopCloseTimerRef.current = setTimeout(() => {
      workshopCloseTimerRef.current = null
      setWorkshopOpen(false)
    }, WORKSHOP_CLOSE_DELAY_MS)
  }, [clearWorkshopCloseTimer])

  useEffect(() => {
    return () => {
      clearWorkshopCloseTimer()
    }
  }, [clearWorkshopCloseTimer])

  useEffect(() => {
    if (resolvedWorkshopPanels.length === 0 && workshopOpen) {
      closeWorkshopCardImmediate()
    }
  }, [resolvedWorkshopPanels.length, workshopOpen, closeWorkshopCardImmediate])

  useEffect(() => {
    if (!workshopOpen) {
      setWorkshopShiftY(0)
      return
    }
    if (typeof window === 'undefined') return
    const anchorEl = workshopAnchorRef.current
    const popoverEl = workshopPopoverRef.current
    if (!anchorEl || !popoverEl) return
    const anchorRect = anchorEl.getBoundingClientRect()
    const popRect = popoverEl.getBoundingClientRect()
    const vh = window.innerHeight || 0
    if (vh <= 0 || popRect.height <= 0) return
    const margin = 12
    const centeredCenterY = anchorRect.top + anchorRect.height / 2
    const naturalTop = centeredCenterY - popRect.height / 2
    const naturalBottom = centeredCenterY + popRect.height / 2
    let shift = 0
    if (naturalBottom > vh - margin) {
      shift -= naturalBottom - (vh - margin)
    }
    if (naturalTop + shift < margin) {
      shift += margin - (naturalTop + shift)
    }
    const rounded = Math.round(shift)
    setWorkshopShiftY(prev => (prev === rounded ? prev : rounded))
  }, [workshopOpen, resolvedWorkshopPanels.length])

  useEffect(() => {
    if (!workshopOpen || typeof document === 'undefined') return
    const handlePointerDownOutside = (event: Event): void => {
      const target = event.target as Node | null
      if (!target) return
      if (workshopAnchorRef.current?.contains(target)) return
      closeWorkshopCardImmediate()
    }
    const handleEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeWorkshopCardImmediate()
      buttonRefs.current.get('workshop')?.focus()
    }
    document.addEventListener('pointerdown', handlePointerDownOutside, true)
    document.addEventListener('keydown', handleEscape, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside, true)
      document.removeEventListener('keydown', handleEscape, true)
    }
  }, [workshopOpen, closeWorkshopCardImmediate])

  const setButtonRef = useCallback(
    (id: string) => (el: HTMLButtonElement | null) => {
      if (el) {
        buttonRefs.current.set(id, el)
      } else {
        buttonRefs.current.delete(id)
      }
    },
    [],
  )

  useIsomorphicLayoutEffect(() => {
    const navEl = navRef.current
    const activeBtn = buttonRefs.current.get(activeId)
    if (!navEl || !activeBtn) {
      setIndicatorTop(null)
      prevIndicatorLocalRectRef.current = null
      return
    }

    const navRect = navEl.getBoundingClientRect()
    const btnRect = activeBtn.getBoundingClientRect()
    const hasMeasuredLayout = btnRect.height > 0 && navRect.height > 0
    const nextTop = hasMeasuredLayout
      ? btnRect.top - navRect.top
      : activeBtn.offsetTop

    setIndicatorTop(nextTop)

    const indicatorEl = indicatorRef.current
    const prevLocalRect = prevIndicatorLocalRectRef.current
    // Measure in nav-local coordinates so centered nav height changes (e.g. async character load)
    // do not trigger spurious viewport-space FLIP jumps.
    const nextLocalRect: FlipRectLike = {
      left: hasMeasuredLayout ? btnRect.left - navRect.left : 0,
      top: nextTop,
      width: btnRect.width,
      height: btnRect.height,
    }
    prevIndicatorLocalRectRef.current = nextLocalRect

    if (indicatorEl && prevLocalRect && hasMeasuredLayout) {
      animateFlipSlot(indicatorEl, 'rail-indicator', prevLocalRect, nextLocalRect, 'snappy')
    } else if (indicatorEl) {
      indicatorEl.style.transform = ''
    }
  }, [activeId, characters.length, showLounge, showWorkshop, showModelSetup])

  useEffect(() => {
    return () => {
      cancelSpringSlot(indicatorRef.current)
    }
  }, [])

  const orderedIds = useMemo<readonly string[]>(() => {
    const list: string[] = []
    if (showModelSetup) list.push('setup-model')
    list.push('home', 'atlas')
    for (const ch of characters) {
      list.push(`character:${ch.agentId}`)
    }
    if (showLounge) list.push('lounge')
    if (showWorkshop) list.push('workshop')
    list.push('memory', 'settings')
    return list
  }, [showModelSetup, characters, showLounge, showWorkshop])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const target = event.target as HTMLElement | null
      const currentKey = target?.getAttribute('data-apsis-rail-id')
      if (!currentKey) return
      if (currentKey === 'workshop' && event.key === 'ArrowRight' && resolvedWorkshopPanels.length > 0) {
        event.preventDefault()
        openWorkshopCard()
        const firstId = resolvedWorkshopPanels[0]?.id
        if (firstId) {
          queueMicrotask(() => {
            workshopItemRefs.current.get(firstId)?.focus()
          })
        }
        return
      }
      const idx = orderedIds.indexOf(currentKey)
      if (idx === -1) return

      let nextIdx = -1
      if (event.key === 'ArrowDown') {
        nextIdx = (idx + 1) % orderedIds.length
      } else if (event.key === 'ArrowUp') {
        nextIdx = (idx - 1 + orderedIds.length) % orderedIds.length
      } else if (event.key === 'Home') {
        nextIdx = 0
      } else if (event.key === 'End') {
        nextIdx = orderedIds.length - 1
      } else {
        return
      }

      event.preventDefault()
      const nextId = orderedIds[nextIdx]
      if (nextId) {
        buttonRefs.current.get(nextId)?.focus()
      }
    },
    [orderedIds, resolvedWorkshopPanels, openWorkshopCard],
  )

  const handleWorkshopPopoverKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (resolvedWorkshopPanels.length === 0) return
      const target = event.target as HTMLElement | null
      const currentPanelId = target?.getAttribute('data-apsis-workshop-item')
      const idx = currentPanelId
        ? resolvedWorkshopPanels.findIndex(panel => panel.id === currentPanelId)
        : -1

      if (event.key === 'ArrowLeft' || event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeWorkshopCardImmediate()
        buttonRefs.current.get('workshop')?.focus()
        return
      }

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        const nextIdx =
          idx === -1
            ? 0
            : (idx + delta + resolvedWorkshopPanels.length) % resolvedWorkshopPanels.length
        const nextPanel = resolvedWorkshopPanels[nextIdx]
        if (nextPanel) {
          workshopItemRefs.current.get(nextPanel.id)?.focus()
        }
      }
    },
    [resolvedWorkshopPanels, closeWorkshopCardImmediate],
  )

  const handleCharacterClick = useCallback(
    (char: NavigationCharacterItem) => {
      const itemId: LeftRailActiveId = `character:${char.agentId}`
      if (activeId === itemId) {
        onRequestOpenDrawer?.(char.agentId)
      } else {
        onSelectCharacter?.(char.agentId, char.latestSessionId)
      }
    },
    [activeId, onRequestOpenDrawer, onSelectCharacter],
  )

  return (
    <nav
      ref={navRef}
      className={cx(css.rail, css.glass, className)}
      aria-label={t('brand.title')}
      data-apsis-left-rail="true"
      data-apsis-rail-active={activeId}
      onKeyDown={handleKeyDown}
      onPointerDown={event => {
        if (event.pointerType === 'mouse') {
          lastPointerPosRef.current = { x: event.clientX, y: event.clientY }
        }
      }}
      onPointerLeave={event => {
        if (event.pointerType === 'mouse') {
          lastPointerPosRef.current = null
        }
      }}
    >
      <div
        ref={indicatorRef}
        className={cx(css.indicator, indicatorTop !== null && css.indicatorVisible)}
        data-apsis-rail-indicator="true"
        aria-hidden="true"
        style={indicatorTop !== null ? { top: `${indicatorTop}px` } : undefined}
      />

      {/* Prominent zero-model setup dock (only visible while 0 usable models are configured) */}
      {showModelSetup && (
        <button
          ref={setButtonRef('setup-model')}
          type="button"
          className={cx(
            css.railBtn,
            css.setupModelBtn,
            !modelSetupOpen && css.setupModelBtnDocked,
          )}
          data-apsis-rail-id="setup-model"
          data-apsis-setup-open={modelSetupOpen ? 'true' : 'false'}
          aria-label={t('onboarding.rail.tooltip')}
          aria-expanded={modelSetupOpen}
          title={t('onboarding.rail.tooltip')}
          onClick={() => {
            closeWorkshopCardImmediate()
            onSelectModelSetup?.()
          }}
        >
          {MODEL_SETUP_ICON}
          {!modelSetupOpen && <span className={css.setupModelDot} aria-hidden="true" />}
        </button>
      )}

      {/* Top zone: New Session (+) & Atlas seam */}
      <button
        ref={setButtonRef('home')}
        type="button"
        className={cx(css.railBtn, activeId === 'home' && css.railBtnActive)}
        data-apsis-rail-id="home"
        aria-label={t('rail.newSession')}
        aria-current={activeId === 'home' ? 'page' : undefined}
        title={t('rail.newSession')}
        onClick={() => {
          closeWorkshopCardImmediate()
          onSelectHome?.()
        }}
      >
        {NEW_SESSION_PLUS_ICON}
      </button>

      <button
        ref={setButtonRef('atlas')}
        type="button"
        className={cx(css.railBtn, activeId === 'atlas' && css.railBtnActive)}
        data-apsis-rail-id="atlas"
        aria-label={t('rail.atlas')}
        aria-current={activeId === 'atlas' ? 'page' : undefined}
        title={t('rail.atlas')}
        onClick={() => {
          closeWorkshopCardImmediate()
          onSelectAtlas?.()
        }}
      >
        {ATLAS_ICON}
      </button>

      <div className={css.divider} role="separator" aria-orientation="horizontal" />

      {/* Middle zone: Characters with 4-state presence dots + Lounge */}
      <div className={css.characterZone} role="group" aria-label={t('home.whosHome.title')}>
        {characters.map((char, index) => {
          const itemId: LeftRailActiveId = `character:${char.agentId}`
          const isActive = activeId === itemId
          const isRunningOrb = char.presence === 'busy'
          const statusText = t(presenceLocaleKey(char.presence))
          const fullLabel = `${char.displayName} · ${statusText}`
          const avatarStyle: CSSProperties | undefined = char.accentColor
            ? ({ '--apsis-char-accent': char.accentColor } as CSSProperties)
            : undefined

          return (
            <button
              key={char.agentId}
              ref={setButtonRef(itemId)}
              type="button"
              className={cx(css.railBtn, isActive && css.railBtnActive)}
              data-apsis-rail-id={itemId}
              data-apsis-character-id={char.agentId}
              data-apsis-presence={char.presence}
              aria-label={fullLabel}
              aria-current={isActive ? 'page' : undefined}
              aria-expanded={isActive ? drawerOpen : undefined}
              title={fullLabel}
              onClick={() => {
                closeWorkshopCardImmediate()
                handleCharacterClick(char)
              }}
              onPointerEnter={event => {
                if (event.pointerType === 'mouse') {
                  closeWorkshopCardImmediate()
                  const prev = lastPointerPosRef.current
                  const moved =
                    prev === null || prev.x !== event.clientX || prev.y !== event.clientY
                  lastPointerPosRef.current = { x: event.clientX, y: event.clientY }
                  if (moved) {
                    ;(onHoverCharacter ?? onRequestOpenDrawer)?.(char.agentId)
                  }
                }
              }}
            >
              <span
                className={css.avatar}
                data-running={isRunningOrb ? 'true' : 'false'}
                style={avatarStyle}
              >
                <span className={cx(css.avatarClip, char.accentColor && css.avatarTinted)}>
                  <span className={css.staticFace} aria-hidden="true">
                    {isImageAvatar(char.avatar) ? (
                      <img
                        src={char.avatar}
                        alt=""
                        className={css.avatarImg}
                      />
                    ) : (
                      <span className={css.avatarText}>
                        {renderPresetAvatarIcon(char.avatar, { size: 20 }) ??
                          avatarGlyph(char.displayName, char.avatar)}
                      </span>
                    )}
                  </span>
                  <span className={css.orbLayer} aria-hidden="true">
                    <ApsisThinkingOrb
                      active={isRunningOrb}
                      state="solving"
                      palette="warm-white"
                      size={42}
                      phaseOffset={index * 1.9}
                      aria-label={fullLabel}
                    />
                  </span>
                </span>
                <span
                  className={css.presenceDot}
                  data-presence={char.presence}
                  aria-hidden="true"
                />
              </span>
            </button>
          )
        })}

        {showLounge && (
          <button
            ref={setButtonRef('lounge')}
            type="button"
            className={cx(css.railBtn, activeId === 'lounge' && css.railBtnActive)}
            data-apsis-rail-id="lounge"
            aria-label={t('rail.lounge')}
            aria-current={activeId === 'lounge' ? 'page' : undefined}
            title={t('rail.lounge')}
            onClick={() => {
              closeWorkshopCardImmediate()
              onSelectLounge?.()
            }}
          >
            {LOUNGE_ICON}
          </button>
        )}
      </div>

      <div className={css.divider} role="separator" aria-orientation="horizontal" />

      {/* Bottom zone: Workshop (dynamic panellist hover card) + Memory & Profiles + Settings */}
      {showWorkshop && (
        <div
          ref={workshopAnchorRef}
          className={css.workshopAnchor}
          onPointerEnter={event => {
            if (event.pointerType === 'mouse') {
              openWorkshopCard()
            }
          }}
          onPointerLeave={event => {
            if (event.pointerType === 'mouse') {
              scheduleCloseWorkshopCard()
            }
          }}
        >
          <button
            ref={setButtonRef('workshop')}
            type="button"
            className={cx(css.railBtn, activeId === 'workshop' && css.railBtnActive)}
            data-apsis-rail-id="workshop"
            aria-label={t('rail.workshop')}
            aria-current={activeId === 'workshop' ? 'page' : undefined}
            aria-haspopup={resolvedWorkshopPanels.length > 0 ? 'menu' : undefined}
            aria-expanded={resolvedWorkshopPanels.length > 0 ? workshopOpen : undefined}
            title={t('rail.workshop')}
            onClick={() => {
              closeWorkshopCardImmediate()
              if (onSelectWorkshop) {
                onSelectWorkshop()
              } else if (resolvedWorkshopPanels[0]) {
                onSelectWorkshopPanel?.(resolvedWorkshopPanels[0].id)
              }
            }}
          >
            {WORKSHOP_ICON}
          </button>

          {resolvedWorkshopPanels.length > 0 && (
            <div
              ref={workshopPopoverRef}
              className={cx(
                css.workshopPopover,
                css.glass,
                workshopOpen && css.workshopPopoverOpen,
              )}
              style={
                workshopShiftY !== 0
                  ? ({ '--workshop-shift-y': `${workshopShiftY}px` } as CSSProperties)
                  : undefined
              }
              role={workshopOpen ? 'menu' : undefined}
              aria-label={t('rail.workshopMenuLabel')}
              data-apsis-workshop-popover={workshopOpen ? 'open' : 'closed'}
              aria-hidden={!workshopOpen || undefined}
              onKeyDown={handleWorkshopPopoverKeyDown}
            >
              <div className={css.workshopHoverBridge} aria-hidden="true" />
              <div className={css.workshopHeader}>{t('rail.workshop')}</div>
              <div className={css.workshopList}>
                {resolvedWorkshopPanels.map(panel => {
                  const isPanelActive =
                    activeId === 'workshop' && activeWorkshopPanelId === panel.id
                  const fallbackIcon = (
                    <WorkshopPanelFallbackIcon
                      panelId={panel.id}
                      className={css.workshopFallbackIcon}
                    />
                  )
                  const renderedIcon =
                    panel.hasPanellistIcon && renderWorkshopPanelIcon
                      ? renderWorkshopPanelIcon(panel.id, isPanelActive, 16, fallbackIcon)
                      : fallbackIcon
                  return (
                    <button
                      key={panel.id}
                      ref={el => {
                        if (el) {
                          workshopItemRefs.current.set(panel.id, el)
                        } else {
                          workshopItemRefs.current.delete(panel.id)
                        }
                      }}
                      type="button"
                      role="menuitem"
                      tabIndex={workshopOpen ? 0 : -1}
                      className={cx(
                        css.workshopItem,
                        isPanelActive && css.workshopItemActive,
                      )}
                      data-apsis-workshop-item={panel.id}
                      aria-current={isPanelActive ? 'page' : undefined}
                      onClick={() => {
                        closeWorkshopCardImmediate()
                        onSelectWorkshopPanel?.(panel.id)
                      }}
                    >
                      <span className={css.workshopItemIcon} aria-hidden="true">
                        {renderedIcon ?? fallbackIcon}
                      </span>
                      <span className={css.workshopItemLabel}>{panel.label}</span>
                      {isPanelActive && (
                        <span className={css.workshopActiveDot} aria-hidden="true" />
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}

      <button
        ref={setButtonRef('memory')}
        type="button"
        className={cx(css.railBtn, activeId === 'memory' && css.railBtnActive)}
        data-apsis-rail-id="memory"
        aria-label={t('rail.memory')}
        aria-current={activeId === 'memory' ? 'page' : undefined}
        title={t('rail.memory')}
        onClick={() => {
          closeWorkshopCardImmediate()
          onSelectMemory?.()
        }}
      >
        {MEMORY_ICON}
      </button>

      <button
        ref={setButtonRef('settings')}
        type="button"
        className={cx(css.railBtn, activeId === 'settings' && css.railBtnActive)}
        data-apsis-rail-id="settings"
        aria-label={t('rail.settings')}
        aria-current={activeId === 'settings' ? 'page' : undefined}
        title={t('rail.settings')}
        onClick={() => {
          closeWorkshopCardImmediate()
          onSelectSettings?.()
        }}
      >
        {SETTINGS_ICON}
      </button>
    </nav>
  )
}
