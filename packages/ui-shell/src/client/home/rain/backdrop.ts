/*
 * Unified A / B / C BackdropProvider for WebGL2 rain-on-glass renderer.
 *
 * Sources:
 *   - 'image' (default): Curated built-in presets ('city', 'harbor') or user custom image,
 *     graded via FS_TONAL_GRADE into bgRefract (mipmapped) / bgWiped / bgFoggy.
 *     Falls back cleanly to procedural while loading or if image load fails. 0 idle cost.
 *   - 'procedural': Upgraded 3-depth skyline + warm/cool window clusters + dual-frequency
 *     drifting clouds + seed=11 bokeh strictly derived from tokens.css.
 *   - 'video': Local .mp4/.webm <video> sampled at throttled 20fps via requestVideoFrameCallback
 *     (with currentTime fallback), texSubImage2D reuse, auto-paused on document.hidden,
 *     frozen at frame 0 on reduced-motion/static, full decoder release on destroy().
 *
 * Also handles zero-copy prevBank -> activeBank low-resolution cross-fades on theme/time/source switches.
 */
import { clamp01, generateBokehData, generateRefractLights } from './noise.js'
import {
  FS_BG_BASE,
  FS_BG_PLACEHOLDER,
  FS_BOKEH,
  FS_CONTRAST_LIFT,
  FS_CROSSFADE,
  FS_GAUSSIAN,
  FS_TONAL_GRADE,
  VS_BOKEH,
  VS_FULLSCREEN,
} from './shaders.js'
import { DEFAULT_THEME_BACKDROP_TOKENS } from './tokens.js'
import type {
  BackdropEnvironmentState,
  BackdropPresetId,
  BackdropProvider,
  BackdropSourceKind,
  BackdropSourceSpec,
  BackdropTextures,
  BokehLightSpec,
  RainTimePhase,
  RainWeatherKind,
  RefractLightSpec,
  ThemeBackdropTokens,
} from './types.js'

export const DEFAULT_BACKDROP_BASE_URL = '/apsis-backdrops'
export const DEFAULT_VIDEO_TARGET_FPS = 20

export interface FboTarget {
  readonly tex: WebGLTexture
  readonly fbo: WebGLFramebuffer
  readonly w: number
  readonly h: number
  readonly complete: boolean
}

export function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
): WebGLShader {
  const sh = gl.createShader(type)
  if (!sh) throw new Error('WebGL2 createShader failed')
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? 'unknown error'
    gl.deleteShader(sh)
    throw new Error(`Shader compile failed: ${log}`)
  }
  return sh
}

export function createProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    throw new Error('WebGL2 createProgram failed')
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? 'unknown error'
    gl.deleteProgram(prog)
    throw new Error(`Program link failed: ${log}`)
  }
  return prog
}

export function getMaxTextureSize(gl: WebGL2RenderingContext): number {
  try {
    const raw =
      typeof gl.getParameter === 'function'
        ? Number(gl.getParameter(gl.MAX_TEXTURE_SIZE))
        : 0
    if (Number.isFinite(raw) && raw >= 64) {
      return Math.floor(raw)
    }
  } catch {
    // Ignore mocked or lost WebGL2 contexts.
  }
  return 4096
}

function clampDimensionsToMax(
  w: number,
  h: number,
  maxSize: number,
): readonly [number, number] {
  const safeMax = Math.max(64, Math.floor(maxSize))
  const sw = Math.max(2, Math.round(w))
  const sh = Math.max(2, Math.round(h))
  if (sw <= safeMax && sh <= safeMax) {
    return [sw, sh]
  }
  const scale = Math.min(safeMax / sw, safeMax / sh)
  return [
    Math.max(2, Math.min(safeMax, Math.floor(sw * scale))),
    Math.max(2, Math.min(safeMax, Math.floor(sh * scale))),
  ]
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-5, edge1 - edge0))
  return t * t * (3 - 2 * t)
}

export function createFboTarget(
  gl: WebGL2RenderingContext,
  w: number,
  h: number,
  internalFormat: number,
  format: number,
  type: number,
): FboTarget {
  const tex = gl.createTexture()
  if (!tex) throw new Error('WebGL2 createTexture failed')
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null)

  const fbo = gl.createFramebuffer()
  if (!fbo) {
    gl.deleteTexture(tex)
    throw new Error('WebGL2 createFramebuffer failed')
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    tex,
    0,
  )
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.bindTexture(gl.TEXTURE_2D, null)
  return { tex, fbo, w, h, complete: status === gl.FRAMEBUFFER_COMPLETE }
}

export function destroyFboTarget(
  gl: WebGL2RenderingContext,
  target: FboTarget | null | undefined,
): void {
  if (!target) return
  gl.deleteFramebuffer(target.fbo)
  gl.deleteTexture(target.tex)
}

export interface ResolvedPresetImageUrls {
  readonly nightUrl: string | null
  readonly dayUrl: string | null
}

/**
 * Resolves built-in curated backdrop image URLs for a preset ID and base path.
 */
export function resolveBackdropPresetUrls(
  presetId: BackdropPresetId,
  backdropBaseUrl: string = DEFAULT_BACKDROP_BASE_URL,
): ResolvedPresetImageUrls {
  const trimmed = backdropBaseUrl.replace(/\/+$/, '')
  const prefix = trimmed.length > 0 ? trimmed : DEFAULT_BACKDROP_BASE_URL
  if (presetId === 'city') {
    return {
      nightUrl: `${prefix}/city-night-rain.webp`,
      dayUrl: `${prefix}/city-noon-clear.webp`,
    }
  }
  return { nightUrl: null, dayUrl: null }
}

/**
 * Resolves the curated 4-phase x 2-weather plate URL for presets that ship a full
 * time-and-weather matrix (`city`), returning `null` for 2-plate presets (`harbor`)
 * or custom uploads so callers fall back cleanly to day/night plates.
 */
export function resolveBackdropPresetPlateUrl(
  presetId: BackdropPresetId,
  timePhase: RainTimePhase | undefined,
  weatherKind: RainWeatherKind | undefined,
  backdropBaseUrl: string = DEFAULT_BACKDROP_BASE_URL,
): string | null {
  if (presetId !== 'city' || !timePhase) return null
  const trimmed = backdropBaseUrl.replace(/\/+$/, '')
  const prefix = trimmed.length > 0 ? trimmed : DEFAULT_BACKDROP_BASE_URL
  const weather: RainWeatherKind = weatherKind === 'clear' ? 'clear' : 'rain'
  return `${prefix}/city-${timePhase}-${weather}.webp`
}

interface ExternalTextureSlot {
  tex: WebGLTexture | null
  ready: boolean
  loading: boolean
  w: number
  h: number
  allocatedW: number
  allocatedH: number
  url: string | null
  loadToken: number
}

interface BackdropBank {
  foggy: FboTarget
  wiped: FboTarget
  refract: FboTarget
  hasFoggyLayer: boolean
  hasRainLayers: boolean
}

type VideoFrameCallbackCapable = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

const PLACEHOLDER_PIXEL = new Uint8Array([46, 52, 64, 255])

function createExternalTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const tex = gl.createTexture()
  if (!tex) throw new Error('WebGL2 createTexture failed')
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    PLACEHOLDER_PIXEL,
  )
  gl.bindTexture(gl.TEXTURE_2D, null)
  return tex
}

function createEmptyTextureSlot(): ExternalTextureSlot {
  return {
    tex: null,
    ready: false,
    loading: false,
    w: 1,
    h: 1,
    allocatedW: 1,
    allocatedH: 1,
    url: null,
    loadToken: 0,
  }
}

function isLocalDataOrBlobUrl(url: string): boolean {
  return (
    url.startsWith('blob:') ||
    url.startsWith('data:') ||
    url.startsWith('file:')
  )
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

export interface UnifiedBackdropProviderOptions {
  readonly tokens?: ThemeBackdropTokens
  readonly onAsyncSourceReady?: () => void
}

export class UnifiedBackdropProvider implements BackdropProvider {
  private readonly gl: WebGL2RenderingContext
  private readonly emptyVao: WebGLVertexArrayObject
  private readonly quadVbo: WebGLBuffer
  private readonly onAsyncSourceReady?: () => void

  private tokens: ThemeBackdropTokens
  private readonly bokehData: readonly BokehLightSpec[]
  private readonly refractLightsData: readonly RefractLightSpec[]

  private progBgBase: WebGLProgram | null = null
  private progPlaceholder: WebGLProgram | null = null
  private progTonalGrade: WebGLProgram | null = null
  private progBokeh: WebGLProgram | null = null
  private progContrast: WebGLProgram | null = null
  private progGauss: WebGLProgram | null = null
  private progCrossfade: WebGLProgram | null = null

  private uBgBase!: Record<string, WebGLUniformLocation | null>
  private uPlaceholder!: Record<string, WebGLUniformLocation | null>
  private uTonalGrade!: Record<string, WebGLUniformLocation | null>
  private uBokeh!: Record<string, WebGLUniformLocation | null>
  private uContrast!: Record<string, WebGLUniformLocation | null>
  private uGauss!: Record<string, WebGLUniformLocation | null>
  private uCrossfade!: Record<string, WebGLUniformLocation | null>

  private bokehInstVbo: WebGLBuffer | null = null
  private bokehVao: WebGLVertexArrayObject | null = null
  private refractInstVbo: WebGLBuffer | null = null
  private refractVao: WebGLVertexArrayObject | null = null

  private bgRefractRaw: FboTarget | null = null
  private bgTemp: FboTarget | null = null
  private wipedTemp: FboTarget | null = null
  private allocatedBanks: BackdropBank[] = []
  private activeBank: BackdropBank | null = null
  private prevBank: BackdropBank | null = null
  private blendBank: BackdropBank | null = null
  private hasBakedOnce = false

  private fadeElapsed = 0
  private fadeDuration = 0
  private fadeActive = false
  private lastDayMix = 0

  private cssWidth = 1
  private cssHeight = 1
  private lastBoostUploaded = true
  private cloudBakeAccum = 0
  private hidden = false
  private contextLost = false
  private lastScene: BackdropEnvironmentState | null = null
  private destroyed = false

  private spec: BackdropSourceSpec = {
    kind: 'image',
    presetId: 'city',
    backdropBaseUrl: DEFAULT_BACKDROP_BASE_URL,
    videoTargetFps: DEFAULT_VIDEO_TARGET_FPS,
  }
  private _resolvedKind: BackdropSourceKind = 'procedural'

  private readonly extScene: ExternalTextureSlot
  private readonly extNight: ExternalTextureSlot
  private readonly extDay: ExternalTextureSlot
  private readonly extCustom: ExternalTextureSlot
  private readonly extVideo: ExternalTextureSlot

  private videoEl: VideoFrameCallbackCapable | null = null
  private videoFrameHandle: number | null = null
  private videoFramePending = false
  private videoLastSampleMs = 0
  private videoLastMediaTime = -1
  private videoFrozenStatic = false
  private videoOnLoadedData: (() => void) | null = null
  private videoOnError: (() => void) | null = null

  constructor(
    gl: WebGL2RenderingContext,
    emptyVao: WebGLVertexArrayObject,
    quadVbo: WebGLBuffer,
    options?: UnifiedBackdropProviderOptions,
  ) {
    this.gl = gl
    this.emptyVao = emptyVao
    this.quadVbo = quadVbo
    this.onAsyncSourceReady = options?.onAsyncSourceReady
    this.tokens = options?.tokens ?? DEFAULT_THEME_BACKDROP_TOKENS
    this.bokehData = generateBokehData(11)
    this.refractLightsData = generateRefractLights(11)

    this.extScene = createEmptyTextureSlot()
    this.extNight = createEmptyTextureSlot()
    this.extDay = createEmptyTextureSlot()
    this.extCustom = createEmptyTextureSlot()
    this.extVideo = createEmptyTextureSlot()

    try {
      this.extScene.tex = createExternalTexture(gl)
      this.extNight.tex = createExternalTexture(gl)
      this.extDay.tex = createExternalTexture(gl)
      this.extCustom.tex = createExternalTexture(gl)
      this.extVideo.tex = createExternalTexture(gl)
      this.initPrograms()
      this.initGeometry()
      this.uploadBokehBuffers(true)
    } catch (err) {
      this.destroy()
      throw err
    }
  }

  get kind(): BackdropSourceKind {
    return this.spec.kind
  }

  get resolvedKind(): BackdropSourceKind {
    return this._resolvedKind
  }

  get isDynamic(): boolean {
    if (this.spec.kind === 'video' && this.extVideo.ready && !this.videoFrozenStatic) {
      return true
    }
    return false
  }

  /**
   * Returns true when image mode is selected and the currently requested image slot
   * is still downloading/decoding asynchronously (while preserving the previous plate).
   */
  isSelectedImagePending(): boolean {
    if (this.spec.kind !== 'image') return false
    if (this.spec.presetId === 'custom') return this.extCustom.loading
    if (this.extScene.url !== null) return this.extScene.loading
    return this.lastDayMix >= 0.5 ? this.extDay.loading : this.extNight.loading
  }

  private initPrograms(): void {
    const gl = this.gl
    // Lazy-compile FS_BG_BASE only when Soft Focus (procedural) is actually drawn so cold
    // startup in default image mode never pays procedural shader HLSL link time on ANGLE/D3D11.
    this.progBgBase = null
    this.progPlaceholder = createProgram(gl, VS_FULLSCREEN, FS_BG_PLACEHOLDER)
    this.progTonalGrade = createProgram(gl, VS_FULLSCREEN, FS_TONAL_GRADE)
    this.progBokeh = createProgram(gl, VS_BOKEH, FS_BOKEH)
    this.progContrast = createProgram(gl, VS_FULLSCREEN, FS_CONTRAST_LIFT)
    this.progGauss = createProgram(gl, VS_FULLSCREEN, FS_GAUSSIAN)
    this.progCrossfade = createProgram(gl, VS_FULLSCREEN, FS_CROSSFADE)

    this.uPlaceholder = queryUniforms(gl, this.progPlaceholder, [
      'u_baseTop',
      'u_baseMid',
      'u_baseBot',
      'u_dayMix',
    ] as const)

    this.uTonalGrade = queryUniforms(gl, this.progTonalGrade, [
      'u_srcTex',
      'u_srcSize',
      'u_dstSize',
      'u_baseTop',
      'u_baseMid',
      'u_baseBot',
      'u_bokeh1',
      'u_warmCol',
      'u_dayMix',
      'u_dayLumCeil',
      'u_tintStrength',
      'u_refractMode',
      'u_scrimAmt',
      'u_boostOn',
    ] as const)

    this.uBokeh = queryUniforms(gl, this.progBokeh, [
      'u_refRes',
      'u_sharpMode',
      'u_brightMul',
      'u_clearMix',
    ] as const)

    this.uContrast = queryUniforms(gl, this.progContrast, [
      'u_tex',
      'u_baseTop',
      'u_baseMid',
      'u_baseBot',
      'u_boostOn',
      'u_contrast',
      'u_dayMix',
      'u_dayLumCeil',
      'u_isExternal',
    ] as const)

    this.uGauss = queryUniforms(gl, this.progGauss, [
      'u_tex',
      'u_dir',
      'u_veilCol',
      'u_veilAmt',
    ] as const)

    this.uCrossfade = queryUniforms(gl, this.progCrossfade, [
      'u_texA',
      'u_texB',
      'u_mix',
    ] as const)
  }

  private initGeometry(): void {
    const gl = this.gl
    this.bokehInstVbo = gl.createBuffer()
    this.bokehVao = gl.createVertexArray()
    gl.bindVertexArray(this.bokehVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bokehInstVbo)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16)
    gl.vertexAttribDivisor(2, 1)

    this.refractInstVbo = gl.createBuffer()
    this.refractVao = gl.createVertexArray()
    gl.bindVertexArray(this.refractVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.refractInstVbo)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16)
    gl.vertexAttribDivisor(2, 1)

    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  private uploadLightList(
    vbo: WebGLBuffer | null,
    list: readonly (BokehLightSpec | RefractLightSpec)[],
    boostOn: boolean,
  ): void {
    if (!vbo) return
    const gl = this.gl
    const t = this.tokens
    const cols = [t.bokeh1, t.bokeh1, t.bokeh2, t.bokeh3] as const
    const arr = new Float32Array(list.length * 8)
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!
      const col = cols[b.colorIdx]!
      const warmLift =
        boostOn && b.colorIdx === 3 ? 1.65 : b.colorIdx === 3 ? 1.15 : 1.0
      const o = i * 8
      arr[o] = b.x
      arr[o + 1] = b.y
      arr[o + 2] = b.size * 0.5
      arr[o + 3] = b.blur
      arr[o + 4] = col[0]
      arr[o + 5] = col[1]
      arr[o + 6] = col[2]
      arr[o + 7] = b.opacity * warmLift
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  private uploadBokehBuffers(boostOn: boolean): void {
    this.lastBoostUploaded = boostOn
    this.uploadLightList(this.bokehInstVbo, this.bokehData, boostOn)
    this.uploadLightList(this.refractInstVbo, this.refractLightsData, boostOn)
  }

  setTokens(tokens: ThemeBackdropTokens, boostOn = true): void {
    this.tokens = tokens
    this.uploadBokehBuffers(boostOn)
  }

  setSourceSpec(spec: BackdropSourceSpec): void {
    const prev = this.spec
    this.spec = {
      ...spec,
      backdropBaseUrl: spec.backdropBaseUrl ?? DEFAULT_BACKDROP_BASE_URL,
      videoTargetFps: spec.videoTargetFps ?? DEFAULT_VIDEO_TARGET_FPS,
    }

    // Resolve image URLs when image mode is selected
    const presetUrls = resolveBackdropPresetUrls(
      this.spec.presetId,
      this.spec.backdropBaseUrl,
    )
    const hasExplicitDayNight =
      this.spec.nightImageUrl !== undefined || this.spec.dayImageUrl !== undefined
    const scenePlateUrl = !hasExplicitDayNight
      ? resolveBackdropPresetPlateUrl(
          this.spec.presetId,
          this.spec.timePhase,
          this.spec.weatherKind,
          this.spec.backdropBaseUrl,
        )
      : null
    const nightUrl =
      this.spec.nightImageUrl !== undefined
        ? this.spec.nightImageUrl
        : presetUrls.nightUrl
    const dayUrl =
      this.spec.dayImageUrl !== undefined
        ? this.spec.dayImageUrl
        : presetUrls.dayUrl
    const customUrl = this.spec.customImageUrl ?? null

    if (this.spec.kind === 'image') {
      if (this.spec.presetId === 'custom') {
        this.syncImageSlot(this.extCustom, customUrl)
        this.syncImageSlot(this.extScene, null)
      } else if (scenePlateUrl !== null) {
        this.syncImageSlot(this.extCustom, null)
        this.syncImageSlot(this.extScene, scenePlateUrl, true)
      } else {
        this.syncImageSlot(this.extCustom, null)
        this.syncImageSlot(this.extScene, null)
        this.syncImageSlot(this.extNight, nightUrl)
        this.syncImageSlot(this.extDay, dayUrl)
      }
    } else if (!customUrl) {
      this.syncImageSlot(this.extCustom, null)
    }

    // Manage video decoder lifecycle
    const videoUrl = this.spec.kind === 'video' ? (this.spec.customVideoUrl ?? null) : null
    if (videoUrl !== this.extVideo.url || (prev.kind === 'video' && this.spec.kind !== 'video')) {
      this.syncVideoSource(videoUrl)
    }
  }

  setExpectedDayMix(dayMix: number): void {
    this.lastDayMix = clamp01(dayMix)
  }

  private resetSlotTextureToPlaceholder(slot: ExternalTextureSlot): void {
    slot.ready = false
    slot.loading = false
    slot.w = 1
    slot.h = 1
    if (this.destroyed || this.contextLost || !slot.tex) {
      slot.allocatedW = 1
      slot.allocatedH = 1
      return
    }
    if (slot.allocatedW <= 1 && slot.allocatedH <= 1) return
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, slot.tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      PLACEHOLDER_PIXEL,
    )
    gl.bindTexture(gl.TEXTURE_2D, null)
    slot.allocatedW = 1
    slot.allocatedH = 1
  }

  private syncImageSlot(
    slot: ExternalTextureSlot,
    url: string | null,
    preserveWhileLoading = false,
  ): void {
    if (slot.url === url) return
    slot.url = url
    slot.loadToken += 1
    const token = slot.loadToken

    if (!url) {
      this.resetSlotTextureToPlaceholder(slot)
      return
    }
    if (typeof Image === 'undefined') {
      this.resetSlotTextureToPlaceholder(slot)
      return
    }

    if (!preserveWhileLoading) {
      slot.ready = false
    }
    slot.loading = true
    const img = new Image()
    if (!isLocalDataOrBlobUrl(url)) {
      img.crossOrigin = 'anonymous'
    }

    const commitLoaded = (): void => {
      if (this.destroyed || slot.loadToken !== token) return
      slot.loading = false
      const ok = this.uploadTextureElement(slot, img, false)
      if (
        ok &&
        this.spec.kind === 'image' &&
        this.resolveImageSlot(this.lastDayMix) === slot
      ) {
        this.onAsyncSourceReady?.()
      }
    }

    img.onload = () => {
      if (typeof img.decode === 'function') {
        img
          .decode()
          .then(commitLoaded)
          .catch(commitLoaded)
      } else {
        commitLoaded()
      }
    }
    img.onerror = () => {
      if (this.destroyed || slot.loadToken !== token) return
      this.resetSlotTextureToPlaceholder(slot)
      const wasPreferred =
        slot === this.extScene ||
        (this.lastDayMix >= 0.5 && slot === this.extDay) ||
        (this.lastDayMix < 0.5 && slot === this.extNight)
      if (
        wasPreferred &&
        this.spec.kind === 'image' &&
        (this.resolveImageSlot(this.lastDayMix) !== null ||
          this._resolvedKind === 'image')
      ) {
        this.onAsyncSourceReady?.()
      }
    }
    img.src = url
  }

  private syncVideoSource(url: string | null): void {
    this.releaseVideoElement()
    this.extVideo.url = url
    this.resetSlotTextureToPlaceholder(this.extVideo)
    this.videoLastMediaTime = -1
    this.videoFramePending = false

    if (!url || typeof document === 'undefined') return

    const video = document.createElement('video') as VideoFrameCallbackCapable
    video.muted = true
    video.loop = true
    video.playsInline = true
    video.preload = 'auto'
    if (!isLocalDataOrBlobUrl(url)) {
      video.crossOrigin = 'anonymous'
    }

    const onLoadedData = (): void => {
      if (this.destroyed || this.contextLost || this.videoEl !== video) return
      const ok = this.uploadTextureElement(this.extVideo, video, true)
      if (ok) {
        this.videoLastMediaTime = video.currentTime
        this.onAsyncSourceReady?.()
      }
      if (this.videoFrozenStatic) {
        video.pause()
      } else {
        this.scheduleNextVideoFrame()
        this.syncVideoPlayback()
      }
    }

    const onError = (): void => {
      if (this.destroyed || this.videoEl !== video) return
      const wasResolvedVideo = this._resolvedKind === 'video'
      this.releaseVideoElement()
      this.resetSlotTextureToPlaceholder(this.extVideo)
      this.videoLastMediaTime = -1
      this.videoFramePending = false
      if (wasResolvedVideo) {
        this._resolvedKind = 'procedural'
        if (this.activeBank && this.lastScene && !this.contextLost) {
          this.bakeIntoBank(this.activeBank, this.lastScene, false)
        }
        this.onAsyncSourceReady?.()
      }
    }

    this.videoEl = video
    this.videoOnLoadedData = onLoadedData
    this.videoOnError = onError
    video.addEventListener('loadeddata', onLoadedData)
    video.addEventListener('error', onError)
    video.src = url
    video.load()
    this.syncVideoPlayback()
  }

  private scheduleNextVideoFrame(): void {
    const video = this.videoEl
    if (!video || this.destroyed || this.videoFrozenStatic) return
    if (typeof video.requestVideoFrameCallback !== 'function') return
    if (this.videoFrameHandle !== null) return
    this.videoFrameHandle = video.requestVideoFrameCallback(() => {
      this.videoFrameHandle = null
      if (this.destroyed || this.videoEl !== video) return
      this.videoFramePending = true
      if (!this.hidden && !this.videoFrozenStatic) {
        this.scheduleNextVideoFrame()
      }
    })
  }

  private cancelVideoFrameWatch(): void {
    const video = this.videoEl
    if (
      video &&
      this.videoFrameHandle !== null &&
      typeof video.cancelVideoFrameCallback === 'function'
    ) {
      try {
        video.cancelVideoFrameCallback(this.videoFrameHandle)
      } catch {
        // Ignore browser callback cancellation error during teardown.
      }
    }
    this.videoFrameHandle = null
    this.videoFramePending = false
  }

  private syncVideoPlayback(): void {
    const video = this.videoEl
    if (!video) return
    const shouldPlay =
      this.spec.kind === 'video' &&
      Boolean(this.extVideo.url) &&
      !this.hidden &&
      !this.contextLost &&
      !this.videoFrozenStatic

    if (shouldPlay) {
      this.scheduleNextVideoFrame()
      if (video.paused) {
        const p = video.play()
        if (p && typeof p.catch === 'function') {
          p.catch(() => {})
        }
      }
    } else {
      this.cancelVideoFrameWatch()
      if (!video.paused) {
        video.pause()
      }
    }
  }

  private releaseVideoElement(): void {
    const video = this.videoEl
    if (!video) return
    this.cancelVideoFrameWatch()
    if (this.videoOnLoadedData) {
      video.removeEventListener('loadeddata', this.videoOnLoadedData)
    }
    if (this.videoOnError) {
      video.removeEventListener('error', this.videoOnError)
    }
    this.videoOnLoadedData = null
    this.videoOnError = null
    try {
      video.pause()
      video.removeAttribute('src')
      video.load()
    } catch {
      // Ignore detached/mock video teardown errors.
    }
    this.videoEl = null
  }

  private uploadTextureElement(
    slot: ExternalTextureSlot,
    source: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
    preferSubImage: boolean,
  ): boolean {
    if (this.destroyed || this.contextLost || !slot.tex) return false
    const w =
      (source as HTMLVideoElement).videoWidth ||
      (source as HTMLImageElement).naturalWidth ||
      (source as HTMLCanvasElement).width ||
      0
    const h =
      (source as HTMLVideoElement).videoHeight ||
      (source as HTMLImageElement).naturalHeight ||
      (source as HTMLCanvasElement).height ||
      0
    if (w < 2 || h < 2) return false

    const gl = this.gl
    const maxTex = getMaxTextureSize(gl)
    let uploadSrc: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement = source
    let uploadW = w
    let uploadH = h

    if (w > maxTex || h > maxTex) {
      const [dw, dh] = clampDimensionsToMax(w, h, maxTex)
      if (typeof document === 'undefined') {
        this.resetSlotTextureToPlaceholder(slot)
        return false
      }
      try {
        const scratch = document.createElement('canvas')
        scratch.width = dw
        scratch.height = dh
        const ctx = scratch.getContext('2d')
        if (!ctx) {
          this.resetSlotTextureToPlaceholder(slot)
          return false
        }
        ctx.drawImage(source, 0, 0, dw, dh)
        uploadSrc = scratch
        uploadW = dw
        uploadH = dh
      } catch {
        this.resetSlotTextureToPlaceholder(slot)
        return false
      }
    }

    const noError = gl.NO_ERROR ?? 0
    if (typeof gl.getError === 'function') {
      for (let i = 0; i < 8; i++) {
        if (gl.getError() === noError) break
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, slot.tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    let uploadOk = false
    try {
      if (
        preferSubImage &&
        slot.allocatedW === uploadW &&
        slot.allocatedH === uploadH
      ) {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          uploadSrc,
        )
      } else {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          uploadSrc,
        )
        slot.allocatedW = uploadW
        slot.allocatedH = uploadH
      }
      if (!preferSubImage && typeof gl.generateMipmap === 'function') {
        gl.generateMipmap(gl.TEXTURE_2D)
        gl.texParameteri(
          gl.TEXTURE_2D,
          gl.TEXTURE_MIN_FILTER,
          gl.LINEAR_MIPMAP_LINEAR,
        )
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      }
      const err = typeof gl.getError === 'function' ? gl.getError() : noError
      uploadOk = err === noError
    } catch {
      uploadOk = false
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.bindTexture(gl.TEXTURE_2D, null)

    if (!uploadOk) {
      this.resetSlotTextureToPlaceholder(slot)
      return false
    }

    slot.ready = true
    slot.w = uploadW
    slot.h = uploadH
    return true
  }

  private destroyBank(bank: BackdropBank | null): void {
    if (!bank) return
    destroyFboTarget(this.gl, bank.foggy)
    destroyFboTarget(this.gl, bank.wiped)
    destroyFboTarget(this.gl, bank.refract)
  }

  private createBankValidated(
    foggyW: number,
    foggyH: number,
    wipedW: number,
    wipedH: number,
    refW: number,
    refH: number,
    created: FboTarget[],
  ): BackdropBank {
    const gl = this.gl
    const alloc = (w: number, h: number): FboTarget => {
      const target = createFboTarget(
        gl,
        w,
        h,
        gl.RGBA8,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
      )
      created.push(target)
      if (!target.complete) {
        throw new Error(`WebGL2 backdrop framebuffer incomplete (${w}x${h})`)
      }
      return target
    }
    return {
      foggy: alloc(foggyW, foggyH),
      wiped: alloc(wipedW, wipedH),
      refract: alloc(refW, refH),
      hasFoggyLayer: false,
      hasRainLayers: false,
    }
  }

  resize(
    bgW: number,
    bgH: number,
    refW: number,
    refH: number,
    cssW: number,
    cssH: number,
    wipedW?: number,
    wipedH?: number,
  ): void {
    const gl = this.gl
    const maxTex = getMaxTextureSize(gl)
    const [clampedBgW, clampedBgH] = clampDimensionsToMax(bgW, bgH, maxTex)
    const [clampedWipedW, clampedWipedH] = clampDimensionsToMax(
      wipedW ?? bgW,
      wipedH ?? bgH,
      maxTex,
    )
    const [clampedRefW, clampedRefH] = clampDimensionsToMax(refW, refH, maxTex)

    // Allocate and validate the entire new FBO set atomically before replacing old targets.
    const created: FboTarget[] = []
    let nextRefractRaw: FboTarget
    let nextTemp: FboTarget
    let nextWipedTemp: FboTarget | null = null
    let b0: BackdropBank
    let b1: BackdropBank
    let b2: BackdropBank
    try {
      nextRefractRaw = createFboTarget(
        gl,
        clampedRefW,
        clampedRefH,
        gl.RGBA8,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
      )
      created.push(nextRefractRaw)
      if (!nextRefractRaw.complete) {
        throw new Error(
          `WebGL2 backdrop refract framebuffer incomplete (${clampedRefW}x${clampedRefH})`,
        )
      }

      nextTemp = createFboTarget(
        gl,
        clampedBgW,
        clampedBgH,
        gl.RGBA8,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
      )
      created.push(nextTemp)
      if (!nextTemp.complete) {
        throw new Error(
          `WebGL2 backdrop scratch framebuffer incomplete (${clampedBgW}x${clampedBgH})`,
        )
      }

      if (clampedWipedW !== clampedBgW || clampedWipedH !== clampedBgH) {
        nextWipedTemp = createFboTarget(
          gl,
          clampedWipedW,
          clampedWipedH,
          gl.RGBA8,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
        )
        created.push(nextWipedTemp)
        if (!nextWipedTemp.complete) {
          throw new Error(
            `WebGL2 backdrop crisp scratch framebuffer incomplete (${clampedWipedW}x${clampedWipedH})`,
          )
        }
      }

      b0 = this.createBankValidated(
        clampedBgW,
        clampedBgH,
        clampedWipedW,
        clampedWipedH,
        clampedRefW,
        clampedRefH,
        created,
      )
      b1 = this.createBankValidated(
        clampedBgW,
        clampedBgH,
        clampedWipedW,
        clampedWipedH,
        clampedRefW,
        clampedRefH,
        created,
      )
      b2 = this.createBankValidated(
        clampedBgW,
        clampedBgH,
        clampedWipedW,
        clampedWipedH,
        clampedRefW,
        clampedRefH,
        created,
      )
    } catch (err) {
      for (const target of created) {
        destroyFboTarget(gl, target)
      }
      throw err
    }

    destroyFboTarget(gl, this.bgRefractRaw)
    destroyFboTarget(gl, this.bgTemp)
    destroyFboTarget(gl, this.wipedTemp)
    for (const bank of this.allocatedBanks) {
      this.destroyBank(bank)
    }

    this.cssWidth = Math.max(1, cssW)
    this.cssHeight = Math.max(1, cssH)
    this.fadeActive = false
    this.fadeElapsed = 0
    this.fadeDuration = 0
    this.hasBakedOnce = false

    this.bgRefractRaw = nextRefractRaw
    this.bgTemp = nextTemp
    this.wipedTemp = nextWipedTemp
    this.allocatedBanks = [b0, b1, b2]
    this.activeBank = b0
    this.prevBank = b1
    this.blendBank = b2
  }

  private resolveImageSlot(dayMix: number): ExternalTextureSlot | null {
    if (this.spec.presetId === 'custom') {
      if (this.extCustom.ready) return this.extCustom
      return null
    }
    if (this.extScene.url !== null) {
      if (this.extScene.ready) return this.extScene
    }
    if (dayMix >= 0.5) {
      if (this.extDay.ready) return this.extDay
      if (!this.extDay.loading && this.extNight.ready) return this.extNight
    } else {
      if (this.extNight.ready) return this.extNight
      if (!this.extNight.loading && this.extDay.ready) return this.extDay
    }
    return null
  }

  private resolvePhaseWeights(
    scene: BackdropEnvironmentState,
  ): readonly [number, number, number, number] {
    const phase = scene.timePhase ?? this.spec.timePhase
    if (phase === 'morning') return [1, 0, 0, 0]
    if (phase === 'noon') return [0, 1, 0, 0]
    if (phase === 'evening') return [0, 0, 1, 0]
    if (phase === 'night') return [0, 0, 0, 1]

    const d = clamp01(scene.dayMix)
    if (d <= 0.08) return [0, 0, 0, 1]
    if (d >= 0.92) return [0, 1, 0, 0]
    if (d <= 0.35) {
      const t = (d - 0.08) / 0.27
      return [0, 0, t, 1 - t]
    }
    if (d <= 0.78) {
      const t = (d - 0.35) / 0.43
      return [t, 0, 1 - t, 0]
    }
    const t = (d - 0.78) / 0.14
    return [1 - t, t, 0, 0]
  }

  private ensureProceduralProgram(): WebGLProgram {
    if (!this.progBgBase) {
      const gl = this.gl
      this.progBgBase = createProgram(gl, VS_FULLSCREEN, FS_BG_BASE)
      this.uBgBase = queryUniforms(gl, this.progBgBase, [
        'u_baseTop',
        'u_baseMid',
        'u_baseBot',
        'u_hazeCol',
        'u_coolCol',
        'u_bokeh1',
        'u_bokeh2',
        'u_bokeh3',
        'u_warmCol',
        'u_scrimAmt',
        'u_boostOn',
        'u_refractMode',
        'u_dayMix',
        'u_dayLumCeil',
        'u_clearMix',
        'u_cloudTime',
        'u_phaseWeights',
        'u_tintStrength',
        'u_glassClarity',
        'u_detailLevel',
        'u_aspect',
      ] as const)
    }
    return this.progBgBase
  }

  private drawPlaceholderGradient(
    target: FboTarget,
    scene: BackdropEnvironmentState,
  ): void {
    const gl = this.gl
    const t = this.tokens
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
    gl.viewport(0, 0, target.w, target.h)
    gl.disable(gl.BLEND)
    gl.useProgram(this.progPlaceholder)
    gl.uniform3f(this.uPlaceholder.u_baseTop!, t.baseTop[0], t.baseTop[1], t.baseTop[2])
    gl.uniform3f(this.uPlaceholder.u_baseMid!, t.baseMid[0], t.baseMid[1], t.baseMid[2])
    gl.uniform3f(this.uPlaceholder.u_baseBot!, t.baseBot[0], t.baseBot[1], t.baseBot[2])
    gl.uniform1f(this.uPlaceholder.u_dayMix!, scene.dayMix)
    gl.bindVertexArray(this.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  private drawProceduralBaseAndBokeh(
    target: FboTarget,
    sharpMode: boolean,
    scrimAmt: number,
    bokehBright: number,
    scene: BackdropEnvironmentState,
    detailLevel: number,
  ): void {
    const gl = this.gl
    const t = this.tokens
    const clarity = clamp01(scene.glassClarity ?? 0.85)
    const effClear = scene.rainEnabled ? scene.clearMix : 1.0
    const phaseWeights = this.resolvePhaseWeights(scene)
    const prog = this.ensureProceduralProgram()

    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
    gl.viewport(0, 0, target.w, target.h)
    gl.disable(gl.BLEND)

    gl.useProgram(prog)
    gl.uniform3f(this.uBgBase.u_baseTop!, t.baseTop[0], t.baseTop[1], t.baseTop[2])
    gl.uniform3f(this.uBgBase.u_baseMid!, t.baseMid[0], t.baseMid[1], t.baseMid[2])
    gl.uniform3f(this.uBgBase.u_baseBot!, t.baseBot[0], t.baseBot[1], t.baseBot[2])
    gl.uniform4f(
      this.uBgBase.u_hazeCol!,
      t.farHaze[0],
      t.farHaze[1],
      t.farHaze[2],
      t.farHaze[3],
    )
    gl.uniform4f(
      this.uBgBase.u_coolCol!,
      t.farCool[0],
      t.farCool[1],
      t.farCool[2],
      t.farCool[3],
    )
    gl.uniform3f(this.uBgBase.u_bokeh1!, t.bokeh1[0], t.bokeh1[1], t.bokeh1[2])
    gl.uniform3f(this.uBgBase.u_bokeh2!, t.bokeh2[0], t.bokeh2[1], t.bokeh2[2])
    gl.uniform3f(this.uBgBase.u_bokeh3!, t.bokeh3[0], t.bokeh3[1], t.bokeh3[2])
    gl.uniform3f(this.uBgBase.u_warmCol!, t.warm[0], t.warm[1], t.warm[2])
    gl.uniform1f(this.uBgBase.u_scrimAmt!, scrimAmt)
    gl.uniform1f(this.uBgBase.u_boostOn!, scene.boostBg ? 1.0 : 0.0)
    gl.uniform1f(this.uBgBase.u_refractMode!, sharpMode ? 1.0 : 0.0)
    gl.uniform1f(this.uBgBase.u_dayMix!, scene.dayMix)
    gl.uniform1f(this.uBgBase.u_dayLumCeil!, scene.dayLuminanceCeiling)
    gl.uniform1f(this.uBgBase.u_clearMix!, effClear)
    gl.uniform1f(this.uBgBase.u_cloudTime!, scene.cloudTime)
    gl.uniform4f(
      this.uBgBase.u_phaseWeights!,
      phaseWeights[0],
      phaseWeights[1],
      phaseWeights[2],
      phaseWeights[3],
    )
    gl.uniform1f(this.uBgBase.u_tintStrength!, clamp01(scene.themeTintStrength))
    gl.uniform1f(this.uBgBase.u_glassClarity!, clarity)
    gl.uniform1f(this.uBgBase.u_detailLevel!, clamp01(detailLevel))
    gl.uniform1f(
      this.uBgBase.u_aspect!,
      target.w / Math.max(1, target.h),
    )

    gl.bindVertexArray(this.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    // Keep lush shallow-DOF bokeh orbs gracefully alive in Soft Focus mode across both
    // Rain and Clear evening/night skies, blending continuously with zero transition pops.
    const [wM, wN, wE, wK] = phaseWeights
    const nocturnalFactor = Math.min(
      1.0,
      wK * 1.0 + wE * 0.78 + (wM * 0.24 + wN * 0.16) * (1.0 - effClear * 0.7),
    )
    let defocusFactor: number
    if (sharpMode) {
      defocusFactor = 1.0
    } else {
      const aboveDefault = clamp01((clarity - 0.85) / 0.15)
      const rainDefocus = 0.88 - 0.24 * aboveDefault
      const clearDefocus = 0.56 + 0.4 * clamp01((0.9 - clarity) / 0.9)
      const clearSmooth = smoothstep01(0.15, 0.92, effClear)
      defocusFactor = rainDefocus + (clearDefocus - rainDefocus) * clearSmooth
    }
    const effBright = bokehBright * nocturnalFactor * defocusFactor
    if (effBright > 0.03) {
      gl.enable(gl.BLEND)
      gl.blendEquation(gl.FUNC_ADD)
      gl.blendFunc(gl.ONE_MINUS_DST_COLOR, gl.ONE)

      gl.useProgram(this.progBokeh)
      gl.uniform2f(
        this.uBokeh.u_refRes!,
        Math.max(320, this.cssWidth),
        Math.max(240, this.cssHeight),
      )
      gl.uniform1f(this.uBokeh.u_sharpMode!, sharpMode ? 1.0 : 0.0)
      gl.uniform1f(this.uBokeh.u_brightMul!, effBright)
      gl.uniform1f(this.uBokeh.u_clearMix!, effClear)

      if (sharpMode) {
        gl.bindVertexArray(this.refractVao)
        gl.drawArraysInstanced(
          gl.TRIANGLE_STRIP,
          0,
          4,
          this.refractLightsData.length,
        )
      } else {
        gl.bindVertexArray(this.bokehVao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.bokehData.length)
      }
      gl.disable(gl.BLEND)
    }
  }

  private drawGradedExternal(
    target: FboTarget,
    slot: ExternalTextureSlot,
    sharpMode: boolean,
    scrimAmt: number,
    scene: BackdropEnvironmentState,
  ): void {
    const gl = this.gl
    const t = this.tokens
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
    gl.viewport(0, 0, target.w, target.h)
    gl.disable(gl.BLEND)

    gl.useProgram(this.progTonalGrade)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, slot.tex)
    gl.uniform1i(this.uTonalGrade.u_srcTex!, 0)
    gl.uniform2f(this.uTonalGrade.u_srcSize!, slot.w, slot.h)
    gl.uniform2f(this.uTonalGrade.u_dstSize!, target.w, target.h)
    gl.uniform3f(this.uTonalGrade.u_baseTop!, t.baseTop[0], t.baseTop[1], t.baseTop[2])
    gl.uniform3f(this.uTonalGrade.u_baseMid!, t.baseMid[0], t.baseMid[1], t.baseMid[2])
    gl.uniform3f(this.uTonalGrade.u_baseBot!, t.baseBot[0], t.baseBot[1], t.baseBot[2])
    gl.uniform3f(this.uTonalGrade.u_bokeh1!, t.bokeh1[0], t.bokeh1[1], t.bokeh1[2])
    gl.uniform3f(this.uTonalGrade.u_warmCol!, t.warm[0], t.warm[1], t.warm[2])
    gl.uniform1f(this.uTonalGrade.u_dayMix!, scene.dayMix)
    gl.uniform1f(this.uTonalGrade.u_dayLumCeil!, scene.dayLuminanceCeiling)
    gl.uniform1f(this.uTonalGrade.u_tintStrength!, scene.themeTintStrength)
    gl.uniform1f(this.uTonalGrade.u_refractMode!, sharpMode ? 1.0 : 0.0)
    gl.uniform1f(this.uTonalGrade.u_scrimAmt!, scrimAmt)
    gl.uniform1f(this.uTonalGrade.u_boostOn!, scene.boostBg ? 1.0 : 0.0)

    gl.bindVertexArray(this.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  private runSeparableBlur(
    srcTarget: FboTarget,
    dstTarget: FboTarget,
    radiusCss: number,
    veilAmt: number,
    dayMix: number,
  ): void {
    const tempTarget =
      this.wipedTemp &&
      dstTarget.w === this.wipedTemp.w &&
      dstTarget.h === this.wipedTemp.h
        ? this.wipedTemp
        : this.bgTemp
    if (!tempTarget) return
    const gl = this.gl
    const t = this.tokens
    // Normalize blur radius to 360p reference height so softness stays perceptually
    // consistent across 270p, 360p, 540p, 1080p, 1440p, and 2160p targets.
    const refScale = Math.max(0.25, dstTarget.h / 360)
    const stepX = (radiusCss * refScale) / Math.max(1, tempTarget.w)
    const stepY = (radiusCss * refScale) / Math.max(1, dstTarget.h)
    gl.disable(gl.BLEND)
    gl.useProgram(this.progGauss)
    gl.bindVertexArray(this.emptyVao)
    gl.activeTexture(gl.TEXTURE0)
    gl.uniform1i(this.uGauss.u_tex!, 0)

    gl.bindFramebuffer(gl.FRAMEBUFFER, tempTarget.fbo)
    gl.viewport(0, 0, tempTarget.w, tempTarget.h)
    gl.bindTexture(gl.TEXTURE_2D, srcTarget.tex)
    gl.uniform2f(this.uGauss.u_dir!, stepX, 0.0)
    gl.uniform3f(this.uGauss.u_veilCol!, t.baseMid[0], t.baseMid[1], t.baseMid[2])
    gl.uniform1f(this.uGauss.u_veilAmt!, 0.0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.bindFramebuffer(gl.FRAMEBUFFER, dstTarget.fbo)
    gl.viewport(0, 0, dstTarget.w, dstTarget.h)
    gl.bindTexture(gl.TEXTURE_2D, tempTarget.tex)
    gl.uniform2f(this.uGauss.u_dir!, 0.0, stepY)
    const vr = t.baseTop[0] + 0.02 + dayMix * 0.09
    const vg = t.baseTop[1] + 0.026 + dayMix * 0.1
    const vb = t.baseTop[2] + 0.034 + dayMix * 0.11
    gl.uniform3f(
      this.uGauss.u_veilCol!,
      Math.min(0.6, vr),
      Math.min(0.62, vg),
      Math.min(0.66, vb),
    )
    gl.uniform1f(this.uGauss.u_veilAmt!, veilAmt)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  private bakeIntoBank(
    bank: BackdropBank,
    scene: BackdropEnvironmentState,
    dynamicVideoFrame: boolean,
  ): BackdropSourceKind {
    const gl = this.gl
    const refractRaw = this.bgRefractRaw
    if (!refractRaw) return 'procedural'

    if (this.lastBoostUploaded !== scene.boostBg) {
      this.uploadBokehBuffers(scene.boostBg)
    }

    const bgBright = scene.bokehBrightness * (scene.boostBg ? 1.55 : 0.88)
    const refrBright = scene.bokehBrightness * (scene.boostBg ? 0.96 : 0.86)
    const scrimAmt = scene.boostBg ? 0.35 : 0.78

    let activeSlot: ExternalTextureSlot | null = null
    let resolved: BackdropSourceKind = 'procedural'
    if (this.spec.kind === 'image') {
      activeSlot = this.resolveImageSlot(scene.dayMix)
      if (activeSlot) resolved = 'image'
    } else if (this.spec.kind === 'video') {
      if (this.extVideo.ready) {
        activeSlot = this.extVideo
        resolved = 'video'
      }
    }
    this._resolvedKind = resolved

    const clarity = clamp01(scene.glassClarity ?? 0.85)
    const effClear = scene.rainEnabled ? scene.clearMix : 1.0
    const wantRainLayers = scene.rainEnabled && effClear < 0.995
    const wantFoggyLayer = wantRainLayers || clarity < 0.72
    const waitingForInitialImage =
      !activeSlot && this.spec.kind === 'image' && this.isSelectedImagePending()
    this.lastDayMix = scene.dayMix

    // 1) Refraction backdrop -> local contrast sculpting
    if (wantRainLayers) {
      if (activeSlot) {
        this.drawGradedExternal(refractRaw, activeSlot, true, 0.0, scene)
      } else if (waitingForInitialImage) {
        this.drawPlaceholderGradient(refractRaw, scene)
      } else {
        this.drawProceduralBaseAndBokeh(
          refractRaw,
          true,
          0.0,
          refrBright,
          scene,
          0.0,
        )
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, bank.refract.fbo)
      gl.viewport(0, 0, bank.refract.w, bank.refract.h)
      gl.disable(gl.BLEND)
      gl.useProgram(this.progContrast)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, refractRaw.tex)
      gl.uniform1i(this.uContrast.u_tex!, 0)
      gl.uniform3f(
        this.uContrast.u_baseTop!,
        this.tokens.baseTop[0],
        this.tokens.baseTop[1],
        this.tokens.baseTop[2],
      )
      gl.uniform3f(
        this.uContrast.u_baseMid!,
        this.tokens.baseMid[0],
        this.tokens.baseMid[1],
        this.tokens.baseMid[2],
      )
      gl.uniform3f(
        this.uContrast.u_baseBot!,
        this.tokens.baseBot[0],
        this.tokens.baseBot[1],
        this.tokens.baseBot[2],
      )
      gl.uniform1f(this.uContrast.u_boostOn!, scene.boostBg ? 1.0 : 0.0)
      gl.uniform1f(this.uContrast.u_contrast!, scene.refractContrast)
      gl.uniform1f(this.uContrast.u_dayMix!, scene.dayMix)
      gl.uniform1f(this.uContrast.u_dayLumCeil!, scene.dayLuminanceCeiling)
      gl.uniform1f(this.uContrast.u_isExternal!, activeSlot ? 1.0 : 0.0)
      gl.bindVertexArray(this.emptyVao)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.bindTexture(gl.TEXTURE_2D, bank.refract.tex)
      if (dynamicVideoFrame) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      } else {
        gl.texParameteri(
          gl.TEXTURE_2D,
          gl.TEXTURE_MIN_FILTER,
          gl.LINEAR_MIPMAP_LINEAR,
        )
        gl.generateMipmap(gl.TEXTURE_2D)
      }
      gl.bindTexture(gl.TEXTURE_2D, null)
    }

    // 2) Wiped / Clean graded backdrop + Soft Focus permanent shallow-DOF floor
    // Keep bank.wiped softness strictly a function of glassClarity (never stepping on
    // wantRainLayers / effClear) so FS_COMPOSITE's mix(bgFoggy, bgWiped, clearReveal)
    // glides continuously across the entire Rain <-> Clear transition with zero pops.
    const blur = Math.max(0.15, scene.bgBlur)
    let proceduralWipedRadius = 0
    let proceduralWipedVeil = 0

    if (activeSlot) {
      let clearSoftness = 0
      if (clarity < 0.985) {
        const t = clamp01((0.985 - clarity) / (0.985 - 0.7))
        clearSoftness = blur * 0.42 * Math.pow(t, 1.5)
      }
      this.drawGradedExternal(bank.wiped, activeSlot, false, scrimAmt, scene)
      if (clearSoftness > 0.01) {
        this.runSeparableBlur(bank.wiped, bank.wiped, clearSoftness, 0.0, scene.dayMix)
      }
    } else if (waitingForInitialImage) {
      // Initial 4K WebP plate is still decoding locally (~15-90ms): paint a 2ms theme
      // gradient placeholder and skip lazy-compiling FS_BG_BASE altogether.
      this.drawPlaceholderGradient(bank.foggy, scene)
      this.blendTargets(bank.foggy, bank.foggy, bank.wiped, 0.0)
    } else {
      // Soft Focus (procedural) renders purely as a painterly shallow-DOF light field
      // on lightweight 360p/270p bank.foggy: even at Clear + 100% clarity it maintains a
      // velvety out-of-focus floor slightly clearer than Rain mist, while keeping glass
      // clarity (0% -> 100%) and Rain <-> Clear mist evaporation smoothly responsive.
      this.drawProceduralBaseAndBokeh(
        bank.foggy,
        false,
        scrimAmt,
        bgBright * 1.1,
        scene,
        0.0,
      )
      proceduralWipedRadius = blur * (2.08 + 0.52 * Math.pow(1.0 - clarity, 0.72))
      proceduralWipedVeil = 0.018 * Math.pow(1.0 - clarity, 1.1)
      this.runSeparableBlur(
        bank.foggy,
        bank.foggy,
        proceduralWipedRadius * 0.62,
        0.0,
        scene.dayMix,
      )
      this.runSeparableBlur(
        bank.foggy,
        bank.foggy,
        proceduralWipedRadius * 0.785,
        proceduralWipedVeil,
        scene.dayMix,
      )
      this.blendTargets(bank.foggy, bank.foggy, bank.wiped, 0.0)
    }

    // 3) Frosted rain-mist pane backdrop (also powers low-clarity frosted glass in Clear mode)
    if (wantFoggyLayer) {
      const frostBoost =
        clarity < 0.85 ? 1.0 + ((0.85 - clarity) / 0.85) * 0.38 : 1.0
      const veilAmt =
        Math.min(0.056, 0.04 * Math.min(1.5, blur)) * frostBoost
      if (waitingForInitialImage) {
        // Placeholder gradient is already smooth; no redundant blur passes needed.
      } else if (!activeSlot) {
        // bank.foggy already carries proceduralWipedRadius; add exact quadrature delta
        // to reach full Rain/frosted softness without redundant passes or ringing.
        const targetFogRadius = blur * 2.72 * frostBoost
        const extraFogRadius = Math.sqrt(
          Math.max(
            0.16,
            targetFogRadius * targetFogRadius -
              proceduralWipedRadius * proceduralWipedRadius,
          ),
        )
        const extraVeil = Math.max(0, veilAmt - proceduralWipedVeil)
        if (extraFogRadius > blur * 1.95) {
          this.runSeparableBlur(
            bank.foggy,
            bank.foggy,
            extraFogRadius * 0.62,
            0.0,
            scene.dayMix,
          )
          this.runSeparableBlur(
            bank.foggy,
            bank.foggy,
            extraFogRadius * 0.785,
            extraVeil,
            scene.dayMix,
          )
        } else {
          this.runSeparableBlur(
            bank.foggy,
            bank.foggy,
            extraFogRadius,
            extraVeil,
            scene.dayMix,
          )
        }
      } else if (dynamicVideoFrame && scene.qualityTier === 'low') {
        this.runSeparableBlur(
          bank.wiped,
          bank.foggy,
          blur * 1.72 * frostBoost,
          veilAmt,
          scene.dayMix,
        )
      } else {
        this.runSeparableBlur(
          bank.wiped,
          bank.foggy,
          blur * 1.48 * frostBoost,
          0.0,
          scene.dayMix,
        )
        this.runSeparableBlur(
          bank.foggy,
          bank.foggy,
          blur * 1.84 * frostBoost,
          veilAmt,
          scene.dayMix,
        )
      }
      bank.hasFoggyLayer = true
    } else {
      bank.hasFoggyLayer = false
    }
    bank.hasRainLayers = wantRainLayers

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindVertexArray(null)
    this.hasBakedOnce = true
    return resolved
  }

  private blendTargets(
    a: FboTarget,
    b: FboTarget,
    dst: FboTarget,
    mixFactor: number,
  ): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
    gl.viewport(0, 0, dst.w, dst.h)
    gl.disable(gl.BLEND)

    gl.useProgram(this.progCrossfade)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, a.tex)
    gl.uniform1i(this.uCrossfade.u_texA!, 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, b.tex)
    gl.uniform1i(this.uCrossfade.u_texB!, 1)
    gl.uniform1f(this.uCrossfade.u_mix!, mixFactor)

    gl.bindVertexArray(this.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  private renderCrossFade(
    mixFactor: number,
    wantFoggy: boolean,
    wantRefract: boolean,
  ): void {
    if (!this.prevBank || !this.activeBank || !this.blendBank) return
    const gl = this.gl
    this.blendTargets(
      this.prevBank.wiped,
      this.activeBank.wiped,
      this.blendBank.wiped,
      mixFactor,
    )
    if (wantFoggy) {
      const prevFoggy = this.prevBank.hasFoggyLayer
        ? this.prevBank.foggy
        : this.prevBank.wiped
      const activeFoggy = this.activeBank.hasFoggyLayer
        ? this.activeBank.foggy
        : this.activeBank.wiped
      this.blendTargets(
        prevFoggy,
        activeFoggy,
        this.blendBank.foggy,
        mixFactor,
      )
      this.blendBank.hasFoggyLayer = true
    } else {
      this.blendBank.hasFoggyLayer = false
    }
    if (wantRefract) {
      const prevRefract = this.prevBank.hasRainLayers
        ? this.prevBank.refract
        : this.prevBank.wiped
      const activeRefract = this.activeBank.hasRainLayers
        ? this.activeBank.refract
        : this.activeBank.wiped

      this.blendTargets(
        prevRefract,
        activeRefract,
        this.blendBank.refract,
        mixFactor,
      )
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.bindTexture(gl.TEXTURE_2D, this.blendBank.refract.tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.bindTexture(gl.TEXTURE_2D, null)
      this.blendBank.hasRainLayers = true
    } else {
      this.blendBank.hasRainLayers = false
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindVertexArray(null)
  }

  /**
   * Zero-copy role-pointer swap prevBank <-> activeBank (ownership stays in allocatedBanks),
   * bakes the new scene into activeBank, and starts a smooth low-resolution cross-fade.
   */
  beginCrossFade(
    durationSec: number,
    scene: BackdropEnvironmentState,
  ): BackdropSourceKind {
    this.lastDayMix = scene.dayMix
    this.lastScene = scene
    if (!this.activeBank || !this.prevBank) return 'procedural'
    if (
      !this.hasBakedOnce ||
      scene.reducedMotion ||
      scene.qualityTier === 'static' ||
      durationSec <= 0.01
    ) {
      this.fadeActive = false
      this.fadeElapsed = 0
      this.fadeDuration = 0
      return this.bakeIntoBank(this.activeBank, scene, false)
    }

    // If a fade was already mid-flight, capture current blended frame as prevBank by swapping role pointers
    if (this.fadeActive && this.blendBank) {
      const oldPrev = this.prevBank
      this.prevBank = this.blendBank
      this.blendBank = oldPrev
    } else {
      const oldActive = this.activeBank
      this.activeBank = this.prevBank
      this.prevBank = oldActive
    }

    const resolved = this.bakeIntoBank(this.activeBank, scene, false)
    this.fadeElapsed = 0
    this.fadeDuration = durationSec
    this.fadeActive = true
    const wantRain = scene.rainEnabled && scene.clearMix < 0.995
    const wantFoggy = wantRain || clamp01(scene.glassClarity ?? 0.85) < 0.72
    this.renderCrossFade(0, wantFoggy, wantRain)
    return resolved
  }

  bake(scene: BackdropEnvironmentState): BackdropSourceKind {
    this.lastDayMix = scene.dayMix
    this.lastScene = scene
    if (!this.activeBank) return 'procedural'
    this.videoFrozenStatic = scene.reducedMotion || scene.qualityTier === 'static'
    this.syncVideoPlayback()
    this.fadeActive = false
    return this.bakeIntoBank(this.activeBank, scene, false)
  }

  update(
    nowMs: number,
    dtSec: number,
    scene: BackdropEnvironmentState,
  ): boolean {
    this.lastDayMix = scene.dayMix
    this.lastScene = scene
    if (!this.activeBank) return false
    const wantFrozen = scene.reducedMotion || scene.qualityTier === 'static'
    if (wantFrozen !== this.videoFrozenStatic) {
      this.videoFrozenStatic = wantFrozen
      this.syncVideoPlayback()
    }

    let updated = false
    const wantRainLayers = scene.rainEnabled && scene.clearMix < 0.995
    const wantFoggyLayer =
      wantRainLayers || clamp01(scene.glassClarity ?? 0.85) < 0.72

    // 0. If transitioning into Rain or low-clarity frosted mode and activeBank lacks required passes, bake immediately
    if (
      (wantRainLayers && !this.activeBank.hasRainLayers) ||
      (wantFoggyLayer && !this.activeBank.hasFoggyLayer)
    ) {
      this.bakeIntoBank(this.activeBank, scene, false)
      updated = true
    }

    // 1. Dynamic video frame ingestion throttled to targetFps (default 20fps)
    if (
      this.spec.kind === 'video' &&
      this.videoEl &&
      !this.hidden &&
      !this.videoFrozenStatic &&
      this.videoEl.readyState >= 2
    ) {
      const targetIntervalMs =
        1000 / Math.max(10, Math.min(30, this.spec.videoTargetFps ?? DEFAULT_VIDEO_TARGET_FPS))
      const elapsedSinceSample = nowMs - this.videoLastSampleMs
      const hasNewFrame =
        this.videoFramePending ||
        Math.abs(this.videoEl.currentTime - this.videoLastMediaTime) > 0.001

      if (elapsedSinceSample >= targetIntervalMs && hasNewFrame) {
        this.videoFramePending = false
        this.videoLastSampleMs = nowMs
        this.videoLastMediaTime = this.videoEl.currentTime
        if (this.uploadTextureElement(this.extVideo, this.videoEl, true)) {
          this.bakeIntoBank(this.activeBank, scene, true)
          updated = true
        }
      }
    } else if (
      this._resolvedKind === 'procedural' &&
      !wantFrozen &&
      !this.fadeActive &&
      !(this.spec.kind === 'image' && this.isSelectedImagePending())
    ) {
      // 2. Smooth featherlight Soft Focus motion cadence (always shaded on 360p/270p):
      // ~30fps during active Rain <-> Clear transitions so sky/clouds match glass drying
      // frame-for-frame, settling to ~25fps in steady state with negligible GPU load.
      this.cloudBakeAccum += dtSec
      const effClearNow = scene.rainEnabled ? scene.clearMix : 1.0
      const weatherTransitioning =
        scene.rainEnabled && effClearNow > 0.005 && effClearNow < 0.995
      const interval = weatherTransitioning ? 0.032 : 0.04
      if (this.cloudBakeAccum >= interval) {
        this.cloudBakeAccum = 0
        this.bakeIntoBank(this.activeBank, scene, false)
        updated = true
      }
    }

    // 3. Active low-resolution cross-fade progression
    if (this.fadeActive) {
      this.fadeElapsed += Math.max(0, dtSec)
      const rawT = clamp01(this.fadeElapsed / Math.max(0.05, this.fadeDuration))
      const smoothT = rawT * rawT * (3.0 - 2.0 * rawT)
      if (rawT >= 1.0) {
        this.fadeActive = false
        this.fadeElapsed = 0
        this.fadeDuration = 0
      } else {
        this.renderCrossFade(smoothT, wantFoggyLayer, wantRainLayers)
      }
      updated = true
    }

    return updated
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden
    this.syncVideoPlayback()
  }

  /**
   * Immediately halts video playback and pending video frame callbacks when
   * WebGL2 context is lost so background decoding stops cleanly.
   */
  onContextLost(): void {
    this.contextLost = true
    this.cancelVideoFrameWatch()
    const video = this.videoEl
    if (video && !video.paused) {
      try {
        video.pause()
      } catch {
        // Ignore mock or detached element pause errors.
      }
    }
  }

  getTextures(): BackdropTextures | null {
    const bank =
      this.fadeActive && this.blendBank ? this.blendBank : this.activeBank
    if (!bank) return null
    return {
      foggy: bank.hasFoggyLayer ? bank.foggy.tex : bank.wiped.tex,
      wiped: bank.wiped.tex,
      refract: bank.hasRainLayers ? bank.refract.tex : bank.wiped.tex,
    }
  }

  destroy(): void {
    this.destroyed = true
    this.releaseVideoElement()

    const gl = this.gl
    destroyFboTarget(gl, this.bgRefractRaw)
    destroyFboTarget(gl, this.bgTemp)
    destroyFboTarget(gl, this.wipedTemp)
    for (const bank of this.allocatedBanks) {
      this.destroyBank(bank)
    }
    this.allocatedBanks = []
    this.bgRefractRaw = null
    this.bgTemp = null
    this.wipedTemp = null
    this.blendBank = null
    this.activeBank = null
    this.prevBank = null

    for (const slot of [
      this.extScene,
      this.extNight,
      this.extDay,
      this.extCustom,
      this.extVideo,
    ]) {
      slot.loadToken += 1
      slot.ready = false
      slot.loading = false
      if (slot.tex) {
        gl.deleteTexture(slot.tex)
        slot.tex = null
      }
    }

    for (const prog of [
      this.progBgBase,
      this.progPlaceholder,
      this.progTonalGrade,
      this.progBokeh,
      this.progContrast,
      this.progGauss,
      this.progCrossfade,
    ]) {
      if (prog) gl.deleteProgram(prog)
    }
    this.progBgBase = null
    this.progPlaceholder = null
    this.progTonalGrade = null
    this.progBokeh = null
    this.progContrast = null
    this.progGauss = null
    this.progCrossfade = null

    if (this.bokehInstVbo) gl.deleteBuffer(this.bokehInstVbo)
    if (this.refractInstVbo) gl.deleteBuffer(this.refractInstVbo)
    if (this.bokehVao) gl.deleteVertexArray(this.bokehVao)
    if (this.refractVao) gl.deleteVertexArray(this.refractVao)
    this.bokehInstVbo = null
    this.refractInstVbo = null
    this.bokehVao = null
    this.refractVao = null
  }
}
