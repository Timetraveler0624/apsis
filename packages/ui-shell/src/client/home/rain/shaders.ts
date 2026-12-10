/*
 * WebGL2 GLSL ES 3.00 shaders for Apsis rain-on-glass engine and unified A/B/C backdrop pipeline.
 * All optical invariants match v7 (09_rain_glass) and the user-approved probe 11 tonal grading.
 * Token-lint hygiene: shader sources intentionally avoid raw hex, color functions, and pixel unit literals.
 */

export const VS_FULLSCREEN = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  float x = float((gl_VertexID & 1) << 2) - 1.0;
  float y = float((gl_VertexID & 2) << 1) - 1.0;
  v_uv = vec2(x, y) * 0.5 + 0.5;
  gl_Position = vec4(x, y, 0.0, 1.0);
}`

// Pass 0a: Procedural Photographic Parametric Eco-Futuristic Metropolis (v3.2)
// 0-degree eye-level window-refuge framing, PBR reflective glass curtain walls with per-panel
// variation, 3D sculpted exoskeleton shadows, faceted spires, arched eco-skybridges, anisotropic
// canal reflections, sculpted glass dome atrium with terraced plaza, sleek elevated viaducts,
// crisp volumetric clouds, and zero low-FPS rain-ripple artifacts.
export const FS_BG_BASE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform vec3 u_baseTop;
uniform vec3 u_baseMid;
uniform vec3 u_baseBot;
uniform vec4 u_hazeCol;
uniform vec4 u_coolCol;
uniform vec3 u_bokeh1;
uniform vec3 u_bokeh2;
uniform vec3 u_bokeh3;
uniform vec3 u_warmCol;
uniform float u_scrimAmt;
uniform float u_boostOn;
uniform float u_refractMode;
uniform float u_dayMix;
uniform float u_dayLumCeil;
uniform float u_clearMix;
uniform float u_cloudTime;
uniform vec4 u_phaseWeights;
uniform float u_tintStrength;
uniform float u_glassClarity;
uniform float u_detailLevel;
uniform float u_aspect;

float hash1(float n) {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453123);
}

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbmClouds(vec2 p, float detail) {
  float v = 0.0;
  float a = 0.50;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  v += a * vnoise2(p);
  p = rot * p * 2.06 + vec2(17.3, 9.1);
  a *= 0.50;
  v += a * vnoise2(p);
  if (detail > 0.15) {
    float w3 = smoothstep(0.15, 0.48, detail);
    p = rot * p * 2.08 + vec2(11.7, 23.4);
    a *= 0.48;
    v += a * w3 * vnoise2(p);
    if (detail > 0.50) {
      float w4 = smoothstep(0.50, 0.82, detail);
      p = rot * p * 2.04 + vec2(31.2, 7.9);
      a *= 0.46;
      v += a * w4 * vnoise2(p);
      if (detail > 0.82) {
        float w5 = smoothstep(0.82, 0.98, detail);
        p = rot * p * 2.02 + vec2(5.4, 19.8);
        a *= 0.44;
        v += a * w5 * vnoise2(p);
      }
    }
  }
  return v;
}

// Unified analytic environment reflection lookup for PBR glazing, dome & canal water
vec3 sampleEnvSky(
  vec3 dir,
  vec3 skyTop,
  vec3 skyMid,
  vec3 skyHor,
  vec3 keyCol,
  vec3 sunDir3,
  vec3 ambCol,
  float rainAmt
) {
  float up = clamp(dir.y, -1.0, 1.0);
  vec3 skyRef;
  if (up >= 0.0) {
    float h = pow(up, 0.58);
    skyRef = h < 0.46
      ? mix(skyHor, skyMid, h / 0.46)
      : mix(skyMid, skyTop, (h - 0.46) / 0.54);
  } else {
    skyRef = mix(skyHor * 0.70, ambCol * 0.30, clamp(-up * 2.2, 0.0, 1.0));
  }
  float sunDot = max(0.0, dot(normalize(dir), sunDir3));
  float sunGlint = pow(sunDot, mix(24.0, 8.0, rainAmt)) * mix(0.55, 0.18, rainAmt)
                 + pow(sunDot, 130.0) * mix(0.85, 0.12, rainAmt);
  return skyRef + keyCol * sunGlint;
}

// Architectural interior glazing with ceiling gradient, vertical mullions & coherent office suites
vec3 evalInteriorWindows(
  float t,
  float uWrap,
  float nz,
  float floorCount,
  float bayCount,
  float ribShadow,
  float seed,
  float nightLit,
  float detail,
  vec3 warmWin,
  vec3 coolWin,
  out float glassMask,
  out float panelRand
) {
  float fc = t * floorCount + (1.0 - nz) * 0.30;
  float fIdx = floor(fc);
  float fFrac = fract(fc);
  float winVert = smoothstep(0.15, 0.27, fFrac) * (1.0 - smoothstep(0.77, 0.89, fFrac));

  float bc = uWrap * bayCount;
  float bIdx = floor(bc);
  float bFrac = fract(bc);
  float mullion = smoothstep(0.06, 0.16, bFrac) * (1.0 - smoothstep(0.84, 0.94, bFrac));

  glassMask = winVert * mix(1.0, mullion, detail * 0.78);
  panelRand = hash21(vec2(bIdx * 1.7 + seed * 3.1, fIdx * 2.1 + seed * 5.3));

  if (nightLit < 0.025) return vec3(0.0);

  float zoneOcc = hash21(vec2(floor(fIdx * 0.28) + seed * 4.3, floor(bIdx * 0.22) + seed * 9.1));
  float floorOn = hash1(fIdx * 3.9 + seed * 11.7);
  float suiteRun = hash21(vec2(floor(bIdx * 0.42) + seed * 2.7, fIdx * 1.3 + seed));
  float isSkyLobby = step(0.952, hash1(fIdx * 7.3 + seed * 19.1));

  float occScore = zoneOcc * 0.42 + suiteRun * 0.38 + panelRand * 0.20;
  float thresh = mix(0.81, 0.46, smoothstep(0.18, 0.90, floorOn));
  float lit = max(smoothstep(thresh, thresh + 0.13, occScore), isSkyLobby * 0.80);

  float ceilGrad = mix(0.45, 1.18, 1.0 - smoothstep(0.20, 0.80, fFrac));
  float warmSel = step(0.24, hash21(vec2(floor(bIdx * 0.45) + seed, fIdx * 1.7 + 3.4)));
  vec3 wCol = mix(coolWin, warmWin, max(warmSel, isSkyLobby * 0.85));
  float intensity = 0.46 + 0.54 * hash21(vec2(bIdx + 6.1, fIdx + seed * 3.1));
  float crownFade = smoothstep(0.025, 0.085, t);
  float angleFade = pow(max(nz, 0.04), 0.48);

  float vis = glassMask * lit * ceilGrad * intensity * crownFade * angleFade * (1.0 - ribShadow * 0.88);
  return wCol * vis * nightLit * mix(0.68, 1.08, detail);
}

// Photographic 3D-shaded parametric landmark tower (zero bullet/tube silhouettes!)
// style 0: Helical dual-exoskeleton supertall + sweeping concentric eco-podium (Anchor Hero Left)
// style 1: Twin-blade split sail spire with central sculptural light slot (Anchor Hero Right)
// style 2: Faceted crystalline beveled tower with crisp sunlit/shadow planes
// style 3: Sleek cantilevered eco-terrace pavilion tower with delicate overhang shadows & fine greenery
vec4 evalArchTower(
  vec2 uv,
  float cx,
  float topY,
  float botY,
  float baseW,
  float lean,
  int style,
  float seed,
  float aa,
  float detail,
  float nightLit,
  float dayGreen,
  float rainAmt,
  vec3 sunDir3,
  vec3 skyTop,
  vec3 skyMid,
  vec3 skyHor,
  vec3 keyCol,
  vec3 ambCol,
  vec3 warmWin,
  vec3 coolWin,
  vec3 greenCol,
  vec3 fogCol,
  float depthFog,
  float cloudTime
) {
  float maxBound = baseW * 1.95 + abs(lean) + aa * 3.0;
  if (uv.y < topY - 0.045 || uv.y > botY + 0.02 || abs(uv.x - cx) > maxBound) {
    return vec4(0.0);
  }

  float hSpan = max(0.05, botY - topY);
  float t = clamp((uv.y - topY) / hSpan, 0.0, 1.0);
  float center = cx + lean * pow(max(1.0 - t, 0.0), 1.55);
  float dx = uv.x - center;

  float hw = baseW;
  float topMask = smoothstep(topY - aa, topY + aa * 1.2, uv.y);
  float splitSlot = 0.0;
  float podiumZone = 0.0;

  if (style == 0) {
    // Hyperbolic-waist helical supertall with crisp architectural diagonal flat crown + concentric eco-podium
    float crownSlope = -0.16 * clamp(dx / max(baseW, 0.004), -1.0, 1.0) * baseW;
    float localTop = topY + crownSlope;
    topMask = smoothstep(localTop - aa, localTop + aa * 1.2, uv.y);
    float waist = 0.72 + 0.28 * pow(max(t, 0.0001), 0.72) - 0.045 * sin(t * 3.14159);
    float twist = 0.978 + 0.022 * sin(t * 8.5 + seed);
    podiumZone = smoothstep(0.73, 0.98, t);
    float podRings = floor(podiumZone * 4.0) / 4.0;
    hw = baseW * waist * twist + baseW * 0.78 * pow(podiumZone, 1.45) + baseW * 0.14 * podRings * step(0.72, t);
  } else if (style == 1) {
    // Sculpted split twin-blade sail spire with dramatic diagonal V-crown bevel
    float uNorm = clamp(dx / max(baseW, 0.004), -1.1, 1.1);
    float vNotch = 0.020 * exp(-pow((uNorm - 0.05) * 4.5, 2.0));
    float slopeDir = lean >= 0.0 ? -0.44 : 0.44;
    float localTop = topY + uNorm * baseW * slopeDir + vNotch;
    topMask = smoothstep(localTop - aa, localTop + aa * 1.2, uv.y);
    float leftW = baseW * (0.58 + 0.44 * sin(clamp(t * 0.85 + 0.15, 0.0, 1.0) * 1.5707));
    float rightW = baseW * (0.48 + 0.54 * pow(max(t, 0.0001), 0.62));
    podiumZone = smoothstep(0.75, 0.98, t);
    hw = (dx < 0.0 ? leftW : rightW) + baseW * 0.46 * pow(podiumZone, 1.65);
    float slotCenter = 0.06 * sin(t * 3.2 + seed) + 0.04;
    float slotHalfW = mix(0.11, 0.055, smoothstep(0.0, 0.75, t));
    splitSlot = 1.0 - smoothstep(slotHalfW * 0.45, slotHalfW, abs(dx / max(hw, 0.001) - slotCenter));
    splitSlot *= 1.0 - smoothstep(0.72, 0.88, t);
  } else if (style == 2) {
    // Faceted crystalline beveled tower (sharp architectural diagonal crown)
    float uNorm = clamp(dx / max(baseW, 0.004), -1.1, 1.1);
    float crownBias = (seed > 10.0 ? -1.0 : 1.0) * 0.54;
    float localTop = topY + max(0.0, uNorm * crownBias + 0.18) * baseW * 1.38;
    topMask = smoothstep(localTop - aa, localTop + aa * 1.2, uv.y);
    float taper = 0.60 + 0.42 * pow(max(t, 0.0001), 0.58);
    float shoulder = 0.94 + 0.06 * sin(t * 3.14159);
    hw = baseW * taper * shoulder;
  } else {
    // Slender refined cantilevered eco-terrace curved tower (subtle recessed crown + slender silhouette)
    float uNorm = clamp(dx / max(baseW, 0.004), -1.0, 1.0);
    float crownCurve = 0.012 * pow(uNorm, 2.0) + 0.005 * uNorm;
    topMask = smoothstep(topY + crownCurve - aa, topY + crownCurve + aa * 1.2, uv.y);
    float tierWave = fract(t * 18.0 + seed);
    float overhang = 1.0 + 0.022 * (1.0 - smoothstep(0.0, 0.28, tierWave));
    hw = baseW * (0.56 + 0.48 * pow(max(t, 0.0001), 0.55)) * overhang;
  }

  float sideMask = 1.0 - smoothstep(hw - aa, hw + aa, abs(dx));
  float nxFoot = clamp(dx / max(hw, 0.0008), -1.0, 1.0);
  // Perspective-curved elliptical footprint base so towers sit organically on the ground (zero ruler cut!)
  float curvedBotY = botY + (1.0 - nxFoot * nxFoot) * hw * 0.16;
  float botMask = 1.0 - smoothstep(curvedBotY - aa * 2.5, curvedBotY + aa * 2.5, uv.y);
  float mask = sideMask * topMask * botMask;
  if (mask < 0.003) return vec4(0.0);

  float nx = clamp(dx / max(hw, 0.0008), -1.0, 1.0);
  float nz = sqrt(max(0.03, 1.0 - nx * nx));
  float theta = asin(clamp(nx, -0.998, 0.998));
  float uWrap = theta * 0.31831 + 0.5;

  vec3 N3;
  if (style == 2) {
    float fNx = nx < -0.26
      ? mix(-0.84, -0.58, smoothstep(-0.95, -0.26, nx))
      : (nx > 0.26
          ? mix(0.58, 0.84, smoothstep(0.26, 0.95, nx))
          : nx * 0.52);
    float fNz = sqrt(max(0.08, 1.0 - fNx * fNx));
    N3 = normalize(vec3(fNx, 0.06, fNz));
  } else {
    float slotTilt = splitSlot * sign(nx - 0.04) * 0.55;
    N3 = normalize(vec3(clamp(nx + slotTilt, -0.96, 0.96), 0.04, nz));
  }
  vec3 V3 = vec3(0.0, 0.0, 1.0);

  float winFloors = mix(42.0, 74.0, clamp(baseW * 13.0, 0.0, 1.0));
  float winBays = mix(10.0, 18.0, clamp(baseW * 14.0, 0.0, 1.0));

  // Refined satin titanium exoskeleton ribs + directional cast shadows onto recessed curtain glazing
  float rib = 0.0;
  float ribShadow = 0.0;
  float ribSpec = 0.0;
  float ecoBand = 0.0;
  float sunShift = sunDir3.x * 0.080;

  if (style == 0) {
    float p1 = theta * 2.25 + t * 10.4 + seed;
    float p2 = theta * 2.25 - t * 8.4 + seed + 1.35;
    float d1 = abs(sin(p1));
    float d2 = abs(sin(p2));
    // Slender refined exoskeleton bands (architecturally crisp, never chunky stripes)
    float r1 = 1.0 - smoothstep(0.028, 0.082, d1);
    float r2 = 1.0 - smoothstep(0.028, 0.082, d2);
    float sh1 = 1.0 - smoothstep(0.035, 0.14, abs(sin(p1 - sunShift * 1.8 - 0.08)));
    float sh2 = 1.0 - smoothstep(0.035, 0.14, abs(sin(p2 - sunShift * 1.8 - 0.08)));
    float podWave = fract(t * 26.0);
    float podRib = (1.0 - smoothstep(0.06, 0.20, podWave)) * podiumZone;
    float podShad = smoothstep(0.16, 0.32, podWave) * (1.0 - smoothstep(0.45, 0.70, podWave)) * podiumZone;
    rib = max(max(r1, r2), podRib * 0.92);
    ribShadow = clamp(max(max(sh1, sh2) * 0.68, podShad * 0.82), 0.0, 1.0);
    ribSpec = (1.0 - smoothstep(0.010, 0.042, min(d1, d2))) * 0.78;
    ecoBand = max(
      (1.0 - smoothstep(0.06, 0.19, abs(sin(p1 - 0.22)))) * smoothstep(0.28, 0.84, t) * 0.52,
      smoothstep(0.20, 0.38, podWave) * (1.0 - smoothstep(0.55, 0.76, podWave)) * podiumZone * 0.92
    );
  } else if (style == 1) {
    float bladeEdgeL = 1.0 - smoothstep(0.012, 0.046, abs(nx + 0.90));
    float bladeEdgeR = 1.0 - smoothstep(0.012, 0.046, abs(nx - 0.90));
    float slotLip = 1.0 - smoothstep(0.010, 0.042, abs(abs(nx - 0.04 - 0.06 * sin(t * 3.2 + seed)) - 0.10));
    float sweepRib = (1.0 - smoothstep(0.022, 0.072, abs(sin(theta * 1.65 + t * 5.6 + seed)))) * 0.76;
    float sweepShad = (1.0 - smoothstep(0.030, 0.13, abs(sin(theta * 1.65 + t * 5.6 + seed - sunShift * 1.8 - 0.07)))) * 0.60;
    rib = max(max(max(bladeEdgeL, bladeEdgeR) * 0.72, slotLip * (1.0 - smoothstep(0.72, 0.88, t))), sweepRib);
    ribShadow = max(sweepShad, splitSlot * 0.84);
    ribSpec = max(slotLip, sweepRib) * 0.70;
    ecoBand = podiumZone * (1.0 - smoothstep(0.08, 0.26, abs(sin(t * 44.0))));
  } else if (style == 2) {
    float ridge1 = 1.0 - smoothstep(0.008, 0.034, abs(nx + 0.26));
    float ridge2 = 1.0 - smoothstep(0.008, 0.034, abs(nx - 0.26));
    float crownBelt = (1.0 - smoothstep(0.003, 0.011, abs(t - 0.14))) * 0.74;
    rib = max(max(ridge1, ridge2) * 0.74, crownBelt);
    ribShadow = max(
      (1.0 - smoothstep(0.012, 0.068, abs(nx + 0.26 - sunShift * 0.42))) * 0.42,
      (1.0 - smoothstep(0.012, 0.068, abs(nx - 0.26 - sunShift * 0.42))) * 0.42
    );
    ribSpec = max(ridge1, ridge2) * 0.75;
  } else {
    float tierF = fract(t * 18.0 + seed);
    float slab = 1.0 - smoothstep(0.12, 0.24, tierF);
    float underShadow = smoothstep(0.22, 0.34, tierF) * (1.0 - smoothstep(0.46, 0.66, tierF));
    rib = slab * 0.90;
    ribShadow = underShadow * 0.82;
    ribSpec = (1.0 - smoothstep(0.0, 0.08, tierF)) * 0.60;
    // Delicate hanging terrace shrub band on every alternating podium floor
    float altTier = step(0.32, hash1(floor(t * 18.0 + seed) * 4.7 + seed));
    ecoBand = smoothstep(0.22, 0.36, tierF) * (1.0 - smoothstep(0.50, 0.72, tierF)) * altTier;
  }

  float glassMask = 1.0;
  float panelRand = 0.5;
  vec3 winLight = evalInteriorWindows(
    t, uWrap, nz, winFloors, winBays, max(rib, splitSlot * 0.7),
    seed, nightLit, detail, warmWin, coolWin, glassMask, panelRand
  );

  vec3 Nglass = N3;
  if (detail > 0.25) {
    float pFade = smoothstep(0.25, 0.60, detail);
    float pTiltX = (panelRand - 0.5) * 0.13 * glassMask * pFade;
    float pTiltY = (fract(panelRand * 17.3) - 0.5) * 0.11 * glassMask * pFade;
    Nglass = normalize(N3 + vec3(pTiltX, pTiltY, 0.0));
  }

  float ndl = max(0.0, dot(N3, sunDir3));
  float ndv = max(0.04, dot(Nglass, V3));
  float fresnel = 0.07 + 0.93 * pow(1.0 - ndv, 3.6);

  vec3 reflDir = reflect(-V3, Nglass);
  vec3 envRefl = sampleEnvSky(reflDir, skyTop, skyMid, skyHor, keyCol, sunDir3, ambCol, rainAmt);
  vec3 glassBase = mix(ambCol * 0.22, skyMid * 0.32, ndl * 0.55 + 0.16);
  vec3 spandrelBase = mix(ambCol * 0.34, keyCol * 0.26 + ambCol * 0.30, ndl * 0.65 + 0.14);

  float reflWeight = mix(0.28, 0.74, fresnel) * mix(0.86, 0.52, rainAmt) * mix(0.58, 1.0, 1.0 - nightLit * 0.52);
  vec3 glassCol = mix(glassBase, envRefl, reflWeight);
  glassCol *= mix(1.0, 0.90 + 0.22 * panelRand, detail * glassMask);

  vec3 bodyCol = mix(spandrelBase, glassCol, glassMask);

  bodyCol *= (1.0 - ribShadow * mix(0.46, 0.62, detail) * (1.0 - rib));
  bodyCol *= (1.0 - splitSlot * 0.60);

  // Satin brushed-titanium ribs harmoniously responding to scene lighting (never harsh chalk white at night!)
  vec3 titaniumLight = mix(skyHor * 0.78, keyCol * 0.88 + vec3(0.12), 0.55) * mix(0.56, 1.0, 1.0 - nightLit * 0.42);
  vec3 titaniumShadow = mix(ambCol * 0.44, skyMid * 0.38, 0.45);
  vec3 ribCol = mix(titaniumShadow, titaniumLight, ndl * 0.78 + 0.14) + keyCol * ribSpec * (0.16 + 0.22 * ndl) * (1.0 - rainAmt * 0.55);
  bodyCol = mix(bodyCol, ribCol, rib * mix(0.64, 0.88, detail));

  // Fine high-frequency natural foliage canopies (zero blocky green pixels!)
  if (dayGreen > 0.03 && ecoBand > 0.04) {
    float fBlend = smoothstep(0.25, 0.60, detail);
    float foliageFine = detail > 0.25
      ? mix(0.55, vnoise2(vec2(uWrap * 96.0 + seed * 7.0, t * 210.0)) * 0.6 + vnoise2(vec2(uWrap * 44.0, t * 110.0)) * 0.4, fBlend)
      : 0.55;
    float canopyMask = ecoBand * smoothstep(0.26, 0.74, foliageFine + 0.18) * (1.0 - rib * 0.80);
    vec3 foliageLit = mix(greenCol * 0.48, greenCol * 1.38 + keyCol * 0.12, clamp(ndl * 0.70 + foliageFine * 0.45, 0.0, 1.0));
    bodyCol = mix(bodyCol, foliageLit, canopyMask * dayGreen * mix(0.42, 0.80, detail));
  }

  bodyCol += winLight;

  float edgeRim = pow(1.0 - nz, 3.6) * smoothstep(-0.12, 0.92, nx * sunDir3.x + 0.22);
  bodyCol += keyCol * edgeRim * mix(0.32, 0.16, rainAmt);

  if (detail > 0.25 && style <= 1 && nightLit > 0.35 && t < 0.024) {
    vec2 bDist = vec2((uv.x - center) * 1.9, uv.y - (topY + 0.008));
    float beacon = exp(-dot(bDist, bDist) * 26000.0);
    float pulse = 0.62 + 0.38 * sin(cloudTime * 0.85 + seed * 4.3);
    bodyCol += warmWin * beacon * pulse * nightLit * smoothstep(0.25, 0.60, detail) * 0.72;
  }

  // Ground-contact ambient occlusion shadow right at the curved podium base
  float footAO = smoothstep(0.92, 1.0, t) * (1.0 - rainAmt * 0.35) * 0.30;
  bodyCol *= (1.0 - footAO);

  float baseMist = smoothstep(0.64, 0.96, t) * (0.20 + 0.18 * rainAmt);
  float localFog = clamp(depthFog + baseMist, 0.0, 0.92);
  return vec4(mix(bodyCol, fogCol, localFog), mask);
}

// Sculpted double-arch ecological glass skybridge with deck slab thickness, glass tube & cable struts
vec4 evalArchSkybridge(
  vec2 uv,
  float x0,
  float x1,
  float deckY,
  float archLift,
  float archDrop,
  float thickness,
  float aa,
  float detail,
  float nightLit,
  float dayGreen,
  float rainAmt,
  vec3 keyCol,
  vec3 ambCol,
  vec3 skyHor,
  vec3 warmWin,
  vec3 greenCol,
  vec3 fogCol,
  float depthFog,
  float cloudTime,
  float seed
) {
  if (uv.x < x0 - aa || uv.x > x1 + aa || uv.y < deckY - archLift - 0.032 || uv.y > deckY + archDrop + 0.045) {
    return vec4(0.0);
  }
  float u = clamp((uv.x - x0) / max(0.01, x1 - x0), 0.0, 1.0);
  float spanMask = smoothstep(0.0, 0.025, u) * (1.0 - smoothstep(0.975, 1.0, u));

  float deckCurve = deckY - archLift * 4.0 * u * (1.0 - u);
  float yRelDeck = uv.y - deckCurve;
  float deckMask = 1.0 - smoothstep(thickness - aa, thickness + aa, abs(yRelDeck));
  float glassWallMask = smoothstep(-thickness * 2.1, -thickness * 1.6, yRelDeck)
                      * (1.0 - smoothstep(-thickness * 0.4, -thickness * 0.1, yRelDeck));

  float midDist = abs(u * 2.0 - 1.0);
  float underCurve1 = deckCurve + thickness * 0.6 + archDrop * pow(max(midDist, 0.0001), 2.15);
  float underCurve2 = deckCurve + thickness * 0.9 + archDrop * 0.72 * pow(max(midDist, 0.0001), 1.85);
  float archThick1 = thickness * (0.46 + 0.44 * midDist);
  float archThick2 = thickness * (0.26 + 0.24 * midDist);
  float archMask1 = 1.0 - smoothstep(archThick1 - aa, archThick1 + aa, abs(uv.y - underCurve1));
  float archMask2 = (1.0 - smoothstep(archThick2 - aa, archThick2 + aa, abs(uv.y - underCurve2))) * 0.85;

  float inSpandrel = smoothstep(deckCurve + thickness * 0.4, deckCurve + thickness * 0.9, uv.y)
                   * (1.0 - smoothstep(underCurve1 - 0.002, underCurve1 + 0.002, uv.y));
  float strutPattern = (1.0 - smoothstep(0.04, 0.14, abs(sin(u * 56.0 + seed)))) * inSpandrel * 0.55;

  float solidMask = clamp(max(max(deckMask, max(archMask1, archMask2)), strutPattern) * spanMask, 0.0, 1.0);
  float totalMask = clamp(max(solidMask, glassWallMask * 0.60 * spanMask), 0.0, 1.0);
  if (totalMask < 0.004) return vec4(0.0);

  float deckLit = 1.0 - smoothstep(-thickness * 0.9, thickness * 0.7, yRelDeck);
  vec3 whiteMetal = mix(ambCol * 0.46, keyCol * 0.74 + vec3(0.18, 0.20, 0.24), deckLit * 0.74 + 0.16);
  vec3 glassGallery = mix(skyHor * 0.54, keyCol * 0.68, 0.30) * (0.82 + 0.18 * sin(u * 120.0));
  vec3 col = mix(glassGallery, whiteMetal, clamp(solidMask / max(totalMask, 0.01), 0.0, 1.0));

  if (dayGreen > 0.05) {
    float bush = 1.0 - smoothstep(0.0, thickness * 1.1, abs(yRelDeck + thickness * 1.15));
    float bTex = detail > 0.25 ? mix(0.8, 0.60 + 0.40 * vnoise2(vec2(u * 85.0 + seed * 7.0, 3.1)), smoothstep(0.25, 0.60, detail)) : 0.8;
    col = mix(col, greenCol * (0.82 + 0.45 * bTex), bush * dayGreen * 0.74);
  }

  if (nightLit > 0.04) {
    float underGlow = 1.0 - smoothstep(0.0, thickness * 1.6, abs(yRelDeck - thickness * 0.75));
    col += warmWin * underGlow * nightLit * 0.38;

    float pod1 = pow(max(0.0, cos((u * 2.2 - cloudTime * 0.022 + seed) * 6.2831853)), 44.0);
    float pod2 = pow(max(0.0, cos((u * 1.8 + cloudTime * 0.018 + seed * 1.7) * 6.2831853)), 44.0);
    float onWall = 1.0 - smoothstep(0.0, thickness * 1.4, abs(yRelDeck + thickness * 0.7));
    col += (warmWin * pod1 * 1.05 + vec3(0.94, 0.34, 0.28) * pod2 * 0.78) * onWall * nightLit;
  }

  return vec4(mix(col, fogCol, depthFog), totalMask);
}

// Sculpted futuristic glass diagrid dome atrium with crisp curved fascia & grounded plaza shadow
vec4 evalGlassDomeAtrium(
  vec2 uv,
  vec2 center,
  vec2 radii,
  float aa,
  float detail,
  float nightLit,
  float dayGreen,
  float rainAmt,
  vec3 sunDir3,
  vec3 skyTop,
  vec3 skyMid,
  vec3 skyHor,
  vec3 keyCol,
  vec3 ambCol,
  vec3 warmWin,
  vec3 greenCol,
  vec3 fogCol
) {
  vec2 p = (uv - center) / radii;
  if (p.y > 0.36 || abs(p.x) > 1.32 || p.y < -1.10) return vec4(0.0);

  // Softly bowed perspective footprint (sits organically on the waterfront plaza, zero ruler cut)
  float baseBow = 0.06 + 0.14 * (1.0 - clamp(p.x * p.x, 0.0, 1.0));
  float dEll = length(vec2(p.x, p.y));
  float domeMask = (1.0 - smoothstep(0.98 - aa * 8.0, 1.02 + aa * 8.0, dEll))
                 * (1.0 - smoothstep(baseBow - 0.05, baseBow + 0.03, p.y));

  // Sleek subtle curved entrance plinth directly hugging the dome base
  float plinthEll = length(vec2(p.x * 0.90, (p.y - 0.08) * 3.4));
  float plinthMask = (1.0 - smoothstep(0.96, 1.04, plinthEll)) * smoothstep(0.02, 0.12, p.y);
  float totalMask = max(domeMask, plinthMask);
  if (totalMask < 0.003) return vec4(0.0);

  float nx = clamp(p.x, -0.98, 0.98);
  float ny = clamp(-p.y, -0.25, 0.98);
  float nz = sqrt(max(0.04, 1.0 - min(0.96, nx * nx + ny * ny * 0.82)));
  vec3 N3 = normalize(vec3(nx * 0.92, ny * 0.96 + 0.18, nz));
  vec3 V3 = vec3(0.0, 0.0, 1.0);

  // Fine diamond diagrid mullion lattice across curved architectural glass
  float lon = atan(nx, nz);
  float lat = asin(clamp(ny, -0.95, 0.95));
  float g1 = 1.0 - smoothstep(0.015, 0.062, abs(sin((lon * 7.5 + lat * 9.5) * 3.14159)));
  float g2 = 1.0 - smoothstep(0.015, 0.062, abs(sin((lon * 7.5 - lat * 9.5) * 3.14159)));
  float diagrid = max(g1, g2) * mix(0.32, 0.72, detail);

  // Delicate slender architectural arch spine cradling the glass shell (refined, never bulky stripes)
  float arch1 = -0.84 * (1.0 - pow(clamp((p.x - 0.08) * 0.92, -1.2, 1.2), 2.0));
  float rib1 = (1.0 - smoothstep(0.022, 0.048, abs(p.y - arch1))) * smoothstep(-0.92, 0.35, p.x);
  float archShad = (1.0 - smoothstep(0.025, 0.095, abs(p.y - (arch1 + 0.04)))) * smoothstep(-0.92, 0.35, p.x);

  float ndl = max(0.0, dot(N3, sunDir3));
  float ndv = max(0.05, dot(N3, V3));
  float fresnel = 0.09 + 0.91 * pow(1.0 - ndv, 3.0);
  vec3 envRefl = sampleEnvSky(reflect(-V3, N3), skyTop, skyMid, skyHor, keyCol, sunDir3, ambCol, rainAmt);

  vec3 H3 = normalize(sunDir3 + V3);
  float sunSpec = pow(max(0.0, dot(N3, H3)), 150.0) * mix(0.75, 0.14, rainAmt) * (1.0 - diagrid * 0.78);

  vec3 glassCol = mix(ambCol * 0.20, envRefl * 0.88, clamp(fresnel * 0.80 + 0.16, 0.0, 0.92));
  glassCol += keyCol * sunSpec;

  // Warm layered interior concourse light glowing softly behind lower glass tiers at evening/night
  float concourseBand = smoothstep(-0.52, 0.12, p.y) * (1.0 - smoothstep(0.20, 0.92, abs(p.x)));
  float interiorFloor = 0.68 + 0.32 * sin(p.y * 34.0);
  glassCol += warmWin * concourseBand * interiorFloor * nightLit * 0.56 * (1.0 - diagrid * 0.62);

  vec3 frameCol = mix(ambCol * 0.38, keyCol * 0.72 + vec3(0.14), ndl * 0.72 + 0.14) * mix(0.60, 1.0, 1.0 - nightLit * 0.38);
  vec3 domeCol = mix(glassCol, frameCol * 0.86, diagrid * 0.62);
  domeCol *= (1.0 - archShad * 0.42 * (1.0 - rib1));
  domeCol = mix(domeCol, frameCol * 1.06, rib1);

  // Clean architectural base curb + grounded ambient occlusion shadow (no flat yellow pancake!)
  float curbLine = 1.0 - smoothstep(0.0, 0.055, abs(p.y - (baseBow - 0.02)));
  domeCol = mix(domeCol, frameCol * 0.92, curbLine * 0.78);
  vec3 plinthCol = mix(ambCol * 0.24, frameCol * 0.65, 1.0 - smoothstep(0.02, 0.14, p.y));
  if (dayGreen > 0.05) {
    float gTrim = smoothstep(0.06, 0.16, p.y) * smoothstep(0.32, 0.72, vnoise2(p * vec2(32.0, 22.0)) + 0.12);
    plinthCol = mix(plinthCol, greenCol * 0.95, gTrim * dayGreen * 0.65);
  }

  vec3 col = mix(plinthCol, domeCol, clamp(domeMask / max(totalMask, 0.01), 0.0, 1.0));
  return vec4(mix(col, fogCol, 0.11 + 0.08 * rainAmt), totalMask);
}

void main() {
  float sx = v_uv.x;
  float sy = 1.0 - v_uv.y;
  vec2 uv = vec2(sx, sy);

  float aspect = clamp(u_aspect, 0.75, 3.2);
  float clarity = clamp(u_glassClarity, 0.0, 1.0);
  float detail = clamp(u_detailLevel, 0.0, 1.0);
  float rainAmt = clamp(1.0 - u_clearMix, 0.0, 1.0);

  vec4 pw = max(u_phaseWeights, vec4(0.0));
  float pSum = pw.x + pw.y + pw.z + pw.w;
  if (pSum < 0.001) {
    float nW = 1.0 - smoothstep(0.0, 0.35, u_dayMix);
    float dW = smoothstep(0.65, 1.0, u_dayMix);
    float eW = smoothstep(0.0, 0.25, u_dayMix) * (1.0 - smoothstep(0.25, 0.60, u_dayMix));
    float mW = max(0.0, 1.0 - nW - dW - eW);
    pw = vec4(mW, dW, eW, nW);
    pSum = max(0.001, pw.x + pw.y + pw.z + pw.w);
  }
  pw /= pSum;
  float wM = pw.x;
  float wN = pw.y;
  float wE = pw.z;
  float wK = pw.w;

  float baseLum = max(0.06, dot(u_baseMid, vec3(0.2126, 0.7152, 0.0722)));
  vec3 themeHue = clamp((u_baseMid + 0.085) / (baseLum + 0.085), 0.72, 1.32);
  float tintAmt = clamp(u_tintStrength, 0.0, 1.0);

  // Curated 4-phase x 2-weather atmospheric palettes with richer zenith clarity
  vec3 zenClear = wM * vec3(0.17, 0.33, 0.56) + wN * vec3(0.11, 0.33, 0.64) + wE * vec3(0.09, 0.12, 0.27) + wK * vec3(0.038, 0.064, 0.126);
  vec3 zenRain  = wM * vec3(0.13, 0.19, 0.27) + wN * vec3(0.13, 0.20, 0.29) + wE * vec3(0.08, 0.10, 0.18) + wK * vec3(0.044, 0.072, 0.124);

  vec3 midClear = wM * vec3(0.36, 0.52, 0.67) + wN * vec3(0.28, 0.53, 0.78) + wE * vec3(0.29, 0.21, 0.35) + wK * vec3(0.078, 0.124, 0.208);
  vec3 midRain  = wM * vec3(0.22, 0.30, 0.39) + wN * vec3(0.23, 0.31, 0.40) + wE * vec3(0.18, 0.17, 0.26) + wK * vec3(0.088, 0.136, 0.206);

  vec3 horClear = wM * vec3(0.89, 0.68, 0.49) + wN * vec3(0.62, 0.77, 0.89) + wE * vec3(0.95, 0.47, 0.26) + wK * vec3(0.156, 0.228, 0.320);
  vec3 horRain  = wM * vec3(0.37, 0.44, 0.52) + wN * vec3(0.34, 0.42, 0.50) + wE * vec3(0.46, 0.28, 0.28) + wK * vec3(0.176, 0.248, 0.320);

  vec3 skyTop = mix(zenClear, zenRain, rainAmt);
  vec3 skyMid = mix(midClear, midRain, rainAmt);
  vec3 skyHor = mix(horClear, horRain, rainAmt);

  skyTop = mix(skyTop, mix(skyTop * themeHue, u_baseTop * (0.85 + 0.62 * (wM + wN)), 0.34), tintAmt * 0.68);
  skyMid = mix(skyMid, mix(skyMid * themeHue, u_baseMid * (0.94 + 0.68 * (wM + wN)), 0.30), tintAmt * 0.64);
  skyHor = mix(skyHor, skyHor * mix(vec3(1.0), themeHue, 0.50), tintAmt * 0.48);

  // Off-center cinematic solar/lunar placement keeping center greeting sky calm & pristine
  vec2 sunPos = wM * vec2(0.82, 0.46) + wN * vec2(0.86, 0.03) + wE * vec2(0.50, 0.58) + wK * vec2(0.16, 0.08);
  vec3 sunDir3 = normalize(
    wM * vec3(0.78, 0.30, 0.55) +
    wN * vec3(0.56, 0.72, 0.41) +
    wE * vec3(-0.12, 0.20, 0.97) +
    wK * vec3(-0.52, 0.58, 0.63)
  );
  vec3 keyClear = wM * vec3(1.00, 0.83, 0.63) + wN * vec3(0.96, 0.98, 1.00) + wE * vec3(1.00, 0.58, 0.33) + wK * vec3(0.56, 0.76, 0.96);
  vec3 keyRain  = wM * vec3(0.66, 0.74, 0.81) + wN * vec3(0.64, 0.73, 0.80) + wE * vec3(0.78, 0.52, 0.45) + wK * vec3(0.46, 0.64, 0.78);
  vec3 keyCol = mix(keyClear, keyRain, rainAmt);

  vec3 warmWin = mix(vec3(1.00, 0.79, 0.47), mix(u_bokeh3, u_warmCol, 0.5), tintAmt * 0.42);
  vec3 coolWin = mix(vec3(0.74, 0.89, 0.98), mix(u_bokeh1, u_bokeh2, 0.45), tintAmt * 0.42);
  vec3 greenCol = mix(vec3(0.14, 0.25, 0.22), vec3(0.09, 0.19, 0.18), rainAmt);

  float nightLit = clamp(wK * 1.0 + wE * 0.86 + (wM * 0.24 + wN * 0.15) * (0.18 + 0.82 * rainAmt), 0.0, 1.0);
  float dayGreen = clamp((wN * 1.0 + wM * 0.82 + wE * 0.16) * (1.0 - rainAmt * 0.52), 0.0, 1.0);

  float opticalSoft = u_refractMode > 0.5 ? 0.0019 : mix(0.0032, 0.00090, smoothstep(0.68, 1.0, clarity));
  float aa = opticalSoft * mix(1.38, 1.0, detail);

  // =========================================================================
  // 1) Crisp Atmospheric Sky Dome, Sculpted Volumetric Clouds & Quiet Stars
  // =========================================================================
  float skyT = clamp(sy / 0.63, 0.0, 1.0);
  vec3 col = skyT < 0.48
    ? mix(skyTop, skyMid, pow(skyT / 0.48, 0.86))
    : mix(skyMid, skyHor, smoothstep(0.48, 1.0, skyT));

  // Directional Mie solar glow (subdued in zenith, radiant at golden sunrise/sunset horizons)
  vec2 dSun = vec2((sx - sunPos.x) * aspect * 0.52, (sy - sunPos.y) * 1.35);
  float sunHalo = exp(-dot(dSun, dSun) * mix(1.8, 1.2, rainAmt));
  float sunCore = exp(-dot(dSun, dSun) * 18.0) * (1.0 - rainAmt * 0.88) * (wM * 0.52 + wE * 0.84 + wN * 0.18 + wK * 0.10);
  col += keyCol * (sunHalo * mix(0.24, 0.10, rainAmt) * (wM * 0.92 + wE * 1.28 + wN * 0.28 + wK * 0.18) + sunCore * 0.34);

  // Warm-opal urban sky dome radiating softly above the distant metropolis horizon
  vec2 dDome = vec2((sx - 0.50) * 1.12, (sy - 0.61) * 3.1);
  float cityDome = exp(-dot(dDome, dDome) * 1.55);
  vec3 domeCol = mix(u_coolCol.rgb * 0.46 + warmWin * 0.38, warmWin * 0.66 + keyCol * 0.34, wE);
  col += domeCol * cityDome * (wK * 0.24 + wE * 0.24 + rainAmt * 0.12);

  // Layered perspective clouds: crisp translucent cirrus wisps + sculpted multi-octave cumulus deck
  float cloudZone = 1.0 - smoothstep(0.47, 0.72, sy);
  float cloudMask = 0.0;
  if (cloudZone > 0.005) {
    float persp = 1.0 / (0.20 + max(0.0, 0.67 - sy) * 1.66);
    vec2 cPlane = vec2((sx - 0.5) * aspect * 0.76 * persp, persp * 0.58);
    vec2 windSlow = vec2(u_cloudTime * 0.0075, u_cloudTime * 0.0012);
    vec2 windHigh = vec2(u_cloudTime * 0.0042, -u_cloudTime * 0.0008);

    if (detail > 0.25 && rainAmt < 0.72) {
      float cirrus = fbmClouds(vec2(cPlane.x * 1.25, cPlane.y * 3.8) + windHigh, detail * 0.6);
      float cirrusFade = smoothstep(0.25, 0.60, detail) * (1.0 - smoothstep(0.32, 0.72, rainAmt));
      float cStreak = smoothstep(0.56, 0.84, cirrus) * cirrusFade * cloudZone;
      col = mix(col, mix(skyMid * 1.20, keyCol * 0.96 + vec3(0.09), 0.58), cStreak * 0.32);
    }

    float warp = fbmClouds(cPlane * 1.12 + windSlow, detail * 0.5);
    float c1 = fbmClouds(cPlane * 1.65 + windSlow + vec2(warp * 0.44, -warp * 0.26), detail);
    float c2 = fbmClouds(cPlane * 3.65 + windHigh + vec2(c1 * 0.50, c1 * 0.22), detail);
    float cRaw = c1 * 0.60 + c2 * 0.40;

    vec2 lightStep = vec2(sunDir3.x * 0.13, -sunDir3.y * 0.10);
    float cTowardLight = fbmClouds((cPlane + lightStep) * 1.65 + windSlow + vec2(warp * 0.44, -warp * 0.26), 0.0);
    float selfLit = clamp((cRaw - cTowardLight) * 3.4 + 0.50, 0.0, 1.0);

    // Crisp clear-day puffy cumulus separation vs dramatic overcast rain deck
    float covLo = mix(0.50, 0.22, rainAmt);
    float covHi = mix(0.76, 0.64, rainAmt);
    cloudMask = smoothstep(covLo, covHi, cRaw) * cloudZone;

    vec3 cloudDark = mix(skyTop * 0.64, skyMid * 0.62, 0.48) * mix(1.0, 0.76, rainAmt);
    vec3 cloudLight = mix(skyMid * 1.22, keyCol * 1.02 + vec3(0.11), mix(0.68, 0.26, rainAmt));
    cloudDark += warmWin * (wK * rainAmt * 0.095 * smoothstep(0.14, 0.56, sy));

    vec3 cloudCol = mix(cloudDark, cloudLight, smoothstep(0.14, 0.84, selfLit));
    float rimGlow = pow(clamp(1.0 - abs(cRaw - (covLo + 0.08)) * 5.6, 0.0, 1.0), 2.2) * (0.42 + 0.58 * sunHalo);
    cloudCol += keyCol * rimGlow * mix(0.42, 0.16, rainAmt) * (wE * 1.32 + wM * 0.98 + wN * 0.58 + wK * 0.36);

    col = mix(col, cloudCol, cloudMask * mix(0.78, 0.92, rainAmt));
  }

  // Sparse delicate pinpoint stars on clear nights only (occluded by clouds)
  if (wK > 0.25 && u_clearMix > 0.35 && detail > 0.35 && sy < 0.43) {
    vec2 starUv = vec2(sx * aspect * 96.0, sy * 96.0);
    vec2 sId = floor(starUv);
    vec2 sF = fract(starUv) - 0.5;
    float sRnd = hash21(sId + vec2(19.3, 41.7));
    if (sRnd > 0.948) {
      vec2 jitter = (vec2(hash21(sId + 3.1), hash21(sId + 8.7)) - 0.5) * 0.58;
      float dStar = length(sF - jitter);
      float glint = exp(-dStar * dStar * 68.0);
      float mag = pow(clamp((sRnd - 0.948) / 0.052, 0.0, 1.0), 1.4);
      float twinkle = 0.74 + 0.26 * sin(u_cloudTime * (0.45 + 0.65 * fract(sRnd * 37.0)) + sRnd * 62.8);
      float starVis = wK * smoothstep(0.40, 0.94, u_clearMix) * smoothstep(0.35, 0.65, detail) * (1.0 - smoothstep(0.16, 0.43, sy)) * clamp(1.0 - cloudMask * 1.8, 0.0, 1.0);
      col += mix(vec3(0.86, 0.92, 1.0), warmWin, step(0.982, sRnd)) * glint * (0.30 + 0.70 * mag) * twinkle * starVis * 0.54;
    }
  }

  vec3 fogCol = mix(skyHor, skyMid, 0.34);
  fogCol = mix(fogCol, mix(u_hazeCol.rgb, fogCol, 0.72), tintAmt * 0.26);
  vec3 ambCol = mix(skyTop * 0.64, skyMid * 0.72, 0.48);

  // =========================================================================
  // 2) Layer 1: Dual-Depth Dense Futuristic Metropolis Skyline
  // =========================================================================
  if (sy > 0.35 && sy < 0.72) {
    float colsFar = 48.0;
    float cFar = sx * colsFar + 0.22 * sin(sx * 17.0);
    float idF = floor(cFar);
    float lxF = fract(cFar) - 0.5;
    float rHF = hash1(idF * 19.7 + 3.1);
    float rWF = 0.26 + 0.24 * hash1(idF * 31.3 + 7.9);
    float valley = 0.090 * exp(-pow((sx - 0.50) / 0.15, 2.0));
    float slopeF = (hash1(idF * 7.1) - 0.5) * 0.022 * lxF;
    float topF = 0.44 + pow(rHF, 1.45) * 0.14 + valley + slopeF;
    float relF = clamp((sy - topF) / max(0.04, 0.68 - topF), 0.0, 1.0);
    float hwF = rWF * (0.60 + 0.40 * pow(max(relF, 0.0001), 0.50));
    float mFar = (1.0 - smoothstep(hwF - 0.04, hwF + 0.06, abs(lxF))) * smoothstep(topF - aa * 1.4, topF + aa * 1.6, sy);
    float shelfF = smoothstep(0.575 - aa * 2.0, 0.605 + aa * 2.0, sy);
    float farAny = max(mFar, shelfF);
    if (farAny > 0.004) {
      float litSide = smoothstep(-0.30, 0.30, lxF * sunDir3.x);
      vec3 farTone = mix(ambCol * 0.62, fogCol, 0.70 + 0.14 * rainAmt);
      farTone += keyCol * litSide * mFar * mix(0.10, 0.03, rainAmt);
      col = mix(col, farTone, farAny * 0.88);
    }

    float colsMid = 26.0;
    float cMid = sx * colsMid + 0.35;
    float idM = floor(cMid);
    float lxM = fract(cMid) - 0.5;
    float rHM = hash1(idM * 23.1 + 11.4);
    float rWM = 0.18 + 0.22 * hash1(idM * 41.7 + 5.3);
    float slopeM = (hash1(idM * 13.7) - 0.5) * 0.038 * lxM;
    float topM = 0.46 + pow(rHM, 1.25) * 0.12 + valley * 0.92 + slopeM;
    float relM = clamp((sy - topM) / max(0.04, 0.68 - topM), 0.0, 1.0);
    float hwM = rWM * (0.58 + 0.42 * pow(max(relM, 0.0001), 0.48));
    float mMid = (1.0 - smoothstep(hwM - 0.04, hwM + 0.05, abs(lxM))) * smoothstep(topM - aa * 1.2, topM + aa * 1.4, sy);
    if (mMid > 0.004) {
      float litSide = smoothstep(-0.28, 0.28, lxM * sunDir3.x);
      vec3 midTone = mix(ambCol * 0.52, fogCol, 0.56 + 0.16 * rainAmt);
      midTone += keyCol * litSide * mix(0.14, 0.05, rainAmt);
      if (nightLit > 0.05) {
        float winRow = floor(sy * 145.0);
        float dWin = step(0.70, hash21(vec2(idM * 2.9, winRow)))
                   * smoothstep(topM + 0.015, topM + 0.04, sy)
                   * (1.0 - smoothstep(0.61, 0.69, sy));
        vec3 dwCol = mix(coolWin, warmWin, step(0.30, hash1(idM + winRow * 0.3)));
        midTone += dwCol * dWin * nightLit * 0.24;
      }
      col = mix(col, midTone, mMid * 0.92);
    }
  }

  // =========================================================================
  // 3) Layer 2: Far-Mid Architectural Landmarks & Anchored High Skybridges
  // =========================================================================
  if (sy > 0.12) {
    // High structural skybridges firmly anchored inside flanking towers (zero floating ends!)
    vec4 brL = evalArchSkybridge(uv, 0.165, 0.286, 0.438, 0.010, 0.036, 0.0038, aa, detail, nightLit, dayGreen, rainAmt, keyCol, ambCol, skyHor, warmWin, greenCol, fogCol, 0.48, u_cloudTime, 2.1);
    col = mix(col, brL.rgb, brL.a);
    vec4 brR = evalArchSkybridge(uv, 0.728, 0.945, 0.408, 0.012, 0.044, 0.0040, aa, detail, nightLit, dayGreen, rainAmt, keyCol, ambCol, skyHor, warmWin, greenCol, fogCol, 0.44, u_cloudTime, 5.4);
    col = mix(col, brR.rgb, brR.a);

    vec4 f1 = evalArchTower(uv, 0.184, 0.245, 0.96, 0.032, 0.008, 2, 3.7, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.44, u_cloudTime);
    col = mix(col, f1.rgb, f1.a);

    vec4 f2 = evalArchTower(uv, 0.386, 0.342, 0.96, 0.028, -0.010, 1, 8.2, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.46, u_cloudTime);
    col = mix(col, f2.rgb, f2.a);

    vec4 f2b = evalArchTower(uv, 0.448, 0.445, 0.96, 0.021, 0.005, 2, 12.1, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.56, u_cloudTime);
    col = mix(col, f2b.rgb, f2b.a);

    vec4 f3 = evalArchTower(uv, 0.614, 0.312, 0.96, 0.030, 0.008, 2, 14.9, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.44, u_cloudTime);
    col = mix(col, f3.rgb, f3.a);

    vec4 f4 = evalArchTower(uv, 0.838, 0.215, 0.96, 0.042, -0.012, 1, 21.3, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.38, u_cloudTime);
    col = mix(col, f4.rgb, f4.a);
  }

  // =========================================================================
  // 4) Layer 3a: Canyon Valley Floor, Mid-City Urban Fabric & Reflective Canal
  //    (Rendered BEFORE Hero Midground Towers so hero podiums sit cleanly ON
  //     the ground instead of being obscured behind the canyon floor!)
  // =========================================================================
  if (sy > 0.58) {
    float pz = clamp((sy - 0.60) / 0.40, 0.0, 1.0);
    float floorMask = smoothstep(0.60, 0.70, sy);

    float perspG = 1.0 / (0.14 + pz * 0.86);
    vec2 gPos = vec2((sx - 0.50) * aspect * 1.45 * perspG, perspG * 1.85);

    // Deep slate metropolitan plaza base (clean & calm — zero zebra wave stripes!)
    vec3 groundCol = mix(fogCol * 0.78, ambCol * 0.24, pow(max(pz, 0.0001), 0.52));

    // Organic curved eco-avenues & plaza ribbons (flowing parametric layout — zero checkerboard!)
    vec2 flowPos = vec2(gPos.x + 0.65 * sin(gPos.y * 0.62 + 0.4), gPos.y + 0.32 * cos(gPos.x * 0.55));
    vec2 blkF = fract(flowPos * vec2(0.85, 1.15));
    float avenueLine = (1.0 - smoothstep(0.0, 0.055, min(blkF.x, 1.0 - blkF.x)))
                     + (1.0 - smoothstep(0.0, 0.055, min(blkF.y, 1.0 - blkF.y)));
    avenueLine = clamp(avenueLine, 0.0, 1.0);
    vec3 plazaStone = mix(ambCol * 0.34, keyCol * 0.36 + ambCol * 0.24, 0.35 * (1.0 - rainAmt));
    groundCol = mix(groundCol, plazaStone, avenueLine * 0.44 * smoothstep(0.08, 0.48, pz));

    // Rich sunlit urban eco-parkways & clustered riverbank trees in Morning/Noon daylight
    if (dayGreen > 0.04) {
      float parkPatch = smoothstep(0.24, 0.68, vnoise2(flowPos * 0.58 + vec2(4.2, 1.7)));
      float canopyFine = detail > 0.35
        ? vnoise2(gPos * 16.0 + vec2(11.3, 7.1)) * 0.52 + vnoise2(gPos * 38.0 + vec2(3.1, 8.9)) * 0.48
        : 0.55;
      float canopyMask = parkPatch * smoothstep(0.18, 0.76, canopyFine + 0.22) * (1.0 - avenueLine * 0.80);
      vec3 treeShade = mix(greenCol * 0.62, greenCol * 1.40 + keyCol * 0.14, clamp(canopyFine * 1.20, 0.0, 1.0));
      groundCol = mix(groundCol, treeShade, canopyMask * dayGreen * smoothstep(0.08, 0.34, pz) * 0.72);
    }

    // Winding ecological canal emerging softly from mid-canyon mist with fine anisotropic ripples
    float riverFade = smoothstep(0.14, 0.34, pz);
    float riverX = 0.472 - 0.068 * sin(pz * 3.5 + 0.42) - 0.032 * pow(max(pz, 0.0001), 1.35);
    float riverHalfW = 0.011 + 0.062 * pow(max(pz, 0.0001), 1.28);
    float dRiver = abs(sx - riverX);
    float riverMask = (1.0 - smoothstep(riverHalfW - aa * 1.6, riverHalfW + aa * 2.0, dRiver)) * riverFade;
    float bankShadow = (1.0 - smoothstep(riverHalfW * 0.85, riverHalfW * 1.26, dRiver)) * (1.0 - riverMask * 0.7) * riverFade;

    if (riverMask > 0.004) {
      vec2 wUv1 = vec2(gPos.x * 12.0, gPos.y * 42.0 - u_cloudTime * 0.24);
      vec2 wUv2 = vec2(gPos.x * 26.0 + 3.1, gPos.y * 82.0 - u_cloudTime * 0.36);
      float rip1 = vnoise2(wUv1) - 0.5;
      float rip2 = detail > 0.35 ? (vnoise2(wUv2) - 0.5) : 0.0;
      float ripMix = rip1 * 0.60 + rip2 * 0.40;

      vec3 wNorm = normalize(vec3(ripMix * 0.09, 1.0, ripMix * 0.22));
      vec3 wView = normalize(vec3((sx - 0.5) * 0.48, 0.24 + 0.20 * pz, -1.0));
      vec3 wRefl = reflect(wView, wNorm);
      vec3 skyWater = sampleEnvSky(vec3(wRefl.x, abs(wRefl.y) * 0.68, wRefl.z), skyTop, skyMid, skyHor, keyCol, sunDir3, ambCol, rainAmt);

      float edgeAO = smoothstep(0.55, 1.0, dRiver / max(riverHalfW, 0.005));
      vec3 waterDeep = mix(vec3(0.042, 0.130, 0.172), ambCol * 0.32, 0.48);
      vec3 waterCol = mix(waterDeep, skyWater * 0.86, (0.48 + 0.30 * (1.0 - pz * 0.40)) * (1.0 - edgeAO * 0.38));

      if (nightLit > 0.05) {
        float colBand = 0.5 + 0.5 * sin(gPos.x * 11.0 + 1.2);
        float fineGlint = pow(max(0.0, 0.52 + ripMix * 2.15), 8.0);
        float glintMask = (0.30 + 0.70 * edgeAO) * (0.45 + 0.55 * colBand);
        waterCol += mix(warmWin, coolWin, step(0.76, hash1(floor(gPos.x * 7.0)))) * fineGlint * glintMask * nightLit * 0.60;
      }
      groundCol = mix(groundCol, waterCol, riverMask);
    }
    groundCol *= (1.0 - bankShadow * 0.32);

    // Fine sparkling boulevard & plaza streetlight constellations along avenues at dusk/night
    if (nightLit > 0.04) {
      vec2 stUv = gPos * 5.2;
      vec2 stId = floor(stUv);
      vec2 stF = fract(stUv) - 0.5;
      float stRnd = hash21(stId + vec2(7.3, 19.1));
      float stDot = exp(-dot(stF, stF) * 34.0) * smoothstep(0.64, 0.93, stRnd);
      vec3 stCol = mix(coolWin, warmWin, step(0.24, hash21(stId + 2.7)));
      float boostAlongRoad = 0.55 + 0.85 * avenueLine;
      groundCol += stCol * stDot * boostAlongRoad * (1.0 - riverMask * 0.92) * nightLit * smoothstep(0.08, 0.38, pz) * 0.56;
    }

    float canyonFog = (1.0 - smoothstep(0.02, 0.48, pz)) * (0.56 + 0.20 * rainAmt);
    col = mix(col, mix(groundCol, fogCol, canyonFog), floorMask * 0.96);

    // Mid-canyon low-rise sculptural curved pavilions & terraced district anchoring towers seamlessly (zero square boxes!)
    if (sy > 0.59 && sy < 0.78) {
      float colsLow = 20.0;
      float cLow = sx * colsLow + 0.18 * sin(sx * 9.0);
      float idL = floor(cLow);
      float lxL = fract(cLow) - 0.5;
      float rHL = hash1(idL * 13.3 + 6.7);
      float rWL = 0.28 + 0.18 * hash1(idL * 27.9 + 2.1);
      float canalClear = smoothstep(0.045, 0.105, abs(sx - 0.478));
      float topL = 0.628 + rHL * 0.048;
      float botL = 0.715 + hash1(idL * 9.1) * 0.038;
      float relY = clamp((sy - topL) / max(0.02, botL - topL), 0.0, 1.0);
      // Graceful curved dome-arch & diagonal-bevel roofs + subtle outward skirt taper (zero flat rectangular blocks!)
      float uNorm = clamp(lxL / max(rWL, 0.08), -1.0, 1.0);
      float archRoof = 0.024 * uNorm * uNorm + (hash1(idL * 5.3) - 0.5) * 0.018 * uNorm;
      float curHW = rWL * (0.76 + 0.24 * pow(max(relY, 0.0001), 0.55));
      float lowMask = (1.0 - smoothstep(curHW - 0.04, curHW + 0.05, abs(lxL)))
                    * smoothstep(topL + archRoof - aa, topL + archRoof + aa * 1.5, sy)
                    * (1.0 - smoothstep(botL - 0.018, botL + 0.014, sy))
                    * canalClear;
      if (lowMask > 0.004) {
        float lLit = smoothstep(-0.38, 0.38, lxL * sunDir3.x);
        vec3 lowCol = mix(ambCol * 0.34, skyMid * 0.46 + keyCol * 0.20, lLit * 0.68 + 0.14);
        // Subtle sunlit glass glazing bands & fine evening/night strip lights
        float lRow = floor(sy * 185.0);
        float lBand = smoothstep(0.22, 0.44, fract(sy * 185.0)) * (1.0 - smoothstep(0.64, 0.84, fract(sy * 185.0)));
        lowCol += skyHor * lBand * 0.08 * (1.0 - nightLit * 0.5);
        if (nightLit > 0.05) {
          float lWin = step(0.56, hash21(vec2(idL * 3.1, lRow))) * lBand;
          lowCol += mix(coolWin, warmWin, step(0.26, hash1(idL + lRow * 0.7))) * lWin * nightLit * 0.44;
        }
        col = mix(col, mix(lowCol, fogCol, 0.42 + 0.18 * rainAmt), lowMask * 0.86);
      }
    }
  }

  // =========================================================================
  // 5) Layer 3b: Grand Ecological Arch Skybridge & Hero Midground Landmarks
  //    (Standing solidly ON the canyon floor with curved perspective footprints!)
  // =========================================================================
  vec4 grandBr = evalArchSkybridge(uv, 0.278, 0.742, 0.562, 0.018, 0.068, 0.0056, aa, detail, nightLit, dayGreen, rainAmt, keyCol, ambCol, skyHor, warmWin, greenCol, fogCol, 0.26, u_cloudTime, 9.7);
  col = mix(col, grandBr.rgb, grandBr.a);

  // Hero Left Helical Dual-Exoskeleton Supertall + curved concentric eco-podium
  vec4 heroL = evalArchTower(uv, 0.282, 0.014, 0.835, 0.044, -0.006, 0, 11.4, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.16, u_cloudTime);
  col = mix(col, heroL.rgb, heroL.a);

  // Mid-Right Refined Cantilevered Eco-Terrace Tower
  vec4 ecoR = evalArchTower(uv, 0.668, 0.415, 0.798, 0.032, 0.004, 3, 27.6, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.22, u_cloudTime);
  col = mix(col, ecoR.rgb, ecoR.a);

  // Hero Right Twin-Blade Split Sail Spire with staggered depth footing
  vec4 heroR = evalArchTower(uv, 0.748, 0.088, 0.816, 0.048, 0.014, 1, 33.1, aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, coolWin, greenCol, fogCol, 0.15, u_cloudTime);
  col = mix(col, heroR.rgb, heroR.a);

  // =========================================================================
  // 6) Layer 4: Foreground Waterfront Glass Dome Atrium & Sweeping 3D Viaducts
  // =========================================================================
  if (sy > 0.62) {
    float pz = clamp((sy - 0.60) / 0.40, 0.0, 1.0);

    // Single iconic asymmetric glass diagrid dome cultural center on the right waterfront plaza
    vec4 dome = evalGlassDomeAtrium(uv, vec2(0.695, 0.868), vec2(0.118, 0.088), aa, detail, nightLit, dayGreen, rainAmt, sunDir3, skyTop, skyMid, skyHor, keyCol, ambCol, warmWin, greenCol, fogCol);
    col = mix(col, dome.rgb, dome.a);

    // Hero S-Curve Elevated Ring Viaduct 1 sweeping smoothly from bottom-left across canal into mid-canyon district
    float r1X = 0.534 - 0.258 * pow(max(pz, 0.0001), 1.28) + 0.108 * sin(pz * 3.14159);
    float rW1 = 0.0055 + 0.038 * pow(max(pz, 0.0001), 1.28);
    float r1Fade = smoothstep(0.16, 0.34, pz);

    // Graceful Merging Collector Ramp 2 sweeping cleanly from lower-right beneath Hero Viaduct 1
    float pz2 = clamp((sy - 0.822) / 0.178, 0.0, 1.0);
    float r2X = 0.484 + 0.320 * pow(max(pz2, 0.0001), 1.15) - 0.040 * sin(pz2 * 3.14159);
    float rW2 = 0.009 + 0.023 * pow(max(pz2, 0.0001), 1.15);
    float r2Fade = smoothstep(0.0, 0.18, pz2);

    float dR1 = abs(sx - r1X);
    float dR2 = abs(sx - r2X);

    // Soft cast shadow beneath elevated decks
    float deckShad1 = (1.0 - smoothstep(rW1 * 0.85, rW1 * 1.52, abs(sx - (r1X + rW1 * 0.30)))) * r1Fade;
    float deckShad2 = (1.0 - smoothstep(rW2 * 0.85, rW2 * 1.52, abs(sx - (r2X + rW2 * 0.26)))) * r2Fade;
    col *= (1.0 - max(deckShad1, deckShad2) * 0.20);

    float mR1 = (1.0 - smoothstep(rW1 - aa, rW1 + aa * 1.2, dR1)) * r1Fade;
    float mR2 = (1.0 - smoothstep(rW2 - aa, rW2 + aa * 1.2, dR2)) * r2Fade;
    float fascia1 = (1.0 - smoothstep(0.0, rW1 * 0.22 + aa, abs(sx - (r1X + rW1 * 1.06)))) * r1Fade;
    float fascia2 = (1.0 - smoothstep(0.0, rW2 * 0.22 + aa, abs(sx - (r2X + rW2 * 1.06)))) * r2Fade;
    float rail1 = (1.0 - smoothstep(0.0, aa * 1.9 + rW1 * 0.068, abs(dR1 - rW1 * 0.94))) * r1Fade;
    float rail2 = (1.0 - smoothstep(0.0, aa * 1.9 + rW2 * 0.068, abs(dR2 - rW2 * 0.94))) * r2Fade;

    float sPersp1 = 2.15 / (0.14 + pz);
    float sPersp2 = 1.75 / (0.24 + pz2);
    // Subtle perspective dashed lane markings visible on clean daytime asphalt
    float dash1 = step(0.42, fract(sPersp1 * 3.8));
    float laneMark1 = (1.0 - smoothstep(0.0, aa * 1.2 + rW1 * 0.022, dR1)) * r1Fade * smoothstep(0.28, 0.72, pz) * (0.35 + 0.45 * dash1);

    vec3 deckAsphalt = mix(ambCol * 0.34, skyMid * 0.46 + keyCol * 0.12, 0.30 + 0.28 * rainAmt);
    vec3 concreteLit = mix(ambCol * 0.48, keyCol * 0.68 + vec3(0.14), 0.58) * mix(0.62, 1.0, 1.0 - nightLit * 0.38);
    vec3 concreteShade = mix(ambCol * 0.30, keyCol * 0.38 + vec3(0.08), 0.36);

    col = mix(col, concreteShade, fascia2 * 0.88);
    col = mix(col, deckAsphalt, mR2 * 0.96);
    col = mix(col, concreteLit, rail2 * 0.82);

    col = mix(col, concreteShade, fascia1 * 0.92);
    col = mix(col, deckAsphalt * 1.04, mR1 * 0.97);
    col = mix(col, concreteLit * 0.72, laneMark1 * 0.42);
    col = mix(col, concreteLit, rail1 * 0.88);

    // Silky long-exposure bidirectional traffic light ribbons & wet asphalt glow
    float trafficVis = mix(0.20, 1.0, nightLit);
    if (trafficVis > 0.05) {
      float lane1A = exp(-pow((sx - (r1X - rW1 * 0.34)) / max(rW1 * 0.16, 0.0012), 2.0)) * r1Fade;
      float lane1B = exp(-pow((sx - (r1X + rW1 * 0.34)) / max(rW1 * 0.16, 0.0012), 2.0)) * r1Fade;
      float flow1A = pow(max(0.0, sin(sPersp1 * 2.25 - u_cloudTime * 0.34)), 10.0) * 0.88
                   + pow(max(0.0, sin(sPersp1 * 3.85 - u_cloudTime * 0.46 + 1.9)), 14.0) * 0.62;
      float flow1B = pow(max(0.0, sin(sPersp1 * 2.05 + u_cloudTime * 0.28 + 0.7)), 10.0) * 0.88
                   + pow(max(0.0, sin(sPersp1 * 3.45 + u_cloudTime * 0.40 + 3.1)), 14.0) * 0.58;

      float lane2A = exp(-pow((sx - (r2X - rW2 * 0.32)) / max(rW2 * 0.17, 0.0012), 2.0)) * r2Fade * (1.0 - mR1 * 0.96);
      float lane2B = exp(-pow((sx - (r2X + rW2 * 0.32)) / max(rW2 * 0.17, 0.0012), 2.0)) * r2Fade * (1.0 - mR1 * 0.96);
      float flow2A = pow(max(0.0, sin(sPersp2 * 2.45 - u_cloudTime * 0.32 + 2.4)), 10.0);
      float flow2B = pow(max(0.0, sin(sPersp2 * 2.15 + u_cloudTime * 0.26 + 4.1)), 10.0);

      vec3 headCol = mix(vec3(1.00, 0.87, 0.64), warmWin, 0.42);
      vec3 tailCol = vec3(0.96, 0.27, 0.22);
      vec3 trafficGlow = headCol * (lane1A * flow1A + lane2A * flow2A * 0.78)
                       + tailCol * (lane1B * flow1B * 0.88 + lane2B * flow2B * 0.72);
      vec3 wetStreak = (headCol * (lane1A + lane2A * 0.62) + tailCol * (lane1B + lane2B * 0.62) * 0.68)
                     * (0.14 + 0.20 * rainAmt) * nightLit;
      col += (trafficGlow * 0.96 + wetStreak) * trafficVis;
    }

    // Gentle atmospheric canyon mist tying viaducts, dome & tower bases into one cohesive space
    float mistBand = smoothstep(0.58, 0.70, sy) * (1.0 - smoothstep(0.84, 0.97, sy));
    if (mistBand > 0.01) {
      vec2 mUv = vec2(sx * 4.2 + u_cloudTime * 0.004, sy * 6.0 + u_cloudTime * 0.011);
      float mNoise = fbmClouds(mUv, 0.0);
      float mistAmt = smoothstep(0.34, 0.80, mNoise) * mistBand * mix(0.16, 0.38, rainAmt);
      vec3 mistTone = mix(fogCol, fogCol + warmWin * 0.18, nightLit * 0.52);
      col = mix(col, mistTone, mistAmt);
    }
  }

  // =========================================================================
  // 6) Layer 5: Moody Architectural Close Flanking "Window-Refuge" Wings
  //    (Restrained dark-titanium foreground framing echoing our 4K anchor plates:
  //     deep gunmetal slabs, bold sculpted curved exoskeleton ribs, crisp dark
  //     reflective glazing & warm cozy recessed interior floors — never noisy!)
  // =========================================================================
  // Close Left Monumental Dark-Gunmetal Parametric Wing + Sweeping Lower Terrace
  if (sx < 0.26) {
    float upperCurve = 0.132 - 0.026 * smoothstep(0.0, 0.56, sy) + 0.010 * sin(sy * 3.14159);
    float lowerTerrace = 0.118 * pow(smoothstep(0.72, 1.0, sy), 1.65);
    float leftEdge = upperCurve + lowerTerrace;
    float leftMask = 1.0 - smoothstep(leftEdge - aa, leftEdge + aa, sx);

    if (leftMask > 0.003) {
      float distFromEdge = max(0.0, leftEdge - sx);
      float innerDist = clamp(distFromEdge / max(leftEdge, 0.06), 0.0, 1.0);
      float wingNx = mix(0.90, 0.26, pow(innerDist, 0.64));
      float wingNz = sqrt(max(0.04, 1.0 - wingNx * wingNx));
      vec3 wN = normalize(vec3(wingNx, 0.04, wingNz));
      vec3 wV = vec3(0.0, 0.0, 1.0);

      // Refined fine-pitch perspective floor slabs & recessed dark architectural glass
      float floorPersp = sy * 48.0 + innerDist * (sy - 0.50) * 9.0;
      float fIdx = floor(floorPersp);
      float fFrac = fract(floorPersp);
      float slabShadow = smoothstep(0.26, 0.40, fFrac) * (1.0 - smoothstep(0.54, 0.74, fFrac));
      float glassBand = smoothstep(0.18, 0.28, fFrac) * (1.0 - smoothstep(0.84, 0.94, fFrac));

      float bayCoord = distFromEdge * 54.0;
      float bIdx = floor(bayCoord);
      float bFrac = fract(bayCoord);
      float mullion = smoothstep(0.06, 0.15, bFrac) * (1.0 - smoothstep(0.85, 0.94, bFrac));
      float pRnd = hash21(vec2(bIdx * 1.9 + 3.1, fIdx * 2.3 + 7.7));

      // Monumental sculptural sweeping X-braced dark-titanium exoskeleton + cast shadow
      float ribU1 = distFromEdge * 5.8 + sy * 2.2 + 0.14 * sin(sy * 3.6);
      float ribU2 = distFromEdge * 5.8 - sy * 2.0 + 0.44;
      float dR1 = abs(sin(ribU1 * 3.14159));
      float dR2 = abs(sin(ribU2 * 3.14159));
      float diag1 = 1.0 - smoothstep(0.045, 0.095, dR1);
      float diag2 = 1.0 - smoothstep(0.045, 0.095, dR2);
      float edgeColumn = 1.0 - smoothstep(0.004, 0.015, distFromEdge);
      float ribMask = max(max(diag1, diag2 * 0.88), edgeColumn);
      float ribCastShad = max(
        1.0 - smoothstep(0.05, 0.18, abs(sin((ribU1 - 0.08) * 3.14159))),
        1.0 - smoothstep(0.05, 0.18, abs(sin((ribU2 - 0.08) * 3.14159)))
      ) * 0.82;

      // Deep restrained dark-slate foreground framing (lets the illuminated midground city sing!)
      vec3 gN = normalize(wN + vec3((pRnd - 0.5) * 0.08, (fract(pRnd * 13.7) - 0.5) * 0.06, 0.0));
      vec3 envRefl = sampleEnvSky(reflect(-wV, gN), skyTop, skyMid, skyHor, keyCol, sunDir3, ambCol, rainAmt);
      float wNdl = max(0.0, dot(wN, sunDir3));
      float wFresnel = 0.06 + 0.94 * pow(1.0 - max(0.06, dot(gN, wV)), 3.4);

      vec3 glassCol = mix(ambCol * 0.11, envRefl * 0.58, wFresnel * mix(0.56, 0.34, rainAmt) * mix(0.46, 1.0, 1.0 - nightLit * 0.54));
      glassCol *= mix(1.0, 0.90 + 0.20 * pRnd, detail * glassBand);
      vec3 slabCol = mix(ambCol * 0.16, keyCol * 0.24 + ambCol * 0.22, wNdl * 0.62 + 0.10);

      vec3 wingCol = mix(slabCol, glassCol, glassBand * mix(1.0, mullion, detail * 0.78));
      wingCol *= (1.0 - max(slabShadow * 0.52, ribCastShad * 0.68) * (1.0 - ribMask));

      // Warm cozy recessed interior galleries (the intimate refuge glow just one pane away)
      float floorRow = hash1(fIdx * 5.7 + 2.1);
      float suiteOcc = hash21(vec2(floor(bIdx * 0.42) + 3.1, fIdx * 1.3 + 5.1));
      float gLit = smoothstep(mix(0.84, 0.40, floorRow), 0.90, suiteOcc)
                 * glassBand * mix(1.0, mullion, detail * 0.78) * (1.0 - ribMask * 0.94);
      float ceilGrad = mix(0.40, 1.24, 1.0 - smoothstep(0.22, 0.82, fFrac));
      float depthFade = smoothstep(0.012, 0.032, distFromEdge);
      wingCol += warmWin * gLit * ceilGrad * depthFade * (0.08 + 0.92 * nightLit) * mix(0.58, 0.94, detail);

      // Sculpted dark brushed-gunmetal exoskeleton ribs with refined metallic bevel
      float ribBevel = 1.0 - smoothstep(0.008, 0.042, min(dR1, dR2));
      vec3 exoCol = mix(ambCol * 0.16, keyCol * 0.34 + vec3(0.09, 0.10, 0.12), wNdl * 0.58 + ribBevel * 0.32 + 0.08);
      float crispChamfer = exp(-distFromEdge * 340.0);
      exoCol += mix(keyCol, skyHor, 0.35) * crispChamfer * mix(0.46, 0.24, rainAmt);
      wingCol = mix(wingCol, exoCol, ribMask * mix(0.78, 0.95, detail));

      // Subtle dark-emerald landscaped rooftop trim strictly along the wide lower balcony shelf in daylight
      if (dayGreen > 0.04 && sy > 0.76) {
        float shelfTrim = (1.0 - smoothstep(0.006, 0.024, abs(distFromEdge - 0.022))) * smoothstep(0.76, 0.88, sy);
        float foliage = detail > 0.25 ? mix(0.6, vnoise2(vec2(distFromEdge * 120.0, sy * 130.0)), smoothstep(0.25, 0.60, detail)) : 0.6;
        wingCol = mix(wingCol, greenCol * (0.68 + 0.58 * foliage), shelfTrim * dayGreen * 0.75 * (1.0 - ribMask * 0.7));
      }

      col = mix(col, mix(wingCol, fogCol, 0.02 + 0.04 * rainAmt), leftMask);
    }
  }

  // Close Right Sleek Asymmetric Dark-Glass Tower Corner (lean, dark & understated)
  if (sx > 0.86) {
    float rightEdge = 0.924
      - 0.012 * smoothstep(0.05, 0.76, sy)
      - 0.038 * pow(smoothstep(0.78, 1.0, sy), 1.85);
    float rightMask = smoothstep(rightEdge - aa, rightEdge + aa, sx);

    if (rightMask > 0.003) {
      float distFromEdge = max(0.0, sx - rightEdge);
      float innerDist = clamp(distFromEdge / max(1.0 - rightEdge, 0.05), 0.0, 1.0);
      float wingNx = -mix(0.90, 0.30, pow(innerDist, 0.64));
      float wingNz = sqrt(max(0.04, 1.0 - wingNx * wingNx));
      vec3 wN = normalize(vec3(wingNx, 0.04, wingNz));
      vec3 wV = vec3(0.0, 0.0, 1.0);

      float floorPersp = sy * 52.0 + innerDist * (sy - 0.50) * 7.5;
      float fIdx = floor(floorPersp);
      float fFrac = fract(floorPersp);
      float slabShadow = smoothstep(0.24, 0.38, fFrac) * (1.0 - smoothstep(0.52, 0.70, fFrac));
      float glassBand = smoothstep(0.18, 0.28, fFrac) * (1.0 - smoothstep(0.84, 0.94, fFrac));

      float bayCoord = distFromEdge * 58.0;
      float bIdx = floor(bayCoord);
      float bFrac = fract(bayCoord);
      float mullion = smoothstep(0.06, 0.15, bFrac) * (1.0 - smoothstep(0.85, 0.94, bFrac));
      float pRnd = hash21(vec2(bIdx * 2.1 + 7.1, fIdx * 1.9 + 11.7));

      float ribU = distFromEdge * 6.8 - sy * 2.1 + 0.18;
      float dRib = abs(sin(ribU * 3.14159));
      float diagRib = 1.0 - smoothstep(0.042, 0.092, dRib);
      float edgeColumn = 1.0 - smoothstep(0.003, 0.012, distFromEdge);
      float ribMask = max(diagRib * 0.84, edgeColumn);

      vec3 gN = normalize(wN + vec3((pRnd - 0.5) * 0.08, (fract(pRnd * 15.1) - 0.5) * 0.06, 0.0));
      vec3 envRefl = sampleEnvSky(reflect(-wV, gN), skyTop, skyMid, skyHor, keyCol, sunDir3, ambCol, rainAmt);
      float wNdl = max(0.0, dot(wN, sunDir3));
      float wFresnel = 0.06 + 0.94 * pow(1.0 - max(0.06, dot(gN, wV)), 3.4);

      vec3 glassCol = mix(ambCol * 0.12, envRefl * 0.60, wFresnel * mix(0.58, 0.36, rainAmt) * mix(0.48, 1.0, 1.0 - nightLit * 0.54));
      glassCol *= mix(1.0, 0.90 + 0.20 * pRnd, detail * glassBand);
      vec3 slabCol = mix(ambCol * 0.17, keyCol * 0.25 + ambCol * 0.22, wNdl * 0.62 + 0.10);

      vec3 wingCol = mix(slabCol, glassCol, glassBand * mix(1.0, mullion, detail * 0.78));
      wingCol *= (1.0 - slabShadow * 0.48 * (1.0 - ribMask));

      float floorRow = hash1(fIdx * 6.3 + 9.4);
      float occ = hash21(vec2(floor(bIdx * 0.44) + 7.1, fIdx * 1.5 + 11.7));
      float lit = smoothstep(mix(0.86, 0.44, floorRow), 0.92, occ)
                * glassBand * mix(1.0, mullion, detail * 0.78) * (1.0 - ribMask * 0.92);
      float ceilGrad = mix(0.40, 1.22, 1.0 - smoothstep(0.22, 0.82, fFrac));
      float depthFade = smoothstep(0.010, 0.026, distFromEdge);
      vec3 wTone = mix(coolWin, warmWin, step(0.30, hash1(fIdx * 5.1)));
      wingCol += wTone * lit * ceilGrad * depthFade * (0.08 + 0.92 * nightLit) * mix(0.54, 0.88, detail);

      float crispChamfer = exp(-distFromEdge * 360.0);
      vec3 exoCol = mix(ambCol * 0.17, keyCol * 0.34 + vec3(0.09, 0.10, 0.12), wNdl * 0.58 + 0.12);
      exoCol += mix(keyCol, skyHor, 0.32) * crispChamfer * mix(0.46, 0.24, rainAmt);
      wingCol = mix(wingCol, exoCol, ribMask * mix(0.76, 0.94, detail));

      col = mix(col, mix(wingCol, fogCol, 0.02 + 0.04 * rainAmt), rightMask);
    }
  }

  // =========================================================================
  // 7) Center Greeting Poise, Luminance Ceiling & Gentle Filmic Roll-Off
  // =========================================================================
  if (u_scrimAmt > 0.001 && u_refractMode < 0.5) {
    vec2 ds = (vec2(sx, sy) - vec2(0.50, 0.36)) / vec2(0.28, 0.34);
    float sc = 1.0 - smoothstep(0.0, 1.0, length(ds));
    vec3 poiseCol = mix(skyTop * 0.86, skyMid * 0.84, 0.50);
    float scStrength = mix(0.24, 0.18, wN + wM * 0.6) * u_scrimAmt;
    col = mix(col, poiseCol, sc * scStrength);
  }

  float normCeil = clamp((u_dayLumCeil - 0.35) / 0.50, 0.0, 1.0);
  float brightScale = mix(0.52, 1.05, normCeil);
  col *= brightScale;

  float lum = dot(max(col, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722));
  float softCap = mix(0.36, 0.79, normCeil);
  if (lum > softCap && u_refractMode < 0.5) {
    float compressed = softCap + (lum - softCap) / (1.0 + (lum - softCap) * 2.5);
    col *= compressed / max(lum, 0.001);
  }

  if (u_boostOn > 0.5) {
    float depthCurve = smoothstep(0.0, 0.34, sy) * (1.0 - smoothstep(0.76, 1.0, sy));
    col = mix(col * 0.96, col * 1.04, depthCurve);
  }

  outColor = vec4(clamp(col, 0.042, 0.94), 1.0);
}`

// Pass 0e: Image & Video Theme-Harmonizing Tonal Grading + Anti-Crush Luminance Clamp
export const FS_TONAL_GRADE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_srcTex;
uniform vec2 u_srcSize;
uniform vec2 u_dstSize;
uniform vec3 u_baseTop;
uniform vec3 u_baseMid;
uniform vec3 u_baseBot;
uniform vec3 u_bokeh1;
uniform vec3 u_warmCol;
uniform float u_dayMix;
uniform float u_dayLumCeil;
uniform float u_tintStrength;
uniform float u_refractMode;
uniform float u_scrimAmt;
uniform float u_boostOn;

vec2 coverUV(vec2 uv) {
  float srcAsp = u_srcSize.x / max(1.0, u_srcSize.y);
  float dstAsp = u_dstSize.x / max(1.0, u_dstSize.y);
  vec2 outUv = uv;
  if (srcAsp > dstAsp) {
    float sc = dstAsp / srcAsp;
    outUv.x = (outUv.x - 0.5) * sc + 0.5;
  } else {
    float sc = srcAsp / dstAsp;
    outUv.y = (outUv.y - 0.5) * sc + 0.5;
  }
  return clamp(outUv, vec2(0.002), vec2(0.998));
}

void main() {
  vec2 uv = coverUV(v_uv);
  vec3 src;
  if (u_refractMode < 0.5 && u_dstSize.y <= 480.0) {
    vec2 tx = 1.15 / max(vec2(64.0), u_dstSize);
    src = texture(u_srcTex, uv).rgb * 0.40
        + texture(u_srcTex, clamp(uv + vec2(tx.x, 0.0), 0.002, 0.998)).rgb * 0.15
        + texture(u_srcTex, clamp(uv - vec2(tx.x, 0.0), 0.002, 0.998)).rgb * 0.15
        + texture(u_srcTex, clamp(uv + vec2(0.0, tx.y), 0.002, 0.998)).rgb * 0.15
        + texture(u_srcTex, clamp(uv - vec2(0.0, tx.y), 0.002, 0.998)).rgb * 0.15;
  } else {
    src = texture(u_srcTex, uv).rgb;
  }

  float Y = dot(src, vec3(0.2126, 0.7152, 0.0722));
  float baseLum = max(0.07, dot(u_baseMid, vec3(0.2126, 0.7152, 0.0722)));
  float normCeil = clamp((u_dayLumCeil - 0.35) / 0.50, 0.0, 1.0);

  float nightFloor = clamp(baseLum * 0.46, 0.055, 0.115);
  float dayFloor   = clamp(baseLum * 0.62 + 0.035, 0.11, 0.19);
  float floorL = mix(nightFloor, dayFloor, u_dayMix);

  float nightCeil = mix(0.56, 0.82, normCeil);
  float dayCeil   = mix(0.34, 0.68, normCeil);
  float ceilL = clamp(mix(nightCeil, dayCeil, u_dayMix), floorL + 0.14, 0.94);

  // Soft anti-black-crush toe lift only near deep shadows
  float toeL = Y + floorL * exp(-Y / max(0.05, floorL * 1.25));

  // Smooth filmic shoulder compressing bright highlights into [knee..ceilL]
  float knee = ceilL * mix(0.58, 0.72, normCeil);
  float over = max(0.0, toeL - knee);
  float headroom = max(0.06, ceilL - knee);
  float targetY = min(ceilL, min(toeL, knee) + headroom * (over / (over + headroom)));

  float hiSpark = smoothstep(0.56, 0.92, Y) * (1.0 - 0.80 * u_dayMix) * (u_refractMode > 0.5 ? 0.11 : 0.03);
  targetY = clamp(targetY + hiSpark, floorL * 0.92, 0.92);

  float satKeep = mix(1.0, 0.64, u_tintStrength);
  vec3 desat = mix(vec3(Y), src, satKeep);
  vec3 lumAdjusted = desat * (targetY / max(0.025, Y));

  float rampT = clamp((targetY - floorL) / max(0.08, ceilL - floorL), 0.0, 1.0);
  vec3 themeHi = mix(mix(u_baseTop * 1.35, u_bokeh1 * 0.85, 0.45), u_bokeh1 * 0.92, u_dayMix * 0.5);
  vec3 themeCol = rampT < 0.5
    ? mix(u_baseBot, u_baseMid, rampT * 2.0)
    : mix(u_baseMid, themeHi, (rampT - 0.5) * 2.0);
  float tLum = max(0.04, dot(themeCol, vec3(0.2126, 0.7152, 0.0722)));
  vec3 themeMatched = themeCol * (targetY / tLum);

  // Protect genuine warm window and street lights from washing out
  float warmMask = smoothstep(0.04, 0.22, src.r - src.b) * smoothstep(0.24, 0.68, Y);
  float effTint = clamp(u_tintStrength * (1.0 - 0.58 * warmMask), 0.0, 0.92);
  vec3 col = mix(lumAdjusted, themeMatched, effTint);

  col = mix(col, col * 0.72 + u_warmCol * (targetY * 0.48), warmMask * u_tintStrength * 0.24);

  if (u_boostOn > 0.5) {
    col *= 1.03;
  }

  if (u_scrimAmt > 0.001 && u_refractMode < 0.5) {
    float sy = 1.0 - v_uv.y;
    vec2 ds = (vec2(v_uv.x, sy) - vec2(0.50, 0.47)) / vec2(0.32, 0.48);
    float sc = 1.0 - smoothstep(0.0, 1.0, length(ds));
    vec3 scrimBase = mix(u_baseMid * 0.90, themeMatched * 0.88, u_dayMix);
    col = mix(col, scrimBase, sc * 0.22 * u_scrimAmt);
  }

  outColor = vec4(clamp(col, 0.045, 0.94), 1.0);
}`

// Pass 0b: Instanced Seed=11 Optical Aperture Bokeh Lights (Screen Blend)
export const VS_BOKEH = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_posSizeBlur;
layout(location = 2) in vec4 a_colAlpha;

uniform vec2 u_refRes;
uniform float u_sharpMode;
uniform float u_brightMul;
uniform float u_clearMix;

out vec2 v_p;
out vec3 v_col;
out float v_alpha;

void main() {
  float rCss = a_posSizeBlur.z;
  float blurCss = a_posSizeBlur.w;
  float effBlur = u_sharpMode > 0.5 ? (blurCss * 0.85 + 3.0) : (blurCss * 1.15 + 2.5);
  float totalRad = rCss * (u_sharpMode > 0.5 ? 1.06 : 1.08) + effBlur * 1.45;

  vec2 centerNdc = vec2(a_posSizeBlur.x * 2.0 - 1.0, 1.0 - a_posSizeBlur.y * 2.0);
  vec2 radNdc = (vec2(totalRad) / u_refRes) * 2.0;

  // Keep upper-center open sky window clear of stray defocused light orbs while
  // concentrating bokeh on the architectural flanks and lower urban canyon.
  float bx = a_posSizeBlur.x;
  float by = a_posSizeBlur.y;
  float centerSky = (1.0 - smoothstep(0.14, 0.30, abs(bx - 0.50))) * (1.0 - smoothstep(0.36, 0.54, by));
  float archZone = clamp(1.0 - centerSky * (u_sharpMode > 0.5 ? 0.55 : 0.92), 0.08, 1.0);
  float horizonMask = mix(archZone, smoothstep(0.44, 0.62, by) * archZone, u_clearMix);

  gl_Position = vec4(centerNdc + a_quad * radNdc, 0.0, 1.0);
  v_p = a_quad;
  v_col = a_colAlpha.rgb;
  v_alpha = a_colAlpha.a * u_brightMul * horizonMask;
}`

export const FS_BOKEH = `#version 300 es
precision highp float;
in vec2 v_p;
in vec3 v_col;
in float v_alpha;
uniform float u_sharpMode;
out vec4 outColor;

void main() {
  float d = length(v_p);
  if (d >= 1.0) discard;

  // Silky optical lens aperture bokeh: creamy interior disc + delicate luminous rim ring
  float core = 1.0 - smoothstep(u_sharpMode > 0.5 ? 0.16 : 0.22, 0.98, d);
  float rimRing = smoothstep(0.42, 0.72, d) * (1.0 - smoothstep(0.72, 0.96, d));
  float falloff = core * core * (1.12 - 0.18 * core) + rimRing * (u_sharpMode > 0.5 ? 0.26 : 0.16);
  float a = clamp(v_alpha * falloff, 0.0, 0.90);
  outColor = vec4(v_col * a, a);
}`

// Pass 0c: Local-Base Filmic Contrast Sculpting for bgRefract
export const FS_CONTRAST_LIFT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform vec3 u_baseTop;
uniform vec3 u_baseMid;
uniform vec3 u_baseBot;
uniform float u_boostOn;
uniform float u_contrast;
uniform float u_dayMix;
uniform float u_dayLumCeil;
uniform float u_isExternal;

void main() {
  vec3 c = texture(u_tex, v_uv).rgb;

  // Universal local spatial mean pivot works faithfully across both external photos/videos
  // and the full 4-phase x 2-weather procedural metropolis without hardcoding a 2-state sky.
  vec2 o = vec2(0.032, 0.056);
  vec3 pivot = (
    c * 0.20 +
    texture(u_tex, clamp(v_uv + vec2( o.x,  0.0), 0.002, 0.998)).rgb * 0.20 +
    texture(u_tex, clamp(v_uv + vec2(-o.x,  0.0), 0.002, 0.998)).rgb * 0.20 +
    texture(u_tex, clamp(v_uv + vec2( 0.0,  o.y), 0.002, 0.998)).rgb * 0.20 +
    texture(u_tex, clamp(v_uv + vec2( 0.0, -o.y), 0.002, 0.998)).rgb * 0.20
  );
  float pivotLum = max(0.02, dot(pivot, vec3(0.2126, 0.7152, 0.0722)));

  float gain = mix(1.0, u_contrast, u_isExternal > 0.5 ? 0.34 : mix(0.40, 0.30, u_dayMix));
  vec3 sculpted = pivot + (c - pivot) * gain;
  float lum = dot(max(sculpted, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722));
  float hiMask = smoothstep(pivotLum * 1.24, pivotLum * 2.10, lum);
  vec3 lifted = max(sculpted, vec3(0.045)) * (1.0 + hiMask * max(0.0, u_contrast - 1.0) * mix(0.32, 0.16, u_dayMix));
  vec3 outRgb = lifted / (1.0 + max(lifted - vec3(0.70), vec3(0.0)) * 1.65);
  outColor = vec4(clamp(outRgb, 0.04, 0.92), 1.0);
}`

// Pass 0d: 13-Tap Separable Gaussian Blur (+ restrained misty veil)
export const FS_GAUSSIAN = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform vec2 u_dir;
uniform vec3 u_veilCol;
uniform float u_veilAmt;

void main() {
  const float w0 = 0.1450;
  const float w1 = 0.1342;
  const float w2 = 0.1070;
  const float w3 = 0.0736;
  const float w4 = 0.0436;
  const float w5 = 0.0223;
  const float w6 = 0.0098;

  vec3 sum = texture(u_tex, v_uv).rgb * w0;
  sum += (texture(u_tex, v_uv + u_dir * 1.0).rgb + texture(u_tex, v_uv - u_dir * 1.0).rgb) * w1;
  sum += (texture(u_tex, v_uv + u_dir * 2.0).rgb + texture(u_tex, v_uv - u_dir * 2.0).rgb) * w2;
  sum += (texture(u_tex, v_uv + u_dir * 3.0).rgb + texture(u_tex, v_uv - u_dir * 3.0).rgb) * w3;
  sum += (texture(u_tex, v_uv + u_dir * 4.0).rgb + texture(u_tex, v_uv - u_dir * 4.0).rgb) * w4;
  sum += (texture(u_tex, v_uv + u_dir * 5.0).rgb + texture(u_tex, v_uv - u_dir * 5.0).rgb) * w5;
  sum += (texture(u_tex, v_uv + u_dir * 6.0).rgb + texture(u_tex, v_uv - u_dir * 6.0).rgb) * w6;
  sum /= 0.936;

  if (u_veilAmt > 0.001) {
    sum = mix(sum, u_veilCol, u_veilAmt);
  }
  outColor = vec4(sum, 1.0);
}`

// Pass 0f: Low-res Backdrop Bank Cross-Fade
export const FS_CROSSFADE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform float u_mix;

void main() {
  vec4 a = texture(u_texA, v_uv);
  vec4 b = texture(u_texB, v_uv);
  outColor = mix(a, b, clamp(u_mix, 0.0, 1.0));
}`

// Pass 1 & 3: Instanced Young-Laplace Droplet + Velocity-Aligned Liquid Tail
export const VS_DROP = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_posRad;
layout(location = 2) in vec4 a_props;
layout(location = 3) in vec4 a_motion;

uniform vec2 u_resolution;

out vec2 v_p;
out float v_thick;
out float v_stretch;
out float v_seed;
out float v_alphaScale;
out float v_tailLen;
out float v_bond;
out vec2 v_rotSC;

void main() {
  float angle = a_motion.x;
  float tailLen = a_motion.y;
  float s = sin(angle);
  float c = cos(angle);

  float padX = 1.38;
  float padTop = 1.38 + tailLen * 1.45;
  float padBot = 1.38;

  float localY = mix(-padTop, padBot, a_quad.y * 0.5 + 0.5);
  float localX = a_quad.x * padX;

  vec2 localCss = vec2(localX * a_posRad.z, localY * a_posRad.w);
  vec2 worldCss = vec2(
    localCss.x * c + localCss.y * s,
    -localCss.x * s + localCss.y * c
  );

  vec2 screenPos = a_posRad.xy + worldCss;
  vec2 ndc = vec2(
    (screenPos.x / u_resolution.x) * 2.0 - 1.0,
    1.0 - (screenPos.y / u_resolution.y) * 2.0
  );

  gl_Position = vec4(ndc, 0.0, 1.0);
  v_p = vec2(localX, localY);
  v_thick = a_props.x;
  v_stretch = a_props.y;
  v_seed = a_props.z;
  v_alphaScale = a_props.w;
  v_tailLen = tailLen;
  v_bond = a_motion.w;
  v_rotSC = vec2(s, c);
}`

export const FS_DROP = `#version 300 es
precision highp float;
in vec2 v_p;
in float v_thick;
in float v_stretch;
in float v_seed;
in float v_alphaScale;
in float v_tailLen;
in float v_bond;
in vec2 v_rotSC;

uniform float u_isFloat;

out vec4 outWater;

void main() {
  vec2 p = v_p;
  float s = clamp(v_stretch, 0.0, 1.0);
  float bond = clamp(v_bond, 0.0, 1.0);

  float yNorm = clamp(p.y, -1.0, 1.0);
  float droop = bond * 0.55 + s * 0.45;
  float widthScale = mix(1.0, 1.0 - 0.16 * max(0.0, -yNorm) + 0.07 * max(0.0, yNorm), droop);

  float apexShiftY = 0.12 * bond + 0.14 * s;
  vec2 qBody = vec2(p.x / max(0.72, widthScale), p.y - apexShiftY * max(0.0, 1.0 - p.y * p.y * 0.65));

  if (qBody.y > 0.0) {
    qBody.y *= 1.0 + (0.09 * bond + 0.06 * s) * min(1.0, qBody.y);
  }

  float ang = atan(qBody.y, qBody.x);
  float irrAmp = mix(0.030, 0.068, bond) * (1.0 - 0.48 * s);
  float irr = 1.0 + irrAmp * (
    0.56 * sin(2.0 * ang + v_seed) +
    0.30 * sin(3.0 * ang - v_seed * 1.618 + 0.7) +
    0.14 * sin(5.0 * ang + v_seed * 2.31)
  );
  vec2 q = qBody * irr;
  float r2Body = dot(q, q);

  float isMicro = 1.0 - smoothstep(0.06, 0.16, v_thick);
  float decayK = mix(0.76, 1.12, isMicro);
  float r2Cut = mix(1.52, 1.24, isMicro);
  float r2Fade = mix(1.06, 0.82, isMicro);
  float hBody = (r2Body < r2Cut)
    ? exp(-decayK * r2Body) * (1.0 - smoothstep(r2Fade, r2Cut, r2Body))
    : 0.0;

  float hTail = 0.0;
  vec2 nTailLocal = vec2(0.0);
  if (v_tailLen > 0.04 && p.y < 0.15) {
    float tailSpan = 0.92 + v_tailLen * 1.48;
    float t = clamp((-p.y - 0.10) / tailSpan, 0.0, 1.0);
    float waveX = sin(t * 5.0 + v_seed) * 0.07 * t;
    float halfW = mix(0.45, 0.08, pow(t, 0.74));
    float dxTail = (p.x - waveX) / max(0.055, halfW);
    float endFade = (1.0 - smoothstep(0.16, 1.0, t)) * smoothstep(-0.15, 0.25, -p.y);
    float tr2 = dxTail * dxTail;
    if (tr2 < 2.4 && endFade > 0.002) {
      hTail = exp(-0.92 * tr2) * (1.0 - smoothstep(1.15, 2.4, tr2)) * endFade * (0.60 + 0.18 * (1.0 - t));
      float zt = sqrt(max(0.10, 1.0 - min(0.90, tr2)));
      nTailLocal = normalize(vec3(-dxTail * 1.10, -0.32 * (1.0 - t), zt + 0.25)).xy;
    }
  }

  float h = max(hBody, hTail) + 0.22 * min(hBody, hTail);
  h *= v_alphaScale;
  if (h <= 0.001) discard;

  float zBody = sqrt(max(0.06, 1.0 - min(0.94, r2Body)));
  float curvY = q.y > 0.0 ? (1.44 + 0.28 * bond) : (1.04 - 0.14 * s);
  vec2 nBodyLocal = normalize(vec3(-q.x * 1.26, q.y * curvY, zBody + 0.22)).xy;

  float tailBlend = smoothstep(0.15, 0.85, hTail / max(hBody + hTail, 0.001));
  vec2 nLocal = mix(nBodyLocal, nTailLocal, tailBlend);

  float rs = v_rotSC.x;
  float rc = v_rotSC.y;
  vec2 nWorld = vec2(
    nLocal.x * rc - nLocal.y * rs,
    nLocal.x * rs + nLocal.y * rc
  );

  float upperFrac = clamp(0.5 - 0.5 * yNorm, 0.0, 1.0);
  float tailThin = mix(1.0, 0.34, tailBlend);
  float localThick = clamp(v_thick * tailThin * mix(1.08, 0.84, upperFrac * droop) * (0.48 + 0.52 * zBody), 0.0, 1.0);

  if (u_isFloat > 0.5) {
    outWater = vec4(nWorld * h, localThick * h, h);
  } else {
    outWater = vec4(nWorld * 0.5 + 0.5, localThick, h);
  }
}`

export const VS_STAMP = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_posRad;
uniform vec2 u_resolution;
out vec2 v_p;
void main() {
  vec2 centerNdc = vec2(
    (a_posRad.x / u_resolution.x) * 2.0 - 1.0,
    1.0 - (a_posRad.y / u_resolution.y) * 2.0
  );
  vec2 halfSize = (a_posRad.zw / u_resolution) * 2.0;
  gl_Position = vec4(centerNdc + vec2(a_quad.x * halfSize.x, -a_quad.y * halfSize.y), 0.0, 1.0);
  v_p = a_quad;
}`

export const FS_STAMP = `#version 300 es
precision highp float;
in vec2 v_p;
uniform float u_mode;
out vec4 outColor;
void main() {
  float r2 = dot(v_p, v_p);
  if (r2 >= 1.0) discard;
  if (u_mode > 1.5) {
    float feather = pow(1.0 - r2, 1.45);
    outColor = vec4(feather, 0.0, 0.0, 1.0);
  } else if (u_mode > 0.5) {
    float s = 1.0 - smoothstep(0.34, 1.0, r2);
    outColor = vec4(0.5, 0.5, 0.0, s);
  } else {
    float s = 1.0 - smoothstep(0.34, 1.0, r2);
    outColor = vec4(0.0, 0.0, 0.0, s);
  }
}`

export const FS_COPY = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
out vec4 outColor;
void main() {
  outColor = texture(u_tex, v_uv);
}`

export const FS_TRAIL_DECAY = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_prev;
uniform float u_decay;
out vec4 outColor;
void main() {
  float v = max(0.0, texture(u_prev, v_uv).r - u_decay);
  outColor = vec4(v, 0.0, 0.0, 1.0);
}`

export const FS_MICRO_FADE = `#version 300 es
precision highp float;
uniform float u_fade;
uniform float u_isFloat;
out vec4 outColor;
void main() {
  if (u_isFloat > 0.5) {
    outColor = vec4(0.0, 0.0, 0.0, u_fade);
  } else {
    outColor = vec4(0.5, 0.5, 0.0, u_fade);
  }
}`

// Pass 4: Pure Physical Snell + Schlick Fresnel + Hybrid Height-Gradient Composite
// Supports u_rainEnabled (0 = clean graded backdrop with zero droplets/condensation/streaks).
export const FS_COMPOSITE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_texBgFoggy;
uniform sampler2D u_texBgWiped;
uniform sampler2D u_texBgRefract;
uniform sampler2D u_waterMap;
uniform sampler2D u_trailMask;

uniform vec2 u_cssRes;
uniform vec2 u_waterTexel;
uniform float u_time;
uniform float u_isFloat;
uniform float u_refractStrength;
uniform float u_dropDepth;
uniform float u_metaballBridge;
uniform float u_grainAmt;

uniform float u_parallaxOn;
uniform vec2 u_parallax;
uniform float u_streaksOn;
uniform float u_streakDensity;
uniform float u_dispersionOn;
uniform float u_dayMix;
uniform float u_clearMix;
uniform float u_rainEnabled;
uniform float u_glassClarity;

uniform vec3 u_baseTop;
uniform vec3 u_bokeh1;
uniform vec3 u_warmColor;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float evalRainStreaks(vec2 uv, vec2 cssRes, float time, float density) {
  float acc = 0.0;
  float presenceThresh = clamp(0.87 - density * 0.24, 0.38, 0.91);
  for (int i = 0; i < 2; i++) {
    float fi = float(i);
    float tilt = 0.145 + fi * 0.024;
    vec2 cssPos = vec2(uv.x * cssRes.x + (1.0 - uv.y) * cssRes.y * tilt, (1.0 - uv.y) * cssRes.y);
    vec2 cellSize = vec2(28.0 - fi * 8.0, 270.0 - fi * 85.0);
    vec2 st = cssPos / cellSize;
    float colId = floor(st.x);
    float colRand = hash12(vec2(colId, fi * 19.7 + 3.1));
    float speed = (4.4 + colRand * 3.4) * (1.0 - fi * 0.28) * (0.85 + 0.22 * density);
    st.y -= time * speed + colRand * 37.0;

    float rowId = floor(st.y);
    float cellRand = hash12(vec2(colId, rowId + fi * 91.3));
    if (cellRand > presenceThresh) {
      vec2 f = fract(st);
      float xPos = 0.22 + hash12(vec2(colId + 7.1, rowId)) * 0.56;
      float width = 0.052 + fi * 0.022;
      float line = 1.0 - smoothstep(0.0, width, abs(f.x - xPos));
      float lenMask = smoothstep(0.0, 0.35, f.y) * (1.0 - smoothstep(0.55, 1.0, f.y));
      acc += line * lenMask * (0.58 - fi * 0.20);
    }
  }
  return clamp(acc, 0.0, 1.0);
}

void main() {
  vec2 uvBg = v_uv;
  vec2 uvWater = v_uv;
  if (u_parallaxOn > 0.5) {
    const float BG_MAX_SHIFT = 4.5;
    const float FG_MAX_SHIFT = 1.5;
    vec2 bgScale = vec2(1.0) - (2.0 * BG_MAX_SHIFT) / u_cssRes;
    vec2 fgScale = vec2(1.0) - (2.0 * FG_MAX_SHIFT) / u_cssRes;
    vec2 bgShift = (u_parallax * BG_MAX_SHIFT) / u_cssRes;
    vec2 fgShift = (-u_parallax * FG_MAX_SHIFT) / u_cssRes;
    uvBg = (v_uv - 0.5) * bgScale + 0.5 + bgShift;
    uvWater = (v_uv - 0.5) * fgScale + 0.5 + fgShift;
  }

  float rainMask = clamp(u_rainEnabled, 0.0, 1.0);
  float effClear = mix(1.0, u_clearMix, rainMask);

  // 1. Glass pane backdrop: continuous clarity from rain-equivalent frosted glass (0.0)
  //    to optically invisible crisp glass (1.0), preserving canonical rain mist & trails at 0.85.
  vec3 bgFoggy = texture(u_texBgFoggy, uvBg).rgb;
  vec3 bgWiped = texture(u_texBgWiped, uvBg).rgb;
  float clarity = clamp(u_glassClarity, 0.0, 1.0);
  float clearFogAmt = 1.0 - smoothstep(0.0, 0.72, clarity);
  float rainClearLift = smoothstep(0.85, 1.0, clarity) * 0.78;
  float baseReveal = mix(rainClearLift, 1.0 - clearFogAmt, effClear);
  float trail = (rainMask > 0.005 && effClear < 0.995) ? texture(u_trailMask, uvWater).r : 0.0;
  float trailVis = smoothstep(0.08, 0.88, trail) * (1.0 - effClear) * rainMask;
  float clearReveal = clamp(baseReveal + (1.0 - baseReveal) * (trailVis * 0.32), 0.0, 1.0);
  vec3 bg = mix(bgFoggy, bgWiped, clearReveal);

  // Subtle distant outside rain streaks
  float rainStreakMask = (1.0 - smoothstep(0.0, 0.55, effClear)) * rainMask;
  if (u_streaksOn > 0.5 && u_streakDensity > 0.01 && rainStreakMask > 0.01) {
    float streak = evalRainStreaks(uvBg, u_cssRes, u_time, u_streakDensity);
    float bgLum = dot(bg, vec3(0.2126, 0.7152, 0.0722));
    float dScale = clamp(0.42 + u_streakDensity * 0.52, 0.32, 1.18);
    float streakAlpha = mix(0.026, 0.048, smoothstep(0.16, 0.42, bgLum)) * dScale * rainStreakMask;
    bg += u_bokeh1 * (streak * streakAlpha);
  }

  // 2. Sample water optical field
  float waterVis = (1.0 - smoothstep(0.10, 0.96, effClear)) * rainMask;
  if (waterVis > 0.005) {
    vec4 water = texture(u_waterMap, uvWater);
    float H = water.a;

    if (H > 0.28) {
      vec2 nAnalytic;
      float d;
      if (u_isFloat > 0.5) {
        nAnalytic = water.rg / max(H, 0.001);
        d = clamp(water.b / max(H, 0.001), 0.0, 1.0);
      } else {
        float invH = 1.0 / max(min(H, 1.0), 0.30);
        nAnalytic = clamp((water.rg - 0.5) * 2.0 * invH, vec2(-1.0), vec2(1.0));
        d = clamp(water.b, 0.0, 1.0);
      }
      float aLen = length(nAnalytic);
      if (aLen > 1.0) nAnalytic /= aLen;

      float mbShift = (1.0 - u_metaballBridge) * 0.14;
      float edgeLo = 0.43 + mbShift;
      float edgeHi = 0.51 + mbShift;
      float dropAlpha = smoothstep(edgeLo, edgeHi, H);
      float sizeWeight = smoothstep(0.10, 0.50, d);

      vec2 n = nAnalytic;
      if (sizeWeight > 0.05 && H > 0.36) {
        vec2 stepUv = u_waterTexel * mix(0.85, 1.35, sizeWeight);
        float hL = texture(u_waterMap, uvWater - vec2(stepUv.x, 0.0)).a;
        float hR = texture(u_waterMap, uvWater + vec2(stepUv.x, 0.0)).a;
        float hD = texture(u_waterMap, uvWater - vec2(0.0, stepUv.y)).a;
        float hU = texture(u_waterMap, uvWater + vec2(0.0, stepUv.y)).a;
        vec2 gradH = vec2(hR - hL, hU - hD) * mix(2.6, 4.8, sizeWeight);
        float gLen = length(gradH);
        vec2 nField = gLen > 0.001 ? gradH / max(1.0, gLen) : vec2(0.0);
        float bridgeWeight = smoothstep(0.95, 1.45, H) * 0.45 + sizeWeight * 0.32;
        n = mix(nAnalytic, nField, clamp(bridgeWeight, 0.0, 0.54));
      }

      float nLen = min(0.995, length(n));
      vec2 outN = -n;
      float zDome = sqrt(max(0.01, 1.0 - nLen * nLen));
      vec3 N3 = normalize(vec3(outN, max(0.08, zDome)));

      float outerLip = smoothstep(edgeLo - 0.10, edgeLo + 0.02, H) * (1.0 - dropAlpha)
                     * smoothstep(0.24, 0.80, d)
                     * (1.0 - smoothstep(-0.75, 0.15, outN.y));
      bg *= (1.0 - outerLip * 0.075 * u_dropDepth * waterVis);

      if (dropAlpha > 0.003) {
        vec3 V = vec3(0.0, 0.0, -1.0);
        vec3 T = refract(V, N3, 0.75);
        float lensCurve = 0.68 + 1.05 * nLen * nLen;
        float reachCss = mix(42.0, 295.0, pow(d, 0.68)) * u_refractStrength;
        vec2 refrVec = (T.xy / max(0.30, abs(T.z))) * 1.38 + n * 0.42;
        vec2 localDisp = refrVec * lensCurve * reachCss / u_cssRes;
        vec2 rUV = clamp(uvBg + localDisp, vec2(0.002), vec2(0.998));

        vec3 refrCol;
        if (u_dispersionOn > 0.5 && d > 0.18) {
          float caWeight = smoothstep(0.18, 0.85, d) * smoothstep(0.20, 0.95, nLen);
          vec2 caOffset = n * (1.65 * caWeight) / u_cssRes;
          float rCh = texture(u_texBgRefract, clamp(rUV + caOffset, vec2(0.002), vec2(0.998))).r;
          float gCh = texture(u_texBgRefract, rUV).g;
          float bCh = texture(u_texBgRefract, clamp(rUV - caOffset, vec2(0.002), vec2(0.998))).b;
          refrCol = vec3(rCh, gCh, bCh);
        } else {
          refrCol = texture(u_texBgRefract, rUV).rgb;
        }

        float macroWeight = smoothstep(0.06, 0.28, d);
        refrCol = mix(bg, refrCol, mix(0.56, 1.0, macroWeight));

        float domeRim = smoothstep(0.22, 0.92, nLen);
        float elev = n.y * domeRim;
        float hemiScale = mix(0.42, 0.88, sizeWeight) * u_dropDepth;
        float skyGround = 1.0 + (elev >= 0.0 ? (pow(elev, 1.08) * 0.30) : (-pow(-elev, 1.06) * 0.28)) * hemiScale;
        refrCol *= max(0.56, skyGround);

        float cosTheta = clamp(N3.z, 0.0, 1.0);
        float fresnel = 0.02 + 0.98 * pow(1.0 - cosTheta, 5.0);
        vec3 skyReflBase = mix(u_baseTop * 0.80, mix(u_baseTop * 1.15, u_bokeh1 * 0.62, 0.45), u_dayMix);
        vec3 envRefl = mix(skyReflBase, u_bokeh1 * mix(0.50, 0.64, u_dayMix), smoothstep(-0.35, 0.85, outN.y));
        float reflAmt = fresnel * mix(0.012, mix(0.068, 0.088, u_dayMix), sizeWeight) * u_dropDepth;
        refrCol = mix(refrCol, envRefl, clamp(reflAmt, 0.0, 0.095));

        float meniscusBand = smoothstep(0.75, 0.91, nLen) * (1.0 - smoothstep(0.91, 1.0, nLen));
        float upperArc = smoothstep(-0.10, 0.82, outN.y);
        float lowerArc = 1.0 - smoothstep(-0.82, 0.14, outN.y);
        float refrLum = dot(refrCol, vec3(0.2126, 0.7152, 0.0722));

        refrCol *= (1.0 - meniscusBand * upperArc * mix(0.14, 0.28, sizeWeight) * u_dropDepth);

        float lowerBelly = smoothstep(0.40, 0.93, nLen) * lowerArc;
        vec3 causticCol = mix(refrCol * 1.42, u_bokeh1 * 0.74, 0.18);
        refrCol += causticCol * (lowerBelly * (0.044 + 0.14 * refrLum) * mix(0.20, 1.0, sizeWeight) * u_dropDepth);

        vec3 L = normalize(vec3(-0.22, 0.78, 0.58));
        vec3 Hvec = normalize(L + vec3(0.0, 0.0, 1.0));
        float softSheen = pow(max(dot(N3, Hvec), 0.0), 22.0);
        refrCol += u_bokeh1 * (softSheen * mix(0.020, 0.032, u_dayMix) * sizeWeight * u_dropDepth);

        if (u_dispersionOn > 0.5) {
          float bottomZone = 1.0 - smoothstep(0.0, 0.40, v_uv.y);
          float horizPool = 0.50 + 0.50 * exp(-pow((v_uv.x - 0.5) * 1.45, 2.0));
          float warmEdge = smoothstep(0.54, 0.94, nLen) * lowerArc;
          float warmMask = bottomZone * horizPool * mix(0.16, 1.0, sizeWeight) * mix(1.0, 0.36, u_dayMix);
          refrCol += u_warmColor * (warmMask * warmEdge * (0.18 + 0.20 * d) * u_dropDepth);
        }

        float alphaWeight = mix(0.56, 1.0, macroWeight);
        bg = mix(bg, refrCol, dropAlpha * alphaWeight * waterVis);
      }
    }
  }

  float grain = (hash12(gl_FragCoord.xy) - 0.5) * u_grainAmt * 0.80;
  bg = clamp(bg + grain, 0.0, 1.0);

  outColor = vec4(bg, 1.0);
}`
