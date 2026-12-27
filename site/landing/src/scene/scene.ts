import { trainStrip } from './train'
import { coach, deck, passage, portals, portraitShift, type Season } from './rail'
import { createRain } from './rain'
import { bake, noiseTable, program, seeded, texture } from './gpu'
import surfaceShader from './weather.frag?raw'
import blurShader from './city.frag?raw'
import skyShader from './orrery.frag?raw'
import dotsVert from './particles.vert?raw'
import dotsFrag from './particles.frag?raw'

function particles(gl: WebGL2RenderingContext) {
  const vertices: number[] = []
  const random = seeded(0x12348)
  const normal = () => (random() + random() + random() + random() + random() + random() - 3) * 1.41
  for (let i = 0; i < 2350; i++) {
    vertices.push(random(), random(), random() ** 6, -0.001 - random())
  }
  for (let i = 0; i < 11700; i++) {
    const spread = 0.008 + random() ** 3 * 0.157
    vertices.push(1.984 + normal() * spread, Math.PI * 2 * random(), normal() * spread * 0.45, random() ** 7)
  }
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0)
  gl.bindVertexArray(null)
  return { vao, count: vertices.length / 4 }
}

export interface Frame {
  portrait?: boolean
  time: number
  transit: number
  tilt: number
  opening: number
  angle: number
  rotation: number
  x: number
  y: number
  r: number
  eyeX: number
  eyeY: number
  travel: number
  hide: number
  density: number
  palette: number
  rain: number
  beacon: number
}
export function initialFrame(): Frame {
  return {
    time: 0,
    transit: 0,
    tilt: 0.434,
    opening: 0.225,
    angle: 3.78,
    rotation: -0.6,
    x: 0.696,
    y: 0.52,
    r: 0.225,
    eyeX: 0,
    eyeY: 0,
    travel: 0,
    hide: 0,
    density: 1,
    palette: 0,
    rain: 1,
    beacon: 1,
  }
}

export async function createScene(canvas: HTMLCanvasElement, cityUrl = '/sky/city.webp') {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    stencil: false,
    depth: false,
    powerPreference: 'high-performance',
  })
  if (!gl) throw new Error('WebGL2 unavailable')
  const city = new Image()
  city.src = cityUrl
  const sky = program(gl, skyShader)
  const dots = program(gl, dotsFrag, dotsVert)
  const points = particles(gl)
  noiseTable(gl, 0)
  await city.decode()
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
  const backdrop = (source: HTMLImageElement) => {
    const image = texture(gl, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
    gl.generateMipmap(gl.TEXTURE_2D)
    return [image, bake(gl, 3, blurShader, 1536, 864)]
  }
  bake(gl, 2, surfaceShader, 2048, 1024)
  let current = backdrop(city)
  let serial = 0
  const changeCity = async (url: string) => {
    const request = ++serial
    const picture = new Image()
    picture.src = url
    await picture.decode()
    if (request !== serial || gl.isContextLost()) return false
    const previous = current
    current = backdrop(picture)
    previous.forEach((t) => gl.deleteTexture(t))
    return true
  }
  texture(gl, 6)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, trainStrip())
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  gl.generateMipmap(gl.TEXTURE_2D)
  sky.use()
  sky.sampler('uCoaches', 6)
  sky.sampler('uTraces', 5)
  sky.vec4('uDeck', deck.x, deck.y, deck.slope, deck.bend)
  sky.vec4('uCrossing', portals.west, portals.east, coach.width, coach.height)
  sky.sampler('uLattice', 0)
  sky.sampler('uCity', 1)
  sky.sampler('uTerrain', 2)
  sky.sampler('uBlur', 3)

  const rain = createRain(gl)
  function draw(f: Frame) {
    const width = canvas.width,
      height = canvas.height
    gl!.viewport(0, 0, width, height)
    const wet = (1 - f.travel) * f.rain
    if (wet > 0.01) rain.begin(width, height, f.density, f.time, wet)
    function uniforms(p: typeof sky) {
      p.use()
      p.vec2('uRes', width, height)
      p.vec2('uEye', f.eyeX, f.eyeY)
      p.vec1('uLift', f.portrait ? portraitShift : 0)
      p.vec3('uBall', width * f.x, height * f.y, height * f.r)
      p.vec4('uPath', f.tilt, f.opening, 0.095, f.angle)
      p.vec4('uClock', f.rotation, f.time, f.travel, f.hide)
    }
    uniforms(sky)
    sky.vec1('uGlass', wet)
    sky.vec2('uStyle', f.palette, f.beacon)
    const season: Season = f.palette === 4 || f.palette === 2 ? 'dawn' : f.palette ? 'twilight' : 'night'
    const trip = passage(f.transit, season)
    sky.vec4('uRail', trip.x, trip.sign, trip.visible ? trip.strength : 0, trip.lamp)
    gl!.drawArrays(gl!.TRIANGLES, 0, 3)
    uniforms(dots)
    dots.vec1('uDensity', f.density)
    gl!.enable(gl!.BLEND)
    gl!.blendFunc(gl!.SRC_ALPHA, gl!.ONE)
    gl!.bindVertexArray(points.vao)
    gl!.drawArrays(gl!.POINTS, 0, points.count)
    gl!.bindVertexArray(null)
    gl!.disable(gl!.BLEND)
    if (wet > 0.01) rain.finish(wet, width * f.x, height * f.y, height * f.r)
  }
  return { draw, gl, pane: rain.pane, changeCity }
}
