import { ATLAS_PLANET_BODY_LOCAL_R, type AtlasDrawItemBody } from './atlasCameraAndOrbits.js'
import { seededRand } from './atlasMath.js'
import type { AtlasCameraBasis } from './atlasTypes.js'

// One map shared by all sessions and themes. No network request, embedded image or per-planet texture.
const WIDTH = 1024
const HEIGHT = WIDTH / 2
// Keep the same 8,192 texels per slice while resolving coastlines on a 360px disk.
const STRIP_HEIGHT = 8192 / WIDTH

const QUAD = `vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 2. - 1.`
const BAKE_VERTEX = `#version 300 es
void main() { gl_Position = vec4(${QUAD}, 0., 1.); }`

const PLANET_VERTEX = `#version 300 es
out vec2 vLocal;
flat out mat3 vGlobe;
flat out vec3 vSun;
uniform vec2 uCenterNdc;
uniform vec2 uHalfSizeNdc;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uLightDir;
uniform vec4 uSurface;

// Transform camera normals back into the session's world-fixed geography. Keep the
// longitude and axial rotations on the four vertices, not on every pixel of the disk.
mat2 rotate(float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, s, -s, c);
}
vec3 geography(vec3 b) {
  b.xy = mat2(.913,-.408,.408,.913) * b.xy;
  b.yz = rotate(uSurface.w) * b.yz;
  b.xz = rotate(uSurface.z) * b.xz;
  return b;
}
void main() {
  vLocal = ${QUAD};
  vGlobe = mat3(geography(uCamRight), geography(uCamUp), geography(cross(uCamRight,uCamUp)));
  vSun = vGlobe * uLightDir;
  gl_Position = vec4(uCenterNdc + vLocal * uHalfSizeNdc, 0., 1.);
}`

// Offline in the atlas' own context. Packed RGBA = elevation, shelf, vapour, settlements.
// Sample a solid field on a sphere, not a tiled 2D map: the seam closes even at the poles.
// Based on the landing page's weather.frag, with fewer octaves at this map resolution.
const BAKE = `#version 300 es
precision highp float;
uniform sampler2D uNoise;
out vec4 surface;

float noise3(vec3 p) {
  vec3 cell = floor(p), f = fract(p);
  f = f*f*(3.0 - 2.0*f);
  vec2 q = cell.xy + vec2(37.,17.) * cell.z + f.xy;
  vec2 z = textureLod(uNoise, (q + .5) / 256., 0.).rg;
  return mix(z.x, z.y, f.z) * 2. - 1.;
}
float fbm(vec3 p, int octaves, float falloff) {
  const mat3 turn = mat3(.8, .0, .6, .36, .8, -.48, -.48, .6, .64);
  float sum = 0., amp = .62;
  for (int i = 0; i < octaves; i++) {
    sum += amp * noise3(p);
    amp *= falloff;
    p = turn * p * 2.03 + vec3(1.6,13.,-6.1);
  }
  return sum;
}
vec3 bend(vec3 p) {
  return vec3(fbm(p,4,.47), fbm(p+27.47,4,.49), fbm(p-17.16,4,.5));
}
void main() {
  vec2 a = (gl_FragCoord.xy / vec2(${WIDTH}., ${HEIGHT}.) - .5) * vec2(6.2831853,3.1415927);
  vec3 s = vec3(sin(a.x) * cos(a.y), sin(a.y), cos(a.x) * cos(a.y));
  vec3 domain = 2.75*s + vec3(.64,5.12,-2.4);
  vec3 w = bend(domain);
  vec3 p = domain + .49*w;
  float continent = fbm(p,7,.58);
  float rock = fbm(7.*p,5,.64);
  float ridge = abs(fbm(p*2.+.3*w,6,.54));
  float land = smoothstep(-.04,.15,continent+.13*rock);
  float height = land * (.24+.28*continent+.3*rock+.13/(.21+ridge));

  vec3 q = s * vec3(2.8,5.0,2.8) + 4.3;
  vec3 curl = bend(q*.84);
  q += .96*curl + .24*bend(q*2.+1.3*curl);
  float cloud = smoothstep(-.1,.56,fbm(q,6,.56)+fbm(q*5.,4,.64)*.32);
  cloud *= .66 + .55*fbm(s*54.5,3,.62);

  float coast = exp(-abs(continent-.07)*16.);
  float network = exp(-abs(rock-.012)*23.)*.38 + .28*exp(-ridge*38.);
  float activity = smoothstep(-.33,.32,fbm(s*9.5-6.,5,.62));
  float lights = (coast+network)*activity*smoothstep(.20,.77,noise3(s*183.)+.45*noise3(s*84.));
  surface = vec4(height, .42+.7*rock+.25*continent, cloud, 1.55*lights);
}`

const PLANET = `#version 300 es
precision highp float;
in vec2 vLocal;
flat in mat3 vGlobe;
flat in vec3 vSun;
uniform vec3 uColor;
uniform vec3 uAccent;
uniform vec3 uLightDir;
uniform vec2 uStretch;
uniform vec3 uState;   // ring, activity, opacity
uniform vec4 uSurface; // CSS diameter, inverse physical radius, longitude, axial tilt
uniform sampler2D uMap;
out vec4 fragColor;

void main() {
  vec2 p = vLocal;
  float stretch = length(uStretch);
  if (stretch > .001) {
    vec2 dir = uStretch / stretch, across = vec2(-dir.y,dir.x);
    p = dir * (dot(p,dir) / (1.+stretch)) + across * (dot(p,across) * (1.+stretch*.48));
  }
  if (dot(p,p) > 1.) discard;

  vec2 st = p / ${ATLAS_PLANET_BODY_LOCAL_R};
  float d = length(st), z = sqrt(max(0.,1.-dot(st,st)));
  float px = uSurface.y;
  vec3 L = uLightDir;
  vec3 N = vec3(st,z);
  float mu = dot(N,L);
  float day = smoothstep(-.12,.53,mu), twilight = smoothstep(-.20,.26,mu);
  float detail = smoothstep(37.,79.,uSurface.x);
  float transit = smoothstep(.42,1.,-L.z);
  float pulse = uState.y;
  vec3 edgeCol = mix(uColor,uAccent,min(1.,pulse*.62));

  // A thin blue limb on the sunward side. Activity and the two halves of the
  // tilted ring are independent of terrain, including during a tidal stretch.
  float h = max(0.,d-1.);
  float sky = exp(-h*h*6.)*(.075+pulse*.125)*(1.-smoothstep(1.47,2.3,d))*(1.-.77*transit);
  // Grazing sunlight: a narrow, cool scattering layer remains visible even on the
  // stellar disk. Replace some background light rather than adding white on white.
  float limb = exp(-h/(.010+.85*px))*transit;
  float arc = exp(-h*(15.+detail*9.))*(.065+.42*twilight)*(1.-.46*transit);
  vec3 air = mix(uColor,vec3(.17,.52,1.),.84);
  vec3 rgb = edgeCol*sky + air*arc*1.3 + vec3(.29,.61,.95)*limb;
  float opacity = .88*limb;
  vec2 rp = vec2(p.x*.92+p.y*.38,-p.x*.38+p.y*.92);
  float ring = 0.;
  if (uState.x > .3) {
    float delta = (length(vec2(rp.x,rp.y*3.1))-.68) / max(.015,.53*px);
    ring = exp(-delta*delta)*.64;
    if (rp.y > 0.) {
      rgb += mix(uColor,uAccent,.50)*ring*.75;
      opacity = max(opacity,ring*.45);
    }
  }
  if (d <= 1.+px) {
    float edge = 1.-smoothstep(1.-px*.76,1.+px*.4,d);
    vec3 rock = mix(vec3(.05,.14,.275),uColor,.58);
    float cities = 0., relief = 0., ocean = 1.;
    // Distant disks below 37 CSS pixels do not need geographic projection or texture reads.
    if (detail > 0.) {
      vec3 b = vGlobe * N;
      vec2 uv = .5 + vec2(atan(b.x,b.z)*.159154943, asin(clamp(b.y,-.99999,.99999))*.318309886);
      // Explicit LOD is continuous across the meridian. Bias down near the limb.
      float lod = max(0.,log2(${(WIDTH * .865 / (2 * Math.PI)).toFixed(2)}*px/max(z,.28)));
      vec4 g = textureLod(uMap,uv,lod);
      // Sample uphill towards the light. Longitude lines converge near the poles.
      float lat = max(length(b.xz),.23);
      vec2 slope = vec2(dot(vSun.xz,vec2(b.z,-b.x))/lat,vSun.y-b.y*mu)/lat;
      vec4 side = textureLod(uMap,uv+slope*(1.65*exp2(lod))/vec2(${WIDTH}.,${HEIGHT}.),lod);
      float land = smoothstep(.075,.32,g.r);
      float ice = smoothstep(.405,.512,abs(uv.y-.5)+.095*g.g);
      relief = dot(g.rgb-side.rgb,vec3(.7,.22,1.2))*detail;
      vec3 cloud = mix(uColor,vec3(.96,.984,1.),.76);
      vec3 sea = mix(vec3(.018,.19,.44),uColor*vec3(.16,.39,.57),.23)*(.46+g.g*1.07);
      vec3 continent = mix(uColor*vec3(.16,.25,.31),cloud,g.r*.68);
      vec3 terrain = mix(mix(sea,continent,land),cloud,clamp(1.34*g.b+.85*ice,0.,1.));
      rock = mix(rock,terrain+relief*.30,detail);
      ocean -= .93*land*detail;
      cities = detail*g.a*(1.-.99*day)*(1.-.49*g.b)*3.15;
    }
    float shadow = .72+.28*smoothstep(-.035,.045,mu+relief*.64);
    vec3 night = vec3(.009,.027,.065)+uColor*mix(.135,.016,detail);
    vec3 shaded = night + rock*mix(.11,.98,day*shadow)*mix(vec3(.33,.67,1.09),vec3(1.13,1.08,1.),day);
    shaded *= 1.-.31*transit;
    float glitter = pow(max(0.,reflect(-L,N).z),21.)*smoothstep(.0,.19,mu);
    shaded += ocean*glitter*mix(uColor,vec3(.91,.96,1.),.68)*(.23+.31*detail);
    shaded += mix(vec3(1.,.54,.20),vec3(1.,.88,.67),min(1.,cities*.37))*cities;
    float fres = pow(1.-z,2.8);
    shaded += uColor*pow(1.-z,1.85)*(.04+day*.32)+air*fres*(.32+.61*twilight);
    float edgeGlow = exp(-abs(1.-d)/(.005+.62*px));
    shaded += mix(air,vec3(.89,.97,1.),.54*day+.68*transit)*edgeGlow*(.26+.78*twilight+.93*transit);
    shaded += edgeCol*pulse*(.034*(1.-.86*transit)+.21*fres);
    vec3 excess = max(shaded-vec3(.7),vec3(0.));
    shaded = min(shaded,vec3(.7))+.30*(1.-exp(-excess*3.3333));
    rgb = mix(rgb,shaded,edge);
    opacity = mix(opacity,1.,edge);
  }
  if (rp.y <= 0.) {
    rgb += mix(uColor,uAccent,.55)*ring*.97;
    opacity = max(opacity,ring*.55);
  }
  fragColor = vec4(rgb,opacity)*uState.z;
}`

/** Two neighbouring slices of the landing page's deterministic noise field per texel. */
function noiseField(): Uint8Array {
  const field = new Uint8Array(256 * 256 * 2)
  const random = seededRand(0x41505349)
  for (let i = 0; i < field.length; i += 2) {
    field[i] = random() * 256
    // Step over the GBA channels of the original RGBA lattice.
    random()
    random()
    random()
  }
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      field[(x + y * 256) * 2 + 1] = field[(((x + 37) & 255) + ((y + 17) & 255) * 256) * 2]!
    }
  }
  return field
}

type Gl = WebGL2RenderingContext
type Draw = (item: AtlasDrawItemBody, halfW: number, halfH: number, dpr: number) => void

export interface AtlasPlanetSurface {
  readonly ready: {
    readonly program: WebGLProgram
    readonly map: WebGLTexture
    setView(camera: AtlasCameraBasis): void
    readonly draw: Draw
  } | null
  resume(): void
  dispose(): void
}

/** Submit both shaders without forcing a synchronous driver compile via COMPILE_STATUS. */
function submit(gl: Gl, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram()
  if (!program) throw new Error('Atlas surface program unavailable')
  try {
    for (const type of [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER]) {
      const shader = gl.createShader(type)
      if (!shader) throw new Error('Atlas surface shader unavailable')
      gl.shaderSource(shader, type === gl.VERTEX_SHADER ? vertex : fragment)
      gl.compileShader(shader)
      gl.attachShader(program, shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    return program
  } catch (err) {
    gl.deleteProgram(program)
    throw err
  }
}

function planetDraw(gl: Gl, program: WebGLProgram): Draw {
  const at = (name: string) => gl.getUniformLocation(program, name)
  const center = at('uCenterNdc')
  const half = at('uHalfSizeNdc')
  const surface = at('uSurface')
  const state = at('uState')
  const stretch = at('uStretch')
  const color = at('uColor')
  const accent = at('uAccent')
  const light = at('uLightDir')
  return (item, halfW, halfH, dpr) => {
    const diameter = item.pxR * (2 * ATLAS_PLANET_BODY_LOCAL_R)
    const seed = item.surfaceSeed ?? 0
    gl.uniform2f(center, item.ndcX, item.ndcY)
    gl.uniform2f(half, halfW, halfH)
    gl.uniform4f(
      surface,
      diameter,
      2 / Math.max(1, diameter * dpr),
      (seed & 65535) * (2 * Math.PI / 65536),
      (seed >>> 16) * (1.32 / 65536) - 0.66,
    )
    gl.uniform3fv(color, item.col)
    gl.uniform3fv(accent, item.accent)
    gl.uniform3fv(light, item.lightDir)
    gl.uniform3f(state, item.flags, item.pulse, item.alpha)
    gl.uniform2f(stretch, item.stretch?.[0] ?? 0, item.stretch?.[1] ?? 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }
}

/**
 * Start only after the first normal draw. Keep the original analytic planets until the whole
 * mip chain is usable, including if this optional pass fails. Each step runs outside the
 * regular draw, owns no global resources and returns the canvas to the default framebuffer.
 */
export function prepareAtlasPlanetSurface(
  gl: Gl,
  onReady?: () => void,
  canBake: () => boolean = () => true,
): AtlasPlanetSurface {
  let program: WebGLProgram | null = null
  let baker: WebGLProgram | null = null
  let map: WebGLTexture | null = null
  let noise: WebGLTexture | null = null
  let fbo: WebGLFramebuffer | null = null
  let ready: AtlasPlanetSurface['ready'] = null
  let pending: number | null = null
  let deferred: (() => void) | null = null
  let disposed = false
  let row = 0
  let polls = 0

  function freeScratch(): void {
    if (fbo) gl.deleteFramebuffer(fbo)
    if (noise) gl.deleteTexture(noise)
    if (baker) gl.deleteProgram(baker)
    fbo = null
    noise = null
    baker = null
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    if (pending !== null) cancelAnimationFrame(pending)
    deferred = null
    ready = null
    freeScratch()
    if (map) gl.deleteTexture(map)
    if (program) gl.deleteProgram(program)
    map = null
    program = null
  }

  function schedule(step: () => void): void {
    pending = requestAnimationFrame(() => {
      pending = null
      if (disposed || gl.isContextLost()) return
      // Do not keep the atlas awake behind a chat, or compete with window composition.
      // The next normal draw resumes from the same strip, without polling while hidden.
      if (!canBake()) {
        deferred = step
        return
      }
      try {
        step()
      } catch {
        dispose()
      }
    })
  }

  function bakeStrip(): void {
    if (!program || !map || !baker || !noise || !fbo) return dispose()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, noise)
    gl.disable(gl.BLEND)
    gl.useProgram(baker)
    gl.viewport(0, row, WIDTH, STRIP_HEIGHT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.useProgram(null)
    row += STRIP_HEIGHT
    if (row < HEIGHT) return schedule(bakeStrip)

    gl.bindTexture(gl.TEXTURE_2D, map)
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.bindTexture(gl.TEXTURE_2D, null)
    freeScratch()
    const right = gl.getUniformLocation(program, 'uCamRight')
    const up = gl.getUniformLocation(program, 'uCamUp')
    ready = {
      program,
      map,
      setView(camera) {
        gl.uniform3fv(right, camera.camRight)
        gl.uniform3fv(up, camera.camUp)
      },
      draw: planetDraw(gl, program),
    }
    onReady?.()
  }

  function allocate(): void {
    if (
      !baker || !program ||
      !gl.getProgramParameter(baker, gl.LINK_STATUS) ||
      !gl.getProgramParameter(program, gl.LINK_STATUS)
    ) return dispose()
    noise = gl.createTexture()
    map = gl.createTexture()
    fbo = gl.createFramebuffer()
    if (!noise || !map || !fbo) return dispose()
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, noise)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, 256, 256, 0, gl.RG, gl.UNSIGNED_BYTE, noiseField())
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.bindTexture(gl.TEXTURE_2D, map)
    gl.texStorage2D(gl.TEXTURE_2D, 1 + Math.log2(WIDTH), gl.RGBA8, WIDTH, HEIGHT)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, map, 0)
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    if (!complete) return dispose()
    schedule(bakeStrip)
  }

  if (typeof requestAnimationFrame === 'function' && typeof gl.texStorage2D === 'function') {
    schedule(() => {
      const parallel = gl.getExtension('KHR_parallel_shader_compile')
      baker = submit(gl, BAKE_VERTEX, BAKE)
      program = submit(gl, PLANET_VERTEX, PLANET)
      const poll = (): void => {
        if (
          parallel && baker && program &&
          (!gl.getProgramParameter(baker, parallel.COMPLETION_STATUS_KHR) ||
            !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR))
        ) {
          if (++polls >= 240) return dispose()
          return schedule(poll)
        }
        allocate()
      }
      schedule(poll)
    })
  }
  return {
    get ready() { return ready },
    resume() {
      if (!deferred || !canBake()) return
      const step = deferred
      deferred = null
      schedule(step)
    },
    dispose,
  }
}
