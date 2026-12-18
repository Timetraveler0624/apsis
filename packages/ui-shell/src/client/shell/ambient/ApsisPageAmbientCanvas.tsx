/*
 * Thin React 18 shell for the WebGL2 Page Ambient Backdrop ("Ambient Drift" / 流光织境, UX-2.5A).
 *
 * Uses the StrictMode-safe imperative <canvas> lifecycle pattern (matching ApsisRainGlassCanvas):
 * - React renders a stable `<div ref={hostRef} />` container;
 * - `useEffect` imperatively creates `<canvas>` and mounts `PageAmbientEngine` (removing `<canvas>`
 *   immediately if engine construction throws);
 * - A dedicated theme effect observes `data-apsis-theme` only while `themeId` is omitted and cleanly
 *   toggles when switching between automatic and explicit theme overrides;
 * - Visibility is derived solely from `status` so recovery after context loss or StrictMode remount
 *   never gets stuck hidden;
 * - On unmount, `engine.destroy()` detaches all listeners BEFORE `loseContext()` and removes `<canvas>`.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '../../fx/reduced-motion.js'
import { useEffectiveMotionLevel } from '../../motion/springEngine.js'
import { PageAmbientEngine, type PageAmbientStatus } from './engine.js'
import { readHostApsisThemeId, type PageAmbientConfig } from './palettes.js'
import css from './ApsisPageAmbientCanvas.module.css'

export interface ApsisPageAmbientCanvasProps {
  /** When false, hibernates at 0fps (cancels rAF) while keeping WebGL2 shaders warm. Defaults to true. */
  readonly active?: boolean
  /** Optional explicit theme override (e.g., Showcase panels); otherwise observes `[data-apsis-theme]`. */
  readonly themeId?: string
  /** Optional parameter override (primarily for tests/showcase). */
  readonly config?: Partial<PageAmbientConfig>
  /** Selector for the centered glass panel so bright ribbon cores attenuate behind readable text. */
  readonly cardSelector?: string
  readonly onStatusChange?: (status: PageAmbientStatus) => void
  readonly className?: string
}

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

export function ApsisPageAmbientCanvas({
  active = true,
  themeId,
  config,
  cardSelector,
  onStatusChange,
  className,
}: ApsisPageAmbientCanvasProps): ReactNode {
  const prefersReducedMotion = usePrefersReducedMotion()
  const motionLevel = useEffectiveMotionLevel()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const engineRef = useRef<PageAmbientEngine | null>(null)
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange

  const [status, setStatus] = useState<PageAmbientStatus>('hibernated')

  // Mount imperative WebGL2 canvas once per (cardSelector, config) pair;
  // reactive props update the existing engine in-place without recreating the GL context.
  useEffect(() => {
    const host = hostRef.current
    if (!host || typeof document === 'undefined') return

    const canvas = document.createElement('canvas')
    canvas.className = css.canvas ?? ''
    canvas.setAttribute('aria-hidden', 'true')
    canvas.setAttribute('data-apsis-page-ambient-canvas', 'true')
    host.appendChild(canvas)

    let engine: PageAmbientEngine | null = null
    try {
      const initialTheme = themeId ?? readHostApsisThemeId(host)
      engine = new PageAmbientEngine({
        canvas,
        themeId: initialTheme,
        active,
        motionLevel,
        prefersReducedMotion,
        ...(config !== undefined ? { config } : {}),
        ...(cardSelector !== undefined ? { cardSelector } : {}),
        onStatusChange: next => {
          setStatus(next)
          onStatusChangeRef.current?.(next)
        },
      })
      engineRef.current = engine
    } catch (err) {
      engineRef.current = null
      canvas.remove()
      throw err
    }

    return () => {
      engine?.destroy()
      engineRef.current = null
      canvas.remove()
    }
  }, [cardSelector, config])

  // Dedicated theme sync effect: cleanly handles transitions between explicit `themeId`
  // overrides and automatic `[data-apsis-theme]` DOM observation.
  useEffect(() => {
    const host = hostRef.current
    const engine = engineRef.current
    if (!host || !engine) return

    if (themeId !== undefined) {
      engine.setTheme(themeId)
      return
    }

    const syncTheme = (): void => {
      engineRef.current?.setTheme(readHostApsisThemeId(host))
    }
    syncTheme()

    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(syncTheme)
    const targets = new Set<Element>()
    if (document.documentElement) targets.add(document.documentElement)
    if (document.body) targets.add(document.body)
    const ancestor = host.closest('[data-apsis-theme]')
    if (ancestor) targets.add(ancestor)
    for (const el of targets) {
      observer.observe(el, { attributes: true, attributeFilter: ['data-apsis-theme'] })
    }
    return () => {
      observer.disconnect()
    }
  }, [themeId, cardSelector, config])

  useEffect(() => {
    engineRef.current?.setActive(active)
  }, [active])

  useEffect(() => {
    engineRef.current?.setMotion(motionLevel, prefersReducedMotion)
  }, [motionLevel, prefersReducedMotion])

  const visible = status !== 'unsupported' && status !== 'context-lost'
  const ready = visible && (status === 'ready' || (active && status === 'hibernated'))

  return (
    <div
      ref={hostRef}
      className={cx(css.host, ready && css.hostReady, !visible && css.hostHidden, className)}
      data-apsis-page-ambient="true"
      data-apsis-page-ambient-status={status}
      aria-hidden="true"
    />
  )
}
