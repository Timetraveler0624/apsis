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

// Pass 00: Ultra-lightweight theme atmospheric gradient placeholder used during the brief
// local WebP decode window in image mode so `FS_BG_BASE` never blocks startup compilation.
export const FS_BG_PLACEHOLDER = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform vec3 u_baseTop;
uniform vec3 u_baseMid;
uniform vec3 u_baseBot;
uniform float u_dayMix;

void main() {
  float sy = 1.0 - v_uv.y;
  vec3 col = sy < 0.52
    ? mix(u_baseTop, u_baseMid, smoothstep(0.0, 0.52, sy))
    : mix(u_baseMid, u_baseBot, smoothstep(0.52, 1.0, sy));
  col *= mix(0.92, 1.12, clamp(u_dayMix, 0.0, 1.0));
  outColor = vec4(clamp(col, 0.04, 0.92), 1.0);
}`

// Pass 0a: Soft Focus Parametric Eco-Futuristic Metropolis (lean loop-based shader)
// Compiles in milliseconds on cold ANGLE/D3D11 while preserving the exact 4-phase x 2-weather
// 0-degree eye-level skyline composition, curved reflections, glowing night windows, arched
// skybridges, canyon canal & viaduct traffic ribbons, and dark window-refuge foreground wings.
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
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm2(vec2 p) {
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  float v = 0.56 * vnoise2(p);
  p = rot * p * 2.04 + vec2(17.3, 9.1);
  v += 0.34 * vnoise2(p);
  return v / 0.90;
}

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
  float sunGlint = pow(sunDot, mix(18.0, 6.0, rainAmt)) * mix(0.55, 0.16, rainAmt);
  return skyRef + keyCol * sunGlint;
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

  // Layered perspective clouds (2-octave smooth soft-focus volumetric deck)
  float cloudZone = 1.0 - smoothstep(0.47, 0.72, sy);
  if (cloudZone > 0.005) {
    float persp = 1.0 / (0.20 + max(0.0, 0.67 - sy) * 1.66);
    vec2 cPlane = vec2((sx - 0.5) * aspect * 0.76 * persp, persp * 0.58);
    vec2 windSlow = vec2(u_cloudTime * 0.0075, u_cloudTime * 0.0012);
    float c1 = fbm2(cPlane * 1.55 + windSlow);
    float c2 = fbm2(cPlane * 3.15 + windSlow * 0.65 + vec2(c1 * 0.44, -c1 * 0.22));
    float cRaw = c1 * 0.62 + c2 * 0.38;

    float covLo = mix(0.50, 0.22, rainAmt);
    float covHi = mix(0.76, 0.64, rainAmt);
    float cloudMask = smoothstep(covLo, covHi, cRaw) * cloudZone;

    vec3 cloudDark = mix(skyTop * 0.64, skyMid * 0.62, 0.48) * mix(1.0, 0.76, rainAmt);
    vec3 cloudLight = mix(skyMid * 1.22, keyCol * 1.02 + vec3(0.11), mix(0.68, 0.26, rainAmt));
    cloudDark += warmWin * (wK * rainAmt * 0.095 * smoothstep(0.14, 0.56, sy));

    float selfLit = clamp((cRaw - covLo) * 2.1 + 0.30, 0.0, 1.0);
    vec3 cloudCol = mix(cloudDark, cloudLight, smoothstep(0.14, 0.84, selfLit));
    float rimGlow = pow(clamp(1.0 - abs(cRaw - (covLo + 0.08)) * 5.6, 0.0, 1.0), 2.2) * (0.42 + 0.58 * sunHalo);
    cloudCol += keyCol * rimGlow * mix(0.42, 0.16, rainAmt) * (wE * 1.32 + wM * 0.98 + wN * 0.58 + wK * 0.36);

    col = mix(col, cloudCol, cloudMask * mix(0.78, 0.92, rainAmt));
  }

  vec3 fogCol = mix(skyHor, skyMid, 0.34);
  fogCol = mix(fogCol, mix(u_hazeCol.rgb, fogCol, 0.72), tintAmt * 0.26);
  vec3 ambCol = mix(skyTop * 0.64, skyMid * 0.72, 0.48);

  // =========================================================================
  // 2) Layer 1: Far Misty Metropolis Skyline
  // =========================================================================
  if (sy > 0.36 && sy < 0.72) {
    float valley = 0.090 * exp(-pow((sx - 0.50) / 0.15, 2.0));
    float cFar = sx * 36.0 + 0.22 * sin(sx * 14.0);
    float idF = floor(cFar);
    float lxF = fract(cFar) - 0.5;
    float topF = 0.44 + pow(hash1(idF * 19.7 + 3.1), 1.35) * 0.14 + valley;
    float hwF = 0.24 + 0.20 * hash1(idF * 31.3 + 7.9);
    float mFar = max(
      (1.0 - smoothstep(hwF - 0.05, hwF + 0.06, abs(lxF))) * smoothstep(topF - aa, topF + aa, sy),
      smoothstep(0.575 - aa * 2.0, 0.605 + aa * 2.0, sy)
    );
    if (mFar > 0.004) {
      vec3 farTone = mix(ambCol * 0.58, fogCol, 0.64 + 0.16 * rainAmt);
      if (nightLit > 0.05) {
        float winRow = floor(sy * 120.0);
        float dWin = step(0.72, hash21(vec2(idF * 2.9, winRow))) * smoothstep(topF + 0.02, topF + 0.05, sy);
        farTone += mix(coolWin, warmWin, step(0.32, hash1(idF + winRow * 0.3))) * dWin * nightLit * 0.24;
      }
      col = mix(col, farTone, mFar * 0.90);
    }
  }

  // =========================================================================
  // 3) Layers 2-3: 8 Parametric Landmark Towers + Canyon Floor & Skybridge
  //    (Compact loop avoids 8x HLSL function inlining -> <100ms cold FXC link)
  // =========================================================================
  const vec4 T_GEOM[8] = vec4[8](
    vec4(0.184, 0.245, 0.032,  0.008),
    vec4(0.386, 0.342, 0.028, -0.010),
    vec4(0.448, 0.445, 0.021,  0.005),
    vec4(0.614, 0.312, 0.030,  0.008),
    vec4(0.838, 0.215, 0.042, -0.012),
    vec4(0.282, 0.014, 0.044, -0.006),
    vec4(0.668, 0.415, 0.032,  0.004),
    vec4(0.748, 0.088, 0.048,  0.014)
  );
  const vec4 T_META[8] = vec4[8](
    vec4(0.960, 0.44,  3.7, 0.20),
    vec4(0.960, 0.46,  8.2, 0.15),
    vec4(0.960, 0.56, 12.1, 0.10),
    vec4(0.960, 0.44, 14.9, 0.20),
    vec4(0.960, 0.38, 21.3, 0.25),
    vec4(0.835, 0.16, 11.4, 0.45),
    vec4(0.798, 0.22, 27.6, 0.85),
    vec4(0.816, 0.15, 33.1, 0.30)
  );

  for (int pass = 0; pass < 2; pass++) {
    int iStart = pass == 0 ? 0 : 5;
    int iEnd = pass == 0 ? 5 : 8;

    if (pass == 1 && sy > 0.58) {
      float pz = clamp((sy - 0.60) / 0.40, 0.0, 1.0);
      float floorMask = smoothstep(0.60, 0.70, sy);
      float perspG = 1.0 / (0.14 + pz * 0.86);
      vec2 gPos = vec2((sx - 0.50) * aspect * 1.45 * perspG, perspG * 1.85);

      vec3 groundCol = mix(fogCol * 0.78, ambCol * 0.26, pow(max(pz, 0.0001), 0.52));
      if (dayGreen > 0.04) {
        float parkPatch = smoothstep(0.30, 0.70, vnoise2(gPos * 0.65 + vec2(3.1, 7.4)));
        groundCol = mix(groundCol, greenCol * (0.82 + 0.34 * parkPatch), parkPatch * dayGreen * smoothstep(0.08, 0.34, pz) * 0.66);
      }

      float riverFade = smoothstep(0.14, 0.34, pz);
      float riverX = 0.472 - 0.068 * sin(pz * 3.5 + 0.42) - 0.032 * pow(max(pz, 0.0001), 1.35);
      float riverHalfW = 0.011 + 0.062 * pow(max(pz, 0.0001), 1.28);
      float riverMask = (1.0 - smoothstep(riverHalfW - aa * 1.6, riverHalfW + aa * 2.0, abs(sx - riverX))) * riverFade;
      if (riverMask > 0.004) {
        vec3 waterDeep = mix(vec3(0.042, 0.130, 0.172), ambCol * 0.32, 0.48);
        vec3 waterCol = mix(waterDeep, mix(skyMid, skyHor, 0.52) * 0.84, 0.54 * mix(0.92, 0.62, rainAmt));
        if (nightLit > 0.05) {
          float glint = 0.5 + 0.5 * sin(gPos.x * 11.0 + u_cloudTime * 0.35);
          waterCol += warmWin * glint * nightLit * 0.24;
        }
        groundCol = mix(groundCol, waterCol, riverMask);
      }

      if (nightLit > 0.04) {
        float stDot = smoothstep(0.68, 0.94, hash21(floor(gPos * 4.8) + vec2(7.3, 19.1)));
        groundCol += mix(coolWin, warmWin, step(0.26, hash1(floor(gPos.x * 4.0)))) * stDot * (1.0 - riverMask * 0.90) * nightLit * smoothstep(0.08, 0.38, pz) * 0.48;
      }

      float canyonFog = (1.0 - smoothstep(0.02, 0.48, pz)) * (0.56 + 0.20 * rainAmt);
      col = mix(col, mix(groundCol, fogCol, canyonFog), floorMask * 0.96);
    }

    if (pass == 1 && sy > 0.48 && sy < 0.64) {
      float uBr = (sx - 0.278) / (0.742 - 0.278);
      if (uBr >= 0.0 && uBr <= 1.0) {
        float deckY = 0.562 - 0.018 * 4.0 * uBr * (1.0 - uBr);
        float archY = deckY + 0.004 + 0.068 * pow(abs(uBr * 2.0 - 1.0), 2.1);
        float dDeck = 1.0 - smoothstep(0.006, 0.012, abs(sy - deckY));
        float dArch = 1.0 - smoothstep(0.004, 0.009, abs(sy - archY));
        float brMask = max(dDeck, dArch) * smoothstep(0.0, 0.05, uBr) * (1.0 - smoothstep(0.95, 1.0, uBr));
        if (brMask > 0.004) {
          vec3 brCol = mix(ambCol * 0.46, keyCol * 0.72 + vec3(0.16), 0.56);
          brCol += warmWin * dDeck * nightLit * 0.32;
          col = mix(col, mix(brCol, fogCol, 0.26 + 0.14 * rainAmt), brMask * 0.92);
        }
      }
    }

    for (int i = iStart; i < iEnd; i++) {
      vec4 g = T_GEOM[i];
      vec4 m = T_META[i];
      float cx = g.x;
      float topY = g.y;
      float baseW = g.z;
      float lean = g.w;
      float botY = m.x;
      float depthFog = m.y;
      float seed = m.z;
      float ecoW = m.w;

      if (sy < topY - 0.03 || sy > botY + 0.03) continue;
      float t = clamp((sy - topY) / max(0.05, botY - topY), 0.0, 1.0);
      float center = cx + lean * pow(max(1.0 - t, 0.0), 1.55);
      float dx = sx - center;
      float podiumZone = pass == 1 ? smoothstep(0.74, 0.98, t) : 0.0;
      float hw = baseW * (0.62 + 0.40 * pow(max(t, 0.0001), 0.60)) + baseW * 0.56 * pow(podiumZone, 1.5);
      if (abs(dx) > hw + 0.015) continue;

      float nx = clamp(dx / max(hw, 0.001), -1.0, 1.0);
      float crownBias = (seed > 15.0 ? -1.0 : 1.0) * 0.28;
      float localTop = topY + nx * baseW * crownBias + 0.010 * nx * nx;
      float curvedBot = botY + (1.0 - nx * nx) * hw * 0.16;
      float mask = (1.0 - smoothstep(hw - aa * 1.3, hw + aa * 1.3, abs(dx)))
                 * smoothstep(localTop - aa * 1.3, localTop + aa * 1.5, sy)
                 * (1.0 - smoothstep(curvedBot - aa * 2.5, curvedBot + aa * 2.5, sy));

      if (mask > 0.004) {
        float nz = sqrt(max(0.04, 1.0 - nx * nx));
        vec3 N3 = normalize(vec3(nx * 0.90, 0.04, nz));
        float ndl = max(0.0, dot(N3, sunDir3));
        float fresnel = 0.08 + 0.92 * pow(1.0 - nz, 3.2);
        vec3 envRefl = sampleEnvSky(reflect(vec3(0.0, 0.0, -1.0), N3), skyTop, skyMid, skyHor, keyCol, sunDir3, ambCol, rainAmt);

        vec3 glassBase = mix(ambCol * 0.22, skyMid * 0.32, ndl * 0.55 + 0.16);
        float reflWeight = mix(0.28, 0.74, fresnel) * mix(0.86, 0.52, rainAmt) * mix(0.58, 1.0, 1.0 - nightLit * 0.52);
        vec3 bodyCol = mix(glassBase, envRefl, reflWeight);

        float helix = 1.0 - smoothstep(0.03, 0.11, abs(sin(nx * 2.2 + t * 8.5 + seed)));
        vec3 ribCol = mix(ambCol * 0.44, keyCol * 0.86 + vec3(0.12), ndl * 0.72 + 0.14) * mix(0.58, 1.0, 1.0 - nightLit * 0.40);
        bodyCol = mix(bodyCol, ribCol, helix * 0.46);

        if (dayGreen > 0.04) {
          float ecoBand = smoothstep(0.42, 0.85, sin(t * 18.0 + seed)) * smoothstep(0.28, 0.86, t);
          bodyCol = mix(bodyCol, greenCol * (0.76 + 0.48 * ndl), ecoBand * dayGreen * ecoW * 0.52);
        }

        if (nightLit > 0.04) {
          float fIdx = floor(t * 54.0);
          float bIdx = floor((nx * 0.5 + 0.5) * 14.0);
          float occ = hash21(vec2(bIdx * 1.7 + seed * 3.1, fIdx * 1.9 + seed * 5.3));
          float band = smoothstep(0.18, 0.34, fract(t * 54.0)) * (1.0 - smoothstep(0.76, 0.90, fract(t * 54.0)));
          float lit = smoothstep(0.60, 0.88, occ) * band * smoothstep(0.03, 0.09, t) * (1.0 - helix * 0.72);
          vec3 wCol = mix(coolWin, warmWin, step(0.24, hash21(vec2(bIdx + seed, fIdx * 1.3 + 2.7))));
          bodyCol += wCol * lit * nightLit * 0.92;
        }

        bodyCol += keyCol * pow(1.0 - nz, 3.4) * smoothstep(-0.12, 0.92, nx * sunDir3.x + 0.22) * mix(0.30, 0.14, rainAmt);
        float localFog = clamp(depthFog + smoothstep(0.64, 0.96, t) * (0.20 + 0.18 * rainAmt), 0.0, 0.92);
        col = mix(col, mix(bodyCol, fogCol, localFog), mask);
      }
    }
  }

  // =========================================================================
  // 4) Layer 4: Waterfront Glass Dome Glow & Curved Elevated Viaduct Traffic
  // =========================================================================
  if (sy > 0.62) {
    float pz = clamp((sy - 0.60) / 0.40, 0.0, 1.0);

    vec2 dp = (vec2(sx, sy) - vec2(0.695, 0.868)) / vec2(0.118, 0.088);
    float domeMask = (1.0 - smoothstep(0.92, 1.04, length(dp))) * (1.0 - smoothstep(0.10, 0.22, dp.y));
    if (domeMask > 0.004) {
      vec3 domeCol = mix(ambCol * 0.28, skyHor * 0.76, clamp(0.45 - dp.y * 0.4, 0.0, 1.0));
      domeCol += warmWin * exp(-dot(dp, dp) * 1.8) * nightLit * 0.62;
      col = mix(col, mix(domeCol, fogCol, 0.12 + 0.08 * rainAmt), domeMask * 0.90);
    }

    float r1X = 0.534 - 0.258 * pow(max(pz, 0.0001), 1.28) + 0.108 * sin(pz * 3.14159);
    float rW1 = 0.0055 + 0.036 * pow(max(pz, 0.0001), 1.28);
    float r1Fade = smoothstep(0.16, 0.34, pz);
    float mR1 = (1.0 - smoothstep(rW1 - aa, rW1 + aa * 1.4, abs(sx - r1X))) * r1Fade;
    vec3 deckAsphalt = mix(ambCol * 0.36, skyMid * 0.48 + keyCol * 0.12, 0.32 + 0.28 * rainAmt);
    col = mix(col, deckAsphalt, mR1 * 0.88);

    float trafficVis = mix(0.20, 1.0, nightLit);
    if (trafficVis > 0.05) {
      float sPersp1 = 2.15 / (0.14 + pz);
      float lane1A = exp(-pow((sx - (r1X - rW1 * 0.34)) / max(rW1 * 0.20, 0.0018), 2.0)) * r1Fade;
      float lane1B = exp(-pow((sx - (r1X + rW1 * 0.34)) / max(rW1 * 0.20, 0.0018), 2.0)) * r1Fade;
      float flow1A = pow(max(0.0, sin(sPersp1 * 2.25 - u_cloudTime * 0.34)), 8.0);
      float flow1B = pow(max(0.0, sin(sPersp1 * 2.05 + u_cloudTime * 0.28 + 0.7)), 8.0);
      vec3 headCol = mix(vec3(1.00, 0.87, 0.64), warmWin, 0.42);
      vec3 tailCol = vec3(0.96, 0.27, 0.22);
      col += (headCol * lane1A * (0.18 + flow1A * 0.92) + tailCol * lane1B * (0.16 + flow1B * 0.88)) * trafficVis;
    }
  }

  // =========================================================================
  // 5) Layer 5: Moody Close Flanking "Window-Refuge" Wings
  // =========================================================================
  if (sx < 0.26) {
    float leftEdge = 0.132 - 0.026 * smoothstep(0.0, 0.56, sy) + 0.010 * sin(sy * 3.14159)
                   + 0.118 * pow(smoothstep(0.72, 1.0, sy), 1.65);
    float leftMask = 1.0 - smoothstep(leftEdge - aa * 1.4, leftEdge + aa * 1.4, sx);
    if (leftMask > 0.004) {
      float distFromEdge = max(0.0, leftEdge - sx);
      vec3 wingCol = mix(ambCol * 0.15, keyCol * 0.24 + ambCol * 0.18, 0.26);
      float fIdx = floor(sy * 46.0);
      float gBand = smoothstep(0.18, 0.32, fract(sy * 46.0)) * (1.0 - smoothstep(0.80, 0.92, fract(sy * 46.0)));
      float gLit = smoothstep(0.56, 0.90, hash21(vec2(floor(distFromEdge * 22.0) + 3.1, fIdx * 1.3 + 5.1))) * gBand;
      wingCol += warmWin * gLit * smoothstep(0.012, 0.032, distFromEdge) * (0.08 + 0.92 * nightLit) * 0.72;
      wingCol += mix(keyCol, skyHor, 0.35) * exp(-distFromEdge * 240.0) * mix(0.44, 0.22, rainAmt);
      col = mix(col, mix(wingCol, fogCol, 0.02 + 0.04 * rainAmt), leftMask);
    }
  }
  if (sx > 0.86) {
    float rightEdge = 0.924 - 0.012 * smoothstep(0.05, 0.76, sy) - 0.038 * pow(smoothstep(0.78, 1.0, sy), 1.85);
    float rightMask = smoothstep(rightEdge - aa * 1.4, rightEdge + aa * 1.4, sx);
    if (rightMask > 0.004) {
      float distFromEdge = max(0.0, sx - rightEdge);
      vec3 wingCol = mix(ambCol * 0.16, keyCol * 0.24 + ambCol * 0.18, 0.26);
      float fIdx = floor(sy * 48.0);
      float gBand = smoothstep(0.18, 0.32, fract(sy * 48.0)) * (1.0 - smoothstep(0.80, 0.92, fract(sy * 48.0)));
      float lit = smoothstep(0.58, 0.92, hash21(vec2(floor(distFromEdge * 24.0) + 7.1, fIdx * 1.5 + 11.7))) * gBand;
      wingCol += mix(coolWin, warmWin, step(0.30, hash1(fIdx * 5.1))) * lit * smoothstep(0.010, 0.026, distFromEdge) * (0.08 + 0.92 * nightLit) * 0.68;
      wingCol += mix(keyCol, skyHor, 0.32) * exp(-distFromEdge * 260.0) * mix(0.44, 0.22, rainAmt);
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
