export interface BokehDot {
  readonly leftPct: number
  readonly topPct: number
  readonly sizePx: number
  readonly colorIndex: 1 | 2 | 3
  readonly opacity: number
  readonly blurPx: number
}

export const APSIS_BOKEH_SEED = 11
export const APSIS_BOKEH_COUNT = 90

/**
 * Deterministic LCG bokeh generator matching `collab/design/screens/00_shell.html` (`bokehHTML()`).
 * Short-circuit evaluation order is preserved verbatim so every dot lands at identical coordinates.
 */
export function generateBokehDots(
  seed: number = APSIS_BOKEH_SEED,
  count: number = APSIS_BOKEH_COUNT,
): readonly BokehDot[] {
  let state = seed
  const next = (): number => {
    state = (state * 16807) % 2147483647
    return state / 2147483647
  }

  const dots: BokehDot[] = []
  for (let i = 0; i < count; i++) {
    const band = next() < 0.8
    const big = next() < 0.12
    const leftPct = next() * 104 - 2
    const topPct = band ? 52 + (next() + next() - 1) * 12 : 20 + next() * 72
    const sizePx = big ? 70 + next() * 70 : 12 + Math.pow(next(), 2) * 34
    const colorIndex: 1 | 2 | 3 = next() < 0.18 ? 3 : next() < 0.6 ? 1 : 2
    const opacity = big ? 0.05 + next() * 0.05 : 0.1 + next() * 0.22
    const blurPx = big ? 10 : 3 + next() * 4

    dots.push(
      Object.freeze({
        leftPct,
        topPct,
        sizePx,
        colorIndex,
        opacity,
        blurPx,
      }),
    )
  }

  return Object.freeze(dots)
}

export const APSIS_BOKEH_DOTS: readonly BokehDot[] = generateBokehDots(
  APSIS_BOKEH_SEED,
  APSIS_BOKEH_COUNT,
)
