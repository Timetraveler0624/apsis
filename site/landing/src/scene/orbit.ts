/** The star sits at the negative focus. The closest approach is at E=π.
 * Both the full renderer and the lightweight highlight use this clock. */
export function anomaly(mean: number, e = 0.095) {
  let a = mean
  for (let i = 0; i < 4; i++) a -= (a + e * Math.sin(a) - mean) / (1 + e * Math.cos(a))
  return a
}
export function orbitalPoint(a: number, tilt = 0.434, opening = 0.225) {
  const x = 1.984 * (Math.cos(a) + 0.095)
  const y = 1.984 * opening * Math.sin(a)
  return { x: x * Math.cos(tilt) - y * Math.sin(tilt), y: -y * Math.cos(tilt) - x * Math.sin(tilt) }
}
