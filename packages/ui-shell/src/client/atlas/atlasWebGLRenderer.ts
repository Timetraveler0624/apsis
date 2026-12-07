import type { AtlasDrawItem, AtlasDustInstance } from './atlasCameraAndOrbits.js'
import { ATLAS_CHROME_RGB, TAN_HALF_FOV, formatCanvasRgba } from './atlasMath.js'
import type { AtlasCameraBasis, AtlasRgb01, AtlasSkyPalette } from './atlasTypes.js'

const MAX_DUST_INSTANCES = 2400

// Pass 1: EVE-inspired 360° spherical procedural nebula & tilted Milky Way dust lanes + pinpoint stars
const SKY_VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vNdc;
void main() {
  vNdc = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

const SKY_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 fragColor;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uAspect;
uniform float uTanHalfFov;
uniform float uTime;
uniform vec3 uBgTop;
uniform vec3 uBgBot;
uniform vec3 uNebA;
uniform vec3 uNebB;
uniform vec3 uNebWarm;

float hash31(vec3 p) {
  p = fract(p * vec3(443.897, 441.423, 437.195));
  p += dot(p, p.yzx + 19.19);
  return fract((p.x + p.y) * p.z);
}
float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash31(i + vec3(0,0,0));
  float n100 = hash31(i + vec3(1,0,0));
  float n010 = hash31(i + vec3(0,1,0));
  float n110 = hash31(i + vec3(1,1,0));
  float n001 = hash31(i + vec3(0,0,1));
  float n101 = hash31(i + vec3(1,0,1));
  float n011 = hash31(i + vec3(0,1,1));
  float n111 = hash31(i + vec3(1,1,1));
  float nx00 = mix(n000, n100, f.x);
  float nx10 = mix(n010, n110, f.x);
  float nx01 = mix(n001, n101, f.x);
  float nx11 = mix(n011, n111, f.x);
  return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
}
float fbm3(vec3 p) {
  float v = 0.0, a = 0.52;
  for (int i = 0; i < 4; i++) {
    v += a * noise3(p);
    p = p * 2.04 + vec3(13.1, 7.7, 5.3);
    a *= 0.5;
  }
  return v;
}
float starLayer(vec3 rd, float scale, float thresh) {
  vec3 p = rd * scale;
  vec3 cell = floor(p);
  vec3 f = fract(p) - 0.5;
  float h = hash31(cell);
  if (h < thresh) return 0.0;
  vec3 jitter = (vec3(hash31(cell + 11.3), hash31(cell + 27.1), hash31(cell + 41.9)) - 0.5) * 0.62;
  float d = length(f - jitter);
  float core = smoothstep(0.14, 0.0, d);
  float tw = 0.82 + 0.18 * sin(uTime * (0.9 + fract(h * 17.0) * 1.6) + h * 60.0);
  return core * core * tw * (0.35 + 0.65 * fract(h * 91.7));
}
void main() {
  vec3 rd = normalize(uCamFwd + uCamRight * (vNdc.x * uAspect * uTanHalfFov) + uCamUp * (vNdc.y * uTanHalfFov));
  float elev = clamp(rd.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 col = mix(uBgBot, uBgTop, smoothstep(0.12, 0.88, elev));

  vec3 galN = normalize(vec3(0.32, 0.84, -0.44));
  float galDist = abs(dot(rd, galN));
  float galBand = exp(-galDist * galDist * 11.5);

  vec3 q = rd * 2.45;
  float nBig = fbm3(q);
  float nWarp = fbm3(q * 1.9 + vec3(nBig * 1.4, -nBig * 0.8, 0.6));
  float dustLane = smoothstep(0.34, 0.72, fbm3(rd * 5.2 + vec3(2.1, -1.3, 0.9)));

  float cloudA = smoothstep(0.30, 0.84, nWarp) * (0.38 + 0.95 * galBand);
  float cloudB = smoothstep(0.38, 0.86, fbm3(rd * 3.1 + vec3(-4.2, 1.8, 3.3))) * (0.34 + 0.75 * galBand);
  float warmWisp = smoothstep(0.56, 0.88, nBig * nWarp * 1.85) * galBand;

  col += uNebA * cloudA * 0.56;
  col += uNebB * cloudB * 0.44;
  col += uNebWarm * warmWisp * 0.34;
  col *= 1.0 - galBand * dustLane * 0.36;

  float s1 = starLayer(rd, 68.0, 0.955) * 0.68;
  float s2 = starLayer(rd, 134.0, 0.968) * 0.44;
  float s3 = starLayer(rd, 206.0, 0.975) * 0.30 * (0.50 + 1.35 * galBand);
  vec3 starTint = mix(vec3(0.76, 0.85, 0.96), vec3(0.96, 0.88, 0.76), hash31(floor(rd * 68.0)));
  col += starTint * (s1 + s2 + s3);

  float vig = 1.0 - dot(vNdc * vec2(0.58, 0.46), vNdc * vec2(0.58, 0.46)) * 0.42;
  col *= clamp(vig, 0.72, 1.04);

  fragColor = vec4(col, 1.0);
}`

// Pass 2: Seamless 360° view-angle-reactive relativistic Black Hole (continuous rotated Cartesian spirals — zero atan seam)
const BH_VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
uniform vec2 uCenterNdc;
uniform vec2 uHalfSizeNdc;
void main() {
  vUv = aPos * 0.5 + 0.5;
  vec2 pos = uCenterNdc + aPos * uHalfSizeNdc;
  gl_Position = vec4(pos, 0.0, 1.0);
}`

const BH_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime;
uniform float uPull;
uniform float uDanger;
uniform float uHover;
uniform vec2 uDiskNormalScreen;
uniform float uDiskTilt;
uniform float uDiskSign;
uniform vec3 uBaseCol;
uniform vec3 uWarmCol;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.52;
  mat2 m = mat2(0.82, 0.57, -0.57, 0.82);
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = m * p * 2.04;
    a *= 0.5;
  }
  return v;
}
float diskFilaments(vec2 q, float r, float spin) {
  float twist1 = 3.2 / max(r + 0.14, 0.22) - uTime * spin * 0.68;
  float c1 = cos(twist1), s1 = sin(twist1);
  vec2 sp1 = mat2(c1, -s1, s1, c1) * q;

  float twist2 = 5.4 / max(r + 0.18, 0.24) - uTime * spin * 1.05;
  float c2 = cos(twist2), s2 = sin(twist2);
  vec2 sp2 = mat2(c2, -s2, s2, c2) * q;

  float n1 = fbm(sp1 * 5.2 + vec2(r * 3.2, -r * 1.8));
  float n2 = fbm(sp2 * 9.8 + vec2(-r * 2.4, r * 4.1));
  float rings = 0.56 + 0.44 * sin(r * 34.0 + n1 * 4.8 - uTime * 0.72);
  return clamp((n1 * 0.56 + n2 * 0.44) * rings, 0.0, 1.0);
}
void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  vec2 n2 = normalize(uDiskNormalScreen);
  vec2 t2 = vec2(n2.y, -n2.x);
  vec2 pr = vec2(dot(p, t2), dot(p, n2));

  float dist = length(pr);
  float shadowR = 0.235;
  float speed = 0.40 + uPull * 0.85 + uDanger * 0.65 + uHover * 0.22;
  float boost = 0.94 + uHover * 0.28 + uPull * 0.60 + uDanger * 0.45;

  float edgeView = 1.0 - smoothstep(0.16, 0.85, uDiskTilt);
  float haloBand = exp(-pow((dist - 0.325) / (0.115 + edgeView * 0.045), 2.0));
  float outerHalo = exp(-pow((dist - 0.45) / 0.19, 2.0)) * 0.34;
  float archWeight = mix(0.82, 0.48 + 0.72 * abs(pr.y) / max(dist, 0.001), edgeView);
  float archTex = diskFilaments(vec2(pr.x * 1.04, pr.y * 1.14), dist, speed * 0.92);
  float lensedHalo = (haloBand + outerHalo) * archWeight * (0.40 + 0.90 * archTex);

  float yStretch = 1.0 / clamp(uDiskTilt, 0.15, 0.95);
  vec2 eq = vec2(pr.x * 0.94, pr.y * yStretch);
  float eqR = length(eq);
  float eqInner = smoothstep(0.22, 0.30, eqR);
  float eqOuter = 1.0 - smoothstep(0.36, 0.98, eqR);
  float eqTex = diskFilaments(eq, eqR, speed * 1.18);
  float frontMask = smoothstep(-0.07, 0.08, -pr.y * uDiskSign);
  float backVisible = smoothstep(shadowR - 0.012, shadowR + 0.032, dist);
  float eqMask = mix(backVisible, 1.0, frontMask);
  float eqDisk = eqInner * eqOuter * (0.42 + 0.96 * eqTex) * eqMask * 1.22;

  float photonRing = exp(-pow((dist - (shadowR + 0.010)) / 0.009, 2.0)) * 1.05;
  float innerGlow = exp(-pow((dist - (shadowR + 0.034)) / 0.056, 2.0)) * 0.34;

  float doppler = clamp(0.78 - pr.x * 0.52, 0.40, 1.26);
  float energy = (lensedHalo * 0.56 + eqDisk + photonRing * 0.88 + innerGlow) * doppler * boost;

  vec3 coolSilver = vec3(0.78, 0.84, 0.90);
  vec3 dimSlate = vec3(0.42, 0.49, 0.58);
  vec3 dangerCol = vec3(0.82, 0.40, 0.44);

  float warmMix = clamp((0.34 - pr.x * 0.44) * 0.58 + uPull * 0.38, 0.0, 0.78);
  vec3 diskCol = mix(dimSlate, coolSilver, clamp(energy * 0.94, 0.0, 1.0));
  diskCol = mix(diskCol, uWarmCol, warmMix * 0.64);
  diskCol = mix(diskCol, dangerCol, uDanger * 0.74);

  float coreShadow = 1.0 - smoothstep(shadowR - 0.022, shadowR + 0.016, dist);
  vec3 shadowCol = uBaseCol * 0.11;
  float frontPass = eqDisk * frontMask * 0.84;

  float edgeFade = 1.0 - smoothstep(0.56, 0.99, length(p));
  vec3 lightRGB = diskCol * energy * 0.82;
  float lightAlpha = clamp(energy * 0.66, 0.0, 0.92);

  float shadowAlpha = coreShadow * 0.96;
  float outAlpha = clamp(max(shadowAlpha, lightAlpha) * edgeFade, 0.0, 1.0);
  vec3 outRGB = mix(lightRGB, shadowCol + diskCol * frontPass * 0.76, coreShadow * 0.92);

  float horizonRing = exp(-pow((dist - 0.74) / 0.014, 2.0)) * (uPull * 0.58 + uDanger * 0.34);
  vec3 ringCol = mix(uWarmCol, dangerCol, uDanger);
  outRGB += ringCol * horizonRing;
  outAlpha = clamp(outAlpha + horizonRing * 0.75, 0.0, 1.0);

  fragColor = vec4(outRGB * outAlpha, outAlpha);
}`

// Pass 3: Unified celestial shader (0 = star singularity, 1 = Fresnel optical glass planet, 2 = artifact moons)
const BODY_VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vLocal;
uniform vec2 uCenterNdc;
uniform vec2 uHalfSizeNdc;
void main() {
  vLocal = aPos;
  gl_Position = vec4(uCenterNdc + aPos * uHalfSizeNdc, 0.0, 1.0);
}`

const BODY_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vLocal;
out vec4 fragColor;
uniform int uMode;
uniform vec3 uColor;
uniform vec3 uAccent;
uniform vec3 uLightDir;
uniform float uAlpha;
uniform float uPulse;
uniform float uFlags;
uniform float uTime;

void main() {
  vec2 p = vLocal;
  float r = length(p);
  if (r > 1.0) discard;

  if (uMode == 0) {
    float core = exp(-r * r * 30.0);
    float inner = exp(-r * r * 8.2) * 0.82;
    float nebula = exp(-r * r * 2.5) * 0.28 * (1.0 - smoothstep(0.65, 1.0, r));
    float spH = exp(-abs(p.y) * 38.0) * exp(-abs(p.x) * 3.9) * 0.44;
    float spV = exp(-abs(p.x) * 38.0) * exp(-abs(p.y) * 3.9) * 0.44;
    float spike = (spH + spV) * (1.0 - smoothstep(0.55, 0.96, r));

    float loungeExtra = 0.0;
    if (uFlags > 1.2 && uFlags < 1.8) {
      float ang = uTime * 0.35;
      vec2 o1 = vec2(cos(ang), sin(ang)) * 0.16;
      vec2 o2 = -o1;
      loungeExtra = exp(-dot(p - o1, p - o1) * 42.0) * 0.72 + exp(-dot(p - o2, p - o2) * 42.0) * 0.65;
    }

    vec3 hotCore = mix(uColor * 1.15, vec3(0.98, 0.97, 0.95), clamp(core * 0.54, 0.0, 1.0));
    float energy = (core * 1.28 + inner + nebula + spike + loungeExtra) * (1.0 + uPulse * 0.22);
    vec3 rgb = hotCore * energy * uAlpha;
    float occ = clamp(core * 0.52 * uAlpha, 0.0, 0.80);
    fragColor = vec4(rgb, occ);
    return;
  }

  if (uMode == 1) {
    float bodyR = 0.42;
    vec2 sp = p / bodyR;
    float sr2 = dot(sp, sp);

    vec3 outRgb = vec3(0.0);
    float outA = 0.0;

    float halo = exp(-pow((r - bodyR) / 0.22, 2.0)) * (0.28 + uPulse * 0.34) * (1.0 - smoothstep(0.66, 1.0, r));
    vec3 haloCol = mix(uColor, uAccent, uPulse * 0.75);
    outRgb += haloCol * halo;

    float ringMask = 0.0;
    if (uFlags > 0.3) {
      vec2 rp = vec2(p.x * 0.92 + p.y * 0.38, -p.x * 0.38 + p.y * 0.92);
      float er = length(vec2(rp.x, rp.y * 3.1));
      ringMask = exp(-pow((er - 0.68) / 0.022, 2.0)) * 0.62;
      if (rp.y > 0.0) {
        outRgb += mix(uColor, uAccent, 0.5) * ringMask * 0.65;
        outA = max(outA, ringMask * 0.45);
      }
    }

    if (sr2 <= 1.0) {
      float sz = sqrt(max(0.0, 1.0 - sr2));
      vec3 N = normalize(vec3(sp.x, sp.y, sz));
      vec3 V = vec3(0.0, 0.0, 1.0);
      vec3 L = normalize(uLightDir);
      float diff = clamp(dot(N, L) * 0.58 + 0.46, 0.14, 1.0);
      float fres = pow(1.0 - max(dot(N, V), 0.0), 2.35);
      vec3 H = normalize(L + V);
      float spec = pow(max(dot(N, H), 0.0), 28.0) * 0.72;

      vec3 deepCore = uColor * 0.24 + vec3(0.04, 0.06, 0.09);
      vec3 litBody = mix(deepCore, uColor * 0.92, diff * 0.78);
      vec3 rimCol = mix(uColor * 1.28, uAccent * 1.25, 0.32 + uPulse * 0.55);
      vec3 sphereCol = litBody + rimCol * fres * 0.96 + vec3(0.96, 0.97, 1.0) * spec;

      float edgeAA = 1.0 - smoothstep(0.92, 1.0, sqrt(sr2));
      outRgb = mix(outRgb, sphereCol, edgeAA);
      outA = max(outA, edgeAA * 0.94);
    }

    if (uFlags > 0.3) {
      vec2 rp = vec2(p.x * 0.92 + p.y * 0.38, -p.x * 0.38 + p.y * 0.92);
      if (rp.y <= 0.0 && ringMask > 0.01) {
        outRgb += mix(uColor, uAccent, 0.55) * ringMask * 0.85;
        outA = max(outA, ringMask * 0.55);
      }
    }

    outRgb *= uAlpha;
    outA *= uAlpha;
    fragColor = vec4(outRgb, outA);
    return;
  }

  vec3 col = uColor;
  float a = 0.0;
  vec3 rgb = vec3(0.0);

  if (uFlags > 2.2 && uFlags < 2.8) {
    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      float ang = uTime * 0.75 + fi * 1.5708;
      vec2 c = vec2(cos(ang), sin(ang)) * (i == 0 ? 0.0 : 0.34);
      float d = length(p - c);
      float pt = exp(-d * d * (i == 0 ? 46.0 : 68.0));
      rgb += mix(col, uAccent, fi * 0.22) * pt * 1.12;
      a = max(a, pt * 0.72);
    }
    rgb += col * exp(-r * r * 5.2) * 0.24;
  } else if (uFlags > 3.2 && uFlags < 3.8) {
    float dDia = abs(p.x) * 1.15 + abs(p.y) * 0.92;
    float body = 1.0 - smoothstep(0.28, 0.34, dDia);
    float edge = exp(-abs(dDia - 0.31) * 32.0) * 0.92;
    float spark = exp(-r * r * 24.0) * 0.65;
    float glow = exp(-r * r * 5.8) * 0.30;
    rgb = mix(col * 0.42, vec3(0.98, 0.95, 0.90), spark) * body + col * (edge + glow);
    a = max(body * 0.90, edge * 0.52);
  } else if (uFlags > 4.2) {
    float core = 1.0 - smoothstep(0.20, 0.26, r);
    float ring = exp(-pow((r - 0.54) / 0.036, 2.0)) * 0.86;
    float glow = exp(-r * r * 5.0) * 0.28;
    rgb = mix(col * 0.78, vec3(0.96, 0.98, 1.0), core * 0.55) * core + col * (ring + glow);
    a = max(core * 0.94, ring * 0.58);
  } else {
    vec2 rp = vec2(p.x * 0.866 - p.y * 0.5, p.x * 0.5 + p.y * 0.866);
    float dHex = max(abs(rp.x) * 0.866 + abs(rp.y) * 0.5, abs(rp.y));
    float body = 1.0 - smoothstep(0.23, 0.29, dHex);
    float rim = exp(-abs(dHex - 0.26) * 34.0) * 0.88;
    float spark = exp(-r * r * 26.0) * 0.55;
    float glow = exp(-r * r * 6.0) * 0.28;
    rgb = mix(col * 0.38, vec3(0.94, 0.98, 0.96), spark) * body + col * (rim + glow);
    a = max(body * 0.90, rim * 0.52);
  }
  fragColor = vec4(rgb * (1.0 + uPulse * 0.35) * uAlpha, a * uAlpha);
}`

// Pass 4: Instanced Kuiper Belt stardust (1 draw call for 1,000+ historical sessions)
const DUST_VERT_SRC = `#version 300 es
in vec2 aCorner;
in vec3 aPos;
in vec3 aCol;
in float aSize;
in float aAlpha;
out vec2 vLocal;
out vec3 vCol;
out float vAlpha;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uAspect;
uniform float uTanHalfFov;
uniform vec2 uRes;
void main() {
  vec3 d = aPos - uCamPos;
  float vz = dot(d, uCamFwd);
  if (vz <= 0.25 || aAlpha <= 0.01) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float invF = 1.0 / uTanHalfFov;
  vec2 ndc = vec2((dot(d, uCamRight) * invF / uAspect) / vz, (dot(d, uCamUp) * invF) / vz);
  float pxPerUnit = (uRes.y * 0.5 * invF) / vz;
  float pxR = clamp(aSize * pxPerUnit, 1.4, 9.5);
  vec2 offNdc = aCorner * (pxR * 2.0 / uRes);
  vLocal = aCorner;
  vCol = aCol;
  vAlpha = aAlpha;
  gl_Position = vec4(ndc + offNdc, 0.0, 1.0);
}`

const DUST_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec3 vCol;
in float vAlpha;
out vec4 fragColor;
void main() {
  float r2 = dot(vLocal, vLocal);
  if (r2 > 1.0) discard;
  float g = exp(-r2 * 5.2);
  fragColor = vec4(vCol * g * vAlpha, g * vAlpha * 0.25);
}`

export interface AtlasWebGLFrameInput {
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly cssWidth: number
  readonly cssHeight: number
  readonly camBasis: AtlasCameraBasis
  readonly skyPalette: AtlasSkyPalette
  readonly baseRgb: AtlasRgb01
  readonly warmRgb: AtlasRgb01
  readonly timeSec: number
  readonly reducedMotion: boolean
  readonly bhPull: number
  readonly bhDanger: number
  readonly drawList: readonly AtlasDrawItem[]
  readonly dustInstances: readonly AtlasDustInstance[]
}

export interface AtlasCosmosRenderer {
  readonly isWebGLReady: () => boolean
  /** Renders the frame via WebGL2 (or own 2D fallback); returns `false` if context is lost/unavailable so caller can paint 2D fallback onto HUD canvas. */
  readonly render: (input: AtlasWebGLFrameInput) => boolean
  readonly dispose: () => void
}

interface GlResources {
  readonly gl: WebGL2RenderingContext
  readonly skyProg: WebGLProgram
  readonly bhProg: WebGLProgram
  readonly bodyProg: WebGLProgram
  readonly dustProg: WebGLProgram
  readonly quadBuf: WebGLBuffer
  readonly dustInstBuf: WebGLBuffer
  readonly quadVao: WebGLVertexArrayObject
  readonly dustVao: WebGLVertexArrayObject
  readonly dustData: Float32Array
  readonly skyU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly bhU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly bodyU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly dustU: Readonly<Record<string, WebGLUniformLocation | null>>
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
): WebGLShader | null {
  const sh = gl.createShader(type)
  if (!sh) return null
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh)
    return null
  }
  return sh
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

function buildUniformMap(
  gl: WebGL2RenderingContext,
  prog: WebGLProgram,
  names: readonly string[],
): Readonly<Record<string, WebGLUniformLocation | null>> {
  const out: Record<string, WebGLUniformLocation | null> = {}
  for (const name of names) {
    out[name] = gl.getUniformLocation(prog, name)
  }
  return out
}

function initGlResources(canvas: HTMLCanvasElement): GlResources | null {
  let gl: WebGL2RenderingContext | null = null
  try {
    gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      powerPreference: 'high-performance',
    })
  } catch {
    return null
  }
  if (!gl) return null

  const skyProg = linkProgram(gl, SKY_VERT_SRC, SKY_FRAG_SRC)
  const bhProg = linkProgram(gl, BH_VERT_SRC, BH_FRAG_SRC)
  const bodyProg = linkProgram(gl, BODY_VERT_SRC, BODY_FRAG_SRC)
  const dustProg = linkProgram(gl, DUST_VERT_SRC, DUST_FRAG_SRC)
  if (!skyProg || !bhProg || !bodyProg || !dustProg) {
    if (skyProg) gl.deleteProgram(skyProg)
    if (bhProg) gl.deleteProgram(bhProg)
    if (bodyProg) gl.deleteProgram(bodyProg)
    if (dustProg) gl.deleteProgram(dustProg)
    return null
  }

  const quadBuf = gl.createBuffer()
  const dustInstBuf = gl.createBuffer()
  const quadVao = gl.createVertexArray()
  const dustVao = gl.createVertexArray()
  if (!quadBuf || !dustInstBuf || !quadVao || !dustVao) {
    gl.deleteProgram(skyProg)
    gl.deleteProgram(bhProg)
    gl.deleteProgram(bodyProg)
    gl.deleteProgram(dustProg)
    if (quadBuf) gl.deleteBuffer(quadBuf)
    if (dustInstBuf) gl.deleteBuffer(dustInstBuf)
    if (quadVao) gl.deleteVertexArray(quadVao)
    if (dustVao) gl.deleteVertexArray(dustVao)
    return null
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

  const dustData = new Float32Array(MAX_DUST_INSTANCES * 8)

  gl.bindVertexArray(dustVao)
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  const locCorner = gl.getAttribLocation(dustProg, 'aCorner')
  if (locCorner >= 0) {
    gl.enableVertexAttribArray(locCorner)
    gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, 0, 0)
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, dustInstBuf)
  gl.bufferData(gl.ARRAY_BUFFER, dustData.byteLength, gl.DYNAMIC_DRAW)
  const stride = 8 * 4
  const locDPos = gl.getAttribLocation(dustProg, 'aPos')
  const locDCol = gl.getAttribLocation(dustProg, 'aCol')
  const locDSize = gl.getAttribLocation(dustProg, 'aSize')
  const locDAlpha = gl.getAttribLocation(dustProg, 'aAlpha')
  if (locDPos >= 0) {
    gl.enableVertexAttribArray(locDPos)
    gl.vertexAttribPointer(locDPos, 3, gl.FLOAT, false, stride, 0)
    gl.vertexAttribDivisor(locDPos, 1)
  }
  if (locDCol >= 0) {
    gl.enableVertexAttribArray(locDCol)
    gl.vertexAttribPointer(locDCol, 3, gl.FLOAT, false, stride, 12)
    gl.vertexAttribDivisor(locDCol, 1)
  }
  if (locDSize >= 0) {
    gl.enableVertexAttribArray(locDSize)
    gl.vertexAttribPointer(locDSize, 1, gl.FLOAT, false, stride, 24)
    gl.vertexAttribDivisor(locDSize, 1)
  }
  if (locDAlpha >= 0) {
    gl.enableVertexAttribArray(locDAlpha)
    gl.vertexAttribPointer(locDAlpha, 1, gl.FLOAT, false, stride, 28)
    gl.vertexAttribDivisor(locDAlpha, 1)
  }
  gl.bindVertexArray(null)

  gl.bindVertexArray(quadVao)
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
  gl.bindVertexArray(null)

  return {
    gl,
    skyProg,
    bhProg,
    bodyProg,
    dustProg,
    quadBuf,
    dustInstBuf,
    quadVao,
    dustVao,
    dustData,
    skyU: buildUniformMap(gl, skyProg, [
      'uCamRight',
      'uCamUp',
      'uCamFwd',
      'uAspect',
      'uTanHalfFov',
      'uTime',
      'uBgTop',
      'uBgBot',
      'uNebA',
      'uNebB',
      'uNebWarm',
    ]),
    bhU: buildUniformMap(gl, bhProg, [
      'uCenterNdc',
      'uHalfSizeNdc',
      'uTime',
      'uPull',
      'uDanger',
      'uHover',
      'uDiskNormalScreen',
      'uDiskTilt',
      'uDiskSign',
      'uBaseCol',
      'uWarmCol',
    ]),
    bodyU: buildUniformMap(gl, bodyProg, [
      'uCenterNdc',
      'uHalfSizeNdc',
      'uMode',
      'uColor',
      'uAccent',
      'uLightDir',
      'uAlpha',
      'uPulse',
      'uFlags',
      'uTime',
    ]),
    dustU: buildUniformMap(gl, dustProg, [
      'uCamPos',
      'uCamRight',
      'uCamUp',
      'uCamFwd',
      'uAspect',
      'uTanHalfFov',
      'uRes',
    ]),
  }
}

function disposeGlResources(res: GlResources | null): void {
  if (!res) return
  const { gl } = res
  try {
    gl.deleteVertexArray(res.quadVao)
    gl.deleteVertexArray(res.dustVao)
    gl.deleteBuffer(res.quadBuf)
    gl.deleteBuffer(res.dustInstBuf)
    gl.deleteProgram(res.skyProg)
    gl.deleteProgram(res.bhProg)
    gl.deleteProgram(res.bodyProg)
    gl.deleteProgram(res.dustProg)
  } catch {
    // Ignore errors when context is already lost.
  }
}

/**
 * Graceful Canvas 2D fallback used when WebGL2 is unavailable or after WebGL context loss.
 * Renders sky gradient, Kuiper Belt dust particles, Black Hole disc, and depth-sorted bodies.
 */
export function renderAtlasFallback2D(
  ctx: CanvasRenderingContext2D,
  input: AtlasWebGLFrameInput,
  explicitDpr?: number,
): void {
  const { cssWidth: w, cssHeight: h, skyPalette, warmRgb, drawList, dustInstances, camBasis } = input
  const dpr = explicitDpr ?? input.pixelWidth / Math.max(1, w)
  ctx.save()
  ctx.scale(dpr, dpr)

  const grad = ctx.createLinearGradient(0, 0, 0, h)
  grad.addColorStop(0, formatCanvasRgba(skyPalette.bgTop, 1))
  grad.addColorStop(1, formatCanvasRgba(skyPalette.bgBot, 1))
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, w, h)

  // Project and render Kuiper Belt stardust particles so 2D fallback preserves historical sessions
  if (dustInstances.length > 0) {
    const aspect = w / Math.max(1, h)
    const invFov = 1 / TAN_HALF_FOV
    for (const d of dustInstances) {
      const dx = d.x - camBasis.camPos[0]
      const dy = d.y - camBasis.camPos[1]
      const dz = d.z - camBasis.camPos[2]
      const vz = dx * camBasis.camFwd[0] + dy * camBasis.camFwd[1] + dz * camBasis.camFwd[2]
      if (vz <= 0.15) continue
      const vx = dx * camBasis.camRight[0] + dy * camBasis.camRight[1] + dz * camBasis.camRight[2]
      const vy = dx * camBasis.camUp[0] + dy * camBasis.camUp[1] + dz * camBasis.camUp[2]
      const sx = ((vx * invFov) / aspect / vz * 0.5 + 0.5) * w
      const sy = (0.5 - (vy * invFov) / vz * 0.5) * h
      if (sx < -20 || sx > w + 20 || sy < -20 || sy > h + 20) continue
      ctx.fillStyle = formatCanvasRgba([d.r, d.g, d.b], d.alpha)
      ctx.beginPath()
      ctx.arc(sx, sy, Math.max(1.2, d.size * 0.38), 0, Math.PI * 2)
      ctx.fill()
    }
  }

  for (const item of drawList) {
    const sx = (item.ndcX * 0.5 + 0.5) * w
    const sy = (0.5 - item.ndcY * 0.5) * h
    if (item.kind === 'blackhole') {
      const r = Math.max(12, item.pxR * 0.45)
      ctx.beginPath()
      ctx.ellipse(sx, sy, r * 1.9, Math.max(4, r * item.diskTilt * 0.9), 0, 0, Math.PI * 2)
      ctx.strokeStyle = formatCanvasRgba(warmRgb, 0.55)
      ctx.lineWidth = 2.4
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(sx, sy, r * 0.55, 0, Math.PI * 2)
      ctx.fillStyle = formatCanvasRgba(ATLAS_CHROME_RGB.deepVoid, 0.96)
      ctx.fill()
      ctx.strokeStyle = formatCanvasRgba(warmRgb, 0.72)
      ctx.lineWidth = 1.2
      ctx.stroke()
    } else {
      const r = Math.max(3, item.pxR * (item.mode === 0 ? 0.35 : 0.42))
      const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, r * 1.8)
      glow.addColorStop(0, formatCanvasRgba(item.col, item.alpha * 0.9))
      glow.addColorStop(1, formatCanvasRgba(item.col, 0))
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(sx, sy, r * 1.8, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  ctx.restore()
}

/**
 * Creates a self-contained WebGL2 3D Star Atlas renderer with context-loss recovery,
 * Canvas 2D graceful fallback, and zero external dependencies.
 */
export function createAtlasCosmosRenderer(
  canvas: HTMLCanvasElement,
  options?: { readonly onContextStateChange?: () => void },
): AtlasCosmosRenderer {
  let resources: GlResources | null = initGlResources(canvas)
  let fallback2d: CanvasRenderingContext2D | null =
    resources === null ? canvas.getContext('2d') : null
  let contextLost = false
  let disposed = false

  const onContextLost = (event: Event): void => {
    event.preventDefault()
    contextLost = true
    options?.onContextStateChange?.()
  }
  const onContextRestored = (): void => {
    if (disposed) return
    contextLost = false
    resources = initGlResources(canvas)
    options?.onContextStateChange?.()
  }

  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)

  return {
    isWebGLReady: () => !disposed && !contextLost && resources !== null,
    render(input: AtlasWebGLFrameInput): boolean {
      if (disposed) return false
      const { pixelWidth: pw, pixelHeight: ph, cssWidth: w, cssHeight: h } = input
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw
        canvas.height = ph
      }

      if (!resources || contextLost) {
        if (fallback2d) {
          renderAtlasFallback2D(fallback2d, input)
          return true
        }
        return false
      }

      const { gl, skyProg, bhProg, bodyProg, dustProg, quadVao, dustVao, dustInstBuf, dustData } =
        resources
      const { skyU, bhU, bodyU, dustU } = resources
      const { camBasis, skyPalette, baseRgb, warmRgb, timeSec, reducedMotion, bhPull, bhDanger } =
        input
      const animTime = reducedMotion ? 0 : timeSec
      const aspect = w / Math.max(1, h)

      gl.viewport(0, 0, pw, ph)
      gl.disable(gl.DEPTH_TEST)

      // Pass 1: EVE 360° Skybox
      gl.disable(gl.BLEND)
      gl.useProgram(skyProg)
      gl.bindVertexArray(quadVao)
      gl.uniform3fv(skyU.uCamRight ?? null, camBasis.camRight)
      gl.uniform3fv(skyU.uCamUp ?? null, camBasis.camUp)
      gl.uniform3fv(skyU.uCamFwd ?? null, camBasis.camFwd)
      gl.uniform1f(skyU.uAspect ?? null, aspect)
      gl.uniform1f(skyU.uTanHalfFov ?? null, TAN_HALF_FOV)
      gl.uniform1f(skyU.uTime ?? null, animTime)
      gl.uniform3fv(skyU.uBgTop ?? null, skyPalette.bgTop)
      gl.uniform3fv(skyU.uBgBot ?? null, skyPalette.bgBot)
      gl.uniform3fv(skyU.uNebA ?? null, skyPalette.nebA)
      gl.uniform3fv(skyU.uNebB ?? null, skyPalette.nebB)
      gl.uniform3fv(skyU.uNebWarm ?? null, skyPalette.nebWarm)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      // Unified Premultiplied Alpha blending for stardust + depth-sorted celestial bodies
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

      // Pass 2: Instanced Kuiper Belt stardust (1 draw call)
      const dustCount = Math.min(input.dustInstances.length, MAX_DUST_INSTANCES)
      if (dustCount > 0) {
        for (let i = 0; i < dustCount; i += 1) {
          const d = input.dustInstances[i]!
          const base = i * 8
          dustData[base + 0] = d.x
          dustData[base + 1] = d.y
          dustData[base + 2] = d.z
          dustData[base + 3] = d.r
          dustData[base + 4] = d.g
          dustData[base + 5] = d.b
          dustData[base + 6] = d.size
          dustData[base + 7] = d.alpha
        }
        gl.useProgram(dustProg)
        gl.bindVertexArray(dustVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, dustInstBuf)
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, dustData.subarray(0, dustCount * 8))
        gl.uniform3fv(dustU.uCamPos ?? null, camBasis.camPos)
        gl.uniform3fv(dustU.uCamRight ?? null, camBasis.camRight)
        gl.uniform3fv(dustU.uCamUp ?? null, camBasis.camUp)
        gl.uniform3fv(dustU.uCamFwd ?? null, camBasis.camFwd)
        gl.uniform1f(dustU.uAspect ?? null, aspect)
        gl.uniform1f(dustU.uTanHalfFov ?? null, TAN_HALF_FOV)
        gl.uniform2f(dustU.uRes ?? null, w, h)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, dustCount)
      }

      // Pass 3: Unified depth-sorted (back-to-front) Black Hole, Stars, Fresnel Planets & Moons
      gl.bindVertexArray(quadVao)
      let lastProg: WebGLProgram | null = null
      for (const item of input.drawList) {
        const halfW = (item.pxR * 2) / Math.max(1, w)
        const halfH = (item.pxR * 2) / Math.max(1, h)
        if (item.kind === 'blackhole') {
          if (lastProg !== bhProg) {
            gl.useProgram(bhProg)
            lastProg = bhProg
          }
          gl.uniform2f(bhU.uCenterNdc ?? null, item.ndcX, item.ndcY)
          gl.uniform2f(bhU.uHalfSizeNdc ?? null, halfW, halfH)
          gl.uniform1f(bhU.uTime ?? null, animTime)
          gl.uniform1f(bhU.uPull ?? null, bhPull)
          gl.uniform1f(bhU.uDanger ?? null, bhDanger)
          gl.uniform1f(bhU.uHover ?? null, item.hover)
          gl.uniform2fv(bhU.uDiskNormalScreen ?? null, item.nScreen)
          gl.uniform1f(bhU.uDiskTilt ?? null, item.diskTilt)
          gl.uniform1f(bhU.uDiskSign ?? null, item.diskSign)
          gl.uniform3fv(bhU.uBaseCol ?? null, baseRgb)
          gl.uniform3fv(bhU.uWarmCol ?? null, warmRgb)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        } else {
          if (lastProg !== bodyProg) {
            gl.useProgram(bodyProg)
            lastProg = bodyProg
          }
          gl.uniform2f(bodyU.uCenterNdc ?? null, item.ndcX, item.ndcY)
          gl.uniform2f(bodyU.uHalfSizeNdc ?? null, halfW, halfH)
          gl.uniform1i(bodyU.uMode ?? null, item.mode)
          gl.uniform3fv(bodyU.uColor ?? null, item.col)
          gl.uniform3fv(bodyU.uAccent ?? null, item.accent)
          gl.uniform3fv(bodyU.uLightDir ?? null, item.lightDir)
          gl.uniform1f(bodyU.uAlpha ?? null, item.alpha)
          gl.uniform1f(bodyU.uPulse ?? null, item.pulse)
          gl.uniform1f(bodyU.uFlags ?? null, item.flags)
          gl.uniform1f(bodyU.uTime ?? null, animTime)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        }
      }
      gl.bindVertexArray(null)
      return true
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      disposeGlResources(resources)
      resources = null
      fallback2d = null
    },
  }
}
