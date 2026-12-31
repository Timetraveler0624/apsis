import { seededRand } from './atlasMath.js'

// Two smooth 3D fields in a single 256 KiB RGBA8 lookup. RG is the current z
// slice, BA is the next one (the same tile shifted by a coprime stride). The
// sampler interpolates xy; the shader only has to blend z. No per-frame upload.
const SIZE = 256
const DX = 37
const DY = 17

export function uploadStellarField(gl: WebGL2RenderingContext, texture: WebGLTexture): void {
  const data = new Uint8Array(SIZE * SIZE * 4)
  const random = seededRand(0x517cc1b7)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = random() * 256
    data[i + 1] = random() * 256
  }
  for (let y = 0; y < SIZE; y++) {
    const row = ((y + DY) % SIZE) * SIZE
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4
      const j = (row + ((x + DX) % SIZE)) * 4
      data[i + 2] = data[j]!
      data[i + 3] = data[j + 1]!
    }
  }
  // Unit zero is shared by the sky cube and the asynchronous planet baker.
  // Unit one stays resident until this private canvas is disposed or restored.
  gl.activeTexture(gl.TEXTURE1)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, SIZE, SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, data)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT)
  gl.activeTexture(gl.TEXTURE0)
}

export const STELLAR_FIELD_GLSL = `
uniform highp sampler2D uField;
vec2 field(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = i.xy + vec2(${DX}.0, ${DY}.0) * i.z + f.xy;
  vec4 pair = textureLod(uField, (uv + 0.5) / ${SIZE}.0, 0.0);
  return mix(pair.xy, pair.zw, f.z);
}`

// Both rendering paths work in direction space. No longitude seam, no poles,
// and no face-local seeds at the edges of the six cubemap faces.
export const GALAXY_GLSL = `
${STELLAR_FIELD_GLSL}
uniform vec3 uBgTop;
uniform vec3 uBgBot;
uniform vec3 uNebA;
uniform vec3 uNebB;
uniform vec3 uNebWarm;

vec4 stellarLayer(vec3 p, float density, float width, float halo) {
  vec3 cell = floor(p);
  vec4 h = fract(cell.xyzx * vec4(0.1031, 0.1030, 0.0973, 0.1099));
  h += dot(h, h.wzxy + 33.33);
  h = fract((h.xxyz + h.yzzw) * h.zywx);
  if (h.w >= density) return vec4(0.0);
  vec3 d = fract(p) - 0.5 - (h.xyz - 0.5) * 0.54;
  float r2 = dot(d, d) / (width * width);
  float energy = (exp(-r2) + halo * exp(-r2 * 0.15)) *
    (0.4 + 0.6 * fract(h.z * 173.73)) * (1.0 - smoothstep(0.034, 0.053, dot(d, d)));
  vec3 ice = normalize(uNebA + uNebB + 0.001);
  vec3 gold = normalize(uNebWarm + 0.001);
  vec3 tint = mix(ice, gold, smoothstep(0.48, 0.83, fract(h.x * 41.63)));
  return vec4((0.15 + tint * 1.18) * energy, energy);
}

vec4 galaxy(vec3 rd) {
  vec3 pole = normalize(vec3(-0.49, 0.86, -0.081));
  vec3 east = normalize(vec3(pole.y, -pole.x, 0.0));
  vec3 g = vec3(dot(rd, east), dot(rd, pole), dot(rd, cross(east, pole)));
  vec3 bg = mix(uBgBot, uBgTop, smoothstep(-0.76, 0.76, rd.y));
  vec3 col = bg * vec3(0.39, 0.41, 0.53);
  // Wound, narrow dust lanes absorb a broader luminous arm. Opposite
  // edges light up independently; cool and amber knots never track the grid.
  vec2 bend = field(g * 3.5 + vec3(3.7, -1.1, 8.3)) - 0.5;
  vec3 p = g * vec3(5.5, 11.0, 5.5) + vec3(bend.x, bend.y, bend.x) * 1.53;
  vec2 body = field(p + 10.7) - 0.5;
  p += vec3(body.y, body.x, body.y) * 0.93;
  vec2 f = field(p * 2.34) - 0.5;
  vec2 lace = field(p * 5.09 + f.xyx * 1.61) - 0.5;
  vec2 veil = field(p * 11.91 + lace.yxy * 1.9) - 0.5;
  vec2 grit = field(p * 26.5 + veil.xyx) - 0.5;
  vec2 n = body * 0.44 + f * 0.27 + lace * 0.16 + veil * 0.09 + grit * 0.055;
  float y = g.y + 0.13 * bend.x + n.x * 0.23 + 0.014 * lace.y;
  float arm = exp(-y * y * 32.0);
  float ridge = exp(-y * y * 119.0);
  float lane = exp(-y * y * 1100.0) * smoothstep(-0.25, 0.08, n.y + 0.4 * bend.y);
  float knots = smoothstep(-0.25, 0.44, n.y - n.x * 0.62 + 0.48 * bend.y);
  float filament = smoothstep(0.015, 0.40, n.x + n.y + 0.17 * lace.y);
  vec3 cold = mix(uNebA, uNebB, smoothstep(-0.22, 0.32, bend.x + n.x));
  vec3 hot = mix(cold, uNebWarm, smoothstep(0.08, 0.48, n.y + bend.y + y * 1.75));
  col += cold * (0.017 + arm * 0.17) * (0.27 + knots);
  col += hot * (0.12 + 0.52 * knots + 0.41 * filament) * ridge;
  col += cold * filament * arm * 0.14;
  col *= 1.0 - 0.81 * lane;
  // Narrow backlit clouds break up the boundary without filling the voids.
  float strand = exp(-abs(y + 0.036 + n.y * 0.077) * 85.0);
  col += mix(cold, hot, 0.68) * strand * (0.055 + 0.21 * knots) * (1.0 - lane);
  float cluster = ridge * (0.38 + knots) * (1.0 - lane);
  vec4 stars = stellarLayer(rd * 39.0 + 7.1, 0.143, 0.050, 0.085) * 1.24;
  stars += stellarLayer(rd * 104.0 - 5.2, 0.147 + 0.26 * cluster, 0.081, 0.015) * 0.79;
  stars += stellarLayer(rd * 186.0 + 3.6, 0.178 + 0.69 * cluster, 0.116, 0.0) * (0.42 + 0.32 * cluster);
  // Alpha records only starlight. The veil itself remains still.
  return vec4(col + stars.rgb, min(stars.a, 1.0));
}`

// The limb, active regions and short-lived granules all live in the same
// rotating frame. The corona is additive behind an opaque photosphere.
export const STELLAR_SURFACE_GLSL = `
${STELLAR_FIELD_GLSL}

vec4 evalVolumetricStar(vec2 dp, float quadR, float bodyR, vec3 baseCol, vec3 accCol,
                        float seed, float detailLod, float time, float pulse) {
  vec2 xy = dp / bodyR;
  float r = length(xy);
  float pixel = max(fwidth(r), 0.0001);
  float disk = 1.0 - smoothstep(1.0 - pixel * 0.72, 1.0 + pixel * 0.72, r);
  float mu = sqrt(max(0.0, 1.0 - dot(xy, xy)));
  vec3 dir = uCamRight * xy.x + uCamUp * xy.y;
  vec3 n = (dir - uCamFwd * mu) / max(r, 1.0);
  float tilt = (fract(seed * 0.37) - 0.5) * 1.21;
  n.yz = mat2(cos(tilt), sin(tilt), -sin(tilt), cos(tilt)) * n.yz;
  // Bound the equator/pole shear so an hours-long session cannot wind the surface into stripes.
  float phase = seed * 1.37 + 0.024 * time - 0.14 * sin(0.042 * time) * (n.y * n.y - 0.33);
  n.xz = mat2(cos(phase), sin(phase), -sin(phase), cos(phase)) * n.xz;

  vec3 hue = max(baseCol, 0.05);
  hue /= max(hue.r, max(hue.g, hue.b));
  vec3 flame = pow(hue, vec3(2.42));
  vec3 crest = mix(hue, vec3(1.0), 0.56);
  vec3 p = n * 3.23 + seed;
  vec2 flow = field(p + vec3(0.0, 0.0, time * 0.026)) - 0.5;
  vec3 eddy = n + vec3(flow.x, flow.y, flow.x - flow.y) * 0.116;
  vec3 rgb = vec3(0.0);
  if (disk > 0.0) {
    vec2 activeField = field(eddy * 6.74 + seed) - 0.5;
    vec2 curl = field(eddy * 12.38 + flow.yxy * 2.3 + time * 0.042) - 0.5;
    vec3 plume = eddy + activeField.yxy * 0.041 + curl.xyx * 0.027;
    vec2 vortex = field(plume * 23.2 + vec3(time * 0.052, seed, 0.0)) - 0.5;
    vec2 cells = field(plume * 48.2 + vortex.yxy * 1.18 + time * 0.11) - 0.5;
    vec2 grains = field(eddy * 116.0 + cells.xyx * 0.95 + vec3(0.0, time * 0.32, 0.0)) - 0.5;
    vec2 flecks = field(n * 217.4 + cells.yxy + time * 0.46) - 0.5;

    // Ease out subpixel cells on small disks and along the foreshortened limb.
    float footprint = pixel / max(mu, 0.12);
    float resolve = detailLod * (1.0 - smoothstep(0.004, 0.017, footprint));
    float grain = (0.69 * grains.x + 0.42 * grains.y + 0.44 * flecks.x + 0.30 * flecks.y);
    float granules = (smoothstep(-0.42, 0.26, grain) - 0.5) * resolve;
    float plasma = flow.y * 0.18 + activeField.x * 0.29 + curl.y * 0.21 +
                   vortex.x * 0.18 + cells.x * (0.12 + 0.08 * resolve) + granules * 0.23;
    float magnetic = activeField.y + 0.25 * curl.y + 0.09 * vortex.y;
    float arc = magnetic + 0.02 * cells.y + 0.014 * grains.x * resolve;
    float plage = smoothstep(-0.14, 0.42, flow.x + 0.47 * curl.x + 0.32 * activeField.x);
    float threads = exp(-abs(arc) * 27.0) + 0.64 * exp(-abs(arc - 0.094) * 43.0);
    float spots = smoothstep(0.45, 0.66, magnetic - 0.23 * vortex.y - 0.23 * cells.x) *
                  smoothstep(0.05, 0.38, -flow.y + activeField.x);
    float flare = (0.36 + 1.25 * threads + 0.26 * granules) * plage * smoothstep(0.0, 0.22, mu);

    // Eddington grey-atmosphere profile, I(mu)/I(1) = (2+3mu)/5.
    // Saturated troughs and a soft highlight shoulder retain the system hue.
    float light = 0.40 + 0.60 * mu;
    float heat = light * (0.92 + plasma + 0.32 * flare - 0.51 * spots);
    vec3 amber = mix(flame * flame, flame, smoothstep(0.24, 0.70, heat));
    vec3 photosphere = mix(amber, crest, smoothstep(0.59, 1.46, heat));
    rgb = photosphere * (0.43 + 0.44 * smoothstep(0.13, 0.79, heat) + 0.12 * smoothstep(0.62, 1.03, heat));
    rgb += (crest - rgb) * (0.62 * smoothstep(0.15, 1.14, flare));
  }

  float h = max(r - 1.0, 0.0);
  vec3 shell = vec3(0.0);
  if (disk < 1.0) {
    vec2 rays = field(eddy * 18.7 + h * 3.7 + time * 0.056) - 0.5;
    vec2 knots = field(eddy * 74.0 + vec3(h * 9.0, time * 0.14, h * 21.0)) - 0.5;
    float height = (1.0 + 0.99 * flow.y + 0.56 * rays.x);
    float wind = 1.0 + 0.79 * flow.x + 0.33 * rays.y + 0.32 * knots.x;
    float filaments = smoothstep(0.13, 0.52, rays.y + flow.y);
    float loop = exp(-abs(knots.y * 0.37 + rays.x - h * 5.6 + 0.24) * 14.0);
    float veil = (0.21 * exp(-h * 10.0) + 0.095 * exp(-h * 3.2)) * wind;
    float prominence = (0.23 + 0.88 * loop) * filaments * exp(-h * 17.0);
    float edge = exp(-h * 113.0 / height) * (0.79 + 0.34 * knots.y);
    shell = mix(flame, accCol, 0.12) * veil + hue * prominence + mix(hue, crest, 0.49) * edge;
    shell *= (1.0 - smoothstep(0.67, 0.98, quadR)) * (1.0 + pulse * 0.10);
  }
  return vec4(mix(shell, rgb, disk), mix(exp(-h * 36.0) * 0.40, 1.0, disk));
}`
