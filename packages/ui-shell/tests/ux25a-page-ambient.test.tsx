import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { APSIS_THEME_CATALOG } from '../src/client/settings/appearance-store.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import { createApsisLayoutStore, resolveShellGeometry } from '../src/client/shell/layout-store.js'
import {
  AMBIENT_RIBBON_GROUPS,
  ApsisPageAmbientCanvas,
  clonePaletteMutable,
  computeClosureFactors,
  DEFAULT_PAGE_AMBIENT_CONFIG,
  evalGeoTangentAngle,
  evalPolygonTangentAngle,
  evalRibbonPhaseWeights,
  isClosedAmbientGeo,
  lerpPaletteInPlace,
  normalizePageAmbientConfig,
  PAGE_AMBIENT_THEME_PALETTES,
  PageAmbientEngine,
  PALETTE_KEYS,
  resolvePageAmbientPalette,
  sampleAmbientColor,
  type AmbientGeoType,
  type PageAmbientStatus,
} from '../src/client/shell/ambient/index.js'

function createMockWebGL2(opts?: {
  readonly failShader?: boolean
  readonly loseContextAfterAcquire?: boolean
}) {
  let lost = false
  let programs = 0
  let vaos = 0
  let buffers = 0
  let drawCalls = 0
  let viewportCalls = 0
  const lostExt = { loseContext: vi.fn(() => { lost = true }) }

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    BLEND: 0x0be2,
    ONE: 1,
    ONE_MINUS_SRC_COLOR: 0x0301,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => {
      if (opts?.loseContextAfterAcquire) lost = true
      return !opts?.failShader && !lost
    }),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => {
      programs += 1
      return {}
    }),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => !lost),
    deleteProgram: vi.fn(() => {
      programs -= 1
    }),
    createVertexArray: vi.fn(() => {
      vaos += 1
      return {}
    }),
    deleteVertexArray: vi.fn(() => {
      vaos -= 1
    }),
    bindVertexArray: vi.fn(),
    createBuffer: vi.fn(() => {
      buffers += 1
      return {}
    }),
    deleteBuffer: vi.fn(() => {
      buffers -= 1
    }),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    bufferSubData: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    vertexAttribDivisor: vi.fn(),
    getUniformLocation: vi.fn(() => ({})),
    useProgram: vi.fn(),
    uniform1f: vi.fn(),
    uniform2f: vi.fn(),
    uniform3fv: vi.fn(),
    uniform4fv: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    blendFuncSeparate: vi.fn(),
    viewport: vi.fn(() => {
      viewportCalls += 1
    }),
    drawArrays: vi.fn(() => {
      drawCalls += 1
    }),
    drawArraysInstanced: vi.fn(() => {
      drawCalls += 1
    }),
    isContextLost: vi.fn(() => lost),
    getExtension: vi.fn(() => lostExt),
  }

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    setLost(next: boolean) {
      lost = next
    },
    counts: () => ({ programs, vaos, buffers, drawCalls, viewportCalls }),
    resetCounters() {
      drawCalls = 0
      viewportCalls = 0
    },
    lostExt,
  }
}

describe('UX-2.5A Page Ambient Backdrop palettes, config normalization & signed-off defaults', () => {
  it('locks signed-off baseline defaults (slow cadence, 26% jewel accent ratio, 1.50 chroma, lush gains)', () => {
    expect(DEFAULT_PAGE_AMBIENT_CONFIG.timeScale).toBeCloseTo(0.378, 3)
    expect(DEFAULT_PAGE_AMBIENT_CONFIG.accentRatio).toBeCloseTo(0.26, 3)
    expect(DEFAULT_PAGE_AMBIENT_CONFIG.chroma).toBeCloseTo(1.5, 3)
    expect(DEFAULT_PAGE_AMBIENT_CONFIG.bokehGain).toBeCloseTo(1.3, 3)
    expect(DEFAULT_PAGE_AMBIENT_CONFIG.ribbonGain).toBeCloseTo(1.3, 3)
    expect(DEFAULT_PAGE_AMBIENT_CONFIG.particleGain).toBeCloseTo(1.32, 3)
  })

  it('guards against prototype-chain theme names and non-finite config overrides', () => {
    expect(resolvePageAmbientPalette('constructor')).toBe(PAGE_AMBIENT_THEME_PALETTES.nord)
    expect(resolvePageAmbientPalette('__proto__')).toBe(PAGE_AMBIENT_THEME_PALETTES.nord)
    expect(resolvePageAmbientPalette('toString')).toBe(PAGE_AMBIENT_THEME_PALETTES.nord)

    const norm = normalizePageAmbientConfig({
      timeScale: Number.NaN,
      accentRatio: Number.POSITIVE_INFINITY,
      chroma: -5,
      bokehGain: Number.NEGATIVE_INFINITY,
      ribbonGain: 99,
      particleGain: Number.NaN,
    })
    expect(norm.timeScale).toBe(DEFAULT_PAGE_AMBIENT_CONFIG.timeScale)
    expect(norm.accentRatio).toBe(DEFAULT_PAGE_AMBIENT_CONFIG.accentRatio)
    expect(norm.chroma).toBe(0)
    expect(norm.bokehGain).toBe(DEFAULT_PAGE_AMBIENT_CONFIG.bokehGain)
    expect(norm.ribbonGain).toBe(3)
    expect(norm.particleGain).toBe(DEFAULT_PAGE_AMBIENT_CONFIG.particleGain)
  })

  it('provides curated optical palettes for every built-in Apsis theme in APSIS_THEME_CATALOG', () => {
    for (const theme of APSIS_THEME_CATALOG) {
      const pal = PAGE_AMBIENT_THEME_PALETTES[theme.id]
      expect(pal, `Missing ambient palette for theme "${theme.id}"`).toBeDefined()
      for (const key of PALETTE_KEYS) {
        const tuple = pal![key]
        expect(tuple).toHaveLength(3)
        for (const ch of tuple) {
          expect(ch).toBeGreaterThanOrEqual(0)
          expect(ch).toBeLessThanOrEqual(1)
        }
      }
    }
    expect(resolvePageAmbientPalette('unknown-custom-theme')).toBe(PAGE_AMBIENT_THEME_PALETTES.nord)
  })

  it('separates muted low-saturation base colors from crisp jewel accent colors without NaN or overflow', () => {
    const pal = resolvePageAmbientPalette('nord')
    const muted = new Float32Array(3)
    const accent = new Float32Array(3)

    sampleAmbientColor(pal, 0.25, 0.0, 1.5, muted, 0)
    sampleAmbientColor(pal, 0.25, 1.0, 1.5, accent, 0)

    const mutedSpread = Math.max(...muted) - Math.min(...muted)
    const accentSpread = Math.max(...accent) - Math.min(...accent)
    expect(accentSpread).toBeGreaterThan(mutedSpread * 1.8)
    for (const ch of [...muted, ...accent]) {
      expect(Number.isFinite(ch)).toBe(true)
      expect(ch).toBeGreaterThanOrEqual(0)
      expect(ch).toBeLessThanOrEqual(1)
    }

    const cur = clonePaletteMutable(pal)
    lerpPaletteInPlace(cur, resolvePageAmbientPalette('ink-teal'), 0.5)
    expect(cur.baseMid[0]).toBeCloseTo((pal.baseMid[0] + resolvePageAmbientPalette('ink-teal').baseMid[0]) / 2, 5)
  })
})

describe('UX-2.5A Frenet-Serret constant-arc-length geometry invariants', () => {
  it('keeps ribbon morph phase weights normalized to 1.0 across the full cycle', () => {
    for (let i = 0; i <= 100; i++) {
      const { wLine, wWave, wGeo } = evalRibbonPhaseWeights(i / 100)
      expect(wLine).toBeGreaterThanOrEqual(0)
      expect(wWave).toBeGreaterThanOrEqual(0)
      expect(wGeo).toBeGreaterThanOrEqual(0)
      expect(wLine + wWave + wGeo).toBeCloseTo(1.0, 6)
    }
  })

  it('produces monotonically increasing 0..2pi chamfered polygon tangent angles with flat mid-edges', () => {
    for (const [sides, cornerW] of [
      [6, 0.028],
      [4, 0.032],
      [3, 0.042],
    ] as const) {
      expect(evalPolygonTangentAngle(0, sides, cornerW)).toBeCloseTo(0, 6)
      expect(evalPolygonTangentAngle(1, sides, cornerW)).toBeCloseTo(Math.PI * 2, 6)
      let prev = -1
      for (let i = 0; i <= 120; i++) {
        const angle = evalPolygonTangentAngle(i / 120, sides, cornerW)
        expect(angle).toBeGreaterThanOrEqual(prev - 1e-9)
        prev = angle
      }
    }
  })

  it('snaps closed loop endpoints (closeWeight) BEFORE lifting end-cap opacity (closeBlend)', () => {
    const types: readonly AmbientGeoType[] = ['hex', 'orbit', 'diamond', 'triangle', 'spiral', 'waveLoop']
    for (const geo of types) {
      for (let i = 0; i <= 200; i++) {
        const wGeo = i / 200
        const { closeWeight, closeBlend } = computeClosureFactors(geo, wGeo)
        if (!isClosedAmbientGeo(geo)) {
          expect(closeWeight).toBe(0)
          expect(closeBlend).toBe(0)
        } else {
          if (closeBlend > 0) {
            expect(closeWeight).toBeGreaterThan(0.95)
          }
          expect(closeWeight).toBeGreaterThanOrEqual(closeBlend - 1e-6)
        }
      }
      for (let j = 0; j <= 40; j++) {
        expect(Number.isFinite(evalGeoTangentAngle(geo, j / 40))).toBe(true)
      }
    }
    expect(AMBIENT_RIBBON_GROUPS.length).toBeGreaterThanOrEqual(4)
  })
})

describe('UX-2.5A PageAmbientEngine lifecycle, context recovery, hibernation & rollback', () => {
  it('gracefully reports unsupported without WebGL2 and leaves zero listeners', () => {
    const onStatusChange = vi.fn()
    const fakeCanvas = {
      width: 0,
      height: 0,
      parentElement: null,
      getContext: vi.fn(() => null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement

    const engine = new PageAmbientEngine({
      canvas: fakeCanvas,
      themeId: 'nord',
      active: true,
      onStatusChange,
    })

    expect(onStatusChange).toHaveBeenCalledWith('unsupported')
    expect(fakeCanvas.addEventListener).not.toHaveBeenCalled()
    expect(() => engine.destroy()).not.toThrow()
    expect(() => engine.destroy()).not.toThrow()
  })

  it('attaches context-loss recovery listeners BEFORE shader init so init-time context loss recovers cleanly', () => {
    const mock = createMockWebGL2({ loseContextAfterAcquire: true })
    const listeners = new Map<string, Set<EventListener>>()
    const fakeCanvas = {
      width: 0,
      height: 0,
      parentElement: { clientWidth: 1920, clientHeight: 1080 },
      getContext: vi.fn(() => mock.gl),
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn)
      }),
    } as unknown as HTMLCanvasElement

    const statuses: PageAmbientStatus[] = []
    const engine = new PageAmbientEngine({
      canvas: fakeCanvas,
      themeId: 'nord',
      active: true,
      motionLevel: 'off',
      onStatusChange: s => statuses.push(s),
    })

    expect(statuses).toEqual(['context-lost'])
    expect(listeners.get('webglcontextrestored')?.size).toBe(1)

    engine.destroy()
    expect(listeners.get('webglcontextlost')?.size ?? 0).toBe(0)
    expect(listeners.get('webglcontextrestored')?.size ?? 0).toBe(0)
  })

  it('rolls back all GL resources and listeners if onStatusChange throws during construction', () => {
    const mock = createMockWebGL2()
    const listeners = new Map<string, Set<EventListener>>()
    const fakeCanvas = {
      width: 0,
      height: 0,
      parentElement: { clientWidth: 1920, clientHeight: 1080 },
      getContext: vi.fn(() => mock.gl),
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn)
      }),
    } as unknown as HTMLCanvasElement

    expect(
      () =>
        new PageAmbientEngine({
          canvas: fakeCanvas,
          themeId: 'nord',
          active: true,
          motionLevel: 'off',
          onStatusChange: () => {
            throw new Error('boom during status report')
          },
        }),
    ).toThrow('boom during status report')

    // Zero leaked listeners or GL allocations after rollback
    expect(listeners.get('webglcontextlost')?.size ?? 0).toBe(0)
    expect(listeners.get('webglcontextrestored')?.size ?? 0).toBe(0)
    expect(mock.counts().programs).toBe(0)
    expect(mock.counts().vaos).toBe(0)
    expect(mock.counts().buffers).toBe(0)
  })

  it('performs zero GPU draw or viewport calls while hibernated (active=false) and renders once on static wake', () => {
    const mock = createMockWebGL2()
    const fakeCanvas = {
      width: 0,
      height: 0,
      parentElement: { clientWidth: 1920, clientHeight: 1080 },
      getContext: vi.fn(() => mock.gl),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement

    const engine = new PageAmbientEngine({
      canvas: fakeCanvas,
      themeId: 'nord',
      active: false,
      motionLevel: 'off',
    })

    expect(mock.counts().drawCalls).toBe(0)
    expect(mock.counts().viewportCalls).toBe(0)

    engine.setTheme('night')
    expect(mock.counts().drawCalls).toBe(0)

    engine.setActive(true)
    // Exactly 1 static frame = 4 draw calls
    expect(mock.counts().drawCalls).toBe(4)
    expect(mock.counts().viewportCalls).toBe(1)

    engine.destroy()
    expect(mock.counts().programs).toBe(0)
    expect(mock.counts().vaos).toBe(0)
    expect(mock.counts().buffers).toBe(0)
  })

  it('renders ApsisPageAmbientCanvas shell cleanly in SSR/non-DOM environments', () => {
    const html = renderToStaticMarkup(createElement(ApsisPageAmbientCanvas, { active: true }))
    expect(html).toContain('data-apsis-page-ambient="true"')
    expect(html).toContain('aria-hidden="true"')
  })

  it('activates page-background strictly in page posture and hibernates it across home, focus, and atlas', () => {
    const makeGeometry = (posture: 'home' | 'focus' | 'page' | 'atlas') => {
      const store = createApsisLayoutStore({
        initialWidth: 1920,
        initialPosture: posture,
        initialRightbarOpen: false,
        initialSpatialRailEnabled: true,
        initialDrawerPinned: false,
      })
      return resolveShellGeometry(store.getState())
    }

    const pageHtml = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: makeGeometry('page'),
        posture: 'page',
        drawerOpen: false,
        homeBackgroundSlot: createElement('div', { 'data-testid': 'rain-slot' }),
        homeBackgroundKeepAlive: true,
        homeBackgroundInFocus: true,
        pageBackgroundSlot: createElement('div', { 'data-testid': 'page-ambient-slot' }),
        pageBackgroundKeepAlive: true,
        pageContent: createElement('div', null, 'Settings'),
      }),
    )

    expect(pageHtml).toContain('data-apsis-slot="page-background" data-apsis-page-bg-state="active"')
    expect(pageHtml).toContain('data-apsis-slot="home-background" data-apsis-home-bg-state="hibernated" hidden=""')

    for (const otherPosture of ['home', 'focus', 'atlas'] as const) {
      const html = renderToStaticMarkup(
        createElement(ApsisShellView, {
          geometry: makeGeometry(otherPosture),
          posture: otherPosture,
          drawerOpen: false,
          homeBackgroundSlot: createElement('div', { 'data-testid': 'rain-slot' }),
          homeBackgroundKeepAlive: true,
          homeBackgroundInFocus: true,
          pageBackgroundSlot: createElement('div', { 'data-testid': 'page-ambient-slot' }),
          pageBackgroundKeepAlive: true,
          mainContent: createElement('div', null, 'Chat'),
        }),
      )
      expect(html).toContain('data-apsis-slot="page-background" data-apsis-page-bg-state="hibernated" hidden=""')
    }
  })
})
