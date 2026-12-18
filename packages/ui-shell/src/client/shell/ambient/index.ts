export {
  ApsisPageAmbientCanvas,
  type ApsisPageAmbientCanvasProps,
} from './ApsisPageAmbientCanvas.js'
export {
  PageAmbientEngine,
  type PageAmbientEngineOptions,
  type PageAmbientStatus,
} from './engine.js'
export {
  AMBIENT_RIBBON_GROUPS,
  computeClosureFactors,
  evalGeoTangentAngle,
  evalPolygonTangentAngle,
  evalRibbonPhaseWeights,
  isClosedAmbientGeo,
  smootherstep,
  type AmbientGeoType,
  type AmbientRibbonColorRole,
  type AmbientRibbonGroupSpec,
  type RibbonPhaseWeights,
} from './geometry.js'
export {
  clonePaletteMutable,
  DEFAULT_PAGE_AMBIENT_CONFIG,
  lerpPaletteInPlace,
  normalizePageAmbientConfig,
  PAGE_AMBIENT_THEME_PALETTES,
  PALETTE_KEYS,
  readHostApsisThemeId,
  resolvePageAmbientPalette,
  sampleAmbientColor,
  type MutablePageAmbientPalette,
  type PageAmbientConfig,
  type PageAmbientPalette,
  type RgbTuple,
} from './palettes.js'
