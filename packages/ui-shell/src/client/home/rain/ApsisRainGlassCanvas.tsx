/*
 * Thin React 18 shell for the WebGL2 rain-on-glass & unified A/B/C backdrop engine.
 *
 * Uses the StrictMode-safe imperative <canvas> lifecycle pattern:
 * - React renders only a stable `<div ref={hostRef} />` container
 * - `useEffect` imperatively creates `<canvas>`, constructs `RainEngineController`,
 *   and on cleanup calls `controller.destroy()` (detaching listeners BEFORE `loseContext()`)
 *   followed by `canvas.remove()`.
 * - Falls back cleanly to hiding the host so the underlying CSS `.far` layer remains visible
 *   whenever WebGL2 is unavailable, initialization fails, or context loss is unrecovered.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '../../fx/reduced-motion.js'
import { useEffectiveMotionLevel } from '../../motion/springEngine.js'
import { DEFAULT_BACKDROP_BASE_URL } from './backdrop.js'
import {
  RainEngineController,
  type RainAmbientMode,
  type RainControllerStatus,
} from './controller.js'
import {
  useWindowEnvironment,
  useWindowEnvironmentStore,
} from './environment-store.js'
import type {
  BackdropPresetId,
  BackdropSourceKind,
  QualityPreference,
  RainPerfSnapshot,
  RainTimeOfDay,
  RainTimePhase,
  RainWeatherKind,
  WindowEnvironmentStore,
} from './types.js'
import css from './ApsisRainGlassCanvas.module.css'

export interface ApsisRainGlassCanvasProps {
  /** Scoped window environment store (falls back to `WindowEnvironmentProvider` or singleton). */
  readonly store?: WindowEnvironmentStore
  /** Alias for `store` (retained for backward compatibility). */
  readonly environmentStore?: WindowEnvironmentStore
  /** Base URL serving built-in curated `.webp` backdrops (defaults to `/apsis-backdrops`). */
  readonly backdropBaseUrl?: string
  /** Optional explicit overrides (primarily for Showcase / deterministic testing). */
  readonly timeOfDay?: RainTimeOfDay
  readonly timePhase?: RainTimePhase
  readonly weatherKind?: RainWeatherKind
  readonly rainEnabled?: boolean
  readonly backdropSource?: BackdropSourceKind
  readonly backdropPresetId?: BackdropPresetId
  readonly customImageUrl?: string | null
  readonly customVideoUrl?: string | null
  readonly qualityTier?: QualityPreference
  readonly themeTintStrength?: number
  readonly dayLuminanceCeiling?: number
  readonly glassClarity?: number
  readonly parallaxEnabled?: boolean
  readonly streaksEnabled?: boolean
  readonly dispersionEnabled?: boolean
  readonly boostBg?: boolean
  readonly seed?: number
  /** Selector for the greeting clean-zone element (defaults to `[data-apsis-home-greeting="true"]`). */
  readonly cleanZoneSelector?: string
  /** Spatial ambiance mode (`'home'` full parallax vs `'focus'` quiet reading cadence with centered drop clearance). Defaults to `'home'`. */
  readonly ambientMode?: RainAmbientMode
  /** When false, hibernates at 0fps (pauses rAF, video, and clock sync) while keeping WebGL2 shaders/FBOs warm. Defaults to true. */
  readonly active?: boolean
  readonly onPerfSample?: (perf: RainPerfSnapshot) => void
  readonly onStatusChange?: (status: RainControllerStatus) => void
  readonly className?: string
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const CLOCK_SYNC_INTERVAL_MS = 30_000

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

export function ApsisRainGlassCanvas({
  store: storeProp,
  environmentStore,
  backdropBaseUrl = DEFAULT_BACKDROP_BASE_URL,
  timeOfDay: timeOverride,
  timePhase: timePhaseOverride,
  weatherKind: weatherOverride,
  rainEnabled: rainEnabledOverride,
  backdropSource: sourceOverride,
  backdropPresetId: presetOverride,
  customImageUrl: customImageOverride,
  customVideoUrl: customVideoOverride,
  qualityTier: qualityOverride,
  themeTintStrength: tintOverride,
  dayLuminanceCeiling: ceilingOverride,
  glassClarity: clarityOverride,
  parallaxEnabled = true,
  streaksEnabled = true,
  dispersionEnabled = true,
  boostBg = true,
  seed,
  cleanZoneSelector,
  ambientMode = 'home',
  active = true,
  onPerfSample,
  onStatusChange,
  className,
}: ApsisRainGlassCanvasProps): ReactNode {
  const store = useWindowEnvironmentStore(storeProp ?? environmentStore)
  const envState = useWindowEnvironment(store)
  const prefersReducedMotion = usePrefersReducedMotion()
  const motionLevel = useEffectiveMotionLevel()

  const hostRef = useRef<HTMLDivElement | null>(null)
  const controllerRef = useRef<RainEngineController | null>(null)
  const onPerfSampleRef = useRef(onPerfSample)
  const onStatusChangeRef = useRef(onStatusChange)
  onPerfSampleRef.current = onPerfSample
  onStatusChangeRef.current = onStatusChange

  const [webglReady, setWebglReady] = useState(true)
  const [remountKey, setRemountKey] = useState(0)
  const [status, setStatus] = useState<RainControllerStatus | null>(null)
  const [hasInitialReveal, setHasInitialReveal] = useState(
    () => prefersReducedMotion || motionLevel === 'off',
  )

  const resolvedTime = timeOverride ?? envState.resolvedTime
  const resolvedTimePhase: RainTimePhase =
    timePhaseOverride ??
    (timeOverride === 'day'
      ? 'noon'
      : timeOverride === 'night'
        ? 'night'
        : envState.resolvedTimePhase)
  const resolvedWeather = weatherOverride ?? envState.resolvedWeather
  const resolvedRainEnabled =
    rainEnabledOverride ?? envState.settings.rainEnabled
  const resolvedSource = sourceOverride ?? envState.settings.backdropSource
  const resolvedPreset = presetOverride ?? envState.settings.backdropPresetId
  const resolvedCustomImageUrl =
    customImageOverride !== undefined
      ? customImageOverride
      : envState.media.customImageUrl
  const resolvedCustomVideoUrl =
    customVideoOverride !== undefined
      ? customVideoOverride
      : envState.media.customVideoUrl
  const resolvedQuality = qualityOverride ?? envState.settings.qualityTier
  const resolvedTint = tintOverride ?? envState.settings.themeTintStrength
  const resolvedCeiling =
    ceilingOverride ?? envState.settings.dayLuminanceCeiling
  const resolvedClarity = clarityOverride ?? envState.settings.glassClarity

  // Keep store clock & shuffle dwell timers synchronized ONLY while active
  // (hibernated rain canvas keeps zero background timers; resuming syncs immediately).
  useEffect(() => {
    if (!active) return
    store.syncClock()
    const timer = setInterval(() => {
      store.syncClock()
    }, CLOCK_SYNC_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, [store, active])

  // StrictMode-safe imperative <canvas> mount & zero-leak teardown
  useEffect(() => {
    const hostEl = hostRef.current
    if (!hostEl || typeof document === 'undefined') return

    const canvas = document.createElement('canvas')
    canvas.className = css.canvas ?? ''
    canvas.setAttribute('aria-hidden', 'true')
    hostEl.appendChild(canvas)

    let controller: RainEngineController | null = null
    try {
      controller = new RainEngineController(canvas, {
        hostEl,
        timeOfDay: resolvedTime,
        timePhase: resolvedTimePhase,
        weatherKind: resolvedWeather,
        rainEnabled: resolvedRainEnabled,
        backdropSource: resolvedSource,
        backdropPresetId: resolvedPreset,
        backdropBaseUrl,
        customImageUrl: resolvedCustomImageUrl,
        customVideoUrl: resolvedCustomVideoUrl,
        qualityPreference: resolvedQuality,
        themeTintStrength: resolvedTint,
        dayLuminanceCeiling: resolvedCeiling,
        glassClarity: resolvedClarity,
        prefersReducedMotion,
        motionLevel,
        parallaxEnabled,
        streaksEnabled,
        dispersionEnabled,
        boostBg,
        seed,
        cleanZoneSelector,
        ambientMode,
        active,
        onPerfSample: (perf) => {
          onPerfSampleRef.current?.(perf)
        },
        onStatusChange: (nextStatus) => {
          setStatus(nextStatus)
          onStatusChangeRef.current?.(nextStatus)
        },
        onContextLost: () => {
          setWebglReady(false)
        },
        onContextRestored: () => {
          setStatus(null)
          setWebglReady(true)
          setRemountKey((k) => k + 1)
        },
      })
      controllerRef.current = controller
      setWebglReady(true)
    } catch {
      canvas.remove()
      controllerRef.current = null
      setWebglReady(false)
      return
    }

    return () => {
      controllerRef.current = null
      controller?.destroy()
      canvas.remove()
    }
    // Mount once per host lifecycle (or remount cleanly after webglcontextrestored);
    // all runtime settings update smoothly via updateConfig below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, seed, cleanZoneSelector, remountKey])

  // Synchronize 0fps hibernation / instant resume synchronously before paint
  useIsomorphicLayoutEffect(() => {
    controllerRef.current?.setActive(active)
  }, [active])

  // Synchronize live settings & accessibility state without tearing down WebGL2 context
  useEffect(() => {
    controllerRef.current?.updateConfig({
      timeOfDay: resolvedTime,
      timePhase: resolvedTimePhase,
      weatherKind: resolvedWeather,
      rainEnabled: resolvedRainEnabled,
      backdropSource: resolvedSource,
      backdropPresetId: resolvedPreset,
      backdropBaseUrl,
      customImageUrl: resolvedCustomImageUrl,
      customVideoUrl: resolvedCustomVideoUrl,
      qualityPreference: resolvedQuality,
      themeTintStrength: resolvedTint,
      dayLuminanceCeiling: resolvedCeiling,
      glassClarity: resolvedClarity,
      prefersReducedMotion,
      motionLevel,
      parallaxEnabled,
      streaksEnabled,
      dispersionEnabled,
      boostBg,
      ambientMode,
    })
  }, [
    resolvedTime,
    resolvedTimePhase,
    resolvedWeather,
    resolvedRainEnabled,
    resolvedSource,
    resolvedPreset,
    backdropBaseUrl,
    resolvedCustomImageUrl,
    resolvedCustomVideoUrl,
    resolvedQuality,
    resolvedTint,
    resolvedCeiling,
    resolvedClarity,
    prefersReducedMotion,
    motionLevel,
    parallaxEnabled,
    streaksEnabled,
    dispersionEnabled,
    boostBg,
    ambientMode,
  ])

  // Gracefully fade the rain glass in once the first real backdrop frame is painted
  // (waiting briefly for the local 4K WebP plate in image mode so no placeholder flashes,
  // while keeping subsequent returns from hibernation frame-0 instant).
  useEffect(() => {
    if (hasInitialReveal || !active) return
    if (prefersReducedMotion || motionLevel === 'off') {
      setHasInitialReveal(true)
      return
    }
    const imageReady =
      resolvedSource !== 'image' || status?.resolvedBackdrop === 'image'
    if (imageReady && status !== null) {
      if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(() => {
          setHasInitialReveal(true)
        })
        return () => cancelAnimationFrame(id)
      }
      setHasInitialReveal(true)
      return
    }
    const fallbackTimer = setTimeout(() => {
      setHasInitialReveal(true)
    }, 650)
    return () => {
      clearTimeout(fallbackTimer)
    }
  }, [hasInitialReveal, active, resolvedSource, status, prefersReducedMotion, motionLevel])

  const hideCanvas =
    !webglReady || Boolean(status?.contextLost) || !active || !hasInitialReveal

  return (
    <div
      ref={hostRef}
      className={cx(css.host, hideCanvas && css.hostHidden, className)}
      data-apsis-rain-canvas="true"
      data-rain-active={active ? 'true' : 'false'}
      data-ambient-mode={ambientMode}
      data-webgl-available={!webglReady || Boolean(status?.contextLost) ? 'false' : 'true'}
      data-rain-enabled={resolvedRainEnabled ? 'true' : 'false'}
      data-backdrop-source={status?.resolvedBackdrop ?? resolvedSource}
      data-time-of-day={resolvedTime}
      data-time-phase={resolvedTimePhase}
      data-weather-kind={resolvedWeather}
      data-quality-tier={status?.quality ?? resolvedQuality}
      aria-hidden="true"
    />
  )
}
