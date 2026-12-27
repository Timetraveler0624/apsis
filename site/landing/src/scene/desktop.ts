import { $, t, smooth, clamp, localized } from '../ui'
import { stopped, timeline } from '../motion'
import { createScene, initialFrame } from './scene'
import { anomaly } from './orbit'
import { tap } from '../sound'

export async function desktop() {
  const canvas = $<HTMLCanvasElement>('#sky')
  const hero = $('#home')
  const hit = $<HTMLButtonElement>('#turn')
  const back = $<HTMLButtonElement>('#return')
  const mast = $('.mast')
  const intro = $('.hero-intro')
  const explore = $('.scroll-link')
  const download = $('#download')
  const source = () => {
    const style = document.body.dataset.sky
    if (style === 'twilight') return { palette: 3, url: '/sky/twilight-city.webp' }
    if (style === 'dawn') return { palette: 4, url: '/sky/dawn-city.webp' }
    return { palette: 0, url: '/sky/city.webp' }
  }
  const initial = source()
  const scene = await createScene(canvas, initial.url)
  const f = initialFrame()
  f.palette = initial.palette
  async function applyCity() {
    const next = source()
    try {
      if (await scene.changeCity(next.url)) {
        f.palette = next.palette
        f.transit = 0
        request()
      }
    } catch {
      /* An interrupted image fetch keeps the previous exposure alive. */
    }
  }
  let w = 0,
    h = 0,
    heroH = 0,
    endY = 0,
    scale = 1
  let lost = false,
    dirt = true,
    open = false,
    hold = 0
  let mouseX = 0,
    mouseY = 0,
    dragId = -1,
    orbiting = false,
    pointerX = 0,
    pointerY = 0,
    lastMove = 0
  let dragTravel = 0,
    dragSpin = 0,
    velocity = 0,
    lift = 0,
    mean = 3.722
  let sampleTime = 0,
    frames = 0
  let skipClick = false
  let p = 0,
    retreat = 0
  let wipeAt = 0
  const setSize = () => {
    w = canvas.clientWidth
    h = canvas.clientHeight
    heroH = hero.offsetHeight
    if (!w || !h) {
      if (open) focusMode(false)
      return
    }
    endY = download.offsetTop
    const dpi = Math.min(2, devicePixelRatio || 1, Math.sqrt(4650000 / (w * h))) * scale
    canvas.width = Math.max(1, Math.round(w * dpi))
    canvas.height = Math.max(1, Math.round(h * dpi))
    f.density = canvas.width / w
    request()
  }

  function measure() {
    p = smooth(scrollY / Math.max(1, heroH * 0.94))
    retreat = smooth((scrollY + h - endY) / Math.max(1, h))
  }
  const easeSize = (radius: number, fraction: number) => radius + (0.15 - radius) * fraction
  function paint(dt: number) {
    if (lost || w < 1 || h < 1) return false
    const moving = !stopped()
    if (!moving && !dirt) return false
    dirt = false
    const live = moving && p < 1
    if (live) {
      dragSpin += velocity * dt
      velocity *= Math.exp(-dt * 3.25)
      mean += dt * 0.1015
      lift *= Math.exp(-dt * 2.8)
    }
    if (moving && (live || retreat > 0)) {
      f.time += dt
      f.transit += dt
    }
    f.rain = f.palette === 4 ? 0.34 : f.palette === 3 ? 0.45 : 1
    const damping = moving ? 1 - Math.exp(-dt * 5.35) : 1
    hold += ((open ? 1 : 0) - hold) * damping
    f.eyeX += (mouseX - f.eyeX) * damping
    f.eyeY += (mouseY - f.eyeY) * damping
    f.angle = anomaly(mean)
    f.rotation = -0.6 + f.time * 0.022 + dragSpin + f.eyeX * 0.13
    f.opening = clamp(0.225 + f.eyeY * 0.041 + lift + 0.062 * hold, 0.092, 0.48)
    f.tilt = 0.434 + f.eyeX * 0.031 - 0.09 * p + Math.sin(f.time * 0.129) * 0.014
    f.travel = p * (1 - retreat * 0.93)
    f.hide = smooth((p - 0.21) / 0.63)
    const r = Math.min(0.225, (0.135 * w) / h)
    f.r = (r + (Math.min(0.327, (0.202 * w) / h) - r) * hold) * (1 + p * p * 3)
    f.x = 0.696 - 0.222 * hold + 0.125 * p + f.eyeX * 0.004
    f.y = 0.52 - 0.018 * hold + 0.286 * p + f.eyeY * 0.008
    f.r = easeSize(f.r, retreat)
    scene.draw(f)
    if (p >= 1 && retreat === 0) return false

    // Refresh rate independent. Shrink the framebuffer only after sustained
    // slow frames. High-refresh displays get every animation frame.
    if (moving) {
      sampleTime += dt
      frames++
      if (sampleTime > 2.2) {
        const fps = frames / sampleTime
        if (fps < 48 && scale > 0.69) {
          scale = Math.max(0.67, scale * 0.88)
          setSize()
        } else if (fps > 90 && scale < 1) {
          scale = Math.min(1, scale + 0.05)
          setSize()
        }
        sampleTime = 0
        frames = 0
      }
    }
    return moving
  }
  const schedule = timeline(paint)
  function request() {
    dirt = true
    schedule()
  }
  function focusMode(next: boolean) {
    open = next
    document.body.classList.toggle('viewing', open)
    for (const node of [mast, intro, explore]) node.toggleAttribute('inert', open)
    hit.setAttribute('aria-pressed', String(open))
    if (!open && document.activeElement === back) hit.focus({ preventScroll: true })
    back.hidden = !open
    if (open) back.focus({ preventScroll: true })
    request()
  }
  function scroll() {
    measure()
    if (scrollY > heroH * 0.11 && open) focusMode(false)
    if (p === 1 && !retreat && f.hide === 1 && f.travel === 1) return
    request()
  }
  function onMove(event: PointerEvent) {
    if (!w || !h || p >= 1 || event.pointerType === 'touch') return
    const { clientX: x, clientY: y } = event
    if (!stopped()) {
      mouseX = (x / w) * 2 - 1
      mouseY = 1 - (y / h) * 2
      if (
        p < 0.12 &&
        dragId < 0 &&
        !event.buttons &&
        event.isPrimary &&
        event.target instanceof Element &&
        hero.contains(event.target) &&
        !event.target.closest('button, a, .hero-intro, .horizon')
      ) {
        scene.pane.warm(x, y, clamp(h * 0.097, 64, 125))
      }
    }
    if (event.pointerId === dragId) {
      const dx = x - pointerX,
        dy = y - pointerY
      dragTravel += Math.hypot(dx, dy)
      if (orbiting) {
        const delta = dx / Math.max(40, f.r * h)
        dragSpin += delta
        velocity = 0
        const seconds = clamp((event.timeStamp - lastMove) * 0.001, 0.009, 0.08)
        releaseSpeed = clamp(delta / seconds, -4.6, 4.6)
        lift = clamp(lift + (dy / h) * 0.69, -0.107, 0.104)
        mean += delta * 0.17
      }
      pointerX = x
      pointerY = y
      lastMove = event.timeStamp
      request()
    }
    if (!stopped() && !orbiting && event.pointerId === dragId && event.timeStamp - wipeAt > 9) {
      scene.pane.swipe(x, y, clamp(h * 0.078, 41, 106))
      wipeAt = event.timeStamp
    }
  }
  let releaseSpeed = 0
  function release(event: PointerEvent) {
    if (event.pointerId !== dragId) return
    if (orbiting) {
      if (dragTravel >= 5) {
        skipClick = true
        if (!stopped() && event.timeStamp - lastMove < 95) velocity = releaseSpeed
      }
      hit.classList.remove('dragging')
    }
    dragId = -1
    orbiting = false
    hero.classList.remove('wiping')
  }
  hero.addEventListener('pointerdown', (e) => {
    if (!w || !h || e.button !== 0 || !e.isPrimary || e.pointerType === 'touch' || p > 0.25) return
    const target = e.target as HTMLElement
    orbiting = hit.contains(target)
    if (!orbiting && (target.closest('a,button,.hero-intro') || stopped())) return
    dragId = e.pointerId
    pointerX = e.clientX
    pointerY = e.clientY
    lastMove = e.timeStamp
    dragTravel = releaseSpeed = 0
    skipClick = false
    if (orbiting) {
      hit.setPointerCapture(dragId)
      hit.classList.add('dragging')
      velocity = 0
    } else {
      hero.setPointerCapture(dragId)
      hero.classList.add('wiping')
      scene.pane.swipe(pointerX, pointerY, clamp(h * 0.078, 41, 106))
      tap(pointerX / w, 0.6)
    }
  })
  window.addEventListener('pointermove', onMove, { passive: true })
  window.addEventListener('pointerup', release)
  window.addEventListener('pointercancel', release)
  document.documentElement.addEventListener('pointerleave', () => {
    mouseX = mouseY = 0
  })
  hit.addEventListener('click', (event) => {
    if (!skipClick || event.detail === 0) focusMode(!open)
    skipClick = false
  })
  back.addEventListener('click', () => focusMode(false))
  document.addEventListener('keydown', (event) => {
    if (open && event.key === 'Escape') focusMode(false)
    if (
      (open || document.activeElement === hit) &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    ) {
      event.preventDefault()
      const direction = event.key === 'ArrowLeft' ? -1 : 1
      dragSpin += direction * 0.2
      if (!stopped()) velocity = direction * 0.98
      request()
    }
  })
  localized(() => {
    hit.setAttribute(
      'aria-label',
      t(
        '拖动旋转 · 轻点赏景。也可用左右方向键旋转星球。',
        'Drag to rotate · Click for full view. Arrow keys also rotate the planet.',
      ),
    )
  })
  scene.pane.onImpact = (x, r) => tap(x, r)
  window.addEventListener('scroll', scroll, { passive: true })
  window.addEventListener('resize', setSize, { passive: true })
  const observer = new ResizeObserver(() => {
    setSize()
    measure()
  })
  observer.observe(canvas)
  observer.observe(document.body)
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    lost = true
    if (open) focusMode(false)
    hit.hidden = true
    document.body.classList.remove('live')
  })
  canvas.addEventListener('webglcontextrestored', async () => {
    try {
      const next = source()
      Object.assign(scene, await createScene(canvas, next.url))
      f.palette = next.palette
      scene.pane.onImpact = (x, r) => tap(x, r)
      lost = false
      init()
    } catch {
      /* Keep the static exposure and both download sources. */
    }
  })
  function init() {
    setSize()
    measure()
    paint(0)
    hit.hidden = false
    document.body.classList.add('live')
  }
  init()
  document.addEventListener('sky-change', () => void applyCity())
  if (initial.url !== source().url) void applyCity()
}
