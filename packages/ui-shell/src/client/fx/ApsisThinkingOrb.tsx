import { type CSSProperties, useEffect, useRef, useState } from 'react'
import { MODE_FRAMES, resolvePreset, type OrbFrame, type OrbSize } from 'thinking-orbs/engine'
import { useEffectiveMotionLevel } from '../motion/index.js'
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

const DEFAULT_CSS_COLOR: Readonly<Record<ApsisOrbPalette, string>> = {
  'warm-white': 'var(--apsis-orb-warm-white)',
  champagne: 'var(--apsis-orb-champagne)',
  slate: 'var(--apsis-orb-slate)',
}

const DEFAULT_ORB_LABELS: Readonly<Record<ApsisOrbState, string>> = {
  working: 'Working…',
  searching: 'Searching…',
  solving: 'Solving…',
}

/** Maps arbitrary rendered size to a tuned `thinking-orbs` preset (`20 | 64`). */
export function resolveOrbPresetSize(size: number): OrbSize {
  return size >= 42 ? 64 : 20
}

function readTokenColor(tokenName: string, host: Element | null): string | null {
  if (
    typeof document === 'undefined' ||
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return null
  }
  const parent = host ?? document.documentElement
  if (!parent || typeof parent.appendChild !== 'function') return null
  const probe = document.createElement('span')
  probe.style.color = `var(${tokenName})`
  probe.style.display = 'none'
  parent.appendChild(probe)
  const computed = window.getComputedStyle(probe)?.color?.trim()
  probe.remove()
  return computed && computed.length > 0 ? computed : null
}

function paintTintedOrbFrame(
  ctx: CanvasRenderingContext2D,
  frame: OrbFrame,
  inkColor: string,
  dotBoost: number,
): void {
  const boosted = dotBoost > 1
  if (frame.lines.length > 0) {
    ctx.strokeStyle = inkColor
    for (const line of frame.lines) {
      const baseAlpha = Math.min(1, (line.a ?? 1) * (boosted ? 1.15 : 1))
      const shade = Math.min(1, Math.max(0, 1 - Math.min(1, Math.max(0, line.white))))
      ctx.globalAlpha = Math.min(1, baseAlpha * shade)
      ctx.lineWidth = line.w * (boosted ? 1.12 : 1)
      ctx.beginPath()
      ctx.moveTo(line.x1, line.y1)
      ctx.lineTo(line.x2, line.y2)
      ctx.stroke()
    }
  }
  ctx.fillStyle = inkColor
  for (const dot of frame.dots) {
    const baseAlpha = Math.min(1, (dot.a ?? 1) * (boosted ? 1.18 : 1))
    const c = Math.min(1, Math.max(0, dot.white))
    const shade = Math.min(1, (1 - c) * (boosted ? 1.12 : 1))
    ctx.globalAlpha = Math.min(1, baseAlpha * shade)
    ctx.beginPath()
    ctx.arc(dot.x, dot.y, dot.r * dotBoost, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

export interface ApsisThinkingOrbProps {
  /** Renders active orb ONLY when `true`; returns `null` when `false` (zero idle rAF). */
  readonly active?: boolean
  /** Orb animation state. Locked default: `'solving'`. */
  readonly state?: ApsisOrbState
  /** Token-derived ink palette. Locked default: `'warm-white'`. */
  readonly palette?: ApsisOrbPalette
  /** Rendered diameter in CSS px. Avatar sites pass `42` (rail) or `48` (home). */
  readonly size?: number
  /** Speed multiplier on top of preset speed. Locked default: `1`. */
  readonly speed?: number
  /** 1× clarity dot-radius multiplier. Defaults to `1.28` on 64-scale avatar orbs, `1` on 20-scale. */
  readonly dotBoost?: number
  /** Phase offset in seconds so simultaneous running companion orbs never rotate in lockstep. */
  readonly phaseOffset?: number
  /** Explicit reduced-motion override; defaults to `(prefers-reduced-motion: reduce)` + `motion='off'`. */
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
  dotBoost,
  phaseOffset = 0,
  reducedMotion: reducedMotionOverride,
  className,
  'aria-label': ariaLabel,
}: ApsisThinkingOrbProps) {
  const prefersReduced = usePrefersReducedMotion(reducedMotionOverride)
  const motionLevel = useEffectiveMotionLevel()
  const reducedMotion = reducedMotionOverride ?? (prefersReduced || motionLevel === 'off')

  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [inkColor, setInkColor] = useState<string>(() => DEFAULT_CSS_COLOR[palette])
  const inkColorRef = useRef<string>(inkColor)
  inkColorRef.current = inkColor

  useEffect(() => {
    if (!active) return
    const tokenName = PALETTE_TOKENS[palette]
    const sync = () => {
      const resolved = readTokenColor(tokenName, wrapRef.current)
      setInkColor(resolved ?? DEFAULT_CSS_COLOR[palette])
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

  const presetSize = resolveOrbPresetSize(size)
  const resolvedDotBoost = dotBoost ?? (presetSize >= 64 ? 1.28 : 1)

  useEffect(() => {
    if (!active || reducedMotion) return
    const canvas = canvasRef.current
    if (!canvas || typeof canvas.getContext !== 'function') return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = Math.min(2.5, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)
    const backingPx = Math.round(presetSize * Math.max(dpr, 1.5))
    if (canvas.width !== backingPx || canvas.height !== backingPx) {
      canvas.width = backingPx
      canvas.height = backingPx
    }

    const preset = resolvePreset(state, presetSize)
    const frameFn = MODE_FRAMES[preset.mode]
    const effectiveSpeed = preset.speed * speed
    const scale = backingPx / presetSize

    const drawAt = (tSec: number) => {
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, presetSize, presetSize)
      const frame = frameFn(presetSize, (tSec + phaseOffset) * effectiveSpeed, preset.opts)
      paintTintedOrbFrame(ctx, frame, inkColorRef.current, resolvedDotBoost)
    }

    let rafId = 0
    let running = false
    let visible = true

    const loop = (now: number) => {
      drawAt(now / 1000)
      if (running) {
        rafId = requestAnimationFrame(loop)
      }
    }

    const start = () => {
      if (running) return
      running = true
      rafId = requestAnimationFrame(loop)
    }

    const stop = () => {
      running = false
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    drawAt((typeof performance !== 'undefined' ? performance.now() : 0) / 1000)

    const observer =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(([entry]) => {
            visible = Boolean(entry?.isIntersecting)
            if (visible && document.visibilityState !== 'hidden') {
              start()
            } else {
              stop()
            }
          })
        : null
    observer?.observe(canvas)

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        stop()
      } else if (visible) {
        start()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }

    if (!observer && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
      start()
    }

    return () => {
      stop()
      observer?.disconnect()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [active, state, presetSize, speed, resolvedDotBoost, phaseOffset, reducedMotion, inkColor])

  if (!active) {
    return null
  }

  const wrapStyle: OrbCssVars | undefined =
    size === APSIS_THINKING_ORB_DEFAULTS.size
      ? undefined
      : { '--apsis-orb-render-size': `${size}px` }

  return (
    <span
      ref={wrapRef}
      className={className ? `${styles.wrap} ${className}` : styles.wrap}
      data-apsis-orb="true"
      data-apsis-orb-state={state}
      data-apsis-orb-palette={palette}
      data-apsis-orb-size={size}
      data-apsis-orb-preset={presetSize}
      data-apsis-reduced-motion={reducedMotion ? 'true' : 'false'}
      style={wrapStyle}
    >
      {reducedMotion ? (
        <span
          className={styles.staticDot}
          role="img"
          aria-label={ariaLabel ?? DEFAULT_ORB_LABELS[state]}
        />
      ) : (
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={ariaLabel ?? DEFAULT_ORB_LABELS[state]}
          className={styles.orbCanvas}
        />
      )}
    </span>
  )
}
