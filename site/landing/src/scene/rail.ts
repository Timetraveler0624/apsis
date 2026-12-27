/** Positions use the common 16:9 city plate, with y measured down from the
 * top. The deck rises very slightly over the canal and drops to the east.
 * Keep the projection here in sync with the two sky shader uniforms. */
export const cityAspect = 16 / 9
export const cropFactor = 0.973
// Shift the viaduct into the natural gap between planet and wordmark.
export const portraitShift = 0.115
export const deck = { x: 0.47, y: 0.57185, slope: 0.011, bend: 0.211 }
export const portals = { west: 0.351, east: 0.644 }
export const coach = { width: 0.147, height: 0.0735, lamp: 0.333 }
export type Season = 'night' | 'twilight' | 'dawn'
export function elevation(x: number) {
  const dx = x - deck.x
  return deck.y + dx * (deck.slope + deck.bend * dx)
}
export interface Passage {
  x: number
  sign: number
  strength: number
  lamp: number
  visible: boolean
}
export function passage(seconds: number, light: Season): Passage {
  const eastbound = light !== 'dawn'
  const duration = light === 'night' ? 9.5 : 10.25
  const period = light === 'night' ? 22 : 19.75
  const phase = seconds - Math.floor(seconds / period) * period
  const sign = eastbound ? 1 : -1
  const x = 0.495 + sign * (phase / duration - 0.5) * 0.48
  const lamp = x + sign * coach.width * coach.lamp
  const strength = light === 'night' ? 0.59 : light === 'twilight' ? 1 : 0.91
  return {
    x,
    sign,
    strength,
    lamp,
    visible:
      phase <= duration && x + coach.width * 0.5 > portals.west && x - coach.width * 0.5 < portals.east,
  }
}
export type FrameBox = { left: number; top: number; width: number; height: number }
export function cityBox(w: number, h: number, left = 0, top = 0): FrameBox {
  const width = Math.max(w, h * cityAspect) / cropFactor
  const height = width / cityAspect
  return { left: left + (w - width) * 0.5, top: top + (h - height) * 0.5, width, height }
}
export function inFrame(trip: Passage, box: FrameBox, width: number) {
  if (!trip.visible) return false
  const x = box.left + box.width * trip.x,
    half = box.width * coach.width * 0.37
  return x + half > 0 && x - half < width
}
