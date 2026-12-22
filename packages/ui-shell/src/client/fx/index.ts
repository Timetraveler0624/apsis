export {
  APSIS_ATTACH_MENU_DEFAULTS,
  APSIS_BORDER_BEAM_DEFAULTS,
  APSIS_METAL_SEND_DEFAULTS,
  APSIS_THINKING_ORB_DEFAULTS,
  resolveChatFxStage,
  shouldMetalFlow,
  shouldShowMetalGlow,
  type ApsisAttachMenuMode,
  type ApsisMetalPreset,
  type ApsisOrbPalette,
  type ApsisOrbState,
  type ChatFxActivity,
  type ChatFxHero,
  type ChatFxStageInput,
  type ChatFxStageResolution,
  type MetalGlowGateInput,
  type MetalMotionGateInput,
} from './stage.js'

export { usePrefersReducedMotion } from './reduced-motion.js'

export { ApsisBorderBeam, type ApsisBorderBeamProps } from './ApsisBorderBeam.js'

export {
  ApsisThinkingOrb,
  resolveOrbPresetSize,
  type ApsisThinkingOrbProps,
} from './ApsisThinkingOrb.js'

export {
  ApsisMetalContextKeeper,
  ApsisMetalReflectScope,
  ApsisMetalSend,
  cleanupMetalFxStyleResidue,
  isMetalFxCanvasBlank,
  isMetalFxGeometryStale,
  isMetalFxSupported,
  isMetalSlotScaleDistorted,
  METAL_FX_STYLE_ELEMENT_ID,
  useMetalReflectTarget,
  type ApsisMetalContextKeeperProps,
  type ApsisMetalSendMode,
  type ApsisMetalSendProps,
} from './ApsisMetalSend.js'

export {
  ApsisAttachMenu,
  type ApsisAttachMenuItem,
  type ApsisAttachMenuProps,
} from './ApsisAttachMenu.js'
