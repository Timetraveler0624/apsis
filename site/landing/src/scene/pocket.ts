import { paintTrain } from './train'
import { cityBox, portraitShift, passage, inFrame, type Season, type FrameBox } from './rail'
import { anomaly, orbitalPoint } from './orbit'
import { stopped, timeline } from '../motion'
import { $, clamp } from '../ui'

/** The phone loads the portrait exposure and only animates the traveling
 * light and a small set of foreground drops. No WebGL imports or touch lock. */
export function pocket() {
  const shot = $<HTMLImageElement>('#poster')
  const canvas = $<HTMLCanvasElement>('#mist')
  const glow = $('#glow')
  const ctx = canvas.getContext('2d', { alpha: true })
  let width = 0,
    height = 0,
    px = 1,
    radius = 0
  let centerX = 0,
    centerY = 0
  const mercurial = Array.from({ length: 26 }, () => ({
    x: Math.random(),
    y: Math.random(),
    v: 0,
    r: 0.8 + Math.random() * 1.54,
    hold: 0.15 + Math.random() * 8,
    angle: Math.random() * 9,
  }))
  let enabled = true
  let mean = 3.722
  let commute = 0
  let capture: { left: number; right: number } | undefined
  let background: FrameBox
  let light: Season = 'night'
  let step = 0
  function paint(dt: number) {
    if (!enabled || !width || !height) return false
    if (!stopped()) mean += dt * 0.119
    const a = anomaly(mean)
    const q = orbitalPoint(a)
    const blocked = Math.sin(a) > 0 && Math.hypot(q.x, q.y) < 1
    glow.style.transform =
      'translate3d(' + (centerX + radius * q.x) + 'px,' + (centerY + radius * q.y) + 'px,0)'
    glow.style.opacity = blocked ? '0' : '1'
    step += dt
    if (ctx && (step >= 1 / 26 || stopped())) {
      const delta = stopped() ? 0 : step
      step = 0
      ctx.clearRect(0, 0, width, height)
      ctx.globalAlpha = 1
      commute += delta
      if (background) {
        const train = passage(commute, light)
        if (inFrame(train, background, width)) {
          ctx.save()
          ctx.beginPath()
          ctx.rect(0, 0, width, height)
          ctx.moveTo(centerX + radius, centerY)
          ctx.arc(centerX, centerY, radius, 0, Math.PI * 2)
          ctx.clip('evenodd')
          if (capture) {
            // On tablets the exposure feathers out before the screen edge.
            const centre = background.left + background.width * train.x
            const distance = Math.min(centre - capture.left, capture.right - centre)
            paintTrain(ctx, background, train, 0.86 * clamp((distance / background.width - 0.021) / 0.052))
          } else paintTrain(ctx, background, train, 0.85)
          ctx.restore()
        }
      }
      for (const d of mercurial) {
        d.hold -= delta
        if (d.hold < 0) {
          d.v = Math.min(0.175, d.v + delta * 0.31)
          d.y += d.v * delta
          d.x += d.v * delta * Math.sin(34 * d.y + d.angle) * 0.083
          if (d.y > 1.02 || d.hold < -2.2) {
            d.v = 0
            d.y = -0.02
            d.x = Math.random()
            d.hold = 1 + Math.random() * 4
          }
        }
        const x = d.x * width,
          y = d.y * height
        const k = clamp((Math.hypot(x - centerX, y - centerY) / radius - 1) * 1.68)
        if (!k) continue
        ctx.globalAlpha = k * (d.v > 0.01 ? 0.56 : 0.25)
        ctx.fillStyle = '#203044'
        ctx.beginPath()
        ctx.ellipse(x, y, d.r, d.r * (1 + d.v * 6), 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#c5e1ff'
        ctx.beginPath()
        ctx.arc(x - d.r * 0.4, y - d.r * 0.5, d.r * 0.375, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    return !stopped()
  }
  const wake = timeline(paint)
  function measure() {
    const rect = shot.getBoundingClientRect(),
      container = canvas.getBoundingClientRect()
    width = container.width
    height = container.height
    px = Math.min(1.5, devicePixelRatio || 1)
    canvas.width = Math.round(width * px)
    canvas.height = Math.round(height * px)
    ctx?.setTransform(px, 0, 0, px, 0, 0)
    const next = document.body.dataset.sky as Season
    if (next !== light) {
      light = next
      commute = 0
    }
    const portrait = matchMedia('(orientation:portrait)').matches
    // Match the cover and the object-position of the pre-rendered poster.
    const w = portrait ? rect.width : Math.max(rect.width, (rect.height * 16) / 9)
    const h = portrait ? rect.height : Math.max(rect.height, (rect.width * 9) / 16)
    background = cityBox(
      w,
      h,
      rect.x - container.x + (rect.width - w) * 0.696,
      rect.y - container.y + (rect.height - h) * 0.48,
    )
    if (portrait) background.top -= background.height * portraitShift
    capture =
      portrait && rect.width < container.width - 0.5
        ? { left: rect.left - container.left, right: rect.right - container.left }
        : undefined
    radius = portrait ? rect.height * 0.111 : h * 0.225
    centerX = rect.x - container.x + rect.width * (portrait ? 0.468 : 0.696)
    centerY = rect.y - container.y + rect.height * (portrait ? 0.312 : 0.48)
    step = 1 / 24
    wake()
  }
  shot.addEventListener('load', measure)
  const observer = new IntersectionObserver(([entry]) => {
    enabled = entry.isIntersecting
    if (enabled) wake()
  })
  observer.observe($('#home'))
  const resize = new ResizeObserver(measure)
  resize.observe(shot)
  resize.observe(canvas)
  window.addEventListener('resize', measure, { passive: true })
  measure()
}
