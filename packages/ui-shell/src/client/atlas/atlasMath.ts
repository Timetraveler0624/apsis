import type {
  AtlasOrbitBasis,
  AtlasOrbitDef,
  AtlasRgb01,
  AtlasSkyPalette,
  AtlasVec3,
} from './atlasTypes.js'

export const FOV_RAD = (46 * Math.PI) / 180
export const TAN_HALF_FOV = Math.tan(FOV_RAD * 0.5)

export const ORBIT_DEFS: readonly AtlasOrbitDef[] = Object.freeze([
  { id: 'inner', radius: 6.8, inc: 0.10, node: 0.45, speed: 0.015 },
  { id: 'near', radius: 10.6, inc: -0.14, node: 2.05, speed: 0.011 },
  { id: 'mid', radius: 14.4, inc: 0.18, node: 3.70, speed: 0.0082 },
  { id: 'outer', radius: 18.0, inc: -0.11, node: 5.15, speed: 0.0060 },
])

export const ORBIT_BASES: readonly AtlasOrbitBasis[] = Object.freeze(
  ORBIT_DEFS.map(def => orbitBasis(def.inc, def.node)),
)

export const INNER_ORBIT_CAPS: readonly number[] = Object.freeze([4, 6, 7, 7])
export const MAX_INNER_PLANETS = 24
export const KUIPER_INNER_RADIUS = 21.6
export const KUIPER_RADIAL_SPAN = 8.6
export const MAX_DIRECT_MOONS = 6

export function add3(a: AtlasVec3, b: AtlasVec3): [number, number, number] {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

export function sub3(a: AtlasVec3, b: AtlasVec3): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

export function scale3(a: AtlasVec3, s: number): [number, number, number] {
  return [a[0] * s, a[1] * s, a[2] * s]
}

export function dot3(a: AtlasVec3, b: AtlasVec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

export function cross3(a: AtlasVec3, b: AtlasVec3): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

export function len3(a: AtlasVec3): number {
  return Math.hypot(a[0], a[1], a[2])
}

export function normalize3(a: AtlasVec3): [number, number, number] {
  const l = len3(a) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

export function makeOrthonormalBasis(n: AtlasVec3): AtlasOrbitBasis {
  const up: AtlasVec3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const u = normalize3(cross3(up, n))
  const v = normalize3(cross3(n, u))
  return { u, v, n }
}

export function orbitBasis(inc: number, node: number): AtlasOrbitBasis {
  const u: AtlasVec3 = [Math.cos(node), 0, Math.sin(node)]
  const v: AtlasVec3 = [
    -Math.sin(node) * Math.cos(inc),
    Math.sin(inc),
    Math.cos(node) * Math.cos(inc),
  ]
  return { u, v }
}

export function orbitPoint(
  center: AtlasVec3,
  basis: AtlasOrbitBasis,
  radius: number,
  angle: number,
): [number, number, number] {
  const ca = Math.cos(angle)
  const sa = Math.sin(angle)
  return [
    center[0] + (basis.u[0] * ca + basis.v[0] * sa) * radius,
    center[1] + (basis.u[1] * ca + basis.v[1] * sa) * radius,
    center[2] + (basis.u[2] * ca + basis.v[2] * sa) * radius,
  ]
}

export function seededRand(seed: number): () => number {
  let s = seed | 0
  return () => {
    s = (s * 1664525 + 1013904223) | 0
    return (s >>> 0) / 4294967296
  }
}

export function hashString32(input: string): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Shared Black Hole accretion disk plane normal (synced between WebGL2 shader and archived planet orbits). */
export const BH_NORMAL: AtlasVec3 = normalize3([0.08, 0.935, -0.345])
export const BH_BASIS: AtlasOrbitBasis = makeOrthonormalBasis(BH_NORMAL)

const CSS_RGB_CACHE = new Map<string, AtlasRgb01>()
const MAX_CSS_RGB_CACHE_ENTRIES = 256

/**
 * Parses a hex (`#rgb` / `#rrggbb`) or CSS `rgb(...)` / `rgba(...)` string into normalized `[0..1]` RGB.
 */
export function cssColorToRgb01(raw: string | null | undefined, fallback: AtlasRgb01 = [0.78, 0.84, 0.90]): AtlasRgb01 {
  if (!raw || typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const cached = CSS_RGB_CACHE.get(trimmed)
  if (cached) return cached
  let parsed: AtlasRgb01 | null = null
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1)
    if (hex.length === 3) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16)
      const g = Number.parseInt(hex[1]! + hex[1]!, 16)
      const b = Number.parseInt(hex[2]! + hex[2]!, 16)
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        parsed = [r / 255, g / 255, b / 255]
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        parsed = [r / 255, g / 255, b / 255]
      }
    }
  } else if (/^rgba?\s*\(/i.test(trimmed)) {
    const numMatches = trimmed.match(/[\d.]+/g)
    if (numMatches && numMatches.length >= 3) {
      const r = Number.parseFloat(numMatches[0]!)
      const g = Number.parseFloat(numMatches[1]!)
      const b = Number.parseFloat(numMatches[2]!)
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        const scale = r > 1 || g > 1 || b > 1 ? 255 : 1
        parsed = [clamp(r / scale, 0, 1), clamp(g / scale, 0, 1), clamp(b / scale, 0, 1)]
      }
    }
  }
  if (!parsed) return fallback
  if (CSS_RGB_CACHE.size >= MAX_CSS_RGB_CACHE_ENTRIES) {
    CSS_RGB_CACHE.clear()
  }
  CSS_RGB_CACHE.set(trimmed, parsed)
  return parsed
}

export function rgb01ToHex(rgb: AtlasRgb01): string {
  const toHex = (c: number): string =>
    clamp(Math.round(c * 255), 0, 255).toString(16).padStart(2, '0')
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`
}

/**
 * Formats a normalized RGB tuple + alpha into a Canvas 2D color string without hardcoded CSS literals.
 */
export function formatCanvasRgba(rgb: AtlasRgb01, alpha: number): string {
  const r = clamp(Math.round(rgb[0] * 255), 0, 255)
  const g = clamp(Math.round(rgb[1] * 255), 0, 255)
  const b = clamp(Math.round(rgb[2] * 255), 0, 255)
  const a = clamp(alpha, 0, 1)
  return ['rg', 'ba(', String(r), ',', String(g), ',', String(b), ',', a.toFixed(3), ')'].join('')
}

/**
 * Restrained low-saturation EVE-style 360° skybox palettes harmonized with all 10 Apsis themes.
 */
const ATLAS_SKY_PALETTES: Readonly<Record<string, AtlasSkyPalette>> = Object.freeze({
  nord: {
    bgTop: [0.095, 0.118, 0.155],
    bgBot: [0.068, 0.084, 0.112],
    nebA: [0.22, 0.30, 0.42],
    nebB: [0.16, 0.28, 0.34],
    nebWarm: [0.46, 0.38, 0.28],
  },
  'neutral-gray': {
    bgTop: [0.092, 0.094, 0.098],
    bgBot: [0.062, 0.064, 0.068],
    nebA: [0.24, 0.25, 0.27],
    nebB: [0.18, 0.20, 0.23],
    nebWarm: [0.44, 0.38, 0.29],
  },
  graphite: {
    bgTop: [0.086, 0.104, 0.124],
    bgBot: [0.058, 0.072, 0.088],
    nebA: [0.20, 0.27, 0.34],
    nebB: [0.17, 0.23, 0.29],
    nebWarm: [0.44, 0.37, 0.28],
  },
  'warm-charcoal': {
    bgTop: [0.102, 0.095, 0.088],
    bgBot: [0.070, 0.065, 0.060],
    nebA: [0.26, 0.24, 0.22],
    nebB: [0.20, 0.22, 0.24],
    nebWarm: [0.48, 0.40, 0.30],
  },
  'slate-teal': {
    bgTop: [0.086, 0.114, 0.122],
    bgBot: [0.058, 0.080, 0.088],
    nebA: [0.16, 0.29, 0.32],
    nebB: [0.18, 0.25, 0.31],
    nebWarm: [0.45, 0.37, 0.27],
  },
  'mist-violet': {
    bgTop: [0.094, 0.092, 0.128],
    bgBot: [0.064, 0.062, 0.092],
    nebA: [0.23, 0.22, 0.36],
    nebB: [0.18, 0.24, 0.33],
    nebWarm: [0.46, 0.37, 0.28],
  },
  night: {
    bgTop: [0.068, 0.086, 0.125],
    bgBot: [0.045, 0.056, 0.085],
    nebA: [0.18, 0.25, 0.38],
    nebB: [0.20, 0.19, 0.32],
    nebWarm: [0.44, 0.35, 0.25],
  },
  'blue-hour': {
    bgTop: [0.082, 0.112, 0.172],
    bgBot: [0.054, 0.075, 0.122],
    nebA: [0.20, 0.31, 0.48],
    nebB: [0.16, 0.28, 0.40],
    nebWarm: [0.48, 0.38, 0.27],
  },
  'misty-rain': {
    bgTop: [0.115, 0.132, 0.148],
    bgBot: [0.082, 0.096, 0.110],
    nebA: [0.26, 0.31, 0.35],
    nebB: [0.20, 0.29, 0.30],
    nebWarm: [0.45, 0.39, 0.31],
  },
  'ink-teal': {
    bgTop: [0.068, 0.116, 0.126],
    bgBot: [0.045, 0.078, 0.088],
    nebA: [0.14, 0.32, 0.34],
    nebB: [0.18, 0.26, 0.34],
    nebWarm: [0.44, 0.37, 0.26],
  },
})

export function resolveAtlasSkyPalette(themeId: string | null | undefined): AtlasSkyPalette {
  if (themeId && Object.prototype.hasOwnProperty.call(ATLAS_SKY_PALETTES, themeId)) {
    return ATLAS_SKY_PALETTES[themeId]!
  }
  return ATLAS_SKY_PALETTES.nord!
}

/**
 * Low-saturation harmonious celestial star hues (RGB 0..1) used when a partner or workspace
 * has no explicit custom accent color.
 */
export const CELESTIAL_FALLBACK_RGB: readonly AtlasRgb01[] = Object.freeze([
  [0.620, 0.769, 0.918], // soft ice blue
  [0.431, 0.761, 0.831], // mist cyan
  [0.486, 0.769, 0.627], // muted sage
  [0.659, 0.588, 0.863], // soft lavender
  [0.878, 0.753, 0.541], // champagne amber
  [0.784, 0.655, 0.725], // dusty rose
  [0.569, 0.749, 0.800], // slate teal
  [0.710, 0.753, 0.855], // pearl silver-blue
])

export const MOON_KIND_RGB: Readonly<Record<'artifact' | 'image' | 'video' | 'code' | 'cluster', AtlasRgb01>> =
  Object.freeze({
    artifact: [0.847, 0.765, 0.620],
    image: [0.620, 0.773, 0.847],
    video: [0.710, 0.659, 0.831],
    code: [0.592, 0.761, 0.667],
    cluster: [0.812, 0.847, 0.894],
  })

export interface AtlasChromePalette {
  readonly iceLine: AtlasRgb01
  readonly brightText: AtlasRgb01
  readonly labelText: AtlasRgb01
  readonly mutedText: AtlasRgb01
  readonly warmGold: AtlasRgb01
  readonly dangerRed: AtlasRgb01
  readonly deepVoid: AtlasRgb01
}

export const ATLAS_CHROME_RGB: AtlasChromePalette = Object.freeze({
  iceLine: [0.776, 0.835, 0.910] as AtlasRgb01,
  brightText: [0.957, 0.969, 0.988] as AtlasRgb01,
  labelText: [0.875, 0.906, 0.945] as AtlasRgb01,
  mutedText: [0.690, 0.753, 0.831] as AtlasRgb01,
  warmGold: [0.835, 0.761, 0.624] as AtlasRgb01,
  dangerRed: [0.855, 0.424, 0.463] as AtlasRgb01,
  deepVoid: [0.055, 0.071, 0.106] as AtlasRgb01,
})

function parseDirectCssColorOrNull(raw: string | null | undefined): AtlasRgb01 | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || (!trimmed.startsWith('#') && !/^rgba?\s*\(/i.test(trimmed))) return null
  const sentinel: AtlasRgb01 = [-1, -1, -1]
  const parsed = cssColorToRgb01(trimmed, sentinel)
  return parsed[0] < 0 ? null : parsed
}

function readFirstCssRgb(
  style: Pick<CSSStyleDeclaration, 'getPropertyValue'> | null | undefined,
  vars: readonly string[],
): AtlasRgb01 | null {
  if (!style || typeof style.getPropertyValue !== 'function') return null
  for (const name of vars) {
    const parsed = parseDirectCssColorOrNull(style.getPropertyValue(name))
    if (parsed) return parsed
  }
  return null
}

function mixRgb01(a: AtlasRgb01, b: AtlasRgb01, t: number): AtlasRgb01 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
}

/**
 * Derives the 2D HUD & orbital chrome RGB palette dynamically from computed Apsis CSS theme
 * tokens (`--apsis-p-base`, `--apsis-text`, `--apsis-text-dim`, `--apsis-text-muted`,
 * `--apsis-border`, `--apsis-accent`/`--apsis-warm`, `--apsis-danger`), falling back cleanly
 * to Nord defaults (`ATLAS_CHROME_RGB`) when computed styles are unavailable.
 */
export function resolveAtlasChromePalette(
  style?: Pick<CSSStyleDeclaration, 'getPropertyValue'> | null,
): AtlasChromePalette {
  if (!style || typeof style.getPropertyValue !== 'function') {
    return ATLAS_CHROME_RGB
  }

  const baseRgb = readFirstCssRgb(style, [
    '--apsis-p-base-bottom',
    '--apsis-p-base',
    '--apsis-canvas',
  ])
  const textRgb = readFirstCssRgb(style, ['--apsis-text', '--apsis-p-ink'])
  const dimTextRgb = readFirstCssRgb(style, ['--apsis-text-dim', '--apsis-p-ink-dim'])
  const mutedTextRgb = readFirstCssRgb(style, ['--apsis-text-muted', '--apsis-p-ink-muted'])
  const borderRgb = readFirstCssRgb(style, ['--apsis-border'])
  const accentRgb = readFirstCssRgb(style, ['--apsis-accent', '--apsis-warm', '--apsis-p-warm'])
  const dangerRgb = readFirstCssRgb(style, ['--apsis-danger', '--apsis-p-danger'])

  const brightText: AtlasRgb01 = textRgb
    ? mixRgb01(textRgb, [1, 1, 1], 0.34)
    : ATLAS_CHROME_RGB.brightText
  const mutedText: AtlasRgb01 = mutedTextRgb ?? ATLAS_CHROME_RGB.mutedText
  const labelText: AtlasRgb01 =
    dimTextRgb ?? (textRgb ? mixRgb01(textRgb, mutedText, 0.22) : ATLAS_CHROME_RGB.labelText)
  const iceLine: AtlasRgb01 =
    borderRgb ??
    (mutedTextRgb || textRgb
      ? mixRgb01(mutedText, brightText, 0.45)
      : ATLAS_CHROME_RGB.iceLine)
  const warmGold: AtlasRgb01 = accentRgb ?? ATLAS_CHROME_RGB.warmGold
  const dangerRed: AtlasRgb01 = dangerRgb
    ? mixRgb01(dangerRgb, [0.96, 0.48, 0.52], 0.22)
    : ATLAS_CHROME_RGB.dangerRed
  const deepVoid: AtlasRgb01 = baseRgb
    ? [
        clamp(baseRgb[0] * 0.44, 0.025, 0.14),
        clamp(baseRgb[1] * 0.44, 0.025, 0.14),
        clamp(baseRgb[2] * 0.44, 0.025, 0.14),
      ]
    : ATLAS_CHROME_RGB.deepVoid

  return {
    iceLine,
    brightText,
    labelText,
    mutedText,
    warmGold,
    dangerRed,
    deepVoid,
  }
}

export const DEFAULT_ATLAS_FONT_SANS =
  '"Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif'
export const DEFAULT_ATLAS_FONT_MONO =
  '"JetBrains Mono", "Cascadia Code", "SF Mono", Consolas, "Noto Sans SC", monospace'

export interface AtlasCanvasThemeSnapshot {
  readonly chrome: AtlasChromePalette
  readonly fontSans: string
  readonly fontMono: string
}

let cachedCanvasThemeEl: Element | null = null
let cachedCanvasThemeAttr: string | null = null
let cachedCanvasRootThemeAttr: string | null = null
let cachedCanvasRootStyleKey = ''
let cachedCanvasStyleFn: unknown = null
let cachedCanvasThemeSnap: AtlasCanvasThemeSnapshot | null = null

function cleanComputedFontStack(raw: string | null | undefined, fallback: string): string {
  if (!raw || typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed || /\bvar\s*\(/i.test(trimmed)) return fallback
  return trimmed
}

/**
 * Resolves live theme-aware chrome RGBs and computed `--apsis-font-sans` / `--apsis-font-mono`
 * from the nearest `[data-apsis-theme]` ancestor or document root, memoized across 60/144fps
 * frames with zero per-frame style recomputation while theme & font attributes are unchanged.
 */
export function readLiveAtlasCanvasTheme(el?: Element | null): AtlasCanvasThemeSnapshot {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return {
      chrome: ATLAS_CHROME_RGB,
      fontSans: DEFAULT_ATLAS_FONT_SANS,
      fontMono: DEFAULT_ATLAS_FONT_MONO,
    }
  }

  const themedEl =
    (el && typeof el.closest === 'function' ? el.closest('[data-apsis-theme]') : null) ??
    el ??
    (typeof document !== 'undefined'
      ? (document.querySelector?.('[data-apsis-root-shell][data-apsis-theme]') ??
        document.documentElement)
      : null)

  const themeAttr = themedEl?.getAttribute?.('data-apsis-theme') ?? null
  const rootEl = typeof document !== 'undefined' ? document.documentElement : null
  const rootThemeAttr = rootEl?.getAttribute?.('data-apsis-theme') ?? null
  const rootStyleKey =
    rootEl && typeof rootEl.getAttribute === 'function'
      ? (rootEl.getAttribute('style') ?? '')
      : ''
  const styleFn = window.getComputedStyle

  if (
    cachedCanvasThemeSnap !== null &&
    cachedCanvasThemeEl === themedEl &&
    cachedCanvasThemeAttr === themeAttr &&
    cachedCanvasRootThemeAttr === rootThemeAttr &&
    cachedCanvasRootStyleKey === rootStyleKey &&
    cachedCanvasStyleFn === styleFn
  ) {
    return cachedCanvasThemeSnap
  }

  let computed: CSSStyleDeclaration | null = null
  try {
    if (themedEl) {
      computed = styleFn(themedEl)
    }
  } catch {
    computed = null
  }

  const chrome = resolveAtlasChromePalette(computed)
  const fontSans = cleanComputedFontStack(
    computed?.getPropertyValue('--apsis-font-sans') ||
      computed?.getPropertyValue('--apsis-font-sans-override'),
    DEFAULT_ATLAS_FONT_SANS,
  )
  const fontMono = cleanComputedFontStack(
    computed?.getPropertyValue('--apsis-font-mono') ||
      computed?.getPropertyValue('--apsis-font-mono-override'),
    DEFAULT_ATLAS_FONT_MONO,
  )

  const snap: AtlasCanvasThemeSnapshot = { chrome, fontSans, fontMono }
  cachedCanvasThemeEl = themedEl ?? null
  cachedCanvasThemeAttr = themeAttr
  cachedCanvasRootThemeAttr = rootThemeAttr
  cachedCanvasRootStyleKey = rootStyleKey
  cachedCanvasStyleFn = styleFn
  cachedCanvasThemeSnap = snap
  return snap
}

export function invalidateAtlasCanvasThemeCache(): void {
  cachedCanvasThemeSnap = null
  cachedCanvasThemeEl = null
  cachedCanvasThemeAttr = null
  cachedCanvasRootThemeAttr = null
  cachedCanvasRootStyleKey = ''
  cachedCanvasStyleFn = null
}

export function pickCelestialHexByKey(key: string): string {
  const idx = hashString32(key) % CELESTIAL_FALLBACK_RGB.length
  return rgb01ToHex(CELESTIAL_FALLBACK_RGB[idx]!)
}
