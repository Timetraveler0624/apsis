import {
  Component,
  createContext,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isMetalFxSupported, MetalFx, type MetalFxReflectionTarget } from 'metal-fx'
import { createShellTranslator } from '../i18n.js'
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

export function ApsisMetalSend({
  canSend,
  running,
  mode,
  strength = APSIS_METAL_SEND_DEFAULTS.strength,
  preset = APSIS_METAL_SEND_DEFAULTS.preset,
  proximityRadiusPx = APSIS_METAL_SEND_DEFAULTS.proximityRadiusPx,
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

  const reducedMotion = usePrefersReducedMotion(reducedMotionOverride)
  const reflectCtx = useContext(MetalReflectStateContext)
  const slotRef = useRef<HTMLDivElement | null>(null)
  const [pointerDist, setPointerDist] = useState<number>(Number.POSITIVE_INFINITY)
  const [hasExternalKeeper, setHasExternalKeeper] = useState<boolean>(true)
  const [metalFailed, setMetalFailed] = useState<boolean>(false)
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

  // Track pointer Euclidean distance to button center for proximity-gated glow.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const handlePointerMove = (event: PointerEvent) => {
      const el = slotRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      setPointerDist(Math.hypot(event.clientX - cx, event.clientY - cy))
    }
    const resetDistance = () => {
      setPointerDist(Number.POSITIVE_INFINITY)
    }

    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    document.addEventListener('pointerleave', resetDistance)
    window.addEventListener('blur', resetDistance)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      document.removeEventListener('pointerleave', resetDistance)
      window.removeEventListener('blur', resetDistance)
    }
  }, [])

  const effectiveMode: ApsisMetalSendMode = mode ?? (running ? 'stop' : 'send')
  const isStopMode = effectiveMode === 'stop'
  const effectiveCanSend = canSend && !disabled
  const flowing = shouldMetalFlow({
    canSend: effectiveCanSend,
    running,
    isStopMode,
    disabled,
    distancePx: pointerDist,
    proximityRadiusPx,
    reducedMotion,
  })
  const paused = !flowing
  const glowActive = shouldShowMetalGlow({
    canSend: effectiveCanSend,
    running,
    isStopMode,
    disabled,
    distancePx: pointerDist,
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
    >
      {!hasExternalKeeper && !metalFailed && <ApsisMetalContextKeeper preset={preset} />}

      {supported && !metalFailed ? (
        <MetalFxErrorBoundary fallback={fallbackButton} onError={handleMetalError}>
          <MetalFx
            variant="circle"
            preset={preset}
            theme="dark"
            strength={strength}
            paused={paused}
            innerShadow
            disableGlow={false}
            reflectionTargets={reflectionTargets}
            style={{
              background: 'var(--apsis-metal-fill)',
              borderRadius: 'var(--apsis-radius-full)',
              color: 'var(--apsis-metal-ink)',
            }}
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
