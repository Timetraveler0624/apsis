import type { CSSProperties, ReactNode } from 'react'
import { BorderBeam } from 'border-beam'
import { useEffectiveMotionLevel } from '../motion/index.js'
import styles from './ApsisBorderBeam.module.css'
import { usePrefersReducedMotion } from './reduced-motion.js'
import { APSIS_BORDER_BEAM_DEFAULTS } from './stage.js'

export interface ApsisBorderBeamProps {
  /** Active ONLY during final-reply `streaming`; hidden/parked in all other stages. */
  readonly active: boolean
  /** Outward diffuse halo spread in px. Locked default: `36`. */
  readonly spreadPx?: number
  /** Orbital diffusion cycle duration in seconds. Locked default: `8.4`. */
  readonly durationSec?: number
  /** Overall diffusion opacity (0..1). Locked default: `0.37`. */
  readonly opacity?: number
  /** Border radius matching the wrapped composer shell. Default: `18`. */
  readonly borderRadiusPx?: number
  /**
   * When `true`, mounts as an absolute non-interactive overlay (`inset: 0`, `z-index: 0`)
   * without `.content`, suitable for portaling directly into DSH `[data-composer-card]`
   * while keeping `[data-composer-card]` at `overflow: visible`.
   */
  readonly overlayOnly?: boolean
  /** Explicit reduced-motion override; defaults to `(prefers-reduced-motion: reduce)`. */
  readonly reducedMotion?: boolean
  readonly className?: string
  readonly children?: ReactNode
}

type BeamCssVars = CSSProperties & Record<`--${string}`, string | number>

export function ApsisBorderBeam({
  active,
  spreadPx = APSIS_BORDER_BEAM_DEFAULTS.spreadPx,
  durationSec = APSIS_BORDER_BEAM_DEFAULTS.durationSec,
  opacity = APSIS_BORDER_BEAM_DEFAULTS.opacity,
  borderRadiusPx = APSIS_BORDER_BEAM_DEFAULTS.borderRadiusPx,
  overlayOnly = false,
  reducedMotion: reducedMotionOverride,
  className,
  children,
}: ApsisBorderBeamProps) {
  const prefersReduced = usePrefersReducedMotion(reducedMotionOverride)
  const motionLevel = useEffectiveMotionLevel()
  const reducedMotion = reducedMotionOverride ?? (prefersReduced || motionLevel === 'off')
  const coreBlurPx = Math.max(6, Math.round(spreadPx * 0.28))
  const bloomBlurPx = Math.max(16, Math.round(spreadPx * 0.92))
  const slowDurationSec = Number((durationSec * 1.333).toFixed(2))

  const shellStyle: BeamCssVars = {
    '--apsis-beam-spread': `${spreadPx}px`,
    '--apsis-beam-duration': `${durationSec}s`,
    '--apsis-beam-duration-slow': `${slowDurationSec}s`,
    '--apsis-beam-opacity': opacity,
    '--apsis-beam-radius': `${borderRadiusPx}px`,
  }

  const libStyle: BeamCssVars = {
    width: '100%',
    height: '100%',
    '--beam-stroke-opacity': '0.18',
    '--beam-inner-opacity': '0.32',
    '--beam-bloom-opacity': '0.36',
    '--beam-core-blur': `${coreBlurPx}px`,
    '--beam-bloom-blur': `${bloomBlurPx}px`,
  }

  const rootClassName = overlayOnly
    ? className
      ? `${styles.shell} ${styles.overlayShell} ${className}`
      : `${styles.shell} ${styles.overlayShell}`
    : className
      ? `${styles.shell} ${className}`
      : styles.shell

  return (
    <div
      className={rootClassName}
      data-apsis-beam="true"
      data-apsis-beam-active={active ? 'true' : 'false'}
      data-apsis-beam-overlay={overlayOnly ? 'true' : undefined}
      data-apsis-reduced-motion={reducedMotion ? 'true' : 'false'}
      aria-hidden={overlayOnly ? true : undefined}
      style={shellStyle}
    >
      {/* Underlay: multi-layer rainy-night diffuse aura + genuine BorderBeam pulse-outside */}
      {!reducedMotion && (
        <div className={styles.underlay} aria-hidden="true">
          <div className={styles.haloFar} />
          <div className={styles.haloMid} />
          <div className={styles.coreLib}>
            <BorderBeam
              size="pulse-outside"
              colorVariant="mono"
              theme="dark"
              staticColors
              active={active}
              duration={durationSec}
              borderRadius={borderRadiusPx}
              strength={Math.min(1, opacity * 0.65)}
              brightness={1.15}
              saturation={0.7}
              style={libStyle}
            >
              <div className={styles.mirror} />
            </BorderBeam>
          </div>
        </div>
      )}

      {/* Unclipped interactive composer content (wrapper mode only) */}
      {!overlayOnly && <div className={styles.content}>{children}</div>}

      {/* Soft feathered edge sheen (animated) or calm static hairline (reduced-motion) */}
      {!reducedMotion ? (
        <div className={styles.rimOverlay} aria-hidden="true">
          <div className={styles.rimSoft} />
          <div className={styles.innerSpill} />
        </div>
      ) : (
        <div className={styles.rimStatic} aria-hidden="true" />
      )}
    </div>
  )
}
