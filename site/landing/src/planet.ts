/** All four maps are rendered from scripts/sphere.frag. Illumination is
 * applied in camera space, so a drag also moves the terminator. */
export function surface(index: number, ready: () => void) {
  const image = new Image()
  image.onload = ready
  image.src = '/sky/body-' + (index + 1) + '.webp'
  return image
}

export function paintPlanet(
  c: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  r: number,
  theta: number,
  phase: number,
  sun: boolean,
  accent: string,
) {
  c.save()
  c.translate(x, y)
  if (image.complete && image.naturalWidth) c.drawImage(image, -r, -r, 2 * r, 2 * r)
  else {
    c.beginPath()
    c.arc(0, 0, r, 0, Math.PI * 2)
    c.fillStyle = accent
    c.fill()
  }
  if (sun) {
    c.restore()
    return
  }
  // Rotate the light, not the albedo. The terminator of a distant light
  // projects to an elliptical arc. A bundle of arcs softens twilight.
  const pi = Math.PI
  c.rotate(theta)
  const fade = c.createLinearGradient(-r, 0, r, 0)
  fade.addColorStop(0, '#09192d99')
  fade.addColorStop(0.62, '#293a4722')
  fade.addColorStop(1, '#f5ddb722')
  c.beginPath()
  c.arc(0, 0, r * 0.996, 0, pi * 2)
  c.fillStyle = fade
  c.fill()
  c.fillStyle = '#06102132'
  for (let j = 0; j < 6; j++) {
    const cut = Math.max(-0.93, Math.min(0.85, -phase * 0.81 + (j - 2.5) * 0.068))
    c.beginPath()
    c.arc(0, 0, r * 0.994, pi / 2, (3 * pi) / 2)
    c.ellipse(0, 0, r * 0.994 * Math.abs(cut), r * 0.994, 0, -pi / 2, pi / 2, cut < 0)
    c.fill()
  }
  const rim = c.createRadialGradient(0, 0, 0.8 * r, 0, 0, r)
  rim.addColorStop(0, accent + '00')
  rim.addColorStop(0.84, accent + '22')
  rim.addColorStop(0.96, accent + '70')
  rim.addColorStop(1, accent + '00')
  c.fillStyle = rim
  c.beginPath()
  c.arc(0, 0, r, 0, pi * 2)
  c.fill()
  c.restore()
}
