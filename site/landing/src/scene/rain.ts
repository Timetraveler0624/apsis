import { seeded, texture, program } from './gpu'
import dropsVertex from './drops.vert?raw'
import dropsFragment from './drops.frag?raw'
import glassFragment from './glass.frag?raw'

type Drop = {
  x: number
  y: number
  radius: number
  speed: number
  vx: number
  time: number
  grip: number
  residual: number
  born: number
  phase: number
}
type Wipe = { x: number; y: number; radius: number; age: number }
const maxDrops = 3400
const maxWipes = 240
const maxHaze = 42
const STRIDE = 6
const TILE = 24

/** Motion in CSS pixels. A dry rivulet is a finite sequence of evaporation
 * marks. Drops that touch share volume and vertical momentum. */
export class Pane {
  readonly random = seeded(0x1727a)
  onImpact?: (position: number, strength: number) => void
  drops: Drop[] = []
  wipes: Wipe[] = []
  haze: Wipe[] = []
  width = 0
  height = 0
  gain = 1
  accumulator = 0
  clock = 0
  private heads = new Int32Array()
  private next = new Int32Array(maxDrops)
  private cols = 0
  private rows = 0

  resize(width: number, height: number) {
    if (this.width) {
      for (const item of [this.drops, this.wipes, this.haze])
        for (const d of item) {
          d.x *= width / this.width
          d.y *= height / this.height
        }
    }
    this.width = width
    this.height = height
    this.gain = Math.max(0.78, Math.min(1.55, Math.sqrt((width * height) / 1.45e6)))
    this.cols = Math.ceil(width / TILE) + 2
    this.rows = Math.ceil(height / TILE) + 2
    this.heads = new Int32Array(this.cols * this.rows)
    const target = Math.min(maxDrops * 0.66, Math.floor((width * height) / this.gain ** 2 / 840))
    while (this.drops.length < target) this.impact(true)
    if (this.drops.length > target * 1.4) this.drops.length = target
  }
  private make(x: number, y: number, radius: number): Drop {
    const rand = this.random
    return {
      x,
      y,
      radius,
      speed: 0,
      vx: 0,
      time: 12 + rand() * 36,
      grip: 4.01 + rand() * 2.95,
      residual: 0,
      born: 0,
      phase: rand() * 6.283,
    }
  }
  private impact(start = false) {
    const rand = this.random
    const big = rand() < 0.033
    const r = big ? 3.2 + rand() * 3.09 : 0.49 + 3.4 * rand() ** 4.4
    const y = start || !big || rand() < 0.5 ? rand() * this.height : -6
    const d = this.make(rand() * this.width, y, r)
    if (big && d.y < 0) d.speed = 70
    if (start) {
      d.time *= rand()
      d.born = 1
    }
    if (!start && big && d.y > 0) this.onImpact?.(d.x / this.width, r / 6.3)
    this.drops.push(d)
  }
  private merge() {
    this.heads.fill(-1)
    const { drops, heads, cols, rows, gain, next } = this
    for (let i = 0; i < drops.length; i++) {
      const d = drops[i]
      if (d.time <= 0) continue
      const col = 1 + Math.floor(d.x / TILE)
      const row = 1 + Math.floor(d.y / TILE)
      if (col < 1 || col > cols - 2 || row < 1 || row > rows - 2) continue
      const cell = row * cols + col
      for (let oy = -1; oy <= 1; oy++)
        for (let ox = -1; ox <= 1; ox++) {
          for (let j = heads[cell + cols * oy + ox]; j >= 0; j = next[j]) {
            const q = drops[j]
            if (q.time <= 0) continue
            const dx = q.x - d.x,
              dy = q.y - d.y
            const threshold = (q.radius + d.radius) * gain * 0.83
            if (dx * dx + dy * dy > threshold * threshold) continue
            const a = d.radius ** 3,
              b = q.radius ** 3,
              f = b / (a + b)
            d.x += dx * f
            d.y += dy * f
            d.speed += (q.speed - d.speed) * f
            d.radius = Math.min(10, Math.cbrt(a + b))
            d.time = Math.max(q.time, d.time)
            d.born = Math.max(q.born, d.born)
            q.time = 0
          }
        }
      next[i] = heads[cell]
      heads[cell] = i
    }
  }
  /** The cursor warms the glass a little. Only deliberate swipes push
   * beads aside, so a visit to a button never erases the rain. */
  warm(x: number, y: number, radius: number) {
    const previous = this.haze[this.haze.length - 1]
    if (previous && previous.age < 0.095 && Math.hypot(previous.x - x, previous.y - y) < radius * 0.15) return
    this.haze.push({ x, y, radius, age: 0 })
    if (this.haze.length > maxHaze) this.haze.shift()
  }
  swipe(x: number, y: number, radius: number) {
    const { wipes, gain } = this
    const prev = wipes[wipes.length - 1]
    if (prev && prev.age < 0.12) {
      const n = Math.min(18, Math.ceil(Math.hypot(x - prev.x, y - prev.y) / (radius * 0.28)))
      for (let i = 1; i < n; i++)
        wipes.push({ x: prev.x + ((x - prev.x) * i) / n, y: prev.y + ((y - prev.y) * i) / n, radius, age: 0 })
    }
    wipes.push({ x, y, radius, age: 0 })
    if (wipes.length > maxWipes) wipes.splice(0, wipes.length - maxWipes)
    for (const d of this.drops) {
      const dx = d.x - x,
        dy = d.y - y
      if (dx * dx + dy * dy > radius * radius) continue
      if (d.radius < 2.1) d.time = 0
      else {
        d.x += gain * dx * 0.12
        d.speed = Math.max(d.speed, 22)
        d.radius *= 0.89
      }
    }
  }
  step(dt: number, intensity: number) {
    this.clock += dt
    const { drops, gain, random, wipes } = this
    for (let i = wipes.length - 1; i >= 0; i--) {
      wipes[i].age += dt
      if (wipes[i].age > 3.6) wipes.splice(i, 1)
    }
    for (let i = this.haze.length - 1; i >= 0; i--) {
      if ((this.haze[i].age += dt) > 0.91) this.haze.splice(i, 1)
    }
    const rate = Math.min(136, (this.width * this.height) / 14400 / gain ** 2)
    this.accumulator += dt * intensity * rate * (1 + 0.24 * Math.sin(this.clock * 0.73))
    for (; this.accumulator >= 1; this.accumulator--) if (drops.length < maxDrops - 2) this.impact()
    for (let i = drops.length - 1; i >= 0; i--) {
      const d = drops[i]
      d.time -= dt
      d.born += dt
      if (d.time <= 0 || d.y > this.height + 15 || d.x < -10 || d.x > this.width + 10) {
        drops[i] = drops[drops.length - 1]
        drops.pop()
        continue
      }
      const ratio = d.radius / d.grip
      const push = ratio - (d.speed > 1 ? 0.81 : 1)
      if (push <= 0 && d.speed === 0) continue
      d.speed = Math.max(0, Math.min(325, d.speed + (push * 480 - d.speed * 1.28) * dt))
      const delta = d.speed * dt
      d.vx += (Math.sin(d.y * 0.041 + d.phase) * 0.105 - d.vx) * Math.min(1, dt * 4)
      d.y += delta * gain
      d.x += delta * d.vx * gain
      d.radius -= delta * 0.0051
      d.residual -= delta
      if (d.residual < 0 && d.speed > 26 && drops.length < maxDrops) {
        const bead = this.make(
          d.x + (random() - 0.5) * d.radius * gain,
          d.y - (d.radius * 2.35 + delta) * gain,
          0.52 + random() ** 2 * 1.62,
        )
        bead.time = 2.6 + random() * 7
        bead.born = 0.2
        drops.push(bead)
        d.residual = 2 + random() * 9
      }
    }
    this.merge()
  }
  fill(target: Float32Array, dpr: number) {
    let i = 0
    for (const d of this.drops) {
      const r = d.radius * dpr * this.gain
      const stretch = Math.min(1, d.speed / 180)
      target[i++] = d.x * dpr
      target[i++] = d.y * dpr
      target[i++] = r * (1 - stretch * 0.19)
      target[i++] = r * (1 + stretch * 1.35)
      target[i++] = Math.min(1, d.time * 0.9, d.born * 12)
      target[i++] = 0.28 + stretch * 0.8
    }
    for (const w of this.wipes) {
      target[i++] = w.x * dpr
      target[i++] = w.y * dpr
      target[i++] = target[i++] = w.radius * dpr
      target[i++] = Math.min(1, (1 - w.age / 3.6) ** 3 * 1.65)
      target[i++] = -1
    }
    for (const w of this.haze) {
      target[i++] = w.x * dpr
      target[i++] = w.y * dpr
      target[i++] = target[i++] = w.radius * dpr
      target[i++] = 0.33 * (1 - w.age / 0.91) ** 2
      target[i++] = -2
    }
    return i
  }
}

export function createRain(gl: WebGL2RenderingContext) {
  const pane = new Pane()
  const dots = program(gl, dropsFragment, dropsVertex)
  const glass = program(gl, glassFragment)
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  const positions = new Float32Array((maxDrops + maxWipes + maxHaze) * STRIDE)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, positions.byteLength, gl.DYNAMIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE * 4, 0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, STRIDE * 4, 16)
  gl.bindVertexArray(null)
  const stages = [4, 5].map((unit) => {
    const id = texture(gl, unit)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    const fbo = gl.createFramebuffer()
    return { unit, id, fbo }
  })
  glass.use()
  glass.sampler('uView', 4)
  glass.sampler('uRain', 5)
  glass.sampler('uCity', 1)
  let width = 0,
    height = 0,
    ratio = 0,
    last = 0,
    simulation = 0
  function begin(w: number, h: number, density: number, time: number, wet: number) {
    if (w !== width || h !== height || ratio !== density) {
      width = w
      height = h
      ratio = density
      pane.resize(w / ratio, h / ratio)
      for (const stage of stages) {
        gl.activeTexture(gl.TEXTURE0 + stage.unit)
        gl.bindTexture(gl.TEXTURE_2D, stage.id)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        gl.bindFramebuffer(gl.FRAMEBUFFER, stage.fbo)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, stage.id, 0)
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw Error('Rain target unavailable')
      }
    }
    simulation += Math.min(0.067, Math.max(0, time - last))
    last = time
    while (simulation > 1 / 72) {
      pane.step(1 / 72, wet)
      simulation -= 1 / 72
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, stages[1].fbo)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    const n = pane.fill(positions, ratio)
    dots.use()
    dots.vec2('uResolution', width, height)
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, positions, 0, n)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.drawArrays(gl.POINTS, 0, n / STRIDE)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, stages[0].fbo)
  }
  function finish(wet: number, x: number, y: number, r: number) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    glass.use()
    glass.vec2('uRes', width, height)
    glass.vec3('uBall', x, y, r)
    glass.vec1('uDensity', ratio)
    glass.vec1('uWet', wet)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
  return { pane, begin, finish }
}
