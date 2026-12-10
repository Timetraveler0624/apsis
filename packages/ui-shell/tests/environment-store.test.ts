import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageLike } from '../src/client/shell/layout-store.js'
import {
  createWindowEnvironmentStore,
  DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
  evaluateRealWeatherFeed,
  NoRepeatShuffleBag,
  readPersistedWindowEnvironmentSettings,
  REAL_WEATHER_STALE_MS,
  resetDefaultWindowEnvironmentStoreForTest,
  resolveRealTimeOfDay,
  resolveRealTimePhase,
  SHUFFLE_DWELL_MAX_MS,
  SHUFFLE_DWELL_MIN_MS,
  useWindowEnvironment,
  useWindowEnvironmentStore,
  WINDOW_ENVIRONMENT_STORAGE_KEY,
  WindowEnvironmentProvider,
  writePersistedWindowEnvironmentSettings,
} from '../src/client/home/rain/index.js'

function createMemoryStorage(
  initial?: Record<string, string>,
): StorageLike & { readonly data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null
    },
    setItem(key, value) {
      data.set(key, value)
    },
  }
}

afterEach(() => {
  resetDefaultWindowEnvironmentStoreForTest()
})

describe('environment-store defaults, sanitization, and persistence', () => {
  it('initializes with all product-approved defaults and initial resolved rain weather', () => {
    const nightTs = new Date(2026, 11, 1, 21, 30, 0).getTime()
    const storage = createMemoryStorage()
    const store = createWindowEnvironmentStore({
      storage,
      now: () => nightTs,
      seed: 42,
    })

    const state = store.getState()
    expect(state.settings).toEqual(DEFAULT_WINDOW_ENVIRONMENT_SETTINGS)
    expect(state.settings.timeMode).toBe('real')
    expect(state.settings.weatherMode).toBe('shuffle')
    expect(state.settings.rainEnabled).toBe(true)
    expect(state.settings.backdropSource).toBe('image')
    expect(state.settings.backdropPresetId).toBe('city')
    expect(state.settings.qualityTier).toBe('auto')
    expect(state.settings.themeTintStrength).toBe(0.5)
    expect(state.settings.dayLuminanceCeiling).toBe(0.85)
    expect(state.settings.glassClarity).toBe(0.85)
    expect(state.settings.foregroundDensity).toBe('standard')
    expect(state.settings.hideAwayWhenEmpty).toBe(false)

    expect(state.resolvedTime).toBe('night')
    expect(state.resolvedWeather).toBe('rain')
    expect(state.effectiveRainActive).toBe(true)
    expect(state.media).toEqual({
      customImageUrl: null,
      customImageName: null,
      customVideoUrl: null,
      customVideoName: null,
    })

    store.dispose()
  })

  it('persists updates under WINDOW_ENVIRONMENT_STORAGE_KEY and clamps invalid values on hydration', () => {
    const storage = createMemoryStorage()
    const storeA = createWindowEnvironmentStore({
      storage,
      now: () => new Date(2026, 11, 1, 14, 0, 0).getTime(),
      seed: 100,
    })

    expect(storeA.getState().resolvedTime).toBe('day')

    storeA.updateSettings({
      timeMode: 'night',
      weatherMode: 'clear',
      rainEnabled: false,
      backdropSource: 'procedural',
      backdropPresetId: 'harbor' as unknown as 'city',
      qualityTier: 'low',
      themeTintStrength: 1.8, // clamped to 1
      dayLuminanceCeiling: 0.1, // clamped to 0.35
      glassClarity: -0.4, // clamped to 0
      foregroundDensity: 'airy',
      hideAwayWhenEmpty: true,
    })

    const rawStored = storage.data.get(WINDOW_ENVIRONMENT_STORAGE_KEY)
    expect(rawStored).toBeDefined()
    expect(rawStored).not.toContain('customImageUrl')
    expect(rawStored).not.toContain('customVideoUrl')

    const storeB = createWindowEnvironmentStore({
      storage,
      now: () => new Date(2026, 11, 1, 14, 0, 0).getTime(),
      seed: 100,
    })
    // Cold reload normalizes retired `rainEnabled: false` back to `true` and legacy `'harbor'` to `'city'`
    expect(storeB.getState().settings).toEqual({
      timeMode: 'night',
      weatherMode: 'clear',
      rainEnabled: true,
      backdropSource: 'procedural',
      backdropPresetId: 'city',
      qualityTier: 'low',
      themeTintStrength: 1,
      dayLuminanceCeiling: 0.35,
      glassClarity: 0,
      foregroundDensity: 'airy',
      hideAwayWhenEmpty: true,
    })

    // Corrupt storage falls back cleanly to defaults
    storage.setItem(WINDOW_ENVIRONMENT_STORAGE_KEY, '{not-valid-json')
    expect(readPersistedWindowEnvironmentSettings(storage)).toEqual(
      DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
    )

    storeA.dispose()
    storeB.dispose()
  })

  it('resolves local real-time boundaries cleanly (06:00-17:59 day, 18:00-05:59 night)', () => {
    expect(resolveRealTimeOfDay(new Date(2026, 11, 1, 5, 59, 0).getTime())).toBe(
      'night',
    )
    expect(resolveRealTimeOfDay(new Date(2026, 11, 1, 6, 0, 0).getTime())).toBe(
      'day',
    )
    expect(resolveRealTimeOfDay(new Date(2026, 11, 1, 17, 59, 0).getTime())).toBe(
      'day',
    )
    expect(resolveRealTimeOfDay(new Date(2026, 11, 1, 18, 0, 0).getTime())).toBe(
      'night',
    )
  })

  it('resolves 4-phase local wall-clock slots cleanly (morning / noon / evening / night)', () => {
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 4, 59, 0).getTime())).toBe('night')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 5, 0, 0).getTime())).toBe('morning')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 9, 59, 0).getTime())).toBe('morning')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 10, 0, 0).getTime())).toBe('noon')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 16, 59, 0).getTime())).toBe('noon')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 17, 0, 0).getTime())).toBe('evening')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 20, 59, 0).getTime())).toBe('evening')
    expect(resolveRealTimePhase(new Date(2026, 11, 1, 21, 0, 0).getTime())).toBe('night')
  })
})

describe('environment-store §9.1 Fisher-Yates no-repeat shuffle and hidden timer freeze', () => {
  it('never emits consecutive identical items across 500 draws for 2-item and 4-item bags', () => {
    let s = 1234567
    const rand = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return s / 4294967296
    }

    const bag2 = new NoRepeatShuffleBag(['rain', 'clear'] as const, rand, 'rain')
    let prev2: 'rain' | 'clear' = 'rain'
    for (let i = 0; i < 200; i++) {
      const next = bag2.draw()
      expect(next).not.toBe(prev2)
      prev2 = next
    }

    const items4 = ['a', 'b', 'c', 'd'] as const
    const bag4 = new NoRepeatShuffleBag(items4, rand, 'a')
    let prev4: (typeof items4)[number] = 'a'
    const counts: Record<string, number> = { a: 0, b: 0, c: 0, d: 0 }
    for (let i = 0; i < 400; i++) {
      const next = bag4.draw()
      expect(next).not.toBe(prev4)
      counts[next] = (counts[next] ?? 0) + 1
      prev4 = next
    }
    expect(counts.a).toBe(100)
    expect(counts.b).toBe(100)
    expect(counts.c).toBe(100)
    expect(counts.d).toBe(100)
  })

  it('samples dwell in [35m, 55m], transitions without repeats, and freezes countdown while document.hidden', () => {
    let nowMs = new Date(2026, 11, 1, 20, 0, 0).getTime()
    const storage = createMemoryStorage()
    const store = createWindowEnvironmentStore({
      storage,
      now: () => nowMs,
      seed: 98765,
    })

    const initial = store.getState()
    expect(initial.resolvedWeather).toBe('rain')
    expect(initial.weatherShuffle.totalDwellMs).toBeGreaterThanOrEqual(
      SHUFFLE_DWELL_MIN_MS,
    )
    expect(initial.weatherShuffle.totalDwellMs).toBeLessThanOrEqual(
      SHUFFLE_DWELL_MAX_MS,
    )

    // Advance 15 minutes visibly
    const fifteenMin = 15 * 60 * 1000
    nowMs += fifteenMin
    store.syncClock(nowMs)
    const afterVisible = store.getState()
    expect(afterVisible.weatherShuffle.remainingDwellMs).toBe(
      initial.weatherShuffle.remainingDwellMs - fifteenMin,
    )
    expect(afterVisible.resolvedWeather).toBe('rain')

    // Hide document: countdown must freeze completely even across 4 hours of hidden wall time!
    store.setHidden(true, nowMs)
    const frozenRemaining = store.getState().weatherShuffle.remainingDwellMs
    nowMs += 4 * 60 * 60 * 1000
    store.syncClock(nowMs)
    store.advanceClock(60 * 60 * 1000, nowMs)
    expect(store.getState().hidden).toBe(true)
    expect(store.getState().weatherShuffle.remainingDwellMs).toBe(frozenRemaining)
    expect(store.getState().resolvedWeather).toBe('rain')

    // Unhide: hidden duration is discarded; countdown resumes from exact frozen value
    store.setHidden(false, nowMs)
    expect(store.getState().hidden).toBe(false)
    expect(store.getState().weatherShuffle.remainingDwellMs).toBe(frozenRemaining)

    // Advance visibly just past frozenRemaining -> flips from 'rain' to 'clear'
    nowMs += frozenRemaining + 1000
    store.syncClock(nowMs)
    const flipped = store.getState()
    expect(flipped.resolvedWeather).toBe('clear')
    expect(flipped.weatherShuffle.totalDwellMs).toBeGreaterThanOrEqual(
      SHUFFLE_DWELL_MIN_MS,
    )
    expect(flipped.weatherShuffle.totalDwellMs).toBeLessThanOrEqual(
      SHUFFLE_DWELL_MAX_MS,
    )

    // Advance visibly past next dwell -> flips back to 'rain'
    const nextRem = flipped.weatherShuffle.remainingDwellMs
    nowMs += nextRem + 1000
    store.syncClock(nowMs)
    expect(store.getState().resolvedWeather).toBe('rain')

    store.dispose()
  })
})

describe('environment-store RealWeatherFeedSnapshot evaluation and non-destructive fallback', () => {
  it('classifies no-city, service-error, stale (>3h), and available snapshots with concrete reason keys', () => {
    const nowMs = 1_700_000_000_000

    expect(evaluateRealWeatherFeed(null, nowMs)).toEqual({
      available: false,
      reason: 'no-city',
      reasonKey: 'home.env.realWeather.noCity',
      resolvedWeather: null,
    })

    expect(
      evaluateRealWeatherFeed({ city: '   ', status: 'ok', weatherKind: 'rain', updatedAtMs: nowMs }, nowMs),
    ).toEqual({
      available: false,
      reason: 'no-city',
      reasonKey: 'home.env.realWeather.noCity',
      resolvedWeather: null,
    })

    expect(
      evaluateRealWeatherFeed(
        { city: 'Shanghai', status: 'error', errorMessage: '503', weatherKind: 'rain', updatedAtMs: nowMs },
        nowMs,
      ),
    ).toEqual({
      available: false,
      reason: 'service-error',
      reasonKey: 'home.env.realWeather.serviceError',
      resolvedWeather: null,
    })

    expect(
      evaluateRealWeatherFeed(
        {
          city: 'Shanghai',
          status: 'ok',
          weatherKind: 'clear',
          updatedAtMs: nowMs - REAL_WEATHER_STALE_MS - 1,
        },
        nowMs,
      ),
    ).toEqual({
      available: false,
      reason: 'stale',
      reasonKey: 'home.env.realWeather.stale',
      resolvedWeather: null,
    })

    expect(
      evaluateRealWeatherFeed(
        {
          city: 'Shanghai',
          status: 'ok',
          weatherKind: 'clear',
          updatedAtMs: nowMs - REAL_WEATHER_STALE_MS + 60_000,
        },
        nowMs,
      ),
    ).toEqual({
      available: true,
      reason: null,
      reasonKey: null,
      resolvedWeather: 'clear',
    })
  })

  it('auto-falls-back to shuffle when real weather fails or expires WITHOUT mutating persisted weatherMode="real", and recovers cleanly', () => {
    let nowMs = new Date(2026, 11, 1, 21, 0, 0).getTime()
    const storage = createMemoryStorage()
    const store = createWindowEnvironmentStore({
      storage,
      now: () => nowMs,
      seed: 555,
      initialRealWeatherFeed: {
        city: 'Hangzhou',
        status: 'ok',
        weatherKind: 'clear',
        updatedAtMs: nowMs,
      },
    })

    store.setWeatherMode('real')
    expect(store.getState().settings.weatherMode).toBe('real')
    expect(store.getState().resolvedWeather).toBe('clear')
    expect(store.getState().realWeatherFallbackActive).toBe(false)
    expect(store.getState().realWeatherEvaluation.available).toBe(true)

    // Mid-flight service error -> falls back to shuffle ('rain') while keeping persisted weatherMode='real'
    store.setRealWeatherFeed(
      {
        city: 'Hangzhou',
        status: 'error',
        errorMessage: 'upstream timeout',
        updatedAtMs: nowMs,
      },
      nowMs,
    )
    expect(store.getState().realWeatherEvaluation.available).toBe(false)
    expect(store.getState().realWeatherEvaluation.reason).toBe('service-error')
    expect(store.getState().realWeatherFallbackActive).toBe(true)
    expect(store.getState().resolvedWeather).toBe('rain')
    expect(store.getState().settings.weatherMode).toBe('real')
    expect(readPersistedWindowEnvironmentSettings(storage).weatherMode).toBe('real')

    // Recovery -> reason disappears and resolvedWeather returns to real feed
    nowMs += 60_000
    store.setRealWeatherFeed(
      {
        city: 'Hangzhou',
        status: 'ok',
        weatherKind: 'clear',
        updatedAtMs: nowMs,
      },
      nowMs,
    )
    expect(store.getState().realWeatherEvaluation.available).toBe(true)
    expect(store.getState().realWeatherEvaluation.reason).toBeNull()
    expect(store.getState().realWeatherEvaluation.reasonKey).toBeNull()
    expect(store.getState().realWeatherFallbackActive).toBe(false)
    expect(store.getState().resolvedWeather).toBe('clear')

    // Stale >3h via clock advance -> falls back without mutating persisted 'real'
    nowMs += REAL_WEATHER_STALE_MS + 10_000
    store.syncClock(nowMs)
    expect(store.getState().realWeatherEvaluation.available).toBe(false)
    expect(store.getState().realWeatherEvaluation.reason).toBe('stale')
    expect(store.getState().realWeatherFallbackActive).toBe(true)
    expect(store.getState().settings.weatherMode).toBe('real')
    expect(readPersistedWindowEnvironmentSettings(storage).weatherMode).toBe('real')

    store.dispose()
  })
})

describe('environment-store rainEnabled toggle, custom media revocation, and React hook', () => {
  it('toggles rainEnabled cleanly without overwriting weatherMode', () => {
    const storage = createMemoryStorage()
    const store = createWindowEnvironmentStore({ storage, seed: 77 })

    expect(store.getState().resolvedWeather).toBe('rain')
    expect(store.getState().effectiveRainActive).toBe(true)

    store.setRainEnabled(false)
    expect(store.getState().settings.rainEnabled).toBe(false)
    expect(store.getState().resolvedWeather).toBe('rain')
    expect(store.getState().effectiveRainActive).toBe(false)
    expect(readPersistedWindowEnvironmentSettings(storage).rainEnabled).toBe(false)

    store.setRainEnabled(true)
    expect(store.getState().effectiveRainActive).toBe(true)

    store.setWeatherMode('clear')
    expect(store.getState().effectiveRainActive).toBe(false)

    store.dispose()
  })

  it('revokes replaced, cleared, and disposed blob object URLs while leaving non-owned URLs untouched', () => {
    const revoked: string[] = []
    const revokeSpy = vi.fn((url: string) => {
      revoked.push(url)
    })
    const storage = createMemoryStorage()
    const store = createWindowEnvironmentStore({
      storage,
      revokeObjectURL: revokeSpy,
      seed: 12,
    })

    // Attach custom image blob URL + activate
    store.setCustomImage('blob:http://localhost/img-1', 'rain-night.png', {
      activate: true,
    })
    expect(store.getState().media.customImageUrl).toBe('blob:http://localhost/img-1')
    expect(store.getState().media.customImageName).toBe('rain-night.png')
    expect(store.getState().settings.backdropSource).toBe('image')
    expect(store.getState().settings.backdropPresetId).toBe('custom')
    expect(revoked).toEqual([])

    // Updating only the display name with the exact same URL must NOT revoke it
    store.setCustomImage('blob:http://localhost/img-1', 'renamed.png')
    expect(revoked).toEqual([])
    expect(store.getState().media.customImageName).toBe('renamed.png')

    // Replacing with a new blob URL revokes the old one
    store.setCustomImage('blob:http://localhost/img-2', 'harbor.png')
    expect(revoked).toEqual(['blob:http://localhost/img-1'])

    // Clearing revokes the active blob URL
    store.clearCustomImage()
    expect(revoked).toEqual([
      'blob:http://localhost/img-1',
      'blob:http://localhost/img-2',
    ])
    expect(store.getState().media.customImageUrl).toBeNull()
    expect(store.getState().media.customImageName).toBeNull()

    // Non-blob data URL is not revoked on replace/clear unless ownsObjectUrl is true
    store.setCustomImage('data:image/webp;base64,AAAA', 'inline.webp')
    store.clearCustomImage()
    expect(revoked).toHaveLength(2)

    // Video object URLs follow identical lifecycle + cleanup on dispose()
    store.setCustomVideo('blob:http://localhost/vid-1', 'loop1.mp4', {
      activate: true,
    })
    expect(store.getState().settings.backdropSource).toBe('video')
    store.setCustomVideo('blob:http://localhost/vid-2', 'loop2.webm')
    expect(revoked).toEqual([
      'blob:http://localhost/img-1',
      'blob:http://localhost/img-2',
      'blob:http://localhost/vid-1',
    ])

    store.dispose()
    expect(revoked).toEqual([
      'blob:http://localhost/img-1',
      'blob:http://localhost/img-2',
      'blob:http://localhost/vid-1',
      'blob:http://localhost/vid-2',
    ])
  })

  it('exposes live state via useWindowEnvironment hook', () => {
    const store = createWindowEnvironmentStore({
      storage: null,
      now: () => new Date(2026, 11, 1, 10, 0, 0).getTime(),
      seed: 33,
    })
    store.setGlassClarity(0.6)

    function Probe() {
      const env = useWindowEnvironment(store)
      return createElement(
        'span',
        null,
        `${env.resolvedTime}|${env.resolvedWeather}|${env.settings.backdropPresetId}|${env.settings.glassClarity}|${env.settings.rainEnabled}`,
      )
    }

    const html = renderToStaticMarkup(createElement(Probe))
    expect(html).toBe('<span>day|rain|city|0.6|true</span>')
    store.dispose()
  })

  it('subscribes to document.visibilitychange directly to freeze shuffle dwell and unsubscribes on dispose', () => {
    const prevDoc = globalThis.document
    let hiddenVal = false
    const docListeners = new Set<() => void>()
    const fakeDoc = {
      get hidden() {
        return hiddenVal
      },
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (type === 'visibilitychange') docListeners.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        if (type === 'visibilitychange') docListeners.delete(fn)
      }),
    }
    Object.defineProperty(globalThis, 'document', {
      value: fakeDoc,
      configurable: true,
      writable: true,
    })

    try {
      let nowMs = new Date(2026, 11, 1, 20, 0, 0).getTime()
      const store = createWindowEnvironmentStore({
        storage: null,
        now: () => nowMs,
        seed: 2026,
      })
      expect(docListeners.size).toBe(1)

      const initialRem = store.getState().weatherShuffle.remainingDwellMs
      hiddenVal = true
      for (const fn of [...docListeners]) fn()
      expect(store.getState().hidden).toBe(true)

      nowMs += 2 * 60 * 60 * 1000
      store.syncClock(nowMs)
      expect(store.getState().weatherShuffle.remainingDwellMs).toBe(initialRem)

      hiddenVal = false
      for (const fn of [...docListeners]) fn()
      expect(store.getState().hidden).toBe(false)
      expect(store.getState().weatherShuffle.remainingDwellMs).toBe(initialRem)

      store.dispose()
      expect(docListeners.size).toBe(0)
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: prevDoc,
        configurable: true,
        writable: true,
      })
    }
  })

  it('maintains custom image preset coherence across clear, direct select, and cold reload', () => {
    const storage = createMemoryStorage()
    const storeA = createWindowEnvironmentStore({ storage, seed: 88 })

    // Legacy retired preset id ('harbor') falls back cleanly to 'city'
    storeA.setBackdropPresetId('harbor' as unknown as 'city')
    expect(storeA.getState().settings.backdropPresetId).toBe('city')

    // Attempting to select 'custom' without a loaded URL normalizes back to 'city'
    storeA.setBackdropPresetId('custom')
    expect(storeA.getState().settings.backdropPresetId).toBe('city')

    // Activating custom image sets 'custom', and clearing falls back to 'city'
    storeA.setCustomImage('blob:http://localhost/custom-1', 'window.png', {
      activate: true,
    })
    expect(storeA.getState().settings.backdropPresetId).toBe('custom')
    storeA.clearCustomImage()
    expect(storeA.getState().settings.backdropPresetId).toBe('city')
    expect(readPersistedWindowEnvironmentSettings(storage).backdropPresetId).toBe(
      'city',
    )

    // Cold reload with persisted 'custom' preset and no runtime URL normalizes back to 'city'
    storage.setItem(
      WINDOW_ENVIRONMENT_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
        backdropPresetId: 'custom',
      }),
    )
    const storeB = createWindowEnvironmentStore({ storage, seed: 88 })
    expect(storeB.getState().settings.backdropPresetId).toBe('city')

    storeA.dispose()
    storeB.dispose()
  })

  it('falls back gracefully when accessing globalThis.localStorage throws SecurityError', () => {
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: storage denied')
      },
    })

    try {
      expect(readPersistedWindowEnvironmentSettings()).toEqual(
        DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
      )
      expect(() =>
        writePersistedWindowEnvironmentSettings(
          DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
        ),
      ).not.toThrow()

      const store = createWindowEnvironmentStore({ seed: 91 })
      expect(store.getState().settings).toEqual(
        DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
      )
      expect(() => store.setRainEnabled(false)).not.toThrow()
      expect(store.getState().settings.rainEnabled).toBe(false)
      store.dispose()
    } finally {
      if (prevDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevDesc)
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage
      }
    }
  })

  it('provides plugin-scoped store via WindowEnvironmentProvider and revokes media on dispose', () => {
    const revoked: string[] = []
    const scopedStore = createWindowEnvironmentStore({
      storage: null,
      now: () => new Date(2026, 11, 1, 22, 0, 0).getTime(),
      revokeObjectURL: (url) => revoked.push(url),
      seed: 101,
    })
    scopedStore.setBackdropPresetId('city')
    scopedStore.setCustomImage('blob:http://localhost/scoped-img', 'img.png', {
      activate: true,
    })
    scopedStore.setCustomVideo('blob:http://localhost/scoped-vid', 'vid.webm')

    function Consumer() {
      const resolvedStore = useWindowEnvironmentStore()
      const env = useWindowEnvironment()
      return createElement(
        'span',
        null,
        `${resolvedStore === scopedStore}|${env.settings.backdropPresetId}|${env.media.customImageName}`,
      )
    }

    const html = renderToStaticMarkup(
      createElement(
        WindowEnvironmentProvider,
        { store: scopedStore },
        createElement(Consumer),
      ),
    )
    expect(html).toBe('<span>true|custom|img.png</span>')

    scopedStore.dispose()
    scopedStore.dispose() // idempotent
    expect(revoked).toEqual([
      'blob:http://localhost/scoped-img',
      'blob:http://localhost/scoped-vid',
    ])
  })
})
