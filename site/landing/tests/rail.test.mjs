import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cityBox,
  cityAspect,
  cropFactor,
  coach,
  deck,
  elevation,
  inFrame,
  passage,
  portals,
  portraitShift,
} from '../src/scene/rail.ts'
const close = (actual, expected, eps = 1e-8) =>
  assert.ok(Math.abs(actual - expected) < eps, actual + ' differs from ' + expected)

test('A morning return and two eastbound trains cross the same bridge with unlit intervals', () => {
  for (const sky of ['dawn', 'twilight', 'night']) {
    const sign = sky === 'dawn' ? -1 : 1
    assert.equal(passage(0, sky).visible, false)
    assert.equal(passage(12, sky).visible, false)
    const trip = passage(5, sky)
    assert.equal(trip.visible, true)
    assert.equal(trip.sign, sign)
    assert.ok(trip.x > portals.west && trip.x < portals.east)
    close(trip.lamp - trip.x, sign * coach.width * coach.lamp)
    assert.ok(sign * (passage(6, sky).x - trip.x) > 0)
    const period = sky === 'night' ? 22 : 19.75
    for (const cycles of [-1, 1, 100]) close(passage(5 + cycles * period, sky).x, trip.x)
  }
})

test('Projection matches the WebGL cover crop on wide, print and portrait plates', () => {
  for (const [w, h] of [
    [2560, 1271],
    [1366, 768],
    [1440, 900],
    [2400, 1500],
    [1000, 2056],
    [560, 838],
  ]) {
    const box = cityBox(w, h)
    close(box.width / box.height, cityAspect)
    for (const u of [0, 0.1, 0.49, 0.744, 1]) {
      const x = (u * w - box.left) / box.width
      const y = (u * h - box.top) / box.height
      close(x, 0.5 + (u - 0.5) * Math.min(1, w / h / cityAspect) * cropFactor)
      close(y, 0.5 + (u - 0.5) * Math.min(1, (h / w) * cityAspect) * cropFactor)
    }
    assert.equal(inFrame(passage(5, 'twilight'), box, w), true)
    assert.equal(inFrame(passage(0, 'dawn'), box, w), false)
  }
})

test('The visible portrait service runs below the globe and stays in the gap above the brand', () => {
  close(elevation(deck.x), deck.y)
  for (const [w, h] of [
    [320, 568],
    [375, 667],
    [390, 664],
    [390, 844],
    [430, 932],
    [768, 1024],
  ]) {
    const viewport = Math.max(h, 641)
    const width = Math.min(w, 0.55 * h),
      height = width * 2.056
    const plateTop = 0.312 * (viewport - height)
    const box = cityBox(width, height, (w - width) / 2, plateTop)
    for (const x of [portals.west, 0.42, 0.49, 0.56, portals.east]) {
      const y = box.top + (elevation(x) - 0.00465 - portraitShift) * box.height
      const planetBottom = 0.312 * viewport + 0.111 * height
      assert.ok(y > planetBottom + 4, w + '×' + h + ' planet overlaps train')
      assert.ok(y < 0.49 * viewport, w + '×' + h + ' train too close to type')
    }
  }
})
