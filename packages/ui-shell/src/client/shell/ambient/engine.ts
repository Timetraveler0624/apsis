/*
 * Zero-GC WebGL2 Page Ambient Backdrop engine ("Ambient Drift" / 流光织境, UX-2.5A).
 *
 * Renders across all centered glass-card panels (Settings, Companions & Memory, Workshop,
 * Automations, Plugins, Library) with only 4 WebGL2 draw calls per frame:
 *   Pass 1: Pure theme vertical base gradient + subtle vignette + triangular dithering (NO aurora fog)
 *   Pass 2: Three-depth optical bokeh orbs (74% calm Apsis silver mist + 26% crisp jewel accents)
 *   Pass 3: Single batched Frenet-Serret constant-arc-length morphing geometry ribbons
 *   Pass 4: Divergence-free curl-noise luminous dust + ribbon wake + geometric vertex star glints
 *
 * Lifecycle & correctness guarantees:
 * - Strictly valid GLSL ES 3.00 math (ascending smoothstep edges, x*x instead of pow(neg, 2.0)).
 * - Bounded incremental geometric rotation (zero angular-velocity growth over hours of runtime).
 * - Display-refresh-rate-independent dt in `'subtle'` (~30fps) mode and native VSync in `'standard'`.
 * - Zero GPU/viewport work while hibernated (`active === false` or `document.hidden === true`).
 * - Context-loss listeners registered immediately after obtaining WebGL2 context; constructor rolls
 *   back cleanly on any failure without leaking listeners, observers, or GL resources.
 */

import type { MotionLevel } from '../../motion/springEngine.js'
import {
  AMBIENT_RIBBON_GROUPS,
  computeClosureFactors,
  evalGeoTangentAngle,
  evalRibbonPhaseWeights,
  isClosedAmbientGeo,
  smootherstep,
} from './geometry.js'
import {
  clonePaletteMutable,
  lerpPaletteInPlace,
  normalizePageAmbientConfig,
  resolvePageAmbientPalette,
  sampleAmbientColor,
  type MutablePageAmbientPalette,
  type PageAmbientConfig,
  type PageAmbientPalette,
} from './palettes.js'

export type PageAmbientStatus = 'ready' | 'hibernated' | 'context-lost' | 'unsupported'

export interface PageAmbientEngineOptions {
  readonly canvas: HTMLCanvasElement
  readonly themeId?: string
  readonly active?: boolean
  readonly motionLevel?: MotionLevel
  readonly prefersReducedMotion?: boolean
  readonly config?: Partial<PageAmbientConfig>
  readonly cardSelector?: string
  readonly onStatusChange?: (status: PageAmbientStatus) => void
}

interface BokehMeta {
  readonly layer: 0 | 1 | 2
  nx: number
  ny: number
  readonly vx: number
  readonly vy: number
  readonly swayAmpX: number
  readonly swayAmpY: number
  readonly swayFreq: number
  readonly phase: number
  readonly pulseFreq: number
  readonly pulsePhase: number
  readonly radiusFactor: number
  readonly baseAlpha: number
  readonly crisp: number
  readonly colorSlot: number
  readonly colorAltDelta: number
  readonly accentRank: number
  readonly parallax: number
}

interface ParticleState {
  readonly isWisp: boolean
  readonly tier: 0 | 1 | 2
  x: number
  y: number
  vx: number
  vy: number
  readonly size: number
  readonly baseAlpha: number
  readonly twinkleFreq: number
  readonly twinklePhase: number
  readonly colorSlot: number
  readonly accentRank: number
  readonly speedMul: number
  wakeGlow: number
  wakeR: number
  wakeG: number
  wakeB: number
}

const BOKEH_COUNT = 88
const BOKEH_SLOTS = [0, 0, 1, 1, 2, 2, 3, 3, 4, 4] as const
const SEGMENTS = 120
const VERTS_PER_RIBBON = (SEGMENTS + 1) * 2
const TOTAL_RIBBONS = AMBIENT_RIBBON_GROUPS.reduce((acc, g) => acc + 1 + g.echoCount, 0)
const TOTAL_RIBBON_VERTS = TOTAL_RIBBONS * (VERTS_PER_RIBBON + 2)
const WAKE_PER_GROUP = 12
const WAKE_COUNT = AMBIENT_RIBBON_GROUPS.length * WAKE_PER_GROUP
const MAX_GLINTS = 36
const PARTICLE_COUNT = 388
const TOTAL_PARTICLE_INSTANCES = PARTICLE_COUNT + MAX_GLINTS
const SUBTLE_FRAME_MIN_MS = 33.3 // ~30fps cap when motionLevel === 'subtle'
const INITIAL_SIM_TIME = 14.5 // Opens on a balanced composition (hex + waves + diagonal lines)
const TAU = Math.PI * 2

// ── GLSL ES 3.00 Shaders (strictly ascending smoothstep & non-negative bases) ─

const BASE_VS = `#version 300 es
precision highp float;
const vec2 VERTS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
  vec2 p = VERTS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`

const BASE_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform vec3 uBaseTop;
uniform vec3 uBaseMid;
uniform vec3 uBaseBottom;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  float vy = 1.0 - vUv.y;
  vec3 col = vy < 0.50
    ? mix(uBaseTop, uBaseMid, smoothstep(0.0, 0.50, vy))
    : mix(uBaseMid, uBaseBottom, smoothstep(0.50, 1.0, vy));

  float vig = 1.0 - smoothstep(0.24, 1.42, length((vUv - 0.5) * vec2(1.06, 1.16)));
  col *= mix(0.76, 1.03, vig);

  // Triangular PDF dithering removes 8-bit dark gradient banding on 2K/4K displays
  float n1 = hash12(gl_FragCoord.xy + fract(uTime * 17.3) * 13.0);
  float n2 = hash12(gl_FragCoord.xy + 19.7 + fract(uTime * 11.1) * 7.0);
  col += (n1 - n2) * (1.25 / 255.0);

  fragColor = vec4(col, 1.0);
}`

const BOKEH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPosRadAlpha;
layout(location = 2) in vec4 aColorSoft;
layout(location = 3) in vec3 aColorAlt;

uniform vec2 uRes;
out vec2 vLocal;
out vec3 vColor;
out vec3 vColorAlt;
out float vAlpha;
out float vCrisp;

void main() {
  vec2 posPx = aPosRadAlpha.xy + aCorner * aPosRadAlpha.z;
  vec2 ndc = (posPx / uRes) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
  vLocal = aCorner;
  vColor = aColorSoft.rgb;
  vColorAlt = aColorAlt;
  vAlpha = aPosRadAlpha.w;
  vCrisp = aColorSoft.w;
}`

const BOKEH_FS = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec3 vColor;
in vec3 vColorAlt;
in float vAlpha;
in float vCrisp;
out vec4 fragColor;

void main() {
  float r = length(vLocal);
  if (r >= 1.0) discard;

  float r2 = r * r;
  float dreamy = exp(-r2 * 3.2) * (1.0 - smoothstep(0.10, 1.0, r));
  float coreBody = 1.0 - smoothstep(0.28, 0.97, r);
  float centerLift = exp(-r2 * 2.4) * 0.42;
  float rimD = (r - 0.64) / 0.23;
  float subtleRim = exp(-(rimD * rimD)) * 0.18;
  float softOrb = (coreBody * 0.68 + centerLift + subtleRim) * (1.0 - smoothstep(0.52, 1.0, r));

  float profile = mix(dreamy, softOrb, vCrisp);

  float gradT = clamp(0.5 + vLocal.x * 0.35 + vLocal.y * 0.42, 0.0, 1.0);
  vec3 baseTint = mix(vColor, vColorAlt, gradT * 0.42);
  vec3 luminous = mix(baseTint, mix(baseTint, vec3(1.0, 0.98, 0.95), 0.28), exp(-r2 * 4.2) * vCrisp);

  vec3 col = luminous * (profile * vAlpha);
  fragColor = vec4(col, profile * vAlpha);
}`

const RIBBON_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPosPx;
layout(location = 1) in vec4 aParams;
layout(location = 2) in vec4 aColorPulse;

uniform vec2 uRes;
out vec4 vParams;
out vec3 vColor;
out float vPulse;
out vec2 vScreenUv;

void main() {
  vec2 ndc = (aPosPx / uRes) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
  vParams = aParams;
  vColor = aColorPulse.rgb;
  vPulse = aColorPulse.w;
  vScreenUv = aPosPx / uRes;
}`

const RIBBON_FS = `#version 300 es
precision highp float;
in vec4 vParams;
in vec3 vColor;
in float vPulse;
in vec2 vScreenUv;
out vec4 fragColor;

uniform vec4 uCardRect;
uniform float uRibbonGain;

void main() {
  float av = abs(vParams.y);
  float av2 = av * av;
  float hw = max(vParams.z, 1.0);

  float coreSigma = clamp(1.05 / hw, 0.03, 0.20);
  float core = exp(-av2 / (coreSigma * coreSigma));
  float silkHalo = exp(-av2 * 14.0) * 0.34;
  float wideAura = exp(-av2 * 2.9) * (1.0 - smoothstep(0.15, 1.0, av)) * 0.22;

  float inCard = 0.0;
  if (uCardRect.z > uCardRect.x) {
    float dx = max(uCardRect.x - vScreenUv.x, vScreenUv.x - uCardRect.z);
    float dy = max(uCardRect.y - vScreenUv.y, vScreenUv.y - uCardRect.w);
    float dist = max(dx, dy);
    inCard = 1.0 - smoothstep(-0.055, 0.055, dist);
  }

  float coreW = mix(1.0, 0.07, inCard);
  float haloW = mix(1.0, 0.42, inCard);

  float coreEnergy = core * coreW * (0.76 + vPulse * 0.95);
  float haloEnergy = (silkHalo + wideAura) * haloW * (1.0 + vPulse * 0.85);

  vec3 coreCol = mix(vColor, vec3(0.98, 0.97, 1.0), 0.28 + vPulse * 0.34);
  vec3 outRgb = (coreCol * coreEnergy + vColor * haloEnergy) * vParams.w * uRibbonGain;

  fragColor = vec4(outRgb, clamp((coreEnergy + haloEnergy) * vParams.w, 0.0, 1.0));
}`

const PARTICLE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPosSizeAlpha;
layout(location = 2) in vec4 aVelStretchKind;
layout(location = 3) in vec3 aColor;

uniform vec2 uRes;
out vec2 vLocal;
out vec3 vColor;
out float vAlpha;
out float vKind;

void main() {
  vec2 dir = aVelStretchKind.xy;
  vec2 perp = vec2(-dir.y, dir.x);
  float stretch = aVelStretchKind.z;
  float r = aPosSizeAlpha.z;

  vec2 offset = (dir * (aCorner.x * stretch) + perp * aCorner.y) * r;
  vec2 posPx = aPosSizeAlpha.xy + offset;
  vec2 ndc = (posPx / uRes) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);

  vLocal = aCorner;
  vColor = aColor;
  vAlpha = aPosSizeAlpha.w;
  vKind = aVelStretchKind.w;
}`

const PARTICLE_FS = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec3 vColor;
in float vAlpha;
in float vKind;
out vec4 fragColor;

void main() {
  float r = length(vLocal);
  if (r >= 1.0) discard;

  float r2 = r * r;
  float profile = 0.0;
  if (vKind < 0.5) {
    float core = exp(-r2 * 10.5);
    float halo = exp(-r2 * 3.0) * (1.0 - smoothstep(0.10, 1.0, r)) * 0.48;
    profile = core * 0.88 + halo;
  } else if (vKind < 1.5) {
    vec2 ap = abs(vLocal);
    float spikeH = exp(-ap.y * 15.0) * exp(-ap.x * 2.9);
    float spikeV = exp(-ap.x * 15.0) * exp(-ap.y * 2.9);
    float core = exp(-r2 * 18.0);
    float halo = exp(-r2 * 3.5) * 0.34;
    profile = clamp(core + (spikeH + spikeV) * 0.55 + halo, 0.0, 1.35) * (1.0 - smoothstep(0.18, 1.0, r));
  } else {
    float hx = (vLocal.x - 0.30) * 2.0;
    float hy = vLocal.y * 1.9;
    float head = exp(-(hx * hx + hy * hy));
    float tailFade = smoothstep(-0.98, 0.35, vLocal.x) * (1.0 - smoothstep(0.25, 0.95, vLocal.x));
    float ty = vLocal.y * 2.1;
    float tail = exp(-(ty * ty)) * tailFade * 0.48;
    profile = (head * 0.78 + tail) * (1.0 - smoothstep(0.16, 1.0, r));
  }

  vec3 col = mix(vColor, vec3(0.99, 0.97, 0.95), clamp(profile * (vKind > 1.5 ? 0.18 : 0.34), 0.0, 0.44));
  fragColor = vec4(col * (profile * vAlpha), profile * vAlpha);
}`

function createRng(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (state * 16807) % 2147483647
    return (state - 1) / 2147483646
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function curlFlow(nx: number, ny: number, t: number, out: [number, number]): void {
  const fx = nx * 3.4
  const fy = ny * 2.3
  const t1 = t * 0.2
  const t2 = t * 0.15
  const dPsiDy =
    2.3 * Math.cos(fx + t1) * Math.cos(fy - t2) +
    1.4 * Math.cos(fx * 1.6 - fy * 1.3 + t2 * 1.2) * -1.3
  const dPsiDx =
    -3.4 * Math.sin(fx + t1) * Math.sin(fy - t2) +
    1.4 * Math.cos(fx * 1.6 - fy * 1.3 + t2 * 1.2) * 1.6
  out[0] = dPsiDy * 0.008 + 0.0038
  out[1] = -dPsiDx * 0.008 - 0.0026
}

interface GlResources {
  readonly baseProg: WebGLProgram
  readonly bokehProg: WebGLProgram
  readonly ribbonProg: WebGLProgram
  readonly particleProg: WebGLProgram
  readonly baseVao: WebGLVertexArrayObject
  readonly bokehVao: WebGLVertexArrayObject
  readonly ribbonVao: WebGLVertexArrayObject
  readonly particleVao: WebGLVertexArrayObject
  readonly buffers: readonly WebGLBuffer[]
  readonly bokehPosVbo: WebGLBuffer
  readonly bokehColVbo: WebGLBuffer
  readonly bokehAltVbo: WebGLBuffer
  readonly ribbonPosVbo: WebGLBuffer
  readonly ribbonParamVbo: WebGLBuffer
  readonly ribbonColVbo: WebGLBuffer
  readonly pPosVbo: WebGLBuffer
  readonly pVelVbo: WebGLBuffer
  readonly pColVbo: WebGLBuffer
  readonly uBaseTime: WebGLUniformLocation | null
  readonly uBaseTop: WebGLUniformLocation | null
  readonly uBaseMid: WebGLUniformLocation | null
  readonly uBaseBottom: WebGLUniformLocation | null
  readonly uBokehRes: WebGLUniformLocation | null
  readonly uRibbonRes: WebGLUniformLocation | null
  readonly uRibbonCard: WebGLUniformLocation | null
  readonly uRibbonGain: WebGLUniformLocation | null
  readonly uParticleRes: WebGLUniformLocation | null
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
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

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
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

export class PageAmbientEngine {
  private readonly canvas: HTMLCanvasElement
  private readonly cardSelector: string
  private readonly onStatusChange?: (status: PageAmbientStatus) => void
  private readonly config: PageAmbientConfig

  private gl: WebGL2RenderingContext | null = null
  private res: GlResources | null = null
  private destroyed = false
  private contextLost = false
  private listenersAttached = false
  private contextListenersAttached = false
  private active: boolean
  private motionLevel: MotionLevel
  private prefersReducedMotion: boolean
  private docHidden = typeof document !== 'undefined' ? Boolean(document.hidden) : false

  private targetPalette: PageAmbientPalette
  private currentPalette: MutablePageAmbientPalette

  private viewW = 1
  private viewH = 1
  private dpr = 1
  private simTime = INITIAL_SIM_TIME
  private lastDrawNow = 0
  private rafId: number | null = null
  private staticRendered = false
  private dirtySize = true
  private dirtyCard = true

  private pointerX = 0.5
  private pointerY = 0.5
  private smoothPointerX = 0.5
  private smoothPointerY = 0.5
  private pointerActive = 0

  private readonly cardRectNorm = new Float32Array([0, 0, 0, 0])
  private resizeObserver: ResizeObserver | null = null
  private observedElements = new Set<Element>()
  private cardMeasureRaf: number | null = null

  // Bounded incremental rotation phase per ribbon group (prevents unbounded angular velocity)
  private readonly ribbonGeoRot = new Float32Array(AMBIENT_RIBBON_GROUPS.length)

  // Pre-allocated simulation & GPU staging buffers (zero per-frame allocations)
  private readonly bokehMeta: BokehMeta[] = []
  private readonly particles: ParticleState[] = []
  private readonly bokehPosData = new Float32Array(BOKEH_COUNT * 4)
  private readonly bokehColData = new Float32Array(BOKEH_COUNT * 4)
  private readonly bokehAltData = new Float32Array(BOKEH_COUNT * 3)
  private readonly ribbonPosArr = new Float32Array(TOTAL_RIBBON_VERTS * 2)
  private readonly ribbonParamArr = new Float32Array(TOTAL_RIBBON_VERTS * 4)
  private readonly ribbonColArr = new Float32Array(TOTAL_RIBBON_VERTS * 4)
  private readonly ptsX = new Float32Array(SEGMENTS + 1)
  private readonly ptsY = new Float32Array(SEGMENTS + 1)
  private readonly wakeX = new Float32Array(WAKE_COUNT)
  private readonly wakeY = new Float32Array(WAKE_COUNT)
  private readonly wakeTx = new Float32Array(WAKE_COUNT)
  private readonly wakeTy = new Float32Array(WAKE_COUNT)
  private readonly wakeColR = new Float32Array(WAKE_COUNT)
  private readonly wakeColG = new Float32Array(WAKE_COUNT)
  private readonly wakeColB = new Float32Array(WAKE_COUNT)
  private readonly glintX = new Float32Array(MAX_GLINTS)
  private readonly glintY = new Float32Array(MAX_GLINTS)
  private readonly glintAlpha = new Float32Array(MAX_GLINTS)
  private readonly glintSize = new Float32Array(MAX_GLINTS)
  private readonly glintCol = new Float32Array(MAX_GLINTS * 3)
  private activeGlintCount = 0
  private readonly pPosArr = new Float32Array(TOTAL_PARTICLE_INSTANCES * 4)
  private readonly pVelArr = new Float32Array(TOTAL_PARTICLE_INSTANCES * 4)
  private readonly pColArr = new Float32Array(TOTAL_PARTICLE_INSTANCES * 3)
  private readonly tmpCol: [number, number, number] = [0, 0, 0]
  private readonly tmpFlow: [number, number] = [0, 0]

  private lastReportedStatus: PageAmbientStatus | null = null

  constructor(options: PageAmbientEngineOptions) {
    this.canvas = options.canvas
    this.cardSelector = options.cardSelector ?? '[data-apsis-page-shell="true"]'
    this.onStatusChange = options.onStatusChange
    this.active = options.active ?? true
    this.motionLevel = options.motionLevel ?? 'standard'
    this.prefersReducedMotion = options.prefersReducedMotion ?? false
    this.config = normalizePageAmbientConfig(options.config)
    this.targetPalette = resolvePageAmbientPalette(options.themeId)
    this.currentPalette = clonePaletteMutable(this.targetPalette)

    try {
      this.initSimulation()

      const gl = this.acquireWebGL2()
      if (!gl) {
        this.reportStatus('unsupported')
        return
      }
      this.gl = gl

      // Register context listeners immediately after obtaining GL context so even a loss
      // during shader/buffer construction can enter the standard recovery flow.
      this.attachContextListeners()

      if (gl.isContextLost()) {
        this.contextLost = true
        this.attachRuntimeListeners()
        this.reportStatus('context-lost')
        return
      }

      if (!this.buildGlResources(gl)) {
        if (gl.isContextLost()) {
          this.contextLost = true
          this.attachRuntimeListeners()
          this.reportStatus('context-lost')
          return
        }
        this.destroy()
        this.reportStatus('unsupported')
        return
      }

      this.attachRuntimeListeners()
      this.syncLoopState()
    } catch (err) {
      this.destroy()
      throw err
    }
  }

  private reportStatus(status: PageAmbientStatus): void {
    if (this.lastReportedStatus === status) return
    this.lastReportedStatus = status
    this.onStatusChange?.(status)
  }

  private initSimulation(): void {
    const rand = createRng(20261218)

    for (let gi = 0; gi < AMBIENT_RIBBON_GROUPS.length; gi++) {
      this.ribbonGeoRot[gi] = ((gi * 0.62) % TAU)
    }

    for (let i = 0; i < BOKEH_COUNT; i++) {
      const layer: 0 | 1 | 2 = i < 20 ? 0 : i < 62 ? 1 : 2
      let nx: number
      let ny: number
      if (layer === 0) {
        nx = rand() * 1.18 - 0.09
        ny = rand() * 1.16 - 0.08
      } else {
        const w = rand()
        if (w < 0.44) {
          nx = 0.02 + Math.pow(rand(), 0.85) * 0.26
          ny = 0.14 + (rand() + rand()) * 0.4
        } else if (w < 0.88) {
          nx = 0.72 + Math.pow(rand(), 1.15) * 0.26
          ny = 0.1 + (rand() + rand()) * 0.42
        } else {
          nx = 0.24 + rand() * 0.52
          ny = rand() * 1.08 - 0.04
        }
      }
      const radiusFactor =
        layer === 0
          ? 0.14 + rand() * 0.15
          : layer === 1
            ? 0.032 + Math.pow(rand(), 1.32) * 0.064
            : 0.011 + rand() * 0.019
      const baseAlpha =
        layer === 0
          ? 0.115 + rand() * 0.085
          : layer === 1
            ? 0.15 + rand() * 0.155
            : 0.2 + rand() * 0.19
      const crisp =
        layer === 0 ? 0 : layer === 1 ? 0.4 + rand() * 0.36 : 0.64 + rand() * 0.3

      this.bokehMeta.push({
        layer,
        nx,
        ny,
        vx: (rand() - 0.5) * (layer === 0 ? 0.006 : layer === 1 ? 0.012 : 0.017),
        vy: -(layer === 0 ? 0.003 : layer === 1 ? 0.007 : 0.012) * (0.5 + rand() * 0.95),
        swayAmpX: (layer === 0 ? 0.032 : 0.022) * (0.5 + rand()),
        swayAmpY: (layer === 0 ? 0.022 : 0.015) * (0.5 + rand()),
        swayFreq: 0.12 + rand() * 0.24,
        phase: rand() * TAU,
        pulseFreq: 0.2 + rand() * 0.42,
        pulsePhase: rand() * TAU,
        radiusFactor,
        baseAlpha,
        crisp,
        colorSlot: BOKEH_SLOTS[i % BOKEH_SLOTS.length]! + (rand() - 0.5) * 0.38,
        colorAltDelta: 0.65 + rand() * 0.85,
        accentRank: rand(),
        parallax: layer === 0 ? 10 : layer === 1 ? 26 : 46,
      })
    }

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const isWisp = i >= 340
      const tier: 0 | 1 | 2 = isWisp ? 2 : i < 130 ? 0 : i < 270 ? 1 : 2
      const wb = rand()
      const xNorm = wb < 0.39 ? rand() * 0.29 : wb < 0.78 ? 0.71 + rand() * 0.29 : rand()

      this.particles.push({
        isWisp,
        tier,
        x: xNorm,
        y: rand(),
        vx: 0,
        vy: 0,
        size: isWisp
          ? 4.6 + rand() * 4.0
          : tier === 0
            ? 2.2 + rand() * 1.8
            : tier === 1
              ? 3.2 + rand() * 2.8
              : 4.4 + rand() * 3.6,
        baseAlpha: isWisp
          ? 0.34 + rand() * 0.28
          : tier === 0
            ? 0.24 + rand() * 0.24
            : tier === 1
              ? 0.36 + rand() * 0.34
              : 0.48 + rand() * 0.36,
        twinkleFreq: 0.65 + rand() * 1.65,
        twinklePhase: rand() * TAU,
        colorSlot: rand() * 5.0,
        accentRank: rand(),
        speedMul: (isWisp ? 1.65 : tier === 0 ? 0.55 : tier === 1 ? 0.9 : 1.25) * (0.75 + rand() * 0.5),
        wakeGlow: 0,
        wakeR: 0,
        wakeG: 0,
        wakeB: 0,
      })
    }
  }

  private acquireWebGL2(): WebGL2RenderingContext | null {
    try {
      return this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        powerPreference: 'high-performance',
      })
    } catch {
      return null
    }
  }

  private buildGlResources(gl: WebGL2RenderingContext): boolean {
    const baseProg = createProgram(gl, BASE_VS, BASE_FS)
    const bokehProg = createProgram(gl, BOKEH_VS, BOKEH_FS)
    const ribbonProg = createProgram(gl, RIBBON_VS, RIBBON_FS)
    const particleProg = createProgram(gl, PARTICLE_VS, PARTICLE_FS)
    if (!baseProg || !bokehProg || !ribbonProg || !particleProg) {
      if (baseProg) gl.deleteProgram(baseProg)
      if (bokehProg) gl.deleteProgram(bokehProg)
      if (ribbonProg) gl.deleteProgram(ribbonProg)
      if (particleProg) gl.deleteProgram(particleProg)
      return false
    }

    const buffers: WebGLBuffer[] = []
    const makeBuf = (): WebGLBuffer | null => {
      const b = gl.createBuffer()
      if (b) buffers.push(b)
      return b
    }

    const baseVao = gl.createVertexArray()
    const bokehVao = gl.createVertexArray()
    const ribbonVao = gl.createVertexArray()
    const particleVao = gl.createVertexArray()
    const quadVbo = makeBuf()
    const bokehPosVbo = makeBuf()
    const bokehColVbo = makeBuf()
    const bokehAltVbo = makeBuf()
    const ribbonPosVbo = makeBuf()
    const ribbonParamVbo = makeBuf()
    const ribbonColVbo = makeBuf()
    const pPosVbo = makeBuf()
    const pVelVbo = makeBuf()
    const pColVbo = makeBuf()

    if (
      !baseVao ||
      !bokehVao ||
      !ribbonVao ||
      !particleVao ||
      !quadVbo ||
      !bokehPosVbo ||
      !bokehColVbo ||
      !bokehAltVbo ||
      !ribbonPosVbo ||
      !ribbonParamVbo ||
      !ribbonColVbo ||
      !pPosVbo ||
      !pVelVbo ||
      !pColVbo
    ) {
      for (const b of buffers) gl.deleteBuffer(b)
      if (baseVao) gl.deleteVertexArray(baseVao)
      if (bokehVao) gl.deleteVertexArray(bokehVao)
      if (ribbonVao) gl.deleteVertexArray(ribbonVao)
      if (particleVao) gl.deleteVertexArray(particleVao)
      gl.deleteProgram(baseProg)
      gl.deleteProgram(bokehProg)
      gl.deleteProgram(ribbonProg)
      gl.deleteProgram(particleProg)
      return false
    }

    const quadVerts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo)
    gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW)

    // Bokeh VAO
    gl.bindVertexArray(bokehVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, bokehPosVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.bokehPosData.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(1, 1)

    gl.bindBuffer(gl.ARRAY_BUFFER, bokehColVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.bokehColData.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(2, 1)

    gl.bindBuffer(gl.ARRAY_BUFFER, bokehAltVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.bokehAltData.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(3, 1)

    // Ribbon VAO
    gl.bindVertexArray(ribbonVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, ribbonPosVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.ribbonPosArr.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, ribbonParamVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.ribbonParamArr.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, ribbonColVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.ribbonColArr.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0)

    // Particle VAO
    gl.bindVertexArray(particleVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, pPosVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.pPosArr.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(1, 1)

    gl.bindBuffer(gl.ARRAY_BUFFER, pVelVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.pVelArr.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(2, 1)

    gl.bindBuffer(gl.ARRAY_BUFFER, pColVbo)
    gl.bufferData(gl.ARRAY_BUFFER, this.pColArr.byteLength, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(3, 1)

    gl.bindVertexArray(null)

    this.res = {
      baseProg,
      bokehProg,
      ribbonProg,
      particleProg,
      baseVao,
      bokehVao,
      ribbonVao,
      particleVao,
      buffers,
      bokehPosVbo,
      bokehColVbo,
      bokehAltVbo,
      ribbonPosVbo,
      ribbonParamVbo,
      ribbonColVbo,
      pPosVbo,
      pVelVbo,
      pColVbo,
      uBaseTime: gl.getUniformLocation(baseProg, 'uTime'),
      uBaseTop: gl.getUniformLocation(baseProg, 'uBaseTop'),
      uBaseMid: gl.getUniformLocation(baseProg, 'uBaseMid'),
      uBaseBottom: gl.getUniformLocation(baseProg, 'uBaseBottom'),
      uBokehRes: gl.getUniformLocation(bokehProg, 'uRes'),
      uRibbonRes: gl.getUniformLocation(ribbonProg, 'uRes'),
      uRibbonCard: gl.getUniformLocation(ribbonProg, 'uCardRect'),
      uRibbonGain: gl.getUniformLocation(ribbonProg, 'uRibbonGain'),
      uParticleRes: gl.getUniformLocation(particleProg, 'uRes'),
    }
    return true
  }

  private disposeGlResources(): void {
    const gl = this.gl
    const res = this.res
    this.res = null
    if (!gl || !res) return
    try {
      gl.bindVertexArray(null)
      for (const b of res.buffers) gl.deleteBuffer(b)
      gl.deleteVertexArray(res.baseVao)
      gl.deleteVertexArray(res.bokehVao)
      gl.deleteVertexArray(res.ribbonVao)
      gl.deleteVertexArray(res.particleVao)
      gl.deleteProgram(res.baseProg)
      gl.deleteProgram(res.bokehProg)
      gl.deleteProgram(res.ribbonProg)
      gl.deleteProgram(res.particleProg)
    } catch {
      // Ignore WebGL cleanup errors on lost context
    }
  }

  private canRenderNow(): boolean {
    return (
      !this.destroyed &&
      !this.contextLost &&
      this.active &&
      !this.docHidden &&
      this.gl !== null &&
      this.res !== null
    )
  }

  private readonly handlePointerMove = (e: PointerEvent): void => {
    if (!this.canRenderNow() || this.isStaticMode() || this.motionLevel === 'subtle') return
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    this.pointerX = e.clientX / w
    this.pointerY = e.clientY / h
    this.pointerActive = 1.0
  }

  private readonly handleWindowResize = (): void => {
    if (this.destroyed) return
    this.dirtySize = true
    this.dirtyCard = true
    this.staticRendered = false
    if (!this.canRenderNow()) return
    this.flushPendingGeometry()
    this.scheduleCardMeasure()
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.destroyed) return
    this.docHidden = typeof document !== 'undefined' ? Boolean(document.hidden) : false
    this.syncLoopState()
  }

  private readonly handleContextLost = (e: Event): void => {
    e.preventDefault()
    if (this.destroyed) return
    this.contextLost = true
    this.stopLoop()
    this.reportStatus('context-lost')
  }

  private readonly handleContextRestored = (): void => {
    if (this.destroyed || !this.gl) return
    this.contextLost = false
    this.res = null
    if (!this.buildGlResources(this.gl)) {
      if (this.gl.isContextLost()) {
        this.contextLost = true
        this.reportStatus('context-lost')
      } else {
        this.reportStatus('unsupported')
      }
      return
    }
    this.dirtySize = true
    this.dirtyCard = true
    this.staticRendered = false
    this.syncLoopState()
  }

  private attachContextListeners(): void {
    if (this.contextListenersAttached) return
    this.contextListenersAttached = true
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost)
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestored)
  }

  private refreshLayoutObservers(): void {
    if (this.destroyed || typeof ResizeObserver !== 'function') return
    if (!this.resizeObserver) {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.destroyed) return
        this.dirtySize = true
        this.dirtyCard = true
        this.staticRendered = false
        if (!this.canRenderNow()) return
        this.scheduleCardMeasure()
      })
    }
    const desired = new Set<Element>()
    if (this.canvas.parentElement) desired.add(this.canvas.parentElement)
    if (typeof document !== 'undefined') {
      const mainSlot = document.querySelector('[data-apsis-slot="main"]')
      if (mainSlot) desired.add(mainSlot)
      try {
        const cardEl = document.querySelector(this.cardSelector)
        if (cardEl) desired.add(cardEl)
      } catch {
        // Ignore invalid custom cardSelector
      }
    }
    for (const prev of this.observedElements) {
      if (!desired.has(prev)) {
        this.resizeObserver.unobserve(prev)
        this.observedElements.delete(prev)
      }
    }
    for (const next of desired) {
      if (!this.observedElements.has(next)) {
        this.resizeObserver.observe(next)
        this.observedElements.add(next)
      }
    }
  }

  private attachRuntimeListeners(): void {
    if (this.listenersAttached) return
    this.listenersAttached = true
    if (typeof window !== 'undefined') {
      window.addEventListener('pointermove', this.handlePointerMove, { passive: true })
      window.addEventListener('resize', this.handleWindowResize, { passive: true })
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
    this.refreshLayoutObservers()
  }

  private detachListeners(): void {
    if (this.listenersAttached) {
      this.listenersAttached = false
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointermove', this.handlePointerMove)
        window.removeEventListener('resize', this.handleWindowResize)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.handleVisibilityChange)
      }
    }
    if (this.contextListenersAttached) {
      this.contextListenersAttached = false
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLost)
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored)
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
      this.observedElements.clear()
    }
    this.cancelCardMeasure()
  }

  private cancelCardMeasure(): void {
    if (this.cardMeasureRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.cardMeasureRaf)
      this.cardMeasureRaf = null
    }
  }

  private isStaticMode(): boolean {
    return this.prefersReducedMotion || this.motionLevel === 'off'
  }

  private scheduleCardMeasure(): void {
    if (!this.canRenderNow() || typeof requestAnimationFrame !== 'function') return
    if (this.cardMeasureRaf !== null) return
    this.cardMeasureRaf = requestAnimationFrame(() => {
      this.cardMeasureRaf = null
      if (!this.canRenderNow()) return
      this.flushPendingGeometry()
      if (this.isStaticMode() && !this.staticRendered) {
        this.renderStaticFrameNow()
      }
    })
  }

  private flushPendingGeometry(): void {
    if (!this.canRenderNow()) return
    if (this.dirtySize) {
      this.dirtySize = false
      this.resize()
    }
    if (this.dirtyCard) {
      this.dirtyCard = false
      this.refreshLayoutObservers()
      this.measureCardRect()
    }
  }

  private measureCardRect(): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    let shell: Element | null = null
    try {
      shell = document.querySelector(this.cardSelector)
    } catch {
      shell = null
    }
    if (!shell) {
      this.cardRectNorm[0] = 0
      this.cardRectNorm[1] = 0
      this.cardRectNorm[2] = 0
      this.cardRectNorm[3] = 0
      return
    }
    const rect = shell.getBoundingClientRect()
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    if (rect.width <= 0 || rect.height <= 0) {
      this.cardRectNorm[0] = 0
      this.cardRectNorm[1] = 0
      this.cardRectNorm[2] = 0
      this.cardRectNorm[3] = 0
      return
    }
    this.cardRectNorm[0] = rect.left / w
    this.cardRectNorm[1] = rect.top / h
    this.cardRectNorm[2] = rect.right / w
    this.cardRectNorm[3] = rect.bottom / h
  }

  private resize(): void {
    if (!this.canRenderNow() || !this.gl) return
    const host = this.canvas.parentElement
    const cssW = host?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1)
    const cssH = host?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 1)
    if (cssW <= 0 || cssH <= 0) return
    this.dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2)
    const nextW = Math.max(1, Math.floor(cssW * this.dpr))
    const nextH = Math.max(1, Math.floor(cssH * this.dpr))
    if (nextW !== this.viewW || nextH !== this.viewH) {
      this.viewW = nextW
      this.viewH = nextH
      this.canvas.width = nextW
      this.canvas.height = nextH
      this.gl.viewport(0, 0, nextW, nextH)
      this.staticRendered = false
    } else if (this.canvas.width !== nextW || this.canvas.height !== nextH) {
      this.canvas.width = nextW
      this.canvas.height = nextH
      this.gl.viewport(0, 0, nextW, nextH)
    }
  }

  private renderStaticFrameNow(): void {
    if (!this.canRenderNow()) return
    this.flushPendingGeometry()
    lerpPaletteInPlace(this.currentPalette, this.targetPalette, 1.0)
    this.renderSingleFrame(0, true)
    this.staticRendered = true
  }

  public setTheme(themeId: string): void {
    if (this.destroyed) return
    const next = resolvePageAmbientPalette(themeId)
    if (next === this.targetPalette) return
    this.targetPalette = next
    if (this.isStaticMode()) {
      this.staticRendered = false
      if (this.canRenderNow()) {
        this.renderStaticFrameNow()
      }
    }
  }

  public setActive(active: boolean): void {
    if (this.destroyed || this.active === active) return
    this.active = active
    if (active) {
      this.dirtySize = true
      this.dirtyCard = true
      this.staticRendered = false
    }
    this.syncLoopState()
  }

  public setMotion(motionLevel: MotionLevel, prefersReducedMotion: boolean): void {
    if (
      this.destroyed ||
      (this.motionLevel === motionLevel && this.prefersReducedMotion === prefersReducedMotion)
    ) {
      return
    }
    this.motionLevel = motionLevel
    this.prefersReducedMotion = prefersReducedMotion
    this.staticRendered = false
    this.syncLoopState()
  }

  private stopLoop(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.cancelCardMeasure()
  }

  private syncLoopState(): void {
    if (this.destroyed || this.contextLost || !this.gl || !this.res) {
      this.stopLoop()
      return
    }
    if (!this.active || this.docHidden) {
      this.stopLoop()
      this.reportStatus('hibernated')
      return
    }

    this.reportStatus('ready')
    this.flushPendingGeometry()

    if (this.isStaticMode()) {
      this.stopLoop()
      if (!this.staticRendered) {
        this.renderStaticFrameNow()
      }
      return
    }

    // Snap palette immediately on wake from hibernation and paint first fresh frame cleanly
    lerpPaletteInPlace(this.currentPalette, this.targetPalette, 1.0)
    this.renderSingleFrame(0, false)
    this.scheduleCardMeasure()

    if (this.rafId === null && typeof requestAnimationFrame === 'function') {
      this.lastDrawNow = performance.now()
      this.rafId = requestAnimationFrame(this.tick)
    }
  }

  private readonly tick = (now: number): void => {
    this.rafId = null
    if (!this.canRenderNow() || this.isStaticMode()) {
      return
    }

    const elapsedMs = this.lastDrawNow > 0 ? now - this.lastDrawNow : 16.67
    if (this.motionLevel === 'subtle' && this.lastDrawNow > 0 && elapsedMs < SUBTLE_FRAME_MIN_MS) {
      this.rafId = requestAnimationFrame(this.tick)
      return
    }

    // Compute real elapsed seconds since the previous DRAWN frame so subtle (~30fps) cadence
    // and theme transitions run at identical wall-clock speed on 60/120/144/240Hz monitors.
    const drawDt = Math.min(0.05, Math.max(0.0005, elapsedMs / 1000))
    this.lastDrawNow = now

    this.flushPendingGeometry()
    lerpPaletteInPlace(this.currentPalette, this.targetPalette, Math.min(1, drawDt * 4.5))
    const speedFactor = this.motionLevel === 'subtle' ? 0.45 : 1.0
    this.renderSingleFrame(drawDt * this.config.timeScale * speedFactor, false)

    this.rafId = requestAnimationFrame(this.tick)
  }

  private writeRibbonVert(
    idx: number,
    x: number,
    y: number,
    s: number,
    v: number,
    hw: number,
    alpha: number,
    r: number,
    g: number,
    b: number,
    pulse: number,
  ): void {
    const i2 = idx * 2
    const i4 = idx * 4
    this.ribbonPosArr[i2] = x
    this.ribbonPosArr[i2 + 1] = y
    this.ribbonParamArr[i4] = s
    this.ribbonParamArr[i4 + 1] = v
    this.ribbonParamArr[i4 + 2] = hw
    this.ribbonParamArr[i4 + 3] = alpha
    this.ribbonColArr[i4] = r
    this.ribbonColArr[i4 + 1] = g
    this.ribbonColArr[i4 + 2] = b
    this.ribbonColArr[i4 + 3] = pulse
  }

  private updateRibbons(t: number, simDt: number, W: number, H: number, parX: number, parY: number): number {
    const minDim = Math.min(W, H)
    const { accentRatio, chroma } = this.config
    let vIdx = 0
    let wakeIdx = 0
    this.activeGlintCount = 0

    for (let gi = 0; gi < AMBIENT_RIBBON_GROUPS.length; gi++) {
      const g = AMBIENT_RIBBON_GROUPS[gi]!
      const cycle = ((t / g.period) + g.phase) % 1.0
      const { wLine, wWave, wGeo } = evalRibbonPhaseWeights(cycle)
      const isClosedGeo = isClosedAmbientGeo(g.geoType)
      const { closeWeight, closeBlend } = computeClosureFactors(g.geoType, wGeo)

      // Integrate bounded angular velocity instead of `wGeo * t * 0.12` so long-running
      // sessions maintain identical gentle rotation speed after hours of uptime.
      if (simDt > 0) {
        const rotDir = gi % 2 === 0 ? 1 : -1
        this.ribbonGeoRot[gi] = (this.ribbonGeoRot[gi]! + wGeo * simDt * 0.12 * rotDir + TAU) % TAU
      }

      const driftPhase = t * (TAU / g.period) * 0.5 + g.phase * 6.28
      const cx = (g.anchorX + Math.sin(driftPhase) * g.driftX) * W + parX * g.parallax
      const cy = (g.anchorY + Math.cos(driftPhase * 0.82) * g.driftY) * H + parY * g.parallax

      const baseAngle = g.angle + 0.15 * Math.sin(t * 0.13 + gi * 1.4) + this.ribbonGeoRot[gi]!
      const totalArc = g.arcLen * minDim * (0.95 + 0.05 * Math.sin(t * 0.4 + gi))
      const ds = totalArc / SEGMENTS

      const squash = lerp(1.0, g.squashY, wGeo)
      const cosTilt = Math.cos(g.tilt)
      const sinTilt = Math.sin(g.tilt)

      const subCount = 1 + g.echoCount
      for (let ei = 0; ei < subCount; ei++) {
        const isMain = ei === 0
        const echoScale = 1.0 + ei * 0.075
        const echoAlpha = isMain ? g.alpha : g.alpha * (ei === 1 ? 0.3 : 0.15)
        const halfWidth = isMain ? g.widthPx : g.widthPx * (ei === 1 ? 0.58 : 0.42)
        const localT = t - ei * 0.65
        const stepLen = ds * echoScale

        let curX = 0
        let curY = 0
        let sumX = 0
        let sumY = 0
        this.ptsX[0] = 0
        this.ptsY[0] = 0

        for (let i = 1; i <= SEGMENTS; i++) {
          const sMid = (i - 0.5) / SEGMENTS
          const uMid = sMid * 2.0 - 1.0
          const thLine = 0.05 * Math.sin(uMid * Math.PI * 0.8 + localT * 0.35)
          const thWave =
            0.72 * Math.cos(uMid * Math.PI * 1.65 - localT * 0.82 + gi) +
            0.24 * Math.cos(uMid * Math.PI * 3.1 + localT * 0.55 + ei * 0.35)
          const thGeo = evalGeoTangentAngle(g.geoType, sMid)
          const theta = baseAngle + thLine * wLine + thWave * wWave + thGeo * wGeo
          curX += Math.cos(theta) * stepLen
          curY += Math.sin(theta) * stepLen
          this.ptsX[i] = curX
          this.ptsY[i] = curY
          sumX += curX
          sumY += curY
        }

        if (closeWeight > 0) {
          const errX = this.ptsX[SEGMENTS]! - this.ptsX[0]!
          const errY = this.ptsY[SEGMENTS]! - this.ptsY[0]!
          sumX = 0
          sumY = 0
          for (let i = 0; i <= SEGMENTS; i++) {
            const s = i / SEGMENTS
            this.ptsX[i] = this.ptsX[i]! - errX * s * closeWeight
            this.ptsY[i] = this.ptsY[i]! - errY * s * closeWeight
            sumX += this.ptsX[i]!
            sumY += this.ptsY[i]!
          }
        }

        const meanX = sumX / (SEGMENTS + 1)
        const meanY = sumY / (SEGMENTS + 1)
        const echoOffY = ei * 7.5 * (1.0 - wGeo)
        for (let i = 0; i <= SEGMENTS; i++) {
          const rx = this.ptsX[i]! - meanX
          const ry = (this.ptsY[i]! - meanY) * squash
          const tx = rx * cosTilt - ry * sinTilt
          const ty = rx * sinTilt + ry * cosTilt
          this.ptsX[i] = cx + tx
          this.ptsY[i] = cy + ty + echoOffY
        }

        if (isMain) {
          for (let k = 0; k < WAKE_PER_GROUP; k++) {
            const idx = Math.min(SEGMENTS - 1, Math.floor(((k + 0.5) / WAKE_PER_GROUP) * SEGMENTS))
            const tx = this.ptsX[idx + 1]! - this.ptsX[idx]!
            const ty = this.ptsY[idx + 1]! - this.ptsY[idx]!
            const len = Math.hypot(tx, ty) || 1
            this.wakeX[wakeIdx] = this.ptsX[idx]!
            this.wakeY[wakeIdx] = this.ptsY[idx]!
            this.wakeTx[wakeIdx] = tx / len
            this.wakeTy[wakeIdx] = ty / len
            const cs = k / WAKE_PER_GROUP
            const colPos =
              cs < 0.5
                ? lerp(g.colorStart, g.colorMid, cs * 2)
                : lerp(g.colorMid, g.colorEnd, (cs - 0.5) * 2)
            const wakeCW = g.colorRole === 'accent' ? 0.92 : 0.28
            sampleAmbientColor(this.currentPalette, colPos, wakeCW, chroma, this.tmpCol, 0)
            this.wakeColR[wakeIdx] = this.tmpCol[0]
            this.wakeColG[wakeIdx] = this.tmpCol[1]
            this.wakeColB[wakeIdx] = this.tmpCol[2]
            wakeIdx++
          }

          if (wGeo > 0.35 && (g.geoType === 'hex' || g.geoType === 'diamond' || g.geoType === 'triangle')) {
            const n = g.geoType === 'hex' ? 6 : g.geoType === 'diamond' ? 4 : 3
            const gStr = smootherstep(0.35, 0.9, wGeo)
            for (let k = 0; k < n && this.activeGlintCount < MAX_GLINTS; k++) {
              const sVert = (k + 0.5) / n
              const si = Math.round(sVert * SEGMENTS)
              this.glintX[this.activeGlintCount] = this.ptsX[si]!
              this.glintY[this.activeGlintCount] = this.ptsY[si]!
              this.glintAlpha[this.activeGlintCount] =
                gStr * (0.42 + 0.22 * Math.sin(t * 1.9 + k * 1.6 + gi))
              this.glintSize[this.activeGlintCount] = 10 + 6 * gStr
              const colPos =
                sVert < 0.5
                  ? lerp(g.colorStart, g.colorMid, sVert * 2)
                  : lerp(g.colorMid, g.colorEnd, (sVert - 0.5) * 2)
              const glintCW = g.colorRole === 'accent' ? 0.85 : 0.38
              sampleAmbientColor(
                this.currentPalette,
                colPos,
                glintCW,
                chroma,
                this.glintCol,
                this.activeGlintCount * 3,
              )
              this.activeGlintCount++
            }
          }
        }

        const pulsePos1 = (t * 0.14 + g.phase + ei * 0.14) % 1.0
        const pulsePos2 = (t * 0.09 + g.phase + 0.53) % 1.0

        for (let i = 0; i <= SEGMENTS; i++) {
          const s = i / SEGMENTS
          let tx: number
          let ty: number
          if (closeBlend > 0.95 && (i === 0 || i === SEGMENTS)) {
            tx = this.ptsX[1]! - this.ptsX[SEGMENTS - 1]!
            ty = this.ptsY[1]! - this.ptsY[SEGMENTS - 1]!
          } else {
            const iPrev = Math.max(0, i - 1)
            const iNext = Math.min(SEGMENTS, i + 1)
            tx = this.ptsX[iNext]! - this.ptsX[iPrev]!
            ty = this.ptsY[iNext]! - this.ptsY[iPrev]!
          }
          const len = Math.hypot(tx, ty) || 1
          tx /= len
          ty /= len
          const nx = -ty
          const ny = tx

          const endFade = Math.pow(Math.sin(s * Math.PI), 0.52)
          const taper = lerp(endFade, 1.0, closeBlend)

          let d1 = Math.abs(s - pulsePos1)
          if (isClosedGeo && closeBlend > 0.5) d1 = Math.min(d1, 1.0 - d1)
          let d2 = Math.abs(s - pulsePos2)
          if (isClosedGeo && closeBlend > 0.5) d2 = Math.min(d2, 1.0 - d2)
          const pulse = Math.exp(-d1 * d1 * 64.0) + 0.52 * Math.exp(-d2 * d2 * 48.0)

          const colorPhase =
            isClosedGeo && closeBlend > 0.3 ? 0.5 - 0.5 * Math.cos(s * TAU) : s
          const colorShift = Math.sin(t * 0.1 + gi) * 0.22
          const colPos =
            (colorPhase < 0.5
              ? lerp(g.colorStart, g.colorMid, colorPhase * 2.0)
              : lerp(g.colorMid, g.colorEnd, (colorPhase - 0.5) * 2.0)) + colorShift

          let ribbonColorWeight: number
          if (!isMain) {
            ribbonColorWeight = 0.12 + pulse * 0.25
          } else if (g.colorRole === 'accent') {
            const arcSpot = 0.5 + 0.5 * Math.sin(s * TAU - t * 0.22 + gi)
            const accentBoost = Math.min(1.0, accentRatio * 2.1)
            ribbonColorWeight = Math.min(1.0, (0.28 + 0.72 * arcSpot) * accentBoost + pulse * 0.45)
          } else {
            const baseTint = Math.max(0.06, (accentRatio - 0.25) * 0.45)
            ribbonColorWeight = Math.min(0.95, baseTint + pulse * 0.68)
          }
          sampleAmbientColor(this.currentPalette, colPos, ribbonColorWeight, chroma, this.tmpCol, 0)

          const hw = halfWidth * (0.72 + 0.28 * taper + pulse * 0.18)
          const segAlpha = echoAlpha * taper
          const px = this.ptsX[i]!
          const py = this.ptsY[i]!
          const xTop = px + nx * hw
          const yTop = py + ny * hw
          const xBot = px - nx * hw
          const yBot = py - ny * hw

          if (i === 0) {
            this.writeRibbonVert(vIdx++, xTop, yTop, s, 1, hw, 0, this.tmpCol[0], this.tmpCol[1], this.tmpCol[2], 0)
          }
          this.writeRibbonVert(vIdx++, xTop, yTop, s, 1, hw, segAlpha, this.tmpCol[0], this.tmpCol[1], this.tmpCol[2], pulse)
          this.writeRibbonVert(vIdx++, xBot, yBot, s, -1, hw, segAlpha, this.tmpCol[0], this.tmpCol[1], this.tmpCol[2], pulse)
          if (i === SEGMENTS) {
            this.writeRibbonVert(vIdx++, xBot, yBot, s, -1, hw, 0, this.tmpCol[0], this.tmpCol[1], this.tmpCol[2], 0)
          }
        }
      }
    }

    return vIdx
  }

  private updateParticles(
    t: number,
    dt: number,
    W: number,
    H: number,
    parX: number,
    parY: number,
  ): number {
    const { accentRatio, chroma, particleGain } = this.config
    const wakeRadiusSq = (Math.min(W, H) * 0.09) ** 2
    const invWakeR2 = 1.0 / wakeRadiusSq
    const ptrPxX = this.smoothPointerX * W
    const ptrPxY = this.smoothPointerY * H
    const ptrRadiusSq = 185 * 185
    const card = this.cardRectNorm
    const hasCard = card[2]! > card[0]!

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const p = this.particles[i]!
      curlFlow(p.x, p.y, t, this.tmpFlow)

      const blend = dt > 0 ? Math.min(1, dt * 2.4) : 1
      p.vx = lerp(p.vx, this.tmpFlow[0] * p.speedMul, blend)
      p.vy = lerp(p.vy, this.tmpFlow[1] * p.speedMul, blend)

      const pPar = p.tier === 0 ? 10 : p.tier === 1 ? 24 : 42
      let px = p.x * W + parX * pPar
      let py = p.y * H + parY * pPar

      let bestWake = 0
      let wTx = 0
      let wTy = 0
      let wr = 0
      let wg = 0
      let wb = 0
      for (let wi = 0; wi < WAKE_COUNT; wi++) {
        const dx = px - this.wakeX[wi]!
        const dy = py - this.wakeY[wi]!
        const d2 = dx * dx + dy * dy
        if (d2 < wakeRadiusSq) {
          const inf = 1.0 - d2 * invWakeR2
          const inf2 = inf * inf
          if (inf2 > bestWake) {
            bestWake = inf2
            wTx = this.wakeTx[wi]!
            wTy = this.wakeTy[wi]!
            wr = this.wakeColR[wi]!
            wg = this.wakeColG[wi]!
            wb = this.wakeColB[wi]!
          }
        }
      }

      if (bestWake > 0.01) {
        if (dt > 0) {
          p.vx += (wTx / W) * bestWake * 0.0022 * dt * 60
          p.vy += (wTy / H) * bestWake * 0.0022 * dt * 60
        }
        p.wakeGlow = lerp(p.wakeGlow, bestWake, dt > 0 ? Math.min(1, dt * 6.0) : 1)
        p.wakeR = wr
        p.wakeG = wg
        p.wakeB = wb
      } else if (dt > 0) {
        p.wakeGlow = Math.max(0, p.wakeGlow - dt * 1.15)
      }

      if (dt > 0 && this.pointerActive > 0.02) {
        const ptrInCard =
          hasCard &&
          this.smoothPointerX > card[0]! &&
          this.smoothPointerX < card[2]! &&
          this.smoothPointerY > card[1]! &&
          this.smoothPointerY < card[3]!
        if (!ptrInCard) {
          const dx = px - ptrPxX
          const dy = py - ptrPxY
          const d2 = dx * dx + dy * dy
          if (d2 < ptrRadiusSq && d2 > 4) {
            const dist = Math.sqrt(d2)
            const f = (1.0 - dist / 185) * this.pointerActive
            p.vx += (dx / dist / W) * f * 0.015
            p.vy += (dy / dist / H) * f * 0.015
          }
        }
      }

      if (dt > 0) {
        p.x += p.vx * dt
        p.y += p.vy * dt
        if (p.x < -0.04) p.x += 1.08
        if (p.x > 1.04) p.x -= 1.08
        if (p.y < -0.04) p.y += 1.08
        if (p.y > 1.04) p.y -= 1.08
        px = p.x * W + parX * pPar
        py = p.y * H + parY * pPar
      }

      let cardFade = 1.0
      if (hasCard) {
        const ux = px / W
        const uy = py / H
        if (ux > card[0]! && ux < card[2]! && uy > card[1]! && uy < card[3]!) {
          cardFade = p.tier === 0 ? 0.35 : 0.16
        }
      }

      const twinkle = 0.58 + 0.42 * Math.sin(t * p.twinkleFreq + p.twinklePhase)
      const alpha = (p.baseAlpha * twinkle + p.wakeGlow * 0.46) * cardFade * particleGain
      const size = p.size * (1.0 + p.wakeGlow * 0.42)

      const spdPx = Math.hypot(p.vx * W, p.vy * H)
      const dirX = spdPx > 0.01 ? (p.vx * W) / spdPx : 1
      const dirY = spdPx > 0.01 ? (p.vy * H) / spdPx : 0
      const stretch = p.isWisp
        ? 1.9 + Math.min(1.4, spdPx * 0.022)
        : 1.0 + Math.min(0.5, p.wakeGlow * 0.5)

      const pColorWeight = p.accentRank < accentRatio ? 0.96 : 0.08
      sampleAmbientColor(this.currentPalette, p.colorSlot + t * 0.025, pColorWeight, chroma, this.tmpCol, 0)
      const cr = lerp(this.tmpCol[0], p.wakeR || this.tmpCol[0], p.wakeGlow * 0.72)
      const cg = lerp(this.tmpCol[1], p.wakeG || this.tmpCol[1], p.wakeGlow * 0.72)
      const cb = lerp(this.tmpCol[2], p.wakeB || this.tmpCol[2], p.wakeGlow * 0.72)

      const i4 = i * 4
      const i3 = i * 3
      this.pPosArr[i4] = px
      this.pPosArr[i4 + 1] = py
      this.pPosArr[i4 + 2] = size
      this.pPosArr[i4 + 3] = alpha

      this.pVelArr[i4] = dirX
      this.pVelArr[i4 + 1] = dirY
      this.pVelArr[i4 + 2] = stretch
      this.pVelArr[i4 + 3] = p.isWisp ? 2.0 : 0.0

      this.pColArr[i3] = cr
      this.pColArr[i3 + 1] = cg
      this.pColArr[i3 + 2] = cb
    }

    for (let g = 0; g < this.activeGlintCount; g++) {
      const idx = PARTICLE_COUNT + g
      const i4 = idx * 4
      const i3 = idx * 3
      let cardFade = 1.0
      if (hasCard) {
        const ux = this.glintX[g]! / W
        const uy = this.glintY[g]! / H
        if (ux > card[0]! && ux < card[2]! && uy > card[1]! && uy < card[3]!) {
          cardFade = 0.1
        }
      }
      this.pPosArr[i4] = this.glintX[g]!
      this.pPosArr[i4 + 1] = this.glintY[g]!
      this.pPosArr[i4 + 2] = this.glintSize[g]!
      this.pPosArr[i4 + 3] = this.glintAlpha[g]! * cardFade * particleGain

      this.pVelArr[i4] = 1
      this.pVelArr[i4 + 1] = 0
      this.pVelArr[i4 + 2] = 1.0
      this.pVelArr[i4 + 3] = 1.0

      this.pColArr[i3] = this.glintCol[g * 3]!
      this.pColArr[i3 + 1] = this.glintCol[g * 3 + 1]!
      this.pColArr[i3 + 2] = this.glintCol[g * 3 + 2]!
    }

    return PARTICLE_COUNT + this.activeGlintCount
  }

  private renderSingleFrame(simDt: number, isStatic: boolean): void {
    const gl = this.gl
    const res = this.res
    if (!gl || !res || this.contextLost) return

    this.simTime += simDt
    const t = this.simTime
    const W = this.viewW
    const H = this.viewH

    if (isStatic || this.motionLevel === 'subtle') {
      this.smoothPointerX = 0.5
      this.smoothPointerY = 0.5
      this.pointerActive = 0
    } else {
      const pSmooth = Math.min(1, (simDt / Math.max(0.01, this.config.timeScale)) * 4.2)
      this.smoothPointerX = lerp(this.smoothPointerX, this.pointerX, pSmooth)
      this.smoothPointerY = lerp(this.smoothPointerY, this.pointerY, pSmooth)
      this.pointerActive = Math.max(0, this.pointerActive - simDt * 0.85)
    }

    const parX = (this.smoothPointerX - 0.5) * this.dpr
    const parY = (this.smoothPointerY - 0.5) * this.dpr

    // Pass 1: Pure theme base gradient + gentle vignette + anti-banding dither (NO aurora mesh)
    gl.disable(gl.BLEND)
    gl.useProgram(res.baseProg)
    gl.bindVertexArray(res.baseVao)
    gl.uniform1f(res.uBaseTime, t)
    gl.uniform3fv(res.uBaseTop, this.currentPalette.baseTop)
    gl.uniform3fv(res.uBaseMid, this.currentPalette.baseMid)
    gl.uniform3fv(res.uBaseBottom, this.currentPalette.baseBottom)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    // Premultiplied Screen blend: crisp luminous overlaps without harsh white blowout
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    // Pass 2: Three-depth optical bokeh (74% muted Apsis silver + 26% crisp jewel accents)
    const minDim = Math.min(W, H)
    const { accentRatio, chroma, bokehGain, ribbonGain } = this.config
    for (let i = 0; i < BOKEH_COUNT; i++) {
      const b = this.bokehMeta[i]!
      if (simDt > 0) {
        b.nx += b.vx * simDt
        b.ny += b.vy * simDt
        if (b.nx < -0.16) b.nx += 1.32
        if (b.nx > 1.16) b.nx -= 1.32
        if (b.ny < -0.18) b.ny += 1.36
        if (b.ny > 1.18) b.ny -= 1.36
      }
      const swayX = Math.sin(t * b.swayFreq + b.phase) * b.swayAmpX
      const swayY = Math.cos(t * b.swayFreq * 0.8 + b.phase) * b.swayAmpY
      const x = (b.nx + swayX) * W + parX * b.parallax
      const y = (b.ny + swayY) * H + parY * b.parallax
      const pulse = 0.7 + 0.3 * Math.sin(t * b.pulseFreq + b.pulsePhase)
      const rad = b.radiusFactor * minDim * (0.93 + 0.09 * pulse)

      const isAccent = b.accentRank < accentRatio
      const alpha = b.baseAlpha * pulse * bokehGain * (isAccent ? 1.16 : 0.78)
      const cwMain = isAccent ? 0.96 : 0.14
      const cwAlt = isAccent ? 0.72 : 0.08

      sampleAmbientColor(this.currentPalette, b.colorSlot + t * 0.025, cwMain, chroma, this.tmpCol, 0)
      const o = i * 4
      this.bokehPosData[o] = x
      this.bokehPosData[o + 1] = y
      this.bokehPosData[o + 2] = rad
      this.bokehPosData[o + 3] = alpha

      this.bokehColData[o] = this.tmpCol[0]
      this.bokehColData[o + 1] = this.tmpCol[1]
      this.bokehColData[o + 2] = this.tmpCol[2]
      this.bokehColData[o + 3] = b.crisp

      sampleAmbientColor(
        this.currentPalette,
        b.colorSlot + b.colorAltDelta + t * 0.025,
        cwAlt,
        chroma,
        this.bokehAltData,
        i * 3,
      )
    }

    gl.useProgram(res.bokehProg)
    gl.uniform2f(res.uBokehRes, W, H)
    gl.bindVertexArray(res.bokehVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, res.bokehPosVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.bokehPosData)
    gl.bindBuffer(gl.ARRAY_BUFFER, res.bokehColVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.bokehColData)
    gl.bindBuffer(gl.ARRAY_BUFFER, res.bokehAltVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.bokehAltData)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, BOKEH_COUNT)

    // Pass 3: Frenet constant-arc-length morphing geometry ribbons
    const ribbonVertCount = this.updateRibbons(t, simDt, W, H, parX, parY)
    gl.useProgram(res.ribbonProg)
    gl.uniform2f(res.uRibbonRes, W, H)
    gl.uniform4fv(res.uRibbonCard, this.cardRectNorm)
    gl.uniform1f(res.uRibbonGain, ribbonGain)
    gl.bindVertexArray(res.ribbonVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, res.ribbonPosVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.ribbonPosArr.subarray(0, ribbonVertCount * 2))
    gl.bindBuffer(gl.ARRAY_BUFFER, res.ribbonParamVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.ribbonParamArr.subarray(0, ribbonVertCount * 4))
    gl.bindBuffer(gl.ARRAY_BUFFER, res.ribbonColVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.ribbonColArr.subarray(0, ribbonVertCount * 4))
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, ribbonVertCount)

    // Pass 4: Curl-noise luminous particles + wake + geometric vertex glints
    const particleCount = this.updateParticles(t, simDt, W, H, parX, parY)
    gl.useProgram(res.particleProg)
    gl.uniform2f(res.uParticleRes, W, H)
    gl.bindVertexArray(res.particleVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, res.pPosVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.pPosArr.subarray(0, particleCount * 4))
    gl.bindBuffer(gl.ARRAY_BUFFER, res.pVelVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.pVelArr.subarray(0, particleCount * 4))
    gl.bindBuffer(gl.ARRAY_BUFFER, res.pColVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.pColArr.subarray(0, particleCount * 3))
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, particleCount)

    gl.bindVertexArray(null)
  }

  public destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.stopLoop()
    // Always detach listeners BEFORE releasing GL resources or triggering loseContext()
    this.detachListeners()
    this.disposeGlResources()
    const gl = this.gl
    this.gl = null
    if (gl) {
      try {
        if (!gl.isContextLost()) {
          gl.getExtension('WEBGL_lose_context')?.loseContext()
        }
      } catch {
        // Ignore loseContext failures in headless/mock WebGL environments
      }
    }
  }
}
