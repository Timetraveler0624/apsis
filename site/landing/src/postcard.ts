import { $, t, en } from './ui'
import { exposure } from './scene/exposure'
import { wrap } from './lettering'
import type { Light } from './story'

export interface PostcardData {
  light: Light
  lightLabel: string
  message: string
  signature: string
}
function load(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}
function stamp(g: CanvasRenderingContext2D) {
  g.save()
  g.translate(2186, 199)
  g.rotate(-0.345)
  g.strokeStyle = 'rgba(249,239,216,.65)'
  g.lineWidth = 2.25
  g.beginPath()
  g.ellipse(0, 0, 92, 92, 0, 0, Math.PI * 2)
  g.stroke()
  g.beginPath()
  g.setLineDash([1.7, 9])
  g.lineWidth = 4
  g.ellipse(0, 0, 79, 79, 0, 0, Math.PI * 2)
  g.stroke()
  g.setLineDash([])
  g.lineWidth = 3
  g.beginPath()
  g.ellipse(0, 0, 35, 35, 0, 0, Math.PI * 2)
  g.stroke()
  g.beginPath()
  g.ellipse(4, 0, 64, 14, -0.22, -0.99, 4.07)
  g.stroke()
  g.fillStyle = '#eedcb8'
  g.beginPath()
  g.arc(-51, 18, 6.1, 0, Math.PI * 2)
  g.fill()
  g.restore()
}
function paint(canvas: HTMLCanvasElement, img: HTMLImageElement, data: PostcardData) {
  const g = canvas.getContext('2d', { alpha: false })!
  g.save()
  g.drawImage(img, 0, 0, 2400, 1500)
  const shade = g.createLinearGradient(0, 750, 1430, 540)
  shade.addColorStop(0, 'rgba(8,18,32,.71)')
  shade.addColorStop(0.56, 'rgba(9,19,30,.43)')
  shade.addColorStop(1, 'rgba(16,23,36,0)')
  g.fillStyle = shade
  g.fillRect(0, 0, 2400, 1500)
  stamp(g)
  const face = 'Manrope,"Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif'
  g.fillStyle = '#f2e5cd'
  g.font = '450 49px ' + face
  g.fillText(data.lightLabel, 148, 191)
  const length = g.measureText(data.lightLabel).width
  g.fillStyle = 'rgba(244,223,190,.77)'
  g.fillRect(182 + length, 175, 119, 4)
  g.beginPath()
  g.arc(315 + length, 176, 5.3, 0, Math.PI * 2)
  g.fill()
  let font = en() ? 78 : 82
  const width = 880
  let lines: string[]
  do {
    g.font = '395 ' + font + 'px ' + face
    lines = wrap(data.message, (s) => g.measureText(s).width, width)
    if (lines.length <= 3 || font <= 43) break
    font -= 3
  } while (true)
  const start = 686 - (lines.length - 1) * font * 0.76
  g.shadowColor = '#0006'
  g.shadowBlur = 13
  g.fillStyle = '#faf8f4'
  lines.forEach((line, i) => g.fillText(line, 148, start + i * font * 1.54))
  g.shadowBlur = 0
  g.font = '400 48px ' + face
  g.fillStyle = '#e1d9c9'
  if (data.signature) g.fillText('—   ' + data.signature, 150, start + lines.length * font * 1.54 + 22)
  g.fillStyle = '#ffffffd9'
  g.font = '485 57px ' + face
  g.fillText('Apsis', 148, 1363)
  g.font = '400 38px ' + face
  g.fillText('·   星 回', 308, 1360)
  g.restore()
}

export function proof(getData: () => PostcardData, change: (s: string) => void) {
  const preview = $<HTMLCanvasElement>('#print')
  const canvas = document.createElement('canvas')
  canvas.width = 2400
  canvas.height = 1500
  const small = $<HTMLImageElement>('#proof-background')
  const input = $<HTMLInputElement>('#custom')
  const edit = $('#edit')
  const freeze = $<HTMLButtonElement>('#freeze')
  const write = $('#write')
  const save = $<HTMLButtonElement>('#save')
  const label = $('#print-status')
  let movingPrint: ReturnType<typeof exposure> | undefined
  let source: Promise<HTMLImageElement> | undefined
  let key = ''
  let current = 0
  let visible = false
  let objectURL = ''
  let frame = 0
  let printed: PostcardData | undefined

  async function render() {
    const data = getData()
    const version = ++current
    if (!small.src.endsWith('/' + data.light + '-small.webp'))
      small.src = '/sky/' + data.light + '-small.webp'
    if (
      printed &&
      printed.light === data.light &&
      printed.lightLabel === data.lightLabel &&
      printed.signature === data.signature &&
      printed.message === data.message
    ) {
      preview.style.opacity = '1'
      return true
    }
    if (!source || key !== data.light) {
      key = data.light
      source = load('/sky/' + key + '.webp')
      preview.style.opacity = '0'
    }
    try {
      const [img] = await Promise.all([source, document.fonts.ready])
      if (version !== current) return false
      paint(canvas, img, data)
      movingPrint ??= exposure(canvas, preview)
      movingPrint.printed(data.light)
      printed = data
      freeze.disabled = false
      preview.style.opacity = '1'
      return true
    } catch {
      if (version === current) {
        source = undefined
        label.textContent = t('图像加载失败，点保存重试。', 'Couldn’t load this image. Save to retry.')
      }
      return false
    }
  }
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (entry.isIntersecting) {
        visible = true
        void render()
        observer.disconnect()
      }
    },
    { rootMargin: '250px 0px' },
  )
  observer.observe(preview)
  function update() {
    const data = getData()
    if (data.signature && (edit.hidden || document.activeElement !== input)) input.value = data.message
    const filename = 'Apsis-' + data.light + '.png'
    $('#filename').textContent = filename
    label.textContent = ''
    preview.setAttribute('aria-label', t('明信片，', 'Postcard, ') + data.message)
    if (visible) {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => void render())
    }
  }
  freeze.addEventListener('click', () => {
    const hold = freeze.getAttribute('aria-pressed') !== 'true'
    freeze.setAttribute('aria-pressed', String(hold))
    $('use', freeze).setAttribute('href', hold ? '#play' : '#pause')
    movingPrint?.hold(hold)
  })
  write.addEventListener('click', () => {
    edit.hidden = !edit.hidden
    write.setAttribute('aria-expanded', String(!edit.hidden))
    if (!edit.hidden) {
      if (!input.value) input.value = getData().message
      input.focus({ preventScroll: true })
      input.select()
    }
  })
  function finish() {
    edit.hidden = true
    write.setAttribute('aria-expanded', 'false')
    write.focus({ preventScroll: true })
  }
  $('#finish').addEventListener('click', finish)
  $('#restore').addEventListener('click', () => {
    input.value = ''
    change('')
    finish()
  })
  input.addEventListener('input', () => change(input.value.trim()))
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Enter' || e.key === 'Escape') {
      // Moving focus back to the launch button must not activate it again.
      e.preventDefault()
      finish()
    }
  })
  save.addEventListener('click', async () => {
    save.disabled = true
    cancelAnimationFrame(frame)
    try {
      if (!(await render())) return
      const lightAtSave = printed!.light
      const frameAtSave = movingPrint!.capture()
      const blob = await new Promise<Blob | null>((resolve) => frameAtSave.toBlob(resolve, 'image/png'))
      if (!blob) throw Error('PNG encoding failed')
      if (objectURL) URL.revokeObjectURL(objectURL)
      objectURL = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.download = 'Apsis-' + lightAtSave + '.png'
      a.href = objectURL
      if (/MicroMessenger|aweme|XiaoHongShu|Redbook|BytedanceWebview/i.test(navigator.userAgent)) {
        const sheet = $<HTMLDialogElement>('#save-sheet')
        $<HTMLImageElement>('img', sheet).src = objectURL
        if (sheet.showModal) sheet.showModal()
        else location.href = objectURL
      } else {
        document.body.append(a)
        a.click()
        a.remove()
      }
    } catch {
      label.textContent = t('保存失败，请重试。', 'Couldn’t save the file. Please try again.')
    } finally {
      save.disabled = false
    }
  })
  const saveSheet = $<HTMLDialogElement>('#save-sheet')
  saveSheet.addEventListener('click', (event) => {
    if (event.target === saveSheet || (event.target as HTMLElement).closest('button')) saveSheet.close()
  })
  return {
    update,
    reset: () => {
      input.value = ''
      edit.hidden = true
      write.setAttribute('aria-expanded', 'false')
    },
  }
}
