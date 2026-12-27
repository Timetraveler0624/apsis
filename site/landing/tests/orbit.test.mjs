import test from 'node:test'
import assert from 'node:assert/strict'
import { anomaly, orbitalPoint } from '../src/scene/orbit.ts'
import { atTime, camera, origin, point, tracks } from '../src/atlas-math.ts'
const tau = 2 * Math.PI
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' and ' + b + ' differ')
test('Kepler’s equation holds across full turns and negative drag', () => {
  for (const e of [0, 0.095, ...tracks.map((t) => t.e)]) {
    for (let i = -64; i <= 64; i++) {
      const m = (i * tau) / 12
      const a = anomaly(m, e)
      near(a + e * Math.sin(a), m)
      near(anomaly(m + tau, e) - a, tau)
    }
  }
})
test('Projected orbit agrees with shader inclinations at both apsides', () => {
  for (const phase of [0, Math.PI]) {
    const { x, y } = orbitalPoint(phase)
    near(Math.hypot(x, y), 1.984 * (phase === 0 ? 1.095 : 0.905))
    near(Math.atan2(-y * Math.sign(x), Math.abs(x)), 0.434)
  }
})
test('Each conversation follows a closed ellipse with bounded radius', () => {
  for (const path of tracks) {
    const period = (tau * Math.pow(path.a, 1.5)) / 0.018
    for (let i = 0; i < 40; i++) {
      const pos = point(path, (i * tau) / 40)
      const r = Math.hypot(pos.x, pos.y, pos.z)
      assert.ok(r >= path.a * (1 - path.e) - 1e-8 && r <= path.a * (1 + path.e) + 1e-8)
      const a = atTime(path, i)
      const b = atTime(path, i + period)
      for (const axis of ['x', 'y', 'z']) near(a[axis], b[axis])
    }
  }
})
test('The active planet stays centered during orbit, drag and zoom', () => {
  for (const width of [295, 407, 744, 1250]) {
    const height = width * 0.77
    for (const yaw of [-3, -0.11, 0, 1.9, 16]) {
      for (const aim of [origin, ...tracks.map((track) => atTime(track, yaw))]) {
        const map = camera(yaw, 0.566, -0.314, aim, 3.07, width, height)
        near(map(aim).x, 0.49 * width)
        near(map(aim).y, 0.466 * height)
        for (const track of tracks) {
          const p = map(atTime(track, 19))
          assert.ok(Number.isFinite(p.x + p.y + p.scale + p.depth) && p.scale > 0)
        }
      }
    }
  }
})
