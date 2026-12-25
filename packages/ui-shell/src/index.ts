import type { IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import {
  APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX,
  createApsisArtifactRuntimesResource,
} from './artifact-runtimes-route.js'
import {
  APSIS_ARTIFACT_SAVE_ROUTE_PATH,
  mountArtifactSaveWebRoute,
  resolveSessionWorkspaceRoot,
} from './artifact-save-route.js'
import { APSIS_BACKDROPS_ROUTE_PREFIX, createApsisBackdropsResource } from './backdrops-route.js'
import {
  APSIS_BRAND_ROUTE_PREFIX,
  APSIS_FAVICON_ICO_PATH,
  createApsisBrandResource,
} from './brand-route.js'
import { APSIS_FONTS_ROUTE_PREFIX, createApsisFontsResource } from './fonts-route.js'
import {
  APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH,
  mountQuickChatWorkspaceWebRoute,
} from './quick-chat-workspace-route.js'
import {
  APSIS_SESSION_MARKDOWN_ROUTE_PATH,
  mountSessionMarkdownWebRoute,
} from './session-markdown.js'
import {
  APSIS_WEATHER_ROUTE_PATH,
  APSIS_WEATHER_STREAM_TOPIC,
  createRealWeatherController,
  mountWeatherWebRoute,
  type RealWeatherConfigPatch,
  type RealWeatherConfigSnapshot,
  type RealWeatherProvider,
} from './weather-route.js'

export {
  APSIS_ARTIFACT_RUNTIME_ALLOWLIST,
  APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX,
  createApsisArtifactRuntimesResource,
  type ApsisArtifactRuntimeFilename,
  type ApsisArtifactRuntimesResourceOptions,
} from './artifact-runtimes-route.js'
export {
  APSIS_ARTIFACT_SAVE_ROUTE_PATH,
  ArtifactSaveHttpError,
  MAX_ARTIFACT_SAVE_BODY_BYTES,
  MAX_ARTIFACT_SAVE_BYTES,
  mountArtifactSaveWebRoute,
  normalizeArtifactRelativePath,
  resolveSessionWorkspaceRoot,
  saveArtifactToWorkspace,
  type HostWorkspaceLookupContextLike,
  type MountArtifactSaveWebRouteOptions,
  type SaveArtifactFileInput,
  type SaveArtifactFileResult,
} from './artifact-save-route.js'
export { APSIS_BACKDROPS_ROUTE_PREFIX, createApsisBackdropsResource } from './backdrops-route.js'
export {
  APSIS_BRAND_ASSET_ALLOWLIST,
  APSIS_BRAND_ROUTE_PREFIX,
  APSIS_FAVICON_ICO_PATH,
  createApsisBrandResource,
  type ApsisBrandAssetFilename,
  type ApsisBrandResourceOptions,
} from './brand-route.js'
export { APSIS_FONTS_ROUTE_PREFIX, createApsisFontsResource } from './fonts-route.js'
export {
  APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH,
  QUICK_CHAT_WORKSPACE_LEAF,
  QuickChatPathBoundaryError,
  ensureContainedQuickChatWorkspaceDir,
  mountQuickChatWorkspaceWebRoute,
  resolveQuickChatProfileBaseDir,
  resolveQuickChatWorkspaceDir,
  type MountQuickChatWorkspaceWebRouteOptions,
  type ResolveQuickChatWorkspaceDirOptions,
} from './quick-chat-workspace-route.js'
export {
  APSIS_SESSION_MARKDOWN_ROUTE_PATH,
  extractBoundAgentIdFromEvents,
  formatApsisSessionMarkdown,
  mountSessionMarkdownWebRoute,
  resolveSessionAssistantName,
  type FormatApsisSessionMarkdownOptions,
  type HostAgentProfileLookupLike,
  type HostSessionMarkdownLookupContextLike,
  type HostSessionQueryServiceLike,
  type MountSessionMarkdownWebRouteOptions,
  type SessionMarkdownLang,
} from './session-markdown.js'
export * from './shared/weather-cities.js'
export * from './weather-route.js'

export const Config = z.object({
  realWeatherEnabled: z.boolean().default(false).volatile(),
  realWeatherCity: z.string().default('').volatile(),
  realWeatherProvider: z
    .union([z.const('met-norway'), z.const('open-meteo')])
    .default('met-norway')
    .volatile(),
})

export interface Config {
  realWeatherEnabled?: Volatile<boolean> | boolean
  realWeatherCity?: Volatile<string> | string
  realWeatherProvider?: Volatile<RealWeatherProvider> | RealWeatherProvider
}

export const name = 'apsis-ui-shell'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_FONTS_DIR = join(MODULE_DIR, 'fonts')
const DEFAULT_BACKDROPS_DIR = join(MODULE_DIR, 'backdrops')
const DEFAULT_BRAND_DIR = join(MODULE_DIR, 'brand')
const DEFAULT_ARTIFACT_RUNTIMES_DIR = join(MODULE_DIR, 'artifact-runtimes')

interface HostConnectionGate {
  admit?(req: IncomingMessage):
    | {
        readonly peer?: {
          readonly principal?: { readonly kind?: string }
          readonly signal?: { readonly aborted?: boolean }
        }
        readonly rejection?: number
      }
    | undefined
  requestRejection?(req: IncomingMessage): number | undefined
}

interface HostSettingsServiceLike {
  configure?(options: { auto?: boolean }, fiber?: unknown): (() => void) | void
  update?(entryId: string, patch: Record<string, unknown>): Promise<unknown>
}

interface HostCoreInfraLike {
  registerStreamTopic<T>(topic: string, getSnapshot: () => T): () => void
  publishStreamTopic(topic: string): void
}

interface HostProfileContextLike {
  readonly dir?: string
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

function readWeatherConfigSnapshot(config: Config): RealWeatherConfigSnapshot {
  const rawProvider = readVolatile(config.realWeatherProvider, 'met-norway')
  const provider: RealWeatherProvider = rawProvider === 'open-meteo' ? 'open-meteo' : 'met-norway'
  const rawCity = readVolatile(config.realWeatherCity, '')
  return {
    enabled: Boolean(readVolatile(config.realWeatherEnabled, false)),
    city: typeof rawCity === 'string' ? rawCity.trim() : '',
    provider,
  }
}

/**
 * Host-plane entry for `@apsis-ai/ui-shell`:
 * - Enables `dsh-client-modules` discovery of `./lib/client.browser.js`.
 * - Registers `/apsis-fonts` prefix route on `webServer` to serve bundled offline
 *   WOFF2 fonts (`Inter`, `Noto Sans SC`, `JetBrains Mono`, `LXGW WenKai Screen`).
 * - Registers `/apsis-backdrops` prefix route on `webServer` to serve curated offline
 *   WebP rain-window backdrop plates.
 * - Registers `/api/apsis/ui-shell/weather` (fail-closed §9.1 no-key weather service,
 *   strictly opt-in OFF by default with zero outbound requests until enabled + city set).
 *   All routes, timers, in-flight fetches, and SSE topics dispose cleanly on hot disable.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const ctxAny = ctx as unknown as {
    get(key: string): unknown
    inject(deps: readonly string[], callback: (child: Context) => void): void
    on(event: string, listener: (...args: unknown[]) => void): () => void
    fiber?: { entry?: { options?: { id?: string } } }
  }

  // Opt out of raw DSH auto-form generation because Batch 4 renders a dedicated Settings page
  ctxAny.inject(['settings'], (child) => {
    const settingsSvc = (child as unknown as { get(k: string): HostSettingsServiceLike | undefined }).get('settings')
    if (settingsSvc && typeof settingsSvc.configure === 'function') {
      child.effect(() => {
        const teardown = settingsSvc.configure?.({ auto: false }, ctx.fiber)
        return () => {
          if (typeof teardown === 'function') teardown()
        }
      }, 'apsis-ui-shell: settings opt-out')
    }
  })

  let lastSeenVolatile = readWeatherConfigSnapshot(config)
  const pendingSelfPersists: RealWeatherConfigSnapshot[] = []
  let ssePublisher: (() => void) | undefined

  const profileCtx = ctxAny.get('profileContext') as HostProfileContextLike | undefined
  const entryId = ctxAny.fiber?.entry?.options?.id

  const weatherController = createRealWeatherController({
    initialConfig: lastSeenVolatile,
    ...(profileCtx?.dir ? { profileDir: profileCtx.dir } : {}),
    persistConfig: async (patch: RealWeatherConfigPatch) => {
      const settingsSvc = ctxAny.get('settings') as HostSettingsServiceLike | undefined
      if (!settingsSvc || typeof settingsSvc.update !== 'function' || !entryId) {
        throw new Error('Host settings service is unavailable for weather persistence')
      }
      const persistedPatch: Record<string, unknown> = {}
      if (patch.enabled !== undefined) persistedPatch.realWeatherEnabled = patch.enabled
      if (patch.city !== undefined) persistedPatch.realWeatherCity = patch.city
      if (patch.provider !== undefined) persistedPatch.realWeatherProvider = patch.provider
      if (Object.keys(persistedPatch).length === 0) return
      const expectedSnapshot: RealWeatherConfigSnapshot = {
        enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : lastSeenVolatile.enabled,
        city: patch.city !== undefined ? patch.city.trim() : lastSeenVolatile.city,
        provider: patch.provider ?? lastSeenVolatile.provider,
      }
      pendingSelfPersists.push(expectedSnapshot)
      try {
        await settingsSvc.update(entryId, persistedPatch)
        lastSeenVolatile = expectedSnapshot
      } finally {
        const idx = pendingSelfPersists.indexOf(expectedSnapshot)
        if (idx !== -1) pendingSelfPersists.splice(idx, 1)
      }
    },
    onStateChange: () => {
      ssePublisher?.()
    },
  })

  // Sync volatile config changes written externally via `configForms`
  ctxAny.on('loader/volatile-update', () => {
    const next = readWeatherConfigSnapshot(config)
    const isSelfEcho = pendingSelfPersists.some(
      (snap) =>
        snap.enabled === next.enabled &&
        snap.city === next.city &&
        snap.provider === next.provider,
    )
    if (isSelfEcho) {
      lastSeenVolatile = next
      return
    }
    if (
      next.enabled === lastSeenVolatile.enabled &&
      next.city === lastSeenVolatile.city &&
      next.provider === lastSeenVolatile.provider
    ) {
      return
    }
    lastSeenVolatile = next
    void weatherController.syncExternalConfig(next)
  })

  // Soft-register SSE topic `'ui-weather'` onto `apsisCoreInfra` when present (no hard dependency)
  ctxAny.inject(['apsisCoreInfra'], (child) => {
    const coreInfra = (child as unknown as { get(k: string): HostCoreInfraLike | undefined }).get('apsisCoreInfra')
    if (!coreInfra || typeof coreInfra.registerStreamTopic !== 'function') return
    child.effect(() => {
      const unregister = coreInfra.registerStreamTopic(APSIS_WEATHER_STREAM_TOPIC, () =>
        weatherController.getState(),
      )
      ssePublisher = () => coreInfra.publishStreamTopic(APSIS_WEATHER_STREAM_TOPIC)
      return () => {
        ssePublisher = undefined
        unregister()
      }
    }, 'apsis-ui-shell: weather sse topic')
  })

  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      return child.webServer.register({
        kind: 'prefix',
        path: APSIS_FONTS_ROUTE_PREFIX,
        resource: createApsisFontsResource(DEFAULT_FONTS_DIR),
        auth: 'anonymous',
      })
    }, 'apsis-ui-shell: fonts route')

    child.effect(() => {
      return child.webServer.register({
        kind: 'prefix',
        path: APSIS_BACKDROPS_ROUTE_PREFIX,
        resource: createApsisBackdropsResource(DEFAULT_BACKDROPS_DIR),
        auth: 'anonymous',
      })
    }, 'apsis-ui-shell: backdrops route')

    const brandResource = createApsisBrandResource(DEFAULT_BRAND_DIR)
    child.effect(() => {
      return child.webServer.register({
        kind: 'prefix',
        path: APSIS_BRAND_ROUTE_PREFIX,
        resource: brandResource,
        auth: 'anonymous',
      })
    }, 'apsis-ui-shell: brand assets route')

    child.effect(() => {
      return child.webServer.register({
        kind: 'exact',
        path: APSIS_FAVICON_ICO_PATH,
        resource: brandResource,
        auth: 'anonymous',
      })
    }, 'apsis-ui-shell: root favicon route')

    child.effect(() => {
      return child.webServer.register({
        kind: 'prefix',
        path: APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX,
        resource: createApsisArtifactRuntimesResource(DEFAULT_ARTIFACT_RUNTIMES_DIR),
        auth: 'anonymous',
      })
    }, 'apsis-ui-shell: artifact runtimes route')

    const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
      const conn = ctxAny.get('connection') as HostConnectionGate | undefined
      if (!conn) return 503
      const target =
        (conn as unknown as Record<symbol, HostConnectionGate | undefined>)[Symbol.for('cordis.original')] ??
        conn
      if (typeof target.admit === 'function') {
        const admission = target.admit(req)
        if (!admission || typeof admission !== 'object') return 403
        if (typeof admission.rejection === 'number') return admission.rejection
        const peer = admission.peer
        if (!peer || peer.signal?.aborted) return 401
        const kind = peer.principal?.kind
        if (kind !== undefined && kind !== 'owner') return 403
        return undefined
      }
      if (typeof target.requestRejection === 'function') {
        return target.requestRejection(req)
      }
      return 503
    }

    child.effect(() => {
      const unregisterWeather = mountWeatherWebRoute({
        webServer: child.webServer,
        controller: weatherController,
        rejectUnauthorized,
      })

      return () => {
        // Only unregister HTTP routes on `webServer` child teardown; parent scope owns `weatherController.dispose()` (`P2-4`).
        unregisterWeather()
      }
    }, `apsis-ui-shell: weather route (${APSIS_WEATHER_ROUTE_PATH})`)

    child.effect(() => {
      return mountArtifactSaveWebRoute({
        webServer: child.webServer,
        rejectUnauthorized,
        resolveWorkspaceRoot: (sessionId) => resolveSessionWorkspaceRoot(ctxAny, sessionId),
      })
    }, `apsis-ui-shell: artifact save route (${APSIS_ARTIFACT_SAVE_ROUTE_PATH})`)

    child.effect(() => {
      return mountSessionMarkdownWebRoute({
        webServer: child.webServer,
        rejectUnauthorized,
        lookupContext: ctxAny,
      })
    }, `apsis-ui-shell: session markdown route (${APSIS_SESSION_MARKDOWN_ROUTE_PATH})`)

    child.effect(() => {
      return mountQuickChatWorkspaceWebRoute({
        webServer: child.webServer,
        rejectUnauthorized,
        ...(profileCtx?.dir ? { profileDir: profileCtx.dir } : {}),
      })
    }, `apsis-ui-shell: quick-chat workspace route (${APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH})`)
  })

  ctx.effect(() => {
    weatherController.start()
    return () => {
      weatherController.dispose()
    }
  }, 'apsis-ui-shell: weather lifecycle cleanup')
}

export default {
  name,
  Config,
  apply,
}
