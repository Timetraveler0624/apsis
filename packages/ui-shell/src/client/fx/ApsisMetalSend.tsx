import {
  Component,
  createContext,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isMetalFxSupported, MetalFx, redrawInstance, type MetalFxReflectionTarget } from 'metal-fx'
import { createShellTranslator } from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import styles from './ApsisMetalSend.module.css'
import { usePrefersReducedMotion } from './reduced-motion.js'
import {
  APSIS_METAL_SEND_DEFAULTS,
  type ApsisMetalPreset,
  shouldMetalFlow,
  shouldShowMetalGlow,
} from './stage.js'

interface MetalReflectState {
  readonly targetRef: RefObject<HTMLElement | null>
  readonly version: number
}

type MetalReflectRegistrar = (el: HTMLElement | null) => void

const MetalReflectRegisterContext = createContext<MetalReflectRegistrar | null>(null)
const MetalReflectStateContext = createContext<MetalReflectState | null>(null)

/**
 * Scope linking the adjacent reasoning pill (`推理 · 高`) and `ApsisMetalSend` so the
 * liquid-metal button casts its chromatic proximity reflection onto the pill without manual ref wiring.
 *
 * Registration and state live in split contexts so `useMetalReflectTarget()` returns a permanently
 * stable callback ref that never re-triggers React's detach/attach ref cycle when `version` increments.
 */
export function ApsisMetalReflectScope({ children }: { readonly children: ReactNode }) {
  const targetRef = useRef<HTMLElement | null>(null)
  const [version, setVersion] = useState(0)

  const registerTarget = useCallback<MetalReflectRegistrar>((el) => {
    if (targetRef.current === el) return
    targetRef.current = el
    setVersion((v) => v + 1)
  }, [])

  const state = useMemo<MetalReflectState>(() => ({ targetRef, version }), [version])

  return (
    <MetalReflectRegisterContext.Provider value={registerTarget}>
      <MetalReflectStateContext.Provider value={state}>
        {children}
      </MetalReflectStateContext.Provider>
    </MetalReflectRegisterContext.Provider>
  )
}

/**
 * Stable callback ref hook for the adjacent reasoning pill inside an `ApsisMetalReflectScope`.
 */
export function useMetalReflectTarget(): (el: HTMLElement | null) => void {
  const registerTarget = useContext(MetalReflectRegisterContext)
  return useCallback(
    (el: HTMLElement | null) => {
      registerTarget?.(el)
    },
    [registerTarget],
  )
}

interface MetalFxErrorBoundaryProps {
  readonly fallback: ReactNode
  readonly onError?: () => void
  readonly children: ReactNode
}

interface MetalFxErrorBoundaryState {
  readonly failed: boolean
}

/**
 * Isolates runtime WebGL2 shader / 2D glow-canvas failures inside `metal-fx` so an error after
 * `isMetalFxSupported()` passes never propagates to `ShellErrorBoundary` and leaves zero stray
 * `#metal-fx-styles` residue.
 */
class MetalFxErrorBoundary extends Component<
  MetalFxErrorBoundaryProps,
  MetalFxErrorBoundaryState
> {
  override state: MetalFxErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): MetalFxErrorBoundaryState {
    cleanupMetalFxStyleResidue()
    return { failed: true }
  }

  override componentDidCatch(): void {
    cleanupMetalFxStyleResidue()
    this.props.onError?.()
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

export interface ApsisMetalContextKeeperProps {
  /** Must match the active send button preset (global shared renderer). Default: `'chromatic'`. */
  readonly preset?: ApsisMetalPreset
}

/**
 * Offscreen 1x1 paused `MetalFx` instance preventing the `metal-fx@2.0.10` shared WebGL
 * `loseContext()` bug when the last active send button unmounts (e.g. session switch or send->stop).
 * Mount once at the conversation/shell root.
 */
export function ApsisMetalContextKeeper({
  preset = APSIS_METAL_SEND_DEFAULTS.preset,
}: ApsisMetalContextKeeperProps) {
  const supported = useMemo(() => (typeof window !== 'undefined' ? isMetalFxSupported() : false), [])

  if (!supported) {
    return null
  }

  return (
    <MetalFxErrorBoundary fallback={null}>
      <div
        className={styles.keeper}
        data-apsis-metal-keeper="true"
        aria-hidden="true"
      >
        <MetalFx variant="circle" theme="dark" preset={preset} paused disableGlow>
          <span className={styles.keeperBox} />
        </MetalFx>
      </div>
    </MetalFxErrorBoundary>
  )
}

export type ApsisMetalSendMode = 'send' | 'stop' | 'retry'

export interface ApsisMetalSendProps {
  /** True when the draft has sendable text or attachments. */
  readonly canSend: boolean
  /** True while the assistant turn is active; renders unified liquid-metal Stop button (static away, flows + glows within proximity) unless overridden by `mode`. */
  readonly running: boolean
  /** Explicit visual/action mode override (`'send' | 'stop' | 'retry'`). Defaults to `running ? 'stop' : 'send'`. */
  readonly mode?: ApsisMetalSendMode
  /** Metal ring strength (0..1). Locked default: `1`. */
  readonly strength?: number
  /** Metal shader preset. Locked default: `'chromatic'`. */
  readonly preset?: ApsisMetalPreset
  /** Pointer proximity radius (px) gating `.metal-fx-glow-svg`. Locked default: `120`. */
  readonly proximityRadiusPx?: number
  /** Optional explicit ref to the adjacent reasoning pill receiving metal reflection. */
  readonly reflectTargetRef?: RefObject<HTMLElement | null>
  /** Explicit reduced-motion override; defaults to `(prefers-reduced-motion: reduce)`. */
  readonly reducedMotion?: boolean
  readonly onSend?: () => void
  readonly onStop?: () => void
  /** Mouse-down handler (e.g. `e => e.preventDefault()`) so `InputBar` focus isn't stolen on click. */
  readonly onMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>) => void
  readonly sendLabel?: string
  readonly stopLabel?: string
  readonly retryLabel?: string
  /** Optional explicit button tooltip override; falls back to the active mode label. */
  readonly title?: string | undefined
  /** Mirrors native `aria-busy` while a submission is in flight. */
  readonly ariaBusy?: boolean
  readonly disabled?: boolean
  readonly className?: string
}

const ARROW_GLYPH = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.arrowIcon}
    aria-hidden="true"
  >
    <path d="M12 19V5" />
    <path d="m5 12 7-7 7 7" />
  </svg>
)

const STOP_GLYPH = (
  <svg
    viewBox="0 0 16 16"
    fill="currentColor"
    className={styles.stopIcon}
    aria-hidden="true"
  >
    <rect x="3" y="3" width="10" height="10" rx="2.2" />
  </svg>
)

const RETRY_GLYPH = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.arrowIcon}
    aria-hidden="true"
  >
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </svg>
)

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

const METAL_SCALE_TOLERANCE_PX = 0.65
const METAL_RADIUS_TOLERANCE_PX = 1.0
const MAX_METAL_RECOVERY_ATTEMPTS = 3
const MAX_VERIFY_DISTORTED_RETRIES = 12
const METAL_DEFER_STATIC_SCALE_TIMEOUT_MS = 1200
const METAL_DEFER_TRANSITION_TIMEOUT_MS = 2000
const METAL_UNDERLAY_RETIRE_AFTER_VISIBLE_MS = 180
const METAL_UNDERLAY_FALLBACK_RETIRE_MS = 360

function readPositiveLayoutSize(
  el: HTMLElement,
): { readonly width: number; readonly height: number } | null {
  const width = el.offsetWidth
  const height = el.offsetHeight
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    return null
  }
  return { width, height }
}

function hasActiveAtlasExpandAncestor(el: HTMLElement | null): boolean {
  if (!el || typeof el.closest !== 'function') return false
  return el.closest('[data-apsis-atlas-transition="expand"], [data-atlas-flipping="true"]') !== null
}

/**
 * Returns true when an ancestor CSS/WAAPI `transform: scale(...)` is distorting `el`'s visual
 * `getBoundingClientRect()` away from its untransformed CSS layout box (`offsetWidth × offsetHeight`).
 * Returns false in layout-less test DOMs where `offsetWidth` is 0 or undefined.
 */
export function isMetalSlotScaleDistorted(el: HTMLElement | null): boolean {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false
  const layout = readPositiveLayoutSize(el)
  if (!layout) return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return true
  return (
    Math.abs(rect.width - layout.width) > METAL_SCALE_TOLERANCE_PX ||
    Math.abs(rect.height - layout.height) > METAL_SCALE_TOLERANCE_PX
  )
}

function findPrimaryMetalRoot(slotEl: HTMLElement | null): HTMLElement | null {
  if (!slotEl || typeof slotEl.querySelector !== 'function') return null
  const marked = slotEl.querySelector<HTMLElement>('[data-apsis-metal-primary="true"]')
  if (marked) return marked
  const candidate = slotEl.querySelector<HTMLElement>('.metal-fx-root')
  if (!candidate) return null
  if (
    typeof candidate.closest === 'function' &&
    candidate.closest('[data-apsis-metal-keeper="true"]') !== null
  ) {
    return null
  }
  return candidate
}

/**
 * Detects whether a mounted `metal-fx` circle instance locked onto stale/distorted geometry
 * (such as a small cornerRadius or squished backing canvas measured while an ancestor was scaled).
 */
export function isMetalFxGeometryStale(slotEl: HTMLElement | null): boolean {
  if (!slotEl || typeof slotEl.querySelector !== 'function') return false
  const layout = readPositiveLayoutSize(slotEl)
  if (!layout) return false

  const rootEl = findPrimaryMetalRoot(slotEl)
  if (!rootEl) return false

  const expectedRadius = Math.min(layout.width, layout.height) / 2
  const inlineRadius = Number.parseFloat(rootEl.style?.borderRadius ?? '')
  if (
    Number.isFinite(inlineRadius) &&
    Math.abs(inlineRadius - expectedRadius) > METAL_RADIUS_TOLERANCE_PX
  ) {
    return true
  }

  const canvasEl =
    typeof rootEl.querySelector === 'function'
      ? rootEl.querySelector<HTMLCanvasElement>('canvas.metal-fx-canvas')
      : null
  if (canvasEl && typeof canvasEl.width === 'number' && typeof canvasEl.height === 'number') {
    const dpr =
      typeof window !== 'undefined' &&
      typeof window.devicePixelRatio === 'number' &&
      window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1
    const expectedPxW = Math.max(1, Math.round(layout.width * dpr))
    const expectedPxH = Math.max(1, Math.round(layout.height * dpr))
    const pxTolerance = Math.max(1, Math.ceil(dpr * 0.75))
    if (
      Math.abs(canvasEl.width - expectedPxW) > pxTolerance ||
      Math.abs(canvasEl.height - expectedPxH) > pxTolerance
    ) {
      return true
    }
  }

  return false
}

/**
 * Detects `metal-fx@2.0.10`'s paused-canvas wipe bug: whenever `metal-fx`'s internal
 * `ResizeObserver` calls `updateInstance({ cssWidth, cssHeight })` on a `paused` instance,
 * resizing `canvas.width/height` clears the 2D backing store to 100% transparent without
 * repainting, leaving only the plain thin white inner-shadow rim.
 */
export function isMetalFxCanvasBlank(slotEl: HTMLElement | null): boolean {
  if (!slotEl || typeof slotEl.querySelector !== 'function') return false
  const rootEl = findPrimaryMetalRoot(slotEl)
  if (!rootEl || rootEl.style?.visibility !== 'visible') return false
  const canvasEl =
    typeof rootEl.querySelector === 'function'
      ? rootEl.querySelector<HTMLCanvasElement>('canvas.metal-fx-canvas')
      : null
  if (!canvasEl || canvasEl.width < 4 || canvasEl.height < 4) return false
  try {
    const ctx = canvasEl.getContext('2d')
    if (!ctx || typeof ctx.getImageData !== 'function') return false
    const data = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height).data
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 16) return false
    }
    return true
  } catch {
    return false
  }
}

const METAL_FX_PRIMARY_STYLE: CSSProperties = Object.freeze({
  background: 'var(--apsis-metal-fill)',
  borderRadius: 'var(--apsis-radius-full)',
  color: 'var(--apsis-metal-ink)',
})

interface ResolvedMetalCssTokens {
  readonly strength: number
  readonly preset: ApsisMetalPreset
  readonly proximityRadiusPx: number
}

function readMetalSendCssTokens(host: Element | null): ResolvedMetalCssTokens {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return APSIS_METAL_SEND_DEFAULTS
  }
  const target = host ?? (typeof document !== 'undefined' ? document.documentElement : null)
  if (!target) return APSIS_METAL_SEND_DEFAULTS
  try {
    const cs = window.getComputedStyle(target)
    const rawStrength = cs?.getPropertyValue?.('--apsis-metal-strength')?.trim()
    const rawPreset = cs?.getPropertyValue?.('--apsis-metal-preset')?.trim()
    const rawProximity = cs?.getPropertyValue?.('--apsis-metal-proximity')?.trim()

    const parsedStrength = rawStrength ? Number.parseFloat(rawStrength) : Number.NaN
    const strength =
      Number.isFinite(parsedStrength) && parsedStrength > 0
        ? parsedStrength
        : APSIS_METAL_SEND_DEFAULTS.strength

    const preset: ApsisMetalPreset =
      rawPreset === 'chromatic' || rawPreset === 'silver' || rawPreset === 'gold'
        ? rawPreset
        : APSIS_METAL_SEND_DEFAULTS.preset

    const parsedProximity = rawProximity ? Number.parseFloat(rawProximity) : Number.NaN
    const proximityRadiusPx =
      Number.isFinite(parsedProximity) && parsedProximity >= 0
        ? parsedProximity
        : APSIS_METAL_SEND_DEFAULTS.proximityRadiusPx

    return { strength, preset, proximityRadiusPx }
  } catch {
    return APSIS_METAL_SEND_DEFAULTS
  }
}

export function ApsisMetalSend({
  canSend,
  running,
  mode,
  strength: strengthProp,
  preset: presetProp,
  proximityRadiusPx: proximityRadiusPxProp,
  reflectTargetRef,
  reducedMotion: reducedMotionOverride,
  onSend,
  onStop,
  onMouseDown,
  sendLabel,
  stopLabel,
  retryLabel,
  title,
  ariaBusy,
  disabled = false,
  className,
}: ApsisMetalSendProps) {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const resolvedSendLabel = sendLabel ?? fallbackT('chat.composer.send')
  const resolvedStopLabel = stopLabel ?? fallbackT('chat.composer.stop')
  const resolvedRetryLabel = retryLabel ?? fallbackT('chat.composer.retryFailed')

  const prefersReduced = usePrefersReducedMotion(reducedMotionOverride)
  const motionLevel = useEffectiveMotionLevel()
  const reducedMotion = reducedMotionOverride ?? (prefersReduced || motionLevel === 'off')
  const reflectCtx = useContext(MetalReflectStateContext)
  const slotRef = useRef<HTMLDivElement | null>(null)
  const [cssTokens, setCssTokens] = useState<ResolvedMetalCssTokens>(APSIS_METAL_SEND_DEFAULTS)
  const strength = strengthProp ?? cssTokens.strength
  const preset = presetProp ?? cssTokens.preset
  const proximityRadiusPx = proximityRadiusPxProp ?? cssTokens.proximityRadiusPx
  const proximityRadiusRef = useRef<number>(proximityRadiusPx)
  proximityRadiusRef.current = proximityRadiusPx
  const [isPointerNear, setIsPointerNear] = useState<boolean>(false)
  const [hasExternalKeeper, setHasExternalKeeper] = useState<boolean>(true)
  const [metalFailed, setMetalFailed] = useState<boolean>(false)
  const [metalDeferred, setMetalDeferred] = useState<boolean>(() => {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return false
    }
    return document.querySelector('[data-apsis-atlas-transition="expand"]') !== null
  })
  const [metalMountKey, setMetalMountKey] = useState<number>(0)
  const [underlayVisible, setUnderlayVisible] = useState<boolean>(false)
  const recoveryCountRef = useRef<number>(0)
  const supported = useMemo(() => (typeof window !== 'undefined' ? isMetalFxSupported() : false), [])
  const handleMetalError = useCallback(() => {
    setMetalFailed(true)
  }, [])

  // Detect whether an ancestor already mounted <ApsisMetalContextKeeper />; if not, mount a local fallback keeper.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const existing = document.querySelector('[data-apsis-metal-keeper="true"]')
    setHasExternalKeeper(Boolean(existing))
  }, [])

  // Guard against `metal-fx` measuring a transform-scaled `getBoundingClientRect()` (e.g. during
  // Star Atlas -> Focus FLIP expand animations), which would otherwise lock `.metal-fx-root` onto
  // a small rectangular borderRadius & squished backing canvas because ResizeObserver ignores transforms.
  useIsomorphicLayoutEffect(() => {
    if (!supported || metalFailed) return
    const el = slotRef.current
    if (!el) return
    const distorted = hasActiveAtlasExpandAncestor(el) || isMetalSlotScaleDistorted(el)
    if (metalDeferred) {
      if (!distorted) {
        recoveryCountRef.current = 0
        setMetalDeferred(false)
      }
      return
    }
    if (distorted) {
      setMetalDeferred(true)
      return
    }
    if (isMetalFxGeometryStale(el) && recoveryCountRef.current < MAX_METAL_RECOVERY_ATTEMPTS) {
      recoveryCountRef.current += 1
      setUnderlayVisible(true)
      setMetalMountKey(k => k + 1)
    } else {
      recoveryCountRef.current = 0
    }
  }, [supported, metalFailed, metalDeferred, metalMountKey])

  // While deferred during an ancestor scale/expand transition, resume <MetalFx> on the exact frame
  // the transition finishes and the slot returns to untransformed 1:1 geometry.
  useEffect(() => {
    if (!supported || metalFailed || !metalDeferred) return
    if (typeof window === 'undefined') return
    const el = slotRef.current
    if (!el) return

    let cancelled = false
    let rafId = 0
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let lastRectW = -1
    let lastRectH = -1
    let staticFrames = 0

    const tryResume = (): boolean => {
      if (cancelled) return true
      const currentEl = slotRef.current
      if (!currentEl) return true
      const expanding = hasActiveAtlasExpandAncestor(currentEl)
      const distorted = isMetalSlotScaleDistorted(currentEl)
      if (!expanding && !distorted) {
        recoveryCountRef.current = 0
        setUnderlayVisible(true)
        setMetalDeferred(false)
        setMetalMountKey(k => k + 1)
        return true
      }
      return false
    }

    const schedulePoll = (): void => {
      if (cancelled || rafId !== 0 || typeof requestAnimationFrame !== 'function') return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        if (tryResume()) return
        const currentEl = slotRef.current
        if (!currentEl) return
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const elapsed = now - startedAt
        const expanding = hasActiveAtlasExpandAncestor(currentEl)
        const rect =
          typeof currentEl.getBoundingClientRect === 'function'
            ? currentEl.getBoundingClientRect()
            : { width: 0, height: 0 }
        if (
          Math.abs(rect.width - lastRectW) < 0.25 &&
          Math.abs(rect.height - lastRectH) < 0.25
        ) {
          staticFrames += 1
        } else {
          lastRectW = rect.width
          lastRectH = rect.height
          staticFrames = 0
        }
        if (
          (!expanding && elapsed >= METAL_DEFER_STATIC_SCALE_TIMEOUT_MS && staticFrames >= 6) ||
          elapsed >= METAL_DEFER_TRANSITION_TIMEOUT_MS
        ) {
          return
        }
        schedulePoll()
      })
    }

    const shellEl =
      typeof el.closest === 'function'
        ? el.closest('[data-apsis-atlas-transition], [data-apsis-root-shell]')
        : null
    const atlasWinEl =
      typeof el.closest === 'function' ? el.closest('[data-atlas-window-id]') : null
    let shellObserver: MutationObserver | null = null
    if ((shellEl || atlasWinEl) && typeof MutationObserver !== 'undefined') {
      shellObserver = new MutationObserver(() => {
        if (!tryResume()) {
          schedulePoll()
        }
      })
      if (shellEl) {
        shellObserver.observe(shellEl, {
          attributes: true,
          attributeFilter: ['data-apsis-atlas-transition'],
        })
      }
      if (atlasWinEl && atlasWinEl !== shellEl) {
        shellObserver.observe(atlasWinEl, {
          attributes: true,
          attributeFilter: ['data-atlas-flipping'],
        })
      }
    }

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        tryResume()
      })
      ro.observe(el)
    }

    if (!tryResume()) {
      schedulePoll()
    }

    return () => {
      cancelled = true
      if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      shellObserver?.disconnect()
      ro?.disconnect()
    }
  }, [supported, metalFailed, metalDeferred])

  // Self-heal an already-mounted <MetalFx> instance if an ancestor expand/spawn/FLIP transition or
  // mid-animation ResizeObserver callback corrupted its geometry or wiped its paused 2D canvas.
  useEffect(() => {
    if (!supported || metalFailed || metalDeferred) return
    if (typeof window === 'undefined') return
    const el = slotRef.current
    if (!el) return

    let cancelled = false
    let raf1 = 0
    let raf2 = 0
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let distortedRetries = 0

    const verifySteadyGeometry = (): void => {
      if (cancelled) return
      const currentEl = slotRef.current
      if (!currentEl) return
      if (hasActiveAtlasExpandAncestor(currentEl)) return
      if (isMetalSlotScaleDistorted(currentEl)) {
        if (
          distortedRetries < MAX_VERIFY_DISTORTED_RETRIES &&
          typeof requestAnimationFrame === 'function'
        ) {
          distortedRetries += 1
          raf2 = requestAnimationFrame(() => {
            raf2 = 0
            verifySteadyGeometry()
          })
        }
        return
      }
      distortedRetries = 0
      if (
        isMetalFxGeometryStale(currentEl) &&
        recoveryCountRef.current < MAX_METAL_RECOVERY_ATTEMPTS
      ) {
        recoveryCountRef.current += 1
        setUnderlayVisible(true)
        setMetalMountKey(k => k + 1)
        return
      }
      if (isMetalFxCanvasBlank(currentEl)) {
        const rootEl = findPrimaryMetalRoot(currentEl)
        const canvasEl =
          rootEl && typeof rootEl.querySelector === 'function'
            ? rootEl.querySelector<HTMLCanvasElement>('canvas.metal-fx-canvas')
            : null
        if (canvasEl && typeof redrawInstance === 'function') {
          try {
            redrawInstance(canvasEl)
          } catch {
            // Fall through to clean remount below if redraw fails
          }
        }
        if (
          isMetalFxCanvasBlank(currentEl) &&
          recoveryCountRef.current < MAX_METAL_RECOVERY_ATTEMPTS
        ) {
          recoveryCountRef.current += 1
          setUnderlayVisible(true)
          setMetalMountKey(k => k + 1)
        }
      }
    }

    const scheduleVerify = (): void => {
      if (cancelled) return
      distortedRetries = 0
      if (typeof requestAnimationFrame !== 'function') {
        verifySteadyGeometry()
        return
      }
      if (raf1 !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf1)
      if (raf2 !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf2)
      raf1 = requestAnimationFrame(() => {
        raf1 = 0
        raf2 = requestAnimationFrame(() => {
          raf2 = 0
          verifySteadyGeometry()
        })
      })
    }

    const shellEl =
      typeof el.closest === 'function'
        ? el.closest('[data-apsis-atlas-transition], [data-apsis-root-shell]')
        : null
    const atlasWinEl =
      typeof el.closest === 'function' ? el.closest('[data-atlas-window-id]') : null
    let shellObserver: MutationObserver | null = null
    if ((shellEl || atlasWinEl) && typeof MutationObserver !== 'undefined') {
      shellObserver = new MutationObserver(() => {
        const currentEl = slotRef.current
        if (!currentEl) return
        if (!hasActiveAtlasExpandAncestor(currentEl)) {
          scheduleVerify()
        }
      })
      if (shellEl) {
        shellObserver.observe(shellEl, {
          attributes: true,
          attributeFilter: ['data-apsis-atlas-transition'],
        })
      }
      if (atlasWinEl && atlasWinEl !== shellEl) {
        shellObserver.observe(atlasWinEl, {
          attributes: true,
          attributeFilter: ['data-atlas-flipping'],
        })
      }
    }

    // Watch `canvas.metal-fx-canvas` width/height attribute mutations directly: whenever `metal-fx`'s
    // internal ResizeObserver resizes the backing store while paused, repaint immediately via `redrawInstance`.
    let canvasObserver: MutationObserver | null = null
    const rootEl = findPrimaryMetalRoot(el)
    const canvasEl =
      rootEl && typeof rootEl.querySelector === 'function'
        ? rootEl.querySelector<HTMLCanvasElement>('canvas.metal-fx-canvas')
        : null
    if (canvasEl && typeof MutationObserver !== 'undefined') {
      canvasObserver = new MutationObserver(() => {
        scheduleVerify()
      })
      canvasObserver.observe(canvasEl, {
        attributes: true,
        attributeFilter: ['width', 'height'],
      })
    }

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        scheduleVerify()
      })
      ro.observe(el)
    }

    let io: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            scheduleVerify()
            break
          }
        }
      })
      io.observe(el)
    }

    // Post-mount settle verification catches any paused canvas cleared by an initial subpixel/spawn resize.
    settleTimer = setTimeout(() => {
      settleTimer = null
      scheduleVerify()
    }, 260)

    return () => {
      cancelled = true
      if (settleTimer !== null) clearTimeout(settleTimer)
      if (raf1 !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf1)
      if (raf2 !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf2)
      shellObserver?.disconnect()
      canvasObserver?.disconnect()
      ro?.disconnect()
      io?.disconnect()
    }
  }, [supported, metalFailed, metalDeferred, metalMountKey])

  // Retire the seamless circular underlay once <MetalFx> finishes its first WebGL copy & fade-in.
  useEffect(() => {
    if (!underlayVisible || metalDeferred) return
    let retired = false
    let retireTimer: ReturnType<typeof setTimeout> | null = null
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null
    let styleObserver: MutationObserver | null = null

    const retireNow = (): void => {
      if (retired) return
      retired = true
      if (retireTimer !== null) {
        clearTimeout(retireTimer)
        retireTimer = null
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      styleObserver?.disconnect()
      styleObserver = null
      setUnderlayVisible(false)
    }

    const scheduleAfterMetalVisible = (): void => {
      if (retired || retireTimer !== null) return
      retireTimer = setTimeout(retireNow, METAL_UNDERLAY_RETIRE_AFTER_VISIBLE_MS)
    }

    const rootEl = findPrimaryMetalRoot(slotRef.current)
    if (rootEl) {
      if (rootEl.style?.visibility === 'visible') {
        scheduleAfterMetalVisible()
      } else if (typeof MutationObserver !== 'undefined') {
        styleObserver = new MutationObserver(() => {
          if (rootEl.style?.visibility === 'visible') {
            scheduleAfterMetalVisible()
          }
        })
        styleObserver.observe(rootEl, { attributes: true, attributeFilter: ['style'] })
      }
    }

    fallbackTimer = setTimeout(retireNow, METAL_UNDERLAY_FALLBACK_RETIRE_MS)

    return () => {
      retired = true
      if (retireTimer !== null) clearTimeout(retireTimer)
      if (fallbackTimer !== null) clearTimeout(fallbackTimer)
      styleObserver?.disconnect()
    }
  }, [underlayVisible, metalMountKey, metalDeferred])

  // Sync CSS-token-backed metal FX defaults (`U26`) when props are omitted & across theme changes.
  useEffect(() => {
    if (
      strengthProp !== undefined &&
      presetProp !== undefined &&
      proximityRadiusPxProp !== undefined
    ) {
      return
    }
    const sync = () => {
      const next = readMetalSendCssTokens(slotRef.current)
      setCssTokens(prev =>
        prev.strength === next.strength &&
        prev.preset === next.preset &&
        prev.proximityRadiusPx === next.proximityRadiusPx
          ? prev
          : next,
      )
    }
    sync()
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-apsis-theme', 'class', 'style'],
    })
    return () => observer.disconnect()
  }, [strengthProp, presetProp, proximityRadiusPxProp])

  // Track pointer proximity via rAF-throttled cached rect + discrete boolean state (`D4A-03`)
  // so arbitrary cursor movement across the viewport never triggers per-pixel reflows or re-renders.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    if (reducedMotion) return
    let cachedRect: { readonly cx: number; readonly cy: number; readonly valid: boolean } | null = null
    let rafId = 0
    let pendingX = 0
    let pendingY = 0
    let hasPending = false

    const readCachedCenter = (): { readonly cx: number; readonly cy: number; readonly valid: boolean } | null => {
      if (cachedRect !== null) return cachedRect
      const el = slotRef.current
      if (!el || typeof el.getBoundingClientRect !== 'function') return null
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) {
        return { cx: 0, cy: 0, valid: false }
      }
      cachedRect = {
        cx: rect.left + rect.width / 2,
        cy: rect.top + rect.height / 2,
        valid: true,
      }
      return cachedRect
    }

    const invalidateRect = () => {
      cachedRect = null
    }

    const evaluateProximity = () => {
      rafId = 0
      if (!hasPending) return
      hasPending = false
      const center = readCachedCenter()
      if (!center || !center.valid) {
        setIsPointerNear(false)
        return
      }
      const radius = proximityRadiusRef.current
      const dx = pendingX - center.cx
      const dy = pendingY - center.cy
      const near = Number.isFinite(radius) && radius >= 0 && dx * dx + dy * dy <= radius * radius
      setIsPointerNear(prev => (prev === near ? prev : near))
    }

    const handlePointerMove = (event: PointerEvent) => {
      pendingX = event.clientX
      pendingY = event.clientY
      hasPending = true
      if (typeof window.requestAnimationFrame === 'function') {
        if (!rafId) {
          rafId = window.requestAnimationFrame(evaluateProximity)
        }
      } else {
        evaluateProximity()
      }
    }

    const resetProximity = () => {
      hasPending = false
      if (rafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
      cachedRect = null
      setIsPointerNear(false)
    }

    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    window.addEventListener('resize', invalidateRect, { passive: true })
    window.addEventListener('scroll', invalidateRect, { passive: true, capture: true })
    document.addEventListener('pointerleave', resetProximity)
    window.addEventListener('blur', resetProximity)
    return () => {
      if (rafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('resize', invalidateRect)
      window.removeEventListener('scroll', invalidateRect, true)
      document.removeEventListener('pointerleave', resetProximity)
      window.removeEventListener('blur', resetProximity)
    }
  }, [reducedMotion])

  const effectiveMode: ApsisMetalSendMode = mode ?? (running ? 'stop' : 'send')
  const isStopMode = effectiveMode === 'stop'
  const effectiveCanSend = canSend && !disabled
  const effectiveDistancePx = isPointerNear ? 0 : Number.POSITIVE_INFINITY
  const flowing = shouldMetalFlow({
    canSend: effectiveCanSend,
    running,
    isStopMode,
    disabled,
    distancePx: effectiveDistancePx,
    proximityRadiusPx,
    reducedMotion,
  })
  const paused = !flowing
  const glowActive = shouldShowMetalGlow({
    canSend: effectiveCanSend,
    running,
    isStopMode,
    disabled,
    distancePx: effectiveDistancePx,
    proximityRadiusPx,
    reducedMotion,
  })

  const effectiveReflectRef = reflectTargetRef ?? reflectCtx?.targetRef ?? null
  const reflectVersion = reflectCtx?.version ?? 0

  const reflectionTargets = useMemo<ReadonlyArray<MetalFxReflectionTarget>>(() => {
    if (paused || reducedMotion || !effectiveReflectRef) return []
    return [{ ref: effectiveReflectRef, strength: 1 }]
  }, [paused, reducedMotion, effectiveReflectRef, reflectVersion])

  const actionLabel = isStopMode
    ? resolvedStopLabel
    : effectiveMode === 'retry'
      ? resolvedRetryLabel
      : resolvedSendLabel
  const actionGlyph = isStopMode
    ? STOP_GLYPH
    : effectiveMode === 'retry'
      ? RETRY_GLYPH
      : ARROW_GLYPH
  const buttonDisabled = isStopMode ? disabled : !effectiveCanSend
  const handleActionClick = () => {
    if (isStopMode) {
      if (!disabled) onStop?.()
      return
    }
    if (effectiveCanSend) onSend?.()
  }

  const fallbackButton = (
    <button
      type="button"
      className={styles.fallbackBtn}
      aria-label={actionLabel}
      title={title ?? actionLabel}
      aria-busy={ariaBusy || undefined}
      disabled={buttonDisabled}
      onMouseDown={onMouseDown}
      onClick={handleActionClick}
    >
      {actionGlyph}
    </button>
  )

  return (
    <div
      ref={slotRef}
      className={className ? `${styles.slot} ${className}` : styles.slot}
      data-apsis-metal-send="true"
      data-apsis-metal-mode={effectiveMode}
      data-apsis-metal-can-send={effectiveCanSend ? 'true' : 'false'}
      data-apsis-metal-running={running ? 'true' : 'false'}
      data-apsis-metal-paused={paused ? 'true' : 'false'}
      data-apsis-metal-glow={glowActive ? 'true' : 'false'}
      data-apsis-metal-deferred={metalDeferred ? 'true' : undefined}
    >
      {!hasExternalKeeper && !metalFailed && <ApsisMetalContextKeeper preset={preset} />}

      {supported && !metalFailed && !metalDeferred ? (
        <>
          {underlayVisible && (
            <span
              className={
                buttonDisabled ? `${styles.underlay} ${styles.underlayDisabled}` : styles.underlay
              }
              data-apsis-metal-underlay="true"
              aria-hidden="true"
            >
              {actionGlyph}
            </span>
          )}
          <MetalFxErrorBoundary fallback={fallbackButton} onError={handleMetalError}>
            <MetalFx
              key={metalMountKey}
              data-apsis-metal-primary="true"
              variant="circle"
              preset={preset}
              theme="dark"
              strength={strength}
              paused={paused}
              innerShadow
              disableGlow={false}
              reflectionTargets={reflectionTargets}
              style={METAL_FX_PRIMARY_STYLE}
            >
              <button
                type="button"
                className={styles.innerBtn}
                aria-label={actionLabel}
                title={title ?? actionLabel}
                aria-busy={ariaBusy || undefined}
                disabled={buttonDisabled}
                onMouseDown={onMouseDown}
                onClick={handleActionClick}
              >
                {actionGlyph}
              </button>
            </MetalFx>
          </MetalFxErrorBoundary>
        </>
      ) : (
        fallbackButton
      )}
    </div>
  )
}

export const METAL_FX_STYLE_ELEMENT_ID = 'metal-fx-styles'

/**
 * Removes the `<style id="metal-fx-styles">` tag injected by `metal-fx@2.0.10` during hot-disable
 * teardown so disabling `@apsis-ai/ui-shell` leaves zero DOM residue.
 */
export function cleanupMetalFxStyleResidue(doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined)
  targetDoc?.getElementById(METAL_FX_STYLE_ELEMENT_ID)?.remove()
}

export { isMetalFxSupported }
