interface Circle {
  x: number
  y: number
  r: number
}
interface Size {
  w: number
  h: number
}
export interface Box extends Size {
  x: number
  y: number
}
export type Side = 'above' | 'below' | 'left' | 'right'
export interface Tag extends Box {
  side: Side
}
const fit = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x))
const overlaps = (a: Box, b: Box, gap: number) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 + gap && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + gap
function intersects(tag: Box, body: Circle) {
  const x = Math.max(0, Math.abs(tag.x - body.x) - tag.w / 2)
  const y = Math.max(0, Math.abs(tag.y - body.y) - tag.h / 2)
  return x * x + y * y < (body.r + 4) ** 2
}

/** Keep names off the discs and inside the canvas, even edge-on.
 * Prefer the previous side while both directions are equally legible. */
export function placeNames(
  width: number,
  height: number,
  discs: Circle[],
  sizes: Size[],
  previous: (Side | undefined)[],
  primary = -1,
  moon?: Circle,
) {
  const result: (Tag | undefined)[] = Array.from({ length: discs.length })
  const star = discs.length - 1
  const center = discs[star]
  for (const [i, d] of discs.entries()) {
    if (primary !== -1 && i !== primary) continue
    const { w, h } = sizes[i]
    const dy = d.r + 6 + h / 2
    const dx = d.r + 7 + w / 2
    const candidates: Tag[] = [
      { x: d.x, y: d.y + dy, w, h, side: 'below' },
      { x: d.x, y: d.y - dy, w, h, side: 'above' },
      { x: d.x + dx, y: d.y, w, h, side: 'right' },
      { x: d.x - dx, y: d.y, w, h, side: 'left' },
    ]
    let best = Infinity
    for (const tag of candidates) {
      const above = tag.side === 'above'
      const vertical = above || tag.side === 'below'
      const y = fit(tag.y, 3 + h / 2, height - 3 - h / 2)
      const x = fit(tag.x, 3 + w / 2, width - 3 - w / 2)
      let penalty = Math.abs(y - tag.y) + Math.abs(x - tag.x)
      tag.x = x
      tag.y = y
      if (!vertical) penalty += 8
      else if (above !== (primary === -1 && d.y < center.y - 2)) penalty += 4
      if (previous[i] === tag.side) penalty -= 1.5
      for (const other of discs) if (intersects(tag, other)) penalty += other === d ? 220 : 92
      if (moon && intersects(tag, moon)) penalty += 20
      for (const placed of result) if (placed && overlaps(tag, placed, 3)) penalty += 115
      if (penalty < best) {
        best = penalty
        result[i] = tag
      }
    }
    // The project title can fade out briefly during a tight conjunction.
    // Conversation labels remain available as controls.
    if (i === star && best > 70) result[i] = undefined
  }
  return result
}

/**
 * Place unfolded satellite labels cleanly around orbiting moons without crossing
 * the parent planet, existing labels, or the bottom action pill.
 */
export function placeSatellites(
  width: number,
  height: number,
  moons: Circle[],
  sizes: Size[],
  previous: (Side | undefined)[],
  obstacles: Circle[],
  avoidBoxes: Box[],
) {
  const placed: (Tag | undefined)[] = Array.from({ length: moons.length })
  const marginX = 8
  const topBound = 10
  const bottomBound = Math.max(48, height - 68)

  for (const [i, m] of moons.entries()) {
    const size = sizes[i]
    if (!size || size.w <= 0 || size.h <= 0) continue
    const { w, h } = size
    const dx = m.r + 9 + w / 2
    const dy = m.r + 7 + h / 2
    const candidates: Tag[] = [
      { x: m.x + dx, y: m.y, w, h, side: 'right' },
      { x: m.x - dx, y: m.y, w, h, side: 'left' },
      { x: m.x, y: m.y - dy, w, h, side: 'above' },
      { x: m.x, y: m.y + dy, w, h, side: 'below' },
    ]
    let best = Infinity
    for (const tag of candidates) {
      const clampedX = fit(tag.x, marginX + w / 2, width - marginX - w / 2)
      const clampedY = fit(tag.y, topBound + h / 2, bottomBound - h / 2)
      let penalty = Math.abs(clampedX - tag.x) * 1.4 + Math.abs(clampedY - tag.y) * 1.6
      tag.x = clampedX
      tag.y = clampedY
      if (previous[i] === tag.side) penalty -= 2.2
      for (const obs of obstacles) if (intersects(tag, obs)) penalty += 180
      for (const other of moons) if (other !== m && intersects(tag, other)) penalty += 54
      for (const box of avoidBoxes) if (overlaps(tag, box, 5)) penalty += 140
      for (const prev of placed) if (prev && overlaps(tag, prev, 6)) penalty += 145
      if (penalty < best) {
        best = penalty
        placed[i] = tag
      }
    }
    // Hide gracefully only if severe congestion occurs on tiny viewports
    if (best > 210) placed[i] = undefined
  }
  return placed
}
