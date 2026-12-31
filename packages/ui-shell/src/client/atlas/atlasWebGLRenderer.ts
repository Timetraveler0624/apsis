import {
  ATLAS_MAX_ORBIT_SEGMENTS,
  ATLAS_ORBIT_SEGMENT_STRIDE,
  ATLAS_PLANET_BODY_LOCAL_R,
  type AtlasDrawItem,
  type AtlasDustInstance,
} from './atlasCameraAndOrbits.js'
import {
  BH_BASIS,
  BH_NORMAL,
  TAN_HALF_FOV,
  formatCanvasRgba,
  readLiveAtlasCanvasTheme,
} from './atlasMath.js'
import { prepareAtlasPlanetSurface, type AtlasPlanetSurface } from './atlasPlanetSurface.js'
import {
  GALAXY_GLSL,
  STELLAR_FIELD_GLSL,
  STELLAR_SURFACE_GLSL,
  uploadStellarField,
} from './atlasStellarField.js'
import type { AtlasCameraBasis, AtlasRgb01, AtlasSkyPalette } from './atlasTypes.js'

const MAX_DUST_INSTANCES = 2400
const SKY_CUBE_SIZE = 768

// Right-handed orthonormal basis for the Black Hole local accretion-disk frame:
// X = BH_BASIS.u, Y = BH_NORMAL (disk normal), Z = -BH_BASIS.v  =>  X x Y = Z (det = +1)
// Synced 1:1 with archived session planet orbits along BH_BASIS.
const BH_LOCAL_X: readonly [number, number, number] = BH_BASIS.u
const BH_LOCAL_Y: readonly [number, number, number] = BH_NORMAL
const BH_LOCAL_Z: readonly [number, number, number] = [
  -BH_BASIS.v[0],
  -BH_BASIS.v[1],
  -BH_BASIS.v[2],
]

// Pass 1A: One-shot spherical dust lanes and stars (6 cubemap faces)
const SKY_VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vNdc;
void main() {
  vNdc = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

const SKY_BAKE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 fragColor;
uniform int uFace;
${GALAXY_GLSL}

vec3 faceDir(int face, vec2 uv) {
  if (face == 0) return normalize(vec3(1.0, -uv.y, -uv.x));
  if (face == 1) return normalize(vec3(-1.0, -uv.y, uv.x));
  if (face == 2) return normalize(vec3(uv.x, 1.0, uv.y));
  if (face == 3) return normalize(vec3(uv.x, -1.0, -uv.y));
  if (face == 4) return normalize(vec3(uv.x, -uv.y, 1.0));
  return normalize(vec3(-uv.x, -uv.y, -1.0));
}
void main() {
  fragColor = galaxy(faceDir(uFace, vNdc));
}`

// The lensed ray, direct sky and cube must use identical screen-space shading.
const SKY_LIGHT_GLSL = `
vec3 skyLight(vec4 sky, vec3 rd) {
  float shimmer = 0.88 + 0.12 * sin(uTime * 1.45 + dot(rd, vec3(71.3, 113.7, 53.1)));
  vec2 p = vNdc * vec2(0.58, 0.46);
  // Narrow the bilinear star footprints without sharpening the dust lanes.
  float core = smoothstep(0.025, 0.33, sky.a);
  vec3 color = sky.rgb + sky.a * (core * 0.82 - 0.37);
  return color * mix(1.0, shimmer, sky.a) * max(0.72, 1.0 - dot(p, p) * 0.42);
}`

const SKY_VIEW_SRC = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 fragColor;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uAspect;
uniform float uTanHalfFov;
uniform float uTime;
${SKY_LIGHT_GLSL}
vec3 skyRay() {
  return normalize(uCamFwd + (uCamRight * (vNdc.x * uAspect) + uCamUp * vNdc.y) * uTanHalfFov);
}`

// Pass 1B: one hardware cubemap sample per pixel, regardless of camera motion.
const SKY_SAMPLE_FRAG_SRC = `${SKY_VIEW_SRC}
uniform samplerCube uSkyCube;
void main() {
  vec3 rd = skyRay();
  fragColor = vec4(skyLight(texture(uSkyCube, rd), rd), 1.0);
}`

// Pass 1C: lazy fallback when the offscreen framebuffer is unavailable.
const SKY_DIRECT_FRAG_SRC = `${SKY_VIEW_SRC}
${GALAXY_GLSL}
void main() {
  vec3 rd = skyRay();
  fragColor = vec4(skyLight(galaxy(rd), rd), 1.0);
}`

// Pass 2: True 3D Schwarzschild geodesic raymarched Black Hole
// - Exact perspective camera rays matching Pass 1B skybox for mathematically seamless Einstein-ring lensing
// - Right-handed BH local frame synced 1:1 with archived planet orbits (BH_BASIS)
// - Bounding-sphere analytic jump + screen-radius adaptive step LOD for locked 60/144fps
// - Apsis-harmonized Mode C warm champagne-to-amber relativistic accretion disk (luminance Doppler beaming)
const BH_VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vLocal;
out vec2 vNdc;
uniform vec2 uCenterNdc;
uniform vec2 uHalfSizeNdc;
void main() {
  vLocal = aPos;
  vec2 ndc = uCenterNdc + aPos * uHalfSizeNdc;
  vNdc = ndc;
  gl_Position = vec4(ndc, 0.0, 1.0);
}`

const BH_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec2 vNdc;
out vec4 fragColor;

uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uAspect;
uniform float uTanHalfFov;
uniform vec3 uBhPos;
uniform float uBhRs;
uniform vec3 uBhX;
uniform vec3 uBhY;
uniform vec3 uBhZ;
uniform float uTime;
uniform float uPull;
uniform float uDanger;
uniform float uHover;
uniform float uSteps;
uniform float uUseSkyCube;
uniform samplerCube uSkyCube;
uniform vec3 uBaseCol;
uniform vec3 uWarmCol;
uniform float uOpacity;

const float RIN = 3.0;       // ISCO: 3 Schwarzschild radii (Rs = 1)
const float ROUT = 11.0;     // Outer accretion disk radius (Rs)
const float R_BOUND = 24.0;  // Strong-gravity integration sphere radius (Rs)

float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

${STELLAR_FIELD_GLSL}
${SKY_LIGHT_GLSL}

float streamDensity(float angle, float r, float detail) {
  vec2 q = vec2(cos(angle), sin(angle));
  vec2 eddy = field(vec3(q * 2.31, r * 1.53)) - 0.5;
  float stream = r + eddy.x * 0.086 + eddy.y * 0.036;
  vec2 lanes = field(vec3(q * 4.61, stream * 5.2)) - 0.5;
  vec2 silk = field(vec3(q * 7.30, stream * 13.84 + lanes.x * 0.42)) - 0.5;
  float crest = exp(-abs(silk.x + 0.34 * lanes.y + 0.17 * eddy.y) * 7.4);
  float streak = eddy.x * 0.71 + lanes.x * (0.38 + 0.56 * detail);
  return clamp(0.74 + streak + (silk.y * 0.55 + (crest - 0.30) * 0.60) * detail, 0.14, 1.62);
}

vec4 evalDisk(vec3 p, vec3 rd, float r, float detailLod, vec3 warmLin) {
  // Right-handed local frame: X = BH_BASIS.u, Y = BH_NORMAL, Z = -BH_BASIS.v
  // Matching archived planet prograde rotation: phi = atan(-p.z, p.x), tangent = (p.z, 0, -p.x)
  float phi = atan(-p.z, p.x);
  // Keplerian flow in two overlapping time windows. At each wrap the
  // resetting field has zero weight. This bounds the shear after hours of use.
  float a = phi - uTime * 0.039 + 0.32 * log(r);
  float omega = 0.85 * pow(r, -1.5) - 0.039;
  a -= (uHover * 0.45 + uPull * 1.20 + uDanger * 1.45) * pow(r, -1.5);
  float t = fract(uTime / 26.0);
  float t1 = fract(t + 0.5) - 0.5;
  float d1 = streamDensity(a - t1 * 26.0 * omega, r, detailLod);
  float d2 = streamDensity(a - (t - 0.5) * 26.0 * omega, r, detailLod);
  float dens = mix(d1, d2, smoothstep(0.0, 0.5, abs(t1)));

  // Peak-normalized thin accretion disk radiative flux (Novikov-Thorne approximation)
  float x = max(r / RIN, 1.0001);
  float F = pow(x, -3.0) * (1.0 - inversesqrt(x)) / 0.0567;
  float innerSoft = smoothstep(RIN * 0.96, RIN * 1.12, r);
  float outerFade = 1.0 - smoothstep(ROUT * 0.54, ROUT, r);
  float fade = innerSoft * outerFade;

  // Special + general relativistic Doppler beaming and gravitational redshift
  float v = min(sqrt(0.5 / max(r - 1.0, 0.2)), 0.92);
  vec3 tang = normalize(vec3(p.z, 0.0, -p.x));
  float gam = inversesqrt(max(0.05, 1.0 - v * v));
  float dop = 1.0 / (gam * max(0.22, 1.0 - dot(tang * v, -rd)));
  float g = dop * sqrt(max(0.05, 1.0 - 1.0 / r));

  // The front edge shifts from bronze to ivory along the direction of
  // orbital motion. Keep the amber partner accent in both wings.
  float hot = smoothstep(0.11, 1.0, F);
  float approach = smoothstep(0.72, 1.31, g);
  vec3 bronze = mix(vec3(0.74, 0.246, 0.059), warmLin, 0.20);
  vec3 gold = mix(vec3(1.0, 0.57, 0.231), warmLin, 0.36);
  vec3 pal = mix(bronze, gold, hot);
  pal = mix(pal, vec3(0.91, 0.96, 1.0), approach * (0.19 + 0.56 * hot));

  // Interactive drag feedback: warm gold boost on archive pull, crimson redshift on danger
  vec3 pullGold = mix(warmLin * 1.22, vec3(1.0, 0.84, 0.54), 0.54);
  vec3 dangerCrimson = vec3(0.88, 0.18, 0.21);
  pal = mix(pal, pullGold, uPull * 0.36);
  pal = mix(pal, dangerCrimson, uDanger * 0.80);

  float boost = 0.98 + uHover * 0.18 + uPull * 0.32 + uDanger * 0.28;
  float beaming = pow(clamp(g, 0.22, 2.45), 3.25);
  float alpha = clamp(F * 1.36 * (0.43 + 0.75 * dens) * (0.76 + 0.32 * approach), 0.0, 0.976);
  vec3 emit = pal * (0.33 + 0.62 * F) * beaming * (0.36 + dens * 0.88) * boost;
  return vec4(emit * alpha, alpha) * fade;
}

void main() {
  float pLen = length(vLocal);
  vec3 rdWorld = normalize(
    uCamFwd
    + uCamRight * (vNdc.x * uAspect * uTanHalfFov)
    + uCamUp * (vNdc.y * uTanHalfFov)
  );
  vec3 relWorld = (uCamPos - uBhPos) / max(uBhRs, 1e-4);
  vec3 pos = vec3(dot(relWorld, uBhX), dot(relWorld, uBhY), dot(relWorld, uBhZ));
  vec3 vel = normalize(vec3(dot(rdWorld, uBhX), dot(rdWorld, uBhY), dot(rdWorld, uBhZ)));

  // Conserved specific angular momentum squared h^2 = |pos x vel|^2 = impact parameter b^2
  vec3 hv = cross(pos, vel);
  float h2 = dot(hv, hv);
  float bRs = sqrt(max(0.0, h2));
  // Compute screen-space derivative before any non-uniform discard for artifact-free 1px AA
  float bFw = max(fwidth(bRs), 0.015);

  if (pLen > 1.0) discard;

  // Analytic jump to strong-gravity bounding sphere (conserves h^2 exactly, skips empty vacuum)
  float r0 = length(pos);
  float rStart = min(r0, R_BOUND);
  float maxEscapeR = max(R_BOUND, r0 + 2.0);
  if (r0 > R_BOUND) {
    float tc = -dot(pos, vel);
    if (h2 >= R_BOUND * R_BOUND || tc <= 0.0) discard;
    float tEnter = tc - sqrt(max(0.0, R_BOUND * R_BOUND - h2));
    pos += vel * max(0.0, tEnter);
    maxEscapeR = R_BOUND + 1.5;
  }
  // Exact analytical capture impact parameter for effective potential V(r) = h^2/(2r^2)*(1 - 1/r)
  float rSafe = max(rStart, 1.5);
  float bCrit = inversesqrt(2.0 / 13.5 + 1.0 / (rSafe * rSafe * rSafe));

  vec3 warmLin = pow(clamp(uWarmCol, 0.0, 1.0), vec3(2.2));
  float detailLod = smoothstep(56.0, 128.0, uSteps);

  vec3 diskLin = vec3(0.0);
  float diskAlpha = 0.0;
  bool hole = false;
  int diskHits = 0;
  int maxN = int(uSteps);

  for (int i = 0; i < 208; i++) {
    if (i >= maxN) break;
    float r2 = dot(pos, pos);
    float r = sqrt(r2);
    if (r < 1.02) {
      hole = true;
      break;
    }
    if (r > maxEscapeR && dot(pos, vel) > 0.0) {
      break;
    }
    float dt = clamp(0.044 * r, 0.015, 0.82);
    // Midpoint (RK2) geodesic step for accurate photon-sphere bending & zero boundary speckle
    vec3 acc0 = (-1.5 * h2 / (r2 * r2 * r)) * pos;
    vec3 midPos = pos + (vel + 0.5 * acc0 * dt) * (0.5 * dt);
    float mr2 = max(dot(midPos, midPos), 0.25);
    float mr = sqrt(mr2);
    vec3 accMid = (-1.5 * h2 / (mr2 * mr2 * mr)) * midPos;
    vec3 nvel = vel + accMid * dt;
    vec3 npos = pos + (vel + 0.5 * accMid * dt) * dt;

    // Exact single-trigger equatorial plane intersection
    if ((pos.y > 0.0 && npos.y <= 0.0) || (pos.y < 0.0 && npos.y >= 0.0)) {
      float denom = pos.y - npos.y;
      if (abs(denom) > 1e-6) {
        vec3 hp = mix(pos, npos, pos.y / denom);
        float rh = length(hp.xz);
        if (rh > RIN * 0.96 && rh < ROUT) {
          // Attenuate 3rd+ grazing orbit crossings right on the discrete shadow rim where
          // the continuous analytical photon ring takes over seamlessly (zero rim speckle)
          float hitAtten = diskHits >= 2 ? smoothstep(bCrit, bCrit + max(0.12, bFw * 2.2), bRs) : 1.0;
          if (hitAtten > 0.01) {
            // In grazing and higher-order images a pixel spans many strands.
            // Suppress unresolved detail using the pre-discard impact derivative.
            vec3 ray = normalize(nvel);
            float footprint = bFw / max(0.08, abs(ray.y));
            float detail = detailLod * (1.0 - smoothstep(0.027, 0.12, footprint));
            detail *= smoothstep(0.04, 0.37, abs(bRs - bCrit));
            vec4 d = evalDisk(hp, ray, rh, detail, warmLin);
            diskLin += (1.0 - diskAlpha) * d.rgb * hitAtten;
            diskAlpha += (1.0 - diskAlpha) * d.a * hitAtten;
            diskHits += 1;
            if (diskAlpha > 0.992) break;
          }
        }
      }
    }
    pos = npos;
    vel = nvel;
  }

  float edgeFade = 1.0 - smoothstep(0.84, 0.995, pLen);

  // Continuous, analytical higher-order photon ring hugging bCrit (zero discrete pixel speckle at any zoom)
  float db = bRs - bCrit;
  float ringWidth = max(0.014, bFw * 0.77);
  float signedRadius = (db - 0.56 * bFw) / ringWidth;
  float photonRing = exp(-signedRadius * signedRadius);
  float glowRadius = db / max(0.165, bFw * 2.4);
  float photonHalo = exp(-glowRadius * glowRadius) * smoothstep(-bFw, bFw, db);
  float pGlow = (photonRing + photonHalo * 0.16) * (0.92 + uHover * 0.20 + uPull * 0.34 + uDanger * 0.44);
  if (pGlow > 0.002) {
    vec3 ringTint = mix(mix(warmLin, vec3(1.0, 0.89, 0.62), 0.75), vec3(0.94, 0.22, 0.24), uDanger * 0.82);
    diskLin += (1.0 - diskAlpha * 0.92) * ringTint * pGlow * 1.61;
    diskAlpha = min(1.0, diskAlpha + pGlow * 0.87 * (1.0 - diskAlpha));
  }

  // Subtle physical Einstein-ring gravitational lensing strictly inside the strong-field cavity (b < 6.4 Rs)
  // Using true deflected sky direction without radial reverse-warp avoids any outer bubble silhouette
  // and keeps background archived orbit rings 100% intact.
  vec3 lensedSky = uBaseCol * 0.08;
  float lensAlpha = 0.0;
  if (!hole && diskAlpha < 0.992 && uUseSkyCube > 0.5 && bRs < 6.4) {
    vec3 velNorm = normalize(vel);
    vec3 rdLens = normalize(uBhX * velNorm.x + uBhY * velNorm.y + uBhZ * velNorm.z);
    float deflect = length(rdLens - rdWorld);
    float cavityMask = 1.0 - smoothstep(2.85, 6.4, bRs);
    float deflectMask = smoothstep(0.20, 0.78, deflect);
    lensAlpha = cavityMask * cavityMask * deflectMask * edgeFade * 0.92;
    if (lensAlpha > 0.004) {
      lensedSky = skyLight(texture(uSkyCube, rdLens), rdLens);
    }
  }

  // Unpremultiplied filmic tone-mapping exclusively on physical disk radiance so faint outer wisps
  // dissolve smoothly into the sRGB canvas with zero gamma-lifted gray halo
  float effDiskAlpha = clamp(diskAlpha * edgeFade, 0.0, 1.0);
  vec3 diskSurfLin = diskLin / max(diskAlpha, 0.025);
  vec3 diskSurfSrgb = pow(max(1.0 - exp(-diskSurfLin * 1.12), vec3(0.0)), vec3(1.0 / 2.2));
  vec3 premulDisk = diskSurfSrgb * effDiskAlpha;

  // Sub-pixel anti-aliased event horizon shadow (matches exact analytical capture radius at any r0)
  float shadowEdge = hole
    ? 1.0
    : 1.0 - smoothstep(bCrit - bFw * 0.45, bCrit + bFw * 0.75, bRs);
  shadowEdge *= 1.0 - smoothstep(0.88, 0.995, pLen);

  vec3 voidCol = uBaseCol * 0.022;
  float bgOcc = max(shadowEdge, lensAlpha);
  vec3 bgCol = mix(lensedSky, voidCol, clamp(shadowEdge / max(bgOcc, 1e-4), 0.0, 1.0));

  float outAlpha = 1.0 - (1.0 - effDiskAlpha) * (1.0 - bgOcc);
  vec3 outPremul = premulDisk + (1.0 - effDiskAlpha) * bgOcc * bgCol;

  // Restrained gravitational capture / singularity feedback hairline while dragging planets
  if (uPull > 0.01 || uDanger > 0.01) {
    float capW = max(0.075, bFw * 1.35);
    float capD = (bRs - 11.2) / capW;
    float captureRing = exp(-capD * capD) * (uPull * 0.28 + uDanger * 0.16);
    float dangerD = (bRs - (bCrit + 0.16)) / max(0.085, bFw * 1.5);
    float dangerRing = exp(-dangerD * dangerD) * uDanger * 0.48;
    float ringEnergy = (captureRing + dangerRing) * edgeFade;
    vec3 ringCol = mix(uWarmCol, vec3(0.88, 0.34, 0.38), uDanger);
    outPremul += ringCol * ringEnergy;
    outAlpha = clamp(outAlpha + ringEnergy * 0.48, 0.0, 1.0);
  }

  // Subtle 8-bit dither only on visible pixels to keep dark gradients band-free
  if (outAlpha > 0.01) {
    float dither = (hash13(vec3(gl_FragCoord.xy, fract(uTime) * 91.0)) - 0.5) / 255.0;
    outPremul = max(outPremul + dither * outAlpha, vec3(0.0));
  }

  float finalOpacity = clamp(uOpacity, 0.0, 1.0);
  outPremul *= finalOpacity;
  outAlpha *= finalOpacity;

  if (outAlpha <= 0.001) discard;
  fragColor = vec4(outPremul, clamp(outAlpha, 0.0, 1.0));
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
uniform vec2 uStretch;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform vec4 uStarParams;

${STELLAR_SURFACE_GLSL}

void main() {
  vec2 p = vLocal;
  float r = length(p);
  if (uMode != 1 && r > 1.0) discard;

  if (uMode == 0) {
    float core = exp(-r * r * 30.0);
    float inner = exp(-r * r * 8.2) * 0.82;
    float nebula = exp(-r * r * 2.5) * 0.28 * (1.0 - smoothstep(0.65, 1.0, r));
    float spH = exp(-abs(p.y) * 38.0) * exp(-abs(p.x) * 3.9) * 0.44;
    float spV = exp(-abs(p.x) * 38.0) * exp(-abs(p.y) * 3.9) * 0.44;
    float spike = (spH + spV) * (1.0 - smoothstep(0.55, 0.96, r));

    bool isLounge = uFlags > 1.2 && uFlags < 1.8;
    float loungeExtra = 0.0;
    if (isLounge) {
      float ang = uTime * 0.35;
      vec2 o1 = vec2(cos(ang), sin(ang)) * 0.16;
      vec2 o2 = -o1;
      loungeExtra = exp(-dot(p - o1, p - o1) * 42.0) * 0.72 + exp(-dot(p - o2, p - o2) * 42.0) * 0.65;
    }

    vec3 hotCore = mix(uColor * 1.15, vec3(0.98, 0.97, 0.95), clamp(core * 0.54, 0.0, 1.0));
    float energy = (core * 1.28 + inner + nebula + spike + loungeExtra) * (1.0 + uPulse * 0.22);
    vec3 classicRgb = hotCore * energy;
    float classicOcc = clamp(core * 0.52, 0.0, 0.80);

    float volBlend = clamp(uStarParams.x, 0.0, 1.0);
    if (volBlend <= 0.005) {
      fragColor = vec4(classicRgb * uAlpha, clamp(classicOcc * uAlpha, 0.0, 0.80));
      return;
    }

    float bodyR = clamp(uStarParams.y, 0.14, 0.58);
    float starSeed = uStarParams.z;
    float detailLod = clamp(uStarParams.w, 0.0, 1.0);

    // The loop bound is uniform across the quad. Keep a single photosphere
    // routine for a solitary star and both members of a lounge binary.
    vec2 center = vec2(0.0);
    float depth = 0.0;
    if (isLounge) {
      vec3 orbU = normalize(vec3(0.92, 0.24, -0.30));
      vec3 orbV = normalize(vec3(0.20, 0.26, 0.94));
      float angle = uTime * 0.34;
      vec3 rel = (orbU * cos(angle) + orbV * sin(angle)) * (bodyR * 0.94);
      center = vec2(dot(rel, uCamRight), dot(rel, uCamUp));
      depth = dot(rel, uCamFwd);
    }

    vec4 vol = vec4(0.0);
    int count = isLounge ? 2 : 1;
    for (int i = 0; i < count; i++) {
      // Back to front. Alpha is photosphere coverage, the corona adds light.
      bool second = isLounge && ((i == 0) != (depth > 0.0));
      vec4 star = evalVolumetricStar(
        p + (second ? center : -center),
        r,
        bodyR * (second ? 0.40 : (isLounge ? 0.52 : 1.0)),
        second ? mix(uAccent, uColor, 0.30) : uColor,
        second ? uColor : uAccent,
        second ? starSeed + 37.3 : starSeed,
        detailLod,
        second ? uTime * 1.15 : uTime,
        uPulse
      );
      vol = star + vol * (1.0 - star.a);
    }
    if (isLounge) {
      vec2 ba = -2.0 * center;
      float proj = clamp(dot(p - center, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
      float d = length(p - center - ba * proj);
      float bridge = exp(-d * d / max(bodyR * bodyR * 0.09, 1e-4)) *
        sin(proj * 3.14159) * 0.20 * (1.0 - vol.a * 0.7);
      vol.rgb += mix(uColor, uAccent, 0.5) * bridge;
    }

    // Preserve a restrained hint of optical diffraction spike so volumetric stars harmonize with the Apsis starfield
    vec3 subtleSpike = mix(uColor, vec3(0.98, 0.97, 0.95), 0.36) * spike * 0.24 * (1.0 + uPulse * 0.16);
    vol.rgb += subtleSpike * (1.0 - vol.a) * (1.0 - detailLod);

    vec3 outRgb = mix(classicRgb, vol.rgb, volBlend) * uAlpha;
    float outOcc = clamp(mix(classicOcc, vol.a, volBlend) * uAlpha, 0.0, 0.99);
    fragColor = vec4(outRgb, outOcc);
    return;
  }

  if (uMode == 1) {
    float stretchAmt = length(uStretch);
    if (stretchAmt > 0.001) {
      vec2 sDir = uStretch / stretchAmt;
      vec2 sPerp = vec2(-sDir.y, sDir.x);
      float along = dot(p, sDir) / (1.0 + stretchAmt);
      float across = dot(p, sPerp) * (1.0 + stretchAmt * 0.48);
      p = sDir * along + sPerp * across;
      r = length(p);
    }
    if (r > 1.0) discard;

    float bodyR = ${ATLAS_PLANET_BODY_LOCAL_R};
    vec2 sp = p / bodyR;
    float sr2 = dot(sp, sp);
    float edgeWidth = max(0.0001, fwidth(sr2));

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
      // The analytic planet remains in use while the shared terrain is being baked.
      vec3 L = uLightDir;
      float mu = dot(N, L);
      float diff = smoothstep(-0.12, 0.65, mu);
      float transit = smoothstep(0.42, 1.0, -L.z);
      float fres = pow(1.0 - max(dot(N, V), 0.0), 2.35);
      float spec = pow(max(0.0, reflect(-L, N).z), 14.0) * diff * 0.44;

      vec3 deepCore = uColor * (0.14 - 0.11 * transit) + vec3(0.009, 0.027, 0.065);
      vec3 litBody = mix(deepCore, uColor * 0.92, diff * 0.78);
      vec3 rimCol = mix(uColor, vec3(0.34, 0.68, 1.0), 0.38 + 0.62 * transit);
      vec3 sphereCol = litBody + rimCol * fres * 0.96 + vec3(0.96, 0.97, 1.0) * spec;

      float edgeAA = 1.0 - smoothstep(1.0 - edgeWidth, 1.0, sr2);
      outRgb = mix(outRgb, sphereCol, edgeAA);
      outA = max(outA, edgeAA);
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

// Pass 1.5: Instanced GPU analytical-AA 3D orbital rings (solid & dashed, zero Canvas 2D stroke overhead)
const ORBIT_VERT_SRC = `#version 300 es
in vec2 aCorner;
in vec2 aP0;
in vec2 aP1;
in vec4 aColor;
in vec4 aStyle;
out float vPerp;
out float vHalfW;
out float vDashPos;
out float vDashOn;
out float vDashPeriod;
out vec4 vColor;
uniform vec2 uRes;
uniform float uPxCss;
void main() {
  vec2 dir = aP1 - aP0;
  float segLen = length(dir);
  if (segLen < 0.05 || aColor.a <= 0.001) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 u = dir / segLen;
  vec2 n = vec2(-u.y, u.x);
  float halfW = aStyle.x * 0.5;
  float halfQuad = halfW + max(0.75, uPxCss);
  float along = (aCorner.x * 0.5 + 0.5) * segLen;
  float perp = aCorner.y * halfQuad;
  vec2 cssPos = aP0 + u * along + n * perp;
  vec2 ndc = vec2((cssPos.x / uRes.x) * 2.0 - 1.0, 1.0 - (cssPos.y / uRes.y) * 2.0);
  vPerp = perp;
  vHalfW = halfW;
  vDashPos = aStyle.w + along;
  vDashOn = aStyle.y;
  vDashPeriod = aStyle.z;
  vColor = aColor;
  gl_Position = vec4(ndc, 0.0, 1.0);
}`

const ORBIT_FRAG_SRC = `#version 300 es
precision highp float;
in float vPerp;
in float vHalfW;
in float vDashPos;
in float vDashOn;
in float vDashPeriod;
in vec4 vColor;
out vec4 fragColor;
uniform float uPxCss;
void main() {
  float px = max(uPxCss, 0.5);
  float cov = clamp((vHalfW + 0.5 * px - abs(vPerp)) / px, 0.0, 1.0);
  if (cov <= 0.001) discard;
  float dashCov = 1.0;
  if (vDashPeriod > 0.5) {
    float halfDash = vDashOn * 0.5;
    float shifted = vDashPos - halfDash + vDashPeriod * 0.5;
    float distCenter = abs(mod(shifted, vDashPeriod) - vDashPeriod * 0.5);
    dashCov = clamp((halfDash + 0.5 * px - distCenter) / px, 0.0, 1.0);
    if (dashCov <= 0.001) discard;
  }
  float outA = vColor.a * cov * dashCov;
  if (outA <= 0.001) discard;
  fragColor = vec4(vColor.rgb * outA, outA);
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
  readonly orbitSegments?: Float32Array
  readonly orbitSegmentCount?: number
  /** When `false`, reuses the previously uploaded GPU orbit VBO without calling `bufferSubData`. */
  readonly orbitSegmentsDirty?: boolean
}

export interface AtlasCosmosRenderer {
  readonly isWebGLReady: () => boolean
  /** True when the GPU instanced orbit-ring pass is active (caller can skip Canvas 2D orbit stroking). */
  readonly hasOrbitPass: () => boolean
  /** Renders the frame via WebGL2 (or own 2D fallback); returns `false` if context is lost/unavailable so caller can paint 2D fallback onto HUD canvas. */
  readonly render: (input: AtlasWebGLFrameInput) => boolean
  /** On-demand frame capture for FLIP spatial zoom transitions (avoids keeping `preserveDrawingBuffer: true`). */
  readonly captureDataUrl: (input: AtlasWebGLFrameInput) => string | null
  readonly dispose: () => void
}

interface GlResources {
  readonly gl: WebGL2RenderingContext
  readonly skyBakeProg: WebGLProgram | null
  readonly skySampleProg: WebGLProgram | null
  skyDirectProg: WebGLProgram | null
  skyDirectFailed: boolean
  readonly stellarField: WebGLTexture
  readonly skyCubeTex: WebGLTexture | null
  readonly skyBakeFbo: WebGLFramebuffer | null
  skyBakedPaletteKey: string | null
  skyCubeFailed: boolean
  readonly orbitProg: WebGLProgram | null
  readonly bhProg: WebGLProgram
  readonly bodyProg: WebGLProgram
  readonly dustProg: WebGLProgram
  readonly quadBuf: WebGLBuffer
  readonly dustInstBuf: WebGLBuffer
  readonly orbitInstBuf: WebGLBuffer | null
  readonly dustInstBufBytes: number
  readonly orbitInstBufBytes: number
  readonly streamUsage: number
  orbitUploadedOnce: boolean
  readonly quadVao: WebGLVertexArrayObject
  readonly dustVao: WebGLVertexArrayObject
  readonly orbitVao: WebGLVertexArrayObject | null
  readonly dustData: Float32Array
  readonly skyBakeU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly skySampleU: Readonly<Record<string, WebGLUniformLocation | null>>
  skyDirectU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly orbitU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly bhU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly bodyU: Readonly<Record<string, WebGLUniformLocation | null>>
  readonly dustU: Readonly<Record<string, WebGLUniformLocation | null>>
}

const SKY_DIRECT_UNIFORM_NAMES = [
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
] as const

function setFieldSampler(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  gl.useProgram(program)
  gl.uniform1i(gl.getUniformLocation(program, 'uField'), 1)
  gl.useProgram(null)
}

function ensureSkyDirectProgram(res: GlResources): WebGLProgram | null {
  if (res.skyDirectProg) return res.skyDirectProg
  if (res.skyDirectFailed) return null
  const prog = linkDirectSky(res.gl)
  if (!prog) {
    res.skyDirectFailed = true
    return null
  }
  setFieldSampler(res.gl, prog)
  res.skyDirectProg = prog
  res.skyDirectU = buildUniformMap(res.gl, prog, SKY_DIRECT_UNIFORM_NAMES)
  return prog
}

function paletteKeyOf(p: AtlasSkyPalette): string {
  return [
    ...p.bgTop,
    ...p.bgBot,
    ...p.nebA,
    ...p.nebB,
    ...p.nebWarm,
  ]
    .map(v => v.toFixed(4))
    .join(',')
}

// Queue independent programs together so ANGLE can compile them in parallel.
// LINK_STATUS covers both shaders. Querying COMPILE_STATUS after each shader
// would serialize the queue; still wait for all core passes before first paint.
function queueProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER)
  const fs = gl.createShader(gl.FRAGMENT_SHADER)
  const prog = gl.createProgram()
  if (!prog || !vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    if (prog) gl.deleteProgram(prog)
    return null
  }
  gl.shaderSource(vs, vsSrc)
  gl.compileShader(vs)
  gl.shaderSource(fs, fsSrc)
  gl.compileShader(fs)
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  return prog
}

function linked(gl: WebGL2RenderingContext, prog: WebGLProgram | null): WebGLProgram | null {
  if (prog && !gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

function linkDirectSky(gl: WebGL2RenderingContext): WebGLProgram | null {
  return linked(gl, queueProgram(gl, SKY_VERT_SRC, SKY_DIRECT_FRAG_SRC))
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
    // All passes use analytical fragment-shader anti-aliasing; disabling hardware MSAA,
    // depth, and stencil eliminates redundant fullscreen ANGLE resolve copies on every frame.
    gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    })
  } catch {
    return null
  }
  if (!gl) return null

  const bh = queueProgram(gl, BH_VERT_SRC, BH_FRAG_SRC)
  const body = queueProgram(gl, BODY_VERT_SRC, BODY_FRAG_SRC)
  const dust = queueProgram(gl, DUST_VERT_SRC, DUST_FRAG_SRC)
  const orbit = queueProgram(gl, ORBIT_VERT_SRC, ORBIT_FRAG_SRC)
  const skyBake = queueProgram(gl, SKY_VERT_SRC, SKY_BAKE_FRAG_SRC)
  const skySample = queueProgram(gl, SKY_VERT_SRC, SKY_SAMPLE_FRAG_SRC)
  const bhProg = linked(gl, bh)
  const bodyProg = linked(gl, body)
  const dustProg = linked(gl, dust)
  let orbitProg = linked(gl, orbit)
  let skyBakeProg = linked(gl, skyBake)
  let skySampleProg = linked(gl, skySample)
  if (!bhProg || !bodyProg || !dustProg) {
    for (const program of [bhProg, bodyProg, dustProg, orbitProg, skyBakeProg, skySampleProg]) {
      if (program) gl.deleteProgram(program)
    }
    return null
  }
  let skyCubeTex: WebGLTexture | null = null
  let skyBakeFbo: WebGLFramebuffer | null = null

  if (
    skyBakeProg &&
    skySampleProg &&
    typeof gl.createTexture === 'function' &&
    typeof gl.createFramebuffer === 'function' &&
    typeof gl.framebufferTexture2D === 'function'
  ) {
    skyCubeTex = gl.createTexture()
    skyBakeFbo = gl.createFramebuffer()
    if (skyCubeTex && skyBakeFbo) {
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, skyCubeTex)
      for (let face = 0; face < 6; face += 1) {
        gl.texImage2D(
          gl.TEXTURE_CUBE_MAP_POSITIVE_X + face,
          0,
          gl.RGBA8,
          SKY_CUBE_SIZE,
          SKY_CUBE_SIZE,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        )
      }
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      if (typeof gl.TEXTURE_WRAP_R === 'number') {
        gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE)
      }
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, null)
    } else {
      if (skyCubeTex) gl.deleteTexture(skyCubeTex)
      if (skyBakeFbo) gl.deleteFramebuffer(skyBakeFbo)
      skyCubeTex = null
      skyBakeFbo = null
      gl.deleteProgram(skyBakeProg)
      gl.deleteProgram(skySampleProg)
      skyBakeProg = null
      skySampleProg = null
    }
  } else {
    if (skyBakeProg) gl.deleteProgram(skyBakeProg)
    if (skySampleProg) gl.deleteProgram(skySampleProg)
    skyBakeProg = null
    skySampleProg = null
  }

  // Defer compiling the heavy procedural `skyDirectProg` fallback unless cubemap baking is unavailable
  let skyDirectProg: WebGLProgram | null = null
  let skyDirectU: Readonly<Record<string, WebGLUniformLocation | null>> = {}
  if (!skyBakeProg || !skySampleProg || !skyCubeTex || !skyBakeFbo) {
    skyDirectProg = linkDirectSky(gl)
    if (!skyDirectProg) {
      if (orbitProg) gl.deleteProgram(orbitProg)
      gl.deleteProgram(bhProg)
      gl.deleteProgram(bodyProg)
      gl.deleteProgram(dustProg)
      return null
    }
    skyDirectU = buildUniformMap(gl, skyDirectProg, SKY_DIRECT_UNIFORM_NAMES)
  }

  const quadBuf = gl.createBuffer()
  const dustInstBuf = gl.createBuffer()
  const quadVao = gl.createVertexArray()
  const dustVao = gl.createVertexArray()
  const stellarField = gl.createTexture?.()
  if (!quadBuf || !dustInstBuf || !quadVao || !dustVao || !stellarField) {
    if (stellarField) gl.deleteTexture(stellarField)
    if (skyDirectProg) gl.deleteProgram(skyDirectProg)
    if (skyBakeProg) gl.deleteProgram(skyBakeProg)
    if (skySampleProg) gl.deleteProgram(skySampleProg)
    if (skyCubeTex) gl.deleteTexture(skyCubeTex)
    if (skyBakeFbo) gl.deleteFramebuffer(skyBakeFbo)
    if (orbitProg) gl.deleteProgram(orbitProg)
    gl.deleteProgram(bhProg)
    gl.deleteProgram(bodyProg)
    gl.deleteProgram(dustProg)
    if (quadBuf) gl.deleteBuffer(quadBuf)
    if (dustInstBuf) gl.deleteBuffer(dustInstBuf)
    if (quadVao) gl.deleteVertexArray(quadVao)
    if (dustVao) gl.deleteVertexArray(dustVao)
    return null
  }

  uploadStellarField(gl, stellarField)
  setFieldSampler(gl, bodyProg)
  setFieldSampler(gl, bhProg)
  if (skyBakeProg) setFieldSampler(gl, skyBakeProg)
  if (skyDirectProg) setFieldSampler(gl, skyDirectProg)

  let orbitInstBuf: WebGLBuffer | null = null
  let orbitVao: WebGLVertexArrayObject | null = null
  if (orbitProg) {
    orbitInstBuf = gl.createBuffer()
    orbitVao = gl.createVertexArray()
    if (!orbitInstBuf || !orbitVao) {
      if (orbitInstBuf) gl.deleteBuffer(orbitInstBuf)
      if (orbitVao) gl.deleteVertexArray(orbitVao)
      gl.deleteProgram(orbitProg)
      orbitInstBuf = null
      orbitVao = null
      orbitProg = null
    }
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

  const dustData = new Float32Array(MAX_DUST_INSTANCES * 8)
  const dustInstBufBytes = dustData.byteLength
  const orbitInstBufBytes = ATLAS_MAX_ORBIT_SEGMENTS * ATLAS_ORBIT_SEGMENT_STRIDE * 4
  const streamUsage = gl.STREAM_DRAW ?? gl.DYNAMIC_DRAW

  gl.bindVertexArray(dustVao)
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  const locCorner = gl.getAttribLocation(dustProg, 'aCorner')
  if (locCorner >= 0) {
    gl.enableVertexAttribArray(locCorner)
    gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, 0, 0)
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, dustInstBuf)
  gl.bufferData(gl.ARRAY_BUFFER, dustInstBufBytes, streamUsage)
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

  if (orbitProg && orbitVao && orbitInstBuf) {
    gl.bindVertexArray(orbitVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
    const locOCorner = gl.getAttribLocation(orbitProg, 'aCorner')
    if (locOCorner >= 0) {
      gl.enableVertexAttribArray(locOCorner)
      gl.vertexAttribPointer(locOCorner, 2, gl.FLOAT, false, 0, 0)
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, orbitInstBuf)
    gl.bufferData(gl.ARRAY_BUFFER, orbitInstBufBytes, streamUsage)
    const orbitStrideBytes = ATLAS_ORBIT_SEGMENT_STRIDE * 4
    const locOP0 = gl.getAttribLocation(orbitProg, 'aP0')
    const locOP1 = gl.getAttribLocation(orbitProg, 'aP1')
    const locOCol = gl.getAttribLocation(orbitProg, 'aColor')
    const locOStyle = gl.getAttribLocation(orbitProg, 'aStyle')
    if (locOP0 >= 0) {
      gl.enableVertexAttribArray(locOP0)
      gl.vertexAttribPointer(locOP0, 2, gl.FLOAT, false, orbitStrideBytes, 0)
      gl.vertexAttribDivisor(locOP0, 1)
    }
    if (locOP1 >= 0) {
      gl.enableVertexAttribArray(locOP1)
      gl.vertexAttribPointer(locOP1, 2, gl.FLOAT, false, orbitStrideBytes, 8)
      gl.vertexAttribDivisor(locOP1, 1)
    }
    if (locOCol >= 0) {
      gl.enableVertexAttribArray(locOCol)
      gl.vertexAttribPointer(locOCol, 4, gl.FLOAT, false, orbitStrideBytes, 16)
      gl.vertexAttribDivisor(locOCol, 1)
    }
    if (locOStyle >= 0) {
      gl.enableVertexAttribArray(locOStyle)
      gl.vertexAttribPointer(locOStyle, 4, gl.FLOAT, false, orbitStrideBytes, 32)
      gl.vertexAttribDivisor(locOStyle, 1)
    }
    gl.bindVertexArray(null)
  }

  return {
    gl,
    skyBakeProg,
    skySampleProg,
    skyDirectProg,
    skyDirectFailed: false,
    stellarField,
    skyCubeTex,
    skyBakeFbo,
    skyBakedPaletteKey: null,
    skyCubeFailed: false,
    orbitProg,
    bhProg,
    bodyProg,
    dustProg,
    quadBuf,
    dustInstBuf,
    orbitInstBuf,
    dustInstBufBytes,
    orbitInstBufBytes,
    streamUsage,
    orbitUploadedOnce: false,
    quadVao,
    dustVao,
    orbitVao,
    dustData,
    skyBakeU: skyBakeProg
      ? buildUniformMap(gl, skyBakeProg, [
          'uFace',
          'uBgTop',
          'uBgBot',
          'uNebA',
          'uNebB',
          'uNebWarm',
        ])
      : {},
    skySampleU: skySampleProg
      ? buildUniformMap(gl, skySampleProg, [
          'uCamRight',
          'uCamUp',
          'uCamFwd',
          'uAspect',
          'uTanHalfFov',
          'uTime',
          'uSkyCube',
        ])
      : {},
    skyDirectU,
    orbitU: orbitProg ? buildUniformMap(gl, orbitProg, ['uRes', 'uPxCss']) : {},
    bhU: buildUniformMap(gl, bhProg, [
      'uCenterNdc',
      'uHalfSizeNdc',
      'uCamPos',
      'uCamRight',
      'uCamUp',
      'uCamFwd',
      'uAspect',
      'uTanHalfFov',
      'uBhPos',
      'uBhRs',
      'uBhX',
      'uBhY',
      'uBhZ',
      'uTime',
      'uPull',
      'uDanger',
      'uHover',
      'uSteps',
      'uUseSkyCube',
      'uSkyCube',
      'uBaseCol',
      'uWarmCol',
      'uOpacity',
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
      'uStretch',
      'uCamRight',
      'uCamUp',
      'uCamFwd',
      'uStarParams',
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

function bakeSkyCubemapIfNeeded(res: GlResources, skyPalette: AtlasSkyPalette): boolean {
  const { gl, skyBakeProg, skySampleProg, skyCubeTex, skyBakeFbo, quadVao, skyBakeU } = res
  if (res.skyCubeFailed || !skyBakeProg || !skySampleProg || !skyCubeTex || !skyBakeFbo) {
    return false
  }
  const nextKey = paletteKeyOf(skyPalette)
  if (res.skyBakedPaletteKey === nextKey) return true

  gl.bindFramebuffer(gl.FRAMEBUFFER, skyBakeFbo)
  gl.disable(gl.BLEND)
  gl.disable(gl.DEPTH_TEST)
  gl.viewport(0, 0, SKY_CUBE_SIZE, SKY_CUBE_SIZE)
  gl.useProgram(skyBakeProg)
  gl.bindVertexArray(quadVao)
  gl.uniform3fv(skyBakeU.uBgTop ?? null, skyPalette.bgTop)
  gl.uniform3fv(skyBakeU.uBgBot ?? null, skyPalette.bgBot)
  gl.uniform3fv(skyBakeU.uNebA ?? null, skyPalette.nebA)
  gl.uniform3fv(skyBakeU.uNebB ?? null, skyPalette.nebB)
  gl.uniform3fv(skyBakeU.uNebWarm ?? null, skyPalette.nebWarm)

  let ok = true
  for (let face = 0; face < 6; face += 1) {
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_CUBE_MAP_POSITIVE_X + face,
      skyCubeTex,
      0,
    )
    // Check completeness once on face 0 (all 6 cubemap faces share identical format & dimensions)
    // so faces 1..5 stream without 5 redundant synchronous GPU pipeline flushes.
    if (
      face === 0 &&
      typeof gl.checkFramebufferStatus === 'function' &&
      gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
    ) {
      ok = false
      break
    }
    gl.uniform1i(skyBakeU.uFace ?? null, face)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  if (ok) {
    res.skyBakedPaletteKey = nextKey
  } else {
    // Latch failure for this GL resource lifetime so we never stall per-frame on incomplete FBOs
    // (automatically cleared if WebGL context restores and rebuilds GlResources).
    res.skyCubeFailed = true
    res.skyBakedPaletteKey = null
  }
  return ok
}

function disposeGlResources(res: GlResources | null): void {
  if (!res) return
  const { gl } = res
  try {
    // Deleting a bound program only flags it for later deletion. The last draw may
    // still be using the analytic fallback if we close during surface warm-up.
    gl.useProgram(null)
    gl.deleteVertexArray(res.quadVao)
    gl.deleteVertexArray(res.dustVao)
    if (res.orbitVao) gl.deleteVertexArray(res.orbitVao)
    gl.deleteBuffer(res.quadBuf)
    gl.deleteBuffer(res.dustInstBuf)
    if (res.orbitInstBuf) gl.deleteBuffer(res.orbitInstBuf)
    gl.deleteTexture(res.stellarField)
    if (res.skyCubeTex) gl.deleteTexture(res.skyCubeTex)
    if (res.skyBakeFbo) gl.deleteFramebuffer(res.skyBakeFbo)
    if (res.skyBakeProg) gl.deleteProgram(res.skyBakeProg)
    if (res.skySampleProg) gl.deleteProgram(res.skySampleProg)
    if (res.skyDirectProg) gl.deleteProgram(res.skyDirectProg)
    if (res.orbitProg) gl.deleteProgram(res.orbitProg)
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

  const chrome = readLiveAtlasCanvasTheme(ctx.canvas ?? null).chrome

  for (const item of drawList) {
    const sx = (item.ndcX * 0.5 + 0.5) * w
    const sy = (0.5 - item.ndcY * 0.5) * h
    if (item.kind === 'blackhole') {
      // Skip bottom-right localized edge portal in 2D fallback so it never double-draws over CSS `.edgePortal`
      if (item.localBasis !== undefined) continue
      const r = Math.max(12, item.pxR * 0.45)
      const op = item.opacity ?? 1
      const danger = item.dangerOverride ?? input.bhDanger
      const diskCol: readonly [number, number, number] =
        danger > 0.35 ? chrome.dangerRed : warmRgb
      // Honor projected 3D accretion-disk normal tilt so the fallback ellipse matches BH_NORMAL
      const diskRot = Math.atan2(-item.nScreen[1], item.nScreen[0]) - Math.PI * 0.5
      ctx.beginPath()
      ctx.ellipse(sx, sy, r * 1.9, Math.max(4, r * item.diskTilt * 0.9), diskRot, 0, Math.PI * 2)
      ctx.strokeStyle = formatCanvasRgba(diskCol, 0.55 * op)
      ctx.lineWidth = 2.4
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(sx, sy, r * 0.55, 0, Math.PI * 2)
      ctx.fillStyle = formatCanvasRgba(chrome.deepVoid, 0.96 * op)
      ctx.fill()
      ctx.strokeStyle = formatCanvasRgba(diskCol, 0.72 * op)
      ctx.lineWidth = 1.2
      ctx.stroke()
    } else if (item.mode === 2) {
      // Artifact Moons: preserve shape cues matching the WebGL2 shader (diamond / media frame / cluster / code pip)
      const r = Math.max(4, item.pxR * 0.44)
      ctx.fillStyle = formatCanvasRgba(item.col, item.alpha * 0.92)
      ctx.strokeStyle = formatCanvasRgba(
        item.pulse > 0.25 ? item.accent : item.col,
        Math.min(1, item.alpha * (item.pulse > 0.25 ? 0.95 : 0.72)),
      )
      ctx.lineWidth = item.pulse > 0.25 ? 1.6 : 1.15
      if (item.flags > 3.0 && item.flags < 4.0) {
        // Artifact diamond
        ctx.beginPath()
        ctx.moveTo(sx, sy - r)
        ctx.lineTo(sx + r, sy)
        ctx.lineTo(sx, sy + r)
        ctx.lineTo(sx - r, sy)
        if (typeof ctx.closePath === 'function') ctx.closePath()
        ctx.fill()
        ctx.stroke()
      } else if (item.flags >= 4.0) {
        // Image / video media frame
        const half = r * 0.88
        ctx.beginPath()
        ctx.moveTo(sx - half, sy - half)
        ctx.lineTo(sx + half, sy - half)
        ctx.lineTo(sx + half, sy + half)
        ctx.lineTo(sx - half, sy + half)
        if (typeof ctx.closePath === 'function') ctx.closePath()
        ctx.fill()
        ctx.stroke()
      } else if (item.flags > 2.0 && item.flags <= 3.0) {
        // Overflow cluster ring
        ctx.beginPath()
        ctx.arc(sx, sy, r * 0.95, 0, Math.PI * 2)
        if (typeof ctx.setLineDash === 'function') ctx.setLineDash([2.5, 2.5])
        ctx.stroke()
        if (typeof ctx.setLineDash === 'function') ctx.setLineDash([])
        ctx.beginPath()
        ctx.arc(sx, sy, Math.max(2, r * 0.42), 0, Math.PI * 2)
        ctx.fill()
      } else {
        // Code / document moon circle with bright core
        ctx.beginPath()
        ctx.arc(sx, sy, r * 0.85, 0, Math.PI * 2)
        ctx.fill()
        ctx.stroke()
      }
    } else {
      const volBlend = item.mode === 0 ? (item.starParams?.[0] ?? 0) : 0
      if (item.mode === 0 && volBlend > 0.2) {
        const bodyR = Math.max(5, item.pxR * (item.starParams?.[1] ?? 0.3))
        const corona = ctx.createRadialGradient(sx, sy, bodyR * 0.75, sx, sy, item.pxR * 0.92)
        corona.addColorStop(0, formatCanvasRgba(item.col, item.alpha * 0.62 * volBlend))
        corona.addColorStop(1, formatCanvasRgba(item.col, 0))
        ctx.fillStyle = corona
        ctx.beginPath()
        ctx.arc(sx, sy, item.pxR * 0.92, 0, Math.PI * 2)
        ctx.fill()

        const sphere = ctx.createRadialGradient(sx, sy, 0, sx, sy, bodyR)
        sphere.addColorStop(0, formatCanvasRgba([0.98, 0.98, 0.96], item.alpha))
        sphere.addColorStop(0.68, formatCanvasRgba(item.col, item.alpha * 0.96))
        sphere.addColorStop(1, formatCanvasRgba(item.col, item.alpha * 0.72))
        ctx.fillStyle = sphere
        ctx.beginPath()
        ctx.arc(sx, sy, bodyR, 0, Math.PI * 2)
        ctx.fill()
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
  }
  ctx.restore()
}

/**
 * Creates a self-contained WebGL2 3D Star Atlas renderer with context-loss recovery,
 * Canvas 2D graceful fallback, and zero external dependencies.
 */
export function createAtlasCosmosRenderer(
  canvas: HTMLCanvasElement,
  options?: {
    readonly onContextStateChange?: () => void
    readonly onSurfaceReady?: () => void
    readonly canBakeSurface?: () => boolean
  },
): AtlasCosmosRenderer {
  let resources: GlResources | null = initGlResources(canvas)
  let surface: AtlasPlanetSurface | null = null
  let fallback2d: CanvasRenderingContext2D | null =
    resources === null ? canvas.getContext('2d') : null
  let contextLost = false
  let disposed = false

  const onContextLost = (event: Event): void => {
    event.preventDefault()
    contextLost = true
    surface?.dispose()
    surface = null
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

  const renderFrame = (input: AtlasWebGLFrameInput): boolean => {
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

    const {
      gl,
      skySampleProg,
      skyCubeTex,
      orbitProg,
      bhProg,
      bodyProg,
      dustProg,
      quadVao,
      dustVao,
      orbitVao,
      dustInstBuf,
      orbitInstBuf,
      dustInstBufBytes,
      orbitInstBufBytes,
      streamUsage,
      dustData,
    } = resources
    const { skySampleU, orbitU, bhU, bodyU, dustU } = resources
    const { camBasis, skyPalette, baseRgb, warmRgb, timeSec, reducedMotion, bhPull, bhDanger } =
      input
    const animTime = reducedMotion ? 0 : timeSec
    const aspect = w / Math.max(1, h)

    // Pass 1: EVE 360° Skybox — O(1) baked hardware cubemap lookup (baked once per theme palette)
    const hasBakedCube = bakeSkyCubemapIfNeeded(resources, skyPalette)

    gl.viewport(0, 0, pw, ph)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)

    if (hasBakedCube && skySampleProg && skyCubeTex) {
      gl.useProgram(skySampleProg)
      gl.bindVertexArray(quadVao)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, skyCubeTex)
      gl.uniform1i(skySampleU.uSkyCube ?? null, 0)
      gl.uniform3fv(skySampleU.uCamRight ?? null, camBasis.camRight)
      gl.uniform3fv(skySampleU.uCamUp ?? null, camBasis.camUp)
      gl.uniform3fv(skySampleU.uCamFwd ?? null, camBasis.camFwd)
      gl.uniform1f(skySampleU.uAspect ?? null, aspect)
      gl.uniform1f(skySampleU.uTanHalfFov ?? null, TAN_HALF_FOV)
      gl.uniform1f(skySampleU.uTime ?? null, animTime)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, null)
    } else {
      const directProg = ensureSkyDirectProgram(resources)
      if (directProg) {
        const { skyDirectU } = resources
        gl.useProgram(directProg)
        gl.bindVertexArray(quadVao)
        gl.uniform3fv(skyDirectU.uCamRight ?? null, camBasis.camRight)
        gl.uniform3fv(skyDirectU.uCamUp ?? null, camBasis.camUp)
        gl.uniform3fv(skyDirectU.uCamFwd ?? null, camBasis.camFwd)
        gl.uniform1f(skyDirectU.uAspect ?? null, aspect)
        gl.uniform1f(skyDirectU.uTanHalfFov ?? null, TAN_HALF_FOV)
        gl.uniform1f(skyDirectU.uTime ?? null, animTime)
        gl.uniform3fv(skyDirectU.uBgTop ?? null, skyPalette.bgTop)
        gl.uniform3fv(skyDirectU.uBgBot ?? null, skyPalette.bgBot)
        gl.uniform3fv(skyDirectU.uNebA ?? null, skyPalette.nebA)
        gl.uniform3fv(skyDirectU.uNebB ?? null, skyPalette.nebB)
        gl.uniform3fv(skyDirectU.uNebWarm ?? null, skyPalette.nebWarm)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }
    }

    // Unified Premultiplied Alpha blending for orbits, stardust & depth-sorted celestial bodies
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    // Pass 1.5: Instanced GPU analytical-AA 3D orbital rings (1 single draw call for all solid & dashed orbits)
    const orbitCount = Math.min(
      input.orbitSegmentCount ?? 0,
      ATLAS_MAX_ORBIT_SEGMENTS,
      Math.floor((input.orbitSegments?.length ?? 0) / ATLAS_ORBIT_SEGMENT_STRIDE),
    )
    if (
      orbitCount > 0 &&
      input.orbitSegments &&
      orbitProg &&
      orbitVao &&
      orbitInstBuf
    ) {
      const pxCss = w / Math.max(1, pw)
      gl.useProgram(orbitProg)
      gl.bindVertexArray(orbitVao)
      if (input.orbitSegmentsDirty !== false || !resources.orbitUploadedOnce) {
        gl.bindBuffer(gl.ARRAY_BUFFER, orbitInstBuf)
        // Orphan previous GPU buffer backing store before streaming to prevent ANGLE/D3D11 stalls
        gl.bufferData(gl.ARRAY_BUFFER, orbitInstBufBytes, streamUsage)
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          0,
          input.orbitSegments.subarray(0, orbitCount * ATLAS_ORBIT_SEGMENT_STRIDE),
        )
        resources.orbitUploadedOnce = true
      }
      gl.uniform2f(orbitU.uRes ?? null, w, h)
      gl.uniform1f(orbitU.uPxCss ?? null, pxCss)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, orbitCount)
    }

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
      gl.bufferData(gl.ARRAY_BUFFER, dustInstBufBytes, streamUsage)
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

    // Pass 3: keep the same back-to-front order, including planets above or below the disk.
    const coast = surface?.ready
    const dpr = pw / Math.max(w, 1)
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
        const canLensSky = hasBakedCube && skyCubeTex !== null
        if (canLensSky) {
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_CUBE_MAP, skyCubeTex)
          gl.uniform1i(bhU.uSkyCube ?? null, 0)
        }
        gl.uniform2f(bhU.uCenterNdc ?? null, item.ndcX, item.ndcY)
        gl.uniform2f(bhU.uHalfSizeNdc ?? null, halfW, halfH)
        gl.uniform3fv(bhU.uCamPos ?? null, camBasis.camPos)
        gl.uniform3fv(bhU.uCamRight ?? null, camBasis.camRight)
        gl.uniform3fv(bhU.uCamUp ?? null, camBasis.camUp)
        gl.uniform3fv(bhU.uCamFwd ?? null, camBasis.camFwd)
        gl.uniform1f(bhU.uAspect ?? null, aspect)
        gl.uniform1f(bhU.uTanHalfFov ?? null, TAN_HALF_FOV)
        gl.uniform3fv(bhU.uBhPos ?? null, item.worldPos)
        gl.uniform1f(bhU.uBhRs ?? null, item.worldRs)
        gl.uniform3fv(bhU.uBhX ?? null, item.localBasis ? item.localBasis.x : BH_LOCAL_X)
        gl.uniform3fv(bhU.uBhY ?? null, item.localBasis ? item.localBasis.y : BH_LOCAL_Y)
        gl.uniform3fv(bhU.uBhZ ?? null, item.localBasis ? item.localBasis.z : BH_LOCAL_Z)
        gl.uniform1f(bhU.uTime ?? null, animTime)
        gl.uniform1f(bhU.uPull ?? null, item.pullOverride ?? bhPull)
        gl.uniform1f(bhU.uDanger ?? null, item.dangerOverride ?? bhDanger)
        gl.uniform1f(bhU.uHover ?? null, item.hover)
        gl.uniform1f(bhU.uSteps ?? null, item.maxSteps)
        gl.uniform1f(bhU.uUseSkyCube ?? null, canLensSky ? 1.0 : 0.0)
        gl.uniform3fv(bhU.uBaseCol ?? null, baseRgb)
        gl.uniform3fv(bhU.uWarmCol ?? null, warmRgb)
        gl.uniform1f(bhU.uOpacity ?? null, item.opacity ?? 1.0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        if (canLensSky) {
          gl.bindTexture(gl.TEXTURE_CUBE_MAP, null)
        }
      } else if (item.mode === 1 && coast) {
        if (lastProg !== coast.program) {
          gl.useProgram(coast.program)
          coast.setView(camBasis)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, coast.map)
          lastProg = coast.program
        }
        coast.draw(item, halfW, halfH, dpr)
      } else {
        if (lastProg !== bodyProg) {
          gl.useProgram(bodyProg)
          gl.uniform3fv(bodyU.uCamRight ?? null, camBasis.camRight)
          gl.uniform3fv(bodyU.uCamUp ?? null, camBasis.camUp)
          gl.uniform3fv(bodyU.uCamFwd ?? null, camBasis.camFwd)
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
        gl.uniform2f(bodyU.uStretch ?? null, item.stretch?.[0] ?? 0.0, item.stretch?.[1] ?? 0.0)
        if (typeof gl.uniform4f === 'function') {
          gl.uniform4f(
            bodyU.uStarParams ?? null,
            item.starParams?.[0] ?? 0.0,
            item.starParams?.[1] ?? 0.3,
            item.starParams?.[2] ?? 0.0,
            item.starParams?.[3] ?? 0.0,
          )
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }
    }
    gl.bindVertexArray(null)
    // The first frame never waits on an optional shader, render target or texture upload.
    if (!surface) {
      surface = prepareAtlasPlanetSurface(gl, options?.onSurfaceReady, options?.canBakeSurface)
    } else if (!coast) {
      surface.resume()
    }
    return true
  }

  return {
    isWebGLReady: () => !disposed && !contextLost && resources !== null,
    hasOrbitPass: () =>
      !disposed &&
      !contextLost &&
      resources !== null &&
      resources.orbitProg !== null &&
      resources.orbitVao !== null &&
      resources.orbitInstBuf !== null,
    render: renderFrame,
    captureDataUrl(input: AtlasWebGLFrameInput): string | null {
      if (disposed || contextLost) return null
      try {
        if (!renderFrame(input)) return null
        return typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/jpeg', 0.78) : null
      } catch {
        return null
      }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      surface?.dispose()
      surface = null
      disposeGlResources(resources)
      resources = null
      fallback2d = null
    },
  }
}
