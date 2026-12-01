import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { usePrefersReducedMotion } from '../fx/reduced-motion.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import readingStyles from './PrismReading.module.css'
import styles from './ApsisEdgeOutline.module.css'

/** Minimum effective conversation turns required before the edge outline appears. */
export const MIN_EDGE_OUTLINE_TURNS = 3

/** Default champagne sonar pulse cleanup window matching `--apsis-sonar-dur` (720ms). */
export const SONAR_PULSE_DURATION_MS = 720

const BLOCKED_SHORTCUT_ANCESTOR_SELECTOR =
  '.xterm, [data-terminal], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], [data-apsis-popover="true"]'
const OPEN_MODAL_DOCUMENT_SELECTOR =
  '[aria-modal="true"], [role="alertdialog"], [data-apsis-popover="true"]'

export interface EdgeOutlineTurnItem {
  readonly turn: number
  readonly anchorKey?: string
  readonly prompt: string
}

/**
 * Guards global `Alt+ArrowUp` / `Alt+ArrowDown` turn navigation against IME composition,
 * open modals/popovers/menus, and `.xterm` terminal widgets.
 */
export function shouldHandleEdgeOutlineShortcut(
  event: KeyboardEvent,
  doc?: Document | null,
): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false
  if (event.isComposing || event.keyCode === 229) return false

  const target = event.target as Element | null
  if (target && typeof target.closest === 'function') {
    if (target.closest(BLOCKED_SHORTCUT_ANCESTOR_SELECTOR) !== null) {
      return false
    }
  }

  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null)
  if (targetDoc) {
    const activeEl = targetDoc.activeElement as Element | null
    if (activeEl && typeof activeEl.closest === 'function') {
      if (activeEl.closest(BLOCKED_SHORTCUT_ANCESTOR_SELECTOR) !== null) {
        return false
      }
    }
    if (
      typeof targetDoc.querySelector === 'function' &&
      targetDoc.querySelector(OPEN_MODAL_DOCUMENT_SELECTOR) !== null
    ) {
      return false
    }
  }

  return true
}

/**
 * Triggers a single transient champagne sonar pulse on `targetEl` and returns a disposer
 * that cleans up both class and `data-apsis-sonar` attribute.
 */
export function triggerTurnSonarPulse(
  targetEl: HTMLElement | null | undefined,
  options: { readonly reducedMotion?: boolean; readonly durationMs?: number } = {},
): () => void {
  if (!targetEl) return () => {}
  const sonarClass = readingStyles.sonarPulse
  const durationMs = options.reducedMotion ? 0 : (options.durationMs ?? SONAR_PULSE_DURATION_MS)

  if (sonarClass) {
    targetEl.classList.remove(sonarClass)
  }
  targetEl.removeAttribute('data-apsis-sonar')
  // Restart keyframe cleanly on repeated jumps to the same turn.
  void targetEl.offsetWidth

  targetEl.setAttribute('data-apsis-sonar', 'true')
  if (sonarClass) {
    targetEl.classList.add(sonarClass)
  }

  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (sonarClass) {
      targetEl.classList.remove(sonarClass)
    }
    targetEl.removeAttribute('data-apsis-sonar')
  }

  let timer: ReturnType<typeof setTimeout> | null = setTimeout(
    cleanup,
    Math.max(16, durationMs || 180),
  )

  return cleanup
}

export interface ApsisEdgeOutlineProps {
  readonly items: readonly EdgeOutlineTurnItem[]
  /** Controlled active turn number; falls back to internal tracking when omitted. */
  readonly activeTurn?: number
  /** Optional scroll container used to resolve turn DOM elements and observe visibility. */
  readonly scrollContainer?: HTMLElement | null
  /** Optional resolver mapping a turn item to its DOM element for smooth scrolling & sonar pulse. */
  readonly resolveTurnElement?: (item: EdgeOutlineTurnItem, index: number) => HTMLElement | null
  /** Invoked whenever the user clicks a turn or jumps via `Alt+ArrowUp` / `Alt+ArrowDown`. */
  readonly onJumpToTurn?: (item: EdgeOutlineTurnItem, index: number) => void
  /** Enable global `Alt+ArrowUp/Down` listener. Default: `true`. */
  readonly enableKeyboardShortcut?: boolean
  readonly reducedMotion?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

function escapeAttributeValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
}

function defaultResolveTurnElement(
  item: EdgeOutlineTurnItem,
  scrollContainer?: HTMLElement | null,
): HTMLElement | null {
  const root: ParentNode | null =
    scrollContainer ?? (typeof document !== 'undefined' ? document : null)
  if (!root || typeof root.querySelector !== 'function') return null
  if (item.anchorKey) {
    const escapedKey = escapeAttributeValue(item.anchorKey)
    const byAnchor =
      root.querySelector<HTMLElement>(`[data-chat-anchor-key="${escapedKey}"]`) ??
      root.querySelector<HTMLElement>(`[data-anchor-key="${escapedKey}"]`) ??
      root.querySelector<HTMLElement>(`[data-turn-anchor="${escapedKey}"]`)
    if (byAnchor) return byAnchor
  }
  const turnVal = String(item.turn)
  // Prefer DSH live user-row / non-tail chat turn markers; never jump to `[data-turn-tail]`.
  return (
    root.querySelector<HTMLElement>(`[data-chat-flow-kind="user"][data-chat-turn="${turnVal}"]`) ??
    root.querySelector<HTMLElement>(
      `[data-chat-turn="${turnVal}"]:not([data-chat-flow-kind="turn-tail"])`,
    ) ??
    root.querySelector<HTMLElement>(`[data-turn="${turnVal}"]`)
  )
}

/**
 * Quiet reading-column edge outline with hover/focus crystal-glass turn directory,
 * global `Alt+↑/↓` navigation (safely bypassing IME/modals/`.xterm`), and transient
 * `--apsis-sonar-dur` champagne sonar pulse highlight. Hidden when turns `< 3`.
 */
export function ApsisEdgeOutline({
  items,
  activeTurn,
  scrollContainer,
  resolveTurnElement,
  onJumpToTurn,
  enableKeyboardShortcut = true,
  reducedMotion: reducedMotionOverride,
  t: providedT,
  className,
}: ApsisEdgeOutlineProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const reducedMotion = usePrefersReducedMotion(reducedMotionOverride)
  const sonarCleanupRef = useRef<(() => void) | null>(null)

  const [internalIndex, setInternalIndex] = useState<number>(() =>
    Math.max(0, items.length - 1),
  )
  const [hoverOpen, setHoverOpen] = useState(false)

  const controlledIndex = useMemo(() => {
    if (activeTurn === undefined) return -1
    return items.findIndex(item => item.turn === activeTurn)
  }, [items, activeTurn])

  const activeIndex =
    controlledIndex >= 0
      ? controlledIndex
      : Math.max(0, Math.min(items.length - 1, internalIndex))

  const activeIndexRef = useRef(activeIndex)
  activeIndexRef.current = activeIndex

  const itemsRef = useRef(items)
  itemsRef.current = items

  useEffect(() => {
    setInternalIndex(prev => Math.max(0, Math.min(items.length - 1, prev)))
  }, [items.length])

  useEffect(() => {
    return () => {
      sonarCleanupRef.current?.()
      sonarCleanupRef.current = null
    }
  }, [])

  const jumpToIndex = useCallback(
    (targetIndex: number) => {
      const list = itemsRef.current
      if (list.length === 0) return
      const clamped = Math.max(0, Math.min(list.length - 1, targetIndex))
      const item = list[clamped]
      if (!item) return

      setInternalIndex(clamped)
      activeIndexRef.current = clamped

      const targetEl = resolveTurnElement
        ? resolveTurnElement(item, clamped)
        : defaultResolveTurnElement(item, scrollContainer)

      if (targetEl) {
        if (typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({
            behavior: reducedMotion ? 'auto' : 'smooth',
            block: 'center',
          })
        }
        sonarCleanupRef.current?.()
        sonarCleanupRef.current = triggerTurnSonarPulse(targetEl, { reducedMotion })
      }

      onJumpToTurn?.(item, clamped)
    },
    [resolveTurnElement, scrollContainer, reducedMotion, onJumpToTurn],
  )

  // Observe visible turns inside `scrollContainer` when `activeTurn` is uncontrolled.
  useEffect(() => {
    if (activeTurn !== undefined || items.length < MIN_EDGE_OUTLINE_TURNS) return
    if (!scrollContainer || typeof IntersectionObserver === 'undefined') return

    const indexByEl = new Map<Element, number>()
    const visibleIndices = new Set<number>()

    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const idx = indexByEl.get(entry.target)
          if (idx === undefined) continue
          if (entry.isIntersecting) visibleIndices.add(idx)
          else visibleIndices.delete(idx)
        }
        if (visibleIndices.size > 0) {
          const topmost = Math.min(...visibleIndices)
          setInternalIndex(topmost)
        }
      },
      { root: scrollContainer, threshold: 0.25 },
    )

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (!item) continue
      const el = resolveTurnElement
        ? resolveTurnElement(item, i)
        : defaultResolveTurnElement(item, scrollContainer)
      if (el) {
        indexByEl.set(el, i)
        observer.observe(el)
      }
    }

    return () => {
      observer.disconnect()
    }
  }, [activeTurn, items, scrollContainer, resolveTurnElement])

  // Global Alt+ArrowUp / Alt+ArrowDown sonar jump shortcut
  useEffect(() => {
    if (!enableKeyboardShortcut || items.length < MIN_EDGE_OUTLINE_TURNS) return
    if (typeof window === 'undefined') return

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!shouldHandleEdgeOutlineShortcut(event, document)) return
      const delta = event.key === 'ArrowUp' ? -1 : 1
      const nextIdx = Math.max(
        0,
        Math.min(itemsRef.current.length - 1, activeIndexRef.current + delta),
      )
      event.preventDefault()
      jumpToIndex(nextIdx)
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [enableKeyboardShortcut, items.length, jumpToIndex])

  if (items.length < MIN_EDGE_OUTLINE_TURNS) {
    return null
  }

  const zoneClass = className ? `${styles.zone} ${className}` : styles.zone

  return (
    <nav
      className={zoneClass}
      aria-label={t('outline.title')}
      data-apsis-edge-outline="true"
      data-turn-count={items.length}
      data-active-index={activeIndex}
      data-open={hoverOpen ? 'true' : 'false'}
      onMouseEnter={() => setHoverOpen(true)}
      onMouseLeave={() => setHoverOpen(false)}
    >
      <div className={styles.ticksRail} data-apsis-outline-ticks="true">
        {items.map((item, idx) => {
          const isActive = idx === activeIndex
          const label = item.prompt.trim() || t('outline.turn', { index: idx + 1 })
          return (
            <button
              key={`${item.turn}-${item.anchorKey ?? idx}`}
              type="button"
              className={styles.tickBtn}
              data-apsis-outline-tick={idx}
              data-active={isActive ? 'true' : 'false'}
              aria-label={label}
              aria-current={isActive ? 'location' : undefined}
              onClick={() => jumpToIndex(idx)}
            >
              <span className={styles.tickBar} aria-hidden="true" />
            </button>
          )
        })}
      </div>

      <div
        className={styles.directory}
        role="list"
        aria-label={t('outline.title')}
        data-apsis-outline-directory="true"
      >
        <div className={styles.directoryHeader}>
          <span>{t('outline.title')}</span>
          <span className={styles.shortcutHint}>{t('outline.shortcut')}</span>
        </div>
        {items.map((item, idx) => {
          const isActive = idx === activeIndex
          const label = item.prompt.trim() || t('outline.turn', { index: idx + 1 })
          return (
            <button
              key={`${item.turn}-${item.anchorKey ?? idx}`}
              type="button"
              role="listitem"
              className={styles.outlineItem}
              data-apsis-outline-item={idx}
              data-active={isActive ? 'true' : 'false'}
              aria-current={isActive ? 'location' : undefined}
              onClick={() => jumpToIndex(idx)}
            >
              <span className={styles.itemIndex}>{`${idx + 1}.`}</span>
              <span className={styles.itemPrompt}>{label}</span>
            </button>
          )
        })}
      </div>
    </nav>
  )
}
