import { $, t, localized, reduced } from './ui'

let paused = reduced.matches
const callbacks = new Set<() => void>()
export const stopped = () => paused
export function onMotion(fn: () => void) {
  callbacks.add(fn)
}
export function initMotion() {
  const button = $('#motion')
  function labels() {
    const title = paused ? t('播放动效', 'Play animation') : t('暂停动效', 'Pause animation')
    button.title = title
    button.setAttribute('aria-label', title)
    $('use', button).setAttribute('href', paused ? '#play' : '#pause')
    document.body.dataset.paused = String(paused)
  }
  function set(value: boolean) {
    paused = value
    labels()
    for (const fn of callbacks) fn()
  }
  localized(labels)
  button.addEventListener('click', () => set(!paused))
  // The atlas reads reduced.matches in its paint loop. Keep the event
  // subscription independent of those synchronous frame-time queries, and
  // consume the exact value delivered by the browser.
  const preference = window.matchMedia(reduced.media)
  const update = (event: MediaQueryListEvent) => set(event.matches)
  if (preference.addEventListener) preference.addEventListener('change', update)
  else preference.addListener(update)
}

/** Clamp elapsed time across tab switches. No catch-up burst on resume. */
export function timeline(paint: (dt: number) => boolean) {
  let request = 0,
    last = 0
  function tick(now: number) {
    request = 0
    const dt = last ? Math.min(0.052, (now - last) * 0.001) : 1 / 60
    last = now
    if (paint(dt)) invalidate()
    else last = 0
  }
  function invalidate() {
    if (request === 0 && !document.hidden) request = requestAnimationFrame(tick)
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelAnimationFrame(request)
      request = last = 0
    } else invalidate()
  })
  onMotion(invalidate)
  return invalidate
}
