import { $, $$, clamp, t, localized, icon, compact, reduced, smooth } from './ui'
import { stopped, timeline } from './motion'
import {
  atTime,
  camera,
  orbitTelemetry,
  origin,
  periapsisProximity,
  point,
  satelliteAtTime,
  satelliteGroups,
  satellitePoint,
  tracks,
  type Orbit,
  type Point,
  type SatelliteOrbit,
} from './atlas-math'
import { paintPlanet, surface } from './planet'
import { placeNames, placeSatellites, type Box, type Side } from './labels'
import { seeded } from './scene/gpu'
import type { PostcardData } from './postcard'

type Projection = ReturnType<ReturnType<typeof camera>>
const TAU = Math.PI * 2
const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const ease = (a: number, b: number, f: number) => a + (b - a) * f
const baseColors: readonly [number, number, number][] = [
  [150, 201, 255],
  [249, 200, 146],
  [185, 207, 241],
]
const hexColors = ['#96c9ff', '#f9c892', '#b9cff1']
const warmRgb: readonly [number, number, number] = [245, 217, 173]

function mixColor(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  f: number,
  alpha: number,
) {
  const r = Math.round(a[0] + (b[0] - a[0]) * f)
  const g = Math.round(a[1] + (b[1] - a[1]) * f)
  const bl = Math.round(a[2] + (b[2] - a[2]) * f)
  return `rgba(${r},${g},${bl},${alpha.toFixed(3)})`
}

interface OrbitSegment {
  p: Point
  prox: number
}

function buildOrbitSamples(track: Orbit, segments: number): OrbitSegment[] {
  return Array.from({ length: segments + 1 }, (_, i) => {
    const theta = (TAU * i) / segments
    return { p: point(track, theta), prox: periapsisProximity(track, theta) }
  })
}

function buildSatelliteRing(sat: SatelliteOrbit, segments: number, scale: number): Point[] {
  return Array.from({ length: segments + 1 }, (_, i) => satellitePoint(sat, (TAU * i) / segments, scale))
}

function satelliteCaptions(planetIndex: number, data: PostcardData): string[] {
  if (planetIndex === 0) {
    return [t(data.lightLabel + ' · 窗景', data.lightLabel + ' view'), t('原始底图', 'Backdrop')]
  }
  if (planetIndex === 1) {
    const activeVoice = data.signature
      ? t(data.signature + ' · 题词', data.signature + '’s line')
      : t('自定义题词', 'Custom line')
    const otherVoice =
      data.signature === '潮生' || data.signature === 'Tide'
        ? t('林间 · 候选', 'Lin · draft')
        : t('潮生 · 候选', 'Tide · draft')
    return [activeVoice, otherVoice, data.signature ? t('窗景小样', 'Thumbnail') : t('林间 · 候选', 'Lin · draft')]
  }
  return ['Apsis-' + data.light + '.png', t('题词草稿', 'Draft text'), t('邮戳', 'Postmark')]
}

export function createAtlas(getData: () => PostcardData) {
  const system = $('#system')
  const canvas = $<HTMLCanvasElement>('#map')
  const g = canvas.getContext('2d')
  const list = $$<HTMLButtonElement>('[data-node]')
  const labels = $$<HTMLButtonElement>('[data-body]')
  const star = $('#star-name')
  const readout = $('#orbit-readout')
  const satTags = $$<HTMLDivElement>('[data-sat]')
  const captions = labels.map((node) => $('span', node)).concat(star)
  const previousSides: (Side | undefined)[] = []
  const previousSatSides: (Side | undefined)[] = []
  let sizes: { w: number; h: number }[] = []
  let satSizes: { w: number; h: number }[] = []
  const hint = $('#map-hint')
  const back = $('#overview')
  const result = $<HTMLAnchorElement>('#map-result')
  const moonLink = $<HTMLAnchorElement>('#moon-link')

  let width = 0,
    height = 0,
    active = false
  let clock = 0,
    elapsed = 0,
    readoutClock = 0,
    grab = -1,
    pointerX = 0,
    pointerY = 0,
    dragged = 0,
    last = 0
  let yaw = 0,
    pitch = 0.566,
    spin = 0,
    nextSpin = 0
  let selected = -1,
    hover = -1,
    lastSelected = 2
  let focus = 0
  const look = { ...origin }

  const images = [-1, 0, 1, 2].map((i) => surface(i, () => request()))
  const orbitPaths = tracks.map((track) => buildOrbitSamples(track, 128))
  const periapsisMarkers = tracks.map((track) => point(track, Math.PI))
  const prng = seeded(3401)

  // Gently drifting orbital dust river (adds quiet life even when idle)
  const flecks = Array.from({ length: 1080 }, (_, i) => {
    const group = i % 3
    const track = tracks[group]
    const a = track.a + (prng() - 0.5) * prng() ** 2 * 0.12
    const theta0 = TAU * prng()
    const yOff = (prng() - 0.5) * 0.016
    const drift = (0.005 + prng() * 0.005) / Math.pow(track.a, 1.4)
    return {
      group,
      track: { ...track, a },
      theta0,
      yOff,
      drift,
      alpha: prng() * 0.44 + 0.06,
      size: prng() ** 3 * 1.32 + 0.55,
    }
  })

  function halo(c: CanvasRenderingContext2D, p: Projection, r: number, color: string, alpha = 1) {
    c.save()
    c.globalCompositeOperation = 'lighter'
    c.globalAlpha = alpha
    const grad = c.createRadialGradient(p.x, p.y, 0, p.x, p.y, r)
    grad.addColorStop(0, color + 'cd')
    grad.addColorStop(0.14, color + '66')
    grad.addColorStop(0.28, color + '2a')
    grad.addColorStop(0.6, color + '0e')
    grad.addColorStop(1, color + '00')
    c.fillStyle = grad
    c.fillRect(p.x - r, p.y - r, 2 * r, 2 * r)
    c.restore()
  }

  function updateSatTagCopy() {
    const targetIdx = selected >= 0 ? selected : lastSelected
    const group = satelliteGroups[targetIdx]
    const texts = satelliteCaptions(targetIdx, getData())
    for (let i = 0; i < satTags.length; i++) {
      const el = satTags[i]
      const sat = group[i]
      if (!sat || !texts[i]) {
        el.hidden = true
        continue
      }
      el.hidden = false
      el.classList.toggle('primary', Boolean(sat.primary))
      el.style.setProperty('--sat-color', sat.color)
      $('span', el).textContent = texts[i]
    }
    satSizes = satTags.map((el) => (el.hidden ? { w: 0, h: 0 } : { w: el.offsetWidth, h: el.offsetHeight }))
  }

  function updateReadout(force = false) {
    if (!force && readoutClock < 0.09) return
    readoutClock = 0
    const idx = selected >= 0 ? selected : hover >= 0 ? hover : 1
    const tel = orbitTelemetry(tracks[idx], clock)
    const compactView = width < 480
    readout.textContent =
      selected >= 0 && !compactView
        ? `r ${tel.r.toFixed(2)} · peri ${tel.periapsis.toFixed(2)} · apo ${tel.apoapsis.toFixed(2)} · e ${tel.e.toFixed(2)} · ν ${tel.nuDeg.toFixed(0)}°`
        : `r ${tel.r.toFixed(2)} · e ${tel.e.toFixed(2)} · ν ${tel.nuDeg.toFixed(0)}°`
  }

  function render(dt: number) {
    if (!g || !active || !width || !height) return false
    const moving = !stopped()
    const light = compact.matches
    elapsed += dt
    readoutClock += dt
    if (light && moving && elapsed < 1 / 34 && grab < 0) return true
    const step = moving && !reduced.matches ? 1 - Math.exp(-elapsed * 7.15) : 1
    if (moving) {
      if (grab < 0) {
        yaw += spin * elapsed
        spin *= Math.exp(-elapsed * 3.9)
      }
      if (grab < 0 && hover < 0) clock += elapsed
    }
    elapsed = 0
    focus = ease(focus, selected < 0 ? 0 : 1, step)
    const positions = tracks.map((track) => atTime(track, clock))
    const aim = selected < 0 ? origin : positions[selected]
    look.x = ease(look.x, aim.x, step)
    look.y = ease(look.y, aim.y, step)
    look.z = ease(look.z, aim.z, step)
    const proj = camera(yaw, pitch, -0.314 + focus * 0.182, look, 1 + focus * 1.98, width, height)
    const c = g
    c.clearRect(0, 0, width, height)
    const center = proj(origin)
    const world = positions.map(proj)
    const luminosity = selected < 0 ? 1 : 1 - 0.84 * focus
    const fieldScale = clamp(width / 640, 0.62, 1.83)

    // 1. Keplerian eccentric ellipses with periapsis-bright / apoapsis-delicate shading
    orbitPaths.forEach((samples, i) => {
      const baseAlpha = (hover === i || selected === i ? 0.86 : 0.38) * (selected === i ? 1 : luminosity)
      const rgb = baseColors[i]
      const segStep = 4
      for (let s = 0; s < samples.length - 1; s += segStep) {
        const end = Math.min(samples.length - 1, s + segStep)
        const prox = (samples[s].prox + samples[end].prox) * 0.5
        const warmMix = prox * prox * (selected === i || hover === i ? 0.58 : 0.34)
        const segAlpha = baseAlpha * (0.42 + 0.58 * Math.pow(prox, 1.15))
        c.strokeStyle = mixColor(rgb, warmRgb, warmMix, segAlpha)
        c.lineWidth = (0.78 + 0.52 * prox) * fieldScale
        c.beginPath()
        for (let k = s; k <= end; k++) {
          const p = proj(samples[k].p)
          if (k === s) c.moveTo(p.x, p.y)
          else c.lineTo(p.x, p.y)
        }
        c.stroke()
      }
      // Whisper-quiet periapsis anchor spark on overview
      if (luminosity > 0.25) {
        const peri = proj(periapsisMarkers[i])
        if (peri.x > 0 && peri.x < width && peri.y > 0 && peri.y < height) {
          c.save()
          c.globalAlpha = baseAlpha * 0.68
          c.fillStyle = '#f5dfb8'
          c.beginPath()
          c.arc(peri.x, peri.y, Math.max(1.3, 1.55 * fieldScale), 0, TAU)
          c.fill()
          c.restore()
        }
      }
    })

    // 2. Gently flowing orbital dust flecks
    for (const f of flecks) {
      const p3 = point(f.track, f.theta0 + clock * f.drift)
      p3.y += f.yOff
      const pos = proj(p3)
      if (pos.x < 0 || pos.x > width || pos.y < 0 || pos.y > height) continue
      c.fillStyle = hexColors[f.group]
      c.globalAlpha = f.alpha * (f.group === selected || hover === f.group ? 0.92 : 0.6 * luminosity)
      c.fillRect(pos.x, pos.y, f.size * fieldScale, f.size * fieldScale)
    }
    c.globalAlpha = 1

    // 3. Unfolding "shadow-clone" multi-satellite rings around focused planet
    const activeGroup = satelliteGroups[lastSelected]
    const anchor = positions[lastSelected]
    const ownerScreen = world[lastSelected]
    const unfold = smooth(focus)
    const moonProjections = activeGroup.map((sat) => {
      const ringScale = sat.restScale + (1 - sat.restScale) * unfold
      const p3 = add(anchor, satelliteAtTime(sat, clock * 3.2, ringScale))
      return { sat, ringScale, pos: proj(p3) }
    })

    const drawRing = (pts: Point[], color: string, alpha: number, weight: number) => {
      c.strokeStyle = color
      c.globalAlpha = alpha
      c.lineWidth = weight
      c.beginPath()
      for (let i = 0; i < pts.length; i++) {
        const p = proj(pts[i])
        if (i === 0) c.moveTo(p.x, p.y)
        else c.lineTo(p.x, p.y)
      }
      c.stroke()
    }

    const drawSatellite = (entry: (typeof moonProjections)[number]) => {
      const { sat, pos } = entry
      const radiusPx = Math.max(2.2, pos.scale * sat.radius * (0.72 + 0.28 * unfold))
      halo(c, pos, radiusPx * (sat.primary ? 5.2 : 3.8), sat.color, focus * (sat.primary ? 0.95 : 0.7))
      c.globalAlpha = focus
      c.beginPath()
      c.arc(pos.x, pos.y, radiusPx, 0, TAU)
      c.fillStyle = sat.primary ? '#fff0cf' : sat.color
      c.fill()
      c.globalAlpha = 1
    }

    if (focus > 0.006) {
      for (const entry of moonProjections) {
        const ringPts = buildSatelliteRing(entry.sat, 84, entry.ringScale).map((q) => add(anchor, q))
        drawRing(
          ringPts,
          entry.sat.color,
          focus * (entry.sat.primary ? 0.56 : 0.34),
          (entry.sat.primary ? 1.05 : 0.8) * fieldScale,
        )
      }
      // Draw satellites passing behind the planet before the planet disc
      for (const entry of moonProjections) {
        if (entry.pos.depth < ownerScreen.depth) drawSatellite(entry)
      }
    }

    // 4. Depth-sorted primary star + conversation planets
    const systemBodies = [...world.map((pos, i) => ({ pos, i })), { pos: center, i: -1 }]
    systemBodies.sort((a, b) => a.pos.depth - b.pos.depth)
    for (const { pos, i } of systemBodies) {
      const isStar = i === -1
      const primary = i === selected && selected >= 0
      const alpha = primary ? 1 : luminosity
      const luminous = i === hover && i >= 0
      const r = pos.scale * (isStar ? 0.102 : tracks[i].radius * 1.065) * (luminous ? 1.08 : 1)
      const size = isStar ? r * 6.8 : r * (luminous ? 4.5 : 2.84)
      if (pos.x < -size || pos.x > width + size || pos.y < -size || pos.y > height + size) continue
      halo(c, pos, size, isStar ? '#ff9345' : hexColors[i], alpha * (isStar ? 1 : 0.56))
      if (isStar) {
        halo(c, pos, r * 2.1, '#ffac52', alpha * 0.94)
        c.save()
        c.translate(pos.x, pos.y)
        c.globalAlpha = alpha * 0.47
        c.globalCompositeOperation = 'lighter'
        c.rotate(-0.112)
        const streak = c.createLinearGradient(-4 * r, 0, 4 * r, 0)
        streak.addColorStop(0, '#ffbb7400')
        streak.addColorStop(0.5, '#ffb873')
        streak.addColorStop(1, '#ffbe7e00')
        c.fillStyle = streak
        c.fillRect(-4 * r, -0.46, 8 * r, 0.92)
        c.restore()
      }
      c.globalAlpha = alpha
      const theta = Math.atan2(center.y - pos.y, center.x - pos.x)
      const phase = isStar ? 0 : (center.depth - pos.depth) / tracks[i].a
      paintPlanet(c, images[i + 1], pos.x, pos.y, r, theta, phase, isStar, isStar ? '#ffc88c' : hexColors[i])
      if (isStar) {
        c.save()
        c.globalCompositeOperation = 'lighter'
        c.translate(pos.x, pos.y)
        const corona = c.createRadialGradient(0, 0, r * 0.71, 0, 0, 1.69 * r)
        corona.addColorStop(0, '#ffb95708')
        corona.addColorStop(0.25, '#ffce817d')
        corona.addColorStop(0.47, '#ffa35b28')
        corona.addColorStop(1, '#fd774800')
        c.fillStyle = corona
        c.fillRect(-2 * r, -2 * r, r * 4, r * 4)
        c.restore()
      }
      if (luminous) {
        c.strokeStyle = '#f9e1bac7'
        c.lineWidth = 1
        c.beginPath()
        c.arc(pos.x, pos.y, r + 6, 0, TAU)
        c.stroke()
      }
      // Quiet ambient companion specks orbiting every planet in overview
      if (!isStar && (i !== lastSelected || focus < 0.08)) {
        const parentPos = positions[i]
        const specs = satelliteGroups[i]
        for (const sat of specs) {
          const m = proj(add(parentPos, satelliteAtTime(sat, clock * 2.2, sat.restScale)))
          c.beginPath()
          c.arc(m.x, m.y, Math.max(1.15, r * (sat.primary ? 0.11 : 0.085)), 0, TAU)
          c.fillStyle = sat.primary ? '#f5dfb8' : '#cfdbe8'
          c.fill()
        }
      }
    }

    // Draw satellites passing in front of the focused planet
    if (focus > 0.006) {
      for (const entry of moonProjections) {
        if (entry.pos.depth >= ownerScreen.depth) drawSatellite(entry)
      }
    }
    c.globalAlpha = 1

    // 5. Place star + planet labels cleanly via collision-avoidance solver
    const primaryMoon = moonProjections[0]
    const discs = [
      ...world.map((p, i) => ({ x: p.x, y: p.y, r: p.scale * tracks[i].radius * 1.065 })),
      { x: center.x, y: center.y, r: center.scale * 0.102 },
    ]
    const placements = placeNames(
      width,
      height,
      discs,
      sizes,
      previousSides,
      selected,
      selected < 0
        ? undefined
        : { x: primaryMoon.pos.x, y: primaryMoon.pos.y, r: primaryMoon.pos.scale * primaryMoon.sat.radius },
    )
    const title = placements[world.length]
    if (title)
      star.style.transform = 'translate3d(' + title.x + 'px,' + title.y + 'px,0) translate(-50%,-50%)'
    star.style.opacity = String(title ? 1 - smooth(focus * 2) : 0)

    const avoidBoxes: Box[] = []
    for (const [i, label] of labels.entries()) {
      const p = world[i]
      const tag = placements[i]
      if (!tag) continue
      previousSides[i] = tag.side
      label.style.transform = 'translate3d(' + (p.x - 29) + 'px,' + (p.y - 29) + 'px,0)'
      label.style.setProperty('--labelX', Math.round(tag.x - p.x) + 'px')
      label.style.setProperty('--labelY', Math.round(tag.y - p.y) + 'px')
      if (i === selected) avoidBoxes.push(tag)
    }

    // 6. Place unfolded satellite micro-tags smoothly around their moons
    if (selected >= 0 && focus > 0.25) {
      const satOpacity = clamp((focus - 0.25) / 0.55)
      const moonCircles = moonProjections.map((m) => ({
        x: m.pos.x,
        y: m.pos.y,
        r: Math.max(4, m.pos.scale * m.sat.radius),
      }))
      const activeSizes = moonProjections.map((_, idx) => satSizes[idx] ?? { w: 0, h: 0 })
      const satPlacements = placeSatellites(
        width,
        height,
        moonCircles,
        activeSizes,
        previousSatSides,
        [discs[selected]],
        avoidBoxes,
      )
      for (let i = 0; i < satTags.length; i++) {
        const el = satTags[i]
        const placed = satPlacements[i]
        if (!placed || el.hidden) {
          el.style.opacity = '0'
          continue
        }
        previousSatSides[i] = placed.side
        el.style.transform = `translate3d(${placed.x.toFixed(1)}px,${placed.y.toFixed(1)}px,0) translate(-50%,-50%)`
        el.style.opacity = satOpacity.toFixed(3)
      }
    } else {
      for (const el of satTags) el.style.opacity = '0'
    }

    updateReadout()
    return moving
  }

  const request = timeline(render)
  const destinations = ['#memory', '#lounge', '#desk']

  function info() {
    const data = getData()
    hint.hidden = selected !== -1
    back.hidden = selected === -1
    moonLink.hidden = selected === -1
    const i = selected < 0 ? 2 : selected
    const name = [
      t('查看天色', 'View the scene'),
      t('查看题词', 'Read the line'),
      t('查看明信片', 'View postcard'),
    ][i]
    $('span', result).textContent = name
    result.href = destinations[i]
    moonLink.href = destinations[i]
    if (selected !== -1) {
      moonLink.replaceChildren()
      if (i !== 1) {
        const img = new Image()
        img.src = '/sky/' + data.light + '-small.webp'
        img.alt = ''
        moonLink.append(img)
      }
      const label = document.createElement('span')
      label.textContent = [data.lightLabel, data.message, 'Apsis-' + data.light + '.png'][i]
      moonLink.append(label)
      moonLink.insertAdjacentHTML('beforeend', icon('arrow'))
    }
    updateSatTagCopy()
    updateReadout(true)
  }

  function choose(index: number) {
    selected = selected === index ? -1 : index
    if (selected !== -1) lastSelected = selected
    for (const [i, b] of list.entries()) {
      b.setAttribute('aria-pressed', String(selected === i))
      labels[i].setAttribute('aria-pressed', String(selected === i))
      const hidden = selected !== -1 && selected !== i
      labels[i].inert = hidden
      labels[i].style.visibility = hidden ? 'hidden' : 'visible'
    }
    glow(-1)
    info()
    request()
  }

  function glow(index: number) {
    hover = index
    list.forEach((b, i) => {
      b.classList.toggle('lit', i === hover)
      labels[i].classList.toggle('lit', i === hover)
    })
    updateReadout(true)
    request()
  }

  for (const group of [list, labels])
    for (const [i, button] of group.entries()) {
      button.addEventListener('click', (event) => {
        if (group === labels && dragged > 5 && event.detail !== 0) return
        choose(i)
      })
      button.addEventListener('pointerenter', (e) => {
        if (e.pointerType !== 'touch' && grab < 0) glow(i)
      })
      button.addEventListener('pointerleave', () => glow(-1))
      button.addEventListener('focus', () => glow(i))
      button.addEventListener('blur', () => glow(-1))
    }

  back.addEventListener('click', () => {
    choose(-1)
    list[lastSelected].focus({ preventScroll: true })
  })
  $('#atlas').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selected >= 0) choose(-1)
  })
  system.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary || (e.target as Element).closest('a')) return
    grab = e.pointerId
    pointerX = e.clientX
    pointerY = e.clientY
    dragged = spin = nextSpin = 0
    last = e.timeStamp
  })
  system.addEventListener('pointermove', (e) => {
    if (e.pointerId !== grab) return
    const dx = e.clientX - pointerX,
      dy = e.clientY - pointerY
    dragged += Math.hypot(dx, dy)
    if (dragged > 5) {
      if (!system.hasPointerCapture(grab)) system.setPointerCapture(grab)
      system.classList.add('turning')
      const delta = (-dx * 4.3) / width
      yaw += delta
      pitch = clamp(pitch + (dy * 2.85) / height, 0.34, 0.86)
      nextSpin = clamp(delta / Math.max(0.008, (e.timeStamp - last) * 0.001), -3.5, 3.5)
      request()
    }
    pointerX = e.clientX
    pointerY = e.clientY
    last = e.timeStamp
  })
  const release = (e: PointerEvent) => {
    if (e.pointerId !== grab) return
    grab = -1
    if (e.timeStamp - last < 110 && dragged > 5 && !stopped()) spin = nextSpin
    system.classList.remove('turning')
  }
  window.addEventListener('pointercancel', release)
  window.addEventListener('pointerup', release)
  system.addEventListener('click', (e) => {
    if (dragged <= 5 && selected >= 0 && e.target === canvas) choose(-1)
  })

  const measureNames = () => {
    sizes = captions.map((el) => ({ w: el.offsetWidth, h: el.offsetHeight }))
    updateSatTagCopy()
    request()
  }
  const resize = () => {
    measureNames()
    width = system.clientWidth
    height = system.clientHeight
    const dpr = Math.min(compact.matches ? 1.7 : 2, devicePixelRatio || 1)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    g?.setTransform(dpr, 0, 0, dpr, 0, 0)
    updateReadout(true)
    request()
  }
  const observer = new IntersectionObserver(
    ([entry]) => {
      active = entry.isIntersecting
      if (active) request()
    },
    { rootMargin: '130px 0px' },
  )
  observer.observe(system)
  new ResizeObserver(resize).observe(system)
  resize()
  choose(-1)
  localized(() => {
    info()
    measureNames()
  })
  void document.fonts.ready.then(measureNames)
  return info
}
