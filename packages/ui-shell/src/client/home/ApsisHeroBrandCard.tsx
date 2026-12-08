import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ApsisHeroBrandMark } from '../chat/HeroBrand.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import css from './ApsisHeroBrandCard.module.css'

export const APSIS_HOME_BRAND_MARK_SRC = '/apsis-brand/apsis-mark.png' as const

export interface ApsisHeroBrandCardProps {
  /** Optional partner accent color passed to the SVG fallback mark when raster asset is unavailable. */
  readonly accentColor?: string
  readonly className?: string
}

/** Outer radius (px) from card center where the invisible glass begins catching pointer reflections. */
const PROXIMITY_OUTER_RADIUS = 280
/** Inner radius (px) where reflection visibility reaches full clarity. */
const PROXIMITY_INNER_RADIUS = 64
/** Extra px around the card rect over which external proximity tilt blends into full hover tilt. */
const HOVER_EDGE_BLEND = 34
/** Maximum 3D tilt angle (deg) in standard motion mode. */
const MAX_TILT_STANDARD = 21
/** Maximum 3D tilt angle (deg) in subtle motion mode. */
const MAX_TILT_SUBTLE = 9
/** Damped spring constants tuned for crisp, tactile glass weight with gentle settle. */
const SPRING_STIFFNESS = 185
const SPRING_DAMPING = 20.5
const SETTLE_EPSILON = 0.001

interface SpringChannel {
  value: number
  velocity: number
  target: number
}

interface CardTargetPose {
  readonly rx: number
  readonly ry: number
  readonly prox: number
  readonly hover: number
  readonly gx: number
  readonly gy: number
  readonly press: number
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

/**
 * Pure optical pose solver exported for deterministic unit testing.
 * Computes 3D tilt angles, proximity glass visibility, and cursor-mapped specular coordinates.
 */
export function computeHeroBrandCardPose(
  pointerX: number,
  pointerY: number,
  rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  options?: { readonly maxTiltDeg?: number; readonly pressed?: boolean },
): CardTargetPose {
  const maxTilt = options?.maxTiltDeg ?? MAX_TILT_STANDARD
  const halfW = Math.max(rect.width * 0.5, 1)
  const halfH = Math.max(rect.height * 0.5, 1)
  const cx = rect.left + halfW
  const cy = rect.top + halfH
  const dx = pointerX - cx
  const dy = pointerY - cy
  const dist = Math.hypot(dx, dy)

  if (dist >= PROXIMITY_OUTER_RADIUS) {
    return {
      rx: 0,
      ry: 0,
      prox: 0,
      hover: 0,
      gx: 50,
      gy: 50,
      press: 0,
    }
  }

  const rawProx = smoothstep(PROXIMITY_OUTER_RADIUS, PROXIMITY_INNER_RADIUS, dist)
  const prox = Math.pow(rawProx, 0.86)

  // Distance outside the card rectangle (0 when pointer is directly inside the rounded square).
  const outX = Math.max(Math.abs(dx) - halfW, 0)
  const outY = Math.max(Math.abs(dy) - halfH, 0)
  const edgeDist = Math.hypot(outX, outY)
  const hover = smoothstep(HOVER_EDGE_BLEND, 0, edgeDist)

  // Softly map pointer direction into local glass percentage coordinates [-10%, 110%]
  // so distant near-field pointers illuminate the cursor-facing bevel without flying off-card.
  const normX = dx / halfW
  const normY = dy / halfH
  const softX = Math.tanh(normX * 0.72) * 1.2
  const softY = Math.tanh(normY * 0.72) * 1.2
  const gx = clamp(50 + softX * 50, -10, 110)
  const gy = clamp(50 + softY * 50, -10, 110)

  // Physical press-tilt: pressing/pointing toward right tilts right edge inward (+rotateY);
  // pointing toward top tilts top edge inward (+rotateX = -ny).
  const localTiltX = clamp(normX, -1, 1)
  const localTiltY = clamp(normY, -1, 1)
  const farTiltX = clamp(dx / 155, -1, 1)
  const farTiltY = clamp(dy / 155, -1, 1)

  const tiltScale = prox * (0.42 + 0.58 * hover)
  const blendedX = farTiltX + (localTiltX - farTiltX) * hover
  const blendedY = farTiltY + (localTiltY - farTiltY) * hover

  const ry = blendedX * maxTilt * tiltScale
  const rx = -blendedY * maxTilt * tiltScale
  const press = options?.pressed && edgeDist <= 2 ? 1 : 0

  return { rx, ry, prox, hover, gx, gy, press }
}

function stepSpring(ch: SpringChannel, dt: number): boolean {
  const displacement = ch.value - ch.target
  const force = -SPRING_STIFFNESS * displacement - SPRING_DAMPING * ch.velocity
  ch.velocity += force * dt
  ch.value += ch.velocity * dt

  if (Math.abs(ch.value - ch.target) < SETTLE_EPSILON && Math.abs(ch.velocity) < SETTLE_EPSILON) {
    ch.value = ch.target
    ch.velocity = 0
    return true
  }
  return false
}

/**
 * Floating invisible clear-glass 3D emblem mounted directly above the Home greeting.
 * Completely borderless and transparent at rest; when the pointer moves nearby, clear
 * specular glass reflections and damped 3D parallax reveal the rounded-square crystal tile.
 */
export function ApsisHeroBrandCard({
  accentColor,
  className,
}: ApsisHeroBrandCardProps): ReactNode {
  const motionLevel = useEffectiveMotionLevel()
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    const cardEl = cardRef.current
    if (!cardEl || typeof window === 'undefined' || typeof document === 'undefined') {
      return
    }

    const resetStyles = (): void => {
      cardEl.style.transform = ''
      cardEl.style.setProperty('--prox', '0')
      cardEl.style.setProperty('--hover', '0')
      cardEl.style.setProperty('--gx', '50%')
      cardEl.style.setProperty('--gy', '50%')
      cardEl.style.setProperty('--gx-opp', '50%')
      cardEl.style.setProperty('--gy-opp', '50%')
      cardEl.style.setProperty('--sweep-x', '0')
      cardEl.style.setProperty('--sweep-y', '0')
      cardEl.style.setProperty('--sweep-angle', '128deg')
      cardEl.style.setProperty('--sh-x', '0')
      cardEl.style.setProperty('--sh-y', '0')
    }

    if (motionLevel === 'off') {
      resetStyles()
      return
    }

    const maxTiltDeg = motionLevel === 'subtle' ? MAX_TILT_SUBTLE : MAX_TILT_STANDARD
    const hasRaf = typeof window.requestAnimationFrame === 'function'

    const channels: Record<keyof CardTargetPose, SpringChannel> = {
      rx: { value: 0, velocity: 0, target: 0 },
      ry: { value: 0, velocity: 0, target: 0 },
      prox: { value: 0, velocity: 0, target: 0 },
      hover: { value: 0, velocity: 0, target: 0 },
      gx: { value: 50, velocity: 0, target: 50 },
      gy: { value: 50, velocity: 0, target: 50 },
      press: { value: 0, velocity: 0, target: 0 },
    }

    let rafId: number | null = null
    let lastTs = 0
    let pressed = false
    let lastPointer: { x: number; y: number } | null = null

    const applyVisualState = (): void => {
      const rx = channels.rx.value
      const ry = channels.ry.value
      const prox = clamp(channels.prox.value, 0, 1)
      const hover = clamp(channels.hover.value, 0, 1)
      const gx = clamp(channels.gx.value, -15, 115)
      const gy = clamp(channels.gy.value, -15, 115)
      const press = clamp(channels.press.value, 0, 1)

      const isResting =
        prox < 0.002 &&
        Math.abs(rx) < 0.02 &&
        Math.abs(ry) < 0.02 &&
        press < 0.002

      if (isResting) {
        // Clear 3D transform completely at rest so the metallic PNG stays crisp 1:1 pixel-aligned.
        resetStyles()
        return
      }

      const scale = 1 - press * 0.036 + hover * 0.014
      const tz = -press * 3
      cardEl.style.transform = `rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg) translateZ(${tz.toFixed(2)}px) scale(${scale.toFixed(4)})`

      cardEl.style.setProperty('--prox', prox.toFixed(4))
      cardEl.style.setProperty('--hover', hover.toFixed(4))
      cardEl.style.setProperty('--gx', `${gx.toFixed(2)}%`)
      cardEl.style.setProperty('--gy', `${gy.toFixed(2)}%`)
      cardEl.style.setProperty('--gx-opp', `${(100 - gx).toFixed(2)}%`)
      cardEl.style.setProperty('--gy-opp', `${(100 - gy).toFixed(2)}%`)

      // Specular reflection bands glide across the glass faster than the card tilts
      const sweepX = ry * 1.95 + ((gx - 50) / 50) * 10
      const sweepY = -rx * 1.95 + ((gy - 50) / 50) * 10
      const sweepAngle = 128 + ry * 0.85 - rx * 0.55
      cardEl.style.setProperty('--sweep-x', sweepX.toFixed(2))
      cardEl.style.setProperty('--sweep-y', sweepY.toFixed(2))
      cardEl.style.setProperty('--sweep-angle', `${sweepAngle.toFixed(2)}deg`)

      // Cast shadow on the glass plane shifts away from the tilted top face
      const shX = -ry * 0.36
      const shY = rx * 0.36 + 2.2 * prox
      cardEl.style.setProperty('--sh-x', shX.toFixed(2))
      cardEl.style.setProperty('--sh-y', shY.toFixed(2))
    }

    const tick = (ts: number): void => {
      rafId = null
      const dt = lastTs > 0 ? clamp((ts - lastTs) / 1000, 1 / 240, 1 / 30) : 1 / 60
      lastTs = ts

      let allSettled = true
      for (const key of Object.keys(channels) as Array<keyof CardTargetPose>) {
        if (!stepSpring(channels[key], dt)) {
          allSettled = false
        }
      }

      applyVisualState()

      if (!allSettled && hasRaf) {
        rafId = window.requestAnimationFrame(tick)
      } else {
        lastTs = 0
      }
    }

    const ensureLoop = (): void => {
      if (!hasRaf) {
        for (const key of Object.keys(channels) as Array<keyof CardTargetPose>) {
          channels[key].value = channels[key].target
          channels[key].velocity = 0
        }
        applyVisualState()
        return
      }
      if (rafId === null) {
        lastTs = 0
        rafId = window.requestAnimationFrame(tick)
      }
    }

    const setTargets = (pose: CardTargetPose): void => {
      const wakingFromRest = channels.prox.value < 0.004 && channels.prox.target === 0 && pose.prox > 0
      channels.rx.target = pose.rx
      channels.ry.target = pose.ry
      channels.prox.target = pose.prox
      channels.hover.target = pose.hover
      channels.press.target = pose.press
      if (pose.prox > 0) {
        if (wakingFromRest) {
          // Snap specular direction immediately to the approaching cursor side so the first glint
          // blooms on the cursor-facing bevel rather than drifting out from center.
          channels.gx.value = pose.gx
          channels.gx.velocity = 0
          channels.gy.value = pose.gy
          channels.gy.velocity = 0
        }
        channels.gx.target = pose.gx
        channels.gy.target = pose.gy
      } else {
        // Let reflections fade cleanly in place as the cursor leaves instead of sliding back to center.
        channels.gx.target = channels.gx.value
        channels.gy.target = channels.gy.value
      }
      ensureLoop()
    }

    const relaxToRest = (): void => {
      pressed = false
      lastPointer = null
      setTargets({
        rx: 0,
        ry: 0,
        prox: 0,
        hover: 0,
        gx: 50,
        gy: 50,
        press: 0,
      })
    }

    const updateFromPointer = (clientX: number, clientY: number): void => {
      if (typeof cardEl.getBoundingClientRect !== 'function') return
      const rect = cardEl.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const pose = computeHeroBrandCardPose(clientX, clientY, rect, {
        maxTiltDeg,
        pressed,
      })
      if (pose.prox === 0 && channels.prox.target === 0 && channels.prox.value === 0) {
        return
      }
      setTargets(pose)
    }

    const onPointerMove = (evt: PointerEvent): void => {
      lastPointer = { x: evt.clientX, y: evt.clientY }
      updateFromPointer(evt.clientX, evt.clientY)
    }

    const onPointerDown = (evt: PointerEvent): void => {
      if (evt.button !== 0) return
      pressed = true
      lastPointer = { x: evt.clientX, y: evt.clientY }
      updateFromPointer(evt.clientX, evt.clientY)
    }

    const onPointerUp = (): void => {
      if (!pressed) return
      pressed = false
      if (lastPointer) {
        updateFromPointer(lastPointer.x, lastPointer.y)
      } else {
        relaxToRest()
      }
    }

    const onDocMouseLeave = (evt: MouseEvent): void => {
      if (evt.relatedTarget === null) {
        relaxToRest()
      }
    }

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('pointermove', onPointerMove, { passive: true })
      window.addEventListener('pointerup', onPointerUp, { passive: true })
      window.addEventListener('pointercancel', relaxToRest, { passive: true })
      window.addEventListener('blur', relaxToRest)
    }
    if (typeof cardEl.addEventListener === 'function') {
      cardEl.addEventListener('pointerdown', onPointerDown, { passive: true })
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('mouseout', onDocMouseLeave, { passive: true })
    }

    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', relaxToRest)
        window.removeEventListener('blur', relaxToRest)
      }
      if (typeof cardEl.removeEventListener === 'function') {
        cardEl.removeEventListener('pointerdown', onPointerDown)
      }
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('mouseout', onDocMouseLeave)
      }
      resetStyles()
    }
  }, [motionLevel])

  return (
    <div
      className={className ? `${css.stage} ${className}` : css.stage}
      data-apsis-home-brand-card="true"
      aria-hidden="true"
    >
      <div ref={cardRef} className={css.card} data-apsis-home-brand-surface="true">
        <div className={css.ambientShadow} />
        <div className={css.glassPlane}>
          <div className={css.specularSweep} />
        </div>
        <div className={css.glassRim} />

        {!imgFailed && (
          <div className={css.markShadow}>
            <img
              src={APSIS_HOME_BRAND_MARK_SRC}
              alt=""
              className={css.markShadowImg}
              draggable={false}
              decoding="async"
            />
          </div>
        )}

        <div className={css.markLayer}>
          {imgFailed ? (
            <ApsisHeroBrandMark
              accentColor={accentColor}
              className={css.markFallback}
            />
          ) : (
            <img
              src={APSIS_HOME_BRAND_MARK_SRC}
              alt=""
              className={css.markImg}
              draggable={false}
              decoding="async"
              onError={() => setImgFailed(true)}
            />
          )}
        </div>
      </div>
    </div>
  )
}
