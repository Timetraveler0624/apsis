#!/usr/bin/env node
/**
 * Deterministic multi-platform brand icon asset generator for Apsis.
 *
 * Uses headless Chromium WebGL2 analytical SDF + 3D normal PBR shading (2x2 rotated-grid
 * supersampling) to synthesize lossless multi-size assets from a single geometric master:
 *
 *   - Windows Dark System Theme  (A2): Transparent Deep Titanium Silver + Warm Champagne Gold
 *   - Windows Light System Theme (L1-C6): Transparent Obsidian Gunmetal + Moonlight Platinum Silver
 *   - macOS App Icon             (B): Frosted Liquid Glass Squircle Tile + Satin Silver & Warm Gold
 *   - System Trays (16/24/32px): Optical-weight high-contrast variants (Win Dark / Win Light / macOS Template)
 *   - Browser Web Brand Assets:  Adaptive prefers-color-scheme SVG favicon + multi-size favicon.ico + apple-touch-icon.png
 *
 * Usage (from repo root or apps/desktop):
 *   node apps/desktop/scripts/generate-icons.mjs
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_DIR = resolve(__dirname, '..')
const REPO_ROOT = resolve(DESKTOP_DIR, '..', '..')
const DESKTOP_ICONS_DIR = join(DESKTOP_DIR, 'assets', 'icons')
const UI_BRAND_DIR = join(REPO_ROOT, 'packages', 'ui-shell', 'assets', 'brand')

mkdirSync(DESKTOP_ICONS_DIR, { recursive: true })
mkdirSync(UI_BRAND_DIR, { recursive: true })

const requireFromUiShell = createRequire(join(REPO_ROOT, 'packages', 'ui-shell', 'package.json'))
const { chromium } = requireFromUiShell('playwright-core')

function findChromium() {
  const candidates = [process.env.APSIS_CHROMIUM_PATH]
  try {
    const pwExec = chromium.executablePath()
    if (pwExec) candidates.push(pwExec)
  } catch {
    // Ignore unresolved Playwright executable path
  }
  const msPlaywrightDir = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'ms-playwright')
    : ''
  if (msPlaywrightDir && existsSync(msPlaywrightDir)) {
    try {
      const dirs = readdirSync(msPlaywrightDir)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort()
        .reverse()
      for (const dir of dirs) {
        candidates.push(join(msPlaywrightDir, dir, 'chrome-win64', 'chrome.exe'))
      }
    } catch {
      // Ignore unreadable cache directory
    }
  }
  candidates.push(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  )

  for (const candidate of candidates.filter(Boolean)) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Pack an ordered array of `{ size: number, png: Buffer }` into a standard Windows PNG-in-ICO file.
 */
function encodeIco(frames) {
  const count = frames.length
  const headerSize = 6
  const dirEntrySize = 16
  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type 1 = ICO
  header.writeUInt16LE(count, 4)

  let offset = headerSize + count * dirEntrySize
  const entries = []
  const payloads = []

  for (const frame of frames) {
    const entry = Buffer.alloc(dirEntrySize)
    entry[0] = frame.size >= 256 ? 0 : frame.size
    entry[1] = frame.size >= 256 ? 0 : frame.size
    entry[2] = 0 // color palette count
    entry[3] = 0 // reserved
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // bits per pixel
    entry.writeUInt32LE(frame.png.length, 8)
    entry.writeUInt32LE(offset, 12)
    entries.push(entry)
    payloads.push(frame.png)
    offset += frame.png.length
  }

  return Buffer.concat([header, ...entries, ...payloads])
}

/**
 * Pack `{ type: string, png: Buffer }[]` into a standard Apple ICNS container.
 */
function encodeIcns(chunks) {
  const bodyParts = []
  for (const chunk of chunks) {
    const chunkHeader = Buffer.alloc(8)
    chunkHeader.write(chunk.type, 0, 4, 'ascii')
    chunkHeader.writeUInt32BE(8 + chunk.png.length, 4)
    bodyParts.push(chunkHeader, chunk.png)
  }
  const body = Buffer.concat(bodyParts)
  const fileHeader = Buffer.alloc(8)
  fileHeader.write('icns', 0, 4, 'ascii')
  fileHeader.writeUInt32BE(8 + body.length, 4)
  return Buffer.concat([fileHeader, body])
}

const VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

// Modes:
//   0 = Win Dark Main      (A2: Transparent Deep Titanium Silver + Warm Champagne Gold)
//   1 = Win Light Main     (L1-C6: Transparent Obsidian Gunmetal + Moonlight Platinum Silver)
//   2 = macOS App Icon     (B: Frosted Liquid Glass Tile with Apple HIG 82% margin & drop shadow)
//   3 = Tray Win Dark      (Optical bold 16-32px bright satin silver + warm gold tail)
//   4 = Tray Win Light     (Optical bold 16-32px deep obsidian steel + moonlight silver tail)
//   5 = Tray macOS Template(Optical bold monochrome black alpha with crisp interlocking gaps)
//   6 = Web Apple Touch    (B Frosted Liquid Glass full-bleed square for iOS/iPadOS touch icon)
const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform int u_mode;
uniform float u_aaScale;
uniform float u_res;
uniform float u_opticalBoost; // 0.0 = standard 48-1024px, 1.0 = optical bold for <= 32px icons

const float PI = 3.14159265359;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * vnoise(p);
    p *= 2.07;
    a *= 0.5;
  }
  return v;
}

mat2 rot2(float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, s, -s, c);
}

float sdSquircle(vec2 p, float r, float n) {
  vec2 q = abs(p) / r;
  vec2 qs = max(q, vec2(1e-5));
  float s = pow(pow(qs.x, n) + pow(qs.y, n), 1.0 / n);
  vec2 g = pow(qs, vec2(n - 1.0)) * pow(s, 1.0 - n);
  float gradLen = max(length(g), 1e-4);
  return (s - 1.0) * r / gradLen;
}

float sdSegment(vec2 p, vec2 a, vec2 b, out float h) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}

float sdArc(vec2 p, vec2 c, float r, float a0, float a1, out float t) {
  vec2 q = p - c;
  float ang = atan(q.y, q.x);
  if (ang < 0.0) ang += 2.0 * PI;
  float mid = 0.5 * (a0 + a1);
  if (ang < mid - PI) ang += 2.0 * PI;
  if (ang > mid + PI) ang -= 2.0 * PI;

  if (ang >= a0 && ang <= a1) {
    t = (ang - a0) / (a1 - a0);
    return abs(length(q) - r);
  } else {
    vec2 p0 = c + r * vec2(cos(a0), sin(a0));
    vec2 p1 = c + r * vec2(cos(a1), sin(a1));
    float d0 = length(p - p0);
    float d1 = length(p - p1);
    if (d0 < d1) {
      t = 0.0;
      return d0;
    } else {
      t = 1.0;
      return d1;
    }
  }
}

// ============================================================================
// CANONICAL APSIS 'a' + ECCENTRIC ORBIT GEOMETRY
// ============================================================================
const vec2 BOWL_C = vec2(-0.072, 0.018);
const float BOWL_R = 0.358;
const float RING_W_BASE = 0.084;

const vec2 STEM_TOP = vec2(BOWL_C.x + BOWL_R, BOWL_C.y);
const vec2 STEM_BOT = vec2(BOWL_C.x + BOWL_R, -0.228);
const float TAIL_R = 0.162;
const vec2 TAIL_C = vec2(STEM_BOT.x + TAIL_R, STEM_BOT.y);
const float TAIL_A0 = PI;
const float TAIL_A1 = 1.435 * PI;

vec2 getTailTip() {
  return TAIL_C + TAIL_R * vec2(cos(TAIL_A1), sin(TAIL_A1));
}

float getRingW() {
  return mix(RING_W_BASE, 0.100, u_opticalBoost);
}

float evalRingSDF(vec2 p) {
  return abs(length(p - BOWL_C) - BOWL_R) - getRingW();
}

struct StemGeom {
  float d;
  float layerBlend;
  float tailGlow;
};

StemGeom evalStem(vec2 p) {
  StemGeom s;
  float tLead;
  float dLead = sdArc(p, BOWL_C, BOWL_R, 0.0, 0.22 * PI, tLead);
  float hSeg;
  float dSeg = sdSegment(p, STEM_TOP, STEM_BOT, hSeg);
  float tArc;
  float dArc = sdArc(p, TAIL_C, TAIL_R, TAIL_A0, TAIL_A1, tArc);

  float dCenter = min(dLead, min(dSeg, dArc));
  float tipMask = smoothstep(0.50, 1.0, tArc) * step(dArc, min(dSeg, dLead) + 0.01);
  float w = getRingW() * (0.94 - 0.03 * tipMask);
  s.d = dCenter - w;
  s.layerBlend = smoothstep(0.11, -0.05, p.y - BOWL_C.y);

  vec2 tip = getTailTip();
  float distTip = length(p - tip);
  s.tailGlow = smoothstep(0.30, 0.04, distTip);
  s.tailGlow = s.tailGlow * s.tailGlow * (3.0 - 2.0 * s.tailGlow);
  return s;
}

const vec2 ORB_C = vec2(-0.008, 0.004);
const float ORB_ANG = 0.555; // ~31.8 deg CCW
const float ORB_A = 0.715;
const float ORB_B = 0.172;

struct OrbitGeom {
  float d;
  float phi;
  float isFront;
  float warmth;
  float alpha;
};

OrbitGeom evalOrbit(vec2 p) {
  OrbitGeom o;
  vec2 q = rot2(-ORB_ANG) * (p - ORB_C);
  float phi = atan(q.y * ORB_A, q.x * ORB_B);
  for (int i = 0; i < 4; i++) {
    float c = cos(phi), s = sin(phi);
    vec2 e = vec2(ORB_A * c, ORB_B * s);
    vec2 de = vec2(-ORB_A * s, ORB_B * c);
    vec2 dde = vec2(-ORB_A * c, -ORB_B * s);
    vec2 r = e - q;
    float f = dot(r, de);
    float df = dot(de, de) + dot(r, dde);
    phi -= f / max(df, 1e-4);
  }
  phi = atan(sin(phi), cos(phi));

  vec2 ep = vec2(ORB_A * cos(phi), ORB_B * sin(phi));
  float dist = length(q - ep);

  float wMain = 0.0;
  float alpha = 1.0;
  float boost = mix(1.0, 1.56, u_opticalBoost);

  if (phi >= 0.0) {
    float mid = sin(phi);
    float rTip = smoothstep(0.55, 0.0, phi);
    float lTip = smoothstep(PI - 0.55, PI, phi);
    wMain = (0.0140 + 0.0092 * mid + 0.0085 * rTip + 0.0042 * lTip) * boost;
    wMain *= mix(1.0, 0.85, smoothstep(0.18, 0.52, phi) * smoothstep(1.05, 0.52, phi));
  } else {
    if (phi > -0.45 * PI) {
      float u = clamp(-phi / (0.34 * PI), 0.0, 1.0);
      wMain = mix(0.0225, 0.0022, pow(u, 0.80)) * boost;
      alpha = 1.0 - smoothstep(0.65, 1.0, u);
    } else {
      float u = clamp((phi + PI) / (0.44 * PI), 0.0, 1.0);
      wMain = mix(0.0182, 0.0024, pow(u, 0.80)) * boost;
      alpha = 1.0 - smoothstep(0.72, 1.0, u);
    }
  }

  o.d = dist - wMain;
  o.phi = phi;
  o.alpha = alpha;

  // Exact interlocking occlusion: front ONLY at 8 o'clock left waist; BEHIND at 7 o'clock & 1-2 o'clock!
  float frontUpper = smoothstep(0.50 * PI, 0.58 * PI, phi);
  float frontLower = smoothstep(-0.90 * PI, -0.98 * PI, phi);
  o.isFront = (phi >= 0.0) ? frontUpper : frontLower;
  o.warmth = smoothstep(0.56 * PI, 0.06 * PI, abs(phi));
  return o;
}

float ribbonHeight(float d, float w) {
  float x = clamp(-d / w, 0.0, 1.0);
  float chamfer = smoothstep(0.0, 0.24, x);
  float crown = 0.84 + 0.16 * sqrt(max(0.0, 1.0 - pow(1.0 - x, 2.0)));
  return chamfer * crown;
}

vec3 ringNormal(vec2 p) {
  float e = 0.0020;
  float w = getRingW();
  float hL = ribbonHeight(evalRingSDF(p - vec2(e, 0.0)), w);
  float hR = ribbonHeight(evalRingSDF(p + vec2(e, 0.0)), w);
  float hD = ribbonHeight(evalRingSDF(p - vec2(0.0, e)), w);
  float hU = ribbonHeight(evalRingSDF(p + vec2(0.0, e)), w);
  return normalize(vec3(-(hR - hL) / (2.0 * e) * 0.044, -(hU - hD) / (2.0 * e) * 0.044, 1.0));
}

vec3 stemNormal(vec2 p) {
  float e = 0.0020;
  float w = getRingW();
  float hL = ribbonHeight(evalStem(p - vec2(e, 0.0)).d, w);
  float hR = ribbonHeight(evalStem(p + vec2(e, 0.0)).d, w);
  float hD = ribbonHeight(evalStem(p - vec2(0.0, e)).d, w);
  float hU = ribbonHeight(evalStem(p + vec2(0.0, e)).d, w);
  return normalize(vec3(-(hR - hL) / (2.0 * e) * 0.046, -(hU - hD) / (2.0 * e) * 0.046, 1.0));
}

vec3 orbitNormal(vec2 p) {
  float e = 0.0016;
  float w = mix(0.020, 0.030, u_opticalBoost);
  float hL = ribbonHeight(evalOrbit(p - vec2(e, 0.0)).d, w);
  float hR = ribbonHeight(evalOrbit(p + vec2(e, 0.0)).d, w);
  float hD = ribbonHeight(evalOrbit(p - vec2(0.0, e)).d, w);
  float hU = ribbonHeight(evalOrbit(p + vec2(0.0, e)).d, w);
  return normalize(vec3(-(hR - hL) / (2.0 * e) * 0.048, -(hU - hD) / (2.0 * e) * 0.048, 1.0));
}

// Palettes:
//   0 = A2 Deep Titanium Silver + Warm Champagne Gold (Windows Dark Theme)
//   1 = L1-C6 Obsidian Gunmetal + Moonlight Platinum Silver (Windows Light Theme)
//   2 = B Classic Satin Silver + Warm Champagne Gold (macOS Frosted Liquid Glass)
vec3 shadeSatinMetal(vec2 p, vec3 N, float dEdge, float tailGlow, float isStem, int palette) {
  vec2 tip = getTailTip();
  float distTip = length(p - tip);
  vec2 q = p - BOWL_C;
  float ang = atan(q.y, q.x);

  float lobeRing = 0.5 + 0.5 * cos(2.0 * (ang - 0.68));
  float subLobe  = 0.5 + 0.5 * cos(2.0 * (ang + 0.85));
  float diagKey  = smoothstep(-0.55, 0.58, -p.x * 0.58 + p.y * 0.81);

  float stemX = clamp((p.x - (STEM_TOP.x - RING_W_BASE)) / (2.0 * RING_W_BASE), 0.0, 1.0);
  float stemCyl = sin(stemX * PI) * 0.65 + (1.0 - stemX) * 0.35;
  float stemYGrad = smoothstep(-0.42, 0.20, p.y);
  float stemTone = mix(0.24, 0.96, stemCyl * 0.72 + stemYGrad * 0.28);

  float ringTone = mix(0.16, 0.98, lobeRing * 0.56 + diagKey * 0.30 + subLobe * 0.14);
  float tone = clamp(pow(mix(ringTone, stemTone, isStem), palette == 0 ? 1.32 : (palette == 1 ? 1.24 : 1.15)), 0.0, 1.0);

  vec3 L1 = normalize(vec3(-0.46, 0.80, 0.55));
  vec3 V  = vec3(0.0, 0.0, 1.0);
  float diff = max(dot(N, L1), 0.0);
  float spec = pow(max(dot(N, normalize(L1 + V)), 0.0), palette == 1 ? 42.0 : 48.0);
  float rimTop = smoothstep(0.024, 0.002, -dEdge) * smoothstep(-0.1, 0.9, N.y - 0.4 * N.x);
  float rimBot = smoothstep(0.026, 0.001, -dEdge) * smoothstep(0.05, -0.9, N.y - 0.2 * N.x);
  float outerBevelEdge = smoothstep(0.015, 0.0, -dEdge);

  float rDist = length(q);
  float brushScale = mix(1.0, 0.35, u_opticalBoost);
  float radialBrush = (vnoise(vec2(rDist * 260.0, ang * 18.0)) - 0.5) * 0.038 * brushScale;
  float vertBrush   = (vnoise(vec2(p.x * 260.0, p.y * 22.0)) - 0.5) * 0.038 * brushScale;
  float brush = mix(radialBrush, vertBrush, isStem);

  vec3 deepSteel, midSilver, brightSilver;
  if (palette == 1) {
    // Locked L1 Obsidian Gunmetal Body
    deepSteel    = vec3(0.065, 0.090, 0.135);
    midSilver    = vec3(0.175, 0.225, 0.300);
    brightSilver = vec3(0.490, 0.560, 0.650);
  } else if (palette == 0) {
    // Locked A2 Deep Titanium Silver Body
    deepSteel    = vec3(0.14, 0.18, 0.24);
    midSilver    = vec3(0.46, 0.53, 0.62);
    brightSilver = vec3(0.92, 0.95, 0.99);
  } else {
    // Locked B Classic Satin Silver Body
    deepSteel    = vec3(0.20, 0.25, 0.32);
    midSilver    = vec3(0.60, 0.66, 0.74);
    brightSilver = vec3(0.98, 0.99, 1.00);
  }

  vec3 col = mix(deepSteel, midSilver, smoothstep(0.08, 0.56, tone));
  col = mix(col, brightSilver, smoothstep(0.52, 0.95, tone));
  col *= 0.80 + 0.28 * diff;

  if (palette == 1) {
    col += vec3(0.76, 0.84, 0.96) * (spec * 0.34 + rimTop * 0.24);
    col -= vec3(0.06, 0.08, 0.12) * rimBot * 0.55;
    col = mix(col, vec3(0.055, 0.075, 0.115), outerBevelEdge * 0.38 * (1.0 - tailGlow * 0.7));
  } else {
    col += vec3(1.00, 1.00, 1.00) * (spec * 0.42 + rimTop * 0.30);
    col -= vec3(0.12, 0.15, 0.20) * rimBot * (palette == 0 ? 0.65 : 0.48);
    if (palette == 0) {
      col = mix(col, vec3(0.16, 0.21, 0.28), outerBevelEdge * 0.45 * (1.0 - tailGlow * 0.8));
    }
  }
  col += brush;

  if (palette == 1) {
    // Locked C6 Moonlight Platinum Silver Tail!
    float aTone = clamp(tone * 0.68 + diff * 0.34, 0.0, 1.0);
    vec3 tailCol = mix(vec3(0.34, 0.40, 0.48), vec3(0.66, 0.73, 0.82), smoothstep(0.08, 0.56, aTone));
    tailCol = mix(tailCol, vec3(0.94, 0.97, 1.00), smoothstep(0.54, 0.96, aTone));
    tailCol += vec3(1.00, 1.00, 1.00) * (spec * 0.48 + rimTop * 0.28);
    tailCol -= vec3(0.24, 0.30, 0.38) * 0.32 * rimBot;
    tailCol = mix(tailCol, vec3(0.24, 0.30, 0.38), outerBevelEdge * 0.36);
    tailCol += brush * 0.85;
    col = mix(col, tailCol, tailGlow * 0.96);

    float gi = exp(-distTip * 5.2) * (1.0 - tailGlow * 0.65);
    col += vec3(0.66, 0.73, 0.82) * gi * 0.16;
  } else {
    vec3 warmGold = mix(vec3(0.95, 0.74, 0.42), vec3(1.00, 0.97, 0.86), smoothstep(0.18, 0.02, distTip));
    col = mix(col, warmGold, tailGlow * 0.96);

    float gi = exp(-distTip * 5.0) * (1.0 - tailGlow * 0.62);
    col += vec3(1.00, 0.80, 0.50) * gi * 0.26;
  }

  return col;
}

vec3 shadeOrbitMetal(vec2 p, vec3 oN, OrbitGeom og, int palette) {
  float sweepSheen = smoothstep(-0.55, 0.55, p.x * 0.72 + p.y * 0.68);
  if (palette == 1) {
    // Locked L1-C6 Obsidian Steel -> Moonlight Platinum Silver Orbit
    vec3 coolO = mix(vec3(0.09, 0.13, 0.19), vec3(0.50, 0.58, 0.68), sweepSheen * 0.62 + 0.38 * max(oN.y, 0.0));
    vec3 tipO  = mix(vec3(0.30, 0.36, 0.46), vec3(0.76, 0.82, 0.90), smoothstep(-0.35, 0.78, oN.y + 0.22 * oN.x));
    vec3 col = mix(coolO, tipO, smoothstep(0.15, 0.95, og.warmth));
    col += vec3(0.82, 0.90, 1.00) * pow(max(oN.y - 0.2 * oN.x, 0.0), 8.0) * 0.22 * (1.0 - og.warmth * 0.5);
    col += vec3(1.00, 1.00, 1.00) * pow(max(oN.y + 0.2 * oN.x, 0.0), 8.0) * 0.24 * og.warmth;
    float oRim = smoothstep(0.006, 0.0, -og.d);
    col = mix(col, mix(vec3(0.05, 0.07, 0.11), vec3(0.24, 0.30, 0.38), og.warmth), oRim * 0.38);
    return col;
  } else {
    vec3 coolO = mix(palette == 0 ? vec3(0.34, 0.41, 0.50) : vec3(0.46, 0.53, 0.62),
                     vec3(0.97, 0.98, 1.00),
                     sweepSheen * 0.66 + 0.34 * max(oN.y, 0.0));
    vec3 warmO = mix(vec3(0.84, 0.64, 0.36), vec3(1.00, 0.93, 0.74), smoothstep(-0.35, 0.75, oN.y + 0.2 * oN.x));
    vec3 col = mix(coolO, warmO, smoothstep(0.10, 0.92, og.warmth));
    col += vec3(1.0) * pow(max(oN.y - 0.2 * oN.x, 0.0), 8.0) * 0.24;
    if (palette == 0) {
      float oRim = smoothstep(0.006, 0.0, -og.d);
      col = mix(col, vec3(0.18, 0.23, 0.31), oRim * 0.40 * (1.0 - og.warmth * 0.65));
    }
    return col;
  }
}

void compositeOver(inout vec3 dstRgb, inout float dstA, vec3 srcRgb, float srcA) {
  float outA = srcA + dstA * (1.0 - srcA);
  if (outA > 1e-5) {
    dstRgb = (srcRgb * srcA + dstRgb * dstA * (1.0 - srcA)) / outA;
  }
  dstA = outA;
}

vec4 renderTrayMode(vec2 pRaw) {
  // Optical bold framing for 16px-32px system trays (matches native Windows 11 tray icon visual weight!)
  vec2 p = pRaw / 1.54;
  float px = u_aaScale / 1.54;

  float dRing = evalRingSDF(p);
  StemGeom sg = evalStem(p);
  OrbitGeom og = evalOrbit(p);

  float ringMask = 1.0 - smoothstep(-px, px, dRing);
  float stemMask = 1.0 - smoothstep(-px, px, sg.d);
  float orbMask  = (1.0 - smoothstep(-px, px, og.d)) * og.alpha;

  // Mode 5: macOS Monochrome Template
  if (u_mode == 5) {
    float gapW = 0.036;
    float letterMask = max(ringMask, stemMask);
    float letterCarved = letterMask * (1.0 - (1.0 - smoothstep(-px, px, og.d - gapW)) * og.isFront * og.alpha);
    float backOrbCarved = orbMask * (1.0 - og.isFront) * smoothstep(-px, px, min(dRing, sg.d) - gapW * 0.85);
    float frontOrb = orbMask * og.isFront;
    float finalA = clamp(max(max(letterCarved, frontOrb), backOrbCarved), 0.0, 1.0);
    return vec4(vec3(0.0), finalA);
  }

  // Mode 3 = Tray Win Dark (Bright Silver + Warm Champagne Gold)
  // Mode 4 = Tray Win Light (Deep Obsidian Steel + C6 Moonlight Platinum Silver)
  bool isLightTray = (u_mode == 4);
  vec3 col = vec3(0.0);
  float alpha = 0.0;

  vec2 tip = getTailTip();
  float distTip = length(p - tip);
  float diagGrad = smoothstep(-0.55, 0.55, -p.x * 0.5 + p.y * 0.85);

  vec3 metalDark  = isLightTray ? vec3(0.08, 0.11, 0.16) : vec3(0.68, 0.74, 0.83);
  vec3 metalLight = isLightTray ? vec3(0.28, 0.35, 0.45) : vec3(0.98, 0.99, 1.00);
  vec3 tailAccent = isLightTray ? vec3(0.66, 0.73, 0.82) : vec3(1.00, 0.84, 0.50);
  vec3 orbCool    = isLightTray ? vec3(0.18, 0.24, 0.33) : vec3(0.80, 0.86, 0.94);
  vec3 orbTip     = isLightTray ? vec3(0.56, 0.64, 0.74) : vec3(1.00, 0.85, 0.54);

  // Back orbit
  float backOrbMask = orbMask * (1.0 - og.isFront);
  if (backOrbMask > 0.001) {
    vec3 oCol = mix(orbCool, orbTip, 0.35 + 0.65 * og.warmth);
    float occ = 1.0 - smoothstep(-0.01, 0.075, min(dRing, sg.d));
    oCol *= 1.0 - occ * (isLightTray ? 0.52 : 0.65);
    compositeOver(col, alpha, oCol, backOrbMask * 0.92);
  }

  // Ring bowl
  if (ringMask > 0.001) {
    vec3 rCol = mix(metalDark, metalLight, diagGrad);
    OrbitGeom fSh = evalOrbit(p - vec2(0.016, -0.026));
    float shOrb = (1.0 - smoothstep(-0.008, 0.055, fSh.d)) * fSh.isFront * fSh.alpha;
    StemGeom stSh = evalStem(p - vec2(-0.032, -0.018));
    float shStem = (1.0 - smoothstep(-0.008, 0.068, stSh.d)) * stSh.layerBlend;
    float occ = clamp(shOrb * 0.68 + shStem * 0.72, 0.0, 0.82);
    rCol *= 1.0 - occ * (isLightTray ? 0.58 : 0.70);
    compositeOver(col, alpha, rCol, ringMask);
  }

  // Front orbit
  float frontOrbMask = orbMask * og.isFront;
  if (frontOrbMask > 0.001) {
    vec3 oCol = mix(orbCool, orbTip, og.warmth * 0.5);
    if (!isLightTray) oCol = mix(oCol, vec3(1.0), 0.22);
    compositeOver(col, alpha, oCol, frontOrbMask);
  }

  // Elevated stem + tail accent
  float stemOverlayAlpha = stemMask * smoothstep(0.18, 0.00, p.y - BOWL_C.y);
  if (stemOverlayAlpha > 0.001) {
    vec3 sCol = mix(metalDark, metalLight, clamp(diagGrad * 0.6 + 0.3, 0.0, 1.0));
    float g = smoothstep(0.36, 0.06, distTip);
    sCol = mix(sCol, tailAccent, g * (isLightTray ? 0.88 : 0.96));
    compositeOver(col, alpha, sCol, stemOverlayAlpha);
  }

  return vec4(clamp(col, 0.0, 1.0), clamp(alpha, 0.0, 1.0));
}

vec4 renderSample(vec2 pRaw) {
  if (u_mode == 3 || u_mode == 4 || u_mode == 5) {
    return renderTrayMode(pRaw);
  }

  bool isTransparentMode = (u_mode == 0 || u_mode == 1);
  bool isMacTile = (u_mode == 2);
  bool isTouchIcon = (u_mode == 6);
  int palette = (u_mode == 0) ? 0 : ((u_mode == 1) ? 1 : 2);

  // macOS HIG squircle occupies ~82.4% of the 1024px canvas with soft floating drop shadow
  // Windows transparent icons scale generously (~1.48x main, ~1.54x small sizes) so visual mass
  // matches native taskbar apps (Chrome/Terminal/PowerShell) without clipping orbital tips!
  float tileScale = isMacTile ? 0.905 : 1.0;
  vec2 pTile = pRaw / tileScale;
  float transScale = mix(1.48, 1.54, u_opticalBoost);
  vec2 p = isTransparentMode
    ? (pRaw / transScale)
    : (pTile / (isTouchIcon ? 1.12 : 1.06));
  float px = u_aaScale / (isTransparentMode ? transScale : (tileScale * (isTouchIcon ? 1.12 : 1.06)));

  vec2 tip = getTailTip();
  float distTip = length(p - tip);

  vec3 col = vec3(0.0);
  float alpha = 0.0;
  float sqMask = 1.0;

  if (!isTransparentMode) {
    float dSq = isTouchIcon ? -1.0 : sdSquircle(pTile, 0.892, 4.55);
    sqMask = isTouchIcon ? 1.0 : (1.0 - smoothstep(-u_aaScale / tileScale, u_aaScale / tileScale, dSq));

    // Soft Apple HIG outer drop shadow for macOS icon tile
    if (isMacTile) {
      float dSh = sdSquircle(pTile - vec2(0.0, -0.026), 0.896, 4.55);
      float outerShadow = (1.0 - smoothstep(-0.01, 0.095, dSh)) * (1.0 - sqMask);
      if (outerShadow > 0.001) {
        compositeOver(col, alpha, vec3(0.03, 0.05, 0.09), outerShadow * 0.34);
      }
      if (sqMask <= 0.0005) {
        return vec4(col, alpha);
      }
    }

    float edgeDist = isTouchIcon ? 1.0 : (-dSq);
    float rimFlush   = isTouchIcon ? 0.0 : smoothstep(0.024, 0.000, edgeDist);
    float rimSoftLip = isTouchIcon ? 0.0 : smoothstep(0.072, 0.008, edgeDist) * smoothstep(0.000, 0.016, edgeDist);
    float rimCaustic = isTouchIcon ? 0.0 : smoothstep(0.105, 0.048, edgeDist) * smoothstep(0.024, 0.052, edgeDist);
    float edgeThick  = isTouchIcon ? 0.0 : smoothstep(0.125, 0.0, edgeDist);

    vec2 rimDir = normalize(pTile + vec2(1e-5));
    float topLeftArc  = smoothstep(-0.30, 0.85, -rimDir.x * 0.48 + rimDir.y * 0.88);
    float botRightArc = smoothstep(-0.30, 0.85,  rimDir.x * 0.56 - rimDir.y * 0.82);
    float topArc      = smoothstep(-0.15, 0.92,  rimDir.y);

    float sheenCurve = exp(-pow((pTile.y * 0.76 - pTile.x * 0.38 - 0.46 + 0.16 * pTile.x * pTile.x) / 0.32, 2.0));
    float softDepth = length(pTile - vec2(-0.14, 0.42));
    float frost = (fbm(pTile * 30.0) - 0.5) * 0.022 + (vnoise(pTile * 150.0) - 0.5) * 0.015;
    vec3 glassCol = mix(vec3(0.20, 0.26, 0.35), vec3(0.085, 0.115, 0.168), smoothstep(0.0, 1.35, softDepth)) + frost;

    glassCol += vec3(0.76, 0.86, 1.00) * sheenCurve * 0.11;
    glassCol += vec3(0.62, 0.78, 0.98) * rimCaustic * (0.14 + 0.16 * topLeftArc);
    glassCol += vec3(0.55, 0.72, 0.94) * rimSoftLip * (0.12 + 0.24 * topLeftArc);

    vec3 outerSpecCol = mix(vec3(0.72, 0.84, 0.98), vec3(0.98, 0.99, 1.00), topLeftArc);
    glassCol = mix(glassCol, outerSpecCol, clamp(rimFlush * (0.58 + 0.38 * topLeftArc + 0.12 * topArc), 0.0, 0.94));
    glassCol += vec3(0.68, 0.80, 0.95) * rimFlush * botRightArc * 0.32;

    float glassWarmGlow = exp(-distTip * 4.2);
    glassCol += vec3(0.98, 0.78, 0.46) * glassWarmGlow * 0.34;

    float dRingSh  = evalRingSDF(p - vec2(0.022, -0.036));
    float dStemSh  = evalStem(p - vec2(0.028, -0.048)).d;
    OrbitGeom oSh  = evalOrbit(p - vec2(0.024, -0.040));
    float shNear   = max(1.0 - smoothstep(-0.01, 0.060, min(dRingSh, dStemSh)),
                         (1.0 - smoothstep(-0.01, 0.050, oSh.d)) * oSh.alpha * 0.75);
    float shFar    = 1.0 - smoothstep(-0.02, 0.155, min(evalRingSDF(p - vec2(0.036, -0.072)),
                                                        evalStem(p - vec2(0.042, -0.082)).d));
    float totalGlassShadow = clamp(shNear * 0.52 + shFar * 0.28, 0.0, 0.78);

    glassCol *= 1.0 - totalGlassShadow * 0.72;
    float glassAlpha = isTouchIcon
      ? 1.0
      : clamp(0.82 + edgeThick * 0.16 + rimFlush * 0.32 + sheenCurve * 0.06 + glassWarmGlow * 0.12 + totalGlassShadow * 0.18, 0.0, 0.98) * sqMask;

    compositeOver(col, alpha, glassCol, glassAlpha);
  } else {
    float edgeFade = smoothstep(0.995, 0.86, max(abs(pRaw.x), abs(pRaw.y)));
    float dRingSh  = evalRingSDF(p - vec2(0.012, -0.024));
    float dStemSh  = evalStem(p - vec2(0.016, -0.030)).d;
    OrbitGeom oSh  = evalOrbit(p - vec2(0.012, -0.024));
    float shShape  = max(1.0 - smoothstep(-0.005, 0.056, min(dRingSh, dStemSh)),
                         (1.0 - smoothstep(-0.005, 0.044, oSh.d)) * oSh.alpha * 0.65);
    float shAlpha  = shShape * (palette == 1 ? 0.24 : 0.36) * edgeFade;
    vec3 shCol     = (palette == 1) ? vec3(0.08, 0.11, 0.18) : vec3(0.05, 0.08, 0.14);
    compositeOver(col, alpha, shCol, shAlpha);

    float auraAlpha = exp(-distTip * 8.0) * (palette == 1 ? 0.08 : 0.40) * edgeFade;
    vec3 auraCol = (palette == 1) ? vec3(0.66, 0.73, 0.82) : vec3(1.00, 0.84, 0.54);
    compositeOver(col, alpha, auraCol, auraAlpha);
  }

  float dRing = evalRingSDF(p);
  StemGeom sg = evalStem(p);
  OrbitGeom og = evalOrbit(p);

  float ringMask = 1.0 - smoothstep(-px, px, dRing);
  float stemMask = 1.0 - smoothstep(-px, px, sg.d);
  float orbMask  = (1.0 - smoothstep(-px, px, og.d)) * og.alpha;

  // LAYER 1: Back Orbit (7 o'clock + 1-2 o'clock behind letter)
  float backOrbMask = orbMask * (1.0 - og.isFront);
  if (backOrbMask > 0.001) {
    vec3 oN = orbitNormal(p);
    vec3 oCol = shadeOrbitMetal(p, oN, og, palette);
    float occRingWide  = 1.0 - smoothstep(-0.008, 0.062, evalRingSDF(p - vec2(0.014, -0.020)));
    float occRingTight = 1.0 - smoothstep(-0.006, 0.024, evalRingSDF(p - vec2(0.005, -0.008)));
    float occStemWide  = 1.0 - smoothstep(-0.008, 0.062, evalStem(p - vec2(0.016, -0.022)).d);
    float occBack = clamp(max(occRingWide, occStemWide) * 0.62 + occRingTight * 0.30, 0.0, 0.80);
    oCol *= 1.0 - occBack;
    compositeOver(col, alpha, oCol, backOrbMask);
  }

  // LAYER 2: Circular Bowl Ring
  if (ringMask > 0.001) {
    vec3 rN = ringNormal(p);
    vec3 rCol = shadeSatinMetal(p, rN, dRing, 0.0, 0.0, palette);

    OrbitGeom fOrbSh = evalOrbit(p - vec2(0.015, -0.024));
    OrbitGeom fOrbAO = evalOrbit(p - vec2(0.005, -0.008));
    float shFromFrontOrb = (1.0 - smoothstep(-0.006, 0.046, fOrbSh.d)) * fOrbSh.isFront * fOrbSh.alpha;
    float tightOrbAO     = (1.0 - smoothstep(-0.004, 0.018, fOrbAO.d)) * fOrbAO.isFront * fOrbAO.alpha;

    StemGeom stemSh = evalStem(p - vec2(-0.028, -0.018));
    StemGeom stemAO = evalStem(p - vec2(-0.010, -0.006));
    float shFromStem = (1.0 - smoothstep(-0.008, 0.058, stemSh.d)) * stemSh.layerBlend;
    float aoFromStem = (1.0 - smoothstep(-0.004, 0.020, stemAO.d)) * stemAO.layerBlend;

    float ringOcc = clamp(shFromFrontOrb * 0.58 + tightOrbAO * 0.36 + shFromStem * 0.64 + aoFromStem * 0.38, 0.0, 0.84);
    rCol *= 1.0 - ringOcc * (palette == 1 ? 0.85 : 1.0);
    rCol += (palette == 1 ? vec3(0.66, 0.73, 0.82) * 0.12 : vec3(1.00, 0.80, 0.50) * 0.24) * exp(-distTip * 5.4);
    compositeOver(col, alpha, rCol, ringMask);
  }

  // LAYER 4: Front Orbit (8 o'clock crossing)
  float frontOrbMask = orbMask * og.isFront;
  if (frontOrbMask > 0.001) {
    vec3 oN = orbitNormal(p);
    vec3 oCol = shadeOrbitMetal(p, oN, og, palette);
    compositeOver(col, alpha, oCol, frontOrbMask);
  }

  // LAYER 3: Elevated Right Stem + Tail
  float stemOverlayAlpha = stemMask * smoothstep(0.18, 0.00, p.y - BOWL_C.y);
  if (stemOverlayAlpha > 0.001) {
    vec3 sN = stemNormal(p);
    float stemMetalBlend = smoothstep(0.16, -0.08, p.y - BOWL_C.y);
    vec3 sCol = shadeSatinMetal(p, sN, sg.d, sg.tailGlow, stemMetalBlend, palette);
    float edgeHighlight = smoothstep(0.026, 0.002, -sg.d) * smoothstep(0.0, 0.85, -sN.x + 0.35 * sN.y);
    sCol += (palette == 1 ? vec3(0.76, 0.86, 0.98) * 0.20 : vec3(0.98, 0.99, 1.00) * 0.22) * edgeHighlight * (1.0 - sg.tailGlow * 0.75);
    compositeOver(col, alpha, sCol, stemOverlayAlpha);
  }

  // Soft tail bloom
  if (!isTransparentMode) {
    col += vec3(1.00, 0.85, 0.58) * exp(-distTip * 7.8) * 0.30 * sqMask;
    col += vec3(1.00, 0.95, 0.82) * exp(-distTip * 16.5) * 0.26 * sqMask;
  } else if (palette == 0) {
    float tipBloom = exp(-distTip * 13.0) * 0.34;
    col += vec3(1.00, 0.92, 0.74) * tipBloom * smoothstep(0.0, 0.35, alpha);
  } else {
    float tipBloom = exp(-distTip * 18.0) * 0.07;
    col += vec3(0.94, 0.97, 1.00) * tipBloom * smoothstep(0.0, 0.35, alpha);
  }

  col = max(col, vec3(0.0));
  col = (col * (2.35 * col + 0.04)) / (col * (2.25 * col + 0.52) + 0.12);
  col = clamp(col, 0.0, 1.0);

  return vec4(col, clamp(alpha, 0.0, 1.0));
}

void main() {
  vec4 acc = vec4(0.0);
  float pixelStep = 2.0 / u_res;
  vec2 offsets[4] = vec2[4](
    vec2(-0.375, -0.125),
    vec2( 0.125, -0.375),
    vec2( 0.375,  0.125),
    vec2(-0.125,  0.375)
  );
  for (int i = 0; i < 4; i++) {
    vec2 p = (v_uv * 2.0 - 1.0) + offsets[i] * pixelStep;
    vec4 s = renderSample(p);
    acc.rgb += s.rgb * s.a;
    acc.a += s.a;
  }
  float a = acc.a * 0.25;
  vec3 rgb = (acc.a > 1e-5) ? (acc.rgb / acc.a) : vec3(0.0);
  outColor = vec4(rgb, a);
}
`

/**
 * Adaptive browser SVG Favicon matching Windows Dark (A2 silver + warm gold) and Light (L1-C6 obsidian + moonlight silver).
 * Optical-weight tuned for crisp rendering at 16x16 and 32x32 browser tabs.
 */
const ADAPTIVE_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" fill="none">
  <style>
    :root {
      --a-body-0: #161F2D;
      --a-body-1: #3F4E63;
      --a-tail: #99A7BA;
      --a-orb-0: #243144;
      --a-orb-1: #8493A8;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --a-body-0: #9DA9BA;
        --a-body-1: #F4F7FC;
        --a-tail: #F8D38E;
        --a-orb-0: #B4C0D1;
        --a-orb-1: #F8D38E;
      }
    }
  </style>
  <defs>
    <linearGradient id="f-body" x1="8" y1="7" x2="26" y2="29" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--a-body-1)" />
      <stop offset="55%" stop-color="var(--a-body-0)" />
      <stop offset="100%" stop-color="var(--a-body-1)" />
    </linearGradient>
    <linearGradient id="f-tail" x1="23.4" y1="18.2" x2="27.2" y2="26.5" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--a-body-0)" />
      <stop offset="44%" stop-color="var(--a-body-1)" />
      <stop offset="100%" stop-color="var(--a-tail)" />
    </linearGradient>
    <linearGradient id="f-orb" x1="3.5" y1="26.5" x2="32.2" y2="9.0" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--a-orb-0)" />
      <stop offset="58%" stop-color="var(--a-body-1)" />
      <stop offset="100%" stop-color="var(--a-orb-1)" />
    </linearGradient>
    <mask id="f-back-mask">
      <rect width="36" height="36" fill="white" />
      <circle cx="16.47" cy="17.62" r="7.60" stroke="black" stroke-width="5.4" />
      <path d="M 24.07 17.62 L 24.07 22.84 A 3.44 3.44 0 0 0 26.81 26.21" stroke="black" stroke-width="5.4" stroke-linecap="round" />
    </mask>
    <mask id="f-ring-mask">
      <rect width="36" height="36" fill="white" />
      <g transform="rotate(-31.8 17.83 17.92)">
        <path d="M 2.64 17.92 A 15.19 3.65 0 0 1 17.83 14.27" stroke="black" stroke-width="3.5" stroke-linecap="round" />
      </g>
      <path d="M 24.07 19.6 L 24.07 22.84 A 3.44 3.44 0 0 0 26.81 26.21" stroke="black" stroke-width="4.5" stroke-linecap="round" />
    </mask>
  </defs>
  <g transform="translate(18 18) scale(1.24) translate(-18 -18)">
    <g transform="rotate(-31.8 17.83 17.92)" mask="url(#f-back-mask)">
      <path d="M 14.5 14.36 A 15.19 3.65 0 0 1 33.02 17.92 A 15.19 3.65 0 0 1 28.4 20.58" stroke="url(#f-orb)" stroke-width="2.0" stroke-linecap="round" />
      <path d="M 2.64 17.92 A 15.19 3.65 0 0 0 11.4 21.25" stroke="var(--a-orb-0)" stroke-opacity="0.65" stroke-width="1.65" stroke-linecap="round" />
    </g>
    <circle cx="16.47" cy="17.62" r="7.60" stroke="url(#f-body)" stroke-width="3.95" mask="url(#f-ring-mask)" />
    <g transform="rotate(-31.8 17.83 17.92)">
      <path d="M 2.64 17.92 A 15.19 3.65 0 0 1 17.83 14.27" stroke="url(#f-orb)" stroke-width="2.0" stroke-linecap="round" />
    </g>
    <path d="M 23.56 14.88 A 7.60 7.60 0 0 1 24.07 17.62 L 24.07 22.84 A 3.44 3.44 0 0 0 26.81 26.21" stroke="url(#f-tail)" stroke-width="3.90" stroke-linecap="round" stroke-linejoin="round" />
  </g>
</svg>
`

async function main() {
  const executablePath = findChromium()
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--enable-webgl', '--ignore-gpu-blocklist'],
  })

  try {
    const page = await browser.newPage({ viewport: { width: 64, height: 64 } })
    await page.setContent('<!doctype html><html><body></body></html>', { waitUntil: 'domcontentloaded' })

    await page.evaluate(({ vertSrc, fragSrc }) => {
      const canvas = document.createElement('canvas')
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
      })
      if (!gl) throw new Error('WebGL2 unavailable')

      function compile(type, src) {
        const sh = gl.createShader(type)
        gl.shaderSource(sh, src)
        gl.compileShader(sh)
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(sh) || 'Shader compile error')
        }
        return sh
      }

      const prog = gl.createProgram()
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vertSrc))
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragSrc))
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog) || 'Program link error')
      }
      gl.useProgram(prog)

      const buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
      const loc = gl.getAttribLocation(prog, 'a_pos')
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

      const uMode = gl.getUniformLocation(prog, 'u_mode')
      const uAA = gl.getUniformLocation(prog, 'u_aaScale')
      const uRes = gl.getUniformLocation(prog, 'u_res')
      const uOptical = gl.getUniformLocation(prog, 'u_opticalBoost')

      window.__renderIcon = (mode, size, opticalBoost = 0) => {
        canvas.width = size
        canvas.height = size
        gl.viewport(0, 0, size, size)
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.uniform1i(uMode, mode)
        gl.uniform1f(uAA, (size <= 32 ? 1.85 : 1.5) / size)
        gl.uniform1f(uRes, size)
        gl.uniform1f(uOptical, opticalBoost)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        gl.finish()
        return canvas.toDataURL('image/png')
      }
    }, { vertSrc: VERT_SRC, fragSrc: FRAG_SRC })

    const renderPng = async (mode, size, opticalBoost = 0) => {
      const dataUrl = await page.evaluate(
        ({ m, s, o }) => window.__renderIcon(m, s, o),
        { m: mode, s: size, o: opticalBoost },
      )
      return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
    }

    // 1. Windows Dark Main (A2) multi-size ICO + PNGs (also canonical default `icon.ico`)
    const icoSizes = [16, 24, 32, 48, 64, 128, 256]
    const winDarkFrames = []
    for (const s of icoSizes) {
      const optical = s <= 24 ? 0.85 : (s <= 32 ? 0.45 : 0.0)
      winDarkFrames.push({ size: s, png: await renderPng(0, s, optical) })
    }
    const winDarkIco = encodeIco(winDarkFrames)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'icon.ico'), winDarkIco)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'apsis-win-dark-256.png'), winDarkFrames.find(f => f.size === 256).png)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'apsis-win-dark-512.png'), await renderPng(0, 512, 0))

    // 2. Windows Light Main (L1-C6 Obsidian + Moonlight Silver) multi-size ICO + PNGs
    const winLightFrames = []
    for (const s of icoSizes) {
      const optical = s <= 24 ? 0.85 : (s <= 32 ? 0.45 : 0.0)
      winLightFrames.push({ size: s, png: await renderPng(1, s, optical) })
    }
    const winLightIco = encodeIco(winLightFrames)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'icon-light.ico'), winLightIco)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'apsis-win-light-256.png'), winLightFrames.find(f => f.size === 256).png)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'apsis-win-light-512.png'), await renderPng(1, 512, 0))

    // 3. macOS App Icon (B Frosted Liquid Glass) ICNS + PNGs
    const macPngs = new Map()
    for (const s of [16, 32, 64, 128, 256, 512, 1024]) {
      const optical = s <= 24 ? 0.75 : (s <= 32 ? 0.4 : 0.0)
      macPngs.set(s, await renderPng(2, s, optical))
    }
    const macIcns = encodeIcns([
      { type: 'icp4', png: macPngs.get(16) },
      { type: 'icp5', png: macPngs.get(32) },
      { type: 'icp6', png: macPngs.get(64) },
      { type: 'ic07', png: macPngs.get(128) },
      { type: 'ic08', png: macPngs.get(256) },
      { type: 'ic09', png: macPngs.get(512) },
      { type: 'ic10', png: macPngs.get(1024) },
      { type: 'ic11', png: macPngs.get(32) },
      { type: 'ic12', png: macPngs.get(64) },
      { type: 'ic13', png: macPngs.get(256) },
      { type: 'ic14', png: macPngs.get(512) },
    ])
    writeFileSync(join(DESKTOP_ICONS_DIR, 'icon.icns'), macIcns)
    writeFileSync(join(DESKTOP_ICONS_DIR, 'apsis-mac-512.png'), macPngs.get(512))
    writeFileSync(join(DESKTOP_ICONS_DIR, 'apsis-mac-1024.png'), macPngs.get(1024))

    // 4. Dedicated System Tray Multi-DPI PNGs
    for (const s of [16, 24, 32]) {
      writeFileSync(join(DESKTOP_ICONS_DIR, `tray-win-dark-${s}.png`), await renderPng(3, s, 1.0))
      writeFileSync(join(DESKTOP_ICONS_DIR, `tray-win-light-${s}.png`), await renderPng(4, s, 1.0))
    }
    writeFileSync(join(DESKTOP_ICONS_DIR, 'tray-mac-Template.png'), await renderPng(5, 16, 1.0))
    writeFileSync(join(DESKTOP_ICONS_DIR, 'tray-mac-Template@2x.png'), await renderPng(5, 32, 1.0))

    // 5. Web Brand Assets (packages/ui-shell/assets/brand/)
    writeFileSync(join(UI_BRAND_DIR, 'favicon.svg'), ADAPTIVE_FAVICON_SVG, 'utf8')
    const webFaviconIco = encodeIco([
      { size: 16, png: await renderPng(3, 16, 1.0) },
      { size: 32, png: await renderPng(0, 32, 0.45) },
      { size: 48, png: await renderPng(0, 48, 0.0) },
    ])
    writeFileSync(join(UI_BRAND_DIR, 'favicon.ico'), webFaviconIco)
    writeFileSync(join(UI_BRAND_DIR, 'apple-touch-icon.png'), await renderPng(6, 180, 0.0))
    // High-resolution transparent A2 satin-metal mark for in-app Home invisible-glass 3D emblem
    writeFileSync(join(UI_BRAND_DIR, 'apsis-mark.png'), winDarkFrames.find(f => f.size === 256).png)

    console.log('Generated desktop icons in:', DESKTOP_ICONS_DIR)
    console.log('Generated web brand assets in:', UI_BRAND_DIR)
  } finally {
    await browser.close()
  }
}

main().catch((err) => {
  console.error('[generate-icons] Failed:', err)
  process.exit(1)
})
