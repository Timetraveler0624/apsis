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
import { animateFlipSlot, cancelSpringSlot, type FlipRectLike } from '../motion/springEngine.js'
import type { NavigationCharacterItem } from './session-model.js'
import css from './ApsisLeftRail.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export type LeftRailSystemTarget = 'home' | 'atlas' | 'lounge' | 'memory' | 'settings'

export type LeftRailActiveId = LeftRailSystemTarget | `character:${string}`

export interface ApsisLeftRailProps {
  /** Active rail target (`'home' | 'atlas' | 'lounge' | 'memory' | 'settings' | 'character:<agentId>'`). */
  readonly activeId: LeftRailActiveId
  /** Character entries with live 4-state presence (`busy` | `awake` | `solo` | `sleep`). */
  readonly characters: readonly NavigationCharacterItem[]
  /** Whether to show the multi-agent Lounge entry below characters (default `true`). */
  readonly showLounge?: boolean
  /** Whether the session drawer is currently open (used for `aria-expanded` on active character). */
  readonly drawerOpen?: boolean
  readonly onSelectHome?: () => void
  readonly onSelectAtlas?: () => void
  /** Clicking a character jumps straight to their latest session (or toggles drawer when already focused). */
  readonly onSelectCharacter?: (agentId: string, latestSessionId: string | null) => void
  /** Triggered on mouse hover over a character to preview their sessions in the drawer without mutating `activeId`. */
  readonly onHoverCharacter?: (agentId: string) => void
  /** Triggered on re-clicking the active character (or hover fallback if `onHoverCharacter` is omitted). */
  readonly onRequestOpenDrawer?: (agentId: string) => void
  readonly onSelectLounge?: () => void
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
  if (avatar && !isImageAvatar(avatar)) {
    const trimmed = avatar.trim()
    if (trimmed.length > 0) return trimmed.slice(0, 2)
  }
  const clean = displayName.trim()
  return clean.length > 0 ? Array.from(clean)[0] ?? '?' : '?'
}

const HOME_ORBIT_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <ellipse cx="12" cy="12" rx="9" ry="4.5" transform="rotate(-24 12 12)" />
    <circle cx="12" cy="12" r="1.8" className={css.iconFill} />
    <circle cx="17.8" cy="9.2" r="1.5" className={css.iconWarm} />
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
  onSelectHome,
  onSelectAtlas,
  onSelectCharacter,
  onHoverCharacter,
  onRequestOpenDrawer,
  onSelectLounge,
  onSelectMemory,
  onSelectSettings,
  t: providedT,
  className,
}: ApsisLeftRailProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const navRef = useRef<HTMLElement | null>(null)
  const indicatorRef = useRef<HTMLDivElement | null>(null)
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const prevIndicatorLocalRectRef = useRef<FlipRectLike | null>(null)
  const lastPointerPosRef = useRef<{ readonly x: number; readonly y: number } | null>(null)
  const [indicatorTop, setIndicatorTop] = useState<number | null>(null)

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
  }, [activeId, characters.length, showLounge])

  useEffect(() => {
    return () => {
      cancelSpringSlot(indicatorRef.current)
    }
  }, [])

  const orderedIds = useMemo<readonly string[]>(() => {
    const list: string[] = ['home', 'atlas']
    for (const ch of characters) {
      list.push(`character:${ch.agentId}`)
    }
    if (showLounge) list.push('lounge')
    list.push('memory', 'settings')
    return list
  }, [characters, showLounge])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const target = event.target as HTMLElement | null
      const currentKey = target?.getAttribute('data-apsis-rail-id')
      if (!currentKey) return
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
    [orderedIds],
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
    >
      <div
        ref={indicatorRef}
        className={cx(css.indicator, indicatorTop !== null && css.indicatorVisible)}
        data-apsis-rail-indicator="true"
        aria-hidden="true"
        style={indicatorTop !== null ? { top: `${indicatorTop}px` } : undefined}
      />

      {/* Top zone: Home & Atlas seam */}
      <button
        ref={setButtonRef('home')}
        type="button"
        className={cx(css.railBtn, activeId === 'home' && css.railBtnActive)}
        data-apsis-rail-id="home"
        aria-label={t('rail.home')}
        aria-current={activeId === 'home' ? 'page' : undefined}
        title={t('rail.home')}
        onClick={onSelectHome}
      >
        {HOME_ORBIT_ICON}
      </button>

      <button
        ref={setButtonRef('atlas')}
        type="button"
        className={cx(css.railBtn, activeId === 'atlas' && css.railBtnActive)}
        data-apsis-rail-id="atlas"
        aria-label={t('rail.atlas')}
        aria-current={activeId === 'atlas' ? 'page' : undefined}
        title={t('rail.atlasSoon')}
        onClick={onSelectAtlas}
      >
        {ATLAS_ICON}
      </button>

      <div className={css.divider} role="separator" aria-orientation="horizontal" />

      {/* Middle zone: Characters with 4-state presence dots + Lounge */}
      <div className={css.characterZone} role="group" aria-label={t('home.whosHome.title')}>
        {characters.map(char => {
          const itemId: LeftRailActiveId = `character:${char.agentId}`
          const isActive = activeId === itemId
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
              onClick={() => handleCharacterClick(char)}
              onPointerEnter={event => {
                if (event.pointerType === 'mouse') {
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
                className={cx(css.avatar, char.accentColor && css.avatarTinted)}
                style={avatarStyle}
              >
                {isImageAvatar(char.avatar) ? (
                  <img
                    src={char.avatar}
                    alt=""
                    className={css.avatarImg}
                    aria-hidden="true"
                  />
                ) : (
                  <span className={css.avatarText} aria-hidden="true">
                    {avatarGlyph(char.displayName, char.avatar)}
                  </span>
                )}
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
            onClick={onSelectLounge}
          >
            {LOUNGE_ICON}
          </button>
        )}
      </div>

      <div className={css.divider} role="separator" aria-orientation="horizontal" />

      {/* Bottom zone: Memory & Profiles + Settings */}
      <button
        ref={setButtonRef('memory')}
        type="button"
        className={cx(css.railBtn, activeId === 'memory' && css.railBtnActive)}
        data-apsis-rail-id="memory"
        aria-label={t('rail.memory')}
        aria-current={activeId === 'memory' ? 'page' : undefined}
        title={t('rail.memory')}
        onClick={onSelectMemory}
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
        onClick={onSelectSettings}
      >
        {SETTINGS_ICON}
      </button>
    </nav>
  )
}
