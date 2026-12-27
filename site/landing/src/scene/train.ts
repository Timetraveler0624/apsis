import { coach, elevation, portals, type FrameBox, type Passage } from './rail'

/** A tiny, original strip of five articulated cars. The diffuse halo is
 * baked once in the same texture as the windows, not animated with CSS.
 * Canvas and WebGL share it so that the print really catches the light. */
let consist: HTMLCanvasElement | undefined
export function trainStrip() {
  if (consist) return consist
  const train = document.createElement('canvas')
  train.width = 768
  train.height = 216
  const g = train.getContext('2d')!
  const flare = (x: number, y: number, w: number, h: number, color: string, alpha: number) => {
    g.save()
    g.translate(x, y)
    g.scale(w, h)
    g.globalAlpha = alpha
    const falloff = g.createRadialGradient(0, 0, 0, 0, 0, 1)
    falloff.addColorStop(0, color)
    falloff.addColorStop(0.135, color + 'ca')
    falloff.addColorStop(0.46, color + '50')
    falloff.addColorStop(1, color + '00')
    g.fillStyle = falloff
    g.fillRect(-1, -1, 2, 2)
    g.restore()
  }
  const paint = g.createLinearGradient(0, 95, 0, 119)
  paint.addColorStop(0, '#a6bdd2')
  paint.addColorStop(0.16, '#e4d7be')
  paint.addColorStop(0.25, '#485570')
  paint.addColorStop(0.31, '#1a2537')
  paint.addColorStop(0.69, '#192a3d')
  paint.addColorStop(0.75, '#c38159')
  paint.addColorStop(0.8, '#7b6a68')
  paint.addColorStop(1, '#111d2d')
  const panes = ['#ffdfa2', '#fff7ce', '#ffb762', '#fff8d4', '#ffd685', '#ffe4b0']
  g.fillStyle = '#0c1825'
  g.fillRect(153, 103, 456, 12)
  for (let i = 0; i < 5; i++) {
    const x = 130 + i * 102
    const rear = i === 0 ? 15 : 0
    const nose = i === 4 ? 22 : 0
    const end = x + 100
    flare(x + 53, 110, 122, 48, '#ffb469', 0.18)
    flare(x + 51, 121, 84, 7, '#ffc277', 0.37)
    g.fillStyle = paint
    g.beginPath()
    g.moveTo(x + rear + 4, 96)
    g.lineTo(end - nose - 4, 96)
    g.quadraticCurveTo(end - nose * 0.5, 96, end, 112)
    g.lineTo(end - 2, 117)
    g.lineTo(x + 2, 117)
    g.lineTo(x, 112)
    g.quadraticCurveTo(x + rear * 0.4, 96, x + rear + 4, 96)
    g.fill()
    g.fillStyle = '#142031b8'
    g.fillRect(x + 29, 94, 26, 2)
    for (let k = 0; k < 9; k++) {
      const wx = x + 5 + k * 10 + (k >= 4 ? 3 : 0)
      if (wx < x + rear + 2 || wx > end - nose - 9) continue
      const light = panes[(i * 3 + k * k + Math.floor(k / 3)) % panes.length]
      g.fillStyle = light
      g.globalAlpha = (k + i * 2) % 8 === 0 ? 0.32 : 1
      g.fillRect(wx, 102, k === 2 || k === 7 ? 5 : 8, 9)
      g.globalAlpha = 1
      if ((i * 7 + k) % 3 === 1) {
        g.fillStyle = '#865330'
        g.fillRect(wx + 3, 107, 2.8, 4)
      }
      flare(wx + 4, 106, 15, 16, '#ffac54', 0.47)
    }
  }
  g.globalCompositeOperation = 'lighter'
  for (let i = 0; i < 5; i++) flare(179 + 102 * i, 106, 67, 17, '#ffb24f', 0.45)
  g.fillStyle = '#baf1ff'
  g.fillRect(617, 102, 7, 5)
  flare(638, 110, 106, 37, '#ffc374', 0.45)
  flare(638, 110, 44, 31, '#ffde99', 0.8)
  flare(638, 110, 14, 10, '#fffbf3', 1)
  flare(675, 115, 90, 3, '#fffadc', 0.59)
  flare(634, 122, 39, 6, '#ffd196', 0.41)
  flare(131, 110, 26, 19, '#f35a34', 0.68)
  flare(130, 110, 8, 5, '#ffaf76', 1)
  consist = train
  return train
}

/** A strip follows the same slight camber as the dim bridge behind it.
 * Tangent projection loses less than a pixel on the large print. */
export function paintTrain(g: CanvasRenderingContext2D, box: FrameBox, trip: Passage, intensity = 1) {
  if (!trip.visible) return
  const { width: w, height: h, left, top } = box
  const x = trip.x
  const y = elevation(x) - 0.00465
  const slope = ((elevation(x + 0.001) - elevation(x - 0.001)) * 500 * h) / w
  const rw = coach.width * w
  const rh = coach.height * h
  g.save()
  g.globalAlpha = trip.strength * intensity
  g.beginPath()
  g.rect(left + w * portals.west, top + h * 0.49, w * (portals.east - portals.west), h * 0.17)
  g.clip()
  g.translate(left + w * x, top + h * y)
  g.transform(trip.sign, slope * trip.sign, 0, 1, 0, 0)
  g.imageSmoothingQuality = 'high'
  g.drawImage(trainStrip(), -rw / 2, -rh / 2, rw, rh)
  g.restore()
}
