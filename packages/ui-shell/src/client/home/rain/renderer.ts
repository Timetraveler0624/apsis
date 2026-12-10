/*
 * WebGL2 multi-FBO rain-on-glass renderer (v7 optics + unified A/B/C BackdropProvider).
 * Zero external textures/CDNs, zero shared module-level GL state.
 * Fixes pendingQueries cleanup leak in destroy() and cleanly unbinds all GL slots.
 */
import {
  createFboTarget,
  createProgram,
  destroyFboTarget,
  getMaxTextureSize,
  UnifiedBackdropProvider,
  type FboTarget,
} from './backdrop.js'
import {
  FS_COMPOSITE,
  FS_COPY,
  FS_DROP,
  FS_MICRO_FADE,
  FS_STAMP,
  FS_TRAIL_DECAY,
  VS_DROP,
  VS_FULLSCREEN,
  VS_STAMP,
} from './shaders.js'
import type { RainSimulation } from './simulation.js'
import { DEFAULT_THEME_BACKDROP_TOKENS } from './tokens.js'
import type {
  BackdropEnvironmentState,
  RainQualityTier,
  RainRenderToggles,
  RainSimParams,
  ThemeBackdropTokens,
} from './types.js'

interface DisjointTimerQueryExt {
  readonly TIME_ELAPSED_EXT: number
  readonly GPU_DISJOINT_EXT: number
}

function queryUniforms<T extends readonly string[]>(
  gl: WebGL2RenderingContext,
  prog: WebGLProgram,
  names: T,
): Record<T[number], WebGLUniformLocation | null> {
  const out = {} as Record<T[number], WebGLUniformLocation | null>
  for (const name of names) {
    out[name as T[number]] = gl.getUniformLocation(prog, name)
  }
  return out
}

export interface RainRendererOptions {
  readonly tokens?: ThemeBackdropTokens
  readonly onAsyncBackdropReady?: () => void
}

export class RainRenderer {
  readonly canvas: HTMLCanvasElement
  readonly gl: WebGL2RenderingContext
  readonly rendererName: string
  readonly isSoftware: boolean
  readonly isIntegrated: boolean
  readonly useFloatWater: boolean
  readonly backdrop: UnifiedBackdropProvider

  private readonly timerExt: DisjointTimerQueryExt | null
  private readonly pendingQueries: WebGLQuery[] = []
  lastGpuMs = 0
  private latestResolvedGpuMs: number | null = null

  tokens: ThemeBackdropTokens
  cssWidth = 1
  cssHeight = 1
  width = 1
  height = 1
  waterWidth = 1
  waterHeight = 1
  qualityTier: RainQualityTier = 'high'

  private emptyVao: WebGLVertexArrayObject | null = null
  private quadVbo: WebGLBuffer | null = null
  private dropInstVbo: WebGLBuffer | null = null
  private dropVao: WebGLVertexArrayObject | null = null
  private stampInstVbo: WebGLBuffer | null = null
  private stampVao: WebGLVertexArrayObject | null = null

  private progDrop: WebGLProgram | null = null
  private progStamp: WebGLProgram | null = null
  private progCopy: WebGLProgram | null = null
  private progTrailDecay: WebGLProgram | null = null
  private progMicroFade: WebGLProgram | null = null
  private progComposite: WebGLProgram | null = null

  private uDrop!: Record<string, WebGLUniformLocation | null>
  private uStamp!: Record<string, WebGLUniformLocation | null>
  private uCopy!: Record<string, WebGLUniformLocation | null>
  private uTrailDecay!: Record<string, WebGLUniformLocation | null>
  private uMicroFade!: Record<string, WebGLUniformLocation | null>
  private uComposite!: Record<string, WebGLUniformLocation | null>

  private dropletsTarget: FboTarget | null = null
  private waterTarget: FboTarget | null = null
  private trailA: FboTarget | null = null
  private trailB: FboTarget | null = null
  private trailFlip = 0
  private trailDecayAccum = 0
  private microEvapAccum = 0
  private destroyed = false

  constructor(canvas: HTMLCanvasElement, options?: RainRendererOptions) {
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    })
    if (!gl) {
      throw new Error('WebGL2 is not available in this browser')
    }
    this.gl = gl

    const dbgExt = gl.getExtension('WEBGL_debug_renderer_info')
    const unmasked = dbgExt
      ? String(gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) || '')
      : ''
    const fallbackName = String(gl.getParameter(gl.RENDERER) || '')
    const fullInfo = `${unmasked} ${fallbackName}`
    this.rendererName = unmasked || fallbackName || 'Unknown GPU'
    this.isSoftware =
      /swiftshader|llvmpipe|softpipe|software|mesa offscreen|microsoft basic render|warp/i.test(
        fullInfo,
      )
    const looksDiscrete =
      /nvidia|geforce|rtx|gtx|quadro|rx\s*[4-9]\d{3}|radeon pro|arc\s*[ab]\d|apple m[1-9]\s*(pro|max|ultra)/i.test(
        fullInfo,
      )
    this.isIntegrated =
      !this.isSoftware &&
      !looksDiscrete &&
      /intel|uhd|iris|radeon\(tm\) graphics|vega\s*\d|mali|adreno|apple gpu|apple m\d/i.test(
        fullInfo,
      )

    let floatOk = false
    const floatExt =
      gl.getExtension('EXT_color_buffer_float') ||
      gl.getExtension('EXT_color_buffer_half_float')
    if (floatExt) {
      const probe = createFboTarget(
        gl,
        4,
        4,
        gl.RGBA16F,
        gl.RGBA,
        gl.HALF_FLOAT,
      )
      floatOk = probe.complete
      destroyFboTarget(gl, probe)
    }
    this.useFloatWater = floatOk

    this.timerExt = gl.getExtension(
      'EXT_disjoint_timer_query_webgl2',
    ) as DisjointTimerQueryExt | null

    this.tokens = options?.tokens ?? DEFAULT_THEME_BACKDROP_TOKENS

    try {
      this.initPrograms()
      this.initGeometry()

      this.backdrop = new UnifiedBackdropProvider(
        gl,
        this.emptyVao!,
        this.quadVbo!,
        {
          tokens: this.tokens,
          onAsyncSourceReady: options?.onAsyncBackdropReady,
        },
      )
    } catch (err) {
      this.destroy()
      throw err
    }
  }

  private initPrograms(): void {
    const gl = this.gl
    this.progDrop = createProgram(gl, VS_DROP, FS_DROP)
    this.progStamp = createProgram(gl, VS_STAMP, FS_STAMP)
    this.progCopy = createProgram(gl, VS_FULLSCREEN, FS_COPY)
    this.progTrailDecay = createProgram(gl, VS_FULLSCREEN, FS_TRAIL_DECAY)
    this.progMicroFade = createProgram(gl, VS_FULLSCREEN, FS_MICRO_FADE)
    this.progComposite = createProgram(gl, VS_FULLSCREEN, FS_COMPOSITE)

    this.uDrop = queryUniforms(gl, this.progDrop, [
      'u_resolution',
      'u_isFloat',
    ] as const)
    this.uStamp = queryUniforms(gl, this.progStamp, [
      'u_resolution',
      'u_mode',
    ] as const)
    this.uCopy = queryUniforms(gl, this.progCopy, ['u_tex'] as const)
    this.uTrailDecay = queryUniforms(gl, this.progTrailDecay, [
      'u_prev',
      'u_decay',
    ] as const)
    this.uMicroFade = queryUniforms(gl, this.progMicroFade, [
      'u_fade',
      'u_isFloat',
    ] as const)
    this.uComposite = queryUniforms(gl, this.progComposite, [
      'u_texBgFoggy',
      'u_texBgWiped',
      'u_texBgRefract',
      'u_waterMap',
      'u_trailMask',
      'u_cssRes',
      'u_waterTexel',
      'u_time',
      'u_isFloat',
      'u_refractStrength',
      'u_dropDepth',
      'u_metaballBridge',
      'u_grainAmt',
      'u_parallaxOn',
      'u_parallax',
      'u_streaksOn',
      'u_streakDensity',
      'u_dispersionOn',
      'u_dayMix',
      'u_clearMix',
      'u_rainEnabled',
      'u_glassClarity',
      'u_baseTop',
      'u_bokeh1',
      'u_warmColor',
    ] as const)
  }

  private initGeometry(): void {
    const gl = this.gl
    this.emptyVao = gl.createVertexArray()

    this.quadVbo = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    )

    // Drop instanced VAO: stride 48 bytes = 12 floats (3 x vec4), room for 2400 instances
    this.dropInstVbo = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dropInstVbo)
    gl.bufferData(gl.ARRAY_BUFFER, 2400 * 12 * 4, gl.DYNAMIC_DRAW)

    this.dropVao = gl.createVertexArray()
    gl.bindVertexArray(this.dropVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dropInstVbo)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 48, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 48, 16)
    gl.vertexAttribDivisor(2, 1)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 48, 32)
    gl.vertexAttribDivisor(3, 1)

    // Stamp instanced VAO: stride 16 bytes = 4 floats
    this.stampInstVbo = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.stampInstVbo)
    gl.bufferData(gl.ARRAY_BUFFER, 2400 * 4 * 4, gl.DYNAMIC_DRAW)

    this.stampVao = gl.createVertexArray()
    gl.bindVertexArray(this.stampVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.stampInstVbo)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 16, 0)
    gl.vertexAttribDivisor(1, 1)

    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  setTokens(tokens: ThemeBackdropTokens, boostOn = true): void {
    this.tokens = tokens
    this.backdrop.setTokens(tokens, boostOn)
  }

  resize(
    cssWidth: number,
    cssHeight: number,
    dpr: number,
    qualityTier: RainQualityTier = this.qualityTier,
  ): void {
    if (this.destroyed) return
    const gl = this.gl
    const maxTex = getMaxTextureSize(gl)
    const cw = Math.max(2, Math.round(cssWidth))
    const ch = Math.max(2, Math.round(cssHeight))

    const clampPair = (w: number, h: number): readonly [number, number] => {
      const rw = Math.max(2, Math.round(w))
      const rh = Math.max(2, Math.round(h))
      if (rw <= maxTex && rh <= maxTex) return [rw, rh]
      const scale = Math.min(maxTex / rw, maxTex / rh)
      return [
        Math.max(2, Math.min(maxTex, Math.floor(rw * scale))),
        Math.max(2, Math.min(maxTex, Math.floor(rh * scale))),
      ]
    }

    const cssPixels = cw * ch
    let canvasScale: number
    if (qualityTier === 'low') {
      canvasScale = 0.75
    } else {
      const dprCap = cssPixels >= 3.0e6 ? 1.0 : 1.2
      canvasScale = Math.min(dpr || 1, dprCap)
    }

    const [pw, ph] = clampPair(cw * canvasScale, ch * canvasScale)
    const aspect = cw / ch
    const isLow = qualityTier === 'low'
    const waterScale = isLow ? 0.35 : 0.75
    const trailScale = isLow ? 0.3 : 0.45
    const wipedH = isLow
      ? Math.max(270, Math.min(ph, 540))
      : Math.max(360, Math.min(ph, 2160))
    const [wipedW, clampedWipedH] = clampPair(
      Math.max(64, Math.round(wipedH * aspect)),
      wipedH,
    )
    const bgH = isLow ? 270 : 360
    const bgW = Math.max(64, Math.round(bgH * aspect))
    const refH = isLow ? 180 : 270
    const refW = Math.max(64, Math.round(refH * aspect))
    const [waterW, waterH] = clampPair(
      Math.max(64, Math.min(cw, Math.round(cw * waterScale))),
      Math.max(64, Math.min(ch, Math.round(ch * waterScale))),
    )
    const [trailW, trailH] = clampPair(
      Math.max(64, Math.min(cw, Math.round(cw * trailScale))),
      Math.max(64, Math.min(ch, Math.round(ch * trailScale))),
    )

    const wInt = this.useFloatWater ? gl.RGBA16F : gl.RGBA8
    const wType = this.useFloatWater ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE

    // Allocate and validate ALL new water & trail FBOs atomically before touching old targets.
    const created: FboTarget[] = []
    let nextDroplets: FboTarget
    let nextWater: FboTarget
    let nextTrailA: FboTarget
    let nextTrailB: FboTarget
    try {
      const alloc = (
        w: number,
        h: number,
        internalFormat: number,
        format: number,
        type: number,
        label: string,
      ): FboTarget => {
        const target = createFboTarget(gl, w, h, internalFormat, format, type)
        created.push(target)
        if (!target.complete) {
          throw new Error(`WebGL2 ${label} framebuffer incomplete (${w}x${h})`)
        }
        return target
      }

      nextDroplets = alloc(waterW, waterH, wInt, gl.RGBA, wType, 'droplets')
      nextWater = alloc(waterW, waterH, wInt, gl.RGBA, wType, 'water')
      nextTrailA = alloc(
        trailW,
        trailH,
        gl.R8,
        gl.RED,
        gl.UNSIGNED_BYTE,
        'trailA',
      )
      nextTrailB = alloc(
        trailW,
        trailH,
        gl.R8,
        gl.RED,
        gl.UNSIGNED_BYTE,
        'trailB',
      )

      // Backdrop resize is itself atomic: if it throws, old backdrop targets stay intact.
      this.backdrop.resize(bgW, bgH, refW, refH, cw, ch, wipedW, clampedWipedH)
    } catch (err) {
      for (const target of created) {
        destroyFboTarget(gl, target)
      }
      throw err
    }

    destroyFboTarget(gl, this.dropletsTarget)
    destroyFboTarget(gl, this.waterTarget)
    destroyFboTarget(gl, this.trailA)
    destroyFboTarget(gl, this.trailB)

    this.cssWidth = cw
    this.cssHeight = ch
    this.qualityTier = qualityTier
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw
      this.canvas.height = ph
    }
    this.width = pw
    this.height = ph
    this.waterWidth = waterW
    this.waterHeight = waterH
    this.dropletsTarget = nextDroplets
    this.waterTarget = nextWater
    this.trailA = nextTrailA
    this.trailB = nextTrailB
    this.trailFlip = 0
    this.clearPersistentLayers()
  }

  clearPersistentLayers(): void {
    if (this.destroyed) return
    const gl = this.gl
    gl.disable(gl.BLEND)
    const clearVal: readonly [number, number, number, number] = this.useFloatWater
      ? [0, 0, 0, 0]
      : [0.5, 0.5, 0, 0]

    for (const target of [this.dropletsTarget, this.waterTarget]) {
      if (!target) continue
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
      gl.viewport(0, 0, target.w, target.h)
      gl.clearColor(clearVal[0], clearVal[1], clearVal[2], clearVal[3])
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
    for (const target of [this.trailA, this.trailB]) {
      if (!target) continue
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
      gl.viewport(0, 0, target.w, target.h)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
    this.trailDecayAccum = 0
    this.microEvapAccum = 0
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  pollGpuTimer(): void {
    if (this.destroyed) return
    const gl = this.gl
    const ext = this.timerExt
    if (!ext || this.pendingQueries.length === 0) return
    const disjoint = Boolean(gl.getParameter(ext.GPU_DISJOINT_EXT))
    while (this.pendingQueries.length > 0) {
      const q = this.pendingQueries[0]!
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break
      this.pendingQueries.shift()
      if (!disjoint) {
        const ns = Number(gl.getQueryParameter(q, gl.QUERY_RESULT))
        if (ns > 0) {
          const ms = ns / 1e6
          this.lastGpuMs = ms
          this.latestResolvedGpuMs = ms
        }
      }
      gl.deleteQuery(q)
    }
  }

  /**
   * Returns the most recently resolved GPU frame duration (ms) once, then clears
   * the pending sample so callers never count unresolved or stale samples twice.
   */
  consumeLatestGpuMs(): number | null {
    const sample = this.latestResolvedGpuMs
    this.latestResolvedGpuMs = null
    return sample
  }

  /**
   * Executes only Pass 1 (persistent micro-condensation FBO) and Pass 2
   * (ping-pong wet corridor defog mask FBO), skipping Pass 3 (waterTarget)
   * and Pass 4 (fullscreen composite). Shared by `renderFrame()` and warmup
   * so software WebGL / static mode avoids redundant fullscreen composites
   * while keeping persistent rain layers identical.
   */
  updatePersistentLayers(
    sim: RainSimulation,
    params: RainSimParams,
    dtSec: number,
    env: Pick<BackdropEnvironmentState, 'clearMix' | 'rainEnabled'>,
    rainEnabledOverride = true,
  ): WebGLTexture | null {
    if (this.destroyed) return null
    const dropTarget = this.dropletsTarget
    const trailA = this.trailA
    const trailB = this.trailB
    if (!dropTarget || !trailA || !trailB) return null

    let activeTrailTex = (this.trailFlip === 0 ? trailA : trailB).tex
    const rainEnabled = rainEnabledOverride && env.rainEnabled
    const clearMix = rainEnabled ? env.clearMix : 1.0
    if (!rainEnabled || clearMix >= 0.992) {
      return activeTrailTex
    }

    const gl = this.gl
    const isFloat = this.useFloatWater ? 1.0 : 0.0
    const simW = sim.width
    const simH = sim.height

    // Pass 1: Persistent Micro-Condensation Layer
    const mDens = params.microDensity ?? 1.0
    let needMicroFade = false
    let fadeAmt = 0
    if (dtSec > 0 && (mDens < 0.36 || clearMix > 0.05)) {
      const dryFrac = Math.max(
        clearMix,
        (0.36 - Math.min(0.36, mDens)) / 0.36,
      )
      const evapTau = clearMix > 0.05 ? 4.5 : 34.0
      this.microEvapAccum += (dtSec / evapTau) * (0.25 + 0.75 * dryFrac)
      if (this.microEvapAccum >= 0.008) {
        fadeAmt = Math.min(
          clearMix > 0.05 ? 0.14 : 0.05,
          this.microEvapAccum,
        )
        this.microEvapAccum = 0
        needMicroFade = true
      }
    }

    let boundFbo = false
    if (needMicroFade || sim.microQueueCount > 0 || sim.eraseQueueCount > 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dropTarget.fbo)
      gl.viewport(0, 0, dropTarget.w, dropTarget.h)
      boundFbo = true

      if (needMicroFade) {
        gl.enable(gl.BLEND)
        gl.blendEquation(gl.FUNC_ADD)
        if (this.useFloatWater) {
          gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA)
        } else {
          gl.blendFuncSeparate(
            gl.SRC_ALPHA,
            gl.ONE_MINUS_SRC_ALPHA,
            gl.ZERO,
            gl.ONE_MINUS_SRC_ALPHA,
          )
        }
        gl.useProgram(this.progMicroFade)
        gl.uniform1f(this.uMicroFade.u_fade!, fadeAmt)
        gl.uniform1f(this.uMicroFade.u_isFloat!, isFloat)
        gl.bindVertexArray(this.emptyVao)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      }

      if (sim.microQueueCount > 0) {
        gl.enable(gl.BLEND)
        gl.blendEquation(gl.FUNC_ADD)
        if (this.useFloatWater) {
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        } else {
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        }
        gl.useProgram(this.progDrop)
        gl.uniform2f(this.uDrop.u_resolution!, simW, simH)
        gl.uniform1f(this.uDrop.u_isFloat!, isFloat)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dropInstVbo)
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          0,
          sim.microQueueData.subarray(0, sim.microQueueCount * 12),
        )
        gl.bindVertexArray(this.dropVao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sim.microQueueCount)
      }

      if (sim.eraseQueueCount > 0) {
        gl.enable(gl.BLEND)
        gl.blendEquation(gl.FUNC_ADD)
        if (this.useFloatWater) {
          gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA)
        } else {
          gl.blendFuncSeparate(
            gl.SRC_ALPHA,
            gl.ONE_MINUS_SRC_ALPHA,
            gl.ZERO,
            gl.ONE_MINUS_SRC_ALPHA,
          )
        }
        gl.useProgram(this.progStamp)
        gl.uniform2f(this.uStamp.u_resolution!, simW, simH)
        gl.uniform1f(this.uStamp.u_mode!, this.useFloatWater ? 0.0 : 1.0)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.stampInstVbo)
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          0,
          sim.eraseQueueData.subarray(0, sim.eraseQueueCount * 4),
        )
        gl.bindVertexArray(this.stampVao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sim.eraseQueueCount)
      }
    }

    // Pass 2: Ping-Pong Wet Corridor Defog Mask
    this.trailDecayAccum +=
      (Math.max(0, dtSec) / 34.0) * (params.fogRecoverySpeed ?? 1.0)
    const decaySteps = Math.floor(this.trailDecayAccum * 255.0)
    const needDecay = decaySteps >= 1
    const needStamp = sim.trailQueueCount > 0

    if (needDecay || needStamp) {
      const trailSrc = this.trailFlip === 0 ? trailA : trailB
      const trailDst = this.trailFlip === 0 ? trailB : trailA
      let actualDecay = 0.0
      if (needDecay) {
        actualDecay = Math.min(1.0, decaySteps / 255.0)
        this.trailDecayAccum = Math.max(0, this.trailDecayAccum - actualDecay)
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, trailDst.fbo)
      gl.viewport(0, 0, trailDst.w, trailDst.h)
      boundFbo = true
      gl.disable(gl.BLEND)

      gl.useProgram(this.progTrailDecay)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, trailSrc.tex)
      gl.uniform1i(this.uTrailDecay.u_prev!, 0)
      gl.uniform1f(this.uTrailDecay.u_decay!, actualDecay)
      gl.bindVertexArray(this.emptyVao)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      if (needStamp) {
        gl.enable(gl.BLEND)
        gl.blendEquation(gl.MAX)
        gl.blendFunc(gl.ONE, gl.ONE)
        gl.useProgram(this.progStamp)
        gl.uniform2f(this.uStamp.u_resolution!, simW, simH)
        gl.uniform1f(this.uStamp.u_mode!, 2.0)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.stampInstVbo)
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          0,
          sim.trailQueueData.subarray(0, sim.trailQueueCount * 4),
        )
        gl.bindVertexArray(this.stampVao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sim.trailQueueCount)
        gl.blendEquation(gl.FUNC_ADD)
      }
      this.trailFlip = 1 - this.trailFlip
      activeTrailTex = trailDst.tex
    }

    if (boundFbo) {
      gl.bindVertexArray(null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    }
    return activeTrailTex
  }

  renderFrame(
    sim: RainSimulation,
    params: RainSimParams,
    toggles: RainRenderToggles,
    dtSec: number,
    parallaxVec: { readonly x: number; readonly y: number },
    measureGpu: boolean,
    env: Pick<
      BackdropEnvironmentState,
      'dayMix' | 'clearMix' | 'rainEnabled' | 'glassClarity'
    >,
  ): void {
    if (this.destroyed) return
    const dropTarget = this.dropletsTarget
    const waterTarget = this.waterTarget
    const trailA = this.trailA
    const trailB = this.trailB
    const bgTex = this.backdrop.getTextures()
    if (!dropTarget || !waterTarget || !trailA || !trailB || !bgTex) return

    const gl = this.gl
    const isFloat = this.useFloatWater ? 1.0 : 0.0
    const simW = sim.width
    const simH = sim.height
    const rainEnabled = toggles.rainEnabled && env.rainEnabled
    const clearMix = rainEnabled ? env.clearMix : 1.0
    const dayMix = env.dayMix

    let activeQuery: WebGLQuery | null = null
    if (this.timerExt && this.pendingQueries.length > 0) {
      this.pollGpuTimer()
    }
    if (measureGpu && this.timerExt && this.pendingQueries.length < 4) {
      activeQuery = gl.createQuery()
      if (activeQuery) {
        gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, activeQuery)
      }
    }

    let activeTrailTex = (this.trailFlip === 0 ? trailA : trailB).tex

    // Skip water passes cleanly when rain layer is disabled or glass is completely dry
    if (rainEnabled && clearMix < 0.992) {
      const updatedTrail = this.updatePersistentLayers(
        sim,
        params,
        dtSec,
        env,
        toggles.rainEnabled,
      )
      if (updatedTrail) {
        activeTrailTex = updatedTrail
      }

      // Pass 3: Compose Unified Water Optical Field
      gl.bindFramebuffer(gl.FRAMEBUFFER, waterTarget.fbo)
      gl.viewport(0, 0, waterTarget.w, waterTarget.h)
      gl.disable(gl.BLEND)

      gl.useProgram(this.progCopy)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, dropTarget.tex)
      gl.uniform1i(this.uCopy.u_tex!, 0)
      gl.bindVertexArray(this.emptyVao)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      if (sim.dropInstanceCount > 0) {
        gl.enable(gl.BLEND)
        gl.blendEquation(gl.FUNC_ADD)
        if (this.useFloatWater) {
          gl.blendFunc(gl.ONE, gl.ONE)
        } else {
          gl.blendFuncSeparate(
            gl.SRC_ALPHA,
            gl.ONE_MINUS_SRC_ALPHA,
            gl.ONE,
            gl.ONE,
          )
        }
        gl.useProgram(this.progDrop)
        gl.uniform2f(this.uDrop.u_resolution!, simW, simH)
        gl.uniform1f(this.uDrop.u_isFloat!, isFloat)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dropInstVbo)
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          0,
          sim.dropInstanceData.subarray(0, sim.dropInstanceCount * 12),
        )
        gl.bindVertexArray(this.dropVao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sim.dropInstanceCount)
      }
    }

    // Pass 4: Full-Screen Physical Optical Composite
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.width, this.height)
    gl.disable(gl.BLEND)

    gl.useProgram(this.progComposite)
    const bindTex = (
      unit: number,
      tex: WebGLTexture,
      loc: WebGLUniformLocation | null,
    ): void => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.uniform1i(loc, unit)
    }
    bindTex(0, bgTex.foggy, this.uComposite.u_texBgFoggy!)
    bindTex(1, bgTex.wiped, this.uComposite.u_texBgWiped!)
    bindTex(2, bgTex.refract, this.uComposite.u_texBgRefract!)
    bindTex(3, waterTarget.tex, this.uComposite.u_waterMap!)
    bindTex(4, activeTrailTex, this.uComposite.u_trailMask!)

    gl.uniform2f(this.uComposite.u_cssRes!, this.cssWidth, this.cssHeight)
    gl.uniform2f(
      this.uComposite.u_waterTexel!,
      1.0 / waterTarget.w,
      1.0 / waterTarget.h,
    )
    gl.uniform1f(this.uComposite.u_time!, sim.time)
    gl.uniform1f(this.uComposite.u_isFloat!, isFloat)
    gl.uniform1f(this.uComposite.u_refractStrength!, params.refractStrength)
    gl.uniform1f(this.uComposite.u_dropDepth!, params.dropDepth ?? 1.0)
    gl.uniform1f(
      this.uComposite.u_metaballBridge!,
      params.metaballBridge ?? 1.0,
    )
    gl.uniform1f(this.uComposite.u_grainAmt!, this.tokens.grain)
    gl.uniform1f(this.uComposite.u_parallaxOn!, toggles.parallax ? 1.0 : 0.0)
    gl.uniform2f(this.uComposite.u_parallax!, parallaxVec.x, parallaxVec.y)
    gl.uniform1f(this.uComposite.u_streaksOn!, toggles.streaks ? 1.0 : 0.0)
    gl.uniform1f(
      this.uComposite.u_streakDensity!,
      params.streakDensity ?? 0.85,
    )
    gl.uniform1f(
      this.uComposite.u_dispersionOn!,
      toggles.dispersion ? 1.0 : 0.0,
    )
    gl.uniform1f(this.uComposite.u_dayMix!, dayMix)
    gl.uniform1f(this.uComposite.u_clearMix!, clearMix)
    gl.uniform1f(this.uComposite.u_rainEnabled!, rainEnabled ? 1.0 : 0.0)
    gl.uniform1f(this.uComposite.u_glassClarity!, env.glassClarity ?? 0.85)
    gl.uniform3f(
      this.uComposite.u_baseTop!,
      this.tokens.baseTop[0],
      this.tokens.baseTop[1],
      this.tokens.baseTop[2],
    )
    gl.uniform3f(
      this.uComposite.u_bokeh1!,
      this.tokens.bokeh1[0],
      this.tokens.bokeh1[1],
      this.tokens.bokeh1[2],
    )
    gl.uniform3f(
      this.uComposite.u_warmColor!,
      this.tokens.warm[0],
      this.tokens.warm[1],
      this.tokens.warm[2],
    )

    gl.bindVertexArray(this.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)

    if (activeQuery && this.timerExt) {
      gl.endQuery(this.timerExt.TIME_ELAPSED_EXT)
      this.pendingQueries.push(activeQuery)
    }
  }

  /**
   * Releases all GPU resources including pending timer queries, backdrop provider,
   * FBOs, programs, buffers, VAOs, and unbinds all active WebGL2 slots.
   */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    const gl = this.gl

    // Fix 09_rain_glass pendingQueries leak
    for (let i = 0; i < this.pendingQueries.length; i++) {
      const q = this.pendingQueries[i]
      if (q) gl.deleteQuery(q)
    }
    this.pendingQueries.length = 0

    // Destroy unified backdrop provider before deleting shared quadVbo / emptyVao
    // (guards partial-init teardown if constructor threw early).
    const backdrop = this.backdrop as UnifiedBackdropProvider | undefined
    backdrop?.destroy()

    destroyFboTarget(gl, this.dropletsTarget)
    destroyFboTarget(gl, this.waterTarget)
    destroyFboTarget(gl, this.trailA)
    destroyFboTarget(gl, this.trailB)
    this.dropletsTarget = null
    this.waterTarget = null
    this.trailA = null
    this.trailB = null

    for (const prog of [
      this.progDrop,
      this.progStamp,
      this.progCopy,
      this.progTrailDecay,
      this.progMicroFade,
      this.progComposite,
    ]) {
      if (prog) gl.deleteProgram(prog)
    }
    this.progDrop = null
    this.progStamp = null
    this.progCopy = null
    this.progTrailDecay = null
    this.progMicroFade = null
    this.progComposite = null

    for (const buf of [this.quadVbo, this.dropInstVbo, this.stampInstVbo]) {
      if (buf) gl.deleteBuffer(buf)
    }
    this.quadVbo = null
    this.dropInstVbo = null
    this.stampInstVbo = null

    for (const vao of [this.emptyVao, this.dropVao, this.stampVao]) {
      if (vao) gl.deleteVertexArray(vao)
    }
    this.emptyVao = null
    this.dropVao = null
    this.stampVao = null

    // Unbind active GL bindings cleanly
    gl.useProgram(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    for (let unit = 0; unit < 5; unit++) {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, null)
    }
    gl.activeTexture(gl.TEXTURE0)
  }

  /**
   * Explicitly loses the WebGL context. Must ONLY be called after `destroy()` and
   * after removing all `webglcontextlost`/`webglcontextrestored` listeners from the canvas.
   */
  releaseContext(): void {
    try {
      const loseExt = this.gl.getExtension('WEBGL_lose_context')
      loseExt?.loseContext()
    } catch {
      // Ignore context loss errors on already-lost or mocked contexts.
    }
  }
}
