import test from 'node:test'
import assert from 'node:assert/strict'
import { placeNames, placeSatellites } from '../src/labels.ts'
import { tracks, atTime, origin, camera, orbitTelemetry, satelliteGroups } from '../src/atlas-math.ts'

test('Names stay inside the view through a range of screen sizes and viewing angles', () => {
  for (const [width, height] of [
    [295, 279],
    [412, 381],
    [607, 455],
    [1200, 817],
  ]) {
    const previous = []
    const sizes = [
      { w: 40, h: 24 },
      { w: 64, h: 24 },
      { w: 52, h: 24 },
      { w: 106, h: 21 },
    ]
    for (let i = 0; i < 360; i++) {
      const project = camera(
        (i * Math.PI) / 180,
        0.58 + Math.sin(i * 0.023) * 0.235,
        -0.314,
        origin,
        1,
        width,
        height,
      )
      const discs = [
        ...tracks.map((track) => {
          const p = project(atTime(track, i / 2))
          return { ...p, r: p.scale * track.radius * 1.065 }
        }),
        { ...project(origin), r: project(origin).scale * 0.102 },
      ]
      const names = placeNames(width, height, discs, sizes, previous)
      for (let n = 0; n < 3; n++) {
        const tag = names[n]
        assert.ok(tag)
        assert.ok(tag.x >= tag.w / 2 && tag.x <= width - tag.w / 2)
        assert.ok(tag.y >= tag.h / 2 && tag.y <= height - tag.h / 2)
        previous[n] = tag.side
      }
    }
  }
})

test('The moon can pass underneath the selected planet without crossing its name', () => {
  const world = [
    { x: 155, y: 155, r: 45 },
    { x: 680, y: 650, r: 45 },
  ]
  const sizes = [
    { w: 42, h: 22 },
    { w: 76, h: 22 },
  ]
  const [label, star] = placeNames(320, 340, world, sizes, [], 0, { x: 155, y: 217, r: 6 })
  assert.notEqual(label.side, 'below')
  assert.equal(star, undefined)
})

test('Unfolded satellite tags stay inside bounds and avoid overlapping each other', () => {
  const moons = [
    { x: 320, y: 210, r: 7 },
    { x: 450, y: 270, r: 6 },
    { x: 250, y: 310, r: 5 },
  ]
  const sizes = [
    { w: 96, h: 24 },
    { w: 84, h: 24 },
    { w: 88, h: 24 },
  ]
  const placed = placeSatellites(
    640,
    480,
    moons,
    sizes,
    [],
    [{ x: 320, y: 224, r: 42 }],
    [{ x: 320, y: 162, w: 48, h: 24 }],
  )
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i]
    assert.ok(a, 'satellite tag should be placed')
    assert.ok(a.x >= a.w / 2 && a.x <= 640 - a.w / 2)
    assert.ok(a.y >= a.h / 2 && a.y <= 480 - a.h / 2)
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j]
      if (!b) continue
      const overlapX = Math.abs(a.x - b.x) < (a.w + b.w) / 2
      const overlapY = Math.abs(a.y - b.y) < (a.h + b.h) / 2
      assert.ok(!(overlapX && overlapY), 'satellite tags must not overlap')
    }
  }
})

test('Eccentric Keplerian orbits stay outside star corona and report valid telemetry', () => {
  assert.equal(satelliteGroups.length, tracks.length)
  for (const track of tracks) {
    const tel = orbitTelemetry(track, 12)
    assert.ok(tel.periapsis > 0.3, 'periapsis stays safely outside the star core')
    assert.ok(tel.r >= tel.periapsis - 1e-6 && tel.r <= tel.apoapsis + 1e-6)
    assert.ok(tel.nuDeg >= 0 && tel.nuDeg < 360)
  }
})
