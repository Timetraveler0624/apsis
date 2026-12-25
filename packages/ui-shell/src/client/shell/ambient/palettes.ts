/*
 * Optical theme palettes & signed-off defaults for the Apsis Page Ambient Backdrop
 * ("Ambient Drift" / 流光织境, UX-2.5A).
 *
 * Design invariants:
 * - Zero aurora mesh fog (pure theme vertical base + gentle vignette + anti-banding dither;
 *   avoids generic blue-purple AI gradient aesthetics).
 * - ~74% calm low-saturation silver-slate base elements paired with ~26% crisp jewel accents.
 * - Slow deep-breathing cadence (`0.378` time scale ≈ 0.42 × 0.90) with lush element presence.
 * - All 10 built-in Apsis themes stored as normalized [r, g, b] tuples (zero CSS hex literals,
 *   100% lint:tokens compliant); unknown custom themes fall back to computed CSS custom properties.
 */

export type RgbTuple = readonly [number, number, number]

export interface PageAmbientPalette {
  readonly baseTop: RgbTuple
  readonly baseMid: RgbTuple
  readonly baseBottom: RgbTuple
  readonly muteA: RgbTuple
  readonly muteB: RgbTuple
  readonly colA: RgbTuple
  readonly colB: RgbTuple
  readonly colC: RgbTuple
  readonly colD: RgbTuple
  readonly colE: RgbTuple
}

export interface MutablePageAmbientPalette {
  baseTop: [number, number, number]
  baseMid: [number, number, number]
  baseBottom: [number, number, number]
  muteA: [number, number, number]
  muteB: [number, number, number]
  colA: [number, number, number]
  colB: [number, number, number]
  colC: [number, number, number]
  colD: [number, number, number]
  colE: [number, number, number]
}

export interface PageAmbientConfig {
  /** Time scale multiplier (signed-off default: 0.42 * 0.90 = 0.378 slow breathing pace). */
  readonly timeScale: number
  /** Fraction [0..1] of bokeh/particles receiving crisp jewel accent tint (signed-off default: 0.26). */
  readonly accentRatio: number
  /** Chromatic purity multiplier on jewel accents (signed-off default: 1.50). */
  readonly chroma: number
  /** Bokeh layer presence gain (signed-off lush preset: 1.30). */
  readonly bokehGain: number
  /** Morphing ribbon presence gain (signed-off lush preset: 1.30). */
  readonly ribbonGain: number
  /** Particle & geometric vertex glint gain (signed-off lush preset: 1.32). */
  readonly particleGain: number
}

export const DEFAULT_PAGE_AMBIENT_CONFIG: PageAmbientConfig = Object.freeze({
  timeScale: 0.378,
  accentRatio: 0.26,
  chroma: 1.5,
  bokehGain: 1.3,
  ribbonGain: 1.3,
  particleGain: 1.32,
})

function rgb(r: number, g: number, b: number): RgbTuple {
  return Object.freeze([r / 255, g / 255, b / 255] as const)
}

/**
 * Curated optical palettes for all 10 built-in Apsis themes (`tokens.css` §1).
 * Each palette defines a deep calm base ramp (never dead black), two muted silver-mist
 * primary tones (74% of elements), and five luminous jewel accents (26% of elements).
 */
export const PAGE_AMBIENT_THEME_PALETTES: Readonly<Record<string, PageAmbientPalette>> = Object.freeze({
  nord: Object.freeze({
    baseTop: rgb(34, 42, 56),
    baseMid: rgb(27, 34, 46),
    baseBottom: rgb(20, 25, 35),
    muteA: rgb(183, 199, 217),
    muteB: rgb(143, 161, 182),
    colA: rgb(72, 201, 242),
    colB: rgb(166, 126, 248),
    colC: rgb(248, 196, 108),
    colD: rgb(68, 223, 194),
    colE: rgb(242, 128, 174),
  }),
  'neutral-gray': Object.freeze({
    baseTop: rgb(32, 32, 33),
    baseMid: rgb(26, 26, 27),
    baseBottom: rgb(20, 20, 21),
    muteA: rgb(196, 196, 194),
    muteB: rgb(148, 148, 148),
    colA: rgb(116, 196, 228),
    colB: rgb(168, 152, 224),
    colC: rgb(244, 198, 122),
    colD: rgb(104, 208, 192),
    colE: rgb(228, 146, 174),
  }),
  graphite: Object.freeze({
    baseTop: rgb(32, 38, 46),
    baseMid: rgb(25, 30, 37),
    baseBottom: rgb(19, 23, 29),
    muteA: rgb(184, 195, 206),
    muteB: rgb(141, 153, 166),
    colA: rgb(110, 192, 228),
    colB: rgb(162, 140, 224),
    colC: rgb(242, 192, 120),
    colD: rgb(94, 202, 192),
    colE: rgb(226, 138, 168),
  }),
  'warm-charcoal': Object.freeze({
    baseTop: rgb(38, 34, 31),
    baseMid: rgb(30, 27, 24),
    baseBottom: rgb(22, 20, 18),
    muteA: rgb(201, 192, 181),
    muteB: rgb(154, 144, 133),
    colA: rgb(132, 191, 214),
    colB: rgb(186, 142, 212),
    colC: rgb(248, 196, 110),
    colD: rgb(108, 198, 186),
    colE: rgb(238, 142, 132),
  }),
  'slate-teal': Object.freeze({
    baseTop: rgb(33, 42, 46),
    baseMid: rgb(26, 34, 38),
    baseBottom: rgb(19, 25, 29),
    muteA: rgb(178, 199, 202),
    muteB: rgb(134, 157, 162),
    colA: rgb(88, 218, 222),
    colB: rgb(138, 162, 234),
    colC: rgb(244, 196, 116),
    colD: rgb(104, 224, 188),
    colE: rgb(226, 142, 174),
  }),
  'mist-violet': Object.freeze({
    baseTop: rgb(36, 34, 50),
    baseMid: rgb(28, 27, 40),
    baseBottom: rgb(21, 20, 31),
    muteA: rgb(192, 190, 210),
    muteB: rgb(147, 144, 170),
    colA: rgb(132, 178, 248),
    colB: rgb(188, 132, 246),
    colC: rgb(246, 202, 132),
    colD: rgb(96, 212, 206),
    colE: rgb(240, 138, 182),
  }),
  night: Object.freeze({
    baseTop: rgb(18, 29, 39),
    baseMid: rgb(13, 22, 31),
    baseBottom: rgb(9, 16, 23),
    muteA: rgb(169, 190, 205),
    muteB: rgb(127, 152, 171),
    colA: rgb(82, 194, 232),
    colB: rgb(134, 138, 242),
    colC: rgb(246, 192, 108),
    colD: rgb(66, 212, 190),
    colE: rgb(226, 125, 166),
  }),
  'blue-hour': Object.freeze({
    baseTop: rgb(17, 32, 70),
    baseMid: rgb(12, 23, 51),
    baseBottom: rgb(8, 16, 34),
    muteA: rgb(176, 192, 222),
    muteB: rgb(125, 146, 190),
    colA: rgb(100, 162, 255),
    colB: rgb(200, 128, 242),
    colC: rgb(255, 210, 126),
    colD: rgb(78, 208, 230),
    colE: rgb(246, 140, 196),
  }),
  'misty-rain': Object.freeze({
    baseTop: rgb(29, 26, 38),
    baseMid: rgb(21, 19, 29),
    baseBottom: rgb(15, 14, 21),
    muteA: rgb(194, 188, 203),
    muteB: rgb(148, 141, 162),
    colA: rgb(136, 174, 244),
    colB: rgb(196, 136, 240),
    colC: rgb(245, 196, 124),
    colD: rgb(98, 206, 200),
    colE: rgb(236, 138, 182),
  }),
  'ink-teal': Object.freeze({
    baseTop: rgb(17, 31, 38),
    baseMid: rgb(12, 23, 28),
    baseBottom: rgb(8, 17, 21),
    muteA: rgb(168, 194, 196),
    muteB: rgb(124, 154, 158),
    colA: rgb(74, 230, 220),
    colB: rgb(108, 166, 242),
    colC: rgb(246, 190, 112),
    colD: rgb(108, 232, 184),
    colE: rgb(226, 138, 168),
  }),
})

export const PALETTE_KEYS = [
  'baseTop',
  'baseMid',
  'baseBottom',
  'muteA',
  'muteB',
  'colA',
  'colB',
  'colC',
  'colD',
  'colE',
] as const

export function normalizePageAmbientConfig(
  override?: Partial<PageAmbientConfig>,
): PageAmbientConfig {
  const clampFinite = (val: unknown, fallback: number, min: number, max: number): number => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
    return Math.max(min, Math.min(max, val))
  }
  return Object.freeze({
    timeScale: clampFinite(override?.timeScale, DEFAULT_PAGE_AMBIENT_CONFIG.timeScale, 0, 5),
    accentRatio: clampFinite(override?.accentRatio, DEFAULT_PAGE_AMBIENT_CONFIG.accentRatio, 0, 1),
    chroma: clampFinite(override?.chroma, DEFAULT_PAGE_AMBIENT_CONFIG.chroma, 0, 3),
    bokehGain: clampFinite(override?.bokehGain, DEFAULT_PAGE_AMBIENT_CONFIG.bokehGain, 0, 3),
    ribbonGain: clampFinite(override?.ribbonGain, DEFAULT_PAGE_AMBIENT_CONFIG.ribbonGain, 0, 3),
    particleGain: clampFinite(override?.particleGain, DEFAULT_PAGE_AMBIENT_CONFIG.particleGain, 0, 3),
  })
}

export function resolvePageAmbientPalette(themeId: string | null | undefined): PageAmbientPalette {
  const key = themeId?.trim().toLowerCase() ?? ''
  if (key && Object.prototype.hasOwnProperty.call(PAGE_AMBIENT_THEME_PALETTES, key)) {
    return PAGE_AMBIENT_THEME_PALETTES[key]!
  }
  return PAGE_AMBIENT_THEME_PALETTES.nord!
}

export function clonePaletteMutable(src: PageAmbientPalette): MutablePageAmbientPalette {
  return {
    baseTop: [src.baseTop[0], src.baseTop[1], src.baseTop[2]],
    baseMid: [src.baseMid[0], src.baseMid[1], src.baseMid[2]],
    baseBottom: [src.baseBottom[0], src.baseBottom[1], src.baseBottom[2]],
    muteA: [src.muteA[0], src.muteA[1], src.muteA[2]],
    muteB: [src.muteB[0], src.muteB[1], src.muteB[2]],
    colA: [src.colA[0], src.colA[1], src.colA[2]],
    colB: [src.colB[0], src.colB[1], src.colB[2]],
    colC: [src.colC[0], src.colC[1], src.colC[2]],
    colD: [src.colD[0], src.colD[1], src.colD[2]],
    colE: [src.colE[0], src.colE[1], src.colE[2]],
  }
}

export function lerpPaletteInPlace(
  current: MutablePageAmbientPalette,
  target: PageAmbientPalette,
  alpha: number,
): void {
  const k = Math.max(0, Math.min(1, alpha))
  for (const key of PALETTE_KEYS) {
    const c = current[key]
    const t = target[key]
    c[0] += (t[0] - c[0]) * k
    c[1] += (t[1] - c[1]) * k
    c[2] += (t[2] - c[2]) * k
  }
}

function getPaletteAccentColor(
  pal: MutablePageAmbientPalette | PageAmbientPalette,
  index: number,
): RgbTuple {
  switch (index) {
    case 0:
      return pal.colA
    case 1:
      return pal.colB
    case 2:
      return pal.colC
    case 3:
      return pal.colD
    default:
      return pal.colE
  }
}

/**
 * Sample a blended muted-base vs jewel-accent color into `out[offset..offset+2]` (zero allocations).
 */
export function sampleAmbientColor(
  pal: MutablePageAmbientPalette | PageAmbientPalette,
  slot: number,
  colorWeight: number,
  chroma: number,
  out: Float32Array | number[],
  offset: number,
): void {
  const wrapped = ((slot % 5) + 5) % 5
  const i0 = Math.floor(wrapped)
  const i1 = (i0 + 1) % 5
  const f = wrapped - i0
  const c0 = getPaletteAccentColor(pal, i0)
  const c1 = getPaletteAccentColor(pal, i1)

  let ar = c0[0] + (c1[0] - c0[0]) * f
  let ag = c0[1] + (c1[1] - c0[1]) * f
  let ab = c0[2] + (c1[2] - c0[2]) * f

  const luma = 0.299 * ar + 0.587 * ag + 0.114 * ab
  ar = Math.max(0, Math.min(1, luma + (ar - luma) * chroma))
  ag = Math.max(0, Math.min(1, luma + (ag - luma) * chroma))
  ab = Math.max(0, Math.min(1, luma + (ab - luma) * chroma))

  const mMix = 0.5 + 0.5 * Math.sin(slot * 1.7)
  const mr = pal.muteB[0] + (pal.muteA[0] - pal.muteB[0]) * mMix
  const mg = pal.muteB[1] + (pal.muteA[1] - pal.muteB[1]) * mMix
  const mb = pal.muteB[2] + (pal.muteA[2] - pal.muteB[2]) * mMix

  const cw = Math.max(0, Math.min(1, colorWeight))
  out[offset] = mr + (ar - mr) * cw
  out[offset + 1] = mg + (ag - mg) * cw
  out[offset + 2] = mb + (ab - mb) * cw
}

/**
 * Resolve the active Apsis theme ID from the closest `[data-apsis-theme]` ancestor or document root.
 */
export function readHostApsisThemeId(hostEl: Element | null): string {
  const closest = hostEl?.closest?.('[data-apsis-theme]')?.getAttribute('data-apsis-theme')
  if (closest && closest.trim().length > 0) return closest.trim()
  if (typeof document !== 'undefined') {
    const rootAttr = document.documentElement?.getAttribute('data-apsis-theme')
    if (rootAttr && rootAttr.trim().length > 0) return rootAttr.trim()
    const bodyAttr = document.body?.getAttribute('data-apsis-theme')
    if (bodyAttr && bodyAttr.trim().length > 0) return bodyAttr.trim()
  }
  return 'nord'
}
