import { $, $$, icon, t, localized } from './ui'
import {
  systems,
  detectSystem,
  installer,
  isPlatform,
  platforms,
  RELEASES,
  type AgentInfo,
  type Detection,
  type Platform,
} from './release'

interface ClientHints {
  platform: string
  getHighEntropyValues?: (keys: string[]) => Promise<{ architecture?: string }>
}
const hints = (navigator as Navigator & { userAgentData?: ClientHints }).userAgentData
function agent(): AgentInfo {
  return {
    ua: navigator.userAgent,
    platform: hints?.platform || navigator.platform,
    touch: navigator.maxTouchPoints,
  }
}

async function refineMac(info: AgentInfo): Promise<Detection> {
  try {
    const values = await hints?.getHighEntropyValues?.(['architecture'])
    const found = detectSystem({ ...info, arch: values?.architecture })
    if (found !== 'mac') return found
  } catch {
    /* Safari and some embedded browsers withhold CPU details. */
  }
  try {
    // Used only on ambiguous Macs, never persisted or transmitted.
    const gl = document.createElement('canvas').getContext('webgl')
    const ext = gl?.getExtension('WEBGL_debug_renderer_info')
    const renderer = gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : ''
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return detectSystem({ ...info, renderer })
  } catch {
    return 'mac'
  }
}
function description(p: Platform) {
  const s = systems[p]
  return s.name + ' ' + s.build
}

export function downloads() {
  const main = $<HTMLAnchorElement>('#primary')
  const more = $<HTMLButtonElement>('#more')
  const sheet = $<HTMLDialogElement>('#picker')
  const roots = $$('[data-picker]')
  const initial = agent()
  let detected = detectSystem(initial)
  let selected: Platform | null = isPlatform(detected) ? detected : null
  let explicit = false
  let previous: HTMLElement | null = null

  function open() {
    if (!sheet.showModal) {
      location.hash = 'download'
      return
    }
    previous = document.activeElement as HTMLElement
    sheet.showModal()
    document.documentElement.classList.add('modal-open')
    $<HTMLButtonElement>(selected ? '[data-platform="' + selected + '"]' : '[data-platform]', sheet).focus({
      preventScroll: true,
    })
  }
  sheet.addEventListener('close', () => {
    document.documentElement.classList.remove('modal-open')
    previous?.focus({ preventScroll: true })
  })
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) sheet.close()
  })
  $('#close').addEventListener('click', () => sheet.close())
  more.addEventListener('click', open)
  main.addEventListener('click', (event) => {
    if (!selected || detected === 'mobile') {
      event.preventDefault()
      open()
    }
  })
  function hero() {
    let label = t('获取桌面版', 'Get desktop app')
    let glyph = 'get'
    const direct = selected && detected !== 'mobile'
    const chip = $('#chip')
    chip.hidden = $('#chip-divider').hidden = !(direct && (selected === 'arm' || selected === 'intel'))
    chip.textContent = selected ? systems[selected].build : ''
    if (selected && direct) {
      const s = systems[selected]
      label = t('下载 ' + s.name + ' 版', 'Download for ' + s.name)
      glyph = s.icon
    } else if (detected === 'mac') {
      glyph = 'apple'
      label = t('选择 Mac 版本', 'Choose a Mac build')
    }
    main.href = direct && selected ? installer(selected).url : '#download'
    if (direct) {
      main.setAttribute('target', '_blank')
      main.rel = 'noopener noreferrer'
      main.title = t('国内镜像', 'China mirror') + ' · ' + installer(selected!).filename
      main.removeAttribute('aria-haspopup')
    } else {
      main.removeAttribute('target')
      main.removeAttribute('title')
      main.setAttribute('aria-haspopup', 'dialog')
    }
    main.setAttribute('aria-label', label + (!chip.hidden ? ' · ' + chip.textContent : ''))
    main.innerHTML = icon(glyph) + '<span>' + label + '</span>'
    more.hidden = !direct
    main.parentElement!.classList.toggle('one', !direct)
    $('#source').textContent = direct ? t('国内镜像', 'China mirror') : t('开源', 'Open source')
  }

  function contents() {
    for (const root of roots) {
      const buttons = platforms
        .map((p) => {
          const os = systems[p]
          const hint = detected === p ? ' · ' + t('当前系统', 'Detected') : ''
          return (
            '<button type="button" class="platform" data-platform="' +
            p +
            '" aria-label="' +
            description(p) +
            hint +
            '">' +
            icon(os.icon) +
            '<span>' +
            os.name +
            ' <small>' +
            os.build +
            '</small></span>' +
            '<svg class="ico tick"><use href="#check"/></svg></button>'
          )
        })
        .join('')
      root.innerHTML =
        '<div class="os-grid" role="group" aria-label="' +
        t('选择桌面系统', 'Select your operating system') +
        '">' +
        buttons +
        '</div>' +
        '<p class="file-label" aria-live="polite"></p>' +
        '<div class="sources"><a class="mirror" target="_blank" rel="noopener noreferrer">' +
        icon('get') +
        '<span>' +
        t('国内镜像下载', 'China mirror') +
        '</span></a>' +
        '<a href="' +
        RELEASES +
        '" class="releases" target="_blank" rel="noopener noreferrer">' +
        icon('github') +
        'GitHub Releases' +
        icon('ext') +
        '</a></div>' +
        '<button class="copy-link" type="button">' +
        icon('copy') +
        '<span>' +
        t('复制下载链接', 'Copy download link') +
        '</span></button>' +
        '<input class="manual-copy" readonly hidden aria-label="' +
        t('下载链接', 'Download link') +
        '">' +
        '<p class="os-note" hidden></p>' +
        '<p class="guide-note">' +
        t(
          '不懂 API Key？看 <a href="/docs/getting-started/first-model/">2 分钟零基础上手 →</a> · 装好后不会用，直接问里面的 AI 就行',
          'New to API keys? <a href="/en/docs/getting-started/first-model/">2-minute quick start →</a> · Once set up, just ask the AI anything',
        ) +
        '</p>' +
        '<details class="mac-help" hidden><summary>' +
        t('怎么选 Mac 版本？', 'Which Mac build do I need?') +
        '</summary><p>' +
        t(
          '打开苹果菜单里的「关于本机」。看到 Apple M 系列芯片，选 Apple Silicon。看到 Intel 处理器，选 Intel。',
          'Open About This Mac from the Apple menu. For an Apple M-series chip, choose Apple Silicon. For an Intel processor, choose Intel.',
        ) +
        '</p></details>'
    }
    refresh()
  }
  function refresh() {
    hero()
    for (const root of roots) {
      for (const b of $$('[data-platform]', root))
        b.setAttribute('aria-pressed', String(b.dataset.platform === selected))
      const mirror = $<HTMLAnchorElement>('.mirror', root)
      const copy = $<HTMLButtonElement>('.copy-link', root)
      const label = $('.file-label', root)
      const note = $<HTMLParagraphElement>('.os-note', root)
      const help = $<HTMLDetailsElement>('.mac-help', root)
      if (selected === 'win') {
        note.hidden = false
        note.textContent = t(
          '未签名开源安装包，首次运行若遇 Windows 提醒，点「更多信息 → 仍要运行」。',
          'Unsigned open-source installer — if Windows prompts, choose "More info → Run anyway".',
        )
      } else if (selected === 'arm' || selected === 'intel') {
        note.hidden = false
        note.textContent = t(
          '未签名开源版本，首次打开若被拦截，右键选「打开」或在隐私设置中放行。',
          'Unsigned open-source build — Control-click and choose Open if macOS prompts.',
        )
      } else {
        note.hidden = true
        note.textContent = ''
      }
      help.hidden = !(selected === 'arm' || selected === 'intel' || (!selected && detected === 'mac'))
      if (help.hidden) help.open = false
      $('.manual-copy', root).setAttribute('hidden', '')
      copy.innerHTML = icon('copy') + '<span>' + t('复制下载链接', 'Copy download link') + '</span>'
      copy.disabled = !selected
      mirror.setAttribute('aria-disabled', String(!selected))
      if (selected) {
        const { url, filename } = installer(selected)
        mirror.href = url
        mirror.setAttribute('aria-label', t('国内镜像下载', 'China mirror') + ' · ' + description(selected))
        label.textContent = filename
      } else {
        mirror.removeAttribute('href')
        mirror.removeAttribute('aria-label')
        label.textContent =
          detected === 'mac'
            ? t('选择你的 Mac 芯片类型', 'Choose your Mac chip')
            : detected === 'mobile'
              ? t('选择电脑系统，复制链接到电脑下载', 'Choose a system and copy the link to your computer')
              : t('选择电脑系统', 'Choose your desktop OS')
      }
    }
  }
  for (const root of roots) {
    let reset = 0
    root.addEventListener('click', async (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button')
      if (!button) return
      const key = button.dataset.platform
      if (key && isPlatform(key)) {
        selected = key
        explicit = true
        refresh()
      } else if (button.matches('.copy-link') && selected) {
        const keyAtClick = selected
        const { url } = installer(selected)
        try {
          await navigator.clipboard.writeText(url)
          if (selected !== keyAtClick || !button.isConnected) return
          button.innerHTML = icon('check') + '<span>' + t('已复制', 'Copied') + '</span>'
          window.clearTimeout(reset)
          reset = window.setTimeout(() => {
            button.innerHTML = icon('copy') + '<span>' + t('复制下载链接', 'Copy download link') + '</span>'
          }, 1900)
        } catch {
          if (selected !== keyAtClick || !button.isConnected) return
          const input = $<HTMLInputElement>('.manual-copy', root)
          input.value = url
          input.hidden = false
          input.focus()
          input.select()
        }
      }
    })
  }
  localized(contents)
  if (detected === 'mac')
    refineMac(initial).then((result) => {
      detected = result
      if (!explicit && isPlatform(result)) {
        selected = result
        refresh()
      }
    })
}
