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

// Pass 0a: Procedural Enhanced Backdrop
// 3-depth architectural skyline, irregular warm/cool window clusters,
// dual-frequency non-repeating drifting clouds, narrow-band overcast day palette, horizon glow.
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

float fbm3(vec2 p) {
  float v = 0.0;
  float a = 0.54;
  mat2 rot = mat2(0.84, -0.54, 0.54, 0.84);
  for (int i = 0; i < 3; i++) {
    v += a * vnoise2(p);
    p = rot * p * 2.03 + vec2(17.3, 9.1);
    a *= 0.48;
  }
  return v;
}

void evalSkyline(
  float sx, float sy, float cols, float seed, float baseH, float varH, float edgeSoft,
  out float mask, out float bId, out float localX, out float roofY, out float rim
) {
  float warp = sx * cols + 0.28 * sin(sx * cols * 0.61 + seed * 2.1) + seed;
  bId = floor(warp);
  localX = fract(warp);

  float hCur = baseH - pow(hash1(bId + seed * 13.7), 1.15) * varH;
  float hPrev = baseH - pow(hash1(bId - 1.0 + seed * 13.7), 1.15) * varH;
  float hNext = baseH - pow(hash1(bId + 1.0 + seed * 13.7), 1.15) * varH;

  float hasStep = step(0.58, hash1(bId * 19.3 + seed * 5.7));
  float stepSide = step(0.5, hash1(bId * 7.1 + seed * 3.3));
  float inStep = stepSide > 0.5
    ? smoothstep(0.24, 0.34, localX) * (1.0 - smoothstep(0.76, 0.86, localX))
    : smoothstep(0.14, 0.24, localX) * (1.0 - smoothstep(0.62, 0.72, localX));
  hCur -= hasStep * inStep * (0.022 + 0.032 * hash1(bId * 41.9 + seed));

  float hLeft = mix(hPrev, hCur, smoothstep(0.0, 0.16, localX));
  float hRight = mix(hCur, hNext, smoothstep(0.84, 1.0, localX));
  roofY = mix(hLeft, hRight, smoothstep(0.20, 0.80, localX));

  mask = smoothstep(roofY - edgeSoft, roofY + edgeSoft * 1.15, sy);
  rim = mask * (1.0 - mask) * 4.0;
}

vec3 evalWindowClusters(
  float bId, float localX, float sy, float roofY, float colsX, float floorsY, float seed,
  vec3 warmLit, vec3 coolLit
) {
  float belowRoof = smoothstep(roofY + 0.016, roofY + 0.045, sy) * (1.0 - smoothstep(0.84, 0.97, sy));
  if (belowRoof < 0.01) return vec3(0.0);

  float bOcc = hash1(bId * 29.3 + seed * 11.1);
  if (bOcc < 0.22) return vec3(0.0);

  float sideMargin = smoothstep(0.08, 0.18, localX) * (1.0 - smoothstep(0.82, 0.92, localX));
  if (sideMargin < 0.01) return vec3(0.0);

  float fx = localX * colsX;
  float fy = (sy - roofY) * floorsY;
  float ix = floor(fx);
  float iy = floor(fy);
  vec2 f = fract(vec2(fx, fy));

  float cluster = hash21(vec2(bId * 3.1 + floor(ix * 0.5), floor(iy * 0.42) + seed));
  float cell = hash21(vec2(bId * 17.7 + ix, iy * 13.3 + seed * 7.1));
  float thresh = mix(0.88, 0.56, smoothstep(0.32, 0.88, cluster * (0.55 + 0.45 * bOcc)));
  if (cell < thresh) return vec3(0.0);

  vec2 d = (f - 0.5) * vec2(1.45, 1.95);
  float glow = exp(-dot(d, d) * 3.4);
  float bright = 0.45 + 0.55 * hash21(vec2(ix + bId * 5.0, iy + 9.2));

  float isWarm = step(0.56, hash21(vec2(bId * 9.7 + ix * 2.1, iy * 3.7 + seed)));
  vec3 winCol = mix(coolLit, warmLit, isWarm);
  return winCol * (glow * bright * belowRoof * sideMargin);
}

void main() {
  float sy = 1.0 - v_uv.y;
  float sx = v_uv.x;

  float baseLum = max(0.06, dot(u_baseMid, vec3(0.2126, 0.7152, 0.0722)));
  vec3 themeHue = (u_baseMid + 0.085) / (baseLum + 0.085);
  vec3 dayTint = mix(vec3(0.92, 0.985, 1.075), themeHue, 0.54);
  float normCeil = clamp((u_dayLumCeil - 0.35) / 0.50, 0.0, 1.0);
  float dayBand = mix(0.82, 1.18, normCeil);
  vec3 dayTop = clamp(dayTint * (0.285 * dayBand), 0.13, 0.48);
  vec3 dayMid = clamp(dayTint * (0.355 * dayBand), 0.16, 0.54);
  vec3 dayBot = clamp(dayTint * (0.225 * dayBand), 0.11, 0.40);

  vec3 skyTop = mix(u_baseTop, dayTop, u_dayMix);
  vec3 skyMid = mix(u_baseMid, dayMid, u_dayMix);
  vec3 skyBot = mix(u_baseBot, dayBot, u_dayMix);

  vec3 col = sy < 0.56
    ? mix(skyTop, skyMid, sy / 0.56)
    : mix(skyMid, skyBot, (sy - 0.56) / 0.44);

  if (u_boostOn > 0.5) {
    float depthCurve = smoothstep(0.0, 0.35, sy) * (1.0 - smoothstep(0.72, 1.0, sy));
    col = mix(col * 0.94, col * 1.045, depthCurve);
  }

  // Dual-frequency non-repeating slow drifting clouds
  float skyMask = 1.0 - smoothstep(0.12, 0.76, sy);
  vec2 cUv1 = vec2(sx * 2.85 + u_cloudTime * 0.0064, sy * 4.5 + u_cloudTime * 0.00075);
  float c1 = fbm3(cUv1);
  vec2 cUv2 = vec2(
    sx * 6.10 + u_cloudTime * 0.003955 + c1 * 0.46,
    sy * 8.80 - u_cloudTime * 0.000490 - c1 * 0.22
  );
  float c2 = fbm3(cUv2);
  float cloud = c1 * 0.58 + c2 * 0.42;

  float cloudContrast = mix(1.0, 0.78, u_clearMix);
  float nightCloudMod = mix(0.87, 1.13, cloud);
  float dayCloudMod = mix(0.88, 1.11, cloud);
  float cloudMod = mix(1.0, mix(nightCloudMod, dayCloudMod, u_dayMix), skyMask * cloudContrast);
  col *= cloudMod;

  float overGlow = exp(-pow((sy - 0.48) / 0.25, 2.0)) * (0.42 + 0.58 * cloud);
  col += mix(u_coolCol.rgb * 0.055, dayTint * (0.062 * dayBand), u_dayMix) * overGlow * mix(1.0, 1.20, u_clearMix);

  vec2 d1 = (vec2(sx, sy) - vec2(0.82, 0.22)) / vec2(0.45, 0.40);
  vec2 d2 = (vec2(sx, sy) - vec2(0.12, 0.70)) / vec2(0.35, 0.30);
  float h = (1.0 - smoothstep(0.0, 0.72, length(d1))) + (1.0 - smoothstep(0.0, 0.72, length(d2)));
  float hazeMul = u_refractMode > 0.5 ? 0.85 : (u_boostOn > 0.5 ? 1.22 : 1.0);
  col = mix(col, mix(u_hazeCol.rgb, dayMid * 1.12, u_dayMix * 0.5), clamp(h * u_hazeCol.a * hazeMul, 0.0, 0.16));

  vec2 dh = (vec2(sx, sy) - vec2(0.55, 0.62)) / vec2(0.78, 0.23);
  float hor = exp(-dot(dh, dh) * 1.85);
  float coolBoost = u_refractMode > 0.5
    ? (u_boostOn > 0.5 ? 0.90 : 0.78)
    : (u_boostOn > 0.5 ? 1.40 : 1.05);
  vec3 horCol = mix(u_coolCol.rgb, dayTint * 0.92, u_dayMix * 0.55);
  col += horCol * (hor * max(u_coolCol.a, 0.06) * coolBoost * mix(1.0, 0.72, u_dayMix));

  // 3-Depth Layered Architectural Skyline Silhouettes
  float farM, farId, farLx, farRoof, farRim;
  float midM, midId, midLx, midRoof, midRim;
  float nearM, nearId, nearLx, nearRoof, nearRim;
  float softMul = u_refractMode > 0.5 ? 0.82 : mix(1.18, 0.86, u_clearMix);

  evalSkyline(sx, sy, 16.5, 3.1, 0.63, 0.20, 0.024 * softMul, farM, farId, farLx, farRoof, farRim);
  evalSkyline(sx, sy, 10.6, 17.4, 0.73, 0.23, 0.018 * softMul, midM, midId, midLx, midRoof, midRim);
  evalSkyline(sx, sy, 6.4, 31.7, 0.85, 0.13, 0.020 * softMul, nearM, nearId, nearLx, nearRoof, nearRim);

  float farVar = mix(0.92, 1.08, hash1(farId * 17.3 + 5.1));
  float midVar = mix(0.86, 1.10, hash1(midId * 23.7 + 11.3));
  float nearVar = mix(0.84, 1.06, hash1(nearId * 13.1 + 2.9));

  vec3 farNight = mix(skyMid * 0.86, skyBot * 0.96, 0.45) * farVar;
  vec3 farDay   = mix(dayMid * 0.84, dayBot * 1.04, 0.38) * farVar;
  vec3 midNight = mix(skyBot * 0.82, skyMid * 0.80, 0.35) * midVar;
  vec3 midDay   = mix(dayBot * 0.88, dayMid * 0.74, 0.35) * midVar;
  vec3 nearNight = skyBot * 0.74 * nearVar;
  vec3 nearDay   = dayBot * 0.76 * nearVar;

  float silAlpha = u_refractMode > 0.5 ? 0.72 : mix(0.68, 0.88, u_clearMix);
  col = mix(col, mix(farNight, farDay, u_dayMix), farM * silAlpha * 0.74);
  col = mix(col, mix(midNight, midDay, u_dayMix), midM * silAlpha * 0.88);
  col = mix(col, mix(nearNight, nearDay, u_dayMix), nearM * silAlpha * 0.94);

  vec3 rimCol = mix(u_coolCol.rgb * 0.55 + u_bokeh2 * 0.25, dayTint * 0.55, u_dayMix);
  col += rimCol * ((farRim * 0.032 + midRim * 0.042 + nearRim * 0.026) * mix(0.75, 1.15, u_clearMix));

  float nightWinVis = (1.0 - 0.86 * u_dayMix) * (u_refractMode > 0.5 ? 0.34 : mix(0.19, 0.24, u_clearMix));
  if (nightWinVis > 0.008) {
    vec3 warmLit = mix(u_bokeh3, u_warmCol, 0.55);
    vec3 coolLit = mix(u_bokeh1, u_bokeh2, 0.45);
    vec3 midWins = evalWindowClusters(midId, midLx, sy, midRoof, 6.0, 42.0, 17.4, warmLit, coolLit) * midM * (1.0 - nearM * 0.85);
    vec3 nearWins = evalWindowClusters(nearId, nearLx, sy, nearRoof, 8.0, 34.0, 31.7, warmLit, coolLit) * nearM;
    col += (midWins * 0.85 + nearWins * 1.05) * nightWinVis;
  }

  if (u_scrimAmt > 0.001 && u_refractMode < 0.5) {
    vec2 ds = (vec2(sx, sy) - vec2(0.50, 0.47)) / vec2(0.32, 0.48);
    float sc = 1.0 - smoothstep(0.0, 1.0, length(ds));
    vec3 poiseCol = mix(skyMid * 0.94, dayBot * 0.96, u_dayMix);
    col = mix(col, poiseCol, sc * mix(0.42, 0.30, u_dayMix) * u_scrimAmt);
  }

  outColor = vec4(clamp(col, 0.045, 0.92), 1.0);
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

// Pass 0b: Instanced Seed=11 Bokeh Lights (Screen Blend)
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

  float horizonMask = mix(1.0, smoothstep(0.32, 0.56, a_posSizeBlur.y), u_clearMix);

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

  float g = 1.0 - smoothstep(u_sharpMode > 0.5 ? 0.14 : 0.18, 0.98, d);
  float falloff = g * g * (1.24 - 0.24 * g);
  float a = clamp(v_alpha * falloff, 0.0, 0.92);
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
  float sy = 1.0 - v_uv.y;

  vec3 pivot;
  if (u_isExternal > 0.5) {
    vec2 o = vec2(0.032, 0.056);
    vec3 localMean = (
      c * 0.20 +
      texture(u_tex, clamp(v_uv + vec2( o.x,  0.0), 0.002, 0.998)).rgb * 0.20 +
      texture(u_tex, clamp(v_uv + vec2(-o.x,  0.0), 0.002, 0.998)).rgb * 0.20 +
      texture(u_tex, clamp(v_uv + vec2( 0.0,  o.y), 0.002, 0.998)).rgb * 0.20 +
      texture(u_tex, clamp(v_uv + vec2( 0.0, -o.y), 0.002, 0.998)).rgb * 0.20
    );
    pivot = localMean;
  } else {
    float baseLum = max(0.06, dot(u_baseMid, vec3(0.2126, 0.7152, 0.0722)));
    vec3 themeHue = (u_baseMid + 0.085) / (baseLum + 0.085);
    vec3 dayTint = mix(vec3(0.92, 0.985, 1.075), themeHue, 0.54);
    float normCeil = clamp((u_dayLumCeil - 0.35) / 0.50, 0.0, 1.0);
    float dayBand = mix(0.82, 1.18, normCeil);
    vec3 skyTop = mix(u_baseTop, clamp(dayTint * (0.285 * dayBand), 0.13, 0.48), u_dayMix);
    vec3 skyMid = mix(u_baseMid, clamp(dayTint * (0.355 * dayBand), 0.16, 0.54), u_dayMix);
    vec3 skyBot = mix(u_baseBot, clamp(dayTint * (0.225 * dayBand), 0.11, 0.40), u_dayMix);

    vec3 localBase = sy < 0.56
      ? mix(skyTop, skyMid, sy / 0.56)
      : mix(skyMid, skyBot, (sy - 0.56) / 0.44);
    if (u_boostOn > 0.5) {
      float depthCurve = smoothstep(0.0, 0.35, sy) * (1.0 - smoothstep(0.72, 1.0, sy));
      localBase = mix(localBase * 0.94, localBase * 1.04, depthCurve);
    }
    pivot = localBase;
  }
  float pivotLum = max(0.02, dot(pivot, vec3(0.2126, 0.7152, 0.0722)));

  float gain = mix(1.0, u_contrast, u_isExternal > 0.5 ? 0.34 : mix(0.42, 0.30, u_dayMix));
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
