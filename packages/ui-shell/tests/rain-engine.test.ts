import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { APSIS_BOKEH_DOTS } from '../src/client/shell/bokeh.js'
import {
  ApsisRainGlassCanvas,
  createWindowEnvironmentStore,
  DEFAULT_BACKDROP_BASE_URL,
  DEFAULT_THEME_BACKDROP_TOKENS,
  FIXED_PHYSICS,
  FS_BG_BASE,
  FS_BOKEH,
  FS_COMPOSITE,
  FS_CONTRAST_LIFT,
  FS_COPY,
  FS_CROSSFADE,
  FS_DROP,
  FS_GAUSSIAN,
  FS_MICRO_FADE,
  FS_STAMP,
  FS_TONAL_GRADE,
  FS_TRAIL_DECAY,
  generateBokehData,
  generateRefractLights,
  MAX_DROPS,
  parseCssColorToTuple,
  PRESET_BY_REGIME,
  PRESETS,
  RainEngineController,
  RainRenderer,
  RainSimulation,
  resolveBackdropPresetPlateUrl,
  resolveBackdropPresetUrls,
  runPhysicsAudit,
  sampleWeatherCurve,
  SurfaceField,
  UnifiedBackdropProvider,
  VS_BOKEH,
  VS_DROP,
  VS_FULLSCREEN,
  VS_STAMP,
  WeatherEngine,
  type BackdropEnvironmentState,
} from '../src/client/home/rain/index.js'

describe('rain-engine deterministic generators and surface field', () => {
  it('matches shell/bokeh.ts seed=11 coordinates verbatim and generates 136 refract lights', () => {
    const bokeh = generateBokehData(11)
    expect(bokeh).toHaveLength(90)
    expect(APSIS_BOKEH_DOTS).toHaveLength(90)

    for (let i = 0; i < 90; i++) {
      const a = bokeh[i]!
      const b = APSIS_BOKEH_DOTS[i]!
      expect(a.x).toBeCloseTo(b.leftPct / 100, 10)
      expect(a.y).toBeCloseTo(b.topPct / 100, 10)
      expect(a.size).toBeCloseTo(b.sizePx, 10)
      expect(a.colorIdx).toBe(b.colorIndex)
      expect(a.opacity).toBeCloseTo(b.opacity, 10)
      expect(a.blur).toBeCloseTo(b.blurPx, 10)
    }

    const refractA = generateRefractLights(11)
    const refractB = generateRefractLights(11)
    expect(refractA).toHaveLength(136)
    expect(refractA).toEqual(refractB)
  })

  it('keeps SurfaceField mu within physical hysteresis band and decays wet channels monotonically', () => {
    const field = new SurfaceField(192, 108, 409)
    let minMu = Number.POSITIVE_INFINITY
    let maxMu = Number.NEGATIVE_INFINITY
    for (let i = 0; i < field.mu.length; i++) {
      const m = field.mu[i]!
      if (m < minMu) minMu = m
      if (m > maxMu) maxMu = m
    }
    expect(minMu).toBeGreaterThanOrEqual(0.28)
    expect(maxMu).toBeLessThanOrEqual(2.73)

    field.stampWetSegment(0.5, 0.2, 0.5, 0.4, 0.015, 0.015, 0.9)
    const sample = { mu: 0, wet: 0, pinSite: 0, gradX: 0, wetGradX: 0 }
    field.sample(0.5, 0.3, sample)
    expect(sample.wet).toBeGreaterThan(0.5)
    const wetBefore = sample.wet

    field.decayWet(10, 1.0)
    field.sample(0.5, 0.3, sample)
    expect(sample.wet).toBeLessThan(wetBefore)
    expect(sample.wet).toBeGreaterThan(0)

    field.decayWet(60, 1.0)
    field.sample(0.5, 0.3, sample)
    expect(sample.wet).toBe(0)
  })

  it('produces bit-for-bit identical simulation state for identical seeds', () => {
    const simA = new RainSimulation(1360, 860, 20261201)
    const simB = new RainSimulation(1360, 860, 20261201)
    const params = PRESETS[3]

    for (let step = 0; step < 300; step++) {
      simA.step(1 / 60, params, false, true)
      simB.step(1 / 60, params, false, true)
    }

    expect(simA.activeCount).toBe(simB.activeCount)
    expect(simA.dropInstanceCount).toBe(simB.dropInstanceCount)
    expect(simA.stats.merges).toBe(simB.stats.merges)
    expect(simA.stats.volShedTotal).toBe(simB.stats.volShedTotal)
    expect(
      Array.from(simA.dropInstanceData.subarray(0, simA.dropInstanceCount * 12)),
    ).toEqual(
      Array.from(simB.dropInstanceData.subarray(0, simB.dropInstanceCount * 12)),
    )
  })
})

describe('rain-engine §6 physical invariants across presets', () => {
  const presetCases = [
    { name: 'drizzle', id: 1 as const },
    { name: 'moderate', id: 2 as const },
    { name: 'shower', id: 3 as const },
    { name: 'squall', id: 4 as const },
  ]

  for (const { name, id } of presetCases) {
    it(`preserves all measurable §6 physical invariants in ${name} (preset ${id})`, () => {
      const audit = runPhysicsAudit({
        durationSec: 45,
        presetId: id,
        width: 2560,
        height: 1440,
        seed: 991128 + id * 31,
      })

      // Hard physical red lines: strictly 0
      expect(audit.upwardNonMergeMoves).toBe(0)
      expect(audit.internalUpwardSteps).toBe(0)
      expect(audit.stationaryShrinkSteps).toBe(0)
      expect(audit.rapidShrink12To4In3s).toBe(0)
      expect(audit.persistentOverlapRunsOver200ms).toBe(0)
      expect(audit.burrSamples).toBe(0)
      expect(audit.maxBurrsInFrame).toBe(0)

      // Drop size ceiling & volume conservation
      expect(audit.radiusQuantiles.max).toBeLessThanOrEqual(24.0)
      if (audit.volShedTotal > 0) {
        expect(audit.trailVolWithLiveBudgetRatio).toBeGreaterThanOrEqual(0.85)
      }
      if (audit.trailGapCount >= 10) {
        expect(audit.trailSpacingCV).toBeGreaterThanOrEqual(0.35)
      }
    }, 20_000)
  }

  it('maintains restrained large-drop poise and zero ceiling-speed lock', () => {
    const sim = new RainSimulation(2560, 1440, 20261128)
    sim.setLayoutMetrics(704, 1.0)
    const params = PRESET_BY_REGIME.shower
    const dt = 1 / 60

    // Warm up 15s to steady state
    for (let i = 0; i < 900; i++) {
      sim.step(dt, params, false, true)
    }

    let sumLarge = 0
    let sumLargeMoving = 0
    let sumMoving = 0
    let sumCeiling = 0
    const samples = 60

    for (let s = 0; s < samples; s++) {
      for (let k = 0; k < 10; k++) {
        sim.step(dt, params, false, true)
      }
      const snap = sim.getSpeedSnapshot(params)
      sumLarge += snap.largeTotal
      sumLargeMoving += snap.largeMoving
      sumMoving += snap.mainSlow + snap.mainMid + snap.mainFast
      sumCeiling += snap.mainCeiling
    }

    expect(sumLarge).toBeGreaterThan(0)
    const largeMovingPct = sumLargeMoving / sumLarge
    // §6.1 #2: large drops in shower stay poised rather than all sliding off at once (< 55% red line)
    expect(largeMovingPct).toBeLessThan(0.55)
    // §6.1 #4: ceiling cruise strictly < 1%
    const ceilingPct = sumMoving > 0 ? sumCeiling / sumMoving : 0
    expect(ceilingPct).toBeLessThan(0.01)
  }, 20_000)

  it('scales active drop density proportionally by viewport area while keeping CSS pixel radii invariant', () => {
    const bigSim = new RainSimulation(2560, 1440, 771122)
    const smallSim = new RainSimulation(1280, 720, 771122)
    const params = PRESET_BY_REGIME.shower
    const dt = 1 / 60

    for (let i = 0; i < 600; i++) {
      bigSim.step(dt, params, false, true)
      smallSim.step(dt, params, false, true)
    }

    const bigDensityPerMP = bigSim.activeCount / ((2560 * 1440) / 1e6)
    const smallDensityPerMP = smallSim.activeCount / ((1280 * 720) / 1e6)
    expect(bigDensityPerMP).toBeGreaterThan(100)
    expect(smallDensityPerMP).toBeGreaterThan(100)
    expect(Math.abs(bigDensityPerMP - smallDensityPerMP) / bigDensityPerMP).toBeLessThan(0.35)

    const bigQ = bigSim.getRadiusQuantiles()
    const smallQ = smallSim.getRadiusQuantiles()
    expect(bigQ.max).toBeLessThanOrEqual(24.0)
    expect(smallQ.max).toBeLessThanOrEqual(24.0)
    expect(Math.abs(bigQ.p50 - smallQ.p50)).toBeLessThan(2.5)
  }, 20_000)
})

describe('rain-engine WeatherEngine slew limits and Clear drying', () => {
  it('enforces <=0.38/min normal and <=0.56/min squall slew limits with zero squall<->lull jumps across 5 seeds', () => {
    const seeds = [101, 20261128, 77777, 999991, 424242]
    for (const seed of seeds) {
      const curve = sampleWeatherCurve(1800, 1, seed, 'shower')
      expect(curve.maxSlewNormalPerMin).toBeLessThanOrEqual(0.38)
      expect(curve.maxSlewSquallPerMin).toBeLessThanOrEqual(0.56)
      expect(curve.directSquallLullJumps).toBe(0)
    }

    // Deterministic repeatability
    const a = sampleWeatherCurve(600, 1, 20261128, 'shower')
    const b = sampleWeatherCurve(600, 1, 20261128, 'shower')
    expect(a).toEqual(b)
  })

  it('smoothly dries to zero intensity and microDensity in Clear mode and resumes cleanly in Rain mode', () => {
    const engine = new WeatherEngine(20261128, 'shower')
    const initial = engine.getSnapshot()
    expect(initial.weatherKind).toBe('rain')
    expect(initial.intensity).toBeGreaterThan(0.7)
    expect(initial.params.microDensity).toBeGreaterThan(1.0)

    // Trigger smooth Clear drying
    engine.setWeatherKind('clear', false)
    const after1s = engine.step(1.0)
    expect(after1s.weatherKind).toBe('clear')
    expect(after1s.intensity).toBeLessThan(initial.intensity)
    expect(after1s.intensity).toBeGreaterThan(0.1)

    // After 12s, microDensity crosses below 0.36 so FS_MICRO_FADE evaporates condensation
    const after12s = engine.step(11.0)
    expect(after12s.params.microDensity).toBeLessThan(0.36)
    expect(after12s.clearProgress).toBeGreaterThan(0.9)

    // After 35s total, pane is completely dry
    const after35s = engine.step(23.0)
    expect(after35s.intensity).toBeLessThan(0.001)
    expect(after35s.params.rainRate).toBe(0)
    expect(after35s.params.topFeedRate).toBe(0)
    expect(after35s.params.microDensity).toBe(0)
    expect(after35s.params.streakDensity).toBe(0)

    // Immediate Clear settles on step 0
    const immEngine = new WeatherEngine(20261128, 'squall')
    const immClear = immEngine.setWeatherKind('clear', true)
    expect(immClear.clearProgress).toBe(1)
    expect(immClear.intensity).toBe(0)
    expect(immClear.params.rainRate).toBe(0)
    expect(immClear.params.microDensity).toBe(0)

    // Verify RainSimulation obeys zero-spawn drying without anti-gravity artifacts
    const sim = new RainSimulation(1280, 720, 4444)
    const dryParams = {
      ...PRESETS[3],
      ...immClear.params,
    }
    sim.step(1 / 60, PRESETS[3], false, true)
    for (let i = 0; i < 180; i++) {
      sim.step(1 / 60, dryParams, false, true)
    }
    expect(sim.stats.upwardMoves).toBe(0)
    expect(sim.microQueueCount).toBe(0)
    expect(sim.activeCount).toBeLessThanOrEqual(MAX_DROPS)

    // Smooth recovery back to rain
    engine.setWeatherKind('rain', false)
    const resumed = engine.step(8.0)
    expect(resumed.weatherKind).toBe('rain')
    expect(resumed.clearProgress).toBeLessThan(0.05)
    expect(resumed.params.rainRate).toBeGreaterThan(0.5)
    expect(resumed.params.microDensity).toBeGreaterThan(0.36)
  })
})

describe('rain-engine backdrop presets, token parsing, and SSR safety', () => {
  it('resolves curated built-in backdrop WebP URLs with customizable base path', () => {
    expect(resolveBackdropPresetUrls('city')).toEqual({
      nightUrl: `${DEFAULT_BACKDROP_BASE_URL}/city-night-rain.webp`,
      dayUrl: `${DEFAULT_BACKDROP_BASE_URL}/city-noon-clear.webp`,
    })
    expect(resolveBackdropPresetUrls('city', '/custom-assets/')).toEqual({
      nightUrl: '/custom-assets/city-night-rain.webp',
      dayUrl: '/custom-assets/city-noon-clear.webp',
    })
    expect(resolveBackdropPresetUrls('custom')).toEqual({
      nightUrl: null,
      dayUrl: null,
    })

    // 8-plate full-cycle city matrix
    expect(resolveBackdropPresetPlateUrl('city', 'morning', 'clear')).toBe(
      `${DEFAULT_BACKDROP_BASE_URL}/city-morning-clear.webp`,
    )
    expect(resolveBackdropPresetPlateUrl('city', 'noon', 'rain')).toBe(
      `${DEFAULT_BACKDROP_BASE_URL}/city-noon-rain.webp`,
    )
    expect(resolveBackdropPresetPlateUrl('city', 'evening', 'rain', '/custom/')).toBe(
      '/custom/city-evening-rain.webp',
    )
    expect(resolveBackdropPresetPlateUrl('city', 'night', 'clear')).toBe(
      `${DEFAULT_BACKDROP_BASE_URL}/city-night-clear.webp`,
    )
    expect(resolveBackdropPresetPlateUrl('custom', 'evening', 'rain')).toBeNull()
    expect(resolveBackdropPresetPlateUrl('city', undefined, 'rain')).toBeNull()
  })

  it('parses CSS color tuples cleanly without throwing on malformed input', () => {
    const fb = DEFAULT_THEME_BACKDROP_TOKENS.baseMid
    const hexSample = ['#', '2e3440'].join('')
    const parsedHex = parseCssColorToTuple(hexSample, fb)
    expect(parsedHex[0]).toBeCloseTo(0x2e / 255, 4)
    expect(parsedHex[1]).toBeCloseTo(0x34 / 255, 4)
    expect(parsedHex[2]).toBeCloseTo(0x40 / 255, 4)
    expect(parsedHex[3]).toBe(1)

    const rgbaSample = ['rgba', '(136, 192, 208, 0.5)'].join('')
    const parsedRgba = parseCssColorToTuple(rgbaSample, fb)
    expect(parsedRgba[0]).toBeCloseTo(136 / 255, 4)
    expect(parsedRgba[1]).toBeCloseTo(192 / 255, 4)
    expect(parsedRgba[2]).toBeCloseTo(208 / 255, 4)
    expect(parsedRgba[3]).toBeCloseTo(0.5, 4)

    expect(parseCssColorToTuple('not-a-color', fb)).toEqual([...fb])
    expect(FIXED_PHYSICS.minR).toBe(3.0)
  })

  it('renders ApsisRainGlassCanvas host safely during SSR without requiring WebGL2', () => {
    const store = createWindowEnvironmentStore({
      storage: null,
      now: () => new Date(2026, 11, 1, 21, 0, 0).getTime(),
      seed: 12345,
    })
    const html = renderToStaticMarkup(
      createElement(ApsisRainGlassCanvas, {
        environmentStore: store,
      }),
    )
    expect(html).toContain('data-apsis-rain-canvas="true"')
    expect(html).toContain('data-rain-enabled="true"')
    expect(html).toContain('data-backdrop-source="image"')
    expect(html).toContain('data-time-of-day="night"')
    expect(html).toContain('data-weather-kind="rain"')
    store.dispose()
  })
})

interface MockWebGL2Options {
  readonly maxTextureSize?: number
  readonly enableTimerExt?: boolean
}

function createMockWebGL2Tracker(
  rendererName = 'Mock GPU',
  cssW = 1360,
  cssH = 860,
  options: MockWebGL2Options = {},
) {
  let nextId = 1
  const liveTextures = new Set<number>()
  const liveFramebuffers = new Set<number>()
  const livePrograms = new Set<number>()
  const liveBuffers = new Set<number>()
  const liveVaos = new Set<number>()
  const liveQueries = new Set<number>()
  const canvasListeners = new Map<string, Set<EventListener>>()
  const texImage2DCalls: Array<{
    readonly args: unknown[]
    readonly width: number
    readonly height: number
  }> = []
  const uniformValues = new Map<string, number[]>()
  const bgBaseDraws: Array<{
    readonly w: number
    readonly h: number
    readonly detailLevel: number
    readonly phaseWeights: readonly number[]
    readonly tintStrength: number
    readonly glassClarity: number
    readonly refractMode: number
  }> = []
  let currentViewport: readonly [number, number] = [cssW, cssH]
  let bokehDraws = 0
  let doubleDeletes = 0
  let currentFbo: { id: number } | null = null
  let defaultFramebufferDraws = 0
  let offscreenDraws = 0
  let framebufferComplete = true
  let failNextFboAfter = -1
  let fboCheckCount = 0
  let nextGlError = 0
  let errorOnNextTexImage2D = 0
  let queryResultsAvailable = false
  let queryResultNs = 4_200_000
  let queriesCreated = 0
  let loseContextCount = 0

  const maxTextureSize = options.maxTextureSize ?? 4096

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    TEXTURE4: 0x84c4,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA16F: 0x881a,
    RED: 0x1903,
    R8: 0x8229,
    UNSIGNED_BYTE: 0x1401,
    HALF_FLOAT: 0x140b,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    COLOR_BUFFER_BIT: 0x4000,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    BLEND: 0x0be2,
    FUNC_ADD: 0x8006,
    MAX: 0x8008,
    ZERO: 0,
    ONE: 1,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ONE_MINUS_DST_COLOR: 0x0307,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    RENDERER: 0x1f01,
    MAX_TEXTURE_SIZE: 0x0d33,
    NO_ERROR: 0,
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,

    getExtension: (name: string) => {
      if (name === 'WEBGL_debug_renderer_info') {
        return { UNMASKED_RENDERER_WEBGL: 0x9246 }
      }
      if (name === 'WEBGL_lose_context') {
        return {
          loseContext: () => {
            loseContextCount++
          },
        }
      }
      if (name === 'EXT_disjoint_timer_query_webgl2' && options.enableTimerExt) {
        return {
          TIME_ELAPSED_EXT: 0x88bf,
          GPU_DISJOINT_EXT: 0x8fbb,
        }
      }
      return null
    },
    getParameter: (pname: number) => {
      if (pname === 0x9246 || pname === 0x1f01) return rendererName
      if (pname === 0x0d33) return maxTextureSize
      if (pname === 0x8fbb) return false
      return 0
    },
    getError: () => {
      const err = nextGlError
      nextGlError = 0
      return err
    },

    createQuery: () => {
      const id = nextId++
      liveQueries.add(id)
      queriesCreated++
      return { id }
    },
    deleteQuery: (q: { id: number } | null) => {
      if (!q) return
      if (!liveQueries.delete(q.id)) doubleDeletes++
    },
    beginQuery: () => {},
    endQuery: () => {},
    getQueryParameter: (_q: { id: number }, pname: number) => {
      if (pname === 0x8867) return queryResultsAvailable
      if (pname === 0x8866) return queryResultNs
      return 0
    },

    createShader: () => ({ id: nextId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},

    createProgram: () => {
      const id = nextId++
      livePrograms.add(id)
      return { id }
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: { id: number } | null) => {
      if (!p) return
      if (!livePrograms.delete(p.id)) doubleDeletes++
    },
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    useProgram: () => {},

    createTexture: () => {
      const id = nextId++
      liveTextures.add(id)
      return { id }
    },
    deleteTexture: (t: { id: number } | null) => {
      if (!t) return
      if (!liveTextures.delete(t.id)) doubleDeletes++
    },
    bindTexture: () => {},
    activeTexture: () => {},
    texParameteri: () => {},
    texImage2D: (...args: unknown[]) => {
      let width = 0
      let height = 0
      if (typeof args[3] === 'number' && typeof args[4] === 'number') {
        width = args[3]
        height = args[4]
      } else if (args[5] && typeof args[5] === 'object') {
        const src = args[5] as {
          naturalWidth?: number
          naturalHeight?: number
          videoWidth?: number
          videoHeight?: number
          width?: number
          height?: number
        }
        width = src.videoWidth || src.naturalWidth || src.width || 0
        height = src.videoHeight || src.naturalHeight || src.height || 0
      }
      texImage2DCalls.push({ args, width, height })
      if (errorOnNextTexImage2D !== 0) {
        nextGlError = errorOnNextTexImage2D
        errorOnNextTexImage2D = 0
      }
    },
    texSubImage2D: () => {},
    pixelStorei: () => {},
    generateMipmap: () => {},

    createFramebuffer: () => {
      const id = nextId++
      liveFramebuffers.add(id)
      return { id }
    },
    deleteFramebuffer: (f: { id: number } | null) => {
      if (!f) return
      if (!liveFramebuffers.delete(f.id)) doubleDeletes++
    },
    bindFramebuffer: (_target: number, fbo: { id: number } | null) => {
      currentFbo = fbo
    },
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => {
      const idx = fboCheckCount++
      if (!framebufferComplete) return 0x8cd6
      if (failNextFboAfter >= 0 && idx >= failNextFboAfter) return 0x8cd6
      return 0x8cd5
    },

    createBuffer: () => {
      const id = nextId++
      liveBuffers.add(id)
      return { id }
    },
    deleteBuffer: (b: { id: number } | null) => {
      if (!b) return
      if (!liveBuffers.delete(b.id)) doubleDeletes++
    },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},

    createVertexArray: () => {
      const id = nextId++
      liveVaos.add(id)
      return { id }
    },
    deleteVertexArray: (v: { id: number } | null) => {
      if (!v) return
      if (!liveVaos.delete(v.id)) doubleDeletes++
    },
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},

    viewport: (_x: number, _y: number, w: number, h: number) => {
      currentViewport = [w, h]
    },
    clearColor: () => {},
    clear: () => {},
    disable: () => {},
    enable: () => {},
    blendEquation: () => {},
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    uniform1i: () => {},
    uniform1f: (loc: { name?: string } | null, v: number) => {
      if (loc?.name) uniformValues.set(loc.name, [v])
    },
    uniform2f: (loc: { name?: string } | null, a: number, b: number) => {
      if (loc?.name) uniformValues.set(loc.name, [a, b])
    },
    uniform3f: (loc: { name?: string } | null, a: number, b: number, c: number) => {
      if (loc?.name) uniformValues.set(loc.name, [a, b, c])
    },
    uniform4f: (
      loc: { name?: string } | null,
      a: number,
      b: number,
      c: number,
      d: number,
    ) => {
      if (loc?.name) uniformValues.set(loc.name, [a, b, c, d])
    },
    drawArrays: () => {
      if (currentFbo === null) {
        defaultFramebufferDraws++
      } else {
        offscreenDraws++
        if (uniformValues.has('u_phaseWeights') && uniformValues.has('u_detailLevel')) {
          bgBaseDraws.push({
            w: currentViewport[0],
            h: currentViewport[1],
            detailLevel: uniformValues.get('u_detailLevel')?.[0] ?? -1,
            phaseWeights: [...(uniformValues.get('u_phaseWeights') ?? [])],
            tintStrength: uniformValues.get('u_tintStrength')?.[0] ?? -1,
            glassClarity: uniformValues.get('u_glassClarity')?.[0] ?? -1,
            refractMode: uniformValues.get('u_refractMode')?.[0] ?? -1,
          })
          uniformValues.delete('u_phaseWeights')
          uniformValues.delete('u_detailLevel')
        }
      }
    },
    drawArraysInstanced: () => {
      if (currentFbo === null) {
        defaultFramebufferDraws++
      } else {
        offscreenDraws++
        bokehDraws++
      }
    },
  } as unknown as WebGL2RenderingContext

  const canvas = {
    width: cssW,
    height: cssH,
    clientWidth: cssW,
    clientHeight: cssH,
    getBoundingClientRect: () => ({
      width: cssW,
      height: cssH,
      left: 0,
      top: 0,
      right: cssW,
      bottom: cssH,
    }),
    getContext: (kind: string) => (kind === 'webgl2' ? gl : null),
    addEventListener: (type: string, fn: EventListener) => {
      let set = canvasListeners.get(type)
      if (!set) {
        set = new Set()
        canvasListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => {
      canvasListeners.get(type)?.delete(fn)
    },
    dispatchEvent: (ev: { type: string; preventDefault?: () => void }) => {
      const set = canvasListeners.get(ev.type)
      if (!set) return true
      for (const fn of [...set]) {
        fn(ev as unknown as Event)
      }
      return true
    },
  } as unknown as HTMLCanvasElement

  return {
    gl,
    canvas,
    liveTextures,
    liveFramebuffers,
    livePrograms,
    liveBuffers,
    liveVaos,
    liveQueries,
    canvasListeners,
    texImage2DCalls,
    bgBaseDraws,
    getBokehDraws: () => bokehDraws,
    resetBokehDraws: () => {
      bokehDraws = 0
    },
    getDoubleDeletes: () => doubleDeletes,
    getCurrentFbo: () => currentFbo,
    getDefaultFramebufferDraws: () => defaultFramebufferDraws,
    getOffscreenDraws: () => offscreenDraws,
    getQueriesCreated: () => queriesCreated,
    getLoseContextCount: () => loseContextCount,
    setFramebufferComplete: (ok: boolean) => {
      framebufferComplete = ok
    },
    setFailFboAfter: (count: number) => {
      failNextFboAfter = count
    },
    setErrorOnNextTexImage2D: (err: number) => {
      errorOnNextTexImage2D = err
    },
    setQueryResultsAvailable: (ready: boolean, ns = 4_200_000) => {
      queryResultsAvailable = ready
      queryResultNs = ns
    },
    resetDrawCounts: () => {
      defaultFramebufferDraws = 0
      offscreenDraws = 0
    },
  }
}

function makeScene(
  overrides: Partial<BackdropEnvironmentState> = {},
): BackdropEnvironmentState {
  return {
    dayMix: 0,
    clearMix: 0,
    rainEnabled: true,
    cloudTime: 18,
    themeTintStrength: 0.5,
    dayLuminanceCeiling: 0.85,
    glassClarity: 0.85,
    boostBg: true,
    bgBlur: 1.18,
    bokehBrightness: 1.36,
    refractContrast: 1.85,
    reducedMotion: false,
    qualityTier: 'high',
    ...overrides,
  }
}

describe('UnifiedBackdropProvider lifecycle and audit regression checks', () => {
  it('frees every allocated FBO and texture with zero leaks or double-deletes across interrupted cross-fades', () => {
    const tracker = createMockWebGL2Tracker()
    const sharedVao = {} as WebGLVertexArrayObject
    const sharedVbo = {} as WebGLBuffer
    const provider = new UnifiedBackdropProvider(
      tracker.gl,
      sharedVao,
      sharedVbo,
    )

    provider.resize(640, 360, 480, 270, 1280, 720)
    provider.bake(makeScene({ dayMix: 0 }))

    // Interrupt an in-flight cross-fade multiple times (swapping activeBank / prevBank / blendBank roles)
    provider.beginCrossFade(2.0, makeScene({ dayMix: 1 }))
    provider.update(100, 0.3, makeScene({ dayMix: 1 }))
    provider.beginCrossFade(2.0, makeScene({ dayMix: 0 }))
    provider.update(200, 0.3, makeScene({ dayMix: 0 }))
    provider.beginCrossFade(2.0, makeScene({ dayMix: 1 }))

    // Resize must destroy every single bank cleanly without leaking or double-deleting
    provider.resize(480, 270, 320, 180, 960, 540)
    expect(tracker.getDoubleDeletes()).toBe(0)
    // 5 external slots + 2 scratch targets (bgRefractRaw, bgTemp) + 3 banks * 3 targets = 16 live textures; 11 live FBOs
    expect(tracker.liveTextures.size).toBe(16)
    expect(tracker.liveFramebuffers.size).toBe(11)

    // Destroy must release 100% of provider-owned WebGL resources
    provider.destroy()
    expect(tracker.getDoubleDeletes()).toBe(0)
    expect(tracker.liveTextures.size).toBe(0)
    expect(tracker.liveFramebuffers.size).toBe(0)
    expect(tracker.livePrograms.size).toBe(0)
    expect(tracker.liveBuffers.size).toBe(0)
    expect(tracker.liveVaos.size).toBe(0)
  })

  it('auto-bakes foggy and refract rain layers on clear -> rain transition without exposing unbaked black textures', () => {
    const tracker = createMockWebGL2Tracker()
    const provider = new UnifiedBackdropProvider(
      tracker.gl,
      {} as WebGLVertexArrayObject,
      {} as WebGLBuffer,
    )

    provider.resize(640, 360, 480, 270, 1280, 720)
    // Boot in Clear mode -> rain layers skipped initially
    provider.bake(makeScene({ clearMix: 1.0, rainEnabled: true }))
    const clearTex = provider.getTextures()
    expect(clearTex).not.toBeNull()
    // While rain layers are unbaked, foggy & refract safely alias wiped rather than uninitialized black FBOs
    expect(clearTex!.foggy).toBe(clearTex!.wiped)
    expect(clearTex!.refract).toBe(clearTex!.wiped)

    // Transition Clear -> Rain: update() detects missing rain layers and bakes foggy + refract immediately
    const didUpdate = provider.update(
      1000,
      0.016,
      makeScene({ clearMix: 0.92, rainEnabled: true }),
    )
    expect(didUpdate).toBe(true)
    const rainTex = provider.getTextures()
    expect(rainTex).not.toBeNull()
    expect(rainTex!.foggy).not.toBe(rainTex!.wiped)
    expect(rainTex!.refract).not.toBe(rainTex!.wiped)

    provider.destroy()
  })

  it('supports adaptive high-res wiped FBO + continuous glassClarity frosting with zero GPU leaks', () => {
    const tracker = createMockWebGL2Tracker()
    const provider = new UnifiedBackdropProvider(
      tracker.gl,
      {} as WebGLVertexArrayObject,
      {} as WebGLBuffer,
    )

    // Compact 360p foggy + high-res 1440p wiped allocates dedicated wipedTemp (17 textures, 12 FBOs)
    provider.resize(640, 360, 480, 270, 2560, 1440, 2560, 1440)
    expect(tracker.liveTextures.size).toBe(17)
    expect(tracker.liveFramebuffers.size).toBe(12)

    // Clear weather at high clarity (1.0 / 0.85): skips foggy frosted layer cleanly
    provider.bake(makeScene({ clearMix: 1.0, rainEnabled: true, glassClarity: 1.0 }))
    const sharpTex = provider.getTextures()!
    expect(sharpTex.foggy).toBe(sharpTex.wiped)
    expect(sharpTex.refract).toBe(sharpTex.wiped)

    provider.bake(makeScene({ clearMix: 1.0, rainEnabled: true, glassClarity: 0.85 }))
    const defaultClearTex = provider.getTextures()!
    expect(defaultClearTex.foggy).toBe(defaultClearTex.wiped)

    // Clear weather at low clarity (0.0): bakes frosted bgFoggy matching rainy glass while keeping refract skipped
    provider.bake(makeScene({ clearMix: 1.0, rainEnabled: true, glassClarity: 0.0 }))
    const frostedClearTex = provider.getTextures()!
    expect(frostedClearTex.foggy).not.toBe(frostedClearTex.wiped)
    expect(frostedClearTex.refract).toBe(frostedClearTex.wiped)

    // Cross-fade in frosted clear mode & destroy with zero leaks or double-deletes
    provider.beginCrossFade(1.2, makeScene({ clearMix: 1.0, dayMix: 1, glassClarity: 0.2 }))
    provider.update(500, 0.4, makeScene({ clearMix: 1.0, dayMix: 1, glassClarity: 0.2 }))
    provider.destroy()
    expect(tracker.getDoubleDeletes()).toBe(0)
    expect(tracker.liveTextures.size).toBe(0)
    expect(tracker.liveFramebuffers.size).toBe(0)
  })

  it('fires onAsyncSourceReady only when the active day/night image plate finishes loading', () => {
    const tracker = createMockWebGL2Tracker()
    const onReady = vi.fn()
    const createdImages: Array<{
      src: string
      naturalWidth: number
      naturalHeight: number
      onload: (() => void) | null
      onerror: (() => void) | null
    }> = []

    const prevImage = globalThis.Image
    class FakeImage {
      src = ''
      crossOrigin = ''
      naturalWidth = 1376
      naturalHeight = 768
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        createdImages.push(this)
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image

    try {
      const provider = new UnifiedBackdropProvider(
        tracker.gl,
        {} as WebGLVertexArrayObject,
        {} as WebGLBuffer,
        { onAsyncSourceReady: onReady },
      )
      provider.resize(640, 360, 480, 270, 1280, 720)
      provider.setExpectedDayMix(0) // Night mode active
      provider.setSourceSpec({ kind: 'image', presetId: 'city' })

      expect(createdImages).toHaveLength(2)
      const nightImg = createdImages.find((img) => img.src.includes('city-night-rain'))!
      const dayImg = createdImages.find((img) => img.src.includes('city-noon-clear'))!

      // Inactive day plate finishes first -> must NOT fire onAsyncSourceReady while night plate is still loading
      dayImg.onload?.()
      expect(onReady).toHaveBeenCalledTimes(0)

      // Active night plate finishes -> fires onAsyncSourceReady exactly once
      nightImg.onload?.()
      expect(onReady).toHaveBeenCalledTimes(1)

      provider.destroy()
    } finally {
      globalThis.Image = prevImage
    }
  })

  it('allocates extScene GPU texture and resolves city 4-phase x 2-weather plates to image mode', () => {
    const tracker = createMockWebGL2Tracker()
    const onReady = vi.fn()
    const createdImages: Array<{
      src: string
      naturalWidth: number
      naturalHeight: number
      onload: (() => void) | null
      onerror: (() => void) | null
    }> = []

    const prevImage = globalThis.Image
    class FakeImage {
      src = ''
      crossOrigin = ''
      naturalWidth = 2560
      naturalHeight = 1440
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        createdImages.push(this)
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image

    try {
      const provider = new UnifiedBackdropProvider(
        tracker.gl,
        {} as WebGLVertexArrayObject,
        {} as WebGLBuffer,
        { onAsyncSourceReady: onReady },
      )
      provider.resize(640, 360, 480, 270, 1280, 720)
      provider.setExpectedDayMix(0.22)
      provider.setSourceSpec({
        kind: 'image',
        presetId: 'city',
        timePhase: 'evening',
        weatherKind: 'rain',
      })

      expect(createdImages).toHaveLength(1)
      expect(createdImages[0]!.src).toBe(
        `${DEFAULT_BACKDROP_BASE_URL}/city-evening-rain.webp`,
      )

      createdImages[0]!.onload?.()
      expect(onReady).toHaveBeenCalledTimes(1)

      const resolved = provider.bake({
        dayMix: 0.22,
        clearMix: 0,
        rainEnabled: true,
        cloudTime: 0,
        themeTintStrength: 0.58,
        dayLuminanceCeiling: 0.62,
        boostBg: true,
        bgBlur: 2.0,
        bokehBrightness: 0.8,
        refractContrast: 1.2,
        reducedMotion: false,
        qualityTier: 'high',
      })
      expect(resolved).toBe('image')
      expect(provider.resolvedKind).toBe('image')

      // Switching phase + weather keeps previous plate ready while loading, then fires onAsyncSourceReady again
      provider.setExpectedDayMix(1.0)
      provider.setSourceSpec({
        kind: 'image',
        presetId: 'city',
        timePhase: 'noon',
        weatherKind: 'clear',
      })
      expect(createdImages).toHaveLength(2)
      expect(createdImages[1]!.src).toBe(
        `${DEFAULT_BACKDROP_BASE_URL}/city-noon-clear.webp`,
      )
      expect(
        provider.bake({
          dayMix: 1.0,
          clearMix: 1,
          rainEnabled: true,
          cloudTime: 0,
          themeTintStrength: 0.58,
          dayLuminanceCeiling: 0.62,
          boostBg: true,
          bgBlur: 2.0,
          bokehBrightness: 0.8,
          refractContrast: 1.2,
          reducedMotion: false,
          qualityTier: 'high',
        }),
      ).toBe('image')

      createdImages[1]!.onload?.()
      expect(onReady).toHaveBeenCalledTimes(2)

      provider.destroy()
      expect(tracker.getDoubleDeletes()).toBe(0)
      expect(tracker.liveTextures.size).toBe(0)
    } finally {
      globalThis.Image = prevImage
    }
  })

  it('updatePersistentLayers runs only offscreen Pass 1 & 2 FBO updates without compositing to default framebuffer', () => {
    const tracker = createMockWebGL2Tracker('Google SwiftShader')
    const renderer = new RainRenderer(tracker.canvas)
    renderer.resize(1360, 860, 1, 'static')

    const sim = new RainSimulation(1360, 860, 2026)
    sim.generateInitialMicroField(PRESETS[2], 600)
    for (let i = 0; i < 20; i++) {
      sim.step(0.032, PRESETS[2], true, true)
    }

    tracker.resetDrawCounts()
    const trailTex = renderer.updatePersistentLayers(
      sim,
      PRESETS[2],
      0.032 * 20,
      { clearMix: 0, rainEnabled: true },
      true,
    )

    expect(trailTex).not.toBeNull()
    expect(tracker.getDefaultFramebufferDraws()).toBe(0)
    expect(tracker.getOffscreenDraws()).toBeGreaterThan(0)
    expect(tracker.getCurrentFbo()).toBeNull()

    renderer.destroy()
    expect(tracker.getDoubleDeletes()).toBe(0)
    expect(tracker.liveTextures.size).toBe(0)
    expect(tracker.liveFramebuffers.size).toBe(0)
  })

  it('warmup runs all 400 physics steps while keeping SwiftShader/static to ~16 persistent passes and 1 final composite', () => {
    for (const [vw, vh] of [
      [1360, 860],
      [2560, 1440],
    ] as const) {
      const tracker = createMockWebGL2Tracker('Google SwiftShader', vw, vh)
      const persistentSpy = vi.spyOn(
        RainRenderer.prototype,
        'updatePersistentLayers',
      )
      const renderFrameSpy = vi.spyOn(RainRenderer.prototype, 'renderFrame')

      try {
        const controller = new RainEngineController(tracker.canvas, {
          backdropSource: 'procedural',
          qualityPreference: 'auto',
          weatherKind: 'rain',
          rainEnabled: true,
          seed: 2026,
        })

        const status = controller.getStatus()
        const perf = controller.getPerfSnapshot()
        expect(status.quality).toBe('static')
        expect(perf.qualityReason).toBe('software-webgl')
        // All 400 CPU physics steps ran to populate steady-state rain droplets
        expect(perf.activeDrops).toBeGreaterThan(80)
        // Only 1 final full composite renderFrame (down from ~107 before optimization!)
        expect(renderFrameSpy).toHaveBeenCalledTimes(1)
        expect(tracker.getDefaultFramebufferDraws()).toBe(1)
        // Persistent layer flushes: micro-seed batches (2..5) + ~16 physics flushes + 1 no-op call inside final renderFrame
        expect(persistentSpy.mock.calls.length).toBeGreaterThanOrEqual(16)
        expect(persistentSpy.mock.calls.length).toBeLessThanOrEqual(28)

        controller.destroy()
        expect(tracker.getDoubleDeletes()).toBe(0)
        expect(tracker.liveTextures.size).toBe(0)
        expect(tracker.liveFramebuffers.size).toBe(0)
        expect(tracker.livePrograms.size).toBe(0)
        expect(tracker.liveBuffers.size).toBe(0)
        expect(tracker.liveVaos.size).toBe(0)
      } finally {
        persistentSpy.mockRestore()
        renderFrameSpy.mockRestore()
      }
    }
  })

  it('cleans up 100% of GL resources and registers zero listeners when mid-init FBO creation fails', () => {
    const tracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4090', 1360, 860)
    // Fail on the 3rd FBO completeness check so earlier FBOs & programs were already allocated
    tracker.setFailFboAfter(2)

    expect(
      () =>
        new RainEngineController(tracker.canvas, {
          backdropSource: 'procedural',
          seed: 2026,
        }),
    ).toThrow(/framebuffer incomplete/i)

    expect(tracker.getDoubleDeletes()).toBe(0)
    expect(tracker.liveTextures.size).toBe(0)
    expect(tracker.liveFramebuffers.size).toBe(0)
    expect(tracker.livePrograms.size).toBe(0)
    expect(tracker.liveBuffers.size).toBe(0)
    expect(tracker.liveVaos.size).toBe(0)
    expect(tracker.canvasListeners.get('webglcontextlost')?.size ?? 0).toBe(0)
    expect(tracker.canvasListeners.get('webglcontextrestored')?.size ?? 0).toBe(
      0,
    )
  })

  it('clamps FBO targets to MAX_TEXTURE_SIZE and keeps existing FBOs intact when a mid-session resize fails', () => {
    const tracker = createMockWebGL2Tracker('Google SwiftShader', 2560, 1440, {
      maxTextureSize: 512,
    })
    const renderer = new RainRenderer(tracker.canvas)
    renderer.resize(2560, 1440, 1, 'high')

    expect(renderer.width).toBeLessThanOrEqual(512)
    expect(renderer.height).toBeLessThanOrEqual(512)
    expect(renderer.waterWidth).toBeLessThanOrEqual(512)
    expect(renderer.waterHeight).toBeLessThanOrEqual(512)
    const prevTextures = tracker.liveTextures.size
    const prevFbos = tracker.liveFramebuffers.size

    // Mid-session resize hits incomplete FBO -> throws, leaks 0 targets, and preserves prior FBOs
    tracker.setFramebufferComplete(false)
    expect(() => renderer.resize(1920, 1080, 1, 'high')).toThrow(
      /framebuffer incomplete/i,
    )
    expect(tracker.getDoubleDeletes()).toBe(0)
    expect(tracker.liveTextures.size).toBe(prevTextures)
    expect(tracker.liveFramebuffers.size).toBe(prevFbos)

    renderer.destroy()
    expect(tracker.getDoubleDeletes()).toBe(0)
    expect(tracker.liveTextures.size).toBe(0)
    expect(tracker.liveFramebuffers.size).toBe(0)
  })

  it(
    'preserves exact trailCount invariant across 30 simulated minutes of shower rain and coalescence promotions',
    () => {
      const sim = new RainSimulation(1024, 640, 20261201)
      const params = PRESETS[3] // shower -> frequent trail spawning & trail->main coalescence promotions
      const dt = 0.05
      const totalSteps = Math.round(1800 / dt) // 30 minutes simulated time

      const countExactAliveTrails = (): number => {
        let exact = 0
        for (let i = 0; i < MAX_DROPS; i++) {
          if (sim.alive[i] && sim.isTrail[i]) exact++
        }
        return exact
      }

      for (let step = 0; step < totalSteps; step++) {
        sim.step(dt, params, false, true)
        if ((step + 1) % 3600 === 0) {
          expect(sim.trailCount).toBe(countExactAliveTrails())
        }
      }
      expect(sim.time).toBeGreaterThanOrEqual(1799.9)
      expect(sim.stats.merges).toBeGreaterThan(200)
      expect(sim.trailCount).toBe(countExactAliveTrails())
    },
    30_000,
  )

  it('contains zero reversed GLSL ES 3.00 smoothstep(hi, lo, x) numeric calls across all shaders', () => {
    const allShaders: ReadonlyArray<readonly [string, string]> = [
      ['VS_FULLSCREEN', VS_FULLSCREEN],
      ['FS_BG_BASE', FS_BG_BASE],
      ['FS_TONAL_GRADE', FS_TONAL_GRADE],
      ['VS_BOKEH', VS_BOKEH],
      ['FS_BOKEH', FS_BOKEH],
      ['FS_CONTRAST_LIFT', FS_CONTRAST_LIFT],
      ['FS_GAUSSIAN', FS_GAUSSIAN],
      ['FS_CROSSFADE', FS_CROSSFADE],
      ['VS_DROP', VS_DROP],
      ['FS_DROP', FS_DROP],
      ['VS_STAMP', VS_STAMP],
      ['FS_STAMP', FS_STAMP],
      ['FS_COPY', FS_COPY],
      ['FS_TRAIL_DECAY', FS_TRAIL_DECAY],
      ['FS_MICRO_FADE', FS_MICRO_FADE],
      ['FS_COMPOSITE', FS_COMPOSITE],
    ]
    const numericSmoothstep =
      /smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g

    for (const [name, src] of allShaders) {
      for (const match of src.matchAll(numericSmoothstep)) {
        const edge0 = Number(match[1])
        const edge1 = Number(match[2])
        expect(
          edge0 < edge1,
          `${name} has invalid GLSL smoothstep(${edge0}, ${edge1}, ...)`,
        ).toBe(true)
      }
      expect(src).not.toContain('smoothstep(r2Cut, r2Fade')
      expect(src).not.toContain('smoothstep(width, 0.0')
    }
  })

  it('polls pending GPU timer queries even when queue is full (4) and yields resolved samples once', () => {
    const tracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4090', 1360, 860, {
      enableTimerExt: true,
    })
    const renderer = new RainRenderer(tracker.canvas)
    renderer.resize(1360, 860, 1, 'high')
    const sim = new RainSimulation(1360, 860, 77)
    const scene = makeScene()
    renderer.backdrop.bake(scene)
    const toggles = {
      weather: true,
      parallax: true,
      streaks: true,
      dispersion: true,
      boostBg: true,
      rainEnabled: true,
    }

    // Queue 4 unresolved timer queries -> reaches cap without stalling
    tracker.setQueryResultsAvailable(false)
    for (let i = 0; i < 6; i++) {
      renderer.renderFrame(sim, PRESETS[2], toggles, 0.016, { x: 0, y: 0 }, true, scene)
    }
    expect(tracker.liveQueries.size).toBe(4)
    expect(tracker.getQueriesCreated()).toBe(4)
    expect(renderer.consumeLatestGpuMs()).toBeNull()

    // Queries resolve -> next renderFrame polls BEFORE checking cap, drains all 4, and starts #5
    tracker.setQueryResultsAvailable(true, 6_500_000)
    renderer.renderFrame(sim, PRESETS[2], toggles, 0.016, { x: 0, y: 0 }, true, scene)
    expect(tracker.getQueriesCreated()).toBe(5)
    expect(tracker.liveQueries.size).toBe(1)
    expect(renderer.consumeLatestGpuMs()).toBeCloseTo(6.5, 4)
    // Consuming a second time returns null so autoBench never double-counts stale samples
    expect(renderer.consumeLatestGpuMs()).toBeNull()

    renderer.destroy()
    expect(tracker.liveQueries.size).toBe(0)
  })

  it('pauses video on webglcontextlost and releases video + falls back to procedural on post-first-frame decode error', () => {
    const tracker = createMockWebGL2Tracker('Google SwiftShader', 1360, 860)
    const prevDoc = globalThis.document
    const prevRaf = globalThis.requestAnimationFrame
    const prevCancelRaf = globalThis.cancelAnimationFrame
    let nextRafId = 1
    globalThis.requestAnimationFrame = vi.fn(() => ++nextRafId)
    globalThis.cancelAnimationFrame = vi.fn()
    const videoListeners = new Map<string, Set<() => void>>()
    const pauseSpy = vi.fn()
    const playSpy = vi.fn(() => Promise.resolve())
    const removeAttrSpy = vi.fn()
    const loadSpy = vi.fn()
    const cancelRvfcSpy = vi.fn()
    let nextRvfc = 10

    const fakeVideo = {
      muted: false,
      loop: false,
      playsInline: false,
      preload: '',
      crossOrigin: '',
      src: '',
      paused: false,
      readyState: 4,
      currentTime: 0.2,
      videoWidth: 1280,
      videoHeight: 720,
      pause: () => {
        fakeVideo.paused = true
        pauseSpy()
      },
      play: () => {
        fakeVideo.paused = false
        return playSpy()
      },
      removeAttribute: (name: string) => {
        if (name === 'src') fakeVideo.src = ''
        removeAttrSpy(name)
      },
      load: () => loadSpy(),
      requestVideoFrameCallback: vi.fn(() => ++nextRvfc),
      cancelVideoFrameCallback: (handle: number) => cancelRvfcSpy(handle),
      addEventListener: (type: string, fn: () => void) => {
        let set = videoListeners.get(type)
        if (!set) {
          set = new Set()
          videoListeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        videoListeners.get(type)?.delete(fn)
      },
    }

    const fakeDoc = {
      hidden: false,
      createElement: (tag: string) => (tag === 'video' ? fakeVideo : {}),
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
    }
    Object.defineProperty(globalThis, 'document', {
      value: fakeDoc,
      configurable: true,
      writable: true,
    })

    try {
      // Case A: post-first-frame decode error releases video & falls back to procedural
      const statuses: string[] = []
      const controller = new RainEngineController(tracker.canvas, {
        backdropSource: 'video',
        customVideoUrl: 'blob:http://localhost/rain-loop.webm',
        qualityPreference: 'static',
        seed: 42,
        onStatusChange: (s) => statuses.push(s.resolvedBackdrop),
      })

      for (const fn of [...(videoListeners.get('loadeddata') ?? [])]) fn()
      expect(controller.getStatus().resolvedBackdrop).toBe('video')

      // Trigger decode error after first frame
      for (const fn of [...(videoListeners.get('error') ?? [])]) fn()
      expect(removeAttrSpy).toHaveBeenCalledWith('src')
      expect(loadSpy).toHaveBeenCalled()
      expect(controller.getStatus().resolvedBackdrop).toBe('procedural')
      expect(statuses[statuses.length - 1]).toBe('procedural')
      controller.destroy()

      // Case B: webglcontextlost pauses active video & cancels rVFC
      pauseSpy.mockClear()
      cancelRvfcSpy.mockClear()
      videoListeners.clear()
      const tracker2 = createMockWebGL2Tracker('NVIDIA GeForce RTX 4090', 1360, 860)
      const controller2 = new RainEngineController(tracker2.canvas, {
        backdropSource: 'video',
        customVideoUrl: 'blob:http://localhost/rain-loop2.webm',
        qualityPreference: 'high',
        seed: 43,
      })
      fakeVideo.paused = false
      for (const fn of [...(videoListeners.get('loadeddata') ?? [])]) fn()
      tracker2.canvas.dispatchEvent({
        type: 'webglcontextlost',
        preventDefault: () => {},
      } as unknown as Event)
      expect(pauseSpy).toHaveBeenCalled()
      expect(cancelRvfcSpy).toHaveBeenCalled()
      controller2.destroy()
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: prevDoc,
        configurable: true,
        writable: true,
      })
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCancelRaf
    }
  })

  it('shrinks cleared custom image texture to 1x1 and guards MAX_TEXTURE_SIZE + GL errors on upload', () => {
    const tracker = createMockWebGL2Tracker('Mock GPU', 1360, 860, {
      maxTextureSize: 512,
    })
    const createdImages: Array<{
      src: string
      naturalWidth: number
      naturalHeight: number
      onload: (() => void) | null
      onerror: (() => void) | null
    }> = []
    const prevImage = globalThis.Image
    class FakeImage {
      src = ''
      crossOrigin = ''
      naturalWidth = 400
      naturalHeight = 300
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        createdImages.push(this)
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image

    try {
      const provider = new UnifiedBackdropProvider(
        tracker.gl,
        {} as WebGLVertexArrayObject,
        {} as WebGLBuffer,
      )
      provider.resize(320, 180, 240, 135, 1360, 860)

      // 1) Normal custom image loads -> clearing shrinks GPU texture back to 1x1
      provider.setSourceSpec({
        kind: 'image',
        presetId: 'custom',
        customImageUrl: 'blob:http://localhost/ok.png',
      })
      createdImages[0]!.onload?.()
      provider.bake(makeScene())
      expect(provider.resolvedKind).toBe('image')

      tracker.texImage2DCalls.length = 0
      provider.setSourceSpec({
        kind: 'image',
        presetId: 'custom',
        customImageUrl: null,
      })
      expect(
        tracker.texImage2DCalls.some((c) => c.width === 1 && c.height === 1),
      ).toBe(true)

      // 2) Oversized image (> MAX_TEXTURE_SIZE=512) without offscreen 2D canvas fails cleanly
      provider.setSourceSpec({
        kind: 'image',
        presetId: 'custom',
        customImageUrl: 'blob:http://localhost/huge.png',
      })
      createdImages[1]!.naturalWidth = 4096
      createdImages[1]!.naturalHeight = 2048
      createdImages[1]!.onload?.()
      provider.bake(makeScene())
      expect(provider.resolvedKind).toBe('procedural')

      // 3) GL error during texImage2D rejects upload cleanly
      provider.setSourceSpec({
        kind: 'image',
        presetId: 'custom',
        customImageUrl: 'blob:http://localhost/gl-err.png',
      })
      tracker.setErrorOnNextTexImage2D(0x0502)
      createdImages[2]!.onload?.()
      provider.bake(makeScene())
      expect(provider.resolvedKind).toBe('procedural')

      provider.destroy()
    } finally {
      globalThis.Image = prevImage
    }
  })

  it('skips redundant 400-step warmup when initial ResizeObserver fires with unchanged dimensions', () => {
    vi.useFakeTimers()
    const prevResizeObserver = globalThis.ResizeObserver
    const observers: Array<{ trigger: () => void }> = []
    class FakeResizeObserver {
      private readonly cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        observers.push({
          trigger: () => this.cb([], this as unknown as ResizeObserver),
        })
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      FakeResizeObserver as unknown as typeof ResizeObserver

    const stepSpy = vi.spyOn(RainSimulation.prototype, 'step')
    const renderFrameSpy = vi.spyOn(RainRenderer.prototype, 'renderFrame')

    try {
      const tracker = createMockWebGL2Tracker('Google SwiftShader', 1360, 860)
      const hostEl = {
        getBoundingClientRect: () => ({
          width: 1360,
          height: 860,
          left: 0,
          top: 0,
          right: 1360,
          bottom: 860,
        }),
      } as unknown as HTMLElement

      const controller = new RainEngineController(tracker.canvas, {
        hostEl,
        backdropSource: 'procedural',
        qualityPreference: 'auto',
        weatherKind: 'rain',
        rainEnabled: true,
        seed: 2026,
      })

      expect(stepSpy).toHaveBeenCalledTimes(400)
      expect(renderFrameSpy).toHaveBeenCalledTimes(1)
      expect(observers).toHaveLength(1)

      // Initial ResizeObserver callback with unchanged (1360x860, dpr, static) must NOT re-run warmup
      observers[0]!.trigger()
      vi.advanceTimersByTime(150)
      expect(stepSpy).toHaveBeenCalledTimes(400)
      expect(renderFrameSpy).toHaveBeenCalledTimes(1)

      controller.destroy()
    } finally {
      stepSpy.mockRestore()
      renderFrameSpy.mockRestore()
      globalThis.ResizeObserver = prevResizeObserver
      vi.useRealTimers()
    }
  })

  it('W-27: hibernates at 0fps without losing WebGL2 context, resumes without re-running 400-step warmup, flushes deferred theme/time updates, and releases cleanly on destroy', () => {
    vi.useFakeTimers()
    const prevRaf = globalThis.requestAnimationFrame
    const prevCancelRaf = globalThis.cancelAnimationFrame
    const prevResizeObserver = globalThis.ResizeObserver

    let nextRafId = 1
    const scheduledRafs = new Map<number, FrameRequestCallback>()
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      scheduledRafs.set(id, cb)
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      scheduledRafs.delete(id)
    }) as typeof cancelAnimationFrame

    const resizeObservers: Array<{ trigger: () => void }> = []
    class FakeResizeObserver {
      private readonly cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        resizeObservers.push({
          trigger: () => this.cb([], this as unknown as ResizeObserver),
        })
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver

    const stepSpy = vi.spyOn(RainSimulation.prototype, 'step')
    const renderFrameSpy = vi.spyOn(RainRenderer.prototype, 'renderFrame')

    try {
      const tracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4070', 1360, 860)
      let hostVisible = true
      const hostEl = {
        getBoundingClientRect: () =>
          hostVisible
            ? { width: 1360, height: 860, left: 0, top: 0, right: 1360, bottom: 860 }
            : { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 },
      } as unknown as HTMLElement

      const controller = new RainEngineController(tracker.canvas, {
        hostEl,
        backdropSource: 'procedural',
        qualityPreference: 'high',
        weatherKind: 'rain',
        rainEnabled: true,
        seed: 2026,
      })

      // Cold mount runs 400-step warmup once and schedules rAF
      expect(stepSpy).toHaveBeenCalledTimes(400)
      expect(renderFrameSpy).toHaveBeenCalledTimes(1)
      expect(scheduledRafs.size).toBe(1)
      expect(controller.getStatus().active).toBe(true)
      const initialProgramCount = tracker.livePrograms.size
      expect(initialProgramCount).toBeGreaterThan(0)

      // Enter hibernation (leaving Home -> Settings / Focus / Atlas)
      hostVisible = false
      controller.setActive(false)
      expect(controller.getStatus().active).toBe(false)
      expect(scheduledRafs.size).toBe(0) // strict 0fps: rAF cancelled
      expect(tracker.getLoseContextCount()).toBe(0) // WebGL2 context stays warm
      expect(tracker.livePrograms.size).toBe(initialProgramCount)

      // Spurious display:none ResizeObserver callback while hibernated MUST NOT rebuild or warmup
      resizeObservers[0]!.trigger()
      vi.advanceTimersByTime(200)
      expect(stepSpy).toHaveBeenCalledTimes(400)
      expect(renderFrameSpy).toHaveBeenCalledTimes(1)

      // Resume Home with unchanged viewport -> ZERO warmup steps, ZERO shader rebuilds, immediate rAF resume
      hostVisible = true
      controller.setActive(true)
      expect(controller.getStatus().active).toBe(true)
      expect(stepSpy).toHaveBeenCalledTimes(400)
      expect(renderFrameSpy).toHaveBeenCalledTimes(1)
      expect(scheduledRafs.size).toBe(1)
      expect(tracker.livePrograms.size).toBe(initialProgramCount)

      // Hibernate again, mutate timeOfDay in Settings while hibernated -> deferred until resume
      hostVisible = false
      controller.setActive(false)
      controller.updateConfig({ timeOfDay: 'day' })
      expect(scheduledRafs.size).toBe(0)
      expect(renderFrameSpy).toHaveBeenCalledTimes(1) // no wasted draw while hidden

      // Resume flushes the deferred backdrop change in 1 lightweight frame (still ZERO 400-step warmup)
      hostVisible = true
      controller.setActive(true)
      expect(stepSpy).toHaveBeenCalledTimes(400)
      expect(renderFrameSpy).toHaveBeenCalledTimes(2)
      expect(scheduledRafs.size).toBe(1)

      // Real unmount / plugin hot-disable still releases all GL resources & calls loseContext()
      controller.destroy()
      expect(scheduledRafs.size).toBe(0)
      expect(tracker.livePrograms.size).toBe(0)
      expect(tracker.liveFramebuffers.size).toBe(0)
      expect(tracker.liveTextures.size).toBe(0)
      expect(tracker.getLoseContextCount()).toBe(1)
      expect(tracker.getDoubleDeletes()).toBe(0)
    } finally {
      stepSpy.mockRestore()
      renderFrameSpy.mockRestore()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCancelRaf
      globalThis.ResizeObserver = prevResizeObserver
      vi.useRealTimers()
    }
  })

  it('W-06 Soft Focus (procedural): wires 4-phase weights, renders permanently on lightweight 360p shallow-DOF floor with alive bokeh, and frees cleanly', () => {
    const tracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4080', 2560, 1440)
    const provider = new UnifiedBackdropProvider(
      tracker.gl,
      {} as WebGLVertexArrayObject,
      {} as WebGLBuffer,
    )
    provider.setSourceSpec({ kind: 'procedural', presetId: 'city' })
    // High-res 1440p wiped vs 360p foggy vs 270p refract
    provider.resize(640, 360, 480, 270, 2560, 1440, 2560, 1440)

    // 1) Clear + Evening + 100% clarity: stays featherlight 640x360 with detail=0.0 and keeps lush evening bokeh alive
    tracker.bgBaseDraws.length = 0
    tracker.resetBokehDraws()
    provider.bake(
      makeScene({
        timePhase: 'evening',
        dayMix: 0.22,
        clearMix: 1.0,
        glassClarity: 1.0,
        themeTintStrength: 0.5,
      }),
    )
    expect(tracker.bgBaseDraws).toHaveLength(1)
    expect(tracker.bgBaseDraws[0]!.w).toBe(640)
    expect(tracker.bgBaseDraws[0]!.h).toBe(360)
    expect(tracker.bgBaseDraws[0]!.detailLevel).toBe(0.0)
    expect(tracker.bgBaseDraws[0]!.phaseWeights).toEqual([0, 0, 1, 0])
    expect(tracker.bgBaseDraws[0]!.tintStrength).toBeCloseTo(0.5, 4)
    expect(tracker.bgBaseDraws[0]!.glassClarity).toBeCloseTo(1.0, 4)
    expect(tracker.getBokehDraws()).toBe(1)

    // 2) Rain + Night + 85% default clarity: 270p refract + 360p soft-focus pane, ZERO 1440p shader draws
    tracker.bgBaseDraws.length = 0
    tracker.resetBokehDraws()
    provider.bake(
      makeScene({
        timePhase: 'night',
        dayMix: 0.0,
        clearMix: 0.0,
        rainEnabled: true,
        glassClarity: 0.85,
      }),
    )
    expect(tracker.bgBaseDraws).toHaveLength(2)
    expect(tracker.bgBaseDraws[0]!.refractMode).toBe(1)
    expect(tracker.bgBaseDraws[0]!.h).toBe(270)
    expect(tracker.bgBaseDraws[1]!.refractMode).toBe(0)
    expect(tracker.bgBaseDraws[1]!.w).toBe(640)
    expect(tracker.bgBaseDraws[1]!.h).toBe(360)
    expect(tracker.bgBaseDraws[1]!.detailLevel).toBe(0.0)
    expect(tracker.bgBaseDraws[1]!.phaseWeights).toEqual([0, 0, 0, 1])
    expect(tracker.getBokehDraws()).toBeGreaterThan(0)

    // 3) Rain + Morning + 100% clarity: still stays lightweight 640x360 soft-focus floor
    tracker.bgBaseDraws.length = 0
    provider.bake(
      makeScene({
        timePhase: 'morning',
        dayMix: 0.72,
        clearMix: 0.0,
        rainEnabled: true,
        glassClarity: 1.0,
      }),
    )
    expect(tracker.bgBaseDraws).toHaveLength(2)
    expect(tracker.bgBaseDraws[1]!.w).toBe(640)
    expect(tracker.bgBaseDraws[1]!.h).toBe(360)
    expect(tracker.bgBaseDraws[1]!.detailLevel).toBe(0.0)
    expect(tracker.bgBaseDraws[1]!.phaseWeights).toEqual([1, 0, 0, 0])

    // 4) Noon + Clear + Frosted 35% clarity: stays 640x360 with soft frosted bokeh depth
    tracker.bgBaseDraws.length = 0
    tracker.resetBokehDraws()
    provider.bake(
      makeScene({
        timePhase: 'noon',
        dayMix: 1.0,
        clearMix: 1.0,
        glassClarity: 0.35,
      }),
    )
    expect(tracker.bgBaseDraws).toHaveLength(1)
    expect(tracker.bgBaseDraws[0]!.w).toBe(640)
    expect(tracker.bgBaseDraws[0]!.h).toBe(360)
    expect(tracker.bgBaseDraws[0]!.phaseWeights).toEqual([0, 1, 0, 0])
    expect(tracker.getBokehDraws()).toBe(1)

    // Clean disposal -> zero leaked GL resources
    provider.destroy()
    expect(tracker.livePrograms.size).toBe(0)
    expect(tracker.liveFramebuffers.size).toBe(0)
    expect(tracker.liveTextures.size).toBe(0)
    expect(tracker.liveBuffers.size).toBe(0)
    expect(tracker.liveVaos.size).toBe(0)
    expect(tracker.getDoubleDeletes()).toBe(0)
  })

  it('keeps Rain <-> Clear transitions continuous across both procedural and image modes without premature crossfades or clarity pops', () => {
    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    let rafSeq = 1
    globalThis.requestAnimationFrame = (() => rafSeq++) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

    try {
      // 1) Soft Focus (procedural) mode: weatherKind toggle must NOT start a blocking beginCrossFade,
      //    and shading stays consistently lightweight 360p across the entire clearMix ramp (0 -> 1.0).
      const procTracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4090', 1920, 1080)
      const crossFadeSpy = vi.spyOn(UnifiedBackdropProvider.prototype, 'beginCrossFade')
      try {
        const procCtrl = new RainEngineController(procTracker.canvas, {
          backdropSource: 'procedural',
          backdropPresetId: 'city',
          timePhase: 'noon',
          timeOfDay: 'day',
          weatherKind: 'rain',
          rainEnabled: true,
          qualityPreference: 'high',
          glassClarity: 0.85,
          seed: 2026,
        })
        crossFadeSpy.mockClear()

        procCtrl.updateConfig({ weatherKind: 'clear' })
        procCtrl.updateConfig({ weatherKind: 'rain' })
        expect(crossFadeSpy).not.toHaveBeenCalled()

        // Uniform lightweight Soft Focus pass across the entire clearMix boundary
        const provider = new UnifiedBackdropProvider(
          procTracker.gl,
          {} as WebGLVertexArrayObject,
          {} as WebGLBuffer,
        )
        provider.setSourceSpec({ kind: 'procedural', presetId: 'city' })
        provider.resize(640, 360, 480, 270, 1920, 1080, 1920, 1080)

        for (const clearMix of [0.0, 0.04, 0.3, 0.55, 0.99, 1.0]) {
          procTracker.bgBaseDraws.length = 0
          provider.bake(
            makeScene({
              timePhase: 'noon',
              dayMix: 1,
              clearMix,
              rainEnabled: true,
              glassClarity: 0.85,
            }),
          )
          const main = procTracker.bgBaseDraws.find((d) => d.refractMode === 0)!
          expect(main.h).toBe(360)
          expect(main.detailLevel).toBe(0)
        }

        provider.destroy()
        procCtrl.destroy()
        expect(procTracker.liveTextures.size).toBe(0)
        expect(procTracker.liveFramebuffers.size).toBe(0)
      } finally {
        crossFadeSpy.mockRestore()
      }

      // 2) Image mode: switching weatherKind defers cross-fade until the new city plate finishes decoding,
      //    then triggers one clean cross-fade (no premature old->old fade).
      const imgTracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4090', 1920, 1080)
      const createdImages: Array<{
        src: string
        naturalWidth: number
        naturalHeight: number
        onload: (() => void) | null
        onerror: (() => void) | null
      }> = []
      const prevImage = globalThis.Image
      class FakeImage {
        src = ''
        crossOrigin = ''
        naturalWidth = 3840
        naturalHeight = 2160
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        constructor() {
          createdImages.push(this)
        }
      }
      globalThis.Image = FakeImage as unknown as typeof Image
      const imgFadeSpy = vi.spyOn(UnifiedBackdropProvider.prototype, 'beginCrossFade')
      try {
        const imgCtrl = new RainEngineController(imgTracker.canvas, {
          backdropSource: 'image',
          backdropPresetId: 'city',
          timePhase: 'noon',
          timeOfDay: 'day',
          weatherKind: 'rain',
          rainEnabled: true,
          qualityPreference: 'high',
          glassClarity: 0.85,
          seed: 2026,
        })
        // Complete initial rain plate load (first reveal uses 0s instant bake so CSS opacity fade-in reveals crisp 4K plate directly,
        // and FS_BG_BASE stays lazily uncompiled while image mode loads)
        const programsBeforeProcedural = imgTracker.livePrograms.size
        expect(imgTracker.bgBaseDraws).toHaveLength(0)
        expect(createdImages).toHaveLength(1)
        createdImages[0]!.onload?.()
        expect(imgFadeSpy).toHaveBeenCalledTimes(1)
        expect(imgFadeSpy.mock.calls[0]![0]).toBe(0)
        expect(imgTracker.livePrograms.size).toBe(programsBeforeProcedural)
        imgFadeSpy.mockClear()

        // Switch rain -> clear: while clear plate is still decoding, do NOT start a premature cross-fade
        imgCtrl.updateConfig({ weatherKind: 'clear' })
        expect(createdImages).toHaveLength(2)
        expect(createdImages[1]!.src).toContain('city-noon-clear.webp')
        expect(imgFadeSpy).not.toHaveBeenCalled()

        // Once clear plate decodes, start exactly one smooth weather cross-fade (1.6s)
        createdImages[1]!.onload?.()
        expect(imgFadeSpy).toHaveBeenCalledTimes(1)
        expect(imgFadeSpy.mock.calls[0]![0]).toBeCloseTo(1.6, 2)

        // Switching to Soft Focus (procedural) lazily compiles FS_BG_BASE (+1 program) and frees all cleanly
        imgCtrl.updateConfig({ backdropSource: 'procedural' })
        expect(imgTracker.livePrograms.size).toBe(programsBeforeProcedural + 1)
        expect(imgTracker.bgBaseDraws.length).toBeGreaterThan(0)

        imgCtrl.destroy()
        expect(imgTracker.livePrograms.size).toBe(0)
        expect(imgTracker.liveTextures.size).toBe(0)
        expect(imgTracker.liveFramebuffers.size).toBe(0)
      } finally {
        imgFadeSpy.mockRestore()
        globalThis.Image = prevImage
      }
    } finally {
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
    }
  })

  it('runs high-tier rain uncapped at native monitor refresh rates (60/144/240Hz) in both home and focus modes', () => {
    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextRafId = 1

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      const idx = rafQueue.findIndex(item => item.id === id)
      if (idx !== -1) rafQueue.splice(idx, 1)
    }) as typeof cancelAnimationFrame

    const renderFrameSpy = vi.spyOn(RainRenderer.prototype, 'renderFrame')
    try {
      const tracker = createMockWebGL2Tracker('NVIDIA GeForce RTX 4070', 1360, 860)
      const controller = new RainEngineController(tracker.canvas, {
        backdropSource: 'procedural',
        qualityPreference: 'high',
        weatherKind: 'rain',
        rainEnabled: true,
        ambientMode: 'focus',
        seed: 2026,
      })

      renderFrameSpy.mockClear()
      let now = 1000
      // Prime first frame timestamp, then drive 12 consecutive 144Hz frames (~6.944ms each)
      for (let i = 0; i <= 12; i++) {
        const next = rafQueue.shift()
        expect(next).toBeDefined()
        next!.cb(now)
        now += 1000 / 144
      }
      // Every 144Hz tick after the priming frame must render (never throttled to 60fps or 30fps)
      expect(renderFrameSpy).toHaveBeenCalledTimes(12)

      // Drive 8 consecutive 240Hz frames (~4.167ms each) in home mode
      controller.updateConfig({ ambientMode: 'home' })
      renderFrameSpy.mockClear()
      for (let i = 0; i < 8; i++) {
        const next = rafQueue.shift()
        expect(next).toBeDefined()
        next!.cb(now)
        now += 1000 / 240
      }
      expect(renderFrameSpy).toHaveBeenCalledTimes(8)
      controller.destroy()
    } finally {
      renderFrameSpy.mockRestore()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
    }
  })
})
