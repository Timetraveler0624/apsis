import { timeline, stopped } from '../motion'
import { cityBox, passage, type Season } from './rail'
import { paintTrain } from './train'
import { anomaly, orbitalPoint } from './orbit'

// Matched to the three 2400 × 1500 originals in scripts/art.mjs. Reserve
// some time before conjunction so the light is in front on first arrival.
const printGeometry = {
  night: { x: 0.69, y: 0.442, r: 0.206, tilt: 0.434, mean: 3.225 },
  twilight: { x: 0.67, y: 0.39, r: 0.173, tilt: 0.48, mean: 3.67 },
  dawn: { x: 0.7, y: 0.43, r: 0.197, tilt: 0.34, mean: 3.2 },
}

function exposureAt(g: CanvasRenderingContext2D, sky: Season, time: number) {
  const { width: w, height: h } = g.canvas
  const shot = printGeometry[sky]
  g.save()
  g.beginPath()
  g.rect(0, 0, w, h)
  g.moveTo(w * shot.x + h * shot.r, h * shot.y)
  g.arc(w * shot.x, h * shot.y, h * shot.r, 0, Math.PI * 2)
  g.clip('evenodd')
  paintTrain(g, cityBox(w, h), passage(time, sky), sky === 'night' ? 0.74 : 1)
  g.restore()
  const angle = anomaly(shot.mean + 0.112 * time)
  const q = orbitalPoint(angle, shot.tilt)
  const distance = Math.hypot(q.x, q.y)
  if (Math.sin(angle) > 0 && distance < 1) return
  const r = h * shot.r
  const x = w * shot.x + q.x * r
  const y = h * shot.y + q.y * r
  const size = r * 0.022
  g.save()
  g.globalCompositeOperation = 'lighter'
  g.translate(x, y)
  g.scale(size, size)
  g.globalAlpha = Math.sin(angle) > 0 ? 0.64 * Math.min(1, 12 * (distance - 1)) : 1
  const bloom = g.createRadialGradient(0, 0, 0, 0, 0, 17)
  bloom.addColorStop(0, '#fffde4')
  bloom.addColorStop(0.037, '#fff1c3')
  bloom.addColorStop(0.106, '#ffb3578f')
  bloom.addColorStop(0.28, '#ffa65039')
  bloom.addColorStop(0.6, '#ff984615')
  bloom.addColorStop(1, '#ff984600')
  g.fillStyle = bloom
  g.fillRect(-17, -17, 34, 34)
  const band = g.createLinearGradient(-10, 0, 10, 0)
  band.addColorStop(0, '#ffcd8200')
  band.addColorStop(0.5, '#fffbd9ea')
  band.addColorStop(1, '#ffcd8200')
  g.fillStyle = band
  g.fillRect(-10, -0.137, 20, 0.274)
  g.rotate(Math.PI / 2)
  g.scale(0.6, 0.93)
  g.fillRect(-10, -0.12, 20, 0.24)
  g.restore()
}

/** The high-resolution negative is repainted only when the text or the sky
 * changes. Keep a downsampled copy for playback. Develop the PNG using the
 * last *displayed* time even if the user is still typing when they save. */
export function exposure(negative: HTMLCanvasElement, preview: HTMLCanvasElement) {
  const base = document.createElement('canvas')
  const paper = base.getContext('2d', { alpha: false })!
  const proof = preview.getContext('2d', { alpha: false })!
  let active = false,
    held = false,
    elapsed = 0,
    presented = 0,
    sky: Season | undefined
  function show() {
    if (!sky) return
    proof.drawImage(base, 0, 0)
    exposureAt(proof, sky, presented)
  }
  function prepare() {
    paper.imageSmoothingQuality = 'high'
    paper.drawImage(negative, 0, 0, base.width, base.height)
    show()
  }
  function fit() {
    const dpr = Math.min(3, Math.max(1.8, devicePixelRatio))
    const width = Math.min(2400, Math.max(8, Math.round((preview.clientWidth * dpr) / 8) * 8))
    if (base.width === width && preview.width === width) return
    base.width = preview.width = width
    base.height = preview.height = (width * 5) / 8
    if (sky) prepare()
  }
  const wake = timeline((dt) => {
    if (!active || !sky || held || stopped()) return false
    elapsed += dt
    if (elapsed - presented >= 1 / 30) {
      presented = elapsed
      show()
    }
    return true
  })
  new IntersectionObserver(([entry]) => {
    active = entry.isIntersecting
    if (active) wake()
  }).observe(preview)
  new ResizeObserver(fit).observe(preview)
  fit()
  return {
    printed(next: Season) {
      if (sky !== next) presented = elapsed = stopped() || held ? 4.84 : 1.25
      sky = next
      prepare()
      wake()
    },
    hold(value: boolean) {
      held = value
      if (!held) wake()
    },
    capture() {
      const frame = document.createElement('canvas')
      frame.width = negative.width
      frame.height = negative.height
      const g = frame.getContext('2d', { alpha: false })!
      g.drawImage(negative, 0, 0)
      if (sky) exposureAt(g, sky, presented)
      return frame
    },
  }
}
