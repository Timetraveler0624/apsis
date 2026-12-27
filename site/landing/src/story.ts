import { $, $$, animateChange, clamp, compact, localized, reduced, remember, t } from './ui'
import { proof, type PostcardData } from './postcard'
import { stopped } from './motion'

export type Light = 'night' | 'twilight' | 'dawn'
export function lightName(choice: Light) {
  return {
    dawn: t('清晨', 'Dawn'),
    twilight: t('黄昏', 'Dusk'),
    night: t('雨夜', 'Rainy night'),
  }[choice]
}
function lines(choice: Light) {
  return {
    dawn: [
      t('第一班车开过，把雾分成了两半。', 'The first train cut the fog in two.'),
      t('你醒来之前，天已经亮了一小会儿。', 'Morning got here a little before you woke.'),
    ],
    twilight: [
      t('落日还剩一小片，刚好够做邮票。', 'Just enough sunset left for a postage stamp.'),
      t('桥上最后一束光，也在等车。', 'The last light on the bridge is waiting for the train, too.'),
    ],
    night: [
      t('雨停之前，整座城都在玻璃上。', 'Until the rain stops, the whole city fits on the glass.'),
      t('这边的雨下了三天，你那边呢？', 'Three days of rain here. How is it where you are?'),
    ],
  }[choice]
}
/** Preserve the rhythm of short Chinese captions when a narrow phone
 * breaks them into two lines. Keep the punctuation with its clause. */
function caption(node: HTMLElement, text: string) {
  if (!text.includes('，')) {
    node.textContent = text
    return
  }
  const segments = text.match(/[^，]+，?/gu) ?? [text]
  node.replaceChildren(
    ...segments.map((value) => {
      const span = document.createElement('span')
      span.className = 'clause'
      span.textContent = value
      return span
    }),
  )
}
function isLight(value: string | null | undefined): value is Light {
  return value === 'dawn' || value === 'night' || value === 'twilight'
}
function glaze() {
  if (compact.matches) return
  for (const item of $$('[data-sheen],.sky-choice')) {
    const face = item.querySelector<HTMLElement>('.print') ?? item
    let rect: DOMRect
    item.addEventListener('pointerenter', () => {
      rect = item.getBoundingClientRect()
      item.classList.add('near')
    })
    item.addEventListener('pointermove', (event) => {
      if (!rect || stopped() || reduced.matches) return
      const x = clamp((event.clientX - rect.x) / rect.width)
      const y = clamp((event.clientY - rect.y) / rect.height)
      const amount = face === item ? 3 : 10
      face.style.setProperty('--tx', (0.5 - y) * amount + 'deg')
      face.style.setProperty('--ty', (x - 0.5) * amount + 'deg')
      face.style.setProperty('--hl', x * 127 - 13 + '%')
      face.style.setProperty('--hy', y * 100 + '%')
    })
    item.addEventListener('pointerleave', () => {
      item.classList.remove('near')
      face.style.setProperty('--tx', '0deg')
      face.style.setProperty('--ty', '0deg')
    })
  }
}

function index() {
  const chapters = $$<HTMLAnchorElement>('[data-chapter]')
  const sections = $$('.chapter')
  const hero = $('#home')
  const trail = $('#chapters')
  const body = document.body
  let requested = false
  let current = -1
  const refresh = () => {
    requested = false
    const y = innerHeight * 0.5
    const away = hero.getBoundingClientRect().bottom < innerHeight * 0.75
    body.classList.toggle('beyond', away)
    const active = sections.findIndex((item) => {
      const rect = item.getBoundingClientRect()
      return rect.top <= y && rect.bottom >= y
    })
    if (active === current) return
    current = active
    trail.classList.toggle('shown', active >= 0)
    chapters.forEach((item, i) => {
      if (i === current) item.setAttribute('aria-current', 'location')
      else item.removeAttribute('aria-current')
      item.tabIndex = current < 0 ? -1 : 0
    })
  }
  const onScroll = () => {
    if (requested) return
    requested = true
    requestAnimationFrame(refresh)
  }
  addEventListener('scroll', onScroll, { passive: true })
  addEventListener('resize', onScroll, { passive: true })
  refresh()
}

export function story() {
  const initial = remember('light')
  let selected: Light | null = isLight(initial) ? initial : null
  let local = !!selected
  let writer = 0
  let custom = ''
  const choices = $$<HTMLButtonElement>('[data-light]')
  const answers = $$<HTMLButtonElement>('[data-writer]')
  const forget = $('#forget')
  const status = $('#memory-log')
  const attachment = $<HTMLImageElement>('#attachment')
  let loungeReady = false

  function postcard(): PostcardData {
    const light = selected ?? 'night'
    const signature = writer === 0 ? t('林间', 'Lin') : t('潮生', 'Tide')
    return {
      light,
      lightLabel: lightName(light),
      message: custom || lines(light)[writer],
      signature: custom ? '' : signature,
    }
  }
  let updateMap: (() => void) | undefined
  const image = proof(postcard, (value) => {
    custom = value
    for (const [i, b] of answers.entries()) b.setAttribute('aria-pressed', String(i === writer && !custom))
    image.update()
    updateMap?.()
  })
  function refresh() {
    const { light, lightLabel } = postcard()
    for (const button of choices)
      button.setAttribute('aria-pressed', String(button.dataset.light === selected))
    forget.hidden = !selected
    $('#revisit').hidden = !selected
    if (document.body.dataset.sky !== light) {
      const suffix = light === 'night' ? '' : '-' + light
      document.body.dataset.sky = light
      $<HTMLSourceElement>('#window source').srcset = '/sky/pocket' + suffix + '.webp'
      $<HTMLImageElement>('#poster').src = '/sky/still' + suffix + '.webp'
      $<HTMLImageElement>('#return-city').src = '/sky/return' + suffix + '.webp'
      document.dispatchEvent(new Event('sky-change'))
    }
    status.textContent = !selected
      ? t('下次打开，窗外还是你选的天色。', 'This device will remember your view next time.')
      : local
        ? t('已记住 · ' + lightLabel, 'Saved · ' + lightLabel)
        : t('仅本次 · ' + lightLabel, 'This visit · ' + lightLabel)
    const prompt = {
      dawn: t('想做一张清晨的明信片，你们会写哪一句？', 'A postcard at dawn. What would you write?'),
      twilight: t('想做一张黄昏的明信片，写点什么好？', 'What would you write on this dusk postcard?'),
      night: t('想做一张雨夜的明信片，你们会怎么写？', 'What would you write on this rainy-night postcard?'),
    }[light]
    caption($('#brief'), prompt)
    if (loungeReady) attachment.src = '/sky/' + light + '-small.webp'
    attachment.alt = lightLabel
    for (const [i, b] of answers.entries()) {
      b.setAttribute('aria-pressed', String(writer === i && !custom))
      caption($('.line', b), lines(light)[i])
    }
    image.update()
    updateMap?.()
  }
  for (const b of choices)
    b.addEventListener('click', () => {
      const light = b.dataset.light
      if (!isLight(light)) return
      selected = light
      local = remember('light', light) === light
      refresh()
      animateChange(status)
    })
  forget.addEventListener('click', () => {
    const button = choices.find((b) => b.dataset.light === selected)
    selected = null
    remember('light', null)
    refresh()
    animateChange(status)
    button?.focus({ preventScroll: true })
  })
  for (const [i, button] of answers.entries())
    button.addEventListener('click', () => {
      writer = i
      custom = ''
      image.reset()
      refresh()
    })
  localized(refresh)
  glaze()
  index()
  // The browser's native lazy loading reaches well past the first screen.
  // Wait until the first prints are actually approaching the viewport.
  const prints = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return
      prints.disconnect()
      void import('./scene/keepsakes').then(({ keepsakes }) => keepsakes())
      for (const img of $$<HTMLImageElement>('.print img[data-src]')) {
        img.src = img.dataset.src!
        delete img.dataset.src
      }
    },
    { rootMargin: '164px 0px' },
  )
  prints.observe($('.skies'))
  const lounge = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return
      lounge.disconnect()
      loungeReady = true
      attachment.src = '/sky/' + postcard().light + '-small.webp'
      void import('./scene/voices').then(({ voices }) => voices())
    },
    { rootMargin: '190px 0px' },
  )
  lounge.observe($('#voices'))
  const atlas = $('#atlas')
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries[0].isIntersecting) return
      observer.disconnect()
      void import('./atlas').then((mod) => {
        updateMap = mod.createAtlas(postcard)
      })
    },
    { rootMargin: '550px 0px' },
  )
  observer.observe(atlas)
}
