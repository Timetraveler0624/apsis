import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { findCuratedWeatherCity } from './shared/weather-cities.js'

/** Authenticated GET + POST endpoint for §9.1 no-key real weather feed. */
export const APSIS_WEATHER_ROUTE_PATH = '/api/apsis/ui-shell/weather' as const

/** Optional SSE topic name published onto `apsisCoreInfra` when present. */
export const APSIS_WEATHER_STREAM_TOPIC = 'ui-weather' as const

/** Minimum upstream polling interval (30 minutes). */
export const REAL_WEATHER_POLL_INTERVAL_MS = 30 * 60 * 1000

/** Maximum age before a cached sample expires into stale/error state (3 hours). */
export const REAL_WEATHER_STALE_MS = 3 * 60 * 60 * 1000

/** Maximum jitter added to scheduled refresh delays (45 seconds). */
const DEFAULT_POLL_JITTER_MAX_MS = 45_000

/** Per-request timeout for upstream weather / geocoding calls. */
const DEFAULT_FETCH_TIMEOUT_MS = 12_000

/** Bounded JSON POST body limit for weather control actions. */
const MAX_WEATHER_POST_BYTES = 16 * 1024

/** Maximum allowed city input length. */
const MAX_CITY_LENGTH = 160

/** Mandatory descriptive User-Agent for MET Norway & OSM Nominatim ToS compliance. */
export const REAL_WEATHER_USER_AGENT = 'Apsis-UI-Shell/0.1 (+https://github.com/Timetraveler0624/apsis)'

export const MET_NORWAY_ATTRIBUTION = 'MET Norway (CC BY 4.0)'
export const OPEN_METEO_ATTRIBUTION = 'Open-Meteo (CC BY 4.0, non-commercial free tier)'

export type RealWeatherProvider = 'met-norway' | 'open-meteo'
export type RealWeatherKind = 'rain' | 'clear'

export interface RealWeatherFeedPayload {
  readonly city: string | null
  readonly status?: 'ok' | 'error'
  readonly weatherKind: RealWeatherKind | null
  readonly updatedAtMs: number | null
  readonly errorMessage: string | null
}

export interface RealWeatherServerState {
  readonly enabled: boolean
  readonly city: string
  readonly resolvedCityName: string | null
  readonly provider: RealWeatherProvider
  readonly feed: RealWeatherFeedPayload
  readonly lastFetchError: string | null
  readonly nextRefreshAtMs: number | null
  readonly sourceAttribution: string
}

export interface RealWeatherConfigPatch {
  readonly enabled?: boolean
  readonly city?: string
  readonly provider?: RealWeatherProvider
}

export interface RealWeatherConfigSnapshot {
  readonly enabled: boolean
  readonly city: string
  readonly provider: RealWeatherProvider
}

interface CachedGeocodeEntry {
  readonly lat: number
  readonly lon: number
  readonly resolvedCityName: string
  readonly cachedAtMs: number
}

interface CachedForecastSlice {
  readonly timeMs: number
  readonly weatherKind: RealWeatherKind
}

interface CachedWeatherSample {
  readonly cityKey: string
  readonly city: string
  readonly resolvedCityName: string
  readonly provider: RealWeatherProvider
  readonly lat: number
  readonly lon: number
  readonly weatherKind: RealWeatherKind
  readonly updatedAtMs: number
  readonly expiresAtMs?: number
  readonly lastModified?: string
  readonly forecastSlices?: readonly CachedForecastSlice[]
}

interface WeatherDiskCache {
  readonly version: 1
  readonly geocodes: Record<string, CachedGeocodeEntry>
  readonly sample?: CachedWeatherSample
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface RealWeatherControllerOptions {
  readonly initialConfig?: Partial<RealWeatherConfigSnapshot>
  /** Explicit cache directory override (primarily for tests). */
  readonly cacheDir?: string | null
  /** Optional profile directory fallback when `DSH_HOME` is unset (never `~/.dsh`). */
  readonly profileDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: FetchLike
  readonly now?: () => number
  readonly random?: () => number
  readonly pollIntervalMs?: number
  readonly staleMs?: number
  readonly pollJitterMaxMs?: number
  readonly fetchTimeoutMs?: number
  readonly persistConfig?: (patch: RealWeatherConfigPatch) => Promise<void> | void
  readonly onStateChange?: (state: RealWeatherServerState) => void
}

export interface RealWeatherController {
  getState(): RealWeatherServerState
  start(): void
  refresh(options?: { readonly force?: boolean }): Promise<RealWeatherServerState>
  configure(patch: RealWeatherConfigPatch): Promise<RealWeatherServerState>
  syncExternalConfig(next: RealWeatherConfigSnapshot): Promise<RealWeatherServerState>
  subscribe(listener: (state: RealWeatherServerState) => void): () => void
  dispose(): void
}

const MET_RAIN_SYMBOL_RE = /rain|drizzle|sleet|thunder/i
const CJK_CHAR_RE = /[\u3400-\u9fff]/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function formatCoord2(value: number): string {
  return round2(value).toFixed(2)
}

function normalizeCityKey(raw: string): string {
  let s = raw.trim()
  if (s.length > 1 && s.endsWith('市')) {
    s = s.slice(0, -1).trim()
  }
  return s.replace(/\s+/g, ' ').toLowerCase()
}

function isValidProvider(value: unknown): value is RealWeatherProvider {
  return value === 'met-norway' || value === 'open-meteo'
}

export function getWeatherSourceAttribution(provider: RealWeatherProvider): string {
  return provider === 'open-meteo' ? OPEN_METEO_ATTRIBUTION : MET_NORWAY_ATTRIBUTION
}

export function mapMetNorwaySymbolToWeatherKind(symbolCode: string): RealWeatherKind {
  return MET_RAIN_SYMBOL_RE.test(symbolCode) ? 'rain' : 'clear'
}

export function mapOpenMeteoWmoToWeatherKind(wmoCode: number): RealWeatherKind {
  if (
    (wmoCode >= 51 && wmoCode <= 67) ||
    (wmoCode >= 80 && wmoCode <= 82) ||
    (wmoCode >= 95 && wmoCode <= 99)
  ) {
    return 'rain'
  }
  return 'clear'
}

function expandTildePath(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

/**
 * Resolve weather disk cache directory strictly respecting `DSH_HOME` (never falling back to `~/.dsh`).
 */
export function resolveWeatherCacheDir(options?: {
  readonly cacheDir?: string | null
  readonly profileDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}): string | null {
  if (options?.cacheDir === null) return null
  if (typeof options?.cacheDir === 'string' && options.cacheDir.trim().length > 0) {
    return resolve(expandTildePath(options.cacheDir.trim()))
  }
  const envMap = options?.env ?? process.env
  const dshHome = envMap.DSH_HOME?.trim()
  if (dshHome && dshHome.length > 0) {
    return join(resolve(expandTildePath(dshHome)), 'cache')
  }
  const profileDir = options?.profileDir?.trim()
  if (profileDir && profileDir.length > 0) {
    return join(resolve(expandTildePath(profileDir)), 'cache')
  }
  return null
}

function readDiskCache(filePath: string | null): WeatherDiskCache {
  const empty: WeatherDiskCache = { version: 1, geocodes: {} }
  if (!filePath || !existsSync(filePath)) return empty
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return empty
    const obj = raw as Record<string, unknown>
    const geocodes: Record<string, CachedGeocodeEntry> = {}
    if (obj.geocodes && typeof obj.geocodes === 'object' && !Array.isArray(obj.geocodes)) {
      for (const [k, v] of Object.entries(obj.geocodes as Record<string, unknown>)) {
        if (!v || typeof v !== 'object') continue
        const rec = v as Record<string, unknown>
        if (
          typeof rec.lat === 'number' &&
          Number.isFinite(rec.lat) &&
          typeof rec.lon === 'number' &&
          Number.isFinite(rec.lon) &&
          typeof rec.resolvedCityName === 'string' &&
          rec.resolvedCityName.trim().length > 0
        ) {
          geocodes[k] = {
            lat: round2(rec.lat),
            lon: round2(rec.lon),
            resolvedCityName: rec.resolvedCityName,
            cachedAtMs: typeof rec.cachedAtMs === 'number' && Number.isFinite(rec.cachedAtMs) ? rec.cachedAtMs : 0,
          }
        }
      }
    }

    let sample: CachedWeatherSample | undefined
    if (obj.sample && typeof obj.sample === 'object' && !Array.isArray(obj.sample)) {
      const s = obj.sample as Record<string, unknown>
      if (
        typeof s.cityKey === 'string' &&
        typeof s.city === 'string' &&
        typeof s.resolvedCityName === 'string' &&
        isValidProvider(s.provider) &&
        typeof s.lat === 'number' &&
        Number.isFinite(s.lat) &&
        typeof s.lon === 'number' &&
        Number.isFinite(s.lon) &&
        (s.weatherKind === 'rain' || s.weatherKind === 'clear') &&
        typeof s.updatedAtMs === 'number' &&
        Number.isFinite(s.updatedAtMs)
      ) {
        let forecastSlices: CachedForecastSlice[] | undefined
        if (Array.isArray(s.forecastSlices)) {
          const parsedSlices: CachedForecastSlice[] = []
          for (const rawSlice of s.forecastSlices) {
            if (!rawSlice || typeof rawSlice !== 'object') continue
            const sliceObj = rawSlice as Record<string, unknown>
            if (
              typeof sliceObj.timeMs === 'number' &&
              Number.isFinite(sliceObj.timeMs) &&
              (sliceObj.weatherKind === 'rain' || sliceObj.weatherKind === 'clear')
            ) {
              parsedSlices.push({
                timeMs: sliceObj.timeMs,
                weatherKind: sliceObj.weatherKind,
              })
            }
          }
          if (parsedSlices.length > 0) {
            parsedSlices.sort((a, b) => a.timeMs - b.timeMs)
            forecastSlices = parsedSlices
          }
        }
        sample = {
          cityKey: s.cityKey,
          city: s.city,
          resolvedCityName: s.resolvedCityName,
          provider: s.provider,
          lat: round2(s.lat),
          lon: round2(s.lon),
          weatherKind: s.weatherKind,
          updatedAtMs: s.updatedAtMs,
          ...(typeof s.expiresAtMs === 'number' && Number.isFinite(s.expiresAtMs)
            ? { expiresAtMs: s.expiresAtMs }
            : {}),
          ...(typeof s.lastModified === 'string' && s.lastModified.length > 0
            ? { lastModified: s.lastModified }
            : {}),
          ...(forecastSlices ? { forecastSlices } : {}),
        }
      }
    }

    return {
      version: 1,
      geocodes,
      ...(sample ? { sample } : {}),
    }
  } catch {
    return empty
  }
}

function writeDiskCacheAtomic(filePath: string | null, payload: WeatherDiskCache): void {
  if (!filePath) return
  const dir = dirname(filePath)
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(tmpPath, filePath)
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failures
    }
  }
}

function parseStrictCoordinate(raw: unknown, min: number, max: number): number | null {
  let num: number
  if (typeof raw === 'number') {
    num = raw
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    num = Number(raw.trim())
  } else {
    return null
  }
  if (!Number.isFinite(num) || num < min || num > max) return null
  return num
}

function extractSymbolFromTimeseriesEntry(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return null
  const data = (entry as { data?: unknown }).data
  if (!data || typeof data !== 'object') return null
  const rec = data as Record<string, unknown>
  for (const horizon of ['next_1_hours', 'next_6_hours', 'next_12_hours'] as const) {
    const bucket = rec[horizon]
    if (!bucket || typeof bucket !== 'object') continue
    const summary = (bucket as { summary?: unknown }).summary
    if (!summary || typeof summary !== 'object') continue
    const code = (summary as { symbol_code?: unknown }).symbol_code
    if (typeof code === 'string' && code.trim().length > 0) {
      return code.trim()
    }
  }
  return null
}

function extractMetNorwayForecast(
  payload: unknown,
  nowMs: number,
): { readonly weatherKind: RealWeatherKind; readonly forecastSlices: readonly CachedForecastSlice[] } | null {
  if (!payload || typeof payload !== 'object') return null
  const props = (payload as { properties?: unknown }).properties
  if (!props || typeof props !== 'object') return null
  const series = (props as { timeseries?: unknown }).timeseries
  if (!Array.isArray(series) || series.length === 0) return null

  const slices: CachedForecastSlice[] = []
  let firstFallbackKind: RealWeatherKind | null = null
  const maxScan = Math.min(series.length, 24)
  for (let i = 0; i < maxScan; i += 1) {
    const entry = series[i]
    const symbol = extractSymbolFromTimeseriesEntry(entry)
    if (!symbol) continue
    const kind = mapMetNorwaySymbolToWeatherKind(symbol)
    if (firstFallbackKind === null) firstFallbackKind = kind
    const rawTime = (entry as { time?: unknown }).time
    const parsedTime = typeof rawTime === 'string' ? Date.parse(rawTime) : Number.NaN
    if (Number.isFinite(parsedTime)) {
      slices.push({ timeMs: parsedTime, weatherKind: kind })
    }
  }

  if (firstFallbackKind === null) return null
  slices.sort((a, b) => a.timeMs - b.timeMs)
  const resolvedKind = resolveWeatherKindFromSlices(slices, nowMs) ?? firstFallbackKind
  return { weatherKind: resolvedKind, forecastSlices: slices }
}

function resolveWeatherKindFromSlices(
  slices: readonly CachedForecastSlice[] | undefined,
  nowMs: number,
): RealWeatherKind | null {
  if (!slices || slices.length === 0) return null
  let chosen: CachedForecastSlice | null = null
  for (const slice of slices) {
    if (slice.timeMs <= nowMs) {
      chosen = slice
    } else {
      break
    }
  }
  return (chosen ?? slices[0]!).weatherKind
}

function resolveSampleWeatherKind(sample: CachedWeatherSample, nowMs: number): RealWeatherKind {
  return resolveWeatherKindFromSlices(sample.forecastSlices, nowMs) ?? sample.weatherKind
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Request aborted')),
    )
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(
        signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Request aborted')),
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      val => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(val)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(err)
      },
    )
  })
}

function parseHttpDateMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined
  const ms = Date.parse(headerValue)
  return Number.isFinite(ms) ? ms : undefined
}

export function createRealWeatherController(
  options: RealWeatherControllerOptions = {},
): RealWeatherController {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const now = options.now ?? (() => Date.now())
  const random = options.random ?? (() => Math.random())
  const pollIntervalMs = Math.max(60_000, options.pollIntervalMs ?? REAL_WEATHER_POLL_INTERVAL_MS)
  const staleMs = Math.max(pollIntervalMs, options.staleMs ?? REAL_WEATHER_STALE_MS)
  const pollJitterMaxMs = Math.max(0, options.pollJitterMaxMs ?? DEFAULT_POLL_JITTER_MAX_MS)
  const fetchTimeoutMs = Math.max(1000, options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS)

  const resolvedCacheDir = resolveWeatherCacheDir({
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.profileDir !== undefined ? { profileDir: options.profileDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
  const cacheFilePath = resolvedCacheDir ? join(resolvedCacheDir, 'apsis-weather.json') : null

  const loadedCache = readDiskCache(cacheFilePath)
  const geocodeCache = new Map<string, CachedGeocodeEntry>(Object.entries(loadedCache.geocodes))

  let enabled = Boolean(options.initialConfig?.enabled ?? false)
  let city = (options.initialConfig?.city ?? '').trim()
  let provider: RealWeatherProvider = isValidProvider(options.initialConfig?.provider)
    ? options.initialConfig.provider
    : 'met-norway'

  let cachedSample: CachedWeatherSample | null = loadedCache.sample ?? null
  let resolvedCityName: string | null = null
  let lastFetchError: string | null = null
  let nextRefreshAtMs: number | null = null

  let configEpoch = 0
  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let activeAbort: AbortController | undefined
  let inFlight: { readonly epoch: number; readonly promise: Promise<RealWeatherServerState> } | null = null
  let configureQueue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<(state: RealWeatherServerState) => void>()

  const currentCityKey = (): string => normalizeCityKey(city)

  const getMatchingSample = (): CachedWeatherSample | null => {
    if (!cachedSample || !city) return null
    if (cachedSample.cityKey !== currentCityKey()) return null
    if (cachedSample.provider !== provider) return null
    return cachedSample
  }

  const hydrateResolvedCityName = (): void => {
    if (!city) {
      resolvedCityName = null
      return
    }
    const curated = findCuratedWeatherCity(city)
    if (curated) {
      resolvedCityName = CJK_CHAR_RE.test(city) ? curated.zh : curated.en
      return
    }
    const matching = getMatchingSample()
    if (matching) {
      resolvedCityName = matching.resolvedCityName
      return
    }
    const geo = geocodeCache.get(`${provider}:${currentCityKey()}`)
    resolvedCityName = geo?.resolvedCityName ?? city
  }

  hydrateResolvedCityName()

  const persistCache = (): void => {
    if (!cacheFilePath) return
    const geocodes: Record<string, CachedGeocodeEntry> = {}
    for (const [k, v] of geocodeCache.entries()) {
      geocodes[k] = v
    }
    writeDiskCacheAtomic(cacheFilePath, {
      version: 1,
      geocodes,
      ...(cachedSample ? { sample: cachedSample } : {}),
    })
  }

  const getState = (): RealWeatherServerState => {
    const attribution = getWeatherSourceAttribution(provider)
    if (!enabled || !city) {
      return {
        enabled,
        city,
        resolvedCityName: city ? resolvedCityName : null,
        provider,
        feed: {
          city: null,
          weatherKind: null,
          updatedAtMs: null,
          errorMessage: null,
        },
        lastFetchError: null,
        nextRefreshAtMs: null,
        sourceAttribution: attribution,
      }
    }

    const displayCity = resolvedCityName ?? city
    const sample = getMatchingSample()
    const nowMs = now()
    const sampleIsWithinStaleWindow =
      sample !== null &&
      nowMs - sample.updatedAtMs <= staleMs &&
      sample.updatedAtMs <= nowMs + 60_000

    if (sample && sampleIsWithinStaleWindow) {
      return {
        enabled,
        city,
        resolvedCityName: sample.resolvedCityName,
        provider,
        feed: {
          city: sample.resolvedCityName,
          status: 'ok',
          weatherKind: resolveSampleWeatherKind(sample, nowMs),
          updatedAtMs: sample.updatedAtMs,
          errorMessage: null,
        },
        lastFetchError,
        nextRefreshAtMs,
        sourceAttribution: attribution,
      }
    }

    if (lastFetchError) {
      return {
        enabled,
        city,
        resolvedCityName: displayCity,
        provider,
        feed: {
          city: displayCity,
          status: 'error',
          weatherKind: null,
          updatedAtMs: sample?.updatedAtMs ?? null,
          errorMessage: lastFetchError,
        },
        lastFetchError,
        nextRefreshAtMs,
        sourceAttribution: attribution,
      }
    }

    if (sample) {
      // Sample exists but exceeded 3h staleness without an error message -> UI marks stale
      return {
        enabled,
        city,
        resolvedCityName: sample.resolvedCityName,
        provider,
        feed: {
          city: sample.resolvedCityName,
          status: 'ok',
          weatherKind: resolveSampleWeatherKind(sample, nowMs),
          updatedAtMs: sample.updatedAtMs,
          errorMessage: null,
        },
        lastFetchError: null,
        nextRefreshAtMs,
        sourceAttribution: attribution,
      }
    }

    return {
      enabled,
      city,
      resolvedCityName: displayCity,
      provider,
      feed: {
        city: displayCity,
        weatherKind: null,
        updatedAtMs: null,
        errorMessage: null,
      },
      lastFetchError: null,
      nextRefreshAtMs,
      sourceAttribution: attribution,
    }
  }

  const notifyListeners = (): void => {
    if (disposed) return
    const snapshot = getState()
    options.onStateChange?.(snapshot)
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  const clearPollTimer = (): void => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
    nextRefreshAtMs = null
  }

  const abortInFlight = (): void => {
    if (activeAbort) {
      activeAbort.abort(new Error('Real weather request cancelled'))
      activeAbort = undefined
    }
    inFlight = null
  }

  const computeJitterMs = (): number => {
    if (pollJitterMaxMs <= 0) return 0
    const r = Math.min(1, Math.max(0, random()))
    return Math.floor(r * pollJitterMaxMs)
  }

  const scheduleNextPoll = (delayMs: number): void => {
    clearPollTimer()
    if (disposed || !enabled || !city) return
    const clampedDelay = Math.max(1000, Math.floor(delayMs))
    nextRefreshAtMs = now() + clampedDelay
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      if (disposed || !enabled || !city) return
      void refresh({ force: true })
    }, clampedDelay)
    pollTimer.unref?.()
  }

  const fetchWithTimeout = async <T>(
    url: string,
    headers: Record<string, string>,
    parentSignal: AbortSignal,
    consume: (res: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const reqController = new AbortController()
    const onParentAbort = () => reqController.abort(parentSignal.reason)
    if (parentSignal.aborted) {
      reqController.abort(parentSignal.reason)
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(() => {
      reqController.abort(new Error('Upstream weather request timed out'))
    }, fetchTimeoutMs)
    timer.unref?.()

    try {
      const res = await raceWithAbort(
        fetchImpl(url, {
          method: 'GET',
          headers,
          signal: reqController.signal,
        }),
        reqController.signal,
      )
      return await raceWithAbort(consume(res, reqController.signal), reqController.signal)
    } finally {
      clearTimeout(timer)
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  const isSampleFreshForNoFetch = (sample: CachedWeatherSample, nowMs: number): boolean => {
    if (nowMs < sample.updatedAtMs) return false
    if (nowMs - sample.updatedAtMs > staleMs) return false
    if (nowMs - sample.updatedAtMs < pollIntervalMs) return true
    if (sample.expiresAtMs !== undefined && nowMs < sample.expiresAtMs) return true
    return false
  }

  const resolveCoordinates = async (
    targetEpoch: number,
    rawCity: string,
    targetProvider: RealWeatherProvider,
    signal: AbortSignal,
  ): Promise<{ readonly lat: number; readonly lon: number; readonly resolvedName: string }> => {
    const curated = findCuratedWeatherCity(rawCity)
    if (curated) {
      return {
        lat: round2(curated.lat),
        lon: round2(curated.lon),
        resolvedName: CJK_CHAR_RE.test(rawCity) ? curated.zh : curated.en,
      }
    }

    const cacheKey = `${targetProvider}:${normalizeCityKey(rawCity)}`
    const cachedGeo = geocodeCache.get(cacheKey)
    if (cachedGeo) {
      return {
        lat: cachedGeo.lat,
        lon: cachedGeo.lon,
        resolvedName: cachedGeo.resolvedCityName,
      }
    }

    if (targetProvider === 'met-norway') {
      const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(rawCity)}&format=json&limit=1`
      const data = await fetchWithTimeout(
        url,
        {
          'user-agent': REAL_WEATHER_USER_AGENT,
          accept: 'application/json',
        },
        signal,
        async (res) => {
          if (!res.ok) {
            throw new Error(`Geocoding failed (HTTP ${res.status})`)
          }
          return (await res.json()) as unknown
        },
      )
      if (disposed || targetEpoch !== configEpoch || signal.aborted) {
        throw new Error('Real weather request cancelled')
      }
      if (!Array.isArray(data) || data.length === 0) {
        throw new Error(`City not found: "${rawCity}"`)
      }
      const first = data[0]
      if (!first || typeof first !== 'object' || Array.isArray(first)) {
        throw new Error(`Invalid coordinates returned for "${rawCity}"`)
      }
      const rec = first as Record<string, unknown>
      const lat = parseStrictCoordinate(rec.lat, -90, 90)
      const lon = parseStrictCoordinate(rec.lon, -180, 180)
      if (lat === null || lon === null) {
        throw new Error(`Invalid coordinates returned for "${rawCity}"`)
      }
      const nameField = typeof rec.name === 'string' && rec.name.trim().length > 0 ? rec.name.trim() : null
      const displayField =
        typeof rec.display_name === 'string' && rec.display_name.trim().length > 0
          ? rec.display_name.split(',')[0]?.trim() || null
          : null
      const entry: CachedGeocodeEntry = {
        lat: round2(lat),
        lon: round2(lon),
        resolvedCityName: nameField ?? displayField ?? rawCity,
        cachedAtMs: now(),
      }
      if (disposed || targetEpoch !== configEpoch || signal.aborted) {
        throw new Error('Real weather request cancelled')
      }
      geocodeCache.set(cacheKey, entry)
      persistCache()
      return { lat: entry.lat, lon: entry.lon, resolvedName: entry.resolvedCityName }
    }

    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(rawCity)}&count=1&format=json`
    const data = await fetchWithTimeout(
      url,
      {
        'user-agent': REAL_WEATHER_USER_AGENT,
        accept: 'application/json',
      },
      signal,
      async (res) => {
        if (!res.ok) {
          throw new Error(`Geocoding failed (HTTP ${res.status})`)
        }
        return (await res.json()) as { results?: unknown }
      },
    )
    if (disposed || targetEpoch !== configEpoch || signal.aborted) {
      throw new Error('Real weather request cancelled')
    }
    const results = Array.isArray(data?.results) ? data.results : []
    if (results.length === 0) {
      throw new Error(`City not found: "${rawCity}"`)
    }
    const first = results[0]
    if (!first || typeof first !== 'object' || Array.isArray(first)) {
      throw new Error(`Invalid coordinates returned for "${rawCity}"`)
    }
    const rec = first as Record<string, unknown>
    const lat = parseStrictCoordinate(rec.latitude, -90, 90)
    const lon = parseStrictCoordinate(rec.longitude, -180, 180)
    if (lat === null || lon === null) {
      throw new Error(`Invalid coordinates returned for "${rawCity}"`)
    }
    const resolvedName =
      typeof rec.name === 'string' && rec.name.trim().length > 0 ? rec.name.trim() : rawCity
    const entry: CachedGeocodeEntry = {
      lat: round2(lat),
      lon: round2(lon),
      resolvedCityName: resolvedName,
      cachedAtMs: now(),
    }
    if (disposed || targetEpoch !== configEpoch || signal.aborted) {
      throw new Error('Real weather request cancelled')
    }
    geocodeCache.set(cacheKey, entry)
    persistCache()
    return { lat: entry.lat, lon: entry.lon, resolvedName: entry.resolvedCityName }
  }

  const executeFetch = async (
    targetEpoch: number,
    targetCity: string,
    targetProvider: RealWeatherProvider,
    signal: AbortSignal,
  ): Promise<void> => {
    const cityKey = normalizeCityKey(targetCity)
    const { lat, lon, resolvedName } = await resolveCoordinates(
      targetEpoch,
      targetCity,
      targetProvider,
      signal,
    )

    if (disposed || targetEpoch !== configEpoch || signal.aborted) return

    const existingSample =
      cachedSample &&
      cachedSample.cityKey === cityKey &&
      cachedSample.provider === targetProvider &&
      cachedSample.lat === lat &&
      cachedSample.lon === lon
        ? cachedSample
        : null

    let weatherKind: RealWeatherKind
    let expiresAtMs: number | undefined
    let lastModified: string | undefined
    let forecastSlices: readonly CachedForecastSlice[] | undefined

    if (targetProvider === 'met-norway') {
      const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${formatCoord2(lat)}&lon=${formatCoord2(lon)}`
      const headers: Record<string, string> = {
        'user-agent': REAL_WEATHER_USER_AGENT,
        accept: 'application/json',
      }
      if (existingSample?.lastModified) {
        headers['if-modified-since'] = existingSample.lastModified
      }

      const metResult = await fetchWithTimeout(url, headers, signal, async (res) => {
        if (res.status === 304 && existingSample) {
          return {
            notModified: true as const,
            expiresAtMs: parseHttpDateMs(res.headers.get('expires')) ?? existingSample.expiresAtMs,
            lastModified: res.headers.get('last-modified') ?? existingSample.lastModified,
          }
        }
        if (!res.ok) {
          throw new Error(`MET Norway request failed (HTTP ${res.status})`)
        }
        const payload = (await res.json()) as unknown
        return {
          notModified: false as const,
          payload,
          expiresAtMs: parseHttpDateMs(res.headers.get('expires')),
          lastModified: res.headers.get('last-modified') ?? res.headers.get('date') ?? undefined,
        }
      })
      if (disposed || targetEpoch !== configEpoch || signal.aborted) return

      const evalNowMs = now()
      if (metResult.notModified && existingSample) {
        forecastSlices = existingSample.forecastSlices
        weatherKind = resolveSampleWeatherKind(existingSample, evalNowMs)
        expiresAtMs = metResult.expiresAtMs
        lastModified = metResult.lastModified
      } else if (!metResult.notModified) {
        const forecast = extractMetNorwayForecast(metResult.payload, evalNowMs)
        if (!forecast) {
          throw new Error('MET Norway response missing forecast symbol_code')
        }
        weatherKind = forecast.weatherKind
        forecastSlices = forecast.forecastSlices.length > 0 ? forecast.forecastSlices : undefined
        expiresAtMs = metResult.expiresAtMs
        lastModified = metResult.lastModified
      } else {
        throw new Error('MET Norway 304 response without cached sample')
      }
    } else {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${formatCoord2(lat)}&longitude=${formatCoord2(lon)}&current=weather_code`
      const payload = await fetchWithTimeout(
        url,
        {
          'user-agent': REAL_WEATHER_USER_AGENT,
          accept: 'application/json',
        },
        signal,
        async (res) => {
          if (!res.ok) {
            throw new Error(`Open-Meteo request failed (HTTP ${res.status})`)
          }
          return (await res.json()) as { current?: { weather_code?: unknown } }
        },
      )
      if (disposed || targetEpoch !== configEpoch || signal.aborted) return
      const rawCode = payload?.current?.weather_code
      if (typeof rawCode !== 'number' || !Number.isFinite(rawCode)) {
        throw new Error('Open-Meteo response missing valid numeric current.weather_code')
      }
      weatherKind = mapOpenMeteoWmoToWeatherKind(rawCode)
    }

    if (disposed || targetEpoch !== configEpoch || signal.aborted) return

    const updatedAtMs = now()
    resolvedCityName = resolvedName
    lastFetchError = null
    cachedSample = {
      cityKey,
      city: targetCity,
      resolvedCityName: resolvedName,
      provider: targetProvider,
      lat,
      lon,
      weatherKind,
      updatedAtMs,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(lastModified !== undefined ? { lastModified } : {}),
      ...(forecastSlices !== undefined ? { forecastSlices } : {}),
    }
    persistCache()

    const expiresDelay =
      expiresAtMs !== undefined && expiresAtMs > updatedAtMs
        ? Math.min(expiresAtMs - updatedAtMs, 6 * 60 * 60 * 1000)
        : 0
    const nextDelay = Math.max(pollIntervalMs, expiresDelay) + computeJitterMs()
    scheduleNextPoll(nextDelay)
    notifyListeners()
  }

  const refresh = async (refreshOpts?: { readonly force?: boolean }): Promise<RealWeatherServerState> => {
    if (disposed) return getState()
    // Strict §9.1 privacy invariant: ZERO outbound HTTP requests when disabled, blank, or fetch-suppressed.
    if (!enabled || !city || runtimeFetchSuppressed || pendingStopOps > 0) {
      clearPollTimer()
      return getState()
    }
    pendingRefresh = false

    if (!refreshOpts?.force) {
      const sample = getMatchingSample()
      const nowMs = now()
      if (sample && isSampleFreshForNoFetch(sample, nowMs)) {
        const minTarget = sample.updatedAtMs + pollIntervalMs
        const expiresTarget = sample.expiresAtMs && sample.expiresAtMs > nowMs ? sample.expiresAtMs : 0
        const remaining = Math.max(minTarget, expiresTarget) - nowMs + computeJitterMs()
        scheduleNextPoll(remaining)
        return getState()
      }
    }

    if (inFlight && inFlight.epoch === configEpoch) {
      return inFlight.promise
    }

    const targetEpoch = configEpoch
    const targetCity = city
    const targetProvider = provider
    const controller = new AbortController()
    activeAbort = controller

    const runPromise = (async (): Promise<RealWeatherServerState> => {
      try {
        await executeFetch(targetEpoch, targetCity, targetProvider, controller.signal)
      } catch (err) {
        if (!disposed && targetEpoch === configEpoch && !controller.signal.aborted) {
          lastFetchError = err instanceof Error ? err.message : String(err)
          scheduleNextPoll(pollIntervalMs + computeJitterMs())
          notifyListeners()
        }
      } finally {
        if (activeAbort === controller) {
          activeAbort = undefined
        }
        if (inFlight?.epoch === targetEpoch) {
          inFlight = null
        }
      }
      return getState()
    })()

    inFlight = { epoch: targetEpoch, promise: runPromise }
    return runPromise
  }

  let configRequestSeq = 0
  let runtimeFetchSuppressed = false
  let pendingStopOps = 0
  let pendingRefresh = false

  const serializeConfigOp = <T>(op: () => Promise<T>): Promise<T> => {
    const nextOp = configureQueue.then(op, op)
    configureQueue = nextOp.then(
      () => undefined,
      () => undefined,
    )
    return nextOp
  }

  interface AppliedConfigResult {
    readonly state: RealWeatherServerState
    readonly epoch: number
  }

  const applyConfigState = async (
    next: RealWeatherConfigSnapshot,
    optionsInternal: { readonly persist: boolean; readonly resumeFetch: boolean },
  ): Promise<AppliedConfigResult> => {
    if (disposed) return { state: getState(), epoch: configEpoch }
    const nextEnabled = Boolean(next.enabled)
    const nextCity = next.city.trim()
    const nextProvider: RealWeatherProvider = isValidProvider(next.provider) ? next.provider : provider

    const changed = nextEnabled !== enabled || nextCity !== city || nextProvider !== provider
    const disablingOrClearing = !nextEnabled || !nextCity

    if (disablingOrClearing) {
      pendingRefresh = false
      if (!optionsInternal.persist || !options.persistConfig) {
        runtimeFetchSuppressed = false
        if (changed) {
          configEpoch += 1
          abortInFlight()
          clearPollTimer()
          enabled = nextEnabled
          city = nextCity
          provider = nextProvider
          lastFetchError = null
          hydrateResolvedCityName()
          notifyListeners()
        } else {
          clearPollTimer()
        }
        return { state: getState(), epoch: configEpoch }
      }

      // Stop polling and abort in-flight requests IMMEDIATELY when disabling or clearing city (`P1-4`).
      // For privacy, disabling from an enabled state immediately flips runtime `enabled = false`,
      // and clearing city while enabled suppresses further runtime fetches without mutating or
      // broadcasting unpersisted `city` / `provider` before `persistConfig` succeeds.
      if (changed) {
        configEpoch += 1
        abortInFlight()
        clearPollTimer()
        if (!nextEnabled && enabled) {
          enabled = false
          runtimeFetchSuppressed = false
          lastFetchError = null
          notifyListeners()
        } else if (!nextCity && enabled && city) {
          runtimeFetchSuppressed = true
        }
      } else {
        clearPollTimer()
      }

      try {
        await options.persistConfig({
          enabled: nextEnabled,
          city: nextCity,
          provider: nextProvider,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new WeatherHttpError(
          500,
          `Failed to persist weather configuration: ${message}`,
          'APSIS_WEATHER_PERSIST_FAILED',
        )
      }

      if (disposed) return { state: getState(), epoch: configEpoch }

      runtimeFetchSuppressed = false
      if (enabled !== nextEnabled || city !== nextCity || provider !== nextProvider) {
        configEpoch += 1
        abortInFlight()
        clearPollTimer()
        enabled = nextEnabled
        city = nextCity
        provider = nextProvider
        lastFetchError = null
        hydrateResolvedCityName()
        notifyListeners()
      }
      return { state: getState(), epoch: configEpoch }
    }

    // Enabling or updating active city/provider: await persistence BEFORE mutating runtime state or fetching outbound (`P1-4`)!
    if (optionsInternal.persist && options.persistConfig) {
      try {
        await options.persistConfig({
          enabled: nextEnabled,
          city: nextCity,
          provider: nextProvider,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new WeatherHttpError(
          500,
          `Failed to persist weather configuration: ${message}`,
          'APSIS_WEATHER_PERSIST_FAILED',
        )
      }
    }

    if (disposed) return { state: getState(), epoch: configEpoch }

    const wasSuppressed = runtimeFetchSuppressed
    if (optionsInternal.resumeFetch) {
      runtimeFetchSuppressed = false
    }

    if (changed || (wasSuppressed && !runtimeFetchSuppressed)) {
      configEpoch += 1
      abortInFlight()
      clearPollTimer()
      enabled = nextEnabled
      city = nextCity
      provider = nextProvider
      lastFetchError = null
      hydrateResolvedCityName()
      notifyListeners()
      if (!runtimeFetchSuppressed) {
        pendingRefresh = true
      }
      return {
        state: getState(),
        epoch: configEpoch,
      }
    }

    return { state: getState(), epoch: configEpoch }
  }

  const configure = async (patch: RealWeatherConfigPatch): Promise<RealWeatherServerState> => {
    const reqSeq = ++configRequestSeq
    const wantsImmediateStop =
      patch.enabled === false ||
      (patch.city !== undefined && patch.city.trim() === '')
    if (wantsImmediateStop) {
      pendingStopOps += 1
      pendingRefresh = false
      configEpoch += 1
      abortInFlight()
      clearPollTimer()
    }
    const resumeFetch =
      patch.enabled === true ||
      (patch.city !== undefined && patch.city.trim().length > 0)
    let applied: AppliedConfigResult
    try {
      applied = await serializeConfigOp(async () => {
        try {
          const next: RealWeatherConfigSnapshot = {
            enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : enabled,
            city: patch.city !== undefined ? patch.city.trim() : city,
            provider: patch.provider !== undefined ? patch.provider : provider,
          }
          return await applyConfigState(next, { persist: true, resumeFetch })
        } finally {
          if (wantsImmediateStop) {
            pendingStopOps = Math.max(0, pendingStopOps - 1)
          }
        }
      })
    } catch (err) {
      if (pendingRefresh && reqSeq === configRequestSeq && !disposed) {
        void refresh({ force: true })
      }
      throw err
    }
    if (pendingRefresh && reqSeq === configRequestSeq && applied.epoch === configEpoch) {
      return refresh({ force: true })
    }
    return applied.state
  }

  const syncExternalConfig = async (
    next: RealWeatherConfigSnapshot,
  ): Promise<RealWeatherServerState> => {
    const reqSeq = ++configRequestSeq
    const wantsImmediateStop = !next.enabled || !next.city.trim()
    if (wantsImmediateStop) {
      pendingStopOps += 1
      pendingRefresh = false
      configEpoch += 1
      abortInFlight()
      clearPollTimer()
    }
    const applied = await serializeConfigOp(async () => {
      try {
        return await applyConfigState(next, { persist: false, resumeFetch: true })
      } finally {
        if (wantsImmediateStop) {
          pendingStopOps = Math.max(0, pendingStopOps - 1)
        }
      }
    })
    if (pendingRefresh && reqSeq === configRequestSeq && applied.epoch === configEpoch) {
      return refresh({ force: true })
    }
    return applied.state
  }

  const start = (): void => {
    if (disposed) return
    if (!enabled || !city || runtimeFetchSuppressed || pendingStopOps > 0) {
      clearPollTimer()
      return
    }
    const sample = getMatchingSample()
    const nowMs = now()
    if (sample && isSampleFreshForNoFetch(sample, nowMs)) {
      const minTarget = sample.updatedAtMs + pollIntervalMs
      const expiresTarget = sample.expiresAtMs && sample.expiresAtMs > nowMs ? sample.expiresAtMs : 0
      const remaining = Math.max(minTarget, expiresTarget) - nowMs + computeJitterMs()
      scheduleNextPoll(remaining)
      return
    }
    void refresh({ force: true })
  }

  const subscribe = (listener: (state: RealWeatherServerState) => void): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    pendingRefresh = false
    configEpoch += 1
    clearPollTimer()
    abortInFlight()
    listeners.clear()
  }

  return {
    getState,
    start,
    refresh,
    configure,
    syncExternalConfig,
    subscribe,
    dispose,
  }
}

class WeatherHttpError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, message: string, code: string) {
    super(message)
    this.name = 'WeatherHttpError'
    this.statusCode = statusCode
    this.code = code
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  }
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, headers)
  } else {
    res.statusCode = status
    if (typeof res.setHeader === 'function') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v)
      }
    }
  }
  res.end(JSON.stringify(payload))
}

function enforceAuth(
  req: IncomingMessage,
  res: ServerResponse,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
): boolean {
  let status: number | undefined
  try {
    status = rejectUnauthorized(req)
  } catch {
    status = 403
  }
  if (status === undefined) return true
  const message =
    status === 401
      ? 'Authentication required'
      : status === 503
        ? 'Service unavailable'
        : 'Forbidden'
  sendJson(res, status, { ok: false, error: message })
  return false
}

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declaredLen = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new WeatherHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE')
  }

  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        done = true
        rejectBody(new WeatherHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE'))
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) {
          rejectBody(new WeatherHttpError(400, 'Empty JSON request body', 'APSIS_HTTP_BAD_JSON'))
          return
        }
        resolveBody(JSON.parse(text) as unknown)
      } catch {
        rejectBody(new WeatherHttpError(400, 'Malformed JSON request body', 'APSIS_HTTP_BAD_JSON'))
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      rejectBody(err)
    })
  })
}

export interface MountWeatherWebRouteOptions {
  readonly webServer: WebServer
  readonly controller: RealWeatherController
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly maxBodyBytes?: number
}

/**
 * Mount the authenticated `GET` + `POST` `/api/apsis/ui-shell/weather` endpoint onto DSH `webServer`.
 * Enforces fail-closed Host authentication before inspecting methods or bodies.
 */
export function mountWeatherWebRoute(options: MountWeatherWebRouteOptions): () => void {
  const { webServer, controller, rejectUnauthorized } = options
  const maxBodyBytes = options.maxBodyBytes ?? MAX_WEATHER_POST_BYTES

  return webServer.register({
    kind: 'exact',
    path: APSIS_WEATHER_ROUTE_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (!enforceAuth(req, res, rejectUnauthorized)) return

      const method = (req.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        sendJson(res, 200, controller.getState())
        return
      }

      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { ok: false, error: 'Method Not Allowed (expected GET, POST)' },
          { allow: 'GET, POST' },
        )
        return
      }

      const rawContentType = String(req.headers['content-type'] ?? '').trim()
      if (!/^application\/json(?:\s*;|$)/i.test(rawContentType)) {
        sendJson(res, 415, {
          ok: false,
          error: 'Unsupported Media Type (expected Content-Type: application/json)',
        })
        return
      }

      try {
        const parsed = await readBoundedJsonBody(req, maxBodyBytes)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new WeatherHttpError(400, 'Expected JSON object payload', 'APSIS_HTTP_BAD_REQUEST')
        }

        const body = parsed as Record<string, unknown>
        const action = body.action
        if (action === 'refresh') {
          const state = await controller.refresh({ force: true })
          sendJson(res, 200, { ok: true, state })
          return
        }

        if (action === 'configure') {
          let enabledPatch: boolean | undefined
          let cityPatch: string | undefined
          let providerPatch: RealWeatherProvider | undefined

          if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
              throw new WeatherHttpError(400, 'Field "enabled" must be a boolean', 'APSIS_HTTP_VALIDATION_ERROR')
            }
            enabledPatch = body.enabled
          }
          if (body.city !== undefined) {
            if (typeof body.city !== 'string') {
              throw new WeatherHttpError(400, 'Field "city" must be a string', 'APSIS_HTTP_VALIDATION_ERROR')
            }
            const trimmed = body.city.trim()
            if (trimmed.length > MAX_CITY_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
              throw new WeatherHttpError(400, 'Field "city" is invalid', 'APSIS_HTTP_VALIDATION_ERROR')
            }
            cityPatch = trimmed
          }
          if (body.provider !== undefined) {
            if (!isValidProvider(body.provider)) {
              throw new WeatherHttpError(
                400,
                'Field "provider" must be "met-norway" or "open-meteo"',
                'APSIS_HTTP_VALIDATION_ERROR',
              )
            }
            providerPatch = body.provider
          }

          const state = await controller.configure({
            ...(enabledPatch !== undefined ? { enabled: enabledPatch } : {}),
            ...(cityPatch !== undefined ? { city: cityPatch } : {}),
            ...(providerPatch !== undefined ? { provider: providerPatch } : {}),
          })
          sendJson(res, 200, { ok: true, state })
          return
        }

        throw new WeatherHttpError(
          400,
          `Unknown weather action "${String(action ?? '')}"`,
          'APSIS_HTTP_UNKNOWN_ACTION',
        )
      } catch (err) {
        if (err instanceof WeatherHttpError) {
          sendJson(res, err.statusCode, {
            ok: false,
            code: err.code,
            error: err.message,
            state: controller.getState(),
          })
          return
        }
        sendJson(res, 500, {
          ok: false,
          code: 'APSIS_INTERNAL_ERROR',
          error: 'Internal server error',
          state: controller.getState(),
        })
      }
    },
  })
}
