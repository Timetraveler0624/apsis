import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from 'react'
import { type OrbSize, ThinkingOrb } from 'thinking-orbs'
import styles from './ApsisThinkingOrb.module.css'
import { usePrefersReducedMotion } from './reduced-motion.js'
import {
  APSIS_THINKING_ORB_DEFAULTS,
  type ApsisOrbPalette,
  type ApsisOrbState,
} from './stage.js'

const PALETTE_TOKENS: Readonly<Record<ApsisOrbPalette, string>> = {
  'warm-white': '--apsis-orb-warm-white',
  champagne: '--apsis-orb-champagne',
  slate: '--apsis-orb-slate',
}

const DEFAULT_MATRICES: Readonly<Record<ApsisOrbPalette, string>> = {
  'warm-white': '0.9216 0 0 0 0  0 0.9137 0 0 0  0 0 0.8902 0 0  0 0 0 1 0',
  champagne: '0.8235 0 0 0 0  0 0.7725 0 0 0  0 0 0.6745 0 0  0 0 0 1 0',
  slate: '0.6706 0 0 0 0  0 0.7020 0 0 0  0 0 0.7529 0 0  0 0 0 1 0',
}

/** Maps arbitrary rendered size (e.g. locked 22px compact step size) to a valid thinking-orbs preset (`20 | 64`). */
export function resolveOrbPresetSize(size: number): OrbSize {
  return size >= 42 ? 64 : 20
}

function readTokenRgbMatrix(tokenName: string, host: Element | null): string | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null
  const parent = host ?? document.documentElement
  const probe = document.createElement('span')
  probe.style.color = `var(${tokenName})`
  probe.style.display = 'none'
  parent.appendChild(probe)
  const computed = window.getComputedStyle(probe).color
  probe.remove()
  const match = computed.match(/(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/)
  if (!match) return null
  const r = Math.min(1, Number.parseFloat(match[1] ?? '235') / 255)
  const g = Math.min(1, Number.parseFloat(match[2] ?? '233') / 255)
  const b = Math.min(1, Number.parseFloat(match[3] ?? '227') / 255)
  return `${r.toFixed(4)} 0 0 0 0  0 ${g.toFixed(4)} 0 0 0  0 0 ${b.toFixed(4)} 0 0  0 0 0 1 0`
}

export interface ApsisThinkingOrbProps {
  /** Renders active orb ONLY when `true`; returns `null` when `false` (zero idle rAF). */
  readonly active?: boolean
  /** Orb animation state. Locked default: `'solving'`. */
  readonly state?: ApsisOrbState
  /** Token-derived ink palette. Locked default: `'warm-white'`. */
  readonly palette?: ApsisOrbPalette
  /** Rendered diameter in CSS px. Locked single-chat step default: `22`. */
  readonly size?: number
  /** Speed multiplier on top of preset speed. Locked default: `1`. */
  readonly speed?: number
  /** Explicit reduced-motion override; defaults to `(prefers-reduced-motion: reduce)`. */
  readonly reducedMotion?: boolean
  readonly className?: string
  readonly 'aria-label'?: string
}

type OrbCssVars = CSSProperties & Record<`--${string}`, string | number>

export function ApsisThinkingOrb({
  active = true,
  state = APSIS_THINKING_ORB_DEFAULTS.state,
  palette = APSIS_THINKING_ORB_DEFAULTS.palette,
  size = APSIS_THINKING_ORB_DEFAULTS.size,
  speed = APSIS_THINKING_ORB_DEFAULTS.speed,
  reducedMotion: reducedMotionOverride,
  className,
  'aria-label': ariaLabel,
}: ApsisThinkingOrbProps) {
  const reducedMotion = usePrefersReducedMotion(reducedMotionOverride)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const rawId = useId()
  const filterId = useMemo(() => `apsis-orb-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId])
  const [matrix, setMatrix] = useState<string>(() => DEFAULT_MATRICES[palette])

  useEffect(() => {
    if (!active) return
    const tokenName = PALETTE_TOKENS[palette]
    const sync = () => {
      const resolved = readTokenRgbMatrix(tokenName, wrapRef.current)
      setMatrix(resolved ?? DEFAULT_MATRICES[palette])
    }
    sync()
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-apsis-theme', 'class', 'style'],
    })
    return () => observer.disconnect()
  }, [active, palette])

  if (!active) {
    return null
  }

  const presetSize = resolveOrbPresetSize(size)
  const wrapStyle: OrbCssVars =
    size === APSIS_THINKING_ORB_DEFAULTS.size
      ? { filter: reducedMotion ? undefined : `url(#${filterId})` }
      : {
          '--apsis-orb-render-size': `${size}px`,
          filter: reducedMotion ? undefined : `url(#${filterId})`,
        }

  return (
    <span
      ref={wrapRef}
      className={className ? `${styles.wrap} ${className}` : styles.wrap}
      data-apsis-orb="true"
      data-apsis-orb-state={state}
      data-apsis-orb-palette={palette}
      data-apsis-orb-size={size}
      data-apsis-reduced-motion={reducedMotion ? 'true' : 'false'}
      style={wrapStyle}
    >
      {reducedMotion ? (
        <span
          className={styles.staticDot}
          role="img"
          aria-label={ariaLabel ?? state}
        />
      ) : (
        <>
          <svg width="0" height="0" aria-hidden="true" className={styles.filterDefs}>
            <defs>
              <filter id={filterId} colorInterpolationFilters="sRGB">
                <feColorMatrix type="matrix" values={matrix} />
              </filter>
            </defs>
          </svg>
          <ThinkingOrb
            state={state}
            size={presetSize}
            theme="dark"
            speed={speed}
            paused={false}
            aria-label={ariaLabel}
            className={styles.orbCanvas}
            style={{ width: '100%', height: '100%' }}
          />
        </>
      )}
    </span>
  )
}
