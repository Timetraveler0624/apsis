import { $, $$, compact, clamp } from '../ui'
import { stopped, timeline } from '../motion'

const tau = Math.PI * 2
const size = 96
const side = 156

/** A tiny equirectangular weather map on an orthographic sphere. The visible
 * hemisphere and the illumination are fixed, so a turn needs no new geometry. */
function portrait(button: HTMLButtonElement, index: number) {
  const anchor = $('.portrait', button)
  const layer = document.createElement('canvas')
  const planet = document.createElement('canvas')
  planet.width = planet.height = size
  layer.width = layer.height = side
  layer.setAttribute('aria-hidden', 'true')
  const image = planet.getContext('2d'),
    ctx = layer.getContext('2d')
  if (!image || !ctx) return () => {}
  const tints = index
    ? [
        [29, 50, 84],
        [59, 108, 148],
        [140, 183, 207],
        [204, 233, 240],
        [250, 247, 225],
      ]
    : [
        [58, 45, 61],
        [113, 75, 69],
        [185, 123, 77],
        [235, 193, 139],
        [255, 240, 212],
      ]
  const swatch = index ? '#b6e7ff' : '#ffda9b'
  const axis = index ? -0.37 : 0.52
  const field = new Uint8ClampedArray(256 * 128 * 3)
  const longitude = new Float32Array(size * size)
  const parallel = new Uint32Array(size * size)
  const light = new Float32Array(size * size)
  const edge = new Float32Array(size * size)
  const face = image.createImageData(size, size)
  for (let v = 0; v < 128; v++) {
    const z = (v - 64) / 64
    for (let u = 0; u < 256; u++) {
      const a = (tau * u) / 256
      const current =
        0.084 * Math.sin(2 * a + z * 4) + 0.016 * Math.sin(5 * a - z * 17) + 0.009 * Math.sin(9 * a + z * 23)
      const clouds = 0.12 * Math.sin(4 * a + z * 15) + 0.052 * Math.sin(17 * a + z * 61)
      const y = z + current
      const stripe =
        0.5 +
        0.23 * Math.cos(16 * y + index) +
        0.11 * Math.sin(22 * y) +
        0.062 * Math.sin(55 * y + clouds * 2)
      const mix = clamp(stripe + clouds * 0.76 + 0.046 * Math.sin(97 * y + 3 * a)) * 3.999
      const n = Math.floor(mix)
      for (let col = 0; col < 3; col++)
        field[(v * 256 + u) * 3 + col] = tints[n][col] + (tints[n + 1][col] - tints[n][col]) * (mix - n)
    }
  }
  for (let i = 0; i < size * size; i++) {
    const x = (((i % size) + 0.5) * 2) / size - 1,
      y = ((Math.floor(i / size) + 0.5) * 2) / size - 1
    const radius = Math.hypot(x, y)
    if (radius >= 1) continue
    const z = Math.sqrt(1 - radius ** 2)
    const u = x * Math.cos(axis) + y * Math.sin(axis)
    const v = -x * Math.sin(axis) + y * Math.cos(axis)
    parallel[i] = Math.floor(63.9 * (1 + 0.94 * v + 0.34 * z)) * 256
    longitude[i] = (Math.atan2(u, 0.94 * z - 0.34 * v) * 256) / tau + 128
    light[i] = 0.29 + 0.94 * Math.max(0, -0.52 * x - 0.6 * y + 0.604 * z) ** 0.66
    edge[i] = (1 - z) ** 3 * 91 + Math.max(0, 0.12 - 0.155 * Math.hypot(x + 0.43, y + 0.42)) * 183
    face.data[i * 4 + 3] = 255 * clamp(((1 - radius) * size) / 2)
  }
  function sphere(shift: number) {
    for (let i = 0; i < light.length; i++) {
      const bright = light[i]
      if (!bright) continue
      const edgeLight = edge[i]
      const j = 3 * (parallel[i] + ((longitude[i] + shift) & 255))
      face.data[i * 4] = field[j] * bright + edgeLight * 0.9
      face.data[i * 4 + 1] = field[j + 1] * bright + edgeLight
      face.data[i * 4 + 2] = field[j + 2] * bright + edgeLight * 1.13
    }
    image!.putImageData(face, 0, 0)
  }
  let kick = 0
  const excite = () => {
    if (!stopped()) kick = 1
  }
  button.addEventListener('pointerenter', excite)
  button.addEventListener('click', excite)
  anchor.append(layer)
  const draw = (time: number, dt: number) => {
    kick = Math.max(0, kick - dt * 0.85)
    const chosen = button.getAttribute('aria-pressed') === 'true'
    const phi = (index ? 2.93 : 1.02) + time * (index ? 0.87 : 1.07)
    const x = 65 * Math.cos(phi),
      y = 18 * Math.sin(phi)
    const near = y >= 0
    ctx.save()
    ctx.clearRect(0, 0, side, side)
    ctx.translate(side / 2, side / 2)
    ctx.rotate(axis * 0.91)
    ctx.globalAlpha = (chosen ? 0.45 : 0.27) + kick * 0.22
    ctx.strokeStyle = swatch
    ctx.lineWidth = 1.22
    ctx.beginPath()
    ctx.ellipse(0, 0, 65, 18, 0, Math.PI, tau)
    ctx.stroke()
    ctx.globalAlpha = 1
    ctx.rotate(-axis * 0.91)
    sphere(time * (index ? -13 : 16))
    ctx.drawImage(planet, -size / 2, -size / 2)
    ctx.rotate(axis * 0.91)
    ctx.globalAlpha = (chosen ? 0.69 : 0.39) + kick * 0.28
    ctx.beginPath()
    ctx.ellipse(0, 0, 65, 18, 0, 0, Math.PI)
    ctx.stroke()
    const visibility = near ? 1 : clamp((Math.hypot(x, y) - 46) / 4)
    const radius = 14 + Math.sin(time * 1.6 + index * 2.7) * 3 + kick * 8
    ctx.globalAlpha = visibility * (chosen ? 1 : 0.82)
    ctx.globalCompositeOperation = 'lighter'
    const glint = ctx.createRadialGradient(x, y, 0, x, y, radius)
    glint.addColorStop(0, '#fff')
    glint.addColorStop(0.18, swatch)
    glint.addColorStop(0.36, swatch + '6c')
    glint.addColorStop(1, swatch + '00')
    ctx.fillStyle = glint
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
    ctx.restore()
  }
  return draw
}

export function voices() {
  const worlds = $$<HTMLButtonElement>('.voice').map(portrait)
  let t = 0,
    visible = false,
    accumulator = 0.055
  const request = timeline((dt) => {
    if (!visible) return false
    const freeze = stopped()
    accumulator += dt
    if (freeze || accumulator >= 1 / (compact.matches ? 21 : 30)) {
      const delta = freeze ? 0 : accumulator
      accumulator = 0
      t += delta
      for (const draw of worlds) draw(t, delta)
    }
    return !freeze
  })
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    if (visible) request()
  }).observe($('#voices'))
  $('#voices').addEventListener('click', () => {
    if (stopped()) request()
  })
}
