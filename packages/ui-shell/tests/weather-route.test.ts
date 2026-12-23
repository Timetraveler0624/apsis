import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CURATED_WEATHER_CITIES,
  findCuratedWeatherCity,
  searchCuratedWeatherCities,
} from '../src/shared/weather-cities.js'
import {
  APSIS_WEATHER_ROUTE_PATH,
  APSIS_WEATHER_STREAM_TOPIC,
  MET_NORWAY_ATTRIBUTION,
  OPEN_METEO_ATTRIBUTION,
  REAL_WEATHER_POLL_INTERVAL_MS,
  REAL_WEATHER_STALE_MS,
  REAL_WEATHER_USER_AGENT,
  createRealWeatherController,
  mapMetNorwaySymbolToWeatherKind,
  mapOpenMeteoWmoToWeatherKind,
  mountWeatherWebRoute,
  resolveWeatherCacheDir,
  type FetchLike,
} from '../src/weather-route.js'
import { apply as applyUiShell } from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'apsis-weather-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows handle teardown races
    }
  }
})

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function makeMockRequest(options: {
  method?: string
  url?: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage & EventEmitter
  emitter.method = options.method ?? 'GET'
  emitter.url = options.url ?? APSIS_WEATHER_ROUTE_PATH
  emitter.headers = { ...(options.headers ?? {}) }
  if (options.body !== undefined) {
    queueMicrotask(() => {
      emitter.emit('data', Buffer.from(options.body!, 'utf8'))
      emitter.emit('end')
    })
  } else {
    queueMicrotask(() => {
      emitter.emit('end')
    })
  }
  return emitter
}

function makeMockResponse(): {
  res: ServerResponse
  getStatus: () => number
  getHeaders: () => Record<string, string>
  getJson: () => unknown
} {
  let statusCode = 200
  const headers: Record<string, string> = {}
  let rawBody = ''
  const res = {
    writeHead(status: number, hdrs?: Record<string, string>) {
      statusCode = status
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v
        }
      }
      return this
    },
    setHeader(key: string, val: string) {
      headers[key.toLowerCase()] = val
    },
    end(chunk?: string) {
      if (typeof chunk === 'string') rawBody += chunk
    },
  } as unknown as ServerResponse

  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getJson: () => (rawBody ? JSON.parse(rawBody) : null),
  }
}

describe('weather-cities catalog', () => {
  it('provides >= 120 real cities with coarse 2dp coordinates and exact/search matching', () => {
    expect(CURATED_WEATHER_CITIES.length).toBeGreaterThanOrEqual(120)
    const ids = new Set<string>()
    for (const city of CURATED_WEATHER_CITIES) {
      expect(ids.has(city.id)).toBe(false)
      ids.add(city.id)
      expect(Number.isFinite(city.lat)).toBe(true)
      expect(Number.isFinite(city.lon)).toBe(true)
      expect(Math.round(city.lat * 100) / 100).toBe(city.lat)
      expect(Math.round(city.lon * 100) / 100).toBe(city.lon)
    }

    expect(findCuratedWeatherCity('杭州市')?.id).toBe('hangzhou')
    expect(findCuratedWeatherCity('  Beijing ')?.id).toBe('beijing')
    expect(findCuratedWeatherCity('PEKING')?.id).toBe('beijing')
    expect(findCuratedWeatherCity('Tromso')?.id).toBe('tromso')
    expect(findCuratedWeatherCity('Zürich')?.id).toBe('zurich')
    expect(findCuratedWeatherCity('胡志明市')?.id).toBe('ho-chi-minh')
    expect(findCuratedWeatherCity('   ')).toBeNull()
    expect(findCuratedWeatherCity('UnknownTinyVillage123')).toBeNull()

    const defaults = searchCuratedWeatherCities('', 10)
    expect(defaults).toHaveLength(10)
    expect(defaults[0]?.id).toBe('beijing')

    const norway = searchCuratedWeatherCities('Norway', 10)
    expect(norway.some((c) => c.id === 'bergen')).toBe(true)
    expect(norway.some((c) => c.id === 'oslo')).toBe(true)

    const zhSearch = searchCuratedWeatherCities('西雅', 5)
    expect(zhSearch[0]?.id).toBe('seattle')
  })
})

describe('weather-route §9.1 no-key weather controller', () => {
  it('makes ZERO outbound HTTP requests when disabled or city is blank', async () => {
    const fetchMock = vi.fn<FetchLike>()
    const ctrl = createRealWeatherController({
      initialConfig: { enabled: false, city: '', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: fetchMock,
    })

    ctrl.start()
    const state1 = ctrl.getState()
    expect(state1.enabled).toBe(false)
    expect(state1.feed.city).toBeNull()
    expect(state1.nextRefreshAtMs).toBeNull()
    expect(state1.sourceAttribution).toBe(MET_NORWAY_ATTRIBUTION)

    await ctrl.refresh({ force: true })
    await ctrl.configure({ enabled: true, city: '   ' })
    await ctrl.refresh({ force: true })
    expect(fetchMock).not.toHaveBeenCalled()
    ctrl.dispose()
  })

  it('uses curated city coordinates with zero external geocoding calls and sends MET Norway User-Agent', async () => {
    let clock = 1_700_000_000_000
    const fetchMock = vi.fn<FetchLike>(async (url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('user-agent')).toBe(REAL_WEATHER_USER_AGENT)
      expect(url).toBe('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=30.27&lon=120.15')
      return jsonResponse(
        {
          properties: {
            timeseries: [
              {
                data: {
                  next_1_hours: { summary: { symbol_code: 'lightrain' } },
                },
              },
            ],
          },
        },
        200,
        {
          'last-modified': 'Wed, 02 Dec 2026 03:00:00 GMT',
          expires: new Date(clock + 45 * 60 * 1000).toUTCString(),
        },
      )
    })

    const ctrl = createRealWeatherController({
      initialConfig: { enabled: false, city: '', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: fetchMock,
      now: () => clock,
      random: () => 0,
    })

    const state = await ctrl.configure({ enabled: true, city: '杭州市' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(state.resolvedCityName).toBe('杭州')
    expect(state.feed.status).toBe('ok')
    expect(state.feed.weatherKind).toBe('rain')
    expect(state.feed.updatedAtMs).toBe(clock)
    expect(state.feed.errorMessage).toBeNull()
    // Honored Expires header (45 min > 30 min poll floor)
    expect(state.nextRefreshAtMs).toBe(clock + 45 * 60 * 1000)

    // Subsequent refresh sends If-Modified-Since and handles 304 without body re-parse
    clock += 50 * 60 * 1000
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('if-modified-since')).toBe('Wed, 02 Dec 2026 03:00:00 GMT')
      return new Response(null, {
        status: 304,
        headers: { expires: new Date(clock + 35 * 60 * 1000).toUTCString() },
      })
    })

    const after304 = await ctrl.refresh({ force: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(after304.feed.status).toBe('ok')
    expect(after304.feed.weatherKind).toBe('rain')
    expect(after304.feed.updatedAtMs).toBe(clock)
    expect(after304.lastFetchError).toBeNull()
    ctrl.dispose()
  })

  it('maps MET Norway symbols (including next_6_hours fallback) and Open-Meteo WMO codes accurately', async () => {
    expect(mapMetNorwaySymbolToWeatherKind('heavyrainandthunder')).toBe('rain')
    expect(mapMetNorwaySymbolToWeatherKind('sleetshowers_day')).toBe('rain')
    expect(mapMetNorwaySymbolToWeatherKind('lightdrizzle')).toBe('rain')
    expect(mapMetNorwaySymbolToWeatherKind('clearsky_night')).toBe('clear')
    expect(mapMetNorwaySymbolToWeatherKind('heavysnow')).toBe('clear')

    expect(mapOpenMeteoWmoToWeatherKind(51)).toBe('rain')
    expect(mapOpenMeteoWmoToWeatherKind(65)).toBe('rain')
    expect(mapOpenMeteoWmoToWeatherKind(82)).toBe('rain')
    expect(mapOpenMeteoWmoToWeatherKind(95)).toBe('rain')
    expect(mapOpenMeteoWmoToWeatherKind(0)).toBe('clear')
    expect(mapOpenMeteoWmoToWeatherKind(3)).toBe('clear')
    expect(mapOpenMeteoWmoToWeatherKind(71)).toBe('clear')

    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('open-meteo.com')) {
        expect(url).toBe('https://api.open-meteo.com/v1/forecast?latitude=60.39&longitude=5.32&current=weather_code')
        return jsonResponse({ current: { weather_code: 63 } })
      }
      return jsonResponse({
        properties: {
          timeseries: [{ data: { next_6_hours: { summary: { symbol_code: 'partlycloudy_day' } } } }],
        },
      })
    })

    const ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Bergen', provider: 'open-meteo' },
      cacheDir: null,
      fetchImpl: fetchMock,
      random: () => 0,
    })

    const omState = await ctrl.refresh({ force: true })
    expect(omState.provider).toBe('open-meteo')
    expect(omState.sourceAttribution).toBe(OPEN_METEO_ATTRIBUTION)
    expect(omState.feed.weatherKind).toBe('rain')

    const metState = await ctrl.configure({ provider: 'met-norway' })
    expect(metState.sourceAttribution).toBe(MET_NORWAY_ATTRIBUTION)
    expect(metState.feed.weatherKind).toBe('clear')
    ctrl.dispose()
  })

  it('geocodes unlisted cities once, rounds coords to 2dp, persists cache under DSH_HOME, and skips fresh startup fetch', async () => {
    const fakeDshHome = makeTempDir('apsis-dsh-home-')
    expect(resolveWeatherCacheDir({ env: { DSH_HOME: fakeDshHome } })).toBe(join(fakeDshHome, 'cache'))
    expect(resolveWeatherCacheDir({ env: {} })).toBeNull()

    let clock = 1_700_000_000_000
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.startsWith('https://nominatim.openstreetmap.org/search')) {
        return jsonResponse([{ lat: '47.562234', lon: '13.649262', display_name: 'Hallstatt, Upper Austria, Austria' }])
      }
      expect(url).toBe('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=47.56&lon=13.65')
      return jsonResponse({
        properties: {
          timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'fair_day' } } } }],
        },
      })
    })

    const ctrl1 = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Hallstatt', provider: 'met-norway' },
      env: { DSH_HOME: fakeDshHome },
      fetchImpl: fetchMock,
      now: () => clock,
      random: () => 0,
    })

    const s1 = await ctrl1.refresh({ force: true })
    expect(fetchMock).toHaveBeenCalledTimes(2) // 1 geocode + 1 forecast
    expect(s1.resolvedCityName).toBe('Hallstatt')
    expect(s1.feed.weatherKind).toBe('clear')

    const cachePath = join(fakeDshHome, 'cache', 'apsis-weather.json')
    expect(existsSync(cachePath)).toBe(true)
    const rawCache = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      geocodes: Record<string, { lat: number; lon: number }>
    }
    expect(rawCache.geocodes['met-norway:hallstatt']?.lat).toBe(47.56)
    expect(rawCache.geocodes['met-norway:hallstatt']?.lon).toBe(13.65)
    ctrl1.dispose()

    // Restart 10 minutes later (< 30 min): loads disk cache & skips startup fetch completely!
    clock += 10 * 60 * 1000
    const fetchMock2 = vi.fn<FetchLike>(async (url) => {
      expect(url).toContain('api.met.no')
      return jsonResponse({
        properties: {
          timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }],
        },
      })
    })
    const ctrl2 = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Hallstatt', provider: 'met-norway' },
      env: { DSH_HOME: fakeDshHome },
      fetchImpl: fetchMock2,
      now: () => clock,
      random: () => 0,
    })
    ctrl2.start()
    expect(fetchMock2).not.toHaveBeenCalled()
    expect(ctrl2.getState().feed.status).toBe('ok')
    expect(ctrl2.getState().feed.weatherKind).toBe('clear')

    // Force refresh reuses persisted geocode (only 1 forecast call, 0 geocode calls)
    const s2 = await ctrl2.refresh({ force: true })
    expect(fetchMock2).toHaveBeenCalledTimes(1)
    expect(s2.feed.weatherKind).toBe('rain')
    ctrl2.dispose()

    // Open-Meteo geocoding path for an unlisted city rounds coords to 2dp and caches on disk
    const omFetch = vi.fn<FetchLike>(async (url) => {
      if (url.startsWith('https://geocoding-api.open-meteo.com/v1/search')) {
        return jsonResponse({ results: [{ name: 'Zermatt', latitude: 46.020713, longitude: 7.749117 }] })
      }
      expect(url).toBe('https://api.open-meteo.com/v1/forecast?latitude=46.02&longitude=7.75&current=weather_code')
      return jsonResponse({ current: { weather_code: 80 } })
    })
    const ctrlOm = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Zermatt', provider: 'open-meteo' },
      env: { DSH_HOME: fakeDshHome },
      fetchImpl: omFetch,
      now: () => clock,
      random: () => 0,
    })
    const sOm = await ctrlOm.refresh({ force: true })
    expect(omFetch).toHaveBeenCalledTimes(2)
    expect(sOm.resolvedCityName).toBe('Zermatt')
    expect(sOm.feed.weatherKind).toBe('rain')
    ctrlOm.dispose()
  })

  it('preserves ok feed during transient failure grace (<3h) and flips to error past 3h staleness', async () => {
    let clock = 1_700_000_000_000
    const fetchMock = vi.fn<FetchLike>()
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        properties: {
          timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }],
        },
      }),
    )

    const ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Seattle', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: fetchMock,
      now: () => clock,
      random: () => 0,
    })

    const initial = await ctrl.refresh({ force: true })
    expect(initial.feed.status).toBe('ok')
    expect(initial.feed.weatherKind).toBe('rain')

    // Transient failure 35 minutes later -> still within 3h grace window
    clock += 35 * 60 * 1000
    fetchMock.mockRejectedValueOnce(new Error('ETIMEDOUT'))
    const duringGrace = await ctrl.refresh({ force: true })
    expect(duringGrace.feed.status).toBe('ok')
    expect(duringGrace.feed.weatherKind).toBe('rain')
    expect(duringGrace.feed.errorMessage).toBeNull()
    expect(duringGrace.lastFetchError).toContain('ETIMEDOUT')

    // Past 3h staleness -> feed flips to error with errorMessage
    clock = initial.feed.updatedAtMs! + REAL_WEATHER_STALE_MS + 1
    const afterStale = ctrl.getState()
    expect(afterStale.feed.status).toBe('error')
    expect(afterStale.feed.weatherKind).toBeNull()
    expect(afterStale.feed.errorMessage).toContain('ETIMEDOUT')
    ctrl.dispose()

    // Immediate error when there is NO cached sample
    const failFetch = vi.fn<FetchLike>().mockRejectedValueOnce(new Error('Network down'))
    const coldCtrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'London', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: failFetch,
      random: () => 0,
    })
    const coldState = await coldCtrl.refresh({ force: true })
    expect(coldState.feed.status).toBe('error')
    expect(coldState.feed.errorMessage).toContain('Network down')
    coldCtrl.dispose()
  })

  it('dedupes single-flight refreshes and aborts in-flight fetch & clears timer on dispose', async () => {
    vi.useFakeTimers()
    let capturedSignal: AbortSignal | undefined
    let resolveFetch!: (res: Response) => void
    const fetchMock = vi.fn<FetchLike>(
      (_url, init) =>
        new Promise<Response>((res) => {
          capturedSignal = init?.signal ?? undefined
          resolveFetch = res
        }),
    )

    const ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Tokyo', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: fetchMock,
      random: () => 0,
    })

    const p1 = ctrl.refresh({ force: true })
    const p2 = ctrl.refresh({ force: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    ctrl.dispose()
    expect(capturedSignal?.aborted).toBe(true)

    resolveFetch(
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )
    await Promise.all([p1, p2])

    // Advancing past poll interval triggers zero additional fetches after dispose
    await vi.advanceTimersByTimeAsync(REAL_WEATHER_POLL_INTERVAL_MS * 2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('weather-route HTTP auth, validation & plugin lifecycle', () => {
  it('enforces fail-closed auth, content-type, payload size, and action validation', async () => {
    let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void) | undefined
    const unregisterSpy = vi.fn()
    const fakeWebServer = {
      register(entry: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
        registeredHandler = entry.handler
        return unregisterSpy
      },
    }

    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )
    const ctrl = createRealWeatherController({
      cacheDir: null,
      fetchImpl: fetchMock,
      random: () => 0,
    })

    let authResult: number | undefined = 401
    const disposeRoute = mountWeatherWebRoute({
      webServer: fakeWebServer as never,
      controller: ctrl,
      rejectUnauthorized: () => authResult,
      maxBodyBytes: 128,
    })

    expect(registeredHandler).toBeDefined()

    // 1. Fail-closed auth on GET and POST
    {
      const r = makeMockResponse()
      await registeredHandler!(makeMockRequest({ method: 'GET' }), r.res)
      expect(r.getStatus()).toBe(401)
    }
    authResult = undefined

    // 2. Method not allowed
    {
      const r = makeMockResponse()
      await registeredHandler!(makeMockRequest({ method: 'DELETE' }), r.res)
      expect(r.getStatus()).toBe(405)
    }

    // 3. Non-JSON POST rejected with 415
    {
      const r = makeMockResponse()
      await registeredHandler!(
        makeMockRequest({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
        r.res,
      )
      expect(r.getStatus()).toBe(415)
    }

    // 4. Oversized POST rejected with 413
    {
      const r = makeMockResponse()
      await registeredHandler!(
        makeMockRequest({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'configure', city: 'x'.repeat(256) }),
        }),
        r.res,
      )
      expect(r.getStatus()).toBe(413)
    }

    // 5. Invalid provider rejected with 400
    {
      const r = makeMockResponse()
      await registeredHandler!(
        makeMockRequest({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'configure', provider: 'wttr' }),
        }),
        r.res,
      )
      expect(r.getStatus()).toBe(400)
    }

    // 6. Valid POST configure + GET state
    {
      const r = makeMockResponse()
      await registeredHandler!(
        makeMockRequest({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'configure', enabled: true, city: 'Bergen' }),
        }),
        r.res,
      )
      expect(r.getStatus()).toBe(200)
      const payload = r.getJson() as { ok: boolean; state: { feed: { weatherKind: string } } }
      expect(payload.ok).toBe(true)
      expect(payload.state.feed.weatherKind).toBe('rain')
    }
    {
      const r = makeMockResponse()
      await registeredHandler!(makeMockRequest({ method: 'GET' }), r.res)
      expect(r.getStatus()).toBe(200)
      const state = r.getJson() as { city: string; feed: { weatherKind: string } }
      expect(state.city).toBe('Bergen')
      expect(state.feed.weatherKind).toBe('rain')
    }

    disposeRoute()
    ctrl.dispose()
    expect(unregisterSpy).toHaveBeenCalledTimes(1)
  })

  it('wires settings opt-out, SSE topic registration, volatile-update sync, and zero-residue dispose in plugin apply()', async () => {
    const cleanups: Array<() => void> = []
    const events = new Map<string, Array<(...args: unknown[]) => void>>()
    const registeredPaths: string[] = []
    const unregisteredPaths: string[] = []
    const sseTopics = new Map<string, () => unknown>()
    const publishedTopics: string[] = []
    const settingsConfigure = vi.fn()

    let volatileEnabled = false
    let volatileCity = ''
    const config = {
      realWeatherEnabled: { get: () => volatileEnabled },
      realWeatherCity: { get: () => volatileCity },
      realWeatherProvider: { get: () => 'met-norway' as const },
    }

    const services: Record<string, unknown> = {
      settings: { configure: settingsConfigure },
      apsisCoreInfra: {
        registerStreamTopic: (topic: string, getSnap: () => unknown) => {
          sseTopics.set(topic, getSnap)
          return () => sseTopics.delete(topic)
        },
        publishStreamTopic: (topic: string) => {
          publishedTopics.push(topic)
        },
      },
      webServer: {
        register: (entry: { path: string }) => {
          registeredPaths.push(entry.path)
          return () => unregisteredPaths.push(entry.path)
        },
      },
      connection: {
        requestRejection: () => undefined,
      },
    }

    const fakeCtx = {
      fiber: { entry: { options: { id: 'apsis-ui-shell' } } },
      webServer: services.webServer,
      get: (k: string) => services[k],
      inject: (deps: readonly string[], cb: (child: unknown) => void) => {
        if (deps.every((d) => services[d] !== undefined)) {
          cb(fakeCtx)
        }
      },
      effect: (fn: () => (() => void) | void) => {
        const teardown = fn()
        if (typeof teardown === 'function') cleanups.push(teardown)
      },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = events.get(event) ?? []
        list.push(listener)
        events.set(event, list)
        return () => {}
      },
    }

    applyUiShell(fakeCtx as never, config as never)

    expect(settingsConfigure).toHaveBeenCalledWith({ auto: false }, fakeCtx.fiber)
    expect(registeredPaths).toContain(APSIS_WEATHER_ROUTE_PATH)
    expect(sseTopics.has(APSIS_WEATHER_STREAM_TOPIC)).toBe(true)

    const beforeState = sseTopics.get(APSIS_WEATHER_STREAM_TOPIC)!() as { enabled: boolean; city: string }
    expect(beforeState.enabled).toBe(false)
    expect(beforeState.city).toBe('')

    // Simulate external configForms volatile update (disabled + city set -> zero fetch, state updated & SSE published)
    volatileCity = 'London'
    for (const fn of events.get('loader/volatile-update') ?? []) fn()
    await Promise.resolve()
    await Promise.resolve()
    const afterState = sseTopics.get(APSIS_WEATHER_STREAM_TOPIC)!() as { enabled: boolean; city: string }
    expect(afterState.city).toBe('London')
    expect(publishedTopics).toContain(APSIS_WEATHER_STREAM_TOPIC)

    // Dispose cleans up every route and SSE topic
    for (const fn of cleanups) fn()
    expect(unregisteredPaths).toContain(APSIS_WEATHER_ROUTE_PATH)
    expect(sseTopics.has(APSIS_WEATHER_STREAM_TOPIC)).toBe(false)
  })

  it('[P1-4] serializes concurrent configures, awaits persistence BEFORE outbound fetch on enable, and propagates persistence errors on both enable and disable', async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )

    // 1. Failing persist on enable: ZERO outbound fetch, state remains disabled, HTTP 500 returned
    let failPersist = true
    const persistCalls: unknown[] = []
    const ctrl = createRealWeatherController({
      initialConfig: { enabled: false, city: '', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: fetchMock,
      random: () => 0,
      persistConfig: async (patch) => {
        persistCalls.push(patch)
        if (failPersist) throw new Error('disk full')
      },
    })

    let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    const unregister = mountWeatherWebRoute({
      webServer: {
        register: (entry: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
          routeHandler = entry.handler
          return () => {
            routeHandler = undefined
          }
        },
      } as never,
      controller: ctrl,
      rejectUnauthorized: () => undefined,
    })

    const invokePost = async (body: unknown) => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
      Object.assign(req, {
        method: 'POST',
        url: APSIS_WEATHER_ROUTE_PATH,
        headers: { 'content-type': 'application/json' },
      })
      const mockRes = {
        statusCode: 0,
        body: '',
        writeHead(status: number) {
          this.statusCode = status
          return this
        },
        end(b?: string) {
          this.body = String(b ?? '')
        },
      }
      await routeHandler!(req, mockRes as unknown as ServerResponse)
      return { status: mockRes.statusCode, body: JSON.parse(mockRes.body) as Record<string, unknown> }
    }

    const enableFail = await invokePost({ action: 'configure', enabled: true, city: 'Tokyo' })
    expect(enableFail.status).toBe(500)
    expect(enableFail.body.ok).toBe(false)
    expect(String(enableFail.body.error)).toContain('disk full')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(ctrl.getState().enabled).toBe(false)

    // 2. Succeeding persist on enable triggers fetch cleanly
    failPersist = false
    const enableOk = await invokePost({ action: 'configure', enabled: true, city: 'Tokyo' })
    expect(enableOk.status).toBe(200)
    expect(enableOk.body.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(ctrl.getState().enabled).toBe(true)

    // 3. Failing persist on disable STILL halts runtime polling immediately AND returns HTTP 500 error
    failPersist = true
    const disableFail = await invokePost({ action: 'configure', enabled: false })
    expect(disableFail.status).toBe(500)
    expect(disableFail.body.ok).toBe(false)
    expect(String(disableFail.body.error)).toContain('disk full')
    expect(ctrl.getState().enabled).toBe(false)

    unregister()
    ctrl.dispose()
  })

  it('[UX-7.2 P2-1/P2-2] never mutates runtime city/provider or broadcasts unpersisted city on persist failure during disable/clear', async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )
    let failPersist = false
    const persistedSnapshots: Array<{ enabled: boolean; city: string; provider: string }> = []
    const emittedSnapshots: Array<{ enabled: boolean; city: string; provider: string }> = []

    const ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Berlin', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: fetchMock,
      random: () => 0,
      persistConfig: async (patch) => {
        if (failPersist) throw new Error('disk full')
        persistedSnapshots.push({ ...patch })
      },
    })
    const unsub = ctrl.subscribe((s) => {
      emittedSnapshots.push({ enabled: s.enabled, city: s.city, provider: s.provider })
    })

    // 1. Failing joint `{ enabled: false, city: 'Paris', provider: 'open-meteo' }`:
    //    polling halts immediately (`enabled: false`), while `city` stays 'Berlin' & `provider` stays 'met-norway'
    //    and NO listener ever sees unpersisted 'Paris' or 'open-meteo'!
    failPersist = true
    await expect(
      ctrl.configure({ enabled: false, city: 'Paris', provider: 'open-meteo' }),
    ).rejects.toThrow(/disk full/)

    expect(ctrl.getState().enabled).toBe(false)
    expect(ctrl.getState().city).toBe('Berlin')
    expect(ctrl.getState().provider).toBe('met-norway')
    expect(emittedSnapshots).toEqual([{ enabled: false, city: 'Berlin', provider: 'met-norway' }])
    expect(emittedSnapshots.some((s) => s.city === 'Paris' || s.provider === 'open-meteo')).toBe(false)

    // 2. Failing city update while already disabled (`enabled: false`): zero runtime mutation & zero SSE push!
    const emittedBefore = emittedSnapshots.length
    await expect(ctrl.configure({ city: 'Paris' })).rejects.toThrow(/disk full/)
    expect(ctrl.getState().city).toBe('Berlin')
    expect(emittedSnapshots).toHaveLength(emittedBefore)

    // 3. Subsequent provider update once disk recovers merges clean 'Berlin' (NEVER unpersisted 'Paris')
    failPersist = false
    const afterProvider = await ctrl.configure({ provider: 'open-meteo' })
    expect(afterProvider.city).toBe('Berlin')
    expect(afterProvider.provider).toBe('open-meteo')
    expect(persistedSnapshots.at(-1)).toEqual({
      enabled: false,
      city: 'Berlin',
      provider: 'open-meteo',
    })

    // 4. Succeeding joint `{ enabled: false, city: 'Paris' }` from enabled state commits 'Paris' cleanly after persist
    await ctrl.configure({ enabled: true, city: 'Berlin', provider: 'met-norway' })
    const afterJointOk = await ctrl.configure({ enabled: false, city: 'Paris' })
    expect(afterJointOk.enabled).toBe(false)
    expect(afterJointOk.city).toBe('Paris')
    expect(persistedSnapshots.at(-1)).toEqual({
      enabled: false,
      city: 'Paris',
      provider: 'met-norway',
    })

    // 5. Blank initial city + failing joint disable with 'Paris' -> re-enabling later keeps blank city & makes ZERO fetch
    const blankFetch = vi.fn<FetchLike>()
    let blankFailPersist = true
    const blankPersisted: Array<{ enabled: boolean; city: string; provider: string }> = []
    const blankCtrl = createRealWeatherController({
      initialConfig: { enabled: true, city: '', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: blankFetch,
      random: () => 0,
      persistConfig: async (patch) => {
        if (blankFailPersist) throw new Error('disk full')
        blankPersisted.push({ ...patch })
      },
    })
    await expect(blankCtrl.configure({ enabled: false, city: 'Paris' })).rejects.toThrow(/disk full/)
    expect(blankCtrl.getState().enabled).toBe(false)
    expect(blankCtrl.getState().city).toBe('')

    blankFailPersist = false
    const reEnabled = await blankCtrl.configure({ enabled: true })
    expect(reEnabled.enabled).toBe(true)
    expect(reEnabled.city).toBe('')
    expect(blankPersisted.at(-1)).toEqual({ enabled: true, city: '', provider: 'met-norway' })
    expect(blankFetch).not.toHaveBeenCalled()

    unsub()
    blankCtrl.dispose()
    ctrl.dispose()
  })

  it('[UX-7.2 R5 P1-1/P2-1/P2-2] suppresses self-persist volatile-update echo, aborts mid-geocode immediately on disable, and keeps runtime fetch suppressed on failed city clear', async () => {
    // 1. P1-1: Host `loader/volatile-update` fired BEFORE `settings.update()` resolves must NOT re-enable a disabled controller!
    const cleanups: Array<() => void> = []
    const events = new Map<string, Array<(...args: unknown[]) => void>>()
    const sseTopics = new Map<string, () => unknown>()
    let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined

    let volatileEnabled = true
    let volatileCity = 'Berlin'
    const volatileProvider = 'met-norway' as const
    const config = {
      realWeatherEnabled: { get: () => volatileEnabled },
      realWeatherCity: { get: () => volatileCity },
      realWeatherProvider: { get: () => volatileProvider },
    }

    const updateQueue: Array<{
      readonly patch: Record<string, unknown>
      readonly resolve: () => void
      readonly reject: (err: Error) => void
    }> = []

    const services: Record<string, unknown> = {
      settings: {
        configure: vi.fn(),
        update: vi.fn(
          (_entryId: string, patch: Record<string, unknown>) =>
            new Promise<void>((resolve, reject) => {
              updateQueue.push({ patch, resolve, reject })
            }),
        ),
      },
      apsisCoreInfra: {
        registerStreamTopic: (topic: string, getSnap: () => unknown) => {
          sseTopics.set(topic, getSnap)
          return () => sseTopics.delete(topic)
        },
        publishStreamTopic: vi.fn(),
      },
      webServer: {
        register: (entry: { path: string; handler?: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
          if (entry.path === APSIS_WEATHER_ROUTE_PATH && entry.handler) {
            routeHandler = entry.handler
          }
          return () => {}
        },
      },
      connection: {
        requestRejection: () => undefined,
      },
    }

    const fakeCtx = {
      fiber: { entry: { options: { id: 'apsis-ui-shell' } } },
      webServer: services.webServer,
      get: (k: string) => services[k],
      inject: (deps: readonly string[], cb: (child: unknown) => void) => {
        if (deps.every((d) => services[d] !== undefined)) {
          cb(fakeCtx)
        }
      },
      effect: (fn: () => (() => void) | void) => {
        const td = fn()
        if (typeof td === 'function') cleanups.push(td)
      },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = events.get(event) ?? []
        list.push(listener)
        events.set(event, list)
        return () => {}
      },
    }

    const origFetch = globalThis.fetch
    const globalFetchSpy = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'clearsky_day' } } } }] },
      }),
    )
    globalThis.fetch = globalFetchSpy as unknown as typeof fetch

    try {
      applyUiShell(fakeCtx as never, config as never)
      expect(routeHandler).toBeDefined()
      // Clear initial startup fetch for seeded Berlin so assertions verify zero post-disable / Tokyo fetches.
      await new Promise<void>((resolve) => setImmediate(resolve))
      globalFetchSpy.mockClear()

      const invokePost = async (body: unknown) => {
        const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
        Object.assign(req, {
          method: 'POST',
          url: APSIS_WEATHER_ROUTE_PATH,
          headers: { 'content-type': 'application/json' },
        })
        const mockRes = {
          statusCode: 0,
          body: '',
          writeHead(status: number) {
            this.statusCode = status
            return this
          },
          end(b?: string) {
            this.body = String(b ?? '')
          },
        }
        await routeHandler!(req, mockRes as unknown as ServerResponse)
        return { status: mockRes.statusCode, body: JSON.parse(mockRes.body) as Record<string, unknown> }
      }

      const waitForUpdateQueue = async (minLen: number): Promise<void> => {
        for (let i = 0; i < 40 && updateQueue.length < minLen; i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }

      // Start Tokyo save (paused inside settings.update), then immediately submit disable BEFORE Tokyo finishes persisting
      const tokyoPromise = invokePost({ action: 'configure', city: 'Tokyo' })
      await waitForUpdateQueue(1)
      expect(updateQueue).toHaveLength(1)

      const disablePromise = invokePost({ action: 'configure', enabled: false })
      for (let i = 0; i < 5; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }

      // DSH updates volatile state & emits `loader/volatile-update` BEFORE settings.update() resolves
      volatileEnabled = true
      volatileCity = 'Tokyo'
      for (const fn of events.get('loader/volatile-update') ?? []) fn()
      updateQueue[0]!.resolve()

      const tokyoRes = await tokyoPromise
      expect(tokyoRes.status).toBe(200)

      // Wait for disable persist to enter updateQueue, then fail disable persist with disk full
      await waitForUpdateQueue(2)
      expect(updateQueue).toHaveLength(2)
      updateQueue[1]!.reject(new Error('disk full'))

      const disableRes = await disablePromise
      expect(disableRes.status).toBe(500)

      await Promise.resolve()
      await Promise.resolve()
      const finalState = sseTopics.get(APSIS_WEATHER_STREAM_TOPIC)!() as {
        enabled: boolean
        city: string
        nextRefreshAtMs: number | null
      }
      // Must remain disabled with zero polling restart and ZERO extra weather fetch!
      expect(finalState.enabled).toBe(false)
      expect(finalState.city).toBe('Tokyo')
      expect(finalState.nextRefreshAtMs).toBeNull()
      expect(globalFetchSpy).not.toHaveBeenCalled()

      // External volatile-update AFTER self-persist completes still syncs normally
      volatileCity = 'Kyoto'
      for (const fn of events.get('loader/volatile-update') ?? []) fn()
      await Promise.resolve()
      await Promise.resolve()
      const afterExternal = sseTopics.get(APSIS_WEATHER_STREAM_TOPIC)!() as { city: string }
      expect(afterExternal.city).toBe('Kyoto')
    } finally {
      for (const fn of cleanups) fn()
      globalThis.fetch = origFetch
    }

    // 2. P2-1: Disabling while an unlisted city's geocode is in flight aborts geocode IMMEDIATELY and never calls forecast API!
    let geocodeSignal: AbortSignal | undefined
    let resolveGeocode!: (res: Response) => void
    const requestedUrls: string[] = []
    const p21Fetch = vi.fn<FetchLike>((url, init) => {
      requestedUrls.push(url)
      if (url.startsWith('https://nominatim.openstreetmap.org/search')) {
        geocodeSignal = init?.signal ?? undefined
        return new Promise<Response>((resolve) => {
          resolveGeocode = resolve
        })
      }
      return Promise.resolve(
        jsonResponse({
          properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
        }),
      )
    })

    const p21Ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Berlin', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: p21Fetch,
      random: () => 0,
      persistConfig: async () => {},
    })
    const hallstattPromise = p21Ctrl.configure({ city: 'Hallstatt' })
    for (let i = 0; i < 6 && !geocodeSignal; i += 1) {
      await Promise.resolve()
    }
    expect(geocodeSignal).toBeDefined()
    expect(geocodeSignal?.aborted).toBe(false)

    // Disable arrives mid-geocode -> aborts geocode synchronously and resolves WITHOUT waiting for geocode!
    const disabledState = await p21Ctrl.configure({ enabled: false })
    expect(geocodeSignal?.aborted).toBe(true)
    expect(disabledState.enabled).toBe(false)

    // Settling the aborted geocode never triggers a coordinate forecast fetch
    resolveGeocode(jsonResponse([{ lat: '47.56', lon: '13.65', display_name: 'Hallstatt' }]))
    await hallstattPromise
    expect(requestedUrls.some((u) => u.includes('api.met.no'))).toBe(false)
    p21Ctrl.dispose()

    // 3. P2-2: Clearing city `{ city: '' }` while enabled suppresses runtime fetches during persist AND after persist failure!
    let releaseClearPersist!: () => void
    let failClearPersist = true
    const p22Fetch = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )
    const p22Ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Berlin', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: p22Fetch,
      random: () => 0,
      persistConfig: async () => {
        await new Promise<void>((resolve) => {
          releaseClearPersist = resolve
        })
        if (failClearPersist) throw new Error('disk full')
      },
    })

    const clearPromise = p22Ctrl.configure({ city: '' })
    // Even synchronously BEFORE configureQueue microtask runs, refresh() must make ZERO fetch for Berlin!
    await p22Ctrl.refresh({ force: true })
    expect(p22Fetch).not.toHaveBeenCalled()

    // While persistConfig is actively awaiting, refresh() STILL makes ZERO fetch!
    await Promise.resolve()
    await p22Ctrl.refresh({ force: true })
    expect(p22Fetch).not.toHaveBeenCalled()

    // Fail persistConfig -> runtime keeps persisted 'Berlin' (never broadcasts ''), yet refresh() and provider switch make ZERO fetch!
    releaseClearPersist()
    await expect(clearPromise).rejects.toThrow(/disk full/)
    expect(p22Ctrl.getState().city).toBe('Berlin')
    await p22Ctrl.refresh({ force: true })
    expect(p22Fetch).not.toHaveBeenCalled()

    failClearPersist = false
    const providerPromise = p22Ctrl.configure({ provider: 'open-meteo' })
    await Promise.resolve()
    await Promise.resolve()
    releaseClearPersist()
    const afterProvider = await providerPromise
    expect(afterProvider.provider).toBe('open-meteo')
    expect(afterProvider.city).toBe('Berlin')
    expect(p22Fetch).not.toHaveBeenCalled()

    // Explicitly setting a non-empty city resumes weather fetching cleanly
    const resumePromise = p22Ctrl.configure({ city: 'Tokyo' })
    await Promise.resolve()
    await Promise.resolve()
    releaseClearPersist()
    await resumePromise
    expect(p22Fetch).toHaveBeenCalledTimes(1)
    p22Ctrl.dispose()
  })

  it('[UX-7.2 R6 P1-1/P2-1] preserves real external disable during pending self-persist and keeps pending refresh across duplicate or failed follow-up configure', async () => {
    // 1. P1-1: Real external disable (`enabled: false`) emitted during a pending `Tokyo` self-persist must NOT be swallowed!
    const cleanups: Array<() => void> = []
    const events = new Map<string, Array<(...args: unknown[]) => void>>()
    const sseTopics = new Map<string, () => unknown>()
    let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined

    let volatileEnabled = true
    let volatileCity = 'Berlin'
    const config = {
      realWeatherEnabled: { get: () => volatileEnabled },
      realWeatherCity: { get: () => volatileCity },
      realWeatherProvider: { get: () => 'met-norway' as const },
    }

    let rejectPendingUpdate!: (err: Error) => void
    let updateStarted = false
    const services: Record<string, unknown> = {
      settings: {
        configure: vi.fn(),
        update: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              updateStarted = true
              rejectPendingUpdate = reject
            }),
        ),
      },
      apsisCoreInfra: {
        registerStreamTopic: (topic: string, getSnap: () => unknown) => {
          sseTopics.set(topic, getSnap)
          return () => sseTopics.delete(topic)
        },
        publishStreamTopic: vi.fn(),
      },
      webServer: {
        register: (entry: { path: string; handler?: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
          if (entry.path === APSIS_WEATHER_ROUTE_PATH && entry.handler) {
            routeHandler = entry.handler
          }
          return () => {}
        },
      },
      connection: {
        requestRejection: () => undefined,
      },
    }

    const fakeCtx = {
      fiber: { entry: { options: { id: 'apsis-ui-shell' } } },
      webServer: services.webServer,
      get: (k: string) => services[k],
      inject: (deps: readonly string[], cb: (child: unknown) => void) => {
        if (deps.every((d) => services[d] !== undefined)) {
          cb(fakeCtx)
        }
      },
      effect: (fn: () => (() => void) | void) => {
        const td = fn()
        if (typeof td === 'function') cleanups.push(td)
      },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = events.get(event) ?? []
        list.push(listener)
        events.set(event, list)
        return () => {}
      },
    }

    const origFetch = globalThis.fetch
    const fetchSpy = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'clearsky_day' } } } }] },
      }),
    )
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    try {
      applyUiShell(fakeCtx as never, config as never)
      await new Promise<void>((resolve) => setImmediate(resolve))
      fetchSpy.mockClear()

      const req = Readable.from([
        Buffer.from(JSON.stringify({ action: 'configure', city: 'Tokyo' })),
      ]) as unknown as IncomingMessage
      Object.assign(req, {
        method: 'POST',
        url: APSIS_WEATHER_ROUTE_PATH,
        headers: { 'content-type': 'application/json' },
      })
      const mockRes = {
        statusCode: 0,
        body: '',
        writeHead(status: number) {
          this.statusCode = status
          return this
        },
        end(b?: string) {
          this.body = String(b ?? '')
        },
      }
      const tokyoPost = routeHandler!(req, mockRes as unknown as ServerResponse)
      for (let i = 0; i < 40 && !updateStarted; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      expect(updateStarted).toBe(true)

      // Host emits a REAL external disable while Tokyo's self-persist is pending, then Tokyo persist fails
      volatileEnabled = false
      for (const fn of events.get('loader/volatile-update') ?? []) fn()
      rejectPendingUpdate(new Error('disk full'))
      await tokyoPost
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(mockRes.statusCode).toBe(500)
      const snap = sseTopics.get(APSIS_WEATHER_STREAM_TOPIC)!() as {
        enabled: boolean
        nextRefreshAtMs: number | null
      }
      expect(snap.enabled).toBe(false)
      expect(snap.nextRefreshAtMs).toBeNull()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      for (const fn of cleanups) fn()
      globalThis.fetch = origFetch
    }

    // 2. P2-1a: Duplicate `Tokyo` queued while first `Tokyo` is persisting STILL runs 1 fetch & schedules polling!
    const dupPersists: Array<() => void> = []
    const dupFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )
    const dupCtrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Berlin', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: dupFetch,
      random: () => 0,
      persistConfig: async () => {
        await new Promise<void>((resolve) => {
          dupPersists.push(resolve)
        })
      },
    })
    const t1 = dupCtrl.configure({ city: 'Tokyo' })
    const t2 = dupCtrl.configure({ city: 'Tokyo' })
    await Promise.resolve()
    await Promise.resolve()
    expect(dupPersists).toHaveLength(1)
    dupPersists.shift()!()
    for (let i = 0; i < 6 && dupPersists.length === 0; i += 1) {
      await Promise.resolve()
    }
    dupPersists.shift()!()
    const [r1, r2] = await Promise.all([t1, t2])
    expect(r1.city).toBe('Tokyo')
    expect(r2.city).toBe('Tokyo')
    expect(dupFetch).toHaveBeenCalledTimes(1)
    expect(dupCtrl.getState().nextRefreshAtMs).not.toBeNull()
    dupCtrl.dispose()

    // 3. P2-1b: Failed provider switch queued behind successful `Tokyo` persist STILL triggers Tokyo's fetch & polling!
    const failQueue: Array<{ resolve: () => void; reject: (err: Error) => void }> = []
    const failFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({
        properties: { timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'rain' } } } }] },
      }),
    )
    const failCtrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Berlin', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: failFetch,
      random: () => 0,
      persistConfig: async () => {
        await new Promise<void>((resolve, reject) => {
          failQueue.push({ resolve, reject })
        })
      },
    })
    const tokyoOk = failCtrl.configure({ city: 'Tokyo' })
    const providerFail = failCtrl.configure({ provider: 'open-meteo' })
    await Promise.resolve()
    await Promise.resolve()
    expect(failQueue).toHaveLength(1)
    failQueue.shift()!.resolve()
    for (let i = 0; i < 6 && failQueue.length === 0; i += 1) {
      await Promise.resolve()
    }
    failQueue.shift()!.reject(new Error('disk full'))

    await tokyoOk
    await expect(providerFail).rejects.toThrow(/disk full/)
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }
    expect(failFetch).toHaveBeenCalledTimes(1)
    expect(failCtrl.getState().city).toBe('Tokyo')
    expect(failCtrl.getState().nextRefreshAtMs).not.toBeNull()
    failCtrl.dispose()
  })

  it('[P1-5] enforces fetchTimeoutMs through res.json() body read and prevents stale/late geocode from polluting cache', async () => {
    // Part A: Hanging res.json() body read must time out via fetchTimeoutMs
    const hangingBodyFetch = vi.fn<FetchLike>(async () => {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => new Promise(() => {}), // never resolves
      } as unknown as Response
    })

    const timeoutCtrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Tokyo', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: hangingBodyFetch,
      fetchTimeoutMs: 1000,
      random: () => 0,
    })

    const t0 = Date.now()
    const timedOut = await timeoutCtrl.refresh({ force: true })
    expect(Date.now() - t0).toBeLessThan(2500)
    expect(timedOut.feed.status).toBe('error')
    expect(timedOut.lastFetchError).toMatch(/timed out/i)
    timeoutCtrl.dispose()

    // Part B: Late geocode completing after city changed/disabled must NOT write to disk geocode cache
    const cacheDir = makeTempDir('apsis-weather-p1-5-')
    let resolveLateGeo!: (res: Response) => void
    const lateGeoFetch = vi.fn<FetchLike>(
      () =>
        new Promise<Response>((resolve) => {
          resolveLateGeo = resolve
        }),
    )

    const ctrl = createRealWeatherController({
      initialConfig: { enabled: true, city: 'ObscureTownX', provider: 'met-norway' },
      cacheDir,
      fetchImpl: lateGeoFetch,
      random: () => 0,
    })
    const staleRefresh = ctrl.refresh({ force: true })
    await Promise.resolve()

    // Disable BEFORE late geocode resolves
    await ctrl.configure({ enabled: false })
    resolveLateGeo(jsonResponse([{ name: 'ObscureTownX', lat: '45.12', lon: '12.34' }]))
    await staleRefresh

    const cacheFile = join(cacheDir, 'apsis-weather.json')
    expect(existsSync(cacheFile)).toBe(false)
    ctrl.dispose()
  })

  it('[P2-2] honors MET Norway Expires independently of 30-min poll floor and advances hourly forecast slices across 304/cached reads', async () => {
    const cacheDir = makeTempDir('apsis-weather-p2-2-')
    const t0900 = Date.parse('2026-12-02T09:00:00Z')
    const t0930 = Date.parse('2026-12-02T09:30:00Z')
    const t1005 = Date.parse('2026-12-02T10:05:00Z')
    const t1020 = Date.parse('2026-12-02T10:20:00Z')
    let clock = t0930

    const expiresAt = new Date(t1020).toUTCString() // 50 minutes ahead (> 30 min poll floor!)
    const fetch1 = vi.fn<FetchLike>(async () =>
      jsonResponse(
        {
          properties: {
            timeseries: [
              { time: '2026-12-02T09:00:00Z', data: { next_1_hours: { summary: { symbol_code: 'rain' } } } },
              { time: '2026-12-02T10:00:00Z', data: { next_1_hours: { summary: { symbol_code: 'clearsky_day' } } } },
            ],
          },
        },
        200,
        {
          expires: expiresAt,
          'last-modified': 'Wed, 02 Dec 2026 09:00:00 GMT',
        },
      ),
    )

    const ctrl1 = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Bergen', provider: 'met-norway' },
      cacheDir,
      fetchImpl: fetch1,
      now: () => clock,
      random: () => 0,
    })

    const s0930 = await ctrl1.refresh({ force: true })
    expect(s0930.feed.weatherKind).toBe('rain')
    expect(t0900).toBeLessThan(t0930)
    ctrl1.dispose()

    // Restart at 10:05 (35 min > 30 min poll floor, STILL BEFORE Expires 10:20!)
    clock = t1005
    const fetch2 = vi.fn<FetchLike>(async () =>
      new Response(null, { status: 304, headers: { expires: new Date(t1020 + 3600_000).toUTCString() } }),
    )
    const ctrl2 = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Bergen', provider: 'met-norway' },
      cacheDir,
      fetchImpl: fetch2,
      now: () => clock,
      random: () => 0,
    })

    // start() respects Expires (10:20 > 10:05) -> ZERO outbound fetch, AND slice resolves 10:00 -> 'clear'!
    ctrl2.start()
    expect(fetch2).not.toHaveBeenCalled()
    expect(ctrl2.getState().feed.weatherKind).toBe('clear')

    // Forced refresh returning 304 also preserves hourly slices and resolves 'clear' for 10:05 (not frozen 09:00 'rain')
    const s304 = await ctrl2.refresh({ force: true })
    expect(fetch2).toHaveBeenCalledTimes(1)
    expect(s304.feed.weatherKind).toBe('clear')
    ctrl2.dispose()
  })

  it('[P2-3] rejects null/missing Open-Meteo weather_code and null/out-of-range geocode coords instead of coercing to 0', async () => {
    // 1. Open-Meteo null weather_code must FAIL (never Number(null) === 0 -> 'clear')
    const nullCodeFetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ current: { weather_code: null } }),
    )
    const ctrlOm = createRealWeatherController({
      initialConfig: { enabled: true, city: 'Tokyo', provider: 'open-meteo' },
      cacheDir: null,
      fetchImpl: nullCodeFetch,
      random: () => 0,
    })
    const omState = await ctrlOm.refresh({ force: true })
    expect(omState.feed.status).toBe('error')
    expect(omState.feed.weatherKind).toBeNull()
    expect(omState.lastFetchError).toMatch(/weather_code/i)
    ctrlOm.dispose()

    // 2. Geocode returning null/empty coords must FAIL (never Number(null) === 0 -> (0,0))
    const nullGeoFetch = vi.fn<FetchLike>(async () =>
      jsonResponse([{ name: 'NullIsland', lat: null, lon: '' }]),
    )
    const ctrlGeo = createRealWeatherController({
      initialConfig: { enabled: true, city: 'NullIsland', provider: 'met-norway' },
      cacheDir: null,
      fetchImpl: nullGeoFetch,
      random: () => 0,
    })
    const geoState = await ctrlGeo.refresh({ force: true })
    expect(geoState.feed.status).toBe('error')
    expect(geoState.lastFetchError).toMatch(/Invalid coordinates/i)
    ctrlGeo.dispose()
  })

  it('[P2-4] keeps parent weatherController alive when webServer child scope unmounts and remounts', async () => {
    const parentCleanups: Array<() => void> = []
    const webChildCleanups: Array<() => void> = []
    const registeredHandlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
    let webInjectCb: ((child: unknown) => void) | undefined

    const makeWebChild = () => ({
      webServer: {
        register: (entry: { path: string; handler?: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
          if (entry.handler) registeredHandlers.set(entry.path, entry.handler)
          return () => {
            registeredHandlers.delete(entry.path)
          }
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const td = fn()
        if (typeof td === 'function') webChildCleanups.push(td)
      },
    })

    const fakeCtx = {
      fiber: { entry: { options: { id: 'apsis-ui-shell' } } },
      get: (k: string) =>
        k === 'connection'
          ? { requestRejection: () => undefined }
          : k === 'settings'
            ? { update: async () => {} }
            : undefined,
      inject: (deps: readonly string[], cb: (child: unknown) => void) => {
        if (deps.includes('webServer')) {
          webInjectCb = cb
          cb(makeWebChild())
        }
      },
      effect: (fn: () => (() => void) | void) => {
        const td = fn()
        if (typeof td === 'function') parentCleanups.push(td)
      },
      on: () => () => {},
    }

    applyUiShell(fakeCtx as never, {
      realWeatherEnabled: { get: () => false },
      realWeatherCity: { get: () => '' },
      realWeatherProvider: { get: () => 'met-norway' },
    } as never)

    expect(registeredHandlers.has(APSIS_WEATHER_ROUTE_PATH)).toBe(true)

    // Unmount ONLY the webServer child scope, then remount it
    while (webChildCleanups.length > 0) webChildCleanups.pop()!()
    expect(registeredHandlers.has(APSIS_WEATHER_ROUTE_PATH)).toBe(false)

    webInjectCb!(makeWebChild())
    expect(registeredHandlers.has(APSIS_WEATHER_ROUTE_PATH)).toBe(true)

    // Remounted route must STILL accept configure mutations on the live parent controller!
    const handler = registeredHandlers.get(APSIS_WEATHER_ROUTE_PATH)!
    const req = Readable.from([
      Buffer.from(JSON.stringify({ action: 'configure', enabled: false, city: 'Kyoto' })),
    ]) as unknown as IncomingMessage
    Object.assign(req, {
      method: 'POST',
      url: APSIS_WEATHER_ROUTE_PATH,
      headers: { 'content-type': 'application/json' },
    })
    const res = {
      statusCode: 0,
      body: '',
      writeHead(s: number) {
        this.statusCode = s
        return this
      },
      end(b?: string) {
        this.body = String(b ?? '')
      },
    }
    await handler(req, res as unknown as ServerResponse)
    expect(res.statusCode).toBe(200)
    const parsed = JSON.parse(res.body) as { ok: boolean; state: { city: string } }
    expect(parsed.ok).toBe(true)
    expect(parsed.state.city).toBe('Kyoto')

    for (const fn of [...webChildCleanups, ...parentCleanups]) fn()
  })
})
