/**
 * Pure single-chat micro-FX stage & hero-effect mutual exclusion resolver (00 §4, §5 & §8).
 *
 * Guarantees at most ONE protagonist effect is active on screen at any moment:
 *   - thinking / tool / search running -> hero = 'thinking-orbs' (beam off, metal stop ring calm/static unless hovered <= 120px)
 *   - streaming final reply            -> hero = 'border-beam'   (orbs off, metal stop ring calm/static unless hovered <= 120px)
 *   - composing (sendable text, idle)  -> hero = 'metal-fx'      (beam off, orbs off)
 *   - idle (empty draft, not running)  -> hero = 'none'          (all animated FX parked)
 */

export type ChatFxActivity = 'idle' | 'composing' | 'thinking' | 'tool' | 'search' | 'streaming'

export type ChatFxHero = 'none' | 'metal-fx' | 'thinking-orbs' | 'border-beam'

export type ApsisOrbState = 'solving' | 'working' | 'searching'

export type ApsisOrbPalette = 'warm-white' | 'champagne' | 'slate'

export type ApsisMetalPreset = 'chromatic' | 'silver' | 'gold'

export type ApsisAttachMenuMode = 'gooey' | 'glass'

export const APSIS_BORDER_BEAM_DEFAULTS = Object.freeze({
  spreadPx: 36,
  durationSec: 8.4,
  opacity: 0.37,
  borderRadiusPx: 18,
} as const)

export const APSIS_THINKING_ORB_DEFAULTS = Object.freeze({
  state: 'solving' as ApsisOrbState,
  palette: 'warm-white' as ApsisOrbPalette,
  size: 22,
  speed: 1,
} as const)

export const APSIS_METAL_SEND_DEFAULTS = Object.freeze({
  strength: 1,
  preset: 'chromatic' as ApsisMetalPreset,
  proximityRadiusPx: 120,
} as const)

export const APSIS_ATTACH_MENU_DEFAULTS = Object.freeze({
  mode: 'gooey' as ApsisAttachMenuMode,
  gooeyBlurPx: 7,
  gooeyContrast: 20,
} as const)

export interface ChatFxStageInput {
  /** Whether the assistant is actively running a turn. */
  readonly running: boolean
  /** Whether the composer has sendable text or attachment content. */
  readonly hasSendableText: boolean
  /** Active execution phase while `running === true`. Defaults to `'thinking'` when omitted. */
  readonly phase?: 'thinking' | 'tool' | 'search' | 'streaming' | null
  /** Whether reduced-motion preference is enabled. */
  readonly reducedMotion?: boolean
}

export interface ChatFxStageResolution {
  readonly stage: ChatFxActivity
  readonly hero: ChatFxHero
  readonly beamActive: boolean
  readonly orbsActive: boolean
  readonly orbState: ApsisOrbState | null
  readonly metalVisible: boolean
  readonly metalFlowing: boolean
  readonly reducedMotion: boolean
}

export function resolveChatFxStage(input: ChatFxStageInput): ChatFxStageResolution {
  const reducedMotion = Boolean(input.reducedMotion)

  if (input.running) {
    const activePhase = input.phase ?? 'thinking'
    if (activePhase === 'streaming') {
      return {
        stage: 'streaming',
        hero: 'border-beam',
        beamActive: true,
        orbsActive: false,
        orbState: null,
        metalVisible: true,
        metalFlowing: false,
        reducedMotion,
      }
    }

    const orbState: ApsisOrbState =
      activePhase === 'search' ? 'searching' : activePhase === 'tool' ? 'solving' : 'working'

    return {
      stage: activePhase,
      hero: 'thinking-orbs',
      beamActive: false,
      orbsActive: true,
      orbState,
      metalVisible: true,
      metalFlowing: false,
      reducedMotion,
    }
  }

  if (input.hasSendableText) {
    return {
      stage: 'composing',
      hero: 'metal-fx',
      beamActive: false,
      orbsActive: false,
      orbState: null,
      metalVisible: true,
      metalFlowing: !reducedMotion,
      reducedMotion,
    }
  }

  return {
    stage: 'idle',
    hero: 'none',
    beamActive: false,
    orbsActive: false,
    orbState: null,
    metalVisible: true,
    metalFlowing: false,
    reducedMotion,
  }
}

export interface MetalGlowGateInput {
  readonly canSend: boolean
  readonly running: boolean
  readonly distancePx: number
  readonly proximityRadiusPx?: number
  readonly reducedMotion?: boolean
  /** Whether the button is in `'stop'` mode (defaults to `running` when omitted). */
  readonly isStopMode?: boolean
  /** Whether the button is explicitly disabled. */
  readonly disabled?: boolean
}

export type MetalMotionGateInput = MetalGlowGateInput

function isPointerNearMetal(distancePx: number, proximityRadiusPx?: number): boolean {
  const radius = proximityRadiusPx ?? APSIS_METAL_SEND_DEFAULTS.proximityRadiusPx
  return Number.isFinite(distancePx) && distancePx >= 0 && distancePx <= radius
}

/**
 * Pure motion predicate controlling whether the liquid-metal ring actively flows (`!paused`).
 * - `reducedMotion` or `disabled`: always `false` (calm static frame).
 * - Running / stop mode: calm static frame when pointer is away (preserving §5 single-protagonist
 *   separation with `thinking-orbs` / `border-beam`), waking to flow smoothly when pointer enters
 *   `proximityRadiusPx` (default 120px) and the button is actionable.
 * - Idle send / retry mode: flows continuously whenever `canSend` is true; static when empty.
 */
export function shouldMetalFlow(input: MetalMotionGateInput): boolean {
  if (input.reducedMotion || input.disabled) return false
  const isStop = input.isStopMode ?? input.running
  const actionable = isStop ? true : input.canSend
  if (!actionable) return false
  if (input.running || isStop) {
    return isPointerNearMetal(input.distancePx, input.proximityRadiusPx)
  }
  return true
}

/**
 * Pure proximity glow predicate for `.metal-fx-glow-svg`.
 * Glow lights up ONLY when motion is not reduced, button is not disabled, pointer distance is
 * within `proximityRadiusPx` (default 120px), and the button is actionable (`stop` while running,
 * or `canSend` in send/retry mode).
 */
export function shouldShowMetalGlow(input: MetalGlowGateInput): boolean {
  if (input.reducedMotion || input.disabled) return false
  if (!isPointerNearMetal(input.distancePx, input.proximityRadiusPx)) return false
  const isStop = input.isStopMode ?? input.running
  return isStop ? true : input.canSend
}
