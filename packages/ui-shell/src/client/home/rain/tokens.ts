/*
 * Runtime CSS custom-property reader for Apsis rain-on-glass backdrop & optics.
 * Reads strictly from tokens.css on the closest [data-apsis-theme] ancestor so
 * both the main shell and scoped Showcase theme panels resolve accurately.
 * Fallback defaults are stored as numeric [r, g, b, a] tuples (zero hardcoded hex/rgb literals).
 */
import type { RgbaTuple, ThemeBackdropTokens } from './types.js'

export const DEFAULT_THEME_BACKDROP_TOKENS: ThemeBackdropTokens = Object.freeze({
  baseTop: Object.freeze([0.196, 0.224, 0.278, 1.0] as const),
  baseMid: Object.freeze([0.18, 0.204, 0.251, 1.0] as const),
  baseBot: Object.freeze([0.157, 0.176, 0.22, 1.0] as const),
  farHaze: Object.freeze([0.533, 0.627, 0.784, 0.05] as const),
  farCool: Object.freeze([0.533, 0.753, 0.816, 0.07] as const),
  bokeh1: Object.freeze([0.847, 0.894, 0.941, 1.0] as const),
  bokeh2: Object.freeze([0.659, 0.769, 0.847, 1.0] as const),
  bokeh3: Object.freeze([0.941, 0.831, 0.659, 1.0] as const),
  warm: Object.freeze([0.824, 0.773, 0.675, 1.0] as const),
  grain: 0.05,
  readColW: 704,
})

const RGB_FUNC_RE =
  /^\s*rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)\s*$/i

function cloneTuple(tuple: RgbaTuple): RgbaTuple {
  return [tuple[0], tuple[1], tuple[2], tuple[3]]
}

/**
 * Parses a resolved CSS color string (hex or functional RGB/RGBA) into a normalized
 * [r, g, b, a] tuple in [0, 1]. Falls back cleanly when unavailable or unparseable.
 */
export function parseCssColorToTuple(
  raw: string | null | undefined,
  fallback: RgbaTuple,
): RgbaTuple {
  if (!raw) return cloneTuple(fallback)
  const s = raw.trim()
  if (s.length === 0) return cloneTuple(fallback)

  if (s.charCodeAt(0) === 35) {
    // Leading hash character ('#')
    let hex = s.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      let expanded = ''
      for (let i = 0; i < hex.length; i++) {
        const ch = hex.charAt(i)
        expanded += ch + ch
      }
      hex = expanded
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255
      if (
        Number.isFinite(r) &&
        Number.isFinite(g) &&
        Number.isFinite(b) &&
        Number.isFinite(a)
      ) {
        return [r / 255, g / 255, b / 255, a / 255]
      }
    }
  }

  const m = RGB_FUNC_RE.exec(s)
  if (m) {
    const r = Number.parseFloat(m[1] ?? '')
    const g = Number.parseFloat(m[2] ?? '')
    const b = Number.parseFloat(m[3] ?? '')
    let a = 1.0
    if (m[4] !== undefined) {
      const aRaw = m[4]
      if (aRaw.endsWith('%')) {
        a = Number.parseFloat(aRaw.slice(0, -1)) / 100
      } else {
        a = Number.parseFloat(aRaw)
      }
    }
    if (
      Number.isFinite(r) &&
      Number.isFinite(g) &&
      Number.isFinite(b) &&
      Number.isFinite(a)
    ) {
      return [
        Math.max(0, Math.min(1, r / 255)),
        Math.max(0, Math.min(1, g / 255)),
        Math.max(0, Math.min(1, b / 255)),
        Math.max(0, Math.min(1, a)),
      ]
    }
  }

  return cloneTuple(fallback)
}

/**
 * Locates the nearest theme root element for a mounted canvas host.
 */
export function findThemeRoot(anchorEl?: Element | null): Element | null {
  if (anchorEl && typeof anchorEl.closest === 'function') {
    const scoped = anchorEl.closest('[data-apsis-theme]')
    if (scoped) return scoped
    return anchorEl
  }
  if (typeof document !== 'undefined') {
    return document.documentElement
  }
  return null
}

function resolveCssColorVar(
  rootEl: Element,
  computed: CSSStyleDeclaration,
  varName: string,
  fallback: RgbaTuple,
): RgbaTuple {
  const raw = computed.getPropertyValue(varName).trim()
  if (!raw) return cloneTuple(fallback)
  if (!raw.includes('color-mix') && !raw.includes('var(')) {
    return parseCssColorToTuple(raw, fallback)
  }

  const doc = rootEl.ownerDocument
  if (!doc || typeof doc.createElement !== 'function') {
    return cloneTuple(fallback)
  }

  // Mount a transient probe inside the themed root so scoped [data-apsis-theme] cascades accurately.
  const mountHost =
    rootEl === doc.documentElement ? doc.body ?? doc.documentElement : rootEl
  if (!mountHost) return cloneTuple(fallback)

  const probe = doc.createElement('span')
  probe.style.position = 'fixed'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  probe.style.color = `var(${varName})`

  try {
    mountHost.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    return parseCssColorToTuple(resolved, fallback)
  } catch {
    return cloneTuple(fallback)
  } finally {
    if (probe.parentNode) {
      probe.parentNode.removeChild(probe)
    }
  }
}

/**
 * Reads all theme backdrop and refraction tokens from `tokens.css` for the given anchor element.
 * SSR-safe: returns Nord numeric defaults when `getComputedStyle` is unavailable.
 */
export function readThemeBackdropTokens(
  anchorEl?: Element | null,
): ThemeBackdropTokens {
  if (typeof getComputedStyle !== 'function') {
    return DEFAULT_THEME_BACKDROP_TOKENS
  }
  const rootEl = findThemeRoot(anchorEl)
  if (!rootEl) {
    return DEFAULT_THEME_BACKDROP_TOKENS
  }

  const cs = getComputedStyle(rootEl)
  const get = (name: string): string => cs.getPropertyValue(name).trim()
  const grainParsed = Number.parseFloat(get('--apsis-far-grain'))
  const readColParsed = Number.parseFloat(get('--apsis-read-w'))

  const bokeh3Raw = get('--apsis-p-bokeh-3')
  const bokeh3 = bokeh3Raw
    ? parseCssColorToTuple(bokeh3Raw, DEFAULT_THEME_BACKDROP_TOKENS.bokeh3)
    : resolveCssColorVar(
        rootEl,
        cs,
        '--apsis-far-bokeh-3',
        DEFAULT_THEME_BACKDROP_TOKENS.bokeh3,
      )

  const warmRaw = get('--apsis-p-warm') || get('--apsis-warm')

  return {
    baseTop: parseCssColorToTuple(
      get('--apsis-p-base-top'),
      DEFAULT_THEME_BACKDROP_TOKENS.baseTop,
    ),
    baseMid: parseCssColorToTuple(
      get('--apsis-p-base'),
      DEFAULT_THEME_BACKDROP_TOKENS.baseMid,
    ),
    baseBot: parseCssColorToTuple(
      get('--apsis-p-base-bottom'),
      DEFAULT_THEME_BACKDROP_TOKENS.baseBot,
    ),
    farHaze: parseCssColorToTuple(
      get('--apsis-p-far-haze'),
      DEFAULT_THEME_BACKDROP_TOKENS.farHaze,
    ),
    farCool: parseCssColorToTuple(
      get('--apsis-p-far-cool'),
      DEFAULT_THEME_BACKDROP_TOKENS.farCool,
    ),
    bokeh1: resolveCssColorVar(
      rootEl,
      cs,
      '--apsis-far-bokeh-1',
      DEFAULT_THEME_BACKDROP_TOKENS.bokeh1,
    ),
    bokeh2: resolveCssColorVar(
      rootEl,
      cs,
      '--apsis-far-bokeh-2',
      DEFAULT_THEME_BACKDROP_TOKENS.bokeh2,
    ),
    bokeh3,
    warm: warmRaw
      ? parseCssColorToTuple(warmRaw, DEFAULT_THEME_BACKDROP_TOKENS.warm)
      : resolveCssColorVar(
          rootEl,
          cs,
          '--apsis-warm',
          DEFAULT_THEME_BACKDROP_TOKENS.warm,
        ),
    grain:
      Number.isFinite(grainParsed) && grainParsed >= 0
        ? grainParsed
        : DEFAULT_THEME_BACKDROP_TOKENS.grain,
    readColW:
      Number.isFinite(readColParsed) && readColParsed > 200
        ? readColParsed
        : DEFAULT_THEME_BACKDROP_TOKENS.readColW,
  }
}
