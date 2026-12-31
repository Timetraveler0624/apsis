import { afterEach, describe, expect, it, vi } from 'vitest'
import { atlasSurfaceSeed, type AtlasDrawItemBody } from '../src/client/atlas/atlasCameraAndOrbits.js'
import { prepareAtlasPlanetSurface } from '../src/client/atlas/atlasPlanetSurface.js'

function fixture(fail?: 'link' | 'fbo' | 'texture' | 'pending' | 'no-extension') {
  let nextFrame = 0
  const frames = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++nextFrame, cb)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  function step() {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const cb of callbacks) cb(0)
  }
  function drain() {
    for (let i = 0; frames.size && i < 300; i++) step()
    expect(frames.size).toBe(0)
  }
  const live = new Set<object>()
  const create = () => {
    const handle = {}
    live.add(handle)
    return handle
  }
  const drop = vi.fn((handle: object) => {
    if (!live.delete(handle)) throw new Error('Duplicate GL release')
  })
  const noop = () => undefined
  const fake = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, LINK_STATUS: 3, FRAMEBUFFER_COMPLETE: 4,
    createTexture: vi.fn(() => fail === 'texture' ? null : create()),
    createProgram: vi.fn(create), createShader: create, createFramebuffer: create,
    deleteTexture: drop, deleteProgram: drop, deleteShader: drop, deleteFramebuffer: drop,
    getExtension: () => fail === 'no-extension' ? null : { COMPLETION_STATUS_KHR: 5 },
    getProgramParameter: (_: unknown, key: number) => key === 5 ? fail !== 'pending' : fail !== 'link',
    checkFramebufferStatus: () => fail === 'fbo' ? 0 : 4,
    getUniformLocation: (_: unknown, name: string) => name,
    isContextLost: () => false,
    shaderSource: noop, compileShader: noop, attachShader: noop, linkProgram: noop,
    bindTexture: noop, texImage2D: noop, texStorage2D: vi.fn(), texParameteri: noop,
    bindFramebuffer: noop, framebufferTexture2D: noop, activeTexture: noop,
    disable: noop, useProgram: noop, viewport: vi.fn(), drawArrays: vi.fn(),
    generateMipmap: vi.fn(), uniform4f: vi.fn(), uniform2f: vi.fn(), uniform3f: vi.fn(), uniform3fv: vi.fn(),
  }
  const ready = vi.fn()
  const canBake = vi.fn(() => true)
  const surface = prepareAtlasPlanetSurface(fake as unknown as WebGL2RenderingContext, ready, canBake)
  return { surface, step, drain, fake, ready, live, frames, drop, canBake }
}

afterEach(() => vi.unstubAllGlobals())

describe('Star atlas · session coasts', () => {
  it('pins the orientation of old sessions across releases and separates similar identifiers', () => {
    expect(atlasSurfaceSeed('session-7dcf3a2e-5b45-4c31-93a7-000000000001')).toBe(1014425773)
    expect(atlasSurfaceSeed('session-7dcf3a2e-5b45-4c31-93a7-000000000002')).toBe(116532373)
  })

  it('defers all work, bakes a complete shared mip chain exactly once, then preserves ring and tidal uniforms', () => {
    const { surface, step, drain, fake, ready, live, frames } = fixture()
    expect(surface.ready).toBeNull()
    expect(live.size).toBe(0)
    expect(fake.createProgram).not.toHaveBeenCalled()
    step()
    expect(fake.drawArrays).not.toHaveBeenCalled()
    while (fake.viewport.mock.calls.length === 0 && frames.size > 0) step()
    expect(surface.ready).toBeNull()
    expect(ready).not.toHaveBeenCalled()
    drain()
    expect(ready).toHaveBeenCalledTimes(1)
    expect(fake.generateMipmap).toHaveBeenCalledTimes(1)
    expect(live.size).toBe(2) // one program, one mipmapped texture
    expect(fake.texStorage2D).toHaveBeenCalledTimes(1)
    expect(fake.texStorage2D.mock.calls[0]!.slice(3)).toEqual([1024, 512])
    let row = 0
    for (const [x, y, w, h] of fake.viewport.mock.calls) {
      expect([x, y, w]).toEqual([0, row, 1024])
      expect(w * h).toBeLessThanOrEqual(8192)
      row += h
    }
    expect(row).toBe(512)
    const item: AtlasDrawItemBody = {
      kind: 'body', mode: 1, ndcX: 0, ndcY: 0, vz: 1, pxR: 112,
      lightDir: [1, 0, 0], col: [1, 1, 1], accent: [1, .8, .6],
      flags: .6, alpha: .42, pulse: .72, stretch: [.2, .4], surfaceSeed: atlasSurfaceSeed('harbour'),
    }
    const { draw, setView } = surface.ready!
    setView({ camPos: [10, 0, 0], camRight: [0, 0, -1], camUp: [0, 1, 0], camFwd: [-1, 0, 0] })
    draw({ ...item, lightDir: [0, 0, -1] }, .2, .2, 1)
    expect(fake.uniform3fv).toHaveBeenCalledWith('uCamRight', [0, 0, -1])
    expect(fake.uniform3fv).toHaveBeenCalledWith('uCamUp', [0, 1, 0])
    expect(fake.uniform3fv).toHaveBeenCalledWith('uLightDir', [0, 0, -1])
    draw({ ...item, pxR: 44 }, .1, .1, 2)
    const [a, b] = fake.uniform4f.mock.calls
    expect(a![1]).toBeCloseTo(94.08)
    expect(b![1]).toBeCloseTo(36.96)
    expect(a![2]).toBeCloseTo(2 / 94.08)
    expect(b![2]).toBeCloseTo(1 / 36.96)
    expect(b!.slice(3)).toEqual(a!.slice(3))
    expect(fake.uniform3f).toHaveBeenCalledWith('uState', .6, .72, .42)
    expect(fake.uniform2f).toHaveBeenCalledWith('uStretch', .2, .4)
    expect(fake.createTexture).toHaveBeenCalledTimes(2) // noise and output, no per-session allocations
    surface.dispose()
    expect(live.size).toBe(0)
  })

  it.each([0, 1, 2, 7, 19])('cancels queued work and releases every handle on disposal at step %i', count => {
    const { surface, step, drain, fake, live, frames, drop } = fixture()
    for (let i = 0; i < count; i++) step()
    const draws = fake.drawArrays.mock.calls.length
    surface.dispose()
    const releases = drop.mock.calls.length
    surface.dispose()
    expect(frames.size).toBe(0)
    drain()
    expect(surface.ready).toBeNull()
    expect(live.size).toBe(0)
    expect(drop).toHaveBeenCalledTimes(releases)
    expect(fake.drawArrays).toHaveBeenCalledTimes(draws)
  })

  it.each(['link', 'texture', 'fbo', 'pending'] as const)('keeps the analytic fallback and releases partial resources on %s failure', fail => {
    const { surface, drain, live, ready } = fixture(fail)
    drain()
    expect(surface.ready).toBeNull()
    expect(ready).not.toHaveBeenCalled()
    expect(live.size).toBe(0)
  })

  it('sleeps between strips without polling, then resumes the same map on wake', () => {
    const { surface, step, drain, fake, frames, ready, canBake, live } = fixture()
    step()
    step()
    step()
    expect(fake.viewport).toHaveBeenCalledTimes(1)
    canBake.mockReturnValue(false)
    step()
    surface.resume()
    expect(frames.size).toBe(0)
    expect(ready).not.toHaveBeenCalled()
    canBake.mockReturnValue(true)
    surface.resume()
    surface.resume()
    expect(frames.size).toBe(1)
    drain()
    expect(ready).toHaveBeenCalledTimes(1)
    expect(fake.createTexture).toHaveBeenCalledTimes(2)
    expect(fake.viewport).toHaveBeenCalledTimes(64)
    surface.dispose()
    expect(live.size).toBe(0)
  })

  it('does not require the parallel compilation extension', () => {
    const { surface, drain, ready, live } = fixture('no-extension')
    drain()
    expect(ready).toHaveBeenCalledTimes(1)
    surface.dispose()
    expect(live.size).toBe(0)
  })
})
