import {
  CURATED_WEATHER_CITIES,
  findCuratedWeatherCity,
  searchCuratedWeatherCities,
  type CuratedWeatherCity,
} from '../../shared/weather-cities.js'
import type { ApsisCoreInfraClientLike, HostObservable } from '../chat/apsis-stores.js'
import type {
  RealWeatherFeedSnapshot,
  WindowEnvironmentStore,
} from '../home/rain/types.js'
import type {
  ApsisWeatherClient,
  RealWeatherProviderId,
  RealWeatherServerState,
  WeatherClientState,
  WeatherConfigureInput,
} from './types.js'

export {
  CURATED_WEATHER_CITIES,
  findCuratedWeatherCity,
  searchCuratedWeatherCities,
  type CuratedWeatherCity,
}

export const APSIS_WEATHER_ENDPOINT = '/api/apsis/ui-shell/weather'
export const APSIS_WEATHER_SSE_TOPIC = 'ui-weather'

export interface CreateWeatherClientOptions {
  readonly windowEnvironmentStore?: WindowEnvironmentStore | null
  readonly coreInfraClient?: ApsisCoreInfraClientLike | null
  readonly getCoreInfraClient?: () => ApsisCoreInfraClientLike | undefined
  readonly fetchImpl?: typeof fetch
  readonly endpoint?: string
  readonly autoConnect?: boolean
  readonly initialServerState?: RealWeatherServerState | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeProvider(value: unknown): RealWeatherProviderId {
  return value === 'open-meteo' ? 'open-meteo' : 'met-norway'
}

function normalizeFeed(
  raw: unknown,
  enabled: boolean,
  fallbackCity: string,
): RealWeatherFeedSnapshot {
  if (!isRecord(raw)) {
    return {
      city: enabled && fallbackCity ? fallbackCity : null,
      status: 'ok',
      weatherKind: null,
      updatedAtMs: null,
      errorMessage: null,
    }
  }

  const rawCity = typeof raw.city === 'string' && raw.city.trim().length > 0 ? raw.city.trim() : null
  const city = enabled ? (rawCity ?? (fallbackCity || null)) : null
  const status: 'ok' | 'error' = raw.status === 'error' ? 'error' : 'ok'
  const weatherKind =
    raw.weatherKind === 'rain' || raw.weatherKind === 'clear' ? raw.weatherKind : null
  const updatedAtMs =
    typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)
      ? raw.updatedAtMs
      : null
  const errorMessage =
    typeof raw.errorMessage === 'string' && raw.errorMessage.trim().length > 0
      ? raw.errorMessage.trim()
      : null

  return {
    city,
    status,
    weatherKind,
    updatedAtMs,
    errorMessage,
  }
}

export function normalizeRealWeatherServerState(raw: unknown): RealWeatherServerState | null {
  if (!isRecord(raw)) return null
  const enabled = Boolean(raw.enabled)
  const city = typeof raw.city === 'string' ? raw.city.trim() : ''
  const resolvedCityName =
    typeof raw.resolvedCityName === 'string' && raw.resolvedCityName.trim().length > 0
      ? raw.resolvedCityName.trim()
      : null
  const provider = normalizeProvider(raw.provider)
  const feed = normalizeFeed(raw.feed, enabled, resolvedCityName ?? city)
  const lastFetchError =
    typeof raw.lastFetchError === 'string' && raw.lastFetchError.trim().length > 0
      ? raw.lastFetchError.trim()
      : null
  const nextRefreshAtMs =
    typeof raw.nextRefreshAtMs === 'number' && Number.isFinite(raw.nextRefreshAtMs)
      ? raw.nextRefreshAtMs
      : null
  const sourceAttribution =
    typeof raw.sourceAttribution === 'string' ? raw.sourceAttribution : ''

  return Object.freeze({
    enabled,
    city,
    resolvedCityName,
    provider,
    feed: Object.freeze(feed),
    lastFetchError,
    nextRefreshAtMs,
    sourceAttribution,
  })
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  return (err as { name?: unknown }).name === 'AbortError'
}

export function createWeatherClient(
  options: CreateWeatherClientOptions = {},
): ApsisWeatherClient {
  const endpoint = options.endpoint ?? APSIS_WEATHER_ENDPOINT
  const windowEnvStore = options.windowEnvironmentStore ?? null
  const resolveFetch = (): typeof fetch | undefined =>
    options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)
  const resolveCoreInfra = (): ApsisCoreInfraClientLike | undefined =>
    options.coreInfraClient ?? options.getCoreInfraClient?.() ?? undefined

  let disposed = false
  let status: WeatherClientState['status'] = options.initialServerState ? 'ready' : 'idle'
  let saving = false
  let refreshing = false
  let error: string | null = null
  let serverState: RealWeatherServerState | null = options.initialServerState
    ? normalizeRealWeatherServerState(options.initialServerState)
    : null
  let requestSeq = 0
  let latestAppliedSeq = 0
  let mutationEpoch = 0
  let activeSavingCount = 0
  let activeRefreshingCount = 0

  const pendingControllers = new Set<AbortController>()
  const listeners = new Set<() => void>()
  let unsubSse: (() => void) | null = null

  const buildSnapshot = (): WeatherClientState =>
    Object.freeze({
      status,
      saving,
      refreshing,
      error,
      serverState,
    })

  let snapshot: WeatherClientState = buildSnapshot()

  const emit = (): void => {
    if (disposed) return
    snapshot = buildSnapshot()
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const pushToWindowEnv = (next: RealWeatherServerState | null): void => {
    if (disposed || !windowEnvStore) return
    if (!next || !next.enabled) {
      windowEnvStore.setRealWeatherFeed(null)
      return
    }
    windowEnvStore.setRealWeatherFeed(next.feed)
  }

  const adoptServerState = (raw: unknown, seq?: number): RealWeatherServerState | null => {
    if (disposed) return null
    if (seq !== undefined && seq < latestAppliedSeq) return null
    const normalized = normalizeRealWeatherServerState(raw)
    if (!normalized) return null
    if (seq !== undefined) {
      latestAppliedSeq = seq
    }
    serverState = normalized
    status = 'ready'
    error = null
    pushToWindowEnv(normalized)
    emit()
    return normalized
  }

  // Push any seeded state immediately.
  if (serverState !== null) {
    pushToWindowEnv(serverState)
  }

  const runTrackedFetch = async (
    init: RequestInit,
  ): Promise<Response> => {
    const fetchFn = resolveFetch()
    if (!fetchFn) {
      throw new Error('Fetch API is unavailable')
    }
    const controller = new AbortController()
    pendingControllers.add(controller)
    try {
      return await fetchFn(endpoint, {
        credentials: 'same-origin',
        ...init,
        signal: controller.signal,
      })
    } finally {
      pendingControllers.delete(controller)
    }
  }

  const parseJsonSafe = async (resp: Response): Promise<unknown> => {
    try {
      return await resp.json()
    } catch {
      return null
    }
  }

  const load = async (): Promise<RealWeatherServerState | null> => {
    if (disposed) return null
    const seq = ++requestSeq
    const startEpoch = mutationEpoch
    if (serverState === null) {
      status = 'loading'
    }
    error = null
    emit()

    try {
      const resp = await runTrackedFetch({ method: 'GET' })
      if (disposed || seq < latestAppliedSeq || mutationEpoch !== startEpoch) return null
      const payload = await parseJsonSafe(resp)
      if (disposed || seq < latestAppliedSeq || mutationEpoch !== startEpoch) return null
      if (!resp.ok) {
        const msg =
          isRecord(payload) && typeof payload.error === 'string'
            ? payload.error
            : `HTTP ${String(resp.status)}`
        status = 'error'
        error = msg
        emit()
        return null
      }
      // Accept either raw `RealWeatherServerState` or `{ ok: true, state }`.
      const candidate =
        isRecord(payload) && 'state' in payload && isRecord(payload.state)
          ? payload.state
          : payload
      const adopted = adoptServerState(candidate, seq)
      if (!adopted && !disposed) {
        status = 'error'
        error = 'Invalid weather response payload'
        emit()
      }
      return adopted
    } catch (err) {
      if (disposed || isAbortError(err) || seq < latestAppliedSeq || mutationEpoch !== startEpoch) {
        return null
      }
      status = 'error'
      error = err instanceof Error ? err.message : String(err)
      emit()
      return null
    }
  }

  const postAction = async (
    body: Record<string, unknown>,
    mode: 'refresh' | 'configure',
  ): Promise<RealWeatherServerState | null> => {
    if (disposed) return null
    const seq = ++requestSeq
    mutationEpoch += 1
    if (mode === 'refresh') {
      activeRefreshingCount += 1
      refreshing = true
    } else {
      activeSavingCount += 1
      saving = true
    }
    error = null
    emit()

    try {
      const resp = await runTrackedFetch({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (disposed) return null
      const payload = await parseJsonSafe(resp)
      if (disposed) return null
      if (!resp.ok || (isRecord(payload) && payload.ok === false)) {
        const msg =
          isRecord(payload) && typeof payload.error === 'string'
            ? payload.error
            : `HTTP ${String(resp.status)}`
        if (seq >= latestAppliedSeq) {
          error = msg
          if (serverState === null) status = 'error'
          emit()
        }
        throw new Error(msg)
      }
      const candidate =
        isRecord(payload) && 'state' in payload && isRecord(payload.state)
          ? payload.state
          : payload
      if (seq < latestAppliedSeq) {
        // A strictly newer POST or SSE update already landed; return parsed payload without clobbering.
        return normalizeRealWeatherServerState(candidate)
      }
      const adopted = adoptServerState(candidate, seq)
      if (!adopted) {
        const msg = 'Invalid weather action response'
        error = msg
        emit()
        throw new Error(msg)
      }
      return adopted
    } catch (err) {
      if (disposed || isAbortError(err)) return null
      const msg = err instanceof Error ? err.message : String(err)
      if (seq >= latestAppliedSeq) {
        error = msg
        emit()
      }
      throw err
    } finally {
      if (mode === 'refresh') {
        activeRefreshingCount = Math.max(0, activeRefreshingCount - 1)
        refreshing = activeRefreshingCount > 0
      } else {
        activeSavingCount = Math.max(0, activeSavingCount - 1)
        saving = activeSavingCount > 0
      }
      if (!disposed) {
        emit()
      }
    }
  }

  const refresh = async (): Promise<RealWeatherServerState | null> =>
    postAction({ action: 'refresh' }, 'refresh')

  const configure = async (
    input: WeatherConfigureInput,
  ): Promise<RealWeatherServerState | null> => {
    const payload: Record<string, unknown> = { action: 'configure' }
    if (input.enabled !== undefined) payload.enabled = Boolean(input.enabled)
    if (input.city !== undefined) payload.city = input.city.trim()
    if (input.provider !== undefined) payload.provider = input.provider
    return postAction(payload, 'configure')
  }

  // Subscribe to SSE topic `'ui-weather'` via core-infra when available; otherwise fetch directly.
  if (options.autoConnect !== false) {
    const infra = resolveCoreInfra()
    if (infra && typeof infra.topicStore === 'function') {
      try {
        const topicObservable = infra.topicStore<RealWeatherServerState>(
          APSIS_WEATHER_SSE_TOPIC,
          endpoint,
        )
        const existing = topicObservable.getSnapshot()
        if (existing !== null && existing !== undefined) {
          mutationEpoch += 1
          adoptServerState(existing, ++requestSeq)
        }
        unsubSse = topicObservable.subscribe(() => {
          if (disposed) return
          const next = topicObservable.getSnapshot()
          if (next !== null && next !== undefined) {
            mutationEpoch += 1
            adoptServerState(next, ++requestSeq)
          }
        })
      } catch {
        // Fall through to direct GET bootstrap if topicStore fails.
      }
    }
    if (unsubSse === null && serverState === null && resolveFetch() !== undefined) {
      void load()
    }
  }

  const stateObservable: HostObservable<WeatherClientState> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    state: stateObservable,
    getState: () => snapshot,
    load,
    refresh,
    configure,
    dispose() {
      if (disposed) return
      disposed = true
      unsubSse?.()
      unsubSse = null
      for (const controller of [...pendingControllers]) {
        try {
          controller.abort()
        } catch {
          // Ignore abort errors.
        }
      }
      pendingControllers.clear()
      listeners.clear()
    },
  }
}
