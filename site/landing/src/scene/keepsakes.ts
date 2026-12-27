import { $, $$, compact, clamp } from '../ui'
import { stopped, timeline } from '../motion'
import { anomaly, orbitalPoint } from './orbit'
import { cityBox, passage, type Season } from './rail'
import { paintTrain } from './train'

// These refer to the exposure settings in scripts/art.mjs. The photographs
// contain the orbit dust, while the glint follows its inclined orbit here.
const shots = {
  dawn: { axis: 0.41, r: 0.182, y: 0.34, mean: 3.37, rate: 0.126 },
  twilight: { axis: 0.52, r: 0.163, y: 0.36, mean: 4.32, rate: 0.157 },
  night: { axis: 0.45, r: 0.19, y: 0.365, mean: 3.57, rate: 0.105 },
}

function pin(g: CanvasRenderingContext2D, x: number, y: number, s: number) {
  const glow = g.createRadialGradient(x, y, 0, x, y, s)
  glow.addColorStop(0, '#fffefa')
  glow.addColorStop(0.085, '#fff1c9')
  glow.addColorStop(0.19, '#ffd59cb8')
  glow.addColorStop(0.42, '#edab6344')
  glow.addColorStop(1, '#edab6300')
  g.save()
  g.globalCompositeOperation = 'lighter'
  g.fillStyle = glow
  g.fillRect(x - s, y - s, 2 * s, 2 * s)
  g.globalAlpha = 0.69
  g.fillRect(x - s, y - 0.51, s * 2, 1)
  g.fillRect(x - 0.46, y - s * 0.46, 0.92, s * 0.92)
  g.restore()
}
function rain(g: CanvasRenderingContext2D, t: number, w: number, h: number) {
  g.save()
  for (let i = 0; i < 19; i++) {
    const age = (t * (0.18 + 0.032 * (i % 5)) + 0.34427 * i) % 1
    const x = (((i * 0.618033 + 0.05) % 1) * 0.94 + 0.03) * w
    const y = h * (0.025 + 0.9 * Math.pow(age, 1.38))
    const dist = Math.hypot(x - w * 0.49, y - h * 0.36) / h
    const fade = clamp(11 * (dist - 0.19)) * Math.sin(Math.PI * age)
    if (fade < 0.03) continue
    const length = 2 + age * 6
    const tail = g.createLinearGradient(x, y - length * 3, x, y)
    tail.addColorStop(0, '#cdeaff00')
    tail.addColorStop(1, '#aec7f5')
    g.globalAlpha = fade * 0.22
    g.fillStyle = tail
    g.fillRect(x - 0.35, y - length * 3, 0.7, length * 3)
    g.globalAlpha = fade * 0.49
    g.fillStyle = '#061f39'
    g.beginPath()
    g.ellipse(x, y, 1, 1.2 + 0.17 * length, 0, 0, Math.PI * 2)
    g.fill()
    g.fillStyle = '#e4f7ff'
    g.fillRect(x - 0.5, y + 0.2, 1, 1)
  }
  g.restore()
}
function makeCard(card: HTMLButtonElement) {
  const art = $('.print', card)
  const scene = card.dataset.light as Season
  const shot = shots[scene]
  const canvas = document.createElement('canvas')
  const g = canvas.getContext('2d')
  if (!g) return () => {}
  canvas.setAttribute('aria-hidden', 'true')
  art.append(canvas)
  let w = 0,
    h = 0
  const resize = () => {
    w = art.clientWidth
    h = art.clientHeight
    const scale = Math.min(2.4, Math.max(1.5, devicePixelRatio))
    canvas.width = Math.round(w * scale)
    canvas.height = Math.round(h * scale)
    g.setTransform(scale, 0, 0, scale, 0, 0)
  }
  resize()
  let last = 0
  let offset = scene === 'twilight' ? 0.65 : 10.6
  card.addEventListener('click', () => {
    if (stopped()) return
    if (!passage(last + offset, scene).visible) offset = 1.2 - last
  })
  const draw = (time: number) => {
    last = time
    if (!w || !h) return
    g.clearRect(0, 0, w, h)
    const width = Math.max(w, (h * 560) / 838)
    const height = Math.max(h, (w * 838) / 560)
    const x = (w - width) / 2,
      y = (h - height) / 2
    const map = cityBox(width, height, x, y)
    if (scene === 'night') rain(g, time, w, h)
    else paintTrain(g, map, passage(time + offset, scene), 0.96)
    const a = anomaly(shot.mean + time * shot.rate)
    const q = orbitalPoint(a, shot.axis)
    const front = Math.sin(a) <= 0
    if (front || Math.hypot(q.x, q.y) > 1.008)
      pin(g, x + width * 0.492 + q.x * shot.r * height, y + height * (shot.y + q.y * shot.r), 0.067 * w)
  }
  new ResizeObserver(() => {
    resize()
    draw(last)
  }).observe(art)
  return draw
}

export function keepsakes() {
  const pictures = $$<HTMLButtonElement>('.sky-choice').map(makeCard)
  let t = stopped() ? 4.1 : 0,
    active = false,
    advance = 0.05
  const wake = timeline((dt) => {
    if (!active) return false
    t += stopped() ? 0 : dt
    advance += dt
    if (advance > 1 / (compact.matches ? 23 : 45) || stopped()) {
      advance = 0
      for (const draw of pictures) draw(t)
    }
    return !stopped()
  })
  new IntersectionObserver(([entry]) => {
    active = entry.isIntersecting
    if (active) wake()
  }).observe($('.skies'))
}
